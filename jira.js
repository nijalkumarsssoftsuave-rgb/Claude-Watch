'use strict';
/*
 * jira.js: the Jira tickets for the tab "Jira".
 *
 * Claude Watch never talks to Jira and keeps no password or token for it. Your own Claude Code reads the tickets through its
 * Jira connector (the official Atlassian one): a hidden Claude Code runs while a page shows the tab (claude-line.js), and it is
 * asked for a tool of the connector directly. No model is asked, so it costs no tokens.
 *
 * Jira is only read. gate() is the one place that says whether a tool may be called: only the four read tools of the table
 * TOOLS, only when the connector lists them, and never one that is marked as writing. call() is the one place that sends a call,
 * and it takes the name from that table. Every argument is made in this file. The only free text from the page is the search
 * text (JQL), and it goes only into the argument "jql".
 *
 * What a connector says about itself can hold secrets (its "config"). serversIn() takes the names, the states and what the gate
 * says, and nothing else: so nothing else can reach the page, the file or a log line.
 *
 * Ticket text is written by other people. It is data: it is cut, cleaned of control characters and passed on as text.
 * data/jira.json remembers the choice (Claude folder, connector, site), the search and the last tickets.
 */
const fs = require('node:fs');
const path = require('node:path');
const core = require('./core.js');
const { Line } = require('./claude-line.js');
const { findPrograms } = require('./ask-claude.js');

const { MIN } = core;
const IDLE = 3 * MIN;                  // so long after the last look of a page the hidden Claude is closed
const WATCH = 5000;                    // how often it is checked whether a page still looks
const AGE = 2 * MIN;                   // older tickets are read again while a page looks
const SOON = 10_000;                   // refresh() does not read more often than this
const POLL = 500;                      // between two questions about the connectors, while they start
const SETTLE = 45_000;                 // the longest wait for the connectors of one Claude folder
const AT_LEAST = 10_000;               // "there is none here" is not said earlier: the connectors show up one after the other
const SURE = 5000;                     // so long a look at the connector in use counts
const ASK = 30_000, INIT = 20_000;     // the longest wait for one answer, and for the first one
const PATIENCE = 20_000;               // set() and ticket() wait this long at most for work that is on its way
const RESTARTS = 3, WITHIN = 5 * MIN;  // so often the hidden Claude may start again after it ended by itself
const MOST = 500;                      // tickets on the board
const PAGE = 100, PAGE_OLD = 50;       // tickets in one answer: fewer for the connectors with big answers
const PAGES = 40;                      // answers for one search at most, whatever Jira says
const MARK = 5000;                     // the longest mark for the next answer that is passed on
const KEPT = 60_000;                   // a ticket is not asked for again within this time
const TITLE = 300, NAME = 80, WORDS = 300, JQL = 2000;                  // the most signs of a title, a name, the words of a failure, a search
const LONG = 20_000, COMMENT = 4000, COMMENTS = 30;                     // a description, a comment, and how many comments a ticket shows
const BRIEF_LONG = 12_000, BRIEF_COMMENT = 1500, BRIEF_COMMENTS = 15;   // the same for the text that Claude gets
const CUT = '… (cut)';                 // stands where a text was cut

/** The only tools that are ever called. All four only read. */
const TOOLS = Object.freeze({ sites: 'getAccessibleAtlassianResources', search: 'searchJiraIssuesUsingJql', ticket: 'getJiraIssue', comments: 'listJiraIssueComments' });
/** The only arguments that a call may have. */
const ARGS = Object.freeze({ sites: [], search: ['cloudId', 'jql', 'maxResults', 'fields', 'nextPageToken'], ticket: ['cloudId', 'issueIdOrKey', 'fields', 'responseContentFormat'], comments: ['cloudId', 'issueIdOrKey'] });
const NEEDED = ['sites', 'search', 'ticket'];      // a connector without these three cannot be used. "comments" tells the new kind from the old one
const SEARCH_FIELDS = ['summary', 'status', 'issuetype', 'priority', 'assignee', 'updated'];        // never "comment": it brings the comments of every ticket
const TICKET_FIELDS = ['summary', 'description', 'status', 'issuetype', 'priority', 'assignee', 'reporter', 'labels', 'created', 'updated', 'comment'];
const KEY = /^[A-Za-z][A-Za-z0-9_]{0,30}-\d{1,9}$/;        // what the key of a ticket looks like
const SITE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;          // what the id of a site looks like
const LIKE_JIRA = /atlassian|jira/i;
const STATES = ['pending', 'connected', 'needs-auth', 'failed', 'disabled'];
const FROM = ['plugin', 'added in Claude Code', 'from a repo', 'claude.ai'];          // where a connector comes from, the best first
const CATEGORIES = ['todo', 'doing', 'other', 'done'];                                // the order of the columns

/** The searches of the page. All of them have the newest first, so the 500 that are read are the ones that changed last. "own" is your own search text. */
const FILTERS = new Map([
  ['mine', { name: 'Mine, not done', jql: 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC' }],
  ['mine-all', { name: 'Mine, also done', jql: 'assignee = currentUser() ORDER BY updated DESC' }],
  ['open', { name: 'Everything not done', jql: 'statusCategory != Done ORDER BY updated DESC' }],
  ['own', { name: 'My own search', jql: '' }],
]);

const NONE_STEPS = ['Open a terminal and type: claude mcp add --scope user --transport http atlassian https://mcp.atlassian.com/v2/mcp',
  'Type: claude   and in Claude type /mcp, choose atlassian and sign in with your Atlassian account.',
  'Come back here and click Try again.'];
const OLD = 'This Claude Code is too old to read Jira for Claude Watch.';
const OLD_STEPS = ['Update Claude Code: type claude update in a terminal.'];
const NO_CLAUDE = 'Claude Code was not found on this computer.';
const NO_CLAUDE_STEPS = ['Install Claude Code and sign in: https://claude.com/claude-code', 'Come back here and click Try again.'];
const NOT_READY = 'Jira is not ready yet. Try again in a moment.';
const LOST = 'The Jira connector lost its connection.';
const SLOW = 'Jira did not answer in time.';
const ENDED = 'Claude Code ended. Try again in a moment.';
const ODD = 'Jira gave an answer that Claude Watch does not understand.';

// ---------------------------------------------------------------- small things

/** An error for the page: a short code, and plain words. */
const fail = (code, message, more) => Object.assign(new Error(message), { code }, more);
const str = value => (typeof value === 'string' ? value : '');
const isDir = dir => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };
const samePlace = (a, b) => typeof a === 'string' && typeof b === 'string' && core.pathKey(a) === core.pathKey(b);
const pause = ms => new Promise(done => { setTimeout(done, ms).unref(); });
/** Waits for `work`, but not longer than `ms`. The work goes on by itself after that. */
const within = (work, ms) => new Promise(done => {
  const timer = setTimeout(done, ms), end = () => { clearTimeout(timer); done(); };
  timer.unref();
  Promise.resolve(work).then(end, end);
});

/** The first n signs. A sign that takes two places, like an emoji, is not cut in the middle. */
const chop = (s, n) => s.slice(0, /[\ud800-\udbff]/.test(s[n - 1]) ? n - 1 : n);
/** One line of n signs at most, without control characters: a title, a name, the words of a failure. */
function flat(value, n) {
  const s = str(value).replace(/[\s\p{Cc}\u2028\u2029]+/gu, ' ').trim();
  return s.length > n ? `${chop(s, n - 1).trimEnd()}…` : s;
}
/** Text with its lines and tabs, without the other control characters. */
const tidy = value => str(value).replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();
/** At most n signs of a text. Where it was cut, it says so. */
const cutAt = (s, n) => (s.length > n ? `${chop(s, n).trimEnd()}${CUT}` : s);

/**
 * "2026-12-30T10:15+0530" and "2026-12-30T10:15:00.000+0530" in milliseconds: the two ways the connectors write a time.
 * Read here, because not every Date.parse takes the first one. 0 for anything else.
 */
function timeOf(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
  const m = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:[.,](\d{1,9}))?)?\s?(Z|[+-]\d\d(?::?\d\d)?)?$/i.exec(str(value).trim());
  if (!m) return 0;
  const [year, month, day, hour, minute, second, zoneHour, zoneMinute] = [m[1], m[2], m[3], m[4], m[5], m[6] || 0, (m[8] || '').slice(1, 3), (m[8] || '').replace(':', '').slice(3, 5)].map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59 || zoneHour > 14 || zoneMinute > 59) return 0;
  const utc = Date.UTC(year, month - 1, day, hour, minute, second, Number((m[7] || '').padEnd(3, '0').slice(0, 3)));
  if (new Date(utc).getUTCDate() !== day) return 0;                             // such as the 31st of a month with 30 days
  const t = utc - (str(m[8])[0] === '-' ? -1 : 1) * (zoneHour * 60 + zoneMinute) * MIN;
  return t > 0 ? t : 0;
}
/** The day of a time as 2026-12-30, on the clock of this computer. */
function dayOf(ms) {
  const d = new Date(ms), two = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** An address for a link: only plain https, without a name or a password in it. Anything else is ''. */
function linkOf(value) {
  if (typeof value !== 'string' || value.length > 1000 || !/^https:\/\//i.test(value) || /[\s\p{Cc}]/u.test(value)) return '';
  let url;
  try { url = new URL(value); } catch { return ''; }
  return url.protocol === 'https:' && url.hostname && !url.username && !url.password && !/["<>\s]/.test(url.href) ? url.href : '';
}
/** The start of the address of a site: "https://example.atlassian.net". */
const originOf = value => { const href = linkOf(value); return href ? new URL(href).origin : ''; };
const hostOf = value => { const href = linkOf(value); return href ? new URL(href).host : ''; };

/** The text of a description or of a comment. On some setups it is an object (Atlassian Document Format): then the text of its text nodes. */
function wordsOf(value) {
  if (typeof value === 'string') return value;
  const out = [];
  let size = 0;
  const walk = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 60 || size > 4 * LONG) return;
    if (Array.isArray(node)) { for (const one of node) walk(one, depth + 1); return; }
    const said = typeof node.text === 'string' ? node.text : node.type === 'hardBreak' ? '\n' : node.type === 'mention' || node.type === 'emoji' ? str(Object(node.attrs).text) : '';
    if (said) { out.push(said); size += said.length; }
    walk(node.content, depth + 1);
    if (typeof node.type === 'string' && /^(paragraph|heading|listItem|codeBlock|blockquote|tableRow|rule|panel|mediaSingle)$/.test(node.type)) out.push('\n');
  };
  walk(value, 0);
  return out.join('').replace(/\n{3,}/g, '\n\n');
}

// ---------------------------------------------------------------- the gate, and what the connectors say

/** What a tool says about itself. reads: true "only reads", false "writes", undefined when it says nothing. destroys: it says that it can destroy. */
function marksOf(tool) {
  const said = tool && typeof tool === 'object' && tool.annotations && typeof tool.annotations === 'object' ? tool.annotations : {};
  const reads = said.readOnly !== undefined ? said.readOnly : said.readOnlyHint;
  return { reads: reads === undefined ? undefined : reads === true, destroys: said.destructive === true || said.destructiveHint === true };
}

/**
 * The gate. May the tool `what` of a connector with these tools be called? Only a tool of the table TOOLS, only when the
 * connector lists it under exactly that name, and never one that is marked as writing: it must say "only reads", or no tool
 * of this connector says anything about reading at all.
 */
function gate(tools, what) {
  if (typeof what !== 'string' || !Object.hasOwn(TOOLS, what) || !Array.isArray(tools)) return false;
  const named = tools.filter(tool => tool && typeof tool === 'object' && tool.name === TOOLS[what]);
  if (named.length !== 1) return false;
  const mine = marksOf(named[0]);
  if (mine.destroys || mine.reads === false) return false;
  return mine.reads === true || tools.every(tool => marksOf(tool).reads === undefined);
}

/** The id of a connector in the names of its tools: "plugin:atlassian:atlassian" has the tool mcp__plugin_atlassian_atlassian__getJiraIssue. */
function idOf(name) {
  const id = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  return name.startsWith('claude.ai ') ? id.replace(/_+/g, '_').replace(/^_|_$/g, '') : id;        // Claude writes one "_" for several in the names of claude.ai
}

/** Where a connector comes from, in the words of the page. */
function fromOf(server) {
  const said = [server.source, server.scope, server.transport].map(x => str(x).toLowerCase());
  if (server.name.startsWith('plugin:') || said[0] === 'plugin') return 'plugin';
  if (server.name.startsWith('claude.ai ') || said.some(x => x.startsWith('claudeai'))) return 'claude.ai';
  return said.includes('project') ? 'from a repo' : 'added in Claude Code';
}

/**
 * What Claude answers to "mcp_status", with only what may leave this function: the name of each connector, its state, where
 * it comes from, and which of the four read tools the gate lets through. Its "config" and everything else stay behind.
 */
function serversIn(response) {
  const list = Object(response).mcpServers, out = [], count = new Map();
  for (const server of Array.isArray(list) ? list.slice(0, 1000) : []) {
    const name = server && typeof server === 'object' ? str(server.name) : '';
    if (!name || name.length > 200 || /\p{Cc}/u.test(name)) continue;
    const id = idOf(name), status = STATES.includes(server.status) ? server.status : 'pending';
    count.set(id, (count.get(id) || 0) + 1);
    out.push({ name, id, status, from: fromOf({ name, source: server.source, scope: server.scope, transport: server.transport }), can: status === 'connected' ? Object.keys(TOOLS).filter(what => gate(server.tools, what)) : [] });
  }
  // Two connectors with the same id, or an id that the name of a tool cannot carry: nobody could say which tool a call reaches. So none is called.
  for (const server of out) if (count.get(server.id) > 1 || !/^[a-zA-Z0-9-]+(?:_[a-zA-Z0-9-]+)*$/.test(server.id)) server.can = [];
  return out;
}

const isUsable = server => server.status === 'connected' && NEEDED.every(what => server.can.includes(what));
/** The usable connectors, the best first: one that also lists the comments, then by where it comes from, then by name. */
const ranked = servers => servers.filter(isUsable).sort((a, b) => b.can.includes('comments') - a.can.includes('comments') || FROM.indexOf(a.from) - FROM.indexOf(b.from) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

/** The name of a connector on the page: "plugin:atlassian:atlassian" is "atlassian", "claude.ai Atlassian" is "Atlassian". */
function shownName(name) {
  const plugin = /^plugin:([^:]+):(.+)$/s.exec(name);
  return flat(plugin ? (plugin[1] === plugin[2] ? plugin[1] : `${plugin[1]}: ${plugin[2]}`) : name.startsWith('claude.ai ') ? name.slice(10) : name, NAME) || 'Jira';
}

// ---------------------------------------------------------------- what the tools answer

/** The data in the answer of a tool, in every way it can come: an object beside the text, JSON in a list of text parts, or JSON in one text. */
function answersIn(response) {
  const r = Object(response), out = [];
  if (r.structuredContent && typeof r.structuredContent === 'object') out.push(r.structuredContent);
  for (const text of textsIn(r)) try { const data = JSON.parse(text); if (data && typeof data === 'object') out.push(data); } catch { /* words, not data */ }
  return out;
}
const textsIn = r => (Array.isArray(r.content) ? r.content.filter(part => part && part.type === 'text' && typeof part.text === 'string').map(part => part.text) : typeof r.content === 'string' ? [r.content] : []);
/** What `pick` finds in the first answer that has it. */
function first(answers, pick) {
  for (const data of answers) { const found = pick(data); if (found) return found; }
  return null;
}

/** An address in the words of a failure is cut to the name of its computer: the rest of it could carry a key. */
const hosts = s => s.replace(/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s"'<>()[\]{}]+/gi, link => { try { return new URL(link).host || '…'; } catch { return '…'; } });

/** What Claude says about a call that failed: Jira's own words when there are some, the status number, and whether the connector is not connected. */
function failureOf(value) {
  const whole = str(value), json = s => { try { const data = JSON.parse(s); return data && typeof data === 'object' ? data : null; } catch { return null; } };
  const outer = json(whole), status = outer && Number.isInteger(outer.statusCode) ? outer.statusCode : 0;
  let said = outer ? str(outer.message) : whole;                                                  // the message in the data, or the plain text
  // Jira's own answer can stand inside: Failed to search issues: Bad Request. {"errorMessages":["…"],"errors":{}}
  const where = said || whole, at = where.indexOf('{'), inner = at >= 0 ? json(where.slice(at)) : null;
  const own = inner ? [...(Array.isArray(inner.errorMessages) ? inner.errorMessages : []), ...(inner.errors && typeof inner.errors === 'object' ? Object.values(inner.errors) : [])].filter(x => typeof x === 'string' && x.trim()) : [];
  if (own.length) said = own.join(' ');
  return { words: flat(hosts(said), WORDS), status, lost: !outer && /\bnot connected\b|\bconnection closed\b/i.test(whole.slice(0, 300)), old: /^Unsupported control request/i.test(whole) };
}

/** The sites in an answer, in both shapes: [{ id, url, jira }]. null when it is not an answer about sites. */
function sitesOf(data) {
  const d = Object(data), list = Array.isArray(data) ? data : Array.isArray(Object(d.data).resources) ? d.data.resources : Array.isArray(d.resources) ? d.resources : null;
  if (!list) return null;
  const many = value => (Array.isArray(value) ? value : []);
  return list.map(site => {
    const s = Object(site);
    return { id: str(s.cloudId) || str(s.id), url: originOf(s.url), jira: many(s.products).some(p => str(Object(p).id).toLowerCase() === 'jira') || many(s.scopes).some(x => /jira/i.test(str(x))) };
  }).filter(site => SITE.test(site.id));
}

/** The tickets in one answer of a search and the mark for the next ones, in both shapes. null when it is not the answer of a search. */
function pageOf(data) {
  const d = Object(data), a = Object(d.data), b = Object(d.issues);
  if (Array.isArray(a.issues)) return { issues: a.issues, next: a.isLast === true ? '' : str(a.nextPageToken) };
  if (Array.isArray(b.nodes)) return { issues: b.nodes, next: Object(b.pageInfo).hasNextPage === false ? '' : str(Object(b.pageInfo).endCursor) };
  return Array.isArray(d.issues) ? { issues: d.issues, next: d.isLast === true ? '' : str(d.nextPageToken) } : null;
}

/** The one ticket in an answer of getJiraIssue, in both shapes. */
function issueOf(data) {
  const d = Object(data), a = Object(d.data), nodes = Object(d.issues).nodes, has = x => !!x.fields && typeof x.fields === 'object';
  return has(a) ? a : Array.isArray(nodes) && nodes.length && has(Object(nodes[0])) ? nodes[0] : has(d) ? d : null;
}

/** The comments in an answer of listJiraIssueComments, or the ones inside a ticket: { comments: [...], total }. */
function commentBoxOf(data) {
  const d = Object(data), a = Object(d.data);
  return Array.isArray(a.comments) ? a : Array.isArray(d.comments) ? d : null;
}

/** The kind of a status: by the key of its category when it has one, else by the English name. */
function categoryOf(status) {
  const c = Object(Object(status).statusCategory), key = str(c.key).toLowerCase(), name = str(c.name).toLowerCase().replace(/\s+/g, ' ').trim();
  if (key) return key === 'new' ? 'todo' : key === 'indeterminate' ? 'doing' : key === 'done' ? 'done' : 'other';
  return name === 'to do' ? 'todo' : name === 'in progress' ? 'doing' : name === 'done' ? 'done' : 'other';
}

/** One ticket for the board, with only what the page shows. null when it has no proper key. `site` is the start of the address of its site. */
function ticketOf(issue, site) {
  const i = Object(issue), f = Object(i.fields), key = str(i.key), status = Object(f.status);
  if (!KEY.test(key)) return null;
  return { key, title: flat(f.summary, TITLE), status: flat(status.name, NAME) || 'No status', category: categoryOf(status), type: flat(Object(f.issuetype).name, NAME), priority: flat(Object(f.priority).name, NAME),
    assignee: flat(Object(f.assignee).displayName, NAME), updated: timeOf(f.updated), url: linkOf(i.webUrl) || (site ? `${site}/browse/${key}` : '') };
}

/** The last comments of a ticket, the oldest first, and how many it has. */
function commentsOf(box) {
  const b = Object(box), all = (Array.isArray(b.comments) ? b.comments : []).map(c => {
    const o = Object(c);
    return { author: flat(Object(o.author).displayName, NAME), at: timeOf(o.created), text: cutAt(tidy(wordsOf(o.body)), COMMENT) };
  }).sort((x, y) => x.at - y.at);
  return { comments: all.slice(-COMMENTS), total: Math.max(all.length, Number.isInteger(b.total) && b.total > 0 ? b.total : 0) };
}

/** The board: one column for each status. To do first, then in progress, the others, done; in each of them the biggest column first. The newest ticket is on top. */
function columnsOf(tickets) {
  const by = new Map();
  for (const t of [...tickets].sort((a, b) => b.updated - a.updated || a.key.localeCompare(b.key, 'en', { numeric: true }))) {
    if (!by.has(t.status)) by.set(t.status, { status: t.status, category: t.category, tickets: [] });
    by.get(t.status).tickets.push({ key: t.key, title: t.title, type: t.type, priority: t.priority, assignee: t.assignee, updated: t.updated, url: t.url });
  }
  return [...by.values()].sort((a, b) => CATEGORIES.indexOf(a.category) - CATEGORIES.indexOf(b.category) || b.tickets.length - a.tickets.length || a.status.localeCompare(b.status, 'en'));
}

/** Signs that nobody sees. With one of them inside, "</ticket" would look the same to a reader and still not be found. */
const UNSEEN = '[\\p{Cf}\\p{Mn}\\p{Me}\\u115f\\u1160\\u3164\\uffa0]*';
const CLOSES = new RegExp(`<(?=${UNSEEN}/${[...'ticket'].map(sign => UNSEEN + sign).join('')})`, 'giu');
/** The letters that no screen shows (the "tag" block of Unicode): words in them would reach Claude without you seeing them. */
const HIDDEN = /[\u{e0000}-\u{e007f}]/gu;

/**
 * A ticket as one block of text for a prompt. The page shows it before a session starts. Other people wrote the ticket, so
 * the text cannot close the block: "</ticket" inside it becomes "< /ticket". The description and the comments are cut.
 */
function briefOf(ticket) {
  const t = Object(ticket), open = s => s.replace(HIDDEN, '').replace(CLOSES, '< ');
  const one = (value, n) => open(flat(value, n)), many = (value, n) => cutAt(open(tidy(value)).trim(), n);
  const facts = [['Status', t.status], ['Type', t.type], ['Priority', t.priority], ['Assignee', t.assignee || 'nobody']].filter(([, value]) => one(value, NAME));
  const labels = (Array.isArray(t.labels) ? t.labels : []).map(l => one(l, NAME)).filter(Boolean), comments = (Array.isArray(t.comments) ? t.comments : []).slice(-BRIEF_COMMENTS);
  const lines = [`<ticket key="${KEY.test(t.key) ? t.key : ''}" url="${linkOf(t.url)}">`, `Title: ${one(t.title, TITLE)}`, facts.map(([name, value]) => `${name}: ${one(value, NAME)}`).join(' · ')];
  if (labels.length) lines.push(`Labels: ${labels.join(', ')}`);
  lines.push('', 'Description:', many(t.description, BRIEF_LONG) || '(none)', '');
  if (comments.length) lines.push(`Comments (${comments.length} of ${Math.max(comments.length, Number.isInteger(t.commentsTotal) ? t.commentsTotal : 0)}, oldest first):`);
  else lines.push('Comments: none');
  for (const c of comments) lines.push(`[${[Object(c).at > 0 ? dayOf(c.at) : '', one(Object(c).author, NAME) || 'Somebody'].filter(Boolean).join(' ')}] ${many(Object(c).text, BRIEF_COMMENT)}`);
  return [...lines, '</ticket>'].join('\n');
}

/**
 * Are these the arguments that this tool may get? Only the names that jira.js itself uses, each with a value of the form it
 * makes: the id of a site, the key of a ticket, a search text of the right length, its own lists of fields.
 */
function fits(what, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !Object.keys(args).every(name => ARGS[what].includes(name))) return false;
  if (what === 'sites') return true;
  if (!SITE.test(str(args.cloudId))) return false;
  const just = (value, names) => Array.isArray(value) && value.length === names.length && value.every((name, i) => name === names[i]);
  if (what === 'search') {
    return typeof args.jql === 'string' && args.jql.length > 0 && args.jql.length <= JQL && (args.maxResults === PAGE || args.maxResults === PAGE_OLD) && just(args.fields, SEARCH_FIELDS)
      && (args.nextPageToken === undefined || (typeof args.nextPageToken === 'string' && args.nextPageToken.length > 0 && args.nextPageToken.length <= MARK));
  }
  if (!KEY.test(str(args.issueIdOrKey))) return false;
  if (what === 'comments' || args.fields === undefined) return Object.keys(args).length === 2;
  return just(args.fields, TICKET_FIELDS) && args.responseContentFormat === 'markdown';
}

/** A ticket from the file, checked like a new one. */
function ticketFrom(saved) {
  const t = Object(saved);
  if (!KEY.test(str(t.key))) return null;
  return { key: t.key, title: flat(t.title, TITLE), status: flat(t.status, NAME) || 'No status', category: CATEGORIES.includes(t.category) ? t.category : 'other', type: flat(t.type, NAME), priority: flat(t.priority, NAME),
    assignee: flat(t.assignee, NAME), updated: typeof t.updated === 'number' ? timeOf(t.updated) : 0, url: linkOf(t.url) };
}

// ---------------------------------------------------------------- the reader

class Jira {
  /**
   * dataDir is the folder of jira.json. folders() gives the Claude folders of this computer and root() the folder you follow.
   * log gets a short line when something happened. The rest is for the tests: home (whose Claude folders are your own), now
   * (the clock), programs and start (a pretend Claude Code), wait (a pause) and limit (the longest wait for one answer).
   */
  constructor({ dataDir, folders = () => [], root = () => '', log = () => {}, home, now = Date.now, programs, start, wait = pause, limit = ASK }) {
    Object.assign(this, { dataDir, folders, root, log, home, now, programs, start, wait, limit });
    this.file = path.join(dataDir, 'jira.json');
    this.state = 'off';                // what view() says: see there
    this.note = '';
    this.steps = [];
    this.line = null;                  // the hidden Claude in use
    this.lines = new Set();            // every hidden Claude that still lives, also one that is on its way out
    this.place = null;                 // { folder, dir }: the Claude folder of the hidden Claude in use
    this.run = {};                     // stands for the work since the last start. A new one makes every answer that is still on its way an old one
    this.conn = null;                  // the connector in use: { name, id, status, from, can }
    this.usable = [];                  // every connector of that Claude folder that can be used, the best first
    this.site = null;                  // the site in use: { id, url }
    this.checked = -Infinity;          // when the connector in use was looked at last
    this.saved = { folder: null, connector: null, site: null };         // the choice, as the file remembers it
    this.filter = 'mine';
    this.jql = '';                     // your own search text
    this.turn = 0;                     // goes up when the search changes: tickets of the search before are thrown away
    this.tickets = [];                 // the last tickets: { key, title, status, category, type, priority, assignee, updated, url }
    this.board = [];                   // the same tickets in columns
    this.from = '';                    // the id of the site that they come from
    this.at = 0;                       // when they were read
    this.capped = false;
    this.problem = '';
    this.tried = -Infinity;            // when the last read ended, also one that failed
    this.fresh = false;                // refresh() was called, and no read has started since
    this.reading = null;               // the read that is on its way
    this.looked = -Infinity;           // the last time that a page asked for something
    this.relooked = -Infinity;         // the last time the connectors were looked at again after a lost connection
    this.falls = [];                   // when the hidden Claude ended by itself
    this.cache = new Map();            // the key of a ticket -> { at, value }: its details, kept for a minute
    this.waiting = new Set();          // who waits for the end of a start
    this.print = '';                   // the file as it was written last
    this.stuck = false;                // a file that cannot be used is still in the way: nothing is written over it
    this.unsaved = false;              // the last try to write the file failed, and the log has said so
    this.closed = false;
    this.load();
  }

  // -------------------------------------------------------------- the file

  /** Reads the file. One that cannot be used is kept under another name, never deleted, and a new one starts. */
  load() {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (e) {
      if (e.code !== 'ENOENT') this.aside('the file jira.json could not be read, so Jira starts new.');           // ENOENT: there is none yet
      return;
    }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) { this.aside('the file jira.json could not be used, so Jira starts new.'); return; }
    const c = Object(saved.connector), s = Object(saved.site), t = Object(saved.tickets), jql = str(saved.jql).replace(/[\p{Cc}\u2028\u2029]/gu, ' ').trim(), list = new Map();
    const folder = typeof saved.folder === 'string' && saved.folder && saved.folder.length <= 2000 ? saved.folder : null;
    const connector = typeof c.name === 'string' && c.name && c.name.length <= 200 && !/\p{Cc}/u.test(c.name) ? { name: c.name, from: FROM.includes(c.from) ? c.from : 'added in Claude Code' } : null;
    // A connector belongs to its Claude folder: one without the other is no choice.
    this.saved = { folder: connector ? folder : null, connector: folder === null ? null : connector, site: SITE.test(str(s.id)) ? { id: s.id, url: originOf(s.url) } : null };
    this.jql = jql.length <= JQL ? jql : '';
    this.filter = FILTERS.has(saved.filter) && (saved.filter !== 'own' || this.jql) ? saved.filter : 'mine';
    for (const one of Array.isArray(t.list) ? t.list : []) {
      const ticket = ticketFrom(one);
      if (ticket && list.size < MOST && !list.has(ticket.key)) list.set(ticket.key, ticket);
    }
    Object.assign(this, { tickets: [...list.values()], at: Number.isFinite(t.at) && t.at > 0 ? t.at : 0, capped: t.capped === true, from: SITE.test(str(t.site)) ? t.site : '' });
    this.board = columnsOf(this.tickets);
    this.print = this.text();
  }

  /** Moves the file out of the way, under a name that is free. false when that did not work: then nothing may be written over it. */
  aside(why) {
    try {
      if (fs.existsSync(this.file)) {
        const base = `${this.file}.damaged-${this.now()}`;
        let name = base;
        for (let i = 2; fs.existsSync(name); i++) name = `${base}-${i}`;                  // never over an older one
        fs.renameSync(this.file, name);
        this.say(`${why} The old file is kept as ${path.basename(name)}.`);
      }
      this.stuck = false;
    } catch (e) {
      if (!this.stuck) this.say(`${why} The old file could not be moved aside (${e.code || 'error'}), so nothing is saved for now.`);
      this.stuck = true;
    }
    return !this.stuck;
  }

  /** A line for the log. Never the text of a ticket, and of a connector only its name. */
  say(line) {
    try { this.log(`Jira: ${line}`); } catch { /* the log must not be in the way */ }
  }

  /** What the file holds: the choice, the search and the last tickets. */
  text() {
    return JSON.stringify({ ...this.saved, filter: this.filter, jql: this.jql, tickets: { at: this.at, capped: this.capped, site: this.from, list: this.tickets } });
  }

  /** Writes the file when something changed: first a new one beside it, then swap, so there is never half a file. Only you can read it. */
  save() {
    const text = this.text();
    if (text === this.print) return;
    try {
      if (this.stuck && !this.aside('the file jira.json could not be used.')) throw fail('EEXIST', 'The old file is in the way.');
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(`${this.file}.tmp`, 'w', 0o600);
      try {
        fs.fchmodSync(fd, 0o600);                                             // also when a leftover was there with other rights
        fs.writeFileSync(fd, text);
      } finally { fs.closeSync(fd); }
      fs.renameSync(`${this.file}.tmp`, this.file);
      Object.assign(this, { print: text, unsaved: false });
    } catch (e) {
      if (!this.unsaved) this.say(`the file jira.json could not be written (${e.code || 'error'}).`);          // said once, not at every try
      this.unsaved = true;
    }
  }

  // -------------------------------------------------------------- what the page asks for

  /**
   * The tab as it is now. Quick, and it also says "somebody looks": the first look starts the hidden Claude, and while pages
   * look the tickets are read again every two minutes. `here` is true for a page on this computer.
   * state: 'starting', 'ready', 'none' (no Jira connector), 'signin' (it needs a sign-in), 'noclaude' (no Claude Code here),
   * 'old' (it is too old), 'error' (something else) and 'off' (nothing runs: only after close()). `note` says more.
   */
  view(who) {
    this.seen();
    const search = FILTERS.get(this.filter), here = !!(who && who.here);
    return {
      state: this.state, note: this.note, steps: [...this.steps], source: this.source(),
      sources: here && this.usable.length > 1 ? this.usable.map(s => ({ id: s.name, name: shownName(s.name), from: s.from })) : [],
      filter: { id: this.filter, name: search.name, jql: this.filter === 'own' ? this.jql : search.jql },
      filters: [...FILTERS].map(([id, f]) => ({ id, name: f.name })),
      at: this.at, reading: !!this.reading, problem: this.problem, capped: this.capped, total: this.tickets.length, columns: this.board,
    };
  }

  /** The connector and the site that the tickets come from, as it was chosen last. null before there is a choice. */
  source() {
    const { folder, connector, site } = this.saved;
    return folder !== null && connector && site ? { id: connector.name, name: shownName(connector.name), from: connector.from, folder: path.basename(folder), site: hostOf(site.url) } : null;
  }

  /** Reads the tickets again soon: at once when the last read is ten seconds old, else at the first look after that. */
  refresh() {
    this.fresh = true;
    this.seen();
  }

  /**
   * A change from the page: { filter: 'mine' } or { filter: 'own', jql: '…' } is another search, { source: '<id>' } another
   * connector of the same Claude folder, { again: true } forgets the choice and looks for a connector again.
   * Throws an error with a code and plain words for anything else.
   */
  async set(body) {
    const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
    if (this.closed) throw fail('not-ready', NOT_READY);
    this.looked = this.now();
    if (b.again === true) return this.setAgain();
    if (typeof b.source === 'string') return this.setSource(b.source);
    if (typeof b.filter === 'string') return this.setFilter(b.filter, b.jql);
    throw fail('bad', 'Claude Watch does not know this request.');
  }

  /** Forgets the choice and looks for a connector again, in all your Claude folders. */
  setAgain() {
    this.run = {};
    this.shut();
    Object.assign(this, { saved: { folder: null, connector: null, site: null }, conn: null, usable: [], reading: null, falls: [], problem: '', relooked: -Infinity });
    this.cache.clear();
    this.save();
    this.become('off');
    this.seen();
  }

  /** Takes another usable connector of the same Claude folder, and reads its tickets. */
  async setSource(id) {
    const run = this.run;
    if (this.state !== 'ready' || !this.conn || !this.place) throw fail('not-ready', (this.state !== 'starting' && this.note) || NOT_READY);
    this.checked = -Infinity;
    try { await this.check(run); } catch (e) {                 // the connectors as they are right now
      this.react(run, e);
      throw e.code ? fail('not-ready', e.message) : e;
    }
    if (run !== this.run || !this.conn || !this.place) throw fail('not-ready', NOT_READY);
    const next = this.usable.find(s => s.name === id);
    if (!next) throw fail('bad', 'Claude Watch does not know this connector.');
    if (next.name === this.conn.name) return;
    const mine = this.run = {};
    this.reading = null;
    this.become('starting', 'Changing the connector…');
    this.take(this.place, this.usable, next.name);
    await this.finish(mine).catch(e => this.stopped(mine, e));
  }

  /** Another search. It is read at once. A wrong search text keeps the old tickets, and `problem` then has Jira's words. */
  async setFilter(id, jql) {
    if (!FILTERS.has(id)) throw fail('bad', 'Claude Watch does not know this search.');
    let own = this.jql;
    if (id === 'own') {
      if (jql !== undefined && typeof jql !== 'string') throw fail('bad', 'A search must be text.');
      if (typeof jql === 'string') own = jql.replace(/[\p{Cc}\u2028\u2029]/gu, ' ').trim();
      if (!own) throw fail('bad', 'Type a search text first.');
      if (own.length > JQL) throw fail('bad', `The search text is too long: ${JQL} signs at most.`);
    }
    Object.assign(this, { filter: id, jql: own, turn: this.turn + 1 });
    this.save();
    if (this.state === 'ready') await within(this.read(), PATIENCE);
  }

  /**
   * One ticket with its description and its comments: { key, title, status, category, type, priority, assignee, reporter,
   * labels, created, updated, url, description, comments: [{ author, at, text }], commentsTotal, at }. The last 30 comments,
   * the oldest first. Kept for a minute. Throws 'bad' (not a key), 'unknown' (Jira has none), 'not-ready' and others, in plain words.
   */
  async ticket(key) {
    if (typeof key !== 'string' || !KEY.test(key)) throw fail('bad', 'That is not the key of a ticket.');
    this.seen();
    await this.settled();
    if (this.state !== 'ready') throw fail('not-ready', (this.state !== 'starting' && this.note) || NOT_READY);
    const now = this.now(), have = this.cache.get(key);
    if (have && now >= have.at && now - have.at < KEPT) return have.value;
    const value = this.detail(this.run, key);
    for (const [k, v] of this.cache) if (now - v.at >= KEPT || now < v.at || this.cache.size >= 100) this.cache.delete(k);
    this.cache.set(key, { at: now, value });
    value.catch(() => { if ((this.cache.get(key) || {}).value === value) this.cache.delete(key); });      // a failure is not kept
    return value;
  }

  /** The ticket as one block of text for a prompt: see briefOf(). */
  async brief(key) {
    return briefOf(await this.ticket(key));
  }

  /** The process ids of every hidden Claude that still lives. The dashboard does not show them as sessions. */
  pids() {
    return [...this.lines].map(line => line.pid).filter(Boolean);
  }

  /** The Claude folder with the Jira connector, the way a hidden Claude is started for it: '' for the main one, else its path. null when none is chosen yet. */
  get folder() {
    const place = this.saved.folder === null ? null : this.own().find(p => samePlace(p.folder, this.saved.folder));
    return place ? place.dir : null;
  }

  /** Ends everything: the hidden Claude, and all work that is on its way. */
  close() {
    this.closed = true;
    this.run = {};
    for (const line of this.lines) line.close();
    Object.assign(this, { line: null, place: null, conn: null, usable: [], reading: null });
    this.become('off');
  }

  // -------------------------------------------------------------- the hidden Claude

  /** Your own Claude folders: [{ folder, dir }]. Those of other users of this computer are never used. */
  own() {
    let all = [];
    try { all = this.folders(); } catch { /* then there are none */ }
    return core.ownFolders((Array.isArray(all) ? all : []).filter(f => typeof f === 'string' && f), this.home);
  }

  /** Somebody looks. That starts the hidden Claude when nothing runs, and reads the tickets again when they are old. */
  seen() {
    this.looked = this.now();
    if (this.closed) return;
    if (this.state === 'off') this.begin();
    else if (this.state === 'ready' && !this.reading && this.due()) this.read();
  }

  /** Is it time to read the tickets again? */
  due() {
    const since = this.now() - this.tried;
    return since >= AGE || since < 0 || (this.fresh && since >= SOON);
  }

  /** A new state for the page. Who waits for the end of a start hears it. */
  become(state, note = '', steps = []) {
    Object.assign(this, { state, note, steps });
    if (state !== 'starting') for (const done of [...this.waiting]) done();
  }

  /** Waits for a start that is on its way, but not for long. */
  settled() {
    if (this.state !== 'starting') return Promise.resolve();
    return new Promise(done => {
      const end = () => { clearTimeout(timer); this.waiting.delete(end); done(); };
      const timer = setTimeout(end, PATIENCE);
      timer.unref();
      this.waiting.add(end);
    });
  }

  /** Stops work that belongs to an older start. */
  still(run) {
    if (run !== this.run) throw fail('stale', 'An older start.');
  }

  /** Starts the hidden Claude and looks for the Jira connector. */
  begin() {
    const run = this.run = {};
    this.reading = null;
    this.become('starting', 'Starting Claude Code to read Jira…');
    Promise.resolve().then(() => this.connect(run)).catch(e => this.stopped(run, e));
  }

  /**
   * Goes through your own Claude folders until one has a usable Jira connector: the remembered folder first, then the main
   * one, then the others. For each it starts a hidden Claude with your settings, so that the connectors of that folder start.
   * `first` is what the tab says while the first of them is asked, when that is not the usual words.
   */
  async connect(run, first = '') {
    this.still(run);
    const own = this.own(), kept = own.find(p => samePlace(p.folder, this.saved.folder));
    const order = [...new Set([kept, own.find(p => p.dir === ''), ...own].filter(Boolean))], told = [];
    if (!order.length && !(this.programs || findPrograms)().length) throw fail('no-claude', NO_CLAUDE);        // with a folder, open() finds that out
    for (const place of order) {
      this.still(run);
      this.note = (place === order[0] && first) || (order.length > 1 ? `Looking for a Jira connector in the Claude folder ${path.basename(place.folder)}…` : 'Waiting for the Jira connector of Claude Code…');
      let line = this.line;
      if (!line || !line.alive || !this.place || !samePlace(this.place.folder, place.folder)) {
        this.shut();
        line = this.open(place);
        const hello = await line.ask({ subtype: 'initialize' }, Math.min(INIT, this.limit));
        this.still(run);
        if (hello.subtype !== 'success') throw fail('old', OLD);
      }
      const usable = await this.look(run, line, place, told);
      if (usable.length) { this.take(place, usable); return this.finish(run); }
    }
    return this.none(told, own.length > 1);
  }

  /** Starts one hidden Claude for a Claude folder, in the folder you follow, so that the connectors of that project count too. */
  open(place) {
    let root = '';
    try { root = str(this.root()); } catch { /* then in the data folder */ }
    const line = new Line({ dir: place.dir, cwd: root && isDir(root) ? root : this.dataDir, args: ['--settings', JSON.stringify({ disableAllHooks: true })], env: { MAX_MCP_OUTPUT_TOKENS: '1000000' },
      programs: this.programs, start: this.start, onClose: () => this.ended(line) });
    line.open();
    this.lines.add(line);
    Object.assign(this, { line, place });
    this.watch(line).catch(() => {});
    return line;
  }

  /** Closes the hidden Claude when no page has looked for three minutes. The next look starts it again. */
  async watch(line) {
    while (this.line === line && line.alive) {
      await this.wait(WATCH);
      if (this.line === line && this.now() - this.looked >= IDLE) this.rest();
    }
  }

  /** Nobody looks any more: the hidden Claude is closed, and nothing runs. */
  rest() {
    this.run = {};
    this.shut();
    Object.assign(this, { conn: null, usable: [], reading: null });
    this.become('off');
  }

  /** Ends the hidden Claude in use, on purpose. */
  shut() {
    const line = this.line;
    Object.assign(this, { line: null, place: null });
    if (line) line.close();
  }

  /** Ends the work of this start and says why nothing runs: for the states that only "Try again" leaves. */
  halt(state, note, steps) {
    this.run = {};
    this.shut();
    Object.assign(this, { conn: null, usable: [], reading: null });
    this.become(state, note, steps);
  }

  /** A hidden Claude has ended. When nobody asked it to, that counts: see fell(). */
  ended(line) {
    this.lines.delete(line);
    if (this.line !== line) return;                // one that was closed on purpose
    Object.assign(this, { line: null, place: null });
    this.fell('Claude Code ended by itself.');
  }

  /** The hidden Claude ended by itself. The next look starts it again, three times in five minutes at most: after that only "Try again" does. */
  fell(why) {
    const now = this.now();
    this.falls = [...this.falls.filter(t => now - t < WITHIN && now >= t), now];
    this.run = {};
    Object.assign(this, { conn: null, usable: [], reading: null });
    this.say(why);
    if (this.falls.length <= RESTARTS) return this.become('off');
    return this.become('error', 'Claude Code ended by itself several times, so Claude Watch stopped trying. It may be too old: type claude update in a terminal. Then click Try again.');
  }

  /** The hidden Claude does not answer any more. It is ended, and that counts like one that ended by itself. */
  drop() {
    this.shut();
    this.fell('Claude Code did not answer in time.');
  }

  /** The start did not get through: says why, in the words of the page. */
  stopped(run, e) {
    if (run !== this.run) return undefined;        // an older start. The newer one, or what ended it, tells its own story
    const code = e && e.code;
    if (code === 'no-claude') return this.halt('noclaude', NO_CLAUDE, NO_CLAUDE_STEPS);
    if (code === 'old') return this.halt('old', OLD, OLD_STEPS);
    if (code === 'timeout' || code === 'hung' || code === 'closed') return this.drop();
    this.say(`the start failed (${code || (e && e.name) || 'error'}).`);
    return this.halt('error', 'Something went wrong while Claude Watch looked for the Jira connector. Click Try again.');
  }

  // -------------------------------------------------------------- the connector

  /** What the connectors of this hidden Claude say right now. */
  async status(line) {
    const r = await line.ask({ subtype: 'mcp_status' }, this.limit);
    if (r.subtype !== 'success') throw fail('old', OLD);                      // an old Claude Code does not know the question
    return serversIn(r.response);
  }

  /**
   * Asks every half second which connectors this hidden Claude has. Gives the usable ones as soon as no better one can still
   * come: the remembered one is there, or none with a name like Jira is still starting. Gives [] when all have settled or 45
   * seconds are over without one: then `told` gets what the connectors with a name like Jira said.
   */
  async look(run, line, place, told) {
    const from = this.now(), kept = this.saved.connector ? this.saved.connector.name : '';
    for (;;) {
      const servers = await this.status(line);
      this.still(run);
      const usable = ranked(servers), starting = servers.filter(s => s.status === 'pending'), since = this.now() - from, late = since >= SETTLE || since < 0;
      if (usable.length && (late || usable.some(s => s.name === kept) || !starting.some(s => LIKE_JIRA.test(s.name)))) return usable;
      if (!usable.length && (late || (!starting.length && since >= AT_LEAST))) {
        for (const s of servers) if (LIKE_JIRA.test(s.name)) told.push({ name: flat(s.name, NAME), status: s.status, folder: place.folder });
        return [];
      }
      await this.wait(POLL);
      this.still(run);
    }
  }

  /** Takes a usable connector of this Claude folder: the one with this name, which is the remembered one, else the best. And remembers it. */
  take(place, usable, name = this.saved.connector ? this.saved.connector.name : '') {
    const conn = usable.find(s => s.name === name) || usable[0];
    const other = !this.saved.connector || this.saved.connector.name !== conn.name || !samePlace(this.saved.folder, place.folder);
    Object.assign(this, { conn, usable, checked: this.now() });
    Object.assign(this.saved, { folder: place.folder, connector: { name: conn.name, from: conn.from } });
    if (other) {
      this.cache.clear();
      this.say(`reads through the connector "${flat(conn.name, NAME)}" of the Claude folder ${path.basename(place.folder)}.`);
    }
    this.save();
  }

  /** With a connector: asks for the site, reads the tickets for the first time, and then the tab is ready. */
  async finish(run) {
    this.note = 'Asking Jira for your site…';
    let sites;
    try { sites = first(await this.call(run, 'sites', {}), sitesOf); } catch (e) {
      this.still(run);
      if (e.code === 'lost') return this.halt('error', `${LOST} Click Try again.`);
      if (e.code === 'jira') return this.halt('error', `Jira did not say which sites you can see. It said: ${e.message}`);
      throw e;
    }
    this.still(run);
    if (!sites || !sites.length) return this.halt('error', 'The Jira connector did not name a site that you can see. Look at your Atlassian account, then click Try again.');
    const site = sites.find(s => this.saved.site && s.id === this.saved.site.id) || sites.find(s => s.jira) || sites[0];
    if (this.from && this.from !== site.id) this.show([], 0, false, '');       // the tickets of another site do not stand under this one
    if (!this.site || this.site.id !== site.id) this.cache.clear();
    this.site = site;
    this.saved.site = { id: site.id, url: site.url };
    this.save();
    this.note = 'Reading the tickets…';
    await this.read();
    this.still(run);
    return this.become('ready');
  }

  /** No connector can be used. Says what is in the way: a sign-in, a connector that did not connect, or that there is none. */
  none(told, many) {
    const of = status => told.find(t => t.status === status), where = t => (many ? ` in the Claude folder ${path.basename(t.folder)}` : '');
    let t;
    if ((t = of('needs-auth'))) return this.halt('signin', `The Jira connector ${t.name}${where(t)} needs a sign-in.`, [`In Claude Code type /mcp, choose ${t.name} and sign in. Then click Try again.`]);
    if ((t = of('failed'))) return this.halt('error', `The Jira connector ${t.name}${where(t)} could not connect. Look at it in Claude Code with /mcp, then click Try again.`);
    if ((t = of('pending'))) return this.halt('error', `The Jira connector ${t.name}${where(t)} did not connect in time. Click Try again.`);
    if ((t = of('disabled'))) return this.halt('none', `The Jira connector ${t.name}${where(t)} is turned off.`, [`In Claude Code type /mcp, choose ${t.name} and turn it on.`, 'Come back here and click Try again.']);
    if ((t = of('connected'))) return this.halt('none', `The connector ${t.name}${where(t)} is connected, but Claude Watch cannot read tickets with it. The official Atlassian connector works.`, NONE_STEPS);
    return this.halt('none', 'Claude Code has no Jira connector yet.', NONE_STEPS);
  }

  /**
   * Looks at the connector in use again, so that the gate decides with what is true now. Gives it. Throws 'lost' when it is
   * not connected any more, and 'hung' when Claude does not answer.
   */
  async check(run) {
    const line = this.line;
    if (run !== this.run || !line || !this.conn || !this.site) throw fail('not-ready', NOT_READY);
    if (this.now() >= this.checked && this.now() - this.checked < SURE) return this.conn;
    let servers;
    try { servers = await this.status(line); } catch (e) {
      throw e.code === 'timeout' ? fail('hung', SLOW) : e.code === 'closed' ? fail('closed', ENDED) : e;
    }
    if (run !== this.run || !this.conn) throw fail('not-ready', NOT_READY);
    this.usable = ranked(servers);
    const now = this.usable.find(s => s.name === this.conn.name);
    if (!now) throw fail('lost', LOST);
    Object.assign(this, { conn: now, checked: this.now() });
    return now;
  }

  /**
   * Sends one call to the connector in use. `what` names a tool of the table TOOLS: nothing else can go out, and only when the
   * gate let that tool through. Gives the data of the answer, in every way it came. Throws 'jira' with Jira's own words,
   * 'lost' (not connected), 'old', 'timeout' or 'closed'.
   */
  async call(run, what, args) {
    const line = this.line, conn = this.conn;
    if (run !== this.run || !line || !conn) throw fail('not-ready', NOT_READY);
    if (typeof what !== 'string' || !Object.hasOwn(TOOLS, what) || !conn.can.includes(what) || !fits(what, args)) throw fail('refused', 'Claude Watch does not make this call.');
    let r;
    try { r = await line.ask({ subtype: 'mcp_call', tool: `mcp__${conn.id}__${TOOLS[what]}`, arguments: args }, this.limit); } catch (e) {
      throw e && e.code === 'timeout' ? fail('timeout', SLOW) : fail('closed', ENDED);
    }
    if (run !== this.run) throw fail('not-ready', NOT_READY);
    const response = Object(r.response);
    if (r.subtype === 'success' && response.isError !== true) return answersIn(response);
    const said = failureOf(r.subtype === 'success' ? textsIn(response).join('\n') : r.error);
    if (said.old) throw fail('old', OLD);
    if (said.lost) throw fail('lost', LOST);
    throw fail('jira', said.words || 'Jira did not take that.', { status: said.status });
  }

  /** Acts on what went wrong with the connector or with the hidden Claude. */
  react(run, e) {
    if (run !== this.run || !e) return;
    if (e.code === 'lost') this.relook();
    else if (e.code === 'old') this.halt('old', OLD, OLD_STEPS);
    else if (e.code === 'hung') this.drop();
  }

  /** The connector is not connected any more: looks at the connectors again, in the same hidden Claude. Not more often than every two minutes. */
  relook() {
    const now = this.now();
    if (this.state !== 'ready' || !this.line || !this.line.alive || (now >= this.relooked && now - this.relooked < AGE)) return;
    this.relooked = now;
    const run = this.run = {};
    Object.assign(this, { conn: null, reading: null, checked: -Infinity });
    this.become('starting', `${LOST} Looking again…`);
    Promise.resolve().then(() => this.connect(run, this.note)).catch(e => this.stopped(run, e));
  }

  // -------------------------------------------------------------- the tickets

  /** Reads the tickets of the search as it is now. One read at a time; when the search changes meanwhile, it reads once more. */
  read() {
    if (this.reading) return this.reading;
    const run = this.run;
    let work = null;
    work = (async () => {
      try {
        for (let turn = NaN; turn !== this.turn && run === this.run;) {
          turn = this.turn;
          this.fresh = false;
          let got = null, why = null;
          try { got = await this.pages(run); } catch (e) { why = e || fail('', ''); }
          if (run !== this.run) return;
          this.tried = this.now();
          if (turn !== this.turn) continue;        // another search was chosen meanwhile: this answer is thrown away
          if (got) { this.problem = ''; this.show(got.tickets, this.tried, got.capped, this.site.id); } else this.missed(run, why);
        }
      } catch (e) {
        this.say(`reading failed (${(e && (e.code || e.name)) || 'error'}).`);
      } finally {
        if (this.reading === work) this.reading = null;        // in the same step as the last look at the search: a change right after starts a new read
      }
    })();
    this.reading = work;
    return work;
  }

  /** All answers of one search: pages of 100 tickets (50 for the connectors with big answers) until the last one, or until there are 500. */
  async pages(run) {
    const conn = await this.check(run), site = this.site, jql = this.filter === 'own' ? this.jql : FILTERS.get(this.filter).jql, found = new Map();
    let mark = '', capped = false;
    for (let page = 0; ; page++) {
      if (page === PAGES || found.size >= MOST) { capped = true; break; }
      const got = first(await this.call(run, 'search', { cloudId: site.id, jql, maxResults: conn.can.includes('comments') ? PAGE : PAGE_OLD, fields: [...SEARCH_FIELDS], ...(mark && { nextPageToken: mark }) }), pageOf);
      if (!got) throw fail('jira', ODD);
      const before = found.size;
      for (const issue of got.issues) {
        const ticket = ticketOf(issue, site.url);
        if (!ticket || found.has(ticket.key)) continue;
        if (found.size >= MOST) { capped = true; break; }
        found.set(ticket.key, ticket);
      }
      if (capped || !got.next || got.next === mark || got.next.length > MARK || found.size === before) break;       // the last page, or one that brings nothing new
      mark = got.next;
    }
    return { tickets: [...found.values()], capped };
  }

  /** New tickets for the board. */
  show(tickets, at, capped, from) {
    Object.assign(this, { tickets, at, capped, from, board: columnsOf(tickets) });
    this.save();
  }

  /** A read failed: the old tickets stay, and `problem` says why. */
  missed(run, e) {
    const code = e.code;
    this.problem = ['jira', 'lost', 'timeout', 'hung', 'closed', 'old'].includes(code) ? e.message : 'The tickets could not be read just now.';
    if (code === 'timeout') this.checked = -Infinity;                         // next time Claude is asked first whether the connector is still there
    if (!code || code === 'refused') this.say(`reading failed (${code || e.name || 'error'}).`);
    this.react(run, e);
  }

  /** Asks Jira for one ticket with its description and its comments. */
  async detail(run, key) {
    try {
      const conn = await this.check(run), site = this.site, base = { cloudId: site.id, issueIdOrKey: key }, old = !conn.can.includes('comments');
      // The old kind of connector has no tool for the comments: there the ticket brings them when it is asked for them.
      const [one, more] = await Promise.all([this.call(run, 'ticket', old ? { ...base, fields: [...TICKET_FIELDS], responseContentFormat: 'markdown' } : base), old ? [] : this.call(run, 'comments', { ...base })]);
      const issue = first(one, issueOf);
      if (!issue) throw fail('jira', ODD);
      const f = Object(issue.fields), t = ticketOf({ ...issue, key: KEY.test(str(issue.key)) ? issue.key : key }, site.url), listed = this.tickets.find(x => x.key === t.key) || {};
      const inside = commentsOf(commentBoxOf(f.comment)), beside = commentsOf(first(more, commentBoxOf)), c = beside.total ? beside : inside;
      return { key: t.key, title: t.title, status: t.status, category: t.category, type: t.type || str(listed.type), priority: t.priority || str(listed.priority), assignee: t.assignee, reporter: flat(Object(f.reporter).displayName, NAME),
        labels: (Array.isArray(f.labels) ? f.labels : []).map(label => flat(label, NAME)).filter(Boolean).slice(0, 50), created: timeOf(f.created), updated: t.updated, url: t.url,
        description: cutAt(tidy(wordsOf(f.description)), LONG), comments: c.comments, commentsTotal: c.total, at: this.now() };
    } catch (e) {
      this.react(run, e);
      if (e.code === 'jira' && (e.status === 404 || /not found|does not exist/i.test(e.message))) throw fail('unknown', `Jira has no ticket ${key}, or you may not see it.`);
      throw e.code === 'lost' || e.code === 'hung' ? fail('not-ready', `${e.message} Try again in a moment.`) : e.code === 'old' ? fail('not-ready', OLD) : e;
    }
  }
}

module.exports = { Jira, TOOLS, FILTERS, gate, serversIn, timeOf, categoryOf, columnsOf, linkOf, briefOf, failureOf };
