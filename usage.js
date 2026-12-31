'use strict';
/*
 * usage.js: how much of its plan each Claude account has used. Two sources: the numbers that Claude saved on this computer
 * (core.js reads them), and live ones from ask-claude.js, every 5 minutes while somebody looks at the page.
 * The newest numbers count. Each account is remembered in data/usage.json, so it stays on the page after you switch to another one.
 */
const fs = require('node:fs');
const path = require('node:path');
const core = require('./core.js');

const EVERY = 5 * core.MIN;
const LONGEST = 60 * core.MIN;

class Usage {
  /** ask(dir) gives live numbers. Without it only the saved numbers are shown. */
  constructor(dataDir, { ask, now = Date.now, home } = {}) {
    Object.assign(this, { ask, now, home });
    this.file = path.join(dataDir, 'usage.json');
    this.seen = new Map();
    this.asked = new Map();                        // account -> { next, fails, problem }
    this.busy = null;
    this.saved = {};
    try { this.saved = JSON.parse(fs.readFileSync(this.file, 'utf8')) || {}; } catch { /* the first time */ }
    this.print = JSON.stringify(this.saved);
  }

  /** Every known account: the signed-in ones first, then by name. The page asks for this every 3 seconds. */
  list(folders) {
    const here = new Map(), can = new Map();
    for (const a of core.readUsage(folders, this.seen, this.home)) {
      this.take(a.id, a);
      if (!a.signedIn) continue;
      here.set(a.id, [...(here.get(a.id) || []), a.folder]);
      if (this.ask && a.ask !== null && !can.has(a.id)) can.set(a.id, a);
    }
    this.keep();
    if (!this.busy) this.busy = this.refresh([...can.values()]).finally(() => { this.busy = null; });
    return Object.entries(this.saved)
      .map(([id, a]) => ({ id, ...a, folders: (here.get(id) || []).map(f => path.basename(f)), dirs: here.get(id) || [], problem: can.has(id) ? (this.asked.get(id) || { problem: 'asking' }).problem : '' }))
      .sort((a, b) => (b.folders.length > 0) - (a.folders.length > 0) || a.email.localeCompare(b.email) || a.id.localeCompare(b.id));
  }

  take(id, { email, at, limits }) {
    const old = this.saved[id] || { email: '', at: 0, limits: [] };
    this.saved[id] = { email: email || old.email, ...(at > old.at ? { at, limits } : { at: old.at, limits: old.limits }) };
  }

  /** Asks for one account after the other. After a failure it waits longer each time, up to an hour. */
  async refresh(accounts) {
    for (const { id, folder, ask: dir } of accounts) {
      const last = this.asked.get(id) || { next: 0, fails: 0, problem: '' };
      if (this.now() < last.next) continue;
      let r;
      try { r = await this.ask(dir); } catch { r = { problem: 'later' }; }
      // Somebody may have switched to another account meanwhile. Then nobody knows whose numbers these are.
      if (!core.readUsage([folder], this.seen, this.home).some(a => a.signedIn && a.id === id)) continue;
      const fails = r.limits ? 0 : last.fails + 1;
      this.asked.set(id, { fails, problem: r.limits ? '' : r.problem, next: this.now() + Math.min(LONGEST, EVERY * 2 ** Math.max(0, fails - 1)) });
      if (r.limits) this.take(id, { at: this.now(), limits: r.limits });
      this.keep();
    }
  }

  keep() {
    const print = JSON.stringify(this.saved);
    if (print === this.print) return;
    this.print = print;
    try { fs.writeFileSync(`${this.file}.tmp`, print); fs.renameSync(`${this.file}.tmp`, this.file); } catch { /* the page still shows it */ }
  }
}

module.exports = { Usage, EVERY };
