'use strict';
/*
 * follow.js: what Claude Watch follows: one git repo with all its worktrees, or a folder with everything in it. The page asks for it at the
 * first start, and "Change repo" there asks again. data/repo.json remembers it. The rule for what belongs to it is here too: see belongsTo.
 */
const fs = require('node:fs');
const path = require('node:path');
const core = require('./core.js');

const EXAMPLE = process.platform === 'win32' ? 'D:\\projects\\shop' : '~/projects/shop';

/**
 * The rule, for the cards, the hooks, the report and the list alike. A git repo has the work that was done in it and in its worktrees.
 * A folder (`many`) has the work in it and in everything inside it, and also all the work of the sessions that were started in exactly
 * this folder, wherever they did it.
 * has(key): was it done there? key is the main repo or the folder of the work. began({ file, cwd }): was a session with this log, or
 * with this folder in its status file, started there?
 */
function belongsTo({ key, root, many, all }) {
  if (all) return { has: () => true, began: () => false };              // "All repos": everything belongs to it
  const under = key.endsWith('/') ? key : `${key}/`, start = many ? core.startKey(root) : '';
  return {
    has: k => k === key || (!!many && k.startsWith(under)),
    began: ({ file, cwd }) => !!many && ((!!file && core.startOfLog(file) === start) || (!!cwd && core.pathKey(cwd) === key)),
  };
}

/** "All repos": nothing is left out. */
const ALL = Object.freeze({ key: '*', name: 'All repos', root: '', many: true, all: true });

class Follow {
  constructor(dataDir, repos) {
    this.file = path.join(dataDir, 'repo.json');
    this.repos = repos;
    this.chosen = null;                // { key, name, root, isRepo }, or null while nothing is chosen
    try {
      const { name, root, isRepo, all } = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (all === true) this.chosen = { all: true };
      else if (name && typeof name === 'string' && typeof root === 'string' && path.isAbsolute(root)) {
        this.chosen = { key: core.pathKey(root), name, root, isRepo: typeof isRepo === 'boolean' ? isRepo : repos.resolve(root).isRepo };
      }
    } catch { /* nothing chosen yet, or a broken file: the page asks */ }
  }

  /** { key, name, root, many }, or null. `many`: a folder with everything in it. A repo that other repos lie directly in works like that too. */
  get repo() {
    if (!this.chosen) return null;
    if (this.chosen.all) return { ...ALL };
    const { key, name, root, isRepo } = this.chosen;
    return { key, name, root, many: !isRepo || this.repos.reposIn(root).length > 0 };
  }

  save({ key, name, root, isRepo, all }) {
    const chosen = all ? { all: true } : { key, name, root, isRepo };
    fs.writeFileSync(`${this.file}.tmp`, `${JSON.stringify(chosen, null, 2)}\n`);
    fs.renameSync(`${this.file}.tmp`, this.file);
    this.chosen = chosen;
  }

  /**
   * What you mean with a folder that you typed: the repo it is in, also for a worktree. Or else the folder itself, and also when repos lie in it.
   * `listed` is what has sessions (see History.list). That decides when a folder can be reached in two ways, through a link for example.
   */
  typed(text, listed = []) {
    const words = text.trim().replace(/^(["'])(.*)\1$/, '$2').trim();             // "Copy as path" in Windows puts quotes around it
    const dir = core.typed(words);
    if (!words || !path.isAbsolute(dir)) throw new Error(`Type the whole path of the folder, for example ${EXAMPLE}`);
    const full = path.resolve(dir);
    let real, isDir = false;
    try { real = fs.realpathSync.native(full); isDir = fs.statSync(real).isDirectory(); } catch { /* not there */ }
    if (!isDir) throw new Error(`There is no folder ${full}`);
    const known = w => { const { has } = belongsTo({ ...w, many: !w.isRepo }); return listed.some(x => has(x.key)); };
    // The real path also has the real capitals: D:\Shop for "d:/shop".
    const ways = (core.pathKey(real) === core.pathKey(full) ? [real] : [full, real]).map(d => {
      const r = this.repos.resolve(d), own = { key: core.pathKey(d), name: path.basename(d) || d, root: d, isRepo: false };
      const holds = r.isRepo ? !r.tree && r.key !== own.key && this.repos.reposIn(d).length > 0 : !r.temp && known(own);
      return holds ? own : r;                                            // a plain folder without repos can mean the one above it: see Repos.folder
    });
    const { key, name, root, isRepo, temp } = ways.find(known) || ways[0];
    if (temp) throw new Error('This is the folder for temporary files. Type the folder of your repo.');
    return { key, name, root, isRepo };
  }
}

module.exports = { Follow, belongsTo };
