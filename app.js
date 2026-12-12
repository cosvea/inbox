// =====================================================================
//  DM 앱 — 팔로우 + 1:1 메시지 + 단체 메시지 (릴스·게시물 없음)
//  Firebase Authentication + Cloud Firestore, 서버 없이 GitHub Pages에서 동작
// =====================================================================
import { firebaseConfig, APP_NAME } from './firebase-config.js';
import * as appConfig from './firebase-config.js';
import { initializeApp } from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-app.js';
import {
  getAuth, onAuthStateChanged, createUserWithEmailAndPassword,
  signInWithEmailAndPassword, signOut,
} from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-auth.js';
import {
  getFirestore, doc, getDoc, setDoc, updateDoc, deleteDoc, collection, query,
  where, orderBy, limit, limitToLast, onSnapshot, serverTimestamp, writeBatch,
  getDocs, getCountFromServer, arrayRemove, arrayUnion, addDoc,
} from 'https://www.gstatic.com/firebasejs/13.5.0/firebase-firestore.js';

const fbApp = initializeApp(firebaseConfig);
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
const SILHOUETTE = '<svg viewBox="0 0 100 100" aria-hidden="true"><circle cx="50" cy="38" r="19"/><path d="M14 96c2-22 17-34 36-34s34 12 36 34z"/></svg>';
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
    s.exists() ? { uid, ...s.data() } : { uid, username: '알 수 없음', displayName: '', missing: true });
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
  if (c.includes('weak-password')) return '비밀번호는 6자 이상이어야 해요.';
  if (c.includes('too-many-requests')) return '시도가 너무 많아요. 잠시 후 다시 해 주세요.';
  if (c.includes('network')) return '인터넷 연결을 확인해 주세요.';
  if (c.includes('permission')) return '권한 오류예요. firestore.rules가 적용됐는지 확인해 주세요.';
  return '문제가 생겼어요: ' + (e?.message || c);
}

function renderAuth(mode = 'login') {
  const app = document.getElementById('app');
  app.replaceChildren();
  const err = h('div', { class: 'error' });
  const uIn = h('input', { class: 'field', placeholder: '아이디', autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', spellcheck: 'false', maxlength: '20' });
  const pIn = h('input', { class: 'field', type: 'password', placeholder: '비밀번호', autocomplete: mode === 'login' ? 'current-password' : 'new-password' });
  const p2In = h('input', { class: 'field', type: 'password', placeholder: '비밀번호 확인', autocomplete: 'new-password' });
  const nIn = h('input', { class: 'field', placeholder: '이름 (선택)', maxlength: '30' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, mode === 'login' ? '로그인' : '가입하기');

  uIn.addEventListener('input', () => { uIn.value = uIn.value.toLowerCase().replace(/\s/g, ''); });

  const form = h('form', {
    onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      const username = uIn.value.trim().toLowerCase();
      const pw = pIn.value;
      if (!USERNAME_RE.test(username)) { err.textContent = '아이디는 영문 소문자, 숫자, 마침표(.), 밑줄(_)로 3~20자예요.'; return; }
      if (pw.length < 6) { err.textContent = '비밀번호는 6자 이상이어야 해요.'; return; }
      btn.disabled = true;
      try {
        if (mode === 'login') {
          await signInWithEmailAndPassword(auth, `${username}@${ID_DOMAIN}`, pw);
        } else {
          if (pw !== p2In.value) { err.textContent = '비밀번호가 서로 달라요.'; btn.disabled = false; return; }
          await signUp(username, pw, nIn.value.trim());
        }
      } catch (e2) {
        console.error(e2);
        err.textContent = authErrorText(e2);
        btn.disabled = false;
      }
    },
  },
    uIn,
    mode === 'signup' ? nIn : null,
    pIn,
    mode === 'signup' ? p2In : null,
    mode === 'signup' ? h('div', { class: 'hint' }, '이메일·전화번호 없이 가입해요. 그래서 비밀번호를 잊으면 찾을 수 없으니 꼭 기억해 두세요.') : null,
    btn,
    err,
  );

  app.append(h('div', { class: 'auth' },
    h('div', { class: 'logo' }, APP_NAME),
    form,
    h('div', { class: 'switch' },
      mode === 'login' ? '계정이 없나요? ' : '이미 계정이 있나요? ',
      h('button', { type: 'button', onclick: () => renderAuth(mode === 'login' ? 'signup' : 'login') }, mode === 'login' ? '가입하기' : '로그인'),
    ),
  ));
  uIn.focus();
}

async function signUp(username, pw, name) {
  const taken = await getDoc(doc(db, 'usernames', username));
  if (taken.exists()) throw { code: 'auth/email-already-in-use' };
  signingUp = true;
  let cred;
  try {
    cred = await createUserWithEmailAndPassword(auth, `${username}@${ID_DOMAIN}`, pw);
    await writeProfile(cred.user.uid, username, name);
  } catch (e) {
    if (cred) { try { await cred.user.delete(); } catch { /* 무시 */ } }
    signingUp = false;
    throw e;
  }
  signingUp = false;
  await startApp(cred.user);
}

async function writeProfile(uid, username, name) {
  const b = writeBatch(db);
  b.set(doc(db, 'usernames', username), { uid });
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
}

async function startApp(user) {
  teardown();
  let snap = await getDoc(doc(db, 'users', user.uid));
  if (!snap.exists()) {
    // 가입 중 끊겼던 계정 복구
    const username = (user.email || '').split('@')[0];
    try { await writeProfile(user.uid, username, ''); snap = await getDoc(doc(db, 'users', user.uid)); }
    catch (e) { console.error(e); await signOut(auth); toast('계정 정보를 불러오지 못했어요.'); return; }
  }
  me = { uid: user.uid, ...snap.data() };
  userCache.set(me.uid, Promise.resolve(me));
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
}

function renderShell() {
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
  const n2 = followReqs.length + unseenFollowers().length;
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
  [/^#\/u\/([\w-]+)\/(followers|following)$/, (m) => viewFollowList(m[1], m[2])],
  [/^#\/edit$/, () => viewEdit()],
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
    if (busy || e.touches.length !== 1 || scrollEl.scrollTop > 0) { startY = null; return; }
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
  mount(h('div', { class: 'screen' },
    header({
      left: h('div', { class: 'icon-btn', 'aria-hidden': 'true' }), // 아이디를 정확히 가운데 두기 위한 빈 칸
      titleEl: h('div', { class: 'title big center' }, h('span', { class: 'shimmer' }, me.username)),
      right: h('button', { class: 'icon-btn', 'aria-label': '새 메시지', onclick: () => go('#/new') }, icon('edit')),
    }),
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
      matched.forEach((c) => list.append(convRow(c)));
    }
    if (people.length) {
      list.append(h('div', { class: 'section-title' }, '계정'));
      people.forEach((u) => list.append(h('a', { class: 'row', href: `#/c/${dmId(me.uid, u.uid)}` }, avatar(u, 56),
        h('div', { class: 'main' }, h('div', { class: 'l1' }, displayName(u)), h('div', { class: 'l2' }, u.username)))));
    }
  }

  function render() {
    if (q.trim()) renderSearch();
    else { renderId++; renderNormal(); }
  }

  searchIn.addEventListener('input', () => {
    q = searchIn.value;
    cancelBtn.style.display = q || document.activeElement === searchIn ? '' : 'none';
    clearTimeout(timer);
    timer = setTimeout(render, q.trim() ? 200 : 0);
  });
  searchIn.addEventListener('focus', () => { cancelBtn.style.display = ''; });
  searchIn.addEventListener('blur', () => { if (!searchIn.value) cancelBtn.style.display = 'none'; });
  cancelBtn.addEventListener('click', () => {
    searchIn.value = ''; q = '';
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
  mount(h('div', { class: 'screen' }, headerSlot, msgBox, footer));

  // 입력창 (한 번만 만들어서 재사용 — 다시 그려도 쓰던 글이 안 지워지게)
  const ta = h('textarea', { rows: '1', placeholder: '메시지 보내기...', maxlength: String(MAX_TEXT) });
  const sendBtn = h('button', { class: 'send-btn', disabled: true }, '보내기');
  const photoBtn = h('button', { class: 'photo-btn', 'aria-label': '사진 보내기' }, icon('photo'));
  const composerNote = h('div', { class: 'composer-note' });
  const composer = h('div', { class: 'composer' }, composerNote, h('div', { class: 'composer-inner' }, photoBtn, ta, sendBtn));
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
    const file = await pickImage();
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
    pending.push({ id: tempId, senderId: me.uid, text, image, w, h: hh, createdAt: new Date(), pending: true });
    renderMessages(true);
    try {
      // 첫 메시지를 연달아 보낼 때 대화방을 두 번 만들지 않도록 기다림
      if (creating) await creating;
      const isCreate = !conv && !created;
      let doneCreate = () => {};
      if (isCreate) creating = new Promise((r) => { doneCreate = r; });
      try {
        await commitSend(isCreate, { text, image, w, h: hh });
        if (isCreate) created = true;
      } finally {
        if (isCreate) { creating = null; doneCreate(); }
      }
    } finally {
      pending = pending.filter((p) => p.id !== tempId);
      renderMessages();
    }
  }

  async function commitSend(isCreate, { text, image, w, h: hh }) {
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
      b.set(doc(collection(convRef, 'messages')), msg);
      await b.commit();
      notifyServer({ type: 'message', convId: cid }); // 상대방 폰으로 알림
    }
  }

  function startMessages() {
    if (unsubMsgs) return;
    unsubMsgs = onSnapshot(
      query(collection(convRef, 'messages'), orderBy('createdAt'), limitToLast(150)),
      (s) => {
        msgs = s.docs.map((d) => ({ id: d.id, ...d.data({ serverTimestamps: 'estimate' }) }));
        renderMessages();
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
        : (others[0] && !others[0].missing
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
    const waiting = conv && !conv.isGroup && (conv.requestFor || []).length > 0;
    composerNote.textContent = waiting ? '상대방이 요청을 수락하기 전이에요. 메시지는 상대방의 요청함으로 가요.' : '';
    composerNote.style.display = waiting ? '' : 'none';
    if (!footer.contains(composer)) footer.replaceChildren(composer);
  }

  function renderMessages(forceBottom = false) {
    const nearBottom = distFromBottom < 120;
    const prevTop = msgBox.scrollTop;
    const all = [...msgs, ...pending];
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
    all.forEach((m, i) => { if (m.senderId === me.uid && !m.system) myLastIdx = i; });

    let prevTime = 0;
    let prevSender = null;
    all.forEach((m, i) => {
      const t = ms(m.createdAt);
      if (t - prevTime > 60 * 60 * 1000) { frag.append(h('div', { class: 'time-sep' }, timeLabel(m.createdAt))); prevSender = null; }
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

      const col = h('div', { class: 'col' },
        !mine && isGroup && firstOfRun ? h('div', { class: 'sender' }, sender ? displayName(sender) : '') : null,
        bubble);
      const row = h('div', { class: 'msg' + (mine ? ' me' : '') + (firstOfRun ? ' gap-top' : '') + (m.pending ? ' sending' : '') });
      if (!mine) row.append(h('div', { class: 'av-slot' }, lastOfRun ? avatar(sender, 28) : null));
      row.append(col);
      frag.append(row);

      if (i === myLastIdx && conv && !m.pending) {
        const readers = conv.members.filter((u) => u !== me.uid && ms(conv.lastRead?.[u]) >= t);
        let label = '';
        if (!isGroup) label = readers.length ? '읽음' : '';
        else if (readers.length) label = readers.length === conv.members.length - 1 ? '모두 읽음' : `${readers.length}명 읽음`;
        if (label) frag.append(h('div', { class: 'receipt' }, label));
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

  return () => { unsubs.forEach((u) => u()); if (unsubMsgs) unsubMsgs(); };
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
    if (!q) { list.append(h('div', { class: 'empty' }, '친구의 아이디를 검색해 보세요.')); return; }
    if (!users.length) { list.append(h('div', { class: 'empty' }, '검색 결과가 없어요.')); return; }
    users.forEach((u) => list.append(h('a', { class: 'row', href: `#/u/${u.uid}` }, avatar(u, 44),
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

    if (!reqs.length && !recent.length) {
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
function viewProfile(param) {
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
      titleEl: h('div', { class: 'title' + (isMe ? ' big center' : '') }, user.username, user.isPrivate ? h('span', { html: ICON.lock, style: 'display:inline-block;width:16px;height:16px;margin-left:6px;vertical-align:-1px' }) : null),
      right: isMe ? h('button', { class: 'icon-btn', 'aria-label': '설정', onclick: () => go('#/edit') }, icon('settings')) : null,
    }));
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
      h('div', { class: 'profile-top' }, avatar(user, 86),
        h('div', { class: 'stats' }, stat(counts.followers, '팔로워', 'followers'), stat(counts.following, '팔로잉', 'following'))),
      h('div', { class: 'profile-info' },
        user.displayName ? h('div', { class: 'name' }, user.displayName) : null,
        user.bio ? h('div', { class: 'bio' }, user.bio) : null),
      h('div', { class: 'profile-actions' }, actions),
      !canSee ? h('div', { class: 'locked' }, h('span', { html: ICON.lock, style: 'display:block' }),
        h('div', { style: 'font-weight:700;color:var(--fg)' }, '비공개 계정이에요'),
        h('div', {}, '팔로우하면 팔로워와 팔로잉 목록을 볼 수 있어요.')) : null,
      isMe ? h('div', { class: 'empty' }, '여기는 게시물이 없는 곳이에요. 대화에 집중하세요 🙂') : null,
    ].filter(Boolean));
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

  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    try {
      const wasPrivate = !!me.isPrivate;
      const data = { displayName: nameIn.value.trim().slice(0, 30), bio: bioIn.value.trim().slice(0, 150), photo, isPrivate: priv.checked };
      await updateDoc(doc(db, 'users', me.uid), data);
      // 공개 계정으로 바꾸면 대기 중인 팔로우 요청을 모두 수락 (인스타와 같은 동작)
      if (wasPrivate && !data.isPrivate && followReqs.length) {
        const b = writeBatch(db);
        followReqs.forEach((r) => b.update(doc(db, 'follows', r.id), { status: 'accepted', acceptedAt: serverTimestamp() }));
        await b.commit();
      }
      me = { ...me, ...data };
      userCache.set(me.uid, Promise.resolve(me));
      toast('저장했어요');
      go('#/u/me');
    } catch (e) { console.error(e); toast(authErrorText(e)); saveBtn.disabled = false; }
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
      h('input', { class: 'field', value: me.username, disabled: true }),
      h('div', { class: 'label' }, '이름'), nameIn,
      h('div', { class: 'label' }, '소개'), bioIn,
      h('label', { class: 'toggle-row' },
        h('div', {}, h('div', { class: 't' }, '비공개 계정'),
          h('div', { class: 'd' }, '팔로우를 내가 승인해야 하고, 나를 팔로우하지 않는 사람의 메시지는 요청함으로 가요.')),
        priv),
      pushSettingsRow(),
      h('div', { style: 'margin-top:28px' },
        h('button', { class: 'btn block danger', onclick: async () => { if (confirm('로그아웃할까요?')) { await disablePush().catch(() => {}); navStack.length = 0; history.replaceState(null, '', HOME); await signOut(auth); } } }, '로그아웃')),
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
  try { localStorage.setItem(pushFlagKey(), '1'); localStorage.setItem(`${pushFlagKey()}_t`, String(Date.now())); } catch { /* 무시 */ }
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
async function refreshPushSubscription() {
  try {
    if ((await pushStatus()) !== 'on') return;
    const last = Number(localStorage.getItem(`${pushFlagKey()}_t`)) || 0;
    if (Date.now() - last < 24 * 3600 * 1000) return;
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (!sub) return;
    const r = await pushApi('/subscribe', { subscription: sub.toJSON() });
    if (r.ok) localStorage.setItem(`${pushFlagKey()}_t`, String(Date.now()));
  } catch { /* 무시 */ }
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
  const row = h('div', { class: 'toggle-row' }, h('div', {}, h('div', { class: 't' }, '알림'), desc), btn);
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
