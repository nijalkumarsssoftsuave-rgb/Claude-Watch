'use strict';
// Claude Watch starts this small program in a new terminal window when you click "Start in a terminal window" for a Jira ticket: see work.js.
// It starts your own Claude Code right there, as a normal session that you see and steer, and it tells Claude Watch when that session ends.
// The ticket is in a file that Claude reads. Nothing of its text is ever part of a command line.

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { findPrograms, cleanEnv } = require('./ask-claude.js');

const ID = /^[a-z0-9]{8,40}$/;                   // the id of a job: work.js makes it, from these letters and digits only
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,30}-\d{1,9}$/;      // what a ticket key looks like, as in jira.js
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const STATES = ['running', 'ended', 'stopped', 'failed'];
const BEAT = 20_000;                             // while Claude runs, Claude Watch hears this often that the window is still there
const QUICK = 3000;                              // a Claude that ends with an error before this time did not really start
const PATIENCE = 5000;                           // so long Claude gets to end by itself, before it is ended the hard way
const ENTER = 'Press Enter to close this window.';

// ---------------------------------------------------------------- the files of a job

/** The files of one job in data/work: the job, what Claude gets about the ticket, what this program reports, and your wish to end it. */
function filesOf(dataDir, id) {
  const base = path.join(path.resolve(dataDir), 'work', id);
  return { job: `${base}.json`, ticket: `${base}.md`, state: `${base}.state.json`, stop: `${base}.stop` };
}

const pause = ms => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };
/** Writes a file so that a reader never sees half of it: first under another name, then renamed. Only you can read it. */
function save(file, text, tag = 'tmp') {
  const tmp = `${file}.${tag}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  for (let i = 0; ; i++) {
    try { return fs.renameSync(tmp, file); } catch (e) { if (i >= 5) throw e; pause(40); }      // on Windows a virus scanner can hold a file for a moment
  }
}

/** A job the way work.js wrote it, or null when the file is not there or does not look right. */
function readJob(file, id) {
  let j;
  if (typeof id !== 'string' || !ID.test(id)) return null;                    // not a name that work.js made: nothing is read
  try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  const ok = j && typeof j === 'object' && j.id === id && typeof j.key === 'string' && KEY.test(j.key) && typeof j.session === 'string' && UUID.test(j.session)
    && typeof j.folder === 'string' && path.isAbsolute(j.folder) && typeof j.dir === 'string' && Number.isFinite(j.at);
  return ok ? { id, key: j.key, title: typeof j.title === 'string' ? j.title : '', folder: j.folder, dir: j.dir, session: j.session, at: j.at } : null;
}

/**
 * What the program in the window reported last, { state, pid, code, note, at }, or null when it has not reported yet.
 * strict: a file that is there and cannot be read or understood at this moment is an error, and not "no report".
 */
function readState(file, strict = false) {
  let s = null;
  try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (!strict || (e && e.code === 'ENOENT')) return null; }
  if (!s || typeof s !== 'object' || !STATES.includes(s.state)) {
    if (strict) throw new Error('This file is no report.');
    return null;
  }
  return { state: s.state, pid: Number.isInteger(s.pid) && s.pid > 0 ? s.pid : 0, code: Number.isInteger(s.code) ? s.code : null,
    note: typeof s.note === 'string' ? s.note.replace(/\p{Cc}+/gu, ' ').trim().slice(0, 300) : '', at: Number.isFinite(s.at) ? s.at : 0 };
}

// ---------------------------------------------------------------- starting and ending Claude

/**
 * The environment of the session: yours, without what a surrounding Claude session left in it, and with the Claude folder you chose.
 * ask-claude.js turns three things off for its hidden runs. A session of your own gets them the way you have them.
 */
function sessionEnv(dir, from = process.env) {
  const env = cleanEnv(dir, from), own = name => (from[name] !== undefined ? name : Object.keys(from).find(k => k.toUpperCase() === name));
  for (const name of ['DISABLE_AUTOUPDATER', 'DISABLE_TELEMETRY', 'DISABLE_ERROR_REPORTING']) {
    delete env[name];
    if (own(name)) env[own(name)] = from[own(name)];
  }
  for (const k of Object.keys(env)) if (/^CW_(?:NODE|HELPER|JOB|DATA)$/i.test(k)) delete env[k];           // only for this program: see work.js
  return env;
}

/** Ends Claude with everything it started. Windows needs taskkill for that, by its full name: a folder of a repo could hold another one. */
function endClaude(child, { platform, env, start, patience }) {
  const hard = () => { try { child.kill(platform === 'win32' ? undefined : 'SIGKILL'); } catch { /* gone already */ } };
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;      // gone already: Windows may give its number to another program soon
  if (platform === 'win32') {
    const root = Object.keys(env).find(k => k.toLowerCase() === 'systemroot');
    try {
      start(path.join((root && env[root]) || 'C:\\Windows', 'System32', 'taskkill.exe'), ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true })
        .on('error', hard).on('exit', code => { if (code) hard(); });
    } catch { hard(); }
    return;
  }
  try { child.kill('SIGTERM'); } catch { /* gone already */ }
  setTimeout(() => { if (child.exitCode === null && child.signalCode === null) hard(); }, patience).unref();
}

/** Waits until you press Enter, or until nobody is there who could: the window was closed, or nothing is connected. */
function pressEnter(input = process.stdin) {
  return new Promise(resolve => {
    const done = () => { input.pause(); resolve(); };
    try { if (input.isTTY) input.setRawMode(false); } catch { /* it stays as Claude left it: then any key does it */ }
    input.once('data', done).once('end', done).once('close', done).once('error', done);
    input.resume();
  });
}

// ---------------------------------------------------------------- the job of one window

/**
 * Does everything for one window and gives the last state: { state, code, note }. dataDir is the data folder of Claude Watch.
 * The rest is for the tests: say(line) prints, enter() waits for the Enter key, programs() finds Claude Code, start is spawn,
 * signals tells when the window is closed, and the times are in milliseconds.
 */
async function run({ id, dataDir, programs = findPrograms, start = spawn, say = line => process.stdout.write(`${line ? `  ${line}` : ''}\n`), enter = pressEnter, env = process.env,
  platform = process.platform, signals = null, now = Date.now, pid = process.pid, every = 1000, beat = BEAT, quick = QUICK, patience = PATIENCE } = {}) {
  /**
   * The last word: for Claude Watch in the file, and for you in the window, where it waits for Enter. A window that was opened without
   * a job has no file to report to. wait false: the window is closing, so nobody reads a line. same: both sentences on one line.
   */
  const last = async (state, line, { note = line, code = null, file = '', wait = true, same = false } = {}) => {
    const final = { state, code: Number.isInteger(code) ? code : null, note };
    if (file) try { save(file, `${JSON.stringify({ ...final, at: now() })}\n`); } catch { /* Claude Watch sees by itself that this window is gone */ }
    if (!wait) return final;
    say('');
    for (const text of same ? [`${line} ${ENTER}`] : [line, ENTER]) say(text);
    await enter();
    return final;
  };
  if (typeof id !== 'string' || !ID.test(id)) return last('failed', 'This window was opened without a job of Claude Watch.');
  const files = filesOf(dataDir, id), job = readJob(files.job, id), file = files.state;
  if (!job) return last('failed', 'Claude Watch cannot find this job any more. Start it again on the Jira tab.');
  if (fs.existsSync(file)) return last('failed', 'This job was started already. Start a new one on the Jira tab.');      // its report stays as it is
  if (fs.existsSync(files.stop)) return last('stopped', 'This session was stopped on the Jira tab before Claude started.', { note: 'Stopped before Claude started.', file });
  if (!fs.existsSync(files.ticket)) return last('failed', 'The file with the ticket is gone. Start it again on the Jira tab.', { note: 'The file with the ticket is gone.', file });
  const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
  if (!isDir(job.folder)) return last('failed', `The folder is not there any more: ${job.folder}`, { file });
  if (job.dir && !isDir(job.dir)) return last('failed', `The Claude folder is not there any more: ${job.dir}`, { file });
  let program = null;
  try { program = programs()[0]; } catch { /* the same as none */ }
  if (!program) return last('failed', 'Claude Code was not found on this computer.', { file });

  say(`Claude Watch: a session for the Jira ticket ${job.key}`);
  say(`Folder: ${job.folder}`);
  say('');
  const began = now(), prompt = `Work on the Jira ticket ${job.key}. Everything about it is in @"${files.ticket}"`;
  let child;
  try { child = start(program.cmd, [...program.args, '--session-id', job.session, '-n', job.key, prompt], { cwd: job.folder, env: sessionEnv(job.dir, env), stdio: 'inherit' }); } catch {
    return last('failed', 'Claude Code could not be started.', { file });
  }

  const end = await new Promise(resolve => {
    let stopped = false, told = 0, over = false, timer = null;
    const heard = [];
    const done = result => {
      if (over) return;
      over = true;
      clearInterval(timer);
      for (const [name, f] of heard) signals.removeListener(name, f);
      resolve(result);
    };
    const tell = () => {
      const at = now();
      try { save(file, `${JSON.stringify({ state: 'running', pid, at })}\n`); told = at; } catch { /* a second later again: a virus scanner can hold the file */ }
    };
    child.on('error', () => done({ state: 'failed', line: 'Claude Code could not be started.' }));
    child.on('exit', code => {
      if (stopped) return done({ state: 'stopped', line: 'Claude was stopped on the Jira tab of Claude Watch.', note: '', code, same: true });
      if (code && now() - began < quick) return done({ state: 'failed', line: `Claude Code ended at once with an error (code ${code}). If it is an old one, type: claude update`, note: `Claude Code ended at once with an error (code ${code}).`, code });
      return done({ state: 'ended', line: 'Claude has ended.', note: code ? `Claude ended with code ${code}.` : '', code, same: true });
    });
    if (child.pid) tell();
    timer = setInterval(() => {
      if (!stopped && fs.existsSync(files.stop)) {
        stopped = true;
        say('');
        say('Claude Watch was asked to stop this session.');
        endClaude(child, { platform, env, start, patience });
      }
      if (now() - told >= beat) tell();
    }, every);
    if (!signals) return;
    const on = (name, f) => { heard.push([name, f]); signals.on(name, f); };
    const closed = () => { try { child.kill(); } catch { /* gone already */ } done({ state: 'ended', line: '', note: 'The terminal window was closed.', wait: false }); };
    for (const name of ['SIGHUP', 'SIGTERM']) on(name, closed);              // the window is closing: say so while there is time
    for (const name of ['SIGINT', 'SIGBREAK']) on(name, () => {});           // Ctrl+C is for Claude, which runs in the same window
  });
  return last(end.state, end.line, { note: end.note === undefined ? end.line : end.note, code: end.code, file, wait: end.wait, same: end.same });
}

module.exports = { run, sessionEnv, filesOf, save, readJob, readState, ID, KEY, BEAT };

if (require.main === module) {
  // It always ends without an error code, also after a failure: you have read the words and pressed Enter, and some terminals keep a
  // window open when its program ends with an error. Claude Watch reads the file, not this code.
  let sorry = e => {
    sorry = () => {};                                // once is enough, also when the window itself is the problem
    try { process.stdout.write(`\n  Something went wrong in this window: ${(e && e.message) || e}\n  ${ENTER}\n`); } catch { /* nobody can read it */ }
    pressEnter().then(() => process.exit(0));
  };
  process.on('uncaughtException', e => sorry(e));
  run({ id: process.argv[2], dataDir: process.env.CW_DATA || path.join(__dirname, 'data'), signals: process }).then(() => process.exit(0), e => sorry(e));
}
