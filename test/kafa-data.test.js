'use strict';
// kafa-data.js without a network: a pretend Kafa brain answers in the real server's words (copied 2026-12-31).
const test = require('node:test');
const assert = require('node:assert/strict');
const { KafaData, parseTable } = require('../kafa-data.js');

const table = (rows, foot) => {
  const h = Object.keys(rows[0]);
  return `| ${h.join(' | ')} |\n|${h.map(() => '---').join('|')}|\n${rows.map(r => `| ${h.map(k => r[k]).join(' | ')} |`).join('\n')}\n\n${foot || `${rows.length} rows.`}`;
};
/** A pretend brain that remembers every question. */
function pretend(answer) {
  const asked = [];
  return { asked, callTool: async (name, args) => { asked.push([name, args]); return answer(name, args); } };
}
const nothing = (name, a) => `Nothing found in ${a.view} for this lookup.`;

test('reads a table: empty cells, one row, the real total when the list is cut, and nothing found', () => {
  assert.deepEqual(parseTable('| handle | name | open |\n|---|---|---|\n| User-0 |  | 0 |\n| User-1 |  | 2 |\n\n3 rows (showing 2). Narrow it with filters, or ask for a count with group_by.'),
    { rows: [{ handle: 'User-0', name: '', open: '0' }, { handle: 'User-1', name: '', open: '2' }], total: 3 });
  assert.deepEqual(parseTable('| count |\n|---|\n| 0 |\n\n1 row.'), { rows: [{ count: '0' }], total: 1 });
  assert.deepEqual(parseTable('Nothing found in calls for this lookup.'), { rows: [], total: 0 });
});

test('a | or a new line inside the last text does not break the row', () => {
  const r = parseTable('| id | content |\n|---|---|\n| 1 | a | b |\n| 2 | first\n\nsecond |\n| 3 | x \\| y<br>z |\n\n3 rows.');
  assert.deepEqual(r.rows, [{ id: '1', content: 'a | b' }, { id: '2', content: 'first\n\nsecond' }, { id: '3', content: 'x | y\nz' }]);
});

test('"Not done" and unknown answers are errors, never empty data', () => {
  assert.throws(() => parseTable('Not done: No view called "x".'), /^Error: Kafa Brain: No view called "x"\.$/);
  assert.throws(() => parseTable(''), /an empty answer/);
});

test('the overview adds up from grouped counts', async () => {
  const brain = pretend((name, a) => (a.view === 'tickets' ? table([{ status: 'blocked', count: 2 }, { status: 'done', count: 7 }])
    : a.view === 'notes' ? table([{ count: 4 }], '1 row.') : nothing(name, a)));
  const d = await new KafaData({ brain, now: () => 5 }).section('overview');
  assert.deepEqual(d, { status: [{ status: 'blocked', count: 2 }, { status: 'done', count: 7 }], items: [], calls: { rows: [], total: 0 }, notes: 4, events: [], at: 5 });
  assert.ok(brain.asked.every(([name]) => name === 'ask_data'));
});

test('an answer is kept for 10 minutes, Refresh asks again, two at once share one question, a failure is not kept', async () => {
  let t = 0, down = false;
  const brain = pretend((name, a) => { if (down) throw new Error('not reachable'); return nothing(name, a); });
  const d = new KafaData({ brain, now: () => t });
  await Promise.all([d.section('team'), d.section('team')]);
  await d.section('team');
  assert.equal(brain.asked.length, 1);
  await d.section('team', { fresh: true });
  assert.equal(brain.asked.length, 2);
  t = 11 * 60_000;
  down = true;
  await assert.rejects(d.section('team'), /not reachable/);
  down = false;
  assert.equal((await d.section('team')).total, 0);
  assert.equal(brain.asked.length, 4);
});

test('filters and ids are checked before anything is asked', async () => {
  const brain = pretend(nothing), d = new KafaData({ brain });
  for (const p of [d.section('nope'), d.section('constructor'), d.section('tickets', { only: 'x' }), d.section('team', { only: 'todo' }), d.item('call', ''), d.item('toString', '1'), d.item('ticket', 'a b'), d.lines('1', 'x')]) await assert.rejects(p, e => e.status === 400);
  assert.equal(brain.asked.length, 0);
  await d.section('tickets', { only: 'blocked' });
  assert.deepEqual(brain.asked.find(([, a]) => a.where)[1].where, [{ column: 'status', op: '=', value: 'blocked' }]);
});

test('one call: every kind is asked for by itself, so many facts cannot hide a requirement', async () => {
  const brain = pretend((name, a) => (a.view === 'calls' ? table([{ call: '3', summary: 's' }]) : a.where[1].value === 'fact' ? table([{ kind: 'fact', quote: 'f' }], '1,322 rows (showing 1). Narrow it.')
    : a.where[1].value === 'requirement' ? table([{ kind: 'requirement', quote: 'r' }], '1 row.') : nothing(name, a)));
  const d = await new KafaData({ brain }).item('call', '3');
  assert.deepEqual(d.items.map(i => i.kind), ['requirement', 'fact']);
  assert.deepEqual([d.totals.requirement, d.totals.fact, d.totals.decision], [1, 1322, 0]);
});

test('one ticket: its text and history; a missing one says so', async () => {
  const brain = pretend((name, a) => (name === 'get_ticket' ? (a.ref === 'T-1' ? 'T-1 in full' : `Not done: No ticket ${a.ref} in this project.`) : nothing(name, a)));
  const d = new KafaData({ brain, now: () => 1 });
  assert.deepEqual(await d.item('ticket', 'T-1'), { text: 'T-1 in full', events: [], total: 0, at: 1 });
  await assert.rejects(d.item('ticket', 'T-9'), e => e.status === 404 && /No ticket T-9/.test(e.message));
});

test('a list is only sorted by columns it asks for (the server refuses others)', async () => {
  const brain = pretend((name, a) => (a.view === 'calls' ? table([{ call: '3', summary: 's' }]) : name === 'get_ticket' ? 'x' : nothing(name, a)));
  const d = new KafaData({ brain });
  for (const s of ['overview', 'calls', 'requirements', 'tickets', 'team', 'notes']) await d.section(s);
  await d.item('call', '3'); await d.item('ticket', 'T-1'); await d.lines('3', -1);
  for (const [, a] of brain.asked) for (const o of a.order_by || []) assert.ok(a.columns.includes(o.column), `${a.view}: ${o.column}`);
});

test('the tab only ever uses tools that read', () => {
  const code = require('node:fs').readFileSync(require.resolve('../kafa-data.js'), 'utf8');
  assert.doesNotMatch(code, /update_ticket|'report'|add_ticket|assign_ticket/);
});
