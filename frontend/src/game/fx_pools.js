import * as THREE from 'three';
import { WIND, OCEAN_TIME } from './ocean_waves.js';
import { SKY_MODEL_GLSL } from './atmosphere.js';
import {
  SEA_SHADING_GLSL, createSeaUniforms, bindSunShadow, noiseTexture, BILLBOARD_QUAD, instanceAttributes, flushAttrs,
} from './fx_common.js';
import { POINT_SCALE } from './scene_sync.js';
import { POINT_VERTEX, POINT_FRAGMENT } from './wake.js';

// 特效池：战斗里的所有粒子都画在下面几个网格里，各占一次绘制。
//
//   SoftPool    软粒子（实例化广告牌，普通混合）—— 烟、蒸汽、尘土、水花、水雾、
//               碎片。按离镜头从远到近排序后叠加，所以重叠时前后关系是对的。
//               画在两个网格里：烟囱排烟进海面倒影，其余不进。
//   FirePool    发光的粒子（实例化广告牌，加色、高动态范围）—— 火球、火舌、
//               闪光、火光。加色与顺序无关，不排序。
//   SparkPool   火星（点精灵，加色）。
//   FoamPool    水面上的泡沫（点精灵，与航行水花同一个着色器，贴在波面上）。
//
// 每个池都是定长的数组，粒子死了槽位就地复用，运行期间不分配内存、不新建
// 材质与几何。实例属性每帧整段重写前 count 个。

export const POOL_TUNING = Object.freeze({
  windSpeed: 2.2,       // 米/秒：烟团随风漂移的速度（与炮口烟一致）
  buckets: 128,         // 软粒子按距离排序用的桶数
  camFade: 2.6,         // 镜头离粒子中心不足这么多倍短半轴时开始变淡
  sparkMaxPx: 40,       // 火星在屏幕上的最大直径（像素）
});

// 软粒子的种类（片元着色器里的 vKind）。
export const SOFT_KIND = Object.freeze({ smoke: 0, spray: 1, debris: 2 });
// 发光粒子的种类。
export const FIRE_KIND = Object.freeze({ flash: 0, fireball: 1, flame: 2, glow: 3 });

const BILLBOARD_PARS = /* glsl */`
attribute vec3 iPos;
attribute vec4 iA;   // 宽(米), 高(米), 旋转, 强度或不透明度
`;

const BILLBOARD_MAIN = /* glsl */`
  // 广告牌永远正对着正在渲染的这台相机（主画面或海面倒影的镜像相机）
  vec3 rgt = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  float c = cos(iA.z);
  float s = sin(iA.z);
  vec2 q = position.xy * 2.0;                 // -1..1
  vec2 rq = vec2(q.x * c - q.y * s, q.x * s + q.y * c);
  vec3 world = iPos + rgt * (rq.x * iA.x * 0.5) + up * (rq.y * iA.y * 0.5);
`;

// ── 软粒子 ─────────────────────────────────────────────────────────────────

const SOFT_VERTEX = /* glsl */`
${BILLBOARD_PARS}
attribute vec4 iB;   // 侵蚀阈值, 种子, 色调, 种类
uniform float uCamFade;
varying vec2 vUv;
varying float vAlpha;
varying float vErode;
varying float vSeed;
varying float vTint;
varying float vKind;
varying vec3 vN;
varying vec3 vWorld;

void main() {
${BILLBOARD_MAIN}
  vec3 fwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
  // 镜头穿烟：中心到镜头不足 uCamFade 个短半轴就开始变淡，贴近镜头时完全透明
  float camR = length(cameraPosition - iPos) / max(min(iA.x, iA.y), 0.02);
  vAlpha = iA.w * smoothstep(0.9, uCamFade, camR);
  vUv = rq;
  vErode = iB.x;
  vSeed = iB.y;
  vTint = iB.z;
  vKind = iB.w;
  // 把广告牌当成一个球的正面来照明
  vec3 n = normalize(vec3(rq, sqrt(max(1.0 - dot(rq, rq), 0.0))));
  vN = rgt * n.x + up * n.y + fwd * n.z;
  vWorld = world;
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const SOFT_FRAGMENT = /* glsl */`
uniform sampler2D tNoise;
uniform float uTime;
varying vec2 vUv;
varying float vAlpha;
varying float vErode;
varying float vSeed;
varying float vTint;
varying float vKind;
varying vec3 vN;
varying vec3 vWorld;

${SKY_MODEL_GLSL}
#include <packing>
${SEA_SHADING_GLSL}

void main() {
  // 几乎透明的粒子在这里就丢掉，省下后面三次噪声采样与一次天空采样
  if (vAlpha < 0.004) discard;
  vec2 uv = vUv;
  float r2 = dot(uv, uv);
  if (r2 > 1.0) discard;
  float spray = step(0.5, vKind) * step(vKind, 1.5);
  float solid = step(2.5, vKind);

  // 三层噪声：大团块 → 中等起伏 → 边缘碎絮
  vec2 s = vec2(fract(vSeed * 7.31), fract(vSeed * 3.97));
  vec2 d1 = vec2(uTime * 0.030, -uTime * 0.022);
  vec2 d2 = vec2(-uTime * 0.040, uTime * 0.035);
  float n = 0.50 * texture2D(tNoise, uv * 0.75 + s + d1).r
          + 0.30 * texture2D(tNoise, uv * 1.60 - s * 2.0 + d2).g
          + 0.20 * texture2D(tNoise, uv * 3.10 + s * 4.0 - d2).b;

  // 烟：中心厚、边缘薄；水花：更饱满的一团；碎片：实心的小块
  float r = sqrt(r2);
  float base = 1.0 - smoothstep(0.05, 1.0, r2);
  base = mix(base, 1.0 - smoothstep(0.30, 1.0, r2), spray);
  base = mix(base, 1.0 - smoothstep(0.50, 0.78, r + (n - 0.5) * 0.30), solid);
  float dens = base * mix(0.20 + 1.25 * n, 0.55 + 0.75 * n, spray);
  // 侵蚀阈值随年龄抬高：先是边缘毛掉，然后整团碎成絮，最后散尽
  float a = smoothstep(vErode, vErode + 0.30, dens) * vAlpha;
  a = mix(a, dens * vAlpha, solid);
  if (a < 0.004) discard;

  vec3 sunDir = normalize(uSunDir);
  vec3 sunCol = uSunTrans * uSunIrr;
  vec3 skyLight = vec3(0.2518, 0.3237, 0.4436);
  float wrap = 0.5 + 0.5 * dot(vN, sunDir);
  // 厚实的散射体：迎光面被阳光照亮，背光面只剩天光，底下垫一点海面的反照
  vec3 irradiance = sunCol * (0.14 + 0.68 * wrap) * sunVisAt(vWorld.xz)
                  + skyLight * (0.60 + 0.50 * vN.y) + vec3(0.05, 0.06, 0.08);
  // 色调：正数往黄褐 / 土黄走（发射药的烟、尘土），负数往黑走（油烟）
  vec3 albedo = mix(vec3(0.84, 0.83, 0.81), vec3(0.66, 0.56, 0.42), clamp(vTint, 0.0, 1.0));
  albedo = mix(albedo, vec3(0.085, 0.085, 0.090), clamp(-vTint, 0.0, 1.0));
  albedo = mix(albedo, vec3(0.90, 0.94, 0.97), spray);
  albedo = mix(albedo, vec3(0.055, 0.050, 0.046), solid);
  vec3 col = albedo * irradiance * 0.3183;
  // 逆光：朝着太阳看时，薄处被透过来的阳光染亮；水花对阳光的前向散射很强，
  // 整团发白
  vec3 toCam = normalize(cameraPosition - vWorld);
  float back = pow(max(-dot(toCam, sunDir), 0.0), 6.0);
  col += sunCol * (0.035 * back * (1.0 - base) + spray * 0.42 * back);

  float dist = length(cameraPosition - vWorld);
  col = mix(col, seaFogColor(vWorld), 1.0 - exp(-dist * dist * 0.00000004));
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// 软粒子的三个区段互不挤占：哪一类再多，也不会把另外两类的粒子顶掉。
//   ambient —— 烟囱排烟这类常驻的低优先粒子
//   burst   —— 爆炸、水花这类短促但量大的粒子
//   fire    —— 火灾的烟：要连着烧完，不能被别的挤掉
export const SOFT_CLASS = Object.freeze({ ambient: 0, burst: 1, fire: 2 });

const SOFT_FIELDS = [
  'x', 'y', 'z', 'vx', 'vy', 'vz', 'age', 'life', 'fadeIn', 'r0x', 'r0y', 'r1x', 'r1y',
  'grow', 'a0', 'rot', 'rotV', 'seed', 'tint', 'drag', 'vdrag', 'grav', 'buoy', 'stretch', 'erode',
];
const _camRight = new THREE.Vector3(1, 0, 0);
const _camUp = new THREE.Vector3(0, 1, 0);
// 镜头的右 / 上方向（_write 把水珠沿速度拉长时要把广告牌的竖轴对到画面上）
let _rightX = 1, _rightY = 0, _rightZ = 0;
let _upX = 0, _upY = 1, _upZ = 0;

export class SoftPool {
  constructor(scene, opts = {}) {
    this.scene = scene;
    this._sizes = [opts.ambient || 0, opts.burst || 0, opts.fire || 0];
    this._starts = [0, this._sizes[0], this._sizes[0] + this._sizes[1]];
    const N = this._max = this._sizes[0] + this._sizes[1] + this._sizes[2];
    const p = this._p = {};
    for (const k of SOFT_FIELDS) p[k] = new Float32Array(N);
    this._kind = new Uint8Array(N);
    this._alive = new Uint8Array(N);
    // 每个区段各有一个环形游标，从自己的起点出发
    this._cursor = [0, this._starts[1], this._starts[2]];
    this._count = 0;
    // 落回水面的水珠 / 碎片：交给这个回调在水面上补一点泡沫
    this.onWaterHit = null;

    const B = this._B = POOL_TUNING.buckets;
    this._counts = new Uint16Array(B);
    this._startsB = new Uint16Array(B + 1);
    this._bucketOf = new Uint8Array(N);
    this._aliveIdx = new Uint16Array(N);
    this._sorted = new Uint16Array(N);

    const uniforms = {
      ...createSeaUniforms(scene), tNoise: { value: noiseTexture() },
      uTime: { value: 0 }, uCamFade: { value: POOL_TUNING.camFade },
    };
    this._uniforms = uniforms;
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: SOFT_VERTEX, fragmentShader: SOFT_FRAGMENT,
      transparent: true, depthWrite: false,
    });
    // 两个网格共用同一份材质与着色器，各占一次绘制。烟囱排烟是淡淡的、贴着
    // 船走的，它的倒影是合理的；火焰边上的油烟、爆炸的烟落进海面倒影里只会
    // 成为一团团脏斑（倒影还会被波面扰动推离原处），所以那两类不进倒影。
    const build = (n, reflected) => {
      if (n <= 0) return null;
      const geo = new THREE.InstancedBufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(BILLBOARD_QUAD, 3));
      const attr = instanceAttributes(geo, n, { iPos: 3, iA: 4, iB: 4 });
      geo.instanceCount = 0;
      const mesh = new THREE.Mesh(geo, mat);
      mesh.frustumCulled = false;
      mesh.renderOrder = 5;
      mesh.visible = false;
      if (!reflected) mesh.userData.noReflect = true;
      mesh.onBeforeRender = (_r, scn) => bindSunShadow(uniforms, scn);
      scene.add(mesh);
      return { attr, geo, mesh };
    };
    this._refl = build(this._sizes[0], true);
    this._main = build(this._sizes[1] + this._sizes[2], false);
    this._mesh = this._main ? this._main.mesh : (this._refl ? this._refl.mesh : null);
  }

  get count() { return this._count; }

  // 生成一个软粒子。o 的字段：
  //   x y z vx vy vz life  位置、速度（米、米/秒、秒）
  //   r0 r1                起始 / 最终的尺寸（米）：数或 [宽, 高]
  //   a                    峰值不透明度
  //   tint kind            色调（见着色器）、种类（SOFT_KIND）
  //   drag                 1/秒：水平速度向风速收敛的速率
  //   vdrag                1/秒：垂直速度向浮升速度收敛的速率（默认同 drag）
  //   grav                 重力倍率：> 0 走抛物线，落回水面即消失
  //   buoy                 不受重力时，垂直速度收敛到的浮升速度
  //   grow                 1/秒：尺寸从 r0 长到 r1 的速率
  //   fadeIn rot rotV      淡入时间、初始旋转、转速
  //   stretch              沿速度拉长的系数（0 = 不拉）
  //   erode                初始侵蚀阈值
  // 返回槽位下标；这一类没有配额时返回 −1。
  spawn(cls, o) {
    const lo = this._starts[cls];
    const size = this._sizes[cls];
    if (size <= 0) return -1;
    // 先在游标附近找一个空位；附近都有人占着，就顶掉最久之前生成的那个
    let slot = -1;
    const cur = this._cursor[cls];
    for (let k = 0; k < 6; k++) {
      const j = lo + ((cur - lo + k) % size);
      if (!this._alive[j]) { slot = j; break; }
    }
    if (slot < 0) slot = cur;
    this._cursor[cls] = lo + ((slot - lo + 1) % size);

    const p = this._p;
    const r0 = o.r0;
    const r1 = o.r1;
    p.x[slot] = o.x; p.y[slot] = o.y; p.z[slot] = o.z;
    p.vx[slot] = o.vx || 0; p.vy[slot] = o.vy || 0; p.vz[slot] = o.vz || 0;
    p.age[slot] = 0;
    p.life[slot] = o.life;
    p.fadeIn[slot] = o.fadeIn ?? 0.05;
    p.r0x[slot] = Array.isArray(r0) ? r0[0] : r0;
    p.r0y[slot] = Array.isArray(r0) ? r0[1] : r0;
    p.r1x[slot] = Array.isArray(r1) ? r1[0] : r1;
    p.r1y[slot] = Array.isArray(r1) ? r1[1] : r1;
    p.grow[slot] = o.grow ?? 1.0;
    p.a0[slot] = o.a ?? 0.5;
    p.rot[slot] = o.rot ?? Math.random() * 6.2832;
    p.rotV[slot] = o.rotV ?? (Math.random() - 0.5) * 0.5;
    p.seed[slot] = Math.random();
    p.tint[slot] = o.tint ?? 0;
    p.drag[slot] = o.drag ?? 1.2;
    p.vdrag[slot] = o.vdrag ?? o.drag ?? 1.2;
    p.grav[slot] = o.grav ?? 0;
    p.buoy[slot] = o.buoy ?? 1.2;
    p.stretch[slot] = o.stretch ?? 0;
    p.erode[slot] = o.erode ?? 0.06;
    this._kind[slot] = o.kind ?? 0;
    if (!this._alive[slot]) this._count++;
    this._alive[slot] = 1;
    return slot;
  }

  update(dt) {
    const p = this._p;
    const alive = this._alive;
    const wind = POOL_TUNING.windSpeed;
    const wx = WIND[0] * wind;
    const wz = WIND[1] * wind;
    this._uniforms.uTime.value += dt;

    const cam = this.scene.userData && this.scene.userData._mainCamera;
    let cx = 0, cy = 0, cz = 0;
    _rightX = 1; _rightY = 0; _rightZ = 0; _upX = 0; _upY = 1; _upZ = 0;
    if (cam) {
      cx = cam.position.x; cy = cam.position.y; cz = cam.position.z;
      if (cam.quaternion) {
        _camRight.set(1, 0, 0).applyQuaternion(cam.quaternion);
        _camUp.set(0, 1, 0).applyQuaternion(cam.quaternion);
        _rightX = _camRight.x; _rightY = _camRight.y; _rightZ = _camRight.z;
        _upX = _camUp.x; _upY = _camUp.y; _upZ = _camUp.z;
      }
    }

    const B = this._B;
    const counts = this._counts;
    const bucketOf = this._bucketOf;
    const idx = this._aliveIdx;
    const onWater = this.onWaterHit;
    counts.fill(0);
    let n = 0;

    // 第一遍：物理 + 按距离分桶
    for (let i = 0; i < this._max; i++) {
      if (!alive[i]) continue;
      const age = (p.age[i] += dt);
      if (age >= p.life[i]) { alive[i] = 0; this._count--; continue; }

      // 水平速度向风速收敛：喷出的冲劲很快消失，之后只剩随风飘。垂直方向
      // 另有一个收敛速率（vdrag）：烟囱的烟冲出管口后很快失速，只剩下热气
      // 缓缓上浮的那点速度。受重力的（水珠、碎片）走抛物线，落回水面就没了。
      const grav = p.grav[i];
      const drag = p.drag[i];
      const k = drag > 0 ? Math.exp(-drag * dt) : 1;
      const vx = wx + (p.vx[i] - wx) * k;
      const vz = wz + (p.vz[i] - wz) * k;
      let vy;
      if (grav > 0) {
        vy = p.vy[i] - 9.8 * grav * dt;
      } else {
        const buoy = p.buoy[i];
        const kv = p.vdrag[i] > 0 ? Math.exp(-p.vdrag[i] * dt) : 1;
        vy = buoy + (p.vy[i] - buoy) * kv;
      }
      const x = p.x[i] + vx * dt;
      const y = p.y[i] + vy * dt;
      const z = p.z[i] + vz * dt;
      if (grav > 0 && y <= 0.04) {
        alive[i] = 0;
        this._count--;
        if (onWater) onWater(x, z, this._kind[i] === SOFT_KIND.debris ? 1.2 : 0.55);
        continue;
      }
      p.x[i] = x; p.y[i] = y; p.z[i] = z;
      p.vx[i] = vx; p.vy[i] = vy; p.vz[i] = vz;
      p.rot[i] += p.rotV[i] * dt;

      const dx = x - cx;
      const dy = y - cy;
      const dz = z - cz;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      // 桶按距离的对数划分（近处细、远处粗）；桶号越大越近，越晚画
      const b = Math.max(0, B - 1 - Math.min(B - 1, (Math.log2(1 + d * 0.5) * 10) | 0));
      bucketOf[i] = b;
      counts[b]++;
      idx[n++] = i;
    }
    this._count = n;

    // 计数排序：远的先画
    const startsB = this._startsB;
    let sum = 0;
    for (let b = 0; b < B; b++) {
      startsB[b] = sum;
      sum += counts[b];
    }
    counts.fill(0);
    const sorted = this._sorted;
    for (let k = 0; k < n; k++) {
      const i = idx[k];
      const b = bucketOf[i];
      sorted[startsB[b] + counts[b]++] = i;
    }

    // 第二遍：按排好的顺序写实例属性。烟囱排烟（下标在第一段里的）写进进倒影
    // 的那个网格，其余写进另一个；两个网格各自保持由远到近。
    const split = this._sizes[0];
    const refl = this._refl;
    const main = this._main;
    let a = 0;
    let b = 0;
    for (let k = 0; k < n; k++) {
      const i = sorted[k];
      if (i < split) {
        if (refl) this._write(refl.attr, a++, i);
      } else if (main) {
        this._write(main.attr, b++, i);
      }
    }
    this._sync(refl, a);
    this._sync(main, b);
  }

  _sync(part, n) {
    if (!part) return;
    part.geo.instanceCount = n;
    part.mesh.visible = n > 0;
    if (n > 0) flushAttrs(part.attr, n);
  }

  // 把第 i 个粒子此刻的样子写进实例属性的第 k 个。
  _write(attr, k, i) {
    const p = this._p;
    const kd = this._kind[i];
    const age = p.age[i];
    const u = age / p.life[i];
    const g = Math.exp(-p.grow[i] * age);
    let sx = p.r1x[i] - (p.r1x[i] - p.r0x[i]) * g;
    let sy = p.r1y[i] - (p.r1y[i] - p.r0y[i]) * g;
    let rot = p.rot[i];
    const st = p.stretch[i];
    if (st > 0) {
      // 沿速度方向拉长（运动模糊感），竖轴对到速度在画面上的方向
      const vx = p.vx[i];
      const vy = p.vy[i];
      const vz = p.vz[i];
      const sp = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (sp > 0.5) {
        const f = Math.min(1 + sp * st, 3.5);
        sy *= f;
        sx *= Math.max(2 - f, 0.45);
        rot = Math.atan2(vx * _upX + vy * _upY + vz * _upZ, vx * _rightX + vy * _rightY + vz * _rightZ) - 1.5708;
      }
    }
    const fi = p.fadeIn[i];
    const pos = attr.iPos.array;
    const ia = attr.iA.array;
    const ib = attr.iB.array;
    pos[k * 3] = p.x[i];
    pos[k * 3 + 1] = p.y[i];
    pos[k * 3 + 2] = p.z[i];
    ia[k * 4] = sx;
    ia[k * 4 + 1] = sy;
    ia[k * 4 + 2] = rot;
    ia[k * 4 + 3] = p.a0[i] * (age < fi ? age / fi : 1)
                  * (kd === 0 ? Math.pow(1 - u, 1.25) : kd === 1 ? 1 - u : 1);
    ib[k * 4] = p.erode[i] + (kd === 0 ? 0.70 * Math.pow(u, 1.2) : kd === 1 ? 0.25 * u : 0);
    ib[k * 4 + 1] = p.seed[i];
    ib[k * 4 + 2] = p.tint[i];
    ib[k * 4 + 3] = kd;
  }

  // 清场：所有粒子立即消失。
  clear() {
    this._alive.fill(0);
    this._count = 0;
    this._sync(this._refl, 0);
    this._sync(this._main, 0);
  }

  dispose() {
    if (!this._mesh) return;
    const mat = this._mesh.material;
    for (const part of [this._refl, this._main]) {
      if (!part) continue;
      this.scene.remove(part.mesh);
      part.geo.dispose();
    }
    mat.dispose();
    this._refl = null;
    this._main = null;
    this._mesh = null;
    this._alive.fill(0);
    this._count = 0;
  }
}

// ── 发光粒子 ───────────────────────────────────────────────────────────────

const FIRE_VERTEX = /* glsl */`
${BILLBOARD_PARS}
attribute vec4 iB;   // 种类, 种子
varying vec2 vUv;
varying float vSeed;
varying float vKind;
varying float vI;

void main() {
${BILLBOARD_MAIN}
  vUv = rq;
  vSeed = iB.y;
  vKind = iB.x;
  vI = iA.w;
  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const FIRE_FRAGMENT = /* glsl */`
uniform sampler2D tNoise;
uniform float uTime;
varying vec2 vUv;
varying float vSeed;
varying float vKind;
varying float vI;

// 火的色带（线性值）：暗红 → 橙 → 黄 → 白热。只有最热的那一小块芯才是白的，
// 往外和往上是橙与红 —— 强度给得太大就会整体被压成一片白。
vec3 fireColor(float t) {
  vec3 c = mix(vec3(0.50, 0.04, 0.005), vec3(1.0, 0.34, 0.04), smoothstep(0.0, 0.55, t));
  c = mix(c, vec3(1.0, 0.72, 0.28), smoothstep(0.55, 0.85, t));
  return mix(c, vec3(1.0, 0.95, 0.82), smoothstep(0.88, 1.0, t));
}

void main() {
  if (vI < 0.004) discard;
  vec2 uv = vUv;
  float i;
  vec3 col;
  if (vKind < 0.5) {
    // 闪光：又亮又短的柔和大光斑，经辉光炸开成一片
    float r2 = dot(uv, uv);
    i = (exp(-r2 * 5.0) + 0.8 * exp(-r2 * 30.0)) * vI;
    col = vec3(1.0, 0.94, 0.80);
  } else if (vKind < 1.5) {
    // 火球：两层滚动噪声把轮廓搅成翻卷的火舌，中心不受扰动
    float r = length(uv);
    vec2 s = vec2(fract(vSeed * 5.13), fract(vSeed * 9.77));
    float n1 = texture2D(tNoise, uv * 0.9 + s + vec2(0.0, -uTime * 0.9)).r;
    float n2 = texture2D(tNoise, uv * 2.3 - s * 3.0 + vec2(uTime * 0.4, -uTime * 1.6)).g;
    float wob = (n1 - 0.5) * 0.55 + (n2 - 0.5) * 0.25;
    float d = r + wob * smoothstep(0.0, 0.9, r);
    float body = pow(1.0 - smoothstep(0.15, 1.0, d), 1.4);
    float temp = clamp(body * 1.25 - (n2 - 0.5) * 0.35, 0.0, 1.0);
    col = fireColor(temp);
    i = body * vI;
  } else if (vKind < 2.5) {
    // 火舌：下宽上窄，噪声向上翻卷把轮廓撕开、撕断；根部的芯最热（白黄），
    // 往上和往两边是橙与红，越往上越透明
    float h = uv.y * 0.5 + 0.5;                       // 0 底 → 1 顶
    vec2 s = vec2(fract(vSeed * 5.13), fract(vSeed * 9.77));
    float w = pow(1.0 - h, 0.6);
    float n1 = texture2D(tNoise, vec2(uv.x * 0.9 + s.x, h * 1.3 - uTime * 2.4 + s.y)).r;
    float n2 = texture2D(tNoise, vec2(uv.x * 2.2 - s.y * 3.0, h * 3.2 - uTime * 4.6 + s.x)).g;
    // 火舌越往上摆得越厉害
    float x = (uv.x + (n1 - 0.5) * 0.9 * h) / max(w, 0.02);
    float edge = abs(x) + (n2 - 0.5) * 0.9 + (n1 - 0.5) * 0.6 * h;
    float body = (1.0 - smoothstep(0.55, 1.0, edge)) * (1.0 - smoothstep(0.35, 1.0, h + (n1 - 0.5) * 0.7));
    float temp = body * (1.15 - h * 0.75) - abs(x) * 0.35 + (n2 - 0.5) * 0.25;
    col = fireColor(clamp(temp, 0.0, 1.0));
    i = smoothstep(0.05, 0.5, body) * vI;
  } else {
    // 火光：火堆照亮周围的那一圈暖光，带一点闪烁
    float r2 = dot(uv, uv);
    float flick = 0.82 + 0.18 * sin(uTime * 23.0 + vSeed * 31.0) * sin(uTime * 17.3 + vSeed * 11.0);
    i = exp(-r2 * 3.2) * vI * flick;
    col = vec3(1.0, 0.52, 0.18);
  }
  if (i < 0.004) discard;
  gl_FragColor = vec4(col * i, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const FIRE_FIELDS = [
  'x', 'y', 'z', 'vx', 'vy', 'vz', 'age', 'life', 's0', 's1', 'aspect', 'rot', 'rotV', 'i0', 'grow', 'fall', 'fadeIn',
];

export class FirePool {
  constructor(scene, opts = {}) {
    this.scene = scene;
    const N = this._max = opts.fire || 0;
    const p = this._p = {};
    for (const k of FIRE_FIELDS) p[k] = new Float32Array(N);
    this._kind = new Uint8Array(N);
    this._alive = new Uint8Array(N);
    this._seed = new Float32Array(N);
    this._cursor = 0;
    this._count = 0;

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(BILLBOARD_QUAD, 3));
    this._attr = instanceAttributes(geo, N, { iPos: 3, iA: 4, iB: 4 });
    geo.instanceCount = 0;
    this._geo = geo;

    const uniforms = { tNoise: { value: noiseTexture() }, uTime: { value: 0 } };
    this._uniforms = uniforms;
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: FIRE_VERTEX, fragmentShader: FIRE_FRAGMENT,
      transparent: true, depthWrite: false,
      // 纯加色：火光是往画面里加光
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendEquation: THREE.AddEquation,
    });
    this._mesh = new THREE.Mesh(geo, mat);
    this._mesh.frustumCulled = false;
    this._mesh.renderOrder = 6;
    this._mesh.visible = false;
    // 火光落进海面倒影里只会成为被波面推歪的脏斑，不进倒影。
    this._mesh.userData.noReflect = true;
    scene.add(this._mesh);
  }

  get count() { return this._count; }

  // 生成一个发光粒子。k 见 FIRE_KIND；s 是宽度（米），i 是峰值强度（高动态
  // 范围：> 1 的部分经辉光溢出）。o：
  //   s0        起始宽度（默认与 s 相同）
  //   aspect    高宽比（火舌是竖长的）
  //   grow      1/秒：宽度从 s0 长到 s 的速率
  //   fall      强度随寿命衰减的幂（越大灭得越快）
  //   fadeIn    淡入时间
  //   vx vy vz rot rotV   速度、初始旋转、转速
  spawn(k, x, y, z, s, i, life, o = {}) {
    const N = this._max;
    if (N <= 0) return -1;
    // 环形游标：池满时顶掉最久之前生成的那个
    let slot = -1;
    const cur = this._cursor;
    for (let n = 0; n < 6; n++) {
      const j = (cur + n) % N;
      if (!this._alive[j]) { slot = j; break; }
    }
    if (slot < 0) slot = cur;
    this._cursor = (slot + 1) % N;

    const p = this._p;
    p.x[slot] = x; p.y[slot] = y; p.z[slot] = z;
    p.vx[slot] = o.vx || 0; p.vy[slot] = o.vy || 0; p.vz[slot] = o.vz || 0;
    p.age[slot] = 0;
    p.life[slot] = life;
    p.s0[slot] = o.s0 ?? s;
    p.s1[slot] = s;
    p.aspect[slot] = o.aspect ?? 1;
    p.grow[slot] = o.grow ?? 8;
    p.rot[slot] = o.rot ?? 0;
    p.rotV[slot] = o.rotV ?? 0;
    p.i0[slot] = i;
    p.fall[slot] = o.fall ?? 2;
    p.fadeIn[slot] = o.fadeIn ?? 0.015;
    this._kind[slot] = k;
    this._seed[slot] = Math.random();
    if (!this._alive[slot]) this._count++;
    this._alive[slot] = 1;
    return slot;
  }

  update(dt) {
    this._uniforms.uTime.value += dt;
    const p = this._p;
    const alive = this._alive;
    const kind = this._kind;
    const seed = this._seed;
    const pos = this._attr.iPos.array;
    const ia = this._attr.iA.array;
    const ib = this._attr.iB.array;
    let n = 0;
    for (let i = 0; i < this._max; i++) {
      if (!alive[i]) continue;
      const age = (p.age[i] += dt);
      if (age >= p.life[i]) { alive[i] = 0; this._count--; continue; }
      p.x[i] += p.vx[i] * dt;
      p.y[i] += p.vy[i] * dt;
      p.z[i] += p.vz[i] * dt;
      const u = age / p.life[i];
      const size = p.s1[i] - (p.s1[i] - p.s0[i]) * Math.exp(-p.grow[i] * age);
      const fi = p.fadeIn[i];
      pos[n * 3] = p.x[i];
      pos[n * 3 + 1] = p.y[i];
      pos[n * 3 + 2] = p.z[i];
      ia[n * 4] = size;
      ia[n * 4 + 1] = size * p.aspect[i];
      ia[n * 4 + 2] = p.rot[i] + p.rotV[i] * age;
      ia[n * 4 + 3] = p.i0[i] * (age < fi ? age / fi : 1) * Math.pow(1 - u, p.fall[i]);
      ib[n * 4] = kind[i];
      ib[n * 4 + 1] = seed[i];
      ib[n * 4 + 2] = 0;
      ib[n * 4 + 3] = 0;
      n++;
    }
    this._count = n;
    this._geo.instanceCount = n;
    this._mesh.visible = n > 0;
    if (n > 0) flushAttrs(this._attr, n);
  }

  // 清场：所有粒子立即消失。
  clear() {
    this._alive.fill(0);
    this._count = 0;
    this._geo.instanceCount = 0;
    this._mesh.visible = false;
  }

  dispose() {
    this.scene.remove(this._mesh);
    this._geo.dispose();
    this._mesh.material.dispose();
    this._geo = null;
    this._mesh = null;
    this._alive.fill(0);
    this._count = 0;
  }
}

// ── 火星 ───────────────────────────────────────────────────────────────────

const SPARK_VERTEX = /* glsl */`
attribute float aSize;
attribute float aI;
attribute vec3 aCol;
uniform float uPointScale;
varying float vI;
varying vec3 vCol;
void main() {
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = min(aSize * uPointScale / max(-mv.z, 0.1), ${POOL_TUNING.sparkMaxPx.toFixed(1)});
  gl_Position = projectionMatrix * mv;
  vI = aI;
  vCol = aCol;
}
`;

const SPARK_FRAGMENT = /* glsl */`
varying float vI;
varying vec3 vCol;
void main() {
  vec2 uv = gl_PointCoord - vec2(0.5);
  float r2 = dot(uv, uv);
  if (r2 > 0.25) discard;
  float core = exp(-r2 * 26.0);
  gl_FragColor = vec4(vCol * vI * (core * 1.8 + 0.12), 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// 火星的颜色随寿命从白热冷到暗红。
const SPARK_HOT = [1.0, 0.86, 0.58];
const SPARK_COLD = [0.95, 0.20, 0.03];

export class SparkPool {
  constructor(scene, opts = {}) {
    this.scene = scene;
    const N = this._max = opts.sparks || 0;
    const p = this._p = {};
    for (const k of ['x', 'y', 'z', 'vx', 'vy', 'vz', 'age', 'life', 'size', 'i0', 'grav']) p[k] = new Float32Array(N);
    this._alive = new Uint8Array(N);
    this._cursor = 0;
    this._count = 0;

    const geo = this._geo = new THREE.BufferGeometry();
    const attr = (n, k) => {
      const a = new THREE.BufferAttribute(new Float32Array(n * k), k);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this._attr = {
      position: attr(N, 3), aSize: attr(N, 1), aI: attr(N, 1), aCol: attr(N, 3),
    };
    for (const [name, a] of Object.entries(this._attr)) geo.setAttribute(name, a);
    geo.setDrawRange(0, 0);

    const uniforms = { uPointScale: POINT_SCALE };
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: SPARK_VERTEX, fragmentShader: SPARK_FRAGMENT,
      transparent: true, depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneFactor, blendEquation: THREE.AddEquation,
    });
    this._mesh = new THREE.Points(geo, mat);
    this._mesh.frustumCulled = false;
    this._mesh.renderOrder = 6;
    this._mesh.visible = false;
    this._mesh.userData.noReflect = true;
    scene.add(this._mesh);
  }

  get count() { return this._count; }

  // 一颗火星：位置、速度、寿命、直径（米）、峰值强度、重力倍率。
  spawn(x, y, z, vx, vy, vz, life, size, i0, grav = 1) {
    const N = this._max;
    if (N <= 0) return -1;
    let slot = -1;
    const cur = this._cursor;
    for (let n = 0; n < 6; n++) {
      const j = (cur + n) % N;
      if (!this._alive[j]) { slot = j; break; }
    }
    if (slot < 0) slot = cur;
    this._cursor = (slot + 1) % N;
    const p = this._p;
    p.x[slot] = x; p.y[slot] = y; p.z[slot] = z;
    p.vx[slot] = vx; p.vy[slot] = vy; p.vz[slot] = vz;
    p.age[slot] = 0; p.life[slot] = life;
    p.size[slot] = size; p.i0[slot] = i0; p.grav[slot] = grav;
    if (!this._alive[slot]) this._count++;
    this._alive[slot] = 1;
    return slot;
  }

  update(dt) {
    const p = this._p;
    const alive = this._alive;
    const pos = this._attr.position.array;
    const size = this._attr.aSize.array;
    const inten = this._attr.aI.array;
    const col = this._attr.aCol.array;
    const k = Math.exp(-0.45 * dt);
    let n = 0;
    for (let i = 0; i < this._max; i++) {
      if (!alive[i]) continue;
      const age = (p.age[i] += dt);
      if (age >= p.life[i]) { alive[i] = 0; this._count--; continue; }
      p.vy[i] -= 9.8 * p.grav[i] * dt;
      p.vx[i] *= k;
      p.vz[i] *= k;
      const x = (p.x[i] += p.vx[i] * dt);
      const y = (p.y[i] += p.vy[i] * dt);
      const z = (p.z[i] += p.vz[i] * dt);
      if (y <= 0) { alive[i] = 0; this._count--; continue; }
      const t = 1 - age / p.life[i];
      pos[n * 3] = x; pos[n * 3 + 1] = y; pos[n * 3 + 2] = z;
      size[n] = p.size[i] * (0.5 + 0.5 * t);
      inten[n] = p.i0[i] * Math.pow(t, 1.2);
      const hot = t * t;
      col[n * 3] = SPARK_COLD[0] + (SPARK_HOT[0] - SPARK_COLD[0]) * hot;
      col[n * 3 + 1] = SPARK_COLD[1] + (SPARK_HOT[1] - SPARK_COLD[1]) * hot;
      col[n * 3 + 2] = SPARK_COLD[2] + (SPARK_HOT[2] - SPARK_COLD[2]) * hot;
      n++;
    }
    this._count = n;
    this._geo.setDrawRange(0, n);
    this._mesh.visible = n > 0;
    if (n > 0) flushAttrs(this._attr, n);
  }

  // 清场：所有火星立即消失。
  clear() {
    this._alive.fill(0);
    this._count = 0;
    this._geo.setDrawRange(0, 0);
    this._mesh.visible = false;
  }

  dispose() {
    this.scene.remove(this._mesh);
    this._geo.dispose();
    this._mesh.material.dispose();
    this._geo = null;
    this._mesh = null;
    this._alive.fill(0);
    this._count = 0;
  }
}

// ── 水面上的泡沫 ───────────────────────────────────────────────────────────

// 与航行水花同一个着色器（wake.js 的 POINT_*）：点贴在波面上，光照、云影、
// 舰船阴影与雾都和海面一致。类型 1 是泡沫，2 是贴着水面的水雾。
export const FOAM_TYPE = Object.freeze({ foam: 1, mist: 2 });

export class FoamPool {
  constructor(scene, opts = {}) {
    this.scene = scene;
    const N = this._max = opts.foam || 0;
    const p = this._p = {};
    for (const k of ['x', 'z', 'vx', 'vz', 'age', 'life', 'size', 'aMul']) p[k] = new Float32Array(N);
    this._type = new Uint8Array(N);
    this._seed = new Float32Array(N);
    this._rot = new Float32Array(N);
    this._alive = new Uint8Array(N);
    this._cursor = 0;
    this._count = 0;

    const geo = this._geo = new THREE.BufferGeometry();
    const attr = (n, k) => {
      const a = new THREE.BufferAttribute(new Float32Array(n * k), k);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this._attr = {
      position: attr(N, 3), aOpacity: attr(N, 1), aSize: attr(N, 1),
      aRot: attr(N, 1), aSeed: attr(N, 1), aType: attr(N, 1),
    };
    for (const [name, a] of Object.entries(this._attr)) geo.setAttribute(name, a);
    geo.setDrawRange(0, 0);

    const uniforms = { ...createSeaUniforms(scene), uOceanTime: OCEAN_TIME, uPointScale: POINT_SCALE };
    this._uniforms = uniforms;
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: POINT_VERTEX, fragmentShader: POINT_FRAGMENT,
      transparent: true, depthWrite: false,
    });
    this._mesh = new THREE.Points(geo, mat);
    this._mesh.frustumCulled = false;
    this._mesh.renderOrder = 1;
    this._mesh.visible = false;
    this._mesh.userData.noReflect = true;
    this._mesh.onBeforeRender = (_r, scn) => bindSunShadow(uniforms, scn);
    scene.add(this._mesh);
  }

  get count() { return this._count; }

  // 一点泡沫 / 水雾：从 (x, z) 以 (vx, vz) 米/秒向外漂，size 是起始直径（米）。
  spawn(x, z, vx, vz, life, size, aMul = 1, type = FOAM_TYPE.foam) {
    const N = this._max;
    if (N <= 0) return -1;
    let slot = -1;
    const cur = this._cursor;
    for (let n = 0; n < 6; n++) {
      const j = (cur + n) % N;
      if (!this._alive[j]) { slot = j; break; }
    }
    if (slot < 0) slot = cur;
    this._cursor = (slot + 1) % N;
    const p = this._p;
    p.x[slot] = x; p.z[slot] = z;
    p.vx[slot] = vx; p.vz[slot] = vz;
    p.age[slot] = 0; p.life[slot] = life;
    p.size[slot] = size; p.aMul[slot] = aMul;
    this._type[slot] = type;
    this._seed[slot] = Math.random();
    this._rot[slot] = Math.random() * 6.2832;
    if (!this._alive[slot]) this._count++;
    this._alive[slot] = 1;
    return slot;
  }

  update(dt) {
    const p = this._p;
    const alive = this._alive;
    const a = this._attr;
    const pos = a.position.array;
    const opa = a.aOpacity.array;
    const size = a.aSize.array;
    const rot = a.aRot.array;
    const seed = a.aSeed.array;
    const type = a.aType.array;
    const damp = Math.max(0, 1 - 1.1 * dt);
    let n = 0;
    for (let i = 0; i < this._max; i++) {
      if (!alive[i]) continue;
      const age = (p.age[i] += dt);
      if (age >= p.life[i]) { alive[i] = 0; this._count--; continue; }
      p.vx[i] *= damp;
      p.vz[i] *= damp;
      pos[n * 3] = (p.x[i] += p.vx[i] * dt);
      pos[n * 3 + 1] = 0.18;
      pos[n * 3 + 2] = (p.z[i] += p.vz[i] * dt);
      const t = age / p.life[i];
      // 先浮现，再逐渐消散（与航行水花的泡沫同一条曲线）
      opa[n] = Math.min(1, age * 7) * Math.pow(1 - t, 1.15) * 0.8 * p.aMul[i];
      size[n] = p.size[i] * (1 + t * 2.2);
      rot[n] = this._rot[i];
      seed[n] = this._seed[i];
      type[n] = this._type[i];
      n++;
    }
    this._count = n;
    this._geo.setDrawRange(0, n);
    this._mesh.visible = n > 0;
    if (n > 0) flushAttrs(this._attr, n);
  }

  // 清场：所有泡沫立即消失。
  clear() {
    this._alive.fill(0);
    this._count = 0;
    this._geo.setDrawRange(0, 0);
    this._mesh.visible = false;
  }

  dispose() {
    this.scene.remove(this._mesh);
    this._geo.dispose();
    this._mesh.material.dispose();
    this._geo = null;
    this._mesh = null;
    this._alive.fill(0);
    this._count = 0;
  }
}
