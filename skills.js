'use strict';
/*
 * skills.js: which skills were used on this computer, how often, when and where. For the tab "Connectors & skills".
 *
 * It only reads the logs of Claude, in its own thread, and asks nobody. A log says three things: Claude called the tool "Skill"
 * (Claude chose the skill), you typed "/name" (you chose it), and the list of the skills that a session could use (so a skill
 * that nobody used yet is in the list with 0). Only names, times, session ids and folders are taken: never the text of a skill,
 * never what was typed after its name.
 *
 * data/skills.json remembers how far each log was read and every use, because Claude removes old logs. A log is read once, and
 * later only what was added to it. The first look goes through all logs and can take a few minutes; the page shows how far it is.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

const EVERY = 30_000;               // the thread looks again after this time, and only while a page asks
const ASKED = 120_000;              // so long after the last question of a page it still looks
const CHUNK = 8 << 20;              // bytes read at once
const LINE = 64 << 20;              // a longer line is left out
const MOST = 200_000;               // uses that are kept: the oldest go first
const SHOWN = 300;                  // uses of one skill that a page gets
const NAME = /^[A-Za-z0-9][\w:.\- ]{0,99}$/;
const NEEDLES = ['"name":"Skill"', '"skill_listing"', '<command-name>'].map(s => Buffer.from(s));
const RANGES = { today: 0, 7: 7, 30: 30, all: Infinity };

const nameOf = v => { const s = typeof v === 'string' ? v.trim().replace(/^\//, '') : ''; return NAME.test(s) ? s : ''; };

/** What one log line says about skills: { uses: [{ id, skill, at, sid, cwd, by, auto }], known: [names] }, or null. */
function lineOf(text) {
  let e;
  try { e = JSON.parse(text); } catch { return null; }
  if (!e || typeof e !== 'object') return null;
  const at = Date.parse(e.timestamp) || 0, sid = typeof e.sessionId === 'string' ? e.sessionId.slice(0, 80) : '', cwd = typeof e.cwd === 'string' ? e.cwd.slice(0, 500) : '';
  const auto = typeof e.entrypoint === 'string' && /^sdk/.test(e.entrypoint), m = e.message && typeof e.message === 'object' ? e.message : {};
  if (e.type === 'attachment' && e.attachment && e.attachment.type === 'skill_listing') {
    return { uses: [], known: (Array.isArray(e.attachment.names) ? e.attachment.names : []).map(nameOf).filter(Boolean).slice(0, 2000) };
  }
  if (e.type === 'assistant' && Array.isArray(m.content)) {
    const uses = [];
    for (const c of m.content) {
      const skill = c && c.type === 'tool_use' && c.name === 'Skill' && c.input ? nameOf(c.input.skill) : '';
      if (skill && at && typeof c.id === 'string') uses.push({ id: c.id.slice(0, 80), skill, at, sid, cwd, by: 'claude', auto });
    }
    return uses.length ? { uses, known: [] } : null;
  }
  if (e.type === 'user' && !e.isMeta && !e.isSidechain && at && typeof e.uuid === 'string') {
    const c = m.content, s = typeof c === 'string' ? c : Array.isArray(c) && c[0] && typeof c[0].text === 'string' ? c[0].text : '';
    if (!/^\s*<command-(?:name|message)>/.test(s.slice(0, 40))) return null;
    const skill = nameOf((/<command-name>([^<]{1,110})<\/command-name>/.exec(s.slice(0, 2000)) || [])[1]);
    return skill ? { uses: [{ id: e.uuid.slice(0, 80), skill, at, sid, cwd, by: 'you', auto }], known: [] } : null;
  }
  return null;
}

/** Every log of a Claude folder: those of the sessions, and those of their helpers. */
function logsOf(folder) {
  const out = [], list = dir => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  const projects = path.join(folder, 'projects');
  for (const p of list(projects)) {
    if (!p.isDirectory()) continue;
    const dir = path.join(projects, p.name);
    for (const f of list(dir)) {
      if (f.isFile() && f.name.endsWith('.jsonl')) out.push(path.join(dir, f.name));
      else if (f.isDirectory()) for (const h of list(path.join(dir, f.name, 'subagents'))) if (h.isFile() && h.name.endsWith('.jsonl')) out.push(path.join(dir, f.name, 'subagents', h.name));
    }
  }
  return out;
}

/** The thread's side: reads what is new in the logs and keeps data/skills.json. */
class Reader {
  constructor(file) {
    this.file = file;
    this.files = new Map();          // log -> bytes that were read
    this.uses = new Map();           // id -> [skill, at, sid, cwd, by, auto]
    this.known = new Set();
    this.first = true;               // no look has gone through all logs yet
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [f, n] of Object.entries(s.files || {})) if (Number.isFinite(n)) this.files.set(f, n);
      for (const u of Array.isArray(s.uses) ? s.uses : []) if (Array.isArray(u) && nameOf(u[1]) && Number.isFinite(u[2])) this.uses.set(String(u[0]), [u[1], u[2], String(u[3] || ''), String(u[4] || ''), u[5] === 'you' ? 'you' : 'claude', u[6] === true]);
      for (const k of Array.isArray(s.known) ? s.known : []) if (nameOf(k)) this.known.add(k);
      this.first = s.done !== true;
    } catch (e) {
      if (e.code !== 'ENOENT') try { fs.renameSync(file, `${file}.damaged-${Date.now()}`); } catch { /* then it is written over */ }
    }
  }

  /** Reads one log from where it was left. A log that got shorter is another one: it is read from its start. */
  read(log, size) {
    let from = this.files.get(log) || 0, changed = false;
    if (size < from) from = 0;
    if (size === from) return false;
    let fd;
    try { fd = fs.openSync(log, 'r'); } catch { return false; }
    try {
      const buf = Buffer.allocUnsafe(CHUNK);
      let rest = null, pos = from, skip = false;
      while (pos < size) {
        const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
        if (n <= 0) break;
        let start = 0;
        for (let nl; (nl = buf.indexOf(10, start)) >= 0 && nl < n; start = nl + 1) {
          const line = rest ? Buffer.concat([rest, buf.subarray(start, nl)]) : buf.subarray(start, nl);
          if (!skip && NEEDLES.some(x => line.includes(x)) && this.take(line.toString('utf8'))) changed = true;
          rest = null; skip = false;
          from = pos + nl + 1;                       // a whole line was read up to here
        }
        if (start < n && !skip) {
          rest = rest ? Buffer.concat([rest, buf.subarray(start, n)]) : Buffer.from(buf.subarray(start, n));
          if (rest.length > LINE) { rest = null; skip = true; }
        }
        pos += n;
      }
    } catch { /* what was read counts, the rest next time */ } finally { fs.closeSync(fd); }
    this.files.set(log, from);
    return changed;
  }

  take(text) {
    const said = lineOf(text);
    if (!said) return false;
    let changed = false;
    for (const k of said.known) if (!this.known.has(k)) { this.known.add(k); changed = true; }
    for (const u of said.uses) if (!this.uses.has(u.id)) { this.uses.set(u.id, [u.skill, u.at, u.sid, u.cwd, u.by, u.auto]); changed = true; }
    return changed;
  }

  /** One look at all logs of these Claude folders. tell(done, all) says how far the first one is. */
  look(folders, tell = () => {}) {
    const logs = [];
    for (const folder of folders) for (const log of logsOf(folder)) { try { logs.push([log, fs.statSync(log).size]); } catch { /* gone */ } }
    let changed = false, done = 0, told = Date.now(), bytes = 0;
    for (const [log, size] of logs) {
      const before = this.files.get(log) || 0;
      if (this.read(log, size)) changed = true;
      if ((this.files.get(log) || 0) !== before) changed = true;
      bytes += Math.abs(size - before);
      done++;
      if (this.first && Date.now() - told > 1000) { told = Date.now(); tell(done, logs.length); if (bytes > 1 << 30) { bytes = 0; this.save(); } }
    }
    if (this.uses.size > MOST) for (const [id] of [...this.uses].sort((a, b) => a[1][1] - b[1][1]).slice(0, this.uses.size - MOST)) this.uses.delete(id);
    if (this.first) { this.first = false; changed = true; }
    if (changed) this.save();
    return changed;
  }

  save() {
    const text = JSON.stringify({ done: !this.first, known: [...this.known], files: Object.fromEntries(this.files), uses: [...this.uses].map(([id, u]) => [id, ...u]) });
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(`${this.file}.tmp`, text, { mode: 0o600 });
      fs.renameSync(`${this.file}.tmp`, this.file);
    } catch { /* next time */ }
  }

  /** What the server keeps: the uses and the known names, without the list of logs. */
  all() { return { known: [...this.known], uses: [...this.uses.values()] }; }
}

/** The server's side. list() and uses() are quick: they only look at what the thread sent last. */
class Skills {
  constructor({ dataDir, folders = () => [], now = Date.now, every = EVERY }) {
    Object.assign(this, { file: path.join(dataDir, 'skills.json'), folders, now, every });
    this.data = { known: [], uses: [] };
    this.state = 'reading';          // 'reading' until the first look is through, then 'ready'
    this.progress = null;            // { done, all } during the first look
    this.asked = -Infinity;
    this.worker = null;
    this.at = 0;
    this.closed = false;
  }

  /** Somebody looks: the thread starts, and looks again every 30 seconds while pages ask. */
  seen() {
    this.asked = this.now();
    if (this.worker || this.closed) return;
    const worker = this.worker = new Worker(__filename, { workerData: { skills: this.file } });
    worker.on('message', m => {
      if (m.progress) this.progress = m.progress;
      if (m.data) this.data = m.data;
      if (m.data && !m.first) { this.state = 'ready'; this.progress = null; this.at = this.now(); }
      if (m.same) { this.state = 'ready'; this.progress = null; this.at = this.now(); }
    });
    worker.on('error', () => {});
    worker.on('exit', () => { if (this.worker === worker) this.worker = null; clearInterval(timer); });
    const look = () => { if (this.now() - this.asked < ASKED) worker.postMessage({ look: this.folders() }); };
    const timer = setInterval(look, this.every);
    timer.unref();
    worker.unref();
    look();
  }

  inRange(range) {
    const days = RANGES[range] === undefined ? Infinity : RANGES[range], now = this.now();
    if (days === Infinity) return 0;
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime() - days * 86_400_000 + (days ? 86_400_000 : 0);
  }

  /**
   * Every skill with its numbers for a period ('today', '7', '30', 'all'): [{ name, claude, you, runs, last }]. claude: Claude chose it,
   * you: you typed it, runs: of those, in automatic runs. A typed "/name" counts only when it is a skill: one that a session listed, or
   * that Claude also called. So "/model" and the like are not in the list. Skills that nobody used are there with 0.
   */
  list(range = 'all') {
    this.seen();
    const from = this.inRange(range), rows = new Map(), row = name => rows.get(name) || rows.set(name, { name, claude: 0, you: 0, runs: 0, last: 0 }).get(name);
    const real = new Set(this.data.known);
    for (const u of this.data.uses) if (u[4] === 'claude') real.add(u[0]);
    for (const name of real) row(name);
    for (const [skill, at, , , by, auto] of this.data.uses) {
      if (!real.has(skill)) continue;
      const r = row(skill);
      if (at > r.last) r.last = at;
      if (at < from) continue;
      r[by === 'you' ? 'you' : 'claude']++;
      if (auto) r.runs++;
    }
    const skills = [...rows.values()].sort((a, b) => (b.claude + b.you) - (a.claude + a.you) || b.last - a.last || a.name.localeCompare(b.name, 'en'));
    return { state: this.state, progress: this.progress, at: this.at, range: RANGES[range] === undefined ? 'all' : String(range), used: skills.filter(s => s.claude + s.you).length, skills };
  }

  /** The uses of one skill in a period, the newest first: [{ at, sid, cwd, by, auto }], 300 at most, and how many there are. */
  uses(name, range = 'all') {
    this.seen();
    const from = this.inRange(range), all = this.data.uses.filter(u => u[0] === name && u[1] >= from).sort((a, b) => b[1] - a[1]);
    return { name: nameOf(name), total: all.length, uses: all.slice(0, SHOWN).map(([, at, sid, cwd, by, auto]) => ({ at, sid, cwd, by, auto })) };
  }

  close() {
    this.closed = true;
    if (this.worker) this.worker.terminate();
    this.worker = null;
  }
}

if (!isMainThread && workerData && workerData.skills) {
  const reader = new Reader(workerData.skills);
  parentPort.postMessage({ data: reader.all(), first: true });            // what was known the last time, at once: the look that follows says how it is now
  if (reader.first) parentPort.postMessage({ progress: { done: 0, all: 0 } });
  parentPort.on('message', m => {
    if (!m || !Array.isArray(m.look)) return;
    const changed = reader.look(m.look.filter(f => typeof f === 'string'), (done, all) => parentPort.postMessage({ progress: { done, all } }));
    parentPort.postMessage(changed ? { data: reader.all() } : { same: true });
  });
}

module.exports = { Skills, Reader, lineOf, logsOf };
