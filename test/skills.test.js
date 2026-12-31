'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { Skills, Reader, lineOf } = require('../skills.js');

const at = '2026-12-30T10:00:00.000Z', ms = Date.parse(at);
const call = (id, skill, more = {}) => JSON.stringify({ type: 'assistant', timestamp: at, sessionId: 's1', cwd: '/work/shop', message: { content: [{ type: 'text', text: 'ok' }, { type: 'tool_use', id, name: 'Skill', input: { skill, args: 'private words' } }] }, ...more });
const typed = (uuid, name, more = {}) => JSON.stringify({ type: 'user', uuid, timestamp: at, sessionId: 's2', cwd: '/work/shop', message: { content: `<command-name>/${name}</command-name><command-args>private words</command-args>` }, ...more });
const listing = names => JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing', names, content: 'long private text' } });

test('a log line tells a skill that Claude chose, one that you typed, and the skills a session knows: names only', () => {
  assert.deepEqual(lineOf(call('t1', 'code-review')), { uses: [{ id: 't1', skill: 'code-review', at: ms, sid: 's1', cwd: '/work/shop', by: 'claude', auto: false }], known: [] });
  assert.equal(lineOf(call('t2', 'x', { entrypoint: 'sdk-cli' })).uses[0].auto, true);
  assert.deepEqual(lineOf(typed('u1', 'plugin:deploy')).uses.map(u => [u.id, u.skill, u.by]), [['u1', 'plugin:deploy', 'you']]);
  assert.deepEqual(lineOf(listing(['a', 'b c', '<img>', 7])), { uses: [], known: ['a', 'b c'] });
  for (const not of ['not json', '[1]', call('t3', '<b>bad</b>'), typed('u2', 'x', { isMeta: true }), typed('u3', 'x', { isSidechain: true }),
    JSON.stringify({ type: 'user', uuid: 'u4', timestamp: at, message: { content: 'I typed about <command-name>/x</command-name> in the middle' } }),
    JSON.stringify({ type: 'assistant', timestamp: at, message: { content: [{ type: 'tool_use', id: 't', name: 'Bash', input: { skill: 'x' } }] } })]) assert.equal(lineOf(not), null, not.slice(0, 60));
  assert.doesNotMatch(JSON.stringify([lineOf(call('t1', 'a')), lineOf(typed('u1', 'a')), lineOf(listing(['a']))]), /private/);
});

test('the logs are read once and then only what is new, a copied message counts once, and a typed command counts only when it is a skill', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-watch-test-')), claude = path.join(dir, '.claude'), p = path.join(claude, 'projects', 'one');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(p, 's1', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(p, 'a.jsonl'), [listing(['review', 'never']), call('t1', 'review'), 'x'.repeat(3000), typed('u1', 'review'), typed('u2', 'model'), call('t2', 'deploy')].join('\n') + '\n' + call('t9', 'half').slice(0, 50));
  fs.writeFileSync(path.join(p, 'b.jsonl'), [call('t1', 'review'), call('t3', 'review')].join('\r\n') + '\r\n');
  fs.writeFileSync(path.join(p, 's1', 'subagents', 'h.jsonl'), call('t4', 'deploy') + '\n');
  const file = path.join(dir, 'data', 'skills.json'), r = new Reader(file);
  assert.equal(r.look([claude, path.join(dir, 'none')]), true);
  assert.deepEqual([r.uses.size, [...r.known].sort()], [6, ['never', 'review']]);
  assert.equal(r.look([claude]), false, 'nothing new');
  fs.appendFileSync(path.join(p, 'b.jsonl'), call('t5', 'never') + '\n');
  assert.equal(r.look([claude]), true);
  const again = new Reader(file);
  assert.deepEqual([again.uses.size, again.first, again.look([claude])], [7, false, false], 'the file remembers');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const s = new Skills({ dataDir: path.join(dir, 'data'), folders: () => [claude], now: () => ms + 1000 });
  t.after(() => s.close());
  for (let i = 0; i < 100 && s.list().state !== 'ready'; i++) await new Promise(done => setTimeout(done, 50));
  const all = s.list('all');
  assert.deepEqual(all.skills.map(k => [k.name, k.claude, k.you]), [['review', 2, 1], ['deploy', 2, 0], ['never', 1, 0]], '"/model" is no skill');
  assert.deepEqual([all.state, all.used, all.range, s.list('nonsense').range], ['ready', 3, 'all', 'all']);
  assert.deepEqual(s.uses('review').uses.map(u => [u.sid, u.cwd, u.by]), [['s1', '/work/shop', 'claude'], ['s2', '/work/shop', 'you'], ['s1', '/work/shop', 'claude']]);
  assert.deepEqual([s.uses('review').total, s.uses('<x>').name, s.uses('nothing').total], [3, '', 0]);
});
