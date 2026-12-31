'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../core.js');
const { Follow, belongsTo } = require('../follow.js');
const { repoFree, tempDir, write, place, repo, worktree, logPath } = require('./helpers.js');

const WIN = process.platform === 'win32';
const rule = (root, many = true) => belongsTo({ key: core.pathKey(root), root, many });
const log = (start, folder = place('home/.claude')) => ({ file: path.join(folder, 'projects', logPath('a.jsonl', { a: start })) });

test('a folder has everything inside it, but not a folder next to it that begins with the same letters', () => {
  const key = p => core.pathKey(place(p)), many = rule(place('work/code')), one = rule(place('work/code'), false);
  for (const p of ['work/code', 'work/code/shop', 'work/code/a/b/shop']) assert.equal(many.has(key(p)), true, p);
  for (const p of ['work/code-old', 'work/code-old/shop', 'work/cod', 'work', 'other/code']) assert.equal(many.has(key(p)), false, p);
  assert.equal(many.has(''), false, 'work in a place that nobody knows');
  assert.deepEqual([one.has(key('work/code')), one.has(key('work/code/shop'))], [true, false], 'one repo is only itself: its worktrees have its key');
});

test('the root of a drive has the whole drive', () => {
  const { has, began } = rule(WIN ? 'D:\\' : '/'), key = WIN ? 'd:' : '';
  assert.deepEqual([has(key || '/'), has(`${key}/work`), has(`${key}/work/shop`), has(WIN ? 'e:/work' : '')], [true, true, true, false]);
  assert.deepEqual([began(log(WIN ? 'D:\\' : '/')), began(log(place('work'))), began({})], [true, false, false]);
});

test('a session was started in a folder when the place of its log says so, or its status file', () => {
  const root = place('Work/my code'), { began } = rule(root);
  assert.deepEqual([root, `${root}-old`, path.join(root, 'shop'), place('Work')].map(d => began(log(d))), [true, false, false, false]);
  assert.deepEqual([{ cwd: root }, { cwd: path.join(root, 'shop') }, { cwd: '' }, { ...log(place('Work')), cwd: root }].map(began), [true, false, false, true]);
  assert.deepEqual([began(log(root.toLowerCase())), began({ cwd: root.toLowerCase() })], [WIN, WIN], 'capitals only count on Linux');
  assert.deepEqual([rule(root, false).began(log(root)), rule(root, false).began({ cwd: root })], [false, false], 'in one repo only the work counts');
  const deep = path.join(root, 'x'.repeat(200)), cut = path.basename(path.dirname(log(deep).file)).slice(0, 200);
  assert.deepEqual([`${cut}-1k2m3n`, cut.slice(0, 199)].map(d => rule(deep).began({ file: path.join('projects', d, 's.jsonl') })), [true, false], 'Claude cuts a long name and adds a code');
});

test('which repos lie in a folder: not worktrees, and not submodules', () => {
  const dir = tempDir(repoFree(__dirname)), shop = repo(path.join(dir, 'shop')), names = d => new core.Repos().reposIn(d).map(r => r.name).sort();
  repo(path.join(dir, 'blog'));
  worktree(shop, 'fix', path.join(dir, 'shop-fix'));
  worktree(repo(path.join(tempDir(repoFree(__dirname)), 'far')), 'new', path.join(dir, 'far-new'));
  write(path.join(dir, 'broken', '.git'), 'nonsense');
  fs.mkdirSync(path.join(dir, 'notes'));
  assert.deepEqual(names(dir), ['blog', 'shop']);
  // In a repo: a worktree of its own, a submodule the way git makes it, and one that was a repo there before.
  worktree(shop, 'red', path.join(shop, 'red'));
  write(path.join(shop, '.git', 'modules', 'lib', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(shop, 'lib', '.git'), 'gitdir: ../.git/modules/lib\n');
  assert.deepEqual(names(shop), []);
  repo(path.join(shop, 'Theme'));
  assert.deepEqual(names(shop), ['Theme']);
  write(path.join(shop, '.gitmodules'), '[submodule "theme"]\n\tpath = Theme\n\turl = ../theme.git\n');
  assert.deepEqual(names(shop), []);
  repo(path.join(shop, 'tool'));
  assert.deepEqual(names(shop), ['tool']);
});

test('what is remembered: a folder or one repo, and a repo with other repos in it is like a folder', () => {
  const dataDir = tempDir(), shop = repo(path.join(tempDir(repoFree(__dirname)), 'shop')), now = () => new Follow(dataDir, new core.Repos()).repo;
  const save = (root, isRepo) => new Follow(dataDir, new core.Repos()).save({ key: core.pathKey(root), name: path.basename(root), root, isRepo });
  assert.equal(now(), null);
  save(shop, true);
  assert.deepEqual(now(), { key: core.pathKey(shop), name: 'shop', root: shop, many: false });
  repo(path.join(shop, 'tool'));
  assert.equal(now().many, true);
  // Its drive can be missing for a while.
  for (const isRepo of [true, false]) { save(place('not/there/code'), isRepo); assert.equal(now().many, !isRepo); }
});

test('a typed folder is meant as it is when repos lie in it, at any depth and also inside another repo', () => {
  const dir = tempDir(repoFree(__dirname)), shop = repo(path.join(dir, 'shop')), web = repo(path.join(dir, 'clients', 'acme', 'apps', 'web')), follow = new Follow(tempDir(), new core.Repos());
  const mkdir = (...p) => { const d = path.join(dir, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
  const typed = (d, listed = [shop, web]) => { const r = follow.typed(d, listed.map(x => ({ key: core.pathKey(x) }))); return [r.root, r.name, r.isRepo]; };
  assert.deepEqual(typed(dir), [dir, path.basename(dir), false]);
  assert.deepEqual(typed(path.join(dir, 'clients', 'acme')), [path.join(dir, 'clients', 'acme'), 'acme', false]);
  assert.deepEqual(typed(mkdir('runs', '2026')), [path.join(dir, 'runs'), 'runs', false], 'without repos it is the folder that its work is kept under');
  repo(path.join(shop, 'extra', 'tool'));
  assert.deepEqual(typed(path.join(shop, 'extra')), [path.join(shop, 'extra'), 'extra', false]);
  assert.deepEqual(typed(mkdir('shop', 'src')), [shop, 'shop', true]);
  const top = path.parse(dir).root;
  assert.deepEqual(typed(top), [top, top, false], 'a whole drive');
});
