// inbox 음악 검색 서버: 아이폰에서 Apple 노래 검색이 막혀서, 이 서버가 대신 물어보고 결과만 돌려줘요.
// 비밀 키나 저장소는 쓰지 않아요. inbox 사이트에서 온 요청만 받아요.
const SITES = ['https://inboxmessenger.com', 'https://www.inboxmessenger.com'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';

export default {
  async fetch(request) {
    const url = new URL(request.url), origin = request.headers.get('Origin') || '';
    const headers = { 'Content-Type': 'application/json; charset=utf-8', Vary: 'Origin', ...(SITES.includes(origin) ? { 'Access-Control-Allow-Origin': origin } : {}) };
    const send = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers });
    if (request.method !== 'GET') return send({ error: 'not found' }, 404);
    if (url.pathname === '/') return send({ ok: true, message: '음악 검색 서버가 잘 작동하고 있어요' });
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
