'use strict';
// Runs public/sw.js, the service worker for push, with a pretend browser around it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

/** The worker, with `pages` as the open pages of Claude Watch. `fire` sends it an event and waits for all that it asked the browser to wait for. */
function worker(pages = []) {
  const on = {}, shown = [], opened = [];
  const self = {
    addEventListener: (name, f) => { on[name] = f; },
    skipWaiting: () => { self.skipped = true; },
    clients: { claim: async () => { self.claimed = true; }, matchAll: async () => pages, openWindow: async url => { opened.push(url); } },
    registration: { showNotification: async (title, options) => { shown.push({ title, ...options }); } },
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'sw.js'), 'utf8'), { self });
  const fire = async (name, event = {}) => { let wait; on[name]({ ...event, waitUntil: p => { wait = p; } }); await wait; };
  return { self, on, fire, shown, opened };
}
const page = (visibilityState, focus = async () => {}) => { const p = { visibilityState, got: [], focused: 0, focus: () => { p.focused++; return focus(); }, postMessage: m => p.got.push(m) }; return p; };
const plain = x => JSON.parse(JSON.stringify(x));

test('the service worker starts at once, also for a page that is already open', async () => {
  const w = worker();
  assert.deepEqual(Object.keys(w.on).sort(), ['activate', 'install', 'notificationclick', 'push'], 'it does not stand between the page and the server');
  await w.fire('install');
  await w.fire('activate');
  assert.deepEqual([w.self.skipped, w.self.claimed], [true, true]);
});

test('every push message shows an alert, also one that it cannot read', async () => {
  const w = worker(), json = v => ({ data: { json: () => v } });
  await w.fire('push', json({ title: 'Needs you: Alpha', body: 'Asks you: Which colour?', tag: 'aaa', id: 'aaa' }));
  assert.deepEqual(plain(w.shown), [{ title: 'Needs you: Alpha', body: 'Asks you: Which colour?', tag: 'aaa', renotify: true, data: { id: 'aaa' } }]);
  assert.equal('icon' in w.shown[0] || 'image' in w.shown[0] || 'badge' in w.shown[0], false, 'nothing that the browser has to fetch from this computer before it shows the alert');
  const silent = { title: 'Claude Watch', body: 'A session needs you.', tag: 'claude-watch', renotify: true, data: { id: '' } };
  const odd = [{ data: null }, {}, { data: { json: () => { throw new Error('not JSON'); } } }, json(null), json('text'), json(7), json([]), json({ title: 5, body: {}, tag: null, id: ['x'] }), json({ title: '', body: '' })];
  for (const event of odd) {
    w.shown.length = 0;
    await w.fire('push', event);
    assert.deepEqual(plain(w.shown), [silent], JSON.stringify(event));
  }
});

test('a click on an alert shows the session: in the open page, or in a new one', async () => {
  const click = async (w, id) => { const n = { closed: 0, close: () => { n.closed++; }, data: id === undefined ? undefined : { id } }; await w.fire('notificationclick', { notification: n }); return n.closed; };
  // No page is open
  const none = worker();
  assert.equal(await click(none, 'aaa'), 1, 'the alert goes away');
  await click(none, 'a b/#?&c');
  await click(none, '');
  await click(none, undefined);
  await click(none, 42);
  assert.deepEqual(none.opened, ['./#s=aaa', './#s=a%20b%2F%23%3F%26c', './', './', './']);
  // Pages are open: the one that you can see gets it
  const hidden = page('hidden'), seen = page('visible'), w = worker([hidden, seen]);
  await click(w, 'aaa');
  assert.deepEqual([hidden.got, hidden.focused, plain(seen.got), seen.focused, w.opened], [[], 0, [{ open: 'aaa' }], 1, []]);
  // Only a hidden one, and the browser does not let it come to the front
  const back = page('hidden', async () => { throw new Error('not allowed'); }), w2 = worker([back]);
  await click(w2, 'bbb');
  assert.deepEqual([plain(back.got), back.focused, w2.opened], [[{ open: 'bbb' }], 1, []]);
});
