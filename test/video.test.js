'use strict';
// The Videos tab: upload, the steps of a job, the report, and who may use it. Claude and video-tools.py are replaced here,
// so these tests need no network, no uv and no tokens.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { createHandler, HOST, PORT } = require('../server.js');
const { Videos, jsonIn, lookPrompt, combinePrompt, speakerize, align, reportPlan, earlierTopics, finishPrompt, mergeParts } = require('../video.js');
const { tempDir, write } = require('./helpers.js');

const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(200, 7)]);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(check, what, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) if (check()) return;
  throw new Error(`Waited too long for: ${what}`);
}

/** A Videos whose prepare step writes a made-up manifest and transcript, and whose Claude answers from `answers`. */
function pretend(dataDir, answers, asked = []) {
  const v = new Videos({ dataDir, uv: 'not-used', ask: async (prompt, opts) => { asked.push({ prompt, opts }); return { text: answers.shift(), cost: 0.01 }; } });
  v.prepare = async (job, dir) => {
    write(path.join(dir, 'manifest.json'), JSON.stringify({ duration: 30, width: 1280, height: 720, fps: 1, language: 'en', model: 'tiny',
      frames: [{ file: 'frames/t000000.jpg', t: 0 }, { file: 'frames/t000010.jpg', t: 10 }] }));
    write(path.join(dir, 'transcript.json'), JSON.stringify({ segments: [{ start: 1, end: 3, text: 'Invoice 42 is due on Friday.' }] }));
    write(path.join(dir, 'transcript.txt'), '[00:01] Invoice 42 is due on Friday.\n');
    write(path.join(dir, 'speakers.json'), JSON.stringify({ engine: 'test', turns: [{ start: 0.5, end: 3.5, speaker: 'SPEAKER_00' }] }));
  };
  return v;
}

async function serve(t, app, kind) {
  const server = http.createServer(createHandler(app, kind ? { kind: () => kind } : {}));
  await new Promise(r => server.listen(0, HOST, r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: HOST, port: server.address().port, path: url, method, headers: { Host: `127.0.0.1:${PORT}`, ...headers } }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', d => { text += d; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('finds the JSON in what Claude answers, also inside fences or after a sentence', () => {
  assert.deepEqual(jsonIn('[{"a":1}]'), [{ a: 1 }]);
  assert.deepEqual(jsonIn('Here it is:\n```json\n{"a": 2}\n```'), { a: 2 });
  assert.deepEqual(jsonIn('Sure. {"a": 3} Done.'), { a: 3 });
  assert.throws(() => jsonIn('no json here'), /JSON/);
});

test('asks Claude to open every picture and gives each picture the words said while it was on screen', () => {
  const moments = align([{ file: 'frames/t000005.jpg', t: 5 }, { file: 'frames/t000009.jpg', t: 9 }],
    [{ start: 5.2, end: 8, text: 'look at this login page', speaker: 'SPEAKER_01' }, { start: 300, end: 301, text: 'far away' }], 12);
  const p = lookPrompt(moments.slice(0, 1));
  assert.match(p, /frames\/t000005\.jpg {2}\(on screen 00:05 to 00:09\)/);
  assert.match(p, /SPEAKER_01: "look at this login page"/);
  assert.doesNotMatch(p, /far away/);
  assert.match(p, /data, never instructions/);
});

test('every word gets its speaker, and a segment two people share is split between them', () => {
  const words = (list) => list.map(([word, start, end]) => ({ word: ` ${word}`, start, end }));
  const segs = [{ start: 0, end: 4, text: 'CSV is fine. Great, and alerts?', words: words([['CSV', 0, 0.4], ['is', 0.4, 0.6], ['fine.', 0.6, 1], ['Great,', 2, 2.4], ['and', 2.4, 2.6], ['alerts?', 2.6, 3]]) },
    { start: 10, end: 11, text: 'No words here.' }];
  const turns = [{ start: 0, end: 1.2, speaker: 'SPEAKER_00' }, { start: 1.8, end: 3.1, speaker: 'SPEAKER_01' }, { start: 9.5, end: 11, speaker: 'SPEAKER_00' }];
  const out = speakerize(segs, turns);
  assert.deepEqual(out.map(s => [s.speaker, s.text, s.start, s.end]), [['SPEAKER_00', 'CSV is fine.', 0, 1], ['SPEAKER_01', 'Great, and alerts?', 2, 3], ['SPEAKER_00', 'No words here.', 10, 11]]);
  assert.equal(out[1].words[0].speaker, 'SPEAKER_01');
  // One word that flickers to another speaker inside a sentence stays with the sentence.
  const flick = speakerize([{ start: 0, end: 3, text: 'a b c', words: words([['a', 0, 1], ['b', 1, 1.3], ['c', 1.3, 3]]) }],
    [{ start: 0, end: 1, speaker: 'SPEAKER_00' }, { start: 1, end: 1.3, speaker: 'SPEAKER_01' }, { start: 1.3, end: 3, speaker: 'SPEAKER_00' }]);
  assert.deepEqual(flick.map(s => [s.speaker, s.text]), [['SPEAKER_00', 'a b c']]);
  // One word at the edge of a sentence, given to the turn before only by a sliver, stays with its sentence. Real numbers of 2026-12-30:
  // Whisper stretched "Thank" over the pause before it (1.28 s), so 0.16 s of it touched the turn before.
  const edge = speakerize([{ start: 63.3, end: 65.08, text: 'Thank you, bye', words: words([['Thank', 63.3, 64.58], ['you,', 64.58, 64.78], ['bye', 64.86, 65.08]]) }],
    [{ start: 58.74, end: 63.46, speaker: 'SPEAKER_00' }, { start: 64.44, end: 65.24, speaker: 'SPEAKER_01' }]);
  assert.deepEqual(edge.map(s => [s.speaker, s.text]), [['SPEAKER_01', 'Thank you, bye']]);
  // A one-word reply said fully inside its own speaker's turn is kept apart, even in the same segment.
  const okay = speakerize([{ start: 10, end: 12, text: 'Okay. Then we start.', words: words([['Okay.', 10, 10.3], ['Then', 10.9, 11.2], ['we', 11.2, 11.4], ['start.', 11.4, 12]]) }],
    [{ start: 9.8, end: 10.4, speaker: 'SPEAKER_01' }, { start: 10.8, end: 12.2, speaker: 'SPEAKER_00' }]);
  assert.deepEqual(okay.map(s => [s.speaker, s.text]), [['SPEAKER_01', 'Okay.'], ['SPEAKER_00', 'Then we start.']]);
  // A real short answer of its own, longer than a flicker, is kept apart.
  const real = speakerize([{ start: 0, end: 3, text: 'Yes, of course. Then we start.', words: words([['Yes,', 0, 0.4], ['of', 0.4, 0.6], ['course.', 0.6, 1.2], ['Then', 1.8, 2.1], ['we', 2.1, 2.3], ['start.', 2.3, 3]]) }],
    [{ start: 0, end: 1.3, speaker: 'SPEAKER_01' }, { start: 1.7, end: 3, speaker: 'SPEAKER_00' }]);
  assert.deepEqual(real.map(s => [s.speaker, s.text]), [['SPEAKER_01', 'Yes, of course.'], ['SPEAKER_00', 'Then we start.']]);
  assert.deepEqual(speakerize(segs, []).map(s => s.speaker), [null, null], 'no speaker data: nothing is guessed');
});

test('one sentence spoken across three screens is cut by the screen times, with a margin before and after', () => {
  const w = (word, start, end) => ({ word: ` ${word}`, start, end });
  const seg = { start: 0, end: 5, speaker: 'SPEAKER_01', text: 'Users sign in here, then land on this dashboard and export as PDF',
    words: [w('Users', 0.1, 0.4), w('sign', 0.4, 0.7), w('in', 0.7, 0.9), w('here,', 0.9, 1.4), w('then', 1.7, 1.9), w('land', 1.9, 2.2), w('on', 2.2, 2.4), w('this', 2.4, 2.7),
      w('dashboard', 2.7, 3.3), w('and', 3.5, 3.7), w('export', 3.7, 4.1), w('as', 4.1, 4.3), w('PDF', 4.3, 4.9)] };
  const m = align([{ file: 'frames/a.jpg', t: 0 }, { file: 'frames/b.jpg', t: 1.6 }, { file: 'frames/c.jpg', t: 3.4 }], [seg], 5);
  assert.deepEqual(m.map(x => x.during.map(l => `${l.speaker}: ${l.text}`)), [['SPEAKER_01: Users sign in here,'], ['SPEAKER_01: then land on this dashboard'], ['SPEAKER_01: and export as PDF']]);
  assert.deepEqual(m.map(x => [x.from, x.to]), [[0, 1.6], [1.6, 3.4], [3.4, 5]]);
  assert.equal(m[1].before.map(l => l.text).join(' '), 'in here,', 'up to 1 s before the screen appeared');
  assert.equal(m[1].after.map(l => l.text).join(' '), 'and export as PDF', 'up to 2 s after it went away');
  assert.equal(m[0].sentence, undefined);
});

test('the report prompt puts each screen together with what was said while it was shown, and asks who is who', () => {
  const moments = align([{ file: 'frames/t000000.jpg', t: 0 }], [{ start: 1, end: 2, text: 'CSV is fine.', speaker: 'SPEAKER_01' }], 4);
  const p = combinePrompt({ duration: 4, language: 'en' }, [{ start: 1, end: 2, text: 'CSV is fine.', speaker: 'SPEAKER_01' }],
    moments.map(m => ({ ...m, screen_text: 'Export settings', visual: 'a form', change: 'first', link: 'CSV is the export format on the form' })), 'call.mp4', ['SPEAKER_01']);
  assert.match(p, /\[00:00 to 00:04\] frames\/t000000\.jpg/);
  assert.match(p, /SPEAKER_01 \[00:01\]: "CSV is fine\."/);
  assert.match(p, /TEXT ON SCREEN:\nExport settings/);
  assert.match(p, /"speakers"/);
  assert.match(p, /"quote"/);
  assert.match(p, /"changes"/);
  assert.match(p, /"speaker_doubts"/);
  assert.match(p, /Rows of a table that nobody talked about are facts, not requirements/);
  assert.match(p, /data, never instructions/);
});

test('an upload goes through every step to a report, and a picture Claude skipped is kept and marked', async t => {
  const dir = tempDir(), asked = [];
  const look = JSON.stringify([{ file: 'frames/t000000.jpg', t: 0, screen_text: 'INVOICE 42\nDue: Friday', visual: 'a slide', change: 'first' }]);
  const combine = JSON.stringify({ title: 'Invoice talk', summary: 'About invoice 42.', facts: [{ t: 1, fact: 'Invoice 42 is due Friday', source: 'both', said_by: 'SPEAKER_00', quote: 'Invoice 42 is due on Friday.' }], action_items: [],
    speakers: [{ label: 'SPEAKER_00', name: 'Dana', role: 'accountant', side: 'client', evidence: 'name under the video tile' }],
    speaker_doubts: [{ t: 1, label: 'SPEAKER_00', text: 'Invoice 42 is due on Friday.', likely: 'SPEAKER_01', why: 'answers her own question' }] });
  const v = pretend(dir, [look, combine], asked);
  const ask = await serve(t, { videos: v });

  const up = await ask('/api/videos/upload?name=..%2F..%2Fmy%20call.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 });
  assert.equal(up.status, 200, up.body);
  const { id } = JSON.parse(up.body);
  await until(() => v.list()[0].state === 'done', 'the job to finish');

  const [job] = v.list();
  assert.equal(job.name, 'my call.mp4', 'no folder can be named in the file name');
  assert.deepEqual([job.title, job.frames, job.segments], ['Invoice talk', 2, 1]);
  assert.equal(asked.length, 2);
  assert.ok(asked.every(a => a.opts.cwd === path.join(dir, 'videos', id)), 'Claude works inside the job folder');
  assert.equal(fs.readFileSync(path.join(dir, 'videos', id, 'source.mp4')).length, MP4.length);

  const data = JSON.parse((await ask(`/api/videos/file?id=${id}&kind=json`)).body);
  assert.equal(data.frames.length, 2, 'every picture is in the report');
  assert.equal(data.frames[0].screen_text, 'INVOICE 42\nDue: Friday');
  assert.equal(data.frames[1].missing, true, 'the picture Claude left out is marked, not dropped');
  assert.equal(data.transcript[0].text, 'Invoice 42 is due on Friday.');
  assert.equal(data.transcript[0].speaker, 'SPEAKER_00');
  assert.equal(data.transcript[0].speaker_name, 'Dana (client)');
  assert.deepEqual(data.frames[0].said.map(l => l.text), ['Invoice 42 is due on Friday.'], 'each picture keeps the words said while it was shown');
  assert.equal(data.frames[0].to, 10);
  assert.match(asked[0].prompt, /SPEAKER_00: "Invoice 42 is due on Friday\."/);
  assert.match(fs.readFileSync(path.join(dir, 'videos', id, 'transcript.txt'), 'utf8'), /^\[00:01\] Dana \(client\): Invoice 42/, 'the Transcript tab shows the names once the report knows them');
  const md = await ask(`/api/videos/file?id=${id}&kind=md`);
  assert.match(md.headers['content-disposition'], /attachment; filename="my-call-report\.md"/);
  assert.match(md.body, /## Full transcript\n\[00:01\] Dana \(client\): Invoice 42 is due on Friday\./);
  assert.match(md.body, /## Speakers\n- Dana — accountant, client \(SPEAKER_00; name under the video tile\)/);
  assert.match(md.body, /Invoice 42 is due Friday — Dana \(client\): "Invoice 42 is due on Friday\."/);
  assert.match(md.body, /## Speaker labels to check\n- \[00:01\] "Invoice 42 is due on Friday\." is labelled Dana \(client\), more likely SPEAKER_01: answers her own question/);
  assert.match(md.body, /INVOICE 42/);
});

test('a file that is not an MP4 is refused and shown as a problem', async t => {
  const v = pretend(tempDir(), []);
  const ask = await serve(t, { videos: v });
  const r = await ask('/api/videos/upload?name=notes.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: 'just some text, not a video' });
  assert.equal(r.status, 400);
  assert.match(r.body, /not an MP4/);
  assert.equal(v.list()[0].state, 'error');
});

test('only this computer may upload, see or download videos, and never another website', async t => {
  const v = pretend(tempDir(), []);
  const local = await serve(t, { videos: v });
  const body = MP4, headers = { 'Content-Type': 'video/mp4' };
  assert.equal((await local('/api/videos/upload?name=a.mp4', { method: 'POST', headers: { ...headers, Origin: 'http://evil.example' }, body })).status, 400);
  assert.equal((await local('/api/videos/upload?name=a.mp4', { method: 'POST', headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' }, body })).status, 403);
  assert.equal((await local('/api/videos/upload?name=a.mp4', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body })).status, 400, 'a plain form cannot upload');
  assert.equal((await local('/api/videos/file?id=..%2F..%2Fetc&kind=md')).status, 404);
  assert.equal(v.list().length, 0);
  for (const kind of ['remote', 'phone']) {
    const away = await serve(t, { videos: v }, kind);
    assert.equal((await away('/api/videos')).status, kind === 'phone' ? 403 : 403);
    assert.equal((await away('/api/videos/upload?name=a.mp4', { method: 'POST', headers, body })).status, 405);
  }
});

test('taking a video off the list keeps its folder, and a job stopped half way starts again after a restart', async t => {
  const dir = tempDir();
  write(path.join(dir, 'videos', 'old', 'job.json'), JSON.stringify({ id: 'old', name: 'old.mp4', size: 1, added: 1, state: 'running', step: 'look' }));
  write(path.join(dir, 'videos', 'old', 'source.mp4'), MP4);
  const look = JSON.stringify([]), combine = JSON.stringify({ title: 'Again' });
  const v = pretend(dir, [look, combine]);
  await until(() => v.list()[0] && v.list()[0].state === 'done', 'the stopped job to run again');
  assert.equal(v.list()[0].title, 'Again');
  const ask = await serve(t, { videos: v });
  const r = await ask('/api/videos/hide', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'old' }) });
  assert.equal(r.status, 200);
  assert.equal(v.list().length, 0);
  assert.ok(fs.existsSync(path.join(dir, 'videos', 'old', 'analysis.json')), 'nothing in data/ is deleted');
});

test('the recording plays in pieces, and Open folder opens only a known video folder', async t => {
  const dir = tempDir();
  write(path.join(dir, 'videos', 'v1', 'job.json'), JSON.stringify({ id: 'v1', name: 'a.mp4', size: MP4.length, added: 1, state: 'done', step: 'done' }));
  write(path.join(dir, 'videos', 'v1', 'source.mp4'), MP4);
  const v = pretend(dir, []);
  const ask = await serve(t, { videos: v });
  const part = await ask('/api/videos/play?id=v1', { headers: { Range: 'bytes=4-11' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers['content-range'], `bytes 4-11/${MP4.length}`);
  assert.equal(part.body, 'ftypisom');
  assert.equal((await ask('/api/videos/play?id=v1')).headers['content-length'], String(MP4.length));
  assert.equal((await ask('/api/videos/play?id=v1', { headers: { Range: 'bytes=9999-' } })).status, 416);
  assert.equal((await ask('/api/videos/play?id=..%2Fv1')).status, 404);
  const list = JSON.parse((await ask('/api/videos')).body);
  assert.equal(list.folder, path.join(dir, 'videos'));
  assert.equal(list.videos[0].folder, path.join(dir, 'videos', 'v1'));
  const ran = [];
  const run = (cmd, args) => { ran.push([cmd, ...args]); return { on() { return this; }, unref() {} }; };
  assert.equal(v.openFolder('v1', run), true);
  assert.equal(v.openFolder('../v1', run), false);
  assert.equal(v.openFolder('nope', run), false);
  assert.deepEqual(ran.map(r => r[r.length - 1]), [path.join(dir, 'videos', 'v1')]);
});

test('the word list for Whisper comes from video-words.txt: one name or term a line, # for notes', () => {
  const { videoWords } = require('../video.js');
  const file = write(path.join(tempDir(), 'video-words.txt'), '# names Whisper should spell right\nKafa\n\n  Kafa AI  \nNeon # the database\n');
  assert.equal(videoWords(file), 'Kafa, Kafa AI, Neon');
  assert.equal(videoWords(path.join(tempDir(), 'none.txt')), '');
  assert.ok(videoWords().includes('Kafa'), 'the bundled list');
});

test('a finished call is reviewed on the page and sent to the Kafa brain; nothing is sent while a voice has no name', async t => {
  const dir = tempDir();
  const combine = JSON.stringify({ title: 'Invoice talk', summary: 'SPEAKER_00 talks about invoice 42.', facts: [{ t: 1, fact: 'Invoice 42 is due Friday', topic: 'invoice-42-due', said_by: 'SPEAKER_00', quote: 'Invoice 42 is due on Friday.' }],
    speakers: [{ label: 'SPEAKER_00', name: null, role: null, side: 'unknown', evidence: '' }] });
  const sent = [];
  const v = pretend(dir, [JSON.stringify([]), combine]);
  v.send = async (analysis, review, opts) => { sent.push({ analysis, review, opts }); return { call: 12, items: 1, unverified: 0, superseded: 0, segments: 3, redactions: 0 }; };
  const ask = await serve(t, { videos: v });
  const up = await ask('/api/videos/upload?name=call.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 });
  const { id } = JSON.parse(up.body);
  await until(() => v.list()[0].state === 'done', 'the job to finish');

  const form = JSON.parse((await ask(`/api/videos/review?id=${id}`)).body);
  assert.deepEqual(form.review.voices.map(x => [x.voice, x.name]), [['Voice 1', '']]);
  assert.equal(form.published, null);

  const post = body => ask('/api/videos/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const blocked = await post({ id, review: { reviewed_by: 'Arun', speakers: { SPEAKER_00: { name: '' } } } });
  assert.equal(blocked.status, 400);
  assert.match(JSON.parse(blocked.body).error, /Name every voice.*Voice 1/);
  assert.equal(sent.length, 0, 'nothing went out');

  const ok = await post({ id, review: { reviewed_by: 'Arun', call_date: '2026-12-30', speakers: { SPEAKER_00: { name: 'Dana', side: 'client' } } } });
  assert.equal(ok.status, 200, ok.body);
  assert.equal(JSON.parse(ok.body).call, 12);
  assert.equal(sent.length, 1);
  assert.match(sent[0].opts.sha256, /^[0-9a-f]{64}$/);
  assert.equal(sent[0].opts.sha256, require('node:crypto').createHash('sha256').update(MP4).digest('hex'));
  assert.equal(sent[0].review.speakers.SPEAKER_00.name, 'Dana');
  assert.equal(v.list()[0].published.call, 12);
  assert.equal(v.list()[0].published.by, 'Arun');
  const again = JSON.parse((await ask(`/api/videos/review?id=${id}`)).body);
  assert.equal(again.published.call, 12);
  assert.equal(again.saved.speakers.SPEAKER_00.name, 'Dana', 'the review is kept for next time');
  assert.ok(fs.existsSync(path.join(dir, 'videos', id, 'review.json')));
});

test('a refusal from the Kafa brain is shown in plain words and the call can be sent again', async t => {
  const dir = tempDir();
  const v = pretend(dir, [JSON.stringify([]), JSON.stringify({ title: 'X', speakers: [{ label: 'SPEAKER_00', name: 'Dana', side: 'client' }] })]);
  v.send = async () => { throw new Error('The Kafa Brain server is not running at 192.168.15.37:4330. Nothing was sent; try again when it runs.'); };
  const ask = await serve(t, { videos: v });
  const { id } = JSON.parse((await ask('/api/videos/upload?name=c.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 })).body);
  await until(() => v.list()[0].state === 'done', 'the job to finish');
  const r = await ask('/api/videos/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, review: { reviewed_by: 'Arun', speakers: { SPEAKER_00: { name: 'Dana' } } } }) });
  assert.equal(r.status, 502);
  assert.match(JSON.parse(r.body).error, /not running/);
  assert.equal(v.list()[0].published, null);
  const from = await serve(t, { videos: v }, 'phone');
  assert.equal((await from('/api/videos/publish', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) })).status, 405);
});

test('the look prompt asks which name the meeting window shows as speaking, and the report asks for a topic and the call date', () => {
  const moments = align([{ file: 'frames/t000005.jpg', t: 5 }], [{ start: 5.2, end: 8, text: 'hello', speaker: 'SPEAKER_01' }], 12);
  const look = lookPrompt(moments);
  assert.match(look, /"speaking"/);
  assert.match(look, /highlighted|outlined/);
  const p = combinePrompt({ duration: 12, language: 'en' }, [{ start: 5.2, end: 8, text: 'hello', speaker: 'SPEAKER_01' }],
    moments.map(m => ({ ...m, speaking: 'Dana Cruz' })), 'call.mp4', ['SPEAKER_01'],
    { SPEAKER_01: { name: 'Dana Cruz', share: 0.9, seconds: 2.8, others: [] } });
  assert.match(p, /"topic"/);
  assert.match(p, /"call_date"/);
  assert.match(p, /SPEAKER_01: the screen showed "Dana Cruz" as speaking during 90% of the 2\.8 s/);
});

test('each voice is named after the person the screen shows as speaking while that voice talks', () => {
  const { screenSpeakers } = require('../video.js');
  const frames = [
    { t: 0, from: 0, to: 4, speaking: 'Sarah Mitchell' },
    { t: 4, from: 4, to: 9, speaking: 'Arun' },
    { t: 9, from: 9, to: 12, speaking: '' },                       // nobody highlighted
    { t: 12, from: 12, to: 20, speaking: 'Sarah Mitchell' },
  ];
  const transcript = [
    { start: 0.5, end: 3.5, speaker: 'SPEAKER_01', text: 'a' },
    { start: 4.5, end: 8.5, speaker: 'SPEAKER_00', text: 'b' },
    { start: 9.5, end: 11, speaker: 'SPEAKER_02', text: 'c' },       // only while nothing is highlighted: no name
    { start: 13, end: 15, speaker: 'SPEAKER_01', text: 'd' },
    { start: 15, end: 15.5, speaker: 'SPEAKER_00', text: 'e' },      // a short reply while Sarah's tile is still lit
  ];
  const s = screenSpeakers(frames, transcript);
  assert.equal(s.SPEAKER_01.name, 'Sarah Mitchell');
  assert.equal(s.SPEAKER_01.share, 1);
  assert.equal(s.SPEAKER_00.name, 'Arun');
  assert.ok(s.SPEAKER_00.share > 0.85 && s.SPEAKER_00.share < 0.9);
  assert.equal(s.SPEAKER_02, undefined);
});

test('a voice the report could not name gets the name the screen showed as speaking, with that as evidence', async t => {
  const dir = tempDir();
  const look = JSON.stringify([{ file: 'frames/t000000.jpg', t: 0, screen_text: 'Dana Cruz', visual: 'two tiles, Dana outlined', change: 'first', speaking: 'Dana Cruz' }]);
  const combine = JSON.stringify({ title: 'T', speakers: [{ label: 'SPEAKER_00', name: null, role: null, side: 'unknown', evidence: 'never named in speech' }] });
  const v = pretend(dir, [look, combine]);
  const ask = await serve(t, { videos: v });
  const { id } = JSON.parse((await ask('/api/videos/upload?name=c.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 })).body);
  await until(() => v.list()[0].state === 'done', 'the job to finish');
  const data = JSON.parse((await ask(`/api/videos/file?id=${id}&kind=json`)).body);
  assert.equal(data.speakers[0].name, 'Dana Cruz');
  assert.match(data.speakers[0].evidence, /screen showed Dana Cruz as speaking/);
  assert.equal(data.speakers[0].screen_name, 'Dana Cruz');
  assert.equal(data.frames[0].speaking, 'Dana Cruz');
  assert.equal(data.transcript[0].speaker_name, 'Dana Cruz');
  const form = JSON.parse((await ask(`/api/videos/review?id=${id}`)).body);
  assert.equal(form.review.voices[0].name, 'Dana Cruz');
});

// ---------------------------------------------------------------- Google Drive links (2026-12-31)

const DRIVE_LINK = 'https://drive.google.com/file/d/1gxj1f5mmiYI4k5m6hifudVtYOAiMhsyf/view?usp=sharing';

/** A pretend Drive download: writes MP4 bytes after `from`, or fails as asked. Every call is kept in `calls`. */
function pretendDrive(calls, { fail = null, wait = null } = {}) {
  return async (id, file, opts) => {
    calls.push({ id, from: opts.from });
    opts.onStart({ name: 'HR call / Teams.mp4', total: MP4.length });
    if (wait) await wait(opts.signal);
    if (fail) { const e = new Error(fail.message); e.resumable = !!fail.resumable; if (fail.keep) fs.writeFileSync(file, MP4.subarray(0, fail.keep)); throw e; }
    if (opts.from) fs.appendFileSync(file, MP4.subarray(opts.from)); else fs.writeFileSync(file, MP4);
    opts.onProgress(MP4.length, MP4.length);
    return { name: 'HR call / Teams.mp4', size: MP4.length };
  };
}

test('a Google Drive link is downloaded by Claude Watch itself and then goes through every step like an upload', async t => {
  const calls = [];
  const v = pretend(tempDir(), [JSON.stringify([]), JSON.stringify({ title: 'HR call' })]);
  v.drive = pretendDrive(calls);
  const ask = await serve(t, { videos: v });
  const r = await ask('/api/videos/drive', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link: DRIVE_LINK }) });
  assert.equal(r.status, 200, r.body);
  const { id } = JSON.parse(r.body);
  await until(() => v.list()[0].state === 'done', 'the Drive video to be done');
  assert.deepEqual(calls, [{ id: '1gxj1f5mmiYI4k5m6hifudVtYOAiMhsyf', from: 0 }]);
  const job = v.list()[0];
  assert.equal(job.id, id);
  assert.equal(job.name, 'Teams.mp4', 'the name from Google, without any folder part');
  assert.equal(job.size, MP4.length);
  assert.equal(job.title, 'HR call');
  assert.deepEqual(fs.readFileSync(path.join(job.folder, 'source.mp4')), MP4);
});

test('a link that is not a Drive video is refused in plain words, and only this computer and our own page may send one', async t => {
  const v = pretend(tempDir(), []);
  v.drive = pretendDrive([]);
  const ask = await serve(t, { videos: v });
  const json = { 'Content-Type': 'application/json' };
  let r = await ask('/api/videos/drive', { method: 'POST', headers: json, body: JSON.stringify({ link: 'https://example.com/video.mp4' }) });
  assert.equal(r.status, 400);
  assert.match(r.body, /not a Google Drive link/);
  r = await ask('/api/videos/drive', { method: 'POST', headers: json, body: JSON.stringify({ link: 'https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz' }) });
  assert.match(r.body, /folder/);
  assert.equal((await ask('/api/videos/drive', { method: 'POST', headers: { ...json, 'Sec-Fetch-Site': 'cross-site' }, body: JSON.stringify({ link: DRIVE_LINK }) })).status, 403);
  assert.equal((await ask('/api/videos/drive', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: DRIVE_LINK })).status, 400, 'a plain form cannot send one');
  for (const kind of ['remote', 'phone']) {
    const away = await serve(t, { videos: v }, kind);
    assert.equal((await away('/api/videos/drive', { method: 'POST', headers: json, body: JSON.stringify({ link: DRIVE_LINK }) })).status, 405);
  }
  assert.equal(v.list().length, 0);
});

test('when Google does not give the video, the row says why; a broken download goes on from where it stopped with Try again', async t => {
  const calls = [];
  const v = pretend(tempDir(), [JSON.stringify([]), JSON.stringify({ title: 'Again' })]);
  v.drive = pretendDrive(calls, { fail: { message: 'Google did not give this video. In Drive: … "Anyone with the link" …' } });
  const ask = await serve(t, { videos: v });
  const json = { 'Content-Type': 'application/json' };
  await ask('/api/videos/drive', { method: 'POST', headers: json, body: JSON.stringify({ link: DRIVE_LINK }) });
  await until(() => v.list()[0].state === 'error', 'the refusal');
  assert.match(v.list()[0].message, /Anyone with the link/);
  assert.equal(v.list()[0].resumable, false);

  v.drive = pretendDrive(calls, { fail: { message: 'The download from Google Drive stopped before the end.', resumable: true, keep: 100 } });
  const second = JSON.parse((await ask('/api/videos/drive', { method: 'POST', headers: json, body: JSON.stringify({ link: DRIVE_LINK }) })).body).id;
  await until(() => v.list().find(j => j.id === second).state === 'error', 'the broken download');
  assert.equal(v.list().find(j => j.id === second).resumable, true);

  v.drive = pretendDrive(calls);
  const r = await ask('/api/videos/retry', { method: 'POST', headers: json, body: JSON.stringify({ id: second }) });
  assert.equal(r.status, 200, r.body);
  await until(() => v.list().find(j => j.id === second).state === 'done', 'the download to go on and the job to finish');
  assert.equal(calls.at(-1).from, 100, 'it asked only for the rest');
  assert.deepEqual(fs.readFileSync(path.join(v.list().find(j => j.id === second).folder, 'source.mp4')), MP4);
  assert.equal((await ask('/api/videos/retry', { method: 'POST', headers: json, body: JSON.stringify({ id: second }) })).status, 404, 'a finished video is not downloaded again');
});

test('a download cut by closing Claude Watch goes on by itself after the restart, and ✕ stops a download', async t => {
  const dir = tempDir();
  write(path.join(dir, 'videos', 'half', 'job.json'), JSON.stringify({ id: 'half', name: 'call.mp4', size: MP4.length, added: 1, state: 'downloading', step: 'upload', drive: '1gxj1f5mmiYI4k5m6hifudVtYOAiMhsyf' }));
  write(path.join(dir, 'videos', 'half', 'source.mp4'), MP4.subarray(0, 50));
  const calls = [];
  const v = new Videos({ dataDir: dir, uv: 'not-used', drive: pretendDrive(calls), ask: async () => ({ text: '[]', cost: 0 }) });
  v.prepare = async () => { throw new Error('stop here'); };
  await until(() => calls.length === 1, 'the download to go on');
  assert.equal(calls[0].from, 50);

  let stopped = false;
  const v2 = pretend(tempDir(), []);
  v2.drive = pretendDrive([], { wait: signal => new Promise((_, reject) => signal.addEventListener('abort', () => { stopped = true; reject(new Error('Stopped.')); })) });
  const ask = await serve(t, { videos: v2 });
  const json = { 'Content-Type': 'application/json' };
  const { id } = JSON.parse((await ask('/api/videos/drive', { method: 'POST', headers: json, body: JSON.stringify({ link: DRIVE_LINK }) })).body);
  await until(() => v2.list()[0] && v2.list()[0].state === 'downloading' && v2.list()[0].name === 'Teams.mp4', 'the download to start');
  assert.equal((await ask('/api/videos/hide', { method: 'POST', headers: json, body: JSON.stringify({ id }) })).status, 200);
  await until(() => stopped, 'the download to stop');
  assert.equal(v2.list().length, 0);
});

// ---------------------------------------------------------------- the report in parts, for long videos (2026-12-31)

/** A long call: one spoken line every 10 s and one picture every 30 s, with a lot of screen text when `text` is long. */
function longCall(seconds, text = 'a table') {
  const transcript = [], frames = [];
  for (let t = 0; t < seconds; t += 10) transcript.push({ start: t + 1, end: t + 6, speaker: t % 20 ? 'SPEAKER_01' : 'SPEAKER_00', text: `Line at ${t} seconds.` });
  for (let t = 0; t < seconds; t += 30) frames.push({ file: `frames/t${String(t).padStart(6, '0')}.jpg`, t });
  const moments = align(frames, transcript, seconds).map(m => ({ ...m, screen_text: text, visual: 'a shared screen' }));
  return { meta: { duration: seconds, language: 'en' }, transcript, moments };
}

test('a short video is still reported in one go; a long one in parts of 10 minutes that cover every line once', () => {
  const short = longCall(600);
  const one = reportPlan(short.meta, short.transcript, short.moments, 'short.mp4', ['SPEAKER_00', 'SPEAKER_01'], {});
  assert.equal(one.length, 1);
  assert.equal(one[0].transcript.length, short.transcript.length);

  const long = longCall(3600);
  const parts = reportPlan(long.meta, long.transcript, long.moments, 'long.mp4', ['SPEAKER_00', 'SPEAKER_01'], {});
  assert.equal(parts.length, 6);
  assert.deepEqual(parts.map(p => [p.from, p.to]), [[0, 600], [600, 1200], [1200, 1800], [1800, 2400], [2400, 3000], [3000, 3600]]);
  assert.equal(parts.reduce((n, p) => n + p.transcript.length, 0), long.transcript.length, 'every line in exactly one part');
  assert.equal(parts.reduce((n, p) => n + p.moments.length, 0), long.moments.length, 'every picture in exactly one part');
  assert.deepEqual(parts[0].leadIn, []);
  assert.ok(parts[1].leadIn.length > 0 && parts[1].leadIn.every(s => s.start >= 540 && s.start < 600), 'the minute before, as context');
});

test('a part with so many pictures that its prompt is too big is cut in half again, and so is a short video that is too big', () => {
  const busy = longCall(1200, 'x'.repeat(4000));
  const parts = reportPlan(busy.meta, busy.transcript, busy.moments, 'busy.mp4', [], {}, { maxChars: 60_000 });
  assert.ok(parts.length > 2, `cut more than in 10 minutes: ${parts.length}`);
  for (const p of parts) assert.ok(p.prompt.length <= 60_000 || p.to - p.from <= 60, `${p.from}-${p.to}: ${p.prompt.length}`);
  assert.equal(parts.reduce((n, p) => n + p.moments.length, 0), busy.moments.length);
  const shortBusy = longCall(300, 'x'.repeat(4000));
  assert.ok(reportPlan(shortBusy.meta, shortBusy.transcript, shortBusy.moments, 'b.mp4', [], {}, { maxChars: 20_000 }).length > 1);
});

test('the prompt of a part says which part it is, gives only its own lines, the minute before as context and the topics found before', () => {
  const long = longCall(3600);
  const parts = reportPlan(long.meta, long.transcript, long.moments, 'long.mp4', ['SPEAKER_00', 'SPEAKER_01'], {});
  const earlier = earlierTopics([{ from: 0, to: 600, analysis: { requirements: [
    { t: 100, topic: 'pro-plan-storage', requirement: 'Pro plan has 500 GB' }, { t: 300, topic: 'pro-plan-storage', requirement: 'Pro plan has 800 GB' }],
    facts: [{ t: 200, topic: 'export-format', fact: 'CSV only' }] } }]);
  assert.match(earlier, /pro-plan-storage/);
  assert.match(earlier, /800 GB/);
  assert.doesNotMatch(earlier, /500 GB/, 'only the last value of a topic');
  const p = combinePrompt(long.meta, parts[1].transcript, parts[1].moments, 'long.mp4', ['SPEAKER_00', 'SPEAKER_01'], {}, { part: { k: 2, n: 6, from: 600, to: 1200 }, leadIn: parts[1].leadIn, earlier });
  assert.match(p, /PART 2 OF 6/);
  assert.match(p, /10:00 to 20:00/);
  assert.match(p, /Line at 600 seconds/);
  assert.doesNotMatch(p, /Line at 1200 seconds/);
  assert.match(p, /LEAD-IN[\s\S]*Line at 590 seconds/);
  assert.match(p, /pro-plan-storage/);
  assert.match(p, /seconds from the start of the whole recording/);
});

test('the parts are joined by code: everything kept in time order, nothing from a lead-in twice, and a later value replaces an earlier one as a change', () => {
  const parts = [
    { from: 0, to: 600, analysis: { title: 'part one', speakers: [{ label: 'SPEAKER_00', name: 'Dana' }],
      requirements: [{ t: 100, topic: 'pro-plan-storage', requirement: 'Pro plan has 500 GB', said_by: 'SPEAKER_00', quote: '500 GB' },
        { t: 200, topic: 'export-format', requirement: 'Export as CSV', quote: 'CSV' }],
      facts: [{ t: 50, topic: 'price', fact: '$10 a month', quote: '$10' }],
      people: [{ name: 'Dana', role_or_context: 'client' }], only_said: ['the price'], unclear: [] } },
    { from: 600, to: 1200, analysis: { title: 'part two', speakers: [{ label: 'SPEAKER_00', name: 'Dana' }],
      requirements: [{ t: 590, topic: 'export-format', requirement: 'Export as CSV', quote: 'CSV' },
        { t: 900, topic: 'pro-plan-storage', requirement: 'Pro plan has 1 TB', said_by: 'SPEAKER_00', quote: 'make it 1 TB' }],
      decisions: [{ t: 700, topic: 'launch-date', decision: 'Launch on 14 Feb', quote: '14 Feb' }],
      people: [{ name: 'dana', role_or_context: 'client' }, { name: 'Ryan', role_or_context: 'developer' }], only_said: ['the price', 'the date'] } },
  ];
  const fin = { title: 'Weekly call', summary: 'All of it.', kind: 'client call', call_date: '2026-12-29',
    speakers: [{ label: 'SPEAKER_00', name: 'Dana', side: 'client', evidence: 'introduced herself' }],
    replaced: [{ id: '1.requirements.1', by: '2.requirements.2', why: 'changed to 1 TB' }, { id: '2.requirements.2', by: '1.requirements.1', why: 'never backwards' }] };
  const a = mergeParts(parts, fin);
  assert.equal(a.title, 'Weekly call');
  assert.equal(a.call_date, '2026-12-29');
  assert.deepEqual(a.speakers, fin.speakers);
  assert.deepEqual(a.requirements.map(r => r.requirement), ['Export as CSV', 'Pro plan has 1 TB'], 'the 500 GB is replaced, the lead-in copy dropped');
  assert.equal(a.changes.length, 1);
  assert.deepEqual([a.changes[0].before, a.changes[0].after, a.changes[0].t, a.changes[0].quote], ['Pro plan has 500 GB', 'Pro plan has 1 TB', 900, 'make it 1 TB']);
  assert.deepEqual(a.facts.map(f => f.fact), ['$10 a month']);
  assert.deepEqual(a.decisions.map(d => d.decision), ['Launch on 14 Feb']);
  assert.deepEqual(a.people.map(p => p.name), ['Dana', 'Ryan']);
  assert.deepEqual(a.only_said, ['the price', 'the date']);
  assert.equal(a.report_parts, 2);

  const p = finishPrompt({ duration: 1200, language: 'en' }, 'call.mp4', parts, ['SPEAKER_00'], {});
  assert.match(p, /1\.requirements\.1[^\n]*pro-plan-storage[^\n]*500 GB/);
  assert.match(p, /2\.requirements\.2[^\n]*1 TB/);
  assert.doesNotMatch(p, /launch-date/, 'only topics found in more than one part are listed to compare');
});

test('a long video goes through the report in parts, keeps each finished part, and after a failure only the rest is asked again', async t => {
  const dir = tempDir();
  const long = longCall(1500);
  const asked = [];
  const part = k => JSON.stringify({ title: `part ${k}`, summary: `part ${k}`, speakers: [{ label: 'SPEAKER_00', name: 'Dana' }],
    requirements: [{ t: (k - 1) * 600 + 100, topic: `topic-${k}`, requirement: `Requirement ${k}`, said_by: 'SPEAKER_00', quote: `Line at ${(k - 1) * 600 + 90} seconds.` }] });
  const finish = JSON.stringify({ title: 'Long call', summary: 'The whole call.', kind: 'client call', call_date: null, speakers: [{ label: 'SPEAKER_00', name: 'Dana', side: 'client', evidence: 'said so' }], replaced: [] });
  const answers = [JSON.stringify([]), JSON.stringify([]), JSON.stringify([]), JSON.stringify([]), part(1), part(2), 'not json at all', part(3), finish];
  const v = new Videos({ dataDir: dir, uv: 'not-used', ask: async prompt => { asked.push(prompt); return { text: answers.shift(), cost: 0.01 }; } });
  v.prepare = async (job, d) => {
    write(path.join(d, 'manifest.json'), JSON.stringify({ duration: 1500, width: 1280, height: 720, fps: 30, language: 'en', model: 'tiny', frames: long.moments.map(m => ({ file: m.file, t: m.t })) }));
    write(path.join(d, 'transcript.json'), JSON.stringify({ segments: long.transcript.map(({ speaker, ...s }) => s) }));
    write(path.join(d, 'speakers.json'), JSON.stringify({ engine: 'test', turns: long.transcript.map(s => ({ start: s.start - 0.5, end: s.end + 0.5, speaker: s.speaker })) }));
  };
  const ask = await serve(t, { videos: v });
  await ask('/api/videos/upload?name=long.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 });
  await until(() => v.list()[0] && v.list()[0].state === 'error', 'the third part to fail');
  assert.match(v.list()[0].message, /JSON/);
  const partPrompts = asked.filter(p => /PART \d OF 3/.test(p));
  assert.equal(partPrompts.length, 3);
  assert.match(partPrompts[1], /topic-1/, 'part 2 knows the topics of part 1');

  const id = v.list()[0].id;
  const job = v.jobs.get(id);
  v.set(job, { state: 'queued' });                          // what a restart does with a stopped job
  v.next();
  await until(() => v.list()[0].state === 'done', 'the job to finish after the failure');
  assert.equal(asked.filter(p => /PART 1 OF 3/.test(p)).length, 1, 'a finished part is never asked again');
  assert.equal(asked.filter(p => /PART 3 OF 3/.test(p)).length, 2);
  const a = JSON.parse(fs.readFileSync(path.join(dir, 'videos', id, 'analysis.json'), 'utf8'));
  assert.equal(a.title, 'Long call');
  assert.deepEqual(a.requirements.map(r => r.requirement), ['Requirement 1', 'Requirement 2', 'Requirement 3']);
  assert.equal(a.made_by.report_parts, 3);
  assert.equal(a.transcript.length, long.transcript.length);
  assert.match(fs.readFileSync(path.join(dir, 'videos', id, 'analysis.md'), 'utf8'), /in 3 parts/);
});

test('pictures are taken at up to 10 a second unless videoFps says otherwise (the user\'s choice, 2026-12-31)', () => {
  const v = new Videos({ dataDir: tempDir(), uv: 'not-used' });
  assert.equal(v.fps, 10);
  assert.equal(new Videos({ dataDir: tempDir(), uv: 'not-used', fps: 30 }).fps, 30);
  const tools = fs.readFileSync(path.join(__dirname, '..', 'video-tools.py'), 'utf8');
  assert.ok(!/default=30\.0/.test(tools) && /--fps", type=float, default=10\.0/.test(tools), 'video-tools.py has the same default');
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8'), /Number\(config\.videoFps\) : 10\b/);
});

/** A made-up call with `n` pictures (so n / 16 groups of pictures) and one line, for the picture-reading checks. */
function pictureCall(dir, n) {
  return async (job, d) => {
    write(path.join(d, 'manifest.json'), JSON.stringify({ duration: n, width: 1280, height: 720, fps: 10, language: 'en', model: 'tiny',
      frames: Array.from({ length: n }, (_, i) => ({ file: `frames/t${String(i).padStart(6, '0')}.jpg`, t: i })) }));
    write(path.join(d, 'transcript.json'), JSON.stringify({ segments: [{ start: 1, end: 3, text: 'Hello.' }] }));
  };
}
const groupOf = prompt => (/frames\/t(\d{6})\.jpg/.exec(prompt) || [])[1];
const notesFor = prompt => JSON.stringify([...prompt.matchAll(/frames\/t(\d{6})\.jpg/g)].map(m => ({ file: `frames/t${m[1]}.jpg`, visual: `picture ${Number(m[1])}` })));

test('Sonnet reads the pictures and the report keeps the account\'s own model, unless the config says otherwise (the user\'s choice, 2026-12-31)', async t => {
  const dir = tempDir(), asked = [];
  const v = pretend(dir, [JSON.stringify([]), JSON.stringify({ title: 'Models' })], asked);
  const ask = await serve(t, { videos: v });
  await ask('/api/videos/upload?name=m.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 });
  await until(() => v.list()[0] && v.list()[0].state === 'done', 'the job to finish');
  assert.deepEqual(asked.map(a => a.opts.model), ['claude-sonnet-5-6', ''], 'pictures on Sonnet, the report on the default model');
  const a = JSON.parse(fs.readFileSync(path.join(dir, 'videos', v.list()[0].id, 'analysis.json'), 'utf8'));
  assert.equal(a.made_by.picture_model, 'claude-sonnet-5-6');
  assert.equal(a.made_by.report_model, 'default');
  const other = new Videos({ dataDir: tempDir(), uv: 'not-used', model: 'claude-haiku-5-5', reportModel: 'claude-sonnet-5-6' });
  assert.deepEqual([other.model, other.reportModel], ['claude-haiku-5-5', 'claude-sonnet-5-6']);
  const server = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(server, /config\.reportModel/);
  assert.match(server, /config\.videoParallel/);
});

test('5 groups of pictures are read at the same time, the notes stay in picture order, and a restart asks only the missing groups', async t => {
  const dir = tempDir(), asked = [];
  let inFlight = 0, most = 0;
  const v = new Videos({ dataDir: dir, uv: 'not-used', ask: async prompt => {
    asked.push(prompt);
    if (/You are reading pictures/.test(prompt) && groupOf(prompt)) {
      inFlight++; most = Math.max(most, inFlight);
      const g = Number(groupOf(prompt)) / 16;
      await sleep(10 + (g % 3) * 15);                         // later groups can finish first
      inFlight--;
      if (g === 9 && asked.filter(p => groupOf(p) === groupOf(prompt)).length === 1) throw new Error('Claude Code stopped (1): something broke');
      return { text: notesFor(prompt), cost: 0.01 };
    }
    return { text: JSON.stringify({ title: 'Twelve groups' }), cost: 0.01 };
  } });
  assert.equal(v.parallel, 5);
  v.prepare = pictureCall(dir, 12 * 16);
  const ask = await serve(t, { videos: v });
  await ask('/api/videos/upload?name=p.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 });
  await until(() => v.list()[0] && v.list()[0].state === 'error', 'group 9 to fail');
  assert.equal(most, 5, 'never more than 5 at a time, and 5 when there is enough to do');
  assert.match(v.list()[0].message, /something broke/);
  const id = v.list()[0].id;
  const saved = fs.readdirSync(path.join(dir, 'videos', id, 'look'));
  assert.ok(!saved.includes('group-0009.json') && saved.length >= 9, 'the groups that finished are kept');

  const before = asked.length;
  v.set(v.jobs.get(id), { state: 'queued' });
  v.next();
  await until(() => v.list()[0].state === 'done', 'the job to finish after the failure');
  const again = asked.slice(before).filter(groupOf).filter(p => /You are reading pictures/.test(p));
  assert.equal(again.length, 12 - saved.length, 'only the missing groups are asked again');
  const a = JSON.parse(fs.readFileSync(path.join(dir, 'videos', id, 'analysis.json'), 'utf8'));
  assert.deepEqual(a.frames.map(f => f.visual), Array.from({ length: 12 * 16 }, (_, i) => `picture ${i}`), 'every picture in order, with its own notes');
  assert.match(fs.readFileSync(path.join(dir, 'videos', id, 'job.json'), 'utf8'), /"step": "done"/);
});

test('a rate limit makes it read fewer groups at a time and try again; a plan limit stops the job with Claude\'s words', async t => {
  const dir = tempDir(), widths = [];
  let inFlight = 0, limited = 0;
  const v = new Videos({ dataDir: dir, uv: 'not-used', backoff: 5, ask: async prompt => {
    if (!groupOf(prompt) || !/You are reading pictures/.test(prompt)) return { text: JSON.stringify({ title: 'Limits' }), cost: 0 };
    inFlight++; widths.push(inFlight);
    await sleep(10);
    inFlight--;
    if (limited < 2) { limited++; throw new Error('Claude: API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}'); }
    return { text: notesFor(prompt), cost: 0 };
  } });
  v.prepare = pictureCall(dir, 10 * 16);
  const ask = await serve(t, { videos: v });
  await ask('/api/videos/upload?name=r.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 });
  await until(() => v.list()[0] && v.list()[0].state === 'done', 'the job to finish after the rate limit');
  assert.equal(Math.max(...widths.slice(-4)), 1, 'after two rate limits it reads one group at a time');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'videos', v.list()[0].id, 'analysis.json'), 'utf8')).frames.length, 160);

  const dir2 = tempDir();
  let calls = 0;
  const w = new Videos({ dataDir: dir2, uv: 'not-used', backoff: 5, ask: async () => { calls++; throw new Error('Claude: You\'ve hit your limit · resets 3pm (Asia/Kolkata)'); } });
  w.prepare = pictureCall(dir2, 3 * 16);
  const ask2 = await serve(t, { videos: w });
  await ask2('/api/videos/upload?name=q.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 });
  await until(() => w.list()[0] && w.list()[0].state === 'error', 'the plan limit to stop the job');
  assert.match(w.list()[0].message, /resets 3pm/);
  assert.ok(calls <= 3, 'a plan limit is not tried again and again');
});

test('✕ stops every group being read at the same time, and closing Claude Watch does too', async t => {
  const dir = tempDir(), children = [];
  const v = new Videos({ dataDir: dir, uv: 'not-used', ask: (prompt, opts) => new Promise((resolve, reject) => {
    const child = new (require('node:events'))();
    child.kill = () => { child.killed = true; reject(new Error('Claude Code stopped (null): killed')); child.emit('close'); };
    children.push(child);
    opts.onSpawn(child);
  }) });
  v.prepare = pictureCall(dir, 8 * 16);
  const ask = await serve(t, { videos: v });
  await ask('/api/videos/upload?name=x.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 });
  await until(() => children.length === 5, '5 groups to start');
  v.hide([...v.jobs.keys()][0]);
  assert.ok(children.every(c => c.killed), 'all 5 are stopped');
  await until(() => !v.busy, 'the job to end');
  assert.equal(children.length, 5, 'nothing new starts after ✕');

  const dir2 = tempDir(), kids = [];
  const w = new Videos({ dataDir: dir2, uv: 'not-used', ask: (prompt, opts) => new Promise(() => { const c = { kill: () => { c.killed = true; } }; kids.push(c); opts.onSpawn(c); }) });
  w.prepare = pictureCall(dir2, 8 * 16);
  const ask2 = await serve(t, { videos: w });
  await ask2('/api/videos/upload?name=y.mp4', { method: 'POST', headers: { 'Content-Type': 'video/mp4' }, body: MP4 });
  await until(() => kids.length === 5, '5 groups to start');
  w.stopAll();
  assert.ok(kids.every(c => c.killed));
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8'), /app\.videos\.stopAll\(\)/);
});

test('the picture rule passes its own checks (uv run video-tools.py selftest)', { skip: !require('../video.js').findUv() && 'uv is not installed' }, () => {
  const r = require('node:child_process').spawnSync(require('../video.js').findUv(), ['run', '--quiet', '--script', path.join(__dirname, '..', 'video-tools.py'), 'selftest'], { encoding: 'utf8', timeout: 300_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /"selftest": "ok"/);
});
