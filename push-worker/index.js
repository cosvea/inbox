// =====================================================================
//  DM 앱 알림 서버 (Cloudflare Worker)
//  - 앱에서 "알림 켜기"를 누른 기기를 기억해 두고 (KV 저장소)
//  - 메시지·전화·팔로우가 생기면 그 사람의 기기로 웹 푸시 알림을 보내요.
//  - 보낸 사람이 정말 그 대화방 멤버인지 등은 Firebase에 직접 물어봐서 확인해요.
// =====================================================================

// ▼▼▼ 여기 두 줄만 바꾸세요 ▼▼▼
const FIREBASE_PROJECT_ID = 'instadm-ae02f';           // firebase-config.js의 projectId 값
const APP_URL = 'https://inboxmessenger.com/';       // 내 앱 주소 (끝에 / 포함)
const FG_TTL = 120;  // '앱 켜 둠' 표시 유지 시간(초). 앱이 90초마다 다시 알려요
// ▲▲▲ 여기까지 ▲▲▲

const MAX_DEVICES_PER_USER = 5;

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    try {
      if (!env.SUBS) return json({ error: 'KV 저장소(SUBS)가 연결되지 않았어요' }, 500, cors);

      if (url.pathname === '/' || url.pathname === '/health') {
        return json({ ok: true, message: '알림 서버가 잘 작동하고 있어요', project: FIREBASE_PROJECT_ID }, 200, cors);
      }
      if (url.pathname === '/vapid' && request.method === 'GET') {
        const keys = await getVapidKeys(env);
        return json({ publicKey: keys.publicKey }, 200, cors);
      }

      // 머핀 음악 검색: 아이폰 사파리에서 Apple 검색 주소가 막힐 때 대신 물어봐 줌 (로그인한 사람만)
      if (url.pathname === '/music' && request.method === 'GET') {
        await verifyFirebaseToken(request);
        const q = url.searchParams, path = q.get('path') === 'lookup' ? 'lookup' : 'search';
        const ask = new URLSearchParams({ country: /^[a-z]{2}$/.test(q.get('country') || '') ? q.get('country') : 'kr' });
        if (path === 'lookup') ask.set('id', (q.get('id') || '').replace(/\D/g, '').slice(0, 20));
        else { ask.set('term', (q.get('term') || '').slice(0, 100)); ask.set('media', 'music'); ask.set('entity', 'song'); ask.set('limit', '15'); }
        // 컴퓨터 브라우저처럼 물어봐야 Apple 이 음악 앱으로 넘기지 않고 결과를 줘요. 한 주소가 막히면 다른 주소로 한 번 더
        let d = null, status = 0;
        for (const p of path === 'search' ? ['search', '/search'] : ['lookup']) {
          try {
            const r = await fetch(`https://itunes.apple.com/${p}?${ask}`, {
              redirect: 'manual',
              headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36', Accept: 'application/json' },
              cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 3600, '300-599': 0 } },
            });
            status = r.status;
            if (r.ok) { d = JSON.parse(await r.text()); break; }
          } catch { /* 다음 주소로 */ }
        }
        if (!d) return json({ error: `music ${status}` }, 502, cors);
        return json({ results: (d.results || []).map((x) => ({ trackId: x.trackId, collectionId: x.collectionId, trackName: x.trackName, artistName: x.artistName, artworkUrl100: x.artworkUrl100 })) }, 200, cors);
      }

      if (request.method !== 'POST') return json({ error: 'not found' }, 404, cors);

      // 아이디로 로그인 (이메일 인증을 마친 계정): 비밀번호가 맞을 때만 로그인용 이메일을 알려 줌
      if (url.pathname === '/login-id') {
        const body = await request.json().catch(() => ({}));
        return json(...(await loginById(env, body)), cors);
      }

      const uid = await verifyFirebaseToken(request);
      const idToken = request.headers.get('Authorization').slice(7);
      const body = await request.json().catch(() => ({}));

      if (url.pathname === '/subscribe') {
        const sub = body.subscription;
        if (!validSubscription(sub)) return json({ error: '잘못된 구독 정보' }, 400, cors);
        await saveSubscription(env, uid, sub);
        return json({ ok: true }, 200, cors);
      }
      // 앱을 화면에 켜 둔 동안: 휴대폰 알림 대신 앱 안 알림을 쓰도록 표시 (2분 뒤 자동으로 꺼짐)
      if (url.pathname === '/presence') {
        if (body.fg) await env.SUBS.put(`fg:${uid}`, '1', { expirationTtl: FG_TTL });
        else await env.SUBS.delete(`fg:${uid}`);
        return json({ ok: true }, 200, cors);
      }
      if (url.pathname === '/unsubscribe') {
        if (body.endpoint) await removeSubscription(env, uid, body.endpoint);
        return json({ ok: true }, 200, cors);
      }
      if (url.pathname === '/test') {
        // 내 기기들로 테스트 알림 (알림이 잘 오는지 확인용)
        const sent = await pushToUser(env, uid, { title: 'inbox', body: '알림이 잘 와요! 🎉', url: '#/', tag: 'test', kind: 'test' }, 60);
        return json({ ok: true, sent }, 200, cors);
      }
      if (url.pathname === '/login-id/register') {
        await registerLoginId(env, uid, idToken);
        return json({ ok: true }, 200, cors);
      }
      if (url.pathname === '/login-id/remove') {
        await removeLoginId(env, uid);
        return json({ ok: true }, 200, cors);
      }
      if (url.pathname === '/notify' && body.type === 'pin') return json(await notifyNewPin(env, uid, idToken, body), 200, cors);
      if (url.pathname === '/notify') {
        const jobs = await buildNotifications(uid, idToken, body);
        let sent = 0;
        const focusCache = new Map();
        const fgCache = new Map();
        for (const job of jobs) {
          // 받는 사람이 지금 앱을 켜서 보고 있으면 휴대폰 알림을 보내지 않음 (앱 안 상단 알림으로 보여줘요)
          if (!fgCache.has(job.to)) fgCache.set(job.to, !!(await env.SUBS.get(`fg:${job.to}`).catch(() => null)));
          if (fgCache.get(job.to)) continue;
          // 받는 사람이 집중모드 중이면 알림을 보내지 않음
          if (!focusCache.has(job.to)) focusCache.set(job.to, await inFocusMode(job.to, idToken));
          if (focusCache.get(job.to)) continue;
          sent += await pushToUser(env, job.to, job.payload, job.ttl);
        }
        return json({ ok: true, sent }, 200, cors);
      }
      return json({ error: 'not found' }, 404, cors);
    } catch (e) {
      const status = e.status || 500;
      return json({ error: e.message || String(e) }, status, cors);
    }
  },
};

// ---------------------------------------------------------------------
//  공통
// ---------------------------------------------------------------------
function corsHeaders(request) {
  return {
    'Access-Control-Allow-Origin': request.headers.get('Origin') || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}
function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' } });
}
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

const enc = new TextEncoder();
function b64urlEncode(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function concat(...arrs) {
  const len = arrs.reduce((n, a) => n + a.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
}

// ---------------------------------------------------------------------
//  Firebase 로그인 확인 (ID 토큰 검증)
// ---------------------------------------------------------------------
let jwksCache = { keys: null, exp: 0 };
async function getGoogleJwks() {
  if (jwksCache.keys && Date.now() < jwksCache.exp) return jwksCache.keys;
  const res = await fetch('https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com');
  if (!res.ok) throw httpError(502, '구글 키를 가져오지 못했어요');
  const data = await res.json();
  const m = /max-age=(\d+)/.exec(res.headers.get('Cache-Control') || '');
  jwksCache = { keys: data.keys, exp: Date.now() + (m ? Number(m[1]) * 1000 : 3600_000) };
  return data.keys;
}

async function verifyFirebaseToken(request) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) throw httpError(401, '로그인이 필요해요');
  return (await verifyIdToken(auth.slice(7))).sub;
}
async function verifyIdToken(token) {
  const parts = token.split('.');
  if (parts.length !== 3) throw httpError(401, '잘못된 토큰');
  const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
  const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  if (header.alg !== 'RS256') throw httpError(401, '잘못된 토큰');
  const jwk = (await getGoogleJwks()).find((k) => k.kid === header.kid);
  if (!jwk) throw httpError(401, '토큰 키를 찾을 수 없어요');
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, b64urlDecode(parts[2]), enc.encode(`${parts[0]}.${parts[1]}`));
  if (!ok) throw httpError(401, '토큰 서명이 맞지 않아요');
  const now = Math.floor(Date.now() / 1000);
  if (payload.aud !== FIREBASE_PROJECT_ID) throw httpError(401, '다른 프로젝트의 토큰이에요 (FIREBASE_PROJECT_ID 확인)');
  if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) throw httpError(401, '잘못된 발급자');
  if (!(payload.exp > now - 60)) throw httpError(401, '토큰이 만료됐어요');
  if (payload.iat > now + 300) throw httpError(401, '잘못된 토큰 시간');
  if (!payload.sub) throw httpError(401, '잘못된 토큰');
  return payload;
}

// ---------------------------------------------------------------------
//  Firestore 읽기 (보낸 사람의 권한으로 읽으므로 보안 규칙이 그대로 적용돼요)
// ---------------------------------------------------------------------
function fromFirestoreValue(v) {
  if (!v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return v.timestampValue;
  if ('nullValue' in v) return null;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFirestoreValue);
  if ('mapValue' in v) return fromFirestoreFields(v.mapValue.fields || {});
  return null;
}
function fromFirestoreFields(fields) {
  const o = {};
  for (const [k, v] of Object.entries(fields || {})) o[k] = fromFirestoreValue(v);
  return o;
}
async function readDoc(path, idToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${path}`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
  if (res.status === 404) return null;
  if (!res.ok) throw httpError(403, `문서를 읽을 수 없어요 (${res.status})`);
  const data = await res.json();
  return fromFirestoreFields(data.fields);
}
const SAFE_ID = /^[A-Za-z0-9_-]{1,120}$/;

// ---------------------------------------------------------------------
//  어떤 알림을 누구에게 보낼지 만들기
// ---------------------------------------------------------------------
function displayName(u) { return (u && (u.displayName || u.username)) || '알 수 없음'; }
function clip(t, n = 120) { t = String(t || ''); return t.length > n ? t.slice(0, n - 1) + '…' : t; }

// 새 머핀 → 팔로워에게 (볼 수 있는 사람만, 서로 차단한 사람은 빼고)
//  한 번에 바깥 요청을 약 50번까지만 할 수 있어서, 다 못 보내면 next(여기까지 보냄)를 돌려주고 앱이 이어서 불러요.
async function notifyNewPin(env, senderUid, idToken, body) {
  if (!SAFE_ID.test(body.id || '')) throw httpError(400, '잘못된 핀');
  const pin = await readDoc(`${body.cf ? 'mapPostsCF' : 'mapPosts'}/${body.id}`, idToken);
  if (!pin || pin.uid !== senderUid) throw httpError(403, '내 핀이 아니에요');
  if (Math.abs(Date.now() - Number(pin.at)) > 15 * 60_000) return { ok: true, sent: 0 }; // 방금 올린 핀만
  const sender = await readDoc(`users/${senderUid}`, idToken);
  const payload = {
    title: 'mufpin', body: `${(sender && (sender.username || sender.displayName)) || '누군가'}님이 새 머핀을 올렸어요`,
    url: `#/pin/${body.cf ? 'cf' : 'all'}/${body.id}`, tag: `pin-${body.id}`, kind: 'pin',
  };
  const aud = body.cf ? new Set(Array.isArray(pin.aud) ? pin.aud : []) : null;
  const after = typeof body.after === 'string' ? body.after : '';
  const list = (await followersOf(senderUid, idToken)).filter((u) => u > after && u !== senderUid && (!aud || aud.has(u)));
  let budget = 36, looked = 0, sent = 0, last = after;
  for (const to of list) {
    if (budget < 2 + MAX_DEVICES_PER_USER || looked >= 200) return { ok: true, sent, next: last };
    last = to; looked++;
    const subs = await getSubs(env, to);
    if (!subs.length) continue;                                                    // 알림을 켠 기기가 없음
    if (await env.SUBS.get(`fg:${to}`).catch(() => null)) continue;                // 지금 앱을 보고 있음 → 앱 안 알림으로
    budget -= 2 + subs.length;
    const [b1, focus] = await Promise.all([readDoc(`blocks/${to}_${senderUid}`, idToken).catch(() => null), inFocusMode(to, idToken)]);
    if (b1 || focus) continue;
    sent += await pushToUser(env, to, payload, 86400);
  }
  return { ok: true, sent };
}
async function followersOf(uid, idToken) {
  const eq = (f, v) => ({ fieldFilter: { field: { fieldPath: f }, op: 'EQUAL', value: { stringValue: v } } });
  const res = await fetch(`https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents:runQuery`, {
    method: 'POST', headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'follows' }], select: { fields: [{ fieldPath: 'follower' }] }, limit: 5000,
      where: { compositeFilter: { op: 'AND', filters: [eq('followee', uid), eq('status', 'accepted')] } },
    } }),
  });
  if (!res.ok) throw httpError(403, `팔로워를 읽을 수 없어요 (${res.status})`);
  const rows = await res.json();
  return [...new Set(rows.map((r) => r.document && fromFirestoreFields(r.document.fields).follower).filter((u) => SAFE_ID.test(u || '')))].sort();
}

async function buildNotifications(senderUid, idToken, body) {
  const type = body.type;
  if (type === 'message') {
    if (!SAFE_ID.test(body.convId || '')) throw httpError(400, '잘못된 대화방');
    const conv = await readDoc(`conversations/${body.convId}`, idToken);
    if (!conv || !Array.isArray(conv.members) || !conv.members.includes(senderUid)) throw httpError(403, '대화방 멤버가 아니에요');
    const lm = conv.lastMessage || {};
    if (lm.senderId !== senderUid) return []; // 내가 보낸 최신 메시지가 아니면 보내지 않음
    const sender = await readDoc(`users/${senderUid}`, idToken);
    const QUICK = { knock: ['똑똑 🚪 노크했어요', '쾅쾅 🚪 노크했어요', '쾅쾅쾅! 🚪 세게 노크했어요'], plane: ['✈️ 종이비행기가 나에게 꽂혔어요!', '✈️ 종이비행기가 나에게 꽂혔어요!', '✈️ 커다란 종이비행기가 나에게 꽂혔어요!'] };
    const quickText = lm.quick && QUICK[lm.quick] ? QUICK[lm.quick][Math.min(3, Math.max(1, Number(lm.level) || 1)) - 1] : '';
    const text = lm.system ? lm.text : (quickText || (lm.audio ? '🎤 음성 메시지를 보냈어요' : lm.image ? '사진을 보냈어요' : (lm.story ? `스토리에 답장: ${lm.text}` : lm.text)));
    const requestFor = conv.requestFor || [];
    // 이 채팅방에서 정한 별명이 있으면 알림에도 별명으로
    const nickRaw = conv.nicknames && conv.nicknames[senderUid];
    const nick = (typeof nickRaw === 'string' && nickRaw.trim()) ? clip(nickRaw.trim(), 30) : displayName(sender);
    // 지금 이 채팅방을 보고 있는 사람에게는 보내지 않음 (90초 안에 '보는 중' 표시가 갱신된 사람)
    const viewing = conv.viewing || {};
    const isViewing = (u) => { const t = Date.parse(viewing[u] || ''); return t && Date.now() - t < 90_000; };
    // 이 채팅 알림을 끈 사람에게는 보내지 않음 — 단, 종이비행기·노크는 알림을 꺼 놔도 와요
    const muted = conv.muted || {};
    const bypassMute = !!quickText;
    return conv.members.filter((u) => u !== senderUid && !isViewing(u) && (muted[u] !== true || bypassMute)).map((to) => {
      let title, bodyText;
      if (requestFor.includes(to)) {
        title = '메시지 요청';
        bodyText = `${displayName(sender)}님이 메시지를 보냈어요`;
      } else if (conv.isGroup) {
        title = conv.name || '그룹 채팅';
        bodyText = `${nick}: ${clip(text)}`;
      } else {
        title = nick;
        bodyText = clip(text);
      }
      return {
        to, ttl: 86400,
        payload: { title, body: bodyText, url: `#/c/${body.convId}`, tag: `c-${body.convId}`, kind: 'message' },
      };
    });
  }
  if (type === 'call') {
    if (!SAFE_ID.test(body.callId || '')) throw httpError(400, '잘못된 통화');
    const call = await readDoc(`calls/${body.callId}`, idToken);
    if (!call || call.caller !== senderUid || call.status !== 'ringing') return [];
    const sender = await readDoc(`users/${senderUid}`, idToken);
    const cid = senderUid < call.callee ? `dm_${senderUid}_${call.callee}` : `dm_${call.callee}_${senderUid}`;
    return [{
      to: call.callee, ttl: 45,
      payload: {
        title: `${displayName(sender)}`,
        body: call.video ? '📹 영상 통화를 걸었어요' : '📞 음성 통화를 걸었어요',
        url: `#/c/${cid}`, tag: `call-${body.callId}`, kind: 'call', requireInteraction: true,
      },
    }];
  }
  if (type === 'follow') {
    if (!SAFE_ID.test(body.followee || '')) throw httpError(400, '잘못된 사용자');
    const f = await readDoc(`follows/${senderUid}_${body.followee}`, idToken);
    if (!f || f.follower !== senderUid) return [];
    const sender = await readDoc(`users/${senderUid}`, idToken);
    const name = (sender && sender.username) || '누군가';
    return [{
      to: body.followee, ttl: 86400,
      payload: {
        title: f.status === 'pending' ? '팔로우 요청' : '새 팔로워',
        body: f.status === 'pending' ? `${name}님이 팔로우를 요청했어요` : `${name}님이 회원님을 팔로우하기 시작했어요`,
        url: '#/activity', tag: `follow-${senderUid}`, kind: 'follow',
      },
    }];
  }
  if (type === 'question') {
    // 새 질문 → 받은 사람에게 (익명이면 보낸 사람을 밝히지 않음)
    if (!SAFE_ID.test(body.owner || '') || !SAFE_ID.test(body.qid || '')) throw httpError(400, '잘못된 질문');
    const q = await readDoc(`qna/${body.owner}/questions/${body.qid}`, idToken); // 보낸 사람만 읽을 수 있음
    if (!q || q.answered) return [];
    return [{
      to: body.owner, ttl: 86400,
      payload: { title: '새 질문이 왔어요', body: clip(q.text, 100), url: '#/u/me/qna', tag: `qna-${body.qid}`, kind: 'qna' },
    }];
  }
  if (type === 'answer') {
    // 답변 → 질문한 사람에게 (익명이 아닌 질문만)
    if (senderUid !== body.owner || !SAFE_ID.test(body.qid || '')) throw httpError(403, '답변할 수 없어요');
    const q = await readDoc(`qna/${body.owner}/questions/${body.qid}`, idToken);
    if (!q || !q.answered || q.anonymous || !q.author) return [];
    const owner = await readDoc(`users/${senderUid}`, idToken);
    return [{
      to: q.author, ttl: 86400,
      payload: { title: `${displayName(owner)}님이 질문에 답했어요`, body: clip(q.answer, 100), url: `#/u/${body.owner}/qna`, tag: `ans-${body.qid}`, kind: 'qna' },
    }];
  }
  throw httpError(400, '알 수 없는 알림 종류');
}

// ---------------------------------------------------------------------
//  구독(기기) 저장
// ---------------------------------------------------------------------
function validSubscription(s) {
  return s && typeof s.endpoint === 'string' && /^https:\/\//.test(s.endpoint) && s.endpoint.length < 1000
    && s.keys && typeof s.keys.p256dh === 'string' && typeof s.keys.auth === 'string';
}
async function getSubs(env, uid) {
  return (await env.SUBS.get(`subs:${uid}`, 'json')) || [];
}
async function saveSubscription(env, uid, sub) {
  const list = (await getSubs(env, uid)).filter((s) => s.endpoint !== sub.endpoint);
  list.unshift({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth } });
  await env.SUBS.put(`subs:${uid}`, JSON.stringify(list.slice(0, MAX_DEVICES_PER_USER)));
}
async function removeSubscription(env, uid, endpoint) {
  const list = await getSubs(env, uid);
  const next = list.filter((s) => s.endpoint !== endpoint);
  if (next.length !== list.length) await env.SUBS.put(`subs:${uid}`, JSON.stringify(next));
}

async function pushToUser(env, uid, payload, ttl) {
  const subs = await getSubs(env, uid);
  if (!subs.length) return 0;
  const vapid = await getVapidKeys(env);
  let sent = 0;
  const dead = [];
  for (const sub of subs) {
    try {
      const res = await sendWebPush(sub, JSON.stringify(payload), vapid, ttl);
      if (res.status === 404 || res.status === 410) dead.push(sub.endpoint); // 사라진 기기
      else if (res.ok) sent++;
    } catch { /* 한 기기 실패는 무시 */ }
  }
  if (dead.length) {
    const next = subs.filter((s) => !dead.includes(s.endpoint));
    await env.SUBS.put(`subs:${uid}`, JSON.stringify(next));
  }
  return sent;
}

// ---------------------------------------------------------------------
//  VAPID 키 (처음 한 번 자동으로 만들어 KV에 저장)
// ---------------------------------------------------------------------
let vapidCache = null;
async function getVapidKeys(env) {
  if (vapidCache) return vapidCache;
  let stored = await env.SUBS.get('vapid', 'json');
  if (!stored) {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
    const raw = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
    stored = { jwk, publicKey: b64urlEncode(raw) };
    await env.SUBS.put('vapid', JSON.stringify(stored));
  }
  const privateKey = await crypto.subtle.importKey('jwk', stored.jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  vapidCache = { privateKey, publicKey: stored.publicKey };
  return vapidCache;
}

async function vapidAuthHeader(endpoint, vapid) {
  const aud = new URL(endpoint).origin;
  const header = b64urlEncode(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64urlEncode(enc.encode(JSON.stringify({
    aud, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: APP_URL,
  })));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, vapid.privateKey, enc.encode(`${header}.${payload}`));
  return `vapid t=${header}.${payload}.${b64urlEncode(sig)}, k=${vapid.publicKey}`;
}

// ---------------------------------------------------------------------
//  웹 푸시 암호화 (RFC 8291, aes128gcm) 후 전송
// ---------------------------------------------------------------------
async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

async function encryptPayload(sub, plaintext) {
  const uaPublic = b64urlDecode(sub.keys.p256dh);
  const authSecret = b64urlDecode(sub.keys.auth);
  const local = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', local.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, local.privateKey, 256));

  // IKM = HKDF(auth_secret, ecdh_secret, "WebPush: info\0" || ua_public || as_public, 32)
  const prkKey = await hmac(authSecret, ecdhSecret);
  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic, new Uint8Array([1]));
  const ikm = await hmac(prkKey, keyInfo);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = (await hmac(prk, concat(enc.encode('Content-Encoding: aes128gcm\0'), new Uint8Array([1])))).slice(0, 16);
  const nonce = (await hmac(prk, concat(enc.encode('Content-Encoding: nonce\0'), new Uint8Array([1])))).slice(0, 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const padded = concat(plaintext, new Uint8Array([2])); // 마지막 레코드 표시
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, padded));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

async function sendWebPush(sub, payloadText, vapid, ttl = 86400) {
  const body = await encryptPayload(sub, enc.encode(payloadText));
  return fetch(sub.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await vapidAuthHeader(sub.endpoint, vapid),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(ttl),
      Urgency: 'high',
    },
    body,
  });
}


// ---------------------------------------------------------------------
//  아이디로 로그인 (이메일 인증을 마친 계정)
//  - 인증을 마치면 공개된 아이디 문서에서 이메일을 지워요 (남이 아이디로 이메일을 알아내지 못하게).
//  - 대신 이 서버(KV)가 "아이디 → 이메일"을 비공개로 기억하고,
//    아이디 + 비밀번호가 맞을 때만 그 이메일을 앱에 알려 줘서 로그인을 이어 가요.
// ---------------------------------------------------------------------
const LOGIN_NAME_RE = /^[a-z0-9._]{3,20}$/;
const MAX_LOGIN_FAILS = 8;          // 15분 동안 아이디당 8번까지 틀릴 수 있어요
const LOGIN_FAIL_WINDOW = 15 * 60;  // 초

async function registerLoginId(env, uid, idToken) {
  const p = await verifyIdToken(idToken);
  if (!p.email_verified || !p.email) throw httpError(400, '이메일 인증을 마친 계정만 등록할 수 있어요');
  const user = await readDoc(`users/${uid}`, idToken);
  const username = user && user.username;
  if (!username || !LOGIN_NAME_RE.test(username)) throw httpError(400, '아이디를 찾을 수 없어요');
  const owner = await readDoc(`usernames/${username}`, idToken);
  if (!owner || owner.uid !== uid) throw httpError(403, '내 아이디가 아니에요');
  const prev = await env.SUBS.get(`loginof:${uid}`);
  if (prev && prev !== username) await env.SUBS.delete(`login:${prev}`); // 아이디를 바꾼 경우 예전 것 지우기
  await env.SUBS.put(`login:${username}`, JSON.stringify({ email: p.email, uid }));
  await env.SUBS.put(`loginof:${uid}`, username);
}

async function removeLoginId(env, uid) {
  const prev = await env.SUBS.get(`loginof:${uid}`);
  if (prev) await env.SUBS.delete(`login:${prev}`);
  await env.SUBS.delete(`loginof:${uid}`);
}

async function loginById(env, body) {
  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');
  const apiKey = String(body.apiKey || '');
  if (!LOGIN_NAME_RE.test(username) || !password || !/^[A-Za-z0-9_-]{20,60}$/.test(apiKey)) return [{ error: 'bad request' }, 400];

  const entry = await env.SUBS.get(`login:${username}`, 'json');
  if (!entry) return [{ error: 'none' }, 404]; // 등록 안 된 아이디 (인증 전 계정·예전 계정)

  const failKey = `loginfail:${username}`;
  const fails = Number(await env.SUBS.get(failKey)) || 0;
  if (fails >= MAX_LOGIN_FAILS) return [{ error: 'too-many' }, 429];

  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${apiKey}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: entry.email, password, returnSecureToken: true }),
  });
  const data = await res.json().catch(() => ({}));
  let okUser = false;
  if (res.ok && data.idToken) {
    try { okUser = (await verifyIdToken(data.idToken)).sub === entry.uid; } catch { okUser = false; }
  }
  if (!okUser) {
    const msg = String(data?.error?.message || '');
    if (/TOO_MANY_ATTEMPTS/.test(msg)) return [{ error: 'too-many' }, 429];
    if (/USER_DISABLED/.test(msg)) return [{ error: 'disabled' }, 403];
    await env.SUBS.put(failKey, String(fails + 1), { expirationTtl: LOGIN_FAIL_WINDOW });
    return [{ error: 'wrong' }, 401];
  }
  if (fails) await env.SUBS.delete(failKey);
  return [{ email: entry.email }, 200];
}


// 집중모드: users/{uid}.focusUntil 이 지금보다 뒤면 집중하는 중
async function inFocusMode(uid, idToken) {
  if (!SAFE_ID.test(uid || '')) return false;
  try {
    const u = await readDoc(`users/${uid}`, idToken);
    const t = Date.parse((u && u.focusUntil) || '');
    return !!t && t > Date.now();
  } catch { return false; }
}
