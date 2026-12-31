'use strict';
// Makes a small pretend Claude folder in a temporary place, with log lines that look like the real ones.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dirs = [];
process.on('exit', () => { for (const d of dirs) try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* Windows still holds it */ } });

/** A new empty folder that is removed when all tests of this file are done. */
function tempDir(base = os.tmpdir()) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(base), 'claude-watch-test-'));
  dirs.push(dir);
  return dir;
}

/**
 * A place for pretend repos: `dir` itself when nothing above it is a git repo or holds one, as in an unpacked bundle. Else (this
 * folder went to GitHub on 2026-12-30, or a repo lies beside it) an own folder outside your projects: a pretend repo must
 * not be taken for part of a real one, and a plain folder beside a real repo is read in another way (Repos.folder in core.js).
 * Never the temporary folder, which core.js treats as one line.
 */
const bases = new Set();
const holdsRepo = dir => { try { return fs.readdirSync(dir).some(n => !n.startsWith('.') && fs.existsSync(path.join(dir, n, '.git'))); } catch { return false; } };
function repoFree(dir) {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, '.git')) || holdsRepo(d)) break;
    if (path.dirname(d) === d) return dir;
  }
  // Linux: /var/tmp has no repo above it and is not the temporary folder of os.tmpdir(). The uid keeps users of one computer apart.
  const base = process.platform === 'win32' ? path.join(os.userInfo().homedir, '.claude-watch-tests') : `/var/tmp/claude-watch-tests-${os.userInfo().uid}`;
  fs.mkdirSync(base, { recursive: true });
  bases.add(base);
  return base;
}
process.on('exit', () => { for (const b of bases) try { fs.rmdirSync(b); } catch { /* another test file still uses it */ } });

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
}

/** A made-up folder the way this system writes it: place('work/shop') is D:\work\shop on Windows and /work/shop on Linux. */
const place = p => (process.platform === 'win32' ? `D:\\${p.replace(/\//g, '\\')}` : `/${p}`);

let n = 0;
const common = (ts, more) => ({ uuid: `u${++n}`, timestamp: new Date(ts).toISOString(), entrypoint: 'cli', cwd: place('work/shop'), sessionId: 's', version: '2.1.358', gitBranch: 'HEAD', isSidechain: false, ...more });

/** Something you typed. */
const you = (ts, text, more) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] }, origin: { kind: 'human' }, promptSource: 'typed', ...common(ts, more) });
/** One line of a reply. usage and tools are optional. */
const claude = (ts, id, { text, tools = [], stop = tools.length ? 'tool_use' : 'end_turn', model = 'claude-opus-5-6', usage = {}, ...more } = {}) => ({
  type: 'assistant',
  message: {
    id, role: 'assistant', model, stop_reason: stop,
    content: [...(text ? [{ type: 'text', text }] : []), ...tools.map(([tid, name, input]) => ({ type: 'tool_use', id: tid, name, input }))],
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, speed: 'standard', inference_geo: 'global', ...usage },
  },
  ...common(ts, more),
});
/** The answer of a tool. */
const result = (ts, tid, content = 'ok', more) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content }] }, toolUseResult: { stdout: content }, ...common(ts, more) });
const apiError = (ts, text) => ({ type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', message: { id: `e${++n}`, model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text }], usage: { input_tokens: 0, output_tokens: 0 } }, ...common(ts) });
const title = customTitle => ({ type: 'custom-title', customTitle, sessionId: 's' });

const lines = list => list.map(x => JSON.stringify(x)).join('\n') + '\n';

/** A pretend git repo in `dir`. */
function repo(dir, branch = 'main') { write(path.join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`); return dir; }
/** A pretend git worktree of the repo `main` in `dir`. Git calls it `name`. */
function worktree(main, name, dir, branch = name) {
  const git = path.join(main, '.git', 'worktrees', name);
  write(path.join(git, 'HEAD'), `ref: refs/heads/${branch}\n`);
  write(path.join(git, 'gitdir'), `${path.join(dir, '.git').replace(/\\/g, '/')}\n`);
  write(path.join(dir, '.git'), `gitdir: ${git.replace(/\\/g, '/')}\n`);
  return dir;
}
/** What you chose, the way the page saves it. */
const follow = (dataDir, root = place('work/shop'), isRepo = true) => write(path.join(dataDir, 'repo.json'), JSON.stringify({ name: path.basename(root), root, isRepo }));
/** Where Claude keeps the log of a session in `projects`: in a folder named after the one it was started in. starts = { session id: folder }, and the others are in "p". */
const logPath = (name, starts = {}) => path.join((starts[name.split(/[/.]/)[0]] || 'p').replace(/[^a-zA-Z0-9]/g, '-'), name);

/** Every file below a folder with its content and time, to prove that nothing was changed. */
function snapshot(dir) {
  const out = {};
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (!e.isFile()) continue;
    const f = path.join(e.parentPath, e.name);
    out[f] = `${fs.statSync(f).mtimeMs} ${fs.readFileSync(f, 'latin1')}`;
  }
  return out;
}

// ---------------------------------------------------------------- push: a pretend phone

/** A pretend phone or browser with push: `sub` is what its page tells Claude Watch, and the keys stay with the device. */
function pushDevice(n = 1, host = 'fcm.googleapis.com') {
  const ecdh = crypto.createECDH('prime256v1'), auth = crypto.randomBytes(16);
  ecdh.generateKeys();
  return { ecdh, auth, sub: { endpoint: `https://${host}/send/device-${n}`, expirationTime: null, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } } };
}
/** Opens a push message the way the browser of that device does it (RFC 8291), and gives what it says. Only that device can. */
function openPush(device, body) {
  const salt = body.subarray(0, 16), size = body[20], from = body.subarray(21, 21 + size), data = body.subarray(21 + size);
  const derive = (key, s, info, n) => Buffer.from(crypto.hkdfSync('sha256', key, s, info, n));
  const first = derive(device.ecdh.computeSecret(from), device.auth, Buffer.concat([Buffer.from('WebPush: info\0'), device.ecdh.getPublicKey(), from]), 32);
  const open = crypto.createDecipheriv('aes-128-gcm', derive(first, salt, 'Content-Encoding: aes128gcm\0', 16), derive(first, salt, 'Content-Encoding: nonce\0', 12));
  open.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([open.update(data.subarray(0, data.length - 16)), open.final()]);
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());                // the byte 2 ends the text, zeros may follow
}

module.exports = { repoFree, tempDir, write, place, you, claude, result, apiError, title, lines, repo, worktree, follow, logPath, snapshot, pushDevice, openPush };
