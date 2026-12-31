'use strict';
/*
 * server.js: Claude Watch. Serves the dashboard on this computer only, at http://127.0.0.1:4317
 *
 * It reads your Claude folders. Only "Reply settings" on the page changes one file there, after a backup: see hooks-setup.js.
 * What you answer on the page goes to the session that asked: see replies.js. It sends nothing outside this computer.
 * Only for the live usage numbers it starts your own Claude Code, which asks Anthropic: see ask-claude.js.
 * The Jira tab also starts your own Claude Code: to read the tickets through its Jira connector (jira.js), for a question about a
 * ticket (talk.js) and, when you say so, for a session that works on a ticket (work.js). Claude Watch itself never talks to Jira.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { sameUser, myPort } = require('./same-user.js');

const WIN = process.platform === 'win32';
const PORT = 4317;
const HOST = '127.0.0.1';
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.webmanifest': 'application/manifest+json' };
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; "
    + "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Cache-Control': 'no-store',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

/**
 * The only requests that may do something: the repo to follow, phone access, the reply settings, what a hook tells, everything of the
 * Jira tab, the Videos tab, the Chat tab and the list of remote users, all from this computer only, and your reply.
 */
const CHANGES = new Set(['/api/repo', '/api/remote', '/api/replies', '/api/hook', '/api/reply', '/api/push', '/api/jira', '/api/jira/ask', '/api/jira/work',
  '/api/videos/upload', '/api/videos/drive', '/api/videos/retry', '/api/videos/hide', '/api/videos/open', '/api/videos/publish', '/api/chat/ask', '/api/chat/stop', '/api/chat/hide', '/api/users']);
const ALSO_PHONE = new Set(['/api/reply', '/api/push', '/api/jira/ask', '/api/jira/work']);      // what a phone may send too: a reply and a question or a start for a ticket when you allowed it, and its own push address

/**
 * macOS: the bytes available at once, from the output of `vm_stat`: free, speculative and inactive pages (cache that macOS gives back when
 * a program needs it), as Windows and Linux count "available". null when the output is not understood.
 */
function vmStatAvailable(text) {
  const size = Number((/page size of (\d+) bytes/.exec(text) || [])[1]);
  const pages = name => Number((new RegExp(`^Pages ${name}:\\s+(\\d+)\\.?\\s*$`, 'm').exec(text) || [])[1]);
  const n = pages('free') + pages('speculative') + pages('inactive');
  return size > 0 && Number.isFinite(n) ? n * size : null;
}

/** 'local' for this computer, 'phone' for Tailscale, and null for any other name: that request is refused. */
function hostKind(host) {
  const h = String(host || '').toLowerCase().replace(/:\d{1,5}$/, '');
  if (h === '127.0.0.1' || h === 'localhost') return 'local';
  return /^(?:[a-z0-9-]+\.)+ts\.net$/.test(h) ? 'phone' : null;
}

/** Your own Tailscale login. Other people can be on the same Tailscale network, so only this one gets in. */
function tailscaleOwner(done) {
  const run = (exes) => {
    if (!exes.length) return done(null);
    execFile(exes[0], ['status', '--json'], { windowsHide: true, timeout: 8000, maxBuffer: 16 << 20 }, (err, out) => {
      if (err) return run(exes.slice(1));
      try {
        const s = JSON.parse(out);
        done(s.User[s.Self.UserID].LoginName.toLowerCase());
      } catch { done(null); }
    });
  };
  run([...(WIN ? [path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe')] : []), 'tailscale']);
}

/** The words of an alert for a session that needs you or looks stuck: the same ones that tell() in public/app.js uses. For push.js. */
const REASON = { permission: s => (s.verb ? `Wants to ${s.verb.toLowerCase()}` : 'Wants your permission'), plan: () => 'Has a plan for you to approve', error: () => 'Stopped on an error', dialog: () => 'Is waiting for you' };
const alertOf = s => ({
  key: `${s.id} ${s.state} ${s.text}`, id: s.id,
  title: `${s.state === 'stuck' ? 'Possibly stuck' : 'Needs you'}: ${s.title}`,
  body: s.state === 'stuck' ? 'No activity for 10 minutes.' : `${(REASON[s.why] || (() => 'Asks you'))(s)}: ${s.text}`,
});
/** A name for a device in the list of those with push, such as "Chrome on Android". Only from what its browser says about itself. */
function deviceName(agent) {
  const ua = String(agent || '');
  const system = /iPhone|iPod/.test(ua) ? 'an iPhone' : /iPad/.test(ua) ? 'an iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Macintosh|Mac OS X/.test(ua) ? 'a Mac' : /Linux|X11/.test(ua) ? 'Linux' : '';
  const browser = /Edg(e|A|iOS)?\//.test(ua) ? 'Edge' : /SamsungBrowser\//.test(ua) ? 'Samsung Internet' : /Firefox\/|FxiOS\//.test(ua) ? 'Firefox' : /Chrome\/|CriOS\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
  return system ? `${browser} on ${system}` : browser;
}

/** Only our own page can send this. Another website cannot say "JSON" without asking first, and it has another address. */
const fromPage = req => /^application\/json\b/.test(req.headers['content-type'] || '') && (!req.headers.origin || req.headers.origin.replace(/^https?:\/\//, '') === req.headers.host);

/** The body of a small request, as text. Anything bigger than `max` bytes is refused. */
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', d => { s += d; if (s.length > max) { reject(new Error('Too much.')); req.destroy(); } });
    req.on('end', () => resolve(s));
    req.on('error', reject);
  });
}

/**
 * Answers page requests. `app` gives the data; see createApp.
 * `kind` says who asks: 'local' (this computer), 'phone' (Tailscale), 'remote' (a phone that remote.js let in), 'other' (somebody
 * else who uses this computer) or null (an unknown address). The last two are refused. `pages` is the folder with the files of the page.
 */
function createHandler(app, { owner = tailscaleOwner, kind: kindOf = req => (sameUser(req.socket) ? hostKind(req.headers.host) : 'other'), pages = PUBLIC } = {}) {
  let known = { login: null, until: 0 };
  const isOwner = (login, done) => {
    if (!login) return done(false);
    if (known.until > Date.now()) return done(known.login === login.toLowerCase());
    owner(me => {
      known = { login: me, until: Date.now() + (me ? 10 * 60_000 : 5000) };
      done(!!me && me === login.toLowerCase());
    });
  };

  const send = (req, res, status, type, body, extra) => {
    const headers = { ...HEADERS, 'Content-Type': type, ...extra };
    let data = Buffer.from(body);
    if (data.length > 1400 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      data = zlib.gzipSync(data, { level: 5 });
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = data.length;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : data);
  };
  /** A name for the files of the page as they are now. An open page that hears another name than its own is old, and loads the new one. */
  const page = { name: '', next: 0 };
  const pageName = () => {
    if (Date.now() >= page.next) {
      try {
        const hash = crypto.createHash('sha1');
        for (const f of fs.readdirSync(pages).sort()) { const s = fs.statSync(path.join(pages, f)); hash.update(`${f} ${s.size} ${s.mtimeMs}\n`); }
        page.name = hash.digest('base64url').slice(0, 16);
      } catch { /* in the middle of an update: the next look tells */ }
      page.next = Date.now() + 2000;
    }
    return page.name;
  };
  const sendJson = (req, res, value) => {
    const body = JSON.stringify(value);
    const tag = crypto.createHash('sha1').update(body).digest('base64url');
    const extra = { 'X-Tag': tag, 'X-Now': String(Date.now()), 'X-Page': pageName() };
    if (req.headers['x-have'] === tag) { res.writeHead(204, { ...HEADERS, ...extra }); return res.end(); }      // nothing changed since the last time
    send(req, res, 200, 'application/json; charset=utf-8', body, extra);
  };
  const no = (req, res, status, text) => send(req, res, status, 'text/plain; charset=utf-8', text);
  /** What our page sends, or null after refusing it. */
  const posted = async (req, res, max) => {
    let body = null;
    if (fromPage(req)) try { body = JSON.parse(await readBody(req, max)); } catch { /* not ours */ }
    if (!body || typeof body !== 'object') { no(req, res, 400, 'Bad request.'); return null; }
    return body;
  };

  /** Remote User (remote-users.js): a request of another user's page is passed on to that user's computer. Looking only. */
  const relayed = async (req, res, id, name, search) => {
    try {
      const r = await app.users.relay(id, name, search, req.headers['x-have']);
      const extra = { ...(r.tag ? { 'X-Tag': r.tag } : {}), 'X-Now': String(r.now) };
      if (r.status === 204) { res.writeHead(204, { ...HEADERS, ...extra }); return res.end(); }
      if (name === 'report.csv') extra['Content-Disposition'] = 'attachment; filename="claude-watch.csv"';
      return send(req, res, r.status, r.type, r.body, extra);
    } catch (e) {
      // The page shows a text that starts with "Refused" or "Can't reach" as it is.
      const hint = e.problem === 'sign-in' ? ' Click Remote User, then Edit.' : '';
      return no(req, res, e.status || 502, e.problem === 'offline' ? e.message : `Refused: ${e.message}${hint}`);
    }
  };

  const answer = async (req, res, kind) => {
    const at = req.url.indexOf('?');
    let name = at < 0 ? req.url : req.url.slice(0, at);
    const theirs = /^\/u\/([\w-]{1,64})(\/.*)?$/.exec(name);
    if (theirs) {
      if (kind !== 'local') return no(req, res, 403, 'Only from this computer.');
      if (!app.users || !app.users.has(theirs[1])) {
        if ((theirs[2] || '/') !== '/') return no(req, res, 404, 'Refused: this user was removed. Reload this page.');
        res.writeHead(302, { ...HEADERS, Location: '/' });
        return res.end();
      }
      // The page of a user is /u/<id>/, so that its relative addresses stay below it.
      if (!theirs[2]) { res.writeHead(302, { ...HEADERS, Location: `/u/${theirs[1]}/` }); return res.end(); }
      name = theirs[2];
      if (name.startsWith('/api/')) {
        const site = req.headers['sec-fetch-site'];
        if (site && site !== 'same-origin' && site !== 'none') return no(req, res, 403, 'Refused: asked from another website.');
        if (req.method !== 'GET') return no(req, res, 403, 'Only from this computer.');
        return relayed(req, res, theirs[1], name.slice(5), at < 0 ? '' : req.url.slice(at));
      }
    }
    const query = new URLSearchParams(at < 0 ? '' : req.url.slice(at));
    if (name.startsWith('/api/')) {
      // Another website open in your browser must not be able to ask for this.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') return no(req, res, 403, 'Refused: asked from another website.');
      const auto = query.get('auto') === '1';
      const here = kind === 'local', who = { here, may: here || !!(app.replies && app.replies.phone) };       // a phone replies only when you allowed it
      if (name === '/api/ping') return sendJson(req, res, { app: 'claude-watch' });
      if (name === '/api/state') return sendJson(req, res, app.state(auto, who));
      if (name === '/api/session') {
        const s = app.session(query.get('id') || '', who);
        return s ? sendJson(req, res, s) : no(req, res, 404, 'This session is not on the dashboard any more.');
      }
      if (name === '/api/repos' || name === '/api/repo') {        // which repo to follow: only this computer sees the others, and only it may choose
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (name === '/api/repos') return sendJson(req, res, await app.repos());
        if (req.method !== 'POST') return no(req, res, 404, 'Not found.');
        const body = await posted(req, res, 1 << 16);
        if (!body) return undefined;
        try { return sendJson(req, res, { repo: await app.choose(body) }); } catch (e) { return no(req, res, 409, e.message); }
      }
      if (name === '/api/system') return sendJson(req, res, app.system());       // this computer's CPU and RAM, also with no repo chosen
      if (name === '/api/report' || name === '/api/report.csv') {
        if (!app.repo) return no(req, res, 409, 'Choose a repo first.');
        const range = query.get('range');
        if (name === '/api/report') return sendJson(req, res, await app.report(range, auto));
        const file = `claude-watch-${app.repo.name.replace(/[^a-zA-Z0-9.]+/g, '-')}-${/^[a-z0-9]+$/.test(range || '') ? range : 'today'}.csv`;
        return send(req, res, 200, 'text/csv; charset=utf-8', await app.csv(range, auto), { 'Content-Disposition': `attachment; filename="${file}"` });
      }
      if (name === '/api/users') {               // Remote User: only this computer sees or changes the list
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.users) return no(req, res, 404, 'Not found.');
        try {
          if (req.method !== 'POST') return sendJson(req, res, await app.users.list({ check: query.get('check') === '1' }));
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          return sendJson(req, res, body.remove ? app.users.remove(body.remove) : await app.users.put(body));
        } catch (e) { return send(req, res, e.status || 502, 'application/json; charset=utf-8', JSON.stringify({ error: e.message, problem: e.problem })); }
      }
      if (name === '/api/remote') {              // phone access by port forward: only this computer sees or changes it
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.remote) return no(req, res, 404, 'Not found.');
        if (req.method === 'POST') {
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          await app.remote.act(body);
        }
        return sendJson(req, res, app.remote.status());
      }
      if (name === '/api/replies') {             // the reply settings, also only for this computer
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.replies) return no(req, res, 404, 'Not found.');
        if (req.method === 'POST') {
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          try { app.replies.act(body); } catch (e) { return no(req, res, 409, e.message); }
        }
        return sendJson(req, res, app.replies.status());
      }
      if (name === '/api/reply') {               // your answer to a question
        if (req.method !== 'POST' || !app.replies) return no(req, res, 404, 'Not found.');
        if (!who.may) return no(req, res, 403, 'Your phone can only look. To reply from it, open Reply settings on your computer.');
        const body = await posted(req, res, 1 << 18);
        if (!body) return undefined;
        try { app.replies.reply(body); } catch (e) { return no(req, res, 409, e.message); }
        return sendJson(req, res, { ok: true });
      }
      if (name === '/api/hook') {                // claude-watch-hook.js: the answer comes when you reply, which can take hours
        if (!here || req.method !== 'POST' || req.headers['x-claude-watch'] !== 'hook') return no(req, res, 403, 'Only for the hooks of Claude Watch.');
        let body;
        try { body = JSON.parse(await readBody(req, 1 << 20)); } catch { return no(req, res, 400, 'Bad request.'); }
        const answer = app.replies ? await app.replies.hook(body || {}, gone => res.on('close', gone)) : {};
        return res.destroyed ? undefined : sendJson(req, res, answer);
      }
      if (name === '/api/chat' || name.startsWith('/api/chat/')) {   // the Chat tab (Exception 5): only this computer asks
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.chat) return no(req, res, 404, 'Not found.');
        const failed = e => send(req, res, e.status || 500, 'application/json; charset=utf-8', JSON.stringify({ error: e.message }));
        if (name === '/api/chat') return sendJson(req, res, { chats: app.chat.list(), me: await app.chat.identity({ fresh: query.get('fresh') === '1' }), running: app.chat.running() });
        if (name === '/api/chat/get') {
          const c = app.chat.get(String(query.get('id')));
          return c ? sendJson(req, res, { ...c, running: app.chat.running() === c.id }) : no(req, res, 404, 'This chat is not there any more.');
        }
        if (name === '/api/chat/ask') {
          const body = await posted(req, res, 64 * 1024);
          if (!body) return undefined;
          try { return sendJson(req, res, await app.chat.ask(body.chat ? String(body.chat) : null, String(body.question ?? ''))); } catch (e) { return failed(e); }
        }
        if (name === '/api/chat/stop' || name === '/api/chat/hide') {
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          const ok = name === '/api/chat/stop' ? app.chat.stop(String(body.id)) : app.chat.hide(String(body.id));
          return ok ? sendJson(req, res, { ok: true }) : no(req, res, 404, 'Not found.');
        }
        return no(req, res, 404, 'Not found.');
      }
      if (name.startsWith('/api/kafa/')) {          // the data of the Kafa Brain tab (kafa-data.js): read only, only this computer
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.kafa) return no(req, res, 404, 'Not found.');
        const q = key => String(query.get(key) || '');
        try {
          if (name === '/api/kafa/section') return sendJson(req, res, await app.kafa.section(q('name'), { fresh: q('fresh') === '1', only: q('only') }));
          if (name === '/api/kafa/item') return sendJson(req, res, await app.kafa.item(q('kind'), q('id')));
          if (name === '/api/kafa/lines') return sendJson(req, res, await app.kafa.lines(q('call'), q('after') || '-1'));
        } catch (e) { return send(req, res, e.status || 502, 'application/json; charset=utf-8', JSON.stringify({ error: e.message })); }
        return no(req, res, 404, 'Not found.');
      }
      if (name.startsWith('/api/videos')) {         // the Videos tab: only this computer uploads, sees or downloads
        if (!here) return no(req, res, 403, 'Only from this computer.');
        if (!app.videos) return no(req, res, 404, 'Not found.');
        if (name === '/api/videos') return sendJson(req, res, { videos: app.videos.list(), folder: app.videos.root });
        if (name === '/api/videos/upload') {
          // Another website cannot send video/mp4 without asking first, and it would have another Origin.
          const origin = req.headers.origin;
          if (!/^video\/mp4\b/.test(req.headers['content-type'] || '') || (origin && origin.replace(/^https?:\/\//, '') !== req.headers.host)) return no(req, res, 400, 'Bad request.');
          try { const job = await app.videos.upload(req, query.get('name')); return sendJson(req, res, { id: job.id }); } catch (e) { return no(req, res, 400, e.message); }
        }
        if (name === '/api/videos/drive') {          // a Google Drive link: Claude Watch downloads the video itself (drive.js)
          const body = await posted(req, res, 8192);
          if (!body) return undefined;
          try { const job = app.videos.fromDrive(String(body.link || '')); return sendJson(req, res, { id: job.id }); } catch (e) { return no(req, res, e.status || 500, e.message); }
        }
        if (name === '/api/videos/retry') {          // Try again after a broken Drive download: goes on where it stopped
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          return app.videos.retry(String(body.id)) ? sendJson(req, res, { ok: true }) : no(req, res, 404, 'Not found.');
        }
        if (name === '/api/videos/hide') {
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          return app.videos.hide(String(body.id)) ? sendJson(req, res, { ok: true }) : no(req, res, 404, 'Not found.');
        }
        if (name === '/api/videos/open') {           // shows the video's folder in the file manager of this computer
          const body = await posted(req, res, 4096);
          if (!body) return undefined;
          return app.videos.openFolder(String(body.id)) ? sendJson(req, res, { ok: true }) : no(req, res, 404, 'Not found.');
        }
        if (name === '/api/videos/review') {         // what the "Review and send to Kafa brain" form starts with
          const data = app.videos.reviewData(String(query.get('id')));
          return data ? sendJson(req, res, data) : no(req, res, 404, 'Not ready.');
        }
        if (name === '/api/videos/publish') {        // Exception 4: a reviewed call goes to the Kafa Brain server, only on Send
          const body = await posted(req, res, 1 << 20);
          if (!body) return undefined;
          try {
            return sendJson(req, res, await app.videos.publish(String(body.id), body.review && typeof body.review === 'object' ? body.review : {}));
          } catch (e) {
            return send(req, res, e.status || 502, 'application/json; charset=utf-8', JSON.stringify({ error: e.message }));
          }
        }
        if (name === '/api/videos/play') {           // the recording itself, in pieces (Range), so the player can jump
          const file = app.videos.source(String(query.get('id')));
          if (!file) return no(req, res, 404, 'Not found.');
          const size = fs.statSync(file).size;
          const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
          let start = 0, end = size - 1;
          if (m) {
            start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
            end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
            if (start > end || start >= size) { res.writeHead(416, { ...HEADERS, 'Content-Range': `bytes */${size}` }); return res.end(); }
          }
          res.writeHead(m ? 206 : 200, { ...HEADERS, 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
            ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}) });
          if (req.method === 'HEAD') return res.end();
          return fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
        }
        if (name === '/api/videos/file') {
          const kind = query.get('kind'), got = app.videos.result(String(query.get('id')), kind);
          if (!got) return no(req, res, 404, 'Not ready.');
          const base = got.name.replace(/\.mp4$/i, '').replace(/[^\w.-]+/g, '-').slice(0, 80) || 'video';
          const type = { json: 'application/json; charset=utf-8', md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8' }[kind];
          const extra = query.get('view') === '1' ? {} : { 'Content-Disposition': `attachment; filename="${base}-${kind === 'txt' ? 'transcript.txt' : `report.${kind}`}"` };
          return send(req, res, 200, type, got.body, extra);
        }
        return no(req, res, 404, 'Not found.');
      }
      if (name === '/api/push') {                // an alert also when the page is closed, for a browser that turned it on: see push.js
        if (!app.push) return no(req, res, 404, 'Not found.');
        const out = { mine: '' };
        if (req.method === 'POST') {
          const body = await posted(req, res, 1 << 14);
          if (!body) return undefined;
          try {
            if (body.start) out.key = app.push.key();
            if (body.add) {
              const { id, fresh } = app.push.add(body.add, deviceName(req.headers['user-agent']));
              out.mine = id;
              if (fresh) app.push.send({ title: 'Push is on', body: 'You get a message like this when a session needs you.', tag: 'push-is-on', id: '' }, id).catch(() => {});
            } else if (typeof body.remove === 'string') {
              if (here || app.push.has(body.remove)) app.push.remove(body.remove);        // a phone takes out only itself: it knows its own address, not the others
            } else if (typeof body.mine === 'string') out.mine = app.push.idOf(body.mine);
          } catch (e) { return no(req, res, 409, e.message); }
        }
        if (here) out.devices = app.push.list();          // the names of the others are only for the computer itself
        return sendJson(req, res, out);
      }
      if (name === '/api/jira' || name.startsWith('/api/jira/')) {       // the tickets, read by your own Claude Code through its Jira connector: see jira.js
        if (!app.jira) return no(req, res, 404, 'Not found.');
        if (!app.repo) return no(req, res, 409, 'Choose a repo first.');
        const body = req.method === 'POST' ? await posted(req, res, 1 << 16) : null;
        if (req.method === 'POST' && !body) return undefined;
        const key = String((body ? body.key : query.get('key')) || '');
        const onlyHere = () => no(req, res, 403, 'Only from this computer.');
        try {
          if (name === '/api/jira') {              // GET: the tickets. POST, only here: another search or another connector
            if (body) {
              if (!here) return onlyHere();
              if (typeof body.phone === 'boolean') app.allowPhone(body.phone); else await app.jira.set(body);
            } else if (query.get('fresh') === '1') app.jira.refresh();
            return sendJson(req, res, app.jiraView(who));
          }
          if (name === '/api/jira/ticket' && !body) return sendJson(req, res, await app.jira.ticket(key));
          // A question to Claude and a session for a ticket: from this computer, and from a phone only when you allowed it here. Claude always runs on this computer.
          if (!here && !app.jiraPhone) return no(req, res, 403, 'Turn this on first, on the Jira tab of your computer: "A phone may ask Claude and start work".');
          if (name === '/api/jira/talk' && !body && app.talks) return sendJson(req, res, app.talks.view(key));
          if (name === '/api/jira/ask' && body && app.talks) {
            if (body.stop) app.talks.stop(key);
            else if (body.forget) app.talks.forget(key);
            else app.talks.ask(key, body.text, await app.jira.brief(key));
            return sendJson(req, res, app.talks.view(key));
          }
          if (name === '/api/jira/work' && app.work) {
            if (!body) return sendJson(req, res, app.work.form(key, await app.jira.brief(key)));
            if (typeof body.stop === 'string') { app.work.stop(body.stop); return sendJson(req, res, { works: app.work.list() }); }
            const ticket = await app.jira.ticket(key);
            return sendJson(req, res, { work: app.work.start({ key: ticket.key, title: ticket.title, prompt: body.prompt, folder: body.folder, dir: body.dir, brief: await app.jira.brief(key) }), works: app.work.list() });
          }
        } catch (e) {
          if (!e || !e.code) throw e;              // an error with a code is one in plain words, for you
          return no(req, res, e.code === 'unknown' ? 404 : 409, e.message);
        }
        return no(req, res, 404, 'Not found.');
      }
      if (name === '/api/skills') {              // the skills that were used on the whole computer, whichever repo you follow: see skills.js
        if (!app.skills) return no(req, res, 404, 'Not found.');
        const range = query.get('range') || 'all', one = query.get('name');
        if (one === null) return sendJson(req, res, app.skills.list(range));
        const found = app.skills.uses(one.slice(0, 120), range);
        return sendJson(req, res, { ...found, uses: found.uses.map(({ cwd, ...u }) => ({ ...u, ...app.whereOf(cwd) })) });
      }
      if (name === '/api/connectors') {          // those of the whole computer, whichever repo you follow
        if (!app.repo) return no(req, res, 409, 'Choose a repo first.');
        return app.connectors ? sendJson(req, res, app.connectors.list()) : no(req, res, 404, 'Not found.');
      }
      return no(req, res, 404, 'Not found.');
    }
    const file = name === '/' ? 'index.html' : name.slice(1);
    const type = TYPES[path.extname(file)];
    if (!type || !/^[a-z0-9-]+\.[a-z]+$/.test(file)) return no(req, res, 404, 'Not found.');
    fs.readFile(path.join(pages, file), (err, body) => (err ? no(req, res, 404, 'Not found.') : send(req, res, 200, type, body)));
  };

  return (req, res) => {
    const kind = kindOf(req);
    const safely = () => answer(req, res, kind).catch(e => {
      console.error(e);
      if (!res.headersSent) no(req, res, 500, 'Something went wrong. The window where Claude Watch runs shows the details.');
    });
    if (!kind) return no(req, res, 403, 'Refused: unknown address.');
    if (kind === 'other') return no(req, res, 403, 'Refused: this Claude Watch belongs to another user of this computer.');
    const asked = req.url.split('?')[0], change = req.method === 'POST' && CHANGES.has(asked) && (kind === 'local' || ALSO_PHONE.has(asked));
    if (req.method !== 'GET' && req.method !== 'HEAD' && !change) return no(req, res, 405, 'This cannot be done from here.');
    if (kind === 'local' || kind === 'remote') return safely();
    isOwner(req.headers['tailscale-user-login'], ok => (ok ? safely() : no(req, res, 403, 'Refused: sign in to Tailscale with the same account as this computer.')));
  };
}

/** Collects the data for the pages: only about what you follow (see follow.js). The history thread reads the logs of all repos, so another choice shows its past at once. */
function createApp({ dataDir, folders, history: watchHistory = true, findFolders, askUsage }) {
  const core = require('./core.js');
  const { History, startWorker, toCsv, inOrder, splitPercent } = require('./history.js');
  const { Follow, belongsTo } = require('./follow.js');
  const dbFile = path.join(dataDir, 'history.db');
  const history = new History(dbFile);
  const usage = new (require('./usage.js').Usage)(dataDir, { ask: askUsage });
  const repos = new core.Repos(history.worktrees(), history.told());
  const follow = new Follow(dataDir, repos);
  const live = new core.Live({ folders, repos, mainRepo: id => history.mainRepo(id) });
  const closedLogs = new Map();        // session id -> SessionLog of a session that is closed
  const lastOpen = new Map();          // session id -> what an open session looked like, for when it closes
  let progress = { reading: true, first: true, done: 0, bytes: 0, ready: '' };
  let cache = { at: 0, value: null };
  let listed = [];                     // what the page showed last to choose from
  const reports = new Map();         // range|auto -> { at, value } or { at, pending }
  let cleared = 0;                     // goes up each time the reports are thrown away, so a late answer is not kept
  const forget = () => { reports.clear(); cleared++; };
  const oneRepo = () => (follow.repo && !follow.repo.many ? follow.repo.key : '');
  const worker = watchHistory ? startWorker({ dbFile, folders, follow: oneRepo(), onProgress: p => { progress = p; if (!p.reading) forget(); }, onTold: pairs => repos.hear(pairs) }) : null;
  /** The history thread answers when it can, because some answers take a second and this thread has to stay quick for the page. */
  const ask = (what, args) => (worker && worker.alive ? worker.ask(what, args) : Promise.resolve().then(() => (what === 'list' ? history.list(repos) : history.report(args))));
  let checked = Date.now();

  const refreshFolders = now => {
    if (!findFolders || now - checked < 60_000) return;
    checked = now;
    const next = findFolders();
    if (next.join('|') === live.folders.join('|')) return;
    live.folders = next;
    if (worker) worker.postMessage({ folders: next });
  };

  /** A session without a status file is closed. If it did something today, it is in Finished. */
  const closed = (row, now) => {
    let log = closedLogs.get(row.sid);
    if (!log) closedLogs.set(row.sid, log = new core.SessionLog(row.file, repos));
    const s = live.describe({ sessionId: row.sid, status: 'idle', entrypoint: row.via }, log, now);
    const cut = log.turnOpen && !log.stopped;
    return { ...s, open: false, state: 'finished', why: cut ? 'cut' : s.why === 'error' ? 'error' : 'done', since: log.lastTs || row.last,
      text: cut ? 'Closed before Claude was done' : s.why === 'error' ? 'Ended with an error' : s.why === 'stopped' ? 'You stopped it' : '', code: false, options: [], verb: undefined };
  };

  /** The sessions of all repos. They stay in here: see ours. */
  const collect = (age = 2000) => {
    const now = Date.now();
    if (cache.value && now - cache.at < age) return cache.value;
    refreshFolders(now);
    const today = core.startOfDay(now);
    const open = live.poll(now), openIds = new Set(open.map(s => s.id));
    const rows = new Map(history.since(today).map(r => [r.sid, r]));
    for (const s of open) { closedLogs.delete(s.id); lastOpen.set(s.id, s); }
    for (const [id, s] of lastOpen) {
      if (openIds.has(id)) continue;
      // It closed a moment ago, maybe before history has read its last lines.
      if (s.file && s.lastAt >= today) { if (!rows.has(id)) rows.set(id, { sid: id, file: s.file, via: s.via, last: s.lastAt, repo: s.repo ? s.repo.key : '' }); } else lastOpen.delete(id);
    }
    const gone = [...rows.values()].filter(r => !openIds.has(r.sid));
    const done = gone.filter(r => !core.isAuto(r.via)).map(r => closed(r, now)).filter(s => s.since >= today && (s.lastAt || s.auto));
    const shown = new Set(done.map(s => s.id));
    for (const id of closedLogs.keys()) if (!shown.has(id) && !rows.has(id)) closedLogs.delete(id);
    cache = { at: now, value: { now, today, open, done, robots: gone.filter(r => core.isAuto(r.via)) } };
    return cache.value;
  };

  const isOurs = (s, repo = follow.repo) => history.belongs({ id: s.id, at: s.repo ? s.repo.key : '', file: s.file, cwd: s.cwd }, repo);
  /** The sessions that belong to what you follow. Nothing about the others leaves the server. */
  const ours = () => {
    const all = collect(), repo = follow.repo, is = s => isOurs(s, repo);
    if (!all.ours) all.ours = { now: all.now, open: all.open.filter(is), done: all.done.filter(is), robots: all.robots.filter(r => history.belongs({ id: r.sid, at: r.repo, file: r.file }, repo)) };
    return all.ours;
  };

  const progressInfo = () => ({
    reading: !!progress.reading && !!progress.first, ready: progress.first ? progress.ready : 'all', error: progress.error, sorting: progress.sorting,
    part: progress.bytes ? Math.min(99, Math.floor((progress.done / progress.bytes) * 100)) : 0,
  });
  /** Makes a session ready for the page: with what the hooks know about it and your reply, and `away` when it works outside of what you follow now. */
  const dress = (app, who) => {
    const { has } = belongsTo(follow.repo);
    return s => {
      const { file, via, cwd, ...out } = app.replies ? app.replies.dress(s, who) : s;
      const ticket = app.work ? app.work.keyOf(s.id) : '';          // the Jira ticket that this session was started for, on the Jira tab
      return { ...out, away: !!s.repo && !has(s.repo.key), ...(ticket ? { ticket } : {}) };
    };
  };
  const newest = list => list.sort((a, b) => b.since - a.since);

  // The share of each model in what was used of the session and weekly limits (adding up to 100), from this computer's logs. Asked at most every 30 s.
  const WINDOW = { session: 5 * 3600_000, five_hour: 5 * 3600_000, weekly_all: 7 * 86_400_000, seven_day: 7 * 86_400_000 };
  const splits = new Map();
  const split = (dirs, l, now) => {
    const long = WINDOW[l.kind];
    if (!long || !dirs.length || !(l.resets > now)) return undefined;
    const key = `${dirs.join('\n')} ${l.kind} ${l.resets}`, hit = splits.get(key);
    if (hit && now - hit.at < 30_000) return hit.value;
    for (const [k, v] of splits) if (now - v.at >= 30_000) splits.delete(k);
    const value = splitPercent(history.models(dirs, l.resets - long, l.resets), 100);
    if (value.length) splits.set(key, { at: now, value });       // nothing yet (history still reading): ask again next time
    return value;
  };
  // This computer's CPU and RAM, every 5 s, the last 30 minutes in memory only. CPU is the busy share of all cores since the sample before.
  const os = require('node:os');
  const cpuTimes = () => os.cpus().reduce((t, c) => { const v = c.times; t.idle += v.idle; t.all += v.user + v.nice + v.sys + v.idle + v.irq; return t; }, { idle: 0, all: 0 });
  const samples = [];
  let lastCpu = cpuTimes(), macAvailable = null;
  // RAM in use = total minus what is available at once. Windows and Linux (MemAvailable) give that; on a Mac os.freemem() counts only
  // completely free pages, so there vm_stat is asked (its answer is used from the next sample on).
  const available = () => (process.platform === 'darwin' && macAvailable !== null ? macAvailable : os.freemem());
  const sample = () => {
    if (process.platform === 'darwin') execFile('vm_stat', { timeout: 3000 }, (err, out) => { if (!err) macAvailable = vmStatAvailable(out); });
    const cpu = cpuTimes(), all = cpu.all - lastCpu.all, idle = cpu.idle - lastCpu.idle, total = os.totalmem();
    lastCpu = cpu;
    const used = Math.max(0, total - available());
    samples.push({ t: Date.now(), cpu: all > 0 ? Math.round(1000 * (1 - idle / all)) / 10 : null,      // null: this system tells no CPU times
      ram: Math.round((1000 * used) / total) / 10, used });       // used: bytes in use, so the GB figure comes from the same reading
    while (samples[0].t < Date.now() - 30 * 60_000) samples.shift();      // by age: after the computer slept, old readings would still be there
  };
  const sampler = setInterval(sample, 5000);
  sampler.unref();
  setTimeout(sample, 1000).unref();      // the first numbers soon after the start

  const withModels = (list, now = Date.now()) => list.map(({ dirs, ...a }) => ({ ...a, limits: a.limits.map(l => ({ ...l, models: split(dirs, l, now) })) }));

  return {
    open: () => collect().open,
    folders: () => live.folders,
    /** What you follow, { key, name, root, many }, or null. */
    get repo() { return follow.repo; },
    /** What you can choose from: every repo with a session, and every folder with repos that a session was started in. In the history, or open right now. */
    async repos() {
      const list = await ask('list'), fresh = new Set(), open = collect().open.filter(s => !s.auto);
      const add = ({ key, name, root, isRepo }) => {
        if (list.some(r => r.key === key)) return;
        const near = repos.reposIn(root).length, one = { key, name, root, isRepo, many: !isRepo || near > 0, repos: near, sessions: 0, last: 0 };
        list.push(one);
        fresh.add(one);
      };
      for (const s of open) {
        const start = s.cwd ? repos.resolve(s.cwd) : null;
        if (s.repo && (s.repo.isRepo || !repos.resolve(s.repo.root).holds)) add(s.repo);
        if (start && start.holds && !start.temp) add(start);
      }
      for (const r of list) {
        const { has, began } = belongsTo(r);
        for (const s of open) {
          if (!began(s) && !(s.repo && has(s.repo.key))) continue;
          r.last = Math.max(r.last, s.lastAt || s.startedAt);
          if (fresh.has(r)) r.sessions++;
        }
      }
      listed = list.sort(inOrder);
      return { repo: follow.repo, repos: listed, history: progressInfo() };
    },
    /** { key } of one of those, or { folder } as you typed it. Gives what you follow now, or an error in plain words. */
    async choose(body) {
      const known = key => listed.find(r => r.key === key);
      const every = typeof body.folder !== 'string' && body.key === '*';
      if (!every && !known(body.key)) await this.repos();
      const r = every ? { all: true } : typeof body.folder === 'string' ? follow.typed(body.folder, listed) : known(body.key);
      if (!r) throw new Error('This repo is not in the list any more. Choose again.');
      follow.save(r);
      cache.value = null;
      forget();
      if (this.push) this.push.quiet();          // what waits in the other repo already is not news
      if (worker) worker.postMessage({ follow: oneRepo() });
      return follow.repo;
    },
    /** hidden(pid) says which Claude processes are not sessions of yours: the hidden ones that Claude Watch started itself. */
    hide(hidden) { live.hidden = hidden; cache.value = null; },
    /** Where a folder is, in the words of a card: the repo, and the worktree when it is one. Never the full path. */
    whereOf(cwd) {
      if (!cwd) return { repo: '', tree: '' };
      try { const r = repos.resolve(cwd) || {}; return { repo: String(r.name || path.basename(cwd)), tree: String((r.tree && r.tree.name) || '') }; } catch { return { repo: path.basename(cwd), tree: '' }; }
    },
    /** May a phone ask Claude about a ticket and start work? Off at the start. Only this computer changes it; data/jira-phone.json remembers it. */
    jiraPhone: (() => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, 'jira-phone.json'), 'utf8')).phone === true; } catch { return false; } })(),
    allowPhone(on) {
      if (on === this.jiraPhone) return;
      const file = path.join(dataDir, 'jira-phone.json');
      fs.writeFileSync(`${file}.tmp`, `${JSON.stringify({ phone: on }, null, 2)}\n`);
      fs.renameSync(`${file}.tmp`, file);
      this.jiraPhone = on;
    },
    /** Where a session for a ticket can be started: the folder you follow, and the repos directly in it. */
    places() {
      const r = follow.repo;
      if (!r) return [];
      if (r.all) {                                  // every repo of the sessions of today and of the list you last saw
        const { open, done } = collect(), found = new Map();
        for (const x of [...open.map(s => s.repo), ...done.map(s => s.repo), ...listed]) if (x && x.root && !found.has(x.key)) found.set(x.key, { root: x.root, name: x.name });
        return [...found.values()];
      }
      return [{ root: r.root, name: r.name }, ...(r.many ? repos.reposIn(r.root) : []).map(x => ({ root: x.root, name: x.name }))];
    },
    /** The Jira tab: the tickets, what Claude Watch started for them, and what this page may do. Only this computer asks Claude or starts work. */
    jiraView(who) {
      const here = !!(who && who.here), may = here || this.jiraPhone, can = this.work ? this.work.can() : { ok: false, why: '' };
      return {
        ...this.jira.view({ here }), here, may, phone: this.jiraPhone, works: this.work ? this.work.list() : [],
        ask: may && !!this.talks, work: may && can.ok,
        whyNot: may ? can.why : 'Asking Claude and starting work from a phone is turned off. Turn it on on the Jira tab of your computer.',
      };
    },
    /** For the hooks: does this session belong to what you follow? undefined means that it is too early to say. */
    mine(id) {
      if (!follow.repo) return false;
      if (follow.repo.all) return true;
      const s = collect(200).open.find(x => x.id === id);
      if (!s || !s.repo) return undefined;
      return isOurs(s) || (s.repo.isRepo ? false : undefined);
    },
    /** What waits for you right now, in the words of an alert: [{ key, id, title, body }]. Push sends what is new in it. Not the automatic runs. */
    alerts() {
      if (!follow.repo) return [];
      return ours().open.filter(s => !s.auto).map(dress(this, { here: true, may: true })).filter(s => s.state === 'needs' || s.state === 'stuck').map(alertOf);
    },
    state(auto, who) {
      const about = { repo: follow.repo, here: !!(who && who.here), folders: live.folders, windows: WIN, history: progressInfo() };
      if (!follow.repo) { refreshFolders(Date.now()); return { ...about, sessions: [], moreFinished: 0, autoToday: 0, usage: [] }; }
      const { open, done, robots, now } = ours();
      const seen = auto ? open : open.filter(s => !s.auto);
      const extra = auto ? robots.slice(0, 60).map(r => closed(r, now)) : [];
      return {
        ...about,
        sessions: newest([...seen, ...done, ...extra]).map(dress(this, who)),
        moreFinished: auto ? robots.length - extra.length : 0,
        ...(follow.repo.all && auto ? { moreByRepo: robots.slice(extra.length).reduce((n, r) => ({ ...n, [r.repo || '']: (n[r.repo || ''] || 0) + 1 }), {}) } : {}),
        autoToday: robots.length + open.filter(s => s.auto).length,
        usage: withModels(usage.list(live.folders)),
      };
    },
    session(id, who) {
      if (!follow.repo) return null;
      const { open, done } = ours();
      let s = [...open, ...done].find(x => x.id === id);
      if (!s && closedLogs.has(id)) {                       // an automatic run
        const { file, via } = closedLogs.get(id), run = closed({ sid: id, file, via, last: 0 }, Date.now());
        if (isOurs(run)) s = run;
      }
      if (!s) return null;
      const log = live.logs.get(id) || closedLogs.get(id);
      return { ...dress(this, who)(s), ...(s.file ? core.readDetail(s.file, repos, log) : { request: null, reply: null, error: null }) };
    },
    async report(range, auto) {
      const key = `${range}|${auto}`;
      const hit = reports.get(key);
      const keep = range === '30d' || range === 'all' ? 30_000 : 6000;        // the long periods take longer to add up
      if (hit && hit.value && Date.now() - hit.at < keep) return { ...hit.value, history: progressInfo() };
      if (hit && hit.pending) return { ...(await hit.pending), history: progressInfo() };      // one answer for everyone who asks meanwhile
      const { open, done } = ours();
      const args = { repo: follow.repo, range: range || 'today', auto, live: [...open, ...done].map(({ id, state, since, repo, tree, auto, file, cwd }) => ({ id, state, since, repo, tree, auto, file, cwd })) };
      const pending = ask('report', args).then(r => ({ ...r, repo: args.repo.key }));
      const gen = cleared;
      reports.set(key, { at: Date.now(), pending });
      try {
        const value = await pending;
        if (gen === cleared) reports.set(key, { at: Date.now(), value }); else reports.delete(key);
        return { ...value, history: progressInfo() };
      } catch (e) { reports.delete(key); throw e; }
    },
    async csv(range, auto) { return toCsv(await this.report(range, auto)); },
    system: () => ({ cores: os.cpus().length, total: os.totalmem(), samples }),
    async close() { clearInterval(sampler); if (worker) await worker.terminate(); history.close(); },
  };
}

function openBrowser(url) {
  if (WIN) spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref();
  else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

/** Asks whatever is on our port whether it is Claude Watch, started by you. */
function isOurs(done) {
  if (!myPort(PORT)) return done(false);
  http.get({ host: HOST, port: PORT, path: '/api/ping', timeout: 3000 }, res => {
    let s = '';
    res.on('data', d => { s += d; }).on('end', () => done(s.includes('claude-watch')));
  }).on('error', () => done(false)).on('timeout', function () { this.destroy(); });
}

function main() {
  const core = require('./core.js');
  const dataDir = path.join(__dirname, 'data');
  const url = `http://${HOST}:${PORT}/`;
  const wantsBrowser = process.argv.includes('--open');
  const server = http.createServer();
  server.requestTimeout = 60 * 60_000;              // a big video upload can take longer than the 5 minutes Node allows

  server.on('error', e => {
    if (e.code !== 'EADDRINUSE') throw e;
    isOurs(ours => {
      if (ours) {
        console.log(`\n  Claude Watch is already running in another window: ${url}\n`);
        if (wantsBrowser) openBrowser(url);
        setTimeout(() => process.exit(0), 1500);
      } else {
        console.error(`\n  Another ${myPort(PORT) ? 'program' : 'user of this computer'} is using port ${PORT}, so Claude Watch cannot start.\n`);
        process.exit(1);
      }
    });
  });

  // Take the port first: if Claude Watch already runs, this one must not touch the history file.
  server.listen(PORT, HOST, () => {
    try { fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); fs.accessSync(dataDir, fs.constants.W_OK); } catch {
      console.error(`\n  Claude Watch may not write in its own folder: ${__dirname}\n  Move that folder to a place of your own, for example your home folder.\n`);
      process.exit(1);
    }
    let config = {};
    try { config = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')) || {}; } catch { /* no settings file */ }
    const extra = Array.isArray(config.extraFolders) ? config.extraFolders : [];
    const findFolders = () => core.findClaudeFolders({ extra, allUsers: true });
    const folders = findFolders();
    const live = config.liveUsage !== false;
    const app = createApp({ dataDir, folders, findFolders, askUsage: live && (dir => require('./ask-claude.js').askUsage(dir, { cwd: dataDir })) });
    server.on('request', createHandler(app));
    // Your phone through a port forward: off until you turn it on with the phone button. See remote.js.
    const { Remote } = require('./remote.js');
    app.remote = new Remote({ dataDir, headers: HEADERS, handler: createHandler(app, { kind: () => 'remote' }), port: Number(config.remotePort) || undefined });
    app.remote.start().catch(e => console.error(`  Phone access could not start: ${e.message}`));
    // What you answer on the page goes to the session that asked. See replies.js.
    const { Replies } = require('./replies.js');
    app.replies = new Replies({ dataDir, sessions: app.open, mine: app.mine, folders: app.folders, log: console.log });
    setInterval(() => { try { app.replies.tick(); } catch (e) { console.error(e); } }, 3000);
    // The Videos tab: an uploaded MP4 is cut into pictures and speech here, and your own Claude Code reads them. See video.js.
    const { Videos, videoWords } = require('./video.js');
    // Pictures are read by Sonnet, 5 groups at a time, and the report by the account's own model, unless data/config.json says otherwise.
    const text = v => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    app.videos = new Videos({ dataDir, log: console.log, model: text(config.videoModel), reportModel: text(config.reportModel),
      parallel: Number(config.videoParallel) > 0 ? Number(config.videoParallel) : undefined,
      fps: Number(config.videoFps) > 0 ? Number(config.videoFps) : 10, speech: typeof config.videoSpeech === 'string' ? config.videoSpeech : 'large-v3-turbo',
      words: typeof config.videoWords === 'string' ? config.videoWords : videoWords() });
    // The Chat tab: your own Claude Code answers from the Kafa brain only. See chat.js. A running answer ends with Claude Watch.
    const { Chat } = require('./chat.js');
    app.chat = new Chat({ dataDir, log: console.log, model: typeof config.chatModel === 'string' ? config.chatModel : '' });
    app.kafa = new (require('./kafa-data.js').KafaData)();
    app.users = new (require('./remote-users.js').RemoteUsers)({ dataDir });
    process.on('exit', () => app.chat.stopAll());
    process.on('exit', () => app.videos.stopAll());
    // The connectors of the whole computer. It starts to look when a page asks for the first time. See connectors.js.
    const { Connectors } = require('./connectors.js');
    app.connectors = new Connectors({ dataDir, folders: app.folders, sessions: app.open });
    // The skills that were used, from the logs of the whole computer. It starts to look when a page asks for the first time. See skills.js.
    app.skills = new (require('./skills.js').Skills)({ dataDir, folders: app.folders });
    // The Jira tab. Your own Claude Code reads the tickets through its Jira connector, only while a page shows them: see jira.js.
    // A question about a ticket is answered by a Claude that can only read your code (talk.js). A session that works on a ticket
    // opens in a terminal window, only when you click Start (work.js). All of it is only for this computer.
    const root = () => (app.repo ? app.repo.root : '');
    const { Jira } = require('./jira.js');
    app.jira = new Jira({ dataDir, folders: app.folders, root, log: console.log });
    const { Talks } = require('./talk.js');
    app.talks = new Talks({ root, dir: () => app.jira.folder, log: console.log });
    const { Work } = require('./work.js');
    app.work = new Work({ dataDir, root, places: app.places, folders: app.folders, dir: () => app.jira.folder, log: console.log });
    app.hide(pid => app.jira.pids().includes(pid) || app.talks.pids().includes(pid));
    setInterval(() => { try { app.work.tick(); } catch (e) { console.error(e); } }, 3000);
    process.on('exit', () => { for (const part of [app.jira, app.talks, app.work]) try { part.close(); } catch { /* nothing more can be done now */ } });
    // Push: an alert also when the page is closed. It looks only while a device has push, and sends only to Google's and Apple's push service. See push.js.
    const { Push } = require('./push.js');
    app.push = new Push({ dataDir });
    // On the way out it writes the times and failures that are not in its file yet: these alone are written once a minute at most.
    process.on('exit', () => { try { app.push.close(); } catch { /* nothing more can be done now */ } });
    setInterval(() => { try { if (app.push.list().length) Promise.resolve(app.push.look(app.alerts())).catch(() => {}); } catch (e) { console.error(e); } }, 5000);
    console.log(`\n  Claude Watch is running:  ${url}\n`);
    console.log(folders.length ? `  Watching:  ${folders.join('\n             ')}` : '  No Claude folder found yet. It will look again every minute.');
    console.log(app.repo ? `  Repo:      ${app.repo.all ? 'all repos' : app.repo.root}` : '  Repo:      the page asks you which one to follow');
    if (live) console.log('  Live usage: your own Claude Code asks Anthropic for it, every 5 minutes while the page is open.');
    console.log('\n  Keep this window open. To stop Claude Watch, close this window or press Ctrl+C.\n');
    if (wantsBrowser) openBrowser(url);
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
}

module.exports = { createApp, createHandler, hostKind, alertOf, deviceName, vmStatAvailable, PORT, HOST, HEADERS };
if (require.main === module) {
  try { require('node:sqlite'); } catch {
    console.error('\n  Claude Watch needs a newer Node.js (22.13 or later). Get it from https://nodejs.org\n');
    process.exit(1);
  }
  main();
}
