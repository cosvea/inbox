// 서비스 워커: 앱 화면 파일을 저장해 두어 빨리 열리게 하고, "홈 화면에 추가"를 가능하게 해요.
// 파일을 고쳐서 다시 올릴 때는 아래 버전 숫자를 올려 주세요. (예: v2 → v3)
const CACHE = 'dm-shell-v17';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './firebase-config.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 우리 사이트 파일만: 인터넷에서 먼저 받아오고, 안 되면 저장해 둔 것 사용
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req).then((r) => r || caches.match('./index.html'))),
  );
});

// ---------------------------------------------------------------------
//  푸시 알림 받기
// ---------------------------------------------------------------------
self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { data = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    // 앱을 보고 있는 중이면 알림을 띄우지 않음 (아이폰·사파리는 매번 띄워야 해서 예외)
    const ua = self.navigator.userAgent || '';
    const mustShow = /Safari/.test(ua) && !/Chrome|Chromium|CriOS|Android|Edg/.test(ua);
    if (!mustShow) {
      const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (wins.some((w) => w.visibilityState === 'visible' && w.focused)) return;
    }
    await self.registration.showNotification(data.title || 'DM', {
      body: data.body || '',
      tag: data.tag || undefined,
      renotify: !!data.tag,
      icon: 'icons/icon-192.png',
      badge: 'icons/icon-192.png',
      data: { url: data.url || '#/' },
      requireInteraction: !!data.requireInteraction,
      vibrate: data.kind === 'call' ? [400, 200, 400, 200, 400] : [200, 100, 200],
    });
  })());
});

// 알림을 누르면 앱을 열고 해당 화면으로 이동
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '#/';
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find((w) => w.url.startsWith(self.registration.scope)) || wins[0];
    if (win) {
      win.postMessage({ type: 'open', url });
      try { await win.focus(); } catch { /* 무시 */ }
      return;
    }
    await self.clients.openWindow(self.registration.scope + url);
  })());
});
