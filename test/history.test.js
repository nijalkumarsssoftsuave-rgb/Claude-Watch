'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../core.js');
const prices = require('../prices.js');
const { History, toCsv, inOrder, rangeStart, dayOf, startWorker, splitPercent } = require('../history.js');
const { repoFree, tempDir, write, place, you, claude, result, lines, repo, worktree, logPath, snapshot } = require('./helpers.js');

const MIN = 60_000, HOUR = 60 * MIN;
const NOON = new Date(2026, 11, 24, 12, 0, 0).getTime();
const K = 1000, M = 1_000_000;
/** A repo the way follow.js remembers it. */
const chosen = root => ({ key: core.pathKey(root), name: path.basename(root), root });
const SHOP = chosen(place('work/shop'));

/** A pretend Claude folder with these logs, read into a new history file. `starts` says where a session was started, see logPath. */
function setup(t, logs, starts) {
  const dir = tempDir(), folder = path.join(dir, '.claude');
  const put = (name, list) => write(path.join(folder, 'projects', logPath(name, starts)), typeof list === 'string' ? list : lines(list));
  for (const [name, list] of Object.entries(logs)) put(name, list);
  const history = new History(path.join(dir, 'data', 'history.db'));
  t.after(() => history.close());
  const repos = new core.Repos();
  const read = () => history.transaction(() => {
    const n = core.listLogs([folder]).sort((a, b) => a.file.localeCompare(b.file)).reduce((sum, f) => sum + history.read(f, repos), 0);
    for (const [k, root] of repos.saved) history.q.worktree.run(k, root);         // as the thread does
    return n;
  });
  read();
  const report = (range = 'all', more = {}) => history.report({ repo: SHOP, range, now: NOON + HOUR, ...more });
  return { dir, folder, history, repos, put, read, report };
}
const turn = (at, id, usage, more) => [you(at, 'go', more), claude(at + MIN, id, { text: 'Done.', usage, ...more })];
const at = (cwd, more) => ({ cwd, ...more }), out = n => ({ output_tokens: n });
/** Nothing may get lost or count twice: the lines of the report add up to its total. A session can be in several lines. */
function addsUp(r) {
  for (const k of ['needs', 'working', 'stuck', 'ms', 'tin', 'w5', 'w1', 'read', 'out', 'web', 'tokens']) assert.equal(r.rows.reduce((n, x) => n + x[k], 0), r.total[k], k);
  assert.ok(Math.abs(r.rows.reduce((n, x) => n + x.cost, 0) - r.total.cost) < 1e-9, 'cost');
  r.total.series.ms.forEach((v, i) => assert.equal(r.rows.reduce((n, x) => n + x.series.ms[i], 0), v, `the time in bar ${i}`));
  assert.ok(r.rows.reduce((n, x) => n + x.sessions, 0) >= r.total.sessions && r.rows.every(x => x.sessions <= r.total.sessions), 'sessions');
}

test('a message is counted once: over several lines, in copied logs, and when it is read again', t => {
  const usage = { input_tokens: 10, output_tokens: 100, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 } };
  const first = [you(NOON, 'go'), claude(NOON + MIN, 'm1', { text: 'a', usage, stop: 'tool_use', tools: [['t', 'Read', {}]] }), claude(NOON + MIN, 'm1', { text: 'b', usage })];
  const s = setup(t, { 'a.jsonl': first, 'b.jsonl': [...first, ...turn(NOON + 9 * MIN, 'm2', { output_tokens: 7 })] });
  const all = s.report().total;
  assert.deepEqual([all.tin, all.w5, all.w1, all.read, all.out, all.sessions], [10, 20, 30, 1000, 107, 2]);
  s.read();
  assert.equal(s.report().total.out, 107, 'nothing new, nothing added');
  assert.equal(s.read(), 0, 'and nothing is read twice');
});

test('new lines are added, and a message that grew counts with its last size', t => {
  const s = setup(t, { 'a.jsonl': [you(NOON, 'go'), claude(NOON + MIN, 'm1', { text: 'x', stop: null, usage: { input_tokens: 5, output_tokens: 3 } })] });
  const file = path.join(s.folder, 'projects', 'p', 'a.jsonl');
  fs.appendFileSync(file, lines([claude(NOON + MIN, 'm1', { text: 'x y', usage: { input_tokens: 5, output_tokens: 40 } }), ...turn(NOON + 5 * MIN, 'm2', { output_tokens: 2 })]));
  s.read();
  assert.deepEqual([s.report().total.tin, s.report().total.out], [5, 42]);
});

test('helper agents belong to their session: tokens add up, overlapping time does not', t => {
  const s = setup(t, {
    'a.jsonl': [you(NOON, 'go'), claude(NOON + MIN, 'm1', { tools: [['t1', 'Agent', { description: 'x' }]], usage: { output_tokens: 1 } }), result(NOON + 6 * MIN, 't1'), claude(NOON + 7 * MIN, 'm2', { text: 'ok', usage: { output_tokens: 1 } })],
    'a/subagents/agent-1.jsonl': [you(NOON + MIN, 'x', { isSidechain: true }), claude(NOON + 5 * MIN, 'm3', { text: 'ok', usage: { output_tokens: 10 }, isSidechain: true })],
    'a/subagents/workflows/wf_1/agent-2.jsonl': [you(NOON + 2 * MIN, 'x', { isSidechain: true }), claude(NOON + 4 * MIN, 'm4', { text: 'ok', usage: { output_tokens: 10 }, isSidechain: true })],
  });
  const r = s.report().total;
  assert.deepEqual([r.sessions, r.out, r.ms], [1, 22, 7 * MIN]);
});

test('working time: only inside a turn, a long silence counts for 10 minutes, and not while Claude waits for your answer', t => {
  const s = setup(t, {
    'a.jsonl': [...turn(NOON - 5 * HOUR, 'm1', {}), ...turn(NOON - 3 * HOUR, 'm2', {}),                                    // 1 + 1 minutes; the time between does not count
      you(NOON - 2 * HOUR, 'go'), claude(NOON - 2 * HOUR + MIN, 'm3', { tools: [['t1', 'Bash', { command: 'x' }]] }),       // 1 minute
      result(NOON - HOUR, 't1'), claude(NOON - HOUR + MIN, 'm4', { tools: [['t2', 'AskUserQuestion', { questions: [] }]] }),      // 10 + 1 minutes
      result(NOON - HOUR + 9 * MIN, 't2'), claude(NOON - HOUR + 11 * MIN, 'm5', { text: 'ok' })],                              // 2 minutes, not the 8 before the answer
  });
  assert.equal(s.report().total.ms / MIN, 16);
});

test('today starts at midnight, and work over midnight is split', t => {
  const midnight = core.startOfDay(NOON);
  const s = setup(t, { 'a.jsonl': turn(midnight - MIN / 2, 'm1', { output_tokens: 5 }), 'b.jsonl': turn(midnight - 40 * 24 * HOUR, 'm2', { output_tokens: 9 }) });
  assert.deepEqual([s.report('today').total.sessions, s.report('today').total.ms, s.report('today').total.out], [1, MIN / 2, 5]);
  assert.deepEqual([s.report('30d').total.sessions, s.report('all').total.sessions], [1, 2]);
  assert.equal(rangeStart('today', NOON), midnight);
  assert.deepEqual([dayOf(rangeStart('7d', NOON)), dayOf(rangeStart('30d', NOON)), rangeStart('all', NOON)], ['2026-12-18', '2026-11-25', 0]);
});

test('the estimated cost follows the price list', t => {
  const cost = (model, usage) => prices.cost(prices.priceKey(model, usage), { tin: usage.input_tokens || 0, w5: 0, w1: 0, read: usage.cache_read_input_tokens || 0, out: usage.output_tokens || 0, web: 0 });
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  near(cost('claude-opus-5-6', { input_tokens: M, output_tokens: M }), 24);
  near(cost('claude-opus-4-5-20251101', { output_tokens: M }), 25);
  near(cost('us.anthropic.claude-sonnet-5-6-v1:0', { input_tokens: M }), 2);
  near(cost('claude-haiku-5-5', { input_tokens: 100 * K }), 0.01);
  near(cost('claude-haiku-5-5', { input_tokens: 1, cache_read_input_tokens: 100 * K }), (0.5 + 100 * K * 0.05) / M);        // over 100,000 with the cache
  near(cost('claude-opus-5-6', { output_tokens: M, speed: 'fast' }), 40);
  near(cost('claude-opus-5-6', { output_tokens: M, inference_geo: 'us' }), 22);
  assert.equal(cost('claude-future-9', { output_tokens: M }), null);
  near(prices.cost('claude-opus-5-6', { tin: 0, w5: M, w1: M, read: M, out: 0, web: 100 }), 5 + 8 + 0.2 + 1);

  const s = setup(t, { 'a.jsonl': [...turn(NOON, 'm1', { output_tokens: M }), claude(NOON + 2 * MIN, 'm2', { text: 'x', model: 'claude-future-9', usage: { output_tokens: 5 } })] });
  const r = s.report();
  near(r.total.cost, 20);
  assert.deepEqual(r.unknownModels, ['claude-future-9'], 'a model without a price is named, not guessed');
});

/** Two repos in one folder. The shop has worktrees next to it and inside it, and some that are deleted. */
function shopWithTrees(dir = tempDir(repoFree(__dirname))) {
  const shop = repo(path.join(dir, 'shop')), blog = repo(path.join(dir, 'blog'));       // not in the temporary folder: that is a special case in core.js
  return { dir, shop, blog, fix: worktree(shop, 'fix', path.join(dir, 'shop-fix')), red: worktree(shop, 'red', path.join(shop, '.claude', 'worktrees', 'red')),
    blue: path.join(shop, '.claude', 'worktrees', 'blue'), gone: path.join(dir, 'gone'), gone2: path.join(dir, 'gone2') };
}
const outs = r => Object.fromEntries(r.rows.map(x => [x.name, x.out]));

test('per worktree: next to the repo, inside it, deleted, and forgotten by git; the other repos stay out', t => {
  const { dir, shop, blog, fix, red, blue, gone, gone2 } = shopWithTrees();
  const s = setup(t, {
    'a.jsonl': turn(NOON, 'm1', out(1), at(shop)),
    'b.jsonl': turn(NOON, 'm2', out(10), at(path.join(fix, 'src'))),
    'c.jsonl': turn(NOON, 'm3', out(100), at(path.join(gone, 'src'))),                    // read before anything tells what this folder was
    'd.jsonl': [you(NOON, 'x', at(shop)), claude(NOON, 'm4', { ...at(shop), tools: [['t1', 'Bash', { command: `git worktree add "${gone}" main` }], ['t2', 'Bash', { command: `git -C "${gone}" worktree add "${gone2}"` }]], usage: out(1000) })],
    'e.jsonl': turn(NOON, 'm5', out(10_000), at(gone2)),
    'f.jsonl': [...turn(NOON, 'm6', out(7), at(dir)), ...turn(NOON + 2 * MIN, 'm7', out(1), at(blog))],       // a parent folder counts for the repo of the session
    'g.jsonl': turn(NOON, 'm8', out(20), at(red)),
    'h.jsonl': turn(NOON, 'm9', out(30), at(path.join(blue, 'src'))),
  });
  const r = s.report('all', { repo: chosen(shop) });
  assert.deepEqual(outs(r), { 'Main folder': 1001, 'shop-fix': 10, gone: 100, gone2: 10_000, red: 20, blue: 30 });
  assert.deepEqual([r.total.out, r.total.sessions, r.total.ms], [11_161, 7, 6 * MIN]);
  assert.deepEqual(Object.fromEntries(r.rows.map(x => [x.name, x.root])), { 'Main folder': shop, 'shop-fix': fix, gone, gone2, red, blue });
  addsUp(r);
  const other = s.report('all', { repo: chosen(blog) });
  assert.deepEqual([outs(other), other.total.out, other.total.sessions], [{ 'Main folder': 8 }, 8, 1]);
  const none = s.report('all', { repo: chosen(path.join(dir, 'new')) });
  assert.deepEqual([none.rows, none.total.sessions, none.total.tokens], [[], 0, 0]);
});

test('a session that goes from one worktree to another is in both lines, with its own part in each', t => {
  const { shop, fix, red } = shopWithTrees(), helper = { isSidechain: true };
  const s = setup(t, {
    'a.jsonl': [...turn(NOON, 'm1', out(1), at(shop)), you(NOON + 2 * MIN, 'now in the worktree', at(shop)), claude(NOON + 4 * MIN, 'm2', { ...at(fix), tools: [['t1', 'Agent', {}]], usage: out(10) }),
      result(NOON + 7 * MIN, 't1', 'ok', at(fix)), claude(NOON + 8 * MIN, 'm3', { text: 'Done.', usage: out(20), ...at(fix) }), ...turn(NOON + 10 * MIN, 'm4', out(100), at(shop))],
    'a/subagents/agent-1.jsonl': [you(NOON + 4 * MIN, 'x', at(red, helper)), claude(NOON + 9 * MIN, 'm5', { text: 'ok', usage: out(1000), ...at(red, helper) })],
  });
  const r = s.report('today', { repo: chosen(shop) }), by = Object.fromEntries(r.rows.map(x => [x.name, x]));
  assert.deepEqual(outs(r), { 'Main folder': 101, 'shop-fix': 30, red: 1000 });
  // The helper works at the same moment as its session: that counts once, and the last minute is the helper's own.
  assert.deepEqual([by['Main folder'].ms, by['shop-fix'].ms + by.red.ms, r.total.ms], [2 * MIN, 7 * MIN, 9 * MIN]);
  assert.deepEqual([by['Main folder'].sessions, by['shop-fix'].sessions, by.red.sessions, r.total.sessions], [1, 1, 1, 1]);
  addsUp(r);
});

test('worktrees with the same name are told apart', t => {
  const { dir, shop } = shopWithTrees(), a = worktree(shop, 'x1', path.join(dir, 'ann', 'fix')), b = worktree(shop, 'x2', path.join(dir, 'bob', 'fix')), c = worktree(shop, 'x3', path.join(dir, 'c3', 'shop'));
  const s = setup(t, { 'a.jsonl': turn(NOON, 'm1', out(1), at(a)), 'b.jsonl': turn(NOON, 'm2', out(2), at(b)), 'c.jsonl': turn(NOON, 'm3', out(3), at(c)) });
  assert.deepEqual(outs(s.report('all', { repo: chosen(shop) })), { 'ann/fix': 1, 'bob/fix': 2, 'c3/shop': 3 });
});

/** A folder "code" with many repos: the shop, the blog, one that lies deeper, and a plain folder. Next to it "code-old", and a clone in the temporary folder. */
function manyRepos() {
  const base = tempDir(repoFree(__dirname)), x = shopWithTrees(path.join(base, 'code')), notes = path.join(x.dir, 'notes'), old = repo(path.join(base, 'code-old', 'shop'));
  fs.mkdirSync(notes);
  return { ...x, notes, old, web: repo(path.join(x.dir, 'clients', 'acme', 'web')), far: worktree(x.shop, 'far', path.join(tempDir(repoFree(__dirname)), 'far')), clone: repo(path.join(tempDir(), 'clone')),
    all: { ...chosen(x.dir), many: true } };
}

test('a folder with many repos: a line for each repo and folder in it, and all that its sessions did somewhere else', t => {
  const x = manyRepos(), { dir, shop, blog, fix, far, gone, web, notes, clone, old } = x, robot = { entrypoint: 'sdk-cli' };
  const s = setup(t, {
    // Not started in the folder itself, but in something that belongs to it.
    'a.jsonl': turn(NOON, 'm1', out(1), at(shop)),
    'b.jsonl': turn(NOON, 'm2', out(10), at(fix)),
    'c.jsonl': turn(NOON, 'm3', out(100), at(far)),                                            // a worktree outside
    'd.jsonl': [you(NOON, 'x', at(shop)), claude(NOON, 'm4', { ...at(shop), tools: [['t1', 'Bash', { command: `git worktree add "${gone}" main` }]] }), ...turn(NOON + MIN, 'm5', out(1000), at(gone))],
    'e.jsonl': turn(NOON, 'm6', out(20), at(web)),
    'f.jsonl': turn(NOON, 'm7', out(30), at(notes)),
    // Started in the folder itself.
    'g.jsonl': [...turn(NOON, 'm8', out(2), at(dir)), ...turn(NOON + 5 * MIN, 'm9', out(40), at(blog)), ...turn(NOON + 9 * MIN, 'm10', out(5), at(clone))],
    'h.jsonl': [...turn(NOON, 'm11', out(3), at(dir)), ...turn(NOON + 5 * MIN, 'm12', out(500), at(clone))],
    'i.jsonl': turn(NOON, 'm13', out(7), at(dir)),
    'j.jsonl': turn(NOON, 'm14', out(9), at(old)),
    'k.jsonl': turn(NOON, 'm15', out(M), at(clone, robot)),
    // These have nothing to do with it.
    'l.jsonl': turn(NOON, 'm16', out(M), at(clone)),
    'm.jsonl': turn(NOON, 'm17', out(M), at(old)),
    'n.jsonl': turn(NOON, 'm18', out(M), at(old, robot)),
  }, { a: shop, b: fix, c: far, d: shop, e: web, f: notes, g: dir, h: dir, i: dir, j: dir, k: dir, l: clone, m: `${dir}-old`, n: `${dir}-old` });
  const r = s.report('all', { repo: x.all });
  assert.deepEqual(Object.fromEntries(r.rows.map(y => [y.name, [y.out, y.isRepo, y.away]])), { 'code/shop': [1111, true, false], blog: [42, true, false], web: [20, true, false], notes: [30, false, false], code: [7, false, false],
    clone: [508, true, true], 'code-old/shop': [9, true, true] });
  assert.deepEqual(r.rows.map(y => y.root).sort(), [shop, blog, web, notes, clone, dir, old].sort());
  assert.deepEqual([r.many, r.total.out, r.total.sessions, r.autoRuns.sessions], [true, 1727, 10, 1]);
  addsUp(r);
  const both = s.report('all', { repo: x.all, auto: true });
  assert.deepEqual([both.total.out, both.total.sessions], [M + 1727, 11]);
  addsUp(both);
  // Each line inside says the same as the report of that repo alone.
  for (const root of [shop, blog, web, notes]) {
    const alone = s.report('all', { repo: chosen(root) }).total, row = r.rows.find(y => y.root === root);
    for (const k of ['sessions', 'finished', 'ms', 'tokens', 'out', 'cost']) assert.equal(row[k], alone[k], `${root} ${k}`);
  }
  assert.ok(toCsv(r).startsWith('\ufeffRepo,Folder,'));
  // And in the same way for a git repo that other repos lie in: its own work is one of the lines.
  repo(path.join(shop, 'tool'));
  const more = setup(t, { 'a.jsonl': turn(NOON, 'm1', out(1), at(fix)), 'b.jsonl': turn(NOON, 'm2', out(10), at(path.join(shop, 'tool'))), 'c.jsonl': turn(NOON, 'm3', out(100), at(clone)), 'd.jsonl': turn(NOON, 'm4', out(1000), at(blog)) }, { c: shop });
  const git = more.report('all', { repo: { ...chosen(shop), many: true } });
  assert.deepEqual(outs(git), { shop: 1, tool: 10, clone: 100 });
  addsUp(git);
});

test('a session that works in two repos at the same moment: that counts once', t => {
  const { dir, shop, blog, all } = manyRepos(), helper = { isSidechain: true };
  const s = setup(t, {
    'a.jsonl': [you(NOON, 'go', at(shop)), claude(NOON + 2 * MIN, 'm1', { ...at(shop), tools: [['t1', 'Agent', {}]], usage: out(1) }), result(NOON + 8 * MIN, 't1', 'ok', at(shop)), claude(NOON + 9 * MIN, 'm2', { text: 'ok', usage: out(1), ...at(shop) })],
    'a/subagents/agent-1.jsonl': [you(NOON + 2 * MIN, 'x', at(blog, helper)), claude(NOON + 11 * MIN, 'm3', { text: 'ok', usage: out(10), ...at(blog, helper) })],
  }, { a: dir });
  const r = s.report('today', { repo: all }), by = Object.fromEntries(r.rows.map(x => [x.name, x]));
  assert.deepEqual([by.shop.ms, by.blog.ms, r.total.ms, r.total.sessions], [9 * MIN, 2 * MIN, 11 * MIN, 1]);
  addsUp(r);
});

test('what is open now counts in the line of its repo, also before it has a log', t => {
  const { dir, shop, fix, clone, all } = manyRepos(), s = setup(t, { 'a.jsonl': turn(NOON, 'm1', out(1), at(shop)), 'b.jsonl': turn(NOON, 'm2', out(5), at(clone)) }, { a: dir });
  const of = root => ({ ...chosen(root), isRepo: true }), one = { since: NOON, auto: false, tree: null, file: '' };
  const live = [{ ...one, id: 'a', state: 'needs', repo: of(shop), tree: { ...chosen(fix), name: 'shop-fix' } }, { ...one, id: 'b', state: 'working', repo: of(clone), cwd: dir },
    { ...one, id: 'new', state: 'finished', repo: { ...chosen(dir), isRepo: false }, cwd: dir }];
  const r = s.report('today', { repo: all, live });
  assert.deepEqual(Object.fromEntries(r.rows.map(x => [x.name, [x.needs, x.working, x.finished, x.sessions, x.out]])), { shop: [1, 0, 0, 1, 1], clone: [0, 1, 0, 1, 5], code: [0, 0, 1, 1, 0] });
  addsUp(r);
});

/** Makes the history look like a version without worktrees left it: the same sums, and nothing about worktrees. */
function likeBefore(history) {
  history.db.exec('DELETE FROM trees; DELETE FROM steps');
  for (const { id, state } of history.db.prepare('SELECT id, state FROM files').all()) {
    const { old, ...st } = JSON.parse(state);
    if (st.repo) delete st.repo.tree;
    history.q.saveState.run(JSON.stringify(st), id);
  }
}

test('a history file of the version without worktrees gets the same lines after a second look, and its totals stay', t => {
  const { shop, blog, fix, red, dir } = shopWithTrees(), a = 'a.jsonl', logs = {
    [a]: [...turn(NOON, 'm1', out(1), at(shop)), ...turn(NOON + 2 * MIN, 'm2', out(10), at(fix)), claude(NOON + 3 * MIN, 'm2', { text: 'Done. More.', usage: out(15), ...at(fix) })],
    'a/subagents/agent-1.jsonl': turn(NOON + 2 * MIN, 'm3', out(100), at(red, { isSidechain: true })),
    'b.jsonl': [...turn(NOON, 'm1', out(1), at(shop)), ...turn(NOON + 5 * MIN, 'm4', out(1000), at(red))],                    // the first turn is a copy
    'c.jsonl': turn(NOON, 'm5', out(5), at(blog)),
  };
  const s = setup(t, logs), mine = { repo: chosen(shop) }, tables = h => ['trees', 'steps', 'usage', 'spans'].map(x => h.db.prepare(`SELECT * FROM ${x}`).all());
  const want = s.report('all', mine), saved = tables(s.history), states = () => s.history.db.prepare("SELECT state FROM files WHERE sid <> 'c' ORDER BY id").all().map(r => JSON.parse(r.state)), good = states();
  assert.deepEqual(outs(want), { 'Main folder': 1, 'shop-fix': 15, red: 1100 });

  const lookAgain = () => { for (const f of s.history.older(mine.repo.key)) for (const pos of s.history.again(f.file, s.repos, new core.Repos())) assert.ok(pos > 0); };
  likeBefore(s.history);
  const before = s.report('all', mine);
  assert.deepEqual([outs(before), before.total], [{ 'Main folder': 1116 }, want.total], 'until then everything is in the main folder');
  assert.deepEqual(s.history.older(mine.repo.key).map(f => path.basename(f.file)).sort(), ['a.jsonl', 'agent-1.jsonl', 'b.jsonl'], 'the blog has no worktrees');
  lookAgain();
  assert.deepEqual(tables(s.history), saved);
  assert.deepEqual(states(), good);
  assert.deepEqual(s.report('all', mine), want);
  assert.deepEqual(s.history.older(mine.repo.key), [], 'and only once');

  // New lines can come before the second look. They know their worktree already, so only the lines before them are looked at.
  const file = path.join(s.folder, 'projects', 'p', a), more = [...turn(NOON + 9 * MIN, 'm6', out(10_000), at(fix)), ...turn(NOON + 11 * MIN, 'm7', out(100_000), at(shop))];
  likeBefore(s.history);
  fs.appendFileSync(file, lines(more));
  s.read();
  assert.deepEqual(outs(s.report('all', mine)), { 'Main folder': 101_116, 'shop-fix': 10_000 });
  lookAgain();
  const now = s.report('all', mine), fresh = setup(t, { ...logs, [a]: [...logs[a], ...more] }).report('all', mine);
  assert.deepEqual([now.total, now.rows], [fresh.total, fresh.rows], 'the same as when all is read by this version');
  addsUp(now);
  assert.equal(fs.existsSync(dir), true);
});

test('what you can choose from: repos before folders, the last used first, without automatic runs and folders that are gone', t => {
  const { dir, shop, blog, fix } = shopWithTrees(), notes = path.join(tempDir(repoFree(__dirname)), 'notes');
  fs.mkdirSync(notes);
  const s = setup(t, {
    'a.jsonl': turn(NOON - 5 * HOUR, 'm1', out(1), at(shop)),
    'b.jsonl': turn(NOON - HOUR, 'm2', out(1), at(fix)),
    'c.jsonl': turn(NOON - 3 * HOUR, 'm3', out(1), at(blog)),
    'd.jsonl': [...turn(NOON - 4 * HOUR, 'm4', out(9), at(dir)), ...turn(NOON - 4 * HOUR + 5 * MIN, 'm5', out(1), at(blog))],
    'e.jsonl': turn(NOON, 'm6', out(1), at(notes)),
    'f.jsonl': turn(NOON, 'm7', out(1), at(path.join(tempDir(repoFree(__dirname)), 'gone', 'x'))),
    'g.jsonl': turn(NOON, 'm8', out(1), at(dir)),                                         // it only ever saw the folder that holds the repos
    'robot.jsonl': turn(NOON, 'm9', out(1), at(blog, { entrypoint: 'sdk-cli' })),
  });
  assert.deepEqual(s.history.list(s.repos), [{ ...chosen(shop), isRepo: true, many: false, repos: 0, sessions: 2, last: NOON - HOUR + MIN },
    { ...chosen(blog), isRepo: true, many: false, repos: 0, sessions: 2, last: NOON - 3 * HOUR + MIN }, { ...chosen(notes), isRepo: false, many: true, repos: 0, sessions: 1, last: NOON + MIN }]);
});

test('a folder with repos is offered when you started a session there, before the repos in it', t => {
  const { dir, shop, blog, web, clone, notes } = manyRepos(), other = tempDir(repoFree(__dirname)), books = repo(path.join(other, 'books')), robot = { entrypoint: 'sdk-cli' }, H = n => NOON - n * HOUR;
  const s = setup(t, {
    'a.jsonl': [...turn(H(5), 'm1', out(1), at(dir)), ...turn(H(5) + 5 * MIN, 'm2', out(1), at(shop))],
    'b.jsonl': turn(H(4), 'm3', out(1), at(blog)),
    'c.jsonl': turn(H(3), 'm4', out(1), at(clone)),
    'd.jsonl': turn(H(6), 'm5', out(1), at(web)),
    'e.jsonl': turn(H(2), 'm6', out(1), at(notes)),
    'f.jsonl': turn(H(1), 'm7', out(1), at(books)),
    // Only a script was started here, and nobody in the temporary folder.
    'g.jsonl': [...turn(H(1), 'm8', out(1), at(other, robot)), ...turn(H(1) + 5 * MIN, 'm9', out(1), at(books, robot))],
    'h.jsonl': turn(H(1), 'm10', out(1), at(path.dirname(path.dirname(clone)))),
  }, { a: dir, c: dir, g: other, h: path.dirname(path.dirname(clone)) });
  const list = () => s.history.list(new core.Repos()).map(r => [r.root, r.many, r.repos, r.sessions, r.last]);
  const before = [[books, false, 0, 1, H(1) + MIN], [dir, true, 3, 5, H(2) + MIN], [clone, false, 0, 1, H(3) + MIN], [blog, false, 0, 1, H(4) + MIN], [shop, false, 0, 1, H(5) + 6 * MIN], [web, false, 0, 1, H(6) + MIN], [notes, true, 0, 1, H(2) + MIN]];
  assert.deepEqual(list(), before);
  // A git repo that other repos lie in says so, and comes before them.
  repo(path.join(blog, 'tool'));
  s.put('i.jsonl', turn(NOON, 'm11', out(1), at(path.join(blog, 'tool'))));
  s.read();
  assert.deepEqual(list().slice(0, 3), [[dir, true, 4, 6, NOON + MIN], [blog, true, 1, 2, NOON + MIN], [path.join(blog, 'tool'), false, 0, 1, NOON + MIN]]);
});

test('the order of what you can choose: the last used first, and at the same moment a folder before what is in it', () => {
  const one = (key, last, repos = 0, isRepo = !repos) => ({ key, last, repos, isRepo });
  const want = [one('/new', 9), one('/x/code', 5, 2), one('/x/code/more', 5, 2), one('/a', 5), one('/x/code/shop', 5), one('/old', 4), one('/notes', 9, 0, false)];
  assert.deepEqual([...want].reverse().sort(inOrder).map(r => r.key), want.map(r => r.key));
});

test('a session belongs to a folder with many repos when it was started there, is in it, or did most in it', t => {
  const { dir, shop, blog, web, clone, old, all } = manyRepos(), is = (id, last, more) => s.history.belongs({ id, at: core.pathKey(last), ...more }, all);
  const s = setup(t, {
    'a.jsonl': [...turn(NOON, 'm1', out(60), at(shop)), ...turn(NOON + 5 * MIN, 'm2', out(60), at(blog)), ...turn(NOON + 9 * MIN, 'm3', out(100), at(clone))],
    'b.jsonl': [...turn(NOON, 'm4', out(100), at(old)), ...turn(NOON + 5 * MIN, 'm5', out(1), at(web))],
  }), file = id => path.join(s.folder, 'projects', logPath(`${id}.jsonl`, { b: dir }));
  assert.deepEqual([is('a', clone), is('b', web), is('b', old)], [true, true, false], 'two repos in it count together');
  assert.deepEqual([is('b', old, { file: file('b') }), is('b', old, { file: file('a') }), is('b', old, { cwd: dir }), is('b', old, { cwd: old })], [true, false, true, false]);
  assert.deepEqual([is('new', dir), is('new', path.join(dir, 'x')), is('new', `${dir}-old`)], [true, true, false]);
});

test('a session belongs to the repo it is in now, and to the one where it did most', t => {
  const { dir, shop, blog, fix } = shopWithTrees(), is = (id, last) => [shop, blog].map(r => s.history.belongs({ id, at: core.pathKey(last) }, chosen(r)));
  const s = setup(t, {
    'a.jsonl': [...turn(NOON, 'm1', out(100), at(fix)), ...turn(NOON + 5 * MIN, 'm2', out(1), at(blog))],
    'b.jsonl': [...turn(NOON, 'm3', out(100), at(dir)), ...turn(NOON + 5 * MIN, 'm4', out(1), at(blog))],
  });
  assert.deepEqual([is('a', blog), is('a', shop), is('a', dir)], [[true, true], [true, false], [true, false]]);
  assert.deepEqual([is('b', blog), is('b', dir)], [[false, true], [false, true]]);
  assert.deepEqual([is('new', shop), is('new', dir), is('new', fix)], [[true, false], [false, false], [true, false]], 'nothing is known about it yet');
});

test('the four counts, and automatic runs are kept apart', t => {
  const s = setup(t, { 'a.jsonl': turn(NOON, 'm1', { output_tokens: M }), 'b.jsonl': turn(NOON, 'm2', {}), 'c.jsonl': turn(NOON, 'm3', {}), 'robot.jsonl': turn(NOON, 'm4', { output_tokens: M }, { entrypoint: 'sdk-cli' }) });
  const repo = { ...SHOP, isRepo: false }, tree = { key: core.pathKey(place('work/shop-new')), name: 'shop-new', root: place('work/shop-new') };
  const live = [['a', 'needs'], ['b', 'working'], ['new', 'stuck'], ['c', 'finished']].map(([id, state]) => ({ id, state, repo, tree: null, auto: false, since: NOON }));
  const r = s.report('today', { live });
  assert.equal(r.rows.length, 1);
  const { needs, working, stuck, finished, sessions, cost } = r.rows[0];
  assert.deepEqual({ needs, working, stuck, finished, sessions, cost }, { needs: 1, working: 1, stuck: 1, finished: 1, sessions: 3, cost: 20 });
  assert.deepEqual([r.autoRuns.sessions, r.autoRuns.cost, r.autoRuns.included], [1, 20, false]);
  const both = s.report('today', { live, auto: true });
  assert.deepEqual([both.total.sessions, both.total.cost], [4, 40]);
  // A session that just started in a new worktree gets its own line at once.
  const next = s.report('today', { live: [...live, { ...live[1], id: 'newer', tree }] });
  assert.deepEqual(next.rows.map(x => [x.name, x.root, x.working]), [['Main folder', SHOP.root, 1], ['shop-new', tree.root, 1]]);
  assert.equal(next.total.working, 2);
});

test('the CSV is safe to open in Excel', () => {
  const row = { name: '=HYPERLINK("http://x")', root: 'D:\\a, b', needs: 1, working: 0, stuck: 0, finished: 2, sessions: 3, ms: 90 * MIN, tin: 1, w5: 2, w1: 3, read: 4, out: 5, tokens: 15, cost: 1.239 };
  const csv = toCsv({ rows: [row], total: { ...row, name: 'Total', root: '' } });
  const [head, first, total] = csv.split('\r\n');
  assert.ok(head.startsWith('\ufeffWorktree,Folder,Needs you now') && head.includes('not your bill'));
  assert.equal(first, '"\'=HYPERLINK(""http://x"")","D:\\a, b",1,0,0,2,3,1.50,1,5,4,5,15,1.24');
  assert.ok(total.startsWith('Total,,1,'));
});

test('a damaged history file is kept, and the Claude folder is never changed', t => {
  const s = setup(t, { 'a.jsonl': turn(NOON, 'm1', { output_tokens: 1 }), 'broken.jsonl': '{"type":"assistant","message":{"id":"x","usage":{}}\nnot json\n' });
  const before = snapshot(s.folder);
  s.read();
  s.report();
  assert.deepEqual(snapshot(s.folder), before);
  const file = path.join(s.dir, 'other', 'history.db');
  write(file, 'this is not a database, but it could still be precious to somebody');
  const quiet = console.error;
  console.error = () => {};
  try { new History(file).close(); } finally { console.error = quiet; }
  const kept = fs.readdirSync(path.dirname(file)).filter(n => n.includes('.damaged-'));
  assert.equal(kept.length, 1);
  assert.match(fs.readFileSync(path.join(path.dirname(file), kept[0]), 'utf8'), /precious/);
});

test('the chart has one bar an hour today, a day for a week, a month for all, and work is split over them', t => {
  const ten50 = NOON - HOUR - 10 * MIN;        // 10:50
  const s = setup(t, {
    'a.jsonl': [you(ten50, 'go'), claude(ten50 + 5 * MIN, 'm1', { tools: [['t1', 'Bash', { command: 'x' }]], usage: { output_tokens: 100 } }), result(ten50 + 10 * MIN, 't1'),
      claude(ten50 + 15 * MIN, 'm2', { tools: [['t2', 'Bash', { command: 'y' }]] }), result(ten50 + 20 * MIN, 't2'), claude(ten50 + 22 * MIN, 'm3', { text: 'ok' })],
  });
  const today = s.report('today');
  assert.equal(today.series.unit, 'hour');
  assert.equal(today.series.t0.length, 24);
  assert.deepEqual([today.total.series.ms[10], today.total.series.ms[11], today.total.series.ms.reduce((a, b) => a + b)], [10 * MIN, 12 * MIN, today.total.ms]);
  assert.deepEqual(today.rows[0].series.ms[11], 12 * MIN);
  assert.equal(today.total.series.cost, undefined, 'the cost is only known by the day');
  const week = s.report('7d');
  assert.deepEqual([week.series.unit, week.series.t0.length, dayOf(week.series.t0[6])], ['day', 7, dayOf(NOON)]);
  assert.deepEqual([week.total.series.ms[6], week.total.series.cost[6], week.total.series.tokens[6]], [22 * MIN, week.total.cost, 100]);
  const all = s.report('all');
  assert.deepEqual([all.series.unit, all.series.t0.length, dayOf(all.series.t0[0])], ['month', 1, '2026-12-01']);
  assert.equal(all.total.series.ms[0], 22 * MIN);
});

test('the history thread answers report questions, and says so when it has stopped', async t => {
  const s = setup(t, { 'a.jsonl': turn(NOON, 'm1', { output_tokens: 5 }) });
  let ready;
  const read = new Promise(r => { ready = r; });
  const worker = startWorker({ dbFile: path.join(s.dir, 'data', 'history.db'), folders: [s.folder], onProgress: p => { if (!p.reading) ready(); } });
  t.after(() => worker.terminate());
  await read;
  const live = [{ id: 'x', state: 'working', since: NOON, repo: SHOP, tree: null, auto: false }];
  const r = await worker.ask('report', { repo: SHOP, range: 'all', now: NOON + HOUR, live });
  assert.deepEqual([r.total.sessions, r.total.out, r.total.working, r.series.unit], [1, 5, 1, 'month']);
  assert.deepEqual(await worker.ask('list'), [], 'that folder is not there');
  await assert.rejects(worker.ask('report', { repo: SHOP, live: 5 }), 'a bad question is answered with an error, not silence');
  assert.equal(worker.alive, true);
  await worker.terminate();
  assert.equal(worker.alive, false);
  await assert.rejects(worker.ask('report', {}), /stopped/);
});

test('the history thread reads a new Claude folder at once', { timeout: 20_000 }, async t => {
  const s = setup(t, { 'a.jsonl': turn(NOON, 'm1', out(5)) });
  let rest;
  const resting = new Promise(r => { rest = r; });
  const worker = startWorker({ dbFile: path.join(s.dir, 'data', 'new.db'), folders: [], onProgress: p => { if (!p.reading) rest(); } });
  t.after(() => worker.terminate());
  const sum = async () => (await worker.ask('report', { repo: SHOP, range: 'all', now: NOON + HOUR })).total.out;
  await resting;
  assert.equal(await sum(), 0);
  worker.postMessage({ folders: [s.folder] });
  for (const end = Date.now() + 8000; Date.now() < end && !(await sum());) await new Promise(r => setTimeout(r, 50));
  assert.equal(await sum(), 5, 'not only after its next pause of half a minute');
});

test('the history thread looks at older logs again once a repo is chosen, and says how far it is', { timeout: 30_000 }, async t => {
  const { shop, fix, blog } = shopWithTrees(), other = worktree(blog, 'new', path.join(tempDir(repoFree(__dirname)), 'blog-new'));
  const s = setup(t, { 'a.jsonl': turn(NOON, 'm1', out(5), at(fix)), 'b.jsonl': turn(NOON, 'm2', out(7), at(other)) }), args = root => ({ repo: chosen(root), range: 'all', now: NOON + HOUR });
  likeBefore(s.history);
  const seen = [];
  let tell = () => {};
  const worker = startWorker({ dbFile: path.join(s.dir, 'data', 'history.db'), folders: [s.folder], onProgress: p => { seen.push(p.sorting); tell(p); } });
  t.after(() => worker.terminate());
  const next = ok => new Promise(r => { tell = p => { if (ok(p)) r(); }; });
  await next(p => !p.reading);
  assert.deepEqual(outs(await worker.ask('report', args(shop))), { 'Main folder': 5 }, 'not before a repo is chosen, so that the first question gets a quick answer');
  assert.ok(seen.every(x => x === null));
  worker.postMessage({ follow: core.pathKey(shop) });
  await next(p => p.sorting !== null);
  await next(p => p.sorting === null);
  assert.deepEqual(outs(await worker.ask('report', args(shop))), { 'shop-fix': 5 });
  for (let i = 0; i < 100 && s.history.older('').length; i++) await new Promise(r => setTimeout(r, 20));
  assert.deepEqual(outs(await worker.ask('report', args(blog))), { 'blog-new': 7 }, 'then the logs of the other repos, for when you change');
});

test('All repos: a line for each repo, worktrees under their main repo, also deleted ones, and a parent folder under the repo of the session', t => {
  const dir = tempDir(repoFree(__dirname));
  const shop = path.join(dir, 'shop'), blog = path.join(dir, 'blog'), wt = path.join(dir, 'shop-fix'), gone = path.join(dir, 'gone'), gone2 = path.join(dir, 'gone2');
  for (const r of [shop, blog]) write(path.join(r, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(shop, '.git', 'worktrees', 'fix', 'HEAD'), 'ref: refs/heads/fix\n');
  write(path.join(wt, '.git'), `gitdir: ${path.join(shop, '.git', 'worktrees', 'fix')}\n`);
  const at = cwd => ({ cwd });
  const s = setup(t, {
    'a.jsonl': turn(NOON, 'm1', { output_tokens: 1 }, at(shop)),
    'b.jsonl': turn(NOON, 'm2', { output_tokens: 10 }, at(path.join(wt, 'src'))),
    'c.jsonl': turn(NOON, 'm3', { output_tokens: 100 }, at(path.join(gone, 'src'))),
    'd.jsonl': [you(NOON, 'x', at(shop)), claude(NOON, 'm4', { ...at(shop), tools: [['t1', 'Bash', { command: `git worktree add "${gone}" main` }], ['t2', 'Bash', { command: `git -C "${gone}" worktree add "${gone2}"` }]], usage: { output_tokens: 1000 } })],
    'e.jsonl': turn(NOON, 'm5', { output_tokens: 10_000 }, at(gone2)),
    'f.jsonl': [...turn(NOON, 'm6', { output_tokens: 7 }, at(dir)), ...turn(NOON + 2 * MIN, 'm7', { output_tokens: 1 }, at(blog))],
  });
  const rows = Object.fromEntries(s.report('all', { repo: { key: '*', name: 'All repos', root: '', many: true, all: true } }).rows.map(r => [r.name, r.out]));
  assert.deepEqual(rows, { shop: 11_111, blog: 8 });
});

test('a plan limit split by model: only its window, a copied message once, scripts too, and the same after filling an old history', t => {
  const opus = (at, id) => turn(at, id, { output_tokens: K });                                         // $0.02
  const sonnet = (at, id) => turn(at, id, { output_tokens: K }, { entrypoint: 'sdk-ts' }).map(e => (e.message ? { ...e, message: { ...e.message, model: 'claude-sonnet-5-6' } } : e));   // $0.01
  const s = setup(t, { 'a.jsonl': [...opus(NOON - 6 * HOUR, 'm0'), ...opus(NOON, 'm1')], 'b.jsonl': opus(NOON, 'm1'), 'c.jsonl': sonnet(NOON + 10 * MIN, 'm2') });
  const split = () => splitPercent(s.history.models([s.folder], NOON + HOUR - 5 * HOUR, NOON + HOUR), 45);
  assert.deepEqual(split(), [{ model: 'Opus 5.6', tokens: K, percent: 30 }, { model: 'Sonnet 5.6', tokens: K, percent: 15 }]);
  assert.deepEqual(s.history.models([path.join(s.dir, 'other')], 0, NOON + HOUR), [], 'another account folder sees none of it');
  assert.deepEqual(splitPercent([{ model: 'claude-opus-5-6', cost: 1 }, { model: 'claude-haiku-5-5', cost: 1 }, { model: 'claude-future-9', cost: null }], 45),
    [{ model: 'Opus 5.6', tokens: 0, percent: 23 }, { model: 'Haiku 5.5', tokens: 0, percent: 22 }, { model: 'Future 9', tokens: 0, percent: null }], 'the parts add up; no price, no part');

  // A history from before the slots table: filled once from what was read, and what comes after is added by reading, not twice.
  const total = s.report().total;
  s.history.db.exec('DELETE FROM slots');
  fs.appendFileSync(path.join(s.folder, 'projects', 'p', 'a.jsonl'), lines(opus(NOON + 20 * MIN, 'm3')));
  s.history.transaction(() => s.history.fillSlots(core.listLogs([s.folder]), 0));
  assert.deepEqual(split(), [{ model: 'Opus 5.6', tokens: K, percent: 30 }, { model: 'Sonnet 5.6', tokens: K, percent: 15 }]);
  s.read();
  assert.deepEqual(split(), [{ model: 'Opus 5.6', tokens: 2 * K, percent: 36 }, { model: 'Sonnet 5.6', tokens: K, percent: 9 }]);
  assert.equal(s.report().total.out, total.out + K, 'the report counts as before');
});
