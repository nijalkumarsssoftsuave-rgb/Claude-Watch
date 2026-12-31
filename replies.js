'use strict';
/*
 * replies.js: what you answer on the dashboard goes into the session that asked.
 *
 * When a session ends its turn with a question, or opens one with choices, Claude Code starts claude-watch-hook.js. That small
 * program asks here and waits. Your reply on the page is its answer. Nothing leaves this computer.
 * Only questions can be answered. A command or a plan is only shown: you allow it in Claude itself.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const core = require('./core.js');
const setup = require('./hooks-setup.js');

const GRACE = 20_000;                  // a hook can be a little quicker than the status of its session
const SETTLE = 10_000;                 // and also a little slower: only after this time the card says where else to answer
const TAKE = 45_000;                   // so long may a session need to go on with your reply
const LONG = 20_000;                   // characters in one answer
const isAsking = why => why === 'question' || why === 'asks';
const WINDOWS = ['question', 'permission', 'plan', 'dialog'];                       // something is open on the screen of the session

/** What a hook knows about the window that is open in Claude, in the words of the dashboard. */
function factOf(tool, input) {
  if (tool === 'AskUserQuestion') return { why: 'question', ...core.questionText(input), code: false, verb: undefined };
  if (tool === 'ExitPlanMode') return { why: 'plan', text: core.planText(input), options: [], code: false, verb: undefined };
  const t = core.toolText(tool, input);
  return { why: 'permission', text: t.what || t.want, options: [], code: !!t.code, verb: t.want };
}

class Replies {
  /**
   * sessions() gives the open sessions, folders() the Claude folders. mine(id) says whether a session belongs to the repo you follow:
   * undefined means not known yet. hooks is the part that changes a settings file; tests bring their own.
   */
  constructor({ dataDir, sessions = () => [], mine = () => true, folders = () => [], hooks = setup, log = () => {}, grace = GRACE, settle = SETTLE, take = TAKE }) {
    Object.assign(this, { sessions, mine, folders, hooks, log, grace, settle, take });
    this.file = path.join(dataDir, 'replies.json');
    this.facts = new Map();            // session id -> what a hook told about the open question or command
    this.waiting = new Map();          // session id -> a hook that waits for your reply
    this.sent = new Map();             // session id -> your last reply
    this.checked = new Map();          // Claude folder -> are the hooks in its settings?
    this.phone = false;                // may your phone reply too? Only you can turn it on, on this computer
    try { this.phone = JSON.parse(fs.readFileSync(this.file, 'utf8')).phone === true; } catch { /* nothing saved yet */ }
  }

  // -------------------------------------------------------------- what you can set

  status() {
    return { phone: this.phone, folders: this.folders().map(folder => ({ folder, state: this.hooks.status(folder) })) };
  }

  /** { hooks: 'add' or 'remove', folder } or { phone: true or false }. */
  act(body) {
    if (body.hooks === 'add' || body.hooks === 'remove') {
      if (!this.folders().includes(body.folder)) throw new Error('This is not one of your Claude folders.');
      const r = this.hooks[body.hooks](body.folder);
      this.checked.clear();
      if (r.changed) this.log(`  ${body.hooks === 'add' ? 'Added the reply hooks to' : 'Removed the reply hooks from'} the settings of ${body.folder}${r.backup ? `\n  Backup: ${r.backup}` : ''}`);
    }
    if (typeof body.phone === 'boolean' && body.phone !== this.phone) {
      fs.writeFileSync(`${this.file}.tmp`, `${JSON.stringify({ phone: body.phone }, null, 2)}\n`);
      fs.renameSync(`${this.file}.tmp`, this.file);
      this.phone = body.phone;
    }
  }

  /** Are the hooks in the settings of the Claude folder that this session uses? */
  hooked(s) {
    const file = s.file ? core.pathKey(s.file) : '', folder = this.folders().find(f => file.startsWith(`${core.pathKey(f)}/`));
    if (!folder) return true;                                                       // nothing to set up
    const hit = this.checked.get(folder);
    if (hit && Date.now() - hit.at < 10_000) return hit.on;
    const on = this.hooks.status(folder) === 'on';
    this.checked.set(folder, { at: Date.now(), on });
    return on;
  }

  // -------------------------------------------------------------- what the hooks tell and ask

  /**
   * A session ended its turn or opened a question. The answer is {} at once if there is nothing to answer or if it is about another
   * repo, or your reply once you have sent it. gone(f) calls f when the hook has ended by itself.
   */
  hook(body, gone = () => {}) {
    const id = String(body.session || ''), input = body.input && typeof body.input === 'object' ? body.input : {};
    let kind = '', questions = [];
    if (body.kind === 'stop') {
      this.facts.delete(id);
      const q = core.findQuestion(String(body.text || ''));
      kind = 'stop';
      const labels = q && (q.options.length || !core.isYesNo(q.text) ? q.options : ['Yes', 'No']);
      if (q) questions = [{ text: q.text, multi: false, options: labels.map(label => ({ label, more: '' })) }];
    } else if (body.kind === 'ask') {
      this.facts.set(id, { ...factOf(String(body.tool || ''), input), at: Math.min(Date.now(), Number(body.at) || Date.now()) });
      if (body.tool !== 'AskUserQuestion') return {};
      kind = 'ask';
      questions = (Array.isArray(input.questions) ? input.questions : []).filter(q => q && q.question)
        .map(q => ({ text: String(q.question), multi: !!q.multiSelect, options: (Array.isArray(q.options) ? q.options : []).filter(o => o && o.label).slice(0, 10).map(o => ({ label: String(o.label), more: String(o.description || '') })) }));
    } else return {};
    const before = this.waiting.get(id);
    if (before) before.finish({});                                                  // the session has moved on
    if (!questions.length || this.mine(id) === false) return {};
    // The same question keeps its key when Claude Watch was restarted, so what you typed so far stays on the page.
    const key = crypto.createHash('sha1').update(JSON.stringify([id, kind, questions])).digest('base64url').slice(0, 16);
    return new Promise(resolve => {
      const w = { kind, key, questions, at: Date.now(), seen: false, finish: answer => { if (this.waiting.get(id) === w) this.waiting.delete(id); resolve(answer); } };
      this.waiting.set(id, w);
      gone(() => w.finish({}));
    });
  }

  /** Called every few seconds: lets a hook go when you answered in Claude itself, closed the session, or follow another repo. */
  tick() {
    if (!this.waiting.size && !this.facts.size) return;
    const now = Date.now(), byId = new Map(this.sessions().map(s => [s.id, s]));
    for (const [id, f] of this.facts) if (now - f.at > this.grace && (byId.get(id) || {}).state !== 'needs') this.facts.delete(id);
    for (const [id, w] of this.waiting) {
      const s = byId.get(id), mine = this.mine(id);
      if (mine === false || (mine === undefined && now - w.at > this.grace)) w.finish({});
      else if (s && s.state === 'needs' && (w.kind === 'stop' || WINDOWS.includes(s.why))) w.seen = true;
      else if (w.seen || now - w.at > this.grace) w.finish({});
    }
  }

  // -------------------------------------------------------------- your reply

  /** One answer for each question. The key says which question you saw, so that a late reply never lands on a newer one. */
  reply({ session, key, answers } = {}) {
    const id = String(session || ''), w = this.waiting.get(id);
    if (!w || w.key !== key) throw new Error('Claude is not waiting for this any more.');
    const list = w.questions.map((q, i) => (Array.isArray(answers) && typeof answers[i] === 'string' ? answers[i].trim().slice(0, LONG) : ''));
    if (list.some(a => !a)) throw new Error(list.length > 1 ? 'Every question needs an answer.' : 'Write your reply first.');
    this.sent.delete(id);
    this.sent.set(id, { text: core.clip(core.oneLine(list.join(' · ')), 300), at: Date.now() });
    if (this.sent.size > 200) this.sent.delete(this.sent.keys().next().value);
    w.finish(w.kind === 'stop' ? { say: `${core.FROM_YOU}\n\n${list[0]}` } : { answers: list });
  }

  /** A terminal session writes its question or command to the log only after you answered. The hook knows it at once. */
  known(s) {
    const f = this.facts.get(s.id);
    if (!f || s.state !== 'needs' || !WINDOWS.includes(s.why) || f.at < s.since - 3000) return s;
    const { at, ...fact } = f;
    return { ...s, ...fact };
  }

  /**
   * The session as the page shows it. `ask` holds the questions that you can answer right there, `replied` is what you sent,
   * and `hint` says why a question cannot be answered there: 'setup' (no hooks yet), 'there' (only in Claude itself) or 'lost'
   * (Claude did not take your reply). may: this page may reply. here: it is on this computer.
   */
  dress(s, { may = false, here = false } = {}) {
    const out = this.known(s), w = this.waiting.get(s.id), a = this.sent.get(s.id), now = Date.now();
    if (a && out.state === 'working' && Math.abs(out.since - a.at) < 30_000) return { ...out, replied: a.text };       // the turn that your reply started
    if (out.state !== 'needs' || !isAsking(out.why)) return out;
    if (w && (w.kind === 'stop') === (out.why === 'asks')) return may ? { ...out, ask: { key: w.key, questions: w.questions } } : out;
    if (a && a.at >= out.since) return now - a.at < this.take ? { ...out, replied: a.text } : { ...out, hint: 'lost' };
    if (!may || now - out.since < this.settle) return out;
    return { ...out, hint: here && !this.hooked(s) ? 'setup' : 'there' };
  }
}

module.exports = { Replies };
