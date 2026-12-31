'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../core.js');
const { repoFree, tempDir, write, place, you, claude, result, apiError, title, lines, repo, worktree, snapshot } = require('./helpers.js');

const WIN = process.platform === 'win32';
const MIN = 60_000;
const NOON = new Date(2026, 11, 24, 12, 0, 0).getTime();
const parse = o => core.parseEntry(Buffer.from(JSON.stringify(o)));

// ---------------------------------------------------------------- the state of a session

/** A SessionLog filled with these log lines. */
function logOf(t, list) {
  const log = new core.SessionLog(write(path.join(tempDir(), 's.jsonl'), lines(list)));
  assert.equal(log.update(), true);
  return log;
}
const decide = (log, status, more = {}, now = NOON) => core.decide({ status, statusAt: NOON - 2 * MIN, log, ...more }, now);

test('working: busy with news in the last 10 minutes, and it says what it is doing', t => {
  const log = logOf(t, [you(NOON - 3 * MIN, 'build it'), claude(NOON - 2 * MIN, 'm1', { tools: [['t1', 'Bash', { command: 'cd "D:/work/shop" && npm test' }]] })]);
  const d = decide(log, 'busy');
  assert.equal(d.state, 'working');
  assert.equal(d.text, 'Running npm test');
  assert.equal(d.since, NOON - 2 * MIN);
});

test('possibly stuck: busy, but silent for 10 minutes', t => {
  const log = logOf(t, [you(NOON - 30 * MIN, 'build it'), claude(NOON - 11 * MIN, 'm1', { tools: [['t1', 'Bash', { command: 'npm test', description: 'Run the tests' }]] })]);
  const d = decide(log, 'busy', { statusAt: NOON - 30 * MIN });
  assert.equal(d.state, 'stuck');
  assert.equal(d.text, 'Run the tests');
  assert.equal(d.since, NOON - 11 * MIN);
  assert.equal(decide(log, 'busy', { statusAt: NOON - 30 * MIN }, NOON - 2 * MIN).state, 'working', 'one minute less is not stuck');
  assert.equal(decide(log, 'busy', { statusAt: NOON - 30 * MIN, helpersAt: NOON - MIN }).state, 'working', 'a busy helper agent counts as activity');
});

test('needs you: a question, also when the status still says busy', t => {
  const input = { questions: [{ question: 'Which colour?', header: 'Colour', multiSelect: false, options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] }] };
  const log = logOf(t, [you(NOON - 60 * MIN, 'paint it'), claude(NOON - 50 * MIN, 'm1', { tools: [['t1', 'AskUserQuestion', input]] })]);
  for (const status of ['busy', 'waiting']) {
    const d = decide(log, status, { waitingFor: 'input needed' });
    assert.deepEqual([d.state, d.why, d.text, d.options], ['needs', 'question', 'Which colour?', ['Red', 'Blue']]);
  }
  assert.notEqual(decide(log, 'idle').why, 'question', 'the question is gone when the turn is over');
});

test('needs you: a plan to approve', t => {
  const log = logOf(t, [you(NOON, 'plan it'), claude(NOON, 'm1', { tools: [['t1', 'ExitPlanMode', { plan: '# Move the shop\n\nFirst the database' }]] })]);
  const d = decide(log, 'waiting', { waitingFor: 'dialog open' });
  assert.deepEqual([d.state, d.why, d.text], ['needs', 'plan', 'Move the shop: First the database']);
});

test('needs you: permission shows the real command, not its description', t => {
  const log = logOf(t, [you(NOON, 'clean up'), claude(NOON, 'm1', { tools: [['t1', 'Bash', { command: 'rm -rf build && npm run build', description: 'Build again' }]] })]);
  const d = decide(log, 'waiting', { waitingFor: 'permission prompt' });
  assert.deepEqual([d.state, d.why, d.verb, d.text, d.code], ['needs', 'permission', 'Run', 'rm -rf build && npm run build', true]);
  assert.equal(decide(log, 'waiting', { waitingFor: 'something new' }).state, 'needs', 'an unknown reason still needs you');
  assert.equal(decide(null, 'waiting', { waitingFor: 'permission prompt' }).state, 'needs', 'also without a log');
});

test('needs you: permission for a command of a helper agent', t => {
  const log = logOf(t, [you(NOON, 'go'), claude(NOON, 'm1', { tools: [['t1', 'Agent', { description: 'Check prices' }]] })]);
  const helperTool = { id: 'x', name: 'Bash', input: { command: 'curl example.com' } };
  assert.equal(decide(log, 'waiting', { waitingFor: 'permission prompt', helperTool }).text, 'curl example.com');
});

test('needs you: ended with a question, or stopped on an error', t => {
  const asked = logOf(t, [you(NOON - 5 * MIN, 'go'), claude(NOON - 4 * MIN, 'm1', { text: 'All done.\n\nShall I publish it?' })]);
  assert.deepEqual([decide(asked, 'idle').state, decide(asked, 'idle').text, decide(asked, 'idle').since], ['needs', 'Shall I publish it?', NOON - 4 * MIN]);
  const failed = logOf(t, [you(NOON - 5 * MIN, 'go'), apiError(NOON - 4 * MIN, 'You have hit your limit')]);
  assert.deepEqual([decide(failed, 'idle').state, decide(failed, 'idle').why, decide(failed, 'idle').text], ['needs', 'error', 'You have hit your limit']);
});

test('finished today, or quiet when that was before today', t => {
  const log = logOf(t, [you(NOON - 5 * MIN, 'go'), claude(NOON - 4 * MIN, 'm1', { text: 'All done.' })]);
  assert.deepEqual([decide(log, 'idle').state, decide(log, 'idle').since], ['finished', NOON - 4 * MIN]);
  assert.equal(decide(log, 'idle', {}, NOON + 24 * 60 * MIN).state, 'quiet');
  const fresh = new core.SessionLog('nowhere.jsonl');
  assert.equal(decide(fresh, 'idle').state, 'quiet', 'a new session without any request is not finished');
});

test('finished: you stopped it, so a question before that does not matter', t => {
  const log = logOf(t, [you(NOON - 9 * MIN, 'go'), claude(NOON - 8 * MIN, 'm1', { text: 'Is that right?' }), you(NOON - 7 * MIN, 'yes'),
    you(NOON - 6 * MIN, '[Request interrupted by user]')]);
  const d = decide(log, 'idle');
  assert.deepEqual([d.state, d.why, d.text], ['finished', 'stopped', 'You stopped it']);
});

test('a background command: working at first, finished with a note after 10 quiet minutes', t => {
  const log = logOf(t, [you(NOON - 5 * MIN, 'go'), claude(NOON - 4 * MIN, 'm1', { text: 'The build is running.' })]);
  assert.equal(decide(log, 'shell').state, 'working');
  const later = decide(log, 'shell', {}, NOON + 20 * MIN);
  assert.deepEqual([later.state, later.text], ['finished', 'A background command is still running']);
});

test('without a status, the log decides', t => {
  const open = logOf(t, [you(NOON - MIN, 'go'), claude(NOON - MIN, 'm1', { tools: [['t1', 'Read', { file_path: 'D:\\work\\shop\\a.js' }]] })]);
  assert.deepEqual([decide(open, undefined, { statusAt: 0 }).state, decide(open, undefined).text], ['working', 'Reading a.js']);
  const done = logOf(t, [you(NOON - MIN, 'go'), claude(NOON - MIN, 'm1', { text: 'Done.' })]);
  assert.equal(decide(done, undefined, { statusAt: 0 }).state, 'finished');
});

// ---------------------------------------------------------------- questions

test('finds real questions at the end of a reply', () => {
  const yes = {
    'Done.\n\nShall I send it now?': 'Shall I send it now?',
    '**Want me to do it?** 🙂': 'Want me to do it? 🙂',
    'Shall I go on? I would start with the tests.': 'Shall I go on? I would start with the tests.',
    'Two shops are left. Shall I also change the prices there? It takes a minute.': 'Shall I also change the prices there?',
    'Please confirm the date and I will book it.': 'Please confirm the date and I will book it.',
    'Nothing is waiting on you there, but the merge is waiting on you.': 'Nothing is waiting on you there, but the merge is waiting on you.',
    'Should I answer him "are you ok?"': 'Should I answer him "are you ok?"',
    'Can I use `a?.b` here?': 'Can I use `a?.b` here?'.replace(/`/g, ''),
    'これでいいですか？': 'これでいいですか？',
    'Tests pass. Should I change app.js so that it uses port 4317?': 'Should I change app.js so that it uses port 4317?',
    'All is done. Do you want version 2.1.358, e.g. the one from today?': 'Do you want version 2.1.358, e.g. the one from today?',
  };
  for (const [reply, text] of Object.entries(yes)) assert.equal((core.findQuestion(reply) || {}).text, text, reply);
});

test('finds the choices that come with a question', () => {
  assert.deepEqual(core.findQuestion('Which one do you want?\n1. Red\n2. Blue'), { text: 'Which one do you want?', options: ['Red', 'Blue'] });
  assert.deepEqual(core.findQuestion('Shall I switch?\n\nOptions: A) Yes (recommended) | B) No, stay'), { text: 'Shall I switch?', options: ['Yes (recommended)', 'No, stay'] });
});

test('knows which questions can be answered with Yes or No', () => {
  for (const q of ['Should I go on?', 'Want me to do it? 🙂', 'Store 5: do you want them held?', 'Two shops are left. Shall I also change the prices there?', 'Would you like me to start?', 'Ready to merge?']) assert.equal(core.isYesNo(q), true, q);
  for (const q of ['Red or blue?', 'Do you want red or blue?', 'Which one do you want?', 'Should I ask who wrote it?', 'Can you send me the file?', 'What next?', 'Please confirm the date and I will book it.', '']) assert.equal(core.isYesNo(q), false, q);
});

test('does not see a question where there is none', () => {
  for (const reply of ['', 'All 12 tests pass.', 'Tomorrow, ask me "did it finish?" and I will check.', 'Use `a?.b` here. It is safer.', 'See https://example.com/a?b=c?',
    'Why did it fail? The cache was stale.', 'Both builds are still running, and nothing else is waiting on you.', 'Nothing is waiting on you right now.', '```js\na ? b : c?\n```', 'I asked: is it safe? It was, so I merged it.\n\n| a | b? |\n|---|---|\n\nEverything is on main now, the site is live, and the old server is switched off. The next backup runs tonight at two, and it will take about ten minutes for all of it to finish and be copied over.']) {
    assert.equal(core.findQuestion(reply), null, reply);
  }
});

// ---------------------------------------------------------------- log lines

test('what you typed is found without the notes around it', () => {
  assert.equal(core.cleanPrompt('<ide_opened_file>The user opened a.js</ide_opened_file>\nfix the bug<system-reminder>x</system-reminder>'), 'fix the bug');
  assert.equal(core.cleanPrompt('<command-message>ship is running</command-message>\n<command-name>/ship</command-name>\n<command-args>now</command-args>'), '/ship now');
  assert.equal(core.cleanPrompt('<command-name>/clear</command-name><command-args></command-args>'), '');
  assert.equal(core.cleanPrompt('<bash-input>git status</bash-input>'), '! git status');
  assert.equal(core.cleanPrompt('<task-notification>done</task-notification>'), '');
  // A reply from the dashboard comes in through a hook, and is still something you said.
  const note = (text, kind = 'task-notification') => core.parseEntry(Buffer.from(JSON.stringify({ type: 'user', timestamp: '2026-12-28T15:22:11.404Z', origin: { kind }, message: { role: 'user', content: text } })));
  const reply = `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\nStop hook blocking error from command "Stop": ${core.FROM_YOU}\n\nred,\nplease\n</system-reminder>`;
  assert.deepEqual([note(reply).human, note(reply).trigger], ['red,\nplease', true]);
  assert.deepEqual([note('<task-notification>done</task-notification>').human, note('<task-notification>done</task-notification>').trigger], [null, true]);
});

test('only what you typed is a request, but other things can start a turn', () => {
  assert.equal(parse(you(NOON, 'hello')).human, 'hello');
  assert.equal(parse({ ...you(NOON, 'x'), isMeta: true }).human, null);
  assert.equal(parse({ ...you(NOON, 'x'), isCompactSummary: true }).human, null);
  const helperDone = parse({ ...you(NOON, '<task-notification>x</task-notification>'), origin: { kind: 'task-notification' } });
  assert.deepEqual([helperDone.human, helperDone.trigger], [null, true]);
  const own = parse(you(NOON, '<bash-input>dir</bash-input>'));
  assert.deepEqual([own.human, own.trigger], ['! dir', false]);
});

test('a very large tool result is read without parsing all of it', () => {
  const big = result(NOON, 'tool-1', 'é"type":"assistant" '.repeat(9000), { cwd: 'D:\\wörk\\shop' });
  const e = parse(big);
  assert.deepEqual([e.type, e.results, e.ts, e.cwd, e.via], ['user', ['tool-1'], NOON, 'D:\\wörk\\shop', 'cli']);
});

test('broken or unknown lines are skipped', () => {
  for (const s of ['', '{', 'null', '{"type":"assistant"', '{"type":"assistant","message":null}', '{"type":"something-new","x":1,"y":"........."}']) assert.equal(core.parseEntry(Buffer.from(s)), null, s);
});

test('a log is followed as it grows, a half-written line is read later, and a replaced file is read again', t => {
  const file = write(path.join(tempDir(), 's.jsonl'), lines([title('My shop'), you(NOON, 'first'), claude(NOON + 1, 'm1', { text: 'One.' })]));
  const log = new core.SessionLog(file);
  log.update();
  assert.deepEqual([log.title, log.prompt.text, log.finalText, log.turnOpen], ['My shop', 'first', 'One.', false]);
  const next = JSON.stringify(you(NOON + 2, 'second'));
  fs.appendFileSync(file, next.slice(0, 50));
  log.update();
  assert.equal(log.prompt.text, 'first');
  fs.appendFileSync(file, `${next.slice(50)}\n`);
  log.update();
  assert.deepEqual([log.prompt.text, log.turnOpen, log.finalText], ['second', true, '']);
  fs.writeFileSync(file, lines([you(NOON, 'new')]));
  log.update();
  assert.deepEqual([log.prompt.text, log.reply], ['new', null]);
  fs.rmSync(file);
  assert.equal(log.update(), false);
});

test('details: your last request is found even when it is far back in a long log', t => {
  const filler = Array.from({ length: 700 }, (_, i) => result(NOON + i, `t${i}`, 'x'.repeat(4000)));
  const file = write(path.join(tempDir(), 's.jsonl'), lines([you(NOON - 1, 'the request'), ...filler, title('T'), claude(NOON + 999, 'm', { text: 'The reply' })]));
  const log = new core.SessionLog(file);
  log.update();
  assert.equal(log.prompt, null, 'not needed for the board');
  const d = core.readDetail(file, null, log);
  assert.deepEqual([d.request.text, d.reply.text, d.error], ['the request', 'The reply', null]);
});

// ---------------------------------------------------------------- repos

test('a worktree counts under its main repo but keeps its own branch, also after it is deleted', t => {
  const dir = tempDir(), main = repo(path.join(dir, 'shop')), wt = worktree(main, 'fix', path.join(dir, 'shop-fix'), 'fix/price');
  const repos = new core.Repos();
  const a = repos.resolve(path.join(main, 'src')), b = repos.resolve(wt);
  assert.deepEqual([a.name, b.name, a.key === b.key], ['shop', 'shop', true]);
  assert.deepEqual([repos.branch(a), repos.branch(b)], ['main', 'fix/price']);
  assert.deepEqual([a.tree, b.tree], [null, { key: core.pathKey(wt), name: 'shop-fix', root: wt }], 'and it is known which worktree it is');
  fs.rmSync(wt, { recursive: true });
  assert.equal(new core.Repos().find(main).name, 'shop');
  const later = new core.Repos();
  later.find(main);
  const gone = later.find(path.join(wt, 'src'));
  assert.deepEqual([gone.key, gone.tree.name], [a.key, 'shop-fix'], 'the main repo still lists it');
});

test('worktrees in all kinds of places belong to their repo', () => {
  const dir = tempDir(repoFree(__dirname)), shop = repo(path.join(dir, 'shop')), repos = new core.Repos();         // not in the temporary folder: that is a special case in core.js
  const is = (r, name, at) => assert.deepEqual([r.name, r.root, r.isRepo, r.tree && [r.tree.name, r.tree.root]], ['shop', shop, true, name && [name, at]]);
  // Inside the repo, where Claude Code makes them: there, and deleted. Then even git does not have to know it.
  const inside = worktree(shop, 'red', path.join(shop, '.claude', 'worktrees', 'red'));
  is(repos.resolve(path.join(inside, 'src')), 'red', inside);
  const gone = path.join(shop, '.claude', 'worktrees', 'blue');
  is(repos.resolve(path.join(gone, 'src')), 'blue', gone);
  is(repos.resolve(path.join(shop, 'src')), null);
  // Some tools call every worktree folder like the repo. Then the folder above it tells them apart.
  const same = worktree(shop, 'shop1', path.join(dir, 'trees', 'a1b2', 'shop'));
  is(repos.resolve(same), 'a1b2/shop', same);
  // Git has forgotten this one ("git worktree prune"), but the command that made it is in a log.
  const old = path.join(dir, 'shop-old');
  assert.equal(repos.resolve(path.join(old, 'src')).isRepo, false);
  repos.hear([[core.pathKey(old), shop]]);
  is(repos.resolve(path.join(old, 'src')), 'shop-old', old);
  is(new core.Repos([], [[core.pathKey(old), shop]]).resolve(old), 'shop-old', old);
  repo(old);
  is(new core.Repos([], [[core.pathKey(old), shop]]).resolve(path.join(shop, 'x')), null);
  assert.equal(new core.Repos([], [[core.pathKey(old), shop]]).resolve(old).root, old, 'what is there now is stronger than an old command');
});

test('a bare repo with its worktrees next to it is one repo, and so is a submodule', () => {
  const dir = tempDir(repoFree(__dirname)), git = (at, name, wt) => {
    write(path.join(at, 'worktrees', name, 'HEAD'), `ref: refs/heads/${name}\n`);
    write(path.join(at, 'worktrees', name, 'gitdir'), `${path.join(wt, '.git')}\n`);
    write(path.join(wt, '.git'), `gitdir: ${path.join(at, 'worktrees', name)}\n`);
    return wt;
  };
  // shop/.bare is the repo, and the file shop/.git points to it.
  const shop = path.join(dir, 'shop'), main = git(path.join(shop, '.bare'), 'main', path.join(shop, 'main')), fix = git(path.join(shop, '.bare'), 'fix', path.join(shop, 'fix'));
  write(path.join(shop, '.bare', 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(shop, '.git'), 'gitdir: ./.bare\n');
  const repos = new core.Repos();
  assert.deepEqual([main, path.join(fix, 'src'), shop].map(d => repos.resolve(d)).map(r => [r.name, r.root, r.tree && r.tree.name]), [['shop', shop, 'main'], ['shop', shop, 'fix'], ['shop', shop, null]]);
  assert.equal(repos.branch(repos.resolve(fix)), 'fix');
  fs.rmSync(fix, { recursive: true });
  const later = new core.Repos();
  later.resolve(shop);
  assert.deepEqual([later.resolve(fix).name, later.resolve(fix).tree.name], ['shop', 'fix']);
  // blog.git is the repo, its worktree is somewhere else.
  const blog = path.join(dir, 'blog.git'), wt = git(blog, 'main', path.join(dir, 'blog'));
  const b = repos.resolve(wt);
  assert.deepEqual([b.name, b.root, b.tree.name], ['blog', blog, `${path.basename(dir)}/blog`]);
  // The git folder of the submodule shop2/lib is inside shop2.
  const shop2 = repo(path.join(dir, 'shop2')), lib = path.join(shop2, 'lib'), hidden = path.join(shop2, '.git', 'modules', 'lib');
  write(path.join(hidden, 'config'), '[core]\n\tbare = false\n\tworktree = ../../../lib\n');
  write(path.join(hidden, 'HEAD'), 'ref: refs/heads/main\n');
  write(path.join(lib, '.git'), 'gitdir: ../.git/modules/lib\n');
  const next = git(hidden, 'next', path.join(dir, 'lib-next'));
  assert.deepEqual([lib, next, shop2].map(d => repos.resolve(d)).map(r => [r.name, r.root, r.tree && r.tree.name]), [['lib', lib, null], ['lib', lib, 'lib-next'], ['shop2', shop2, null]]);
});

test('the same folder written differently is the same repo', t => {
  const main = repo(path.join(tempDir(), 'Shop'));
  const repos = new core.Repos();
  const ways = WIN ? [main, main.toUpperCase(), main.replace(/\\/g, '/'), `${main}\\`, main[0].toLowerCase() + main.slice(1)] : [main, `${main}/`, `${main}/../Shop`, `${main}/src/..`];
  assert.equal(new Set(ways.map(p => repos.resolve(p).key)).size, 1);
  if (!WIN) assert.notEqual(core.pathKey('/x/Shop'), core.pathKey('/x/shop'), 'on Linux these are two folders');
  assert.ok(core.pathKey(path.parse(main).root), 'the top of the disk has a name too');
});

test('a session in a folder full of repos belongs to the repo it works on', t => {
  // The temporary folder of Windows is a special case in core.js, so stay out of it here.
  const dir = tempDir(repoFree(__dirname));
  const shop = repo(path.join(dir, 'shop')), blog = repo(path.join(dir, 'blog'));
  fs.mkdirSync(path.join(dir, 'reports', '2026-12-24'), { recursive: true });
  const repos = new core.Repos();
  const use = (input, last) => repos.forEntry({ cwd: dir, tools: [{ input }] }, last).name;
  assert.equal(use({ file_path: path.join(shop, 'src', 'a.js') }), 'shop');
  assert.equal(use({ command: `cd "${blog.replace(/\\/g, '/')}" && npm test` }), 'blog');
  assert.equal(use({ command: 'git -C blog log' }), 'blog');
  assert.equal(use({ command: 'echo hello' }, repos.resolve(shop)), 'shop', 'otherwise the last repo');
  assert.equal(use({ command: 'curl https://example.com/shopping' }), path.basename(dir));
  const far = repo(path.join(tempDir(repoFree(__dirname)), 'far away')), web = repo(path.join(path.dirname(far), 'web'));
  assert.equal(use({ command: `cd "${far}" && node ./x/y.js` }), 'far away', 'a repo somewhere else');
  assert.equal(use({ file_path: path.join(far, 'src', 'new.js'), content: 'a / b, /api/users and </div>' }), 'far away');
  if (!WIN && !web.includes(' ')) for (const c of [`cd ${web} && node ./x/y.js`, `docker run -v ${web}:/app x`, `cat < ${web}/a.txt; ls /`, `A=${web}/a node b.js`]) assert.equal(use({ command: c }), 'web', c);
  assert.deepEqual([repos.resolve(path.join(dir, 'reports', '2026-12-24')).name, repos.resolve(dir).holds], ['reports', true], 'dated folders do not become separate lines');
});

test('temporary folders are one line in the report, whatever they are called', () => {
  const a = new core.Repos().resolve(path.join(tempDir(), 'x', 'y'));
  assert.deepEqual([a.name, a.isRepo, a.holds], ['Temporary files', false, true]);
});

test('git worktree commands tell which repo a folder belongs to', () => {
  const one = (cwd, cmd) => core.worktreesAdded(cwd, cmd).map(w => [core.pathKey(w.folder), core.pathKey(w.from)]);
  const k = core.pathKey, home = require('node:os').homedir();
  for (const wt of ['~/wt/e', '$HOME/wt/e', '"${HOME}/wt/e"']) assert.deepEqual(one(place('shop'), `git worktree add ${wt} main`), [[k(path.join(home, 'wt/e')), k(place('shop'))]], wt);
  assert.deepEqual(one(place('x'), 'git worktree list; git worktree remove a'), []);
  assert.deepEqual(one(place('x'), undefined), []);
  if (!WIN) {
    assert.deepEqual(one('/x', 'cd "/srv/my work/shop" && git -c core.eol=lf worktree add -b fix/a /d/tmp/fix-a origin/main 2>&1 | tail -2'), [['/d/tmp/fix-a', '/srv/my work/shop']]);
    assert.deepEqual(one('/shop', 'W=/tmp/c; [ -d $W ] || git worktree add $W main'), [['/tmp/c', '/shop']]);
    assert.deepEqual(one('/shop', 'git worktree add --detach ../b main'), [['/b', '/shop']]);
    return;
  }
  assert.deepEqual(one('D:\\x', 'cd "/d/my work/shop" && git -c core.eol=lf worktree add -b fix/a /d/tmp/fix-a origin/main 2>&1 | tail -2'), [[k('D:/tmp/fix-a'), k('D:/my work/shop')]]);
  assert.deepEqual(one('D:\\shop', 'git worktree add --detach "D:/tmp/b" main'), [[k('D:/tmp/b'), k('D:/shop')]]);
  assert.deepEqual(one('D:\\shop', 'W=/d/tmp/c; [ -d $W ] || git worktree add $W main'), [[k('D:/tmp/c'), k('D:/shop')]]);
  assert.deepEqual(one('D:\\x', "$src = 'D:\\my work\\shop'; $dst = 'D:\\tmp\\d'; git -C $src worktree add --detach $dst abc"), [[k('D:/tmp/d'), k('D:/my work/shop')]]);
});

// ---------------------------------------------------------------- the whole computer

test('finds .claude and profiles such as .claude-work, and folders set by hand', t => {
  const home = tempDir(), other = path.join(tempDir(), 'elsewhere');
  for (const d of [path.join(home, '.claude', 'projects'), path.join(home, '.claude-work', 'sessions'), path.join(home, '.claude-empty'), path.join(home, 'claude', 'projects'), path.join(other, 'projects')]) fs.mkdirSync(d, { recursive: true });
  assert.deepEqual(core.findClaudeFolders({ home, env: {} }).map(d => path.basename(d)).sort(), ['.claude', '.claude-work']);
  assert.equal(core.findClaudeFolders({ home, env: { CLAUDE_CONFIG_DIR: other }, extra: [other] }).length, 3, 'and each only once');
});

test('finds the folders of the other people on this computer too', () => {
  const users = tempDir();
  for (const d of ['me/.claude/projects', 'her/.claude/projects', 'her/.claude-work/sessions', 'nobody/x']) fs.mkdirSync(path.join(users, d), { recursive: true });
  const find = allUsers => core.findClaudeFolders({ home: path.join(users, 'me'), env: {}, allUsers }).map(d => path.relative(users, d).replace(/\\/g, '/')).sort();
  assert.deepEqual([find(false), find(true)], [['me/.claude'], ['her/.claude', 'her/.claude-work', 'me/.claude']]);
});

test('open sessions of all Claude folders: right state, only running ones, and nothing is changed', t => {
  const home = tempDir(), now = Date.now();
  const status = (folder, pid, more) => write(path.join(home, folder, 'sessions', `${pid}.json`), JSON.stringify({ pid, cwd: place('nowhere/shop'), entrypoint: 'cli', kind: 'interactive', statusUpdatedAt: now - MIN, ...more }));
  const log = (folder, id, list) => write(path.join(home, folder, 'projects', 'D--nowhere-shop', `${id}.jsonl`), lines(list));
  status('.claude', process.pid, { sessionId: 'aaa', status: 'busy', name: 'Build the shop' });
  log('.claude', 'aaa', [you(now - MIN, 'build'), claude(now - MIN, 'm1', { tools: [['t1', 'Edit', { file_path: 'a.js' }]] })]);
  status('.claude-work', process.ppid, { sessionId: 'bbb', status: 'idle', entrypoint: 'claude-vscode' });
  log('.claude-work', 'bbb', [title('Blue button'), you(now - 2 * MIN, 'blue'), claude(now - MIN, 'm2', { text: 'Which blue?' })]);
  status('.claude', 999999, { sessionId: 'ccc', status: 'busy' });                                        // its process is gone
  write(path.join(home, '.claude', 'sessions', `${process.pid}.abc.key`), 'secret');
  write(path.join(home, '.claude', 'sessions', '12.json'), '{"half');
  const before = snapshot(home);

  const live = new core.Live({ folders: core.findClaudeFolders({ home, env: {} }), processes: { alive: pid => pid !== 999999, verify() {} } });
  const s = Object.fromEntries(live.poll(now).map(x => [x.id, x]));
  assert.deepEqual(Object.keys(s).sort(), ['aaa', 'bbb']);
  assert.deepEqual([s.aaa.state, s.aaa.title, s.aaa.where, s.aaa.repo.name], ['working', 'Build the shop', 'Terminal', 'shop']);
  assert.deepEqual([s.bbb.state, s.bbb.title, s.bbb.where, s.bbb.text], ['needs', 'Blue button', 'VS Code', 'Which blue?']);
  core.readDetail(s.bbb.file, live.repos, live.logs.get('bbb'));
  assert.deepEqual(snapshot(home), before);
});

test('a permission question of a helper agent is found in the helper log', t => {
  const home = tempDir(), now = Date.now(), dir = path.join(home, '.claude', 'projects', 'p');
  write(path.join(home, '.claude', 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'aaa', cwd: 'D:\\x', entrypoint: 'cli', status: 'waiting', waitingFor: 'permission prompt', statusUpdatedAt: now - MIN }));
  write(path.join(dir, 'aaa.jsonl'), lines([you(now - 3 * MIN, 'go'), claude(now - 3 * MIN, 'm1', { tools: [['t1', 'Agent', { description: 'Check' }]] })]));
  const side = { isSidechain: true };
  write(path.join(dir, 'aaa', 'subagents', 'agent-1.jsonl'), lines([you(now - 3 * MIN, 'check', side), claude(now - MIN, 'm2', { tools: [['t2', 'Bash', { command: 'del /q old' }]], ...side })]));
  write(path.join(dir, 'aaa', 'subagents', 'agent-2.jsonl'), lines([you(now - 3 * MIN, 'other', side), claude(now, 'm3', { tools: [['t3', 'Read', { file_path: 'b.js' }]], ...side })]));
  const [s] = new core.Live({ folders: [path.join(home, '.claude')], processes: { alive: () => true, verify() {} } }).poll(now);
  assert.deepEqual([s.state, s.verb, s.text], ['needs', 'Run', 'del /q old']);
});

test('Linux: the start time tells whether a process is still our session, also inside a sandbox', () => {
  const proc = tempDir(), began = '42134688';
  const add = (pid, start, inner = pid, name = 'claude') => {
    write(path.join(proc, String(pid), 'stat'), `${pid} (${name}) S 155 161 161 34816 161 4194560 17861 15867 0 10 30 25 19 9 20 0 11 0 ${start} 40595169280 39110 0`);
    write(path.join(proc, String(pid), 'status'), `Name:\t${name}\nPid:\t${pid}\nNSpid:\t${pid}${inner === pid ? '' : `\t${inner}`}\nThreads:\t11\n`);
  };
  add(161, began);
  add(200, '555', 200, 'odd) S 1 (name');
  const p = new core.Processes({ proc }), alive = (pid, start, domain) => p.alive(pid, start, domain);
  assert.deepEqual([alive(161, began), alive(200, '555'), alive(161, '999'), alive(7, began)], [true, true, false, false]);
  assert.equal(alive(process.pid, undefined), true, 'older versions do not write the start time');
  // VS Code in a sandbox says 161, and here it is process 48213.
  const box = 'linux:abc:pid:[1]';
  add(48213, '777', 161);
  add(48214, '777', 162);
  assert.deepEqual([alive(161, '777'), alive(161, '777', box), alive(161, '777', box)], [false, true, true]);
  fs.rmSync(path.join(proc, '48213'), { recursive: true });
  assert.equal(alive(161, '777', box), false, 'closed');
  p.verify();                                                                      // must not start PowerShell
});

test('Linux: a real process', { skip: process.platform !== 'linux' }, () => {
  const p = new core.Processes(), start = fs.readFileSync('/proc/self/stat', 'utf8').split(') ').pop().split(' ')[19];
  assert.deepEqual([p.alive(process.pid, start), p.alive(process.pid, String(Number(start) + 1)), p.alive(999_999_996, start)], [true, false, false]);
});

test('a process number that Windows gave to another program is not our session', { skip: !WIN }, async () => {
  const p = new core.Processes();
  assert.equal(p.alive(999_999_996), false);
  assert.equal(p.alive(process.pid, '1'), true, 'open until checked');
  p.verify();
  for (let i = 0; i < 200 && p.alive(process.pid, '1'); i++) await new Promise(r => setTimeout(r, 50));
  assert.equal(p.alive(process.pid, '1'), false, 'the start time is wrong, so it is another program');
});

test('the Claude folders of this user, and what each one needs to be used', () => {
  const home = place('users/me'), other = place('users/sam'), far = place('elsewhere/claude-copy');
  const own = core.ownFolders([path.join(home, '.claude'), path.join(home, '.claude-work'), path.join(other, '.claude'), far], home);
  assert.deepEqual(own, [{ folder: path.join(home, '.claude'), dir: '' }, { folder: path.join(home, '.claude-work'), dir: path.join(home, '.claude-work') }, { folder: far, dir: far }], 'not the folder of somebody else');
  assert.deepEqual(core.ownFolders([], home), []);
});

test('a pull request that Claude noted in the log, only with a real web address', () => {
  const line = (prUrl, prNumber = 7) => Buffer.from(JSON.stringify({ type: 'pr-link', sessionId: 's', prNumber, prUrl, prRepository: 'example/shop', timestamp: '2026-12-30T10:00:00.000Z' }));
  assert.deepEqual(core.parseEntry(line('https://github.com/example/shop/pull/7')), { type: 'pr', url: 'https://github.com/example/shop/pull/7', n: 7 });
  assert.deepEqual(core.parseEntry(line('https://git.example.com/shop/-/merge_requests/3', 'x')), { type: 'pr', url: 'https://git.example.com/shop/-/merge_requests/3', n: 0 });
  for (const bad of ['javascript:alert(1)', 'http://github.com/example/shop/pull/7', 'https://x.example/a b', 'https://x.example/"><script>', `https://x.example/${'a'.repeat(400)}`, '', undefined, 7]) assert.equal(core.parseEntry(line(bad)), null, String(bad));
  const dir = tempDir(), file = write(path.join(dir, 's.jsonl'), lines([you(1000, 'open a pull request'), claude(2000, 'm1', { text: 'Done.' }), JSON.parse(line('https://github.com/example/shop/pull/7').toString()), JSON.parse(line('https://github.com/example/shop/pull/8', 8).toString())]));
  const log = new core.SessionLog(file);
  log.update();
  assert.deepEqual([log.pr, log.lastTs], [{ url: 'https://github.com/example/shop/pull/8', n: 8 }, 2000], 'the newest one, and it does not count as activity');
});
