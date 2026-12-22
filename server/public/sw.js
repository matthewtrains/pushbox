self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(clients.claim()));
self.addEventListener('fetch', () => {});
// Safari cancels subscriptions that don't show a notification for every push.
const mustShow = !/Chrome|Firefox/.test(navigator.userAgent);
self.addEventListener('push', e => e.waitUntil((async () => {
  let p; try { p = e.data.json(); } catch { p = { title: 'PushBox', body: 'New push' }; }
  const open = await clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (!mustShow && open.some(c => c.focused && c.visibilityState === 'visible')) return; // already on screen
  // same tag as the page's own notification, so a push never shows twice
  await self.registration.showNotification(p.title, { body: p.body, icon: '/icon-192.png', tag: 'pb' + (p.id || ''), data: { url: p.url } });
})()));
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = e.notification.data && e.notification.data.url;
  e.waitUntil((async () => {
    if (/^(https?:|\/files\/)/i.test(url || '')) return clients.openWindow(url);
    const [c] = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    return c ? c.focus() : clients.openWindow('/');
  })());
});
