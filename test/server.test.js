'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const core = require('../core.js');
const { createApp, createHandler, hostKind, vmStatAvailable, alertOf, deviceName, PORT, HOST } = require('../server.js');
const { Push } = require('../push.js');
const { sameUser, myPort, userOf, written } = require('../same-user.js');
const { repoFree, tempDir, write, place, you, claude, title, lines, repo, worktree, follow, logPath, snapshot, pushDevice, openPush } = require('./helpers.js');

const MIN = 60_000;

/** A running test server with a pretend Claude folder, that follows the repo `root`. `open` are the status files of open sessions, `starts` is for logPath. `ask` sends a request with any headers. */
async function serve(t, logs = {}, { root = place('work/shop'), open = {}, starts, history, pages, dataDir = path.join(tempDir(), 'data') } = {}) {
  const dir = tempDir(), folder = path.join(dir, '.claude');
  fs.mkdirSync(path.join(folder, 'sessions'), { recursive: true });
  for (const [name, list] of Object.entries(logs)) write(path.join(folder, 'projects', logPath(name, starts)), lines(list));
  for (const [pid, status] of Object.entries(open)) write(path.join(folder, 'sessions', `${pid}.json`), JSON.stringify({ pid: Number(pid), entrypoint: 'cli', status: 'idle', statusUpdatedAt: Date.now() - MIN, ...status }));
  if (root) follow(dataDir, root);
  const before = snapshot(folder);
  const app = createApp({ dataDir, folders: [folder], history });
  const server = http.createServer(createHandler(app, { owner: done => done('me@example.com'), pages }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(async () => { server.closeAllConnections(); server.close(); await app.close(); assert.deepEqual(snapshot(folder), before, 'the Claude folder was changed'); });
  const ask = (url, headers = {}, method = 'GET', send = '') => new Promise((resolve, reject) => {
    http.request({ host: HOST, port: server.address().port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', d => { body += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body, json: () => JSON.parse(body) }));
    }).on('error', reject).end(send);
  });
  /** Chooses a repo the way the page does it: [status, repo or message]. */
  const choose = async (what, headers = {}) => { const r = await ask('/api/repo', { ...JSON_TYPE, ...headers }, 'POST', JSON.stringify(what)); return [r.status, r.status === 200 ? r.json().repo : r.body]; };
  return { ask, choose, folder, app, dataDir };
}
const JSON_TYPE = { 'Content-Type': 'application/json' }, HOOK = { ...JSON_TYPE, 'X-Claude-Watch': 'hook' }, PHONE = { Host: 'pc.tail1.ts.net', 'Tailscale-User-Login': 'me@example.com' };
/** Waits until something is true, because the history thread needs a moment to read the logs. */
async function until(check, what) {
  for (let i = 0; i < 200; i++) { const v = await check(); if (v) return v; await new Promise(r => setTimeout(r, 50)); }
  throw new Error(`Waited too long for: ${what}`);
}

test('listens on this computer only, on port 4317', () => {
  assert.deepEqual([HOST, PORT], ['127.0.0.1', 4317]);
});

test('only known addresses are allowed', () => {
  for (const h of ['127.0.0.1:4317', 'localhost:4317', 'LOCALHOST', '127.0.0.1']) assert.equal(hostKind(h), 'local', h);
  for (const h of ['my-pc.tail1234.ts.net', 'my-pc.tail1234.ts.net:443', 'MY-PC.Tail1234.TS.NET']) assert.equal(hostKind(h), 'phone', h);
  for (const h of ['', undefined, 'evil.com', 'evil.com:4317', 'ts.net', 'evilts.net', 'x.ts.net.evil.com', '127.0.0.1.evil.com', '192.168.1.5:4317', 'a b.ts.net', '127.0.0.1:4317@evil.com']) assert.equal(hostKind(h), null, String(h));
});

test('Linux: knows which user has a connection', () => {
  const table = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:10DD 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 5550 1 0000000000000000 100 0 0 10 0
   1: 0100007F:10DD 0100007F:D431 01 00000000:00000000 00:00000000 00000000  1000        0 5551 1 0000000000000000 20 4 30 10 -1
   2: 0100007F:D431 0100007F:10DD 01 00000000:00000000 00:00000000 00000000  1000        0 5552 1 0000000000000000 20 4 30 10 -1
   3: 0200007F:D431 0100007F:10DD 01 00000000:00000000 00:00000000 00000000  1001        0 5553 1 0000000000000000 20 4 30 10 -1
   4: 0100007F:D432 0100007F:10DD 01 00000000:00000000 00:00000000 00000000     0        0 5554 1 0000000000000000 20 4 30 10 -1
   5: 0100007F:D433 0100007F:10DD 05 00000000:00000000 00:00000000 00000000     0        0 0 1 0000000000000000 20 4 30 10 -1\n`;
  const me = '0100007F:10DD', who = from => userOf(table, from, me, '01');
  assert.deepEqual([who('0100007F:D431'), who('0200007F:D431'), who('0100007F:D432'), who('0100007F:D433'), who('0100007F:D434')], ['1000', '1001', '0', '', ''], 'the same port at 127.0.0.2 is somebody else');
  assert.equal(userOf(table, me, '00000000:0000', '0A'), '1000', 'who waits for connections');
});

test('Linux: finds a real connection in its table', { skip: process.platform !== 'linux' && 'only on Linux' }, async t => {
  const server = http.createServer((req, res) => res.end()), sockets = [];
  server.on('connection', s => sockets.push(s));
  await new Promise(r => server.listen(0, HOST, r));
  const { port } = server.address(), client = http.get({ host: HOST, port, agent: new http.Agent({ keepAlive: true }) });
  t.after(() => { client.destroy(); server.closeAllConnections(); server.close(); });
  await new Promise(r => client.on('response', r));
  const table = fs.readFileSync('/proc/net/tcp', 'latin1'), [s] = sockets, me = String(process.getuid());
  assert.equal(userOf(table, written(s.remoteAddress, s.remotePort), written(s.localAddress, s.localPort), '01'), me);
  assert.equal(userOf(table, written(HOST, port), '00000000:0000', '0A'), me);
  assert.ok(sameUser(s) && myPort(port));
});

test('the start files for Linux have the line ends of Linux', () => {
  for (const f of ['start.sh', 'phone.sh']) assert.match(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), /^#!\/bin\/sh\n[^\r]*$/, f);
});

test('refuses unknown addresses, other websites, other people and changes', async t => {
  const { ask } = await serve(t);
  assert.equal((await ask('/')).status, 200);
  assert.equal((await ask('/', { Host: 'evil.com' })).status, 403);
  assert.equal((await ask('/api/state', { Host: 'evil.com' })).status, 403);
  assert.equal((await ask('/api/state', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await ask('/api/state', { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  assert.equal((await ask('/api/state', {}, 'POST')).status, 405);
  const phone = { Host: 'my-pc.tail1234.ts.net' };
  assert.equal((await ask('/', phone)).status, 403, 'no login, for example from the internet');
  assert.equal((await ask('/', { ...phone, 'Tailscale-User-Login': 'somebody@example.com' })).status, 403);
  assert.equal((await ask('/', { ...phone, 'Tailscale-User-Login': 'Me@Example.com' })).status, 200);
});

test('gives out only the files of the page', async t => {
  const { ask } = await serve(t);
  for (const f of ['/', '/app.js', '/style.css', '/icon.svg', '/icon-192.png', '/ticker.js', '/sw.js', '/app.webmanifest']) assert.equal((await ask(f)).status, 200, f);
  for (const f of ['/server.js', '/../server.js', '/..%2fserver.js', '/data/history.db', '/public/app.js', '/.git', '/x', '/api/x', '//evil.com/app.js']) assert.equal((await ask(f)).status, 404, f);
  const { headers } = await ask('/');
  assert.match(headers['content-security-policy'], /default-src 'none'; script-src 'self';/);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['access-control-allow-origin'], undefined);
});

test('the page never puts log text in as HTML, and loads nothing from outside', () => {
  const dir = path.join(__dirname, '..', 'public');
  const js = fs.readFileSync(path.join(dir, 'app.js'), 'utf8');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b|new Function|DOMParser|srcdoc/);
  for (const f of fs.readdirSync(dir)) {
    const outside = (fs.readFileSync(path.join(dir, f), 'utf8').match(/https?:\/\/[^\s'"`)]+/g) || []).filter(u => !u.startsWith('http://www.w3.org/'));
    // Not a load from outside: a pattern in a regex, or an address shown to the user with a placeholder in it.
    assert.deepEqual(outside.filter(u => !u.includes('[^') && !u.includes('${') && !u.startsWith('https://your-')), [], f);
  }
});

test('closed sessions of today are finished, their details can be read, and automatic runs are only counted', async t => {
  const now = Date.now(), evil = '<img src=x onerror=alert(1)>';
  const { ask } = await serve(t, {
    'aaa.jsonl': [title(`Fix ${evil}`), you(now - 3 * MIN, `please ${evil}`), claude(now - 2 * MIN, 'm1', { text: 'Done. Shall I go on?', usage: { output_tokens: 1000 } })],
    'robot.jsonl': [you(now - 3 * MIN, 'tick', { entrypoint: 'sdk-cli' }), claude(now - 2 * MIN, 'm2', { text: 'ok', entrypoint: 'sdk-cli' })],
  });
  let state;
  for (let i = 0; i < 100; i++) {
    state = (await ask('/api/state')).json();
    if (state.sessions.length && state.autoToday) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(state.sessions.length, 1);
  const [s] = state.sessions;
  assert.deepEqual([s.id, s.state, s.open, s.title, s.where, s.file], ['aaa', 'finished', false, `Fix ${evil}`, 'Terminal', undefined]);
  assert.equal(state.autoToday, 1);
  assert.equal((await ask('/api/state?auto=1')).json().sessions.length, 2);

  const d = (await ask('/api/session?id=aaa')).json();
  assert.deepEqual([d.request.text, d.reply.text], [`please ${evil}`, 'Done. Shall I go on?']);
  for (const id of ['', 'zzz', '../../x', '..%5C..%5Cx']) assert.equal((await ask(`/api/session?id=${id}`)).status, 404);

  const r = (await ask('/api/report?range=today')).json();
  assert.deepEqual([r.total.sessions, r.total.finished, r.total.out, r.autoRuns.sessions], [1, 1, 1000, 1]);
  const csv = await ask('/api/report.csv?range=7d');
  assert.match(csv.headers['content-disposition'], /filename="claude-watch-shop-7d\.csv"/);
  assert.match(csv.body, /^\ufeffWorktree,/);
  assert.equal((await ask('/api/report?range=nonsense')).json().range, 'today');
});

/** Two repos in one folder, with a session of today in the shop, in its worktree and in the blog, and one that is open in the worktree and in the blog. */
function twoRepos() {
  const dir = path.join(tempDir(repoFree(__dirname)), 'code'), shop = repo(path.join(dir, 'shop')), blog = repo(path.join(dir, 'blog')), fix = worktree(shop, 'fix', path.join(dir, 'shop-fix'), 'fix/price'), now = Date.now();
  const log = (cwd, id, n, more) => [title(`Title ${id}`), you(now - 3 * MIN, `request ${id}`, { cwd, ...more }), claude(now - 2 * MIN, `m-${id}`, { text: 'Done. Shall I go on?', usage: { output_tokens: n }, cwd, ...more })], robot = { entrypoint: 'sdk-cli' };
  return { dir, shop, blog, fix, key: d => core.pathKey(d),
    logs: { 'shop1.jsonl': log(shop, 'shop1', 1), 'shop2.jsonl': log(path.join(fix, 'src'), 'shop2', 10), 'shop3.jsonl': log(shop, 'shop3', 100, robot),
      'blog1.jsonl': log(blog, 'blog1', 1000), 'blog2.jsonl': log(blog, 'blog2', 10_000), 'blog3.jsonl': log(blog, 'blog3', 100_000, robot) },
    open: { [process.pid]: { sessionId: 'shop2', cwd: fix }, [process.ppid]: { sessionId: 'blog2', cwd: blog } } };
}
const ids = r => r.json().sessions.map(s => s.id).sort().join(' ');

test('the first start asks which repo to follow, and remembers it', async t => {
  const x = twoRepos(), { ask, choose, dataDir } = await serve(t, x.logs, { root: '', open: x.open }), file = path.join(dataDir, 'repo.json');
  const list = await until(async () => { const r = (await ask('/api/repos')).json(); return r.repos.length === 2 && r.repos.every(y => y.sessions === 2) && r; }, 'the list of repos');
  assert.deepEqual([list.repo, list.repos.map(r => [r.name, r.root, r.isRepo]).sort()], [null, [['blog', x.blog, true], ['shop', x.shop, true]]], 'the worktree is not a repo of its own');
  assert.ok(list.repos.every(r => Date.now() - r.last < 5 * MIN) && list.history.reading === false);
  // Until then the page gets nothing about any session.
  const state = (await ask('/api/state?auto=1')).json();
  assert.deepEqual([state.repo, state.here, state.sessions, state.autoToday, state.moreFinished, state.usage], [null, true, [], 0, 0, []]);
  const phone = (await ask('/api/state', PHONE)).json();
  assert.deepEqual([phone.repo, phone.here, phone.sessions], [null, false, []], 'a phone knows that it cannot choose');
  assert.deepEqual([(await ask('/api/session?id=shop1')).status, (await ask('/api/report?range=all')).status, (await ask('/api/report.csv')).status], [404, 409, 409]);
  assert.equal((await ask('/api/report')).body, 'Choose a repo first.');
  assert.equal(fs.existsSync(file), false);

  assert.deepEqual(await choose({ key: 'nonsense' }), [409, 'This repo is not in the list any more. Choose again.']);
  assert.deepEqual(await choose({}), [409, 'This repo is not in the list any more. Choose again.']);
  const saved = { key: x.key(x.shop), name: 'shop', root: x.shop }, shop = { ...saved, many: false };
  assert.deepEqual(await choose({ key: shop.key }), [200, shop]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { ...saved, isRepo: true });
  assert.deepEqual([(await ask('/api/state')).json().repo, ids(await ask('/api/state'))], [shop, 'shop1 shop2']);
  // The next start knows it. A broken file, or one from another system, means: ask again.
  assert.deepEqual((await (await serve(t, {}, { root: '', dataDir: copyOf(dataDir) })).ask('/api/state')).json().repo, shop);
  write(file, JSON.stringify(saved));
  assert.deepEqual((await (await serve(t, {}, { root: '', dataDir: copyOf(dataDir) })).ask('/api/state')).json().repo, shop, 'also a file without isRepo');
  for (const text of ['{"key":', '{}', 'null', '{"name":"shop","root":"shop"}', '{"name":5,"root":5}']) {
    const other = path.join(tempDir(), 'data');
    write(path.join(other, 'repo.json'), text);
    assert.equal((await (await serve(t, {}, { root: '', dataDir: other })).ask('/api/state')).json().repo, null, text);
    assert.equal(fs.readFileSync(path.join(other, 'repo.json'), 'utf8'), text, 'and the file stays until you choose');
  }
});
/** Only the small files: a database can be open in one place only. */
function copyOf(dataDir) { const to = path.join(tempDir(), 'data'); fs.mkdirSync(to); fs.copyFileSync(path.join(dataDir, 'repo.json'), path.join(to, 'repo.json')); return to; }

test('All repos: one choice shows the sessions of every repo, and the next start knows it', async t => {
  const x = twoRepos(), { ask, choose, app, dataDir } = await serve(t, x.logs, { root: '', open: x.open });
  const every = { key: '*', name: 'All repos', root: '', many: true, all: true };
  assert.equal((await choose({ key: '*' }, PHONE))[0], 405, 'a phone cannot choose');
  assert.deepEqual(await choose({ folder: '*' }).then(r => r[0]), 409, 'a typed star is a folder, not All repos');
  assert.deepEqual(await choose({ key: '*' }), [200, every]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'repo.json'), 'utf8')), { all: true });
  await until(async () => ids(await ask('/api/state?auto=1')) === 'blog1 blog2 blog3 shop1 shop2 shop3', 'the sessions of both repos');
  assert.equal(ids(await ask('/api/state', PHONE)), 'blog1 blog2 shop1 shop2');
  for (const id of ['shop1', 'blog1']) assert.equal((await ask(`/api/session?id=${id}`)).status, 200);
  const report = await until(async () => { const r = (await ask('/api/report?range=all&auto=1')).json(); return r.total.out === 111_111 && r; }, 'the report');
  assert.deepEqual([report.repo, report.rows.map(y => [y.name, y.out]).sort()], ['*', [['blog', 111_000], ['shop', 111]]]);
  assert.deepEqual([app.mine('shop2'), app.mine('blog2'), app.mine('new')], [true, true, true]);
  assert.deepEqual(app.places().map(p => p.name).sort(), ['blog', 'shop']);
  assert.deepEqual((await (await serve(t, {}, { root: '', dataDir: copyOf(dataDir) })).ask('/api/state')).json().repo, every);
  // And back to one repo: the others stay on the computer again.
  await until(async () => (await ask('/api/repos')).json().repos.length === 2, 'the list');
  assert.equal((await choose({ key: x.key(x.shop) }))[0], 200);
  assert.equal(ids(await ask('/api/state?auto=1')), 'shop1 shop2 shop3');
  assert.equal((await ask('/api/session?id=blog1')).status, 404);
});

test('only the repo that you chose leaves the server, also for a phone and also when somebody asks for a session by its id', async t => {
  const x = twoRepos(), { ask, choose, app } = await serve(t, x.logs, { root: x.shop, open: x.open });
  await until(async () => (await ask('/api/state')).json().autoToday === 1 && ids(await ask('/api/state')) === 'shop1 shop2', 'the sessions');
  for (const who of [{}, PHONE]) {
    const get = async url => { const r = await ask(url, who); assert.doesNotMatch(r.body, /blog/i, url); return r; };
    const state = (await get('/api/state')).json(), [open] = state.sessions.filter(s => s.open);
    assert.deepEqual([open.id, open.tree.name, open.tree.root, open.branch, open.repo.key], ['shop2', 'shop-fix', x.fix, 'fix/price', x.key(x.shop)]);
    assert.deepEqual([state.repo.name, state.here, state.sessions.length, state.autoToday], ['shop', who !== PHONE, 2, 1]);
    assert.equal(ids(await get('/api/state?auto=1')), 'shop1 shop2 shop3');
    for (const id of ['shop1', 'shop2', 'shop3']) assert.equal((await get(`/api/session?id=${id}`)).json().request.text, `request ${id}`);
    for (const id of ['blog1', 'blog2', 'blog3']) assert.deepEqual([(await ask(`/api/session?id=${id}`, who)).status, (await ask(`/api/session?id=${id}`, who)).body], [404, 'This session is not on the dashboard any more.']);
    for (const range of ['today', 'all']) {
      const r = (await get(`/api/report?range=${range}`)).json();
      assert.deepEqual([r.repo, r.total.out, r.total.sessions, r.autoRuns.sessions], [x.key(x.shop), 11, 2, 1]);
      assert.deepEqual(r.rows.map(y => [y.name, y.root, y.out]).sort(), [['Main folder', x.shop, 1], ['shop-fix', x.fix, 10]]);
    }
    assert.equal((await get('/api/report?range=all&auto=1')).json().total.out, 111);
    const csv = await get('/api/report.csv?range=all');
    assert.equal(csv.body.trim().split('\r\n').length, 4, 'the names of the columns, two lines and the total');
  }
  // The other repos are only for the question which one to follow, and that is asked on this computer.
  assert.match((await ask('/api/repos')).body, /blog/);
  for (const url of ['/api/repos', '/api/repo']) assert.deepEqual([(await ask(url, PHONE)).status, (await ask(url, PHONE)).body], [403, 'Only from this computer.']);
  const [status] = await choose({ key: x.key(x.blog) }, PHONE);
  assert.equal(status, 405);
  for (const [headers, want] of [[{ Origin: 'https://evil.com' }, 400], [{ 'Content-Type': 'text/plain' }, 400], [{ 'Sec-Fetch-Site': 'cross-site' }, 403], [{ Host: 'evil.com' }, 403]]) assert.equal((await choose({ key: x.key(x.blog) }, headers))[0], want);
  assert.equal((await ask('/api/repo')).status, 404, 'it can only be set');
  assert.equal(app.repo.name, 'shop');

  // For the hooks: which open session is it?
  assert.deepEqual([app.mine('shop2'), app.mine('blog2'), app.mine('new')], [true, false, undefined]);

  // Another choice shows its past at once, everywhere.
  assert.equal((await choose({ key: x.key(x.blog) }))[0], 200);
  assert.equal(ids(await ask('/api/state?auto=1')), 'blog1 blog2 blog3');
  const r = (await ask('/api/report?range=all')).json();
  assert.deepEqual([r.repo, r.total.out, r.rows.map(y => y.name)], [x.key(x.blog), 11_000, ['Main folder']]);
  assert.deepEqual([app.mine('shop2'), app.mine('blog2')], [false, true]);
  assert.deepEqual([(await ask('/api/session?id=shop2')).status, (await ask('/api/session?id=blog2')).status], [404, 200]);
});

test('you can follow a folder with many repos: everything in it, and all sessions that were started there', async t => {
  const x = twoRepos(), base = tempDir(repoFree(__dirname)), clone = repo(path.join(tempDir(), 'clone')), old = repo(path.join(base, 'old')), now = Date.now(), dir = x.dir;
  const log = (cwd, id, n, more, start = cwd) => [title(`Title ${id}`), you(now - 3 * MIN, `request ${id}`, { cwd: start, ...more }), claude(now - 2 * MIN, `m-${id}`, { text: 'Done. Shall I go on?', usage: { output_tokens: n }, cwd, ...more })];
  const far = (id, n, more) => log(clone, id, n, more, dir), robot = { entrypoint: 'sdk-cli' };                     // started in the folder, and at work in a clone somewhere else
  const kids = [0, 1, 2].map(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }));
  t.after(() => kids.forEach(k => k.kill()));
  const { ask, choose, app } = await serve(t, { ...x.logs, 'far1.jsonl': far('far1', 1e6), 'far2.jsonl': far('far2', 1e7), 'far3.jsonl': far('far3', 1e8, robot), 'old1.jsonl': log(old, 'old1', 1e9), 'old2.jsonl': log(old, 'old2', 1e9, robot) },
    { root: '', starts: { far1: dir, far2: dir, far3: dir }, open: { ...x.open, [kids[0].pid]: { sessionId: 'far2', cwd: dir }, [kids[1].pid]: { sessionId: 'new', cwd: dir }, [kids[2].pid]: { sessionId: 'old1', cwd: old } } });
  // The list offers it, before the repos in it.
  const list = await until(async () => { const r = (await ask('/api/repos')).json().repos; return r.length === 5 && r.reduce((n, y) => n + y.sessions, 0) === 13 && r; }, 'the list');
  assert.deepEqual(list.map(r => [r.root, r.isRepo, r.repos, r.sessions]).slice(0, 1), [[dir, false, 2, 6]]);
  const all = { key: x.key(dir), name: 'code', root: dir, many: true };
  assert.deepEqual([await choose({ key: x.key(dir) }), await choose({ folder: dir })], [[200, all], [200, all]]);

  const mine = 'blog1 blog2 far1 far2 new shop1 shop2';
  await until(async () => ids(await ask('/api/state')) === mine, 'its sessions');
  for (const who of [{}, PHONE]) {
    const state = (await ask('/api/state', who)).json(), by = Object.fromEntries(state.sessions.map(s => [s.id, s]));
    assert.deepEqual([state.repo, state.autoToday, ids(await ask('/api/state', who))], [all, 3, mine]);
    assert.deepEqual(['shop2', 'blog1', 'far1', 'far2', 'new'].map(id => [by[id].repo.name, by[id].tree && by[id].tree.name, by[id].away]), [['shop', 'shop-fix', false], ['blog', null, false], ['clone', null, true], ['clone', null, true], [all.name, null, false]]);
    assert.equal(ids(await ask('/api/state?auto=1', who)), 'blog1 blog2 blog3 far1 far2 far3 new shop1 shop2 shop3');
    for (const id of ['shop1', 'blog3', 'far1', 'far2', 'far3']) assert.equal((await ask(`/api/session?id=${id}`, who)).json().request.text, `request ${id}`, id);
    for (const id of ['old1', 'old2']) assert.equal((await ask(`/api/session?id=${id}`, who)).status, 404, id);
    const r = (await ask('/api/report?range=all', who)).json();
    assert.deepEqual([r.repo, r.many, r.total.out, r.total.sessions, r.autoRuns.sessions], [all.key, true, 11_011_011, 6, 3]);
    assert.deepEqual(Object.fromEntries(r.rows.map(y => [y.name, [y.out, y.away]])), { shop: [11, false], blog: [11_000, false], clone: [11e6, true] });
    assert.match((await ask('/api/report.csv?range=all', who)).body, /^\ufeffRepo,Folder,/);
  }
  assert.deepEqual(['shop2', 'blog2', 'far2', 'new', 'old1', 'unknown'].map(id => app.mine(id)), [true, true, true, true, false, undefined], 'for the hooks');

  // The repo alone is what it was: no other repo, and no session that only began there.
  assert.equal((await choose({ key: x.key(x.shop) }))[1].many, false);
  assert.deepEqual([ids(await ask('/api/state')), app.mine('far2'), app.mine('new')], ['shop1 shop2', false, undefined]);
  // A git repo that other repos lie in works like such a folder.
  repo(dir);
  const git = await serve(t, { 'shop1.jsonl': log(x.shop, 'shop1', 1), 'top.jsonl': log(dir, 'top', 10), 'far1.jsonl': far('far1', 100), 'old1.jsonl': log(old, 'old1', 1000) }, { root: dir, starts: { far1: dir } });
  await until(async () => ids(await git.ask('/api/state')) === 'far1 shop1 top', 'the sessions of all three');
  assert.deepEqual((await git.ask('/api/report?range=all')).json().rows.map(y => [y.name, y.out]).sort(), [[all.name, 10], ['clone', 100], ['shop', 1]].sort());
});

test('an automatic run that closed a moment ago is there before the history knows it', async t => {
  const x = twoRepos(), old = repo(path.join(tempDir(repoFree(__dirname)), 'old')), robot = { entrypoint: 'sdk-cli' }, now = Date.now();
  const logs = { 'shop3.jsonl': x.logs['shop3.jsonl'], 'old1.jsonl': [you(now - 3 * MIN, 'tick', { cwd: old, ...robot }), claude(now - 2 * MIN, 'm-old1', { text: 'ok', cwd: old, ...robot })] };
  for (const root of [x.dir, x.shop]) {
    const kids = [0, 1].map(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }));
    t.after(() => kids.forEach(k => k.kill()));
    const { ask } = await serve(t, logs, { root, history: false, open: { [kids[0].pid]: { sessionId: 'shop3', cwd: x.shop, ...robot }, [kids[1].pid]: { sessionId: 'old1', cwd: old, ...robot } } });
    const get = async () => { const r = await ask('/api/state?auto=1'); assert.equal(r.status, 200, r.body); return r.json(); }, look = s => [s.autoToday, s.sessions.map(y => [y.id, y.open, y.repo.name])];
    assert.deepEqual(look(await get()), [1, [['shop3', true, 'shop']]]);
    kids.forEach(k => k.kill());
    assert.deepEqual(look(await until(async () => { const s = await get(); return !s.sessions[0].open && s; }, 'the end of both runs')), [1, [['shop3', false, 'shop']]]);
    assert.equal((await ask('/api/report?range=today')).status, 200);
  }
});

test('you can type a folder: the repo, a worktree of it, a folder inside it, or one that is not a repo', async t => {
  const x = twoRepos(), { ask, choose } = await serve(t, {}, { root: '' }), notes = path.join(tempDir(repoFree(__dirname)), 'Notes'), shop = [200, { key: x.key(x.shop), name: 'shop', root: x.shop, many: false }];
  fs.mkdirSync(path.join(x.shop, 'src', 'pages'), { recursive: true });
  fs.mkdirSync(notes);
  const ways = [x.shop, path.join(x.shop, 'src', 'pages'), x.fix, `  "${x.fix}"  `, `${x.shop}${path.sep}`, `${x.shop}/src/..`];
  if (process.platform === 'win32') ways.push(x.shop.replace(/\\/g, '/'), x.shop.toUpperCase(), x.shop[0].toLowerCase() + x.shop.slice(1), `/${x.shop[0].toLowerCase()}${x.shop.slice(2).replace(/\\/g, '/')}`);
  for (const folder of ways) assert.deepEqual(await choose({ folder }), shop, folder);
  // A worktree whose folder is linked to somewhere else, and one that Claude Code made inside the repo.
  assert.deepEqual(await choose({ folder: worktree(x.shop, 'red', path.join(x.shop, '.claude', 'worktrees', 'red')) }), shop);
  const link = path.join(path.dirname(notes), 'link');
  fs.symlinkSync(x.shop, link, 'junction');
  assert.deepEqual(await choose({ folder: path.join(link, 'src') }), [200, { key: core.pathKey(link), name: 'link', root: link, many: false }], 'as you typed it');

  assert.deepEqual(await choose({ folder: notes }), [200, { key: core.pathKey(notes), name: 'Notes', root: notes, many: true }], 'a plain folder is fine too');
  assert.deepEqual((await ask('/api/state')).json().repo.name, 'Notes');
  const no = async (folder, re) => { const [status, text] = await choose({ folder }); assert.equal(status, 409, folder); assert.match(text, re); };
  await no(path.join(x.dir, 'nothing here'), /^There is no folder .*nothing here$/);
  await no(path.join(x.shop, '.git', 'HEAD'), /^There is no folder /);
  for (const f of ['', '  ', 'shop', './shop', '""']) await no(f, /^Type the whole path of the folder, for example /);
  const there = repo(tempDir());                                  // a repo right in the temporary folder is fine, the folder itself is not
  for (const f of [tempDir(), path.dirname(there)]) await no(f, /^This is the folder for temporary files\. Type the folder of your repo\.$/);
  assert.deepEqual([(await ask('/api/state')).json().repo.name, (await choose({ folder: 5 }))[0]], ['Notes', 409], 'a wrong folder changes nothing');
  assert.equal((await choose({ folder: there }))[1].root, there);
});

test('an answer that did not change is not sent again', async t => {
  const { ask } = await serve(t);
  await new Promise(r => setTimeout(r, 600));
  const one = await ask('/api/state');
  const two = await ask('/api/state', { 'X-Have': one.headers['x-tag'] });
  assert.deepEqual([two.status, two.body], [204, '']);
  assert.ok(Math.abs(Number(two.headers['x-now']) - Date.now()) < 5000);
});

test('every answer names the files of the page, so that an open page notices an update', async t => {
  const pages = tempDir();
  write(path.join(pages, 'index.html'), '<title>one</title>');
  write(path.join(pages, 'app.js'), '1');
  const { ask } = await serve(t, {}, { pages });
  const name = async (url = '/api/state', headers) => (await ask(url, headers)).headers['x-page'];
  const first = await name(), one = await ask('/api/state');
  assert.match(first, /^[\w-]{16}$/);
  assert.deepEqual([await name(), await name('/api/ping'), await name('/api/state', { 'X-Have': one.headers['x-tag'] }), (await ask('/')).body], [first, first, first, '<title>one</title>']);
  const changed = async () => { for (const end = Date.now() + 8000; Date.now() < end; await new Promise(r => setTimeout(r, 200))) { const now = await name(); if (now !== first) return now; } return first; };
  write(path.join(pages, 'app.js'), '22');
  const second = await changed();
  assert.notEqual(second, first);
  assert.match(second, /^[\w-]{16}$/);
  // In the middle of an update the folder can be gone for a moment: then the last name stays.
  fs.renameSync(pages, `${pages}-away`);
  await new Promise(r => setTimeout(r, 2300));
  assert.equal(await name(), second);
  fs.renameSync(`${pages}-away`, pages);
});

test('the phone setting is seen and changed only from this computer, and a phone that remote.js let in is served', async t => {
  const { ask } = await serve(t);
  assert.equal((await ask('/api/remote')).status, 404, 'no phone door in tests');
  const app = { remote: { status: () => ({ on: false, port: 4319 }), act: async b => { app.last = b; } } };
  const server = http.createServer(createHandler(app, { owner: done => done('me@example.com') }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = (url, headers = {}, method = 'GET', body = '') => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: server.address().port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, body: s }));
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal((await send('/api/remote')).status, 200);
  assert.equal((await send('/api/remote', JSON_TYPE, 'POST', '{"on":true}')).status, 200);
  assert.deepEqual(app.last, { on: true });
  assert.equal((await send('/api/remote', JSON_TYPE, 'POST', 'not json')).status, 400);
  assert.equal((await send('/api/remote', {}, 'POST', '{"on":false}')).status, 400, 'a form of another website cannot say it is JSON');
  assert.equal((await send('/api/remote', { ...JSON_TYPE, Origin: 'https://evil.com' }, 'POST', '{"on":false}')).status, 400);
  assert.deepEqual(app.last, { on: true });
  assert.equal((await send('/api/state', {}, 'POST')).status, 405, 'nothing else takes a POST');
  assert.equal((await send('/api/remote', { Host: 'pc.tail1.ts.net', 'Tailscale-User-Login': 'me@example.com' })).status, 403, 'not through Tailscale');
  assert.equal((await send('/api/remote', { Host: 'pc.tail1.ts.net', 'Tailscale-User-Login': 'me@example.com' }, 'POST', '{"on":false}')).status, 405);
  assert.equal((await send('/api/remote', { 'Sec-Fetch-Site': 'cross-site' }, 'POST', '{"on":false}')).status, 403, 'not from another website');
  const phone = http.createServer(createHandler(app, { kind: () => 'remote' }));
  await new Promise(r => phone.listen(0, HOST, r));
  t.after(() => { phone.closeAllConnections(); phone.close(); });
  const through = await new Promise((resolve, reject) => http.get({ host: HOST, port: phone.address().port, path: '/api/ping', headers: { Host: '203.0.113.5:4318' } }, res => resolve(res.statusCode)).on('error', reject));
  assert.equal(through, 200, 'any address, because remote.js already checked the cookie');
});

/** A server with a pretend reply part, and a way to send it anything. */
async function withReplies(t, replies, options = {}) {
  const server = http.createServer(createHandler({ replies, state: (auto, who) => who, session: (id, who) => who }, { owner: done => done('me@example.com'), ...options }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const send = (url, headers = {}, method = 'GET', body = '') => new Promise((resolve, reject) => {
    send.last = http.request({ host: HOST, port: server.address().port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, body: s }));
    });
    send.last.on('error', reject);
    send.last.end(body);
  });
  return send;
}

test('the reply settings and the hooks are only for this computer, and a hook can wait for its answer', async t => {
  const { ask } = await serve(t);
  assert.equal((await ask('/api/replies')).status, 404, 'no reply part in this test');
  const acts = [];
  let reply;
  const send = await withReplies(t, { phone: true, status: () => ({ phone: true }), act: b => { acts.push(b); if (b.hooks === 'bad') throw new Error('This is not one of your Claude folders.'); },
    hook: (b, gone) => { acts.push(b); return b.kind === 'stop' ? new Promise(r => { reply = r; gone(() => acts.push('gone')); }) : {}; } });
  assert.deepEqual(await send('/api/replies'), { status: 200, body: '{"phone":true}' });
  assert.equal((await send('/api/replies', JSON_TYPE, 'POST', '{"phone":false}')).status, 200);
  assert.deepEqual(acts, [{ phone: false }]);
  assert.deepEqual(await send('/api/replies', JSON_TYPE, 'POST', '{"hooks":"bad"}'), { status: 409, body: 'This is not one of your Claude folders.' });
  acts.length = 0;
  const no = [[{}, 400], [{ 'Content-Type': 'text/plain' }, 400], [{ ...JSON_TYPE, Origin: 'https://evil.com' }, 400], [{ ...JSON_TYPE, 'Sec-Fetch-Site': 'cross-site' }, 403], [{ ...JSON_TYPE, Host: 'evil.com' }, 403], [{ ...JSON_TYPE, ...PHONE }, 405]];
  for (const [headers, status] of no) assert.equal((await send('/api/replies', headers, 'POST', '{"phone":true}')).status, status, JSON.stringify(headers));
  assert.equal((await send('/api/replies', JSON_TYPE, 'POST', 'null')).status, 400);
  assert.equal((await send('/api/replies', PHONE)).status, 403);
  for (const [headers, method] of [[JSON_TYPE, 'POST'], [HOOK, 'GET'], [{ ...HOOK, 'Sec-Fetch-Site': 'cross-site' }, 'POST']]) assert.equal((await send('/api/hook', headers, method, method === 'GET' ? '' : '{}')).status, 403);
  assert.equal((await send('/api/hook', { ...HOOK, ...PHONE }, 'POST', '{}')).status, 405);
  assert.equal((await send('/api/hook', HOOK, 'POST', 'x')).status, 400);
  assert.deepEqual(acts, [], 'none of these reached it');

  assert.deepEqual(await send('/api/hook', HOOK, 'POST', '{"kind":"ask"}'), { status: 200, body: '{}' });
  const waiting = send('/api/hook', HOOK, 'POST', '{"kind":"stop"}');
  while (!reply) await new Promise(r => setTimeout(r, 5));
  reply({ say: 'yes' });
  assert.deepEqual(await waiting, { status: 200, body: '{"say":"yes"}' });
  // A hook that ends by itself is noticed.
  acts.length = 0;
  reply = null;
  send('/api/hook', HOOK, 'POST', '{"kind":"stop"}').catch(() => {});
  while (!reply) await new Promise(r => setTimeout(r, 5));
  send.last.destroy();
  for (let i = 0; i < 200 && acts.length < 2; i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(acts, [{ kind: 'stop' }, 'gone']);
});

test('a reply comes from our own page only, and from a phone only when you allowed it', async t => {
  const got = [], replies = { phone: false, reply: b => { got.push(b); if (b.key === 'old') throw new Error('Claude is not waiting for this any more.'); } };
  const send = await withReplies(t, replies), remote = await withReplies(t, replies, { kind: () => 'remote' });
  const body = '{"session":"a","key":"k","answers":["yes"]}', OUT = { Host: '203.0.113.5:4319' };
  assert.deepEqual(await send('/api/reply', { ...JSON_TYPE, Origin: `http://127.0.0.1:${PORT}` }, 'POST', body), { status: 200, body: '{"ok":true}' });
  assert.deepEqual(got, [{ session: 'a', key: 'k', answers: ['yes'] }]);
  assert.deepEqual(await send('/api/reply', JSON_TYPE, 'POST', '{"key":"old"}'), { status: 409, body: 'Claude is not waiting for this any more.' });
  got.length = 0;
  const no = [[{}, 400], [{ 'Content-Type': 'text/plain' }, 400], [{ ...JSON_TYPE, Origin: 'https://evil.com' }, 400], [{ ...JSON_TYPE, Origin: 'null' }, 400], [{ ...JSON_TYPE, 'Sec-Fetch-Site': 'cross-site' }, 403], [{ ...JSON_TYPE, 'Sec-Fetch-Site': 'same-site' }, 403],
    [{ ...JSON_TYPE, Host: 'evil.com' }, 403], [{ ...JSON_TYPE, ...PHONE }, 403], [{ ...JSON_TYPE, ...PHONE, 'Tailscale-User-Login': 'other@example.com' }, 403]];
  for (const [headers, status] of no) assert.equal((await send('/api/reply', headers, 'POST', body)).status, status, JSON.stringify(headers));
  assert.equal((await remote('/api/reply', { ...JSON_TYPE, ...OUT }, 'POST', body)).status, 403);
  assert.equal((await send('/api/reply')).status, 404);
  assert.deepEqual(got, [], 'none of these reached a session');
  assert.deepEqual((await send('/api/state')).body, '{"here":true,"may":true}');
  assert.deepEqual([(await send('/api/state', PHONE)).body, (await remote('/api/session?id=a', OUT)).body], ['{"here":false,"may":false}', '{"here":false,"may":false}']);

  replies.phone = true;                                                            // you allowed it on the computer
  assert.equal((await send('/api/reply', { ...JSON_TYPE, ...PHONE, Origin: 'https://pc.tail1.ts.net' }, 'POST', body)).status, 200);
  assert.equal((await remote('/api/reply', { ...JSON_TYPE, ...OUT, Origin: 'https://203.0.113.5:4319' }, 'POST', body)).status, 200);
  assert.equal((await remote('/api/reply', { ...JSON_TYPE, ...OUT, Origin: 'https://evil.com' }, 'POST', body)).status, 400);
  assert.equal((await send('/api/reply', { ...JSON_TYPE, ...PHONE, 'Tailscale-User-Login': 'other@example.com' }, 'POST', body)).status, 403);
  for (const url of ['/api/replies', '/api/remote', '/api/hook']) assert.equal((await remote(url, { ...HOOK, ...OUT }, 'POST', '{}')).status, 405, 'only the reply itself');
  assert.equal(got.length, 2);
});

test('the Chat is only for this computer and our own page: list, read, ask, stop and hide', async t => {
  const did = [];
  const chat = {
    list: () => [{ id: 'cabc123-0a0b0c', title: 'Pro plan storage' }],
    identity: async ({ fresh }) => ({ ok: true, key: 'team', handle: null, fresh }),
    running: () => null,
    get: id => (id === 'cabc123-0a0b0c' ? { id, turns: [] } : null),
    ask: async (id, question) => {
      did.push(['ask', id, question]);
      if (question === 'busy') throw Object.assign(new Error('An answer is still being written.'), { status: 409 });
      return { id: 'cabc123-0a0b0c' };
    },
    stop: id => { did.push(['stop', id]); return id === 'cabc123-0a0b0c'; },
    hide: id => { did.push(['hide', id]); return id === 'cabc123-0a0b0c'; },
  };
  const send = await withReplies(t, null);
  const server = http.createServer(createHandler({ chat }, { owner: done => done('me@example.com') }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const go = (url, headers = {}, method = 'GET', body = '') => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: server.address().port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, body: s }));
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal((await send('/api/chat')).status, 404, 'no chat part, no chat');

  const list = await go('/api/chat?fresh=1');
  assert.equal(list.status, 200);
  assert.deepEqual(JSON.parse(list.body), { chats: chat.list(), me: { ok: true, key: 'team', handle: null, fresh: true }, running: null });
  assert.equal((await go('/api/chat/get?id=cabc123-0a0b0c')).status, 200);
  assert.equal((await go('/api/chat/get?id=nope')).status, 404);

  const asked = await go('/api/chat/ask', JSON_TYPE, 'POST', JSON.stringify({ chat: null, question: 'What storage on Pro?' }));
  assert.deepEqual([asked.status, JSON.parse(asked.body)], [200, { id: 'cabc123-0a0b0c' }]);
  const busy = await go('/api/chat/ask', JSON_TYPE, 'POST', JSON.stringify({ chat: 'cabc123-0a0b0c', question: 'busy' }));
  assert.deepEqual([busy.status, JSON.parse(busy.body)], [409, { error: 'An answer is still being written.' }]);
  assert.equal((await go('/api/chat/stop', JSON_TYPE, 'POST', '{"id":"cabc123-0a0b0c"}')).status, 200);
  assert.equal((await go('/api/chat/hide', JSON_TYPE, 'POST', '{"id":"other"}')).status, 404);
  assert.deepEqual(did, [['ask', null, 'What storage on Pro?'], ['ask', 'cabc123-0a0b0c', 'busy'], ['stop', 'cabc123-0a0b0c'], ['hide', 'other']]);

  assert.equal((await go('/api/chat/ask', {}, 'POST', '{"question":"x"}')).status, 400, 'a form of another website cannot say it is JSON');
  assert.equal((await go('/api/chat/ask', { ...JSON_TYPE, 'Sec-Fetch-Site': 'cross-site' }, 'POST', '{"question":"x"}')).status, 403);
  assert.equal((await go('/api/chat', PHONE)).status, 403, 'not from a phone');
  assert.equal((await go('/api/chat/ask', { ...PHONE, ...JSON_TYPE }, 'POST', '{"question":"x"}')).status, 405);
  assert.equal(did.length, 4, 'nothing refused reached the chat');
});

test('CPU and RAM: real numbers on this system, kept only in memory, and macOS RAM counts the cache it gives back', async t => {
  const dir = tempDir();
  const app = createApp({ dataDir: path.join(dir, 'data'), folders: [path.join(dir, '.claude')], history: false });
  t.after(() => app.close());
  await new Promise(r => setTimeout(r, 1300));       // the first reading comes after 1 s
  const s = app.system();
  assert.deepEqual(Object.keys(s), ['cores', 'total', 'samples']);
  assert.ok(s.cores > 0 && s.total > 0, `${process.platform}: cores and RAM are known`);
  const [one] = s.samples;
  assert.deepEqual(Object.keys(one), ['t', 'cpu', 'ram', 'used']);
  assert.ok(one.cpu >= 0 && one.cpu <= 100 && one.ram > 0 && one.ram <= 100, `${process.platform}: CPU ${one.cpu}%, RAM ${one.ram}%`);
  assert.ok(!fs.readdirSync(dir).includes('data') || !fs.readdirSync(path.join(dir, 'data')).some(f => /system|cpu|ram/i.test(f)), 'nothing written to disk');

  // vm_stat of a Mac with Apple silicon (16 KB pages) and of an Intel Mac (4 KB pages).
  const mac = size => `Mach Virtual Memory Statistics: (page size of ${size} bytes)
Pages free:                               12345.
Pages active:                            234567.
Pages inactive:                          223344.
Pages speculative:                         5678.
Pages throttled:                              0.
Pages wired down:                        123456.
Pages purgeable:                          10000.
"Translation faults":                 123456789.
Pages occupied by compressor:             98765.
`;
  assert.equal(vmStatAvailable(mac(16384)), (12345 + 5678 + 223344) * 16384);
  assert.equal(vmStatAvailable(mac(4096)), (12345 + 5678 + 223344) * 4096);
  assert.equal(vmStatAvailable('vm_stat: not found'), null);

  // As after 2 hours of sleep: the next reading throws out what is older than 30 minutes.
  const real = Date.now;
  t.after(() => { Date.now = real; });
  Date.now = () => real() + 2 * 60 * MIN;
  await new Promise(r => setTimeout(r, 5000));
  assert.equal(app.system().samples.length, 1, 'only the new reading is left');
});

// ---------------------------------------------------------------- push

/** A server with the real push part, and a pretend push service behind it that keeps what it gets. `post` sends what the page sends. */
async function withPush(t, x = twoRepos()) {
  const s = await serve(t, x.logs, { root: x.shop, open: x.open }), sent = [];
  const push = s.app.push = new Push({ dataDir: s.dataDir, request: async (url, o) => { sent.push({ url, ...o }); return { status: 201 }; }, log: () => {} });
  t.after(() => push.close());
  return { ...s, x, sent, post: (body, headers = {}) => s.ask('/api/push', { ...JSON_TYPE, ...headers }, 'POST', JSON.stringify(body)) };
}
const AGENT = {
  chrome: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
};

test('push: a browser turns it on with its push address and gets a first message, and only this computer sees the devices', async t => {
  const { ask, post, app, sent, dataDir } = await withPush(t), pc = pushDevice(1), phone = pushDevice(2, 'web.push.apple.com');
  const CHROME = { 'User-Agent': AGENT.chrome }, IPHONE = { ...PHONE, Origin: 'https://pc.tail1.ts.net', 'User-Agent': AGENT.iphone };
  // Nothing is there at the start, and nothing is made before somebody turns push on.
  assert.deepEqual([(await ask('/api/push')).json(), (await ask('/api/push', PHONE)).json()], [{ mine: '', devices: [] }, { mine: '' }]);
  assert.equal(fs.existsSync(path.join(dataDir, 'push.json')), false);

  // The page asks for the key of this Claude Watch, and then gives the push address of its browser.
  const { key } = (await post({ start: true }, CHROME)).json();
  assert.deepEqual([Buffer.from(key, 'base64url').length, Buffer.from(key, 'base64url')[0]], [65, 4]);
  const first = (await post({ add: pc.sub }, CHROME)).json();
  assert.deepEqual([first.mine.length, first.devices.map(d => [d.id, d.name, d.last, d.failed])], [12, [[first.mine, 'Chrome on Windows', 0, '']]]);
  await until(() => sent.length === 1, 'the first message');
  assert.deepEqual([sent[0].url, openPush(pc, sent[0].body)], [pc.sub.endpoint, { title: 'Push is on', body: 'You get a message like this when a session needs you.', tag: 'push-is-on', id: '' }]);
  assert.equal((await post({ add: pc.sub }, CHROME)).json().mine, first.mine, 'the same browser again is the same device');

  // A phone adds itself, and learns nothing about the others.
  const second = (await post({ add: phone.sub }, IPHONE)).json();
  assert.deepEqual([Object.keys(second), second.mine.length], [['mine'], 12]);
  await until(() => sent.length === 2, 'the first message for the phone');
  assert.deepEqual([sent[1].url, openPush(phone, sent[1].body).title], [phone.sub.endpoint, 'Push is on']);
  assert.throws(() => openPush(pc, sent[1].body), 'only the phone itself can read its message');
  assert.deepEqual((await ask('/api/push')).json().devices.map(d => d.name), ['Chrome on Windows', 'Safari on an iPhone']);
  for (const who of [{}, PHONE]) assert.doesNotMatch((await ask('/api/push', who)).body, /device-|googleapis|apple\.com|p256dh|auth/, 'never an address or a key');

  // "Is push still on for me?"
  assert.deepEqual([(await post({ mine: phone.sub.endpoint }, IPHONE)).json(), (await post({ mine: 'https://fcm.googleapis.com/send/unknown' }, IPHONE)).json()], [{ mine: second.mine }, { mine: '' }]);
  assert.equal((await post({ mine: pc.sub.endpoint }, CHROME)).json().mine, first.mine);

  // A phone takes out only itself: it has to know the whole address, and it only knows its own.
  await post({ remove: first.mine }, IPHONE);
  assert.equal(app.push.list().length, 2);
  await post({ remove: phone.sub.endpoint }, IPHONE);
  assert.deepEqual(app.push.list().map(d => d.id), [first.mine]);
  // The computer removes any device, by the short name that the list gave it.
  await post({ add: phone.sub }, IPHONE);
  assert.deepEqual((await post({ remove: second.mine })).json().devices.map(d => d.id), [first.mine]);
  await until(() => sent.length === 3, 'a device that comes back is new again');

  // What is not a push address, or belongs to a service that Claude Watch does not send to, is refused in plain words.
  const no = [[{ ...pc.sub, endpoint: 'https://push.example.com/x' }, 'This browser uses a push service that Claude Watch does not send to. Chrome and Safari work.'], [{ ...pc.sub, endpoint: 'http://fcm.googleapis.com/x' }, 'That is not a push address.'],
    [{ endpoint: pc.sub.endpoint }, 'That is not a push address.'], ['x', 'That is not a push address.'], [{ ...pc.sub, keys: { ...pc.sub.keys, auth: 'short' } }, 'That is not a push address.']];
  for (const [add, text] of no) assert.deepEqual([(await post({ add })).status, (await post({ add })).body], [409, text], JSON.stringify(add));
  // And only our own page may send at all.
  const refused = [[{ Origin: 'https://evil.com' }, 400], [{ 'Content-Type': 'text/plain' }, 400], [{ 'Sec-Fetch-Site': 'cross-site' }, 403], [{ Host: 'evil.com' }, 403], [{ ...PHONE, 'Tailscale-User-Login': 'other@example.com' }, 403]];
  for (const [headers, status] of refused) assert.equal((await post({ add: pushDevice(9).sub }, headers)).status, status, JSON.stringify(headers));
  assert.equal((await ask('/api/push', {}, 'POST', 'x')).status, 400);
  assert.deepEqual([app.push.list().map(d => d.id), sent.length], [[first.mine], 3], 'none of these added a device or sent anything');
  // Without the push part the address does not exist.
  delete app.push;
  assert.deepEqual([(await ask('/api/push')).status, (await post({ start: true })).status], [404, 404]);
});

test('push: a message for what starts to need you or looks stuck, in the words of the page, and only for what you follow', async t => {
  const x = twoRepos(), now = Date.now(), kids = [0, 1, 2].map(() => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e6)'], { stdio: 'ignore' }));
  t.after(() => kids.forEach(k => k.kill()));
  const log = (cwd, id, last, more) => [title(`Title ${id}`), you(now - 30 * MIN, `request ${id}`, { cwd, ...more }), last(cwd, more)];
  const asks = text => (cwd, more) => claude(now - MIN, `m-${text}`, { text, cwd, ...more }), runs = (cwd, more) => claude(now - 15 * MIN, 'm-run', { tools: [['t1', 'Bash', { command: 'npm test' }]], cwd, ...more });
  x.logs = { 'shop1.jsonl': log(x.shop, 'shop1', asks('Which colour do you want?')), 'shop2.jsonl': log(x.fix, 'shop2', runs), 'shop3.jsonl': log(x.shop, 'shop3', asks('Shall the robot go on?'), { entrypoint: 'sdk-cli' }),
    'blog1.jsonl': log(x.blog, 'blog1', asks('Shall I publish the blog?')) };
  x.open = { [process.pid]: { sessionId: 'shop1', cwd: x.shop }, [kids[0].pid]: { sessionId: 'shop2', cwd: x.fix, status: 'busy', statusUpdatedAt: now - 30 * MIN },
    [kids[1].pid]: { sessionId: 'shop3', cwd: x.shop, entrypoint: 'sdk-cli' }, [kids[2].pid]: { sessionId: 'blog1', cwd: x.blog } };
  const s = await withPush(t, x), { app, sent, post, ask } = s, phone = pushDevice(1);
  await until(async () => (await ask('/api/state?auto=1')).json().sessions.filter(s => s.open).length === 3 && app.alerts().length === 2, 'the sessions');
  assert.deepEqual(app.alerts().sort((a, b) => a.id.localeCompare(b.id)), [
    { key: 'shop1 needs Which colour do you want?', id: 'shop1', title: 'Needs you: Title shop1', body: 'Asks you: Which colour do you want?' },
    { key: 'shop2 stuck Running npm test', id: 'shop2', title: 'Possibly stuck: Title shop2', body: 'No activity for 10 minutes.' }], 'not the automatic run, and not the other repo');

  // What already waits when push is turned on is not news.
  await post({ add: phone.sub });
  await until(() => sent.length === 1, 'the first message');
  await app.push.look(app.alerts());
  assert.equal(sent.length, 1);
  // A new question is.
  const fresh = { key: 'shop9 needs Go on?', id: 'shop9', title: 'Needs you: Title shop9', body: 'Asks you: Go on?' };
  await app.push.look([...app.alerts(), fresh]);
  assert.deepEqual([sent.length, openPush(phone, sent[1].body)], [2, { title: 'Needs you: Title shop9', body: 'Asks you: Go on?', tag: 'shop9', id: 'shop9' }]);
  await app.push.look([...app.alerts(), fresh]);
  assert.equal(sent.length, 2, 'once for every question');

  // Another repo is chosen: what waits there already is not news. Its next question is.
  const { choose } = s;
  assert.equal((await choose({ key: x.key(x.blog) }))[0], 200);
  await until(() => app.alerts().length === 1 && app.alerts()[0].id === 'blog1', 'the alerts of the other repo');
  await app.push.look(app.alerts());
  assert.equal(sent.length, 2);
  await app.push.look([...app.alerts(), { ...fresh, id: 'blog9', key: 'blog9 needs Go on?' }]);
  assert.deepEqual([sent.length, openPush(phone, sent[2].body).id], [3, 'blog9']);

  // Before a repo is chosen there is nothing to tell.
  const empty = await serve(t, x.logs, { root: '', open: x.open });
  await until(async () => (await empty.ask('/api/repos')).json().repos.length === 2, 'the repos to choose from');
  assert.deepEqual(empty.app.alerts(), []);
});

test('push: the words for every kind of waiting, and a name for a device from what its browser says', () => {
  const s = { id: 'a', state: 'needs', title: 'Alpha', text: 'npm test' };
  const said = more => { const a = alertOf({ ...s, ...more }); return `${a.title} / ${a.body}`; };
  assert.deepEqual(alertOf({ ...s, why: 'asks', text: 'Which colour?' }), { key: 'a needs Which colour?', id: 'a', title: 'Needs you: Alpha', body: 'Asks you: Which colour?' });
  assert.deepEqual([said({ why: 'permission', verb: 'Run' }), said({ why: 'permission' }), said({ why: 'plan', text: 'Step 1' }), said({ why: 'error', text: 'Rate limit' }), said({ why: 'dialog', text: 'A window is open' }), said({ state: 'stuck', why: '' })],
    ['Needs you: Alpha / Wants to run: npm test', 'Needs you: Alpha / Wants your permission: npm test', 'Needs you: Alpha / Has a plan for you to approve: Step 1', 'Needs you: Alpha / Stopped on an error: Rate limit',
      'Needs you: Alpha / Is waiting for you: A window is open', 'Possibly stuck: Alpha / No activity for 10 minutes.']);
  assert.notEqual(alertOf({ ...s, text: 'one' }).key, alertOf({ ...s, text: 'two' }).key, 'the next question of the same session is news again');

  const names = {
    [AGENT.chrome]: 'Chrome on Windows', [AGENT.iphone]: 'Safari on an iPhone',
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36': 'Chrome on Android',
    'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/27.0 Chrome/125.0.0.0 Mobile Safari/537.36': 'Samsung Internet on Android',
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1': 'Chrome on an iPhone',
    'Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1': 'Safari on an iPad',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15': 'Safari on a Mac',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0': 'Edge on Windows',
    'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0': 'Firefox on Linux',
    'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/140.0.0.0 Safari/537.36': 'Chrome on Linux',
    'curl/8.0': 'A browser', '': 'A browser',
  };
  for (const [agent, name] of Object.entries(names)) assert.equal(deviceName(agent), name, agent);
  assert.equal(deviceName(undefined), 'A browser');
});

// ---------------------------------------------------------------- the Jira tab

/** Made-up parts of the Jira tab (see jira.js, talk.js, work.js). They note what they are asked. */
function jiraParts() {
  const asked = [], fail = (code, message) => Object.assign(new Error(message), code ? { code } : {});
  const ticket = key => {
    asked.push(['ticket', key]);
    if (key === 'SHOP-404') throw fail('unknown', 'Jira has no ticket SHOP-404.');
    if (key === 'SHOP-500') throw fail('', 'a mistake in the program');
    if (!/^shop-\d+$/i.test(key)) throw fail('bad', 'This is not a ticket key.');
    return { key: 'SHOP-12', title: 'The cart loses items' };
  };
  return {
    asked,
    jira: {
      folder: '', pids: () => [], refresh: () => { asked.push(['refresh']); },
      view: who => { asked.push(['view', who]); return { state: 'ready', columns: [], total: 0 }; },
      set: async body => { asked.push(['set', body]); if (body.jql === 'wrong') throw fail('bad', 'Jira does not understand this search.'); },
      ticket: async key => ticket(key),
      brief: async key => { ticket(key); return '<ticket key="SHOP-12">'; },
    },
    talks: {
      pids: () => [], view: key => ({ key, busy: false, turns: [] }), stop: key => { asked.push(['stop', key]); }, forget: key => { asked.push(['forget', key]); },
      ask: (key, text, brief) => { asked.push(['ask', key, text, brief]); if (text === 'again') throw fail('busy', 'Claude is still answering.'); },
    },
    work: {
      can: () => ({ ok: true, why: '' }), list: () => [{ id: 'j1', key: 'SHOP-12', session: 'shop2', state: 'running' }], keyOf: id => (id === 'shop2' ? 'SHOP-12' : ''), tick() {},
      form: (key, brief) => ({ folders: [], accounts: [], prompt: 'Work on it.', preview: brief }), stop: id => { asked.push(['stop work', id]); },
      start: job => { asked.push(['start', job]); return { id: 'j2', key: job.key }; },
    },
  };
}

test('Jira: every page that is let in sees the tickets, and only this computer changes the search, asks Claude or starts work', async t => {
  const { ask, app } = await serve(t), p = jiraParts(), post = (url, body, headers = {}) => ask(url, { ...JSON_TYPE, ...headers }, 'POST', JSON.stringify(body));
  const told = async r => { const x = await r; return [x.status, x.body]; };
  assert.equal((await ask('/api/jira')).status, 404, 'without the Jira part there is nothing');
  Object.assign(app, { jira: p.jira, talks: p.talks, work: p.work });

  // The tickets: for this computer and for a phone. Only the computer may ask Claude and start work.
  const here = (await ask('/api/jira')).json(), phone = (await ask('/api/jira', PHONE)).json();
  assert.deepEqual([here.state, here.here, here.ask, here.work, here.whyNot, here.works.map(w => w.id)], ['ready', true, true, true, '', ['j1']]);
  assert.deepEqual([phone.state, phone.here, phone.ask, phone.work, phone.whyNot], ['ready', false, false, false, 'Asking Claude and starting work from a phone is turned off. Turn it on on the Jira tab of your computer.']);
  assert.deepEqual(p.asked.splice(0), [['view', { here: true }], ['view', { here: false }]]);
  await ask('/api/jira?fresh=1', PHONE);
  assert.deepEqual(p.asked.splice(0).map(a => a[0]), ['refresh', 'view'], 'a phone may ask for a new read');
  app.work.can = () => ({ ok: false, why: 'No terminal window can be opened on this computer.' });
  const cannot = (await ask('/api/jira')).json();
  assert.deepEqual([cannot.ask, cannot.work, cannot.whyNot], [true, false, 'No terminal window can be opened on this computer.']);
  app.work.can = () => ({ ok: true, why: '' });

  // One ticket, and what the page hears when it cannot be read.
  assert.equal((await ask('/api/jira/ticket?key=SHOP-12', PHONE)).json().title, 'The cart loses items');
  assert.deepEqual(await told(ask('/api/jira/ticket?key=SHOP-404')), [404, 'Jira has no ticket SHOP-404.']);
  assert.deepEqual(await told(ask('/api/jira/ticket?key=..%2F..%2Fx')), [409, 'This is not a ticket key.']);
  assert.deepEqual(await told(ask('/api/jira/ticket')), [409, 'This is not a ticket key.']);
  const noise = t.mock.method(console, 'error', () => {});
  assert.deepEqual(await told(ask('/api/jira/ticket?key=SHOP-500')), [500, 'Something went wrong. The window where Claude Watch runs shows the details.'], 'a mistake in the program is not shown as if it were for you');
  assert.equal(noise.mock.callCount(), 1);
  noise.mock.restore();

  // Another search: only from this computer, and only from our own page.
  p.asked.length = 0;
  assert.equal((await post('/api/jira', { filter: 'open' })).json().state, 'ready');
  assert.deepEqual(p.asked.splice(0), [['set', { filter: 'open' }], ['view', { here: true }]]);
  assert.deepEqual(await told(post('/api/jira', { filter: 'own', jql: 'wrong' })), [409, 'Jira does not understand this search.']);
  p.asked.length = 0;
  const body = '{"key":"SHOP-12","text":"What is this about?","prompt":"Do it.","folder":"F","filter":"open","stop":"j1"}';
  for (const url of ['/api/jira', '/api/jira/ask', '/api/jira/work', '/api/jira/ticket', '/api/jira/talk']) {
    for (const [headers, status] of [[PHONE, 405], [{ ...PHONE, 'Tailscale-User-Login': 'other@example.com' }, 405], [{ 'Sec-Fetch-Site': 'cross-site' }, 403], [{ 'Content-Type': 'text/plain' }, 400], [{ Origin: 'https://evil.com' }, 400], [{ Host: 'evil.com' }, 403]]) {
      const off = /ask|work/.test(url) && headers.Host === PHONE.Host ? 403 : status;      // your phone may send these two, and hears that the switch is off
      const want = /ticket|talk/.test(url) && !headers.Host ? 405 : off;         // these two are never changed, by nobody
      assert.equal((await ask(url, { ...JSON_TYPE, ...headers }, 'POST', body)).status, want, `${url} ${JSON.stringify(headers)}`);
    }
  }
  assert.deepEqual(p.asked, [], 'none of these did anything');

  // A question to Claude and a session for a ticket: a phone cannot even look at them.
  const OFF = 'Turn this on first, on the Jira tab of your computer: "A phone may ask Claude and start work".';
  for (const url of ['/api/jira/talk?key=SHOP-12', '/api/jira/work?key=SHOP-12']) assert.deepEqual(await told(ask(url, PHONE)), [403, OFF], url);
  // The switch: only this computer turns it, and data/jira-phone.json remembers it. Then your phone asks and starts too; Claude still runs on this computer.
  assert.deepEqual(await told(ask('/api/jira', { ...JSON_TYPE, ...PHONE }, 'POST', '{"phone":true}')), [405, 'This cannot be done from here.']);
  assert.equal(app.jiraPhone, false);
  const on = (await post('/api/jira', { phone: true })).json();
  assert.deepEqual([on.phone, on.may, app.jiraPhone, p.asked.splice(0).map(a => a[0])], [true, true, true, ['view']], 'the switch is not a search');
  const allowed = (await ask('/api/jira', PHONE)).json();
  assert.deepEqual([allowed.here, allowed.may, allowed.ask, allowed.work, allowed.whyNot], [false, true, true, true, '']);
  assert.deepEqual((await ask('/api/jira/talk?key=SHOP-12', PHONE)).json(), { key: 'SHOP-12', busy: false, turns: [] });
  assert.equal((await ask('/api/jira/work?key=SHOP-12', PHONE)).status, 200);
  p.asked.length = 0;
  assert.equal((await ask('/api/jira/ask', { ...JSON_TYPE, ...PHONE }, 'POST', '{"key":"SHOP-12","forget":true}')).status, 200);
  assert.deepEqual(p.asked.splice(0).map(a => a[0]), ['forget']);
  assert.equal((await ask('/api/jira/ask', { ...JSON_TYPE, ...PHONE, 'Tailscale-User-Login': 'other@example.com' }, 'POST', '{"key":"SHOP-12","forget":true}')).status >= 400, true, 'somebody else is not your phone');
  assert.deepEqual(await told(ask('/api/jira', { ...JSON_TYPE, ...PHONE }, 'POST', '{"filter":"open"}')), [405, 'This cannot be done from here.'], 'the search stays with the computer');
  assert.equal((await post('/api/jira', { phone: false })).json().phone, false);
  assert.deepEqual(await told(ask('/api/jira/talk?key=SHOP-12', PHONE)), [403, OFF]);
  p.asked.length = 0;
  assert.deepEqual((await ask('/api/jira/talk?key=SHOP-12')).json(), { key: 'SHOP-12', busy: false, turns: [] });
  assert.deepEqual((await post('/api/jira/ask', { key: 'SHOP-12', text: 'What is this about?' })).json(), { key: 'SHOP-12', busy: false, turns: [] });
  assert.deepEqual(p.asked.splice(0), [['ticket', 'SHOP-12'], ['ask', 'SHOP-12', 'What is this about?', '<ticket key="SHOP-12">']], 'Claude gets the ticket from Jira, not from the page');
  assert.deepEqual(await told(post('/api/jira/ask', { key: 'SHOP-12', text: 'again' })), [409, 'Claude is still answering.']);
  assert.deepEqual(await told(post('/api/jira/ask', { key: 'SHOP-404', text: 'hello' })), [404, 'Jira has no ticket SHOP-404.']);
  p.asked.length = 0;
  await post('/api/jira/ask', { key: 'SHOP-12', stop: true });
  await post('/api/jira/ask', { key: 'SHOP-12', forget: true });
  assert.deepEqual(p.asked.splice(0), [['stop', 'SHOP-12'], ['forget', 'SHOP-12']]);

  assert.deepEqual((await ask('/api/jira/work?key=SHOP-12')).json(), { folders: [], accounts: [], prompt: 'Work on it.', preview: '<ticket key="SHOP-12">' });
  p.asked.length = 0;
  const started = (await post('/api/jira/work', { key: 'shop-12', title: 'A title from the page', brief: 'a ticket text from the page', prompt: 'Do it.', folder: 'F', dir: '' })).json();
  assert.deepEqual([started.work, started.works.map(w => w.id)], [{ id: 'j2', key: 'SHOP-12' }, ['j1']]);
  assert.deepEqual(p.asked.filter(a => a[0] === 'start'), [['start', { key: 'SHOP-12', title: 'The cart loses items', prompt: 'Do it.', folder: 'F', dir: '', brief: '<ticket key="SHOP-12">' }]], 'key, title and ticket text come from Jira, whatever the page sends');
  assert.deepEqual(await told(post('/api/jira/work', { key: 'SHOP-404', prompt: 'Do it.' })), [404, 'Jira has no ticket SHOP-404.']);
  p.asked.length = 0;
  assert.deepEqual((await post('/api/jira/work', { stop: 'j1' })).json().works.map(w => w.id), ['j1']);
  assert.deepEqual(p.asked, [['stop work', 'j1']]);
  assert.equal((await ask('/api/jira/nothing')).status, 404);

  // A phone that came through the port forward is a phone too.
  const far = http.createServer(createHandler(app, { kind: () => 'remote' }));
  await new Promise(r => far.listen(0, HOST, r));
  t.after(() => { far.closeAllConnections(); far.close(); });
  const out = (url, method = 'GET', send = '') => new Promise((resolve, reject) => {
    http.request({ host: HOST, port: far.address().port, path: url, method, headers: { Host: '203.0.113.5:4319', ...JSON_TYPE } }, res => { let s = ''; res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve([res.statusCode, s])); }).on('error', reject).end(send);
  });
  p.asked.length = 0;
  assert.deepEqual([JSON.parse((await out('/api/jira'))[1]).here, (await out('/api/jira/ticket?key=SHOP-12'))[0]], [false, 200]);
  assert.deepEqual([await out('/api/jira/talk?key=SHOP-12'), await out('/api/jira/work?key=SHOP-12')], [[403, OFF], [403, OFF]]);
  for (const [url, status] of [['/api/jira', 405], ['/api/jira/ask', 403], ['/api/jira/work', 403]]) assert.equal((await out(url, 'POST', body))[0], status, url);
  assert.deepEqual(p.asked.map(a => a[0]), ['view', 'ticket'], 'it looked, and nothing else');
});

test('Jira: nothing of it before you chose a repo', async t => {
  const { ask, app } = await serve(t, {}, { root: '' }), p = jiraParts();
  Object.assign(app, { jira: p.jira, talks: p.talks, work: p.work });
  for (const url of ['/api/jira', '/api/jira/ticket?key=SHOP-12', '/api/jira/talk?key=SHOP-12', '/api/jira/work?key=SHOP-12']) assert.deepEqual([(await ask(url)).status, (await ask(url)).body], [409, 'Choose a repo first.'], url);
  assert.equal((await ask('/api/jira', JSON_TYPE, 'POST', '{"again":true}')).status, 409);
  assert.deepEqual([p.asked, app.places()], [[], []]);
});

test('Jira: a session that Claude Watch started for a ticket says so, with the pull request that Claude opened, and its own hidden Claude is no session', async t => {
  const x = twoRepos(), link = (id, n, prUrl) => ({ type: 'pr-link', sessionId: id, prNumber: n, prUrl, prRepository: 'example/shop', timestamp: new Date().toISOString() });
  x.logs['shop2.jsonl'].push(link('shop2', 11, 'https://github.com/example/shop/pull/11'), link('shop2', 12, 'https://github.com/example/shop/pull/12'));
  x.logs['shop1.jsonl'].push(link('shop1', 1, 'javascript:alert(1)'));
  const { ask, app } = await serve(t, x.logs, { root: x.shop, open: x.open });
  app.work = jiraParts().work;
  const state = await until(async () => { const s = (await ask('/api/state')).json(); return s.sessions.length === 2 && s; }, 'the sessions');
  const by = Object.fromEntries(state.sessions.map(s => [s.id, s]));
  assert.deepEqual([by.shop2.open, by.shop2.ticket, by.shop2.pr], [true, 'SHOP-12', { url: 'https://github.com/example/shop/pull/12', n: 12 }], 'the last pull request counts');
  assert.deepEqual([by.shop1.open, 'ticket' in by.shop1, by.shop1.pr], [false, false, null], 'an address that is not https is no link');
  assert.equal((await ask('/api/session?id=shop2', PHONE)).json().ticket, 'SHOP-12');
  // What Claude Watch starts hidden, to read Jira or to answer a question, has a status file like a session. It is not one.
  app.hide(pid => pid === process.pid);
  assert.deepEqual((await ask('/api/state')).json().sessions.filter(s => s.open), []);
  app.hide(() => false);
  assert.deepEqual((await ask('/api/state')).json().sessions.filter(s => s.open).map(s => s.id), ['shop2']);
});

test('Jira: a session for a ticket can start in the folder you follow, and in the repos directly in it', async t => {
  const x = twoRepos(), { choose, app } = await serve(t, x.logs, { root: x.shop, open: x.open });
  assert.deepEqual(app.places(), [{ root: x.shop, name: 'shop' }], 'one repo: only there, not in its worktrees');
  await until(async () => (await choose({ folder: x.dir }))[0] === 200, 'the folder with the repos');
  assert.deepEqual(app.places().map(p => [p.name, p.root]).sort(), [['blog', x.blog], ['code', x.dir], ['shop', x.shop]]);
  assert.equal(app.places()[0].root, x.dir, 'the folder itself comes first');
});


test('the Kafa Brain data: only this computer, only from our page, and a failure in plain words', async t => {
  const did = [];
  const kafa = {
    section: async (name, o) => { did.push([name, o]); if (name === 'down') throw new Error('not reachable'); if (name === 'nope') throw Object.assign(new Error('There is no such section.'), { status: 400 }); return { rows: [], total: 0 }; },
    item: async (kind, id) => ({ kind, id }), lines: async (call, after) => ({ call, after }),
  };
  const server = http.createServer(createHandler({ kafa }, { owner: done => done('me@example.com') }));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const go = (url, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: HOST, port: server.address().port, path: url, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, body: s }));
    }).on('error', reject);
  });
  assert.equal((await go('/api/kafa/section?name=team', PHONE)).status, 403);
  assert.equal((await go('/api/kafa/section?name=team', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal(did.length, 0, 'nothing refused reached the Kafa brain');
  assert.deepEqual(JSON.parse((await go('/api/kafa/section?name=tickets&only=blocked&fresh=1')).body), { rows: [], total: 0 });
  assert.deepEqual(did, [['tickets', { fresh: true, only: 'blocked' }]]);
  assert.deepEqual(JSON.parse((await go('/api/kafa/item?kind=call&id=3')).body), { kind: 'call', id: '3' });
  assert.deepEqual(JSON.parse((await go('/api/kafa/lines?call=3&after=200')).body), { call: '3', after: '200' });
  const down = await go('/api/kafa/section?name=down');
  assert.deepEqual([down.status, JSON.parse(down.body)], [502, { error: 'not reachable' }]);
  assert.equal((await go('/api/kafa/section?name=nope')).status, 400);
  assert.equal((await go('/api/kafa/other')).status, 404);
});
