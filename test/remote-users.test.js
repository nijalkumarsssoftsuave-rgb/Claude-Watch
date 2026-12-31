'use strict';
// remote-users.js against the real phone door of Claude Watch (remote.js); only the hop through ngrok is pretended.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHandler, HOST, PORT } = require('../server.js');
const { Remote } = require('../remote.js');
const { RemoteUsers, ngrokOrigin } = require('../remote-users.js');
const { tempDir } = require('./helpers.js');

const LINK = 'https://colleague-test.ngrok-free.app';
const listen = server => new Promise(r => server.listen(0, HOST, () => r(server.address().port)));

/** A colleague's computer: the real phone door in front of a pretend dashboard. Gives back the fetch that reaches it. */
async function colleague(t) {
  const asked = [];
  const app = {
    repo: { key: 'r1', name: 'shop' },
    replies: { phone: true },                       // this colleague lets their own phone reply
    state: () => ({ sessions: [{ id: 's1', title: 'Fix login', ask: { key: 'k' }, hint: 'setup', ticket: 'SHOP-1' }] }),
    session: id => (id === 's1' ? { id, ask: { key: 'k' }, request: { text: 'hi' } } : null),
    report: async range => ({ range }),
    csv: async () => 'Repo,Cost\r\n',
  };
  const handler = createHandler(app, { kind: () => 'remote' });
  const remote = new Remote({ dataDir: tempDir(), log: () => {}, port: 0, serve: h => http.createServer(h),
    handler: (req, res) => { asked.push(req.url); return handler(req, res); } });
  await remote.set(true);
  t.after(() => remote.close());
  const fetchFn = (url, init) => (url.startsWith(LINK) ? fetch(`http://${HOST}:${remote.port}${url.slice(LINK.length)}`, init) : Promise.reject(new Error('no tunnel')));
  return { app, remote, fetchFn, asked, code: () => remote.newCode().code };
}

test('only ngrok https links are taken', () => {
  assert.equal(ngrokOrigin(' colleague-test.ngrok-free.app/some/page '), LINK);
  for (const bad of ['http://a.ngrok-free.app', 'https://a.ngrok-free.app:8443', 'https://evil.example', 'https://ngrok-free.app.evil.example', 'https://u:p@a.ngrok.io', '127.0.0.1', '', 5]) assert.equal(ngrokOrigin(bad), null, String(bad));
});

test('adding a user trades the code for a sign-in that is kept sealed; edit and remove work', async t => {
  const c = await colleague(t), dataDir = tempDir(), users = new RemoteUsers({ dataDir, fetchFn: c.fetchFn });
  const code = c.code();
  await assert.rejects(users.put({ name: 'A', link: LINK, code: code === '000000' ? '111111' : '000000' }), e => e.problem === 'wrong-code');
  await assert.rejects(users.put({ name: '', link: LINK, code }), /Enter a name/);
  await assert.rejects(users.put({ name: 'A', link: 'https://evil.example', code }), /not a valid ngrok link/);
  const { user } = await users.put({ name: ' Asha ', link: LINK, code });
  assert.deepEqual(user, { id: user.id, name: 'Asha', link: LINK });
  await assert.rejects(users.put({ name: 'B', link: LINK, code: c.code() }), /already saved for Asha/);

  const saved = fs.readFileSync(path.join(dataDir, 'remote-users.json'), 'utf8');
  const again = new RemoteUsers({ dataDir, fetchFn: c.fetchFn }), token = again.open(again.people[0].token);
  assert.ok(token.length > 30 && !saved.includes(token), 'the sign-in is not readable in the file');
  assert.deepEqual(await again.list(), { users: [user] });
  assert.equal((await again.list({ check: true })).users[0].status, 'online');
  assert.equal((await again.put({ id: user.id, name: 'Asha K', link: LINK })).user.name, 'Asha K');

  c.remote.forget();                                 // the colleague signs all phones out
  assert.equal((await again.list({ check: true })).users[0].status, 'sign-in');
  assert.deepEqual(again.remove(user.id), { ok: true });
  assert.deepEqual(await again.list(), { users: [] });
});

test('relay only reads, takes the reply box away, and reuses an answer for a while', async t => {
  const c = await colleague(t), users = new RemoteUsers({ dataDir: tempDir(), fetchFn: c.fetchFn });
  const { user } = await users.put({ name: 'Asha', link: LINK, code: c.code() });
  c.asked.length = 0;
  const first = await users.relay(user.id, 'state');
  assert.deepEqual(JSON.parse(first.body).sessions, [{ id: 's1', title: 'Fix login' }]);
  assert.equal((await users.relay(user.id, 'state', '', first.tag)).status, 204);
  assert.equal(c.asked.length, 1, 'the second look did not go to their computer');
  assert.equal(JSON.parse((await users.relay(user.id, 'session', '?id=s1')).body).ask, undefined);
  assert.equal((await users.relay(user.id, 'session', '?id=gone')).status, 404);
  assert.match((await users.relay(user.id, 'report.csv', '?range=today')).body, /^Repo,Cost/);
  c.app.repo = null;
  await assert.rejects(users.relay(user.id, 'report'), e => e.status === 409 && /No repo is chosen/.test(e.message));
  for (const name of ['reply', 'remote', 'videos', 'chat', 'jira', 'connectors', 'skills', 'push', 'repos', 'users', 'pair', '../login.html']) await assert.rejects(users.relay(user.id, name), e => e.status === 403);
});

test('the server: only this computer, /u/<id>/ is the page of that user, and nothing can be changed there', async t => {
  const c = await colleague(t), users = new RemoteUsers({ dataDir: tempDir(), fetchFn: c.fetchFn });
  const serve = async kind => { const s = http.createServer(createHandler({ users }, { kind: () => kind })); const port = await listen(s); t.after(() => { s.closeAllConnections(); s.close(); }); return port; };
  const local = await serve('local'), phone = await serve('remote');
  const go = (port, url, method = 'GET', body = '', headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, res => {
      let s = '';
      res.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: s }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const add = JSON.stringify({ name: 'Asha', link: LINK, code: c.code() });
  assert.equal((await go(phone, '/api/users')).status, 403);
  assert.equal((await go(phone, '/api/users', 'POST', add)).status, 405);
  assert.equal((await go(local, '/api/users', 'POST', add, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const id = JSON.parse((await go(local, '/api/users', 'POST', add)).body).user.id;
  assert.equal((await go(phone, `/u/${id}/api/state`)).status, 403);
  assert.equal((await go(local, `/u/${id}`)).headers.location, `/u/${id}/`);
  assert.match((await go(local, `/u/${id}/`)).body, /<title>Claude Watch<\/title>/);
  assert.equal((await go(local, `/u/${id}/app.js`)).status, 200);
  assert.equal((await go(local, '/u/nobody/')).headers.location, '/');
  assert.match((await go(local, `/u/${id}/api/state`)).body, /Fix login/);
  assert.equal((await go(local, `/u/${id}/api/state`, 'GET', '', { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await go(local, `/u/${id}/api/reply`, 'POST', '{}')).status, 405);
  assert.equal((await go(local, `/u/${id}/api/videos`)).status, 403);
  assert.equal((await go(local, '/api/users', 'POST', JSON.stringify({ remove: id }))).status, 200);
  assert.equal((await go(local, `/u/${id}/api/state`)).status, 404);
});
