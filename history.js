'use strict';
/*
 * history.js: adds up every log for the reports and keeps the result in data/history.db.
 *
 * The adding up runs in its own thread, so the dashboard stays quick, and that thread also makes the reports: the long
 * ones take a second. Each log is read once, and after that only its new lines. This file knows nothing about how the
 * logs look: core.js does that part.
 *
 * All repos are added up, whatever the dashboard follows: see follow.js for that. `usage` and `spans` know the main repo of the work. What of
 * it was done in a worktree is in two more tables: `trees` has that part of each line of `usage`, and `steps` says from which
 * moment on a log works in which worktree ('' is the main folder).
 *
 * Never delete data/history.db: it also remembers sessions whose logs are long gone.
 */
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const core = require('./core.js');
const prices = require('./prices.js');
const { belongsTo } = require('./follow.js');

const CAP = core.STUCK_AFTER;      // a silence inside a turn counts as working time for at most this long
const HOUR = 60 * core.MIN;
const DAY = 24 * HOUR;
const TOKENS = ['tin', 'w5', 'w1', 'read', 'out', 'web'];

const SCHEMA = `
CREATE TABLE IF NOT EXISTS files(id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE, sid TEXT NOT NULL, size INTEGER NOT NULL DEFAULT 0,
  offset INTEGER NOT NULL DEFAULT 0, mtime INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS seen(h INTEGER PRIMARY KEY, file INTEGER NOT NULL, out INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(sid TEXT PRIMARY KEY, file TEXT, via TEXT NOT NULL DEFAULT '', first INTEGER NOT NULL DEFAULT 0,
  last INTEGER NOT NULL DEFAULT 0, repo TEXT NOT NULL DEFAULT '') WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS sessions_last ON sessions(last);
CREATE TABLE IF NOT EXISTS usage(day TEXT NOT NULL, sid TEXT NOT NULL, repo TEXT NOT NULL, model TEXT NOT NULL, tin INTEGER NOT NULL, w5 INTEGER NOT NULL,
  w1 INTEGER NOT NULL, read INTEGER NOT NULL, out INTEGER NOT NULL, web INTEGER NOT NULL, PRIMARY KEY(day, sid, repo, model)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS spans(file INTEGER NOT NULL, a INTEGER NOT NULL, b INTEGER NOT NULL, sid TEXT NOT NULL, repo TEXT NOT NULL,
  PRIMARY KEY(file, a)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS usage_sid ON usage(sid);
CREATE INDEX IF NOT EXISTS spans_b ON spans(b);
CREATE TABLE IF NOT EXISTS repos(key TEXT PRIMARY KEY, name TEXT NOT NULL, root TEXT NOT NULL, kind TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS worktrees(key TEXT PRIMARY KEY, root TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS added(key TEXT PRIMARY KEY, base TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS trees(day TEXT NOT NULL, sid TEXT NOT NULL, repo TEXT NOT NULL, model TEXT NOT NULL, tree TEXT NOT NULL, tin INTEGER NOT NULL,
  w5 INTEGER NOT NULL, w1 INTEGER NOT NULL, read INTEGER NOT NULL, out INTEGER NOT NULL, web INTEGER NOT NULL,
  PRIMARY KEY(day, sid, repo, model, tree)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS steps(file INTEGER NOT NULL, at INTEGER NOT NULL, tree TEXT NOT NULL, PRIMARY KEY(file, at)) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS slots(slot INTEGER NOT NULL, folder TEXT NOT NULL, model TEXT NOT NULL, tin INTEGER NOT NULL, w5 INTEGER NOT NULL,
  w1 INTEGER NOT NULL, read INTEGER NOT NULL, out INTEGER NOT NULL, web INTEGER NOT NULL, PRIMARY KEY(slot, folder, model)) WITHOUT ROWID;
`;
const SLOT = 10 * core.MIN;           // slots: tokens per 10 minutes, per Claude folder and model, for the split of the plan limits by model

const days = new Map();
/** The calendar day on this computer, such as "2026-12-24". Remembered per 15 minutes, the smallest step between time zones. */
function dayOf(ts) {
  const k = Math.floor(ts / 900_000);
  let d = days.get(k);
  if (!d) {
    const t = new Date(ts);
    d = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
    if (days.size > 50_000) days.clear();
    days.set(k, d);
  }
  return d;
}

/** When such a day began. */
const startOf = day => new Date(day.slice(0, 4), day.slice(5, 7) - 1, day.slice(8, 10)).getTime();

/** A 53-bit number for a message id: smaller to keep and faster to find than the id itself. */
function hash(s) {
  let a = 0xdeadbeef, b = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return 4294967296 * (2097151 & b) + (a >>> 0);
}

const RANGES = { today: 0, '7d': 6, '30d': 29, all: Infinity };
/** When a report starts: midnight today, or midnight 6 or 29 days before. 0 means everything. */
function rangeStart(range, now) {
  const back = RANGES[range];
  if (back === Infinity) return 0;
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - back);     // by calendar, because a day with a clock change is not 24 hours
  return d.getTime();
}

/**
 * The bars of the report chart: the 24 hours of today, one bar a day for 7 and 30 days, one a month for all history.
 * Each is { key, t0, t1 }, where key is the hour, the day ("2026-12-24") or the month ("2026-12").
 */
function buckets(range, from, now, earliest) {
  const out = [];
  if (range === 'today') {
    for (let h = 0; h < 24; h++) out.push({ key: String(h), t0: from + h * HOUR, t1: from + (h + 1) * HOUR });
    return out;
  }
  const d = new Date(range === 'all' ? Math.min(earliest || now, now) : from);
  d.setHours(0, 0, 0, 0);
  if (range === 'all') d.setDate(1);
  while (d.getTime() <= now && out.length < 600) {
    const t0 = d.getTime();
    if (range === 'all') d.setMonth(d.getMonth() + 1); else d.setDate(d.getDate() + 1);
    out.push({ key: range === 'all' ? dayOf(t0).slice(0, 7) : dayOf(t0), t0, t1: d.getTime() });
  }
  return out;
}

function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });        // on Linux nobody else may look in
  const start = () => {
    const db = new DatabaseSync(file);
    try { db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; ${SCHEMA}`); } catch (e) { db.close(); throw e; }
    return db;
  };
  try { return start(); } catch (e) {
    if (!/not a database|malformed|corrupt/i.test(e.message)) throw e;
    // Never delete history, not even a damaged file: put it aside and build a new one from the logs.
    const aside = `${file}.damaged-${Date.now()}`;
    for (const end of ['', '-wal', '-shm']) if (fs.existsSync(file + end)) fs.renameSync(file + end, aside + end);
    console.error(`The history file was damaged. It is kept as ${aside}, and a new one is being made.`);
    return start();
  }
}

/**
 * What is kept about a log between two reads. `old` is how much of it was read by a version that did not know worktrees yet,
 * so that part needs a second look (see again). It comes first in the saved text, where older() looks for it.
 */
const stateOf = row => ({ old: row ? row.offset : 0, first: 0, last: 0, via: '', repo: null, ts: 0, open: false, asking: false, copied: false, unsure: false, h: 0, out: 0,
  span: null, ...(row ? JSON.parse(row.state) : null) });

/** The tokens of a message, or null if it has none to count. */
function tokensOf(e) {
  const u = e.usage;
  if (!e.id || !u || !e.model || e.model === '<synthetic>') return null;
  const made = u.cache_creation || {}, w1 = made.ephemeral_1h_input_tokens || 0;
  return { tin: u.input_tokens || 0, w5: Math.max(0, (u.cache_creation_input_tokens || 0) - w1), w1, read: u.cache_read_input_tokens || 0, out: u.output_tokens || 0,
    web: (u.server_tool_use && u.server_tool_use.web_search_requests) || 0 };
}

/** Adds tokens to the sum with this name. */
function addTo(sums, name, t) {
  let sum = sums.get(name);
  if (!sum) sums.set(name, sum = Object.fromEntries(TOKENS.map(n => [n, 0])));
  for (const n of TOKENS) sum[n] += t[n] || 0;
}

/** The order of what you can follow: the last used first, so that a folder comes before the repos in it, and at the end the folders without repos. */
const inOrder = (a, b) => (b.isRepo || b.repos > 0) - (a.isRepo || a.repos > 0) || b.last - a.last || b.repos - a.repos || a.key.length - b.key.length;

class History {
  constructor(file) {
    this.db = openDb(file);
    const p = sql => this.db.prepare(sql), more = TOKENS.map(t => `${t} = ${t} + excluded.${t}`).join(', ');
    this.q = {
      file: p('SELECT id, sid, size, offset, mtime, state FROM files WHERE path = ?'),
      addFile: p('INSERT INTO files(path, sid) VALUES(?, ?)'),
      saveFile: p('UPDATE files SET size = ?, offset = ?, mtime = ?, state = ? WHERE id = ?'),
      saveState: p('UPDATE files SET state = ? WHERE id = ?'),
      seen: p('SELECT file, out FROM seen WHERE h = ?'),
      addSeen: p('INSERT INTO seen VALUES(?, ?, ?)'),
      moreSeen: p('UPDATE seen SET out = ? WHERE h = ?'),
      usage: p(`INSERT INTO usage VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day, sid, repo, model) DO UPDATE SET ${more}`),
      tree: p(`INSERT INTO trees VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(day, sid, repo, model, tree) DO UPDATE SET ${more}`),
      span: p('INSERT INTO spans VALUES(?, ?, ?, ?, ?) ON CONFLICT(file, a) DO UPDATE SET b = MAX(b, excluded.b)'),
      step: p('INSERT OR REPLACE INTO steps VALUES(?, ?, ?)'),
      oldStep: p('INSERT OR IGNORE INTO steps VALUES(?, ?, ?)'),
      session: p(`INSERT INTO sessions VALUES(?, ?, ?, ?, ?, ?) ON CONFLICT(sid) DO UPDATE SET file = excluded.file, via = excluded.via,
        first = CASE WHEN first = 0 THEN excluded.first ELSE MIN(first, excluded.first) END, last = MAX(last, excluded.last), repo = excluded.repo`),
      helperOnly: p("INSERT OR IGNORE INTO sessions(sid, via, repo) VALUES(?, ?, ?)"),
      // A repo that was moved or deleted later stays a repo.
      repo: p(`INSERT INTO repos VALUES(?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, name = excluded.name, root = excluded.root
        WHERE repos.kind <> 'repo'`),
      worktree: p('INSERT OR REPLACE INTO worktrees VALUES(?, ?)'),
      added: p('INSERT OR REPLACE INTO added VALUES(?, ?)'),
      slot: p(`INSERT INTO slots VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(slot, folder, model) DO UPDATE SET
        ${TOKENS.map(t => `${t} = ${t} + excluded.${t}`).join(', ')}`),
      main: p("SELECT r.root FROM usage u JOIN repos r ON r.key = u.repo AND r.kind = 'repo' WHERE u.sid = ? GROUP BY u.repo ORDER BY SUM(u.out) DESC LIMIT 1"),
      outs: p('SELECT repo, SUM(out) AS n FROM usage WHERE sid = ? GROUP BY repo'),
      closed: p('SELECT sid, file, via, last, repo FROM sessions WHERE last >= ? AND file IS NOT NULL ORDER BY last DESC'),
    };
    this.repoSaved = new Set();
  }

  worktrees() { return this.db.prepare('SELECT key, root FROM worktrees').all().map(r => [r.key, r.root]); }
  files() { return this.db.prepare('SELECT path, size, mtime FROM files').all(); }
  /** Sessions with something new since `ts`, newest first. */
  since(ts) { return this.q.closed.all(ts); }
  /** The folder of the repo that a session worked on most, or null. */
  mainRepo(sid) { const r = this.q.main.get(sid); return r ? r.root : null; }
  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = work(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  close() { this.db.close(); }

  // -------------------------------------------------------------- adding up one log

  /** Reads what is new in one log. f = { file, sid, sub, folder, size, mtime } from core.listLogs. */
  read(f, repos) {
    const row = this.q.file.get(f.file);
    const id = row ? row.id : Number(this.q.addFile.run(f.file, f.sid).lastInsertRowid);
    const more = row && f.size >= row.offset;       // a smaller file was replaced, so start again
    const from = more ? row.offset : 0;
    const st = stateOf(more ? row : null);
    const c = { id, f, repos, st, adds: new Map(), trees: new Map(), slots: new Map(), spans: [] };
    const end = f.size > from ? core.readLines(f.file, from, buf => { const e = core.parseEntry(buf); if (e && e.ts) this.entry(c, e); }) : from;

    for (const [k, t] of c.adds) {
      const [day, repo, model] = k.split('\n');
      this.q.usage.run(day, f.sid, repo, model, ...TOKENS.map(n => t[n]));
    }
    this.saveTrees(c);
    this.saveSlots(c);
    if (st.span) c.spans.push(st.span);
    for (const s of c.spans) this.q.span.run(id, s.a, s.b, f.sid, s.repo);
    const repo = st.repo ? st.repo.key : '';
    if (!f.sub && st.last) this.q.session.run(f.sid, f.file, st.via, st.first, st.last, repo);
    else if (f.sub && st.ts) this.q.helperOnly.run(f.sid, st.via, repo);
    this.q.saveFile.run(f.size, end, f.mtime, JSON.stringify(st), id);
    return end - from;
  }

  entry(c, e) {
    const st = c.st;
    const own = c.f.sub || !e.side;                 // old versions wrote helper messages into the main log
    if (e.cwd) {
      const r = c.repos.forEntry(e, st.repo), was = st.repo && st.repo.tree ? st.repo.tree.key : '', now = r.tree ? r.tree.key : '';
      if (now !== was) this.q.step.run(c.id, st.ts || e.ts, now);        // the time since the entry before this one belongs here too: see work()
      if (!st.repo || st.repo.key !== r.key || now !== was) {
        st.repo = { key: r.key, name: r.name, root: r.root, isRepo: r.isRepo, holds: !!r.holds, tree: r.tree || null };
        this.saveRepo(st.repo);
      }
    }
    if (e.via) st.via = e.via;
    for (const t of e.tools || []) for (const w of core.worktreesAdded(e.cwd, t.input.command)) this.newTree(c.repos, w);
    const copied = e.type === 'assistant' ? this.count(c, e) : st.copied;

    // Working time: the time between two entries of a running turn. Not while Claude waits for your answer.
    if (st.open && !st.asking && !copied && !(st.unsure && e.trigger)) this.work(c, st.ts, e.ts);

    if (own) {
      if (e.type === 'assistant') {
        st.open = !e.error && (!e.stop || e.stop === 'tool_use' || e.stop === 'pause_turn');
        st.unsure = !e.stop && !e.tools.length;     // some versions do not say whether the turn is over
        st.asking = e.tools.some(t => t.name === 'AskUserQuestion' || t.name === 'ExitPlanMode');
      } else if (e.stopped) {
        st.open = st.asking = false;
      } else if (e.trigger || e.results.length) {
        st.open = true;
        st.asking = st.unsure = false;
      }
      if (e.type === 'assistant' || e.stopped || e.trigger || e.results.length) {
        st.first = st.first ? Math.min(st.first, e.ts) : e.ts;
        st.last = Math.max(st.last, e.ts);
      }
      st.copied = copied;
    }
    st.ts = Math.max(st.ts, e.ts);
  }

  /** Counts the tokens of a message once, however often it appears. Returns true if it was copied from another log. */
  count(c, e) {
    const st = c.st, t = tokensOf(e);
    if (!t) return st.copied;
    const h = hash(e.id);
    if (h === st.h && t.out <= st.out) return st.copied;         // one message is often written as several lines
    const old = this.q.seen.get(h);
    st.h = h;
    st.out = Math.max(t.out, old ? old.out : 0);
    if (!old) {
      this.q.addSeen.run(h, c.id, t.out);
      this.add(c, e, t);
      return false;
    }
    if (t.out > old.out) {
      this.q.moreSeen.run(t.out, h);
      this.add(c, e, { out: t.out - old.out });
    }
    return old.file !== c.id;
  }

  add(c, e, t) {
    const r = c.st.repo, model = prices.priceKey(e.model, e.usage), k = `${dayOf(e.ts)}\n${r ? r.key : ''}\n${model}`;
    addTo(c.adds, k, t);
    if (r && r.tree) addTo(c.trees, `${k}\n${r.tree.key}`, t);
    addTo(c.slots, `${Math.floor(e.ts / SLOT) * SLOT}\n${model}`, t);
  }

  saveTrees(c) {
    for (const [k, t] of c.trees) {
      const [day, repo, model, tree] = k.split('\n');
      this.q.tree.run(day, c.f.sid, repo, model, tree, ...TOKENS.map(n => t[n]));
    }
  }

  saveSlots(c) {
    if (!c.f.folder) return;
    const folder = core.pathKey(c.f.folder);
    for (const [k, t] of c.slots) {
      const [slot, model] = k.split('\n');
      this.q.slot.run(Number(slot), folder, model, ...TOKENS.map(n => t[n]));
    }
  }

  /**
   * Once, for a history that is older than the slots table: fills the slots from the logs changed since `since`, but only up to where history
   * has read each one (read() adds the rest), and only the messages that history counted in that log, with the output it counted.
   */
  fillSlots(logs, since) {
    for (const f of logs) {
      const row = f.mtime >= since && this.q.file.get(f.file);
      if (!row || !row.offset) continue;
      const last = new Map();
      try {
        core.readLines(f.file, 0, (buf, at) => {
          if (at >= row.offset) return;
          const e = core.parseEntry(buf);
          if (e && e.type === 'assistant' && e.ts >= since && e.id && e.usage && e.model && e.model !== '<synthetic>') last.set(e.id, e);
        });
      } catch { continue; }         // gone or locked: those few tokens stay out of the split
      const c = { f, st: {}, adds: new Map(), slots: new Map() };   // no repo: only the slots are saved
      for (const e of last.values()) {
        const s = this.q.seen.get(hash(e.id));
        if (s && s.file === row.id) this.add(c, e, { ...tokensOf(e), out: s.out });
      }
      this.saveSlots(c);
    }
  }

  /**
   * The estimated API cost of each model between a and b, in the given Claude folders, all sessions counted (scripts and helpers use the plan
   * too). [{ model, cost, tokens }], cost null for a model without a price. Only what this computer's logs show.
   */
  models(folders, a, b) {
    const keys = new Set(folders.map(core.pathKey)), by = new Map();
    for (const r of this.db.prepare('SELECT * FROM slots WHERE slot > ? AND slot < ?').all(a - SLOT, b)) {
      if (!keys.has(r.folder)) continue;
      const name = r.model.split('|')[0], cost = prices.cost(r.model, r), m = by.get(name) || { model: name, cost: 0, tokens: 0 };
      m.cost = cost === null || m.cost === null ? null : m.cost + cost;
      m.tokens += r.tin + r.w5 + r.w1 + r.read + r.out;
      by.set(name, m);
    }
    return [...by.values()];
  }

  work(c, a, b) {
    if (!a || b <= a) return;
    const st = c.st, repo = st.repo ? st.repo.key : '', end = Math.min(b, a + CAP);
    if (st.span && st.span.repo === repo && a <= st.span.b) st.span.b = Math.max(st.span.b, end);
    else {
      if (st.span) c.spans.push(st.span);
      st.span = { a, b: end, repo };
    }
  }

  saveRepo(r) {
    const save = (x, kind) => {
      const k = `${x.key}\n${kind}`;
      if (this.repoSaved.has(k)) return;
      this.repoSaved.add(k);
      this.q.repo.run(x.key, x.name, x.root, kind);
    };
    save(r, r.isRepo ? 'repo' : r.holds ? 'holder' : 'folder');
    if (r.tree) save(r.tree, 'tree');
  }

  /** "git worktree add" in a command tells which repo the new folder belongs to, also after git has forgotten it. */
  newTree(repos, { folder, from }) {
    const key = core.pathKey(folder), main = repos.resolve(from);
    this.q.added.run(key, core.pathKey(from));
    if (main.isRepo && main.key !== key) repos.hear([[key, main.root]]);
  }

  /**
   * A second look at what a version without worktrees has read of a log: only to see what was done in which worktree, so the sums stay
   * as they are. `before` finds repos like that version did. Where the two do not agree, the work was counted for another repo.
   * A log can be a gigabyte, so this stops every few megabytes to let the caller do something else. Nothing is saved until the end.
   */
  *again(file, repos, before) {
    const row = this.q.file.get(file), old = row ? stateOf(row).old : 0;
    if (!old || fs.statSync(file).size < old) return;
    const c = { f: row, trees: new Map() }, steps = new Map(), used = new Set();
    const mine = new Map();                                     // the messages that were counted from this log
    let a = null, b = null, ts = 0, tree = null;
    const line = (buf, offset) => {
      const e = offset < old ? core.parseEntry(buf) : null;
      if (!e || !e.ts) return;
      if (e.cwd) {
        a = repos.forEntry(e, a);
        b = before.forEntry(e, b);
        const now = a.key === b.key ? a.tree : null;
        if ((now && now.key) !== (tree && tree.key)) { steps.set(ts || e.ts, now ? now.key : ''); if (now) used.add(a); }
        tree = now;
      }
      const t = e.type === 'assistant' ? tokensOf(e) : null;
      if (t) {
        const h = hash(e.id), had = mine.get(h);
        let more = null;
        if (had === undefined) {
          const seen = this.q.seen.get(h), here = !!seen && seen.file === row.id;
          mine.set(h, here ? t.out : Infinity);
          if (here) more = t;
        } else if (t.out > had) {
          mine.set(h, t.out);
          more = { out: t.out - had };
        }
        if (more && tree) addTo(c.trees, `${dayOf(e.ts)}\n${a.key}\n${prices.priceKey(e.model, e.usage)}\n${tree.key}`, more);
      }
      ts = Math.max(ts, e.ts);
    };
    for (let pos = 0; pos < old;) {
      const next = core.readLines(file, pos, line, { maxBytes: 8 << 20 });
      if (next === pos) break;
      pos = next;
      if (pos < old) yield pos;
    }
    this.transaction(() => {
      const now = this.q.file.get(file), st = stateOf(now);
      this.saveTrees(c);
      for (const r of used) this.saveRepo(r);
      for (const [at, key] of steps) this.q.oldStep.run(row.id, at, key);
      if (now.offset === old) { if (st.repo) st.repo.tree = tree; } else if (tree) this.q.oldStep.run(row.id, ts, '');       // the lines after it are known already
      st.old = 0;
      this.q.saveState.run(JSON.stringify(st), row.id);
    });
  }

  // -------------------------------------------------------------- which repo it was

  /**
   * What the saved places are now. look(key) gives { repo, tree, loose }: the main repo or null, the worktree of it or '', and `loose`
   * for a folder that only holds repos, or that is deleted by now. place(key, main) says where work counts: in that main repo, and when the
   * folder is loose in `main`, the repo that the session worked on most.
   * A worktree belongs to its main repo, also when it was made from another worktree or is deleted by now.
   */
  places() {
    const repos = new Map(this.db.prepare('SELECT key, name, root, kind FROM repos').all().map(r => [r.key, r]));
    const parent = new Map([...this.db.prepare('SELECT key, base FROM added').all().map(r => [r.key, r.base]), ...this.worktrees().map(([k, root]) => [k, core.pathKey(root)])]);
    const known = new Map();
    const look = key => {
      if (known.has(key)) return known.get(key);
      const r = repos.get(key), p = { repo: null, tree: '', loose: false };
      for (let d = key, steps = 0; d && !p.repo && steps < 60; steps++) {
        if (repos.has(d) && repos.get(d).kind === 'repo') p.repo = d;
        else if (parent.has(d)) { p.tree = p.tree || d; d = parent.get(d); } else d = d.slice(0, Math.max(0, d.lastIndexOf('/')));
      }
      if (!p.repo) { p.tree = ''; p.loose = !r || r.kind === 'holder' || !fs.existsSync(r.root); }
      known.set(key, p);
      return p;
    };
    const place = (key, main) => { const p = look(key); return p.repo || (p.loose && main ? main.repo : key); };
    return { repos, look, place };
  }

  /** What "git worktree add" commands in the logs said, for core.Repos. */
  told() {
    const { repos, look } = this.places(), out = [];
    for (const { key } of this.db.prepare('SELECT key FROM added').all()) {
      const { repo } = look(key);
      if (repo && repo !== key) out.push([key, repos.get(repo).root]);
    }
    return out;
  }

  /**
   * Does a session belong to what you follow (see follow.js)? s = { id, at, file, cwd }, where `at` is the place it worked in last. Yes when it
   * was started there, when it is there now, and when most of its work was done there.
   * The page asks this about a thousand automatic runs again and again, so an answer is kept for up to 30 seconds.
   */
  belongs({ id, at, ...s }, repo) {
    const { has, began } = belongsTo(repo);
    if (has(at) || began(s)) return true;
    if (!this.map || Date.now() - this.map.at > 30_000) this.map = { at: Date.now(), known: new Map(), ...this.places() };
    const { repos, place, known } = this.map, asked = `${id}\n${at}\n${repo.key}`;
    if (known.has(asked)) return known.get(asked);
    const outs = this.q.outs.all(id), sums = new Map();
    let main = null, most = '';
    for (const r of outs) if (repos.has(r.repo) && repos.get(r.repo).kind === 'repo' && (!main || main.n < r.n)) main = r;
    const spot = key => { const p = place(key, main); return has(p) ? repo.key : p; };
    for (const r of outs) {
      const key = spot(r.repo), n = (sums.get(key) || 0) + r.n;
      sums.set(key, n);
      if (!most || n > sums.get(most)) most = key;
    }
    known.set(asked, spot(at) === repo.key || most === repo.key);
    return known.get(asked);
  }

  /** The logs that need a second look (see again), because their session worked on a repo that has worktrees. The ones for the repo `first` come first. */
  older(first) {
    const { look } = this.places(), all = sql => this.db.prepare(sql).all(), has = new Set(), sids = new Map();
    for (const { key } of all('SELECT key FROM worktrees UNION SELECT key FROM added')) { const { repo } = look(key); if (repo && repo !== key) has.add(repo); }
    for (const r of all('SELECT DISTINCT sid, repo FROM usage UNION SELECT DISTINCT sid, repo FROM spans')) if (has.has(r.repo)) sids.set(r.sid, sids.get(r.sid) || r.repo === first);
    return all(`SELECT path AS file, sid, offset AS size, mtime FROM files WHERE offset > 0 AND state NOT LIKE '{"old":0,%'`).filter(f => sids.has(f.sid))
      .map(f => ({ ...f, first: sids.get(f.sid) })).sort((a, b) => b.first - a.first || b.mtime - a.mtime);
  }

  /** Sessions that a script started. */
  robots() { return new Set(this.db.prepare('SELECT sid, via FROM sessions').all().filter(s => core.isAuto(s.via)).map(s => s.sid)); }

  /** Where every session put its output tokens: `outs` has a line for each of its places, and `main` the repo with the most of them. */
  mains(repos) {
    const outs = this.db.prepare('SELECT sid, repo, SUM(out) AS n FROM usage GROUP BY sid, repo').all(), main = new Map();
    for (const r of outs) if (repos.has(r.repo) && repos.get(r.repo).kind === 'repo' && (!main.has(r.sid) || main.get(r.sid).n < r.n)) main.set(r.sid, r);
    return { outs, main };
  }

  /**
   * Everything you can follow, the last used first: [{ key, name, root, isRepo, many, repos, sessions, last }]. A folder with repos in it is offered
   * when you started a session there: `repos` says how many. It comes before those repos, and the other plain folders come last.
   * `git` is a core.Repos. Automatic runs do not count.
   */
  list(git) {
    const { repos, place } = this.places(), { main } = this.mains(repos), robots = this.robots(), all = sql => this.db.prepare(sql).all();
    const found = new Map(), placed = new Set(), started = new Map();
    const add = (sid, key, last) => {
      placed.add(sid);
      const r = repos.get(place(key, main.get(sid)));
      if (robots.has(sid) || !r) return;
      if (!found.has(r.key)) found.set(r.key, { r, sids: new Set(), last: 0 });
      const f = found.get(r.key);
      f.sids.add(sid);
      f.last = Math.max(f.last, last);
    };
    for (const s of all('SELECT sid, repo, MAX(b) AS last FROM spans GROUP BY sid, repo')) add(s.sid, s.repo, s.last);
    for (const u of all('SELECT sid, repo, MAX(day) AS day FROM usage GROUP BY sid, repo')) add(u.sid, u.repo, startOf(u.day));
    for (const s of all('SELECT sid, repo, last FROM sessions WHERE last > 0')) if (!placed.has(s.sid)) add(s.sid, s.repo, s.last);
    for (const s of all('SELECT sid, file, last FROM sessions WHERE file IS NOT NULL')) {
      const key = core.startOfLog(s.file);
      if (robots.has(s.sid)) continue;
      if (!started.has(key)) started.set(key, []);
      started.get(key).push(s);
    }
    const out = [], there = new Set([...repos.values()].filter(r => r.kind !== 'tree' && (found.has(r.key) || started.has(core.startKey(r.root))) && fs.existsSync(r.root)));
    for (const r of there) {
      const isRepo = r.kind === 'repo', near = r.kind === 'folder' ? [] : git.reposIn(r.root), many = !isRepo || near.length > 0;
      const one = { key: r.key, name: r.name, root: r.root.replace(/^[a-z]:/, d => d.toUpperCase()), isRepo, many, repos: 0 }, { has } = belongsTo(one);
      const inside = [...found.values()].filter(f => has(f.r.key)), own = (many && started.get(core.startKey(r.root))) || [];
      if (many && (isRepo || own.length)) one.repos = new Set([...near, ...inside.map(f => f.r).filter(x => x !== r && x.kind === 'repo' && there.has(x))].map(x => x.key)).size;
      if (r.kind === 'holder' ? !one.repos || git.resolve(r.root).temp : !one.repos && !found.has(r.key)) continue;
      one.sessions = new Set([...inside.flatMap(f => [...f.sids]), ...own.map(s => s.sid)]).size;
      one.last = Math.max(...inside.map(f => f.last), ...own.map(s => s.last));
      out.push(one);
    }
    return out.sort(inOrder);
  }

  // -------------------------------------------------------------- the report

  /**
   * What was done in the place that you follow: repo = { key, name, root, many }. One repo has a line for its main folder and one for each
   * worktree. A folder with many repos has a line for each repo or folder where the work was done, also for those outside of it (`away`).
   * `live` is the list of its sessions on the dashboard, for the counts of this moment.
   * Automatic runs are only added up separately, unless `auto` is true.
   */
  report({ repo, range = 'today', auto = false, live = [], now = Date.now() }) {
    if (!(range in RANGES)) range = 'today';
    const from = rangeStart(range, now), fromDay = from ? dayOf(from) : '';
    const { repos, look, place } = this.places(), { has, began } = belongsTo(repo), many = !!repo.many;
    if (!repo.all && !repos.has(repo.key)) repos.set(repo.key, { ...repo, kind: fs.existsSync(path.join(repo.root, '.git')) ? 'repo' : 'folder' });      // nothing was done in it yet
    for (const s of live) {
      if (s.repo && !repos.has(s.repo.key)) repos.set(s.repo.key, { ...s.repo, kind: s.repo.isRepo ? 'repo' : 'folder' });
      if (s.tree && !repos.has(s.tree.key)) repos.set(s.tree.key, { ...s.tree, kind: 'tree' });
    }
    // In a long period nearly every row counts, and reading a whole table is many times quicker than finding its rows one by one through an
    // index: the + keeps SQLite from using one. The short periods hold few rows, so there the index wins.
    const long = range === '30d' || range === 'all';
    const sessions = this.db.prepare(`SELECT sid, via, last, repo FROM sessions WHERE ${long ? '+last' : 'last'} >= ? OR last = 0`).all(from);
    const robots = new Set(sessions.filter(s => core.isAuto(s.via)).map(s => s.sid));
    const allUsage = this.db.prepare('SELECT * FROM usage WHERE day >= ?').all(fromDay);
    const allSpans = this.db.prepare(`SELECT file, sid, repo, a, b FROM spans WHERE ${long ? '+b' : 'b'} > ?`).all(from);

    const { outs, main } = this.mains(repos);
    const started = new Set(!many ? [] : [...this.db.prepare('SELECT sid AS id, file FROM sessions').all(), ...live].filter(began).map(s => s.id));
    const isHere = r => has(r.repo) || started.has(r.sid) || has(place(r.repo, main.get(r.sid)));
    const usage = allUsage.filter(isHere), spans = allSpans.filter(isHere);
    const worked = new Set([...allUsage, ...allSpans].map(r => r.sid));

    // The bars of the chart, and where a day or a moment belongs in them.
    let earliest = now, firstDay = '';
    for (const s of spans) if (s.a < earliest) earliest = s.a;
    for (const u of usage) if (!firstDay || u.day < firstDay) firstDay = u.day;
    if (firstDay) earliest = Math.min(earliest, startOf(firstDay));
    const bars = buckets(range, from, now, earliest);
    const unit = range === 'today' ? 'hour' : range === 'all' ? 'month' : 'day';
    const at = new Map(bars.map((b, i) => [b.key, i]));
    const zeros = () => new Array(bars.length).fill(0);
    /** Adds the time between a and b to the bars it falls in. */
    const spread = (arr, a, b) => {
      let i = 0;
      while (i < bars.length && bars[i].t1 <= a) i++;
      for (; i < bars.length && bars[i].t0 < b; i++) arr[i] += Math.min(b, bars[i].t1) - Math.max(a, bars[i].t0);
    };

    const blank = r => ({ ...r, needs: 0, working: 0, stuck: 0, finished: 0, sessions: new Set(), ms: 0, tin: 0, w5: 0, w1: 0, read: 0, out: 0, web: 0, cost: 0, series: { ms: zeros() } });
    const rows = new Map();
    const row = key => {
      const r = repos.get(key);
      if (!rows.has(key)) {
        rows.set(key, blank(many ? { key, name: r ? r.name : 'Unknown folder', root: r ? r.root : '', isRepo: !!r && r.kind === 'repo', away: !!r && !has(key) }
          : { key, name: 'Main folder', root: key ? (r || {}).root || key : repo.root }));
      }
      return rows.get(key);
    };
    const total = blank({ key: '', name: 'Total', root: '' });
    if (unit !== 'hour') Object.assign(total.series, { tokens: zeros(), cost: zeros() });     // tokens are only known by the day
    const autoRuns = { sessions: new Set(), tokens: 0, cost: 0 };
    const unknown = new Set();

    // Which worktree it was. A place that is not the repo itself is a worktree that git had forgotten when its log was read, or a folder that
    // says nothing: that work goes to the worktree where the session did most.
    let homes = null;
    const home = sid => {
      if (!homes) {
        homes = new Map();
        const add = (id, tree, n) => { if (!homes.has(id)) homes.set(id, new Map()); homes.get(id).set(tree, (homes.get(id).get(tree) || 0) + n); };
        for (const r of outs) if (look(r.repo).repo === repo.key) add(r.sid, look(r.repo).tree, r.n);
        for (const r of this.db.prepare('SELECT sid, tree, SUM(out) AS n FROM trees WHERE repo = ? GROUP BY sid, tree').all(repo.key)) { add(r.sid, r.tree, r.n); add(r.sid, '', -r.n); }
      }
      return [...(homes.get(sid) || [])].reduce((a, b) => (b[1] > a[1] ? b : a), ['', 0])[0];
    };
    const treeAt = (sid, key) => {
      const p = look(key);
      if (!p.repo) return home(sid);
      if (p.tree && !repos.has(p.tree)) {              // only a folder inside it is known, so that tells how to write it
        const root = (repos.get(key) || { root: '' }).root.slice(0, p.tree.length);
        repos.set(p.tree, { key: p.tree, root: root && core.pathKey(root) === p.tree ? root : p.tree, kind: 'tree' });
      }
      return p.tree;
    };
    /** The line that work in this place counts for. `own`: the two tables about worktrees know more. */
    const line = (sid, key) => (many ? place(key, main.get(sid)) : treeAt(sid, key)), own = key => !many && key === repo.key;
    const parts = new Map();
    if (!many) for (const t of this.db.prepare('SELECT * FROM trees WHERE day >= ? AND repo = ?').all(fromDay, repo.key)) {
      const k = `${t.day}\n${t.sid}\n${t.model}`;
      if (!parts.has(k)) parts.set(k, []);
      parts.get(k).push(t);
    }
    /** What of a line of `usage` was done where: [[line, tokens]]. The main folder has what is left. */
    const split = u => {
      if (!own(u.repo)) return [[line(u.sid, u.repo), u]];
      const rest = { ...u }, out = [];
      for (const p of parts.get(`${u.day}\n${u.sid}\n${u.model}`) || []) {
        const t = {};
        for (const n of TOKENS) { t[n] = Math.min(p[n], rest[n]); rest[n] -= t[n]; }
        if (TOKENS.some(n => t[n])) out.push([p.tree, t]);
      }
      if (!out.length || TOKENS.some(n => rest[n])) out.push(['', rest]);
      return out;
    };

    for (const u of usage) {
      const cost = prices.cost(u.model, u), tokens = u.tin + u.w5 + u.w1 + u.read + u.out;
      if (cost === null && tokens) unknown.add(u.model.split('|')[0]);
      const robot = robots.has(u.sid);
      if (robot) { autoRuns.tokens += tokens; autoRuns.cost += cost || 0; autoRuns.sessions.add(u.sid); }
      if (robot && !auto) continue;
      for (const [tree, t] of split(u)) {
        const r = row(tree);
        r.sessions.add(u.sid);
        for (const n of TOKENS) r[n] += t[n];
        r.cost += prices.cost(u.model, t) || 0;
      }
      for (const n of TOKENS) total[n] += u[n];
      total.cost += cost || 0;
      const i = at.get(unit === 'month' ? u.day.slice(0, 7) : u.day);
      if (total.series.cost && i !== undefined) { total.series.cost[i] += cost || 0; total.series.tokens[i] += tokens; }
    }

    // Working time: a session and its helpers often work at the same moment, so every moment counts once, for one line.
    const steps = new Map(), groups = new Map();
    if (!many) for (const s of this.db.prepare('SELECT file, at, tree FROM steps ORDER BY file, at').all()) {
      if (!steps.has(s.file)) steps.set(s.file, []);
      steps.get(s.file).push(s);
    }
    for (const s of spans) {
      if (robots.has(s.sid) && !auto) continue;
      if (!groups.has(s.sid)) groups.set(s.sid, []);
      const list = groups.get(s.sid);
      let a = s.a, tree = own(s.repo) ? '' : line(s.sid, s.repo);
      if (own(s.repo)) for (const step of steps.get(s.file) || []) {
        if (step.at >= s.b) break;
        if (step.at > a && step.tree !== tree) { list.push([a, step.at, tree]); a = step.at; }
        tree = step.tree;
      }
      list.push([a, s.b, tree]);
    }
    for (const [sid, list] of groups) {
      let end = from;
      for (const [a, b, tree] of list.sort((x, y) => x[0] - y[0])) {
        const start = Math.max(a, end), stop = Math.min(b, now);
        if (b > from) row(tree).sessions.add(sid);
        if (stop <= start) continue;
        const r = row(tree);
        r.ms += stop - start;
        total.ms += stop - start;
        spread(r.series.ms, start, stop);
        spread(total.series.ms, start, stop);
        end = stop;
      }
    }

    const state = new Map(live.map(s => [s.id, s]));
    for (const s of sessions) {
      if (s.last < from || !s.last || worked.has(s.sid) || !isHere(s)) continue;
      if (robots.has(s.sid)) { autoRuns.sessions.add(s.sid); if (!auto) continue; }
      row(own(s.repo) ? home(s.sid) : line(s.sid, s.repo)).sessions.add(s.sid);
    }
    for (const s of live) {
      if (s.auto && !auto) continue;
      const key = s.repo ? s.repo.key : '', r = row(own(key) ? (s.tree ? s.tree.key : '') : line(s.id, key));
      if (s.state === 'finished') { if (s.since >= from && isHere({ sid: s.id, repo: key })) r.sessions.add(s.id); } else if (s.state in r) { r[s.state]++; total[s.state]++; }
    }

    const waiting = sid => { const s = state.get(sid); return !!s && s.state !== 'finished' && s.state !== 'quiet'; };
    const finish = r => {
      const ids = [...r.sessions];
      return { ...r, sessions: ids.length, finished: ids.filter(id => !waiting(id)).length, tokens: r.tin + r.w5 + r.w1 + r.read + r.out };
    };
    for (const r of rows.values()) for (const id of r.sessions) total.sessions.add(id);
    const list = [...rows.values()].map(finish).filter(r => r.sessions || r.needs || r.working || r.stuck).sort((a, b) => b.cost - a.cost || b.ms - a.ms || b.sessions - a.sessions);
    // A worktree is called like its folder. Where two are called the same, the folders above them tell the difference.
    const named = list.filter(r => r.key && r.root);
    if (!many) for (const r of named) r.name = core.treeName(r.root, repo.root);
    for (let n = 2; n < 6; n++) for (const r of named.filter((a, i, all) => all.some(b => b !== a && b.name === a.name))) r.name = r.root.split(/[\\/]+/).slice(-n).join('/');
    return {
      range, from, many, total: finish(total), rows: list,
      autoRuns: { ...autoRuns, sessions: autoRuns.sessions.size, included: auto },
      unknownModels: [...unknown], pricesChecked: prices.CHECKED, pricesSource: prices.SOURCE,
      series: { unit, t0: bars.map(b => b.t0) },
    };
  }
}

/** "claude-opus-5-6" is "Opus 5.6". */
const modelLabel = m => {
  const x = /^claude-([a-z]+)-(\d+)(?:-(\d+))?$/.exec(m);
  return x ? `${x[1][0].toUpperCase()}${x[1].slice(1)} ${x[2]}${x[3] ? `.${x[3]}` : ''}` : m;
};

/**
 * A percent split by the cost share of each model, from models(): [{ model, percent }], biggest first. The parts add up to the percent
 * (largest remainder). The server splits 100: each model's share of what was used of a limit. A model without a price gets percent null. [] when the logs show nothing in that window.
 * ponytail: the share is the estimated API cost on this computer; Anthropic does not say how it weighs each model, nor what other computers used.
 */
function splitPercent(models, percent) {
  const priced = models.filter(m => m.cost > 0), total = priced.reduce((n, m) => n + m.cost, 0);
  if (!total) return [];
  const parts = priced.map(m => { const exact = (percent * m.cost) / total; return { model: modelLabel(m.model), tokens: m.tokens || 0, exact, percent: Math.floor(exact) }; });
  let left = percent - parts.reduce((n, p) => n + p.percent, 0);
  for (const p of [...parts].sort((a, b) => b.exact - b.percent - (a.exact - a.percent))) if (left-- > 0) p.percent++;
  return [...parts.sort((a, b) => b.exact - a.exact).map(({ model, tokens, percent: p }) => ({ model, tokens, percent: p })),
    ...models.filter(m => m.cost === null).map(m => ({ model: modelLabel(m.model), tokens: m.tokens || 0, percent: null }))];
}

/** The report as a table for Excel. */
function toCsv(report) {
  // A cell that starts with = + - or @ would run as a formula, so put a quote mark before it.
  const cell = v => {
    let s = String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const head = [report.many ? 'Repo' : 'Worktree', 'Folder', 'Needs you now', 'Working now', 'Possibly stuck now', 'Finished', 'Sessions', 'Working hours', 'Input tokens',
    'Cache write tokens', 'Cache read tokens', 'Output tokens', 'All tokens', 'Estimated cost in USD (API list prices, not your bill)'];
  const line = r => [r.name, r.root, r.needs, r.working, r.stuck, r.finished, r.sessions, (r.ms / 3_600_000).toFixed(2), r.tin, r.w5 + r.w1, r.read, r.out, r.tokens, r.cost.toFixed(2)];
  return `\ufeff${[head, ...report.rows.map(line), line(report.total)].map(r => r.map(cell).join(',')).join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------- the thread that keeps history up to date

/**
 * Starts the thread. `follow` is the key of the repo you chose, or '' for none and for a folder with many repos: its report has no worktrees.
 * onProgress gets { reading, first, done, bytes, ready, sorting } where ready is the longest range that is complete, and sorting says how
 * many percent of the older logs of your repo are looked through for worktrees, or null. onTold gets news for core.Repos.hear.
 * worker.ask('report', args) promises History.report(args), and worker.ask('list') promises History.list(). They are made in the thread
 * between two reads, so the dashboard's own thread stays quick. worker.alive says whether the thread still runs.
 */
function startWorker({ dbFile, folders, follow = '', onProgress = () => {}, onTold = () => {} }) {
  const worker = new Worker(__filename, { workerData: { claudeWatch: true, dbFile, folders, follow } });
  const waiting = new Map();
  let n = 0;
  worker.alive = true;
  worker.ask = (what, args) => new Promise((resolve, reject) => {
    if (!worker.alive) return reject(new Error('The history thread has stopped.'));
    waiting.set(++n, { resolve, reject });
    worker.postMessage({ id: n, what, args });
  });
  worker.on('message', m => {
    if (m.told) return onTold(m.told);
    if (m.id === undefined) return onProgress(m);
    const w = waiting.get(m.id);
    waiting.delete(m.id);
    if (w) (m.error ? w.reject(new Error(m.error)) : w.resolve(m.value));
  });
  worker.on('error', e => { console.error('Reading history stopped:', e.message); onProgress({ error: e.message }); });
  worker.on('exit', () => {
    worker.alive = false;
    for (const w of waiting.values()) w.reject(new Error('The history thread has stopped.'));
    waiting.clear();
  });
  return worker;
}

const GONE = new Set(['ENOENT', 'EPERM', 'EBUSY', 'EACCES']);      // a log that is gone or locked: next time

async function runWorker({ dbFile, folders, follow }) {
  const history = new History(dbFile);
  const repos = new core.Repos(history.worktrees(), history.told());
  const before = new core.Repos(history.worktrees());              // finds repos like the version without worktrees did: see History.again
  const known = new Map(history.files().map(f => [f.path, f]));
  const saved = new Map(repos.saved), told = new Map(repos.told);
  let dirs = folders, wake = () => {};
  let older = null, all = 0, left = 0;                             // the logs that need a second look, and how many bytes that is for your repo
  parentPort.on('message', m => {
    if (m.folders) { dirs = m.folders; wake(); }                     // a Claude folder that was not there before: read it at once
    if (m.follow !== undefined) { follow = m.follow; older = null; setTimeout(() => wake(), 1000); }      // first the page gets its answers about it
    if (m.id !== undefined) {         // a question: answered between two reads, never in the middle of one
      try { parentPort.postMessage({ id: m.id, value: m.what === 'list' ? history.list(repos) : history.report(m.args) }); } catch (e) { parentPort.postMessage({ id: m.id, error: e.message }); }
    }
  });
  const pause = ms => new Promise(r => { const t = setTimeout(r, ms); wake = () => { clearTimeout(t); r(); }; });

  // A history made before the slots table: fill the last 8 days of slots once (the weekly limit looks back 7 days).
  if (history.db.prepare('PRAGMA user_version').get().user_version < 1) {
    history.transaction(() => {
      history.fillSlots(core.listLogs(dirs), Date.now() - 8 * DAY);
      history.db.exec('PRAGMA user_version = 1');
    });
  }

  for (;;) {
    const began = Date.now();
    const today = core.startOfDay(began);
    const age = f => (f.mtime >= today ? 0 : f.mtime >= rangeStart('7d', began) ? 1 : f.mtime >= rangeStart('30d', began) ? 2 : 3);
    const todo = core.listLogs(dirs).filter(f => { const k = known.get(f.file); return !k || k.size !== f.size || k.mtime !== f.mtime; })
      .map(f => { const k = known.get(f.file); return { ...f, age: age(f), fresh: k && k.size <= f.size ? f.size - k.size : f.size }; })
      .sort((a, b) => a.age - b.age || a.size - b.size);
    const bytes = todo.reduce((n, f) => n + f.fresh, 0);
    const first = bytes > 300e6;                     // a lot to read, so the reports are not complete yet
    let done = 0, i = 0, until = 0;
    const tell = () => parentPort.postMessage({ reading: i < todo.length, first, done, bytes, files: todo.length - i,
      ready: ['', 'today', '7d', '30d', 'all'][i < todo.length ? todo[i].age : 4], sorting: left > 0 ? Math.min(99, Math.floor((1 - left / all) * 100)) : null });
    /** After 400 ms of work: says how far it is, and lets questions in. */
    const breathe = async () => { if (Date.now() < until) return; tell(); await pause(0); until = Date.now() + 400; };
    /** The second look at a log that was read by a version without worktrees. Only once a repo is chosen, so that the first question gets a quick answer. */
    const again = async f => {
      older.delete(f.file);
      let at = 0;
      const count = pos => { if (f.first) left -= pos - at; at = pos; };
      try { for (const pos of history.again(f.file, repos, before)) { count(pos); await breathe(); } } catch (e) { if (!GONE.has(e.code)) throw e; }
      count(f.size);
      await breathe();
    };
    if (follow && !older) {
      older = new Map(history.older(follow).map(f => [f.file, f]));
      all = left = [...older.values()].reduce((n, f) => n + (f.first ? f.size : 0), 0);
    }
    tell();
    while (i < todo.length) {
      if (older && older.has(todo[i].file)) await again(older.get(todo[i].file));
      until = Date.now() + 400;
      history.transaction(() => {
        do {
          const f = todo[i++];
          try { history.read(f, repos); known.set(f.file, { size: f.size, mtime: f.mtime }); } catch (e) { if (!GONE.has(e.code)) throw e; }
          done += f.fresh;
        } while (i < todo.length && Date.now() < until && !(older && older.has(todo[i].file)));
        for (const [k, root] of repos.saved) if (saved.get(k) !== root) { history.q.worktree.run(k, root); saved.set(k, root); }
      });
      const news = [...repos.told].filter(([k, root]) => told.get(k) !== root);
      if (news.length) { for (const [k, root] of news) told.set(k, root); parentPort.postMessage({ told: news }); }
      tell();
      await pause(0);
    }
    // Then the older logs, with a look for news every 20 seconds.
    while (older && older.size && Date.now() - began < 20_000) await again(older.values().next().value);
    tell();
    if (!older || !older.size) await pause(follow && !older ? 1000 : Math.max(30_000, (Date.now() - began) * 20));      // at most about 5% of one processor core
  }
}

if (!isMainThread && workerData && workerData.claudeWatch) {
  runWorker(workerData).catch(e => { throw e; });
}

module.exports = { History, startWorker, toCsv, inOrder, splitPercent, dayOf, hash, rangeStart, RANGES, buckets };
