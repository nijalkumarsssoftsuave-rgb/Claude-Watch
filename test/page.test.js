'use strict';
// Opens the real page in a hidden browser and follows pretend sessions as they change. Skipped without Edge, Chrome or Chromium.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createApp, createHandler, deviceName, HOST } = require('../server.js');
const { Push } = require('../push.js');
const { Replies } = require('../replies.js');
const { repoFree, tempDir, write, place, you, claude, result, title, lines, repo, worktree, follow, logPath, pushDevice, openPush } = require('./helpers.js');
const { fakeJira, ticket, few, board, long, briefOf, STEPS, NOTES, PROMPT } = require('./fake-jira.js');

const MIN = 60_000;
const WIN = process.platform === 'win32';
const BROWSER = [process.env.TEST_BROWSER, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ...['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser'].map(n => `/usr/bin/${n}`), '/snap/bin/chromium'].find(f => f && fs.existsSync(f));
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what, ms = 15_000) {
  let last;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(150)) {
    try { last = await check(); if (last) return last; } catch (e) { last = e.message; }
  }
  throw new Error(`Waited too long for: ${what} (last: ${last})`);
}

/** A page in a hidden browser. `before` is a script that runs first in every page. */
async function openPage(t, url, before = '') {
  const profile = tempDir();
  const edge = spawn(BROWSER, [...(WIN ? [] : ['--no-sandbox']), '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-extensions', '--disable-background-networking', '--disable-sync', 'about:blank'], { stdio: 'ignore' });
  t.after(async () => { const gone = new Promise(r => edge.once('exit', r)); edge.kill(); await gone; await sleep(300); });
  const port = await until(() => fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0], 'the browser to start');
  const target = await until(async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(x => x.type === 'page'), 'a tab');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise(r => { ws.onopen = r; });
  t.after(() => ws.close());
  const waiting = new Map(), errors = [];
  let n = 0;
  ws.onmessage = m => {
    const d = JSON.parse(m.data);
    if (d.id) { waiting.get(d.id)(d); waiting.delete(d.id); }
    if (d.method === 'Runtime.exceptionThrown') errors.push(d.params.exceptionDetails.exception?.description || d.params.exceptionDetails.text);
  };
  const send = (method, params = {}) => new Promise(r => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  await send('Runtime.enable');
  await send('Page.enable');
  // A pretend Notification, so the test can read the alerts.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.alertsShown = [];
    window.Notification = class { constructor(title, o) { alertsShown.push(title + ' / ' + o.body); } close() {} static permission = 'granted'; static async requestPermission() { return 'granted'; } };
${before}` });
  await send('Page.navigate', { url });
  const js = async expression => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'page error');
    return r.result.result.value;
  };
  return { js, errors, send };
}

test('the page asks for a repo, and follows its sessions between Working, Needs you, Stuck, Finished and closed', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 90_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), now = Date.now(), code = tempDir(repoFree(__dirname));        // the repos are not in the temporary folder: that is a special case in core.js
  const shop = repo(path.join(code, 'shop')), fix = worktree(shop, 'fix', path.join(code, 'shop-fix'), 'fix/price'), blog = repo(path.join(code, 'blog')), at = { bbb: fix, eee: blog };
  const status = (pid, id, state, more = {}) => write(path.join(folder, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd: at[id] || shop, entrypoint: 'cli', status: state, statusUpdatedAt: Date.now(), ...more }));
  const file = id => path.join(folder, 'projects', 'p', `${id}.jsonl`), inside = (id, list) => lines(list.map(x => (x.cwd ? { ...x, cwd: at[id] || shop } : x)));
  const log = (id, list) => write(file(id), inside(id, list));
  const add = (id, list) => fs.appendFileSync(file(id), inside(id, list));
  const evil = '<img src=x onerror="window.hacked=1">';

  // Real process numbers, because the dashboard checks that a session still runs.
  const kids = [0, 1, 2, 3, 4].map(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }));
  t.after(() => kids.forEach(k => k.kill()));
  const [a, b, c, d, e] = kids.map(k => k.pid);
  status(a, 'aaa', 'busy');
  log('aaa', [title(`Alpha ${evil}`), you(now - MIN, 'go'), claude(now - MIN, 'm1', { tools: [['t1', 'Bash', { command: 'npm test' }]] })]);
  status(b, 'bbb', 'waiting', { waitingFor: 'permission prompt', entrypoint: 'claude-vscode' });
  log('bbb', [title('Beta'), you(now - MIN, 'go'), claude(now - MIN, 'm2', { tools: [['t2', 'Bash', { command: `echo ${evil}` }]] })]);
  status(c, 'ccc', 'idle');
  log('ccc', [title('Gamma'), you(now - 1000, 'go'), claude(now - 500, 'm3', { text: 'Done.' })]);
  status(d, 'ddd', 'busy', { statusUpdatedAt: now - 30 * MIN });
  log('ddd', [title('Delta'), you(now - 30 * MIN, 'go'), claude(now - 15 * MIN, 'm4', { tools: [['t4', 'Read', { file_path: 'a.js' }]] })]);
  status(e, 'eee', 'waiting', { waitingFor: 'input needed' });                     // this one is in another repo
  log('eee', [title('Epsilon'), you(now - MIN, 'go'), claude(now - MIN, 'm7', { text: 'Shall I publish the blog?' })]);
  // And some that were used days ago, one of them in a folder that is not a repo.
  const other = tempDir(repoFree(__dirname)), days = 24 * 60 * MIN;
  for (const n of [1, 2, 3, 4, 5, 6, 7]) {
    at[`old${n}`] = path.join(other, n === 7 ? 'notes' : `old${n}`);
    if (n === 7) fs.mkdirSync(at.old7); else repo(at[`old${n}`]);
    log(`old${n}`, [you(now - n * days, 'go'), claude(now - n * days, `o${n}`, { text: 'Done.' })]);
  }

  write(path.join(home, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'u1', emailAddress: `me@example.com${evil}` }, cachedUsageUtilization: { accountUuid: 'u1', fetchedAtMs: now, utilization: { limits: [
    { kind: 'session', percent: 12, resets_at: new Date(now - MIN).toISOString() }, { kind: 'weekly_all', percent: 77, resets_at: new Date(now + 60 * MIN).toISOString() },
    { kind: 'weekly_scoped', percent: 95, resets_at: new Date(now + 60 * MIN).toISOString(), scope: { model: { display_name: 'Fable' } } }] } } }));
  const app = createApp({ dataDir: path.join(home, 'data'), folders: [folder] });
  const servers = [createHandler(app), createHandler(app, { kind: () => 'remote' })].map(h => http.createServer(h));
  await Promise.all(servers.map(s => new Promise(r => s.listen(0, HOST, r))));
  let up = true;
  const stop = async () => { if (!up) return; up = false; for (const s of servers) { s.closeAllConnections(); s.close(); } await app.close(); };
  t.after(stop);
  const [here, phone] = servers.map(s => `http://127.0.0.1:${s.address().port}/`);

  // The first start: a phone cannot choose the repo, it only says where to do that.
  const { js, errors, send } = await openPage(t, phone);
  const seen = () => js("[...document.querySelectorAll('button, input, section, form')].filter(e => e.offsetParent && (e.id || e.type !== 'radio')).map(e => e.id).join(' ')");
  await until(() => js("document.getElementById('u-lead').innerText === 'Choose the repo on your computer first. Then your sessions show up here.'"), 'the phone page');
  assert.equal(await seen(), 'theme setup');
  // On the computer there is nothing but the question.
  await send('Page.navigate', { url: here });
  const cards = () => js("[...document.querySelectorAll('#u-list .pick:not(.all)')].map(e => e.innerText.split('\\n')[0].trim()).sort().join(' ')");
  await until(async () => await cards() === 'blog old1 old2 old3 old4 shop', 'the repos to choose from');
  assert.equal(await seen(), 'theme setup u-form u-all u-folder u-go');
  // More of them in two steps: the repos, then the folders that are not repos.
  const more = async () => { const text = await js("document.getElementById('u-all').innerText"); await js("document.getElementById('u-all').click()"); return [text, await cards()]; };
  assert.deepEqual([await more(), await more(), await more()], [['Show all 8 repos', 'blog old1 old2 old3 old4 old5 old6 shop'], ['Show 1 folder that is not a repo', 'blog notes old1 old2 old3 old4 old5 old6 shop'], ['Show fewer', 'blog old1 old2 old3 old4 shop']]);
  assert.deepEqual(await js("[document.getElementById('u-title').innerText, document.getElementById('u-go').disabled, document.querySelectorAll('#u-list input:checked').length, document.title]"), ['What do you want to follow?', false, 1, 'Claude Watch']);
  assert.deepEqual(await js("[document.querySelector('#u-list input:checked').closest('.pick').innerText.split('\\n')[0].trim(), document.getElementById('u-go').innerText]"), ['All repos', 'Follow all repos']);
  const pick = name => js(`[...document.querySelectorAll('#u-list .pick:not(.all)')].find(e => e.innerText.startsWith('${name}')).click()`), go = () => js("document.getElementById('u-go').click()");
  const type = async text => { await js("document.getElementById('u-folder').value = ''; document.getElementById('u-folder').focus()"); await send('Input.insertText', { text }); };
  await pick('shop');
  assert.deepEqual(await js("(b => [b.innerText, b.disabled])(document.getElementById('u-go'))"), ['Follow shop', false]);
  await type(path.join(code, evil));                                               // your own words count more than the click before
  assert.deepEqual(await js("[document.getElementById('u-go').innerText, document.querySelectorAll('#u-list input:checked').length]"), ['Follow this folder', 0]);
  await go();
  await until(() => js(`document.getElementById('u-bad').innerText === ${JSON.stringify(`There is no folder ${path.join(code, evil)}`)}`), 'the message');
  assert.equal(app.repo, null);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  assert.equal(await js('document.documentElement.scrollWidth'), 390, 'also with a long folder');
  await send('Emulation.clearDeviceMetricsOverride');
  await type(path.join(fix, 'src', '..'));                                         // a worktree means its repo
  await go();
  const counts = () => js("[...document.querySelectorAll('.count .num')].map(e => e.textContent).join(' ')");
  const reach = want => until(async () => { const got = await counts(); if (got !== want) throw new Error(got); return true; }, `counts ${want}`);

  await reach('1 1 1 1');
  assert.deepEqual([app.repo.root, await js("document.getElementById('summary').textContent"), await js("document.getElementById('setup').offsetParent")], [shop, 'shop · 4 sessions open', null]);
  assert.equal(await js("[...document.querySelectorAll('select')].filter(s => s.offsetParent).length"), 0);
  // A card says the worktree and the branch, and in the main folder only the branch.
  const places = await js("Object.fromEntries([...document.querySelectorAll('.item')].map(e => [e.querySelector('.title').textContent.split(' ')[0], [...e.querySelectorAll('.meta > *')].map(x => x.textContent).join(' | ')]))");
  assert.deepEqual(places, { Beta: 'shop-fix | fix/price', Alpha: 'main', Delta: 'main', Gamma: 'main' });
  assert.equal(await js("document.querySelector('.list.needs code.what').textContent"), `echo ${evil}`);
  assert.match(await js("document.querySelector('.list.needs .item').innerText"), /Wants to run[\s\S]*VS Code/);
  assert.equal(await js("document.querySelectorAll('main img').length + (window.hacked || 0)"), 0, 'log text must not run');

  // Usage of the account
  assert.deepEqual(await js("[...document.querySelectorAll('.account header h2, .account header p')].slice(0, 2).map(e => e.textContent)"), ['Claude Usage', `me@example.com${evil}`]);
  assert.deepEqual(await js("[...document.querySelectorAll('#usage .limit-head')].map(e => [...e.children].map(x => x.textContent).join(' '))"), ['Session (5hr) –', 'Weekly (7 day) 77%'], 'not the limit of one model');
  assert.match(await js("document.querySelector('.account header span').textContent"), /^Updated (just now|\d min ago)$/);
  assert.equal(await js("document.querySelectorAll('#usage .limit.high').length * 10 + document.querySelectorAll('#usage .limit.full').length"), 10);
  assert.deepEqual(await js("document.querySelectorAll('#usage .limit')[1].click(); [document.getElementById('limitset').open, document.getElementById('lim-title').textContent, document.getElementById('lim-state').textContent]"), [true, 'Weekly (7 day)', '77% used'], 'a click on a bar opens its pop-up');
  assert.equal(await js("document.querySelector('#limitset .from-system').textContent"), 'This system · last 7 days', 'a label above the rows says they are of this computer only');
  await js("document.getElementById('lim-close').click()");

  // Alerts: the button opens a window with the choices. "While this page is open" shows a first message at once.
  await js("document.getElementById('alerts').click()");
  await until(() => js("document.getElementById('alertset').open && document.querySelectorAll('#alertset .pick input').length === 3"), 'the window "Alerts"');
  await js("document.querySelectorAll('#alertset .pick input')[1].click()");
  await until(() => js('alertsShown.length === 1'), 'the first alert');
  await until(() => js("document.getElementById('a-state').innerText.trim() === 'On, while this page is open' && document.getElementById('alerts').innerText.trim() === 'Alerts on' && !document.querySelector('#alertset :disabled')"), 'alerts are on');
  assert.deepEqual(await js('alertsShown'), ['Alerts are on / You will see a message like this when a session needs you.']);
  await js("document.getElementById('a-close').click()");

  // Working -> Needs you, with an alert
  add('aaa', [result(Date.now(), 't1'), claude(Date.now(), 'm5', { tools: [['t5', 'AskUserQuestion', { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] }]] })]);
  status(a, 'aaa', 'waiting', { waitingFor: 'input needed' });
  await reach('2 0 1 1');
  assert.deepEqual(await js('alertsShown.slice(1)'), [`Needs you: Alpha ${evil} / Asks you: Which colour?`]);
  assert.match(await js('document.title'), /^\(2\)/);
  assert.match(await js("(document.querySelector('.toast b') || {}).textContent || ''"), /Alpha/, 'a small card at the top says so too');
  assert.equal(await js("document.querySelector('.count.needs .num').textContent"), '2', 'the rolling digits still read as the number');

  // Needs you -> Working -> Finished -> closed
  add('aaa', [result(Date.now(), 't5')]);
  status(a, 'aaa', 'busy');
  await reach('1 1 1 1');
  add('aaa', [claude(Date.now(), 'm6', { text: 'Painted it red.' })]);
  status(a, 'aaa', 'idle');
  await reach('1 0 1 2');
  fs.rmSync(path.join(folder, 'sessions', `${a}.json`));
  await until(() => js("document.querySelector('.count.finished .sub').textContent === 'Today: 1 still open · 1 closed'"), 'one closed session');

  // Filter and details
  await js("document.querySelector('.count.stuck').click()");
  assert.equal(await js("[...document.querySelectorAll('.board .list')].filter(e => e.offsetParent).length"), 1);
  await js("document.querySelector('.count.stuck').click()");
  await js("[...document.querySelectorAll('.item')].find(e => e.innerText.includes('Alpha')).click()");
  await until(() => js("document.getElementById('s-body').innerText.includes('Painted it red.')"), 'the details');
  const facts = () => js("[...document.querySelectorAll('#s-body .facts > *')].map(e => (e.querySelector('button') ? e.firstChild : e).textContent)");
  assert.deepEqual((await facts()).slice(0, 4), ['Branch', 'main', 'Folder', shop]);
  await js("document.getElementById('s-close').click()");
  await js("[...document.querySelectorAll('.item')].find(e => e.innerText.includes('Beta')).click()");
  assert.deepEqual((await facts()).slice(0, 6), ['Worktree', 'shop-fix', 'Branch', 'fix/price', 'Folder', fix]);
  await js("document.getElementById('s-close').click()");

  // Dark colours, and back
  await js("document.getElementById('theme').click()");
  assert.equal(await js('document.documentElement.dataset.theme'), 'dark');
  assert.notEqual(await js('getComputedStyle(document.body).backgroundColor'), 'rgb(228, 236, 244)');
  await js("document.getElementById('theme').click()");
  assert.equal(await js('document.documentElement.dataset.theme'), undefined);
  assert.equal(await js('getComputedStyle(document.body).backgroundColor'), 'rgb(228, 236, 244)');

  // Phone: numbers two by two, nothing wider than the screen
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  assert.equal(await js("new Set([...document.querySelectorAll('.count')].map(e => Math.round(e.getBoundingClientRect().left))).size"), 2);
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  await js("document.getElementById('tab-report').click()");
  await until(() => js("document.querySelectorAll('#table tbody tr').length === 2"), 'the report');
  assert.deepEqual(await js("[...document.querySelectorAll('#table tbody tr td:first-child')].map(e => e.innerText).sort()"), ['Main folder', 'shop-fix']);
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  assert.equal(await js("document.querySelectorAll('#plot .bar').length"), 24, 'one bar an hour');
  await js("[...document.querySelectorAll('#table thead th button')].find(b => b.textContent === 'Sessions').click()");
  assert.deepEqual(await js("(th => [th.getAttribute('aria-sort'), th.textContent.trim()])(document.querySelector('#table thead th[aria-sort]'))"), ['descending', 'Sessions']);

  // Another repo: the same question again. Escape and Cancel leave all as it was.
  const change = async () => { await js("[...document.querySelectorAll('#foot .link')].find(b => b.textContent === 'Change repo').click()"); await until(async () => /^blog .* shop$/.test(await cards()), 'the question'); };
  await change();
  assert.deepEqual(await js("[document.querySelector('#u-list input:checked').closest('.pick').innerText.startsWith('shop'), document.getElementById('u-go').disabled, document.getElementById('report').offsetParent]"), [true, true, null], 'this one is chosen already');
  await js("document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))");
  assert.equal(await js("!!document.getElementById('report').offsetParent && !document.getElementById('setup').offsetParent"), true, 'back where you were');
  await change();
  await js("document.getElementById('u-cancel').click()");
  assert.equal(app.repo.name, 'shop');
  await change();
  await pick('blog');
  await go();
  await until(() => js("document.getElementById('summary').innerText.startsWith('blog') && !!document.getElementById('report').offsetParent && !document.getElementById('report').classList.contains('old')"), 'the report of the other repo');
  assert.deepEqual(await js("[document.getElementById('table').offsetParent, document.querySelector('.tile strong').innerText.trim()]"), [null, '1'], 'one line would only repeat the total');
  await js("document.getElementById('tab-now').click()");
  await until(() => js("document.querySelector('.list.needs .item .title').innerText === 'Epsilon' && document.querySelectorAll('.item').length === 1"), 'its session');
  await js('refresh()');
  assert.equal(await js("alertsShown.filter(x => x.includes('Epsilon')).length"), 0, 'what already waited there is not news');
  await change();
  await pick('shop');
  await go();
  await reach('1 0 1 2');

  // The system usage card is read only while the Statics tab is open: it is the last thing this test looks at.
  await js("document.getElementById('tab-report').click()");        // the system card is only read while the Statics tab is open
  await until(() => js("!document.getElementById('system').hidden"), 'the system usage card');
  assert.deepEqual(await js("[...document.querySelectorAll('#system .sys-stats .limit')].map(e => [e.hidden, e.querySelector('.limit-head').textContent.slice(0, 3)])"), [[false, 'CPU'], [true, 'RAM']], 'CPU only, until RAM is chosen');
  await js("[...document.querySelectorAll('#system .sys-head button')][1].click()");
  assert.deepEqual(await js("[...document.querySelectorAll('#system .sys-stats .limit')].map(e => e.hidden)"), [true, false], 'RAM only after the switch');
  await until(() => js("/^Peak \\d+%$/.test(document.querySelector('#system .peak-label').textContent)"), 'the highest reading on the graph');
  assert.equal(await js("document.querySelectorAll('#system .avg, #system .avg-label').length"), 0, 'only the highest reading is marked, no average line');

  // The server stops: the page says so
  await stop();
  await until(() => js(`!document.getElementById('banner').hidden && document.getElementById('banner').textContent.includes('${WIN ? 'start.bat' : 'start.sh'}')`), 'the warning', 20_000);
  assert.deepEqual(errors, []);
});

test('All repos: preselected on the first start, one list for every repo, a filter for one of them, and the other tabs stay', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 90_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), now = Date.now(), code = tempDir(repoFree(__dirname));
  const shop = repo(path.join(code, 'shop')), blog = repo(path.join(code, 'blog'));
  const kids = [0, 1].map(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }));
  t.after(() => kids.forEach(k => k.kill()));
  for (const [i, [id, cwd]] of Object.entries({ Alpha: shop, Beta: blog }).entries()) {
    write(path.join(folder, 'projects', 'p', `${id}.jsonl`), lines([title(id), you(now - 9 * MIN, 'go', { cwd }), claude(now - (i + 1) * MIN, `m${i}`, { text: 'Done.', cwd })]));
    write(path.join(folder, 'sessions', `${kids[i].pid}.json`), JSON.stringify({ pid: kids[i].pid, sessionId: id, cwd, entrypoint: 'cli', status: 'idle', statusUpdatedAt: now - (i + 1) * MIN }));
  }
  const app = createApp({ dataDir: path.join(home, 'data'), folders: [folder] }), server = http.createServer(createHandler(app));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(async () => { server.closeAllConnections(); server.close(); await app.close(); });
  const { js, errors, send } = await openPage(t, `http://127.0.0.1:${server.address().port}/`);

  await until(() => js("document.querySelectorAll('#u-list .pick:not(.all)').length === 2"), 'the list');
  await js("document.getElementById('u-go').click()");
  const titles = () => js("[...document.querySelectorAll('.item .title')].map(e => e.textContent).sort().join(' ')");
  await until(async () => await titles() === 'Alpha Beta', 'the sessions of both repos');
  assert.equal(await js("document.getElementById('summary').textContent"), 'All repos · 2 sessions open');
  assert.deepEqual(await js("[...document.getElementById('repo').options].map(o => o.textContent)"), ['All repos', 'blog', 'shop']);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  assert.equal(await js('document.documentElement.scrollWidth'), 390, 'six tabs and the list of repos fit on a phone');
  await send('Emulation.clearDeviceMetricsOverride');
  await js("const s = document.getElementById('repo'); s.selectedIndex = 2; s.onchange()");
  await until(async () => await titles() === 'Alpha', 'only the shop');
  assert.equal(await js("document.getElementById('summary').textContent"), 'All repos · 1 session open');
  for (const tab of ['Videos', 'Chat']) {
    await js(`[...document.querySelectorAll('.tabs button')].find(b => b.textContent === '${tab}').click()`);
    const shown = () => js(`[document.getElementById('${tab.toLowerCase()}').offsetParent !== null, document.getElementById('board').offsetParent === null, document.getElementById('repo').hidden]`);
    await until(async () => (await shown()).join() === 'true,true,true', `the tab ${tab}`);
  }
  await js("[...document.querySelectorAll('.tabs button')].find(b => b.textContent === 'Statics').click()");
  await until(() => js("['blog', 'shop'].every(n => document.getElementById('report').innerText.includes(n))"), 'a line for each repo');
  assert.deepEqual(errors, []);
});

test('a folder with many repos: it is offered first, a card names the repo, and the report has a line for each', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 90_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), now = Date.now(), code = path.join(tempDir(repoFree(__dirname)), 'code'), notes = path.join(code, 'notes');
  const shop = repo(path.join(code, 'shop')), fix = worktree(shop, 'fix', path.join(code, 'shop-fix'), 'fix/price'), blog = repo(path.join(code, 'blog')), clone = repo(path.join(tempDir(), 'clone'));
  fs.mkdirSync(notes);
  const kids = [0, 1, 2].map(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }));
  t.after(() => kids.forEach(k => k.kill()));
  // All of them were started in the folder itself. The first three are still open, and the third has not touched a repo yet.
  for (const [i, [id, cwd]] of Object.entries({ Alpha: fix, Beta: clone, Gamma: code, Delta: blog, Epsilon: notes }).entries()) {
    write(path.join(folder, 'projects', logPath(`${id}.jsonl`, { [id]: code })), lines([title(id), you(now - 9 * MIN, 'go', { cwd: code }), claude(now - (i + 1) * MIN, `m${i}`, { text: 'Done.', cwd, usage: { output_tokens: 10 ** i } })]));
    if (kids[i]) write(path.join(folder, 'sessions', `${kids[i].pid}.json`), JSON.stringify({ pid: kids[i].pid, sessionId: id, cwd: code, entrypoint: 'cli', status: 'idle', statusUpdatedAt: now - (i + 1) * MIN }));
  }
  const app = createApp({ dataDir: path.join(home, 'data'), folders: [folder] }), server = http.createServer(createHandler(app));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(async () => { server.closeAllConnections(); server.close(); await app.close(); });
  const { js, errors, send } = await openPage(t, `http://127.0.0.1:${server.address().port}/`);

  const list = () => js("[...document.querySelectorAll('#u-list .pick:not(.all)')].map(e => [...e.children].slice(1, 4).map(x => x.innerText))");
  await until(async () => (await list()).length === 5, 'the list');
  assert.deepEqual(await list(), [['code', '5 sessions', `${code} · folder with 2 repos`], ['shop', '1 session', shop], ['clone', '1 session', clone], ['blog', '1 session', blog], ['notes', '1 session', `${notes} · folder, not a repo`]]);
  assert.match(await js("document.getElementById('u-lead').innerText"), /all your repos, or only one repo with all its worktrees\. A folder with many repos is fine too\.$/);
  await js("document.querySelector('#u-list .pick:not(.all)').click()");
  await js("document.getElementById('u-go').click()");
  await until(() => js("document.querySelectorAll('.item').length === 5"), 'its sessions');
  assert.equal(await js("document.getElementById('summary').textContent"), 'code · 3 sessions open');
  const cards = () => js("Object.fromEntries([...document.querySelectorAll('.item')].map(e => [e.querySelector('.title').textContent, [...e.querySelectorAll('.meta > *')].map(x => x.textContent).join(' | ')]))");
  const all = { Alpha: 'shop | shop-fix | fix/price', Beta: 'Now in clone | main', Gamma: '', Delta: 'blog | main', Epsilon: 'notes' };
  assert.deepEqual(await cards(), all);
  // Only one of its repos, and then the folder again: the same session gets another card.
  for (const [i, n] of [[1, 1], [0, 5]]) {
    await js("[...document.querySelectorAll('#foot .link')].find(e => e.textContent === 'Change repo').click()");
    await until(async () => (await list()).length === 5, 'the list again');
    await js(`document.querySelectorAll('#u-list .pick:not(.all)')[${i}].click()`);
    await js("document.getElementById('u-go').click()");
    await until(() => js(`document.getElementById('board').offsetParent !== null && document.querySelectorAll('.item').length === ${n}`), 'the other sessions');
    assert.deepEqual(await cards(), i ? { Alpha: 'shop-fix | fix/price' } : all);
  }
  for (const [name, want] of [['Alpha', ['Repo', 'shop', 'Worktree', 'shop-fix', 'Branch', 'fix/price']], ['Beta', ['Now in', 'clone', 'Branch', 'main', 'Folder', clone]], ['Gamma', ['Folder', code]]]) {
    await js(`[...document.querySelectorAll('.item')].find(e => e.innerText.includes('${name}')).click()`);
    assert.deepEqual((await js("[...document.querySelectorAll('#s-body .facts > *')].map(e => (e.querySelector('button') ? e.firstChild : e).textContent)")).slice(0, want.length), want);
    await js("document.getElementById('s-close').click()");
  }

  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  await js("document.getElementById('tab-report').click()");
  await until(() => js("document.querySelectorAll('#table tbody tr').length === 5"), 'the report');
  assert.deepEqual(await js("[...document.querySelectorAll('#table tbody tr td:first-child')].map(e => [...e.childNodes].map(x => x.textContent).join(' | ')).sort()"), ['blog', 'clone | outside code', 'code | folder, not a repo', 'notes | folder, not a repo', 'shop']);
  assert.deepEqual(await js("[document.querySelector('#table thead th').textContent, document.getElementById('rows').textContent, /worked in two repos is in both lines/.test(document.getElementById('notes').innerText)]"), ['Repo', 'Show all 5 repos and folders', true]);
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  assert.deepEqual(errors, []);
});

test('you answer a question right on its yellow card, or on the phone when you allowed that', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 90_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), dataDir = path.join(home, 'data'), now = Date.now();
  const evil = '<img src=x onerror="window.hacked=1">', question = `Should I also ${evil} update the docs?`;
  const TWO = { questions: [{ question: `Which colour? ${evil}`, multiSelect: false, options: [{ label: 'Red', description: evil }, { label: 'Blue' }, { label: 'Another one, and then the very long page with all the numbers gets it too' }] },
    { question: 'Which pages?', multiSelect: true, options: [{ label: 'Home' }, { label: 'Prices' }, { label: 'Help' }] }] };
  const kids = [0, 1].map(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }));
  t.after(() => kids.forEach(k => k.kill()));
  const status = (i, state, more) => write(path.join(folder, 'sessions', `${kids[i].pid}.json`), JSON.stringify({ pid: kids[i].pid, sessionId: ['aaa', 'bbb'][i], cwd: place('nowhere/shop'), entrypoint: 'cli', status: state, statusUpdatedAt: Date.now(), ...more }));
  const log = id => path.join(folder, 'projects', 'p', `${id}.jsonl`), settings = path.join(folder, 'settings.json');
  write(log('aaa'), lines([title('Alpha'), you(now - MIN, 'go'), claude(now - 1000, 'm1', { text: `All tests pass. ${question}` })]));
  write(log('bbb'), lines([title('Beta'), you(now - MIN, 'go'), claude(now - 1000, 'm2', { tools: [['t2', 'AskUserQuestion', TWO]] })]));
  status(0, 'idle');
  status(1, 'waiting', { waitingFor: 'input needed' });
  const SETTINGS = '{\n  "model": "opus",\n  "hooks": {\n    "Stop": [\n      {\n        "hooks": [\n          {\n            "type": "command",\n            "command": "mine.cmd"\n          }\n        ]\n      }\n    ]\n  }\n}\n';
  write(settings, SETTINGS);
  fs.mkdirSync(dataDir);

  follow(dataDir);
  const app = createApp({ dataDir, folders: [folder] });
  app.replies = new Replies({ dataDir, sessions: app.open, mine: app.mine, folders: app.folders, settle: 100 });
  const beat = setInterval(() => app.replies.tick(), 200);
  const servers = [createHandler(app), createHandler(app, { kind: () => 'remote' })].map(h => http.createServer(h));
  await Promise.all(servers.map(s => new Promise(r => s.listen(0, HOST, r))));
  t.after(async () => { clearInterval(beat); for (const s of servers) { s.closeAllConnections(); s.close(); } await app.close(); });
  const [here, phone] = servers.map(s => `http://127.0.0.1:${s.address().port}/`);
  const stop = () => app.replies.hook({ kind: 'stop', session: 'aaa', text: `All tests pass. ${question}` });

  const { js, errors, send } = await openPage(t, here);
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const A = '.list.needs li[data-id=aaa]', B = '.list.needs li[data-id=bbb]';
  const words = sel => js(`(document.querySelector(${JSON.stringify(sel)}) || {}).innerText || ''`);
  const shows = (sel, re) => until(async () => { await js('refresh()'); const w = await words(sel); if (!re.test(w)) throw new Error(w.slice(0, 200)); return true; }, `${sel} with ${re}`, 8000);
  const has = (sel, n) => until(async () => { await js('refresh()'); return await js(`document.querySelectorAll(${JSON.stringify(sel)}).length`) === n; }, `${n} x ${sel}`, 8000);
  const click = (sel, text) => js(`(b => b.click())([...document.querySelectorAll(${JSON.stringify(sel)})].find(b => b.textContent.trim().startsWith(${JSON.stringify(text)})))`);
  const type = async (sel, text) => { await js(`document.querySelector(${JSON.stringify(sel)}).focus()`); await send('Input.insertText', { text }); };
  const enter = async (more = {}) => { for (const kind of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: kind, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, ...(kind === 'keyDown' ? { text: '\r' } : {}), ...more }); };

  // Without the hooks the card says how to set it up. They go into the settings only after a click, next to what was there.
  await shows(A, /Asks you[\s\S]*update the docs\?[\s\S]*You can answer here too\. Set it up/);
  assert.equal(await js("document.querySelectorAll('.item form').length"), 0);
  assert.equal(fs.readFileSync(settings, 'utf8'), SETTINGS);
  await click(`${A} button`, 'Set it up');
  await shows('#replyset .r-folder', /Not set up yet/);
  await click('#replyset button', 'Add');
  await shows('#replyset .r-folder', /Ready/);
  const after = JSON.parse(fs.readFileSync(settings, 'utf8'));
  assert.deepEqual([after.model, after.hooks.Stop[0].hooks[0].command, /claude-watch-hook/.test(JSON.stringify(after.hooks.Stop[1]))], ['opus', 'mine.cmd', true]);
  await js("document.getElementById('r-close').click()");
  await shows(A, /Answer this one in the terminal\./);

  // Your own words: they stay while the page changes around them, and Enter sends them.
  const first = stop();
  await has(`${A} form`, 1);
  assert.equal(await js(`document.querySelector('${A} .send').disabled`), true);
  assert.deepEqual(await js(`[...document.querySelectorAll('${A} .pick')].map(e => e.innerText.trim())`), ['Yes', 'No']);
  await type(`${A} textarea`, 'Yes, and');
  await enter({ modifiers: 8 });                                                   // with Shift it is only a new line
  await type(`${A} textarea`, 'keep it short');
  fs.appendFileSync(log('aaa'), lines([title('Alpha with a new name')]));
  await shows(A, /new name/);
  assert.deepEqual(await js("(e => [e.tagName, e.value, e.selectionStart, e.isConnected])(document.activeElement)"), ['TEXTAREA', 'Yes, and\nkeep it short', 22, true]);
  await enter();
  assert.match((await first).say, /own Claude Watch dashboard[\s\S]*\n\nYes, and\nkeep it short$/);
  await shows(A, /You replied: Yes, and keep it short/);
  assert.equal(await js(`document.querySelectorAll('${A} form').length`), 0);
  status(0, 'busy');
  await shows('.list.working .item', /Alpha[\s\S]*You replied: Yes, and keep it short/);

  // Two questions at once: begin on the card, go on in the window. Send waits for both.
  const second = app.replies.hook({ kind: 'ask', session: 'bbb', tool: 'AskUserQuestion', input: TWO });
  await has(`${B} form`, 1);
  assert.deepEqual(await js(`[...document.querySelectorAll('${B} form input')].map(e => e.type)`), ['radio', 'radio', 'radio', 'checkbox', 'checkbox', 'checkbox']);
  await click(`${B} .pick`, 'Red');
  await click(`${B} .pick`, 'Blue');
  assert.equal(await js(`document.querySelectorAll('${B} input:checked').length`), 1, 'only one of the round ones');
  await type(`${B} textarea`, 'dark');
  await enter();
  assert.match(await words(`${B} form .bad`), /Every question needs an answer/);
  await js(`document.querySelector('${B} .title').click()`);
  await shows('#session form', /Which pages\?/);
  assert.deepEqual(await js("[document.querySelectorAll('#session input:checked').length, document.querySelector('#session textarea').value]"), [1, 'dark']);
  await click('#session .pick', 'Home');
  await click('#session .pick', 'Prices');
  await click('#session .pick', 'Help');
  await click('#session .pick', 'Prices');                                         // and taken back
  await click('#session .send', 'Send');
  assert.deepEqual(await second, { answers: ['Blue. dark', 'Home, Help'] });
  await until(() => js("!document.getElementById('session').open"), 'the window closes');
  await shows(B, /You replied: Blue\. dark · Home, Help/);
  assert.equal(await js("document.querySelectorAll('main img, dialog img').length + (window.hacked || 0)"), 0, 'log text must not run');

  // The phone page can only look, until you allow more on the computer. Beta still shows its long choices there.
  fs.appendFileSync(log('aaa'), lines([claude(Date.now(), 'm3', { text: `Done. ${question}` })]));
  status(0, 'idle');
  const third = stop();
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await has(`${A} form`, 1);
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  await send('Page.navigate', { url: phone });
  await until(() => js(`!!document.querySelector('${A}')`), 'the phone page');
  assert.deepEqual(await js("[document.querySelectorAll('.item form').length, [...document.querySelectorAll('#foot .link')].filter(b => !b.hidden).length, document.querySelectorAll('.hint').length]"), [0, 0, 0]);
  assert.match(await words(B), /very long page/);
  assert.equal(await js('document.documentElement.scrollWidth'), 390, 'a long choice does not make the page wider');
  await send('Page.navigate', { url: here });
  await until(() => js("!!document.querySelector('#foot .link') && !document.querySelector('#foot .link').hidden"), 'the link to the settings');
  await js("document.querySelector('#foot .link').click()");
  await shows('#replyset', /Only on this computer[\s\S]*Also on my phone/);
  await click('#replyset .pick', 'Also on my phone');
  await until(() => app.replies.phone, 'the phone may reply');
  await click('#replyset button', 'Remove');                                       // and the settings file is what it was
  await until(() => fs.readFileSync(settings, 'utf8') === SETTINGS, 'the settings file as before');
  await send('Page.navigate', { url: phone });
  await until(() => js(`document.querySelectorAll('${A} form').length === 1`), 'the form on the phone');
  assert.equal(await js('document.documentElement.scrollWidth'), 390);
  await click(`${A} .pick`, 'Yes');
  await type(`${A} textarea`, 'From my phone');
  await click(`${A} .send`, 'Send');
  assert.match((await third).say, /\n\nYes\. From my phone$/);

  // A reply that comes too late says so. (The page is held still here, or it would take the form away by itself.)
  stop();
  await has(`${A} form`, 1);
  await js("(real => { window.fetch = (u, o) => (/api.state/.test(u) ? new Promise(() => {}) : real(u, o)); })(window.fetch)");
  app.replies.waiting.get('aaa').finish({});
  await type(`${A} textarea`, 'Too late');
  await click(`${A} .send`, 'Send');
  await until(() => js(`/not waiting for this any more/.test(document.querySelector('${A} form .bad').innerText)`), 'the message');
  assert.deepEqual(await js(`[document.querySelector('${A} textarea').value, document.querySelector('${A} .send').disabled]`), ['Too late', false], 'your words are still there');
  assert.deepEqual(errors, []);
});

const { Connectors } = require('../connectors.js');

test('after an update the open page loads the new one by itself, but never in the middle of a reply', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 90_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), dataDir = path.join(home, 'data'), pages = path.join(tempDir(), 'public'), now = Date.now(), question = 'Should I also update the docs?';
  const kid = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' });
  t.after(() => kid.kill());
  write(path.join(folder, 'sessions', `${kid.pid}.json`), JSON.stringify({ pid: kid.pid, sessionId: 'aaa', cwd: place('nowhere/shop'), entrypoint: 'cli', status: 'idle', statusUpdatedAt: Date.now() }));
  write(path.join(folder, 'projects', 'p', 'aaa.jsonl'), lines([title('Alpha'), you(now - MIN, 'go'), claude(now - 1000, 'm1', { text: `All tests pass. ${question}` })]));
  write(path.join(folder, 'settings.json'), '{}\n');
  fs.mkdirSync(dataDir);
  fs.cpSync(path.join(__dirname, '..', 'public'), pages, { recursive: true });
  follow(dataDir);
  const app = createApp({ dataDir, folders: [folder] });
  app.replies = new Replies({ dataDir, sessions: app.open, mine: app.mine, folders: app.folders, settle: 100 });
  const beat = setInterval(() => app.replies.tick(), 200), server = http.createServer(createHandler(app, { pages }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(async () => { clearInterval(beat); server.closeAllConnections(); server.close(); await app.close(); });
  const { js, errors, send } = await openPage(t, `http://127.0.0.1:${server.address().port}/`);
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const A = '.list.needs li[data-id=aaa]', sleep = ms => new Promise(r => setTimeout(r, ms));
  const has = (sel, n = 1) => until(async () => { await js('refresh()'); return await js(`document.querySelectorAll(${JSON.stringify(sel)}).length`) === n; }, `${n} x ${sel}`, 10_000);
  const click = (sel, text) => js(`(b => b.click())([...document.querySelectorAll(${JSON.stringify(sel)})].find(b => b.textContent.trim().startsWith(${JSON.stringify(text)})))`);
  /** A newer page: the same one, and it says which one it is. */
  const update = n => fs.appendFileSync(path.join(pages, 'app.js'), `\nwindow.newer = ${n};\n`);
  const loaded = n => until(async () => await js('window.newer') === n && await js('window.stays') === undefined, `page ${n}`, 15_000);

  // The hooks, so that the card has its fields.
  await until(async () => { await js('refresh()'); return /Set it up/.test(await js(`(document.querySelector('${A}') || {}).innerText || ''`)); }, 'the card');
  await click(`${A} button`, 'Set it up');
  await until(() => js("/Not set up yet/.test((document.querySelector('#replyset .r-folder') || {}).innerText || '')"), 'the settings');
  await click('#replyset button', 'Add');
  await until(() => js("/Ready/.test(document.querySelector('#replyset .r-folder').innerText)"), 'the hooks');

  // A window is open: the page waits. It loads the new one when the window is closed.
  await js('window.stays = 1');
  update(2);
  await sleep(2300);
  await js('refresh()');
  await sleep(600);                                                                // time enough to load another page, if it did that
  assert.deepEqual(await js('[old, window.stays, window.newer]'), [true, 1, null]);
  await js("document.getElementById('r-close').click()");
  await loaded(2);

  // A reply is begun: the page waits, also when you look at something else. What you typed stays.
  const first = app.replies.hook({ kind: 'stop', session: 'aaa', text: `All tests pass. ${question}` });
  await has(`${A} form`);
  await js(`document.querySelector('${A} textarea').focus()`);
  await send('Input.insertText', { text: 'Yes, and keep it short' });
  await js('document.activeElement.blur(); window.stays = 1');
  update(3);
  await sleep(2300);
  await js('refresh()');
  await sleep(600);
  assert.deepEqual(await js(`[old, window.stays, window.newer, document.querySelector('${A} textarea').value]`), [true, 1, 2, 'Yes, and keep it short']);
  // The caret in a field counts too, with nothing typed.
  await js(`document.querySelector('${A} textarea').value = ''; document.querySelector('${A} textarea').dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('find').focus()`);
  await js('refresh()');
  await sleep(600);
  assert.deepEqual(await js('[old, window.stays, document.activeElement.id]'), [true, 1, 'find']);
  // After the reply it loads the new page.
  await js(`document.querySelector('${A} textarea').focus()`);
  await send('Input.insertText', { text: 'Yes' });
  await js(`document.querySelector('${A} form').requestSubmit()`);
  assert.match((await first).say, /\n\nYes$/);
  await loaded(3);
  await has('.item');
  assert.deepEqual(errors, []);
});
test('connectors: one line with two numbers, and a window with the two lists', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 60_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), dataDir = path.join(home, 'data'), shop = repo(path.join(tempDir(repoFree(__dirname)), 'shop')), began = Date.now() - 20 * MIN;
  const evil = '<img src=x onerror="window.hacked=1">', long = 'a-very-long-name-'.repeat(9), file = path.join(folder, 'projects', 'p', 'a.jsonl');
  const note = (ts, on, failed, auth) => ({ type: 'attachment', timestamp: new Date(ts).toISOString(), entrypoint: 'cli', cwd: shop,
    attachment: { type: 'deferred_tools_delta', addedNames: on.map(n => `mcp__${n.replace(/[^\w-]/g, '_')}__read`), needsAuthMcpServers: auth, failedMcpServers: failed.map(([name, errorCode]) => ({ name, errorCode, error: evil })) } });
  write(file, lines([you(began, 'go', { cwd: shop }), note(began, ['my-db', 'inside', evil], [[long, 'CONNECT_TIMEOUT']], ['claude.ai Mail'])]));
  write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { 'my-db': {}, [evil]: {}, [long]: {}, unused: {} } }));
  fs.mkdirSync(dataDir);
  const app = createApp({ dataDir, folders: [folder] }), server = http.createServer(createHandler(app));
  app.connectors = new Connectors({ dataDir, folders: app.folders, sessions: app.open, every: 100 });
  await new Promise(r => server.listen(0, HOST, r));
  t.after(async () => { server.closeAllConnections(); server.close(); await app.connectors.close(); await app.close(); });
  const { js, errors, send } = await openPage(t, `http://127.0.0.1:${server.address().port}/`);
  const text = id => js(`document.getElementById('${id}').innerText.replace(/\\s+/g, ' ').trim()`), seen = id => js(`!!document.getElementById('${id}').offsetParent`), open = () => js("document.getElementById('connset').open");
  const key = async (name, code, more = {}) => { for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: code, ...(type === 'keyDown' ? more : {}) }); };

  // While the page asks for a repo there is only that question.
  await until(() => seen('setup'), 'the question');
  await js('new Promise(r => setTimeout(r, 1500))');
  assert.equal(await seen('conns'), false);
  await app.choose({ folder: shop });
  await until(async () => await seen('conns') && /not connected/.test(await text('conns')), 'the line');
  assert.equal(await text('conns'), 'Connectors 2 connected 3 installed, not connected Show');

  // With the keyboard: Enter opens the window, Escape closes only that, and "/" does not jump to the search behind it.
  await js("(f => { f.value = 'go'; f.dispatchEvent(new Event('input')); })(document.getElementById('find')); document.getElementById('conns').focus()");
  await key('Enter', 13, { text: '\r' });
  await until(open, 'the window');
  await key('/', 191, { text: '/' });
  const list = await text('connset');
  for (const part of ['2 connected Connectors on your computer As Claude last saw them, 20 min ago. Connected (2)', `${evil} added in Claude Code my-db added in Claude Code`, 'Installed, not connected (3) To connect one, type /mcp in Claude Code.',
    `${long} Failed: no answer in time · added in Claude Code Mail Sign-in needed · claude.ai unused Not used yet · added in Claude Code Built into Claude, or only for one session (1)`]) assert.ok(list.includes(part), `${part}\nis not in\n${list}`);
  assert.equal(await js("document.querySelectorAll('#connset img').length + (window.hacked || 0)"), 0, 'a name must not run');
  assert.deepEqual([await js("document.querySelector('.c-more').open"), /inside/.test(list)], [false, false], 'folded');

  // It changes while you look, and the folded part stays the way you left it.
  await js("document.querySelector('.c-more summary').click()");
  fs.appendFileSync(file, lines([note(Date.now(), [long, 'claude.ai Mail'], [['my-db', '502']], [])]));
  fs.appendFileSync(file, lines([{ ...note(Date.now(), [], [['my-db', '502']], []), attachment: { type: 'deferred_tools_delta', removedNames: ['mcp__my-db__read'], failedMcpServers: [{ name: 'my-db', errorCode: 502 }] } }]));
  await until(async () => { await js('conns.next = 0'); return /my-db Failed: the service has a problem \(502\)/.test(await text('connset')); }, 'the news');
  assert.match(await text('connset'), /^3 connected .* just now\. Connected \(3\) .* \(2\) .* inside$/);
  await key('Escape', 27);
  assert.deepEqual([await open(), await js("document.getElementById('find').value"), await js('document.activeElement.id'), await text('conns')], [false, 'go', 'conns', 'Connectors 3 connected 2 installed, not connected Show']);

  // On a phone nothing is wider than the screen.
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await js("document.getElementById('conns').click()");
  await until(open, 'the window on a phone');
  assert.deepEqual(await js("[document.documentElement.scrollWidth, document.getElementById('connset').scrollWidth]"), [390, 390]);
  await js("document.getElementById('c-close').click()");
  assert.deepEqual([await open(), errors], [false, []]);
  // There the line is the first one of the page: below all the lists nobody finds it.
  assert.equal(await js("document.getElementById('conns').getBoundingClientRect().bottom <= document.getElementById('board').getBoundingClientRect().top"), true);
});

// What a browser has for push, as a pretend. The real one would ask the push service of the browser, and a test never does that.
// The address stays in localStorage, so it is still there after a reload. 'test-device' is the address that the browser would get.
const PRETEND_PUSH = `(() => {
  if (!window.PushManager) return;
  const read = name => { try { return JSON.parse(localStorage.getItem(name)); } catch { return null; } };
  const make = s => s && ({ endpoint: s.endpoint, options: { applicationServerKey: Uint8Array.from(atob(s.key), c => c.charCodeAt(0)).buffer },
    toJSON: () => ({ endpoint: s.endpoint, expirationTime: null, keys: s.keys }), unsubscribe: async () => { localStorage.removeItem('test-push'); return true; } });
  PushManager.prototype.getSubscription = async () => make(read('test-push'));
  PushManager.prototype.subscribe = async o => {
    const mine = read('test-device');
    if (window.slowPush) await new Promise(go => { window.pushGo = go; });        // a new browser can need a minute
    if (!mine || !o.userVisibleOnly) throw new Error('no push service');
    const s = { ...mine, key: btoa(String.fromCharCode(...new Uint8Array(o.applicationServerKey))) };
    localStorage.setItem('test-push', JSON.stringify(s));
    return make(s);
  };
})();`;

test('push: you choose it in the window "Alerts", the computer lists the devices, and a click on an alert opens the session', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 120_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), dataDir = path.join(home, 'data'), now = Date.now();
  const kid = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' });
  t.after(() => kid.kill());
  const status = (state, more) => write(path.join(folder, 'sessions', `${kid.pid}.json`), JSON.stringify({ pid: kid.pid, sessionId: 'aaa', cwd: place('nowhere/shop'), entrypoint: 'cli', status: state, statusUpdatedAt: Date.now(), ...more }));
  const log = path.join(folder, 'projects', 'p', 'aaa.jsonl');
  write(log, lines([title('Alpha'), you(now - MIN, 'go'), claude(now - MIN, 'm1', { tools: [['t1', 'Bash', { command: 'npm test' }]] })]));
  status('busy');
  fs.mkdirSync(dataDir);
  follow(dataDir);
  const app = createApp({ dataDir, folders: [folder] }), sent = [], file = path.join(dataDir, 'push.json');
  app.push = new Push({ dataDir, request: async (url, o) => { sent.push({ url, ...o }); return { status: 201 }; }, log: () => {} });
  const servers = [createHandler(app), createHandler(app, { kind: () => 'remote' })].map(h => http.createServer(h));
  await Promise.all(servers.map(s => new Promise(r => s.listen(0, HOST, r))));
  t.after(async () => { for (const s of servers) { s.closeAllConnections(); s.close(); } app.push.close(); await app.close(); });
  const [here, phone] = servers.map(s => `http://127.0.0.1:${s.address().port}/`), pc = pushDevice(1), mobile = pushDevice(2, 'web.push.apple.com');
  const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

  const { js, errors, send } = await openPage(t, here, PRETEND_PUSH);
  const counts = () => js("[...document.querySelectorAll('.count .num')].map(e => e.textContent).join(' ')");
  const reach = want => until(async () => { const got = await counts(); if (got !== want) throw new Error(got); return true; }, `counts ${want}`);
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  /** Opens the page of the computer or of the phone, as a new start. */
  const go = async (url, agent, want = '1 0 0 0') => { await send('Page.navigate', { url: 'about:blank' }); await send('Emulation.setUserAgentOverride', { userAgent: agent }); await send('Page.navigate', { url }); await reach(want); };
  /** The push address that this browser would get from its push service. */
  const gets = sub => js(`localStorage.setItem('test-device', ${JSON.stringify(JSON.stringify(sub))})`);
  const tidy = async () => assert.doesNotMatch(await js("document.getElementById('alertset').innerText"), /\b(null|undefined|NaN)\b|\[object/, 'only words for people');
  const open = async () => { await js("document.getElementById('alertset').open || document.getElementById('alerts').click()"); await until(() => js("document.querySelectorAll('#alertset .pick').length === 3"), 'the window "Alerts"'); await tidy(); };
  const close = () => js("document.getElementById('a-close').click()");
  const choices = () => js("[...document.querySelectorAll('#alertset .pick')].map(l => [l.querySelector('b').innerText, l.querySelector('input').checked, l.querySelector('input').disabled])");
  const choose = n => js(`document.querySelectorAll('#alertset .pick input')[${n}].click()`);
  const is = (...want) => until(async () => {
    const got = await js("[document.getElementById('a-state').innerText.trim(), document.getElementById('alerts').innerText.trim(), document.getElementById('alerts').getAttribute('aria-pressed'), [...document.querySelectorAll('#alertset .pick input')].findIndex(r => r.checked), document.querySelectorAll('#alertset :disabled').length]");
    if (!same(got, [...want, 0])) throw new Error(JSON.stringify(got));
    return true;
  }, want.join(', ')).then(tidy);
  const devices = () => js("[...document.querySelectorAll('#alertset .r-folder b')].map(b => b.innerText)");
  const listed = (...want) => until(async () => { const got = await devices(); if (!same(got, want)) throw new Error(JSON.stringify(got)); return true; }, `the devices ${want.join(', ')}`);
  const remove = name => js(`[...document.querySelectorAll('#alertset .r-folder')].find(r => r.innerText.includes(${JSON.stringify(name)})).querySelector('button').click()`);
  const warn = () => js("(w => (w && !w.hidden ? w.innerText : ''))(document.querySelector('#alertset .p-warn'))");
  const mine = () => js("localStorage.getItem('test-push') !== null");
  const AGENT = await js('navigator.userAgent'), name = deviceName(AGENT);

  // The window has three choices, and it is off at the start. Nothing is made before you turn push on.
  await reach('0 1 0 0');
  await gets(pc.sub);
  await open();
  await is('Off', 'Alerts off', 'false', 0);
  assert.deepEqual(await choices(), [['Off', true, false], ['While this page is open', false, false], ['Always, also when this page is closed', false, false]]);
  assert.match(await js("document.querySelectorAll('#alertset .pick')[2].innerText"), /push service of your browser \(Google or Apple\)\. It is encrypted, so they cannot read it\./);
  assert.deepEqual([await devices(), fs.existsSync(file), sent.length], [[], false, 0]);

  // "Always": the browser gets a push address, Claude Watch learns it, and the first push message says that it works.
  // That can take a minute in a new browser. Until then the window says so and every choice waits, also when it is closed and opened again.
  const waits = () => js("[document.getElementById('a-state').innerText.trim(), [...document.querySelectorAll('#alertset .pick input')].map(r => r.disabled + ':' + r.checked).join(' '), document.getElementById('alerts').innerText.trim()]");
  await js('window.slowPush = true');
  await choose(2);
  await until(async () => same(await waits(), ['One moment…', 'true:false true:false true:true', 'Alerts off']), 'the window waits');
  await close();
  await open();
  await sleep(500);
  assert.deepEqual(await waits(), ['One moment…', 'true:false true:false true:true', 'Alerts off'], 'it still waits');
  await js('window.slowPush = false; window.pushGo()');
  await is('On, always', 'Alerts on', 'true', 2);
  await listed(`${name} (this one)`);
  await until(() => sent.length === 1, 'the first message');
  assert.deepEqual([sent[0].url, openPush(pc, sent[0].body)], [pc.sub.endpoint, { title: 'Push is on', body: 'You get a message like this when a session needs you.', tag: 'push-is-on', id: '' }]);
  assert.match(await js("navigator.serviceWorker.getRegistration().then(r => (r.active || r.waiting || r.installing).scriptURL)"), /\/sw\.js$/, 'the real service worker of the page runs');
  assert.deepEqual([await js('alertsShown'), await mine(), app.push.list().length], [[], true, 1], 'the page shows no message of its own: the push does that');
  await close();

  // A session starts to need you: the push tells it, also to a closed page. The open page only shows its small card.
  await app.push.look(app.alerts());
  fs.appendFileSync(log, lines([result(Date.now(), 't1'), claude(Date.now(), 'm2', { tools: [['t2', 'AskUserQuestion', { questions: [{ question: 'Which colour?', options: [{ label: 'Red' }, { label: 'Blue' }] }] }]] })]));
  status('waiting', { waitingFor: 'input needed' });
  await reach('1 0 0 0');
  await until(() => app.alerts().length === 1, 'the question on the server');
  await app.push.look(app.alerts());
  assert.deepEqual([sent.length, openPush(pc, sent[1].body)], [2, { title: 'Needs you: Alpha', body: 'Asks you: Which colour?', tag: 'aaa', id: 'aaa' }]);
  await until(() => js("/Alpha/.test((document.querySelector('.toast b') || {}).textContent || '')"), 'the small card at the top');
  await app.push.look(app.alerts());
  assert.deepEqual([sent.length, await js('alertsShown')], [2, []], 'one message for a question');

  // A click on the alert: the service worker tells the open page which session it was about.
  const shown = () => js("document.getElementById('session').open && /Alpha/.test(document.getElementById('session').innerText)");
  await js("navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { open: 'aaa' } }))");
  await until(shown, 'the session of the alert');
  await js("document.getElementById('s-close').click(); navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: { open: '' } })); navigator.serviceWorker.dispatchEvent(new MessageEvent('message', { data: null }))");
  // With no page open, the click opens one. After a new start push is still on.
  await go(`${here}#s=aaa`, AGENT);
  await until(shown, 'the session of the alert in a new page');
  assert.deepEqual(await js("[location.hash, document.getElementById('alerts').innerText.trim()]"), ['', 'Alerts on']);
  await js("document.getElementById('s-close').click()");
  await open();
  await is('On, always', 'Alerts on', 'true', 2);
  await listed(`${name} (this one)`);
  assert.equal(sent.length, 2, 'the first message comes only once');

  // A phone turns it on for itself. It does not see who else has it.
  await go(phone, IPHONE);
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await gets(mobile.sub);
  await open();
  await is('Off', 'Alerts off', 'false', 0);
  await choose(2);
  await is('On, always', 'Alerts on', 'true', 2);
  await until(() => sent.length === 3, 'the first message for the phone');
  assert.deepEqual([sent[2].url, openPush(mobile, sent[2].body).title, await devices(), app.push.list().map(d => d.name)], [mobile.sub.endpoint, 'Push is on', [], [name, 'Safari on an iPhone']]);
  assert.deepEqual(await js("[document.documentElement.scrollWidth, (d => d.scrollWidth <= d.clientWidth)(document.querySelector('#alertset .sheet'))]"), [390, true], 'the window fits a phone');
  await send('Emulation.clearDeviceMetricsOverride');

  // The computer sees both, and removes the phone, because it was lost.
  await go(here, AGENT);
  await open();
  await listed(`${name} (this one)`, 'Safari on an iPhone');
  await remove('iPhone');
  await listed(`${name} (this one)`);
  await is('On, always', 'Alerts on', 'true', 2);
  assert.deepEqual(app.push.list().map(d => d.name), [name]);
  // At its next start the page on the phone notices that, and says "Alerts off".
  await go(phone, IPHONE);
  await until(async () => same(await js("[document.getElementById('alerts').innerText.trim(), localStorage.getItem('test-push')]"), ['Alerts off', null]), 'push is off on the phone');
  await open();
  await is('Off', 'Alerts off', 'false', 0);

  // "While this page is open" instead: the push address goes away, here and in Claude Watch.
  await go(here, AGENT);
  await open();
  await is('On, always', 'Alerts on', 'true', 2);
  await choose(1);
  await is('On, while this page is open', 'Alerts on', 'true', 1);
  assert.deepEqual([await js('alertsShown'), await mine(), app.push.list(), await devices()], [['Alerts are on / You will see a message like this when a session needs you.'], false, [], []]);
  // And "Remove" next to this browser turns it off.
  await choose(2);
  await is('On, always', 'Alerts on', 'true', 2);
  await listed(`${name} (this one)`);
  await until(() => sent.length === 4, 'a browser that comes back gets the first message again');
  await remove('this one');
  await is('Off', 'Alerts off', 'false', 0);
  assert.deepEqual([await mine(), app.push.list(), await devices()], [false, [], []]);

  // When it does not work, the window says why in plain words, and stays as it was.
  await js("localStorage.removeItem('test-device')");                               // the browser gets no push address
  await choose(2);
  await until(async () => /^This browser did not get a push address\./.test(await warn()), 'why it did not work');
  await is('Off', 'Alerts off', 'false', 0);
  await gets({ ...pc.sub, endpoint: 'https://push.example.com/x' });               // a push service that Claude Watch does not send to
  await choose(2);
  await until(async () => await warn() === 'This browser uses a push service that Claude Watch does not send to. Chrome and Safari work.', 'why it did not work');
  await is('Off', 'Alerts off', 'false', 0);
  assert.deepEqual([await mine(), app.push.list(), sent.length], [false, [], 4], 'the browser gave the address back');
  await close();
  await js('delete window.PushManager');                                            // a browser without push
  await open();
  assert.deepEqual([(await choices())[2], await js("document.querySelectorAll('#alertset .pick')[2].querySelector('small').innerText")], [['Always, also when this page is closed', false, true], 'This browser has no push.']);
  // An address with a certificate that the browser does not trust (the port forward) refuses the service worker. The window says so at once.
  await go(here, AGENT);
  await js("ServiceWorkerContainer.prototype.register = async () => { throw new DOMException('An SSL certificate error occurred when fetching the script.', 'SecurityError'); }");
  await open();
  await until(async () => same((await choices())[2], ['Always, also when this page is closed', false, true]), 'the third choice is off');
  assert.equal(await js("document.querySelectorAll('#alertset .pick')[2].querySelector('small').innerText"), `Not through this address. Push works through Tailscale: start ${WIN ? 'phone.bat' : 'phone.sh'} on the computer and open the address that it shows.`);
  assert.equal(await js('window.hacked || 0'), 0);
  assert.deepEqual(errors, []);
});

// ---------------------------------------------------------------- the Jira tab

const HOUR = 60 * MIN, DAY = 24 * HOUR;
const EVIL = '<img src=x onerror="window.hacked=1">';
/** What the tests ask the page: the texts of one ticket card, the columns that show with their count and their tickets, and the clocks (setInterval) that run. */
const ASKS = `window.timers = new Set();
(set => { window.setInterval = (...a) => { const id = set(...a); timers.add(id); return id; }; })(window.setInterval);
(clear => { window.clearInterval = id => { timers.delete(id); clear(id); }; })(window.clearInterval);
window.cardOf = key => { const b = [...document.querySelectorAll('#j-board .jt')].find(x => x.querySelector('.jkey').textContent === key); return b ? [...b.querySelectorAll('.jchip, .title, .kind, .who, .when')].map(e => e.textContent) : null; };
window.columnsOf = () => [...document.querySelectorAll('#j-board .jcol')].filter(c => c.offsetParent).map(c => [c.querySelector('h2 span').textContent, c.querySelector('h2 .n').textContent, [...c.querySelectorAll('.jkey')].map(k => k.textContent).join(' ')]);`;

/**
 * A dashboard with a made-up Jira behind it (fake-jira.js), and a hidden browser on its page. No Claude Code and no Jira is asked.
 * `sessions` are pretend sessions of the repo: [{ id, state: 'busy' | 'idle' | 'waiting', title, more, tail, gift }].
 * `real` makes the repo "shop" a pretend one on the disk, with a worktree whose branch names the ticket SHOP-9: a session with `gift` works there.
 * `set` is what the made-up Jira says from the start (a few tickets without it), and `jira: false` leaves it out until the test puts it on the app.
 */
async function withJira(t, { sessions = [], hash = '', remote = false, pages = null, real = false, size = [1440, 900], jira = true, set = null } = {}) {
  const home = tempDir(), folder = path.join(home, '.claude'), dataDir = path.join(home, 'data'), now = Date.now();
  const code = real ? tempDir(repoFree(__dirname)) : '', shop = real ? repo(path.join(code, 'shop')) : place('work/shop');
  const gift = real ? worktree(shop, 'gift', path.join(code, 'shop-gift'), 'feature/shop-9-gift-message') : shop;
  for (const s of sessions) {
    const kid = spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }), cwd = s.gift ? gift : shop;
    t.after(() => kid.kill());
    write(path.join(folder, 'sessions', `${kid.pid}.json`), JSON.stringify({ pid: kid.pid, sessionId: s.id, cwd, entrypoint: 'cli', status: s.state, statusUpdatedAt: Date.now(), ...s.more }));
    const last = claude(now - 1000, `m-${s.id}`, s.state === 'idle' ? { text: 'Done.' } : { tools: [[`t-${s.id}`, 'Bash', { command: 'npm test' }]] });
    write(path.join(folder, 'projects', 'p', `${s.id}.jsonl`), lines([title(s.title), you(now - MIN, 'go'), last, ...(s.tail || [])].map(x => (x.cwd ? { ...x, cwd } : x))));
  }
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  follow(dataDir, shop);
  const app = createApp({ dataDir, folders: [folder] }), f = fakeJira();
  f.set({ tickets: few(now), ...set });
  if (jira) f.on(app);
  const servers = [createHandler(app, pages ? { pages } : {}), createHandler(app, { kind: () => 'remote' })].map(h => http.createServer(h));
  await Promise.all(servers.map(s => new Promise(r => s.listen(0, HOST, r))));
  t.after(async () => { for (const s of servers) { s.closeAllConnections(); s.close(); } await app.close(); });
  const [here, phone] = servers.map(s => `http://127.0.0.1:${s.address().port}/`);
  const page = await openPage(t, `${remote ? phone : here}${hash ? `#${hash}` : ''}`, ASKS), { js, send } = page, q = JSON.stringify;
  await send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await send('Emulation.setDeviceMetricsOverride', { width: size[0], height: size[1], deviceScaleFactor: 1, mobile: size[0] < 500 });
  await until(() => js("typeof refresh === 'function' && typeof jira === 'object' && !!jira"), 'the page and its scripts');
  /** The page asks every 3 seconds. A test does not wait for that: it makes the page ask now. */
  const news = async () => { await js('refresh()'); await js('jira.tick()'); };
  const text = sel => js(`(e => (e ? e.innerText : null))(document.querySelector(${q(sel)}))`);
  const count = sel => js(`document.querySelectorAll(${q(sel)}).length`);
  const click = (sel, start = '') => js(`(b => { if (!b) throw new Error('nothing to click: ' + ${q(`${sel} ${start}`)}); b.click(); })([...document.querySelectorAll(${q(sel)})].find(b => b.textContent.trim().startsWith(${q(start)})))`);
  const shows = (sel, re, ms) => until(async () => { const w = await text(sel); if (w === null || !re.test(w)) throw new Error(String(w).slice(0, 300)); return true; }, `${sel} with ${re}`, ms);
  const has = (sel, n = 1, ms) => until(async () => await count(sel) === n, `${n} x ${sel}`, ms);
  const type = async (sel, words) => { await js(`document.querySelector(${q(sel)}).focus()`); await send('Input.insertText', { text: words }); };
  const key = async (name, code, more = {}, both = {}) => { for (const kind of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type: kind, key: name, code: name, windowsVirtualKeyCode: code, ...(kind === 'keyDown' ? more : {}), ...both }); };
  const enter = (both = {}) => key('Enter', 13, { text: '\r' }, both);
  const choose = (sel, value) => js(`(s => { s.value = ${q(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); })(document.querySelector(${q(sel)}))`);
  /** A real click with the mouse at a place, or in the middle of an element: it also moves the caret, as a person's click does. */
  const tapAt = async (x, y) => { for (const kind of ['mouseMoved', 'mousePressed', 'mouseReleased']) await send('Input.dispatchMouseEvent', { type: kind, x, y, button: kind === 'mouseMoved' ? 'none' : 'left', buttons: kind === 'mousePressed' ? 1 : 0, clickCount: kind === 'mouseMoved' ? 0 : 1 }); };
  // It waits until the element is there, stands still and nothing covers it: a window slides in, one that just closed still lies over the page for a moment, and so does the calm change from one tab to another.
  const tap = async (sel, start = '') => tapAt(...await until(() => js(`(b => { if (!b) return null; b.scrollIntoView({ block: 'nearest' }); const r = b.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, at = [x, y].join(), still = window.tapped === at;
    window.tapped = at;
    return still && !document.getAnimations().some(a => String(a.effect && a.effect.pseudoElement).startsWith('::view-transition')) && b.contains(document.elementFromPoint(x, y)) ? [x, y] : null; })([...document.querySelectorAll(${q(sel)})].find(b => b.textContent.trim().startsWith(${q(start)})))`), `something to click: ${sel} ${start}`));
  /**
   * The page gets the answer to its next request of this kind ("POST api/jira/work", or a part of that) only when the function that this gives is called.
   * The server has it at once. So a test decides when an answer is late, and which of two is first.
   */
  let slows = 0;
  const slow = async kind => {
    const name = `late${++slows}`;
    await js(`(real => { let once = false; window.fetch = (url, how) => { const answer = real(url, how); if (once || !((how && how.method) || 'GET').concat(' ', url).includes(${q(kind)})) return answer; once = true; return new Promise(go => { window.${name} = () => go(answer); }); }; })(window.fetch)`);
    return async () => { await until(() => js(`typeof window.${name} === 'function'`), `a request for ${kind}`); await js(`window.${name}()`); };
  };
  /** What the page made the server do, of one kind: sets, asks, starts ... */
  const did = kind => f.calls.filter(c => c[0] === kind).map(c => c.slice(1));
  /** Waits until the page answers exactly this. */
  const eq = (ask, want, what) => until(async () => { const got = await (typeof ask === 'string' ? js(ask) : ask()); if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(JSON.stringify(got)); return true; }, what);
  return { ...page, app, f, here, phone, now, shop, news, text, count, click, tap, tapAt, shows, has, type, key, enter, choose, slow, did, eq };
}

test('Jira: the tab shows the board, a session puts its state on its ticket, and you find and search tickets', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 180_000 }, async t => {
  const p = await withJira(t, { real: true, sessions: [
    { id: 'aaa', state: 'waiting', title: 'SHOP-7 currency', more: { waitingFor: 'permission prompt' } },
    { id: 'bbb', state: 'busy', title: 'Beta' },
    { id: 'ccc', state: 'idle', title: 'Gamma', gift: true }] });
  const { f, js, send, now } = p;
  f.job({ key: 'SHOP-12', session: 'bbb' });                                       // Claude Watch started bbb for this ticket
  f.job({ key: 'SHOP-15', state: 'starting' });                                    // and this one has no session yet

  // The tab "Now" shows: nobody looks at Jira, so nothing asks for it.
  await until(async () => await js("[...document.querySelectorAll('.count .num')].map(e => e.textContent).join(' ')") === '1 1 0 1', 'the sessions');
  assert.deepEqual(await js("[...document.querySelectorAll('.tabs button')].map(b => b.textContent + ':' + b.getAttribute('aria-current'))"), ['Now:page', 'Statics:false', 'Videos:false', 'Chat:false', 'Kafa Brain:false', 'Jira:false', 'Connectors & skills:false']);
  await sleep(3500);
  assert.deepEqual([f.asked.view, await p.count('#jira select'), await js("document.getElementById('jira').hidden")], [0, 0, true]);

  // A click on the tab: the address says so, and the board is there with a column for each status.
  await p.click('#tab-jira');
  await until(() => js('columnsOf().length === 3'), 'the board');
  assert.deepEqual(await js("[location.hash, ...['now', 'report', 'jira', 'findbox'].map(id => document.getElementById(id).hidden), document.getElementById('tab-jira').getAttribute('aria-current')]"), ['#jira', true, true, false, true, 'page']);
  assert.deepEqual(await js('columnsOf()'), [['To Do', '3', 'SHOP-7 SHOP-9 SHOP-21'], ['In Progress', '2', 'SHOP-15 SHOP-12'], ['Done', '1', 'SHOP-3']]);
  assert.deepEqual(await js("[...document.querySelectorAll('.jcol')].map(c => c.className + ' / ' + c.getAttribute('aria-label'))"), ['jcol todo / To Do: 3 tickets', 'jcol doing / In Progress: 2 tickets', 'jcol done / Done: 1 ticket']);
  // A ticket with a session has that session's state: by its title, by what Claude Watch started, and by its branch.
  await until(async () => (await js("cardOf('SHOP-9')"))[0] === 'Finished' && (await js("cardOf('SHOP-7')"))[0] === 'Needs you', 'the states of the sessions');
  assert.deepEqual(await js("['SHOP-7', 'SHOP-12', 'SHOP-15', 'SHOP-9', 'SHOP-21'].map(cardOf)"), [
    ['Needs you', 'Prices show the wrong currency in the basket', 'Bug · Highest', 'Sam Lee', 'changed 11 h ago'],
    ['Working', 'The cart loses items after sign-in', 'Bug · High', 'Sam Lee', 'changed 2 days ago'],
    ['Starting', 'Show the delivery date on the order page', 'Story · Medium', 'Kim Park', 'changed 1 day ago'],
    ['Finished', 'Add a gift message to an order', 'Story · Low', 'Unassigned', 'changed 3 days ago'],
    ['Write the help text for returns', 'Task · Lowest', 'Ana Ruiz', 'changed 40 days ago']]);
  assert.deepEqual(await js("[...document.querySelectorAll('#j-board .jchip')].map(c => c.className).sort()"), ['jchip finished', 'jchip needs', 'jchip starting', 'jchip working']);
  assert.match(await p.text('#j-bar .jmeta'), /^6 tickets · read (just now|\d min ago) · example\.atlassian\.net through Atlassian$/);

  // "/" jumps to the find box. It looks at the key, the title and the assignee.
  await p.key('/', 191, { text: '/' });
  assert.equal(await js("document.activeElement === document.querySelector('#j-bar .find input')"), true);
  await send('Input.insertText', { text: 'ana' });
  assert.deepEqual(await js('columnsOf()'), [['To Do', '1 of 3', 'SHOP-21'], ['In Progress', '0 of 2', ''], ['Done', '0 of 1', '']]);
  assert.match(await p.text('#j-bar .jmeta'), /^1 of 6 tickets · /);
  const find = async words => { await js("(i => { i.value = ''; i.dispatchEvent(new Event('input')); i.focus(); })(document.querySelector('#j-bar .find input'))"); await send('Input.insertText', { text: words }); return js("columnsOf().map(c => c[2]).join('|')"); };
  assert.deepEqual([await find('shop-1'), await find('CURRENCY'), await find('kim park')], ['|SHOP-15 SHOP-12|', 'SHOP-7||', '|SHOP-15|']);
  await find('zzz');
  assert.deepEqual(await js("(n => [n.hidden, n.textContent])(document.querySelector('.jnone'))"), [false, 'No ticket matches "zzz".']);
  await p.key('Escape', 27);
  assert.deepEqual(await js("[document.querySelector('#j-bar .find input').value, columnsOf().map(c => c[1]).join(' '), document.querySelector('.jnone').hidden]"), ['', '3 2 1', true]);

  // Another search: the select sends it at once. What Jira says is text on the page, never HTML.
  assert.deepEqual(await js("(s => [s.getAttribute('aria-label'), s.value, [...s.options].map(o => o.value + '=' + o.textContent)])(document.querySelector('#j-bar select'))"),
    ['Which tickets', 'mine', ['mine=Mine, not done', 'mine-all=Mine, also done', 'open=All open tickets', 'own=My own search']]);
  f.set({ lists: { open: [ticket('SHOP-40', `Open one ${EVIL}`, `Waiting ${EVIL}`, 'other', { assignee: EVIL, type: EVIL, priority: '', updated: now - 5 * DAY })] } });
  await p.choose('#j-bar select', 'open');
  await until(async () => (await js('columnsOf()')).length === 1, 'the other search');
  assert.deepEqual([p.did('set'), await js('columnsOf()'), await js("cardOf('SHOP-40')"), await js("document.querySelector('.jcol').className")],
    [[[{ filter: 'open' }]], [[`Waiting ${EVIL}`, '1', 'SHOP-40']], [`Open one ${EVIL}`, EVIL, EVIL, 'changed 5 days ago'], 'jcol other']);
  assert.deepEqual(await js("[window.hacked === undefined, document.querySelectorAll('#jira img').length]"), [true, 0]);

  // Your own search: you type it first, and only Apply sends it. When Jira does not understand it, its words show and the tickets stay.
  await p.choose('#j-bar select', 'own');
  assert.deepEqual(await js("(i => [i.value, document.activeElement === i, i.getAttribute('aria-label'), document.querySelector('.jown button').disabled])(document.querySelector('.jown input'))"),
    ['statusCategory != Done ORDER BY updated DESC', true, 'JQL search', false]);              // it starts with the search that shows now, to change it
  assert.deepEqual([p.did('set').length, await js('jira.typed()')], [1, false]);
  f.refuse('set', 'bad-search', `Jira did not understand this search: ${EVIL}`);
  await js("(i => { i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })(document.querySelector('.jown input'))");
  await send('Input.insertText', { text: 'project = SHOP AND nonsense' });
  assert.deepEqual(await js("[document.querySelector('.jown button').disabled, jira.typed()]"), [false, true]);
  await p.enter();
  await p.shows('#j-lines .jline.warn', /^Jira did not understand this search: <img src=x/);
  assert.deepEqual([await js("columnsOf().length"), await js("document.querySelector('#j-bar select').value"), await js("document.querySelector('.jown input').value")], [1, 'own', 'project = SHOP AND nonsense']);
  const answer = f.hold('set');                                                    // Jira takes its time: the page says that it searches, and a second click does nothing
  await p.click('.jown button', 'Apply');
  await p.click('.jown button', 'Searching');
  assert.deepEqual(await js("[document.querySelector('.jown button').textContent, document.querySelector('.jown button').disabled, document.querySelector('#j-bar select').disabled]"), ['Searching…', true, true]);
  answer();
  await until(() => js("!document.querySelector('#j-lines .jline.warn') && (b => b.disabled && b.textContent === 'Apply')(document.querySelector('.jown button'))"), 'the own search');
  assert.deepEqual(p.did('set').slice(1), [[{ filter: 'own', jql: 'project = SHOP AND nonsense' }], [{ filter: 'own', jql: 'project = SHOP AND nonsense' }]]);
  assert.deepEqual(await js("[document.querySelector('#j-bar select').value, document.querySelector('.jown input').value, jira.typed()]"), ['own', 'project = SHOP AND nonsense', false]);

  // What the last read said, and that there are more tickets than Claude Watch reads.
  f.set({ problem: `The search has a mistake ${EVIL}`, capped: true, total: 777, reading: true });
  await p.news();
  await p.shows('#j-lines', /The search has a mistake <img[\s\S]*Only the 500 that changed last are shown\./);
  assert.match(await p.text('#j-bar .jmeta'), /^777 tickets · reading them again… · /);
  assert.equal(await js("document.querySelector('#j-bar button.tool').classList.contains('busy')"), true);
  // More than one Jira connector: a small select chooses.
  assert.equal(await p.count('#j-bar .jsrc'), 0);
  f.set({ sources: [{ id: 'a', name: 'Atlassian', from: 'claude.ai' }, { id: 'b', name: `jira-work ${EVIL}`, from: 'added in Claude Code' }] });
  await p.news();
  await p.has('#j-bar .jsrc select');
  assert.deepEqual(await js("(s => [s.getAttribute('aria-label'), s.value, [...s.options].map(o => o.textContent)])(document.querySelector('.jsrc select'))"), ['Connector', 'a', ['Atlassian (claude.ai)', `jira-work ${EVIL} (added in Claude Code)`]]);
  await p.choose('.jsrc select', 'b');
  await p.shows('#j-bar .jmeta', /through jira-work <img src=x/);
  assert.deepEqual(p.did('set').pop(), [{ source: 'b' }]);
  // Refresh reads the tickets again.
  assert.equal(p.did('refresh').length, 0);
  await p.click('#j-bar button.tool', 'Refresh');
  await until(() => p.did('refresh').length === 1, 'a fresh read');

  // Eight statuses do not fit side by side: the board scrolls sideways and shows that there is more, and a long column scrolls by itself.
  f.set({ tickets: board(now), filter: 'mine', problem: '', capped: false, total: null, reading: false });
  await p.news();
  await until(async () => (await js('columnsOf()')).length === 8 && await js("getComputedStyle(document.getElementById('j-right')).visibility === 'visible'"), 'eight columns and the arrow to the right');
  assert.deepEqual(await js("(w => [w.classList.contains('more-right'), w.classList.contains('more-left'), getComputedStyle(document.getElementById('j-right')).visibility, getComputedStyle(document.getElementById('j-left')).visibility])(document.getElementById('j-wrap'))"), [true, false, 'visible', 'hidden']);
  assert.deepEqual(await js("[[...new Set([...document.querySelectorAll('.jcol')].map(c => Math.round(c.getBoundingClientRect().width)))], document.documentElement.scrollWidth <= innerWidth, [...document.querySelectorAll('.jcol')].every(c => c.getBoundingClientRect().bottom <= innerHeight), (l => l.scrollHeight > l.clientHeight)(document.querySelector('.jlist'))]"),
    [[272], true, true, true]);
  await p.click('#j-right');
  await until(() => js("document.getElementById('j-wrap').classList.contains('more-left')"), 'the board to move');
  assert.deepEqual([await js('window.hacked'), p.errors], [undefined, []]);
});

test('Jira: every state has a card in plain words with its steps, and "Try again" looks once more', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 120_000 }, async t => {
  const p = await withJira(t, { hash: 'jira', jira: false });
  const { f, js, app, now } = p;
  /** The card of the state: its kind, title, words, steps (without their buttons), commands, and its own buttons. */
  const card = () => js(`(c => (c ? [c.className, c.querySelector('h2').textContent, [...c.querySelectorAll(':scope > p')].map(x => x.textContent),
    [...c.querySelectorAll('li')].map(li => [...li.childNodes].filter(n => n.nodeName !== 'BUTTON').map(n => n.textContent).join('')),
    [...c.querySelectorAll('code')].map(x => x.textContent), [...c.querySelectorAll(':scope > button')].map(b => b.textContent + (b.disabled ? ' (off)' : ''))] : null))(document.querySelector('#j-state .jcard'))`);
  const parts = () => js("['j-bar', 'j-chips', 'j-wrap'].map(id => document.getElementById(id).hidden)");
  const says = async (more, want, what) => { f.set(more); await p.news(); await p.eq(card, want, what); };

  // Claude Watch gives no answer about Jira at all: the card says so in the server's words, and "Try again" asks once more.
  await p.eq(card, ['jcard error', 'The tickets could not be read', ['Not found.'], [], [], ['Try again']], 'no answer');
  assert.deepEqual([await parts(), await js("document.getElementById('jira').hidden")], [[true, true, true], false]);
  f.set({ state: 'starting', tickets: [], at: 0 });
  f.on(app);
  await p.click('#j-state button', 'Try again');
  // Your Claude Code starts: a calm card with what it does now. No board and no search yet.
  await p.eq(card, ['jcard starting', 'Getting your tickets…', [NOTES.starting], [], [], []], 'starting');
  assert.deepEqual(await parts(), [true, true, true]);
  await says({ note: 'Waiting for the connector "Atlassian"…' }, ['jcard starting', 'Getting your tickets…', ['Waiting for the connector "Atlassian"…'], [], [], []], 'what it does now');
  await says({ state: 'off', note: '' }, ['jcard starting', 'Getting your tickets…', ['Starting your Claude Code, which reads Jira…'], [], [], []], 'not started yet');

  // No Jira connector: the three steps, each command as code that one click selects, and the long one with "Copy".
  const add = 'claude mcp add --scope user --transport http atlassian https://mcp.atlassian.com/v2/mcp';
  await says({ state: 'none' }, ['jcard none', 'Jira is not connected yet', [NOTES.none],
    [`Open a terminal and type: ${add}`, 'Type: claude and in Claude type /mcp, choose atlassian and sign in with your Atlassian account.', 'Come back here and click Try again.'], [add, 'claude', '/mcp'], ['Try again']], 'no connector');
  assert.deepEqual(await js("[document.querySelector('#j-state ol').className, [...document.querySelectorAll('#j-state code')].map(c => getComputedStyle(c).userSelect), [...document.querySelectorAll('#j-state li button')].map(b => b.textContent)]"),
    ['p-steps', ['all', 'all', 'all'], ['Copy']]);
  await js("navigator.clipboard.writeText = async text => { window.copied = text; }");
  await p.click('#j-state li button', 'Copy');
  await p.eq("[window.copied, document.querySelector('#j-state li button').textContent]", [add, 'Copied'], 'the command is copied');
  // "Try again" tells Claude Watch to look once more. When that is refused, the reason shows and the card stays.
  f.refuse('set', 'busy', `Your Claude Code is still starting. ${EVIL}`);
  await p.click('#j-state button', 'Try again');
  await p.shows('#j-lines .jline.warn', /^Your Claude Code is still starting\. <img src=x/);
  assert.deepEqual([p.did('set'), (await card())[0], await js("document.querySelector('#j-lines .jline.warn').getAttribute('role')")], [[[{ again: true }]], 'jcard none', 'alert']);
  // While it looks the button waits, and a second click does nothing.
  const go = f.hold('set');
  f.set({ again: { state: 'signin' } });
  await p.click('#j-state button', 'Try again');
  await p.eq(() => js("(b => [b.textContent, b.disabled])(document.querySelector('#j-state .jcard > button'))"), ['One moment…', true], 'the button waits');
  await p.click('#j-state button', 'One moment');
  go();
  await p.eq(card, ['jcard signin', 'Jira needs a sign-in', [NOTES.signin], ['In Claude Code type /mcp, choose Atlassian and sign in. Then click Try again.'], ['/mcp'], ['Try again']], 'a sign-in is needed');
  assert.deepEqual([p.did('set').length, await p.count('#j-lines .jline')], [2, 0]);

  await says({ state: 'old' }, ['jcard old', 'Claude Code needs an update', [NOTES.old], ['Update Claude Code: type claude update in a terminal.'], ['claude update'], ['Try again']], 'an old Claude Code');
  await says({ state: 'noclaude' }, ['jcard noclaude', 'Claude Code was not found', [NOTES.noclaude], [], [], ['Try again']], 'no Claude Code');
  await says({ state: 'error' }, ['jcard error', 'The tickets could not be read', [NOTES.error], [], [], ['Try again']], 'an error');
  // A state that this page does not know yet shows as it comes, and all of it is text.
  await says({ state: 'later', note: `Something new ${EVIL}`, steps: [`Type: claude ${EVIL}`, EVIL] },
    ['jcard error', 'The tickets could not be read', [`Something new ${EVIL}`], [`Type: claude ${EVIL}`, EVIL], [`claude ${EVIL}`], ['Try again']], 'an unknown state');
  assert.deepEqual(await js("[window.hacked === undefined, document.querySelectorAll('#jira img').length]"), [true, 0]);

  // Tickets from before show at once, with their age, while Claude Code starts again.
  await says({ state: 'starting', tickets: few(now), at: Date.now() - 11 * HOUR }, null, 'old tickets and no card');
  assert.deepEqual([await parts(), (await js('columnsOf()')).map(c => c[1]).join(' '), await p.text('#j-lines'), await js("document.querySelector('#j-lines p').className")],
    [[false, false, false], '3 2 1', `These tickets were read 11 h ago. ${NOTES.starting}`, 'jline old']);
  assert.match(await p.text('#j-bar .jmeta'), /^6 tickets · read 11 h ago · example\.atlassian\.net through Atlassian$/);
  // They also stay below a card that says what is wrong.
  await says({ state: 'none' }, ['jcard none', 'Jira is not connected yet', [NOTES.none], STEPS.none.map(s => s.replace('   ', ' ')), [add, 'claude', '/mcp'], ['Try again']], 'no connector, with old tickets');
  assert.deepEqual([await parts(), await p.text('#j-lines')], [[false, false, false], 'These tickets were read 11 h ago. They can be out of date.']);

  // Jira answered, and the search finds nothing: a quiet card, and the search stays in reach.
  await says({ state: 'ready', tickets: [], at: Date.now() }, ['jcard empty', 'No tickets', ['Jira has no tickets for "Mine, not done".'], [], [], []], 'no tickets');
  assert.deepEqual([await parts(), await p.count('#j-bar select'), await p.count('#j-lines p')], [[false, true, true], 1, 0]);
  await says({ at: 0 }, ['jcard starting', 'Getting your tickets…', ['Reading the tickets…'], [], [], []], 'the first read');
  await says({ at: Date.now(), problem: 'Jira did not answer in time.' }, null, 'a failed read has its own line');
  assert.equal(await p.text('#j-lines'), 'Jira did not answer in time.');

  // The server stops answering about Jira while the tab shows: after a few tries a line says so, and it goes when the answers are back.
  f.set({ tickets: few(now), problem: '' });
  await p.news();
  await p.eq('columnsOf().length', 3, 'the board is back');
  app.jira = null;
  await p.news();
  assert.equal(await p.count('#j-lines p'), 0, 'one lost answer is not worth a line');
  await p.news();
  await p.news();
  await p.shows('#j-lines .jline.warn', /^No news about the tickets: Not found\.$/);
  assert.equal(await js('columnsOf().length'), 3);
  f.on(app);
  await p.news();
  await p.eq(() => p.count('#j-lines p'), 0, 'the line is gone');
  assert.deepEqual([await js('window.hacked'), p.errors], [undefined, []]);
});

test('Jira: a ticket opens in a window with its details, and what other people wrote stays text', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 120_000 }, async t => {
  const p = await withJira(t, { hash: 'jira=SHOP-12' });
  const { f, js, now } = p;
  const facts = () => js("[...document.querySelectorAll('#ticket dl.facts > *')].map(e => e.textContent)");
  const said = sel => js(`[...document.querySelectorAll(${JSON.stringify(sel)})].map(e => (e.className ? e.className + '|' : '') + e.textContent)`);
  const top = () => js("[(s => (s ? s.className + '|' + s.textContent : ''))(document.querySelector('#t-state .state')), document.querySelector('#t-state .jkey').textContent, document.getElementById('t-title').textContent]");
  const open = async key => { await p.click('#j-board .jt', key); await p.has(`#ticket[open] .tfold`); };
  const close = async () => { await p.click('#t-close'); await p.has('#ticket[open]', 0); };

  // The address names a ticket: its window opens at once, and the caret is on its close button.
  await p.has('#ticket[open] .tcomment', 2);
  await p.has('#ticket .p-row');
  assert.deepEqual([await js("[location.hash, document.getElementById('jira').hidden, document.activeElement.id]"), await top()],
    [['#jira=SHOP-12', false, 't-close'], ['state jcat doing|In Progress', 'SHOP-12', 'The cart loses items after sign-in']]);
  const all = await facts();
  assert.deepEqual(all.slice(0, 11), ['Type', 'Bug', 'Priority', 'High', 'Assignee', 'Sam Lee', 'Reporter', 'Ana Ruiz', 'Changed', '2 days ago', 'Created']);
  assert.match(all[11], /^\d{1,2} \w{3}(,? \d\d:\d\d| \d{4})$/);
  assert.deepEqual([all[12], await said('#ticket .tlabels span')], ['Labels', ['cart', 'checkout']]);
  // The link to Jira opens in a new tab, and that tab cannot reach back to this page.
  assert.deepEqual(await js("(a => [a.textContent, a.getAttribute('href'), a.target, a.rel])(document.querySelector('#ticket a.jout'))"), ['Open in Jira', 'https://example.atlassian.net/browse/SHOP-12', '_blank', 'noopener noreferrer']);
  // The description is Markdown, shown with real elements. The comments have their author and their day.
  assert.deepEqual(await said('#ticket .tfold .said > *'), ['When a visitor signs in, the cart is empty.', 'Steps', 'bullet num|1.Put two items in the cart', 'bullet num|2.Sign in', 'Expected: both items are still there. See cart/merge.js.']);
  assert.deepEqual([await said('#ticket .tfold strong'), await said('#ticket .tfold code'), await said('#ticket h3')], [['Steps'], ['cart/merge.js'], ['Description', 'Comments2', 'Ask Claude about this ticket', 'Work on this ticket']]);
  assert.deepEqual(await js("[...document.querySelectorAll('#ticket .tcomment')].map(c => [c.querySelector('.tby b').textContent, /^\\d{1,2} \\w{3}/.test(c.querySelector('.tby small').textContent), c.querySelector('.said').textContent])"),
    [['Ana Ruiz', true, 'It also happens on the phone.'], ['Sam Lee', true, 'I can see it: the session cart is not merged.']]);
  assert.deepEqual(p.did('ticket'), [['SHOP-12']]);
  await close();
  assert.equal(await js('location.hash'), '#jira');

  // A ticket full of HTML, with an address that is no web address: every word of it is text, and there is no link.
  const evil = ticket('SHOP-66', `Title ${EVIL}`, `Doing ${EVIL}`, 'doing', { type: EVIL, priority: EVIL, assignee: EVIL, reporter: EVIL, labels: [EVIL, 'ok'], created: now - DAY, updated: now - 11 * HOUR, url: 'javascript:alert(1)',
    description: `Hello ${EVIL}\n\n[a link](https://other.example.com/x) and <script>window.hacked = 2</script>\n\n- ${EVIL}\n\n\`\`\`\n${EVIL}\n\`\`\`\n\n| ${EVIL} |`,
    comments: [{ author: EVIL, at: now - HOUR, text: `Look **${EVIL}** and \`${EVIL}\`` }] });
  const longOne = ticket('SHOP-77', 'A long one', 'To Do', 'todo', { updated: now - 12 * HOUR, description: long(now).description, commentsTotal: 45,
    comments: Array.from({ length: 30 }, (x, i) => ({ author: i % 2 ? 'Sam Lee' : 'Ana Ruiz', at: now - (40 - i) * HOUR, text: `Comment ${i + 16}` })) });
  let tickets = [...few(now), evil, longOne];
  f.set({ tickets });
  await p.news();
  await open('SHOP-66');
  await p.has('#ticket .tcomment');
  assert.deepEqual([await top(), (await facts()).slice(0, 10), await said('#ticket .tlabels span')],
    [[`state jcat doing|Doing ${EVIL}`, 'SHOP-66', `Title ${EVIL}`], ['Type', EVIL, 'Priority', EVIL, 'Assignee', EVIL, 'Reporter', EVIL, 'Changed', '11 h ago'], [EVIL, 'ok']]);
  assert.deepEqual(await said('#ticket .tfold .said > *'), [`Hello ${EVIL}`, 'a link and <script>window.hacked = 2</script>', `bullet|•${EVIL}`, `${EVIL}\n`, `grid|| ${EVIL} |\n`]);
  assert.deepEqual(await js("(c => [c.querySelector('.tby b').textContent, c.querySelector('.said').textContent, c.querySelector('strong').textContent, c.querySelector('code').textContent])(document.querySelector('#ticket .tcomment'))"),
    [EVIL, `Look ${EVIL} and ${EVIL}`, EVIL, EVIL]);
  assert.deepEqual(await js("[document.querySelectorAll('#ticket a').length, document.querySelectorAll('#ticket img, #ticket script, #jira img').length, window.hacked === undefined]"), [0, 0, true]);
  // Only a plain https address ever becomes a link, also for a pull request.
  assert.deepEqual(await js(`['javascript:alert(1)', 'JavaScript:alert(1)', 'http://example.com/', 'https://example.com/"onmouseover="x', ' https://example.com/', 'https://example.com/a b', 'data:text/html,x', '//example.com/',
    'https://user@example.com/', 'https://example.com\\\\@other.example/', 'https://', '', null, 42].map(u => outside(u, 'x') === null && prLink({ url: u, n: 1 }) === null)`), Array(14).fill(true));
  assert.deepEqual(await js("(a => [a.tagName, a.getAttribute('href'), a.target, a.rel, a.className])(outside('https://example.com/x?y=1#z', 'c'))"), ['A', 'https://example.com/x?y=1#z', '_blank', 'noopener noreferrer', 'c']);
  await close();

  // A long description shows its first part, and of many comments the last three. Both open with one click, and stay open.
  await open('SHOP-77');
  await p.has('#ticket .tcomment', 3);
  assert.deepEqual([await said('#ticket .tcomment .said'), await said('#ticket button.more'), await said('#ticket h3 small'), await js("(d => [d.className, d.clientHeight])(document.querySelector('#ticket .tfold'))")],
    [['said|Comment 43', 'said|Comment 44', 'said|Comment 45'], ['more|Show all of it', 'more|Show 27 older comments'], ['the last 30 of 45'], ['tfold cut', 300]]);
  await p.click('#ticket button.more', 'Show all of it');
  assert.deepEqual([await said('#ticket button.more'), await js("(d => [d.className, d.clientHeight > 400, d.querySelectorAll('pre').length])(document.querySelector('#ticket .tfold'))")], [['more|Show 27 older comments'], ['tfold', true, 2]]);
  await p.click('#ticket button.more', 'Show 27 older');
  assert.deepEqual([await p.count('#ticket .tcomment'), (await said('#ticket .tcomment .said'))[0], await p.count('#ticket button.more'), await p.count('#ticket .tfold.cut')], [30, 'said|Comment 16', 0, 0]);
  await close();
  await open('SHOP-77');                                                         // the next time it is folded again
  await p.has('#ticket .tfold.cut');
  assert.equal(await p.count('#ticket .tcomment'), 3);

  // A key that Jira does not have: the window says so in the server's words. There is nothing to ask about, and "Try again" reads once more.
  await js("location.hash = 'jira=SHOP-999'");
  await p.shows('#ticket .p-warn', /^Jira has no ticket SHOP-999\.$/);
  assert.deepEqual([await top(), await facts(), await said('#ticket h3'), await p.count('#ticket textarea')], [['', 'SHOP-999', 'This ticket cannot be shown'], [], [], 0]);
  tickets = [...tickets, ticket('SHOP-999', 'A new ticket', 'To Do', 'todo', { updated: now - 13 * HOUR })];
  f.set({ tickets });
  await p.click('#ticket .tgo button', 'Try again');
  await p.eq(top, ['state jcat todo|To Do', 'SHOP-999', 'A new ticket'], 'the ticket after another try');
  assert.deepEqual([await said('#ticket .tfold .said'), await said('#ticket h3'), await p.count('#ticket textarea')], [['said quiet|No description.'], ['Description', 'Comments', 'Ask Claude about this ticket', 'Work on this ticket'], 1]);

  // The ticket changes in Jira while its window is open: the top follows the board at once, and the details are read again, once.
  const change = more => { tickets = tickets.map(x => (x.key === 'SHOP-999' ? { ...x, ...more } : x)); f.set({ tickets }); return p.news(); };
  const reads = p.did('ticket').length;
  f.refuse('ticket', 'not-ready', 'Jira is not ready yet.');                      // this read fails: what shows stays, without a warning
  await change({ status: 'In Review', category: 'doing', title: 'A new ticket, changed', updated: Date.now(), description: 'Now with **more** words.' });
  await p.eq(top, ['state jcat doing|In Review', 'SHOP-999', 'A new ticket, changed'], 'the top follows the board');
  await p.eq(() => p.did('ticket').length, reads + 1, 'one more read');
  await p.news();
  await p.news();
  assert.deepEqual([p.did('ticket').length, await said('#ticket .tfold .said'), await p.count('#ticket .p-warn:not([hidden])'), (await facts()).slice(6)], [reads + 1, ['said quiet|No description.'], 0, ['Changed', 'just now']]);
  await change({ updated: Date.now() + 1000, assignee: 'Kim Park' });
  await p.eq(() => said('#ticket .tfold .said'), ['said|Now with more words.'], 'the new description');
  assert.deepEqual([p.did('ticket').length, (await facts()).slice(4, 6), await js('window.hacked'), p.errors], [reads + 2, ['Assignee', 'Kim Park'], undefined, []]);
});

test('Jira: the ticket window closes with Escape, the caret goes back to its card, and a late answer never shows in another window', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 120_000 }, async t => {
  const p = await withJira(t, { hash: 'jira', sessions: [
    { id: 'aaa', state: 'busy', title: 'SHOP-12 cart merge', tail: [{ type: 'pr-link', prUrl: 'https://github.com/example/shop/pull/12', prNumber: 12 }] },
    { id: 'bbb', state: 'waiting', title: 'Other work', more: { waitingFor: 'permission prompt' } }] });
  const { f, js } = p;
  /** Is the window open, what the address says, and where the caret is: the key of a ticket card, or the id or kind of another element. */
  const state = () => js("[document.getElementById('ticket').open, location.hash, (a => (a.classList.contains('jt') ? a.querySelector('.jkey').textContent : a.id || a.className || a.tagName))(document.activeElement)]");
  const title = () => js("document.getElementById('t-title').textContent");
  await p.eq('columnsOf().length', 3, 'the board');

  // With the keys: Enter on a card opens its window, Tab goes through it in the order of the page, Escape closes it.
  await js("[...document.querySelectorAll('#j-board .jt')].find(b => b.textContent.startsWith('SHOP-7')).focus()");
  await p.enter();
  await p.has('#ticket[open] .tfold');
  assert.deepEqual([await state(), await title()], [[true, '#jira=SHOP-7', 't-close'], 'Prices show the wrong currency in the basket']);
  const order = [];
  for (let i = 0; i < 3; i++) { await p.key('Tab', 9); order.push(await js("(a => a.tagName + ':' + (a.getAttribute('aria-label') || a.textContent))(document.activeElement)")); }
  assert.deepEqual(order, ['A:Open in Jira', 'TEXTAREA:Your question about this ticket', 'BUTTON:Work on this ticket']);
  await p.key('/', 191, { text: '/' });                                          // "/" belongs to the board: here it does nothing
  assert.deepEqual(await state(), [true, '#jira=SHOP-7', 'p-btn main']);
  await p.key('Escape', 27);
  await p.eq(state, [false, '#jira', 'SHOP-7'], 'closed, and back on the card');

  // With the mouse: the cross closes it, and so does a click next to the window.
  await p.tap('#j-board .jt', 'SHOP-9');
  await p.has('#ticket[open] .tfold');
  assert.deepEqual(await state(), [true, '#jira=SHOP-9', 't-close']);
  f.job({ key: 'SHOP-9', state: 'starting' });                                     // the board draws this card again while the window is open: the caret finds the new one
  await p.news();
  await p.eq("cardOf('SHOP-9')[0]", 'Starting', 'the chip on the card');
  await p.tap('#t-close');
  await p.eq(state, [false, '#jira', 'SHOP-9'], 'closed with the cross');
  await p.tap('#j-board .jt', 'SHOP-21');
  await p.has('#ticket[open] .tfold');
  // The mouse selects text in the window and ends next to it: that is no click next to the window, so it stays open.
  const [x, y] = await js("(r => [r.left + r.width / 2, r.top + r.height / 2])(document.getElementById('t-title').getBoundingClientRect())");
  for (const [type, at, buttons] of [['mouseMoved', [x, y], 0], ['mousePressed', [x, y], 1], ['mouseMoved', [60, 30], 1], ['mouseMoved', [8, 8], 1], ['mouseReleased', [8, 8], 0]]) {
    await p.send('Input.dispatchMouseEvent', { type, x: at[0], y: at[1], button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
  }
  await sleep(150);
  assert.deepEqual((await state()).slice(0, 2), [true, '#jira=SHOP-21'], 'the mouse came from inside the window');
  await p.tapAt(8, 8);
  await p.eq(state, [false, '#jira', 'SHOP-21'], 'closed with a click next to it');

  // Jira answers late, and another ticket is open by then: that answer is dropped.
  const first = p.did('ticket').length, late = f.hold('ticket');
  await p.tap('#j-board .jt', 'SHOP-7');
  await p.eq(() => js("[...document.querySelectorAll('#t-body h3')].map(h => h.textContent)[0]"), 'Loading…', 'the window waits for the details');
  assert.equal(await title(), 'Prices show the wrong currency in the basket');     // the board knows this much already
  await js("document.querySelector('#ticket textarea').focus()");
  await js("location.hash = 'jira=SHOP-12'");
  await p.has('#ticket[open] .tcomment', 2);
  assert.deepEqual(await state(), [true, '#jira=SHOP-12', 't-close'], 'the caret is at the top of the next ticket, not lost with the field it was in');
  late();
  await sleep(400);
  assert.deepEqual([await title(), await p.count('#ticket .tcomment'), p.did('ticket').slice(first)], ['The cart loses items after sign-in', 2, [['SHOP-7'], ['SHOP-12']]]);
  // And when the window is closed by then, nothing opens again.
  const later = f.hold('ticket');
  await js("location.hash = 'jira=SHOP-15'");
  await p.eq(title, 'Show the delivery date on the order page', 'the next ticket');
  await p.key('Escape', 27);
  await p.eq(state, [false, '#jira', 'SHOP-7'], 'closed while it waited');          // the caret is back where the first of them was opened
  later();
  await sleep(400);
  assert.deepEqual([await state(), await js("document.getElementById('t-body').textContent")], [[false, '#jira', 'SHOP-7'], '']);

  // The sessions of a ticket are in its window, with the pull request. A click opens the session on top, and Escape goes back one step.
  await p.tap('#j-board .jt', 'SHOP-12');
  await p.has('#ticket[open] .tsession');
  await p.has('#ticket[open] .tcomment', 2);                                    // the sessions show before Jira has answered: wait for the details too
  assert.deepEqual(await js("(r => [r.querySelector('.jchip').className, r.querySelector('.jchip').textContent, r.querySelector('.tsession b').textContent, /^(Just started|For \\d+ min)$/.test(r.querySelector('.tsession small').textContent)])(document.querySelector('#ticket .trow'))"),
    ['jchip working', 'Working', 'SHOP-12 cart merge', true]);
  assert.deepEqual(await js("(a => [a.textContent, a.getAttribute('href'), a.target, a.rel])(document.querySelector('#ticket .trow a.pr'))"), ['Pull request #12', 'https://github.com/example/shop/pull/12', '_blank', 'noopener noreferrer']);
  assert.equal(await js("[...document.querySelectorAll('#ticket h3')].map(h => h.textContent).join('|')"), 'Description|Comments2|Sessions for this ticket|Ask Claude about this ticket|Work on this ticket');
  await p.tap('#ticket .tsession');
  await p.has('#session[open]');
  assert.deepEqual(await js("[document.getElementById('s-title').textContent, document.getElementById('ticket').open]"), ['SHOP-12 cart merge', true]);
  await p.key('Escape', 27);
  await p.has('#session[open]', 0);
  assert.deepEqual(await state(), [true, '#jira=SHOP-12', 'tsession']);
  // Another tab is chosen by the address (the Back button): the window goes with its tab.
  await js("location.hash = 'report'");
  await p.eq(() => js("[document.getElementById('ticket').open, location.hash, document.getElementById('report').hidden, document.getElementById('jira').hidden]"), [false, '#report', false, true], 'the report, without the window');
  assert.deepEqual([await js('window.hacked'), p.errors], [undefined, []]);
});

test('Jira: you ask Claude about a ticket, the answer grows on the page, and you can stop it', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 180_000 }, async t => {
  const p = await withJira(t, { hash: 'jira=SHOP-12' });
  const { f, js, send } = p;
  const turns = () => js("[...document.querySelectorAll('#ticket .talk .turn')].map(t => [...t.children].map(e => e.className + '|' + e.textContent))");
  /** The field, the button "Ask" (empty when it does not show), whether "Stop" shows, the warning below, and whether "New talk" shows. */
  const box = () => js(`(w => [w.querySelector('textarea').value, (b => (b.hidden ? '' : b.textContent + (b.disabled ? ' (off)' : '')))(w.querySelector('.send')), !w.querySelector('.p-btn').hidden,
    (b => (b.hidden ? '' : b.textContent))(document.querySelector('#ticket .write + .p-warn')), !document.querySelector('#ticket .thint button').hidden])(document.querySelector('#ticket .write'))`);
  const title = () => js("document.getElementById('t-title').textContent");
  const drafts = () => js("JSON.parse(sessionStorage.getItem('claude-watch-jira') || '{}').ask || []");
  /** How many times the page asks for the talk in this time. */
  const polls = async ms => { await sleep(300); const n = f.asked.talk; await sleep(ms); return f.asked.talk - n; };
  const Q1 = 'Why does the cart\nlose items?';

  await p.has('#ticket[open] textarea');
  const idle = await js('timers.size');                                            // the clocks of the page itself. One more runs only while an answer is on its way
  assert.deepEqual([await box(), await turns(), (await p.text('#ticket .thint')).trim()], [['', 'Ask (off)', false, '', false], [], 'Claude can read the code in shop and cannot change anything. This uses your plan.']);
  assert.deepEqual(await js("(a => [a.getAttribute('aria-label'), a.placeholder, a.maxLength, a.rows])(document.querySelector('#ticket textarea'))"), ['Your question about this ticket', 'Ask about this ticket', 4000, 1]);
  assert.equal(await polls(2200), 0, 'nothing is asked while no answer is on its way');

  // Shift+Enter makes a new line and the field grows. Enter sends, and a second Enter while it is on its way sends nothing more.
  await p.type('#ticket textarea', 'Why does the cart');
  const one = await js("document.querySelector('#ticket textarea').clientHeight");
  await p.enter({ modifiers: 8 });
  await send('Input.insertText', { text: 'lose items?' });
  assert.deepEqual([await box(), await js("document.querySelector('#ticket textarea').clientHeight") > one, p.did('ask')], [[Q1, 'Ask', false, '', false], true, []]);
  const brief = f.hold('brief');
  await p.enter();
  await p.eq(box, [Q1, 'Asking… (off)', false, '', false], 'the question is on its way');
  await p.enter();
  brief();
  await p.eq(turns, [[`said you|${Q1}`, 'tnote|Claude is thinking…']], 'the question, and that Claude thinks');
  assert.deepEqual([await box(), p.did('ask').length, p.did('ask')[0].slice(0, 2), p.did('ask')[0][2].split('\n').slice(0, 2), await drafts()],
    [['', '', true, '', true], 1, ['SHOP-12', Q1], ['<ticket key="SHOP-12" url="https://example.atlassian.net/browse/SHOP-12">', 'Title: The cart loses items after sign-in'], []]);
  assert.deepEqual(await js("(d => [d.getAttribute('aria-live'), d.getAttribute('aria-busy'), !!document.querySelector('#ticket .tnote .jspin'), timers.size])(document.querySelector('#ticket .talk'))"), ['polite', 'true', true, idle + 1]);
  // While Claude answers, the page asks about once a second, and the text grows. Markdown shows with real elements, HTML stays text.
  const n = await polls(3000);
  assert.ok(n >= 1 && n <= 4, `asked ${n} times in 3 seconds`);                     // one or two fewer when the computer is busy with other things
  f.write('SHOP-12', 'The cart is **merged** too early', 'Reading 2 files…');
  await p.eq(turns, [[`said you|${Q1}`, 'said|The cart is merged too early', 'tnote|Reading 2 files…']], 'the first words');
  f.write('SHOP-12', `, see \`cart/merge.js\`.\n\n${EVIL}`);
  await p.eq(turns, [[`said you|${Q1}`, `said|The cart is merged too early, see cart/merge.js.${EVIL}`, 'tnote|Claude is writing…']], 'more words');
  assert.deepEqual(await js("[document.querySelector('#ticket .turn strong').textContent, document.querySelector('#ticket .turn code').textContent, document.querySelectorAll('#ticket img').length, window.hacked === undefined]"), ['merged', 'cart/merge.js', 0, true]);
  // One answer at a time: a second question waits, and stays in the field.
  await p.type('#ticket textarea', 'And on the phone?');
  await p.enter();
  await p.eq(box, ['And on the phone?', '', true, 'Wait for this answer, or stop it first.', true], 'wait for the answer');
  assert.equal(p.did('ask').length, 1);
  // You read at the end: the window stays there while the answer grows. You scrolled up: it stays where you are.
  await js("(d => { d.scrollTop = d.scrollHeight; })(document.getElementById('ticket'))");
  f.write('SHOP-12', `\n\n${Array.from({ length: 60 }, (x, i) => `Line ${i + 1}`).join('\n\n')}`);
  await p.eq("document.querySelectorAll('#ticket .turn .said:not(.you) p').length", 62, 'a long answer');
  assert.equal(await js("(d => d.scrollHeight - d.scrollTop - d.clientHeight < 3)(document.getElementById('ticket'))"), true);
  await js("document.getElementById('ticket').scrollTop = 0");
  f.write('SHOP-12', '\n\nOne more line');
  await p.eq("document.querySelectorAll('#ticket .turn .said:not(.you) p').length", 63, 'one more line');
  assert.equal(await js("document.getElementById('ticket').scrollTop"), 0);
  // The answer is complete: its size and model in small, "Ask" is back, and the page stops asking.
  f.finish('SHOP-12');
  await p.eq(async () => (await turns())[0].slice(-1), ['tmeta|12 K tokens · claude-opus-5-6'], 'the end of the answer');
  assert.deepEqual([await box(), await js("document.querySelector('#ticket .talk').getAttribute('aria-busy')"), await p.count('#ticket .tnote'), await polls(2200), await js('timers.size')], [['And on the phone?', 'Ask', false, '', true], 'false', 0, 0, idle]);

  // "Stop" ends an answer, and the caret is back in the field.
  await js("document.querySelector('#ticket textarea').focus()");
  await p.enter();
  await p.eq(async () => (await turns()).length, 2, 'the second question');
  f.write('SHOP-12', 'On the phone it');
  await p.eq(async () => (await turns())[1], ['said you|And on the phone?', 'said|On the phone it', 'tnote|Claude is writing…'], 'the second answer starts');
  await p.tap('#ticket .write .p-btn');
  await p.eq(async () => (await turns())[1], ['said you|And on the phone?', 'said|On the phone it', 'p-warn|Stopped.'], 'stopped');
  assert.deepEqual([await box(), p.did('stop'), p.did('ask')[1].slice(0, 2), await js('document.activeElement.tagName')], [['', 'Ask (off)', false, '', true], [['SHOP-12']], ['SHOP-12', 'And on the phone?'], 'TEXTAREA']);
  // An answer that ends badly says why.
  await p.type('#ticket textarea', 'Third');
  await p.enter();
  await p.eq(async () => (await turns()).length, 3, 'the third question');
  f.finish('SHOP-12', { problem: 'Your plan limit is reached. It resets at 14:00.', tokens: 0, model: '' });
  await p.eq(async () => (await turns())[2], ['said you|Third', 'p-warn|Your plan limit is reached. It resets at 14:00.'], 'the problem');
  // The server refuses a question: its words show below the field, and the question stays there.
  f.refuse('ask', 'busy', 'Wait until one of the other answers is done.');
  await p.type('#ticket textarea', 'Fourth');
  await p.enter();
  await p.eq(box, ['Fourth', 'Ask', false, 'Wait until one of the other answers is done.', true], 'refused');
  f.refuse('brief', 'not-ready', `Jira is not connected right now. ${EVIL}`);
  await p.enter();
  await p.eq(box, ['Fourth', 'Ask', false, `Jira is not connected right now. ${EVIL}`, true], 'refused again');
  assert.deepEqual([(await turns()).length, await js("document.querySelector('#ticket .write + .p-warn').getAttribute('role')"), await drafts()], [3, 'alert', [['SHOP-12', 'Fourth']]]);

  // What you typed and did not send waits for you in the window of its ticket, and the talk too. "New talk" forgets the talk.
  await p.key('Escape', 27);
  await p.has('#ticket[open]', 0);
  await p.tap('#j-board .jt', 'SHOP-7');
  await p.eq(title, 'Prices show the wrong currency in the basket', 'another ticket');
  assert.deepEqual([await box(), await turns()], [['', 'Ask (off)', false, '', false], []]);
  await p.key('Escape', 27);
  await p.tap('#j-board .jt', 'SHOP-12');
  await p.eq(async () => (await turns()).length, 3, 'the talk is back');
  assert.deepEqual(await box(), ['Fourth', 'Ask', false, '', true]);
  // The talk of a ticket comes late, and another ticket is open by then: its window never shows the talk of the first one.
  await p.key('Escape', 27);
  await p.has('#ticket[open]', 0);
  const talkOne = await p.slow('api/jira/talk?key=SHOP-12'), talkTwo = await p.slow('api/jira/talk?key=SHOP-7');
  await p.tap('#j-board .jt', 'SHOP-12');
  await p.has('#ticket[open] textarea');
  await js("location.hash = 'jira=SHOP-7'");
  await p.eq(title, 'Prices show the wrong currency in the basket', 'the other ticket');
  await talkOne();
  await sleep(400);
  assert.deepEqual(await turns(), [], 'the talk of another ticket');
  await talkTwo();
  await sleep(300);
  assert.deepEqual([await turns(), await box()], [[], ['', 'Ask (off)', false, '', false]]);
  await js("location.hash = 'jira=SHOP-12'");
  await p.eq(async () => (await turns()).length, 3, 'the talk is back once more');
  assert.deepEqual(await box(), ['Fourth', 'Ask', false, '', true]);
  await p.tap('#ticket .thint button');
  await p.eq(turns, [], 'a new talk');
  assert.deepEqual([await box(), p.did('forget'), await js('document.activeElement.tagName')], [['Fourth', 'Ask', false, '', false], [['SHOP-12']], 'TEXTAREA']);

  // The server refuses a question, and another ticket is open by then: its words do not show there, and the question still waits in its own window.
  const slowNo = f.hold('brief'), tries = p.did('ask').length;
  f.refuse('ask', 'busy', 'Wait until one of the other answers is done.');
  await p.enter();
  await p.eq(box, ['Fourth', 'Asking… (off)', false, '', false], 'on its way');
  await js("location.hash = 'jira=SHOP-7'");
  await p.eq(title, 'Prices show the wrong currency in the basket', 'the other ticket');
  slowNo();
  await until(() => p.did('ask').length === tries + 1, 'the question was refused');
  await sleep(400);
  assert.deepEqual([await box(), await turns(), await drafts()], [['', 'Ask (off)', false, '', false], [], [['SHOP-12', 'Fourth']]]);
  await js("location.hash = 'jira=SHOP-12'");
  await p.eq(box, ['Fourth', 'Ask', false, '', false], 'the question waits in its own window');
  await js("document.querySelector('#ticket textarea').focus()");
  // The answer to "Ask" comes when another ticket is open already: that window shows nothing of it, and asks for nothing.
  const held = f.hold('brief'), asks = p.did('ask').length;
  await p.enter();
  await p.eq(box, ['Fourth', 'Asking… (off)', false, '', false], 'on its way');
  await js("location.hash = 'jira=SHOP-7'");
  await p.eq(title, 'Prices show the wrong currency in the basket', 'the other ticket');
  held();
  await until(() => p.did('ask').length === asks + 1, 'the question arrived');
  assert.deepEqual([await polls(2200), await box(), await turns(), await drafts()], [0, ['', 'Ask (off)', false, '', false], [], []]);
  // Back in its own window the answer goes on. A hidden page does not ask, and a closed window never does.
  await js("location.hash = 'jira=SHOP-12'");
  await p.eq(turns, [['said you|Fourth', 'tnote|Claude is thinking…']], 'the answer that is still on its way');
  assert.ok(await polls(2200) >= 1, 'the page follows the answer again');
  await js("Object.defineProperty(document, 'hidden', { get: () => true, configurable: true })");
  assert.equal(await polls(2500), 0, 'a hidden page does not ask');
  await js("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))");
  assert.ok(await polls(2200) >= 1, 'it asks again when you look');
  // Claude Watch cannot stop the answer, and says so when another ticket is open already: its words do not show there.
  const stopTalk = f.talks.stop, slowStop = await p.slow('POST api/jira/ask');
  f.talks.stop = () => { f.talks.stop = stopTalk; throw Object.assign(new Error('The answer cannot be stopped now.'), { code: 'busy' }); };
  await p.tap('#ticket .write .p-btn');
  await js("location.hash = 'jira=SHOP-7'");
  await p.eq(title, 'Prices show the wrong currency in the basket', 'the other ticket');
  await slowStop();
  await sleep(400);
  assert.deepEqual([await box(), await turns()], [['', 'Ask (off)', false, '', false], []], 'what another ticket was told');
  await js("location.hash = 'jira=SHOP-12'");
  await p.eq(turns, [['said you|Fourth', 'tnote|Claude is thinking…']], 'the answer is still on its way');
  await p.key('Escape', 27);
  await p.has('#ticket[open]', 0);
  assert.deepEqual([await polls(2500), await js('timers.size')], [0, idle], 'a closed window does not ask, and its clock is stopped');
  // The same when the tab is left with the window open and the answer still on its way (the Back button).
  await p.tap('#j-board .jt', 'SHOP-12');
  await p.has('#ticket[open] .tnote');
  assert.equal(await js('timers.size'), idle + 1);
  await js("location.hash = ''");
  await p.eq(() => js("[document.getElementById('ticket').open, document.getElementById('now').hidden]"), [false, false], 'the tab "Now", without the window');
  assert.deepEqual([await polls(2500), await js('timers.size')], [0, idle]);
  assert.deepEqual([await js('window.hacked'), p.errors], [undefined, []]);
});

test('Jira: "Work on this ticket" shows the instruction first, starts a session in a terminal window, and "Stop" asks before it ends one', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 180_000 }, async t => {
  const tickets = few(), two = [{ root: place('work/shop'), name: 'shop' }, { root: place('work/shop-api'), name: 'shop-api' }], other = place('home/.claude-work');
  tickets[0].description += `\n\n${EVIL}`;
  const p = await withJira(t, { hash: 'jira=SHOP-12', set: { tickets, folders: two, accounts: [{ dir: '', name: '.claude' }, { dir: other, name: '.claude-work' }] } });
  const { f, js } = p;
  const START = 'Start in a terminal window', NOTE = 'A terminal window opened on your computer. The session shows on the tab Now.';
  const work = () => js("[...document.querySelectorAll('#t-body > div')].pop().innerText.trim().split(/\\n+/)");                  // the words of the part "Work on this ticket"
  const fields = () => js("[...document.querySelectorAll('#ticket .tform .tfield')].map(l => [l.querySelector('span').textContent, l.hidden, ...[...l.querySelectorAll('option')].map(o => o.value + '=' + o.textContent)])");
  /** The form: the instruction, the warning, and its two buttons. */
  const form = () => js(`(n => (n ? [n.querySelector('textarea').value, (w => (w.hidden ? '' : w.textContent))(n.querySelector('.p-warn')), ...[...n.querySelectorAll('.tgo button')].map(b => b.textContent + (b.disabled ? ' (off)' : ''))] : null))(document.querySelector('#ticket .tform'))`);
  const rows = () => js("[...document.querySelectorAll('#ticket .trow')].map(r => [...r.querySelectorAll('.tjob b, .tjob small, .tconfirm > span, button')].map(e => e.textContent + (e.disabled ? ' (off)' : '')))");
  const active = () => js("(a => a.tagName + ':' + a.textContent.slice(0, 30))(document.activeElement)");
  const write = async words => { await js("(a => { a.value = ''; a.dispatchEvent(new Event('input', { bubbles: true })); })(document.querySelector('#ticket .tform textarea'))"); await p.type('#ticket .tform textarea', words); };
  const kept = () => js("JSON.parse(sessionStorage.getItem('claude-watch-jira') || '{}').work || []");
  const reopen = async key => { await p.key('Escape', 27); await p.has('#ticket[open]', 0); await p.tap('#j-board .jt', key); await p.has('#ticket[open] .tfold'); };
  const plain = x => JSON.parse(JSON.stringify(x));

  // First only an offer. A click gets the form, and a second click while it comes does nothing.
  await p.has('#ticket[open] .tfold');
  await p.has('#ticket .p-row');
  assert.deepEqual(await work(), ['Work on this ticket', 'Let Claude do this ticket', 'A normal Claude session opens in a terminal window on your computer. You see the instruction first, and you can change it.', 'Work on this ticket']);
  const brief = f.hold('brief');
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.eq(() => js("(b => [b.textContent, b.disabled])(document.querySelector('#ticket .p-row button'))"), ['One moment…', true], 'the form is on its way');
  await p.click('#ticket .p-row button', 'One moment');
  brief();
  await p.has('#ticket .tform');
  // The form: where, with which Claude folder, the instruction to change, and folded what Claude gets about the ticket. All of that is text.
  assert.deepEqual([p.did('form'), await fields(), await form(), await active()], [[['SHOP-12']],
    [['Where', false, `${two[0].root}=shop`, `${two[1].root}=shop-api`], ['Claude folder', false, '=.claude', `${other}=.claude-work`], ['What Claude should do', false]], [PROMPT, '', START, 'Cancel'], `TEXTAREA:`]);
  assert.deepEqual(await js("(d => [d.open, d.querySelector('summary').textContent, d.querySelector('pre').textContent, document.querySelector('#ticket .tform textarea').maxLength])(document.querySelector('#ticket .tpreview'))"),
    [false, 'What Claude gets about the ticket', briefOf(tickets[0]), 6000]);
  assert.match(briefOf(tickets[0]), /<img src=x onerror/);
  assert.deepEqual(await js("[document.querySelectorAll('#ticket img').length, window.hacked === undefined]"), [0, true]);

  // Without an instruction nothing starts.
  await write('');
  await p.tap('#ticket .tgo button', 'Start');
  await p.eq(form, ['', 'Write what Claude should do.', START, 'Cancel'], 'an instruction is needed');
  assert.deepEqual([p.did('start'), await active()], [[], 'TEXTAREA:']);
  // Start: the choices and your words go to Claude Watch once, also when you click twice. Then a line says where the session is.
  await write('Fix the merge. Ask me first.');
  await p.choose('#ticket .tform .tfield:nth-child(1) select', two[1].root);
  await p.choose('#ticket .tform .tfield:nth-child(2) select', other);
  const go = f.hold('brief');
  await p.tap('#ticket .tgo button', 'Start');
  await p.eq(form, ['Fix the merge. Ask me first.', '', 'Opening a terminal window… (off)', 'Cancel (off)'], 'the start is on its way');
  await p.click('#ticket .tgo button', 'Opening');
  await js("document.querySelector('#ticket .tform').requestSubmit()");
  go();
  await p.has('#ticket .tdone');
  assert.deepEqual([await work(), await js("(d => [d.getAttribute('role'), document.activeElement === d])(document.querySelector('#ticket .tdone'))"), await p.count('#ticket .tform'), await kept()], [['Work on this ticket', NOTE], ['status', true], 0, []]);
  assert.deepEqual(plain(p.did('start')), [[{ key: 'SHOP-12', title: 'The cart loses items after sign-in', prompt: 'Fix the merge. Ask me first.', folder: two[1].root, dir: other, brief: briefOf(tickets[0]) }]]);
  // What it started shows in the window and on the card at once.
  assert.deepEqual([await rows(), await js("cardOf('SHOP-12')[0]"), await js("[...document.querySelectorAll('#ticket h3')].map(h => h.textContent)[2]")], [[['Opening a terminal window…', 'shop-api · started just now', 'Stop']], 'Starting', 'Sessions for this ticket']);

  // "Stop" asks first, right on the page. "No" changes nothing.
  await p.tap('#ticket .trow button', 'Stop');
  await p.eq(rows, [['Opening a terminal window…', 'shop-api · started just now', 'Stop this session?', 'Yes, stop it', 'No']], 'the question before the stop');
  assert.deepEqual([await active(), p.did('stopJob')], ['BUTTON:No', []]);
  await p.tap('#ticket .trow button', 'No');
  await p.eq(rows, [['Opening a terminal window…', 'shop-api · started just now', 'Stop']], 'not stopped');
  assert.deepEqual([await active(), p.did('stopJob')], ['BUTTON:Stop', []]);
  // "Yes" stops it. When Claude Watch cannot, its words show next to the session.
  f.refuse('stopJob', 'gone', `This session cannot be stopped now. ${EVIL}`);
  await p.tap('#ticket .trow button', 'Stop');
  await p.tap('#ticket .trow button', 'Yes');
  await p.shows('#ticket .trow + .p-warn', /^This session cannot be stopped now\. <img src=x/);
  assert.deepEqual([await rows(), p.did('stopJob')], [[['Opening a terminal window…', 'shop-api · started just now', 'Stop this session?', 'Yes, stop it', 'No']], [['job1']]]);
  // The answer to "Yes" takes its time: the two buttons wait, and a second click does nothing.
  await js("(real => { window.fetch = (url, how) => (how && how.method === 'POST' && url === 'api/jira/work' ? new Promise(done => { window.letGo = () => { window.fetch = real; done(real(url, how)); }; }) : real(url, how)); })(window.fetch)");
  await p.tap('#ticket .trow button', 'Yes');
  await p.eq(rows, [['Opening a terminal window…', 'shop-api · started just now', 'Stop this session?', 'Stopping… (off)', 'No (off)']], 'the stop is on its way');
  await p.click('#ticket .trow button', 'Stopping');
  await js('letGo()');
  await p.eq(rows, [['Stopped', 'shop-api · started just now']], 'stopped');
  assert.deepEqual([p.did('stopJob'), await p.count('#ticket .trow + .p-warn'), (await js("cardOf('SHOP-12')"))[0]], [[['job1'], ['job1']], 0, 'The cart loses items after sign-in']);

  // What you changed in the instruction waits for you. "Cancel" puts the offer back, with the caret on it.
  await reopen('SHOP-9');
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.has('#ticket .tform');
  await write('Only write the plan.');
  await p.tap('#ticket .tgo button', 'Cancel');
  await p.has('#ticket .tform', 0);
  assert.deepEqual([await active(), await kept(), p.did('start').length], ['BUTTON:Work on this ticket', [['SHOP-9', 'Only write the plan.']], 1]);
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.eq(form, ['Only write the plan.', '', START, 'Cancel'], 'the instruction from before');
  // Claude Watch refuses the start: its words show in the form, and the form stays as it is.
  f.refuse('start', 'busy', 'Three sessions that Claude Watch started are running. Stop one first.');
  await p.tap('#ticket .tgo button', 'Start');
  await p.eq(form, ['Only write the plan.', 'Three sessions that Claude Watch started are running. Stop one first.', START, 'Cancel'], 'refused');
  assert.deepEqual([await p.count('#ticket .tdone'), await js("document.querySelector('#ticket .tform .p-warn').getAttribute('role')")], [0, 'alert']);

  // One place and one Claude folder: nothing to choose, and the page names no Claude folder.
  f.set({ folders: [two[0]], accounts: [] });
  await reopen('SHOP-7');
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.has('#ticket .tform');
  assert.deepEqual([await fields(), await form()], [[['Where', true, `${two[0].root}=shop`], ['Claude folder', true], ['What Claude should do', false]], [PROMPT, '', START, 'Cancel']]);
  await p.tap('#ticket .tgo button', 'Start');
  await p.has('#ticket .tdone');
  assert.deepEqual(plain(p.did('start').pop()), [{ key: 'SHOP-7', title: 'Prices show the wrong currency in the basket', prompt: PROMPT, folder: two[0].root, brief: briefOf(tickets[2]) }]);
  // The answer to "Start" comes after the window was closed: the session is on the board, and no window opens again.
  await reopen('SHOP-21');
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.has('#ticket .tform');
  const late = f.hold('brief'), starts = p.did('start').length;
  await p.tap('#ticket .tgo button', 'Start');
  await p.eq(async () => (await form())[2], 'Opening a terminal window… (off)', 'on its way');
  await p.key('Escape', 27);
  await p.has('#ticket[open]', 0);
  late();
  await until(() => p.did('start').length === starts + 1, 'the start arrived');
  await p.news();
  await p.eq("cardOf('SHOP-21')[0]", 'Starting', 'the chip on the board');
  assert.equal(await js("document.getElementById('ticket').open"), false);

  // The same with another ticket open by then. Nothing of the first one shows in its window: not the form, not the line after the start, and not the answer to "Stop".
  const title = () => js("document.getElementById('t-title').textContent");
  /** How many forms and lines after a start the window has, and its offer when that can be clicked. */
  const offer = () => js("[document.querySelectorAll('#ticket .tform, #ticket .tdone').length, (b => !!b && !b.disabled && b.textContent)(document.querySelector('#ticket .p-row button'))]");
  await p.tap('#j-board .jt', 'SHOP-15');
  await p.has('#ticket[open] .tfold');
  const slowForm = f.hold('brief'), forms = p.did('form').length;
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.eq(() => js("document.querySelector('#ticket .p-row button').disabled"), true, 'the form is on its way');
  await js("location.hash = 'jira=SHOP-9'");
  await p.eq(title, 'Add a gift message to an order', 'the next ticket');
  slowForm();
  await until(() => p.did('form').length === forms + 1, 'the form arrived');
  await sleep(400);
  assert.deepEqual(await offer(), [0, 'Work on this ticket'], 'the form of another ticket');
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.has('#ticket .tform');
  const slowStart = f.hold('brief'), begun = p.did('start').length;
  await p.tap('#ticket .tgo button', 'Start');
  await p.eq(async () => (await form())[2], 'Opening a terminal window… (off)', 'on its way');
  await js("location.hash = 'jira=SHOP-15'");
  await p.eq(title, 'Show the delivery date on the order page', 'the ticket from before');
  slowStart();
  await until(() => p.did('start').length === begun + 1, 'the start arrived');
  await sleep(400);
  assert.deepEqual(await offer(), [0, 'Work on this ticket'], 'the start of another ticket');
  await p.news();
  await p.eq("cardOf('SHOP-9')[0]", 'Starting', 'the chip on the board');
  await js("location.hash = 'jira=SHOP-9'");
  await p.has('#ticket .trow button');
  const slowStop = await p.slow('POST api/jira/work'), stops = p.did('stopJob').length;
  await p.tap('#ticket .trow button', 'Stop');
  await p.tap('#ticket .trow button', 'Yes');
  await p.eq(async () => (await rows())[0].slice(2), ['Stop this session?', 'Stopping… (off)', 'No (off)'], 'the stop is on its way');
  await js("location.hash = 'jira=SHOP-7'");
  await p.eq(title, 'Prices show the wrong currency in the basket', 'a ticket with a session of its own');
  await p.tap('#ticket .trow button', 'Stop');
  await p.eq(async () => (await rows())[0].slice(2), ['Stop this session?', 'Yes, stop it', 'No'], 'the question for this session');
  await slowStop();
  await sleep(400);
  assert.deepEqual([(await rows())[0].slice(2), p.did('stopJob').length], [['Stop this session?', 'Yes, stop it', 'No'], stops + 1], 'the answer about another session');
  await p.tap('#ticket .trow button', 'No');
  await p.key('Escape', 27);
  await p.has('#ticket[open]', 0);

  // The form cannot be had: the reason shows below the offer. And a computer without a terminal says so in the form.
  f.refuse('form', 'not-ready', 'Jira is not connected right now.');
  await p.tap('#j-board .jt', 'SHOP-3');
  await p.has('#ticket[open] .tfold');
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.shows('#ticket .p-row + .p-warn', /^Jira is not connected right now\.$/);
  assert.deepEqual([await p.count('#ticket .tform'), await active()], [0, 'BUTTON:Work on this ticket']);
  f.set({ can: { ok: false, why: 'No terminal program was found on this computer.' } });
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.eq(form, [PROMPT, 'No terminal program was found on this computer.', `${START} (off)`, 'Cancel'], 'no terminal');
  // And once the page knows that, it offers nothing: only the line with the reason, and nothing is sent.
  const sent = f.calls.length;
  await p.news();
  await p.eq(work, ['No terminal program was found on this computer.'], 'only the reason');
  assert.deepEqual([await p.count('#ticket .tform, #ticket .p-row'), await p.count('#ticket textarea'), f.calls.length, await js('window.hacked'), p.errors], [0, 1, sent, undefined, []]);
});

test('Jira on a phone: chips for the statuses and one list, a ticket to read, and nothing to ask or to start there', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 120_000 }, async t => {
  const p = await withJira(t, { remote: true, hash: 'jira', size: [390, 844] });
  const { f, js, now } = p;
  const chips = () => js("[...document.querySelectorAll('#j-chips button')].map(b => [b.querySelector('span').textContent, b.querySelector('b').textContent, b.getAttribute('aria-pressed')].join(' '))");
  const fits = () => js('[document.documentElement.scrollWidth, innerWidth]');
  f.job({ key: 'SHOP-12', state: 'starting' });
  await p.news();

  // A row of chips with the statuses and their counts, and below it the tickets, one status after the other.
  await p.eq('columnsOf()', [['To Do', '3', 'SHOP-7 SHOP-9 SHOP-21'], ['In Progress', '2', 'SHOP-15 SHOP-12'], ['Done', '1', 'SHOP-3']], 'the tickets');
  assert.deepEqual([await chips(), await js("(c => [getComputedStyle(c).display, c.getAttribute('role'), c.getAttribute('aria-label'), getComputedStyle(document.getElementById('j-board')).display])(document.getElementById('j-chips'))")],
    [['All 6 true', 'To Do 3 false', 'In Progress 2 false', 'Done 1 false'], ['flex', 'group', 'Status', 'block']]);
  assert.deepEqual([await fits(), await js("cardOf('SHOP-12')")], [[390, 390], ['Starting', 'The cart loses items after sign-in', 'Bug · High', 'Sam Lee', 'changed 2 days ago']]);
  // A phone cannot change the search: it has no select, and its small line names the search that the computer chose.
  assert.deepEqual([await p.count('#jira select, #jira .jown'), await p.count('#j-bar .find input'), await p.count('#j-bar button.tool')], [0, 1, 1]);
  assert.match(await p.text('#j-bar .jmeta'), /^Mine, not done · 6 tickets · read (just now|\d min ago) · example\.atlassian\.net through Atlassian$/);
  // A chip shows one status.
  await p.click('#j-chips button', 'In Progress');
  assert.deepEqual([await js('columnsOf()'), await chips()], [[['In Progress', '2', 'SHOP-15 SHOP-12']], ['All 6 false', 'To Do 3 false', 'In Progress 2 true', 'Done 1 false']]);
  await p.click('#j-chips button', 'All');
  assert.equal((await js('columnsOf()')).length, 3);
  // The find box counts on the chips too. A status without a match is left out, unless it is the one you chose.
  await p.type('#j-bar .find input', 'ana');
  assert.deepEqual([await js('columnsOf()'), await chips()], [[['To Do', '1 of 3', 'SHOP-21']], ['All 1 true', 'To Do 1 false', 'In Progress 0 false', 'Done 0 false']]);
  await p.click('#j-chips button', 'Done');
  assert.deepEqual([await js('columnsOf()'), await js("getComputedStyle(document.querySelector('.jcol.done .jlist'), '::after').content")], [[['Done', '0 of 1', '']], '"No ticket here."']);
  await p.click('#j-chips button', 'All');
  await js("(i => { i.value = ''; i.dispatchEvent(new Event('input')); i.blur(); })(document.querySelector('#j-bar .find input'))");

  // A ticket opens to read. Asking Claude and starting work is for the computer: one line says so, and nothing can be sent.
  await p.click('#j-board .jt', 'SHOP-12');
  await p.has('#ticket[open] .tcomment', 2);
  assert.deepEqual(await js("[document.getElementById('t-title').textContent, [...document.querySelectorAll('#ticket h3')].map(h => h.textContent).join('|'), [...document.querySelectorAll('#t-body > div')].pop().innerText.trim()]"),
    ['The cart loses items after sign-in', 'Description|Comments2|Sessions for this ticket', 'Asking Claude and starting work from a phone is turned off. Turn it on on the Jira tab of your computer.']);
  assert.deepEqual([await p.count('#ticket textarea, #ticket form, #ticket .p-row, #ticket .trow button'), await p.text('#ticket .trow'), await js("document.getElementById('ticket').getBoundingClientRect().width <= 390"), await fits()],
    [0, 'Opening a terminal window…\nshop · started just now', true, [390, 390]]);
  assert.deepEqual(await js("(a => [a.textContent, a.getAttribute('href'), a.target, a.rel])(document.querySelector('#ticket a.jout'))"), ['Open in Jira', 'https://example.atlassian.net/browse/SHOP-12', '_blank', 'noopener noreferrer']);
  await sleep(1500);
  assert.deepEqual([f.calls, f.asked.talk], [[['ticket', 'SHOP-12']], 0]);
  // Also when a page asks all the same, Claude Watch refuses it.
  assert.deepEqual(await js(`Promise.all([['api/jira', { again: true }], ['api/jira/ask', { key: 'SHOP-12', text: 'hi' }], ['api/jira/work', { key: 'SHOP-12', prompt: 'go', folder: 'x' }], ['api/jira/work', { stop: 'job1' }]]
    .map(([path, body]) => fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.status >= 400 && r.status < 500)))`), Array(4).fill(true));
  assert.deepEqual([await js("Promise.all(['api/jira/talk?key=SHOP-12', 'api/jira/work?key=SHOP-12'].map(u => fetch(u).then(r => r.status)))"), f.calls.length, f.asked.talk], [[403, 403], 1, 0]);
  await p.click('#t-close');
  await p.has('#ticket[open]', 0);

  // Forty tickets in eight statuses: the chips scroll in their own row, and the page is never wider than the phone.
  f.set({ tickets: board(now) });
  await p.news();
  await p.eq(async () => (await chips()).length, 9, 'eight statuses');
  assert.deepEqual([await fits(), await js("(c => c.scrollWidth > c.clientWidth)(document.getElementById('j-chips'))"), (await chips())[0], await p.count('#j-board .jt')], [[390, 390], true, 'All 40 true', 40]);
  await p.click('#j-chips button', 'Selected for Development');
  assert.deepEqual([(await js('columnsOf()')).map(c => c.slice(0, 2)), await fits()], [[['Selected for Development', '3']], [390, 390]]);

  // What to do when no connector is there is said here too, but "Try again" is only on the computer.
  f.set({ state: 'none', tickets: [] });
  await p.news();
  await p.shows('#j-state .jcard.none', /Jira is not connected yet[\s\S]*Come back here and click Try again\.[\s\S]*Do this on your computer\. Then the tickets show here too\.$/);
  assert.deepEqual([await p.count('#j-state .jcard > button'), await p.count('#j-state .jcard code'), await fits()], [0, 3, [390, 390]]);
  assert.deepEqual([await js('window.hacked'), p.errors], [undefined, []]);
});

test('Jira: a session card has its ticket and its pull request, and nothing asks about Jira while another tab shows or the page is hidden', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 180_000 }, async t => {
  const p = await withJira(t, { sessions: [
    { id: 'aaa', state: 'busy', title: 'Cart merge', tail: [{ type: 'pr-link', prUrl: 'https://github.com/example/shop/pull/12', prNumber: 12 }] },
    { id: 'bbb', state: 'waiting', title: 'Currency', more: { waitingFor: 'permission prompt' } },
    { id: 'ccc', state: 'idle', title: 'Plain' }] });
  const { f, js } = p;
  f.job({ key: 'SHOP-12', session: 'aaa' });                                       // Claude Watch started these two for a ticket
  f.job({ key: 'SHOP-7', session: 'bbb' });
  const cards = () => js("Object.fromEntries([...document.querySelectorAll('#now .item')].map(i => [i.querySelector('.title').textContent, [i.tagName, ...[...i.querySelectorAll('.links > *')].map(e => e.tagName + ':' + e.textContent)]]).sort((a, b) => a[0].localeCompare(b[0])))");
  const where = () => js("[location.hash, ...['now', 'jira'].map(id => document.getElementById(id).hidden), ...['session', 'ticket'].map(id => document.getElementById(id).open), (a => a.className + ':' + a.textContent.slice(0, 17))(document.activeElement)]");
  const link = sel => js(`(a => [a.textContent, a.getAttribute('href'), a.target, a.rel])(document.querySelector(${JSON.stringify(sel)}))`);
  /** How many times the page asks for the tickets in this time. A tick comes first, as the page's own clock gives one every 3 seconds. */
  const looks = async ms => { await sleep(300); const n = f.asked.view; await js('jira.tick()'); await sleep(ms); return f.asked.view - n; };

  // The card: a small chip with the ticket, and the link to the pull request. A card without both stays one big button.
  await js('refresh()');
  await p.eq(cards, { 'Cart merge': ['DIV', 'BUTTON:SHOP-12', 'A:Pull request #12'], Currency: ['DIV', 'BUTTON:SHOP-7'], Plain: ['BUTTON'] }, 'the cards');
  assert.deepEqual([await link('#now .item a.pr'), await js("document.querySelector('#now .tchip').title")], [['Pull request #12', 'https://github.com/example/shop/pull/12', '_blank', 'noopener noreferrer'], 'Open this ticket']);
  assert.equal(f.asked.view, 0, 'nobody looked at the Jira tab yet');
  // A click on the link is only for the link, and a click on the card opens the session: its window has both too.
  await js("(a => { a.addEventListener('click', e => e.preventDefault(), { once: true }); a.click(); })(document.querySelector('#now .item a.pr'))");
  assert.equal(await js("document.getElementById('session').open"), false);
  await p.tap('#now .item .title', 'Cart merge');
  await p.has('#session[open] .links');
  assert.deepEqual([await js("[...document.querySelectorAll('#session .links > *')].map(e => e.tagName + ':' + e.textContent)"), await link('#session a.pr')], [['BUTTON:SHOP-12', 'A:Pull request #12'], ['Pull request #12', 'https://github.com/example/shop/pull/12', '_blank', 'noopener noreferrer']]);
  // The chip opens the ticket, on top. Closing it goes back to where you were: the session window on the tab "Now".
  await p.tap('#session .tchip');
  await p.has('#ticket[open] .tcomment', 2);
  assert.deepEqual([await where(), await js("document.getElementById('t-title').textContent")], [['#jira=SHOP-12', true, false, true, true, 'close:'], 'The cart loses items after sign-in']);
  await p.key('Escape', 27);
  await p.eq(where, ['', false, true, true, false, 'tchip:SHOP-12'], 'back in the session window');
  await p.key('Escape', 27);
  await p.has('#session[open]', 0);
  // The same from the card itself.
  await p.tap('#now .item .tchip', 'SHOP-7');
  await p.has('#ticket[open] .tfold');
  assert.deepEqual([await where(), await js("document.getElementById('t-title').textContent")], [['#jira=SHOP-7', true, false, false, true, 'close:'], 'Prices show the wrong currency in the basket']);
  await p.tap('#t-close');
  await p.eq(where, ['', false, true, false, false, 'tchip:SHOP-7'], 'back on the card');

  // On the Jira tab the page asks about every 3 seconds. From a ticket to its session and back again by the chip: one step back, not a second window.
  await p.click('#tab-jira');
  await p.eq('columnsOf().length', 3, 'the board');
  await p.tap('#j-board .jt', 'SHOP-12');
  await p.has('#ticket[open] .tsession');
  await p.tap('#ticket .tsession');
  await p.has('#session[open] .tchip');
  await p.tap('#session .tchip');
  await p.eq(where, ['#jira=SHOP-12', true, false, false, true, 'tsession:WorkingCart merge'], 'back in the ticket window');
  await p.key('Escape', 27);
  await p.has('#ticket[open]', 0);
  const n = await looks(6500);
  assert.ok(n >= 1 && n <= 4, `asked ${n} times in 6.5 seconds`);                   // every 3 seconds, and the tick of the test itself
  // Hidden (another browser tab, a locked phone): nothing is asked, also when the clock of the page ticks. When you look again it asks at once.
  await js("Object.defineProperty(document, 'hidden', { get: () => true, configurable: true })");
  assert.equal(await looks(3500), 0, 'a hidden page');
  const before = f.asked.view;
  await js("delete document.hidden; document.dispatchEvent(new Event('visibilitychange'))");
  await until(() => f.asked.view > before, 'the page asks again');
  // Another tab of the dashboard: nothing either.
  await p.click('#tab-report');
  await p.eq("document.getElementById('report').hidden", false, 'the report');
  assert.equal(await looks(3500), 0, 'the report shows');
  await p.click('#tab-now');
  assert.equal(await looks(3500), 0, 'the tab "Now" shows');
  assert.deepEqual([await js('window.hacked'), p.errors], [undefined, []]);
});

test('Jira: after an update the page loads the new one by itself, but not while a ticket is open or a search is typed', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 180_000 }, async t => {
  const pages = path.join(tempDir(), 'public');
  fs.cpSync(path.join(__dirname, '..', 'public'), pages, { recursive: true });
  const p = await withJira(t, { pages, hash: 'jira' });
  const { js, send } = p;
  /** A newer page: the same one, and it says which one it is. */
  const update = n => fs.appendFileSync(path.join(pages, 'app.js'), `\nwindow.newer = ${n};\n`);
  // The page hears of a newer one every 3 seconds: here it asks at once, so the test does not wait for that.
  const loaded = async n => { await until(async () => { await js("window.stays === 1 && typeof refresh === 'function' && void refresh()"); return await js('window.newer') === n && await js('window.stays') === undefined; }, `page ${n}`, 20_000); await until(() => js("typeof jira === 'object' && !!jira && columnsOf().length === 3"), 'the board again'); };
  /** The server has a newer page: this one hears of it. Is it still the same page a moment later? */
  const stayed = async () => { await js('window.stays = 1'); await sleep(2300); await js('refresh()'); await sleep(700); return js('[old, window.stays, window.newer === undefined ? 0 : window.newer]'); };
  await p.eq('columnsOf().length', 3, 'the board');

  // Nothing is open and nothing is typed: the Jira tab loads the new page, and is the Jira tab again.
  await js('window.stays = 1');
  update(2);
  await loaded(2);
  assert.deepEqual(await js("[location.hash, document.getElementById('jira').hidden]"), ['#jira', false]);

  // A ticket is open: the page waits until its window is closed.
  await p.tap('#j-board .jt', 'SHOP-12');
  await p.has('#ticket[open] textarea');
  await p.type('#ticket textarea', 'Half a question');
  update(3);
  assert.deepEqual(await stayed(), [true, 1, 2], 'the page stays while a ticket is open');
  assert.equal(await js("document.querySelector('#ticket textarea').value"), 'Half a question');
  await p.key('Escape', 27);
  await loaded(3);
  // What you typed there is not lost: it waits in the window of its ticket.
  await p.tap('#j-board .jt', 'SHOP-12');
  await p.has('#ticket[open] textarea');
  assert.equal(await js("document.querySelector('#ticket textarea').value"), 'Half a question');
  await p.key('Escape', 27);
  await p.has('#ticket[open]', 0);

  // The caret is in "Find a ticket": the page waits.
  await p.tap('#j-bar .find input');                                             // a real click: a page that only got the caret from a script may not count as the window in front
  await p.eq("document.hasFocus() && document.activeElement === document.querySelector('#j-bar .find input')", true, 'the caret is in the field');
  update(4);
  assert.deepEqual([await stayed(), await js("document.activeElement === document.querySelector('#j-bar .find input')")], [[true, 1, 3], true]);
  await js('document.activeElement.blur()');
  await loaded(4);

  // A search of your own is typed and not applied yet: the page waits, also when the caret is somewhere else. After "Apply" it loads.
  await p.choose('#j-bar select', 'own');
  await js("(i => { i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); i.focus(); })(document.querySelector('.jown input'))");
  await send('Input.insertText', { text: 'project = SHOP' });
  await js('document.activeElement.blur()');
  update(5);
  assert.deepEqual(await stayed(), [true, 1, 4], 'the page stays while a search of your own is typed');
  assert.deepEqual([await js("document.querySelector('.jown input').value"), await js('jira.typed()'), p.did('set')], ['project = SHOP', true, []]);
  await p.click('.jown button', 'Apply');
  await loaded(5);
  assert.deepEqual([p.did('set'), await js("[document.querySelector('#j-bar select').value, document.querySelector('.jown input').value, jira.typed()]")], [[[{ filter: 'own', jql: 'project = SHOP' }]], ['own', 'project = SHOP', false]]);
  assert.deepEqual(p.errors, []);
});

test('Jira: dark colours, and no motion when you do not want any', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 120_000 }, async t => {
  const p = await withJira(t, { hash: 'jira', set: { state: 'starting', tickets: [], at: 0 } });
  const { f, js, send, now } = p;
  const motion = on => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: on ? 'no-preference' : 'reduce' }] });
  const anim = sel => js(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).animationName`);
  const still = sel => js(`getComputedStyle(document.querySelector(${JSON.stringify(sel)})).transitionProperty`);
  // How light a colour is, from 0 (black) to 1 (white). And a count of the calm changes from one tab to another.
  await js(`window.lum = (sel, what = 'backgroundColor') => { const c = getComputedStyle(document.querySelector(sel))[what], m = c.match(/[\\d.]+/g).map(Number), k = c.startsWith('color(') ? 1 : 1 / 255; return Math.round((m[0] * .2126 + m[1] * .7152 + m[2] * .0722) * k * 100) / 100; };
    window.moved = 0;
    document.startViewTransition = (real => change => { window.moved++; return real(change); })(document.startViewTransition.bind(document));`);
  const pairs = list => js(`${JSON.stringify(list)}.map(sel => [lum(sel), lum(sel, 'color')])`);

  // The waiting card turns slowly. With "reduce motion" nothing moves: not the card, not the board, not the answer that is on its way.
  await p.has('#j-state .jcard.starting');
  assert.equal(await anim('.jcard.starting .badge svg'), 'spin');
  await motion(false);
  assert.deepEqual([await anim('.jcard.starting .badge svg'), await anim('.jcard')], ['none', 'none']);
  f.set({ state: 'ready', tickets: board(now).map(x => (x.key === 'SHOP-101' ? { ...x, description: 'The cart is empty after the sign-in. See `cart/merge.js`.' } : x)), at: Date.now(), reading: true });
  f.job({ key: 'SHOP-101', state: 'starting' });
  await p.news();
  await p.eq('columnsOf().length', 8, 'the board');
  await js("document.getElementById('j-board').scrollBy = how => { window.how = how.behavior; }");
  await p.tap('#j-right');
  await p.click('#tab-now');
  await p.click('#tab-jira');
  await p.eq("document.getElementById('jira').hidden", false, 'the Jira tab again');
  assert.deepEqual([await anim('.jcol'), await anim('#j-bar .tool.busy svg'), await still('.jt'), await still('.jgo'), await js('[window.how, window.moved]')], ['none', 'none', 'none', 'none', ['instant', 0]]);
  await p.tap('#j-board .jt', 'SHOP-101');
  await p.has('#ticket[open] textarea');
  await p.type('#ticket textarea', 'Why?');
  await p.enter();
  await p.has('#ticket .tnote .jspin');
  assert.deepEqual([await anim('#ticket .jspin'), await still('#ticket'), await anim('#ticket .said')], ['none', 'none', 'none']);
  // Without that wish the same parts move, calmly.
  await motion(true);
  assert.deepEqual([await anim('#ticket .jspin'), await anim('#j-bar .tool.busy svg')], ['spin', 'spin']);
  assert.notEqual(await still('#ticket'), 'none');
  await p.key('Escape', 27);
  await p.has('#ticket[open]', 0);
  await p.tap('#j-right');
  await p.click('#tab-report');
  await p.eq("document.getElementById('report').hidden", false, 'the report');
  await p.click('#tab-jira');
  await p.eq("document.getElementById('jira').hidden", false, 'the Jira tab once more');
  assert.deepEqual(await js('[window.how, window.moved]'), ['smooth', 2]);

  // Light colours: light cards with dark words. The moon button turns it round, for the board, the ticket window and the card of a state.
  const board8 = ['.jt', '.jcol h2', '.jchip.starting', '#j-bar .find input'], inside = ['#ticket', '#t-title', '#ticket .tfold .said', '#ticket .write textarea', '#ticket .turn .said.you', '#ticket .thint'];
  const light = await pairs(board8);
  assert.ok(light[0][0] > .85 && light[0][1] < .3 && light[1][1] < .3 && light[3][0] > .85, `light: ${JSON.stringify(light)}`);
  await p.click('#theme');
  assert.equal(await js('document.documentElement.dataset.theme'), 'dark');
  const dark = await pairs(board8);
  assert.ok(dark[0][0] < .25 && dark[0][1] > .75 && dark[1][1] > .75 && dark[3][0] < .3 && dark[3][1] > .7, `dark: ${JSON.stringify(dark)}`);
  for (const [bg, ink] of [light[2], dark[2]]) assert.ok(Math.abs(bg - ink) > .3, `the chip can be read: ${JSON.stringify([light[2], dark[2]])}`);
  assert.ok((await js("lum('.jcol')")) < .25 && (await js("lum('body')")) < .2);
  await p.tap('#j-board .jt', 'SHOP-101');
  await p.has('#ticket[open] .turn');
  const win = await pairs(inside);
  assert.ok(win[0][0] < .25 && win[1][1] > .75 && win[2][0] < .3 && win[2][1] > .7 && win[3][0] < .3 && win[3][1] > .7 && Math.abs(win[4][0] - win[4][1]) > .4 && win[5][1] > .45, `the window in dark: ${JSON.stringify(win)}`);
  await p.tap('#ticket .p-row button', 'Work on this ticket');
  await p.has('#ticket .tform');
  const form = await pairs(['#ticket .tform', '#ticket .tform textarea', '#ticket .tgo .p-btn.main']);
  assert.ok(form[1][0] < .3 && form[1][1] > .7 && Math.abs(form[2][0] - form[2][1]) > .4, `the form in dark: ${JSON.stringify(form)}`);
  await p.key('Escape', 27);
  f.set({ state: 'none', tickets: [] });
  await p.news();
  await p.has('#j-state .jcard.none code', 3);
  const card = await pairs(['#j-state .jcard', '#j-state .jcard h2', '#j-state .jcmd', '#j-state .jcard .p-btn.main']);
  assert.ok(card[0][0] < .25 && card[1][1] > .75 && card[2][0] < .4 && card[2][1] > .7 && Math.abs(card[3][0] - card[3][1]) > .4, `the card in dark: ${JSON.stringify(card)}`);
  // The choice is kept for the next start.
  assert.equal(await js("JSON.parse(localStorage.getItem('claude-watch')).theme"), 'dark');
  assert.deepEqual(p.errors, []);
});

test('Connectors & skills: the tab counts every skill, a click shows when and where, and a page never gets a full path', { skip: !BROWSER && 'no Edge, Chrome or Chromium', timeout: 90_000 }, async t => {
  const home = tempDir(), folder = path.join(home, '.claude'), dataDir = path.join(home, 'data'), shop = repo(path.join(tempDir(repoFree(__dirname)), 'shop')), began = Date.now() - 20 * MIN, fix = worktree(shop, 'fix', path.join(path.dirname(shop), 'shop-fix'), 'fix/price');
  const at = n => new Date(began + n * 1000).toISOString();
  const call = (id, skill, n, cwd = shop) => ({ type: 'assistant', timestamp: at(n), sessionId: 's1', cwd, entrypoint: 'cli', message: { id: 'm' + id, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Skill', input: { skill, args: 'private words' } }] } });
  const typed = (uuid, name, n) => ({ type: 'user', uuid, timestamp: at(n), sessionId: 's1', cwd: shop, entrypoint: 'cli', message: { role: 'user', content: `<command-name>/${name}</command-name><command-args>private words</command-args>` } });
  write(path.join(folder, 'projects', 'p', 'a.jsonl'), lines([you(began, 'go', { cwd: shop }), { type: 'attachment', attachment: { type: 'skill_listing', names: ['code-review', 'deploy', 'never-used'] } },
    call('t1', 'code-review', 1), call('t2', 'code-review', 2), typed('u1', 'code-review', 3), call('t3', 'deploy', 4, path.join(fix, 'src')), typed('u2', 'model', 5)]));
  fs.mkdirSync(dataDir);
  const app = createApp({ dataDir, folders: [folder] }), server = http.createServer(createHandler(app));
  app.skills = new (require('../skills.js').Skills)({ dataDir, folders: app.folders });
  await new Promise(r => server.listen(0, HOST, r));
  t.after(async () => { server.closeAllConnections(); server.close(); await app.skills.close(); await app.close(); });
  await app.choose({ folder: shop });
  const { js, errors } = await openPage(t, `http://127.0.0.1:${server.address().port}/#tools`);
  const text = id => js(`document.getElementById('${id}').innerText.replace(/\\s+/g, ' ').trim()`), seen = id => js(`!!document.getElementById('${id}').offsetParent`);

  // The address opens the tab, with the connectors first.
  await until(() => seen('tools'), 'the tab');
  assert.equal(await js("document.getElementById('tab-tools').getAttribute('aria-current')"), 'page');
  assert.deepEqual([await seen('x-part-conns'), await seen('x-part-skills')], [true, false]);

  // The second button shows the skills: most used first, and "/model" is no skill.
  await until(async () => /^Skills · 2 used$/.test(await text('x-go-skills')), 'the count on the button', 30_000);
  await js("document.getElementById('x-go-skills').click()");
  assert.deepEqual([await seen('x-part-conns'), await seen('x-part-skills')], [false, true]);
  assert.match(await text('x-slead'), /^2 of 3 skills were used, 4 times together\./);
  const rows = () => js("[...document.querySelectorAll('#x-skills .xrow')].map(b => b.innerText.replace(/\\s+/g, ' ').trim().replace(/ · last .*/, ''))");
  assert.deepEqual(await rows(), ['code-review 3 Claude chose it 2 times · you typed it 1 time', 'deploy 1 Claude chose it 1 time · you typed it 0 times']);
  assert.match(await text('x-skills'), /Not used yet \(1\)/);

  // A click on a skill: every use with its time, its repo and who chose it. A second click closes it.
  await js("document.querySelector('#x-skills .xrow').click()");
  await until(() => js("document.querySelectorAll('#x-skills .xuses li').length === 3"), 'the uses');
  const uses = await js("[...document.querySelectorAll('#x-skills .xuses li')].map(li => [li.querySelector('span').textContent, li.querySelector('small').textContent])");
  assert.deepEqual(uses, [['shop', 'You typed it'], ['shop', 'Claude chose it'], ['shop', 'Claude chose it']]);
  const all = await js('document.body.innerText');
  assert.ok(!all.includes(path.dirname(shop)) && !all.includes('private words'), 'no full path and nothing that was typed after the name');
  await js("document.querySelector('#x-skills .xrow').click()");
  assert.equal(await js("document.querySelectorAll('#x-skills .xuses').length"), 0);
  // A use in a worktree names the repo and the worktree.
  await js("document.querySelectorAll('#x-skills .xrow')[1].click()");
  await until(() => js("document.querySelectorAll('#x-skills .xuses li').length === 1"), 'the use in the worktree');
  assert.equal(await js("document.querySelector('#x-skills .xuses li span').textContent"), 'shop · shop-fix');

  // The search box, and the choice stays after a reload.
  await js("(f => { f.value = 'DEP'; f.dispatchEvent(new Event('input')); })(document.querySelector('#x-bar input'))");
  assert.deepEqual((await rows()).map(r => r.split(' ')[0]), ['deploy']);
  await js('location.reload()');
  await until(async () => await seen('x-part-skills') && (await rows()).length === 2, 'the skills after a reload', 30_000);
  assert.deepEqual(errors, []);
});
