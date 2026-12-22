// 서비스 워커: 앱 화면 파일을 저장해 두어 빨리 열리게 하고, "홈 화면에 추가"를 가능하게 해요.
// 파일을 고쳐서 다시 올릴 때는 아래 버전 숫자를 올려 주세요. (예: v2 → v3)
const CACHE = 'dm-shell-17.2';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './firebase-config.js',
  './manifest.webmanifest',
  './manifest-tablet.webmanifest',
  './icons/icon-192.png',
  './icons/apple-touch-icon.png',
  './icons/badge-96.png',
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
  // 브라우저에 잠깐 저장된 옛 파일(GitHub Pages는 최대 10분)을 쓰지 않고, 항상 서버에 새 버전이 있는지 확인
  let fresh = req;
  // 페이지 이동은 redirect: 'manual' — 사이트 주소가 바뀌어 서버가 새 주소로 넘기면(301), 브라우저가 그대로 따라가게
  // (따라간 결과를 서비스 워커가 대신 돌려주면 크롬이 ERR_FAILED로 막아요)
  try { fresh = req.mode === 'navigate' ? new Request(req.url, { cache: 'no-cache', credentials: 'same-origin', redirect: 'manual' }) : new Request(req, { cache: 'no-cache' }); } catch { /* 그대로 */ }
  e.respondWith(
    fetch(fresh)
      .then((res) => {
        if (res.type === 'opaqueredirect') return res;               // 새 주소로 넘기기 → 브라우저가 처리
        if (res.redirected) return Response.redirect(res.url, 302);  // 혹시 따라간 결과면 다시 넘기기로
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
    // 앱을 화면에 켜 두고 있으면 휴대폰 알림을 띄우지 않아요 (앱 안 상단 알림으로 보여줘요).
    // (안드로이드는 화면을 꺼도 '보고 있음'으로 남는 경우가 있어서, 앱에 직접 물어보고
    //  대답이 없으면(=화면 꺼짐·백그라운드) 무조건 알림을 띄워요)
    // 아이폰(사파리)은 받은 알림을 꼭 띄워야 해서 여기서 막지 않고, 알림 서버가 아예 안 보내요.
    const ua = self.navigator.userAgent || '';
    const mustShow = data.kind === 'test' || (/Safari/.test(ua) && !/Chrome|Chromium|CriOS|Android|Edg/.test(ua));
    if (!mustShow && await appOnScreen()) return;
    await self.registration.showNotification(data.title || 'inbox', {
      body: data.body || '',
      tag: data.tag || undefined,
      renotify: !!data.tag,
      icon: 'icons/icon-192.png',
      badge: 'icons/badge-96.png',      // 안드로이드 상태 표시줄용 흰색 아이콘
      data: { url: data.url || '#/' },
      requireInteraction: !!data.requireInteraction,
      vibrate: data.kind === 'call' ? [400, 200, 400, 200, 400] : [200, 100, 200],
      timestamp: Date.now(),
    });
  })());
});

// 열려 있는 앱에게 "지금 화면에 떠 있어?" 물어보기 (0.5초 안에 대답 없으면 아니라고 봄)
async function appOnScreen() { return isViewing(null); }
async function isViewing(url) {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const answers = await Promise.all(wins.map((w) => new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(false), 500);
    ch.port1.onmessage = (ev) => {
      clearTimeout(t);
      const a = ev.data || {};
      resolve(!!a.active && (url === null || a.hash === url));
    };
    try { w.postMessage({ type: 'ping' }, [ch.port2]); } catch { clearTimeout(t); resolve(false); }
  })));
  return answers.some(Boolean);
}

// 폰이 알림 등록 정보를 바꾸면(안드로이드에서 가끔 생김) 바로 새로 등록해 두고,
// 다음에 앱을 열 때 서버에 새 정보를 알려줘요.
self.addEventListener('pushsubscriptionchange', (e) => {
  e.waitUntil((async () => {
    try {
      const opts = e.oldSubscription ? e.oldSubscription.options : null;
      if (opts && opts.applicationServerKey) {
        await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: opts.applicationServerKey });
      }
    } catch { /* 앱을 열면 다시 등록돼요 */ }
  })());
});

// 알림을 누르면 앱을 열고 해당 화면으로 이동
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '#/';
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // 지도(map.html)는 앱 안에 들어 있는 창이라, 알림을 누르면 앱 창 쪽으로 보내야 해요
    const appWins = wins.filter((w) => !/map\.html/.test(w.url));
    const win = appWins.find((w) => w.url.startsWith(self.registration.scope)) || appWins[0];
    if (win) {
      win.postMessage({ type: 'open', url });
      try { await win.focus(); } catch { /* 무시 */ }
      return;
    }
    await self.clients.openWindow(self.registration.scope + url);
  })());
});
