// =====================================================================
//  DM 앱 — 팔로우 + 1:1 메시지 + 단체 메시지 (릴스·게시물 없음)
//  Firebase Authentication + Cloud Firestore, 서버 없이 GitHub Pages에서 동작
// =====================================================================
import { firebaseConfig } from './firebase-config.js';
import { TOWNS } from './towns.js';
import * as appConfig from './firebase-config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js';
import {
  getAuth, onAuthStateChanged, createUserWithEmailAndPassword,
  signInWithEmailAndPassword, signOut,
  EmailAuthProvider, reauthenticateWithCredential, deleteUser,
  verifyBeforeUpdateEmail, sendPasswordResetEmail,
} from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-auth.js';
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc, collection, query,
  where, orderBy, limit, limitToLast, onSnapshot, serverTimestamp, writeBatch,
  getDocs, getCountFromServer, arrayRemove, arrayUnion, addDoc, deleteField, startAfter, startAt, endBefore, increment, documentId,
} from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-firestore.js';

// 계정 전환: 계정마다 Firebase 로그인 정보를 따로 저장해 두고, 고른 계정으로 앱을 시작해요.
const ACCOUNTS_KEY = 'dm_accounts';
const ACTIVE_KEY = 'dm_active_app';
const PREV_KEY = 'dm_prev_app';
function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* 무시 */ } }
function lsDel(k) { try { localStorage.removeItem(k); } catch { /* 무시 */ } }

// =====================================================================
//  다국어: 한국어(기본) · English · 简体中文 · 繁體中文 · हिन्दी · 日本語
//  - 화면 문구는 한국어 원문을 열쇠로 t('원문') / tt('원문 {0}', 값) 으로 감싸요.
//  - 번역은 i18n.js (한국어가 아닐 때만 불러와요). 없는 문구는 영어 → 한국어 순으로 대신 보여줘요.
//  - 새 문구를 추가하면 i18n.js 에도 4개 언어 번역을 꼭 같이 넣어 주세요.
// =====================================================================
const LANGS = [
  { code: 'ko', name: '한국어', locale: 'ko-KR' },
  { code: 'en', name: 'English', locale: 'en-US' },
  { code: 'zh', name: '简体中文', locale: 'zh-CN' },
  { code: 'zht', name: '繁體中文', locale: 'zh-TW' },
  { code: 'hi', name: 'हिन्दी', locale: 'hi-IN' },
  { code: 'ja', name: '日本語', locale: 'ja-JP' },
];
function detectLang() {
  const saved = lsGet('dm_lang');
  if (saved && LANGS.some((l) => l.code === saved)) return saved;
  for (const raw of navigator.languages || [navigator.language || 'ko']) {
    const l = String(raw).toLowerCase();
    if (l.startsWith('ko')) return 'ko';
    if (l.startsWith('zh')) return /tw|hk|mo|hant/.test(l) ? 'zht' : 'zh';
    if (l.startsWith('hi')) return 'hi';
    if (l.startsWith('ja')) return 'ja';
    if (l.startsWith('en')) return 'en';
  }
  return 'en';
}
const LANG = detectLang();
const LOCALE = LANGS.find((l) => l.code === LANG).locale;
const LANG_IDX = { en: 0, zh: 1, zht: 2, hi: 3, ja: 4 }[LANG];
document.documentElement.lang = { ko: 'ko', en: 'en', zh: 'zh-Hans', zht: 'zh-Hant', hi: 'hi', ja: 'ja' }[LANG];
let DICT = null;
if (LANG !== 'ko') {
  try { DICT = (await import('./i18n.js')).default; } catch (e) { console.warn('번역을 불러오지 못했어요', e); DICT = {}; }
}
function tLookup(k) {
  if (LANG === 'ko' || !DICT) return k;
  const v = DICT[k];
  return (v && (v[LANG_IDX] || v[0])) || k;
}
// 고정 문구
function t(k) { return tLookup(k); }
// 서버(Firestore)에 저장되는 문구는 항상 한국어 원문으로 → 보는 사람 화면에서 tAuto로 번역
let tRev = null;
function toKo(v) { // 번역된 고정 문구(테마 이름 등) → 한국어 원문
  if (LANG === 'ko' || !DICT || typeof v !== 'string') return v;
  if (!tRev) { tRev = new Map(); for (const k in DICT) { const x = DICT[k][LANG_IDX]; if (x && !/\{\d+\}/.test(k) && !tRev.has(x)) tRev.set(x, k); } }
  return tRev.get(v) ?? v;
}
function tk(k, ...a) { return k.replace(/\{(\d+)\}/g, (m, i) => (a[i] === undefined || a[i] === null ? '' : String(a[i]))); }
// 미리보기 글자: '🎬 동영상' 처럼 이모지로 시작하는 앱 문구만 번역 (사람이 쓴 메시지는 그대로)
function tPreview(text) { return /^[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/u.test(text || '') ? tAuto(text) : text; }
// 값이 들어가는 문구: tt('{0}명', n). 번역에 '하나||여럿' 이 있으면 첫 값이 1일 때 앞쪽을 써요 (영어·힌디어 단수/복수)
function tt(k, ...a) {
  let s = tLookup(k);
  if (s.includes('||')) { const [one, other] = s.split('||'); s = Number(a[0]) === 1 ? one : other; }
  return s.replace(/\{(\d+)\}/g, (m, i) => (a[i] === undefined || a[i] === null ? '' : String(a[i]))).replace(/\{\{(\d+)\}\}/g, '{$1}');
}
// 저장된 한국어 문장(시스템 메시지·미리보기 등)을 보는 사람 언어로: 고정 문구 → 그대로, 값이 든 문구 → 모양을 맞춰서
let tAutoRe = null;
function tAuto(text) {
  if (LANG === 'ko' || !DICT || !text) return text;
  if (DICT[text]) return tLookup(text);
  if (!tAutoRe) {
    tAutoRe = Object.keys(DICT).filter((k) => /\{\d+\}/.test(k) && /[가-힣]/.test(k.replace(/\{\d+\}/g, '')) && k.replace(/\{\d+\}/g, '').trim().length >= 4).map((k) => {
      const order = [];
      const re = new RegExp('^' + k.replace(/[.*+?^$()|[\]\\]/g, '\\$&').replace(/\\?\{(\d+)\\?\}/g, (m, i) => { order.push(+i); return '([\\s\\S]+?)'; }) + '$');
      return { k, re, order };
    });
  }
  for (const { k, re, order } of tAutoRe) {
    const m = text.match(re);
    if (m) { const a = []; order.forEach((i, j) => { const x = m[j + 1]; a[i] = DICT[x] ? tLookup(x) : /.님$/.test(x) ? tt('{0}님', x.slice(0, -1)) : x; }); return tt(k, ...a); }
  }
  // '음성 통화 · 3:21' 처럼 앞부분만 고정 문구인 경우
  const dot = text.indexOf(' · ');
  if (dot > 0 && DICT[text.slice(0, dot)]) return tLookup(text.slice(0, dot)) + text.slice(dot);
  return text;
}
// 알림(서비스 워커)도 같은 언어로 보이게 알려 줘요
if ('serviceWorker' in navigator) navigator.serviceWorker.ready.then((r) => r.active && r.active.postMessage({ type: 'lang', lang: LANG })).catch(() => {});
function setLang(code) { lsSet('dm_lang', code); location.reload(); }
const ACTIVE_APP = lsGet(ACTIVE_KEY) || '[DEFAULT]';
const fbApp = ACTIVE_APP === '[DEFAULT]' ? initializeApp(firebaseConfig) : initializeApp(firebaseConfig, ACTIVE_APP);
const auth = getAuth(fbApp);
const db = getFirestore(fbApp);
auth.languageCode = { ko: 'ko', en: 'en', zh: 'zh-CN', zht: 'zh-TW', hi: 'hi', ja: 'ja' }[LANG] || 'en'; // 인증·비밀번호 메일을 쓰는 언어로

// 아이디로만 가입하기 위해, 내부적으로 "아이디@가짜도메인" 형태의 이메일을 써요.
// 실제로 메일이 가지는 않아요. (한 번 정하면 바꾸지 마세요. 바꾸면 기존 계정 로그인이 안 돼요.)
const ID_DOMAIN = 'users.dmapp.example';
const USERNAME_RE = /^[a-z0-9._]{3,20}$/;
const MAX_TEXT = 2000;
const IMAGE_LIMIT = 700_000;
// 채팅 파일: 600KB씩 조각내서 conversations/{방}/files/{파일id}_{번호} 에 저장 (파일 최대 10MB = 18조각, 동영상 최대 30MB = 52조각)
const FILE_CHUNK = 600 * 1024;
const FILE_MAX_BYTES = 10 * 1024 * 1024;
const FILE_MAX_CHUNKS = 52;   // 읽고 지울 때 최대 조각 수 (동영상 기준)
const AVATAR_LIMIT = 120_000;  // 프로필 사진 최대 크기

// ---------------------------------------------------------------------
//  실제 앱처럼 화면 고정
// ---------------------------------------------------------------------
// 아이폰 사파리는 user-scalable=no를 무시해서, 두 손가락 확대를 직접 막아요.
['gesturestart', 'gesturechange', 'gestureend'].forEach((t) =>
  document.addEventListener(t, (e) => e.preventDefault(), { passive: false }));
document.addEventListener('touchmove', (e) => {
  if (e.touches.length > 1 || (e.scale !== undefined && e.scale !== 1)) e.preventDefault();
}, { passive: false });
// 키보드가 올라오면 보이는 영역 높이에 맞춰 앱 틀을 줄이고, 페이지가 위로 밀리지 않게 되돌려요.
let kbBaseH = 0; // 글자 입력 중이 아닐 때의 화면 높이 (키보드가 없을 때)
// 아이폰 홈 화면 앱 + 전체화면(상태 표시줄 뒤까지)일 때, iOS가 화면 높이를
// 상태 표시줄만큼 짧게 알려 주는 버그가 있어요 → 아래쪽이 비어 보임. 그만큼 보충.
const IOS_APP = /iP(hone|od)/.test(navigator.userAgent) && (window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches);
let iosGap = 0;
function fitViewport() {
  const vv = window.visualViewport;
  const height = vv ? vv.height : window.innerHeight;
  // 키보드가 올라와 있는지: 글자 칸에 커서가 있고, 화면이 평소보다 많이 줄었으면
  //  (아이폰·삼성 둘 다 되게 '평소 높이'와 비교 / 키보드가 내려가면 바로 풀림)
  const ae = document.activeElement;
  const typing = !!ae && (ae.tagName === 'TEXTAREA' || (ae.tagName === 'INPUT' && !/^(checkbox|radio|file|button|range)$/.test(ae.type)));
  // 아이폰이 알려 주는 높이를 그대로 써요. (화면 크기로 억지로 늘리면, 전체화면이 아닌 설치에서는
  //  상태 표시줄 높이만큼 화면 밖으로 밀려나요 — 친구 아이폰 16에서 확인)
  //  글 안 쓸 때는 여러 값 중 가장 큰 값(앱 열 때 잠깐 짧게 알려 주는 경우 대비)
  const useH = typing ? height : Math.max(height, window.innerHeight || 0, document.documentElement.clientHeight || 0);
  document.documentElement.style.setProperty('--app-h', `${Math.round(useH)}px`);
  // 아이폰 홈 화면 앱: 높이는 CSS 단위로 (전체화면 설치면 화면 전체, 아니면 보이는 곳)
  document.documentElement.classList.toggle('ios-app', IOS_APP);
  if (IOS_APP) document.documentElement.classList.toggle('fs-full', safeInset('top') > 0);
  if (!typing || height > kbBaseH) kbBaseH = Math.max(height, typing ? kbBaseH : 0);
  const kb = typing && (kbBaseH - height > 120 || window.innerHeight - height > 120);
  document.documentElement.classList.toggle('kb-open', kb);
  if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
}
// 아이폰 홈 화면 앱: 페이지가 화면에 고정(fixed)되지 않으니, 혹시 밀려 올라가면 바로 제자리로
window.addEventListener('scroll', () => { if (IOS_APP && (window.scrollY || window.scrollX)) window.scrollTo(0, 0); }, { passive: true });
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitViewport);
  window.visualViewport.addEventListener('scroll', fitViewport);
}
window.addEventListener('resize', fitViewport);
// 커서가 들어가고 나갈 때도 다시 확인 (키보드가 다 올라온 뒤에 한 번 더)
document.addEventListener('focusin', () => { fitViewport(); setTimeout(fitViewport, 350); });
document.addEventListener('focusout', () => setTimeout(fitViewport, 50));
window.addEventListener('orientationchange', () => setTimeout(fitViewport, 300));
fitViewport();

// =====================================================================
//  리퀴드 글래스 (iOS 26 이상 아이폰에서 자동으로 켜짐 · 설정에서 자동/켜기/끄기)
//  ※ 애플 시스템 효과를 그대로 쓸 수는 없어서, 흐림·반투명·빛 테두리로 비슷하게 만든 거예요.
// =====================================================================
const LG_KEY = 'liquidGlass';
function iosMajor() {
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (!isIOS) return 0;                       // 아이폰이 아님
  const v = ua.match(/Version\/(\d+)/), os = ua.match(/OS (\d+)_/);
  return Math.max(v ? +v[1] : 0, os ? +os[1] : 0) || -1; // -1: 아이폰인데 버전을 알 수 없음
}
function liquidGlassSupported() { return iosMajor() >= 26; }
function liquidGlassPref() { return lsGet(LG_KEY) || 'auto'; }
// =====================================================================
//  스타일 (앱 전체 디자인): 기본 · Y2K · 도트 · 글래스 · 범프
//  ※ '테마'(DM창)는 기본 스타일에선 DM창 배경까지, 다른 스타일에선 '내 말풍선 색'만 바꿔요.
// =====================================================================
const UI_KEY = 'uiTheme';
const UI_THEMES = [
  { id: 'insta', name: t("기본"), desc: t("말랑하고 포근하게"),
    pv: { bg: '#f1f5f0', head: '#f1f5f0', fg: '#16211a', other: '#ffffff', me: '#12994b', meFg: '#fff', font: 'inherit', r: '14px', border: 'none' } },
  { id: 'y2k', name: 'Y2K', desc: t("반짝이는 크롬 · 홀로그램"),
    pv: { bg: 'linear-gradient(160deg,#ffd6f5,#dfe6ff 50%,#d9fff1)', head: 'rgba(255,255,255,.55)', fg: '#3b0764', other: 'linear-gradient(180deg,#fff,#dfe4ff)', me: 'linear-gradient(180deg,#ff9be6,#ff2fb3 55%,#c026d3)', meFg: '#fff', font: "'Jua',sans-serif", r: '20px', border: '1.5px solid #fff' } },
  { id: 'dot', name: t("도트"), desc: t("레트로 픽셀 게임"),
    pv: { bg: '#f4efe1', head: '#f4efe1', fg: '#1b1b1b', other: '#ffffff', me: '#2f5bff', meFg: '#fff', font: "'Galmuri11',monospace", r: '0', border: '2px solid #1b1b1b', shadow: '3px 3px 0 #1b1b1b' } },
  { id: 'glass', name: t("글래스"), desc: t("투명한 유리 · 오로라"),
    pv: { bg: 'radial-gradient(circle at 20% 20%,#c7d2fe,transparent 55%),radial-gradient(circle at 85% 70%,#fbcfe8,transparent 55%),radial-gradient(circle at 30% 90%,#a7f3d0,transparent 50%),#f8fafc', head: 'rgba(255,255,255,.45)', fg: '#111', other: 'rgba(255,255,255,.6)', me: 'linear-gradient(135deg,rgba(99,102,241,.9),rgba(236,72,153,.9))', meFg: '#fff', font: 'inherit', r: '20px', border: '1px solid rgba(255,255,255,.8)' } },
  { id: 'bump', name: t("범프"), desc: t("통통 튀는 컬러 · 귀여움"),
    pv: { bg: '#fff8e7', head: '#fff8e7', fg: '#1a1a1a', other: '#ffffff', me: '#4361ff', meFg: '#fff', font: "'Jua',sans-serif", r: '22px', border: '2px solid #1a1a1a', shadow: '0 3px 0 #1a1a1a' } },
];
const UI_FONTS = {
  y2k: 'https://cdn.jsdelivr.net/npm/@fontsource/jua@5.3.1/index.css',
  bump: 'https://cdn.jsdelivr.net/npm/@fontsource/jua@5.3.1/index.css',
  dot: 'https://cdn.jsdelivr.net/npm/galmuri@2.40.3/dist/galmuri.css',
};
function uiTheme() {
  try { const v = localStorage.getItem(UI_KEY); return UI_THEMES.some((t) => t.id === v) ? v : 'insta'; } catch { return 'insta'; }
}
function loadUiFont(id) {
  const href = UI_FONTS[id];
  if (!href || document.querySelector(`link[data-ui-font="${href}"]`)) return;
  const l = document.createElement('link');
  l.rel = 'stylesheet'; l.href = href; l.dataset.uiFont = href;
  document.head.append(l);
}
function applyUiTheme() {
  const id = uiTheme();
  document.documentElement.dataset.ui = id;
  loadUiFont(id);
  applyLiquidGlass();
}
function setUiTheme(id) {
  try { localStorage.setItem(UI_KEY, id); } catch { /* 무시 */ }
  applyUiTheme();
}
// 스타일 고르기 (메시지 탭 왼쪽 위 버튼)
function openUiThemePicker() {
  const close = () => back.remove();
  // 미리 보기 글꼴도 미리 받아 둠
  Object.keys(UI_FONTS).forEach(loadUiFont);
  const card = (tv) => {
    const v = tv.pv;
    const bub = (mine, text) => h('div', { class: 'utp-bub', style: `align-self:${mine ? 'flex-end' : 'flex-start'};background:${mine ? v.me : v.other};color:${mine ? v.meFg : v.fg};border-radius:${v.r};border:${v.border};box-shadow:${v.shadow || 'none'}` }, text);
    const b = h('button', { class: 'utp-card' + (uiTheme() === tv.id ? ' on' : ''), onclick: () => {
      setUiTheme(tv.id);
      back.querySelectorAll('.utp-card').forEach((x) => x.classList.toggle('on', x === b));
      if (navigator.vibrate) navigator.vibrate(8);
    } },
      h('div', { class: 'utp-pv', style: `background:${v.bg};font-family:${v.font};color:${v.fg}` },
        h('div', { class: 'utp-head', style: `background:${v.head};border-bottom:${v.border === 'none' ? '1px solid rgba(0,0,0,.08)' : v.border}` }, 'inbox'),
        h('div', { class: 'utp-body' }, bub(false, t("안녕!")), bub(true, t("반가워 👋")), bub(false, 'ㅋㅋ'))),
      h('div', { class: 'utp-name' }, tv.name, h('span', { class: 'utp-check', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' })),
      h('div', { class: 'utp-desc' }, tv.desc));
    return b;
  };
  const back = h('div', { class: 'sheet-back', onclick: (e) => { if (e.target === back) close(); } },
    h('div', { class: 'sheet ui-theme-sheet' },
      h('div', { class: 'sheet-title' }, t("스타일")),
      h('div', { class: 'utp-sub' }, t("앱 전체 디자인이 바뀌어요. DM창 테마는 내가 보낸 말풍선 색으로 보여요.")),
      h('div', { class: 'utp-grid' }, ...UI_THEMES.map(card)),
      h('button', { class: 'btn block', style: 'margin:10px 16px 0;width:auto', onclick: close }, t("완료"))));
  document.body.append(back);
}

// 언어 고르기 (바꾸면 앱을 새로 열어요)
function langName(code = LANG) { return (LANGS.find((l) => l.code === code) || LANGS[0]).name; }
function openLangPicker() {
  const back = h('div', { class: 'sheet-back fixed' });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  back.append(h('div', { class: 'sheet lang-sheet' },
    h('div', { class: 'sheet-title' }, t("언어")),
    ...LANGS.map((l) => h('button', { class: 'menu-item lang-item' + (l.code === LANG ? ' on' : ''), lang: { ko: 'ko', en: 'en', zh: 'zh-Hans', zht: 'zh-Hant', hi: 'hi', ja: 'ja' }[l.code],
      onclick: () => { close(); if (l.code !== LANG) setLang(l.code); } },
      h('span', {}, l.name), l.code === LANG ? h('span', { class: 'lang-check', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' }) : null)),
    h('button', { class: 'menu-item cancel', onclick: close }, t("취소"))));
  document.body.append(back);
}
function langButton() {
  return h('button', { type: 'button', class: 'lang-btn', onclick: openLangPicker, 'aria-label': 'Language' },
    h('span', { class: 'lang-globe', html: SET_IC_GLOBE }), langName());
}
const SET_IC_GLOBE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.4 2.4 3.6 5.2 3.6 8.5s-1.2 6.1-3.6 8.5c-2.4-2.4-3.6-5.2-3.6-8.5s1.2-6.1 3.6-8.5z"/></svg>';

function applyLiquidGlass() {
  const pref = liquidGlassPref();
  const ui = document.documentElement.dataset.ui || 'insta';
  // 글래스 스타일은 유리 효과 켜기, 기본·Y2K는 리퀴드 글래스 설정대로, 도트·범프는 끄기
  const byPref = pref === 'on' || (pref === 'auto' && liquidGlassSupported());
  const on = ui === 'glass' ? true : (ui === 'insta' || ui === 'y2k') ? byPref : false;
  document.documentElement.classList.toggle('liquid-glass', on);
}
applyUiTheme();

// ---------------------------------------------------------------------
//  상태
// ---------------------------------------------------------------------
let me = null;            // { uid, username, displayName, photo, bio, isPrivate }
let convs = [];           // 내가 속한 대화 목록
let followReqs = [];      // 나에게 온 팔로우 요청
let followers = [];       // 나를 팔로우하는 사람 (최신순)
let myFollowsReady = false;
let followersReady = false;
let myFollows = new Map(); // 내가 팔로우한 사람 uid → 'accepted' | 'pending'
let pendingQuestions = 0;   // 답변을 기다리는 질문 수
let myBlocks = new Set();   // 내가 차단한 사람
let globalUnsubs = [];
let viewCleanup = null;
let signingUp = false;
const convWatchers = new Set();
const userCache = new Map();

// ---------------------------------------------------------------------
//  작은 도우미들
// ---------------------------------------------------------------------
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v; // 고정된 아이콘에만 사용
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value') el.value = v;
    else if (k === 'checked') el.checked = !!v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

const ICON = {
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg>',
  // 메시지 탭: 앱 로고와 같은 모양의 종이비행기 (평소: 테두리 / 선택됨: 채움)
  chat: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"><path d="M22 2.5L2 10.6l8.5 3.1-1 4.7 3.7 3.1z"/><path d="M22 2.5L10.5 13.7"/></svg>',
  chatFill: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"><path d="M22 2.5L2 10.6l8.5 3.1-1 4.7 3.7 3.1z"/><path d="M22 2.5L10.5 13.7" fill="none" style="stroke:var(--bg)" stroke-width="1.6" stroke-linecap="round"/></svg>',
  search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
  searchBold: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 20s-7.5-4.6-9.3-9.2C1.5 7.6 3.6 4.5 7 4.5c2 0 3.5 1.1 5 3 1.5-1.9 3-3 5-3 3.4 0 5.5 3.1 4.3 6.3C19.5 15.4 12 20 12 20z"/></svg>',
  heartFill: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 20s-7.5-4.6-9.3-9.2C1.5 7.6 3.6 4.5 7 4.5c2 0 3.5 1.1 5 3 1.5-1.9 3-3 5-3 3.4 0 5.5 3.1 4.3 6.3C19.5 15.4 12 20 12 20z"/></svg>',
  photo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><rect x="3" y="5" width="18" height="15" rx="3"/><circle cx="12" cy="12.5" r="3.5"/><path d="M8 5l1.5-2h5L16 5"/></svg>',
  // 지도 탭 (평소: 테두리 / 선택됨: 채움)
  map: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"><path d="M3 6.5l6-2.5 6 2.5 6-2.5v13.5l-6 2.5-6-2.5-6 2.5z"/><path d="M9 4v13.5M15 6.5V20"/></svg>',
  mapFill: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"><path d="M3 6.5l6-2.5 6 2.5 6-2.5v13.5l-6 2.5-6-2.5-6 2.5z"/><path d="M9 4v13.5M15 6.5V20" fill="none" style="stroke:var(--bg)" stroke-width="1.6"/></svg>',
  memo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"><path d="M5 4.5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-6.5L8 21v-3.5H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z"/><path d="M7.5 9.5h9M7.5 13h5.5"/></svg>',
  memoFill: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round" stroke-linecap="round"><path d="M5 4.5h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-6.5L8 21v-3.5H5a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z"/><path d="M7.5 9.5h9M7.5 13h5.5" fill="none" style="stroke:var(--bg)"/></svg>',
  // 기록 탭: 막대 그래프 (평소: 테두리 / 선택됨: 채움)
  records: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"><rect x="3.5" y="12" width="4" height="8" rx="1.2"/><rect x="10" y="5" width="4" height="15" rx="1.2"/><rect x="16.5" y="9" width="4" height="11" rx="1.2"/></svg>',
  recordsFill: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3.5" y="12" width="4" height="8" rx="1.2"/><rect x="10" y="5" width="4" height="15" rx="1.2"/><rect x="16.5" y="9" width="4" height="11" rx="1.2"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.01"/></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="5" y="10" width="14" height="10" rx="2"/><path d="M8 10V7a4 4 0 018 0v3"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  phone: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M5 3.5h3.2l1.6 4.2-2.1 1.4a11 11 0 006.2 6.2l1.4-2.1 4.2 1.6V18a2.5 2.5 0 01-2.7 2.5C9.6 19.9 4.1 14.4 3.5 7.2A2.5 2.5 0 015 3.5z"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="2.5" y="6" width="13" height="12" rx="3"/><path d="M15.5 10.5l6-3.5v10l-6-3.5z"/></svg>',
  mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0013 0M12 17.5V21"/></svg>',
  micOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0013 0M12 17.5V21M4 4l16 16"/></svg>',
  camOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6" width="13" height="12" rx="3"/><path d="M15.5 10.5l6-3.5v10l-6-3.5zM3 3l18 18"/></svg>',
  flip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9a8 8 0 0114-3l2 2M20 15a8 8 0 01-14 3l-2-2"/><path d="M20 4v4h-4M4 20v-4h4"/></svg>',
  hangup: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 9c-3.7 0-7.2 1.2-9.3 3.3a1.6 1.6 0 000 2.3l1.6 1.6a1.6 1.6 0 002 .2l2.3-1.4a1.6 1.6 0 00.7-1.6l-.3-1.6a13 13 0 016 0l-.3 1.6a1.6 1.6 0 00.7 1.6l2.3 1.4a1.6 1.6 0 002-.2l1.6-1.6a1.6 1.6 0 000-2.3C19.2 10.2 15.7 9 12 9z"/></svg>',
};

function icon(name) { return h('span', { html: ICON[name], style: 'display:contents' }); }

// 노크 픽토그램 (문 + 주먹 + 똑똑 표시). 색은 글자색(currentColor)을 따라가요.
// 화면에 여러 개 있어도 서로 안 꼬이게 그릴 때마다 mask 이름을 새로 붙여요.
let svgSeq = 0;
function knockSvg() {
  const id = 'kn' + (++svgSeq);
  return `<svg viewBox="0 0 200 200" fill="currentColor" aria-hidden="true"><defs>
<mask id="${id}f" maskUnits="userSpaceOnUse" x="-50" y="-50" width="300" height="300"><rect x="-50" y="-50" width="300" height="300" fill="#fff"/><g fill="none" stroke="#000" stroke-width="5" stroke-linecap="round"><path d="M100 79H130"/><path d="M100 102H132"/><path d="M100 125H130"/><path d="M52 106C56 130 80 140 104 134"/></g></mask>
<mask id="${id}d" maskUnits="userSpaceOnUse" x="0" y="0" width="200" height="200"><rect width="200" height="200" fill="#fff"/><circle cx="160" cy="104" r="5" fill="#000"/></mask></defs>
<rect x="146" y="14" width="40" height="176" rx="5" mask="url(#${id}d)"/>
<g mask="url(#${id}f)"><path d="M6 144L48 98L78 126L38 170Q30 178 22 171L8 158Q0 151 6 144Z"/><rect x="38" y="50" width="76" height="100" rx="28"/><rect x="84" y="54" width="57" height="25" rx="12.5"/><rect x="84" y="79" width="60" height="23" rx="11.5"/><rect x="84" y="102" width="59" height="23" rx="11.5"/><rect x="84" y="125" width="54" height="23" rx="11.5"/></g>
<g fill="none" stroke="currentColor" stroke-width="6" stroke-linecap="round"><path d="M128 40L118 22"/><path d="M140 36L140 16"/><path d="M116 48L100 36"/><path d="M130 160L120 176"/><path d="M141 164L141 182"/></g></svg>`;
}
// 종이비행기 (앱 로고 모양)
const QUICK_PLANE_SVG = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" aria-hidden="true"><path d="M22 2.5L2 10.6l8.5 3.1-1 4.7 3.7 3.1z"/><path d="M22 2.5L10.5 13.7" fill="none" style="stroke:var(--plane-cut, #fff)" stroke-width="1.6" stroke-linecap="round"/></svg>';
const VM_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 001.5.86l10.5-6.5a1 1 0 000-1.72L9.5 4.64A1 1 0 008 5.5z"/></svg>';
const VM_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6.5" y="5" width="4" height="14" rx="1.2"/><rect x="13.5" y="5" width="4" height="14" rx="1.2"/></svg>';
// 이모지만 보낸 메시지인지: 맞으면 이모지 개수(1~8), 아니면 0 → 말풍선 없이 크게 보여 줘요
const EMOJI_PART = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u200D\uFE0F\uFE0E\u20E3]/gu;
// 보낸 지 15분 안의 내 글자 메시지만 수정 가능 (사진·음성·노크·종이비행기는 X)
const EDIT_WINDOW_MS = 15 * 60 * 1000;
function canEditMessage(m) {
  return !!m && !m.system && !m.pending && !m.image && !m.audio && !m.quick && !m.file && !m.poll && !m.meet && !m.wheel && !m.lots && !!m.text
    && Date.now() - ms(m.createdAt) < EDIT_WINDOW_MS;
}
// ---------------------------------------------------------------------
//  기기별 화면 맞춤: 컴퓨터(마우스, 넓은 창)에서는 가운데 '앱 카드'로 보여 줘요.
//  카드 안에서 뜨는 창·메뉴가 카드 밖으로 나가지 않게, 좌표는 카드 기준으로 바꿔 씀.
// ---------------------------------------------------------------------
const FRAME_MQ = window.matchMedia('(min-width: 760px) and (min-height: 560px) and (hover: hover) and (pointer: fine)');
// 태블릿·노트북·컴퓨터를 가로로 쓸 때: 왼쪽 1/3 메시지 목록 + 오른쪽 2/3 대화방 (인스타그램처럼)
const SPLIT_MQ = window.matchMedia('(min-width: 900px) and (min-height: 500px) and (min-aspect-ratio: 1/1)');
function isSplit() { return SPLIT_MQ.matches; }
function applyFrame() {
  document.documentElement.classList.toggle('split', SPLIT_MQ.matches);
  document.documentElement.classList.toggle('framed', FRAME_MQ.matches && !SPLIT_MQ.matches);
}
applyFrame();
const onLayoutChange = () => { applyFrame(); try { fitViewport(); } catch { /* 무시 */ } if (me && document.getElementById('view')) route(); };
FRAME_MQ.addEventListener?.('change', onLayoutChange);
SPLIT_MQ.addEventListener?.('change', onLayoutChange);

// 왼쪽 칸(메시지 목록): 두 칸일 때 한 번 그려 두고 계속 둠
let sideRendering = false, sideCleanup = null;
function syncSide() {
  const side = document.getElementById('side');
  if (!side) return;
  if (isSplit()) {
    if (!sideCleanup) {
      sideRendering = true;
      try { sideCleanup = viewInbox() || (() => {}); } finally { sideRendering = false; }
    }
    // 지금 열린 대화에 표시
    side.querySelectorAll('a.conv-row').forEach((a) => a.classList.toggle('current', location.hash.startsWith(a.getAttribute('href'))));
  } else if (sideCleanup) {
    try { sideCleanup(); } catch { /* 무시 */ }
    sideCleanup = null; side.replaceChildren();
  }
}
// 두 칸에서 아무 대화도 안 골랐을 때 오른쪽 화면
function viewSplitEmpty() {
  setTabs('inbox');
  mount(h('div', { class: 'screen split-empty' },
    h('div', { class: 'se-box' },
      h('div', { class: 'se-ic', html: '<svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="50" r="46" fill="none" stroke="currentColor" stroke-width="3"/><g transform="translate(4,2)"><polygon points="70,30 40,58 47,76" fill="currentColor" opacity=".55"/><polygon points="70,30 22,50 40,58" fill="currentColor"/></g></svg>' }),
      h('div', { class: 'se-title' }, t("내 메시지")),
      h('div', { class: 'se-sub' }, t("왼쪽에서 대화를 고르거나 새 메시지를 보내 보세요.")),
      h('button', { class: 'btn primary', onclick: () => go('#/new') }, t("메시지 보내기")))));
}

// 폰은 세로로만: 홈 화면에 설치한 앱은 manifest의 portrait로 잠기고, 여기서도 한 번 더 잠가 봄
const PHONE_MQ = window.matchMedia('(pointer: coarse) and (max-height: 500px) and (orientation: landscape), (pointer: coarse) and (max-width: 500px)');
function lockPortrait() {
  if (Math.min(screen.width, screen.height) >= 600) return; // 태블릿은 가로도 허용
  if (!PHONE_MQ.matches && !window.matchMedia('(pointer: coarse) and (max-width: 500px)').matches) return;
  try { screen.orientation?.lock?.('portrait').catch(() => {}); } catch { /* 지원 안 함 */ }
}
lockPortrait();
document.addEventListener('visibilitychange', () => { if (!document.hidden) lockPortrait(); });
function frameBox() {
  if (document.documentElement.classList.contains('framed')) {
    const b = document.body.getBoundingClientRect();
    return { left: b.left, top: b.top, width: b.width, height: b.height };
  }
  return { left: 0, top: 0, width: window.innerWidth, height: window.visualViewport ? window.visualViewport.height : window.innerHeight };
}
// 화면 기준 위치 → 앱(카드) 기준 위치
function toFrame(r) {
  const f = frameBox();
  return { left: r.left - f.left, top: r.top - f.top, width: r.width, height: r.height, right: r.right - f.left, bottom: r.bottom - f.top };
}

// ---------------------------------------------------------------------
//  앱 버전 & 새 버전 바로 적용
//  (sw.js의 캐시 이름 숫자와 같게 맞춰 둠. 설정 화면 맨 아래에 보여요)
// ---------------------------------------------------------------------
const APP_VERSION = '18.18';
// 아이폰 화면 테스트: 설정 맨 아래 버전을 빠르게 5번 누르면 열려요.
//  화면 전체에 색을 칠하고 맨 아래에 빨간 띠를 그려서, 어느 방법에서 빨간 띠가 화면 맨 아래까지 보이는지 확인.
const FS_KEY = 'fsMode3'; // (예전 테스트에서 눌러 둔 방법은 무시)
try { localStorage.removeItem('fsMode'); localStorage.removeItem('fsMode2'); } catch { /* 무시 */ }
try { const m = localStorage.getItem(FS_KEY); if (m) document.documentElement.dataset.fs = m; } catch { /* 무시 */ }
let verTaps = [];
function versionTap() {
  const now = Date.now();
  verTaps = verTaps.filter((t) => now - t < 2000).concat(now);
  if (verTaps.length >= 5) { verTaps = []; openFsDiag(); }
}
function openFsDiag() {
  const cur = () => document.documentElement.dataset.fs || 'a';
  const info = h('div', {});
  const fill = () => {
    const vv = window.visualViewport;
    // 여러 방식으로 잰 '화면 높이'를 모두 보여 줘요 (어느 값이 진짜 화면 끝인지 비교용)
    const probe = (css) => { const d = document.createElement('div'); d.style.cssText = `position:absolute;visibility:hidden;top:0;${css}`; document.body.append(d); const v = Math.round(d.getBoundingClientRect().height); d.remove(); return v; };
    const r = (el) => { const b = el?.getBoundingClientRect(); return b ? `${Math.round(b.top)}~${Math.round(b.bottom)}` : '-'; };
    info.textContent = [
      tt("{0} · 홈화면앱 {1} · 전체화면 {2} · {3}", cur() === 'a' ? t("기본") : t("방법 ") + cur().toUpperCase(), IOS_APP ? t("예") : t("아니오"), document.documentElement.classList.contains('fs-full') ? t("예(100lvh)") : t("아니오(100dvh)"), navigator.userAgent.match(/OS [\d_]+/)?.[0] || ''),
      tt("화면 {0}×{1} · 창 {2}×{3} · 보이는 높이 {4}", screen.width, screen.height, innerWidth, innerHeight, vv ? Math.round(vv.height) : '-'),
      `100lvh ${probe('height:100lvh')} · 100svh ${probe('height:100svh')} · 100dvh ${probe('height:100dvh')} · 100vh ${probe('height:100vh')}`,
      tt("앱높이 {0} · 위안전 {1} · 아래안전 {2}", getComputedStyle(document.documentElement).getPropertyValue('--app-h'), safeInset('top'), safeInset('bottom')),
      tt("html {0} · body {1} · 앱 {2} · 탭바 {3}", r(document.documentElement), r(document.body), r(document.getElementById('app')), r(document.getElementById('tabs'))),
    ].join('\n');
  };
  const btns = h('div', { class: 'fd-btns' }, ...['a', 'b', 'c', 'd'].map((m) => h('button', {
    class: cur() === m ? 'on' : '',
    onclick: (e) => {
      if (m === 'a') delete document.documentElement.dataset.fs; else document.documentElement.dataset.fs = m;
      try { if (m === 'a') localStorage.removeItem(FS_KEY); else localStorage.setItem(FS_KEY, m); } catch { /* 무시 */ }
      btns.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.currentTarget));
      setTimeout(() => { fitViewport(); fill(); }, 50);
    },
  }, m === 'a' ? t("기본") : tt("방법 {0}", m.toUpperCase()))),
  h('button', { onclick: () => el.remove() }, t("닫기")));
  const el = h('div', { class: 'fs-diag' },
    h('div', { class: 'fd-top' }, h('div', {}, t("화면 테스트 · 방법을 하나씩 눌러 보고, 빨간 띠가 화면 맨 아래 끝까지 붙어 보이는 방법을 알려 주세요")), btns),
    h('div', { class: 'fd-mid' }, info),
    h('div', { class: 'fd-bottom' }, t("▼ 맨 아래 (빨간 띠) ▼")));
  document.body.append(el);
  fill();
}
// 아이폰 홈 화면 앱이 상태 표시줄(시계·배터리 줄) 뒤까지 꽉 차 있는지: 꽉 차면 위쪽 안전 영역이 생김
function fullscreenStatus() {
  const standalone = window.navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
  if (!/iP(hone|od)/.test(navigator.userAgent) || !standalone) return null;
  const on = safeInset('top') > 0;
  return h('div', { class: 'fs-status' + (on ? ' on' : '') }, on ? t("전체화면 켜짐") : t("전체화면 꺼짐 · 홈 화면 아이콘을 지우고 다시 추가해 주세요"));
}
let swHadController = !!navigator.serviceWorker?.controller;
let pendingReload = false;
const busyTyping = () => { const a = document.activeElement; return !!a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && !!a.value; };
function reloadForUpdate() {
  if (document.hidden || !busyTyping()) { location.reload(); return; }
  pendingReload = true; // 글 쓰는 중이면 다음에 앱으로 돌아올 때
}
if ('serviceWorker' in navigator) {
  // 새 서비스 워커가 자리 잡으면(= 새 버전이 올라옴) 화면을 한 번 새로 불러와 바로 적용
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!swHadController) { swHadController = true; return; } // 처음 설치될 때는 그냥 둠
    reloadForUpdate();
  });
  // 앱을 다시 볼 때마다(아이폰 홈 화면 앱은 껐다 켜도 이전 화면이 남아 있는 경우가 많아서) 새 버전 확인
  const checkUpdate = async () => {
    try { const reg = await navigator.serviceWorker.getRegistration(); await reg?.update(); } catch { /* 무시 */ }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    if (pendingReload) { location.reload(); return; }
    checkUpdate();
  });
  window.addEventListener('load', () => setTimeout(checkUpdate, 3000));
}

// 화면 위·아래 안전 영역(다이나믹 아일랜드·홈 막대) 높이(px)
// (앱이 막 켜질 때 맨 처음에도 불려서, 바깥 변수 없이 함수 안에 보관)
function safeInset(side) {
  const sp = (safeInset.p ||= {});
  if (!sp.el) {
    sp.el = document.createElement('div');
    sp.el.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)';
    (document.body || document.documentElement).append(sp.el);
  }
  const cs = getComputedStyle(sp.el);
  return parseFloat(side === 'top' ? cs.paddingTop : cs.paddingBottom) || 0;
}
// ---------------------------------------------------------------------
//  메시지 속 링크를 누를 수 있게: http(s)://… · www.… · naver.com 같은 주소
//  (글자는 그대로 글자로 넣고, 링크만 <a>로 감싸요. 웹 주소(http/https)만 허용)
// ---------------------------------------------------------------------
const LINK_RE = /\b((?:https?:\/\/|www\.)[^\s<>"]+|(?:[a-z0-9-]+\.)+(?:com|net|org|kr|co\.kr|io|me|app|dev|gg|tv|ly|so|ai|xyz|site|link|page|info|blog)(?:\/[^\s<>"]*)?)/gi;
function linkify(text) {
  const str = String(text || '');
  const out = [];
  let last = 0;
  for (const mt of str.matchAll(LINK_RE)) {
    let raw = mt[0];
    // 문장 끝 문장부호·닫는 괄호는 링크에서 빼기
    while (/[.,!?;:)\]}'"’”…~>。、！？）」』】]$/.test(raw)) raw = raw.slice(0, -1);
    if (!raw) continue;
    const start = mt.index;
    // 이메일 주소(abc@naver.com)는 링크로 만들지 않음
    if (start > 0 && str[start - 1] === '@') continue;
    let url;
    try {
      url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
    } catch { continue; }
    if (start > last) out.push(str.slice(last, start));
    let px = 0, py = 0;
    out.push(h('a', {
      class: 'msg-link', href: url.href, target: '_blank', rel: 'noopener noreferrer',
      onpointerdown: (e) => { px = e.clientX; py = e.clientY; },
      onclick: (e) => {
        e.stopPropagation();
        // 끌거나(답장 스와이프) 꾹 눌러서 메뉴가 뜬 경우엔 열지 않음
        if (Math.hypot(e.clientX - px, e.clientY - py) > 8 || document.querySelector('.ctx-overlay')) e.preventDefault();
      },
    }, raw));
    last = start + raw.length;
  }
  if (last < str.length) out.push(str.slice(last));
  // 링크가 아닌 글자 부분에서 @아이디도 누를 수 있게
  return (out.length ? out : [str]).flatMap((part) => (typeof part === 'string' ? mentionify(part) : [part]));
}
// @아이디 → 누르면 그 사람 프로필로 (이메일 abc@naver.com 은 제외)
const MENTION_RE = /(^|[^a-zA-Z0-9._@])@([a-zA-Z0-9._]{3,20})/g;
function mentionify(str) {
  const out = [];
  let last = 0;
  for (const mt of str.matchAll(MENTION_RE)) {
    let name = mt[2];
    while (name.endsWith('.')) name = name.slice(0, -1); // 문장 끝 마침표는 빼기
    if (name.length < 3) continue;
    const start = mt.index + mt[1].length; // '@' 위치
    if (start > last) out.push(str.slice(last, start));
    const uname = name.toLowerCase();
    let px = 0, py = 0;
    out.push(h('a', {
      class: 'msg-mention', href: '#', role: 'link',
      onpointerdown: (e) => { px = e.clientX; py = e.clientY; },
      onclick: async (e) => {
        e.preventDefault(); e.stopPropagation();
        if (Math.hypot(e.clientX - px, e.clientY - py) > 8 || document.querySelector('.ctx-overlay')) return;
        try {
          const snap = await getDoc(doc(db, 'usernames', uname));
          if (snap.exists() && snap.data().uid) go(`#/u/${snap.data().uid}`);
          else toast(tt("@{0} 계정을 찾을 수 없어요", uname));
        } catch (err) { console.error(err); toast(t("계정을 불러오지 못했어요")); }
      },
    }, `@${name}`));
    last = start + 1 + name.length;
  }
  if (last < str.length) out.push(str.slice(last));
  return out.length ? out : [str];
}
function emojiOnlyCount(text) {
  const t = String(text || '').replace(/\s+/g, '');
  if (!t || t.length > 64) return 0;
  // 키캡(1️⃣ #️⃣)은 숫자·기호가 섞여 있으니 먼저 지움
  const rest = t.replace(/[#*0-9]\uFE0F?\u20E3/gu, '').replace(EMOJI_PART, '');
  if (rest) return 0;                                   // 글자가 하나라도 섞이면 보통 말풍선
  if (!/[\p{Extended_Pictographic}\p{Regional_Indicator}\u20E3]/u.test(t)) return 0;
  let n;
  try { n = [...new Intl.Segmenter('ko', { granularity: 'grapheme' }).segment(t)].length; }
  catch { n = [...t.replace(/[\u200D\uFE0F\uFE0E\p{Emoji_Modifier}]/gu, '')].length; }
  return n <= 8 ? n : 0;
}

// 빠른 버튼 종류 (채팅방 설정에서 바꿀 수 있어요)
const QUICK_KINDS = {
  knock: { name: t("노크"), svg: knockSvg, labels: [t("똑똑"), t("쾅쾅"), t("쾅쾅쾅!")], preview: t("노크했어요 🚪") },
  plane: { name: t("종이비행기"), svg: () => QUICK_PLANE_SVG, labels: ['', '', ''], preview: t("종이비행기를 날렸어요 ✈️") },
};
function quickOf(c) { return QUICK_KINDS[c?.quick] ? c.quick : 'plane'; } // 기본: 종이비행기
// 노크·종이비행기 그림을 '모양 틀'로 써서 말풍선과 같은 그라데이션을 칠해요 (테마 따라 바뀜)
const QUICK_MASKS = {
  knock: knockSvg().replace(/currentColor/g, '#000'),
  plane: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><defs><mask id="c" maskUnits="userSpaceOnUse" x="0" y="0" width="24" height="24"><rect width="24" height="24" fill="#fff"/><path d="M22 2.5L10.5 13.7" stroke="#000" stroke-width="1.6" stroke-linecap="round"/></mask></defs><path d="M22 2.5L2 10.6l8.5 3.1-1 4.7 3.7 3.1z" fill="#000" stroke="#000" stroke-width="1.2" stroke-linejoin="round" mask="url(#c)"/></svg>',
};
for (const k of Object.keys(QUICK_MASKS)) {
  let svg = QUICK_MASKS[k];
  if (!svg.includes('xmlns=')) svg = svg.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ');
  QUICK_MASKS[k] = `url("data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}")`;
}
function quickArt(kind, cls = '') {
  const el = h('span', { class: `q-art q-${kind} ${cls}` });
  el.style.setProperty('-webkit-mask-image', QUICK_MASKS[kind]);
  el.style.setProperty('mask-image', QUICK_MASKS[kind]);
  return el;
}

// ── 부드럽게 사라지기: 시트·토스트는 .remove() 해도 닫히는 애니메이션이 끝난 뒤에 빠져요 ──
const REDUCED = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// ── 말랑한 버튼 (18.2) ── 어떤 버튼·줄을 눌러도 살짝 눌렸다가 통 하고 돌아와요
//  scale 속성만 따로 움직여서 버튼마다 있는 모양·색 변화와 겹치지 않아요. 이미 자기만의 눌림이 있는 것(own)은 빼요
function pressFeel(own, root = document) {
  if (!Element.prototype.animate) return;
  const bnc = CSS.supports('transition-timing-function', 'linear(0, 1)') ? getComputedStyle(document.documentElement).getPropertyValue('--bounce').trim() : '';
  const BNC = bnc.startsWith('linear') ? bnc : 'cubic-bezier(.34,1.45,.64,1)';
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  let cur = null;
  const free = () => {
    if (!cur) return;
    const { el, a, k } = cur; cur = null;
    const now = parseFloat(getComputedStyle(el).scale) || 1;
    a.cancel();
    el.animate([{ scale: now, easing: 'ease-out' }, { scale: k, offset: now - k > 0.01 ? 0.1 : 0.001, easing: BNC }, { scale: 1 }], { duration: 640 });
  };
  root.addEventListener('pointerdown', (e) => {
    free();
    if (calm.matches || e.button > 0 || !e.isPrimary) return;
    const el = e.target.closest?.('button, a[href], [role="button"], .row, .toggle-row, .set-row, .conv-row, .cv-row, .story-item, summary');
    if (!el || el.disabled || el.closest(own)) return;
    const w = el.offsetWidth, hh = el.offsetHeight;
    if (!w || (w > 200 && hh > 200)) return; // 화면만 한 누름 자리(스토리 넘기기 등)는 제외
    const k = w > 240 ? 0.98 : w > 130 ? 0.96 : w > 64 ? 0.93 : 0.87;
    cur = { el, k, x: e.clientX, y: e.clientY, a: el.animate([{ scale: parseFloat(getComputedStyle(el).scale) || 1 }, { scale: k }], { duration: 150, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' }) };
  }, { capture: true, passive: true });
  root.addEventListener('pointermove', (e) => { if (cur && Math.hypot(e.clientX - cur.x, e.clientY - cur.y) > 12) free(); }, { capture: true, passive: true });
  for (const t of ['pointerup', 'pointercancel']) root.addEventListener(t, free, { capture: true, passive: true });
}
pressFeel('.call-btn, .react-btn, .cam-shutter, .theme-swatch, .quick-btn, .utp-card, .lb-save, .jump-bottom, .plus-btn, .lt-cell, .calc-k, .radial-btn, .sd-add, .sd-card, .qa-fab, .qa-item, .hl-item, .msg-actions, .no-press');

{
  const rawRemove = Element.prototype.remove;
  Element.prototype.remove = function () {
    const c = this.classList;
    if (c && this.isConnected && !this.__closing && (c.contains('sheet-back') || c.contains('toast')) && !REDUCED()) {
      this.__closing = true; c.add('closing');
      setTimeout(() => rawRemove.call(this), c.contains('toast') ? 220 : 250);
      return;
    }
    rawRemove.call(this);
  };
}
function toast(msg, ms = 2400, onclick = null) {
  const t = h('div', { class: 'toast' + (onclick ? ' clickable' : ''), onclick: onclick ? () => { t.remove(); onclick(); } : null }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}

// ---------------------------------------------------------------------
//  팔로우 알림
// ---------------------------------------------------------------------
function followTime(f) { return ms(f.acceptedAt) || ms(f.createdAt); }

// 알림 탭을 마지막으로 본 시각 (이 기기 기준)
function seenKey() { return `activitySeen_${me?.uid}`; }
function getActivitySeen() { try { return Number(localStorage.getItem(seenKey())) || 0; } catch { return 0; } }
function setActivitySeen() { try { localStorage.setItem(seenKey(), String(Date.now())); } catch { /* 무시 */ } }
function unseenFollowers() {
  const seen = getActivitySeen();
  return followers.filter((f) => followTime(f) > seen);
}

async function notifyFollow(f) {
  const u = await getUser(f.follower);
  const text = f.status === 'pending'
    ? tt("{0}님이 팔로우를 요청했어요", u.username)
    : tt("{0}님이 회원님을 팔로우하기 시작했어요", u.username);
  if (!location.hash.startsWith('#/activity') && !document.hidden && !inFocus()) {
    showInAppBanner({ av: avatar(u, 40), title: f.status === 'pending' ? t("팔로우 요청") : t("새 팔로워"), body: text, onTap: () => goClosingMap('#/activity') });
  }
}

async function followUser(uid) {
  const fresh = await getUser(uid, true);
  await setDoc(doc(db, 'follows', `${me.uid}_${uid}`), {
    follower: me.uid, followee: uid, status: fresh.isPrivate ? 'pending' : 'accepted', createdAt: serverTimestamp(),
  });
  notifyServer({ type: 'follow', followee: uid });
}
async function unfollowUser(uid) {
  await deleteDoc(doc(db, 'follows', `${me.uid}_${uid}`));
}

function ms(ts) {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (ts instanceof Date) return ts.getTime();
  return Number(ts) || 0;
}

function timeAgo(tv) {
  const v = ms(tv);
  if (!v) return '';
  const s = Math.max(0, (Date.now() - v) / 1000);
  if (s < 60) return t("방금");
  if (s < 3600) return tt("{0}분", Math.floor(s / 60));
  if (s < 86400) return tt("{0}시간", Math.floor(s / 3600));
  if (s < 86400 * 7) return tt("{0}일", Math.floor(s / 86400));
  return tt("{0}주", Math.floor(s / (86400 * 7)));
}

function timeLabel(t) {
  const d = new Date(ms(t));
  const now = new Date();
  const hm = d.toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return hm;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return tt("어제 {0}", hm);
  const opts = d.getFullYear() === now.getFullYear()
    ? { month: 'long', day: 'numeric', weekday: 'short' }
    : { year: 'numeric', month: 'long', day: 'numeric' };
  return `${d.toLocaleDateString(LOCALE, opts)} ${hm}`;
}

// 프로필 사진이 없을 때 보여줄 회색 사람 실루엣
const SILHOUETTE = '<svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="38" r="19"/><path d="M13 104c1-25 16-40 37-40s36 15 37 40z"/></svg>';
function avatar(user, size = 44) {
  const el = h('div', { class: 'avatar', style: `width:${size}px;height:${size}px` });
  if (user?.photo) {
    el.append(h('img', { src: user.photo, alt: '' }));
  } else {
    el.classList.add('default');
    el.innerHTML = SILHOUETTE;
  }
  return el;
}

function groupAvatar(users, size = 56) {
  if (users.length <= 1) return avatar(users[0], size);
  const s = Math.round(size * 0.72);
  const wrap = h('div', { class: 'avatar-group', style: `width:${size}px;height:${size}px` });
  const a = avatar(users[0], s); a.style.cssText += ';top:0;right:0';
  const b = avatar(users[1], s); b.style.cssText += ';bottom:0;left:0';
  wrap.append(a, b);
  return wrap;
}

function displayName(u) { return u?.displayName?.trim() || u?.username || t("알 수 없음"); }
// 채팅방 안에서 보이는 이름: 그 방에서 정한 별명이 있으면 별명 (그 방 멤버에게만 보여요)
function nickOf(c, u) {
  const n = u && c?.nicknames?.[u.uid];
  return (typeof n === 'string' && n.trim()) ? n.trim() : displayName(u);
}

// 채팅방 테마 (기본 초록 + 8개)
const CHAT_THEMES = [
  { id: 'green', name: t("기본"), me: 'var(--me-default, #12994b)', meDark: 'var(--me-default-dark, #1a8f4a)' },
  { id: 'ocean', name: t("바다"), me: 'linear-gradient(135deg, #2563eb 0%, #0ea5e9 100%)', bg: 'linear-gradient(180deg, #e0f2fe, #f0f9ff)', bgDark: 'linear-gradient(180deg, #0b1d2e, #060d16)', accent: '#2563eb', accentDark: '#38bdf8' },
  { id: 'lavender', name: t("라벤더"), me: 'linear-gradient(135deg, #7c3aed 0%, #c084fc 100%)', bg: 'linear-gradient(180deg, #f3e8ff, #faf5ff)', bgDark: 'linear-gradient(180deg, #1b1230, #0c0816)', accent: '#7c3aed', accentDark: '#c084fc' },
  { id: 'sunset', name: t("노을"), me: 'linear-gradient(135deg, #f97316 0%, #ec4899 100%)', bg: 'linear-gradient(180deg, #ffedd5, #fce7f3)', bgDark: 'linear-gradient(180deg, #2a160c, #1f0b17)', accent: '#ea580c', accentDark: '#fb923c' },
  { id: 'cherry', name: t("체리"), me: 'linear-gradient(135deg, #e11d48 0%, #fb7185 100%)', bg: 'linear-gradient(180deg, #ffe4e6, #fff1f2)', bgDark: 'linear-gradient(180deg, #2a0d14, #14060a)', accent: '#e11d48', accentDark: '#fb7185' },
  { id: 'lemon', name: t("레몬"), me: 'linear-gradient(135deg, #d97706 0%, #fbbf24 100%)', bg: 'linear-gradient(180deg, #fef9c3, #fffbeb)', bgDark: 'linear-gradient(180deg, #261d06, #120e03)', accent: '#d97706', accentDark: '#fbbf24' },
  { id: 'aqua', name: t("아쿠아"), me: 'linear-gradient(135deg, #0d9488 0%, #22d3ee 100%)', bg: 'linear-gradient(180deg, #ccfbf1, #ecfeff)', bgDark: 'linear-gradient(180deg, #062320, #031214)', accent: '#0d9488', accentDark: '#2dd4bf' },
  { id: 'mono', name: t("모노"), me: 'linear-gradient(135deg, #27272a 0%, #52525b 100%)', meDark: 'linear-gradient(135deg, #52525b 0%, #71717a 100%)', bg: 'linear-gradient(180deg, #f4f4f5, #fafafa)', bgDark: 'linear-gradient(180deg, #111113, #000)', accent: '#3f3f46', accentDark: '#d4d4d8' },
  { id: 'candy', name: t("솜사탕"), me: 'linear-gradient(135deg, #f472b6 0%, #a78bfa 100%)', bg: 'linear-gradient(180deg, #fce7f3, #ede9fe)', bgDark: 'linear-gradient(180deg, #241024, #120a1f)', accent: '#db2777', accentDark: '#f472b6' },
];
function themeOf(c) { return CHAT_THEMES.find((t) => t.id === c?.theme) || CHAT_THEMES[0]; }
function applyTheme(el, c) {
  // 일반·다크 두 벌의 색을 모두 넣어 두고, 어느 쪽을 쓸지는 CSS가 휴대폰 모드를 보고 정해요
  //  → 채팅방에 있는 동안 다크 모드를 바꿔도 테마 색까지 바로 같이 바뀌어요
  const t = themeOf(c);
  el.classList.toggle('chat-themed', !!t.bg);
  const set = (k, v) => (v ? el.style.setProperty(k, v) : el.style.removeProperty(k));
  set('--t-me', t.me);
  set('--t-me-dark', t.meDark || t.me);
  set('--t-bg', t.bg); set('--t-bg-dark', t.bgDark);
  set('--t-accent', t.accent); set('--t-accent-dark', t.accentDark);
  // 예전 방식으로 직접 넣었던 값은 지움
  ['--bubble-me', '--chat-bg', '--accent'].forEach((k) => el.style.removeProperty(k));
}
// 단체방 표지가 있으면 표지, 없으면 멤버 사진 두 개
function convAvatar(c, users, size) {
  if (c?.isGroup && c.cover) {
    const el = h('div', { class: 'avatar', style: `width:${size}px;height:${size}px` });
    el.append(h('img', { src: c.cover, alt: '' }));
    return el;
  }
  return c?.isGroup ? groupAvatar(users, size) : avatar(users[0], size);
}

async function getUser(uid, fresh = false) {
  if (!fresh && userCache.has(uid)) return userCache.get(uid);
  const p = getDoc(doc(db, 'users', uid)).then((s) =>
    s.exists() ? { uid, ...s.data() } : { uid, username: t("탈퇴한 사용자"), displayName: '', missing: true });
  userCache.set(uid, p);
  p.catch(() => userCache.delete(uid));
  return p;
}
const getUsers = (uids) => Promise.all(uids.map((u) => getUser(u)));

// =====================================================================
//  활동 상태 (인스타그램처럼): 앱을 보고 있으면 1분마다 '활동 중' 시각을 남겨요.
//  설정에서 끄면 내 상태가 안 보이고, 인스타그램처럼 나도 다른 사람의 상태를 볼 수 없어요.
// =====================================================================
const ACTIVE_NOW_MS = 3 * 60 * 1000;
function activityShownToMe() { return me?.showActivity !== false; }
function activityOf(u) {
  if (!u || u.missing || u.uid === me?.uid || !activityShownToMe() || u.showActivity === false) return null;
  const tv = ms(u.activeAt);
  if (!tv) return null;
  const d = Date.now() - tv;
  if (d < ACTIVE_NOW_MS) return { now: true, text: t("활동 중") };
  if (d < 3600000) return { now: false, text: tt("{0}분 전 활동", Math.floor(d / 60000)) };
  if (d < 86400000) return { now: false, text: tt("{0}시간 전 활동", Math.floor(d / 3600000)) };
  // 하루 넘게 지났을 때 (인스타처럼): 어제 / N일 전 — 일주일이 넘으면 표시 안 함
  if (d < 2 * 86400000) return { now: false, text: t("어제 활동") };
  if (d < 7 * 86400000) return { now: false, text: tt("{0}일 전 활동", Math.floor(d / 86400000)) };
  return null;
}
let lastBeat = 0;
function activityBeat(force = false) {
  if (!me || me.showActivity === false || document.hidden) return;
  if (!force && Date.now() - lastBeat < 45000) return;
  lastBeat = Date.now();
  updateDoc(doc(db, 'users', me.uid), { activeAt: serverTimestamp() }).catch(() => {});
}
function startActivityBeat() {
  activityBeat(true);
  setInterval(() => activityBeat(), 60000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) activityBeat(true); });
}
// 활동 표시 켜기/끄기 (끄면 남아 있던 활동 시각도 지움)
async function setShowActivity(on) {
  const upd = on ? { showActivity: true, activeAt: serverTimestamp() } : { showActivity: false, activeAt: deleteField() };
  await updateDoc(doc(db, 'users', me.uid), upd);
  me.showActivity = on;
  if (on) lastBeat = Date.now(); else delete me.activeAt;
  userCache.delete(me.uid);
}
// 프로필 사진 + 활동 중이면 초록 점
function avatarWithDot(u, size) {
  const a = avatar(u, size);
  const act = activityOf(u);
  if (!act?.now) return a;
  return h('div', { class: 'av-dot-wrap', style: `width:${size}px;height:${size}px` }, a, h('span', { class: 'active-dot', style: `--dot:${Math.max(10, Math.round(size * 0.27))}px` }));
}

function header({ back, left, title, titleEl, right, big }) {
  return h('div', { class: 'header' },
    h('div', { class: 'header-inner' },
      back ? h('button', {
        class: 'icon-btn', 'aria-label': t("뒤로"),
        onclick: () => (typeof back === 'string' ? go(back, { replace: true, back: true }) : goBack()),
      }, icon('back')) : (left || null),
      titleEl || h('div', { class: 'title' + (big ? ' big' : '') }, title || ''),
      right || null,
    ));
}

// ---------------------------------------------------------------------
//  화면 이동 기록
//  - 브라우저(폰) 기록에는 항상 [메시지함, 지금 화면] 두 칸만 남겨요.
//    그래서 화면 왼쪽 끝에서 쓸어넘기기(뒤로 가기 제스처)나 안드로이드 뒤로 버튼을 쓰면
//    바로 전 화면이 아니라 언제나 메시지함으로 돌아가요.
//  - 화면 위쪽의 < 버튼은 앱 안에서 따로 기억해 둔 바로 전 화면으로 가요.
// ---------------------------------------------------------------------
const HOME = '#/';
const isHome = (hsh) => !hsh || hsh === '#' || hsh === HOME;
const navStack = [];

// 스토리를 보는 동안에는 기록을 한 칸 쌓아 둬요 (옆으로 쓸기·뒤로 가기 제스처가 다른 화면으로 가지 않고 스토리만 닫히게).
// 스토리를 닫으며 그 칸을 지우는 동안(history.back 진행 중) 들어온 이동은 잠깐 기다렸다가 처리해요.
let svBackPending = false;
let svQueued = null;
function svFlush() {
  if (!svBackPending) return;
  svBackPending = false;
  const q = svQueued; svQueued = null;
  if (q) go(q[0], q[1]);
}
window.addEventListener('popstate', svFlush);

// 화면 넘김 방향: 1 = 앞으로(오른쪽에서 밀려 들어옴), -1 = 뒤로, 'tab' = 탭끼리(살짝 페이드)
let navDir = null;
// 손가락으로 밀어서 뒤로 가기(아이폰)는 폰이 이미 화면을 넘겨 줬으니, 앱이 같은 모션을 또 틀지 않아요 (두 번 빠지는 문제)
const IOS_TOUCH = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

// ── '앞으로 가기' 없애기 ──
//  뒤로 나온 화면은 브라우저가 '앞으로' 기록에 남겨 둬서, 오른쪽 끝을 밀면 다시 들어가져요. 뒤로 가기만 되게 막아요.
//  0) 탭 홈(메시지함·지도·검색·기록·프로필)에서는 양쪽 끝 모두 폰의 넘기기를 막아요. 옆 탭으로 넘기는 모션과 겹치지 않게
//     미니앱·엽서처럼 앱이 직접 밀어서 뒤로 가는 화면도 왼쪽 끝을 막아요 (어디서 밀어도 똑같이 바로 전 화면으로)
//  1) 그 밖의 화면에서 아이폰: '앞으로' 기록이 있을 때만 오른쪽 끝 터치를 앱이 직접 처리해서 폰의 넘기기가 시작되지 않게 (탭·위아래 스크롤은 그대로 되게 대신 해 줌)
//  2) 그래도 앞으로 넘어가면 바로 제자리로 되돌림
let fwdLeft = false, fwdUndo = false, undoneAt = 0, atHome = isHome(location.hash || HOME);
{
  // 들어오는 중인 화면에 무언가 초점이 가면 브라우저가 #view 를 옆으로 밀어 버릴 수 있어서 바로 되돌림
  document.addEventListener('scroll', (e) => { if (e.target.id === 'view' && e.target.scrollLeft) e.target.scrollLeft = 0; }, true);
  const push = history.pushState.bind(history), rep = history.replaceState.bind(history);
  const here = () => { atHome = isHome(location.hash || HOME); };
  if (history.state && history.state.sv) rep(null, '', location.href); // 스토리를 보다가 새로고침한 흔적 지우기
  history.pushState = (...a) => { push(...a); fwdLeft = false; here(); }; // 새로 들어가면 '앞으로' 기록은 사라짐
  history.replaceState = (...a) => { rep(...a); here(); };
}
window.addEventListener('popstate', (e) => {
  if (fwdUndo) { fwdUndo = false; undoneAt = Date.now(); fwdLeft = true; atHome = isHome(location.hash || HOME); e.stopImmediatePropagation(); return; }
  const st = history.state || {};
  const forward = (atHome && st.fromHome && !isHome(location.hash || HOME)) || (st.sv && !document.querySelector('.story-viewer'));
  fwdLeft = true;
  if (forward) { fwdUndo = true; e.stopImmediatePropagation(); history.back(); return; }
  atHome = isHome(location.hash || HOME);
}, true);
// 되돌리는 동안에는 화면을 다시 그리지 않음 (지금 화면 그대로)
window.addEventListener('hashchange', (e) => { if (fwdUndo) e.stopImmediatePropagation(); else if (undoneAt) { const d = Date.now() - undoneAt; undoneAt = 0; if (d < 500) e.stopImmediatePropagation(); } }, true);
if (IOS_TOUCH) {
  let g = null, glide = 0;
  document.addEventListener('touchstart', (e) => {
    cancelAnimationFrame(glide); g = null;
    const p = e.touches[0];
    if (e.touches.length !== 1 || !e.cancelable) return;
    const root = tabOfHash(location.hash || HOME) && currentTab && !isSplit(); // 탭 홈
    const own = !root && e.target.closest && e.target.closest('.own-swipe-back'); // 앱이 직접 '밀어서 뒤로'를 하는 화면: 폰의 뒤로 가기와 겹치지 않게
    const L = (root || own || noHist()) && p.clientX < 36, R = p.clientX > window.innerWidth - (root ? 36 : 22) && (root || fwdLeft);
    if (!L && !R || (e.target.closest && e.target.closest(L && noHist() ? 'select, input[type=range]' : 'input, textarea, select'))) return;
    if (e.target.closest && e.target.closest('.story-viewer') && !(L && noHist())) return;
    e.preventDefault();
    const hs = e.target.closest && e.target.closest('.story-tray, .no-swipe-back, .mini-chips');
    let sc = e.target.closest && e.target.closest('.scroll, .messages, .sheet');
    while (sc && sc.scrollHeight <= sc.clientHeight + 1) sc = sc.parentElement && sc.parentElement.closest('.scroll, .messages, .sheet');
    g = { x: p.clientX, y: p.clientY, ly: p.clientY, t: e.timeStamp, lt: e.timeStamp, v: 0, sc, hs, lx: p.clientX, el: e.target, dir: '' };
  }, { passive: false, capture: true });
  document.addEventListener('touchmove', (e) => {
    if (radialOpen) g = null;
    if (!g) return;
    const p = e.touches[0], dx = p.clientX - g.x, dy = p.clientY - g.y;
    if (!g.dir && Math.hypot(dx, dy) > 8) g.dir = Math.abs(dy) > Math.abs(dx) ? 'y' : 'x';
    if (g.dir === 'y' && g.sc) {
      const d = g.ly - p.clientY, dt = Math.max(1, e.timeStamp - g.lt);
      g.sc.scrollTop += d; g.v = g.v * 0.4 + (d / dt) * 0.6;
    }
    if (g.dir === 'x' && g.hs) g.hs.scrollLeft += g.lx - p.clientX; // 스토리 줄처럼 옆으로 넘기는 칸
    g.lx = p.clientX; g.ly = p.clientY; g.lt = e.timeStamp;
  }, { passive: true, capture: true });
  document.addEventListener('touchend', (e) => {
    const k = g; g = null;
    if (!k) return;
    if (!k.dir) { if (e.timeStamp - k.t < 500) { if (k.el.matches?.('input, textarea')) k.el.focus(); k.el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: k.x, clientY: k.y })); } return; }
    if (k.dir === 'x' && k.x < 36 && k.lx - k.x > 70 && noHist()) { // 폰의 뒤로 가기 대신: 스토리를 왼쪽 끝에서 밀면 닫기
      const x = k.el.closest && k.el.closest('.story-viewer') && document.querySelector('.story-viewer:not(.closing) .sv-x');
      if (x) { x.click(); return; }
    }
    if (k.dir !== 'y' || !k.sc || e.timeStamp - k.lt > 60) return;
    let v = k.v, last = performance.now(); // 손을 뗀 뒤 미끄러지는 느낌
    const run = (now) => { const dt = Math.min(34, now - last); last = now; k.sc.scrollTop += v * dt; v *= Math.pow(0.997, dt); if (Math.abs(v) > 0.03) glide = requestAnimationFrame(run); };
    glide = requestAnimationFrame(run);
  }, { passive: true, capture: true });
  document.addEventListener('touchcancel', () => { g = null; }, true);
}
window.addEventListener('popstate', (e) => { if (navDir === null && !IOS_TOUCH && !e.hasUAVisualTransition) navDir = -1; });
function go(hash, opts = {}) {
  if (svBackPending) { svQueued = [hash, opts]; return; }
  const { replace = false } = opts;
  const cur = location.hash || HOME;
  if (hash === cur) { route(); return; }
  navDir = tabOfHash(hash) && tabOfHash(cur) ? 'tab' : (opts.back || isHome(hash)) ? -1 : 1;
  if (isHome(hash)) {
    navStack.length = 0;
    if (history.state && history.state.fromHome && !noHist()) history.back(); // 쌓인 기록 없이 메시지함으로
    else { history.replaceState(null, '', HOME); route(); }
    return;
  }
  if (!replace) navStack.push(cur);
  if (isHome(cur) && !noHist()) history.pushState({ fromHome: true }, '', hash);
  else history.replaceState({ fromHome: !!(history.state && history.state.fromHome) }, '', hash);
  route();
}

// 알림을 눌러 들어온 화면은 사용자가 직접 누르고 들어온 게 아니라서, 아이폰의 '밀어서 뒤로'가 이 화면의 앞 기록을 건너뛰고
// 빈 페이지까지 가 버려요(흰 화면). 그래서 메시지함으로 돌아갈 때까지는 폰 대신 앱이 직접 왼쪽 끝 밀기를 처리해요.
// 한 번 나왔다가 다시 들어가도 앞 기록은 여전히 믿을 수 없어서, 아이폰에서는 앱을 끌 때까지(새로고침 포함) 이 방식을 유지하고
// 폰의 기록도 더 쌓지 않아요(noHist). 쌓인 기록이 없으니 빈 페이지로 넘어갈 일이 없어요.
let autoEntry = false;
try { autoEntry = IOS_TOUCH && (sessionStorage.getItem('auto_entry') === '1' || (!isHome(location.hash) && !history.state)); } catch { /* 무시 */ } // 뒤쪽 조건: 알림으로 막 열려서 아직 불러오는 중일 때도
const noHist = () => autoEntry && IOS_TOUCH;
function markAutoEntry() {
  autoEntry = true;
  if (IOS_TOUCH) try { sessionStorage.setItem('auto_entry', '1'); } catch { /* 무시 */ }
}
function guardAutoEntry(el) {
  if (!autoEntry || !IOS_TOUCH || offTarget || !el.classList?.contains('screen') || el.classList.contains('own-swipe-back') || isHome(location.hash || HOME) || tabOfHash(location.hash)) return;
  enableSwipeBack(el, goBack, () => navStack[navStack.length - 1] || HOME, { edge: true });
}

function goBack() {
  const prev = navStack.pop();
  if (!prev || isHome(prev)) go(HOME, { back: true });
  else go(prev, { replace: true, back: true });
}

// 앱 안의 모든 링크(<a href="#/...">)도 위 규칙대로 이동
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href^="#"]');
  if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  // 지금 보고 있는 탭을 또 누르면: 새로고침하지 않고 맨 위로 부드럽게 (새로고침은 당겨서만)
  if (a.classList.contains('tab') && tabOfHash(a.getAttribute('href')) && tabOfHash(a.getAttribute('href')) === tabOfHash(location.hash || '#/')) {
    document.querySelectorAll('#view .scroll').forEach((sc) => { if (sc.scrollTop > 0) sc.scrollTo({ top: 0, behavior: 'smooth' }); });
    return;
  }
  go(a.getAttribute('href'));
});

function dmId(a, b) { return a < b ? `dm_${a}_${b}` : `dm_${b}_${a}`; }
function dmOther(cid) {
  if (!cid.startsWith('dm_')) return null;
  const parts = cid.slice(3).split('_');
  if (parts.length !== 2 || !parts.includes(me.uid)) return null;
  return parts[0] === me.uid ? parts[1] : parts[0];
}

function isUnread(c) {
  const lm = c.lastMessage;
  if (!lm || lm.senderId === me.uid) return false;
  return ms(lm.at) > ms(c.lastRead?.[me.uid]);
}
function isRequestForMe(c) { return (c.requestFor || []).includes(me.uid); }
// 나에게서 삭제한 채팅: 삭제한 뒤로 새 메시지가 없으면 목록에서 숨김 (새 메시지가 오면 그것부터 다시 보여요)
function deletedAtForMe(c) { return ms(c?.deletedAt?.[me.uid]); }
function isDeletedForMe(c) { const d = deletedAtForMe(c); return !!d && ms(c.lastMessage?.at) <= d; }
function isMuted(c) { return !!c?.muted?.[me.uid]; }
// 상단 고정 (나에게만, 최대 2개) — pinnedAt.{내 uid} = 고정한 시각
const MAX_CONV_PINS = 2;
function isConvPinned(c) { return !!c?.pinnedAt?.[me.uid]; }
async function setConvPinned(c, on) {
  if (on) {
    const n = convs.filter((x) => x.id !== c.id && isConvPinned(x) && !isDeletedForMe(x)).length;
    if (n >= MAX_CONV_PINS) { toast(tt("최대 {0}개까지 고정할 수 있어요. 하나를 먼저 해제해 주세요", MAX_CONV_PINS)); return; }
  }
  await updateDoc(doc(db, 'conversations', c.id), { [`pinnedAt.${me.uid}`]: on ? serverTimestamp() : deleteField() });
  toast(on ? t("채팅을 상단에 고정했어요") : t("고정을 해제했어요"));
}
const PIN_IC = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M15.6 2.6a1.2 1.2 0 00-1.9.3l-1.6 3.1-4.2 1.4a1.2 1.2 0 00-.5 2l2.8 2.8-4.6 5.9a.6.6 0 00.8.8l5.9-4.6 2.8 2.8a1.2 1.2 0 002-.5l1.4-4.2 3.1-1.6a1.2 1.2 0 00.3-1.9z"/></svg>';
// 알림 끄기·켜기 / 읽음으로 표시 / 나에게서 삭제
async function setConvMuted(c, on) {
  await updateDoc(doc(db, 'conversations', c.id), { [`muted.${me.uid}`]: on ? true : deleteField() });
  toast(on ? t("이 채팅의 알림을 껐어요") : t("이 채팅의 알림을 켰어요"));
}
async function markConvRead(c) {
  await updateDoc(doc(db, 'conversations', c.id), { [`lastRead.${me.uid}`]: serverTimestamp() });
}
async function deleteConvForMe(c) {
  await updateDoc(doc(db, 'conversations', c.id), { [`deletedAt.${me.uid}`]: serverTimestamp(), [`lastRead.${me.uid}`]: serverTimestamp(), ...(isConvPinned(c) ? { [`pinnedAt.${me.uid}`]: deleteField() } : {}) });
  obList(c.id).forEach((e) => { if (!obFlying.has(e.id)) obDrop(e.id); });
  toast(t("채팅을 삭제했어요"));
}
const BELL_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8.7 3.9A6 6 0 0118 9c0 3.2.7 5.3 1.5 6.6M6.3 6.3A6 6 0 006 9c0 5-2.5 7-2.5 7h13"/><path d="M10.3 20a2 2 0 003.4 0"/><path d="M3 3l18 18"/></svg>';
const BELL_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 9a6 6 0 10-12 0c0 5-2.5 7-2.5 7h17S18 14 18 9z"/><path d="M10.3 20a2 2 0 003.4 0"/></svg>';

// 메시지함에서 채팅을 꾹 눌렀을 때: 누른 자리를 둘러싸고 동그란 버튼이 펼쳐지는 메뉴
//  · 누른 채로 버튼까지 밀고 손을 떼면 바로 실행 / 그냥 떼면 열린 채로 있어서 눌러서 고름 / 빈 곳을 누르면 닫힘
//  · 오른쪽을 누르면 왼쪽으로, 왼쪽을 누르면 오른쪽으로 펼쳐지고, 화면 끝에서는 잘리지 않는 쪽으로 돌아가요
let radialOpen = false;
function openConvRadial(c, row, x, y, pid) {
  const READ_IC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5l4.5 4.5L20 6.5"/></svg>';
  const TRASH_IC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>';
  // 동그란 버튼 아래에는 한 줄에 들어가는 짧은 이름을 써요 ('|짧게'는 번역을 구분하는 표시)
  const sh = (v) => v.split('|')[0];
  const acts = [
    isConvPinned(c) ? [sh(t("고정 해제|짧게")), PIN_IC, () => setConvPinned(c, false)] : [sh(t("상단에 고정|짧게")), PIN_IC, () => setConvPinned(c, true)],
    isMuted(c) ? [sh(t("알림 켜기|짧게")), BELL_ON, () => setConvMuted(c, false)] : [sh(t("알림 끄기|짧게")), BELL_OFF, () => setConvMuted(c, true)],
    isUnread(c) ? [sh(t("읽음으로 표시|짧게")), READ_IC, () => markConvRead(c)] : null,
    [t("삭제"), TRASH_IC, async () => {
      if (!confirm(t("이 채팅을 삭제할까요?\n나에게서만 삭제되고, 상대방에게는 그대로 남아요."))) return;
      await deleteConvForMe(c);
    }, true],
  ].filter(Boolean);
  const fb = frameBox(), W = fb.width, H = fb.height;
  const cx = x - fb.left, cy = y - fb.top;
  // 버튼 자리: 반지름 R 의 호 위에 고르게. 가운데 방향을 돌려 보며 화면 밖으로 덜 나가고, 원하는 쪽(반대편 옆)에 가까운 곳을 골라요
  const R = 98, STEP = 56, BW = 40, UP = 28, DN = 46, top0 = safeInset('top') + 6, bot0 = H - safeInset('bottom') - 6;
  const want = cx > W / 2 ? 180 : 0, n = acts.length;
  const spots = (mid) => acts.map((_, i) => {
    const k = i - (n - 1) / 2, a = (mid + (want === 180 ? -k : k) * -STEP) * Math.PI / 180; // 위에서 아래로
    return [cx + Math.cos(a) * R, cy - Math.sin(a) * R];
  });
  const over = ([px, py]) => Math.max(0, BW + 4 - px) + Math.max(0, px + BW + 4 - W) + Math.max(0, top0 + UP - py) + Math.max(0, py + DN - bot0);
  let best = null;
  for (let d = 0; d <= 180; d += 6) for (const sg of d ? [1, -1] : [1]) {
    const p = spots(want + d * sg), cost = p.reduce((m, q) => m + over(q), 0) * 20 + d;
    if (!best || cost < best.cost) best = { cost, p };
  }
  const pos = best.p.map(([px, py]) => [clamp(px, BW + 4, W - BW - 4), clamp(py, top0 + UP, bot0 - DN)]);

  // 누른 칸은 어두워진 화면 위로 떠 보이게
  const rr = row.getBoundingClientRect();
  const lift = row.cloneNode(true);
  lift.classList.remove('pressing'); lift.classList.add('radial-row'); lift.removeAttribute('href'); lift.setAttribute('aria-hidden', 'true');
  lift.style.cssText = `left:${rr.left - fb.left}px;top:${rr.top - fb.top}px;width:${rr.width}px;height:${rr.height}px`;
  let done = false, hot = -1, armed = false, holding = true;
  const btns = acts.map(([label, ic, , danger], i) => h('button', { class: 'radial-btn' + (danger ? ' danger' : ''), type: 'button', role: 'menuitem', 'aria-label': label,
    style: `left:${pos[i][0]}px;top:${pos[i][1]}px`, onclick: (e) => { e.stopPropagation(); if (armed) run(i); } },
  h('span', { class: 'radial-ic', html: ic }), h('span', { class: 'radial-t' }, label)));
  const ov = h('div', { class: 'radial', role: 'menu' }, lift, ...btns);
  // 진짜 스프링처럼: 손가락 자리에서 '퐁' 튀어나와 살짝 지나쳤다가 탱글하게 제자리로 (transform·opacity만 써서 아이폰에서도 부드럽게)
  const SPR = (p, damp, osc) => p >= 1 ? 1 : 1 - Math.exp(-damp * p) * (Math.cos(osc * p) + damp / osc * Math.sin(osc * p));
  const popFrames = (dx, dy) => Array.from({ length: 31 }, (_, k) => {
    const p = k / 30, m = SPR(p, 7.5, 12), z = SPR(p, 6, 13.5); // 자리는 약 14%, 크기는 약 25% 지나쳤다가 돌아와요
    return { transform: `translate(-50%,-28px) translate(${(dx * (1 - m)).toFixed(2)}px,${(dy * (1 - m)).toFixed(2)}px) scale(${(.1 + .9 * z).toFixed(3)})`, opacity: Math.min(1, p * 9) };
  });
  const setHot = (i) => { if (i === hot) return; hot = i; btns.forEach((b, k) => b.classList.toggle('hot', k === i)); if (i >= 0) haptic(); };
  function close(picked = -1) {
    if (done) return; done = true; radialOpen = false;
    ['pointermove', 'pointerup', 'pointercancel'].forEach((ev) => document.removeEventListener(ev, onPtr, true));
    window.removeEventListener('hashchange', onGone); document.removeEventListener('keydown', onKey);
    ov.classList.remove('show'); ov.style.pointerEvents = 'none';
    if (!REDUCED()) btns.forEach((b, i) => {
      const base = 'translate(-50%,-28px)', off = (q) => `${base} translate(${(cx - pos[i][0]) * q}px,${(cy - pos[i][1]) * q}px)`;
      b.animate(i === picked
        ? [{ transform: base, opacity: 1 }, { transform: `${base} scale(.86)`, opacity: 1, offset: .22 }, { transform: `${base} scale(1.32)`, opacity: 1, offset: .62 }, { transform: `${base} scale(1.42)`, opacity: 0 }]
        : [{ transform: base, opacity: 1 }, { transform: `${off(-.07)} scale(1.07)`, opacity: 1, offset: .3 }, { transform: `${off(1)} scale(.15)`, opacity: 0 }],
      { duration: i === picked ? 340 : 230, delay: i === picked ? 0 : (btns.length - 1 - i) * 18, easing: i === picked ? 'ease-out' : 'ease-in', fill: 'both' });
    });
    setTimeout(() => ov.remove(), 350);
  }
  const run = async (i) => { if (done) return; close(i); try { await acts[i][2](); } catch (e) { toast(authErrorText(e)); } };
  const onGone = () => close(), onKey = (e) => { if (e.key === 'Escape') close(); };
  // 누르고 있던 손가락을 그대로 밀어서 고르기
  function onPtr(e) {
    if (!holding || e.pointerId !== pid) return;
    if (e.type === 'pointermove') {
      const px = e.clientX - fb.left, py = e.clientY - fb.top;
      let bi = -1, bd = 46;
      if (Math.hypot(px - cx, py - cy) > 34) pos.forEach((q, i) => { const d = Math.hypot(px - q[0], py - q[1]); if (d < bd) { bd = d; bi = i; } });
      setHot(bi);
      return;
    }
    holding = false;
    if (e.type === 'pointerup' && hot >= 0) run(hot); else setHot(-1);
    setTimeout(() => { armed = true; }, 60); // 손을 떼면서 생기는 '탭'은 무시
  }
  ['pointermove', 'pointerup', 'pointercancel'].forEach((ev) => document.addEventListener(ev, onPtr, true));
  window.addEventListener('hashchange', onGone); document.addEventListener('keydown', onKey);
  ov.addEventListener('pointerdown', () => { if (!holding) armed = true; }, true);
  ov.addEventListener('click', () => { if (armed) close(); });
  ov.addEventListener('touchmove', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
  document.body.append(ov); radialOpen = true;
  requestAnimationFrame(() => ov.classList.add('show'));
  if (!REDUCED()) {
    btns.forEach((b, i) => {
      const o = { duration: 680, delay: 30 + i * 48, easing: 'linear', fill: 'backwards' };
      b.animate(popFrames(cx - pos[i][0], cy - pos[i][1]), o);
      // 아이콘은 한 박자 늦게 까딱, 이름은 버튼이 자리 잡을 때 떠올라요
      b.querySelector('.radial-ic svg')?.animate([{ transform: 'rotate(-35deg) scale(.5)' }, { transform: 'rotate(14deg) scale(1.15)', offset: .45 }, { transform: 'rotate(-6deg) scale(.97)', offset: .72 }, { transform: 'none' }], { duration: 560, delay: o.delay + 90, easing: 'ease-out', fill: 'backwards' });
      b.querySelector('.radial-t').animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }], { duration: 200, delay: o.delay + 170, easing: 'ease-out', fill: 'backwards' });
    });
  }
}

async function convDisplay(c) {
  const others = c.members.filter((u) => u !== me.uid);
  const users = await getUsers(others.slice(0, 3));
  let title;
  if (c.isGroup) {
    title = c.name?.trim() || (users.map((u) => nickOf(c, u)).join(', ') + (others.length > 3 ? tt(" 외 {0}명", others.length - 3) : '')) || t("나만 있는 그룹");
  } else {
    title = nickOf(c, users[0]);
  }
  return { title, users };
}

function previewText(lm) {
  if (!lm) return '';
  const mine = lm.senderId === me.uid;
  if (lm.system) return tAuto(lm.text); // 저장된 한국어 안내 문장 → 보는 사람 언어로
  if (lm.audio) return mine ? t("나: 음성 메시지를 보냈어요 🎤") : t("음성 메시지를 보냈어요 🎤");
  if (lm.story) return mine ? tt("나: 스토리에 답장했어요 · {0}", lm.text) : tt("스토리에 답장했어요: {0}", lm.text);
  const body = lm.quick && QUICK_KINDS[lm.quick]
    ? (lm.quick === 'plane' && !mine ? t("종이비행기가 나에게 꽂혔어요 ✈️") : QUICK_KINDS[lm.quick].preview)
    : (lm.image ? t("사진을 보냈어요") : tPreview(lm.text));
  return mine ? tt("나: {0}", body) : body;
}

// ---------------------------------------------------------------------
//  사진 줄이기 (무료 저장 용량을 아끼기 위해 JPEG로 압축)
// ---------------------------------------------------------------------
function loadImage(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error(t("사진을 열 수 없어요"))); };
    img.src = url;
  });
}

async function compressImage(file, maxSide, maxChars, square = false) {
  const img = await loadImage(file);
  let side = maxSide;
  for (let attempt = 0; attempt < 6; attempt++) {
    let sw = img.naturalWidth, sh = img.naturalHeight, sx = 0, sy = 0;
    if (square) { const m = Math.min(sw, sh); sx = (sw - m) / 2; sy = (sh - m) / 2; sw = sh = m; }
    const scale = Math.min(1, side / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * scale)), hgt = Math.max(1, Math.round(sh * scale));
    const cv = document.createElement('canvas');
    cv.width = w; cv.height = hgt;
    const ctx = cv.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, hgt);
    ctx.drawImage(img, sx, sy, sw, sh, 0, 0, w, hgt);
    for (const q of [0.8, 0.65, 0.5]) {
      const url = cv.toDataURL('image/jpeg', q);
      if (url.length <= maxChars) return { url, w, h: hgt };
    }
    side = Math.round(side * 0.75);
  }
  throw new Error(t("사진이 너무 커요"));
}

function pickImage() {
  return new Promise((res) => {
    const inp = h('input', { type: 'file', accept: 'image/*', style: 'display:none' });
    inp.addEventListener('change', () => { res(inp.files?.[0] || null); inp.remove(); });
    document.body.append(inp);
    inp.click();
  });
}

// ---------------------------------------------------------------------
//  사진 편집기 (프로필 사진 · 하이라이트 커버): 편집 틀이 실제로 보이는 칸과 똑같은 모양이에요
//  frame: 'avatar'(프로필 네모) | 'hl'(하이라이트 세로 카드 76×102)
//  한 손가락 이동 · 두 손가락/슬라이더 확대 · 90° 회전 · 좌우 반전 · 밝기 → 틀 비율 그대로 JPEG(dataURL)로 돌려줘요
// ---------------------------------------------------------------------
function openCircleCropper({ src, title = t("사진 편집"), frame = 'avatar', size = 320, maxChars = AVATAR_LIMIT, confirmLabel = t("완료") }) {
  const AR = frame === 'hl' ? 102 / 76 : 1; // 세로 ÷ 가로
  return new Promise((resolve) => {
    const img = new Image();
    img.onerror = () => { toast(t("사진을 열 수 없어요")); resolve(null); };
    img.onload = () => start();
    img.src = src;
    function start() {
      const st = { rot: 0, flip: false, zoom: 1, ox: 0, oy: 0, bright: 100 };
      const cv = h('canvas', { class: 'cc-canvas' });
      const grid = h('div', { class: 'cc-grid' }, h('span'), h('span'), h('span'), h('span'));
      const stage = h('div', { class: 'cc-stage' }, cv, h('div', { class: `cc-circle cc-f-${frame}` }, grid));
      const zoomIn = h('input', { class: 'cc-range', type: 'range', min: '100', max: '500', value: '100', 'aria-label': t("확대") });
      const brightIn = h('input', { class: 'cc-range', type: 'range', min: '50', max: '150', value: '100', 'aria-label': t("밝기") });
      const zoomVal = h('span', { class: 'cc-val' }, '100%');
      const brightVal = h('span', { class: 'cc-val' }, '0');
      let S = 300, DPR = Math.min(2, window.devicePixelRatio || 1);
      const rotated = () => st.rot % 180 !== 0;
      const iw = () => (rotated() ? img.naturalHeight : img.naturalWidth);
      const ih = () => (rotated() ? img.naturalWidth : img.naturalHeight);
      const baseScale = (box) => Math.max(box / iw(), box * AR / ih()); // 틀을 빈틈없이 덮는 크기 (box = 가로)
      function clamp() {
        const sc = baseScale(S) * st.zoom;
        const mx = Math.max(0, (iw() * sc - S) / 2), my = Math.max(0, (ih() * sc - S * AR) / 2);
        st.ox = Math.max(-mx, Math.min(mx, st.ox)); st.oy = Math.max(-my, Math.min(my, st.oy));
      }
      function draw(ctx, box, ratio) {
        ctx.save();
        ctx.clearRect(0, 0, box * ratio, box * AR * ratio);
        ctx.scale(ratio, ratio);
        ctx.translate(box / 2 + st.ox * box / S, box * AR / 2 + st.oy * box / S);
        ctx.rotate(st.rot * Math.PI / 180);
        if (st.flip) ctx.scale(-1, 1);
        const sc = baseScale(box) * st.zoom;
        ctx.scale(sc, sc);
        if (st.bright !== 100) ctx.filter = `brightness(${st.bright}%)`;
        ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
        ctx.restore();
      }
      const paint = () => {
        clamp();
        draw(cv.getContext('2d'), S, DPR);
        zoomIn.value = String(Math.round(st.zoom * 100)); zoomVal.textContent = `${Math.round(st.zoom * 100)}%`;
        brightVal.textContent = String(st.bright - 100 > 0 ? `+${st.bright - 100}` : st.bright - 100);
      };
      function layout() {
        S = Math.round(Math.min(window.innerWidth - 32, window.innerHeight * 0.52 / AR, 440));
        const SH = Math.round(S * AR);
        stage.style.width = `${S}px`; stage.style.height = `${SH}px`; stage.style.setProperty('--cc-w', `${S}px`);
        cv.width = Math.round(S * DPR); cv.height = Math.round(SH * DPR);
        cv.style.width = `${S}px`; cv.style.height = `${SH}px`;
        paint();
      }
      // ---- 손가락 조작 ----
      const ptrs = new Map();
      let g = null;
      const info = () => { const [a, b] = [...ptrs.values()]; return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 }; };
      stage.addEventListener('pointerdown', (e) => {
        ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
        try { stage.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
        stage.classList.add('dragging');
        if (ptrs.size === 1) g = { t: 'move', sx: e.clientX, sy: e.clientY, ox: st.ox, oy: st.oy };
        else if (ptrs.size === 2) { const p = info(); g = { t: 'pinch', d0: p.d, z0: st.zoom, mx0: p.mx, my0: p.my, ox: st.ox, oy: st.oy }; }
      });
      stage.addEventListener('pointermove', (e) => {
        if (!ptrs.has(e.pointerId) || !g) return;
        ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (g.t === 'move') { st.ox = g.ox + (e.clientX - g.sx); st.oy = g.oy + (e.clientY - g.sy); }
        else if (ptrs.size >= 2) {
          const p = info();
          st.zoom = Math.max(1, Math.min(5, g.z0 * p.d / g.d0));
          st.ox = g.ox + (p.mx - g.mx0); st.oy = g.oy + (p.my - g.my0);
        }
        paint();
      });
      const up = (e) => {
        ptrs.delete(e.pointerId);
        if (ptrs.size === 1) { const [r] = [...ptrs.values()]; g = { t: 'move', sx: r.x, sy: r.y, ox: st.ox, oy: st.oy }; }
        if (!ptrs.size) { g = null; stage.classList.remove('dragging'); }
      };
      stage.addEventListener('pointerup', up);
      stage.addEventListener('pointercancel', up);
      stage.addEventListener('wheel', (e) => { e.preventDefault(); st.zoom = Math.max(1, Math.min(5, st.zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08))); paint(); }, { passive: false });
      ['gesturestart', 'gesturechange'].forEach((t) => stage.addEventListener(t, (e) => e.preventDefault()));
      zoomIn.addEventListener('input', () => { st.zoom = Number(zoomIn.value) / 100; paint(); });
      brightIn.addEventListener('input', () => { st.bright = Number(brightIn.value); paint(); });
      const tool = (label, ic, fn) => h('button', { class: 'cc-tool', type: 'button', 'aria-label': label, onclick: fn }, h('span', { class: 'cc-ic', html: ic }), h('span', {}, label));
      const tools = h('div', { class: 'cc-tools' },
        tool(t("회전"), '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/></svg>', () => { st.rot = (st.rot + 90) % 360; st.ox = st.oy = 0; paint(); }),
        tool(t("반전"), '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v18"/><path d="M8 7L3 12l5 5z"/><path d="M16 7l5 5-5 5z"/></svg>', () => { st.flip = !st.flip; st.ox = -st.ox; paint(); }),
        tool(t("처음으로"), '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12a8 8 0 1 0 2.3-5.7"/><path d="M4 4v5h5"/></svg>', () => { Object.assign(st, { rot: 0, flip: false, zoom: 1, ox: 0, oy: 0, bright: 100 }); brightIn.value = '100'; paint(); }));
      const finish = (val) => { window.removeEventListener('resize', layout); root.classList.add('closing'); setTimeout(() => root.remove(), 180); resolve(val); };
      const done = h('button', { class: 'cc-done', type: 'button' }, confirmLabel);
      done.addEventListener('click', () => {
        // 결과: 가로 size, 틀 비율 그대로 화면에서 본 대로. 너무 크면 화질 → 크기 순으로 줄여요
        let url = '';
        for (const k of [1, 0.85, 0.7]) {
          const w = Math.round(size * k), out = document.createElement('canvas'); out.width = w; out.height = Math.round(w * AR);
          const octx = out.getContext('2d');
          octx.fillStyle = '#fff'; octx.fillRect(0, 0, out.width, out.height);
          draw(octx, w, 1);
          for (const q of k === 0.7 ? [0.7, 0.55, 0.4] : [0.88, 0.8, 0.7, 0.6]) { url = out.toDataURL('image/jpeg', q); if (url.length <= maxChars) break; }
          if (url.length <= maxChars) break;
        }
        if (url.length > maxChars) { toast(t("사진이 너무 커요. 다른 사진을 골라 주세요")); return; }
        finish(url);
      });
      const root = h('div', { class: 'cc-root' },
        h('div', { class: 'cc-head' }, h('button', { class: 'cc-cancel', type: 'button', onclick: () => finish(null) }, t("취소")), h('div', { class: 'cc-title' }, title), done),
        h('div', { class: 'cc-body' }, stage,
          h('div', { class: 'cc-hint' }, t("끌어서 옮기고, 두 손가락으로 크기를 조절해요")),
          tools,
          h('div', { class: 'cc-slider' }, h('span', { class: 'cc-lab' }, t("확대")), zoomIn, zoomVal),
          h('div', { class: 'cc-slider' }, h('span', { class: 'cc-lab' }, t("밝기")), brightIn, brightVal)));
      document.body.append(root);
      window.addEventListener('resize', layout);
      requestAnimationFrame(() => { root.classList.add('show'); layout(); });
    }
  });
}

const SAVE_IC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="M7 10.5l5 5 5-5"/><path d="M5 19.5h14"/></svg>';
// 앱 안의 사진은 모두 이걸로 크게 봐요. (사진이 data: 주소라 window.open 으로 새 창을 열면 빈 흰 화면이 떠요)
function showLightbox(src, at) {
  const close = () => { window.removeEventListener('hashchange', close); lb.remove(); }; // 뒤로 가기로 화면이 바뀌면 같이 닫힘
  window.addEventListener('hashchange', close);
  const lb = h('div', { class: 'lightbox', onclick: close },
    h('img', { src, alt: '' }),
    h('button', { class: 'lb-save', 'aria-label': t("저장"), html: SAVE_IC, onclick: (e) => { e.stopPropagation(); saveMedia(src, 'photo', at); } }));
  document.body.append(lb);
}

// ---------------------------------------------------------------------
//  사진·음성 메시지 저장
//  - 폰: 공유 창(아이폰 '이미지 저장'·'파일에 저장' / 삼성 '저장')으로 → 앨범·파일에 바로
//  - 컴퓨터: 바로 다운로드
// ---------------------------------------------------------------------
const MIME_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic',
  'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };
function dataUrlToBlob(src) {
  const [head, b64] = src.split(',');
  const mime = (head.match(/data:([^;,]+)/) || [])[1] || 'application/octet-stream';
  const bin = head.includes(';base64') ? atob(b64) : decodeURIComponent(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mime });
}
async function saveMedia(src, kind, at) {
  if (!src) return;
  try {
    // data: 주소는 바로(누른 순간 안에) 파일로 바꿔야 아이폰 공유 창이 열려요
    const blob = /^data:/i.test(src) ? dataUrlToBlob(src) : await (await fetch(src)).blob();
    const type = (blob.type || '').split(';')[0];
    const ext = MIME_EXT[type] || (kind === 'photo' ? 'jpg' : 'm4a');
    const d = at ? new Date(ms(at)) : new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    const name = `inbox_${kind === 'photo' ? t("사진") : t("음성")}_${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}_${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}.${ext}`;
    const file = new File([blob], name, { type: type || blob.type });
    const touch = window.matchMedia('(pointer: coarse)').matches;
    if (touch && navigator.canShare?.({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; }
      catch (e) { if (e?.name === 'AbortError') return; /* 공유가 안 되면 아래 다운로드로 */ }
    }
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: name, style: 'display:none' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    toast(kind === 'photo' ? t("사진을 저장했어요") : t("음성 메시지를 저장했어요"));
  } catch (e) {
    console.error(e);
    toast(t("저장하지 못했어요"));
  }
}

// ---------------------------------------------------------------------
//  로그인 / 회원가입
// ---------------------------------------------------------------------
function authErrorText(e) {
  const c = e?.code || '';
  if (c.includes('invalid-credential') || c.includes('wrong-password') || c.includes('user-not-found')) return t("아이디 또는 비밀번호가 틀렸어요.");
  if (c.includes('email-already-in-use')) return t("이미 있는 아이디예요.");
  if (c.includes('invalid-email')) return t("이메일 주소 형식이 올바르지 않아요.");
  if (c.includes('requires-recent-login')) return t("보안을 위해 비밀번호를 다시 입력해 주세요.");
  if (c.includes('weak-password')) return t("비밀번호는 6자 이상이어야 해요.");
  if (c.includes('too-many-requests')) return t("시도가 너무 많아요. 잠시 후 다시 해 주세요.");
  if (c.includes('network')) return t("인터넷 연결을 확인해 주세요.");
  if (c.includes('permission')) return t("권한 오류예요. firestore.rules가 적용됐는지 확인해 주세요.");
  return tt("문제가 생겼어요: {0}", e?.message || c);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
// 메일을 보내는 주소 (Firebase 콘솔에서 발신 도메인을 바꾸면 여기도 바꾸기)
const MAIL_FROM = `noreply@${firebaseConfig.authDomain}`;
// 자주 하는 오타: 보내도 도착하지 않는 주소라 가입 전에 한 번 물어봐요
const MAIL_FIX = { 'naver.con': 'naver.com', 'naver.cm': 'naver.com', 'naver.co': 'naver.com', 'naver.net': 'naver.com', 'nave.com': 'naver.com', 'naer.com': 'naver.com', 'navar.com': 'naver.com', 'never.com': 'naver.com', 'gmail.con': 'gmail.com', 'gmail.cm': 'gmail.com', 'gmail.co': 'gmail.com', 'gmial.com': 'gmail.com', 'gamil.com': 'gmail.com', 'gmai.com': 'gmail.com', 'gmil.com': 'gmail.com', 'gmaill.com': 'gmail.com', 'hanmail.com': 'hanmail.net', 'hanmail.con': 'hanmail.net', 'daum.com': 'daum.net', 'daum.con': 'daum.net', 'kakao.con': 'kakao.com', 'icloud.con': 'icloud.com', 'iclould.com': 'icloud.com', 'hotmail.con': 'hotmail.com', 'nate.con': 'nate.com' };
const mailFix = (email) => { const [a, d] = email.split('@'); return MAIL_FIX[d] ? `${a}@${MAIL_FIX[d]}` : ''; };
const MAIL_BOX = [[/@naver\.com$/i, 'https://mail.naver.com'], [/@(gmail|googlemail)\.com$/i, 'https://mail.google.com'], [/@(daum|hanmail)\.net$/i, 'https://mail.daum.net'], [/@kakao\.com$/i, 'https://mail.kakao.com'], [/@nate\.com$/i, 'https://mail.nate.com'], [/@(outlook|hotmail|live)\./i, 'https://outlook.live.com/mail/'], [/@(icloud|me|mac)\.com$/i, 'https://www.icloud.com/mail']];
let mailAsked = ''; // 오타 같아서 한 번 물어본 주소 (그대로 다시 누르면 보내기)
const mailTypo = (email) => { const f = mailFix(email); if (!f || mailAsked === email) return ''; mailAsked = email; return tt("혹시 {0} 아닌가요? 맞게 적었다면 한 번 더 눌러 주세요.", f); };

function renderAuth(mode = 'login', opts = {}) {
  hideLaunch();
  const app = document.getElementById('app');
  app.replaceChildren();
  const err = h('div', { class: 'error' });
  const notice = opts.notice ? h('div', { class: 'auth-notice' }, opts.notice) : null;
  const uIn = h('input', {
    class: 'field', placeholder: mode === 'login' ? t("아이디 또는 이메일") : t("아이디"),
    autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
    maxlength: mode === 'login' ? '100' : '20', value: opts.email || '',
  });
  const eIn = h('input', { class: 'field', type: 'email', placeholder: t("이메일"), autocomplete: 'email', autocapitalize: 'none', maxlength: '100' });
  const pIn = h('input', { class: 'field', type: 'password', placeholder: t("비밀번호"), autocomplete: mode === 'login' ? 'current-password' : 'new-password' });
  const p2In = h('input', { class: 'field', type: 'password', placeholder: t("비밀번호 확인"), autocomplete: 'new-password' });
  const nIn = h('input', { class: 'field', placeholder: t("이름 (선택)"), maxlength: '30' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, mode === 'login' ? t("로그인") : t("가입하기"));
  const agreeIn = h('input', { type: 'checkbox', class: 'agree-cb' });
  const agree = h('label', { class: 'agree-row' }, agreeIn,
    h('span', {}, t("만 14세 이상이며, "),
      h('a', { href: 'terms.html', target: '_blank', rel: 'noopener' }, t("이용약관")), t("과 "),
      h('a', { href: 'privacy.html', target: '_blank', rel: 'noopener' }, t("개인정보처리방침")), t("(국외 이전 포함)에 동의해요")));

  uIn.addEventListener('input', () => { uIn.value = uIn.value.toLowerCase().replace(/\s/g, ''); });

  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      const id = uIn.value.trim().toLowerCase();
      const pw = pIn.value;
      if (pw.length < 6) { err.textContent = t("비밀번호는 6자 이상이어야 해요."); return; }
      btn.disabled = true;
      try {
        if (mode === 'login') {
          if (id.includes('@')) {
            await signInWithEmailAndPassword(auth, id, pw);
          } else {
            if (!USERNAME_RE.test(id)) throw { code: 'auth/invalid-credential' };
            let email = await loginEmailFor(id);
            if (!email) {
              // 이메일 인증을 마친 계정: 알림 서버가 비밀번호를 확인한 뒤 로그인용 이메일을 알려 줌
              const r = await loginIdLookup(id, pw);
              if (r.email) email = r.email;
              else if (r.error === 'wrong') throw new Error(t("아이디 또는 비밀번호가 틀렸어요."));
              else if (r.error === 'too-many') throw new Error(t("비밀번호를 여러 번 틀렸어요. 15분 뒤에 다시 시도해 주세요."));
              else if (r.error === 'offline') throw new Error(t("지금은 아이디로 로그인할 수 없어요. 이메일로 로그인해 주세요."));
              else email = `${id}@${ID_DOMAIN}`; // 예전 방식으로 가입한 계정
            }
            try { await signInWithEmailAndPassword(auth, email, pw); }
            catch (e3) {
              if (String(e3?.code || '').match(/invalid-credential|user-not-found|wrong-password/)) {
                throw new Error(t("아이디 또는 비밀번호가 틀렸어요."));
              }
              throw e3;
            }
          }
        } else {
          if (!USERNAME_RE.test(id)) throw new Error(t("아이디는 영문 소문자, 숫자, 마침표(.), 밑줄(_)로 3~20자예요."));
          const email = eIn.value.trim().toLowerCase();
          if (!EMAIL_RE.test(email)) throw new Error(t("이메일 주소를 정확히 입력해 주세요."));
          const typo = mailTypo(email); if (typo) throw new Error(typo);
          if (pw !== p2In.value) throw new Error(t("비밀번호가 서로 달라요."));
          if (!agreeIn.checked) throw new Error(t("만 14세 이상인지와 약관 동의를 확인해 주세요."));
          await signUp(id, pw, nIn.value.trim(), email);
        }
      } catch (e2) {
        console.error(e2);
        err.textContent = e2?.code ? authErrorText(e2) : (e2?.message || t("문제가 생겼어요"));
        btn.disabled = false;
      }
    },
  },
    notice,
    uIn,
    mode === 'signup' ? nIn : null,
    mode === 'signup' ? eIn : null,
    pIn,
    mode === 'signup' ? p2In : null,
    mode === 'signup' ? h('div', { class: 'hint' }, t("가입 후 이메일로 온 인증 링크를 눌러야 앱을 쓸 수 있어요. 인증한 이메일로 비밀번호도 찾을 수 있어요.")) : null,
    mode === 'signup' ? agree : null,
    btn,
    err,
    mode === 'login' ? h('button', { type: 'button', class: 'forgot-link', onclick: () => renderForgot(uIn.value.includes('@') ? uIn.value : '') }, t("비밀번호를 잊으셨나요?")) : null,
  );

  const prev = lsGet(PREV_KEY);
  const others = loadAccounts().filter((a) => a.app !== ACTIVE_APP);
  app.append(h('div', { class: 'auth' },
    h('div', { class: 'auth-lang' }, langButton()),
    appLogo(),
    form,
    h('div', { class: 'switch' },
      mode === 'login' ? t("계정이 없나요? ") : t("이미 계정이 있나요? "),
      h('button', { type: 'button', onclick: () => renderAuth(mode === 'login' ? 'signup' : 'login') }, mode === 'login' ? t("가입하기") : t("로그인")),
    ),
    // 계정 추가 중이면 원래 계정으로 돌아가기 / 저장된 다른 계정으로 전환
    prev && others.some((a) => a.app === prev)
      ? h('div', { class: 'switch' }, h('button', { type: 'button', onclick: () => { lsDel(PREV_KEY); switchAccount(prev); } }, t("취소하고 원래 계정으로 돌아가기")))
      : (others.length ? h('div', { class: 'switch' }, h('button', { type: 'button', onclick: () => switchAccount(others[0].app) }, tt("{0} 계정으로 전환", others[0].username))) : null),
  ));
  if (!opts.email) uIn.focus(); else pIn.focus();
}

function renderForgot(prefill = '') {
  const app = document.getElementById('app');
  const eIn = h('input', { class: 'field', type: 'email', placeholder: t("인증한 이메일"), value: prefill, autocapitalize: 'none' });
  const msg = h('div', { class: 'hint', style: 'min-height:18px' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, t("비밀번호 재설정 메일 받기"));
  app.replaceChildren(h('div', { class: 'auth' },
    appLogo(),
    h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        const email = eIn.value.trim().toLowerCase();
        if (!EMAIL_RE.test(email)) { msg.textContent = t("이메일 주소를 정확히 입력해 주세요."); return; }
        btn.disabled = true;
        try {
          try { await sendPasswordResetEmail(auth, email, { url: appUrl() }); }
          catch (e4) { if (String(e4?.code || '').includes('continue-uri')) await sendPasswordResetEmail(auth, email); else throw e4; }
        } catch (e2) { console.warn(e2); }
        // 가입 여부를 알려주지 않도록 항상 같은 안내 (보안)
        msg.textContent = t("인증된 이메일이라면 비밀번호 재설정 메일이 가요. 메일함(스팸함 포함)을 확인해 주세요.");
        btn.disabled = false;
      },
    },
    h('div', { class: 'hint', style: 'margin-bottom:6px' }, t("이메일 인증을 마친 계정만 비밀번호를 찾을 수 있어요.")),
    eIn, btn, msg),
    h('div', { class: 'switch' }, h('button', { type: 'button', onclick: () => renderAuth('login', { email: eIn.value }) }, t("로그인으로 돌아가기"))),
  ));
  eIn.focus();
}

function appUrl() { return location.origin + location.pathname; }

// 아이디로 로그인 이메일 찾기 (아이디를 바꿔도 로그인 정보는 그대로라서 따로 저장해 둠)
// 인증 전 계정은 아이디 문서에 로그인용 (가짜) 이메일이 있어요. 없으면 null
async function loginEmailFor(username) {
  try {
    const s2 = await getDoc(doc(db, 'usernames', username));
    if (s2.exists() && s2.data().email) return s2.data().email;
  } catch { /* 무시 */ }
  return null;
}

// 이메일 인증을 마친 계정의 아이디 로그인: 알림 서버에 아이디+비밀번호를 보내 이메일을 받아 옴
async function loginIdLookup(username, password) {
  if (!PUSH_SERVER) return { error: 'offline' };
  try {
    const res = await fetch(PUSH_SERVER + '/login-id', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, apiKey: firebaseConfig.apiKey }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.email) return { email: data.email };
    if (res.status === 404) return { error: 'none' };
    if (res.status === 401) return { error: 'wrong' };
    if (res.status === 429) return { error: 'too-many' };
    return { error: 'offline' };
  } catch { return { error: 'offline' }; }
}

// 인증을 마친 계정을 알림 서버에 '아이디 로그인'용으로 등록 (아이디·이메일이 바뀌면 다시 등록)
async function registerLoginId(user, force = false) {
  try {
    if (!PUSH_SERVER || !user.emailVerified || !user.email || user.email.endsWith('@' + ID_DOMAIN)) return;
    const key = `loginId_${user.uid}`;
    const sig = `${me.username}|${user.email}`;
    if (!force && lsGet(key) === sig) return;
    await user.getIdToken(true); // 최신 이메일이 담긴 토큰으로
    const res = await pushApi('/login-id/register', {});
    if (res.ok) lsSet(key, sig);
  } catch (e) { console.warn('아이디 로그인 등록', e); }
}

async function signUp(username, pw, name, email) {
  const taken = await getDoc(doc(db, 'usernames', username));
  if (taken.exists()) throw { code: 'auth/email-already-in-use' };
  signingUp = true;
  let cred;
  try {
    const loginId = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    cred = await createUserWithEmailAndPassword(auth, `${loginId}@${ID_DOMAIN}`, pw);
    await writeProfile(cred.user.uid, username, name, cred.user.email);
    lsSet(`pendingEmail_${cred.user.uid}`, email);
    lsSet(`autoSendVerify_${cred.user.uid}`, '1');
  } catch (e) {
    if (cred) { try { await cred.user.delete(); } catch { /* 무시 */ } }
    signingUp = false;
    throw e;
  }
  signingUp = false;
  await startApp(cred.user);
}

async function writeProfile(uid, username, name, email) {
  const b = writeBatch(db);
  b.set(doc(db, 'usernames', username), email ? { uid, email } : { uid });
  b.set(doc(db, 'users', uid), {
    username, usernameLower: username, displayName: (name || '').slice(0, 30), nameKeys: nameKeysOf((name || '').slice(0, 30)),
    bio: '', photo: '', isPrivate: false, createdAt: serverTimestamp(),
  });
  await b.commit();
}

// ---------------------------------------------------------------------
//  앱 시작
// ---------------------------------------------------------------------
onAuthStateChanged(auth, async (user) => {
  if (signingUp) return;
  teardown();
  if (!user) {
    // 가입 실패로 로그아웃된 경우 등, 이미 로그인 화면이면 오류 메시지를 지우지 않게 그대로 둠
    if (!document.querySelector('.auth')) renderAuth('login');
    return;
  }
  try { await startApp(user); } catch (e) { console.error(e); if (!me && obTemporary(e)) renderNoNet(); else toast(authErrorText(e)); }
});
// 인터넷 없이 앱을 열었을 때: 연결되면 저절로 다시 열려요
function renderNoNet() {
  hideLaunch();
  const again = () => location.reload();
  window.addEventListener('online', again, { once: true });
  document.getElementById('app').replaceChildren(h('div', { class: 'no-net' }, h('div', { class: 'no-net-ic', html: OB_CLOCK }),
    h('b', {}, t("인터넷에 연결되어 있지 않아요")), h('p', {}, t("연결되면 자동으로 열려요. 보내지 못한 메시지는 이 기기에 그대로 있어요.")),
    h('button', { class: 'btn primary', type: 'button', onclick: again }, t("다시 시도"))));
}

function teardown() {
  if (activeCall) hangup(activeCall);
  globalUnsubs.forEach((u) => u());
  globalUnsubs = [];
  if (viewCleanup) { viewCleanup(); viewCleanup = null; }
  convs = []; followReqs = []; followers = []; myFollows = new Map(); myFollowsReady = false; mutualCache.clear(); peopleLoading = null; outbox.clear(); me = null; userCache.clear();
  liveStop(); mpStop();
  storiesFeed = []; myStories = [];
}

async function startApp(user) {
  teardown();
  let snap = await getDoc(doc(db, 'users', user.uid));
  if (!snap.exists()) {
    // 가입 중 끊겼던 계정 복구
    const username = (user.email || '').split('@')[0];
    try { await writeProfile(user.uid, username, '', user.email); snap = await getDoc(doc(db, 'users', user.uid)); }
    catch (e) { console.error(e); await signOut(auth); toast(t("계정 정보를 불러오지 못했어요.")); return; }
  }
  me = { uid: user.uid, ...snap.data() };
  userCache.set(me.uid, Promise.resolve(me));

  // 이 기기에 같은 계정이 이미 저장돼 있으면 그쪽으로 (중복 방지)
  const dup = loadAccounts().find((a) => a.uid === user.uid && a.app !== ACTIVE_APP);
  if (dup) { await signOut(auth); lsDel(PREV_KEY); toast(t("이미 추가된 계정이에요")); switchAccount(dup.app, { force: true }); return; }
  saveAccount({ app: ACTIVE_APP, uid: me.uid, username: me.username, usedAt: Date.now() });
  lsDel(PREV_KEY);

  // 이메일 인증을 아직 안 했으면 인증 화면 먼저
  if (!user.emailVerified) { renderVerifyGate(user); return; }
  // 인증을 마친 계정: 공개된 아이디 정보에 남아 있던 로그인용 가짜 이메일 정리
  cleanupUsernameEmail(user);
  startActivityBeat();
  // 예전에 가입한 계정: 이름으로도 검색되게 이름 조각을 채워 둠 (한 번만)
  {
    const want = nameKeysOf(me.displayName || '');
    if (JSON.stringify(want) !== JSON.stringify(me.nameKeys || [])) {
      updateDoc(doc(db, 'users', me.uid), { nameKeys: want }).then(() => { me.nameKeys = want; }).catch(() => {});
    }
  }
  registerEmailOwner(user);
  registerLoginId(user);

  renderShell();
  obStart();

  let lastMsgKey = null; const lastMsgAt = new Map();
  globalUnsubs.push(startForegroundBeat());
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'conversations'), where('members', 'array-contains', me.uid)),
    (s) => {
      convs = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      convs.sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt));
      // 앱을 켜 둔 동안 새로 온 메시지 → 앱 안 상단 알림
      convs.forEach((c) => {
        const lm = c.lastMessage;
        const key = lm ? `${lm.senderId}|${ms(lm.at)}|${String(lm.text || '').slice(0, 30)}` : '';
        if (lastMsgKey !== null && key && lastMsgKey.get(c.id) !== key && lm.senderId !== me.uid && ms(lm.at) > (lastMsgAt.get(c.id) || 0)) bannerForConv(c);
      });
      lastMsgKey = new Map(convs.map((c) => [c.id, c.lastMessage ? `${c.lastMessage.senderId}|${ms(c.lastMessage.at)}|${String(c.lastMessage.text || '').slice(0, 30)}` : '']));
      convs.forEach((c) => lastMsgAt.set(c.id, Math.max(lastMsgAt.get(c.id) || 0, ms(c.lastMessage?.at))));
      updateBadges();
      convWatchers.forEach((f) => f());
    },
    (e) => console.error('대화 목록', e),
  ));
  // 나를 팔로우하는 사람 / 나에게 온 팔로우 요청
  let knownFollowIds = null; followersReady = false;
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'follows'), where('followee', '==', me.uid)),
    (s) => {
      const all = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      // 앱을 켜 둔 동안 새로 생긴 팔로우/요청은 팝업으로 알려줌
      if (knownFollowIds) {
        all.filter((f) => !knownFollowIds.has(f.id)).forEach(notifyFollow);
      }
      knownFollowIds = new Set(all.map((f) => f.id)); followersReady = true;
      followReqs = all.filter((f) => f.status === 'pending').sort((a, b) => followTime(b) - followTime(a));
      followers = all.filter((f) => f.status === 'accepted').sort((a, b) => followTime(b) - followTime(a));
      updateBadges(); liveSync();
      convWatchers.forEach((f) => f());
    },
    (e) => console.error('팔로워', e),
  ));
  // 내가 팔로우하는 사람 (맞팔로우 버튼 상태용)
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'follows'), where('follower', '==', me.uid)),
    (s) => {
      myFollows = new Map(s.docs.map((d) => [d.data().followee, d.data().status])); myFollowsReady = true;
      watchFollowPosts(); // 팔로잉의 새 엽서 알림
      liveSync();
      convWatchers.forEach((f) => f());
    },
    (e) => console.error('팔로잉', e),
  ));
  // 내가 차단한 사람
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'blocks'), where('blocker', '==', me.uid)),
    (s) => { myBlocks = new Set(s.docs.map((d) => d.data().blocked)); liveSync(); convWatchers.forEach((f) => f()); },
    (e) => console.error('차단', e),
  ));
  // 나에게 온, 아직 답하지 않은 질문
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'qna', me.uid, 'questions'), where('answered', '==', false), limit(50)),
    (s) => { pendingQuestions = s.docs.length; updateBadges(); convWatchers.forEach((f) => f()); },
    (e) => console.error('질문', e),
  ));
  // 내 엽서·스토리에 대한 반응 (최근 30개)
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'notifs', me.uid, 'items'), orderBy('at', 'desc'), limit(30)),
    (s) => {
      const firstLoad = !postNotifsLoaded; postNotifsLoaded = true;
      postNotifs = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) })).filter((n) => !myBlocks.has(n.from) && n.type !== 'msg_react');
      // 앱을 쓰는 중에 새로 온 반응은 위에 잠깐 띄워요
      if (!firstLoad) s.docChanges().filter((c) => c.type === 'added').forEach((c) => { const n = { id: c.doc.id, ...c.doc.data({ serverTimestamps: 'estimate' }) }; if (!myBlocks.has(n.from) && n.type !== 'msg_react') notifyPost(n); });
      updateBadges(); convWatchers.forEach((f) => f());
    },
    (e) => console.error('반응 알림', e),
  ));
  // 나에게 걸려오는 전화
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'calls'), where('callee', '==', me.uid), where('status', '==', 'ringing')),
    (s) => {
      s.docs.forEach((d) => {
        const data = d.data({ serverTimestamps: 'estimate' });
        if (seenCalls.has(d.id)) return;
        seenCalls.add(d.id);
        if (Date.now() - ms(data.createdAt) > 60_000) return; // 오래된(끊긴) 전화는 무시
        showIncoming(d.id, data);
      });
    },
    (e) => console.error('전화', e),
  ));
  globalUnsubs.push(() => window.removeEventListener('hashchange', route));
  window.addEventListener('hashchange', route);
  if (!isHome(location.hash)) {
    const target = location.hash;
    markAutoEntry();
    if (!IOS_TOUCH) { // 아이폰은 끼워 넣은 기록을 건너뛰니 넣지 않고, 뒤로 갈 때 앱이 메시지함을 바로 그려요
      history.replaceState(null, '', HOME);
      history.pushState({ fromHome: true }, '', target);
    }
  }
  route();
  refreshPushSubscription();
  startStories();
  if (autoEntry && IOS_TOUCH) setTimeout(() => { if (me && autoEntry) prerenderTab('inbox'); }, 700); // 뒤로 밀 때 뒤에 비칠 메시지함
}

function renderShell() {
  hideLaunch();
  const app = document.getElementById('app');
  app.replaceChildren(
    h('div', { id: 'side' }), // 가로 넓은 화면: 왼쪽 1/3 메시지 목록
    h('div', { id: 'view' }),
    h('nav', { class: 'tabs', id: 'tabs' },
      h('a', { class: 'tab', href: '#/map', 'data-tab': 'map', 'aria-label': t("지도") }, h('span', { class: 'ic' })),
      h('a', { class: 'tab', href: '#/', 'data-tab': 'inbox', 'aria-label': t("메시지") }, h('span', { class: 'ic' }), h('span', { class: 'badge count', id: 'badge-inbox' })),
      h('a', { class: 'tab', href: '#/search', 'data-tab': 'search', 'aria-label': t("검색") }, h('span', { class: 'ic' })),
      h('a', { class: 'tab', href: '#/records', 'data-tab': 'records', 'aria-label': t("기록") }, h('span', { class: 'ic' })),
      h('a', { class: 'tab', href: '#/u/me', 'data-tab': 'me', 'aria-label': t("프로필 (두 번 탭하면 계정 전환)"), onclick: onProfileTabTap }, h('span', { class: 'ic' })),
    ),
  );
  enableTabSwipe();
  enableTabPill();
}

// 프로필 탭 두 번 탭 → 가장 최근에 쓰던 다른 계정으로 전환 (인스타그램처럼)
let lastProfileTap = 0;
function onProfileTabTap(e) {
  if (e && !e.isTrusted) return; // 옆으로 밀어서 넘어온 건 탭으로 치지 않음
  const now = Date.now();
  if (now - lastProfileTap < 350) {
    lastProfileTap = 0;
    const other = loadAccounts().filter((a) => a.app !== ACTIVE_APP).sort((a, b) => (b.usedAt || 0) - (a.usedAt || 0))[0];
    if (other) {
      if (inFocus()) { switchAccount(other.app); return; } // (막혔다는 안내만 나옴)
      refreshMyFocus().then(() => {
        if (inFocus()) { toast(FOCUS_SWITCH_MSG()); return; }
        toast(tt("@{0}(으)로 전환 중...", other.username)); setTimeout(() => switchAccount(other.app), 150);
      });
    }
    return;
  }
  lastProfileTap = now;
}

let currentTab = null;
function setTabs(active) {
  if (sideRendering || offTarget) return; // 왼쪽 메시지 목록·미리 그리기 중에는 탭 상태를 건드리지 않음
  if (isSplit() && !active && /^#\/(c\/|requests|new|memo$)/.test(location.hash)) active = 'inbox';
  if (isSplit() && !active && /^#\/(app\/|apps$)/.test(location.hash)) active = 'inbox';
  if (isSplit() && !active && /^#\/(write$|music\/|t\/|tag\/)/.test(location.hash)) active = 'search';
  currentTab = active || null;
  document.getElementById('view')?.classList.toggle('tab-view', !!active);
  const tabs = document.getElementById('tabs');
  if (!tabs) return;
  tabs.classList.toggle('hidden', !active);
  const icons = { map: ['map', 'mapFill'], inbox: ['chat', 'chatFill'], search: ['search', 'searchBold'], activity: ['heart', 'heartFill'], records: ['records', 'recordsFill'] };
  tabs.querySelectorAll('.tab').forEach((t) => {
    const name = t.dataset.tab;
    const on = name === active;
    t.classList.toggle('active', on);
    const slot = t.querySelector('.ic');
    if (name === 'me') {
      const a = avatar(me, 28); a.classList.add('tab-avatar');
      slot.replaceChildren(a);
    } else {
      slot.innerHTML = ICON[icons[name][on ? 1 : 0]];
    }
  });
  muTabs(); placeTabPill(active);
  if (mp.cur) requestAnimationFrame(() => mpPaint());
}

// =====================================================================
//  리퀴드 글래스 탭 바: 고른 탭 뒤의 유리 알약이 탭 사이를 미끄러져 다니고,
//  탭 바를 누른 채 옆으로 밀면 알약이 손가락을 따라오다가 놓은 곳의 탭으로 (iOS 26 인스타그램처럼)
// =====================================================================
// =====================================================================
//  위치 허용은 앱 전체에서 한 번만: 머핀 지도(iframe)도 이걸 같이 써요
//  화면마다 따로 물으면 아이폰은 허용 창을 그때마다 다시 띄워요
//  - 받은 위치는 잠깐 기억해 두고 나눠 써요 · 동시에 여러 곳에서 물어도 창은 하나
//  - '허용 안 함'을 고른 사람에게는 저절로 다시 묻지 않아요 (auto). 직접 누른 버튼에서만 다시 물어요
// =====================================================================
const GEO_KEY = 'geo_ok';
const geo = navigator.geolocation ? (() => {
  const G = navigator.geolocation;
  let last = null, lastAt = 0, okNow = false, noNow = false, first = null, oldAt = 0; // first: 허용 창이 떠 있는 동안의 첫 요청
  const good = (p) => {
    if (Date.now() - oldAt > 15000) { oldAt = Date.now(); lsSet('geo_last', JSON.stringify({ lat: +p.coords.latitude.toFixed(5), lng: +p.coords.longitude.toFixed(5) })); } // 이 폰에만 적어 둬요
    last = p; lastAt = Date.now(); okNow = true; noNow = false; if (lsGet(GEO_KEY) !== '1') lsSet(GEO_KEY, '1'); };
  const bad = (e) => { if (e?.code === 1) { okNow = false; noNow = true; last = null; if (lsGet(GEO_KEY) !== '0') lsSet(GEO_KEY, '0'); } };
  const state = async () => {
    if (okNow) return 'granted';
    try { const s = (await navigator.permissions.query({ name: 'geolocation' })).state; if (s) return s; } catch { /* 못 물어보는 기기 */ }
    return noNow ? 'denied' : 'prompt';
  };
  // auto: 저절로는 '처음 한 번'만 물어요. 아이폰 웹앱은 켤 때마다 허용을 잊는데, 그때마다 창을 띄우지 않고
  // 지난번 위치를 보여 주다가 직접 버튼을 눌렀을 때만 물어요. 허용을 기억하는 기기(안드로이드 등)는 묻지 않고 바로 켜져요
  const mayAsk = async (o) => { if (!o?.auto || okNow) return true; const s = await state(); return s === 'granted' || (s === 'prompt' && !noNow && lsGet(GEO_KEY) == null); };
  const old = () => { try { const q = JSON.parse(lsGet('geo_last') || 'null'); return q && isFinite(q.lat) && isFinite(q.lng) ? q : null; } catch { return null; } };
  const no = (fail) => fail?.(noNow || lsGet(GEO_KEY) === '0' ? { code: 1, message: 'denied' } : { code: 4, message: 'quiet' });
  async function getCurrentPosition(ok, fail, o = {}) {
    if (last && Date.now() - lastAt <= (o.maximumAge || 0)) { ok(last); return; }
    if (!await mayAsk(o)) { no(fail); return; }
    if (!okNow && first) { // 이미 묻는 중이면 그 대답을 같이 기다리기
      const w = await first; if (w?.code === 1) { no(fail); return; }
      if (last && Date.now() - lastAt <= Math.max(o.maximumAge || 0, 15000)) { ok(last); return; }
    }
    let done; const mine = okNow ? null : (first = new Promise((r) => { done = r; }));
    const fin = (v) => { done?.(v); if (mine && first === mine) first = null; };
    G.getCurrentPosition((p) => { good(p); fin(p); ok(p); }, (e) => { bad(e); fin(e); fail?.(e); }, { enableHighAccuracy: !!o.enableHighAccuracy, timeout: o.timeout, maximumAge: o.maximumAge || 0 });
  }
  const watchPosition = (ok, fail, o = {}) => G.watchPosition((p) => { good(p); ok(p); }, (e) => { bad(e); fail?.(e); }, o);
  return { getCurrentPosition, watchPosition, clearWatch: (id) => G.clearWatch(id), state, old };
})() : null;
window.inboxGeo = geo;

let tabPillDragging = false;
function placeTabPill(active, animate = true) {
  const tabs = document.getElementById('tabs');
  const pill = tabs?.querySelector('.tab-pill');
  if (!pill || tabPillDragging) return;
  const t = active && tabs.querySelector(`.tab[data-tab="${active}"]`);
  if (!t || tabs.classList.contains('hidden')) { pill.style.opacity = '0'; return; }
  const run = () => {
    pill.style.transition = animate && pill.dataset.placed ? '' : 'none';
    pill.style.width = `${t.offsetWidth}px`;
    pill.style.transform = `translate3d(${t.offsetLeft}px,0,0)`;
    pill.style.opacity = '1';
    pill.dataset.placed = '1';
  };
  if (!t.offsetWidth) requestAnimationFrame(run); else run();
}
function enableTabPill() {
  const tabs = document.getElementById('tabs');
  if (!tabs || tabs.querySelector('.tab-pill')) return;
  const pill = h('div', { class: 'tab-pill', 'aria-hidden': 'true' });
  tabs.prepend(pill);
  window.addEventListener('resize', () => placeTabPill(currentTab, false));
  const list = () => [...tabs.querySelectorAll('.tab')];
  let sx = 0, pid = null, dragging = false, suppressClick = false, startLeft = 0;
  const nearest = (x) => {
    const r = tabs.getBoundingClientRect();
    let best = null, bd = Infinity;
    list().forEach((t) => { const c = r.left + t.offsetLeft + t.offsetWidth / 2; const d = Math.abs(c - x); if (d < bd) { bd = d; best = t; } });
    return best;
  };
  tabs.addEventListener('pointerdown', (e) => {
    if (!(document.documentElement.classList.contains('liquid-glass') || tabs.classList.contains('mroom')) || e.button > 0) return;
    pid = e.pointerId; sx = e.clientX; dragging = false;
    const cur = currentTab && tabs.querySelector(`.tab[data-tab="${currentTab}"]`);
    startLeft = cur ? cur.offsetLeft : 0;
  });
  tabs.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pid) return;
    const dx = e.clientX - sx;
    if (!dragging) {
      if (Math.abs(dx) < 8) return;
      dragging = true; tabPillDragging = true;
      try { tabs.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
      pill.classList.add('dragging');
      pill.style.transition = 'width .2s, opacity .2s';
      pill.style.opacity = '1';
    }
    // 알약 가운데가 손가락을 따라감 (탭 바 안에서만)
    const r = tabs.getBoundingClientRect();
    const w = pill.offsetWidth || list()[0].offsetWidth;
    const pad = 5;
    const x = Math.min(r.width - w - pad, Math.max(pad, e.clientX - r.left - w / 2));
    pill.style.transform = `translate3d(${x}px,0,0) scale(1.14, 1.12)`; // 누르는 동안 살짝 커진 유리
    const near = nearest(e.clientX);
    list().forEach((t) => t.classList.toggle('pill-over', t === near));
  });
  const end = (e) => {
    if (e.pointerId !== pid) return;
    pid = null;
    if (!dragging) return;
    dragging = false; tabPillDragging = false;
    suppressClick = true; setTimeout(() => { suppressClick = false; }, 50);
    pill.classList.remove('dragging');
    list().forEach((t) => t.classList.remove('pill-over'));
    const near = nearest(e.clientX);
    const name = near?.dataset.tab;
    if (name && name !== currentTab) {
      const from = TAB_ORDER.indexOf(currentTab), to = TAB_ORDER.indexOf(name);
      tabEnterDir = to > from ? 1 : -1;
      lastTabSwipeAt = Date.now();
      if (navigator.vibrate) navigator.vibrate(8);
      placeTabPillTo(near);
      near.click();
    } else {
      placeTabPill(currentTab);
    }
  };
  const placeTabPillTo = (t) => { pill.style.transition = ''; pill.style.width = `${t.offsetWidth}px`; pill.style.transform = `translate3d(${t.offsetLeft}px,0,0)`; };
  tabs.addEventListener('pointerup', end);
  tabs.addEventListener('pointercancel', end);
  // 밀어서 고른 경우엔 손을 뗄 때 생기는 '탭'을 무시
  tabs.addEventListener('click', (e) => { if (suppressClick && e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
}

function updateBadges() {
  const unread = convs.filter((c) => !isRequestForMe(c) && !isDeletedForMe(c) && isUnread(c)).length;
  const reqs = convs.filter(isRequestForMe).length;
  const b1 = document.getElementById('badge-inbox');
  const b2 = document.getElementById('badge-activity');
  const n1 = unread + reqs;
  if (b1) { b1.textContent = n1 > 99 ? '99+' : String(n1); b1.dataset.n = n1; }
  const n2 = followReqs.length + unseenFollowers().length + (pendingQuestions || 0) + unseenPostNotifs().length;
  if (b2) b2.dataset.n = n2;
  if ('setAppBadge' in navigator) {
    const total = n1 + n2;
    (total ? navigator.setAppBadge(total) : navigator.clearAppBadge()).catch(() => {});
  }
}

// ---------------------------------------------------------------------
//  화면 이동
// ---------------------------------------------------------------------
const ROUTES = [
  [/^$|^#?\/?$/, () => (isSplit() ? viewSplitEmpty() : viewInbox())],
  [/^#\/requests$/, () => viewRequests()],
  [/^#\/new$/, () => viewNew()],
  [/^#\/c\/([\w-]+)$/, (m) => viewChat(m[1])],
  [/^#\/c\/([\w-]+)\/info$/, (m) => viewChatInfo(m[1])],
  [/^#\/memo$/, () => viewMemo()],
  [/^#\/apps$/, () => viewApps()],
  [/^#\/write$/, () => viewThreadWrite()],
  [/^#\/music\/new$/, () => viewMusicNew()],
  [/^#\/town$/, () => viewTown()],
  [/^#\/town\/write$/, () => viewThreadWrite(true)],
  [/^#\/t\/([\w-]+)$/, (m) => viewThread(m[1])],
  [/^#\/pin\/(cf|all)\/([\w-]+)$/, (m) => viewPin(m[1] === 'cf', m[2])],
  [/^#\/tag\/([^/]+)$/, (m) => viewTag(decodeURIComponent(m[1]))],
  [/^#\/map$/, () => viewMap()],
  [/^#\/search$/, () => viewSearch()],
  [/^#\/app\/(weather|calc|dutch|salary)$/, (m) => viewMiniApp(m[1])],
  [/^#\/app\/solve(?:\/(new|wallet|admin|q)(?:\/([\w-]+))?)?$/, (m) => viewQA(m[1], m[2])],
  [/^#\/activity$/, () => viewActivity()],
  [/^#\/records$/, () => viewRecords()],
  [/^#\/u\/([\w-]+)$/, (m) => viewProfile(m[1])],
  [/^#\/u\/([\w-]+)\/qna$/, (m) => viewProfile(m[1], 'qna')],
  [/^#\/u\/([\w-]+)\/(followers|following)$/, (m) => viewFollowList(m[1], m[2])],
  [/^#\/u\/([\w-]+)\/mutual$/, (m) => viewMutual(m[1])],
  [/^#\/people$/, () => viewPeople()],
  [/^#\/edit$/, () => viewEdit()],
  [/^#\/settings$/, () => viewSettings()],
  [/^#\/my-history$/, () => viewMyHistory()],
  [/^#\/saved$/, () => viewSaved()],
  [/^#\/settings\/(\w+)$/, (m) => viewSettingsPage(m[1])],
  [/^#\/delete-account$/, () => viewDeleteAccount()],
  [/^#\/close-friends$/, () => viewCloseFriends()],
  [/^#\/story-hide$/, () => viewStoryHide()],
  [/^#\/blocked$/, () => viewBlockedList()],
];

// =====================================================================
//  집중모드: 켜 둔 시간 동안 '나는' 메시지(DM)만 쓸 수 있어요. 시간이 끝나기 전엔 끌 수 없어요.
// =====================================================================
function focusLeft(u = me) { return Math.max(0, ms(u?.focusUntil) - Date.now()); }
function inFocus(u = me) { return focusLeft(u) > 0; }
function fmtLeft(msLeft) {
  const t = Math.ceil(msLeft / 1000), hh = Math.floor(t / 3600), mm = Math.floor((t % 3600) / 60), ss = t % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}
// 집중모드에서도 쓸 수 있는 화면: 메시지함, 채팅, 채팅방 설정, 새 메시지, 요청함
const FOCUS_OK = [/^#\/memo$/, /^#\/search$/, /^#\/records$/, /^$|^#?\/?$/, /^#\/requests$/, /^#\/new$/, /^#\/c\/[\w-]+$/, /^#\/c\/[\w-]+\/info$/];
function focusTabFor(hash) {
  if (/^#\/map$/.test(hash)) return 'map';
  if (/^#\/search/.test(hash)) return 'search';
  if (/^#\/records/.test(hash)) return 'records';
  if (/^#\/u\/(me|[\w-]+)$/.test(hash) && (hash === '#/u/me' || hash === `#/u/${me.uid}`)) return 'me';
  return null;
}
function viewFocusLock(hash) {
  const tab = focusTabFor(hash);
  setTabs(tab);
  const left = h('div', { class: 'focus-left' }, fmtLeft(focusLeft()));
  mount(h('div', { class: 'screen' },
    header(tab ? { title: tab === 'me' ? me.username : tab === 'search' ? t("검색") : tab === 'map' ? t("지도") : t("알림"), big: true } : { back: '#/', title: t("집중모드") }),
    h('div', { class: 'scroll focus-lock' },
      h('div', { class: 'focus-ic', html: FOCUS_ICON }),
      h('div', { class: 'focus-title' }, t("집중모드 사용중")),
      left,
      h('div', { class: 'focus-desc' }, t("지금은 메시지와 검색만 쓸 수 있어요."), h('br'), t("시간이 다 지나면 자동으로 꺼져요.")),
      h('button', { class: 'btn primary', onclick: () => go('#/') }, t("메시지로 가기")))));
  const timer = setInterval(() => {
    const l = focusLeft();
    left.textContent = fmtLeft(l);
    if (l <= 0) { clearInterval(timer); toast(t("집중모드가 끝났어요")); route(); }
  }, 1000);
  return () => clearInterval(timer);
}
const FOCUS_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/></svg>';

// ----- 집중 기록 (오늘 하루 합계) -----
//  focusLog/{내 uid} = { sessions: [{ s: 시작(ms), e: 끝(ms) }] } — 나만 읽고 쓸 수 있어요.
//  어제·오늘 것만 남기고 그 전 기록은 지워요 (오늘 합계만 보여 주니까).
function dayStart(t = Date.now()) { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); }
async function loadFocusSessions() {
  try {
    const s2 = await getDoc(doc(db, 'focusLog', me.uid));
    return (s2.exists() ? s2.data().sessions || [] : []).filter((x) => typeof x?.s === 'number' && typeof x?.e === 'number');
  } catch { return []; }
}
async function logFocusSession(start, end) {
  const keepFrom = dayStart() - 86400000;
  const list = (await loadFocusSessions()).filter((x) => x.e > keepFrom);
  list.push({ s: start, e: end });
  await setDoc(doc(db, 'focusLog', me.uid), { sessions: list.slice(-40) });
}
// 오늘(자정부터 지금까지) 집중한 시간 합계 — 진행 중인 건 지금까지 흐른 만큼만
function focusMsBetween(sessions, from, to) {
  return sessions.reduce((sum, x) => sum + Math.max(0, Math.min(x.e, to) - Math.max(x.s, from)), 0);
}
function todayFocusMs(sessions, now = Date.now()) { return focusMsBetween(sessions, dayStart(now), now); }
// 어제(어제 자정 ~ 오늘 자정) 집중한 시간
function yesterdayFocusMs(sessions, now = Date.now()) { const t = dayStart(now); return focusMsBetween(sessions, t - 86400000, t); }
function fmtDur(msv, withSec = false) {
  const t = Math.floor(msv / 1000), hh = Math.floor(t / 3600), mm = Math.floor((t % 3600) / 60), ss = t % 60;
  if (withSec) return hh ? tt("{0}시간 {1}분 {2}초", hh, mm, ss) : mm ? tt("{0}분 {1}초", mm, ss) : tt("{0}초", ss);
  return hh ? (mm ? tt("{0}시간 {1}분", hh, mm) : tt("{0}시간", hh)) : tt("{0}분", mm);
}

// =====================================================================
//  가벼운 모드: 아이폰 절전모드에서도 끊기지 않게
//  - 절전모드인지 물어볼 방법이 없어서, 화면이 1초에 몇 번 그려지는지 잠깐 재 봐요 (절전모드면 늘 30번)
//  - 절전모드면 html 에 lite 를 붙여요 → style.css 와 지도(map.html)가 흐림·반짝임처럼 무거운 꾸밈을 줄여요
//  - 바빠서 잠깐 느려진 것과 헷갈리지 않게, 가장 빨랐던 축의 장면들까지 느릴 때만 절전모드로 봐요
// =====================================================================
{
  const de = document.documentElement; let busy = false;
  const set = (on) => { if (de.classList.contains('lite') !== on) de.classList.toggle('lite', on); if ((lsGet('lite') === '1') !== on) on ? lsSet('lite', '1') : lsDel('lite'); };
  if (lsGet('lite') === '1') de.classList.add('lite'); // 지난번에 절전모드였으면 켜자마자 가볍게 시작
  const check = () => {
    if (busy || document.hidden) return;
    busy = true; const a = []; let last = 0;
    const step = (n) => {
      if (document.hidden) { busy = false; return; }
      if (last) a.push(n - last); last = n;
      if (a.length < 24) { requestAnimationFrame(step); return; }
      busy = false; a.sort((x, y) => x - y); const q = a[5]; // 24장 중 빠른 쪽에서 6번째
      if (q > 27 && q < 60) set(true); else if (q < 22) set(false);
    };
    requestAnimationFrame(step);
  };
  setTimeout(check, 2200); setInterval(check, 45000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(check, 900); });
}

// =====================================================================
//  지도 탭 (map.html): 아래 탭 바 맨 왼쪽
//  - 지도는 한 번 불러오면 계속 켜 둬요 (탭을 오갈 때마다 다시 불러오지 않게)
//  - 메시지 탭에서 오른쪽으로 밀면 다른 탭처럼 지도가 왼쪽에서 손가락을 따라 들어와요
//  - 지도에서 나갈 때는 아래 탭 버튼으로만 (지도를 움직이는 손가락과 겹치지 않게 밀기로는 안 나가요)
// =====================================================================
const MAP_SKY = '#a3f6f9';
let mapPin = null; // 지도를 열면서 바로 보여 줄 핀 (기록에서 눌렀을 때)
const mapShownMsg = () => ({ type: 'muffin:shown', town: myTown() ? townName(myTown().code) : t("동네"), ...(mapPin ? { pin: mapPin } : {}) });
let mapLayer = null, mapFrame = null, mapShown = false, mapSwipeIn = false, mapTintSaved = null;
function mapEls() {
  if (mapLayer && mapLayer.isConnected) return mapLayer;
  mapFrame = null; mapShown = false;
  mapLayer = h('div', { id: 'muffin', class: 'map-layer', 'aria-hidden': 'true' }, h('div', { class: 'mf-wait' }, h('i')));
  document.getElementById('app').append(mapLayer);
  return mapLayer;
}
function loadMap() {
  mapEls();
  if (mapFrame) return;
  mapFrame = document.createElement('iframe');
  mapFrame.src = 'map.html'; mapFrame.title = t("지도"); mapFrame.allow = 'geolocation; accelerometer; gyroscope; magnetometer';
  mapLayer.append(mapFrame);
}
// 지도를 화면(#view) 자리에 맞춰 놓기. 아래 탭 바는 가리지 않아요.
function fitMapLayer() {
  if (!mapLayer) return;
  const app = document.getElementById('app'), view = document.getElementById('view'), tabs = document.getElementById('tabs');
  if (!app || !view) return;
  const ar = app.getBoundingClientRect(), vr = view.getBoundingClientRect();
  let bottom = vr.bottom;
  // 떠 있는 탭 바(리퀴드 글래스)가 지도 아래를 덮지 않게. 넓은 화면에선 탭 바가 왼쪽 칸에 있어서 자르지 않음
  if (!isSplit() && tabs && !tabs.classList.contains('hidden')) bottom = Math.min(bottom, tabs.getBoundingClientRect().top);
  Object.assign(mapLayer.style, { left: `${vr.left - ar.left}px`, top: `${vr.top - ar.top}px`, width: `${vr.width}px`, height: `${Math.max(0, bottom - vr.top)}px` });
}
function setMapX(x, dur) {
  if (!mapLayer) return;
  mapLayer.style.transition = dur ? `transform ${dur}ms cubic-bezier(.32,.72,0,1)` : 'none';
  mapLayer.style.transform = `translate3d(${x}px,0,0)`;
}
// 지도가 보이는 동안: 아이폰 맨 위(시계·배터리 줄) 색을 지도 하늘색으로
function mapTint(on) {
  const de = document.documentElement, metas = [...document.querySelectorAll('meta[name="theme-color"]')];
  if (on && !mapTintSaved) {
    mapTintSaved = { metas: metas.map((m) => [m, m.content]), html: de.style.backgroundColor, body: document.body.style.backgroundColor };
    metas.forEach((m) => { m.content = MAP_SKY; });
    de.style.backgroundColor = MAP_SKY; document.body.style.backgroundColor = MAP_SKY;
  } else if (!on && mapTintSaved) {
    mapTintSaved.metas.forEach(([m, c]) => { m.content = c; });
    de.style.backgroundColor = mapTintSaved.html; document.body.style.backgroundColor = mapTintSaved.body;
    mapTintSaved = null;
    window.__syncTopTint?.();
  }
}
const mapReduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
function showMapLayer(animate) {
  loadMap(); fitMapLayer();
  if (mapShown && mapLayer.classList.contains('on')) { setMapX(0, 0); return; } // 이미 떠 있음 (같은 화면을 다시 그리는 경우)
  const w = mapLayer.offsetWidth || innerWidth;
  mapShown = true;
  mapLayer.classList.add('on'); mapLayer.setAttribute('aria-hidden', 'false');
  mapTint(true);
  if (animate && !mapReduce()) {
    // 탭 버튼으로 들어올 때: 다른 탭처럼 옆(왼쪽)에서 미끄러져 들어옴
    setMapX(-w, 0);
    requestAnimationFrame(() => requestAnimationFrame(() => setMapX(0, 420)));
  } else setMapX(0, 0);
  setTimeout(() => { mapFrame?.contentWindow?.postMessage(mapShownMsg(), location.origin); thWatchSaved(); sendPinSaves(); sendLive(); if (live?.on) liveRun(); else if (!live) liveSync(); }, animate ? 300 : 30);
}
function hideMapLayer(animate) {
  if (!mapLayer || !mapShown) return;
  mapShown = false;
  mapLayer.setAttribute('aria-hidden', 'true');
  mapFrame?.contentWindow?.postMessage({ type: 'muffin:hidden' }, location.origin);
  const w = mapLayer.offsetWidth || innerWidth;
  const done = () => { if (!mapShown) { mapLayer.classList.remove('on'); mapLayer.style.transform = ''; mapTint(false); } };
  // 다른 탭으로 갈 때: 지도가 왼쪽으로 미끄러져 나감
  if (animate && !mapReduce()) { setMapX(-w, 420); setTimeout(done, 440); } else done();
}
function viewMap() {
  if (offTarget) { mount(h('div', { class: 'screen map-screen' })); return null; }
  setTabs('map');
  const fromSwipe = mapSwipeIn; mapSwipeIn = false;
  mount(h('div', { class: 'screen map-screen' }));
  showMapLayer(!fromSwipe);
  // 다른 화면으로 갔을 때만 닫음 (지도 화면을 다시 그리는 경우엔 그대로)
  // (로그아웃 등으로 앱이 닫힐 때도 닫음)
  return () => setTimeout(() => { if (location.hash !== '#/map' || !me) hideMapLayer(!!me); }, 0);
}
addEventListener('resize', () => { if (mapShown) fitMapLayer(); });
addEventListener('message', (e) => {
  if (e.origin !== location.origin || !mapFrame || e.source !== mapFrame.contentWindow) return;
  const d = e.data || {};
  if (d.type === 'muffin:ready') {
    mapLayer?.classList.add('ready');
    // 지도가 다 준비되기 전에 탭을 열었으면, 준비된 지금 '보이는 중'이라고 다시 알려 줌 (처음 내 위치 맞추기용)
    if (mapShown) mapFrame?.contentWindow?.postMessage(mapShownMsg(), location.origin);
    sendPinSaves();
    sendLive();
  }
  else if (d.type === 'muffin:pinok') mapPin = null; // 지도가 받았어요
  else if (d.type === 'muffin:pinned' && typeof d.id === 'string' && /^[\w-]{1,120}$/.test(d.id)) notifyPin(d.id, !!d.cf);
  else if (d.type === 'muffin:town') { if (!inFocus()) go('#/town'); else toast(t("집중모드 중에는 볼 수 없어요")); }
  else if (d.type === 'muffin:live') openLiveSheet();
  else if (d.type === 'muffin:close') go('#/');
  else if (d.type === 'muffin:photo' && typeof d.src === 'string' && d.src.startsWith('data:image/jpeg;base64,')) showLightbox(d.src, Number(d.at) || 0);
  else if (d.type === 'muffin:report' && typeof d.uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(d.uid)) openReportSheet({ kind: 'user', target: d.uid, label: t("머핀 핀"), excerpt: `[머핀 핀 ${String(d.id || '').slice(0, 60)}] ${String(d.text || '').slice(0, 200)}` });
  else if (d.type === 'muffin:save' && typeof d.id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(d.id)) setSaved(pinKey(d.id, !!d.cf), !!d.on, sendPinSaves);
  else if (d.type === 'muffin:profile' && typeof d.uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(d.uid)) go(`#/u/${d.uid}`);
});
// 컴퓨터: Alt+M 으로 지도 탭 ↔ 메시지 탭
addEventListener('keydown', (e) => {
  if (!me || !e.altKey || (e.key !== 'm' && e.key !== 'M')) return;
  e.preventDefault();
  go(location.hash === '#/map' ? '#/' : '#/map');
});

// =====================================================================
//  나에게 메모 (카카오톡 '나와의 채팅'처럼): 나에게만 보내는 채팅방 모양의 메모
//  memos/{내 uid}/items/{id} = { text, createdAt } — 나만 읽고 쓰고 지울 수 있어요.
// =====================================================================
function memoAvatar(size) {
  return h('div', { class: 'memo-av', style: `width:${size}px;height:${size}px`, html: ICON.memoFill });
}
// 메시지함 '메시지' 바로 위: 나에게 메모 (대화방처럼 한 줄)
function memoRow(last) {
  const l2 = last
    ? `${last.text.split('\n')[0]} · ${timeAgo(last.createdAt)}`
    : t("나에게 메모를 보내 보세요");
  const row = h('a', { class: 'row conv-row memo-conv' + (isSplit() && location.hash === '#/memo' ? ' current' : ''), href: '#/memo' },
    memoAvatar(56),
    h('div', { class: 'main' }, h('div', { class: 'l1' }, t("나에게 메모")), h('div', { class: 'l2' }, l2)));
  row.addEventListener('click', (e) => { if (!e.defaultPrevented && !isSplit()) zoomFrom = { r: row.getBoundingClientRect(), at: Date.now(), href: '#/memo' }; });
  return row;
}
function viewMemo() {
  setTabs(null);
  const col = collection(db, 'memos', me.uid, 'items');
  const msgBox = h('div', { class: 'messages memo-msgs' });
  const ta = h('textarea', { rows: '1', placeholder: t("나에게 메모 보내기..."), maxlength: String(MAX_TEXT), 'aria-label': t("메모 입력") });
  const sendBtn = h('button', { class: 'send-btn', type: 'button', disabled: true }, t("보내기"));
  const composer = h('div', { class: 'composer' }, h('div', { class: 'composer-inner' }, ta, sendBtn));
  const scr = h('div', { class: 'screen memo-screen' },
    header({ back: '#/', titleEl: h('div', { class: 'header-user' }, memoAvatar(36), h('div', { class: 'names' }, h('div', { class: 'n1' }, t("나에게 메모")), h('div', { class: 'n2' }, t("나만 볼 수 있어요")))) }),
    msgBox, composer);
  mount(scr);
  enableSwipeBack(scr, () => go('#/', { replace: true, back: true }), '#/');

  let items = [];
  const fmtT = (t) => new Date(t).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
  const fmtD = (t) => new Date(t).toLocaleDateString(LOCALE, { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
  const dayKey = (t) => new Date(t).toDateString();
  const minKey = (t) => Math.floor(t / 60000);
  const toBottom = () => { msgBox.scrollTop = msgBox.scrollHeight; };

  function copyMemo(text) {
    const done = () => toast(t("복사했어요"));
    if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, () => toast(t("복사하지 못했어요")));
    else { const ta = h('textarea', { style: 'position:fixed;opacity:0' }); ta.value = text; document.body.append(ta); ta.select(); try { document.execCommand('copy'); done(); } catch { toast(t("복사하지 못했어요")); } ta.remove(); }
  }
  function memoSheet(m) {
    if (document.querySelector('.memo-sheet-back')) return;
    const back = h('div', { class: 'sheet-back fixed memo-sheet-back' });
    const close = () => back.remove();
    // 꾹 누르던 손가락을 뗄 때의 '탭'으로 바로 닫히지 않게: 메뉴가 뜬 뒤 새로 누른 것만 인정
    let armed = false;
    back.addEventListener('pointerdown', () => { armed = true; }, true);
    back.addEventListener('click', (e) => { if (!armed) { e.stopPropagation(); e.preventDefault(); return; } if (e.target === back) close(); }, true);
    const btn = (label, cls, fn) => h('button', { class: `memo-act ${cls}`, type: 'button', onclick: () => { close(); fn(); } }, label);
    back.append(h('div', { class: 'sheet memo-sheet' },
      h('div', { class: 'memo-prev' }, m.text.length > 80 ? `${m.text.slice(0, 80)}…` : m.text),
      btn(t("복사"), '', () => copyMemo(m.text)),
      btn(t("삭제"), 'danger', async () => {
        try { await deleteDoc(doc(db, 'memos', me.uid, 'items', m.id)); } catch (e) { console.error(e); toast(t("삭제하지 못했어요")); }
      }),
      btn(t("취소"), '', () => {})));
    document.body.append(back);
  }
  // 말풍선 꾹 누르기(또는 마우스 오른쪽 버튼) → 복사 / 삭제
  function bindPress(el, fn) {
    let t = null, sx = 0, sy = 0;
    const cancel = () => { clearTimeout(t); t = null; el.classList.remove('pressing'); };
    el.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      sx = e.clientX; sy = e.clientY; el.classList.add('pressing');
      t = setTimeout(() => { t = null; el.classList.remove('pressing'); if (navigator.vibrate) navigator.vibrate(10); fn(); }, 450);
    });
    el.addEventListener('pointermove', (e) => { if (t && Math.hypot(e.clientX - sx, e.clientY - sy) > 8) cancel(); });
    el.addEventListener('pointerup', cancel);
    el.addEventListener('pointercancel', cancel);
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); cancel(); fn(); });
  }

  function paint(stick) {
    const near = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight < 120;
    msgBox.replaceChildren();
    if (!items.length) {
      msgBox.append(h('div', { class: 'chat-intro memo-intro' },
        h('div', { class: 'memo-intro-ic', html: ICON.memo }),
        h('div', { class: 'n1' }, t("나에게 메모")),
        h('div', { class: 'n2' }, t("여기에 보낸 글은 나만 볼 수 있어요."), h('br'), t("채팅하듯이 적어 두세요."))));
      return;
    }
    items.forEach((m, i) => {
      const t = ms(m.createdAt) || Date.now();
      const prev = items[i - 1], next = items[i + 1];
      const pt = prev ? (ms(prev.createdAt) || Date.now()) : 0;
      const nt = next ? (ms(next.createdAt) || Date.now()) : 0;
      if (!prev || dayKey(pt) !== dayKey(t)) msgBox.append(h('div', { class: 'time-sep' }, fmtD(t)));
      const bubble = h('div', { class: 'bubble' }, m.text);
      bindPress(bubble, () => memoSheet(m));
      // 같은 분에 연달아 보낸 글은 마지막에만 시간 표시
      const showTime = !next || dayKey(nt) !== dayKey(t) || minKey(nt) !== minKey(t);
      msgBox.append(h('div', { class: 'msg me memo-row' + (prev && dayKey(pt) === dayKey(t) ? '' : ' gap-top') },
        showTime ? h('span', { class: 'memo-t' }, fmtT(t)) : null,
        h('div', { class: 'col' }, bubble)));
    });
    if (stick || near) toBottom();
  }

  const unsub = onSnapshot(query(col, orderBy('createdAt'), limitToLast(300)),
    (s) => {
      const first = !items.length;
      items = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) })).filter((m) => typeof m.text === 'string');
      paint(first);
    },
    (e) => { console.error('메모', e); toast(t("메모를 불러오지 못했어요")); });
  paint(true);

  // 입력창
  const fit = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`; };
  const upd = () => { sendBtn.disabled = !ta.value.trim(); fit(); };
  ta.addEventListener('input', upd);
  async function sendMemo() {
    const text = ta.value.trim();
    if (!text) return;
    ta.value = ''; upd();
    try {
      await setDoc(doc(col), { text: text.slice(0, MAX_TEXT), createdAt: serverTimestamp() });
      toBottom();
    } catch (e) {
      console.error(e);
      toast(t("메모를 보내지 못했어요"));
      if (!ta.value) { ta.value = text; upd(); }
    }
  }
  sendBtn.addEventListener('pointerdown', (e) => e.preventDefault()); // 키보드가 내려가지 않게
  sendBtn.addEventListener('click', sendMemo);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer: fine)').matches) { e.preventDefault(); sendMemo(); }
  });
  ta.addEventListener('focus', () => setTimeout(toBottom, 250));

  return () => { try { unsub(); } catch { /* 무시 */ } };
}

function viewRecords() {
  setTabs('records');
  const body = h('div', { class: 'scroll records' });
  mount(h('div', { class: 'screen' }, header({ title: t("기록"), big: true }), body));
  enablePullToRefresh(body);
  let sessions = [];
  const totalEl = h('div', { class: 'rec-total' }, '…');
  const subEl = h('div', { class: 'rec-sub' });
  const liveEl = h('div', { class: 'rec-live', style: 'display:none' });
  const yEl = h('div', { class: 'rec-yesterday' });
  const listEl = h('div', { class: 'rec-list' });
  const actionSlot = h('div', {});
  body.replaceChildren(
    h('div', { class: 'rec-card' },
      h('div', { class: 'rec-ic', html: FOCUS_ICON }),
      h('div', { class: 'rec-label' }, t("오늘 집중한 시간")),
      totalEl, subEl, liveEl, yEl),
    h('div', { class: 'section-title' }, t("오늘의 집중")),
    listEl,
    actionSlot,
    h('div', { class: 'list-end' }, t("자정이 지나면 0부터 새로 기록해요")));
  const fmtT = (t) => new Date(t).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
  function paint() {
    const now = Date.now(), from = dayStart(now);
    const today = sessions.filter((x) => x.e > from && x.s < now).sort((a, b) => a.s - b.s);
    const total = todayFocusMs(sessions, now);
    const active = inFocus();
    totalEl.textContent = active ? fmtDur(total, true) : (total ? fmtDur(total) : t("0분"));
    subEl.textContent = today.length ? tt("오늘 {0}번 집중했어요", today.length) : t("아직 오늘 집중한 기록이 없어요");
    liveEl.style.display = active ? '' : 'none';
    // 어제 기록 + 비교
    const y = yesterdayFocusMs(sessions, now);
    const diff = Math.floor(total / 60000) - Math.floor(y / 60000);
    yEl.replaceChildren(...[
      h('span', { class: 'ry-label' }, t("어제 집중한 시간")),
      h('b', {}, y ? fmtDur(y) : t("0분")),
      y || total ? h('span', { class: 'ry-diff' + (diff > 0 ? ' up' : diff < 0 ? ' down' : '') },
        diff > 0 ? tt("어제보다 {0} 더", fmtDur(diff * 60000)) : diff < 0 ? tt("어제보다 {0} 덜", fmtDur(-diff * 60000)) : t("어제와 같아요")) : null].filter(Boolean)); // 빈 값이 'null' 글자로 나오지 않게
    if (active) liveEl.textContent = tt("지금 집중하는 중 · 남은 시간 {0}", fmtLeft(focusLeft()));
    listEl.replaceChildren(...(today.length ? today.map((x) => {
      const running = x.e > now;
      const part = Math.max(0, Math.min(x.e, now) - Math.max(x.s, from));
      return h('div', { class: 'row rec-row' + (running ? ' running' : '') },
        h('div', { class: 'rec-dot' }),
        h('div', { class: 'main' },
          h('div', { class: 'l1' }, `${fmtT(Math.max(x.s, from))} ~ ${running ? t("진행 중") : fmtT(x.e)}`),
          h('div', { class: 'l2' }, x.s < from ? t("어제부터 이어진 집중 (오늘 부분만 계산)") : running ? tt("{0}에 끝나요", fmtT(x.e)) : t("완료"))),
        h('div', { class: 'rec-dur' }, fmtDur(part)));
    }) : [h('div', { class: 'empty', style: 'padding:24px' }, t("집중모드를 켜면 여기에 기록돼요."))]));
    actionSlot.replaceChildren(active ? '' : h('div', { style: 'padding:16px' }, h('button', { class: 'btn primary block', onclick: openFocusSheet }, t("집중모드 켜기"))));
  }
  loadFocusSessions().then((l) => { sessions = l; paint(); });
  // 집중모드를 켜고 돌아왔을 때 등: 1초마다 숫자 갱신
  let lastActive = inFocus();
  const timer = setInterval(() => {
    const a = inFocus();
    if (a !== lastActive) { lastActive = a; loadFocusSessions().then((l) => { sessions = l; paint(); }); return; }
    if (a || Date.now() - dayStart() < 1500) paint();
  }, 1000);
  return () => clearInterval(timer);
}

// 집중모드 켜기: 시간 고르기
function openFocusSheet() {
  let mins = 30;
  const presets = [15, 30, 60, 120, 180];
  const label = (m) => (m < 60 ? tt("{0}분", m) : m % 60 ? tt("{0}시간 {1}분", Math.floor(m / 60), m % 60) : tt("{0}시간", m / 60));
  const hSel = h('select', { class: 'field focus-sel' }, ...Array.from({ length: 24 }, (_, i) => h('option', { value: String(i) }, tt("{0}시간", i))));
  const mSel = h('select', { class: 'field focus-sel' }, ...Array.from({ length: 12 }, (_, i) => h('option', { value: String(i * 5) }, tt("{0}분", i * 5))));
  const sum = h('div', { class: 'focus-sum' });
  const chips = h('div', { class: 'focus-chips' });
  const sync = (fromSel) => {
    if (fromSel) mins = Number(hSel.value) * 60 + Number(mSel.value);
    else { hSel.value = String(Math.floor(mins / 60)); mSel.value = String(mins % 60); }
    chips.querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.m) === mins));
    sum.textContent = mins ? tt("{0} 동안 · {1}에 끝나요", label(mins), new Date(Date.now() + mins * 60000).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' })) : t("시간을 골라 주세요");
    startBtn.disabled = !mins;
  };
  presets.forEach((m) => chips.append(h('button', { class: 'focus-chip', 'data-m': String(m), onclick: () => { mins = m; sync(false); } }, label(m))));
  hSel.addEventListener('change', () => sync(true));
  mSel.addEventListener('change', () => sync(true));
  const startBtn = h('button', { class: 'btn primary block', onclick: async () => {
    if (!mins) return;
    if (!confirm(tt("{0} 동안 집중모드를 켤까요?\n켜면 시간이 끝나기 전에는 끌 수 없어요.", label(mins)))) return;
    startBtn.disabled = true;
    const until = new Date(Date.now() + mins * 60000);
    try {
      await updateDoc(doc(db, 'users', me.uid), { focusUntil: until });
      me.focusUntil = until;
      await logFocusSession(Date.now(), until.getTime()).catch((e) => console.warn('집중 기록', e));
      userCache.set(me.uid, Promise.resolve(me));
      closeSheet();
      toast(t("집중모드를 켰어요"));
      route();
    } catch (e) { toast(authErrorText(e)); startBtn.disabled = false; }
  } }, t("집중모드 켜기"));
  const sheet = h('div', { class: 'sheet-back', onclick: (e) => { if (e.target === sheet) closeSheet(); } },
    h('div', { class: 'sheet focus-sheet' },
      h('div', { class: 'focus-ic sm', html: FOCUS_ICON }),
      h('div', { class: 'sheet-title' }, t("집중모드")),
      h('div', { class: 'focus-desc' }, t("켜 두는 동안 담벼락·Q&A·스토리·알림 등은 쓸 수 없고 메시지와 검색만 쓸 수 있어요. 상대방 채팅 화면에는 \"집중모드 사용중\"이 보여요.")),
      chips,
      h('div', { class: 'focus-custom' }, h('span', {}, t("직접 설정")), hSel, mSel),
      sum,
      h('div', { class: 'focus-warn' }, t("⚠️ 켜면 시간이 끝나기 전에는 끌 수 없어요")),
      startBtn));
  const closeSheet = () => sheet.remove();
  document.body.append(sheet);
  sync(false);
}

let pushOld = null;
let activePush = null; // 진행 중인 화면 넘김 { el, kf, opts, anim, ghost }
// iOS처럼: 앞으로 가면 새 화면이 오른쪽에서 덮고 이전 화면은 살짝 왼쪽으로 · 뒤로 가면 반대로
function endPush() { if (activePush) { const a = activePush; activePush = null; a.finish(); } }
function pushTransition(view, po, el) {
  endPush();
  const { el: old, dir, scrolls, vr } = po;
  view.replaceChildren(el);
  if (dir === 'tab') {
    // 탭바로 옆 탭에 갈 때: 밀어서 넘길 때처럼 화면이 옆으로 스르륵 (오른쪽 탭이면 오른쪽에서 들어와요)
    const sg = po.tabSign || 1, D = 420, E = 'cubic-bezier(.32,.72,0,1)';
    const g = h('div', { class: 'push-ghost', style: 'z-index:1' });
    g.append(old); view.append(g);
    scrolls.forEach(([e, tp]) => { e.scrollTop = tp; });
    el.animate([{ transform: `translate3d(${sg * 100}%,0,0)` }, { transform: 'translate3d(0,0,0)' }], { duration: D, easing: E });
    const ga = g.animate([{ transform: 'translate3d(0,0,0)' }, { transform: `translate3d(${-sg * 100}%,0,0)` }], { duration: D, easing: E, fill: 'forwards' });
    let fin = false;
    const rec = { el, kf: [{ transform: `translate3d(${sg * 100}%,0,0)` }, { transform: 'translate3d(0,0,0)' }], opts: { duration: D, easing: E }, anim: null, ghost: g, bgFix: false };
    rec.anim = el.getAnimations()[0];
    rec.finish = () => { if (fin) return; fin = true; g.remove(); if (activePush === rec) activePush = null; };
    activePush = rec;
    ga.onfinish = rec.finish; ga.oncancel = rec.finish;
    setTimeout(rec.finish, D + 250);
    return;
  }
  const D = 460, E = 'cubic-bezier(.32,.72,0,1)';
  const bgFix = getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)';
  if (bgFix) el.style.background = 'var(--bg)';
  let ghost, kf, gkf;
  if (dir === 1) {
    // 이전 화면은 #view 안 맨 뒤에 깔고, 새 화면이 그림자와 함께 위로 덮어요
    ghost = h('div', { class: 'push-ghost', style: 'z-index:-1' });
    ghost.append(old); view.append(ghost);
    el.classList.add('push-shadow');
    kf = [{ transform: 'translate3d(100%,0,0)' }, { transform: 'translate3d(0,0,0)' }];
    gkf = [{ transform: 'translate3d(0,0,0)', opacity: 1 }, { transform: 'translate3d(-28%,0,0)', opacity: 0.55 }];
  } else {
    // 나가는 화면은 맨 위(고정 레이어)에서 오른쪽으로 빠져요 — 아래 화면의 머리줄·목록이 겹쳐 보이지 않게
    const fo = frameBox();
    ghost = h('div', { class: 'push-ghost push-shadow', style: `position:fixed;z-index:60;left:${vr.left - fo.left}px;top:${vr.top - fo.top}px;width:${vr.width}px;height:${vr.height}px;right:auto;bottom:auto` });
    ghost.append(old); document.body.append(ghost);
    kf = [{ transform: 'translate3d(-28%,0,0)', opacity: 0.55 }, { transform: 'translate3d(0,0,0)', opacity: 1 }];
    gkf = [{ transform: 'translate3d(0,0,0)' }, { transform: 'translate3d(100%,0,0)' }];
  }
  scrolls.forEach(([e, t]) => { e.scrollTop = t; });
  const opts = { duration: D, easing: E };
  const anim = el.animate(kf, opts);
  const ga = ghost.animate(gkf, { ...opts, fill: 'forwards' });
  let finished = false;
  const rec = { el, kf, opts, anim, ghost, bgFix };
  rec.finish = () => {
    if (finished) return; finished = true;
    ghost.remove(); rec.el.classList.remove('push-shadow'); if (rec.bgFix) rec.el.style.background = '';
    if (activePush === rec) activePush = null;
  };
  activePush = rec;
  ga.onfinish = rec.finish; ga.oncancel = rec.finish;
  setTimeout(rec.finish, D + 250);
}
// 넘기는 도중에 화면이 한 번 더 그려지면(데이터 도착 등) 움직임을 그대로 이어받아요
function continuePush(view, el) {
  const a = activePush;
  if (!a || !view.contains(a.el)) return false;
  const t = a.anim.currentTime || 0;
  a.el.classList.remove('push-shadow'); if (a.bgFix) a.el.style.background = '';
  if (a.ghost.parentNode === view) view.replaceChildren(el, a.ghost); else view.replaceChildren(el);
  a.bgFix = getComputedStyle(el).backgroundColor === 'rgba(0, 0, 0, 0)';
  if (a.bgFix) el.style.background = 'var(--bg)';
  if (a.kf[0].transform.includes('100%')) el.classList.add('push-shadow');
  a.el = el;
  a.anim = el.animate(a.kf, a.opts); a.anim.currentTime = t;
  return true;
}

// ── 탭 화면 유지: 아래 탭바로 오갈 때 새로 그리지 않고, 보던 화면·스크롤 그대로 (새로고침은 당겨서만) ──
const KEEP_TABS = new Set(['inbox', 'search', 'records', 'me']);
const tabLive = new Map(); // 탭 이름 → { el, cleanup, scrolls }
let swipeNav = false; // 손가락으로 밀어서 넘어온 이동인지 (이미 넘어왔으니 모션을 또 틀지 않음)
// 밀려 나간 채로(화면 밖 위치) 보관되면 다시 왔을 때 까맣게 보여요 → 위치를 꼭 되돌려 둠
const resetSlide = (el) => { el.style.transition = ''; el.style.transform = ''; el.style.opacity = ''; };
function dropLiveTabs() { for (const v of tabLive.values()) { try { v.cleanup?.(); } catch { /* 무시 */ } } tabLive.clear(); }
function route() {
  if (!me) return;
  syncSide();
  const view = document.getElementById('view');
  const nextTab = isSplit() ? null : tabOfHash(location.hash || '#/');
  const curEl = view?.firstElementChild;
  if (shownTab && nextTab !== shownTab && KEEP_TABS.has(shownTab) && curEl && !curEl.classList.contains('tab-snap') && viewCleanup && !inFocus()) {
    tabLive.set(shownTab, { el: curEl, cleanup: viewCleanup, scrolls: [...curEl.querySelectorAll('.scroll')].map((e) => [e, e.scrollTop]) });
    viewCleanup = null;
  }
  if (viewCleanup) { try { viewCleanup(); } catch { /* 무시 */ } viewCleanup = null; }
  if (!view) return;
  // 메시지함에서 누른 대화로 들어가는 중이면, 메시지함 화면을 잠깐 남겨 둠 (빨려 들어가는 효과용)
  zoomOld = zoomFrom && Date.now() - zoomFrom.at < 1500 && location.hash === zoomFrom.href ? view.firstElementChild : null;
  if (zoomOld) zoomVR = view.getBoundingClientRect();
  // 앞/뒤로 넘어갈 때 이전 화면을 잠깐 남겨 두고 같이 움직여요
  if (activePush) endPush();
  const oldEl = view.firstElementChild;
  const swiped = swipeNav; swipeNav = false;
  if (oldEl && !oldEl.classList.contains('tab-snap') && !oldEl.classList.contains('swiping-back')) keepPageSnap(shownHash, oldEl);
  shownHash = location.hash || '#/';
  pushOld = !swiped && !zoomOld && navDir && oldEl && !oldEl.classList.contains('tab-snap') && !oldEl.classList.contains('swiping-back') && !isSplit() && !REDUCED()
    ? { el: oldEl, dir: navDir, at: Date.now(), vr: view.getBoundingClientRect(), scrolls: [...oldEl.querySelectorAll('.scroll')].map((e) => [e, e.scrollTop]),
      tabSign: Math.sign(TAB_ORDER.indexOf(nextTab) - TAB_ORDER.indexOf(shownTab)) || 1 } : null;
  navDir = null;
  if (shownTab && view.firstElementChild && !view.firstElementChild.classList.contains('tab-snap')) snapTab(shownTab, view.firstElementChild);
  shownTab = null;
  view.replaceChildren();
  if (swiped && oldEl) resetSlide(oldEl);
  const hash = location.hash || '#/';
  if (isHome(hash)) { navStack.length = 0; if (!IOS_TOUCH) autoEntry = false; }
  // 집중모드 중에는 메시지 관련 화면만
  if (inFocus() && !FOCUS_OK.some((re) => re.test(hash))) { viewCleanup = viewFocusLock(hash); return; }
  const live = nextTab && tabLive.get(nextTab);
  if (live) {
    tabLive.delete(nextTab);
    resetSlide(live.el);
    setTabs(nextTab); // 탭바 보이기·선택 표시 (원래 화면 함수가 하던 일)
    mount(live.el);
    live.scrolls.forEach(([e, tp]) => { e.scrollTop = tp; });
    viewCleanup = live.cleanup;
    shownTab = nextTab;
    prerenderTabs();
    return;
  }
  for (const [re, fn] of ROUTES) {
    const m = hash.match(re);
    if (m) {
      viewCleanup = fn(m) || null;
      shownTab = isSplit() ? null : tabOfHash(hash);
      if (shownTab) prerenderTabs();
      return;
    }
  }
  go('#/');
}

// 메시지함에서 대화를 누르면 그 칸으로 쏙 빨려 들어가듯 열림 (누른 칸의 위치를 기억)
let zoomFrom = null, zoomOld = null, zoomVR = null;
function zoomIntoChat(view, old, el) {
  const z = zoomFrom; zoomFrom = null; zoomOld = null;
  const vr = zoomVR || view.getBoundingClientRect();
  // 원래 화면(메시지함)은 잠깐 뒤에 남겨 두고 같이 움직임
  const scrolls = [...old.querySelectorAll('.scroll')].map((e) => [e, e.scrollTop]);
  // 메시지함은 #view 안 맨 뒤에 깔아요 (위에 두면 열리는 디엠 위로 비쳐 보임)
  const ghost = h('div', { class: 'zoom-ghost', style: `width:${vr.width}px;height:${vr.height}px` });
  view.replaceChildren(el, ghost);
  ghost.append(old);
  scrolls.forEach(([e, t]) => { e.scrollTop = t; });
  const r = z.r;
  // 누른 칸 자리에서 화면이 커지며 열려요. 위치·크기·투명도만 바꿔서, 메시지를 그리느라 바쁠 때도 폰의 그래픽 칩이 알아서 부드럽게 이어 줘요
  // (예전의 '잘라내며 펼치기'와 흐림 효과는 아이폰에서 메시지를 그리는 동안 멈춰서, 모션이 통째로 건너뛰어졌어요)
  const D = 480, ease = 'cubic-bezier(.3,.8,.2,1)';
  const ox = r.left + r.width / 2 - vr.left, oy = r.top + r.height / 2 - vr.top;
  el.classList.add('zooming-in');
  el.style.transformOrigin = ghost.style.transformOrigin = `${ox}px ${oy}px`;
  const a1 = el.animate([{ transform: 'translate3d(0,0,0) scale(.55)' }, { transform: 'translate3d(0,0,0) scale(1)' }], { duration: D, easing: ease });
  el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200, easing: 'ease-out' });
  ghost.animate([{ transform: 'translate3d(0,0,0) scale(1)' }, { transform: 'translate3d(0,0,0) scale(1.08)' }], { duration: D, easing: ease, fill: 'forwards' });
  ghost.animate([{ opacity: 1 }, { opacity: 0.25 }], { duration: D * 0.7, easing: 'ease-out', fill: 'forwards' });
  let fin = false;
  const done = () => { if (fin) return; fin = true; ghost.remove(); el.classList.remove('zooming-in'); el.style.transformOrigin = ''; };
  a1.onfinish = done; a1.oncancel = done;
  setTimeout(done, D + 600);
}
function mount(el) {
  if (offTarget) { offTarget.replaceChildren(el); return; }
  if (autoEntry) setTimeout(() => guardAutoEntry(el), 0); // 화면이 자기 밀기를 다 붙인 뒤에
  if (swipeCover) {
    // 밀어서 넘어온 경우: 미리 보여 주던 그림을 진짜 화면 위에 잠깐 덮어 뒀다가 살짝 사라지게 (깜빡임 없음)
    const cover = swipeCover; swipeCover = null; tabEnterDir = 0; zoomFrom = null; zoomOld = null;
    const view = document.getElementById('view');
    view.replaceChildren(el, cover);
    cover.style.transition = ''; cover.style.transform = 'none'; cover.style.zIndex = '20';
    setTimeout(() => { cover.style.transition = 'opacity .18s ease'; cover.style.opacity = '0'; setTimeout(() => cover.remove(), 220); }, 260);
    return;
  }
  if (sideRendering) { document.getElementById('side').replaceChildren(el); return; }
  const view = document.getElementById('view');
  const old = zoomOld;
  if (zoomFrom && Date.now() - zoomFrom.at < 1500 && location.hash === zoomFrom.href && old
      && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) { zoomIntoChat(view, old, el); return; }
  zoomFrom = null; zoomOld = null;
  const po = pushOld; pushOld = null;
  if (po && !tabEnterDir && Date.now() - po.at < 1500) { pushTransition(view, po, el); return; }
  if (!tabEnterDir && continuePush(view, el)) return;
  view.replaceChildren(el);
  // 옆 탭으로 넘어온 경우: 새 화면이 옆에서 미끄러져 들어옴
  if (tabEnterDir) {
    const dir = tabEnterDir; tabEnterDir = 0;
    el.style.transition = 'none';
    el.style.transform = `translate3d(${dir * 100}%,0,0)`;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      el.style.transition = 'transform .42s var(--ios)';
      el.style.transform = '';
      setTimeout(() => { el.style.transition = ''; }, 460);
    }));
  }
}

// ---------------------------------------------------------------------
//  탭 화면을 좌우로 밀면 옆 탭으로 (최신 인스타그램처럼, 화면 가장자리는 제외)
// ---------------------------------------------------------------------
const TAB_ORDER = ['map', 'inbox', 'search', 'records', 'me'];
let tabEnterDir = 0;
let lastTabSwipeAt = 0;
let tabSwipeActive = false;

// ---- 옆 탭을 미리 그려 두기 (인스타처럼 밀 때 옆 화면이 바로 따라 들어옴) ----
const TAB_HASH = { map: '#/map', inbox: '#/', search: '#/search', records: '#/records', me: '#/u/me' };
const tabSnaps = new Map(); // 탭 이름 → { node, at, pre }
let offTarget = null;       // 화면 밖에 그리는 중이면 그릴 곳
let shownTab = null;        // 지금 #view에 떠 있는 탭
let swipeCover = null;      // 밀어서 넘어온 직후 진짜 화면 위에 잠깐 덮어 둘 그림
function tabOfHash(hash) {
  hash = hash || '#/';
  if (/^#?\/?$/.test(hash)) return 'inbox';
  const k = Object.keys(TAB_HASH).find((n) => TAB_HASH[n] === hash);
  if (k) return k;
  return me && hash === `#/u/${me.uid}` ? 'me' : null;
}
function snapTab(name, el, pre = false) {
  if (!name || !el) return;
  const c = el.cloneNode(true);
  c.style.transform = ''; c.style.transition = ''; c.style.opacity = '';
  c.classList.remove('zooming-in');
  tabSnaps.set(name, { node: c, at: Date.now(), pre });
}
function snapClone(name) {
  const live = tabLive.get(name); // 보관 중인 진짜 화면이 있으면 그걸 그대로 본떠요 (가장 최신)
  const s = live ? { node: live.el } : tabSnaps.get(name);
  const c = s ? s.node.cloneNode(true) : h('div', { class: 'screen' }); // 아직 못 그린 탭이면 빈 화면
  resetSlide(c);
  c.classList.add('tab-snap');
  c.setAttribute('aria-hidden', 'true');
  c.inert = true;
  return c;
}
function prerenderTab(name) {
  if (!me || isSplit() || name === shownTab || name === 'map') return;
  const hash = TAB_HASH[name];
  const r = ROUTES.find(([re]) => re.test(hash));
  if (!r) return;
  const box = document.createElement('div'); // 문서에 붙이지 않음 (키보드·포커스 안 뺏음)
  let cleanup = null;
  offTarget = box;
  try { cleanup = r[1](hash.match(r[0])) || null; } catch (e) { console.warn('미리 그리기 실패', name, e); } finally { offTarget = null; }
  // 사진·목록이 채워질 시간을 조금 준 뒤 찍어 두고 정리
  setTimeout(() => {
    const cur = tabSnaps.get(name);
    if (box.firstElementChild && (!cur || cur.pre || Date.now() - cur.at > 1600)) snapTab(name, box.firstElementChild, true);
    try { cleanup?.(); } catch { /* 무시 */ }
    box.replaceChildren();
  }, 1500);
}
let prerenderTimer = null;
function prerenderTabs() {
  clearTimeout(prerenderTimer);
  if (inFocus()) return;
  // 지금 탭의 양옆을 먼저, 그다음 나머지. 오래된(2분) 그림은 새로 그림
  prerenderTimer = setTimeout(() => {
    const i = TAB_ORDER.indexOf(shownTab);
    if (i < 0) return;
    const order = [i - 1, i + 1, i - 2, i + 2, i - 3, i + 3, i - 4, i + 4].filter((k) => k >= 0 && k < TAB_ORDER.length).map((k) => TAB_ORDER[k]);
    const need = order.filter((n) => { const s = tabSnaps.get(n); return !s || Date.now() - s.at > 120_000; });
    need.forEach((n, k) => setTimeout(() => { if (shownTab && !tabSwipeActive) prerenderTab(n); }, k * 450));
  }, 700);
}

// 옆으로 넘기는 줄(카테고리·하이라이트 등) 위에서 시작한 손짓인지: 그 줄이 움직여야 하니 탭은 안 넘겨요
function inSideScroll(el) {
  for (let n = el; n && n.id !== 'view' && n !== document.body; n = n.parentElement) {
    if (!n.classList.contains('scroll') && n.scrollWidth > n.clientWidth + 4 && /auto|scroll/.test(getComputedStyle(n).overflowX)) return true;
  }
  return false;
}
function enableTabSwipe() {
  const view = document.getElementById('view');
  const EDGE = 24;
  let sx = 0, sy = 0, st = 0, mode = null, dx = 0, el = null, idx = -1;
  let snap = null, snapDir = 0, w = 0;
  let mapDrag = false; // 옆 탭이 지도면: 그림 대신 진짜 지도를 같이 끌고 옴
  const reset = () => { mode = null; tabSwipeActive = false; };
  const dropMapDrag = () => { if (!mapDrag) return; mapDrag = false; if (!mapShown && mapLayer) { mapLayer.classList.remove('on'); mapLayer.style.transform = ''; } };
  const dropSnap = () => { snap?.remove(); snap = null; snapDir = 0; dropMapDrag(); };
  view.addEventListener('touchstart', (e) => {
    if (isSplit()) { mode = 'off'; return; }
    reset();
    if (!currentTab || e.touches.length !== 1) { mode = 'off'; return; }
    const t = e.touches[0];
    const vb = view.getBoundingClientRect(); w = vb.width;
    const target = e.target;
    const EG = IOS_TOUCH ? 0 : EDGE; // 가장자리는 제외 (아이폰은 폰의 넘기기를 막았으니 끝에서 밀어도 옆 탭으로)
    if (t.clientX - vb.left < EG || t.clientX - vb.left > w - EG
      || target.closest?.('input, textarea, select, [contenteditable], .story-tray, .no-tab-swipe, .no-swipe-back') || inSideScroll(target)) { mode = 'off'; return; }
    sx = t.clientX; sy = t.clientY; st = performance.now(); dx = 0;
    idx = TAB_ORDER.indexOf(currentTab);
    el = view.firstElementChild;
    if (el?.classList.contains('tab-snap')) { mode = 'off'; el = null; }
  }, { passive: true });
  view.addEventListener('touchmove', (e) => {
    if (mode === 'off' || !el) return;
    const t = e.touches[0];
    const mx = t.clientX - sx, my = t.clientY - sy;
    if (mode === null) {
      if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
      mode = Math.abs(mx) > Math.abs(my) * 1.3 ? 'h' : 'off';
      if (mode !== 'h') return;
      tabSwipeActive = true;
      el.style.transition = 'none';
      sx = t.clientX; // 판단에 쓴 거리만큼 튀지 않게
    }
    if (e.cancelable) e.preventDefault();
    dx = t.clientX - sx;
    const dir = dx < 0 ? 1 : -1;
    const nIdx = idx + dir;
    const hasNext = nIdx >= 0 && nIdx < TAB_ORDER.length;
    // 미는 방향의 옆 탭 그림을 붙여서 같이 움직임
    if (hasNext && snapDir !== dir) {
      dropSnap();
      if (TAB_ORDER[nIdx] === 'map' && !inFocus()) {
        loadMap(); fitMapLayer(); mapLayer.classList.add('on'); mapDrag = true;
      } else {
        snap = snapClone(TAB_ORDER[nIdx]);
        snap.style.transition = 'none';
        view.append(snap);
        // 보던 스크롤 위치까지 똑같이 (손을 떼는 순간 화면이 튀지 않게)
        const lv = tabLive.get(TAB_ORDER[nIdx]);
        if (lv) snap.querySelectorAll('.scroll').forEach((e, i) => { if (lv.scrolls[i]) e.scrollTop = lv.scrolls[i][1]; });
      }
      snapDir = dir;
    } else if (!hasNext && (snap || mapDrag)) dropSnap();
    const shown = hasNext ? dx : dx * 0.25; // 더 갈 탭이 없으면 고무줄처럼
    el.style.transform = `translate3d(${shown}px,0,0)`;
    if (snap) snap.style.transform = `translate3d(${dir * w + shown}px,0,0)`;
    if (mapDrag) setMapX(dir * w + shown, 0);
  }, { passive: false });
  const end = () => {
    if (mode !== 'h' || !el) { reset(); return; }
    const v = Math.abs(dx) / Math.max(1, performance.now() - st);
    const dir = dx < 0 ? 1 : -1; // 1: 오른쪽 탭으로
    const nextIdx = idx + dir;
    const go2 = nextIdx >= 0 && nextIdx < TAB_ORDER.length && (Math.abs(dx) > w * 0.22 || (v > 0.45 && Math.abs(dx) > 30));
    const cur = el, sn = snap, md = mapDrag;
    snap = null; snapDir = 0; mapDrag = false;
    reset();
    if (!go2) {
      const ease = 'transform .36s var(--ios)';
      cur.style.transition = ease; cur.style.transform = '';
      if (sn) { sn.style.transition = ease; sn.style.transform = `translate3d(${dir * w}px,0,0)`; }
      if (md) setMapX(dir * w, 360);
      setTimeout(() => {
        cur.style.transition = ''; sn?.remove();
        if (md && !mapShown && mapLayer) { mapLayer.classList.remove('on'); mapLayer.style.transform = ''; }
      }, 380);
      return;
    }
    // 남은 거리에 맞춰 빠르기를 정함 (빨리 밀었으면 더 빨리)
    const left = w - Math.abs(dx);
    const dur = Math.round(Math.max(200, Math.min(380, v > 0.3 ? left / (v * 1.1) : left / 1.2)));
    const ease = `transform ${dur}ms cubic-bezier(.16,.84,.24,1)`;
    cur.style.transition = ease; cur.style.transform = `translate3d(${-dir * w}px,0,0)`;
    if (sn) { sn.style.transition = ease; sn.style.transform = 'translate3d(0,0,0)'; }
    if (md) setMapX(0, dur);
    lastTabSwipeAt = Date.now();
    if (navigator.vibrate) navigator.vibrate(6);
    setTimeout(() => {
      const link = document.querySelector(`#tabs .tab[data-tab="${TAB_ORDER[nextIdx]}"]`);
      if (!link) { sn?.remove(); cur.style.transition = ''; cur.style.transform = ''; return; }
      swipeCover = sn;
      tabEnterDir = 0;
      if (md) mapSwipeIn = true; // 지도는 이미 제자리에 와 있음
      swipeNav = true;
      link.click();
      setTimeout(() => { swipeNav = false; }, 600);
      setTimeout(() => { if (swipeCover === sn) { swipeCover = null; sn?.remove(); } }, 1200);
    }, dur);
  };
  view.addEventListener('touchend', end);
  view.addEventListener('touchcancel', end);
}

// ---------------------------------------------------------------------
//  당겨서 새로고침 (네 개의 탭 화면 공통)
// ---------------------------------------------------------------------
let lastSearch = '';
let justRefreshed = false;

async function softRefresh() {
  // 다른 사람 프로필 사진·이름 등을 새로 받아오고, 지금 화면을 다시 그림
  userCache.clear();
  storiesOfCache.clear();
  try {
    const s2 = await getDoc(doc(db, 'users', me.uid));
    if (s2.exists()) me = { uid: me.uid, ...s2.data() };
  } catch { /* 무시 */ }
  userCache.set(me.uid, Promise.resolve(me));
  // 앱 새 버전이 올라왔는지도 확인
  try { const reg = await navigator.serviceWorker?.getRegistration(); reg?.update(); } catch { /* 무시 */ }
  justRefreshed = true;
  dropLiveTabs(); // 다른 탭도 다음에 열 때 새로 그려요
  route();
  justRefreshed = false;
}

// 글씨 선택 막기: 꾹 눌렀을 때 뜨는 기본 메뉴(복사·선택)와 선택 시작을 막아요 (입력창은 제외)
const isEditable = (t) => !!t?.closest?.('input, textarea, [contenteditable="true"]');
document.addEventListener('selectstart', (e) => { if (!isEditable(e.target)) e.preventDefault(); });
document.addEventListener('contextmenu', (e) => { if (!isEditable(e.target)) e.preventDefault(); });

// 짧고 작은 진동 한 번: 안드로이드는 vibrate, 아이폰(iOS 18 이상)은 숨긴 스위치를 눌러 '톡' 햅틱
let hapticEl = null;
function haptic() {
  try {
    if (navigator.vibrate) { navigator.vibrate(8); return; }
    if (!/iP(hone|ad|od)/.test(navigator.userAgent)) return;
    // 아이폰 방법(숨긴 스위치 누르기)은 입력창의 커서를 빼앗아 키보드가 내려가요 → 글 쓰는 중엔 안 함
    const ae = document.activeElement;
    if (ae && (ae.tagName === 'TEXTAREA' || ae.tagName === 'INPUT' || ae.isContentEditable)) return;
    if (!hapticEl) {
      hapticEl = document.createElement('label');
      hapticEl.setAttribute('aria-hidden', 'true');
      hapticEl.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;overflow:hidden;opacity:0;pointer-events:none';
      const sw = document.createElement('input');
      sw.type = 'checkbox'; sw.setAttribute('switch', ''); sw.tabIndex = -1;
      hapticEl.append(sw);
      document.body.append(hapticEl);
    }
    hapticEl.click();
  } catch { /* 진동이 안 되는 기기는 그냥 넘어감 */ }
}
function enablePullToRefresh(scrollEl, onRefresh = softRefresh) {
  // 종이비행기 새로고침: 당기면 비행기가 고개를 들고 비행운이 길어지고,
  // 새로고침 중엔 빙글빙글 원을 그리며 날다가, 끝나면 오른쪽 위로 휙 날아가요.
  const TRAIL = '<svg viewBox="0 0 120 60" preserveAspectRatio="none"><path d="M4 54 C 34 56, 66 46, 96 18" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="1 7"/></svg>';
  const ORBIT = '<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="22" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="1 7"/></svg>';
  const plane = h('div', { class: 'ptr-plane' }, quickArt('plane'));
  const orbitPlane = h('div', { class: 'ptr-orbit' }, h('div', { class: 'ptr-orbit-plane' }, quickArt('plane')));
  const trail = h('div', { class: 'ptr-trail', html: TRAIL });
  const ring = h('div', { class: 'ptr-ring', html: ORBIT });
  const label = h('div', { class: 'ptr-label' }, t("당겨서 새로고침"));
  const stage = h('div', { class: 'ptr-stage' }, trail, plane, ring, orbitPlane, label);
  const spin = stage; // (예전 이름 유지)
  scrollEl.before(h('div', { class: 'ptr' }, stage));
  const TRIGGER = 64;
  let startY = null;
  let pull = 0;
  let busy = false;
  let ready = false;
  const set = (y, animate) => {
    scrollEl.style.transition = animate ? 'transform .56s var(--spring)' : 'none';
    scrollEl.style.transform = y ? `translateY(${y}px)` : '';
    const p = Math.min(1, y / TRIGGER);
    stage.style.transition = animate ? 'opacity .25s' : 'none';
    stage.style.opacity = String(Math.min(1, p * 1.4));
    stage.style.setProperty('--gap', `${y}px`);
    if (!busy) {
      // 고개 들기: 아래를 보던 비행기가 점점 오른쪽 위를 향함 + 커짐
      plane.style.transform = `translate(-50%, -50%) rotate(${(1 - p) * 70 - 8}deg) scale(${0.55 + p * 0.45})`;
      trail.style.clipPath = `inset(0 ${Math.round((1 - p) * 100)}% 0 0)`;
      label.style.opacity = String(Math.max(0, (p - 0.65) / 0.35)); // 충분히 당겼을 때만 글씨
      const nowReady = p >= 1;
      if (nowReady !== ready) {
        ready = nowReady;
        stage.classList.toggle('ready', ready);
        label.textContent = ready ? t("놓으면 날아가요!") : t("당겨서 새로고침");
      }
    }
  };
  // 옆으로 넘기는 줄에서 시작한 손짓: 방향이 정해질 때까지 기다리고, 옆이면 끝까지 그 줄에 맡겨요
  // (손가락이 위아래로 1px만 흔들려도 당겨서 새로고침이 가로채서 줄이 안 밀리던 문제)
  let side = '', sideX = 0, sideY = 0;
  scrollEl.addEventListener('touchstart', (e) => {
    const c = e.touches[0]; sideX = c?.clientX || 0; sideY = c?.clientY || 0;
    side = e.target.closest?.('.no-tab-swipe, .no-swipe-back') || inSideScroll(e.target) ? '?' : '';
  }, { passive: true });
  const sideBusy = (e) => {
    if (side === '?') {
      const ax = Math.abs(e.touches[0].clientX - sideX), ay = Math.abs(e.touches[0].clientY - sideY);
      if (Math.max(ax, ay) >= 7) side = ay > ax * 1.4 ? '' : 'h';
    }
    return side !== '';
  };
  scrollEl.addEventListener('touchstart', (e) => {
    if (busy || e.touches.length !== 1 || scrollEl.scrollTop > 0 || e.target.closest?.('.peekable')) { startY = null; return; }
    startY = e.touches[0].clientY;
    pull = 0;
  }, { passive: true });
  scrollEl.addEventListener('touchmove', (e) => {
    if (startY === null || busy || sideBusy(e)) return;
    if (tabSwipeActive) { if (pull) { pull = 0; set(0, true); } startY = null; return; }
    const dy = e.touches[0].clientY - startY;
    if (dy <= 0 || scrollEl.scrollTop > 0) { if (pull) { pull = 0; set(0); } return; }
    e.preventDefault();
    pull = Math.min(110, dy * 0.5);
    set(pull);
  }, { passive: false });
  const end = async () => {
    if (startY === null || busy) return;
    startY = null;
    if (pull < TRIGGER) { pull = 0; set(0, true); return; }
    busy = true;
    haptic(); // 짧고 작게 한 번
    set(88, true);
    stage.classList.add('spinning');
    label.style.opacity = '1';
    label.textContent = t("새로고침 중");
    await new Promise((r) => setTimeout(r, 900));
    // 끝: 오른쪽 위로 휙 날아간 다음 새 내용으로 다시 그림 (다시 그리면 이 화면이 바뀌어서 순서를 이렇게)
    stage.classList.remove('spinning');
    stage.classList.add('launch');
    label.textContent = t("완료!");
    await new Promise((r) => setTimeout(r, 380));
    busy = false; pull = 0; ready = false;
    stage.classList.remove('launch', 'ready');
    label.textContent = t("당겨서 새로고침");
    if (scrollEl.isConnected) set(0, true);
    try { await onRefresh(); } catch (e) { console.error(e); }
  };
  scrollEl.addEventListener('touchend', end);
  scrollEl.addEventListener('touchcancel', end);

  // 맨 아래까지 내린 뒤 더 밀면 살짝 더 밀렸다가 돌아오는 고무줄 효과 (인스타그램처럼)
  let bStart = null, bounce = 0, lastY = 0;
  const setB = (y, animate) => {
    scrollEl.style.transition = animate ? 'transform .56s var(--spring)' : 'none';
    scrollEl.style.transform = y ? `translate3d(0,${-y}px,0)` : '';
  };
  scrollEl.addEventListener('touchstart', (e) => { bStart = null; lastY = e.touches[0]?.clientY || 0; }, { passive: true });
  scrollEl.addEventListener('touchmove', (e) => {
    if (busy || pull || e.touches.length !== 1 || sideBusy(e)) return;
    const y = e.touches[0].clientY;
    if (tabSwipeActive) { if (bounce) { bounce = 0; setB(0, true); } bStart = null; lastY = y; return; }
    const atBottom = scrollEl.scrollTop + scrollEl.clientHeight >= scrollEl.scrollHeight - 1;
    if (bStart === null) {
      if (atBottom && y < lastY) bStart = lastY; // 맨 아래에서 위로 미는 순간부터
    }
    lastY = y;
    if (bStart === null) return;
    const d = bStart - y;
    if (d <= 0) { if (bounce) { bounce = 0; setB(0); } bStart = null; return; }
    if (e.cancelable) e.preventDefault();
    bounce = 90 * (1 - Math.exp(-d / 240)); // 밀수록 점점 덜 밀림
    setB(bounce);
  }, { passive: false });
  const endB = () => { bStart = null; if (bounce) { bounce = 0; setB(0, true); } };
  scrollEl.addEventListener('touchend', endB);
  scrollEl.addEventListener('touchcancel', endB);
}

function watchConvs(fn) {
  convWatchers.add(fn);
  fn();
  return () => convWatchers.delete(fn);
}

// ---------------------------------------------------------------------
//  ① 메시지함
// ---------------------------------------------------------------------
function convRow(c) {
  const row = h('a', { class: 'row conv-row' + (isUnread(c) ? ' unread' : '') + (isConvPinned(c) ? ' pinned' : '') + (isSplit() && location.hash.startsWith(`#/c/${c.id}`) ? ' current' : ''), href: `#/c/${c.id}` });
  const avSlot = h('div', { style: 'width:56px;height:56px;flex-shrink:0' });
  const l1 = h('div', { class: 'l1' }, ' ');
  const typing = Object.entries(c.typing || {}).some(([u, v]) => u !== me.uid && v && Date.now() - ms(v) < 6000);
  const l2 = typing
    ? h('div', { class: 'l2 typing-text' }, t("입력 중..."))
    : h('div', { class: 'l2' }, previewText(c.lastMessage) + (c.lastMessage ? ` · ${timeAgo(c.lastMessage.at)}` : ''));
  // 아직 못 보낸 메시지가 있으면 마지막 메시지 대신 알려 줘요
  const heldOnes = obHeld(c.id), heldLast = heldOnes[heldOnes.length - 1], heldFail = heldOnes.some((e) => e.state === 'fail');
  if (heldLast && !typing) l2.replaceChildren(h('span', { class: 'held-l2' + (heldFail ? ' fail' : '') }, heldFail ? t("전송 실패") : t("전송 대기")), ` · ${obPreview(heldLast)}`);
  row.append(avSlot, h('div', { class: 'main' }, l1, l2));
  if (isMuted(c)) row.append(h('span', { class: 'muted-ic', title: t("알림 꺼짐"), html: BELL_OFF }));
  if (isConvPinned(c)) row.append(h('span', { class: 'pin-ic', title: t("상단 고정"), html: PIN_IC }));
  if (isUnread(c)) row.append(h('div', { class: 'dot' + (isMuted(c) ? ' muted' : '') }));
  // 꾹 누르면 메뉴 (알림 끄기·삭제·읽음으로 표시)
  {
    let t = null, sx = 0, sy = 0, fired = false;
    const stop = () => { clearTimeout(t); t = null; row.classList.remove('pressing'); };
    row.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      fired = false; sx = e.clientX; sy = e.clientY; row.classList.add('pressing');
      t = setTimeout(() => { t = null; fired = true; row.classList.remove('pressing'); haptic(); openConvRadial(c, row, sx, sy, e.pointerId); }, 420);
    });
    row.addEventListener('pointermove', (e) => { if (t && Math.hypot(e.clientX - sx, e.clientY - sy) > 8) stop(); });
    // 메뉴가 뜬 뒤 손가락을 미는 동안에는 목록 스크롤·탭 넘기기가 같이 움직이지 않게
    row.addEventListener('touchmove', (e) => { if (radialOpen) { if (e.cancelable) e.preventDefault(); e.stopPropagation(); } }, { passive: false });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => row.addEventListener(ev, stop));
    row.addEventListener('click', (e) => { if (fired) { e.preventDefault(); e.stopImmediatePropagation(); fired = false; } }, true);
    // 눌러서 들어갈 때: 이 칸에서부터 대화방이 커지며 열림
    row.addEventListener('click', (e) => { if (!e.defaultPrevented && !isSplit()) zoomFrom = { r: row.getBoundingClientRect(), at: Date.now(), href: row.getAttribute('href') }; });
  }
  convDisplay(c).then(({ title, users }) => {
    l1.textContent = title;
    avSlot.replaceChildren(c.isGroup ? convAvatar(c, users, 56) : avatarWithDot(users[0], 56));
    // 1:1 대화에서 새 메시지가 없으면, 마지막 메시지 대신 '활동 중' / 'N분 전 활동' (인스타처럼)
    if (!c.isGroup && !typing && !isUnread(c) && !heldLast) {
      const act = activityOf(users[0]);
      if (act) l2.replaceChildren(h('span', { class: 'act-text' + (act.now ? ' now' : '') }, act.text));
    }
  });
  return row;
}

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function viewInbox() {
  queueMicrotask(updateBadges); // 위쪽 알림(하트) 빨간 점을 바로 표시
  setTabs('inbox');
  const list = h('div', { class: 'scroll' });
  const searchIn = h('input', {
    class: 'field', type: 'search', placeholder: t("검색"), autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
    'aria-label': t("대화 및 사람 검색"),
  });
  const cancelBtn = h('button', { class: 'search-cancel', style: 'display:none' }, t("취소"));
  const storyTray = h('div', { class: 'story-tray' });
  // 아이디가 화면 정가운데 오도록: 왼쪽(버튼 1개)·오른쪽(버튼 2개) 칸 너비를 똑같이
  const inboxHeader = header({
      left: h('div', { class: 'hdr-side' }, h('button', { class: 'icon-btn ui-theme-btn', 'aria-label': t("스타일"), onclick: openUiThemePicker, html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.8-.8 1.8-1.7 0-.5-.2-.9-.5-1.2-.3-.3-.5-.7-.5-1.2 0-.9.8-1.7 1.8-1.7H17a4 4 0 0 0 4-4C21 6.6 17 3 12 3z"/><circle cx="7.5" cy="11" r="1.2" fill="currentColor" stroke="none"/><circle cx="10.5" cy="7.3" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="7.5" r="1.2" fill="currentColor" stroke="none"/></svg>' })),
      titleEl: h('div', { class: 'title big center' }, h('span', { class: 'shimmer' }, me.username)),
    // 알림(종)은 홈 화면 위쪽에
      right: h('div', { class: 'hdr-btns hdr-side right' },
        h('button', { class: 'icon-btn act-btn', 'aria-label': t("알림"), onclick: () => go('#/activity') }, h('span', { style: 'display:contents', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.500 2h-15z"/><path d="M10 20.500a2 2 0 0 0 4 0"/></svg>' }), h('span', { class: 'badge', id: 'badge-activity' })),
        h('button', { class: 'icon-btn', 'aria-label': t("새 메시지"), onclick: () => go('#/new') }, icon('edit'))),
    });
  inboxHeader.classList.add('center-hdr');
  mount(h('div', { class: 'screen inbox-screen' }, inboxHeader, list));
  // 스토리·검색창도 목록과 함께 스크롤 → 스토리 영역에서 당겨도 새로고침 (인스타그램처럼)
  const listBody = h('div', { class: 'inbox-list' });
  const focusBar = h('div', { class: 'focus-bar', style: 'display:none' });
  const updFocusBar = () => {
    if (!inFocus()) { focusBar.style.display = 'none'; return; }
    focusBar.style.display = '';
    focusBar.replaceChildren(h('span', { class: 'fbar-ic', html: FOCUS_ICON }), h('b', {}, t("집중모드 사용중")), h('span', { class: 'fbar-left' }, tt("남은 시간 {0}", fmtLeft(focusLeft()))));
  };
  updFocusBar();
  const focusTimer = setInterval(() => { const was = focusBar.style.display !== 'none'; updFocusBar(); if (was && !inFocus()) route(); }, 1000);
  list.append(focusBar, storyTray, h('div', { class: 'inbox-search' }, h('div', { class: 'search-wrap' }, icon('search'), clearable(searchIn)), cancelBtn), listBody);
  enablePullToRefresh(list);

  let tipClosed = false;
  try { tipClosed = localStorage.getItem('installTipClosed') === '1'; } catch { /* 무시 */ }

  let q = '';
  let timer;
  let renderId = 0;

  const norm = (t) => (t || '').toLowerCase().replace(/\s/g, '');

  // 지도를 미리 불러 둬서 처음 밀 때도 바로 보이게
  if (!offTarget) setTimeout(() => { if (currentTab === 'inbox' && !mapFrame) (window.requestIdleCallback || setTimeout)(loadMap, { timeout: 4000 }); }, 5000);

  // 나에게 메모: 가장 최근 메모 한 개만 지켜봄 (목록 줄의 미리보기용)
  let lastMemo = null;
  const unwatchMemo = onSnapshot(query(collection(db, 'memos', me.uid, 'items'), orderBy('createdAt'), limitToLast(1)), (s) => {
    const d = s.docs[0];
    lastMemo = d ? { id: d.id, ...d.data({ serverTimestamps: 'estimate' }) } : null;
    if (typeof lastMemo?.text !== 'string') lastMemo = null;
    const old = listBody.querySelector(':scope > .memo-conv');
    if (old) old.replaceWith(memoRow(lastMemo));
  }, (e) => console.warn('메모 미리보기', e));

  // 평소 메시지함
  function renderNormal() {
    listBody.replaceChildren();
    if (!online()) listBody.append(h('div', { class: 'net-bar' }, h('i', { html: OB_CLOCK }), t("인터넷 연결 없음 · 디엠은 연결되면 자동으로 보내요")));
    const pushTip = pushTipBanner();
    if (pushTip) listBody.append(pushTip);
    if (!isStandalone() && !tipClosed) {
      const tip = h('div', { class: 'install-tip' },
        h('div', {}, h('b', {}, t("앱처럼 쓰려면 ")), t("아이폰은 사파리 공유 버튼, 안드로이드는 크롬 메뉴(⋮)에서 \"홈 화면에 추가\"를 눌러 주세요.")),
        h('button', { 'aria-label': t("닫기"), onclick: () => { tip.remove(); tipClosed = true; try { localStorage.setItem('installTipClosed', '1'); } catch { /* 무시 */ } } }, '×'),
      );
      listBody.append(tip);
    }
    const reqs = convs.filter(isRequestForMe);
    const normal = convs.filter((c) => !isRequestForMe(c) && c.lastMessage && !isDeletedForMe(c));
    // 고정한 채팅(최대 2개)은 맨 위에, 먼저 고정한 것부터
    const pinnedList = normal.filter(isConvPinned).sort((a, b) => ms(a.pinnedAt[me.uid]) - ms(b.pinnedAt[me.uid])).slice(0, MAX_CONV_PINS);
    normal.splice(0, normal.length, ...pinnedList, ...normal.filter((c) => !pinnedList.includes(c)));
    if (!inFocus()) listBody.append(appsRow());
    listBody.append(memoRow(lastMemo));
    listBody.append(h('div', { class: 'req-link' },
      h('span', { style: 'color:var(--fg)' }, t("메시지")),
      h('a', { href: '#/requests' }, reqs.length ? tt("요청 {0}개", reqs.length) : t("요청")),
    ));
    if (!normal.length) {
      listBody.append(h('div', { class: 'empty' },
        h('div', { class: 'big' }, t("아직 대화가 없어요")),
        h('div', {}, t("친구를 검색해서 팔로우하고 메시지를 보내 보세요.")),
        h('div', { style: 'margin-top:16px' }, h('button', { class: 'btn primary', onclick: () => go('#/new') }, t("메시지 보내기"))),
      ));
      return;
    }
    normal.forEach((c) => listBody.append(convRow(c)));
  }

  // 검색 결과: 대화방(이름·아이디·그룹 이름) + 계정
  async function renderSearch() {
    const myId = ++renderId;
    const query = norm(q);
    const candidates = convs.filter((c) => c.lastMessage);
    const matched = [];
    await Promise.all(candidates.map(async (c) => {
      const others = c.members.filter((u) => u !== me.uid);
      const users = await getUsers(others);
      const { title } = await convDisplay(c);
      const hay = [title, c.name, ...users.map((u) => u.username), ...users.map((u) => u.displayName)].map(norm);
      if (hay.some((t) => t.includes(query))) matched.push(c);
    }));
    matched.sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt));
    let people = [];
    try { people = await searchUsers(q); } catch { /* 무시 */ }
    if (myId !== renderId) return; // 더 최신 검색어로 이미 다시 그림

    // 이미 1:1 대화가 있는 사람은 '계정'에서 빼기
    const dmPartners = new Set(matched.filter((c) => !c.isGroup).map((c) => c.members.find((u) => u !== me.uid)));
    people = people.filter((u) => !dmPartners.has(u.uid));

    listBody.replaceChildren();
    if (!matched.length && !people.length) {
      listBody.append(h('div', { class: 'empty' }, tt("\"{0}\"에 대한 결과가 없어요.", q)));
      return;
    }
    if (matched.length) {
      listBody.append(h('div', { class: 'section-title' }, t("채팅")));
      matched.forEach((c) => {
        const row = convRow(c);
        if (!c.isGroup) row.addEventListener('click', () => addRecentSearch(c.members.find((u) => u !== me.uid)));
        listBody.append(row);
      });
    }
    if (people.length) {
      listBody.append(h('div', { class: 'section-title' }, t("계정")));
      people.forEach((u) => listBody.append(h('a', { class: 'row', href: `#/c/${dmId(me.uid, u.uid)}`, onclick: () => addRecentSearch(u.uid) }, avatar(u, 56),
        h('div', { class: 'main' }, h('div', { class: 'l1' }, displayName(u)), h('div', { class: 'l2' }, u.username)))));
    }
  }

  let searchFocused = false;
  function render() {
    if (inFocus()) { storyTray.style.display = 'none'; }
    else { renderStoryTray(storyTray); storyTray.style.display = q.trim() || searchFocused ? 'none' : ''; }
    if (q.trim()) renderSearch();
    else if (searchFocused) { renderId++; renderRecentSearches(listBody, (u) => `#/c/${dmId(me.uid, u.uid)}`, render); }
    else { renderId++; renderNormal(); }
  }

  searchIn.addEventListener('input', () => {
    q = searchIn.value;
    cancelBtn.style.display = q || document.activeElement === searchIn ? '' : 'none';
    clearTimeout(timer);
    timer = setTimeout(render, q.trim() ? 200 : 0);
  });
  searchIn.addEventListener('focus', () => { cancelBtn.style.display = ''; if (!searchFocused) { searchFocused = true; render(); } });
  // (취소 버튼은 검색을 끝낼 때까지 유지: 입력창에서 손을 떼면 바로 숨기면 취소를 누를 수 없음)
  cancelBtn.addEventListener('click', () => {
    searchIn.value = ''; q = ''; searchFocused = false;
    cancelBtn.style.display = 'none';
    searchIn.blur();
    render();
  });

  const unwatch = watchConvs(render);
  // '입력 중...' 표시는 시간이 지나면 저절로 사라져야 해서, 입력 중인 방이 있을 때만 4초마다 다시 그림
  const typingTick = setInterval(() => {
    if (!q.trim() && !searchFocused && convs.some((c) => Object.keys(c.typing || {}).some((u) => u !== me.uid))) render();
  }, 4000);
  // 활동 중 초록 점: 1분마다 1:1 상대 정보를 새로 받아서 다시 그림
  const presenceTick = setInterval(() => {
    if (!activityShownToMe() || q.trim() || searchFocused || !online()) return; // 끊긴 동안은 이미 받아 둔 정보를 그대로
    convs.filter((c) => !c.isGroup).forEach((c) => { const o = c.members.find((u) => u !== me.uid); if (o) userCache.delete(o); });
    render();
  }, 60000);
  return () => { unwatch(); unwatchMemo(); clearTimeout(timer); clearInterval(typingTick); clearInterval(focusTimer); clearInterval(presenceTick); };
}

function viewRequests() {
  setTabs(null);
  const list = h('div', { class: 'scroll' });
  mount(h('div', { class: 'screen' }, header({ back: '#/', title: t("메시지 요청") }), list));
  return watchConvs(() => {
    list.replaceChildren(h('div', { class: 'hint', style: 'padding:12px 16px' },
      t("나를 팔로우하지 않는 사람이 비공개 계정인 나에게 보낸 메시지예요. 수락하기 전에는 상대방이 내가 읽었는지 알 수 없어요.")));
    const reqs = convs.filter(isRequestForMe);
    if (!reqs.length) { list.append(h('div', { class: 'empty' }, t("받은 요청이 없어요"))); return; }
    reqs.forEach((c) => list.append(convRow(c)));
  });
}

// ---------------------------------------------------------------------
//  ② 새 메시지 (1:1 또는 그룹 만들기)
// ---------------------------------------------------------------------
// 검색창 오른쪽 끝 ⓧ: 누르면 글자를 다 지워요 (글자가 있을 때만 보임)
function clearable(input, cls = '') {
  const btn = h('button', { class: 'clear-x', type: 'button', 'aria-label': t("지우기"), tabindex: '-1',
    html: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="currentColor"/><path d="M8.5 8.5l7 7M15.5 8.5l-7 7" stroke="var(--bg)" stroke-width="2" stroke-linecap="round"/></svg>' });
  const sync = () => { btn.style.display = input.value ? '' : 'none'; };
  input.addEventListener('input', sync);
  btn.addEventListener('pointerdown', (e) => e.preventDefault()); // 키보드가 내려가지 않게
  btn.addEventListener('click', () => {
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    sync();
  });
  sync();
  return h('div', { class: 'clearable ' + cls }, input, btn);
}

// 이름 검색용 조각: 공백을 뺀 이름의 1~3글자 조각들 ("정승리" → 정, 승, 리, 정승, 승리, 정승리)
function normName(x) { return String(x || '').toLowerCase().replace(/\s+/g, ''); }
function nameKeysOf(name) {
  const n = normName(name).slice(0, 30);
  const keys = new Set();
  for (let len = 1; len <= 3; len++) for (let i = 0; i + len <= n.length; i++) keys.add(n.slice(i, i + len));
  return [...keys].slice(0, 100);
}
// 아이디(앞부분) 또는 이름(어느 부분이든)으로 사람 찾기
async function searchUsers(q) {
  q = q.trim().toLowerCase().replace(/^@/, '');
  if (!q) return [];
  const nq = normName(q);
  const [byId, byName] = await Promise.all([
    getDocs(query(collection(db, 'users'), where('usernameLower', '>=', q), where('usernameLower', '<=', q + '\uf8ff'), limit(20))).catch(() => null),
    nq ? getDocs(query(collection(db, 'users'), where('nameKeys', 'array-contains', nq.slice(0, 3)), limit(30))).catch(() => null) : null,
  ]);
  const map = new Map();
  byId?.docs.forEach((d) => map.set(d.id, { uid: d.id, ...d.data() }));
  byName?.docs.forEach((d) => {
    const u = { uid: d.id, ...d.data() };
    if (normName(u.displayName).includes(nq)) map.set(d.id, u); // 3글자보다 긴 검색어는 여기서 한 번 더 걸러요
  });
  // 아이디가 검색어로 시작 → 이름이 검색어로 시작 → 나머지 순서
  const rank = (u) => (String(u.usernameLower || '').startsWith(q) ? 0 : normName(u.displayName).startsWith(nq) ? 1 : 2);
  return [...map.values()].filter((u) => u.uid !== me.uid).sort((a, b) => rank(a) - rank(b)).slice(0, 25);
}

async function myFollowing(uid = me.uid) {
  const s = await getDocs(query(collection(db, 'follows'), where('follower', '==', uid), where('status', '==', 'accepted'), limit(100)));
  return getUsers(s.docs.map((d) => d.data().followee));
}

function userPicker({ title, back, actionLabel, onDone, exclude = [], allowGroupName = true }) {
  const selected = new Map();
  const chips = h('span', { style: 'display:contents' });
  const input = h('input', { placeholder: t("검색..."), autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'scroll' });
  const nameIn = h('input', { class: 'field', placeholder: t("그룹 이름 (선택)"), maxlength: '40', style: 'display:none' });
  const doneBtn = h('button', { class: 'btn primary block', disabled: true }, actionLabel);
  let suggestions = [];
  let results = null;
  let timer;

  function renderChips() {
    chips.replaceChildren(...[...selected.values()].map((u) =>
      h('button', { class: 'chip', onclick: () => { selected.delete(u.uid); refresh(); } }, `${u.username} ×`)));
    doneBtn.disabled = selected.size === 0;
    if (allowGroupName) nameIn.style.display = selected.size > 1 ? '' : 'none';
  }
  function renderList() {
    list.replaceChildren();
    const users = (results ?? suggestions).filter((u) => !exclude.includes(u.uid));
    if (results === null) list.append(h('div', { class: 'section-title' }, suggestions.length ? t("내가 팔로우하는 사람") : ''));
    if (!users.length) {
      list.append(h('div', { class: 'empty' }, results === null ? t("아이디로 친구를 검색해 보세요.") : t("검색 결과가 없어요.")));
      return;
    }
    users.forEach((u) => {
      const on = selected.has(u.uid);
      list.append(h('button', {
        class: 'row', onclick: () => { on ? selected.delete(u.uid) : selected.set(u.uid, u); refresh(); },
      }, avatar(u, 44), h('div', { class: 'main' }, h('div', { class: 'l1' }, displayName(u)), h('div', { class: 'l2' }, u.username)),
      h('div', { class: 'check' + (on ? ' on' : '') })));
    });
  }
  function refresh() { renderChips(); renderList(); }

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value;
    if (!q.trim()) { results = null; renderList(); return; }
    timer = setTimeout(async () => { results = await searchUsers(q); renderList(); }, 250);
  });
  doneBtn.addEventListener('click', async () => {
    doneBtn.disabled = true;
    try { await onDone([...selected.values()], nameIn.value.trim()); }
    catch (e) { console.error(e); toast(authErrorText(e)); doneBtn.disabled = false; }
  });

  myFollowing().then((u) => { suggestions = u; renderList(); }).catch(() => {});
  refresh();

  return h('div', { class: 'screen' },
    header({ back, title }),
    h('div', { class: 'to-row' }, h('span', { class: 'to-label' }, t("받는 사람:")), chips, clearable(input, 'inline')),
    list,
    h('div', { class: 'bottom-bar' }, nameIn, doneBtn),
  );
}

function viewNew() {
  setTabs(null);
  mount(userPicker({
    title: t("새 메시지"), back: '#/', actionLabel: t("채팅"),
    onDone: async (users, name) => {
      if (users.length === 1) { go(`#/c/${dmId(me.uid, users[0].uid)}`); return; }
      const ref = doc(collection(db, 'conversations'));
      const now = serverTimestamp();
      const text = tk("{0}님이 그룹을 만들었어요", displayName(me));
      const b = writeBatch(db);
      b.set(ref, {
        members: [me.uid, ...users.map((u) => u.uid)], isGroup: true, name: name.slice(0, 40),
        createdBy: me.uid, requestFor: [], createdAt: now, updatedAt: now,
        lastRead: { [me.uid]: now },
        lastMessage: { text, senderId: me.uid, at: now, system: true, image: false },
      });
      b.set(doc(collection(ref, 'messages')), { senderId: me.uid, text, system: true, createdAt: now });
      await b.commit();
      go(`#/c/${ref.id}`, { replace: true });
    },
  }));
}

// ---------------------------------------------------------------------
//  ③ 채팅방
// ---------------------------------------------------------------------
async function needsRequest(otherUid) {
  const u = await getUser(otherUid, true);
  if (!u.isPrivate) return false;
  const f = await getDoc(doc(db, 'follows', `${me.uid}_${otherUid}`));
  return !(f.exists() && f.data().status === 'accepted');
}

// =====================================================================
//  전송 대기함: 디엠을 보내면 먼저 이 기기(IndexedDB)에 적어 두고, 서버에 닿은 게 확인되면 지워요.
//  · 인터넷이 없으면 '전송 대기'로 남아 있다가 연결되면 쓴 순서대로 보내요. 앱을 껐다 켜도 남아 있어요.
//  · 메시지 번호(id)를 미리 정해 두고, 다시 보내기 전에 서버에 이미 있는지 확인해서 두 번 가지 않아요.
// =====================================================================
const outbox = new Map(); // id → { id, uid, cid, at, data, preview, state: 'send'|'wait'|'fail' }
const obFlying = new Set(); // 지금 서버로 가고 있는 메시지 (Firestore가 연결되면 알아서 마저 보내요)
const obWatchers = new Set();
let obBusy = false;
const online = () => navigator.onLine !== false;
let obDbP = null;
const obDb = () => obDbP || (obDbP = new Promise((ok, no) => {
  const q = indexedDB.open('inbox-outbox', 1);
  q.onupgradeneeded = () => q.result.createObjectStore('m', { keyPath: 'id' });
  q.onsuccess = () => { q.result.onclose = () => { obDbP = null; }; ok(q.result); };
  q.onerror = () => no(q.error);
}).catch((e) => { obDbP = null; throw e; }));
const obStore = async (mode, fn) => {
  const d = await obDb();
  return new Promise((ok, no) => { const x = d.transaction('m', mode), q = fn(x.objectStore('m')); x.oncomplete = () => ok(q?.result); x.onerror = x.onabort = () => no(x.error); });
};
// 저장은 차례대로 (넣기 전에 지우기가 먼저 끝나는 일이 없게)
let obChain = Promise.resolve();
const obWrite = (fn) => (obChain = obChain.then(() => obStore('readwrite', fn)).catch((e) => { console.warn('전송 대기함', e); obDbP = null; }));
const obList = (cid) => [...outbox.values()].filter((e) => !cid || e.cid === cid).sort((a, b) => a.at - b.at);
const obHeld = (cid) => obList(cid).filter((e) => e.state !== 'send');
const obTell = () => { obWatchers.forEach((f) => f()); convWatchers.forEach((f) => f()); };
function obAdd(e) { outbox.set(e.id, e); obWrite((o) => o.put(e)); }
function obDrop(id) { if (!outbox.delete(id)) return; obWrite((o) => o.delete(id)); obTell(); }
function obMark(e, state) { if (!outbox.has(e.id) || e.state === state) return; e.state = state; obWrite((o) => o.put(e)); obTell(); }
// 다시 해 보면 될 오류인지 (연결 문제) / 아예 안 되는 오류인지 (차단·권한 등)
const obTemporary = (e) => !online() || ['unavailable', 'deadline-exceeded', 'cancelled', 'aborted', 'internal', 'resource-exhausted', 'unauthenticated', 'unknown'].includes(e?.code) || (!e?.code && e instanceof TypeError);
const obLast = (e, now) => { const d = e.data; return { text: d.image ? '' : (e.preview ?? d.text ?? '').slice(0, 200), image: !!d.image, senderId: e.uid, at: now, system: false, ...(d.quick ? { quick: d.quick, level: d.level } : {}), ...(d.audio ? { audio: true } : {}) }; };
async function obDeliver(e) {
  const ref = doc(db, 'conversations', e.cid), mref = doc(ref, 'messages', e.id);
  const c = await getDoc(ref), other = dmOther(e.cid), now = serverTimestamp(), b = writeBatch(db);
  if (c.exists()) {
    if ((await getDoc(mref)).exists()) return; // 지난번에 이미 도착했어요
    const upd = { updatedAt: now, lastMessage: obLast(e, now), [`lastRead.${e.uid}`]: now };
    if ((c.data().requestFor || []).includes(e.uid)) upd.requestFor = arrayRemove(e.uid);
    b.update(ref, upd);
  } else {
    if (!other) throw Object.assign(new Error('no conversation'), { code: 'not-found' });
    const req = await needsRequest(other);
    b.set(ref, { members: [e.uid, other].sort(), isGroup: false, name: '', createdBy: e.uid, requestFor: req ? [other] : [], createdAt: now, updatedAt: now, lastRead: { [e.uid]: now }, lastMessage: obLast(e, now) });
  }
  b.set(mref, { ...e.data, createdAt: now });
  await b.commit();
  notifyServer({ type: 'message', convId: e.cid });
}
// 정해진 시간 안에 끝나지 않으면 'late' (보내기는 뒤에서 계속돼요)
const obRace = (p, msec) => Promise.race([p.then(() => 'ok'), new Promise((ok) => setTimeout(() => ok('late'), msec))]);
function obFly(e) {
  obFlying.add(e.id);
  const uid = e.uid;
  return obDeliver(e).then(() => { if (me?.uid === uid) obDrop(e.id); }).finally(() => obFlying.delete(e.id));
}
async function obFlush() {
  if (obBusy || !me || !online() || !outbox.size) return;
  obBusy = true;
  const uid = me.uid, stuck = new Set(); // 앞 메시지가 막힌 방은 순서가 바뀌지 않게 건너뜀
  try {
    for (const e of obList()) {
      if (me?.uid !== uid || !online()) break;
      if (!outbox.has(e.id) || stuck.has(e.cid) || e.state === 'fail') continue;
      if (obFlying.has(e.id)) { stuck.add(e.cid); continue; }
      const p = obFly(e);
      try { if (await obRace(p, 15000) === 'late') { stuck.add(e.cid); p.catch((x) => obMark(e, obTemporary(x) ? 'wait' : 'fail')); obMark(e, 'wait'); } }
      catch (x) { console.warn('다시 보내기', x); if (obTemporary(x)) { stuck.add(e.cid); obMark(e, 'wait'); } else obMark(e, 'fail'); }
    }
  } finally { obBusy = false; }
}
async function obStart() {
  const uid = me.uid;
  outbox.clear();
  const all = await obStore('readonly', (o) => o.getAll()).catch((e) => { console.warn('전송 대기함', e); obDbP = null; return []; });
  if (me?.uid !== uid) return;
  all.filter((e) => e.uid === uid && !outbox.has(e.id)).forEach((e) => { if (e.state === 'send') e.state = 'wait'; outbox.set(e.id, e); });
  if (outbox.size) { obTell(); obFlush(); }
}
window.addEventListener('offline', () => { if (me) obTell(); });
window.addEventListener('online', () => {
  if (!me) return;
  const n = obHeld().filter((e) => e.state === 'wait').length;
  if (n) toast(tt("다시 연결됐어요. 메시지 {0}개를 보내는 중…", n), 2200);
  obTell(); obFlush();
  [3000, 8000].forEach((d) => setTimeout(obFlush, d)); // 막 연결된 직후엔 서버와 아직 안 이어졌을 수 있어서
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) obFlush(); });
setInterval(() => { if (!document.hidden && outbox.size) obFlush(); }, 20000);
const OB_CLOCK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5.2l3.3 2"/></svg>';
const obPreview = (e) => previewText({ ...obLast(e, null), text: e.data.image ? '' : (e.preview ?? e.data.text ?? '') });
// 전송 대기·실패한 메시지를 눌렀을 때
function openHeldSheet(e) {
  const back = h('div', { class: 'sheet-back fixed' });
  const close = () => back.remove();
  back.addEventListener('click', (x) => { if (x.target === back) close(); });
  back.append(h('div', { class: 'sheet' },
    h('button', { class: 'menu-item', onclick: () => {
      close();
      if (e.state === 'fail') obMark(e, 'wait');
      if (online()) obFlush(); else toast(t("인터넷에 연결되면 자동으로 보내요"));
    } }, t("다시 보내기")),
    e.data.text ? h('button', { class: 'menu-item', onclick: () => { close(); copyText(e.data.text); } }, t("복사")) : null,
    // 이미 서버로 가고 있는 건 취소할 수 없어요
    obFlying.has(e.id) ? null : h('button', { class: 'menu-item danger', onclick: () => { close(); if (obFlying.has(e.id)) toast(t("이미 보내는 중이에요")); else obDrop(e.id); } }, t("보내기 취소")),
    h('button', { class: 'menu-item cancel', onclick: close }, t("닫기"))));
  document.body.append(back);
}

function viewChat(cid) {
  setTabs(null);
  const convRef = doc(db, 'conversations', cid);
  const dmOtherUid = dmOther(cid);
  let conv = null;
  let convLoaded = false;
  let msgs = [];
  const obMsg = (e) => ({ ...e.data, id: e.id, createdAt: new Date(e.at), pending: true, ob: true });
  let pending = obList(cid).map(obMsg);   // 보내는 중인 메시지 (전송 대기함에 남아 있던 것도 함께)
  const syncOutbox = () => {
    const have = new Set(pending.map((p) => p.id));
    obList(cid).forEach((e) => { if (!have.has(e.id)) pending.push(obMsg(e)); });
    pending = pending.filter((p) => !p.ob || outbox.has(p.id));
    if (convLoaded) renderMessages();
  };
  obWatchers.add(syncOutbox);
  let unsubMsgs = null;
  const unsubs = [];
  let members = new Map();
  let creating = null;  // 첫 메시지로 1:1 대화방을 만드는 중이면 그 작업
  // 안 읽은 메시지 시작 표시: 대화방을 연 순간의 '내가 마지막으로 읽은 시각'을 기억
  let unreadSince = null;     // null이면 아직 모름
  let firstMsgsShown = false;
  // 1:1에서 상대가 나를 차단했는지
  let dmBlockedMe = false;
  // 1:1 상대의 집중모드 (실시간으로 따라감)
  let otherFocusUntil = 0;
  let otherLive = null; // 상대의 최신 정보 (활동 상태용)
  if (dmOtherUid) {
    unsubs.push(onSnapshot(doc(db, 'users', dmOtherUid), (s2) => {
      const d = s2.data() || {};
      const v = ms(d.focusUntil);
      const changedAct = ms(d.activeAt) !== ms(otherLive?.activeAt) || d.showActivity !== otherLive?.showActivity;
      otherLive = { activeAt: d.activeAt || null, showActivity: d.showActivity };
      if (v !== otherFocusUntil || changedAct) { otherFocusUntil = v; try { renderHeader(); } catch { /* 아직 화면 준비 전 */ } }
    }, () => {}));
    const at = setInterval(() => { try { renderHeader(); } catch { /* 무시 */ } }, 60000); // 'N분 전' 숫자 갱신
    unsubs.push(() => clearInterval(at));
    const ft = setInterval(() => { if (otherFocusUntil && otherFocusUntil <= Date.now()) { otherFocusUntil = 0; try { renderHeader(); } catch { /* 무시 */ } } }, 5000);
    unsubs.push(() => clearInterval(ft));
  }
  if (dmOtherUid) {
    getDoc(doc(db, 'blocks', `${dmOtherUid}_${me.uid}`)).then((s2) => {
      dmBlockedMe = s2.exists();
      if (dmBlockedMe) { try { renderHeader(); renderFooter(); } catch { /* 아직 화면 준비 전 */ } }
    }).catch(() => {});
  }
  // '방금 읽음', '5분 전 보냄' 표시
  let receiptEl = null;
  let receiptInfo = null;
  function updateReceipt() {
    if (!receiptEl || !receiptInfo) return;
    if (receiptInfo.kind === 'group') { receiptEl.textContent = receiptInfo.text; return; }
    const ago = relAgo(receiptInfo.at);
    receiptEl.textContent = receiptInfo.kind === 'read' ? tt("{0} 읽음", ago) : tt("{0} 보냄", ago);
    // '보냄' → '읽음'으로 바뀌는 순간만 살짝 흐림→선명
    if (lastReceiptKind && lastReceiptKind !== receiptInfo.kind) receiptEl.classList.add('rc-in');
    lastReceiptKind = receiptInfo.kind;
  }
  let lastReceiptKind = '';
  const receiptTimer = setInterval(updateReceipt, 30_000);
  let created = false;

  const headerSlot = h('div', { style: 'display:contents' });
  const msgBox = h('div', { class: 'messages' });
  // 아래쪽 끝에서 얼마나 떨어져 있는지 기억해 둠 (키보드가 올라와 창이 줄어도 보던 위치 유지)
  let distFromBottom = 0;
  msgBox.addEventListener('scroll', () => {
    distFromBottom = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight;
  }, { passive: true });
  const scrollToBottom = () => { msgBox.scrollTop = msgBox.scrollHeight; distFromBottom = 0; };
  const footer = h('div', { style: 'display:contents' });
  const pinBar = h('div', { class: 'pin-bar', style: 'display:none' });
  // ↓ 맨 아래로 버튼: 위로 한 화면쯤 올라가면 나타나요. 올라가 있는 동안 온 상대 메시지 수도 표시
  const jumpCount = h('span', { class: 'jb-count' });
  const jumpBtn = h('button', { class: 'jump-bottom', type: 'button', 'aria-label': t("맨 아래로"),
    html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v13"/><path d="M6 12.5l6 6 6-6"/></svg>' }, jumpCount);
  let awaySince = 0;   // 맨 아래에서 벗어난 시각 (그 뒤에 온 상대 메시지를 셈)
  let jumpNew = 0;
  function updateJump() {
    const far = distFromBottom > Math.max(260, msgBox.clientHeight * 0.8);
    if (distFromBottom < 40) { awaySince = 0; jumpNew = 0; }
    else if (!awaySince) awaySince = Date.now();
    const show = far || (jumpNew > 0 && distFromBottom > 120);
    jumpBtn.classList.toggle('show', show);
    jumpBtn.classList.toggle('has-new', jumpNew > 0);
    jumpCount.textContent = jumpNew > 0 ? tt("새 메시지 {0}", jumpNew > 99 ? '99+' : jumpNew) : '';
    if (show) {
      const comp = footer.querySelector('.composer');
      jumpBtn.style.bottom = `${(comp ? comp.offsetHeight : 64) + 12}px`;
    }
  }
  jumpBtn.addEventListener('click', () => {
    // 아주 멀리 올라가 있어도 빠르게: 맨 아래 바로 위까지 한 번에 옮긴 뒤 부드럽게 마무리
    const end = msgBox.scrollHeight - msgBox.clientHeight;
    if (end - msgBox.scrollTop > msgBox.clientHeight * 1.5) msgBox.scrollTop = end - msgBox.clientHeight * 1.2;
    msgBox.scrollTo({ top: msgBox.scrollHeight, behavior: 'smooth' });
    jumpNew = 0; awaySince = 0;
    jumpBtn.classList.remove('show', 'has-new');
  });
  msgBox.addEventListener('scroll', updateJump, { passive: true });
  const chatScreen = h('div', { class: 'screen chat-screen' }, headerSlot, pinBar, msgBox, footer, jumpBtn);
  mount(chatScreen);
  // 위쪽 바(반투명) 밑으로 메시지가 비쳐 보이게: 위쪽 바 + 고정 메시지 줄 높이만큼 목록을 위로 겹침
  const updChatTop = () => {
    const hd = headerSlot.firstElementChild;
    const top = (hd ? hd.offsetHeight : 0) + (pinBar.style.display === 'none' ? 0 : pinBar.offsetHeight);
    chatScreen.style.setProperty('--chat-top', `${top}px`);
    // 아래쪽: 입력창 바깥 여백은 완전히 투명 → 그만큼 목록을 아래로 겹침 (입력창이 있을 때만)
    const comp = footer.querySelector(':scope > .composer');
    chatScreen.style.setProperty('--chat-bottom', `${comp ? comp.offsetHeight : 0}px`);
    chatScreen.classList.toggle('see-through-bottom', !!comp);
  };
  const topObs = window.ResizeObserver ? new ResizeObserver(updChatTop) : null;
  topObs?.observe(pinBar, { box: 'border-box' });
  new MutationObserver(() => { const hd = headerSlot.firstElementChild; if (hd) topObs?.observe(hd, { box: 'border-box' }); updChatTop(); }).observe(headerSlot, { childList: true });
  const watchComposer = () => { const c = footer.querySelector(':scope > .composer'); if (c) topObs?.observe(c, { box: 'border-box' }); updChatTop(); };
  new MutationObserver(watchComposer).observe(footer, { childList: true });
  watchComposer(); // 이미 들어 있는 입력창도 (여러 줄로 늘어나거나 키보드 여백이 바뀌면 다시 계산)
  { const hd0 = headerSlot.firstElementChild; if (hd0) topObs?.observe(hd0, { box: 'border-box' }); }
  unsubs.push(() => topObs?.disconnect());

  // 입력창 (한 번만 만들어서 재사용 — 다시 그려도 쓰던 글이 안 지워지게)
  const ta = h('textarea', { rows: '1', placeholder: t("메시지 보내기..."), maxlength: String(MAX_TEXT) });
  const sendBtn = h('button', { class: 'send-btn', disabled: true }, t("보내기"));
  const photoBtn = h('button', { class: 'photo-btn', 'aria-label': t("사진 보내기") }, icon('photo'));
  const composerNote = h('div', { class: 'composer-note' });
  const replyBar = h('div', { class: 'reply-bar', style: 'display:none' });
  // 입력창이 비어 있으면 '보내기' 대신 빠른 버튼(기본: 노크). 탭 = 보내기, 꾹 누르면 세기가 커져요.
  const quickBtn = h('button', { class: 'quick-btn', type: 'button', 'aria-label': t("종이비행기 보내기") });
  const micBtn = h('button', { class: 'mic-btn', type: 'button', 'aria-label': t("음성 메시지 녹음"), html: ICON.mic });
  // + 버튼: 이미지(여러 장·원본 비율) · 파일 · 설문 · 돌림판 · 제비뽑기
  const plusBtn = h('button', { class: 'plus-btn', type: 'button', 'aria-label': t("더 보내기"), 'aria-haspopup': 'menu',
    html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9.2"/><path d="M12 7.8v8.4M7.8 12h8.4"/></svg>' });
  const composerInner = h('div', { class: 'composer-inner' }, photoBtn, ta, sendBtn, micBtn, plusBtn, quickBtn);
  const recBar = h('div', { class: 'rec-bar', style: 'display:none' });
  const composer = h('div', { class: 'composer' }, composerNote, replyBar, composerInner, recBar);
  micBtn.addEventListener('click', () => startRecording());
  let quickShown = '';
  let lastEmpty = null;
  function updateQuickBtn() {
    const kind = quickOf(conv);
    const empty = !ta.value.trim();
    const changed = lastEmpty !== null && lastEmpty !== empty;
    lastEmpty = empty;
    sendBtn.style.display = empty ? 'none' : '';
    quickBtn.style.display = empty ? '' : 'none';
    micBtn.style.display = empty ? '' : 'none';
    plusBtn.style.display = empty ? '' : 'none';
    // 글자를 쓰기 시작하면 '보내기'가, 지우면 아이콘들이 통 튀어나오며 바뀌어요
    if (changed && !REDUCED()) {
      const pop = (el, i = 0) => el.animate([{ transform: 'scale(.4)', opacity: 0, filter: 'blur(4px)' }, { transform: 'scale(1)', opacity: 1, filter: 'blur(0)' }],
        { duration: 420, delay: i * 35, easing: 'cubic-bezier(.34,1.56,.64,1)', fill: 'backwards' });
      if (empty) [micBtn, plusBtn, quickBtn].forEach(pop); else pop(sendBtn);
    }
    if (quickShown !== kind) {
      quickShown = kind;
      quickBtn.replaceChildren(quickArt(kind));
      quickBtn.dataset.kind = kind;
      quickBtn.setAttribute('aria-label', tt("{0} 보내기", QUICK_KINDS[kind].name));
    }
  }
  {
    // 꾹 누르면 3단계로 커져요. 크기 비율은 보낸 메시지의 1·2·3단계 크기와 같아요.
    //  - 다음 단계 직전에 살짝 움츠렸다가 → 통 튀며 커짐 → 단계가 바뀐 게 확실히 느껴지게
    //  - 노크: 단계만큼 두드림(1·2·3번)과 울림 / 종이비행기: 뒤로 당겨지며 바람이 거세짐
    //  - 손가락에 가려도 보이게 위로 떠오르고, 위쪽 점 3개가 지금 단계를 알려 줌
    const T2 = 450, T3 = 1200, SIZE = [0, 1, 1.5, 2.06], LIFT = [0, 6, 24, 44], SHIFT = [0, 0, -6, -15];
    const levelFor = (t) => (t < T2 ? 1 : t < T3 ? 2 : 3);
    const spring = (v) => ({ x: v, v: 0 });
    const q = { s: spring(1), y: spring(0), dx: spring(0), r: spring(0) };
    let downAt = 0, raf = 0, active = false, lastF = 0, lv = 1, fx = null, pips = [], hits = [], nextWind = 0;
    const step = (o, to, k, c, dt) => { for (let i = 0; i < 4; i++) { o.v += (k * (to - o.x) - c * o.v) * dt / 4; o.x += o.v * dt / 4; } };
    const artOf = () => quickBtn.querySelector('.q-art');
    const spawn = (cls, frames, ms2, easing = 'cubic-bezier(.2,.7,.3,1)') => {
      if (!fx || REDUCED()) return;
      const el = h('i', { class: cls }); fx.prepend(el);
      const an = el.animate(frames, { duration: ms2, easing, fill: 'both' });
      an.onfinish = () => el.remove();
    };
    const at = () => `translate(${q.dx.x.toFixed(1)}px,${q.y.x.toFixed(1)}px)`;
    const ringFx = (power) => spawn('q-ring', [
      { transform: `${at()} scale(${(0.75 * q.s.x).toFixed(2)})`, opacity: 0.55 },
      { transform: `${at()} scale(${(q.s.x * (1.25 + power * 0.22)).toFixed(2)})`, opacity: 0 }], 380 + power * 70);
    const windFx = (power) => {
      const side = (Math.random() - 0.5) * 26 * q.s.x, back = 11 * q.s.x, far = back + 16 + power * 12;
      // 비행기 코는 오른쪽 위 → 바람은 왼쪽 아래로 흘러감
      const pos = (d) => `${at()} rotate(140deg) translate(${d.toFixed(1)}px,${side.toFixed(1)}px)`;
      spawn('q-wind', [
        { transform: `${pos(back)} scaleX(.2)`, opacity: 0 },
        { transform: `${pos((back + far) / 2)} scaleX(1)`, opacity: 0.75, offset: 0.4 },
        { transform: `${pos(far)} scaleX(.3)`, opacity: 0 }], 340 - power * 30, 'linear');
    };
    const enter = (n, now) => { // n단계에 들어선 순간
      lv = n; quickBtn.dataset.level = n;
      if (n > 1) pips[n - 1]?.animate([{ transform: 'scale(1)' }, { transform: 'scale(1.9)' }, { transform: 'scale(1)' }], { duration: 380, easing: 'cubic-bezier(.3,1.4,.5,1)' });
      if (quickShown === 'knock') hits = Array.from({ length: n }, (_, i) => now + i * 115);
      else if (n > 1) { q.r.v -= 160 + n * 60; ringFx(n - 1); for (let i = 0; i < n * 2; i++) windFx(n); }
      if (n > 1 && navigator.vibrate) navigator.vibrate(quickShown === 'knock' ? (n === 2 ? [14, 100, 14] : [22, 95, 22, 95, 30]) : (n === 2 ? 14 : 28));
    };
    const tick = (now) => {
      const art = artOf();
      const dt = Math.min(0.034, Math.max(0.001, (now - lastF) / 1000)); lastF = now;
      const t = Date.now() - downAt;
      let ts = 1, ty = 0, tx = 0, tr = 0, shake = 0;
      if (active) {
        const n = levelFor(t); if (n !== lv) enter(n, now);
        const from = n === 1 ? 0 : n === 2 ? T2 : T3, to = n === 1 ? T2 : n === 2 ? T3 : T3 + 900;
        const p = Math.min(1, (t - from) / (to - from));
        const dip = n < 3 && to - t < 130 ? 0.86 : 1;            // 커지기 직전 움츠림
        ts = SIZE[n] * (1 + 0.07 * p) * dip;
        ty = -LIFT[n]; tx = SHIFT[n];
        if (quickShown === 'plane') { tr = [0, 2, 6, 10][n] + p * 4; tx -= (n - 1) * 3 + p * 3; ty += (n - 1) * 2 + p * 3; } // 활시위처럼 뒤로 당김
        shake = n === 3 ? 1.5 : n === 2 ? p * 0.8 : 0;
        while (hits.length && now >= hits[0]) { hits.shift(); q.r.v += 420; q.s.v -= 2.2; ringFx(n); }
        if (quickShown === 'plane' && n > 1 && now > nextWind) { nextWind = now + (n === 3 ? 55 : 110); windFx(n); }
        pips.forEach((d, i) => d.style.setProperty('--f', i < n ? 1 : i === n ? p.toFixed(3) : 0));
      }
      if (REDUCED()) { q.s.x = ts; q.y.x = ty; q.dx.x = tx; q.r.x = 0; shake = 0; q.s.v = q.y.v = q.dx.v = q.r.v = 0; }
      else { step(q.s, ts, 460, 15, dt); step(q.y, ty, 300, 24, dt); step(q.dx, tx, 300, 26, dt); step(q.r, tr, 620, 20, dt); }
      const rot = q.r.x + Math.sin(now / 17) * shake;
      if (art) art.style.transform = `translate3d(${(q.dx.x + Math.sin(now / 13) * shake * 0.35).toFixed(2)}px,${q.y.x.toFixed(2)}px,0) rotate(${rot.toFixed(2)}deg) scale(${Math.max(0.05, q.s.x).toFixed(4)})`;
      const bar = fx?.querySelector('.q-pips');
      if (bar) bar.style.transform = `translate(${q.dx.x.toFixed(1)}px,${(q.y.x - 15 * q.s.x - 13).toFixed(1)}px)`;
      const still = !active && Math.abs(q.s.x - 1) < 0.004 && Math.abs(q.s.v) < 0.05 && Math.abs(q.y.x) < 0.2 && Math.abs(q.dx.x) < 0.2 && Math.abs(q.r.x) < 0.2 && Math.abs(q.r.v) < 3;
      if (still || !quickBtn.isConnected) { if (art) art.style.transform = ''; quickBtn.classList.remove('holding'); raf = 0; return; }
      raf = requestAnimationFrame(tick);
    };
    const stop = () => {
      active = false; hits = []; lv = 1; quickBtn.dataset.level = 1;
      const old = fx; fx = null;
      if (old) { old.classList.add('out'); setTimeout(() => old.remove(), 420); }
    };
    quickBtn.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      e.preventDefault();
      try { quickBtn.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
      quickBtn.querySelectorAll('.q-fx').forEach((x) => x.remove());
      pips = [1, 2, 3].map((n) => h('b', { class: `p${n}` }));
      fx = h('span', { class: 'q-fx', 'aria-hidden': 'true' }, h('span', { class: 'q-pips' }, ...pips));
      quickBtn.append(fx);
      active = true; downAt = Date.now(); quickBtn.classList.add('holding');
      q.s.v -= 3; // 누르는 순간 살짝 눌림
      enter(1, performance.now());
      if (!raf) { lastF = performance.now(); raf = requestAnimationFrame(tick); }
    });
    quickBtn.addEventListener('pointerup', () => {
      if (!active) return;
      const level = levelFor(Date.now() - downAt);
      const kind = quickOf(conv), art = artOf();
      if (!REDUCED() && art) {
        if (kind === 'plane') { // 당겼던 비행기가 튕겨 나가고, 새 비행기가 그 자리에 채워짐
          const go2 = art.cloneNode(true); go2.classList.add('q-launch'); quickBtn.append(go2);
          const cur = `translate(${q.dx.x}px,${q.y.x}px)`, sc = `scale(${q.s.x})`;
          go2.animate([
            { transform: `${cur} rotate(${q.r.x}deg) ${sc}`, opacity: 1 },
            { transform: `${cur} translate(${-4 * level}px,${3 * level}px) rotate(${q.r.x + 4}deg) ${sc}`, opacity: 1, offset: 0.22, easing: 'cubic-bezier(.5,0,.9,.6)' },
            { transform: `${cur} translate(${70 + level * 20}px,${-60 - level * 22}px) rotate(-6deg) ${sc}`, opacity: 0 }], { duration: 340, easing: 'ease-out', fill: 'both' }).onfinish = () => go2.remove();
          for (let i = 0; i < level * 2; i++) windFx(level);
          Object.assign(q.s, { x: 0.05, v: 0 }); Object.assign(q.y, { x: 0, v: 0 }); Object.assign(q.dx, { x: 0, v: 0 }); Object.assign(q.r, { x: -14, v: 0 });
        } else { ringFx(level + 1); q.r.v += 300 + level * 120; q.s.v -= 4 * level; } // 마지막으로 한 번 더 '쿵'
      }
      stop();
      sendQuick(kind, level);
    });
    quickBtn.addEventListener('pointercancel', stop);
    unsubs.push(() => cancelAnimationFrame(raf));
    quickBtn.addEventListener('contextmenu', (e) => e.preventDefault());
  }
  updateQuickBtn();
  let replyingTo = null;
  const quickText = (m) => (m.quick && QUICK_KINDS[m.quick] ? (m.quick === 'knock' ? `🚪 ${QUICK_KINDS.knock.labels[(m.level || 1) - 1]}` : t("✈️ 종이비행기")) : '');
  function replySnippet(m) { return m.image ? t("📷 사진") : m.audio ? t("🎤 음성 메시지") : (tPreview(extraText(m)) || quickText(m) || String(m.text || '').slice(0, 100)); } // (스토리 답장도 글자만)
  function startReply(m, { buzz = false } = {}) {
    if (editing) cancelEdit();
    replyingTo = { id: m.id, senderId: m.senderId, text: m.image ? '' : (m.audio ? tk("🎤 음성 메시지") : (extraText(m) || quickText(m) || String(m.text || '').slice(0, 100))), image: !!m.image };
    const who = m.senderId === me.uid ? t("나") : nickOf(conv, members.get(m.senderId));
    replyBar.replaceChildren(
      h('div', { class: 'rb-main' }, h('div', { class: 'rb-label' }, tt("{0}에게 답장", who)), h('div', { class: 'rb-text' }, replySnippet(m))),
      h('button', { class: 'rb-x', 'aria-label': t("답장 취소"), onclick: cancelReply }, '✕'));
    replyBar.style.display = '';
    if (buzz) haptic(); // 스와이프 답장: 짧고 작게 한 번
    ta.focus();
  }
  function cancelReply() { replyingTo = null; if (!editing) { replyBar.style.display = 'none'; replyBar.replaceChildren(); } }

  // ----- 내 메시지 수정 (인스타그램처럼: 보낸 뒤 15분 안, 글자 메시지만) -----
  let editing = null;
  function startEdit(m) {
    if (!canEditMessage(m)) { toast(t("보낸 지 15분이 지난 메시지는 수정할 수 없어요")); return; }
    replyingTo = null;
    editing = m;
    replyBar.replaceChildren(
      h('div', { class: 'rb-main' }, h('div', { class: 'rb-label' }, t("메시지 수정")), h('div', { class: 'rb-text' }, String(m.text || '').slice(0, 100))),
      h('button', { class: 'rb-x', 'aria-label': t("수정 취소"), onclick: cancelEdit }, '✕'));
    replyBar.style.display = '';
    composer.classList.add('editing');
    sendBtn.textContent = t("수정");
    ta.value = m.text || ''; autoGrow();
    if (navigator.vibrate) navigator.vibrate(8);
    ta.focus();
    try { ta.setSelectionRange(ta.value.length, ta.value.length); } catch { /* 무시 */ }
  }
  function cancelEdit() {
    editing = null;
    composer.classList.remove('editing');
    sendBtn.textContent = t("보내기");
    replyBar.style.display = 'none'; replyBar.replaceChildren();
    ta.value = ''; autoGrow();
  }
  async function saveEdit(m, text) {
    cancelEdit();
    if (text === m.text) return;
    if (!canEditMessage(m)) { toast(t("보낸 지 15분이 지난 메시지는 수정할 수 없어요")); return; }
    try {
      const b = writeBatch(db);
      b.update(doc(convRef, 'messages', m.id), { text: text.slice(0, MAX_TEXT), editedAt: serverTimestamp() });
      const cu = {};
      // 마지막 메시지면 메시지함 미리보기도 고친 글로
      if (conv && msgs.length && msgs[msgs.length - 1].id === m.id && conv.lastMessage) cu.lastMessage = { ...conv.lastMessage, text: text.slice(0, 200) };
      // 고정된 메시지면 고정 막대 글도
      if ((conv?.pins || []).some((p2) => p2.id === m.id)) cu.pins = conv.pins.map((p2) => (p2.id === m.id ? { ...p2, text: text.slice(0, 100) } : p2));
      if (Object.keys(cu).length) b.update(convRef, cu);
      await b.commit();
    } catch (e) { console.error(e); toast(authErrorText(e)); }
  }
  const autoGrow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 120) + 'px'; sendBtn.disabled = !ta.value.trim(); updateQuickBtn(); };
  ta.addEventListener('input', autoGrow);
  ta.addEventListener('input', () => { if (editing) return; if (ta.value.trim()) sendTyping(true); else sendTyping(false); });
  ta.addEventListener('blur', () => sendTyping(false));
  // 입력란을 누르면(키보드가 올라오면) 맨 아래 메시지가 보이게
  ta.addEventListener('focus', () => {
    if (distFromBottom < 120) [50, 300, 600].forEach((t) => setTimeout(scrollToBottom, t));
  });
  // 창 크기가 바뀌어도(키보드, 화면 회전) 아래쪽 기준으로 위치 유지
  const ro = new ResizeObserver(() => {
    msgBox.scrollTop = msgBox.scrollHeight - msgBox.clientHeight - distFromBottom;
  });
  ro.observe(msgBox);
  unsubs.push(() => ro.disconnect());
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && window.matchMedia('(pointer:fine)').matches) {
      e.preventDefault(); doSendText();
    }
  });
  sendBtn.addEventListener('click', doSendText);
  photoBtn.addEventListener('click', async () => {
    const file = await openCamera({ confirmLabel: t("보내기") });
    if (!file) return;
    try {
      const { url, w, h: hh } = await compressImage(file, 1280, IMAGE_LIMIT);
      await send({ image: url, w, h: hh });
    } catch (e) { console.error(e); toast(e.message || t("사진을 보내지 못했어요")); }
  });

  // =====================================================================
  //  + 메뉴: 미디어(사진·동영상) · 파일 · 약속 잡기 · 설문 · 돌림판 · 제비뽑기
  // =====================================================================
  function extraText(m) {
    if (!m) return '';
    // 저장되는 글자라 한국어 원문으로 (화면에서는 tPreview로 번역)
    if (m.file) return /^video\//.test(m.file.type || '') ? tk("🎬 동영상") : `📎 ${m.file.name || tk("파일")}`;
    if (m.poll) return tk("📊 설문: {0}", m.poll.q || '');
    if (m.wheel) return tk("🎡 돌림판: {0}", (m.wheel.o || [])[m.wheel.r] ?? '');
    if (m.lots) return `🎟️ ${m.lots.title || tk("제비뽑기")}`;
    if (m.meet) return tk("📅 약속 잡기{0}", m.meet.t ? `: ${m.meet.t}` : '');
    if (m.card) return cardPreview(m.card);
    if (m.weather) return tk("{0} 날씨: {1}", WMO(m.weather.c)[0], m.weather.place || '');
    return '';
  }
  const PLUS_IC = {
    video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><rect x="2.5" y="6" width="13" height="12" rx="3"/><path d="M15.5 10.5l6-3.5v10l-6-3.5z"/></svg>',
    img: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="1.8"/><path d="M21 16l-5-5-9 9"/></svg>',
    file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 11.5l-8.6 8.6a5.5 5.5 0 01-7.8-7.8l8.6-8.6a3.7 3.7 0 015.2 5.2l-8.6 8.6a1.8 1.8 0 01-2.6-2.6l7.9-7.9"/></svg>',
    poll: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M5 20V10M12 20V4M19 20v-7"/></svg>',
    wheel: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13" r="8"/><path d="M12 13V5M12 13l6.9 4M12 13l-6.9 4"/><path d="M10 2h4l-2 3z" fill="currentColor"/></svg>',
    meet: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/><path d="M9 14.5l2 2 4-4"/></svg>',
    lots: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16v3a2 2 0 000 4v3H4v-3a2 2 0 000-4z"/><path d="M14 7v10" stroke-dasharray="2 2"/></svg>',
  };
  function openPlusMenu() {
    const back = h('div', { class: 'sheet-back fixed plus-back' });
    const close = () => back.remove();
    back.addEventListener('click', (e) => { if (e.target === back) close(); });
    const row = (key, label, sub, fn) => h('button', { class: 'plus-item', type: 'button', onclick: () => { close(); fn(); } },
      h('span', { class: `plus-ic pi-${key}`, html: PLUS_IC[key] }),
      h('span', { class: 'plus-txt' }, h('b', {}, label), h('small', {}, sub)));
    back.append(h('div', { class: 'sheet plus-sheet', role: 'menu' },
      h('div', { class: 'plus-grip' }),
      row('img', t("미디어"), t("갤러리에서 사진·동영상 고르기"), pickMediaToSend),
      row('file', t("파일"), t("PDF·문서·압축 파일 등 (최대 10MB)"), pickFileToSend),
      row('meet', t("약속 잡기"), t("각자 되는 시간을 칠하면 모두 되는 때를 찾아 줘요"), openMeetEditor),
      row('poll', t("설문"), t("선택지를 만들어 투표 받기"), openChatPollEditor),
      row('wheel', t("돌림판"), t("항목 중 하나를 랜덤으로 뽑기"), openWheelEditor),
      row('lots', t("제비뽑기"), t("한 사람씩 뽑아서 당첨 확인"), openLotsEditor)));
    document.body.append(back);
  }
  plusBtn.addEventListener('click', openPlusMenu);
  const needConv = () => { if (conv || created) return false; toast(t("첫 메시지를 보낸 뒤에 보낼 수 있어요")); return true; };

  // 작은 입력 창 (설문·돌림판·제비뽑기 만들기)
  function formSheet(title, body, okLabel, onOk) {
    const back = h('div', { class: 'sheet-back fixed form-back' });
    const close = () => back.remove();
    back.addEventListener('click', (e) => { if (e.target === back) close(); });
    const ok = h('button', { class: 'fs-ok', type: 'button' }, okLabel);
    ok.addEventListener('click', async () => { const r = await onOk(); if (r !== false) close(); });
    back.append(h('div', { class: 'sheet form-sheet' },
      h('div', { class: 'fs-head' }, h('button', { class: 'fs-x', type: 'button', onclick: close }, t("취소")), h('div', { class: 'fs-title' }, title), ok),
      h('div', { class: 'fs-body' }, body)));
    document.body.append(back);
    return { close, ok };
  }
  // 항목 목록 입력 (+ 항목 추가 · ✕ 지우기)
  function optionList({ min, max, init, place, maxLen }) {
    const box = h('div', { class: 'fs-opts' });
    const addBtn = h('button', { class: 'fs-add', type: 'button' }, t("+ 항목 추가"));
    const refresh = () => {
      const rows = [...box.querySelectorAll('.fs-opt')];
      rows.forEach((r, i) => { r.querySelector('input').placeholder = place(i); r.querySelector('.fs-del').style.visibility = rows.length > min ? '' : 'hidden'; });
      addBtn.style.display = rows.length >= max ? 'none' : '';
    };
    const add = (v = '', focus = false) => {
      const inp = h('input', { type: 'text', maxlength: String(maxLen), value: v, enterkeyhint: 'next' });
      const r = h('div', { class: 'fs-opt' }, inp, h('button', { class: 'fs-del', type: 'button', 'aria-label': t("항목 지우기"), onclick: () => { r.remove(); refresh(); } }, '✕'));
      box.append(r); refresh(); if (focus) inp.focus();
    };
    addBtn.addEventListener('click', () => add('', true));
    init.forEach((v) => add(v));
    return { el: h('div', {}, box, addBtn), values: () => [...box.querySelectorAll('input')].map((i) => i.value.trim()).filter(Boolean) };
  }

  // ----- 미디어: 갤러리에서 사진·동영상을 한꺼번에 골라요 (사진은 미리보기 후 보내기, 영상은 하나씩) -----
  function pickMediaToSend() {
    if (needConv()) return;
    const inp = h('input', { type: 'file', accept: 'image/*,video/*', multiple: true, style: 'display:none' });
    inp.addEventListener('change', async () => {
      const files = [...(inp.files || [])]; inp.remove();
      const imgs = files.filter((f) => /^image\//.test(f.type)), vids = files.filter((f) => /^video\//.test(f.type));
      if (files.length && !imgs.length && !vids.length) { toast(t("사진이나 동영상만 고를 수 있어요")); return; }
      if (imgs.length) previewImages(imgs);
      for (const v of vids) await sendVideo(v); // 영상은 하나씩 차례로 (필요하면 변환할지 물어요)
    });
    document.body.append(inp); inp.click();
  }
  // ----- 이미지: 여러 장 · 원본 비율 -----
  const IMG_MAX_COUNT = 10;
  function previewImages(files) {
    if (files.length > IMG_MAX_COUNT) { toast(tt("한 번에 {0}장까지 보낼 수 있어요. 앞의 {1}장만 골랐어요", IMG_MAX_COUNT, IMG_MAX_COUNT)); files = files.slice(0, IMG_MAX_COUNT); }
    const urls = files.map((f) => URL.createObjectURL(f));
    const grid = h('div', { class: 'ip-grid' + (files.length === 1 ? ' one' : '') });
    let list = files.map((f, i) => ({ f, u: urls[i] }));
    const draw = () => {
      grid.replaceChildren(...list.map((it, i) => h('div', { class: 'ip-cell' }, h('img', { src: it.u, alt: '' }),
        list.length > 1 ? h('button', { class: 'ip-x', type: 'button', 'aria-label': t("빼기"), onclick: () => { list.splice(i, 1); draw(); } }, '✕') : null,
        h('span', { class: 'ip-n' }, String(i + 1)))));
      fs.ok.textContent = tt("보내기 ({0})", list.length);
    };
    const fs = formSheet(t("사진 보내기"), h('div', {}, grid, h('p', { class: 'fs-note' }, t("사진은 원래 가로·세로 비율 그대로 보내요."))), t("보내기"), async () => {
      const chosen = list.map((x) => x.f);
      setTimeout(() => urls.forEach((u) => URL.revokeObjectURL(u)), 1000);
      sendImages(chosen);
    });
    draw();
  }
  async function sendImages(files) {
    let fail = 0;
    for (const f of files) {
      try {
        const { url, w, h: hh } = await compressImage(f, 2048, IMAGE_LIMIT);
        await send({ image: url, w, h: hh });
      } catch (e) { console.error(e); fail++; }
    }
    if (fail) toast(tt("{0}장을 보내지 못했어요", fail));
  }

  // ----- 파일: 조각내서 저장 (최대 10MB) -----
  function pickFileToSend() {
    if (needConv()) return;
    const inp = h('input', { type: 'file', style: 'display:none' });
    inp.addEventListener('change', () => { const f = inp.files?.[0]; inp.remove(); if (f) sendFile(f); });
    document.body.append(inp); inp.click();
  }
  const b64 = (buf) => { let s2 = ''; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i += 0x8000) s2 += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s2); };
  async function sendFile(f) {
    if (f.size > FILE_MAX_BYTES) { toast(t("10MB보다 큰 파일은 보낼 수 없어요")); return; }
    if (!f.size) { toast(t("빈 파일은 보낼 수 없어요")); return; }
    if (!online()) { toast(t("파일과 동영상은 인터넷에 연결된 뒤에 보낼 수 있어요")); return; }
    const fid = doc(collection(convRef, 'files')).id;
    const n = Math.ceil(f.size / FILE_CHUNK);
    const meta = { id: fid, name: String(f.name || t("파일")).slice(0, 200), size: f.size, type: String(f.type || '').slice(0, 120), n };
    const tempId = 'tmpf' + Math.random().toString(36).slice(2);
    const pend = { id: tempId, senderId: me.uid, text: '', file: { ...meta, pct: 0 }, createdAt: new Date(), pending: true };
    pending.push(pend); renderMessages(true);
    try {
      for (let i = 0; i < n; i++) {
        const buf = await f.slice(i * FILE_CHUNK, Math.min(f.size, (i + 1) * FILE_CHUNK)).arrayBuffer();
        await setDoc(doc(convRef, 'files', `${fid}_${i}`), { by: me.uid, d: b64(buf) });
        pend.file.pct = Math.round((i + 1) / n * 100);
        const el = msgBox.querySelector(`[data-fid="${tempId}"] .fm-sub`); if (el) el.textContent = tt("올리는 중 {0}%", pend.file.pct);
      }
      fileCache.set(fid, f);
      pending = pending.filter((p) => p !== pend);
      await send({ ext: { data: { file: meta }, preview: `📎 ${meta.name}` } });
    } catch (e) {
      console.error(e); toast(t("파일을 보내지 못했어요"));
      pending = pending.filter((p) => p !== pend); renderMessages();
      for (let i = 0; i < n; i++) deleteDoc(doc(convRef, 'files', `${fid}_${i}`)).catch(() => {});
    }
  }
  const fileCache = new Map();
  // ----- 동영상(미디어에서 고름): 파일처럼 조각내서 올리고, 말풍선엔 첫 장면 + ▶ (누르면 그 영상 하나만 크게) -----
  async function sendVideo(f) {
    if (!/^video\//.test(f.type || '')) { toast(t("동영상 파일만 보낼 수 있어요")); return; }
    if (!online()) { toast(t("파일과 동영상은 인터넷에 연결된 뒤에 보낼 수 있어요")); return; }
    f = await prepareVideo(f); // 아이폰(HEVC)·큰 영상은 어디서나 재생되는 MP4로 바꿔요
    if (!f) return;
    const fid = doc(collection(convRef, 'files')).id;
    const n = Math.ceil(f.size / FILE_CHUNK);
    const tempId = 'tmpv' + Math.random().toString(36).slice(2);
    const pend = { id: tempId, senderId: me.uid, text: '', file: { id: fid, name: f.name || t("동영상"), size: f.size, type: f.type, n, pct: 0 }, createdAt: new Date(), pending: true };
    pending.push(pend); renderMessages(true);
    try {
      const vm = await videoMeta(f);
      await uploadChunks(collection(convRef, 'files'), fid, f, (pct) => {
        pend.file.pct = pct;
        const el = msgBox.querySelector(`[data-fid="${tempId}"] .fm-sub`); if (el) el.textContent = tt("올리는 중 {0}%", pct);
      });
      videoBlobCache.set(fid, f);
      pending = pending.filter((p) => p !== pend);
      const meta = { id: fid, name: String(f.name || t("동영상")).slice(0, 200), size: f.size, type: String(f.type).slice(0, 120), n,
        dur: Math.round((vm.dur || 0) * 10) / 10, w: vm.w || 0, h: vm.h || 0, ...(vm.thumb ? { thumb: vm.thumb } : {}) };
      await send({ ext: { data: { file: meta }, preview: tk("🎬 동영상") } });
    } catch (e) {
      console.error(e); toast(t("영상을 보내지 못했어요"));
      pending = pending.filter((p) => p !== pend); renderMessages();
      for (let i = 0; i < n; i++) deleteDoc(doc(convRef, 'files', `${fid}_${i}`)).catch(() => {});
    }
  }
  function videoBubble(m) {
    const f = m.file || {};
    const t = videoThumb(f, () => openVideoViewer(f, () => loadChunks(collection(convRef, 'files'), f.id, f.n, f.type)));
    return h('div', { class: 'bubble video-msg' }, t);
  }
  const fmtSize = (b) => b < 1024 ? `${b}B` : b < 1048576 ? `${(b / 1024).toFixed(b < 10240 ? 1 : 0)}KB` : `${(b / 1048576).toFixed(1)}MB`;
  const extOf = (name) => { const m2 = /\.([A-Za-z0-9]{1,6})$/.exec(name || ''); return m2 ? m2[1].toUpperCase() : 'FILE'; };
  async function downloadChatFile(m) {
    const f = m.file; if (!f || !f.id) return;
    let blob = fileCache.get(f.id);
    try {
      if (!blob) {
        toast(t("파일을 받는 중이에요…"));
        const parts = await Promise.all(Array.from({ length: Math.min(FILE_MAX_CHUNKS, f.n || 0) }, (_, i) => getDoc(doc(convRef, 'files', `${f.id}_${i}`))));
        if (parts.some((p) => !p.exists())) throw new Error('missing');
        const bytes = parts.map((p) => { const bin = atob(p.data().d || ''); const a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return a; });
        blob = new Blob(bytes, { type: f.type || 'application/octet-stream' });
        fileCache.set(f.id, blob);
      }
      const file = new File([blob], f.name || 'file', { type: f.type || blob.type || 'application/octet-stream' });
      const touch = window.matchMedia('(pointer: coarse)').matches;
      if (touch && navigator.canShare?.({ files: [file] })) {
        try { await navigator.share({ files: [file] }); return; } catch (e) { if (e?.name === 'AbortError') return; }
      }
      const url = URL.createObjectURL(file);
      const a = h('a', { href: url, download: f.name || 'file', style: 'display:none' });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 8000);
      toast(t("파일을 저장했어요"));
    } catch (e) { console.error(e); toast(e?.message === 'missing' ? t("파일이 지워졌거나 아직 다 올라가지 않았어요") : t("파일을 받지 못했어요")); }
  }
  function fileBubble(m) {
    const f = m.file || {};
    const sub = m.pending ? tt("올리는 중 {0}%", f.pct || 0) : `${fmtSize(f.size || 0)} · ${extOf(f.name)}`;
    const ext = extOf(f.name);
    const b = h('div', { class: 'bubble file-msg', 'data-fid': m.id, role: 'button', tabindex: '0', 'aria-label': tt("파일 {0} 받기", f.name || '') },
      h('span', { class: 'fm-ic' + (ext.length > 4 ? ' long' : '') }, ext),
      h('span', { class: 'fm-txt' }, h('b', { class: 'fm-name' }, f.name || t("파일")), h('small', { class: 'fm-sub' }, sub)),
      m.pending ? null : h('span', { class: 'fm-dl', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>' }));
    if (!m.pending) b.addEventListener('click', () => downloadChatFile(m));
    return b;
  }

  // 말풍선 안 버튼은 말풍선 동작(꾹 누르기·두 번 톡톡·밀어서 답장)과 겹치지 않게
  const own = (el) => { el.addEventListener('pointerdown', (e) => e.stopPropagation()); return el; };
  const whoName = (uid) => uid === me.uid ? t("나") : nickOf(conv, members.get(uid));

  // ----- 설문 -----
  function openChatPollEditor() {
    if (needConv()) return;
    const q = h('input', { class: 'fs-q', type: 'text', maxlength: '100', placeholder: t("질문을 적어 주세요") });
    const opts = optionList({ min: 2, max: 6, init: ['', ''], place: (i) => tt("선택지 {0}", i + 1), maxLen: 40 });
    const multi = h('input', { type: 'checkbox' });
    const fs = formSheet(t("설문 만들기"), h('div', {}, q, opts.el,
      h('label', { class: 'fs-check' }, multi, h('span', {}, t("여러 개 고를 수 있게")))), t("보내기"), () => {
      const qq = q.value.trim(), o = opts.values();
      if (!qq) { toast(t("질문을 적어 주세요")); q.focus(); return false; }
      if (o.length < 2) { toast(t("선택지를 2개 이상 적어 주세요")); return false; }
      if (new Set(o).size !== o.length) { toast(t("같은 선택지가 있어요")); return false; }
      const poll = { q: qq, o: o.slice(0, 6), multi: !!multi.checked };
      send({ ext: { data: { poll }, preview: tk("📊 설문: {0}", qq) } }).catch((e) => { console.error(e); toast(t("설문을 보내지 못했어요")); });
    });
    setTimeout(() => q.focus(), 250);
    return fs;
  }
  function chatPollBubble(m) {
    const p = m.poll || {}, o = p.o || [], votes = m.votes || {};
    const counts = o.map(() => 0); let people = 0;
    for (const v of Object.values(votes)) { if (Array.isArray(v) && v.length) { people++; v.forEach((i) => { if (counts[i] != null) counts[i]++; }); } }
    const mineV = Array.isArray(votes[me.uid]) ? votes[me.uid] : [];
    const voted = mineV.length > 0;
    const max = Math.max(1, ...counts);
    const vote = async (i) => {
      if (m.pending) return;
      let next = p.multi ? (mineV.includes(i) ? mineV.filter((x) => x !== i) : [...mineV, i].sort()) : (mineV.includes(i) ? [] : [i]);
      try { await updateDoc(doc(convRef, 'messages', m.id), { [`votes.${me.uid}`]: next.length ? next : deleteField() }); }
      catch (e) { console.error(e); toast(t("투표하지 못했어요")); }
    };
    const rows = o.map((t, i) => {
      const pct = people ? Math.round(counts[i] / people * 100) : 0;
      return own(h('button', { class: 'cp-opt' + (mineV.includes(i) ? ' on' : '') + (counts[i] === max && voted && counts[i] ? ' top' : ''), type: 'button', onclick: () => vote(i) },
        h('span', { class: 'cp-bar', style: `width:${voted ? pct : 0}%` }),
        h('span', { class: 'cp-chk' }, mineV.includes(i) ? '✓' : ''),
        h('span', { class: 'cp-t' }, t),
        voted ? h('span', { class: 'cp-c' }, `${counts[i]}`) : null));
    });
    const foot = own(h('button', { class: 'cp-foot', type: 'button', onclick: () => showPollVoters(m) },
      people ? tt("{0}명 참여 · 누가 골랐는지 보기", people) : t("아직 아무도 투표하지 않았어요")));
    return h('div', { class: 'bubble rich cpoll' },
      h('div', { class: 'rc-kind' }, t("📊 설문"), p.multi ? h('span', { class: 'rc-tag' }, t("여러 개 선택")) : null),
      h('div', { class: 'rc-title' }, p.q || ''), ...rows, foot);
  }
  function showPollVoters(m) {
    const p = m.poll || {}, votes = m.votes || {};
    const list = h('div', { class: 'sheet-list pv-sheet' });
    (p.o || []).forEach((t, i) => {
      const who = Object.entries(votes).filter(([, v]) => Array.isArray(v) && v.includes(i)).map(([u]) => u);
      list.append(h('div', { class: 'pvs-opt' }, h('b', {}, t), h('span', {}, tt("{0}명", who.length))));
      who.forEach((u) => list.append(h('div', { class: 'row' }, avatar(members.get(u) || { uid: u }, 32), h('div', { class: 'main' }, h('div', { class: 'l1' }, whoName(u))))));
    });
    const back = h('div', { class: 'sheet-back fixed', onclick: (e) => { if (e.target === back) back.remove(); } },
      h('div', { class: 'sheet' }, h('div', { class: 'sheet-title' }, p.q || t("설문")), list));
    document.body.append(back);
  }

  // ----- 약속 잡기: 각자 되는 날·시간을 칠하면 모두 되는 때를 찾아 줘요 -----
  //  meet = { t: 제목, days: ['2026-12-24', ...] (최대 14일), from: 시작 시, to: 끝 시 (1시간 칸) }
  //  avail = { uid: [칸 번호...] }  칸 번호 = 날짜순번 * 24 + 시
  const MEET_WD = [t("일"), t("월"), t("화"), t("수"), t("목"), t("금"), t("토")];
  const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const meetDay = (s) => { const [y, mo, d] = s.split('-').map(Number); return new Date(y, mo - 1, d); };
  const meetDayLabel = (s) => { const d = meetDay(s); return `${d.getMonth() + 1}/${d.getDate()}(${MEET_WD[d.getDay()]})`; };
  const hourLabel = (hh) => tt("{0} {1}시", hh < 12 ? t("오전") : t("오후"), hh % 12 || 12);
  // '오후 6~8시', '오전 11시~오후 2시', '오후 10시~밤 12시'
  const rangeLabel = (a, b) => { const ap = (x) => (x < 12 ? t("오전") : t("오후")), hh = (x) => x % 12 || 12; if (b === 24) return tt("{0}~밤 12시", hourLabel(a)); return ap(a) === ap(b) ? tt("{0} {1}~{2}시", ap(a), hh(a), hh(b)) : `${hourLabel(a)}~${hourLabel(b)}`; };
  function openMeetEditor() {
    if (needConv()) return;
    const title = h('input', { class: 'fs-q', type: 'text', maxlength: '40', placeholder: t("무슨 약속인가요? (예: 이번 주 저녁)") });
    const picked = new Set();
    const today = new Date(); today.setHours(0, 0, 0, 0);
    let vy = today.getFullYear(), vm = today.getMonth();
    const cal = h('div', { class: 'mt-cal' });
    const info = h('div', { class: 'fs-note' });
    const fromSel = h('select', { class: 'field mt-sel' }, Array.from({ length: 24 }, (_, i) => h('option', { value: i }, hourLabel(i))));
    const toSel = h('select', { class: 'field mt-sel' }, Array.from({ length: 24 }, (_, i) => h('option', { value: i + 1 }, i + 1 === 24 ? t("밤 12시") : hourLabel(i + 1))));
    fromSel.value = '10'; toSel.value = '22';
    const drawCal = () => {
      const first = new Date(vy, vm, 1).getDay(), n = new Date(vy, vm + 1, 0).getDate();
      const cells = MEET_WD.map((w, i) => h('div', { class: 'mt-h' + (i === 0 ? ' sun' : i === 6 ? ' sat' : '') }, w));
      for (let i = 0; i < first; i++) cells.push(h('div', {}));
      for (let d = 1; d <= n; d++) {
        const dt = new Date(vy, vm, d), k = ymd(dt), past = dt < today;
        cells.push(h('button', { type: 'button', class: 'mt-d' + (picked.has(k) ? ' on' : '') + (past ? ' past' : '') + (dt.getDay() === 0 ? ' sun' : dt.getDay() === 6 ? ' sat' : ''), disabled: past,
          onclick: () => { if (picked.has(k)) picked.delete(k); else if (picked.size >= 14) { toast(t("날짜는 14일까지 고를 수 있어요")); return; } else picked.add(k); drawCal(); } }, String(d)));
      }
      cal.replaceChildren(
        h('div', { class: 'mt-nav' },
          h('button', { type: 'button', onclick: () => { if (--vm < 0) { vm = 11; vy--; } drawCal(); } }, '‹'),
          h('b', {}, tt("{0}년 {1}월", vy, vm + 1)),
          h('button', { type: 'button', onclick: () => { if (++vm > 11) { vm = 0; vy++; } drawCal(); } }, '›')),
        h('div', { class: 'mt-grid' }, cells));
      info.textContent = picked.size ? tt("{0}일 골랐어요", picked.size) : t("후보 날짜를 눌러 골라 주세요 (최대 14일)");
    };
    drawCal();
    formSheet(t("약속 잡기"), h('div', {}, title,
      h('div', { class: 'fs-label' }, t("후보 날짜")), cal, info,
      h('div', { class: 'fs-label' }, t("시간대")), h('div', { class: 'mt-trow' }, fromSel, h('span', {}, '~'), toSel),
      h('p', { class: 'fs-note' }, t("보내면 각자 되는 시간을 칠하고, 모두 되는 때를 자동으로 찾아 줘요."))), t("보내기"), async () => {
      const from = +fromSel.value, to = +toSel.value;
      if (!picked.size) { toast(t("후보 날짜를 골라 주세요")); return false; }
      if (to <= from) { toast(t("끝나는 시간이 시작보다 늦어야 해요")); return false; }
      const meet = { t: title.value.trim().slice(0, 40), days: [...picked].sort(), from, to };
      send({ ext: { data: { meet }, preview: tk("📅 약속 잡기{0}", meet.t ? `: ${meet.t}` : '') } }).catch((e) => { console.error(e); toast(t("약속 잡기를 보내지 못했어요")); });
    });
  }
  // 모두(가장 많은 사람)가 되는 시간을 이어진 덩어리로 찾아요
  function meetBest(m) {
    const p = m.meet || {}, av = m.avail || {};
    const people = Object.entries(av).filter(([, v]) => Array.isArray(v) && v.length);
    const cnt = new Map();
    people.forEach(([, v]) => v.forEach((s) => cnt.set(s, (cnt.get(s) || 0) + 1)));
    const max = Math.max(0, ...cnt.values());
    if (!max) return { people: people.length, max: 0, runs: [], cnt };
    const runs = [];
    (p.days || []).forEach((day, di) => {
      let start = null;
      for (let hh = p.from; hh <= p.to; hh++) {
        const ok = hh < p.to && cnt.get(di * 24 + hh) === max;
        if (ok && start === null) start = hh;
        if (!ok && start !== null) { runs.push({ day, di, from: start, to: hh }); start = null; }
      }
    });
    runs.sort((a, b) => (b.to - b.from) - (a.to - a.from) || a.di - b.di || a.from - b.from);
    return { people: people.length, max, runs, cnt };
  }
  const meetWho = (m, run) => Object.entries(m.avail || {}).filter(([, v]) => Array.isArray(v) && v.includes(run.di * 24 + run.from)).map(([u]) => u);
  function meetBubble(m) {
    const p = m.meet || {};
    const total = (conv?.members || []).length || 2;
    const best = meetBest(m);
    const mine = Array.isArray(m.avail?.[me.uid]) && m.avail[me.uid].length > 0;
    const days = p.days || [];
    const range = days.length ? `${meetDayLabel(days[0])}${days.length > 1 ? tt(" ~ {0} 중 {1}일", meetDayLabel(days[days.length - 1]), days.length) : ''} · ${rangeLabel(p.from, p.to)}` : '';
    let result;
    if (!best.people) result = h('div', { class: 'mt-res none' }, t("아직 아무도 시간을 표시하지 않았어요"));
    else if (!best.runs.length) result = h('div', { class: 'mt-res none' }, t("겹치는 시간이 없어요"));
    else {
      const r = best.runs[0], all = best.max >= total;
      const wx = wxDay(r.day);
      result = h('div', { class: 'mt-res' + (all ? ' all' : '') },
        h('small', {}, all ? t("🎉 모두 되는 시간") : tt("가장 많이 되는 시간 ({0}/{1}명)", best.max, total)),
        h('b', {}, `${meetDayLabel(r.day)} ${rangeLabel(r.from, r.to)}`),
        wx ? h('span', { class: 'mt-wx' }, `${WMO(wx.c)[0]} ${WMO(wx.c)[1]} · ${wx.hi}°/${wx.lo}°${wx.p >= 30 ? ` · ☔ ${wx.p}%` : ''}`) : '',
        best.runs.length > 1 ? h('span', {}, tt("다른 후보 {0}개 더", best.runs.length - 1)) : '');
    }
    return h('div', { class: 'bubble rich cmeet' },
      h('div', { class: 'rc-kind' }, t("📅 약속 잡기")),
      h('div', { class: 'rc-title' }, p.t || t("언제 만날까요?")),
      h('div', { class: 'mt-range' }, range),
      result,
      own(h('button', { class: 'mt-go' + (mine ? '' : ' primary'), type: 'button', onclick: () => openMeetPicker(m) }, mine ? t("내 시간 고치기 · 자세히 보기") : t("내가 되는 시간 표시하기"))),
      h('div', { class: 'mt-foot' }, tt("{0}/{1}명 표시함", best.people, total)));
  }
  // 칸 칠하기: 날짜(가로) × 시간(세로). 다른 사람 표시는 초록 진하기로, 내 칸은 체크
  function openMeetPicker(m) {
    const p = m.meet || {}, days = p.days || [];
    const total = (conv?.members || []).length || 2;
    const mineSet = new Set(Array.isArray(m.avail?.[me.uid]) ? m.avail[me.uid] : []);
    const others = new Map();
    Object.entries(m.avail || {}).forEach(([u, v]) => { if (u !== me.uid && Array.isArray(v)) v.forEach((s) => others.set(s, (others.get(s) || 0) + 1)); });
    const back = h('div', { class: 'sheet-back fixed mt-back' });
    const close = () => back.remove();
    back.addEventListener('click', (e) => { if (e.target === back) close(); });
    const grid = h('div', { class: 'mt-pick', style: `grid-template-columns: 54px repeat(${days.length}, minmax(44px, 1fr))` });
    const cells = new Map();
    const paint = (slot) => {
      const c = cells.get(slot); if (!c) return;
      const n = (others.get(slot) || 0) + (mineSet.has(slot) ? 1 : 0);
      c.classList.toggle('me', mineSet.has(slot));
      c.style.setProperty('--a', String(n / total));
      c.textContent = n ? String(n) : '';
      c.classList.toggle('all', n >= total);
    };
    grid.append(h('div', { class: 'mt-corner' }));
    // 날짜 머리칸에 그날 날씨(예보가 있는 16일 안쪽만)
    const wxCells = [];
    const paintWx = () => wxCells.forEach(([el, d]) => { const w = wxDay(d); el.textContent = w ? `${WMO(w.c)[0]} ${w.hi}°/${w.lo}°` : ''; el.title = w ? WMO(w.c)[1] : ''; });
    days.forEach((d) => { const wEl = h('small', { class: 'mt-colwx' }); wxCells.push([wEl, d]); grid.append(h('div', { class: 'mt-col' }, meetDayLabel(d), wEl)); });
    paintWx();
    for (let hh = p.from; hh < p.to; hh++) {
      grid.append(h('div', { class: 'mt-row' }, hourLabel(hh)));
      days.forEach((_, di) => { const slot = di * 24 + hh; const c = h('div', { class: 'mt-cell', 'data-s': slot }); cells.set(slot, c); grid.append(c); paint(slot); });
    }
    let paintHook = paint;
    // 눌러서 하나씩, 또는 끌어서 여러 칸 칠하기
    let dragMode = null;
    const at = (e) => { const t = document.elementFromPoint(e.clientX, e.clientY); return t?.classList?.contains('mt-cell') ? +t.dataset.s : null; };
    grid.addEventListener('pointerdown', (e) => {
      const s = at(e); if (s === null) return;
      e.preventDefault(); grid.setPointerCapture?.(e.pointerId);
      dragMode = !mineSet.has(s);
      dragMode ? mineSet.add(s) : mineSet.delete(s); paintHook(s);
    });
    grid.addEventListener('pointermove', (e) => {
      if (dragMode === null) return;
      const s = at(e); if (s === null) return;
      if (dragMode && !mineSet.has(s)) { mineSet.add(s); paintHook(s); } else if (!dragMode && mineSet.has(s)) { mineSet.delete(s); paintHook(s); }
    });
    const end = () => { dragMode = null; };
    grid.addEventListener('pointerup', end); grid.addEventListener('pointercancel', end);
    // 칠할 때마다 후보 시간을 바로 다시 계산해요
    const cands = h('div', { class: 'mt-cands' });
    const drawCands = () => {
      const m2 = { ...m, avail: { ...(m.avail || {}), [me.uid]: [...mineSet] } };
      const best = meetBest(m2);
      cands.replaceChildren(...(best.runs.length ? [h('div', { class: 'mt-cands-h' }, best.max >= total ? t("🎉 모두 되는 시간") : tt("가장 많이 되는 시간 ({0}/{1}명)", best.max, total)),
        ...best.runs.slice(0, 5).map((r) => h('div', { class: 'mt-cand' },
          h('b', {}, `${meetDayLabel(r.day)} ${rangeLabel(r.from, r.to)}`, (() => { const w = wxDay(r.day); return w ? h('i', { class: 'mt-wx' }, ` ${WMO(w.c)[0]} ${w.hi}°/${w.lo}°`) : ''; })()),
          h('span', {}, meetWho(m2, r).map((u) => whoName(u)).join(', '))))] : [h('div', { class: 'mt-cands-h none' }, t("아직 겹치는 시간이 없어요"))]));
    };
    const _paint = paint;
    let candT = 0;
    paintHook = (slot) => { _paint(slot); clearTimeout(candT); candT = setTimeout(drawCands, 80); };
    const save = h('button', { class: 'btn primary block', type: 'button' }, t("저장"));
    save.addEventListener('click', async () => {
      save.disabled = true;
      try {
        const v = [...mineSet].sort((a, b) => a - b);
        await updateDoc(doc(convRef, 'messages', m.id), { [`avail.${me.uid}`]: v.length ? v : deleteField() });
        toast(t("내 시간을 저장했어요")); close();
      } catch (e) { console.error(e); toast(t("저장하지 못했어요")); save.disabled = false; }
    });
    // 아직 날씨 예보를 안 받아 왔으면, 눌러서 받아 오기 (위치 권한은 이때만 물어봐요)
    const anyWx = () => days.some((d) => wxDay(d));
    const wxBtn = h('button', { class: 'mt-wxbtn', type: 'button', onclick: async () => {
      wxBtn.disabled = true; wxBtn.textContent = t("날씨를 불러오는 중...");
      try { await wxFetch(); paintWx(); drawCands(); wxBtn.remove(); if (!anyWx()) toast(t("고른 날짜는 아직 날씨 예보가 없어요 (16일 뒤까지만 볼 수 있어요)")); }
      catch { wxBtn.disabled = false; wxBtn.textContent = t("🌤️ 날씨 함께 보기"); toast(t("날씨를 불러오지 못했어요")); }
    } }, t("🌤️ 날씨 함께 보기"));
    back.append(h('div', { class: 'sheet mt-sheet' },
      h('div', { class: 'qa-sheet-t' }, p.t || t("언제 만날까요?")),
      h('div', { class: 'qa-sheet-s' }, t("되는 칸을 누르거나 끌어서 칠해 주세요. 숫자는 그 시간에 되는 사람 수예요.")),
      anyWx() ? '' : wxBtn,
      h('div', { class: 'mt-scroll' }, grid),
      cands,
      save));
    document.body.append(back);
    drawCands();
  }

  // ----- 돌림판 -----
  const WHEEL_COLORS = ['#f472b6', '#60a5fa', '#facc15', '#34d399', '#a78bfa', '#fb923c', '#22d3ee', '#f87171', '#a3e635', '#e879f9', '#38bdf8', '#fbbf24'];
  function openWheelEditor() {
    if (needConv()) return;
    const title = h('input', { class: 'fs-q', type: 'text', maxlength: '40', placeholder: t("무엇을 정할까요? (예: 오늘 점심)") });
    const opts = optionList({ min: 2, max: 12, init: ['', '', ''], place: (i) => tt("항목 {0}", i + 1), maxLen: 20 });
    formSheet(t("돌림판 만들기"), h('div', {}, title, opts.el, h('p', { class: 'fs-note' }, t("보내면 바로 돌아가고, 모두에게 같은 결과가 보여요."))), t("돌리기"), () => {
      const o = opts.values();
      if (o.length < 2) { toast(t("항목을 2개 이상 적어 주세요")); return false; }
      const r = crypto.getRandomValues(new Uint32Array(1))[0] % o.length;
      const wheel = { t: title.value.trim().slice(0, 40), o: o.slice(0, 12), r };
      send({ ext: { data: { wheel }, preview: tk("🎡 돌림판{0}: {1}", wheel.t ? ` (${wheel.t})` : '', o[r]) } }).catch((e) => { console.error(e); toast(t("돌림판을 보내지 못했어요")); });
    });
  }
  const WHEEL_SPIN_MS = 4200;
  const wheelSpin = new Map(); // 돌림판 id → 돌기 시작한 시각 (화면이 다시 그려져도 돌던 자리에서 이어가려고)
  const wheelDone = new Set(); // 이미 다 돌고 결과를 보여 준 돌림판
  function wheelBubble(m) {
    const w = m.wheel || {}, o = w.o || [], n = Math.max(1, o.length), seg = 360 / n;
    const grad = o.map((_, i) => `${WHEEL_COLORS[i % WHEEL_COLORS.length]} ${i * seg}deg ${(i + 1) * seg}deg`).join(',');
    const disc = h('div', { class: 'wh-disc', style: `background:conic-gradient(${grad})` },
      ...o.map((t, i) => h('span', { class: 'wh-lbl', style: `transform:rotate(${(i + 0.5) * seg - 90}deg)` }, h('i', {}, t))));
    const final = 360 * 6 - (((w.r ?? 0) + 0.5) * seg);
    const resText = `🎉 ${o[w.r] ?? ''}`;
    const result = h('div', { class: 'wh-res' }, resText);
    if (!m.pending) result.dataset.wid = m.id;
    // 새로 온(보낸 지 20초 안) 돌림판은 처음 한 번만 돌아가요
    if (!m.pending && !wheelSpin.has(m.id) && !wheelDone.has(m.id) && (Date.now() - ms(m.createdAt) < 20000)) wheelSpin.set(m.id, Date.now());
    const elapsed = wheelSpin.has(m.id) ? Date.now() - wheelSpin.get(m.id) : Infinity;
    const finish = () => {
      wheelSpin.delete(m.id); wheelDone.add(m.id);
      document.querySelectorAll(`.wh-res[data-wid="${m.id}"]`).forEach((r) => { r.classList.remove('wait'); r.textContent = resText; });
      if (navigator.vibrate) navigator.vibrate(30);
    };
    if (m.pending) { disc.style.transform = 'rotate(0deg)'; result.textContent = t("돌리는 중…"); result.classList.add('wait'); }
    else if (elapsed < WHEEL_SPIN_MS) {
      // 화면이 다시 그려져도 지금까지 돈 만큼 건너뛰고 이어서 돌아요
      disc.style.setProperty('--wh-final', `${final}deg`);
      disc.style.animation = `whSpin ${WHEEL_SPIN_MS}ms cubic-bezier(.12,.72,.12,1) both`;
      disc.style.animationDelay = `-${elapsed}ms`;
      result.classList.add('wait'); result.textContent = t("두구두구…");
      if (!wheelSpin.get(`t:${m.id}`)) { wheelSpin.set(`t:${m.id}`, 1); setTimeout(() => { wheelSpin.delete(`t:${m.id}`); finish(); }, WHEEL_SPIN_MS - elapsed + 30); }
    } else { wheelDone.add(m.id); disc.style.transform = `rotate(${final}deg)`; }
    return h('div', { class: 'bubble rich wheel' },
      h('div', { class: 'rc-kind' }, t("🎡 돌림판")), w.t ? h('div', { class: 'rc-title' }, w.t) : null,
      h('div', { class: 'wh-wrap' }, h('div', { class: 'wh-ptr' }), disc, h('div', { class: 'wh-hub' })), result);
  }

  // ----- 제비뽑기 -----
  function openLotsEditor() {
    if (needConv()) return;
    const title = h('input', { class: 'fs-q', type: 'text', maxlength: '40', placeholder: t("제목 (예: 설거지 당번)") });
    const memberN = Math.max(2, Math.min(20, members.size || 2));
    let total = memberN, wins = 1;
    const tv = h('b', {}, String(total)), wv = h('b', {}, String(wins));
    const sync = () => { if (wins > total - 1) wins = total - 1; tv.textContent = total; wv.textContent = wins; };
    const step = (label, get, set, min, max, val) => h('div', { class: 'fs-step' }, h('span', {}, label),
      h('div', { class: 'fs-stepper' }, h('button', { type: 'button', onclick: () => { set(Math.max(min(), get() - 1)); sync(); } }, '−'), val,
        h('button', { type: 'button', onclick: () => { set(Math.min(max(), get() + 1)); sync(); } }, '+')));
    const winTxt = h('input', { type: 'text', maxlength: '20', value: t("당첨"), placeholder: t("당첨") });
    const loseTxt = h('input', { type: 'text', maxlength: '20', value: t("꽝"), placeholder: t("꽝") });
    formSheet(t("제비뽑기 만들기"), h('div', {}, title,
      step(t("제비 수"), () => total, (v) => { total = v; }, () => 2, () => 20, tv),
      step(t("당첨 수"), () => wins, (v) => { wins = v; }, () => 1, () => total - 1, wv),
      h('div', { class: 'fs-pair' }, h('label', {}, h('span', {}, t("당첨 제비 글자")), winTxt), h('label', {}, h('span', {}, t("나머지 제비 글자")), loseTxt)),
      h('p', { class: 'fs-note' }, t("한 사람당 한 장씩 뽑을 수 있어요. 뽑기 전에는 무엇이 들었는지 안 보여요."))), t("보내기"), () => {
      const win = winTxt.value.trim() || t("당첨"), lose = loseTxt.value.trim() || t("꽝");
      const out = Array.from({ length: total }, (_, i) => (i < wins ? win : lose));
      for (let i = out.length - 1; i > 0; i--) { const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1); [out[i], out[j]] = [out[j], out[i]]; }
      const lots = { title: title.value.trim().slice(0, 40), out, win };
      send({ ext: { data: { lots }, preview: `🎟️ ${lots.title || tk("제비뽑기")}` } }).catch((e) => { console.error(e); toast(t("제비뽑기를 보내지 못했어요")); });
    });
  }
  function lotsBubble(m) {
    const L = m.lots || {}, out = L.out || [], draws = m.draws || {};
    const byTicket = new Map(Object.entries(draws).map(([u, i]) => [i, u]));
    const mineT = draws[me.uid];
    const done = Object.keys(draws).length;
    const draw = async (i) => {
      if (m.pending || mineT != null || byTicket.has(i)) return;
      try { await updateDoc(doc(convRef, 'messages', m.id), { [`draws.${me.uid}`]: i }); if (navigator.vibrate) navigator.vibrate(20); }
      catch (e) { console.error(e); toast(t("이미 누가 뽑았어요. 다른 제비를 골라 주세요")); }
    };
    const cells = out.map((t, i) => {
      const u = byTicket.get(i);
      if (u == null) return own(h('button', { class: 'lt-cell' + (mineT == null ? ' can' : ''), type: 'button', disabled: mineT != null || m.pending, onclick: () => draw(i), 'aria-label': tt("{0}번 제비 뽑기", i + 1) },
        h('span', { class: 'lt-num' }, String(i + 1)), h('span', { class: 'lt-q' }, '?')));
      const isWin = t === L.win;
      return h('div', { class: 'lt-cell open' + (isWin ? ' win' : '') + (u === me.uid ? ' me' : '') },
        h('span', { class: 'lt-res' }, t), h('span', { class: 'lt-who' }, whoName(u)));
    });
    const myRes = mineT != null ? out[mineT] : null;
    return h('div', { class: 'bubble rich lots' },
      h('div', { class: 'rc-kind' }, t("🎟️ 제비뽑기")), L.title ? h('div', { class: 'rc-title' }, L.title) : null,
      h('div', { class: 'lt-grid' + (out.length > 9 ? ' small' : '') }, ...cells),
      h('div', { class: 'lt-foot' }, myRes != null ? (myRes === L.win ? tt("🎉 내 결과: {0}", myRes) : tt("내 결과: {0}", myRes)) : (m.pending ? t("보내는 중…") : t("제비를 하나 골라 뽑아 보세요")),
        h('span', {}, tt(" · {0}/{1}명 뽑음", done, out.length))));
  }


  function doSendText() {
    const text = ta.value.trim();
    if (!text) return;
    if (editing) { saveEdit(editing, text); return; }
    flipPre = flipCapture();
    if (!emojiOnlyCount(text)) { const c = composerInner.getBoundingClientRect(), x = ta.getBoundingClientRect().left - 8; flyFrom = { left: x, right: c.right, bottom: c.bottom, height: c.height, width: c.right - x }; }
    ta.value = ''; autoGrow();
    sendTyping(false);
    send({ text }).catch((e) => { console.error(e); toast(t("메시지를 보내지 못했어요")); ta.value = text; autoGrow(); });
    ta.focus();
  }

  // ----- 왼쪽으로 밀어 보낸 시간 보기 (인스타그램처럼) -----
  //  - 화면에 보이는 줄만 움직여서 가볍게 (메시지가 많아도 끊기지 않게)
  //  - 밀고 있는 도중에 화면이 다시 그려져도 그대로 유지
  //  - 내 말풍선을 잡고 더 길게 밀면 그 메시지에 답장
  const SWIPE_MAX = 72, REPLY_FROM = 120, REPLY_AT = 175;
  const sw = { on: false, x: 0, rows: [], raf: 0, mine: null, mineCol: null, arrow: null, extra: 0 };
  function swipeRows() {
    const top = msgBox.getBoundingClientRect().top - 200, bottom = top + msgBox.clientHeight + 400;
    const out = [];
    for (const r of msgBox.children) {
      if (!r.classList.contains('msg')) continue;
      const b = r.getBoundingClientRect();
      if (b.bottom >= top && b.top <= bottom) out.push(r);
    }
    return out;
  }
  function paintSwipe() {
    sw.raf = 0;
    const p = Math.min(1, -sw.x / SWIPE_MAX);
    const t = sw.x ? `translate3d(${sw.x}px,0,0)` : '';
    for (const r of sw.rows) {
      r.style.transform = t;
      const tm = r.querySelector(':scope > .msg-time');
      if (tm) tm.style.opacity = String(p);
    }
    if (sw.mineCol) sw.mineCol.style.transform = sw.extra ? `translate3d(${-sw.extra}px,0,0)` : '';
    if (sw.arrow) {
      const p2 = Math.min(1, sw.extra / (REPLY_AT - REPLY_FROM) / 0.7);
      sw.arrow.style.opacity = String(p2);
      sw.arrow.style.transform = `translateY(-50%) scale(${0.5 + p2 * 0.5})`;
    }
  }
  const schedulePaint = () => { if (!sw.raf) sw.raf = requestAnimationFrame(paintSwipe); };
  // 다시 그려진 뒤 호출: 새로 생긴 줄에도 같은 위치 적용
  function reapplySwipe() { if (sw.on && sw.x) { sw.rows = swipeRows(); paintSwipe(); } }
  {
    let sx = 0, sy = 0, horiz = null, pid = null, startRow = null;
    msgBox.addEventListener('pointerdown', (e) => {
      if (e.button > 0 || sw.on) return;
      // 말풍선 위에서 시작하면 답장 스와이프가 맡아요 → 시간 보기는 반응하지 않음
      if (e.target.closest?.('.bubble, .reply-quote, .story-quote, .reactions, .av-link')) { pid = null; return; }
      sx = e.clientX; sy = e.clientY; horiz = null; pid = e.pointerId;
      startRow = null;
      sw.mine = null; // (예전 '길게 밀면 답장' 기능은 말풍선 스와이프로 옮겨서 쓰지 않음)
    });
    msgBox.addEventListener('pointermove', (e) => {
      if (e.pointerId !== pid) return;
      if (e.pointerType === 'mouse' && e.buttons === 0) { finish(); return; }
      const mx = e.clientX - sx, my = e.clientY - sy;
      if (horiz === null) {
        if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
        horiz = mx < 0 && Math.abs(mx) > Math.abs(my) * 1.1; // 왼쪽으로 미는 것만
        if (!horiz) { pid = null; return; }
        try { msgBox.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
        window.getSelection()?.removeAllRanges();
        sw.on = true;
        sw.rows = swipeRows();
        for (const r of sw.rows) r.style.transition = 'none';
        if (sw.mine) {
          sw.mineCol = sw.mine.querySelector('.col');
          if (sw.mineCol) sw.mineCol.style.transition = 'none';
        }
      }
      if (!horiz) return;
      e.preventDefault();
      const pull = -mx;
      // 처음 72px까지는 손가락을 그대로 따라오고, 그 뒤로는 멈춤
      sw.x = -Math.min(SWIPE_MAX, Math.max(0, pull));
      // 내 말풍선을 잡고 계속 밀면 그 말풍선만 더 밀리며 답장 화살표
      sw.extra = sw.mine ? Math.max(0, Math.min(70, (pull - REPLY_FROM) * 0.6)) : 0;
      if (sw.mine && sw.extra > 0 && !sw.arrow) {
        sw.arrow = h('div', { class: 'reply-arrow me', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 016 6v4"/></svg>' });
        sw.mine.append(sw.arrow);
      }
      if (sw.mine && pull >= REPLY_AT && !sw.replyBuzz) sw.replyBuzz = true;
      if (pull < REPLY_AT) sw.replyBuzz = false;
      sw.pull = pull;
      schedulePaint();
    });
    const finish = () => {
      pid = null;
      if (!sw.on) return;
      const doReply = sw.mine && sw.pull >= REPLY_AT;
      const replyRow = sw.mine;
      if (sw.raf) { cancelAnimationFrame(sw.raf); sw.raf = 0; }
      const rows = sw.rows, col = sw.mineCol, arrow = sw.arrow;
      const ease = 'transform .52s var(--spring)';
      for (const r of rows) {
        r.style.transition = ease; r.style.transform = '';
        const tm = r.querySelector(':scope > .msg-time');
        if (tm) { tm.style.transition = 'opacity .2s'; tm.style.opacity = ''; }
      }
      if (col) { col.style.transition = ease; col.style.transform = ''; }
      arrow?.remove();
      setTimeout(() => rows.forEach((r) => { r.style.transition = ''; const tm = r.querySelector(':scope > .msg-time'); if (tm) tm.style.transition = ''; }), 560);
      Object.assign(sw, { on: false, x: 0, rows: [], mine: null, mineCol: null, arrow: null, extra: 0, pull: 0, replyBuzz: false });
      if (doReply && replyRow) {
        const m = [...msgs, ...pending].find((x) => x.id === replyRow.dataset.id);
        if (m) startReply(m, { buzz: true });
      }
    };
    msgBox.addEventListener('pointerup', finish);
    msgBox.addEventListener('pointercancel', finish);
    // 말풍선이 잡고 있던 손가락을 목록이 넘겨받을 때도 'lostpointercapture'가 (말풍선에서) 올라와요.
    // 그건 손을 뗀 게 아니니, 목록 자신이 놓쳤을 때만 끝내요.
    msgBox.addEventListener('lostpointercapture', (e) => { if (e.target === msgBox) finish(); });
  }

  // 방금 받은 종이비행기 → 그 메시지가 제자리에서 날아올라 오른쪽 가장자리에 꽂힘
  const planeToFly = new Map(); // 메시지 id → 날기 시작한 시각 (다시 그려져도 이어서 날게)
  const FLY_MS = 1500;
  function impactBanner(text) {
    chatScreen.querySelectorAll('.impact-banner').forEach((e) => e.remove());
    const b = h('div', { class: 'impact-banner', role: 'status' }, quickArt('plane', 'ib-ic'), h('span', {}, text));
    const hd = chatScreen.querySelector('.header');
    b.style.top = `${(hd ? hd.getBoundingClientRect().bottom - chatScreen.getBoundingClientRect().top : 52) + 10}px`;
    chatScreen.append(b);
    setTimeout(() => b.classList.add('out'), 2600);
    setTimeout(() => b.remove(), 3000);
  }
  function flyPlane(bubble, level, elapsed, first, who) {
    const art = bubble.firstChild;
    if (!art || !art.animate) return;
    const box = bubble.getBoundingClientRect(); // 기울이기 전 자리
    // 꽂힌 자리(CSS)에서 원래 자리(왼쪽, 프로필 사진 옆)까지의 거리
    const startLeft = msgBox.getBoundingClientRect().left + 12 + 28 + 8;
    const dx = startLeft - box.left;
    const fin = getComputedStyle(art).transform; // 꽂힌 상태 (오른쪽으로 기울어 박힘)
    const finStr = fin === 'none' ? '' : fin;
    const wob = (deg) => `${finStr} rotate(${deg}deg)`;
    art.animate([
      { transform: `translate(${dx}px, 0) rotate(0deg)`, offset: 0 },
      { transform: `translate(${dx}px, -6px) rotate(-8deg)`, offset: 0.14 },                       // 살짝 들썩
      { transform: `${finStr} translate(-14px, 4px)`, offset: 0.42, easing: 'cubic-bezier(.2,.8,.3,1)' },
      { transform: `${finStr}`, offset: 0.46 },                                                     // 푹!
      { transform: wob(10), offset: 0.53 },
      { transform: wob(-7), offset: 0.60 },
      { transform: wob(5), offset: 0.67 },
      { transform: wob(-3), offset: 0.74 },
      { transform: `${finStr}`, offset: 0.82 },
      { transform: `${finStr}`, offset: 1 },
    ], { duration: FLY_MS, easing: 'ease-in-out' }).currentTime = elapsed;
    if (!first) return;
    setTimeout(() => {               // 꽂히는 순간
      chatScreen.style.setProperty('--knock-amp', `${1 + level}px`);
      chatScreen.style.setProperty('--knock-n', 1);
      chatScreen.classList.remove('knocking'); void chatScreen.offsetWidth; chatScreen.classList.add('knocking');
      setTimeout(() => chatScreen.classList.remove('knocking'), 220);
      // 꽂히는 순간 진동: 안드로이드는 세기만큼 '퍽', 아이폰은 되는 경우에만 '톡'
      if (navigator.vibrate) navigator.vibrate(25 + level * 15); // 아이폰은 화면을 만지는 순간이 아니면 진동 불가 (억지로 하면 키보드가 내려감)
      impactBanner(tt("{0}님의 {1}종이비행기가 나에게 꽂혔어요!", who, level === 3 ? t("커다란 ") : ''));
    }, 690);
  }

  // 노크: 화면이 문 두드리듯 흔들리고 (안드로이드는 진동도), 종이비행기: 화면을 가로질러 날아감
  function playQuickEffect(kind, level, mine) {
    if (kind === 'knock') {
      const n = level + 1; // 똑똑(2번) · 쾅쾅(3번) · 쾅쾅쾅(4번)
      chatScreen.style.setProperty('--knock-amp', `${2 + level * 2}px`);
      chatScreen.classList.remove('knocking'); void chatScreen.offsetWidth;
      chatScreen.style.setProperty('--knock-n', n);
      chatScreen.classList.add('knocking');
      setTimeout(() => chatScreen.classList.remove('knocking'), n * 170 + 50);
      // 받은 노크: 진동 크게 두 번 (쿵, 쿵)
      if (!mine && navigator.vibrate) navigator.vibrate([200, 130, 200]); // (아이폰은 받을 때 진동 불가)
    } else if (kind === 'plane') {
      if (mine) {
        // 내가 보낼 때: 화면을 가로질러 날아감
        const fly = h('div', { class: `plane-fly lv${level} mine` }, quickArt('plane'));
        chatScreen.append(fly);
        setTimeout(() => fly.remove(), 1700);
      }
      // 받은 비행기는 메시지(이모지) 자체가 날아가 오른쪽 가장자리에 꽂혀요 → flyPlane()
    }
  }

  // ----- 음성 메시지 재생 (한 번에 하나만) -----
  const voice = { id: null, audio: null, ui: null, raf: 0 };
  function stopVoice() {
    if (voice.audio) { voice.audio.pause(); voice.audio.src = ''; }
    cancelAnimationFrame(voice.raf);
    if (voice.ui) { voice.ui.play.innerHTML = VM_PLAY; voice.ui.el.classList.remove('playing'); voice.ui.bars.forEach((b) => b.classList.remove('on')); }
    Object.assign(voice, { id: null, audio: null, ui: null });
  }
  function toggleVoice(m, ui) {
    if (voice.id === m.id && voice.audio) {
      if (voice.audio.paused) { mpPause(); voice.audio.play(); ui.play.innerHTML = VM_PAUSE; ui.el.classList.add('playing'); tick(); }
      else { voice.audio.pause(); ui.play.innerHTML = VM_PLAY; ui.el.classList.remove('playing'); }
      return;
    }
    stopVoice();
    const a = new Audio();
    a.preload = 'auto';
    a.src = m.audio;
    Object.assign(voice, { id: m.id, audio: a, ui });
    const tick = () => {
      if (voice.audio !== a || !voice.ui) return;
      const total = (isFinite(a.duration) && a.duration) || m.dur || 1;
      const p = Math.min(1, a.currentTime / total);
      const u = voice.ui;
      const on = Math.round(p * u.bars.length);
      u.bars.forEach((b, i) => b.classList.toggle('on', i < on));
      u.timeEl.textContent = u.fmt(Math.max(0, (m.dur || total) - a.currentTime));
      if (!a.paused) voice.raf = requestAnimationFrame(tick);
    };
    a.addEventListener('ended', () => { const u = voice.ui; stopVoice(); if (u) u.timeEl.textContent = u.fmt(m.dur || 0); });
    a.addEventListener('error', () => { stopVoice(); toast(t("이 기기에서는 이 음성을 재생할 수 없어요")); });
    mpPause(); voiceStop = stopVoice;
    a.play().then(() => { if (voice.ui) { voice.ui.play.innerHTML = VM_PAUSE; voice.ui.el.classList.add('playing'); } tick(); })
      .catch(() => { stopVoice(); toast(t("재생하지 못했어요")); });
  }

  // ----- 음성 메시지 녹음 (최대 60초) -----
  const VOICE_MAX = 60;
  const rec = { on: false };
  function pickAudioType() {
    const types = ['audio/mp4;codecs=mp4a.40.2', 'audio/mp4', 'audio/aac', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    if (!window.MediaRecorder) return null;
    return types.find((t) => { try { return MediaRecorder.isTypeSupported(t); } catch { return false; } }) || '';
  }
  async function startRecording() {
    if (rec.on) return;
    const type = pickAudioType();
    if (type === null) { toast(t("이 브라우저에서는 녹음할 수 없어요")); return; }
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } }); }
    catch { toast(t("마이크를 쓸 수 있게 허용해 주세요")); return; }
    let mr;
    try { mr = new MediaRecorder(stream, { ...(type ? { mimeType: type } : {}), audioBitsPerSecond: 32000 }); }
    catch { try { mr = new MediaRecorder(stream); } catch { stream.getTracks().forEach((t) => t.stop()); toast(t("녹음을 시작하지 못했어요")); return; } }
    const chunks = [];
    mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
    // 소리 크기 (파형용)
    let actx = null, analyser = null, buf = null;
    try {
      actx = new (window.AudioContext || window.webkitAudioContext)();
      const src = actx.createMediaStreamSource(stream);
      analyser = actx.createAnalyser(); analyser.fftSize = 512;
      src.connect(analyser); buf = new Uint8Array(analyser.fftSize);
    } catch { /* 파형 없이 */ }
    Object.assign(rec, { on: true, mr, stream, chunks, actx, analyser, buf, levels: [], t0: Date.now(), cancelled: false });
    if (navigator.vibrate) navigator.vibrate(15);

    // 녹음 막대: [취소] ● 0:03 ▁▃▅▇ [보내기]
    const timeEl = h('span', { class: 'rec-time' }, '0:00');
    const waveEl = h('div', { class: 'rec-wave' });
    recBar.replaceChildren(
      h('button', { class: 'rec-cancel', type: 'button', 'aria-label': t("녹음 취소"), onclick: () => stopRecording(false), html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>' }),
      h('span', { class: 'rec-dot' }), timeEl, waveEl,
      h('button', { class: 'rec-send', type: 'button', 'aria-label': t("음성 메시지 보내기"), onclick: () => stopRecording(true), html: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 4l7 8h-4.5v8h-5v-8H5z"/></svg>' }));
    composerInner.style.display = 'none';
    recBar.style.display = '';
    rec.timer = setInterval(() => {
      const sec = (Date.now() - rec.t0) / 1000;
      timeEl.textContent = `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
      let lv = 0.15;
      if (rec.analyser) {
        rec.analyser.getByteTimeDomainData(rec.buf);
        let peak = 0; for (const v of rec.buf) peak = Math.max(peak, Math.abs(v - 128));
        lv = Math.min(1, peak / 70);
      }
      rec.levels.push(lv);
      const bar = h('span', { style: `height:${Math.round(4 + lv * 22)}px` });
      waveEl.append(bar);
      while (waveEl.childElementCount > 48) waveEl.firstChild.remove();
      if (sec >= VOICE_MAX) stopRecording(true);
    }, 100);
    mr.start(250);
  }
  function stopRecording(sendIt) {
    if (!rec.on) return;
    rec.on = false;
    clearInterval(rec.timer);
    const { mr, stream, chunks, actx, levels, t0 } = rec;
    const dur = Math.min(VOICE_MAX, Math.max(0, (Date.now() - t0) / 1000));
    recBar.style.display = 'none'; recBar.replaceChildren();
    composerInner.style.display = '';
    mr.onstop = async () => {
      stream.getTracks().forEach((t) => t.stop());
      try { actx?.close(); } catch { /* 무시 */ }
      if (!sendIt) return;
      if (dur < 0.7) { toast(t("너무 짧아요. 조금 더 길게 녹음해 주세요")); return; }
      const blob = new Blob(chunks, { type: (mr.mimeType || chunks[0]?.type || 'audio/webm').split(';')[0] });
      const url = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(fr.result); fr.readAsDataURL(blob); });
      if (url.length > 700000) { toast(t("음성이 너무 길어요")); return; }
      // 파형: 36칸, 1~9 숫자로
      const N = 36, wave = [];
      for (let i = 0; i < N; i++) {
        const a = Math.floor(i * levels.length / N), b = Math.max(a + 1, Math.floor((i + 1) * levels.length / N));
        const seg = levels.slice(a, b); const v = seg.length ? Math.max(...seg) : 0.1;
        wave.push(Math.max(1, Math.min(9, Math.round(v * 9))));
      }
      send({ audio: url, dur: Math.round(dur * 10) / 10, wave: wave.join('') })
        .catch((e) => { console.error(e); toast(t("음성 메시지를 보내지 못했어요")); });
    };
    try { mr.stop(); } catch { mr.onstop(); }
  }
  unsubs.push(() => { if (rec.on) stopRecording(false); stopVoice(); });

  function sendQuick(kind, level) {
    haptic(); // 보낼 때 약하게 한 번 (손가락을 뗀 순간이라 아이폰도 '톡')
    playQuickEffect(kind, level, true);
    send({ quick: kind, level }).catch((e) => { console.error(e); toast(t("보내지 못했어요")); });
  }

  async function send({ text = '', image = null, w = 0, h: hh = 0, quick = null, level = 1, audio = null, dur = 0, wave = '', ext = null }) {
    const msgRef = doc(collection(convRef, 'messages')); // 번호를 먼저 정해 두면 '보내는 중' 말풍선이 그대로 진짜 말풍선이 돼요
    const tempId = msgRef.id;
    const replyTo = replyingTo;
    cancelReply();
    pending.push({ id: tempId, senderId: me.uid, text, image, w, h: hh, quick, level, audio, dur, wave, replyTo, createdAt: new Date(), pending: true, ob: true, ...(ext ? ext.data : {}) });
    // 먼저 기기에 적어 두기 → 보내다가 끊기거나 앱이 꺼져도 사라지지 않아요
    const data = { senderId: me.uid, text: text.slice(0, MAX_TEXT) };
    if (image) Object.assign(data, { image, w, h: hh });
    if (quick) Object.assign(data, { quick, level });
    if (audio) Object.assign(data, { audio, dur, wave });
    if (ext) Object.assign(data, ext.data);
    if (replyTo) data.replyTo = replyTo;
    const hold = !online() || obHeld(cid).length > 0; // 앞에 밀린 게 있으면 순서대로
    const entry = { id: tempId, uid: me.uid, cid, at: Date.now(), data, ...(ext ? { preview: ext.preview } : {}), state: hold ? 'wait' : 'send' };
    obAdd(entry);
    renderMessages(true);
    if (hold) { obTell(); obFlush(); return; }
    obFlying.add(tempId);
    const go1 = (async () => {
      // 첫 메시지를 연달아 보낼 때 대화방을 두 번 만들지 않도록 기다림
      if (creating) await creating;
      const isCreate = !conv && !created;
      let doneCreate = () => {};
      if (isCreate) creating = new Promise((r) => { doneCreate = r; });
      try {
        await commitSend(isCreate, { msgRef, text, image, w, h: hh, replyTo, quick, level, audio, dur, wave, ext });
        if (isCreate) created = true;
      } finally {
        if (isCreate) { creating = null; doneCreate(); }
      }
    })().finally(() => obFlying.delete(tempId));
    const ended = go1.then(() => obDrop(tempId), (e) => {
      if (obTemporary(e)) { obMark(entry, 'wait'); return; } // 연결 문제 → 대기로 남겨 두고 나중에 다시
      if (late) { obMark(entry, 'fail'); return; }
      obDrop(tempId); throw e;
    });
    let late = false;
    // 연결이 불안해서 오래 걸리면 '전송 대기'로 표시하고, 보내기는 뒤에서 계속
    if (await obRace(ended, 6000) === 'late') { late = true; ended.catch(() => {}); obMark(entry, 'wait'); }
  }

  async function commitSend(isCreate, { msgRef, text, image, w, h: hh, replyTo, quick, level, audio, dur, wave, ext = null }) {
    {
      const now = serverTimestamp();
      const lastMessage = { text: image ? '' : (ext ? ext.preview : text).slice(0, 200), image: !!image, senderId: me.uid, at: now, system: false };
      if (quick) Object.assign(lastMessage, { quick, level });
      if (audio) lastMessage.audio = true;
      const b = writeBatch(db);
      if (isCreate) {
        if (!dmOtherUid) throw new Error(t("잘못된 대화"));
        const req = await needsRequest(dmOtherUid);
        const members2 = [me.uid, dmOtherUid].sort();
        b.set(convRef, {
          members: members2, isGroup: false, name: '', createdBy: me.uid,
          requestFor: req ? [dmOtherUid] : [], createdAt: now, updatedAt: now,
          lastRead: { [me.uid]: now }, lastMessage,
        });
      } else {
        const upd = { updatedAt: now, lastMessage, [`lastRead.${me.uid}`]: now };
        if (conv && isRequestForMe(conv)) upd.requestFor = arrayRemove(me.uid); // 답장하면 자동 수락
        b.update(convRef, upd);
      }
      const msg = { senderId: me.uid, text: text.slice(0, MAX_TEXT), createdAt: now };
      if (image) Object.assign(msg, { image, w, h: hh });
      if (quick) Object.assign(msg, { quick, level });
      if (audio) Object.assign(msg, { audio, dur, wave });
      if (ext) Object.assign(msg, ext.data);
      if (replyTo) msg.replyTo = replyTo;
      b.set(msgRef, msg);
      await b.commit();
      notifyServer({ type: 'message', convId: cid }); // 상대방 폰으로 알림
    }
  }

  // 내 말풍선 꾹 누르기 → 복사 / 나에게서만 삭제 / 모두에게서 삭제
  // 말풍선 꾹 누르기 → 공감(이모지) + 메뉴 / 두 번 톡톡 → ❤️
  function enableBubbleActions(bubble, m, mine) {
    bubble.classList.add('msg-actions');
    let timer = null, sx = 0, sy = 0, longPressed = false, lastTap = 0;
    let down = false; // 누르고 있는 동안만 (컴퓨터에서 마우스를 그냥 움직일 때는 반응 X)
    const cancel = () => { clearTimeout(timer); timer = null; bubble.classList.remove('pressing'); };
    bubble.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
      down = true;
      sx = e.clientX; sy = e.clientY; longPressed = false;
      bubble.classList.add('pressing');
      timer = setTimeout(() => {
        timer = null; longPressed = true;
        bubble.classList.remove('pressing');
        if (navigator.vibrate) navigator.vibrate(10);
        openMessageMenu(m, bubble, mine);
      }, 450);
    });
    // 스와이프 답장: 상대 말풍선은 오른쪽으로, 내 말풍선은 왼쪽으로 (화면 가장자리 반대 방향)
    const dir = mine ? -1 : 1; // 말풍선 위 스와이프 = 답장 전용 (내 것은 왼쪽, 상대 것은 오른쪽). 시간 보기와 분리
    let swipe = null; // null: 아직 모름, true: 답장 스와이프 중, false: 아님
    let sdx = 0;
    const row = () => bubble.closest('.msg');
    let arrow = null;
    bubble.addEventListener('pointermove', (e) => {
      if (!down || (e.pointerType === 'mouse' && !(e.buttons & 1))) return; // 누르지 않고 지나가는 마우스는 무시
      const mx = e.clientX - sx, my = e.clientY - sy;
      if (timer && Math.hypot(mx, my) > 8) cancel();
      if (swipe === null && Math.hypot(mx, my) > 8) {
        swipe = Math.sign(mx) === dir && Math.abs(mx) > Math.abs(my) * 1.2 && !(dir > 0 && sx < 36 && bubble.closest('.own-swipe-back'));
        if (swipe) {
          try { bubble.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
          arrow = h('div', { class: 'reply-arrow' + (mine ? ' me' : ''), html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 016 6v4"/></svg>' });
          row()?.append(arrow);
        }
      }
      if (!swipe) return;
      e.stopPropagation(); // 시간 보기 스와이프와 겹치지 않게
      sdx = dir * Math.min(80, Math.max(0, dir * mx * 0.6));
      const col = bubble.closest('.col');
      if (col) { col.style.transition = 'none'; col.style.transform = `translateX(${sdx}px)`; }
      if (arrow) { const p2 = Math.min(1, Math.abs(sdx) / 56); arrow.style.opacity = String(p2); arrow.style.transform = `translateY(-50%) scale(${0.5 + p2 * 0.5})`; }
    });
    const endSwipe = (e) => {
      down = false;
      if (!swipe) { swipe = null; arrow?.remove(); arrow = null; return; }
      e?.stopPropagation?.();
      const col = bubble.closest('.col');
      if (col) { col.style.transition = 'transform .52s var(--spring)'; col.style.transform = ''; }
      if (Math.abs(sdx) >= 56) startReply(m, { buzz: true });
      arrow?.remove(); arrow = null;
      swipe = null; sdx = 0;
    };
    bubble.addEventListener('pointerup', endSwipe);
    bubble.addEventListener('pointercancel', endSwipe);
    bubble.addEventListener('pointerdown', () => { swipe = null; sdx = 0; });
    bubble.addEventListener('pointerup', (e) => {
      if (e.target.closest?.('.vm-play')) { cancel(); return; }
      const wasTap = !!timer;
      cancel();
      if (!wasTap || longPressed) return;
      const now = Date.now();
      if (now - lastTap < 300) { // 두 번 톡톡 → ❤️ / 이미 공감했으면 공감 취소
        lastTap = 0;
        const cur = (m.reactions || {})[me.uid];
        if (cur) setReaction(m, cur); // 같은 공감을 한 번 더 → 지움 (하트 말고 다른 공감이어도)
        else { setReaction(m, '❤️', true); popHeart(bubble); }
      } else lastTap = now;
    });
    ['pointercancel', 'pointerleave'].forEach((t) => bubble.addEventListener(t, cancel));
    bubble.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  function popHeart(bubble) {
    const r = toFrame(bubble.getBoundingClientRect());
    const heart = h('div', { class: 'pop-heart', style: `left:${r.left + r.width / 2}px;top:${r.top + r.height / 2}px` }, '❤️');
    document.body.append(heart);
    setTimeout(() => heart.remove(), 700);
  }

  // 공감 누르기: 같은 걸 또 누르면 취소 (onlySet=true면 취소하지 않음: 두 번 톡톡용)
  async function setReaction(m, emoji, onlySet = false) {
    const cur = (m.reactions || {})[me.uid];
    const ref = doc(convRef, 'messages', m.id);
    try {
      if (cur === emoji && !onlySet) await updateDoc(ref, { [`reactions.${me.uid}`]: deleteField() });
      else if (cur !== emoji) await updateDoc(ref, { [`reactions.${me.uid}`]: emoji });
    } catch (e) { console.error(e); toast(authErrorText(e)); }
  }

  // 말풍선 근처에 공감 막대(위)와 작은 메뉴(아래) — 최신 인스타그램 방식
  const REACTIONS = ['❤️', '😂', '😮', '😢', '😡', '👍'];
  function openMessageMenu(m, bubbleEl, mine) {
    // 누르는 동안 살짝 작아진(scale) 상태라, 실제 크기로 다시 계산
    const r0 = bubbleEl.getBoundingClientRect();
    const bw = bubbleEl.offsetWidth, bh = bubbleEl.offsetHeight;
    const fb = frameBox();
    const rect = { left: r0.left - fb.left + (r0.width - bw) / 2, top: r0.top - fb.top + (r0.height - bh) / 2, width: bw, height: bh };
    rect.right = rect.left + bw; rect.bottom = rect.top + bh;
    const overlay = h('div', { class: 'ctx-overlay' });
    // 꾹 눌렀을 때 뜨는 말풍선 복사본도 이 채팅방의 테마 색을 그대로 쓰게
    {
      const cs = getComputedStyle(bubbleEl);
      ['--bubble-me', '--bubble-other', '--accent'].forEach((k) => { const v = cs.getPropertyValue(k).trim(); if (v) overlay.style.setProperty(k, v); });
    }
    const close = () => {
      overlay.classList.remove('show');
      overlay.classList.add('hide');
      setTimeout(() => overlay.remove(), 180);
    };
    // 꾹 누르던 손가락을 뗄 때의 '탭'은 무시하고, 메뉴가 뜬 뒤 새로 누른 것만 인정
    let armed = false;
    overlay.addEventListener('pointerdown', () => { armed = true; }, true);
    overlay.addEventListener('click', (e) => {
      if (!armed) { e.stopPropagation(); e.preventDefault(); return; }
      if (e.target === overlay) close();
    }, true);

    const clone = bubbleEl.cloneNode(true);
    clone.classList.remove('pressing');
    clone.classList.add('ctx-bubble');
    if (mine) clone.classList.add('ctx-mine');
    // 원래 말풍선과 똑같은 색 (테마·다크 모드 그대로)
    {
      const bcs = getComputedStyle(bubbleEl);
      clone.style.backgroundColor = bcs.backgroundColor;
      clone.style.backgroundImage = bcs.backgroundImage;
      clone.style.color = bcs.color;
    }

    // 공감 막대
    const myReaction = (m.reactions || {})[me.uid];
    const bar = h('div', { class: 'react-bar' }, ...REACTIONS.map((em, i) =>
      h('button', {
        class: 'react-btn' + (myReaction === em ? ' on' : ''), style: `animation-delay:${i * 25}ms`,
        onclick: () => { close(); setReaction(m, em); },
      }, em)));

    const ICONS = {
      reply: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 016 6v4"/></svg>',
      pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4h6l-1 6 3 3v2H7v-2l3-3z"/><path d="M12 15v5"/></svg>',
      copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="8" y="8" width="12" height="12" rx="2.5"/><path d="M16 8V6a2 2 0 00-2-2H6a2 2 0 00-2 2v8a2 2 0 002 2h2"/></svg>',
      hide: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 3l18 18M10.6 6.1A9.8 9.8 0 0112 6c5 0 9 6 9 6a16 16 0 01-3 3.6M6.4 6.5C4 8.1 3 12 3 12s4 6 9 6c1.6 0 3-.4 4.3-1.1"/></svg>',
      edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>',
      save: SAVE_IC,
      report: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 21V4h11l-1.5 4L16 12H5"/></svg>',
      unsend: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/></svg>',
    };
    const item = (label, iconKey, cls, fn) => h('button', { class: 'ctx-item ' + cls, onclick: async () => { close(); await fn(); } },
      h('span', {}, label), h('span', { class: 'ctx-ic', html: ICONS[iconKey] }));
    const items = [];
    items.push(item(t("답장"), 'reply', '', () => startReply(m)));
    const isPinned = (conv?.pins || []).some((p2) => p2.id === m.id);
    if (conv) items.push(item(isPinned ? t("고정 해제") : t("고정"), 'pin', '', () => togglePin(m, isPinned)));
    if (m.text) items.push(item(t("복사"), 'copy', '', async () => {
      try { await navigator.clipboard.writeText(m.text); toast(t("복사했어요")); } catch { toast(t("복사하지 못했어요")); }
    }));
    if (m.image) items.push(item(t("저장"), 'save', '', () => saveMedia(m.image, 'photo', m.createdAt)));
    if (m.audio) items.push(item(t("저장"), 'save', '', () => saveMedia(m.audio, 'voice', m.createdAt)));
    if (m.file) items.push(item(t("저장"), 'save', '', () => downloadChatFile(m)));
    if (mine && canEditMessage(m)) items.push(item(t("수정"), 'edit', '', () => startEdit(m)));
    // 상대가 보낸 메시지도 내 화면에서만 지울 수 있어요 (상대 화면에는 그대로 남아요)
    if (!mine && !m.system) items.push(item(t("나에게서만 삭제"), 'hide', '', () => hideMessageForMe(m)));
    if (!mine && m.senderId && m.senderId !== me.uid && !m.system) {
      items.push(item(t("신고"), 'report', 'danger', async () => {
        const u = await getUser(m.senderId).catch(() => null);
        openReportSheet({ kind: 'message', target: m.senderId, targetName: u?.username || '', convId: cid, msgId: m.id,
          excerpt: m.text || (m.image ? t("[사진]") : m.audio ? t("[음성]") : (extraText(m) || '')) });
      }));
    }
    if (mine) {
      items.push(item(t("나에게서만 삭제"), 'hide', '', () => hideMessageForMe(m)));
      items.push(item(t("모두에게서 삭제"), 'unsend', 'danger', () => unsendMessage(m)));
    }
    const menu = items.length ? h('div', { class: 'ctx-menu' }, ...items) : null;

    overlay.append(bar, clone);
    if (menu) overlay.append(menu);
    document.body.append(overlay);

    // 위치 계산: [공감 막대] - [말풍선] - [메뉴] 묶음이 화면 안에 들어오도록 위아래로 살짝 옮김
    const GAP = 8;
    const vh = fb.height;
    const vw = fb.width;
    const barH = bar.offsetHeight || 50;
    const barW = bar.offsetWidth || 300;
    const MENU_W = 230;
    const menuH = menu ? menu.offsetHeight : 0;
    const bubbleH = Math.min(rect.height, vh * 0.45);
    const total = barH + GAP + bubbleH + (menu ? GAP + menuH : 0);
    let top = rect.top - barH - GAP;
    top = Math.max(12 + safeInset('top'), Math.min(vh - 16 - safeInset('bottom') - total, top));
    const bubbleTop = top + barH + GAP;
    const alignLeft = (w) => (mine
      ? Math.max(12, Math.min(vw - w - 12, rect.right - w))
      : Math.max(12, Math.min(vw - w - 12, rect.left)));

    Object.assign(clone.style, {
      left: `${rect.left}px`, top: `${rect.top}px`, width: `${Math.ceil(rect.width) + 1}px`, maxHeight: `${bubbleH}px`, overflow: 'hidden',
    });
    Object.assign(bar.style, { left: `${alignLeft(barW)}px`, top: `${top}px` });
    if (menu) {
      const ml = alignLeft(MENU_W);
      Object.assign(menu.style, {
        width: `${MENU_W}px`, left: `${ml}px`, top: `${bubbleTop + bubbleH + GAP}px`,
        transformOrigin: `${mine ? rect.right - ml : rect.left - ml}px 0%`,
      });
    }
    requestAnimationFrame(() => {
      overlay.classList.add('show');
      clone.style.top = `${bubbleTop}px`; // 말풍선도 자리 맞춰 부드럽게 이동
    });
  }

  // 말풍선 위 '○○에게 답장' 인용 (누르면 원래 메시지로 이동)
  function replyQuote(m, mine) {
    const rt = m.replyTo;
    const target = rt.senderId === me.uid ? t("나") : nickOf(conv, members.get(rt.senderId));
    const label = mine ? tt("{0}에게 답장", target) : tt("{0}님이 {1}에게 답장", nickOf(conv, members.get(m.senderId)), rt.senderId === m.senderId ? t("자신") : target);
    return h('button', { class: 'reply-quote', onclick: () => scrollToMessage(rt.id) },
      h('div', { class: 'rq-label' }, '↩ ', label),
      h('div', { class: 'rq-text' }, rt.image ? t("📷 사진") : (tPreview(rt.text) || t("삭제된 메시지"))));
  }

  // ----- 음성 메시지 말풍선: ▶ 파형 0:12 -----
  function voiceBubble(m) {
    const wave = String(m.wave || '').split('').map(Number).filter((n) => n > 0);
    const bars = (wave.length ? wave : Array(36).fill(3)).map((v) => h('span', { style: `height:${Math.round(3 + v * 2.4)}px` }));
    const waveEl = h('div', { class: 'vm-wave' }, ...bars);
    const fmt = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
    const timeEl = h('span', { class: 'vm-time' }, fmt(m.dur || 0));
    const play = h('button', { class: 'vm-play', type: 'button', 'aria-label': t("재생"), html: VM_PLAY });
    const el = h('div', { class: 'bubble voice' }, play, waveEl, timeEl);
    play.addEventListener('click', (e) => { e.stopPropagation(); if (!m.pending) toggleVoice(m, { el, play, bars, timeEl, fmt }); });
    if (voice.id === m.id && voice.audio && !voice.audio.paused) { // 다시 그려져도 재생 표시 이어가기
      voice.ui = { el, play, bars, timeEl, fmt }; play.innerHTML = VM_PAUSE; el.classList.add('playing');
    }
    return el;
  }

  function storyQuote(m, mine) {
    const sq = m.story;
    const ownerIsMe = sq.owner === me.uid;
    const label = mine
      ? (ownerIsMe ? t("내 스토리에 답장했어요") : tt("{0}님의 스토리에 답장했어요", nickOf(conv, members.get(sq.owner))))
      : (ownerIsMe ? t("회원님의 스토리에 답장했어요") : t("스토리에 답장했어요"));
    const alive = Number(sq.exp) > Date.now();
    const box = alive && sq.thumb
      ? h('button', { class: 'sq-thumb', 'aria-label': t("스토리 보기"), onclick: async () => {
        const list = await loadStoriesOf(sq.owner).catch(() => []);
        const i = list.findIndex((x) => x.id === sq.id);
        if (i < 0) { toast(t("스토리를 더 이상 볼 수 없어요")); return; }
        openStoryViewer([{ uid: sq.owner, stories: list.slice(i) }], 0);
      } }, h('img', { src: sq.thumb, alt: '' }))
      : h('div', { class: 'sq-gone' }, t("스토리를 더 이상 볼 수 없어요"));
    return h('div', { class: 'story-quote' + (mine ? ' me' : '') }, h('div', { class: 'sq-label' }, label), h('div', { class: 'sq-body' }, h('span', { class: 'sq-bar' }), box));
  }

  function scrollToMessage(id) {
    const el = msgBox.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
    if (!el) { toast(t("예전 메시지라 여기서는 찾을 수 없어요")); return; }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  }

  // 메시지 고정 (인스타그램처럼 최대 3개, 대화방 위쪽 막대에 표시)
  async function togglePin(m, isPinned) {
    const pins = (conv?.pins || []).filter((p2) => p2.id !== m.id);
    let text;
    if (!isPinned) {
      if (pins.length >= 3) { toast(t("메시지는 최대 3개까지 고정할 수 있어요. 하나를 먼저 해제해 주세요."), 3500); return; }
      pins.push({ id: m.id, senderId: m.senderId, text: m.image ? '' : String(m.text || '').slice(0, 100), image: !!m.image, by: me.uid });
      text = tk("{0}님이 메시지를 고정했어요", displayName(me));
    } else {
      text = tk("{0}님이 메시지 고정을 해제했어요", displayName(me));
    }
    try {
      const now = serverTimestamp();
      const b = writeBatch(db);
      b.set(doc(collection(convRef, 'messages')), { senderId: me.uid, text, system: true, createdAt: now });
      b.update(convRef, { pins, updatedAt: now, lastMessage: { text, senderId: me.uid, at: now, system: true, image: false } });
      await b.commit();
      toast(isPinned ? t("고정을 해제했어요") : t("메시지를 고정했어요"));
    } catch (e) { console.error(e); toast(authErrorText(e)); }
  }

  let pinIndex = 0;
  function renderPinBar() {
    const pins = conv?.pins || [];
    if (!pins.length) { pinBar.style.display = 'none'; pinBar.replaceChildren(); return; }
    if (pinIndex >= pins.length) pinIndex = pins.length - 1;
    const p2 = pins[pins.length - 1 - pinIndex]; // 최근 고정한 것부터
    pinBar.style.display = '';
    pinBar.replaceChildren(
      h('div', { class: 'pin-dots' }, ...pins.map((_, i) => h('span', { class: i === pins.length - 1 - pinIndex ? 'on' : '' }))),
      h('button', { class: 'pin-main', onclick: () => {
        scrollToMessage(p2.id);
        pinIndex = (pinIndex + 1) % pins.length; // 누를 때마다 다음 고정 메시지로
        renderPinBar();
      } },
      h('div', { class: 'pin-label' }, t("📌 고정된 메시지"), pins.length > 1 ? ` ${pins.length - pinIndex}/${pins.length}` : ''),
      h('div', { class: 'pin-text' }, p2.image ? t("📷 사진") : p2.text)),
      h('button', { class: 'pin-x', 'aria-label': t("고정 해제"), onclick: () => {
        if (confirm(t("이 메시지의 고정을 해제할까요?"))) togglePin({ id: p2.id }, true);
      } }, '✕'));
  }

  async function hideMessageForMe(m) {
    try {
      await updateDoc(doc(convRef, 'messages', m.id), { hiddenFor: arrayUnion(me.uid) });
      toast(t("나에게서 삭제했어요"));
    } catch (e) { console.error(e); toast(authErrorText(e)); }
  }

  async function unsendMessage(m) {
    if (!confirm(t("이 메시지를 모두에게서 삭제할까요? 상대방 화면에서도 사라져요."))) return;
    try {
      const b = writeBatch(db);
      b.delete(doc(convRef, 'messages', m.id));
      if (m.file && m.file.id) for (let i = 0; i < Math.min(FILE_MAX_CHUNKS, m.file.n || 0); i++) b.delete(doc(convRef, 'files', `${m.file.id}_${i}`));
      // 지운 게 마지막 메시지면, 메시지함 미리보기를 바로 전 메시지로 바꿈
      const visible = msgs.filter((x) => x.id !== m.id);
      const isLast = msgs.length && msgs[msgs.length - 1].id === m.id;
      if (isLast && conv) {
        const prev = visible[visible.length - 1];
        const lastMessage = prev
          ? { text: prev.system ? prev.text : (prev.image ? '' : (extraText(prev) || String(prev.text || '')).slice(0, 200)), image: !!prev.image, senderId: prev.senderId, at: prev.createdAt, system: !!prev.system }
          : { text: tk("메시지를 삭제했어요"), image: false, senderId: me.uid, at: serverTimestamp(), system: true };
        b.update(convRef, { lastMessage });
      }
      await b.commit();
      toast(t("모두에게서 삭제했어요"));
    } catch (e) { console.error(e); toast(authErrorText(e)); }
  }

  // ----- 메시지 불러오기: 최근 150개는 실시간, 위로 올리면 이전 150개씩 계속 이어 붙임 (처음 메시지까지) -----
  const MSG_PAGE = 150;
  let liveMsgs = [];          // 실시간 구독 중인 최근 메시지
  let liveFirstSnap = null;   // 그중 가장 오래된 것
  const olderPages = [];      // 위로 올려서 불러온 페이지들 (가까운 것 → 먼 것)
  let hasOlder = false;       // 더 이전 메시지가 있는지
  let loadingOlder = false;
  let anchored = false;       // 이전 페이지를 붙이기 시작하면, 실시간 구독을 '그 지점부터 계속'으로 고정
  const msgOf = (d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) });
  function rebuildMsgs() {
    const seen = new Set();
    const out = [];
    const push = (m) => { if (!seen.has(m.id)) { seen.add(m.id); out.push(m); } };
    for (let i = olderPages.length - 1; i >= 0; i--) olderPages[i].msgs.forEach(push);
    liveMsgs.forEach(push);
    msgs = out;
  }
  // 채팅을 '나에게서 삭제'했다면 그 이전은 어차피 안 보이니 더 불러오지 않음
  const beforeDeletedPoint = (m) => { const d = deletedAtForMe(conv); return !!(d && m && ms(m.createdAt) <= d); };

  function onLiveSnap(s) {
    liveMsgs = s.docs.map(msgOf);
    liveFirstSnap = s.docs[0] || liveFirstSnap;
    if (!anchored) hasOlder = s.docs.length >= MSG_PAGE && !beforeDeletedPoint(liveMsgs[0]);
    rebuildMsgs();
    // 상대가 방금 보낸 노크·종이비행기 → 효과 (처음 열 때 이미 있던 건 제외)
    if (firstMsgsShown) {
      s.docChanges().forEach((ch) => {
        const m = ch.doc.data({ serverTimestamps: 'estimate' });
        if (ch.type === 'added' && m.quick && m.senderId !== me.uid && Date.now() - ms(m.createdAt) < 15000) {
          if (m.quick === 'plane' && !planeToFly.has(ch.doc.id)) planeToFly.set(ch.doc.id, 0);
          playQuickEffect(m.quick, m.level || 1, false);
        }
      });
    }
    if (!firstMsgsShown) {
      firstMsgsShown = true;
      renderMessages(true);
      // 안 읽은 메시지가 있으면 그 시작 위치를 화면 위쪽에 맞춰 보여줌
      const div = msgBox.querySelector('.unread-divider');
      if (div) {
        msgBox.scrollTop = Math.max(0, div.offsetTop - msgBox.offsetTop - 60);
        distFromBottom = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight;
      }
    } else {
      renderMessages();
    }
    markRead();
  }

  function startMessages() {
    if (unsubMsgs) return;
    unsubMsgs = onSnapshot(
      query(collection(convRef, 'messages'), orderBy('createdAt'), limitToLast(MSG_PAGE)),
      onLiveSnap,
      (e) => console.error('메시지', e),
    );
  }

  async function loadOlder() {
    if (loadingOlder || !hasOlder || !firstMsgsShown) return;
    const boundary = olderPages.length ? olderPages[olderPages.length - 1].firstSnap : liveFirstSnap;
    if (!boundary) { hasOlder = false; return; }
    loadingOlder = true;
    if (!anchored) {
      // 새 메시지가 와도 최근 150개 창이 밀려나며 빈틈이 생기지 않게: 지금 가장 오래된 메시지부터 끝까지 구독
      anchored = true;
      unsubMsgs?.();
      unsubMsgs = onSnapshot(query(collection(convRef, 'messages'), orderBy('createdAt'), startAt(liveFirstSnap)), onLiveSnap, (e) => console.error('메시지', e));
    }
    const page = { msgs: [], firstSnap: null, unsub: null };
    olderPages.push(page);
    await new Promise((res) => {
      let ready = false;
      page.unsub = onSnapshot(
        query(collection(convRef, 'messages'), orderBy('createdAt'), endBefore(boundary), limitToLast(MSG_PAGE)),
        (s) => {
          page.msgs = s.docs.map(msgOf);
          if (!ready) {
            ready = true;
            page.firstSnap = s.docs[0] || null;
            if (s.docs.length < MSG_PAGE || beforeDeletedPoint(page.msgs[0])) hasOlder = false;
            res();
          } else { rebuildMsgs(); renderMessages(); } // 이전 메시지의 공감·수정·삭제도 바로 반영
        },
        (e) => { console.error('이전 메시지', e); hasOlder = false; if (!ready) { ready = true; res(); } },
      );
    });
    // 위에 붙여도 보던 메시지가 제자리에 있게 (아래 기준 거리 유지)
    const fromBottom = msgBox.scrollHeight - msgBox.scrollTop;
    rebuildMsgs();
    renderMessages();
    msgBox.scrollTop = msgBox.scrollHeight - fromBottom;
    distFromBottom = msgBox.scrollHeight - msgBox.scrollTop - msgBox.clientHeight;
    loadingOlder = false;
    if (hasOlder && msgBox.scrollTop < 300) setTimeout(loadOlder, 50); // 아직 맨 위 근처면 이어서
  }
  msgBox.addEventListener('scroll', () => { if (hasOlder && !loadingOlder && msgBox.scrollTop < 700) loadOlder(); }, { passive: true });
  unsubs.push(() => olderPages.forEach((p) => p.unsub?.()));

  function markRead() {
    if (!conv || document.hidden || isRequestForMe(conv)) return;
    const last = msgs[msgs.length - 1];
    if (!last || last.senderId === me.uid) return;
    if (ms(last.createdAt) <= ms(conv.lastRead?.[me.uid])) return;
    updateDoc(convRef, { [`lastRead.${me.uid}`]: serverTimestamp() }).catch(() => {});
  }
  // ----- 입력 중... (인스타그램처럼) -----
  const TYPING_FRESH = 6000;   // 마지막 신호 후 6초 동안만 '입력 중'으로 봄
  let typingSentAt = 0;
  let typingOn = false;
  function sendTyping(on) {
    if (!conv) return;
    const now = Date.now();
    if (on) {
      if (typingOn && now - typingSentAt < 3000) return; // 3초에 한 번만 보냄
      typingOn = true; typingSentAt = now;
      updateDoc(convRef, { [`typing.${me.uid}`]: serverTimestamp() }).catch(() => {});
    } else if (typingOn) {
      typingOn = false;
      updateDoc(convRef, { [`typing.${me.uid}`]: deleteField() }).catch(() => {});
    }
  }
  const typingEl = h('div', { class: 'msg typing-row gap-top' });
  function typersNow() {
    const t = conv?.typing || {};
    return Object.entries(t).filter(([u, v]) => u !== me.uid && v && Date.now() - ms(v) < TYPING_FRESH && !myBlocks.has(u)).map(([u]) => u);
  }
  function updateTyping(afterRender = false) {
    const typers = typersNow();
    const wasShown = typingEl.isConnected;
    if (!typers.length) {
      if (wasShown && !typingEl.classList.contains('ty-out')) { // 스르르 작아지며 사라지게
        typingEl.classList.add('ty-out');
        setTimeout(() => { if (!typersNow().length) flipDo(() => { typingEl.remove(); if (distFromBottom < 120) scrollToBottom(); }); typingEl.classList.remove('ty-out'); }, 260);
      }
      return;
    }
    typingEl.classList.remove('ty-out');
    const first = members.get(typers[0]);
    typingEl.replaceChildren(
      h('div', { class: 'av-slot' }, h('button', { class: 'av-link', type: 'button', 'aria-label': t("프로필 보기"), onclick: () => { if (first && !first.missing) go(`#/u/${first.uid}`); } }, avatar(first, 28))),
      h('div', { class: 'col' },
        conv?.isGroup ? h('div', { class: 'sender' }, typers.length > 1 ? tt("{0} 외 {1}명", nickOf(conv, first), typers.length - 1) : nickOf(conv, first)) : null,
        h('div', { class: 'bubble typing-bubble', 'aria-label': t("입력 중") }, h('span'), h('span'), h('span'))));
    if (!wasShown || afterRender) {
      const near = distFromBottom < 120;
      typingEl.classList.toggle('ty-in', !wasShown); // 처음 나타날 때만 통 튀어 오름 (다시 그릴 땐 그대로)
      flipDo(() => { msgBox.append(typingEl); if (near) scrollToBottom(); });
    }
  }
  const typingTimer = setInterval(() => updateTyping(), 2000); // 신호가 끊기면 사라지게
  unsubs.push(() => { clearInterval(typingTimer); sendTyping(false); });

  // '지금 이 방을 보고 있음' 표시 → 알림 서버가 이 방 알림을 나에게 보내지 않음
  let viewingOn = false;
  function setViewing(on) {
    if (!conv) return;
    if (on === viewingOn && !on) return;
    viewingOn = on;
    updateDoc(convRef, { [`viewing.${me.uid}`]: on ? serverTimestamp() : deleteField() }).catch(() => {});
  }
  const viewingTimer = setInterval(() => { if (!document.hidden) setViewing(true); }, 50_000); // 1분마다 갱신
  const onHide = () => { if (document.hidden) setViewing(false); else setViewing(true); };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', () => setViewing(false));
  unsubs.push(() => { clearInterval(viewingTimer); document.removeEventListener('visibilitychange', onHide); setViewing(false); });

  const onVis = () => markRead();
  document.addEventListener('visibilitychange', onVis);
  unsubs.push(() => document.removeEventListener('visibilitychange', onVis));

  async function loadMembers() {
    const ids = conv ? conv.members : (dmOtherUid ? [me.uid, dmOtherUid] : [me.uid]);
    const users = await getUsers(ids);
    members = new Map(users.map((u) => [u.uid, u]));
  }

  function renderHeader() {
    const others = [...members.values()].filter((u) => u.uid !== me.uid);
    const isGroup = conv?.isGroup;
    let title = '';
    if (isGroup) title = conv.name?.trim() || others.map((u) => nickOf(conv, u)).join(', ') || t("그룹");
    else title = nickOf(conv, others[0]);
    const sub = isGroup ? tt("{0}명", conv.members.length) : (others[0]?.username || '');
    const otherFocus = !isGroup && otherFocusUntil > Date.now();
    const act = !isGroup ? activityOf(otherLive ? { ...others[0], ...otherLive } : others[0]) : null;
    // 이름·아이디·사진을 누르면 채팅방 설정으로
    const clickable = h('button', {
      class: 'header-user', style: 'text-align:left',
      onclick: () => { if (conv) go(`#/c/${cid}/info`); else if (others[0]) go(`#/u/${others[0].uid}`); },
    },
    isGroup ? convAvatar(conv || { isGroup }, others.slice(0, 2), 34) : avatarWithDot(otherLive ? { ...others[0], ...otherLive } : others[0], 34),
    h('div', { class: 'names' }, h('div', { class: 'n1 with-chev' }, h('span', { class: 'n1-text' }, title),
      h('span', { class: 'n1-chev', 'aria-hidden': 'true', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M9 5.5l6.5 6.5L9 18.5"/></svg>' })),
      h('div', { class: 'n2' }, act ? h('span', { class: 'act-text' + (act.now ? ' now' : '') }, act.text) : sub, otherFocus ? h('span', { class: 'focus-badge', title: t("지금은 집중하는 중이에요") }, h('span', { html: FOCUS_ICON }), t("집중모드 사용중")) : null)));
    headerSlot.replaceChildren(header({
      back: '#/', titleEl: clickable,
      right: isGroup
        ? h('button', { class: 'icon-btn call-btn', 'aria-label': t("정보"), onclick: () => go(`#/c/${cid}/info`) }, icon('info'))
        : (others[0] && !others[0].missing && !myBlocks.has(others[0].uid) && !dmBlockedMe
          ? h('div', { class: 'call-btns', style: 'display:flex' },
            h('button', { class: 'icon-btn call-btn', 'aria-label': t("음성 통화"), onclick: () => startCall(others[0].uid, false) }, icon('phone')),
            h('button', { class: 'icon-btn call-btn', 'aria-label': t("영상 통화"), onclick: () => startCall(others[0].uid, true) }, icon('video')))
          : null),
    }));
  }

  function renderFooter() {
    if (conv && isRequestForMe(conv)) {
      const other = members.get(conv.members.find((u) => u !== me.uid));
      footer.replaceChildren(h('div', { class: 'request-bar' },
        h('p', {}, tt("{0}님이 메시지를 보내고 싶어해요. 수락하면 상대방이 내가 메시지를 읽었는지 알 수 있어요.", nickOf(conv, other))),
        h('div', { class: 'btns' },
          h('button', { class: 'btn danger', onclick: async () => {
            if (!confirm(t("이 요청을 삭제할까요?"))) return;
            await deleteDoc(convRef).catch((e) => toast(authErrorText(e)));
            go('#/requests', { replace: true });
          } }, t("삭제")),
          h('button', { class: 'btn primary', onclick: () => updateDoc(convRef, { requestFor: arrayRemove(me.uid) }).catch((e) => toast(authErrorText(e))) }, t("수락")),
        )));
      return;
    }
    const dmPartner = conv && !conv.isGroup ? members.get(conv.members.find((u) => u !== me.uid)) : null;
    if (dmPartner && dmPartner.missing) {
      footer.replaceChildren(h('div', { class: 'request-bar' }, h('p', { style: 'margin:0' }, t("탈퇴한 사용자와의 대화예요. 메시지를 보낼 수 없어요."))));
      return;
    }
    const partnerUid = dmPartner?.uid || dmOtherUid;
    if (partnerUid && myBlocks.has(partnerUid)) {
      footer.replaceChildren(h('div', { class: 'request-bar' },
        h('p', {}, t("차단한 사용자예요. 차단을 해제하면 다시 메시지를 주고받을 수 있어요.")),
        h('div', { class: 'btns' }, h('button', { class: 'btn primary', onclick: async () => { await unblockUser(partnerUid); renderHeader(); renderFooter(); } }, t("차단 해제")))));
      return;
    }
    if (partnerUid && dmBlockedMe) {
      footer.replaceChildren(h('div', { class: 'request-bar' }, h('p', { style: 'margin:0' }, t("이 사용자에게는 메시지를 보낼 수 없어요."))));
      return;
    }
    const waiting = conv && !conv.isGroup && (conv.requestFor || []).length > 0;
    composerNote.textContent = waiting ? t("상대방이 요청을 수락하기 전이에요. 메시지는 상대방의 요청함으로 가요.") : '';
    composerNote.style.display = waiting ? '' : 'none';
    if (!footer.contains(composer)) footer.replaceChildren(composer);
  }

  // 공감이 새로 붙거나 바뀐 말풍선만 공감 알약이 통 튀어요
  const reactSig = new Map();
  const reactionPillAnim = (m) => {
    const pill = reactionPill(m);
    const sig = JSON.stringify(m.reactions || {});
    const prev = reactSig.get(m.id);
    reactSig.set(m.id, sig);
    if (pill && animReady && prev !== undefined && prev !== sig) pill.classList.add('pop');
    return pill;
  };
  // 새로 온 말풍선만 통 튀어 오르게 (처음 그릴 때와 다시 그릴 때는 그대로)
  const animSeen = new Map(); let animReady = false; // 메시지 번호 → 모션을 시작한 때
  const ANIM_MS = 820;
  const animClass = (m, mine) => {
    const old = animSeen.get(m.id);
    if (old !== undefined) return old && performance.now() - old < ANIM_MS && !flights.has(m.id) ? (mine ? ' msg-in-me' : ' msg-in') : '';
    animSeen.set(m.id, 0);
    if (!animReady && !m.pending) return '';
    if (!m.pending && Date.now() - ms(m.createdAt) > 60000) return ''; // 예전 메시지를 늦게 받아 온 경우는 그대로
    if (mine && m.pending && flyFrom && !REDUCED() && !document.hidden) { flights.set(m.id, { from: flyFrom, t0: 0, box: null, target: null }); flyFrom = null; return ''; }
    animSeen.set(m.id, performance.now());
    return mine ? ' msg-in-me' : ' msg-in';
  };
  // 모션 도중에 화면이 다시 그려지면, 처음부터가 아니라 하던 데서 이어서
  const animResume = (row, id) => { const t0 = animSeen.get(id); if (t0 && /msg-in/.test(row.className)) row.style.setProperty('--ad', `${Math.round(t0 - performance.now())}ms`); };

  // ----- 보내기 모션 (아이메시지처럼) -----
  //  1) 입력창이 그대로 말풍선 색으로 물들며 오른쪽으로 줄어들고, 떠올라 제자리에 앉아요
  //  2) 그동안 위쪽 대화는 툭 건너뛰지 않고 스프링으로 밀려 올라가요
  //  화면이 도중에 다시 그려져도(전송 완료·읽음·입력 중) 위치와 속도를 이어받아요
  const flights = new Map();  // 메시지 번호 → 날아가는 말풍선
  const shifts = new Map();   // 줄 → { y, v, el }
  let flyFrom = null, flipPre = null, flipDepth = 0, moRaf = 0, moLast = 0;
  const flipKey = (el) => el.dataset.id || (el === typingEl ? 'typing' : '');
  function flipCapture() {
    const map = new Map();
    if (REDUCED() || document.hidden || !msgBox.isConnected) return map;
    const top = msgBox.getBoundingClientRect().top - 60;
    for (let el = msgBox.lastElementChild; el; el = el.previousElementSibling) {
      const b = el.getBoundingClientRect();
      if (b.bottom < top) break;
      const k = flipKey(el);
      if (k) map.set(k, b.top);
    }
    return map;
  }
  function flipPlay(before) {
    const old = new Map(shifts);
    shifts.forEach((s) => { s.el.style.translate = ''; });
    shifts.clear();
    if (!before.size || !animReady) return;
    const box = msgBox.getBoundingClientRect();
    const rows = [];
    for (let el = msgBox.lastElementChild; el; el = el.previousElementSibling) {
      const b = el.getBoundingClientRect();
      if (b.bottom < box.top - box.height * 0.5) break;
      const k = flipKey(el);
      let dy = null;
      if (k) { dy = before.has(k) ? before.get(k) - b.top : 0; if (Math.abs(dy) > box.height) dy = 0; if (!before.has(k) && rows.length === 0) dy = 0; }
      rows.push({ el, k, dy, known: k && before.has(k) });
    }
    // 화면 위쪽에 막 들어온 줄과 시간 표시는 이웃한 줄과 함께 움직이게
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      if (r.el.classList.contains('receipt')) r.dy = rows[i + 1]?.dy ?? 0;
      else if (!r.known && rows.slice(0, i).some((x) => x.known)) r.dy = rows[i - 1].dy;
      r.dy = r.dy || 0;
    }
    rows.forEach((r, i) => {
      if (Math.abs(r.dy) < 0.5) return;
      const key = r.k || 'x' + i;
      shifts.set(key, { el: r.el, y: r.dy, v: old.get(key)?.v || 0 });
      r.el.style.translate = `0 ${r.dy}px`;
    });
    if (shifts.size) moStart();
  }
  // 화면을 바꾸는 일(fn) 앞뒤의 위치 차이를 부드럽게 이어 줌
  function flipDo(fn) {
    if (flipDepth) { fn(); return; }
    const before = distFromBottom < 120 ? flipCapture() : new Map();
    flipDepth++;
    try { fn(); } finally { flipDepth--; }
    flipPlay(before);
  }
  const moStart = () => { if (!moRaf) { moLast = performance.now(); moRaf = requestAnimationFrame(moTick); } };
  const crit = (w, t) => (t <= 0 ? 0 : 1 - (1 + w * t) * Math.exp(-w * t));
  function moTick(now) {
    moRaf = 0;
    const dt = Math.min(0.034, Math.max(0.001, (now - moLast) / 1000)); moLast = now;
    // 밀려 올라가는 줄
    const K = 340, C = 34;
    shifts.forEach((s, key) => {
      for (let i = 0; i < 4; i++) { s.v += (-K * s.y - C * s.v) * dt / 4; s.y += s.v * dt / 4; }
      if (Math.abs(s.y) < 0.2 && Math.abs(s.v) < 6) { s.el.style.translate = ''; shifts.delete(key); }
      else s.el.style.translate = `0 ${s.y.toFixed(2)}px`;
    });
    // 날아가는 말풍선: 먼저 위치를 모두 재고, 그다음 한 번에 옮김
    const host = msgBox.closest('.chat-screen');
    const hostR = flights.size && host ? host.getBoundingClientRect() : null;
    const jobs = [];
    flights.forEach((f, id) => {
      if (!f.target?.isConnected) f.target = msgBox.querySelector(`.msg[data-id="${id}"] .col > .bubble`);
      if (!f.target || !host) { f.box?.remove(); flights.delete(id); return; }
      jobs.push([id, f, f.target.getBoundingClientRect()]);
    });
    jobs.forEach(([id, f, to]) => {
      if (!f.box) {
        const cs = getComputedStyle(f.target);
        const inner = h('span', { class: 'fly-text' });
        f.target.childNodes.forEach((n) => inner.append(n.cloneNode(true)));
        inner.style.width = Math.ceil(to.width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth) + 0.5) + 'px';
        f.bub = h('div', { class: 'bubble' }, inner);
        f.box = h('div', { class: 'fly-msg msg me', 'aria-hidden': 'true' }, f.bub);
        host.append(f.box);
        f.t0 = now;
      }
      const t = (now - f.t0) / 1000;
      if (t > 0.62) {
        f.box.remove(); flights.delete(id);
        f.target.closest('.msg')?.classList.remove('flying');
        msgBox.querySelector('.receipt.wait')?.classList.remove('wait');
        return;
      }
      const a = f.from, px = crit(23, t), py = crit(17, t - 0.035);
      const right = a.right + (to.right - a.right) * px, left = a.left + (to.left - a.left) * px;
      const bottom = a.bottom + (to.bottom - a.bottom) * py, hh = a.height + (to.height - a.height) * px;
      const q = t / 0.16, dip = Math.pow(q * Math.exp(1 - q), 3); // 중간에 살짝 작아졌다가 커지며 앉음
      const st = f.bub.style;
      st.width = (right - left).toFixed(2) + 'px'; st.height = hh.toFixed(2) + 'px';
      st.transform = `translate3d(${(left - hostR.left).toFixed(2)}px,${(bottom - hh - hostR.top).toFixed(2)}px,0) scale(${(1 - 0.17 * dip).toFixed(4)})`;
      st.opacity = String(Math.min(1, 0.5 + t * 8));
    });
    if (shifts.size || flights.size) moRaf = requestAnimationFrame(moTick);
  }
  unsubs.push(() => { cancelAnimationFrame(moRaf); flights.forEach((f) => f.box?.remove()); flights.clear(); shifts.clear(); });

  function renderMessages(forceBottom = false) {
    const nearBottom = distFromBottom < 120;
    const prevTop = msgBox.scrollTop;
    const flipBefore = flipPre || (nearBottom || forceBottom ? flipCapture() : new Map()); flipPre = null;
    const delAt = deletedAtForMe(conv); // 채팅을 나에게서 삭제했다면 그 뒤 메시지만
    const all = [...msgs.filter((m) => !(m.hiddenFor || []).includes(me.uid) && (!delAt || ms(m.createdAt) > delAt)), ...pending.filter((p) => !msgs.some((m) => m.id === p.id))]; // 나에게서 삭제한 건 숨김
    const frag = document.createDocumentFragment();
    const others = [...members.values()].filter((u) => u.uid !== me.uid);
    const isGroup = !!conv?.isGroup;

    // 더 이전 메시지가 있으면 맨 위에 불러오는 표시, 없으면 대화 시작 소개
    if (hasOlder) frag.append(h('div', { class: 'older-loader' }, h('span', { class: 'ol-dot' }), h('span', { class: 'ol-dot' }), h('span', { class: 'ol-dot' })));
    else {
      const intro = h('div', { class: 'chat-intro' });
      if (isGroup) {
        intro.append(h('div', { style: 'display:flex;justify-content:center' }, convAvatar(conv, others.slice(0, 2), 80)),
          h('div', { class: 'n1' }, conv.name?.trim() || t("그룹 채팅")),
          h('div', { class: 'n2' }, others.map((u) => u.username).join(', ')));
      } else if (others[0]) {
        intro.append(h('div', { style: 'display:flex;justify-content:center' }, avatar(others[0], 80)),
          h('div', { class: 'n1' }, nickOf(conv, others[0])),
          h('div', { class: 'n2' }, others[0].username),
          h('div', { style: 'margin-top:12px' }, h('a', { class: 'btn sm', href: `#/u/${others[0].uid}` }, t("프로필 보기"))));
      }
      frag.append(intro);
    }

    // 내 마지막 메시지 (읽음 표시용)
    let myLastIdx = -1;
    receiptEl = null;
    all.forEach((m, i) => { if (m.senderId === me.uid && !m.system) myLastIdx = i; });

    let prevTime = 0;
    let prevSender = null;
    let unreadMarked = false;
    const unreadCount = unreadSince ? all.filter((x) => x.senderId !== me.uid && !x.system && ms(x.createdAt) > unreadSince).length : 0;
    all.forEach((m, i) => {
      const tv = ms(m.createdAt);
      if (tv - prevTime > 60 * 60 * 1000) { frag.append(h('div', { class: 'time-sep' }, timeLabel(m.createdAt))); prevSender = null; }
      if (!unreadMarked && unreadCount && m.senderId !== me.uid && !m.system && tv > unreadSince) {
        unreadMarked = true;
        frag.append(h('div', { class: 'unread-divider' }, h('span', {}, tt("여기서부터 안 읽은 메시지 {0}개", unreadCount))));
        prevSender = null;
      }
      prevTime = tv;
      if (m.system) { frag.append(h('div', { class: 'system' + animClass(m, false) }, tAuto(m.text))); prevSender = null; return; }

      const mine = m.senderId === me.uid;
      const next = all[i + 1];
      const lastOfRun = !next || next.senderId !== m.senderId || next.system || (ms(next.createdAt) - tv > 60 * 60 * 1000);
      const firstOfRun = prevSender !== m.senderId;
      const sender = members.get(m.senderId);

      const bubble = m.image
        ? h('div', { class: 'bubble img' }, h('img', {
          src: m.image, alt: t("사진"), loading: 'lazy',
          style: m.w ? `aspect-ratio:${m.w}/${m.h}` : null,
          onclick: () => showLightbox(m.image, m.createdAt),
        }))
        : m.audio ? voiceBubble(m)
        : m.file ? (/^video\//.test(m.file.type || '') && !m.pending ? videoBubble(m) : fileBubble(m))
        : m.poll ? chatPollBubble(m)
        : m.meet ? meetBubble(m)
        : m.wheel ? wheelBubble(m)
        : m.lots ? lotsBubble(m)
        : m.card ? h('div', { class: 'bubble rich cweather' }, miniCardEl(m.card))
        : m.weather ? h('div', { class: 'bubble rich cweather' }, weatherCard(m.weather))
        : (m.quick && QUICK_KINDS[m.quick])
          ? h('div', { class: `bubble quick-msg q-${m.quick} lv${Math.min(3, Math.max(1, m.level || 1))}`, 'aria-label': QUICK_KINDS[m.quick].preview },
            quickArt(m.quick))
          : (() => { const n = emojiOnlyCount(m.text); return n ? h('div', { class: `bubble emoji-only e${Math.min(n, 4)}` }, m.text) : h('div', { class: 'bubble' }, linkify(m.text)); })();
      if (!m.pending && !m.system && !bubble.classList.contains('msg-actions')) enableBubbleActions(bubble, m, mine);
      const stuckPlane = !mine && m.quick === 'plane';
      if (stuckPlane && planeToFly.has(m.id)) {
        const lv = Math.min(3, Math.max(1, m.level || 1));
        requestAnimationFrame(() => {
          if (!bubble.isConnected) return;
          let t0 = planeToFly.get(m.id);
          if (t0 == null) return;
          const first = !t0;
          if (first) { t0 = performance.now(); planeToFly.set(m.id, t0); }
          const elapsed = performance.now() - t0;
          if (elapsed >= FLY_MS) { planeToFly.delete(m.id); return; }
          flyPlane(bubble, lv, elapsed, first, nickOf(conv, members.get(m.senderId)));
        });
      }

      const col = h('div', { class: 'col' },
        !mine && isGroup && firstOfRun ? h('div', { class: 'sender' }, sender ? nickOf(conv, sender) : '') : null,
        m.replyTo ? replyQuote(m, mine) : null,
        m.story ? storyQuote(m, mine) : null,
        m.editedAt ? h('div', { class: 'edited-tag' }, t("수정됨")) : null,
        bubble,
        reactionPillAnim(m));
      const row = h('div', { class: 'msg' + (mine ? ' me' : '') + (stuckPlane ? ' plane-stuck' : '') + (firstOfRun || m.replyTo || m.story ? ' gap-top' : '') + (m.pending ? ' sending' : '') + animClass(m, mine) });
      row.dataset.id = m.id;
      animResume(row, m.id);
      if (flights.has(m.id)) row.classList.add('flying');
      if (!mine) {
        // 상대 프로필 사진을 누르면 그 사람 프로필로
        row.append(h('div', { class: 'av-slot' }, lastOfRun && sender
          ? h('button', { class: 'av-link', type: 'button', 'aria-label': tt("{0} 프로필 보기", nickOf(conv, sender)), onclick: () => { if (!sender.missing) go(`#/u/${sender.uid}`); } }, avatar(sender, 28))
          : null));
      }
      row.append(col);
      // 왼쪽으로 밀면 보이는 보낸 시간
      row.append(h('div', { class: 'msg-time' }, new Date(ms(m.createdAt) || Date.now()).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' })));
      frag.append(row);

      const held = mine && outbox.get(m.id);
      if (held && held.state !== 'send') {
        row.classList.add('held'); row.classList.remove('sending');
        bubble.addEventListener('click', (e) => { e.preventDefault(); e.stopImmediatePropagation(); openHeldSheet(held); }, true);
        const next = all[i + 1], nx = next && outbox.get(next.id);
        if (held.state === 'fail') frag.append(h('button', { class: 'held-tag fail', type: 'button', onclick: () => openHeldSheet(held) }, t("전송 실패 · 눌러서 다시 보내기")));
        else if (nx?.state !== 'wait') frag.append(h('div', { class: 'held-tag' }, h('i', { html: OB_CLOCK }), online() ? t("전송 대기 · 보내는 중…") : t("전송 대기 · 연결되면 자동으로 보내요")));
      }
      if (i === myLastIdx && conv && !m.pending && !(held && held.state !== 'send')) {
        const readers = conv.members.filter((u) => u !== me.uid && ms(conv.lastRead?.[u]) >= tv);
        receiptEl = h('div', { class: 'receipt' });
        if (!isGroup) {
          receiptInfo = readers.length
            ? { kind: 'read', at: ms(conv.lastRead[readers[0]]) }
            : { kind: 'sent', at: tv };
        } else if (readers.length) {
          receiptInfo = { kind: 'group', text: readers.length === conv.members.length - 1 ? t("모두 읽음") : tt("{0}명 읽음", readers.length) };
        } else {
          receiptInfo = { kind: 'sent', at: tv };
        }
        updateReceipt();
        if (flights.has(m.id)) receiptEl.classList.add('wait'); // 말풍선이 앉은 다음에 나타나게
        frag.append(receiptEl);
      }
      prevSender = m.senderId;
    });

    msgBox.replaceChildren(frag);
    animReady = firstMsgsShown; // 메시지를 받아 오기 전(빈 화면)은 세지 않아요 → 들어갈 때 카드가 흐려지지 않음
    flyFrom = null;
    flipDepth++; updateTyping(true); flipDepth--;
    reapplySwipe();
    // 다시 그려도 스크롤이 맨 위로 튀지 않게: 아래에 있었으면 맨 아래로, 아니면 보던 자리로
    if (forceBottom || nearBottom) scrollToBottom();
    else msgBox.scrollTop = prevTop;
    flipPlay(flipBefore);
    if (flights.size) moStart();
    // 올라가 있는 동안 상대가 보낸 새 메시지 수
    jumpNew = (forceBottom || nearBottom || !awaySince) ? 0
      : all.filter((m) => m.senderId !== me.uid && !m.pending && ms(m.createdAt) > awaySince).length;
    updateJump();
  }

  // 대화 정보 실시간 구독
  unsubs.push(onSnapshot(convRef, async (s) => {
    const first = !convLoaded;
    convLoaded = true;
    conv = s.exists() ? { id: cid, ...s.data({ serverTimestamps: 'estimate' }) } : null;
    // 미니앱에서 '보내기'를 누르고 들어온 경우: 방이 준비되면 카드를 바로 보내요
    if (first && conv && pendingChatShare?.cid === cid) {
      const { data, preview, text } = pendingChatShare; pendingChatShare = null;
      setTimeout(() => send({ ext: { data, preview } })
        .catch((e) => { if (text && e?.code === 'permission-denied') return send({ text }); throw e; }) // 서버 규칙이 아직 카드를 모르면 글로 대신 보냄
        .catch((e) => { console.error(e); toast(t("보내지 못했어요")); }), 350);
    }
    if (unreadSince === null && conv) unreadSince = ms(conv.lastRead?.[me.uid]); // 읽음 처리 전에 한 번만
    if (!conv && !dmOtherUid) {
      headerSlot.replaceChildren(header({ back: '#/', title: t("대화") }));
      msgBox.replaceChildren(h('div', { class: 'empty' }, t("대화를 찾을 수 없어요.")));
      footer.replaceChildren();
      return;
    }
    // 입력 중·보는 중 표시만 바뀐 경우: 입력 중 말풍선만 갱신 (화면 깜빡임·제스처 끊김 방지)
    const sig = conv ? JSON.stringify([conv.quick, conv.theme, conv.nicknames, conv.cover, conv.members, conv.lastRead && Object.fromEntries(Object.entries(conv.lastRead).map(([k, v]) => [k, ms(v)])), conv.requestFor, conv.pins, conv.name]) : '';
    if (!first && sig === renderHeader.lastSig) { updateTyping(); return; }
    renderHeader.lastSig = sig;
    applyTheme(chatScreen, conv);
    updateQuickBtn();
    const memberKey = (conv?.members || []).join();
    if (first || memberKey !== renderHeader.lastKey) {
      await loadMembers();
      renderHeader.lastKey = memberKey;
    }
    renderHeader();
    renderPinBar();
    renderFooter();
    if (conv) startMessages();
    if (conv && !viewingOn && !document.hidden) setViewing(true);
    renderMessages(first);
    markRead();
  }, (e) => {
    console.error(e);
    headerSlot.replaceChildren(header({ back: '#/', title: t("대화") }));
    msgBox.replaceChildren(h('div', { class: 'empty' }, t("이 대화를 볼 수 없어요.")));
    footer.replaceChildren();
  }));

  return () => { obWatchers.delete(syncOutbox); unsubs.forEach((u) => u()); if (unsubMsgs) unsubMsgs(); clearInterval(receiptTimer); };
}

// ---------------------------------------------------------------------
//  ④ 그룹 정보
// ---------------------------------------------------------------------
function viewChatInfo(cid) {
  setTabs(null);
  const convRef = doc(db, 'conversations', cid);
  const body = h('div', { class: 'scroll chat-settings' });
  const screen = h('div', { class: 'screen' }, header({ back: `#/c/${cid}`, title: t("채팅방 설정") }), body);
  mount(screen);
  let conv = null;
  let busy = false;

  function systemMsg(b, text) {
    const now = serverTimestamp();
    b.set(doc(collection(convRef, 'messages')), { senderId: me.uid, text, system: true, createdAt: now });
    return { updatedAt: now, lastMessage: { text, senderId: me.uid, at: now, system: true, image: false } };
  }
  // 설정 변경 + 채팅방에 안내 메시지 한 줄
  async function change(update, text) {
    if (busy) return;
    busy = true;
    try {
      const b = writeBatch(db);
      const extra = systemMsg(b, text);
      b.update(convRef, { ...update, ...extra });
      await b.commit();
    } catch (e) { toast(authErrorText(e)); } finally { busy = false; }
  }

  // ----- 테마 -----
  function themeSection() {
    const cur = themeOf(conv);
    return h('div', {},
      h('div', { class: 'section-title' }, t("테마")),
      h('div', { class: 'theme-grid' }, ...CHAT_THEMES.map((t) => h('button', {
        class: 'theme-swatch' + (t.id === cur.id ? ' on' : ''), 'aria-label': tt("{0} 테마", t.name),
        onclick: () => { if (t.id !== cur.id) change({ theme: t.id }, tk("{0}님이 테마를 '{1}'(으)로 바꿨어요", displayName(me), toKo(t.name))); },
      },
      h('span', { class: 'sw', style: `background:${t.me}` }, t.id === cur.id ? h('span', { class: 'check', html: '<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' }) : null),
      h('span', { class: 'nm' }, t.name)))));
  }

  // ----- 이 채팅 알림 끄기 (나에게만 적용) -----
  function muteSection() {
    const sw = h('input', { type: 'checkbox', class: 'switch-input', checked: isMuted(conv) });
    sw.addEventListener('change', async () => {
      sw.disabled = true;
      try { await setConvMuted(conv, sw.checked); } catch (e) { sw.checked = !sw.checked; toast(authErrorText(e)); }
      finally { sw.disabled = false; }
    });
    return h('div', {},
      h('div', { class: 'section-title' }, t("알림")),
      h('label', { class: 'toggle-row', style: 'margin:0 16px' },
        h('div', {}, h('div', { class: 't' }, t("메시지 알림 끄기")), h('div', { class: 'd' }, t("이 채팅에 새 메시지가 와도 알림이 오지 않아요. 종이비행기·노크 알림은 와요. 나에게만 적용돼요."))),
        sw));
  }

  // ----- 빠른 버튼 (입력창이 비었을 때 보내기 자리에 나오는 버튼) -----
  function quickSection() {
    const cur = quickOf(conv);
    return h('div', {},
      h('div', { class: 'section-title' }, t("빠른 버튼")),
      h('div', { class: 'hint', style: 'padding:0 16px 8px' }, t("입력창이 비어 있을 때 보내기 자리에 나와요. 꾹 누르면 더 세게 보내요.")),
      h('div', { class: 'quick-choices' }, ...['plane', 'knock'].map((k) => [k, QUICK_KINDS[k]]).map(([k, q]) => h('button', {
        class: 'quick-choice' + (k === cur ? ' on' : ''),
        onclick: () => { if (k !== cur) change({ quick: k }, tk("{0}님이 빠른 버튼을 '{1}'(으)로 바꿨어요", displayName(me), toKo(q.name))); },
      }, h('span', { class: 'qc-ic' }, quickArt(k)), h('span', {}, q.name + (k === 'plane' ? t(" (기본)") : ''))))));
  }

  // ----- 별명 (이 채팅방 멤버에게만 보여요) -----
  function nicknameSection(users) {
    return h('div', {},
      h('div', { class: 'section-title' }, t("별명")),
      h('div', { class: 'hint', style: 'padding:0 16px 6px' }, t("이 채팅방 사람들에게만 보여요.")),
      ...users.map((u) => {
        const nick = conv.nicknames?.[u.uid] || '';
        return h('button', { class: 'row', style: 'width:100%;text-align:left', onclick: () => {
          const v = prompt(tt("{0} 별명 (비우면 지워져요)", u.uid === me.uid ? t("내") : tt("{0}님의", displayName(u))), nick);
          if (v === null) return;
          const name = v.trim().slice(0, 30);
          if (name === nick) return;
          const who = u.uid === me.uid ? tk("자신") : tk("{0}님", displayName(u));
          change({ [`nicknames.${u.uid}`]: name || deleteField() },
            name ? tk("{0}님이 {1}의 별명을 '{2}'(으)로 정했어요", displayName(me), who, name) : tk("{0}님이 {1}의 별명을 지웠어요", displayName(me), who));
        } },
        avatar(u, 44),
        h('div', { class: 'main' },
          h('div', { class: 'l1' }, nick || displayName(u), u.uid === me.uid ? t(" (나)") : ''),
          h('div', { class: 'l2' }, nick ? `${displayName(u)} · ${u.username}` : t("별명 정하기"))),
        h('span', { class: 'chev', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M9 6l6 6-6 6"/></svg>' }));
      }));
  }

  // ----- 단체방 표지 -----
  function coverSection() {
    const file = h('input', { type: 'file', accept: 'image/*', style: 'display:none', onchange: async () => {
      const f = file.files[0]; file.value = '';
      if (!f) return;
      try {
        const { url } = await compressImage(f, 400, 70000, true);
        await change({ cover: url }, tk("{0}님이 채팅방 표지를 바꿨어요", displayName(me)));
      } catch (e) { toast(e.message || t("사진을 불러오지 못했어요")); }
    } });
    return h('div', {},
      h('div', { class: 'section-title' }, t("채팅방 표지")),
      h('div', { class: 'cover-row' },
        conv.cover ? h('div', { class: 'avatar', style: 'width:64px;height:64px' }, h('img', { src: conv.cover, alt: '' })) : h('div', { class: 'cover-empty' }, t("표지 없음")),
        h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' },
          h('button', { class: 'btn sm primary', onclick: () => file.click() }, conv.cover ? t("표지 바꾸기") : t("표지 사진 고르기")),
          conv.cover ? h('button', { class: 'btn sm', onclick: () => {
            if (confirm(t("표지를 지울까요?"))) change({ cover: deleteField() }, tk("{0}님이 채팅방 표지를 지웠어요", displayName(me)));
          } }, t("지우기")) : null),
        file));
  }

  // ----- 그룹 이름 / 멤버 / 사람 추가 / 나가기 -----
  function groupSection(users) {
    const nameIn = h('input', { class: 'field', value: conv.name || '', placeholder: t("그룹 이름"), maxlength: '40' });
    const saveBtn = h('button', { class: 'btn sm primary nowrap', onclick: () => {
      const name = nameIn.value.trim().slice(0, 40);
      if (name === (conv.name || '')) return;
      change({ name }, name ? tk("{0}님이 그룹 이름을 \"{1}\"(으)로 바꿨어요", displayName(me), name) : tk("{0}님이 그룹 이름을 지웠어요", displayName(me)))
        .then(() => toast(t("저장했어요")));
    } }, t("저장"));
    return [
      h('div', { class: 'section-title' }, t("그룹 이름")),
      h('div', { style: 'display:flex;gap:8px;align-items:center;padding:0 16px' }, nameIn, saveBtn),
      h('div', { class: 'section-title' }, tt("멤버 {0}명", users.length)),
      ...users.map((u) => h('a', { class: 'row', href: `#/u/${u.uid}` }, avatar(u, 44),
        h('div', { class: 'main' }, h('div', { class: 'l1' }, nickOf(conv, u) + (u.uid === me.uid ? t(" (나)") : '')), h('div', { class: 'l2' }, u.username)))),
      h('div', { style: 'padding:16px;display:flex;flex-direction:column;gap:8px' },
        h('button', { class: 'btn block', onclick: () => {
          if (viewCleanup) { viewCleanup(); }
          viewCleanup = null;
          mount(userPicker({
            title: t("사람 추가"), back: `#/c/${cid}/info`, actionLabel: t("추가"), exclude: conv.members, allowGroupName: false,
            onDone: async (added) => {
              const b = writeBatch(db);
              const extra = systemMsg(b, tk("{0}님이 {1}님을 초대했어요", displayName(me), added.map(displayName).join(', ')));
              b.update(convRef, { members: arrayUnion(...added.map((u) => u.uid)), ...extra });
              await b.commit();
              go(`#/c/${cid}`, { replace: true });
            },
          }));
        } }, t("사람 추가")),
        h('button', { class: 'btn block danger', onclick: async () => {
          if (!confirm(t("채팅방에서 나갈까요?"))) return;
          try {
            const b1 = writeBatch(db);
            b1.update(convRef, systemMsg(b1, tk("{0}님이 나갔어요", displayName(me))));
            await b1.commit();
            await updateDoc(convRef, { members: arrayRemove(me.uid) });
            go(HOME);
          } catch (e) { toast(authErrorText(e)); }
        } }, t("채팅방 나가기"))),
    ];
  }

  const unsub = onSnapshot(convRef, async (s) => {
    if (!s.exists()) { body.replaceChildren(h('div', { class: 'empty' }, t("대화를 찾을 수 없어요."))); return; }
    conv = { id: cid, ...s.data() };
    if (!conv.members.includes(me.uid)) { go(HOME, { replace: true }); return; }
    applyTheme(screen, conv);
    const users = await getUsers(conv.members);
    const others = users.filter((u) => u.uid !== me.uid);
    const sorted = [...others, ...users.filter((u) => u.uid === me.uid)];
    const top = h('div', { class: 'chat-intro', style: 'padding-top:20px' },
      h('div', { style: 'display:flex;justify-content:center' }, convAvatar(conv, conv.isGroup ? others.slice(0, 2) : others, 88)),
      h('div', { class: 'n1' }, conv.isGroup ? (conv.name?.trim() || others.map((u) => nickOf(conv, u)).join(', ') || t("그룹")) : nickOf(conv, others[0])),
      h('div', { class: 'n2' }, conv.isGroup ? tt("{0}명", conv.members.length) : (others[0]?.username || '')),
      !conv.isGroup && others[0] && !others[0].missing
        ? h('div', { style: 'margin-top:12px' }, h('a', { class: 'btn sm', href: `#/u/${others[0].uid}` }, t("프로필 보기")))
        : null);
    // 다시 그려도 스크롤 위치 유지
    const y = body.scrollTop;
    body.replaceChildren(...[
      top,
      muteSection(),
      themeSection(),
      quickSection(),
      nicknameSection(sorted),
      conv.isGroup ? coverSection() : null,
      ...(conv.isGroup ? groupSection(sorted) : []),
      h('div', { style: 'height:32px' }),
    ].filter(Boolean));
    body.scrollTop = y;
  }, () => body.replaceChildren(h('div', { class: 'empty' }, t("이 대화를 볼 수 없어요."))));
  return unsub;
}

// ---------------------------------------------------------------------
//  ⑤ 검색
// ---------------------------------------------------------------------
function viewSearch() {
  setTabs('search');
  const input = h('input', { class: 'field', placeholder: inFocus() ? t("아이디 또는 이름 검색") : t("사람, 엽서, #태그 검색"), autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', type: 'search' });
  const list = h('div', { class: 'scroll' });
  let timer, searching = !!lastSearch || inFocus();
  // 검색창 아래: 엽서 피드 (검색창을 누르면 최근 검색/검색 결과로 바뀜). 집중모드 중엔 피드 없음
  const fab = inFocus() ? null : h('a', { class: 'th-fab', href: '#/write', 'aria-label': t("새 엽서 쓰기"), html: TH_IC.pen });
  // 엽서는 전체·음악·글 세 칸. 칸마다 색과 화면이 달라요
  const spaces = inFocus() ? null : h('div', { class: 'th-tabs sp-tabs no-tab-swipe', role: 'tablist' }, h('div', { class: 'th-pill', 'aria-hidden': 'true' }));
  let scr = null; const spTop = {};
  const feed = inFocus() ? null : threadFeed((k) => {
    const [to, l] = thSpace === 'music' ? ['#/music/new', t("내 음악 올리기")] : k === 'town' ? ['#/town/write', t("동네 글 쓰기")] : ['#/write', t("새 엽서 쓰기")];
    fab.setAttribute('href', to); fab.setAttribute('aria-label', l); fab.innerHTML = thSpace === 'music' ? SP_IC.up : TH_IC.pen;
    paintSp();
  });
  function paintSp() {
    spaces.querySelectorAll('button').forEach((b) => { const on = b.dataset.k === thSpace; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
    if (!spaces.classList.contains('drag')) spaces.style.setProperty('--i', TH_SPACES.indexOf(thSpace));
    if (scr) { scr.dataset.sp = searching ? '' : thSpace; scr.classList.toggle('mroom', scr.dataset.sp === 'music'); if (!offTarget && currentTab === 'search') muTabs(); }
  }
  const goSpace = (k) => {
    const d = Math.sign(TH_SPACES.indexOf(k) - TH_SPACES.indexOf(thSpace));
    if (!d) { list.scrollTo({ top: 0, behavior: REDUCED() ? 'auto' : 'smooth' }); return; }
    const was = thSpace, head = scr.firstElementChild, bg = [head, list].map((e) => getComputedStyle(e).backgroundColor);
    spTop[was] = list.scrollTop; thSpace = k; haptic(); feed.space(); list.scrollTop = spTop[k] || 0;
    if (REDUCED()) return;
    // 그래픽 칩이 혼자 그릴 수 있는 것(위치·투명도)만 움직여요. 긴 목록 대신 화면 크기만 한 판을 밀어요
    list.animate([{ transform: `translate3d(${d * 42}%, 0, 0)`, opacity: 0 }, { transform: 'translate3d(0, 0, 0)', opacity: 1 }], { duration: 400, easing: 'cubic-bezier(.22,1,.36,1)' });
    if (was !== 'music' && k !== 'music') return; // 배경색이 달라질 때만: 이전 색 막을 걷어내요
    if (/^rgba\(.*, 0\)$|^transparent$/.test(bg[1])) return; // 배경이 그림인 스타일은 막 없이
    bg[0] = bg[1];
    [head, scr].forEach((e, n) => {
      const v = h('div', { class: 'sp-veil' + (n ? ' body' : ''), style: `background:${bg[n]}` }); e.prepend(v);
      v.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 320, easing: 'ease-out', fill: 'forwards' }).onfinish = () => v.remove();
    });
  };
  if (feed) feed.toMusic = () => goSpace('music');
  scr = h('div', { class: 'screen search-screen' },
    h('div', { class: 'header' }, h('div', { class: 'search-box' }, clearable(input)), spaces),
    list, fab);
  if (spaces) {
    for (const [k, l, ic] of [['all', t("전체"), SP_IC.all], ['music', t("음악"), SP_IC.music], ['posts', t("포스트"), SP_IC.posts]]) spaces.append(h('button', { type: 'button', role: 'tab', 'data-k': k, onclick: () => goSpace(k) }, h('i', { html: ic, 'aria-hidden': 'true' }), l));
    dragSeg(spaces, () => TH_SPACES.indexOf(thSpace), (i) => goSpace(TH_SPACES[i])); paintSp();
  }
  mount(scr);
  enablePullToRefresh(list);
  // 집중모드 중에는 프로필(담벼락·Q&A) 대신 바로 그 사람과의 채팅으로
  const target = (u) => (inFocus() ? `#/c/${dmId(me.uid, u.uid)}` : `#/u/${u.uid}`);
  const setQ = (q) => { input.value = q; lastSearch = q; if (q) addRecentKw(q); input.focus(); render(q); };
  const render = (q) => {
    if (fab) { fab.hidden = spaces.hidden = searching; paintSp(); }
    if (!q && !searching) { list.replaceChildren(feed); return; }
    if (!q) { renderSearchHome(list, target, setQ); return; }
    renderSearchResults(list, q, target, () => render(input.value.trim()));
  };
  input.addEventListener('focus', () => { if (!searching) { searching = true; render(input.value.trim()); } });
  // 검색창에서 빠져나오고 검색어가 없으면 다시 피드 (최근 검색을 누를 틈을 조금 둠)
  input.addEventListener('blur', () => setTimeout(() => {
    if (feed && !input.value.trim() && document.activeElement !== input && list.isConnected) { searching = false; lastSearch = ''; render(''); }
  }, 250));
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    lastSearch = q;
    timer = setTimeout(() => render(q), 250);
  });
  // 엔터(검색): 최근 검색어에 저장하고 키보드 내림
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const q = input.value.trim(); if (q) { addRecentKw(q); input.blur(); } } });
  if (lastSearch) input.value = lastSearch;
  render(lastSearch);
  // 피드가 있으면 키보드를 저절로 띄우지 않아요
  if (!feed && !justRefreshed && Date.now() - lastTabSwipeAt > 800) setTimeout(() => input.focus(), 50);
  return () => { clearTimeout(timer); feed?.stop(); };
}

// =====================================================================
//  동영상 (디엠·엽서 공용): 600KB씩 조각내서 Firestore 에 저장, 볼 때 다시 이어 붙여요.
//  - 한 번에 영상 하나만 크게 틀어요. 다음 영상이 줄줄이 이어지는 기능은 일부러 넣지 않았어요.
// =====================================================================
const VIDEO_MAX_BYTES = 30 * 1024 * 1024;   // 영상 최대 30MB (= 52조각)
const b64buf = (buf) => { let s2 = ''; const a = new Uint8Array(buf); for (let i = 0; i < a.length; i += 0x8000) s2 += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s2); };
const fmtClip = (sec) => { sec = Math.max(0, Math.round(sec || 0)); return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`; };
// 첫 장면 미리보기(작은 JPEG)·길이·크기
function videoMeta(file) {
  return new Promise((ok) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    let done = false;
    const finish = (r) => { if (done) return; done = true; URL.revokeObjectURL(url); ok(r); };
    const timer = setTimeout(() => finish({ thumb: '', dur: Number.isFinite(v.duration) ? v.duration : 0, w: v.videoWidth || 0, h: v.videoHeight || 0 }), 8000);
    v.addEventListener('loadedmetadata', () => { try { v.currentTime = Math.min(0.5, (v.duration || 1) / 3); } catch { /* 무시 */ } });
    v.addEventListener('seeked', () => {
      try {
        const r = Math.min(1, 480 / Math.max(v.videoWidth, v.videoHeight));
        const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(v.videoWidth * r)); c.height = Math.max(1, Math.round(v.videoHeight * r));
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        let q = 0.72, thumb = c.toDataURL('image/jpeg', q);
        while (thumb.length > 100000 && q > 0.3) { q -= 0.15; thumb = c.toDataURL('image/jpeg', q); }
        clearTimeout(timer);
        finish({ thumb: thumb.length <= 110000 ? thumb : '', dur: v.duration || 0, w: v.videoWidth, h: v.videoHeight });
      } catch { clearTimeout(timer); finish({ thumb: '', dur: v.duration || 0, w: v.videoWidth || 0, h: v.videoHeight || 0 }); }
    }, { once: true });
    v.addEventListener('error', () => { clearTimeout(timer); finish({ thumb: '', dur: 0, w: 0, h: 0 }); });
  });
}
// colRef 아래 `${id}_${번호}` 문서로 조각 올리기
async function uploadChunks(colRef, id, file, onPct) {
  const n = Math.ceil(file.size / FILE_CHUNK);
  for (let i = 0; i < n; i++) {
    const buf = await file.slice(i * FILE_CHUNK, Math.min(file.size, (i + 1) * FILE_CHUNK)).arrayBuffer();
    await setDoc(doc(colRef, `${id}_${i}`), { by: me.uid, d: b64buf(buf) });
    onPct?.(Math.round(((i + 1) / n) * 100));
  }
  return n;
}
const videoBlobCache = new Map();
async function loadChunks(colRef, id, n, type) {
  if (videoBlobCache.has(id)) return videoBlobCache.get(id);
  const parts = await Promise.all(Array.from({ length: Math.min(FILE_MAX_CHUNKS, n || 0) }, (_, i) => getDoc(doc(colRef, `${id}_${i}`))));
  if (parts.some((p) => !p.exists())) throw new Error('missing');
  const bytes = parts.map((p) => { const bin = atob(p.data().d || ''); const a = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i); return a; });
  const blob = new Blob(bytes, { type: type || 'video/mp4' });
  videoBlobCache.set(id, blob);
  return blob;
}
// 영상 한 개만 크게 보기 (닫기 · 저장). 넘겨서 다음 영상 보기 없음.
function openVideoViewer(meta, getBlob) {
  const box = h('div', { class: 'vv-stage' }, meta.thumb ? h('img', { class: 'vv-poster', src: meta.thumb, alt: '' }) : '', h('div', { class: 'vv-load' }, h('div', { class: 'spinner' }), h('span', {}, t("영상을 불러오는 중…"))));
  let url = '', blob = null;
  const close = () => { back.remove(); document.removeEventListener('keydown', onKey); if (url) setTimeout(() => URL.revokeObjectURL(url), 500); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const save = h('button', { class: 'vv-btn', type: 'button', disabled: true, onclick: async () => {
    if (!blob) return;
    const name = meta.name || `video.${(meta.type || 'video/mp4').split('/')[1] || 'mp4'}`;
    const file = new File([blob], name, { type: blob.type });
    if (window.matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file] }); return; } catch (e) { if (e?.name === 'AbortError') return; } }
    const a = h('a', { href: url, download: name, style: 'display:none' }); document.body.append(a); a.click(); a.remove(); toast(t("영상을 저장했어요"));
  } }, t("저장"));
  const back = h('div', { class: 'vv-back' },
    h('div', { class: 'vv-top' }, h('button', { class: 'vv-btn', type: 'button', 'aria-label': t("닫기"), onclick: close }, '✕'), save),
    box);
  document.body.append(back);
  document.addEventListener('keydown', onKey);
  getBlob().then((b) => {
    if (!back.isConnected) return;
    blob = b; url = URL.createObjectURL(b); save.disabled = false;
    const v = h('video', { class: 'vv-video', src: url, controls: true, playsinline: true, autoplay: true });
    v.setAttribute('playsinline', ''); v.setAttribute('webkit-playsinline', '');
    // 끝나도 다음 영상으로 넘어가지 않아요 (그냥 멈춤)
    box.replaceChildren(v);
    v.play().catch(() => {});
  }).catch((e) => {
    console.warn(e);
    box.replaceChildren(h('div', { class: 'vv-load' }, e?.message === 'missing' ? t("영상이 지워졌거나 아직 다 올라가지 않았어요.") : t("영상을 불러오지 못했어요.")));
  });
}
// ── 어느 기기에서나 재생되게: 보내기 전에 H.264 MP4로 바꾸기 ────────────
//  아이폰 영상(HEVC/MOV)은 일부 안드로이드·PC에서 재생이 안 돼요. 그래서 보내는 쪽 폰에서
//  영상을 한 번 재생하며 H.264 MP4(긴 변 1280px)로 다시 녹화해요 (영상 길이만큼 걸려요).
//  용량도 줄어서 30MB를 넘는 영상도 3분까지는 보낼 수 있어요.
const VIDEO_MAX_SEC = 180;
const MP4_TYPES = ['video/mp4;codecs=avc1.42E01F,mp4a.40.2', 'video/mp4;codecs=avc1', 'video/mp4'];
function mp4RecType() {
  if (!window.MediaRecorder?.isTypeSupported) return '';
  const list = window.__allowWebmTest ? [...MP4_TYPES, 'video/webm'] : MP4_TYPES; // (시험용: 브라우저에 H.264 녹화가 없을 때)
  return list.find((t) => MediaRecorder.isTypeSupported(t)) || '';
}
// HEVC 인지: 파일 앞뒤 2MB 안에서 'hvc1'/'hev1' 표시를 찾아요 (MP4/MOV 의 영상 설명 칸)
async function isHevc(file) {
  const look = async (a, b) => { const t = new Uint8Array(await file.slice(a, b).arrayBuffer()); for (let i = 0; i < t.length - 3; i++) { if (t[i] === 0x68 && (t[i + 1] === 0x76 || t[i + 1] === 0x65) && (t[i + 2] === 0x63 || t[i + 2] === 0x76) && (t[i + 3] === 0x31)) { const s = String.fromCharCode(t[i], t[i + 1], t[i + 2], t[i + 3]); if (s === 'hvc1' || s === 'hev1') return true; } } return false; };
  try { return (await look(0, 2 * 1048576)) || (file.size > 2 * 1048576 && (await look(file.size - 2 * 1048576, file.size))); } catch { return false; }
}
async function videoNeedsConvert(file) {
  if (/quicktime/.test(file.type) || file.size > VIDEO_MAX_BYTES) return true;
  return isHevc(file);
}
function transcodeToMp4(file, ac, onPct, signal) {
  return new Promise((resolve, reject) => {
    const type = mp4RecType();
    if (!type) { reject(new Error('no-recorder')); return; }
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    v.playsInline = true; v.setAttribute('playsinline', ''); v.preload = 'auto'; v.src = url;
    let rec = null, stopped = false, raf = 0;
    const cleanup = () => { cancelAnimationFrame(raf); try { v.pause(); } catch { /* 무시 */ } URL.revokeObjectURL(url); };
    signal?.addEventListener('abort', () => { stopped = true; try { rec?.stop(); } catch { /* 무시 */ } cleanup(); reject(new Error('abort')); });
    v.addEventListener('error', () => { cleanup(); reject(new Error('decode')); });
    v.addEventListener('loadedmetadata', async () => {
      const dur = v.duration || 0;
      if (!dur || dur > VIDEO_MAX_SEC + 1) { cleanup(); reject(new Error(dur ? 'too-long' : 'decode')); return; }
      const r = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(2, Math.round(v.videoWidth * r / 2) * 2); c.height = Math.max(2, Math.round(v.videoHeight * r / 2) * 2);
      const ctx = c.getContext('2d');
      const tracks = [...c.captureStream(30).getVideoTracks()];
      try { // 소리: 스피커로는 안 나가고 녹화로만 들어가요
        const src = ac.createMediaElementSource(v), dest = ac.createMediaStreamDestination();
        src.connect(dest); tracks.push(...dest.stream.getAudioTracks());
      } catch (e) { console.warn('소리 없이 변환', e); v.muted = true; }
      // 30MB 안에 들어가게 화질(비트레이트)을 맞춰요
      const vbr = Math.max(600_000, Math.min(2_500_000, Math.floor((28 * 1048576 * 8) / dur) - 128_000));
      rec = new MediaRecorder(new MediaStream(tracks), { mimeType: type, videoBitsPerSecond: vbr, audioBitsPerSecond: 128_000 });
      const parts = [];
      rec.ondataavailable = (e) => { if (e.data?.size) parts.push(e.data); };
      rec.onstop = () => {
        cleanup();
        if (stopped) return;
        const mime = type.split(';')[0];
        const out = new File(parts, (file.name || 'video').replace(/\.[^.]+$/, '') + (mime === 'video/mp4' ? '.mp4' : '.webm'), { type: mime });
        out.size ? resolve(out) : reject(new Error('empty'));
      };
      const draw = () => { ctx.drawImage(v, 0, 0, c.width, c.height); onPct?.(Math.min(99, Math.round((v.currentTime / dur) * 100))); if (!v.ended && !stopped) raf = requestAnimationFrame(draw); };
      v.addEventListener('ended', () => { onPct?.(100); setTimeout(() => { try { rec.state !== 'inactive' && rec.stop(); } catch { /* 무시 */ } }, 150); }, { once: true });
      try { await ac.resume?.(); await v.play(); } catch (e) { cleanup(); reject(new Error('play')); return; }
      rec.start(1000);
      draw();
    }, { once: true });
  });
}
// 고른 영상을 보낼 수 있는 모양으로: 필요하면 "변환할까요?" 묻고 변환 → 결과 File (취소하면 null)
//  ac: 사용자가 버튼을 누른 순간 만든 AudioContext (아이폰에서 소리를 녹화하려면 필요)
async function prepareVideo(file) {
  const need = await videoNeedsConvert(file);
  const canRec = !!mp4RecType();
  if (!need) return file;
  if (!canRec) {
    if (file.size > VIDEO_MAX_BYTES) { toast(t("30MB보다 큰 영상은 보낼 수 없어요. 짧게 자르거나 화질을 낮춰 주세요")); return null; }
    return file; // 이 브라우저는 변환을 못 해서 그대로 보내요
  }
  return new Promise((resolve) => {
    const back = h('div', { class: 'sheet-back fixed vc-back' });
    const sheet = h('div', { class: 'sheet vc-sheet' });
    const finish = (r) => { back.remove(); resolve(r); };
    const tooBig = file.size > VIDEO_MAX_BYTES;
    const ask = () => sheet.replaceChildren(
      h('div', { class: 'qa-sheet-t' }, t("모든 기기에서 볼 수 있게 바꿀까요?")),
      h('div', { class: 'vc-txt' }, tooBig
        ? t("30MB보다 큰 영상이라 보내기 전에 화질을 맞춰 바꿔야 해요. 영상 길이만큼 걸려요 (최대 3분 영상).")
        : t("아이폰 영상(HEVC)은 일부 안드로이드·PC에서 재생이 안 돼요. 어디서나 재생되는 형식(H.264)으로 바꿔서 보낼게요. 영상 길이만큼 걸려요.")),
      h('button', { class: 'btn primary block', onclick: start }, t("바꿔서 보내기")),
      tooBig ? '' : h('button', { class: 'btn block vc-raw', onclick: () => finish(file) }, t("그대로 보내기")),
      h('button', { class: 'menu-item cancel', onclick: () => finish(null) }, t("취소")));
    function start() {
      // 버튼을 누른 이 순간에 소리 장치를 켜요 (아이폰은 누를 때만 허락)
      let ac = null; try { ac = new (window.AudioContext || window.webkitAudioContext)(); ac.resume?.(); } catch { /* 소리 없이 */ }
      const bar = h('i', {}), pct = h('b', {}, '0%');
      const abort = new AbortController();
      sheet.replaceChildren(
        h('div', { class: 'qa-sheet-t' }, t("영상을 바꾸는 중…")),
        h('div', { class: 'vc-txt' }, t("화면을 켜 둔 채로 잠시만 기다려 주세요.")),
        h('div', { class: 'vc-bar' }, bar), h('div', { class: 'vc-pct' }, pct),
        h('button', { class: 'menu-item cancel', onclick: () => { abort.abort(); finish(null); } }, t("취소")));
      transcodeToMp4(file, ac || { createMediaElementSource() { throw new Error('no-ac'); } }, (p) => { bar.style.width = `${p}%`; pct.textContent = `${p}%`; }, abort.signal)
        .then((out) => {
          try { ac?.close?.(); } catch { /* 무시 */ }
          if (out.size > VIDEO_MAX_BYTES) { toast(t("바꿔도 30MB가 넘어요. 더 짧게 잘라 주세요")); finish(null); return; }
          finish(out);
        })
        .catch((e) => {
          try { ac?.close?.(); } catch { /* 무시 */ }
          if (e?.message === 'abort') return;
          console.warn('변환 실패', e);
          if (e?.message === 'too-long') { toast(t("3분보다 긴 영상은 보낼 수 없어요")); finish(null); return; }
          if (!tooBig) { toast(t("바꾸지 못해서 원래 영상으로 보내요")); finish(file); } else { toast(t("영상을 바꾸지 못했어요")); finish(null); }
        });
    }
    ask();
    back.append(sheet);
    document.body.append(back);
  });
}

// 미리보기 카드 (첫 장면 + ▶ + 길이)
function videoThumb(meta, onOpen, cls = '') {
  const ar = meta.w && meta.h ? `aspect-ratio:${meta.w}/${meta.h}` : 'aspect-ratio:16/9';
  return h('div', { class: `vthumb ${cls}`, style: ar, role: 'button', 'aria-label': t("동영상 재생"), onclick: (e) => { e.preventDefault(); e.stopPropagation(); onOpen(); } },
    meta.thumb ? h('img', { src: meta.thumb, alt: '', loading: 'lazy' }) : h('div', { class: 'vthumb-blank' }),
    h('span', { class: 'vthumb-play', html: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 001.5.9l10.4-6.5a1 1 0 000-1.8L9.5 4.6A1 1 0 008 5.5z"/></svg>' }),
    meta.dur ? h('span', { class: 'vthumb-dur' }, fmtClip(meta.dur)) : '');
}

// =====================================================================
//  엽서 (검색 탭 아래, 누구나 읽는 짧은 글 피드)
//  화면 이름은 '엽서', 저장 위치(컬렉션) 이름은 threads 그대로예요.
//  threads/{id} = { uid, text, tags[], image, video?, pub, likes[], replyCount, createdAt }
//    video = { id, n, size, type, dur, w, h, thumb } — 영상 조각은 tmedia/{id}_{번호}
//    id 는 '최신 글일수록 작은 값'이라 기본 정렬(문서 id 순)만으로 최신 글부터 나와요 (복합 색인 필요 없음).
//    pub: 공개 계정이 쓴 글이면 true → 누구나 봄 / 비공개 계정의 글은 나와 수락된 팔로워만 봄.
//  threads/{id}/replies/{rid} = { uid, text, createdAt }
// =====================================================================
const TH_MAX = 500;
const TH_IC = {
  reply: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M20 11.5a8 8 0 01-11.6 7.1L4 20l1.4-4.1A8 8 0 1120 11.5z"/></svg>',
  share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 3L10 14"/><path d="M21 3l-7 18-4-7-7-4z"/></svg>',
  more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
  pen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/></svg>',
};
const thNewId = () => String(9999999999999 - Date.now()).padStart(13, '0') + Math.random().toString(36).slice(2, 6);
const thUsers = new Map();
async function thLoadUsers(uids) {
  const need = [...new Set(uids)].filter((u) => !thUsers.has(u));
  if (!need.length) return false;
  (await getUsers(need)).forEach((u, i) => thUsers.set(need[i], u || { uid: need[i], username: t("(알 수 없음)") }));
  return true;
}
const thUser = (uid) => thUsers.get(uid) || { uid, username: '…' };
const thVisible = (p) => !myBlocks.has(p.uid);
async function thToggleLike(p, btn) {
  const on = !(p.likes || []).includes(me.uid);
  p.likes = on ? [...(p.likes || []), me.uid] : (p.likes || []).filter((x) => x !== me.uid);
  thPaintLike(btn, p);
  try {
    await updateDoc(doc(db, 'threads', p.id), { likes: on ? arrayUnion(me.uid) : arrayRemove(me.uid) });
    // 글쓴이에게 알림 (취소하면 알림도 지움)
    if (on) sendNotif(p.uid, 'like', p.id, { nid: `like_${p.id}_${me.uid}`, text: thSum(p).slice(0, 60) }); else dropNotif(p.uid, `like_${p.id}_${me.uid}`);
  } catch (e) { console.warn(e); toast(t("좋아요를 누르지 못했어요")); }
}
function thPaintLike(btn, p) {
  const on = (p.likes || []).includes(me.uid);
  btn.classList.toggle('on', on);
  btn.innerHTML = (on ? ICON.heartFill : ICON.heart) + (p.likes?.length ? `<span>${p.likes.length}</span>` : '');
}
function thShare(p) {
  const url = `${location.origin}${location.pathname}#/t/${p.id}`;
  if (navigator.share) navigator.share({ url, text: thSum(p).slice(0, 80) }).catch(() => {});
  else copyText(url);
}
async function thDelete(p) {
  if (!confirm(p.town ? t("이 글을 삭제할까요? 답장도 함께 지워져요.") : t("이 엽서를 삭제할까요? 답장도 함께 지워져요."))) return false;
  try {
    const rs = await getDocs(collection(db, 'threads', p.id, 'replies'));
    const mv = p.video || p.music, media = mv?.id ? Array.from({ length: Math.min(FILE_MAX_CHUNKS, mv.n || 0) }, (_, i) => (b) => b.delete(doc(db, 'tmedia', `${mv.id}_${i}`))) : [];
    if (mp.cur?.id === p.id) mpStop();
    await runInBatches([...rs.docs.map((d) => (b) => b.delete(d.ref)), ...media, (b) => b.delete(doc(db, 'threads', p.id))]);
    toast(t("삭제했어요"));
    return true;
  } catch (e) { console.warn(e); toast(t("삭제하지 못했어요")); return false; }
}
function thMenu(p, onDeleted) {
  const back = h('div', { class: 'sheet-back fixed' + (isTrk(p) ? ' mroom' : '') });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  const mine = p.uid === me.uid;
  back.append(h('div', { class: 'sheet' },
    p.town ? '' : h('button', { class: 'menu-item', onclick: () => { close(); thShare(p); } }, t("링크 공유")),
    mine ? h('button', { class: 'menu-item danger', onclick: async () => { close(); if (await thDelete(p)) onDeleted?.(); } }, t("삭제"))
      : h('button', { class: 'menu-item danger', onclick: () => { close(); openReportSheet({ kind: 'thread', target: p.uid, targetName: thUser(p.uid).username, threadId: p.id, excerpt: thSum(p), ...(p.town ? { label: t("동네 글") } : {}) }); } }, t("신고")),
    h('button', { class: 'menu-item cancel', onclick: close }, t("취소"))));
  document.body.append(back);
}
// 글 한 개 (피드·상세 공용)
function thCard(p, { detail = false, onDeleted, inTown = false, queue = null } = {}) {
  const u = thUser(p.uid);
  const like = h('button', { type: 'button', class: 'th-act like', 'aria-label': t("좋아요") });
  thPaintLike(like, p);
  like.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); thToggleLike(p, like); });
  const card = h(detail ? 'div' : 'a', { class: 'th-post' + (detail ? ' detail' : ''), ...(detail ? {} : { href: `#/t/${p.id}` }) },
    h('a', { class: 'th-av', href: `#/u/${p.uid}`, onclick: (e) => e.stopPropagation() }, avatar(u, detail ? 44 : 38)),
    h('div', { class: 'th-main' },
      h('div', { class: 'th-head' },
        h('a', { class: 'th-name', href: `#/u/${p.uid}`, onclick: (e) => e.stopPropagation() }, u.username),
        p.town ? h('span', { class: 'tw-pill' }, detail || !inTown ? `${townName(p.town)} · ${townCat(p.cat)}` : townCat(p.cat)) : p.pub === false ? h('span', { class: 'th-lock', title: t("팔로워에게만 보여요") }, '🔒') : '',
        h('span', { class: 'th-time' }, relAgo(p.createdAt)),
        h('button', { type: 'button', class: 'th-more', 'aria-label': t("더 보기"), html: TH_IC.more, onclick: (e) => { e.preventDefault(); e.stopPropagation(); thMenu(p, onDeleted); } })),
      isTrk(p) ? trkEl(p, queue) : '',
      p.text ? thRichText(p.text) : '',
      p.image ? h('img', { class: 'th-img', src: p.image, alt: '', loading: 'lazy', onclick: (e) => { e.preventDefault(); e.stopPropagation(); showLightbox(p.image, p.createdAt); } }) : '',
      p.video ? videoThumb(p.video, () => openVideoViewer(p.video, () => loadChunks(collection(db, 'tmedia'), p.video.id, p.video.n, p.video.type)), 'th-vid') : '',
      h('div', { class: 'th-acts' }, like,
        h('span', { class: 'th-act', html: TH_IC.reply + (p.replyCount ? `<span>${p.replyCount}</span>` : '') }),
        p.town ? '' : h('button', { type: 'button', class: 'th-act', 'aria-label': t("공유"), html: TH_IC.share, onclick: (e) => { e.preventDefault(); e.stopPropagation(); thShare(p); } }),
        thSaveBtn(p))));
  return card;
}

// ── 저장 (북마크): saves/{내 uid}/items/{엽서 id} = { at } · 나만 보고 쓰기 ──
//  머핀 핀도 같은 곳에, 앞에 'pin~'(전체 공개)·'pincf~'(친한 친구)를 붙여 구분해요 (규칙을 바꾸지 않아도 돼요)
const pinKey = (id, cf) => (cf ? 'pincf~' : 'pin~') + id;
const isPinKey = (k) => /^pin(cf)?~/.test(k);
const sendPinSaves = () => mapFrame?.contentWindow?.postMessage({ type: 'muffin:saves', ids: [...(thSaved || [])].filter(isPinKey) }, location.origin);
let thSaved = null; // 저장한 엽서 id 모음 (처음 쓸 때 한 번 불러와서 계속 지켜봄)
const thSavedWaiters = new Set([sendPinSaves]);
let thSavedUnsub = null;
function thWatchSaved() {
  if (thSavedUnsub || offTarget || !me) return;
  thSavedUnsub = onSnapshot(collection(db, 'saves', me.uid, 'items'), (s) => {
    thSaved = new Set(s.docs.map((d) => d.id));
    thSavedWaiters.forEach((f) => f());
  }, () => { thSaved = thSaved || new Set(); });
}
const TH_SAVE_IC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M6.5 3.5h11v17l-5.5-4-5.5 4z"/></svg>';
const TH_SAVED_IC = '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M6.5 3.5h11v17l-5.5-4-5.5 4z"/></svg>';
function thSaveBtn(p) {
  thWatchSaved();
  const b = h('button', { type: 'button', class: 'th-act th-save', 'aria-label': t("저장") });
  const paint = () => { const on = !!thSaved?.has(p.id); b.classList.toggle('on', on); b.innerHTML = on ? TH_SAVED_IC : TH_SAVE_IC; b.setAttribute('aria-label', on ? t("저장 취소") : t("저장")); };
  paint();
  const waiter = () => { if (!b.isConnected) { thSavedWaiters.delete(waiter); return; } paint(); };
  thSavedWaiters.add(waiter);
  b.addEventListener('click', async (e) => {
    e.preventDefault(); e.stopPropagation();
    await setSaved(p.id, !thSaved?.has(p.id), paint);
  });
  return b;
}
async function setSaved(id, on, paint = () => {}) {
  thSaved = thSaved || new Set();
  on ? thSaved.add(id) : thSaved.delete(id); paint();
  try {
    const ref = doc(db, 'saves', me.uid, 'items', id);
    if (on) await setDoc(ref, { at: serverTimestamp() }); else await deleteDoc(ref);
    toast(on ? t("저장했어요 · 설정 › 저장 항목에서 볼 수 있어요") : t("저장을 취소했어요"), 1600);
  } catch (err) { console.warn(err); on ? thSaved.delete(id) : thSaved.add(id); paint(); toast(t("저장하지 못했어요")); }
}
// 머핀 핀 한 줄 (기록 · 저장 항목). 누르면 지도에서 그 자리로 가서 핀이 열려요
function pinRow(p, by = '') {
  const th = /^data:image\/jpeg;base64,/.test(p.th || '') ? p.th : '';
  const song = p.music ? [p.music.t, p.music.a].filter(Boolean).join(' · ') : '';
  return h('button', { class: 'hist-pin', type: 'button', onclick: () => { mapPin = { id: p.id, by: p.uid || me.uid, lat: +p.lat, lng: +p.lng }; go('#/map'); } },
    th ? h('img', { class: 'hp-img', src: th, alt: '' }) : h('span', { class: 'hp-img hp-muf' }, h('img', { src: `icons/pin-${p.color === '#ffb400' ? 'r' : 'y'}.webp`, alt: '' })),
    h('span', { class: 'hp-main' },
      h('b', {}, p.text || (song ? `♪ ${song}` : t("사진"))),
      p.text && song ? h('span', { class: 'hp-song' }, `♪ ${song}`) : null,
      h('small', {}, [by, p.cf ? `★ ${t("친한 친구")}` : '', p.place || '', fmtDay(p.at), `♥ ${p.hearts || 0}`].filter(Boolean).join(' · '))),
    h('span', { class: 'hp-go', 'aria-hidden': 'true' }, '›'));
}
// 설정 → 저장 항목 (엽서 · 머핀으로 나눠서)
let savedTab = 'posts';
function viewSaved() {
  setTabs(null);
  const seg = h('div', { class: 'mini-seg hist-seg' }), pane = h('div', {});
  const body = h('div', { class: 'scroll hist-body' }, seg, pane);
  const scr = h('div', { class: 'screen hist-screen' }, header({ back: '#/settings', title: t("저장 항목") }), body);
  mount(scr);
  enableSwipeBack(scr, () => go('#/settings', { replace: true, back: true }), '#/settings');
  let alive = true, token = 0, ids = null;
  const drop = (id) => h('button', { type: 'button', class: 'btn sm', onclick: async (e) => { await deleteDoc(doc(db, 'saves', me.uid, 'items', id)).catch(() => {}); ids = ids.filter((x) => x !== id); e.target.closest('.th-gone').remove(); } }, t("목록에서 빼기"));
  const gone = (id, text) => h('div', { class: 'th-gone' }, h('span', {}, text), drop(id));
  const empty = (a, b) => pane.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, a), b));
  const read = (col, id, key) => getDoc(doc(db, col, id)).then((d) => (d.exists() ? { id: d.id, key, ...d.data() } : { id, key, gone: true })).catch(() => ({ id, key, gone: true }));
  async function show(k) {
    savedTab = k; const my = ++token;
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === k));
    pane.replaceChildren(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' })));
    if (!ids) { const s = await getDocs(query(collection(db, 'saves', me.uid, 'items'), orderBy('at', 'desc'), limit(300))).catch(() => null); if (!s) { if (alive && my === token) empty(t("목록을 볼 수 없어요."), ''); return; } ids = s.docs.map((d) => d.id); thSaved = new Set([...(thSaved || []), ...ids]); }
    const pins = k === 'pins', mine = ids.filter((id) => isPinKey(id) === pins);
    const rows = await Promise.all(mine.map((id) => { const cf = id.startsWith('pincf~'); return pins ? read(cf ? 'mapPostsCF' : 'mapPosts', id.slice(id.indexOf('~') + 1), id).then((p) => ({ ...p, cf })) : read('threads', id, id); }));
    for (const p of rows) if (pins && !p.gone && myBlocks.has(p.uid)) p.gone = true;
    await thLoadUsers(rows.filter((p) => !p.gone).map((p) => p.uid)).catch(() => {});
    if (!alive || my !== token) return;
    if (!rows.length) { if (pins) empty(t("저장한 머핀이 없어요"), t("머핀 지도에서 핀을 열고 🔖 버튼을 누르면 여기에 모여요.")); else empty(t("저장한 엽서가 없어요"), t("엽서 아래의 🔖 버튼을 누르면 여기에 모여요.")); return; }
    pane.replaceChildren(h('div', { class: 'hist-count' }, tt(pins ? "저장한 머핀 {0}개 · 나만 볼 수 있어요" : "저장한 엽서 {0}개 · 나만 볼 수 있어요", rows.length)), ...rows.map((p) => {
      if (p.gone) return gone(p.key, pins ? t("지워졌거나 볼 수 없는 머핀이에요") : t("지워졌거나 볼 수 없는 엽서예요"));
      return pins ? h('div', { class: 'sv-pin' }, pinRow(p, thUsers.get(p.uid)?.username || ''), thSaveBtn({ id: p.key })) : thCard(p);
    }));
  }
  for (const [k, l] of [['posts', t("엽서")], ['pins', t("머핀")]]) seg.append(h('button', { type: 'button', 'data-k': k, onclick: () => show(k) }, l));
  if (!offTarget) show(savedTab);
  return () => { alive = false; };
}

// =====================================================================
//  음악 엽서: 직접 만든 음악을 올리고, 파형을 눌러 듣는 곳
//  threads/{id} 에 kind:'music', music = { id, n, size, type, dur, t(제목), g(장르), pk(파형 64칸), c?(커버) }
//  소리는 영상처럼 tmedia/{id}_{번호} 에 조각내서 올려요. 답장의 at 은 '몇 초에 남긴 말'인지예요.
// =====================================================================
const TRK_MAX = 12 * 1024 * 1024, TRK_SEC = 600, TRK_BARS = 64;
const TRK_GENRES = [['beat', t("비트")], ['hiphop', t("힙합")], ['rnb', t("알앤비")], ['ballad', t("발라드")], ['pop', t("팝")], ['band', t("밴드")], ['edm', t("일렉트로닉")], ['lofi', t("로파이")], ['acoustic', t("어쿠스틱")], ['etc', t("그 외 음악")]];
const trkGenre = (k) => (TRK_GENRES.find((x) => x[0] === k) || TRK_GENRES[TRK_GENRES.length - 1])[1];
const isTrk = (p) => !!p?.music?.id;
const thSum = (p) => (isTrk(p) ? `🎵 ${p.music.t || ''}` : p.text || '');
// 재생 단추: 세모가 반으로 갈라져 막대 두 개가 돼요. (모양은 style.css .trk-pp)
const TRK_PP = '<i class="trk-pp" aria-hidden="true"><b></b><b></b></i>';
const TRK_NEXT = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M5 5.8v12.4a.9.9 0 001.4.74l8.6-6.2a.9.9 0 000-1.48l-8.6-6.2A.9.9 0 005 5.8z"/><rect x="16.5" y="5" width="3" height="14" rx="1.2"/></svg>';
const trkPeaks = (m) => { const a = /^[0-9a-z]{16,96}$/.test(m.pk || '') ? [...m.pk].map((c) => parseInt(c, 36) / 35) : Array(TRK_BARS).fill(0.3); return a; };
// 파형 그림(마스크로 써요. 색은 CSS 가 칠해요)
function trkMask(m) {
  const a = trkPeaks(m), w = 4;
  const d = a.map((v, i) => { const hh = Math.max(3, v * 40); return `<rect x="${i * w}" y="${(20 - hh / 2).toFixed(1)}" width="2.5" height="${hh.toFixed(1)}" rx="1.2"/>`; }).join('');
  return `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${a.length * w - 1.5} 40" preserveAspectRatio="none">${d}</svg>`)}")`;
}
// 커버를 안 넣은 곡: 그 곡의 파형으로 그려요. 검정·형광연두 안에서 곡마다 모양과 색 배치가 달라요
const TRK_INK = [['#0d0d0d', '#c8ff00'], ['#c8ff00', '#0a0a0a'], ['#1d1f19', '#f2f5e9'], ['#26330a', '#c8ff00']];
function trkCover(m) {
  if (/^data:image\/jpeg;base64,/.test(m.c || '')) return m.c;
  const a = trkPeaks(m); let k = 7; for (const c of `${m.t || ''}${m.pk || ''}`) k = (k * 31 + c.codePointAt(0)) % 9973;
  const [bg, ink] = TRK_INK[k % 4], f = (x) => x.toFixed(1); let d = '';
  if (k % 3 === 0) d = `<path d="${a.map((v, i) => { const g = (i / a.length) * Math.PI * 2, x = Math.cos(g), y = Math.sin(g), q = 20 + v * 24; return `M${f(50 + x * 17)} ${f(50 + y * 17)}L${f(50 + x * q)} ${f(50 + y * q)}`; }).join('')}" stroke="${ink}" stroke-width="1.6"/>`; // 둥글게
  else if (k % 3 === 1) d = `<path d="${a.slice(0, 16).map((v, i) => `M${f(5 + i * 6)} 100V${f(94 - v * 76)}`).join('')}" stroke="${ink}" stroke-width="4.4"/>`; // 바닥에서 솟은 기둥
  else d = `<path d="${a.slice(0, 13).map((v, i) => `M${f(50 - v * 42)} ${f(14 + i * 6)}H${f(50 + v * 42)}`).join('')}" stroke="${ink}" stroke-width="3" stroke-linecap="round"/>`; // 가운데에서 퍼지는 줄
  return `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" fill="none"><rect width="100" height="100" fill="${bg}"/>${d}</svg>`)}`;
}

// ── 재생기: 앱 전체에 하나. 다른 화면으로 가도 계속 들려요 ──
const mp = { a: null, cur: null, q: [], url: '', on: false, load: false, seek: 0, raf: 0, free: false, kept: [] };
const mpDur = () => (mp.a && isFinite(mp.a.duration) && mp.a.duration > 0 && !mp.load ? mp.a.duration : mp.cur?.music.dur || 1);
const mpTime = () => (mp.load ? mp.seek * mpDur() : mp.a?.currentTime || 0);
function mpAudio() {
  if (mp.a) return mp.a;
  const a = mp.a = new Audio(); a.preload = 'auto';
  a.addEventListener('play', () => { if (!mp.load) { mp.on = true; mpPaint(); } });
  a.addEventListener('pause', () => { if (!mp.load) { mp.on = false; mpPaint(); } });
  a.addEventListener('ended', () => { if (!mp.load) mpNext(true); });
  a.addEventListener('error', () => { if (!mp.load && mp.cur) { toast(t("이 음악을 재생하지 못했어요")); mpStop(); } });
  const ms2 = navigator.mediaSession;
  if (ms2) for (const [k, f] of [['play', () => mpToggle()], ['pause', () => mpToggle()], ['nexttrack', () => mpNext()], ['seekto', (e) => mpSeek(e.seekTime / mpDur())]]) { try { ms2.setActionHandler(k, f); } catch { /* 무시 */ } }
  return a;
}
// 소리 없는 짧은 파일: 아이폰은 '누른 순간' 틀어야 허락해 줘서, 불러오는 동안 이걸 먼저 틀어요
const MP_SILENT = 'data:audio/wav;base64,UklGRiwAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQgAAACAgICAgICAgA==';
async function mpPlay(p, q = null, at = 0) {
  const a = mpAudio();
  if (q) mp.q = q.slice();
  if (mp.cur?.id === p.id) { if (at) mpSeek(at); if (!mp.on) mpToggle(); return; }
  if (voiceStop) voiceStop();
  mp.load = true; a.pause(); mp.cur = p; mp.on = false; mp.seek = at;
  if (!mp.free) { a.src = MP_SILENT; a.play().then(() => { mp.free = true; }, () => {}); }
  mpPaint();
  try {
    const blob = p.file || await loadChunks(collection(db, 'tmedia'), p.music.id, p.music.n, p.music.type);
    if (!p.file) { mp.kept = [...mp.kept.filter((x) => x !== p.music.id), p.music.id]; while (mp.kept.length > 4) videoBlobCache.delete(mp.kept.shift()); }
    if (mp.cur !== p) return; // 그새 다른 곡을 눌렀어요
    const old = mp.url; mp.url = URL.createObjectURL(blob);
    a.src = mp.url; if (old) URL.revokeObjectURL(old);
    await new Promise((ok, no) => { a.addEventListener('loadedmetadata', ok, { once: true }); a.addEventListener('error', no, { once: true }); a.load(); });
    if (mp.cur !== p) return;
    mp.load = false;
    if (mp.seek) a.currentTime = mp.seek * mpDur();
    if ('mediaSession' in navigator) { try { navigator.mediaSession.metadata = new MediaMetadata({ title: p.music.t || '', artist: thUser(p.uid).username || '', artwork: [{ src: trkCover(p.music), sizes: '512x512' }] }); } catch { /* 무시 */ } }
    await a.play();
  } catch (e) {
    if (mp.cur !== p) return;
    mp.load = false; mpPaint();
    if (e?.name === 'NotAllowedError') return; // 한 번 더 누르면 재생돼요
    console.warn('음악', e); toast(e?.message === 'missing' ? t("음악이 지워졌거나 아직 다 올라가지 않았어요") : t("이 음악을 재생하지 못했어요")); mpStop();
  }
}
function mpToggle() { if (!mp.cur || mp.load) return; if (mp.a.paused) { voiceStop?.(); mp.a.play().catch(() => {}); } else mp.a.pause(); }
function mpPause() { if (!mp.cur) return; if (mp.load) mpStop(); else mp.a.pause(); }
function mpSeek(f) { f = Math.min(0.999, Math.max(0, f || 0)); if (mp.load) mp.seek = f; else if (mp.a) mp.a.currentTime = f * mpDur(); mpPaint(); }
function mpNext(auto = false) {
  const i = mp.q.findIndex((x) => x.id === mp.cur?.id), n = mp.q[i + 1];
  if (i >= 0 && n) mpPlay(n); else if (auto) { mp.a.currentTime = 0; mp.on = false; mpPaint(); }
}
function mpStop() { if (!mp.cur) return; mp.load = true; mp.a?.pause(); mp.cur = null; mp.on = false; mp.q = []; mp.a?.removeAttribute('src'); if (mp.url) URL.revokeObjectURL(mp.url); mp.url = ''; mp.load = false; if (navigator.mediaSession) navigator.mediaSession.metadata = null; mpPaint(); }
let voiceStop = null; // 채팅의 음성 메시지 멈추기 (채팅방이 열려 있을 때만)
// 영상·스토리처럼 소리 나는 다른 것이 시작되면 음악은 멈춰요
document.addEventListener('play', (e) => { if (e.target !== mp.a && !e.target.muted && mp.on) mpPause(); }, true);
// 화면에 보이는 모든 음악 칸과 아래 재생 막대를 지금 상태로
function mpPaint() {
  cancelAnimationFrame(mp.raf);
  const c = mp.cur, f = c ? Math.min(1, mpTime() / mpDur()) : 0;
  document.querySelectorAll('.trk').forEach((e) => trkPaint(e, f));
  mpBar(f);
  if (mp.on) mp.raf = requestAnimationFrame(mpTick);
}
let mpLast = 0;
function mpTick(n) { if (!mp.on) return; if (n - mpLast < 60) { mp.raf = requestAnimationFrame(mpTick); return; } mpLast = n; mpPaint(); }
function trkPaint(e, f) {
  const mine = e.dataset.id === mp.cur?.id, on = mine && mp.on, load = mine && mp.load;
  if (e.classList.contains('scrub')) return;
  e.style.setProperty('--p', mine ? `${(f * 100).toFixed(2)}%` : '0%');
  const st = load ? 'load' : on ? 'on' : mine ? 'pause' : '';
  if (e.dataset.st !== st) {
    e.dataset.st = st;
    const b = e.querySelector('.trk-play'); b.setAttribute('aria-label', on ? t("일시정지") : t("재생"));
  }
  const tm = e.querySelector('.trk-time'), dur = +e.dataset.dur, x = mine ? `${fmtClip(f * dur)} / ${fmtClip(dur)}` : fmtClip(dur);
  if (tm.textContent !== x) tm.textContent = x;
  e.onTick?.(mine ? f * dur : -1);
}
// 음악 한 곡 (엽서 카드 안·상세·올리기 미리보기에서 같이 써요)
function trkEl(p, queue = null, wide = false) {
  trkSeen.add(p.id);
  const m = p.music, dur = +m.dur || 1;
  const wave = h('div', { class: 'trk-wave no-tab-swipe no-swipe-back', role: 'slider', 'aria-label': t("듣고 싶은 곳을 눌러요"), style: `--m:${trkMask(m)}` });
  const play = h('button', { class: 'trk-play', type: 'button', 'aria-label': t("재생"), html: TRK_PP });
  const el = wide ? h('div', { class: 'trk wide mroom', 'data-id': p.id, 'data-dur': String(dur) }, // 음악 칸: 제목 줄 아래로 파형이 화면 끝까지
    h('div', { class: 'trk-top' }, h('div', { class: 'trk-cv' }, h('img', { src: trkCover(m), alt: '', draggable: 'false' }), play),
      h('div', { class: 'trk-in' }, h('div', { class: 'trk-t' }, m.t || t("제목 없음")), h('div', { class: 'trk-by' }, h('a', { href: `#/u/${p.uid}`, onclick: (e) => e.stopPropagation() }, thUser(p.uid).username), h('span', {}, trkGenre(m.g))))),
    wave, h('div', { class: 'trk-ft' }, h('span', { class: 'trk-time' }, fmtClip(dur)), h('span', {}, relAgo(p.createdAt)))) : h('div', { class: 'trk mroom', 'data-id': p.id, 'data-dur': String(dur) },
    h('div', { class: 'trk-cv' }, h('img', { src: trkCover(m), alt: '', draggable: 'false' }), play),
    h('div', { class: 'trk-in' },
      h('div', { class: 'trk-t' }, m.t || t("제목 없음")),
      h('div', { class: 'trk-s' }, h('span', {}, trkGenre(m.g)), h('span', { class: 'trk-time' }, fmtClip(dur))),
      wave));
  const q = () => (typeof queue === 'function' ? queue() : queue) || [p];
  play.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); haptic(); if (mp.cur?.id === p.id) mpToggle(); else mpPlay(p, q()); });
  // 파형: 누르면 그 자리부터, 옆으로 밀면 따라오다가 놓은 자리부터
  let pid = null, sx = 0, sy = 0;
  const at = (e) => { const r = wave.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); };
  wave.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); });
  wave.addEventListener('pointerdown', (e) => { if (e.button > 0) return; pid = e.pointerId; sx = e.clientX; sy = e.clientY; });
  wave.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pid) return;
    if (!el.classList.contains('scrub')) { if (Math.abs(e.clientX - sx) < 6 || Math.abs(e.clientX - sx) < Math.abs(e.clientY - sy)) return; el.classList.add('scrub'); try { wave.setPointerCapture(pid); } catch { /* 무시 */ } }
    el.style.setProperty('--p', `${at(e) * 100}%`); el.querySelector('.trk-time').textContent = `${fmtClip(at(e) * dur)} / ${fmtClip(dur)}`;
  });
  wave.addEventListener('pointerup', (e) => { if (e.pointerId !== pid) return; pid = null; el.classList.remove('scrub'); if (mp.cur?.id === p.id) { mpSeek(at(e)); if (!mp.on) mpToggle(); } else mpPlay(p, q(), at(e)); });
  wave.addEventListener('pointercancel', () => { pid = null; el.classList.remove('scrub'); mpPaint(); });
  trkPaint(el, mp.cur?.id === p.id ? Math.min(1, mpTime() / mpDur()) : 0);
  return el;
}
// 아래 재생 막대: 탭이 보이는 화면에서만 (지도는 핀꽂기 단추와 겹쳐서 빼요)
let mpEl = null;
function mpBar(f) {
  const c = mp.cur, show = !!c && c.id !== 'draft' && !!currentTab && currentTab !== 'map' && !document.getElementById('tabs')?.classList.contains('hidden');
  document.documentElement.classList.toggle('mp-on', show);
  if (!show) { mpEl?.remove(); mpEl = null; return; }
  if (!mpEl || mpEl.dataset.id !== c.id) {
    mpEl?.remove();
    mpEl = h('div', { class: 'mp-bar mroom', 'data-id': c.id },
      h('button', { class: 'mp-go', type: 'button', onclick: () => go(`#/t/${c.id}`) }, h('img', { src: trkCover(c.music), alt: '' }), h('span', {}, h('b', {}, c.music.t || t("제목 없음")), h('small', {}, thUser(c.uid).username))),
      h('button', { class: 'mp-b mp-pp', type: 'button', html: TRK_PP, onclick: () => { haptic(); mpToggle(); } }),
      h('button', { class: 'mp-b mp-nx', type: 'button', 'aria-label': t("다음 곡"), html: TRK_NEXT, onclick: () => mpNext() }),
      h('button', { class: 'mp-b mp-x', type: 'button', 'aria-label': t("닫기"), onclick: mpStop }, '✕'));
    document.body.append(mpEl);
  }
  const st = mp.load ? 'load' : mp.on ? 'on' : 'off';
  if (mpEl.dataset.st !== st) { mpEl.dataset.st = st; const b = mpEl.querySelector('.mp-pp'); b.setAttribute('aria-label', mp.on ? t("일시정지") : t("재생")); }
  mpEl.querySelector('.mp-nx').disabled = mp.q.findIndex((x) => x.id === c.id) >= mp.q.length - 1;
  mpEl.style.setProperty('--p', (f || 0).toFixed(4));
  const r = document.getElementById('tabs').getBoundingClientRect();
  mpEl.style.bottom = `${Math.max(0, innerHeight - r.top) + 8}px`; mpEl.style.left = `${r.left + 10}px`; mpEl.style.width = `${Math.max(0, r.width - 20)}px`;
}
addEventListener('resize', () => { if (mp.cur) mpPaint(); });

// 음악 화면은 고른 스타일(테마)을 따르지 않아요. mroom 이 붙은 곳에는 style.css 의 테마 규칙이 닿지 않아요
function muTabs() {
  const tabs = document.getElementById('tabs'); if (!tabs) return;
  const was = tabs.classList.contains('mroom'), on = currentTab === 'search' && thSpace === 'music' && !lastSearch;
  tabs.classList.toggle('mroom', on);
  if (was !== on) { placeTabPill(currentTab, false); if (mp.cur) requestAnimationFrame(() => mpPaint()); }
}
const trkSeen = new Set(); // 음악인 걸 이미 아는 엽서: 상세를 처음부터 검게 열어요
// 음악 칸의 한 곡. 맨 위 곡은 제목과 파형을 크게
function muRow(p, q, lead) {
  const like = h('button', { type: 'button', class: 'th-act like', 'aria-label': t("좋아요") }); thPaintLike(like, p);
  const stop = (f) => (e) => { e.preventDefault(); e.stopPropagation(); f(); };
  like.addEventListener('click', stop(() => thToggleLike(p, like)));
  return h('div', { class: 'mu' + (lead ? ' lead' : ''), role: 'link', tabindex: '0', onclick: (e) => { if (!e.target.closest('a,button')) go(`#/t/${p.id}`); }, onkeydown: (e) => { if (e.key === 'Enter' && e.target === e.currentTarget) go(`#/t/${p.id}`); } },
    trkEl(p, q, true),
    p.text ? thRichText(p.text) : '',
    h('div', { class: 'th-acts' }, like,
      h('button', { type: 'button', class: 'th-act', 'aria-label': t("답장 남기기..."), html: TH_IC.reply + (p.replyCount ? `<span>${p.replyCount}</span>` : ''), onclick: stop(() => go(`#/t/${p.id}`)) }),
      h('button', { type: 'button', class: 'th-act', 'aria-label': t("공유"), html: TH_IC.share, onclick: stop(() => thShare(p)) }),
      thSaveBtn(p), h('button', { type: 'button', class: 'th-act', 'aria-label': t("더 보기"), html: TH_IC.more, onclick: stop(() => thMenu(p)) })));
}
// ── 음악 칸 (엽서 › 음악) ──
let muGenre = '', muSort = 'new';
function musicFeed(priv) {
  const box = h('div', { class: 'ms' }), list = h('div', {}), chips = h('div', { class: 'tw-chips no-swipe-back no-tab-swipe' });
  const sort = h('button', { class: 'ms-sort', type: 'button', onclick: () => { muSort = muSort === 'new' ? 'hot' : 'new'; haptic(); draw(); } });
  let posts = [], loaded = false, failed = false, unsub = null, alive = true, rows = [];
  const draw = () => {
    if (!alive) return;
    chips.querySelectorAll('button').forEach((b) => { const on = b.dataset.k === muGenre; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); });
    sort.textContent = muSort === 'new' ? t("최신순") : t("인기순");
    if (!loaded) { list.thCards = null; list.replaceChildren(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' }))); return; }
    if (failed) { list.thCards = null; list.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, t("음악을 불러오지 못했어요")), h('button', { type: 'button', class: 'btn sm', onclick: listen }, t("다시 시도")))); return; }
    const fol = new Set([me.uid, ...[...myFollows].filter(([, s]) => s === 'accepted').map(([u]) => u)]);
    rows = [...new Map([...posts, ...priv().filter(isTrk)].map((p) => [p.id, p])).values()].filter((p) => isTrk(p) && thVisible(p) && (!muGenre || (muGenre === 'fol' ? fol.has(p.uid) : p.music.g === muGenre)));
    rows.sort((a, b) => (muSort === 'hot' ? (b.likes?.length || 0) - (a.likes?.length || 0) : 0) || (a.id < b.id ? -1 : 1));
    if (!rows.length) {
      list.thCards = null; list.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, muGenre ? t("여기엔 아직 음악이 없어요") : t("첫 곡의 주인공이 되어 보세요")), t("흥얼거린 멜로디도, 미완성 비트도 좋아요."), h('a', { class: 'ms-up', href: '#/music/new' }, t("내 음악 올리기"))));
      return;
    }
    thFill(list, rows, (p, i) => muRow(p, () => rows, i === 0), [], (p, i) => `${+(i === 0)}${thSig(p)}`);
  };
  const listen = () => {
    unsub?.(); loaded = failed = false; draw();
    unsub = onSnapshot(query(collection(db, 'threads'), where('pub', '==', true), where('kind', '==', 'music'), limit(100)), async (s) => {
      posts = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      await thLoadUsers(posts.map((p) => p.uid)).catch(() => {}); loaded = true; draw();
    }, (e) => { console.warn('음악', e); loaded = failed = true; draw(); });
  };
  for (const [k, l] of [['', t("전체")], ['fol', t("팔로잉")], ...TRK_GENRES]) chips.append(h('button', { type: 'button', class: 'tw-chip', 'data-k': k, onclick: () => { muGenre = k; draw(); } }, l));
  box.append(chips, h('div', { class: 'ms-h' }, h('b', {}, t("방금 올라온 음악")), sort), list);
  draw(); if (!offTarget) listen();
  box.draw = draw; box.stop = () => { alive = false; unsub?.(); };
  return box;
}

// ── 음악 올리기 ──
// 파일을 풀어 길이와 파형을 재요. 8kHz로 낮춰 풀어서 긴 곡도 메모리를 적게 써요
async function trkRead(file) {
  const C = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  let ctx = null; for (const r of [8000, 22050, 44100]) { try { ctx = new C(1, 1, r); break; } catch { /* 다음 */ } }
  const data = await file.arrayBuffer();
  const buf = await new Promise((ok, no) => { const pr = ctx.decodeAudioData(data, ok, no); pr?.catch?.(no); });
  const d = buf.getChannelData(0), w = Math.floor(d.length / TRK_BARS), out = [];
  for (let i = 0; i < TRK_BARS; i++) { let s = 0, n = 0; for (let j = i * w; j < (i + 1) * w; j += 4) { s += d[j] * d[j]; n++; } out.push(Math.sqrt(s / Math.max(1, n))); }
  const top = Math.max(...out, 1e-4);
  return { dur: buf.duration, pk: out.map((v) => Math.max(2, Math.round((v / top) ** 0.8 * 35)).toString(36)).join('') };
}
const TRK_TYPES = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', webm: 'audio/webm' };
function viewMusicNew() {
  setTabs(null);
  const bk = thBack();
  let file = null, info = null, cover = '', g = '', busy = false;
  const post = h('button', { class: 'btn primary th-post-btn', type: 'button', disabled: true }, t("올리기"));
  const title = h('input', { class: 'field', maxlength: '60', placeholder: t("곡 제목"), oninput: () => { upd(); prev(); } });
  const desc = h('textarea', { class: 'field ms-desc', rows: '3', maxlength: String(TH_MAX), placeholder: t("어떤 곡인가요? #태그 도 달 수 있어요") });
  const own = h('input', { type: 'checkbox', onchange: () => upd() });
  const slot = h('div', {}), rest = h('div', { class: 'ms-rest', hidden: true });
  const music = () => ({ id: 'draft', dur: info.dur, pk: info.pk, t: title.value.trim(), g: g || 'etc', ...(cover ? { c: cover } : {}) });
  const upd = () => { post.disabled = busy || !file || !title.value.trim() || !g || !own.checked; };
  const prev = () => { if (!file) return; slot.replaceChildren(trkEl({ id: 'draft', uid: me.uid, file, music: music() }), h('div', { class: 'ms-acts' }, h('button', { type: 'button', class: 'btn sm', onclick: addCover }, cover ? t("커버 바꾸기") : t("커버 넣기")), h('button', { type: 'button', class: 'btn sm', onclick: pickFile }, t("다른 곡 고르기")))); };
  async function addCover() { const f = await pickImage(); if (!f) return; try { cover = (await compressImage(f, 480, 90_000, true)).url; prev(); } catch { toast(t("사진을 넣지 못했어요")); } }
  const drop = () => slot.replaceChildren(h('button', { class: 'ms-pick', type: 'button', onclick: pickFile }, h('span', { class: 'ms-pick-w', 'aria-hidden': 'true', style: `--m:${trkMask({ pk: 'kinqwzyupjfcegjotyzxsnjgfikpuxwtoiebadgkpsvusojgecdfilorqnkheb42' })}` }), h('b', {}, t("음악 파일 고르기")), h('small', {}, t("MP3·M4A·WAV, 12MB·10분까지"))));
  function pickFile() {
    const inp = h('input', { type: 'file', accept: 'audio/*,.mp3,.m4a,.wav,.aac,.flac', style: 'display:none' });
    inp.addEventListener('change', async () => {
      const f = inp.files?.[0]; inp.remove(); if (!f || busy) return;
      const ext = (f.name.split('.').pop() || '').toLowerCase(), type = /^audio\//.test(f.type) ? f.type : TRK_TYPES[ext];
      if (!type) { toast(t("음악 파일만 올릴 수 있어요")); return; }
      if (f.size > TRK_MAX) { toast(ext === 'wav' ? t("WAV는 용량이 커요. MP3나 M4A로 바꿔서 올려 주세요") : t("12MB까지 올릴 수 있어요")); return; }
      mpStop(); slot.replaceChildren(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' })));
      let r; try { r = await trkRead(f); } catch (e) { console.warn(e); }
      if (!r || !(r.dur >= 1) || r.dur > TRK_SEC) { toast(!r ? t("이 파일은 읽을 수 없어요. MP3나 M4A로 해 주세요") : r.dur > TRK_SEC ? t("10분까지 올릴 수 있어요") : t("곡이 너무 짧아요")); if (file) prev(); else drop(); return; }
      file = f.type === type ? f : new File([f], f.name, { type }); info = { ...r, dur: Math.round(r.dur * 10) / 10 };
      if (!title.value.trim()) title.value = f.name.replace(/\.[^.]+$/, '').replace(/[_]+/g, ' ').trim().slice(0, 60);
      rest.hidden = false; prev(); upd();
    });
    document.body.append(inp); inp.click();
  }
  const gs = h('div', { class: 'ms-gs' }, ...TRK_GENRES.map(([k, l]) => h('button', { type: 'button', class: 'tw-chip', 'aria-pressed': 'false', onclick: (e) => { g = k; gs.querySelectorAll('button').forEach((b) => { const on = b === e.currentTarget; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }); prev(); upd(); } }, l)));
  rest.append(title, h('div', { class: 'ms-l' }, t("장르")), gs, desc,
    h('label', { class: 'ms-own' }, own, h('span', {}, h('b', {}, t("내가 만들었거나 올려도 된다고 허락받은 음악이에요")), h('small', {}, t("다른 가수의 음원이나 그 위에 부른 곡은 허락 없이 올릴 수 없어요.")))),
    h('div', { class: 'ms-note' }, me.isPrivate ? t("🔒 비공개 계정이라 팔로워에게만 들려요.") : t("🌏 누구나 들을 수 있어요.")));
  post.addEventListener('click', async () => {
    if (post.disabled) return;
    busy = true; upd(); post.textContent = t("올리는 중...");
    const id = thNewId(); let n = 0;
    try {
      n = await uploadChunks(collection(db, 'tmedia'), id, file, (pct) => { post.textContent = `${pct}%`; });
      await setDoc(doc(db, 'threads', id), { uid: me.uid, kind: 'music', text: desc.value.trim(), tags: thTagsOf(desc.value), image: '', music: { ...music(), id, n, size: file.size, type: file.type.slice(0, 120) }, pub: !me.isPrivate, likes: [], replyCount: 0, createdAt: serverTimestamp() });
      thPool = null; mpStop(); thSpace = 'music'; muGenre = ''; muSort = 'new'; toast(t("음악을 올렸어요")); go('#/search', { replace: true });
    } catch (e) {
      console.warn(e); for (let i = 0; i < Math.ceil(file.size / FILE_CHUNK); i++) deleteDoc(doc(db, 'tmedia', `${id}_${i}`)).catch(() => {});
      toast(t("음악을 올리지 못했어요. 잠시 후 다시 해 주세요")); busy = false; post.textContent = t("올리기"); upd();
    }
  });
  const scr = h('div', { class: 'screen ms-new mroom' }, header({ back: bk.back, title: t("내 음악 올리기"), right: post }), h('div', { class: 'scroll ms-body' }, slot, rest));
  drop(); mount(scr); enableSwipeBack(scr, bk.go, bk.to);
  return () => { if (mp.cur?.id === 'draft') mpStop(); };
}

// ── 검색 탭 아래 피드 ────────────────────────────────────────────────
const TH_TABS = ['all', 'following', 'town'];
// 칸 나눔 줄(추천·팔로잉·동네)을 옆으로 밀면 고른 칸이 손가락을 따라오고, 놓은 곳이 골라져요 (아래 탭 바와 같은 느낌)
// 고른 칸의 자리는 CSS 변수 --i (0, 1, 2… 사이 소수도 됨) 하나로 정해요
function dragSeg(bar, cur, pick) {
  const btns = () => [...bar.querySelectorAll('button')];
  let pid = null, sx = 0, sy = 0, st = 0, on = false, over = -1, skip = false;
  let bs = [], a0 = 0, z0 = 1, off = 0, raf = 0, val = 0; // 밀기 시작할 때 한 번만 재요 (움직일 때마다 재면 끊겨요)
  const pill = () => bar.querySelector('.th-pill');
  const measure = () => { bs = btns(); const c = (e) => { const r = e.getBoundingClientRect(); return r.left + r.width / 2; }; a0 = c(bs[0]); z0 = c(bs[bs.length - 1]); };
  const at = (x) => Math.min(bs.length - 1, Math.max(0, (x - a0) / (z0 - a0) * (bs.length - 1))); // 손가락 가로 위치 → 칸 번호(소수)
  // 알약만 직접 옮겨요. 한 프레임에 한 번, 따라오는 효과(transition) 없이: 효과를 겹치면 앞뒤로 떨려요
  const paint = () => { raf = 0; if (on) pill().style.transform = `translate3d(calc(${val.toFixed(4)} * (100% + var(--tg))), 0, 0)`; };
  bar.addEventListener('pointerdown', (e) => { if (e.button > 0 || pid !== null) return; pid = e.pointerId; sx = e.clientX; sy = e.clientY; st = performance.now(); on = false; });
  bar.addEventListener('pointermove', (e) => {
    if (e.pointerId !== pid) return;
    const dx = e.clientX - sx;
    if (!on) {
      if (Math.abs(dx) < 8 || Math.abs(dx) < Math.abs(e.clientY - sy)) return;
      on = true; over = cur(); measure(); off = over - at(sx); bar.classList.add('drag');
      try { bar.setPointerCapture(pid); } catch { /* 무시 */ }
    }
    // 다른 칸 위에서 밀기 시작해도 튀지 않게, 60px 미는 동안 알약이 손가락 밑으로 와요
    const i = at(e.clientX), n = Math.round(i);
    val = Math.min(bs.length - 1, Math.max(0, i + off * Math.max(0, 1 - Math.abs(dx) / 60)));
    if (!raf) raf = requestAnimationFrame(paint);
    if (n !== over || !bs[n].classList.contains('over')) { if (n !== over) haptic(); over = n; bs.forEach((b, k) => b.classList.toggle('over', k === n)); }
  });
  const end = (e) => {
    if (e.pointerId !== pid) return;
    pid = null;
    if (!on) return;
    on = false; skip = true; setTimeout(() => { skip = false; }, 60);
    cancelAnimationFrame(raf); raf = 0; bar.classList.remove('drag'); bs.forEach((b) => b.classList.remove('over'));
    const c = cur(), dx = e.clientX - sx, v = Math.abs(dx) / Math.max(1, performance.now() - st);
    let n = e.type === 'pointercancel' ? c : Math.round(at(e.clientX));
    if (e.type !== 'pointercancel' && n === c && Math.abs(dx) > 24 && v > 0.35) n = Math.min(bs.length - 1, Math.max(0, c + Math.sign(dx))); // 짧게 휙
    bar.style.setProperty('--i', n); pill().style.transform = ''; // 놓은 자리에서 고른 칸까지 부드럽게
    if (n !== c) pick(n);
  };
  bar.addEventListener('pointerup', end);
  bar.addEventListener('pointercancel', end);
  bar.addEventListener('click', (e) => { if (skip && e.isTrusted) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
}
let thTab = 'all';
const TH_SPACES = ['all', 'music', 'posts'];
let thSpace = 'all';
const SP_IC = {
  all: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="7" height="9" rx="2"/><rect x="13" y="4" width="7" height="5" rx="2"/><rect x="4" y="15" width="7" height="5" rx="2"/><rect x="13" y="11" width="7" height="9" rx="2"/></svg>',
  music: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="3.5" y="9" width="2.6" height="6" rx="1.3"/><rect x="8.1" y="5" width="2.6" height="14" rx="1.3"/><rect x="12.7" y="8" width="2.6" height="8" rx="1.3"/><rect x="17.3" y="3.5" width="2.6" height="17" rx="1.3"/></svg>',
  posts: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 7h14M5 12h14M5 17h8"/></svg>',
  up: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4.5M7 9l5-4.8L17 9M5 19.5h14"/></svg>',
};
// ── 추천 알고리즘 ────────────────────────────────────────────────────
//  엽서가 적을 때(THR_MIN개 미만)는 그냥 모두 최신순.
//  넉넉해지면 '나'에게 맞춰 점수를 매겨 섞어요 (이 기기 안에서만 계산, 서버로 보내지 않음):
//   · 새 글일수록(하루마다 절반) · 좋아요·답장이 많을수록
//   · 내가 팔로우한 사람, 내가 좋아요 누른 적 있는 사람
//   · 내가 좋아요 누른 엽서·내가 쓴 엽서의 태그, 내가 검색하거나 들어가 본 태그
//   · 이미 본 엽서는 조금 뒤로, 한 사람 엽서가 줄줄이 몰리지 않게
//   · 내가 방금(10분 안) 쓴 엽서는 맨 위
const THR_MIN = 20;
const thSeenKey = () => `thSeen_${me?.uid}`, thTagVisitKey = () => `thTagVisit_${me?.uid}`;
const thGetSeen = () => { try { return new Set(JSON.parse(lsGet(thSeenKey()) || '[]')); } catch { return new Set(); } };
function thMarkSeen(ids) { const s = thGetSeen(); ids.forEach((i) => s.add(i)); lsSet(thSeenKey(), JSON.stringify([...s].slice(-600))); }
const thGetTagVisits = () => { try { return JSON.parse(lsGet(thTagVisitKey()) || '{}'); } catch { return {}; } };
function thVisitTag(tag) { const v = thGetTagVisits(); v[tag] = (v[tag] || 0) + 1; lsSet(thTagVisitKey(), JSON.stringify(v)); }
function thRank(posts) {
  if (posts.length < THR_MIN) return [...posts].sort((a, b) => (a.id < b.id ? -1 : 1)); // 적을 땐 모두 최신순
  const now = Date.now();
  const fol = new Set([...myFollows].filter(([, s]) => s === 'accepted').map(([u]) => u));
  const likedAuthor = new Map(), tagW = new Map();
  const addTag = (t, w) => tagW.set(t, (tagW.get(t) || 0) + w);
  posts.forEach((p) => {
    if ((p.likes || []).includes(me.uid)) { likedAuthor.set(p.uid, (likedAuthor.get(p.uid) || 0) + 1); (p.tags || []).forEach((t) => addTag(t, 1)); }
    if (p.uid === me.uid) (p.tags || []).forEach((t) => addTag(t, 0.8));
  });
  getRecentKw().forEach((q, i) => { const w = Math.max(0.3, 1 - i * 0.1); q.replace(/^#/, '').toLowerCase().split(/\s+/).filter(Boolean).forEach((t) => addTag(t, w)); });
  Object.entries(thGetTagVisits()).forEach(([t, c]) => addTag(t, Math.min(2, c * 0.4)));
  const seen = thGetSeen();
  const score = (p) => {
    const ageH = Math.max(0, (now - ms(p.createdAt)) / 3600e3);
    if (p.uid === me.uid && ageH < 1 / 6) return 1e9 - ageH; // 방금 쓴 내 엽서는 맨 위
    let sc = Math.pow(0.5, ageH / 24) * 3;
    sc += (Math.log2(1 + (p.likes?.length || 0)) + 1.5 * Math.log2(1 + (p.replyCount || 0))) * 0.5;
    if (fol.has(p.uid)) sc += 1.5;
    sc += Math.min(2, (likedAuthor.get(p.uid) || 0) * 0.6);
    sc += Math.min(2.5, (p.tags || []).reduce((a, t) => a + (tagW.get(t) || 0), 0) * 0.7);
    if (p.image || p.video || p.music) sc += 0.2;
    if (seen.has(p.id) && ageH > 1) sc *= 0.75;
    if (p.uid === me.uid) sc *= 0.6;
    return sc;
  };
  const ranked = posts.map((p) => ({ p, s: score(p) })).sort((a, b) => b.s - a.s).map((x) => x.p);
  // 한 사람 엽서가 연달아 3개 이상 나오지 않게 살짝 미루기
  const out = [], wait = [];
  for (const p of ranked) {
    const last2 = out.slice(-2);
    if (last2.length === 2 && last2.every((q) => q.uid === p.uid)) wait.push(p); else out.push(p);
    for (let i = 0; i < wait.length; i++) { const w = wait[i], l2 = out.slice(-2); if (!(l2.length === 2 && l2.every((q) => q.uid === w.uid))) { out.push(w); wait.splice(i, 1); i--; } }
  }
  return [...out, ...wait];
}

// 목록을 다시 그릴 때 바뀐 것만 새로 만들어요 (사진을 매번 다시 풀지 않게). el 마다 지난번 카드를 기억해요
const thSig = (p) => { const u = thUser(p.uid); return [p.likes?.length || 0, +!!p.likes?.includes(me.uid), p.replyCount || 0, +(p.pub !== false), +!!thSaved?.has(p.id), u.username, (u.photo || '').length, (u.photo || '').slice(-24), relAgo(p.createdAt), p.text || '', p.music?.t || ''].join('\u0001'); };
function thFill(el, rows, make, extra = [], sig = thSig) {
  const old = el.thCards || new Map(), now = new Map();
  const want = [...rows.map((p, i) => { const k = sig(p, i), c = old.get(p.id), v = c?.k === k ? c : { k, el: make(p, i) }; now.set(p.id, v); return v.el; }), ...extra];
  el.thCards = now;
  const keep = new Set(want);
  [...el.childNodes].forEach((x) => { if (!keep.has(x)) x.remove(); });
  want.forEach((x, i) => { if (el.childNodes[i] !== x) el.insertBefore(x, el.childNodes[i] || null); });
}
function threadFeed(onTab) {
  const box = h('div', { class: 'th-feed' });
  const tabs = h('div', { class: 'th-tabs no-tab-swipe' }, h('div', { class: 'th-pill', 'aria-hidden': 'true' }));
  // 전체·포스트(추천)·포스트(팔로잉)는 목록을 따로 두고 보였다 숨겨요. 칸을 바꿀 때 새로 만들지 않아요
  const lists = Object.fromEntries(['all', 'posts', 'following'].map((k) => { const more = h('button', { class: 'th-moreload', type: 'button', onclick: () => { shown += 30; draw(); } }, t("더 보기")); return [k, { el: h('div', { hidden: true }), more }]; }));
  let list = lists.all.el;
  const people = h('div', {}, peopleStrip()); // 알 수도 있는 사람 ('추천'에서만)
  const town = h('div', { class: 'tw-slot', hidden: true }); let townEl = null; // '동네' 탭
  const shelf = h('div', {}); // 전체: 새 음악 줄
  const say = h('a', { class: 'sp-say', href: '#/write' }, avatar(me, 36), h('span', {}, t("지금 무슨 생각해요?")), h('i', { html: ICON.photo })); // 글: 쓰기 줄
  const mus = h('div', { hidden: true }); let musEl = null; // 음악 칸
  box.append(tabs, say, shelf, people, ...Object.values(lists).map((x) => x.el), town, mus);
  // 추천: 최근 공개 엽서 200개 + 내가 팔로우한 비공개 계정의 엽서 → 나에게 맞춰 순서 정하기
  let pubPosts = [], privPosts = [], shown = 30, unsub = null, loaded = false, alive = true;
  let order = null; // 추천 순서 (한 번 정하면 좋아요 수가 바뀌어도 화면이 뒤섞이지 않게 유지)
  const byId = () => new Map([...pubPosts, ...privPosts].map((p) => [p.id, p]));
  const reRank = () => { order = thRank([...byId().values()].filter(thVisible)).map((p) => p.id); };
  const drawShelf = (rows) => {
    const m = rows.filter(isTrk).sort((a, b) => (a.id < b.id ? -1 : 1)).slice(0, 10), k = m.map((p) => p.id + p.music.t + thUser(p.uid).username).join();
    if (shelf.k === k) return; shelf.k = k;
    if (m.length < 3) { shelf.replaceChildren(); return; }
    shelf.replaceChildren(h('div', { class: 'sh-h' }, h('b', {}, t("새 음악")), h('button', { type: 'button', onclick: () => box.toMusic?.() }, t("모두 보기"))),
      h('div', { class: 'sh-row tw-chips no-swipe-back no-tab-swipe' }, ...m.map((p) => h('button', { type: 'button', class: 'sh-i', onclick: () => { haptic(); mpPlay(p, m); } }, h('img', { src: trkCover(p.music), alt: '' }), h('b', {}, p.music.t || t("제목 없음")), h('small', {}, thUser(p.uid).username)))));
  };
  const draw = () => {
    if (!alive) return;
    tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === thTab));
    if (!tabs.classList.contains('drag')) tabs.style.setProperty('--i', TH_TABS.indexOf(thTab));
    const sp = thSpace, tab = sp === 'posts' ? thTab : 'all';
    tabs.hidden = sp !== 'posts'; mus.hidden = sp !== 'music'; say.hidden = sp !== 'posts' || tab === 'town';
    people.hidden = shelf.hidden = sp !== 'all';
    onTab?.(tab);
    const lk = sp === 'posts' ? (tab === 'following' ? 'following' : 'posts') : 'all'; list = lists[lk].el;
    for (const k in lists) lists[k].el.hidden = k !== lk || sp === 'music' || tab === 'town';
    town.hidden = sp === 'music' || tab !== 'town';
    if (sp === 'music') { if (!musEl) { musEl = musicFeed(() => privPosts); mus.replaceChildren(musEl); } else musEl.draw(); return; }
    if (tab === 'town') { if (!townEl) { townEl = townFeed(); town.replaceChildren(townEl); } return; }
    if (!loaded) { list.thCards = null; list.replaceChildren(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' }))); return; }
    fill(lk, true);
    clearTimeout(pre); if (lk === 'all') pre = setTimeout(() => { if (alive && loaded && !lists.posts.el.thCards) fill('posts'); }, 700); // 포스트 칸은 한가할 때 미리
  };
  let pre = 0;
  const fill = (lk, seen) => {
    const all = byId(), { el, more } = lists[lk];
    let rows;
    if (lk !== 'following') {
      if (!order) reRank();
      // 새로 올라온 엽서(순서에 없던 것)는 맨 위에
      const fresh = [...all.values()].filter((p) => !order.includes(p.id) && thVisible(p)).sort((a, b) => (a.id < b.id ? -1 : 1));
      if (fresh.length) order = [...fresh.map((p) => p.id), ...order];
      rows = order.map((id) => all.get(id)).filter((p) => p && thVisible(p));
    } else {
      const fol = new Set([me.uid, ...[...myFollows].filter(([, s]) => s === 'accepted').map(([u]) => u)]);
      rows = [...all.values()].filter((p) => fol.has(p.uid) && thVisible(p)).sort((a, b) => (a.id < b.id ? -1 : 1));
    }
    if (lk === 'all') drawShelf(rows); else rows = rows.filter((p) => !isTrk(p));
    if (!rows.length) {
      el.thCards = null;
      el.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, lk !== 'following' ? t("아직 엽서가 없어요") : t("팔로우한 사람의 엽서가 없어요")),
        t("오른쪽 아래 연필을 눌러 첫 엽서를 써 보세요.")));
      return;
    }
    const page = rows.slice(0, shown);
    thFill(el, page, (p) => thCard(p), rows.length > shown ? [more] : []);
    if (seen) thMarkSeen(page.slice(0, 10).map((p) => p.id));
  };
  const listen = () => {
    unsub?.();
    unsub = onSnapshot(query(collection(db, 'threads'), where('pub', '==', true), limit(200)), async (s) => {
      pubPosts = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      // 지워진 엽서는 순서에서도 빼기
      if (order) { const ids = new Set([...pubPosts, ...privPosts].map((p) => p.id)); order = order.filter((id) => ids.has(id)); }
      const first = !loaded; loaded = true;
      await thLoadUsers(pubPosts.map((p) => p.uid));
      if (first) reRank();
      draw();
    }, (e) => { console.warn('엽서', e); loaded = true; draw(); });
  };
  // 비공개 계정인 팔로잉의 엽서는 사람마다 따로 불러와요 (수락된 팔로워만 볼 수 있어서) → 추천·팔로잉 둘 다에
  const loadPrivate = async () => {
    const fol = [...myFollows].filter(([, s]) => s === 'accepted').map(([u]) => u);
    if (me.isPrivate) fol.push(me.uid); // 비공개 계정인 내 글도 내 피드에
    if (!fol.length) return;
    await thLoadUsers(fol);
    const priv = fol.filter((u) => thUsers.get(u)?.isPrivate).slice(0, 30);
    const res = await Promise.all(priv.map((u) => getDocs(query(collection(db, 'threads'), where('uid', '==', u), limit(10))).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() })).filter((p) => !p.town)).catch(() => [])));
    privPosts = res.flat();
    if (privPosts.length) { reRank(); draw(); }
  };
  const pick = (k) => {
    const d = Math.sign(TH_TABS.indexOf(k) - TH_TABS.indexOf(thTab));
    if (!d && k === 'all') reRank();
    thTab = k; shown = 30; draw();
    // 고른 쪽에서 내용이 살짝 밀려 들어오기
    if (d && !REDUCED()) [people, list, town].forEach((x) => { if (!x.hidden) x.animate([{ transform: `translateX(${d * 36}px)`, opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' }); });
  };
  for (const [k, l] of [['all', t("추천")], ['following', t("팔로잉")], ['town', t("동네")]]) tabs.append(h('button', { type: 'button', 'data-k': k, onclick: () => pick(k) }, l));
  dragSeg(tabs, () => TH_TABS.indexOf(thTab), (i) => pick(TH_TABS[i]));
  draw();
  if (!offTarget) { listen(); loadPrivate(); }
  box.space = () => { shown = 30; draw(); };
  box.stop = () => { alive = false; clearTimeout(pre); unsub?.(); townEl?.stop(); musEl?.stop(); };
  return box;
}

// =====================================================================
//  친구와 위치 공유 (머핀 지도): 맞팔이고 '둘 다 켠' 사람끼리만 보여요 (상대가 나를 범위에 안 넣었으면 나만 보일 수 있어요)
//  liveSet/{내 uid} = { on, ap(대략), hide:[안 보여 줄 사람], sent:[보낸 사람], at } — 나만 읽음
//  liveTo/{받는 사람}/from/{나} = { lat, lng, ap, at } — 받는 사람마다 따로 보내서, 누구에게 보이는지 서로 알 수 없어요
//  웹앱이라 앱을 열어 둔 동안만 바뀌어요. 24시간이 지난 위치는 안 보여 줘요. 끄면 보낸 위치를 모두 지워요.
//  공유 범위: 유령모드(on:false) · 친한 친구(scope:'cf') · 맞팔 친구(scope:'mu'). 친한 친구도 맞팔이어야 보여요
//  ⚠️ 위치기반서비스사업 신고가 필요한 기능이에요 (잠시 닫으려면 sendLive 의 open 을 false 로)
// =====================================================================
const LIVE_MAX = 50, LIVE_HOLD = 24 * 3600e3;
let live = null, liveRows = [], liveUnsub = null, liveTimer = null, liveLast = null, liveQ = Promise.resolve(), liveWait = null, liveSheetDraw = null;
const liveFail = new Map(); // 보내지 못한 사람 → 오류
const liveUsers = new Map(); // 화면에 쓸 친구 정보 (uid → 사용자)
const liveNames = async (ids) => { for (const u of await getUsers(ids)) liveUsers.set(u.uid, u); };
const liveRef = () => doc(db, 'liveSet', me.uid);
const liveMutuals = () => { const f = new Set(followers.map((x) => x.follower)); return followingIds().filter((u) => f.has(u) && !myBlocks.has(u)); };
let liveCfs = { uid: '', set: new Set() }; // 친한 친구 (closeFriends/{나})
const liveCf = () => (liveCfs.uid === me?.uid ? liveCfs.set : new Set());
async function liveLoadCf() { const uid = me.uid, d = await getDoc(doc(db, 'closeFriends', uid)); liveCfs = { uid, set: new Set(d.exists() ? d.data().uids || [] : []) }; }
const liveScope = () => { const cf = live?.scope === 'cf' ? liveCf() : null; return liveMutuals().filter((u) => !cf || cf.has(u)); };
const liveJob = (fn) => (liveQ = liveQ.then(fn, fn).catch((e) => console.warn('위치 공유', e))); // 켜기·끄기·보내기가 섞이지 않게 차례대로
function liveStop() { liveUnsub?.(); liveUnsub = null; clearInterval(liveTimer); liveTimer = null; clearTimeout(liveWait); liveFail.clear(); live = null; liveRows = []; liveLast = null; sendLive(); }
// 로그인했을 때, 팔로우·차단이 바뀔 때
function liveSync() {
  if (!me || offTarget) return;
  clearTimeout(liveWait);
  liveWait = setTimeout(async () => {
    const uid = me?.uid; if (!uid || !myFollowsReady || !followersReady) return;
    if (live?.uid !== uid) {
      try { await liveLoadCf(); const d = await getDoc(liveRef()); if (me?.uid !== uid) return; const v = d.exists() ? d.data() : {}; live = { uid, on: !!v.on, scope: v.scope === 'mu' ? 'mu' : 'cf', ap: v.ap !== false, hide: v.hide || [], sent: v.sent || [] }; }
      catch (e) { console.warn('위치 공유', e); return; }
    }
    if (live.on) liveRun(); else sendLive();
  }, 700);
}
function liveRun() {
  if (!liveUnsub) liveUnsub = onSnapshot(collection(db, 'liveTo', me.uid, 'from'), async (s) => {
    const rows = s.docs.map((d) => ({ uid: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
    await liveNames(rows.map((x) => x.uid)).catch(() => {}); if (!live?.on) return; live.inErr = ''; liveRows = rows; sendLive(); liveSheetDraw?.();
  }, (e) => { console.warn('친구 위치', e); liveUnsub = null; if (live) live.inErr = e.code || 'error'; liveSheetDraw?.(); });
  if (!liveTimer) liveTimer = setInterval(() => { if (document.visibilityState === 'visible' && live?.on) liveRun(); }, 60e3);
  liveBeat(); sendLive();
}
const liveBeat = (force) => liveJob(async () => {
  if (!me || !live?.on || !followersReady || !myFollowsReady || document.visibilityState !== 'visible') return;
  const uid = me.uid, to = liveScope().filter((u) => !live.hide.includes(u)).slice(0, LIVE_MAX);
  // 맞팔이 끝났거나 숨긴 사람에게 간 위치는 지우기 (지우지 못하면 목록에 남겨 다음에 다시)
  const gone = live.sent.filter((u) => !to.includes(u)), left = [];
  await Promise.all(gone.map((u) => deleteDoc(doc(db, 'liveTo', u, 'from', uid)).catch(() => left.push(u))));
  // 앱을 켜자마자 허용 창이 뜨지 않게: 이미 허용된 상태가 아니면 머핀을 열 때까지 기다려요
  if (!force && !mapShown && await geo?.state() !== 'granted') return;
  let c; try { c = await livePos(!force); } catch (e) { live.err = e.message; liveSheetDraw?.(); c = null; }
  if (me?.uid !== uid || !live?.on) return;
  const sent = [...new Set([...left, ...(c ? to : live.sent.filter((u) => to.includes(u)))])];
  if (gone.length || sent.length !== live.sent.length || sent.some((u) => !live.sent.includes(u))) { await updateDoc(liveRef(), { sent }); } // 보내기 전에 적어 둬야 끌 때 빠짐없이 지워요
  const fresh = to.filter((u) => !live.sent.includes(u) || liveFail.has(u)); live.sent = sent;
  if (!c) return;
  live.err = '';
  const lat = live.ap ? Math.round(c.latitude * 100) / 100 : +c.latitude.toFixed(5), lng = live.ap ? Math.round(c.longitude * 80) / 80 : +c.longitude.toFixed(5);
  const L = liveLast, moved = !L || L.ap !== live.ap || Math.hypot((lat - L.lat) * 111e3, (lng - L.lng) * 111e3 * Math.cos(lat * Math.PI / 180)) > 60 || Date.now() - L.t > 10 * 60e3;
  const targets = force || moved ? to : fresh;
  if (!targets.length) return;
  await Promise.all(targets.map((u) => setDoc(doc(db, 'liveTo', u, 'from', uid), { lat, lng, ap: live.ap, at: serverTimestamp() }).then(() => liveFail.delete(u), (e) => { console.warn('위치 보내기', e.code); liveFail.set(u, e.code || 'error'); })));
  liveSheetDraw?.();
  if (targets === to) liveLast = { lat, lng, ap: live.ap, t: Date.now() };
});
const livePos = (auto = false) => townPos(auto).catch((e) => { if (e.message === 'denied' || !geo) throw e; return new Promise((ok, no) => geo.getCurrentPosition((p) => ok(p.coords), () => no(e), { enableHighAccuracy: false, timeout: 15000, maximumAge: 10 * 60e3, auto })); });
const liveTurn = (on) => liveJob(async () => {
  const v = { on, scope: live.scope, ap: live.ap, hide: live.hide, sent: live.sent, at: serverTimestamp() };
  await setDoc(liveRef(), v); live.on = on; // 먼저 꺼야 뒤늦은 보내기도 서버가 막아요
  if (on) return;
  liveUnsub?.(); liveUnsub = null; clearInterval(liveTimer); liveTimer = null; liveRows = []; liveLast = null;
  const left = [];
  await Promise.all(live.sent.map((u) => deleteDoc(doc(db, 'liveTo', u, 'from', me.uid)).catch(() => left.push(u))));
  live.sent = left; await updateDoc(liveRef(), { sent: left });
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && live?.on) liveRun(); });
function liveFriends() {
  const mu = new Set(liveMutuals());
  return liveRows.filter((x) => mu.has(x.uid) && isFinite(x.lat) && isFinite(x.lng) && Date.now() - ms(x.at) < LIVE_HOLD).map((x) => ({ ...x, u: liveUsers.get(x.uid) })).filter((x) => x.u && !x.u.missing);
}
function sendLive() {
  if (!mapFrame) return;
  const open = !!me;
  mapFrame.contentWindow?.postMessage({ type: 'muffin:friends', shape: getComputedStyle(document.documentElement).getPropertyValue('--r-av').trim(), blank: SILHOUETTE, open, on: !!live?.on, label: open && live?.on && liveFriends().length ? tt("친구 {0}명", liveFriends().length) : t("친구 위치"), profile: t("프로필"),
    list: open && live?.on ? liveFriends().map((x) => ({ id: x.uid, name: x.u.username, photo: x.u.photo || '', lat: x.lat, lng: x.lng, ap: !!x.ap, now: Date.now() - ms(x.at) < 120e3, ago: Date.now() - ms(x.at) < 120e3 ? t("지금 여기|친구").split('|')[0] : tt("{0} 전 위치", timeAgo(x.at)), note: x.ap ? t("대략적인 위치예요") : '' })) : [] }, location.origin);
}
function liveGoto(id, done) {
  const f = liveFriends().find((x) => x.uid === id); if (!f) return;
  done?.(); if (location.hash !== '#/map') go('#/map');
  setTimeout(() => { sendLive(); mapFrame?.contentWindow?.postMessage({ type: 'muffin:goto', id }, location.origin); }, mapShown ? 60 : 900);
}
const LV_IC = {
  off: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 20V11a7 7 0 0114 0v9l-2.300-1.800L14.300 20 12 18.200 9.700 20l-2.400-1.800z"/><path d="M9.500 11v.6M14.500 11v.6"/></svg>',
  cf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3.500l2.600 5.300 5.900.9-4.300 4.100 1 5.800L12 16.900l-5.200 2.700 1-5.800-4.300-4.100 5.900-.9z"/></svg>',
  mu: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8.500" r="3.500"/><path d="M2.500 20c.6-3.400 3.300-5.500 6.500-5.500s5.900 2.100 6.500 5.500"/><path d="M16 5.300a3.500 3.500 0 010 6.400M18 14.900c1.800.8 3.100 2.500 3.500 5.100"/></svg>',
};
function openLiveSheet() {
  if (!me) return;
  if (!live) { liveSync(); toast(t("잠시 후 다시 눌러 주세요")); return; }
  const back = h('div', { class: 'sheet-back fixed' }), sheet = h('div', { class: 'sheet tw-sheet lv-sheet' });
  const close = () => { liveSheetDraw = null; back.remove(); };
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  let busy = '', ask = ''; // ask: 처음 켤 때 동의를 받는 중인 범위
  const cur = () => (live.on ? live.scope : 'off');
  const oops = (e) => { console.warn('위치 공유', e); toast(t("바꾸지 못했어요. 인터넷 연결을 확인해 주세요")); };
  const pick = async (k) => {
    if (busy || !live || (k === cur() && !ask)) return;
    if (k !== 'off' && !live.on && ask !== k) { ask = k; draw(); return; }
    busy = k; draw();
    const old = live.scope;
    try {
      if (k === 'cf') await liveLoadCf().catch(() => {});
      if (k === 'off') { await liveTurn(false); if (live?.on) throw new Error('off'); sendLive(); toast(t("유령모드예요. 내 위치를 지웠어요")); }
      else {
        if (!live.on) {
          try { await livePos(); } catch (e) { toast(e.message === 'denied' ? t("위치 권한이 꺼져 있어요. 폰 설정에서 허용해 주세요") : t("위치를 찾지 못했어요. 잠시 후 다시 해 주세요")); return; }
          live.scope = k; await liveTurn(true); if (!live?.on) throw new Error('on');
          liveRun(); toast(t("위치 공유를 켰어요"));
        } else { await updateDoc(liveRef(), { scope: k }); live.scope = k; liveBeat(); }
      }
      ask = '';
    } catch (e) { if (live) live.scope = old; oops(e); }
    finally { busy = ''; draw(); }
  };
  const row = (k, title, sub) => { const on = (ask || cur()) === k; return h('button', { type: 'button', class: 'lv-opt' + (on ? ' on' : ''), role: 'radio', 'aria-checked': String(on), 'data-k': k, disabled: !!busy, onclick: () => { if (ask && k === 'off') { ask = ''; draw(); } else if (ask !== k) pick(k); } },
    h('span', { class: 'lv-ic', html: LV_IC[k] }), h('span', { class: 'lv-n' }, h('b', {}, title), h('small', {}, sub)), h('span', { class: 'lv-dot' })); };
  const seg = () => h('div', { class: 'lv-seg', role: 'radiogroup' }, ...[[true, t("대략"), t("1km쯤 안으로 흐리게")], [false, t("정확히"), t("지금 있는 곳 그대로")]].map(([v, a, b]) =>
    h('button', { type: 'button', role: 'radio', 'aria-checked': String(live.ap === v), class: live.ap === v ? 'on' : '', onclick: async () => {
      if (live.ap === v || busy) return; live.ap = v; draw(); if (!live.on) return;
      try { await updateDoc(liveRef(), { ap: v }); liveBeat(true); } catch (e) { live.ap = !v; draw(); oops(e); }
    } }, h('b', {}, a), h('small', {}, b))));
  function draw() {
    if (!live) { close(); return; }
    const y = sheet.scrollTop, on = live.on, ppl = on ? liveScope() : [], fr = liveFriends(), seen = new Set(fr.map((x) => x.uid));
    sheet.replaceChildren(h('div', { class: 'qa-sheet-t' }, t("내 위치를 누구에게 보여 줄까요?")),
      h('div', { class: 'lv-opts', role: 'radiogroup' },
        row('off', t("유령모드"), t("아무에게도 안 보여요. 나도 친구 위치를 못 봐요")),
        row('cf', t("친한 친구"), t("친한 친구 중 맞팔인 사람만")),
        row('mu', t("맞팔 친구"), t("서로 팔로우하는 모두. 새로 맞팔이 된 사람도 포함돼요"))),
      on && live.err ? h('div', { class: 'lv-warn' }, live.err === 'denied' ? t("위치 권한이 꺼져 있어요. 폰 설정에서 허용해 주세요") : t("지금은 내 위치를 찾지 못했어요")) : '',
      on || ask ? seg() : '',
      ask ? h('div', {}, h('ul', { class: 'lv-info' },
        h('li', {}, t("위치 공유를 켠 친구만 내 위치를 볼 수 있어요.")),
        h('li', {}, t("앱을 열어 둔 동안만 바뀌고, 24시간이 지나면 안 보여요.")),
        h('li', {}, t("유령모드로 바꾸면 바로 지워져요."))),
        h('div', { class: 'lv-warn' }, t("실제로 아는 친구에게만 보여 주세요.")),
        h('button', { class: 'btn primary block lv-go', disabled: !!busy, onclick: () => pick(ask) }, busy ? t("켜는 중…") : t("동의하고 켜기"))) : '',
      on ? h('div', { class: 'lv-h' }, t("지도에 보이는 친구")) : '',
      on ? (fr.length ? h('div', { class: 'lv-list' }, ...fr.map((x) => h('button', { type: 'button', class: 'lv-row lv-goto', 'data-u': x.uid, onclick: () => liveGoto(x.uid, close) }, avatar(x.u, 40),
        h('span', { class: 'lv-n' }, h('b', {}, x.u.username), h('small', {}, `${Date.now() - ms(x.at) < 120e3 ? t("지금 여기|친구").split('|')[0] : tt("{0} 전 위치", timeAgo(x.at))}${x.ap ? ` · ${t("대략")}` : ''}`)), h('span', { class: 'tw-here' }, t("지도에서 보기")))))
        : h('div', { class: 'lv-warn' }, live.inErr ? tt("친구 위치를 불러오지 못했어요 ({0})", live.inErr) : t("아직 없어요. 친구도 위치 공유를 켜고, 나를 볼 수 있는 범위에 넣어야 보여요."))) : '',
      on ? h('div', { class: 'lv-h' }, t("내 위치를 볼 수 있는 친구")) : '',
      on ? (ppl.length ? h('div', { class: 'lv-list' }, ...ppl.map((u) => {
        const usr = liveUsers.get(u);
        return h('label', { class: 'lv-row' }, avatar(usr, 40), h('span', { class: 'lv-n' }, h('b', {}, usr?.username || '…'), h('small', {}, liveFail.has(u) ? tt("내 위치를 보내지 못했어요 ({0})", liveFail.get(u)) : seen.has(u) ? t("서로 보여요") : t("아직 이 친구 위치는 안 보여요"))),
          h('input', { type: 'checkbox', class: 'lv-sw switch-input', 'data-u': u, checked: !live.hide.includes(u), onchange: async (e) => {
            const old = live.hide, show = e.target.checked; live.hide = show ? old.filter((x) => x !== u) : [...old, u];
            try { await updateDoc(liveRef(), { hide: live.hide }); liveBeat(); } catch (err) { live.hide = old; draw(); oops(err); }
          } }));
      })) : h('div', { class: 'lv-warn' }, live.scope === 'cf' ? t("친한 친구 중에 맞팔인 사람이 아직 없어요.") : t("아직 맞팔 친구가 없어요."))) : '',
      on && live.scope === 'cf' ? h('button', { class: 'menu-item', onclick: () => { close(); go('#/close-friends'); } }, t("친한 친구 정하기")) : '',
      h('button', { class: 'menu-item cancel', onclick: close }, t("닫기")));
    sheet.scrollTop = y;
  }
  liveSheetDraw = () => { if (!busy) draw(); }; back.append(sheet); document.body.append(back); draw();
  if (live.scope === 'cf') liveLoadCf().then(() => { if (live?.on) liveBeat(); if (back.isConnected && !busy) draw(); }).catch(() => {}); // 다른 기기에서 바꾼 친한 친구도 반영
  liveNames(liveMutuals()).then(() => { if (back.isConnected && !busy) draw(); }).catch(() => {});
}

// ── 동네 커뮤니티 (검색 탭 '동네' · 머핀 지도의 동네 버튼 → #/town) ──────────
//  글은 엽서와 같은 곳(threads)에 town(시·군·구 번호)·cat(주제)을 붙여 저장해요. pub:false 라 추천 피드에는 섞이지 않아요.
//  내 동네: myTowns/{내 uid} = { code, at } (나만 읽음). 정확한 위치는 이 기기 안에서만 쓰고 서버로 보내지 않아요.
//  글쓰기는 인증 뒤 30일 동안, 읽기는 내 동네 글만 (둘 다 서버 규칙으로도 막아요).
const TOWN_DAYS = 30;
const TOWN_IDX = { ko: 1, en: 3, hi: 3, zh: 4, zht: 5, ja: 6 };
const townMap = new Map(TOWNS.map((x) => [x[0], x]));
// 해외: towns-world.json(GeoNames 도시, 인증할 때만 받음) → 번호는 'W'+GeoNames 번호. 한 번 찾은 도시는 기기에 이름을 적어 둬요
//  도시 한 줄: [번호, 나라, 이름, 위도, 경도, 인구(천 명), 현지 이름, 미국 주]
const worldTown = new Map();
const townKnown = (c) => townMap.has(c) || worldTown.has(c);
const countryName = (cc) => { try { return new Intl.DisplayNames([LOCALE], { type: 'region' }).of(cc) || cc; } catch { return cc; } };
let worldLoad = null;
const loadWorld = () => (worldLoad ||= fetch('./towns-world.json').then((q) => { if (!q.ok) throw new Error('geo'); return q.json(); }).catch((e) => { worldLoad = null; throw e; }));
const townName = (c) => { const w = worldTown.get(c); if (w) return (['ja', 'zh', 'zht'].includes(LANG) && w[6]) || w[2]; const x = townMap.get(c); return x ? x[TOWN_IDX[LANG] || 3] : t("동네"); };
const TOWN_SIDO = { 서울: ["Seoul", "首尔", "首爾", "सियोल", "ソウル"], 부산: ["Busan", "釜山", "釜山", "बुसान", "釜山"], 대구: ["Daegu", "大邱", "大邱", "डेगू", "大邱"], 인천: ["Incheon", "仁川", "仁川", "इंचियोन", "仁川"], 전남광주: ["Jeonnam-Gwangju", "全南光州", "全南光州", "जोन्नाम-ग्वांगजू", "全南光州"], 대전: ["Daejeon", "大田", "大田", "डेजॉन", "大田"], 울산: ["Ulsan", "蔚山", "蔚山", "उलसान", "蔚山"], 세종: ["Sejong", "世宗", "世宗", "सेजोंग", "世宗"], 경기: ["Gyeonggi", "京畿", "京畿", "ग्योंगी", "京畿"], 강원: ["Gangwon", "江原", "江原", "गांगवोन", "江原"], 충북: ["Chungbuk", "忠北", "忠北", "चुंगबुक", "忠北"], 충남: ["Chungnam", "忠南", "忠南", "चुंगनाम", "忠南"], 전북: ["Jeonbuk", "全北", "全北", "जोनबुक", "全北"], 경북: ["Gyeongbuk", "庆北", "慶北", "ग्योंगबुक", "慶北"], 경남: ["Gyeongnam", "庆南", "慶南", "ग्योंगनाम", "慶南"], 제주: ["Jeju", "济州", "濟州", "जेजू", "済州"] };
const townSido = (c) => { const w = worldTown.get(c); if (w) return (w[7] ? w[7] + ', ' : '') + countryName(w[1]); const k = townMap.get(c)?.[2] || ''; const i = { en: 0, zh: 1, zht: 2, hi: 3, ja: 4 }[LANG]; return i === undefined ? k : TOWN_SIDO[k]?.[i] || k; };
const TOWN_CATS = [['talk', t("일상|동네")], ['news', t("동네 소식|동네")], ['food', t("맛집|동네")], ['ask', t("질문|동네")], ['lost', t("분실물|동네")]].map(([k, l]) => [k, l.split('|')[0]]);
const townCat = (k) => (TOWN_CATS.find((c) => c[0] === k) || TOWN_CATS[0])[1];
const TW_PIN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21.2s7-6.3 7-11.4a7 7 0 10-14 0c0 5.100 7 11.400 7 11.400z"/><path d="M9 11.200v-2.600L12 6.400l3 2.200v2.600z"/></svg>';
let townState = null; // { uid, code, at }
const townKey = () => `myTown_${me?.uid}`;
function myTown() {
  if (!me) return null;
  if (townState?.uid !== me.uid) { let c = null; try { c = JSON.parse(lsGet(townKey()) || 'null'); } catch { /* 무시 */ } if (Array.isArray(c?.w) && /^W\d+$/.test(c.code)) worldTown.set(c.code, c.w); townState = { uid: me.uid, code: townKnown(c?.code) ? c.code : '', at: Number(c?.at) || 0 }; }
  return townState.code ? townState : null;
}
const townFresh = () => { const m = myTown(); return !!m && Date.now() - m.at < TOWN_DAYS * 86400e3 - 60e3; };
function setMyTown(code, at) { townState = { uid: me.uid, code, at }; lsSet(townKey(), JSON.stringify(code ? { code, at, ...(worldTown.has(code) ? { w: worldTown.get(code) } : {}) } : null)); }
// 다른 기기에서 인증한 동네도 맞춰 와요
async function loadMyTown() {
  const uid = me.uid;
  try { const d = await getDoc(doc(db, 'myTowns', uid)); if (me?.uid !== uid) return; const v = d.exists() ? d.data() : null; if (/^W\d+$/.test(v?.code || '') && !townKnown(v.code)) { const w = (await loadWorld()).find((x) => 'W' + x[0] === v.code); if (w) worldTown.set(v.code, w); if (me?.uid !== uid) return; } setMyTown(townKnown(v?.code) ? v.code : '', ms(v?.at)); } catch (e) { console.warn('동네', e); }
}
// 위치 → 시·군·구: 경계 자료(towns-geo.json)를 받아 이 기기에서 계산. 경계 근처면 이웃 동네도 고를 수 있게 함께 돌려줘요
async function townsNear(lat, lng, acc) {
  const r = await fetch('./towns-geo.json'); if (!r.ok) throw new Error('geo'); const geo = await r.json();
  const kx = Math.cos((lat * Math.PI) / 180) * 111320, ky = 110574, out = [];
  for (const [code, rings] of Object.entries(geo)) {
    if (!townMap.has(code)) continue;
    let inside = false, best = Infinity;
    for (const g of rings) for (let i = 0, j = g.length - 1; i < g.length; j = i++) {
      const ax = (g[j][0] - lng) * kx, ay = (g[j][1] - lat) * ky, bx = (g[i][0] - lng) * kx, by = (g[i][1] - lat) * ky;
      if ((ay > 0) !== (by > 0) && 0 < ((bx - ax) * -ay) / (by - ay) + ax) inside = !inside;
      const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy, k = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
      best = Math.min(best, Math.hypot(ax + k * dx, ay + k * dy));
    }
    out.push({ code, d: inside ? 0 : best });
  }
  out.sort((a, b) => a.d - b.d);
  if (!out.length || out[0].d > 5000) return worldNear(lat, lng); // 한국 밖
  const lim = Math.max(700, Math.min(acc || 0, 3000));
  const near = out.filter((x) => x.d <= lim).slice(0, 4);
  return (near.length ? near : out.slice(0, 1)).map((x) => x.code);
}
// 해외: 60km 안의 도시를 가까운 순으로 (큰 도시는 넓으니 인구로 어림한 반지름만큼 빼고 재요)
async function worldNear(lat, lng) {
  const kx = Math.cos((lat * Math.PI) / 180) * 111.32, out = [];
  for (const w of await loadWorld()) {
    if (Math.abs(w[3] - lat) > 0.6) continue;
    const dLng = ((w[4] - lng + 540) % 360) - 180, d = Math.hypot(dLng * kx, (w[3] - lat) * 110.57);
    if (d <= 60) out.push({ w, s: Math.max(0, d - Math.sqrt((w[5] * 1000) / (Math.PI * 4000))), d });
  }
  out.sort((a, b) => a.s - b.s || a.d - b.d);
  return out.slice(0, 4).map(({ w }) => { worldTown.set('W' + w[0], w); return 'W' + w[0]; });
}
const townPos = (auto = false) => new Promise((ok, no) => {
  if (!geo) { no(new Error('none')); return; }
  geo.getCurrentPosition((p) => ok(p.coords), (e) => no(new Error(e.code === 1 ? 'denied' : 'fail')), { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000, auto });
});
function openTownVerify(onDone) {
  const back = h('div', { class: 'sheet-back fixed' }), sheet = h('div', { class: 'sheet tw-sheet' });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  const cancel = () => h('button', { class: 'menu-item cancel', onclick: close }, t("취소"));
  const fail = (title, txt) => sheet.replaceChildren(h('div', { class: 'qa-sheet-t' }, title), h('div', { class: 'tw-txt' }, txt), h('button', { class: 'btn primary block', onclick: run }, t("다시 해 보기")), cancel());
  const pick = (codes) => sheet.replaceChildren(
    h('div', { class: 'qa-sheet-t' }, codes.length > 1 ? t("어느 동네에 살고 있어요?") : t("여기가 내 동네예요?")),
    codes.length > 1 ? h('div', { class: 'tw-txt' }, codes[0][0] === 'W' ? t("가까운 도시 중에서 골라 주세요.") : t("동네가 맞닿은 곳이라 하나를 고를 수 있어요.")) : '',
    ...codes.map((c, i) => h('button', { class: 'tw-pick', 'data-c': c, onclick: async (e) => {
      sheet.querySelectorAll('.tw-pick').forEach((b) => { b.disabled = true; }); e.currentTarget.classList.add('on');
      try { await setDoc(doc(db, 'myTowns', me.uid), { code: c, at: serverTimestamp() }); setMyTown(c, Date.now()); close(); toast(tt("{0} 인증 완료!", townName(c))); onDone?.(c); }
      catch (err) { console.warn(err); fail(t("동네를 저장하지 못했어요"), t("인터넷 연결을 확인하고 다시 해 주세요.")); }
    } }, h('span', { class: 'tw-pick-ic', html: TW_PIN }), h('span', { class: 'tw-pick-n' }, h('b', {}, townName(c)), h('small', {}, townSido(c))), i === 0 && codes.length > 1 ? h('span', { class: 'tw-here' }, c[0] === 'W' ? t("제일 가까워요") : t("지금 여기")) : '')),
    cancel());
  async function run() {
    sheet.replaceChildren(h('div', { class: 'qa-sheet-t' }, t("동네를 찾는 중…")), h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' })), cancel());
    try {
      const c = await townPos();
      if (c.accuracy > 5000) { fail(t("위치가 정확하지 않아요"), t("폰 설정에서 이 앱의 ‘정확한 위치’를 켜고 다시 해 주세요.")); return; }
      const codes = await townsNear(c.latitude, c.longitude, c.accuracy);
      if (!back.isConnected) return;
      if (!codes.length) { fail(t("근처에 고를 도시가 없어요"), t("도시와 가까운 곳에서 다시 해 주세요.")); return; }
      pick(codes);
    } catch (e) {
      console.warn(e); if (!back.isConnected) return;
      if (e.message === 'denied') fail(t("위치 권한이 꺼져 있어요"), t("폰 설정에서 위치를 허용한 뒤 다시 해 주세요."));
      else fail(t("동네를 찾지 못했어요"), t("창가나 바깥에서 다시 해 보세요. 인터넷 연결도 확인해 주세요."));
    }
  }
  back.append(sheet); document.body.append(back); run();
}
// 인증 안내 (처음 또는 30일이 지났을 때)
function townIntro(onDone, again = false) {
  return h('div', { class: 'tw-intro' },
    h('div', { class: 'tw-intro-ic', html: TW_PIN }),
    h('div', { class: 'tw-intro-t' }, again ? t("동네를 다시 확인해 주세요") : t("우리 동네 이야기, 여기 다 있어요")),
    h('div', { class: 'tw-txt' }, again ? t("글을 쓰려면 30일에 한 번, 동네에 있는지 확인해요.") : t("맛집, 질문, 잃어버린 물건까지 이웃끼리 나눠요.")),
    h('button', { class: 'btn primary block', type: 'button', onclick: () => openTownVerify(onDone) }, t("내 위치로 동네 인증")),
    h('div', { class: 'tw-fine' }, t("정확한 위치는 이 기기에서만 쓰고, 동네 이름만 저장해요.")));
}
function townChips(cur, onPick, all = true) {
  const row = h('div', { class: 'tw-chips no-swipe-back' });
  for (const [k, l] of [...(all ? [['', t("전체")]] : []), ...TOWN_CATS]) row.append(h('button', { type: 'button', class: 'tw-chip' + (k === cur ? ' on' : ''), 'data-k': k, 'aria-pressed': String(k === cur), onclick: () => {
    row.querySelectorAll('button').forEach((b) => { const on = b.dataset.k === k; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); }); onPick(k);
  } }, l));
  return row;
}
function townFeed() {
  const box = h('div', { class: 'tw-feed' });
  const list = h('div', {});
  const more = h('button', { class: 'th-moreload', type: 'button', onclick: () => { shown += 30; draw(); } }, t("더 보기"));
  let posts = [], cat = '', shown = 30, unsub = null, loaded = false, failed = false, alive = true, code = '';
  const draw = () => {
    if (!alive) return;
    if (!loaded) { list.replaceChildren(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' }))); return; }
    if (failed) { list.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, t("동네 글을 불러오지 못했어요")), h('button', { type: 'button', class: 'btn sm', onclick: () => listen() }, t("다시 해 보기")))); return; }
    const rows = posts.filter((p) => thVisible(p) && (!cat || p.cat === cat));
    if (!rows.length) { list.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, cat ? tt("아직 ‘{0}’ 글이 없어요", townCat(cat)) : tt("{0}의 첫 글을 남겨 보세요", townName(code))), t("오른쪽 아래 연필을 누르면 이웃에게 보여요."))); return; }
    list.replaceChildren(...rows.slice(0, shown).map((p) => thCard(p, { inTown: true })));
    if (rows.length > shown) list.append(more);
  };
  const listen = () => {
    unsub?.(); loaded = false; failed = false; draw();
    unsub = onSnapshot(query(collection(db, 'threads'), where('town', '==', code), limit(200)), async (s) => {
      posts = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      await thLoadUsers(posts.map((p) => p.uid)).catch(() => {}); loaded = true; draw();
    }, (e) => { console.warn('동네 글', e); loaded = failed = true; draw(); });
  };
  const build = () => {
    if (!alive) return;
    const m = myTown();
    if (!m) { unsub?.(); unsub = null; code = ''; box.replaceChildren(townIntro(build)); return; }
    if (m.code === code) return;
    code = m.code; posts = [];
    box.replaceChildren(
      h('div', { class: 'tw-head' }, h('span', { class: 'tw-head-ic', html: TW_PIN }),
        h('div', { class: 'tw-head-n' }, h('b', {}, townName(code)), h('small', {}, tt("{0} · 이웃끼리만 보여요", townSido(code)))),
        h('button', { type: 'button', class: 'tw-change', onclick: () => openTownVerify(build) }, t("동네 바꾸기"))),
      townChips(cat, (k) => { cat = k; shown = 30; draw(); }), list);
    if (!offTarget) listen(); else draw();
  };
  build();
  if (!offTarget) loadMyTown().then(build);
  box.stop = () => { alive = false; unsub?.(); };
  return box;
}
// 엽서·동네 글 화면의 뒤로 가기: 동네 화면(#/town)에서 왔으면 거기로, 아니면 검색 탭으로
function thBack() {
  const prev = navStack[navStack.length - 1];
  if (prev === '#/town') return { back: true, go: goBack, to: prev };
  return { back: '#/search', go: () => go('#/search', { replace: true, back: true }), to: '#/search' };
}
function viewTown() {
  setTabs(null);
  const feed = townFeed();
  const body = h('div', { class: 'scroll tw-body' }, feed);
  const scr = h('div', { class: 'screen tw-screen' }, header({ back: true, title: t("동네") }), body,
    h('a', { class: 'th-fab', href: '#/town/write', 'aria-label': t("동네 글 쓰기"), html: TH_IC.pen }));
  mount(scr);
  enableSwipeBack(scr, goBack, () => navStack[navStack.length - 1] || HOME);
  return () => feed.stop();
}

// ── 엽서 쓰기 ───────────────────────────────────────────────────────────
function viewThreadWrite(town = false) {
  setTabs(null);
  const bk = thBack();
  let cat = 'talk';
  if (town && !townFresh()) { // 동네 인증이 아직이거나 30일이 지남 → 인증부터
    const scr = h('div', { class: 'screen th-write' }, header({ back: bk.back, title: t("동네 글 쓰기") }), h('div', { class: 'scroll' }, townIntro(() => route(), !!myTown())));
    mount(scr); enableSwipeBack(scr, bk.go, bk.to);
    if (!offTarget) loadMyTown().then(() => { if (scr.isConnected && townFresh()) route(); });
    return;
  }
  let image = '', vid = null, busy = false; // vid = { file, meta } (사진과 영상 중 하나만)
  const ta = h('textarea', { class: 'th-ta', rows: '3', maxlength: String(TH_MAX), placeholder: town ? tt("{0} 이웃에게 하고 싶은 말을 써 보세요", townName(myTown().code)) : t("누구에게나 보내는 엽서를 써 보세요\n#태그 를 달면 같은 태그끼리 모아 볼 수 있어요") });
  if (thDraft && !town) { ta.value = thDraft; thDraft = ''; }
  const tagBox = h('div', { class: 'th-w-tags' });
  const cnt = h('span', { class: 'th-cnt' });
  const pic = h('div', {});
  const post = h('button', { class: 'btn primary th-post-btn', type: 'button', disabled: true }, t("올리기"));
  const upd = () => {
    const n = ta.value.length;
    cnt.textContent = n > TH_MAX - 100 ? `${TH_MAX - n}` : '';
    post.disabled = busy || !(ta.value.trim() || image || vid);
    ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight}px`;
    const tg = thTagsOf(ta.value);
    tagBox.replaceChildren(...tg.map((t) => h('span', { class: 'th-chip' }, `#${t}`)), tg.length >= 10 ? h('span', { class: 'th-w-max' }, t("태그는 10개까지")) : '');
  };
  const drawPic = () => pic.replaceChildren(image
    ? h('div', { class: 'th-pic' }, h('img', { src: image, alt: '' }), h('button', { type: 'button', class: 'qa-pic-x', 'aria-label': t("사진 빼기"), onclick: () => { image = ''; drawPic(); upd(); } }, '✕'))
    : vid ? h('div', { class: 'th-pic th-vpic' }, videoThumb(vid.meta, () => openVideoViewer(vid.meta, async () => vid.file)),
      h('button', { type: 'button', class: 'qa-pic-x', 'aria-label': t("영상 빼기"), onclick: () => { vid = null; drawPic(); upd(); } }, '✕'))
      : '');
  const addPic = h('button', { type: 'button', class: 'th-addpic', 'aria-label': t("사진"), html: ICON.photo, onclick: async () => {
    const f = await pickImage(); if (!f) return;
    try { image = (await compressImage(f, 1280, 600_000)).url; vid = null; drawPic(); upd(); } catch { toast(t("사진을 넣지 못했어요")); }
  } });
  const addVid = h('button', { type: 'button', class: 'th-addpic', 'aria-label': t("동영상"), html: ICON.video, onclick: () => {
    const inp = h('input', { type: 'file', accept: 'video/*', style: 'display:none' });
    inp.addEventListener('change', async () => {
      let f = inp.files?.[0]; inp.remove(); if (!f) return;
      if (!/^video\//.test(f.type || '')) { toast(t("동영상 파일만 올릴 수 있어요")); return; }
      const g = await prepareVideo(f); // 아이폰(HEVC)·큰 영상은 어디서나 재생되는 MP4로 바꿔요
      if (!g) return;
      f = g;
      const meta = await videoMeta(f);
      vid = { file: f, meta: { ...meta, type: f.type, name: f.name } }; image = ''; drawPic(); upd();
    });
    document.body.append(inp); inp.click();
  } });
  const hashBtn = h('button', { type: 'button', class: 'th-addpic th-hashbtn', 'aria-label': t("태그 달기"), onclick: () => {
    const v = ta.value, at = ta.selectionStart ?? v.length;
    const pre = at > 0 && !/\s/.test(v[at - 1]) ? ' #' : '#';
    ta.value = v.slice(0, at) + pre + v.slice(at); ta.focus(); ta.selectionStart = ta.selectionEnd = at + pre.length; upd();
  } }, '#');
  ta.addEventListener('input', upd);
  post.addEventListener('click', async () => {
    if (post.disabled) return;
    busy = true; upd(); post.textContent = t("올리는 중...");
    try {
      const id = thNewId();
      let video = null;
      if (vid) {
        // 영상 조각부터 올리고(tmedia/{엽서id}_{번호}), 다 올라가면 엽서를 만들어요
        const n = await uploadChunks(collection(db, 'tmedia'), id, vid.file, (pct) => { post.textContent = tt("영상 {0}%", pct); });
        const m = vid.meta;
        video = { id, n, size: vid.file.size, type: String(vid.file.type).slice(0, 120), dur: Math.round((m.dur || 0) * 10) / 10, w: m.w || 0, h: m.h || 0, ...(m.thumb ? { thumb: m.thumb } : {}) };
        videoBlobCache.set(id, vid.file);
      }
      await setDoc(doc(db, 'threads', id), { uid: me.uid, text: ta.value.trim(), tags: thTagsOf(ta.value), image, ...(video ? { video } : {}), pub: town ? false : !me.isPrivate, ...(town ? { town: myTown().code, cat } : {}), likes: [], replyCount: 0, createdAt: serverTimestamp() });
      thPool = null;
      toast(town ? t("동네에 올렸어요") : t("엽서를 올렸어요"));
      if (town) bk.go(); else go('#/search', { replace: true });
    } catch (e) {
      console.warn(e); toast(town ? t("글을 올리지 못했어요. 잠시 후 다시 해 주세요") : t("엽서를 올리지 못했어요")); busy = false; post.textContent = t("올리기"); upd();
    }
  });
  const scr = h('div', { class: 'screen th-write' },
    header({ back: bk.back, title: town ? t("동네 글 쓰기") : t("새 엽서"), right: post }),
    h('div', { class: 'scroll th-write-body' },
      town ? townChips(cat, (k) => { cat = k; }, false) : '',
      h('div', { class: 'th-w-row' }, avatar(me, 40),
        h('div', { class: 'th-w-main' }, h('div', { class: 'th-name' }, me.username), ta, pic,
          tagBox, h('div', { class: 'th-w-tools' }, addPic, addVid, hashBtn, cnt))),
      h('div', { class: 'th-w-note' }, town ? h('span', {}, tt("{0} 이웃에게 아이디와 함께 보여요.", townName(myTown().code)), h('br'), t("집 주소, 학교, 전화번호는 적지 마세요.")) : me.isPrivate ? t("🔒 비공개 계정이라 팔로워에게만 보여요.") : t("🌏 누구나 볼 수 있어요."))));
  mount(scr);
  enableSwipeBack(scr, bk.go, bk.to);
  setTimeout(() => ta.focus(), 80);
  upd();
}

// ── 엽서 보기 + 답장 ───────────────────────────────────────────────────
function viewThread(id) {
  setTabs(null);
  const bk = thBack(), ttl = h('div', { class: 'title' }, t("엽서"));
  const body = h('div', { class: 'scroll th-detail-body' });
  const ta = h('textarea', { rows: '1', maxlength: String(TH_MAX), placeholder: t("답장 남기기...") });
  const send = h('button', { class: 'send-btn', type: 'button', disabled: true }, t("보내기"));
  const composer = h('div', { class: 'composer' }, h('div', { class: 'composer-inner' }, ta, send));
  const scr = h('div', { class: 'screen th-detail' + (trkSeen.has(id) ? ' ms-dt mroom' : '') }, header({ back: bk.back, titleEl: ttl }), body, composer);
  if (trkSeen.has(id)) ttl.textContent = t("음악");
  mount(scr);
  enableSwipeBack(scr, bk.go, bk.to);
  let p = null, replies = [], busy = false, stamp = null;
  // 음악: 듣는 중에 답장을 쓰기 시작하면 그 순간(초)에 남겨요. 칩을 누르면 빼요
  const chip = h('button', { type: 'button', class: 'trk-stamp', hidden: true, onclick: () => { stamp = null; chip.hidden = true; } });
  composer.prepend(chip);
  ta.addEventListener('focus', () => { if (!isTrk(p) || mp.cur?.id !== id || !mpTime()) return; stamp = Math.min(600, Math.floor(mpTime())); chip.textContent = tt("{0}에 남기기 ✕", fmtClip(stamp)); chip.hidden = false; });
  const upd = () => { send.disabled = busy || !ta.value.trim() || !p; ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`; };
  ta.addEventListener('input', upd);
  send.addEventListener('pointerdown', (e) => e.preventDefault());
  send.addEventListener('click', async () => {
    if (send.disabled) return;
    busy = true; upd();
    try {
      const b = writeBatch(db);
      b.set(doc(collection(db, 'threads', id, 'replies')), { uid: me.uid, text: ta.value.trim(), ...(stamp !== null ? { at: stamp } : {}), createdAt: serverTimestamp() });
      b.update(doc(db, 'threads', id), { replyCount: increment(1) });
      await b.commit();
      sendNotif(p.uid, 'reply', id, { text: ta.value.trim().slice(0, 100) });
      ta.value = ''; stamp = null; chip.hidden = true;
    } catch (e) { console.warn(e); toast(t("답장을 남기지 못했어요")); }
    busy = false; upd();
  });
  const draw = () => {
    if (!p) return;
    if (p.town) ttl.textContent = t("동네 글");
    for (const c of ['ms-dt', 'mroom']) scr.classList.toggle(c, isTrk(p)); if (isTrk(p)) ttl.textContent = t("음악"); // 음악은 상세도 검은 화면
    const card = thCard(p, { detail: true, onDeleted: bk.go });
    const jump = (r) => { const f = r.at / (p.music.dur || 1); if (mp.cur?.id === id) { mpSeek(f); if (!mp.on) mpToggle(); } else mpPlay(p, [p], f); };
    if (isTrk(p)) { // 파형 아래: 남긴 사람 얼굴과, 그 순간에 뜨는 말
      const on = replies.filter((r) => typeof r.at === 'number' && r.at <= p.music.dur && !myBlocks.has(r.uid)), tk = card.querySelector('.trk'), line = h('div', { class: 'trk-say' });
      if (on.length) {
        tk.querySelector('.trk-in').append(h('div', { class: 'trk-pins' }, ...on.slice(0, 40).map((r) => h('button', { type: 'button', style: `left:${(r.at / p.music.dur * 100).toFixed(1)}%`, 'aria-label': `${thUser(r.uid).username} ${fmtClip(r.at)}`, onclick: () => jump(r) }, avatar(thUser(r.uid), 18)))), line);
        tk.onTick = (s) => { const r = s < 0 ? null : on.filter((x) => s >= x.at && s < x.at + 4).pop(), k = r?.id || ''; if (line.dataset.k === k) return; line.dataset.k = k; line.replaceChildren(...(r ? [h('b', {}, thUser(r.uid).username), ` ${r.text}`] : [])); };
      }
    }
    body.replaceChildren(card,
      h('div', { class: 'th-replies-h' }, tt("답장 {0}", replies.length)),
      ...replies.filter((r) => !myBlocks.has(r.uid)).map((r) => {
        const u = thUser(r.uid), canDel = r.uid === me.uid || p.uid === me.uid;
        return h('div', { class: 'th-reply' }, h('a', { href: `#/u/${r.uid}` }, avatar(u, 32)),
          h('div', { class: 'th-main' },
            h('div', { class: 'th-head' }, h('a', { class: 'th-name', href: `#/u/${r.uid}` }, u.username), h('span', { class: 'th-time' }, relAgo(r.createdAt)), typeof r.at === 'number' && isTrk(p) ? h('button', { type: 'button', class: 'trk-at', onclick: () => jump(r) }, fmtClip(r.at)) : '',
              canDel ? h('button', { type: 'button', class: 'th-del', onclick: async () => {
                if (!confirm(t("이 답장을 삭제할까요?"))) return;
                try { const b = writeBatch(db); b.delete(doc(db, 'threads', id, 'replies', r.id)); b.update(doc(db, 'threads', id), { replyCount: increment(-1) }); await b.commit(); }
                catch { toast(t("삭제하지 못했어요")); }
              } }, t("삭제")) : ''),
            thRichText(r.text)));
      }));
  };
  body.append(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' })));
  if (offTarget) return () => {};
  const u1 = onSnapshot(doc(db, 'threads', id), async (s) => {
    if (!s.exists()) { body.replaceChildren(h('div', { class: 'empty' }, t("없어진 엽서예요."))); composer.remove(); return; }
    p = { id: s.id, ...s.data({ serverTimestamps: 'estimate' }) };
    await thLoadUsers([p.uid]); draw(); upd();
  }, () => body.replaceChildren(h('div', { class: 'empty' }, t("볼 수 없는 글이에요. 다른 동네 글은 그 동네에서만 보여요."))));
  const u2 = onSnapshot(query(collection(db, 'threads', id, 'replies'), orderBy('createdAt', 'asc'), limit(300)), async (s) => {
    replies = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
    await thLoadUsers(replies.map((r) => r.uid)); draw();
  }, () => {});
  return () => { u1(); u2(); };
}

// ── 해시태그 · 엽서 검색 ─────────────────────────────────────────────
//  글 속 #태그 를 찾아 tags[] 로 저장해요 (최대 10개, 소문자). 눌러서 태그 모음(#/tag/이름)으로.
//  태그 모음·엽서 검색은 최근 공개 엽서(최대 300개) 안에서 찾아요 (색인 추가 없이).
const TAG_RE = /#([\p{L}\p{N}_]{1,30})/gu;
const thTagsOf = (text) => [...new Set([...String(text || '').matchAll(TAG_RE)].map((m) => m[1].toLowerCase()))].slice(0, 10);
// 글을 그리되 #태그 는 눌리는 초록 글씨로 (엽서 카드가 <a>라서 안쪽은 <span> + 직접 이동)
function thRichText(text, cls = 'th-text') {
  const box = h('div', { class: cls });
  let last = 0;
  for (const m of String(text).matchAll(TAG_RE)) {
    if (m.index > last) box.append(text.slice(last, m.index));
    const tag = m[1].toLowerCase();
    box.append(h('span', { class: 'th-tag', role: 'link', onclick: (e) => { e.preventDefault(); e.stopPropagation(); go(`#/tag/${encodeURIComponent(tag)}`); } }, m[0]));
    last = m.index + m[0].length;
  }
  if (last < text.length) box.append(text.slice(last));
  return box;
}
let thPool = null, thPoolAt = 0;
async function thRecentPool(force = false) {
  if (!force && thPool && Date.now() - thPoolAt < 60000) return thPool;
  const s = await getDocs(query(collection(db, 'threads'), where('pub', '==', true), limit(300)));
  thPool = s.docs.map((d) => ({ id: d.id, ...d.data() })).filter(thVisible);
  thPoolAt = Date.now();
  await thLoadUsers(thPool.map((p) => p.uid));
  return thPool;
}
// 인기 태그: 최근 7일 엽서에 많이 쓰인 순
function thTrending(pool, n = 12) {
  const cnt = new Map(), since = Date.now() - 7 * 86400e3;
  pool.forEach((p) => { if (ms(p.createdAt) >= since) (p.tags || []).forEach((t) => cnt.set(t, (cnt.get(t) || 0) + 1 + (p.likes?.length || 0) * 0.2)); });
  return [...cnt].sort((a, b) => b[1] - a[1]).slice(0, n).map(([t]) => t);
}
function thTagCount(pool, tag) { return pool.filter((p) => (p.tags || []).includes(tag)).length; }
const thTagChip = (t, extra = '') => h('a', { class: 'th-chip', href: `#/tag/${encodeURIComponent(t)}` }, `#${t}`, extra ? h('span', {}, extra) : '');

// 최근 검색어 (사람 말고 낱말·태그)
const kwKey = () => `recentKw_${me?.uid}`;
const getRecentKw = () => { try { return JSON.parse(lsGet(kwKey()) || '[]'); } catch { return []; } };
function addRecentKw(q) { q = q.trim(); if (!q) return; lsSet(kwKey(), JSON.stringify([q, ...getRecentKw().filter((x) => x !== q)].slice(0, 12))); }
function removeRecentKw(q) { lsSet(kwKey(), JSON.stringify(getRecentKw().filter((x) => x !== q))); }

// ── 태그 모음 화면 ───────────────────────────────────────────────────
let thDraft = ''; // 글쓰기 화면에 미리 넣어 둘 글 (태그 모음에서 '이 태그로 쓰기')
function viewTag(tag) {
  setTabs(null);
  if (!offTarget) thVisitTag(tag); // 추천에 반영 (이 기기에만 저장)
  const body = h('div', { class: 'scroll th-tag-body' });
  const fab = h('button', { class: 'th-fab', type: 'button', 'aria-label': tt("#{0} 로 엽서 쓰기", tag), html: TH_IC.pen, onclick: () => { thDraft = `#${tag} `; go('#/write'); } });
  const scr = h('div', { class: 'screen th-tagscreen' }, header({ back: '#/search', title: `#${tag}` }), body, fab);
  mount(scr);
  enableSwipeBack(scr, () => go('#/search', { replace: true, back: true }), '#/search');
  body.append(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' })));
  if (offTarget) return;
  let alive = true;
  thRecentPool(true).then((pool) => {
    if (!alive) return;
    const rows = pool.filter((p) => (p.tags || []).includes(tag));
    body.replaceChildren(
      h('div', { class: 'th-tag-hero' }, h('div', { class: 'th-tag-big' }, `#${tag}`), h('div', { class: 'th-tag-sub' }, tt("엽서 {0}개", rows.length))),
      ...(rows.length ? rows.map((p) => thCard(p)) : [h('div', { class: 'empty' }, h('div', { class: 'big' }, t("아직 이 태그의 엽서가 없어요")), t("연필을 눌러 첫 엽서를 써 보세요."))]));
  }).catch(() => body.replaceChildren(h('div', { class: 'empty' }, t("불러오지 못했어요."))));
  return () => { alive = false; };
}

// ── 개편한 검색: 사람 · 엽서 · 태그 ─────────────────────────────────
let srchTab = 'all';
async function renderSearchHome(list, target, rerender) {
  // 검색어가 없을 때: 최근 검색어 + 최근 검색한 사람 + 인기 태그
  list.replaceChildren();
  const kws = getRecentKw();
  if (kws.length) list.append(h('div', { class: 'srch-sec' }, h('div', { class: 'srch-h' }, t("최근 검색어")),
    h('div', { class: 'srch-kws' }, kws.map((q) => h('span', { class: 'srch-kw' },
      h('button', { type: 'button', onclick: () => rerender(q) }, q),
      h('button', { type: 'button', class: 'x', 'aria-label': t("지우기"), onclick: () => { removeRecentKw(q); rerender(''); } }, '✕'))))));
  const people = h('div', {});
  const trend = h('div', { class: 'srch-sec' });
  list.append(trend, people);
  renderRecentSearches(people, target, () => rerender(''));
  if (inFocus()) return;
  try {
    const pool = await thRecentPool();
    const tags = thTrending(pool);
    if (tags.length) trend.append(h('div', { class: 'srch-h' }, t("🔥 인기 태그")), h('div', { class: 'srch-chips' }, tags.map((t) => thTagChip(t))));
  } catch { /* 피드 규칙 전이면 생략 */ }
}
async function renderSearchResults(list, q, target, onTab) {
  const isTag = q.startsWith('#');
  const word = (isTag ? q.slice(1) : q).toLowerCase().trim();
  const tabs = h('div', { class: 'srch-tabs' });
  const box = h('div', {});
  list.replaceChildren(tabs, box);
  if (isTag && srchTab === 'people') srchTab = 'all';
  const T = inFocus() ? [['people', t("사람")]] : [['all', t("전체")], ['people', t("사람")], ['posts', t("엽서")], ['tags', t("태그")]];
  if (inFocus()) srchTab = 'people';
  T.forEach(([k, l]) => tabs.append(h('button', { type: 'button', class: srchTab === k ? 'on' : '', onclick: () => { srchTab = k; onTab(); } }, l)));
  box.append(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' })));
  const [users, pool] = await Promise.all([
    isTag || !word ? [] : searchUsers(q).catch(() => []),
    inFocus() ? [] : thRecentPool().catch(() => []),
  ]);
  if (!list.isConnected) return;
  const posts = word ? pool.filter((p) => (isTag ? (p.tags || []).includes(word) : `${p.text || ''} ${p.music?.t || ''}`.toLowerCase().includes(word) || (p.tags || []).some((t) => t.includes(word)))) : [];
  const tagSet = new Map();
  pool.forEach((p) => (p.tags || []).forEach((t) => { if (t.includes(word)) tagSet.set(t, (tagSet.get(t) || 0) + 1); }));
  const tags = [...tagSet].sort((a, b) => (b[0] === word) - (a[0] === word) || b[1] - a[1]).slice(0, 20);
  const userRow = (u) => h('a', { class: 'row', href: target(u), onclick: () => { addRecentSearch(u.uid); } }, avatar(u, 44),
    h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || '')));
  const tagRow = ([t, n]) => h('a', { class: 'row srch-tagrow', href: `#/tag/${encodeURIComponent(t)}`, onclick: () => addRecentKw(`#${t}`) },
    h('div', { class: 'srch-hash' }, '#'), h('div', { class: 'main' }, h('div', { class: 'l1' }, `#${t}`), h('div', { class: 'l2' }, tt("엽서 {0}개", n))));
  const section = (title, more, kids) => h('div', { class: 'srch-sec' }, h('div', { class: 'srch-h' }, title, more ? h('button', { type: 'button', class: 'srch-more', onclick: () => { srchTab = more; onTab(); } }, t("모두 보기")) : ''), ...kids);
  const empty = (t) => h('div', { class: 'empty' }, t);
  box.replaceChildren();
  if (srchTab === 'people') box.append(...(users.length ? users.map(userRow) : [empty(isTag ? t("태그(#)는 사람 검색에 쓰지 않아요.") : t("검색 결과가 없어요."))]));
  else if (srchTab === 'posts') box.append(...(posts.length ? posts.map((p) => thCard(p)) : [empty(t("이 낱말이 들어간 엽서가 없어요."))]));
  else if (srchTab === 'tags') box.append(...(tags.length ? tags.map(tagRow) : [empty(t("이런 태그가 없어요."))]));
  else {
    if (users.length) box.append(section(t("사람"), users.length > 3 ? 'people' : '', users.slice(0, 3).map(userRow)));
    if (tags.length) box.append(section(t("태그"), tags.length > 5 ? 'tags' : '', [h('div', { class: 'srch-chips' }, tags.slice(0, 8).map(([t, n]) => thTagChip(t, String(n))))]));
    if (posts.length) box.append(section(t("엽서"), '', posts.slice(0, 30).map((p) => thCard(p))));
    if (!users.length && !tags.length && !posts.length) box.append(empty(t("검색 결과가 없어요.")));
  }
}

// =====================================================================
//  미니앱 (메시지함 → 미니앱): 날씨 · 계산기(단위·환율 변환) · 더치페이 · 월급 계산기 · 문제 풀이(아래 따로)
//  - 메시지함 맨 위 '미니앱' 줄 → 미니앱 모음(#/apps)에서 열고, < 버튼이나 오른쪽으로 밀면 모음으로 돌아가요.
//  - 날씨: Open-Meteo(무료, 키 없음) + 위치 이름은 BigDataCloud(무료, 키 없음)
//  - 환율: open.er-api.com(무료, 키 없음), 6시간마다 새로 받아요.
// =====================================================================
const MINI_APPS = [
  { id: 'weather', name: t("날씨"), emoji: '🌤️', bg: 'linear-gradient(160deg,#dff1ff,#b9e0ff)' },
  { id: 'calc', name: t("계산기"), emoji: '🧮', bg: 'linear-gradient(160deg,#fff2d9,#ffd99a)' },
  { id: 'dutch', name: t("더치페이"), emoji: '💸', bg: 'linear-gradient(160deg,#e3f8e8,#b8ecc6)' },
  { id: 'salary', name: t("월급 계산기"), emoji: '💰', bg: 'linear-gradient(160deg,#fff7d6,#ffe58a)' },
  { id: 'solve', name: t("문제 풀이"), emoji: '✏️', bg: 'linear-gradient(160deg,#e3f8e8,#a9e8bb)' },
];
// 메시지함 맨 위(나에게 메모 위): 미니앱 모음으로 들어가는 줄 (대화방 줄과 같은 크기)
const APPS_SVG = '<svg viewBox="0 0 24 24" fill="#fff"><rect x="3.5" y="3.5" width="7.2" height="7.2" rx="2.2"/><rect x="13.3" y="3.5" width="7.2" height="7.2" rx="2.2"/><rect x="3.5" y="13.3" width="7.2" height="7.2" rx="2.2"/><rect x="13.3" y="13.3" width="7.2" height="7.2" rx="3.6"/></svg>';
function appsRow() {
  const row = h('a', { class: 'row conv-row apps-conv' + (isSplit() && /^#\/(apps$|app\/)/.test(location.hash) ? ' current' : ''), href: '#/apps' },
    h('div', { class: 'apps-av', style: 'width:56px;height:56px', html: APPS_SVG }),
    h('div', { class: 'main' }, h('div', { class: 'l1' }, t("미니앱")), h('div', { class: 'l2' }, MINI_APPS.map((a) => a.name).join(' · '))));
  row.addEventListener('click', (e) => { if (!e.defaultPrevented && !isSplit()) zoomFrom = { r: row.getBoundingClientRect(), at: Date.now(), href: '#/apps' }; });
  return row;
}
// 미니앱 모음 화면: 아이콘이 쫙 펼쳐짐
function viewApps() {
  setTabs(null);
  const scr = h('div', { class: 'screen apps-screen' }, header({ back: '#/', title: t("미니앱") }),
    h('div', { class: 'scroll apps-body' }, miniAppGrid(),
      h('div', { class: 'mini-foot' }, t("쓰고 싶은 미니앱이 있으면 알려 주세요!"))));
  mount(scr);
  enableSwipeBack(scr, () => go('#/', { replace: true, back: true }), '#/');
}
function miniAppGrid() {
  return h('div', { class: 'mini-sec' },
    h('div', { class: 'mini-grid' }, MINI_APPS.map((a) => h('a', { class: 'mini-tile', href: `#/app/${a.id}` },
      h('div', { class: 'mini-ic', style: `background:${a.bg}` }, a.emoji),
      h('div', { class: 'mini-name' }, a.name)))));
}
function viewMiniApp(id) {
  setTabs(null);
  const app = MINI_APPS.find((a) => a.id === id);
  const body = h('div', { class: 'scroll mini-body' });
  const right = h('div', { class: 'hdr-btns' });
  const scr = h('div', { class: `screen mini-screen mini-${id}` }, header({ back: '#/apps', title: app.name, right }), body);
  mount(scr);
  enableSwipeBack(scr, () => go('#/apps', { replace: true, back: true }), '#/apps');
  const stop = id === 'weather' ? miniWeather(body, right) : id === 'calc' ? miniCalc(body) : id === 'salary' ? miniSalary(body) : miniDutch(body);
  return stop;
}
const fmtNum = (n, max = 10) => (Number.isFinite(n) ? Number(n.toPrecision(12)).toLocaleString(LOCALE, { maximumFractionDigits: max }) : '—');
const fmtWon = (n) => tt("{0}원", Math.round(n).toLocaleString(LOCALE));
function copyText(text) {
  const done = () => toast(t("복사했어요"));
  if (navigator.clipboard?.writeText) navigator.clipboard.writeText(text).then(done, () => toast(t("복사하지 못했어요")));
  else { const ta = h('textarea', { style: 'position:fixed;opacity:0' }); ta.value = text; document.body.append(ta); ta.select(); try { document.execCommand('copy'); done(); } catch { toast(t("복사하지 못했어요")); } ta.remove(); }
}
async function fetchJSON(url, ms = 8000) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(url, { signal: ac.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
  finally { clearTimeout(t); }
}

// ── 날씨 ────────────────────────────────────────────────────────────
const WMO = (c, day = 1) => {
  if (c === 0) return [day ? '☀️' : '🌙', t("맑음")];
  if (c === 1) return [day ? '🌤️' : '🌙', t("대체로 맑음")];
  if (c === 2) return ['⛅', t("구름 조금")];
  if (c === 3) return ['☁️', t("흐림")];
  if (c === 45 || c === 48) return ['🌫️', t("안개")];
  if (c >= 51 && c <= 57) return ['🌦️', t("이슬비")];
  if (c >= 61 && c <= 67) return ['🌧️', t("비")];
  if (c >= 71 && c <= 77) return ['🌨️', t("눈")];
  if (c >= 80 && c <= 82) return ['🌦️', t("소나기")];
  if (c === 85 || c === 86) return ['🌨️', t("눈 소나기")];
  if (c >= 95) return ['⛈️', t("뇌우")];
  return ['🌡️', '—'];
};
const WX_KEY = 'mini.weather';
// ── 날씨 공용 (미니앱 · 스토리 날씨 스티커 · 디엠 날씨 공유 · 약속 잡기) ──
const wxPos = () => new Promise((ok) => {
  if (!geo) return ok(null);
  try { geo.getCurrentPosition((p) => ok(p.coords), () => ok(null), { timeout: 8000, maximumAge: 600000, auto: true }); } catch { ok(null); }
});
function wxCached() { try { const d = JSON.parse(lsGet(WX_KEY) || 'null'); return d?.w?.daily ? d : null; } catch { return null; } }
let wxInflight = null;
function wxFetch(force = false) {
  const c = wxCached();
  if (!force && c && Date.now() - c.at < 30 * 60e3 && (c.w.daily.time || []).length >= 16) return Promise.resolve(c);
  if (wxInflight) return wxInflight;
  wxInflight = (async () => {
    const pos = await wxPos();
    const fallback = !pos;
    const lat = pos ? +pos.latitude.toFixed(3) : 37.5665, lon = pos ? +pos.longitude.toFixed(3) : 126.978;
    const w = await fetchJSON(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}`
      + '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,is_day,wind_speed_10m'
      + '&hourly=temperature_2m,weather_code,precipitation_probability'
      + '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max'
      + '&timezone=auto&forecast_days=16');
    let place = fallback ? t("서울") : t("내 위치");
    if (!fallback) {
      try {
        const lang = { ko: 'ko', en: 'en', zh: 'zh', zht: 'zh', hi: 'hi', ja: 'ja' }[LANG] || 'en';
        const g = await fetchJSON(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=${lang}`, 5000);
        place = [g.city || g.principalSubdivision, g.locality].filter((x, i, a) => x && a.indexOf(x) === i).join(' ') || place;
      } catch { /* 이름 없이 */ }
    }
    const d = { w, place, fallback, at: Date.now() };
    lsSet(WX_KEY, JSON.stringify(d));
    return d;
  })().finally(() => { wxInflight = null; });
  return wxInflight;
}
// 'YYYY-MM-DD' 하루 날씨 (가지고 있는 예보 안에서만, 최대 16일)
function wxDay(ds, d = wxCached()) {
  const dl = d?.w?.daily; if (!dl) return null;
  const i = dl.time.indexOf(ds); if (i < 0) return null;
  return { d: ds, c: dl.weather_code[i], hi: Math.round(dl.temperature_2m_max[i]), lo: Math.round(dl.temperature_2m_min[i]), p: Math.round(dl.precipitation_probability_max[i] ?? 0), place: String(d.place || '').slice(0, 40) };
}
const wxDateLabel = (ds, opts = { month: 'long', day: 'numeric', weekday: 'short' }) => { const [y, m, dd] = ds.split('-').map(Number); return new Date(y, m - 1, dd).toLocaleDateString(LOCALE, opts); };
// 날씨 카드 (디엠 말풍선 · 공유 미리보기)
function weatherCard(w) {
  const [em, txt] = WMO(w.c);
  const tone = w.c >= 51 ? 'rain' : (w.c === 3 || w.c === 45 || w.c === 48) ? 'cloud' : 'sun';
  return h('div', { class: `wxc ${tone}` },
    h('div', { class: 'wxc-top' }, h('span', { class: 'wxc-date' }, wxDateLabel(w.d)), h('span', { class: 'wxc-place' }, w.place ? `📍 ${w.place}` : '')),
    h('div', { class: 'wxc-mid' }, h('div', { class: 'wxc-em' }, em),
      h('div', {}, h('div', { class: 'wxc-t' }, `${w.hi}° / ${w.lo}°`), h('div', { class: 'wxc-txt' }, txt))),
    h('div', { class: 'wxc-p' }, tt("비 올 확률 {0}%", w.p)));
}
// ── 미니앱 카드 (더치페이 · 계산기 · 단위 · 환율 · 월급): 디엠 말풍선과 공유 미리보기에서 같이 써요 ──
//  메시지에는 card { k: 종류, d: 내용(JSON 글자) } 로 담겨요. 새 미니앱이 생겨도 Firebase 규칙은 그대로 쓸 수 있어요.
//  내용 { t: 메모, l: 작은 제목, v: 큰 값, r: [[이름, 값], …] } 의 값은 보는 사람 언어로 풀어요:
//   '글자' → 그대로 / 숫자 → 1,234 / ['문구 {0}', 값…] → 번역 / { m: ['KR', 1000] } → 돈 / { mon: '2026-12' } → 12월
const CARD_KINDS = {
  dutch: ['💸', "더치페이"], calc: ['🧮', "계산기"], unit: ['📏', "단위 변환"], fx: ['💵', "환율"], sal: ['💰', "월급 계산기"],
};
function cardVal(x) {
  if (x === null || x === undefined) return '';
  if (typeof x === 'number') return fmtNum(x);
  if (Array.isArray(x)) return tt(String(x[0]), ...x.slice(1, 6).map(cardVal));
  if (typeof x === 'object') {
    if (Array.isArray(x.m)) { const v = Number(x.m[1]) || 0; return x.m[0] === 'KR' || !SAL_INTL[x.m[0]] ? fmtWon(v) : fmtCur(x.m[0], v, x.m[2]); }
    if (x.mon) { const [y, m] = String(x.mon).split('-').map(Number); return new Date(y, m - 1, 1).toLocaleDateString(LOCALE, { month: 'long' }); }
    return '';
  }
  return String(x);
}
function cardData(c) { try { const d = JSON.parse(c.d); return d && typeof d === 'object' ? d : {}; } catch { return {}; } }
function miniCardEl(c) {
  const [em, name] = CARD_KINDS[c.k] || ['🧩', "미니앱"], d = cardData(c);
  const v = cardVal(d.v);
  return h('div', { class: `wxc mcard k-${CARD_KINDS[c.k] ? c.k : 'etc'}` },
    h('div', { class: 'wxc-top' }, h('span', {}, `${em} ${t(name)}`), h('span', { class: 'wxc-place' }, cardVal(d.t))),
    d.l ? h('div', { class: 'mc-l' }, cardVal(d.l)) : null,
    v ? h('div', { class: 'mc-v' + (v.length > 14 ? ' long' : '') }, v) : null,
    Array.isArray(d.r) && d.r.length ? h('div', { class: 'mc-rows' }, d.r.slice(0, 10).map((row) => (Array.isArray(row) && row.length === 2
      ? h('div', {}, h('span', {}, cardVal(row[0])), h('b', {}, cardVal(row[1]))) : null))) : null);
}
// 메시지함·알림 미리보기 (저장되는 글자라 한국어 원문). 월급은 금액을 넣지 않아요 — 잠금 화면 알림에 보일 수 있어서
function cardPreview(c) {
  const d = cardData(c);
  if (c.k === 'dutch' && d.v?.m?.[0] === 'JP') return tk("💸 더치페이{0}: 1인당 {1}엔", d.t ? ` · ${d.t}` : '', Number(d.v.m[1] || 0).toLocaleString('en-US'));
  const dm = d.v?.m; // 한국 밖의 더치페이: 통화 기호를 붙여서
  if (c.k === 'dutch' && dm && dm[0] !== 'KR' && SAL_INTL[dm[0]]) return tk("💸 더치페이{0}, 1인당 {1}", d.t ? ` · ${d.t}` : '', SAL_INTL[dm[0]].sym + Number(dm[1] || 0).toLocaleString('en-US', { minimumFractionDigits: Number(dm[1]) % 1 ? 2 : 0, maximumFractionDigits: 2 }));
  if (c.k === 'dutch') return tk("💸 더치페이{0}: 1인당 {1}원", d.t ? ` · ${d.t}` : '', Number(d.v?.m?.[1] || 0).toLocaleString('en-US'));
  if (c.k === 'calc') return tk("🧮 계산 결과: {0}", typeof d.v === 'number' ? Number(d.v.toPrecision(12)).toLocaleString('en-US', { maximumFractionDigits: 10 }) : '');
  if (c.k === 'unit') return "📏 단위 변환 결과";
  if (c.k === 'fx') return tk("💱 환율: {0}", String(d.v || ''));
  if (c.k === 'sal') return "💰 월급 계산 결과";
  return "🧩 미니앱 카드";
}
// 카드를 글로 (Firebase 규칙을 아직 안 올렸을 때 대신 보내요)
function cardText(c) {
  const [em, name] = CARD_KINDS[c.k], d = cardData(c);
  return [`${em} ${t(name)}${d.t ? ` · ${cardVal(d.t)}` : ''}`, [cardVal(d.l), cardVal(d.v)].filter(Boolean).join(' '), ...(d.r || []).map(([l, v]) => `${cardVal(l)} ${cardVal(v)}`)].filter(Boolean).join('\n');
}
const mkCard = (k, d) => ({ k, d: JSON.stringify(d) });
// '채팅방에 보내기' 버튼. make(): 지금 결과로 카드를 만들어요 (보낼 게 없으면 null) / chips(다시 그리기): 고를 게 있을 때
function cardSendBtn(make, chips) {
  return h('button', { class: 'btn primary block mc-send', type: 'button', onclick: () => {
    if (!make()) { toast(t("먼저 계산할 값을 넣어 주세요")); return; }
    const prev = h('div', { class: 'wxs-prev' });
    const paint = () => prev.replaceChildren(miniCardEl(make()));
    const top = chips ? [chips(paint), prev] : [prev];
    paint();
    openChatShare({ title: t("채팅방에 보내기"), sub: t("보낼 채팅을 눌러 주세요"), top,
      pick: () => { const c = make(); return { data: { card: c }, preview: cardPreview(c), text: cardText(c) }; } });
  } }, t("채팅방에 보내기"));
}
// 미니앱 → 채팅방에 카드 보내기 (모든 미니앱 공용): 채팅을 고르면 그 방으로 들어가면서 보내요
//  pick()이 돌려주는 것: { data: 메시지에 담을 카드, preview: 메시지함 미리보기(한국어 원문), text: 카드를 못 보낼 때 대신 보낼 글 }
let pendingChatShare = null;
function openChatShare({ title, sub, top, pick }) {
  const back = h('div', { class: 'sheet-back fixed' });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  const list = h('div', { class: 'wxs-list' });
  const rows = convs.filter((c) => !isDeletedForMe(c) && !isRequestForMe(c)).sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt)).slice(0, 30);
  if (!rows.length) list.append(h('div', { class: 'qa-sheet-s' }, t("아직 대화가 없어요")));
  for (const c of rows) {
    const row = h('button', { class: 'sheet-item wxs-row', type: 'button', onclick: () => {
      close();
      pendingChatShare = { cid: c.id, ...pick() };
      go(`#/c/${c.id}`);
    } });
    list.append(row);
    convDisplay(c).then(({ title: name, users }) => row.replaceChildren(convAvatar(c, users.slice(0, 2), 36), h('span', {}, name))).catch(() => {});
  }
  back.append(h('div', { class: 'sheet qa-sheet wxs-sheet' },
    h('div', { class: 'qa-sheet-t' }, title), h('div', { class: 'qa-sheet-s' }, sub),
    ...top, h('div', { class: 'label' }, t("보낼 채팅")), list));
  document.body.append(back);
}
// 날씨 공유: 날짜 고르고 → 보낼 채팅 고르기
async function openWeatherShare() {
  let d = wxCached();
  if (!d) { try { d = await wxFetch(); } catch { toast(t("날씨를 불러오지 못했어요")); return; } }
  const dl = d.w.daily;
  let sel = dl.time[0];
  const chips = h('div', { class: 'mini-chips wxs-days no-swipe-back' });
  const prev = h('div', { class: 'wxs-prev' });
  const paint = () => {
    chips.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.d === sel));
    prev.replaceChildren(weatherCard(wxDay(sel, d)));
  };
  dl.time.forEach((ds, i) => chips.append(h('button', { type: 'button', 'data-d': ds, onclick: () => { sel = ds; paint(); } },
    `${WMO(dl.weather_code[i])[0]} ${i === 0 ? t("오늘") : i === 1 ? t("내일") : wxDateLabel(ds, { month: 'numeric', day: 'numeric', weekday: 'short' })}`)));
  openChatShare({
    title: t("날씨 공유하기"), sub: t("날짜를 고르고 보낼 채팅을 눌러 주세요 (최대 16일 뒤까지)"), top: [chips, prev],
    pick: () => { const w = wxDay(sel, d); return { data: { weather: w }, preview: tk("{0} 날씨: {1}", WMO(w.c)[0], w.place || '') }; },
  });
  paint();
  requestAnimationFrame(() => centerChip(chips));
}
function miniWeather(body, right) {
  let alive = true, busy = false;
  const refresh = h('button', { class: 'icon-btn mini-refresh', 'aria-label': t("새로고침"), onclick: () => load(true) }, '↻');
  const share = h('button', { class: 'icon-btn wx-share', 'aria-label': t("날씨 공유하기"), onclick: () => openWeatherShare(),
    html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>' });
  right.append(share, refresh);
  const draw = (d) => {
    if (!alive) return;
    const cur = d.w.current, dl = d.w.daily, hr = d.w.hourly;
    const [em, txt] = WMO(cur.weather_code, cur.is_day);
    const night = !cur.is_day, rainy = cur.weather_code >= 51, cloudy = cur.weather_code === 3 || cur.weather_code === 45 || cur.weather_code === 48;
    const tone = night ? 'night' : rainy ? 'rain' : cloudy ? 'cloud' : 'sun';
    // 지금 시각부터 24시간
    const now = Date.now();
    let i0 = hr.time.findIndex((t) => new Date(t).getTime() > now - 3600e3); if (i0 < 0) i0 = 0;
    const hours = hr.time.slice(i0, i0 + 24).map((tv, k) => {
      const i = i0 + k, d8 = new Date(tv), hh = d8.getHours();
      const isDay = hh >= 6 && hh < 19;
      return h('div', { class: 'wx-h' },
        h('div', { class: 'wx-h-t' }, k === 0 ? t("지금") : tt("{0} {1}시", hh < 12 ? t("오전") : t("오후"), hh % 12 || 12)),
        h('div', { class: 'wx-h-e' }, WMO(hr.weather_code[i], isDay)[0]),
        h('div', { class: 'wx-h-v' }, `${Math.round(hr.temperature_2m[i])}°`),
        h('div', { class: 'wx-h-p' + (hr.precipitation_probability[i] >= 30 ? ' on' : '') }, `${hr.precipitation_probability[i] ?? 0}%`));
    });
    const N = Math.min(7, dl.time.length);
    const lo = Math.min(...dl.temperature_2m_min.slice(0, N)), hi = Math.max(...dl.temperature_2m_max.slice(0, N)), span = Math.max(1, hi - lo);
    const days = dl.time.slice(0, N).map((tv, i) => {
      const d8 = new Date(tv + 'T00:00');
      const name = i === 0 ? t("오늘") : i === 1 ? t("내일") : d8.toLocaleDateString(LOCALE, { weekday: 'short' });
      const a = dl.temperature_2m_min[i], b = dl.temperature_2m_max[i];
      return h('div', { class: 'wx-d' },
        h('div', { class: 'wx-d-n' }, name),
        h('div', { class: 'wx-d-e' }, WMO(dl.weather_code[i])[0]),
        h('div', { class: 'wx-d-p' + (dl.precipitation_probability_max[i] >= 30 ? ' on' : '') }, `${dl.precipitation_probability_max[i] ?? 0}%`),
        h('div', { class: 'wx-d-lo' }, `${Math.round(a)}°`),
        h('div', { class: 'wx-bar' }, h('i', { style: `left:${((a - lo) / span) * 100}%;right:${((hi - b) / span) * 100}%` })),
        h('div', { class: 'wx-d-hi' }, `${Math.round(b)}°`));
    });
    body.replaceChildren(
      h('div', { class: `wx-hero ${tone}` },
        h('div', { class: 'wx-place' }, d.place + (d.fallback ? '' : ' 📍')),
        h('div', { class: 'wx-emoji' }, em),
        h('div', { class: 'wx-temp' }, `${Math.round(cur.temperature_2m)}°`),
        h('div', { class: 'wx-txt' }, txt),
        h('div', { class: 'wx-hl' }, tt("최고 {0}° · 최저 {1}°", Math.round(dl.temperature_2m_max[0]), Math.round(dl.temperature_2m_min[0]))),
        h('div', { class: 'wx-meta' },
          h('span', {}, tt("체감 {0}°", Math.round(cur.apparent_temperature))),
          h('span', {}, tt("습도 {0}%", Math.round(cur.relative_humidity_2m))),
          h('span', {}, tt("바람 {0}m/s", (cur.wind_speed_10m / 3.6).toFixed(1))))),
      d.fallback ? h('div', { class: 'wx-note' }, t("위치를 알 수 없어 서울 날씨를 보여줘요. 위치 권한을 켜면 내 위치 날씨가 보여요.")) : '',
      h('div', { class: 'mini-card' }, h('div', { class: 'mini-card-t' }, t("시간별 날씨")), h('div', { class: 'wx-hours no-swipe-back' }, hours)),
      h('div', { class: 'mini-card' }, h('div', { class: 'mini-card-t' }, t("7일 날씨")), days),
      h('button', { class: 'btn primary wx-share-big', type: 'button', onclick: () => openWeatherShare() }, t("💬 원하는 날짜 날씨를 채팅으로 보내기")),
      h('div', { class: 'mini-foot' }, tt("{0} 기준 · 날씨 정보 Open-Meteo", new Date(d.at).toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' }))));
  };
  const showErr = () => {
    if (!alive || body.querySelector('.wx-hero')) return;
    body.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, t("날씨를 불러오지 못했어요")), t("인터넷 연결을 확인하고 다시 시도해 주세요."), h('br'), h('br'),
      h('button', { class: 'btn primary', onclick: () => load(true) }, t("다시 시도"))));
  };
  async function load(force) {
    if (busy) return; busy = true; refresh.classList.add('spin');
    try {
      const d = await wxFetch(true);
      draw(d);
      if (force) toast(t("날씨를 새로 불러왔어요"), 1400);
    } catch { if (force && body.querySelector('.wx-hero')) toast(t("날씨를 불러오지 못했어요")); showErr(); }
    finally { busy = false; refresh.classList.remove('spin'); }
  }
  // 최근 것(10분 안)이 있으면 바로 보여주고, 뒤에서 새로 받아요
  let cached = null; try { cached = JSON.parse(lsGet(WX_KEY) || 'null'); } catch { /* 없음 */ }
  if (cached?.w) draw(cached);
  else body.append(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' }), t("날씨를 불러오는 중...")));
  if (!cached || Date.now() - cached.at > 600000 || !cached.w || (cached.w.daily?.time || []).length < 16) load(false);
  return () => { alive = false; };
}

// ── 계산기 · 단위 변환 · 환율 ─────────────────────────────────────
let miniCalcTab = 'calc';
function miniCalc(body) {
  const panes = { calc: t("계산기"), unit: t("단위 변환"), fx: t("환율") };
  const seg = h('div', { class: 'mini-seg' });
  const pane = h('div', { class: 'mini-pane' });
  let cleanup = null;
  const show = (k) => {
    miniCalcTab = k; cleanup?.(); cleanup = null;
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === k));
    pane.replaceChildren();
    cleanup = k === 'calc' ? calcPad(pane) : k === 'unit' ? unitConv(pane) : fxConv(pane);
  };
  for (const k in panes) seg.append(h('button', { type: 'button', 'data-k': k, onclick: () => show(k) }, panes[k]));
  body.append(seg, pane);
  show(miniCalcTab);
  return () => cleanup?.();
}
function calcPad(pane) {
  // 식은 [숫자, 기호, 숫자, ...] 로 들고 있다가 '=' 때 ×÷ 먼저 계산
  let tk = [], done = false, lastExpr = '';
  const exprEl = h('div', { class: 'calc-expr' }), outEl = h('div', { class: 'calc-out' }, '0');
  const isOp = (t) => ['+', '−', '×', '÷'].includes(t);
  const evalTk = (arr) => {
    const a = [...arr]; if (isOp(a[a.length - 1])) a.pop(); if (!a.length) return 0;
    const nums = [parseFloat(a[0])], ops = [];
    for (let i = 1; i < a.length; i += 2) {
      const op = a[i], n = parseFloat(a[i + 1]);
      if (op === '×') nums.push(nums.pop() * n); else if (op === '÷') nums.push(nums.pop() / n); else { ops.push(op); nums.push(n); }
    }
    return ops.reduce((v, op, i) => (op === '+' ? v + nums[i + 1] : v - nums[i + 1]), nums[0]);
  };
  const showNum = (t) => { if (isOp(t)) return ` ${t} `; const [i, f] = t.split('.'); const neg = i.startsWith('-'); const n = Number(neg ? i.slice(1) : i || '0').toLocaleString(LOCALE); return (neg ? '-' : '') + n + (f !== undefined ? '.' + f : ''); };
  const exprOf = (arr) => { const a = [...arr]; if (isOp(a[a.length - 1])) a.pop(); return a.map(showNum).join('').trim(); };
  const paint = () => {
    exprEl.textContent = tk.map(showNum).join('') || '';
    const v = evalTk(tk);
    outEl.textContent = Number.isFinite(v) ? fmtNum(v) : t("정의되지 않음");
    outEl.classList.toggle('final', done);
  };
  const last = () => tk[tk.length - 1];
  const press = (k) => {
    if (navigator.vibrate) try { navigator.vibrate(5); } catch { /* 무시 */ }
    if (k === 'C') { tk = []; done = false; return paint(); }
    if (k === '=') { const v = evalTk(tk); if (!tk.length) return; if (!done) lastExpr = exprOf(tk); tk = Number.isFinite(v) ? [String(Number(v.toPrecision(12)))] : []; done = true; paint(); if (!Number.isFinite(v)) outEl.textContent = t("정의되지 않음"); return; }
    if (/^[0-9]$/.test(k) || k === '.') {
      if (done) { tk = []; done = false; }
      if (!tk.length || isOp(last())) tk.push(k === '.' ? '0.' : k);
      else {
        const cur = last();
        if (k === '.' && cur.includes('.')) return;
        if (cur.replace(/[-.]/g, '').length >= 15) return;
        tk[tk.length - 1] = cur === '0' && k !== '.' ? k : cur === '-0' && k !== '.' ? '-' + k : cur + k;
      }
      return paint();
    }
    done = false;
    if (isOp(k)) { if (!tk.length) return; if (isOp(last())) tk[tk.length - 1] = k; else tk.push(k); return paint(); }
    if (k === '⌫') { if (!tk.length) return; const cur = last(); if (isOp(cur) || cur.length <= 1 || cur === '-0') tk.pop(); else tk[tk.length - 1] = cur.slice(0, -1); if (last() === '-') tk.pop(); return paint(); }
    if ((k === '±' || k === '%') && tk.length && !isOp(last())) {
      const cur = last();
      tk[tk.length - 1] = k === '±' ? (cur.startsWith('-') ? cur.slice(1) : '-' + cur) : String(Number((parseFloat(cur) / 100).toPrecision(12)));
      return paint();
    }
  };
  const KEYS = [['C', 'fn'], ['±', 'fn'], ['%', 'fn'], ['÷', 'op'], ['7'], ['8'], ['9'], ['×', 'op'], ['4'], ['5'], ['6'], ['−', 'op'], ['1'], ['2'], ['3'], ['+', 'op'], ['0'], ['.'], ['⌫', 'fn'], ['=', 'eq']];
  const pad = h('div', { class: 'calc-pad' }, KEYS.map(([k, c]) => h('button', { type: 'button', class: 'calc-k' + (c ? ' ' + c : ''), onclick: () => press(k) }, k)));
  const card = () => {
    const v = evalTk(tk); if (!tk.length || !Number.isFinite(v)) return null;
    const ex = done ? lastExpr : exprOf(tk);
    return mkCard('calc', { l: ex && ex !== fmtNum(v) ? `${ex.length > 140 ? '…' + ex.slice(-140) : ex} =` : '', v: Number(v.toPrecision(12)) });
  };
  pane.append(h('div', { class: 'calc-disp' }, exprEl, outEl), pad, cardSendBtn(card));
  // 키보드로도 (컴퓨터)
  const onKey = (e) => {
    if (e.target.closest?.('input, textarea')) return;
    const map = { '*': '×', '/': '÷', '-': '−', '+': '+', Enter: '=', '=': '=', Backspace: '⌫', Escape: 'C', '%': '%', '.': '.' };
    const k = /^[0-9]$/.test(e.key) ? e.key : map[e.key];
    if (k) { e.preventDefault(); press(k); }
  };
  document.addEventListener('keydown', onKey);
  paint();
  return () => document.removeEventListener('keydown', onKey);
}
const UNITS = {
  길이: [['mm', .001], ['cm', .01], ['m', 1], ['km', 1000], ['in', .0254], ['ft', .3048], ['yd', .9144], ['mi', 1609.344]],
  무게: [['g', 1], ['kg', 1000], ['t', 1e6], [t("근"), 600], [t("돈"), 3.75], ['oz', 28.349523125], ['lb', 453.59237]],
  넓이: [['㎡', 1], [t("평"), 400 / 121], ['㎢', 1e6], ['ha', 1e4], ['ft²', .09290304], [t("에이커"), 4046.8564224]],
  부피: [['mL', 1], ['L', 1000], [t("컵(200mL)"), 200], ['fl oz', 29.5735295625], ['gal', 3785.411784]],
  온도: [['°C'], ['°F'], ['K']],
  속도: [['km/h', 1 / 3.6], ['m/s', 1], ['mph', .44704], [t("노트"), 1852 / 3600]],
};
const UNIT_KO = ['근', '돈', '평', '에이커', '컵(200mL)', '노트'];
const unitSpec = (u) => { const k = UNIT_KO.find((x) => t(x) === u); return k ? [k] : u; }; // 받는 사람 언어로 보이게
let unitCat = '길이', unitFrom = {};
function unitConv(pane) {
  const cats = h('div', { class: 'mini-chips no-swipe-back' });
  const inp = h('input', { class: 'field mini-amt', inputmode: 'decimal', placeholder: t("숫자 입력"), value: '1' });
  const sel = h('select', { class: 'field mini-sel' });
  const list = h('div', { class: 'mini-card cv-list' });
  const toC = (v, u) => (u === '°C' ? v : u === '°F' ? (v - 32) * 5 / 9 : v - 273.15);
  const fromC = (c, u) => (u === '°C' ? c : u === '°F' ? c * 9 / 5 + 32 : c + 273.15);
  const conv1 = (v, from, u) => (unitCat === '온도' ? Number(fromC(toC(v, from), u).toFixed(2)) : Number((v * UNITS[unitCat].find(([x]) => x === from)[1] / UNITS[unitCat].find(([x]) => x === u)[1]).toFixed(6)));
  const card = () => {
    const v = parseFloat(inp.value.replace(/,/g, '')), from = sel.value; if (!Number.isFinite(v)) return null;
    return mkCard('unit', { t: [unitCat], v: ["{0} {1}", v, unitSpec(from)], r: UNITS[unitCat].filter(([u]) => u !== from).map(([u]) => [unitSpec(u), conv1(v, from, u)]) });
  };
  const calc = () => {
    const units = UNITS[unitCat], from = sel.value, v = parseFloat(inp.value.replace(/,/g, ''));
    unitFrom[unitCat] = from;
    list.replaceChildren(...units.filter(([u]) => u !== from).map(([u, f]) => {
      let out;
      if (!Number.isFinite(v)) out = '—';
      else if (unitCat === '온도') out = fmtNum(fromC(toC(v, from), u), 2);
      else out = fmtNum(v * units.find(([x]) => x === from)[1] / f, 6);
      return h('div', { class: 'cv-row' }, h('span', { class: 'cv-v' }, out), h('span', { class: 'cv-u' }, u));
    }));
  };
  const setCat = (c) => {
    unitCat = c;
    cats.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.c === c));
    sel.replaceChildren(...UNITS[c].map(([u]) => h('option', { value: u }, u)));
    sel.value = unitFrom[c] || (c === '길이' ? 'm' : c === '무게' ? 'kg' : c === '넓이' ? t("평") : c === '부피' ? 'L' : c === '온도' ? '°C' : 'km/h');
    calc();
  };
  for (const c in UNITS) cats.append(h('button', { type: 'button', 'data-c': c, onclick: () => setCat(c) }, t(c))); // 종류 이름은 내부 값(한국어), 화면만 번역
  inp.addEventListener('input', calc); sel.addEventListener('change', calc);
  pane.append(cats, h('div', { class: 'mini-inrow' }, inp, sel), h('div', { class: 'mini-eq' }, '='), list, cardSendBtn(card));
  setCat(unitCat);
}
const FX = [['KRW', '🇰🇷', t("대한민국 원")], ['USD', '🇺🇸', t("미국 달러")], ['JPY', '🇯🇵', t("일본 엔")], ['EUR', '🇪🇺', t("유로")], ['CNY', '🇨🇳', t("중국 위안")], ['GBP', '🇬🇧', t("영국 파운드")],
  ['HKD', '🇭🇰', t("홍콩 달러")], ['TWD', '🇹🇼', t("대만 달러")], ['VND', '🇻🇳', t("베트남 동")], ['THB', '🇹🇭', t("태국 바트")], ['PHP', '🇵🇭', t("필리핀 페소")], ['SGD', '🇸🇬', t("싱가포르 달러")], ['AUD', '🇦🇺', t("호주 달러")], ['CAD', '🇨🇦', t("캐나다 달러")]];
const FX_KEY = 'mini.fx';
let fxFrom = 'USD', fxPick = [{ zh: 'CNY', zht: 'TWD', ja: 'JPY' }[LANG] || 'KRW'];
function fxConv(pane) {
  let alive = true, rates = null, at = 0;
  const inp = h('input', { class: 'field mini-amt', inputmode: 'decimal', placeholder: t("금액 입력"), value: '1' });
  const sel = h('select', { class: 'field mini-sel' }, FX.map(([c, f]) => h('option', { value: c }, `${f} ${c}`)));
  sel.value = fxFrom;
  const list = h('div', { class: 'mini-card cv-list' });
  const foot = h('div', { class: 'mini-foot' });
  const calc = () => {
    fxFrom = sel.value;
    if (!rates) return;
    const v = parseFloat(inp.value.replace(/,/g, ''));
    list.replaceChildren(...FX.filter(([c]) => c !== fxFrom && rates[c]).map(([c, f, n]) => {
      const out = Number.isFinite(v) ? v / rates[fxFrom] * rates[c] : NaN;
      return h('div', { class: 'cv-row fx' }, h('span', { class: 'cv-flag' }, f),
        h('span', { class: 'cv-n' }, n), h('span', { class: 'cv-v' }, fmtNum(out, c === 'KRW' || c === 'JPY' || c === 'VND' ? 0 : 2)), h('span', { class: 'cv-u' }, c));
    }));
    foot.textContent = tt("{0} 기준 · 참고용 환율이에요 (실제 환전 금액과 다를 수 있어요)", new Date(at).toLocaleString(LOCALE, { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
  };
  inp.addEventListener('input', calc); sel.addEventListener('change', calc);
  // 보낼 때는 필요한 통화만 골라요 (최대 6개)
  const card = () => {
    const v = parseFloat(inp.value.replace(/,/g, '')); if (!rates || !Number.isFinite(v)) return null;
    fxPick = fxPick.filter((c) => rates[c]);
    const show = FX.filter(([c]) => fxPick.includes(c) && c !== fxFrom);
    return mkCard('fx', { v: `${v.toLocaleString('en-US', { maximumFractionDigits: 6 })} ${fxFrom}`,
      r: show.map(([c, f]) => { const d = ['KRW', 'JPY', 'VND'].includes(c) ? 0 : 2; return [`${f} ${c}`, Number((v / rates[fxFrom] * rates[c]).toFixed(d))]; }) });
  };
  const chips = (paint) => {
    const el = h('div', { class: 'mini-chips wxs-days no-swipe-back' });
    if (!fxPick.some((c) => c !== fxFrom)) fxPick.push(fxFrom === 'KRW' ? 'USD' : 'KRW');
    for (const [c, f] of FX) if (c !== fxFrom && rates[c]) el.append(h('button', { type: 'button', class: fxPick.includes(c) ? 'on' : '', onclick: (e) => {
      const shown = fxPick.filter((x) => x !== fxFrom);
      if (fxPick.includes(c)) { if (shown.length < 2) return; fxPick = fxPick.filter((x) => x !== c); }
      else { if (shown.length >= 6) { toast(t("통화는 6개까지 고를 수 있어요")); return; } fxPick.push(c); }
      e.currentTarget.classList.toggle('on', fxPick.includes(c)); paint();
    } }, `${f} ${c}`));
    return el;
  };
  pane.append(h('div', { class: 'mini-inrow' }, inp, sel), h('div', { class: 'mini-eq' }, '='), list, cardSendBtn(card, chips), foot);
  let cached = null; try { cached = JSON.parse(lsGet(FX_KEY) || 'null'); } catch { /* 없음 */ }
  if (cached?.rates) { rates = cached.rates; at = cached.at; calc(); }
  else list.append(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' }), t("환율을 불러오는 중...")));
  if (!cached || Date.now() - cached.fetched > 6 * 3600e3) {
    fetchJSON('https://open.er-api.com/v6/latest/KRW').then((j) => {
      if (j.result !== 'success' || !j.rates) throw new Error('bad');
      const d = { rates: j.rates, at: (j.time_last_update_unix || Date.now() / 1000) * 1000, fetched: Date.now() };
      lsSet(FX_KEY, JSON.stringify(d));
      if (!alive) return; rates = d.rates; at = d.at; calc();
    }).catch(() => { if (alive && !rates) list.replaceChildren(h('div', { class: 'empty' }, t("환율을 불러오지 못했어요."), h('br'), t("인터넷 연결을 확인해 주세요."))); });
  }
  return () => { alive = false; };
}

// ── 더치페이 ─────────────────────────────────────────────────────────
// 나라마다 다른 점만 여기에 적어요. 금액은 소수점 오차가 없게 가장 작은 단위(센트·펀, 정수 통화는 그대로)의 정수로 바꿔 계산해요.
//  scale: 1이면 정수 통화, 100이면 소수 둘째 자리까지 / units: 끝자리 맞추기 / extra: 총액에 더하는 것 (미국·인도 팁, 대만·일본 서비스료)
const DUTCH = {
  KR: { scale: 1, units: [1, 10, 100, 1000], unit: 100 },
  US: { scale: 100, units: [0.01, 0.25, 1, 5], unit: 0.01, extra: "팁", rates: [0, 15, 18, 20, 25] },
  CN: { scale: 100, units: [0.01, 0.1, 1, 10], unit: 0.01 },
  TW: { scale: 1, units: [1, 5, 10, 100], unit: 1, extra: "서비스료", rates: [0, 10] },
  IN: { scale: 1, units: [1, 5, 10, 50], unit: 1, extra: "팁", rates: [0, 5, 10, 15] },
  JP: { scale: 1, units: [1, 10, 100, 500], unit: 100, extra: "서비스료", rates: [0, 10, 15] },
};
const DUTCH_REGION_KEY = 'mini.dutchRegion';
const dutchState = {}; // 나라별 입력값 (화면을 오가도 유지)
function miniDutch(body) {
  let R = lsGet(DUTCH_REGION_KEY); // 처음엔 사용 언어에 맞는 나라
  if (!DUTCH[R]) R = { ko: 'KR', en: 'US', zh: 'CN', zht: 'TW', hi: 'IN', ja: 'JP' }[LANG] || 'KR';
  const region = h('div', { class: 'mini-chips sal-region' });
  const pane = h('div', {});
  const show = (x) => {
    R = x;
    region.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.r === R));
    pane.replaceChildren(); dutchPane(pane, R);
  };
  for (const [k, f, n] of SAL_REGIONS) region.append(h('button', { type: 'button', 'data-r': k, onclick: () => { lsSet(DUTCH_REGION_KEY, k); show(k); } }, `${f} ${t(n)}`));
  body.append(region, pane);
  show(R);
  requestAnimationFrame(() => centerChip(region));
}
// 1인당 금액 나누기 (모두 가장 작은 단위의 정수). 나머지는 다른 사람들 몫을 단위로 올리고, 결제한 사람이 남은 만큼만 내요
function dutchSplit(sum, people, unit) {
  let each = Math.ceil(sum / people / unit) * unit, payer = sum - each * (people - 1);
  if (payer < 0) { each = Math.floor(sum / people / unit) * unit; payer = sum - each * (people - 1); }
  return { each, payer };
}
function dutchPane(body, R) {
  const C = DUTCH[R], S = (dutchState[R] ||= { people: 2, unit: C.unit, rate: 0, amt: '', memo: '' });
  const money = (v) => fmtCur(R, v / C.scale, C.scale === 100 ? 2 : undefined);
  const spec = (v) => ({ m: C.scale === 100 ? [R, v / C.scale, 2] : [R, v / C.scale] });
  const what = h('input', { class: 'field', placeholder: t("어디에 쓴 돈인가요? (선택)"), maxlength: '30', value: S.memo });
  const amt = h('input', { class: 'field dutch-amt', inputmode: C.scale === 100 ? 'decimal' : 'numeric', placeholder: '0', maxlength: '15', value: S.amt });
  const cnt = h('div', { class: 'dutch-cnt' });
  const units = h('div', { class: 'mini-chips' }), rates = h('div', { class: 'mini-chips' });
  const res = h('div', { class: 'dutch-res' });
  const total = () => Math.round((parseFloat(amt.value.replace(/[^0-9.]/g, '')) || 0) * C.scale);
  // 쉼표를 넣어 주되, 소수점을 치는 중('12.')에는 지우지 않게
  const tidy = () => {
    const [i, ...f] = amt.value.replace(C.scale === 100 ? /[^0-9.]/g : /[^0-9]/g, '').split('.');
    if (!i && !f.length) { amt.value = ''; return; }
    amt.value = Number(i || 0).toLocaleString(R === 'IN' ? 'en-IN' : 'en-US') + (f.length ? `.${f.join('').slice(0, 2)}` : '');
  };
  let text = '';
  const calc = () => {
    Object.assign(S, { amt: amt.value, memo: what.value });
    const people = S.people, bill = total();
    cnt.textContent = tt("{0}명", people);
    units.querySelectorAll('button').forEach((b) => b.classList.toggle('on', +b.dataset.u === S.unit));
    rates.querySelectorAll('button').forEach((b) => b.classList.toggle('on', +b.dataset.p === S.rate));
    if (!bill) { res.replaceChildren(h('div', { class: 'dutch-hint' }, t("금액을 넣으면 1인당 금액을 계산해 드려요."))); text = ''; return; }
    const add = Math.round(bill * S.rate / 100), sum = bill + add;
    const { each, payer } = dutchSplit(sum, people, Math.round(S.unit * C.scale));
    const even = payer === each, memo = what.value.trim().slice(0, 30);
    const card = () => mkCard('dutch', { t: memo, l: ["1인당"], v: spec(each), r: [
      ...(add ? [[["계산서 금액"], spec(bill)], [["{0} {1}%", [C.extra], S.rate], spec(add)]] : []),
      [["총 금액"], spec(sum)], [["인원"], ["{0}명", people]], ...(even ? [] : [[["결제한 사람 몫"], spec(payer)]])] });
    res.replaceChildren(
      h('div', { class: 'dutch-big' }, h('span', {}, t("1인당")), h('b', {}, money(each))),
      add ? h('div', { class: 'dutch-sub' }, `${money(bill)} + ${t(C.extra)} ${S.rate}% ${money(add)} = ${money(sum)}`) : '',
      h('div', { class: 'dutch-sub' }, even ? tt("{0}명이 똑같이 {1}씩 내면 돼요.", people, money(each))
        : tt("{0}명은 {1}, 결제한 사람은 {2}만 내면 딱 맞아요.", people - 1, money(each), money(payer))),
      cardSendBtn(card),
      h('div', { class: 'dutch-btns' },
        h('button', { class: 'btn', onclick: () => copyText(text) }, t("복사하기")),
        navigator.share ? h('button', { class: 'btn', onclick: () => navigator.share({ text }).catch(() => {}) }, t("공유하기")) : null));
    text = tt("💸 더치페이{0}\n총 {1} / {2}명\n1인당 {3}", memo ? ` · ${memo}` : '', money(sum) + (add ? ` (${t(C.extra)} ${S.rate}%)` : ''), people, money(each)) + (even ? '' : tt("\n(결제한 사람은 {0})", money(payer)));
  };
  amt.addEventListener('input', () => { tidy(); calc(); });
  what.addEventListener('input', calc);
  const step = (d) => { S.people = Math.min(99, Math.max(2, S.people + d)); calc(); };
  for (const u of C.units) units.append(h('button', { type: 'button', 'data-u': u, onclick: () => { S.unit = u; calc(); } }, money(Math.round(u * C.scale))));
  for (const p of C.rates || []) rates.append(h('button', { type: 'button', 'data-p': p, onclick: () => { S.rate = p; calc(); } }, p ? `${p}%` : t("없음")));
  body.append(
    h('div', { class: 'mini-card' },
      h('div', { class: 'label', style: 'margin-top:0' }, t(C.extra ? "계산서 금액" : "총 금액")),
      h('div', { class: 'dutch-amt-row' }, amt, h('span', {}, curUnit(R))),
      C.extra ? h('div', { class: 'label' }, t(C.extra)) : '', C.extra ? rates : '',
      h('div', { class: 'label' }, t("인원")),
      h('div', { class: 'dutch-step' }, h('button', { type: 'button', class: 'dutch-pm', 'aria-label': t("한 명 빼기"), onclick: () => step(-1) }, '−'), cnt,
        h('button', { type: 'button', class: 'dutch-pm', 'aria-label': t("한 명 더하기"), onclick: () => step(1) }, '+')),
      h('div', { class: 'label' }, t("끝자리 맞추기")), units,
      h('div', { class: 'label' }, t("메모")), what),
    h('div', { class: 'mini-card' }, res));
  calc();
}

// ── 월급 계산기 ─────────────────────────────────────────────────────
//  2026년 7월 기준 근로자 부담 요율. 요율이 바뀌면 SAL 만 고치면 돼요.
//  소득세는 간이세액표를 흉내 낸 근사치(본인·부양가족 공제, 근로소득공제, 근로소득세액공제, 표준세액공제)예요.
const SAL = { pension: 0.0475, pMin: 410000, pMax: 6590000, health: 0.03595, care: 0.1314, employ: 0.009 };
let salMode = 'year', salAmt = 40000000, salFree = 200000, salFam = 1;
function salaryCalc(monthGross, free, fam) {
  const base = Math.max(0, monthGross - free); // 비과세(식대 등)는 보험료·세금에서 빠져요
  const t10 = (n) => Math.floor(n / 10) * 10;
  const pension = t10(Math.min(SAL.pMax, Math.max(SAL.pMin, base)) * SAL.pension * (base > 0));
  const health = t10(base * SAL.health), care = t10(health * SAL.care), employ = t10(base * SAL.employ);
  const A = base * 12; // 연 총급여
  const ded = A <= 5e6 ? A * 0.7 : A <= 15e6 ? 3.5e6 + (A - 5e6) * 0.4 : A <= 45e6 ? 7.5e6 + (A - 15e6) * 0.15 : A <= 1e8 ? 12e6 + (A - 45e6) * 0.05 : Math.min(2e7, 14.75e6 + (A - 1e8) * 0.02);
  const taxBase = Math.max(0, A - ded - 1.5e6 * fam - pension * 12 - (health + care + employ) * 12);
  const BR = [[14e6, 0.06, 0], [5e7, 0.15, 1.26e6], [8.8e7, 0.24, 5.76e6], [1.5e8, 0.35, 15.44e6], [3e8, 0.38, 19.94e6], [5e8, 0.4, 25.94e6], [1e9, 0.42, 35.94e6], [Infinity, 0.45, 65.94e6]];
  const [, r, k] = BR.find(([lim]) => taxBase <= lim);
  const calc = Math.max(0, taxBase * r - k);
  let credit = calc <= 1.3e6 ? calc * 0.55 : 715000 + (calc - 1.3e6) * 0.3;
  const cap = A <= 3.3e7 ? 740000 : A <= 7e7 ? Math.max(660000, 740000 - (A - 3.3e7) * 0.008) : A <= 1.2e8 ? Math.max(500000, 660000 - (A - 7e7) / 2) : Math.max(200000, 500000 - (A - 1.2e8) / 2);
  credit = Math.min(credit, cap);
  const tax = t10(Math.max(0, calc - credit - 130000) / 12), local = t10(tax * 0.1);
  const total = pension + health + care + employ + tax + local;
  return { pension, health, care, employ, tax, local, total, net: monthGross - total };
}
let salKind = 'office'; // 직장인 / 알바
function miniSalary(body) {
  // 기준 나라: 사용 언어에 맞춰 기본값을 고르고(한국어→한국, English→미국, 简体→중국, 繁體→대만, हिन्दी→인도, 日本語→일본), 칩으로 바꿀 수 있어요
  const region = h('div', { class: 'mini-chips sal-region' });
  const kind = h('div', { class: 'mini-seg' });
  const pane = h('div', {});
  const show = (k) => {
    salKind = k;
    region.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.r === salRegion));
    kind.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.k === k));
    pane.replaceChildren();
    if (salRegion === 'KR') { if (k === 'alba') miniAlba(pane); else salaryOffice(pane); }
    else if (k === 'alba') miniAlbaIntl(pane, salRegion); else salaryOfficeIntl(pane, salRegion);
  };
  for (const [r, f, n] of SAL_REGIONS) region.append(h('button', { type: 'button', 'data-r': r, onclick: () => { salRegion = r; lsSet(SAL_REGION_KEY, r); show(salKind); } }, `${f} ${t(n)}`));
  for (const [k, l] of [['office', t("직장인 월급")], ['alba', t("알바 월급")]]) kind.append(h('button', { type: 'button', 'data-k': k, onclick: () => show(k) }, l));
  body.append(region, kind, pane);
  show(salKind);
  requestAnimationFrame(() => centerChip(region));
}
function salaryOffice(body) {
  const seg = h('div', { class: 'mini-seg' });
  const amt = h('input', { class: 'field mini-amt', inputmode: 'numeric' });
  const free = h('input', { class: 'field', inputmode: 'numeric' });
  const famEl = h('div', { class: 'dutch-cnt' });
  const res = h('div', {});
  const num = (el) => parseInt(el.value.replace(/[^0-9]/g, ''), 10) || 0;
  const fmtIn = (el) => { const v = num(el); el.value = v ? v.toLocaleString(LOCALE) : ''; return v; };
  const calc = () => {
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === salMode));
    famEl.textContent = tt("{0}명", salFam);
    const month = salMode === 'year' ? Math.floor(salAmt / 12) : salAmt;
    if (!month) { res.replaceChildren(h('div', { class: 'mini-card dutch-hint' }, t("금액을 넣으면 실수령액을 계산해 드려요."))); return; }
    const r = salaryCalc(month, Math.min(salFree, month), salFam);
    const row = (l, v, s) => h('div', { class: 'sal-row' + (s ? ' ' + s : '') }, h('span', {}, l), h('b', {}, `${v < 0 ? '-' : ''}${fmtWon(Math.abs(v))}`));
    res.replaceChildren(
      h('div', { class: 'sal-hero' },
        h('div', { class: 'sal-l' }, t("한 달 예상 실수령액")),
        h('div', { class: 'sal-v' }, fmtWon(r.net)),
        h('div', { class: 'sal-s' }, tt("연 {0} · 세전 월 {1}", fmtWon(r.net * 12), fmtWon(month)))),
      cardSendBtn(() => mkCard('sal', { l: ["한 달 예상 실수령액"], v: { m: ['KR', r.net] }, r: [[["세전 월급"], { m: ['KR', month] }], [["공제 합계"], { m: ['KR', r.total] }], [["1년 실수령액"], { m: ['KR', r.net * 12] }]] })),
      h('div', { class: 'mini-card' }, h('div', { class: 'mini-card-t' }, tt("공제 내역 (월 {0})", fmtWon(r.total))),
        row(t("국민연금 (4.75%)"), -r.pension), row(t("건강보험 (3.595%)"), -r.health), row(t("장기요양 (건강보험의 13.14%)"), -r.care), row(t("고용보험 (0.9%)"), -r.employ),
        row(t("소득세 (근사치)"), -r.tax), row(t("지방소득세 (소득세의 10%)"), -r.local), row(t("공제 합계"), -r.total, 'sum')),
      h('div', { class: 'mini-foot' }, t("2026년 7월 기준 요율이에요. 소득세는 간이세액표에 가깝게 계산한 근사치라 실제 급여명세서와 조금 다를 수 있어요. (자녀·회사별 수당 등은 반영하지 않아요)")));
  };
  for (const [k, l] of [['year', t("연봉")], ['month', t("월급")]]) seg.append(h('button', { type: 'button', 'data-k': k, onclick: () => {
    if (salMode === k) return;
    salAmt = k === 'month' ? Math.floor(salAmt / 12) : salAmt * 12; salMode = k;
    amt.value = salAmt.toLocaleString(LOCALE); calc();
  } }, l));
  amt.value = salAmt.toLocaleString(LOCALE); free.value = salFree.toLocaleString(LOCALE);
  amt.addEventListener('input', () => { salAmt = fmtIn(amt); calc(); });
  free.addEventListener('input', () => { salFree = fmtIn(free); calc(); });
  const step = (d) => { salFam = Math.min(11, Math.max(1, salFam + d)); calc(); };
  body.append(seg, h('div', { class: 'mini-card' },
    h('div', { class: 'label', style: 'margin-top:0' }, t("세전 금액")), h('div', { class: 'dutch-amt-row' }, amt, h('span', {}, t("원"))),
    h('div', { class: 'label' }, t("비과세액 (월, 식대 등)")), h('div', { class: 'dutch-amt-row' }, free, h('span', {}, t("원"))),
    h('div', { class: 'label' }, t("부양가족 수 (본인 포함)")),
    h('div', { class: 'dutch-step' }, h('button', { type: 'button', class: 'dutch-pm', 'aria-label': t("한 명 빼기"), onclick: () => step(-1) }, '−'), famEl,
      h('button', { type: 'button', class: 'dutch-pm', 'aria-label': t("한 명 더하기"), onclick: () => step(1) }, '+'))), res);
  calc();
}

// ── 알바 월급 (청소년 아르바이트용): 달력에 일한 날을 찍으면 계산 ─────────
//  - 시급·근무 시간(시작~끝, 쉬는 시간)을 넣고, 요일을 누르거나 달력 날짜를 눌러 일한 날을 정해요.
//  - 이미 고른 날짜를 다시 누르면 그날만 시간을 바꾸거나 뺄 수 있어요.
//  - 주휴수당: 월~일 한 주에 15시간 이상이면 (주 시간 ÷ 40) × 8시간 × 시급 (40시간 넘으면 40으로)
//  - 야간(밤 10시~아침 6시) 50% 가산은 5인 이상 사업장만. 공제는 없음 / 3.3% / 4대보험(만 18세 미만은 국민연금 제외)
//  - 고른 날짜는 이 기기에만 저장돼요.
const MIN_WAGE = { 2026: 10320, 2027: 10700 };
const minWageOf = (y) => MIN_WAGE[y] || MIN_WAGE[Math.max(...Object.keys(MIN_WAGE).map(Number).filter((k) => k <= y))] || 10320;
const ALBA_KEY = 'mini.alba';
function albaLoad() {
  let d = null; try { d = JSON.parse(lsGet(ALBA_KEY) || 'null'); } catch { /* 없음 */ }
  return Object.assign({ wage: 0, s: '18:00', e: '22:00', brk: 0, teen: true, five: false, tax: 'none', days: {} }, d || {});
}
const toMin = (t) => { const [a, b] = String(t || '0:0').split(':').map(Number); return (a || 0) * 60 + (b || 0); };
function albaDay(s, e, brk) {
  const S = toMin(s); let E = toMin(e); if (E <= S) E += 1440;
  let night = 0;
  for (const [a, b] of [[0, 360], [1320, 1800], [2760, 3240]]) night += Math.max(0, Math.min(E, b) - Math.max(S, a));
  const work = Math.max(0, E - S - (brk || 0));
  return { h: work / 60, night: Math.min(night, work) / 60 };
}
function miniAlba(body) {
  const st = albaLoad();
  const now = new Date();
  let y = now.getFullYear(), m = now.getMonth(); // 보고 있는 달
  const save = () => lsSet(ALBA_KEY, JSON.stringify(st));
  const key = () => `${y}-${String(m + 1).padStart(2, '0')}`;
  const month = () => (st.days[key()] ||= {});
  const wage = () => st.wage || minWageOf(y);
  // 입력
  const wageIn = h('input', { class: 'field mini-amt', inputmode: 'numeric' });
  const minChip = h('button', { type: 'button', class: 'alba-min' });
  const sIn = h('input', { class: 'field alba-time', type: 'time', value: st.s });
  const eIn = h('input', { class: 'field alba-time', type: 'time', value: st.e });
  const bIn = h('select', { class: 'field mini-sel alba-brk' }, [0, 30, 60, 90, 120].map((v) => h('option', { value: v }, v ? tt("쉬는 시간 {0}분", v) : t("쉬는 시간 없음"))));
  bIn.value = String(st.brk);
  const dayInfo = h('div', { class: 'alba-dayinfo' });
  const wk = h('div', { class: 'alba-wk' });
  const title = h('div', { class: 'alba-mt' });
  const grid = h('div', { class: 'alba-grid' });
  const opts = h('div', { class: 'alba-opts' });
  const res = h('div', {});
  const sync = () => {
    wageIn.value = wage().toLocaleString(LOCALE);
    minChip.textContent = tt("{0}년 최저시급 {1}원", y, minWageOf(y).toLocaleString(LOCALE));
    minChip.classList.toggle('on', !st.wage);
  };
  wageIn.addEventListener('input', () => { const v = parseInt(wageIn.value.replace(/[^0-9]/g, ''), 10) || 0; st.wage = v; wageIn.value = v ? v.toLocaleString(LOCALE) : ''; save(); draw(false); });
  wageIn.addEventListener('blur', () => { if (!st.wage) sync(); });
  minChip.addEventListener('click', () => { st.wage = 0; save(); sync(); draw(); });
  const onTime = () => { st.s = sIn.value || st.s; st.e = eIn.value || st.e; st.brk = +bIn.value; save(); draw(); };
  sIn.addEventListener('change', onTime); eIn.addEventListener('change', onTime); bIn.addEventListener('change', onTime);
  // 요일 버튼: 그 달의 그 요일을 한 번에 넣고 빼기
  const WD = [t("일"), t("월"), t("화"), t("수"), t("목"), t("금"), t("토")];
  const datesOf = (wd) => { const out = []; const n = new Date(y, m + 1, 0).getDate(); for (let d = 1; d <= n; d++) if (new Date(y, m, d).getDay() === wd) out.push(d); return out; };
  WD.forEach((l, wd) => wk.append(h('button', { type: 'button', 'data-wd': wd, class: wd === 0 ? 'sun' : wd === 6 ? 'sat' : '', onclick: () => {
    const ds = datesOf(wd), mo = month(), all = ds.every((d) => mo[d]);
    ds.forEach((d) => { if (all) delete mo[d]; else if (!mo[d]) mo[d] = 1; });
    save(); draw();
  } }, l)));
  const hoursOf = (v) => (v && typeof v === 'object' ? albaDay(v.s, v.e, v.brk) : albaDay(st.s, st.e, st.brk));
  function daySheet(d) {
    const mo = month(), v = typeof mo[d] === 'object' ? mo[d] : { s: st.s, e: st.e, brk: st.brk };
    const back = h('div', { class: 'sheet-back fixed' });
    const close = () => back.remove();
    back.addEventListener('click', (e) => { if (e.target === back) close(); });
    const s2 = h('input', { class: 'field alba-time', type: 'time', value: v.s });
    const e2 = h('input', { class: 'field alba-time', type: 'time', value: v.e });
    const b2 = h('select', { class: 'field mini-sel alba-brk' }, [0, 30, 60, 90, 120].map((x) => h('option', { value: x }, x ? tt("쉬는 시간 {0}분", x) : t("쉬는 시간 없음"))));
    b2.value = String(v.brk || 0);
    const wd = WD[new Date(y, m, d).getDay()];
    back.append(h('div', { class: 'sheet qa-sheet' },
      h('div', { class: 'qa-sheet-t' }, tt("{0}월 {1}일 ({2})", m + 1, d, wd)),
      h('div', { class: 'qa-sheet-s' }, t("이날만 근무 시간을 바꿀 수 있어요")),
      h('div', { class: 'alba-trow' }, s2, h('span', {}, '~'), e2), b2,
      h('div', { class: 'dutch-btns' },
        h('button', { class: 'btn', onclick: () => { delete mo[d]; save(); close(); draw(); } }, t("이날 빼기")),
        h('button', { class: 'btn primary', onclick: () => {
          const same = s2.value === st.s && e2.value === st.e && +b2.value === st.brk;
          mo[d] = same ? 1 : { s: s2.value || st.s, e: e2.value || st.e, brk: +b2.value };
          save(); close(); draw();
        } }, t("저장")))));
    document.body.append(back);
  }
  const optBtn = (k, label, val, cur) => h('button', { type: 'button', class: cur === val ? 'on' : '', onclick: () => { st[k] = val; save(); draw(); } }, label);
  function draw(resync = true) {
    if (resync) sync();
    const def = albaDay(st.s, st.e, st.brk);
    dayInfo.textContent = tt("하루 {0}시간{1}", +def.h.toFixed(2), def.night ? tt(" (야간 {0}시간)", +def.night.toFixed(2)) : '');
    title.replaceChildren(
      h('button', { type: 'button', class: 'alba-nav', 'aria-label': t("이전 달"), onclick: () => { if (--m < 0) { m = 11; y--; } draw(); } }, '‹'),
      h('b', {}, tt("{0}년 {1}월", y, m + 1)),
      h('button', { type: 'button', class: 'alba-nav', 'aria-label': t("다음 달"), onclick: () => { if (++m > 11) { m = 0; y++; } draw(); } }, '›'));
    const mo = month(), first = new Date(y, m, 1).getDay(), n = new Date(y, m + 1, 0).getDate();
    const isToday = (d) => y === now.getFullYear() && m === now.getMonth() && d === now.getDate();
    const cells = [...WD.map((l, i) => h('div', { class: 'alba-h' + (i === 0 ? ' sun' : i === 6 ? ' sat' : '') }, l))];
    for (let i = 0; i < first; i++) cells.push(h('div', {}));
    for (let d = 1; d <= n; d++) {
      const v = mo[d], wd = (first + d - 1) % 7;
      const hh = v ? hoursOf(v).h : 0;
      cells.push(h('button', { type: 'button', class: 'alba-d' + (v ? ' on' : '') + (typeof v === 'object' ? ' custom' : '') + (isToday(d) ? ' today' : '') + (wd === 0 ? ' sun' : wd === 6 ? ' sat' : ''),
        onclick: () => { if (mo[d]) daySheet(d); else { mo[d] = 1; save(); draw(); } } },
      h('span', { class: 'n' }, String(d)), v ? h('span', { class: 'hh' }, `${+hh.toFixed(1)}h`) : ''));
    }
    grid.replaceChildren(...cells);
    wk.querySelectorAll('button').forEach((b) => { const ds = datesOf(+b.dataset.wd); b.classList.toggle('on', ds.length > 0 && ds.every((d) => mo[d])); });
    opts.replaceChildren(
      h('div', { class: 'alba-orow' }, h('span', {}, t("나이")), h('div', { class: 'mini-chips' }, optBtn('teen', t("만 18세 미만"), true, st.teen), optBtn('teen', t("만 18세 이상"), false, st.teen))),
      h('div', { class: 'alba-orow' }, h('span', {}, t("사업장")), h('div', { class: 'mini-chips' }, optBtn('five', t("5인 미만"), false, st.five), optBtn('five', t("5인 이상"), true, st.five))),
      h('div', { class: 'alba-orow' }, h('span', {}, t("공제")), h('div', { class: 'mini-chips' }, optBtn('tax', t("없음"), 'none', st.tax), optBtn('tax', '3.3%', '3.3', st.tax), optBtn('tax', t("4대보험"), 'ins', st.tax))));
    // 계산
    const W = wage(), days = Object.keys(mo).map(Number).filter((d) => d <= n).sort((a, b) => a - b);
    if (!days.length) { res.replaceChildren(h('div', { class: 'mini-card dutch-hint' }, t("요일을 누르거나 달력에서 일한 날을 골라 주세요."))); return; }
    let hours = 0, night = 0, over7 = [];
    const weeks = new Map(); // 월요일 기준 주
    for (const d of days) {
      const r = hoursOf(mo[d]); hours += r.h; night += r.night;
      if (r.h > 7) over7.push(d);
      const dt = new Date(y, m, d), mon = new Date(y, m, d - ((dt.getDay() + 6) % 7));
      const k = mon.getTime(); weeks.set(k, (weeks.get(k) || 0) + r.h);
    }
    let holiday = 0, over35 = false;
    for (const wh of weeks.values()) { if (wh >= 15) holiday += (Math.min(wh, 40) / 40) * 8 * W; if (wh > 35) over35 = true; }
    const base = Math.round(hours * W), nightPay = st.five ? Math.round(night * W * 0.5) : 0;
    holiday = Math.round(holiday);
    const gross = base + holiday + nightPay;
    const t10 = (x) => Math.floor(x / 10) * 10;
    let ded = [];
    if (st.tax === '3.3') ded = [[t("소득세 (3%)"), t10(gross * 0.03)], [t("지방소득세 (0.3%)"), t10(gross * 0.003)]];
    if (st.tax === 'ins') {
      const health = t10(gross * SAL.health);
      ded = [st.teen ? null : [t("국민연금 (4.75%)"), t10(gross * SAL.pension)], [t("건강보험 (3.595%)"), health], [t("장기요양"), t10(health * SAL.care)], [t("고용보험 (0.9%)"), t10(gross * SAL.employ)]].filter(Boolean);
    }
    const dsum = ded.reduce((a, [, v]) => a + v, 0);
    const row = (l, v, cls) => h('div', { class: 'sal-row' + (cls ? ' ' + cls : '') }, h('span', {}, l), h('b', {}, `${v < 0 ? '-' : ''}${fmtWon(Math.abs(v))}`));
    const warns = [];
    if (W < minWageOf(y)) warns.push(tt("시급이 {0}년 최저시급({1}원)보다 낮아요. 최저임금은 나이와 상관없이 똑같이 적용돼요.", y, minWageOf(y).toLocaleString(LOCALE)));
    if (st.teen && over7.length) warns.push(tt("만 18세 미만은 하루 7시간까지만 일할 수 있어요 (본인이 합의하면 하루 1시간 더). 7시간 넘는 날: {0}", over7.map((d) => new Date(y, m, d).toLocaleDateString(LOCALE, { month: 'short', day: 'numeric' })).join(', ')));
    if (st.teen && over35) warns.push(t("만 18세 미만은 일주일에 35시간까지만 일할 수 있어요 (본인이 합의하면 주 5시간 더)."));
    if (st.teen && night > 0) warns.push(t("만 18세 미만이 밤 10시~아침 6시에 일하려면 본인 동의와 고용노동부 인가가 필요해요."));
    res.replaceChildren(
      h('div', { class: 'sal-hero' },
        h('div', { class: 'sal-l' }, tt(ded.length ? "{0} 예상 실수령액" : "{0} 예상 월급", new Date(y, m, 1).toLocaleDateString(LOCALE, { month: 'long' }))),
        h('div', { class: 'sal-v' }, fmtWon(gross - dsum)),
        h('div', { class: 'sal-s' }, tt("{0}일 · {1}시간 · 시급 {2}원", days.length, +hours.toFixed(1), W.toLocaleString(LOCALE)))),
      cardSendBtn(() => mkCard('sal', { l: [ded.length ? "{0} 예상 실수령액" : "{0} 예상 월급", { mon: key() }], v: { m: ['KR', gross - dsum] },
        r: [[["일한 날"], ["{0}일 · {1}시간", days.length, +hours.toFixed(1)]], [["시급"], { m: ['KR', W] }], ...(ded.length ? [[["세전 합계"], { m: ['KR', gross] }], [["공제 합계"], { m: ['KR', dsum] }]] : [])] })),
      warns.length ? h('div', { class: 'alba-warn' }, warns.map((w) => h('div', {}, `⚠️ ${w}`))) : '',
      h('div', { class: 'mini-card' }, h('div', { class: 'mini-card-t' }, t("계산 내역")),
        row(tt("기본급 ({0}시간 × {1}원)", +hours.toFixed(1), W.toLocaleString(LOCALE)), base),
        row(t("주휴수당 (주 15시간 이상인 주)"), holiday),
        st.five && night ? row(tt("야간 가산 ({0}시간 × 50%)", +night.toFixed(1)), nightPay) : '',
        row(t("세전 합계"), gross, 'sum2'),
        ...ded.map(([l, v]) => row(l, -v)),
        ded.length ? row(t("받는 돈"), gross - dsum, 'sum2') : ''),
      st.teen ? h('div', { class: 'mini-card alba-tips' }, h('div', { class: 'mini-card-t' }, t("청소년 알바 꼭 알아 두세요")),
        h('div', {}, t("📝 일 시작 전에 근로계약서를 꼭 써서 한 장 받아 두세요.")),
        h('div', {}, t("👪 부모님(친권자) 동의서와 가족관계증명서가 필요해요. 만 15세 미만은 취직인허증도 필요해요.")),
        h('div', {}, t("⏰ 하루 7시간, 일주일 35시간까지 일할 수 있어요.")),
        h('div', {}, t("💰 최저시급은 청소년도 똑같이 받아요. 주 15시간 이상 일하면 주휴수당도 받아요.")),
        h('div', {}, t("☎️ 임금을 못 받았거나 부당한 일을 겪으면 고용노동부 고객상담센터 1350에 상담할 수 있어요."))) : '',
      h('div', { class: 'mini-foot' }, t("주휴수당은 그 주를 빠짐없이 일했다고 보고 계산한 예상 금액이에요. 앞뒤 달에 걸친 주는 이번 달에 일한 날만으로 따져요. 휴일근로·연장근로 가산과 공휴일은 반영하지 않아요.")));
  }
  body.append(
    h('div', { class: 'mini-card' },
      h('div', { class: 'label', style: 'margin-top:0' }, t("시급")),
      h('div', { class: 'dutch-amt-row' }, wageIn, h('span', {}, t("원"))), minChip,
      h('div', { class: 'label' }, t("기본 근무 시간")),
      h('div', { class: 'alba-trow' }, sIn, h('span', {}, '~'), eIn), bIn, dayInfo),
    h('div', { class: 'mini-card' }, h('div', { class: 'mini-card-t' }, t("일한 날 고르기")),
      h('div', { class: 'qa-info-s alba-hint' }, t("요일을 누르면 그 요일이 한 번에 들어가요. 날짜를 눌러 넣고, 넣은 날짜를 다시 누르면 시간을 바꾸거나 뺄 수 있어요.")),
      wk, title, grid),
    h('div', { class: 'mini-card' }, opts),
    res);
  draw();
}

// ── 나라별 월급 계산 (사용 언어에 맞춰 기본 나라를 고르고, 위쪽 칩으로 바꿀 수 있어요) ─────────
//  한국어 → 한국 · English → 미국 · 简体中文 → 중국(상하이) · 繁體中文 → 대만 · हिन्दी → 인도(델리) · 日本語 → 일본(도쿄)
//  기준이 바뀌면 SAL_INTL 의 숫자만 고치면 돼요. (모두 2026년 기준)
const SAL_INTL = {
  // 미국: 2026 연방 세율(미혼 Single), 표준공제 $16,100, 사회보장세 6.2%(상한 $184,500), 메디케어 1.45%(+$200k 초과분 0.9%)
  US: { cur: 'USD', sym: '$', min: 7.25, std: 16100, ssCap: 184500, ctc: 2200,
    br: [[12400, 0.10], [50400, 0.12], [105700, 0.22], [201775, 0.24], [256225, 0.32], [640600, 0.35], [Infinity, 0.37]] },
  // 중국: 상하이 2026.7~ 사회보험 기준액 7,546~37,731위안, 개인 양로 8%·의료 2%·실업 0.5%, 주택공적금 7%, 시간제 최저시급 25위안
  CN: { cur: 'CNY', sym: '¥', min: 25, bMin: 7546, bMax: 37731, hfMin: 2740, kid: 2000,
    br: [[36000, 0.03, 0], [144000, 0.10, 2520], [300000, 0.20, 16920], [420000, 0.25, 31920], [660000, 0.30, 52920], [960000, 0.35, 85920], [Infinity, 0.45, 181920]] },
  // 대만: 2026 최저임금 월 29,500 / 시급 196, 노동보험 11.5%×20%, 건강보험 5.17%×30%(피부양자 최대 3명), 115년도 소득세
  TW: { cur: 'TWD', sym: 'NT$', min: 196, liMin: 29500, liMax: 45800, nhiMax: 219500, ex: 101000, std: 136000, sal: 227000,
    br: [[610000, 0.05, 0], [1380000, 0.12, 42700], [2770000, 0.20, 153100], [5190000, 0.30, 430100], [Infinity, 0.40, 949100]] },
  // 인도: FY2026-27 새 세금 제도, 표준공제 ₹75,000, 87A 리베이트(과세소득 ₹12 lakh까지 0원), 교육세 4%, EPF 12%(기본급 상한 ₹15,000)
  //       시급 기준: 델리 비숙련 최저임금 하루 ₹710 ÷ 8시간 ≈ ₹89
  IN: { cur: 'INR', sym: '₹', min: 89, std: 75000, epfCap: 15000, pt: 200, esiMax: 21000,
    br: [[400000, 0], [800000, 0.05], [1200000, 0.10], [1600000, 0.15], [2000000, 0.20], [2400000, 0.25], [Infinity, 0.30]] },
  // 일본: 2026년(令和8年). 협회건보 도쿄 9.85%·육아지원금 0.23%·후생연금 18.3%를 회사와 반씩, 고용보험 0.5%, 도쿄 최저시급 1,280엔(2026.10~)
  JP: { cur: 'JPY', sym: '¥', min: 1280, health: 0.0985 / 2, child: 0.0023 / 2, pension: 0.183 / 2, emp: 0.005,
    br: [[1950000, 0.05, 0], [3300000, 0.10, 97500], [6950000, 0.20, 427500], [9000000, 0.23, 636000], [18000000, 0.33, 1536000], [40000000, 0.40, 2796000], [Infinity, 0.45, 4796000]] },
};
const SAL_REGIONS = [['KR', '🇰🇷', '한국'], ['US', '🇺🇸', '미국'], ['CN', '🇨🇳', '중국'], ['TW', '🇹🇼', '대만'], ['IN', '🇮🇳', '인도'], ['JP', '🇯🇵', '일본']];
const SAL_REGION_KEY = 'mini.salRegion';
let salRegion = lsGet(SAL_REGION_KEY) || ({ ko: 'KR', en: 'US', zh: 'CN', zht: 'TW', hi: 'IN', ja: 'JP' }[LANG] || 'KR');
if (!SAL_REGIONS.some(([c]) => c === salRegion)) salRegion = 'KR';
function fmtCur(R, v, dec) { // dec: 소수 자리 (더치페이처럼 끝자리까지 보여야 할 때)
  if (R === 'KR') return fmtWon(v);
  const P = SAL_INTL[R];
  if (R === 'JP') return tt("{0}엔", Math.round(v).toLocaleString(LOCALE)); // 엔과 위안은 둘 다 '¥'라 헷갈리지 않게 따로 써요
  if (R === 'CN' && LANG === 'ja') return `${(dec ? v : Math.round(v)).toLocaleString(LOCALE, { minimumFractionDigits: dec && Math.round(v * 100) % 100 ? 2 : 0, maximumFractionDigits: 2 })}元`;
  if (P.cur === 'TWD') return `${v < 0 ? '-' : ''}NT$${Math.round(Math.abs(v)).toLocaleString(LOCALE)}`; // 대만 달러는 '$'와 헷갈리지 않게 NT$
  try { return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: P.cur, currencyDisplay: 'narrowSymbol', maximumFractionDigits: P.cur === 'USD' || dec ? 2 : 0, minimumFractionDigits: (P.cur === 'USD' || dec) && Math.round(v * 100) % 100 ? 2 : 0 }).format(v); }
  catch { return P.sym + Math.round(v).toLocaleString(LOCALE); }
}
// 금액 입력칸 옆에 붙는 단위
const curUnit = (R) => (R === 'KR' ? t("원") : R === 'JP' ? t("엔") : R === 'CN' && LANG === 'ja' ? '元' : SAL_INTL[R].sym);
const salProg = (x, br) => { let tax = 0, prev = 0; for (const [lim, r] of br) { if (x <= prev) break; tax += (Math.min(x, lim) - prev) * r; prev = lim; } return tax; };
const salQuick = (x, br) => { const [, r, k] = br.find(([lim]) => x <= lim); return Math.max(0, x * r - k); };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
// ── 일본 ──
// 표준보수월액 등급표 (천 엔). 월급이 속한 등급의 금액으로 건강보험·후생연금을 계산해요 (후생연금은 88~650)
const JP_STD = [58, 68, 78, 88, 98, 104, 110, 118, 126, 134, 142, 150, 160, 170, 180, 190, 200, 220, 240, 260, 280, 300, 320, 340, 360, 380, 410, 440, 470, 500, 530, 560, 590, 620, 650, 680, 710, 750, 790, 830, 880, 930, 980, 1030, 1090, 1150, 1210, 1270, 1330, 1390];
function jpStd(m) {
  let g = JP_STD[0];
  for (let i = 1; i < JP_STD.length; i++) { const lo = JP_STD[i] >= 1090 ? JP_STD[i] - 35 : (JP_STD[i - 1] + JP_STD[i]) / 2; if (m >= lo * 1000) g = JP_STD[i]; }
  return g * 1000;
}
const jpRound = (x) => Math.ceil(Math.round(x * 1000) / 1000 - 0.5); // 50전 이하 버림, 50전 초과 올림
function jpSocial(m) {
  const P = SAL_INTL.JP, st = jpStd(m), pst = clamp(st, 88000, 650000);
  return { health: jpRound(st * P.health), child: jpRound(st * P.child), pension: jpRound(pst * P.pension), emp: jpRound(m * P.emp) };
}
const jpIncome = (a, min) => Math.max(0, a - (a <= 3600000 ? Math.max(min, a * 0.3 + 80000) : a <= 6600000 ? a * 0.2 + 440000 : a <= 8500000 ? a * 0.1 + 1100000 : 1950000)); // 급여소득공제 뒤 금액
const floor1000 = (x) => Math.floor(Math.max(0, x) / 1000) * 1000;
// 소득세 1년치 (부흥특별소득세 2.1% 포함). 2026년 기초공제: 소득 489만 엔 이하 104만 · 655만 이하 67만 · 2,350만 이하 62만
function jpTax(annual, social, deps) {
  const inc = jpIncome(annual, 740000);
  const basic = inc <= 4890000 ? 1040000 : inc <= 6550000 ? 670000 : inc <= 23500000 ? 620000 : inc <= 24000000 ? 480000 : inc <= 24500000 ? 320000 : inc <= 25000000 ? 160000 : 0;
  return Math.floor(salQuick(floor1000(inc - social - basic - 380000 * deps), SAL_INTL.JP.br) * 1.021 / 100) * 100;
}
// 주민세 1년치 (도쿄 23구, 소득할 10% + 균등할·산림환경세 5,000엔). 작년 소득으로 매기지만 올해와 같다고 봐요
function jpResident(annual, social, deps) {
  const inc = jpIncome(annual, 650000), line = 350000 * (1 + deps) + 100000;
  if (inc <= line + (deps ? 210000 : 0)) return 0;
  if (inc <= line + (deps ? 320000 : 0)) return 5000;
  const basic = inc <= 24000000 ? 430000 : inc <= 24500000 ? 290000 : inc <= 25000000 ? 150000 : 0;
  const base = floor1000(inc - social - basic - 330000 * deps), diff = 50000 * (1 + deps);
  const adj = inc > 25000000 ? 0 : base <= 2000000 ? Math.min(diff, base) * 0.05 : Math.max(2500, (diff - (base - 2000000)) * 0.05); // 조정공제
  return Math.floor(Math.max(0, base * 0.1 - adj) / 100) * 100 + 5000;
}
// 연봉(연 총액) → 한 달 공제 내역
function salaryIntl(R, annual, deps) {
  const P = SAL_INTL[R], m = annual / 12, rows = [];
  if (R === 'US') {
    const ss = Math.min(annual, P.ssCap) * 0.062, med = annual * 0.0145 + Math.max(0, annual - 200000) * 0.009;
    const fed = Math.max(0, salProg(Math.max(0, annual - P.std), P.br) - deps * P.ctc);
    rows.push([t("연방 소득세 (근사치)"), fed / 12], [t("사회보장세 (6.2%)"), ss / 12], [t("메디케어 (1.45%)"), med / 12]);
  } else if (R === 'CN') {
    const b = clamp(m, P.bMin, P.bMax), hf = Math.round(clamp(m, P.hfMin, P.bMax) * 0.07);
    const pen = b * 0.08, medi = b * 0.02, un = b * 0.005;
    const taxable = Math.max(0, (m - pen - medi - un - hf) * 12 - 60000 - deps * P.kid * 12);
    rows.push([t("양로보험 (8%)"), pen], [t("의료보험 (2%)"), medi], [t("실업보험 (0.5%)"), un], [t("주택공적금 (7%)"), hf], [t("개인소득세 (근사치)"), salQuick(taxable, P.br) / 12]);
  } else if (R === 'TW') {
    const li = Math.round(clamp(m, P.liMin, P.liMax) * 0.115 * 0.2);
    const nhi = Math.round(clamp(m, P.liMin, P.nhiMax) * 0.0517 * 0.3) * (1 + Math.min(deps, 3));
    const net = Math.max(0, annual - Math.min(annual, P.sal) - P.std - P.ex * (1 + deps));
    rows.push([t("노동보험 (2.3%)"), li], [tt("건강보험 (1.551% × {0}명)", 1 + Math.min(deps, 3)), nhi], [t("소득세 (근사치)"), salQuick(net, P.br) / 12]);
  } else if (R === 'IN') {
    const epf = Math.min(m * 0.5, P.epfCap) * 0.12;
    const ti = Math.max(0, annual - P.std);
    let tax = salProg(ti, P.br);
    if (ti <= 1200000) tax = 0; else tax = Math.min(tax, ti - 1200000); // 87A 리베이트 + 한계 구제
    if (ti > 5e6) tax *= ti > 2e7 ? 1.25 : ti > 1e7 ? 1.15 : 1.10; // 가산세(Surcharge)
    rows.push([t("EPF 연금 (기본급의 12%)"), epf]);
    if (m <= P.esiMax) rows.push([t("ESI 건강보험 (0.75%)"), m * 0.0075]);
    rows.push([t("직업세 (주마다 달라요)"), P.pt], [t("소득세 + 교육세 4% (근사치)"), (tax * 1.04) / 12]);
  }
  else if (R === 'JP') {
    const s = jpSocial(m), year = (s.health + s.child + s.pension + s.emp) * 12;
    rows.push([t("건강보험 (4.925%)"), s.health], [t("육아지원금 (0.115%)"), s.child], [t("후생연금 (9.15%)"), s.pension], [t("고용보험 (0.5%)"), s.emp],
      [t("소득세 (근사치)"), jpTax(annual, year, deps) / 12], [t("주민세 (근사치)"), jpResident(annual, year, deps) / 12]);
  }
  const fix = R === 'US' ? (x) => Math.round(x * 100) / 100 : Math.round;
  const r2 = rows.map(([l, v]) => [l, fix(v)]);
  const total = r2.reduce((a, [, v]) => a + v, 0);
  return { rows: r2, total, net: m - total };
}
const SAL_DEP = { US: ["만 17세 미만 자녀 수", 0, 10], CN: ["자녀 수 (자녀 교육 공제)", 0, 10], TW: ["부양가족 수 (본인 제외)", 0, 10], JP: ["부양가족 수 (16세 이상, 본인 제외)", 0, 10] };
const SAL_FOOT = {
  US: "2026년 미국 연방 기준이에요. 미혼(Single) 표준공제 $16,100, 자녀세액공제 1명당 $2,200로 계산했어요. 주(State)·시 소득세, 401(k), 건강보험료는 빠져 있어서 실제 급여명세서와 다를 수 있어요.",
  CN: "2026년 상하이 기준이에요 (사회보험 기준액 월 7,546~37,731위안, 주택공적금 7%). 도시마다 기준액과 비율이 달라요. 소득세는 1년 누적 원천징수를 12개월로 나눈 평균이고, 연말 보너스와 다른 특별공제는 빠져 있어요.",
  TW: "2026년(115년도) 대만 기준이에요. 노동보험 2.3%, 건강보험 1.551% (피부양자는 최대 3명까지 더해져요). 소득세는 1년치를 12개월로 나눈 근사치이고, 보너스와 노동퇴직금 자발적 적립은 빠져 있어요.",
  IN: "FY2026-27 인도 새 세금 제도(New Regime) 기준이에요. 표준공제 ₹75,000와 87A 리베이트(과세소득 ₹12 lakh까지 세금 0)를 반영했어요. EPF는 기본급을 월급의 50%로 보고 ₹15,000 상한으로 계산했고, 직업세는 주마다 달라 ₹200/월로 넣었어요.",
  JP: "2026년(레이와 8년) 도쿄 기준이에요. 건강보험은 협회건보(도쿄) 요율이고, 40~64세는 개호보험 0.81%가 더 빠져요. 소득세와 주민세는 보너스 없이 매달 같은 월급을 받는다고 보고 1년치를 12개월로 나눈 근사치예요. 주민세는 실제로는 작년 소득으로 정해져요.",
};
const salIntlState = {}; // 나라별 입력값 (화면을 오가도 유지)
function salaryOfficeIntl(body, R) {
  const P = SAL_INTL[R];
  const S = (salIntlState[R] ||= { mode: R === 'CN' || R === 'TW' ? 'month' : 'year', amt: { US: 60000, CN: 12000, TW: 45000, IN: 1200000, JP: 4500000 }[R], deps: 0 });
  const seg = h('div', { class: 'mini-seg' });
  const amt = h('input', { class: 'field mini-amt', inputmode: 'numeric' });
  const depEl = h('div', { class: 'dutch-cnt' });
  const res = h('div', {});
  const num = (el) => parseInt(el.value.replace(/[^0-9]/g, ''), 10) || 0;
  const dep = SAL_DEP[R];
  const calc = () => {
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === S.mode));
    depEl.textContent = String(S.deps);
    const annual = S.mode === 'year' ? S.amt : S.amt * 12;
    if (!annual) { res.replaceChildren(h('div', { class: 'mini-card dutch-hint' }, t("금액을 넣으면 실수령액을 계산해 드려요."))); return; }
    const r = salaryIntl(R, annual, S.deps);
    const row = (l, v, s) => h('div', { class: 'sal-row' + (s ? ' ' + s : '') }, h('span', {}, l), h('b', {}, `${v < 0 ? '-' : ''}${fmtCur(R, Math.abs(v))}`));
    res.replaceChildren(
      h('div', { class: 'sal-hero' },
        h('div', { class: 'sal-l' }, t("한 달 예상 실수령액")),
        h('div', { class: 'sal-v' }, fmtCur(R, r.net)),
        h('div', { class: 'sal-s' }, tt("연 {0} · 세전 월 {1}", fmtCur(R, r.net * 12), fmtCur(R, annual / 12)))),
      cardSendBtn(() => mkCard('sal', { l: ["한 달 예상 실수령액"], v: { m: [R, r.net] }, r: [[["세전 월급"], { m: [R, annual / 12] }], [["공제 합계"], { m: [R, r.total] }], [["1년 실수령액"], { m: [R, r.net * 12] }]] })),
      h('div', { class: 'mini-card' }, h('div', { class: 'mini-card-t' }, tt("공제 내역 (월 {0})", fmtCur(R, r.total))),
        ...r.rows.map(([l, v]) => row(l, -v)), row(t("공제 합계"), -r.total, 'sum')),
      h('div', { class: 'mini-foot' }, t(SAL_FOOT[R])));
  };
  for (const [k, l] of [['year', t("연봉")], ['month', t("월급")]]) seg.append(h('button', { type: 'button', 'data-k': k, onclick: () => {
    if (S.mode === k) return;
    S.amt = k === 'month' ? Math.round(S.amt / 12) : S.amt * 12; S.mode = k;
    amt.value = S.amt.toLocaleString(LOCALE); calc();
  } }, l));
  amt.value = S.amt.toLocaleString(LOCALE);
  amt.addEventListener('input', () => { S.amt = num(amt); amt.value = S.amt ? S.amt.toLocaleString(LOCALE) : ''; calc(); });
  const step = (d) => { S.deps = clamp(S.deps + d, dep[1], dep[2]); calc(); };
  body.append(seg, h('div', { class: 'mini-card' },
    h('div', { class: 'label', style: 'margin-top:0' }, t("세전 금액")), h('div', { class: 'dutch-amt-row' }, amt, h('span', {}, curUnit(R))),
    dep ? h('div', { class: 'label' }, t(dep[0])) : '',
    dep ? h('div', { class: 'dutch-step' }, h('button', { type: 'button', class: 'dutch-pm', 'aria-label': t("한 명 빼기"), onclick: () => step(-1) }, '−'), depEl,
      h('button', { type: 'button', class: 'dutch-pm', 'aria-label': t("한 명 더하기"), onclick: () => step(1) }, '+')) : ''), res);
  calc();
}

// ── 나라별 알바(시간제) 월급: 달력에 일한 날을 찍으면 그 나라 규칙으로 계산 ─────────
//  미국: 주 40시간 넘는 시간은 1.5배 (FLSA) · 14~15세 근로시간 제한
//  중국: 시간제(非全日制)는 하루 평균 4시간·주 24시간 이내 · 공제 없음 또는 노무보수 원천징수
//  대만: 하루 8시간 넘으면 2시간까지 1.34배, 그 뒤 1.67배 · 16세 미만(童工) 제한
//  인도: 하루 9시간 또는 주 48시간 넘으면 2배 · 14~17세 청소년 제한
//  일본: 하루 8시간 또는 주 40시간 넘으면 25%, 밤 10시~아침 5시는 25% 더 · 18세 미만 제한
const SAL_PT = {
  US: { minor: "만 16세 미만", adult: "16세 이상", minWarn: "시급이 미국 연방 최저시급({0})보다 낮아요. 주·시 최저시급은 더 높을 수 있어요.", minChip: "연방 최저시급 {0}",
    ded: [['none', "없음"], ['tax', "세금 (FICA·연방 근사)"]],
    tips: ["📝 주마다 14~17세는 근로허가서(Work permit)가 필요할 수 있어요.", "⏰ 14~15세는 학기 중 하루 3시간·주 18시간, 방학엔 하루 8시간·주 40시간까지예요.", "🌙 14~15세는 아침 7시 전, 저녁 7시 뒤에는 일할 수 없어요 (6월 1일~노동절은 밤 9시까지).", "💰 주·시 최저시급이 연방보다 높으면 더 높은 쪽을 받아요.", "☎️ 임금 문제는 미국 노동부(DOL) 1-866-487-9243에 상담할 수 있어요."] },
  CN: { minor: "만 16~17세", adult: "만 18세 이상", minWarn: "시급이 상하이 시간제 최저시급({0})보다 낮아요. 최저시급은 도시마다 달라요.", minChip: "상하이 최저시급 {0}",
    ded: [['none', "없음"], ['labor', "노무보수 원천징수"]],
    tips: ["🚫 만 16세 미만은 고용할 수 없어요.", "📝 만 16~17세(미성년 근로자)는 채용 전에 건강검진을 받고, 위험한 일은 할 수 없어요.", "⏰ 시간제는 하루 평균 4시간, 주 24시간을 넘을 수 없어요.", "💰 시간제 임금은 길어도 15일마다 정산해야 해요.", "☎️ 임금 문제는 노동보장 감찰 전화 12333에 상담할 수 있어요."] },
  TW: { minor: "만 16세 미만", adult: "16세 이상", minWarn: "시급이 대만 최저시급({0})보다 낮아요. 최저임금은 나이와 상관없이 똑같이 적용돼요.", minChip: "{0}년 최저시급 {1}",
    ded: [['none', "없음"], ['ins', "노동·건강보험"]],
    tips: ["📝 16세 미만(童工)은 법정대리인 동의서와 나이 증명서가 필요해요.", "⏰ 16세 미만은 하루 8시간까지, 쉬는 날(例假日)에는 일할 수 없어요.", "🌙 16세 미만은 저녁 8시~아침 6시에 일할 수 없어요.", "💰 하루 8시간을 넘으면 연장근로수당(1.34배·1.67배)을 받아요.", "☎️ 임금 문제는 노동부 상담전화 1955에 연락할 수 있어요."] },
  IN: { minor: "만 14~17세", adult: "만 18세 이상", minWarn: "시급이 델리 비숙련 최저임금 기준({0})보다 낮아요. 최저임금은 주와 업종마다 달라요.", minChip: "델리 최저임금 {0}/시간",
    ded: [['none', "없음"], ['esi', "ESI 0.75%"]],
    tips: ["🚫 만 14세 미만은 고용할 수 없고, 14~17세는 위험한 일을 할 수 없어요.", "⏰ 14~17세는 쉬는 시간을 포함해 하루 6시간까지 일할 수 있어요.", "🌙 14~17세는 저녁 7시~아침 8시에 일할 수 없고, 연장근로도 안 돼요.", "💰 하루 9시간·주 48시간을 넘으면 2배 수당을 받아요.", "☎️ 임금 문제는 노동부 Shram Suvidha 포털이나 주 노동청에 신고할 수 있어요."] },
  JP: { minor: "만 18세 미만", adult: "만 18세 이상", minWarn: "시급이 도쿄 최저시급({0})보다 낮아요. 최저시급은 도도부현마다 달라요.", minChip: "도쿄 최저시급 {0}",
    ded: [['none', "없음"], ['emp', "고용보험·소득세"], ['ins', "사회보험 포함"]],
    tips: ["📝 일을 시작할 때 시급·근무 시간이 적힌 근로조건통지서를 꼭 받아 두세요.", "⏰ 18세 미만은 하루 8시간·주 40시간까지, 연장근로는 할 수 없어요.", "🌙 18세 미만은 밤 10시~아침 5시에 일할 수 없어요.", "🚫 중학생(만 15세가 된 뒤 첫 3월 31일까지)은 원칙적으로 고용할 수 없어요.", "💰 최저시급은 고등학생도 똑같이 받아요.", "☎️ 임금 문제는 노동조건 상담 핫라인 0120-811-610에 무료로 상담할 수 있어요."] },
};
const SAL_PT_FOOT = {
  US: "연장근로는 월~일 한 주에 40시간 넘는 시간을 1.5배로 계산했어요. 세금은 월급을 12개월로 늘려 연방 소득세(미혼)와 FICA 7.65%를 어림한 값이고, 주(State) 소득세는 빠져 있어요.",
  CN: "상하이 시간제 최저시급 25위안 기준이에요. 노무보수 원천징수는 한 달 수입을 한 번에 받는다고 보고 계산했어요 (800위안 공제·20~40%).",
  TW: "하루 8시간을 넘는 시간은 처음 2시간 1.34배, 그 뒤 1.67배로 계산했어요. 노동·건강보험은 시간제 등급표 대신 월급의 2.3%·1.551%로 어림했어요.",
  IN: "시급은 델리 비숙련 최저임금(하루 ₹710)을 8시간으로 나눈 값이에요. 하루 9시간 또는 한 주 48시간을 넘는 시간은 2배로 계산했어요.",
  JP: "도쿄 최저시급 1,280엔(2026년 10월부터) 기준이에요. 하루 8시간 또는 월~일 한 주 40시간을 넘는 시간과 밤 10시~아침 5시는 각각 25%를 더했어요. 휴일근로 35%는 반영하지 않아요. 소득세는 이 월급을 1년 동안 받는다고 본 근사치예요. 주 20시간 이상 일하면 사회보험 대상이 될 수 있어요 (낮에 다니는 학생은 보통 제외).",
};
function overlapH(s, e, a, b) { // 근무 시간 중 [a시 ~ 다음 날 b시]에 들어가는 시간
  const S = toMin(s); let E = toMin(e), n = 0; if (E <= S) E += 1440;
  for (const [x, y] of [[-1440 + a, b], [a, 1440 + b], [1440 + a, 2880 + b]]) n += Math.max(0, Math.min(E, y) - Math.max(S, x));
  return n / 60;
}
function inWindow(s, e, a, b) { // 근무 시간이 [a시 ~ 다음 날 b시] 금지 시간대와 겹치나
  const S = toMin(s); let E = toMin(e); if (E <= S) E += 1440;
  for (const [x, y] of [[-1440 + a, b], [a, 1440 + b], [1440 + a, 2880 + b]]) if (Math.min(E, y) > Math.max(S, x)) return true;
  return false;
}
function miniAlbaIntl(body, R) {
  const P = SAL_INTL[R], Q = SAL_PT[R], KEY = `${ALBA_KEY}.${R}`;
  let st = null; try { st = JSON.parse(lsGet(KEY) || 'null'); } catch { /* 없음 */ }
  st = Object.assign({ wage: 0, s: '18:00', e: '22:00', brk: 0, teen: false, tax: 'none', days: {} }, st || {});
  const now = new Date();
  let y = now.getFullYear(), m = now.getMonth();
  const save = () => lsSet(KEY, JSON.stringify(st));
  const key = () => `${y}-${String(m + 1).padStart(2, '0')}`;
  const month = () => (st.days[key()] ||= {});
  const wage = () => st.wage || P.min;
  const dec = R === 'US';
  const wageIn = h('input', { class: 'field mini-amt', inputmode: dec ? 'decimal' : 'numeric' });
  const minChip = h('button', { type: 'button', class: 'alba-min' });
  const sIn = h('input', { class: 'field alba-time', type: 'time', value: st.s });
  const eIn = h('input', { class: 'field alba-time', type: 'time', value: st.e });
  const brkOpts = () => [0, 30, 60, 90, 120].map((v) => h('option', { value: v }, v ? tt("쉬는 시간 {0}분", v) : t("쉬는 시간 없음")));
  const bIn = h('select', { class: 'field mini-sel alba-brk' }, brkOpts());
  bIn.value = String(st.brk);
  const dayInfo = h('div', { class: 'alba-dayinfo' });
  const wk = h('div', { class: 'alba-wk' });
  const title = h('div', { class: 'alba-mt' });
  const grid = h('div', { class: 'alba-grid' });
  const opts = h('div', { class: 'alba-opts' });
  const res = h('div', {});
  const money = (v) => fmtCur(R, v);
  const sync = () => {
    wageIn.value = dec ? String(wage()) : wage().toLocaleString(LOCALE);
    minChip.textContent = R === 'TW' ? tt(Q.minChip, y, money(P.min)) : tt(Q.minChip, money(P.min));
    minChip.classList.toggle('on', !st.wage);
  };
  wageIn.addEventListener('input', () => {
    if (dec) { const v = parseFloat(wageIn.value.replace(/[^0-9.]/g, '')) || 0; st.wage = Math.round(v * 100) / 100; }
    else { const v = parseInt(wageIn.value.replace(/[^0-9]/g, ''), 10) || 0; st.wage = v; wageIn.value = v ? v.toLocaleString(LOCALE) : ''; }
    save(); draw(false);
  });
  wageIn.addEventListener('blur', () => { if (!st.wage) sync(); });
  minChip.addEventListener('click', () => { st.wage = 0; save(); sync(); draw(); });
  const onTime = () => { st.s = sIn.value || st.s; st.e = eIn.value || st.e; st.brk = +bIn.value; save(); draw(); };
  sIn.addEventListener('change', onTime); eIn.addEventListener('change', onTime); bIn.addEventListener('change', onTime);
  const WD = [t("일"), t("월"), t("화"), t("수"), t("목"), t("금"), t("토")];
  const datesOf = (wd) => { const out = []; const n = new Date(y, m + 1, 0).getDate(); for (let d = 1; d <= n; d++) if (new Date(y, m, d).getDay() === wd) out.push(d); return out; };
  WD.forEach((l, wd) => wk.append(h('button', { type: 'button', 'data-wd': wd, class: wd === 0 ? 'sun' : wd === 6 ? 'sat' : '', onclick: () => {
    const ds = datesOf(wd), mo = month(), all = ds.every((d) => mo[d]);
    ds.forEach((d) => { if (all) delete mo[d]; else if (!mo[d]) mo[d] = 1; });
    save(); draw();
  } }, l)));
  const shiftOf = (v) => (v && typeof v === 'object' ? v : { s: st.s, e: st.e, brk: st.brk });
  const hoursOf = (v) => { const x = shiftOf(v); return albaDay(x.s, x.e, x.brk); };
  function daySheet(d) {
    const mo = month(), v = shiftOf(mo[d]);
    const back = h('div', { class: 'sheet-back fixed' });
    const close = () => back.remove();
    back.addEventListener('click', (e) => { if (e.target === back) close(); });
    const s2 = h('input', { class: 'field alba-time', type: 'time', value: v.s });
    const e2 = h('input', { class: 'field alba-time', type: 'time', value: v.e });
    const b2 = h('select', { class: 'field mini-sel alba-brk' }, brkOpts());
    b2.value = String(v.brk || 0);
    back.append(h('div', { class: 'sheet qa-sheet' },
      h('div', { class: 'qa-sheet-t' }, tt("{0}월 {1}일 ({2})", m + 1, d, WD[new Date(y, m, d).getDay()])),
      h('div', { class: 'qa-sheet-s' }, t("이날만 근무 시간을 바꿀 수 있어요")),
      h('div', { class: 'alba-trow' }, s2, h('span', {}, '~'), e2), b2,
      h('div', { class: 'dutch-btns' },
        h('button', { class: 'btn', onclick: () => { delete mo[d]; save(); close(); draw(); } }, t("이날 빼기")),
        h('button', { class: 'btn primary', onclick: () => {
          const same = s2.value === st.s && e2.value === st.e && +b2.value === st.brk;
          mo[d] = same ? 1 : { s: s2.value || st.s, e: e2.value || st.e, brk: +b2.value };
          save(); close(); draw();
        } }, t("저장")))));
    document.body.append(back);
  }
  const optBtn = (k, label, val) => h('button', { type: 'button', class: st[k] === val ? 'on' : '', onclick: () => { st[k] = val; save(); draw(); } }, label);
  function draw(resync = true) {
    if (resync) sync();
    const def = albaDay(st.s, st.e, st.brk);
    dayInfo.textContent = tt("하루 {0}시간{1}", +def.h.toFixed(2), '');
    title.replaceChildren(
      h('button', { type: 'button', class: 'alba-nav', 'aria-label': t("이전 달"), onclick: () => { if (--m < 0) { m = 11; y--; } draw(); } }, '‹'),
      h('b', {}, tt("{0}년 {1}월", y, m + 1)),
      h('button', { type: 'button', class: 'alba-nav', 'aria-label': t("다음 달"), onclick: () => { if (++m > 11) { m = 0; y++; } draw(); } }, '›'));
    const mo = month(), first = new Date(y, m, 1).getDay(), n = new Date(y, m + 1, 0).getDate();
    const isToday = (d) => y === now.getFullYear() && m === now.getMonth() && d === now.getDate();
    const cells = [...WD.map((l, i) => h('div', { class: 'alba-h' + (i === 0 ? ' sun' : i === 6 ? ' sat' : '') }, l))];
    for (let i = 0; i < first; i++) cells.push(h('div', {}));
    for (let d = 1; d <= n; d++) {
      const v = mo[d], wd = (first + d - 1) % 7, hh = v ? hoursOf(v).h : 0;
      cells.push(h('button', { type: 'button', class: 'alba-d' + (v ? ' on' : '') + (typeof v === 'object' ? ' custom' : '') + (isToday(d) ? ' today' : '') + (wd === 0 ? ' sun' : wd === 6 ? ' sat' : ''),
        onclick: () => { if (mo[d]) daySheet(d); else { mo[d] = 1; save(); draw(); } } },
      h('span', { class: 'n' }, String(d)), v ? h('span', { class: 'hh' }, `${+hh.toFixed(1)}h`) : ''));
    }
    grid.replaceChildren(...cells);
    wk.querySelectorAll('button').forEach((b) => { const ds = datesOf(+b.dataset.wd); b.classList.toggle('on', ds.length > 0 && ds.every((d) => mo[d])); });
    opts.replaceChildren(
      h('div', { class: 'alba-orow' }, h('span', {}, t("나이")), h('div', { class: 'mini-chips' }, optBtn('teen', t(Q.minor), true), optBtn('teen', t(Q.adult), false))),
      h('div', { class: 'alba-orow' }, h('span', {}, t("공제")), h('div', { class: 'mini-chips' }, ...Q.ded.map(([v, l]) => optBtn('tax', t(l), v)))));
    // 계산
    const W = wage(), days = Object.keys(mo).map(Number).filter((d) => d <= n).sort((a, b) => a - b);
    if (!days.length) { res.replaceChildren(h('div', { class: 'mini-card dutch-hint' }, t("요일을 누르거나 달력에서 일한 날을 골라 주세요."))); return; }
    let hours = 0, otH = 0, otPay = 0, ngH = 0, maxDay = 0, badTime = false;
    const weeks = new Map(), legal = new Map(), longDays = []; // legal: 하루 8시간까지만 센 주간 시간 (일본)
    for (const d of days) {
      const x = shiftOf(mo[d]), r = albaDay(x.s, x.e, x.brk);
      hours += r.h; maxDay = Math.max(maxDay, r.h);
      const dt = new Date(y, m, d), k = new Date(y, m, d - ((dt.getDay() + 6) % 7)).getTime();
      weeks.set(k, (weeks.get(k) || 0) + r.h);
      if (R === 'TW') { const o1 = clamp(r.h - 8, 0, 2), o2 = Math.max(0, r.h - 10); otH += o1 + o2; otPay += o1 * W * 0.34 + o2 * W * 0.67; }
      if (R === 'IN' && r.h > 9) { otH += r.h - 9; }
      if (R === 'JP') { otH += Math.max(0, r.h - 8); ngH += Math.min(r.h, overlapH(x.s, x.e, 22 * 60, 5 * 60)); legal.set(k, (legal.get(k) || 0) + Math.min(r.h, 8)); }
      if (st.teen) {
        if (R === 'US' && (r.h > 8 || inWindow(x.s, x.e, 19 * 60, 7 * 60))) longDays.push(d);
        if (R === 'TW' && (r.h > 8 || inWindow(x.s, x.e, 20 * 60, 6 * 60) || dt.getDay() === 0)) longDays.push(d);
        if (R === 'JP' && (r.h > 8 || inWindow(x.s, x.e, 22 * 60, 5 * 60))) longDays.push(d);
        if (R === 'IN' && (r.h > 5 || inWindow(x.s, x.e, 19 * 60, 8 * 60))) longDays.push(d);
      }
      if (R === 'CN' && r.h > 4) badTime = true;
    }
    let maxWeek = 0;
    for (const wh of weeks.values()) {
      maxWeek = Math.max(maxWeek, wh);
      if (R === 'US' && wh > 40) { otH += wh - 40; otPay += (wh - 40) * W * 0.5; }
      if (R === 'IN' && wh > 48) otH += 0; // 하루 기준과 겹치지 않게 아래에서 더 큰 쪽만 써요
    }
    if (R === 'IN') {
      let weekOT = 0; for (const wh of weeks.values()) weekOT += Math.max(0, wh - 48);
      otH = Math.max(otH, weekOT); otPay = otH * W; // 2배 = 기본 1배 + 가산 1배
    }
    if (R === 'JP') { for (const wh of legal.values()) otH += Math.max(0, wh - 40); otPay = otH * W * 0.25; }
    const dec2 = (v) => (dec ? Math.round(v * 100) / 100 : Math.round(v));
    const base = dec2(hours * W), ot = dec2(otPay), ng = dec2(ngH * W * 0.25), gross = dec2(base + ot + ng);
    let ded = [];
    if (R === 'US' && st.tax === 'tax') {
      const fed = salProg(Math.max(0, gross * 12 - P.std), P.br) / 12;
      ded = [[t("연방 소득세 (근사치)"), dec2(fed)], [t("FICA (7.65%)"), dec2(gross * 0.0765)]];
    }
    if (R === 'CN' && st.tax === 'labor') {
      const g = gross, ti = g <= 4000 ? Math.max(0, g - 800) : g * 0.8;
      const tax = ti <= 20000 ? ti * 0.2 : ti <= 50000 ? ti * 0.3 - 2000 : ti * 0.4 - 7000;
      ded = [[t("노무보수 원천징수 (근사치)"), Math.round(tax)]];
    }
    if (R === 'TW' && st.tax === 'ins') ded = [[t("노동보험 (2.3%)"), Math.round(gross * 0.023)], [t("건강보험 (1.551%)"), Math.round(gross * 0.01551)]];
    if (R === 'JP' && st.tax !== 'none') {
      const s = jpSocial(gross), full = st.tax === 'ins';
      if (full) ded.push([t("건강보험 (4.925%)"), s.health], [t("육아지원금 (0.115%)"), s.child], [t("후생연금 (9.15%)"), s.pension]);
      ded.push([t("고용보험 (0.5%)"), s.emp], [t("소득세 (근사치)"), Math.round(jpTax(gross * 12, ((full ? s.health + s.child + s.pension : 0) + s.emp) * 12, 0) / 12)]);
    }
    if (R === 'IN' && st.tax === 'esi') ded = [[t("ESI 건강보험 (0.75%)"), Math.ceil(gross * 0.0075)]];
    const dsum = ded.reduce((a, [, v]) => a + v, 0);
    const row = (l, v, cls) => h('div', { class: 'sal-row' + (cls ? ' ' + cls : '') }, h('span', {}, l), h('b', {}, `${v < 0 ? '-' : ''}${money(Math.abs(v))}`));
    const warns = [];
    if (W < P.min) warns.push(tt(Q.minWarn, money(P.min)));
    const dlist = () => longDays.map((d) => new Date(y, m, d).toLocaleDateString(LOCALE, { month: 'short', day: 'numeric' })).join(', ');
    if (R === 'CN') {
      if (badTime || maxWeek > 24) warns.push(t("시간제(非全日制)는 하루 평균 4시간, 주 24시간을 넘을 수 없어요. 넘으면 정규직 근로계약 대상이 될 수 있어요."));
    }
    if (st.teen && longDays.length) {
      if (R === 'US') warns.push(tt("14~15세는 하루 8시간까지, 아침 7시~저녁 7시에만 일할 수 있어요. 확인할 날: {0}", dlist()));
      if (R === 'TW') warns.push(tt("16세 미만은 하루 8시간까지, 저녁 8시~아침 6시와 쉬는 날(일요일)에는 일할 수 없어요. 확인할 날: {0}", dlist()));
      if (R === 'JP') warns.push(tt("18세 미만은 하루 8시간까지, 밤 10시~아침 5시에는 일할 수 없어요. 확인할 날: {0}", dlist()));
      if (R === 'IN') warns.push(tt("14~17세는 하루 5시간 일하고 쉬는 시간 1시간(총 6시간)까지, 저녁 7시~아침 8시에는 일할 수 없어요. 확인할 날: {0}", dlist()));
    }
    if (st.teen && R === 'US' && maxWeek > 40) warns.push(t("14~15세는 일주일에 40시간(학기 중엔 18시간)까지만 일할 수 있어요."));
    if (st.teen && R === 'TW' && maxWeek > 40) warns.push(t("16세 미만은 일주일에 40시간까지만 일할 수 있어요."));
    if (st.teen && R === 'JP' && maxWeek > 40) warns.push(t("18세 미만은 일주일에 40시간까지만 일할 수 있어요."));
    if (st.teen && R === 'IN' && otH > 0) warns.push(t("14~17세는 연장근로를 할 수 없어요."));
    const otLabel = { US: tt("연장근로 가산 ({0}시간 × 0.5배)", +otH.toFixed(1)), TW: tt("연장근로 가산 ({0}시간, 1.34·1.67배)", +otH.toFixed(1)), IN: tt("연장근로 가산 ({0}시간 × 1배 더)", +otH.toFixed(1)), JP: tt("연장근로 가산 ({0}시간 × 25%)", +otH.toFixed(1)) }[R];
    res.replaceChildren(
      h('div', { class: 'sal-hero' },
        h('div', { class: 'sal-l' }, tt(ded.length ? "{0} 예상 실수령액" : "{0} 예상 월급", new Date(y, m, 1).toLocaleDateString(LOCALE, { month: 'long' }))),
        h('div', { class: 'sal-v' }, money(gross - dsum)),
        h('div', { class: 'sal-s' }, tt("{0}일 · {1}시간 · 시급 {2}", days.length, +hours.toFixed(1), money(W)))),
      cardSendBtn(() => mkCard('sal', { l: [ded.length ? "{0} 예상 실수령액" : "{0} 예상 월급", { mon: key() }], v: { m: [R, gross - dsum] },
        r: [[["일한 날"], ["{0}일 · {1}시간", days.length, +hours.toFixed(1)]], [["시급"], { m: [R, W] }], ...(ded.length ? [[["세전 합계"], { m: [R, gross] }], [["공제 합계"], { m: [R, dsum] }]] : [])] })),
      warns.length ? h('div', { class: 'alba-warn' }, warns.map((w) => h('div', {}, `⚠️ ${w}`))) : '',
      h('div', { class: 'mini-card' }, h('div', { class: 'mini-card-t' }, t("계산 내역")),
        row(tt("기본급 ({0}시간 × {1})", +hours.toFixed(1), money(W)), base),
        ot > 0 ? row(otLabel, ot) : '',
        ng > 0 ? row(tt("야간 가산 ({0}시간 × 25%)", +ngH.toFixed(1)), ng) : '',
        row(t("세전 합계"), gross, 'sum2'),
        ...ded.map(([l, v]) => row(l, -v)),
        ded.length ? row(t("받는 돈"), gross - dsum, 'sum2') : ''),
      st.teen ? h('div', { class: 'mini-card alba-tips' }, h('div', { class: 'mini-card-t' }, t("청소년 알바 꼭 알아 두세요")), ...Q.tips.map((x) => h('div', {}, t(x)))) : '',
      h('div', { class: 'mini-foot' }, t(SAL_PT_FOOT[R])));
  }
  body.append(
    h('div', { class: 'mini-card' },
      h('div', { class: 'label', style: 'margin-top:0' }, t("시급")),
      h('div', { class: 'dutch-amt-row' }, wageIn, h('span', {}, curUnit(R))), minChip,
      h('div', { class: 'label' }, t("기본 근무 시간")),
      h('div', { class: 'alba-trow' }, sIn, h('span', {}, '~'), eIn), bIn, dayInfo),
    h('div', { class: 'mini-card' }, h('div', { class: 'mini-card-t' }, t("일한 날 고르기")),
      h('div', { class: 'qa-info-s alba-hint' }, t("요일을 누르면 그 요일이 한 번에 들어가요. 날짜를 눌러 넣고, 넣은 날짜를 다시 누르면 시간을 바꾸거나 뺄 수 있어요.")),
      wk, title, grid),
    h('div', { class: 'mini-card' }, opts),
    res);
  draw();
}

// =====================================================================
//  문제 풀이 (검색 탭 미니앱) — 사람이 풀어 주는 문제 Q&A
//  - 질문자가 포인트와 기한을 걸고 문제를 올려요. 걸어 둔 포인트는 바로 빠져요(맡겨 둠).
//  - 다른 사람이 기한 안에 답변하고, 질문자가 채택하면 답변자가 포인트를 받아요 (수수료 10% 빼고).
//  - 기한이 끝나면 24시간 채택 기간. 그 안에 안 고르면 첫 답변자에게 자동 지급돼요.
//  - 기한까지 답변이 하나도 없으면 포인트는 질문자에게 다시 돌아가요(환급).
//  - 답변이 없으면 기한 전에도 질문을 취소하고 환급받을 수 있어요.
//  - 포인트(1P = 1원)는 wallets/{uid} 에 있고, 바뀔 때마다 Firestore 규칙이 짝이 맞는지 검사해요.
//  - 충전(결제)은 준비 중, 기프티콘 교환은 신청을 받아 관리자가 직접 보내요.
//    관리자: Firebase 콘솔에서 admins/{내 uid} 문서를 만들면 '관리' 화면이 열려요.
// =====================================================================
const QA_SUBJECTS = [['수학', '📐'], ['과학', '🔬'], ['영어', '🔤'], ['국어', '📖'], ['사회', '🌏'], ['기타', '💡']];
const QA_DUE = [[1, t("1시간")], [3, t("3시간")], [6, t("6시간")], [12, t("12시간")], [24, t("1일")], [72, t("3일")], [168, t("7일")]];
const QA_CHARGE = [1000, 5000, 10000, 30000, 50000];
const QA_ITEMS = [ // 규칙(firestore.rules)의 validItem 과 똑같아야 해요
  { id: 'cvs3000', name: t("편의점 상품권 3천원"), emoji: '🏪', cost: 3000 },
  { id: 'coffee', name: t("카페 아메리카노"), emoji: '☕', cost: 4500 },
  { id: 'cvs5000', name: t("편의점 상품권 5천원"), emoji: '🏪', cost: 5000 },
  { id: 'cvs10000', name: t("편의점 상품권 1만원"), emoji: '🏪', cost: 10000 },
  { id: 'culture10000', name: t("문화상품권 1만원"), emoji: '🎫', cost: 10000 },
  { id: 'chicken', name: t("치킨 기프티콘"), emoji: '🍗', cost: 20000 },
];
const QA_MIN = 100, QA_MAX = 100000;
const fmtP = (n) => `${Math.round(n || 0).toLocaleString(LOCALE)}P`;
const qaPayout = (b) => (b * 9) / 10; // 포인트는 10 단위라 딱 떨어져요
const qaSubEmoji = (s) => (QA_SUBJECTS.find(([n]) => n === s) || QA_SUBJECTS[5])[1];
// 남은 시간: '2시간 5분' (qaLeftShort) / '2시간 5분 남음' (qaLeft)
function qaLeftShort(due) {
  const m = Math.ceil((ms(due) - Date.now()) / 60000);
  if (m <= 0) return '';
  if (m < 60) return tt("{0}분", m);
  const hh = Math.floor(m / 60);
  if (hh < 24) return m % 60 ? `${tt("{0}시간", hh)} ${tt("{0}분", m % 60)}` : tt("{0}시간", hh);
  return hh % 24 ? `${tt("{0}일", Math.floor(hh / 24))} ${tt("{0}시간", hh % 24)}` : tt("{0}일", Math.floor(hh / 24));
}
function qaLeft(due) {
  const d = qaLeftShort(due);
  return d ? tt("{0} 남음", d) : t("기한 종료");
}
// open(답변 받는 중) → 기한 끝 → choosing(채택 기간 24시간) → 안 고르면 auto(첫 답변자에게 자동 지급)
//   기한까지 답변이 하나도 없으면 expired(환급). 저장된 status: open / done / expired / cancelled
const QA_PICK_MS = 24 * 3600e3;
const qaPickEnd = (q) => ms(q.dueAt) + QA_PICK_MS;
function qaState(q) {
  if (q.status !== 'open') return q.status;
  const now = Date.now();
  if (now < ms(q.dueAt)) return 'open';
  if (!q.answerCount) return 'expired';
  return now < qaPickEnd(q) ? 'choosing' : 'auto';
}
const QA_BADGE = { done: [t("채택 완료"), 'done'], auto: [t("채택 완료"), 'done'], choosing: [t("채택 대기"), 'pick'], expired: [t("기한 종료"), 'off'], cancelled: [t("취소됨"), 'off'] };

async function qaEnsureWallet() {
  const ref = doc(db, 'wallets', me.uid);
  const s = await getDoc(ref);
  if (!s.exists()) await setDoc(ref, { points: 0, updatedAt: serverTimestamp() });
}
let qaAdminCache = null;
async function qaIsAdmin() {
  if (qaAdminCache === null) qaAdminCache = await getDoc(doc(db, 'admins', me.uid)).then((s) => s.exists(), () => false);
  return qaAdminCache;
}
// 답변 없이 기한이 지난 질문(또는 질문자가 취소) → 환급 (누가 열어 봐도 처리돼요)
const qaRefunding = new Set();
async function qaRefund(q, kind) {
  if (qaRefunding.has(q.id)) return; qaRefunding.add(q.id);
  try {
    const b = writeBatch(db);
    b.update(doc(db, 'qa', q.id), { status: kind, closedAt: serverTimestamp() });
    b.update(doc(db, 'wallets', q.uid), { points: increment(q.bounty), op: { t: 'refund', ref: q.id }, updatedAt: serverTimestamp() });
    await b.commit();
    return true;
  } catch (e) { console.warn('환급 실패', e); return false; } finally { qaRefunding.delete(q.id); }
}
// 채택 기간(기한 후 24시간)이 지나도 안 고르면 → 첫 답변자에게 자동 지급 (누가 열어 봐도 처리돼요)
async function qaAutoAward(q) {
  const first = q.answerers?.[0];
  if (!first || qaRefunding.has(q.id)) return; qaRefunding.add(q.id);
  try {
    const b = writeBatch(db);
    b.update(doc(db, 'qa', q.id), { status: 'done', acceptedUid: first, acceptedAt: serverTimestamp(), auto: true });
    b.update(doc(db, 'wallets', first), { points: increment(q.payout), op: { t: 'earn', ref: q.id }, updatedAt: serverTimestamp() });
    await b.commit();
  } catch (e) { console.warn('자동 채택 실패', e); } finally { qaRefunding.delete(q.id); }
}
function qaSettle(list) {
  list.forEach((q) => {
    if (q.status !== 'open' || !ms(q.dueAt)) return;
    const st = qaState(q);
    if (st === 'expired') qaRefund(q, 'expired'); else if (st === 'auto') qaAutoAward(q);
  });
}

function qaHeader(title, back, right) { return header({ back, title, right }); }
function qaScreen(id, title, back, right) {
  setTabs(null);
  const body = h('div', { class: 'scroll qa-body' });
  const scr = h('div', { class: `screen qa-screen qa-${id}` }, qaHeader(title, back, right), body);
  mount(scr);
  enableSwipeBack(scr, () => go(back, { replace: true, back: true }), back);
  return { scr, body };
}
function qaWalletChip(onUnsub) {
  const chip = h('a', { class: 'qa-chip-p', href: '#/app/solve/wallet' }, h('span', { class: 'qa-p-ic' }, 'P'), h('span', {}, '…'));
  if (!offTarget) onUnsub(onSnapshot(doc(db, 'wallets', me.uid), (s) => { chip.lastChild.textContent = fmtP(s.data()?.points); }, () => {}));
  return chip;
}

function viewQA(sub, id) {
  if (sub === 'new') return viewQANew();
  if (sub === 'wallet') return viewQAWallet();
  if (sub === 'admin') return viewQAAdmin();
  if (sub && id) return viewQADetail(id);
  return viewQAList();
}

// ── 목록 (당근마켓처럼) ─────────────────────────────────────────────
let qaFilter = 'all';
function viewQAList() {
  const unsubs = [];
  const { scr, body } = qaScreen('list', t("문제 풀이"), '#/apps', qaWalletChip((u) => unsubs.push(u)));
  const chips = h('div', { class: 'qa-filters mini-chips no-swipe-back' });
  const list = h('div', { class: 'qa-list' });
  const fab = h('a', { class: 'qa-fab', href: '#/app/solve/new' }, h('span', { class: 'qa-fab-plus' }, '+'), t("질문하기"));
  body.append(chips, list);
  scr.append(fab);
  const F = [['all', t("전체")], ['open', t("답변 받는 중")], ['mine', t("내 질문")], ['answered', t("내가 답변한")]];
  let all = [], mineAnswered = new Set(), loaded = false;
  const draw = () => {
    chips.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === qaFilter));
    let rows = all;
    if (qaFilter === 'open') rows = rows.filter((q) => qaState(q) === 'open');
    if (qaFilter === 'mine') rows = rows.filter((q) => q.uid === me.uid);
    if (qaFilter === 'answered') rows = rows.filter((q) => mineAnswered.has(q.id));
    if (!loaded) { list.replaceChildren(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' }))); return; }
    if (!rows.length) {
      list.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, qaFilter === 'mine' ? t("아직 올린 질문이 없어요") : t("질문이 없어요")),
        qaFilter === 'answered' ? t("다른 사람의 문제를 풀고 포인트를 받아 보세요.") : t("모르는 문제를 포인트를 걸고 물어보세요.")));
      return;
    }
    list.replaceChildren(...rows.map(qaRow));
  };
  for (const [k, l] of F) chips.append(h('button', { type: 'button', 'data-k': k, onclick: () => { qaFilter = k; draw(); } }, l));
  draw();
  if (offTarget) return () => {};
  qaEnsureWallet().catch(() => {});
  unsubs.push(onSnapshot(query(collection(db, 'qa'), orderBy('createdAt', 'desc'), limit(100)), (snap) => {
    all = snap.docs.map((d) => ({ id: d.id, ...d.data() })); loaded = true;
    qaSettle(all.filter((q) => q.uid === me.uid || q.answerers?.includes(me.uid)));
    draw();
  }, () => { loaded = true; all = []; draw(); }));
  // 내가 답변한 질문 (답변 문서 id = 내 uid)
  getDocs(query(collection(db, 'qa'), where('answerers', 'array-contains', me.uid), limit(100)))
    .then((s) => { mineAnswered = new Set(s.docs.map((d) => d.id)); draw(); }).catch(() => {});
  const tick = setInterval(draw, 30000);
  return () => { unsubs.forEach((u) => u()); clearInterval(tick); };
}
function qaRow(q) {
  const st = qaState(q);
  const badge = QA_BADGE[st];
  return h('a', { class: 'qa-row' + (st === 'open' ? '' : ' closed'), href: `#/app/solve/q/${q.id}` },
    q.image ? h('img', { class: 'qa-thumb', src: q.image, alt: '', loading: 'lazy' }) : h('div', { class: 'qa-thumb qa-thumb-e' }, qaSubEmoji(q.subject)),
    h('div', { class: 'qa-main' },
      h('div', { class: 'qa-title' }, q.title),
      h('div', { class: 'qa-meta' }, `${t(q.subject)} · ${relAgo(q.createdAt)}`, st === 'open' ? h('span', { class: 'qa-due' }, ` · ⏱ ${qaLeft(q.dueAt)}`) : st === 'choosing' ? h('span', { class: 'qa-due' }, t(" · 답변 마감")) : ''),
      h('div', { class: 'qa-price' }, badge ? h('span', { class: `qa-badge ${badge[1]}` }, badge[0]) : '', fmtP(q.bounty)),
      q.answerCount ? h('div', { class: 'qa-cnt' }, `💬 ${q.answerCount}`) : ''));
}

// ── 질문 올리기 ─────────────────────────────────────────────────────
function viewQANew() {
  const unsubs = [];
  const { body } = qaScreen('new', t("질문하기"), '#/app/solve');
  let subject = t("수학"), bounty = 1000, dueH = 24, image = '', points = null, busy = false;
  const subj = h('div', { class: 'mini-chips no-swipe-back' });
  const title = h('input', { class: 'field', maxlength: '80', placeholder: t("제목 (예: 이차방정식 근의 공식 문제)") });
  const text = h('textarea', { class: 'field qa-ta', rows: '6', maxlength: '2000', placeholder: t("어떤 부분이 어려운지 자세히 적어 주세요.\n문제 사진을 올리면 더 빨리 답을 받을 수 있어요.") });
  const pic = h('div', { class: 'qa-pic-slot' });
  const bIn = h('input', { class: 'field qa-bounty', inputmode: 'numeric', value: '1,000' });
  const bQuick = h('div', { class: 'mini-chips no-swipe-back' });
  const dues = h('div', { class: 'mini-chips no-swipe-back' });
  const info = h('div', { class: 'qa-info' });
  const submit = h('button', { class: 'btn primary block qa-submit', type: 'button' }, t("질문 올리기"));
  const drawPic = () => pic.replaceChildren(image
    ? h('div', { class: 'qa-pic' }, h('img', { src: image, alt: '' }), h('button', { class: 'qa-pic-x', type: 'button', 'aria-label': t("사진 빼기"), onclick: () => { image = ''; drawPic(); } }, '✕'))
    : h('button', { class: 'qa-pic-add', type: 'button', onclick: async () => {
      const f = await pickImage(); if (!f) return;
      try { image = (await compressImage(f, 1280, 600_000)).url; drawPic(); } catch { toast(t("사진을 넣지 못했어요")); }
    } }, h('span', {}, '📷'), h('span', {}, t("문제 사진"))));
  const valid = () => {
    const errs = [];
    if (!title.value.trim()) errs.push(t("제목"));
    if (!(bounty >= QA_MIN && bounty <= QA_MAX && bounty % 10 === 0)) errs.push(t("포인트"));
    return errs;
  };
  const draw = () => {
    subj.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === subject));
    dues.querySelectorAll('button').forEach((b) => b.classList.toggle('on', +b.dataset.k === dueH));
    const lack = points != null && bounty > points;
    info.replaceChildren(
      h('div', {}, h('span', {}, t("내 포인트")), h('b', {}, points == null ? '…' : fmtP(points))),
      h('div', {}, h('span', {}, t("채택 시 답변자가 받는 포인트")), h('b', { class: 'g' }, fmtP(qaPayout(bounty - (bounty % 10))))),
      h('div', { class: 'qa-info-s' }, tt("수수료 10%가 빠져요. 기한({0})까지 답변이 없으면 {1}가 다시 돌아와요. 답변이 있으면 기한 후 24시간 안에 채택해 주세요. 그때까지 안 고르면 첫 답변자에게 자동으로 지급돼요.", QA_DUE.find(([x]) => x === dueH)[1], fmtP(bounty))),
      lack ? h('div', { class: 'qa-info-warn' }, t("포인트가 모자라요. "), h('a', { href: '#/app/solve/wallet' }, t("충전하러 가기 ›"))) : '');
    submit.disabled = busy || lack || valid().length > 0;
  };
  for (const [n, e] of QA_SUBJECTS) subj.append(h('button', { type: 'button', 'data-k': n, onclick: () => { subject = n; draw(); } }, `${e} ${t(n)}`)); // 과목 값은 한국어로 저장, 화면만 번역
  for (const [hh, l] of QA_DUE) dues.append(h('button', { type: 'button', 'data-k': hh, onclick: () => { dueH = hh; draw(); } }, l));
  for (const v of [500, 1000, 3000, 5000]) bQuick.append(h('button', { type: 'button', onclick: () => { bounty = v; bIn.value = v.toLocaleString(LOCALE); draw(); } }, fmtP(v)));
  bIn.addEventListener('input', () => { const v = parseInt(bIn.value.replace(/[^0-9]/g, ''), 10) || 0; bounty = Math.min(QA_MAX, v); bIn.value = v ? bounty.toLocaleString(LOCALE) : ''; draw(); });
  bIn.addEventListener('blur', () => { if (bounty % 10) { bounty -= bounty % 10; bIn.value = bounty.toLocaleString(LOCALE); draw(); } });
  title.addEventListener('input', draw);
  submit.addEventListener('click', async () => {
    if (submit.disabled) return;
    if (!confirm(tt("{0}를 걸고 질문을 올릴까요?\n기한: {1}", fmtP(bounty), QA_DUE.find(([x]) => x === dueH)[1]))) return;
    busy = true; draw(); submit.textContent = t("올리는 중...");
    try {
      await qaEnsureWallet();
      const ref = doc(collection(db, 'qa'));
      const b = writeBatch(db);
      b.set(ref, { uid: me.uid, title: title.value.trim(), body: text.value.trim(), image, subject, bounty, payout: qaPayout(bounty),
        dueAt: new Date(Date.now() + dueH * 3600e3), status: 'open', answerCount: 0, answerers: [], createdAt: serverTimestamp() });
      b.update(doc(db, 'wallets', me.uid), { points: increment(-bounty), op: { t: 'ask', ref: ref.id }, updatedAt: serverTimestamp() });
      await b.commit();
      toast(t("질문을 올렸어요"));
      go(`#/app/solve/q/${ref.id}`, { replace: true });
    } catch (e) {
      console.warn(e); toast(t("질문을 올리지 못했어요. 포인트를 확인해 주세요."));
      busy = false; submit.textContent = t("질문 올리기"); draw();
    }
  });
  body.append(
    h('div', { class: 'label' }, t("과목")), subj,
    h('div', { class: 'label' }, t("문제")), title, h('div', { style: 'height:8px' }), text, pic,
    h('div', { class: 'label' }, t("걸 포인트 (100P ~ 100,000P)")), h('div', { class: 'qa-bounty-row' }, bIn, h('span', {}, 'P')), bQuick,
    h('div', { class: 'label' }, t("답변 기한")), dues,
    info, submit);
  drawPic(); draw();
  if (!offTarget) unsubs.push(onSnapshot(doc(db, 'wallets', me.uid), (s) => { points = s.data()?.points ?? 0; draw(); }, () => {}));
  return () => unsubs.forEach((u) => u());
}

// ── 질문 보기 · 답변 · 채택 ─────────────────────────────────────────
function viewQADetail(qid) {
  const unsubs = [];
  const { scr, body } = qaScreen('detail', t("문제 풀이"), '#/app/solve');
  const bar = h('div', { class: 'qa-bar' });
  scr.append(bar);
  let q = null, answers = [], users = new Map();
  const userOf = (uid) => users.get(uid) || { uid, username: '…' };
  const loadUsers = async (uids) => {
    const need = uids.filter((u) => !users.has(u));
    if (!need.length) return;
    (await getUsers(need)).forEach((u, i) => users.set(need[i], u));
    draw();
  };
  function draw() {
    if (!q) return;
    const st = qaState(q), asker = userOf(q.uid), mine = q.uid === me.uid;
    const myAns = answers.find((a) => a.uid === me.uid);
    const canAccept = mine && (st === 'open' || st === 'choosing');
    body.replaceChildren(
      h('a', { class: 'qa-asker', href: `#/u/${q.uid}` }, avatar(asker, 40),
        h('div', { class: 'main' }, h('div', { class: 'l1' }, asker.username), h('div', { class: 'l2' }, `${qaSubEmoji(q.subject)} ${t(q.subject)} · ${relAgo(q.createdAt)}`))),
      h('div', { class: 'qa-d-title' }, q.title),
      h('div', { class: 'qa-d-tags' },
        h('span', { class: 'qa-tag p' }, fmtP(q.bounty)),
        st === 'open' ? h('span', { class: 'qa-tag due' }, `⏱ ${qaLeft(q.dueAt)}`) : h('span', { class: `qa-tag ${QA_BADGE[st][1]}` }, QA_BADGE[st][0]),
        st === 'choosing' ? h('span', { class: 'qa-tag due' }, tt("채택 기간 {0}", qaLeft(qaPickEnd(q)))) : ''),
      q.body ? h('div', { class: 'qa-d-body' }, q.body) : '',
      q.image ? h('img', { class: 'qa-d-img', src: q.image, alt: t("문제 사진"), onclick: () => showLightbox(q.image, q.createdAt) }) : '',
      st === 'expired' || st === 'cancelled' ? h('div', { class: 'qa-note' }, mine ? tt("답변이 없어 {0}를 돌려받았어요.", fmtP(q.bounty)) : t("답변 없이 기한이 끝나 질문자에게 포인트가 돌아갔어요.")) : '',
      st === 'choosing' ? h('div', { class: 'qa-note pick' }, mine
        ? tt("답변 기한이 끝났어요. {0} 안에 채택해 주세요. 안 고르면 첫 답변자에게 자동으로 지급돼요.", qaLeftShort(qaPickEnd(q)))
        : t("답변 기한이 끝나 질문자가 채택하는 중이에요. 24시간 안에 안 고르면 첫 답변자에게 자동으로 지급돼요.")) : '',
      h('div', { class: 'qa-ans-h' }, tt("답변 {0}", answers.length)),
      ...(answers.length ? answers.map((a) => {
        const u = userOf(a.uid), acc = q.acceptedUid === a.uid;
        return h('div', { class: 'qa-ans' + (acc ? ' acc' : '') },
          acc ? h('div', { class: 'qa-acc' }, tt("✅ {0} · {1} 지급", q.auto ? t("자동 채택된 답변 (첫 답변)") : t("채택된 답변"), fmtP(q.payout))) : '',
          h('a', { class: 'qa-ans-u', href: `#/u/${a.uid}` }, avatar(u, 32), h('b', {}, u.username), h('span', {}, relAgo(a.createdAt))),
          h('div', { class: 'qa-ans-t' }, a.text),
          a.image ? h('img', { class: 'qa-d-img', src: a.image, alt: t("답변 사진"), onclick: () => showLightbox(a.image, a.createdAt) }) : '',
          canAccept ? h('button', { class: 'btn primary qa-accept', onclick: () => accept(a) }, t("이 답변 채택하기")) : '');
      }) : [h('div', { class: 'qa-ans-empty' }, st === 'open' ? t("아직 답변이 없어요. 첫 번째로 풀어 보세요!") : t("답변이 없었어요."))]));
    // 아래 고정 막대 (당근마켓처럼: 왼쪽 가격, 오른쪽 버튼)
    const price = h('div', { class: 'qa-bar-p' }, h('b', {}, fmtP(q.bounty)), h('span', {}, tt("채택 시 {0} 지급", fmtP(q.payout))));
    let btn = '';
    if (mine && st === 'open' && !q.answerCount) btn = h('button', { class: 'btn qa-bar-b ghost', onclick: cancel }, t("취소하고 환급"));
    else if (mine && (st === 'open' || st === 'choosing')) btn = h('div', { class: 'qa-bar-s' }, t("마음에 드는 답변을 채택해 주세요"));
    else if (!mine && st === 'open' && !myAns) btn = h('button', { class: 'btn primary qa-bar-b', onclick: answerSheet }, t("답변하기"));
    else if (myAns) btn = h('div', { class: 'qa-bar-s' }, q.acceptedUid === me.uid ? t("🎉 내 답변이 채택됐어요") : st === 'choosing' ? t("채택을 기다리는 중이에요") : t("답변을 보냈어요"));
    else if (!mine && st === 'choosing') btn = h('div', { class: 'qa-bar-s off' }, t("답변 마감"));
    bar.replaceChildren(price, btn);
  }
  async function accept(a) {
    if (!confirm(tt("이 답변을 채택할까요?\n답변자에게 {0}가 지급되고, 되돌릴 수 없어요.", fmtP(q.payout)))) return;
    try {
      const b = writeBatch(db);
      b.update(doc(db, 'qa', qid), { status: 'done', acceptedUid: a.uid, acceptedAt: serverTimestamp() });
      b.update(doc(db, 'wallets', a.uid), { points: increment(q.payout), op: { t: 'earn', ref: qid }, updatedAt: serverTimestamp() });
      await b.commit();
      toast(t("답변을 채택했어요"));
    } catch (e) { console.warn(e); toast(['open', 'choosing'].includes(qaState(q)) ? t("채택하지 못했어요") : t("채택 기간이 지나 채택할 수 없어요")); }
  }
  async function cancel() {
    if (!confirm(tt("질문을 취소할까요?\n{0}가 다시 돌아와요.", fmtP(q.bounty)))) return;
    if (await qaRefund(q, 'cancelled')) toast(t("취소하고 포인트를 돌려받았어요")); else toast(t("취소하지 못했어요"));
  }
  function answerSheet() {
    if (document.querySelector('.qa-sheet-back')) return;
    let image = '', busy = false;
    const back = h('div', { class: 'sheet-back fixed qa-sheet-back' });
    const close = () => back.remove();
    back.addEventListener('click', (e) => { if (e.target === back && !busy) close(); });
    const ta = h('textarea', { class: 'field qa-ta', rows: '6', maxlength: '3000', placeholder: t("풀이 과정을 차근차근 적어 주세요.") });
    const pic = h('div', { class: 'qa-pic-slot' });
    const send = h('button', { class: 'btn primary block', disabled: true }, t("답변 보내기"));
    const drawPic = () => pic.replaceChildren(image
      ? h('div', { class: 'qa-pic' }, h('img', { src: image, alt: '' }), h('button', { class: 'qa-pic-x', type: 'button', onclick: () => { image = ''; drawPic(); upd(); } }, '✕'))
      : h('button', { class: 'qa-pic-add', type: 'button', onclick: async () => {
        const f = await pickImage(); if (!f) return;
        try { image = (await compressImage(f, 1280, 600_000)).url; drawPic(); upd(); } catch { toast(t("사진을 넣지 못했어요")); }
      } }, h('span', {}, '📷'), h('span', {}, t("풀이 사진"))));
    const upd = () => { send.disabled = busy || !(ta.value.trim() || image); };
    ta.addEventListener('input', upd);
    send.addEventListener('click', async () => {
      if (send.disabled) return;
      busy = true; upd(); send.textContent = t("보내는 중...");
      try {
        await qaEnsureWallet();
        const b = writeBatch(db);
        b.set(doc(db, 'qa', qid, 'answers', me.uid), { uid: me.uid, text: ta.value.trim(), image, createdAt: serverTimestamp() });
        b.update(doc(db, 'qa', qid), { answerCount: increment(1), answerers: arrayUnion(me.uid) });
        await b.commit();
        close(); toast(t("답변을 보냈어요"));
      } catch (e) { console.warn(e); toast(qaState(q) === 'open' ? t("답변을 보내지 못했어요") : t("기한이 끝나 답변할 수 없어요")); busy = false; send.textContent = t("답변 보내기"); upd(); }
    });
    back.append(h('div', { class: 'sheet qa-sheet' },
      h('div', { class: 'qa-sheet-t' }, t("답변하기")),
      h('div', { class: 'qa-sheet-s' }, tt("채택되면 {0}를 받아요 · {1}", fmtP(q.payout), qaLeft(q.dueAt))),
      ta, pic, h('div', { style: 'height:12px' }), send));
    drawPic();
    document.body.append(back);
    setTimeout(() => ta.focus(), 50);
  }
  body.append(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' })));
  if (offTarget) return () => {};
  unsubs.push(onSnapshot(doc(db, 'qa', qid), (s) => {
    if (!s.exists()) { body.replaceChildren(h('div', { class: 'empty' }, t("없어진 질문이에요."))); bar.replaceChildren(); return; }
    q = { id: s.id, ...s.data() };
    qaSettle([q]);
    loadUsers([q.uid]); draw();
  }, () => body.replaceChildren(h('div', { class: 'empty' }, t("질문을 불러오지 못했어요.")))));
  unsubs.push(onSnapshot(query(collection(db, 'qa', qid, 'answers'), orderBy('createdAt', 'asc')), (s) => {
    answers = s.docs.map((d) => ({ id: d.id, ...d.data() }));
    loadUsers(answers.map((a) => a.uid)); draw();
  }, () => {}));
  // 기한 카운트다운 + 기한이 끝나는 순간 환급
  const tick = setInterval(() => { if (q) qaSettle([q]); draw(); }, 20000);
  return () => { unsubs.forEach((u) => u()); clearInterval(tick); document.querySelector('.qa-sheet-back')?.remove(); };
}

// ── 내 포인트: 충전 · 교환 · 내역 ───────────────────────────────────
let qaWalletTab = 'exchange';
function viewQAWallet() {
  const unsubs = [];
  const { body } = qaScreen('wallet', t("내 포인트"), '#/app/solve');
  let points = null;
  const bal = h('div', { class: 'qa-bal-v' }, '…');
  const adminLink = h('div', {});
  const seg = h('div', { class: 'mini-seg' });
  const pane = h('div', {});
  body.append(
    h('div', { class: 'qa-bal' }, h('div', { class: 'qa-bal-l' }, t("내 포인트")), bal, h('div', { class: 'qa-bal-s' }, t("1P = 1원 · 문제를 풀어 받은 포인트는 기프티콘으로 바꿀 수 있어요"))),
    adminLink, seg, pane);
  const tabs = [['charge', t("충전")], ['exchange', t("교환")], ['history', t("내역")]];
  let paneStop = null;
  const show = (k) => {
    qaWalletTab = k; paneStop?.(); paneStop = null;
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === k));
    pane.replaceChildren();
    if (k === 'charge') qaChargePane(pane);
    else if (k === 'exchange') paneStop = qaExchangePane(pane, () => points);
    else paneStop = qaHistoryPane(pane);
  };
  for (const [k, l] of tabs) seg.append(h('button', { type: 'button', 'data-k': k, onclick: () => show(k) }, l));
  show(qaWalletTab);
  if (offTarget) return () => {};
  qaEnsureWallet().catch(() => {});
  unsubs.push(onSnapshot(doc(db, 'wallets', me.uid), (s) => { points = s.data()?.points ?? 0; bal.textContent = fmtP(points); }, () => {}));
  qaIsAdmin().then((ok) => { if (ok) adminLink.replaceChildren(h('a', { class: 'qa-admin-link', href: '#/app/solve/admin' }, t("🛠 관리자: 교환 신청 처리 · 포인트 지급 ›"))); });
  return () => { unsubs.forEach((u) => u()); paneStop?.(); };
}
function qaChargePane(pane) {
  pane.append(h('div', { class: 'mini-card' },
    h('div', { class: 'mini-card-t' }, t("포인트 충전")),
    QA_CHARGE.map((p) => h('button', { class: 'qa-buy', type: 'button', onclick: () => toast(t("결제 기능은 곧 열려요. 조금만 기다려 주세요!")) },
      h('span', { class: 'qa-p-ic big' }, 'P'), h('b', {}, fmtP(p)), h('span', { class: 'qa-buy-w' }, tt("{0}원", p.toLocaleString(LOCALE)))))),
  h('div', { class: 'mini-foot' }, t("결제(충전)는 준비 중이에요. 열리면 여기서 바로 충전할 수 있어요.")));
}
function qaExchangePane(pane, getPoints) {
  let alive = true;
  const mine = h('div', {});
  pane.append(h('div', { class: 'qa-items' }, QA_ITEMS.map((it) => h('button', { class: 'qa-item', type: 'button', onclick: () => request(it) },
    h('div', { class: 'qa-item-e' }, it.emoji), h('div', { class: 'qa-item-n' }, it.name), h('div', { class: 'qa-item-p' }, fmtP(it.cost))))),
  h('div', { class: 'mini-foot' }, t("교환을 신청하면 포인트가 바로 빠지고, 확인 후 기프티콘을 이 화면으로 보내 드려요. (보통 1~2일)")),
  mine);
  async function request(it) {
    const p = getPoints();
    if (p != null && p < it.cost) { toast(tt("포인트가 {0} 모자라요", fmtP(it.cost - p))); return; }
    if (!confirm(tt("{0}(으)로 교환할까요?\n{1}가 빠져요.", it.name, fmtP(it.cost)))) return;
    try {
      const ref = doc(collection(db, 'exchanges'));
      const b = writeBatch(db);
      b.set(ref, { uid: me.uid, item: it.id, cost: it.cost, status: 'requested', createdAt: serverTimestamp() });
      b.update(doc(db, 'wallets', me.uid), { points: increment(-it.cost), op: { t: 'exchange', ref: ref.id }, updatedAt: serverTimestamp() });
      await b.commit();
      toast(t("교환을 신청했어요"));
    } catch (e) { console.warn(e); toast(t("신청하지 못했어요. 포인트를 확인해 주세요.")); }
  }
  const unsub = onSnapshot(query(collection(db, 'exchanges'), where('uid', '==', me.uid), limit(50)), (s) => {
    if (!alive) return;
    const rows = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
    mine.replaceChildren(rows.length ? h('div', { class: 'mini-card' }, h('div', { class: 'mini-card-t' }, t("교환 신청 내역")), rows.map((x) => {
      const it = QA_ITEMS.find((i) => i.id === x.item) || { name: x.item, emoji: '🎁' };
      const st = { requested: [t("처리 중"), 'due'], sent: [t("전달 완료"), 'done'], rejected: [t("거절·환급됨"), 'off'] }[x.status] || ['', ''];
      return h('div', { class: 'qa-ex' },
        h('div', { class: 'qa-ex-top' }, h('span', {}, `${it.emoji} ${it.name}`), h('span', { class: `qa-tag ${st[1]}` }, st[0])),
        h('div', { class: 'qa-ex-s' }, `${fmtP(x.cost)} · ${relAgo(x.createdAt)}`),
        x.note ? h('div', { class: 'qa-ex-note' }, h('div', {}, x.note), h('button', { class: 'btn sm', onclick: () => copyText(x.note) }, t("복사"))) : '');
    })) : '');
  }, () => {});
  return () => { alive = false; unsub(); };
}
function qaHistoryPane(pane) {
  let alive = true;
  const box = h('div', { class: 'mini-card' }, h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' })));
  pane.append(box);
  const Q = (c, ...w) => getDocs(query(collection(db, c), ...w, limit(100))).then((s) => s.docs.map((d) => ({ id: d.id, ...d.data() }))).catch(() => []);
  Promise.all([Q('qa', where('uid', '==', me.uid)), Q('qa', where('acceptedUid', '==', me.uid)), Q('exchanges', where('uid', '==', me.uid)), Q('grants', where('to', '==', me.uid))])
    .then(([asked, earned, ex, grants]) => {
      if (!alive) return;
      const L = [];
      asked.forEach((q) => {
        L.push({ t: ms(q.createdAt), d: -q.bounty, l: tt("질문 등록 · {0}", q.title) });
        if (q.status === 'expired' || q.status === 'cancelled') L.push({ t: ms(q.closedAt) || ms(q.dueAt), d: q.bounty, l: tt("{0} 환급 · {1}", q.status === 'cancelled' ? t("질문 취소") : t("기한 종료"), q.title) });
      });
      earned.forEach((q) => L.push({ t: ms(q.acceptedAt), d: q.payout, l: `${q.auto ? t("자동 채택") : t("답변 채택")} · ${q.title}` }));
      ex.forEach((x) => {
        const it = QA_ITEMS.find((i) => i.id === x.item);
        L.push({ t: ms(x.createdAt), d: -x.cost, l: tt("교환 · {0}", it?.name || x.item) });
        if (x.status === 'rejected') L.push({ t: ms(x.doneAt), d: x.cost, l: tt("교환 거절 환급 · {0}", it?.name || x.item) });
      });
      grants.forEach((g) => L.push({ t: ms(g.at), d: g.amount, l: tt("지급 · {0}", g.memo || t("관리자 지급")) }));
      L.sort((a, b) => b.t - a.t);
      box.replaceChildren(h('div', { class: 'mini-card-t' }, t("포인트 내역")), ...(L.length ? L.map((r) => h('div', { class: 'qa-hist' },
        h('div', { class: 'main' }, h('div', { class: 'l1' }, r.l), h('div', { class: 'l2' }, r.t ? new Date(r.t).toLocaleString(LOCALE, { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')),
        h('b', { class: r.d > 0 ? 'plus' : 'minus' }, `${r.d > 0 ? '+' : ''}${fmtP(r.d)}`))) : [h('div', { class: 'qa-ans-empty' }, t("아직 내역이 없어요."))]));
    });
  return () => { alive = false; };
}

// ── 관리자: 교환 처리 · 포인트 지급 ─────────────────────────────────
function viewQAAdmin() {
  const { body } = qaScreen('admin', t("관리"), '#/app/solve/wallet');
  if (offTarget) return () => {};
  let unsub = null;
  qaIsAdmin().then((ok) => {
    if (!ok) { body.replaceChildren(h('div', { class: 'empty' }, t("관리자만 볼 수 있어요."))); return; }
    const reqs = h('div', { class: 'mini-card' });
    const who = h('input', { class: 'field', placeholder: t("받을 사람 아이디"), autocapitalize: 'none' });
    const amt = h('input', { class: 'field', inputmode: 'numeric', placeholder: t("지급할 포인트 (빼려면 -)") });
    const memo = h('input', { class: 'field', placeholder: t("메모 (예: 이벤트 지급)"), maxlength: '40' });
    const give = h('button', { class: 'btn primary block' }, t("포인트 지급"));
    give.addEventListener('click', async () => {
      const name = who.value.trim().toLowerCase(), n = parseInt(amt.value.replace(/[^0-9-]/g, ''), 10);
      if (!name || !n) { toast(t("아이디와 포인트를 넣어 주세요")); return; }
      const u = await getDoc(doc(db, 'usernames', name)).catch(() => null);
      const to = u?.data()?.uid;
      if (!to) { toast(t("그런 아이디가 없어요")); return; }
      if (!confirm(tt("@{0} 에게 {1}를 지급할까요?", name, fmtP(n)))) return;
      try {
        const w = await getDoc(doc(db, 'wallets', to));
        const g = doc(collection(db, 'grants'));
        const b = writeBatch(db);
        if (w.exists()) b.update(w.ref, { points: increment(n), op: { t: 'grant', ref: g.id }, updatedAt: serverTimestamp() });
        else b.set(w.ref, { points: n, op: { t: 'grant', ref: g.id }, updatedAt: serverTimestamp() });
        b.set(g, { to, amount: n, memo: memo.value.trim(), by: me.uid, at: serverTimestamp() });
        await b.commit();
        toast(t("지급했어요")); amt.value = ''; memo.value = '';
      } catch (e) { console.warn(e); toast(t("지급하지 못했어요 (잔액이 0보다 작아질 수 없어요)")); }
    });
    body.replaceChildren(h('div', { class: 'section-title', style: 'padding:6px 0 0' }, t("교환 신청")), reqs,
      h('div', { class: 'section-title', style: 'padding:22px 0 0' }, t("포인트 지급")), h('div', { class: 'mini-card qa-grant' }, who, amt, memo, give));
    unsub = onSnapshot(query(collection(db, 'exchanges'), where('status', '==', 'requested'), limit(100)), async (s) => {
      const rows = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
      if (!rows.length) { reqs.replaceChildren(h('div', { class: 'qa-ans-empty' }, t("처리할 신청이 없어요."))); return; }
      const us = await getUsers(rows.map((r) => r.uid));
      reqs.replaceChildren(...rows.map((x, i) => {
        const it = QA_ITEMS.find((t) => t.id === x.item) || { name: x.item, emoji: '🎁' };
        const note = h('textarea', { class: 'field', rows: '2', placeholder: t("전달 내용 (쿠폰 번호, 사용처 등)") });
        const sendB = h('button', { class: 'btn primary' }, t("전달 완료"));
        const rejB = h('button', { class: 'btn' }, t("거절·환급"));
        sendB.onclick = async () => {
          if (!note.value.trim()) { toast(t("전달 내용을 넣어 주세요")); return; }
          try { await updateDoc(doc(db, 'exchanges', x.id), { status: 'sent', note: note.value.trim(), doneAt: serverTimestamp() }); toast(t("전달했어요")); } catch { toast(t("처리하지 못했어요")); }
        };
        rejB.onclick = async () => {
          if (!confirm(t("거절하고 포인트를 돌려줄까요?"))) return;
          try {
            const b = writeBatch(db);
            b.update(doc(db, 'exchanges', x.id), { status: 'rejected', doneAt: serverTimestamp() });
            b.update(doc(db, 'wallets', x.uid), { points: increment(x.cost), op: { t: 'exrefund', ref: x.id }, updatedAt: serverTimestamp() });
            await b.commit(); toast(t("거절하고 환급했어요"));
          } catch { toast(t("처리하지 못했어요")); }
        };
        return h('div', { class: 'qa-ex' },
          h('div', { class: 'qa-ex-top' }, h('span', {}, `${it.emoji} ${it.name}`), h('b', {}, fmtP(x.cost))),
          h('div', { class: 'qa-ex-s' }, `@${us[i]?.username || x.uid} · ${relAgo(x.createdAt)}`),
          note, h('div', { class: 'dutch-btns', style: 'margin-top:8px' }, rejB, sendB));
      }));
    }, () => reqs.replaceChildren(h('div', { class: 'qa-ans-empty' }, t("불러오지 못했어요 (규칙을 확인해 주세요)."))));
  });
  return () => unsub?.();
}

// ---------------------------------------------------------------------
//  ⑥ 알림 (팔로우 요청)
// ---------------------------------------------------------------------
// 화면을 오른쪽으로 밀면 뒤로 가기 (손가락을 따라 화면이 밀려나고, 충분히 밀면 이전 화면으로)
// 고른 칸을 가운데로. scrollIntoView 는 아직 옆에서 들어오는 중인 화면까지 통째로 끌어당겨서, 그 줄만 직접 움직여요
function centerChip(strip) {
  const on = strip.querySelector('.on'); if (!on) return;
  const a = on.getBoundingClientRect(), b = strip.getBoundingClientRect();
  strip.scrollLeft += a.left - b.left - (b.width - a.width) / 2;
}
// 밀어서 뒤로 갈 때 뒤에 보여 줄 이전 화면. 지나온 화면을 몇 개만 기억해 둬요 (보기만 하는 그림이라 눌리지 않아요)
const pageSnaps = new Map(); // 주소 → { el, scrolls }
let shownHash = '';
function keepPageSnap(hash, el) {
  if (!hash || !el || tabOfHash(hash) || /^#\/c\//.test(hash)) return;
  pageSnaps.delete(hash);
  pageSnaps.set(hash, { el, scrolls: [...el.querySelectorAll('.scroll')].map((e) => [e, e.scrollTop]) });
  while (pageSnaps.size > 3) pageSnaps.delete(pageSnaps.keys().next().value);
}
function backUnder(to) {
  const g = h('div', { class: 'push-ghost back-under', 'aria-hidden': 'true' });
  const tab = tabOfHash(to), snap = pageSnaps.get(to);
  let scrolls = [];
  if (tab) {
    const lv = tabLive.get(tab), c = snapClone(tab);
    c.style.transform = 'none'; c.style.transition = 'none'; if (tab === 'map') c.style.background = MAP_SKY; g.append(c);
    if (lv) scrolls = [...c.querySelectorAll('.scroll')].map((e, i) => [e, lv.scrolls[i]?.[1] || 0]);
  } else if (snap && !snap.el.isConnected) { resetSlide(snap.el); snap.el.classList.remove('swiping-back', 'push-shadow'); g.append(snap.el); scrolls = snap.scrolls; }
  return { g, scrolls };
}
function enableSwipeBack(screen, onBack, to, { edge = false } = {}) { // edge: 왼쪽 끝에서 시작한 밀기만 (채팅방의 답장 밀기와 겹치지 않게)
  screen.classList.add('own-swipe-back');
  let under = null, bgSet = false;
  const setUnder = (x, tr) => { if (!under) return; const k = Math.min(1, x / W()); under.style.transition = tr || 'none'; under.style.transform = `translate3d(${(-28 * (1 - k)).toFixed(2)}%,0,0)`; under.style.opacity = (0.55 + 0.45 * k).toFixed(3); };
  const showUnder = () => {
    if (!to || under || !screen.parentNode || screen.parentNode.id !== 'view' || isSplit()) return;
    const u = backUnder(typeof to === 'function' ? to() : to); under = u.g; screen.parentNode.append(under);
    u.scrolls.forEach(([e, tp]) => { e.scrollTop = tp; });
    if (getComputedStyle(screen).backgroundColor === 'rgba(0, 0, 0, 0)') { screen.style.background = 'var(--bg)'; bgSet = true; }
    setUnder(0);
  };
  const hideUnder = () => { under?.remove(); under = null; if (bgSet) { screen.style.background = ''; bgSet = false; } };
  let sx = 0, sy = 0, st = 0, mode = null, dx = 0;
  const skip = (t) => t.closest?.('input, textarea, select, [contenteditable], .no-swipe-back, .story-tray, .sheet');
  const W = () => screen.getBoundingClientRect().width || innerWidth;
  screen.addEventListener('touchstart', (e) => {
    mode = null; dx = 0;
    if (e.touches.length !== 1 || (edge ? e.touches[0].clientX >= 36 || e.target.closest?.('input, textarea') : skip(e.target))) { mode = 'off'; return; }
    const t = e.touches[0]; sx = t.clientX; sy = t.clientY; st = performance.now();
  }, { passive: true });
  screen.addEventListener('touchmove', (e) => {
    if (mode === 'off') return;
    const t = e.touches[0], mx = t.clientX - sx, my = t.clientY - sy;
    if (mode === null) {
      if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
      if (mx > 0 && Math.abs(mx) > Math.abs(my) * 1.3) { mode = 'back'; sx = t.clientX; screen.classList.add('swiping-back'); showUnder(); }
      else { mode = 'off'; return; }
    }
    if (e.cancelable) e.preventDefault();
    dx = Math.max(0, t.clientX - sx);
    screen.style.transition = 'none';
    screen.style.transform = `translate3d(${dx}px,0,0)`;
    setUnder(dx);
  }, { passive: false });
  const end = () => {
    if (mode !== 'back') { mode = null; return; }
    mode = null;
    const v = dx / Math.max(1, performance.now() - st);
    const ease = 'transform .28s cubic-bezier(.16,.84,.24,1)', soft = 'transform .44s var(--ios)';
    if (dx > W() * 0.3 || (v > 0.45 && dx > 40)) {
      screen.style.transition = ease; screen.style.transform = `translate3d(${W()}px,0,0)`; setUnder(W(), ease + ', opacity .24s ease');
      if (navigator.vibrate) navigator.vibrate(8);
      setTimeout(onBack, 285);
    } else {
      screen.style.transition = soft; screen.style.transform = ''; setUnder(0, soft + ', opacity .3s ease');
      setTimeout(() => { screen.classList.remove('swiping-back'); screen.style.transition = ''; hideUnder(); }, 460);
    }
  };
  screen.addEventListener('touchend', end);
  screen.addEventListener('touchcancel', end);
}

// ── 내 활동에 대한 반응 알림 ───────────────────────────────────────────
//  notifs/{받는 사람}/items/{id} = { from, type, ref, cid?, text, at }
//  type: like(엽서 좋아요) · reply(엽서 답장) · story_like(스토리 하트) · story_vote(스토리 투표)  (디엠 공감은 알림에 넣지 않아요)
//  같은 사람의 같은 반응은 한 개만 (취소하면 알림도 지워져요)
let postNotifs = [], postNotifsLoaded = false;
async function notifyPost(n) {
  if (location.hash.startsWith('#/activity') || document.hidden || inFocus()) return;
  const u = await getUser(n.from);
  if (!u || u.missing) return;
  showInAppBanner({ av: avatar(u, 40), title: n.type === 'new_pin' ? 'mufpin' : n.type === 'new_post' ? t("새 엽서") : n.type.startsWith('story') ? t("스토리 반응") : t("엽서 반응"), body: `${u.username}${postNotifText(n)}`, onTap: () => (n.type === 'new_pin' ? openPin(n.ref, n.cf) : go(postNotifHref(n))) });
}
const notifDoc = (owner, nid) => doc(db, 'notifs', owner, 'items', nid);
function sendNotif(owner, type, ref, { nid = '', text = '' } = {}) {
  if (!owner || !me || owner === me.uid) return;
  const data = { from: me.uid, type, ref: String(ref).slice(0, 100), text: String(text || '').slice(0, 120), at: serverTimestamp() };
  setDoc(nid ? notifDoc(owner, nid) : doc(collection(db, 'notifs', owner, 'items')), data).catch((e) => console.warn('알림', e));
}
function dropNotif(owner, nid) { if (!owner || !me || owner === me.uid) return; deleteDoc(notifDoc(owner, nid)).catch(() => {}); }
// 알림 목록 = 내 활동에 대한 반응 + 팔로잉의 새 엽서·새 머핀 (최신순)
const allPostNotifs = () => [...postNotifs, ...followPosts, ...followPins].sort((a, b) => ms(b.at) - ms(a.at));
const unseenPostNotifs = () => { const seen = getActivitySeen(); return allPostNotifs().filter((n) => ms(n.at) > seen); };
function postNotifText(n) {
  switch (n.type) {
    case 'new_post': return tt("님이 새 엽서를 올렸어요{0}", n.text ? `: “${n.text}”` : '.');
    case 'new_pin': return t("님이 새 머핀을 올렸어요");
    case 'like': return t("님이 회원님의 엽서를 좋아해요.");
    case 'reply': return tt("님이 회원님의 엽서에 답장했어요: “{0}”", n.text);
    case 'story_like': return t("님이 회원님의 스토리를 좋아해요.");
    case 'story_vote': return tt("님이 회원님의 스토리 투표에 참여했어요{0}.", n.text ? `: ${tAuto(n.text)}` : '');
    default: return t("님이 반응했어요.");
  }
}
const postNotifHref = (n) => (n.type === 'new_pin' ? `#/pin/${n.cf ? 'cf' : 'all'}/${n.ref}` : n.type === 'like' || n.type === 'reply' || n.type === 'new_post' ? `#/t/${n.ref}` : '#/u/me');

// ── 팔로우한 사람의 새 머핀 알림 ─────────────────────────────────────────
//  엽서와 같은 방식: 최근 3일 안의 핀을 지켜보다가 팔로잉이 올린 것만 골라요.
//  친한 친구 핀은 나를 볼 수 있게 한 것만 서버가 내려줘요. 핀을 지우면 알림도 사라져요.
const MUFPIN_MARK = '<svg viewBox="224 10 62 72"><path d="M238.1 42L270.1 42C268.6 55 263.1 67 256.3 77Q254.1 79.4 251.9 77C245.1 67 239.6 55 238.1 42Z" fill="#ffe6b8" stroke="#3b1c12" stroke-width="3.6" stroke-linejoin="round"/><path d="M246.1 52L249.1 61M254.1 52L254.1 65M262.1 52L259.1 61" stroke="#3b1c12" stroke-width="2" stroke-linecap="round" fill="none"/><path d="M240.1 48C230.1 48 228.6 35 237.6 32.5C237.1 24.5 245.1 21.5 248.6 23C251.6 16.5 261.1 16.5 263.6 22.8C270.1 22 273.1 28 271.1 32.8C279.6 35.5 278.1 48 268.1 48Z" fill="#f8b155" stroke="#3b1c12" stroke-width="3.600" stroke-linejoin="round"/><g fill="#3b1c12"><ellipse cx="256.1" cy="23.2" rx="3.1" ry="2.3" transform="rotate(-15 256.1 23.2)"/><ellipse cx="245.6" cy="30.4" rx="3.1" ry="2.3" transform="rotate(-25 245.6 30.4)"/><ellipse cx="264.9" cy="32.4" rx="3.1" ry="2.3" transform="rotate(20 264.9 32.4)"/><ellipse cx="240.3" cy="40.6" rx="3.1" ry="2.3" transform="rotate(-10 240.3 40.6)"/><ellipse cx="255.3" cy="38.4" rx="3.1" ry="2.3" transform="rotate(8 255.3 38.4)"/></g><path d="M272.6 20.5L275.6 14.5M277.6 26L283.1 23" stroke="#f5a93f" stroke-width="3.4" stroke-linecap="round" fill="none"/></svg>';
let followPins = [], fpinReady = new Set(), fpinUnsubs = null;
const fpin = { all: [], cf: [] };
function recomputeFollowPins() {
  const now = Date.now(), since = now - 3 * 86400e3;
  const next = [...fpin.all, ...fpin.cf].filter((p) => myFollows.get(p.uid) === 'accepted' && !myBlocks.has(p.uid) && +p.at >= since)
    .map((p) => ({ id: `pin_${p.id}`, from: p.uid, type: 'new_pin', ref: p.id, cf: p.cf, at: Math.min(+p.at, now) }))
    .sort((a, b) => b.at - a.at).slice(0, 40);
  if (fpinReady.size === 2) { // 앱을 쓰는 중에 새로 올라온 머핀은 위에 잠깐 띄워요
    const old = new Set(followPins.map((n) => n.id));
    next.filter((n) => !old.has(n.id) && !fpinSeen.has(n.id) && now - n.at < 5 * 60000).forEach(notifyPost);
  }
  next.forEach((n) => fpinSeen.add(n.id));
  followPins = next;
  updateBadges(); convWatchers.forEach((f) => f());
}
const fpinSeen = new Set();
function watchFollowPins() {
  if (!me || offTarget || fpinUnsubs) { if (fpinUnsubs) recomputeFollowPins(); return; }
  const on = (k, q) => onSnapshot(q, (s) => {
    fpin[k] = s.docs.map((d) => { const v = d.data(); return { id: d.id, uid: v.uid, at: v.at, cf: k === 'cf' }; });
    recomputeFollowPins(); fpinReady.add(k);
  }, () => { fpinReady.add(k); });
  fpinUnsubs = [
    on('all', query(collection(db, 'mapPosts'), where('at', '>=', Date.now() - 3 * 86400e3), orderBy('at', 'desc'), limit(100))),
    on('cf', query(collection(db, 'mapPostsCF'), where('aud', 'array-contains', me.uid), limit(300))),
  ];
  globalUnsubs.push(() => { fpinUnsubs?.forEach((u) => u()); fpinUnsubs = null; fpin.all = []; fpin.cf = []; followPins = []; fpinReady = new Set(); fpinSeen.clear(); });
}
// 알림에서 누른 머핀을 지도에서 열기
async function openPin(id, cf) {
  let d = null;
  try { d = await getDoc(doc(db, cf ? 'mapPostsCF' : 'mapPosts', id)); } catch { /* 지워졌거나 볼 수 없는 핀 */ }
  const v = d?.exists() ? d.data() : null;
  if (v && isFinite(v.lat) && isFinite(v.lng) && !myBlocks.has(v.uid)) mapPin = { id, by: v.uid, lat: +v.lat, lng: +v.lng };
  else toast(t("핀을 찾지 못했어요. 지워졌을 수 있어요."));
  if (location.hash === '#/map' && mapShown) { if (mapPin) mapFrame?.contentWindow?.postMessage(mapShownMsg(), location.origin); } else go('#/map', { replace: true });
}
function viewPin(cf, id) {
  setTabs('map');
  mount(h('div', { class: 'screen' }, h('div', { class: 'spinner', style: 'margin:40vh auto 0' })));
  let alive = true; const here = location.hash;
  setTimeout(() => { if (alive && location.hash === here) openPin(id, cf); }, 0);
  return () => { alive = false; };
}
// 내가 머핀을 올리면 팔로워에게 푸시 (한 번에 다 못 보내면 이어서)
async function notifyPin(id, cf) {
  if (!PUSH_SERVER || !auth.currentUser) return;
  try {
    let after = '';
    for (let i = 0; i < 60; i++) {
      const res = await pushApi('/notify', { type: 'pin', id, cf, after });
      const j = res.ok ? await res.json() : null;
      if (!j?.next) return;
      after = j.next;
    }
  } catch { /* 알림이 안 가도 핀은 올라가 있어요 */ }
}

// ── 팔로우한 사람의 새 엽서 알림 ─────────────────────────────────────────
//  서버에 따로 저장하지 않고, 내 앱이 팔로잉의 최근 엽서(3일 안)를 지켜보다가 알림 목록에 끼워 넣어요.
//  공개 계정: 최근 공개 엽서 40개에서 골라냄 / 비공개 계정(수락됨): 사람마다 최근 3개를 지켜봄 (최대 15명)
let followPosts = [], followPostsReady = false;
const fpPub = { list: [], unsub: null }, fpPriv = new Map(); // uid → { list, unsub }
const FP_DAYS = 3;
function recomputeFollowPosts() {
  const fol = new Set([...myFollows].filter(([, s]) => s === 'accepted').map(([u]) => u));
  const since = Date.now() - FP_DAYS * 86400e3;
  const all = [...fpPub.list, ...[...fpPriv.values()].flatMap((x) => x.list)];
  const seen = new Set();
  const next = all.filter((p) => !p.town && fol.has(p.uid) && !myBlocks.has(p.uid) && ms(p.createdAt) >= since && !seen.has(p.id) && seen.add(p.id))
    .map((p) => ({ id: `np_${p.id}`, from: p.uid, type: 'new_post', ref: p.id, text: (thSum(p) || (p.video ? t("🎬 동영상") : p.image ? t("📷 사진") : '')).slice(0, 60), at: p.createdAt }));
  // 앱을 쓰는 중에 새로 올라온 팔로잉 엽서는 위에 잠깐 띄워요
  if (followPostsReady) {
    const old = new Set(followPosts.map((n) => n.id));
    next.filter((n) => !old.has(n.id) && Date.now() - ms(n.at) < 5 * 60000).forEach(notifyPost);
  }
  followPosts = next;
  updateBadges(); convWatchers.forEach((f) => f());
}
function watchFollowPosts() {
  if (!me || offTarget) return;
  watchFollowPins();
  if (!fpPub.unsub) {
    fpPub.unsub = onSnapshot(query(collection(db, 'threads'), where('pub', '==', true), limit(40)), (s) => {
      fpPub.list = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      recomputeFollowPosts(); followPostsReady = true;
    }, () => {});
    globalUnsubs.push(() => { fpPub.unsub?.(); fpPub.unsub = null; fpPriv.forEach((x) => x.unsub?.()); fpPriv.clear(); followPosts = []; followPostsReady = false; });
  }
  // 비공개 계정 팔로잉: 필요한 사람만 지켜보기
  const fol = [...myFollows].filter(([, s]) => s === 'accepted').map(([u]) => u);
  getUsers(fol).then((us) => {
    const priv = fol.filter((u, i) => us[i]?.isPrivate).slice(0, 15);
    for (const [u, x] of fpPriv) if (!priv.includes(u)) { x.unsub?.(); fpPriv.delete(u); }
    priv.forEach((u) => {
      if (fpPriv.has(u)) return;
      const x = { list: [], unsub: null };
      x.unsub = onSnapshot(query(collection(db, 'threads'), where('uid', '==', u), limit(3)), (s) => { x.list = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) })); recomputeFollowPosts(); }, () => {});
      fpPriv.set(u, x);
    });
    recomputeFollowPosts();
  }).catch(() => {});
}

function viewActivity() {
  setTabs(null);
  const list = h('div', { class: 'scroll' });
  const scr = h('div', { class: 'screen' }, header({ back: '#/', title: t("알림") }), list);
  mount(scr);
  enableSwipeBack(scr, () => go('#/', { replace: true, back: true }), '#/');
  enablePullToRefresh(list);
  // 이 화면을 열기 전까지 안 본 알림은 강조 표시
  const offscreen = !!offTarget; // 미리 그리기 중이면 '읽음' 처리 안 함
  const prevSeen = getActivitySeen();
  if (!offscreen) setActivitySeen();
  updateBadges();

  const userLink = (u, ...text) => h('a', { href: `#/u/${u.uid}`, style: 'display:flex;gap:12px;align-items:center;flex:1;min-width:0' },
    avatar(u, 44), h('div', { class: 'main' }, ...text));

  // 맞팔로우 버튼
  function followBackBtn(uid) {
    const state = myFollows.get(uid);
    const busy = (btn, fn) => async () => {
      btn.disabled = true;
      try { await fn(); } catch (e) { console.error(e); toast(authErrorText(e)); btn.disabled = false; }
    };
    if (state === 'accepted') {
      const b = h('button', { class: 'btn sm' }, t("팔로잉"));
      b.onclick = busy(b, async () => { if (confirm(t("팔로우를 취소할까요?"))) await unfollowUser(uid); else b.disabled = false; });
      return b;
    }
    if (state === 'pending') {
      const b = h('button', { class: 'btn sm' }, t("요청됨"));
      b.onclick = busy(b, async () => { if (confirm(t("팔로우 요청을 취소할까요?"))) await unfollowUser(uid); else b.disabled = false; });
      return b;
    }
    const b = h('button', { class: 'btn sm primary' }, t("맞팔로우"));
    b.onclick = busy(b, () => followUser(uid));
    return b;
  }

  let renderId = 0;
  return watchConvs(async () => {
    const myRender = ++renderId;
    if (!offscreen) setActivitySeen(); // 이 화면을 보고 있는 동안 들어온 알림도 본 걸로 처리
    updateBadges();
    // 알림은 최근 20개까지만 (팔로우 요청을 먼저, 나머지는 최근 활동)
    const ACT_MAX = 20;
    const reqs = followReqs.slice(0, ACT_MAX);
    const recent = followers.slice(0, Math.max(0, ACT_MAX - reqs.length));
    const pn = allPostNotifs().slice(0, 40);
    const [reqUsers, recentUsers, pnUsers] = await Promise.all([
      getUsers(reqs.map((r) => r.follower)),
      getUsers(recent.map((r) => r.follower)),
      getUsers(pn.map((n) => n.from)),
    ]);
    if (myRender !== renderId) return; // 더 최신 화면이 이미 그려짐
    list.replaceChildren();

    if (pendingQuestions) {
      list.append(h('a', { class: 'row qna-alert', href: '#/u/me/qna' },
        h('div', { class: 'qna-alert-ic' }, 'Q'),
        h('div', { class: 'main' }, h('div', { class: 'l1' }, h('b', {}, tt("답변을 기다리는 질문 {0}개", pendingQuestions >= 50 ? '50+' : pendingQuestions))),
          h('div', { class: 'l2' }, t("눌러서 답변하거나 삭제할 수 있어요"))),
        h('div', { class: 'dot' })));
    }
    if (!reqs.length && !recent.length && !pendingQuestions && !pn.length) {
      list.append(h('div', { class: 'empty' }, h('div', { class: 'big' }, t("아직 알림이 없어요")),
        t("누가 나를 팔로우하거나 내 엽서·스토리에 반응하면 여기에 표시돼요.")));
      return;
    }

    if (reqs.length) {
      list.append(h('div', { class: 'section-title' }, t("팔로우 요청")));
      reqs.forEach((r, i) => {
        const u = reqUsers[i];
        const ref = doc(db, 'follows', r.id);
        list.append(h('div', { class: 'row' + (followTime(r) > prevSeen ? ' unread' : '') },
          userLink(u,
            h('div', { class: 'l1' }, h('b', {}, u.username), t("님이 팔로우를 요청했어요")),
            h('div', { class: 'l2' }, `${displayName(u)} · ${timeAgo(r.createdAt)}`)),
          h('button', { class: 'btn sm primary', onclick: () => updateDoc(ref, { status: 'accepted', acceptedAt: serverTimestamp() }).catch((e) => toast(authErrorText(e))) }, t("확인")),
          h('button', { class: 'btn sm', onclick: () => deleteDoc(ref).catch((e) => toast(authErrorText(e))) }, t("삭제"))));
      });
    }

    // 내 엽서·스토리에 대한 반응
    if (pn.length) {
      list.append(h('div', { class: 'section-title' }, t("엽서 · 스토리 · 머핀")));
      pn.forEach((n, i) => {
        const u = pnUsers[i];
        if (!u || u.missing) return;
        const isNew = ms(n.at) > prevSeen;
        const ic = { like: '♥', reply: '💬', story_like: '♥', story_vote: '📊', new_post: '✉️' }[n.type] || '•';
        list.append(h('a', { class: 'row pn-row' + (isNew ? ' unread' : ''), href: postNotifHref(n) },
          h('div', { class: 'pn-av' }, avatar(u, 44), n.type === 'new_pin' ? h('span', { class: 'pn-ic pn-new_pin', html: MUFPIN_MARK }) : h('span', { class: `pn-ic pn-${n.type}` }, ic)),
          h('div', { class: 'main' }, h('div', { class: 'l1', style: 'white-space:normal' }, h('b', {}, u.username), postNotifText(n), ' ',
            h('span', { style: 'color:var(--fg2);font-weight:400' }, timeAgo(n.at)))),
          isNew ? h('div', { class: 'dot' }) : null));
      });
    }

    if (recent.length) {
      list.append(h('div', { class: 'section-title' }, t("최근 활동")));
      recent.forEach((f, i) => {
        const u = recentUsers[i];
        const isNew = followTime(f) > prevSeen;
        list.append(h('div', { class: 'row' + (isNew ? ' unread' : '') },
          userLink(u,
            h('div', { class: 'l1', style: 'white-space:normal' }, h('b', {}, u.username), t("님이 회원님을 팔로우하기 시작했어요. "),
              h('span', { style: 'color:var(--fg2);font-weight:400' }, timeAgo(followTime(f))))),
          isNew ? h('div', { class: 'dot' }) : null,
          followBackBtn(u.uid)));
      });
    }
    list.append(h('div', { class: 'list-end' }, h('div', { class: 'list-end-ic', html: ICON.heart }), t("더 이상 알림이 없어요"), h('small', {}, t("최근 알림 20개까지 보여요"))));
  });
}

// ---------------------------------------------------------------------
//  ⑦ 프로필
// ---------------------------------------------------------------------
function viewProfile(param, initialTab = 'wall') {
  const uid = param === 'me' ? me.uid : param;
  const isMe = uid === me.uid;
  setTabs(isMe ? 'me' : null);
  const body = h('div', { class: 'scroll' });
  const headerSlot = h('div', { style: 'display:contents' });
  mount(h('div', { class: 'screen profile-screen' }, headerSlot, body));
  enablePullToRefresh(body);
  const unsubs = [];
  let user = null;
  let followState = null; // null | 'pending' | 'accepted'
  let counts = { followers: '-', following: '-' };
  let destroyed = false;
  let wall = null; // 담벼락 (한 번만 만들고 다시 그릴 때 재사용)
  let tabs = null;  // 담벼락 | Q&A 탭
  let mutual = null; // 함께 팔로우하는 사람 줄

  const loadCounts = async () => {
    try {
      const [a, b] = await Promise.all([
        getCountFromServer(query(collection(db, 'follows'), where('followee', '==', uid), where('status', '==', 'accepted'))),
        getCountFromServer(query(collection(db, 'follows'), where('follower', '==', uid), where('status', '==', 'accepted'))),
      ]);
      counts = { followers: a.data().count, following: b.data().count };
      if (!destroyed) render();
    } catch (e) { console.error(e); }
  };

  function render() {
    if (!user) return;
    headerSlot.replaceChildren(header({
      back: isMe ? null : true,
      left: isMe ? h('div', { class: 'icon-btn', 'aria-hidden': 'true' }) : null, // 내 프로필: 아이디를 가운데 두기 위한 빈 칸
      titleEl: isMe
        ? h('div', { class: 'title big center' }, h('button', { class: 'acc-switch', onclick: openAccountSheet, 'aria-label': t("계정 전환") },
          user.username, user.isPrivate ? h('span', { html: ICON.lock, style: 'display:inline-block;width:16px;height:16px;margin-left:6px;vertical-align:-1px' }) : null,
          h('span', { class: 'acc-caret' }, '⌄')))
        : h('div', { class: 'title' }, user.username, user.isPrivate ? h('span', { html: ICON.lock, style: 'display:inline-block;width:16px;height:16px;margin-left:6px;vertical-align:-1px' }) : null),
      right: isMe ? h('button', { class: 'icon-btn', 'aria-label': t("설정"), onclick: () => go('#/settings') }, icon('settings'))
        : h('button', { class: 'icon-btn', 'aria-label': t("더 보기"), style: 'font-size:22px', onclick: () => openProfileMenu(user, () => render()) }, '⋯'),
    }));
    // 차단 상태: 내가 차단했거나, 상대가 나를 차단했으면 내용 대신 안내
    if (!isMe && (myBlocks.has(uid) || blockedMe)) {
      const iBlocked = myBlocks.has(uid);
      body.replaceChildren(
        h('div', { class: 'profile-top' }, avatar(iBlocked ? user : null, 86),
          h('div', { class: 'stats' }, h('div', {}, h('div', { class: 'num' }, '-'), h('div', { class: 'lbl' }, t("팔로워"))), h('div', {}, h('div', { class: 'num' }, '-'), h('div', { class: 'lbl' }, t("팔로잉"))))),
        h('div', { class: 'profile-info' }, h('div', { class: 'name' }, iBlocked ? (user.displayName || user.username) : user.username)),
        h('div', { class: 'locked' }, h('span', { html: ICON.lock, style: 'display:block' }),
          h('div', { style: 'font-weight:700;color:var(--fg)' }, iBlocked ? t("차단한 계정이에요") : t("이 계정의 프로필을 볼 수 없어요")),
          iBlocked ? h('div', {}, t("차단을 해제하면 다시 팔로우하고 메시지를 보낼 수 있어요.")) : null,
          iBlocked ? h('button', { class: 'btn primary', style: 'margin-top:14px', onclick: async () => { await unblockUser(uid); render(); } }, t("차단 해제")) : null));
      return;
    }
    const canSee = isMe || !user.isPrivate || followState === 'accepted';
    const stat = (n, label, kind) => h('button', { disabled: !canSee, onclick: () => go(`#/u/${uid}/${kind}`) },
      h('div', { class: 'num' }, String(n)), h('div', { class: 'lbl' }, label));

    let actions;
    if (isMe) {
      actions = [h('button', { class: 'btn', onclick: () => go('#/edit') }, t("프로필 편집")),
        h('button', { class: 'btn focus-btn', onclick: openFocusSheet }, h('span', { class: 'fb-ic', html: FOCUS_ICON }), t("집중모드"))];
    } else {
      const followBtn = followState === 'accepted'
        ? h('button', { class: 'btn', onclick: () => unfollow(t("팔로우를 취소할까요?")) }, t("팔로잉"))
        : followState === 'pending'
          ? h('button', { class: 'btn', onclick: () => unfollow(t("팔로우 요청을 취소할까요?")) }, t("요청됨"))
          : h('button', { class: 'btn primary', onclick: follow }, t("팔로우"));
      actions = [followBtn, h('button', { class: 'btn', onclick: () => go(`#/c/${dmId(me.uid, uid)}`) }, t("메시지"))];
    }

    body.replaceChildren(...[
      h('div', { class: 'profile-top' }, attachProfileStory(enableAvatarPeek(avatar(user, 86), user), user),
        h('div', { class: 'stats' }, stat(counts.followers, t("팔로워"), 'followers'), stat(counts.following, t("팔로잉"), 'following'))),
      h('div', { class: 'profile-info' },
        h('div', { class: 'name-row' },
          h('div', { class: 'name' }, user.displayName || user.username)),
        user.bio ? h('div', { class: 'bio' }, user.bio) : null),
      isMe ? null : (mutual || (mutual = mutualRow(uid))),
      h('div', { class: 'profile-actions' }, actions),
      canSee ? highlightsRow(uid, isMe) : null,
      !canSee ? h('div', { class: 'locked' }, h('span', { html: ICON.lock, style: 'display:block' }),
        h('div', { style: 'font-weight:700;color:var(--fg)' }, t("비공개 계정이에요")),
        h('div', {}, t("팔로우하면 팔로워와 팔로잉 목록을 볼 수 있어요."))) : null,
      canSee ? (tabs || (tabs = createProfileTabs(uid, user, initialTab, () => wall || (wall = createWall(uid))))).el : null,
    ].filter(Boolean));
    wall?.renderComposer();
  }

  async function follow() {
    try {
      const fresh = await getUser(uid, true);
      await setDoc(doc(db, 'follows', `${me.uid}_${uid}`), {
        follower: me.uid, followee: uid, status: fresh.isPrivate ? 'pending' : 'accepted', createdAt: serverTimestamp(),
      });
      notifyServer({ type: 'follow', followee: uid });
      loadCounts();
    } catch (e) { console.error(e); toast(authErrorText(e)); }
  }
  async function unfollow(msg) {
    if (!confirm(msg)) return;
    await deleteDoc(doc(db, 'follows', `${me.uid}_${uid}`)).catch((e) => toast(authErrorText(e)));
    loadCounts();
  }

  let blockedMe = false; // 상대가 나를 차단했는지
  if (!isMe) {
    getDoc(doc(db, 'blocks', `${uid}_${me.uid}`)).then((s2) => { blockedMe = s2.exists(); if (blockedMe && user) render(); }).catch(() => {});
  }
  getUser(uid, true).then((u) => {
    if (destroyed) return;
    if (u.missing) { body.replaceChildren(h('div', { class: 'empty' }, t("사용자를 찾을 수 없어요."))); headerSlot.replaceChildren(header({ back: true, title: '' })); return; }
    user = u;
    if (isMe) { me = { ...me, ...u }; }
    render();
    loadCounts();
  });
  if (!isMe) {
    unsubs.push(onSnapshot(doc(db, 'follows', `${me.uid}_${uid}`), (s) => {
      followState = s.exists() ? s.data().status : null;
      render();
    }, () => {}));
  }
  return () => { destroyed = true; unsubs.forEach((u) => u()); };
}

// =====================================================================
//  알 수도 있는 사람 · 함께 팔로우하는 사람
//  위치는 쓰지 않아요. 이미 앱이 읽을 수 있는 것(팔로우, 나를 팔로우한 사람, 같이 있는 그룹)이 겹치는 정도로만 골라요.
// =====================================================================
const mutualCache = new Map(); // uid → { at, ids } (5분)
let peopleLoading = null;
const followingIds = () => [...myFollows].filter(([, v]) => v === 'accepted').map(([u]) => u);
const chunk = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, (i + 1) * n));
const commonGroups = (uid) => convs.filter((c) => c.isGroup && (c.members || []).includes(uid));
const waitFollows = async () => { for (let i = 0; i < 50 && !myFollowsReady; i++) await new Promise((ok) => setTimeout(ok, 100)); };
// 내가 팔로우하는 사람 중에 이 사람을 팔로우하는 사람. 문서 ID(팔로워_대상)로 바로 찾아서 겹치는 만큼만 읽어요
async function mutualFollowers(uid) {
  const hit = mutualCache.get(uid);
  if (hit && Date.now() - hit.at < 300000) return hit.ids;
  await waitFollows();
  const mine = followingIds().filter((u) => u !== uid && !myBlocks.has(u)).slice(0, 300);
  const res = await Promise.all(chunk(mine.map((u) => `${u}_${uid}`), 30).map((ids) => getDocs(query(collection(db, 'follows'), where(documentId(), 'in', ids)))));
  const found = new Set(res.flatMap((x) => x.docs.map((d) => d.data())).filter((f) => f.status === 'accepted').map((f) => f.follower));
  // 나와도 맞팔인 사람을 먼저
  const back = new Set(followers.map((f) => f.follower));
  const ids = mine.filter((u) => found.has(u)).sort((a, b) => back.has(b) - back.has(a));
  mutualCache.set(uid, { at: Date.now(), ids });
  return ids;
}
const PEOPLE_IC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8" r="3.6"/><path d="M2.5 19.5c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><path d="M15.5 4.7a3.6 3.6 0 010 6.6M18 14.6c2 .8 3.2 2.5 3.5 4.9"/></svg>';
// 이름만 굵게: 번역마다 이름 자리가 달라서 표시를 넣고 나눠요
const boldNames = (say, names, ...rest) => say(...names.map((n) => `\u0001${n}\u0002`), ...rest).split(/(\u0001[^\u0002]*\u0002)/).filter(Boolean).map((p) => (p[0] === '\u0001' ? h('b', {}, p.slice(1, -1)) : p));
// 프로필 소개 아래 한 줄: 겹쳐진 사진 + "a님, b님 외 3명이 함께 팔로우해요"
function mutualRow(uid) {
  const el = h('a', { class: 'mutual', href: `#/u/${uid}/mutual`, hidden: true });
  (async () => {
    const ids = await mutualFollowers(uid).catch((e) => { console.warn('함께 팔로우', e); return []; });
    const users = (await getUsers(ids.slice(0, 3))).filter((u) => !u.missing);
    const groups = commonGroups(uid).length, n = ids.length;
    if (!users.length && !groups) return;
    const name = (u) => u.username;
    const text = !users.length ? null
      : n === 1 || users.length === 1 ? boldNames((...a) => tt("{0}님이 함께 팔로우해요", ...a), [name(users[0])])
        : n === 2 ? boldNames((...a) => tt("{0}님, {1}님이 함께 팔로우해요", ...a), users.slice(0, 2).map(name))
          : boldNames((...a) => tt("{0}님, {1}님 외 {2}명이 함께 팔로우해요", ...a), users.slice(0, 2).map(name), n - 2);
    el.replaceChildren(
      users.length ? h('span', { class: 'mutual-avs' }, users.map((u) => avatar(u, 26))) : h('span', { class: 'mutual-ic', html: PEOPLE_IC }),
      h('span', { class: 'mutual-t' }, text ? h('span', {}, text) : null, groups ? h('span', { class: 'mutual-g' }, tt("같이 있는 그룹 {0}개", groups)) : null));
    el.hidden = false;
  })().catch((e) => console.warn(e));
  return el;
}
function viewMutual(uid) {
  setTabs(null);
  const list = h('div', { class: 'scroll' }, h('div', { class: 'splash', style: 'padding:40px' }, h('div', { class: 'spinner' })));
  mount(h('div', { class: 'screen' }, header({ back: true, title: t("함께 아는 사이") }), list));
  (async () => {
    const ids = await mutualFollowers(uid);
    const users = (await getUsers(ids)).filter((u) => !u.missing);
    const groups = commonGroups(uid);
    const rows = [];
    if (users.length) rows.push(h('div', { class: 'section-title' }, tt("함께 팔로우하는 사람 {0}명", users.length)), ...users.map((u) => personRow(u, displayName(u))));
    if (groups.length) {
      rows.push(h('div', { class: 'section-title' }, tt("같이 있는 그룹 {0}개", groups.length)));
      for (const c of groups) {
        const mem = await getUsers((c.members || []).filter((m) => m !== me.uid).slice(0, 3));
        rows.push(h('a', { class: 'row', href: `#/c/${c.id}` }, convAvatar(c, mem, 44),
          h('div', { class: 'main' }, h('div', { class: 'l1' }, c.name?.trim() || mem.map((u) => u.username).join(', ')), h('div', { class: 'l2' }, tt("{0}명", c.members.length)))));
      }
    }
    list.replaceChildren(...(rows.length ? rows : [h('div', { class: 'empty' }, t("아직 아무도 없어요."))]));
  })().catch((e) => { console.error(e); list.replaceChildren(h('div', { class: 'empty' }, t("목록을 볼 수 없어요."))); });
}

// ── 알 수도 있는 사람 ──
const peopleKey = () => `people_${me?.uid}`, peopleHideKey = () => `peopleHide_${me?.uid}`;
const readJson = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch { return d; } };
const peopleOk = (u) => u !== me.uid && !myFollows.has(u) && !myBlocks.has(u) && !readJson(peopleHideKey(), []).includes(u);
// 후보 고르기. 읽는 양을 아끼려고 결과를 12시간 기억해요 (팔로우가 바뀌면 10분 뒤부터 다시)
async function computePeople() {
  await waitFollows();
  const saved = readJson(peopleKey(), null), mineN = followingIds().length;
  const age = saved ? Date.now() - saved.at : Infinity;
  if (age < 43200000 && (saved.n === mineN || age < 600000)) return saved.list;
  const cand = new Map(); // uid → { via, me, g }
  const add = (u) => { if (!peopleOk(u)) return {}; if (!cand.has(u)) cand.set(u, { u, via: [], me: 0, g: 0 }); return cand.get(u); };
  followers.forEach((f) => { add(f.follower).me = 1; });
  convs.filter((c) => c.isGroup && (c.members || []).length <= 30).forEach((c) => c.members.forEach((u) => { const x = add(u); x.g = (x.g || 0) + 1; }));
  // 내가 팔로우하는 사람(많으면 30명을 무작위로)이 팔로우하는 사람
  const seeds = followingIds().map((u) => [Math.random(), u]).sort((a, b) => a[0] - b[0]).slice(0, 30).map((x) => x[1]);
  const res = await Promise.all(chunk(seeds, 10).map((ids) => getDocs(query(collection(db, 'follows'), where('follower', 'in', ids), where('status', '==', 'accepted'), limit(150)))));
  res.forEach((x) => x.docs.forEach((d) => { const f = d.data(); add(f.followee).via?.push(f.follower); }));
  const top = [...cand.values()].map((x) => ({ ...x, score: x.via.length * 3 + x.me * 4 + Math.min(3, x.g) * 2 + Math.random() }))
    .sort((a, b) => b.score - a.score).slice(0, 30);
  // 탈퇴했거나 나를 차단한 사람은 빼기
  const ok = await Promise.all(top.map(async (x) => !(await getUser(x.u)).missing && !(await getDoc(doc(db, 'blocks', `${x.u}_${me.uid}`)).then((b) => b.exists(), () => false))));
  const list = top.filter((_, i) => ok[i]).map((x) => ({ u: x.u, via: x.via.slice(0, 1), n: x.via.length, me: x.me, g: x.g }));
  lsSet(peopleKey(), JSON.stringify({ at: Date.now(), n: mineN, list }));
  return list;
}
async function loadPeople() {
  if (!peopleLoading) peopleLoading = computePeople().finally(() => { peopleLoading = null; });
  const list = (await peopleLoading).filter((x) => peopleOk(x.u));
  const users = await getUsers(list.map((x) => x.u)), via = await getUsers(list.map((x) => x.via[0] || x.u));
  return list.map((x, i) => ({ user: users[i], why:
    x.n > 1 ? tt("{0}님 외 {1}명이 팔로우해요", via[i].username, x.n - 1)
      : x.n === 1 ? tt("{0}님이 팔로우해요", via[i].username)
        : x.me ? t("회원님을 팔로우해요") : t("같은 그룹에 있어요") })).filter((x) => !x.user.missing);
}
// 누르면 스스로 모양이 바뀌는 팔로우 버튼
function followToggle(uid) {
  const b = h('button', { class: 'btn sm', type: 'button' });
  const paint = (v) => { b.dataset.s = v || ''; b.classList.toggle('primary', !v); b.textContent = v === 'accepted' ? t("팔로잉") : v === 'pending' ? t("요청됨") : t("팔로우"); };
  paint(myFollows.get(uid));
  b.addEventListener('click', async (e) => {
    e.preventDefault(); e.stopPropagation();
    const v = b.dataset.s;
    if (v && !confirm(v === 'accepted' ? t("팔로우를 취소할까요?") : t("팔로우 요청을 취소할까요?"))) return;
    b.disabled = true;
    try {
      if (v) { await unfollowUser(uid); paint(null); } else { await followUser(uid); paint((await getUser(uid)).isPrivate ? 'pending' : 'accepted'); haptic(); }
    } catch (err) { console.error(err); toast(authErrorText(err)); }
    b.disabled = false;
  });
  return b;
}
function personRow(u, sub, extra) {
  return h('div', { class: 'row' },
    h('a', { href: `#/u/${u.uid}`, style: 'display:flex;gap:12px;align-items:center;flex:1;min-width:0' }, avatar(u, 44),
      h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, sub || ''))),
    u.uid === me.uid ? null : followToggle(u.uid), extra);
}
const hidePerson = (uid) => lsSet(peopleHideKey(), JSON.stringify([...readJson(peopleHideKey(), []), uid].slice(-300)));
const hideBtn = (uid, onHide) => h('button', { class: 'pp-x', type: 'button', 'aria-label': t("추천에서 숨기기"), onclick: (e) => { e.preventDefault(); e.stopPropagation(); hidePerson(uid); onHide(); } }, '✕');
// 옆으로 넘기는 카드 줄 (검색 탭)
function peopleStrip() {
  const row = h('div', { class: 'pp-row no-swipe-back no-tab-swipe' });
  const el = h('div', { class: 'pp', hidden: true },
    h('div', { class: 'pp-head' }, h('b', {}, t("알 수도 있는 사람")), h('a', { href: '#/people' }, t("모두 보기"))), row);
  if (offTarget && !readJson(peopleKey(), null)) return el;
  loadPeople().then((list) => {
    if (!list.length) return;
    row.replaceChildren(...list.slice(0, 12).map(({ user: u, why }) => {
      const card = h('div', { class: 'pp-card' },
        h('a', { href: `#/u/${u.uid}` }, avatar(u, 68), h('div', { class: 'pp-n' }, u.username), h('div', { class: 'pp-w' }, why)),
        followToggle(u.uid),
        hideBtn(u.uid, () => {
          const gone = () => { card.remove(); if (!row.children.length) el.hidden = true; };
          if (REDUCED()) { gone(); return; }
          card.animate([{ transform: 'none', opacity: 1 }, { transform: 'scale(.7)', opacity: 0 }], { duration: 180, easing: 'ease-in', fill: 'forwards' }).finished.then(gone, gone);
        }));
      return card;
    }));
    el.hidden = false;
  }).catch((e) => console.warn('알 수도 있는 사람', e));
  return el;
}
function viewPeople() {
  setTabs(null);
  const list = h('div', { class: 'scroll' }, h('div', { class: 'splash', style: 'padding:40px' }, h('div', { class: 'spinner' })));
  mount(h('div', { class: 'screen' }, header({ back: true, title: t("알 수도 있는 사람") }), list));
  loadPeople().then((ps) => {
    if (!ps.length) { list.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, t("아직 추천할 사람이 없어요")), t("친구를 팔로우하면 아는 사람을 찾아 드려요."))); return; }
    list.replaceChildren(...ps.map(({ user: u, why }) => { const r = personRow(u, why, hideBtn(u.uid, () => r.remove())); return r; }),
      h('div', { class: 'pp-note' }, t("함께 팔로우하는 사람과 같이 있는 그룹을 바탕으로 추천해요. 위치나 연락처는 쓰지 않아요.")));
  }).catch((e) => { console.error(e); list.replaceChildren(h('div', { class: 'empty' }, t("목록을 볼 수 없어요."))); });
}

function viewFollowList(param, kind) {
  const uid = param === 'me' ? me.uid : param;
  setTabs(null);
  const list = h('div', { class: 'scroll' }, h('div', { class: 'splash', style: 'padding:40px' }, h('div', { class: 'spinner' })));
  mount(h('div', { class: 'screen' }, header({ back: true, title: kind === 'followers' ? t("팔로워") : t("팔로잉") }), list));
  (async () => {
    const field = kind === 'followers' ? 'followee' : 'follower';
    const other = kind === 'followers' ? 'follower' : 'followee';
    const s = await getDocs(query(collection(db, 'follows'), where(field, '==', uid), where('status', '==', 'accepted'), limit(200)));
    const users = await getUsers(s.docs.map((d) => d.data()[other]));
    list.replaceChildren();
    if (!users.length) { list.append(h('div', { class: 'empty' }, t("아직 아무도 없어요."))); return; }
    const isMine = uid === me.uid;
    users.forEach((u) => {
      const row = h('div', { class: 'row' },
        h('a', { href: `#/u/${u.uid}`, style: 'display:flex;gap:12px;align-items:center;flex:1;min-width:0' }, avatar(u, 44),
          h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || ''))));
      if (isMine && kind === 'followers') {
        row.append(h('button', { class: 'btn sm', onclick: async () => {
          if (!confirm(tt("{0}님을 팔로워에서 삭제할까요?", u.username))) return;
          await deleteDoc(doc(db, 'follows', `${u.uid}_${me.uid}`)).then(() => row.remove()).catch((e) => toast(authErrorText(e)));
        } }, t("삭제")));
      }
      list.append(row);
    });
  })().catch((e) => { console.error(e); list.replaceChildren(h('div', { class: 'empty' }, t("목록을 볼 수 없어요."))); });
}

// ---------------------------------------------------------------------
//  ⑧ 프로필 편집 / 설정
// ---------------------------------------------------------------------
function liquidGlassSettingsRow() {
  const v = iosMajor();
  const support = v >= 26 ? t("이 기기는 리퀴드 글래스를 지원해요") : v === -1 ? t("이 기기의 iOS 버전을 확인할 수 없어요. 필요하면 \"켜기\"를 골라 주세요") : t("이 기기는 리퀴드 글래스를 지원하지 않아요 (켜기를 고르면 비슷한 모습으로 볼 수 있어요)");
  const seg = h('div', { class: 'seg' });
  const paint = () => seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === liquidGlassPref()));
  [['auto', t("자동")], ['on', t("켜기")], ['off', t("끄기")]].forEach(([val, label]) => seg.append(h('button', { type: 'button', 'data-v': val, onclick: () => {
    lsSet(LG_KEY, val); applyLiquidGlass(); paint();
  } }, label)));
  paint();
  return h('div', { class: 'toggle-row', style: 'flex-wrap:wrap;gap:10px' },
    h('div', { style: 'flex:1;min-width:180px' }, h('div', { class: 't' }, t("리퀴드 글래스 효과")),
      h('div', { class: 'd' }, tt("자동: iOS 26 이상 아이폰에서 켜져요. {0}.", support))),
    seg);
}

function activitySettingsRow() {
  const sw = h('input', { type: 'checkbox', class: 'switch-input', checked: me.showActivity !== false });
  sw.addEventListener('change', async () => {
    const on = sw.checked;
    sw.disabled = true;
    try { await setShowActivity(on); toast(on ? t("활동 상태를 보여 줘요") : t("활동 상태를 숨겼어요")); }
    catch (e) { sw.checked = !on; toast(authErrorText(e)); }
    finally { sw.disabled = false; }
  });
  return h('label', { class: 'toggle-row' },
    h('div', {}, h('div', { class: 't' }, t("활동 상태 표시")),
      h('div', { class: 'd' }, t("켜 두면 다른 사람이 내가 언제 활동했는지 볼 수 있어요. 끄면 나도 다른 사람의 활동 상태를 볼 수 없어요."))),
    sw);
}

function viewEdit() {
  setTabs(null);
  let photo = me.photo || '';
  const avSlot = h('div', {});
  let avEditBtn = null;
  const renderAv = () => { avSlot.replaceChildren(avatar({ ...me, photo }, 86)); if (avEditBtn) avEditBtn.style.display = photo ? '' : 'none'; };
  renderAv();
  const nameIn = h('input', { class: 'field', value: me.displayName || '', maxlength: '30' });
  const bioIn = h('textarea', { class: 'field', rows: '3', maxlength: '150' });
  bioIn.value = me.bio || '';
  const saveBtn = h('button', { class: 'btn primary sm' }, t("완료"));

  // 아이디 변경 (2주에 한 번)
  const USERNAME_COOLDOWN = 14 * 24 * 3600 * 1000;
  const nextChangeAt = ms(me.usernameChangedAt) ? ms(me.usernameChangedAt) + USERNAME_COOLDOWN : 0;
  const canChange = Date.now() >= nextChangeAt;
  const userIn = h('input', {
    class: 'field', value: me.username, maxlength: '20', disabled: !canChange,
    autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
  });
  const userHint = h('div', { class: 'hint' });
  const baseHint = canChange
    ? t("아이디는 2주에 한 번 바꿀 수 있어요. 바꾸면 새 아이디로 로그인해요 (비밀번호는 그대로).")
    : tt("아이디는 2주에 한 번 바꿀 수 있어요. 다음 변경 가능: {0}", new Date(nextChangeAt).toLocaleString(LOCALE, { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }));
  userHint.textContent = baseHint;
  let checkTimer;
  userIn.addEventListener('input', () => {
    userIn.value = userIn.value.toLowerCase().replace(/\s/g, '');
    const v = userIn.value;
    clearTimeout(checkTimer);
    userHint.style.color = '';
    if (v === me.username) { userHint.textContent = baseHint; return; }
    if (!USERNAME_RE.test(v)) { userHint.textContent = t("영문 소문자, 숫자, 마침표(.), 밑줄(_)로 3~20자예요."); userHint.style.color = 'var(--danger)'; return; }
    userHint.textContent = t("확인 중...");
    checkTimer = setTimeout(async () => {
      const taken = (await getDoc(doc(db, 'usernames', v)).catch(() => null))?.exists();
      if (userIn.value !== v) return;
      userHint.textContent = taken ? t("이미 있는 아이디예요.") : t("사용할 수 있는 아이디예요.");
      userHint.style.color = taken ? 'var(--danger)' : 'var(--accent)';
    }, 350);
  });

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    try {
      const data = { displayName: nameIn.value.trim().slice(0, 30), bio: bioIn.value.trim().slice(0, 150), photo };
      data.nameKeys = nameKeysOf(data.displayName); // 이름 검색용
      const newName = userIn.value.trim().toLowerCase();
      if (newName !== me.username) {
        if (!canChange) throw new Error(t("아직 아이디를 바꿀 수 없어요"));
        if (!USERNAME_RE.test(newName)) throw new Error(t("아이디는 영문 소문자, 숫자, 마침표(.), 밑줄(_)로 3~20자예요"));
        if ((await getDoc(doc(db, 'usernames', newName))).exists()) throw new Error(t("이미 있는 아이디예요"));
        if (!confirm(tt("아이디를 \"{0}\"(으)로 바꿀까요?\n다음 변경은 2주 뒤에 할 수 있어요. 앞으로 새 아이디로 로그인해야 해요.", newName))) { saveBtn.disabled = false; return; }
        const b = writeBatch(db);
        const loginEmail = auth.currentUser.email || '';
        b.set(doc(db, 'usernames', newName), loginEmail.endsWith('@' + ID_DOMAIN) ? { uid: me.uid, email: loginEmail } : { uid: me.uid });
        b.delete(doc(db, 'usernames', me.username));
        b.update(doc(db, 'users', me.uid), { ...data, username: newName, usernameLower: newName, usernameChangedAt: serverTimestamp() });
        await b.commit();
        Object.assign(data, { username: newName, usernameLower: newName, usernameChangedAt: new Date() });
        me.username = newName;
        registerLoginId(auth.currentUser, true); // 새 아이디로 로그인할 수 있게
      } else {
        await updateDoc(doc(db, 'users', me.uid), data);
      }
      me = { ...me, ...data };
      userCache.set(me.uid, Promise.resolve(me));
      toast(data.username ? tt("아이디를 {0}(으)로 바꿨어요", data.username) : t("저장했어요"));
      go('#/u/me');
    } catch (e) { console.error(e); toast(e.code ? authErrorText(e) : e.message, 3500); saveBtn.disabled = false; }
  });

  mount(h('div', { class: 'screen' },
    header({ back: '#/u/me', title: t("프로필 편집"), right: saveBtn }),
    h('div', { class: 'scroll' }, h('div', { class: 'form' },
      h('div', { class: 'photo-edit' }, avSlot,
        h('div', { style: 'display:flex;gap:16px' },
          h('button', { class: 'link', onclick: async () => {
            const f = await pickImage();
            if (!f) return;
            const url = URL.createObjectURL(f);
            try {
              const out = await openCircleCropper({ src: url, title: t("프로필 사진"), size: 320, maxChars: AVATAR_LIMIT });
              if (out) { photo = out; renderAv(); }
            } finally { URL.revokeObjectURL(url); }
          } }, t("사진 변경")),
          (avEditBtn = h('button', { class: 'link', style: photo ? null : 'display:none', onclick: async () => {
            const out = await openCircleCropper({ src: photo, title: t("프로필 사진 편집"), size: 320, maxChars: AVATAR_LIMIT });
            if (out) { photo = out; renderAv(); }
          } }, t("편집"))),
          h('button', { class: 'link', style: 'color:var(--fg2)', onclick: () => { photo = ''; renderAv(); } }, t("삭제")))),
      h('div', { class: 'label' }, t("아이디")),
      userIn,
      userHint,
      h('div', { class: 'label' }, t("이름")), nameIn,
      h('div', { class: 'label' }, t("소개")), bioIn,
      privateSettingsRow(),
      activitySettingsRow(),
      h('div', { class: 'hint', style: 'margin-top:18px' }, t("알림, 차단, 비밀번호 같은 다른 설정은 프로필 오른쪽 위 ≡ 메뉴에 있어요.")),
    )),
  ));
}

// ---------------------------------------------------------------------
//  설정 메뉴 (프로필 오른쪽 위 ≡): 분류별로 모아 둔 목록 → 누르면 각 설정 화면
// ---------------------------------------------------------------------
// 비공개 계정 스위치 (프로필 편집과 설정 메뉴 양쪽에서 같이 씀, 바로 저장)
function privateSettingsRow() {
  const sw = h('input', { type: 'checkbox', class: 'switch-input', checked: !!me.isPrivate });
  sw.addEventListener('change', async () => {
    const on = sw.checked;
    if (!on && followReqs.length && !confirm(tt("공개 계정으로 바꾸면 기다리던 팔로우 요청 {0}개가 모두 수락돼요. 바꿀까요?", followReqs.length))) { sw.checked = true; return; }
    sw.disabled = true;
    try { await setPrivateAccount(on); toast(on ? t("비공개 계정이 됐어요") : t("공개 계정이 됐어요")); }
    catch (e) { sw.checked = !on; toast(authErrorText(e)); }
    finally { sw.disabled = false; }
  });
  return h('label', { class: 'toggle-row' },
    h('div', {}, h('div', { class: 't' }, t("비공개 계정")),
      h('div', { class: 'd' }, t("팔로우를 내가 승인해야 하고, 나를 팔로우하지 않는 사람의 메시지는 요청함으로 가요. 스토리도 팔로워만 볼 수 있어요."))),
    sw);
}
// 다크 모드 설정: 'system' | 'light' | 'dark' (실제 적용은 index.html의 __applyScheme)
function colorSchemePref() { const v = lsGet('colorScheme'); return v === 'light' || v === 'dark' ? v : 'system'; }
function setColorScheme(v) { lsSet('colorScheme', v); try { window.__applyScheme?.(v); } catch { /* 무시 */ } }
function colorSchemeRows() {
  const box = h('div', { class: 'scheme-list' });
  const opts = [
    ['system', t("기기 설정 따르기"), t("휴대폰이나 컴퓨터가 다크 모드면 앱도 다크 모드가 돼요.")],
    ['light', t("라이트 모드"), t("항상 밝은 화면으로 봐요.")],
    ['dark', t("다크 모드"), t("항상 어두운 화면으로 봐요.")],
  ];
  const paint = () => box.replaceChildren(...opts.map(([v, t, d]) => h('button', {
    class: 'scheme-opt' + (colorSchemePref() === v ? ' on' : ''), type: 'button', role: 'radio', 'aria-checked': colorSchemePref() === v ? 'true' : 'false',
    onclick: () => { setColorScheme(v); paint(); },
  }, h('span', { class: 'scheme-pv pv-' + v }, h('span'), h('span')),
  h('span', { class: 'set-txt' }, h('span', { class: 'set-label' }, t), h('span', { class: 'set-sub' }, d)),
  h('span', { class: 'scheme-radio' }))));
  paint();
  return box;
}
async function setPrivateAccount(on) {
  const wasPrivate = !!me.isPrivate;
  await updateDoc(doc(db, 'users', me.uid), { isPrivate: on });
  me = { ...me, isPrivate: on };
  userCache.set(me.uid, Promise.resolve(me));
  // 비공개로 바꾸면 이미 올린 스토리도 팔로워 전용으로
  if (!wasPrivate && on) {
    await Promise.all(myStories.filter((st) => st.public || st.open).map((st) => updateDoc(doc(db, 'stories', st.id), { public: false, ...(st.open ? { open: false } : {}) }).catch(() => {})));
    await deleteDoc(doc(db, 'storyOpen', me.uid)).catch(() => {});
  }
  // 공개 계정으로 바꾸면 대기 중인 팔로우 요청을 모두 수락 (인스타와 같은 동작)
  if (wasPrivate && !on && followReqs.length) {
    const b = writeBatch(db);
    followReqs.forEach((r) => b.update(doc(db, 'follows', r.id), { status: 'accepted', acceptedAt: serverTimestamp() }));
    await b.commit();
  }
}
const SET_IC = {
  globe: SET_IC_GLOBE,
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/></svg>',
  block: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M6 6l12 12"/></svg>',
  eyeOff: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M10 6.200A9.300 9.300 0 0112 6c5.500 0 9 6 9 6a15 15 0 01-2.600 3.200M6.500 7.700A15.500 15.500 0 003 12s3.500 6 9 6a8.800 8.800 0 004.100-1M9.900 9.900a3 3 0 004.200 4.200M4 4l16 16"/></svg>',
  dot: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="3.2" fill="currentColor" stroke="none"/></svg>',
  bell: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2 2 0 0 0 4 0"/></svg>',
  palette: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.5a8.5 8.5 0 1 0 0 17c1.2 0 1.8-.8 1.8-1.7 0-1.2-1-1.6-1-2.6 0-1 .8-1.7 1.8-1.7h2.2a3.7 3.7 0 0 0 3.7-3.7C20.5 7 16.7 3.5 12 3.5z"/><circle cx="7.8" cy="11" r="1.1" fill="currentColor"/><circle cx="10.5" cy="7.5" r="1.1" fill="currentColor"/><circle cx="14.8" cy="7.6" r="1.1" fill="currentColor"/></svg>',
  glass: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="6" width="17" height="12" rx="6"/><path d="M8 10.5c.8-1 2-1.5 3.3-1.5"/></svg>',
  key: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="14" r="4"/><path d="M11 11l8.5-8.5M16 6l2.5 2.5M14 8l2 2"/></svg>',
  users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="8.5" r="3.5"/><path d="M2.5 20c.6-3.4 3.3-5.5 6.5-5.5s5.9 2.1 6.5 5.5"/><path d="M16 5.2a3.4 3.4 0 0 1 0 6.6M18 14.8c1.9.7 3.2 2.5 3.5 5.2"/></svg>',
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 16h6"/></svg>',
  shield: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M12 3l7.5 3v5.5c0 4.6-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.9-7.5-9.5V6z"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 11v5.5M12 7.6v.2"/></svg>',
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M19.5 14.5A8 8 0 0 1 9.5 4.5a8 8 0 1 0 10 10z"/></svg>',
  bookmark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"><path d="M6.5 3.5h11v17l-5.5-4-5.5 4z"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  out: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M9 16l-4-4 4-4M5 12h11"/></svg>',
};
function settingsGroups() {
  return [
    { title: t("계정"), items: [
      { ic: 'users', label: t("계정 전환"), sub: t("이 기기에 추가한 계정으로 바꾸거나 계정을 추가해요"), keys: t("추가 로그인"), act: () => openAccountSheet() },
      { ic: 'key', label: t("비밀번호"), keys: t("변경 이메일"), href: '#/settings/password' },
    ] },
    { title: t("내 활동"), items: [
      { ic: 'clock', label: t("기록"), sub: t("내가 올린 스토리·엽서·머핀 핀, 누른 좋아요"), keys: t("활동 기록 스토리 엽서 머핀 핀 좋아요 보관함 내 글"), href: '#/my-history' },
      { ic: 'bookmark', label: t("저장 항목"), sub: t("내가 저장한 엽서와 머핀"), keys: t("저장 북마크 엽서 모아보기"), href: '#/saved' },
    ] },
    { title: t("내 콘텐츠를 볼 수 있는 사람"), items: [
      { ic: 'lock', label: t("계정 공개 범위"), value: me.isPrivate ? t("비공개") : t("공개"), keys: t("비공개 계정 공개 팔로우 승인"), href: '#/settings/privacy' },
      { ic: 'star', label: t("친한 친구"), keys: t("스토리"), href: '#/close-friends' },
      { ic: 'eyeOff', label: t("스토리 숨기기"), sub: t("내 스토리를 못 보게 할 사람"), keys: t("스토리 하이라이트 숨김 가리기 안 보이게"), href: '#/story-hide' },
      { ic: 'users', label: t("친구와 위치 공유"), sub: t("머핀 지도에서 맞팔 친구와 서로 보기"), keys: t("위치 지도 젠리 친구"), act: () => openLiveSheet() },
      { ic: 'block', label: t("차단된 계정"), value: myBlocks.size ? String(myBlocks.size) : '', keys: t("차단 해제"), href: '#/blocked' },
    ] },
    { title: t("다른 사람과의 상호작용"), items: [
      { ic: 'dot', label: t("활동 상태"), value: me.showActivity !== false ? t("켜짐") : t("꺼짐"), keys: t("접속 마지막 활동 온라인"), href: '#/settings/activity' },
    ] },
    { title: t("앱 사용 방법"), items: [
      { ic: 'globe', label: t("언어"), value: langName(), keys: 'language 언어 语言 語言 भाषा 言語 english 中文 हिन्दी 日本語', act: () => openLangPicker() },
      { ic: 'bell', label: t("알림"), keys: t("푸시 알림 소리"), href: '#/settings/notifications' },
      { ic: 'moon', label: t("다크 모드"), value: ({ system: t("기기 설정"), light: t("꺼짐"), dark: t("켜짐") })[colorSchemePref()], keys: t("다크 라이트 밝은 어두운 테마 야간 화면"), href: '#/settings/appearance' },
      { ic: 'palette', label: t("스타일"), value: (UI_THEMES.find((t) => t.id === (document.documentElement.dataset.ui || 'insta')) || {}).name || '', keys: t("테마 디자인 y2k 도트 글래스 다크"), act: () => openUiThemePicker() },
      { ic: 'glass', label: t("리퀴드 글래스 효과"), keys: t("화면 효과 유리 탭바"), href: '#/settings/display' },
    ] },
    { title: t("더 많은 정보 및 지원"), items: [
      { ic: 'doc', label: t("이용약관"), keys: t("규칙 약관"), link: 'terms.html' },
      { ic: 'shield', label: t("개인정보처리방침"), keys: t("개인정보 데이터"), link: 'privacy.html' },
      { ic: 'info', label: t("앱 정보"), value: APP_VERSION, keys: t("버전 업데이트"), href: '#/settings/about' },
    ] },
  ];
}
function viewSettings() {
  setTabs(null);
  const list = h('div', { class: 'set-list' });
  const search = h('input', { class: 'field set-search', type: 'search', placeholder: t("검색"), autocomplete: 'off' });
  const row = (it) => {
    const inner = [
      h('span', { class: 'set-ic', html: SET_IC[it.ic] || '' }),
      h('span', { class: 'set-txt' }, h('span', { class: 'set-label' }, it.label), it.sub ? h('span', { class: 'set-sub' }, it.sub) : null),
      it.value ? h('span', { class: 'set-val' }, it.value) : null,
      h('span', { class: 'set-arrow' }, it.link ? '↗' : '›'),
    ];
    if (it.href) return h('a', { class: 'set-row', href: it.href }, ...inner);
    if (it.link) return h('a', { class: 'set-row', href: it.link, target: '_blank', rel: 'noopener' }, ...inner);
    return h('button', { class: 'set-row', type: 'button', onclick: it.act }, ...inner);
  };
  const render = () => {
    const q = search.value.trim().toLowerCase();
    const groups = settingsGroups().map((g) => ({ ...g, items: g.items.filter((it) => !q || `${it.label} ${it.keys || ''} ${it.sub || ''}`.toLowerCase().includes(q)) })).filter((g) => g.items.length);
    list.replaceChildren(...[
      ...groups.map((g) => h('div', { class: 'set-group' }, h('div', { class: 'set-gtitle' }, g.title), ...g.items.map(row))),
      !q ? h('div', { class: 'set-group' }, h('div', { class: 'set-gtitle' }, t("로그인")),
        h('button', { class: 'set-row plain', type: 'button', onclick: () => openAccountSheet() }, h('span', { class: 'set-txt' }, h('span', { class: 'set-label accent' }, t("계정 추가")))),
        h('button', { class: 'set-row plain', type: 'button', onclick: async () => { if (confirm(obHeld().length ? tt("아직 보내지 못한 메시지 {0}개가 있어요. 로그아웃하면 지워져요. 로그아웃할까요?", obHeld().length) : t("로그아웃할까요?"))) { await disablePush().catch(() => {}); await logoutCurrent(); } } },
          h('span', { class: 'set-txt' }, h('span', { class: 'set-label danger' }, tt("{0} 로그아웃", me.username)))),
        h('button', { class: 'set-row plain', type: 'button', onclick: () => go('#/delete-account') }, h('span', { class: 'set-txt' }, h('span', { class: 'set-label muted' }, t("계정 탈퇴"))))) : null,
      q && !groups.length ? h('div', { class: 'empty' }, t("찾는 설정이 없어요")) : null,
    ].filter(Boolean));
  };
  search.addEventListener('input', render);
  render();
  // 스타일을 바꾸면 목록에 보이는 이름도 바로 바뀌게
  const mo = new MutationObserver(render);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-ui'] });
  mount(h('div', { class: 'screen' },
    header({ back: '#/u/me', title: t("설정 및 활동") }),
    h('div', { class: 'scroll' }, h('div', { class: 'set-searchwrap' }, search), list)));
  return () => mo.disconnect();
}
// =====================================================================
//  설정 → 기록: 내가 올린 스토리 · 엽서 · 누른 좋아요
//  스토리 = 지금 올라가 있는 것 + 보관함(24시간 지난 것), 좋아요 = 최근 공개 엽서 300개 안에서
// =====================================================================
let histTab = 'stories';
// 머핀 핀 (지도의 핀과 같은 모양): 평소 핀 = 노란 머핀, 10일에 한 번 핀 = 빨간 머핀. 저장된 색 값은 예전과 반대예요
const fmtDay = (t) => new Date(ms(t)).toLocaleDateString(LOCALE, { year: 'numeric', month: 'long', day: 'numeric' });
function viewMyHistory() {
  setTabs(null);
  const seg = h('div', { class: 'mini-seg hist-seg' });
  const pane = h('div', { class: 'hist-pane' });
  const scr = h('div', { class: 'screen hist-screen' }, header({ back: '#/settings', title: t("기록") }), h('div', { class: 'scroll hist-body' }, seg, pane));
  mount(scr);
  enableSwipeBack(scr, () => go('#/settings', { replace: true, back: true }), '#/settings');
  let alive = true, token = 0;
  const loading = () => pane.replaceChildren(h('div', { class: 'mini-loading' }, h('div', { class: 'spinner' })));
  const empty = (t, s) => pane.replaceChildren(h('div', { class: 'empty' }, h('div', { class: 'big' }, t), s || ''));
  async function showStories(tk) {
    const live = myStories.filter(storyAlive).map((st) => ({ id: st.id, live: true, at: st.createdAt, st, video: !!st.video }));
    let arch = [];
    try {
      const snap = await getDocs(query(collection(db, 'storyArchive', me.uid, 'items'), orderBy('at', 'desc'), limit(150)));
      arch = snap.docs.map((d) => ({ id: d.id, live: false, at: d.data().at, thumb: d.data().thumb || '' }));
    } catch (e) { console.warn('보관함', e); }
    if (!alive || tk !== token) return;
    const all = [...live.reverse(), ...arch];
    if (!all.length) { empty(t("올린 스토리가 없어요"), t("프로필이나 메시지함에서 스토리를 올려 보세요.")); return; }
    // 날짜별로 묶어서 바둑판
    const groups = new Map();
    all.forEach((it) => { const k = fmtDay(it.at); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(it); });
    pane.replaceChildren(...[...groups].map(([day, items]) => h('div', { class: 'hist-day' }, h('div', { class: 'hist-dayh' }, day),
      h('div', { class: 'hist-grid' }, items.map((it) => {
        const tile = h('button', { class: 'hist-tile', type: 'button' }, it.live ? h('span', { class: 'hist-live' }, t("지금 올라감")) : '', it.video ? h('span', { class: 'hist-vid' }, '▶') : '');
        const setImg = (src) => { if (src) tile.style.backgroundImage = `url("${src}")`; };
        if (it.thumb) setImg(it.thumb);
        else {
          const ref = it.live ? doc(db, 'stories', it.id, 'media', 'main') : doc(db, 'storyArchive', me.uid, 'items', it.id, 'media', 'main');
          getDoc(ref).then((d) => setImg(d.exists() ? d.data().image : '')).catch(() => {});
        }
        tile.addEventListener('click', async () => {
          if (it.live) { openStoryViewer([{ uid: me.uid, stories: [it.st] }], 0); return; }
          const d = await getDoc(doc(db, 'storyArchive', me.uid, 'items', it.id, 'media', 'main')).catch(() => null);
          if (d?.exists()) showLightbox(d.data().image, it.at); else toast(t("사진을 불러오지 못했어요"));
        });
        return tile;
      })))));
  }
  async function showPosts(tk) {
    let rows = [];
    try {
      const s = await getDocs(query(collection(db, 'threads'), where('uid', '==', me.uid), limit(200)));
      rows = s.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => (a.id < b.id ? -1 : 1));
      await thLoadUsers([me.uid]);
    } catch (e) { console.warn(e); }
    if (!alive || tk !== token) return;
    if (!rows.length) { empty(t("올린 엽서가 없어요"), t("검색 탭의 연필 버튼으로 첫 엽서를 써 보세요.")); return; }
    pane.replaceChildren(h('div', { class: 'hist-count' }, tt("엽서 {0}개", rows.length)), ...rows.map((p) => thCard(p, { onDeleted: () => show('posts') })));
  }
  async function showLikes(tk) {
    let rows = [];
    try { rows = (await thRecentPool(true)).filter((p) => (p.likes || []).includes(me.uid)); } catch (e) { console.warn(e); }
    if (!alive || tk !== token) return;
    if (!rows.length) { empty(t("좋아요 누른 엽서가 없어요"), t("마음에 드는 엽서에 ♡를 눌러 보세요.")); return; }
    pane.replaceChildren(h('div', { class: 'hist-count' }, tt("좋아요 {0}개", rows.length)), ...rows.map((p) => thCard(p)), h('div', { class: 'mini-foot' }, t("최근 공개 엽서 300개 안에서 보여줘요.")));
  }
  // 내가 머핀 지도에 꽂은 핀. 누르면 지도에서 그 자리로 가서 핀이 열려요
  async function showPins(tk) {
    let rows = [], failed = false;
    await Promise.all(['mapPosts', 'mapPostsCF'].map((col) => getDocs(query(collection(db, col), where('uid', '==', me.uid)))
      .then((x) => { rows.push(...x.docs.map((d) => ({ id: d.id, cf: col === 'mapPostsCF', ...d.data() }))); }).catch((e) => { failed = true; console.warn(e); })));
    if (!alive || tk !== token) return;
    rows.sort((a, b) => ms(b.at) - ms(a.at));
    if (!rows.length) { if (failed) empty(t("목록을 볼 수 없어요.")); else empty(t("꽂은 핀이 없어요"), t("머핀 지도에서 첫 핀을 꽂아 보세요.")); return; }
    pane.replaceChildren(h('div', { class: 'hist-count' }, tt("머핀 핀 {0}개", rows.length)), ...rows.map((p) => pinRow(p)));
  }
  function show(k) {
    histTab = k; token++;
    seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.k === k));
    loading();
    (k === 'stories' ? showStories : k === 'posts' ? showPosts : k === 'pins' ? showPins : showLikes)(token);
  }
  for (const [k, l] of [['stories', t("스토리")], ['posts', t("엽서")], ['pins', t("머핀")], ['likes', t("좋아요")]]) seg.append(h('button', { type: 'button', 'data-k': k, onclick: () => show(k) }, l));
  if (!offTarget) show(histTab);
  return () => { alive = false; };
}

// 각 설정 화면
function viewSettingsPage(name) {
  setTabs(null);
  const pages = {
    privacy: [t("계정 공개 범위"), () => [privateSettingsRow()]],
    activity: [t("활동 상태"), () => [activitySettingsRow()]],
    appearance: [t("다크 모드"), () => [colorSchemeRows()]],
    notifications: [t("알림"), () => [pushSettingsRow()]],
    display: [t("리퀴드 글래스 효과"), () => [liquidGlassSettingsRow()]],
    password: [t("비밀번호"), () => [passwordSettingsRow()]],
    about: [t("앱 정보"), () => [
      h('div', { class: 'toggle-row' }, h('div', {}, h('div', { class: 't' }, t("앱 버전")), h('div', { class: 'd' }, t("새 버전이 나오면 앱을 다시 열 때 자동으로 업데이트돼요."))),
        h('div', { class: 'app-version', style: 'margin:0', onclick: versionTap }, APP_VERSION)),
      h('div', { class: 'app-version' }, fullscreenStatus()),
    ]],
  };
  const pg = pages[name];
  if (!pg) { go('#/settings'); return null; }
  mount(h('div', { class: 'screen' },
    header({ back: '#/settings', title: pg[0] }),
    h('div', { class: 'scroll' }, h('div', { class: 'form' }, ...pg[1]()))));
  return null;
}


// =====================================================================
//  ⑨ 전화 (음성 · 영상) — WebRTC로 폰끼리 직접 연결
//     연결 정보(offer/answer/ICE)만 Firestore의 calls 문서로 주고받아요.
// =====================================================================

// 연결을 도와주는 서버 목록. STUN은 무료 공개 서버예요.
// 데이터(LTE·5G)나 일부 와이파이에서 연결이 자주 실패하면 중계 서버(TURN)를 여기에 추가해요.
//   예) { urls: 'turn:서버주소:3478', username: '아이디', credential: '비밀번호' }
const ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
];
const RING_TIMEOUT = 45_000;

let activeCall = null;
const seenCalls = new Set();

// ---------- 소리 (벨소리 · 연결음) ----------
let audioCtx = null;
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* 무시 */ }
}
// 아이폰은 화면을 한 번 터치해야 소리를 낼 수 있어서, 터치할 때마다 소리를 준비해 둬요.
document.addEventListener('pointerdown', unlockAudio, { passive: true });

let toneTimer = null;
function beep(freqs, dur, vol = 0.12) {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  freqs.forEach((f) => {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.type = 'sine'; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(vol, t + 0.03);
    g.gain.setValueAtTime(vol, t + dur - 0.05);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(audioCtx.destination);
    o.start(t); o.stop(t + dur + 0.02);
  });
}
function startTone(kind) {
  stopTone();
  const play = kind === 'ring'
    ? () => { beep([880, 1320], 0.3); setTimeout(() => beep([880, 1320], 0.3), 420); if (navigator.vibrate) navigator.vibrate([400, 200, 400]); }
    : () => beep([440, 480], 1.1, 0.06);
  play();
  toneTimer = setInterval(play, kind === 'ring' ? 2400 : 3500);
}
function stopTone() {
  clearInterval(toneTimer); toneTimer = null;
  if (navigator.vibrate) navigator.vibrate(0);
}

// ---------- 화면 ----------
function fmtDuration(sec) {
  const m = Math.floor(sec / 60), s2 = sec % 60;
  return m >= 60 ? `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}:${String(s2).padStart(2, '0')}` : `${m}:${String(s2).padStart(2, '0')}`;
}

function buildCallUI(other, video) {
  mpPause();
  const remoteVideo = h('video', { class: 'call-remote', autoplay: true, playsinline: true });
  const localVideo = h('video', { class: 'call-local', autoplay: true, playsinline: true });
  localVideo.muted = true; // 내 목소리가 내 스피커로 나오지 않게
  const remoteAudio = h('audio', { autoplay: true });
  const status = h('div', { class: 'call-status' });
  const info = h('div', { class: 'call-info' },
    avatar(other, 108),
    h('div', { class: 'call-name' }, displayName(other)),
    status);
  const controls = h('div', { class: 'call-controls' });
  const root = h('div', { class: 'call' + (video ? ' video' : '') }, remoteVideo, localVideo, remoteAudio, info, controls);
  document.body.append(root);
  return { root, remoteVideo, localVideo, remoteAudio, status, controls };
}

function callBtn(iconName, label, onclick, cls = '') {
  return h('button', { class: 'call-btn ' + cls, onclick, 'aria-label': label },
    h('span', { class: 'circle', html: ICON[iconName] }), h('span', {}, label));
}

function renderCallControls(call) {
  const c = call.ui.controls;
  if (call.role === 'callee' && call.state === 'ringing') {
    c.replaceChildren(
      callBtn('hangup', t("거절"), () => hangup(call), 'red'),
      callBtn(call.video ? 'video' : 'phone', t("받기"), () => acceptCall(call), 'green'),
    );
    return;
  }
  const audioTrack = call.local?.getAudioTracks()[0];
  const videoTrack = call.local?.getVideoTracks()[0];
  const btns = [
    callBtn(call.muted ? 'micOff' : 'mic', call.muted ? t("음소거됨") : t("음소거"), () => {
      call.muted = !call.muted;
      if (audioTrack) audioTrack.enabled = !call.muted;
      renderCallControls(call);
    }, call.muted ? 'on' : ''),
  ];
  if (call.video) {
    btns.push(callBtn('camOff', call.camOff ? t("카메라 켜기") : t("카메라 끄기"), () => {
      call.camOff = !call.camOff;
      if (videoTrack) videoTrack.enabled = !call.camOff;
      call.ui.root.classList.toggle('cam-off', call.camOff);
      renderCallControls(call);
    }, call.camOff ? 'on' : ''));
    btns.push(callBtn('flip', t("전환"), () => flipCamera(call)));
  }
  btns.push(callBtn('hangup', t("종료"), () => hangup(call), 'red'));
  c.replaceChildren(...btns);
}

function setCallStatus(call, text) { call.ui.status.textContent = text; }

// ---------- 공통 ----------
function newCall(fields) {
  const call = {
    id: null, ref: null, pc: null, local: null, remote: new MediaStream(),
    state: 'ringing', muted: false, camOff: false, facing: 'user',
    docReady: false, localCands: [], remoteCands: [], unsubs: [], timers: [],
    connectedAt: 0, finished: false, wakeLock: null, ...fields,
  };
  activeCall = call;
  return call;
}

function mediaErrorText(e) {
  const n = e?.name || '';
  if (n === 'NotAllowedError' || n === 'SecurityError') return t("마이크·카메라 권한을 허용해 주세요");
  if (n === 'NotFoundError') return t("마이크나 카메라를 찾을 수 없어요");
  if (n === 'NotReadableError') return t("다른 앱이 마이크·카메라를 쓰고 있어요");
  return t("마이크·카메라를 켤 수 없어요");
}

async function getMedia(video, facing = 'user') {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    video: video ? { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
  });
}

function attachLocal(call) {
  if (call.video) {
    call.ui.localVideo.srcObject = call.local;
    call.ui.localVideo.play().catch(() => {});
  }
}

function setupPeer(call, mySide) {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  call.pc = pc;
  call.local.getTracks().forEach((t) => pc.addTrack(t, call.local));
  pc.ontrack = (e) => {
    if (!call.remote.getTracks().includes(e.track)) call.remote.addTrack(e.track);
    const el = call.video ? call.ui.remoteVideo : call.ui.remoteAudio;
    if (el.srcObject !== call.remote) el.srcObject = call.remote;
    el.play().catch(() => {});
  };
  pc.onicecandidate = (e) => {
    if (!e.candidate) return;
    const c = e.candidate.toJSON();
    if (call.docReady) addDoc(collection(call.ref, mySide), c).catch(() => {});
    else call.localCands.push(c);
  };
  const onState = () => {
    const st = pc.connectionState || pc.iceConnectionState;
    if (st === 'connected' || st === 'completed') onConnected(call);
    else if (st === 'failed') hangup(call, t("연결할 수 없어요. 와이파이나 데이터 환경 때문일 수 있어요."));
    else if (st === 'disconnected' && call.state === 'connected') setCallStatus(call, t("연결이 불안정해요..."));
  };
  pc.onconnectionstatechange = onState;
  pc.oniceconnectionstatechange = onState;
}

function flushLocalCands(call, mySide) {
  call.docReady = true;
  call.localCands.splice(0).forEach((c) => addDoc(collection(call.ref, mySide), c).catch(() => {}));
}

async function addRemoteCand(call, c) {
  if (!call.pc || call.finished) return;
  if (!call.pc.remoteDescription) { call.remoteCands.push(c); return; }
  try { await call.pc.addIceCandidate(c); } catch (e) { console.warn('ICE', e); }
}
async function flushRemoteCands(call) {
  for (const c of call.remoteCands.splice(0)) {
    try { await call.pc.addIceCandidate(c); } catch (e) { console.warn('ICE', e); }
  }
}

function listenCandidates(call, side) {
  call.unsubs.push(onSnapshot(collection(call.ref, side), (s) => {
    s.docChanges().forEach((ch) => { if (ch.type === 'added') addRemoteCand(call, ch.doc.data()); });
  }, () => {}));
}

async function onConnected(call) {
  if (call.state === 'connected' || call.finished) {
    if (call.state === 'connected') call.ui.root.classList.add('connected');
    return;
  }
  call.state = 'connected';
  call.connectedAt = Date.now();
  stopTone();
  call.ui.root.classList.add('connected');
  const tick = () => setCallStatus(call, fmtDuration(Math.floor((Date.now() - call.connectedAt) / 1000)));
  tick();
  call.timers.push(setInterval(tick, 1000));
  try { call.wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 무시 */ }
}

function watchCallDoc(call) {
  call.unsubs.push(onSnapshot(call.ref, async (s) => {
    const d = s.data();
    if (!d || call.finished) return;
    // 건 사람: 상대가 받으면 응답(answer)을 연결에 넣음
    if (call.role === 'caller' && d.answer && !call.pc.remoteDescription && !call.settingRemote) {
      call.settingRemote = true;
      try {
        await call.pc.setRemoteDescription(d.answer);
        await flushRemoteCands(call);
      } catch (e) { console.error(e); hangup(call, t("연결에 실패했어요")); return; }
    }
    if (d.status === 'accepted') {
      if (call.role === 'caller' && call.state === 'ringing') {
        call.state = 'connecting';
        stopTone();
        call.timers.forEach(clearTimeout);
        setCallStatus(call, t("연결 중..."));
      }
      if (call.role === 'callee' && call.state === 'ringing' && !call.accepting) {
        finishCall(call, t("다른 기기에서 받았어요"));
      }
    }
    if (['ended', 'declined', 'missed', 'canceled', 'busy'].includes(d.status)) {
      if (d.status === 'busy') toast(tt("{0}님이 다른 통화 중이에요", displayName(call.other)), 3500);
      const msg = {
        busy: t("상대방이 통화 중이에요"),
        ended: t("통화가 종료됐어요"),
        declined: t("상대방이 전화를 받을 수 없어요"),
        missed: t("응답이 없어요"),
        canceled: t("부재중 전화"),
      }[d.status];
      finishCall(call, msg);
    }
  }, () => {}));
}

// ---------- 전화 걸기 ----------
async function startCall(otherUid, video) {
  if (activeCall) { toast(t("이미 통화 중이에요")); return; }
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    toast(t("이 브라우저에서는 통화를 할 수 없어요")); return;
  }
  unlockAudio();
  const other = await getUser(otherUid, true);
  const ui = buildCallUI(other, video);
  const call = newCall({ role: 'caller', other, video, ui });
  setCallStatus(call, t("준비 중..."));
  renderCallControls(call);
  try {
    call.local = await getMedia(video);
  } catch (e) { finishCall(call, mediaErrorText(e)); return; }
  if (call.finished) { call.local.getTracks().forEach((t) => t.stop()); return; }
  attachLocal(call);
  renderCallControls(call);

  call.ref = doc(collection(db, 'calls'));
  call.id = call.ref.id;
  setupPeer(call, 'callerCandidates');
  try {
    const offer = await call.pc.createOffer();
    await call.pc.setLocalDescription(offer);
    await setDoc(call.ref, {
      caller: me.uid, callee: otherUid, video, status: 'ringing',
      offer: { type: offer.type, sdp: offer.sdp }, createdAt: serverTimestamp(),
    });
  } catch (e) {
    console.error(e);
    const privateBlock = String(e?.code || '').includes('permission');
    finishCall(call, privateBlock ? t("비공개 계정이라 전화할 수 없어요. 팔로우가 수락되면 걸 수 있어요.") : t("전화를 걸 수 없어요"));
    return;
  }
  if (call.finished) return;
  flushLocalCands(call, 'callerCandidates');
  notifyServer({ type: 'call', callId: call.id }); // 앱이 꺼져 있어도 알림이 가게
  setCallStatus(call, video ? t("영상 통화 거는 중...") : t("전화 거는 중..."));
  startTone('ringback');
  watchCallDoc(call);
  listenCandidates(call, 'calleeCandidates');
  call.timers.push(setTimeout(() => { if (call.state === 'ringing') hangup(call); }, RING_TIMEOUT));
}

// ---------- 전화 받기 ----------
async function showIncoming(id, data) {
  const ref = doc(db, 'calls', id);
  if (activeCall) { // 통화 중이면 자동으로 거절하고, 건 사람에게 '통화 중'이라고 알림
    updateDoc(ref, { status: 'busy', endedAt: serverTimestamp(), endedBy: me.uid }).catch(() => {});
    return;
  }
  const other = await getUser(data.caller);
  if (activeCall) return;
  const ui = buildCallUI(other, data.video);
  const call = newCall({ role: 'callee', other, video: !!data.video, ui, id, ref, data, docReady: true });
  setCallStatus(call, data.video ? t("영상 통화가 왔어요") : t("음성 통화가 왔어요"));
  renderCallControls(call);
  startTone('ring');
  watchCallDoc(call);
  call.timers.push(setTimeout(() => { if (call.state === 'ringing') finishCall(call, t("부재중 전화")); }, RING_TIMEOUT + 5000));
}

async function acceptCall(call) {
  if (call.accepting) return;
  call.accepting = true;
  stopTone();
  unlockAudio();
  setCallStatus(call, t("연결 중..."));
  call.ui.controls.replaceChildren(callBtn('hangup', t("종료"), () => hangup(call), 'red'));
  try {
    call.local = await getMedia(call.video);
  } catch (e) {
    updateDoc(call.ref, { status: 'declined', endedAt: serverTimestamp(), endedBy: me.uid }).catch(() => {});
    finishCall(call, mediaErrorText(e));
    return;
  }
  if (call.finished) { call.local.getTracks().forEach((t) => t.stop()); return; }
  attachLocal(call);
  setupPeer(call, 'calleeCandidates');
  try {
    await call.pc.setRemoteDescription(call.data.offer);
    const answer = await call.pc.createAnswer();
    await call.pc.setLocalDescription(answer);
    call.state = 'connecting';
    await updateDoc(call.ref, { answer: { type: answer.type, sdp: answer.sdp }, status: 'accepted', acceptedAt: serverTimestamp() });
  } catch (e) {
    console.error(e);
    finishCall(call, t("연결에 실패했어요"));
    return;
  }
  listenCandidates(call, 'callerCandidates');
  renderCallControls(call);
}

// ---------- 카메라 전환 ----------
async function flipCamera(call) {
  if (!call.video || !call.local) return;
  const next = call.facing === 'user' ? 'environment' : 'user';
  try {
    const s2 = await navigator.mediaDevices.getUserMedia({ video: { facingMode: next } });
    const newTrack = s2.getVideoTracks()[0];
    const old = call.local.getVideoTracks()[0];
    const sender = call.pc?.getSenders().find((x) => x.track && x.track.kind === 'video');
    if (sender) await sender.replaceTrack(newTrack);
    if (old) { call.local.removeTrack(old); old.stop(); }
    newTrack.enabled = !call.camOff;
    call.local.addTrack(newTrack);
    call.facing = next;
    call.ui.root.classList.toggle('rear', next === 'environment');
    call.ui.localVideo.srcObject = call.local;
  } catch (e) { console.error(e); toast(t("카메라를 전환할 수 없어요")); }
}

// ---------- 끊기 ----------
function hangup(call, msg) {
  if (call.finished) return;
  let status = 'ended';
  if (call.state === 'ringing') status = call.role === 'caller' ? 'canceled' : 'declined';
  if (call.ref && call.docReady) {
    updateDoc(call.ref, { status, endedAt: serverTimestamp(), endedBy: me.uid }).catch(() => {});
  }
  finishCall(call, msg || (status === 'canceled' ? t("전화를 취소했어요") : status === 'declined' ? t("전화를 거절했어요") : t("통화가 종료됐어요")));
}

function finishCall(call, msg) {
  if (call.finished) return;
  call.finished = true;
  const wasConnected = call.connectedAt > 0;
  const duration = wasConnected ? Math.floor((Date.now() - call.connectedAt) / 1000) : 0;
  call.state = 'ended';
  stopTone();
  call.timers.forEach((t) => { clearTimeout(t); clearInterval(t); });
  call.unsubs.forEach((u) => u());
  call.local?.getTracks().forEach((t) => t.stop());
  try { call.pc?.close(); } catch { /* 무시 */ }
  try { call.wakeLock?.release(); } catch { /* 무시 */ }
  if (activeCall === call) activeCall = null;

  // 대화방에 통화 기록 남기기 (건 사람만, 실제로 전화를 건 경우만)
  if (call.role === 'caller' && call.docReady) logCall(call, wasConnected, duration);

  call.ui.root.classList.remove('connected');
  call.ui.controls.replaceChildren();
  setCallStatus(call, msg || t("통화가 종료됐어요"));
  setTimeout(() => {
    call.ui.root.classList.add('closing');
    setTimeout(() => call.ui.root.remove(), 250);
  }, 1300);
}

async function logCall(call, connected, duration) {
  const cid = dmId(me.uid, call.other.uid);
  const kind = call.video ? tk("영상 통화") : tk("음성 통화"); // 저장되는 글자라 한국어 원문
  const text = connected ? `${kind} · ${fmtDuration(duration)}` : tk("부재중 {0}", kind);
  try {
    const convRef = doc(db, 'conversations', cid);
    const exists = convs.some((c) => c.id === cid) || (await getDoc(convRef)).exists();
    if (!exists) return; // 아직 대화방이 없으면 기록은 생략
    const now = serverTimestamp();
    const b = writeBatch(db);
    b.set(doc(collection(convRef, 'messages')), { senderId: me.uid, text, system: true, createdAt: now });
    b.update(convRef, { updatedAt: now, lastMessage: { text, senderId: me.uid, at: now, system: true, image: false } });
    await b.commit();
  } catch (e) { console.warn('통화 기록', e); }
}


// =====================================================================
//  ⑩ 푸시 알림 — 앱이 꺼져 있어도 메시지·전화·팔로우 알림 받기
//     firebase-config.js에 PUSH_SERVER_URL(알림 서버 주소)이 있어야 작동해요.
// =====================================================================
const PUSH_SERVER = String(appConfig.PUSH_SERVER_URL || '').trim().replace(/\/+$/, '');

function isIOS() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}
function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
}
function b64ToBytes(b64) {
  const s = b64.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64.length + 3) % 4);
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
function pushFlagKey() { return `pushOn_${me?.uid}`; }

async function pushApi(path, body) {
  const token = await auth.currentUser.getIdToken();
  return fetch(PUSH_SERVER + path, {
    method: 'POST', keepalive: true,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// 상대방에게 알림 보내 달라고 서버에 요청 (실패해도 앱 동작에는 영향 없음)
function notifyServer(body) {
  if (!PUSH_SERVER || !auth.currentUser) return;
  pushApi('/notify', body).catch(() => {});
}

// 'no-server' | 'need-install' | 'unsupported' | 'blocked' | 'on' | 'off'
async function pushStatus() {
  if (!PUSH_SERVER) return 'no-server';
  if (isIOS() && !isStandalone()) return 'need-install';
  if (!pushSupported()) return 'unsupported';
  if (Notification.permission === 'denied') return 'blocked';
  if (Notification.permission !== 'granted') return 'off';
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    let flag = null;
    try { flag = localStorage.getItem(pushFlagKey()); } catch { /* 무시 */ }
    return sub && flag === '1' ? 'on' : 'off';
  } catch { return 'off'; }
}

async function enablePush() {
  const st = await pushStatus();
  if (st === 'no-server') throw new Error(t("알림 서버 주소가 아직 설정되지 않았어요"));
  if (st === 'need-install') throw new Error(t("아이폰은 홈 화면에 추가한 앱에서만 알림을 켤 수 있어요"));
  if (st === 'unsupported') throw new Error(t("이 기기·브라우저는 알림을 지원하지 않아요"));
  const perm = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
  if (perm !== 'granted') throw new Error(t("알림이 차단돼 있어요. 폰 설정에서 이 앱의 알림을 허용해 주세요"));
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    const res = await fetch(PUSH_SERVER + '/vapid');
    if (!res.ok) throw new Error(t("알림 서버에 연결할 수 없어요"));
    const { publicKey } = await res.json();
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
  }
  const r = await pushApi('/subscribe', { subscription: sub.toJSON() });
  if (!r.ok) {
    const msg = (await r.json().catch(() => ({}))).error;
    throw new Error(msg ? tt("알림 서버 등록 실패: {0}", msg) : t("알림 서버 등록 실패"));
  }
  lsSet(pushFlagKey(), '1'); lsSet(`${pushFlagKey()}_t`, String(Date.now())); lsSet(`${pushFlagKey()}_ep`, sub.endpoint);
}

async function disablePush() {
  lsSet(pushFlagKey(), '0'); // 직접 끈 것 (저절로 다시 켜지 않게)
  if (!pushSupported()) return;
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  if (!sub) return;
  if (PUSH_SERVER && auth.currentUser) await pushApi('/unsubscribe', { endpoint: sub.endpoint }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

// 앱을 열 때 하루에 한 번, 이 기기 정보를 서버에 다시 알려줌 (기기 정보가 바뀌었을 때 대비)
// 앱을 열 때마다 알림 등록 상태 점검:
// - 폰이 등록 정보를 바꿨거나 잃어버렸으면 다시 등록 (안드로이드에서 종종 생김)
// - 서버에는 바뀌었을 때, 또는 하루에 한 번 다시 알려줌
async function refreshPushSubscription() {
  try {
    if (!PUSH_SERVER || !pushSupported() || Notification.permission !== 'granted') return;
    // 폰에서 이미 허용했으면 다시 묻지 않고 켜 두기 (계정을 바꾸거나 다시 로그인해도). 설정에서 직접 끈 사람만 그대로
    if (lsGet(pushFlagKey()) !== '1') {
      if (lsGet(pushFlagKey()) === '0' || lsGet(`${pushFlagKey()}_t`)) return;
      lsSet(pushFlagKey(), '1');
    }
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const res = await fetch(PUSH_SERVER + '/vapid');
      if (!res.ok) return;
      const { publicKey } = await res.json();
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
    }
    const endpointKey = `${pushFlagKey()}_ep`;
    const last = Number(lsGet(`${pushFlagKey()}_t`)) || 0;
    if (lsGet(endpointKey) === sub.endpoint && Date.now() - last < 24 * 3600 * 1000) return;
    const r = await pushApi('/subscribe', { subscription: sub.toJSON() });
    if (r.ok) { lsSet(`${pushFlagKey()}_t`, String(Date.now())); lsSet(endpointKey, sub.endpoint); }
  } catch (e) { console.warn('알림 등록 점검', e); }
}

// 알림 서비스가 "지금 이 대화방 보고 있어?"라고 물으면 대답 (보고 있으면 알림 생략)
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'ping' && e.ports && e.ports[0]) {
      e.ports[0].postMessage({ active: !document.hidden && document.hasFocus(), hash: location.hash });
    }
  });
}

// ---------------------------------------------------------------------
//  앱 안 상단 알림 (인스타처럼 위에서 내려오는 배너)
//  앱을 켜 둔 동안엔 휴대폰 알림 대신 이걸로 보여줘요.
// ---------------------------------------------------------------------
let iabEl = null, iabTimer = null;
function showInAppBanner({ av, title, body, onTap }) {
  if (iabEl) { const old = iabEl; old.classList.remove('show'); setTimeout(() => old.remove(), 250); }
  clearTimeout(iabTimer);
  const el = h('div', { class: 'iab', role: 'status' },
    h('div', { class: 'iab-av' }, av || null),
    h('div', { class: 'iab-txt' }, h('div', { class: 'iab-t' }, title), body ? h('div', { class: 'iab-b' }, body) : null));
  iabEl = el;
  const hide = () => { if (iabEl === el) iabEl = null; clearTimeout(iabTimer); el.style.transform = ''; el.classList.remove('show', 'drag'); setTimeout(() => el.remove(), 260); };
  const arm = () => { clearTimeout(iabTimer); iabTimer = setTimeout(hide, 4200); };
  // 위로 쓸면 닫힘, 톡 누르면 이동
  let sy = null, dy = 0;
  el.addEventListener('pointerdown', (e) => { sy = e.clientY; dy = 0; clearTimeout(iabTimer); el.classList.add('drag'); try { el.setPointerCapture(e.pointerId); } catch { /* 무시 */ } });
  el.addEventListener('pointermove', (e) => { if (sy === null) return; dy = e.clientY - sy; el.style.transform = `translate3d(-50%, ${Math.min(dy * 0.35, dy)}px, 0)`; });
  const up = () => {
    if (sy === null) return;
    sy = null; el.classList.remove('drag');
    if (dy < -25) { hide(); return; }
    if (Math.abs(dy) < 8) { hide(); onTap?.(); return; }
    el.style.transform = ''; arm();
  };
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
  document.body.append(el);
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add('show')));
  if (navigator.vibrate) navigator.vibrate(12);
  arm();
}
// 머핀 지도(muffin-bridge.js)가 열려 있으면 먼저 닫고 이동 (지도는 '뒤로 가기'로 닫혀요)
function goClosingMap(hash) {
  go(hash); // 지도는 이제 탭이라, 다른 화면으로 가면 저절로 닫혀요
}
// 새 메시지 → 상단 알림 (지금 보고 있는 방·알림 끈 방·집중모드·화면 꺼짐이면 안 띄움)
const IAB_QUICK = { knock: [t("똑똑 🚪 노크했어요"), t("쾅쾅 🚪 노크했어요"), t("쾅쾅쾅! 🚪 세게 노크했어요")], plane: [t("✈️ 종이비행기가 나에게 꽂혔어요!"), t("✈️ 종이비행기가 나에게 꽂혔어요!"), t("✈️ 커다란 종이비행기가 나에게 꽂혔어요!")] };
async function bannerForConv(c) {
  const lm = c.lastMessage || {};
  if (document.hidden || !me || lm.senderId === me.uid || lm.system) return;
  if (location.hash === `#/c/${c.id}`) return;       // 지금 보고 있는 DM방은 아예 알리지 않음
  if (inFocus()) return;
  if (myBlocks.has(lm.senderId)) return;
  const quick = lm.quick && IAB_QUICK[lm.quick] ? IAB_QUICK[lm.quick][Math.min(3, Math.max(1, Number(lm.level) || 1)) - 1] : '';
  if (c.muted?.[me.uid] === true && !quick) return; // 알림 끈 방 (노크·종이비행기는 예외, 서버와 같게)
  const sender = await getUser(lm.senderId).catch(() => null);
  if (!sender || location.hash === `#/c/${c.id}`) return;
  const nickRaw = c.nicknames?.[lm.senderId];
  const nick = (typeof nickRaw === 'string' && nickRaw.trim()) ? nickRaw.trim() : displayName(sender);
  const text = quick || (lm.audio ? t("🎤 음성 메시지를 보냈어요") : lm.image ? t("사진을 보냈어요") : (lm.story ? tt("스토리에 답장: {0}", lm.text || '') : (lm.system ? tAuto(lm.text || '') : tPreview(lm.text || ''))));
  let title, body;
  if ((c.requestFor || []).includes(me.uid)) { title = t("메시지 요청"); body = tt("{0}님이 메시지를 보냈어요", displayName(sender)); }
  else if (c.isGroup) { title = c.name || t("그룹 채팅"); body = `${nick}: ${text}`; }
  else { title = nick; body = text; }
  showInAppBanner({ av: avatar(sender, 40), title, body: String(body).slice(0, 120), onTap: () => goClosingMap(`#/c/${c.id}`) });
}

// 앱을 화면에 켜 둔 동안 알림 서버에 알려서, 휴대폰 알림 대신 앱 안 알림을 쓰게 해요 (아이폰도 동작)
let fgOn = null, fgTimer = null;
function setForeground(on) {
  if (!PUSH_SERVER || !auth.currentUser || !me) return;
  fgOn = on;
  pushApi('/presence', { fg: on }).catch(() => {});
}
function startForegroundBeat() {
  const onVis = () => setForeground(!document.hidden);
  const onHide = () => setForeground(false);
  document.addEventListener('visibilitychange', onVis);
  window.addEventListener('pagehide', onHide);
  clearInterval(fgTimer);
  fgTimer = setInterval(() => { if (!document.hidden) setForeground(true); }, 90_000);
  if (!document.hidden) setForeground(true);
  return () => {
    clearInterval(fgTimer); fgTimer = null;
    document.removeEventListener('visibilitychange', onVis);
    window.removeEventListener('pagehide', onHide);
    if (fgOn) setForeground(false);
  };
}

// 알림을 누르면 열린 앱이 그 화면으로 이동
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'open' && typeof e.data.url === 'string' && me) {
      const u = e.data.url, m = u.match(/^#\/pin\/(cf|all)\/([\w-]+)$/);
      if (IOS_TOUCH || (isHome(location.hash || HOME) && !isHome(u))) markAutoEntry();
      if (m) openPin(m[2], m[1] === 'cf'); else go(u);
    }
  });
}

// 설정 화면의 "알림" 줄
function pushSettingsRow() {
  const desc = h('div', { class: 'd' }, t("확인 중..."));
  const btn = h('button', { class: 'btn sm' }, '...');
  const extra = h('div', { class: 'push-extra' });
  const row = h('div', { class: 'toggle-row push-row' }, h('div', { style: 'flex:1;min-width:0' }, h('div', { class: 't' }, t("알림")), desc, extra), btn);
  async function refresh() {
    const st = await pushStatus();
    btn.disabled = false;
    btn.style.display = '';
    btn.className = 'btn sm';
    const texts = {
      'no-server': [t("알림 서버가 아직 연결되지 않았어요."), null],
      'need-install': [t("아이폰은 홈 화면에 추가한 앱에서만 알림을 받을 수 있어요."), null],
      unsupported: [t("이 기기·브라우저는 알림을 지원하지 않아요."), null],
      blocked: [t("알림이 차단돼 있어요. 폰 설정에서 이 앱의 알림을 허용해 주세요."), null],
      on: [t("메시지·전화·팔로우 알림을 받고 있어요."), t("끄기")],
      off: [t("앱이 꺼져 있어도 메시지·전화·팔로우 알림을 받아요."), t("켜기")],
    }[st];
    desc.textContent = texts[0];
    extra.replaceChildren();
    if (st === 'on') {
      const testBtn = h('button', { class: 'btn sm' }, t("테스트 알림 보내기"));
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        try {
          await refreshPushSubscription();
          const r = await pushApi('/test', {});
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.error || t("서버 오류"));
          toast(j.sent ? t("테스트 알림을 보냈어요. 몇 초 안에 오는지 확인해 보세요.") : t("이 기기가 서버에 등록돼 있지 않아요. 알림을 껐다가 다시 켜 주세요."), 4000);
        } catch (e) { toast(tt("테스트 실패: {0}", e.message || e), 4000); }
        setTimeout(() => { testBtn.disabled = false; }, 5000);
      });
      extra.append(testBtn);
      if (/Android/i.test(navigator.userAgent)) {
        extra.append(h('details', { class: 'android-tips' },
          h('summary', {}, t("안드로이드(삼성)에서 알림이 늦거나 안 오면")),
          h('ol', {},
            h('li', {}, t("설정 → 애플리케이션 → Chrome (홈 화면에 추가했다면 inbox도) → 배터리 → "), h('b', {}, t("제한 없음"))),
            h('li', {}, t("설정 → 배터리 → 백그라운드 사용 제한 → "), h('b', {}, t("사용하지 않는 앱을 절전 상태로 전환 끄기")), t(", 절전·깊은 절전 앱 목록에서 Chrome 빼기")),
            h('li', {}, t("설정 → 알림 → 앱 알림에서 Chrome과 inbox 켜기")),
            h('li', {}, t("Chrome → ⋮ → 설정 → 사이트 설정 → 알림에서 이 앱 주소 허용")),
            h('li', {}, t("방해 금지 모드가 켜져 있지 않은지 확인")))));
      }
    }
    if (!texts[1]) { btn.style.display = 'none'; return; }
    btn.textContent = texts[1];
    if (st === 'off') btn.classList.add('primary');
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        if (st === 'on') { await disablePush(); toast(t("이 기기의 알림을 껐어요")); }
        else { await enablePush(); toast(t("알림을 켰어요")); }
      } catch (e) { console.error(e); toast(e.message || t("알림 설정에 실패했어요"), 3500); }
      refresh();
    };
  }
  refresh();
  return row;
}

// 메시지함 위쪽 "알림 켜기" 안내 (한 번 닫으면 안 보임)
function pushTipBanner() {
  if (!PUSH_SERVER || !pushSupported() || (isIOS() && !isStandalone())) return null;
  if (Notification.permission !== 'default') return null;
  try { if (localStorage.getItem(`pushTipClosed_${me.uid}`) === '1') return null; } catch { /* 무시 */ }
  const close = () => { tip.remove(); try { localStorage.setItem(`pushTipClosed_${me.uid}`, '1'); } catch { /* 무시 */ } };
  const tip = h('div', { class: 'install-tip push-tip' },
    h('div', { style: 'flex:1' }, h('b', {}, t("알림 켜기 ")), t("앱이 꺼져 있어도 메시지와 전화를 놓치지 않아요.")),
    h('button', { class: 'btn sm primary', style: 'font-size:13px', onclick: async () => {
      try { await enablePush(); toast(t("알림을 켰어요")); close(); }
      catch (e) { toast(e.message || t("알림을 켜지 못했어요"), 3500); }
    } }, t("켜기")),
    h('button', { 'aria-label': t("닫기"), onclick: close }, '×'),
  );
  return tip;
}


// =====================================================================
//  ⑪ 계정 탈퇴
// =====================================================================
function viewDeleteAccount() {
  setTabs(null);
  const pw = h('input', { class: 'field', type: 'password', placeholder: t("비밀번호"), autocomplete: 'current-password' });
  const err = h('div', { class: 'error' });
  const btn = h('button', { class: 'btn block danger-fill', disabled: true }, t("계정 영구 삭제"));
  const progress = h('div', { class: 'hint', style: 'text-align:center;min-height:18px' });
  pw.addEventListener('input', () => { btn.disabled = pw.value.length < 6; err.textContent = ''; });

  btn.addEventListener('click', async () => {
    if (!confirm(t("정말 탈퇴할까요? 되돌릴 수 없어요."))) return;
    btn.disabled = true; pw.disabled = true; err.textContent = '';
    try {
      await deleteAccount(pw.value, (t) => { progress.textContent = t; });
      toast(t("계정이 삭제됐어요. 그동안 고마웠어요!"), 3500);
    } catch (e) {
      console.error(e);
      const c = e?.code || '';
      err.textContent = c.includes('invalid-credential') || c.includes('wrong-password')
        ? t("비밀번호가 틀렸어요.")
        : c.includes('too-many-requests') ? t("시도가 너무 많아요. 잠시 후 다시 해 주세요.")
          : tt("탈퇴하지 못했어요: {0}", e?.message || c);
      progress.textContent = '';
      btn.disabled = false; pw.disabled = false;
    }
  });

  mount(h('div', { class: 'screen' },
    header({ back: '#/settings', title: t("계정 탈퇴") }),
    h('div', { class: 'scroll' }, h('div', { class: 'form' },
      h('div', { class: 'delete-box' },
        h('div', { class: 'delete-title' }, tt("{0} 계정을 삭제할까요?", me.username)),
        h('ul', {},
          h('li', {}, t("프로필, 프로필 사진, 팔로워·팔로잉 관계가 모두 삭제돼요.")),
          h('li', {}, t("참여 중인 그룹 채팅방에서 나가게 돼요.")),
          h('li', {}, t("내가 보낸 메시지는 상대방 대화방에 남아 있고, 이름은 \"탈퇴한 사용자\"로 보여요.")),
          h('li', {}, tt("아이디 \"{0}\"는 다른 사람이 새로 가입할 때 쓸 수 있게 돼요.", me.username)),
          h('li', {}, h('b', {}, t("삭제한 계정은 되돌릴 수 없어요."))),
        )),
      h('div', { class: 'label' }, t("확인을 위해 비밀번호를 입력해 주세요")),
      pw, err,
      h('div', { style: 'margin-top:16px' }, btn),
      progress,
    )),
  ));
}

async function deleteAccount(password, onProgress = () => {}) {
  const user = auth.currentUser;
  if (!user) throw new Error(t("로그인 상태가 아니에요"));
  const uid = me.uid;
  const username = me.username;

  // 1) 비밀번호 확인 (Firebase는 최근에 로그인한 사람만 계정을 지울 수 있어요)
  onProgress(t("비밀번호 확인 중..."));
  await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));

  // 2) 팔로우 관계 삭제
  onProgress(t("팔로우 정보 지우는 중..."));
  const [mine, theirs] = await Promise.all([
    getDocs(query(collection(db, 'follows'), where('follower', '==', uid))),
    getDocs(query(collection(db, 'follows'), where('followee', '==', uid))),
  ]);
  await runInBatches([...mine.docs, ...theirs.docs].map((d) => (b) => b.delete(d.ref)));

  // 머핀 핀(사진 포함) 삭제
  for (const col of ['mapPosts', 'mapPostsCF']) {
    try {
      const mp = await getDocs(query(collection(db, col), where('uid', '==', uid)));
      await runInBatches(mp.docs.flatMap((d) => [...(d.data().img ? [(b) => b.delete(doc(d.ref, 'media', '0'))] : []), (b) => b.delete(d.ref)]));
    } catch (e) { console.warn('머핀 핀 정리', e); }
  }
  // 3-5) 내가 보낸 메시지 삭제 (1:1·그룹 모두, 탈퇴 안내 메시지는 남김)
  onProgress(t("보낸 메시지 지우는 중..."));
  for (const c of convs.filter((c2) => (c2.members || []).includes(uid))) {
    try {
      const ref = doc(db, 'conversations', c.id);
      const sent = await getDocs(query(collection(ref, 'messages'), where('senderId', '==', uid)));
      await runInBatches(sent.docs.filter((d) => !d.data().system).map((d) => (b) => b.delete(d.ref)));
      if (!c.isGroup && c.lastMessage?.senderId === uid && !c.lastMessage?.system) {
        await updateDoc(ref, { lastMessage: { text: tk("메시지를 삭제했어요"), image: false, senderId: uid, at: serverTimestamp(), system: true } }).catch(() => {});
      }
    } catch (e) { console.warn('보낸 메시지 정리', c.id, e); }
  }
  // 3) 그룹 채팅방: "탈퇴했어요" 남기고 나가기 / 받은 메시지 요청은 삭제
  onProgress(t("채팅방 정리 중..."));
  const groups = convs.filter((c) => c.isGroup && c.members.includes(uid));
  const text = tk("{0}님이 탈퇴했어요", displayName(me));
  await runInBatches(groups.map((c) => (b) => {
    const ref = doc(db, 'conversations', c.id);
    const now = serverTimestamp();
    b.set(doc(collection(ref, 'messages')), { senderId: uid, text, system: true, createdAt: now });
    b.update(ref, { updatedAt: now, lastMessage: { text, senderId: uid, at: now, system: true, image: false } });
  }));
  await runInBatches(groups.map((c) => (b) => b.update(doc(db, 'conversations', c.id), { members: arrayRemove(uid) })));
  await runInBatches(convs.filter((c) => !c.isGroup && isRequestForMe(c)).map((c) => (b) => b.delete(doc(db, 'conversations', c.id))));

  // 3-2) 내 스토리 삭제
  await Promise.all(myStories.map((st) => deleteStory(st.id, st).catch(() => {})));
  // 3-3) 받은 질문 삭제
  try {
    const qs = await getDocs(collection(db, 'qna', uid, 'questions'));
    await runInBatches(qs.docs.map((d) => (b) => b.delete(d.ref)));
  } catch (e) { console.warn('Q&A 정리', e); }
  // 3-4) 내 담벼락 글 삭제
  try {
    const wp = await getDocs(collection(db, 'walls', uid, 'posts'));
    await runInBatches(wp.docs.map((d) => (b) => b.delete(d.ref)));
  } catch (e) { console.warn('담벼락 정리', e); }

  // 3-6) 스토리 보관함·하이라이트 삭제
  onProgress(t("보관함 지우는 중..."));
  try {
    const hls = await getDocs(collection(db, 'highlights', uid, 'list'));
    for (const hd of hls.docs) await deleteHighlight(hd.id).catch(() => {});
  } catch (e) { console.warn('하이라이트 정리', e); }
  try {
    const arch = await getDocs(collection(db, 'storyArchive', uid, 'items'));
    await runInBatches(arch.docs.flatMap((d) => [(b) => b.delete(doc(d.ref, 'media', 'main')), (b) => b.delete(d.ref)]));
  } catch (e) { console.warn('보관함 정리', e); }

  // 4) 이 기기 알림 끄기 + 아이디 로그인 정보 지우기
  await disablePush().catch(() => {});
  if (PUSH_SERVER) await pushApi('/login-id/remove', {}).catch(() => {});

  // 4-2) 인증 이메일 목록에서 빼기 (다른 계정이 이 이메일을 쓸 수 있게)
  try { if (user.email) await deleteDoc(doc(db, 'emails', await emailHash(user.email))); } catch { /* 무시 */ }
  try { await deleteDoc(doc(db, 'focusLog', uid)); } catch { /* 무시 */ }
  try { await deleteDoc(doc(db, 'myTowns', uid)); } catch { /* 무시 */ }
  try { // 친구에게 보이던 내 위치, 나에게 온 친구 위치
    const ls = await getDoc(doc(db, 'liveSet', uid)), inbox = await getDocs(collection(db, 'liveTo', uid, 'from')).catch(() => ({ docs: [] }));
    await Promise.all([...(ls.exists() ? ls.data().sent || [] : []).map((v) => deleteDoc(doc(db, 'liveTo', v, 'from', uid)).catch(() => {})), ...inbox.docs.map((d) => deleteDoc(d.ref).catch(() => {}))]);
    await deleteDoc(doc(db, 'liveSet', uid));
  } catch { /* 무시 */ }
  try { await deleteDoc(doc(db, 'storyOpen', uid)); } catch { /* 무시 */ }
  try { await deleteDoc(doc(db, 'storyHide', uid)); } catch { /* 무시 */ }
  try { const mm = await getDocs(collection(db, 'memos', uid, 'items')); await runInBatches(mm.docs.map((d) => (b) => b.delete(d.ref))); } catch { /* 무시 */ }
  try { const sv = await getDocs(collection(db, 'saves', uid, 'items')); await runInBatches(sv.docs.map((d) => (b) => b.delete(d.ref))); } catch { /* 무시 */ }
  try { const nf = await getDocs(collection(db, 'notifs', uid, 'items')); await runInBatches(nf.docs.map((d) => (b) => b.delete(d.ref))); } catch { /* 무시 */ }
  try {
    const tt = await getDocs(query(collection(db, 'threads'), where('uid', '==', uid)));
    const media = tt.docs.flatMap((d) => { const v = d.data().video || d.data().music; return v?.id ? Array.from({ length: Math.min(FILE_MAX_CHUNKS, v.n || 0) }, (_, i) => (b) => b.delete(doc(db, 'tmedia', `${v.id}_${i}`))) : []; });
    await runInBatches([...media, ...tt.docs.map((d) => (b) => b.delete(d.ref))]);
  } catch { /* 무시 */ }

  // 5) 프로필과 아이디 삭제
  onProgress(t("계정 삭제 중..."));
  const b = writeBatch(db);
  b.delete(doc(db, 'usernames', username));
  b.delete(doc(db, 'users', uid));
  await b.commit();

  // 6) 로그인 계정 삭제 → 자동으로 로그인 화면으로
  navStack.length = 0;
  history.replaceState(null, '', HOME);
  await deleteUser(user);
  removeAccount(ACTIVE_APP);
  const rest = loadAccounts();
  if (rest.length) switchAccount(rest[0].app, { force: true });
}

// Firestore 한 번에 최대 500개 작업이라 나눠서 처리
async function runInBatches(ops, size = 400) {
  for (let i = 0; i < ops.length; i += size) {
    const b = writeBatch(db);
    ops.slice(i, i + size).forEach((op) => op(b));
    await b.commit();
  }
}


// =====================================================================
//  ⑫ 프로필 사진 꾹 누르면 크게 보기 (누르고 있는 동안만, 떼면 닫힘)
// =====================================================================
function enableAvatarPeek(el, user) {
  el.classList.add('peekable');
  let timer = null;
  let overlay = null;
  let startX = 0, startY = 0;

  const open = () => {
    timer = null;
    el.dataset.peeked = '1';
    if (navigator.vibrate) navigator.vibrate(10);
    const size = Math.round(Math.min(frameBox().width * 0.74, 340));
    const big = avatar(user, size);
    big.classList.add('peek-avatar');
    overlay = h('div', { class: 'peek' }, big);
    document.body.append(overlay);
    requestAnimationFrame(() => requestAnimationFrame(() => overlay && overlay.classList.add('show')));
  };
  const close = () => {
    clearTimeout(timer); timer = null;
    el.classList.remove('pressing');
    if (!overlay) return;
    const o = overlay; overlay = null;
    o.classList.remove('show');
    o.classList.add('hide');
    setTimeout(() => o.remove(), 220);
  };

  el.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    el.dataset.peeked = '';
    startX = e.clientX; startY = e.clientY;
    el.classList.add('pressing');           // 살짝 눌리는 모션
    timer = setTimeout(open, 280);           // 꾹 누르면 크게
    try { el.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
  });
  el.addEventListener('pointermove', (e) => {
    // 누르자마자 손가락을 움직이면(스크롤 등) 취소
    if (timer && Math.hypot(e.clientX - startX, e.clientY - startY) > 10) close();
  });
  ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((t) => el.addEventListener(t, close));
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  return el;
}


// =====================================================================
//  ⑬ 스토리 (24시간 뒤 사라짐) — 일반: 초록 테두리 / 친한 친구: 보라 테두리
// =====================================================================
const STORY_MS = 5000;           // 사진 한 장 보여주는 시간
let storiesFeed = [];            // 내가 볼 수 있는 남의 스토리
let myStories = [];              // 내 스토리

function storyAlive(st) { return ms(st.expiresAt) > Date.now(); }

function startStories() {
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'stories'), where('audience', 'array-contains', me.uid)),
    (s2) => {
      storiesFeed = s2.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      convWatchers.forEach((f) => f());
    },
    (e) => console.error('스토리', e),
  ));
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'stories'), where('author', '==', me.uid)),
    (s2) => {
      const all = s2.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      // 기한이 지난 내 스토리는 정리 (서버가 없어서 올린 사람이 직접 지워요)
      // → 지우기 전에 '보관함'(나만 보는 곳)에 옮겨 두어 나중에 하이라이트로 만들 수 있게 (옮기기에 실패하면 다음에 다시)
      all.filter((st) => st.expiresAt && !storyAlive(st)).forEach((st) => archiveStory(st).then(() => deleteStory(st.id, st)).catch(() => {}));
      myStories = all.filter((st) => !st.expiresAt || storyAlive(st)).sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
      convWatchers.forEach((f) => f());
    },
    (e) => console.error('내 스토리', e),
  ));
}

// 본 스토리 기억 (이 기기 기준)
function seenKeyStories() { return `seenStories_${me?.uid}`; }
function getSeenStories() {
  try { return new Set(JSON.parse(localStorage.getItem(seenKeyStories()) || '[]')); } catch { return new Set(); }
}
function markStorySeen(id) {
  const set = getSeenStories();
  if (set.has(id)) return;
  set.add(id);
  try { localStorage.setItem(seenKeyStories(), JSON.stringify([...set].slice(-400))); } catch { /* 무시 */ }
}

// 사람별로 묶기: [{ uid, stories, unseen, unseenCF, latest }]
function storyGroups() {
  const seen = getSeenStories();
  const by = new Map();
  storiesFeed.filter(storyAlive).forEach((st) => {
    if (st.author === me.uid || myBlocks.has(st.author)) return;
    if (!by.has(st.author)) by.set(st.author, []);
    by.get(st.author).push(st);
  });
  const groups = [...by.entries()].map(([uid, list]) => {
    list.sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
    const unseenList = list.filter((st) => !seen.has(st.id));
    return {
      uid, stories: list,
      unseen: unseenList.length > 0,
      unseenCF: unseenList.some((st) => st.closeFriends),
      latest: ms(list[list.length - 1].createdAt),
    };
  });
  // 안 본 스토리 먼저, 그다음 최신순
  groups.sort((a, b) => (b.unseen - a.unseen) || (b.latest - a.latest));
  return groups;
}

function storyRing(content, kind) {
  // kind: 'green' | 'purple' | 'seen' | 'none'
  return h('div', { class: `story-ring ${kind}` }, h('div', { class: 'story-gap' }, content));
}

// 스토리 카드 묶음: 친구 스토리가 뒤로 겹겹이 쌓이고, 옆으로 밀면 맨 앞 카드가 빠지면서 다음 카드가 나와요 (끝나면 처음으로)
const storyCardImg = new Map(); // 스토리 id → 사진 (한 번 받은 건 다시 받지 않음)
function loadStoryCard(st) {
  if (!storyCardImg.has(st.id)) {
    if (storyCardImg.size > 40) storyCardImg.delete(storyCardImg.keys().next().value);
    storyCardImg.set(st.id, getDoc(doc(db, 'stories', st.id, 'media', 'main')).then((d) => (d.exists() ? d.data().image : null)).catch(() => { storyCardImg.delete(st.id); return null; }));
  }
  return storyCardImg.get(st.id);
}
const STORY_PLUS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 6v12M6 12h12"/></svg>';
function renderStoryTray(tray) {
  const groups = storyGroups();
  const mine = myStories.filter(storyAlive);
  const seen = getSeenStories();
  const sig = JSON.stringify([me.username, (me.photo || '').length, mine.map((s) => [s.id, seen.has(s.id)]), groups.map((g) => [g.uid, g.unseen, g.unseenCF, g.stories.map((s) => s.id)])]);
  if (tray._sig === sig) return; // 바뀐 게 없으면 그대로 (밀던 자리 유지)
  tray._sig = sig;
  tray._stop?.();
  const paint = (el, st) => loadStoryCard(st).then((src) => { if (src) { el.style.backgroundImage = `url("${src}")`; el.classList.add('has-img'); } });

  // 내 스토리
  const n = groups.length;
  const myKind = !mine.length ? 'none' : mine.some((st) => !seen.has(st.id) && st.closeFriends) ? 'purple' : mine.some((st) => !seen.has(st.id)) ? 'green' : 'seen';
  const myBg = h('i', { class: 'sd-bg' });
  if (mine.length) paint(myBg, mine[mine.length - 1]);
  const my = h('div', { class: 'sd-mine' + (mine.length ? ' has' : '') + (n ? '' : ' wide') },
    h('button', { class: 'sd-mine-main', 'aria-label': t("내 스토리"), onclick: () => (mine.length ? openStoryViewer([{ uid: me.uid, stories: mine }], 0) : openStoryComposer()) },
      myBg, storyRing(avatar(me, 38), myKind), h('span', { class: 'sd-mine-t' }, t("내 스토리"), n ? null : h('small', {}, t("오늘의 순간을 올려 보세요")))),
    h('button', { class: 'sd-add', 'aria-label': t("스토리 추가"), onclick: () => openStoryComposer(), html: STORY_PLUS }));
  if (!n) { tray.replaceChildren(my); return; }

  // 친구 스토리 카드
  const deck = h('div', { class: 'sd-deck' });
  const cards = groups.map((g, i) => {
    const bg = h('i', { class: 'sd-bg' }), av = h('div', { class: 'sd-av' }), name = h('b', {}, ' ');
    const last = g.stories.find((s) => !seen.has(s.id)) || g.stories[g.stories.length - 1];
    const cnt = g.stories.filter((s) => !seen.has(s.id)).length;
    const el = h('button', { class: 'sd-card' + (g.unseen ? '' : ' seen'), type: 'button' }, bg, h('i', { class: 'sd-shade' }), av,
      h('span', { class: 'sd-txt' }, name, h('small', {}, !g.unseen ? timeAgo(last.createdAt) : g.unseenCF ? t("친한 친구 스토리") : tt("새 스토리 {0}개", cnt))));
    getUser(g.uid).then((u) => {
      av.replaceChildren(storyRing(avatar(u, 30), g.unseenCF ? 'purple' : g.unseen ? 'green' : 'seen'));
      name.textContent = u.displayName || u.username; el.setAttribute('aria-label', name.textContent);
    });
    el.addEventListener('click', () => { if (!moved) openStoryViewer(groups, i); });
    return { el, load: () => { if (!el._ld) { el._ld = 1; paint(bg, last); } } };
  });
  deck.append(...cards.map((c) => c.el));
  tray.replaceChildren(my, deck);

  const loop = n > 2, peek = Math.min(n - 1, 3), GAP = 44;
  let pos = 0, raf = 0, moved = false, W = 0;
  const draw = () => {
    W = deck.clientWidth || W; if (!W) return;
    const cw = Math.min(W - peek * GAP, 280); // 넓은 화면에서는 카드가 너무 옆으로 퍼지지 않게
    cards.forEach((c, i) => {
      let k = i - pos; // 0 = 맨 앞, 양수 = 뒤, 음수 = 왼쪽으로 빠지는 중
      if (loop) { k = ((k % n) + n) % n; if (k > n - 1) k -= n; }
      const out = k < 0, vis = k > -1 && k < peek + 1, st = c.el.style;
      st.visibility = vis ? '' : 'hidden'; if (!vis) return;
      if (k < peek + 1) c.load();
      const s = out ? 1 : 1 - 0.085 * k;
      const x = out ? k * (cw + 60) : cw + GAP * Math.min(k, peek) - cw * s;
      st.width = `${cw}px`; st.zIndex = String(50 - Math.round(k * 10));
      st.transform = `translate3d(${x.toFixed(1)}px,0,0) scale(${s.toFixed(4)})${out ? ` rotate(${(k * 4).toFixed(2)}deg)` : ''}`;
      st.opacity = String(out ? Math.max(0, Math.min(1, (1 + k) * 2.2)) : k > peek ? Math.max(0, 1 - (k - peek) * 2) : 1);
      st.setProperty('--near', String(Math.max(0, 1 - Math.abs(k) * 1.6).toFixed(3)));
      st.setProperty('--far', String(Math.max(0, Math.min(k, 3) * 0.1).toFixed(3)));
    });
  };
  const settle = (to) => {
    cancelAnimationFrame(raf);
    if (REDUCED()) { pos = to; draw(); return; }
    let v = 0, last = performance.now();
    const step = (now) => { // 살짝 통통한 용수철
      const dt = Math.min(0.032, (now - last) / 1000); last = now;
      v += ((to - pos) * 210 - v * 23) * dt; pos += v * dt;
      if (Math.abs(to - pos) < 0.002 && Math.abs(v) < 0.02) { pos = loop ? ((to % n) + n) % n : to; draw(); return; }
      draw(); raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
  };
  let sx = 0, sy = 0, p0 = 0, mode = '', lx = 0, lt = 0, vx = 0;
  deck.addEventListener('pointerdown', (e) => { if (n < 2 || e.button > 0) return; cancelAnimationFrame(raf); sx = lx = e.clientX; sy = e.clientY; p0 = pos; mode = 'wait'; moved = false; vx = 0; lt = e.timeStamp; });
  deck.addEventListener('pointermove', (e) => {
    if (!mode) return;
    const dx = e.clientX - sx;
    if (mode === 'wait') { if (Math.abs(dx) < 7) return; if (Math.abs(e.clientY - sy) > Math.abs(dx)) { mode = ''; settle(Math.round(pos)); return; } mode = 'drag'; moved = true; try { deck.setPointerCapture(e.pointerId); } catch { /* 무시 */ } }
    const dt = e.timeStamp - lt; if (dt > 0) { vx = vx * 0.6 + ((e.clientX - lx) / dt) * 0.4; lx = e.clientX; lt = e.timeStamp; }
    pos = p0 - dx / Math.max(120, (W - peek * GAP) * 0.9);
    if (!loop) pos = pos < 0 ? pos * 0.25 : pos > n - 1 ? n - 1 + (pos - n + 1) * 0.25 : pos;
    draw();
  });
  const end = () => {
    if (!mode) return; const drag = mode === 'drag'; mode = '';
    let to = Math.round(pos);
    if (drag && Math.abs(vx) > 0.3) to = vx < 0 ? Math.floor(p0) + 1 : Math.ceil(p0) - 1;
    if (!loop) to = Math.max(0, Math.min(n - 1, to));
    if (drag && to !== Math.round(p0)) haptic();
    settle(to); setTimeout(() => { moved = false; }, 60);
  };
  deck.addEventListener('pointerup', end); deck.addEventListener('pointercancel', end);
  deck.addEventListener('focusin', (e) => { const i = cards.findIndex((c) => c.el === e.target); if (i >= 0 && !mode && e.target.matches(':focus-visible')) settle(i); });
  const ro = new ResizeObserver(draw); ro.observe(deck);
  tray._stop = () => { cancelAnimationFrame(raf); ro.disconnect(); };
  draw();
}

// ---------------------------------------------------------------------
//  스토리 올리기
// ---------------------------------------------------------------------
// =====================================================================
//  스토리 편집기 (인스타그램·스냅챗처럼)
//  - 필터 9가지: 사진을 옆으로 밀거나 아래 줄에서 골라요
//  - 사진: 두 손가락으로 옮기기·확대 (빈 곳은 흐린 배경)
//  - 글자(Aa) 여러 개: 색 10가지 · 모양 4가지(기본/박스/네온/타자기) · 크기 · 정렬
//  - 그리기(펜·형광펜·네온·지우개, 되돌리기) · 스티커(이모지·시간·날짜)
//  - 글자·스티커: 한 손가락 이동, 두 손가락 크기·회전, 아래 휴지통으로 끌면 삭제
//  ※ 필터는 픽셀을 직접 계산해요 (아이폰 사파리는 캔버스 필터를 지원하지 않아서)
// =====================================================================
const SE_W = 1080, SE_H = 1920; // 결과 사진 크기 (9:16)
const SE_FILTERS = [
  { id: 'none', name: t("원본"), p: {} },
  { id: 'vivid', name: t("선명"), p: { c: 1.18, s: 1.35, b: 1.02 } },
  { id: 'warm', name: t("따뜻하게"), p: { warm: 0.10, s: 1.12, b: 1.03 } },
  { id: 'cool', name: t("차갑게"), p: { warm: -0.10, s: 0.92, c: 1.05 } },
  { id: 'mono', name: t("흑백"), p: { gray: 1, c: 1.15 } },
  { id: 'vintage', name: t("빈티지"), p: { sepia: 0.45, fade: 0.10, c: 0.95, vig: 0.35 } },
  { id: 'film', name: t("필름"), p: { fade: 0.07, s: 0.88, warm: 0.04, grain: 0.07, vig: 0.15 } },
  { id: 'dreamy', name: t("몽환"), p: { b: 1.08, c: 0.86, s: 1.08, tint: 0.06, fade: 0.05 } },
  { id: 'cinema', name: t("시네마"), p: { c: 1.15, split: 0.12, s: 0.95, vig: 0.28 } },
];
function seFilterPixels(ctx, w, h, p) {
  if (!p || !Object.keys(p).length) return;
  const im = ctx.getImageData(0, 0, w, h);
  const d = im.data;
  const b = p.b || 1, c = p.c || 1, sat = p.s == null ? 1 : p.s, warm = p.warm || 0, tint = p.tint || 0;
  const fade = p.fade || 0, sepia = p.sepia || 0, gray = p.gray || 0, vig = p.vig || 0, grain = p.grain || 0, split = p.split || 0;
  const cx = w / 2, cy = h / 2, maxR = Math.hypot(cx, cy);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      let r = d[i] / 255, g = d[i + 1] / 255, bl = d[i + 2] / 255;
      r *= b; g *= b; bl *= b;
      r = (r - 0.5) * c + 0.5; g = (g - 0.5) * c + 0.5; bl = (bl - 0.5) * c + 0.5;
      const L = 0.299 * r + 0.587 * g + 0.114 * bl;
      r = L + (r - L) * sat; g = L + (g - L) * sat; bl = L + (bl - L) * sat;
      if (gray) { r = r + (L - r) * gray; g = g + (L - g) * gray; bl = bl + (L - bl) * gray; }
      if (sepia) {
        const sr = 0.393 * r + 0.769 * g + 0.189 * bl, sg = 0.349 * r + 0.686 * g + 0.168 * bl, sb = 0.272 * r + 0.534 * g + 0.131 * bl;
        r += (sr - r) * sepia; g += (sg - g) * sepia; bl += (sb - bl) * sepia;
      }
      if (warm) { r += warm; bl -= warm; }
      if (tint) { r += tint; bl += tint * 0.6; g -= tint * 0.3; }
      if (split) { const t = L; r += split * (t - 0.5); bl -= split * (t - 0.5); g += split * 0.25 * (0.5 - t); }
      if (fade) { r = r * (1 - fade) + fade; g = g * (1 - fade) + fade; bl = bl * (1 - fade) + fade * 1.05; }
      if (vig) { const k = 1 - vig * Math.pow(Math.hypot(x - cx, y - cy) / maxR, 2); r *= k; g *= k; bl *= k; }
      if (grain) { const n = (Math.random() - 0.5) * grain; r += n; g += n; bl += n; }
      d[i] = r * 255; d[i + 1] = g * 255; d[i + 2] = bl * 255;
    }
  }
  ctx.putImageData(im, 0, 0);
}
// 사진을 원하는 크기로 그리고 필터 적용 → 캔버스 (필터별로 기억)
function seFiltered(src, maxSide, filter) {
  const sc = Math.min(1, maxSide / Math.max(src.naturalWidth || src.width, src.naturalHeight || src.height));
  const w = Math.max(1, Math.round((src.naturalWidth || src.width) * sc)), hh = Math.max(1, Math.round((src.naturalHeight || src.height) * sc));
  const cv = document.createElement('canvas'); cv.width = w; cv.height = hh;
  const ctx = cv.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(src, 0, 0, w, hh);
  seFilterPixels(ctx, w, hh, filter.p);
  return cv;
}
// 빈 곳을 채우는 흐린 배경 (작게 그렸다가 크게 늘리면 흐려짐)
function seBlurBg(src, W, H) {
  const small = document.createElement('canvas'); small.width = 18; small.height = 32;
  const sx = small.getContext('2d');
  const s = Math.max(18 / src.width, 32 / src.height);
  sx.drawImage(src, (18 - src.width * s) / 2, (32 - src.height * s) / 2, src.width * s, src.height * s);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const cx = cv.getContext('2d');
  cx.imageSmoothingEnabled = true; cx.imageSmoothingQuality = 'high';
  cx.drawImage(small, 0, 0, W, H);
  cx.fillStyle = 'rgba(0,0,0,.18)'; cx.fillRect(0, 0, W, H);
  return cv;
}
const SE_COLORS = ['#ffffff', '#111111', '#ff3b5c', '#ff8a00', '#ffd400', '#2ed573', '#1e90ff', '#8e44ff', '#ff6bd6', '#00e5ff'];
const SE_STYLES = ['classic', 'strong', 'serif', 'type', 'neon'];
const SE_STYLE_NAME = { classic: t("기본"), strong: t("굵게"), serif: t("명조"), type: t("타자기"), neon: t("네온"), box: t("기본") };
const SE_FONT = { classic: '700 {s}px -apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
  strong: '900 {s}px -apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
  serif: '700 {s}px "Noto Serif KR", "Nanum Myeongjo", AppleMyungjo, Batang, serif',
  box: '700 {s}px -apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
  neon: '800 {s}px -apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif',
  type: '500 {s}px ui-monospace, "SF Mono", Menlo, "Courier New", monospace' };
// 밝은 색이면 true (배경색 위 글자를 검정/흰색 중 무엇으로 쓸지)
function seLight(hex) {
  const n = parseInt(String(hex).slice(1), 16);
  if (Number.isNaN(n)) return true;
  return ((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114 > 165;
}
// 글자 배경: none(없음) · solid(색 배경, 글자는 잘 보이는 흑/백) · soft(반투명 검정 배경)
function seTextColors(it) {
  const bg = it.style === 'neon' ? 'none' : (it.bg || 'none');
  if (bg === 'solid') return { box: it.color, text: seLight(it.color) ? '#111111' : '#ffffff', bg };
  if (bg === 'soft') return { box: 'rgba(0,0,0,.5)', text: it.color, bg };
  return { box: null, text: it.color, bg };
}
const SE_EMOJIS = ['😂', '🥹', '😍', '🔥', '✨', '💖', '👍', '🙏', '🎉', '😎', '🥲', '😭', '💯', '🎬', '📸', '🌙', '☀️', '🌈', '🍕', '☕', '🎧', '⚽', '🐶', '🐱', '🌸', '💤', '😴', '🤔', '👀', '💥'];
// ---- 투표 스티커: 크기·글자 배치 (편집기 · 결과 사진 · 스토리 보기에서 똑같이 씀) ----
// 기준 너비 660 단위(u) 안에서 배치. it.size = 카드 너비 / 사진 너비
const POLL_FONT = '-apple-system, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif';
let pollMeasureCtx = null;
function pollGeom(it, W, ctx) {
  const cw = it.size * W, u = cw / 660;
  const c = ctx || (pollMeasureCtx ||= document.createElement('canvas').getContext('2d'));
  const lines = [];
  const q = String(it.q || '').trim();
  if (q) {
    c.save(); c.font = `700 ${40 * u}px ${POLL_FONT}`;
    const maxW = cw - 72 * u;
    for (const para of q.split('\n')) {
      let line = '';
      for (const ch of [...para]) {
        if (c.measureText(line + ch).width > maxW && line) { lines.push(line); line = ch; } else line += ch;
      }
      lines.push(line);
    }
    c.restore();
  }
  const ql = lines.slice(0, 3);
  const lh = 50 * u;
  const hh = ql.length ? ql.length * lh + 56 * u : 0;
  const opts = pollOpts(it);
  if (opts.length <= 2) { const rh = 140 * u; return { mode: 'row', opts, cw, u, lines: ql, lh, hh, rh, ch: hh + rh, r: 34 * u }; }
  // 3~4개: 세로로 한 줄씩
  const pad = 24 * u, oh = 92 * u, gap = 14 * u;
  const rh = pad * 2 + opts.length * oh + (opts.length - 1) * gap;
  return { mode: 'list', opts, cw, u, lines: ql, lh, hh, rh, pad, oh, gap, ch: hh + rh, r: 34 * u };
}
const POLL_COLORS = ['#2f6bff', '#ff3b5c', '#16a34a', '#f59e0b'];
function pollOptsRaw(it) { // 저장용 (한국어 원문 그대로)
  const o = Array.isArray(it.o) ? it.o.filter((x) => String(x || '').trim()).slice(0, 4) : [];
  return o.length >= 2 ? o : ['예', '아니요'];
}
function pollOpts(it) { return pollOptsRaw(it).map((x) => tAuto(String(x))); } // 화면용: 기본 '예/아니요'는 보는 사람 언어로
// =====================================================================
//  음악 (스토리): 노래 파일은 올리거나 틀지 않고, Apple Music·Spotify 가 공식으로 주는 플레이어를 띄워요.
//  (가입하지 않은 사람은 30초 미리듣기) 스토리에는 노래 번호·제목과 스티커 자리만 저장해요.
//   music = { s, id, al, cc, t, a, art } · mpos = { x, y, z(가로 크기), r(기울기), k('pill'|'card') }
// =====================================================================
const MU_ART = /^https:\/\/(?:[a-z0-9-]+\.mzstatic\.com|i\.scdn\.co|image-cdn-[a-z0-9-]+\.spotifycdn\.com|(?:[a-z0-9-]+\.)+dzcdn\.net)\/[^\s"'<>]+$/;
const MU_CC = { en: 'us', zh: 'cn', zht: 'tw', hi: 'in', ja: 'jp' }[LANG] || 'kr';
function cleanMusic(v) {
  if (!v || typeof v !== 'object') return null;
  const id = String(v.id || ''), al = String(v.al || ''), cc = String(v.cc || ''), art = String(v.art || ''), apple = v.s === 'apple';
  if (!/^[A-Za-z0-9]{1,40}$/.test(id) || (!apple && !['spotify', 'deezer'].includes(v.s)) || (v.s === 'deezer' && !/^\d+$/.test(id))) return null;
  if (apple && (!/^\d+$/.test(id) || !/^\d{1,20}$/.test(al) || !/^[a-z]{2}$/.test(cc))) return null;
  return { s: v.s, id, al: apple ? al : '', cc: apple ? cc : '', t: String(v.t || '').slice(0, 120), a: String(v.a || '').slice(0, 120), art: MU_ART.test(art) && art.length <= 300 ? art : '' };
}
const muBrand = (v) => ({ apple: 'Apple Music', spotify: 'Spotify', deezer: 'Deezer' }[v.s] || '');
const muPlayer = (m) => (m.s === 'apple' ? `https://embed.music.apple.com/${m.cc}/album/song/${m.al}?i=${m.id}` : m.s === 'deezer' ? `https://widget.deezer.com/widget/dark/track/${m.id}` : `https://open.spotify.com/embed/track/${m.id}`);
const muPage = (m) => (m.s === 'apple' ? `https://music.apple.com/${m.cc}/album/song/${m.al}?i=${m.id}` : m.s === 'deezer' ? `https://www.deezer.com/track/${m.id}` : `https://open.spotify.com/track/${m.id}`);
const muName = (v) => [v.t || muBrand(v), v.a].filter(Boolean).join(' · ');
// 노래 찾기: 여러 길로 물어봐요. 아이폰은 Apple 이 /search 를 음악 앱으로 넘겨 버려서 //search 로, Cloudflare 서버는 Apple 이 403 으로 막아요
const MUSIC_SERVER = 'https://inbox.alclsalcls9999.workers.dev'; // music-worker/
let muN = 0, muWhy = '';
const muWithin = (p, msec) => new Promise((ok, no) => { const timer = setTimeout(() => no(new Error('late')), msec); p.then((v) => { clearTimeout(timer); ok(v); }, (e) => { clearTimeout(timer); no(e); }); });
const muJsonp = (base, q) => muWithin(new Promise((ok, no) => {
  const cb = `__mus${++muN}`, el = document.createElement('script');
  window[cb] = (d) => { ok(d); el.remove(); };
  el.onerror = () => { el.remove(); no(new Error('net')); };
  el.src = `${base}?${new URLSearchParams({ ...q, callback: cb })}`;
  document.head.append(el);
}), 6000);
const muJson = async (u) => { const res = await muWithin(fetch(u), 6000); if (!res.ok) throw new Error(String(res.status)); return res.json(); };
const muRows = (d) => { if (!Array.isArray(d?.results)) throw new Error('bad'); return d.results; };
const muDzRow = (x) => ({ dz: 1, trackId: x.id, trackName: x.title, artistName: x.artist?.name, artworkUrl100: x.album?.cover_medium || x.album?.cover });
async function muAsk(path, q) {
  const why = [];
  const run = (k, f) => f().catch((e) => { why.push(`${k}:${String(e?.message || 'net').slice(0, 12).replace(/Load failed|Failed to fe.*/, 'net')}`); throw e; });
  const base = `https://itunes.apple.com/${path === 'search' && isIOS() ? '/search' : path}`;
  const apple = run('A1', async () => muRows(await muJson(`${base}?${new URLSearchParams(q)}`))).catch(() => run('A2', async () => muRows(await muJsonp(base, q))));
  if (path !== 'search') return apple;
  apple.catch(() => {});
  // Apple 이 2.5초 안에 답하면 그 결과를, 아니면 Deezer 결과를
  const deezer = run('D', async () => { const d = await muJsonp('https://api.deezer.com/search', { q: q.term, limit: q.limit || 25, output: 'jsonp' }); if (!d?.data?.length) throw new Error(d?.error ? 'err' : 'empty'); return d.data.map(muDzRow); });
  deezer.catch(() => {});
  try { return await muWithin(apple, 2500); } catch { /* 다음 길로 */ }
  try { return await deezer; } catch { /* 다음 길로 */ }
  try { return await apple; } catch { /* 다음 길로 */ }
  try { return await run('S', async () => muRows(await muJson(`${MUSIC_SERVER}/music?${new URLSearchParams({ ...q, path })}`))); } catch (e) { muWhy = why.join(' '); throw e; }
}
const muFromApple = (x, cc) => (x.dz ? cleanMusic({ s: 'deezer', id: x.trackId, t: x.trackName, a: x.artistName, art: x.artworkUrl100 }) : muFromItunes(x, cc));
const muFromItunes = (x, cc) => cleanMusic({ s: 'apple', id: x.trackId, al: x.collectionId, cc, t: x.trackName, a: x.artistName, art: String(x.artworkUrl100 || '').replace('http://', 'https://').replace('100x100', '300x300') });
async function muFromLink(u) {
  const dz = u.match(/deezer\.com\/(?:[a-z]{2}\/)?track\/(\d+)/);
  if (dz) { let x = {}; try { x = await muJsonp(`https://api.deezer.com/track/${dz[1]}`, { output: 'jsonp' }); } catch { /* 제목 없이 */ } return cleanMusic({ s: 'deezer', id: dz[1], t: x.title, a: x.artist?.name || 'Deezer', art: x.album?.cover_medium }); }
  let m = u.match(/open\.spotify\.com\/(?:intl-[a-z-]+\/)?track\/([A-Za-z0-9]+)/);
  if (m) {
    let o = {};
    try { o = await (await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(`https://open.spotify.com/track/${m[1]}`)}`)).json(); } catch { /* 제목 없이 */ }
    return cleanMusic({ s: 'spotify', id: m[1], t: o.title, a: 'Spotify', art: o.thumbnail_url });
  }
  m = u.match(/music\.apple\.com\/([a-z]{2})\/album\/(?:([^/?#]+)\/)?(\d+)\?(?:[^#]*&)?i=(\d+)/);
  const g = m ? null : u.match(/music\.apple\.com\/([a-z]{2})\/song\/(?:[^/?#]+\/)?(\d+)/);
  if (!m && !g) return null;
  const cc = (m || g)[1], id = m ? m[4] : g[2];
  try { const x = (await muAsk('lookup', { id, country: cc }))[0]; if (x?.trackId) return muFromApple(x, cc); } catch { /* 주소만으로 */ }
  return m ? cleanMusic({ s: 'apple', id, al: m[3], cc, t: decodeURIComponent(m[2] || '').replace(/-/g, ' '), a: 'Apple Music' }) : null;
}
// 노래 고르기 창 (검색 또는 링크 붙여넣기)
function openMusicPicker(host, onPick, onRemove = null) {
  const list = h('div', { class: 'mu-list' });
  const inp = h('input', { class: 'mu-in', type: 'search', placeholder: t("노래 검색 또는 링크 붙여넣기"), autocomplete: 'off', autocorrect: 'off', enterkeyhint: 'search' });
  const say = (x) => list.replaceChildren(x ? h('div', { class: 'mu-note' }, x) : '');
  let timer = 0, n = 0;
  const close = () => { clearTimeout(timer); n++; ov.remove(); };
  const pick = (v) => { close(); onPick(v); };
  const find = async () => {
    const q = inp.value.trim(), my = ++n;
    if (!q) { say(''); return; }
    say(t("찾는 중…"));
    try {
      if (/https?:\/\//.test(q)) {
        const v = await muFromLink(q);
        if (my !== n) return;
        if (v) pick(v); else say(t("Apple Music이나 Spotify의 노래 링크를 붙여 넣어 주세요"));
        return;
      }
      const res = (await muAsk('search', { term: q, media: 'music', entity: 'song', limit: 25, country: MU_CC })).map((x) => muFromApple(x, MU_CC)).filter(Boolean);
      if (my !== n) return;
      if (!res.length) { say(t("찾는 노래가 없어요")); return; }
      list.replaceChildren(...res.map((v) => h('button', { class: 'mu-row', type: 'button', onclick: () => pick(v) },
        v.art ? h('img', { src: v.art, alt: '', loading: 'lazy' }) : h('span', { class: 'mu-noart' }, '♪'), h('span', { class: 'mu-tx' }, h('b', {}, v.t), h('small', {}, v.a)))));
    } catch (e) { console.warn(e); if (my === n) say(t("지금은 검색할 수 없어요. 노래 링크를 붙여 넣어 주세요") + (muWhy ? ` (${muWhy})` : '')); }
  };
  inp.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(find, 400); });
  inp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); clearTimeout(timer); find(); } });
  const ov = h('div', { class: 'mu-pick' },
    h('div', { class: 'mu-top' }, inp, h('button', { class: 'mu-x', type: 'button', onclick: close }, t("닫기"))),
    onRemove ? h('button', { class: 'mu-del', type: 'button', onclick: () => { close(); onRemove(); } }, t("음악 빼기")) : null, list,
    h('div', { class: 'mu-foot' }, t("음악은 공식 음악 플레이어로 들려요. 가입하지 않아도 30초를 들을 수 있어요.")));
  host.append(ov);
  setTimeout(() => inp.focus(), 30);
}
// 스티커에 쓰는 앨범 표지. cors: 결과 사진에 그려 넣으려면 필요 (안 되면 ♪ 그림으로 대신)
const muArts = new Map();
function muArt(url, cors, onReady) {
  if (!url) return null;
  const k = (cors ? 'c:' : 'v:') + url;
  if (!muArts.has(k)) {
    const im = new Image(); const e = { im: null, wait: new Set() };
    if (cors) im.crossOrigin = 'anonymous';
    im.onload = () => { e.im = im; e.wait.forEach((f) => f()); e.wait.clear(); };
    im.onerror = () => e.wait.clear();
    muArts.set(k, e); im.src = url;
  }
  const e = muArts.get(k);
  if (!e.im && onReady) e.wait.add(onReady);
  return e.im;
}
// 스티커 모양: 알약(pill) = 작은 표지 + 제목 / 카드(card) = 큰 앨범 표지 아래 제목
function musicGeom(it, W) {
  const w = it.size * W;
  return it.look === 'card' ? { w, h: w * 1.3, card: true, art: w, r: w * 0.075 } : { w, h: w * 0.26, card: false, art: w * 0.2, r: w * 0.07 };
}
const muFit = (ctx, s2, max) => { if (ctx.measureText(s2).width <= max) return s2; let a = [...s2]; while (a.length > 1 && ctx.measureText(a.join('') + '…').width > max) a.pop(); return a.join('').trimEnd() + '…'; };
function drawMusicAt(ctx, it, g, img) {
  const { w, h: hh } = g, m = it.music, x0 = -w / 2, y0 = -hh / 2, F = '-apple-system, "Apple SD Gothic Neo", "Noto Sans KR", "Noto Sans JP", "Noto Sans SC", sans-serif';
  ctx.save();
  seRoundRect(ctx, x0, y0, w, hh, g.r); ctx.fillStyle = '#fff'; ctx.fill();
  const p = g.card ? 0 : (hh - g.art) / 2, ax = x0 + p, ay = y0 + p;
  ctx.save();
  if (g.card) seRoundRect(ctx, x0, y0, w, hh, g.r); else seRoundRect(ctx, ax, ay, g.art, g.art, g.art * 0.2);
  ctx.clip();
  if (img) ctx.drawImage(img, ax, ay, g.art, g.art);
  else {
    const gr = ctx.createLinearGradient(ax, ay, ax + g.art, ay + g.art); gr.addColorStop(0, '#ff5f8f'); gr.addColorStop(1, '#7a5cff');
    ctx.fillStyle = gr; ctx.fillRect(ax, ay, g.art, g.art);
    ctx.fillStyle = '#fff'; ctx.font = `700 ${g.art * 0.5}px ${F}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('♪', ax + g.art / 2, ay + g.art / 2);
  }
  ctx.restore();
  const tx = g.card ? x0 + w * 0.07 : ax + g.art + w * 0.045, max = g.card ? w * 0.86 : x0 + w - tx - w * 0.17; // 알약은 오른쪽에 ▶ 자리를 비워 둠
  const cy = g.card ? y0 + w + (hh - w) / 2 : 0, f1 = w * (g.card ? 0.09 : 0.072), f2 = w * (g.card ? 0.072 : 0.056);
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.fillStyle = '#111'; ctx.font = `700 ${f1}px ${F}`; ctx.fillText(muFit(ctx, m.t || muBrand(m), max), tx, cy - f2 * 0.72);
  ctx.fillStyle = '#6b6b70'; ctx.font = `500 ${f2}px ${F}`; ctx.fillText(muFit(ctx, m.a || muBrand(m), max), tx, cy + f1 * 0.72);
  ctx.restore();
}
function seDrawMusic(ctx, it, W, onReady) {
  ctx.save();
  ctx.translate(it.x * W, it.y * (W * 16 / 9)); ctx.rotate(it.rot || 0);
  drawMusicAt(ctx, it, musicGeom(it, W), muArt(it.music.art, true, onReady || it.redraw));
  ctx.restore();
}
// 화면에 올리는 스티커 (볼 때·동영상 스토리 편집): 사진에 그린 것과 똑같은 모양
function musicSticker(m, look, px) {
  const it = { music: m, look, size: 1 }, g = musicGeom(it, px), d = Math.min(3, devicePixelRatio || 1);
  const cv = h('canvas', { width: Math.round(g.w * d), height: Math.round(g.h * d), style: `width:${g.w}px;height:${g.h}px` });
  const paint = () => { const c = cv.getContext('2d'); c.setTransform(1, 0, 0, 1, 0, 0); c.clearRect(0, 0, cv.width, cv.height); c.scale(d, d); c.translate(g.w / 2, g.h / 2); drawMusicAt(c, it, g, muArt(m.art, false, paint)); };
  paint();
  return h('button', { class: 'mu-stk', type: 'button', 'aria-label': tt("{0} 듣기", muName(m)) }, cv);
}
const musicPos = (it) => { const r3 = (v) => Math.round(v * 1000) / 1000, c1 = (v) => r3(Math.min(1, Math.max(0, v))); return { x: c1(it.x), y: c1(it.y), z: r3(Math.min(0.95, Math.max(0.2, it.size))), r: r3(((it.rot || 0) + Math.PI * 3) % (Math.PI * 2) - Math.PI), k: it.look === 'card' ? 'card' : 'pill' }; };
// 공식 플레이어 창
function openMusicPlayer(host, m, onClose) {
  const apple = m.s === 'apple';
  const f = h('iframe', { class: 'mu-frame', src: muPlayer(m), title: muName(m), allow: 'autoplay *; encrypted-media *; clipboard-write', style: `height:${apple ? 175 : 152}px` });
  f.setAttribute('sandbox', 'allow-forms allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts allow-storage-access-by-user-activation');
  const close = () => { back.remove(); onClose?.(); };
  const back = h('div', { class: 'sheet-back mu-back', onclick: (e) => { if (e.target === back) close(); } },
    h('div', { class: 'sheet mu-sheet' }, f,
      h('a', { class: 'menu-item', href: muPage(m), target: '_blank', rel: 'noopener' }, tt("{0}에서 열기", muBrand(m))),
      h('button', { class: 'menu-item cancel', type: 'button', onclick: close }, t("닫기"))));
  host.append(back);
  return close;
}
function seRoundRect(ctx, x, y, w, hgt, r) {
  ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + hgt, r); ctx.arcTo(x + w, y + hgt, x, y + hgt, r);
  ctx.arcTo(x, y + hgt, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
}
function seDrawPoll(ctx, it, W) {
  const g = pollGeom(it, W);
  ctx.save();
  ctx.translate(it.x * W, it.y * (W * 16 / 9));
  ctx.rotate(it.rot || 0);
  const x0 = -g.cw / 2, y0 = -g.ch / 2;
  ctx.shadowColor = 'rgba(0,0,0,.25)'; ctx.shadowBlur = 24 * g.u; ctx.shadowOffsetY = 6 * g.u;
  ctx.fillStyle = '#ffffff'; seRoundRect(ctx, x0, y0, g.cw, g.ch, g.r); ctx.fill();
  ctx.shadowColor = 'transparent';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  if (g.lines.length) {
    ctx.fillStyle = '#111111'; ctx.font = `700 ${40 * g.u}px ${POLL_FONT}`;
    g.lines.forEach((l, i) => ctx.fillText(l, 0, y0 + 28 * g.u + g.lh * (i + 0.5)));
    ctx.fillStyle = '#e5e5ea'; ctx.fillRect(x0, y0 + g.hh - 1.5 * g.u, g.cw, 3 * g.u);
  }
  if (g.mode === 'row') {
    const ry = y0 + g.hh + g.rh / 2;
    ctx.fillStyle = '#e5e5ea'; ctx.fillRect(-1.5 * g.u, y0 + g.hh + 22 * g.u, 3 * g.u, g.rh - 44 * g.u);
    ctx.font = `800 ${50 * g.u}px ${POLL_FONT}`;
    ctx.fillStyle = POLL_COLORS[0]; ctx.fillText(String(g.opts[0]), -g.cw / 4, ry, g.cw / 2 - 30 * g.u);
    ctx.fillStyle = POLL_COLORS[1]; ctx.fillText(String(g.opts[1]), g.cw / 4, ry, g.cw / 2 - 30 * g.u);
  } else {
    ctx.font = `700 ${38 * g.u}px ${POLL_FONT}`;
    g.opts.forEach((o, i) => {
      const y = y0 + g.hh + g.pad + i * (g.oh + g.gap);
      ctx.fillStyle = '#f2f2f7'; seRoundRect(ctx, x0 + g.pad, y, g.cw - g.pad * 2, g.oh, g.oh / 2); ctx.fill();
      ctx.fillStyle = '#111111'; ctx.fillText(String(o), 0, y + g.oh / 2, g.cw - g.pad * 2 - 60 * g.u);
    });
  }
  ctx.restore();
}
// 글자·스티커 하나를 캔버스에 그리기 (편집 화면과 결과 사진이 같은 모양이 되도록 같은 함수 사용)
function seDrawItem(ctx, it, W) {
  if (it.kind === 'poll') { seDrawPoll(ctx, it, W); return; }
  if (it.kind === 'music') { seDrawMusic(ctx, it, W); return; }
  const size = it.size * W;
  ctx.save();
  ctx.translate(it.x * W, it.y * (W * 16 / 9));
  ctx.rotate(it.rot || 0);
  if (it.kind === 'emoji') {
    ctx.font = `${size}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(it.text, 0, 0);
    ctx.restore(); return;
  }
  const style = it.style || 'classic';
  const lines = String(it.text).split('\n');
  const lh = size * 1.25;
  ctx.font = SE_FONT[style].replace('{s}', size);
  ctx.textBaseline = 'middle';
  const widths = lines.map((l) => ctx.measureText(l).width);
  const maxW = Math.max(...widths, 1);
  const totalH = lh * lines.length;
  const align = it.align || 'center';
  const lineX = (wd) => (align === 'left' ? -maxW / 2 : align === 'right' ? maxW / 2 - wd : -wd / 2);
  const tc = seTextColors(it);
  if (tc.box || it.kind === 'chip') {
    const pad = size * 0.32;
    const bg = it.kind === 'chip' ? 'rgba(255,255,255,.92)' : tc.box;
    ctx.fillStyle = bg;
    lines.forEach((l, i) => {
      const wd = widths[i]; const lx = lineX(wd); const ly = -totalH / 2 + i * lh;
      const r = size * 0.28;
      const x0 = lx - pad, y0 = ly + (lh - size * 1.2) / 2 - pad * 0.3, w0 = wd + pad * 2, h0 = size * 1.2 + pad * 0.6;
      ctx.beginPath(); ctx.moveTo(x0 + r, y0); ctx.arcTo(x0 + w0, y0, x0 + w0, y0 + h0, r); ctx.arcTo(x0 + w0, y0 + h0, x0, y0 + h0, r);
      ctx.arcTo(x0, y0 + h0, x0, y0, r); ctx.arcTo(x0, y0, x0 + w0, y0, r); ctx.closePath(); ctx.fill();
    });
  }
  lines.forEach((l, i) => {
    const wd = widths[i]; const lx = lineX(wd); const ly = -totalH / 2 + i * lh + lh / 2;
    if (style === 'neon') {
      ctx.shadowColor = it.color; ctx.shadowBlur = size * 0.6;
      ctx.fillStyle = it.color; ctx.fillText(l, lx, ly);
      ctx.shadowBlur = size * 0.2; ctx.fillStyle = '#ffffff'; ctx.fillText(l, lx, ly);
      ctx.shadowBlur = 0;
    } else {
      if (!tc.box && it.kind !== 'chip') { ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = size * 0.12; ctx.shadowOffsetY = size * 0.03; }
      ctx.fillStyle = it.kind === 'chip' ? '#111111' : tc.text;
      ctx.fillText(l, lx, ly);
      ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
    }
  });
  ctx.restore();
}
function seItemBox(ctx, it, W) {
  // 대략적인 크기(손가락으로 잡을 영역)
  if (it.kind === 'poll') { const g = pollGeom(it, W, ctx); return { w: g.cw, h: g.ch }; }
  if (it.kind === 'music') { const g = musicGeom(it, W); return { w: g.w, h: g.h }; }
  const size = it.size * W;
  if (it.kind === 'emoji') return { w: size * 1.1, h: size * 1.1 };
  ctx.font = SE_FONT[it.style || 'classic'].replace('{s}', size);
  const lines = String(it.text).split('\n');
  return { w: Math.max(...lines.map((l) => ctx.measureText(l).width), size) + size * 0.8, h: lines.length * size * 1.25 + size * 0.5 };
}
function seDrawStroke(ctx, st, W, H) {
  if (st.pts.length < 1) return;
  ctx.save();
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.lineWidth = st.size * W;
  if (st.mode === 'erase') ctx.globalCompositeOperation = 'destination-out';
  if (st.mode === 'marker') ctx.globalAlpha = 0.45;
  if (st.mode === 'neon') { ctx.shadowColor = st.color; ctx.shadowBlur = st.size * W * 1.6; }
  ctx.strokeStyle = st.mode === 'neon' ? '#ffffff' : st.color;
  ctx.beginPath();
  st.pts.forEach(([x, y], i) => (i ? ctx.lineTo(x * W, y * H) : ctx.moveTo(x * W, y * H)));
  if (st.pts.length === 1) ctx.lineTo(st.pts[0][0] * W + 0.1, st.pts[0][1] * H);
  ctx.stroke();
  if (st.mode === 'neon') { ctx.shadowBlur = st.size * W * 0.6; ctx.strokeStyle = st.color; ctx.lineWidth = st.size * W * 0.55; ctx.globalCompositeOperation = 'lighter'; ctx.stroke(); }
  ctx.restore();
}
// 세로로 긴 사진·영상(3:4 포함)은 처음부터 9:16 화면을 꽉 채워요. 가로나 정사각형은 잘리지 않게 맞춰요
const isTall = (w, hh) => w > 0 && hh / w >= 4 / 3 - 0.01;
async function openStoryComposer() {
  const file = await openCamera({ confirmLabel: t("다음"), story: true });
  if (!file) return;
  if (/^video\//.test(file.type || '')) { openVideoStoryComposer(file); return; } // 갤러리에서 고른 동영상
  let src;
  try { src = await loadImage(file); } catch { toast(t("사진을 열 수 없어요")); return; }
  // 원본은 긴 쪽 1440까지만 (휴대폰에서도 빠르게)
  const base = (() => {
    const sc = Math.min(1, 1440 / Math.max(src.naturalWidth, src.naturalHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.round(src.naturalWidth * sc); cv.height = Math.round(src.naturalHeight * sc);
    cv.getContext('2d').drawImage(src, 0, 0, cv.width, cv.height);
    return cv;
  })();

  // ---------------- 상태 ----------------
  let fi = 0;                                  // 필터 번호
  const fillS = (() => { const a = 9 / base.width, b = 16 / base.height; return Math.max(a, b) / Math.min(a, b); })(); // 빈틈없이 꽉 차는 확대
  const tf = { s: isTall(base.width, base.height) ? fillS : 1, x: 0, y: 0 }; // 사진 위치 (s: 확대, x·y: 화면 너비 기준 이동)
  const items = [];                            // 글자·스티커
  const strokes = [];                          // 그린 선
  let mode = 'idle';                           // idle | text | draw
  let edited = false;
  const pen = { color: SE_COLORS[0], size: 0.012, mode: 'pen' };

  // ---------------- 화면 ----------------
  const photoCv = h('canvas', { class: 'se-cv' });
  const topCv = h('canvas', { class: 'se-cv' });
  const flash = h('div', { class: 'se-flash' });
  const trash = h('div', { class: 'se-trash', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg>' });
  // 기준선: 정가운데(세로·가로) + 가려지는 영역 경계(위: 이름·진행 막대, 아래: 답장 창, 양옆 여백)
  const SAFE = { top: 0.11, bottom: 0.87, left: 0.05, right: 0.95 };
  const gLine = (cls) => h('div', { class: `sg ${cls}` });
  const guideInfo = h('div', { class: 'sg-info' });
  const guides = h('div', { class: 'se-guides' },
    h('div', { class: 'sg-zone sg-zone-top', style: `height:${SAFE.top * 100}%` }),
    h('div', { class: 'sg-zone sg-zone-bottom', style: `height:${(1 - SAFE.bottom) * 100}%` }),
    gLine('sg-v'), gLine('sg-h'),
    gLine('sg-top'), gLine('sg-bottom'), gLine('sg-left'), gLine('sg-right'),
    guideInfo);
  [['sg-top', `top:${SAFE.top * 100}%`], ['sg-bottom', `top:${SAFE.bottom * 100}%`], ['sg-left', `left:${SAFE.left * 100}%`], ['sg-right', `left:${SAFE.right * 100}%`]]
    .forEach(([c, st]) => { guides.querySelector('.' + c).style.cssText = st; });
  const frame = h('div', { class: 'se-frame' }, photoCv, topCv, guides, flash, trash);
  let snapKey = '';
  function setGuides(flags, info) {
    const key = Object.keys(flags).filter((k) => flags[k]).sort().join(',');
    // 새로 딱 붙은 기준이 생기면 짧게 진동
    if (key && key.split(',').some((k) => !snapKey.split(',').includes(k)) && flags.snapped) haptic();
    snapKey = key;
    guides.classList.add('on');
    ['v', 'h', 'top', 'bottom', 'left', 'right', 'rot'].forEach((k) => guides.classList.toggle('g-' + k, !!flags[k]));
    guideInfo.textContent = info || '';
    guideInfo.classList.toggle('show', !!info);
  }
  function clearGuides() { guides.className = 'se-guides'; guideInfo.classList.remove('show'); snapKey = ''; root.classList.remove('se-dragging'); }
  const SNAP = 9; // 이 거리(px) 안이면 기준선에 붙음
  function clearGuidesKeepDrag() { guides.className = 'se-guides on'; guideInfo.classList.remove('show'); snapKey = ''; }
  // 글자·스티커 위치를 기준선에 맞추고, 어떤 선에 닿았는지 알려줌
  function snapItem(it) {
    const ctx = topCv.getContext('2d');
    const b = seItemBox(ctx, it, FW);
    const r = it.rot || 0;
    const bw = Math.abs(b.w * Math.cos(r)) + Math.abs(b.h * Math.sin(r));
    const bh = Math.abs(b.w * Math.sin(r)) + Math.abs(b.h * Math.cos(r));
    const f = {};
    let cx = it.x * FW, cy = it.y * FH;
    if (Math.abs(cx - FW / 2) < SNAP) { cx = FW / 2; f.v = f.snapped = true; }
    if (Math.abs(cy - FH / 2) < SNAP) { cy = FH / 2; f.h = f.snapped = true; }
    const edge = (val, line, k, dir) => {
      if (Math.abs(val - line) < SNAP) { f[k] = f.snapped = true; return line - val; }
      if ((dir < 0 && val < line) || (dir > 0 && val > line)) f[k] = true; // 가려지는 영역에 들어감 → 선만 표시
      return 0;
    };
    if (!f.v) { cx += edge(cx - bw / 2, SAFE.left * FW, 'left', -1); cx += edge(cx + bw / 2, SAFE.right * FW, 'right', 1); }
    if (!f.h) { cy += edge(cy - bh / 2, SAFE.top * FH, 'top', -1); cy += edge(cy + bh / 2, SAFE.bottom * FH, 'bottom', 1); }
    it.x = cx / FW; it.y = cy / FH;
    return f;
  }
  const degOf = (rad) => { let d = Math.round((rad * 180 / Math.PI) % 360); if (d > 180) d -= 360; if (d <= -180) d += 360; return d; };
  const root = h('div', { class: 'story-composer se-root' });
  let FW = 0, FH = 0, DPR = Math.min(2, window.devicePixelRatio || 1);
  const cache = new Map(); // 필터별 미리보기 사진
  let bg = null;
  const prevPhoto = () => {
    const f = SE_FILTERS[fi];
    if (!cache.has(f.id)) cache.set(f.id, seFiltered(base, Math.min(1400, Math.max(FW, FH) * DPR), f));
    return cache.get(f.id);
  };
  function layout() {
    const r = frame.getBoundingClientRect();
    if (!r.width) return;
    FW = r.width; FH = r.height;
    [photoCv, topCv].forEach((c) => { c.width = Math.round(FW * DPR); c.height = Math.round(FH * DPR); });
    cache.clear(); bg = null;
    renderPhoto(); renderTop();
  }
  function photoRect(W, H, pw, ph) {
    const fit = Math.min(W / pw, H / ph) * tf.s;
    const w = pw * fit, hh = ph * fit;
    return { x: W / 2 + tf.x * W - w / 2, y: H / 2 + tf.y * W - hh / 2, w, h: hh };
  }
  function paintPhoto(ctx, W, H, pic, back) {
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(back, 0, 0, W, H);
    const r = photoRect(W, H, pic.width, pic.height);
    ctx.drawImage(pic, r.x, r.y, r.w, r.h);
  }
  function renderPhoto() {
    if (!FW) return;
    const pic = prevPhoto();
    if (!bg || bg.fid !== fi) { bg = seBlurBg(pic, photoCv.width, photoCv.height); bg.fid = fi; }
    paintPhoto(photoCv.getContext('2d'), photoCv.width, photoCv.height, pic, bg);
  }
  let hideItem = null;
  function renderTop() {
    if (!FW) return;
    const ctx = topCv.getContext('2d');
    const W = topCv.width, H = topCv.height;
    ctx.clearRect(0, 0, W, H);
    // 그림은 따로 한 장에 그려서 지우개가 사진은 지우지 않게
    const layer = document.createElement('canvas'); layer.width = W; layer.height = H;
    const lc = layer.getContext('2d');
    strokes.forEach((st) => seDrawStroke(lc, st, W, H));
    ctx.drawImage(layer, 0, 0);
    items.forEach((it) => { if (it !== hideItem) seDrawItem(ctx, it, W); });
  }
  function showFlash(text) {
    flash.textContent = text; flash.classList.remove('show'); void flash.offsetWidth; flash.classList.add('show');
  }
  function setFilter(i) {
    fi = (i + SE_FILTERS.length) % SE_FILTERS.length;
    renderPhoto(); showFlash(SE_FILTERS[fi].name); edited = true;
    strip.querySelectorAll('.se-fchip').forEach((c, k) => c.classList.toggle('on', k === fi));
    strip.children[fi]?.scrollIntoView({ inline: 'center', block: 'nearest', behavior: 'smooth' });
  }

  // ---------------- 필터 줄 ----------------
  const strip = h('div', { class: 'se-strip' }, ...SE_FILTERS.map((f, k) => {
    const th = seFiltered(base, 110, f);
    const im = h('img', { alt: '' });
    try { im.src = th.toDataURL('image/jpeg', 0.7); } catch { /* 무시 */ }
    return h('button', { class: 'se-fchip' + (k === 0 ? ' on' : ''), onclick: () => setFilter(k) }, im, h('span', {}, f.name));
  }));

  // ---------------- 글자·스티커 찾기 ----------------
  const toLocal = (e) => { const r = frame.getBoundingClientRect(); return { x: (e.clientX - r.left) / FW, y: (e.clientY - r.top) / FH, px: e.clientX - r.left, py: e.clientY - r.top }; };
  function hitItem(px, py) {
    const ctx = topCv.getContext('2d');
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      const b = seItemBox(ctx, it, FW);
      const dx = px - it.x * FW, dy = py - it.y * FH;
      const c = Math.cos(-(it.rot || 0)), s2 = Math.sin(-(it.rot || 0));
      const lx = dx * c - dy * s2, ly = dx * s2 + dy * c;
      if (Math.abs(lx) <= b.w / 2 + 10 && Math.abs(ly) <= b.h / 2 + 10) return it;
    }
    return null;
  }

  // ---------------- 손가락 동작 (기본 모드) ----------------
  const ptrs = new Map();
  let g = null; // 지금 동작
  const nearTrash = (e) => { const r = trash.getBoundingClientRect(); return Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2)) < 56; };
  function pinchInfo() {
    const [a, b] = [...ptrs.values()];
    return { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, ang: Math.atan2(b.y - a.y, b.x - a.x), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
  }
  frame.addEventListener('pointerdown', (e) => {
    if (mode === 'draw') return drawDown(e);
    if (mode !== 'idle') return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { frame.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    const l = toLocal(e);
    if (ptrs.size === 1) {
      const it = hitItem(l.px, l.py);
      g = { kind: it ? 'item' : 'photo1', it, sx: e.clientX, sy: e.clientY, ox: it ? it.x : 0, oy: it ? it.y : 0, moved: false, t: performance.now() };
      if (it) { items.splice(items.indexOf(it), 1); items.push(it); } // 맨 위로
    } else if (ptrs.size === 2) {
      const p = pinchInfo();
      if (g && g.it) g = { kind: 'itemPinch', it: g.it, d0: p.d, a0: p.ang, s0: g.it.size, r0: g.it.rot || 0, mx0: p.mx, my0: p.my, ox: g.it.x, oy: g.it.y };
      else g = { kind: 'photoPinch', d0: p.d, mx0: p.mx, my0: p.my, s0: tf.s, x0: tf.x, y0: tf.y };
      trash.classList.remove('show', 'hot');
    }
  });
  frame.addEventListener('pointermove', (e) => {
    if (mode === 'draw') return drawMove(e);
    if (!ptrs.has(e.pointerId) || !g) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (g.kind === 'item') {
      const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
      if (!g.moved && Math.hypot(dx, dy) < 6) return;
      g.moved = true; edited = true;
      root.classList.add('se-dragging');
      g.it.x = g.ox + dx / FW; g.it.y = g.oy + dy / FH;
      if (!nearTrash(e)) setGuides(snapItem(g.it)); else clearGuidesKeepDrag();
      trash.classList.add('show');
      const hot = nearTrash(e);
      if (hot && !trash.classList.contains('hot') && navigator.vibrate) navigator.vibrate(8);
      trash.classList.toggle('hot', hot);
      renderTop();
    } else if (g.kind === 'photo1') {
      const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
      if (Math.hypot(dx, dy) > 6) g.moved = true;
    } else if (g.kind === 'itemPinch' && ptrs.size >= 2) {
      const p = pinchInfo();
      root.classList.add('se-dragging');
      g.it.size = g.it.kind === 'poll' || g.it.kind === 'music' ? Math.min(0.95, Math.max(0.3, g.s0 * p.d / g.d0)) : Math.min(0.5, Math.max(0.02, g.s0 * p.d / g.d0));
      // 회전: 0°·90°·180°·270° 근처(±5°)면 반듯하게 붙음
      let rot = g.r0 + (p.ang - g.a0);
      const deg = degOf(rot);
      const near = Math.round(deg / 90) * 90;
      const rotSnap = Math.abs(deg - near) <= 5;
      if (rotSnap) rot = near * Math.PI / 180;
      g.it.rot = rot;
      // 두 손가락 가운데를 따라 위치도 이동
      g.it.x = g.ox + (p.mx - g.mx0) / FW; g.it.y = g.oy + (p.my - g.my0) / FH;
      const f = snapItem(g.it);
      if (rotSnap) { f.rot = true; f.snapped = true; }
      setGuides(f, tt("{0}° · 크기 {1}%", rotSnap ? '↻ ' + ((near % 360) + 360) % 360 : '↻ ' + degOf(rot), Math.round(g.it.size / (g.s0 || 1) * 100)));
      edited = true; renderTop();
    } else if (g.kind === 'photoPinch' && ptrs.size >= 2) {
      const p = pinchInfo();
      root.classList.add('se-dragging');
      const f = {};
      tf.s = Math.min(5, Math.max(0.4, g.s0 * p.d / g.d0));
      if (Math.abs(tf.s - 1) < 0.04) { tf.s = 1; f.snapped = f.fit = true; } // 원래 크기(화면에 맞춤)에서 멈춤
      else if (Math.abs(tf.s - fillS) < 0.05) { tf.s = fillS; f.snapped = f.full = true; } // 꽉 채운 크기에서도 멈춤
      tf.x = g.x0 + (p.mx - g.mx0) / FW; tf.y = g.y0 + (p.my - g.my0) / FW;
      if (Math.abs(tf.x * FW) < SNAP) { tf.x = 0; f.v = f.snapped = true; }
      if (Math.abs(tf.y * FW) < SNAP) { tf.y = 0; f.h = f.snapped = true; }
      setGuides(f, f.fit ? t("화면에 맞춤") : f.full ? t("화면에 꽉 채움") : tt("확대 {0}%", Math.round(tf.s * 100)));
      edited = true; renderPhoto();
    }
  });
  const end = (e) => {
    if (mode === 'draw') return drawUp(e);
    if (!ptrs.has(e.pointerId)) return;
    ptrs.delete(e.pointerId);
    if (!g) return;
    if (g.kind === 'item') {
      if (g.moved && nearTrash(e)) { items.splice(items.indexOf(g.it), 1); renderTop(); if (navigator.vibrate) navigator.vibrate(12); }
      else if (!g.moved && g.it.kind === 'text') openTextEditor(g.it); // 글자를 톡 → 고치기
      else if (!g.moved && g.it.kind === 'poll') openPollEditor(g.it); // 투표를 톡 → 고치기
      else if (!g.moved && g.it.kind === 'music') { g.it.look = g.it.look === 'card' ? 'pill' : 'card'; g.it.size = g.it.look === 'card' ? 0.48 : 0.66; edited = true; haptic(); renderTop(); } // 음악을 톡 → 모양 바꾸기 (알약 ↔ 앨범 표지)
      trash.classList.remove('show', 'hot');
      clearGuides();
      g = null; return;
    }
    if (g.kind === 'photo1') {
      const dx = e.clientX - g.sx, dy = e.clientY - g.sy;
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) setFilter(fi + (dx < 0 ? 1 : -1)); // 옆으로 밀면 필터
      else if (!g.moved && performance.now() - g.t < 400) openTextEditor(null, toLocal(e).y); // 빈 곳 톡 → 그 높이에 새 글자
      g = null; return;
    }
    if (!ptrs.size) { g = null; clearGuides(); }
    else if (g && (g.kind === 'itemPinch' || g.kind === 'photoPinch')) {
      // 두 손가락 중 하나만 뗀 경우: 남은 손가락으로 계속 옮길 수 있게
      const [rest] = [...ptrs.values()];
      if (g.kind === 'itemPinch') g = { kind: 'item', it: g.it, sx: rest.x, sy: rest.y, ox: g.it.x, oy: g.it.y, moved: true, t: performance.now() };
      else { g = null; clearGuides(); }
    }
  };
  frame.addEventListener('pointerup', end);
  frame.addEventListener('pointercancel', end);
  ['gesturestart', 'gesturechange'].forEach((t) => frame.addEventListener(t, (e) => e.preventDefault()));

  // ---------------- 그리기 ----------------
  let curStroke = null;
  function drawDown(e) {
    try { frame.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    const l = toLocal(e);
    curStroke = { color: pen.color, size: pen.mode === 'marker' ? pen.size * 2.2 : pen.size, mode: pen.mode, pts: [[l.x, l.y]] };
    strokes.push(curStroke); edited = true; renderTop(); syncDrawUi();
  }
  function drawMove(e) {
    if (!curStroke) return;
    const l = toLocal(e);
    curStroke.pts.push([l.x, l.y]);
    renderTop();
  }
  function drawUp() { curStroke = null; }
  const undoBtn = h('button', { class: 'se-tbtn', onclick: () => { strokes.pop(); renderTop(); syncDrawUi(); } }, t("되돌리기"));
  const penBtns = h('div', { class: 'se-pens' }, ...[['pen', t("펜")], ['marker', t("형광펜")], ['neon', t("네온")], ['erase', t("지우개")]].map(([k, n]) =>
    h('button', { class: 'se-pen' + (k === 'pen' ? ' on' : ''), 'data-k': k, onclick: () => { pen.mode = k; syncDrawUi(); } }, n)));
  const sizeIn = h('input', { class: 'se-size', type: 'range', min: '4', max: '40', value: '12' });
  sizeIn.addEventListener('input', () => { pen.size = Number(sizeIn.value) / 1000; });
  const drawColors = h('div', { class: 'se-colors' }, ...SE_COLORS.map((c) => h('button', { class: 'se-color' + (c === pen.color ? ' on' : ''), style: `background:${c}`, onclick: () => { pen.color = c; if (pen.mode === 'erase') pen.mode = 'pen'; syncDrawUi(); } })));
  function syncDrawUi() {
    undoBtn.disabled = !strokes.length;
    penBtns.querySelectorAll('.se-pen').forEach((b) => b.classList.toggle('on', b.dataset.k === pen.mode));
    drawColors.querySelectorAll('.se-color').forEach((b) => b.classList.toggle('on', b.style.background === pen.color || rgbHex(b.style.background) === pen.color));
  }
  const rgbHex = (rgb) => { const m = String(rgb).match(/\d+/g); return m ? '#' + m.slice(0, 3).map((v) => Number(v).toString(16).padStart(2, '0')).join('') : rgb; };
  const drawBar = h('div', { class: 'se-drawbar' },
    h('div', { class: 'se-drawtop' }, undoBtn, h('button', { class: 'se-tbtn done', onclick: () => setMode('idle') }, t("완료"))),
    h('div', { class: 'se-sizewrap' }, sizeIn),
    h('div', { class: 'se-drawbottom' }, penBtns, drawColors));

  // ---------------- 글자 편집 ----------------
  function openTextEditor(it, atY) {
    const isNew = !it;
    const cur = it || { kind: 'text', text: '', x: 0.5, y: atY != null ? Math.min(0.85, Math.max(0.12, atY)) : 0.42, size: 0.075, rot: 0, color: SE_COLORS[0], style: 'classic', align: 'center' };
    setMode('text');
    hideItem = cur; renderTop();
    const ta = h('textarea', { class: 'se-ta', rows: '1', maxlength: '200' });
    ta.value = cur.text;
    if (!SE_STYLES.includes(cur.style)) cur.style = 'classic';
    if (!cur.bg) cur.bg = 'none';
    const ALIGN_IC = {
      center: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 6h16M7 12h10M5 18h14"/></svg>',
      left: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 6h16M4 12h10M4 18h14"/></svg>',
      right: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 6h16M10 12h10M6 18h14"/></svg>',
    };
    const applyLook = () => {
      const tc = seTextColors(cur);
      ta.style.color = cur.style === 'neon' ? '#ffffff' : tc.text;
      ta.style.background = tc.box || 'transparent';
      ta.style.textShadow = cur.style === 'neon' ? `0 0 12px ${cur.color}, 0 0 22px ${cur.color}` : (tc.box ? 'none' : '0 1px 4px rgba(0,0,0,.35)');
      ta.style.font = SE_FONT[cur.style].replace('{s}', Math.round(cur.size * FW));
      ta.style.textAlign = cur.align;
      alignBtn.innerHTML = ALIGN_IC[cur.align];
      alignBtn.setAttribute('aria-label', tt("정렬: {0}", cur.align === 'left' ? t("왼쪽") : cur.align === 'right' ? t("오른쪽") : t("가운데")));
      bgBtn.className = `se-ibtn se-bgbtn bg-${tc.bg}` + (cur.style === 'neon' ? ' off' : '');
      bgBtn.setAttribute('aria-label', tt("글자 배경: {0}", tc.bg === 'solid' ? t("색 배경") : tc.bg === 'soft' ? t("반투명") : t("없음")));
      fontRow.querySelectorAll('.se-font').forEach((b) => b.classList.toggle('on', b.dataset.s === cur.style));
      // 입력칸 너비를 글자 길이에 맞춤 (배경이 화면 끝까지 늘어나지 않고 결과 사진과 같은 모양)
      const mctx = topCv.getContext('2d');
      mctx.save(); mctx.font = ta.style.font;
      const lines = (ta.value || ' ').split('\n');
      const tw = Math.max(...lines.map((l) => mctx.measureText(l || ' ').width));
      mctx.restore();
      const fs = cur.size * FW;
      ta.style.width = `${Math.min(FW - 24, Math.max(fs * 1.2 + 24, tw + 24 + fs * 0.6))}px`; // 24 = 안쪽 여백(좌우 12px)
      ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, FH * 0.6)}px`;
      colors.querySelectorAll('.se-color').forEach((b) => b.classList.toggle('on', rgbHex(b.style.background) === cur.color));
    };
    const keep = (ev) => ev.preventDefault(); // 버튼을 눌러도 키보드가 내려가지 않게
    const alignBtn = h('button', { class: 'se-ibtn', onpointerdown: keep, onclick: () => { cur.align = cur.align === 'center' ? 'left' : cur.align === 'left' ? 'right' : 'center'; applyLook(); ta.focus(); } });
    const bgBtn = h('button', { class: 'se-ibtn se-bgbtn', onpointerdown: keep, onclick: () => {
      if (cur.style === 'neon') { toast(t("네온 글꼴은 배경 없이 써요")); return; }
      cur.bg = cur.bg === 'none' ? 'solid' : cur.bg === 'solid' ? 'soft' : 'none'; applyLook(); ta.focus();
    } }, h('span', {}, 'A'));
    const fontRow = h('div', { class: 'se-fonts' }, ...SE_STYLES.map((st) => h('button', {
      class: 'se-font', 'data-s': st, style: `font:${SE_FONT[st].replace('{s}', 14)}`, onpointerdown: keep,
      onclick: () => { cur.style = st; applyLook(); ta.focus(); },
    }, SE_STYLE_NAME[st])));
    const sz = h('input', { class: 'se-size', type: 'range', min: '30', max: '180', value: String(Math.round(cur.size * 1000)) });
    sz.addEventListener('input', () => { cur.size = Number(sz.value) / 1000; applyLook(); });
    const colors = h('div', { class: 'se-colors' }, ...SE_COLORS.map((c) => h('button', { class: 'se-color', style: `background:${c}`, onpointerdown: keep, onclick: (ev) => { ev.preventDefault(); cur.color = c; applyLook(); ta.focus(); } })));
    const finish = () => {
      cur.text = ta.value.replace(/\s+$/, '');
      hideItem = null;
      if (!cur.text.trim()) { const k = items.indexOf(cur); if (k >= 0) items.splice(k, 1); }
      else { if (isNew) items.push(cur); edited = true; }
      overlay.remove(); setMode('idle'); renderTop();
    };
    const overlay = h('div', { class: 'se-textedit' },
      h('div', { class: 'se-tetop' }, alignBtn, bgBtn, h('div', { style: 'flex:1' }), h('button', { class: 'se-tbtn done', onclick: finish }, t("완료"))),
      h('div', { class: 'se-sizewrap' }, sz),
      h('div', { class: 'se-tamid', onclick: (ev) => { if (ev.target === ev.currentTarget && performance.now() - openedAt > 450) finish(); } }, ta),
      h('div', { class: 'se-tebottom' }, fontRow, colors));
    const openedAt = performance.now();
    ta.addEventListener('input', applyLook);
    root.append(overlay);
    applyLook();
    setTimeout(() => ta.focus(), 30);
  }

  // ---------------- 투표 만들기 ----------------
  function openPollEditor(it) {
    const isNew = !it;
    const cur = it || { kind: 'poll', q: '', o: [t("예"), t("아니요")], x: 0.5, y: 0.56, size: 0.62, rot: 0 };
    setMode('text');
    hideItem = cur; renderTop();
    const qIn = h('textarea', { class: 'pe-q', rows: '2', maxlength: '80', placeholder: t("질문을 입력하세요...") });
    qIn.value = cur.q || '';
    const PH = [t("예"), t("아니요"), t("선택지 3"), t("선택지 4")];
    // 새로 만들 땐 빈 칸(자리표시 예/아니요), 고칠 땐 지금 값
    let vals = isNew ? ['', ''] : pollOpts(cur).map((v, k) => ((k === 0 && (v === '예' || v === t('예'))) || (k === 1 && (v === '아니요' || v === t('아니요'))) ? '' : v));
    const list = h('div', { class: 'pe-list' });
    const addBtn = h('button', { class: 'pe-add', type: 'button' }, t("+ 선택지 추가"));
    const keep = (ev) => ev.preventDefault();
    const paint = () => {
      list.replaceChildren(...vals.map((v, k) => {
        const inp = h('input', { class: `pe-opt pe-c${k}`, maxlength: '24', placeholder: PH[k] });
        inp.value = v;
        inp.addEventListener('input', () => { vals[k] = inp.value; });
        return h('div', { class: 'pe-item' }, inp,
          k >= 2 ? h('button', { class: 'pe-del', type: 'button', 'aria-label': t("선택지 빼기"), onpointerdown: keep, onclick: () => { vals.splice(k, 1); paint(); } }, '×') : null);
      }));
      list.classList.toggle('two', vals.length === 2);
      addBtn.style.display = vals.length >= 4 ? 'none' : '';
    };
    addBtn.addEventListener('pointerdown', keep);
    addBtn.addEventListener('click', () => { if (vals.length < 4) { vals.push(''); paint(); list.lastChild?.querySelector('input')?.focus(); } });
    paint();
    const finish = () => {
      cur.q = qIn.value.trim().slice(0, 80);
      const o = vals.map((v, k) => (String(v).trim() || (k < 2 ? PH[k] : ''))).filter(Boolean).map((v) => v.slice(0, 24));
      cur.o = o.length >= 2 ? o : [tk("예"), tk("아니요")];
      delete cur.a; delete cur.b;
      hideItem = null;
      if (isNew) items.push(cur);
      edited = true;
      overlay.remove(); setMode('idle'); renderTop();
    };
    const remove = () => { const k = items.indexOf(cur); if (k >= 0) items.splice(k, 1); hideItem = null; overlay.remove(); setMode('idle'); renderTop(); };
    const overlay = h('div', { class: 'se-textedit pe-root' },
      h('div', { class: 'se-tetop' }, !isNew ? h('button', { class: 'se-tbtn', onclick: remove }, t("삭제")) : null, h('div', { style: 'flex:1' }), h('button', { class: 'se-tbtn done', onclick: finish }, t("완료"))),
      h('div', { class: 'pe-mid' },
        h('div', { class: 'pe-card' }, qIn, list),
        addBtn,
        h('div', { class: 'pe-tip' }, t("선택지는 2~4개예요. 앞의 두 칸을 비워 두면 \"예 / 아니요\"로 들어가요"))));
    root.append(overlay);
    setTimeout(() => qIn.focus(), 30);
  }

  // ---------------- 음악 ----------------
  function openMusic() {
    const cur = items.find((x) => x.kind === 'music');
    openMusicPicker(root, (m) => {
      if (cur) { cur.music = m; } else items.push({ kind: 'music', music: m, look: 'card', x: 0.5, y: 0.42, size: 0.48, rot: 0, redraw: () => { if (root.isConnected) renderTop(); } });
      edited = true; renderTop(); showFlash(t("톡 누르면 모양이 바뀌어요"));
    }, cur ? () => { items.splice(items.indexOf(cur), 1); renderTop(); } : null);
  }

  // ---------------- 스티커 ----------------
  function openStickers() {
    const now = new Date();
    const timeTxt = now.toLocaleTimeString(LOCALE, { hour: 'numeric', minute: '2-digit' });
    const dateTxt = tt("{0}월 {1}일 {2}요일", now.getMonth() + 1, now.getDate(), [t("일"), t("월"), t("화"), t("수"), t("목"), t("금"), t("토")][now.getDay()]);
    const add = (it) => { items.push({ x: 0.5, y: 0.45, rot: 0, ...it }); edited = true; renderTop(); sheet.remove(); };
    const stkAt = performance.now();
    // 날씨 스티커: 지금 있는 곳의 현재 날씨 (예: ☀️ 3° 서울 마포구)
    const wxText = (d) => { const c = d.w.current; return `${WMO(c.weather_code, c.is_day)[0]} ${Math.round(c.temperature_2m)}°${d.place ? ` ${d.place}` : ''}`; };
    const fresh = (() => { const d = wxCached(); return d && Date.now() - d.at < 30 * 60e3 && d.w.current ? d : null; })();
    const wxChip = h('button', { class: 'se-chip se-chip-wx', onclick: async () => {
      if (wxChip.disabled) return;
      wxChip.disabled = true; wxChip.textContent = t("날씨를 불러오는 중...");
      try { const d = fresh || await wxFetch(true); add({ kind: 'chip', text: wxText(d), size: 0.06, color: '#111111', style: 'box' }); }
      catch { wxChip.disabled = false; wxChip.textContent = t("🌤️ 날씨"); toast(t("날씨를 불러오지 못했어요")); }
    } }, fresh ? wxText(fresh) : t("🌤️ 날씨"));
    const sheet = h('div', { class: 'se-stickers', onclick: (e) => { if (e.target === sheet && performance.now() - stkAt > 450) sheet.remove(); } },
      h('div', { class: 'se-stk-panel' },
        h('div', { class: 'se-stk-chips' },
          h('button', { class: 'se-chip se-chip-poll', onclick: () => { sheet.remove(); const ex = items.find((x) => x.kind === 'poll'); if (ex) { toast(t("투표는 스토리 하나에 한 개만 넣을 수 있어요")); openPollEditor(ex); } else openPollEditor(null); } }, t("📊 투표")),
          h('button', { class: 'se-chip se-chip-mu', onclick: () => { sheet.remove(); openMusic(); } }, t("🎵 음악")),
          h('button', { class: 'se-chip', onclick: () => add({ kind: 'chip', text: `🕒 ${timeTxt}`, size: 0.06, color: '#111111', style: 'box' }) }, `🕒 ${timeTxt}`),
          h('button', { class: 'se-chip', onclick: () => add({ kind: 'chip', text: `📅 ${dateTxt}`, size: 0.055, color: '#111111', style: 'box' }) }, `📅 ${dateTxt}`),
          wxChip),
        h('div', { class: 'se-stk-grid' }, ...SE_EMOJIS.map((em) => h('button', { onclick: () => add({ kind: 'emoji', text: em, size: 0.22 }) }, em)))));
    root.append(sheet);
  }

  // ---------------- 모드 ----------------
  function setMode(m) {
    mode = m;
    root.classList.toggle('drawing', m === 'draw');
    root.classList.toggle('texting', m === 'text');
    if (m === 'draw') syncDrawUi();
  }

  // ---------------- 결과 사진 만들기 ----------------
  async function exportImage() {
    const cv = document.createElement('canvas'); cv.width = SE_W; cv.height = SE_H;
    const ctx = cv.getContext('2d');
    const pic = seFiltered(base, 1440, SE_FILTERS[fi]);
    paintPhoto(ctx, SE_W, SE_H, pic, seBlurBg(pic, SE_W, SE_H));
    const layer = document.createElement('canvas'); layer.width = SE_W; layer.height = SE_H;
    const lc = layer.getContext('2d');
    strokes.forEach((st) => seDrawStroke(lc, st, SE_W, SE_H));
    ctx.drawImage(layer, 0, 0);
    items.forEach((it) => seDrawItem(ctx, it, SE_W));
    const blob = await new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.9));
    return new File([blob], 'story.jpg', { type: 'image/jpeg' });
  }

  // ---------------- 위·아래 버튼 ----------------
  const close = () => { root.classList.add('closing'); setTimeout(() => root.remove(), 200); window.removeEventListener('resize', layout); };
  const tryClose = () => { if (edited && !confirm(t("편집한 내용을 버릴까요?"))) return; close(); };
  const post = async (closeFriends, btn) => {
    btn.disabled = true;
    const old = btn.lastChild.textContent;
    btn.lastChild.textContent = t("올리는 중...");
    try {
      const img = await compressImage(await exportImage(), 1920, IMAGE_LIMIT + 150_000);
      const pl = items.find((x) => x.kind === 'poll');
      const r3 = (v) => Math.round(v * 1000) / 1000;
      const poll = pl ? { q: pl.q || '', o: pollOptsRaw(pl), x: r3(Math.min(1, Math.max(0, pl.x))), y: r3(Math.min(1, Math.max(0, pl.y))), s: r3(pl.size), r: r3(((pl.rot || 0) + Math.PI * 3) % (Math.PI * 2) - Math.PI) } : null;
      const mu = items.find((x) => x.kind === 'music');
      await postStory(img, '', closeFriends, { x: 0.5, y: 0.5 }, poll, mu ? { music: mu.music, mpos: musicPos(mu) } : null);
      toast(closeFriends ? t("친한 친구 스토리를 올렸어요") : t("스토리를 올렸어요"));
      close();
    } catch (e) {
      console.error(e);
      toast(e.message && !e.code ? e.message : authErrorText(e), 3500);
      btn.disabled = false; btn.lastChild.textContent = old;
    }
  };
  const btnAll = h('button', { class: 'sc-share' }, avatar(me, 26), h('span', {}, t("내 스토리")));
  const btnCF = h('button', { class: 'sc-share cf' }, h('span', { class: 'cf-dot' }, '★'), h('span', {}, t("친한 친구")));
  btnAll.addEventListener('click', () => post(false, btnAll));
  btnCF.addEventListener('click', () => post(true, btnCF));
  const tool = (label, ic, fn) => h('button', { class: 'se-tool', 'aria-label': label, onclick: fn }, h('span', { class: 'se-ic' }, ic), h('span', { class: 'se-tl' }, label));
  const tools = h('div', { class: 'se-tools' },
    tool(t("글자"), 'Aa', () => openTextEditor(null)),
    tool(t("음악"), '🎵', openMusic),
    tool(t("그리기"), '✏️', () => setMode('draw')),
    tool(t("스티커"), '😊', openStickers),
    tool(t("필터"), '✨', () => { strip.classList.toggle('open'); }),
    tool(t("저장"), '⤓', async () => { try { const f = await exportImage(); const r = new FileReader(); r.onload = () => saveMedia(r.result, 'photo'); r.readAsDataURL(f); } catch { toast(t("저장하지 못했어요")); } }));
  root.append(
    h('div', { class: 'se-stagewrap' }, frame),
    h('div', { class: 'sc-top se-top' }, h('button', { class: 'sc-close', 'aria-label': t("닫기"), onclick: tryClose }, '✕'), tools),
    drawBar,
    h('div', { class: 'sc-bottom se-bottom' }, strip, h('div', { class: 'se-share' }, btnAll, btnCF),
      h('div', { class: 'se-links' }, h('a', { class: 'sc-cf-link se-cf', href: '#/close-friends', onclick: close }, t("친한 친구 목록 편집")), h('a', { class: 'sc-cf-link se-cf', href: '#/story-hide', onclick: close }, t("스토리 숨기기")))),
  );
  document.body.append(root);
  window.addEventListener('resize', layout);
  requestAnimationFrame(() => { layout(); showFlash(t("옆으로 밀어서 필터 · 화면을 톡 눌러 글자")); });
}

// ── 동영상 스토리 (최대 30초) ─────────────────────────────────────────
//  갤러리에서 영상을 고르면 글자만 얹어서 올려요 (필터·그리기는 사진 스토리 전용).
//  영상 조각은 tmedia/{스토리id}_{번호}, 첫 장면은 media/main 에 (보관함·하이라이트에서는 첫 장면 사진으로 남아요).
const STORY_VIDEO_MAX_SEC = 30;
async function openVideoStoryComposer(file0) {
  let meta = await videoMeta(file0);
  if (!meta.dur) { toast(t("이 영상은 열 수 없어요")); return; }
  if (meta.dur > STORY_VIDEO_MAX_SEC + 0.5) { toast(tt("스토리 영상은 {0}초까지 올릴 수 있어요 (지금 {1}초)", STORY_VIDEO_MAX_SEC, Math.round(meta.dur))); return; }
  const file = await prepareVideo(file0); // 아이폰(HEVC) 영상은 어디서나 재생되게 바꿔요
  if (!file) return;
  if (file !== file0) meta = { ...(await videoMeta(file)), thumb: meta.thumb || (await videoMeta(file)).thumb };
  const url = URL.createObjectURL(file);
  const v = h('video', { class: 'vs-video', src: url, autoplay: true, loop: true, playsinline: true });
  v.muted = true; v.setAttribute('playsinline', '');
  const cap = h('input', { class: 'vs-cap', maxlength: '200', placeholder: t("글자 넣기 (선택)") });
  const mute = h('button', { class: 'vs-mute', type: 'button', 'aria-label': t("소리") }, '🔇');
  mute.addEventListener('click', () => { v.muted = !v.muted; mute.textContent = v.muted ? '🔇' : '🔊'; });
  const root = h('div', { class: 'story-composer vs-root' });
  // 세로 영상은 9:16 틀을 꽉 채우고, 단추로 원래 비율과 바꿔요
  let full = isTall(meta.w, meta.h);
  const fitBtn = h('button', { class: 'vs-mute vs-fit', type: 'button' });
  const drawFit = () => {
    v.classList.toggle('full', full); fitBtn.setAttribute('aria-label', full ? t("화면에 맞춤") : t("화면에 꽉 채움"));
    fitBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="${full ? 'M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5' : 'M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5'}"/></svg>`;
  };
  fitBtn.addEventListener('click', () => { full = !full; haptic(); drawFit(); drawMu(); });
  // 음악 스티커: 끌어서 옮기고, 톡 누르면 모양이 바뀌어요
  let mu = null, muEl = null;
  const vRect = () => { const W = v.offsetWidth, H = v.offsetHeight, nw = v.videoWidth || meta.w || W, nh = v.videoHeight || meta.h || H, k = Math.min(W / nw, H / nh); if (full) return { l: v.offsetLeft, t: v.offsetTop, w: W, h: H }; return { l: v.offsetLeft + (W - nw * k) / 2, t: v.offsetTop + (H - nh * k) / 2, w: nw * k, h: nh * k }; };
  const drawMu = () => {
    muEl?.remove(); muEl = null;
    if (!mu) return;
    const r = vRect();
    muEl = musicSticker(mu.music, mu.look, r.w * mu.size); muEl.classList.add('drag');
    const place = () => { muEl.style.left = `${r.l + mu.x * r.w}px`; muEl.style.top = `${r.t + mu.y * r.h}px`; };
    place();
    let d = null;
    muEl.addEventListener('pointerdown', (e) => { d = { x: e.clientX, y: e.clientY, ox: mu.x, oy: mu.y, moved: false }; try { muEl.setPointerCapture(e.pointerId); } catch { /* 무시 */ } });
    muEl.addEventListener('pointermove', (e) => { if (!d) return; const dx = e.clientX - d.x, dy = e.clientY - d.y; if (!d.moved && Math.hypot(dx, dy) < 6) return; d.moved = true; mu.x = Math.min(1, Math.max(0, d.ox + dx / r.w)); mu.y = Math.min(1, Math.max(0, d.oy + dy / r.h)); place(); });
    muEl.addEventListener('pointerup', () => { const tap = d && !d.moved; d = null; if (tap) { mu.look = mu.look === 'card' ? 'pill' : 'card'; mu.size = mu.look === 'card' ? 0.48 : 0.66; haptic(); drawMu(); } });
    stage.append(muEl);
  };
  const muBtn = h('button', { class: 'vs-mute', type: 'button', 'aria-label': t("음악"), onclick: () => openMusicPicker(root, (m) => { mu = mu ? { ...mu, music: m } : { music: m, look: 'pill', x: 0.5, y: 0.24, size: 0.66 }; drawMu(); }, mu ? () => { mu = null; drawMu(); } : null) }, '🎵');
  const stage = h('div', { class: 'vs-stage' }, v, cap);
  drawFit();
  window.addEventListener('resize', drawMu);
  const close = () => { window.removeEventListener('resize', drawMu); root.remove(); URL.revokeObjectURL(url); };
  let busy = false;
  const post = async (cf, btn) => {
    if (busy) return; busy = true;
    const label = btn.textContent;
    try {
      await postVideoStory(file, full ? await fillMeta(meta) : meta, cap.value.trim(), cf, (p) => { btn.textContent = tt("올리는 중 {0}%", p); }, mu ? { music: mu.music, mpos: musicPos(mu) } : null);
      toast(t("스토리를 올렸어요")); close();
    } catch (e) { console.error(e); toast(e?.message && !/permission/i.test(e.message) ? e.message : t("스토리를 올리지 못했어요")); btn.textContent = label; busy = false; }
  };
  const btnAll = h('button', { class: 'sc-share' }, t("내 스토리"));
  const btnCF = h('button', { class: 'sc-share cf' }, h('span', { class: 'cf-dot' }, '★'), h('span', {}, t("친한 친구")));
  btnAll.addEventListener('click', () => post(false, btnAll));
  btnCF.addEventListener('click', () => post(true, btnCF));
  root.append(
    stage,
    h('div', { class: 'sc-top vs-top' }, h('button', { class: 'sc-close', 'aria-label': t("닫기"), onclick: close }, '✕'), h('span', { class: 'vs-len' }, `🎬 ${fmtClip(meta.dur)}`), h('div', { style: 'display:flex;gap:8px' }, fitBtn, muBtn, mute)),
    h('div', { class: 'sc-bottom vs-bottom' }, h('div', { class: 'se-share' }, btnAll, btnCF)));
  document.body.append(root);
}
// 꽉 채운 영상은 크기를 9:16으로 적어요 → 보는 쪽도 같은 틀로 꽉 채워 보여 주고, 첫 장면 사진도 같은 모양으로 잘라요
async function fillMeta(meta) {
  let thumb = meta.thumb;
  if (thumb) {
    try {
      const im = new Image(); im.src = thumb; await im.decode();
      const w = im.naturalWidth, hh = im.naturalHeight, k = Math.min(w / 9, hh / 16), cw = k * 9, ch = k * 16;
      const cv = document.createElement('canvas'); cv.width = Math.round(cw); cv.height = Math.round(ch);
      cv.getContext('2d').drawImage(im, (w - cw) / 2, (hh - ch) / 2, cw, ch, 0, 0, cv.width, cv.height);
      const out = cv.toDataURL('image/jpeg', 0.8); if (out.length <= 110000) thumb = out;
    } catch (e) { console.warn('첫 장면', e); }
  }
  return { ...meta, w: 1080, h: 1920, thumb };
}
async function postVideoStory(file, meta, caption, closeFriends, onPct, mus = null) {
  const who = await storyAudience(closeFriends); // 팔로워 전체 또는 친한 친구, 숨긴 사람은 빼고
  const ref = doc(collection(db, 'stories'));
  const n = await uploadChunks(collection(db, 'tmedia'), ref.id, file, onPct);
  videoBlobCache.set(ref.id, file);
  const b = writeBatch(db);
  b.set(ref, {
    author: me.uid, caption: caption.slice(0, 200), closeFriends: !!closeFriends,
    ...who.flags, audience: who.audience, createdAt: serverTimestamp(),
    expiresAt: new Date(Date.now() + 24 * 3600 * 1000), w: meta.w || 0, h: meta.h || 0,
    capX: 0.5, capY: 0.78, ...(mus || {}),
    video: { n, size: file.size, type: String(file.type).slice(0, 120), dur: Math.round((meta.dur || 0) * 10) / 10 },
  });
  // 첫 장면 (목록 표지·보관함용). 첫 장면을 못 만들었으면 검은 화면
  b.set(doc(collection(ref, 'media'), 'main'), { image: meta.thumb || 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==' });
  try { await b.commit(); } catch (e) {
    for (let i = 0; i < n; i++) deleteDoc(doc(db, 'tmedia', `${ref.id}_${i}`)).catch(() => {});
    if (String(e?.code || '').includes('permission')) throw new Error(mus ? t("음악 스토리는 아직 준비 중이에요. 음악을 빼고 올려 주세요.") : t("스토리를 올리지 못했어요. 폰의 날짜·시간이 맞는지 확인해 주세요."));
    throw e;
  }
  if (who.flags.open) await syncStoryOpen([ref.id]).catch((e) => console.warn('공개 스토리 목록', e));
}

async function postStory(img, caption, closeFriends, pos = { x: 0.5, y: 0.5 }, poll = null, mus = null) {
  const who = await storyAudience(closeFriends); // 팔로워 전체 또는 친한 친구, 숨긴 사람은 빼고
  const ref = doc(collection(db, 'stories'));
  const b = writeBatch(db);
  b.set(ref, {
    author: me.uid, caption: caption.slice(0, 200), closeFriends: !!closeFriends,
    ...who.flags, audience: who.audience, createdAt: serverTimestamp(),
    expiresAt: new Date(Date.now() + 24 * 3600 * 1000), w: img.w, h: img.h,
    capX: Math.round(pos.x * 1000) / 1000, capY: Math.round(pos.y * 1000) / 1000,
    ...(poll ? { poll } : {}), ...(mus || {}),
  });
  b.set(doc(collection(ref, 'media'), 'main'), { image: img.url });
  if (poll) b.set(doc(ref, 'poll', 'tally'), { c0: 0, c1: 0, c2: 0, c3: 0 }); // 선택지별 투표 수 (누구나 1씩만 올릴 수 있음)
  try {
    await b.commit();
  } catch (e) {
    if (String(e?.code || '').includes('permission')) throw new Error(mus ? t("음악 스토리는 아직 준비 중이에요. 음악을 빼고 올려 주세요.") : t("스토리를 올리지 못했어요. 폰의 날짜·시간이 맞는지 확인해 주세요."));
    throw e;
  }
  if (who.flags.open) await syncStoryOpen([ref.id]).catch((e) => console.warn('공개 스토리 목록', e));
}

async function deleteStory(id, st = null) {
  const ref = doc(db, 'stories', id);
  const b = writeBatch(db);
  b.delete(doc(collection(ref, 'media'), 'main'));
  b.delete(ref);
  await b.commit();
  if (st?.open) syncStoryOpen([], [id]).catch(() => {});
  // 동영상 스토리면 영상 조각도 지워요
  if (st?.video?.n) for (let i = 0; i < Math.min(FILE_MAX_CHUNKS, st.video.n); i++) deleteDoc(doc(db, 'tmedia', `${id}_${i}`)).catch(() => {});
}


// 특정 사람의 지금 볼 수 있는 스토리 (프로필에서 사용)
const storiesOfCache = new Map(); // 프로필 화면이 여러 번 다시 그려져도 한 번만 불러오게 (15초)
function loadStoriesOf(uid) {
  if (uid === me.uid) return Promise.resolve(myStories.filter(storyAlive));
  const c = storiesOfCache.get(uid);
  if (c && Date.now() - c.t < 15000) return c.p;
  const p2 = fetchStoriesOf(uid);
  storiesOfCache.set(uid, { t: Date.now(), p: p2 });
  p2.catch(() => storiesOfCache.delete(uid));
  return p2;
}
async function fetchStoriesOf(uid) {
  const qs = [getDocs(query(collection(db, 'stories'), where('author', '==', uid), where('audience', 'array-contains', me.uid)))];
  const u = await getUser(uid);
  if (!u.isPrivate) {
    qs.push(getDocs(query(collection(db, 'stories'), where('author', '==', uid), where('public', '==', true), where('closeFriends', '==', false))));
  }
  const results = await Promise.allSettled(qs);
  const map = new Map();
  results.forEach((r) => {
    if (r.status === 'fulfilled') r.value.docs.forEach((d) => map.set(d.id, { id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
  });
  // 누군가에게 숨긴 공개 스토리: 번호를 받아 하나씩 (내가 숨겨진 사람이면 서버가 거절해요)
  if (!u.isPrivate) {
    const open = await getDoc(doc(db, 'storyOpen', uid)).then((d) => (d.exists() ? d.data().ids || [] : [])).catch(() => []);
    await Promise.all(open.filter((id) => !map.has(id)).map((id) => getDoc(doc(db, 'stories', id)).then((d) => { if (d.exists()) map.set(id, { id, ...d.data({ serverTimestamps: 'estimate' }) }); }).catch(() => {})));
  }
  return [...map.values()].filter(storyAlive).sort((a, b) => ms(a.createdAt) - ms(b.createdAt));
}

function storyKindFor(list) {
  if (!list.length) return 'none';
  const seen = getSeenStories();
  const unseen = list.filter((st) => !seen.has(st.id));
  if (unseen.some((st) => st.closeFriends)) return 'purple';
  if (unseen.length) return 'green';
  return 'seen';
}

// ---------------------------------------------------------------------
//  스토리 보기
// ---------------------------------------------------------------------
let storyViewerOpen = false;

function openStoryViewer(groups, startGroup = 0, opts = {}) {
  const hlMode = opts.hl || null; // 하이라이트 보기
  if (inFocus()) { toast(t("집중모드 중에는 스토리를 볼 수 없어요")); return; }
  if (storyViewerOpen || !groups.length) return;
  storyViewerOpen = true;
  let gi = startGroup;
  let si = 0;
  let raf = 0;
  let elapsed = 0;
  let lastTick = 0;
  let paused = false;
  let loaded = false;
  let closed = false;
  const mediaCache = new Map();

  const bars = h('div', { class: 'sv-bars' });
  const avSlot = h('div', {});
  const nameEl = h('div', { class: 'sv-name' });
  const timeEl = h('div', { class: 'sv-time' });
  const cfBadge = h('div', { class: 'sv-cf' }, t("★ 친한 친구"));
  // 이름 아래에 흐르는 '♪ 노래 · 가수' (누르면 플레이어)
  const songEl = h('button', { class: 'sv-song', type: 'button', style: 'display:none', onclick: (e) => { e.stopPropagation(); playSong(); } });
  let musEl = null, closePlayer = null;
  function playSong() {
    const m = cleanMusic(story()?.music);
    if (!m || closePlayer) return;
    paused = true;
    closePlayer = openMusicPlayer(root, m, () => { closePlayer = null; paused = false; lastTick = performance.now(); });
  }
  function clearMusic() { musEl?.remove(); musEl = null; songEl.style.display = 'none'; if (closePlayer) closePlayer(); }
  function placeMusic(st) {
    musEl?.remove(); musEl = null;
    const m = cleanMusic(st.music), p = st.mpos;
    if (!m || !p) return;
    const r = imgRect();
    musEl = musicSticker(m, p.k, Math.min(0.95, Math.max(0.2, +p.z || 0.5)) * r.width);
    musEl.append(h('span', { class: 'mu-play', html: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13a1 1 0 001.5.9l10.4-6.5a1 1 0 000-1.8L9.5 4.6A1 1 0 008 5.5z"/></svg>' }));
    musEl.style.left = `${r.left + (+p.x || 0) * r.width}px`; musEl.style.top = `${r.top + (+p.y || 0) * r.height}px`;
    musEl.style.transform = `translate(-50%,-50%) rotate(${+p.r || 0}rad)`;
    ['pointerdown', 'pointerup'].forEach((ev) => musEl.addEventListener(ev, (e) => e.stopPropagation()));
    musEl.addEventListener('click', (e) => { e.stopPropagation(); playSong(); });
    stage.append(musEl);
  }
  const imgEl = h('img', { class: 'sv-img', alt: '' });
  // 동영상 스토리: 첫 장면(imgEl) 위에 영상을 겹쳐 틀어요
  const vidEl = h('video', { class: 'sv-img sv-vid', playsinline: true, preload: 'auto' });
  vidEl.setAttribute('playsinline', ''); vidEl.setAttribute('webkit-playsinline', '');
  let isVid = false, vidUrl = '', svMuted = false;
  const muteBtn = h('button', { class: 'sv-mute', 'aria-label': t("소리"), style: 'display:none', onclick: (e) => { e.stopPropagation(); svMuted = !svMuted; vidEl.muted = svMuted; muteBtn.textContent = svMuted ? '🔇' : '🔊'; } }, '🔊');
  ['pointerdown', 'pointerup'].forEach((t) => muteBtn.addEventListener(t, (e) => e.stopPropagation()));
  const stopVid = () => { isVid = false; try { vidEl.pause(); } catch { /* 무시 */ } vidEl.removeAttribute('src'); vidEl.style.display = 'none'; muteBtn.style.display = 'none'; if (vidUrl) { URL.revokeObjectURL(vidUrl); vidUrl = ''; } };
  const spinner = h('div', { class: 'spinner sv-spin' });
  const captionEl = h('div', { class: 'sv-caption' });
  const bottom = h('div', { class: 'sv-bottom' });
  const stage = h('div', { class: 'sv-stage' }, imgEl, vidEl, spinner, captionEl);
  const root = h('div', { class: 'story-viewer' },
    stage,
    h('div', { class: 'sv-top' }, bars,
      h('div', { class: 'sv-head' },
        h('button', { class: 'sv-user', onclick: () => { const uid = groups[gi].uid; close(); go(`#/u/${uid === me.uid ? 'me' : uid}`); } },
          avSlot, h('div', {}, h('div', { style: 'display:flex;gap:6px;align-items:baseline' }, nameEl, timeEl), cfBadge)),
        songEl, muteBtn,
        h('button', { class: 'sv-x', 'aria-label': t("닫기"), onclick: () => close() }, '✕'))),
    bottom);
  document.body.append(root);
  requestAnimationFrame(() => root.classList.add('show'));
  // 기록 한 칸 쌓기: 이때 '앞으로 가기' 기록(예: 방금 나온 DM)도 지워져서, 옆으로 쓸어도 DM이 나오지 않아요.
  // 뒤로 가기 제스처를 하면 스토리만 닫혀요.
  let closedByPop = false;
  if (!noHist()) try { history.pushState({ ...(history.state || {}), sv: true }, '', location.href); } catch { /* 무시 */ }
  const onPop = () => { if (!closed && !svBackPending) { closedByPop = true; close(); } };
  window.addEventListener('popstate', onPop);

  const group = () => groups[gi];
  const story = () => group().stories[si];

  async function getMedia(st) {
    if (!mediaCache.has(st.id)) {
      const mref = st.hl ? doc(db, 'highlights', st.hl.owner, 'list', st.hl.hid, 'items', st.id, 'media', 'main') : doc(db, 'stories', st.id, 'media', 'main');
      mediaCache.set(st.id, getDoc(mref)
        .then((d) => (d.exists() ? d.data().image : null)).catch(() => null));
    }
    return mediaCache.get(st.id);
  }

  function renderBars() {
    bars.replaceChildren(...group().stories.map((_, i) =>
      h('div', { class: 'sv-bar' }, h('div', { class: 'sv-fill', style: `width:${i < si ? 100 : 0}%` }))));
  }
  function setFill(p) {
    const fill = bars.children[si]?.firstChild;
    if (fill) fill.style.width = `${Math.min(100, p * 100)}%`;
  }

  async function show() {
    cancelAnimationFrame(raf);
    stopVid();
    const g = group();
    const st = story();
    loaded = false; elapsed = 0;
    renderBars();
    const u = await getUser(g.uid);
    if (closed) return;
    avSlot.replaceChildren(avatar(u, 32));
    nameEl.textContent = hlMode ? hlMode.title : (g.uid === me.uid ? t("내 스토리") : u.username);
    timeEl.textContent = timeAgo(st.createdAt);
    cfBadge.style.display = st.closeFriends ? '' : 'none';
    captionEl.textContent = st.caption || '';
    captionEl.style.display = 'none'; // 사진이 뜬 뒤 위치를 맞춰서 보여줌
    clearPoll(); clearMusic();
    { const m = cleanMusic(st.music); if (m) { songEl.replaceChildren(h('i', {}, '♪'), h('span', { class: 'sv-song-w' }, h('span', {}, muName(m)))); songEl.style.display = ''; } }
    renderBottom(g, st, u);
    imgEl.style.opacity = '0';
    // 동영상 스토리는 첫 장면을 영상과 같은 크기로 (글자·투표 위치를 영상에 맞추려고)
    imgEl.classList.toggle('sv-fill', !!(st.video?.n && !st.hl));
    vidEl.classList.toggle('full', st.h > 0 && st.w * 16 === st.h * 9);
    spinner.style.display = '';
    const url = await getMedia(st);
    if (closed || story() !== st) return;
    // 다음 사진 미리 받아두기
    const nxt = g.stories[si + 1] || groups[gi + 1]?.stories[0];
    if (nxt) getMedia(nxt);
    if (!url) { next(); return; }
    imgEl.onload = () => {
      if (story() !== st) return;
      spinner.style.display = 'none';
      imgEl.style.opacity = '1';
      placeViewerCaption(st);
      placePoll(st, g); placeMusic(st);
      if (st.video?.n && !st.hl) { startVideo(st); } else { loaded = true; }
      lastTick = performance.now();
      if (!st.hl) markStorySeen(st.id);
      if (g.uid !== me.uid && !st.hl) {
        // 처음 볼 때만 기록됨 (이미 있으면 규칙이 막아서 처음 본 시간과 하트가 그대로 남아요)
        setDoc(doc(db, 'stories', st.id, 'views', me.uid), { at: serverTimestamp() }, { merge: true }).catch(() => {});
      }
      tick();
    };
    imgEl.src = url;
  }
  // ---- 투표: 사진에 그려진 투표 위에 누를 수 있는 똑같은 투표판을 겹침 ----
  let pollEl = null, pollUnsub = null;
  function clearPoll() { pollUnsub?.(); pollUnsub = null; pollEl?.remove(); pollEl = null; }
  // 사진이 화면에서 차지하는 자리 (열리는 애니메이션·확대 중에도 정확하게: 변형 전 크기로 계산)
  function imgRect() {
    const W = imgEl.offsetWidth, H = imgEl.offsetHeight;
    const nw = imgEl.naturalWidth || W, nh = imgEl.naturalHeight || H;
    const sc = Math.min(W / nw, H / nh); // object-fit: contain 일 때 실제 사진 크기
    const w = nw * sc, hh = nh * sc;
    return { left: imgEl.offsetLeft + (W - w) / 2, top: imgEl.offsetTop + (H - hh) / 2, width: w, height: hh };
  }
  async function placePoll(st, g) {
    clearPoll();
    const pl = st.poll;
    if (!pl || st.hl) return; // 하이라이트·보관함은 사진에 그려진 그대로
    const sr = { left: 0, top: 0 }, r = imgRect();
    const it = { q: pl.q, o: pl.o, size: pl.s };
    const geo = pollGeom(it, r.width);
    const mine = g.uid === me.uid;
    const n = geo.opts.length;
    const btns = geo.opts.map((o, k) => h('button', { class: `pv-opt pv-c${k}`, type: 'button', style: `--pc:${POLL_COLORS[k]}` + (geo.mode === 'list' ? `;height:${geo.oh}px;border-radius:${geo.oh / 2}px` : '') },
      h('span', { class: 'pv-fill' }), h('span', { class: 'pv-txt' }, o), h('span', { class: 'pv-pct' })));
    const body = geo.mode === 'row'
      ? h('div', { class: 'pv-row', style: `height:${geo.rh}px` }, btns[0], h('span', { class: 'pv-div' }), btns[1])
      : h('div', { class: 'pv-list', style: `height:${geo.rh}px;padding:${geo.pad}px;gap:${geo.gap}px` }, ...btns);
    const el = h('div', { class: 'sv-poll pm-' + geo.mode },
      geo.lines.length ? h('div', { class: 'pv-q', style: `height:${geo.hh}px;padding-top:${28 * geo.u}px` }, ...geo.lines.map((l) => h('div', { style: `height:${geo.lh}px;line-height:${geo.lh}px` }, l))) : null,
      body);
    el.style.cssText += `left:${r.left - sr.left + pl.x * r.width}px;top:${r.top - sr.top + pl.y * r.height}px;width:${geo.cw}px;border-radius:${geo.r}px;`
      + `transform:translate(-50%,-50%) rotate(${pl.r || 0}rad);--u:${geo.u}px`;
    // 투표판을 눌러도 이전·다음 스토리로 넘어가지 않게
    ['pointerdown', 'pointerup', 'click'].forEach((t) => el.addEventListener(t, (e) => e.stopPropagation()));
    stage.append(el);
    pollEl = el;
    let tally = {}, myVote = null;
    const cnt = (k) => Number(tally[`c${k}`]) || 0;
    const show2 = () => {
      let total = 0; for (let k = 0; k < n; k++) total += cnt(k);
      const revealed = mine || myVote !== null;
      el.classList.toggle('revealed', revealed);
      btns.forEach((btn, k) => {
        const pct = total ? Math.round(cnt(k) / total * 100) : 0;
        btn.querySelector('.pv-pct').textContent = revealed ? `${pct}%` : '';
        btn.querySelector('.pv-fill').style.width = revealed ? `${pct}%` : '0%';
        btn.classList.toggle('chosen', myVote === k);
        btn.disabled = revealed;
      });
    };
    show2();
    const tref = doc(db, 'stories', st.id, 'poll', 'tally');
    pollUnsub = onSnapshot(tref, (d) => { if (d.exists()) { tally = d.data(); show2(); } }, () => {});
    if (!mine) {
      getDoc(doc(db, 'stories', st.id, 'votes', me.uid)).then((d) => { if (d.exists() && pollEl === el) { myVote = d.data().c; show2(); } }).catch(() => {});
      const vote = async (k) => {
        if (myVote !== null) return;
        myVote = k;
        tally = { ...tally, [`c${k}`]: cnt(k) + 1 };
        haptic(); show2();
        try {
          const bt = writeBatch(db);
          bt.set(doc(db, 'stories', st.id, 'votes', me.uid), { c: k, at: serverTimestamp() });
          bt.update(tref, { [`c${k}`]: increment(1) });
          await bt.commit();
          sendNotif(g.uid, 'story_vote', st.id, { nid: `sv_${st.id}_${me.uid}`, text: String(pl.o?.[k] || '').slice(0, 40) });
        } catch (e) { console.error(e); myVote = null; tally = { ...tally, [`c${k}`]: Math.max(0, cnt(k) - 1) }; show2(); toast(authErrorText(e)); }
      };
      btns.forEach((btn, k) => btn.addEventListener('click', () => vote(k)));
    }
  }
  // 글자를 올린 사람이 놓은 자리에 (사진 기준 비율)
  function placeViewerCaption(st) {
    if (!st.caption) { captionEl.style.display = 'none'; return; }
    const sr = { left: 0, top: 0 }, r = imgRect();
    const x = typeof st.capX === 'number' ? st.capX : 0.5, y = typeof st.capY === 'number' ? st.capY : 0.5;
    captionEl.style.left = `${r.left - sr.left + x * r.width}px`;
    captionEl.style.top = `${r.top - sr.top + y * r.height}px`;
    captionEl.style.maxWidth = `${Math.max(120, r.width - 32)}px`;
    captionEl.style.display = '';
  }

  // 동영상 스토리 틀기: 소리 켜고 틀다가 막히면(자동 재생 제한) 소리 끄고 틀어요
  function startVideo(st) {
    spinner.style.display = '';
    loadChunks(collection(db, 'tmedia'), st.id, st.video.n, st.video.type).then(async (blob) => {
      if (closed || story() !== st) return;
      vidUrl = URL.createObjectURL(blob);
      vidEl.src = vidUrl; vidEl.muted = svMuted; vidEl.currentTime = 0;
      try { await vidEl.play(); } catch { svMuted = true; vidEl.muted = true; try { await vidEl.play(); } catch { /* 무시 */ } }
      if (closed || story() !== st) { stopVid(); return; }
      muteBtn.textContent = svMuted ? '🔇' : '🔊';
      muteBtn.style.display = ''; vidEl.style.display = 'block'; spinner.style.display = 'none'; imgEl.style.opacity = '0';
      isVid = true; loaded = true; lastTick = performance.now();
    }).catch(() => { if (story() === st) { spinner.style.display = 'none'; loaded = true; } }); // 영상을 못 받으면 첫 장면 사진으로 5초
  }
  function tick() {
    raf = requestAnimationFrame((t) => {
      if (closed) return;
      if (isVid) { // 영상: 영상 길이만큼, 누르고 있으면 멈춤
        if (paused && !vidEl.paused) vidEl.pause();
        else if (!paused && vidEl.paused && !vidEl.ended) vidEl.play().catch(() => {});
        const d = vidEl.duration || story().video?.dur || 1;
        setFill(vidEl.currentTime / d);
        if (vidEl.ended || vidEl.currentTime >= d - 0.05) { next(); return; }
        lastTick = t; tick(); return;
      }
      if (!paused && loaded) {
        elapsed += t - lastTick;
        const len = story().music ? STORY_MS * 2 : STORY_MS; // 음악이 있으면 들어 볼 틈이 있게 10초
        setFill(elapsed / len);
        if (elapsed >= len) { next(); return; }
      }
      lastTick = t;
      tick();
    });
  }

  function next() {
    if (si < group().stories.length - 1) { si++; show(); return; }
    if (gi < groups.length - 1) { gi++; si = firstUnseenIndex(group()); show(); return; }
    close();
  }
  function prev() {
    if (si > 0) { si--; show(); return; }
    if (gi > 0) { gi--; si = 0; show(); return; }
    elapsed = 0; setFill(0);
  }
  // 옆으로 쓸기: 다음 사람(왼쪽으로) · 이전 사람(오른쪽으로) — 인스타처럼 화면이 밀려 들어옴
  function slideIn(dir) {
    stage.style.transition = 'none';
    stage.style.transform = `translate3d(${dir * 100}%,0,0)`;
    void stage.offsetWidth;
    stage.style.transition = 'transform .42s var(--ios)';
    stage.style.transform = '';
    setTimeout(() => { stage.style.transition = ''; }, 440);
  }
  function nextGroup() {
    if (gi < groups.length - 1) { gi++; si = groups[gi].uid === me.uid ? 0 : firstUnseenIndex(group()); show(); slideIn(1); return true; }
    close(); return true;
  }
  function prevGroup() {
    if (gi > 0) { gi--; si = groups[gi].uid === me.uid ? 0 : firstUnseenIndex(group()); show(); slideIn(-1); return true; }
    return false;
  }
  function firstUnseenIndex(g) {
    const seen = getSeenStories();
    const i = g.stories.findIndex((st) => !seen.has(st.id));
    return i < 0 ? 0 : i;
  }

  function close() {
    if (closed) return;
    closed = true;
    clearPoll(); clearMusic();
    stopVid();
    window.removeEventListener('popstate', onPop);
    if (!closedByPop && history.state && history.state.sv) {
      svBackPending = true;
      history.back();
      setTimeout(svFlush, 500); // 혹시 신호가 안 와도 멈추지 않게
    }
    storyViewerOpen = false;
    cancelAnimationFrame(raf);
    root.classList.remove('show');
    root.classList.add('closing');
    setTimeout(() => root.remove(), 220);
    convWatchers.forEach((f) => f()); // 테두리(본 스토리) 다시 그리기
  }

  // 아래쪽: 남의 스토리 → 답장 / 내 스토리 → 본 사람·삭제
  function renderBottom(g, st, u) {
    if (st.hl) {
      // 하이라이트: 내 것이면 빼기 버튼, 남의 것이면 아무것도 없음
      if (g.uid !== me.uid) { bottom.replaceChildren(h('div', { style: 'flex:1' }), h('button', { class: 'sv-more', 'aria-label': t("신고"), onclick: () => { paused = true; openReportSheet({ kind: 'story', target: g.uid, targetName: u?.username || '', storyId: st.id, excerpt: st.caption || '', onClose: () => { paused = false; lastTick = performance.now(); } }); } }, '⋯')); return; }
      bottom.replaceChildren(h('button', { class: 'sv-delete', onclick: async () => {
        paused = true;
        if (!confirm(t("이 스토리를 하이라이트에서 뺄까요?"))) { paused = false; lastTick = performance.now(); return; }
        try {
          const left = await removeFromHighlight(st.hl.hid, st.id, g.stories.length - 1);
          g.stories.splice(si, 1);
          paused = false;
          if (!left || !g.stories.length) { close(); route(); return; }
          if (si >= g.stories.length) si = g.stories.length - 1;
          show();
        } catch (e) { toast(authErrorText(e)); paused = false; }
      } }, t("하이라이트에서 빼기")));
      return;
    }
    if (g.uid === me.uid) {
      const viewersBtn = h('button', { class: 'sv-viewers' }, t("👁 본 사람 보기"));
      viewersBtn.addEventListener('click', () => openViewersSheet(st));
      const hlBtn = h('button', { class: 'sv-hl', onclick: async () => {
        paused = true;
        const getImage = () => getMedia(st);
        let thumb = '';
        try { thumb = await storyThumb(await getImage()); } catch { /* 무시 */ }
        openAddToHighlightSheet([{ key: st.id, live: true, meta: storyMeta(st), at: st.createdAt, thumb, getImage }],
          () => { paused = false; lastTick = performance.now(); });
      } }, h('span', { class: 'sv-hl-ic' }, '♡'), t("하이라이트"));
      bottom.replaceChildren(viewersBtn, hlBtn,
        h('button', { class: 'sv-delete', onclick: async () => {
          paused = true;
          if (!confirm(t("이 스토리를 삭제할까요?"))) { paused = false; lastTick = performance.now(); return; }
          await deleteStory(st.id, st).catch((e) => toast(authErrorText(e)));
          g.stories.splice(si, 1);
          paused = false;
          if (!g.stories.length) { close(); return; }
          if (si >= g.stories.length) si = g.stories.length - 1;
          show();
        } }, t("삭제")));
      return;
    }
    const input = h('input', { class: 'sv-reply', placeholder: tt("{0}님에게 답장...", u.username), maxlength: '500' });
    const send = h('button', { class: 'sv-send', disabled: true }, t("보내기"));
    input.addEventListener('focus', () => { paused = true; });
    input.addEventListener('blur', () => { paused = false; lastTick = performance.now(); });
    input.addEventListener('input', () => { send.disabled = !input.value.trim(); });
    const doSend = async () => {
      const text = input.value.trim();
      if (!text) return;
      send.disabled = true;
      try {
        let thumb = '';
        try { thumb = await storyThumb(await getMedia(st)); } catch { /* 사진 없이 보냄 */ }
        await sendDirectMessage(g.uid, text, { story: { id: st.id, owner: g.uid, thumb, exp: ms(st.expiresAt) || Date.now() + 86400000 } });
        input.value = '';
        input.blur();
        toast(t("답장을 보냈어요"));
      } catch (e) { console.error(e); toast(authErrorText(e)); send.disabled = false; }
    };
    send.addEventListener('pointerdown', (e) => e.preventDefault()); // 누를 때 입력칸이 포커스를 잃어 버튼이 밀려나지 않게
    send.addEventListener('click', doSend);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); doSend(); } });
    bottom.replaceChildren(h('div', { class: 'sv-replybox' }, input, send), storyHeartBtn(st), h('button', { class: 'sv-more', 'aria-label': t("신고"), onclick: () => { paused = true; openReportSheet({ kind: 'story', target: g.uid, targetName: u?.username || '', storyId: st.id, excerpt: st.caption || '', onClose: () => { paused = false; lastTick = performance.now(); } }); } }, '⋯'));
  }

  // ---- 스토리 하트 (좋아요): 본 사람 기록(views/{나})에 liked 표시 ----
  const likedMap = new Map(); // 스토리 id → 내가 하트 눌렀는지
  const HEART_SVG = '<svg viewBox="0 0 24 24"><path d="M12 20.5s-7.5-4.4-9.3-9.2C1.4 7.8 3.6 4.5 7 4.5c2 0 3.7 1.1 5 2.8 1.3-1.7 3-2.8 5-2.8 3.4 0 5.6 3.3 4.3 6.8-1.8 4.8-9.3 9.2-9.3 9.2z"/></svg>';
  function storyHeartBtn(st) {
    const btn = h('button', { class: 'sv-heart', type: 'button', 'aria-label': t("좋아요"), 'aria-pressed': 'false', html: HEART_SVG });
    const paint = () => { const on = !!likedMap.get(st.id); btn.classList.toggle('on', on); btn.setAttribute('aria-pressed', on ? 'true' : 'false'); btn.setAttribute('aria-label', on ? t("좋아요 취소") : t("좋아요")); };
    paint();
    if (!likedMap.has(st.id)) {
      // 예전에 눌렀는지 확인 (내 기록은 나도 읽을 수 있어요)
      getDoc(doc(db, 'stories', st.id, 'views', me.uid)).then((d) => {
        if (!likedMap.has(st.id)) { likedMap.set(st.id, !!d.data()?.liked); if (story() === st) paint(); }
      }).catch(() => {});
    }
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const on = !likedMap.get(st.id);
      likedMap.set(st.id, on);
      paint();
      if (on) {
        haptic();
        btn.classList.remove('pop'); void btn.offsetWidth; btn.classList.add('pop');
        heartBurst(btn);
      }
      const ref = doc(db, 'stories', st.id, 'views', me.uid);
      const notify = () => { if (on) sendNotif(st.author, 'story_like', st.id, { nid: `sl_${st.id}_${me.uid}` }); else dropNotif(st.author, `sl_${st.id}_${me.uid}`); };
      try { await updateDoc(ref, { liked: on }); notify(); }
      catch {
        try { await setDoc(ref, { at: serverTimestamp(), liked: on }); notify(); } // 본 기록이 아직 없으면 같이 만듦
        catch (err) { console.error(err); likedMap.set(st.id, !on); paint(); toast(authErrorText(err)); }
      }
    });
    return btn;
  }
  // 하트를 누르면 작은 하트들이 위로 날아오름
  function heartBurst(btn) {
    const r = btn.getBoundingClientRect();
    for (let i = 0; i < 7; i++) {
      const p = h('span', { class: 'sv-hfly', html: HEART_SVG });
      const dx = (Math.random() - 0.5) * 90, dy = -(70 + Math.random() * 110), rot = (Math.random() - 0.5) * 60, sc = 0.5 + Math.random() * 0.6;
      p.style.cssText = `left:${r.left + r.width / 2}px;top:${r.top + r.height / 2}px;--dx:${dx}px;--dy:${dy}px;--rot:${rot}deg;--sc:${sc};animation-delay:${i * 35}ms`;
      document.body.append(p);
      setTimeout(() => p.remove(), 1100 + i * 35);
    }
  }

  async function openViewersSheet(st) {
    paused = true;
    const list = h('div', { class: 'sheet-list' }, h('div', { class: 'spinner', style: 'margin:24px auto' }));
    const sheet = h('div', { class: 'sheet-back', onclick: (e) => { if (e.target === sheet) closeSheet(); } },
      h('div', { class: 'sheet' }, h('div', { class: 'sheet-title' }, t("본 사람")), list));
    const closeSheet = () => { sheet.remove(); paused = false; lastTick = performance.now(); };
    root.append(sheet);
    try {
      const snap = await getDocs(collection(db, 'stories', st.id, 'views'));
      // 하트 누른 사람을 위로, 그다음 최근에 본 순서
      // 투표가 있으면 누가 뭘 골랐는지
      const votes = new Map();
      if (st.poll) { try { (await getDocs(collection(db, 'stories', st.id, 'votes'))).docs.forEach((d) => votes.set(d.id, d.data().c)); } catch { /* 무시 */ } }
      const views = snap.docs.map((d) => ({ uid: d.id, at: d.data().at, liked: !!d.data().liked }))
        .sort((a, b) => (b.liked - a.liked) || (ms(b.at) - ms(a.at)));
      const users = await getUsers(views.map((v) => v.uid));
      const byUid = new Map(views.map((v) => [v.uid, v]));
      list.replaceChildren();
      if (!users.length) { list.append(h('div', { class: 'empty' }, t("아직 본 사람이 없어요."))); return; }
      const likes = views.filter((v) => v.liked).length;
      sheet.querySelector('.sheet-title').replaceChildren(...[tt("본 사람 {0}명", views.length),
        likes ? h('span', { class: 'sv-likes-sum' }, h('span', { class: 'sv-lh', html: HEART_SVG }), String(likes)) : null].filter(Boolean));
      users.forEach((uu) => { const v = byUid.get(uu.uid) || {}; list.append(h('button', { class: 'row', onclick: () => { closeSheet(); close(); go(`#/u/${uu.uid}`); } },
        avatar(uu, 40), h('div', { class: 'main' }, h('div', { class: 'l1' }, uu.username), h('div', { class: 'l2' }, timeAgo(v.at))),
        votes.has(uu.uid) ? h('span', { class: 'sv-vote-tag', style: `--pc:${POLL_COLORS[votes.get(uu.uid)] || '#888'}` }, pollOpts(st.poll)[votes.get(uu.uid)] || '') : null,
        v.liked ? h('span', { class: 'sv-row-heart', 'aria-label': t("하트를 눌렀어요"), html: HEART_SVG }) : null)); });
    } catch (e) { console.error(e); list.replaceChildren(h('div', { class: 'empty' }, t("목록을 불러오지 못했어요."))); }
  }

  // ---- 제스처: 탭(왼쪽=이전, 오른쪽=다음), 꾹 누르기=멈춤, 아래로 쓸기=닫기, 두 손가락=확대 ----
  let downAt = 0, downX = 0, downY = 0, dragging = false, holdTimer = null, held = false, hSwipe = false;
  // 아래로 끌어 닫기: 화면 한 번 그릴 때 한 번만 움직임
  let pulling = false, pullY0 = 0, pullDy = 0, pullRaf = 0, pullT = 0, pullLastY = 0, pullV = 0, pullHist = [];
  const paintPull = () => {
    pullRaf = 0;
    const now = performance.now();
    if (pullT) pullV = pullV * 0.6 + ((pullDy - pullLastY) / Math.max(1, now - pullT)) * 0.4;
    pullT = now; pullLastY = pullDy;
    const sc = 1 - Math.min(pullDy, 500) / 1600;
    root.style.transform = `translate3d(0, ${pullDy * 0.75}px, 0) scale(${sc.toFixed(4)})`;
    root.style.setProperty('--pull-fade', String(Math.max(0, 1 - pullDy / 260)));
  };
  // 두 손가락으로 벌리면 확대 (인스타처럼): 손을 떼면 원래 자리로 부드럽게 돌아와요
  const ptrs = new Map();
  const pz = { on: false, used: false, d0: 0, mx0: 0, my0: 0 };
  const pinchInfo = () => {
    const [a, b2] = [...ptrs.values()];
    return { d: Math.hypot(a.x - b2.x, a.y - b2.y) || 1, mx: (a.x + b2.x) / 2, my: (a.y + b2.y) / 2 };
  };
  const startPinch = () => {
    const { d, mx, my } = pinchInfo();
    const r = stage.getBoundingClientRect();
    Object.assign(pz, { on: true, used: true, d0: d, mx0: mx, my0: my });
    clearTimeout(holdTimer); dragging = false; held = false;
    root.classList.remove('holding'); root.style.transform = '';
    paused = true;
    stage.style.transition = 'none';
    stage.style.transformOrigin = `${mx - r.left}px ${my - r.top}px`;
    root.classList.add('zooming');
  };
  const movePinch = () => {
    const { d, mx, my } = pinchInfo();
    let sc = d / pz.d0;
    if (sc < 1) sc = 1 - (1 - sc) * 0.3; // 작게는 조금만
    sc = Math.min(sc, 4);
    stage.style.transform = `translate3d(${mx - pz.mx0}px, ${my - pz.my0}px, 0) scale(${sc.toFixed(3)})`;
  };
  const endPinch = () => {
    pz.on = false;
    stage.style.transition = 'transform .56s var(--spring)';
    stage.style.transform = '';
    root.classList.remove('zooming');
    setTimeout(() => { if (!pz.on) { stage.style.transition = ''; stage.style.transformOrigin = ''; } }, 580);
  };
  // 아이폰 사파리의 화면 전체 확대는 막고, 스토리만 확대
  ['gesturestart', 'gesturechange'].forEach((t) => stage.addEventListener(t, (e) => e.preventDefault()));
  stage.addEventListener('pointerdown', (e) => {
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { stage.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    if (ptrs.size === 2) { startPinch(); return; }
    if (ptrs.size > 2 || pz.on) return;
    pz.used = false;
    downAt = performance.now(); downX = e.clientX; downY = e.clientY; dragging = true; held = false;
    holdTimer = setTimeout(() => { held = true; paused = true; root.classList.add('holding'); }, 220);
  });
  stage.addEventListener('pointermove', (e) => {
    if (ptrs.has(e.pointerId)) ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pz.on) { if (ptrs.size >= 2) movePinch(); return; }
    if (!dragging) return;
    const dy = e.clientY - downY, dx = e.clientX - downX;
    // 옆으로 밀기: 화면이 손가락을 따라 살짝 움직임 (놓으면 다음·이전 사람)
    if (!pulling && (hSwipe || (Math.abs(dx) > 12 && Math.abs(dx) > Math.abs(dy) * 1.2))) {
      if (!hSwipe) {
        hSwipe = true;
        clearTimeout(holdTimer); held = false; paused = true;
        root.classList.remove('holding');
        stage.style.transition = 'none';
      }
      const edge = (dx > 0 && gi === 0) || (dx < 0 && gi === groups.length - 1 && false);
      stage.style.transform = `translate3d(${edge ? dx * 0.2 : dx * 0.85}px,0,0)`;
      return;
    }
    if (!pulling) {
      // 아래로 확실히 끌기 시작했을 때만 (손가락 떨림·옆으로 밀기는 무시)
      if (dy < 10 || Math.abs(dx) > dy) return;
      pulling = true; pullY0 = e.clientY;
      clearTimeout(holdTimer); held = false;
      paused = true;
      root.classList.remove('holding');
      root.classList.add('pulling');
      root.style.transition = 'none'; // 손가락을 그대로 따라오게 (애니메이션이 끼면 버벅임)
    }
    pullDy = Math.max(0, e.clientY - pullY0);
    const now = performance.now();
    pullHist.push([now, e.clientY]);
    while (pullHist.length > 2 && now - pullHist[0][0] > 90) pullHist.shift();
    if (!pullRaf) pullRaf = requestAnimationFrame(paintPull);
  });
  const end = (e) => {
    ptrs.delete(e.pointerId);
    if (pz.on && ptrs.size < 2) endPinch();
    if (pz.used) { // 확대했던 손가락들: 탭·닫기로 보지 않음, 다 떼면 다시 재생
      if (!ptrs.size) { pz.used = false; paused = false; lastTick = performance.now(); }
      return;
    }
    if (!dragging) return;
    dragging = false;
    clearTimeout(holdTimer);
    root.classList.remove('holding');
    const dy = e.clientY - downY;
    const dx = e.clientX - downX;
    if (pulling) {
      pulling = false;
      cancelAnimationFrame(pullRaf); pullRaf = 0;
      // 마지막 0.09초 동안의 속도: 빠르게 튕기면 짧게 끌어도 닫힘
      const h0 = pullHist[0], now = performance.now();
      const v = h0 && now - h0[0] < 160 ? (e.clientY - h0[1]) / Math.max(16, now - h0[0]) : 0;
      const fling = v > 0.45;
      pullT = 0; pullV = 0; pullHist = [];
      root.classList.remove('pulling');
      if (dy > 110 || (fling && dy > 35)) {
        // 지금 위치에서 그대로 아래로 내려가며 사라짐
        root.style.transition = 'transform .22s cubic-bezier(.3,.6,.4,1), opacity .22s ease';
        root.style.transform = `translate3d(0, ${Math.max(pullDy * 0.75 + 160, window.innerHeight * 0.45)}px, 0) scale(.82)`;
        root.style.opacity = '0';
        pullDy = 0;
        close();
        return;
      }
      root.style.transition = 'transform .56s var(--spring)';
      root.style.transform = '';
      root.style.removeProperty('--pull-fade');
      pullDy = 0;
      setTimeout(() => { if (!pulling) root.style.transition = ''; }, 580);
      paused = false; lastTick = performance.now();
      return;
    }
    if (hSwipe) {
      hSwipe = false;
      const W = stage.getBoundingClientRect().width || window.innerWidth;
      const done = Math.abs(dx) > Math.min(90, W * 0.22) && (dx < 0 ? nextGroup() : prevGroup());
      if (!done) { stage.style.transition = 'transform .5s var(--spring)'; stage.style.transform = ''; setTimeout(() => { stage.style.transition = ''; }, 520); }
      paused = false; lastTick = performance.now();
      return;
    }
    root.style.transform = '';
    if (dy > 110) { close(); return; }
    if (held) { paused = false; lastTick = performance.now(); return; }
    if (Math.abs(dx) < 15 && Math.abs(dy) < 15 && performance.now() - downAt < 400) {
      const sb = stage.getBoundingClientRect();
      if (e.clientX - sb.left < sb.width * 0.3) prev(); else next();
    }
    paused = false; lastTick = performance.now();
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);
  stage.addEventListener('contextmenu', (e) => e.preventDefault());

  // 시작
  si = groups[gi].uid === me.uid ? 0 : firstUnseenIndex(group());
  show();
}

// 프로필 화면용: 스토리 테두리 + 탭하면 스토리 보기
function attachProfileStory(avEl, user) {
  const wrap = h('div', { class: 'profile-story' }, storyRing(avEl, 'none'));
  loadStoriesOf(user.uid).then((list) => {
    if (!list.length) return;
    const ring = wrap.firstChild;
    ring.className = `story-ring ${storyKindFor(list)}`;
    wrap.classList.add('has-story');
    avEl.addEventListener('click', () => {
      if (avEl.dataset.peeked === '1') return; // 꾹 눌러 크게 본 직후의 탭은 무시
      openStoryViewer([{ uid: user.uid, stories: list }], 0);
      setTimeout(async () => { ring.className = `story-ring ${storyKindFor(await loadStoriesOf(user.uid))}`; }, 600);
    });
  }).catch(() => {});
  return wrap;
}

// ---------------------------------------------------------------------
//  DM 보내기 (채팅방 밖에서: 스토리 답장 등)
// ---------------------------------------------------------------------
// 스토리 답장에 넣을 작은 사진 (세로 160px 정도, 아주 작은 용량)
// =====================================================================
//  스토리 보관함 · 하이라이트 (인스타그램처럼)
//  - storyArchive/{나}/items/{id}        : 기한이 지난 내 스토리 (나만)
//  - highlights/{주인}/list/{hid}          : 하이라이트 (이름·표지·개수)
//  - highlights/{주인}/list/{hid}/items/…  : 하이라이트에 담긴 스토리 (사진은 media/main에 따로)
//  프로필을 볼 수 있는 사람(공개 계정이면 모두, 비공개면 팔로워)이 볼 수 있어요.
// =====================================================================
const HL_MAX_ITEMS = 100;
const hlList = (owner) => collection(db, 'highlights', owner, 'list');
const hlItems = (owner, hid) => collection(db, 'highlights', owner, 'list', hid, 'items');
const storyMeta = (st) => ({
  caption: String(st.caption || '').slice(0, 200),
  capX: typeof st.capX === 'number' ? st.capX : 0.5, capY: typeof st.capY === 'number' ? st.capY : 0.5,
  w: Number(st.w) || 0, h: Number(st.h) || 0,
  ...(cleanMusic(st.music) && st.mpos ? { music: cleanMusic(st.music), mpos: st.mpos } : {}), // 보관함·하이라이트에서도 음악이 남게
});
async function archiveStory(st) {
  const m = await getDoc(doc(db, 'stories', st.id, 'media', 'main'));
  if (!m.exists()) return; // 사진이 없으면 보관할 것도 없음
  const image = m.data().image;
  let thumb = '';
  try { thumb = await storyThumb(image); } catch { /* 표지 없이 */ }
  const ref = doc(db, 'storyArchive', me.uid, 'items', st.id);
  const b = writeBatch(db);
  b.set(ref, { ...storyMeta(st), at: st.createdAt || new Date(), thumb });
  b.set(doc(ref, 'media', 'main'), { image });
  await b.commit();
}
// 하이라이트에 넣을 수 있는 내 스토리: 지금 올라가 있는 것 + 보관함 (최신 순)
async function loadMyStoryPool() {
  const live = await Promise.all(myStories.map(async (st) => {
    const getImage = () => getDoc(doc(db, 'stories', st.id, 'media', 'main')).then((d) => (d.exists() ? d.data().image : null));
    let thumb = '';
    try { thumb = await storyThumb(await getImage()); } catch { /* 무시 */ }
    return { key: `s_${st.id}`, live: true, meta: storyMeta(st), at: st.createdAt, thumb, getImage };
  }));
  let arch = [];
  try {
    const snap = await getDocs(query(collection(db, 'storyArchive', me.uid, 'items'), orderBy('at', 'desc'), limit(150)));
    arch = snap.docs.map((d) => {
      const x = d.data();
      return { key: `a_${d.id}`, live: false, meta: storyMeta(x), at: x.at, thumb: x.thumb || '',
        getImage: () => getDoc(doc(db, 'storyArchive', me.uid, 'items', d.id, 'media', 'main')).then((m) => (m.exists() ? m.data().image : null)) };
    });
  } catch (e) { console.error('보관함', e); }
  return [...live.reverse(), ...arch];
}
async function addToHighlight(hid, picks, current = 0, cover = '') {
  const room = Math.max(0, HL_MAX_ITEMS - current);
  const list = picks.slice(0, room);
  let added = 0;
  for (const p of list) {
    const image = await p.getImage();
    if (!image) continue;
    const ref = doc(hlItems(me.uid, hid));
    const b = writeBatch(db);
    b.set(ref, { ...p.meta, at: p.at || new Date(), addedAt: serverTimestamp() });
    b.set(doc(ref, 'media', 'main'), { image });
    await b.commit();
    added++;
  }
  const upd = { count: current + added, updatedAt: serverTimestamp() };
  if (!cover && list[0]?.thumb) upd.cover = list[0].thumb;
  await updateDoc(doc(hlList(me.uid), hid), upd);
  if (picks.length > list.length) toast(tt("하이라이트에는 {0}개까지 넣을 수 있어요", HL_MAX_ITEMS));
  return added;
}
async function createHighlight(title, picks) {
  const ref = doc(hlList(me.uid));
  await setDoc(ref, { title: title.slice(0, 20), cover: picks[0]?.thumb || '', count: 0, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
  await addToHighlight(ref.id, picks, 0, picks[0]?.thumb || '');
  return ref.id;
}
async function deleteHighlight(hid) {
  const items = await getDocs(hlItems(me.uid, hid));
  for (const d of items.docs) {
    const b = writeBatch(db);
    b.delete(doc(d.ref, 'media', 'main'));
    b.delete(d.ref);
    await b.commit();
  }
  await deleteDoc(doc(hlList(me.uid), hid));
}
async function removeFromHighlight(hid, iid, left) {
  // left: 빼고 난 뒤 남는 개수 (보는 화면이 이미 알고 있음)
  const b = writeBatch(db);
  const ref = doc(hlItems(me.uid, hid), iid);
  b.delete(doc(ref, 'media', 'main'));
  b.delete(ref);
  await b.commit();
  if (left <= 0) { await deleteDoc(doc(hlList(me.uid), hid)); return 0; }
  await updateDoc(doc(hlList(me.uid), hid), { count: left, updatedAt: serverTimestamp() });
  return left;
}
async function openHighlight(owner, hl) {
  try {
    const snap = await getDocs(query(hlItems(owner, hl.id), orderBy('at', 'asc')));
    const stories = snap.docs.map((d) => ({ id: d.id, ...d.data(), createdAt: d.data().at, hl: { owner, hid: hl.id } }));
    if (!stories.length) { toast(t("비어 있는 하이라이트예요")); return; }
    openStoryViewer([{ uid: owner, stories }], 0, { hl: { owner, hid: hl.id, title: hl.title } });
  } catch (e) { console.error(e); toast(t("하이라이트를 불러오지 못했어요")); }
}

// 스토리 고르기 창 (새 하이라이트 만들기 / 기존 하이라이트에 더하기)
async function openStoryPicker({ title, confirmLabel, askName = false, onDone }) {
  const grid = h('div', { class: 'hlp-grid' }, h('div', { class: 'spinner', style: 'margin:30px auto;grid-column:1/-1' }));
  const nameIn = askName ? h('input', { class: 'field hlp-name', placeholder: t("하이라이트 이름"), maxlength: '20' }) : null;
  const okBtn = h('button', { class: 'btn primary hlp-ok', disabled: true }, confirmLabel);
  const chosen = [];
  const back = h('div', { class: 'sheet-back', onclick: (e) => { if (e.target === back) back.remove(); } },
    h('div', { class: 'sheet hl-picker' },
      h('div', { class: 'sheet-title' }, title),
      nameIn, h('div', { class: 'hlp-sub' }, t("넣을 스토리를 골라 주세요 (지난 스토리는 보관함에서 불러와요)")),
      grid, h('div', { class: 'hlp-foot' }, okBtn)));
  document.body.append(back);
  const refresh = () => {
    okBtn.disabled = !chosen.length || (askName && !nameIn.value.trim());
    okBtn.textContent = chosen.length ? `${confirmLabel} (${chosen.length})` : confirmLabel;
    grid.querySelectorAll('.hlp-cell').forEach((c) => {
      const i = chosen.findIndex((p) => p.key === c.dataset.key);
      c.classList.toggle('on', i >= 0);
      c.querySelector('.hlp-num').textContent = i >= 0 ? String(i + 1) : '';
    });
  };
  nameIn?.addEventListener('input', refresh);
  const pool = await loadMyStoryPool();
  if (!back.isConnected) return;
  if (!pool.length) {
    grid.replaceChildren(h('div', { class: 'empty', style: 'grid-column:1/-1' }, t("아직 올린 스토리가 없어요. 스토리를 올리면 24시간이 지난 뒤에도 여기에 남아요.")));
    return;
  }
  grid.replaceChildren(...pool.map((p) => {
    const d = p.at ? new Date(ms(p.at)) : null;
    const cell = h('button', { class: 'hlp-cell', 'data-key': p.key, onclick: () => {
      const i = chosen.findIndex((x) => x.key === p.key);
      if (i >= 0) chosen.splice(i, 1); else chosen.push(p);
      refresh();
    } },
      p.thumb ? h('img', { src: p.thumb, alt: '' }) : h('div', { class: 'hlp-noimg' }),
      d ? h('div', { class: 'hlp-date' }, h('b', {}, String(d.getDate())), tt("{0}월", d.getMonth() + 1)) : null,
      p.live ? h('div', { class: 'hlp-live' }, t("지금")) : null,
      h('div', { class: 'hlp-num' }));
    return cell;
  }));
  okBtn.addEventListener('click', async () => {
    okBtn.disabled = true; okBtn.textContent = t("저장하는 중...");
    try { await onDone(chosen.slice(), nameIn ? nameIn.value.trim() : ''); back.remove(); }
    catch (e) { console.error(e); toast(authErrorText(e)); refresh(); }
  });
  refresh();
}
function openNewHighlight(after) {
  openStoryPicker({ title: t("새 하이라이트"), confirmLabel: t("만들기"), askName: true,
    onDone: async (picks, name) => { await createHighlight(name, picks); toast(t("하이라이트를 만들었어요")); after?.(); } });
}
// 하이라이트를 고르거나 새로 만들어 넣기 (스토리 보는 화면의 '하이라이트' 버튼)
async function openAddToHighlightSheet(picks, onClose) {
  const list = h('div', { class: 'sheet-list' }, h('div', { class: 'spinner', style: 'margin:20px auto' }));
  const close = () => { back.remove(); onClose?.(); };
  const back = h('div', { class: 'sheet-back fixed over-viewer', onclick: (e) => { if (e.target === back) close(); } },
    h('div', { class: 'sheet' }, h('div', { class: 'sheet-title' }, t("하이라이트에 추가")), list));
  document.body.append(back);
  const snap = await getDocs(query(hlList(me.uid), orderBy('updatedAt', 'desc'))).catch(() => null);
  const hls = snap ? snap.docs.map((d) => ({ id: d.id, ...d.data() })) : [];
  list.replaceChildren(
    h('button', { class: 'row', onclick: async () => {
      const name = (prompt(t("새 하이라이트 이름"), t("하이라이트")) || '').trim();
      if (!name) return;
      try { await createHighlight(name, picks); toast(tt("'{0}'에 추가했어요", name)); close(); } catch (e) { toast(authErrorText(e)); }
    } }, h('div', { class: 'hl-new-ic' }, '+'), h('div', { class: 'main' }, h('div', { class: 'l1' }, t("새 하이라이트")))),
    ...hls.map((hl) => h('button', { class: 'row', onclick: async () => {
      try { await addToHighlight(hl.id, picks, hl.count || 0, hl.cover || ''); toast(tt("'{0}'에 추가했어요", hl.title)); close(); } catch (e) { toast(authErrorText(e)); }
    } }, hl.cover ? h('img', { class: 'hl-mini', src: hl.cover, alt: '' }) : h('div', { class: 'hl-mini' }),
      h('div', { class: 'main' }, h('div', { class: 'l1' }, hl.title), h('div', { class: 'l2' }, tt("{0}개", hl.count || 0))))));
}
// 프로필 아래 하이라이트 줄
function highlightsRow(uid, isMe) {
  const row = h('div', { class: 'hl-row' });
  const load = async () => {
    let hls = [];
    try {
      const snap = await getDocs(query(hlList(uid), orderBy('createdAt', 'desc')));
      hls = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    } catch (e) { console.error('하이라이트', e); }
    const items = hls.map((hl) => {
      const el = h('button', { class: 'hl-item', onclick: () => openHighlight(uid, hl) },
        h('div', { class: 'hl-ring' }, hl.cover ? h('img', { src: hl.cover, alt: '' }) : h('div', { class: 'hl-blank' })),
        h('div', { class: 'hl-title' }, hl.title));
      if (isMe) {
        let t = null, fired = false;
        el.addEventListener('pointerdown', () => { fired = false; t = setTimeout(() => { fired = true; t = null; if (navigator.vibrate) navigator.vibrate(10); openHighlightMenu(hl, load); }, 450); });
        ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => el.addEventListener(ev, () => { clearTimeout(t); t = null; }));
        el.addEventListener('click', (e) => { if (fired) { e.preventDefault(); e.stopImmediatePropagation(); fired = false; } }, true);
      }
      return el;
    });
    if (isMe) items.push(h('button', { class: 'hl-item', onclick: () => openNewHighlight(load) },
      h('div', { class: 'hl-ring hl-add' }, '+'), h('div', { class: 'hl-title' }, t("새로 만들기"))));
    row.replaceChildren(...items);
    row.style.display = items.length ? '' : 'none';
  };
  row.style.display = 'none';
  load();
  return row;
}
function openHighlightMenu(hl, reload) {
  const close = () => back.remove();
  const item = (label, fn, danger) => h('button', { class: 'sheet-item' + (danger ? ' danger' : ''), onclick: async () => { close(); try { await fn(); } catch (e) { toast(authErrorText(e)); } } }, h('span', {}, label));
  const back = h('div', { class: 'sheet-back', onclick: (e) => { if (e.target === back) close(); } },
    h('div', { class: 'sheet' }, h('div', { class: 'sheet-title' }, hl.title),
      h('div', { class: 'sheet-items' },
        item(t("스토리 더 넣기"), () => openStoryPicker({ title: tt("'{0}'에 더 넣기", hl.title), confirmLabel: t("추가"),
          onDone: async (picks) => { await addToHighlight(hl.id, picks, hl.count || 0, hl.cover || ''); toast(t("추가했어요")); reload(); } })),
        item(t("커버 수정"), () => openHighlightCoverPicker(hl, reload)),
        item(t("이름 바꾸기"), async () => {
          const name = (prompt(t("하이라이트 이름"), hl.title) || '').trim();
          if (!name || name === hl.title) return;
          await updateDoc(doc(hlList(me.uid), hl.id), { title: name.slice(0, 20), updatedAt: serverTimestamp() }); reload();
        }),
        item(t("하이라이트 삭제"), async () => {
          if (!confirm(tt("'{0}' 하이라이트를 삭제할까요?\n보관함의 스토리는 그대로 남아요.", hl.title))) return;
          await deleteHighlight(hl.id); toast(t("삭제했어요")); reload();
        }, true)),
      h('button', { class: 'btn block', style: 'margin:6px 16px 0;width:auto', onclick: close }, t("취소"))));
  document.body.append(back);
}

// 하이라이트 커버 고르기: 하이라이트 속 스토리 또는 사진첩 → 동그라미 편집기
async function openHighlightCoverPicker(hl, reload) {
  const grid = h('div', { class: 'hlc-grid' });
  const close = () => back.remove();
  const back = h('div', { class: 'sheet-back fixed over-viewer', onclick: (e) => { if (e.target === back) close(); } },
    h('div', { class: 'sheet hlc-sheet' }, h('div', { class: 'sheet-title' }, t("커버 수정")),
      h('div', { class: 'hlc-now' }, hl.cover ? h('img', { src: hl.cover, alt: '' }) : h('div', { class: 'hl-blank' }), h('div', { class: 'hlc-cap' }, t("지금 커버"))),
      h('div', { class: 'hlc-label' }, t("커버로 쓸 사진을 골라요")), grid));
  document.body.append(back);
  const apply = async (src) => {
    const out = await openCircleCropper({ src, title: t("커버 수정"), frame: 'hl', size: 220, maxChars: 28000 });
    if (!out) return;
    try {
      await updateDoc(doc(hlList(me.uid), hl.id), { cover: out, updatedAt: serverTimestamp() });
      hl.cover = out;
      toast(t("커버를 바꿨어요")); close(); reload?.();
    } catch (e) { toast(authErrorText(e)); }
  };
  grid.append(h('button', { class: 'hlc-tile hlc-gallery', type: 'button', onclick: async () => {
    const f = await pickImage(); if (!f) return;
    const url = URL.createObjectURL(f);
    try { await apply(url); } finally { URL.revokeObjectURL(url); }
  } }, h('span', { class: 'hlc-gic', html: ICON.photo || '' }), h('span', {}, t("사진첩"))));
  try {
    const itemsCol = collection(doc(hlList(me.uid), hl.id), 'items');
    const snap = await getDocs(query(itemsCol, orderBy('addedAt', 'desc'), limit(40)));
    snap.docs.forEach((d) => {
      const im = h('img', { alt: '', loading: 'lazy' });
      const tile = h('button', { class: 'hlc-tile', type: 'button', disabled: true }, im);
      let src = null;
      getDoc(doc(itemsCol, d.id, 'media', 'main')).then((m) => { src = m.exists() ? m.data().image : null; if (src) { im.src = src; tile.disabled = false; } }).catch(() => {});
      tile.addEventListener('click', () => { if (src) apply(src); });
      grid.append(tile);
    });
  } catch (e) { console.error('하이라이트 사진', e); }
}

async function storyThumb(url) {
  if (!url) return '';
  const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
  const H = 200, W = Math.round(H * img.naturalWidth / img.naturalHeight);
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  cv.getContext('2d').drawImage(img, 0, 0, W, H);
  for (const q of [0.7, 0.55, 0.4]) { const u = cv.toDataURL('image/jpeg', q); if (u.length <= 24000) return u; }
  return '';
}

async function sendDirectMessage(otherUid, text, extra = {}) {
  const cid = dmId(me.uid, otherUid);
  const convRef = doc(db, 'conversations', cid);
  const snap = await getDoc(convRef);
  const now = serverTimestamp();
  const lastMessage = { text: text.slice(0, 200), image: false, senderId: me.uid, at: now, system: false };
  if (extra.story) lastMessage.story = true;
  const b = writeBatch(db);
  if (!snap.exists()) {
    const req = await needsRequest(otherUid);
    b.set(convRef, {
      members: [me.uid, otherUid].sort(), isGroup: false, name: '', createdBy: me.uid,
      requestFor: req ? [otherUid] : [], createdAt: now, updatedAt: now,
      lastRead: { [me.uid]: now }, lastMessage,
    });
  } else {
    const upd = { updatedAt: now, lastMessage, [`lastRead.${me.uid}`]: now };
    if ((snap.data().requestFor || []).includes(me.uid)) upd.requestFor = arrayRemove(me.uid);
    b.update(convRef, upd);
  }
  b.set(doc(collection(convRef, 'messages')), { senderId: me.uid, text: text.slice(0, MAX_TEXT), createdAt: now, ...(extra.story ? { story: extra.story } : {}) });
  await b.commit();
  notifyServer({ type: 'message', convId: cid });
}

// ---------------------------------------------------------------------
//  스토리 숨기기: 내 스토리·하이라이트를 못 보게 할 사람 (storyHide/{나}, 나만 볼 수 있음)
//  - 공개 계정인데 숨긴 사람이 있으면 public 대신 open으로 올려요: 숨긴 사람만 빼고 누구나 볼 수 있어요.
//    보는 사람은 storyOpen/{주인}에서 스토리 번호를 받아 하나씩 열고, 그때마다 보안 규칙이 숨긴 사람인지 확인해요.
// ---------------------------------------------------------------------
let storyHideCache = null; // { uid, set }
async function loadStoryHide(fresh = false) {
  if (!fresh && storyHideCache?.uid === me.uid) return storyHideCache.set;
  const uid = me.uid;
  const d = await getDoc(doc(db, 'storyHide', uid));
  storyHideCache = { uid, set: new Set(d.exists() ? (d.data().uids || []) : []) };
  return storyHideCache.set;
}
async function setStoryHide(next) {
  const uids = [...next].slice(0, 500), added = new Set(uids);
  await setDoc(doc(db, 'storyHide', me.uid), { uids });
  storyHideCache = { uid: me.uid, set: added };
  if (!uids.length) return;
  // 이미 올려 둔 스토리에서도 바로 빼요 (전체 공개였으면 숨긴 사람만 빼고 계속 모두에게)
  const todo = myStories.filter((st) => st.public || (st.audience || []).some((u) => added.has(u)));
  const opened = todo.filter((st) => st.public).map((st) => st.id);
  await Promise.all(todo.map((st) => updateDoc(doc(db, 'stories', st.id), { public: false, audience: (st.audience || []).filter((u) => !added.has(u)), ...(st.public ? { open: true } : {}) })));
  if (opened.length) await syncStoryOpen(opened);
}
// 숨긴 사람만 빼고 모두에게 보여 줄 스토리 번호 목록 (숨긴 사람은 이 목록도 못 읽어요)
async function syncStoryOpen(add = [], drop = []) {
  const ids = [...new Set([...myStories.filter((st) => st.open && storyAlive(st)).map((st) => st.id), ...add])].filter((id) => !drop.includes(id)).slice(-100);
  await setDoc(doc(db, 'storyOpen', me.uid), { ids });
}
// 스토리를 올릴 때: 볼 수 있는 사람과 공개 여부
async function storyAudience(closeFriends) {
  const followerUids = followers.map((f) => f.follower);
  const hide = await loadStoryHide(true);
  let audience = followerUids;
  if (closeFriends) {
    const cf = await getDoc(doc(db, 'closeFriends', me.uid));
    const list = cf.exists() ? (cf.data().uids || []) : [];
    audience = list.filter((u) => followerUids.includes(u));
    if (!audience.length) throw new Error(t("친한 친구 목록이 비어 있어요. 먼저 친한 친구를 골라 주세요."));
  }
  const all = !me.isPrivate && !closeFriends;
  return { audience: audience.filter((u) => !hide.has(u)).slice(0, 1000), flags: { public: all && !hide.size, ...(all && hide.size ? { open: true } : {}) } };
}
function viewStoryHide() {
  setTabs(null);
  const list = h('div', { class: 'scroll' }, h('div', { class: 'spinner', style: 'margin:40px auto' }));
  const search = h('input', { class: 'field', type: 'search', placeholder: t("검색"), autocapitalize: 'none' });
  const note = h('div', { class: 'hint sh-note' });
  mount(h('div', { class: 'screen' }, header({ back: true, title: t("스토리 숨기기") }), h('div', { style: 'padding:8px 16px' }, clearable(search)), note, list));
  let selected = new Set(), users = [], found = [], seq = 0, saving = Promise.resolve(), timer = 0;
  const toggle = (u) => {
    const on = selected.has(u.uid);
    if (on) selected.delete(u.uid); else { if (selected.size >= 500) return; selected.add(u.uid); if (!users.some((x) => x.uid === u.uid)) users.push(u); }
    haptic(); render();
    const want = new Set(selected);
    saving = saving.then(() => setStoryHide(want)).catch((e) => {
      console.error('스토리 숨기기', e); toast(t("저장하지 못했어요. 잠시 후 다시 시도해 주세요."));
      return loadStoryHide(true).then((s2) => { selected = new Set(s2); render(); }).catch(() => {});
    });
  };
  function render() {
    const q2 = search.value.trim().toLowerCase().replace(/^@/, '');
    const hit = users.filter((u) => !q2 || u.username.includes(q2) || (u.displayName || '').toLowerCase().includes(q2));
    const shown = q2 ? [...hit, ...found.filter((u) => u.uid !== me.uid && !hit.some((x) => x.uid === u.uid))] : hit;
    shown.sort((a, b) => (selected.has(b.uid) - selected.has(a.uid)) || a.username.localeCompare(b.username));
    note.replaceChildren(h('b', {}, selected.size ? tt("{0}명에게 숨기는 중", selected.size) : t("숨긴 사람이 없어요")),
      h('div', {}, t("고른 사람은 내 스토리와 하이라이트를 볼 수 없어요. 숨긴 사실은 상대에게 알리지 않아요.")),
      !me.isPrivate && selected.size ? h('div', { class: 'sh-warn' }, t("공개 계정이라 숨긴 사람만 빼고 누구나 볼 수 있어요.")) : '');
    list.replaceChildren();
    if (!shown.length) { list.append(h('div', { class: 'empty' }, q2 ? t("검색 결과가 없어요.") : t("아이디나 이름으로 찾아서 숨길 수 있어요."))); return; }
    shown.forEach((u) => {
      const on = selected.has(u.uid);
      list.append(h('button', { class: 'row', 'aria-pressed': String(on), 'data-uid': u.uid, onclick: () => toggle(u) },
        avatar(u, 44), h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || '')), h('div', { class: 'check' + (on ? ' on' : '') })));
    });
  }
  search.addEventListener('input', () => {
    render(); clearTimeout(timer); const my = ++seq, q3 = search.value.trim();
    if (!q3) { found = []; return; }
    timer = setTimeout(async () => { try { const f = await searchUsers(q3); if (my === seq) { found = f; render(); } } catch { /* 무시 */ } }, 250);
  });
  (async () => {
    selected = new Set(await loadStoryHide(true));
    users = (await getUsers([...new Set([...followers.map((f) => f.follower), ...selected])])).filter((u) => !u.missing && u.uid !== me.uid);
    render();
  })().catch((e) => { console.error(e); list.replaceChildren(h('div', { class: 'empty' }, t("불러오지 못했어요."))); });
}

// ---------------------------------------------------------------------
//  친한 친구 목록 편집
// ---------------------------------------------------------------------
function viewCloseFriends() {
  setTabs(null);
  const list = h('div', { class: 'scroll' }, h('div', { class: 'spinner', style: 'margin:40px auto' }));
  const search = h('input', { class: 'field', type: 'search', placeholder: t("검색"), autocapitalize: 'none' });
  const countEl = h('div', { class: 'hint', style: 'padding:0 16px 8px' });
  mount(h('div', { class: 'screen' },
    header({ back: true, title: t("친한 친구") }),
    h('div', { style: 'padding:8px 16px' }, clearable(search)),
    countEl,
    list));
  let selected = new Set();
  let users = [];
  let saving = Promise.resolve();

  const save = () => {
    saving = saving.then(() => setDoc(doc(db, 'closeFriends', me.uid), { uids: [...selected] }).then(() => { liveCfs = { uid: me.uid, set: new Set(selected) }; if (live?.on && live.scope === 'cf') liveBeat(); }))
      .catch((e) => toast(authErrorText(e)));
  };
  function render() {
    const q2 = search.value.trim().toLowerCase();
    const shown = users.filter((u) => !q2 || u.username.includes(q2) || (u.displayName || '').toLowerCase().includes(q2));
    shown.sort((a, b) => (selected.has(b.uid) - selected.has(a.uid)) || a.username.localeCompare(b.username));
    countEl.textContent = tt("친한 친구 {0}명 · 친한 친구 스토리는 이 사람들만 볼 수 있어요. 목록은 나만 볼 수 있어요.", selected.size);
    list.replaceChildren();
    if (!users.length) { list.append(h('div', { class: 'empty' }, t("아직 팔로워가 없어요. 친한 친구는 내 팔로워 중에서 고를 수 있어요."))); return; }
    shown.forEach((u) => {
      const on = selected.has(u.uid);
      list.append(h('button', { class: 'row', onclick: () => { on ? selected.delete(u.uid) : selected.add(u.uid); save(); render(); } },
        avatar(u, 44), h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || '')),
        h('div', { class: 'check cf' + (on ? ' on' : '') })));
    });
  }
  search.addEventListener('input', render);
  (async () => {
    const cf = await getDoc(doc(db, 'closeFriends', me.uid)).catch(() => null);
    selected = new Set(cf && cf.exists() ? (cf.data().uids || []) : []);
    users = await getUsers(followers.map((f) => f.follower));
    users = users.filter((u) => !u.missing);
    render();
  })().catch((e) => { console.error(e); list.replaceChildren(h('div', { class: 'empty' }, t("불러오지 못했어요."))); });
}


// =====================================================================
//  ⑭ 이메일 인증
// =====================================================================
function renderVerifyGate(user) {
  hideLaunch();
  const app = document.getElementById('app');
  const pendingKey = `pendingEmail_${user.uid}`;
  const eIn = h('input', { class: 'field', type: 'email', placeholder: t("이메일"), value: lsGet(pendingKey) || '', autocapitalize: 'none', maxlength: '100' });
  const pwIn = h('input', { class: 'field', type: 'password', placeholder: t("비밀번호"), style: 'display:none', autocomplete: 'current-password' });
  const err = h('div', { class: 'error' });
  const info = h('div', { class: 'verify-info' });
  const sendBtn = h('button', { class: 'btn primary block' }, t("인증 메일 보내기"));
  const doneBtn = h('button', { class: 'btn primary block', style: 'display:none' }, t("인증 완료했어요"));
  const resendBtn = h('button', { class: 'btn block', style: 'display:none' }, t("메일 다시 보내기"));
  const changeBtn = h('button', { class: 'forgot-link', style: 'display:none' }, t("다른 이메일로 바꾸기"));
  let sentTo = '', wait = null;
  const sentKey = `mailSent_${user.uid}`; // 실제로 보낸 주소 (보내기에 실패했는데 '보냈어요'라고 하지 않게)
  // 너무 자주 누르면 막히니 30초 기다리기
  function cool() {
    clearInterval(wait); let n = 30; const paint = () => { resendBtn.disabled = n > 0; resendBtn.textContent = n > 0 ? tt("다시 보내기 ({0}초)", n) : t("메일 다시 보내기"); };
    paint(); wait = setInterval(() => { n--; paint(); if (n <= 0 || !resendBtn.isConnected) clearInterval(wait); }, 1000);
  }

  function showSent(email) {
    sentTo = email;
    const boxUrl = MAIL_BOX.find(([re]) => re.test(email))?.[1];
    info.replaceChildren(
      h('div', { class: 'verify-icon' }, '✉️'),
      h('div', { style: 'font-weight:700;font-size:16px;margin-bottom:6px' }, t("메일함을 확인해 주세요")),
      h('div', {}, h('b', {}, email), t("으로 인증 메일을 보냈어요.")),
      h('div', { style: 'margin-top:4px' }, t("메일 속 링크를 누른 뒤, 이 화면으로 돌아와 아래 버튼을 눌러 주세요.")),
      h('div', { class: 'verify-tip' }, h('b', {}, t("메일이 안 보이나요?")),
        h('span', {}, t("스팸함을 먼저 확인해 주세요. 이 주소에서 보내요:")), h('code', {}, MAIL_FROM),
        h('span', {}, t("여러 번 보냈다면 가장 최근 메일의 링크를 눌러 주세요."))),
      ...(boxUrl ? [h('a', { class: 'btn sm', href: boxUrl, target: '_blank', rel: 'noopener', style: 'margin-top:10px;display:inline-flex' }, t("메일함 열기"))] : []),
      h('div', { style: 'margin-top:4px;font-size:12px' }, t("몇 분이 지나도 안 오면, 이미 다른 계정에서 쓰는 이메일일 수 있어요. 다른 이메일로 바꿔 보세요.")));
    eIn.style.display = 'none'; pwIn.style.display = 'none'; sendBtn.style.display = 'none';
    doneBtn.style.display = ''; resendBtn.style.display = ''; changeBtn.style.display = '';
  }
  function showForm() {
    info.replaceChildren(
      h('div', { class: 'verify-icon' }, '🔐'),
      h('div', { style: 'font-weight:700;font-size:16px;margin-bottom:6px' }, t("이메일 인증이 필요해요")),
      h('div', {}, t("인증한 이메일로 비밀번호를 찾을 수 있어요. 이메일은 다른 사람에게 보이지 않아요.")));
    eIn.style.display = ''; sendBtn.style.display = '';
    doneBtn.style.display = 'none'; resendBtn.style.display = 'none'; changeBtn.style.display = 'none';
  }

  async function send(email) {
    err.textContent = '';
    if (!EMAIL_RE.test(email)) { err.textContent = t("이메일 주소를 정확히 입력해 주세요."); return; }
    const typo = mailTypo(email); if (typo) { err.textContent = typo; showForm(); return; }
    sendBtn.disabled = true; resendBtn.disabled = true; let ok = false;
    try {
      // Firebase는 이미 쓰는 이메일이면 오류 없이 메일을 안 보내서, 미리 확인해요
      const owner = await emailOwner(email);
      if (owner && owner !== user.uid) {
        err.replaceChildren(h('div', {},
          t("이미 다른 계정에서 인증한 이메일이에요. 이메일 하나에는 계정 하나만 인증할 수 있어요."),
          /@gmail\.com$/i.test(email)
            ? h('div', { style: 'margin-top:6px;color:var(--fg2)' }, tt("지메일이라면 {0} 처럼 +를 붙인 주소를 쓰면, 같은 메일함으로 인증 메일을 받을 수 있어요.", email.replace('@', '+2@')))
            : null));
        showForm();
        return;
      }
      if (pwIn.style.display !== 'none') {
        await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, pwIn.value));
      }
      try {
        await verifyBeforeUpdateEmail(user, email, { url: appUrl() });
      } catch (e4) {
        // 앱 주소가 Firebase '승인된 도메인'에 없으면 돌아가기 링크 없이 다시 보냄
        if (String(e4?.code || '').includes('continue-uri')) await verifyBeforeUpdateEmail(user, email);
        else throw e4;
      }
      lsSet(pendingKey, email); lsSet(sentKey, email); ok = true;
      showSent(email);
      toast(t("인증 메일을 보냈어요"));
    } catch (e) {
      console.error(e);
      const c = String(e?.code || '');
      if (c.includes('requires-recent-login')) {
        pwIn.style.display = ''; eIn.style.display = ''; sendBtn.style.display = '';
        doneBtn.style.display = 'none'; resendBtn.style.display = 'none';
        err.textContent = t("보안을 위해 비밀번호를 한 번 더 입력하고 다시 눌러 주세요.");
        pwIn.focus();
      } else if (c.includes('email-already-in-use')) {
        err.textContent = t("이미 다른 계정에서 인증한 이메일이에요. 다른 이메일을 써 주세요.");
        showForm();
      } else if (c.includes('invalid-credential') || c.includes('wrong-password')) {
        err.textContent = t("비밀번호가 틀렸어요.");
      } else {
        err.textContent = authErrorText(e);
      }
    } finally { sendBtn.disabled = false; if (ok) cool(); else resendBtn.disabled = false; }
  }

  async function check(silent = false) {
    try {
      await user.reload();
    } catch (e) {
      // 이메일이 바뀌면 보안상 다시 로그인해야 해요
      if (String(e?.code || '').match(/user-token-expired|user-not-found|invalid-user-token|requires-recent-login/)) {
        await signOut(auth).catch(() => {});
        renderAuth('login', { email: sentTo || lsGet(pendingKey) || '', notice: t("이메일 인증이 완료됐어요! 이제 이메일과 비밀번호로 로그인해 주세요.") });
        return;
      }
      if (!silent) err.textContent = authErrorText(e);
      return;
    }
    const cur = auth.currentUser;
    if (cur && cur.emailVerified && !String(cur.email || '').endsWith('@' + ID_DOMAIN)) {
      await cur.getIdToken(true).catch(() => {});
      lsDel(pendingKey); lsDel(sentKey);
      toast(t("이메일 인증이 완료됐어요"));
      startApp(cur);
    } else if (!silent) {
      err.textContent = t("아직 인증되지 않았어요. 메일 속 링크를 눌렀는지 확인해 주세요.");
    }
  }

  sendBtn.addEventListener('click', () => send(eIn.value.trim().toLowerCase()));
  resendBtn.addEventListener('click', () => send(sentTo));
  doneBtn.addEventListener('click', () => check(false));
  changeBtn.addEventListener('click', () => { showForm(); eIn.value = ''; eIn.focus(); });
  // 메일 앱에서 돌아오면 자동으로 확인
  const onVis = () => { if (!document.hidden && sentTo && document.body.contains(doneBtn)) check(true); };
  document.addEventListener('visibilitychange', onVis);

  const others = loadAccounts().filter((a) => a.app !== ACTIVE_APP);
  app.replaceChildren(h('div', { class: 'auth' },
    appLogo(),
    info, eIn, pwIn, sendBtn, doneBtn, resendBtn, err, changeBtn,
    h('div', { class: 'switch' },
      h('button', { type: 'button', onclick: () => logoutCurrent() }, t("로그아웃")),
      others.length ? ' · ' : null,
      others.length ? h('button', { type: 'button', onclick: () => switchAccount(others[0].app) }, tt("{0} 계정으로 전환", others[0].username)) : null),
  ));

  showForm();
  if (lsGet(`autoSendVerify_${user.uid}`) === '1' && lsGet(pendingKey)) {
    lsDel(`autoSendVerify_${user.uid}`);
    send(lsGet(pendingKey));
  } else if (lsGet(sentKey) && lsGet(sentKey) === lsGet(pendingKey)) {
    showSent(lsGet(sentKey));
  }
}

// 인증을 마친 계정은 아이디 문서에서 로그인용 이메일을 지워요 (이메일로 로그인)
async function cleanupUsernameEmail(user) {
  try {
    const ref = doc(db, 'usernames', me.username);
    const s2 = await getDoc(ref);
    if (s2.exists() && s2.data().uid === user.uid && s2.data().email) await setDoc(ref, { uid: user.uid });
  } catch (e) { console.warn(e); }
}

// =====================================================================
//  ⑮ 계정 전환 (인스타그램 방식: 기기에 한 번 추가하면 탭으로 전환)
// =====================================================================
function loadAccounts() {
  try { return JSON.parse(lsGet(ACCOUNTS_KEY) || '[]'); } catch { return []; }
}
function saveAccount(acc) {
  const list = loadAccounts().filter((a) => a.app !== acc.app);
  const i = loadAccounts().findIndex((a) => a.app === acc.app);
  if (i >= 0) list.splice(i, 0, acc); else list.push(acc);
  lsSet(ACCOUNTS_KEY, JSON.stringify(list.slice(0, 5)));
}
function removeAccount(app) {
  lsSet(ACCOUNTS_KEY, JSON.stringify(loadAccounts().filter((a) => a.app !== app)));
}
const FOCUS_SWITCH_MSG = () => tt("집중모드일 때는 계정을 전환할 수 없어요! (남은 시간 {0})", fmtLeft(focusLeft()));
// 다른 기기에서 집중모드를 켰을 수도 있으니, 전환 직전에 서버에서 한 번 더 확인 (최대 1.5초)
async function refreshMyFocus() {
  try {
    const s2 = await Promise.race([getDoc(doc(db, 'users', me.uid)), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 1500))]);
    if (s2.exists()) me.focusUntil = s2.data().focusUntil || null;
  } catch { /* 확인 못 하면 지금 아는 값으로 */ }
}
async function switchAccount(app, { force = false } = {}) {
  // 집중모드 중에는 다른 계정으로 빠져나갈 수 없어요 (로그아웃·탈퇴 뒤 남은 계정으로 넘어가는 건 예외)
  if (!force) {
    if (inFocus()) { toast(FOCUS_SWITCH_MSG()); return; }
    await refreshMyFocus();
    if (inFocus()) { toast(FOCUS_SWITCH_MSG()); return; }
  }
  lsSet(ACTIVE_KEY, app);
  history.replaceState(null, '', HOME);
  location.reload();
}
function addAccount() {
  if (inFocus()) { toast(tt("집중모드일 때는 계정을 추가할 수 없어요! (남은 시간 {0})", fmtLeft(focusLeft()))); return; }
  if (loadAccounts().length >= 5) { toast(t("계정은 최대 5개까지 추가할 수 있어요")); return; }
  lsSet(PREV_KEY, ACTIVE_APP);
  switchAccount(`acct_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
}
async function logoutCurrent() {
  navStack.length = 0;
  obList().forEach((e) => obDrop(e.id)); await obChain;
  removeAccount(ACTIVE_APP);
  lsDel('geo_last'); // 마지막 위치도 이 폰에서 지우기
  await signOut(auth).catch(() => {});
  const rest = loadAccounts();
  if (rest.length) switchAccount(rest[0].app, { force: true });
  else { history.replaceState(null, '', HOME); renderAuth('login'); }
}

async function openAccountSheet() {
  const accounts = loadAccounts();
  const list = h('div', { class: 'sheet-list' });
  const back = h('div', { class: 'sheet-back fixed', onclick: (e) => { if (e.target === back) back.remove(); } },
    h('div', { class: 'sheet' }, h('div', { class: 'sheet-title' }, t("계정 전환")), list));
  document.body.append(back);
  const users = await Promise.all(accounts.map((a) => getUser(a.uid).catch(() => null)));
  accounts.forEach((a, i) => {
    const u = users[i] && !users[i].missing ? users[i] : { uid: a.uid, username: a.username };
    const current = a.app === ACTIVE_APP;
    list.append(h('button', { class: 'row', onclick: () => { if (!current) switchAccount(a.app); else back.remove(); } },
      avatar(u, 44), h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username || a.username), h('div', { class: 'l2' }, current ? t("지금 사용 중") : '')),
      h('div', { class: 'check' + (current ? ' on' : '') })));
  });
  list.append(h('button', { class: 'row', onclick: () => { back.remove(); addAccount(); } },
    h('div', { class: 'add-acc-icon' }, '+'), h('div', { class: 'main' }, h('div', { class: 'l1' }, t("계정 추가")))));
}


// =====================================================================
//  ⑯ 시작 화면 · 로고 (앱 아이콘과 같은 초록 + 종이비행기)
// =====================================================================
const PLANE_SVG = '<svg class="plane" viewBox="0 0 100 100" aria-hidden="true"><polygon points="79,23 45,56 53,79" fill="#fff" fill-opacity=".78"/><polygon points="45,56 42,70 53,79" fill="#fff" fill-opacity=".55"/><polygon points="79,23 20,47 45,56" fill="#fff"/></svg>';

function appLogo() {
  return h('div', { class: 'logo-wrap' },
    h('div', { class: 'logo-icon', html: PLANE_SVG }));
}


let launchHidden = false;
function hideLaunch() {
  if (launchHidden) return;
  launchHidden = true;
  const el = document.getElementById('launch');
  if (!el) return;
  // 너무 빨리 사라지면 깜빡이는 것처럼 보여서 최소 0.7초는 보여줘요
  const wait = Math.max(0, 700 - performance.now());
  setTimeout(() => {
    el.classList.add('leaving');           // 비행기가 오른쪽 위로 날아가며 사라짐
    document.getElementById('launch-theme')?.remove();
    setTimeout(() => { el.remove(); setTimeout(redrawSharp, 250); }, 650);
  }, wait);
}

// 아이폰: 앱이 열리거나 다시 켜질 때(아이콘에서 커지는 애니메이션 중) 위쪽 바 같은 유리 효과 부분이
// 작게 그려진 채로 남아 흐릿해 보이는 문제가 있어요. DM에 들어갔다 나오면 사라지는 것과 같은 방법으로,
// 애니메이션이 끝난 뒤 지금 화면을 한 번 새로 그려요. (글 쓰는 중이면 화면은 두고 다시 칠하기만)
function redrawSharp() {
  if (!me || document.hidden || !document.getElementById('view')) return;
  const a = document.activeElement;
  const typing = !!a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT');
  const sheetOpen = !!document.querySelector('.sheet-back, .ctx-overlay, .story-viewer, .peek');
  if (typing || sheetOpen || /^#\/c\//.test(location.hash)) {
    // 대화방·입력 중: 화면을 바꾸지 않고 다시 칠하게만 함
    document.documentElement.classList.add('repaint');
    requestAnimationFrame(() => requestAnimationFrame(() => document.documentElement.classList.remove('repaint')));
    return;
  }
  route();
}
document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(redrawSharp, 700); });


// =====================================================================
//  ⑰ 비밀번호 변경 (인증한 이메일로 변경 링크 받기)
// =====================================================================
function maskEmail(email) {
  const [id, domain] = String(email).split('@');
  if (!domain) return email;
  const shown = id.length <= 2 ? id[0] : id.slice(0, 2);
  return `${shown}${'*'.repeat(Math.max(1, Math.min(6, id.length - shown.length)))}@${domain}`;
}

function passwordSettingsRow() {
  const user = auth.currentUser;
  const email = user?.email || '';
  const verified = !!user?.emailVerified && !email.endsWith('@' + ID_DOMAIN);
  const btn = h('button', { class: 'btn sm' }, t("메일 받기"));
  const desc = h('div', { class: 'd' }, verified
    ? tt("{0}으로 비밀번호 변경 링크를 보내요.", maskEmail(email))
    : t("이메일 인증을 마치면 바꿀 수 있어요."));
  if (!verified) btn.style.display = 'none';
  btn.addEventListener('click', async () => {
    if (!confirm(tt("{0}으로 비밀번호 변경 메일을 보낼까요?", maskEmail(email)))) return;
    btn.disabled = true;
    try {
      try { await sendPasswordResetEmail(auth, email, { url: appUrl() }); }
      catch (e4) { if (String(e4?.code || '').includes('continue-uri')) await sendPasswordResetEmail(auth, email); else throw e4; }
      desc.textContent = t("메일을 보냈어요. 메일 속 링크에서 새 비밀번호를 정하면, 이 기기에서도 새 비밀번호로 다시 로그인해야 할 수 있어요.");
      btn.textContent = t("다시 보내기");
      toast(t("비밀번호 변경 메일을 보냈어요"));
    } catch (e) { console.error(e); toast(authErrorText(e)); }
    setTimeout(() => { btn.disabled = false; }, 30_000); // 연달아 누르기 방지
  });
  return h('div', { class: 'toggle-row' }, h('div', {}, h('div', { class: 't' }, t("비밀번호 변경")), desc), btn);
}


// =====================================================================
//  ⑱ 최근 검색 기록 (이 기기·이 계정 기준, 최대 20명)
// =====================================================================
function recentKey() { return `recentSearch_${me?.uid}`; }
function getRecentSearches() {
  try { return JSON.parse(lsGet(recentKey()) || '[]'); } catch { return []; }
}
function addRecentSearch(uid) {
  if (!uid || uid === me?.uid) return;
  const list = getRecentSearches().filter((x) => x !== uid);
  list.unshift(uid);
  lsSet(recentKey(), JSON.stringify(list.slice(0, 20)));
}
function removeRecentSearch(uid) {
  lsSet(recentKey(), JSON.stringify(getRecentSearches().filter((x) => x !== uid)));
}

// list: 그릴 곳, hrefFor: 눌렀을 때 갈 곳, rerender: 지운 뒤 다시 그리기
async function renderRecentSearches(list, hrefFor, rerender) {
  const ids = getRecentSearches();
  list.replaceChildren();
  if (!ids.length) {
    list.append(h('div', { class: 'empty' }, t("최근 검색한 사람이 없어요."), h('br'), t("아이디로 친구를 검색해 보세요.")));
    return;
  }
  list.append(h('div', { class: 'recent-head' },
    h('div', { class: 'section-title', style: 'padding:0' }, t("최근 검색")),
    h('button', { class: 'recent-clear', onclick: () => {
      if (!confirm(t("최근 검색 기록을 모두 지울까요?"))) return;
      lsDel(recentKey()); rerender();
    } }, t("모두 지우기"))));
  const users = await getUsers(ids);
  const box = h('div', {});
  users.forEach((u) => {
    if (u.missing) return; // 탈퇴한 사람은 안 보여줌
    box.append(h('a', { class: 'row', href: hrefFor(u), onclick: () => addRecentSearch(u.uid) },
      avatar(u, 44),
      h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || '')),
      h('button', { class: 'recent-x', 'aria-label': t("기록에서 지우기"), onclick: (e) => {
        e.preventDefault(); e.stopPropagation();
        removeRecentSearch(u.uid); rerender();
      } }, '✕')));
  });
  list.append(box);
}


// '방금', '5분 전', '3시간 전', '2일 전'
function relAgo(tv) {
  const sec = Math.max(0, (Date.now() - ms(tv)) / 1000);
  if (sec < 60) return t("방금");
  if (sec < 3600) return tt("{0}분 전", Math.floor(sec / 60));
  if (sec < 86400) return tt("{0}시간 전", Math.floor(sec / 3600));
  return tt("{0}일 전", Math.floor(sec / 86400));
}

// 말풍선 아래 공감 알약 (누르면 누가 눌렀는지)
function reactionPill(m) {
  const r = m.reactions || {};
  const entries = Object.entries(r).filter(([, v]) => v);
  if (!entries.length) return null;
  const counts = new Map();
  entries.forEach(([, em]) => counts.set(em, (counts.get(em) || 0) + 1));
  const pill = h('button', { class: 'react-pill' + (r[me.uid] ? ' mine' : '') },
    ...[...counts.keys()].slice(0, 3),
    entries.length > 1 ? h('span', { class: 'react-count' }, String(entries.length)) : null);
  pill.addEventListener('click', async (e) => {
    e.stopPropagation();
    const users = await getUsers(entries.map(([u]) => u));
    toast(users.map((u, i) => `${u.uid === me.uid ? t("나") : u.username} ${entries[i][1]}`).join('   '), 3000);
  });
  return pill;
}


// =====================================================================
//  ⑳ 담벼락 (페이스북 타임라인처럼, 글만)
//     내 담벼락: 나와 서로 팔로우하는 친구가 글을 쓸 수 있어요.
// =====================================================================
const WALL_PAGE = 15;

function createWall(owner) {
  const isMine = owner === me.uid;
  const el = h('div', { class: 'wall' });
  const composerSlot = h('div', {});
  const listEl = h('div', { class: 'wall-list' });
  const moreBtn = h('button', { class: 'btn block wall-more', style: 'display:none' }, t("더 보기"));
  el.append(h('div', { class: 'wall-title' }, t("담벼락")), composerSlot, listEl, moreBtn);

  let lastDoc = null;
  let loading = false;
  const postsCol = collection(db, 'walls', owner, 'posts');

  // 글을 쓸 수 있는지: 내 담벼락이거나, 서로 팔로우하는 사이
  const canPost = () => isMine || (myFollows.get(owner) === 'accepted' && followers.some((f) => f.follower === owner));

  let composerRun = 0;
  async function renderComposer() {
    const run = ++composerRun;
    if (!canPost()) { composerSlot.replaceChildren(); return; }
    const ownerUser = await getUser(owner);
    if (run !== composerRun) return; // 더 최근 호출이 있으면 그쪽만 그림
    composerSlot.replaceChildren();
    const placeholder = isMine ? t("무슨 생각을 하고 계신가요?") : tt("{0}님에게 글 남기기...", displayName(ownerUser));
    composerSlot.append(h('button', { class: 'wall-compose', onclick: () => openWallComposer(owner, placeholder, (post) => { prepend(post); }) },
      avatar(me, 36), h('span', {}, placeholder)));
  }

  function prepend(post) {
    const empty = listEl.querySelector('.wall-empty');
    if (empty) empty.remove();
    listEl.prepend(postCard(owner, post, checkEmpty));
  }
  function checkEmpty() {
    if (!listEl.querySelector('.wall-post')) {
      listEl.replaceChildren(h('div', { class: 'empty wall-empty' }, isMine ? t("아직 글이 없어요. 첫 글을 남겨 보세요!") : t("아직 담벼락에 글이 없어요.")));
    }
  }

  async function loadMore(reset = false) {
    if (loading) return;
    loading = true;
    moreBtn.disabled = true;
    try {
      if (reset) { lastDoc = null; listEl.replaceChildren(); }
      const q2 = lastDoc
        ? query(postsCol, orderBy('createdAt', 'desc'), startAfter(lastDoc), limit(WALL_PAGE))
        : query(postsCol, orderBy('createdAt', 'desc'), limit(WALL_PAGE));
      const snap = await getDocs(q2);
      snap.docs.forEach((d) => listEl.append(postCard(owner, { id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }, checkEmpty)));
      if (snap.docs.length) lastDoc = snap.docs[snap.docs.length - 1];
      moreBtn.style.display = snap.docs.length === WALL_PAGE ? '' : 'none';
      if (!listEl.children.length) {
        listEl.append(h('div', { class: 'empty wall-empty' }, isMine ? t("아직 글이 없어요. 첫 글을 남겨 보세요!") : t("아직 담벼락에 글이 없어요.")));
      }
    } catch (e) {
      console.error(e);
      if (!listEl.children.length) listEl.append(h('div', { class: 'empty' }, t("담벼락을 불러오지 못했어요.")));
    } finally { loading = false; moreBtn.disabled = false; }
  }
  moreBtn.addEventListener('click', () => loadMore());

  renderComposer();
  loadMore(true);
  return { el, renderComposer };
}

function openWallComposer(owner, placeholder, onPosted) {
  const ta = h('textarea', { class: 'wall-ta', placeholder, maxlength: '2000', rows: '6' });
  const postBtn = h('button', { class: 'btn primary sm', disabled: true }, t("게시"));
  const counter = h('span', { class: 'hint', style: 'margin:0' }, '0 / 2000');
  const back = h('div', { class: 'sheet-back fixed' });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  ta.addEventListener('input', () => { postBtn.disabled = !ta.value.trim(); counter.textContent = `${ta.value.length} / 2000`; });
  postBtn.addEventListener('click', async () => {
    const text = ta.value.trim();
    if (!text) return;
    postBtn.disabled = true;
    try {
      const ref = doc(collection(db, 'walls', owner, 'posts'));
      const post = { author: me.uid, text, createdAt: serverTimestamp(), likes: [], commentCount: 0 };
      await setDoc(ref, post);
      onPosted({ id: ref.id, ...post, createdAt: new Date() });
      close();
      toast(t("게시했어요"));
    } catch (e) {
      console.error(e);
      toast(String(e?.code || '').includes('permission') ? t("이 담벼락에는 글을 쓸 수 없어요 (서로 팔로우해야 해요)") : authErrorText(e), 3500);
      postBtn.disabled = false;
    }
  });
  back.append(h('div', { class: 'sheet wall-sheet' },
    h('div', { class: 'wall-sheet-head' },
      h('button', { class: 'link-btn', onclick: close }, t("취소")),
      h('div', { style: 'font-weight:700' }, t("글쓰기")),
      postBtn),
    h('div', { style: 'display:flex;gap:10px;padding:12px 16px 0' }, avatar(me, 36), h('div', { style: 'font-weight:600;padding-top:8px' }, displayName(me))),
    h('div', { style: 'padding:8px 16px' }, ta),
    h('div', { style: 'padding:0 16px 12px;text-align:right' }, counter)));
  document.body.append(back);
  setTimeout(() => ta.focus(), 50);
}

function postCard(owner, post, onChange) {
  const card = h('div', { class: 'wall-post' });
  const head = h('div', { class: 'wp-head' });
  const likeBtn = h('button', { class: 'wp-act' });
  const commentBtn = h('button', { class: 'wp-act' });
  const commentsBox = h('div', { class: 'wp-comments', style: 'display:none' });
  let likes = [...(post.likes || [])];
  let commentCount = post.commentCount || 0;
  const ref = doc(db, 'walls', owner, 'posts', post.id);
  const canDelete = post.author === me.uid || owner === me.uid;

  const renderActs = () => {
    const liked = likes.includes(me.uid);
    likeBtn.classList.toggle('on', liked);
    likeBtn.replaceChildren(h('span', { class: 'wp-heart' }, liked ? '❤️' : '🤍'), tt(" 좋아요{0}", likes.length ? ' ' + likes.length : ''));
    commentBtn.replaceChildren('💬', tt(" 댓글{0}", commentCount ? ' ' + commentCount : ''));
  };

  Promise.all([getUser(post.author), getUser(owner)]).then(([author, ownerUser]) => {
    const names = h('div', { class: 'wp-names' },
      h('a', { href: `#/u/${author.uid}`, class: 'wp-name' }, displayName(author)),
      post.author !== owner ? h('span', { class: 'wp-arrow' }, ' ▶ ') : null,
      post.author !== owner ? h('a', { href: `#/u/${owner}`, class: 'wp-name' }, displayName(ownerUser)) : null,
      h('div', { class: 'wp-time' }, timeAgo(post.createdAt)));
    head.replaceChildren(...[
      h('a', { href: `#/u/${author.uid}` }, avatar(author, 40)), names,
      canDelete ? h('button', { class: 'wp-more', 'aria-label': t("삭제"), onclick: async () => {
        if (!confirm(t("이 글을 삭제할까요?"))) return;
        try {
          // 댓글도 같이 정리
          const cs = await getDocs(collection(ref, 'comments')).catch(() => null);
          const b = writeBatch(db);
          cs?.docs.forEach((d) => b.delete(d.ref));
          b.delete(ref);
          await b.commit();
          card.remove();
          toast(t("삭제했어요"));
          onChange();
        } catch (e) { console.error(e); toast(authErrorText(e)); }
      } }, '⋯') : null].filter(Boolean));
  });

  likeBtn.addEventListener('click', async () => {
    const liked = likes.includes(me.uid);
    likes = liked ? likes.filter((u) => u !== me.uid) : [...likes, me.uid];
    renderActs();
    if (!liked) { likeBtn.classList.remove('pop'); void likeBtn.offsetWidth; likeBtn.classList.add('pop'); }
    try { await updateDoc(ref, { likes: liked ? arrayRemove(me.uid) : arrayUnion(me.uid) }); }
    catch (e) { console.error(e); likes = liked ? [...likes, me.uid] : likes.filter((u) => u !== me.uid); renderActs(); toast(authErrorText(e)); }
  });

  // 댓글
  let commentsLoaded = false;
  const commentList = h('div', {});
  const cIn = h('input', { class: 'wp-cin', placeholder: t("댓글 달기..."), maxlength: '500' });
  const cSend = h('button', { class: 'wp-csend', disabled: true }, t("게시"));
  cIn.addEventListener('input', () => { cSend.disabled = !cIn.value.trim(); });
  commentsBox.append(commentList, h('div', { class: 'wp-cform' }, avatar(me, 28), cIn, cSend));

  function commentRow(c) {
    const row = h('div', { class: 'wp-c' });
    getUser(c.author).then((u) => {
      const canDel = c.author === me.uid || owner === me.uid || post.author === me.uid;
      row.replaceChildren(...[
        h('a', { href: `#/u/${u.uid}` }, avatar(u, 28)),
        h('div', { class: 'wp-cbody' },
          h('div', {}, h('a', { href: `#/u/${u.uid}`, class: 'wp-cname' }, u.username), ' ', c.text),
          h('div', { class: 'wp-time' }, timeAgo(c.createdAt))),
        canDel ? h('button', { class: 'wp-cdel', 'aria-label': t("댓글 삭제"), onclick: async () => {
          if (!confirm(t("댓글을 삭제할까요?"))) return;
          try {
            const b = writeBatch(db);
            b.delete(doc(ref, 'comments', c.id));
            b.update(ref, { commentCount: increment(-1) });
            await b.commit();
            row.remove(); commentCount = Math.max(0, commentCount - 1); renderActs();
          } catch (e) { console.error(e); toast(authErrorText(e)); }
        } }, '✕') : null].filter(Boolean));
    });
    return row;
  }

  async function loadComments() {
    commentList.replaceChildren(h('div', { class: 'hint', style: 'padding:6px 0' }, t("불러오는 중...")));
    try {
      const snap = await getDocs(query(collection(ref, 'comments'), orderBy('createdAt'), limit(100)));
      commentList.replaceChildren(...snap.docs.map((d) => commentRow({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) })));
      commentsLoaded = true;
    } catch (e) { console.error(e); commentList.replaceChildren(h('div', { class: 'hint' }, t("댓글을 불러오지 못했어요."))); }
  }
  commentBtn.addEventListener('click', () => {
    const open = commentsBox.style.display === 'none';
    commentsBox.style.display = open ? '' : 'none';
    if (open && !commentsLoaded) loadComments();
    if (open) setTimeout(() => cIn.focus(), 50);
  });
  const sendComment = async () => {
    const text = cIn.value.trim();
    if (!text) return;
    cSend.disabled = true;
    try {
      const cref = doc(collection(ref, 'comments'));
      const b = writeBatch(db);
      b.set(cref, { author: me.uid, text, createdAt: serverTimestamp() });
      b.update(ref, { commentCount: increment(1) });
      await b.commit();
      commentList.append(commentRow({ id: cref.id, author: me.uid, text, createdAt: new Date() }));
      cIn.value = ''; commentCount++; renderActs();
    } catch (e) { console.error(e); toast(authErrorText(e)); cSend.disabled = false; }
  };
  cSend.addEventListener('click', sendComment);
  cIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); sendComment(); } });

  renderActs();
  card.append(head, h('div', { class: 'wp-text' }, post.text), h('div', { class: 'wp-acts' }, likeBtn, commentBtn), commentsBox);
  return card;
}


// =====================================================================
//  ㉒ 앱 카메라 (인스타그램처럼): 찍기 · 전후면 전환 · 플래시 · 갤러리 · 미리보기
//     결과: 사진 파일(File) 또는 취소하면 null
// =====================================================================
const AR_NAMES = { none: t("없음"), muffin: t("머핀"), santa: t("산타"), rudolph: t("루돌프"), rabbit: t("토끼"), cat: t("고양이"), dog: t("강아지"), heartglass: t("하트 안경"), shades: t("선글라스"), flower: t("꽃 화관"), crown: t("왕관"), blush: t("볼터치"), starry: t("반짝이"), orbit: t("하트 빙글") };
// 보정: 고른 값은 이 기기에만 기억해요
const BTY_KEYS = ['smooth', 'tone', 'eyes', 'slim', 'lip'];
const BTY_OFF = { smooth: 0, tone: 0, eyes: 0, slim: 0, lip: 0, lipColor: 'rose' };
const BTY_SETS = [['none', t("없음"), {}], ['natural', t("자연스럽게"), { smooth: 0.45, tone: 0.3, eyes: 0.15, slim: 0.15, lip: 0.25 }], ['glow', t("화사하게"), { smooth: 0.7, tone: 0.6, eyes: 0.35, slim: 0.35, lip: 0.5, lipColor: 'coral' }]];
const BTY_IC = (d) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const BTY_TOOLS = [
  ['smooth', t("피부 결"), BTY_IC('<path d="M12 3.5c3.5 4.2 6 7 6 10.300a6 6 0 01-12 0C6 10.500 8.500 7.700 12 3.500z"/><path d="M9.200 14.500a3 3 0 002.300 2.700"/>')],
  ['tone', t("톤"), BTY_IC('<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.600 5.600L7 7M17 17l1.400 1.400M18.400 5.600L17 7M7 17l-1.400 1.400"/>')],
  ['eyes', t("눈|보정").split('|')[0], BTY_IC('<path d="M2.500 12S6 5.800 12 5.800 21.500 12 21.500 12 18 18.200 12 18.200 2.500 12 2.500 12z"/><circle cx="12" cy="12" r="2.800"/>')],
  ['slim', t("얼굴선"), BTY_IC('<path d="M5 8c0 6 3 12.500 7 12.500S19 14 19 8"/><path d="M5 8a7 5.200 0 0114 0"/><path d="M2 14.500l2.500-1M22 14.500l-2.500-1"/>')],
  ['lip', t("입술"), BTY_IC('<path d="M2.500 12c3-1 5.500-4.500 7.500-4.500 1 0 1.300.700 2 .700s1-.700 2-.700c2 0 4.500 3.500 7.500 4.500-2.500 3-5.500 5-9.500 5s-7-2-9.500-5z"/><path d="M2.500 12c4 .800 6 .300 9.500.300s5.500.500 9.500-.300"/>')],
];
const readBty = () => { try { const v = JSON.parse(lsGet('cam_beauty') || '{}'), o = { ...BTY_OFF }; BTY_KEYS.forEach((k) => { o[k] = Math.min(1, Math.max(0, Number(v[k]) || 0)); }); if (/^[a-z]{2,8}$/.test(v.lipColor || '')) o.lipColor = v.lipColor; return o; } catch { return { ...BTY_OFF }; } };
function openCamera({ confirmLabel = t("보내기"), story = false } = {}) {
  return new Promise((resolve) => {
    let stream = null;
    let facing = story ? 'user' : 'environment';
    let torchOn = false;
    let frontFlash = false;   // 셀카 플래시: 찍는 순간 화면을 하얗게
    let hasTorch = false;
    let done = false;

    const video = h('video', { class: 'cam-video', autoplay: true, playsinline: true });
    video.muted = true;
    const shot = h('img', { class: 'cam-shot', alt: '' });
    const flash = h('div', { class: 'cam-flash' });
    const torchBtn = h('button', { class: 'cam-top-btn', style: 'display:none', 'aria-label': t("플래시") }, '⚡');
    const closeBtn = h('button', { class: 'cam-top-btn', 'aria-label': t("닫기") }, '✕');
    const galleryBtn = h('button', { class: 'cam-side', 'aria-label': t("갤러리") },
      h('span', { html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/></svg>' }));
    const shutter = h('button', { class: 'cam-shutter', 'aria-label': t("찍기") }, h('span'));
    const flipBtn = h('button', { class: 'cam-side', 'aria-label': t("카메라 전환"), html: ICON.flip });
    const msg = h('div', { class: 'cam-msg' });
    const shootBar = h('div', { class: 'cam-bottom' }, galleryBtn, shutter, flipBtn);
    const retakeBtn = h('button', { class: 'cam-pill' }, t("다시 찍기"));
    const useBtn = h('button', { class: 'cam-pill primary' }, confirmLabel);
    const reviewBar = h('div', { class: 'cam-bottom review', style: 'display:none' }, retakeBtn, useBtn);
    // ── 얼굴 필터: 고르면 그때 ar.js 를 불러와요. 얼굴은 폰 안에서만 찾고 저장하지 않아요 ──
    const arCv = h('canvas', { class: 'cam-video cam-ar' });
    const arStrip = h('div', { class: 'cam-filters', role: 'listbox', 'aria-label': t("얼굴 필터") });
    const arTip = h('div', { class: 'cam-tip' });
    let ar = null, arId = 'none', arRaf = 0, arSeen = 0, arBusy = 0, base = null, original = null;
    // ── 보정 ──
    let bty = readBty(), btyTool = 'smooth', cmp = false, btyTimer = 0;
    const btyOn = () => !cmp && BTY_KEYS.some((k) => bty[k] > 0);
    const arOn = () => arId !== 'none' || BTY_KEYS.some((k) => bty[k] > 0);
    const btyBtn = h('button', { class: 'cam-bty', type: 'button', onclick: () => toggleBty() }, h('span', { html: BTY_IC('<path d="M10 3.500l1.700 4.800 4.800 1.700-4.800 1.700L10 16.500l-1.700-4.800L3.500 10l4.800-1.700z"/><path d="M17.500 14l.900 2.600 2.600.900-2.600.900-.900 2.600-.900-2.600-2.600-.900 2.600-.900z"/>') }), h('small', {}, t("보정")));
    const btyRange = h('input', { type: 'range', min: '0', max: '100', step: '1', class: 'bty-range', 'aria-label': t("세기") });
    const btyVal = h('b', { class: 'bty-val' }), btyLips = h('div', { class: 'bty-lips' }), btyRow = h('div', { class: 'bty-tools' }), btySets = h('div', { class: 'bty-sets' });
    const btyCmp = h('button', { class: 'bty-cmp', type: 'button', 'aria-label': t("누르는 동안 원본 보기") }, t("원본"));
    const btyPanel = h('div', { class: 'bty', hidden: true }, h('div', { class: 'bty-top' }, btySets, btyLips, btyCmp), h('div', { class: 'bty-slide' }, btyRange, btyVal), btyRow);
    ['touchstart', 'touchmove'].forEach((ev) => btyPanel.addEventListener(ev, (e) => e.stopPropagation(), { passive: true }));
    const same = (a, b) => BTY_KEYS.every((k) => Math.abs((a[k] || 0) - (b[k] || 0)) < 0.005);
    function drawBty() {
      btyBtn.classList.toggle('on', BTY_KEYS.some((k) => bty[k] > 0));
      const v = Math.round(bty[btyTool] * 100); btyRange.value = String(v); btyRange.style.setProperty('--v', `${v}%`); btyVal.textContent = String(v);
      btySets.replaceChildren(...BTY_SETS.map(([id, name, val]) => h('button', { class: 'bty-set' + (same(bty, { ...BTY_OFF, ...val }) ? ' on' : ''), type: 'button', 'data-set': id, onclick: () => { bty = { ...BTY_OFF, lipColor: bty.lipColor, ...val }; haptic(); applyBty(); } }, name)));
      btyRow.replaceChildren(...BTY_TOOLS.map(([k, name, ic]) => h('button', { class: 'bty-tool' + (k === btyTool ? ' on' : '') + (bty[k] > 0 ? ' used' : ''), type: 'button', 'data-k': k, onclick: () => { btyTool = k; haptic(); drawBty(); } }, h('span', { html: ic }), h('small', {}, name))));
      btyLips.hidden = btyTool !== 'lip'; btySets.hidden = btyTool === 'lip'; // 입술을 가리지 않게 같은 줄에서 바꿔 보여줘요
      btyLips.replaceChildren(...(ar?.LIP_COLORS || []).map(([id, col]) => h('button', { class: 'bty-lip' + (id === bty.lipColor ? ' on' : ''), type: 'button', style: `--c:${col}`, 'aria-label': id, onclick: () => { bty.lipColor = id; if (!bty.lip) bty.lip = 0.5; haptic(); applyBty(); } })));
    }
    function applyBty() {
      lsSet('cam_beauty', JSON.stringify(bty)); drawBty();
      if (root.classList.contains('reviewing')) { clearTimeout(btyTimer); btyTimer = setTimeout(compose, 90); return; }
      arStart();
    }
    btyRange.addEventListener('input', () => { bty[btyTool] = Number(btyRange.value) / 100; applyBty(); });
    const setCmp = (v) => { if (cmp === v) return; cmp = v; btyCmp.classList.toggle('on', v); if (root.classList.contains('reviewing')) compose(); };
    btyCmp.addEventListener('pointerdown', () => setCmp(true));
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => btyCmp.addEventListener(ev, () => setCmp(false)));
    function toggleBty(v = btyPanel.hidden) { btyPanel.hidden = !v; arStrip.style.display = v ? 'none' : ''; btyBtn.classList.toggle('open', v); if (v) drawBty(); }
    const tip = (x) => { arTip.textContent = x; arTip.classList.toggle('on', !!x); };
    const root = h('div', { class: 'camera' + (story ? ' story' : '') },
      video, arCv, shot, flash, msg, arTip, arStrip, btyPanel, btyBtn,
      h('div', { class: 'cam-top' }, closeBtn, torchBtn),
      shootBar, reviewBar);
    document.body.append(root);

    let result = null; // 찍거나 고른 사진 파일

    function stopStream() { stream?.getTracks().forEach((t) => t.stop()); stream = null; }
    function finish(file) {
      if (done) return;
      done = true;
      cancelAnimationFrame(arRaf); setTimeout(() => ar?.release(), 0);
      stopStream();
      root.classList.add('closing');
      setTimeout(() => root.remove(), 200);
      resolve(file);
    }

    async function startStream() {
      stopStream();
      msg.textContent = '';
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1920 } }, audio: false,
        });
        if (done) { stopStream(); return; }
        video.srcObject = stream;
        await video.play().catch(() => {});
        root.classList.toggle('mirror', facing === 'user');
        // 플래시(손전등) 지원 여부 (주로 안드로이드 후면 카메라)
        const track = stream.getVideoTracks()[0];
        const caps = track.getCapabilities ? track.getCapabilities() : {};
        torchOn = false;
        hasTorch = !!caps.torch;
        updateFlashBtn();
      } catch (e) {
        console.warn(e);
        msg.textContent = e?.name === 'NotAllowedError'
          ? t("카메라 권한이 없어요. 갤러리에서 사진을 골라 주세요.")
          : t("카메라를 켤 수 없어요. 갤러리에서 사진을 골라 주세요.");
      }
    }

    // ⚡ 버튼: 후면은 진짜 플래시(지원하는 폰만), 전면은 화면 플래시(모든 폰)
    function updateFlashBtn() {
      const front = facing === 'user';
      torchBtn.style.display = front || hasTorch ? '' : 'none';
      torchBtn.classList.toggle('on', front ? frontFlash : torchOn);
    }

    // 필터 목록 (그림은 가벼워서 바로, 얼굴 찾는 파일은 고를 때)
    import('./ar.js').then((m) => {
      if (done) return;
      ar = m; drawBty(); if (arOn()) arStart(); // 지난번에 켜 둔 보정은 그대로
      arStrip.replaceChildren(...m.FILTERS.map((id) => h('button', { class: 'cam-f' + (id === arId ? ' on' : ''), type: 'button', role: 'option', 'data-id': id, 'aria-label': AR_NAMES[id] || id, onclick: () => pickFilter(id) },
        h('span', { class: 'cam-f-ic' }, id === 'none' ? h('span', { html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M6 18L18 6"/></svg>' }) : m.icon(id, 54)), h('span', { class: 'cam-f-t' }, AR_NAMES[id] || id))));
    }).catch((e) => { console.warn('얼굴 필터', e); arStrip.remove(); btyBtn.remove(); });
    async function pickFilter(id) {
      arId = id; haptic();
      arStrip.querySelectorAll('.cam-f').forEach((b) => { const on = b.dataset.id === id; b.classList.toggle('on', on); if (on) b.scrollIntoView({ inline: 'center', block: 'nearest', behavior: REDUCED() ? 'auto' : 'smooth' }); });
      return arStart(id);
    }
    const arClear = () => { cancelAnimationFrame(arRaf); arCv.getContext('2d').clearRect(0, 0, arCv.width, arCv.height); tip(''); };
    // 필터나 보정이 켜져 있으면 준비해서 시작, 다 꺼져 있으면 멈춤
    let arTry = 0;
    async function arStart(id = null) {
      const reviewing = () => root.classList.contains('reviewing'), my = ++arTry;
      if (!ar) return;
      if (!arOn()) { arClear(); if (reviewing()) compose(); return; }
      const btn = id && id !== 'none' ? arStrip.querySelector(`[data-id="${id}"]`) : null;
      btn?.classList.add('loading'); if (!arSeen) tip(t("필터를 준비하는 중…"));
      try { await ar.load(); } catch (e) { console.warn('얼굴 필터', e); btn?.classList.remove('loading'); tip(''); if (!done && my === arTry) { toast(t("필터를 불러오지 못했어요")); bty = { ...BTY_OFF }; drawBty(); if (arId !== 'none') pickFilter('none'); } return; }
      btn?.classList.remove('loading');
      if (done) { ar.release(); return; }
      if (my !== arTry) return;
      tip('');
      if (reviewing()) { compose(); return; }
      await ar.backToVideo(); if (!arSeen) arSeen = performance.now();
      if (!arLive) arLoop();
    }
    let arLive = false;
    function arLoop() {
      cancelAnimationFrame(arRaf); arLive = true;
      let lastV = -1, fail = 0;
      const step = () => {
        if (done || !arOn() || root.classList.contains('reviewing')) { arLive = false; return; }
        arRaf = requestAnimationFrame(step);
        const w = video.videoWidth, hh = video.videoHeight;
        if (!w || video.paused || video.currentTime === lastV) return;
        lastV = video.currentTime;
        const k = Math.min(1, 1080 / Math.max(w, hh)), cw = Math.round(w * k), ch = Math.round(hh * k);
        if (arCv.width !== cw || arCv.height !== ch) { arCv.width = cw; arCv.height = ch; }
        try {
          const faces = ar.detectVideo(video), ctx = arCv.getContext('2d');
          ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, cw, ch);
          if (faces.length && btyOn()) { try { ctx.drawImage(ar.beautify(video, w, hh, cw, ch, faces, bty), 0, 0); } catch (e) { btyFail(e); } }
          ctx.scale(k, k);
          ar.draw(ctx, arId, faces);
          const now = performance.now();
          if (faces.length) { arSeen = now; tip(''); } else if (arId !== 'none' && now - arSeen > 1800) tip(t("얼굴을 화면에 비춰 주세요"));
          fail = 0;
        } catch (e) { if (++fail > 20) { console.warn('얼굴 필터', e); cancelAnimationFrame(arRaf); arLive = false; } }
      };
      arRaf = requestAnimationFrame(step);
    }
    const btyFail = (e) => { console.warn('보정', e); bty = { ...BTY_OFF }; drawBty(); toast(t("이 기기에서는 보정을 쓸 수 없어요")); };
    // 찍은(고른) 사진에 필터 얹기: 원본(base)은 그대로 두고 매번 새로 만들어서, 찍은 뒤에도 바꿀 수 있어요
    async function compose() {
      const my = ++arBusy;
      if (arId === 'none' && !btyOn()) { useBtn.disabled = false; tip(''); if (original) { result = original.file; shot.src = original.url; } return; }
      if (!base) return;
      useBtn.disabled = true;
      try {
        await ar.load();
        const faces = await ar.detectStill(base);
        if (my !== arBusy || done) return;
        const cv = document.createElement('canvas'); cv.width = base.width; cv.height = base.height;
        const ctx = cv.getContext('2d'); ctx.drawImage(base, 0, 0);
        if (faces.length && btyOn()) { try { ctx.drawImage(ar.beautify(base, base.width, base.height, base.width, base.height, faces, bty), 0, 0); } catch (e) { btyFail(e); } }
        ar.draw(ctx, arId, faces, 1.3);
        tip(faces.length ? '' : t("사진에서 얼굴을 찾지 못했어요"));
        const blob = await new Promise((ok) => cv.toBlob(ok, 'image/jpeg', 0.92));
        if (my !== arBusy || done || !blob) return;
        if (shot.dataset.u) URL.revokeObjectURL(shot.dataset.u);
        result = new File([blob], `photo_${Date.now()}.jpg`, { type: 'image/jpeg' });
        shot.src = shot.dataset.u = URL.createObjectURL(blob);
      } catch (e) { console.warn('얼굴 필터', e); if (my === arBusy) toast(t("필터를 불러오지 못했어요")); }
      finally { if (my === arBusy) useBtn.disabled = false; }
    }
    // 갤러리 사진: 긴 쪽 2048 까지로 줄여서 원본으로 써요
    async function reviewPicked(f) {
      const url = URL.createObjectURL(f);
      base = null; showReview(f, url);
      try {
        const im = await loadImage(f), k = Math.min(1, 2048 / Math.max(im.naturalWidth, im.naturalHeight));
        const cv = document.createElement('canvas'); cv.width = Math.round(im.naturalWidth * k); cv.height = Math.round(im.naturalHeight * k);
        cv.getContext('2d').drawImage(im, 0, 0, cv.width, cv.height);
        if (original?.file !== f) return;
        base = cv; if (arOn()) compose();
      } catch { /* 필터 없이 그대로 */ }
    }

    function showReview(file, url) {
      result = file; original = { file, url };
      cancelAnimationFrame(arRaf); arLive = false; tip('');
      shot.src = url;
      root.classList.add('reviewing');
      shootBar.style.display = 'none';
      reviewBar.style.display = '';
      video.pause();
    }
    function backToShoot() {
      result = null; base = null; original = null; arBusy++; useBtn.disabled = false; tip('');
      shot.removeAttribute('src');
      root.classList.remove('reviewing');
      shootBar.style.display = '';
      reviewBar.style.display = 'none';
      if (stream) video.play().catch(() => {}); else startStream();
      if (arOn()) arStart();
    }

    // 찍기: 화면에 보이는 영역 그대로 잘라서 저장
    shutter.addEventListener('click', async () => {
      if (!stream || !video.videoWidth) return;
      if (facing === 'user' && frontFlash) {
        // 화면을 아주 밝게 해서 얼굴을 비춘 다음 찍기
        root.classList.add('front-flash');
        await new Promise((r) => setTimeout(r, 380));
        capture();
        setTimeout(() => root.classList.remove('front-flash'), 120);
        return;
      }
      capture();
    });
    function capture() {
      const vw = video.videoWidth, vh = video.videoHeight;
      const rw = root.clientWidth, rh = root.clientHeight;
      const scale = Math.max(rw / vw, rh / vh);           // object-fit: cover와 같은 계산
      const cw = Math.round(rw / scale), ch = Math.round(rh / scale);
      const sx = Math.round((vw - cw) / 2), sy = Math.round((vh - ch) / 2);
      const canvas = document.createElement('canvas');
      canvas.width = cw; canvas.height = ch;
      const ctx = canvas.getContext('2d');
      if (facing === 'user') { ctx.translate(cw, 0); ctx.scale(-1, 1); } // 셀카는 보이는 그대로
      ctx.drawImage(video, sx, sy, cw, ch, 0, 0, cw, ch);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      flash.classList.remove('go'); void flash.offsetWidth; flash.classList.add('go');
      if (navigator.vibrate) navigator.vibrate(15);
      canvas.toBlob((blob) => {
        if (!blob) { toast(t("사진을 찍지 못했어요")); return; }
        const file = new File([blob], `photo_${Date.now()}.jpg`, { type: 'image/jpeg' });
        base = canvas; showReview(file, URL.createObjectURL(blob));
        if (arOn()) compose();
      }, 'image/jpeg', 0.92);
    }

    flipBtn.addEventListener('click', () => {
      facing = facing === 'user' ? 'environment' : 'user';
      flipBtn.classList.remove('spin'); void flipBtn.offsetWidth; flipBtn.classList.add('spin');
      startStream();
    });
    torchBtn.addEventListener('click', async () => {
      if (facing === 'user') { frontFlash = !frontFlash; updateFlashBtn(); toast(frontFlash ? t("셀카 플래시 켜짐") : t("셀카 플래시 꺼짐"), 1200); return; }
      const track = stream?.getVideoTracks()[0];
      if (!track) return;
      try {
        await track.applyConstraints({ advanced: [{ torch: !torchOn }] });
        torchOn = !torchOn;
        updateFlashBtn();
      } catch { toast(t("플래시를 켤 수 없어요")); }
    });
    galleryBtn.addEventListener('click', async () => {
      if (story) { // 스토리: 사진 또는 동영상(30초까지)
        const inp = h('input', { type: 'file', accept: 'image/*,video/*', style: 'display:none' });
        inp.addEventListener('change', () => {
          const f = inp.files?.[0]; inp.remove();
          if (!f || done) return;
          if (/^video\//.test(f.type || '')) finish(f); else reviewPicked(f);
        });
        document.body.append(inp); inp.click();
        return;
      }
      const file = await pickImage();
      if (!file || done) return;
      reviewPicked(file);
    });
    retakeBtn.addEventListener('click', backToShoot);
    useBtn.addEventListener('click', () => finish(result));
    closeBtn.addEventListener('click', () => finish(null));

    if (navigator.mediaDevices?.getUserMedia) startStream();
    else msg.textContent = t("이 기기에서는 카메라를 쓸 수 없어요. 갤러리에서 사진을 골라 주세요.");
  });
}


// =====================================================================
//  ㉓ Q&A (Asked처럼): 질문하기 · 익명 · 답변하면 프로필에 공개
// =====================================================================
function createProfileTabs(owner, ownerUser, initialTab, getWall) {
  const isMine = owner === me.uid;
  const tabWall = h('button', { class: 'ptab' }, t("담벼락"));
  const tabQna = h('button', { class: 'ptab' }, 'Q&A');
  const content = h('div', {});
  const el = h('div', { class: 'ptabs-wrap' }, h('div', { class: 'ptabs' }, tabWall, tabQna), content);
  let qna = null;
  function show(which) {
    tabWall.classList.toggle('on', which === 'wall');
    tabQna.classList.toggle('on', which === 'qna');
    if (which === 'wall') content.replaceChildren(getWall().el);
    else { qna = qna || createQna(owner, ownerUser); qna.reload(); content.replaceChildren(qna.el); }
  }
  tabWall.addEventListener('click', () => show('wall'));
  tabQna.addEventListener('click', () => show('qna'));
  show(initialTab === 'qna' ? 'qna' : 'wall');
  void isMine;
  return { el, show };
}

function openAskSheet(user, onSent) {
  const ta = h('textarea', { class: 'wall-ta', placeholder: tt("{0}님에게 궁금한 걸 물어보세요", displayName(user)), maxlength: '300', rows: '5' });
  const anon = h('input', { type: 'checkbox', class: 'switch-input', checked: true });
  const sendBtn = h('button', { class: 'btn primary sm', disabled: true }, t("보내기"));
  const counter = h('span', { class: 'hint', style: 'margin:0' }, '0 / 300');
  const note = h('div', { class: 'hint', style: 'margin:0' });
  const updateNote = () => { note.textContent = anon.checked ? t("익명 질문은 상대가 누가 보냈는지 알 수 없어요.") : tt("내 아이디({0})가 함께 보여요.", me.username); };
  updateNote();
  anon.addEventListener('change', updateNote);
  const back = h('div', { class: 'sheet-back fixed' });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  ta.addEventListener('input', () => { sendBtn.disabled = !ta.value.trim(); counter.textContent = `${ta.value.length} / 300`; });
  sendBtn.addEventListener('click', async () => {
    const text = ta.value.trim();
    if (!text) return;
    sendBtn.disabled = true;
    try {
      const ref = doc(collection(db, 'qna', user.uid, 'questions'));
      const b = writeBatch(db);
      const q2 = { text, anonymous: anon.checked, createdAt: serverTimestamp(), answered: false, answer: '' };
      if (!anon.checked) q2.author = me.uid;
      b.set(ref, q2);
      b.set(doc(ref, 'private', 'meta'), { author: me.uid });
      await b.commit();
      notifyServer({ type: 'question', owner: user.uid, qid: ref.id });
      close();
      toast(t("질문을 보냈어요. 답변이 달리면 프로필 Q&A에 올라와요."), 3000);
      onSent?.();
    } catch (e) {
      console.error(e);
      toast(String(e?.code || '').includes('permission') ? t("이 사람에게는 질문할 수 없어요") : authErrorText(e), 3500);
      sendBtn.disabled = false;
    }
  });
  back.append(h('div', { class: 'sheet wall-sheet' },
    h('div', { class: 'wall-sheet-head' },
      h('button', { class: 'link-btn', onclick: close }, t("취소")),
      h('div', { style: 'font-weight:700' }, tt("{0}님에게 질문", displayName(user))),
      sendBtn),
    h('div', { style: 'padding:12px 16px 4px' }, ta),
    h('div', { style: 'padding:0 16px;text-align:right' }, counter),
    h('label', { class: 'toggle-row', style: 'margin:4px 16px 12px;border:0' },
      h('div', {}, h('div', { class: 't' }, t("익명으로 질문하기")), note), anon)));
  document.body.append(back);
  setTimeout(() => ta.focus(), 50);
}

function openAnswerSheet(owner, q, onDone) {
  const ta = h('textarea', { class: 'wall-ta', placeholder: t("답변을 적어 주세요"), maxlength: '1000', rows: '5' });
  const postBtn = h('button', { class: 'btn primary sm', disabled: true }, t("답변 올리기"));
  const back = h('div', { class: 'sheet-back fixed' });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  ta.addEventListener('input', () => { postBtn.disabled = !ta.value.trim(); });
  postBtn.addEventListener('click', async () => {
    const answer = ta.value.trim();
    if (!answer) return;
    postBtn.disabled = true;
    try {
      await updateDoc(doc(db, 'qna', owner, 'questions', q.id), { answer, answered: true, answeredAt: serverTimestamp() });
      if (!q.anonymous && q.author) notifyServer({ type: 'answer', owner, qid: q.id });
      close();
      toast(t("답변을 올렸어요. 프로필 Q&A에 공개돼요."));
      onDone?.();
    } catch (e) { console.error(e); toast(authErrorText(e)); postBtn.disabled = false; }
  });
  back.append(h('div', { class: 'sheet wall-sheet' },
    h('div', { class: 'wall-sheet-head' },
      h('button', { class: 'link-btn', onclick: close }, t("취소")),
      h('div', { style: 'font-weight:700' }, t("답변하기")),
      postBtn),
    h('div', { class: 'qna-q', style: 'margin:12px 16px 0' }, q.text),
    h('div', { style: 'padding:12px 16px' }, ta)));
  document.body.append(back);
  setTimeout(() => ta.focus(), 50);
}

function createQna(owner, ownerUser) {
  const isMine = owner === me.uid;
  const el = h('div', { class: 'qna' });
  const col = collection(db, 'qna', owner, 'questions');

  async function askerLabel(q) {
    if (q.anonymous || !q.author) return h('span', { class: 'qna-from anon' }, t("익명"));
    const u = await getUser(q.author);
    return h('a', { class: 'qna-from', href: `#/u/${u.uid}` }, `@${u.username}`);
  }

  async function deleteQuestion(q) {
    if (!confirm(t("이 질문을 삭제할까요?"))) return false;
    try {
      const ref = doc(col, q.id);
      const b = writeBatch(db);
      b.delete(doc(ref, 'private', 'meta'));
      b.delete(ref);
      await b.commit();
      toast(t("삭제했어요"));
      return true;
    } catch (e) { console.error(e); toast(authErrorText(e)); return false; }
  }

  function pendingCard(q) {
    const from = h('span', {});
    askerLabel(q).then((n) => from.replaceChildren(n));
    const card = h('div', { class: 'qna-card pending' },
      h('div', { class: 'qna-meta' }, from, h('span', { class: 'wp-time' }, ' · ', timeAgo(q.createdAt))),
      h('div', { class: 'qna-q' }, q.text),
      h('div', { class: 'qna-btns' },
        h('button', { class: 'btn sm', onclick: async () => { if (await deleteQuestion(q)) reload(); } }, t("삭제")),
        h('button', { class: 'btn sm primary', onclick: () => openAnswerSheet(owner, q, reload) }, t("답변하기"))));
    return card;
  }

  function answeredCard(q) {
    const from = h('span', {});
    askerLabel(q).then((n) => from.replaceChildren(n));
    return h('div', { class: 'qna-card' },
      h('div', { class: 'qna-meta' }, from, h('span', { class: 'wp-time' }, ' · ', timeAgo(q.createdAt)),
        isMine ? h('button', { class: 'wp-more', 'aria-label': t("삭제"), onclick: async () => { if (await deleteQuestion(q)) reload(); } }, '⋯') : null),
      h('div', { class: 'qna-q' }, q.text),
      h('div', { class: 'qna-a' }, avatar(ownerUser, 28),
        h('div', { class: 'qna-a-body' }, h('div', { class: 'qna-a-text' }, q.answer), h('div', { class: 'wp-time' }, timeAgo(q.answeredAt)))));
  }

  async function reload() {
    el.replaceChildren(h('div', { class: 'spinner', style: 'margin:24px auto' }));
    try {
      const answeredSnap = await getDocs(query(col, where('answered', '==', true), limit(100)));
      const answered = answeredSnap.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))
        .sort((a, b) => ms(b.answeredAt) - ms(a.answeredAt));
      let pending = [];
      if (isMine) {
        const ps = await getDocs(query(col, where('answered', '==', false), limit(100)));
        pending = ps.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }))
          .sort((a, b) => ms(b.createdAt) - ms(a.createdAt));
      }
      const parts = [];
      if (!isMine) {
        parts.push(h('button', { class: 'qna-ask-big', onclick: () => openAskSheet(ownerUser, reload) },
          h('span', {}, '💬'), tt("{0}님에게 질문하기", displayName(ownerUser))));
      }
      if (isMine) {
        parts.push(h('div', { class: 'qna-section' }, tt("답변을 기다리는 질문 {0}", pending.length)));
        if (!pending.length) parts.push(h('div', { class: 'hint', style: 'padding:0 16px 8px' }, t("새 질문이 오면 여기에 보여요. 답변하면 프로필에 공개돼요.")));
        pending.forEach((q) => parts.push(pendingCard(q)));
        parts.push(h('div', { class: 'qna-section' }, tt("답변한 질문 {0}", answered.length)));
      }
      if (!answered.length) {
        parts.push(h('div', { class: 'empty', style: 'padding:28px 24px' }, isMine ? t("아직 답변한 질문이 없어요.") : t("아직 답변한 질문이 없어요. 첫 질문을 남겨 보세요!")));
      }
      answered.forEach((q) => parts.push(answeredCard(q)));
      el.replaceChildren(...parts);
    } catch (e) {
      console.error(e);
      el.replaceChildren(h('div', { class: 'empty' }, t("Q&A를 불러오지 못했어요.")));
    }
  }
  return { el, reload };
}


// =====================================================================
//  ㉔ 차단 · 차단 해제
// =====================================================================
async function blockUser(uid) {
  const b = writeBatch(db);
  b.set(doc(db, 'blocks', `${me.uid}_${uid}`), { blocker: me.uid, blocked: uid, createdAt: serverTimestamp() });
  // 서로의 팔로우 관계도 끊어요 (인스타그램과 같음)
  b.delete(doc(db, 'follows', `${me.uid}_${uid}`));
  b.delete(doc(db, 'follows', `${uid}_${me.uid}`));
  await b.commit();
  myBlocks = new Set([...myBlocks, uid]);
  convWatchers.forEach((f) => f());
}
async function unblockUser(uid) {
  try {
    await deleteDoc(doc(db, 'blocks', `${me.uid}_${uid}`));
    myBlocks.delete(uid);
    myBlocks = new Set(myBlocks);
    convWatchers.forEach((f) => f());
    toast(t("차단을 해제했어요"));
  } catch (e) { console.error(e); toast(authErrorText(e)); }
}

// ---------------------------------------------------------------------
//  신고: 계정·메시지·스토리를 신고하면 reports 컬렉션에 남아요 (운영자만 Firebase 콘솔에서 확인)
// ---------------------------------------------------------------------
const REPORT_REASONS = [t("스팸 또는 광고"), t("괴롭힘 또는 따돌림"), t("혐오 발언"), t("성적인 내용"), t("폭력 또는 위협"), t("자해 또는 자살 관련"), t("사칭 (다른 사람인 척)"), t("불법 행위"), t("기타")];
function openReportSheet({ kind, target, targetName = '', convId = '', msgId = '', storyId = '', threadId = '', excerpt = '', label = '', onClose = null }) {
  const back = h('div', { class: 'sheet-back fixed report-back' });
  const close = () => { back.remove(); onClose?.(); };
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  const what = label ? label : kind === 'message' ? t("메시지") : kind === 'story' ? t("스토리") : kind === 'thread' ? t("엽서") : t("계정");
  const sheet = h('div', { class: 'sheet report-sheet' });
  const step1 = () => sheet.replaceChildren(
    h('div', { class: 'report-title' }, tt("{0} 신고", what)),
    h('div', { class: 'report-sub' }, t("신고한 사실은 상대에게 알려지지 않아요. 어떤 문제인가요?")),
    h('div', { class: 'report-list' }, ...REPORT_REASONS.map((r) => h('button', { class: 'report-reason', onclick: () => step2(r) }, h('span', {}, r), h('span', { class: 'report-arrow' }, '›')))),
    h('button', { class: 'menu-item cancel', onclick: close }, t("취소")));
  const step2 = (reason) => {
    const detail = h('textarea', { class: 'field report-detail', rows: '3', maxlength: '500', placeholder: t("자세한 내용 (선택)") });
    const send = h('button', { class: 'btn primary block' }, t("신고하기"));
    send.addEventListener('click', async () => {
      send.disabled = true; send.textContent = t("보내는 중...");
      try {
        const data = { reporter: me.uid, target, kind, reason, createdAt: serverTimestamp() };
        const d = detail.value.trim(); if (d) data.detail = d.slice(0, 500);
        if (convId) data.convId = convId;
        if (msgId) data.msgId = msgId;
        if (storyId) data.storyId = storyId;
        if (threadId) data.threadId = threadId;
        if (excerpt) data.excerpt = String(excerpt).slice(0, 1000);
        await addDoc(collection(db, 'reports'), data);
        step3();
      } catch (e) { console.error(e); toast(authErrorText(e)); send.disabled = false; send.textContent = t("신고하기"); }
    });
    sheet.replaceChildren(
      h('div', { class: 'report-title' }, reason),
      h('div', { class: 'report-sub' }, t("운영자가 확인한 뒤 규칙을 어긴 경우 콘텐츠를 지우거나 계정 사용을 막아요.")),
      detail, send,
      h('button', { class: 'menu-item cancel', onclick: step1 }, t("뒤로")));
  };
  const step3 = () => {
    const blocked = myBlocks.has(target);
    sheet.replaceChildren(
      h('div', { class: 'report-done-ic' }, '✓'),
      h('div', { class: 'report-title' }, t("신고해 주셔서 고마워요")),
      h('div', { class: 'report-sub' }, t("확인 후 조치할게요. 급하게 위험한 상황이라면 112나 119에 바로 연락하세요.")),
      !blocked && target !== me.uid ? h('button', { class: 'btn block danger', onclick: async () => {
        try { await blockUser(target); toast(t("차단했어요")); } catch (e) { toast(authErrorText(e)); }
        close();
      } }, tt("{0} 차단하기", targetName || t("이 계정"))) : null,
      h('button', { class: 'menu-item cancel', onclick: close }, t("닫기")));
  };
  step1();
  back.append(sheet);
  document.body.append(back);
}

function openProfileMenu(user, onChange) {
  const blocked = myBlocks.has(user.uid);
  const back = h('div', { class: 'sheet-back fixed' });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  back.append(h('div', { class: 'sheet menu-sheet' },
    h('div', { class: 'menu-preview', style: 'text-align:center' }, user.username),
    (() => { // 내 스토리 숨기기 / 다시 보여 주기
      const b = h('button', { class: 'menu-item sh-item', disabled: true }, t("내 스토리 숨기기"));
      loadStoryHide().then((set) => {
        const on = set.has(user.uid); b.disabled = false; if (on) b.textContent = t("내 스토리 다시 보여 주기");
        b.onclick = async () => {
          b.disabled = true; const next = new Set(set); if (on) next.delete(user.uid); else next.add(user.uid);
          try { await setStoryHide(next); toast(on ? t("이제 내 스토리를 볼 수 있어요") : t("이 사람에게 내 스토리를 숨겼어요")); close(); } catch (e) { console.error('스토리 숨기기', e); toast(authErrorText(e)); b.disabled = false; }
        };
      }).catch(() => b.remove());
      return b;
    })(),
    blocked
      ? h('button', { class: 'menu-item', onclick: async () => { close(); await unblockUser(user.uid); onChange(); } }, t("차단 해제"))
      : h('button', { class: 'menu-item danger', onclick: async () => {
        close();
        if (!confirm(tt("{0}님을 차단할까요?\n\n· 서로 팔로우가 끊어져요\n· 상대는 나에게 메시지·전화·팔로우·질문을 할 수 없어요\n· 상대는 내 프로필 내용을 볼 수 없어요\n· 차단한 사실은 상대에게 알림으로 가지 않아요", user.username))) return;
        try { await blockUser(user.uid); toast(t("차단했어요")); onChange(); } catch (e) { console.error(e); toast(authErrorText(e)); }
      } }, t("차단")),
    h('button', { class: 'menu-item danger', onclick: () => { close(); openReportSheet({ kind: 'user', target: user.uid, targetName: user.username, onClose: onChange }); } }, t("신고")),
    h('button', { class: 'menu-item cancel', onclick: close }, t("취소"))));
  document.body.append(back);
}

function viewBlockedList() {
  setTabs(null);
  const list = h('div', { class: 'scroll' });
  mount(h('div', { class: 'screen' }, header({ back: true, title: t("차단한 계정") }), list));
  return watchConvs(async () => {
    const uids = [...myBlocks];
    const users = await getUsers(uids);
    list.replaceChildren();
    if (!users.length) { list.append(h('div', { class: 'empty' }, t("차단한 계정이 없어요."))); return; }
    users.forEach((u) => list.append(h('div', { class: 'row' },
      avatar(u, 44),
      h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || '')),
      h('button', { class: 'btn sm', onclick: () => unblockUser(u.uid) }, t("차단 해제")))));
  });
}



// =====================================================================
//  ㉕ 인증된 이메일 목록 (이메일 하나 = 계정 하나 안내용)
//     이메일 주소 대신 SHA-256 해시로 저장해서 주소가 드러나지 않아요
// =====================================================================
async function emailHash(email) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(email).trim().toLowerCase()));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
async function emailOwner(email) {
  try {
    const s2 = await getDoc(doc(db, 'emails', await emailHash(email)));
    return s2.exists() ? s2.data().uid : null;
  } catch { return null; }
}
async function registerEmailOwner(user) {
  try {
    if (!user.emailVerified || !user.email || user.email.endsWith('@' + ID_DOMAIN)) return;
    const ref = doc(db, 'emails', await emailHash(user.email));
    const s2 = await getDoc(ref);
    if (!s2.exists()) await setDoc(ref, { uid: user.uid });
  } catch (e) { console.warn('이메일 등록', e); }
}

// =====================================================================
//  화면 맨 위(시계·배터리 줄) 색 맞추기
//  아이폰은 그 줄 뒤에 앱의 기본 색(라이트=흰색, 다크=검정)을 은은하게 깔아요.
//  지금 보이는 화면의 맨 위 색과 다르면 뿌옇게 번져 보이니까,
//  실제로 맨 위에 보이는 색을 읽어서 그 색으로 맞춰 줘요. (머핀 지도가 열려 있을 땐 지도 쪽에서 맞춤)
// =====================================================================
(() => {
  const parse = (c) => {
    if (!c || c === 'transparent') return null;
    let m = c.match(/rgba?\(([^)]+)\)/);
    if (m) { const p = m[1].split(/[\s,/]+/).filter(Boolean).map(parseFloat); return [p[0], p[1], p[2], p[3] ?? 1]; }
    m = c.match(/color\(srgb\s+([^)]+)\)/);
    if (m) { const p = m[1].split(/[\s/]+/).filter(Boolean).map(parseFloat); return [p[0] * 255, p[1] * 255, p[2] * 255, p[3] ?? 1]; }
    return null;
  };
  // 배경 그림(그라데이션)에서 맨 위 색 하나 고르기. 구석에만 번지는 동그란(radial) 빛은 건너뛰고 세로 그라데이션 색을 씀
  const firstColor = (img) => {
    if (!img || img === 'none') return null;
    const layers = []; let depth = 0, cur = '';
    for (const ch of img) { if (ch === '(') depth++; if (ch === ')') depth--; if (ch === ',' && depth === 0) { layers.push(cur); cur = ''; } else cur += ch; }
    layers.push(cur);
    const pick = layers.find((l) => /linear-gradient/.test(l)) || layers[0];
    const m = pick.match(/rgba?\([^)]+\)|color\(srgb[^)]+\)/);
    return m ? parse(m[0]) : null;
  };
  const hex = (r, g, b) => '#' + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
  let last = '';
  // 말풍선·토스트·넘김 그림자처럼 잠깐 지나가는 것은 색 계산에서 빼요 (키보드 위 줄이 갑자기 밝아지는 문제)
  const SKIP_TINT = '.radial, .radial *, .iab, #muffin, #muffin-dim, .messages, .msg, .bubble, .system, .toast, .push-ghost, .zoom-ghost, .sheet-back, .typing-row';
  const isDark = () => matchMedia('(prefers-color-scheme: dark)').matches && document.documentElement.dataset.scheme !== 'light' || document.documentElement.dataset.scheme === 'dark';
  function colorAt(y) {
    const x = Math.round(innerWidth / 2);
    const stack = (document.elementsFromPoint?.(x, y) || []).filter((el) => !el.closest(SKIP_TINT));
    // 맨 앞 → 뒤 순서로 겹쳐 칠해서 실제 보이는 색을 구함
    let r = 0, g = 0, b = 0, a = 0;
    const add = (c) => { if (!c || c[3] <= 0) return; const k = (1 - a) * c[3]; r += c[0] * k; g += c[1] * k; b += c[2] * k; a += k; };
    for (const el of stack) {
      const cs = getComputedStyle(el);
      add(parse(cs.backgroundColor));
      if (a < 0.99) add(firstColor(cs.backgroundImage));
      if (a >= 0.99) break;
    }
    if (a < 0.99) add(isDark() ? [0, 0, 0, 1] : [255, 255, 255, 1]);
    return hex(r / a, g / a, b / a);
  }
  function sync() {
    if (document.getElementById('muffin')?.classList.contains('on')) return;
    const col = colorAt(1);
    // 키보드가 올라와 있으면: 키보드 위 줄(아이폰 유리 막대)은 앱 바탕색이 비쳐 보여요 → 입력창 아래쪽 색으로 맞춤
    const kb = document.documentElement.classList.contains('kb-open');
    const vh = window.visualViewport ? window.visualViewport.height : innerHeight;
    const bg = kb ? colorAt(Math.max(1, Math.round(vh) - 2)) : col;
    const key = col + bg;
    if (key === last && document.documentElement.style.backgroundColor) return;
    last = key;
    document.querySelectorAll('meta[name="theme-color"]').forEach((m) => { m.content = col; });
    document.documentElement.style.backgroundColor = bg;
  }
  let t = 0;
  const soon = () => { clearTimeout(t); t = setTimeout(() => requestAnimationFrame(sync), 120); };
  window.__syncTopTint = () => { last = ''; soon(); };
  addEventListener('hashchange', soon);
  addEventListener('resize', soon);
  document.addEventListener('focusin', () => setTimeout(soon, 400));
  document.addEventListener('focusout', () => setTimeout(soon, 400));
  addEventListener('pageshow', soon);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) soon(); });
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => { last = ''; soon(); });
  new MutationObserver(() => { last = ''; soon(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-ui', 'data-scheme', 'class'] });
  // 화면이 바뀌거나(채팅방 테마, 스토리 보기, 겹쳐 뜨는 창 등) 할 때도 다시 맞춤
  new MutationObserver(soon).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
  soon();
})();
