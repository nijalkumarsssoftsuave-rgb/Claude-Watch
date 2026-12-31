'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { Line, BASE } = require('../claude-line.js');
const { tempDir } = require('./helpers.js');

const PRETEND = path.join(__dirname, 'pretend-line.js');
/** A line to the pretend Claude Code. It is closed when the test ends. */
function line(t, options = {}, mode = 'normal') {
  const l = new Line({ cwd: tempDir(), programs: () => [{ cmd: process.execPath, args: [PRETEND, mode] }], ...options });
  t.after(() => l.close());
  return l.open();
}
const code = promise => promise.then(() => 'answered', e => e.code);
const wait = ms => new Promise(r => setTimeout(r, ms));

test('it starts the Claude Code of this computer hidden: for lines, without a log, with its own options, and without what this program has of Claude', async t => {
  process.env.ANTHROPIC_TEST_KEY = 'secret';
  process.env.CLAUDE_TEST_THING = 'x';
  t.after(() => { delete process.env.ANTHROPIC_TEST_KEY; delete process.env.CLAUDE_TEST_THING; });
  const cwd = tempDir(), dir = path.join(tempDir(), '.claude-work'), started = [];
  const spawn = require('node:child_process').spawn, start = (cmd, args, options) => { started.push(options); return spawn(cmd, args, options); };
  const main = line(t, { cwd, args: ['--settings', '{"disableAllHooks":true}'], env: { MAX_MCP_OUTPUT_TOKENS: '1000000' }, start }), other = line(t, { cwd, dir });
  assert.deepEqual(BASE, ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence']);
  const a = (await main.ask({ subtype: 'echo' })).response, b = (await other.ask({ subtype: 'echo' })).response;
  assert.deepEqual(a.args, [...BASE, '--settings', '{"disableAllHooks":true}']);
  assert.deepEqual([a.cwd.toLowerCase(), a.env.MAX_MCP_OUTPUT_TOKENS, 'CLAUDE_CONFIG_DIR' in a.env, 'ANTHROPIC_TEST_KEY' in a.env, 'CLAUDE_TEST_THING' in a.env], [cwd.toLowerCase(), '1000000', false, false, false], 'the main Claude folder needs no name');
  assert.deepEqual([b.args, b.env.CLAUDE_CONFIG_DIR, 'MAX_MCP_OUTPUT_TOKENS' in b.env], [BASE, dir, false]);
  assert.deepEqual(started.map(o => [o.windowsHide, o.stdio]), [[true, ['pipe', 'pipe', 'ignore']]], 'no window, and what it writes as errors is not kept');
  assert.ok(main.pid > 0 && main.pid !== other.pid && main.alive);
});

test('every question gets its own answer, also when they come back in another order, and an unknown question is answered with an error', async t => {
  const l = line(t);
  const [slow, pid, unknown] = await Promise.all([l.ask({ subtype: 'slow', ms: 150 }), l.ask({ subtype: 'initialize' }), l.ask({ subtype: 'mcp_status' })]);
  assert.deepEqual([slow, pid.response.pid, unknown], [{ request_id: 'w1', subtype: 'success', response: { slow: true } }, l.pid, { request_id: 'w3', subtype: 'error', error: 'Unsupported control request subtype: mcp_status' }]);
});

test('no answer in time is an error, and an answer that comes late is thrown away', async t => {
  const l = line(t);
  assert.equal(await code(l.ask({ subtype: 'silent' }, 60)), 'timeout');
  assert.equal(await code(l.ask({ subtype: 'slow', ms: 150 }, 50)), 'timeout');
  await wait(200);
  assert.equal((await l.ask({ subtype: 'initialize' })).subtype, 'success', 'the line still works');
  assert.equal(l.waiting.size, 0);
});

test('when Claude Code ends, everybody who waits hears it, once', async t => {
  let closed = 0;
  const l = line(t, { onClose: () => { closed++; throw new Error('a mistake of the reader'); } });
  const waiting = [code(l.ask({ subtype: 'silent' })), code(l.ask({ subtype: 'die' }))];
  assert.deepEqual(await Promise.all(waiting), ['closed', 'closed']);
  assert.deepEqual([closed, l.alive, await code(l.ask({ subtype: 'initialize' }))], [1, false, 'closed']);
  l.say('nobody hears this');
  l.close();
  await wait(50);
  assert.equal(closed, 1);
});

test('what you say goes to the model, and its lines come to the reader: broken lines are left out, and a mistake of the reader stops nothing', async t => {
  const got = [];
  const l = line(t, { onMessage: m => { got.push(m); if (m.type === 'assistant') throw new Error('a mistake of the reader'); } });
  l.say('Hello "there"\nsecond line');
  for (let i = 0; i < 100 && got.length < 2; i++) await wait(20);
  assert.deepEqual(got, [{ type: 'assistant', message: { content: [{ type: 'text', text: 'You said: Hello "there"\nsecond line' }] } }, { type: 'result', subtype: 'success' }]);
  assert.equal((await l.ask({ subtype: 'initialize' })).subtype, 'success');
});

test('close ends it by closing its input, and a Claude Code that stays is ended the hard way after 3 seconds', async t => {
  const closedAt = {}, t0 = Date.now();
  const kind = line(t, { onClose: () => { closedAt.kind = Date.now() - t0; } }), stubborn = line(t, { onClose: () => { closedAt.stubborn = Date.now() - t0; } }, 'stubborn');
  await Promise.all([kind.ask({ subtype: 'initialize' }), stubborn.ask({ subtype: 'initialize' })]);
  kind.close();
  stubborn.close();
  stubborn.close();
  for (let i = 0; i < 100 && !('stubborn' in closedAt); i++) await wait(50);
  assert.ok(closedAt.kind < 2500 && closedAt.stubborn >= 2900 && closedAt.stubborn < 4900, JSON.stringify(closedAt));
  assert.deepEqual([kind.alive, stubborn.alive], [false, false]);
});

test('a computer without Claude Code, and a Claude Code that cannot start', async t => {
  assert.throws(() => new Line({ programs: () => [] }).open(), { code: 'no-claude', message: 'Claude Code was not found on this computer.' });
  let closed = 0;
  const l = new Line({ cwd: tempDir(), programs: () => [{ cmd: path.join(tempDir(), 'no-such-program'), args: [] }], onClose: () => { closed++; } }).open();
  t.after(() => l.close());
  assert.equal(await code(l.ask({ subtype: 'initialize' }, 3000)), 'closed');
  assert.deepEqual([closed, l.alive, l.pid || 0], [1, false, 0]);
});
