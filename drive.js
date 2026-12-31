'use strict';
// Google Drive links for the Videos tab (asked for by the user on 2026-12-31: "It should automatically get the video from the
// link. It should not wait for the manual download"). Node's own fetch, no packages, no Google sign-in: it works for a video shared
// as "Anyone with the link", the same as a browser that is not signed in. Only Google's download address is ever asked; a form on
// Google's "cannot scan this file for viruses" page is followed only when it points back to Google.

const fs = require('node:fs');

const MAX_SIZE = 20 * 1024 ** 3;                 // the same 20 GB as an upload
const GOOGLE = /^(drive|docs|drive\.usercontent)\.google\.com$/;
const NOT_SHARED = 'Google did not give this video. In Drive: right click the video → Share → General access → "Anyone with the link", then add the link again.';
const TOO_MANY = 'Too many people downloaded this file from Google Drive today, so Google will not give it now. Try again later (Google lifts this within a day), or download the video and upload the MP4.';

class DriveError extends Error {
  constructor(message, { resumable = false } = {}) { super(message); this.resumable = resumable; }
}

/** The file id in a Google Drive link, or `{ problem }` in plain words. */
function driveId(text) {
  const t = String(text || '').trim();
  if (!t) return { problem: 'Paste the Google Drive link of the video.' };
  let u;
  try { u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`); } catch { return { problem: 'That is not a Google Drive link.' }; }
  if (!GOOGLE.test(u.hostname)) return { problem: 'That is not a Google Drive link.' };
  if (/\/folders\//.test(u.pathname)) return { problem: 'That is a folder. Open the video in Drive and use Share → Copy link on the video itself.' };
  const id = (u.pathname.match(/\/file\/d\/([\w-]+)/) || [])[1] || u.searchParams.get('id') || '';
  return /^[\w-]{20,}$/.test(id) ? { id } : { problem: 'No video found in this link. In Drive use Share → Copy link on the video.' };
}

/** Google's download address for a file id; confirm=t skips the virus-scan page for big files. */
function downloadUrl(id) {
  return `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
}

/** The file name Google gives (the UTF-8 one first), or ''. */
function nameOf(disposition) {
  const d = String(disposition || '');
  const star = d.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (star) { try { return decodeURIComponent(star[1].trim()); } catch { /* the plain name below */ } }
  const plain = d.match(/filename\s*=\s*"([^"]*)"/i) || d.match(/filename\s*=\s*([^;]+)/i);
  return plain ? plain[1].trim() : '';
}

const unhtml = s => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i')); return m ? unhtml(m[1]) : null; };

/** The address behind Google's "Download anyway" form, only when it points back to Google; else null. */
function formUrl(page) {
  const form = page.match(/<form\b[^>]*id\s*=\s*"download-form"[^>]*>([\s\S]*?)<\/form>/i);
  if (!form) return null;
  let u;
  try { u = new URL(attr(form[0], 'action') || ''); } catch { return null; }
  if (u.protocol !== 'https:' || !GOOGLE.test(u.hostname)) return null;
  for (const tag of form[1].match(/<input\b[^>]*>/gi) || []) {
    const name = attr(tag, 'name'), value = attr(tag, 'value');
    if (name && (attr(tag, 'type') || '').toLowerCase() === 'hidden') u.searchParams.set(name, value || '');
  }
  return u.toString();
}

/**
 * Saves the video of a Drive file id into `file`. `from` > 0 goes on after that many bytes (Range), when Google allows it.
 * Resolves `{ name, size }`. Rejects with a DriveError in plain words; `resumable` means the bytes that came are kept.
 */
async function download(id, file, { fetchFn = fetch, from = 0, maxSize = MAX_SIZE, onStart = () => {}, onProgress = () => {}, signal } = {}) {
  let url = downloadUrl(id), res;
  for (let hop = 0; ; hop++) {
    const headers = from > 0 ? { Range: `bytes=${from}-` } : {};
    try { res = await fetchFn(url, { redirect: 'follow', headers, signal }); } catch (e) {
      if (signal && signal.aborted) throw new DriveError('Stopped.');
      throw new DriveError(`Could not reach Google Drive (${e.cause && e.cause.code || e.message}). Is this computer on the internet?`, { resumable: true });
    }
    let where = '';
    try { where = new URL(res.url || url).hostname; } catch { /* keep '' */ }
    if (where === 'accounts.google.com' || [401, 403, 404].includes(res.status)) { await drop(res); throw gone(file, from); }
    if (res.status === 429) { await drop(res); throw new DriveError(TOO_MANY); }
    if (res.status === 416 && from > 0) { await drop(res); from = 0; continue; }   // what we kept no longer fits: start over
    if (!res.ok) { await drop(res); throw new DriveError(`Google Drive answered ${res.status}. Try again in a minute.`, { resumable: true }); }
    if (!/^text\/html/i.test(res.headers.get('content-type') || '')) break;
    const page = (await res.text()).slice(0, 2 * 1024 * 1024);
    if (/too many users|quota exceeded|download quota/i.test(page)) throw new DriveError(TOO_MANY);
    const next = hop === 0 && formUrl(page);
    if (!next) throw gone(file, from);
    url = next;
  }

  if (from > 0 && res.status !== 206) from = 0;   // Google sent the whole file: start over
  const range = (res.headers.get('content-range') || '').match(/\/(\d+)\s*$/);
  const length = Number(res.headers.get('content-length')) || 0;
  const total = range ? Number(range[1]) : length ? from + length : 0;
  if (total > maxSize) { await drop(res); throw gone(file, from, `This video is bigger than ${size(maxSize)}.`); }
  const name = nameOf(res.headers.get('content-disposition'));
  onStart({ name, total });

  const reader = res.body.getReader();
  let out = null, got = from, head = Buffer.alloc(0);
  try {
    for (;;) {
      let chunk;
      try { chunk = await reader.read(); } catch (e) {
        if (signal && signal.aborted) throw new DriveError('Stopped.', { resumable: true });
        throw new DriveError(`The download from Google Drive stopped before the end (${e.message}). It goes on from where it stopped.`, { resumable: true });
      }
      if (chunk.done) break;
      let buf = Buffer.from(chunk.value);
      if (!out) {
        if (from === 0) {                         // every MP4 starts with an "ftyp" box: check before anything is saved
          head = Buffer.concat([head, buf]);
          if (head.length < 8) continue;
          if (head.subarray(4, 8).toString('latin1') !== 'ftyp') { reader.cancel().catch(() => {}); throw gone(file, 0, 'This link is not an MP4 video.'); }
          buf = head;
        }
        out = await fs.promises.open(file, from > 0 ? 'a' : 'w', 0o600);
      }
      got += buf.length;
      if (got > maxSize) { reader.cancel().catch(() => {}); throw gone(file, 0, `This video is bigger than ${size(maxSize)}.`); }
      await out.write(buf);
      onProgress(got, total);
    }
  } finally {
    if (out) await out.close();
  }
  if (!out) throw gone(file, from, from === 0 && head.length ? 'This link is not an MP4 video.' : 'Google Drive sent an empty file.');
  if (total && got < total) throw new DriveError('The download from Google Drive stopped before the end. It goes on from where it stopped.', { resumable: true });
  return { name, size: got };
}

const size = n => (n >= 1024 ** 3 ? `${Math.round(n / 1024 ** 3)} GB` : `${n} bytes`);

async function drop(res) { try { await res.body?.cancel(); } catch { /* nothing to free */ } }

/** A refusal: a fresh download leaves nothing half saved. */
function gone(file, from, message = NOT_SHARED) {
  if (from === 0) { try { fs.rmSync(file, { force: true }); } catch { /* not there */ } }
  return new DriveError(message);
}

module.exports = { driveId, downloadUrl, download, nameOf, DriveError, MAX_SIZE };

if (require.main === module) {          // node drive.js <link> <file>: download one video by hand, for checks
  const [link, file] = process.argv.slice(2);
  const d = driveId(link);
  if (!d.id || !file) { console.log(d.problem || 'Use: node drive.js <Google Drive link> <file.mp4>'); process.exit(1); }
  let last = 0;
  download(d.id, file, { from: fs.existsSync(file) ? fs.statSync(file).size : 0,
    onStart: s => console.log(`${s.name || 'video'}: ${(s.total / 1024 ** 2).toFixed(0)} MB`),
    onProgress: (got, total) => { if (Date.now() - last > 2000) { last = Date.now(); console.log(`${(got / 1024 ** 2).toFixed(0)} MB${total ? ` of ${(total / 1024 ** 2).toFixed(0)} MB` : ''}`); } } })
    .then(r => console.log(`Saved ${r.size} bytes.`), e => { console.log(e.message); process.exit(1); });
}
