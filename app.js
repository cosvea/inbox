// =====================================================================
//  DM 앱 — 팔로우 + 1:1 메시지 + 단체 메시지 (릴스·게시물 없음)
//  Firebase Authentication + Cloud Firestore, 서버 없이 GitHub Pages에서 동작
// =====================================================================
import { firebaseConfig } from './firebase-config.js';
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
  getDocs, getCountFromServer, arrayRemove, arrayUnion, addDoc, deleteField, startAfter, increment,
} from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-firestore.js';

// 계정 전환: 계정마다 Firebase 로그인 정보를 따로 저장해 두고, 고른 계정으로 앱을 시작해요.
const ACCOUNTS_KEY = 'dm_accounts';
const ACTIVE_KEY = 'dm_active_app';
const PREV_KEY = 'dm_prev_app';
function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch { /* 무시 */ } }
function lsDel(k) { try { localStorage.removeItem(k); } catch { /* 무시 */ } }
const ACTIVE_APP = lsGet(ACTIVE_KEY) || '[DEFAULT]';
const fbApp = ACTIVE_APP === '[DEFAULT]' ? initializeApp(firebaseConfig) : initializeApp(firebaseConfig, ACTIVE_APP);
const auth = getAuth(fbApp);
const db = getFirestore(fbApp);

// 아이디로만 가입하기 위해, 내부적으로 "아이디@가짜도메인" 형태의 이메일을 써요.
// 실제로 메일이 가지는 않아요. (한 번 정하면 바꾸지 마세요. 바꾸면 기존 계정 로그인이 안 돼요.)
const ID_DOMAIN = 'users.dmapp.example';
const USERNAME_RE = /^[a-z0-9._]{3,20}$/;
const MAX_TEXT = 2000;
const IMAGE_LIMIT = 700_000;   // 메시지 사진 최대 크기(글자 수)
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
function fitViewport() {
  const vv = window.visualViewport;
  const height = vv ? vv.height : window.innerHeight;
  document.documentElement.style.setProperty('--app-h', `${Math.round(height)}px`);
  if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitViewport);
  window.visualViewport.addEventListener('scroll', fitViewport);
}
window.addEventListener('resize', fitViewport);
window.addEventListener('orientationchange', () => setTimeout(fitViewport, 300));
fitViewport();

// ---------------------------------------------------------------------
//  상태
// ---------------------------------------------------------------------
let me = null;            // { uid, username, displayName, photo, bio, isPrivate }
let convs = [];           // 내가 속한 대화 목록
let followReqs = [];      // 나에게 온 팔로우 요청
let followers = [];       // 나를 팔로우하는 사람 (최신순)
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
    ? `${u.username}님이 팔로우를 요청했어요`
    : `${u.username}님이 회원님을 팔로우하기 시작했어요`;
  if (!location.hash.startsWith('#/activity')) toast(text, 4000, () => go('#/activity'));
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

function timeAgo(t) {
  const v = ms(t);
  if (!v) return '';
  const s = Math.max(0, (Date.now() - v) / 1000);
  if (s < 60) return '방금';
  if (s < 3600) return `${Math.floor(s / 60)}분`;
  if (s < 86400) return `${Math.floor(s / 3600)}시간`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}일`;
  return `${Math.floor(s / (86400 * 7))}주`;
}

function timeLabel(t) {
  const d = new Date(ms(t));
  const now = new Date();
  const hm = d.toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return hm;
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `어제 ${hm}`;
  const opts = d.getFullYear() === now.getFullYear()
    ? { month: 'long', day: 'numeric', weekday: 'short' }
    : { year: 'numeric', month: 'long', day: 'numeric' };
  return `${d.toLocaleDateString('ko-KR', opts)} ${hm}`;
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

function displayName(u) { return u?.displayName?.trim() || u?.username || '알 수 없음'; }

async function getUser(uid, fresh = false) {
  if (!fresh && userCache.has(uid)) return userCache.get(uid);
  const p = getDoc(doc(db, 'users', uid)).then((s) =>
    s.exists() ? { uid, ...s.data() } : { uid, username: '탈퇴한 사용자', displayName: '', missing: true });
  userCache.set(uid, p);
  p.catch(() => userCache.delete(uid));
  return p;
}
const getUsers = (uids) => Promise.all(uids.map((u) => getUser(u)));

function header({ back, left, title, titleEl, right, big }) {
  return h('div', { class: 'header' },
    h('div', { class: 'header-inner' },
      back ? h('button', {
        class: 'icon-btn', 'aria-label': '뒤로',
        onclick: () => (typeof back === 'string' ? go(back, { replace: true }) : goBack()),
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

function go(hash, { replace = false } = {}) {
  const cur = location.hash || HOME;
  if (hash === cur) { route(); return; }
  if (isHome(hash)) {
    navStack.length = 0;
    if (history.state && history.state.fromHome) history.back(); // 쌓인 기록 없이 메시지함으로
    else { history.replaceState(null, '', HOME); route(); }
    return;
  }
  if (!replace) navStack.push(cur);
  if (isHome(cur)) history.pushState({ fromHome: true }, '', hash);
  else history.replaceState({ fromHome: !!(history.state && history.state.fromHome) }, '', hash);
  route();
}

function goBack() {
  const prev = navStack.pop();
  if (!prev || isHome(prev)) go(HOME);
  else go(prev, { replace: true });
}

// 앱 안의 모든 링크(<a href="#/...">)도 위 규칙대로 이동
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href^="#"]');
  if (!a || e.defaultPrevented || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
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

async function convDisplay(c) {
  const others = c.members.filter((u) => u !== me.uid);
  const users = await getUsers(others.slice(0, 3));
  let title;
  if (c.isGroup) {
    title = c.name?.trim() || (users.map(displayName).join(', ') + (others.length > 3 ? ` 외 ${others.length - 3}명` : '')) || '나만 있는 그룹';
  } else {
    title = displayName(users[0]);
  }
  return { title, users };
}

function previewText(lm) {
  if (!lm) return '';
  const mine = lm.senderId === me.uid;
  if (lm.system) return lm.text;
  const body = lm.image ? '사진을 보냈어요' : lm.text;
  return mine ? `나: ${body}` : body;
}

// ---------------------------------------------------------------------
//  사진 줄이기 (무료 저장 용량을 아끼기 위해 JPEG로 압축)
// ---------------------------------------------------------------------
function loadImage(file) {
  return new Promise((res, rej) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); res(img); };
    img.onerror = () => { URL.revokeObjectURL(url); rej(new Error('사진을 열 수 없어요')); };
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
  throw new Error('사진이 너무 커요');
}

function pickImage() {
  return new Promise((res) => {
    const inp = h('input', { type: 'file', accept: 'image/*', style: 'display:none' });
    inp.addEventListener('change', () => { res(inp.files?.[0] || null); inp.remove(); });
    document.body.append(inp);
    inp.click();
  });
}

function showLightbox(src) {
  const lb = h('div', { class: 'lightbox', onclick: () => lb.remove() }, h('img', { src, alt: '' }));
  document.body.append(lb);
}

// ---------------------------------------------------------------------
//  로그인 / 회원가입
// ---------------------------------------------------------------------
function authErrorText(e) {
  const c = e?.code || '';
  if (c.includes('invalid-credential') || c.includes('wrong-password') || c.includes('user-not-found')) return '아이디 또는 비밀번호가 틀렸어요.';
  if (c.includes('email-already-in-use')) return '이미 있는 아이디예요.';
  if (c.includes('invalid-email')) return '이메일 주소 형식이 올바르지 않아요.';
  if (c.includes('requires-recent-login')) return '보안을 위해 비밀번호를 다시 입력해 주세요.';
  if (c.includes('weak-password')) return '비밀번호는 6자 이상이어야 해요.';
  if (c.includes('too-many-requests')) return '시도가 너무 많아요. 잠시 후 다시 해 주세요.';
  if (c.includes('network')) return '인터넷 연결을 확인해 주세요.';
  if (c.includes('permission')) return '권한 오류예요. firestore.rules가 적용됐는지 확인해 주세요.';
  return '문제가 생겼어요: ' + (e?.message || c);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function renderAuth(mode = 'login', opts = {}) {
  hideLaunch();
  const app = document.getElementById('app');
  app.replaceChildren();
  const err = h('div', { class: 'error' });
  const notice = opts.notice ? h('div', { class: 'auth-notice' }, opts.notice) : null;
  const uIn = h('input', {
    class: 'field', placeholder: mode === 'login' ? '아이디 또는 이메일' : '아이디',
    autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
    maxlength: mode === 'login' ? '100' : '20', value: opts.email || '',
  });
  const eIn = h('input', { class: 'field', type: 'email', placeholder: '이메일', autocomplete: 'email', autocapitalize: 'none', maxlength: '100' });
  const pIn = h('input', { class: 'field', type: 'password', placeholder: '비밀번호', autocomplete: mode === 'login' ? 'current-password' : 'new-password' });
  const p2In = h('input', { class: 'field', type: 'password', placeholder: '비밀번호 확인', autocomplete: 'new-password' });
  const nIn = h('input', { class: 'field', placeholder: '이름 (선택)', maxlength: '30' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, mode === 'login' ? '로그인' : '가입하기');

  uIn.addEventListener('input', () => { uIn.value = uIn.value.toLowerCase().replace(/\s/g, ''); });

  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      const id = uIn.value.trim().toLowerCase();
      const pw = pIn.value;
      if (pw.length < 6) { err.textContent = '비밀번호는 6자 이상이어야 해요.'; return; }
      btn.disabled = true;
      try {
        if (mode === 'login') {
          if (id.includes('@')) {
            await signInWithEmailAndPassword(auth, id, pw);
          } else {
            if (!USERNAME_RE.test(id)) throw { code: 'auth/invalid-credential' };
            try { await signInWithEmailAndPassword(auth, await loginEmailFor(id), pw); }
            catch (e3) {
              if (String(e3?.code || '').match(/invalid-credential|user-not-found|wrong-password/)) {
                throw new Error('아이디 또는 비밀번호가 틀렸어요. 이메일 인증을 마친 계정은 이메일로 로그인해 주세요.');
              }
              throw e3;
            }
          }
        } else {
          if (!USERNAME_RE.test(id)) throw new Error('아이디는 영문 소문자, 숫자, 마침표(.), 밑줄(_)로 3~20자예요.');
          const email = eIn.value.trim().toLowerCase();
          if (!EMAIL_RE.test(email)) throw new Error('이메일 주소를 정확히 입력해 주세요.');
          if (pw !== p2In.value) throw new Error('비밀번호가 서로 달라요.');
          await signUp(id, pw, nIn.value.trim(), email);
        }
      } catch (e2) {
        console.error(e2);
        err.textContent = e2?.code ? authErrorText(e2) : (e2?.message || '문제가 생겼어요');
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
    mode === 'signup' ? h('div', { class: 'hint' }, '가입 후 이메일로 온 인증 링크를 눌러야 앱을 쓸 수 있어요. 인증한 이메일로 비밀번호도 찾을 수 있어요.') : null,
    btn,
    err,
    mode === 'login' ? h('button', { type: 'button', class: 'forgot-link', onclick: () => renderForgot(uIn.value.includes('@') ? uIn.value : '') }, '비밀번호를 잊으셨나요?') : null,
  );

  const prev = lsGet(PREV_KEY);
  const others = loadAccounts().filter((a) => a.app !== ACTIVE_APP);
  app.append(h('div', { class: 'auth' },
    appLogo(),
    form,
    h('div', { class: 'switch' },
      mode === 'login' ? '계정이 없나요? ' : '이미 계정이 있나요? ',
      h('button', { type: 'button', onclick: () => renderAuth(mode === 'login' ? 'signup' : 'login') }, mode === 'login' ? '가입하기' : '로그인'),
    ),
    // 계정 추가 중이면 원래 계정으로 돌아가기 / 저장된 다른 계정으로 전환
    prev && others.some((a) => a.app === prev)
      ? h('div', { class: 'switch' }, h('button', { type: 'button', onclick: () => { lsDel(PREV_KEY); switchAccount(prev); } }, '취소하고 원래 계정으로 돌아가기'))
      : (others.length ? h('div', { class: 'switch' }, h('button', { type: 'button', onclick: () => switchAccount(others[0].app) }, `${others[0].username} 계정으로 전환`)) : null),
  ));
  if (!opts.email) uIn.focus(); else pIn.focus();
}

function renderForgot(prefill = '') {
  const app = document.getElementById('app');
  const eIn = h('input', { class: 'field', type: 'email', placeholder: '인증한 이메일', value: prefill, autocapitalize: 'none' });
  const msg = h('div', { class: 'hint', style: 'min-height:18px' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, '비밀번호 재설정 메일 받기');
  app.replaceChildren(h('div', { class: 'auth' },
    appLogo(),
    h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        const email = eIn.value.trim().toLowerCase();
        if (!EMAIL_RE.test(email)) { msg.textContent = '이메일 주소를 정확히 입력해 주세요.'; return; }
        btn.disabled = true;
        try {
          try { await sendPasswordResetEmail(auth, email, { url: appUrl() }); }
          catch (e4) { if (String(e4?.code || '').includes('continue-uri')) await sendPasswordResetEmail(auth, email); else throw e4; }
        } catch (e2) { console.warn(e2); }
        // 가입 여부를 알려주지 않도록 항상 같은 안내 (보안)
        msg.textContent = '인증된 이메일이라면 비밀번호 재설정 메일이 가요. 메일함(스팸함 포함)을 확인해 주세요.';
        btn.disabled = false;
      },
    },
    h('div', { class: 'hint', style: 'margin-bottom:6px' }, '이메일 인증을 마친 계정만 비밀번호를 찾을 수 있어요.'),
    eIn, btn, msg),
    h('div', { class: 'switch' }, h('button', { type: 'button', onclick: () => renderAuth('login', { email: eIn.value }) }, '로그인으로 돌아가기')),
  ));
  eIn.focus();
}

function appUrl() { return location.origin + location.pathname; }

// 아이디로 로그인 이메일 찾기 (아이디를 바꿔도 로그인 정보는 그대로라서 따로 저장해 둠)
async function loginEmailFor(username) {
  try {
    const s2 = await getDoc(doc(db, 'usernames', username));
    if (s2.exists() && s2.data().email) return s2.data().email;
  } catch { /* 무시 */ }
  return `${username}@${ID_DOMAIN}`; // 예전 방식으로 가입한 계정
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
    username, usernameLower: username, displayName: (name || '').slice(0, 30),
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
  try { await startApp(user); } catch (e) { console.error(e); toast(authErrorText(e)); }
});

function teardown() {
  if (activeCall) hangup(activeCall);
  globalUnsubs.forEach((u) => u());
  globalUnsubs = [];
  if (viewCleanup) { viewCleanup(); viewCleanup = null; }
  convs = []; followReqs = []; followers = []; myFollows = new Map(); me = null; userCache.clear();
  storiesFeed = []; myStories = [];
}

async function startApp(user) {
  teardown();
  let snap = await getDoc(doc(db, 'users', user.uid));
  if (!snap.exists()) {
    // 가입 중 끊겼던 계정 복구
    const username = (user.email || '').split('@')[0];
    try { await writeProfile(user.uid, username, '', user.email); snap = await getDoc(doc(db, 'users', user.uid)); }
    catch (e) { console.error(e); await signOut(auth); toast('계정 정보를 불러오지 못했어요.'); return; }
  }
  me = { uid: user.uid, ...snap.data() };
  userCache.set(me.uid, Promise.resolve(me));

  // 이 기기에 같은 계정이 이미 저장돼 있으면 그쪽으로 (중복 방지)
  const dup = loadAccounts().find((a) => a.uid === user.uid && a.app !== ACTIVE_APP);
  if (dup) { await signOut(auth); lsDel(PREV_KEY); toast('이미 추가된 계정이에요'); switchAccount(dup.app); return; }
  saveAccount({ app: ACTIVE_APP, uid: me.uid, username: me.username });
  lsDel(PREV_KEY);

  // 이메일 인증을 아직 안 했으면 인증 화면 먼저
  if (!user.emailVerified) { renderVerifyGate(user); return; }
  // 인증을 마친 계정: 공개된 아이디 정보에 남아 있던 로그인용 가짜 이메일 정리
  cleanupUsernameEmail(user);

  renderShell();

  globalUnsubs.push(onSnapshot(
    query(collection(db, 'conversations'), where('members', 'array-contains', me.uid)),
    (s) => {
      convs = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      convs.sort((a, b) => ms(b.updatedAt) - ms(a.updatedAt));
      updateBadges();
      convWatchers.forEach((f) => f());
    },
    (e) => console.error('대화 목록', e),
  ));
  // 나를 팔로우하는 사람 / 나에게 온 팔로우 요청
  let knownFollowIds = null;
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'follows'), where('followee', '==', me.uid)),
    (s) => {
      const all = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
      // 앱을 켜 둔 동안 새로 생긴 팔로우/요청은 팝업으로 알려줌
      if (knownFollowIds) {
        all.filter((f) => !knownFollowIds.has(f.id)).forEach(notifyFollow);
      }
      knownFollowIds = new Set(all.map((f) => f.id));
      followReqs = all.filter((f) => f.status === 'pending').sort((a, b) => followTime(b) - followTime(a));
      followers = all.filter((f) => f.status === 'accepted').sort((a, b) => followTime(b) - followTime(a));
      updateBadges();
      convWatchers.forEach((f) => f());
    },
    (e) => console.error('팔로워', e),
  ));
  // 내가 팔로우하는 사람 (맞팔로우 버튼 상태용)
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'follows'), where('follower', '==', me.uid)),
    (s) => {
      myFollows = new Map(s.docs.map((d) => [d.data().followee, d.data().status]));
      convWatchers.forEach((f) => f());
    },
    (e) => console.error('팔로잉', e),
  ));
  // 내가 차단한 사람
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'blocks'), where('blocker', '==', me.uid)),
    (s) => { myBlocks = new Set(s.docs.map((d) => d.data().blocked)); convWatchers.forEach((f) => f()); },
    (e) => console.error('차단', e),
  ));
  // 나에게 온, 아직 답하지 않은 질문
  globalUnsubs.push(onSnapshot(
    query(collection(db, 'qna', me.uid, 'questions'), where('answered', '==', false), limit(50)),
    (s) => { pendingQuestions = s.docs.length; updateBadges(); convWatchers.forEach((f) => f()); },
    (e) => console.error('질문', e),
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
    history.replaceState(null, '', HOME);
    history.pushState({ fromHome: true }, '', target);
  }
  route();
  refreshPushSubscription();
  startStories();
}

function renderShell() {
  hideLaunch();
  const app = document.getElementById('app');
  app.replaceChildren(
    h('div', { id: 'view' }),
    h('nav', { class: 'tabs', id: 'tabs' },
      h('a', { class: 'tab', href: '#/', 'data-tab': 'inbox', 'aria-label': '메시지' }, h('span', { class: 'ic' }), h('span', { class: 'badge count', id: 'badge-inbox' })),
      h('a', { class: 'tab', href: '#/search', 'data-tab': 'search', 'aria-label': '검색' }, h('span', { class: 'ic' })),
      h('a', { class: 'tab', href: '#/activity', 'data-tab': 'activity', 'aria-label': '알림' }, h('span', { class: 'ic' }), h('span', { class: 'badge', id: 'badge-activity' })),
      h('a', { class: 'tab', href: '#/u/me', 'data-tab': 'me', 'aria-label': '프로필' }, h('span', { class: 'ic' })),
    ),
  );
}

function setTabs(active) {
  const tabs = document.getElementById('tabs');
  if (!tabs) return;
  tabs.classList.toggle('hidden', !active);
  const icons = { inbox: ['chat', 'chatFill'], search: ['search', 'searchBold'], activity: ['heart', 'heartFill'] };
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
}

function updateBadges() {
  const unread = convs.filter((c) => !isRequestForMe(c) && isUnread(c)).length;
  const reqs = convs.filter(isRequestForMe).length;
  const b1 = document.getElementById('badge-inbox');
  const b2 = document.getElementById('badge-activity');
  const n1 = unread + reqs;
  if (b1) { b1.textContent = n1 > 99 ? '99+' : String(n1); b1.dataset.n = n1; }
  const n2 = followReqs.length + unseenFollowers().length + (pendingQuestions || 0);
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
  [/^$|^#?\/?$/, () => viewInbox()],
  [/^#\/requests$/, () => viewRequests()],
  [/^#\/new$/, () => viewNew()],
  [/^#\/c\/([\w-]+)$/, (m) => viewChat(m[1])],
  [/^#\/c\/([\w-]+)\/info$/, (m) => viewChatInfo(m[1])],
  [/^#\/search$/, () => viewSearch()],
  [/^#\/activity$/, () => viewActivity()],
  [/^#\/u\/([\w-]+)$/, (m) => viewProfile(m[1])],
  [/^#\/u\/([\w-]+)\/qna$/, (m) => viewProfile(m[1], 'qna')],
  [/^#\/u\/([\w-]+)\/(followers|following)$/, (m) => viewFollowList(m[1], m[2])],
  [/^#\/edit$/, () => viewEdit()],
  [/^#\/delete-account$/, () => viewDeleteAccount()],
  [/^#\/close-friends$/, () => viewCloseFriends()],
  [/^#\/blocked$/, () => viewBlockedList()],
];

function route() {
  if (!me) return;
  if (viewCleanup) { try { viewCleanup(); } catch { /* 무시 */ } viewCleanup = null; }
  const view = document.getElementById('view');
  if (!view) return;
  view.replaceChildren();
  const hash = location.hash || '#/';
  if (isHome(hash)) navStack.length = 0;
  for (const [re, fn] of ROUTES) {
    const m = hash.match(re);
    if (m) { viewCleanup = fn(m) || null; return; }
  }
  go('#/');
}

function mount(el) { document.getElementById('view').replaceChildren(el); }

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
  route();
  justRefreshed = false;
}

function enablePullToRefresh(scrollEl, onRefresh = softRefresh) {
  const spin = h('div', { class: 'ptr-spin' });
  scrollEl.before(h('div', { class: 'ptr' }, spin));
  const TRIGGER = 64;
  let startY = null;
  let pull = 0;
  let busy = false;
  const set = (y, animate) => {
    scrollEl.style.transition = animate ? 'transform .25s ease' : 'none';
    scrollEl.style.transform = y ? `translateY(${y}px)` : '';
    spin.style.opacity = String(Math.min(1, y / TRIGGER));
    if (!busy) spin.style.transform = `rotate(${y * 4}deg)`;
  };
  scrollEl.addEventListener('touchstart', (e) => {
    if (busy || e.touches.length !== 1 || scrollEl.scrollTop > 0 || e.target.closest?.('.peekable')) { startY = null; return; }
    startY = e.touches[0].clientY;
    pull = 0;
  }, { passive: true });
  scrollEl.addEventListener('touchmove', (e) => {
    if (startY === null || busy) return;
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
    if (navigator.vibrate) navigator.vibrate(10);
    set(56, true);
    spin.classList.add('spinning');
    await new Promise((r) => setTimeout(r, 650));
    try { await onRefresh(); } catch (e) { console.error(e); }
    busy = false; pull = 0;
    spin.classList.remove('spinning');
    if (scrollEl.isConnected) set(0, true);
  };
  scrollEl.addEventListener('touchend', end);
  scrollEl.addEventListener('touchcancel', end);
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
  const row = h('a', { class: 'row' + (isUnread(c) ? ' unread' : ''), href: `#/c/${c.id}` });
  const avSlot = h('div', { style: 'width:56px;height:56px;flex-shrink:0' });
  const l1 = h('div', { class: 'l1' }, ' ');
  const l2 = h('div', { class: 'l2' }, previewText(c.lastMessage) + (c.lastMessage ? ` · ${timeAgo(c.lastMessage.at)}` : ''));
  row.append(avSlot, h('div', { class: 'main' }, l1, l2));
  if (isUnread(c)) row.append(h('div', { class: 'dot' }));
  convDisplay(c).then(({ title, users }) => {
    l1.textContent = title;
    avSlot.replaceChildren(c.isGroup ? groupAvatar(users, 56) : avatar(users[0], 56));
  });
  return row;
}

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function viewInbox() {
  setTabs('inbox');
  const list = h('div', { class: 'scroll' });
  const searchIn = h('input', {
    class: 'field', type: 'search', placeholder: '검색', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false',
    'aria-label': '대화 및 사람 검색',
  });
  const cancelBtn = h('button', { class: 'search-cancel', style: 'display:none' }, '취소');
  const storyTray = h('div', { class: 'story-tray' });
  mount(h('div', { class: 'screen' },
    header({
      left: h('div', { class: 'icon-btn', 'aria-hidden': 'true' }), // 아이디를 정확히 가운데 두기 위한 빈 칸
      titleEl: h('div', { class: 'title big center' }, h('span', { class: 'shimmer' }, me.username)),
      right: h('button', { class: 'icon-btn', 'aria-label': '새 메시지', onclick: () => go('#/new') }, icon('edit')),
    }),
    storyTray,
    h('div', { class: 'inbox-search' }, h('div', { class: 'search-wrap' }, icon('search'), searchIn), cancelBtn),
    list,
  ));
  enablePullToRefresh(list);

  let tipClosed = false;
  try { tipClosed = localStorage.getItem('installTipClosed') === '1'; } catch { /* 무시 */ }

  let q = '';
  let timer;
  let renderId = 0;

  const norm = (t) => (t || '').toLowerCase().replace(/\s/g, '');

  // 평소 메시지함
  function renderNormal() {
    list.replaceChildren();
    const pushTip = pushTipBanner();
    if (pushTip) list.append(pushTip);
    if (!isStandalone() && !tipClosed) {
      const tip = h('div', { class: 'install-tip' },
        h('div', {}, h('b', {}, '앱처럼 쓰려면 '), '아이폰은 사파리 공유 버튼, 안드로이드는 크롬 메뉴(⋮)에서 "홈 화면에 추가"를 눌러 주세요.'),
        h('button', { 'aria-label': '닫기', onclick: () => { tip.remove(); tipClosed = true; try { localStorage.setItem('installTipClosed', '1'); } catch { /* 무시 */ } } }, '×'),
      );
      list.append(tip);
    }
    const reqs = convs.filter(isRequestForMe);
    const normal = convs.filter((c) => !isRequestForMe(c) && c.lastMessage);
    list.append(h('div', { class: 'req-link' },
      h('span', { style: 'color:var(--fg)' }, '메시지'),
      h('a', { href: '#/requests' }, reqs.length ? `요청 ${reqs.length}개` : '요청'),
    ));
    if (!normal.length) {
      list.append(h('div', { class: 'empty' },
        h('div', { class: 'big' }, '아직 대화가 없어요'),
        h('div', {}, '친구를 검색해서 팔로우하고 메시지를 보내 보세요.'),
        h('div', { style: 'margin-top:16px' }, h('button', { class: 'btn primary', onclick: () => go('#/new') }, '메시지 보내기')),
      ));
      return;
    }
    normal.forEach((c) => list.append(convRow(c)));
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

    list.replaceChildren();
    if (!matched.length && !people.length) {
      list.append(h('div', { class: 'empty' }, `"${q}"에 대한 결과가 없어요.`));
      return;
    }
    if (matched.length) {
      list.append(h('div', { class: 'section-title' }, '채팅'));
      matched.forEach((c) => {
        const row = convRow(c);
        if (!c.isGroup) row.addEventListener('click', () => addRecentSearch(c.members.find((u) => u !== me.uid)));
        list.append(row);
      });
    }
    if (people.length) {
      list.append(h('div', { class: 'section-title' }, '계정'));
      people.forEach((u) => list.append(h('a', { class: 'row', href: `#/c/${dmId(me.uid, u.uid)}`, onclick: () => addRecentSearch(u.uid) }, avatar(u, 56),
        h('div', { class: 'main' }, h('div', { class: 'l1' }, displayName(u)), h('div', { class: 'l2' }, u.username)))));
    }
  }

  let searchFocused = false;
  function render() {
    renderStoryTray(storyTray);
    storyTray.style.display = q.trim() || searchFocused ? 'none' : '';
    if (q.trim()) renderSearch();
    else if (searchFocused) { renderId++; renderRecentSearches(list, (u) => `#/c/${dmId(me.uid, u.uid)}`, render); }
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
  return () => { unwatch(); clearTimeout(timer); };
}

function viewRequests() {
  setTabs(null);
  const list = h('div', { class: 'scroll' });
  mount(h('div', { class: 'screen' }, header({ back: '#/', title: '메시지 요청' }), list));
  return watchConvs(() => {
    list.replaceChildren(h('div', { class: 'hint', style: 'padding:12px 16px' },
      '나를 팔로우하지 않는 사람이 비공개 계정인 나에게 보낸 메시지예요. 수락하기 전에는 상대방이 내가 읽었는지 알 수 없어요.'));
    const reqs = convs.filter(isRequestForMe);
    if (!reqs.length) { list.append(h('div', { class: 'empty' }, '받은 요청이 없어요')); return; }
    reqs.forEach((c) => list.append(convRow(c)));
  });
}

// ---------------------------------------------------------------------
//  ② 새 메시지 (1:1 또는 그룹 만들기)
// ---------------------------------------------------------------------
async function searchUsers(q) {
  q = q.trim().toLowerCase().replace(/^@/, '');
  if (!q) return [];
  const s = await getDocs(query(collection(db, 'users'),
    where('usernameLower', '>=', q), where('usernameLower', '<=', q + ''), limit(20)));
  return s.docs.map((d) => ({ uid: d.id, ...d.data() })).filter((u) => u.uid !== me.uid);
}

async function myFollowing(uid = me.uid) {
  const s = await getDocs(query(collection(db, 'follows'), where('follower', '==', uid), where('status', '==', 'accepted'), limit(100)));
  return getUsers(s.docs.map((d) => d.data().followee));
}

function userPicker({ title, back, actionLabel, onDone, exclude = [], allowGroupName = true }) {
  const selected = new Map();
  const chips = h('span', { style: 'display:contents' });
  const input = h('input', { placeholder: '검색...', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false' });
  const list = h('div', { class: 'scroll' });
  const nameIn = h('input', { class: 'field', placeholder: '그룹 이름 (선택)', maxlength: '40', style: 'display:none' });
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
    if (results === null) list.append(h('div', { class: 'section-title' }, suggestions.length ? '내가 팔로우하는 사람' : ''));
    if (!users.length) {
      list.append(h('div', { class: 'empty' }, results === null ? '아이디로 친구를 검색해 보세요.' : '검색 결과가 없어요.'));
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
    h('div', { class: 'to-row' }, h('span', { class: 'to-label' }, '받는 사람:'), chips, input),
    list,
    h('div', { class: 'bottom-bar' }, nameIn, doneBtn),
  );
}

function viewNew() {
  setTabs(null);
  mount(userPicker({
    title: '새 메시지', back: '#/', actionLabel: '채팅',
    onDone: async (users, name) => {
      if (users.length === 1) { go(`#/c/${dmId(me.uid, users[0].uid)}`); return; }
      const ref = doc(collection(db, 'conversations'));
      const now = serverTimestamp();
      const text = `${displayName(me)}님이 그룹을 만들었어요`;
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

function viewChat(cid) {
  setTabs(null);
  const convRef = doc(db, 'conversations', cid);
  const dmOtherUid = dmOther(cid);
  let conv = null;
  let convLoaded = false;
  let msgs = [];
  let pending = [];   // 보내는 중인 메시지
  let unsubMsgs = null;
  const unsubs = [];
  let members = new Map();
  let creating = null;  // 첫 메시지로 1:1 대화방을 만드는 중이면 그 작업
  // 안 읽은 메시지 시작 표시: 대화방을 연 순간의 '내가 마지막으로 읽은 시각'을 기억
  let unreadSince = null;     // null이면 아직 모름
  let firstMsgsShown = false;
  // 1:1에서 상대가 나를 차단했는지
  let dmBlockedMe = false;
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
    receiptEl.textContent = receiptInfo.kind === 'read' ? `${ago} 읽음` : `${ago} 보냄`;
  }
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
  enableTimeSwipe(msgBox);
  const footer = h('div', { style: 'display:contents' });
  const pinBar = h('div', { class: 'pin-bar', style: 'display:none' });
  mount(h('div', { class: 'screen' }, headerSlot, pinBar, msgBox, footer));

  // 입력창 (한 번만 만들어서 재사용 — 다시 그려도 쓰던 글이 안 지워지게)
  const ta = h('textarea', { rows: '1', placeholder: '메시지 보내기...', maxlength: String(MAX_TEXT) });
  const sendBtn = h('button', { class: 'send-btn', disabled: true }, '보내기');
  const photoBtn = h('button', { class: 'photo-btn', 'aria-label': '사진 보내기' }, icon('photo'));
  const composerNote = h('div', { class: 'composer-note' });
  const replyBar = h('div', { class: 'reply-bar', style: 'display:none' });
  const composer = h('div', { class: 'composer' }, composerNote, replyBar, h('div', { class: 'composer-inner' }, photoBtn, ta, sendBtn));
  let replyingTo = null;
  function replySnippet(m) { return m.image ? '📷 사진' : String(m.text || '').slice(0, 100); }
  function startReply(m) {
    replyingTo = { id: m.id, senderId: m.senderId, text: m.image ? '' : String(m.text || '').slice(0, 100), image: !!m.image };
    const who = m.senderId === me.uid ? '나' : displayName(members.get(m.senderId));
    replyBar.replaceChildren(
      h('div', { class: 'rb-main' }, h('div', { class: 'rb-label' }, `${who}에게 답장`), h('div', { class: 'rb-text' }, replySnippet(m))),
      h('button', { class: 'rb-x', 'aria-label': '답장 취소', onclick: cancelReply }, '✕'));
    replyBar.style.display = '';
    if (navigator.vibrate) navigator.vibrate(8);
    ta.focus();
  }
  function cancelReply() { replyingTo = null; replyBar.style.display = 'none'; replyBar.replaceChildren(); }
  const autoGrow = () => { ta.style.height = 'auto'; ta.style.height = Math.min(ta.scrollHeight, 120) + 'px'; sendBtn.disabled = !ta.value.trim(); };
  ta.addEventListener('input', autoGrow);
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
    const file = await openCamera({ confirmLabel: '보내기' });
    if (!file) return;
    try {
      const { url, w, h: hh } = await compressImage(file, 1280, IMAGE_LIMIT);
      await send({ image: url, w, h: hh });
    } catch (e) { console.error(e); toast(e.message || '사진을 보내지 못했어요'); }
  });

  function doSendText() {
    const text = ta.value.trim();
    if (!text) return;
    ta.value = ''; autoGrow();
    send({ text }).catch((e) => { console.error(e); toast('메시지를 보내지 못했어요'); ta.value = text; autoGrow(); });
    ta.focus();
  }

  async function send({ text = '', image = null, w = 0, h: hh = 0 }) {
    const tempId = 'tmp' + Math.random().toString(36).slice(2);
    const replyTo = replyingTo;
    cancelReply();
    pending.push({ id: tempId, senderId: me.uid, text, image, w, h: hh, replyTo, createdAt: new Date(), pending: true });
    renderMessages(true);
    try {
      // 첫 메시지를 연달아 보낼 때 대화방을 두 번 만들지 않도록 기다림
      if (creating) await creating;
      const isCreate = !conv && !created;
      let doneCreate = () => {};
      if (isCreate) creating = new Promise((r) => { doneCreate = r; });
      try {
        await commitSend(isCreate, { text, image, w, h: hh, replyTo });
        if (isCreate) created = true;
      } finally {
        if (isCreate) { creating = null; doneCreate(); }
      }
    } finally {
      pending = pending.filter((p) => p.id !== tempId);
      renderMessages();
    }
  }

  async function commitSend(isCreate, { text, image, w, h: hh, replyTo }) {
    {
      const now = serverTimestamp();
      const lastMessage = { text: image ? '' : text.slice(0, 200), image: !!image, senderId: me.uid, at: now, system: false };
      const b = writeBatch(db);
      if (isCreate) {
        if (!dmOtherUid) throw new Error('잘못된 대화');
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
      if (replyTo) msg.replyTo = replyTo;
      b.set(doc(collection(convRef, 'messages')), msg);
      await b.commit();
      notifyServer({ type: 'message', convId: cid }); // 상대방 폰으로 알림
    }
  }

  // 내 말풍선 꾹 누르기 → 복사 / 나에게서만 삭제 / 모두에게서 삭제
  // 말풍선 꾹 누르기 → 공감(이모지) + 메뉴 / 두 번 톡톡 → ❤️
  function enableBubbleActions(bubble, m, mine) {
    bubble.classList.add('msg-actions');
    let timer = null, sx = 0, sy = 0, longPressed = false, lastTap = 0;
    const cancel = () => { clearTimeout(timer); timer = null; bubble.classList.remove('pressing'); };
    bubble.addEventListener('pointerdown', (e) => {
      if (e.button > 0) return;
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
    const dir = mine ? -1 : 1;
    let swipe = null; // null: 아직 모름, true: 답장 스와이프 중, false: 아님
    let sdx = 0;
    const row = () => bubble.closest('.msg');
    let arrow = null;
    bubble.addEventListener('pointermove', (e) => {
      const mx = e.clientX - sx, my = e.clientY - sy;
      if (timer && Math.hypot(mx, my) > 8) cancel();
      if (swipe === null && Math.hypot(mx, my) > 8) {
        swipe = Math.sign(mx) === dir && Math.abs(mx) > Math.abs(my) * 1.2;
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
      if (!swipe) { swipe = null; return; }
      e?.stopPropagation?.();
      const col = bubble.closest('.col');
      if (col) { col.style.transition = 'transform .25s cubic-bezier(.2,.8,.3,1)'; col.style.transform = ''; }
      if (Math.abs(sdx) >= 56) startReply(m);
      arrow?.remove(); arrow = null;
      swipe = null; sdx = 0;
    };
    bubble.addEventListener('pointerup', endSwipe);
    bubble.addEventListener('pointercancel', endSwipe);
    bubble.addEventListener('pointerdown', () => { swipe = null; sdx = 0; });
    bubble.addEventListener('pointerup', () => {
      const wasTap = !!timer;
      cancel();
      if (!wasTap || longPressed) return;
      const now = Date.now();
      if (now - lastTap < 300) { // 두 번 톡톡 → ❤️
        lastTap = 0;
        if (m.image && !(m.reactions || {})[me.uid]) { /* 사진은 한 번 탭이 크게 보기라 두 번 탭도 하트 */ }
        setReaction(m, '❤️', true);
        popHeart(bubble);
      } else lastTap = now;
    });
    ['pointercancel', 'pointerleave'].forEach((t) => bubble.addEventListener(t, cancel));
    bubble.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  function popHeart(bubble) {
    const r = bubble.getBoundingClientRect();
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
    const rect = { left: r0.left + (r0.width - bw) / 2, top: r0.top + (r0.height - bh) / 2, width: bw, height: bh };
    rect.right = rect.left + bw; rect.bottom = rect.top + bh;
    const overlay = h('div', { class: 'ctx-overlay' });
    const close = () => {
      overlay.classList.remove('show');
      overlay.classList.add('hide');
      setTimeout(() => overlay.remove(), 180);
    };
    overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });

    const clone = bubbleEl.cloneNode(true);
    clone.classList.remove('pressing');
    clone.classList.add('ctx-bubble');
    if (mine) clone.classList.add('ctx-mine');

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
      unsend: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-3"/></svg>',
    };
    const item = (label, iconKey, cls, fn) => h('button', { class: 'ctx-item ' + cls, onclick: async () => { close(); await fn(); } },
      h('span', {}, label), h('span', { class: 'ctx-ic', html: ICONS[iconKey] }));
    const items = [];
    items.push(item('답장', 'reply', '', () => startReply(m)));
    const isPinned = (conv?.pins || []).some((p2) => p2.id === m.id);
    if (conv) items.push(item(isPinned ? '고정 해제' : '고정', 'pin', '', () => togglePin(m, isPinned)));
    if (m.text) items.push(item('복사', 'copy', '', async () => {
      try { await navigator.clipboard.writeText(m.text); toast('복사했어요'); } catch { toast('복사하지 못했어요'); }
    }));
    if (mine) {
      items.push(item('나에게서만 삭제', 'hide', '', () => hideMessageForMe(m)));
      items.push(item('모두에게서 삭제', 'unsend', 'danger', () => unsendMessage(m)));
    }
    const menu = items.length ? h('div', { class: 'ctx-menu' }, ...items) : null;

    overlay.append(bar, clone);
    if (menu) overlay.append(menu);
    document.body.append(overlay);

    // 위치 계산: [공감 막대] - [말풍선] - [메뉴] 묶음이 화면 안에 들어오도록 위아래로 살짝 옮김
    const GAP = 8;
    const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const vw = window.innerWidth;
    const barH = bar.offsetHeight || 50;
    const barW = bar.offsetWidth || 300;
    const MENU_W = 230;
    const menuH = menu ? menu.offsetHeight : 0;
    const bubbleH = Math.min(rect.height, vh * 0.45);
    const total = barH + GAP + bubbleH + (menu ? GAP + menuH : 0);
    let top = rect.top - barH - GAP;
    top = Math.max(12, Math.min(vh - 16 - total, top));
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
    const target = rt.senderId === me.uid ? '나' : displayName(members.get(rt.senderId));
    const label = mine ? `${target}에게 답장` : `${displayName(members.get(m.senderId))}님이 ${rt.senderId === m.senderId ? '자신' : target}에게 답장`;
    return h('button', { class: 'reply-quote', onclick: () => scrollToMessage(rt.id) },
      h('div', { class: 'rq-label' }, '↩ ', label),
      h('div', { class: 'rq-text' }, rt.image ? '📷 사진' : (rt.text || '삭제된 메시지')));
  }

  function scrollToMessage(id) {
    const el = msgBox.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
    if (!el) { toast('예전 메시지라 여기서는 찾을 수 없어요'); return; }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
  }

  // 메시지 고정 (인스타그램처럼 최대 3개, 대화방 위쪽 막대에 표시)
  async function togglePin(m, isPinned) {
    const pins = (conv?.pins || []).filter((p2) => p2.id !== m.id);
    let text;
    if (!isPinned) {
      if (pins.length >= 3) { toast('메시지는 최대 3개까지 고정할 수 있어요. 하나를 먼저 해제해 주세요.', 3500); return; }
      pins.push({ id: m.id, senderId: m.senderId, text: m.image ? '' : String(m.text || '').slice(0, 100), image: !!m.image, by: me.uid });
      text = `${displayName(me)}님이 메시지를 고정했어요`;
    } else {
      text = `${displayName(me)}님이 메시지 고정을 해제했어요`;
    }
    try {
      const now = serverTimestamp();
      const b = writeBatch(db);
      b.set(doc(collection(convRef, 'messages')), { senderId: me.uid, text, system: true, createdAt: now });
      b.update(convRef, { pins, updatedAt: now, lastMessage: { text, senderId: me.uid, at: now, system: true, image: false } });
      await b.commit();
      toast(isPinned ? '고정을 해제했어요' : '메시지를 고정했어요');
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
      h('div', { class: 'pin-label' }, '📌 고정된 메시지', pins.length > 1 ? ` ${pins.length - pinIndex}/${pins.length}` : ''),
      h('div', { class: 'pin-text' }, p2.image ? '📷 사진' : p2.text)),
      h('button', { class: 'pin-x', 'aria-label': '고정 해제', onclick: () => {
        if (confirm('이 메시지의 고정을 해제할까요?')) togglePin({ id: p2.id }, true);
      } }, '✕'));
  }

  async function hideMessageForMe(m) {
    try {
      await updateDoc(doc(convRef, 'messages', m.id), { hiddenFor: arrayUnion(me.uid) });
      toast('나에게서 삭제했어요');
    } catch (e) { console.error(e); toast(authErrorText(e)); }
  }

  async function unsendMessage(m) {
    if (!confirm('이 메시지를 모두에게서 삭제할까요? 상대방 화면에서도 사라져요.')) return;
    try {
      const b = writeBatch(db);
      b.delete(doc(convRef, 'messages', m.id));
      // 지운 게 마지막 메시지면, 메시지함 미리보기를 바로 전 메시지로 바꿈
      const visible = msgs.filter((x) => x.id !== m.id);
      const isLast = msgs.length && msgs[msgs.length - 1].id === m.id;
      if (isLast && conv) {
        const prev = visible[visible.length - 1];
        const lastMessage = prev
          ? { text: prev.system ? prev.text : (prev.image ? '' : String(prev.text || '').slice(0, 200)), image: !!prev.image, senderId: prev.senderId, at: prev.createdAt, system: !!prev.system }
          : { text: '메시지를 삭제했어요', image: false, senderId: me.uid, at: serverTimestamp(), system: true };
        b.update(convRef, { lastMessage });
      }
      await b.commit();
      toast('모두에게서 삭제했어요');
    } catch (e) { console.error(e); toast(authErrorText(e)); }
  }

  function startMessages() {
    if (unsubMsgs) return;
    unsubMsgs = onSnapshot(
      query(collection(convRef, 'messages'), orderBy('createdAt'), limitToLast(150)),
      (s) => {
        msgs = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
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
      },
      (e) => console.error('메시지', e),
    );
  }

  function markRead() {
    if (!conv || document.hidden || isRequestForMe(conv)) return;
    const last = msgs[msgs.length - 1];
    if (!last || last.senderId === me.uid) return;
    if (ms(last.createdAt) <= ms(conv.lastRead?.[me.uid])) return;
    updateDoc(convRef, { [`lastRead.${me.uid}`]: serverTimestamp() }).catch(() => {});
  }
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
    if (isGroup) title = conv.name?.trim() || others.map(displayName).join(', ') || '그룹';
    else title = displayName(others[0]);
    const sub = isGroup ? `${conv.members.length}명` : (others[0]?.username || '');
    const clickable = h('button', {
      class: 'header-user', style: 'text-align:left',
      onclick: () => (isGroup ? go(`#/c/${cid}/info`) : others[0] && go(`#/u/${others[0].uid}`)),
    },
    isGroup ? groupAvatar(others.slice(0, 2), 34) : avatar(others[0], 34),
    h('div', { class: 'names' }, h('div', { class: 'n1' }, title), h('div', { class: 'n2' }, sub)));
    headerSlot.replaceChildren(header({
      back: '#/', titleEl: clickable,
      right: isGroup
        ? h('button', { class: 'icon-btn', 'aria-label': '정보', onclick: () => go(`#/c/${cid}/info`) }, icon('info'))
        : (others[0] && !others[0].missing && !myBlocks.has(others[0].uid) && !dmBlockedMe
          ? h('div', { style: 'display:flex' },
            h('button', { class: 'icon-btn', 'aria-label': '음성 통화', onclick: () => startCall(others[0].uid, false) }, icon('phone')),
            h('button', { class: 'icon-btn', 'aria-label': '영상 통화', onclick: () => startCall(others[0].uid, true) }, icon('video')))
          : null),
    }));
  }

  function renderFooter() {
    if (conv && isRequestForMe(conv)) {
      const other = members.get(conv.members.find((u) => u !== me.uid));
      footer.replaceChildren(h('div', { class: 'request-bar' },
        h('p', {}, `${displayName(other)}님이 메시지를 보내고 싶어해요. 수락하면 상대방이 내가 메시지를 읽었는지 알 수 있어요.`),
        h('div', { class: 'btns' },
          h('button', { class: 'btn danger', onclick: async () => {
            if (!confirm('이 요청을 삭제할까요?')) return;
            await deleteDoc(convRef).catch((e) => toast(authErrorText(e)));
            go('#/requests', { replace: true });
          } }, '삭제'),
          h('button', { class: 'btn primary', onclick: () => updateDoc(convRef, { requestFor: arrayRemove(me.uid) }).catch((e) => toast(authErrorText(e))) }, '수락'),
        )));
      return;
    }
    const dmPartner = conv && !conv.isGroup ? members.get(conv.members.find((u) => u !== me.uid)) : null;
    if (dmPartner && dmPartner.missing) {
      footer.replaceChildren(h('div', { class: 'request-bar' }, h('p', { style: 'margin:0' }, '탈퇴한 사용자와의 대화예요. 메시지를 보낼 수 없어요.')));
      return;
    }
    const partnerUid = dmPartner?.uid || dmOtherUid;
    if (partnerUid && myBlocks.has(partnerUid)) {
      footer.replaceChildren(h('div', { class: 'request-bar' },
        h('p', {}, '차단한 사용자예요. 차단을 해제하면 다시 메시지를 주고받을 수 있어요.'),
        h('div', { class: 'btns' }, h('button', { class: 'btn primary', onclick: async () => { await unblockUser(partnerUid); renderHeader(); renderFooter(); } }, '차단 해제'))));
      return;
    }
    if (partnerUid && dmBlockedMe) {
      footer.replaceChildren(h('div', { class: 'request-bar' }, h('p', { style: 'margin:0' }, '이 사용자에게는 메시지를 보낼 수 없어요.')));
      return;
    }
    const waiting = conv && !conv.isGroup && (conv.requestFor || []).length > 0;
    composerNote.textContent = waiting ? '상대방이 요청을 수락하기 전이에요. 메시지는 상대방의 요청함으로 가요.' : '';
    composerNote.style.display = waiting ? '' : 'none';
    if (!footer.contains(composer)) footer.replaceChildren(composer);
  }

  function renderMessages(forceBottom = false) {
    const nearBottom = distFromBottom < 120;
    const prevTop = msgBox.scrollTop;
    const all = [...msgs.filter((m) => !(m.hiddenFor || []).includes(me.uid)), ...pending]; // 나에게서 삭제한 건 숨김
    const frag = document.createDocumentFragment();
    const others = [...members.values()].filter((u) => u.uid !== me.uid);
    const isGroup = !!conv?.isGroup;

    // 대화 시작 소개
    if (all.length < 150) {
      const intro = h('div', { class: 'chat-intro' });
      if (isGroup) {
        intro.append(h('div', { style: 'display:flex;justify-content:center' }, groupAvatar(others.slice(0, 2), 80)),
          h('div', { class: 'n1' }, conv.name?.trim() || '그룹 채팅'),
          h('div', { class: 'n2' }, others.map((u) => u.username).join(', ')));
      } else if (others[0]) {
        intro.append(h('div', { style: 'display:flex;justify-content:center' }, avatar(others[0], 80)),
          h('div', { class: 'n1' }, displayName(others[0])),
          h('div', { class: 'n2' }, others[0].username),
          h('div', { style: 'margin-top:12px' }, h('a', { class: 'btn sm', href: `#/u/${others[0].uid}` }, '프로필 보기')));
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
      const t = ms(m.createdAt);
      if (t - prevTime > 60 * 60 * 1000) { frag.append(h('div', { class: 'time-sep' }, timeLabel(m.createdAt))); prevSender = null; }
      if (!unreadMarked && unreadCount && m.senderId !== me.uid && !m.system && t > unreadSince) {
        unreadMarked = true;
        frag.append(h('div', { class: 'unread-divider' }, h('span', {}, `여기서부터 안 읽은 메시지 ${unreadCount}개`)));
        prevSender = null;
      }
      prevTime = t;
      if (m.system) { frag.append(h('div', { class: 'system' }, m.text)); prevSender = null; return; }

      const mine = m.senderId === me.uid;
      const next = all[i + 1];
      const lastOfRun = !next || next.senderId !== m.senderId || next.system || (ms(next.createdAt) - t > 60 * 60 * 1000);
      const firstOfRun = prevSender !== m.senderId;
      const sender = members.get(m.senderId);

      const bubble = m.image
        ? h('div', { class: 'bubble img' }, h('img', {
          src: m.image, alt: '사진', loading: 'lazy',
          style: m.w ? `aspect-ratio:${m.w}/${m.h}` : null,
          onclick: () => showLightbox(m.image),
        }))
        : h('div', { class: 'bubble' }, m.text);
      if (!m.pending && !m.system) enableBubbleActions(bubble, m, mine);

      const col = h('div', { class: 'col' },
        !mine && isGroup && firstOfRun ? h('div', { class: 'sender' }, sender ? displayName(sender) : '') : null,
        m.replyTo ? replyQuote(m, mine) : null,
        bubble,
        reactionPill(m));
      const row = h('div', { class: 'msg' + (mine ? ' me' : '') + (firstOfRun || m.replyTo ? ' gap-top' : '') + (m.pending ? ' sending' : '') });
      row.dataset.id = m.id;
      if (!mine) row.append(h('div', { class: 'av-slot' }, lastOfRun ? avatar(sender, 28) : null));
      row.append(col);
      // 왼쪽으로 밀면 보이는 보낸 시간
      row.append(h('div', { class: 'msg-time' }, new Date(ms(m.createdAt) || Date.now()).toLocaleTimeString('ko-KR', { hour: 'numeric', minute: '2-digit' })));
      frag.append(row);

      if (i === myLastIdx && conv && !m.pending) {
        const readers = conv.members.filter((u) => u !== me.uid && ms(conv.lastRead?.[u]) >= t);
        receiptEl = h('div', { class: 'receipt' });
        if (!isGroup) {
          receiptInfo = readers.length
            ? { kind: 'read', at: ms(conv.lastRead[readers[0]]) }
            : { kind: 'sent', at: t };
        } else if (readers.length) {
          receiptInfo = { kind: 'group', text: readers.length === conv.members.length - 1 ? '모두 읽음' : `${readers.length}명 읽음` };
        } else {
          receiptInfo = { kind: 'sent', at: t };
        }
        updateReceipt();
        frag.append(receiptEl);
      }
      prevSender = m.senderId;
    });

    msgBox.replaceChildren(frag);
    // 다시 그려도 스크롤이 맨 위로 튀지 않게: 아래에 있었으면 맨 아래로, 아니면 보던 자리로
    if (forceBottom || nearBottom) scrollToBottom();
    else msgBox.scrollTop = prevTop;
  }

  // 대화 정보 실시간 구독
  unsubs.push(onSnapshot(convRef, async (s) => {
    const first = !convLoaded;
    convLoaded = true;
    conv = s.exists() ? { id: cid, ...s.data({ serverTimestamps: 'estimate' }) } : null;
    if (unreadSince === null && conv) unreadSince = ms(conv.lastRead?.[me.uid]); // 읽음 처리 전에 한 번만
    if (!conv && !dmOtherUid) {
      headerSlot.replaceChildren(header({ back: '#/', title: '대화' }));
      msgBox.replaceChildren(h('div', { class: 'empty' }, '대화를 찾을 수 없어요.'));
      footer.replaceChildren();
      return;
    }
    const memberKey = (conv?.members || []).join();
    if (first || memberKey !== renderHeader.lastKey) {
      await loadMembers();
      renderHeader.lastKey = memberKey;
    }
    renderHeader();
    renderPinBar();
    renderFooter();
    if (conv) startMessages();
    renderMessages(first);
    markRead();
  }, (e) => {
    console.error(e);
    headerSlot.replaceChildren(header({ back: '#/', title: '대화' }));
    msgBox.replaceChildren(h('div', { class: 'empty' }, '이 대화를 볼 수 없어요.'));
    footer.replaceChildren();
  }));

  return () => { unsubs.forEach((u) => u()); if (unsubMsgs) unsubMsgs(); clearInterval(receiptTimer); };
}

// ---------------------------------------------------------------------
//  ④ 그룹 정보
// ---------------------------------------------------------------------
function viewChatInfo(cid) {
  setTabs(null);
  const convRef = doc(db, 'conversations', cid);
  const body = h('div', { class: 'scroll' });
  mount(h('div', { class: 'screen' }, header({ back: `#/c/${cid}`, title: '정보' }), body));

  async function systemMsg(b, text) {
    const now = serverTimestamp();
    b.set(doc(collection(convRef, 'messages')), { senderId: me.uid, text, system: true, createdAt: now });
    return { updatedAt: now, lastMessage: { text, senderId: me.uid, at: now, system: true, image: false } };
  }

  const unsub = onSnapshot(convRef, async (s) => {
    if (!s.exists()) { body.replaceChildren(h('div', { class: 'empty' }, '대화를 찾을 수 없어요.')); return; }
    const conv = { id: cid, ...s.data() };
    if (!conv.isGroup) { go(`#/c/${cid}`, { replace: true }); return; }
    const users = await getUsers(conv.members);
    const nameIn = h('input', { class: 'field', value: conv.name || '', placeholder: '그룹 이름', maxlength: '40' });
    const saveBtn = h('button', { class: 'btn sm primary', onclick: async () => {
      const name = nameIn.value.trim().slice(0, 40);
      if (name === (conv.name || '')) return;
      const b = writeBatch(db);
      const extra = await systemMsg(b, name ? `${displayName(me)}님이 그룹 이름을 "${name}"(으)로 바꿨어요` : `${displayName(me)}님이 그룹 이름을 지웠어요`);
      b.update(convRef, { name, ...extra });
      await b.commit().then(() => toast('저장했어요')).catch((e) => toast(authErrorText(e)));
    } }, '저장');

    body.replaceChildren(
      h('div', { class: 'form' },
        h('div', { class: 'label' }, '그룹 이름'),
        h('div', { style: 'display:flex;gap:8px;align-items:center' }, nameIn, saveBtn)),
      h('div', { class: 'section-title' }, `멤버 ${users.length}명`),
      ...users.map((u) => h('a', { class: 'row', href: `#/u/${u.uid}` }, avatar(u, 44),
        h('div', { class: 'main' }, h('div', { class: 'l1' }, displayName(u) + (u.uid === me.uid ? ' (나)' : '')), h('div', { class: 'l2' }, u.username)))),
      h('div', { style: 'padding:16px;display:flex;flex-direction:column;gap:8px' },
        h('button', { class: 'btn block', onclick: () => {
          if (viewCleanup) { viewCleanup(); }
          viewCleanup = null;
          mount(userPicker({
            title: '사람 추가', back: `#/c/${cid}/info`, actionLabel: '추가', exclude: conv.members, allowGroupName: false,
            onDone: async (added) => {
              const b = writeBatch(db);
              const extra = await systemMsg(b, `${displayName(me)}님이 ${added.map(displayName).join(', ')}님을 초대했어요`);
              b.update(convRef, { members: arrayUnion(...added.map((u) => u.uid)), ...extra });
              await b.commit();
              go(`#/c/${cid}`, { replace: true });
            },
          }));
        } }, '사람 추가'),
        h('button', { class: 'btn block danger', onclick: async () => {
          if (!confirm('채팅방에서 나갈까요?')) return;
          try {
            const b1 = writeBatch(db);
            const extra = await systemMsg(b1, `${displayName(me)}님이 나갔어요`);
            b1.update(convRef, extra);
            await b1.commit();
            await updateDoc(convRef, { members: arrayRemove(me.uid) });
            go(HOME);
          } catch (e) { toast(authErrorText(e)); }
        } }, '채팅방 나가기'),
      ),
    );
  }, () => body.replaceChildren(h('div', { class: 'empty' }, '이 대화를 볼 수 없어요.')));
  return unsub;
}

// ---------------------------------------------------------------------
//  ⑤ 검색
// ---------------------------------------------------------------------
function viewSearch() {
  setTabs('search');
  const input = h('input', { class: 'field', placeholder: '아이디 검색', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', type: 'search' });
  const list = h('div', { class: 'scroll' });
  mount(h('div', { class: 'screen' },
    h('div', { class: 'header' }, h('div', { class: 'search-box' }, input)),
    list));
  enablePullToRefresh(list);
  let timer;
  const render = (users, q) => {
    list.replaceChildren();
    if (!q) { renderRecentSearches(list, (u) => `#/u/${u.uid}`, () => render([], '')); return; }
    if (!users.length) { list.append(h('div', { class: 'empty' }, '검색 결과가 없어요.')); return; }
    users.forEach((u) => list.append(h('a', { class: 'row', href: `#/u/${u.uid}`, onclick: () => addRecentSearch(u.uid) }, avatar(u, 44),
      h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || '')))));
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    const q = input.value.trim();
    lastSearch = q;
    timer = setTimeout(async () => { render(q ? await searchUsers(q) : [], q); }, 250);
  });
  if (lastSearch) {
    input.value = lastSearch;
    searchUsers(lastSearch).then((u) => render(u, lastSearch)).catch(() => render([], lastSearch));
  } else {
    render([], '');
  }
  if (!justRefreshed) setTimeout(() => input.focus(), 50);
  return () => clearTimeout(timer);
}

// ---------------------------------------------------------------------
//  ⑥ 알림 (팔로우 요청)
// ---------------------------------------------------------------------
function viewActivity() {
  setTabs('activity');
  const list = h('div', { class: 'scroll' });
  mount(h('div', { class: 'screen' }, header({ title: '알림', big: true }), list));
  enablePullToRefresh(list);
  // 이 화면을 열기 전까지 안 본 알림은 강조 표시
  const prevSeen = getActivitySeen();
  setActivitySeen();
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
      const b = h('button', { class: 'btn sm' }, '팔로잉');
      b.onclick = busy(b, async () => { if (confirm('팔로우를 취소할까요?')) await unfollowUser(uid); else b.disabled = false; });
      return b;
    }
    if (state === 'pending') {
      const b = h('button', { class: 'btn sm' }, '요청됨');
      b.onclick = busy(b, async () => { if (confirm('팔로우 요청을 취소할까요?')) await unfollowUser(uid); else b.disabled = false; });
      return b;
    }
    const b = h('button', { class: 'btn sm primary' }, '맞팔로우');
    b.onclick = busy(b, () => followUser(uid));
    return b;
  }

  let renderId = 0;
  return watchConvs(async () => {
    const myRender = ++renderId;
    setActivitySeen(); // 이 화면을 보고 있는 동안 들어온 알림도 본 걸로 처리
    updateBadges();
    const reqs = followReqs.slice();
    const recent = followers.slice(0, 50);
    const [reqUsers, recentUsers] = await Promise.all([
      getUsers(reqs.map((r) => r.follower)),
      getUsers(recent.map((r) => r.follower)),
    ]);
    if (myRender !== renderId) return; // 더 최신 화면이 이미 그려짐
    list.replaceChildren();

    if (pendingQuestions) {
      list.append(h('a', { class: 'row qna-alert', href: '#/u/me/qna' },
        h('div', { class: 'qna-alert-ic' }, 'Q'),
        h('div', { class: 'main' }, h('div', { class: 'l1' }, h('b', {}, `답변을 기다리는 질문 ${pendingQuestions >= 50 ? '50+' : pendingQuestions}개`)),
          h('div', { class: 'l2' }, '눌러서 답변하거나 삭제할 수 있어요')),
        h('div', { class: 'dot' })));
    }
    if (!reqs.length && !recent.length && !pendingQuestions) {
      list.append(h('div', { class: 'empty' }, h('div', { class: 'big' }, '아직 알림이 없어요'),
        '누가 나를 팔로우하면 여기에 표시돼요.'));
      return;
    }

    if (reqs.length) {
      list.append(h('div', { class: 'section-title' }, '팔로우 요청'));
      reqs.forEach((r, i) => {
        const u = reqUsers[i];
        const ref = doc(db, 'follows', r.id);
        list.append(h('div', { class: 'row' + (followTime(r) > prevSeen ? ' unread' : '') },
          userLink(u,
            h('div', { class: 'l1' }, h('b', {}, u.username), '님이 팔로우를 요청했어요'),
            h('div', { class: 'l2' }, `${displayName(u)} · ${timeAgo(r.createdAt)}`)),
          h('button', { class: 'btn sm primary', onclick: () => updateDoc(ref, { status: 'accepted', acceptedAt: serverTimestamp() }).catch((e) => toast(authErrorText(e))) }, '확인'),
          h('button', { class: 'btn sm', onclick: () => deleteDoc(ref).catch((e) => toast(authErrorText(e))) }, '삭제')));
      });
    }

    if (recent.length) {
      list.append(h('div', { class: 'section-title' }, '최근 활동'));
      recent.forEach((f, i) => {
        const u = recentUsers[i];
        const isNew = followTime(f) > prevSeen;
        list.append(h('div', { class: 'row' + (isNew ? ' unread' : '') },
          userLink(u,
            h('div', { class: 'l1', style: 'white-space:normal' }, h('b', {}, u.username), '님이 회원님을 팔로우하기 시작했어요. ',
              h('span', { style: 'color:var(--fg2);font-weight:400' }, timeAgo(followTime(f))))),
          isNew ? h('div', { class: 'dot' }) : null,
          followBackBtn(u.uid)));
      });
    }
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
  mount(h('div', { class: 'screen' }, headerSlot, body));
  enablePullToRefresh(body);
  const unsubs = [];
  let user = null;
  let followState = null; // null | 'pending' | 'accepted'
  let counts = { followers: '-', following: '-' };
  let destroyed = false;
  let wall = null; // 담벼락 (한 번만 만들고 다시 그릴 때 재사용)
  let tabs = null;  // 담벼락 | Q&A 탭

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
        ? h('div', { class: 'title big center' }, h('button', { class: 'acc-switch', onclick: openAccountSheet, 'aria-label': '계정 전환' },
          user.username, user.isPrivate ? h('span', { html: ICON.lock, style: 'display:inline-block;width:16px;height:16px;margin-left:6px;vertical-align:-1px' }) : null,
          h('span', { class: 'acc-caret' }, '⌄')))
        : h('div', { class: 'title' }, user.username, user.isPrivate ? h('span', { html: ICON.lock, style: 'display:inline-block;width:16px;height:16px;margin-left:6px;vertical-align:-1px' }) : null),
      right: isMe ? h('button', { class: 'icon-btn', 'aria-label': '설정', onclick: () => go('#/edit') }, icon('settings'))
        : h('button', { class: 'icon-btn', 'aria-label': '더 보기', style: 'font-size:22px', onclick: () => openProfileMenu(user, () => render()) }, '⋯'),
    }));
    // 차단 상태: 내가 차단했거나, 상대가 나를 차단했으면 내용 대신 안내
    if (!isMe && (myBlocks.has(uid) || blockedMe)) {
      const iBlocked = myBlocks.has(uid);
      body.replaceChildren(
        h('div', { class: 'profile-top' }, avatar(iBlocked ? user : null, 86),
          h('div', { class: 'stats' }, h('div', {}, h('div', { class: 'num' }, '-'), h('div', { class: 'lbl' }, '팔로워')), h('div', {}, h('div', { class: 'num' }, '-'), h('div', { class: 'lbl' }, '팔로잉')))),
        h('div', { class: 'profile-info' }, h('div', { class: 'name' }, iBlocked ? (user.displayName || user.username) : user.username)),
        h('div', { class: 'locked' }, h('span', { html: ICON.lock, style: 'display:block' }),
          h('div', { style: 'font-weight:700;color:var(--fg)' }, iBlocked ? '차단한 계정이에요' : '이 계정의 프로필을 볼 수 없어요'),
          iBlocked ? h('div', {}, '차단을 해제하면 다시 팔로우하고 메시지를 보낼 수 있어요.') : null,
          iBlocked ? h('button', { class: 'btn primary', style: 'margin-top:14px', onclick: async () => { await unblockUser(uid); render(); } }, '차단 해제') : null));
      return;
    }
    const canSee = isMe || !user.isPrivate || followState === 'accepted';
    const stat = (n, label, kind) => h('button', { disabled: !canSee, onclick: () => go(`#/u/${uid}/${kind}`) },
      h('div', { class: 'num' }, String(n)), h('div', { class: 'lbl' }, label));

    let actions;
    if (isMe) {
      actions = [h('button', { class: 'btn', onclick: () => go('#/edit') }, '프로필 편집')];
    } else {
      const followBtn = followState === 'accepted'
        ? h('button', { class: 'btn', onclick: () => unfollow('팔로우를 취소할까요?') }, '팔로잉')
        : followState === 'pending'
          ? h('button', { class: 'btn', onclick: () => unfollow('팔로우 요청을 취소할까요?') }, '요청됨')
          : h('button', { class: 'btn primary', onclick: follow }, '팔로우');
      actions = [followBtn, h('button', { class: 'btn', onclick: () => go(`#/c/${dmId(me.uid, uid)}`) }, '메시지')];
    }

    body.replaceChildren(...[
      h('div', { class: 'profile-top' }, attachProfileStory(enableAvatarPeek(avatar(user, 86), user), user),
        h('div', { class: 'stats' }, stat(counts.followers, '팔로워', 'followers'), stat(counts.following, '팔로잉', 'following'))),
      h('div', { class: 'profile-info' },
        h('div', { class: 'name-row' },
          h('div', { class: 'name' }, user.displayName || user.username),
          !isMe && canSee ? h('button', { class: 'ask-btn', onclick: () => openAskSheet(user, () => tabs?.show('qna')) }, '질문하기') : null),
        user.bio ? h('div', { class: 'bio' }, user.bio) : null),
      h('div', { class: 'profile-actions' }, actions),
      !canSee ? h('div', { class: 'locked' }, h('span', { html: ICON.lock, style: 'display:block' }),
        h('div', { style: 'font-weight:700;color:var(--fg)' }, '비공개 계정이에요'),
        h('div', {}, '팔로우하면 팔로워와 팔로잉 목록을 볼 수 있어요.')) : null,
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
    if (u.missing) { body.replaceChildren(h('div', { class: 'empty' }, '사용자를 찾을 수 없어요.')); headerSlot.replaceChildren(header({ back: true, title: '' })); return; }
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

function viewFollowList(param, kind) {
  const uid = param === 'me' ? me.uid : param;
  setTabs(null);
  const list = h('div', { class: 'scroll' }, h('div', { class: 'splash', style: 'padding:40px' }, h('div', { class: 'spinner' })));
  mount(h('div', { class: 'screen' }, header({ back: true, title: kind === 'followers' ? '팔로워' : '팔로잉' }), list));
  (async () => {
    const field = kind === 'followers' ? 'followee' : 'follower';
    const other = kind === 'followers' ? 'follower' : 'followee';
    const s = await getDocs(query(collection(db, 'follows'), where(field, '==', uid), where('status', '==', 'accepted'), limit(200)));
    const users = await getUsers(s.docs.map((d) => d.data()[other]));
    list.replaceChildren();
    if (!users.length) { list.append(h('div', { class: 'empty' }, '아직 아무도 없어요.')); return; }
    const isMine = uid === me.uid;
    users.forEach((u) => {
      const row = h('div', { class: 'row' },
        h('a', { href: `#/u/${u.uid}`, style: 'display:flex;gap:12px;align-items:center;flex:1;min-width:0' }, avatar(u, 44),
          h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || ''))));
      if (isMine && kind === 'followers') {
        row.append(h('button', { class: 'btn sm', onclick: async () => {
          if (!confirm(`${u.username}님을 팔로워에서 삭제할까요?`)) return;
          await deleteDoc(doc(db, 'follows', `${u.uid}_${me.uid}`)).then(() => row.remove()).catch((e) => toast(authErrorText(e)));
        } }, '삭제'));
      }
      list.append(row);
    });
  })().catch((e) => { console.error(e); list.replaceChildren(h('div', { class: 'empty' }, '목록을 볼 수 없어요.')); });
}

// ---------------------------------------------------------------------
//  ⑧ 프로필 편집 / 설정
// ---------------------------------------------------------------------
function viewEdit() {
  setTabs(null);
  let photo = me.photo || '';
  const avSlot = h('div', {});
  const renderAv = () => avSlot.replaceChildren(avatar({ ...me, photo }, 86));
  renderAv();
  const nameIn = h('input', { class: 'field', value: me.displayName || '', maxlength: '30' });
  const bioIn = h('textarea', { class: 'field', rows: '3', maxlength: '150' });
  bioIn.value = me.bio || '';
  const priv = h('input', { type: 'checkbox', class: 'switch-input', checked: !!me.isPrivate });
  const saveBtn = h('button', { class: 'btn primary sm' }, '완료');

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
    ? '아이디는 2주에 한 번 바꿀 수 있어요. 바꾸면 새 아이디로 로그인해요 (비밀번호는 그대로).'
    : `아이디는 2주에 한 번 바꿀 수 있어요. 다음 변경 가능: ${new Date(nextChangeAt).toLocaleString('ko-KR', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  userHint.textContent = baseHint;
  let checkTimer;
  userIn.addEventListener('input', () => {
    userIn.value = userIn.value.toLowerCase().replace(/\s/g, '');
    const v = userIn.value;
    clearTimeout(checkTimer);
    userHint.style.color = '';
    if (v === me.username) { userHint.textContent = baseHint; return; }
    if (!USERNAME_RE.test(v)) { userHint.textContent = '영문 소문자, 숫자, 마침표(.), 밑줄(_)로 3~20자예요.'; userHint.style.color = 'var(--danger)'; return; }
    userHint.textContent = '확인 중...';
    checkTimer = setTimeout(async () => {
      const taken = (await getDoc(doc(db, 'usernames', v)).catch(() => null))?.exists();
      if (userIn.value !== v) return;
      userHint.textContent = taken ? '이미 있는 아이디예요.' : '사용할 수 있는 아이디예요.';
      userHint.style.color = taken ? 'var(--danger)' : 'var(--accent)';
    }, 350);
  });

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    try {
      const wasPrivate = !!me.isPrivate;
      const data = { displayName: nameIn.value.trim().slice(0, 30), bio: bioIn.value.trim().slice(0, 150), photo, isPrivate: priv.checked };
      const newName = userIn.value.trim().toLowerCase();
      if (newName !== me.username) {
        if (!canChange) throw new Error('아직 아이디를 바꿀 수 없어요');
        if (!USERNAME_RE.test(newName)) throw new Error('아이디는 영문 소문자, 숫자, 마침표(.), 밑줄(_)로 3~20자예요');
        if ((await getDoc(doc(db, 'usernames', newName))).exists()) throw new Error('이미 있는 아이디예요');
        if (!confirm(`아이디를 "${newName}"(으)로 바꿀까요?\n다음 변경은 2주 뒤에 할 수 있어요. 앞으로 새 아이디로 로그인해야 해요.`)) { saveBtn.disabled = false; return; }
        const b = writeBatch(db);
        const loginEmail = auth.currentUser.email || '';
        b.set(doc(db, 'usernames', newName), loginEmail.endsWith('@' + ID_DOMAIN) ? { uid: me.uid, email: loginEmail } : { uid: me.uid });
        b.delete(doc(db, 'usernames', me.username));
        b.update(doc(db, 'users', me.uid), { ...data, username: newName, usernameLower: newName, usernameChangedAt: serverTimestamp() });
        await b.commit();
        Object.assign(data, { username: newName, usernameLower: newName, usernameChangedAt: new Date() });
      } else {
        await updateDoc(doc(db, 'users', me.uid), data);
      }
      // 비공개로 바꾸면 이미 올린 스토리도 팔로워 전용으로
      if (!wasPrivate && data.isPrivate) {
        await Promise.all(myStories.filter((st) => st.public).map((st) => updateDoc(doc(db, 'stories', st.id), { public: false }).catch(() => {})));
      }
      // 공개 계정으로 바꾸면 대기 중인 팔로우 요청을 모두 수락 (인스타와 같은 동작)
      if (wasPrivate && !data.isPrivate && followReqs.length) {
        const b = writeBatch(db);
        followReqs.forEach((r) => b.update(doc(db, 'follows', r.id), { status: 'accepted', acceptedAt: serverTimestamp() }));
        await b.commit();
      }
      me = { ...me, ...data };
      userCache.set(me.uid, Promise.resolve(me));
      toast(data.username ? `아이디를 ${data.username}(으)로 바꿨어요` : '저장했어요');
      go('#/u/me');
    } catch (e) { console.error(e); toast(e.code ? authErrorText(e) : e.message, 3500); saveBtn.disabled = false; }
  });

  mount(h('div', { class: 'screen' },
    header({ back: '#/u/me', title: '프로필 편집', right: saveBtn }),
    h('div', { class: 'scroll' }, h('div', { class: 'form' },
      h('div', { class: 'photo-edit' }, avSlot,
        h('div', { style: 'display:flex;gap:16px' },
          h('button', { class: 'link', onclick: async () => {
            const f = await pickImage();
            if (!f) return;
            try { photo = (await compressImage(f, 320, AVATAR_LIMIT, true)).url; renderAv(); }
            catch (e) { toast(e.message); }
          } }, '사진 변경'),
          h('button', { class: 'link', style: 'color:var(--fg2)', onclick: () => { photo = ''; renderAv(); } }, '삭제'))),
      h('div', { class: 'label' }, '아이디'),
      userIn,
      userHint,
      h('div', { class: 'label' }, '이름'), nameIn,
      h('div', { class: 'label' }, '소개'), bioIn,
      h('label', { class: 'toggle-row' },
        h('div', {}, h('div', { class: 't' }, '비공개 계정'),
          h('div', { class: 'd' }, '팔로우를 내가 승인해야 하고, 나를 팔로우하지 않는 사람의 메시지는 요청함으로 가요.')),
        priv),
      pushSettingsRow(),
      passwordSettingsRow(),
      h('a', { class: 'toggle-row', href: '#/blocked' },
        h('div', {}, h('div', { class: 't' }, '차단한 계정'), h('div', { class: 'd' }, '차단한 사람을 보고 차단을 해제할 수 있어요.')),
        h('span', { style: 'color:var(--fg2);font-size:20px' }, '›')),
      h('a', { class: 'toggle-row', href: '#/close-friends' },
        h('div', {}, h('div', { class: 't' }, h('span', { class: 'cf-star' }, '★'), ' 친한 친구'),
          h('div', { class: 'd' }, '친한 친구 스토리를 볼 수 있는 사람을 골라요.')),
        h('span', { style: 'color:var(--fg2);font-size:20px' }, '›')),
      h('div', { style: 'margin-top:28px' },
        h('button', { class: 'btn block danger', onclick: async () => { if (confirm('로그아웃할까요?')) { await disablePush().catch(() => {}); await logoutCurrent(); } } }, '로그아웃'),
        h('button', { class: 'delete-link', onclick: () => go('#/delete-account') }, '계정 탈퇴')),
    )),
  ));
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
      callBtn('hangup', '거절', () => hangup(call), 'red'),
      callBtn(call.video ? 'video' : 'phone', '받기', () => acceptCall(call), 'green'),
    );
    return;
  }
  const audioTrack = call.local?.getAudioTracks()[0];
  const videoTrack = call.local?.getVideoTracks()[0];
  const btns = [
    callBtn(call.muted ? 'micOff' : 'mic', call.muted ? '음소거됨' : '음소거', () => {
      call.muted = !call.muted;
      if (audioTrack) audioTrack.enabled = !call.muted;
      renderCallControls(call);
    }, call.muted ? 'on' : ''),
  ];
  if (call.video) {
    btns.push(callBtn('camOff', call.camOff ? '카메라 켜기' : '카메라 끄기', () => {
      call.camOff = !call.camOff;
      if (videoTrack) videoTrack.enabled = !call.camOff;
      call.ui.root.classList.toggle('cam-off', call.camOff);
      renderCallControls(call);
    }, call.camOff ? 'on' : ''));
    btns.push(callBtn('flip', '전환', () => flipCamera(call)));
  }
  btns.push(callBtn('hangup', '종료', () => hangup(call), 'red'));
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
  if (n === 'NotAllowedError' || n === 'SecurityError') return '마이크·카메라 권한을 허용해 주세요';
  if (n === 'NotFoundError') return '마이크나 카메라를 찾을 수 없어요';
  if (n === 'NotReadableError') return '다른 앱이 마이크·카메라를 쓰고 있어요';
  return '마이크·카메라를 켤 수 없어요';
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
    else if (st === 'failed') hangup(call, '연결할 수 없어요. 와이파이나 데이터 환경 때문일 수 있어요.');
    else if (st === 'disconnected' && call.state === 'connected') setCallStatus(call, '연결이 불안정해요...');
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
      } catch (e) { console.error(e); hangup(call, '연결에 실패했어요'); return; }
    }
    if (d.status === 'accepted') {
      if (call.role === 'caller' && call.state === 'ringing') {
        call.state = 'connecting';
        stopTone();
        call.timers.forEach(clearTimeout);
        setCallStatus(call, '연결 중...');
      }
      if (call.role === 'callee' && call.state === 'ringing' && !call.accepting) {
        finishCall(call, '다른 기기에서 받았어요');
      }
    }
    if (['ended', 'declined', 'missed', 'canceled', 'busy'].includes(d.status)) {
      if (d.status === 'busy') toast(`${displayName(call.other)}님이 다른 통화 중이에요`, 3500);
      const msg = {
        busy: '상대방이 통화 중이에요',
        ended: '통화가 종료됐어요',
        declined: '상대방이 전화를 받을 수 없어요',
        missed: '응답이 없어요',
        canceled: '부재중 전화',
      }[d.status];
      finishCall(call, msg);
    }
  }, () => {}));
}

// ---------- 전화 걸기 ----------
async function startCall(otherUid, video) {
  if (activeCall) { toast('이미 통화 중이에요'); return; }
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) {
    toast('이 브라우저에서는 통화를 할 수 없어요'); return;
  }
  unlockAudio();
  const other = await getUser(otherUid, true);
  const ui = buildCallUI(other, video);
  const call = newCall({ role: 'caller', other, video, ui });
  setCallStatus(call, '준비 중...');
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
    finishCall(call, privateBlock ? '비공개 계정이라 전화할 수 없어요. 팔로우가 수락되면 걸 수 있어요.' : '전화를 걸 수 없어요');
    return;
  }
  if (call.finished) return;
  flushLocalCands(call, 'callerCandidates');
  notifyServer({ type: 'call', callId: call.id }); // 앱이 꺼져 있어도 알림이 가게
  setCallStatus(call, video ? '영상 통화 거는 중...' : '전화 거는 중...');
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
  setCallStatus(call, data.video ? '영상 통화가 왔어요' : '음성 통화가 왔어요');
  renderCallControls(call);
  startTone('ring');
  watchCallDoc(call);
  call.timers.push(setTimeout(() => { if (call.state === 'ringing') finishCall(call, '부재중 전화'); }, RING_TIMEOUT + 5000));
}

async function acceptCall(call) {
  if (call.accepting) return;
  call.accepting = true;
  stopTone();
  unlockAudio();
  setCallStatus(call, '연결 중...');
  call.ui.controls.replaceChildren(callBtn('hangup', '종료', () => hangup(call), 'red'));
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
    finishCall(call, '연결에 실패했어요');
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
  } catch (e) { console.error(e); toast('카메라를 전환할 수 없어요'); }
}

// ---------- 끊기 ----------
function hangup(call, msg) {
  if (call.finished) return;
  let status = 'ended';
  if (call.state === 'ringing') status = call.role === 'caller' ? 'canceled' : 'declined';
  if (call.ref && call.docReady) {
    updateDoc(call.ref, { status, endedAt: serverTimestamp(), endedBy: me.uid }).catch(() => {});
  }
  finishCall(call, msg || (status === 'canceled' ? '전화를 취소했어요' : status === 'declined' ? '전화를 거절했어요' : '통화가 종료됐어요'));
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
  setCallStatus(call, msg || '통화가 종료됐어요');
  setTimeout(() => {
    call.ui.root.classList.add('closing');
    setTimeout(() => call.ui.root.remove(), 250);
  }, 1300);
}

async function logCall(call, connected, duration) {
  const cid = dmId(me.uid, call.other.uid);
  const kind = call.video ? '영상 통화' : '음성 통화';
  const text = connected ? `${kind} · ${fmtDuration(duration)}` : `부재중 ${kind}`;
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
  if (st === 'no-server') throw new Error('알림 서버 주소가 아직 설정되지 않았어요');
  if (st === 'need-install') throw new Error('아이폰은 홈 화면에 추가한 앱에서만 알림을 켤 수 있어요');
  if (st === 'unsupported') throw new Error('이 기기·브라우저는 알림을 지원하지 않아요');
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') throw new Error('알림이 차단돼 있어요. 폰 설정에서 이 앱의 알림을 허용해 주세요');
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    const res = await fetch(PUSH_SERVER + '/vapid');
    if (!res.ok) throw new Error('알림 서버에 연결할 수 없어요');
    const { publicKey } = await res.json();
    sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
  }
  const r = await pushApi('/subscribe', { subscription: sub.toJSON() });
  if (!r.ok) {
    const msg = (await r.json().catch(() => ({}))).error;
    throw new Error('알림 서버 등록 실패' + (msg ? `: ${msg}` : ''));
  }
  lsSet(pushFlagKey(), '1'); lsSet(`${pushFlagKey()}_t`, String(Date.now())); lsSet(`${pushFlagKey()}_ep`, sub.endpoint);
}

async function disablePush() {
  try { localStorage.removeItem(pushFlagKey()); } catch { /* 무시 */ }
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
    if (lsGet(pushFlagKey()) !== '1') return; // 이 계정에서 알림을 켠 적이 없으면 그대로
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

// 알림을 누르면 열린 앱이 그 화면으로 이동
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => {
    if (e.data && e.data.type === 'open' && typeof e.data.url === 'string' && me) go(e.data.url);
  });
}

// 설정 화면의 "알림" 줄
function pushSettingsRow() {
  const desc = h('div', { class: 'd' }, '확인 중...');
  const btn = h('button', { class: 'btn sm' }, '...');
  const extra = h('div', { class: 'push-extra' });
  const row = h('div', { class: 'toggle-row push-row' }, h('div', { style: 'flex:1;min-width:0' }, h('div', { class: 't' }, '알림'), desc, extra), btn);
  async function refresh() {
    const st = await pushStatus();
    btn.disabled = false;
    btn.style.display = '';
    btn.className = 'btn sm';
    const texts = {
      'no-server': ['알림 서버가 아직 연결되지 않았어요.', null],
      'need-install': ['아이폰은 홈 화면에 추가한 앱에서만 알림을 받을 수 있어요.', null],
      unsupported: ['이 기기·브라우저는 알림을 지원하지 않아요.', null],
      blocked: ['알림이 차단돼 있어요. 폰 설정에서 이 앱의 알림을 허용해 주세요.', null],
      on: ['메시지·전화·팔로우 알림을 받고 있어요.', '끄기'],
      off: ['앱이 꺼져 있어도 메시지·전화·팔로우 알림을 받아요.', '켜기'],
    }[st];
    desc.textContent = texts[0];
    extra.replaceChildren();
    if (st === 'on') {
      const testBtn = h('button', { class: 'btn sm' }, '테스트 알림 보내기');
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true;
        try {
          await refreshPushSubscription();
          const r = await pushApi('/test', {});
          const j = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(j.error || '서버 오류');
          toast(j.sent ? '테스트 알림을 보냈어요. 몇 초 안에 오는지 확인해 보세요.' : '이 기기가 서버에 등록돼 있지 않아요. 알림을 껐다가 다시 켜 주세요.', 4000);
        } catch (e) { toast('테스트 실패: ' + (e.message || e), 4000); }
        setTimeout(() => { testBtn.disabled = false; }, 5000);
      });
      extra.append(testBtn);
      if (/Android/i.test(navigator.userAgent)) {
        extra.append(h('details', { class: 'android-tips' },
          h('summary', {}, '안드로이드(삼성)에서 알림이 늦거나 안 오면'),
          h('ol', {},
            h('li', {}, '설정 → 애플리케이션 → Chrome (홈 화면에 추가했다면 inbox도) → 배터리 → ', h('b', {}, '제한 없음')),
            h('li', {}, '설정 → 배터리 → 백그라운드 사용 제한 → ', h('b', {}, '사용하지 않는 앱을 절전 상태로 전환 끄기'), ', 절전·깊은 절전 앱 목록에서 Chrome 빼기'),
            h('li', {}, '설정 → 알림 → 앱 알림에서 Chrome과 inbox 켜기'),
            h('li', {}, 'Chrome → ⋮ → 설정 → 사이트 설정 → 알림에서 이 앱 주소 허용'),
            h('li', {}, '방해 금지 모드가 켜져 있지 않은지 확인'))));
      }
    }
    if (!texts[1]) { btn.style.display = 'none'; return; }
    btn.textContent = texts[1];
    if (st === 'off') btn.classList.add('primary');
    btn.onclick = async () => {
      btn.disabled = true;
      try {
        if (st === 'on') { await disablePush(); toast('이 기기의 알림을 껐어요'); }
        else { await enablePush(); toast('알림을 켰어요'); }
      } catch (e) { console.error(e); toast(e.message || '알림 설정에 실패했어요', 3500); }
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
    h('div', { style: 'flex:1' }, h('b', {}, '알림 켜기 '), '앱이 꺼져 있어도 메시지와 전화를 놓치지 않아요.'),
    h('button', { class: 'btn sm primary', style: 'font-size:13px', onclick: async () => {
      try { await enablePush(); toast('알림을 켰어요'); close(); }
      catch (e) { toast(e.message || '알림을 켜지 못했어요', 3500); }
    } }, '켜기'),
    h('button', { 'aria-label': '닫기', onclick: close }, '×'),
  );
  return tip;
}


// =====================================================================
//  ⑪ 계정 탈퇴
// =====================================================================
function viewDeleteAccount() {
  setTabs(null);
  const pw = h('input', { class: 'field', type: 'password', placeholder: '비밀번호', autocomplete: 'current-password' });
  const err = h('div', { class: 'error' });
  const btn = h('button', { class: 'btn block danger-fill', disabled: true }, '계정 영구 삭제');
  const progress = h('div', { class: 'hint', style: 'text-align:center;min-height:18px' });
  pw.addEventListener('input', () => { btn.disabled = pw.value.length < 6; err.textContent = ''; });

  btn.addEventListener('click', async () => {
    if (!confirm('정말 탈퇴할까요? 되돌릴 수 없어요.')) return;
    btn.disabled = true; pw.disabled = true; err.textContent = '';
    try {
      await deleteAccount(pw.value, (t) => { progress.textContent = t; });
      toast('계정이 삭제됐어요. 그동안 고마웠어요!', 3500);
    } catch (e) {
      console.error(e);
      const c = e?.code || '';
      err.textContent = c.includes('invalid-credential') || c.includes('wrong-password')
        ? '비밀번호가 틀렸어요.'
        : c.includes('too-many-requests') ? '시도가 너무 많아요. 잠시 후 다시 해 주세요.'
          : '탈퇴하지 못했어요: ' + (e?.message || c);
      progress.textContent = '';
      btn.disabled = false; pw.disabled = false;
    }
  });

  mount(h('div', { class: 'screen' },
    header({ back: '#/edit', title: '계정 탈퇴' }),
    h('div', { class: 'scroll' }, h('div', { class: 'form' },
      h('div', { class: 'delete-box' },
        h('div', { class: 'delete-title' }, `${me.username} 계정을 삭제할까요?`),
        h('ul', {},
          h('li', {}, '프로필, 프로필 사진, 팔로워·팔로잉 관계가 모두 삭제돼요.'),
          h('li', {}, '참여 중인 그룹 채팅방에서 나가게 돼요.'),
          h('li', {}, '내가 보낸 메시지는 상대방 대화방에 남아 있고, 이름은 "탈퇴한 사용자"로 보여요.'),
          h('li', {}, `아이디 "${me.username}"는 다른 사람이 새로 가입할 때 쓸 수 있게 돼요.`),
          h('li', {}, h('b', {}, '삭제한 계정은 되돌릴 수 없어요.')),
        )),
      h('div', { class: 'label' }, '확인을 위해 비밀번호를 입력해 주세요'),
      pw, err,
      h('div', { style: 'margin-top:16px' }, btn),
      progress,
    )),
  ));
}

async function deleteAccount(password, onProgress = () => {}) {
  const user = auth.currentUser;
  if (!user) throw new Error('로그인 상태가 아니에요');
  const uid = me.uid;
  const username = me.username;

  // 1) 비밀번호 확인 (Firebase는 최근에 로그인한 사람만 계정을 지울 수 있어요)
  onProgress('비밀번호 확인 중...');
  await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));

  // 2) 팔로우 관계 삭제
  onProgress('팔로우 정보 지우는 중...');
  const [mine, theirs] = await Promise.all([
    getDocs(query(collection(db, 'follows'), where('follower', '==', uid))),
    getDocs(query(collection(db, 'follows'), where('followee', '==', uid))),
  ]);
  await runInBatches([...mine.docs, ...theirs.docs].map((d) => (b) => b.delete(d.ref)));

  // 3) 그룹 채팅방: "탈퇴했어요" 남기고 나가기 / 받은 메시지 요청은 삭제
  onProgress('채팅방 정리 중...');
  const groups = convs.filter((c) => c.isGroup && c.members.includes(uid));
  const text = `${displayName(me)}님이 탈퇴했어요`;
  await runInBatches(groups.map((c) => (b) => {
    const ref = doc(db, 'conversations', c.id);
    const now = serverTimestamp();
    b.set(doc(collection(ref, 'messages')), { senderId: uid, text, system: true, createdAt: now });
    b.update(ref, { updatedAt: now, lastMessage: { text, senderId: uid, at: now, system: true, image: false } });
  }));
  await runInBatches(groups.map((c) => (b) => b.update(doc(db, 'conversations', c.id), { members: arrayRemove(uid) })));
  await runInBatches(convs.filter((c) => !c.isGroup && isRequestForMe(c)).map((c) => (b) => b.delete(doc(db, 'conversations', c.id))));

  // 3-2) 내 스토리 삭제
  await Promise.all(myStories.map((st) => deleteStory(st.id).catch(() => {})));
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

  // 4) 이 기기 알림 끄기
  await disablePush().catch(() => {});

  // 5) 프로필과 아이디 삭제
  onProgress('계정 삭제 중...');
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
  if (rest.length) switchAccount(rest[0].app);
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
    const size = Math.round(Math.min(window.innerWidth * 0.74, 340));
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
      all.filter((st) => st.expiresAt && !storyAlive(st)).forEach((st) => deleteStory(st.id).catch(() => {}));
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

function renderStoryTray(tray) {
  const groups = storyGroups();
  const mine = myStories.filter(storyAlive);
  const seen = getSeenStories();
  const items = [];

  // 내 스토리
  const myKind = !mine.length ? 'none'
    : mine.some((st) => !seen.has(st.id) && st.closeFriends) ? 'purple'
      : mine.some((st) => !seen.has(st.id)) ? 'green' : 'seen';
  const myAv = h('div', { class: 'story-av-wrap' },
    storyRing(avatar(me, 58), myKind),
    h('button', { class: 'story-add', 'aria-label': '스토리 추가', onclick: (e) => { e.stopPropagation(); openStoryComposer(); } }, '+'));
  items.push(h('button', {
    class: 'story-item', onclick: () => (mine.length ? openStoryViewer([{ uid: me.uid, stories: mine }], 0) : openStoryComposer()),
  }, myAv, h('div', { class: 'story-name' }, '내 스토리')));

  groups.forEach((g, i) => {
    const kind = g.unseenCF ? 'purple' : g.unseen ? 'green' : 'seen';
    const avSlot = h('div', { style: 'width:58px;height:58px' });
    const nameEl = h('div', { class: 'story-name' + (g.unseen ? '' : ' seen') }, ' ');
    getUser(g.uid).then((u) => { avSlot.replaceChildren(avatar(u, 58)); nameEl.textContent = u.username; });
    items.push(h('button', { class: 'story-item', onclick: () => openStoryViewer(groups, i) },
      h('div', { class: 'story-av-wrap' }, storyRing(avSlot, kind)), nameEl));
  });

  // 스크롤 위치 유지
  const x = tray.scrollLeft;
  tray.replaceChildren(...items);
  tray.scrollLeft = x;
}

// ---------------------------------------------------------------------
//  스토리 올리기
// ---------------------------------------------------------------------
async function openStoryComposer() {
  const file = await openCamera({ confirmLabel: '다음', story: true });
  if (!file) return;
  let img;
  try { img = await compressImage(file, 1440, IMAGE_LIMIT + 150_000); }
  catch (e) { toast(e.message || '사진을 열 수 없어요'); return; }

  const caption = h('textarea', { class: 'sc-caption', rows: '1', maxlength: '200', placeholder: '글자 입력...' });
  const grow = () => { caption.style.height = 'auto'; caption.style.height = Math.min(caption.scrollHeight, 160) + 'px'; };
  caption.addEventListener('input', grow);
  const root = h('div', { class: 'story-composer' });
  const close = () => { root.classList.add('closing'); setTimeout(() => root.remove(), 200); };
  const post = async (closeFriends, btn) => {
    btn.disabled = true;
    try {
      await postStory(img, caption.value.trim(), closeFriends);
      toast(closeFriends ? '친한 친구 스토리를 올렸어요' : '스토리를 올렸어요');
      close();
    } catch (e) {
      console.error(e);
      toast(e.message && !e.code ? e.message : authErrorText(e), 3500);
      btn.disabled = false;
    }
  };
  const btnAll = h('button', { class: 'sc-share' }, avatar(me, 26), '내 스토리');
  const btnCF = h('button', { class: 'sc-share cf' }, h('span', { class: 'cf-dot' }, '★'), '친한 친구');
  btnAll.addEventListener('click', () => post(false, btnAll));
  btnCF.addEventListener('click', () => post(true, btnCF));

  root.append(
    h('div', { class: 'sc-stage' },
      h('img', { src: img.url, alt: '' }),
      h('div', { class: 'sc-caption-wrap' }, caption)),
    h('div', { class: 'sc-top' },
      h('button', { class: 'sc-close', 'aria-label': '닫기', onclick: close }, '✕'),
      h('a', { class: 'sc-cf-link', href: '#/close-friends', onclick: close }, '친한 친구 목록 편집')),
    h('div', { class: 'sc-bottom' }, btnAll, btnCF),
  );
  document.body.append(root);
}

async function postStory(img, caption, closeFriends) {
  // 볼 수 있는 사람 정하기: 팔로워 전체 또는 친한 친구(그중 지금도 팔로워인 사람)
  const followerUids = followers.map((f) => f.follower);
  let audience = followerUids;
  if (closeFriends) {
    const cf = await getDoc(doc(db, 'closeFriends', me.uid));
    const list = cf.exists() ? (cf.data().uids || []) : [];
    audience = list.filter((u) => followerUids.includes(u));
    if (!audience.length) throw new Error('친한 친구 목록이 비어 있어요. 먼저 친한 친구를 골라 주세요.');
  }
  const ref = doc(collection(db, 'stories'));
  const b = writeBatch(db);
  b.set(ref, {
    author: me.uid, caption: caption.slice(0, 200), closeFriends: !!closeFriends,
    public: !me.isPrivate && !closeFriends,
    audience: audience.slice(0, 1000), createdAt: serverTimestamp(),
    expiresAt: new Date(Date.now() + 24 * 3600 * 1000), w: img.w, h: img.h,
  });
  b.set(doc(collection(ref, 'media'), 'main'), { image: img.url });
  try {
    await b.commit();
  } catch (e) {
    if (String(e?.code || '').includes('permission')) throw new Error('스토리를 올리지 못했어요. 폰의 날짜·시간이 맞는지 확인해 주세요.');
    throw e;
  }
}

async function deleteStory(id) {
  const ref = doc(db, 'stories', id);
  const b = writeBatch(db);
  b.delete(doc(collection(ref, 'media'), 'main'));
  b.delete(ref);
  await b.commit();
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

function openStoryViewer(groups, startGroup = 0) {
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
  const cfBadge = h('div', { class: 'sv-cf' }, '★ 친한 친구');
  const imgEl = h('img', { class: 'sv-img', alt: '' });
  const spinner = h('div', { class: 'spinner sv-spin' });
  const captionEl = h('div', { class: 'sv-caption' });
  const bottom = h('div', { class: 'sv-bottom' });
  const stage = h('div', { class: 'sv-stage' }, imgEl, spinner, captionEl);
  const root = h('div', { class: 'story-viewer' },
    stage,
    h('div', { class: 'sv-top' }, bars,
      h('div', { class: 'sv-head' },
        h('button', { class: 'sv-user', onclick: () => { const uid = groups[gi].uid; close(); go(`#/u/${uid === me.uid ? 'me' : uid}`); } },
          avSlot, h('div', {}, h('div', { style: 'display:flex;gap:6px;align-items:baseline' }, nameEl, timeEl), cfBadge)),
        h('button', { class: 'sv-x', 'aria-label': '닫기', onclick: () => close() }, '✕'))),
    bottom);
  document.body.append(root);
  requestAnimationFrame(() => root.classList.add('show'));

  const group = () => groups[gi];
  const story = () => group().stories[si];

  async function getMedia(st) {
    if (!mediaCache.has(st.id)) {
      mediaCache.set(st.id, getDoc(doc(db, 'stories', st.id, 'media', 'main'))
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
    const g = group();
    const st = story();
    loaded = false; elapsed = 0;
    renderBars();
    const u = await getUser(g.uid);
    if (closed) return;
    avSlot.replaceChildren(avatar(u, 32));
    nameEl.textContent = g.uid === me.uid ? '내 스토리' : u.username;
    timeEl.textContent = timeAgo(st.createdAt);
    cfBadge.style.display = st.closeFriends ? '' : 'none';
    captionEl.textContent = st.caption || '';
    captionEl.style.display = st.caption ? '' : 'none';
    renderBottom(g, st, u);
    imgEl.style.opacity = '0';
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
      loaded = true;
      lastTick = performance.now();
      markStorySeen(st.id);
      if (g.uid !== me.uid) {
        setDoc(doc(db, 'stories', st.id, 'views', me.uid), { at: serverTimestamp() }).catch(() => {});
      }
      tick();
    };
    imgEl.src = url;
  }

  function tick() {
    raf = requestAnimationFrame((t) => {
      if (closed) return;
      if (!paused && loaded) {
        elapsed += t - lastTick;
        setFill(elapsed / STORY_MS);
        if (elapsed >= STORY_MS) { next(); return; }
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
  function firstUnseenIndex(g) {
    const seen = getSeenStories();
    const i = g.stories.findIndex((st) => !seen.has(st.id));
    return i < 0 ? 0 : i;
  }

  function close() {
    if (closed) return;
    closed = true;
    storyViewerOpen = false;
    cancelAnimationFrame(raf);
    root.classList.remove('show');
    root.classList.add('closing');
    setTimeout(() => root.remove(), 220);
    convWatchers.forEach((f) => f()); // 테두리(본 스토리) 다시 그리기
  }

  // 아래쪽: 남의 스토리 → 답장 / 내 스토리 → 본 사람·삭제
  function renderBottom(g, st, u) {
    if (g.uid === me.uid) {
      const viewersBtn = h('button', { class: 'sv-viewers' }, '👁 본 사람 보기');
      viewersBtn.addEventListener('click', () => openViewersSheet(st));
      bottom.replaceChildren(viewersBtn,
        h('button', { class: 'sv-delete', onclick: async () => {
          paused = true;
          if (!confirm('이 스토리를 삭제할까요?')) { paused = false; lastTick = performance.now(); return; }
          await deleteStory(st.id).catch((e) => toast(authErrorText(e)));
          g.stories.splice(si, 1);
          paused = false;
          if (!g.stories.length) { close(); return; }
          if (si >= g.stories.length) si = g.stories.length - 1;
          show();
        } }, '삭제'));
      return;
    }
    const input = h('input', { class: 'sv-reply', placeholder: `${u.username}님에게 답장...`, maxlength: '500' });
    const send = h('button', { class: 'sv-send', disabled: true }, '보내기');
    input.addEventListener('focus', () => { paused = true; });
    input.addEventListener('blur', () => { paused = false; lastTick = performance.now(); });
    input.addEventListener('input', () => { send.disabled = !input.value.trim(); });
    const doSend = async () => {
      const text = input.value.trim();
      if (!text) return;
      send.disabled = true;
      try {
        await sendDirectMessage(g.uid, `↩ 스토리 답장: ${text}`);
        input.value = '';
        input.blur();
        toast('답장을 보냈어요');
      } catch (e) { console.error(e); toast(authErrorText(e)); send.disabled = false; }
    };
    send.addEventListener('click', doSend);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); doSend(); } });
    bottom.replaceChildren(input, send);
  }

  async function openViewersSheet(st) {
    paused = true;
    const list = h('div', { class: 'sheet-list' }, h('div', { class: 'spinner', style: 'margin:24px auto' }));
    const sheet = h('div', { class: 'sheet-back', onclick: (e) => { if (e.target === sheet) closeSheet(); } },
      h('div', { class: 'sheet' }, h('div', { class: 'sheet-title' }, '본 사람'), list));
    const closeSheet = () => { sheet.remove(); paused = false; lastTick = performance.now(); };
    root.append(sheet);
    try {
      const snap = await getDocs(collection(db, 'stories', st.id, 'views'));
      const views = snap.docs.map((d) => ({ uid: d.id, at: d.data().at })).sort((a, b) => ms(b.at) - ms(a.at));
      const users = await getUsers(views.map((v) => v.uid));
      list.replaceChildren();
      if (!users.length) { list.append(h('div', { class: 'empty' }, '아직 본 사람이 없어요.')); return; }
      users.forEach((uu, i) => list.append(h('button', { class: 'row', onclick: () => { closeSheet(); close(); go(`#/u/${uu.uid}`); } },
        avatar(uu, 40), h('div', { class: 'main' }, h('div', { class: 'l1' }, uu.username), h('div', { class: 'l2' }, timeAgo(views[i].at))))));
    } catch (e) { console.error(e); list.replaceChildren(h('div', { class: 'empty' }, '목록을 불러오지 못했어요.')); }
  }

  // ---- 제스처: 탭(왼쪽=이전, 오른쪽=다음), 꾹 누르기=멈춤, 아래로 쓸기=닫기 ----
  let downAt = 0, downX = 0, downY = 0, dragging = false, holdTimer = null, held = false;
  stage.addEventListener('pointerdown', (e) => {
    downAt = performance.now(); downX = e.clientX; downY = e.clientY; dragging = true; held = false;
    holdTimer = setTimeout(() => { held = true; paused = true; root.classList.add('holding'); }, 220);
    try { stage.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
  });
  stage.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dy = e.clientY - downY;
    if (dy > 0) root.style.transform = `translateY(${dy * 0.6}px) scale(${1 - Math.min(dy, 400) / 2000})`;
  });
  const end = (e) => {
    if (!dragging) return;
    dragging = false;
    clearTimeout(holdTimer);
    root.classList.remove('holding');
    const dy = e.clientY - downY;
    const dx = e.clientX - downX;
    root.style.transform = '';
    if (dy > 110) { close(); return; }
    if (held) { paused = false; lastTick = performance.now(); return; }
    if (Math.abs(dx) < 15 && Math.abs(dy) < 15 && performance.now() - downAt < 400) {
      if (e.clientX < window.innerWidth * 0.3) prev(); else next();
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
async function sendDirectMessage(otherUid, text) {
  const cid = dmId(me.uid, otherUid);
  const convRef = doc(db, 'conversations', cid);
  const snap = await getDoc(convRef);
  const now = serverTimestamp();
  const lastMessage = { text: text.slice(0, 200), image: false, senderId: me.uid, at: now, system: false };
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
  b.set(doc(collection(convRef, 'messages')), { senderId: me.uid, text: text.slice(0, MAX_TEXT), createdAt: now });
  await b.commit();
  notifyServer({ type: 'message', convId: cid });
}

// ---------------------------------------------------------------------
//  친한 친구 목록 편집
// ---------------------------------------------------------------------
function viewCloseFriends() {
  setTabs(null);
  const list = h('div', { class: 'scroll' }, h('div', { class: 'spinner', style: 'margin:40px auto' }));
  const search = h('input', { class: 'field', type: 'search', placeholder: '검색', autocapitalize: 'none' });
  const countEl = h('div', { class: 'hint', style: 'padding:0 16px 8px' });
  mount(h('div', { class: 'screen' },
    header({ back: true, title: '친한 친구' }),
    h('div', { style: 'padding:8px 16px' }, search),
    countEl,
    list));
  let selected = new Set();
  let users = [];
  let saving = Promise.resolve();

  const save = () => {
    saving = saving.then(() => setDoc(doc(db, 'closeFriends', me.uid), { uids: [...selected] }))
      .catch((e) => toast(authErrorText(e)));
  };
  function render() {
    const q2 = search.value.trim().toLowerCase();
    const shown = users.filter((u) => !q2 || u.username.includes(q2) || (u.displayName || '').toLowerCase().includes(q2));
    shown.sort((a, b) => (selected.has(b.uid) - selected.has(a.uid)) || a.username.localeCompare(b.username));
    countEl.textContent = `친한 친구 ${selected.size}명 · 친한 친구 스토리는 이 사람들만 볼 수 있어요. 목록은 나만 볼 수 있어요.`;
    list.replaceChildren();
    if (!users.length) { list.append(h('div', { class: 'empty' }, '아직 팔로워가 없어요. 친한 친구는 내 팔로워 중에서 고를 수 있어요.')); return; }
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
  })().catch((e) => { console.error(e); list.replaceChildren(h('div', { class: 'empty' }, '불러오지 못했어요.')); });
}


// =====================================================================
//  ⑭ 이메일 인증
// =====================================================================
function renderVerifyGate(user) {
  hideLaunch();
  const app = document.getElementById('app');
  const pendingKey = `pendingEmail_${user.uid}`;
  const eIn = h('input', { class: 'field', type: 'email', placeholder: '이메일', value: lsGet(pendingKey) || '', autocapitalize: 'none', maxlength: '100' });
  const pwIn = h('input', { class: 'field', type: 'password', placeholder: '비밀번호', style: 'display:none', autocomplete: 'current-password' });
  const err = h('div', { class: 'error' });
  const info = h('div', { class: 'verify-info' });
  const sendBtn = h('button', { class: 'btn primary block' }, '인증 메일 보내기');
  const doneBtn = h('button', { class: 'btn primary block', style: 'display:none' }, '인증 완료했어요');
  const resendBtn = h('button', { class: 'btn block', style: 'display:none' }, '메일 다시 보내기');
  const changeBtn = h('button', { class: 'forgot-link', style: 'display:none' }, '다른 이메일로 바꾸기');
  let sentTo = '';

  function showSent(email) {
    sentTo = email;
    info.replaceChildren(
      h('div', { class: 'verify-icon' }, '✉️'),
      h('div', { style: 'font-weight:700;font-size:16px;margin-bottom:6px' }, '메일함을 확인해 주세요'),
      h('div', {}, h('b', {}, email), '으로 인증 메일을 보냈어요.'),
      h('div', { style: 'margin-top:4px' }, '메일 속 링크를 누른 뒤, 이 화면으로 돌아와 아래 버튼을 눌러 주세요. 메일이 안 보이면 스팸함도 확인해 주세요.'));
    eIn.style.display = 'none'; pwIn.style.display = 'none'; sendBtn.style.display = 'none';
    doneBtn.style.display = ''; resendBtn.style.display = ''; changeBtn.style.display = '';
  }
  function showForm() {
    info.replaceChildren(
      h('div', { class: 'verify-icon' }, '🔐'),
      h('div', { style: 'font-weight:700;font-size:16px;margin-bottom:6px' }, '이메일 인증이 필요해요'),
      h('div', {}, '인증한 이메일로 비밀번호를 찾을 수 있어요. 이메일은 다른 사람에게 보이지 않아요.'));
    eIn.style.display = ''; sendBtn.style.display = '';
    doneBtn.style.display = 'none'; resendBtn.style.display = 'none'; changeBtn.style.display = 'none';
  }

  async function send(email) {
    err.textContent = '';
    if (!EMAIL_RE.test(email)) { err.textContent = '이메일 주소를 정확히 입력해 주세요.'; return; }
    sendBtn.disabled = true; resendBtn.disabled = true;
    try {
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
      lsSet(pendingKey, email);
      showSent(email);
      toast('인증 메일을 보냈어요');
    } catch (e) {
      console.error(e);
      const c = String(e?.code || '');
      if (c.includes('requires-recent-login')) {
        pwIn.style.display = ''; eIn.style.display = ''; sendBtn.style.display = '';
        doneBtn.style.display = 'none'; resendBtn.style.display = 'none';
        err.textContent = '보안을 위해 비밀번호를 한 번 더 입력하고 다시 눌러 주세요.';
        pwIn.focus();
      } else if (c.includes('email-already-in-use')) {
        err.textContent = '이미 다른 계정에서 인증한 이메일이에요. 다른 이메일을 써 주세요.';
        showForm();
      } else if (c.includes('invalid-credential') || c.includes('wrong-password')) {
        err.textContent = '비밀번호가 틀렸어요.';
      } else {
        err.textContent = authErrorText(e);
      }
    } finally { sendBtn.disabled = false; resendBtn.disabled = false; }
  }

  async function check(silent = false) {
    try {
      await user.reload();
    } catch (e) {
      // 이메일이 바뀌면 보안상 다시 로그인해야 해요
      if (String(e?.code || '').match(/user-token-expired|user-not-found|invalid-user-token|requires-recent-login/)) {
        await signOut(auth).catch(() => {});
        renderAuth('login', { email: sentTo || lsGet(pendingKey) || '', notice: '이메일 인증이 완료됐어요! 이제 이메일과 비밀번호로 로그인해 주세요.' });
        return;
      }
      if (!silent) err.textContent = authErrorText(e);
      return;
    }
    const cur = auth.currentUser;
    if (cur && cur.emailVerified && !String(cur.email || '').endsWith('@' + ID_DOMAIN)) {
      await cur.getIdToken(true).catch(() => {});
      lsDel(pendingKey);
      toast('이메일 인증이 완료됐어요');
      startApp(cur);
    } else if (!silent) {
      err.textContent = '아직 인증되지 않았어요. 메일 속 링크를 눌렀는지 확인해 주세요.';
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
      h('button', { type: 'button', onclick: () => logoutCurrent() }, '로그아웃'),
      others.length ? ' · ' : null,
      others.length ? h('button', { type: 'button', onclick: () => switchAccount(others[0].app) }, `${others[0].username} 계정으로 전환`) : null),
  ));

  showForm();
  if (lsGet(`autoSendVerify_${user.uid}`) === '1' && lsGet(pendingKey)) {
    lsDel(`autoSendVerify_${user.uid}`);
    send(lsGet(pendingKey));
  } else if (lsGet(pendingKey)) {
    showSent(lsGet(pendingKey));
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
function switchAccount(app) {
  lsSet(ACTIVE_KEY, app);
  history.replaceState(null, '', HOME);
  location.reload();
}
function addAccount() {
  if (loadAccounts().length >= 5) { toast('계정은 최대 5개까지 추가할 수 있어요'); return; }
  lsSet(PREV_KEY, ACTIVE_APP);
  switchAccount(`acct_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
}
async function logoutCurrent() {
  navStack.length = 0;
  removeAccount(ACTIVE_APP);
  await signOut(auth).catch(() => {});
  const rest = loadAccounts();
  if (rest.length) switchAccount(rest[0].app);
  else { history.replaceState(null, '', HOME); renderAuth('login'); }
}

async function openAccountSheet() {
  const accounts = loadAccounts();
  const list = h('div', { class: 'sheet-list' });
  const back = h('div', { class: 'sheet-back fixed', onclick: (e) => { if (e.target === back) back.remove(); } },
    h('div', { class: 'sheet' }, h('div', { class: 'sheet-title' }, '계정 전환'), list));
  document.body.append(back);
  const users = await Promise.all(accounts.map((a) => getUser(a.uid).catch(() => null)));
  accounts.forEach((a, i) => {
    const u = users[i] && !users[i].missing ? users[i] : { uid: a.uid, username: a.username };
    const current = a.app === ACTIVE_APP;
    list.append(h('button', { class: 'row', onclick: () => { if (!current) switchAccount(a.app); else back.remove(); } },
      avatar(u, 44), h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username || a.username), h('div', { class: 'l2' }, current ? '지금 사용 중' : '')),
      h('div', { class: 'check' + (current ? ' on' : '') })));
  });
  list.append(h('button', { class: 'row', onclick: () => { back.remove(); addAccount(); } },
    h('div', { class: 'add-acc-icon' }, '+'), h('div', { class: 'main' }, h('div', { class: 'l1' }, '계정 추가'))));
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
    setTimeout(() => el.remove(), 650);
  }, wait);
}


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
  const btn = h('button', { class: 'btn sm' }, '메일 받기');
  const desc = h('div', { class: 'd' }, verified
    ? `${maskEmail(email)}으로 비밀번호 변경 링크를 보내요.`
    : '이메일 인증을 마치면 바꿀 수 있어요.');
  if (!verified) btn.style.display = 'none';
  btn.addEventListener('click', async () => {
    if (!confirm(`${maskEmail(email)}으로 비밀번호 변경 메일을 보낼까요?`)) return;
    btn.disabled = true;
    try {
      try { await sendPasswordResetEmail(auth, email, { url: appUrl() }); }
      catch (e4) { if (String(e4?.code || '').includes('continue-uri')) await sendPasswordResetEmail(auth, email); else throw e4; }
      desc.textContent = '메일을 보냈어요. 메일 속 링크에서 새 비밀번호를 정하면, 이 기기에서도 새 비밀번호로 다시 로그인해야 할 수 있어요.';
      btn.textContent = '다시 보내기';
      toast('비밀번호 변경 메일을 보냈어요');
    } catch (e) { console.error(e); toast(authErrorText(e)); }
    setTimeout(() => { btn.disabled = false; }, 30_000); // 연달아 누르기 방지
  });
  return h('div', { class: 'toggle-row' }, h('div', {}, h('div', { class: 't' }, '비밀번호 변경'), desc), btn);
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
    list.append(h('div', { class: 'empty' }, '최근 검색한 사람이 없어요.', h('br'), '아이디로 친구를 검색해 보세요.'));
    return;
  }
  list.append(h('div', { class: 'recent-head' },
    h('div', { class: 'section-title', style: 'padding:0' }, '최근 검색'),
    h('button', { class: 'recent-clear', onclick: () => {
      if (!confirm('최근 검색 기록을 모두 지울까요?')) return;
      lsDel(recentKey()); rerender();
    } }, '모두 지우기')));
  const users = await getUsers(ids);
  const box = h('div', {});
  users.forEach((u) => {
    if (u.missing) return; // 탈퇴한 사람은 안 보여줌
    box.append(h('a', { class: 'row', href: hrefFor(u), onclick: () => addRecentSearch(u.uid) },
      avatar(u, 44),
      h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || '')),
      h('button', { class: 'recent-x', 'aria-label': '기록에서 지우기', onclick: (e) => {
        e.preventDefault(); e.stopPropagation();
        removeRecentSearch(u.uid); rerender();
      } }, '✕')));
  });
  list.append(box);
}


// =====================================================================
//  ⑲ 대화 화면을 왼쪽으로 밀면 메시지 보낸 시간 보기 (인스타그램 방식)
// =====================================================================
function enableTimeSwipe(box) {
  const MAX = 72;
  let startX = 0, startY = 0, active = false, horizontal = null, dx = 0;
  const set = (x) => {
    box.style.setProperty('--swipe', `${x}px`);
    box.style.setProperty('--swipe-p', String(Math.min(1, -x / MAX)));
  };
  box.addEventListener('pointerdown', (e) => {
    if (e.button > 0) return;
    startX = e.clientX; startY = e.clientY; active = true; horizontal = null; dx = 0;
    box.classList.remove('swipe-back');
  });
  box.addEventListener('pointermove', (e) => {
    if (!active) return;
    if (e.pointerType === 'mouse' && e.buttons === 0) { end(); return; } // 마우스 버튼을 이미 뗐으면 끝
    const mx = e.clientX - startX;
    const my = e.clientY - startY;
    if (horizontal === null) {
      if (Math.abs(mx) < 8 && Math.abs(my) < 8) return;
      horizontal = Math.abs(mx) > Math.abs(my) * 1.2;   // 옆으로 미는 건지, 위아래 스크롤인지 판단
      if (horizontal) { try { box.setPointerCapture(e.pointerId); } catch { /* 무시 */ } window.getSelection()?.removeAllRanges(); }
    }
    if (!horizontal) return;
    dx = Math.max(-MAX, Math.min(0, mx * 0.7));
    set(dx);
  });
  const end = () => {
    if (!active) return;
    active = false;
    if (horizontal) {
      box.classList.add('swipe-back');   // 손을 떼면 부드럽게 제자리로
      set(0);
    }
  };
  box.addEventListener('pointerup', end);
  box.addEventListener('pointercancel', end);
  box.addEventListener('lostpointercapture', end);
}


// '방금', '5분 전', '3시간 전', '2일 전'
function relAgo(t) {
  const sec = Math.max(0, (Date.now() - ms(t)) / 1000);
  if (sec < 60) return '방금';
  if (sec < 3600) return `${Math.floor(sec / 60)}분 전`;
  if (sec < 86400) return `${Math.floor(sec / 3600)}시간 전`;
  return `${Math.floor(sec / 86400)}일 전`;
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
    toast(users.map((u, i) => `${u.uid === me.uid ? '나' : u.username} ${entries[i][1]}`).join('   '), 3000);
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
  const moreBtn = h('button', { class: 'btn block wall-more', style: 'display:none' }, '더 보기');
  el.append(h('div', { class: 'wall-title' }, '담벼락'), composerSlot, listEl, moreBtn);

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
    const placeholder = isMine ? '무슨 생각을 하고 계신가요?' : `${displayName(ownerUser)}님에게 글 남기기...`;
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
      listEl.replaceChildren(h('div', { class: 'empty wall-empty' }, isMine ? '아직 글이 없어요. 첫 글을 남겨 보세요!' : '아직 담벼락에 글이 없어요.'));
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
        listEl.append(h('div', { class: 'empty wall-empty' }, isMine ? '아직 글이 없어요. 첫 글을 남겨 보세요!' : '아직 담벼락에 글이 없어요.'));
      }
    } catch (e) {
      console.error(e);
      if (!listEl.children.length) listEl.append(h('div', { class: 'empty' }, '담벼락을 불러오지 못했어요.'));
    } finally { loading = false; moreBtn.disabled = false; }
  }
  moreBtn.addEventListener('click', () => loadMore());

  renderComposer();
  loadMore(true);
  return { el, renderComposer };
}

function openWallComposer(owner, placeholder, onPosted) {
  const ta = h('textarea', { class: 'wall-ta', placeholder, maxlength: '2000', rows: '6' });
  const postBtn = h('button', { class: 'btn primary sm', disabled: true }, '게시');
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
      toast('게시했어요');
    } catch (e) {
      console.error(e);
      toast(String(e?.code || '').includes('permission') ? '이 담벼락에는 글을 쓸 수 없어요 (서로 팔로우해야 해요)' : authErrorText(e), 3500);
      postBtn.disabled = false;
    }
  });
  back.append(h('div', { class: 'sheet wall-sheet' },
    h('div', { class: 'wall-sheet-head' },
      h('button', { class: 'link-btn', onclick: close }, '취소'),
      h('div', { style: 'font-weight:700' }, '글쓰기'),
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
    likeBtn.replaceChildren(h('span', { class: 'wp-heart' }, liked ? '❤️' : '🤍'), ` 좋아요${likes.length ? ' ' + likes.length : ''}`);
    commentBtn.replaceChildren('💬', ` 댓글${commentCount ? ' ' + commentCount : ''}`);
  };

  Promise.all([getUser(post.author), getUser(owner)]).then(([author, ownerUser]) => {
    const names = h('div', { class: 'wp-names' },
      h('a', { href: `#/u/${author.uid}`, class: 'wp-name' }, displayName(author)),
      post.author !== owner ? h('span', { class: 'wp-arrow' }, ' ▶ ') : null,
      post.author !== owner ? h('a', { href: `#/u/${owner}`, class: 'wp-name' }, displayName(ownerUser)) : null,
      h('div', { class: 'wp-time' }, timeAgo(post.createdAt)));
    head.replaceChildren(...[
      h('a', { href: `#/u/${author.uid}` }, avatar(author, 40)), names,
      canDelete ? h('button', { class: 'wp-more', 'aria-label': '삭제', onclick: async () => {
        if (!confirm('이 글을 삭제할까요?')) return;
        try {
          // 댓글도 같이 정리
          const cs = await getDocs(collection(ref, 'comments')).catch(() => null);
          const b = writeBatch(db);
          cs?.docs.forEach((d) => b.delete(d.ref));
          b.delete(ref);
          await b.commit();
          card.remove();
          toast('삭제했어요');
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
  const cIn = h('input', { class: 'wp-cin', placeholder: '댓글 달기...', maxlength: '500' });
  const cSend = h('button', { class: 'wp-csend', disabled: true }, '게시');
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
        canDel ? h('button', { class: 'wp-cdel', 'aria-label': '댓글 삭제', onclick: async () => {
          if (!confirm('댓글을 삭제할까요?')) return;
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
    commentList.replaceChildren(h('div', { class: 'hint', style: 'padding:6px 0' }, '불러오는 중...'));
    try {
      const snap = await getDocs(query(collection(ref, 'comments'), orderBy('createdAt'), limit(100)));
      commentList.replaceChildren(...snap.docs.map((d) => commentRow({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) })));
      commentsLoaded = true;
    } catch (e) { console.error(e); commentList.replaceChildren(h('div', { class: 'hint' }, '댓글을 불러오지 못했어요.')); }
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
function openCamera({ confirmLabel = '보내기', story = false } = {}) {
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
    const torchBtn = h('button', { class: 'cam-top-btn', style: 'display:none', 'aria-label': '플래시' }, '⚡');
    const closeBtn = h('button', { class: 'cam-top-btn', 'aria-label': '닫기' }, '✕');
    const galleryBtn = h('button', { class: 'cam-side', 'aria-label': '갤러리' },
      h('span', { html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/></svg>' }));
    const shutter = h('button', { class: 'cam-shutter', 'aria-label': '찍기' }, h('span'));
    const flipBtn = h('button', { class: 'cam-side', 'aria-label': '카메라 전환', html: ICON.flip });
    const msg = h('div', { class: 'cam-msg' });
    const shootBar = h('div', { class: 'cam-bottom' }, galleryBtn, shutter, flipBtn);
    const retakeBtn = h('button', { class: 'cam-pill' }, '다시 찍기');
    const useBtn = h('button', { class: 'cam-pill primary' }, confirmLabel);
    const reviewBar = h('div', { class: 'cam-bottom review', style: 'display:none' }, retakeBtn, useBtn);
    const root = h('div', { class: 'camera' + (story ? ' story' : '') },
      video, shot, flash, msg,
      h('div', { class: 'cam-top' }, closeBtn, torchBtn),
      shootBar, reviewBar);
    document.body.append(root);

    let result = null; // 찍거나 고른 사진 파일

    function stopStream() { stream?.getTracks().forEach((t) => t.stop()); stream = null; }
    function finish(file) {
      if (done) return;
      done = true;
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
          ? '카메라 권한이 없어요. 갤러리에서 사진을 골라 주세요.'
          : '카메라를 켤 수 없어요. 갤러리에서 사진을 골라 주세요.';
      }
    }

    // ⚡ 버튼: 후면은 진짜 플래시(지원하는 폰만), 전면은 화면 플래시(모든 폰)
    function updateFlashBtn() {
      const front = facing === 'user';
      torchBtn.style.display = front || hasTorch ? '' : 'none';
      torchBtn.classList.toggle('on', front ? frontFlash : torchOn);
    }

    function showReview(file, url) {
      result = file;
      shot.src = url;
      root.classList.add('reviewing');
      shootBar.style.display = 'none';
      reviewBar.style.display = '';
      video.pause();
    }
    function backToShoot() {
      result = null;
      shot.removeAttribute('src');
      root.classList.remove('reviewing');
      shootBar.style.display = '';
      reviewBar.style.display = 'none';
      if (stream) video.play().catch(() => {}); else startStream();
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
      flash.classList.remove('go'); void flash.offsetWidth; flash.classList.add('go');
      if (navigator.vibrate) navigator.vibrate(15);
      canvas.toBlob((blob) => {
        if (!blob) { toast('사진을 찍지 못했어요'); return; }
        const file = new File([blob], `photo_${Date.now()}.jpg`, { type: 'image/jpeg' });
        showReview(file, URL.createObjectURL(blob));
      }, 'image/jpeg', 0.92);
    }

    flipBtn.addEventListener('click', () => {
      facing = facing === 'user' ? 'environment' : 'user';
      flipBtn.classList.remove('spin'); void flipBtn.offsetWidth; flipBtn.classList.add('spin');
      startStream();
    });
    torchBtn.addEventListener('click', async () => {
      if (facing === 'user') { frontFlash = !frontFlash; updateFlashBtn(); toast(frontFlash ? '셀카 플래시 켜짐' : '셀카 플래시 꺼짐', 1200); return; }
      const track = stream?.getVideoTracks()[0];
      if (!track) return;
      try {
        await track.applyConstraints({ advanced: [{ torch: !torchOn }] });
        torchOn = !torchOn;
        updateFlashBtn();
      } catch { toast('플래시를 켤 수 없어요'); }
    });
    galleryBtn.addEventListener('click', async () => {
      const file = await pickImage();
      if (!file || done) return;
      showReview(file, URL.createObjectURL(file));
    });
    retakeBtn.addEventListener('click', backToShoot);
    useBtn.addEventListener('click', () => finish(result));
    closeBtn.addEventListener('click', () => finish(null));

    if (navigator.mediaDevices?.getUserMedia) startStream();
    else msg.textContent = '이 기기에서는 카메라를 쓸 수 없어요. 갤러리에서 사진을 골라 주세요.';
  });
}


// =====================================================================
//  ㉓ Q&A (Asked처럼): 질문하기 · 익명 · 답변하면 프로필에 공개
// =====================================================================
function createProfileTabs(owner, ownerUser, initialTab, getWall) {
  const isMine = owner === me.uid;
  const tabWall = h('button', { class: 'ptab' }, '담벼락');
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
  const ta = h('textarea', { class: 'wall-ta', placeholder: `${displayName(user)}님에게 궁금한 걸 물어보세요`, maxlength: '300', rows: '5' });
  const anon = h('input', { type: 'checkbox', class: 'switch-input', checked: true });
  const sendBtn = h('button', { class: 'btn primary sm', disabled: true }, '보내기');
  const counter = h('span', { class: 'hint', style: 'margin:0' }, '0 / 300');
  const note = h('div', { class: 'hint', style: 'margin:0' });
  const updateNote = () => { note.textContent = anon.checked ? '익명 질문은 상대가 누가 보냈는지 알 수 없어요.' : `내 아이디(${me.username})가 함께 보여요.`; };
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
      toast('질문을 보냈어요. 답변이 달리면 프로필 Q&A에 올라와요.', 3000);
      onSent?.();
    } catch (e) {
      console.error(e);
      toast(String(e?.code || '').includes('permission') ? '이 사람에게는 질문할 수 없어요' : authErrorText(e), 3500);
      sendBtn.disabled = false;
    }
  });
  back.append(h('div', { class: 'sheet wall-sheet' },
    h('div', { class: 'wall-sheet-head' },
      h('button', { class: 'link-btn', onclick: close }, '취소'),
      h('div', { style: 'font-weight:700' }, `${displayName(user)}님에게 질문`),
      sendBtn),
    h('div', { style: 'padding:12px 16px 4px' }, ta),
    h('div', { style: 'padding:0 16px;text-align:right' }, counter),
    h('label', { class: 'toggle-row', style: 'margin:4px 16px 12px;border:0' },
      h('div', {}, h('div', { class: 't' }, '익명으로 질문하기'), note), anon)));
  document.body.append(back);
  setTimeout(() => ta.focus(), 50);
}

function openAnswerSheet(owner, q, onDone) {
  const ta = h('textarea', { class: 'wall-ta', placeholder: '답변을 적어 주세요', maxlength: '1000', rows: '5' });
  const postBtn = h('button', { class: 'btn primary sm', disabled: true }, '답변 올리기');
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
      toast('답변을 올렸어요. 프로필 Q&A에 공개돼요.');
      onDone?.();
    } catch (e) { console.error(e); toast(authErrorText(e)); postBtn.disabled = false; }
  });
  back.append(h('div', { class: 'sheet wall-sheet' },
    h('div', { class: 'wall-sheet-head' },
      h('button', { class: 'link-btn', onclick: close }, '취소'),
      h('div', { style: 'font-weight:700' }, '답변하기'),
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
    if (q.anonymous || !q.author) return h('span', { class: 'qna-from anon' }, '익명');
    const u = await getUser(q.author);
    return h('a', { class: 'qna-from', href: `#/u/${u.uid}` }, `@${u.username}`);
  }

  async function deleteQuestion(q) {
    if (!confirm('이 질문을 삭제할까요?')) return false;
    try {
      const ref = doc(col, q.id);
      const b = writeBatch(db);
      b.delete(doc(ref, 'private', 'meta'));
      b.delete(ref);
      await b.commit();
      toast('삭제했어요');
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
        h('button', { class: 'btn sm', onclick: async () => { if (await deleteQuestion(q)) reload(); } }, '삭제'),
        h('button', { class: 'btn sm primary', onclick: () => openAnswerSheet(owner, q, reload) }, '답변하기')));
    return card;
  }

  function answeredCard(q) {
    const from = h('span', {});
    askerLabel(q).then((n) => from.replaceChildren(n));
    return h('div', { class: 'qna-card' },
      h('div', { class: 'qna-meta' }, from, h('span', { class: 'wp-time' }, ' · ', timeAgo(q.createdAt)),
        isMine ? h('button', { class: 'wp-more', 'aria-label': '삭제', onclick: async () => { if (await deleteQuestion(q)) reload(); } }, '⋯') : null),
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
          h('span', {}, '💬'), `${displayName(ownerUser)}님에게 질문하기`));
      }
      if (isMine) {
        parts.push(h('div', { class: 'qna-section' }, `답변을 기다리는 질문 ${pending.length}`));
        if (!pending.length) parts.push(h('div', { class: 'hint', style: 'padding:0 16px 8px' }, '새 질문이 오면 여기에 보여요. 답변하면 프로필에 공개돼요.'));
        pending.forEach((q) => parts.push(pendingCard(q)));
        parts.push(h('div', { class: 'qna-section' }, `답변한 질문 ${answered.length}`));
      }
      if (!answered.length) {
        parts.push(h('div', { class: 'empty', style: 'padding:28px 24px' }, isMine ? '아직 답변한 질문이 없어요.' : '아직 답변한 질문이 없어요. 첫 질문을 남겨 보세요!'));
      }
      answered.forEach((q) => parts.push(answeredCard(q)));
      el.replaceChildren(...parts);
    } catch (e) {
      console.error(e);
      el.replaceChildren(h('div', { class: 'empty' }, 'Q&A를 불러오지 못했어요.'));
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
    toast('차단을 해제했어요');
  } catch (e) { console.error(e); toast(authErrorText(e)); }
}

function openProfileMenu(user, onChange) {
  const blocked = myBlocks.has(user.uid);
  const back = h('div', { class: 'sheet-back fixed' });
  const close = () => back.remove();
  back.addEventListener('click', (e) => { if (e.target === back) close(); });
  back.append(h('div', { class: 'sheet menu-sheet' },
    h('div', { class: 'menu-preview', style: 'text-align:center' }, user.username),
    blocked
      ? h('button', { class: 'menu-item', onclick: async () => { close(); await unblockUser(user.uid); onChange(); } }, '차단 해제')
      : h('button', { class: 'menu-item danger', onclick: async () => {
        close();
        if (!confirm(`${user.username}님을 차단할까요?\n\n· 서로 팔로우가 끊어져요\n· 상대는 나에게 메시지·전화·팔로우·질문을 할 수 없어요\n· 상대는 내 프로필 내용을 볼 수 없어요\n· 차단한 사실은 상대에게 알림으로 가지 않아요`)) return;
        try { await blockUser(user.uid); toast('차단했어요'); onChange(); } catch (e) { console.error(e); toast(authErrorText(e)); }
      } }, '차단'),
    h('button', { class: 'menu-item cancel', onclick: close }, '취소')));
  document.body.append(back);
}

function viewBlockedList() {
  setTabs(null);
  const list = h('div', { class: 'scroll' });
  mount(h('div', { class: 'screen' }, header({ back: true, title: '차단한 계정' }), list));
  return watchConvs(async () => {
    const uids = [...myBlocks];
    const users = await getUsers(uids);
    list.replaceChildren();
    if (!users.length) { list.append(h('div', { class: 'empty' }, '차단한 계정이 없어요.')); return; }
    users.forEach((u) => list.append(h('div', { class: 'row' },
      avatar(u, 44),
      h('div', { class: 'main' }, h('div', { class: 'l1' }, u.username), h('div', { class: 'l2' }, u.displayName || '')),
      h('button', { class: 'btn sm', onclick: () => unblockUser(u.uid) }, '차단 해제'))));
  });
}

