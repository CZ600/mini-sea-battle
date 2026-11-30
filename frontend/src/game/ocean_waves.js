// 海面波浪场 —— GPU 与 CPU 的单一数据源。
//
// 海面网格、航行水花与艉流带（顶点着色器，把泡沫贴到波面上）以及舰船
// 浮态（CPU 采样波高，驱动升沉 / 纵摇 / 横摇）看到的必须是同一片海。
// 这里把波浪谱、相位扰动与波群包络写成一张 JS 数据表：
//   - OCEAN_WAVE_GLSL 由数据表拼出 GLSL，供各顶点着色器共用；
//   - oceanField() / oceanHeightAt() 是同一公式的 JS 实现（双精度，与
//     GPU 的 float32 结果相差毫米量级），供 CPU 采样。
// 两边共用同一个累加时钟 OCEAN_TIME：引擎照旧每帧推进海面材质的 time
// uniform，其它模块引用同一个对象即可保持同步。
//
// ── 为什么整张谱"不翻卷" ──
// Gerstner 波把顶点沿水平方向推离原位（幅度 = 陡峭度 S / 波数 k）。
// 各波叠加后，只要任意方向上 Σ S·(d·e)² 都小于 1，映射 q → q + disp(q)
// 就处处可逆：波面不会自相交，世界坐标 → 波高是一一对应的。于是
//   - 海面网格不会被局部压扁 / 拉扯到失去分辨率；
//   - CPU 反解唯一，牛顿迭代两三步收敛（每个采样点 ~1µs）。
// 见 tests/ocean_waves.test.js 的 fold-free 回归测试。

export const OCEAN_TIME = { value: 0 };
// 引擎每帧把海面时钟推进 dt * OCEAN_TIME_SCALE（深水波速公式按此标定）。
export const OCEAN_TIME_SCALE = 0.5;

// 主风向（与天空云层的漂移方向一致）。
export const WIND = Object.freeze([0.8206, 0.5715]);

// 相位扰动（warp*）与波群包络（mod*）用的四个噪声通道：
//   scale —— 世界坐标缩放（1/米）
//   speed —— 沿风向漂移的速度
//   offset—— 采样偏移
//   sign  —— 顺风(+1) / 逆风(-1) 漂移
const NOISE_FIELDS = Object.freeze({
  warp1: { scale: 0.0032, speed: 0.020, offset: 17.0, sign: 1 },
  warp2: { scale: 0.0080, speed: 0.033, offset: 43.0, sign: -1 },
  modA: { scale: 0.0016, speed: 0.008, offset: 5.0, sign: 1 },
  modB: { scale: 0.0025, speed: 0.011, offset: 29.0, sign: -1 },
});

// 波浪谱：Gerstner 波（陡峭度水平位移 + 正弦波高），方向绕风向扩散。
//   length —— 波长（米）
//   amp    —— 振幅（米）
//   dir    —— 传播方向（单位向量，世界 xz）
//   steep  —— 陡峭系数 S：水平位移幅度 = S/k，波峰被拉尖、波谷被摊平
//   warp / warpAmt —— 相位扰动源与扰动幅度（米），逐波交替取反
//   mod    —— 振幅包络（波群）通道
//   fade   —— [near, far]：按相机距离把整列波（高度、位移、折叠量一起）
//             平滑收掉的区间（米）；null = 不淡出
//   group  —— 'swell' 长涌浪 / 'chop' 风浪（近处才解析得到的中短波）
//
// 前 7 列是 70~520m 的长涌浪：方向各异、相位被噪声扰动、振幅被波群调制，
// 海面成片起伏而不是平行的直线波列。后 3 列是 17~42m 的风浪 —— 舰船
// 尺度上真正看得见的起伏：近处由海面网格逐顶点位移，远处网格变粗后
// 按距离收掉，细碎感交给片元层的细浪法线。
// 有义波高约 2.5~3m（4~5 级海况），常见波高 ±1m、极端 ±3m；舰船浮态
// 跟随波面，船体水线带只需覆盖船与波面的相对起伏。
export const SWELL_SPECTRUM = Object.freeze([
  // ── 长涌浪 ──
  { group: 'swell', length: 520, amp: 0.45, dir: [0.821, 0.572], steep: 0.070, warp: 'warp1', warpAmt: 95, mod: 'modA', fade: null },
  { group: 'swell', length: 340, amp: 0.40, dir: [0.657, 0.753], steep: 0.085, warp: 'warp1', warpAmt: -62, mod: 'modA', fade: [3500, 6000] },
  { group: 'swell', length: 240, amp: 0.34, dir: [0.975, 0.222], steep: 0.105, warp: 'warp1', warpAmt: 43, mod: 'modA', fade: [2500, 4500] },
  { group: 'swell', length: 170, amp: 0.28, dir: [0.294, 0.956], steep: 0.120, warp: 'warp2', warpAmt: -31, mod: 'modB', fade: [1800, 3600] },
  { group: 'swell', length: 125, amp: 0.22, dir: [-0.340, 0.941], steep: 0.130, warp: 'warp2', warpAmt: 22, mod: 'modB', fade: [1400, 3000] },
  { group: 'swell', length: 95, amp: 0.17, dir: [0.502, 0.865], steep: 0.135, warp: 'warp2', warpAmt: 17, mod: 'modB', fade: [1100, 2600] },
  { group: 'swell', length: 70, amp: 0.12, dir: [0.996, -0.090], steep: 0.135, warp: 'warp2', warpAmt: -12, mod: 'modB', fade: [800, 2000] },
  // ── 风浪（舰船尺度的起伏）──
  { group: 'chop', length: 42, amp: 0.55, dir: [0.870, 0.493], steep: 0.090, warp: 'warp2', warpAmt: 7, mod: 'modB', fade: [450, 1100] },
  { group: 'chop', length: 27, amp: 0.33, dir: [0.600, 0.800], steep: 0.075, warp: 'warp2', warpAmt: -5, mod: 'modB', fade: [280, 650] },
  { group: 'chop', length: 17, amp: 0.16, dir: [0.950, 0.312], steep: 0.055, warp: 'warp2', warpAmt: 3, mod: 'modB', fade: [160, 380] },
]);

// 整张谱"不翻卷"的安全上限：任意方向 Σ S·(d·e)² 必须低于它（测试守住这条线）。
export const FOLD_FREE_LIMIT = 0.9;

// 谱的折叠上界 λ_max = Σ S·d·dᵀ 的最大特征值（2×2 对称阵的闭式解）。
export function swellFoldBound(spectrum = SWELL_SPECTRUM) {
  let xx = 0, zz = 0, xz = 0;
  for (const w of spectrum) {
    xx += w.steep * w.dir[0] * w.dir[0];
    zz += w.steep * w.dir[1] * w.dir[1];
    xz += w.steep * w.dir[0] * w.dir[1];
  }
  const half = (xx + zz) / 2;
  const rad = Math.sqrt(((xx - zz) / 2) ** 2 + xz * xz);
  return half + rad;
}

// 数字 → GLSL 字面量。必须带小数点：GLSL ES 3.0 不允许 vec2 + int。
const fmt = (n) => {
  let s = Number(n).toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  if (s === '' || s === '-0') s = '0';
  if (!s.includes('.')) s += '.0';
  return s;
};

function noiseFieldExpr(name) {
  const f = NOISE_FIELDS[name];
  const drift = `WIND * t * ${fmt(f.speed)}`;
  const sign = f.sign < 0 ? `- ${drift}` : `+ ${drift}`;
  return `valueNoise(p * ${fmt(f.scale)} ${sign} + ${fmt(f.offset)})`;
}

// 按相机距离的淡出系数：近处 1，远处 0（不淡出的波恒为 1）。
function lodExpr(w) {
  if (!w.fade) return '1';
  return `(1.0 - smoothstep(${fmt(w.fade[0])}, ${fmt(w.fade[1])}, dist))`;
}
function lodValue(w, dist) {
  if (!w.fade) return 1;
  const [near, far] = w.fade;
  const x = Math.max(0, Math.min(1, (dist - near) / (far - near)));
  return 1 - x * x * (3 - 2 * x);
}

// 供各顶点着色器共用的 GLSL：噪声、单个 Gerstner 波（gw）与整片波浪场。
// oceanField 的 dist 是采样点到相机的水平距离，用来淡出远处解析不到的波。
// 输出：h 波高、disp 水平位移、slope 坡度 (dy/dx, dy/dz)、fold 折叠雅可比
// （1 附近；波峰处水平位移汇聚时明显变小）。
export const OCEAN_WAVE_GLSL = /* glsl */`
const vec2 WIND = vec2(${fmt(WIND[0])}, ${fmt(WIND[1])});

// 对大输入坐标稳健的 hash（无 sin 版）。
float hash(vec2 p) {
  p = fract(p * vec2(0.1031, 0.1030));
  p += dot(p, p.yx + 33.33);
  return fract((p.x + p.y) * p.x);
}
float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 2.0 - 1.0;
}

// 单个 Gerstner 波。S 为陡峭系数(0~1)：水平位移幅度 = S/k。
void gw(vec2 p, float amp, vec2 dir, float L, float S, float warp, float t,
        inout float h, inout vec2 disp, inout vec2 slope, inout vec4 jac) {
  float k = 6.2831853 / L;
  float c = 2.1 * sqrt(1.5613 * L);   // 深水波速（time 以 0.5 倍速推进）
  float f = k * (dot(dir, p) - c * t) + k * warp;
  float sf = sin(f);
  float cf = cos(f);
  disp  += dir * (S / k) * cf;
  h     += amp * sf;
  slope += dir * (k * amp * cf);
  // J = (1-jxx)(1-jzz) - jxz*jzx，各项 = Σ S·d_i·d_j·sin(f)
  jac   += vec4(S * dir.x * dir.x, S * dir.x * dir.y,
                S * dir.y * dir.x, S * dir.y * dir.y) * sf;
}

void oceanField(vec2 p, float t, float dist,
                out float h, out vec2 disp, out vec2 slope, out float fold) {
  // 相位扰动场：让波峰线弯曲、断裂，消除平行波列的机械感。
  // 两张不同尺度 / 速度的噪声：长波弯得缓、短波碎得急。
  float warp1 = ${noiseFieldExpr('warp1')};
  float warp2 = ${noiseFieldExpr('warp2')};
  // 波群包络：大尺度能量起伏，海面成片活跃 / 平静，而非全局同步。
  float modA = 0.62 + 0.68 * (${noiseFieldExpr('modA')} * 0.5 + 0.5);
  float modB = 0.62 + 0.68 * (${noiseFieldExpr('modB')} * 0.5 + 0.5);

  h = 0.0;
  disp = vec2(0.0);
  slope = vec2(0.0);
  vec4 jac = vec4(0.0);

${waveCalls('gw')}

  fold = (1.0 - jac.x) * (1.0 - jac.w) - jac.y * jac.z;
}

// 只要波高时的轻量入口：在"位移前"的坐标上求值（海面网格的顶点用它）。
// 要贴到世界坐标 P 处的水面上，请用下面的 oceanSurfaceAt（P 处的水面来自
// 上游的另一个点，直接取 h(P) 会差出几十厘米）。
float oceanHeight(vec2 p, float t, float dist) {
  float h; vec2 disp; vec2 slope; float fold;
  oceanField(p, t, dist, h, disp, slope, fold);
  return h;
}
`;

// 谱里每一列波的一次调用。fn 是单列波的函数名（gw / gwJ），两者参数表相同。
function waveCalls(fn) {
  return SWELL_SPECTRUM.map((w) => {
    const lod = lodExpr(w);
    const amp = `${fmt(w.amp)} * ${w.mod}${lod === '1' ? '' : ` * ${lod}`}`;
    const steep = lod === '1' ? fmt(w.steep) : `${fmt(w.steep)} * ${lod}`;
    const dir = `vec2(${fmt(w.dir[0])}, ${fmt(w.dir[1])})`;
    const sign = w.warpAmt < 0 ? '-' : ' ';
    return `  ${fn}(p, ${amp}, ${dir}, ${fmt(w.length)}, ${steep}, ${sign}${w.warp} * ${fmt(Math.abs(w.warpAmt))}, t, h, disp, slope, jac);`;
  }).join('\n');
}

// 世界坐标处的波面（GPU 版的 oceanHeightAt），供水花、艉流带这类"贴在水面
// 上的几何"使用。与 CPU 版做同样的牛顿反解：先由 P = q + disp(q) 解出 q，
// 再取 q 处的波高与坡度。必须接在 OCEAN_WAVE_GLSL 之后（用到噪声与 WIND）。
// 返回 (h, slope.x, slope.y, fold)，slope 是大尺度波面的坡度 (dy/dx, dy/dz)。
export const OCEAN_RESOLVE_GLSL = /* glsl */`
// 单列波，另给出水平位移对 q 的雅可比（各项 = Σ S·d_i·d_j·sin(f)）。
void gwJ(vec2 p, float amp, vec2 dir, float L, float S, float warp, float t,
         inout float h, inout vec2 disp, inout vec2 slope, inout vec3 jac) {
  float k = 6.2831853 / L;
  float c = 2.1 * sqrt(1.5613 * L);
  float f = k * (dot(dir, p) - c * t) + k * warp;
  float sf = sin(f);
  float cf = cos(f);
  disp  += dir * (S / k) * cf;
  h     += amp * sf;
  slope += dir * (k * amp * cf);
  jac   += vec3(S * dir.x * dir.x, S * dir.x * dir.y, S * dir.y * dir.y) * sf;
}

void oceanFieldJ(vec2 p, float t, float dist,
                 out float h, out vec2 disp, out vec2 slope, out vec3 jac) {
  float warp1 = ${noiseFieldExpr('warp1')};
  float warp2 = ${noiseFieldExpr('warp2')};
  float modA = 0.62 + 0.68 * (${noiseFieldExpr('modA')} * 0.5 + 0.5);
  float modB = 0.62 + 0.68 * (${noiseFieldExpr('modB')} * 0.5 + 0.5);
  h = 0.0;
  disp = vec2(0.0);
  slope = vec2(0.0);
  jac = vec3(0.0);
${waveCalls('gwJ')}
}

// 三步迭代后 q 的残余误差在半米以内，对应几厘米的波高误差 —— 对贴水面的
// 泡沫足够了（最后一步算出的波高对应上一步的 q，不再多算一次）。
vec4 oceanSurfaceAt(vec2 P, float t, float dist) {
  vec2 q = P;
  float h; vec2 disp; vec2 slope; vec3 jac;
  for (int it = 0; it < 3; it++) {
    oceanFieldJ(q, t, dist, h, disp, slope, jac);
    vec2 f = q + disp - P;
    if (abs(f.x) + abs(f.y) < 0.003) break;
    // J = I - ∂disp/∂q
    float a = 1.0 - jac.x;
    float b = -jac.y;
    float d = 1.0 - jac.z;
    float det = a * d - b * b;
    if (abs(det) < 0.05) {
      q -= f * 0.5;
    } else {
      q -= vec2((d * f.x - b * f.y) / det, (a * f.y - b * f.x) / det);
    }
  }
  return vec4(h, slope.x, slope.y, (1.0 - jac.x) * (1.0 - jac.z) - jac.y * jac.y);
}
`;

// ── CPU 实现 ───────────────────────────────────────────────────────────────

function hash(x, z) {
  let px = x * 0.1031;
  let pz = z * 0.1030;
  px -= Math.floor(px);
  pz -= Math.floor(pz);
  const d = px * (pz + 33.33) + pz * (px + 33.33);
  px += d;
  pz += d;
  const v = (px + pz) * px;
  return v - Math.floor(v);
}

function valueNoise(x, z) {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash(ix, iz);
  const b = hash(ix + 1, iz);
  const c = hash(ix, iz + 1);
  const d = hash(ix + 1, iz + 1);
  return ((a + (b - a) * ux) * (1 - uz) + (c + (d - c) * ux) * uz) * 2 - 1;
}

function noiseField(name, x, z, t) {
  const f = NOISE_FIELDS[name];
  const drift = WIND[0] * t * f.speed * f.sign;
  const driftZ = WIND[1] * t * f.speed * f.sign;
  return valueNoise(x * f.scale + drift + f.offset, z * f.scale + driftZ + f.offset);
}

// 深水波相速（与 GLSL 的 gw 一致）。
export function swellSpeed(length) {
  return 2.1 * Math.sqrt(1.5613 * length);
}

const _f = { h: 0, dispX: 0, dispZ: 0, slopeX: 0, slopeZ: 0, fold: 1, jxx: 0, jxz: 0, jzz: 0 };

// oceanField 的 JS 版：在"位移前"的坐标 (x, z) 处求值。dist 是到相机的
// 水平距离（近处传 0）。除波高 / 位移 / 坡度 / 折叠量外，还给出水平位移
// 的雅可比 jxx/jxz/jzz（各项 = Σ S·d_i·d_j·sin(f)），反解时要用。
// 结果写入 out 并返回 out。
export function oceanField(x, z, t, dist = 0, out = { h: 0, dispX: 0, dispZ: 0, slopeX: 0, slopeZ: 0, fold: 1, jxx: 0, jxz: 0, jzz: 0 }) {
  const warp1 = noiseField('warp1', x, z, t);
  const warp2 = noiseField('warp2', x, z, t);
  const modA = 0.62 + 0.68 * (noiseField('modA', x, z, t) * 0.5 + 0.5);
  const modB = 0.62 + 0.68 * (noiseField('modB', x, z, t) * 0.5 + 0.5);

  let h = 0, dispX = 0, dispZ = 0, slopeX = 0, slopeZ = 0;
  let jxx = 0, jxz = 0, jzx = 0, jzz = 0;

  for (let i = 0; i < SWELL_SPECTRUM.length; i++) {
    const w = SWELL_SPECTRUM[i];
    const lod = lodValue(w, dist);
    if (lod <= 0) continue;
    const k = 6.2831853 / w.length;
    const c = swellSpeed(w.length);
    const warp = (w.warp === 'warp1' ? warp1 : warp2) * w.warpAmt;
    const phase = k * (w.dir[0] * x + w.dir[1] * z - c * t) + k * warp;
    const amp = w.amp * (w.mod === 'modA' ? modA : modB) * lod;
    const steep = w.steep * lod;
    const sf = Math.sin(phase);
    const cf = Math.cos(phase);
    const q = steep / k * cf;
    dispX += w.dir[0] * q;
    dispZ += w.dir[1] * q;
    h += amp * sf;
    slopeX += w.dir[0] * k * amp * cf;
    slopeZ += w.dir[1] * k * amp * cf;
    const j = steep * sf;
    jxx += j * w.dir[0] * w.dir[0];
    jxz += j * w.dir[0] * w.dir[1];
    jzx += j * w.dir[1] * w.dir[0];
    jzz += j * w.dir[1] * w.dir[1];
  }

  out.h = h;
  out.dispX = dispX;
  out.dispZ = dispZ;
  out.slopeX = slopeX;
  out.slopeZ = slopeZ;
  out.fold = (1 - jxx) * (1 - jzz) - jxz * jzx;
  out.jxx = jxx;
  out.jxz = jxz;
  out.jzz = jzz;
  return out;
}

// ── 世界坐标 → 波面高度 ───────────────────────────────────────────────────
//
// Gerstner 波的顶点在水平方向被推离原位：网格上看到位于 P 的水面，其实来自
// 上游的 q，满足 q + disp(q) = P。要在世界坐标 P 处取波高，必须反解 q。
// 整张谱不翻卷（见文件头），这个映射处处可逆，从 q = P 起步的牛顿迭代
// 两三步就收敛；结果对位置和时间都连续，舰船浮态不会抖动。
// dist 是 P 到相机的水平距离：与 GPU 一样按距离淡出远处解析不到的波，
// 远处舰船的浮态才会和那里实际画出来的波面一致。
export function oceanHeightAt(x, z, t = OCEAN_TIME.value, dist = 0) {
  let qx = x;
  let qz = z;
  for (let it = 0; it < 6; it++) {
    oceanField(qx, qz, t, dist, _f);
    const fx = qx + _f.dispX - x;
    const fz = qz + _f.dispZ - z;
    if (Math.abs(fx) + Math.abs(fz) < 0.002) break;
    // J = I - ∂disp/∂q，∂disp_i/∂q_j = -Σ S·d_i·d_j·sin(f)
    const a = 1 - _f.jxx;
    const b = -_f.jxz;
    const d = 1 - _f.jzz;
    const det = a * d - b * b;
    if (Math.abs(det) < 0.05) {
      qx -= fx * 0.5;
      qz -= fz * 0.5;
    } else {
      qx -= (d * fx - b * fz) / det;
      qz -= (a * fz - b * fx) / det;
    }
  }
  return oceanField(qx, qz, t, dist, _f).h;
}
