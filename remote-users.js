'use strict';
/*
 * remote-users.js: Remote User. See another person's Claude Watch (Now and Report) on your own page.
 *
 * Their computer is reached through their ngrok link, which leads to their phone door (remote.js). Adding them trades the 6-digit
 * code of that computer for the same sign-in a phone gets. Only reading is passed on: nothing here can answer or change anything there.
 * Kept in data/remote-users.json (names, links, sign-ins sealed with AES-256-GCM) and data/remote-users.key. Never share either.
 *
 * Nothing runs by itself: another computer is asked only while its page is open, or when the list of users is opened.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const NGROK = /^(?:[a-z0-9-]+\.)+(?:ngrok-free\.app|ngrok-free\.dev|ngrok\.app|ngrok\.dev|ngrok\.io)$/;
const TEXT = {
  offline: "Can't reach this computer. Check that Claude Watch, its phone access and ngrok are all on.",
  'not-claude-watch': 'Claude Watch was not found at this link. Start ngrok there with: ngrok http https://localhost:4319',
  'wrong-code': 'Wrong or expired code. Make a new code on that computer and try again.',
  'sign-in': 'The sign-in has ended. Enter a new 6-digit code.',
  busy: 'Too many wrong codes. Wait ten minutes and try again.',
};
/** The only things asked of another computer. */
const READ = new Set(['ping', 'state', 'session', 'report', 'report.csv']);
/** The page asks every 3 seconds, but ngrok counts every request, so an answer is used again for a short time. */
const FRESH = { state: 8000, report: 30_000 };
const MOST = 30;

const problem = (name, status = 502) => Object.assign(new Error(TEXT[name]), { problem: name, status });
const bad = (text, status = 400) => Object.assign(new Error(text), { status });

/** The origin of a pasted ngrok link, or null. Only ngrok https addresses, so this computer cannot be made to ask anything else. */
function ngrokOrigin(text) {
  if (typeof text !== 'string' || text.length > 300) return null;
  let s = text.trim();
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && NGROK.test(u.hostname) ? u.origin : null;
  } catch { return null; }
}

/** Another computer's sessions for looking only: no reply box and no "set it up" hint, whatever that computer allows its phones. */
function viewOnly(body) {
  const data = JSON.parse(body);
  for (const s of Array.isArray(data.sessions) ? data.sessions : [data]) if (s && typeof s === 'object') { delete s.ask; delete s.hint; delete s.ticket; }
  return JSON.stringify(data);
}

class RemoteUsers {
  constructor({ dataDir, fetchFn = fetch, now = Date.now }) {
    this.file = path.join(dataDir, 'remote-users.json');
    this.keyFile = path.join(dataDir, 'remote-users.key');
    this.fetch = fetchFn;
    this.now = now;
    this.kept = new Map();                         // user id + request → { tag, body, at, ahead }
    this.people = [];
    try { const list = JSON.parse(fs.readFileSync(this.file, 'utf8')); if (Array.isArray(list)) this.people = list; } catch { /* nobody added yet */ }
  }

  // -------------------------------------------------------------- the list

  key() {
    if (this.secret) return this.secret;
    fs.mkdirSync(path.dirname(this.keyFile), { recursive: true, mode: 0o700 });
    try { fs.writeFileSync(this.keyFile, crypto.randomBytes(32), { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    return (this.secret = fs.readFileSync(this.keyFile));
  }
  seal(text) {
    const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', this.key(), iv);
    const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  }
  open(sealed) {
    try {
      const b = Buffer.from(sealed, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', this.key(), b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    } catch { throw problem('sign-in'); }          // the key file was lost or changed
  }
  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(this.file, JSON.stringify(this.people, null, 2), { mode: 0o600 });
  }

  has(id) { return this.people.some(p => p.id === id); }
  person(id) {
    const p = this.people.find(x => x.id === id);
    if (!p) throw bad('This user is not there any more.', 404);
    return p;
  }

  /** Who is saved, never the sign-in. With check, also whether each computer answers. */
  async list({ check = false } = {}) {
    const show = ({ id, name, link }) => ({ id, name, link });
    if (!check) return { users: this.people.map(show) };
    return { users: await Promise.all(this.people.map(async p => {
      try { await this.ping(p.link, this.open(p.token)); return { ...show(p), status: 'online' }; } catch (e) { return { ...show(p), status: e.problem || 'offline' }; }
    })) };
  }

  /** Adds a user, or with an id changes one. A new link keeps the old sign-in when that computer still knows it. */
  async put({ id, name, link, code } = {}) {
    const old = id ? this.person(String(id)) : null;
    const who = typeof name === 'string' ? name.trim().slice(0, 60) : '';
    const at = ngrokOrigin(link), digits = typeof code === 'string' ? code.replace(/\D/g, '') : '';
    if (!who) throw bad('Enter a name.');
    if (!at) throw bad('This is not a valid ngrok link. It looks like something.ngrok-free.app');
    if ((!old || digits) && digits.length !== 6) throw bad('The code has 6 digits.');
    const same = this.people.find(p => p.link === at && p !== old);
    if (same) throw bad(`This link is already saved for ${same.name}.`, 409);
    if (!old && this.people.length >= MOST) throw bad(`No more than ${MOST} users.`);
    let token = old && old.token;
    if (digits) token = this.seal(await this.pair(at, digits));
    else if (at !== old.link) await this.ping(at, this.open(token), true);
    const p = { id: old ? old.id : crypto.randomUUID(), name: who, link: at, token };
    if (old) this.people[this.people.indexOf(old)] = p; else this.people.push(p);
    this.forget(p.id);
    this.save();
    return { user: { id: p.id, name: p.name, link: p.link } };
  }

  remove(id) {
    const p = this.person(String(id));
    this.people.splice(this.people.indexOf(p), 1);
    this.forget(p.id);
    this.save();
    return { ok: true };
  }
  forget(id) { for (const k of this.kept.keys()) if (k.startsWith(`${id} `)) this.kept.delete(k); }

  // -------------------------------------------------------------- the other computer

  async call(link, pathname, { headers = {}, ...init } = {}) {
    let r;
    try {
      r = await this.fetch(link + pathname, { ...init, redirect: 'manual', cache: 'no-store', signal: AbortSignal.timeout(12_000),
        headers: { 'ngrok-skip-browser-warning': '1', 'User-Agent': 'claude-watch', ...headers } });
    } catch { throw problem('offline'); }
    if (r.headers.has('ngrok-error-code') || r.status === 502 || r.status === 504) throw problem('offline');
    return r;
  }
  async body(r) { try { return await r.text(); } catch { throw problem('offline'); } }

  /** Before a code or a sign-in is sent anywhere: is this the phone door of Claude Watch? */
  async check(link) {
    const r = await this.call(link, '/login.html');
    if (r.status !== 200 || !(await this.body(r)).includes('Claude Watch')) throw problem('not-claude-watch');
  }

  async pair(link, code) {
    await this.check(link);
    const r = await this.call(link, '/api/pair', { method: 'POST', body: code, headers: { 'Content-Type': 'text/plain' } });
    if (r.status === 429) throw problem('busy', 429);
    if (r.status === 403) throw problem('wrong-code', 403);
    const token = r.headers.getSetCookie().map(c => (/^cw=([A-Za-z0-9_-]{20,100})(?:;|$)/.exec(c) || [])[1]).find(Boolean);
    if (r.status !== 200 || !token) throw problem('not-claude-watch');
    return token;
  }

  async ping(link, token, isNew = false) {
    if (isNew) await this.check(link);
    const r = await this.call(link, '/api/ping', { headers: { Cookie: `cw=${token}` } });
    if (r.status === 401) throw problem('sign-in');
    let got = null;
    if (r.status === 200) try { got = JSON.parse(await this.body(r)); } catch { /* not Claude Watch */ }
    if (!got || got.app !== 'claude-watch') throw problem('not-claude-watch');
  }

  /**
   * One request of a user's page: name is what comes after api/, search the ?… and have the X-Tag the page has already.
   * Gives back { status, type, body, tag, now }.
   */
  async relay(id, name, search = '', have = '') {
    const p = this.person(id);
    if (!READ.has(name)) throw bad('Only from this computer.', 403);
    const key = `${p.id} ${name}${search}`, keep = FRESH[name];
    const give = k => (have === k.tag ? { status: 204, tag: k.tag, now: this.now() + k.ahead } : { status: 200, type: k.type, body: k.body, tag: k.tag, now: this.now() + k.ahead });
    const had = keep ? this.kept.get(key) : undefined;
    if (had && this.now() - had.at < keep) return give(had);
    const r = await this.call(p.link, `/api/${name}${search}`, { headers: { Cookie: `cw=${this.open(p.token)}`, ...(had ? { 'X-Have': had.tag } : {}) } });
    if (r.status === 401) throw problem('sign-in');
    const tag = r.headers.get('x-tag') || '', ahead = (Number(r.headers.get('x-now')) || this.now()) - this.now();
    if (r.status === 204 && had) { Object.assign(had, { at: this.now(), ahead }); return give(had); }
    if (r.status === 404 && name === 'session') return { status: 404, type: 'text/plain; charset=utf-8', body: 'This session is not on the dashboard any more.', now: this.now() + ahead };
    if (r.status === 409) throw bad('No repo is chosen on their computer yet.', 409);
    // Only the kinds of answers Claude Watch gives, so that a strange server behind a link cannot put a page here.
    const type = (/^(?:application\/json|text\/csv)\b/.exec(r.headers.get('content-type') || '') || [])[0];
    if (r.status !== 200 || !type) throw problem('not-claude-watch');
    let body = await this.body(r);
    if (name === 'state' || name === 'session') try { body = viewOnly(body); } catch { throw problem('not-claude-watch'); }
    const got = { tag, type: `${type}; charset=utf-8`, body, at: this.now(), ahead };
    if (keep && tag) {
      if (this.kept.size > 50) this.kept.clear();
      this.kept.set(key, got);
      return give(got);
    }
    return { status: 200, type: got.type, body, tag, now: this.now() + ahead };
  }
}

module.exports = { RemoteUsers, ngrokOrigin };
