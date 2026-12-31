'use strict';
/*
 * claude-line.js: one hidden Claude Code of this computer that Claude Watch talks to, line by line (the way VS Code does it).
 *
 * It is started with "-p" and waits for JSON lines. A control request such as "mcp_status" is answered by Claude Code itself:
 * no model, no tokens. Only say() sends something to the model. Nothing is kept: no log, and the hooks stay off.
 * Used by jira.js (reads Jira through the Jira connector of your Claude Code) and by talk.js (a question about a ticket).
 */
const { spawn } = require('node:child_process');
const { findPrograms, cleanEnv } = require('./ask-claude.js');

/** What every line starts with. Without "--no-session-persistence" Claude would write a log for it. */
const BASE = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'];

class Line {
  /**
   * dir: the Claude folder ('' for the main one). cwd: where it runs. args: more options. onMessage(m): every line that is not the
   * answer to ask(). onClose(): it ended. programs and start are for the tests.
   */
  constructor({ dir = '', cwd, args = [], env = {}, programs = findPrograms, start = spawn, onMessage = () => {}, onClose = () => {} }) {
    Object.assign(this, { dir, cwd, args, env, programs, start, onMessage, onClose });
    this.child = null;
    this.waiting = new Map();      // request id -> { done, fail, timer }
    this.n = 0;
    this.alive = false;
  }

  get pid() { return this.child ? this.child.pid : 0; }

  /** Starts Claude Code. Throws an error with the code 'no-claude' when this computer has none. */
  open() {
    const program = this.programs()[0];
    if (!program) throw Object.assign(new Error('Claude Code was not found on this computer.'), { code: 'no-claude' });
    const child = this.start(program.cmd, [...program.args, ...BASE, ...this.args], { cwd: this.cwd, env: { ...cleanEnv(this.dir), ...this.env }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.child = child;
    this.alive = true;
    let text = '';
    child.stdout.setEncoding('utf8').on('data', d => {
      text += d;
      for (let i; (i = text.indexOf('\n')) >= 0;) {
        const line = text.slice(0, i);
        text = text.slice(i + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
        if (m.type === 'control_response') {
          const r = m.response || {}, w = this.waiting.get(r.request_id);
          if (!w) continue;
          this.waiting.delete(r.request_id);
          clearTimeout(w.timer);
          w.done(r);
        } else try { this.onMessage(m); } catch { /* the reader's own problem */ }
      }
    });
    const gone = () => {
      if (!this.alive) return;
      this.alive = false;
      for (const w of this.waiting.values()) { clearTimeout(w.timer); w.fail(Object.assign(new Error('Claude Code ended.'), { code: 'closed' })); }
      this.waiting.clear();
      try { this.onClose(); } catch { /* the reader's own problem */ }
    };
    child.on('error', gone).on('close', gone);
    child.stdin.on('error', () => {});
    return this;
  }

  /**
   * A control request, for example { subtype: 'mcp_status' }. Gives Claude's answer { subtype: 'success', response } or
   * { subtype: 'error', error }. Fails with the code 'closed' when Claude ended and 'timeout' when no answer came in `ms`.
   */
  ask(request, ms = 30_000) {
    return new Promise((done, fail) => {
      if (!this.alive) return fail(Object.assign(new Error('Claude Code ended.'), { code: 'closed' }));
      const id = `w${++this.n}`;
      const timer = setTimeout(() => { this.waiting.delete(id); fail(Object.assign(new Error('Claude Code did not answer in time.'), { code: 'timeout' })); }, ms);
      this.waiting.set(id, { done, fail, timer });
      this.write({ type: 'control_request', request_id: id, request });
    });
  }

  /** Something for the model, as if you typed it. The answer comes through onMessage. */
  say(text) { this.write({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }); }

  write(value) { try { this.child.stdin.write(`${JSON.stringify(value)}\n`); } catch { /* it is gone: close tells */ } }

  /** Ends it: first by closing its input, and after 3 seconds the hard way. */
  close() {
    const child = this.child;
    if (!child || !this.alive) return;
    try { child.stdin.end(); } catch { /* gone already */ }
    setTimeout(() => { try { child.kill(); } catch { /* gone already */ } }, 3000).unref();
  }
}

module.exports = { Line, BASE };
