import * as THREE from 'three';
import { WIND } from './ocean_waves.js';
import { SKY_MODEL_GLSL } from './atmosphere.js';
import { SEA_SHADING_GLSL, createSeaUniforms, bindSunShadow, BILLBOARD_QUAD as QUAD, noiseTexture, instanceAttributes, flushAttrs } from './fx_common.js';

// 炮口效应：开火瞬间的炮口焰（火球 + 沿炮管的火舌 + 冲击环）和随后涌出的
// 炮口烟。所有舰船的炮共用一个实例：一份实例化的广告牌网格，一次绘制。
//
// 烟的行为按真实过程来：推进剂燃气从炮口向前喷出，十几毫秒里冲出几米，
// 随即失速、翻滚着膨胀成一团；之后基本停在原地，只被风缓缓吹走，慢慢
// 变大、变淡，最后从边缘碎裂着消散。口径越大，烟团越大、越多、留得越久。
//
// "不遮挡视线"靠四件事：
//   1. 烟团越膨胀越透明（光学厚度守恒）；
//   2. 同一座炮塔的多管齐射落在同一点，后到的几管权重递减 —— 三联装齐射
//      的烟大约是单管的两倍，而不是三倍；
//   3. 镜头离烟团中心不到两个半径就开始变淡，进入烟团内部完全透明；
//   4. 烟的边缘始终是碎的（噪声侵蚀），中心也留得透。

const UP = new THREE.Vector3(0, 1, 0);
const RIGHT = new THREE.Vector3(1, 0, 0);
const _dir = new THREE.Vector3();
const _side = new THREE.Vector3();
const _side2 = new THREE.Vector3();

// 可调参数（也是测试断言的对象）。
export const MUZZLE_TUNING = Object.freeze({
  smoke: 600,              // 烟团的池子大小
  flash: 160,              // 炮口焰精灵的池子大小
  puffRadius: 2.4,         // 米：口径 1 的一发炮弹，烟团的最终半径
  puffCountBase: 3,        // 每发的烟团数 = base + perPower × 口径
  puffCountPerPower: 3.5,
  lifeBase: 1.9,           // 秒：烟团寿命 = base + perPower × 口径
  lifePerPower: 1.2,
  jetSpeedBase: 7,         // 米/秒：喷出时的初速 = base + perPower × 口径
  jetSpeedPerPower: 6,
  jetDrag: 3.2,            // 1/秒：喷出后的减速
  windSpeed: 2.2,          // 米/秒：烟随后随风漂移的速度
  riseSpeed: 0.45,         // 米/秒：烟比周围空气略热，缓慢上升
  puffAlpha: 0.55,         // 单个烟团的峰值不透明度
  mergeRange: 9,           // 米：这个范围内的炮口事件算作同一次齐射
  mergeWindow: 0.25,       // 秒
  mergeK: 0.55,            // 合并计量的强度
});

// 炮口效应的"口径"：主炮按单发伤害开方（伤害差四倍，烟团大约大两倍），
// 副炮与高炮是固定的小口径。结果大约在 0.2（高炮）~ 2（战列舰主炮）之间。
export function muzzlePower(weapon = 'shell', damage = 40) {
  if (weapon === 'secondary') return 0.5;
  if (weapon === 'flak') return 0.2;
  return Math.min(2.2, Math.max(0.45, Math.sqrt((damage || 40) / 40)));
}

// 噪声贴图、单位四边形、实例属性的小工具都在 fx_common.js 里（特效池共用）。

const SMOKE_VERTEX = /* glsl */`
attribute vec3 iPos;
attribute vec4 iA;   // 直径(米), 旋转, 不透明度, 侵蚀阈值
attribute vec2 iB;   // 种子, 色调(0 灰白 → 1 黄褐)
varying vec2 vUv;
varying float vAlpha;
varying float vErode;
varying float vSeed;
varying float vTint;
varying vec3 vN;
varying vec3 vWorld;

void main() {
  // 广告牌永远正对着正在渲染的这台相机（主画面或海面倒影的镜像相机）
  vec3 rgt = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec3 fwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  float c = cos(iA.y);
  float s = sin(iA.y);
  vec2 q = position.xy;
  vec2 rq = vec2(q.x * c - q.y * s, q.x * s + q.y * c) * 2.0;   // -1..1
  float radius = iA.x * 0.5;
  vec3 world = iPos + (rgt * rq.x + up * rq.y) * radius;

  // 镜头穿烟：烟团中心到镜头不足两个半径就开始变淡，进到烟团内部完全透明
  float camR = length(cameraPosition - iPos) / max(radius, 0.01);
  vAlpha = iA.z * smoothstep(0.85, 2.0, camR);
  vUv = rq;
  vErode = iA.w;
  vSeed = iB.x;
  vTint = iB.y;
  // 把广告牌当成一个球的正面来照明
  vec3 n = normalize(vec3(rq, sqrt(max(1.0 - dot(rq, rq), 0.0))));
  vN = rgt * n.x + up * n.y + fwd * n.z;
  vWorld = world;
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const SMOKE_FRAGMENT = /* glsl */`
uniform sampler2D tNoise;
uniform float uTime;
varying vec2 vUv;
varying float vAlpha;
varying float vErode;
varying float vSeed;
varying float vTint;
varying vec3 vN;
varying vec3 vWorld;

${SKY_MODEL_GLSL}
#include <packing>
${SEA_SHADING_GLSL}

void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  // 三层噪声：大团块 → 中等起伏 → 边缘碎絮。每层各按自己的方向缓慢卷动。
  vec2 s = vec2(fract(vSeed * 7.31), fract(vSeed * 3.97));
  vec2 d1 = vec2(uTime * 0.030, -uTime * 0.022);
  vec2 d2 = vec2(-uTime * 0.040, uTime * 0.035);
  float n = 0.50 * texture2D(tNoise, vUv * 0.75 + s + d1).r
          + 0.30 * texture2D(tNoise, vUv * 1.60 - s * 2.0 + d2).g
          + 0.20 * texture2D(tNoise, vUv * 3.10 + s * 4.0 - d2).b;
  float base = 1.0 - smoothstep(0.05, 1.0, r2);            // 中心厚、边缘薄
  float dens = base * (0.20 + 1.25 * n);
  // 侵蚀阈值随年龄抬高：先是边缘毛掉，然后整团碎成絮，最后散尽
  float a = smoothstep(vErode, vErode + 0.30, dens) * vAlpha;
  if (a < 0.004) discard;

  vec3 sunDir = normalize(uSunDir);
  vec3 sunCol = uSunTrans * uSunIrr;
  vec3 skyLight = vec3(0.2518, 0.3237, 0.4436);
  float wrap = 0.5 + 0.5 * dot(vN, sunDir);
  // 烟是厚实的散射体：迎光面被阳光照亮，背光面只剩天光，底下垫一点海面的反照
  vec3 irradiance = sunCol * (0.14 + 0.68 * wrap) * sunVisAt(vWorld.xz)
                  + skyLight * (0.60 + 0.50 * vN.y) + vec3(0.05, 0.06, 0.08);
  // 发射药燃气的烟：大部分是灰白的，夹着一些黄褐色的团
  vec3 albedo = mix(vec3(0.84, 0.83, 0.81), vec3(0.70, 0.62, 0.50), vTint);
  vec3 col = albedo * irradiance * 0.3183;
  // 逆光：朝着太阳看时，烟的薄处被透过来的阳光染亮（银边）
  vec3 toCam = normalize(cameraPosition - vWorld);
  float back = pow(max(-dot(toCam, sunDir), 0.0), 6.0);
  col += sunCol * 0.035 * back * (1.0 - base);

  float dist = length(cameraPosition - vWorld);
  col = mix(col, seaFogColor(vWorld), 1.0 - exp(-dist * dist * 0.00000004));
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// 炮口焰：三种精灵共用一个网格，按 iA.z 分。
//   0 火球 —— 正对相机的亮斑；
//   1 火舌 —— 沿炮管向前的锥形火焰，绕炮管轴朝向相机；
//   2 冲击环 —— 垂直于炮管的一圈亮环（大口径才有）。
const FLASH_VERTEX = /* glsl */`
attribute vec3 iPos;
attribute vec3 iAxis;
attribute vec4 iA;   // 尺寸, 年龄(0..1), 种类, 强度
attribute vec2 iB;   // 长度, 种子
varying vec2 vUv;
varying float vU;
varying float vKind;
varying float vSeed;
varying float vIntensity;
varying vec3 vWorld;

void main() {
  vec2 q = position.xy;            // -0.5..0.5
  vec3 ax = normalize(iAxis);
  float kind = iA.z;
  vec3 world;
  if (kind < 0.5) {
    vec3 rgt = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    world = iPos + (rgt * q.x + up * q.y) * iA.x;
    vUv = q * 2.0;
  } else if (kind < 1.5) {
    vec3 toCam = normalize(cameraPosition - iPos);
    vec3 sideV = cross(ax, toCam);
    float sl = length(sideV);
    sideV = sl > 1e-3 ? sideV / sl : normalize(cross(ax, vec3(0.0, 1.0, 0.0)));
    float t = q.y + 0.5;           // 0 炮口 → 1 前端
    world = iPos + ax * (t * iB.x) + sideV * (q.x * iA.x * (1.0 - 0.5 * t));
    vUv = vec2(q.x * 2.0, t);
  } else {
    vec3 u = normalize(cross(ax, abs(ax.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0)));
    vec3 v = cross(ax, u);
    world = iPos + (u * q.x + v * q.y) * iA.x + ax * 0.25;
    vUv = q * 2.0;
  }
  vU = iA.y;
  vKind = kind;
  vSeed = iB.y;
  vIntensity = iA.w;
  vWorld = world;
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const FLASH_FRAGMENT = /* glsl */`
uniform sampler2D tNoise;
uniform float uTime;
uniform float uHdr;
varying vec2 vUv;
varying float vU;
varying float vKind;
varying float vSeed;
varying float vIntensity;
varying vec3 vWorld;

void main() {
  float fade = pow(max(1.0 - vU, 0.0), 2.0);
  float i;
  if (vKind < 0.5) {
    float r2 = dot(vUv, vUv);
    i = exp(-r2 * 7.0) + 1.6 * exp(-r2 * 34.0);
  } else if (vKind < 1.5) {
    // 火舌是一股湍动的射流：沿长度方向滚动的噪声让它闪动
    float flick = 0.7 + 0.6 * texture2D(tNoise, vec2(vUv.y * 1.5 - uTime * 9.0 + vSeed, vSeed * 3.0)).r;
    i = pow(max(1.0 - abs(vUv.x), 0.0), 1.6) * pow(max(1.0 - vUv.y, 0.0), 1.2) * flick;
  } else {
    float r = length(vUv);
    float ang = atan(vUv.y, vUv.x);
    float petal = 0.7 + 0.3 * sin(ang * 5.0 + vSeed * 6.2832) * sin(ang * 3.0 - vSeed * 9.0);
    float d = (r - 0.72) / 0.14;
    i = exp(-d * d) * petal;
  }
  float a = min(i, 1.0) * fade * vIntensity;
  if (a < 0.003) discard;
  vec3 hot = vec3(1.0, 0.93, 0.72);
  vec3 warm = vec3(1.0, 0.46, 0.12);
  vec3 col = mix(warm, hot, clamp(a * 0.6, 0.0, 1.0));
  // 加色混合：颜色乘一个高动态范围的系数，经辉光溢出成光晕
  gl_FragColor = vec4(col * uHdr, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

export class MuzzleFX {
  constructor(scene, opts = {}) {
    this.scene = scene;
    this._t = 0;
    this._recent = [];
    this._noise = noiseTexture();
    this._buildSmoke(opts.smoke || MUZZLE_TUNING.smoke);
    this._buildFlash(opts.flash || MUZZLE_TUNING.flash);
  }

  // ── 烟 ──────────────────────────────────────────────────────────────────

  _buildSmoke(n) {
    this._smokeMax = n;
    const f32 = () => new Float32Array(n);
    this._p = {
      x: f32(), y: f32(), z: f32(), vx: f32(), vy: f32(), vz: f32(),
      age: f32(), life: f32(), r0: f32(), r1: f32(), a0: f32(),
      rot: f32(), rotV: f32(), seed: f32(), tint: f32(),
    };
    this._pAlive = new Uint8Array(n);
    this._pNext = 0;
    this._pOrder = new Uint16Array(n);
    this._pDist = new Float32Array(n);

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(QUAD, 3));
    this._sAttr = instanceAttributes(geo, n, { iPos: 3, iA: 4, iB: 2 });
    geo.instanceCount = 0;
    this._sGeo = geo;

    const uniforms = { ...createSeaUniforms(this.scene), tNoise: { value: this._noise }, uTime: { value: 0 } };
    this._sUniforms = uniforms;
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: SMOKE_VERTEX, fragmentShader: SMOKE_FRAGMENT,
      transparent: true, depthWrite: false,
    });
    this._smoke = new THREE.Mesh(geo, mat);
    this._smoke.frustumCulled = false;
    this._smoke.renderOrder = 5;
    this._smoke.onBeforeRender = (_r, scn) => bindSunShadow(uniforms, scn);
    this.scene.add(this._smoke);
  }

  // ── 炮口焰 ──────────────────────────────────────────────────────────────

  _buildFlash(n) {
    this._flashMax = n;
    const f32 = () => new Float32Array(n);
    this._f = {
      x: f32(), y: f32(), z: f32(), ax: f32(), ay: f32(), az: f32(),
      size: f32(), age: f32(), life: f32(), kind: f32(), intensity: f32(), len: f32(), seed: f32(),
    };
    this._fAlive = new Uint8Array(n);
    this._fNext = 0;

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(QUAD, 3));
    this._fAttr = instanceAttributes(geo, n, { iPos: 3, iAxis: 3, iA: 4, iB: 2 });
    geo.instanceCount = 0;
    this._fGeo = geo;

    const uniforms = { tNoise: { value: this._noise }, uTime: { value: 0 }, uHdr: { value: 7.0 } };
    this._fUniforms = uniforms;
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: FLASH_VERTEX, fragmentShader: FLASH_FRAGMENT,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    this._flash = new THREE.Mesh(geo, mat);
    this._flash.frustumCulled = false;
    this._flash.renderOrder = 6;
    this.scene.add(this._flash);
  }

  // ── 开火 ────────────────────────────────────────────────────────────────

  // 在炮口 origin、沿炮管方向 direction 放一发的炮口效应。power 见 muzzlePower()。
  blast(origin, direction, power = 1) {
    const T = MUZZLE_TUNING;
    const g = Math.max(0.15, power);
    _dir.set(direction.x, direction.y, direction.z);
    if (_dir.lengthSq() < 1e-8) _dir.set(0, 0, 1);
    _dir.normalize();
    const scale = this._mergeScale(origin, g);
    this._spawnFlash(origin, _dir, g, scale);

    const n = g < 0.3 ? 1 : Math.round(T.puffCountBase + T.puffCountPerPower * g);
    const r1 = T.puffRadius * g;
    const life = (T.lifeBase + T.lifePerPower * g) * (g < 0.3 ? 0.5 : 1);
    const v0 = T.jetSpeedBase + T.jetSpeedPerPower * g;
    // 垂直于炮管的两个方向：烟团在炮口前方散开成一个锥
    _side.crossVectors(_dir, Math.abs(_dir.y) < 0.9 ? UP : RIGHT).normalize();
    _side2.crossVectors(_side, _dir);
    const reach = 0.7 + 3.6 * g;
    for (let i = 0; i < n; i++) {
      const along = 0.35 + reach * Math.random();
      const a = (Math.random() - 0.5) * 0.8 * g;
      const b = (Math.random() - 0.5) * 0.8 * g;
      const x = origin.x + _dir.x * along + _side.x * a + _side2.x * b;
      const y = origin.y + _dir.y * along + _side.y * a + _side2.y * b;
      const z = origin.z + _dir.z * along + _side.z * a + _side2.z * b;
      // 喷出速度：沿炮管为主，横向散开；越靠后的烟团喷得越慢（它是烟柱的尾巴）
      const jet = v0 * (0.45 + 0.9 * Math.random()) * (1 - 0.5 * (i / n));
      const spread = v0 * 0.45;
      const pr1 = r1 * (0.6 + 0.7 * Math.random());
      this._addPuff(
        x, y, z,
        _dir.x * jet + _side.x * (Math.random() - 0.5) * spread + _side2.x * (Math.random() - 0.5) * spread,
        _dir.y * jet + _side.y * (Math.random() - 0.5) * spread + _side2.y * (Math.random() - 0.5) * spread,
        _dir.z * jet + _side.z * (Math.random() - 0.5) * spread + _side2.z * (Math.random() - 0.5) * spread,
        pr1, life * (0.85 + 0.3 * Math.random()),
        T.puffAlpha * scale * (0.8 + 0.4 * Math.random()) * (g < 0.3 ? 0.5 : 1),
        Math.random() < 0.3 ? 0.4 + 0.4 * Math.random() : Math.random() * 0.15,
      );
    }
  }

  // 同一座炮塔的多管（或相邻炮塔）几乎同时开火：按时间和距离把它们算作
  // 同一次齐射，后到的每一发权重递减。返回这一发的缩放。
  _mergeScale(origin, g) {
    const T = MUZZLE_TUNING;
    const now = this._t;
    let overlap = 0;
    for (const e of this._recent) {
      if (now - e.t > T.mergeWindow) continue;
      const dx = e.x - origin.x;
      const dy = e.y - origin.y;
      const dz = e.z - origin.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d < T.mergeRange) overlap += e.p * (1 - d / T.mergeRange);
    }
    this._recent.push({ x: origin.x, y: origin.y, z: origin.z, t: now, p: g });
    if (this._recent.length > 32) this._recent.shift();
    return 1 / (1 + T.mergeK * overlap);
  }

  _addPuff(x, y, z, vx, vy, vz, r1, life, a0, tint) {
    const n = this._smokeMax;
    const i = this._pNext;
    this._pNext = (i + 1) % n;
    const p = this._p;
    p.x[i] = x; p.y[i] = y; p.z[i] = z;
    p.vx[i] = vx; p.vy[i] = vy; p.vz[i] = vz;
    p.age[i] = 0;
    p.life[i] = life;
    p.r0[i] = r1 * 0.3;
    p.r1[i] = r1;
    p.a0[i] = a0;
    p.rot[i] = Math.random() * 6.2832;
    p.rotV[i] = (Math.random() - 0.5) * 0.5;
    p.seed[i] = Math.random();
    p.tint[i] = tint;
    this._pAlive[i] = 1;
  }

  _spawnFlash(origin, dir, g, scale) {
    const k = (0.7 + 0.3 * scale);
    const ox = origin.x + dir.x * (0.3 + 0.5 * g);
    const oy = origin.y + dir.y * (0.3 + 0.5 * g);
    const oz = origin.z + dir.z * (0.3 + 0.5 * g);
    // 火球
    this._addFlash(ox, oy, oz, dir, 1.8 + 1.6 * g, 0.075, 0, (9 + 5 * g) * k, 0);
    // 火舌
    this._addFlash(ox, oy, oz, dir, 0.8 + 0.7 * g, 0.10, 1, (0.9 + 0.6 * g) * k, 4 + 7 * g);
    // 冲击环：大口径才有
    if (g >= 0.9) this._addFlash(ox, oy, oz, dir, 3.2 + 5.2 * g, 0.16, 2, 0.9 * g * k, 0);
  }

  _addFlash(x, y, z, dir, size, life, kind, intensity, len) {
    const n = this._flashMax;
    const i = this._fNext;
    this._fNext = (i + 1) % n;
    const f = this._f;
    f.x[i] = x; f.y[i] = y; f.z[i] = z;
    f.ax[i] = dir.x; f.ay[i] = dir.y; f.az[i] = dir.z;
    f.size[i] = size;
    f.age[i] = 0;
    f.life[i] = life;
    f.kind[i] = kind;
    f.intensity[i] = intensity;
    f.len[i] = len;
    f.seed[i] = Math.random();
    this._fAlive[i] = 1;
  }

  // ── 每帧 ────────────────────────────────────────────────────────────────

  get smokeCount() {
    let c = 0;
    for (let i = 0; i < this._smokeMax; i++) c += this._pAlive[i];
    return c;
  }

  get flashCount() {
    let c = 0;
    for (let i = 0; i < this._flashMax; i++) c += this._fAlive[i];
    return c;
  }

  update(dt) {
    if (dt > 0.25) dt = 0.25;
    this._t += dt;
    this._sUniforms.uTime.value = this._t;
    this._fUniforms.uTime.value = this._t;
    this._updateSmoke(dt);
    this._updateFlash(dt);
  }

  _updateSmoke(dt) {
    const T = MUZZLE_TUNING;
    const p = this._p;
    const alive = this._pAlive;
    const drag = Math.exp(-T.jetDrag * dt);
    const windX = WIND[0] * T.windSpeed;
    const windZ = WIND[1] * T.windSpeed;
    const rise = T.riseSpeed;
    // 按到镜头的距离从远到近排：半透明的烟团按这个顺序叠加才对
    const cam = this.scene.userData && this.scene.userData._mainCamera;
    const cx = cam ? cam.position.x : 0;
    const cy = cam ? cam.position.y : 0;
    const cz = cam ? cam.position.z : 0;
    const order = this._pOrder;
    const dist = this._pDist;
    let count = 0;
    for (let i = 0; i < this._smokeMax; i++) {
      if (!alive[i]) continue;
      const age = (p.age[i] += dt);
      if (age >= p.life[i]) {
        alive[i] = 0;
        continue;
      }
      // 速度向"风 + 缓慢上升"收敛：喷出的冲劲很快消失，之后只剩随风飘
      const k = drag;
      p.vx[i] = windX + (p.vx[i] - windX) * k;
      p.vy[i] = rise + (p.vy[i] - rise) * k;
      p.vz[i] = windZ + (p.vz[i] - windZ) * k;
      p.x[i] += p.vx[i] * dt;
      p.y[i] += p.vy[i] * dt;
      p.z[i] += p.vz[i] * dt;
      p.rot[i] += p.rotV[i] * dt;
      const dx = p.x[i] - cx;
      const dy = p.y[i] - cy;
      const dz = p.z[i] - cz;
      dist[i] = dx * dx + dy * dy + dz * dz;
      order[count++] = i;
    }
    // 只排前 count 个（数量几百，插入排序足够）
    for (let a = 1; a < count; a++) {
      const v = order[a];
      const dv = dist[v];
      let b = a - 1;
      while (b >= 0 && dist[order[b]] < dv) {
        order[b + 1] = order[b];
        b--;
      }
      order[b + 1] = v;
    }
    const pos = this._sAttr.iPos.array;
    const ia = this._sAttr.iA.array;
    const ib = this._sAttr.iB.array;
    for (let k = 0; k < count; k++) {
      const i = order[k];
      const u = p.age[i] / p.life[i];
      const fade = Math.min(p.age[i] / 0.06, 1) * Math.pow(1 - u, 1.25);
      pos[k * 3] = p.x[i];
      pos[k * 3 + 1] = p.y[i];
      pos[k * 3 + 2] = p.z[i];
      ia[k * 4] = 2 * (p.r1[i] - (p.r1[i] - p.r0[i]) * Math.exp(-p.age[i] / 0.32));
      ia[k * 4 + 1] = p.rot[i];
      ia[k * 4 + 2] = p.a0[i] * fade;
      ia[k * 4 + 3] = 0.06 + 0.70 * Math.pow(u, 1.2);
      ib[k * 2] = p.seed[i];
      ib[k * 2 + 1] = p.tint[i];
    }
    this._sGeo.instanceCount = count;
    this._smoke.visible = count > 0;
    if (count > 0) flushAttrs(this._sAttr, count);
  }

  _updateFlash(dt) {
    const f = this._f;
    const alive = this._fAlive;
    const pos = this._fAttr.iPos.array;
    const ax = this._fAttr.iAxis.array;
    const ia = this._fAttr.iA.array;
    const ib = this._fAttr.iB.array;
    let count = 0;
    for (let i = 0; i < this._flashMax; i++) {
      if (!alive[i]) continue;
      const age = (f.age[i] += dt);
      if (age >= f.life[i]) {
        alive[i] = 0;
        continue;
      }
      const u = age / f.life[i];
      pos[count * 3] = f.x[i];
      pos[count * 3 + 1] = f.y[i];
      pos[count * 3 + 2] = f.z[i];
      ax[count * 3] = f.ax[i];
      ax[count * 3 + 1] = f.ay[i];
      ax[count * 3 + 2] = f.az[i];
      // 冲击环一边扩张一边变淡；火球与火舌大小不变
      ia[count * 4] = f.kind[i] === 2 ? f.size[i] * (0.25 + 0.75 * Math.sqrt(u)) : f.size[i];
      ia[count * 4 + 1] = u;
      ia[count * 4 + 2] = f.kind[i];
      ia[count * 4 + 3] = f.intensity[i];
      ib[count * 2] = f.len[i];
      ib[count * 2 + 1] = f.seed[i];
      count++;
    }
    this._fGeo.instanceCount = count;
    this._flash.visible = count > 0;
    if (count > 0) flushAttrs(this._fAttr, count);
  }

  dispose() {
    this.scene.remove(this._smoke);
    this.scene.remove(this._flash);
    this._sGeo.dispose();
    this._smoke.material.dispose();
    this._fGeo.dispose();
    this._flash.material.dispose();
    this._sGeo = null;
    this._fGeo = null;
  }
}
