'use strict';
// kafa-brain.js without a network: a pretend fetch plays the Kafa Brain server and checks what would be sent.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { settings, callTool, check } = require('../kafa-brain.js');
const { tempDir, write } = require('./helpers.js');

const TOKEN = 'a'.repeat(64);
const URL_OK = 'http://127.0.0.1:4330/mcp?project=kafa-ai';

/** A pretend server: answers each JSON-RPC method with what `answers` says, and remembers every request. */
function server(answers, { status = 200 } = {}) {
  const sent = [];
  const fetchFn = async (url, opts) => {
    const body = JSON.parse(opts.body);
    sent.push({ url, headers: opts.headers, method: opts.method, body });
    const key = body.method === 'tools/call' ? body.params.name : body.method;
    const result = typeof answers[key] === 'function' ? answers[key](body.params) : answers[key];
    return { ok: status === 200, status, text: async () => (status === 200 ? JSON.stringify({ jsonrpc: '2.0', id: body.id, result }) : 'Unauthorized') };
  };
  return { sent, fetchFn };
}
const text = t => ({ content: [{ type: 'text', text: t }] });

test('reads KAFA_BRAIN_URL and KAFA_BRAIN_TOKEN from the environment first, then from .env', () => {
  const file = write(path.join(tempDir(), '.env'), `# Kafa brain\nKAFA_BRAIN_TOKEN="${TOKEN}"\nexport KAFA_BRAIN_URL=http://192.168.1.5:4330/mcp?project=shop\n`);
  assert.deepEqual(settings({ env: {}, file }), { url: 'http://192.168.1.5:4330/mcp?project=shop', token: TOKEN });
  assert.deepEqual(settings({ env: { KAFA_BRAIN_TOKEN: 'b'.repeat(40) }, file }).token, 'b'.repeat(40));
  assert.deepEqual(settings({ env: {}, file: path.join(tempDir(), 'none'), shared: path.join(tempDir(), 'none') }), { url: 'http://192.168.15.40:4330/mcp?project=kafa-ai', token: '' }, 'no setup: the office server, no key');
});

test('the old names TEAM_BRAIN_URL and TEAM_BRAIN_TOKEN (before the rename to Kafa brain) still work', () => {
  const file = write(path.join(tempDir(), '.env'), `TEAM_BRAIN_TOKEN=${TOKEN}\nTEAM_BRAIN_URL=http://192.168.1.5:4330/mcp?project=shop\n`);
  assert.deepEqual(settings({ env: {}, file, shared: path.join(tempDir(), 'none') }), { url: 'http://192.168.1.5:4330/mcp?project=shop', token: TOKEN });
  assert.equal(settings({ env: { KAFA_BRAIN_TOKEN: 'b'.repeat(40) }, file }).token, 'b'.repeat(40), 'the new name wins');
});

test('kafa-brain.json (in the bundle for every developer) is used when the environment and .env say nothing', () => {
  const dir = tempDir();
  const shared = write(path.join(dir, 'kafa-brain.json'), JSON.stringify({ url: 'http://192.168.1.9:4330/mcp?project=kafa-ai', token: TOKEN }));
  assert.deepEqual(settings({ env: {}, file: path.join(dir, 'none'), shared }), { url: 'http://192.168.1.9:4330/mcp?project=kafa-ai', token: TOKEN });
  const env = write(path.join(dir, '.env'), 'KAFA_BRAIN_URL=http://127.0.0.1:4330/mcp?project=kafa-ai\n');
  assert.deepEqual(settings({ env: {}, file: env, shared }), { url: URL_OK, token: TOKEN }, '.env wins, one value at a time');
  assert.deepEqual(settings({ env: {}, file: env, shared: write(path.join(dir, 'bad.json'), '{not json') }).token, '');
});

test('a tool call is one POST with the team token, and gives back the tool\'s text', async () => {
  const { sent, fetchFn } = server({ report: p => text(`Saved: inserted #1 (${p.arguments.topic})`) });
  const r = await callTool('report', { topic: 'login-flow' }, { url: URL_OK, token: TOKEN, fetchFn });
  assert.equal(r, 'Saved: inserted #1 (login-flow)');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, URL_OK);
  assert.equal(sent[0].method, 'POST');
  assert.equal(sent[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.match(sent[0].headers.Accept, /application\/json/);
  assert.deepEqual(sent[0].body.params, { name: 'report', arguments: { topic: 'login-flow' } });
});

test('a tool that answers with an error rejects with its text', async () => {
  const { fetchFn } = server({ search: { isError: true, ...text('The Kafa brain could not be reached (timeout).') } });
  await assert.rejects(callTool('search', { query: 'x' }, { url: URL_OK, token: TOKEN, fetchFn }), /could not be reached \(timeout\)/);
});

test('check lists the tools, then loads the project context once', async () => {
  const { sent, fetchFn } = server({
    initialize: { serverInfo: { name: 'kafa-brain', version: '0.1.0' } },
    'tools/list': { tools: ['get_context', 'search', 'get_entry', 'report'].map(name => ({ name })) },
    get_context: text('{"project":{"slug":"kafa-ai","name":"Kafa AI"},"counts":{"entries":0}}'),
  });
  const r = await check({ url: URL_OK, token: TOKEN, fetchFn });
  assert.deepEqual(sent.map(s => s.body.method), ['initialize', 'tools/list', 'tools/call']);
  assert.equal(sent[2].body.params.name, 'get_context');
  assert.deepEqual(r.tools, ['get_context', 'search', 'get_entry', 'report']);
  assert.equal(r.server, 'kafa-brain 0.1.0');
  assert.equal(r.project, 'kafa-ai');
  assert.match(r.context, /Kafa AI/);
  assert.equal(typeof r.ms, 'number');
});

test('check says which tool is missing', async () => {
  const { fetchFn } = server({ initialize: { serverInfo: { name: 'other' } }, 'tools/list': { tools: [{ name: 'search' }] } });
  await assert.rejects(check({ url: URL_OK, token: TOKEN, fetchFn }), /report/);
});

test('reading needs no key: then no Authorization goes out, and errors stay readable', async () => {
  const seen = [];
  const answer = (status, body) => async (url, o) => { seen.push(o.headers); return { ok: status === 200, status, text: async () => body }; };
  const ok = JSON.stringify({ jsonrpc: '2.0', id: 1, result: text('found') });
  assert.equal(await callTool('search', {}, { url: URL_OK, token: '', fetchFn: answer(200, ok) }), 'found');
  assert.equal('Authorization' in seen[0], false);
  await assert.rejects(callTool('search', {}, { url: URL_OK, token: '', fetchFn: answer(500, 'broken') }), /answered 500: broken$/);
  await assert.rejects(callTool('search', {}, { url: URL_OK, token: '', fetchFn: answer(401, 'no') }), /wants a key/);
  await assert.rejects(sendRecording(ANALYSIS, REVIEW, { sha256: SHA, url: URL_OK, token: '', fetchFn: answer(200, ok) }), /KAFA_BRAIN_TOKEN is missing/);
});

test('plain words for a wrong token and a server that is off; the token never shows', async () => {
  const wrong = server({}, { status: 401 });
  await assert.rejects(callTool('search', {}, { url: URL_OK, token: TOKEN, fetchFn: wrong.fetchFn }), e => /team token/.test(e.message) && !e.message.includes(TOKEN));
  const off = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; };
  await assert.rejects(callTool('search', {}, { url: URL_OK, token: TOKEN, fetchFn: off }), e => /not running/.test(e.message) && e.message.includes('127.0.0.1:4330') && !e.message.includes(TOKEN));
  await assert.rejects(callTool('search', {}, { url: 'ftp://x/mcp', token: TOKEN, fetchFn: off }), /http/);
});

/* ---------- sending a reviewed call to the Kafa brain ---------- */
const { toRecording, sendRecording, reviewOf, recordingsUrl } = require('../kafa-brain.js');

const ANALYSIS = {
  video: { id: '2026-12-30-x', name: 'weekly.mp4', duration: 66.1, language: 'en', added: Date.UTC(2026, 11, 30, 10) },
  title: 'Weekly client call', summary: 'SPEAKER_01 asked for 1 TB on the Pro plan.', kind: 'client call', call_date: null,
  speakers: [
    { label: 'SPEAKER_00', name: 'Arun', role: 'Project Manager', side: 'team', evidence: 'tile' },
    { label: 'SPEAKER_01', name: 'Sarah Mitchell', role: 'Client', side: 'client', evidence: 'Hi Sarah' },
    { label: 'SPEAKER_02', name: null, role: null, side: 'unknown', evidence: '' },
  ],
  requirements: [{ t: 12, requirement: 'Pro plan has 1 TB of storage', topic: 'pro-plan-storage', said_by: 'SPEAKER_01', quote: 'the storage must be 1 terabyte', screen: 'frames/t000009_567.jpg', status: 'agreed', source: 'both' }],
  decisions: [],
  action_items: [{ t: 25, task: 'Confirm the new price by email', topic: 'pro-plan-price', owner: 'The team, said by SPEAKER_00', due: null, said_by: 'SPEAKER_00', quote: 'We will confirm the new price by email' }],
  changes: [{ t: 12, before: '500 GB', after: '1 TB', topic: 'pro-plan-storage', said_by: 'SPEAKER_01', quote: 'not 500 gigabytes' }],
  facts: [{ t: 3, fact: 'Starter costs $10', said_by: null, quote: 'Starter | $10', screen: 'frames/t000000_000.jpg', source: 'shown' }],
  topics: [], questions: [{ t: 23, question: 'Does the price stay the same?', topic: 'pro-plan-price', asked_by: 'SPEAKER_01', answer: null }],
  only_on_screen: ['TC-12 still Phase 2'], only_said: [], unclear: [],
  speaker_doubts: [{ t: 30, label: 'SPEAKER_02', text: 'Okay.', likely: 'SPEAKER_00', why: 'answers own question' }],
  transcript: [
    { start: 0.66, end: 6.28, speaker: 'SPEAKER_00', text: 'Hi Sarah, today let us go through the plan' },
    { start: 9.5, end: 14, speaker: 'SPEAKER_01', text: 'We want the pro plan, but the storage must be 1 terabyte, not 500 gigabytes' },
    { start: 30, end: 30.4, speaker: 'SPEAKER_02', text: 'Okay.' },
    { start: 31, end: 33, speaker: 'SPEAKER_02', text: 'I will build the audit log.' },
  ],
  frames: [
    { t: 0, to: 9.567, file: 'frames/t000000_000.jpg', screen_text: 'Plan | Price\nStarter | $10', visual: 'table', change: '', link: '' },
    { t: 9.567, to: 66.1, file: 'frames/t000009_567.jpg', screen_text: 'Pro | $49 | 500 GB', visual: 'table', change: '', link: '"this" = Pro row (SPEAKER_01)' },
  ],
  made_by: { speech: 'large-v3-turbo', speakers: 'claude-real-video 2.1.2 (sherpa-onnx)', claude_model: 'default', cost_usd: 0.45 },
};
const REVIEW = {
  reviewed_by: 'Arun', call_date: '2026-12-30',
  speakers: { SPEAKER_00: { name: 'Arun', side: 'team' }, SPEAKER_01: { name: 'Sarah Mitchell', side: 'client' }, SPEAKER_02: { name: 'Ryan', side: 'team', role: 'Developer' } },
  relabel: [{ t: 30, from: 'SPEAKER_02', to: 'SPEAKER_00' }],
};
const SHA = 'c'.repeat(64);

test('reviewOf prefills the form from the report and lists every voice with what it says first', () => {
  const r = reviewOf(ANALYSIS);
  assert.deepEqual(r.voices.map(v => [v.label, v.name, v.side]), [['SPEAKER_00', 'Arun', 'team'], ['SPEAKER_01', 'Sarah Mitchell', 'client'], ['SPEAKER_02', '', 'unknown']]);
  assert.match(r.voices[2].sample, /Okay\./);
  assert.equal(r.voices[0].lines, 1);
  assert.equal(r.doubts[0].text, 'Okay.');
  assert.equal(r.call_date, '2026-12-30');                        // the upload day when the call does not say
  assert.deepEqual(r.only_on_screen, ['TC-12 still Phase 2']);
});

test('toRecording refuses to send while a voice has no name', () => {
  assert.throws(() => toRecording(ANALYSIS, { ...REVIEW, speakers: { ...REVIEW.speakers, SPEAKER_02: { name: '' } } }, { sha256: SHA }), /Name every voice.*Voice 3/);
  assert.throws(() => toRecording(ANALYSIS, { ...REVIEW, speakers: { ...REVIEW.speakers, SPEAKER_02: { name: 'SPEAKER_02' } } }, { sha256: SHA }), /Name every voice/);
  assert.throws(() => toRecording(ANALYSIS, { ...REVIEW, reviewed_by: '' }, { sha256: SHA }), /your name/);
});

test('toRecording puts real names on every line and item, applies the reviewer\'s label fixes, and never shows SPEAKER_', () => {
  const { recording, segments, items } = toRecording(ANALYSIS, REVIEW, { sha256: SHA, sourceName: 'weekly.mp4' });
  assert.equal(recording.title, 'Weekly client call');
  assert.equal(recording.call_date, '2026-12-30');
  assert.equal(recording.source_sha256, SHA);
  assert.deepEqual(recording.participants.map(p => `${p.name} (${p.side})`), ['Arun (team)', 'Sarah Mitchell (client)', 'Ryan (team)']);
  assert.equal(recording.summary, 'Sarah Mitchell asked for 1 TB on the Pro plan.');
  assert.deepEqual(recording.notes.open_questions, ['Does the price stay the same?']);
  // In time order, the screen first when it starts with a line; seq counts from 1.
  assert.deepEqual(segments.map(s => [s.seq, s.kind, s.start_sec]), [[1, 'screen', 0], [2, 'speech', 0.66], [3, 'speech', 9.5], [4, 'screen', 9.567], [5, 'speech', 30], [6, 'speech', 31]]);
  const okay = segments.find(s => s.text === 'Okay.');
  assert.deepEqual([okay.speaker_name, okay.speaker_label, okay.speaker_side], ['Arun', 'SPEAKER_00', 'team']);   // relabelled by the reviewer
  assert.equal(segments.find(s => /audit log/.test(s.text)).speaker_name, 'Ryan');
  assert.equal(segments[3].link, '"this" = Pro row (Sarah Mitchell)');
  const req = items.find(i => i.kind === 'requirement');
  assert.deepEqual([req.statement, req.topic_key, req.stance, req.said_by_name, req.said_by_side, req.t_sec, req.screen_file],
    ['Pro plan has 1 TB of storage', 'pro-plan-storage', 'agreed', 'Sarah Mitchell', 'client', 12, 'frames/t000009_567.jpg']);
  const change = items.find(i => i.kind === 'change');
  assert.deepEqual(change.details, { before: '500 GB', after: '1 TB' });
  assert.equal(change.statement, '500 GB → 1 TB');
  const act = items.find(i => i.kind === 'action_item');
  assert.equal(act.details.owner, 'The team, said by Arun');
  assert.equal(items.find(i => i.kind === 'question').details.asked_by, 'Sarah Mitchell');
  const fact = items.find(i => i.kind === 'fact');
  assert.deepEqual([fact.said_by_name, fact.topic_key], [null, 'starter-costs-10']);   // no topic from Claude: made from the words
  assert.doesNotMatch(JSON.stringify({ recording: { ...recording, participants: recording.participants.map(p => ({ ...p, label: null })) }, segments: segments.map(s => ({ ...s, speaker_label: null })), items: items.map(i => ({ ...i, said_by_label: null })) }), /SPEAKER_/);
});

test('recordingsUrl is the same server and project as the MCP address', () => {
  assert.equal(recordingsUrl('http://192.168.15.37:4330/mcp?project=kafa-ai'), 'http://192.168.15.37:4330/recordings?project=kafa-ai');
});

test('sendRecording sends begin, batches of lines and screens, then publish, and gives back the call number', async () => {
  const sent = [];
  const fetchFn = async (url, opts) => {
    const body = JSON.parse(opts.body);
    sent.push({ url, auth: opts.headers.Authorization, body });
    const answer = body.step === 'begin' ? { recording_id: 7, status: 'draft', redactions: 0 }
      : body.step === 'segments' ? { stored: body.segments.length, redactions: 0 }
        : { recording_id: 7, status: 'published', items: body.items.length, unverified: 0, superseded: 1, segments: 6, redactions: 0 };
    return { ok: true, status: 200, text: async () => JSON.stringify(answer) };
  };
  const r = await sendRecording(ANALYSIS, REVIEW, { sha256: SHA, sourceName: 'weekly.mp4', url: URL_OK, token: TOKEN, fetchFn, batch: 4 });
  assert.deepEqual(sent.map(s => s.body.step), ['begin', 'segments', 'segments', 'publish']);
  assert.ok(sent.every(s => s.url === 'http://127.0.0.1:4330/recordings?project=kafa-ai' && s.auth === `Bearer ${TOKEN}`));
  assert.deepEqual(sent.slice(1, 3).map(s => s.body.segments.length), [4, 2]);
  assert.equal(sent[3].body.segments_expected, 6);
  assert.equal(sent[3].body.reviewed_by, 'Arun');
  assert.deepEqual(r, { call: 7, items: 5, unverified: 0, superseded: 1, segments: 6, redactions: 0 });
});

test('sendRecording passes the server\'s plain refusal on, without the token', async () => {
  const fetchFn = async () => ({ ok: false, status: 409, text: async () => JSON.stringify({ error: 'This recording is already in the team brain as call #3 ("Weekly")' }) });
  await assert.rejects(sendRecording(ANALYSIS, REVIEW, { sha256: SHA, url: URL_OK, token: TOKEN, fetchFn }), e => /already in the team brain as call #3/.test(e.message) && !e.message.includes(TOKEN));
});

test('an item without a quote (questions have none) gets the exact line its speaker said at that moment', () => {
  const a = { ...ANALYSIS, questions: [{ t: 10, question: 'Is 1 TB enough?', asked_by: 'SPEAKER_01', answer: null }] };
  const { items } = toRecording(a, REVIEW, { sha256: SHA });
  const q = items.find(i => i.kind === 'question');
  assert.equal(q.quote, 'We want the pro plan, but the storage must be 1 terabyte, not 500 gigabytes');
  const far = toRecording({ ...a, questions: [{ t: 50, question: 'Later?', asked_by: 'SPEAKER_01' }] }, REVIEW, { sha256: SHA }).items.find(i => i.kind === 'question');
  assert.equal(far.quote, '', 'no line of that speaker near that time: no quote is made up');
});
