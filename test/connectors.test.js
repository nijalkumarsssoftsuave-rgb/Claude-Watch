'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { Connectors, Watcher, Log, headOf, readSettings } = require('../connectors.js');
const { createApp, createHandler, HOST, PORT } = require('../server.js');
const { tempDir, write, place, claude, lines, follow, snapshot } = require('./helpers.js');

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const SECRET = 'do-not-show-this';
const server = { command: `run-${SECRET}`, args: ['--token', SECRET], env: { KEY: SECRET }, url: `https://example.com/${SECRET}`, headers: { Authorization: SECRET } };
const servers = (...names) => Object.fromEntries(names.map(n => [n, server]));

/** The names of two tools of each connector, the way Claude writes them. */
const tools = names => names.flatMap(n => { const id = n.replace(/[^a-zA-Z0-9_-]/g, '_'); return ['read', 'write_all'].map(t => `mcp__${n.startsWith('claude.ai ') ? id.replace(/_+/g, '_').replace(/_$/, '') : id}__${t}`); });
/** What Claude notes in a log about its connectors. `failed` are [name, code]. With `lists: false` it is the note after a summary. */
const note = (ts, { on = [], gone = [], auth = [], failed = [], pending = [], lists = true } = {}, more) => ({
  type: 'attachment', uuid: `n${ts}`, timestamp: new Date(ts).toISOString(), entrypoint: 'cli', cwd: place('work/shop'), version: '2.1.358', isSidechain: false,
  attachment: {
    type: 'deferred_tools_delta', addedNames: ['CronCreate', ...tools(on)], addedLines: tools(on), removedNames: tools(gone),
    ...(lists && { needsAuthMcpServers: auth, pendingMcpServers: pending, failedMcpServers: failed.map(([name, errorCode]) => ({ name, errorCode, error: SECRET })) }),
  }, ...more,
});
/** Claude replied at that time, so the session was still going on. */
const reply = (ts, more) => claude(ts, `m${ts}`, { text: 'Done.', ...more });
const SCRIPT = { entrypoint: 'sdk-cli' };

/** A pretend Claude folder. Its name decides where .claude.json is. */
function make({ dir = path.join(tempDir(), '.claude-one'), config = {}, settings, asked, plugins, logs = {} } = {}) {
  const j = (f, v) => v && write(path.join(dir, f), JSON.stringify(v));
  fs.mkdirSync(path.join(dir, 'projects'), { recursive: true });
  j('.claude.json', config); j('settings.json', settings); j('mcp-needs-auth-cache.json', asked && Object.fromEntries(Object.entries(asked).map(([n, timestamp]) => [n, { timestamp, id: SECRET }])));
  j(path.join('plugins', 'installed_plugins.json'), plugins && { version: 2, plugins });
  for (const [id, list] of Object.entries(logs)) write(path.join(dir, 'projects', 'p', `${id}.jsonl`), lines(list));
  return dir;
}
const watcher = () => new Watcher(path.join(tempDir(), 'connectors.json'));
/** The answer in short: ['Name'] and ['Name: why code']. */
const short = a => [a.connected.map(r => r.name), a.other.map(r => `${r.name}: ${r.why}${r.code ? ` ${r.code}` : ''}`)];
const look = (...dirs) => short(watcher().look(dirs));

test('the settings: only names, never a command, an address or a password', () => {
  const code = tempDir(), shop = path.join(code, 'shop'), sub = path.join(shop, 'web'), cache = tempDir();
  write(path.join(code, '.mcp.json'), JSON.stringify({ mcpServers: servers('for-all-repos') }));
  write(path.join(shop, '.mcp.json'), JSON.stringify({ mcpServers: servers('shop-tools', 'shared') }));
  write(path.join(sub, '.mcp.json'), '{ "mcpServers": { "half');
  // Plugins say it in .mcp.json, with or without "mcpServers", or in plugin.json, which can point to another file of the plugin.
  write(path.join(cache, 'a', '.mcp.json'), JSON.stringify({ mcpServers: servers('chat') }));
  write(path.join(cache, 'b', '.mcp.json'), JSON.stringify(servers('api', 'docs')));
  write(path.join(cache, 'b', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'bee', description: SECRET }));
  write(path.join(cache, 'c', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'sea', mcpServers: ['./more.json', '../outside.json'] }));
  write(path.join(cache, 'c', 'more.json'), JSON.stringify({ mcpServers: servers('ship') }));
  write(path.join(cache, 'outside.json'), JSON.stringify({ mcpServers: servers('not-of-this-plugin') }));
  write(path.join(cache, 'd', '.mcp.json'), JSON.stringify(servers('local')));
  write(path.join(shop, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'd@m': true } }));
  const at = n => ({ scope: 'user', installPath: path.join(cache, n) });
  const dir = make({
    config: {
      mcpServers: servers('my-notes'), claudeAiMcpEverConnected: ['claude.ai Files', 7], oauthAccount: { emailAddress: SECRET },
      projects: { [sub]: { mcpServers: servers('only-here', 'shared'), disabledMcpServers: ['claude.ai Files'], disabledMcpjsonServers: ['shop-tools'], history: [SECRET] }, '//server/share': {} },
    },
    settings: { enabledPlugins: { 'a@m': true, 'b@m': false }, env: { KEY: SECRET } }, asked: { 'claude.ai Mail': 5 },
    plugins: { 'a@m': [at('a')], 'b@m': [at('b')], 'c@m': [at('c')], 'd@m': [{ ...at('d'), scope: 'local', projectPath: shop }], 'gone@m': [at('gone')], odd: [null, {}] },
  });
  const before = snapshot(dir), s = readSettings(dir), key = require('../core.js').pathKey(sub);
  assert.deepEqual([...s.names].map(([n, x]) => [n, [...x.from].join(), x.on]), [
    ['my-notes', 'user', true], ['only-here', 'user', true], ['shared', 'user,repo', true], ['shop-tools', 'repo', true], ['for-all-repos', 'repo', true],
    ['plugin:a:chat', 'plugin', true], ['plugin:bee:api', 'plugin', false], ['plugin:bee:docs', 'plugin', false], ['plugin:sea:ship', 'plugin', null], ['plugin:d:local', 'plugin', true],
  ]);
  assert.deepEqual([[...s.off], s.ever, [...s.asked], s.noClaudeAi, s.broken], [[['claude.ai Files', [key]], ['shop-tools', [key]]], ['claude.ai Files'], [['claude.ai Mail', 5]], false, []]);
  assert.ok(!JSON.stringify([...s.names.keys(), ...s.off, ...s.asked, s.ever]).includes(SECRET));
  assert.deepEqual(snapshot(dir), before);
  assert.equal(readSettings(make({ settings: { disableClaudeAiConnectors: true } })).noClaudeAi, true);
  assert.equal(readSettings(make({ settings: { env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' } } })).noClaudeAi, true);
});

test('the main folder has its .claude.json next to it, and the newer file counts', () => {
  const home = tempDir(), dir = make({ dir: path.join(home, '.claude'), config: { mcpServers: servers('inside') } });
  fs.utimesSync(path.join(dir, '.claude.json'), 1, 1);
  write(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: servers('beside') }));
  assert.deepEqual([...readSettings(dir).names.keys()], ['beside']);
});

test('a log: tools come and go, the lists are always complete, and after a summary everything is named again', () => {
  const t = Date.now() - HOUR, dir = tempDir(), file = path.join(dir, 'a.jsonl');
  const log = new Log(write(file, ''), headOf(file)), says = () => { log.update(fs.statSync(file).size); return [[...log.said.on].sort().join(' '), [...log.said.lists].map(x => x.join('=')).join(' ')]; };
  const add = (...list) => fs.appendFileSync(file, lines(list));
  assert.deepEqual(says(), ['', '']);
  add(note(t, { pending: ['claude.ai My Files', 'db'], auth: ['claude.ai Mail'], failed: [['old', 'CONNECT_TIMEOUT']] }), reply(t + MIN));
  assert.deepEqual(says(), ['', 'claude.ai Mail=auth old=failed:CONNECT_TIMEOUT claude.ai My Files=pending db=pending']);
  assert.deepEqual([log.said.seen, log.said.noted, log.said.began, log.said.script], [t + MIN, t, t, false]);
  add(note(t + 2 * MIN, { on: ['claude.ai My Files', 'db'], auth: ['claude.ai Mail'], failed: [['old', 502], ['odd', `code ${SECRET}`], ['plain']] }));
  assert.deepEqual(says(), ['claude_ai_My_Files db', 'claude.ai Mail=auth old=failed:502 odd=failed plain=failed'], 'a code that looks like a message is left out');
  // One tool less is not the end of a connector. Without any tool it is.
  const some = note(t + 3 * MIN, { gone: ['db'], lists: false });
  some.attachment.removedNames = ['mcp__db__read']; some.attachment.addedNames = [];
  add(some);
  assert.equal(says()[0], 'claude_ai_My_Files db');
  add(note(t + 4 * MIN, { gone: ['db'], pending: ['db'] }));
  assert.deepEqual(says(), ['claude_ai_My_Files', 'db=pending']);
  // After a summary: first all tools without the lists, then the lists.
  add(note(t + 5 * MIN, { on: ['db', 'new'], lists: false }), note(t + 5 * MIN + 1000, { auth: ['claude.ai Mail'] }));
  assert.deepEqual(says(), ['db new', 'claude.ai Mail=auth']);
  // Damaged lines, half a line, and what a helper of Claude notes for itself.
  fs.appendFileSync(file, `{"attachment":{"type":"deferred_tools_delta","addedNames":["mcp__broken__x"\n`);
  add(note(t + 6 * MIN, { on: ['side'] }, { isSidechain: true }), { attachment: { type: 'deferred_tools_delta', addedNames: [null, 7, {}, 'mcp__'], failedMcpServers: [null, 7, {}, { name: 7 }], pendingMcpServers: 'no', needsAuthMcpServers: [['x']] } }, { text: '"deferred_tools_delta"' });
  assert.deepEqual(says(), ['db new', '']);
  const rest = JSON.stringify(note(t + 7 * MIN, { on: ['late'] }));
  fs.appendFileSync(file, rest.slice(0, 200)); assert.equal(says()[0], 'db new');
  fs.appendFileSync(file, `${rest.slice(200)}\n`); assert.equal(says()[0], 'db late new');
  write(file, lines([note(t, { on: ['other'] })]));                                 // a new file with the same name
  assert.deepEqual(says(), ['other', '']);
});

test('of a very big log only the end is read, if a summary is in there', () => {
  const t = Date.now() - HOUR, dir = tempDir(), all = (more = []) => lines([note(t, { on: ['first'], auth: ['mail'] }), ...Array.from({ length: 50 }, (_, i) => reply(t + i * 1000)), ...more, reply(t + 2 * MIN)]);
  const read = text => { const file = write(path.join(dir, 'b.jsonl'), text), log = new Log(file, headOf(file)); let bytes = 0; const real = log.read; log.read = (from, size) => { bytes += size - from; real.call(log, from, size); }; log.update(text.length, 4000); return [[...log.said.on].join(), [...log.said.lists.keys()].join(), log.said.began === t, log.said.seen === t + 2 * MIN, bytes < text.length]; };
  assert.deepEqual(read(all([note(t + MIN, { on: ['second'], lists: false }), note(t + MIN + 1, { auth: ['files'] })])), ['second', 'files', true, true, true]);
  assert.deepEqual(read(all([note(t + MIN, { on: ['second'], auth: ['files'] })])), ['first,second', 'files', true, true, false], 'without a summary the whole log is needed');
});

test('two lists for the whole computer: connected, and installed but not connected with the reason', () => {
  const t = Date.now() - 5 * MIN, cache = tempDir();
  write(path.join(cache, 'off', '.mcp.json'), JSON.stringify(servers('x')));
  const dir = make({
    config: { mcpServers: servers('my-db', 'broken-db', 'never', 'slow'), claudeAiMcpEverConnected: ['claude.ai Files & More'] },
    settings: { enabledPlugins: { 'off@m': false } }, plugins: { 'off@m': [{ scope: 'user', installPath: path.join(cache, 'off') }] },
    logs: { a: [note(t - 9 * MIN, { on: ['my-db', 'claude.ai Files & More', 'ide', 'plugin:helper:one'], auth: ['claude.ai Mail'], failed: [['broken-db', 'CONNECTION_CLOSED'], ['claude.ai Store', 502]], pending: ['slow'] }), reply(t)] },
  });
  const a = watcher().look([dir]);
  assert.deepEqual(a, {
    state: 'ok', at: t,
    connected: [{ name: 'Files & More', from: ['claude.ai'] }, { name: 'helper', from: ['plugin'] }, { name: 'my-db', from: ['user'] }],
    other: [{ name: 'broken-db', from: ['user'], why: 'failed', code: 'CONNECTION_CLOSED' }, { name: 'Store', from: ['claude.ai'], why: 'failed', code: '502' }, { name: 'Mail', from: ['claude.ai'], why: 'auth' },
      { name: 'slow', from: ['user'], why: 'pending' }, { name: 'off', from: ['plugin'], why: 'off' }, { name: 'never', from: ['user'], why: 'unused' }],
    builtIn: ['ide'],
  });
  assert.ok(!JSON.stringify(a).includes(path.basename(dir)), 'nothing about the Claude folder');
});

test('the same connector from several places is one row, connected if one of them is', () => {
  const t = Date.now() - 5 * MIN, cache = tempDir(), one = path.join(cache, 'team-chat'), two = path.join(cache, 'box');
  write(path.join(one, '.mcp.json'), JSON.stringify(servers('chat')));
  write(path.join(two, '.mcp.json'), JSON.stringify(servers('in', 'out')));
  const plugins = { 'team-chat@m': [{ scope: 'user', installPath: one }], 'box@m': [{ scope: 'user', installPath: two }] }, settings = { enabledPlugins: { 'team-chat@m': true, 'box@m': true } };
  const work = make({ config: { mcpServers: servers('my_notes', 'metrics') }, logs: { a: [note(t, { on: ['my_notes', 'claude.ai Team Chat'], failed: [['metrics', 502]], auth: ['claude.ai Weather', 'claude.ai Plans'] })] } });
  const home = make({ config: { mcpServers: servers('My-Notes', 'Metrics') }, settings, plugins, logs: { b: [note(t - HOUR, { on: ['Metrics', 'claude.ai Weather', 'plugin:box:in'], failed: [['My-Notes', 'CONNECT_TIMEOUT'], ['plugin:box:out', 502]], auth: ['plugin:team-chat:chat', 'claude.ai PLANS'] })] } });
  const a = watcher().look([work, home]);
  assert.deepEqual(a.connected, [{ name: 'box: in', from: ['plugin'] }, { name: 'Metrics', from: ['user'] }, { name: 'my_notes', from: ['user'] }, { name: 'Team Chat', from: ['claude.ai'] }, { name: 'Weather', from: ['claude.ai'] }]);
  assert.deepEqual(a.other, [{ name: 'box: out', from: ['plugin'], why: 'failed', code: '502' }, { name: 'Plans', from: ['claude.ai'], why: 'auth' }]);
  // One folder only knows the tools, whose names have "_" for "&". Another one knows the full name.
  const known = make({ logs: { a: [note(t, { auth: ['claude.ai Price & List', 'plugin:big_box:my_docs'] })] } }), tools = make({ logs: { b: [note(t, { on: ['claude.ai Price & List', 'plugin:big_box:my_docs', 'claude.ai Price List 2'] })] } });
  for (const dirs of [[known, tools], [tools, known]]) assert.deepEqual(look(...dirs), [['big_box', 'Price & List', 'Price List 2'], []]);
  assert.deepEqual(look(make({ logs: { a: [note(t, { auth: ['claude.ai A&B', 'claude.ai A+B'] })] } })), [[], ['A&B: auth', 'A+B: auth']], 'two full names stay two');
  // Not connected anywhere: all the places it is installed from. Connected in two: both of these places.
  const chat = l => watcher().look([make({ config: { mcpServers: servers('team-chat') }, settings: { enabledPlugins: { 'team-chat@m': true } }, plugins: { 'team-chat@m': plugins['team-chat@m'] }, logs: { c: [note(t, l)] } })]);
  assert.deepEqual(chat({ failed: [['team-chat', 'CONNECT_TIMEOUT']], auth: ['claude.ai Team Chat', 'plugin:team-chat:chat'] }).other, [{ name: 'Team Chat', from: ['claude.ai', 'plugin', 'user'], why: 'auth' }]);
  assert.deepEqual(chat({ on: ['team-chat', 'plugin:team-chat:chat'], auth: ['claude.ai Team Chat'] }).connected, [{ name: 'team-chat', from: ['plugin', 'user'] }]);
  // The reason is the newest one. Of reasons from the same hour always the same one is shown, whoever spoke last.
  const why = (a, b, apart) => look(...[[a, t - apart], [b, t]].map(([x, at]) => make({ config: { mcpServers: servers('db') }, logs: { a: [note(at, x)] } })))[1];
  const signIn = { auth: ['db'] }, closed = { failed: [['db', 'CONNECTION_CLOSED']] }, late = { failed: [['db', 'CONNECT_TIMEOUT']] };
  assert.deepEqual([why(signIn, late, 2 * HOUR), why(late, signIn, 2 * HOUR), why(signIn, late, MIN), why(late, signIn, MIN)].flat(), ['db: failed CONNECT_TIMEOUT', 'db: auth', 'db: auth', 'db: auth']);
  assert.deepEqual(why(closed, late, MIN), why(late, closed, MIN));
});

test('many sessions at the same time: one connection is enough, and an hour later the newest word counts', () => {
  const t = Date.now() - 5 * MIN, config = { mcpServers: servers('db') }, ok = { on: ['db'] }, bad = { failed: [['db', 'CONNECT_TIMEOUT']] };
  const day = (first, second, apart) => look(make({ config, logs: { a: [note(t - apart, first)], b: [note(t, second)] } }));
  assert.deepEqual(day(ok, bad, 20 * MIN), [['db'], []]);
  assert.deepEqual(day(ok, bad, 2 * HOUR), [[], ['db: failed CONNECT_TIMEOUT']]);
  assert.deepEqual(day(bad, ok, 2 * HOUR), [['db'], []]);
  // A session that goes on proves that its connection still holds.
  assert.deepEqual(look(make({ config, logs: { a: [note(t - 9 * HOUR, ok), reply(t - 10 * MIN)], b: [note(t, bad)] } })), [['db'], []]);
  // "Still starting" says nothing about a session that just began. After minutes it does.
  assert.deepEqual(day(ok, { pending: ['db'] }, 2 * HOUR), [['db'], []]);
  assert.deepEqual(look(make({ config, logs: { a: [note(t - 9 * HOUR, ok)], b: [note(t - 20 * MIN, { pending: ['db'] }), reply(t)] } })), [[], ['db: pending']]);
  // Turned off in the project of the newest session, but not in the other one.
  const off = { ...config, projects: { [place('work/shop')]: { disabledMcpServers: ['db'] } } }, blog = { cwd: place('work/blog') };
  assert.deepEqual(look(make({ config: off, logs: { a: [note(t - 3 * HOUR, ok)] } })), [[], ['db: off']]);
  assert.deepEqual(look(make({ config: off, logs: { a: [note(t - 3 * HOUR, ok, blog)], b: [note(t, {})] } })), [['db'], []]);
});

test('a connector fails, connects, and is removed while the dashboard runs', () => {
  const t = Date.now() - 50 * MIN, dir = make({ config: { mcpServers: servers('db', 'other') }, logs: { a: [note(t, { failed: [['db', 'CONNECT_TIMEOUT']], auth: ['claude.ai Mail', 'claude.ai Files'] })] } });
  const w = watcher(), file = path.join(dir, 'projects', 'p', 'a.jsonl'), at = () => short(w.look([dir], [file])), config = v => write(path.join(dir, '.claude.json'), v), log = (id, ...list) => write(path.join(dir, 'projects', 'p', `${id}.jsonl`), lines(list));
  assert.deepEqual(at(), [[], ['db: failed CONNECT_TIMEOUT', 'Files: auth', 'Mail: auth', 'other: unused']]);
  fs.appendFileSync(file, lines([note(t + 10 * MIN, { on: ['db', 'claude.ai Mail'], auth: ['claude.ai Files'] })]));
  assert.deepEqual(at(), [['db', 'Mail'], ['Files: auth', 'other: unused']]);
  // While Claude writes its settings nobody can read them. That does not remove anything.
  config('{ "mcpServers": { "db"'); assert.deepEqual(at(), [['db', 'Mail'], ['Files: auth', 'other: unused']]);
  // Removed from the settings: gone at once, although the session still has it.
  config(JSON.stringify({ mcpServers: servers('other') })); assert.deepEqual(at(), [['Mail'], ['Files: auth', 'other: unused']]);
  assert.deepEqual(w.look([dir], [file]).builtIn, [], 'and it is not taken for a part of Claude');
  // Added at claude.ai: the session that started last knows it, even when the older one writes later.
  log('b', note(t + 20 * MIN, { on: ['claude.ai Mail'], auth: ['claude.ai Files', 'claude.ai Plans'] }));
  fs.appendFileSync(file, lines([note(t + 21 * MIN, { auth: ['claude.ai Files'] })]));
  assert.deepEqual(at(), [['Mail'], ['Files: auth', 'Plans: auth', 'other: unused']]);
  // Removed at claude.ai: gone as soon as a newer session starts without it.
  log('c', note(t + 30 * MIN, { on: ['claude.ai Mail'], auth: ['claude.ai Plans'] }));
  assert.deepEqual(at(), [['Mail'], ['Plans: auth', 'other: unused']]);
});

test('a plugin that was removed is gone at once, one that only Claude knows stays for a day', () => {
  const t = Date.now() - 5 * MIN, cache = tempDir(), dir = make({ logs: { a: [note(t, { on: ['plugin:mine:x', 'plugin:from-claude:y'] })] } }), list = v => write(path.join(dir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: v }));
  write(path.join(cache, '.mcp.json'), JSON.stringify(servers('x')));
  list({ 'mine@m': [{ scope: 'user', installPath: cache }] });
  const file = path.join(tempDir(), 'connectors.json');
  assert.deepEqual(short(new Watcher(file).look([dir])), [['from-claude', 'mine'], []]);
  list({});
  assert.deepEqual(short(new Watcher(file).look([dir])), [['from-claude'], []], 'also after a restart');
  write(path.join(dir, 'projects', 'p', 'b.jsonl'), lines([note(t, {})]));
  write(path.join(dir, 'projects', 'p', 'a.jsonl'), lines([note(t - 2 * DAY, { on: ['plugin:from-claude:y'] })]));
  assert.deepEqual(look(dir), [[], []]);
});

test('what a script had can change a state, but never add a connector', () => {
  const t = Date.now() - 5 * MIN, config = { mcpServers: servers('db', 'notes') }, script = (at, x) => note(at, x, SCRIPT);
  const only = make({ config, logs: { a: [script(t, { on: ['db', 'of-the-script', 'claude.ai Files', 'plugin:p:q'], auth: ['claude.ai Mail'], failed: [['notes', 502]] })] } });
  const a = watcher().look([only]);
  assert.deepEqual([short(a), a.builtIn, a.at], [[['db'], ['notes: failed 502']], [], t], 'only sessions of scripts');
  const both = make({ config, logs: { a: [note(t - 3 * HOUR, { on: ['notes'], failed: [['db', 502]] })], b: [script(t, { on: ['db', 'of-the-script'] })] } }), b = watcher().look([both]);
  assert.deepEqual([short(b), b.at], [[['db', 'notes'], []], t - 3 * HOUR], 'the age is that of your own session');
});

test('no connectors, an older Claude, connectors that nobody used, and nothing for a long time', () => {
  const t = Date.now() - 5 * MIN, config = { mcpServers: servers('db'), claudeAiMcpEverConnected: ['claude.ai Files'] };
  const say = (...dirs) => { const a = watcher().look(dirs); return [a.state, ...short(a)]; };
  assert.deepEqual([say(), say(make()), say(make({ logs: { a: [reply(t)] } })), say(path.join(tempDir(), 'nothing'))], Array(4).fill(['none', [], []]));
  assert.deepEqual(say(make({ logs: { a: [note(t, {})] } })), ['none', [], []]);
  // Without a word of Claude it is not known whether something is connected. The sign-in note is a word.
  assert.deepEqual(say(make({ config, logs: { a: [reply(t)] } })), ['unknown', [], ['db: unknown', 'Files: unknown']]);
  assert.deepEqual(say(make({ config, asked: { 'claude.ai Mail': t } })), ['unknown', [], ['Mail: auth', 'db: unknown', 'Files: unknown']]);
  // Older versions name the tools, but have no lists.
  assert.deepEqual(say(make({ config, logs: { a: [note(t - MIN, { on: ['db'], lists: false }), note(t, { on: ['late'], lists: false })] } })), ['ok', ['db'], ['Files: unknown']]);
  // Signed out of claude.ai, or these connectors are turned off.
  assert.deepEqual(say(make({ config, logs: { a: [note(t, { on: ['db'] })] } })), ['ok', ['db'], []]);
  assert.deepEqual(say(make({ config, settings: { disableClaudeAiConnectors: true }, logs: { a: [note(t, { on: ['db'] })] } })), ['ok', ['db'], ['Files: off']]);
  // A row has its own time only when it is older than the rest.
  const old = make({ config, logs: { a: [note(t - 3 * DAY, { on: ['db'] })], b: [note(t, { auth: ['claude.ai Files'] })] } });
  assert.deepEqual(watcher().look([old]), { state: 'ok', at: t, connected: [{ name: 'db', from: ['user'], at: t - 3 * DAY }], other: [{ name: 'Files', from: ['claude.ai'], why: 'auth' }], builtIn: [] });
  assert.deepEqual(watcher().look([make({ config, logs: { a: [note(t - 3 * DAY, { on: ['db'] })] } })]).connected, [{ name: 'db', from: ['user'] }]);
  assert.deepEqual(say(make({ config, logs: { a: [note(t - 31 * DAY, { on: ['db'] })] } })), ['ok', [], ['db: old']]);
});

test('odd names: very long, with HTML, with "__", in another writing', () => {
  const t = Date.now() - 5 * MIN, html = '<img src=x onerror="window.hacked=1">', long = 'x'.repeat(100), cjk = '\u5929\u6c14';
  const names = ['a__b', 'ends_', html, long, 'line\nbreak', cjk, 'y'.repeat(500), '__proto__'];
  const dir = make({ logs: { a: [note(t, { on: names.filter(n => n[0] !== 'y'), auth: ['claude.ai R&D \u2013 Notes, Plans', 'claude.ai a__b'] })] } });
  write(path.join(dir, '.claude.json'), JSON.stringify({ mcpServers: servers(...names.slice(0, 7)) }).replace('{"mcpServers":{', '{"mcpServers":{"__proto__":{},'));
  const a = watcher().look([dir]);
  assert.deepEqual(a.connected.map(r => r.name).sort(), ['a__b', 'ends_', html, 'line break', cjk, '__proto__', long].sort());
  assert.deepEqual(a.other.map(r => [r.name, r.why]), [['R&D \u2013 Notes, Plans', 'auth'], ['y'.repeat(200), 'unused']], 'a__b of claude.ai is in the same row as the one in the settings');
});

test('remembers what the sessions said, also when their logs are removed, and never a secret', () => {
  const t = Date.now() - 5 * MIN, file = path.join(tempDir(), 'connectors.json'), dir = make({ config: { mcpServers: servers('db', 'x') }, logs: { a: [note(t - 2 * DAY, { on: ['db'], failed: [['x', 502]] })], b: [note(t, { auth: ['claude.ai Mail'] })] } });
  const before = snapshot(dir), first = new Watcher(file).look([dir]), text = fs.readFileSync(file, 'utf8');
  assert.deepEqual(snapshot(dir), before, 'the Claude folder was changed');
  assert.deepEqual(JSON.parse(text).last, first);
  assert.ok(!text.includes(SECRET) && !text.includes('mcp__') && !text.includes('example.com'), 'only names, states, times and places');
  fs.rmSync(path.join(dir, 'projects', 'p', 'a.jsonl'));
  assert.deepEqual(new Watcher(file).look([dir]), first);
  // A file with the same content is not written again, only when a state changes or after some minutes.
  const w = new Watcher(file), wrote = () => { const { mtimeMs } = fs.statSync(file); return mtimeMs; };
  w.look([dir]); fs.utimesSync(file, 5, 5); w.look([dir]); assert.equal(wrote(), 5000);
  w.look([dir], [], Date.now() + 6 * MIN); assert.notEqual(wrote(), 5000);
  // A damaged file is put aside.
  write(file, '{ "last": oh no');
  assert.deepEqual(short(new Watcher(file).look([dir])), [[], ['Mail: auth', 'db: unused', 'x: unused']]);
  const kept = fs.readdirSync(path.dirname(file)).filter(f => f.includes('damaged'));
  assert.deepEqual(kept.map(f => fs.readFileSync(path.join(path.dirname(file), f), 'utf8')), ['{ "last": oh no']);
});

test('the server: behind the same checks, for the whole computer, and it reads in its own thread', async t => {
  const now = Date.now(), dirs = [make({ config: { mcpServers: servers('db') }, logs: { a: [note(now, { on: ['db'], auth: ['claude.ai Mail'] }, { cwd: place('work/blog') })] } }), make({ logs: { b: [note(now, { on: ['claude.ai Mail'] })] } })];
  const dataDir = path.join(tempDir(), 'data'), before = dirs.map(snapshot), app = createApp({ dataDir: (fs.mkdirSync(dataDir), dataDir), folders: dirs, history: false });
  const serverOf = http.createServer(createHandler(app, { owner: done => done('me@example.com') }));
  await new Promise(r => serverOf.listen(0, HOST, r));
  t.after(async () => { serverOf.closeAllConnections(); serverOf.close(); await app.connectors.close(); await app.close(); });
  const ask = (headers = {}, method = 'GET') => new Promise((resolve, reject) => {
    http.request({ host: HOST, port: serverOf.address().port, path: '/api/connectors', method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let body = '';
      res.setEncoding('utf8').on('data', d => { body += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject).end();
  });
  assert.equal((await ask()).status, 409, 'nothing before a repo is chosen');
  follow(dataDir);
  const chosen = createApp({ dataDir, folders: dirs, history: false });
  t.after(() => chosen.close());
  Object.defineProperty(app, 'repo', { value: chosen.repo });
  assert.equal((await ask()).status, 404, 'a server without this part');
  app.connectors = new Connectors({ dataDir, folders: () => dirs, every: 50 });
  assert.deepEqual(JSON.parse((await ask()).body), { state: 'reading' }, 'the first answer does not wait');
  let r;
  for (let i = 0; i < 200 && !(r && r.connected); i++) { await new Promise(ok => setTimeout(ok, 50)); r = JSON.parse((await ask()).body); }
  assert.deepEqual(short(r), [['db', 'Mail'], []], 'also of a repo that is not the chosen one');
  assert.equal((await ask({ 'X-Have': (await ask()).headers['x-tag'] })).status, 204);
  const phone = { Host: 'pc.tail1.ts.net' };
  assert.deepEqual([(await ask({ ...phone, 'Tailscale-User-Login': 'me@example.com' })).status, (await ask({ ...phone, 'Tailscale-User-Login': 'other@example.com' })).status], [200, 403]);
  assert.deepEqual([(await ask({ Host: 'evil.com' })).status, (await ask({ 'Sec-Fetch-Site': 'cross-site' })).status, (await ask({}, 'POST')).status], [403, 403, 405]);
  assert.deepEqual(dirs.map(snapshot), before, 'a Claude folder was changed');
  // After a restart the last answer is there at once.
  assert.deepEqual(short(new Connectors({ dataDir, folders: () => dirs }).value), [['db', 'Mail'], []]);
});
