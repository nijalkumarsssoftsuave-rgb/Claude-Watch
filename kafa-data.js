'use strict';
/*
 * kafa-data.js: what the Kafa Brain tab shows as data (numbers, tables, details). It asks the Kafa Brain server's read-only tools
 * directly (ask_data, get_call, get_ticket, get_entry), so looking at data starts no Claude and uses none of the Claude plan.
 *
 * Every question wakes Neon, so nothing runs by itself: only when a person opens a section, opens one row, or presses Refresh.
 * An answer is kept for KEEP, so going back and forth between sections asks nothing again.
 *
 * ask_data answers in text: a table with | between the cells, then "3 rows (showing 2)." parseTable() reads it. A cell with a long
 * text can hold a | or a new line itself; that is why each question below asks for its longest text as the last column.
 */
const kafaBrain = require('./kafa-brain.js');

const KEEP = 10 * 60_000;
const WAIT = 25_000;                               // a person is looking at the page
const MOST = 200;                                  // rows in one answer: the server gives no more
const STATUS = ['todo', 'in_progress', 'in_review', 'blocked', 'done'];
const KINDS = ['requirement', 'decision', 'action_item', 'change', 'fact', 'question'];
const COLUMNS = {
  tickets: ['ref', 'status', 'priority', 'issue_type', 'assignee', 'assignee_name', 'due_date', 'updated_at', 'created_at', 'created_by', 'done_at', 'jira_key', 'jira_status', 'labels', 'status_note', 'summary'],
  ticket_events: ['at', 'ref', 'by', 'kind', 'from_value', 'to_value', 'ticket_summary', 'note'],
  calls: ['call', 'kind', 'call_date', 'duration_min', 'reviewed_by', 'title', 'participants', 'summary'],
  call_items: ['item', 'call', 'call_date', 'kind', 'stance', 'state', 'said_by', 'side', 't', 't_sec', 'verified', 'topic', 'call_title', 'statement', 'quote'],
  call_lines: ['seq', 'kind', 'start', 'speaker', 'side', 'text'],
  notes: ['id', 'type', 'status', 'author', 'updated_at', 'tags', 'topic', 'title', 'content'],
  people: ['handle', 'name', 'role', 'active', 'open_tickets', 'todo', 'in_progress', 'in_review', 'blocked', 'done_tickets', 'last_activity_at', 'last_activity'],
};

/** The cells of one line: | separates them, \| is a | inside a cell. */
const cells = line => line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|').replace(/<br\s*\/?>/gi, '\n'));

/** ask_data's text → { rows: [{column: text}], total }. Throws in the server's own words when it is not data. */
function parseTable(text) {
  const s = String(text || '').replace(/\r/g, '').trim();
  if (/^Nothing found\b/i.test(s)) return { rows: [], total: 0 };
  const lines = s.split('\n');
  if (!/^\s*\|/.test(lines[0]) || !/^\s*\|[\s:|-]+\|\s*$/.test(lines[1] || '')) throw new Error(`Kafa Brain: ${s.replace(/^Not done:\s*/i, '').slice(0, 300) || 'an empty answer'}`);
  let end = lines.length, total = null;
  const foot = /^([\d,]+) rows?\b/.exec(lines[end - 1]);
  if (foot) { total = Number(foot[1].replace(/,/g, '')); end--; }
  const head = cells(lines[0]), rows = [];
  let open = '';
  for (const line of lines.slice(2, end)) {
    open = open ? `${open}\n${line}` : line;
    if (!open.trim()) { open = ''; continue; }
    const got = cells(open);
    if (got.length < head.length || !/\|\s*$/.test(line)) continue;                 // a new line inside a cell: the row goes on
    const last = got.slice(head.length - 1).join(' | ');                             // a | inside the last, longest text
    rows.push(Object.fromEntries(head.map((h, i) => [h, i === head.length - 1 ? last : got[i]])));
    open = '';
  }
  return { rows, total: total ?? rows.length };
}

const bad = text => Object.assign(new Error(text), { status: 400 });
const id = v => (/^\d+$/.test(v) ? Number(v) : v);

class KafaData {
  constructor({ brain = kafaBrain, now = Date.now } = {}) {
    this.brain = brain;
    this.now = now;
    this.kept = new Map();                         // key → { at, answer (a promise) }
  }

  async ask(view, more = {}) {
    const plain = more.group_by || more.count;
    return parseTable(await this.brain.callTool('ask_data', { view, ...(plain ? {} : { columns: COLUMNS[view] }), limit: MOST, ...more }, { timeout: WAIT }));
  }

  /** The full text of one thing, from the tool that reads it. */
  async text(tool, args) {
    const s = await this.brain.callTool(tool, args, { timeout: WAIT });
    if (/^(?:Not done:|No (?:entry|item|call|ticket) )/i.test(s)) throw Object.assign(new Error(s.replace(/^Not done:\s*/i, '')), { status: 404 });
    return s;
  }

  /** An answer from memory while it is fresh. Two askers at once share one question; a failure is not kept. */
  async keep(key, fresh, make) {
    const old = this.kept.get(key);
    if (old && (old.busy || (!fresh && this.now() - old.at < KEEP))) return old.answer;
    const entry = { at: this.now(), busy: true };
    entry.answer = make().then(d => { entry.busy = false; entry.at = this.now(); return { ...d, at: entry.at }; });
    this.kept.set(key, entry);
    if (this.kept.size > 200) this.kept.delete(this.kept.keys().next().value);
    try { return await entry.answer; } catch (e) { if (this.kept.get(key) === entry) this.kept.delete(key); throw e; }
  }

  /** One section of the tab. `only` narrows tickets to a status, or requirements to a kind: needed when there are over 200. */
  async section(name, { fresh = false, only = '' } = {}) {
    if (!Object.hasOwn(SECTIONS, name)) throw bad('There is no such section.');
    if (only && !((name === 'tickets' && STATUS.includes(only)) || (name === 'requirements' && KINDS.includes(only)))) throw bad('There is no such filter.');
    if (fresh) for (const k of this.kept.keys()) if (k.startsWith('item:') && !this.kept.get(k).busy) this.kept.delete(k);
    return this.keep(`${name}:${only}`, fresh, () => SECTIONS[name](this, only));
  }

  /** One row in full. */
  async item(kind, value) {
    const v = String(value || '');
    if (!Object.hasOwn(ITEMS, kind) || !/^[#\w.:-]{1,60}$/.test(v)) throw bad('There is no such item.');
    return this.keep(`item:${kind}:${v}`, false, () => ITEMS[kind](this, v));
  }

  /** The spoken lines and screens of a call, 200 at a time, after line `after`. */
  async lines(call, after) {
    const v = String(call || ''), from = Number(after);
    if (!/^[#\w.:-]{1,60}$/.test(v) || !Number.isFinite(from)) throw bad('There is no such call.');
    return this.keep(`item:lines:${v}:${from}`, false, () => this.ask('call_lines', {
      where: [{ column: 'call', op: '=', value: id(v) }, { column: 'seq', op: '>', value: from }], order_by: [{ column: 'seq' }] }));
  }
}

const counted = r => r.rows.map(x => ({ ...x, count: Number(x.count) || 0 }));
const byStatus = d => d.ask('tickets', { group_by: ['status'] }).then(counted);
const byItem = d => d.ask('call_items', { group_by: ['kind', 'stance', 'state'] }).then(counted);

const SECTIONS = {
  async overview(d) {
    const [status, items, calls, notes, events] = await Promise.all([byStatus(d), byItem(d),
      d.ask('calls', { order_by: [{ column: 'call_date', desc: true }], limit: 5 }), d.ask('notes', { count: true }),
      d.ask('ticket_events', { order_by: [{ column: 'at', desc: true }], limit: 10 })]);
    return { status, items, calls, notes: Number((notes.rows[0] || {}).count) || 0, events: events.rows };
  },
  calls: d => d.ask('calls', { order_by: [{ column: 'call_date', desc: true }] }),
  async requirements(d, only) {
    const [items, list] = await Promise.all([byItem(d), d.ask('call_items', {
      order_by: [{ column: 'call_date', desc: true }], ...(only ? { where: [{ column: 'kind', op: '=', value: only }] } : {}) })]);
    return { items, ...list };
  },
  async tickets(d, only) {
    const [status, list] = await Promise.all([byStatus(d), d.ask('tickets', {
      order_by: [{ column: 'updated_at', desc: true }], ...(only ? { where: [{ column: 'status', op: '=', value: only }] } : {}) })]);
    return { status, ...list };
  },
  team: d => d.ask('people', { order_by: [{ column: 'handle' }] }),
  notes: d => d.ask('notes', { order_by: [{ column: 'updated_at', desc: true }] }),
};

const ITEMS = {
  async call(d, v) {
    const where = [{ column: 'call', op: '=', value: id(v) }];
    // Each kind by itself: one long call can have over 1,000 facts, which would push its requirements past the 200 rows.
    const [call, ...kinds] = await Promise.all([d.ask('calls', { where, limit: 1 }), ...KINDS.map(k => d.ask('call_items', { where: [...where, { column: 'kind', op: '=', value: k }], order_by: [{ column: 't_sec' }] }))]);
    if (!call.rows.length) throw Object.assign(new Error('This call is not in the Kafa brain any more.'), { status: 404 });
    return { row: call.rows[0], items: kinds.flatMap(k => k.rows), totals: Object.fromEntries(KINDS.map((k, i) => [k, kinds[i].total])) };
  },
  async ticket(d, v) {
    const where = [{ column: 'ref', op: '=', value: v }];
    const [text, events] = await Promise.all([d.text('get_ticket', { ref: v }), d.ask('ticket_events', { where, order_by: [{ column: 'at', desc: true }] })]);
    return { text, events: events.rows, total: events.total };
  },
  note: async (d, v) => ({ text: await d.text('get_entry', { id: Number(v.replace(/\D/g, '')) }) }),
};

module.exports = { KafaData, parseTable, STATUS, KINDS };
