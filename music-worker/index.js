// inbox 검색 서버 (음악 · 머핀 장소). inbox 사이트에서 온 요청만 받아요.
// - 음악: 아이폰에서 Apple 노래 검색이 막혀서, 이 서버가 대신 물어보고 결과만 돌려줘요.
// - 장소: 카카오 장소 검색에 대신 물어봐요. 열쇠(KAKAO_KEY)는 Cloudflare 의 비밀 값에만 있고 코드·앱에는 없어요.
//   ⚠️ 카카오 정책: 결과를 저장·캐시하면 안 돼요 → 그때그때 물어보고 바로 돌려주기만 해요.
const SITES = ['https://inboxmessenger.com', 'https://www.inboxmessenger.com'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

const KA = 'https://dapi.kakao.com/v2/local/';
const CATS = new Set(['MT1', 'CS2', 'PS3', 'SC4', 'AC5', 'PK6', 'OL7', 'SW8', 'BK9', 'CT1', 'AG2', 'PO3', 'AT4', 'AD5', 'FD6', 'CE7', 'HP8', 'PM9']);
const hits = new Map(); // 한 사람이 너무 많이 부르지 않게 (주소별 1분에 90번, 이 서버 안에서만 잠깐 기억)
function tooMany(ip) {
  const m = Math.floor(Date.now() / 60000), h = hits.get(ip);
  if (hits.size > 5000) hits.clear();
  if (!h || h.m !== m) { hits.set(ip, { m, n: 1 }); return false; }
  return ++h.n > 90;
}
const flat = (s) => String(s || '').replace(/\s+/g, '').toLowerCase();
const place = (d) => ({ id: d.id, n: d.place_name, cat: d.category_name, c: d.category_group_code, tel: d.phone, road: d.road_address_name, old: d.address_name, lng: +d.x, lat: +d.y, url: String(d.place_url || '').replace(/^http:/, 'https:') });
async function kakao(path, params, key) {
  const r = await fetch(`${KA}${path}.json?${new URLSearchParams(params)}`, { headers: { Authorization: `KakaoAK ${key}` }, cf: { cacheTtl: 0 } });
  if (!r.ok) throw Object.assign(new Error('kakao'), { status: r.status });
  return r.json();
}
// 장소 찾기: 이름이 똑같은 곳 → 보고 있는 곳 근처 → 전국 순서
async function findPlaces(q, key) {
  const num = (k, lo, hi) => { const v = parseFloat(q.get(k)); return v >= lo && v <= hi ? v : null; };
  const x = num('x', 124, 132), y = num('y', 32, 39.5), page = Math.min(3, Math.max(1, parseInt(q.get('page'), 10) || 1)), cat = q.get('cat') || '';
  const near = x != null && y != null ? { x, y } : null;
  if (CATS.has(cat)) {
    if (!near) return { items: [], end: true };
    const d = await kakao('search/category', { category_group_code: cat, ...near, radius: Math.round(num('r', 100, 20000) || 2000), sort: 'distance', size: 15, page }, key);
    return { items: d.documents.map(place), end: d.meta.is_end || page >= 3 };
  }
  const text = (q.get('q') || '').trim().slice(0, 80);
  if (!text) return { items: [], end: true };
  const dist = q.get('sort') === 'distance' && near;
  const asks = [near && kakao('search/keyword', { query: text, ...near, radius: 20000, sort: dist ? 'distance' : 'accuracy', size: 15, page }, key),
    dist ? null : kakao('search/keyword', { query: text, size: 15, page }, key),
    page === 1 && /\d/.test(text) ? kakao('search/address', { query: text, size: 5 }, key) : null];
  const [a, b, c] = await Promise.allSettled(asks), ok = (r) => (r.status === 'fulfilled' ? r.value : null);
  if (!ok(a) && !ok(b) && !ok(c)) throw (b.reason || a.reason || new Error('kakao'));
  const A = ok(a), B = ok(b), C = ok(c), named = B?.meta?.same_name?.selected_region; // '강남 맛집'처럼 지역을 적었으면 근처 결과는 빼기
  const nearBy = named ? [] : (A?.documents || []), all = B?.documents || [], want = flat(text);
  const exact = all.filter((d) => flat(d.place_name) === want || (d.category_group_code === 'SW8' && flat(d.place_name).startsWith(want)));
  const addr = (C?.documents || []).map((d) => ({ id: '', n: d.road_address?.address_name || d.address_name, b: d.road_address?.building_name || '', cat: '', c: 'ADDR', tel: '', road: d.road_address?.address_name || '', old: d.address?.address_name || d.address_name, lng: +d.x, lat: +d.y, url: '' }));
  const seen = new Set(), items = [...addr, ...[...exact, ...nearBy, ...all].map(place)].filter((p) => { const k = p.id || `${p.n}|${p.lat}|${p.lng}`; if (seen.has(k)) return false; seen.add(k); return true; });
  return { items, end: page >= 3 || ((named || !A || A.meta.is_end) && (!B || B.meta.is_end)) };
}

export default {
  async fetch(request, env = {}) {
    const url = new URL(request.url), origin = request.headers.get('Origin') || '';
    const headers = { 'Content-Type': 'application/json; charset=utf-8', Vary: 'Origin', ...(SITES.includes(origin) ? { 'Access-Control-Allow-Origin': origin } : {}) };
    const send = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers });
    if (request.method !== 'GET') return send({ error: 'not found' }, 404);
    if (url.pathname === '/') return send({ ok: true, message: '음악 검색 서버가 잘 작동하고 있어요', place: env.KAKAO_KEY ? '카카오 장소 검색 준비됨' : '카카오 열쇠(KAKAO_KEY)가 아직 없어요' });
    if (url.pathname === '/place') {
      if (!SITES.includes(origin)) return send({ error: 'inbox에서만 쓸 수 있어요' }, 403);
      headers['Cache-Control'] = 'no-store';
      if (!env.KAKAO_KEY) return send({ error: 'nokey' }, 503);
      if (tooMany(request.headers.get('CF-Connecting-IP') || '')) return send({ error: 'slow' }, 429);
      try { return send(await findPlaces(url.searchParams, env.KAKAO_KEY)); }
      catch (e) { return send({ error: `place ${e.status || ''}`.trim() }, e.status === 429 ? 429 : 502); }
    }
    if (url.pathname !== '/music') return send({ error: 'not found' }, 404);
    if (!SITES.includes(origin)) return send({ error: 'inbox에서만 쓸 수 있어요' }, 403);

    const q = url.searchParams, lookup = q.get('path') === 'lookup';
    const ask = new URLSearchParams({ country: /^[a-z]{2}$/.test(q.get('country') || '') ? q.get('country') : 'kr' });
    if (lookup) ask.set('id', (q.get('id') || '').replace(/\D/g, '').slice(0, 20));
    else {
      const term = (q.get('term') || '').trim().slice(0, 100);
      if (!term) return send({ results: [] });
      ask.set('term', term); ask.set('media', 'music'); ask.set('entity', 'song'); ask.set('limit', '25');
    }
    let last = 0;
    for (const p of lookup ? ['lookup'] : ['search', '/search']) {
      try {
        const r = await fetch(`https://itunes.apple.com/${p}?${ask}`, {
          redirect: 'manual', headers: { 'User-Agent': UA, Accept: 'application/json' },
          cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 3600, '300-599': 0 } },
        });
        last = r.status;
        if (!r.ok) continue;
        const d = JSON.parse(await r.text());
        return send({ results: (d.results || []).map((x) => ({ trackId: x.trackId, collectionId: x.collectionId, trackName: x.trackName, artistName: x.artistName, artworkUrl100: x.artworkUrl100 })) });
      } catch { /* 다음 주소로 */ }
    }
    // Apple 은 Cloudflare 서버를 막는 경우가 많아요 → 검색은 Deezer 에 한 번 더
    if (!lookup) {
      try {
        const r = await fetch(`https://api.deezer.com/search?${new URLSearchParams({ q: ask.get('term'), limit: '25' })}`, { cf: { cacheEverything: true, cacheTtlByStatus: { '200-299': 3600, '300-599': 0 } } });
        last = `${last}/${r.status}`;
        const d = r.ok ? JSON.parse(await r.text()) : null;
        if (d && Array.isArray(d.data) && d.data.length) return send({ results: d.data.map((x) => ({ dz: 1, trackId: x.id, trackName: x.title, artistName: x.artist && x.artist.name, artworkUrl100: x.album && (x.album.cover_medium || x.album.cover) })) });
      } catch { /* 실패 */ }
    }
    return send({ error: `music ${last}` }, 502);
  },
};
