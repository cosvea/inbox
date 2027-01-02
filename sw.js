// 서비스 워커: 앱 화면 파일을 저장해 두어 빨리 열리게 하고, "홈 화면에 추가"를 가능하게 해요.
// 파일을 고쳐서 다시 올릴 때는 아래 버전 숫자를 올려 주세요. (예: v2 → v3)
const CACHE = 'dm-shell-18.18';
const AR_CACHE = 'dm-ar-1'; // 얼굴 필터 파일(ar/): 크고 안 바뀌어서 앱이 바뀌어도 계속 보관 (파일을 바꾸면 숫자를 올려 주세요)
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './i18n.js',
  './towns.js',
  './firebase-config.js',
  './manifest.webmanifest',
  './manifest-tablet.webmanifest',
  './icons/icon-192.png',
  './icons/apple-touch-icon.png',
  './icons/badge-96.png',
  './icons/mufpin-192.png',
  './icons/pin-y.webp',
  './icons/pin-r.webp',
  './icons/mk-y.webp',
  './icons/mk-r.webp',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== AR_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

// 우리 사이트 파일만: 인터넷에서 먼저 받아오고, 안 되면 저장해 둔 것 사용
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  // Firebase 프로그램 파일(주소에 버전이 있어 내용이 바뀌지 않음): 저장해 둔 것을 먼저 → 인터넷 없이도 앱이 켜져요
  if (req.url.startsWith('https://www.gstatic.com/firebasejs/')) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {}); }
      return res;
    })));
    return;
  }
  if (new URL(req.url).origin !== self.location.origin) return;
  if (/\/ar\/[^/]+$/.test(new URL(req.url).pathname)) {
    e.respondWith(caches.open(AR_CACHE).then((c) => c.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.status === 200) c.put(req, res.clone()).catch(() => {});
      return res;
    }))));
    return;
  }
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
    // 알림 서버는 한국어로 보내요 → 이 기기의 언어로 바꿔서 띄워요
    const tr = await pushTranslator();
    await self.registration.showNotification(tr(data.title || 'inbox'), {
      body: tr(data.body || '', true),
      tag: data.tag || undefined,
      renotify: !!data.tag,
      icon: data.kind === 'pin' ? 'icons/mufpin-192.png' : 'icons/icon-192.png', // 새 머핀 알림은 mufpin 로고 (아이폰은 앱 아이콘만 보여 줘요)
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

// ---------------------------------------------------------------------
//  알림 글자 번역 (앱이 알려 준 언어 + i18n.js 사전)
// ---------------------------------------------------------------------
const PREFS = 'dm-prefs';
const LANG_IDX = { en: 0, zh: 1, zht: 2, hi: 3, ja: 4 };
self.addEventListener('message', (e) => {
  const d = e.data || {};
  if (d.type === 'lang' && typeof d.lang === 'string') {
    e.waitUntil(caches.open(PREFS).then((c) => c.put('./__lang', new Response(d.lang))));
    swDict = null;
  }
});
let swDict = null;
async function pushTranslator() {
  const id = (s) => s;
  try {
    const r = await (await caches.open(PREFS)).match('./__lang');
    const lang = r ? await r.text() : 'ko';
    const idx = LANG_IDX[lang];
    if (idx === undefined) return id;
    if (!swDict) {
      const res = (await caches.match('./i18n.js')) || (await fetch('./i18n.js'));
      const txt = await res.text();
      const start = txt.indexOf('export default {') + 15;
      swDict = JSON.parse(txt.slice(start, txt.lastIndexOf('}') + 1));
    }
    const D = swDict;
    const one = (k) => (D[k] && (D[k][idx] || D[k][0])) || k;
    const fill = (k, a) => {
      let s = one(k);
      if (s.includes('||')) { const [o, m] = s.split('||'); s = Number(a[0]) === 1 ? o : m; }
      return s.replace(/\{(\d+)\}/g, (m, i) => (a[i] == null ? '' : String(a[i])));
    };
    const tpl = Object.keys(D).filter((k) => /\{\d+\}/.test(k) && k.replace(/\{\d+\}/g, '').trim().length >= 4).map((k) => {
      const order = [];
      const re = new RegExp('^' + k.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\{(\d+)\}/g, (m, i) => { order.push(+i); return '([\\s\\S]+?)'; }) + '$');
      return { k, re, order };
    });
    const tr = (s) => {
      if (!s) return s;
      if (D[s]) return one(s);
      for (const { k, re, order } of tpl) {
        const m = s.match(re);
        if (m) { const a = []; order.forEach((i, j) => { const x = m[j + 1]; a[i] = D[x] ? one(x) : /.님$/.test(x) ? fill('{0}님', [x.slice(0, -1)]) : x; }); return fill(k, a); }
      }
      const dot = s.indexOf(' · ');
      if (dot > 0 && D[s.slice(0, dot)]) return one(s.slice(0, dot)) + s.slice(dot);
      return s;
    };
    // 본문: 사람이 쓴 메시지는 그대로, 앱 문구만 번역 ('이름: 내용' 모양이면 내용만)
    return (s, isBody) => {
      if (!isBody) return tr(s);
      const whole = tr(s);
      if (whole !== s) return whole;
      const c = s.indexOf(': ');
      if (c > 0) { const rest = s.slice(c + 2); const t2 = tr(rest); if (t2 !== rest) return s.slice(0, c + 2) + t2; }
      return s;
    };
  } catch { return id; }
}
