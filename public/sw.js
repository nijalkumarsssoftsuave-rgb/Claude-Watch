'use strict';
// The service worker of Claude Watch. It shows the alert that a push message brings, also when the page is closed, and it opens
// the session when you click the alert. It keeps nothing and asks for nothing.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

const text = (x, or) => (typeof x === 'string' && x ? x : or);
self.addEventListener('push', e => {
  let m = {};
  try { m = e.data.json() || {}; } catch { /* not ours: say something all the same */ }
  // Every push message has to show something. A browser takes push away from a page that stays silent.
  // No picture of our own: the browser would fetch it from this computer first, and a phone that cannot reach it right now would show the alert late.
  e.waitUntil(self.registration.showNotification(text(m.title, 'Claude Watch'), {
    body: text(m.body, 'A session needs you.'), tag: text(m.tag, 'claude-watch'), renotify: true, data: { id: text(m.id, '') },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const id = text((e.notification.data || {}).id, '');
  e.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const page = pages.find(p => p.visibilityState === 'visible') || pages[0];
    if (!page) return self.clients.openWindow(id ? `./#s=${encodeURIComponent(id)}` : './');
    await page.focus().catch(() => {});
    return page.postMessage({ open: id });
  })());
});
