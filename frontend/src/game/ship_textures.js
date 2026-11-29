import * as THREE from 'three';

// 舰船的程序化贴图（Canvas 生成，模块级缓存，所有舰船共享）。
//
// 每种表面由三张图组成：
//   albedo   —— 颜色（sRGB）
//   normal   —— 由"高度图"求导得到的法线图（钢板接缝是凹槽、铆钉是凸点、
//               加强筋是凸棱），掠射光下有真实的微起伏
//   rough    —— 粗糙度（G 通道）+ 金属度（B 通道）合用一张：油漆半哑、
//               锈迹粗糙、水线附近被浪打湿后发亮、裸钢偏金属
// 无 DOM 的环境（Node 单元测试）下全部返回空值，材质退化为纯色。

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function makeCanvas(w, h) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  try {
    if (!c.getContext('2d')) return null;
  } catch {
    return null;
  }
  return c;
}

function finishTexture(tex, { srgb = true, repeat = true, mip = true } = {}) {
  if (srgb) tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.anisotropy = 8;
  tex.generateMipmaps = mip;
  tex.minFilter = mip ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

// 由高度图画布求法线图。scale < 1 时先降采样（法线图用半分辨率足够）。
// wrap = true 时按可平铺处理（环形取邻点）。
function normalFromCanvas(heightCanvas, { strength = 2.2, wrap = false, scale = 0.5 } = {}) {
  const w0 = heightCanvas.width;
  const h0 = heightCanvas.height;
  const src = heightCanvas.getContext('2d').getImageData(0, 0, w0, h0).data;
  const w = Math.max(4, Math.round(w0 * scale));
  const h = Math.max(4, Math.round(h0 * scale));
  const hm = new Float32Array(w * h);
  const rx = w0 / w;
  const ry = h0 / h;
  for (let y = 0; y < h; y++) {
    const sy0 = Math.floor(y * ry);
    const sy1 = Math.max(sy0 + 1, Math.floor((y + 1) * ry));
    for (let x = 0; x < w; x++) {
      const sx0 = Math.floor(x * rx);
      const sx1 = Math.max(sx0 + 1, Math.floor((x + 1) * rx));
      let acc = 0;
      let n = 0;
      for (let sy = sy0; sy < sy1; sy++) {
        for (let sx = sx0; sx < sx1; sx++) {
          acc += src[(Math.min(sy, h0 - 1) * w0 + Math.min(sx, w0 - 1)) * 4];
          n++;
        }
      }
      hm[y * w + x] = acc / n / 255;
    }
  }
  const data = new Uint8Array(w * h * 4);
  const at = (x, y) => {
    if (wrap) {
      return hm[((y + h) % h) * w + ((x + w) % w)];
    }
    return hm[Math.max(0, Math.min(h - 1, y)) * w + Math.max(0, Math.min(w - 1, x))];
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
        // 画布 y 向下；贴图 v 向上（CanvasTexture flipY），所以法线 y 取 +dy
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      const inv = 1 / Math.hypot(dx, dy, 1);
      const o = (y * w + x) * 4;
      data[o] = Math.round((-dx * inv * 0.5 + 0.5) * 255);
      data[o + 1] = Math.round((dy * inv * 0.5 + 0.5) * 255);
      data[o + 2] = Math.round((inv * 0.5 + 0.5) * 255);
      data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, w, h, THREE.RGBAFormat);
  tex.wrapS = wrap ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = wrap ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.anisotropy = 8;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

const rough = (r, m = 0) => `rgb(0,${Math.round(Math.max(0, Math.min(1, r)) * 255)},${Math.round(Math.max(0, Math.min(1, m)) * 255)})`;

// 在两张画布上画同一条竖向锈痕：albedo 上是锈色，粗糙度图上变粗糙。
function drawStreak(ctxs, x, y0, len, w, alpha, color = [118, 66, 40]) {
  for (const { ctx, kind } of ctxs) {
    const g = ctx.createLinearGradient(0, y0, 0, y0 + len);
    if (kind === 'albedo') {
      g.addColorStop(0, `rgba(${color[0]},${color[1]},${color[2]},${alpha})`);
      g.addColorStop(1, `rgba(${color[0]},${color[1]},${color[2]},0)`);
    } else {
      // rust → rough
      g.addColorStop(0, `rgba(0,235,0,${Math.min(1, alpha * 5)})`);
      g.addColorStop(1, 'rgba(0,235,0,0)');
    }
    ctx.fillStyle = g;
    ctx.fillRect(x, y0, w, len);
  }
}

// ── 船体 ─────────────────────────────────────────────────────────────────
//
// 贴图 v 方向按"世界高度"分段锚定（见 ship_model.js 的 vForY）：
//   v ∈ [0, 0.08)    防污漆暗红（水下）
//   v ∈ [0.08, 0.30] 黑色水线带
//   v ∈ (0.30, 1]    雾灰主船体 + 板缝 / 铆钉 / 锈痕
// u 方向沿船长 0→1（艉→艏），整船只铺一次，锈痕与舷窗不会周期重复。

const STRAKES = [0.345, 0.405, 0.465, 0.525, 0.585, 0.645, 0.705, 0.765, 0.825, 0.885, 0.945];

function paintHull() {
  const W = 2048;
  const H = 512;
  const c = makeCanvas(W, H);
  if (!c) return null;
  const hc = makeCanvas(W, H);
  const rc = makeCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const hx = hc.getContext('2d', { willReadFrequently: true });
  const rx = rc.getContext('2d');
  const rng = makeRng(1337);
  const yOf = (v) => H * (1 - v);
  const yTop = yOf(0.30);
  const yBoot = yOf(0.08);

  // ── 基色 ──
  let g = ctx.createLinearGradient(0, yOf(0), 0, yBoot);
  g.addColorStop(0, '#43261f');
  g.addColorStop(1, '#6e4237');
  ctx.fillStyle = g;
  ctx.fillRect(0, yBoot, W, H - yBoot);
  ctx.fillStyle = '#1a1d20';
  ctx.fillRect(0, yTop, W, yBoot - yTop);
  g = ctx.createLinearGradient(0, 0, 0, yTop);
  g.addColorStop(0, '#a6acb2');
  g.addColorStop(0.5, '#989ea4');
  g.addColorStop(1, '#7f868c');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, yTop);

  hx.fillStyle = '#808080';
  hx.fillRect(0, 0, W, H);
  rx.fillStyle = rough(0.82);
  rx.fillRect(0, yBoot, W, H - yBoot);
  rx.fillStyle = rough(0.42);
  rx.fillRect(0, yTop, W, yBoot - yTop);
  rx.fillStyle = rough(0.6);
  rx.fillRect(0, 0, W, yTop);

  // ── 外板：板列缝 + 错开的对接缝 + 每块板细微的色差 ──
  const jointEvery = 224;
  for (let si = 0; si < STRAKES.length; si++) {
    const y = Math.round(yOf(STRAKES[si]));
    const yPrev = si === 0 ? 0 : Math.round(yOf(STRAKES[si - 1]));
    const x0 = (si * 89) % jointEvery;
    for (let x = x0 - jointEvery; x < W; x += jointEvery) {
      const xa = Math.max(0, x);
      const xb = Math.min(W, x + jointEvery);
      if (xb <= xa) continue;
      // 每块板：色差（不同批次的漆）、高度图上轻微的凹凸
      const tint = (rng() - 0.5) * 0.07;
      ctx.fillStyle = tint > 0 ? `rgba(255,255,255,${tint})` : `rgba(0,0,0,${-tint})`;
      ctx.fillRect(xa, yPrev, xb - xa, y - yPrev);
      const hv = 128 + Math.round((rng() - 0.5) * 6);
      hx.fillStyle = `rgb(${hv},${hv},${hv})`;
      hx.fillRect(xa, yPrev, xb - xa, y - yPrev);
      if (x > 0 && x < W) {
        ctx.fillStyle = 'rgba(20,26,32,0.30)';
        ctx.fillRect(x - 1, yPrev, 2, y - yPrev);
        hx.fillStyle = 'rgb(104,104,104)';
        hx.fillRect(x - 1, yPrev, 2, y - yPrev);
      }
    }
    // 水平板缝：暗线 + 上沿一条受光亮边；高度图上是凹槽
    ctx.fillStyle = 'rgba(20,26,32,0.40)';
    ctx.fillRect(0, y - 1, W, 2);
    ctx.fillStyle = 'rgba(255,255,255,0.10)';
    ctx.fillRect(0, y - 3, W, 1);
    hx.fillStyle = 'rgb(100,100,100)';
    hx.fillRect(0, y - 1, W, 2);
    hx.fillStyle = 'rgb(140,140,140)';
    hx.fillRect(0, y - 3, W, 1);
  }

  // ── 铆钉：板缝两侧双排，对接缝两侧单排 ──
  const rivet = (x, y) => {
    ctx.fillStyle = 'rgba(0,0,0,0.24)';
    ctx.fillRect(x - 1, y - 1, 2, 2);
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fillRect(x, y - 2, 1, 1);
    hx.fillStyle = 'rgb(186,186,186)';
    hx.fillRect(x - 1, y - 1, 2, 2);
  };
  for (const v of STRAKES) {
    const y = Math.round(yOf(v));
    for (let x = 3; x < W; x += 13) {
      if (y - 6 > 0) rivet(x, y - 6);
      rivet(x, y + 6);
    }
  }
  for (let si = 0; si < STRAKES.length; si++) {
    const y = Math.round(yOf(STRAKES[si]));
    const yPrev = si === 0 ? 6 : Math.round(yOf(STRAKES[si - 1]));
    const x0 = (si * 89) % jointEvery;
    for (let x = x0; x < W; x += jointEvery) {
      for (let yy = yPrev + 10; yy < y - 10; yy += 15) {
        rivet(x - 6, yy);
        rivet(x + 6, yy);
      }
    }
  }

  // ── 舷窗：艏部一段，每扇下方一道短锈痕 ──
  const portholeY = Math.round(yOf(0.66));
  for (let x = 0.44 * W; x < 0.87 * W; x += 46) {
    const y = portholeY + 9;
    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = '#0b0e12';
    ctx.fill();
    ctx.beginPath();
    ctx.arc(x, y, 5.2, Math.PI * 1.05, Math.PI * 1.95);
    ctx.strokeStyle = 'rgba(255,255,255,0.34)';
    ctx.lineWidth = 1.2;
    ctx.stroke();
    hx.beginPath();
    hx.arc(x, y, 4.5, 0, Math.PI * 2);
    hx.fillStyle = 'rgb(52,52,52)';
    hx.fill();
    drawStreak([{ ctx, kind: 'albedo' }, { ctx: rx, kind: 'rough' }], x - 1, y + 5, 16 + rng() * 22, 3, 0.2);
  }

  // ── 风化：甲板边缘 / 排水口 / 舱口下方流下的锈痕与盐渍 ──
  const ctxs = [{ ctx, kind: 'albedo' }, { ctx: rx, kind: 'rough' }];
  for (let i = 0; i < 58; i++) {
    drawStreak(ctxs, rng() * W, rng() * 26, 40 + rng() * 170, 2 + rng() * 6, 0.08 + rng() * 0.15);
  }
  for (let i = 0; i < 34; i++) {
    const v = STRAKES[Math.floor(rng() * STRAKES.length)];
    drawStreak(ctxs, rng() * W, yOf(v) + 3, 16 + rng() * 60, 1.5 + rng() * 3, 0.06 + rng() * 0.1);
  }
  // 排水口：甲板边缘往下的一道道较深的污渍
  for (let x = 60; x < W; x += 130 + rng() * 150) {
    drawStreak(ctxs, x, 2, 30 + rng() * 70, 5 + rng() * 5, 0.16 + rng() * 0.1, [58, 50, 40]);
  }
  // 盐渍：细长的发白条痕
  for (let i = 0; i < 36; i++) {
    drawStreak([{ ctx, kind: 'albedo' }], rng() * W, rng() * 40, 60 + rng() * 200, 1 + rng() * 2.5, 0.05 + rng() * 0.06, [236, 236, 230]);
  }

  // ── 水线带：上缘的盐垢 / 藻垢线，水线以上被打湿的一段发亮 ──
  ctx.fillStyle = 'rgba(150,150,138,0.22)';
  ctx.fillRect(0, yTop + 1, W, 3);
  g = rx.createLinearGradient(0, yTop, 0, yTop + 30);
  g.addColorStop(0, rough(0.22));
  g.addColorStop(1, rough(0.6));
  rx.fillStyle = g;
  rx.fillRect(0, yTop, W, 30);
  g = ctx.createLinearGradient(0, yTop, 0, yTop + 44);
  g.addColorStop(0, 'rgba(40,34,28,0.26)');
  g.addColorStop(1, 'rgba(40,34,28,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, yTop, W, 44);
  g = ctx.createLinearGradient(0, yBoot - 5, 0, yBoot + 10);
  g.addColorStop(0, 'rgba(120,80,60,0)');
  g.addColorStop(0.5, 'rgba(120,80,60,0.3)');
  g.addColorStop(1, 'rgba(120,80,60,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, yBoot - 5, W, 15);

  // 甲板边缘一条阴影渐变，压住侧板与甲板的交界
  g = ctx.createLinearGradient(0, 0, 0, 34);
  g.addColorStop(0, 'rgba(0,0,0,0.2)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, 34);

  // 漆面细噪点
  for (let i = 0; i < 2600; i++) {
    ctx.fillStyle = rng() < 0.5 ? 'rgba(0,0,0,0.045)' : 'rgba(255,255,255,0.035)';
    ctx.fillRect(rng() * W, rng() * yTop, 1 + rng() * 3, 1 + rng() * 2);
  }

  return {
    map: finishTexture(new THREE.CanvasTexture(c), { repeat: false }),
    normalMap: normalFromCanvas(hc, { strength: 2.4, wrap: false, scale: 0.5 }),
    roughnessMap: finishTexture(new THREE.CanvasTexture(rc), { srgb: false, repeat: false }),
  };
}

// ── 钢质甲板（可平铺，12m 一铺）──────────────────────────────────────────
function paintDeck() {
  const N = 1024;
  const c = makeCanvas(N, N);
  if (!c) return null;
  const hc = makeCanvas(N, N);
  const rc = makeCanvas(N, N);
  const ctx = c.getContext('2d');
  const hx = hc.getContext('2d', { willReadFrequently: true });
  const rx = rc.getContext('2d');
  const rng = makeRng(4242);

  ctx.fillStyle = '#4f5458';
  ctx.fillRect(0, 0, N, N);
  hx.fillStyle = '#808080';
  hx.fillRect(0, 0, N, N);
  rx.fillStyle = rough(0.74);
  rx.fillRect(0, 0, N, N);

  // 甲板板：横向板缝为主（垂直于船长，对应贴图 v 方向），对接缝错开
  const rowEvery = 128;
  for (let y = 0; y < N; y += rowEvery) {
    const off = ((y / rowEvery) % 2) * 128;
    for (let x = off; x < N + 256; x += 256) {
      const tint = (rng() - 0.5) * 0.08;
      ctx.fillStyle = tint > 0 ? `rgba(255,255,255,${tint})` : `rgba(0,0,0,${-tint})`;
      ctx.fillRect(x - 128, y, 256, rowEvery);
      const xa = ((x % N) + N) % N;
      ctx.fillStyle = 'rgba(12,16,18,0.3)';
      ctx.fillRect(xa - 1, y, 2, rowEvery);
      hx.fillStyle = 'rgb(106,106,106)';
      hx.fillRect(xa - 1, y, 2, rowEvery);
    }
    ctx.fillStyle = 'rgba(12,16,18,0.36)';
    ctx.fillRect(0, y - 1, N, 2);
    ctx.fillStyle = 'rgba(255,255,255,0.07)';
    ctx.fillRect(0, y - 3, N, 1);
    hx.fillStyle = 'rgb(102,102,102)';
    hx.fillRect(0, y - 1, N, 2);
    for (let x = 4; x < N; x += 14) {
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      ctx.fillRect(x, y - 7, 2, 2);
      ctx.fillRect(x, y + 5, 2, 2);
      hx.fillStyle = 'rgb(184,184,184)';
      hx.fillRect(x, y - 7, 2, 2);
      hx.fillRect(x, y + 5, 2, 2);
    }
  }

  // 磨损：大片轻微的明暗斑驳（人流 / 拖缆），边缘处的锈渍
  for (let i = 0; i < 46; i++) {
    const x = rng() * N;
    const y = rng() * N;
    const r = 60 + rng() * 170;
    const g = ctx.createRadialGradient(x, y, 0, x, y, r);
    const dark = rng() < 0.6;
    g.addColorStop(0, dark ? 'rgba(0,0,0,0.07)' : 'rgba(255,255,255,0.05)');
    g.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
    const gr = rx.createRadialGradient(x, y, 0, x, y, r);
    gr.addColorStop(0, 'rgba(0,225,0,0.10)');
    gr.addColorStop(1, 'rgba(0,225,0,0)');
    rx.fillStyle = gr;
    rx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  for (let i = 0; i < 26; i++) {
    const x = rng() * N;
    const y = rng() * N;
    const len = 20 + rng() * 90;
    drawStreak([{ ctx, kind: 'albedo' }, { ctx: rx, kind: 'rough' }], x, y, len, 2 + rng() * 4, 0.08 + rng() * 0.14);
    // 平铺：跨出下边的部分接到上边
    drawStreak([{ ctx, kind: 'albedo' }], x, y - N, len, 2 + rng() * 4, 0.08 + rng() * 0.1);
  }
  for (let i = 0; i < 1800; i++) {
    ctx.fillStyle = rng() < 0.5 ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.04)';
    ctx.fillRect(rng() * N, rng() * N, 1 + rng() * 3, 1 + rng() * 3);
  }

  return {
    map: finishTexture(new THREE.CanvasTexture(c)),
    normalMap: normalFromCanvas(hc, { strength: 2.0, wrap: true, scale: 0.5 }),
    roughnessMap: finishTexture(new THREE.CanvasTexture(rc), { srgb: false }),
  };
}

// ── 上层建筑钢板（可平铺，6m 一铺）：竖向加强筋 + 横向板缝 ──────────────
function paintSuperstructure() {
  const N = 512;
  const c = makeCanvas(N, N);
  if (!c) return null;
  const hc = makeCanvas(N, N);
  const rc = makeCanvas(N, N);
  const ctx = c.getContext('2d');
  const hx = hc.getContext('2d', { willReadFrequently: true });
  const rx = rc.getContext('2d');
  const rng = makeRng(99);

  ctx.fillStyle = '#a4a9ae';
  ctx.fillRect(0, 0, N, N);
  hx.fillStyle = '#808080';
  hx.fillRect(0, 0, N, N);
  rx.fillStyle = rough(0.56);
  rx.fillRect(0, 0, N, N);

  // 竖向加强筋：受光亮线 + 阴影线，高度图上是凸棱
  for (let x = 0; x < N; x += 64) {
    ctx.fillStyle = 'rgba(255,255,255,0.13)';
    ctx.fillRect(x, 0, 2, N);
    ctx.fillStyle = 'rgba(0,0,0,0.13)';
    ctx.fillRect(x + 2, 0, 1, N);
    hx.fillStyle = 'rgb(150,150,150)';
    hx.fillRect(x, 0, 2, N);
  }
  // 横向板缝 + 铆钉
  for (let y = 0; y < N; y += 128) {
    ctx.fillStyle = 'rgba(20,24,28,0.18)';
    ctx.fillRect(0, y, N, 2);
    hx.fillStyle = 'rgb(108,108,108)';
    hx.fillRect(0, y, N, 2);
    for (let x = 6; x < N; x += 16) {
      ctx.fillStyle = 'rgba(0,0,0,0.2)';
      ctx.fillRect(x, y - 6, 2, 2);
      ctx.fillRect(x, y + 6, 2, 2);
      hx.fillStyle = 'rgb(178,178,178)';
      hx.fillRect(x, y - 6, 2, 2);
      hx.fillRect(x, y + 6, 2, 2);
    }
  }
  // 板面轻微色差与竖向雨水痕
  for (let i = 0; i < 24; i++) {
    const x = Math.floor(rng() * 8) * 64;
    const y = Math.floor(rng() * 4) * 128;
    const tint = (rng() - 0.5) * 0.07;
    ctx.fillStyle = tint > 0 ? `rgba(255,255,255,${tint})` : `rgba(0,0,0,${-tint})`;
    ctx.fillRect(x, y, 64, 128);
  }
  for (let i = 0; i < 40; i++) {
    const x = rng() * N;
    const y = rng() * N;
    const len = 40 + rng() * 150;
    const w = 1 + rng() * 2.5;
    const a = 0.03 + rng() * 0.05;
    for (const yy of [y, y - N]) {
      const g = ctx.createLinearGradient(0, yy, 0, yy + len);
      g.addColorStop(0, `rgba(70,66,60,${a * 2})`);
      g.addColorStop(1, `rgba(70,66,60,0)`);
      ctx.fillStyle = g;
      ctx.fillRect(x, yy, w, len);
    }
  }
  for (let i = 0; i < 900; i++) {
    ctx.fillStyle = rng() < 0.5 ? 'rgba(0,0,0,0.04)' : 'rgba(255,255,255,0.04)';
    ctx.fillRect(rng() * N, rng() * N, 1 + rng() * 2, 1 + rng() * 2);
  }

  return {
    map: finishTexture(new THREE.CanvasTexture(c)),
    normalMap: normalFromCanvas(hc, { strength: 1.8, wrap: true, scale: 0.5 }),
    roughnessMap: finishTexture(new THREE.CanvasTexture(rc), { srgb: false }),
  };
}

// ── 航母飞行甲板（整张铺满甲板：u 横跨甲板，v 沿船长）──────────────────
function paintFlightDeck() {
  const W = 2048;
  const H = 512;
  const c = makeCanvas(W, H);
  if (!c) return null;
  const hc = makeCanvas(W, H);
  const rc = makeCanvas(W, H);
  const ctx = c.getContext('2d');
  const hx = hc.getContext('2d', { willReadFrequently: true });
  const rx = rc.getContext('2d');
  const rng = makeRng(777);
  const u = (f) => f * W;
  const v = (f) => f * H;

  ctx.fillStyle = '#3a454f';
  ctx.fillRect(0, 0, W, H);
  hx.fillStyle = '#808080';
  hx.fillRect(0, 0, W, H);
  rx.fillStyle = rough(0.78);
  rx.fillRect(0, 0, W, H);

  // 甲板板：纵向（沿船长）与横向板缝
  ctx.fillStyle = 'rgba(8,12,16,0.30)';
  hx.fillStyle = 'rgb(106,106,106)';
  for (let x = 0; x < W; x += 96) {
    ctx.fillRect(x, 0, 2, H);
    hx.fillRect(x, 0, 2, H);
  }
  for (let y = 0; y < H; y += 128) {
    ctx.fillRect(0, y, W, 2);
    hx.fillRect(0, y, W, 2);
  }
  // 系留桩：中线两侧成排的小圆点
  for (let x = u(0.10); x < u(0.90); x += 40) {
    for (let y = 20; y < H; y += 40) {
      ctx.fillStyle = 'rgba(0,0,0,0.34)';
      ctx.beginPath();
      ctx.arc(x, y, 2.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,0.14)';
      ctx.fillRect(x, y - 2, 1, 1);
    }
  }

  // 标线：中线虚线、着陆区边线、甲板边线
  const white = (a) => `rgba(226,229,231,${a})`;
  ctx.fillStyle = white(0.92);
  for (let y = 8; y < H; y += 80) ctx.fillRect(u(0.5) - 5, y, 10, 46);
  ctx.fillStyle = white(0.72);
  ctx.fillRect(u(0.37) - 3, 0, 6, H);
  ctx.fillRect(u(0.63) - 3, 0, 6, H);
  ctx.fillStyle = white(0.6);
  ctx.fillRect(u(0.035), 0, 7, H);
  ctx.fillRect(u(0.965) - 7, 0, 7, H);
  rx.fillStyle = rough(0.58);
  rx.fillRect(u(0.5) - 5, 0, 10, H);
  rx.fillRect(u(0.37) - 3, 0, 6, H);
  rx.fillRect(u(0.63) - 3, 0, 6, H);

  // 升降机轮廓（虚线方框）
  ctx.strokeStyle = white(0.6);
  ctx.lineWidth = 4;
  ctx.setLineDash([26, 18]);
  for (const [cx, cy, hw, hh] of [[0.22, 0.30, 0.11, 0.085], [0.78, 0.30, 0.11, 0.085], [0.22, 0.62, 0.11, 0.085]]) {
    ctx.strokeRect(u(cx - hw), v(cy - hh), u(hw * 2), v(hh * 2));
  }
  ctx.setLineDash([]);

  // 拦阻索：艉部几道横贯着陆区的钢索（下沿受光）
  for (let i = 0; i < 6; i++) {
    const y = v(0.10 + i * 0.045);
    ctx.fillStyle = 'rgba(8,10,12,0.86)';
    ctx.fillRect(u(0.37), y - 2, u(0.26), 4);
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    ctx.fillRect(u(0.37), y + 2, u(0.26), 1);
    hx.fillStyle = 'rgb(176,176,176)';
    hx.fillRect(u(0.37), y - 2, u(0.26), 4);
  }

  // 着陆区的轮胎擦痕与艉部的喷焰熏黑
  for (let i = 0; i < 70; i++) {
    const x = u(0.38 + rng() * 0.24);
    const y = rng() * H;
    const len = 60 + rng() * 260;
    const w = 10 + rng() * 22;
    const a = 0.04 + rng() * 0.07;
    for (const yy of [y, y - H]) {
      const g = ctx.createLinearGradient(0, yy, 0, yy + len);
      g.addColorStop(0, `rgba(0,0,0,0)`);
      g.addColorStop(0.5, `rgba(0,0,0,${a})`);
      g.addColorStop(1, `rgba(0,0,0,0)`);
      ctx.fillStyle = g;
      ctx.fillRect(x, yy, w, len);
    }
  }
  let g = ctx.createLinearGradient(0, 0, 0, v(0.16));
  g.addColorStop(0, 'rgba(0,0,0,0.34)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(u(0.30), 0, u(0.40), v(0.16));

  for (let i = 0; i < 2400; i++) {
    ctx.fillStyle = rng() < 0.5 ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.035)';
    ctx.fillRect(rng() * W, rng() * H, 1 + rng() * 3, 1 + rng() * 3);
  }

  return {
    map: finishTexture(new THREE.CanvasTexture(c), { repeat: false }),
    normalMap: normalFromCanvas(hc, { strength: 2.0, wrap: false, scale: 0.5 }),
    roughnessMap: finishTexture(new THREE.CanvasTexture(rc), { srgb: false, repeat: false }),
  };
}

// ── 炮塔漆面：只用粗糙度图（颜色由材质给）────────────────────────────────
function paintRoughness() {
  const N = 256;
  const rc = makeCanvas(N, N);
  if (!rc) return null;
  const rx = rc.getContext('2d');
  const rng = makeRng(5150);
  rx.fillStyle = rough(0.56);
  rx.fillRect(0, 0, N, N);
  for (let i = 0; i < 60; i++) {
    const x = rng() * N;
    const y = rng() * N;
    const r = 14 + rng() * 40;
    const g = rx.createRadialGradient(x, y, 0, x, y, r);
    g.addColorStop(0, `rgba(0,200,0,${0.05 + rng() * 0.1})`);
    g.addColorStop(1, 'rgba(0,200,0,0)');
    rx.fillStyle = g;
    rx.fillRect(x - r, y - r, r * 2, r * 2);
  }
  for (let i = 0; i < 26; i++) {
    const x = rng() * N;
    const y = rng() * N;
    const g = rx.createLinearGradient(0, y, 0, y + 40 + rng() * 90);
    g.addColorStop(0, 'rgba(0,225,0,0.4)');
    g.addColorStop(1, 'rgba(0,225,0,0)');
    rx.fillStyle = g;
    rx.fillRect(x, y, 1 + rng() * 3, 130);
  }
  return finishTexture(new THREE.CanvasTexture(rc), { srgb: false });
}

// ── 舷号 / 艉名贴花（按舰种）─────────────────────────────────────────────
export const HULL_NUMBERS = {
  destroyer: 'DD 445',
  cruiser: 'CA 35',
  battleship: 'BB 63',
  carrier: 'CV 6',
  submarine: 'SS 212',
};
const STERN_NAMES = {
  destroyer: 'DESTROYER',
  cruiser: 'CRUISER',
  battleship: 'BATTLESHIP',
  carrier: 'CARRIER',
  submarine: 'SUBMARINE',
};

// 贴花图集 512×128：左半是艏部舷号，右半是艉部舰名。透明底。
function paintDecals(shipClass) {
  const W = 512;
  const H = 128;
  const c = makeCanvas(W, H);
  if (!c) return null;
  const ctx = c.getContext('2d');
  const rng = makeRng(31);
  const cls = shipClass in HULL_NUMBERS ? shipClass : 'destroyer';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#e9ecee';
  ctx.font = 'bold 78px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
  ctx.fillText(HULL_NUMBERS[cls], 128, 66);
  ctx.font = 'bold 40px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
  ctx.fillText(STERN_NAMES[cls], 384, 66);
  // 漆面磨损：随机抠掉细小的缺口
  ctx.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 900; i++) {
    ctx.fillStyle = `rgba(0,0,0,${0.25 + rng() * 0.5})`;
    ctx.fillRect(rng() * W, rng() * H, 1 + rng() * 2, 1 + rng() * 2);
  }
  ctx.globalCompositeOperation = 'source-over';
  return finishTexture(new THREE.CanvasTexture(c), { repeat: false });
}

// 舰艉军旗（虚构的海军旗：蓝底、白斜十字、中央红圆）。
function paintFlag() {
  const W = 192;
  const H = 128;
  const c = makeCanvas(W, H);
  if (!c) return null;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#1f3f7a';
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = '#eceff2';
  ctx.lineWidth = 18;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(W, H);
  ctx.moveTo(W, 0);
  ctx.lineTo(0, H);
  ctx.stroke();
  ctx.fillStyle = '#b8322b';
  ctx.beginPath();
  ctx.arc(W / 2, H / 2, 30, 0, Math.PI * 2);
  ctx.fill();
  return finishTexture(new THREE.CanvasTexture(c), { repeat: false, mip: true });
}

// ── 缓存入口 ─────────────────────────────────────────────────────────────

const EMPTY = { map: null, normalMap: null, roughnessMap: null };
const cache = new Map();
function cached(key, build) {
  if (!cache.has(key)) cache.set(key, build());
  return cache.get(key);
}

export function getHullTextures() { return cached('hull', () => paintHull() || EMPTY); }
export function getDeckTextures() { return cached('deck', () => paintDeck() || EMPTY); }
export function getSuperstructureTextures() { return cached('super', () => paintSuperstructure() || EMPTY); }
export function getFlightDeckTextures() { return cached('flight', () => paintFlightDeck() || EMPTY); }
export function getPaintRoughness() { return cached('paint', () => paintRoughness() || null); }
export function getDecalTexture(shipClass) {
  return cached(`decal:${shipClass}`, () => paintDecals(shipClass) || null);
}
export function getFlagTexture() { return cached('flag', () => paintFlag() || null); }
