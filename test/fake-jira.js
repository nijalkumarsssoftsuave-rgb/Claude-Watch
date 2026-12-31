'use strict';
/*
 * A made-up Jira for the page tests: `jira`, `talks` and `work` with the methods that server.js calls, and nothing behind them.
 * No Claude Code is started and no Jira is asked. A test says what they answer (a state, tickets, an answer that grows, a job),
 * and reads in `calls` what the page asked for. Every ticket, person and address in this file is made up.
 */
const crypto = require('node:crypto');
const { place } = require('./helpers.js');

const SITE = 'example.atlassian.net';
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,30}-\d{1,9}$/;
const FILTERS = [
  { id: 'mine', name: 'Mine, not done', jql: 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC' },
  { id: 'mine-all', name: 'Mine, also done', jql: 'assignee = currentUser() ORDER BY updated DESC' },
  { id: 'open', name: 'All open tickets', jql: 'statusCategory != Done ORDER BY updated DESC' },
  { id: 'own', name: 'My own search', jql: '' },
];
/** What jira.js says in each state: the steps have the words of the contract. */
const STEPS = {
  none: ['Open a terminal and type: claude mcp add --scope user --transport http atlassian https://mcp.atlassian.com/v2/mcp',
    'Type: claude   and in Claude type /mcp, choose atlassian and sign in with your Atlassian account.', 'Come back here and click Try again.'],
  signin: ['In Claude Code type /mcp, choose Atlassian and sign in. Then click Try again.'],
  old: ['Update Claude Code: type claude update in a terminal.'],
};
const NOTES = {
  starting: 'Starting your Claude Code, which reads Jira…',
  none: 'Your Claude Code has no Jira connector. Claude Watch reads your tickets through it.',
  signin: 'The connector "Atlassian" of your Claude Code is not signed in.',
  old: 'This Claude Code is too old to read Jira for Claude Watch.',
  noclaude: 'Claude Code was not found on this computer. Install it, then click Try again.',
  error: 'Claude Code ended three times in a row.',
};
const PROMPT = 'Work on this Jira ticket. First read it and look at the code, then tell me your plan in a few lines. Then make a new branch, do the work, run the tests, commit, push the branch and open a pull request with the ticket key in its title. Ask me when something is not clear.';
const ORDER = ['todo', 'doing', 'other', 'done'];

/** An error for the user, the way the real parts throw it: a short code, and plain words. */
const oops = (code, message) => Object.assign(new Error(message), { code });
const day = ts => new Date(ts).toISOString().slice(0, 10);

/** One made-up ticket. `more` can have everything that a ticket has, also description, comments, reporter, labels and created. */
function ticket(key, title, status = 'To Do', category = 'todo', more = {}) {
  return { key, title, status, category, type: 'Task', priority: 'Medium', assignee: 'Sam Lee', updated: Date.now() - 2 * HOUR, url: `https://${SITE}/browse/${key}`, ...more };
}
/** The columns of the board, in the order of jira.js: to do, doing, other, done; in each the status with the most tickets first. */
function columns(tickets) {
  const by = new Map();
  for (const t of tickets) {
    if (!by.has(t.status)) by.set(t.status, { status: t.status, category: t.category, tickets: [] });
    by.get(t.status).tickets.push({ key: t.key, title: t.title, type: t.type, priority: t.priority, assignee: t.assignee, updated: t.updated, url: t.url });
  }
  for (const c of by.values()) c.tickets.sort((a, b) => b.updated - a.updated);
  return [...by.values()].sort((a, b) => ORDER.indexOf(a.category) - ORDER.indexOf(b.category) || b.tickets.length - a.tickets.length || a.status.localeCompare(b.status));
}
/** The ticket as the text block that Claude gets: the form of the contract. */
function briefOf(t) {
  const comments = t.comments || [];
  return [`<ticket key="${t.key}" url="${t.url}">`, `Title: ${t.title}`, `Status: ${t.status} · Type: ${t.type} · Priority: ${t.priority} · Assignee: ${t.assignee || 'nobody'}`,
    ...(t.labels && t.labels.length ? [`Labels: ${t.labels.join(', ')}`] : []), '', 'Description:', t.description || '(none)', '',
    `Comments (${comments.length} of ${t.commentsTotal || comments.length}, oldest first):`, ...comments.map(c => `[${day(c.at)} ${c.author}] ${c.text}`), '</ticket>'].join('\n');
}

/**
 * The three made-up parts and what drives them. Put them on the app with `on(app)`.
 * `calls` lists what the page made the server do, in order: ['set', body], ['refresh'], ['ticket', key], ['ask', key, text, brief], ['stop', key],
 * ['forget', key], ['form', key], ['start', {…}], ['stopJob', id]. `asked` counts the two questions that come all the time.
 */
function fakeJira({ now = Date.now } = {}) {
  const calls = [], asked = { view: 0, talk: 0 };
  const S = {
    state: 'ready', note: '', steps: [], at: now(), reading: false, problem: '', capped: false, total: null,
    source: { name: 'Atlassian', from: 'claude.ai', folder: '.claude', site: SITE }, sources: [],
    filter: 'mine', jql: '', tickets: [], lists: {}, again: null,
    can: { ok: true, why: '' }, folders: [{ root: place('work/shop'), name: 'shop' }], accounts: [], prompt: PROMPT,
    talks: new Map(), jobs: [], refuse: {}, held: {},
  };

  /** Changes what the made-up Jira says: set({ state: 'none' }), set({ tickets: […] }), set({ problem: '…' }). A new state brings its usual note and steps. */
  const set = more => {
    if (more.state && more.state !== S.state) Object.assign(S, { note: NOTES[more.state] || '', steps: STEPS[more.state] || [] });
    return Object.assign(S, more);
  };
  /** The next call of this method fails in plain words, the way a real part refuses: refuse('set', 'bad-search', '…'). */
  const refuse = (method, code, message) => { S.refuse[method] = oops(code, message); };
  /** The next answer of this method (set, ticket or brief) waits until the test lets it go: const go = hold('ticket'); … go(). */
  const hold = method => { let go; S.held[method] = new Promise(r => { go = r; }); return go; };
  const check = method => { const no = S.refuse[method]; delete S.refuse[method]; if (no) throw no; };
  const pass = async method => { const wait = S.held[method]; delete S.held[method]; if (wait) await wait; check(method); };
  const find = key => {
    if (!KEY.test(String(key))) throw oops('bad', 'That is not the key of a ticket.');
    const t = S.tickets.find(x => x.key.toUpperCase() === String(key).toUpperCase());
    if (!t) throw oops('unknown', `Jira has no ticket ${key}.`);
    return t;
  };

  const jira = {
    folder: '',
    view({ here } = {}) {
      asked.view++;
      const f = FILTERS.find(x => x.id === S.filter);
      return {
        state: S.state, note: S.note, steps: S.steps, source: S.source, sources: here && S.sources.length > 1 ? S.sources : [],
        filter: { id: f.id, name: f.name, jql: f.id === 'own' ? S.jql : f.jql }, filters: FILTERS.map(({ id, name }) => ({ id, name })),
        at: S.at, reading: S.reading, problem: S.problem, capped: S.capped, total: S.total === null ? S.tickets.length : S.total, columns: columns(S.tickets),
      };
    },
    refresh() { calls.push(['refresh']); },
    async set(body) {
      calls.push(['set', body]);
      await pass('set');
      if (body.again) { if (S.again) set(S.again); return; }                       // what "Try again" finds: set({ again: { state: 'ready' } })
      if (body.source) { const s = S.sources.find(x => x.id === body.source); if (!s) throw oops('bad', 'This connector is not there any more.'); S.source = { ...S.source, name: s.name, from: s.from }; return; }
      if (!FILTERS.some(f => f.id === body.filter)) throw oops('bad', 'That search is not known.');
      if (body.filter === 'own' && !String(body.jql || '').trim()) throw oops('bad', 'Write a search first.');
      Object.assign(S, { filter: body.filter, jql: body.filter === 'own' ? String(body.jql) : S.jql, problem: '', at: now() });
      if (S.lists[body.filter]) S.tickets = S.lists[body.filter];                  // set({ lists: { open: […] } }): another search finds other tickets
    },
    async ticket(key) {
      calls.push(['ticket', key]);
      await pass('ticket');
      const t = find(key), comments = t.comments || [];
      return {
        key: t.key, title: t.title, status: t.status, category: t.category, type: t.type, priority: t.priority, assignee: t.assignee, reporter: t.reporter || '', labels: t.labels || [],
        created: t.created || 0, updated: t.updated, url: t.url, description: t.description || '', comments: comments.slice(-30), commentsTotal: t.commentsTotal || comments.length, at: S.at,
      };
    },
    async brief(key) { await pass('brief'); return briefOf(find(key)); },
    pids: () => [],
    close() {},
  };

  const turn = key => { const t = S.talks.get(key); return t && t.turns[t.turns.length - 1]; };
  const talks = {
    view(key) { asked.talk++; const t = S.talks.get(key); return { key, busy: !!t && t.busy, turns: t ? t.turns.map(x => ({ ...x })) : [] }; },
    ask(key, text, brief) {
      calls.push(['ask', key, text, brief]);
      check('ask');
      if (typeof text !== 'string' || !text.trim() || text.length > 4000) throw oops('bad', 'A question has 1 to 4000 signs.');
      const t = S.talks.get(key) || { busy: false, turns: [] };
      if (t.busy) throw oops('busy', 'Wait until this answer is done.');
      S.talks.set(key, t);
      t.busy = true;
      t.turns.push({ you: text, claude: '', done: false, note: '', problem: '', tokens: 0, model: '', at: now() });
    },
    stop(key) { calls.push(['stop', key]); const t = S.talks.get(key); if (t && t.busy) { Object.assign(turn(key), { done: true, note: '', problem: 'Stopped.' }); t.busy = false; } },
    forget(key) { calls.push(['forget', key]); S.talks.delete(key); },
    pids: () => [],
    close() {},
  };
  /** Claude writes more of its answer to the last question about this ticket. `note` says what it does besides writing. */
  const write = (key, text, note = '') => Object.assign(turn(key), { claude: turn(key).claude + text, note });
  /** The answer is complete, or it ended badly: finish(key, { problem: '…' }). */
  const finish = (key, more = {}) => { Object.assign(turn(key), { done: true, note: '', tokens: 12_400, model: 'claude-opus-5-6', ...more }); S.talks.get(key).busy = false; };

  const work = {
    can: () => ({ ...S.can }),
    form(key, brief) { calls.push(['form', key]); check('form'); return { folders: S.folders, accounts: S.accounts, prompt: S.prompt, preview: brief, ok: S.can.ok, why: S.can.why }; },
    start({ key, title, prompt, folder, dir, brief }) {
      calls.push(['start', { key, title, prompt, folder, dir, brief }]);
      check('start');
      if (!S.folders.some(f => f.root === folder)) throw oops('bad', 'This folder does not belong to what you follow.');
      if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 6000) throw oops('bad', 'The instruction has 1 to 6000 signs.');
      const made = job({ key, folder, state: 'starting' });
      return { id: made.id, key, session: made.session, state: made.state, at: made.at, folder };
    },
    stop(id) { calls.push(['stopJob', id]); check('stopJob'); const j = S.jobs.find(x => x.id === id); if (j) j.state = 'stopped'; },
    list: () => S.jobs.map(j => ({ ...j })),
    keyOf: id => (S.jobs.find(j => j.session === id) || {}).key || '',
    tick() {},
    close() {},
  };
  /** Something that Claude Watch started for a ticket: job({ key: 'SHOP-12', session: 'aaa', state: 'running' }). The newest is first, as in work.list(). */
  function job(more) {
    const made = { id: `job${S.jobs.length + 1}`, key: 'SHOP-12', session: crypto.randomUUID(), state: 'running', at: now(), folder: S.folders[0].root, note: '', ...more };
    S.jobs.unshift(made);
    return made;
  }

  return { jira, talks, work, calls, asked, set, refuse, hold, write, finish, job, on: app => Object.assign(app, { jira, talks, work }) };
}

// ---------------------------------------------------------------- made-up tickets

/** A few tickets in three statuses: enough for most tests. Their ages are such that the words for them ("11 h ago") stay the same for an hour. */
function few(now = Date.now()) {
  return [
    ticket('SHOP-12', 'The cart loses items after sign-in', 'In Progress', 'doing', { type: 'Bug', priority: 'High', updated: now - 2 * DAY, reporter: 'Ana Ruiz', labels: ['cart', 'checkout'], created: now - 9 * DAY,
      description: 'When a visitor signs in, the cart is empty.\n\n**Steps**\n1. Put two items in the cart\n2. Sign in\n\nExpected: both items are still there. See `cart/merge.js`.',
      comments: [{ author: 'Ana Ruiz', at: now - 3 * DAY, text: 'It also happens on the phone.' }, { author: 'Sam Lee', at: now - 2 * DAY, text: 'I can see it: the session cart is not merged.' }] }),
    ticket('SHOP-15', 'Show the delivery date on the order page', 'In Progress', 'doing', { type: 'Story', priority: 'Medium', assignee: 'Kim Park', updated: now - 26 * HOUR }),
    ticket('SHOP-7', 'Prices show the wrong currency in the basket', 'To Do', 'todo', { type: 'Bug', priority: 'Highest', updated: now - 11 * HOUR }),
    ticket('SHOP-9', 'Add a gift message to an order', 'To Do', 'todo', { type: 'Story', priority: 'Low', assignee: '', updated: now - 3 * DAY }),
    ticket('SHOP-21', 'Write the help text for returns', 'To Do', 'todo', { priority: 'Lowest', assignee: 'Ana Ruiz', updated: now - 40 * DAY }),
    ticket('SHOP-3', 'Update the footer links', 'Done', 'done', { priority: 'Low', updated: now - 12 * DAY }),
  ];
}

const TITLES = [
  'The cart loses items after sign-in', 'Prices show the wrong currency in the basket', 'Add a gift message to an order', 'Show the delivery date on the order page',
  'Search finds nothing for words with an accent', 'The invoice PDF cuts off long product names at the right edge of the page', 'Let a customer change the delivery address before the parcel ships',
  'Speed up the product list', 'Coupon codes are case sensitive', 'Add Apple Pay', 'The stock count is wrong after a return', 'Email for an abandoned cart',
  'Update the footer links', 'Order history: load more than 20 orders', 'Image upload fails for files above 5 MB', 'Password reset link ends too early',
  'Write the help text for returns', 'Move the tax rules into the settings', 'Wishlist for signed-in customers', 'The checkout button is hidden on small phones',
  'Round prices the same way everywhere', 'New filter: only items in stock', 'Translate the order emails to Spanish', 'Remove the old payment page',
  'Product page: show related items', 'Clean up the test data of the shop', 'Guest checkout without an account', 'Sort reviews by date',
  'A deleted product still shows in the search', 'Add the VAT number to business invoices', 'Rate limit for the sign-in form', 'Show a clear message when a card is declined',
  'Upgrade the database driver', 'Weekly sales report as CSV', 'Barcode scanner for the warehouse app', 'Split one order into two parcels',
  'Cookie banner covers the cart button', 'Remember the chosen language', 'Bulk edit of prices', 'Free delivery above a set amount',
];
const PEOPLE = ['Sam Lee', 'Ana Ruiz', 'Kim Park', 'Joe Brown', 'Mia Chen', ''];
const KINDS = ['Bug', 'Task', 'Story', 'Task', 'Bug', 'Story', 'Epic', 'Sub-task'], URGENCY = ['High', 'Medium', 'Low', 'Medium', 'Highest', 'Medium', 'Lowest'];
/** A full board: 40 tickets in 8 statuses, as a team with a long workflow has it. */
function board(now = Date.now()) {
  const statuses = [['To Do', 'todo', 9], ['Backlog', 'todo', 6], ['Selected for Development', 'todo', 3], ['In Progress', 'doing', 7], ['In Review', 'doing', 5], ['Ready for QA', 'doing', 3], ['Blocked', 'other', 2], ['Done', 'done', 5]];
  const out = [];
  for (const [status, category, n] of statuses) {
    for (let i = 0; i < n; i++) {
      const at = out.length;
      out.push(ticket(`SHOP-${101 + ((at * 7) % 40)}`, TITLES[at % TITLES.length], status, category,
        { type: KINDS[at % KINDS.length], priority: URGENCY[at % URGENCY.length], assignee: PEOPLE[(at * 5) % PEOPLE.length], updated: now - (3 + at * at * 11) * MIN }));
    }
  }
  return out;
}
/** A ticket with a long description and many comments. */
function long(now = Date.now()) {
  const description = ['Customers tell us that the cart is empty after they sign in. It happens when they put items in the cart first and sign in at the checkout.',
    '', '## What happens', '1. Open the shop without signing in', '2. Put two items in the cart', '3. Go to the checkout and sign in', '4. The cart is empty', '',
    '## What should happen', 'Both items are still in the cart. When the account already has a cart from another device, the two carts are **merged**: the same item counts once, with the higher number.',
    '', '## Notes', '- The session cart is kept in `cart/session.js`, the account cart in `cart/account.js`.', '- `mergeCarts()` in `cart/merge.js` is called, but too early: the account is not loaded yet.',
    '- It does not happen with the "remember me" cookie.', '', '```', 'POST /api/sign-in', '  -> 200 { account: 4417 }', 'GET /api/cart', '  -> 200 { items: [] }      <- should have 2 items', '```', '',
    '| Browser | Phone | Happens |', '| --- | --- | --- |', '| Chrome | no | yes |', '| Safari | yes | yes |', '| Firefox | no | sometimes |', '',
    'This costs us orders every day: about 3 of 100 carts are lost at this step, says the report of last week. Please look at it before the sale starts.',
    '', 'The support team has a list of the customers who wrote in. It is linked in the first comment.'].join('\n');
  const said = ['It also happens on the phone, with Safari.', 'I can see it here: the session cart is not merged when the account loads late.', 'Is this the same as SHOP-88? That one was closed last month.',
    'No, SHOP-88 was about guests. This one is about the moment of the sign-in.', 'I added the list of customers who wrote to us:\n- 14 this week\n- 9 the week before', 'Can we get this into the next release? The sale starts on Friday.',
    'I have a first fix on the branch `fix/SHOP-12-cart-merge`. It waits for the account before it merges.', 'The fix works for me in Chrome. Safari on the phone still loses the second item.'];
  return ticket('SHOP-12', 'The cart loses items after sign-in', 'In Progress', 'doing', { type: 'Bug', priority: 'High', updated: now - 2 * HOUR, reporter: 'Ana Ruiz', created: now - 9 * DAY,
    labels: ['cart', 'checkout', 'customer-report', 'sale'], description, commentsTotal: 8,
    comments: said.map((text, i) => ({ author: PEOPLE[[1, 0, 2, 1, 4, 3, 0, 2][i]], at: now - (8 - i) * DAY + i * 37 * MIN, text })) });
}

module.exports = { fakeJira, ticket, few, board, long, columns, briefOf, SITE, FILTERS, STEPS, NOTES, PROMPT };
