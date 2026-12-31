'use strict';
/*
 * core.js: the ONLY file that reads Claude Code's own folders, and it only ever reads.
 *
 * What it reads (none of this is a documented format, so expect it to change):
 *   <claude folder>/sessions/<pid>.json               one small file per OPEN session, removed when it closes
 *   <claude folder>/projects/<slug>/<session>.jsonl   the log of a session
 *   <claude folder>/projects/<slug>/<session>/subagents/**.jsonl   logs of its helper agents
 *
 * If the dashboard shows wrong states after a Claude Code update, this is the file to fix.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');

const MIN = 60_000;
const STUCK_AFTER = 10 * MIN;
const WIN = process.platform === 'win32';
const LINUX = process.platform === 'linux';

// ---------------------------------------------------------------- small helpers

/** One spelling per folder: "D:\Repo", "d:/repo/" and "d:\repo" are the same place on Windows. */
function pathKey(p) {
  const n = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  return WIN ? n.toLowerCase() : n;
}
/** The <slug> of a folder: that is how Claude calls the place for the logs of the sessions that were started there. */
const slug = dir => String(dir || '').replace(/[^a-zA-Z0-9]/g, '-');
/** Where a session was started, to compare: of a folder, and of the log of a session. Claude cuts a long name after 200 characters and adds a code. */
const startKey = dir => (WIN ? slug(dir).toLowerCase() : slug(dir)).slice(0, 200);
const startOfLog = file => startKey(path.basename(path.dirname(file)));
const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const list = p => { try { return fs.readdirSync(p); } catch { return []; } };
const readSmall = p => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
const oneLine = s => s.replace(/\s+/g, ' ').trim();

/** The folder for temporary files. Windows can give a shortened name (JOHNSM~1), so ask for the real one too. */
const TEMP = [os.tmpdir()];
try { TEMP.unshift(fs.realpathSync.native(os.tmpdir())); } catch { /* there is none */ }

/** The folder that holds everybody's home folder. On Linux the one of root is somewhere else. */
const usersDir = home => (home === '/root' ? '/home' : path.dirname(home));
/** A folder as it is typed in a shell: ~ is your home folder, and Git Bash on Windows says /d/shop for D:\shop. */
const typed = p => (WIN ? p.replace(/^\/([a-zA-Z])(?=\/|$)/, '$1:') : p).replace(/^~(?=[\\/]|$)/, () => os.homedir());

function startOfDay(ts) {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// ---------------------------------------------------------------- finding Claude folders

/**
 * Every Claude folder on this computer: ~/.claude and profiles such as ~/.claude-work.
 * With allUsers it also looks in other people's home folders; the system blocks those unless you may read them.
 */
function findClaudeFolders({ home = os.homedir(), extra = [], env = process.env, allUsers = false } = {}) {
  const found = new Map();
  const add = dir => {
    if (dir && (isDir(path.join(dir, 'projects')) || isDir(path.join(dir, 'sessions')))) found.set(pathKey(dir), path.resolve(dir));
  };
  const homes = [home];
  if (allUsers) for (const n of list(usersDir(home))) homes.push(path.join(usersDir(home), n));
  for (const h of homes) for (const n of list(h)) if (n.startsWith('.claude')) add(path.join(h, n));
  for (const d of (env.CLAUDE_CONFIG_DIR || '').split(',')) add(d.trim());
  for (const d of extra) add(d);
  return [...found.values()];
}

/**
 * The Claude folders of this user, each with what CLAUDE_CONFIG_DIR has to be to use it: '' for the main one.
 * Those of other users of the computer are left out: Claude Watch never starts a Claude Code for them.
 */
function ownFolders(folders, home = os.homedir()) {
  const main = pathKey(path.join(home, '.claude')), users = `${pathKey(usersDir(home))}/`, mine = `${pathKey(home)}/`;
  return folders.filter(f => !(pathKey(f).startsWith(users) && !pathKey(f).startsWith(mine))).map(f => ({ folder: f, dir: pathKey(f) === main ? '' : f }));
}

// ---------------------------------------------------------------- reading log lines

/**
 * Calls onLine(buffer, offset) for each complete line after `from`.
 * Returns the offset after the last complete line, so a half-written line is read next time.
 */
function readLines(file, from, onLine, { maxBytes = Infinity, chunk = 4 << 20 } = {}) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunk);
    let pos = from, start = from, carry = null;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, chunk, pos);
      if (!n) break;
      pos += n;
      const data = carry ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n);
      let a = 0, b;
      while ((b = data.indexOf(10, a)) !== -1) {
        if (b > a) onLine(data.subarray(a, b), start + a);
        a = b + 1;
      }
      start += a;
      carry = a < data.length ? Buffer.from(data.subarray(a)) : null;
      if (start - from >= maxBytes) break;
    }
    return start;
  } finally {
    fs.closeSync(fd);
  }
}

const json = buf => { try { return JSON.parse(buf.toString('utf8')); } catch { return null; } };

/** Commands that only change Claude Code itself. They are not something you asked Claude to do. */
const LOCAL_COMMANDS = new Set(('add-dir agents bg clear color compact config context copy cost diff doctor effort exit export fast help ' +
  'hooks ide login logout mcp memory model permissions plugin quit rc remote-control rename resume stats status tasks ' +
  'terminal-setup theme usage vim').split(' ').map(c => '/' + c));

/** The text you typed, without the notes that Claude Code and the editor add around it. '' if you typed nothing. */
function cleanPrompt(t) {
  const cmd = /<command-name>\s*([^<]+?)\s*<\/command-name>/.exec(t);
  if (cmd) {
    if (LOCAL_COMMANDS.has(cmd[1])) return '';
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t);
    return `${cmd[1]} ${args ? args[1].trim() : ''}`.trim();
  }
  const sh = /<bash-input>([\s\S]*?)<\/bash-input>/.exec(t);
  if (sh) return `! ${sh[1].trim()}`;
  if (/^\s*<(task-notification|local-command-\w+|bash-std\w+|teammate-message|cross-session-message|agent-message)\b/.test(t)) return '';
  return t
    .replace(/<(system-reminder|ide_opened_file|ide_selection|ide_diagnostics|local-command-caveat)\b[^>]*>[\s\S]*?<\/\1[^>]*>/g, '')
    .replace(/<\/?pasted_content\b[^>]*>/g, '')
    .trim();
}

const INTERRUPTED = /^\s*\[Request interrupted by user/;

/** Your reply on the dashboard gets into a session through a hook (see replies.js). In the log these words stand in front of it. */
const FROM_YOU = 'The user replied on their own Claude Watch dashboard. Treat this as their next message:';
function replyIn(raw) {
  const at = raw.indexOf(FROM_YOU);
  return at < 0 ? null : raw.slice(at + FROM_YOU.length).replace(/\s*<\/system-reminder>\s*$/, '').trim() || null;
}

function base(j, type) {
  return { type, ts: Date.parse(j.timestamp) || 0, cwd: j.cwd || '', via: j.entrypoint || '', side: !!j.isSidechain };
}

function assistantEntry(j) {
  const m = j.message;
  const content = Array.isArray(m.content) ? m.content : [];
  const text = content.filter(c => c && c.type === 'text' && c.text).map(c => c.text).join('\n\n');
  return {
    ...base(j, 'assistant'),
    id: m.id || j.uuid || '',
    model: m.model || '',
    usage: m.usage || null,
    stop: m.stop_reason || '',
    text,
    tools: content.filter(c => c && c.type === 'tool_use').map(c => ({ id: c.id, name: c.name || '', input: c.input || {} })),
    error: j.isApiErrorMessage ? (text || String(j.error || 'Unknown error')) : null,
  };
}

function userEntry(j) {
  const c = j.message.content;
  const blocks = Array.isArray(c) ? c.filter(Boolean) : [];
  const results = blocks.filter(b => b.type === 'tool_result').map(b => b.tool_use_id);
  const raw = typeof c === 'string' ? c : blocks.filter(b => b.type === 'text').map(b => b.text || '').join('\n');
  const from = j.origin && j.origin.kind;
  let human = null;
  if (!results.length && !j.isMeta && !j.isCompactSummary && !j.isVisibleInTranscriptOnly && (!from || from === 'human') && !INTERRUPTED.test(raw)) {
    human = cleanPrompt(raw) || (blocks.some(b => b.type === 'image') ? '[picture]' : null);
  } else if (from === 'task-notification') human = replyIn(raw);
  return {
    ...base(j, 'user'),
    results,
    human,
    stopped: INTERRUPTED.test(raw),
    // Anything that sets Claude going again: you, a scheduled task, a finished helper, another session.
    // A command you ran yourself with "!" does not.
    trigger: (human !== null && !human.startsWith('! ')) || (!results.length && !!from && from !== 'human'),
  };
}

/** Tool results can be many megabytes. Only the ids, time and folder matter, so do not parse the rest. */
function bigToolResult(buf) {
  const s = buf.toString('latin1');
  const ts = /"timestamp":"([^"]{20,30})"/.exec(s);
  const cwd = [...s.matchAll(/"cwd":("(?:[^"\\]|\\.)*")/g)].pop();
  const via = /"entrypoint":"([^"]+)"/.exec(s);
  let folder = '';
  if (cwd) try { folder = JSON.parse(Buffer.from(cwd[1], 'latin1').toString('utf8')); } catch { /* leave it empty */ }
  return {
    type: 'user', ts: ts ? Date.parse(ts[1]) || 0 : 0, cwd: folder, via: via ? via[1] : '', side: s.includes('"isSidechain":true'),
    results: [...s.matchAll(/"tool_use_id":"([^"]+)"/g)].map(m => m[1]), human: null, stopped: false, trigger: false,
  };
}

/** One log line as a small, stable shape, or null if the dashboard has no use for it. */
function parseEntry(buf) {
  if (buf.length < 20 || buf[0] !== 123) return null;
  const isAssistant = buf.includes('"type":"assistant"');
  if (!isAssistant && !buf.includes('"type":"user"')) {
    if (buf.length > 4096 || !(buf.includes('-title"') || buf.includes('"type":"agent-name"') || buf.includes('"type":"summary"') || buf.includes('"type":"pr-link"'))) return null;
    const j = json(buf);
    if (!j) return null;
    if (j.type === 'pr-link') return /^https:\/\/[^\s"'<>\\]{4,300}$/.test(j.prUrl || '') ? { type: 'pr', url: j.prUrl, n: Number(j.prNumber) || 0 } : null;      // Claude notes the pull request it opened
    if (j.type === 'custom-title' && j.customTitle) return { type: 'title', rank: 3, title: j.customTitle };
    if (j.type === 'agent-name' && j.agentName) return { type: 'title', rank: 2, title: j.agentName };
    if (j.type === 'ai-title' && j.aiTitle) return { type: 'title', rank: 2, title: j.aiTitle };
    if (j.type === 'summary' && j.summary) return { type: 'title', rank: 1, title: j.summary };
    return null;
  }
  if (!isAssistant && buf.length > 65536 && buf.includes('"tool_use_id"')) return bigToolResult(buf);
  const j = json(buf);
  if (!j || !j.message) return null;
  if (j.type === 'assistant') return assistantEntry(j);
  if (j.type === 'user') return userEntry(j);
  return null;
}

// ---------------------------------------------------------------- understanding what Claude said

const OPTION = /^(?:[-*•+]|\(?[0-9]{1,2}[.)]|\(?[A-Za-z][.)])\s+/;
const OPTIONS_LINE = /^[*_]*(?:options|choices)[*_]*\s*:[*_]*\s*(.+\|.+)$/i;
// A dot inside a word (app.js, 2.1.358) or before a small letter (e.g. this one) does not end a sentence.
const SENTENCE = /(?:[^.!?？؟]|\.(?=[^\s.!?？؟"'”’)*_]|\s+\p{Ll}))+(?:[.!?？؟]+["'”’)*_]*|$)/gu;
const ENDS_ASKING = /[?？؟][\s)\]"'”’*_`~\p{Extended_Pictographic}\u{FE0F}]*$/u;
const ENDS_QUOTED = /^(.*)["“'‘`][^"”'’`]*[?？؟]["”'’`][\s.)*_]*$/s;
const STARTS_ASKING = /^\W*(?:(?:and|but|so|or|also|then),? )?(?:who|what|when|where|which|why|how|do|does|did|is|are|am|was|were|will|would|should|shall|can|could|may|might|have|has|want|ok|okay|ready|any)\b/i;
const TO_YOU = /\b(?:you|your|i|me|we|us|shall|should|ok|okay)\b/i;
const ASKS = /\b(?:please (?:confirm|choose|pick|approve|reply|answer|decide)|let me know (?:which|whether|how you)|tell me (?:which|whether|what you|how you|if you want)|(?:waiting|wait) (?:for|on) your|waiting (?:for|on) you\b|reply with)\b/i;
const NOT_YOU = /\bno(?:thing|ne|body| one)(?: \w+){0,3} (?:is|are|was|were) (?:\w+ )?waiting (?:for|on) you\w*/gi;        // "Nothing else is waiting on you."
const YES_NO = /^\W*(?:(?:and|but|so|also|then|ok|okay|if so|if yes),? )?(?!(?:can|could|will|would) you (?!like|want|prefer|mind))(?:do|does|did|is|are|was|were|has|have|will|would|should|shall|can|could|may|want|ready|ok|okay|good|sounds?)\b/i;

/** Does this sentence ask something itself? 'Tomorrow, ask me "is it done?"' only quotes a question. */
function isQuestion(s) {
  if (!ENDS_ASKING.test(s)) return false;
  const quote = ENDS_QUOTED.exec(s);
  return !quote || !quote[1].trim() || STARTS_ASKING.test(quote[1]);
}

/** If a reply ends by asking you something, returns { text, options }. Otherwise null. */
function findQuestion(reply) {
  if (!reply) return null;
  const lines = reply
    .replace(/```[\s\S]*?(?:```|$)/g, '\n')
    // Hide marks inside code, so that `a?.b` does not look like the end of a question.
    .replace(/`[^`\n]*`/g, m => m.replace(/[?.!]/g, c => ({ '?': '\u0001', '.': '\u0002', '!': '\u0003' }[c])))
    .replace(/\]\([^)\s]*\)/g, ']')           // link targets: a "?" in a web address is not a question
    .replace(/https?:\/\/\S+/g, 'link')
    .split('\n').map(l => l.trim()).filter(l => l && !/^(?:\||-{3,}|\*{3,}|_{3,})/.test(l));
  if (!lines.length) return null;
  const show = (s, max = 400) => clip(oneLine(s.replace(OPTION, '').replace(/^#+\s*/, '').replace(/[*`~]{1,3}|(?<!\w)_|_(?!\w)|[[\]]/g, '')
    .replace(/\u0001/g, '?').replace(/\u0002/g, '.').replace(/\u0003/g, '!')), max);
  const end = lines.length - 1;

  // "Shall I send it?" and then "Options: Yes | No"
  const given = OPTIONS_LINE.exec(lines[end]);
  if (given) return { text: show(lines[Math.max(0, end - 1)]), options: given[1].split('|').map(o => show(o.trim(), 90)).filter(Boolean).slice(0, 6) };

  // "Which one do you want?" and then a list of choices
  let i = end;
  while (i > 0 && end - i < 14 && OPTION.test(lines[i])) i--;
  if (i < end && (isQuestion(lines[i]) || ASKS.test(lines[i]))) {
    return { text: show(lines[i]), options: lines.slice(i + 1).map(o => show(o, 90)).slice(0, 6) };
  }

  // A question at the end, or close to it: "Shall I go on? I would start with the tests."
  let after = 0;
  for (let n = end; n >= 0 && n > end - 4; n--) {
    const parts = lines[n].match(SENTENCE) || [];
    for (let k = parts.length - 1; k >= 0; k--) {
      if (after > 160) return null;
      const s = parts[k];
      if (isQuestion(s) && (!after || (TO_YOU.test(s) && !/^\W*why\b/i.test(s)))) return { text: show(s.length < 25 ? lines[n] : s), options: [] };
      after += s.trim().length;
    }
    if (n === end && ASKS.test(lines[end].replace(NOT_YOU, ''))) return { text: show(lines[end]), options: [] };
  }
  return null;
}

/** 'Should I go on?' can be answered with Yes or No. 'Red or blue?', 'Which one?' and 'Can you send me the file?' cannot. */
function isYesNo(question) {
  const last = question.split(/[.!:]\s+/).pop();
  return /[?？؟]\W*$/.test(last) && YES_NO.test(last) && !/\b(?:or|who|what|when|where|which|why|how)\b/i.test(last);
}

/** A tool call in plain words. `code` means `what` is a command and should be shown as one; `about` is Claude's own short description of it. */
function toolText(name, input = {}) {
  const s = v => (typeof v === 'string' ? v : '');
  const file = s(input.file_path || input.notebook_path || input.path).split(/[\\/]/).pop();
  switch (name) {
    case 'Bash': case 'PowerShell': return { doing: 'Running', want: 'Run', what: s(input.command).trim(), code: true, about: s(input.description).trim() };
    case 'Edit': case 'MultiEdit': case 'NotebookEdit': return { doing: 'Editing', want: 'Edit', what: file };
    case 'Write': return { doing: 'Writing', want: 'Write', what: file };
    case 'Read': return { doing: 'Reading', want: 'Read', what: file };
    case 'Grep': case 'Glob': return { doing: 'Searching for', want: 'Search for', what: s(input.pattern) };
    case 'WebFetch': return { doing: 'Opening', want: 'Open', what: s(input.url) };
    case 'WebSearch': return { doing: 'Searching the web for', want: 'Search the web for', what: s(input.query) };
    case 'Agent': case 'Task': return { doing: 'Helper at work:', want: 'Start a helper:', what: s(input.description) || 'a task' };
    case 'Skill': return { doing: 'Using skill', want: 'Use skill', what: s(input.skill) };
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
  if (mcp) return { doing: 'Using', want: 'Use', what: `${mcp[2]} (${mcp[1].replace(/^claude_ai_/, '').replace(/_/g, ' ')})` };
  return { doing: 'Using', want: 'Use', what: name };
}

/**
 * "git worktree add <folder>" in a command tells which repo that folder belongs to. Git itself forgets this when
 * the worktree is removed. Returns [{ folder, from }], where from is the folder that git ran in.
 */
function worktreesAdded(cwd, command) {
  const out = [];
  if (typeof command !== 'string' || !command.includes('worktree add')) return out;
  const word = '"[^"]*"|\'[^\']*\'|[^\\s;&|]+';
  for (const m of command.matchAll(new RegExp(`\\bgit((?:\\s+-[cC]\\s+(?:${word}))*)\\s+worktree add\\b([^;&|\\n]*)`, 'g'))) {
    const before = command.slice(0, m.index);
    const place = (w, base) => {
      const v = w.replace(/["']/g, '').replace(/\$\{?(\w+)\}?/g, (all, name) => {
        const set = [...before.matchAll(new RegExp(`(?:^|[\\s;&|])\\$?${name}\\s*=\\s*(${word})`, 'g'))].pop();
        return set ? set[1].replace(/["']/g, '') : name === 'HOME' ? '~' : all;
      });
      return !v || /[$`*?<>]/.test(v) ? null : path.resolve(base, typed(v));
    };
    const at = new RegExp(`-C\\s+(${word})`).exec(m[1]) || [...before.matchAll(new RegExp(`\\bcd\\s+(${word})`, 'g'))].pop();
    const from = (at && place(at[1], cwd)) || cwd;
    const args = m[2].match(new RegExp(word, 'g')) || [];
    let i = 0;
    while (i < args.length && /^-|^\d?>/.test(args[i])) i += /^(?:-b|-B|--reason)$/.test(args[i]) ? 2 : 1;
    const folder = args[i] && place(args[i], from);
    if (folder && from) out.push({ folder, from });
  }
  return out;
}

/** Tools that start a helper agent. */
const STARTS_HELPER = new Set(['Agent', 'Task', 'Workflow']);

function questionText(input) {
  const q = Array.isArray(input.questions) ? input.questions.filter(x => x && x.question) : [];
  if (!q.length) return { text: 'Claude asked you a question', options: [] };
  const more = q.length > 1 ? ` (and ${q.length - 1} more)` : '';
  return { text: q[0].question + more, options: (q[0].options || []).map(o => o && o.label).filter(Boolean).slice(0, 6) };
}

function planText(input) {
  const lines = (typeof input.plan === 'string' ? input.plan : '').split('\n').map(l => l.replace(/^#+\s*/, '').trim()).filter(Boolean);
  if (!lines.length) return 'Claude has a plan ready for you to approve';
  return clip(`${lines[0]}${lines[1] ? `${/[.:!?…]$/.test(lines[0]) ? ' ' : ': '}${lines[1]}` : ''}`.replace(/[*`]/g, ''), 300);
}

/**
 * The heart of the dashboard: which of the four boxes does a session belong in?
 *
 * s.status     what Claude Code says: busy, waiting, idle or shell. Undefined if it has no status file.
 * s.waitingFor "permission prompt", "input needed", "sandbox request", "worker request" or "dialog open"
 * s.statusAt   when that status last changed
 * s.helpersAt  when a helper agent last wrote something
 * s.log        a SessionLog, or null if there is no log yet
 * s.helperTool the tool call that a helper agent is waiting for, if any
 *
 * Returns { state, why, text, code, options, since }. State is needs, working, stuck, finished or quiet.
 * "quiet" is an open session with nothing new today; it is in none of the four counts.
 */
function decide(s, now = Date.now()) {
  const log = s.log || {};
  const tools = [...(log.pending ? log.pending.values() : [])];
  const lastEntry = log.lastTs || 0;
  const activity = Math.max(lastEntry, log.activity || 0, s.helpersAt || 0, s.statusAt || 0);
  const quiet = now - activity;
  const status = s.status || (log.turnOpen ? 'busy' : 'idle');
  const running = status === 'busy' || status === 'waiting';
  const ask = running && tools.find(t => t.name === 'AskUserQuestion');
  const plan = running && tools.find(t => t.name === 'ExitPlanMode');
  const out = (state, why, text, since, more) => ({ state, why, text: text || '', since: since || activity || now, code: false, options: [], ...more });

  if (ask) return out('needs', 'question', questionText(ask.input).text, s.statusAt || ask.ts, { options: questionText(ask.input).options });
  if (plan) return out('needs', 'plan', planText(plan.input), s.statusAt || plan.ts);

  if (status === 'waiting') {
    const kind = String(s.waitingFor || '');
    const tool = tools.find(t => !STARTS_HELPER.has(t.name)) || s.helperTool || tools[0];
    if (/permission|sandbox|worker/i.test(kind) || (!kind && tool)) {
      const t = tool && toolText(tool.name, tool.input);
      return t
        ? out('needs', 'permission', t.what || t.want, s.statusAt, { code: !!t.code, verb: t.want })
        : out('needs', 'permission', 'Claude wants your permission to go on', s.statusAt);
    }
    if (/input/i.test(kind)) return out('needs', 'question', 'Claude needs an answer from you', s.statusAt);
    return out('needs', 'dialog', 'A window is open in Claude and needs you', s.statusAt);
  }

  const t = tools.length ? toolText(tools[tools.length - 1].name, tools[tools.length - 1].input) : null;
  const doing = !t ? 'Thinking' : t.about || `${t.doing} ${t.code ? t.what.replace(/^(?:cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*(?:&&|;)\s*)+/, '') : t.what}`;
  if (status === 'busy') {
    return quiet >= STUCK_AFTER ? out('stuck', 'quiet', doing, activity) : out('working', 'busy', doing, s.statusAt || (log.prompt && log.prompt.ts) || lastEntry);
  }

  // From here on Claude is not running a turn.
  const ended = lastEntry || s.statusAt || 0;
  const said = log.finalText || (!tools.length && log.reply && log.reply.id === log.lastId ? log.reply.text : '');
  if (log.error) return out('needs', 'error', clip(oneLine(log.error), 300), ended);
  const question = log.stopped ? null : findQuestion(said);
  if (question) return out('needs', 'asks', question.text, ended, { options: question.options });
  if (status === 'shell' && quiet < STUCK_AFTER) return out('working', 'background', 'Waiting for its own background command', s.statusAt);
  const note = log.stopped ? 'You stopped it' : status === 'shell' ? 'A background command is still running' : '';
  return ended >= startOfDay(now) && (said || log.stopped || log.prompt)
    ? out('finished', log.stopped ? 'stopped' : 'done', note, ended)
    : out('quiet', 'old', note, ended);
}

// ---------------------------------------------------------------- the end of a session's log

/** Follows one session's log. Reads only the end of it at first, then only what is new. */
class SessionLog {
  constructor(file, repos, { helper = false } = {}) {
    this.file = file;
    this.repos = repos;
    this.helper = helper;      // the log of a helper agent, where every line is marked as "side"
    this.reset();
  }

  reset() {
    this.offset = -1;
    this.prompt = null;        // { text, ts } what you asked last
    this.reply = null;         // { id, text, ts } what Claude last said
    this.finalText = '';       // the reply that ended the turn, '' while a turn is running
    this.pending = new Map();  // tool calls that have no result yet
    this.lastTs = 0;           // newest entry by you or Claude
    this.activity = 0;         // newest entry of any kind
    this.turnOpen = false;
    this.error = null;
    this.stopped = false;
    this.lastId = '';
    this.cwd = '';
    this.via = '';
    this.model = '';
    this.title = '';
    this.titleRank = 0;
    this.pr = null;            // { url, n }: the pull request that this session opened last
    this.repo = null;
  }

  /** Brings this up to date with the file. Returns false if the file is gone. */
  update() {
    let size;
    try { size = fs.statSync(this.file).size; } catch { return false; }
    if (this.offset === size) return true;
    try {
      if (this.offset >= 0 && size > this.offset) {
        this.offset = readLines(this.file, this.offset, (b) => this.line(b));
        return true;
      }
      // First look, or the file was replaced: read back from the end until the last reply and the repo are known.
      for (let window = 256 << 10; ; window *= 4) {
        this.reset();
        const from = Math.max(0, size - window);
        let first = from > 0;
        this.offset = readLines(this.file, from, b => { if (first) { first = false; return; } this.line(b); });
        const placed = !this.repo || this.repo.isRepo || !this.repo.holds;
        if (!from || (this.reply && this.title && placed) || window >= 16 << 20) return true;
      }
    } catch { return false; }
  }

  /** Your last request can be far back in the log, so it is only looked up when you open a session. */
  findPrompt() {
    if (this.prompt) return this.prompt;
    try {
      const { size } = fs.statSync(this.file);
      for (let window = 1 << 20; !this.prompt; window *= 4) {
        const from = Math.max(0, size - window);
        let first = from > 0;
        readLines(this.file, from, b => {
          if (first) { first = false; return; }
          if (!b.includes('"type":"user"') || b.includes('"tool_use_id"')) return;
          const e = parseEntry(b);
          if (e && e.type === 'user' && e.human !== null && !e.side) this.prompt = { text: e.human, ts: e.ts };
        });
        if (!from || window >= 256 << 20) break;
      }
    } catch { /* the log is gone */ }
    return this.prompt;
  }

  line(buf) {
    const e = parseEntry(buf);
    if (!e) {
      // Not something either side said, but a time on it still shows that the session is alive.
      if (buf.length < 20000 && !buf.includes('"type":"queue-operation"')) {
        const m = /"timestamp":"([^"]{20,30})"/.exec(buf.toString('latin1'));
        if (m) this.activity = Math.max(this.activity, Date.parse(m[1]) || 0);
      }
      return;
    }
    if (e.type === 'pr') { this.pr = { url: e.url, n: e.n }; return; }
    if (e.type === 'title') {
      if (e.rank >= this.titleRank) { this.title = oneLine(e.title); this.titleRank = e.rank; }
      return;
    }
    if (e.side && !this.helper) { this.activity = Math.max(this.activity, e.ts); return; }
    if (e.cwd) this.cwd = e.cwd;
    if (e.via) this.via = e.via;
    if (this.repos && e.cwd) this.repo = this.repos.forEntry(e, this.repo);
    if (e.type === 'assistant') this.assistant(e); else this.user(e);
  }

  assistant(e) {
    this.lastTs = Math.max(this.lastTs, e.ts);
    if (e.error) {
      this.error = e.error; this.turnOpen = false; this.stopped = false;
      return;
    }
    this.error = null;
    this.stopped = false;
    if (e.model) this.model = e.model;
    if (e.text) {
      this.reply = this.reply && this.reply.id === e.id
        ? { id: e.id, ts: e.ts, text: this.reply.text.includes(e.text) ? this.reply.text : `${this.reply.text}\n\n${e.text}` }
        : { id: e.id, ts: e.ts, text: e.text };
    }
    for (const t of e.tools) this.pending.set(t.id, { ...t, ts: e.ts });
    this.lastId = e.id;
    this.turnOpen = !e.stop || e.stop === 'tool_use' || e.stop === 'pause_turn';
    this.finalText = !this.turnOpen && this.reply && this.reply.id === e.id ? this.reply.text : '';
  }

  user(e) {
    for (const id of e.results) this.pending.delete(id);
    if (e.stopped) {
      this.stopped = true; this.turnOpen = false; this.pending.clear();
      this.lastTs = Math.max(this.lastTs, e.ts);
      return;
    }
    if (e.human !== null) this.prompt = { text: e.human, ts: e.ts };
    if (e.trigger) {
      this.error = null; this.stopped = false; this.finalText = ''; this.pending.clear();
    }
    if (e.trigger || e.results.length) {
      this.turnOpen = true;
      this.lastTs = Math.max(this.lastTs, e.ts);
    }
  }
}

// ---------------------------------------------------------------- repos

/** Whole paths in a command. Windows: D:/shop. Elsewhere: /home/me/shop, but not the end of a web address. */
const PATHS = WIN ? /(?<![a-zA-Z])[a-zA-Z]:\/(?!\/)[^"'`<>|*?\n]+/g : /(?<![^\s"'`=(:,])\/(?!\/)[^"'`<>|*?\n]+/g;
/** What is really there at the top of the disk, because "/api/users" in a command is not a folder. */
const TOP = WIN ? null : new Set(list('/'));

/** Where a ".git" file points to, or '' if there is no such file. */
function pointsTo(file, from) {
  const m = /gitdir:\s*(.+)/.exec(readSmall(file));
  return m ? path.resolve(from, m[1].trim()) : '';
}

/** A worktree is called like its folder. Some tools name that folder after the repo and only the one above it differs, so then both. */
function treeName(dir, root) {
  const name = path.basename(dir);
  return name.toLowerCase() === path.basename(root).replace(/\.git$/, '').toLowerCase() ? `${path.basename(path.dirname(dir))}/${name}` : name;
}

/** Turns a folder into the repo it belongs to. Git worktrees belong to their main repo. */
class Repos {
  /** Both lists are [worktree folder, main repo]: `saved` is what git said about them, `told` what "git worktree add" commands in the logs said. */
  constructor(saved = [], told = []) {
    this.cache = new Map();
    this.kids = new Map();
    this.heads = new Map();
    this.raw = new Map();
    this.learned = new Set();
    this.saved = new Map(saved);   // so that deleted worktrees still count for their main repo
    this.told = new Map(told);     // and also the ones that git itself has forgotten
  }

  /** `tree` is the worktree of the repo that this is: { key, name, root }, or null for its main folder. */
  make(root, checkout, gitDir) {
    const key = pathKey(root), own = pathKey(checkout);
    return { key, name: path.basename(root).replace(/\.git$/, '') || root, root, isRepo: true, gitDir, tree: own === key ? null : { key: own, name: treeName(checkout, root), root: checkout } };
  }

  /** The main repo of a worktree that is gone, or undefined. */
  mainOf(key) { return this.saved.get(key) || this.told.get(key); }

  /** News from "git worktree add" commands: [worktree folder, main repo] pairs. */
  hear(pairs) {
    let news = false;
    for (const [k, root] of pairs) if (this.told.get(k) !== root) { this.told.set(k, root); news = true; }
    if (news) { this.cache.clear(); this.raw.clear(); }
  }

  readGit(dir) {
    const g = path.join(dir, '.git');
    let st;
    try { st = fs.statSync(g); } catch { return null; }
    if (st.isDirectory()) { this.learn(dir, g); return this.make(dir, dir, g); }
    const gitDir = pointsTo(g, dir);
    if (!gitDir) return null;
    const w = /^(.*)\/worktrees\/[^/]+$/.exec(gitDir.replace(/\\/g, '/'));
    if (!w) { this.learn(dir, gitDir); return this.make(dir, dir, gitDir); }           // a submodule is its own repo
    let root = path.resolve(w[1]);
    const up = path.dirname(root), hidden = pointsTo(path.join(up, '.git'), up);
    // Some people hide a bare repo next to its worktrees: "shop/.bare", and a file "shop/.git" that points to it. Then the repo is "shop" too.
    if (path.basename(root) === '.git' || (hidden && pathKey(hidden) === pathKey(root))) root = up;
    else {                                               // the git folder of a submodule is inside the repo above it, and says where the submodule is
      const home = /^\s*worktree\s*=\s*"?(.+?)"?\s*$/m.exec(readSmall(path.join(root, 'config')));
      if (home) root = path.resolve(root, home[1]);
    }
    this.saved.set(pathKey(dir), root);
    return this.make(root, dir, gitDir);
  }

  /** A main repo lists its worktrees, even ones whose folder was deleted. */
  learn(root, gitDir) {
    const key = pathKey(root);
    if (this.learned.has(key)) return;
    this.learned.add(key);
    for (const n of list(path.join(gitDir, 'worktrees'))) {
      const p = readSmall(path.join(gitDir, 'worktrees', n, 'gitdir')).trim();
      if (p) this.saved.set(pathKey(path.dirname(path.resolve(gitDir, 'worktrees', n, p))), root);
    }
  }

  /** The repo at or above this folder, or null. */
  find(dir) {
    const key = pathKey(dir);
    const hit = this.cache.get(key);
    const now = Date.now();
    if (hit && hit.until > now) return hit.value;
    let value = this.readGit(dir);
    if (!value) {
      const up = path.dirname(dir);
      value = up === dir ? null : this.find(up);           // first, because a repo above it also tells about its worktrees
      const main = this.mainOf(key) || (value && /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+$/.test(dir) ? value.root : '');      // Claude Code makes its worktrees there
      if (main && !isDir(dir)) value = this.make(main, dir, null);
    }
    if (this.cache.size > 20_000) this.cache.clear();
    this.cache.set(key, { value, until: now + (value ? 10 : 2) * MIN });
    return value;
  }

  /** Folders directly inside `dir` that are repos. `sub`: the repo `dir` calls it a submodule. */
  childRepos(dir) {
    const key = pathKey(dir);
    const hit = this.kids.get(key);
    const now = Date.now();
    if (hit && hit.until > now) return hit.value;
    let value = [];
    try {
      value = fs.readdirSync(dir, { withFileTypes: true })
        .filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules').slice(0, 400)
        .filter(e => fs.existsSync(path.join(dir, e.name, '.git')))
        .map(e => ({ name: e.name.toLowerCase(), dir: path.join(dir, e.name) }));
    } catch { /* not readable or gone */ }
    for (const k of value) if (isDir(path.join(k.dir, '.git'))) this.learn(k.dir, path.join(k.dir, '.git'));
    const subs = value.length ? readSmall(path.join(dir, '.gitmodules')).toLowerCase().matchAll(/^\s*path\s*=\s*"?(.+?)"?\s*$/gm) : [];
    for (const [, name] of subs) for (const k of value) if (k.name === name) k.sub = true;
    this.kids.set(key, { value, until: now + 5 * MIN });
    return value;
  }

  /** The repos that lie directly in this folder. A worktree is not one, and neither is a submodule of the repo that this folder is or is in. */
  reposIn(dir) {
    const own = this.find(dir), git = own && own.gitDir ? `${pathKey(own.gitDir)}/` : '';
    return this.childRepos(dir).filter(k => !k.sub).map(k => this.find(k.dir))
      .filter(r => r && !r.tree && r.key !== (own && own.key) && !(git && pathKey(r.gitDir).startsWith(git)));
  }

  /**
   * A folder that is in no repo. Grouped by its place in the nearest folder that holds repos,
   * so that "runs/2026-12-24" and "runs/2026-12-25" do not add a line to the report every day.
   */
  folder(dir) {
    let pick = path.resolve(dir);
    if (TEMP.some(d => `${pathKey(pick)}/`.startsWith(`${pathKey(d)}/`))) {
      return { key: pathKey(TEMP[0]), name: 'Temporary files', root: TEMP[0], isRepo: false, holds: true, temp: true, gitDir: null, tree: null };
    }
    if (!this.childRepos(pick).length) {
      for (let below = pick, up = path.dirname(pick); up !== path.dirname(up); below = up, up = path.dirname(up)) {     // not a whole drive
        if (this.childRepos(up).length) { pick = below; break; }
      }
    }
    const holds = this.childRepos(pick).length > 0;
    return { key: pathKey(pick), name: path.basename(pick) || pick, root: pick, isRepo: false, holds, gitDir: null, tree: null };
  }

  /** A worktree that is gone, but that its main repo or a log still knows. */
  deletedWorktree(dir) {
    for (let d = dir; ; d = path.dirname(d)) {
      if (!isDir(d)) {
        this.childRepos(path.dirname(d));                 // makes sure the repos next to it have been asked
        const root = this.mainOf(pathKey(d));
        if (root) return this.make(root, d, null);
      }
      if (path.dirname(d) === d) return null;
    }
  }

  resolve(dir) {
    const hit = this.raw.get(dir);
    const now = Date.now();
    if (hit && hit.until > now) return hit.value;
    const full = path.resolve(dir);
    const value = this.find(full) || this.deletedWorktree(full) || this.folder(full);
    if (this.raw.size > 5000) this.raw.clear();
    this.raw.set(dir, { value, until: now + 2 * MIN });
    return value;
  }

  /**
   * The repo a log entry is about. If the session was started in a parent folder that holds several repos,
   * the folder says nothing, so look at the paths Claude used, and otherwise stay with the last repo it touched.
   */
  forEntry(e, last) {
    const here = this.resolve(e.cwd);
    if (here.isRepo || !here.holds) return here;
    for (const t of e.tools || []) {
      const r = this.fromInput(e.cwd, t.input);
      if (r) return r;
    }
    return last && last.isRepo ? last : here;
  }

  fromInput(cwd, input) {
    let text = '';
    const collect = v => {
      if (text.length > 20000) return;
      if (typeof v === 'string') text += `\n${v.slice(0, 4000)}`;
      else if (v && typeof v === 'object') for (const x of Object.values(v)) collect(x);
    };
    collect(input);
    if (WIN) text = text.replace(/\\/g, '/').replace(/(^|[\s"'=(])\/([a-zA-Z])\//g, '$1$2:/');
    else text = text.replace(/(?<![^\s"'`=(:,])(?:~|\$HOME|\$\{HOME\})(?=\/)/g, () => os.homedir());
    for (const m of text.matchAll(PATHS)) {
      const p = m[0].replace(/[/\s]+$/, '');
      if (TOP && !TOP.has(p.split('/')[1])) continue;
      const cut = p.search(WIN ? /[\s;&)]+(?=[^/]*$)/ : /[\s;&):,]/);          // "D:/repo && npm test": the folder ends at the space
      for (const c of cut > 3 ? [p.slice(0, cut), p] : [p]) {
        const r = this.find(path.resolve(c));
        if (r) return r;
      }
    }
    const low = text.toLowerCase();
    for (const kid of this.childRepos(cwd)) {
      const i = low.indexOf(kid.name);
      if (i === -1) continue;
      const before = low[i - 1] || ' ', after = low[i + kid.name.length] || ' ';
      if (/[\s"'`=(/]/.test(before) && /[\s"'`/;&|)]/.test(after)) return this.find(kid.dir);
    }
    return null;
  }

  /** The branch checked out there now. The logs only say "HEAD", so ask git's own files. */
  branch(repo) {
    if (!repo || !repo.gitDir) return '';
    const hit = this.heads.get(repo.gitDir);
    const now = Date.now();
    if (hit && hit.until > now) return hit.value;
    const head = readSmall(path.join(repo.gitDir, 'HEAD')).trim();
    const m = /^ref: refs\/heads\/(.+)$/.exec(head);
    const value = m ? m[1] : /^[0-9a-f]{40}/.test(head) ? `no branch (${head.slice(0, 7)})` : '';
    this.heads.set(repo.gitDir, { value, until: now + 5000 });
    return value;
  }
}

// ---------------------------------------------------------------- is the process still there?

/** When a process began, as Linux counts it. Claude Code writes the same number into its status file. */
const beganAt = (proc, pid) => readSmall(`${proc}/${pid}/stat`).split(') ').pop().split(' ')[19] || '';
/** Processes with the same "pid:[...]" share their numbers. A sandbox has its own. */
let SHARED = '';
try { SHARED = fs.readlinkSync('/proc/self/ns/pid'); } catch { /* only Linux has this */ }

/** The system can give a closed session's process number to another program, so compare start times too. */
class Processes {
  constructor({ run = execFile, proc = LINUX ? '/proc' : '' } = {}) {
    this.run = run;
    this.proc = proc;
    this.known = new Map();     // "pid:start" -> true, false or 'asking'; for a sandbox { pid, at }
  }

  /** The start is a Windows file time, or what beganAt gives. domain is "linux:...:pid:[...]". */
  alive(pid, startedFileTime, domain) {
    if (this.proc && /^\d+$/.test(startedFileTime)) return beganAt(this.proc, pid) === startedFileTime || this.inSandbox(pid, startedFileTime, domain);
    try { process.kill(pid, 0); } catch (e) { if (e.code !== 'EPERM') return false; }
    if (!WIN || !startedFileTime) return true;
    const k = `${pid}:${startedFileTime}`;
    if (!this.known.has(k)) this.known.set(k, 'new');
    return this.known.get(k) !== false;
  }

  /**
   * VS Code from Flatpak, for example, runs in a sandbox that counts its processes from 1, and that number is in the status file.
   * "NSpid" tells both: process 48213 here is 161 in there.
   */
  inSandbox(pid, started, domain) {
    const there = /pid:\[\d+\]/.exec(domain || '');
    if (!there || there[0] === SHARED) return false;
    const k = `${pid}:${started}`, hit = this.known.get(k) || { pid: '', at: 0 };
    if (hit.pid && beganAt(this.proc, hit.pid) === started) return true;
    if (Date.now() - hit.at < 10_000) return false;
    const inner = new RegExp(`^NSpid:.*\\s${pid}$`, 'm');
    const real = list(this.proc).find(n => /^\d+$/.test(n) && beganAt(this.proc, n) === started && inner.test(readSmall(`${this.proc}/${n}/status`)));
    this.known.set(k, { pid: real || '', at: Date.now() });
    return !!real;
  }

  /** Windows only: checks all new sessions with one quick PowerShell call. Until it answers they count as open. */
  verify() {
    const fresh = [...this.known].filter(([, v]) => v === 'new').map(([k]) => k);
    if (!fresh.length) return;
    for (const k of fresh) this.known.set(k, 'asking');
    const ids = fresh.map(k => Number(k.split(':')[0])).filter(Number.isInteger).join(',');
    const cmd = `Get-Process -Id ${ids} -ErrorAction SilentlyContinue | ForEach-Object { '{0} {1}' -f $_.Id, $(try { $_.StartTime.ToFileTimeUtc() } catch { 0 }) }`;
    this.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { windowsHide: true, timeout: 20000 }, (err, out) => {
      const real = new Map(String(out || '').split(/\r?\n/).map(l => l.trim().split(' ')).filter(a => a.length === 2));
      for (const k of fresh) {
        const [pid, start] = k.split(':');
        const got = Number(real.get(pid) || 0);
        // Numbers this big lose the last digits, which is fine: a second is ten million of these units.
        this.known.set(k, err || !got ? true : Math.abs(got - Number(start)) < 2e7);
      }
    });
  }
}

// ---------------------------------------------------------------- all open sessions

const WHERE = { cli: 'Terminal', 'claude-vscode': 'VS Code', 'claude-desktop': 'Desktop app' };
const whereName = via => WHERE[via] || (/^sdk/.test(via) ? 'Automatic' : via ? 'Other' : 'Unknown');
/** Runs started by a script (claude -p or the SDK), not a session you opened. */
const isAuto = via => /^sdk/.test(via || '');

class Live {
  /** mainRepo(id) gives the folder of the repo that a session worked on most, or null. */
  constructor({ folders, repos = new Repos(), processes = new Processes(), mainRepo = () => null }) {
    this.folders = folders;
    this.repos = repos;
    this.processes = processes;
    this.mainRepo = mainRepo;
    this.logs = new Map();       // session id -> SessionLog
    this.lastGood = new Map();   // status file -> last readable content
    this.missing = new Map();    // session id -> when we last looked for its log in vain
    this.helpers = new Map();
    this.asked = new Map();
    this.hidden = () => false;   // hidden(pid): a Claude that Claude Watch started itself to read Jira or to answer a question. It is not on the dashboard.
  }

  /** Status files of one folder, or null if this Claude version has none. */
  readStatus(folder) {
    const dir = path.join(folder, 'sessions');
    let names;
    try { names = fs.readdirSync(dir); } catch { return null; }
    const out = [];
    for (const n of names) {
      if (!/^\d+\.json$/.test(n)) continue;              // the .key files next to them are secrets: never open those
      const file = path.join(dir, n);
      let j = json(Buffer.from(readSmall(file)));
      if (j && j.sessionId) this.lastGood.set(file, j);
      else j = this.lastGood.get(file);                  // caught in the middle of being written
      if (j) out.push({ ...j, pid: Number(n.slice(0, -5)) });
    }
    return out;
  }

  findLog(folder, id, cwd) {
    const known = this.logs.get(id);
    if (known) return known;
    if (Date.now() - (this.missing.get(id) || 0) < 5000) return null;
    const root = path.join(folder, 'projects');
    for (const d of [slug(cwd), ...list(root)]) {
      const file = path.join(root, d, `${id}.jsonl`);
      if (d && fs.existsSync(file)) {
        const log = new SessionLog(file, this.repos);
        this.logs.set(id, log);
        this.missing.delete(id);
        return log;
      }
    }
    this.missing.set(id, Date.now());
    return null;
  }

  /** When helper agents of this session last wrote something, and how many are busy. */
  helperActivity(log, now) {
    const hit = this.helpers.get(log.file);
    if (hit && hit.until > now) return hit;
    const r = { at: 0, busy: 0, files: [], until: now + 5000 };
    const walk = (dir, depth) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (depth < 3) walk(p, depth + 1); } else if (e.name.endsWith('.jsonl')) {
          try {
            const t = fs.statSync(p).mtimeMs;
            if (t > r.at) r.at = t;
            if (now - t < 24 * 60 * MIN) r.files.push({ file: p, t });
            if (now - t < 90_000) r.busy++;
          } catch { /* just removed */ }
        }
      }
    };
    walk(path.join(log.file.slice(0, -6), 'subagents'), 0);
    this.helpers.set(log.file, r);
    return r;
  }

  /** The tool call a helper agent is waiting for. Helpers stop writing when they wait, so match the time. */
  helperTool(rec, log, helpers) {
    if ([...log.pending.values()].some(t => !STARTS_HELPER.has(t.name))) return null;
    const hit = this.asked.get(rec.sessionId);
    if (hit && hit.at === rec.statusUpdatedAt) return hit.tool;
    let best = null, off = Infinity;
    for (const { file } of helpers.files.sort((a, b) => b.t - a.t).slice(0, 30)) {
      const h = new SessionLog(file, null, { helper: true });
      const tool = h.update() && [...h.pending.values()].pop();
      const d = Math.abs((h.lastTs || 0) - (rec.statusUpdatedAt || 0));
      if (tool && d < off) { best = tool; off = d; }
    }
    this.asked.set(rec.sessionId, { at: rec.statusUpdatedAt, tool: best });
    return best;
  }

  describe(rec, log, now) {
    if (log) log.update();
    const via = rec.entrypoint || (log && log.via) || '';
    const running = rec.status === 'busy' || rec.status === 'waiting' || (!rec.status && log && log.turnOpen);
    const helpers = running && log ? this.helperActivity(log, now) : { at: 0, busy: 0 };
    const helperTool = rec.status === 'waiting' && log ? this.helperTool(rec, log, helpers) : null;
    const d = decide({ status: rec.status, waitingFor: rec.waitingFor, statusAt: rec.statusUpdatedAt, helpersAt: helpers.at, helperTool, log }, now);
    if (d.state === 'working' && helpers.busy > 1) d.text = `${helpers.busy} helpers at work`;
    const cwd = (log && log.cwd) || rec.cwd || '';
    let repo = (log && log.repo) || (cwd ? this.repos.resolve(cwd) : null);
    if (repo && !repo.isRepo && repo.holds) {
      const root = this.mainRepo(rec.sessionId);       // a folder full of repos says little, so use what it worked on before
      repo = (root && this.repos.find(root)) || repo;
    }
    const title = (log && log.titleRank >= 2 && log.title) || rec.name || (log && log.title) || (log && log.prompt && clip(oneLine(log.prompt.text), 120)) || 'New session';
    return {
      id: rec.sessionId, open: true, auto: isAuto(via), via, where: whereName(via), title: clip(title, 160),
      ...d, folder: cwd, repo: repo && { key: repo.key, name: repo.name, root: repo.root, isRepo: repo.isRepo },
      tree: (repo && repo.tree) || null, branch: this.repos.branch(repo), model: (log && log.model) || '', startedAt: rec.startedAt || 0, lastAt: (log && log.lastTs) || 0,
      pr: (log && log.pr) || null, file: log ? log.file : '', cwd: rec.cwd || '',                       // the status file says where the session was started
    };
  }

  /** Every session that is open right now. */
  poll(now = Date.now()) {
    const byId = new Map();
    for (const folder of this.folders) {
      const status = this.readStatus(folder);
      if (!status) { for (const s of this.fromLogsOnly(folder, now)) byId.set(s.id, s); continue; }
      for (const rec of status) {
        if (this.hidden(rec.pid) || !this.processes.alive(rec.pid, rec.procStart, rec.pidDomain)) continue;
        const s = this.describe(rec, this.findLog(folder, rec.sessionId, rec.cwd), now);
        const other = byId.get(s.id);                    // the same session open in two windows: keep the newer news
        if (!other || other.since < s.since) byId.set(s.id, s);
      }
    }
    this.processes.verify();
    for (const id of this.logs.keys()) if (!byId.has(id)) this.logs.delete(id);
    return [...byId.values()];
  }

  /** For Claude versions without status files: work it out from logs that changed in the last hour. */
  fromLogsOnly(folder, now) {
    const out = [];
    const root = path.join(folder, 'projects');
    for (const d of list(root)) {
      for (const n of list(path.join(root, d))) {
        if (!n.endsWith('.jsonl')) continue;
        const file = path.join(root, d, n);
        try { if (now - fs.statSync(file).mtimeMs > 60 * MIN) continue; } catch { continue; }
        const id = n.slice(0, -6);
        const log = this.logs.get(id) || new SessionLog(file, this.repos);
        this.logs.set(id, log);
        out.push(this.describe({ sessionId: id }, log, now));
      }
    }
    return out;
  }
}

/** The texts shown when you click a session. */
function readDetail(file, repos, log) {
  const l = log || new SessionLog(file, repos);
  l.update();
  const prompt = l.findPrompt();
  return {
    request: prompt ? { text: clip(prompt.text, 12000), at: prompt.ts } : null,
    reply: l.reply ? { text: clip(l.reply.text, 24000), at: l.reply.ts } : null,
    error: l.error ? clip(l.error, 2000) : null,
  };
}

// ---------------------------------------------------------------- how much of each plan is used

/**
 * The usage numbers that Claude itself saved for the account of each Claude folder. They are in `.claude.json`:
 * inside the folder, or next to it for the main folder. Some older setups have `.config.json` in the folder.
 * If there are more, the newest counts. That file also holds private things, so only these few fields leave
 * this function. `seen` keeps what was read until the file changes.
 * `ask` tells how to ask Claude about this account: '' is its normal folder, a path is a profile, and null means
 * that it is not ours to ask, for example the folder of somebody else on this computer.
 */
function readUsage(folders, seen = new Map(), home = os.homedir()) {
  const out = [], main = pathKey(path.join(home, '.claude')), users = `${pathKey(usersDir(home))}/`, mine = `${pathKey(home)}/`;
  for (const folder of folders) {
    const places = [path.join(folder, '.claude.json'), path.join(folder, '.config.json')];
    if (path.basename(folder).toLowerCase() === '.claude') places.push(path.join(path.dirname(folder), '.claude.json'));
    let file = '', stat = null;
    for (const p of places) {
      try { const s = fs.statSync(p); if (s.isFile() && (!stat || s.mtimeMs > stat.mtimeMs)) { file = p; stat = s; } } catch { /* not there */ }
    }
    if (!stat) continue;
    const had = seen.get(folder), print = `${file} ${stat.mtimeMs} ${stat.size}`;
    if (had && had.print === print) { out.push(...had.list); continue; }
    let j;
    try { j = JSON.parse(readSmall(file)); } catch { if (had) out.push(...had.list); continue; }      // half written: keep what we had
    const key = pathKey(folder), inside = pathKey(path.dirname(file)) === key, normal = key === main && !(inside && path.basename(file) === '.claude.json');
    const ask = key.startsWith(users) && !key.startsWith(mine) ? null : normal ? '' : inside ? folder : null;
    const found = usageIn(j || {}).map(a => ({ ...a, folder, ask }));
    seen.set(folder, { print, list: found });
    out.push(...found);
  }
  return out;
}

const LIMITS = { session: 'Session (5hr)', weekly_all: 'Weekly (7 day)', five_hour: 'Session (5hr)', seven_day: 'Weekly (7 day)', seven_day_opus: 'Opus limit', seven_day_sonnet: 'Sonnet limit' };
/** The name of a limit. Some are only for one model, or for one place such as Cowork. New kinds get their own name in plain words. */
function limitName(l) {
  if (LIMITS[l.kind]) return LIMITS[l.kind];
  const { model, surface } = l.scope || {};
  const what = (model && model.display_name) || (surface && surface.display_name) || (typeof surface === 'string' && surface) || String(l.kind || 'other').replace(/_/g, ' ');
  return `${what[0].toUpperCase()}${what.slice(1)} limit`;
}

/** The limits of a plan, saved by Claude or just asked: [{ kind, name, percent, resets }]. */
function limitsIn(u) {
  const limits = [];
  if (!u) return limits;
  const add = (kind, name, percent, resets) => {
    if (typeof percent === 'number' && Number.isFinite(percent)) limits.push({ kind, name, percent: Math.max(0, Math.round(percent)), resets: Date.parse(resets) || 0 });
  };
  if (Array.isArray(u.limits) && u.limits.length) {
    for (const l of u.limits) if (l) add(l.kind, limitName(l), l.percent, l.resets_at);
  } else {
    for (const kind of ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet']) if (u[kind]) add(kind, limitName({ kind }), u[kind].utilization, u[kind].resets_at);
  }
  return limits;
}

/** The signed-in account, and the account the saved numbers belong to. Just after a switch these are two. */
function usageIn(j) {
  const who = j.oauthAccount || {}, saved = j.cachedUsageUtilization || {}, limits = limitsIn(saved.utilization);
  const out = [];
  if (who.accountUuid) out.push({ id: who.accountUuid, email: String(who.emailAddress || ''), signedIn: true, at: 0, limits: [] });
  if (saved.accountUuid && saved.fetchedAtMs && limits.length) {
    const own = out.find(a => a.id === saved.accountUuid);
    if (own) Object.assign(own, { at: saved.fetchedAtMs, limits });
    else out.push({ id: saved.accountUuid, email: '', signedIn: false, at: saved.fetchedAtMs, limits });
  }
  return out;
}

// ---------------------------------------------------------------- all logs, for the reports

/** Every log in the Claude folders, with the session and the Claude folder it belongs to. Helper logs belong to their parent session. */
function listLogs(folders) {
  const out = [];
  let folder;
  const add = (file, sid, sub) => {
    try { const s = fs.statSync(file); out.push({ file, sid, sub, folder, size: s.size, mtime: Math.round(s.mtimeMs) }); } catch { /* just removed */ }
  };
  const walkSub = (dir, sid, depth) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isDirectory()) { if (depth < 4) walkSub(path.join(dir, e.name), sid, depth + 1); } else if (e.name.endsWith('.jsonl')) add(path.join(dir, e.name), sid, true);
    }
  };
  for (folder of folders) {
    const root = path.join(folder, 'projects');
    for (const d of list(root)) {
      let entries;
      try { entries = fs.readdirSync(path.join(root, d), { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isDirectory()) walkSub(path.join(root, d, e.name, 'subagents'), e.name, 0);
        else if (e.name.endsWith('.jsonl')) add(path.join(root, d, e.name), e.name.slice(0, -6), false);
      }
    }
  }
  return out;
}

module.exports = {
  MIN, STUCK_AFTER, pathKey, startKey, startOfLog, startOfDay, clip, oneLine, findClaudeFolders, ownFolders, readLines, parseEntry, cleanPrompt, FROM_YOU, findQuestion, isYesNo, toolText, questionText, planText,
  worktreesAdded, decide, SessionLog, Repos, treeName, typed, Processes, Live, whereName, isAuto, readDetail, listLogs, readUsage, limitsIn,
};
