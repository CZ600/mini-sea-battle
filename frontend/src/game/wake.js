import * as THREE from 'three';
import { OCEAN_WAVE_GLSL, OCEAN_RESOLVE_GLSL, OCEAN_TIME, WIND } from './ocean_waves.js';
import { SKY_MODEL_GLSL } from './atmosphere.js';
import { SEA_SHADING_GLSL, createSeaUniforms, bindSunShadow } from './fx_common.js';
import { POINT_SCALE } from './scene_sync.js';
import { hullHalfBeamFraction, hullOptsFor } from './ship_model.js';

// 航行水花与尾迹。
//
// 一艘船的水花由四部分组成：
//   0. 船体白浪带 —— 贴着水线、跟着船走的一圈白水（高速时船艏两侧推起的
//      白浪最明显，向艉部逐渐消失）；
// 后三部分发出后就留在水里、不再跟着船走：
//   1. 艉流带 —— 螺旋桨搅出的白色紊流带，贴在船后：刚出来时是一整片，
//      随年龄慢慢变宽、碎成条带、最后散掉；
//   2. 船艏 V 形臂 —— 船艏推开的浪向两侧后方张开（开尔文尾迹的两条边，
//      各与航迹成 19.5°），是两条一路向外漂的泡沫带；
//   3. 粒子 —— 艏部与两舷的白浪（贴水面的泡沫）、被掀起的喷溅（空中的
//      水花）和艉部翻腾的碎水。
//
// 所有几何在顶点着色器里落到"画出来的那片波面"上：与海面同一套波浪场，
// 并做与舰船浮态相同的反解（世界坐标 → 位移前坐标）。光照、云影、舰船
// 阴影与雾都和海面着色器用同一条公式（fx_common.js），泡沫读起来是海面
// 的一部分，而不是贴上去的白色贴图。
//
// 用法：任何会动的舰船实体（玩家、AI、联机里的其他船）各建一个，每帧
//   wake.tick(dt, { x, z, heading, velocityHeading, speed, maxSpeed, dive })
// opts.parent 传舰船的 group（位置 + 航向那个节点），白浪带挂在它下面。
// 船没了就 release()：不再发出，留在水里的泡沫自然散完再自己清掉。

const DEG = Math.PI / 180;

// 可调参数（也是测试断言的对象）。
export const WAKE_TUNING = Object.freeze({
  particles: 900,        // 每艘船的粒子池
  trailSections: 240,    // 艉流带最多记多少段
  trailAcross: 2,        // 近处艉流带横向分几条带（远处只画第一条）
  trailLife: 30,         // 秒：艉流带完全散掉
  armSections: 72,       // 每侧 V 形臂最多记多少段
  armLife: 9,            // 秒：V 形臂完全散掉（前端每秒外移约两个船身，离船艏两三百米就看不出了）
  hullBandSegments: 22,  // 白浪带每舷分几段
  hullBandFrom: 0.22,    // 白浪带从船长的哪个位置（0 艉 → 1 艏）开始
  // 发散浪的传播方向与"倒过来的航迹"成 35.26°，前端速度是航速的 √1.5 倍：
  // 两者合起来，前端的包络线正好与航迹成 19.47°（开尔文尾迹的张角）。
  armAngle: 35.26 * DEG,
  armSpread: 1.2247,
  nearRange: 900,        // 米：以内画满细节
  farRange: 3600,        // 米：以外不再画
});

const glslNum = (n) => {
  const s = Number(n).toFixed(4);
  return s.includes('.') ? s : `${s}.0`;
};

// 片元着色器里的值噪声（顶点着色器那份在 OCEAN_WAVE_GLSL 里；片元只需要
// 这两个函数，单独放一份着色器更短）。
const FOAM_NOISE_GLSL = /* glsl */`
const vec2 WIND = vec2(${WIND[0]}, ${WIND[1]});
float foamHash(vec2 p) {
  p = fract(p * vec2(0.1031, 0.1030));
  p += dot(p, p.yx + 33.33);
  return fract((p.x + p.y) * p.x);
}
float foamNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = foamHash(i);
  float b = foamHash(i + vec2(1.0, 0.0));
  float c = foamHash(i + vec2(0.0, 1.0));
  float d = foamHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * 2.0 - 1.0;
}
`;

const FAR_FADE_GLSL = '1.0 - smoothstep(1800.0, 3400.0, length(cameraPosition - vWorld))';
const FOG_GLSL = '1.0 - exp(-dist * dist * 0.00000004)';
// 贴水面的几何朝镜头方向拉回来一小段：海面网格是逐顶点位移后线性插值的，
// 画出来的波面与解析波面之间有出入（近处几厘米，远处网格变粗后几十厘米），
// 泡沫只比水面高几厘米的话，一半会被水面盖掉。沿视线方向拉回来，画面上的
// 位置不变，但深度一定比它压着的那片水面近。
const PULL_GLSL = /* glsl */`
vec3 pullToCamera(vec3 w, float dist) {
  return normalize(cameraPosition - w) * (0.3 + dist * 0.0015);
}
`;

// 远景雾色：视线水平方向上的天空色（与海面着色器同样的取法）
const FOG_COLOR_GLSL = /* glsl */`
vec3 horizonFogColor(vec3 worldPos) {
  vec2 toV = worldPos.xz - cameraPosition.xz;
  float tl = max(length(toV), 1.0);
  return sampleSky(normalize(vec3(toV.x / tl, 0.015, toV.y / tl)), normalize(uSunDir));
}
`;

// ── 艉流带与 V 形臂 ───────────────────────────────────────────────────────
//
// 几何是一串"截面"，每个截面记下它在哪、什么时候发出的、往哪个方向漂；顶点
// 着色器按当前时刻把它放到该在的位置，再落到波面上。所以 CPU 只在船走过
// 一段路时追加一个截面并重写这一条带，其余帧一个字节都不用上传。

const RIBBON_VERTEX = /* glsl */`
uniform float uTime;
uniform float uOceanTime;
uniform float uBeam;
uniform float uLod;
uniform float uSpeed;
uniform mat4 uShadowMatrix;
attribute float aBirth;
attribute vec2 aDrift;
attribute vec4 aWake;   // across, kind(0 艉流带 / 1 V 形臂), strength, seed
attribute vec2 aDir;    // 带的切线方向（世界 xz，单位向量）
varying vec2 vBand;     // 横向 -1..1，年龄（秒）
varying float vKind;
varying float vStrength;
varying float vSeed;
varying vec2 vDir;
varying vec3 vWorld;
varying vec3 vN;
varying vec4 vShadowCoord;
varying vec3 vFogColor;
varying float vFar;

${OCEAN_WAVE_GLSL}
${OCEAN_RESOLVE_GLSL}
${SKY_MODEL_GLSL}
${FOG_COLOR_GLSL}
${PULL_GLSL}

void main() {
  float kind = aWake.y;
  vec2 p;
  vec2 dir;
  float age = 0.0;
  float across = aWake.x;
  if (kind > 1.5) {
    // 船体白浪带：几何建在船体坐标里，跟着船走。外侧的边按航速伸缩。
    p = (modelMatrix * vec4(position, 1.0)).xz;
    vec2 outward = normalize((modelMatrix * vec4(aDir.x, 0.0, aDir.y, 0.0)).xz + vec2(1e-5, 0.0));
    p += outward * aWake.w * across * (0.45 + 0.75 * uSpeed - 1.0);
    dir = normalize((modelMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xz + vec2(1e-5, 0.0));
    vStrength = aWake.z * uSpeed;
  } else {
    age = max(uTime - aBirth, 0.0);
    // 远处只画每段的第一条带：把它拉到整个宽度
    float nq = float(${WAKE_TUNING.trailAcross});
    across = mix(aWake.x, aWake.x * nq + (nq - 1.0), uLod);

    vec2 side = vec2(-aDir.y, aDir.x);
    // 艉流带：从半个船宽起步，先快后慢地变宽；V 形臂：从船艏两舷的一股白浪
    // 起步，越远越宽也越淡
    float halfTrail = uBeam * (0.42 + 0.46 * (1.0 - exp(-age / 5.0))) + 0.045 * age;
    float halfArm = (1.3 + 0.30 * age) * min(uBeam * 0.18, 1.0);
    p = position.xz + aDrift * age + side * across * mix(halfTrail, halfArm, kind);

    float life = mix(${glslNum(WAKE_TUNING.trailLife)}, ${glslNum(WAKE_TUNING.armLife)}, kind);
    float u = clamp(age / life, 0.0, 1.0);
    vStrength = aWake.z * pow(1.0 - u, mix(1.6, 1.8, kind)) * min(age * mix(6.0, 3.0, kind), 1.0);
    dir = aDir;
  }

  float dist = length(p - cameraPosition.xz);
  vec4 s = oceanSurfaceAt(p, uOceanTime, dist);
  vec3 world = vec3(p.x, s.x + 0.03, p.y);
  world += pullToCamera(world, dist);

  vBand = vec2(across, age);
  vKind = kind;
  vSeed = aWake.w;
  vDir = dir;
  vWorld = world;
  vN = normalize(vec3(-s.y, 1.0, -s.z));
  vShadowCoord = uShadowMatrix * vec4(world, 1.0);
  vFar = ${FAR_FADE_GLSL};
  vFogColor = horizonFogColor(world);

  gl_Position = projectionMatrix * viewMatrix * vec4(world, 1.0);
}
`;

const RIBBON_FRAGMENT = /* glsl */`
uniform float uTime;
varying vec2 vBand;
varying float vKind;
varying float vStrength;
varying float vSeed;
varying vec2 vDir;
varying vec3 vWorld;
varying vec3 vN;
varying vec4 vShadowCoord;
varying vec3 vFogColor;
varying float vFar;

${SKY_MODEL_GLSL}
#include <packing>
${SEA_SHADING_GLSL}
${FOAM_NOISE_GLSL}

void main() {
  // 泡沫纹理：坐标轴对准水流方向，沿流向的频率低 —— 泡沫被拉成一条条顺流的
  // 短带；三层倍频，最细的一层给出碎粒。
  vec2 flow = vDir;
  vec2 side = vec2(-flow.y, flow.x);
  vec2 q = vec2(dot(vWorld.xz, flow), dot(vWorld.xz, side));
  vec2 drift = vec2(dot(WIND, flow), dot(WIND, side)) * uTime * 0.35;
  // 噪声只看世界坐标：截面自带的随机种子只用来错开年龄阈值（它沿带的方向
  // 是逐段线性插值的，拿去推移噪声会搓出一段一段的梳齿）。
  float n1 = foamNoise((q + drift) * vec2(0.045, 0.150));
  float n2 = foamNoise((q + drift * 1.6) * vec2(0.110, 0.360) + 31.0);
  float n3 = foamNoise(q * vec2(0.260, 0.900) + 57.0);
  float n = 0.5 + 0.5 * (0.58 * n1 + 0.28 * n2 + 0.14 * n3);

  // 船体白浪带：贴着船体的一侧是整片白水，向外散成碎沫
  float hullEr = mix(-0.05, 0.80, pow(vBand.x, 0.7));
  float hullDens = n * (0.35 + 0.65 * (1.0 - vBand.x)) + (1.0 - vBand.x) * 0.45;
  float hullFoam = smoothstep(hullEr, hullEr + 0.26, hullDens) * vStrength * vFar;

  // 边缘被噪声扰动：两条笔直的边是"贴图感"的来源。V 形臂的边更松散。
  float edge = 1.0 - smoothstep(mix(0.30, 0.0, vKind), 1.0, abs(vBand.x) + n1 * 0.22 + n2 * 0.16);
  // 随年龄碎裂：阈值抬高，泡沫从整片散成一块块。V 形臂离船艏不远就散了。
  float life = mix(${glslNum(WAKE_TUNING.trailLife)}, ${glslNum(WAKE_TUNING.armLife)}, vKind);
  float u = clamp(vBand.y / life, 0.0, 1.0);
  // 艉流带先是整片、再出空洞、最后剩零散的条；V 形臂从一开始就是断续的碎沫
  float erode = mix(mix(0.12, 0.72, pow(u, 0.8)), mix(0.30, 0.88, pow(u, 0.6)), vKind) + vSeed * 0.06;
  float dens = n * mix(0.30 + 0.70 * edge, 0.10 + 0.90 * edge, vKind) + edge * mix(0.14, 0.10, vKind);
  float foam = mix(smoothstep(erode, erode + 0.26, dens) * vStrength * edge, hullFoam, step(1.5, vKind));
  if (foam < 0.004) discard;

  vec3 col = foamRadiance(vWorld, vN, sunShadowAt(vShadowCoord));
  float dist = length(cameraPosition - vWorld);
  col = mix(col, vFogColor, ${FOG_GLSL});
  gl_FragColor = vec4(col, min(foam, 0.96));
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ── 粒子：白浪 / 喷溅 / 水雾 / 艉部碎水 ───────────────────────────────────
//
// 类型：0 喷溅（抛物线飞行，落回水面变成泡沫）、1 泡沫（贴水面，缓慢
// 扩散后消散）、2 水雾（又大又淡的半透明团）。

export const POINT_VERTEX = /* glsl */`
uniform float uOceanTime;
uniform float uPointScale;
uniform mat4 uShadowMatrix;
attribute float aOpacity;
attribute float aSize;
attribute float aRot;
attribute float aSeed;
attribute float aType;
varying float vOpacity;
varying float vRot;
varying float vSeed;
varying float vType;
varying vec3 vWorld;
varying vec3 vN;
varying vec4 vShadowCoord;
varying vec3 vFogColor;

${OCEAN_WAVE_GLSL}
${OCEAN_RESOLVE_GLSL}
${SKY_MODEL_GLSL}
${FOG_COLOR_GLSL}
${PULL_GLSL}

bool isFoam(float t) { return t > 0.5 && t < 1.5; }

void main() {
  // 空闲的槽位直接丢到裁剪面外，不去做波面反解
  if (aSize <= 0.0) {
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    return;
  }
  vec3 p = position;
  float dist = length(p.xz - cameraPosition.xz);
  vec4 s = oceanSurfaceAt(p.xz, uOceanTime, dist);
  // 泡沫贴在波面上；空中的喷溅落回波面之上，不会被浪盖住或悬空
  p.y = isFoam(aType) ? s.x + 0.03 : max(p.y, s.x + 0.03);
  p += pullToCamera(p, dist);
  vN = normalize(vec3(-s.y, 1.0, -s.z));
  vec4 mvPos = modelViewMatrix * vec4(p, 1.0);
  gl_PointSize = min(aSize * uPointScale / max(-mvPos.z, 0.1), 220.0);
  gl_Position = projectionMatrix * mvPos;

  vOpacity = aOpacity;
  vRot = aRot;
  vSeed = aSeed;
  vType = aType;
  vWorld = p;
  vShadowCoord = uShadowMatrix * vec4(p, 1.0);
  vFogColor = horizonFogColor(p);
}
`;

// 爆炸水花、沉船周围的泡沫（fx_pools.js）也用这两个着色器：贴在波面上、与
// 航行水花同一种泡沫。
export const POINT_FRAGMENT = /* glsl */`
varying float vOpacity;
varying float vRot;
varying float vSeed;
varying float vType;
varying vec3 vWorld;
varying vec3 vN;
varying vec4 vShadowCoord;
varying vec3 vFogColor;

${SKY_MODEL_GLSL}
#include <packing>
${SEA_SHADING_GLSL}
${FOAM_NOISE_GLSL}

void main() {
  vec2 uv = gl_PointCoord - 0.5;
  float c = cos(vRot);
  float s = sin(vRot);
  uv = mat2(c, -s, s, c) * uv * 2.0;
  float r = length(uv);
  if (r > 1.0) discard;
  float n = 0.55 * foamNoise(uv * 1.7 + vSeed * 9.0) + 0.30 * foamNoise(uv * 3.6 - vSeed * 5.0 + 3.7)
          + 0.15 * foamNoise(uv * 7.0 + vSeed * 2.0);
  // 喷溅：亮白的软边水团，轮廓略不规则
  float sprayA = pow(1.0 - smoothstep(0.0, 1.0, r + n * 0.14), 1.3);
  // 泡沫：边缘溶成碎粒的团状白沫（与艉流带同一类纹理），中间厚、边上散成渣
  float foamBase = (1.0 - smoothstep(0.10, 1.0, r)) * (0.40 + 0.85 * n);
  float foamA = smoothstep(0.32, 0.74, foamBase + 0.18 * (1.0 - r));
  // 水雾：又大又淡
  float mistA = pow(1.0 - r, 2.4);
  float a = sprayA;
  a = mix(a, foamA, step(0.5, vType) * step(vType, 1.5));
  a = mix(a, mistA, step(1.5, vType));
  a *= vOpacity * ${FAR_FADE_GLSL};
  if (a < 0.006) discard;

  vec3 col = foamRadiance(vWorld, vN, sunShadowAt(vShadowCoord));
  // 水雾里悬着细小的水珠，多带走一点天光的蓝
  col = mix(col, col * vec3(0.88, 0.95, 1.08), step(1.5, vType));
  float dist = length(cameraPosition - vWorld);
  col = mix(col, vFogColor, ${FOG_GLSL});
  gl_FragColor = vec4(col, a);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// 一条带的截面记录。
const makeSections = (n) => ({
  x: new Float32Array(n), z: new Float32Array(n), birth: new Float32Array(n),
  // a/b：艉流带里是航迹方向，V 形臂里是向外漂移的速度（世界 xz）
  a: new Float32Array(n), b: new Float32Array(n),
  strength: new Float32Array(n), run: new Float32Array(n), seed: new Float32Array(n),
  // V 形臂自己的切线方向
  tx: new Float32Array(n), tz: new Float32Array(n),
  count: 0,
});

export class ShipWake {
  constructor(scene, opts = {}) {
    this.scene = scene;
    this.length = opts.length || 10;
    this.width = opts.width || 3;
    this.shipClass = opts.shipClass || null;
    this._t = 0;              // 本实例的时钟（秒）
    this._lastEmit = -1e9;
    this._active = 0;
    this._destroyed = false;
    this._released = false;
    this._lod = -1;
    this._emitAcc = 0;
    this._run = 1;
    // 置 false 时不画（预览页做开销对照用）；泡沫照常老化。
    this.enabled = true;

    this._buildParticles(opts.particles || WAKE_TUNING.particles);
    this._buildRibbons(
      opts.trailSections || WAKE_TUNING.trailSections,
      opts.trailAcross || WAKE_TUNING.trailAcross,
      opts.armSections || WAKE_TUNING.armSections,
    );
    if (opts.parent) this._buildHullBand(opts.parent);
  }

  // ── 粒子 ────────────────────────────────────────────────────────────────

  _buildParticles(max) {
    this._max = max;
    this._nextIdx = 0;
    const f32 = () => new Float32Array(max);
    this._px = f32(); this._py = f32(); this._pz = f32();
    this._vx = f32(); this._vy = f32(); this._vz = f32();
    this._life = f32(); this._maxLife = f32(); this._size0 = f32();
    this._type = f32(); this._alphaMul = f32();
    this._alive = new Uint8Array(max);

    const positions = new Float32Array(max * 3);
    const opacities = new Float32Array(max);
    const sizes = new Float32Array(max);
    const rotations = new Float32Array(max);
    const seeds = new Float32Array(max);
    const types = new Float32Array(max);
    for (let i = 0; i < max; i++) positions[i * 3 + 1] = -100;

    const geo = new THREE.BufferGeometry();
    const attr = (arr, k) => {
      const a = new THREE.BufferAttribute(arr, k);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    geo.setAttribute('position', attr(positions, 3));
    geo.setAttribute('aOpacity', attr(opacities, 1));
    geo.setAttribute('aSize', attr(sizes, 1));
    geo.setAttribute('aRot', attr(rotations, 1));
    geo.setAttribute('aSeed', attr(seeds, 1));
    geo.setAttribute('aType', attr(types, 1));

    const uniforms = { ...createSeaUniforms(this.scene), uOceanTime: OCEAN_TIME, uPointScale: POINT_SCALE };
    const mat = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: POINT_VERTEX,
      fragmentShader: POINT_FRAGMENT,
      transparent: true,
      depthWrite: false,
    });

    this._wakeMesh = new THREE.Points(geo, mat);
    this._wakeMesh.frustumCulled = false;
    // 泡沫本身贴着水面，不该再出现在海面倒影里。
    this._wakeMesh.userData.noReflect = true;
    this._wakeMesh.onBeforeRender = (_r, scn) => bindSunShadow(uniforms, scn);
    this.scene.add(this._wakeMesh);
  }

  // 发出一个粒子。s = 速度比，speed = 航速（米/秒，正值）；船的位置与朝向取
  // this._sh（由 _emitFromShip 设置）。
  _emit(s, speed) {
    const idx = this._nextIdx;
    this._nextIdx = (idx + 1) % this._max;
    if (!this._alive[idx]) this._active++;
    this._alive[idx] = 1;

    const sh = this._sh;
    const sinH = Math.sin(sh.heading);
    const cosH = Math.cos(sh.heading);
    const halfLen = this.length / 2;
    const halfW = this.width / 2;
    const hull = 1 + this.width * 0.10;
    const rnd = Math.random;
    // 各部位的占比随速度变化：低速只有艉部泡沫，高速时艏部的白浪与喷溅占主导
    const wBowFoam = 0.14 + 0.20 * s;
    const wSideFoam = 0.04 + 0.07 * s;
    const wSpray = s > 0.30 ? (s - 0.30) * 0.62 : 0;
    const wMist = s > 0.45 ? (s - 0.45) * 0.40 : 0;
    const wSternFoam = 0.30 - 0.10 * s;
    const wSternChurn = 0.06 + 0.10 * s;
    const wSum = wBowFoam + wSideFoam + wSpray + wMist + wSternFoam + wSternChurn;
    let roll = rnd() * wSum;

    let type;      // 0 喷溅 / 1 泡沫 / 2 水雾
    let z;         // 沿船长的位置（船艏为正）
    let lat;       // 横向位置（右舷为正）
    let y0;        // 初始高度；泡沫不设（贴水面）
    let vx = 0; let vy = 0; let vz = 0;   // 世界坐标下的速度
    let life;
    let size;
    let alphaMul = 1;
    // 船体坐标 → 世界：x += sinH·z + cosH·lat；z += cosH·z − sinH·lat。
    // 右舷方向 = (cosH, −sinH)，向艏方向 = (sinH, cosH)。
    let outward;   // 横向速度（右舷为正）
    let along = 0; // 沿船长方向的速度
    let prop = 0;  // 沿航迹方向的速度（艉部的水被螺旋桨向后推）
    const fwdX = Math.sin(sh.velocityHeading);
    const fwdZ = Math.cos(sh.velocityHeading);

    if (roll < wBowFoam) {
      // 艏部白浪：船艏推开的白沫，向两侧涌出后留在水里
      type = 1;
      const side = rnd() < 0.5 ? -1 : 1;
      z = halfLen * (0.62 + 0.30 * rnd());
      lat = side * halfW * (0.25 + 0.55 * rnd()) * (1.25 - 0.6 * (z / halfLen));
      outward = side * (0.8 + 2.2 * s) * (0.6 + 0.8 * rnd());
      along = speed * 0.12;
      life = 2.2 + 1.6 * rnd();
      size = (0.35 + 0.40 * rnd()) * hull;
    } else if (roll < wBowFoam + wSideFoam) {
      // 两舷白浪：被船体推开的水线泡沫，沿船侧拖出白色条带（前半段船体）
      type = 1;
      const side = rnd() < 0.5 ? -1 : 1;
      z = halfLen * (-0.2 + 1.1 * rnd());
      lat = side * halfW * (0.96 + 0.20 * rnd());
      outward = side * (0.4 + 1.4 * s + 0.4 * rnd());
      along = speed * 0.06;
      life = 1.6 + 1.4 * rnd();
      size = (0.28 + 0.30 * rnd()) * hull * (0.6 + 0.5 * (z / halfLen + 0.2) / 1.3);
    } else if (roll < wBowFoam + wSideFoam + wSpray) {
      // 艏部喷溅：被艏柱掀起的 V 形水花，速度越快抛得越高越远
      type = 0;
      const side = rnd() < 0.5 ? -1 : 1;
      z = halfLen * (0.78 + 0.20 * rnd());
      lat = side * halfW * (0.30 + 0.50 * rnd());
      y0 = 0.3 + 0.5 * rnd();
      outward = side * (1.2 + 3.2 * s) * (0.7 + 0.6 * rnd());
      along = speed * (0.30 + 0.20 * rnd());
      vy = (1.0 + 3.2 * s) * (0.7 + 0.6 * rnd());
      life = 0.45 + 0.45 * rnd();
      size = (0.26 + 0.26 * rnd()) * hull;
    } else if (roll < wBowFoam + wSideFoam + wSpray + wMist) {
      // 水雾：高速时艏部溅起的细碎水沫，被船带起来的气流吹着往后飘
      type = 2;
      const side = rnd() < 0.5 ? -1 : 1;
      z = halfLen * (0.70 + 0.28 * rnd());
      lat = side * halfW * (0.35 + 0.60 * rnd());
      y0 = 0.4 + 0.5 * rnd();
      outward = side * (0.8 + 1.6 * s) * (0.6 + 0.8 * rnd());
      along = speed * (0.15 + 0.15 * rnd());
      vy = (0.5 + 1.2 * s) * (0.7 + 0.6 * rnd());
      life = 0.9 + 0.7 * rnd();
      size = (0.9 + 0.8 * rnd()) * hull;
      alphaMul = 0.30;
    } else if (roll < wBowFoam + wSideFoam + wSpray + wMist + wSternFoam) {
      // 艉流泡沫：螺旋桨翻涌出的白色泡沫带，贴水面缓慢扩散
      type = 1;
      z = -halfLen * (0.90 + 0.15 * rnd());
      lat = (rnd() - 0.5) * 1.5 * halfW;
      prop = -speed * 0.05;
      vx = (rnd() - 0.5) * 1.2;
      vz = (rnd() - 0.5) * 1.2;
      life = 3.0 + 2.5 * rnd();
      size = (0.8 + 0.7 * rnd()) * hull;
    } else {
      // 艉部翻腾：艉流激起的小股碎水
      type = 0;
      z = -halfLen * (0.86 + 0.10 * rnd());
      lat = (rnd() - 0.5) * 1.3 * halfW;
      y0 = 0.35 + 0.3 * rnd();
      prop = -speed * 0.08;
      vx = (rnd() - 0.5) * 2.4;
      vz = (rnd() - 0.5) * 2.4;
      vy = (0.9 + 2.0 * s) + 1.2 * rnd();
      life = 0.40 + 0.40 * rnd();
      size = (0.6 + 0.4 * rnd()) * hull;
    }

    if (outward !== undefined) {
      // 艏部的粒子被掀起来后带着船的一部分前进速度，所以会往前飞一段
      vx = cosH * outward + sinH * along;
      vz = -sinH * outward + cosH * along;
      if (type !== 1) {
        vx += (rnd() - 0.5) * 0.8;
        vz += (rnd() - 0.5) * 0.8;
      }
    }
    vx += fwdX * prop;
    vz += fwdZ * prop;

    this._px[idx] = sh.x + sinH * z + cosH * lat;
    this._py[idx] = y0 !== undefined ? y0 : 0.18;
    this._pz[idx] = sh.z + cosH * z - sinH * lat;
    this._vx[idx] = vx;
    this._vy[idx] = vy;
    this._vz[idx] = vz;
    this._life[idx] = 0;
    this._maxLife[idx] = life;
    this._size0[idx] = size;
    this._type[idx] = type;
    this._alphaMul[idx] = alphaMul;

    const attrs = this._wakeMesh.geometry.attributes;
    attrs.aRot.array[idx] = rnd() * 6.2832;
    attrs.aSeed.array[idx] = rnd();
    attrs.aType.array[idx] = type;
  }

  _updateParticles(dt) {
    const attrs = this._wakeMesh.geometry.attributes;
    const positions = attrs.position.array;
    const opacities = attrs.aOpacity.array;
    const sizes = attrs.aSize.array;
    const types = attrs.aType.array;
    let active = 0;

    for (let i = 0; i < this._max; i++) {
      if (!this._alive[i]) continue;
      const life = (this._life[i] += dt);
      let maxLife = this._maxLife[i];
      if (life >= maxLife) {
        this._alive[i] = 0;
        positions[i * 3 + 1] = -100;
        opacities[i] = 0;
        sizes[i] = 0;
        continue;
      }
      active++;
      const i3 = i * 3;
      const type = this._type[i];
      if (type !== 1) {
        // 喷溅 / 水雾：抛物线飞行。喷溅落回水面后变成贴水面的泡沫，很快散掉；
        // 水雾是细小的水珠，飘一会儿就贴着水面摊开。
        this._vy[i] -= (type === 2 ? 1.2 : 6.5) * dt;
        const x = (this._px[i] += this._vx[i] * dt);
        let y = (this._py[i] += this._vy[i] * dt);
        const z = (this._pz[i] += this._vz[i] * dt);
        const floor = type === 2 ? 0.3 : 0.22;
        let t = life / maxLife;
        if (y <= floor) {
          y = floor;
          this._py[i] = y;
          this._vy[i] = 0;
          this._vx[i] *= 0.3;
          this._vz[i] *= 0.3;
          if (type === 2) {
            const damp = Math.max(0, 1 - 1.6 * dt);
            this._vx[i] *= damp;
            this._vz[i] *= damp;
            opacities[i] = Math.pow(1 - t, 1.4) * this._alphaMul[i];
            sizes[i] = this._size0[i] * (1 + t * 2.6);
          } else {
            maxLife = Math.min(maxLife, life + 0.30);
            this._maxLife[i] = maxLife;
            const t2 = life / maxLife;
            // 换成泡沫的生长曲线，但保持此刻的大小连续
            this._size0[i] *= (1 + t * 1.6) / (1 + t2 * 2.2);
            this._type[i] = 1;
            types[i] = 1;
            t = t2;
            opacities[i] = Math.pow(1 - t, 1.15) * 0.9;
            sizes[i] = this._size0[i] * (1 + t * 2.2);
          }
        } else {
          const grow = type === 2 ? 2.6 : 1.6;
          opacities[i] = Math.pow(1 - t, type === 2 ? 1.4 : 1.5) * this._alphaMul[i];
          sizes[i] = this._size0[i] * (1 + t * grow);
        }
        positions[i3] = x;
        positions[i3 + 1] = y;
        positions[i3 + 2] = z;
      } else {
        // 泡沫：贴水面缓慢漂移扩散，先浮现再逐渐消散
        const x = (this._px[i] += this._vx[i] * dt);
        const z = (this._pz[i] += this._vz[i] * dt);
        if (this._vx[i] !== 0 || this._vz[i] !== 0) {
          const damp = Math.max(0, 1 - 1.1 * dt);
          this._vx[i] *= damp;
          this._vz[i] *= damp;
        }
        positions[i3] = x;
        positions[i3 + 2] = z;
        const t = life / maxLife;
        const rise = Math.min(1, life * 7);
        opacities[i] = rise * Math.pow(1 - t, 1.15) * 0.8 * this._alphaMul[i];
        sizes[i] = this._size0[i] * (1 + t * 2.2);
      }
    }
    this._active = active;
    attrs.position.needsUpdate = true;
    attrs.aOpacity.needsUpdate = true;
    attrs.aSize.needsUpdate = true;
    attrs.aType.needsUpdate = true;
    // 在 _emit 中写入、此处置脏（每帧统一上传）
    attrs.aRot.needsUpdate = true;
    attrs.aSeed.needsUpdate = true;
  }

  // ── 艉流带与 V 形臂 ─────────────────────────────────────────────────────

  _buildRibbons(maxTrail, across, maxArm) {
    this._maxTrail = maxTrail;
    this._across = across;
    this._maxArm = maxArm;
    // 顶点区段按实际用量紧密排列：[艉流带第一条带][V 形臂][艉流带其余
    // 条带]。远处的船只画前两段（第一条带在远处被拉到整个宽度）。
    const cap = maxTrail * 6 * across + 2 * maxArm * 6;

    const mk = (n, k) => {
      const a = new THREE.BufferAttribute(new Float32Array(n * k), k);
      a.setUsage(THREE.DynamicDrawUsage);
      return a;
    };
    this._rbPos = mk(cap, 3);
    this._rbBirth = mk(cap, 1);
    this._rbDrift = mk(cap, 2);
    this._rbWake = mk(cap, 4);
    this._rbDir = mk(cap, 2);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', this._rbPos);
    geo.setAttribute('aBirth', this._rbBirth);
    geo.setAttribute('aDrift', this._rbDrift);
    geo.setAttribute('aWake', this._rbWake);
    geo.setAttribute('aDir', this._rbDir);
    geo.setDrawRange(0, 0);

    const uniforms = {
      ...createSeaUniforms(this.scene), uOceanTime: OCEAN_TIME,
      uTime: { value: 0 }, uBeam: { value: this.width }, uLod: { value: 0 }, uSpeed: { value: 0 },
    };
    this._ribbonUniforms = uniforms;
    const mat = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: RIBBON_VERTEX,
      fragmentShader: RIBBON_FRAGMENT,
      // V 形臂与艉流带的朝向相反（一个背离航迹、一个顺着航迹），三角形的
      // 绕序也就相反：贴在水面上的薄片没有正反面，两面都画。
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
    });
    this._trailMesh = new THREE.Mesh(geo, mat);
    this._trailMesh.frustumCulled = false;
    this._trailMesh.renderOrder = 1;
    this._trailMesh.userData.noReflect = true;
    this._trailMesh.onBeforeRender = (_r, scn) => bindSunShadow(uniforms, scn);
    this.scene.add(this._trailMesh);

    this._trail = makeSections(maxTrail);
    this._arms = [makeSections(maxArm), makeSections(maxArm)];
  }

  // ── 船体白浪带 ───────────────────────────────────────────────────────────
  //
  // 一圈贴着水线的白水，建在船体坐标里、挂在舰船的 group 下面（只继承位置与
  // 航向，不随浪摇晃），顶点着色器再把它落到波面上。几何是静态的，只有航速
  // 通过 uniform 控制它的宽窄与浓淡。

  _buildHullBand(parent) {
    const N = WAKE_TUNING.hullBandSegments;
    const from = WAKE_TUNING.hullBandFrom;
    const L = this.length;
    const opts = hullOptsFor(this.shipClass);
    const halfBeamAt = (t) => Math.max(0.02, hullHalfBeamFraction(t, opts)) * this.width * 0.5 * 0.96;
    const hull = 1 + this.width * 0.10;
    const smooth = (a, b, x) => {
      const u = Math.min(1, Math.max(0, (x - a) / (b - a)));
      return u * u * (3 - 2 * u);
    };
    // 越靠船艏白浪越大：中体几乎没有，艏部最盛
    const profile = (t) => smooth(0.25, 0.62, t) * (0.45 + 0.9 * smooth(0.62, 0.96, t));
    const width = (t) => hull * (0.25 + 1.1 * smooth(0.5, 0.95, t));

    const count = 2 * N * 6;
    const pos = new Float32Array(count * 3);
    const birth = new Float32Array(count);
    const drift = new Float32Array(count * 2);
    const wake = new Float32Array(count * 4);
    const dir = new Float32Array(count * 2);
    let v = 0;
    const put = (x, z, across, t, sign) => {
      pos[v * 3] = x;
      pos[v * 3 + 1] = 0;
      pos[v * 3 + 2] = z;
      wake[v * 4] = across;
      wake[v * 4 + 1] = 2;
      wake[v * 4 + 2] = profile(t);
      wake[v * 4 + 3] = width(t);
      dir[v * 2] = sign;      // 舷外方向（船体坐标）
      dir[v * 2 + 1] = 0;
      v++;
    };
    for (const sign of [1, -1]) {
      for (let i = 0; i < N; i++) {
        const t0 = from + (1 - from) * (i / N);
        const t1 = from + (1 - from) * ((i + 1) / N);
        const z0 = -L / 2 + t0 * L;
        const z1 = -L / 2 + t1 * L;
        const hb0 = halfBeamAt(t0);
        const hb1 = halfBeamAt(t1);
        // 内沿略微探进船体，外沿在 aWake.w 给出的基础宽度上（着色器按航速伸缩）
        put(sign * hb0 * 0.97, z0, 0, t0, sign);
        put(sign * (hb0 + width(t0)), z0, 1, t0, sign);
        put(sign * hb1 * 0.97, z1, 0, t1, sign);
        put(sign * (hb0 + width(t0)), z0, 1, t0, sign);
        put(sign * (hb1 + width(t1)), z1, 1, t1, sign);
        put(sign * hb1 * 0.97, z1, 0, t1, sign);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aBirth', new THREE.BufferAttribute(birth, 1));
    geo.setAttribute('aDrift', new THREE.BufferAttribute(drift, 2));
    geo.setAttribute('aWake', new THREE.BufferAttribute(wake, 4));
    geo.setAttribute('aDir', new THREE.BufferAttribute(dir, 2));

    // 与艉流带共用同一组 uniform（同一个时钟、同一个航速）
    const uniforms = this._ribbonUniforms;
    const mat = new THREE.ShaderMaterial({
      uniforms,
      vertexShader: RIBBON_VERTEX,
      fragmentShader: RIBBON_FRAGMENT,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false,
    });
    this._bandMesh = new THREE.Mesh(geo, mat);
    this._bandMesh.frustumCulled = false;
    this._bandMesh.renderOrder = 1;
    this._bandMesh.userData.noReflect = true;
    this._bandMesh.onBeforeRender = (_r, scn) => bindSunShadow(uniforms, scn);
    parent.add(this._bandMesh);
  }

  _setVert(vi, sec, i, kind, acrossV, dirX, dirZ, strength) {
    this._rbPos.array[vi * 3] = sec.x[i];
    this._rbPos.array[vi * 3 + 1] = 0;
    this._rbPos.array[vi * 3 + 2] = sec.z[i];
    this._rbBirth.array[vi] = sec.birth[i];
    this._rbDrift.array[vi * 2] = sec.a[i];
    this._rbDrift.array[vi * 2 + 1] = sec.b[i];
    const w = this._rbWake.array;
    w[vi * 4] = acrossV;
    w[vi * 4 + 1] = kind;
    w[vi * 4 + 2] = strength;
    w[vi * 4 + 3] = sec.seed[i];
    this._rbDir.array[vi * 2] = dirX;
    this._rbDir.array[vi * 2 + 1] = dirZ;
  }

  // 第 i 个截面与它前一个截面之间的一个条带（k 是横向第几条）。
  // 两个截面不属于同一段航迹（中间停过船）就不画。
  _quad(vi, sec, i, kind, k, n, tangent) {
    const j = i - 1;
    const st = sec.run[i] === sec.run[j] ? 1 : 0;
    const a0 = -1 + (2 * k) / n;
    const a1 = -1 + (2 * (k + 1)) / n;
    const sN = sec.strength[i] * st;
    const sO = sec.strength[j] * st;
    const [dxN, dzN] = tangent(sec, i);
    const [dxO, dzO] = tangent(sec, j);
    this._setVert(vi, sec, i, kind, a0, dxN, dzN, sN);
    this._setVert(vi + 1, sec, j, kind, a0, dxO, dzO, sO);
    this._setVert(vi + 2, sec, i, kind, a1, dxN, dzN, sN);
    this._setVert(vi + 3, sec, j, kind, a0, dxO, dzO, sO);
    this._setVert(vi + 4, sec, j, kind, a1, dxO, dzO, sO);
    this._setVert(vi + 5, sec, i, kind, a1, dxN, dzN, sN);
  }

  // 艉流带的切线 = 发出时的航迹方向（存在 a/b 里）。
  _trailTangent(sec, i) {
    return [sec.a[i], sec.b[i]];
  }

  // V 形臂的切线 = 它的包络线方向（发出时算好，见 _emitFromShip）。
  _armTangent(sec, i) {
    return [sec.tx[i], sec.tz[i]];
  }

  // 把三条带全部重写进顶点缓冲。每条带只连相邻两个截面，所以追加一个截面
  // 或整体前移之后都要重写；一共几千个顶点，而每次追加隔着一两米的航程。
  _rewriteRibbons() {
    const trail = this._trail;
    const n = trail.count;
    for (let i = 1; i < n; i++) this._quad(i * 6, trail, i, 0, 0, this._across, this._trailTangent);
    let o = n * 6;
    for (const sec of this._arms) {
      for (let i = 1; i < sec.count; i++) this._quad(o + i * 6, sec, i, 1, 0, 1, this._armTangent);
      o += sec.count * 6;
    }
    for (let k = 1; k < this._across; k++) {
      for (let i = 1; i < n; i++) this._quad(o + i * 6, trail, i, 0, k, this._across, this._trailTangent);
      o += n * 6;
    }
  }

  _pushSection(sec, x, z, a, b, strength, spacing, tangent) {
    const n = sec.count;
    // 航迹段编号按带各自延续（上一段的编号）；只有真的隔了很远才另起一段
    let run = n > 0 ? sec.run[n - 1] : this._run;
    if (n > 0) {
      const dx = x - sec.x[n - 1];
      const dz = z - sec.z[n - 1];
      const d2 = dx * dx + dz * dz;
      // 隔了一段很远的路（重生、瞬移）：另起一段航迹，不把两段连起来
      if (d2 > spacing * spacing * 144) run = ++this._run;
      else if (d2 < spacing * spacing) return;
    }
    if (n >= sec.x.length) this._compact(sec);
    const i = sec.count;
    sec.x[i] = x;
    sec.z[i] = z;
    sec.birth[i] = this._t;
    sec.a[i] = a;
    sec.b[i] = b;
    sec.strength[i] = strength;
    sec.run[i] = run;
    sec.seed[i] = Math.random();
    if (tangent) { sec.tx[i] = tangent[0]; sec.tz[i] = tangent[1]; }
    sec.count = i + 1;
    this._rewriteRibbons();
    this._flushRibbons();
  }

  _flushRibbons() {
    this._rbPos.needsUpdate = true;
    this._rbBirth.needsUpdate = true;
    this._rbDrift.needsUpdate = true;
    this._rbWake.needsUpdate = true;
    this._rbDir.needsUpdate = true;
  }

  // 段数记满后丢掉最老的四分之一，其余整体前移。
  _compact(sec) {
    const drop = Math.floor(sec.x.length / 4);
    for (const key of Object.keys(sec)) {
      if (sec[key] && sec[key].copyWithin) sec[key].copyWithin(0, drop, sec.count);
    }
    sec.count -= drop;
  }

  // ── 每帧 ────────────────────────────────────────────────────────────────

  // sh 为空表示只让已有的泡沫继续老化（船已经没了）。
  tick(dt, sh) {
    if (this._destroyed) return;
    this._t += dt;
    this._ribbonUniforms.uTime.value = this._t;
    if (sh) this._emitFromShip(dt, sh);
    else this._ribbonUniforms.uSpeed.value = 0;
    this._updateParticles(dt);
    this._updateLod();
  }

  _emitFromShip(dt, sh) {
    const speed = Math.abs(sh.speed || 0);
    const s = Math.min(1, speed / (sh.maxSpeed || 16.67));
    this._ribbonUniforms.uSpeed.value = speed < 0.6 || (sh.dive || 0) > 0.4 ? 0 : Math.pow(s, 1.5);
    if (speed < 0.6 || (sh.dive || 0) > 0.4) {
      this._emitAcc = 0;
      return;
    }
    this._sh = sh;
    this._lastEmit = this._t;
    const halfLen = this.length / 2;
    const halfW = this.width / 2;
    const sinH = Math.sin(sh.heading);
    const cosH = Math.cos(sh.heading);

    // 粒子：单位时间的发射量随速度比快速上升，总量封顶避免打爆粒子池
    this._emitAcc += (20 + 430 * Math.pow(s, 1.6)) * dt;
    let guard = 0;
    while (this._emitAcc >= 1 && guard++ < 64) {
      this._emit(s, speed);
      this._emitAcc -= 1;
    }
    if (guard >= 64) this._emitAcc = 0;

    // 艉流带：截面取艉部稍后方，沿实际运动方向拖尾
    const sinV = Math.sin(sh.velocityHeading);
    const cosV = Math.cos(sh.velocityHeading);
    this._pushSection(
      this._trail, sh.x - sinH * halfLen * 0.92, sh.z - cosH * halfLen * 0.92,
      sinV, cosV, Math.pow(s, 0.8), Math.min(3.4, Math.max(2.0, speed * 0.16)), null,
    );

    // V 形臂：船艏两舷各一条。每个截面从船艏出发、沿发散方向 e 以航速的
    // armSpread 倍向外漂；所有截面的前端连起来就是与航迹成 19.5° 的包络线。
    if (s > 0.2) {
      const bowX = sh.x + sinH * halfLen * 0.96;
      const bowZ = sh.z + cosH * halfLen * 0.96;
      const lat = halfW * 0.35;
      const ct = Math.cos(WAKE_TUNING.armAngle);
      const st = Math.sin(WAKE_TUNING.armAngle);
      const k = WAKE_TUNING.armSpread;
      const v = k * speed;
      const strength = 0.75 * Math.pow(s, 1.3);
      const spacing = Math.min(7, Math.max(4, speed * 0.33));
      // 船体坐标 → 世界：右舷方向 r = (cosH, −sinH)，向艏 f = (sinH, cosH)。
      // 右舷：e = −f·ct + r·st；左舷：e = −f·ct − r·st。
      // 包络线方向 ∝ e·k − f（前端 Q = 船艏位置 − f·speed·age + e·v·age）。
      const push = (side, sg) => {
        const ex = -sinH * ct + sg * cosH * st;
        const ez = -cosH * ct - sg * sinH * st;
        const tx = ex * k - sinH;
        const tz = ez * k - cosH;
        const tn = Math.hypot(tx, tz) || 1;
        this._pushSection(
          this._arms[side], bowX + sg * cosH * lat, bowZ - sg * sinH * lat,
          ex * v, ez * v, strength, spacing, [tx / tn, tz / tn],
        );
      };
      push(0, 1);
      push(1, -1);
    }
  }

  _updateLod() {
    const cam = this.scene.userData && this.scene.userData._mainCamera;
    if (!this.enabled) {
      this._wakeMesh.visible = false;
      this._trailMesh.visible = false;
      if (this._bandMesh) this._bandMesh.visible = false;
      return;
    }
    const trail = this._trail;
    const n = trail.count;
    let visible = true;
    let far = false;
    if (cam && n > 0) {
      const i = n - 1;
      const d = Math.hypot(cam.position.x - trail.x[i], cam.position.z - trail.z[i]);
      far = d > WAKE_TUNING.nearRange;
      visible = d <= WAKE_TUNING.farRange;
    }
    this._wakeMesh.visible = visible;
    this._trailMesh.visible = visible;
    if (this._bandMesh) this._bandMesh.visible = visible;
    if (!visible) return;
    if (far !== this._lod) {
      this._lod = far;
      this._ribbonUniforms.uLod.value = far ? 1 : 0;
    }
    const nearCount = n * 6 + (this._arms[0].count + this._arms[1].count) * 6;
    this._trailMesh.geometry.setDrawRange(0, far ? nearCount : nearCount + n * 6 * (this._across - 1));
  }

  // 船没了：不再发出，留在水里的泡沫自然散完再自己清掉。
  release() {
    if (this._destroyed || this._released) return;
    this._released = true;
    if (!this.scene.userData) this.scene.userData = {};
    const list = this.scene.userData._fadingWakes || (this.scene.userData._fadingWakes = []);
    list.push(this);
  }

  // 泡沫是否已经全部散完。
  get isSpent() {
    if (this._active > 0) return false;
    return this._t - this._lastEmit > Math.max(WAKE_TUNING.trailLife, WAKE_TUNING.armLife) + 1;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this.scene.remove(this._wakeMesh);
    this.scene.remove(this._trailMesh);
    if (this._bandMesh) {
      this._bandMesh.parent?.remove(this._bandMesh);
      this._bandMesh.geometry.dispose();
      this._bandMesh.material.dispose();
      this._bandMesh = null;
    }
    this._wakeMesh.geometry.dispose();
    this._wakeMesh.material.dispose();
    this._trailMesh.geometry.dispose();
    this._trailMesh.material.dispose();
    this._wakeMesh = null;
    this._trailMesh = null;
    const list = this.scene.userData._fadingWakes;
    if (list) {
      const k = list.indexOf(this);
      if (k >= 0) list.splice(k, 1);
    }
  }
}
