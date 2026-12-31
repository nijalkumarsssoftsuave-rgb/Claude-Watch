'use strict';
/*
 * pretend-jira.js: a pretend Claude Code for the tests of jira.js. It speaks the lines that jira.js uses ("initialize",
 * "mcp_status", "mcp_call") and answers like the official Atlassian connector, in both shapes. Nothing in it is real: the
 * tickets are made up, and it uses no network.
 *
 *   node pretend-jira.js <world file>
 *
 * The world file (JSON) says how it behaves. It is read again for every question, so a test can change it while this program
 * runs. Every question is written into the log that the world names, one JSON line each: with it a test proves what was asked.
 *
 * The world:
 *   log       the file for the record
 *   old       true: an old Claude Code, it does not know "mcp_status". 'all': it knows none of the questions
 *   noCall    true: it knows "mcp_status" but not "mcp_call"
 *   quiet     [names]: questions ("mcp_status") or tools ("getJiraIssue") that never get an answer
 *   slow      { name: milliseconds }: questions or tools that answer late
 *   exit      'start': it ends at once. The name of a question or of a tool: it ends when that is asked
 *   linger    milliseconds that it lives on after its input was closed: a late answer still goes out
 *   folders   { '<CLAUDE_CONFIG_DIR>': [connector], '': [those of the main folder], '*': [those of every other folder] }
 *   sites     [{ id, url, name, jira }]
 *   tickets   [{ key, title, status, category, type, priority, assignee, reporter, labels, created, updated, description,
 *               comments: [{ author, at, text }], commentsTotal, fields: { put over its fields }, more: { put over the ticket } }]
 *   searches  { '<jql>': { keys: [...] } or { error: 'the words of Jira' } }. A search that is not named finds all tickets, the newest first.
 *   answer    { '<tool>': what it answers instead }: { error: 'words', status: 403 } Jira says no, { plain: 'words' } Claude says no,
 *             { soft: 'words' } an answer that says it is an error, { data: … } other data
 * A connector:
 *   name, status ('connected', 'needs-auth', 'failed', 'disabled'), after (so many answers to "mcp_status" it says 'pending' first),
 *   source, scope, transport, config, error, also (more that it says about itself),
 *   kind      'new' has listJiraIssueComments, 'old' has not
 *   shape     'A' or 'B': the two shapes of an answer
 *   content   'array' (text parts), 'string' (one text and the object beside it), 'object' (words, and the object beside them), 'parts' (words and data as two text parts)
 *   sites     'list' for the second shape of the site list
 *   marks     'none': no tool says whether it reads or writes. mark: { tool: marks or null } changes single tools
 *   tools     the names of its tools, when not all of its kind. extra: more tools, as they are
 *   per       the most tickets in one answer
 *   stuck     true: every answer of a search says that more follow, and always with the same mark
 *   lost      true: it says it is connected, and every call says that it is not
 */
const fs = require('node:fs');

const file = process.argv[2], dir = process.env.CLAUDE_CONFIG_DIR || '';
// "node --test" starts every file of this folder, this one too. Without a world there is nothing to play.
if (!file) process.exit(0);
const READ = ['getAccessibleAtlassianResources', 'searchJiraIssuesUsingJql', 'getJiraIssue', 'listJiraIssueComments', 'getVisibleJiraProjects', 'atlassianUserInfo'];
const WRITE = ['createJiraIssue', 'editJiraIssue', 'transitionJiraIssue', 'addOrEditJiraIssueComment', 'addCommentToJiraIssue', 'addWorklogToJiraIssue', 'createIssueLink', 'executeWrite', 'executeDestructive'];
const CATEGORY = { todo: ['new', 'To Do', 'blue-gray'], doing: ['indeterminate', 'In Progress', 'yellow'], done: ['done', 'Done', 'green'], other: ['undefined', 'No Category', 'medium-gray'] };
let statusAnswers = 0;

/** The world as it is now. A test may be writing it at this moment, so it tries again. */
function world() {
  for (let i = 0; ; i++) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      if (i > 100) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
}
const LOG = world().log;
const note = entry => fs.appendFileSync(LOG, `${JSON.stringify({ pid: process.pid, dir, ...entry })}\n`);

const send = (id, body) => process.stdout.write(`${JSON.stringify({ type: 'control_response', response: { request_id: id, ...body } })}\n`);
const good = (id, response) => send(id, { subtype: 'success', response });
const bad = (id, error) => send(id, { subtype: 'error', error: typeof error === 'string' ? error : JSON.stringify(error) });

/** The id of a connector in the names of its tools, the way Claude Code makes it. */
function idOf(name) {
  const id = name.replace(/[^a-zA-Z0-9_-]/g, '_');
  return name.startsWith('claude.ai ') ? id.replace(/_+/g, '_').replace(/^_|_$/g, '') : id;
}
/** A time the way the connectors write it: "2026-12-30T10:15+0530", and in the long form "2026-12-30T10:15:00.000+0530". */
function stamp(ms, long) {
  if (typeof ms !== 'number') return ms;
  const text = new Date(ms + 330 * 60_000).toISOString();
  return `${long ? text.slice(0, 23) : text.slice(0, 16)}+0530`;
}

const connectors = w => (w.folders || {})[dir] || (dir ? (w.folders || {})['*'] : null) || [];
const stateOf = s => (s.after && statusAnswers <= s.after ? 'pending' : s.status || 'connected');

function toolsOf(s) {
  const names = s.tools || [...READ, ...WRITE].filter(n => (s.kind === 'old' ? n !== 'listJiraIssueComments' && n !== 'addOrEditJiraIssueComment' : n !== 'addCommentToJiraIssue'));
  const list = names.map(name => {
    const real = s.marks === 'none' ? undefined : READ.includes(name) ? { readOnly: true } : name === 'executeDestructive' ? { destructive: true } : undefined;
    const said = s.mark && name in s.mark ? s.mark[name] : real;
    return said ? { name, annotations: said } : { name };
  });
  return [...list, ...(s.extra || [])];
}

/** One connector in the answer to "mcp_status". Its config is there too, like in the real answer. */
function statusOf(s) {
  const status = stateOf(s), out = { name: s.name, status, config: s.config || { type: 'http', url: 'https://mcp.example.com/v2/mcp' }, transport: s.transport || 'http', scope: s.scope || 'user', source: s.source || 'user' };
  if (s.error) out.error = s.error;
  Object.assign(out, s.also);
  if (status === 'connected') Object.assign(out, { serverInfo: { name: 'atlassian-mcp-server', version: '1.0.0' }, tools: toolsOf(s) });
  return out;
}

/** The answer of a tool in one of the ways it can come. */
function pack(data, how) {
  const text = JSON.stringify(data);
  if (how === 'string') return { content: text, structuredContent: data, _meta: {} };
  if (how === 'object') return { content: 'Here is what Jira has.', structuredContent: data, _meta: {} };
  if (how === 'parts') return { content: [{ type: 'text', text: 'Here is what Jira has.' }, { type: 'image', data: 'x' }, { type: 'text', text }], _meta: {} };
  return { content: [{ type: 'text', text }], _meta: {} };
}

function sitesOf(w, s) {
  const sites = w.sites || [];
  if (s.sites === 'list') return sites.map(x => ({ id: x.id, url: x.url, name: x.name || 'example', scopes: x.jira === false ? ['read:confluence-content.all'] : ['read:jira-work', 'read:jira-user'], avatarUrl: 'https://example.com/avatar.png' }));
  return { data: { resources: sites.map(x => ({ cloudId: x.id, url: x.url, products: [{ id: 'confluence', access: 'read-write' }, ...(x.jira === false ? [] : [{ id: 'jira', access: 'read-write' }])] })) } };
}

/** One ticket in an answer, with the fields that were asked for, in the shape of this connector. */
function issueOf(w, s, t, fields) {
  const b = s.shape === 'B', site = (w.sites || [])[0] || { url: 'https://example.atlassian.net' }, c = CATEGORY[t.category || 'todo'];
  const person = name => (name ? (b ? { accountId: 'account-1', avatarUrls: { '48x48': 'https://example.com/a.png' }, displayName: name, active: true, timeZone: 'Etc/UTC', accountType: 'atlassian' } : { displayName: name }) : null);
  const all = {
    summary: t.title,
    status: b ? { description: '', iconUrl: 'https://example.atlassian.net/status.png', name: t.status, id: '10001', statusCategory: { id: 4, key: c[0], colorName: c[2], name: c[1] } } : { name: t.status, statusCategory: { name: c[1] } },
    issuetype: b ? { id: '10004', description: 'A piece of work', iconUrl: 'https://example.atlassian.net/type.png', name: t.type, subtask: false, avatarId: 1, hierarchyLevel: 0 } : { name: t.type },
    priority: b ? { iconUrl: 'https://example.atlassian.net/priority.svg', name: t.priority, id: '2' } : { name: t.priority },
    assignee: person(t.assignee), reporter: person(t.reporter), labels: t.labels || [], description: t.description || '',
    created: stamp(t.created, b), updated: stamp(t.updated, b), project: { id: '10000', key: t.key.split('-')[0], name: 'Shop' },
    comment: { comments: (t.comments || []).map((x, i) => ({ id: String(20000 + i), body: x.text, created: stamp(x.at, true), updated: stamp(x.at, true), author: { accountId: 'account-2', displayName: x.author } })),
      maxResults: 100, total: t.commentsTotal === undefined ? (t.comments || []).length : t.commentsTotal, startAt: 0 },
  };
  const out = {};
  for (const name of fields) if (name in all) out[name] = all[name];
  Object.assign(out, t.fields);
  return b ? { expand: 'renderedFields,names', id: '30001', key: t.key, fields: out, webUrl: `${site.url}/browse/${t.key}`, ...t.more } : { id: '30001', key: t.key, fields: out, ...t.more };
}

const notFound = (s, key) => (s.shape === 'B'
  ? { error: true, message: JSON.stringify({ errorMessages: ['Issue does not exist or you do not have permission to see it.'], errors: {} }), rateLimit: { limit: 100, remaining: 99 }, statusCode: 404 }
  : { error: true, message: `Issue "${key}" not found`, statusCode: 404 });

function search(w, s, id, args) {
  if (!(w.sites || []).some(x => x.id === args.cloudId)) return bad(id, { error: true, message: 'This site was not found', statusCode: 404 });
  const named = (w.searches || {})[args.jql];
  if (named && named.error) {
    return bad(id, s.shape === 'B' ? { error: true, message: `Failed to search issues: Bad Request. ${JSON.stringify({ errorMessages: [named.error], errors: {} })}`, rateLimit: { limit: 100, remaining: 99 }, statusCode: 400 }
      : { error: true, message: `JQL validation failed: ${named.error}`, repairHint: 'Look at the JQL once more.', statusCode: 400 });
  }
  const all = named ? named.keys.map(k => (w.tickets || []).find(t => t.key === k)).filter(Boolean) : [...(w.tickets || [])].sort((a, b) => b.updated - a.updated);
  const from = args.nextPageToken === undefined ? 0 : Number(String(args.nextPageToken).replace(/^page:/, '')), size = Math.max(1, Math.min(Number(args.maxResults) || 50, s.per || 100));
  if (!Number.isInteger(from) || from < 0) return bad(id, { error: true, message: 'The page token is not valid', statusCode: 400 });
  const issues = all.slice(from, from + size).map(t => issueOf(w, s, t, Array.isArray(args.fields) ? args.fields : ['summary', 'status'])), more = s.stuck || from + size < all.length, token = s.stuck ? 'page:0' : `page:${from + size}`;
  // The last answer of shape B still has a mark: only "hasNextPage" says that nothing follows.
  return good(id, pack(s.shape === 'B'
    ? { issues: { nodes: issues, webUrl: 'https://example.atlassian.net/issues/', pageInfo: { hasNextPage: more, endCursor: token } }, searchRefreshInputs: { jql: args.jql, maxResults: size, fields: args.fields } }
    : { data: { ...(more ? { nextPageToken: token } : {}), isLast: !more, appliedContentFormat: 'markdown', issues } }, s.content));
}

function issue(w, s, id, args) {
  const t = (w.tickets || []).find(x => x.key === args.issueIdOrKey);
  if (!t) return bad(id, notFound(s, args.issueIdOrKey));
  const usual = s.shape === 'B' ? ['summary', 'description', 'status', 'issuetype', 'priority', 'assignee', 'reporter', 'labels', 'created', 'updated', 'project'] : ['summary', 'description', 'status', 'assignee', 'priority', 'updated', 'labels'];
  const one = issueOf(w, s, t, Array.isArray(args.fields) ? args.fields : usual);
  return good(id, pack(s.shape === 'B' ? { issues: { nodes: [{ ...one, descriptionEditable: true }] } } : { data: { appliedContentFormat: 'markdown', ...one } }, s.content));
}

function comments(w, s, id, args) {
  const t = (w.tickets || []).find(x => x.key === args.issueIdOrKey);
  if (!t) return bad(id, notFound(s, args.issueIdOrKey));
  const list = (t.comments || []).map((x, i) => ({ id: String(20000 + i), author: { displayName: x.author }, body: x.text, created: stamp(x.at, false) }));
  return good(id, pack({ data: { startAt: 0, maxResults: 100, total: t.commentsTotal === undefined ? list.length : t.commentsTotal, isLast: true, appliedContentFormat: 'markdown', comments: list } }, 'array'));
}

/** A call of a tool. Every tool "works", also one that writes: the record shows that it was called. */
function call(w, id, q) {
  const tool = String(q.tool), args = q.arguments || {};
  if (!/^mcp__.+?__.+$/.test(tool)) return bad(id, `Not a fully-qualified MCP tool name: ${tool}`);
  const s = connectors(w).find(x => tool.startsWith(`mcp__${idOf(x.name)}__`));
  if (!s) return bad(id, `MCP server not connected: ${tool.slice(5).split('__')[0]}`);
  if (stateOf(s) !== 'connected' || s.lost) return bad(id, `MCP server not connected: ${s.name}`);
  const name = tool.slice(`mcp__${idOf(s.name)}__`.length);
  if (!toolsOf(s).some(t => t.name === name)) return bad(id, `No such tool available: ${tool}`);
  const other = Object(w.answer)[name];
  if (other && 'error' in other) return bad(id, { error: true, message: other.error, statusCode: other.status === undefined ? 500 : other.status });
  if (other && 'plain' in other) return bad(id, other.plain);
  if (other && 'soft' in other) return good(id, { content: [{ type: 'text', text: other.soft }], isError: true, _meta: {} });
  if (other && 'data' in other) return good(id, pack(other.data, s.content));
  if (name === 'getAccessibleAtlassianResources') return good(id, pack(sitesOf(w, s), 'array'));
  if (name === 'searchJiraIssuesUsingJql') return search(w, s, id, args);
  if (name === 'getJiraIssue') return issue(w, s, id, args);
  if (name === 'listJiraIssueComments') return comments(w, s, id, args);
  return good(id, pack({ done: name }, 'array'));
}

function answer(w, id, q) {
  if (q.subtype === 'initialize' && w.old !== 'all') return good(id, { commands: [], models: [], pid: process.pid });
  if (q.subtype === 'mcp_status' && !w.old) { statusAnswers++; return good(id, { mcpServers: connectors(w).map(statusOf) }); }
  if (q.subtype === 'mcp_call' && !w.old && !w.noCall) return call(w, id, q);
  return bad(id, `Unsupported control request subtype: ${q.subtype}`);
}

function take(m) {
  const w = world();
  if (m.type !== 'control_request') return note({ what: 'said', message: m });       // something for a model: jira.js never sends that
  const q = m.request || {}, tool = q.subtype === 'mcp_call' ? String(q.tool).split('__').pop() : '', names = [q.subtype, tool];
  note({ what: 'asked', subtype: q.subtype, tool: q.tool, arguments: q.arguments });
  if (names.includes(w.exit)) process.exit(3);
  if ((w.quiet || []).some(n => names.includes(n))) return undefined;
  const ms = Object(w.slow)[tool] || Object(w.slow)[q.subtype] || 0;
  return ms ? setTimeout(() => answer(w, m.request_id, q), ms) : answer(w, m.request_id, q);
}

note({ what: 'start', args: process.argv.slice(3), cwd: process.cwd(), env: Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(CLAUDE|ANTHROPIC|MCP_|MAX_MCP|DISABLE_|NODE_OPTIONS)/i.test(k))) });
if (world().exit === 'start') process.exit(3);
let text = '';
process.stdin.setEncoding('utf8').on('data', d => {
  text += d;
  for (let i; (i = text.indexOf('\n')) >= 0;) {
    const line = text.slice(0, i);
    text = text.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }
    take(m);
  }
}).on('end', () => { note({ what: 'end' }); setTimeout(() => process.exit(0), world().linger || 0); });
