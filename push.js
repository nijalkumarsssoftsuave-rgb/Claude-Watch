'use strict';
/*
 * push.js: a message on your phone or in your browser when a session needs you, also while the page is closed (Web Push).
 *
 * This is the one thing that Claude Watch sends away from this computer by itself, and it was approved as exactly this:
 * a small locked message to the push service of the browser. Only two push services get one: Google's (fcm.googleapis.com,
 * and jmt17.google.com, where the Dev and Canary versions of Chrome get their push address) and Apple's (every host that
 * ends with .push.apple.com). A browser with another push service is refused when it wants push, and the address is
 * checked once more just before a message goes out.
 *
 * The message is locked with the keys of the browser (RFC 8291), so the push service cannot read it. It sees which device
 * gets a message, when, and how big it is. Its answer is thrown away: only the status number counts. Nothing else is
 * sent, to nobody.
 *
 * Node.js alone does the work: RFC 8030 for the request, RFC 8291 for the lock, RFC 8292 for the token that says who
 * sends. data/push.json keeps the key pair of this computer and the devices. It is a secret: with it somebody else could
 * send messages to these devices. So the page never gets an address or a key, and no log line has one.
 */
const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');

const SUBJECT = 'mailto:claude-watch@example.com';       // the contact in the token. On purpose not the address of a real person
const MAX_DEVICES = 20;
const RECORD = 4096;                   // the record size that the head of a message names
const LONGEST = 3993;                  // bytes of text in one message: a push service takes 4096 with everything around it
const TTL = 3600;                      // seconds a push service keeps a message for a device that is switched off
const TOKEN_FOR = 12 * 3600;           // seconds a token is good for. A push service takes 24 hours at most
const TOKEN_KEPT = 3600_000;           // the same token is used for one hour
const WAIT = 15_000;                   // for the answer of a push service
const EACH = 3000;                     // for one address of a push service, before the next one is tried. Node.js alone gives 250 ms: see post()
const WRITE_EVERY = 60_000;            // a new time or failure alone is written once a minute at most
const REFUSALS = 5;                    // so many refused messages in a row, and the device is removed
const MANY = 3;                        // more new alerts than this become one message
const TITLE = 200, BODY = 240, SHORT = 100, NAME = 60;      // the most characters of a title, a body, a tag or id, and a name

const NOT_PUSH = 'That is not a push address.';
const OTHER_SERVICE = 'This browser uses a push service that Claude Watch does not send to. Chrome and Safari work.';
const TOO_MANY = 'Too many devices have push. Remove one first.';
const NOT_SAVED = 'Claude Watch could not save this on the computer, so nothing was changed.';
const NO_ANSWER = 'The push service did not answer.';
const refused = status => `The push service refused the message (${status}).`;
const OUR_WORDS = /^The push service (?:did not answer|refused the message \(\d{3}\))\.$/;

// ---------------------------------------------------------------- small things

const b64 = bytes => Buffer.from(bytes).toString('base64url');
const sha = text => crypto.createHash('sha256').update(text).digest();
/** The short name of a device for the page. Nobody can get the address back from it. */
const idFor = endpoint => b64(sha(endpoint)).slice(0, 12);

/** A text of n characters at most. A sign that takes two places, like an emoji, is not cut in the middle. */
function cut(value, n) {
  const text = typeof value === 'string' ? value : value == null ? '' : String(value);
  return text.length <= n ? text : text.slice(0, /[\ud800-\udbff]/.test(text[n - 1]) ? n - 1 : n);
}
/** The name of a device in the list. */
const label = value => (typeof value === 'string' ? cut(value.replace(/\p{Cc}+/gu, '').trim(), NAME).trim() : '') || 'A browser';

/** The bytes behind base64url text, the way a browser writes its keys (the usual base64 is fine too). null when it is something else, or not `length` bytes. */
function bytesOf(value, length) {
  if (Buffer.isBuffer(value)) return value.length === length ? value : null;
  if (typeof value !== 'string' || value.length > 2 * length) return null;
  const text = value.replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'), found = Buffer.from(text, 'base64url');
  return found.length === length && b64(found) === text ? found : null;
}
function need(value, length) {
  const found = bytesOf(value, length);
  if (!found) throw new Error('These are not the keys for a push message.');
  return found;
}

// ---------------------------------------------------------------- the lock and the token

/** A key pair on the curve P-256: `secret` is the private number (32 bytes), `point` the public key (65 bytes). Without a secret it is a new pair. */
function pairOf(secret) {
  const ecdh = crypto.createECDH('prime256v1');
  if (secret) ecdh.setPrivateKey(secret); else ecdh.generateKeys();
  const number = ecdh.getPrivateKey();                                        // Node.js leaves out the zeros at its front
  return { ecdh, secret: Buffer.concat([Buffer.alloc(32 - number.length), number]), point: ecdh.getPublicKey() };
}

/** The secret that our key pair and the public key of the other side have in common. null when that key is not a point on the curve in the plain form. */
function shared(pair, point) {
  if (!point || point.length !== 65 || point[0] !== 4) return null;           // the plain form: a 4, then the two numbers
  try { return pair.ecdh.computeSecret(point); } catch { return null; }       // not on the curve
}

const hkdf = (salt, key, info, length) => Buffer.from(crypto.hkdfSync('sha256', key, salt, info, length));

/**
 * Locks a text for one browser (RFC 8291, with the coding "aes128gcm" of RFC 8188). p256dh and auth are the two keys of
 * the browser, as base64url text or as bytes. Gives the whole body of the request: the salt (16 bytes), the record size
 * (4 bytes), the length of the next key (1 byte), the public key of the sender (65 bytes), and then the locked text with
 * its 16 bytes of proof. salt and key (the private key of the sender, 32 bytes) are only for the test with the example
 * of the RFC: every real message gets new ones.
 */
function encrypt(plain, p256dh, auth, { salt = crypto.randomBytes(16), key = pairOf().secret } = {}) {
  const text = Buffer.from(plain), theirs = need(p256dh, 65), secret = need(auth, 16), first = need(salt, 16), mine = pairOf(need(key, 32));
  const both = shared(mine, theirs);
  if (!both) throw new Error('These are not the keys for a push message.');
  if (text.length > LONGEST) throw new Error('The text is too long for a push message.');
  const material = hkdf(secret, both, Buffer.concat([Buffer.from('WebPush: info\0'), theirs, mine.point]), 32);
  const cipher = crypto.createCipheriv('aes-128-gcm', hkdf(first, material, 'Content-Encoding: aes128gcm\0', 16), hkdf(first, material, 'Content-Encoding: nonce\0', 12));
  const head = Buffer.alloc(21);
  first.copy(head);
  head.writeUInt32BE(RECORD, 16);
  head[20] = mine.point.length;
  // The 2 after the text says: this is the last record. There is only one, and nothing is added to make it longer.
  return Buffer.concat([head, mine.point, cipher.update(text), cipher.update(Buffer.from([2])), cipher.final(), cipher.getAuthTag()]);
}

/**
 * The token that tells a push service who sends (VAPID, RFC 8292): a JWT, signed with the private key of this computer.
 * audience is the start of the address of the push service ("https://host"). now is the time in milliseconds.
 */
function token(audience, privateKey, subject, now) {
  const part = value => b64(JSON.stringify(value));
  const text = `${part({ typ: 'JWT', alg: 'ES256' })}.${part({ aud: audience, exp: Math.floor(now / 1000) + TOKEN_FOR, sub: subject })}`;
  return `${text}.${b64(crypto.sign('sha256', Buffer.from(text), { key: privateKey, dsaEncoding: 'ieee-p1363' }))}`;
}

/** The key pair of this computer the way the file keeps it, with the key that signs the tokens. Without a secret it is a new one. */
function keysOf(secret) {
  const pair = pairOf(secret), text = { private: b64(pair.secret), public: b64(pair.point) };
  const signer = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: text.private, x: b64(pair.point.subarray(1, 33)), y: b64(pair.point.subarray(33)) } });
  return { ...text, signer };
}
/** The key pair from the file, or null when its two parts are not a pair. */
function keysFrom(saved) {
  try {
    const secret = bytesOf(Object(saved).private, 32), keys = secret && keysOf(secret);
    return keys && keys.public === saved.public ? keys : null;
  } catch { return null; }
}

// ---------------------------------------------------------------- the request

/**
 * One POST request. Gives { status }. The answer is read and thrown away: it is never kept and never written anywhere.
 * A redirect is not followed. An error, or no answer within `timeout` milliseconds, rejects. lib is only there for the
 * tests: node:http with a pretend server on this computer.
 *
 * A push service has many addresses. Node.js tries one after the other and gives each one only 250 ms. That is too short
 * for a computer far away from the push service: on the first PC the connection took 245 ms and the other kind of address
 * (IPv6) did not work at all, so now and then no address was left and the message was lost. So each one gets EACH.
 */
function post(url, { headers = {}, body = '', timeout = WAIT } = {}, lib = https) {
  return new Promise((resolve, reject) => {
    const req = lib.request(new URL(url), { method: 'POST', headers, autoSelectFamilyAttemptTimeout: EACH });
    const timer = setTimeout(() => req.destroy(new Error('The push service did not answer in time.')), timeout);
    req.on('response', res => {
      resolve({ status: res.statusCode });
      res.on('error', () => {});                                              // the rest of the answer does not matter
      res.resume();
    });
    req.on('error', reject);
    req.on('close', () => { clearTimeout(timer); reject(new Error('The push service closed the connection.')); });
    req.end(body);
  });
}

/**
 * May a message go to this host? Only to the push service of Google, and to the ones of Apple. Google's has two names:
 * the Dev and Canary versions of Chrome get their push address at jmt17.google.com (https://jmt17.google.com/fcm/send/...).
 * It is exactly that name, and nothing else of google.com.
 */
const isAllowed = host => host === 'fcm.googleapis.com' || host === 'jmt17.google.com' || /^(?:[a-z0-9-]+\.)+push\.apple\.com$/.test(String(host));

/** The address of a push service that may get messages. Throws in plain words: the page shows them. */
function addressOf(endpoint, allowed) {
  let url = null;
  if (typeof endpoint === 'string' && endpoint.length <= 2000 && !/[\s\p{Cc}]/u.test(endpoint)) try { url = new URL(endpoint); } catch { /* not an address */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) throw new Error(NOT_PUSH);
  if (!allowed(url.hostname)) throw new Error(OTHER_SERVICE);
  return url;
}

/** What a browser says about its push, checked: { endpoint, p256dh, auth }, the keys as base64url. Throws like addressOf(). */
function check(sub, allowed) {
  const { endpoint, keys } = Object(sub);
  addressOf(endpoint, allowed);
  const p256dh = bytesOf(Object(keys).p256dh, 65), auth = bytesOf(Object(keys).auth, 16);
  if (!auth || !shared(pairOf(), p256dh)) throw new Error(NOT_PUSH);
  return { endpoint, p256dh: b64(p256dh), auth: b64(auth) };
}

/** A device from the file, checked like a new one. */
function deviceFrom(saved, allowed) {
  const d = Object(saved), time = value => (Number.isFinite(value) && value > 0 ? value : 0);
  return { ...check({ endpoint: d.endpoint, keys: d }, allowed), name: label(d.name), added: time(d.added), last: time(d.last), fails: Math.floor(time(d.fails)), failed: OUR_WORDS.test(d.failed) ? d.failed : '' };
}

// ---------------------------------------------------------------- the devices

class Push {
  /**
   * dataDir is the folder of push.json. request sends one message and allowed says which hosts may get one: tests bring
   * their own. now is the clock, log gets a short line when something happened, subject is the contact in the token.
   */
  constructor({ dataDir, request = post, allowed = isAllowed, now = Date.now, log = console.error, subject = SUBJECT }) {
    Object.assign(this, { request, allowed, now, log, subject });
    this.file = path.join(dataDir, 'push.json');
    this.keys = null;                  // the key pair of this computer. Made when it is first needed, not here
    this.devices = [];                 // { endpoint, p256dh, auth, name, added, last, fails, failed }
    this.tokens = new Map();           // "https://host" of a push service -> { text, made }
    this.seen = null;                  // the keys of the alerts at the last look(). null: the next look only remembers
    this.unsaved = false;              // is something not in the file yet?
    this.wrote = -Infinity;            // when the file was written last
    this.timer = null;                 // for a write that can wait
    this.stuck = false;                // a file that cannot be used is still in the way: nothing is written over it
    this.closed = false;
    this.load();
  }

  // -------------------------------------------------------------- the file

  /** Reads the file. One that cannot be used is kept under another name, never deleted, and push starts new. */
  load() {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') this.aside('the file push.json could not be read, so push starts new.');        // ENOENT: there is none yet
      return;
    }
    const whole = saved && typeof saved === 'object' && !Array.isArray(saved), keys = whole && saved.key !== undefined ? keysFrom(saved.key) : null;
    // The devices only take messages that are signed with this key pair. Without it they are worth nothing.
    if (!whole || (saved.key !== undefined && !keys)) { this.aside('the file push.json could not be used, so push starts new.'); return; }
    const list = Array.isArray(saved.devices) ? saved.devices : [];
    this.keys = keys;
    for (const one of list) {
      try {
        const device = deviceFrom(one, this.allowed);
        if (this.devices.length < MAX_DEVICES && !this.has(device.endpoint)) this.devices.push(device);
      } catch { /* not a device that may get a message */ }
    }
    if (this.devices.length === list.length && (saved.devices === undefined || Array.isArray(saved.devices))) return;
    // Something in the file is not taken over. So the whole file is kept, and the rest is written new.
    this.aside('some devices in push.json could not be used.');
    this.unsaved = true;
    this.flush();
  }

  /** Moves the file out of the way, under a name that is free. false when that did not work: then nothing may be written over it. */
  aside(why) {
    try {
      if (fs.existsSync(this.file)) {
        const base = `${this.file}.damaged-${this.now()}`;
        let name = base;
        for (let i = 2; fs.existsSync(name); i++) name = `${base}-${i}`;                  // never over an older one
        fs.renameSync(this.file, name);
        this.say(`${why} The old file is kept as ${path.basename(name)}.`);
      }
      this.stuck = false;
    } catch (e) {
      if (!this.stuck) this.say(`${why} The old file could not be moved aside (${e.code || 'error'}), so nothing is saved for now.`);
      this.stuck = true;
    }
    return !this.stuck;
  }

  /** A line for the log. Never an address, a key or the text of a message. */
  say(line) {
    try { this.log(`Push: ${line}`); } catch { /* a message must not fail because of its log line */ }
  }

  /** Writes the file: first a new one beside it, then swap, so there is never half a file. Only you can read it. */
  save() {
    if (this.stuck && !this.aside('the file push.json could not be used.')) throw Object.assign(new Error('The old file is in the way.'), { code: 'EEXIST' });
    const text = `${JSON.stringify({ key: this.keys ? { private: this.keys.private, public: this.keys.public } : undefined, devices: this.devices }, null, 2)}\n`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const fd = fs.openSync(`${this.file}.tmp`, 'w', 0o600);
    try {
      fs.fchmodSync(fd, 0o600);                                               // also when a leftover was there with other rights
      fs.writeFileSync(fd, text);
      try { fs.fsyncSync(fd); } catch { /* not every disk can do that */ }
    } finally { fs.closeSync(fd); }
    fs.renameSync(`${this.file}.tmp`, this.file);
    clearTimeout(this.timer);
    Object.assign(this, { unsaved: false, timer: null, wrote: this.now() });
  }

  /** Writes what is not in the file yet. A failure is told in the log, and the next write tries again. */
  flush() {
    if (!this.unsaved) return;
    try { this.save(); } catch (e) {
      this.wrote = this.now();                                                // not again within the next minute
      this.say(`the file push.json could not be written (${e.code || 'error'}).`);
    }
  }

  /** A change that must be in the file at once. When the file cannot be written, the change is taken back and the page hears why. */
  commit(change) {
    const before = { keys: this.keys, devices: this.devices };
    Object.assign(this, change);
    try { this.save(); } catch (e) {
      Object.assign(this, before);
      this.say(`the file push.json could not be written (${e.code || 'error'}).`);
      throw new Error(NOT_SAVED);
    }
  }

  /** Times and failures changed. That alone is written once a minute at most. */
  soon() {
    if (!this.unsaved) return;
    const wait = this.wrote + WRITE_EVERY - this.now();
    if (this.closed || !(wait > 0)) this.flush();
    else if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.flush(); }, Math.min(wait, WRITE_EVERY)).unref();
  }

  /** Writes what is not written yet. */
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = null;
    this.flush();
  }

  // -------------------------------------------------------------- what the page asks for

  /** The public key of this computer, as base64url: a browser needs it to turn push on. The key pair is made and saved at the first call. */
  key() {
    if (!this.keys) this.commit({ keys: keysOf() });
    return this.keys.public;
  }

  /**
   * A browser turns push on. sub is what its PushSubscription.toJSON() gives: { endpoint, keys: { p256dh, auth } }.
   * The same address again is the same device, with the new keys and name. fresh says whether it is a new device.
   * Throws in plain words: the page shows them.
   */
  add(sub, name) {
    const found = check(sub, this.allowed), old = this.devices.find(d => d.endpoint === found.endpoint);
    if (!old && this.devices.length >= MAX_DEVICES) throw new Error(TOO_MANY);
    const same = !!old && old.p256dh === found.p256dh && old.auth === found.auth;          // then what is known about failures still counts
    const device = { ...found, name: label(name), added: old ? old.added : this.now(), last: old ? old.last : 0, fails: same ? old.fails : 0, failed: same ? old.failed : '' };
    if (!same || old.name !== device.name) this.commit({ keys: this.keys || keysOf(), devices: old ? this.devices.map(d => (d === old ? device : d)) : [...this.devices, device] });
    if (this.devices.length === 1 && !old) this.seen = null;                                // the first device: what waits right now is not news
    return { id: idFor(found.endpoint), fresh: !old };
  }

  /** Push off for one device: `id` is its id from list(), or its address. true when it was there. */
  remove(id) {
    const rest = this.devices.filter(d => d.endpoint !== id && idFor(d.endpoint) !== id);
    if (rest.length === this.devices.length) return false;
    this.commit({ devices: rest });
    return true;
  }

  has(endpoint) { return this.devices.some(d => d.endpoint === endpoint); }

  /** The id of the device with this address, or '' when there is none. */
  idOf(endpoint) { return this.has(endpoint) ? idFor(endpoint) : ''; }

  /** The devices for the page, the oldest first. `last` is when a push service last took a message, `failed` says what went wrong last. Never an address or a key. */
  list() {
    return this.devices.map(d => ({ id: idFor(d.endpoint), name: d.name, added: d.added, last: d.last, failed: d.failed })).sort((a, b) => a.added - b.added);
  }

  // -------------------------------------------------------------- the messages

  /**
   * items is everything that waits for you right now: [{ key, id, title, body }], and key names one alert. What was not
   * there at the look before is news, and goes to every device. The first look only remembers, and so does the first
   * one after the first device came or after quiet(): what waited before is not news. More than three new ones become one message.
   * A message that no push service answered at all is news again at the next look, as long as it still waits then.
   * Gives the promise of the sends. It never fails, so nobody has to wait for it.
   */
  look(items) {
    try {
      const now = new Map();
      for (const item of Array.isArray(items) ? items : []) if (item && typeof item === 'object' && item.key != null && !now.has(String(item.key))) now.set(String(item.key), item);
      const before = this.seen;
      this.seen = new Set(now.keys());
      const fresh = before ? [...now].filter(([key]) => !before.has(key)) : [];
      if (!fresh.length || !this.devices.length) return Promise.resolve([]);
      const messages = fresh.length > MANY
        ? [{ keys: fresh.map(([key]) => key), message: { title: `${fresh.length} sessions need you`, body: fresh.map(([, item]) => cut(item.title, TITLE)).join('\n'), tag: 'many', id: '' } }]
        : fresh.map(([key, item]) => ({ keys: [key], message: { title: item.title, body: item.body, tag: item.id, id: item.id } }));
      return Promise.all(messages.map(async ({ keys, message }) => {
        const results = await this.toAll(message);
        // No push service answered, so nobody heard it: the computer was offline for a moment. Then it is news again at the next look.
        if (this.seen && results.length && results.every(r => !r.ok && !r.status)) for (const key of keys) this.seen.delete(key);
        return results;
      })).then(results => { this.soon(); return results.flat(); });
    } catch { return Promise.resolve([]); }
  }

  /** What waits right now is not news, for example after another repo was chosen. The next look only remembers. */
  quiet() { this.seen = null; }

  /**
   * One message { title, body, tag, id } to every device, or only to the device with the id `only`.
   * Gives [{ id, ok, status }], one for each device. It never throws: a device that got nothing has ok false, and status 0 when no answer came.
   */
  async send(message, only) {
    const results = await this.toAll(message, only);
    this.soon();
    return results;
  }

  /** The work of send(). What it learns about the devices is written by the one who called. */
  async toAll(message, only) {
    try {
      const m = Object(message), tag = cut(m.tag, SHORT);
      const text = JSON.stringify({ title: cut(m.title, TITLE), body: cut(m.body, BODY), tag, id: cut(m.id, SHORT) });
      const topic = b64(sha(tag)).slice(0, 32);                               // a newer message with the same tag takes the place of one that still waits
      const to = this.devices.map(d => d.endpoint).filter(endpoint => only == null || idFor(endpoint) === only);
      return await Promise.all(to.map(endpoint => this.deliver(endpoint, text, topic).catch(() => ({ id: idFor(endpoint), ok: false, status: 0 }))));
    } catch { return []; }
  }

  /** The token for one push service. The same one is used for an hour. */
  tokenFor(origin) {
    const now = this.now(), young = t => now >= t.made && now - t.made < TOKEN_KEPT;
    for (const [key, old] of this.tokens) if (!young(old)) this.tokens.delete(key);
    if (!this.tokens.has(origin)) this.tokens.set(origin, { text: token(origin, this.keys.signer, this.subject, now), made: now });
    return this.tokens.get(origin).text;
  }

  /** One message to one device. Every message has its own lock: a new salt and a new key pair. */
  async deliver(endpoint, text, topic) {
    let status = 0;
    try {
      const device = this.devices.find(d => d.endpoint === endpoint), url = addressOf(endpoint, this.allowed);     // checked again: a message goes nowhere else
      const key = this.key(), body = encrypt(text, device.p256dh, device.auth);
      const headers = { TTL, Urgency: 'high', Topic: topic, 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'Content-Length': body.length,
        Authorization: `vapid t=${this.tokenFor(url.origin)}, k=${key}` };
      const answer = await this.request(endpoint, { headers, body });
      if (Number.isInteger(Object(answer).status) && answer.status >= 100 && answer.status <= 599) status = answer.status;
    } catch { /* no answer. What went wrong is not kept: the error could name the address */ }
    return this.note(endpoint, status);
  }

  /** What the answer means for the device: 2xx is fine, 404 and 410 say that it is gone, 429, 5xx and no answer can pass, everything else is a refusal. */
  note(endpoint, status) {
    const ok = status >= 200 && status < 300, result = { id: idFor(endpoint), ok, status }, device = this.devices.find(d => d.endpoint === endpoint);
    if (!device) return result;                                               // removed while the message was on its way
    if (ok) Object.assign(device, { last: this.now(), fails: 0, failed: '' });
    else if (status === 404 || status === 410) return this.drop(device, 'the push service says it is gone', result);
    else if (!status || status === 429 || status >= 500) device.failed = NO_ANSWER;
    else {
      Object.assign(device, { fails: device.fails + 1, failed: refused(status) });
      if (device.fails >= REFUSALS) return this.drop(device, 'the push service refused five messages in a row', result);
    }
    this.unsaved = true;                                                      // send() and look() write it, for all devices together
    return result;
  }

  /** A device that cannot get messages any more goes out of the list and out of the file, at once. */
  drop(device, why, result) {
    this.devices = this.devices.filter(d => d !== device);
    this.say(`a device was removed, ${why}.`);
    this.unsaved = true;
    this.flush();
    return result;
  }
}

module.exports = { Push, encrypt, token, post, isAllowed };
