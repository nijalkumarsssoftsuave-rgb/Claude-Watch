'use strict';
// Web Push in push.js: the lock of RFC 8291, the token of RFC 8292, which push services get a message, what their answer
// does to a device, and the file. No test uses the network: the push service is a pretend one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const crypto = require('node:crypto');
const { Push, encrypt, token, post, isAllowed } = require('../push.js');
const { tempDir, write } = require('./helpers.js');

// What push.js would send with node:https ends here, so that no mistake in a test can reach a real push service.
const outside = [];
https.request = (url, options = {}) => { outside.push({ url: String(url), method: options.method, headers: options.headers }); throw new Error('A test must not use the network.'); };
https.get = https.request;

const MIN = 60_000, START = Date.parse('2026-12-30T10:00:00Z');
const NOT_PUSH = { message: 'That is not a push address.' }, OTHER = { message: 'This browser uses a push service that Claude Watch does not send to. Chrome and Safari work.' };
const TOO_MANY = { message: 'Too many devices have push. Remove one first.' }, NOT_SAVED = { message: 'Claude Watch could not save this on the computer, so nothing was changed.' };
const NO_ANSWER = 'The push service did not answer.', refused = status => `The push service refused the message (${status}).`;
const b64 = bytes => Buffer.from(bytes).toString('base64url'), un = text => Buffer.from(text, 'base64url');
const sha = text => crypto.createHash('sha256').update(text).digest();
const hmac = (key, ...parts) => crypto.createHmac('sha256', key).update(Buffer.concat(parts.map(p => Buffer.from(p)))).digest();
const idFor = endpoint => b64(sha(endpoint)).slice(0, 12);

/**
 * What a browser does with a push message: RFC 8291, section 3.4, with every step of HKDF written out with HMAC, as it
 * stands there. Gives the text and the values on the way, or throws when the message is not for this browser.
 */
function open(body, privateKey, auth) {
  const salt = body.subarray(0, 16), size = body.readUInt32BE(16), sender = body.subarray(21, 21 + body[20]), locked = body.subarray(21 + body[20]);
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.setPrivateKey(privateKey);
  const secret = ecdh.computeSecret(sender);
  const prkKey = hmac(auth, secret), keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), sender]);
  const ikm = hmac(prkKey, keyInfo, [1]), prk = hmac(salt, ikm);
  const cek = hmac(prk, 'Content-Encoding: aes128gcm\0', [1]).subarray(0, 16), nonce = hmac(prk, 'Content-Encoding: nonce\0', [1]).subarray(0, 12);
  const aes = crypto.createDecipheriv('aes-128-gcm', cek, nonce);
  aes.setAuthTag(locked.subarray(-16));
  const padded = Buffer.concat([aes.update(locked.subarray(0, -16)), aes.final()]);
  let end = padded.length;
  while (end > 0 && padded[end - 1] === 0) end--;                             // zeros may fill a record up
  assert.equal(padded[end - 1], 2, 'the sign of the last record stands after the text');
  return { text: padded.subarray(0, end - 1).toString(), size, keyLength: body[20], salt, sender, padded,
    steps: { secret: b64(secret), prkKey: b64(prkKey), keyInfo: b64(keyInfo), ikm: b64(ikm), prk: b64(prk), cek: b64(cek), nonce: b64(nonce) } };
}

let phones = 0;
/** A pretend browser with push: its key pair, its secret, and its address at a push service. */
function phone(endpoint = `https://fcm.googleapis.com/fcm/send/device-${++phones}-${b64(crypto.randomBytes(12))}`) {
  const ecdh = crypto.createECDH('prime256v1'), auth = crypto.randomBytes(16);
  ecdh.generateKeys();
  const sub = { endpoint, expirationTime: null, keys: { p256dh: b64(ecdh.getPublicKey()), auth: b64(auth) } };
  const opened = body => open(body, ecdh.getPrivateKey(), auth);
  return { sub, endpoint, id: idFor(endpoint), open: opened, read: body => JSON.parse(opened(body).text) };
}

/** A Push in a new folder with a pretend push service: `calls` is what it got, `answer` what it says (a status, an Error, or a function of the call). */
function make({ dataDir = path.join(tempDir(), 'data'), ...more } = {}) {
  const calls = [], lines = [], clock = { now: START }, service = { answer: 201 };
  const request = async (url, options) => {
    calls.push({ url, ...options });
    const a = typeof service.answer === 'function' ? service.answer(url, options) : service.answer;
    if (a instanceof Error) throw a;
    return typeof a === 'number' ? { status: a } : a;
  };
  const push = new Push({ dataDir, request, now: () => clock.now, log: line => lines.push(line), ...more });
  return { push, dataDir, file: path.join(dataDir, 'push.json'), calls, lines, clock, service, saved: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'push.json'), 'utf8')) };
}
const MESSAGE = { title: 'Shop needs you', body: 'May I run the tests?', tag: 'session-1', id: 'session-1' };
const item = (key, more) => ({ key, id: `session-${key}`, title: `Title ${key}`, body: `Body ${key}`, ...more });

/** The public key behind the 65 bytes that stand after "k=". */
const keyOf = point => crypto.createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) } });
/** A token taken apart: its two parts, how long its signature is, and whether the key `k` really signed it. */
function readToken(text, k) {
  const [head, claims, signature] = text.split('.');
  return { head: JSON.parse(un(head)), claims: JSON.parse(un(claims)), bytes: un(signature).length,
    signed: crypto.verify('sha256', Buffer.from(`${head}.${claims}`), { key: keyOf(un(k)), dsaEncoding: 'ieee-p1363' }, un(signature)) };
}
const AUTH = /^vapid t=([\w-]+\.[\w-]+\.[\w-]+), k=([\w-]{87})$/;

// ---------------------------------------------------------------- the lock (RFC 8291)

// The example of RFC 8291, section 5 and appendix A. Every value is copied from the text of the RFC, without its line breaks.
const RFC = {
  plaintext: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24',
  asPublic: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  steps: {
    secret: 'kyrL1jIIOHEzg3sM2ZWRHDRB62YACZhhSlknJ672kSs',
    prkKey: 'Snr3JMxaHVDXHWJn5wdC52WjpCtd2EIEGBykDcZW32k',
    keyInfo: 'V2ViUHVzaDogaW5mbwAEJXGyvs3942BVGq8e0PTNNmwRzr5VX4m8t7GGpTM5FzFo7OLr4BhZe9MEebhuPI-OztV3ylkYfpJGmQ22ggCLDgT-M_SrDepxkU21WCP3O1SUj0EwbZIHMtu5pZpTKGSCIA5Zent7wmC6HCJ5mFgJkuk5cwAvMBKiiujwa7t45ewP',
    ikm: 'S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg',
    prk: '09_eUZGrsvxChDCGRCdkLiDXrReGOEVeSCdCcPBSJSc',
    cek: 'oIhVW04MRdy2XN9CiKLxTg',
    nonce: '4h_95klXJ5E_qnoN',
  },
  header: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
  padded: 'V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24C',
  ciphertext: '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

test('the example of RFC 8291 comes out byte for byte', () => {
  const text = un(RFC.plaintext).toString();
  assert.equal(text, 'When I grow up, I want to be a watermelon');
  const body = encrypt(text, RFC.uaPublic, RFC.auth, { salt: RFC.salt, key: RFC.asPrivate });
  assert.ok(Buffer.isBuffer(body));
  assert.equal(b64(body), RFC.body);
  // Its parts: 16 bytes salt, the record size 4096, the length 65, the public key of the sender, then the locked text.
  assert.deepEqual([b64(body.subarray(0, 16)), body.readUInt32BE(16), body[20], b64(body.subarray(21, 86))], [RFC.salt, 4096, 65, RFC.asPublic]);
  assert.deepEqual([b64(body.subarray(0, 86)), b64(body.subarray(86)), body.length], [RFC.header, RFC.ciphertext, 144]);
  assert.equal(b64(encrypt(un(RFC.plaintext), un(RFC.uaPublic), un(RFC.auth), { salt: un(RFC.salt), key: un(RFC.asPrivate) })), RFC.body, 'the same with bytes in place of text');
  // The browser of the RFC opens it, and every value on the way is the one of appendix A. So open() of this file is right too.
  const seen = open(un(RFC.body), un(RFC.uaPrivate), un(RFC.auth));
  assert.deepEqual([seen.text, b64(seen.padded), seen.steps], [text, RFC.padded, RFC.steps]);
});

test('every message has its own salt and key, and only the right browser can open it', () => {
  const a = phone(), b = phone(), { p256dh, auth } = a.sub.keys;
  const one = encrypt('hello', p256dh, auth), two = encrypt('hello', p256dh, auth);
  assert.notDeepEqual(one.subarray(0, 16), two.subarray(0, 16), 'the salt');
  assert.notDeepEqual(one.subarray(21, 86), two.subarray(21, 86), 'the key of the sender');
  assert.notDeepEqual(one.subarray(86), two.subarray(86), 'so the same text looks different each time');
  assert.deepEqual([a.open(one).text, a.open(two).text, one.length], ['hello', 'hello', 86 + 5 + 1 + 16]);
  assert.throws(() => b.open(one), 'another browser cannot read it');
  const changed = Buffer.from(one);
  changed[changed.length - 20] ^= 1;
  assert.throws(() => a.open(changed), 'and a changed message is thrown away');
  // A push service takes 4096 bytes: 3993 of them can be text.
  const longest = encrypt('x'.repeat(3993), p256dh, auth);
  assert.deepEqual([longest.length, a.open(longest).text.length], [4096, 3993]);
  assert.throws(() => encrypt('x'.repeat(3994), p256dh, auth), /too long/);
  for (const [k, s] of [['AAAA', auth], [p256dh, 'AAAA'], [p256dh.slice(0, -1), auth], [`${p256dh}A`, auth], [b64(Buffer.alloc(65, 4)), auth], [undefined, auth], [p256dh, null]]) assert.throws(() => encrypt('hello', k, s), /not the keys/);
  assert.throws(() => encrypt('hello', p256dh, auth, { salt: 'AAAA' }), /not the keys/);
  // Node.js gives a private key without the zeros at its front. Such a key works too.
  let short;
  do { short = crypto.createECDH('prime256v1'); short.generateKeys(); } while (short.getPrivateKey().length === 32);
  const padded = Buffer.concat([Buffer.alloc(32 - short.getPrivateKey().length), short.getPrivateKey()]);
  const body = encrypt('hello', p256dh, auth, { key: padded });
  assert.deepEqual([padded[0], b64(body.subarray(21, 86)), a.open(body).text], [0, b64(short.getPublicKey()), 'hello']);
});

// ---------------------------------------------------------------- the token (RFC 8292)

// The example of RFC 8292, section 2.4: the token after "t=" and the key after "k=", without the line breaks.
const VAPID = {
  t: 'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1haWx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_HLGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA',
  k: 'BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs',
};

test('the token is made like the example of RFC 8292', () => {
  const example = { head: { typ: 'JWT', alg: 'ES256' }, claims: { aud: 'https://push.example.net', exp: 1453523768, sub: 'mailto:push@example.com' }, bytes: 64, signed: true };
  assert.deepEqual(readToken(VAPID.t, VAPID.k), example, 'readToken() of this file takes the token of the RFC');
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), jwk = publicKey.export({ format: 'jwk' });
  const k = b64(Buffer.concat([Buffer.from([4]), un(jwk.x), un(jwk.y)]));
  const made = token('https://push.example.net', privateKey, 'mailto:push@example.com', (1453523768 - 12 * 3600) * 1000 + 999);       // good for 12 hours
  assert.equal(made.split('.').slice(0, 2).join('.'), VAPID.t.split('.').slice(0, 2).join('.'), 'the same letters as in the RFC, up to the signature');
  assert.deepEqual(readToken(made, k), example);
  assert.equal(readToken(made, VAPID.k).signed, false, 'another key did not sign it');
  const [head, , signature] = made.split('.'), later = b64(JSON.stringify({ ...example.claims, exp: example.claims.exp + 1 }));
  assert.deepEqual([readToken(`${head}.${later}.${signature}`, k).claims.exp, readToken(`${head}.${later}.${signature}`, k).signed], [1453523769, false], 'and a changed token does not pass');
});

// ---------------------------------------------------------------- a message on its way

test('a message goes out locked, with the right headers and a signed token, and the browser reads it', async () => {
  const { push, calls, clock } = make(), p = phone();
  const key = push.key();
  assert.match(key, /^[\w-]{87}$/);
  assert.deepEqual([un(key).length, un(key)[0], push.key()], [65, 4, key]);
  assert.doesNotThrow(() => keyOf(un(key)), 'a point on the curve');
  assert.deepEqual(push.add(p.sub, 'My phone'), { id: p.id, fresh: true });
  const message = { title: 'Shop needs you', body: 'May I run the tests? Ünïcödé 🍉', tag: 'session-1', id: 'session-1' };
  assert.deepEqual(await push.send(message), [{ id: p.id, ok: true, status: 201 }]);
  assert.equal(calls.length, 1);
  const { url, headers: { Authorization, ...headers }, body, ...more } = calls[0];
  assert.deepEqual([url, more], [p.endpoint, {}]);
  assert.deepEqual(headers, { TTL: 3600, Urgency: 'high', Topic: b64(sha('session-1')).slice(0, 32), 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'Content-Length': body.length });
  assert.match(headers.Topic, /^[\w-]{32}$/);
  // The token: signed by the key after "k=", which is the key that the page got.
  const [, jwt, k] = AUTH.exec(Authorization);
  assert.equal(k, key);
  assert.deepEqual(readToken(jwt, k), { head: { typ: 'JWT', alg: 'ES256' }, claims: { aud: 'https://fcm.googleapis.com', exp: START / 1000 + 12 * 3600, sub: 'mailto:claude-watch@example.com' }, bytes: 64, signed: true });
  // The body: only the browser can open it, and it is the message as JSON.
  const opened = p.open(body);
  assert.ok(Buffer.isBuffer(body) && body.length <= 4096);
  assert.deepEqual([opened.size, opened.keyLength, opened.sender[0], body.length], [4096, 65, 4, 86 + Buffer.byteLength(opened.text) + 1 + 16]);
  assert.equal(opened.text, JSON.stringify(message));
  assert.deepEqual(Object.keys(JSON.parse(opened.text)), ['title', 'body', 'tag', 'id']);
  assert.ok(!body.includes('Shop') && !body.includes('session-1'), 'nothing of it can be read on the way');
  assert.notEqual(b64(opened.sender), key, 'the lock has its own key, not the one that signs');
  assert.throws(() => phone().open(body));
  // The next message has a new salt and a new key, and the clock of now.
  clock.now += 5000;
  await push.send(message);
  const next = p.open(calls[1].body);
  assert.deepEqual([next.text, calls[1].headers.Topic], [opened.text, headers.Topic]);
  assert.ok(!next.salt.equals(opened.salt) && !next.sender.equals(opened.sender));
  assert.deepEqual(push.list(), [{ id: p.id, name: 'My phone', added: START, last: START + 5000, failed: '' }]);
});

test('one token for each push service, and the same one for an hour', async () => {
  const { push, calls, clock } = make({ subject: 'mailto:someone@example.org' }), google = phone(), other = phone(), apple = phone('https://web.push.apple.com/QAbc123');
  for (const p of [google, other, apple]) push.add(p.sub);
  const tokens = async () => {
    calls.length = 0;
    assert.equal((await push.send(MESSAGE)).length, 3);
    return Object.fromEntries(calls.map(c => [c.url, AUTH.exec(c.headers.Authorization)[1]]));
  };
  const first = await tokens(), claims = t => readToken(t, push.key()).claims;
  assert.equal(first[google.endpoint], first[other.endpoint]);
  assert.notEqual(first[google.endpoint], first[apple.endpoint]);
  assert.deepEqual([claims(first[google.endpoint]), claims(first[apple.endpoint])].map(c => [c.aud, c.exp, c.sub]),
    [['https://fcm.googleapis.com', START / 1000 + 43200, 'mailto:someone@example.org'], ['https://web.push.apple.com', START / 1000 + 43200, 'mailto:someone@example.org']]);
  clock.now += 59 * MIN;
  assert.deepEqual(await tokens(), first);
  clock.now += MIN;
  const second = await tokens();
  assert.notEqual(second[google.endpoint], first[google.endpoint]);
  assert.deepEqual([claims(second[google.endpoint]).exp, readToken(second[apple.endpoint], push.key()).signed], [(START + 60 * MIN) / 1000 + 43200, true]);
  clock.now -= 10 * MIN;                                                      // the clock of the computer was set back
  assert.equal(claims((await tokens())[google.endpoint]).exp, (START + 50 * MIN) / 1000 + 43200);
});

test('send() goes to every device or to one, cuts what is too long, and never throws', async () => {
  const { push, calls, service } = make(), a = phone(), b = phone('https://web.push.apple.com/QAdef456');
  push.add(a.sub);
  push.add(b.sub);
  assert.deepEqual(await push.send(MESSAGE), [{ id: a.id, ok: true, status: 201 }, { id: b.id, ok: true, status: 201 }]);
  assert.deepEqual([calls.map(c => c.url), a.read(calls[0].body), b.read(calls[1].body)], [[a.endpoint, b.endpoint], MESSAGE, MESSAGE]);
  assert.throws(() => a.open(calls[1].body), 'each device has its own lock');
  calls.length = 0;
  assert.deepEqual(await push.send(MESSAGE, b.id), [{ id: b.id, ok: true, status: 201 }]);
  assert.deepEqual([calls.map(c => c.url), await push.send(MESSAGE, 'nobody'), await push.send(MESSAGE, ''), calls.length], [[b.endpoint], [], [], 1]);
  // The worst text there is: every sign takes six bytes in JSON. It still fits into one message.
  calls.length = 0;
  const bad = '\u0001', long = { title: bad.repeat(300), body: bad.repeat(300), tag: bad.repeat(300), id: bad.repeat(300) };
  assert.deepEqual((await push.send(long, a.id)).map(r => r.ok), [true]);
  assert.ok(calls[0].body.length > 3800 && calls[0].body.length <= 4096);
  assert.deepEqual(Object.values(a.read(calls[0].body)).map(v => v.length), [200, 240, 100, 100]);
  assert.equal(calls[0].headers.Topic, b64(sha(bad.repeat(100))).slice(0, 32), 'the topic belongs to the tag that the page gets');
  // What is no text becomes text, and what is missing is empty.
  for (const [message, want] of [[{}, { title: '', body: '', tag: '', id: '' }], [null, { title: '', body: '', tag: '', id: '' }], [{ title: 5, body: null, tag: true, id: 7 }, { title: '5', body: '', tag: 'true', id: '7' }]]) {
    calls.length = 0;
    await push.send(message, a.id);
    assert.deepEqual(a.read(calls[0].body), want);
  }
  // Whatever goes wrong, send() tells it in its answer.
  const out = { get title() { throw new Error('no'); } };
  for (const answer of [new Error('no network'), () => { throw new TypeError('broken'); }, undefined, {}, { status: '201' }, { status: 99 }, { status: 600 }, { status: 201.5 }]) {
    service.answer = answer;
    assert.deepEqual(await push.send(MESSAGE), [{ id: a.id, ok: false, status: 0 }, { id: b.id, ok: false, status: 0 }]);
  }
  assert.deepEqual(await push.send(out), []);
});

test('with nothing else given, a message goes out with node:https, to the address of the device', async () => {
  const dataDir = path.join(tempDir(), 'data'), lines = [], p = phone();
  const push = new Push({ dataDir, log: line => lines.push(line) });
  push.add(p.sub);
  outside.length = 0;
  assert.deepEqual(await push.send(MESSAGE), [{ id: p.id, ok: false, status: 0 }], 'the pretend node:https of this file lets nothing out');
  assert.equal(outside.length, 1);
  const { url, method, headers } = outside[0];
  assert.deepEqual([url, method, Object.keys(headers)], [p.endpoint, 'POST', ['TTL', 'Urgency', 'Topic', 'Content-Encoding', 'Content-Type', 'Content-Length', 'Authorization']]);
  assert.deepEqual([push.list()[0].failed, push.list()[0].last], [NO_ANSWER, 0]);
  // The contact in the token is not the address of a real person.
  const [, jwt, k] = AUTH.exec(headers.Authorization);
  assert.deepEqual([readToken(jwt, k).claims.sub, readToken(jwt, k).signed], ['mailto:claude-watch@example.com', true]);
  await assert.rejects(post(p.endpoint, { body: 'x' }), /must not use the network/);
  assert.equal(outside.length, 2, 'post() uses node:https too when no other is given');
});

// ---------------------------------------------------------------- which devices are taken

test('only the push services of Google and Apple are taken', async () => {
  // Google's push service has a second name, for the Dev and Canary versions of Chrome: exactly jmt17.google.com.
  assert.deepEqual(['fcm.googleapis.com', 'jmt17.google.com', 'web.push.apple.com', 'api.push.apple.com', 'a.b.push.apple.com'].map(isAllowed), [true, true, true, true, true]);
  const others = ['example.com', 'fcm.googleapis.com.evil.example', 'push.apple.com.evil.example', 'evilpush.apple.com', 'push.apple.com', '.push.apple.com', 'apple.com', 'googleapis.com', 'xfcm.googleapis.com', 'x.fcm.googleapis.com',
    'fcm.googleapis.com.', 'web.push.apple.com.', 'fcm.googleapis.com\n', 'web.push.apple.com\n', 'evil.example/web.push.apple.com', 'evil.example?.push.apple.com', 'updates.push.services.mozilla.com', 'wns2-par02p.notify.windows.com', '127.0.0.1', 'localhost', '', null, undefined, 5,
    'x.jmt17.google.com', 'jmt17.google.com.evil.example', 'google.com', 'www.google.com', 'fcm.google.com', 'jmt17.google.com.', 'xjmt17.google.com', 'jmt18.google.com', 'jmt17.googleapis.com', 'jmt17.google.com\n', 'evil.example/jmt17.google.com'];
  assert.deepEqual(others.filter(isAllowed), []);

  const { push, calls } = make(), p = phone(), at = endpoint => ({ ...p.sub, endpoint });
  const notAnAddress = ['http://fcm.googleapis.com/fcm/send/abc', 'http://web.push.apple.com/abc', 'ftp://fcm.googleapis.com/abc', 'wss://fcm.googleapis.com/abc', 'fcm.googleapis.com/fcm/send/abc', '//fcm.googleapis.com/abc', 'not an address', '',
    'https://user@fcm.googleapis.com/fcm/send/abc', 'https://user:secret@fcm.googleapis.com/fcm/send/abc', 'https://:secret@fcm.googleapis.com/abc', 'https://fcm.googleapis.com:8443/fcm/send/abc', 'https://fcm.googleapis.com:80/abc', 'https://web.push.apple.com:4430/abc',
    `https://fcm.googleapis.com/${'x'.repeat(1974)}`, 'https://fcm.googleapis.com/a b', ' https://fcm.googleapis.com/abc', 'https://fcm.googleapis.com/abc\n', 'https://fcm.google\tapis.com/abc', null, undefined, 5, {}, ['https://fcm.googleapis.com/abc'],
    'http://jmt17.google.com/fcm/send/abc', 'https://jmt17.google.com:8443/fcm/send/abc', 'https://user@jmt17.google.com/fcm/send/abc'];
  for (const endpoint of notAnAddress) assert.throws(() => push.add(at(endpoint)), NOT_PUSH, String(endpoint).slice(0, 60));
  const otherService = ['https://example.com/fcm/send/abc', 'https://fcm.googleapis.com.evil.example/fcm/send/abc', 'https://push.apple.com.evil.example/abc', 'https://evilpush.apple.com/abc', 'https://push.apple.com/abc', 'https://.push.apple.com/abc',
    'https://googleapis.com/abc', 'https://xfcm.googleapis.com/abc', 'https://fcm.googleapis.com./abc', 'https://fcm.googleapis.com%2eevil.example/abc', 'https://fcm.googleapis.com。evil.example/abc', 'https://evil.example/https://fcm.googleapis.com/',
    'https://evil.example#@fcm.googleapis.com/', 'https://evil.example?fcm.googleapis.com', 'https://evil.example\\@fcm.googleapis.com/', 'https://127.0.0.1/abc', 'https://localhost/abc', 'https://[::1]/abc',
    'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://wns2-par02p.notify.windows.com/w/?token=abc',
    'https://x.jmt17.google.com/fcm/send/abc', 'https://jmt17.google.com.evil.example/fcm/send/abc', 'https://google.com/fcm/send/abc', 'https://www.google.com/fcm/send/abc', 'https://fcm.google.com/fcm/send/abc', 'https://jmt17.google.com./fcm/send/abc'];
  for (const endpoint of otherService) assert.throws(() => push.add(at(endpoint)), OTHER, endpoint);
  assert.deepEqual([push.list(), calls.length, fs.existsSync(push.file)], [[], 0, false], 'nothing was taken, sent or written');

  const fine = ['https://fcm.googleapis.com/fcm/send/abc', 'https://fcm.googleapis.com:443/wp/abc', 'https://FCM.googleapis.com/wp/def', 'https://web.push.apple.com/QAbc', 'https://web.push.apple.com:443/QAdef', 'https://api.sandbox.push.apple.com/3/device/abc', `https://fcm.googleapis.com/${'x'.repeat(1973)}`, 'https://jmt17.google.com/fcm/send/abc', 'https://JMT17.google.com:443/fcm/send/def'];
  assert.deepEqual([fine[6].length, notAnAddress[14].length], [2000, 2001], 'the longest address that is taken, and one sign more');
  for (const endpoint of fine) assert.deepEqual(push.add(at(endpoint)), { id: idFor(endpoint), fresh: true }, endpoint);
  assert.equal(push.list().length, fine.length);
  // A message goes to the address exactly as the browser gave it, and the token names the push service in its plain form.
  assert.equal((await push.send(MESSAGE)).filter(r => r.ok).length, fine.length);
  assert.deepEqual(calls.map(c => c.url), fine);
  assert.deepEqual(calls.map(c => readToken(AUTH.exec(c.headers.Authorization)[1], push.key()).claims.aud),
    ['https://fcm.googleapis.com', 'https://fcm.googleapis.com', 'https://fcm.googleapis.com', 'https://web.push.apple.com', 'https://web.push.apple.com', 'https://api.sandbox.push.apple.com', 'https://fcm.googleapis.com', 'https://jmt17.google.com', 'https://jmt17.google.com']);

  // Somebody can also give another list of hosts: then that list counts, when a device comes and when a message goes.
  const own = make({ allowed: host => host === 'push.example' });
  assert.throws(() => own.push.add(p.sub), OTHER);
  assert.equal(own.push.add(at('https://push.example/abc')).fresh, true);
  assert.deepEqual([(await own.push.send(MESSAGE)).map(r => r.ok), own.calls.map(c => c.url)], [[true], ['https://push.example/abc']]);
  let open = true;
  const strict = make({ allowed: host => open && isAllowed(host) });
  strict.push.add(p.sub);
  open = false;
  assert.deepEqual([await strict.push.send(MESSAGE), strict.calls.length, strict.push.list()[0].last], [[{ id: p.id, ok: false, status: 0 }], 0, 0], 'the host is asked once more just before a message goes out');
});

test('only real keys are taken', () => {
  const { push } = make(), p = phone(), point = un(p.sub.keys.p256dh), secret = un(p.sub.keys.auth);
  const offCurve = Buffer.from(point), otherForm = Buffer.from(point), short = Buffer.concat([Buffer.from([2 + (point[64] & 1)]), point.subarray(1, 33)]);
  offCurve[64] ^= 1;
  otherForm[0] = 6 + (point[64] & 1);
  // Node.js itself takes the same point in two other forms. A browser never sends these, so push.js wants the plain one.
  const ecdh = crypto.createECDH('prime256v1');
  ecdh.generateKeys();
  assert.deepEqual([otherForm, short].map(k => ecdh.computeSecret(k).equals(ecdh.computeSecret(point))), [true, true]);
  assert.throws(() => ecdh.computeSecret(offCurve));
  const bad = { 'a point that is not on the curve': { p256dh: b64(offCurve) }, 'only zeros': { p256dh: b64(Buffer.alloc(65)) }, 'a 4 and zeros': { p256dh: b64(Buffer.concat([Buffer.from([4]), Buffer.alloc(64)])) },
    'the same point in the form that starts with 6 or 7': { p256dh: b64(otherForm) }, 'the same point in the short form': { p256dh: b64(short) }, '64 bytes': { p256dh: b64(point.subarray(0, 64)) }, '66 bytes': { p256dh: b64(Buffer.concat([point, Buffer.from([1])])) },
    'no text': { p256dh: 5 }, 'no key': { p256dh: undefined }, 'an empty key': { p256dh: '' }, 'signs that are not base64': { p256dh: `${p.sub.keys.p256dh.slice(0, -4)}!!!!` }, 'signs after the key': { p256dh: `${p.sub.keys.p256dh}=A` },
    '15 bytes of secret': { auth: b64(secret.subarray(0, 15)) }, '17 bytes of secret': { auth: b64(Buffer.concat([secret, Buffer.from([1])])) }, 'no secret': { auth: undefined }, 'an empty secret': { auth: '' }, 'a secret that is no text': { auth: [1, 2] },
    'a secret with other signs': { auth: `${p.sub.keys.auth.slice(0, -2)}**` } };
  for (const [why, keys] of Object.entries(bad)) assert.throws(() => push.add({ ...p.sub, keys: { ...p.sub.keys, ...keys } }), NOT_PUSH, why);
  for (const sub of [null, undefined, 'text', 5, [], {}, { endpoint: p.endpoint }, { endpoint: p.endpoint, keys: null }, { endpoint: p.endpoint, keys: 'text' }, { keys: p.sub.keys }]) assert.throws(() => push.add(sub), NOT_PUSH);
  assert.deepEqual([push.list(), fs.existsSync(push.file)], [[], false]);
  // The usual base64, as some pages make it, is the same key. The file keeps it the way a browser writes it.
  assert.equal(push.add({ endpoint: p.endpoint, keys: { p256dh: point.toString('base64'), auth: secret.toString('base64') } }).fresh, true);
  const saved = JSON.parse(fs.readFileSync(push.file, 'utf8')).devices[0];
  assert.deepEqual([saved.p256dh, saved.auth], [p.sub.keys.p256dh, p.sub.keys.auth]);
});

test('the same address again is the same device, and twenty devices are the most', async () => {
  const { push, calls, clock, saved } = make(), p = phone(), other = phone();
  assert.deepEqual([push.has(p.endpoint), push.idOf(p.endpoint)], [false, '']);
  const first = push.add(p.sub, 'My phone');
  assert.deepEqual([first, first.id.length, push.has(p.endpoint), push.idOf(p.endpoint), push.idOf('https://fcm.googleapis.com/other'), push.has(first.id)], [{ id: b64(sha(p.endpoint)).slice(0, 12), fresh: true }, 12, true, first.id, '', false]);
  await push.send(MESSAGE);
  clock.now += 5000;
  // The browser comes again with new keys and another name.
  assert.deepEqual(push.add({ ...p.sub, keys: other.sub.keys }, 'Phone in the kitchen'), { id: first.id, fresh: false });
  assert.deepEqual(push.list(), [{ id: first.id, name: 'Phone in the kitchen', added: START, last: START, failed: '' }]);
  assert.deepEqual(saved().devices.map(d => [d.endpoint, d.p256dh, d.auth, d.name, d.added]), [[p.endpoint, other.sub.keys.p256dh, other.sub.keys.auth, 'Phone in the kitchen', START]]);
  await push.send(MESSAGE);
  assert.deepEqual(other.read(calls[1].body), MESSAGE, 'the new keys lock the next message');
  assert.throws(() => p.open(calls[1].body));
  // Exactly the same again changes nothing, also not the file.
  const before = fs.statSync(push.file).mtimeMs, text = fs.readFileSync(push.file, 'utf8');
  clock.now += 5000;
  assert.deepEqual(push.add({ ...p.sub, keys: other.sub.keys }, 'Phone in the kitchen'), { id: first.id, fresh: false });
  assert.deepEqual([fs.readFileSync(push.file, 'utf8'), fs.statSync(push.file).mtimeMs], [text, before]);

  // Names: no control signs, 60 signs at most, and a name for a browser that gives none.
  const named = name => { const one = phone(); const { id } = push.add(one.sub, name); const found = push.list().find(d => d.id === id).name; push.remove(id); return found; };
  assert.deepEqual([undefined, null, '', '   ', '\n\t', 5, {}].map(named), Array(7).fill('A browser'));
  assert.deepEqual(['  My phone \n', 'My\u0000 pho\u001bne\r\n', 'Tab\tlet\u007f\u0085', 'x'.repeat(61), `${'x'.repeat(59)}🍉`, `${'x'.repeat(59)} y`, 'Größe 文字'].map(named), ['My phone', 'My phone', 'Tablet', 'x'.repeat(60), 'x'.repeat(59), 'x'.repeat(59), 'Größe 文字']);

  // Twenty devices, and the next one must wait until one is removed.
  const many = Array.from({ length: 19 }, () => phone());
  for (const one of many) { clock.now += 1000; assert.equal(push.add(one.sub).fresh, true); }
  const extra = phone();
  assert.deepEqual([push.list().length, saved().devices.length], [20, 20]);
  assert.throws(() => push.add(extra.sub), TOO_MANY);
  assert.deepEqual([push.list().length, push.has(extra.endpoint), saved().devices.length], [20, false, 20]);
  assert.deepEqual(push.add(many[3].sub, 'Known'), { id: many[3].id, fresh: false }, 'a device that is known is not one more');
  assert.deepEqual(push.list().map(d => d.added), [...push.list().map(d => d.added)].sort((a, b) => a - b), 'the oldest first');
  assert.equal(push.list()[4].name, 'Known');
  // remove() takes the id or the address.
  assert.deepEqual([push.remove('nobody'), push.remove(''), push.remove(undefined), push.remove(many[0].id), push.remove(many[0].id), push.remove(many[1].endpoint), push.list().length], [false, false, false, true, false, true, 18]);
  assert.deepEqual([push.add(extra.sub).fresh, push.has(many[0].endpoint), push.idOf(many[1].endpoint), saved().devices.length], [true, false, '', 19]);
});

// ---------------------------------------------------------------- what is news

test('look() sends only what is new, and the first look only remembers', async () => {
  const { push, calls } = make(), p = phone(), q = phone('https://web.push.apple.com/QAghi789');
  push.add(p.sub);
  const texts = (from = p) => calls.splice(0).filter(c => c.url === from.endpoint).map(c => from.read(c.body));
  assert.deepEqual([await push.look([item('a'), item('b')]), calls.length], [[], 0], 'what waits at the start is not news');
  assert.deepEqual([await push.look([item('a'), item('b')]), await push.look([item('b')]), await push.look([]), calls.length], [[], [], [], 0]);
  assert.deepEqual(await push.look([item('a'), item('c')]), [{ id: p.id, ok: true, status: 201 }, { id: p.id, ok: true, status: 201 }], 'one that came back, and a new one');
  assert.deepEqual(texts(), [{ title: 'Title a', body: 'Body a', tag: 'session-a', id: 'session-a' }, { title: 'Title c', body: 'Body c', tag: 'session-c', id: 'session-c' }]);
  // Three new ones are three messages. More than three are one.
  await push.look([item('a'), item('c'), item('d'), item('e'), item('f')]);
  assert.deepEqual(texts().map(m => m.title), ['Title d', 'Title e', 'Title f']);
  await push.look([item('a'), item('c'), item('d'), item('e'), item('f'), item('g'), item('h'), item('i'), item('j')]);
  assert.deepEqual(texts(), [{ title: '4 sessions need you', body: 'Title g\nTitle h\nTitle i\nTitle j', tag: 'many', id: '' }]);
  // The same key twice in one look is one alert, and what is no alert is left out.
  await push.look([item('k'), item('k', { title: 'Again' }), null, 5, 'text']);
  assert.deepEqual(texts().map(m => m.title), ['Title k']);
  // A long text is cut to 240 signs, and an emoji at that place is not cut in two.
  await push.look([item('k'), item('l', { body: 'x'.repeat(500) }), item('m', { body: `${'x'.repeat(239)}🍉 and more` }), item('n', { body: `${'x'.repeat(238)}🍉 and more` })]);
  assert.deepEqual(texts().map(m => m.body), ['x'.repeat(240), 'x'.repeat(239), `${'x'.repeat(238)}🍉`]);
  await push.look(['o', 'p', 'q', 'r', 's'].map(k => item(k, { title: `${k} `.repeat(40) })));
  const [many] = texts();
  assert.deepEqual([many.title, many.body.length, many.body.startsWith(`${'o '.repeat(40)}\n${'p '.repeat(40)}\nq q`)], ['5 sessions need you', 240, true]);
  // Every device gets every message.
  push.add(q.sub);
  const sent = await push.look([item('t'), item('u')]);
  assert.deepEqual(sent.map(r => r.id).sort(), [p.id, p.id, q.id, q.id].sort());
  assert.deepEqual([calls.filter(c => c.url === q.endpoint).map(c => q.read(c.body).title), texts().map(m => m.title)], [['Title t', 'Title u'], ['Title t', 'Title u']]);
  // Nothing that comes in can make look() throw: the server does not wait for it.
  for (const odd of [null, undefined, 'text', 5, {}, [[{}]], [{ key: { toString() { throw new Error('no'); } } }]]) assert.deepEqual(await push.look(odd), []);
});

test('without a device nothing is sent, and the first device does not get what waited before', async () => {
  const { push, calls } = make(), p = phone(), q = phone();
  const titles = () => calls.splice(0).map(c => (c.url === p.endpoint ? p : q).read(c.body).title);
  assert.deepEqual([await push.look([item('a')]), await push.look([item('a'), item('b')]), calls.length], [[], [], 0], 'nobody has push');
  // The first device comes. The server looked for nobody until now, so what waits at this moment is not news.
  assert.equal(push.add(p.sub).fresh, true);
  assert.deepEqual([await push.look([item('a'), item('b'), item('c'), item('d')]), calls.length], [[], 0]);
  await push.look([item('a'), item('b'), item('c'), item('d'), item('e')]);
  assert.deepEqual(titles(), ['Title e'], 'and from then on only what is new');
  // The same device again is not a first device, also when it is the only one: a page tells its address at every start.
  assert.deepEqual([push.add(p.sub).fresh, push.add(p.sub, 'Another name').fresh], [false, false]);
  await push.look([item('a'), item('b'), item('c'), item('d'), item('e'), item('e2')]);
  assert.deepEqual(titles(), ['Title e2']);
  // A second device changes nothing either.
  push.add(q.sub);
  push.add(p.sub, 'One more name');
  await push.look([item('a'), item('b'), item('c'), item('d'), item('e'), item('f')]);
  assert.deepEqual(titles(), ['Title f', 'Title f']);
  // All devices go, and one comes again: that is a first device again.
  push.remove(p.id);
  push.remove(q.id);
  assert.deepEqual([await push.look([item('f'), item('g')]), calls.length], [[], 0]);
  push.add(q.sub);
  assert.deepEqual([await push.look([item('f'), item('g'), item('h')]), calls.length], [[], 0]);
  await push.look([item('f'), item('g'), item('h'), item('i')]);
  assert.deepEqual(titles(), ['Title i']);
});

test('quiet() makes the next look only remember, like the first one', async () => {
  const { push, calls } = make(), p = phone();
  const titles = () => calls.splice(0).map(c => p.read(c.body).title);
  push.add(p.sub);
  assert.deepEqual([await push.look([item('a')]), calls.length], [[], 0], 'the first look only remembers');
  // Another repo was chosen: what waits there is not news.
  assert.equal(push.quiet(), undefined);
  assert.deepEqual([await push.look([item('a'), item('b')]), calls.length], [[], 0], 'b waited already');
  await push.look([item('a'), item('b'), item('c')]);
  assert.deepEqual(titles(), ['Title c'], 'only what came after that look');
  // Without quiet() the same step is news. And quiet() counts for one look only, however often it was called.
  await push.look([item('a'), item('b'), item('c'), item('d')]);
  assert.deepEqual(titles(), ['Title d']);
  push.quiet();
  push.quiet();
  assert.deepEqual([await push.look([item('x'), item('y')]), await push.look([item('x'), item('y')]), calls.length], [[], [], 0]);
  await push.look([item('x'), item('y'), item('z')]);
  assert.deepEqual(titles(), ['Title z']);
  // Before the first look and without a device it does no harm, and it writes nothing.
  const empty = make();
  empty.push.quiet();
  assert.deepEqual([await empty.push.look([item('a')]), await empty.push.look([item('a'), item('b')]), empty.calls.length, fs.existsSync(empty.push.file)], [[], [], 0, false]);
});

// ---------------------------------------------------------------- what the answer does to a device

test('an alert that no push service answered is told again at the next look, until one takes it', async () => {
  const { push, calls, service } = make(), p = phone(), q = phone('https://web.push.apple.com/QAjkl012');
  const titles = () => calls.splice(0).map(c => (c.url === p.endpoint ? p : q).read(c.body).title);
  const none = { id: p.id, ok: false, status: 0 }, fine = { id: p.id, ok: true, status: 201 };
  push.add(p.sub);
  await push.look([]);
  service.answer = new Error('getaddrinfo ENOTFOUND');
  assert.deepEqual([await push.look([item('a')]), titles()], [[none], ['Title a']]);
  assert.deepEqual([await push.look([item('a')]), titles()], [[none], ['Title a']], 'nobody heard it, so again');
  assert.deepEqual([await push.look([item('a')]), titles()], [[none], ['Title a']]);
  service.answer = 201;
  assert.deepEqual([await push.look([item('a')]), titles()], [[fine], ['Title a']]);
  assert.deepEqual([await push.look([item('a')]), await push.look([item('a')]), titles()], [[], [], []], 'it was told: not again');
  // What does not wait any more is not told late.
  service.answer = new Error('offline');
  assert.deepEqual([(await push.look([item('a'), item('b')])).length, titles()], [1, ['Title b']]);
  service.answer = 201;
  assert.deepEqual([await push.look([item('a')]), titles()], [[], []]);
  // A push service that answers is not asked again, whatever it says: it has trouble, it wants a pause, or it refuses.
  for (const status of [500, 503, 429, 403]) {
    service.answer = status;
    assert.deepEqual([await push.look([item('a'), item(`s${status}`)]), titles()], [[{ id: p.id, ok: false, status }], [`Title s${status}`]]);
    service.answer = 201;
    assert.deepEqual([await push.look([item('a'), item(`s${status}`)]), titles()], [[], []]);
  }
  // While a message is still on its way, a look in between does not send it a second time.
  let fail;
  service.answer = () => new Promise((ok, no) => { fail = no; });
  const waiting = push.look([item('a'), item('c')]);
  await new Promise(setImmediate);
  assert.deepEqual([await push.look([item('a'), item('c')]), calls.length], [[], 1]);
  fail(new Error('The push service did not answer in time.'));
  assert.deepEqual([await waiting, titles()], [[none], ['Title c']]);
  service.answer = 201;
  assert.deepEqual([await push.look([item('a'), item('c')]), titles()], [[fine], ['Title c']]);
  // More than three at once are one message, and that one comes again.
  service.answer = new Error('offline');
  const five = [item('a'), item('c'), ...['d', 'e', 'f', 'g', 'h'].map(k => item(k))];
  assert.deepEqual([(await push.look(five)).length, titles()], [1, ['5 sessions need you']]);
  service.answer = 201;
  assert.deepEqual([(await push.look(five)).length, titles(), await push.look(five), calls.length], [1, ['5 sessions need you'], [], 0]);
  // After quiet(), for another repo, nothing from before is told.
  service.answer = () => new Promise((ok, no) => { fail = no; });
  const before = push.look([...five, item('i')]);
  await new Promise(setImmediate);
  push.quiet();
  fail(new Error('offline'));
  assert.deepEqual([await before, titles()], [[none], ['Title i']]);
  service.answer = 201;
  assert.deepEqual([await push.look([...five, item('i')]), await push.look([...five, item('i')]), calls.length], [[], [], 0]);
  // With two devices, one that got the message is enough: the other one would hear it twice.
  push.add(q.sub);
  service.answer = url => url === p.endpoint ? 201 : new Error('offline');
  assert.deepEqual([(await push.look([...five, item('i'), item('j')])).map(r => r.status).sort(), titles()], [[0, 201], ['Title j', 'Title j']]);
  assert.deepEqual([await push.look([...five, item('i'), item('j')]), calls.length], [[], 0]);
  service.answer = new Error('offline');
  assert.deepEqual([(await push.look([...five, item('i'), item('j'), item('k')])).map(r => r.status), titles()], [[0, 0], ['Title k', 'Title k']]);
  assert.deepEqual([(await push.look([...five, item('i'), item('j'), item('k')])).map(r => r.status), titles()], [[0, 0], ['Title k', 'Title k']], 'no device got it: again for both');
});

test('a device that is gone is removed at once', async () => {
  for (const status of [404, 410]) {
    const { push, calls, service, lines, saved } = make(), gone = phone(), stays = phone();
    push.add(gone.sub);
    push.add(stays.sub);
    service.answer = url => (url === gone.endpoint ? status : 201);
    assert.deepEqual(await push.send(MESSAGE), [{ id: gone.id, ok: false, status }, { id: stays.id, ok: true, status: 201 }]);
    assert.deepEqual([push.list().map(d => d.id), push.has(gone.endpoint), push.idOf(gone.endpoint), saved().devices.map(d => d.endpoint)], [[stays.id], false, '', [stays.endpoint]], 'also in the file, at once');
    assert.deepEqual(lines, ['Push: a device was removed, the push service says it is gone.']);
    calls.length = 0;
    await push.send(MESSAGE);
    assert.deepEqual(calls.map(c => c.url), [stays.endpoint], 'no more message for it');
    // Two messages are on their way when the answer comes: it is removed once, and the second answer changes nothing.
    service.answer = status;
    assert.deepEqual((await Promise.all([push.send(MESSAGE), push.send(MESSAGE)])).flat().map(r => [r.id, r.ok, r.status]), [[stays.id, false, status], [stays.id, false, status]]);
    assert.deepEqual([push.list(), lines.length, saved().devices], [[], 2, []]);
  }
});

test('five refusals in a row remove a device, and a message that arrives starts the count again', async () => {
  const { push, clock, service, lines, saved } = make(), p = phone(), other = phone();
  push.add(p.sub);
  push.add(other.sub);
  const send = async (status, times = 1) => {
    let result;
    for (let i = 0; i < times; i++) { clock.now += 2 * MIN; service.answer = url => (url === p.endpoint ? status : 201); [result] = await push.send(MESSAGE); }
    return result;
  };
  const state = () => push.list().filter(d => d.id === p.id).map(d => [d.last, d.failed])[0], fails = () => saved().devices[0].fails;
  assert.deepEqual([await send(201), state()], [{ id: p.id, ok: true, status: 201 }, [clock.now, '']]);
  const good = clock.now;
  assert.deepEqual([await send(403, 4), state(), fails(), push.has(p.endpoint)], [{ id: p.id, ok: false, status: 403 }, [good, refused(403)], 4, true], 'four are not enough, and the time of the last good message stays');
  assert.deepEqual([await send(204), state(), fails()], [{ id: p.id, ok: true, status: 204 }, [clock.now, ''], 0]);
  const better = clock.now;
  // Every answer that says no counts, whatever its number is.
  for (const status of [400, 401, 413, 301]) assert.deepEqual([await send(status), state()], [{ id: p.id, ok: false, status }, [better, refused(status)]]);
  assert.deepEqual([fails(), push.has(p.endpoint), lines], [4, true, []]);
  // What can pass does not count: not as one of the five, and not as a new start.
  await send(500, 3);
  await send(429, 3);
  assert.deepEqual([state(), fails(), push.has(p.endpoint)], [[better, NO_ANSWER], 4, true]);
  assert.deepEqual([await send(403), state(), push.has(p.endpoint), saved().devices.map(d => d.endpoint)], [{ id: p.id, ok: false, status: 403 }, undefined, false, [other.endpoint]], 'the fifth');
  assert.deepEqual(lines, ['Push: a device was removed, the push service refused five messages in a row.']);
  assert.deepEqual(push.list().map(d => [d.id, d.last, d.failed]), [[other.id, clock.now, '']], 'the other device never had a problem');
});

test('a push service that does not answer keeps the device, and a message that arrives clears the failure', async () => {
  const slow = Object.assign(new Error('The push service did not answer in time.'), { code: 'ETIMEDOUT' });
  for (const [answer, status] of [[500, 500], [502, 502], [503, 503], [599, 599], [429, 429], [new Error('getaddrinfo ENOTFOUND'), 0], [slow, 0]]) {
    const { push, clock, service, lines, saved } = make(), p = phone();
    push.add(p.sub);
    const send = async a => { clock.now += 2 * MIN; service.answer = a; return (await push.send(MESSAGE))[0]; };
    assert.deepEqual(await send(201), { id: p.id, ok: true, status: 201 });
    const good = clock.now;
    for (let i = 0; i < 8; i++) assert.deepEqual(await send(answer), { id: p.id, ok: false, status });
    assert.deepEqual([push.list(), saved().devices[0].fails], [[{ id: p.id, name: 'A browser', added: START, last: good, failed: NO_ANSWER }], 0], 'it stays, and so does the time of the last good message');
    assert.deepEqual([await send(200), push.list()], [{ id: p.id, ok: true, status: 200 }, [{ id: p.id, name: 'A browser', added: START, last: clock.now, failed: '' }]]);
    assert.deepEqual(lines, []);
  }
});

test('an answer for a device that was removed meanwhile changes nothing', { timeout: 60_000 }, async () => {
  const { push, service, lines, saved } = make(), p = phone(), q = phone(), waiting = [];
  push.add(p.sub);
  push.add(q.sub);
  service.answer = () => new Promise(done => waiting.push(done));
  const sent = push.send(MESSAGE, p.id);
  assert.equal(push.remove(p.id), true);
  for (const answer of waiting) answer({ status: 403 });
  assert.deepEqual([await sent, waiting.length, push.list().map(d => d.id), saved().devices.map(d => d.endpoint), lines], [[{ id: p.id, ok: false, status: 403 }], 1, [q.id], [q.endpoint], []]);
  // The list that the page gets is its own: a change in it changes nothing here.
  push.list()[0].name = 'Changed';
  assert.equal(push.list()[0].name, 'A browser');
});

// ---------------------------------------------------------------- the file

test('the file: nothing at the start, the key at the first question, and everything is there after a restart', async () => {
  const first = make(), p = phone(), q = phone('https://web.push.apple.com/QAjkl012');
  assert.deepEqual([fs.existsSync(first.file), fs.existsSync(first.dataDir), first.push.list()], [false, false, []], 'a new Push makes no key and no file');
  const key = first.push.key();
  assert.deepEqual(first.saved(), { key: { private: first.saved().key.private, public: key }, devices: [] });
  assert.match(first.saved().key.private, /^[\w-]{43}$/);
  first.push.add(p.sub, 'My phone');
  first.clock.now += 1000;
  first.push.add(q.sub);
  first.clock.now += 2 * MIN;
  await first.push.send(MESSAGE);
  const SENT = START + 1000 + 2 * MIN;
  assert.deepEqual(first.saved(), { key: first.saved().key, devices: [
    { endpoint: p.endpoint, p256dh: p.sub.keys.p256dh, auth: p.sub.keys.auth, name: 'My phone', added: START, last: SENT, fails: 0, failed: '' },
    { endpoint: q.endpoint, p256dh: q.sub.keys.p256dh, auth: q.sub.keys.auth, name: 'A browser', added: START + 1000, last: SENT, fails: 0, failed: '' }] });
  assert.deepEqual(fs.readdirSync(first.dataDir), ['push.json'], 'and no other file is left behind');
  if (process.platform !== 'win32') assert.deepEqual([first.file, first.dataDir].map(f => (fs.statSync(f).mode & 0o777).toString(8)), ['600', '700'], 'only for your eyes');

  // The page gets a short id and a name, never an address or a key.
  const list = first.push.list(), all = JSON.stringify(list);
  assert.deepEqual(list, [{ id: p.id, name: 'My phone', added: START, last: SENT, failed: '' }, { id: q.id, name: 'A browser', added: START + 1000, last: SENT, failed: '' }]);
  for (const secret of [p.endpoint, q.endpoint, 'https:', 'fcm.googleapis', 'push.apple', ...Object.values(p.sub.keys), ...Object.values(q.sub.keys), key, first.saved().key.private]) assert.ok(!all.includes(secret), secret);

  // A new start on the same folder: the same key, the same devices, and a message that the browsers can read.
  const second = make({ dataDir: first.dataDir });
  assert.deepEqual([second.push.key(), second.push.list(), second.push.has(p.endpoint), second.push.idOf(q.endpoint)], [key, list, true, q.id]);
  second.clock.now += 5 * MIN;
  assert.deepEqual(await second.push.send(MESSAGE), [{ id: p.id, ok: true, status: 201 }, { id: q.id, ok: true, status: 201 }]);
  const [, jwt, k] = AUTH.exec(second.calls[0].headers.Authorization);
  assert.deepEqual([k, readToken(jwt, k).signed, p.read(second.calls[0].body), q.read(second.calls[1].body)], [key, true, MESSAGE, MESSAGE]);
  assert.deepEqual(second.saved().key, first.saved().key);
  assert.deepEqual(second.push.add(p.sub, 'My phone'), { id: p.id, fresh: false }, 'the browser is still known');
});

test('the file is written at once for a device or a key, and once a minute at most for times and failures', async () => {
  const { push, clock, service, saved } = make(), p = phone();
  const inFile = () => { const d = saved().devices[0]; return d && [d.last, d.fails, d.failed]; };
  push.add(p.sub);
  assert.deepEqual([Object.keys(saved()), inFile()], [['key', 'devices'], [0, 0, '']], 'the device, and with it the key');
  clock.now += 1000;
  await push.send(MESSAGE);
  assert.deepEqual([push.list()[0].last, inFile()], [START + 1000, [0, 0, '']], 'the file was written a second ago, so the time waits');
  service.answer = 403;
  clock.now += 58_000;
  await push.send(MESSAGE);
  assert.deepEqual([push.list()[0].failed, inFile()], [refused(403), [0, 0, '']]);
  clock.now += 1000;
  await push.send(MESSAGE);
  assert.deepEqual(inFile(), [START + 1000, 2, refused(403)], 'a minute after the last write');
  service.answer = 201;
  clock.now += 59_000;
  await push.send(MESSAGE);
  assert.deepEqual(inFile(), [START + 1000, 2, refused(403)]);
  // What must not wait is written at once, and takes the rest with it.
  const q = phone();
  push.add(q.sub);
  assert.deepEqual([inFile(), saved().devices.length], [[START + 119_000, 0, ''], 2]);
  clock.now += 1000;
  await push.send(MESSAGE, p.id);
  assert.equal(inFile()[0], START + 119_000);
  assert.equal(push.remove(q.id), true);
  assert.deepEqual([inFile(), saved().devices.length], [[START + 120_000, 0, ''], 1]);
  // What waits is written by itself when the minute is over: here 50 milliseconds are left of it.
  clock.now += 59_950;
  await push.send(MESSAGE);
  assert.equal(inFile()[0], START + 120_000);
  for (let i = 0; i < 100 && inFile()[0] === START + 120_000; i++) await new Promise(done => setTimeout(done, 20));
  assert.equal(inFile()[0], START + 179_950);
  // close() writes what still waits. After it nothing waits any more.
  clock.now += 1000;
  await push.send(MESSAGE);
  assert.equal(inFile()[0], START + 179_950);
  push.close();
  assert.equal(inFile()[0], START + 180_950);
  clock.now += 1000;
  await push.send(MESSAGE);
  assert.equal(inFile()[0], START + 181_950);
  push.close();
  // A Push that never had anything to keep writes no file, also not at the end.
  const empty = make();
  await empty.push.look([item('a')]);
  await empty.push.send(MESSAGE);
  empty.push.close();
  assert.deepEqual([fs.existsSync(empty.file), fs.existsSync(empty.dataDir)], [false, false]);
});

test('a line for the log goes to console.error when no other place is given', t => {
  const lines = [], dataDir = path.join(tempDir(), 'data');
  t.mock.method(console, 'error', (...parts) => lines.push(parts));
  write(path.join(dataDir, 'push.json'), 'damaged');
  const push = new Push({ dataDir });
  assert.equal(lines.length, 1);
  assert.match(lines[0][0], /^Push: the file push\.json could not be read, so push starts new\. The old file is kept as push\.json\.damaged-\d{13}\.$/);
  assert.deepEqual([lines[0].length, push.list()], [1, []]);
  // A log that fails does not stop anything.
  write(path.join(dataDir, 'push.json'), 'damaged again');
  assert.deepEqual(new Push({ dataDir, log: () => { throw new Error('the log is full'); } }).list(), []);
});

test('a damaged file is kept under another name, and push starts new', async () => {
  const kept = dir => fs.readdirSync(dir).filter(f => f !== 'push.json').sort();
  for (const text of ['{ "key": { "private": "abc', '', 'not JSON at all', '[]', 'null', '"text"', '5']) {
    const dataDir = path.join(tempDir(), 'data'), file = write(path.join(dataDir, 'push.json'), text);
    const { push, lines } = make({ dataDir }), aside = `push.json.damaged-${START}`;
    assert.deepEqual([push.list(), fs.existsSync(file), kept(dataDir), fs.readFileSync(path.join(dataDir, aside), 'utf8')], [[], false, [aside], text], text);
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(`^Push: the file push\\.json could not be (read|used), so push starts new\\. The old file is kept as push\\.json\\.damaged-${START}\\.$`));
    const key = push.key(), p = phone();
    push.add(p.sub);
    assert.deepEqual([JSON.parse(fs.readFileSync(file, 'utf8')).key.public, kept(dataDir), fs.readFileSync(path.join(dataDir, aside), 'utf8')], [key, [aside], text], 'the new file does not touch the old one');
    // It happens again at the same moment: the first one is not written over.
    fs.writeFileSync(file, `${text} again`);
    const next = make({ dataDir });
    assert.deepEqual([next.push.list(), kept(dataDir), fs.readFileSync(path.join(dataDir, aside), 'utf8'), fs.readFileSync(path.join(dataDir, `${aside}-2`), 'utf8')], [[], [aside, `${aside}-2`], text, `${text} again`]);
  }
});

test('a file whose key pair or devices cannot be used is kept too', async () => {
  const good = make(), p = phone(), q = phone(), r = phone();
  for (const one of [p, q, r]) good.push.add(one.sub);
  const whole = good.saved(), text = JSON.stringify(whole), aside = `push.json.damaged-${START}`;
  const start = change => { const dataDir = path.join(tempDir(), 'data'), s = JSON.parse(text); change(s); write(path.join(dataDir, 'push.json'), JSON.stringify(s)); return { ...make({ dataDir }), before: JSON.stringify(s) }; };

  // A key pair that is none: the devices only take messages that are signed with the old one, so they are worth nothing now.
  const otherKey = make().push.key();
  for (const change of [s => { s.key.public = otherKey; }, s => { s.key.private = b64(Buffer.alloc(32)); }, s => { s.key.private = s.key.private.slice(1); }, s => { delete s.key.public; }, s => { s.key = 'text'; }, s => { s.key = null; }]) {
    const { push, dataDir, before, lines } = start(change);
    assert.deepEqual([push.list(), fs.readdirSync(dataDir), fs.readFileSync(path.join(dataDir, aside), 'utf8'), lines.length], [[], [aside], before, 1]);
    assert.notEqual(push.key(), whole.key.public);
  }

  // Devices that may not get a message: they are left out, the old file is kept, and the rest goes on with the same key.
  const changes = { 'another host': d => { d.endpoint = 'https://push.example.com/abc'; }, 'not https': d => { d.endpoint = d.endpoint.replace('https:', 'http:'); }, 'a key that is no point': d => { d.p256dh = b64(Buffer.alloc(65, 4)); },
    'a short secret': d => { d.auth = d.auth.slice(4); }, 'no device at all': (d, s) => { s.devices[1] = 'text'; }, 'the same device twice': (d, s) => { s.devices[1] = { ...s.devices[0] }; } };
  for (const [why, change] of Object.entries(changes)) {
    const { push, dataDir, before, calls, lines, saved } = start(s => change(s.devices[1], s));
    assert.deepEqual([push.list().map(d => d.id), push.key(), fs.readFileSync(path.join(dataDir, aside), 'utf8')], [[p.id, r.id], whole.key.public, before], why);
    assert.deepEqual([saved().devices.map(d => d.endpoint), saved().key, fs.readdirSync(dataDir).sort()], [[p.endpoint, r.endpoint], whole.key, ['push.json', aside]], why);
    assert.deepEqual(lines, [`Push: some devices in push.json could not be used. The old file is kept as ${aside}.`]);
    await push.send(MESSAGE);
    assert.deepEqual(calls.map(c => c.url), [p.endpoint, r.endpoint], 'no message goes to the one that was left out');
  }
  const { push, dataDir, lines } = start(s => { s.devices = 'text'; });
  assert.deepEqual([push.list(), push.key(), fs.readdirSync(dataDir).sort(), lines.length], [[], whole.key.public, ['push.json', aside], 1]);

  // Small things are set right without a word: a name, a time, a count, a text that push.js did not write.
  const odd = start(s => { Object.assign(s.devices[0], { name: 'My\u0000 phone\n', added: 'text', last: -5, fails: 2.5, failed: '<b>look</b>' }); Object.assign(s.devices[2], { failed: refused(403), fails: 3, extra: 'left out' }); });
  assert.deepEqual([odd.push.list(), odd.lines, fs.readdirSync(odd.dataDir)], [[{ id: p.id, name: 'My phone', added: 0, last: 0, failed: '' }, { id: q.id, name: 'A browser', added: START, last: 0, failed: '' }, { id: r.id, name: 'A browser', added: START, last: 0, failed: refused(403) }], [], ['push.json']]);

  // Files from which nothing is missing: no key yet, or no devices.
  for (const [saved, key] of [[{}, false], [{ devices: [] }, false], [{ key: whole.key }, true], [{ key: whole.key, devices: [] }, true]]) {
    const dataDir = path.join(tempDir(), 'data');
    write(path.join(dataDir, 'push.json'), JSON.stringify(saved));
    const m = make({ dataDir });
    assert.deepEqual([m.push.list(), m.lines, fs.readdirSync(dataDir), fs.readFileSync(m.file, 'utf8'), m.push.key() === whole.key.public], [[], [], ['push.json'], JSON.stringify(saved), key]);
  }
});

test('a key with zeros at its front comes back from the file as the same key', async () => {
  let ecdh;
  do { ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys(); } while (ecdh.getPrivateKey().length === 32);
  const dataDir = path.join(tempDir(), 'data'), secret = Buffer.concat([Buffer.alloc(32 - ecdh.getPrivateKey().length), ecdh.getPrivateKey()]), p = phone();
  write(path.join(dataDir, 'push.json'), JSON.stringify({ key: { private: b64(secret), public: b64(ecdh.getPublicKey()) }, devices: [] }));
  const { push, calls, lines } = make({ dataDir });
  assert.deepEqual([push.key(), lines, secret[0]], [b64(ecdh.getPublicKey()), [], 0]);
  push.add(p.sub);
  await push.send(MESSAGE);
  const [, jwt, k] = AUTH.exec(calls[0].headers.Authorization);
  assert.deepEqual([k, readToken(jwt, k).signed, JSON.parse(fs.readFileSync(push.file, 'utf8')).key.private], [b64(ecdh.getPublicKey()), true, b64(secret)]);
});

test('when the file cannot be written, the page hears it and nothing is changed', async () => {
  const dir = tempDir(), inTheWay = write(path.join(dir, 'data'), 'a file where the folder should be'), p = phone();
  const { push, lines, calls } = make({ dataDir: inTheWay });
  assert.throws(() => push.key(), NOT_SAVED);
  assert.throws(() => push.add(p.sub), NOT_SAVED);
  assert.deepEqual([push.list(), push.has(p.endpoint), await push.send(MESSAGE), calls.length, fs.readFileSync(inTheWay, 'utf8')], [[], false, [], 0, 'a file where the folder should be']);
  assert.equal(lines.length, 2);
  for (const line of lines) assert.match(line, /^Push: the file push\.json could not be written \([A-Z]+\)\.$/);

  // Later the disk is fine again.
  const good = make(), q = phone(), r = phone();
  good.push.add(q.sub);
  good.push.add(r.sub);
  const folder = good.dataDir, away = `${folder}-away`;
  fs.renameSync(folder, away);
  fs.writeFileSync(folder, 'in the way');
  assert.throws(() => good.push.remove(q.id), NOT_SAVED);
  assert.throws(() => good.push.add(q.sub, 'New name'), NOT_SAVED);
  assert.throws(() => good.push.add(p.sub), NOT_SAVED);
  assert.deepEqual(good.push.list().map(d => [d.id, d.name]), [[q.id, 'A browser'], [r.id, 'A browser']], 'as before');
  good.service.answer = 404;
  good.clock.now += 5 * MIN;
  assert.deepEqual((await good.push.send(MESSAGE, q.id)).map(x => x.status), [404]);
  assert.deepEqual(good.push.list().map(d => d.id), [r.id], 'a device that is gone gets no more messages, also when the file cannot say so yet');
  fs.rmSync(folder);
  fs.renameSync(away, folder);
  good.push.close();
  assert.deepEqual(good.saved().devices.map(d => d.endpoint), [r.endpoint], 'and it is written as soon as that works again');
});

// ---------------------------------------------------------------- what may be seen

test('no log line has an address, a key or the text of a message', async () => {
  const p = phone(), q = phone('https://web.push.apple.com/QAmno345'), dataDir = path.join(tempDir(), 'data');
  const text = { title: 'A secret title', body: 'A secret body', tag: 'secret-tag', id: 'secret-id' };
  write(path.join(dataDir, 'push.json'), '{ "damaged": ');
  const { push, lines, service, clock, saved } = make({ dataDir });
  const privateKey = () => saved().key.private;
  push.add(p.sub, 'A secret name');
  push.add(q.sub);
  const secrets = [p.endpoint, q.endpoint, p.endpoint.split('/').pop(), 'QAmno345', 'fcm.googleapis.com', 'web.push.apple.com', ...Object.values(p.sub.keys), ...Object.values(q.sub.keys), push.key(), privateKey(), ...Object.values(text), 'A secret name', dataDir, path.dirname(dataDir)];
  // Every way a message can fail. The error of the push service names the address, as some errors of Node.js do.
  for (const answer of [201, 500, 429, new Error(`connect ECONNREFUSED ${p.endpoint}`), () => { throw new Error(`cannot reach ${q.endpoint} with ${q.sub.keys.auth}`); }, 403, 403, 403, 403, 403]) {
    clock.now += 2 * MIN;
    service.answer = answer;
    await push.send(text);
  }
  assert.deepEqual(push.list(), [], 'both were removed after five refusals');
  push.add(p.sub);
  service.answer = 410;
  await push.look([]);
  await push.look([{ key: 'k', id: text.id, title: text.title, body: text.body }]);
  // The file with one device of another push service in it, and then a folder that cannot be written.
  push.add(q.sub);
  const s = saved();
  s.devices[0].endpoint = 'https://push.example.com/secret-address';
  fs.writeFileSync(push.file, JSON.stringify(s));
  const again = make({ dataDir, log: line => lines.push(line) });
  fs.renameSync(dataDir, `${dataDir}-away`);
  fs.writeFileSync(dataDir, 'in the way');
  assert.throws(() => again.push.add(p.sub), NOT_SAVED);
  fs.rmSync(dataDir);
  fs.renameSync(`${dataDir}-away`, dataDir);

  assert.deepEqual(lines.map(l => l.replace(/\d{13}(-\d)?/, 'TIME').replace(/\([A-Z]+\)/, '(CODE)')), [
    'Push: the file push.json could not be read, so push starts new. The old file is kept as push.json.damaged-TIME.',
    'Push: a device was removed, the push service refused five messages in a row.',
    'Push: a device was removed, the push service refused five messages in a row.',
    'Push: a device was removed, the push service says it is gone.',
    'Push: some devices in push.json could not be used. The old file is kept as push.json.damaged-TIME.',
    'Push: the file push.json could not be written (CODE).',
  ]);
  for (const line of lines) for (const secret of [...secrets, 'secret-address', 'push.example.com']) assert.ok(!line.includes(secret), `${line} / ${secret}`);
  for (const line of lines) assert.match(line, /^Push: [\w ,.()-]+$/, 'short and plain');
});

// ---------------------------------------------------------------- the request itself

/** A pretend push service on this computer. answer(res, call) says what it does with a request. */
test('post() gives each address of a push service three seconds: Node.js alone gives 250 ms, too short for one far away', async () => {
  const asked = [];
  const lib = { request(url, options) {
    asked.push({ url: String(url), ...options });
    const req = new (require('node:events').EventEmitter)();
    req.destroy = () => req;
    req.end = () => { setImmediate(() => { req.emit('response', { statusCode: 201, on() {}, resume() {} }); req.emit('close'); }); return req; };
    return req;
  } };
  assert.deepEqual(await post('https://fcm.googleapis.com/fcm/send/abc', { headers: { TTL: 60 }, body: Buffer.from('x') }, lib), { status: 201 });
  assert.deepEqual(asked, [{ url: 'https://fcm.googleapis.com/fcm/send/abc', method: 'POST', headers: { TTL: 60 }, autoSelectFamilyAttemptTimeout: 3000 }]);
});

async function listen(t, answer) {
  const seen = [], sockets = new Set();
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', d => parts.push(d)).on('end', () => { const call = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(parts) }; seen.push(call); answer(res, call); });
  });
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  t.after(() => { server.closeAllConnections(); return new Promise(done => server.close(done)); });
  return { seen, sockets, url: `http://127.0.0.1:${server.address().port}` };
}

test('post() sends the request as it is and gives only the status', { timeout: 60_000 }, async t => {
  const answers = [];
  const { seen, url } = await listen(t, res => { const [status, headers, text] = answers.shift(); res.writeHead(status, headers); res.end(text); });
  const body = crypto.randomBytes(300), headers = { TTL: 3600, Urgency: 'high', Topic: 'abc_-123', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', 'Content-Length': body.length, Authorization: 'vapid t=a.b.c, k=d' };
  answers.push([201, { Location: '/message/1', 'Set-Cookie': 'a=b' }, 'An answer that nobody wants']);
  assert.deepEqual(await post(`${url}/fcm/send/abc?d=e`, { headers, body }, http), { status: 201 });
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].method, seen[0].url, seen[0].body.equals(body)], ['POST', '/fcm/send/abc?d=e', true]);
  const { host, connection, ...sent } = seen[0].headers;
  assert.deepEqual(sent, { ttl: '3600', urgency: 'high', topic: 'abc_-123', 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', 'content-length': '300', authorization: 'vapid t=a.b.c, k=d' }, 'these headers and no others');
  assert.equal(host, url.slice(7));
  // A redirect is not followed, and every other status is only told.
  answers.push([302, { Location: `${url}/other` }, '']);
  assert.deepEqual([await post(`${url}/a`, { headers, body }, http), seen.length, seen[1].url], [{ status: 302 }, 2, '/a']);
  answers.push([307, { Location: `${url}/other` }, ''], [404, {}, 'gone'], [410, {}, ''], [429, { 'Retry-After': '5' }, ''], [500, {}, 'x'.repeat(100_000)], [204, {}, '']);
  const got = [];
  for (let i = 0; i < 6; i++) got.push((await post(`${url}/b`, { headers, body }, http)).status);
  assert.deepEqual([got, seen.length, seen.map(c => c.url).includes('/other')], [[307, 404, 410, 429, 500, 204], 8, false]);
  // Text works as a body too, and so does nothing at all.
  answers.push([201, {}, ''], [201, {}, '']);
  await post(`${url}/c`, { body: 'text' }, http);
  await post(`${url}/d`, undefined, http);
  assert.deepEqual(seen.slice(8).map(c => [c.method, c.url, c.body.toString()]), [['POST', '/c', 'text'], ['POST', '/d', '']]);
});

test('post() gives up when no answer comes, and does not wait for the end of a long answer', { timeout: 60_000 }, async t => {
  const quiet = await listen(t, () => {});                                    // it takes the request and never says anything
  const began = Date.now(), tooLong = new Promise(done => setTimeout(done, 10_000, 'post() still waits').unref());
  await assert.rejects(Promise.race([post(`${quiet.url}/abc`, { body: 'x', timeout: 300 }, http), tooLong]), /^Error: The push service did not answer in time\.$/);
  const took = Date.now() - began;
  assert.ok(took >= 250 && took < 5000, `it took ${took} ms`);
  await new Promise(done => setTimeout(done, 100));
  assert.deepEqual([quiet.seen.length, quiet.sockets.size], [1, 0], 'the connection is closed');

  // The status comes, and then the answer goes on and on: the status is told at once, and the connection ends in time.
  const endless = await listen(t, res => { res.writeHead(201); const timer = setInterval(() => res.write('more and more '), 20); res.on('close', () => clearInterval(timer)); });
  const start = Date.now();
  assert.deepEqual(await post(`${endless.url}/abc`, { body: 'x', timeout: 400 }, http), { status: 201 });
  assert.ok(Date.now() - start < 350, 'not after the whole time');
  assert.equal(endless.sockets.size, 1);
  await new Promise(done => setTimeout(done, 700));
  assert.equal(endless.sockets.size, 0, 'closed after the time is up');

  // A big answer is read to its end and thrown away, so the push service is not left waiting with it.
  let answer = null;
  const watched = { request: (...how) => http.request(...how).on('response', res => { answer = res; }) };
  const big = await listen(t, res => { res.writeHead(201); res.end(Buffer.alloc(5 << 20, 'x')); });
  assert.deepEqual(await post(`${big.url}/abc`, { body: 'x', timeout: 8000 }, watched), { status: 201 });
  for (let i = 0; i < 300 && !answer.readableEnded; i++) await new Promise(done => setTimeout(done, 20));
  assert.deepEqual([answer.readableEnded, answer.complete, answer.readableLength], [true, true, 0], 'all 5 MB were read, and nothing of them is kept');

  // Nobody listens there, or the connection breaks.
  const closed = http.createServer();
  await new Promise(done => closed.listen(0, '127.0.0.1', done));
  const { port } = closed.address();
  await new Promise(done => closed.close(done));
  await assert.rejects(post(`http://127.0.0.1:${port}/abc`, { body: 'x' }, http), e => e.code === 'ECONNREFUSED');
  const broken = await listen(t, res => res.socket.destroy());
  await assert.rejects(post(`${broken.url}/abc`, { body: 'x' }, http));
  await assert.rejects(post('not an address', { body: 'x' }, http));
  await assert.rejects(post('https://fcm.googleapis.com/fcm/send/abc', { body: 'x' }, http), 'node:http does not speak https');
});

test('a whole message through post(): what arrives at the push service is what the browser can open', { timeout: 60_000 }, async t => {
  const { seen, url } = await listen(t, res => { res.writeHead(201); res.end(); }), p = phone();
  const { push } = make({ request: (address, options) => post(address.replace('https://fcm.googleapis.com', url), options, http) });
  push.add(p.sub);
  assert.deepEqual(await push.send(MESSAGE), [{ id: p.id, ok: true, status: 201 }]);
  const { method, headers, body } = seen[0];
  assert.deepEqual([method, seen[0].url, p.read(body)], ['POST', new URL(p.endpoint).pathname, MESSAGE]);
  assert.deepEqual([headers.ttl, headers.urgency, headers.topic, headers['content-encoding'], headers['content-type'], headers['content-length']], ['3600', 'high', b64(sha('session-1')).slice(0, 32), 'aes128gcm', 'application/octet-stream', String(body.length)]);
  const [, jwt, k] = AUTH.exec(headers.authorization);
  assert.deepEqual([k, readToken(jwt, k).signed, readToken(jwt, k).claims.aud], [push.key(), true, 'https://fcm.googleapis.com']);
});
