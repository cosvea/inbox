// =====================================================================
//  얼굴 필터: 얼굴 위치를 폰 안에서 찾아서(MediaPipe) 그 위에 그림을 얹어요.
//  · 사진·영상·얼굴 정보는 저장하거나 밖으로 보내지 않아요 (필요한 파일도 모두 우리 사이트 ar/ 안에 있어요)
//  · 그림은 모두 코드로 그려요. 좌표: 두 눈 가운데가 (0,0), 얼굴 너비가 1, 오른쪽 +x, 아래 +y (고개 기울기는 미리 맞춰 둠)
// =====================================================================
const BASE = new URL('./ar/', import.meta.url).href;
let lm = null, mode = 'VIDEO', loading = null, lastTs = 0, prev = [];

export async function load() {
  if (lm) return;
  if (!loading) loading = (async () => {
    const { FaceLandmarker } = await import(BASE + 'vision_bundle.mjs');
    const files = { wasmLoaderPath: BASE + 'vision_wasm_internal.js', wasmBinaryPath: BASE + 'vision_wasm_internal.wasm' };
    const opt = (delegate) => ({ baseOptions: { modelAssetPath: BASE + 'face_landmarker.task', delegate }, runningMode: 'VIDEO', numFaces: 3, minFaceDetectionConfidence: 0.5, minTrackingConfidence: 0.5 });
    try { lm = await FaceLandmarker.createFromOptions(files, opt('GPU')); } catch (e) { console.warn('얼굴 필터 GPU', e); lm = await FaceLandmarker.createFromOptions(files, opt('CPU')); }
    mode = 'VIDEO'; prev = [];
  })().finally(() => { loading = null; });
  await loading;
}
export function release() { try { lm?.close(); } catch { /* 무시 */ } lm = null; prev = []; try { gl?.gl.getExtension('WEBGL_lose_context')?.loseContext(); } catch { /* 무시 */ } gl = null; }

// 보정에 쓰는 테두리: 얼굴 · 눈 · 눈썹 · 입술
const OVAL = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
const HOLES = [[263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466], [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246], [276, 283, 282, 295, 285, 336, 296, 334, 293, 300], [46, 53, 52, 65, 55, 107, 66, 105, 63, 70]];
const LIP = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 409, 270, 269, 267, 0, 37, 39, 40, 185], MOUTH = [78, 95, 88, 178, 87, 14, 317, 402, 318, 324, 308, 415, 310, 311, 312, 13, 82, 81, 80, 191];
const JAW = [[132, 0.5], [172, 1], [136, 1], [150, 0.7], [361, 0.5], [397, 1], [365, 1], [379, 0.7]];
const USE = [...new Set([1, 10, 13, 14, 33, 50, 61, 133, 145, 152, 159, 234, 263, 280, 291, 362, 374, 386, 454, ...OVAL, ...HOLES.flat(), ...LIP, ...MOUTH])];
const toFace = (pts, w, h) => { const f = {}; USE.forEach((i) => { f[i] = [pts[i].x * w, pts[i].y * h]; }); return f; };
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
// 떨림 줄이기: 조금 움직이면 부드럽게, 많이 움직이면 바로 따라감
function smooth(faces) {
  const out = faces.map((f) => {
    const size = dist(f[234], f[454]) || 1;
    const old = prev.find((o) => dist(o[1], f[1]) < size * 0.6);
    if (!old) return f;
    const k = Math.min(1, Math.max(0.35, dist(old[1], f[1]) / (size * 0.05)));
    const g = {}; for (const i of USE) g[i] = [old[i][0] + (f[i][0] - old[i][0]) * k, old[i][1] + (f[i][1] - old[i][1]) * k];
    return g;
  });
  prev = out; return out;
}
export function detectVideo(video) {
  if (!lm || mode !== 'VIDEO') return [];
  const ts = Math.max(lastTs + 1, Math.round(performance.now())); lastTs = ts;
  const r = lm.detectForVideo(video, ts);
  return smooth((r.faceLandmarks || []).map((p) => toFace(p, video.videoWidth, video.videoHeight)));
}
export async function detectStill(canvas) {
  if (!lm) return [];
  if (mode !== 'IMAGE') { await lm.setOptions({ runningMode: 'IMAGE' }); mode = 'IMAGE'; }
  const r = lm.detect(canvas);
  return (r.faceLandmarks || []).map((p) => toFace(p, canvas.width, canvas.height));
}
export async function backToVideo() { if (lm && mode !== 'VIDEO') { await lm.setOptions({ runningMode: 'VIDEO' }); mode = 'VIDEO'; prev = []; } }

// =====================================================================
//  보정: 피부 결 · 톤 · 눈 · 얼굴선 · 입술 (0~1). 그래픽 칩(WebGL)으로 한 번에 처리해요.
//  · 눈썹·눈·입술은 뭉개지지 않게 빼고, 피부 결은 다 지우지 않고 조금 남겨서 자연스럽게
//  · 피부색을 다른 색으로 바꾸지 않고 밝기만 살짝 올려요
// =====================================================================
export const LIP_COLORS = [['rose', '#d2486a'], ['coral', '#f0665a'], ['red', '#c81e34'], ['nude', '#b5685c'], ['berry', '#8e2a4e']];
export const BEAUTY_KEYS = ['smooth', 'tone', 'eyes', 'slim', 'lip'];
export const beautyOn = (b) => !!b && BEAUTY_KEYS.some((k) => b[k] > 0);
let gl = null;
const VS = `#version 300 es
in vec2 a; out vec2 v; void main(){ v = vec2(a.x*.5+.5, .5-a.y*.5); gl_Position = vec4(a,0.,1.); }`;
const FS = `#version 300 es
precision highp float; in vec2 v; out vec4 o;
uniform sampler2D t, m; uniform vec2 px; uniform float S, kS, kT, kL; uniform vec3 lip;
uniform int ne, nj; uniform vec4 e[6]; uniform vec4 j[24]; uniform float jr[24];
float lum(vec3 c){ return dot(c, vec3(.299,.587,.114)); }
void main(){
  vec2 p = v*px, q = p; float wsum = 0.; vec2 mv = vec2(0.);
  for(int i=0;i<24;i++){ if(i>=nj) break; vec2 d = p-j[i].xy; float r2 = jr[i]*jr[i], d2 = dot(d,d); if(d2<r2){ float w = 1.-d2/r2; w = w*w; mv += j[i].zw*w; wsum += w; } }
  q -= mv/max(1., wsum);
  for(int i=0;i<6;i++){ if(i>=ne) break; vec2 d = q-e[i].xy; float R = e[i].z, l = length(d); if(l<R){ float w = 1.-(l*l)/(R*R); q = e[i].xy + d*(1.-e[i].w*w*w); } }
  vec2 u = q/px; vec3 c = texture(t,u).rgb;
  // m: 파랑 = 얼굴 둘레(아주 부드럽게), 빨강 = 눈·눈썹·입술(건드리지 않을 곳), 초록 = 입술
  vec2 f = vec2(S*.016)/px;
  float hole = texture(m,u).r*.4+(texture(m,u+f*vec2(1.,0.)).r+texture(m,u-f*vec2(1.,0.)).r+texture(m,u+f*vec2(0.,1.)).r+texture(m,u-f*vec2(0.,1.)).r)*.15;
  float face = texture(m,u).b;
  float cr = .5+.5*c.r-.419*c.g-.081*c.b, cb = .5-.169*c.r-.331*c.g+.5*c.b;
  float gate = mix(.12,1.,1.-smoothstep(.09,.2,length(vec2(cr-.585,(cb-.43)*.9))))*smoothstep(.07,.2,lum(c));
  float sk = face*(1.-clamp(hole*1.15,0.,1.))*gate;
  if(sk>.003){
    float R = S*.03, Y = lum(c), w = 1.; vec3 sum = c;
    for(int i=0;i<32;i++){ float a = float(i)*2.39996, r = R*sqrt((float(i)+.7)/32.); vec3 s = texture(t, u+vec2(cos(a),sin(a))*r/px).rgb; float dl = lum(s)-Y, k = exp(-dl*dl/.03); sum += s*k; w += k; }
    vec3 b = sum/w; vec3 sm = b+(vec3(Y)-vec3(lum(b)))*.2+(c-b-(vec3(Y)-vec3(lum(b))))*.1; // 밝기 결은 조금, 붉은 기는 더 많이 고르게
    c = mix(c, sm, clamp(kS*1.05,0.,1.)*sk);
    vec3 lit = pow(c, vec3(1./(1.+.3*kT))); lit = mix(lit, vec3(lum(lit)), -.1*kT);
    c = mix(c, lit, sk);
  }
  float lp = texture(m,u).g*.4; vec2 g = vec2(S*.007)/px;
  lp += (texture(m,u+g*vec2(1.,0.)).g+texture(m,u-g*vec2(1.,0.)).g+texture(m,u+g*vec2(0.,1.)).g+texture(m,u-g*vec2(0.,1.)).g)*.15;
  if(lp>.01){ float Y = lum(c); vec3 dye = lip*(.42+Y*1.15)+vec3(smoothstep(.62,.95,Y))*.35; c = mix(c, clamp(dye,0.,1.), lp*kL*.62); }
  o = vec4(c,1.);
}`;
function glInit() {
  const cv = document.createElement('canvas'), g = cv.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: true, antialias: false });
  if (!g) throw new Error('no-webgl');
  const sh = (t, s) => { const x = g.createShader(t); g.shaderSource(x, s); g.compileShader(x); if (!g.getShaderParameter(x, g.COMPILE_STATUS)) throw new Error(g.getShaderInfoLog(x)); return x; };
  const p = g.createProgram(); g.attachShader(p, sh(g.VERTEX_SHADER, VS)); g.attachShader(p, sh(g.FRAGMENT_SHADER, FS)); g.linkProgram(p);
  if (!g.getProgramParameter(p, g.LINK_STATUS)) throw new Error(g.getProgramInfoLog(p));
  g.useProgram(p); g.bindBuffer(g.ARRAY_BUFFER, g.createBuffer()); g.bufferData(g.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), g.STATIC_DRAW);
  const a = g.getAttribLocation(p, 'a'); g.enableVertexAttribArray(a); g.vertexAttribPointer(a, 2, g.FLOAT, false, 0, 0);
  const tex = () => { const x = g.createTexture(); g.bindTexture(g.TEXTURE_2D, x); for (const [k, v] of [[g.TEXTURE_MIN_FILTER, g.LINEAR], [g.TEXTURE_MAG_FILTER, g.LINEAR], [g.TEXTURE_WRAP_S, g.CLAMP_TO_EDGE], [g.TEXTURE_WRAP_T, g.CLAMP_TO_EDGE]]) g.texParameteri(g.TEXTURE_2D, k, v); return x; };
  const U = {}; for (const n of ['t', 'm', 'px', 'S', 'kS', 'kT', 'kL', 'lip', 'ne', 'nj', 'e', 'j', 'jr']) U[n] = g.getUniformLocation(p, n);
  g.uniform1i(U.t, 0); g.uniform1i(U.m, 1);
  gl = { gl: g, cv, U, src: tex(), msk: tex(), mask: document.createElement('canvas') };
}
// src(영상·캔버스)를 w×h 로 보정해서 캔버스로 돌려줘요. faces 는 sw×sh 좌표
export function beautify(src, sw, sh, w, h, faces, b) {
  if (!gl || gl.gl.isContextLost()) glInit();
  const { gl: g, cv, U, mask } = gl, k = w / sw;
  if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
  g.viewport(0, 0, w, h);
  g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, gl.src); g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, src);
  const mk = 512 / Math.max(sw, sh), mw = Math.max(2, Math.round(sw * mk)), mh = Math.max(2, Math.round(sh * mk));
  if (mask.width !== mw || mask.height !== mh) { mask.width = mw; mask.height = mh; }
  const x = mask.getContext('2d'); x.fillStyle = '#000'; x.fillRect(0, 0, mw, mh); x.lineJoin = 'round';
  const poly = (f, idx, col, grow = 0) => { x.beginPath(); idx.forEach((i, n) => (n ? x.lineTo(f[i][0] * mk, f[i][1] * mk) : x.moveTo(f[i][0] * mk, f[i][1] * mk))); x.closePath(); x.fillStyle = col; x.fill(); if (grow) { x.strokeStyle = col; x.lineWidth = grow; x.stroke(); } };
  const E = [], J = [], JR = []; let S = 1;
  for (const f of faces.slice(0, 3)) {
    const s = Math.max(dist(f[234], f[454]), dist(f[10], f[152]) * 0.86), m = s * mk; S = Math.max(S, s * k);
    x.globalCompositeOperation = 'lighter';
    const top = f[10], bot = f[152], L0 = dist(top, bot) || 1, ux = (top[0] - bot[0]) / L0, uy = (top[1] - bot[1]) / L0, cx = (top[0] + bot[0]) / 2 + ux * s * 0.1, cy = (top[1] + bot[1]) / 2 + uy * s * 0.1;
    x.save(); x.translate(cx * mk, cy * mk); x.rotate(Math.atan2(ux, -uy)); x.scale(m * 0.66, m * 0.86);
    const rg = x.createRadialGradient(0, 0, 0.62, 0, 0, 1); rg.addColorStop(0, '#00f'); rg.addColorStop(0.45, 'rgba(0,0,255,.62)'); rg.addColorStop(1, 'rgba(0,0,255,0)'); x.fillStyle = rg; x.beginPath(); x.arc(0, 0, 1, 0, TAU); x.fill(); x.restore();
    HOLES.forEach((q) => poly(f, q, '#f00', m * 0.03)); poly(f, LIP, '#ff0000', m * 0.012); poly(f, LIP, '#0f0'); x.globalCompositeOperation = 'multiply'; poly(f, MOUTH, '#f0f'); x.globalCompositeOperation = 'source-over';
    const mid = (p, q) => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
    for (const [p, q, t, u] of [[33, 133, 159, 145], [263, 362, 386, 374]]) { const o = mid(mid(f[p], f[q]), mid(f[t], f[u])); E.push(o[0] * k, o[1] * k, s * k * 0.185, 0.2 * (b.eyes || 0)); }
    const ctr = mid(f[1], f[14]);
    for (const [i, q] of JAW) { const dx = ctr[0] - f[i][0], dy = ctr[1] - f[i][1], L = Math.hypot(dx, dy) || 1, mv = s * 0.046 * (b.slim || 0) * q; J.push(f[i][0] * k, f[i][1] * k, (dx / L) * mv * k, (dy / L) * mv * k * 0.6); JR.push(s * k * 0.25); }
  }
  g.activeTexture(g.TEXTURE1); g.bindTexture(g.TEXTURE_2D, gl.msk); g.texImage2D(g.TEXTURE_2D, 0, g.RGBA, g.RGBA, g.UNSIGNED_BYTE, mask);
  g.uniform2f(U.px, w, h); g.uniform1f(U.S, S); g.uniform1f(U.kS, b.smooth || 0); g.uniform1f(U.kT, b.tone || 0); g.uniform1f(U.kL, b.lip || 0);
  const hex = (LIP_COLORS.find((q) => q[0] === b.lipColor) || LIP_COLORS[0])[1]; g.uniform3f(U.lip, ...[1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255));
  const ne = b.eyes > 0 ? E.length / 4 : 0, nj = b.slim > 0 ? JR.length : 0; g.uniform1i(U.ne, ne); g.uniform1i(U.nj, nj);
  if (ne) g.uniform4fv(U.e, E); if (nj) { g.uniform4fv(U.j, J); g.uniform1fv(U.jr, JR); }
  g.drawArrays(g.TRIANGLES, 0, 3);
  return cv;
}

// ── 그리기 도우미 ──
const TAU = Math.PI * 2;
let c = null, T = 0;
const ell = (x, y, rx, ry, rot = 0) => { c.beginPath(); c.ellipse(x, y, rx, ry, rot, 0, TAU); };
const fill = (s) => { c.fillStyle = s; c.fill(); };
const line = (s, w) => { c.strokeStyle = s; c.lineWidth = w; c.lineCap = 'round'; c.lineJoin = 'round'; c.stroke(); };
const lin = (x0, y0, x1, y1, ...st) => { const g = c.createLinearGradient(x0, y0, x1, y1); st.forEach((s, i) => g.addColorStop(i / (st.length - 1), s)); return g; };
const rad = (x, y, r0, r1, ...st) => { const g = c.createRadialGradient(x, y, r0, x, y, r1); st.forEach((s, i) => g.addColorStop(i / (st.length - 1), s)); return g; };
const at = (x, y, rot, sx, sy, f) => { c.save(); c.translate(x, y); c.rotate(rot); c.scale(sx, sy); f(); c.restore(); };
const heart = (s) => { c.beginPath(); c.moveTo(0, s * 0.9); c.bezierCurveTo(-s * 1.5, -s * 0.05, -s * 0.95, -s * 1.15, 0, -s * 0.42); c.bezierCurveTo(s * 0.95, -s * 1.15, s * 1.5, -s * 0.05, 0, s * 0.9); c.closePath(); };
const spark = (x, y, s, col) => { c.beginPath(); c.moveTo(x, y - s); c.quadraticCurveTo(x, y, x + s, y); c.quadraticCurveTo(x, y, x, y + s); c.quadraticCurveTo(x, y, x - s, y); c.quadraticCurveTo(x, y, x, y - s); fill(col); };
const soft = (blur = 0.03, a = 0.28, y = 0.015) => { c.shadowColor = `rgba(40,20,30,${a})`; c.shadowBlur = blur * c.__s; c.shadowOffsetY = y * c.__s; };
const blush = (F, col = '255,110,140', a = 0.42, r = 0.15) => { for (const i of [50, 280]) { const [x, y] = F.p(i); ell(x, y + 0.02, r, r * 0.72); fill(rad(x, y + 0.02, 0, r, `rgba(${col},${a})`, `rgba(${col},${a * 0.55})`, `rgba(${col},0)`)); } };
const whiskers = (F, col) => { const [nx, ny] = F.p(1); for (const s of [-1, 1]) for (const k of [-1, 0, 1]) { c.beginPath(); c.moveTo(nx + s * 0.17, ny + 0.045 + k * 0.035); c.quadraticCurveTo(nx + s * 0.32, ny + 0.03 + k * 0.06, nx + s * 0.47, ny + 0.045 + k * 0.1); line(col, 0.011); } };
// 머리 위 장식: 이마 점을 따라 움직이고, 고개를 돌리면 폭이 살짝 줄어요
const head = (F, f) => { const [x, y] = F.p(10); at(x, y + 0.35, 0, 1 - Math.min(0.3, Math.abs(F.yaw) * 0.7), 1, f); };

const DRAW = {
  rabbit(F) {
    blush(F);
    head(F, () => { for (const s of [-1, 1]) at(s * 0.2, -0.55, s * (0.16 + Math.sin(T * 2.2 + s) * 0.035), 1, 1, () => {
      soft();
      c.beginPath(); c.moveTo(-0.11, 0.08); c.bezierCurveTo(-0.2, -0.28, -0.13, -0.72, 0.01, -0.74); c.bezierCurveTo(0.15, -0.72, 0.2, -0.28, 0.11, 0.08); c.closePath(); fill(lin(0, -0.74, 0, 0.08, '#ffffff', '#fff4f7', '#f4e2ea')); c.shadowColor = 'transparent';
      c.beginPath(); c.moveTo(-0.05, 0); c.bezierCurveTo(-0.11, -0.26, -0.07, -0.6, 0.01, -0.62); c.bezierCurveTo(0.09, -0.6, 0.12, -0.26, 0.06, 0); c.closePath(); fill(lin(0, -0.62, 0, 0, '#ffb3c9', '#ffc9d8', 'rgba(255,214,226,.3)'));
    }); });
    whiskers(F, 'rgba(255,255,255,.92)');
    const [nx, ny] = F.p(1); at(nx, ny + 0.01, 0, 1, 0.85, () => { heart(0.062); fill('#ff86a6'); ell(-0.018, -0.02, 0.016, 0.01, -0.5); fill('rgba(255,255,255,.75)'); });
  },
  cat(F) {
    blush(F, '255,140,110', 0.34);
    head(F, () => { for (const s of [-1, 1]) at(s * 0.31, -0.56, s * (0.24 + Math.max(0, Math.sin(T * 1.7 + s * 2)) ** 8 * 0.12), 1, 1, () => {
      soft();
      c.beginPath(); c.moveTo(-0.2, 0.14); c.quadraticCurveTo(-0.15, -0.2, -0.03, -0.33); c.quadraticCurveTo(0.02, -0.37, 0.06, -0.32); c.quadraticCurveTo(0.17, -0.17, 0.2, 0.14); c.quadraticCurveTo(0, 0.05, -0.2, 0.14); c.closePath(); fill(lin(0, -0.35, 0, 0.14, '#4a3f4b', '#3a313c', '#2c252e')); c.shadowColor = 'transparent';
      c.beginPath(); c.moveTo(-0.105, 0.05); c.quadraticCurveTo(-0.07, -0.13, 0.01, -0.23); c.quadraticCurveTo(0.09, -0.12, 0.115, 0.05); c.quadraticCurveTo(0, 0, -0.105, 0.05); fill(lin(0, -0.23, 0, 0.05, '#ff9db6', '#ffc4d2'));
    }); });
    whiskers(F, 'rgba(45,36,46,.85)');
    const [nx, ny] = F.p(1); c.beginPath(); c.moveTo(nx - 0.052, ny - 0.025); c.quadraticCurveTo(nx, ny - 0.045, nx + 0.052, ny - 0.025); c.quadraticCurveTo(nx + 0.035, ny + 0.03, nx, ny + 0.042); c.quadraticCurveTo(nx - 0.035, ny + 0.03, nx - 0.052, ny - 0.025); fill('#3a313c'); ell(nx - 0.018, ny - 0.017, 0.014, 0.007, -0.2); fill('rgba(255,255,255,.6)');
  },
  dog(F) {
    head(F, () => { for (const s of [-1, 1]) at(s * 0.4, -0.52, s * (0.05 + Math.sin(T * 2.6) * 0.03 * s), s, 1, () => {
      soft();
      c.beginPath(); c.moveTo(-0.16, 0.0); c.bezierCurveTo(-0.12, -0.17, 0.12, -0.2, 0.21, -0.02); c.bezierCurveTo(0.32, 0.18, 0.31, 0.5, 0.18, 0.53); c.bezierCurveTo(0.05, 0.54, 0.06, 0.26, -0.01, 0.12); c.bezierCurveTo(-0.05, 0.05, -0.12, 0.05, -0.16, 0); c.closePath(); fill(lin(0, -0.2, 0.2, 0.5, '#b5794a', '#9a6238', '#7a4a29')); c.shadowColor = 'transparent';
      c.beginPath(); c.moveTo(0.07, 0.06); c.bezierCurveTo(0.17, 0.05, 0.24, 0.3, 0.18, 0.44); c.bezierCurveTo(0.11, 0.42, 0.13, 0.2, 0.07, 0.06); fill('rgba(70,38,18,.35)');
    }); });
    const [nx, ny] = F.p(1); soft(0.02, 0.3, 0.01);
    c.beginPath(); c.moveTo(nx - 0.115, ny - 0.03); c.bezierCurveTo(nx - 0.09, ny - 0.1, nx + 0.09, ny - 0.1, nx + 0.115, ny - 0.03); c.bezierCurveTo(nx + 0.11, ny + 0.05, nx + 0.04, ny + 0.085, nx, ny + 0.085); c.bezierCurveTo(nx - 0.04, ny + 0.085, nx - 0.11, ny + 0.05, nx - 0.115, ny - 0.03); fill(lin(0, ny - 0.1, 0, ny + 0.08, '#4b4044', '#1f191b')); c.shadowColor = 'transparent';
    ell(nx - 0.04, ny - 0.045, 0.034, 0.016, -0.3); fill('rgba(255,255,255,.65)');
    for (const s of [-1, 1]) for (const [dx, dy] of [[0.17, 0.09], [0.22, 0.13], [0.24, 0.08]]) { ell(nx + s * dx, ny + dy, 0.009, 0.009); fill('rgba(70,42,24,.6)'); }
    // 입을 벌리면 혀가 쏙
    const open = Math.min(1, Math.max(0, (F.mouth - 0.05) / 0.1));
    if (open > 0) { const [mx, my] = F.p(14); const L = 0.12 + open * 0.24, w = 0.085; c.beginPath(); c.moveTo(mx - w, my - 0.02); c.bezierCurveTo(mx - w * 1.15, my + L * 0.7, mx - w * 0.9, my + L, mx, my + L); c.bezierCurveTo(mx + w * 0.9, my + L, mx + w * 1.15, my + L * 0.7, mx + w, my - 0.02); c.quadraticCurveTo(mx, my - 0.05, mx - w, my - 0.02); fill(lin(0, my, 0, my + L, '#e8516e', '#ff8aa1')); c.beginPath(); c.moveTo(mx, my); c.lineTo(mx, my + L * 0.66); line('rgba(180,40,70,.55)', 0.012); }
  },
  heartglass(F) {
    const e = [F.eyeL, F.eyeR];
    c.beginPath(); c.moveTo(e[0][0] + 0.12, e[0][1] - 0.02); c.quadraticCurveTo((e[0][0] + e[1][0]) / 2, e[0][1] - 0.07, e[1][0] - 0.12, e[1][1] - 0.02); line('#c81745', 0.026);
    for (const s of [0, 1]) { const [x, y] = e[s]; c.beginPath(); c.moveTo(x + (s ? 0.17 : -0.17), y - 0.05); c.lineTo(s ? F.p(454)[0] : F.p(234)[0], y - 0.03); line('#c81745', 0.024); at(x, y + 0.012, 0, 1.02, 0.94, () => { soft(0.02, 0.3); heart(0.175); fill(lin(0, -0.18, 0, 0.17, 'rgba(255,70,120,.86)', 'rgba(255,120,160,.72)')); c.shadowColor = 'transparent'; line('#e01b52', 0.026); c.beginPath(); c.moveTo(-0.12, -0.03); c.quadraticCurveTo(-0.115, -0.1, -0.06, -0.115); line('rgba(255,255,255,.9)', 0.02); ell(-0.085, 0.03, 0.012, 0.012); fill('rgba(255,255,255,.85)'); }); }
    for (let i = 0; i < 4; i++) { const k = (T * 0.35 + i / 4) % 1; at((i % 2 ? 0.55 : -0.55) + Math.sin(T * 2 + i * 2) * 0.05, -0.1 - k * 0.7, Math.sin(T + i) * 0.3, 1, 1, () => { c.globalAlpha = Math.sin(k * Math.PI) * 0.95; heart(0.05 + (i % 3) * 0.012); fill('#ff4f84'); }); }
  },
  shades(F) {
    const e = [F.eyeL, F.eyeR];
    c.beginPath(); c.moveTo(e[0][0] + 0.1, e[0][1] - 0.06); c.quadraticCurveTo((e[0][0] + e[1][0]) / 2, e[0][1] - 0.1, e[1][0] - 0.1, e[1][1] - 0.06); line('#d9b25a', 0.024);
    for (const s of [0, 1]) { const [x, y] = e[s], d = s ? 1 : -1; c.beginPath(); c.moveTo(x + d * 0.16, y - 0.06); c.lineTo(s ? F.p(454)[0] : F.p(234)[0], y - 0.03); line('#d9b25a', 0.022); at(x, y, 0, d, 1, () => {
      soft(0.03, 0.35); c.beginPath(); c.moveTo(-0.135, -0.09); c.quadraticCurveTo(0.03, -0.135, 0.185, -0.085); c.quadraticCurveTo(0.2, 0.06, 0.1, 0.13); c.quadraticCurveTo(0, 0.17, -0.09, 0.1); c.quadraticCurveTo(-0.15, 0.03, -0.135, -0.09); c.closePath(); fill(lin(0, -0.13, 0, 0.16, '#15141c', '#2b2a3d', '#6b5a86')); c.shadowColor = 'transparent'; line('#e6c36f', 0.018);
      c.save(); c.clip(); c.rotate(0.45 * d); const g = -0.32 + ((T * 0.28) % 1) * 0.9; c.fillStyle = 'rgba(255,255,255,.2)'; c.fillRect(g, -0.3, 0.05, 0.6); c.fillRect(g + 0.075, -0.3, 0.02, 0.6); c.restore(); }); }
  },
  blush(F) {
    blush(F, '255,95,130', 0.55, 0.19);
    const [nx, ny] = F.p(1); ell(nx, ny - 0.02, 0.085, 0.06); fill(rad(nx, ny - 0.02, 0, 0.085, 'rgba(255,100,130,.4)', 'rgba(255,100,130,0)'));
    [[-0.2, 0.17], [-0.25, 0.2], [-0.15, 0.2], [-0.29, 0.16], [-0.21, 0.23], [0.2, 0.17], [0.25, 0.2], [0.15, 0.2], [0.29, 0.16], [0.21, 0.23], [-0.05, 0.16], [0.045, 0.175], [0.0, 0.14]].forEach(([x, y], i) => { ell(x + F.yaw * 0.35, y, 0.0085 + (i % 3) * 0.0015, 0.0085); fill('rgba(150,80,50,.55)'); });
    for (const i of [50, 280]) { const [x, y] = F.p(i), d = i === 50 ? -1 : 1; for (const [dx, dy, s] of [[0.09, -0.05, 0.026], [0.135, 0.01, 0.018]]) at(x + d * dx, y + dy, d * 0.25, 1, 1, () => { heart(s); fill('#ff3f75'); }); }
  },
  flower(F) {
    blush(F, '255,130,120', 0.34);
    head(F, () => {
      const N = 9, cols = [['#ff8fb1', '#ffd0dd'], ['#fff3d6', '#ffffff'], ['#ffb26b', '#ffe0b5'], ['#c79bff', '#ead9ff'], ['#ff6f7f', '#ffc2c4']];
      const pos = Array.from({ length: N }, (_, i) => { const a = Math.PI * (0.06 + 0.88 * i / (N - 1)); return [-Math.cos(a) * 0.54, -0.3 - Math.sin(a) * 0.23, a]; });
      c.beginPath(); pos.forEach(([x, y], i) => (i ? c.lineTo(x, y) : c.moveTo(x, y))); line('#5b8a4b', 0.03);
      pos.forEach(([x, y, a], i) => { for (const s of [-1, 1]) at(x, y, -a + Math.PI / 2 + s * 1.1 + i, 1, 1, () => { ell(0.09, 0, 0.075, 0.03, 0); fill(i % 2 ? '#7fb069' : '#5f9a52'); }); });
      pos.forEach(([x, y], i) => at(x, y, Math.sin(T * 1.4 + i) * 0.08 + i, 1, 1, () => { const r = i % 2 ? 0.085 : 0.115, [a, b] = cols[i % cols.length]; soft(0.018, 0.25, 0.008); for (let k = 0; k < 6; k++) at(0, 0, k * TAU / 6, 1, 1, () => { ell(0, -r * 0.62, r * 0.42, r * 0.55); fill(lin(0, -r * 1.15, 0, 0, b, a)); }); c.shadowColor = 'transparent'; ell(0, 0, r * 0.33, r * 0.33); fill(rad(0, 0, 0, r * 0.33, '#ffe26a', '#f4a62a')); }));
    });
  },
  crown(F) {
    head(F, () => at(0, -0.55, 0, 1, 1, () => {
      soft(0.035, 0.32); c.beginPath(); c.moveTo(-0.4, 0.12); c.lineTo(-0.47, -0.22); c.lineTo(-0.25, -0.05); c.lineTo(-0.15, -0.34); c.lineTo(0, -0.08); c.lineTo(0.15, -0.34); c.lineTo(0.25, -0.05); c.lineTo(0.47, -0.22); c.lineTo(0.4, 0.12); c.quadraticCurveTo(0, 0.2, -0.4, 0.12); c.closePath(); fill(lin(-0.45, 0, 0.45, 0, '#f3b63a', '#ffe58a', '#f7c14a', '#fff0a8', '#eba92d')); c.shadowColor = 'transparent'; line('#c98516', 0.014);
      c.beginPath(); c.moveTo(-0.405, 0.05); c.quadraticCurveTo(0, 0.13, 0.405, 0.05); line('rgba(190,120,15,.6)', 0.012);
      [[-0.47, -0.24, '#ff5c8a'], [-0.15, -0.37, '#58c7ff'], [0.15, -0.37, '#58c7ff'], [0.47, -0.24, '#ff5c8a']].forEach(([x, y, col]) => { ell(x, y, 0.036, 0.036); fill(rad(x - 0.01, y - 0.012, 0, 0.04, '#fff', col)); });
      [[-0.24, 0.075, '#7ee0a4'], [0, 0.095, '#ff4f7b'], [0.24, 0.075, '#7ee0a4']].forEach(([x, y, col], i) => { at(x, y - 0.045, 0, 1, 1, () => { c.beginPath(); c.moveTo(0, -0.045); c.lineTo(0.036, 0); c.lineTo(0, 0.045); c.lineTo(-0.036, 0); c.closePath(); fill(col); line('rgba(255,255,255,.85)', 0.008); }); void i; });
      [[-0.33, -0.05], [0.05, 0.02], [0.36, -0.1]].forEach(([x, y], i) => { const a = Math.max(0, Math.sin(T * 2.4 + i * 2)); c.globalAlpha = a; spark(x, y, 0.07 * a + 0.01, '#fff'); });
    }));
  },
  muffin(F) {
    blush(F, '255,140,110', 0.36);
    head(F, () => at(0, -0.5, Math.sin(T * 1.8) * 0.025, 1, 1, () => {
      const B = '#3b1c12'; soft(0.03, 0.28);
      c.beginPath(); c.moveTo(-0.36, -0.04); c.lineTo(0.36, -0.04); c.lineTo(0.27, 0.2); c.quadraticCurveTo(0, 0.27, -0.27, 0.2); c.closePath(); fill(lin(0, -0.04, 0, 0.24, '#ffe9bf', '#f5cf95')); c.shadowColor = 'transparent'; line(B, 0.026);
      for (const x of [-0.24, -0.12, 0, 0.12, 0.24]) { c.beginPath(); c.moveTo(x, 0.0); c.lineTo(x * 0.8, 0.17); line('rgba(59,28,18,.55)', 0.016); }
      c.beginPath(); c.moveTo(-0.38, 0.03); c.bezierCurveTo(-0.6, 0.02, -0.58, -0.24, -0.4, -0.25); c.bezierCurveTo(-0.42, -0.45, -0.2, -0.52, -0.1, -0.44); c.bezierCurveTo(-0.02, -0.6, 0.2, -0.56, 0.22, -0.4); c.bezierCurveTo(0.4, -0.44, 0.48, -0.28, 0.41, -0.2); c.bezierCurveTo(0.58, -0.18, 0.58, 0.02, 0.38, 0.03); c.closePath(); fill(lin(0, -0.55, 0, 0.03, '#ffcf80', '#f2a349', '#e08a30')); line(B, 0.028);
      [[-0.26, -0.14, -0.3], [-0.06, -0.3, 0.3], [0.17, -0.19, -0.4], [0.33, -0.08, 0.3], [0.02, -0.09, 0.1], [0.1, -0.43, 0.2], [-0.42, -0.07, 0.2], [-0.24, -0.33, 0.4]].forEach(([x, y, a]) => { ell(x, y, 0.045, 0.032, a); fill(B); ell(x - 0.012, y - 0.01, 0.012, 0.007, a); fill('rgba(255,255,255,.35)'); });
      for (const [x0, y0, x1, y1] of [[0.44, -0.44, 0.5, -0.55], [0.54, -0.34, 0.65, -0.4]]) { c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); line('#f5a93f', 0.035); }
    }));
  },
  santa(F) {
    blush(F, '255,90,90', 0.42);
    head(F, () => at(0, -0.4, 0, 1, 1, () => {
      const sw = Math.sin(T * 2) * 0.03; soft(0.03, 0.3);
      c.beginPath(); c.moveTo(-0.47, 0.02); c.bezierCurveTo(-0.45, -0.42, -0.12, -0.74, 0.2, -0.66); c.bezierCurveTo(0.48, -0.58, 0.62, -0.32 + sw, 0.66, -0.02 + sw); c.bezierCurveTo(0.56, -0.2, 0.46, -0.28, 0.4, -0.3); c.bezierCurveTo(0.46, -0.18, 0.47, -0.08, 0.47, 0.02); c.closePath(); fill(lin(-0.3, -0.7, 0.4, 0.05, '#ff5b5b', '#e02236', '#b3122a'));
      c.beginPath(); c.moveTo(0.4, -0.3); c.bezierCurveTo(0.3, -0.42, 0.16, -0.46, 0.05, -0.45); line('rgba(110,0,20,.35)', 0.016);
      for (let i = 0; i <= 10; i++) { const x = -0.5 + i * 0.1, y = 0.02 + Math.cos((x / 0.5) * 1.2) * 0.03; ell(x, y, 0.085, 0.075); fill(rad(x - 0.02, y - 0.03, 0, 0.1, '#ffffff', '#f3f2f7')); }
      ell(0.67, 0.04 + sw, 0.1, 0.1); fill(rad(0.64, 0.0 + sw, 0, 0.12, '#ffffff', '#ecebf3'));
    }));
    c.shadowColor = 'transparent'; snow();
  },
  rudolph(F) {
    head(F, () => { for (const s of [-1, 1]) at(s * 0.24, -0.52, s * 0.1, s, 1, () => { soft(0.02, 0.28); c.beginPath(); c.moveTo(0, 0.05); c.bezierCurveTo(0.02, -0.14, 0.08, -0.26, 0.2, -0.46); c.moveTo(0.05, -0.17); c.quadraticCurveTo(0.17, -0.17, 0.26, -0.27); c.moveTo(0.1, -0.29); c.quadraticCurveTo(0.06, -0.38, 0.06, -0.47); line('#7a4c2b', 0.06); c.shadowColor = 'transparent'; line('#a06b41', 0.034);
      at(-0.02, 0.0, 0.5, 1, 1, () => { ell(0.17, 0.05, 0.13, 0.055); fill('#a87146'); ell(0.18, 0.055, 0.08, 0.028); fill('#ffc9b0'); }); }); });
    blush(F, '255,110,90', 0.34);
    const [nx, ny] = F.p(1), g = 0.5 + Math.sin(T * 3) * 0.2; ell(nx, ny, 0.24, 0.24); fill(rad(nx, ny, 0.05, 0.24, `rgba(255,60,50,${g})`, 'rgba(255,60,50,0)'));
    ell(nx, ny, 0.092, 0.086); fill(rad(nx - 0.03, ny - 0.03, 0, 0.12, '#ff9a8c', '#ff3b34', '#c3141c')); ell(nx - 0.03, ny - 0.035, 0.026, 0.017, -0.5); fill('rgba(255,255,255,.9)');
    snow();
  },
  starry(F) {
    blush(F, '190,140,255', 0.34, 0.17);
    for (const [e, d] of [[F.eyeL, -1], [F.eyeR, 1]]) { [[0.03, 0.12, 0.036], [0.075, 0.185, 0.026], [0.05, 0.245, 0.018], [0.13, 0.13, 0.02], [-0.02, 0.17, 0.014]].forEach(([x, y, s], i) => { const a = 0.65 + 0.35 * Math.sin(T * 3 + i * 1.7 + d); c.globalAlpha = a; c.shadowColor = '#fff'; c.shadowBlur = 0.03 * c.__s; spark(e[0] + d * x, e[1] + y, s * 1.35, i % 2 ? '#ffe9a8' : '#ffffff'); }); c.globalAlpha = 1; }
    c.shadowBlur = 0; c.shadowColor = 'transparent';
    [[-0.62, -0.5], [0.6, -0.62], [-0.7, 0.05], [0.7, 0.0], [-0.42, -0.86], [0.3, -0.95], [0.0, -0.8], [-0.6, 0.5], [0.62, 0.5]].forEach(([x, y], i) => { const a = Math.max(0, Math.sin(T * 1.9 + i * 2.3)); c.globalAlpha = a; spark(x, y, 0.035 + a * (0.045 + (i % 3) * 0.018), ['#ffffff', '#ffe9a8', '#d9c7ff'][i % 3]); }); c.globalAlpha = 1;
  },
  orbit(F) {
    blush(F, '255,110,150', 0.36);
    const N = 9, list = Array.from({ length: N }, (_, i) => { const a = T * 1.3 + i * TAU / N; return { x: Math.cos(a) * 0.72, z: Math.sin(a), i }; }).sort((p, q) => p.z - q.z);
    head(F, () => list.forEach(({ x, z, i }) => { const s = 0.075 + z * 0.028; at(x, -0.55 + z * 0.1 + Math.sin(T * 3 + i) * 0.015, 0, 1, 1, () => { c.globalAlpha = z < -0.2 ? 0.55 : 1; soft(0.015, 0.22, 0.008); heart(s); fill(lin(0, -s, 0, s, ['#ff8fb5', '#ffb36b', '#b79bff'][i % 3], ['#ff3f75', '#ff7a45', '#7d5cff'][i % 3])); c.shadowColor = 'transparent'; ell(-s * 0.45, -s * 0.4, s * 0.2, s * 0.12, -0.6); fill('rgba(255,255,255,.8)'); }); }));
  },
};
function snow() { for (let i = 0; i < 12; i++) { const k = (T * (0.1 + (i % 4) * 0.025) + i * 0.37) % 1; ell(-0.95 + ((i * 0.618) % 1) * 1.9 + Math.sin(T + i) * 0.04, -1.15 + k * 2.3, 0.014 + (i % 3) * 0.007, 0.014 + (i % 3) * 0.007); c.globalAlpha = Math.sin(k * Math.PI) * 0.9; fill('#fff'); } c.globalAlpha = 1; }

export const FILTERS = ['none', ...['muffin', 'santa', 'rudolph', 'rabbit', 'cat', 'dog', 'heartglass', 'shades', 'flower', 'crown', 'blush', 'starry', 'orbit']];

// 얼굴 하나의 기준 좌표 만들기
function frameOf(f) {
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  const eL = mid(mid(f[33], f[133]), mid(f[159], f[145])), eR = mid(mid(f[263], f[362]), mid(f[386], f[374]));
  const o = mid(eL, eR), rot = Math.atan2(eR[1] - eL[1], eR[0] - eL[0]);
  const S = Math.max(dist(f[234], f[454]), dist(f[10], f[152]) * 0.86) || 1, cs = Math.cos(-rot), sn = Math.sin(-rot);
  const loc = (q) => { const x = q[0] - o[0], y = q[1] - o[1]; return [(x * cs - y * sn) / S, (x * sn + y * cs) / S]; };
  const a = loc(f[234]), b = loc(f[454]), n = loc(f[1]);
  return { o, rot, S, p: (i) => loc(f[i]), eyeL: loc(eL), eyeR: loc(eR), yaw: n[0] - (a[0] + b[0]) / 2, mouth: dist(f[13], f[14]) / S };
}
export function draw(ctx, id, faces, time = performance.now() / 1000) {
  const fn = DRAW[id]; if (!fn) return;
  c = ctx; T = time;
  // 뒤에 있는(작은) 얼굴부터
  faces.map(frameOf).sort((x, y) => x.S - y.S).forEach((F) => {
    c.save(); c.translate(F.o[0], F.o[1]); c.rotate(F.rot); c.scale(F.S, F.S); c.__s = F.S;
    try { fn(F); } finally { c.restore(); }
  });
}
// 고르는 버튼에 넣을 작은 그림 (둥근 얼굴 위에 필터를 그대로 그림)
const DOLL = { 1: [0, 0.3], 10: [0, -0.35], 13: [0, 0.49], 14: [0, 0.5], 33: [-0.32, 0], 133: [-0.12, 0], 145: [-0.22, 0.02], 159: [-0.22, -0.02], 263: [0.32, 0], 362: [0.12, 0], 374: [0.22, 0.02], 386: [0.22, -0.02], 50: [-0.27, 0.27], 280: [0.27, 0.27], 61: [-0.16, 0.49], 291: [0.16, 0.49], 152: [0, 0.81], 234: [-0.5, 0], 454: [0.5, 0] };
export function icon(id, px) {
  const cv = document.createElement('canvas'), d = Math.min(3, devicePixelRatio || 1); cv.width = cv.height = Math.round(px * d);
  const x = cv.getContext('2d'), S = cv.width * 0.5, ox = cv.width / 2, oy = cv.width * 0.6, f = {};
  for (const k in DOLL) f[k] = [ox + DOLL[k][0] * S, oy + DOLL[k][1] * S];
  x.fillStyle = '#ffdcc6'; x.beginPath(); x.ellipse(ox, oy + S * 0.12, S * 0.5, S * 0.58, 0, 0, TAU); x.fill();
  if (id !== 'heartglass' && id !== 'shades') { x.fillStyle = '#3a2a26'; for (const s of [-1, 1]) { x.beginPath(); x.ellipse(ox + s * S * 0.2, oy + S * 0.02, S * 0.045, S * 0.062, 0, 0, TAU); x.fill(); } }
  x.strokeStyle = '#a4564b'; x.lineWidth = S * 0.035; x.lineCap = 'round'; x.beginPath(); x.moveTo(ox - S * 0.11, oy + S * 0.43); x.quadraticCurveTo(ox, oy + S * 0.52, ox + S * 0.11, oy + S * 0.43); x.stroke();
  draw(x, id, [f], 0.9);
  return cv;
}
