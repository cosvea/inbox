// =====================================================================
//  머핀 지도 연결 (inbox 메시지 탭 ↔ 지도)
//  메시지 탭에서 손가락을 왼쪽 → 오른쪽으로 밀면 지도가 왼쪽에서 따라 들어와요.
//  지도 오른쪽 위 종이비행기 버튼을 누르면(또는 뒤로 가기) 다시 메시지로 돌아가요.
//  지도 화면은 map.html 이고, 처음 열 때 불러온 뒤로는 켜 둔 채로 유지해요.
//  app.js는 건드리지 않아요 (이 파일만 따로 붙어서 작동)
// =====================================================================
(() => {
  const MAP_URL = 'map.html';
  const isInboxTab = () => /^(#\/?)?$/.test(location.hash || '');
  const isWide = () => matchMedia('(min-width: 900px)').matches; // 태블릿 나란히 보기에서는 끔
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ── 지도 패널 ──
  const css = document.createElement('style');
  css.textContent = `
  #muffin{position:fixed;inset:0;z-index:2147483000;transform:translate3d(-100%,0,0);visibility:hidden;will-change:transform;
    background:#a3f6f9;box-shadow:8px 0 30px rgba(0,0,0,.18);touch-action:none}
  #muffin.on{visibility:visible}
  #muffin iframe{position:absolute;inset:0;width:100%;height:100%;border:0;display:block;background:transparent}
  #muffin .mf-wait{position:absolute;inset:0;display:grid;place-items:center;pointer-events:none;transition:opacity .3s}
  #muffin .mf-wait i{width:34px;height:34px;border-radius:50%;border:3px solid rgba(255,255,255,.7);border-top-color:#e6261f;animation:mfspin .9s linear infinite}
  #muffin.ready .mf-wait{opacity:0}
  @keyframes mfspin{to{transform:rotate(360deg)}}
  #muffin-dim{position:fixed;inset:0;z-index:2147482999;background:#000;opacity:0;pointer-events:none;visibility:hidden}
  #muffin-dim.on{visibility:visible}`;
  document.head.appendChild(css);
  const panel = document.createElement('div'); panel.id = 'muffin'; panel.setAttribute('aria-hidden', 'true');
  panel.innerHTML = '<div class="mf-wait"><i></i></div>';
  const dim = document.createElement('div'); dim.id = 'muffin-dim';
  document.body.append(dim, panel);

  // 지도가 보이는 동안에는 아이폰이 화면 맨 위(시계·배터리 줄)에 깔아 주는 색을 지도 하늘색으로 바꿔요.
  // 안 그러면 앱 색(라이트=흰색, 다크=검정)이 위에 뿌옇게 번져 보여요. 지도를 닫으면 원래대로 돌려놔요.
  const MAP_SKY = '#a3f6f9';
  let saved = null;
  function tint(on) {
    const de = document.documentElement, metas = [...document.querySelectorAll('meta[name="theme-color"]')];
    if (on && !saved) {
      saved = { metas: metas.map((m) => [m, m.content]), html: de.style.backgroundColor, body: document.body.style.backgroundColor };
      metas.forEach((m) => { m.content = MAP_SKY; });
      de.style.backgroundColor = MAP_SKY; document.body.style.backgroundColor = MAP_SKY;
    } else if (!on && saved) {
      saved.metas.forEach(([m, c]) => { m.content = c; });
      de.style.backgroundColor = saved.html; document.body.style.backgroundColor = saved.body;
      saved = null;
      window.__syncTopTint?.(); // 지도를 닫으면 지금 보이는 화면 색으로 다시 맞춤
    }
  }
  new MutationObserver(() => tint(panel.classList.contains('on'))).observe(panel, { attributes: true, attributeFilter: ['class'] });

  let frame = null, open = false;
  function load() {
    if (frame) return;
    frame = document.createElement('iframe');
    frame.src = MAP_URL; frame.title = '지도';
    frame.allow = 'geolocation';
    panel.appendChild(frame);
  }
  const W = () => window.innerWidth || 1;
  function place(x, animate, dur = 300) {
    const ease = `transform ${dur}ms cubic-bezier(.2,.8,.2,1)`;
    panel.style.transition = animate ? ease : 'none';
    dim.style.transition = animate ? `opacity ${dur}ms ease` : 'none';
    panel.style.transform = `translate3d(${x}px,0,0)`;
    dim.style.opacity = String(Math.max(0, Math.min(1, (x + W()) / W())) * 0.25);
  }
  function show(dur = 300) {
    load(); open = true;
    panel.classList.add('on'); dim.classList.add('on'); panel.setAttribute('aria-hidden', 'false');
    place(0, !reduce, dur);
    try { history.pushState({ muffin: 1 }, ''); } catch { /* 무시 */ }
    setTimeout(() => frame?.contentWindow?.postMessage({ type: 'muffin:shown' }, location.origin), dur + 20);
  }
  function hide(fromBack = false, dur = 280) {
    if (!open) return; open = false;
    place(-W(), !reduce, dur);
    panel.setAttribute('aria-hidden', 'true');
    setTimeout(() => { if (!open) { panel.classList.remove('on'); dim.classList.remove('on'); } }, reduce ? 0 : dur + 20);
    if (!fromBack) { try { if (history.state && history.state.muffin) history.back(); } catch { /* 무시 */ } }
  }
  addEventListener('popstate', () => { if (open) hide(true); });
  addEventListener('message', (e) => {
    if (e.origin !== location.origin || !frame || e.source !== frame.contentWindow) return;
    const d = e.data || {};
    if (d.type === 'muffin:ready') panel.classList.add('ready');
    else if (d.type === 'muffin:close') hide();
    else if (d.type === 'muffin:profile' && typeof d.uid === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(d.uid)) {
      hide(); setTimeout(() => { location.hash = `#/u/${d.uid}`; }, 320);
    }
  });

  // ── 메시지 탭에서 오른쪽으로 밀기 → 지도가 따라 들어옴 ──
  // inbox의 탭 넘기기보다 먼저 받아서, '메시지 탭 + 오른쪽으로 미는 경우'만 가져가요 (나머지는 inbox가 그대로 처리)
  let sx = 0, sy = 0, st = 0, mode = null, dx = 0;
  const skip = (t) => t.closest?.('input, textarea, select, [contenteditable], .story-tray, .no-tab-swipe, .sheet, dialog, #muffin');
  document.addEventListener('touchstart', (e) => {
    mode = null;
    if (open || isWide() || !isInboxTab() || e.touches.length !== 1 || skip(e.target) || !document.getElementById('view')?.contains(e.target)) { mode = 'off'; return; }
    const t = e.touches[0]; sx = t.clientX; sy = t.clientY; st = performance.now(); dx = 0;
  }, { capture: true, passive: true });
  document.addEventListener('touchmove', (e) => {
    if (mode === 'off') return;
    const t = e.touches[0], mx = t.clientX - sx, my = t.clientY - sy;
    if (mode === null) {
      if (Math.abs(mx) < 10 && Math.abs(my) < 10) return;
      if (mx > 0 && Math.abs(mx) > Math.abs(my) * 1.3) { mode = 'map'; sx = t.clientX; load(); panel.classList.add('on'); dim.classList.add('on'); }
      else { mode = 'off'; return; }
    }
    e.stopImmediatePropagation(); if (e.cancelable) e.preventDefault();
    dx = Math.max(0, t.clientX - sx);
    place(-W() + dx, false);
  }, { capture: true, passive: false });
  const end = (e) => {
    if (mode !== 'map') { mode = null; return; }
    e.stopImmediatePropagation(); mode = null;
    const v = dx / Math.max(1, performance.now() - st);
    if (dx > W() * 0.33 || (v > 0.5 && dx > 40)) {
      const left = W() - dx; show(Math.round(Math.max(160, Math.min(320, v > 0.3 ? left / (v * 1.4) : left / 1.6))));
    } else { place(-W(), true, 240); setTimeout(() => { if (!open) { panel.classList.remove('on'); dim.classList.remove('on'); } }, 260); }
  };
  document.addEventListener('touchend', end, { capture: true });
  document.addEventListener('touchcancel', end, { capture: true });

  // 컴퓨터: 메시지 탭에서 Alt+M 으로 열고 닫기
  addEventListener('keydown', (e) => { if (e.altKey && (e.key === 'm' || e.key === 'M')) { e.preventDefault(); open ? hide() : (isInboxTab() && show()); } });

  // 메시지 탭에 있을 때 잠깐 쉬는 틈에 지도를 미리 불러 둬서, 처음 밀 때도 바로 보이게 함
  const preload = () => { if (!frame && isInboxTab() && !isWide()) (window.requestIdleCallback || setTimeout)(load, { timeout: 4000 }); };
  setTimeout(preload, 5000);
  addEventListener('hashchange', () => { if (open && !isInboxTab()) hide(true); });
})();
