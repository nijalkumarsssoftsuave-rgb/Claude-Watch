'use strict';
// Google Drive links: the file id, the download (straight, behind Google's "can't scan for viruses" page, resumed),
// and the plain messages when Google does not give the video. Google is replaced by a fake fetch: no network here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { driveId, downloadUrl, download } = require('../drive.js');
const { tempDir } = require('./helpers.js');

const ID = '1gxj1f5mmiYI4k5m6hifudVtYOAiMhsyf';
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmp42'), Buffer.alloc(5000, 7)]);

/** A Response as Google sends it; `url` is where the redirects ended. */
function reply(body, { status = 200, headers = {}, url = downloadUrl(ID) } = {}) {
  const r = new Response(body, { status, headers });
  Object.defineProperty(r, 'url', { value: url });
  return r;
}
function video(buf = MP4, extra = {}) {
  return reply(buf, { headers: { 'content-type': 'video/mp4', 'content-length': String(buf.length),
    'content-disposition': `attachment; filename="call.mp4"; filename*=UTF-8''HR%20L%26D%20call%20%C3%A9.mp4`, ...extra } });
}
const html = (text, opts) => reply(`<!DOCTYPE html><html><body>${text}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' }, ...opts });

test('finds the file id in every kind of Drive link, and says why when there is none', () => {
  for (const link of [`https://drive.google.com/file/d/${ID}/view?usp=sharing`, `https://drive.google.com/file/d/${ID}`, `drive.google.com/file/d/${ID}/view`,
    `https://drive.google.com/open?id=${ID}`, `https://drive.google.com/uc?id=${ID}&export=download`, `https://docs.google.com/file/d/${ID}/edit`,
    `https://drive.usercontent.google.com/download?id=${ID}&export=download`, `  https://drive.google.com/file/d/${ID}/view  `]) {
    assert.equal(driveId(link).id, ID, link);
  }
  assert.match(driveId('').problem, /Paste/);
  assert.match(driveId('https://example.com/file/d/abc').problem, /not a Google Drive link/);
  assert.match(driveId('https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUvWxYz').problem, /folder/);
  assert.match(driveId('https://drive.google.com/file/d/short/view').problem, /No video/);
  assert.match(driveId('not a link at all').problem, /not a Google Drive link/);
});

test('a shared video is saved with its own name from Google, and the progress is told along the way', async () => {
  const file = path.join(tempDir(), 'source.mp4');
  const asked = [], seen = [];
  const r = await download(ID, file, { fetchFn: async (url, opts) => { asked.push({ url, opts }); return video(); },
    onStart: s => seen.push(['start', s.name, s.total]), onProgress: (got, total) => seen.push([got, total]) });
  assert.equal(asked.length, 1);
  assert.equal(asked[0].url, downloadUrl(ID));
  assert.match(asked[0].url, /^https:\/\/drive\.usercontent\.google\.com\/download\?id=[\w-]+&export=download&confirm=t$/);
  assert.equal(asked[0].opts.headers.Range, undefined, 'a new download asks for the whole file');
  assert.equal(r.name, 'HR L&D call é.mp4', 'the UTF-8 name wins over the plain one');
  assert.equal(r.size, MP4.length);
  assert.deepEqual(fs.readFileSync(file), MP4);
  assert.deepEqual(seen[0], ['start', 'HR L&D call é.mp4', MP4.length]);
  assert.deepEqual(seen.at(-1), [MP4.length, MP4.length]);
});

test('behind Google\'s "cannot scan this file for viruses" page, the form on it is sent and the video comes', async () => {
  const file = path.join(tempDir(), 'source.mp4');
  const asked = [];
  const page = html(`<p>Google Drive can't scan this file for viruses.</p>
    <form id="download-form" action="https://drive.usercontent.google.com/download" method="get">
      <input type="submit" value="Download anyway"><input type="hidden" name="id" value="${ID}">
      <input type="hidden" name="export" value="download"><input type="hidden" name="confirm" value="t">
      <input type="hidden" name="uuid" value="0a1b2c3d-aaaa"></form>`);
  await download(ID, file, { fetchFn: async url => { asked.push(url); return asked.length === 1 ? page : video(); } });
  assert.equal(asked.length, 2);
  const u = new URL(asked[1]);
  assert.equal(u.origin + u.pathname, 'https://drive.usercontent.google.com/download');
  assert.equal(u.searchParams.get('uuid'), '0a1b2c3d-aaaa');
  assert.equal(u.searchParams.get('id'), ID);
  assert.deepEqual(fs.readFileSync(file), MP4);
});

test('a form that would send us to another site is never followed', async () => {
  const file = path.join(tempDir(), 'source.mp4');
  const asked = [];
  const page = html(`<form id="download-form" action="https://evil.example/steal"><input type="hidden" name="id" value="${ID}"></form>`);
  await assert.rejects(download(ID, file, { fetchFn: async url => { asked.push(url); return page; } }), /Anyone with the link/);
  assert.equal(asked.length, 1);
});

test('a video that is not shared with "Anyone with the link" gets a plain message saying what to change in Drive', async () => {
  const file = path.join(tempDir(), 'source.mp4');
  const signIn = () => html('<p>Sign in</p>', { url: 'https://accounts.google.com/v3/signin/identifier?continue=x' });
  for (const answer of [signIn, () => reply('nope', { status: 403 }), () => reply('gone', { status: 404 }), () => html('<p>Sorry, the file you have requested does not exist.</p>')]) {
    await assert.rejects(download(ID, file, { fetchFn: async () => answer() }), e => {
      assert.match(e.message, /Anyone with the link/);
      return true;
    });
    assert.equal(fs.existsSync(file), false, 'nothing half saved is left');
  }
});

test('when Google says too many people downloaded the file today, the message says so', async () => {
  const file = path.join(tempDir(), 'source.mp4');
  const page = html('<p>Sorry, you can\'t view or download this file at this time.</p><p>Too many users have viewed or downloaded this file recently.</p>');
  await assert.rejects(download(ID, file, { fetchFn: async () => page }), /Too many people downloaded this file/);
});

test('a file that is not an MP4 is refused and removed', async () => {
  const file = path.join(tempDir(), 'source.mp4');
  const pdf = reply(Buffer.from('%PDF-1.7 not a video at all, just a document'), { headers: { 'content-type': 'application/pdf' } });
  await assert.rejects(download(ID, file, { fetchFn: async () => pdf }), /not an MP4/);
  assert.equal(fs.existsSync(file), false);
});

test('a video bigger than the limit is refused before anything is saved', async () => {
  const file = path.join(tempDir(), 'source.mp4');
  await assert.rejects(download(ID, file, { maxSize: 1000, fetchFn: async () => video() }), /bigger than/);
  assert.equal(fs.existsSync(file), false);
});

test('a download stopped half way goes on from where it stopped, and starts over when Google sends the whole file', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'source.mp4');
  fs.writeFileSync(file, MP4.subarray(0, 2000));
  const asked = [];
  const rest = MP4.subarray(2000);
  const r = await download(ID, file, { from: 2000, fetchFn: async (url, opts) => {
    asked.push(opts.headers.Range);
    return reply(rest, { status: 206, headers: { 'content-type': 'video/mp4', 'content-length': String(rest.length), 'content-range': `bytes 2000-${MP4.length - 1}/${MP4.length}` } });
  } });
  assert.deepEqual(asked, ['bytes=2000-']);
  assert.equal(r.size, MP4.length);
  assert.deepEqual(fs.readFileSync(file), MP4);

  fs.writeFileSync(file, Buffer.from('half of something old'));
  await download(ID, file, { from: 21, fetchFn: async () => video() });
  assert.deepEqual(fs.readFileSync(file), MP4, 'a 200 answer to a Range request replaces what was there');
});

test('a connection that breaks in the middle is an error that keeps what came, so it can go on later', async () => {
  const file = path.join(tempDir(), 'source.mp4');
  let reads = 0;
  const broken = new ReadableStream({ pull(c) { if (reads++ === 0) c.enqueue(new Uint8Array(MP4.subarray(0, 1000))); else c.error(new Error('socket hang up')); } });
  const res = reply(broken, { headers: { 'content-type': 'video/mp4', 'content-length': String(MP4.length) } });
  await assert.rejects(download(ID, file, { fetchFn: async () => res }), e => { assert.equal(e.resumable, true); return true; });
  assert.equal(fs.statSync(file).size, 1000);
});
