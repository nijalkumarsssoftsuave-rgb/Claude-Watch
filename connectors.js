'use strict';
/*
 * connectors.js: which connectors (MCP servers) are installed on this computer, and which of them are connected.
 *
 * It only reads, and it asks nobody. Claude writes into the log of each session which connectors gave their tools, which need a
 * sign-in and which failed. What is installed is in Claude's settings. Every Claude folder is judged on its own, and at the end
 * all of them become one list for the whole computer. Besides core.js this is the only file that knows such formats.
 *
 * The settings also hold addresses, commands and passwords. Only names, yes or no, and short error codes leave the functions
 * that read them. The reading runs in its own thread, because one log can have a gigabyte. data/connectors.json keeps the last
 * answer and what it was made of, because Claude removes old logs.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const core = require('./core.js');

const HOUR = 60 * core.MIN, DAY = 24 * HOUR;
const OLD = 30 * DAY;               // what was said before that does not count any more
const EVERY = 10_000;               // the thread looks again after this time, and only while a page asks
const TAIL = 64 << 20;              // of a very big log the end is mostly enough, see Log.update
const DEEP = 1500;                  // so many logs are opened in one look at most

// ---------------------------------------------------------------- names

const object = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
const word = v => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200) : '');
const words = v => (Array.isArray(v) ? v.map(word).filter(Boolean) : []);
const inside = (dir, top) => dir === top || dir.startsWith(`${top}/`);
const isClaudeAi = name => name.startsWith('claude.ai ');
/** ['plugin:acme:docs', 'acme', 'docs'] for a connector that a plugin brings, else null. */
const pluginOf = name => /^plugin:([^:]+):(.+)$/s.exec(name);

/** The id of a connector in the names of its tools: "claude.ai My Files" has the tool mcp__claude_ai_My_Files__read. */
const idOf = name => name.replace(/[^a-zA-Z0-9-]+/g, '_').replace(/^_(?=.)|(?<=.)_$/g, '');
/** The name behind an id that stands nowhere else. */
function nameOf(id) {
  if (id.startsWith('claude_ai_')) return `claude.ai ${id.slice(10).replace(/_/g, ' ')}`;
  const p = /^plugin_(.+)_([^_]+)$/.exec(id);
  return p ? `plugin:${p[1]}:${p[2]}` : id;
}
/** Is this only a guess from an id? "Price & List" and "Price List" have the same id. */
const isGuess = name => name === nameOf(idOf(name));
/** The id of the connector that a tool belongs to, or '' for Claude's own tools. `odd` are ids with "__" in them, where the usual cut is wrong. */
function serverOf(tool, odd) {
  if (!tool.startsWith('mcp__')) return '';
  for (const o of odd) if (tool.startsWith(`mcp__${o}__`)) return idOf(o);
  const end = tool.indexOf('__', 6);
  return end < 0 ? '' : idOf(tool.slice(5, end));
}
const oddOnes = names => [...names].map(n => n.replace(/[^a-zA-Z0-9_-]/g, '_')).filter(n => n.includes('__'));
/** The same connector can be there several times, with small differences: "My Notes", "my-notes". */
const keyOf = name => name.normalize('NFKC').toLowerCase().replace(/[\s_-]+/g, '') || name;
/** Such as 502 or CONNECT_TIMEOUT. Anything else could be a piece of a message. */
const codeOf = v => (/^(?:\d{3}|[A-Z][A-Z0-9_]{2,39})$/.test(String(v)) ? String(v) : '');

// ---------------------------------------------------------------- what is installed

/** What is in a file, or null. One that is there but cannot be read is noted in `broken`: Claude may be writing it right now. */
function readJson(file, broken = []) {
  try {
    return fs.statSync(file).isFile() ? JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) : null;
  } catch (e) {
    if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') broken.push(file);
    return null;
  }
}
/** The names of the connectors in { "mcpServers": { name: … } }, or in the inner part alone. */
const serversIn = j => Object.entries(object(object(j).mcpServers || j)).filter(([, v]) => v === object(v)).map(([n]) => word(n)).filter(Boolean);

/** `.claude.json` is in the folder, or next to it for the main folder. The newest one counts, as in core.readUsage. */
function configOf(folder, broken) {
  const places = [path.join(folder, '.claude.json'), path.join(folder, '.config.json')], there = [];
  if (path.basename(folder).toLowerCase() === '.claude') places.push(path.join(path.dirname(folder), '.claude.json'));
  for (const p of places) try { there.push([p, fs.statSync(p).mtimeMs]); } catch { /* not there */ }
  return there.length ? object(readJson(there.sort((a, b) => b[1] - a[1])[0][0], broken)) : {};
}

/** The connectors that a plugin brings: its name, and theirs. */
function pluginServers(dir, id) {
  const about = object(readJson(path.join(dir, '.claude-plugin', 'plugin.json'))), names = new Set(serversIn(readJson(path.join(dir, '.mcp.json'))));
  for (const s of [].concat(about.mcpServers || [])) {
    const file = typeof s === 'string' && s.endsWith('.json') ? path.resolve(dir, s) : '';
    if (file && !inside(core.pathKey(file), core.pathKey(dir))) continue;      // a plugin may not point to other files
    for (const n of serversIn(file ? readJson(file) : s)) names.add(n);
  }
  return [word(about.name) || id.split('@')[0], names];
}

/**
 * What the settings of one Claude folder say:
 *   names   name -> { from: Set of 'user', 'repo', 'plugin', on: true, false (turned off) or null (nobody turned it on) }
 *   off     name -> the project folders where it is turned off
 *   ever    the connectors of claude.ai that worked at some time
 *   asked   name -> when Claude noted that it needs a sign-in
 *   noClaudeAi   the connectors of claude.ai are turned off
 *   broken  the files that could not be read
 * `repos` remembers for five minutes what the .mcp.json files say.
 */
function readSettings(folder, repos = new Map(), now = Date.now()) {
  const broken = [], out = { names: new Map(), off: new Map(), ever: [], asked: new Map(), noClaudeAi: false, broken };
  const add = (name, from, on = true) => {
    const x = out.names.get(name);
    if (x) { x.from.add(from); x.on = x.on || on; } else out.names.set(name, { from: new Set([from]), on });
  };
  const config = configOf(folder, broken), settings = object(readJson(path.join(folder, 'settings.json'), broken));
  for (const n of serversIn(config.mcpServers)) add(n, 'user');
  out.ever = words(config.claudeAiMcpEverConnected).filter(isClaudeAi);

  const seen = new Set();
  for (const [dir, p] of Object.entries(object(config.projects))) {
    for (const n of serversIn(object(p).mcpServers)) add(n, 'user');
    for (const n of [...words(object(p).disabledMcpServers), ...words(object(p).disabledMcpjsonServers)]) out.off.set(n, [...(out.off.get(n) || []), core.pathKey(dir)]);
    if (/^[\\/]{2}/.test(dir)) continue;                    // on the network or inside WSL: asking there can take long, or start it
    // Claude also uses the .mcp.json files of the folders above.
    for (let d = path.resolve(dir); !seen.has(d); d = path.dirname(d)) {
      seen.add(d);
      if (!repos.has(d) || repos.get(d).until < now) repos.set(d, { names: serversIn(object(readJson(path.join(d, '.mcp.json'))).mcpServers), until: now + 5 * core.MIN });
      for (const n of repos.get(d).names) add(n, 'repo');
    }
  }

  for (const [id, list] of Object.entries(object(object(readJson(path.join(folder, 'plugins', 'installed_plugins.json'), broken)).plugins))) {
    for (const p of [].concat(list)) {
      if (typeof object(p).installPath !== 'string') continue;
      // A plugin can be turned on for everything, or only in the settings of one project.
      const local = typeof p.projectPath === 'string' ? ['settings.json', 'settings.local.json'].map(f => object(readJson(path.join(p.projectPath, '.claude', f)))) : [];
      const said = [settings, ...local].map(s => object(s.enabledPlugins)[id]).filter(v => v !== undefined), [plugin, names] = pluginServers(p.installPath, id);
      for (const n of names) add(`plugin:${plugin}:${n}`, 'plugin', said.length ? said.some(Boolean) : null);
    }
  }

  out.noClaudeAi = settings.disableClaudeAiConnectors === true || /^(?:0|false|no|off)$/i.test(String(object(settings.env).ENABLE_CLAUDEAI_MCP_SERVERS));
  for (const [n, x] of Object.entries(object(readJson(path.join(folder, 'mcp-needs-auth-cache.json'))))) if (word(n)) out.asked.set(word(n), Number(object(x).timestamp) || 0);
  return out;
}

// ---------------------------------------------------------------- what the sessions said

const NOTE = Buffer.from('"deferred_tools_delta"'), REPLY = Buffer.from('"type":"assistant"');
const LISTS = { needsAuthMcpServers: 'auth', failedMcpServers: 'failed', pendingMcpServers: 'pending' };

/** Who started this session and when. That is in the first lines. */
function headOf(file) {
  const fd = fs.openSync(file, 'r'), buf = Buffer.alloc(1 << 16);
  try {
    const text = buf.toString('latin1', 0, fs.readSync(fd, buf, 0, buf.length, 0)), find = re => (re.exec(text) || [])[1];
    return { script: core.isAuto(find(/"entrypoint":"([^"]{1,60})"/)), began: Date.parse(find(/"timestamp":"([^"]{1,40})"/)) || 0 };
  } finally { fs.closeSync(fd); }
}

/**
 * What one log says. Claude notes in it when the tools of a connector came or went, together with three full lists: needs a
 * sign-in, failed, still starting. Nothing is noted while nothing changes, so the last notes hold until the last reply.
 */
class Log {
  constructor(file, head, odd = []) {
    Object.assign(this, { file, ...head, names: odd });
    this.reset();
  }

  reset() { Object.assign(this, { offset: 0, seen: 0, noted: 0, cwd: '', again: false, whole: false, on: new Map(), lists: new Map(), odd: new Set(this.names) }); }

  /** Reads what is new. After every summary Claude names everything again, so the end of a very big log is enough if one is in there. */
  update(size, tail = TAIL) {
    if (size < this.offset) this.reset();                   // another file now
    if (size === this.offset) return;
    if (!this.offset && size > tail) {
      this.read(size - tail, size);
      if (this.whole) return;
      this.reset();
    }
    this.read(this.offset, size);
  }

  read(from, size) {
    let at = -1, length = 0;
    this.offset = core.readLines(this.file, from, (line, pos) => {
      if (line.includes(NOTE)) this.note(line); else if (line.includes(REPLY)) { at = pos; length = line.length; }
    }, { chunk: Math.min(4 << 20, Math.max(1 << 16, size - from)) });
    if (at < 0) return;
    const fd = fs.openSync(this.file, 'r'), last = Buffer.alloc(length);
    try { fs.readSync(fd, last, 0, length, at); } finally { fs.closeSync(fd); }
    try { this.time(JSON.parse(last.toString('utf8'))); } catch { /* damaged */ }
  }

  time(j) { this.seen = Math.max(this.seen, Math.min(Date.now(), Date.parse(object(j).timestamp) || 0)); }

  note(line) {
    let j;
    try { j = object(JSON.parse(line.toString('utf8'))); } catch { return; }   // damaged
    const a = object(j.attachment);
    if (a.type !== 'deferred_tools_delta' || j.isSidechain) return;
    this.time(j);
    this.began = this.began || this.seen;
    if (typeof j.entrypoint === 'string') this.script = core.isAuto(j.entrypoint);
    if (typeof j.cwd === 'string' && j.cwd) this.cwd = this.cwd || core.pathKey(j.cwd);
    const lists = Object.keys(LISTS).filter(k => Array.isArray(a[k])), added = words(a.addedNames);
    if (lists.length) {
      this.lists = new Map(lists.flatMap(k => a[k].map(x => [word(object(x).name || x), LISTS[k] + (codeOf(object(x).errorCode) && `:${codeOf(x.errorCode)}`)])).filter(([n]) => n));
      for (const o of oddOnes(this.lists.keys())) this.odd.add(o);
      this.noted = this.seen;
      this.whole = this.whole || this.again;
    } else if (added.length) {                              // without the lists: this comes after a summary, and names everything again
      if (this.noted) this.on.clear();
      this.again = true;
    }
    for (const t of [...added, ...words(a.readdedNames)]) {
      const id = serverOf(t, this.odd);
      if (id) this.on.set(id, (this.on.get(id) || new Set()).add(t));
    }
    for (const t of words(a.removedNames)) {
      const id = serverOf(t, this.odd), tools = this.on.get(id);
      if (tools && tools.delete(t) && !tools.size) this.on.delete(id);
    }
  }

  /** The part that counts, and that data/connectors.json keeps: no tools, only the ids of the connectors that have some. */
  get said() { return { file: this.file, script: this.script, began: this.began, seen: this.seen, noted: this.noted, cwd: this.cwd, on: new Set(this.on.keys()), lists: this.lists }; }
}

const pack = s => ({ ...s, on: [...s.on], lists: Object.fromEntries(s.lists) });
const unpack = s => ({ ...s, on: new Set(words(s.on)), lists: new Map(Object.entries(object(s.lists)).map(([n, v]) => [n, String(v)])) });

// ---------------------------------------------------------------- judging one Claude folder

/** What a session said last about a connector: 'connected', 'auth', 'failed:502', 'pending' (still starting) or undefined. */
function saysOf(log, name) {
  const said = log.lists.get(name);
  return (!said || said === 'pending') && log.on.has(idOf(name)) ? 'connected' : said;
}

const RANK = ['connected', 'auth', 'failed', 'pending', 'old', 'unused', 'off', 'unknown'];
/**
 * Of { state, code, at } the one that counts. Many sessions can be open side by side, each with its own connections. So everything
 * that was said within one hour counts as said at the same moment, and there the best news wins. That also keeps the page calm.
 */
function strongest(list) {
  const from = Math.max(...list.map(e => e.at)) - HOUR;
  return list.filter(e => e.at >= from).sort((a, b) => RANK.indexOf(a.state) - RANK.indexOf(b.state) || (a.code > b.code) - (a.code < b.code) || b.at - a.at)[0];
}

/**
 * The connectors of one Claude folder: rows of { name, from, state, code, at }, and `extra`: what sessions had, but no settings know.
 * `set` is from readSettings, `logs` is what the sessions said, `had` are all names that the settings had at some time.
 * What a script had can only change the state of a connector, never add one: scripts can bring their own.
 */
function judge(set, logs, now = Date.now(), had = new Set()) {
  const told = logs.filter(l => l.noted || l.on.size), full = told.filter(l => l.noted && !l.script);
  const at = Math.max(0, ...(full.length ? full : told).map(l => l.seen)), lately = full.filter(l => l.seen >= at - DAY);
  const names = new Map([...set.names].map(([n, x]) => [n, { from: [...x.from], on: x.on }])), extra = new Set(), used = new Set(), known = new Map();
  for (const n of [...set.names.keys(), ...set.ever, ...told.flatMap(l => [...l.lists.keys()])]) if (!known.has(idOf(n))) known.set(idOf(n), n);
  const namesIn = l => [...new Set([...l.lists.keys(), ...[...l.on].map(id => known.get(id) || nameOf(id))])];

  // Every new session gets the same connectors from claude.ai. So the session that started last knows them all, and which ones are gone.
  const web = lately.filter(l => namesIn(l).some(isClaudeAi)).sort((a, b) => b.began - a.began), last = web[0];
  let theirs = set.ever;
  if (!set.noClaudeAi && last) {
    used.add(last);
    theirs = [...namesIn(last), ...[...set.off].filter(([, dirs]) => dirs.some(d => inside(last.cwd, d))).map(([n]) => n),
      ...web.filter(l => l.seen >= at - HOUR).flatMap(l => namesIn(l).filter(n => saysOf(l, n) === 'connected'))];
  } else if (!set.noClaudeAi) theirs = full.length ? [] : [...set.ever, ...set.asked.keys()];
  for (const n of theirs) if (isClaudeAi(n)) names.set(n, { from: ['claude.ai'], on: !set.noClaudeAi });

  // Claude also has plugins that no settings mention. They count while a session of the last day has them.
  for (const l of lately) {
    for (const n of namesIn(l)) {
      if (names.has(n) || had.has(n) || isClaudeAi(n)) continue;
      if (pluginOf(n)) { names.set(n, { from: ['plugin'], on: true }); used.add(l); } else extra.add(n);
    }
  }

  const rows = [...names].map(([name, x]) => {
    const row = { name, from: x.from, code: '', at: 0 }, off = set.off.get(name) || [];
    if (x.on === false) return { ...row, state: 'off' };
    const heard = told.filter(l => !off.some(d => inside(l.cwd, d))).map(l => { const [state, code = ''] = (saysOf(l, name) || '').split(':'); return { l, state, code, at: l.seen }; }).filter(e => e.state);
    const sure = heard.filter(e => e.state !== 'pending' || e.l.seen - e.l.noted > 5 * core.MIN);      // "still starting" says nothing about a new session
    if (set.asked.has(name)) sure.push({ state: 'auth', code: '', at: set.asked.get(name) });
    const last = strongest(sure);
    if (!last) return { ...row, state: heard.length ? 'pending' : off.length || x.on === null ? 'off' : told.some(l => l.noted) ? 'unused' : 'unknown' };
    if (last.l) used.add(last.l);
    return { ...row, at: last.at, ...(last.at < now - OLD ? { state: 'old' } : { state: last.state, code: last.code }) };
  });
  return { rows, extra, at, used, told: told.length > 0 };
}

/** One list for the whole computer. The same connector from several places is one row, and it is connected if one of them is. */
function merge(found) {
  const FROM = ['claude.ai', 'plugin', 'user', 'repo'], WHY = ['failed', 'auth', 'pending', 'off', 'old', 'unused', 'unknown'];
  // One folder may only know the tools of a connector, and another one its full name.
  const full = new Map(found.flatMap(f => f.rows).filter(r => !isGuess(r.name)).map(r => [idOf(r.name), r.name])), named = n => (isGuess(n) && full.get(idOf(n))) || n;
  const at = Math.max(0, ...found.map(f => f.at)), all = found.flatMap(f => f.rows.map(r => ({ ...r, name: named(r.name) }))), brings = new Map(), same = new Map(), connected = [], other = [];
  for (const p of all.map(r => pluginOf(r.name)).filter(Boolean)) brings.set(p[1], (brings.get(p[1]) || new Set()).add(p[2]));
  for (const r of all) {
    const p = pluginOf(r.name), name = p ? (brings.get(p[1]).size > 1 ? `${p[1]}: ${p[2]}` : p[1]) : isClaudeAi(r.name) ? r.name.slice(10) : r.name;
    same.set(keyOf(name), [...(same.get(keyOf(name)) || []), { ...r, name }]);
  }
  for (const list of same.values()) {
    const on = list.filter(r => r.state === 'connected'), rows = on.length ? on : list, best = strongest(rows), from = new Set(rows.flatMap(r => r.from));
    const [first] = [...rows].sort((a, b) => FROM.indexOf(a.from[0]) - FROM.indexOf(b.from[0]));
    const row = { name: first.name, from: FROM.filter(f => from.has(f)) };
    if (!on.length) Object.assign(row, { why: best.state }, best.code && { code: best.code });
    if (best.at && best.at < at - DAY) row.at = best.at;                       // otherwise the time of the whole list is good enough
    (on.length ? connected : other).push(row);
  }
  const byName = (a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true });
  return {
    state: !same.size ? 'none' : found.some(f => f.told) ? 'ok' : 'unknown', at,
    connected: connected.sort(byName), other: other.sort((a, b) => WHY.indexOf(a.why) - WHY.indexOf(b.why) || byName(a, b)),
    builtIn: [...new Set(found.flatMap(f => [...f.extra].map(named)))].filter(n => !same.has(keyOf(n))).sort((a, b) => a.localeCompare(b, 'en')),
  };
}

// ---------------------------------------------------------------- looking again and again

const listDir = dir => { try { return fs.readdirSync(dir); } catch { return []; } };

/** One Claude folder: which logs it has, and what was read from them. */
class Folder {
  constructor(dir, saved) {
    Object.assign(this, { dir, dirs: new Map(), files: new Map(), done: new Map(), repos: new Map(), looked: 0, bottom: 0 });
    this.had = new Set(words(object(saved).had));
    this.logs = new Map((Array.isArray(object(saved).logs) ? saved.logs : []).filter(s => typeof object(s).file === 'string').map(s => [s.file, { said: unpack(s) }]));
  }

  /** Lists the logs. After the first time only folders where something was added, because one can hold 30,000 logs. */
  find(now) {
    if (now - this.looked > 5 * core.MIN) { this.dirs.clear(); this.files.clear(); }                // logs also grew while nobody looked
    this.looked = now;
    for (const d of listDir(path.join(this.dir, 'projects'))) {
      const dir = path.join(this.dir, 'projects', d);
      try {
        const { mtimeMs } = fs.statSync(dir);
        if (this.dirs.get(dir) === mtimeMs) continue;
        this.dirs.set(dir, mtimeMs);
      } catch { continue; }
      for (const n of listDir(dir)) {
        const file = path.join(dir, n);
        if (n.endsWith('.jsonl') && !this.files.has(file)) try { this.files.set(file, fs.statSync(file).mtimeMs); } catch { /* just removed */ }
      }
    }
  }

  read(file, head) {
    try {
      let log = this.logs.get(file);
      if (!(log instanceof Log)) log = new Log(file, head || headOf(file), oddOnes([...this.set.names.keys(), ...this.set.ever]));
      log.update(fs.statSync(file).size);
      this.logs.set(file, log);
    } catch { /* removed or locked: what it said before still counts */ }
    this.done.set(file, this.files.get(file));
  }

  /** `open` are the logs of the open sessions. Then come other logs, the newest first, until older ones cannot say anything new. */
  look(open, now) {
    let robots = this.looked ? 3 : 20, left = DEEP;
    const set = readSettings(this.dir, this.repos, now);
    if (!this.set || !set.broken.length) this.set = set;
    for (const n of this.set.names.keys()) this.had.add(n);
    this.find(now);
    for (const file of new Set([...open, ...[...this.logs].filter(([, l]) => l instanceof Log).map(([f]) => f)])) this.read(file);

    const decide = () => judge(this.set, [...this.logs.values()].map(l => l.said), now, this.had);
    let r = decide();
    const end = () => Math.max(this.bottom, now - OLD, Math.min(r.at - DAY, ...r.rows.filter(x => x.state !== 'off').map(x => x.at && x.at - HOUR)));
    const from = end();
    for (const [file, time] of [...this.files].filter(([f, t]) => t > from && this.done.get(f) !== t).sort((a, b) => b[1] - a[1])) {
      if (time <= end()) break;
      if (!left--) { this.bottom = time; break; }
      this.done.set(file, time);
      let head;
      try { head = headOf(file); } catch { continue; }
      if (head.script && robots-- <= 0) continue;           // of the many logs of scripts the newest are enough
      this.read(file, head);
      r = decide();
    }
    // Forget sessions that have nothing to say any more.
    const keep = new Set([...open, ...[...r.used].map(s => s.file)]);
    for (const [file, { said }] of this.logs) if (!keep.has(file) && (said.script || said.seen < r.at - DAY)) this.logs.delete(file);
    this.saved = { had: [...this.had], logs: [...r.used].map(pack) };
    return r;
  }
}

/** What was known the last time. A damaged file is put aside, never deleted. */
function load(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { return {}; }           // the first time
  try { return object(JSON.parse(text)); } catch {
    try { fs.renameSync(file, `${file}.damaged-${Date.now()}`); } catch { /* it stays where it is */ }
    return {};
  }
}

class Watcher {
  constructor(file) {
    Object.assign(this, { file, folders: new Map(), print: '', wrote: 0, saved: { ...object(load(file).folders) } });
  }

  look(dirs, open = [], now = Date.now()) {
    const answer = merge(dirs.map(dir => {
      const key = core.pathKey(dir);
      if (!this.folders.has(key)) this.folders.set(key, new Folder(dir, this.saved[key]));
      return this.folders.get(key).look(open.filter(f => inside(core.pathKey(f), key)), now);
    }));
    for (const [key, f] of this.folders) this.saved[key] = f.saved;
    this.write(answer, now);
    return answer;
  }

  /** Written when something changed. The times alone change all the time, so for them every five minutes is enough. */
  write(last, now) {
    const text = JSON.stringify({ last, folders: this.saved }), print = text.replace(/"(?:at|began|seen|noted)":\d+/g, '');
    if (print === this.print && now - this.wrote < 5 * core.MIN) return;
    try { fs.writeFileSync(`${this.file}.tmp`, text); fs.renameSync(`${this.file}.tmp`, this.file); Object.assign(this, { print, wrote: now }); } catch { /* the page still shows it */ }
  }
}

// ---------------------------------------------------------------- the thread, and the side of the server

/** list() answers at once with what is known, and lets the thread look again if that is more than ten seconds old. */
class Connectors {
  constructor({ dataDir, folders, sessions = () => [], every = EVERY }) {
    Object.assign(this, { file: path.join(dataDir, 'connectors.json'), folders, sessions, every, next: 0, worker: null });
    const { last } = load(this.file);
    this.value = Array.isArray(object(last).connected) && Array.isArray(last.other) ? last : { state: 'reading' };
  }

  list() {
    if (Date.now() >= this.next) this.look();
    return this.value;
  }

  look() {
    const what = { folders: this.folders(), open: this.sessions().map(s => s.file).filter(Boolean) };
    if (!this.worker) {
      const worker = this.worker = new Worker(__filename, { workerData: { connectors: this.file } });
      worker.on('message', ({ value, error }) => {
        if (error) console.error('Reading the connectors failed:', error); else this.value = value;
        this.next = Date.now() + (error ? 6 * this.every : this.every);
      });
      worker.on('error', e => { console.error('Reading the connectors stopped:', e.message); this.worker = null; this.next = Date.now() + 6 * this.every; });
      worker.unref();
    }
    this.next = Infinity;                                   // until the answer is there
    this.worker.postMessage(what);
  }

  close() { return this.worker ? this.worker.terminate() : Promise.resolve(); }
}

if (!isMainThread && workerData && workerData.connectors) {
  const watcher = new Watcher(workerData.connectors);
  parentPort.on('message', ({ folders, open }) => {
    try { parentPort.postMessage({ value: watcher.look(folders, open) }); } catch (e) { parentPort.postMessage({ error: e.message }); }
  });
}

module.exports = { Connectors, Watcher, Log, headOf, readSettings };
