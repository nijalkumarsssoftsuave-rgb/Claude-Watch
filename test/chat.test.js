'use strict';
/* The Chat tab: your own Claude Code answers from the Kafa brain only. A pretend Claude prints the same stream-json as the real one. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir, write } = require('./helpers.js');
const { Chat, toolsFor, labelOf, rules, READ_TOOLS, NEVER_TOOLS } = require('../chat.js');

const TEAM = 'team-token-0123456789abcdef0123456789';
const KEY3 = `kb_${'A'.repeat(43)}`;
const ADMIN = `kb_${'B'.repeat(43)}`;
const BAD = `kb_${'C'.repeat(43)}`;

/* The pretend Claude: argv[2] is the mode, argv[3] a file where it writes what it was given (args, the env it saw, stdin). */
const FAKE = `
const fs = require('node:fs');
const [mode, logFile] = process.argv.slice(2, 4);
const out = o => process.stdout.write(JSON.stringify(o) + '\\n');
let stdin = '';
process.stdin.setEncoding('utf8').on('data', d => { stdin += d; }).on('end', go);
function go() {
  fs.writeFileSync(logFile, JSON.stringify({ args: process.argv.slice(4), env: process.env, stdin }));
  if (mode === 'old') { process.stderr.write("error: unknown option '--tools'\\n"); process.exit(1); }
  out({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'kafa-brain', status: 'connected' }] });
  const delta = text => out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } });
  const start = () => out({ type: 'stream_event', event: { type: 'message_start' } });
  if (mode === 'nologin') return out({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login' });
  if (mode === 'limit') return out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your usage limit · resets 7pm" });
  if (mode === 'slow') { start(); delta('Looking'); return setTimeout(() => {}, 20000); }
  start(); delta('Let me look.');
  const tool = mode === 'write' ? ['mcp__kafa-brain__update_ticket', { ref: 'T-1', status: 'in_review' }] : ['mcp__kafa-brain__search', { query: 'Pro plan storage' }];
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: tool[0], input: tool[1] }] } });
  // The real server refuses in plain text, not as an error, so that Claude reads the reason (tickets.js: "Not done: …").
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: [{ type: 'text', text: mode === 'write' ? 'Not done: Ticket T-1 is assigned to User-1, not to you.' : 'Found 2 results' }] }] } });
  start(); delta('1 TB'); delta(' (call #2).');
  out({ type: 'result', subtype: 'success', is_error: false, result: mode === 'write' ? 'Not changed: T-1 is not yours.' : '1 TB (call #2). A key: ${KEY3}', total_cost_usd: 0.01 });
}`;

function setup({ env = {}, envFile = '', down = false, timeout, team = TEAM } = {}) {
  const dir = tempDir();
  const script = write(path.join(dir, 'fake.js'), FAKE);
  const logFile = path.join(dir, 'told.json');
  let mode = 'ok';
  const calls = [];
  const brain = {
    settings: () => ({ url: 'http://192.168.15.40:4330/mcp?project=kafa-ai', token: team }),
    rpc: async (method, params, opts) => {
      calls.push({ method, token: opts.token });
      if (down) throw new Error('The Kafa Brain server is not running at 192.168.15.40:4330. Start it: cd kafa-brain && docker compose up -d');
      if (opts.token === BAD) throw new Error('The Kafa Brain server refused the team token. Copy KAFA_TOKEN …');
      const who = opts.token === KEY3 ? 'You are working as User-3.' : opts.token === ADMIN ? 'You are working as User-0 (admin).' : 'This Claude has no personal key (KAFA_BRAIN_KEY), so it cannot see or change "my" tickets.';
      return { serverInfo: { name: 'kafa-brain', version: '0.2.1' }, instructions: `Kafa brain for the "Kafa AI" project. ${who}` };
    },
  };
  const file = write(path.join(dir, '.env'), envFile);
  const chat = new Chat({ dataDir: path.join(dir, 'data'), brain, env, envFile: file, timeout,
    programs: () => [{ cmd: process.execPath, args: [script, mode, logFile] }] });
  return { dir, chat, calls, logFile, told: () => JSON.parse(fs.readFileSync(logFile, 'utf8')), mode: m => { mode = m; }, ran: () => fs.existsSync(logFile) };
}
const finished = async (chat, id) => {
  for (let i = 0; i < 200; i++) {
    const t = chat.get(id).turns.at(-1);
    if (t.state !== 'running') return t;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('the answer never finished');
};

test('who you are: the team token without a key, User-N with KAFA_BRAIN_KEY from the environment or from .env', async () => {
  assert.deepEqual(await setup().chat.identity(), { ok: true, key: 'team', handle: null, role: null, project: 'kafa-ai', server: 'kafa-brain 0.2.1', url: 'http://192.168.15.40:4330/mcp?project=kafa-ai' });
  const fromEnv = await setup({ env: { KAFA_BRAIN_KEY: KEY3 } }).chat.identity();
  assert.equal(fromEnv.handle, 'User-3');
  assert.equal(fromEnv.key, 'personal');
  const fromFile = await setup({ envFile: `KAFA_BRAIN_KEY="${ADMIN}"\n` }).chat.identity();
  assert.deepEqual([fromFile.handle, fromFile.role], ['User-0', 'admin']);
});

test('no key at all: connected, reading only, and Claude gets no Authorization header', async () => {
  const s = setup({ team: '', env: { KAFA_CHAT_AUTH: 'left over' } });
  const me = await s.chat.identity();
  assert.deepEqual([me.ok, me.key, me.handle], [true, 'none', null]);
  const { id } = await s.chat.ask(null, 'Who is working on which ticket?');
  assert.equal((await finished(s.chat, id)).state, 'done');
  const told = s.told(), args = told.args;
  assert.deepEqual(Object.keys(JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers['kafa-brain'].headers), ['X-Kafa-Client', 'X-Kafa-Question']);
  assert.equal(told.env.KAFA_CHAT_AUTH, undefined);
  const allowed = args[args.indexOf('--allowedTools') + 1].split(',');
  assert.ok(allowed.includes('mcp__kafa-brain__team') && allowed.includes('mcp__kafa-brain__ask_data'));
  assert.ok(!allowed.includes('mcp__kafa-brain__report'), 'and changes nothing');
  assert.equal(labelOf('mcp__kafa-brain__ask_data', { view: 'tickets' }).label, 'Looked up tickets');
});

test('the address is known also when the server is not reachable', async () => {
  const me = await setup({ down: true }).chat.identity();
  assert.deepEqual([me.ok, me.url], [false, 'http://192.168.15.40:4330/mcp?project=kafa-ai']);
});

test('a key the server refuses falls back to reading with the team token, and says so', async () => {
  const s = setup({ env: { KAFA_BRAIN_KEY: BAD } });
  const me = await s.chat.identity();
  assert.equal(me.ok, true);
  assert.equal(me.key, 'team');
  assert.match(me.warning, /not accepted.*admin/i);
  assert.deepEqual(s.calls.map(c => c.token), [BAD, TEAM]);
});

test('tools: reading for everyone, changes only with a personal key, admin extras, and never the key-making tools', () => {
  const team = toolsFor(null), dev = toolsFor({ handle: 'User-3', role: 'developer' }), admin = toolsFor({ handle: 'User-0', role: 'admin' });
  assert.deepEqual(team.allowed, READ_TOOLS.map(t => `mcp__kafa-brain__${t}`));
  assert.ok(!team.allowed.some(t => /report|update_ticket/.test(t)), 'no writing without a key');
  assert.ok(dev.allowed.includes('mcp__kafa-brain__update_ticket') && dev.allowed.includes('mcp__kafa-brain__report'));
  assert.ok(!dev.allowed.includes('mcp__kafa-brain__assign_ticket'));
  assert.ok(admin.allowed.includes('mcp__kafa-brain__assign_ticket') && admin.allowed.includes('mcp__kafa-brain__add_ticket'));
  for (const t of [team, dev, admin]) for (const n of NEVER_TOOLS) {
    assert.ok(!t.allowed.includes(`mcp__kafa-brain__${n}`));
    assert.ok(t.disallowed.includes(`mcp__kafa-brain__${n}`));
  }
  assert.ok(team.disallowed.includes('mcp__kafa-brain__report'));
});

test('a question: your own Claude with only the Kafa brain, the key in its environment (never on the command line), the answer saved without keys', async () => {
  const s = setup({ env: { KAFA_BRAIN_KEY: KEY3, ANTHROPIC_API_KEY: 'sk-ant-should-not-pass' } });
  const { id } = await s.chat.ask(null, 'What storage does the client want on the Pro plan?');
  const turn = await finished(s.chat, id);
  assert.equal(turn.state, 'done');
  assert.match(turn.a, /^1 TB \(call #2\)/);
  assert.equal(turn.a.includes(KEY3), false, 'a key in the answer is removed');
  assert.deepEqual(turn.tools.map(t => t.label), ['Searched the brain: "Pro plan storage"']);

  const told = s.told(), args = told.args, all = args.join(' ');
  for (const flag of ['-p', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', '--tools']) assert.ok(args.includes(flag), flag);
  assert.equal(args[args.indexOf('--tools') + 1], '');
  assert.equal(all.includes(KEY3), false, 'the key is never on the command line');
  assert.equal(all.includes('Pro plan'), false, 'nor the question');
  const mcp = JSON.parse(args[args.indexOf('--mcp-config') + 1]).mcpServers['kafa-brain'];
  assert.equal(mcp.type, 'http');
  assert.equal(mcp.url, 'http://192.168.15.40:4330/mcp?project=kafa-ai');
  assert.equal(mcp.headers.Authorization, 'Bearer ${KAFA_CHAT_AUTH}');
  assert.equal(mcp.headers['X-Kafa-Client'], 'claude-watch-chat');
  assert.equal(told.env.KAFA_CHAT_AUTH, KEY3);
  assert.equal(decodeURIComponent(told.env.KAFA_CHAT_QUESTION), 'What storage does the client want on the Pro plan?');
  assert.equal(told.env.ANTHROPIC_API_KEY, undefined, 'your plan, not an API key');
  assert.match(told.stdin, /What storage does the client want on the Pro plan\?/);
  assert.ok(args.includes('--append-system-prompt'));

  const saved = fs.readFileSync(path.join(s.dir, 'data', 'chat', `${id}.json`), 'utf8');
  assert.equal(saved.includes(KEY3), false);
  assert.deepEqual(s.chat.list().map(c => c.title), ['What storage does the client want on the Pro plan?']);
});

test('a secret in the question is removed before it goes to the server log header or the chat file', async () => {
  const s = setup();
  const { id } = await s.chat.ask(null, `is ${KEY3} still valid?`);
  await finished(s.chat, id);
  assert.equal(decodeURIComponent(s.told().env.KAFA_CHAT_QUESTION).includes(KEY3), false);
  assert.equal(fs.readFileSync(path.join(s.dir, 'data', 'chat', `${id}.json`), 'utf8').includes(KEY3), false);
});

test('the Kafa brain cannot be reached: a plain message and Claude is never started', async () => {
  const s = setup({ down: true });
  await assert.rejects(s.chat.ask(null, 'anything'), e => e.status === 502 && /not reachable.*office network/i.test(e.message));
  assert.equal(s.ran(), false);
});

test('a question must not be empty or longer than 4,000 characters', async () => {
  const s = setup();
  await assert.rejects(s.chat.ask(null, '   '), e => e.status === 400);
  await assert.rejects(s.chat.ask(null, 'x'.repeat(4001)), e => e.status === 400 && /4,000/.test(e.message));
});

test('one answer at a time; Stop ends it and keeps what was written', async () => {
  const s = setup();
  s.mode('slow');
  const { id } = await s.chat.ask(null, 'slow one');
  for (let i = 0; i < 100 && !s.chat.get(id).turns[0].a; i++) await new Promise(r => setTimeout(r, 25));
  await assert.rejects(s.chat.ask(null, 'another'), e => e.status === 409);
  assert.equal(s.chat.running(), id);
  assert.equal(s.chat.stop(id), true);
  const t = await finished(s.chat, id);
  assert.equal(t.state, 'stopped');
  assert.equal(t.a, 'Looking');
  assert.equal(s.chat.running(), null);
});

test('an answer that takes too long is stopped and says so', async () => {
  const s = setup({ timeout: 300 });
  s.mode('slow');
  const { id } = await s.chat.ask(null, 'slow one');
  const t = await finished(s.chat, id);
  assert.equal(t.state, 'stopped');
  assert.match(t.error, /too long/);
});

test("Claude's own problems in plain words: too old, not signed in, plan limit, not installed", async () => {
  const s = setup();
  const answer = async mode => { s.mode(mode); const { id } = await s.chat.ask(null, `q ${mode}`); return finished(s.chat, id); };
  assert.match((await answer('old')).error, /update Claude Code/i);
  assert.match((await answer('nologin')).error, /sign in to Claude Code/i);
  const limit = await answer('limit');
  assert.equal(limit.state, 'error');
  assert.match(limit.error, /resets 7pm/);
  const none = setup();
  none.chat.programs = () => [];
  await assert.rejects(none.chat.ask(null, 'x'), e => /Claude Code was not found/.test(e.message));
});

test('a change shows as a change, and a refused change says so', async () => {
  const s = setup({ env: { KAFA_BRAIN_KEY: KEY3 } });
  s.mode('write');
  const { id } = await s.chat.ask(null, 'mark T-1 in review');
  const t = await finished(s.chat, id);
  assert.deepEqual(t.tools.map(x => [x.label, x.write, x.error]), [['Changed T-1 → in_review (refused)', true, true]]);
  assert.equal(labelOf('mcp__kafa-brain__get_call', { id: 2 }).label, 'Opened call #2');
});

test('follow-up questions see the earlier turns; a long chat keeps the newest and notes what was left out', async () => {
  const s = setup();
  const first = await s.chat.ask(null, 'What storage on Pro?');
  await finished(s.chat, first.id);
  await s.chat.ask(first.id, 'And who said it?');
  await finished(s.chat, first.id);
  const stdin = s.told().stdin;
  assert.ok(stdin.indexOf('What storage on Pro?') < stdin.indexOf('And who said it?'));
  assert.match(stdin, /1 TB/);

  for (let i = 0; i < 8; i++) { await s.chat.ask(first.id, `long ${i} ${'y'.repeat(3900)}`); await finished(s.chat, first.id); }
  await s.chat.ask(first.id, 'last one');
  await finished(s.chat, first.id);
  const last = s.told().stdin;
  assert.ok(last.length < 26000, `${last.length} characters`);
  assert.match(last, /earlier turn.*left out/i);
  assert.match(last, /long 7/);
  assert.equal(last.includes('long 0 '), false);
  assert.equal(last.includes('What storage on Pro?'), false);
});

test('an answer left running when Claude Watch closed shows as not finished; a hidden chat leaves the list but keeps its file', async () => {
  const s = setup();
  const { id } = await s.chat.ask(null, 'first');
  await finished(s.chat, id);
  const file = path.join(s.dir, 'data', 'chat', `${id}.json`);
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  j.turns[0].state = 'running';
  fs.writeFileSync(file, JSON.stringify(j));
  const again = new Chat({ dataDir: path.join(s.dir, 'data'), brain: s.chat.brain, env: {}, envFile: path.join(s.dir, '.env'), programs: () => [] });
  assert.equal(again.get(id).turns[0].state, 'unfinished');
  assert.equal(again.hide(id), true);
  assert.deepEqual(again.list(), []);
  assert.ok(fs.existsSync(file));
  assert.equal(again.get('../../etc/passwd'), null, 'only our own chat ids');
});

test('ask anything: team and ask_data are read tools for everyone, shown in plain words, and the rules say to count with them', () => {
  for (const me of [null, { handle: 'User-3', role: 'developer' }, { handle: 'User-0', role: 'admin' }]) {
    const t = toolsFor(me);
    assert.ok(t.allowed.includes('mcp__kafa-brain__ask_data') && t.allowed.includes('mcp__kafa-brain__team'), JSON.stringify(me));
  }
  assert.deepEqual(labelOf('mcp__kafa-brain__team', {}), { label: 'Looked at who works on what', write: false });
  const l = labelOf('mcp__kafa-brain__ask_data', { view: 'tickets', where: [{ column: 'status', op: '=', value: 'done' }, { column: 'assignee', value: 'User-1' }, { column: 'done_at', op: 'since_days', value: 7 }], group_by: ['assignee'] });
  assert.equal(l.write, false);
  assert.equal(l.label, 'Looked up tickets: status = done, assignee = User-1, done_at in the last 7 days (count per assignee)');
  assert.equal(labelOf('mcp__kafa-brain__ask_data', { view: 'people' }).label, 'Looked up people');
  assert.equal(labelOf('mcp__kafa-brain__ask_data', { view: 'tickets', count: true, where: [{ column: 'assignee', op: 'is_null' }] }).label, 'Looked up tickets: assignee is empty (count)');
  assert.ok(labelOf('mcp__kafa-brain__ask_data', { view: 'call_lines', where: [{ column: 'text', op: 'contains', value: 'x'.repeat(500) }] }).label.length < 200, 'a long value is cut');
  for (const me of [null, { handle: 'User-1', role: 'developer' }]) {
    const r = rules(me);
    assert.match(r, /\bteam\b/);
    assert.match(r, /ask_data/);
    assert.match(r, /never guess a number/i);
  }
});
