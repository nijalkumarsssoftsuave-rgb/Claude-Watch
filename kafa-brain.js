'use strict';
/*
 * kafa-brain.js: the way from Claude Watch to the team's Kafa Brain server (the MCP server in Docker, ../kafa-brain).
 * The user's choice on 2026-12-30 ("connect the video split with our mcp"): video reports go into the Kafa brain through that
 * server, so they follow the same rules, versions and log as every developer's report. Neon is reached only by the server.
 *
 * Plain fetch, no packages: the server answers each MCP request (JSON-RPC over HTTP POST) on its own, with plain JSON.
 * Settings, each one from the first place that has it: the environment, .env here, then kafa-brain.json here.
 *   kafa-brain.json  {"url", "token"}: goes into the bundle (bundle.js), so every developer's Claude Watch finds the server
 *                    with no setup. The team token in it is shared with the team on purpose, like .mcp.json in the repos.
 *   KAFA_BRAIN_URL    default http://192.168.15.40:4330/mcp?project=kafa-ai (the server on the office network)
 *   KAFA_BRAIN_TOKEN  the team token (KAFA_TOKEN in ../kafa-brain/.env). Never printed. Reading works without one (2026-12-31:
 *                     "No key needed. You only need the office network"); sending a client call still needs it.
 * One request per call, nothing runs by itself: every tool call that reads or writes wakes Neon for a few minutes.
 *
 * Client calls (the user's choice, 2026-12-30: "Review, then publish", "Everything as text"): after someone who was on the call
 * checked the names in the Videos tab, sendRecording() sends the call to POST /recordings on the same server (not an MCP tool):
 * begin → the transcript lines and screens in batches → publish. toRecording() makes that from analysis.json and the review:
 * every line and item carries the real name of who said it; a speaker label (SPEAKER_01) is never sent as a name and is replaced
 * by the name inside any text. Nothing is sent while a voice has no name.
 *
 *   node kafa-brain.js check      lists the tools (Neon stays asleep), then loads the project context once (wakes Neon)
 */
const fs = require('node:fs');
const path = require('node:path');

const ENV_FILE = path.join(__dirname, '.env');
const SHARED_FILE = path.join(__dirname, 'kafa-brain.json');
const DEFAULT_URL = 'http://192.168.15.40:4330/mcp?project=kafa-ai';
const WAIT = 60_000;                               // the server waits for Neon, and a sleeping Neon takes a few seconds to wake
const TOOLS = ['get_context', 'search', 'get_entry', 'report'];

/** KEY=value from .env (quotes, "export" and comments allowed). */
function fromFile(file, key) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return ''; }
  for (const line of text.split(/\r?\n/)) {
    const m = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=\\s*(.*?)\\s*$`).exec(line);
    if (m) return m[1].replace(/^(['"])(.*)\1$/, '$2').trim();
  }
  return '';
}

/** kafa-brain.json, or {} when it is missing or broken. */
function readShared(file = SHARED_FILE) {
  try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); return j && typeof j === 'object' ? j : {}; } catch { return {}; }
}

/** Where the server is, and the team token ('' when there is none: then you can only read). */
function settings({ env = process.env, file = ENV_FILE, shared = SHARED_FILE } = {}) {
  const team = readShared(shared);
  // TEAM_BRAIN_* are the names from before the rename to Kafa brain (2026-12-30); an old .env keeps working.
  const one = key => (env[key] || '').trim() || fromFile(file, key);
  const get = (key, field) => one(`KAFA_BRAIN_${key}`) || one(`TEAM_BRAIN_${key}`) || String(team[field] || '').trim();
  return { url: get('URL', 'url') || DEFAULT_URL, token: get('TOKEN', 'token') };
}

let nextId = 1;

/** One JSON-RPC request. Errors are in plain words and never contain the token. */
async function rpc(method, params, { url, token, fetchFn = fetch, timeout = WAIT } = {}) {
  if (url === undefined || token === undefined) { const s = settings(); url = url ?? s.url; token = token ?? s.token; }
  let u;
  try { u = new URL(url); } catch { throw new Error('KAFA_BRAIN_URL is not a valid http:// address.'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('KAFA_BRAIN_URL must start with http:// or https://');
  const hide = s => (token ? String(s).split(token).join('****') : String(s));
  let res, body;
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
      signal: AbortSignal.timeout(timeout),
    });
    body = await res.text();
  } catch (e) {
    const code = (e.cause && e.cause.code) || e.name;
    if (code === 'ECONNREFUSED') throw new Error(`The Kafa Brain server is not running at ${u.host}. Start it: cd kafa-brain && docker compose up -d`);
    if (code === 'TimeoutError') throw new Error(`The Kafa Brain server at ${u.host} did not answer within ${timeout / 1000} s.`);
    throw new Error(hide(`Could not reach the Kafa Brain server at ${u.host}: ${code || e.message}`));
  }
  if (res.status === 401 && !token) throw new Error('The Kafa Brain server wants a key for this. Ask whoever runs it for the team token and put it in kafa-brain.json.');
  if (res.status === 401) throw new Error('The Kafa Brain server refused the team token. Copy KAFA_TOKEN from kafa-brain/.env into KAFA_BRAIN_TOKEN.');
  if (res.status === 403) throw new Error(`The Kafa Brain server refused this project (${u.searchParams.get('project') || 'none'}). It must be listed in kafa-brain/config/rules.json.`);
  if (!res.ok) throw new Error(hide(`The Kafa Brain server answered ${res.status}: ${body.slice(0, 200)}`));
  // Plain JSON, or one Server-Sent Event when a server prefers streams.
  const json = body.trimStart().startsWith('{') ? body : (/^data:\s*(.*)$/m.exec(body) || [])[1];
  let msg;
  try { msg = JSON.parse(json); } catch { throw new Error('The Kafa Brain server did not answer in JSON.'); }
  if (msg.error) throw new Error(hide(`Kafa Brain: ${msg.error.message || 'error'}`));
  return msg.result;
}

/** Calls one of the server's tools and gives back its text. A tool error rejects with the tool's own words. */
async function callTool(name, args, opts) {
  const r = await rpc('tools/call', { name, arguments: args }, opts);
  const out = ((r && r.content) || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
  if (r && r.isError) throw new Error(out || `The tool ${name} failed.`);
  return out;
}

/** Proves the whole way: the server, the token, the project, and (through get_context) Neon behind it. */
async function check(opts = {}) {
  const t0 = Date.now();
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-watch', version: '1' } }, opts);
  const tools = ((await rpc('tools/list', {}, opts)) || {}).tools || [];
  const names = tools.map(t => t.name);
  const missing = TOOLS.filter(n => !names.includes(n));
  if (missing.length) throw new Error(`The server at that address is not the Kafa Brain: it has no ${missing.join(', ')} tool.`);
  const listed = Date.now() - t0;
  const context = await callTool('get_context', {}, opts);
  let project = '';
  try { project = JSON.parse(context).project.slug; } catch { project = new URL(opts.url || settings().url).searchParams.get('project') || ''; }
  const info = (init && init.serverInfo) || {};
  return { server: [info.name, info.version].filter(Boolean).join(' '), tools: names, project, context, listedMs: listed, ms: Date.now() - t0 };
}

// ---------------------------------------------------------------- client calls

const LABEL = /\bSPEAKER_\d+\b/g;
const NOLABEL = '?';                               // lines speaker detection could not give to a voice
const BATCH = 200;                                 // lines and screens per request (the server takes at most 200)
const BATCH_BYTES = 1_500_000;
const day = ms => new Date(ms || Date.now()).toISOString().slice(0, 10);
const str = v => (v === null || v === undefined ? '' : String(v)).trim();
const slug = text => str(text).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9]+/g, ' ').trim().split(' ').slice(0, 6).join('-').slice(0, 80);
const list = v => (Array.isArray(v) ? v.filter(Boolean) : []);

/** The voices in the order they first speak, then any the report named that never spoke. */
function voicesOf(a) {
  const order = [];
  for (const l of list(a.transcript)) { const k = l.speaker || NOLABEL; if (!order.includes(k)) order.push(k); }
  return order;
}

/** What the review form starts with: each voice with the report's guess and what it says first, the doubts, the call date. */
function reviewOf(a) {
  const byLabel = Object.fromEntries(list(a.speakers).filter(p => p.label).map(p => [p.label, p]));
  const voices = voicesOf(a).map((label, i) => {
    const p = byLabel[label] || {};
    const lines = list(a.transcript).filter(l => (l.speaker || NOLABEL) === label);
    return {
      label, voice: label === NOLABEL ? 'Speech not given to a voice' : `Voice ${i + 1}`,
      name: str(p.name), role: str(p.role), side: ['client', 'team'].includes(p.side) ? p.side : 'unknown', evidence: str(p.evidence),
      screen: str(p.screen_name), lines: lines.length, first_at: lines.length ? lines[0].start : null,
      sample: lines.slice(0, 3).map(l => str(l.text)).join(' / ').slice(0, 300),
    };
  });
  return {
    title: str(a.title) || str(a.video && a.video.name), call_date: str(a.call_date) || day(a.video && a.video.added),
    voices, only_on_screen: list(a.only_on_screen).map(str),
    doubts: list(a.speaker_doubts).map(d => ({ t: d.t, label: d.label, text: str(d.text), likely: d.likely || null, why: str(d.why) })),
  };
}

/**
 * The three parts the server stores, from analysis.json and the review:
 * review = { reviewed_by, call_date, title?, speakers: { SPEAKER_00: { name, side, role } }, relabel: [{ t, from, to }] }.
 * Throws in plain words while a voice has no name or the reviewer is unnamed.
 */
function toRecording(a, review, { sha256, sourceName } = {}) {
  const r = review || {};
  const reviewer = str(r.reviewed_by);
  if (!reviewer) throw new Error('Type your name as the person who checked this call.');
  const guess = Object.fromEntries(list(a.speakers).filter(p => p.label).map(p => [p.label, p]));
  const people = {};
  const missing = [];
  voicesOf(a).forEach((label, i) => {
    const given = (r.speakers || {})[label] || {};
    const name = str(given.name);
    if (!name || /^speaker[_ ]?\d+$/i.test(name)) { missing.push(label === NOLABEL ? 'the speech not given to a voice' : `Voice ${i + 1}`); return; }
    const g = guess[label] || {};
    people[label] = { label: label === NOLABEL ? null : label, name, role: str(given.role ?? g.role),
      side: ['client', 'team'].includes(given.side) ? given.side : 'unknown', evidence: str(g.evidence) || 'named by the reviewer' };
  });
  if (missing.length) throw new Error(`Name every voice before sending: ${missing.join(', ')} ${missing.length > 1 ? 'have' : 'has'} no name.`);
  const nameOf = label => (label && people[label] ? people[label].name : null);
  const sideOf = label => (label && people[label] ? people[label].side : null);
  const named = text => str(text).replace(LABEL, l => nameOf(l) || 'a voice without a name');

  // The reviewer's label fixes: the line nearest to t (within 1.5 s) that has the old label gets the new one; so does an item there.
  const fixes = list(r.relabel).filter(f => f.from && f.to && people[f.to]);
  const fixed = (label, t) => {
    const f = fixes.find(x => x.from === label && Math.abs(Number(x.t) - Number(t)) <= 1.5);
    return f ? f.to : label;
  };
  const lines = list(a.transcript).map(l => ({ ...l }));
  for (const f of fixes) {
    const hit = lines.filter(l => l.speaker === f.from).sort((x, y) => Math.abs(x.start - f.t) - Math.abs(y.start - f.t))[0];
    if (hit && Math.abs(hit.start - f.t) <= 1.5) hit.speaker = f.to;
  }

  const parts = [
    ...list(a.frames).map((f, i) => ({ order: [Number(f.t) || 0, 0, i], kind: 'screen', start_sec: Number(f.t) || 0, end_sec: Math.max(Number(f.to ?? f.t) || 0, Number(f.t) || 0),
      text: str(f.screen_text), screen_file: f.file || null, visual: named(f.visual) || null, link: named(f.link) || null })),
    ...lines.filter(l => str(l.text)).map((l, i) => {
      const label = l.speaker || NOLABEL;
      return { order: [Number(l.start) || 0, 1, i], kind: 'speech', start_sec: Number(l.start) || 0, end_sec: Math.max(Number(l.end) || 0, Number(l.start) || 0),
        speaker_label: l.speaker || null, speaker_name: nameOf(label), speaker_side: sideOf(label), text: str(l.text) };
    }),
  ].sort((x, y) => x.order[0] - y.order[0] || x.order[1] - y.order[1] || x.order[2] - y.order[2]);
  const segments = parts.map(({ order, ...rest }, i) => ({ seq: i + 1, ...rest }));

  // No quote (questions have none in the report): the exact line that speaker said at that moment (within 3 s), never made up.
  const lineAt = (label, t) => {
    if (!label || !Number.isFinite(Number(t))) return '';
    const gap = l => Math.max(Number(l.start) - t, t - Number(l.end), 0);
    const hit = lines.filter(l => l.speaker === label && gap(l) <= 3).sort((x, y) => gap(x) - gap(y))[0];
    return hit ? str(hit.text) : '';
  };
  const item = (kind, d, statement, extra = {}) => {
    const label = d.said_by ? fixed(d.said_by, d.t) : null;
    return {
      kind, topic_key: slug(d.topic) || slug(statement), statement: named(statement),
      said_by_name: nameOf(label), said_by_side: sideOf(label), said_by_label: label, t_sec: Number(d.t) || 0,
      quote: str(d.quote) || lineAt(label, Number(d.t)), screen_file: d.screen || null, details: {}, ...extra,
    };
  };
  const stance = s => (['agreed', 'asked', 'rejected', 'open'].includes(s) ? s : null);
  const items = [
    ...list(a.requirements).map(d => item('requirement', d, d.requirement, { stance: stance(d.status) })),
    ...list(a.decisions).map(d => item('decision', d, d.decision)),
    ...list(a.action_items).map(d => item('action_item', d, d.task, { details: { ...(d.owner ? { owner: named(d.owner) } : {}), ...(d.due ? { due: str(d.due) } : {}) } })),
    ...list(a.changes).map(d => item('change', d, `${str(d.before)} → ${str(d.after)}`, { details: { before: named(d.before), after: named(d.after) } })),
    ...list(a.facts).map(d => item('fact', d, d.fact)),
    ...list(a.questions).map(d => item('question', { ...d, said_by: d.asked_by }, d.question,
      { details: { ...(d.asked_by ? { asked_by: nameOf(fixed(d.asked_by, d.t)) || named(d.asked_by) } : {}), ...(d.answer ? { answer: named(d.answer) } : {}) } })),
  ].filter(i => i.statement);

  const v = a.video || {};
  const recording = {
    title: str(r.title) || str(a.title) || str(v.name) || 'Call recording',
    kind: str(a.kind).split('|')[0].trim() || 'client call',
    call_date: str(r.call_date) || str(a.call_date) || day(v.added),
    duration_sec: Number(v.duration) || null, language: str(v.language),
    summary: named(a.summary),
    participants: Object.values(people).filter(p => p.label !== null || p.name),
    notes: {
      unclear: list(a.unclear).map(named), only_on_screen: list(a.only_on_screen).map(named), only_said: list(a.only_said).map(named),
      open_questions: list(a.questions).filter(q => !q.answer).map(q => named(q.question)),
    },
    source_name: str(sourceName) || str(v.name), source_sha256: sha256, uploaded_by: 'Claude Watch',
    pipeline: { ...(a.made_by || {}), relabelled_by_reviewer: fixes.length },
  };
  return { recording, segments, items };
}

/** POST /recordings on the server of the MCP address, same project. */
function recordingsUrl(url) {
  const u = new URL(url);
  u.pathname = u.pathname.replace(/\/mcp\/?$/, '') + '/recordings';
  return u.toString();
}

/** One step of sending a call. Errors in plain words, never with the token. */
async function postStep(body, { url, token, fetchFn = fetch, timeout = WAIT }) {
  const u = new URL(url);
  const hide = s => String(s).split(token).join('****');
  let res, text;
  try {
    res = await fetchFn(recordingsUrl(url), {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(body), signal: AbortSignal.timeout(timeout),
    });
    text = await res.text();
  } catch (e) {
    const code = (e.cause && e.cause.code) || e.name;
    if (code === 'ECONNREFUSED') throw new Error(`The Kafa Brain server is not running at ${u.host}. Nothing was sent; try again when it runs.`);
    if (code === 'TimeoutError') throw new Error(`The Kafa Brain server at ${u.host} did not answer within ${timeout / 1000} s. Nothing is visible to the team yet; send again.`);
    throw new Error(hide(`Could not reach the Kafa Brain server at ${u.host}: ${code || e.message}`));
  }
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (res.status === 401) throw new Error('The Kafa Brain server refused the team token in kafa-brain.json.');
  if (res.status === 404 && !json.error) throw new Error(`The Kafa Brain server at ${u.host} is too old to take calls: its owner must update it (docker compose up -d --build).`);
  if (!res.ok) throw new Error(hide(json.error || `The Kafa Brain server answered ${res.status}: ${String(text).slice(0, 200)}`));
  return json;
}

/** Sends one reviewed call. Resolves with { call, items, unverified, superseded, segments, redactions }. */
async function sendRecording(analysis, review, { sha256, sourceName, url, token, fetchFn, timeout, batch = BATCH } = {}) {
  if (url === undefined || token === undefined) { const s = settings(); url = url ?? s.url; token = token ?? s.token; }
  if (!token) throw new Error('KAFA_BRAIN_TOKEN is missing. Put it in kafa-brain.json next to this file (ask whoever runs the Kafa Brain server)');
  if (!/^[0-9a-f]{64}$/.test(String(sha256))) throw new Error('The recording file is missing, so it cannot be identified.');
  const { recording, segments, items } = toRecording(analysis, review, { sha256, sourceName });
  const opts = { url, token, fetchFn, timeout };
  const begun = await postStep({ step: 'begin', recording }, opts);
  let redactions = begun.redactions || 0;
  for (let i = 0; i < segments.length;) {
    const part = [];
    let bytes = 0;
    while (i < segments.length && part.length < batch) {
      const size = JSON.stringify(segments[i]).length;
      if (part.length && bytes + size > BATCH_BYTES) break;
      part.push(segments[i]); bytes += size; i++;
    }
    redactions += (await postStep({ step: 'segments', recording_id: begun.recording_id, segments: part }, opts)).redactions || 0;
  }
  const done = await postStep({ step: 'publish', recording_id: begun.recording_id, reviewed_by: String(review.reviewed_by).trim(), segments_expected: segments.length, items }, opts);
  return { call: done.recording_id, items: done.items, unverified: done.unverified, superseded: done.superseded, segments: done.segments, redactions: redactions + (done.redactions || 0) };
}

module.exports = { settings, readShared, fromFile, rpc, callTool, check, DEFAULT_URL, reviewOf, toRecording, sendRecording, recordingsUrl };

if (require.main === module && process.argv[2] === 'check') {
  const s = settings();
  console.log(`\n  Asking the Kafa Brain server at ${new URL(s.url).host} (project ${new URL(s.url).searchParams.get('project')})…`);
  check(s).then(r => {
    console.log(`  Server: ${r.server}   Tools: ${r.tools.join(', ')}   (${r.listedMs} ms, Neon not touched)`);
    console.log(`  Neon through the server: project context loaded in ${((r.ms - r.listedMs) / 1000).toFixed(1)} s, ${r.context.length} characters.`);
    console.log(`  Connected. Total ${(r.ms / 1000).toFixed(1)} s.\n`);
  }, e => { console.error(`  Not connected: ${e.message}\n`); process.exit(1); });
}
