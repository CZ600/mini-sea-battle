import * as THREE from 'three';
import { SKY_MODEL_GLSL, createSkyUniforms, CLOUD_HEIGHT } from './atmosphere.js';
import { OCEAN_TIME, OCEAN_WAVE_GLSL } from './ocean_waves.js';
import { CLOUD_SHADOW_UNIFORMS } from './render_pipeline.js';

// 海面着色器 v4：真实感海浪 + 光影。
//
// 结构上沿用 v3 的三层（结构性回归测试见 tests/water.test.js）：
//  [顶点层 · 涌浪 + 风浪] ocean_waves.js 的 Gerstner 波谱逐顶点位移，
//    相位被噪声扰动、振幅被波群调制 —— 波峰线弯曲断裂，海面成片起伏；
//  [片元层 · 细浪] 6 个倍频细浪只算坡度、不算位移，逐像素求值不受网格
//    分辨率限制；再叠两层可平铺的涟漪法线图（米级以下的毛细波）；
//  [光影] 折叠雅可比驱动的白沫、物理菲涅尔、GGX 太阳耀斑、波背透光。
//
// v4 新增：
//  - 倒影分三路：晴空按真实的反射方向取解析天空；云按反射光线与云层
//    平面的交点查云影贴图；舰船与岛屿来自镜像相机画的贴图（按投影坐标
//    采样，用大尺度波面的坡度扰动）；
//  - 太阳阴影：舰船在海面上投下影子（直接采样阴影贴图）；
//  - 云影：与舰船材质共用渲染管线的云影贴图，云团的影子会扫过海面；
//  - 浅水与拍岸浪：由地形高度图求水柱高度，岸边水色变青绿、能透出
//    海底，浪随水深衰减，岸线处有进退的白沫；
//  - 雾色随方位取自同一个大气模型（每个顶点 sampleSky），远处与天空
//    无缝相接。
//
// 对外接口与旧版一致：返回 Mesh，material.uniforms 含 time / uSunDir /
// uCameraPos，引擎每帧推进 time 即可（time 是全局共享的时钟对象）。

// 网格：中心 ±FINE_CELLS × FINE_SIZE 内是 FINE_SIZE 米一格，之后按等比
// 逐格放大到边缘。近处 4m/格给 17m 以上的风浪足够的位移分辨率，边缘
// 约 190m/格 只承载最长的涌浪；总顶点数 ≈ 10 万（旧版均匀 16m/格是 41 万）。
const GRID_SIZE = 10240;
const GRID_SEGMENTS = 320;
const FINE_CELLS = 50;
const FINE_SIZE = 4;

function createGradedGridGeometry() {
  const n = GRID_SEGMENTS / 2;
  const half = GRID_SIZE / 2;
  const growCells = n - FINE_CELLS;
  const target = half - FINE_CELLS * FINE_SIZE;
  // 二分求等比增长率 r：FINE_SIZE × (r^growCells − 1) / (r − 1) = target
  let lo = 1.0001;
  let hi = 1.25;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    const sum = FINE_SIZE * (Math.pow(mid, growCells) - 1) / (mid - 1);
    if (sum < target) lo = mid; else hi = mid;
  }
  const ratio = (lo + hi) / 2;

  const halfCoords = new Float64Array(n + 1);
  let x = 0;
  for (let i = 1; i <= FINE_CELLS; i++) {
    x += FINE_SIZE;
    halfCoords[i] = x;
  }
  let cell = FINE_SIZE;
  for (let i = FINE_CELLS + 1; i <= n; i++) {
    cell *= ratio;
    x += cell;
    halfCoords[i] = x;
  }
  const k = half / x;    // 归一到正好铺满 half
  const coords = new Float32Array(GRID_SEGMENTS + 1);
  for (let i = 0; i <= n; i++) {
    coords[n + i] = halfCoords[i] * k;
    coords[n - i] = -halfCoords[i] * k;
  }

  const stride = GRID_SEGMENTS + 1;
  const count = stride * stride;
  const position = new Float32Array(count * 3);
  for (let iz = 0; iz < stride; iz++) {
    for (let ix = 0; ix < stride; ix++) {
      const o = (iz * stride + ix) * 3;
      position[o] = coords[ix];
      position[o + 1] = 0;
      position[o + 2] = coords[iz];
    }
  }
  const index = new Uint32Array(GRID_SEGMENTS * GRID_SEGMENTS * 6);
  let ii = 0;
  for (let iz = 0; iz < GRID_SEGMENTS; iz++) {
    for (let ix = 0; ix < GRID_SEGMENTS; ix++) {
      const a = iz * stride + ix;
      const b = a + 1;
      const c = a + stride;
      const d = c + 1;
      // 从上方看逆时针 → 法线朝上
      index[ii++] = a; index[ii++] = c; index[ii++] = b;
      index[ii++] = b; index[ii++] = c; index[ii++] = d;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geo.setIndex(new THREE.BufferAttribute(index, 1));
  geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), half * Math.SQRT2 + 64);
  return geo;
}

// ── 涟漪法线图 ────────────────────────────────────────────────────────────
//
// 可平铺的细浪坡度图：几十个随机方向的余弦波，波数取整数以保证四边无缝，
// 波长在对数轴上均匀分布。两层不同尺度叠加，风向上的短波 + 交叉方向的
// 长波，逐像素给出米级以下的波纹。

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

let _rippleCache = null;

function createRippleNormalMaps() {
  if (_rippleCache) return _rippleCache;
  const build = (size, tile, minWave, maxWave, waveCount, seed, windBias) => {
    const rng = makeRng(seed);
    const waves = [];
    const nMax = Math.round(tile / minWave);
    const nMin = Math.max(1, Math.round(tile / maxWave));
    const windAngle = Math.atan2(0.5715, 0.8206);
    for (let i = 0; i < waveCount; i++) {
      // 波长在对数轴上均匀分布
      const n = Math.exp(Math.log(nMin) + (Math.log(nMax) - Math.log(nMin)) * rng());
      const ang = windAngle + (rng() * 2 - 1) * windBias;
      const nx = Math.max(1, Math.round(Math.abs(n * Math.cos(ang))));
      const nz = Math.max(1, Math.round(Math.abs(n * Math.sin(ang))));
      const kx = 2 * Math.PI * nx / tile;
      const kz = 2 * Math.PI * nz / tile;
      const k = Math.hypot(kx, kz);
      const len = 2 * Math.PI / k;
      // 坡度幅度：长波略陡、短波平缓（毛细波被表面张力压平）
      const slope = 0.030 + 0.045 * (len / maxWave) * (0.6 + 0.8 * rng());
      waves.push({ kx, kz, k, amp: slope / k, phase: rng() * Math.PI * 2 });
    }
    const data = new Uint8Array(size * size * 4);
    // 每个波在每个格点上的 cos / sin 表预先算好（波数是 2π 的整数倍 / tile，
    // 所以表首尾无缝）；逐像素只剩乘加。
    const tables = waves.map((w) => {
      const cx = new Float32Array(size);
      const sx = new Float32Array(size);
      const cz = new Float32Array(size);
      const sz = new Float32Array(size);
      for (let i = 0; i < size; i++) {
        const u = (i / size) * tile;
        cx[i] = Math.cos(w.kx * u + w.phase);
        sx[i] = Math.sin(w.kx * u + w.phase);
        cz[i] = Math.cos(w.kz * u);
        sz[i] = Math.sin(w.kz * u);
      }
      return { cx, sx, cz, sz, kx: w.kx, kz: w.kz, amp: w.amp };
    });
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        let gx = 0;
        let gz = 0;
        for (const t of tables) {
          // sin(kx·x + φ + kz·z) = sin A cos B + cos A sin B
          const s = t.amp * (t.sx[x] * t.cz[y] + t.cx[x] * t.sz[y]);
          gx -= s * t.kx;
          gz -= s * t.kz;
        }
        const inv = 1 / Math.hypot(gx, 1, gz);
        const o = (y * size + x) * 4;
        data[o] = Math.round((-gx * inv * 0.5 + 0.5) * 255);
        data[o + 1] = Math.round((-gz * inv * 0.5 + 0.5) * 255);
        data[o + 2] = Math.round((inv * 0.5 + 0.5) * 255);
        data[o + 3] = 255;
      }
    }
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    tex.anisotropy = 8;
    tex.needsUpdate = true;
    return tex;
  };
  // 大图：23m 平铺，1.5~14m 的波；小图：7.5m 平铺，0.4~3.6m 的毛细波。
  _rippleCache = {
    a: build(256, 23, 1.5, 14, 44, 911, 1.1),
    b: build(256, 7.5, 0.4, 3.6, 40, 533, 1.6),
  };
  return _rippleCache;
}

// 默认高度图：1×1，值 −100（"很深"），没有地形时用。
function createDeepHeightTexture() {
  const data = new Float32Array([-100]);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RedFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.needsUpdate = true;
  return tex;
}

const vertexShader = /* glsl */`
  uniform float time;
  uniform vec3 uCameraPos;
  uniform mat4 uReflMatrix;
  uniform mat4 uShadowMatrix;
  // 顶点着色器里采样器默认是 lowp（浮点范围只有 ±2），地形高度到 ±200，
  // 必须显式声明高精度。
  uniform highp sampler2D uHeightMap;
  uniform vec4 uHeightBounds;
  uniform float uHasTerrain;

  varying vec3 vWorldPos;
  varying vec2 vSlope;    // 涌浪 + 风浪坡度 (dy/dx, dy/dz)，片元层再叠加细浪
  varying float vHeight;  // 波高
  varying float vFold;    // 折叠雅可比：波峰处水平位移汇聚时明显变小
  varying float vShore;   // 静水深度因子：0 = 岸线，1 = 深水
  varying float vTerrainY;
  varying vec4 vReflCoord;
  varying vec4 vShadowCoord;
  varying vec3 vFogColor;
  varying vec2 vProjScale;

  ${OCEAN_WAVE_GLSL}
  ${SKY_MODEL_GLSL}

  // 地形高度（世界 y）。超出贴图范围按最深的算。
  float terrainHeightAt(vec2 xz) {
    vec2 uv = clamp((xz - uHeightBounds.xy) / uHeightBounds.zw, 0.0, 1.0);
    return texture2D(uHeightMap, uv).r;
  }

  void main() {
    vec3 base = (modelMatrix * vec4(position, 1.0)).xyz;
    vec2 p = base.xz;
    float t = time;
    float dist = length(p - uCameraPos.xz);

    float h; vec2 disp; vec2 slope; float fold;
    oceanField(p, t, dist, h, disp, slope, fold);

    // 浅水：浪被海底拖住而衰减，岸边的水面趋于平静（外海海床 ~10m 深处已不受影响）。
    float terrainY = uHasTerrain > 0.5 ? terrainHeightAt(p + disp) : -100.0;
    float shoal = smoothstep(0.0, 9.5, -terrainY);
    h *= mix(0.06, 1.0, shoal);
    slope *= mix(0.25, 1.0, shoal);

    vec3 pos = vec3(p.x + disp.x, h, p.y + disp.y);

    vWorldPos = pos;
    vHeight = h;
    vSlope = slope;
    vFold = fold;
    vShore = shoal;
    vTerrainY = terrainY;
    vReflCoord = uReflMatrix * vec4(pos, 1.0);
    vShadowCoord = uShadowMatrix * vec4(pos, 1.0);
    vProjScale = vec2(projectionMatrix[0][0], projectionMatrix[1][1]);

    // 雾色随方位变化：取"相机 → 本顶点"水平方向上的天空色。
    vec2 toV = p - uCameraPos.xz;
    float tl = max(length(toV), 1.0);
    vFogColor = sampleSky(normalize(vec3(toV.x / tl, 0.015, toV.y / tl)), normalize(uSunDir));

    gl_Position = projectionMatrix * viewMatrix * vec4(pos, 1.0);
  }
`;

const fragmentShader = /* glsl */`
  uniform float time;
  uniform sampler2D uReflTex;
  uniform vec2 uReflTexel;
  uniform float uHasReflection;
  uniform sampler2D uNormalA;
  uniform sampler2D uNormalB;
  uniform sampler2D uShadowMap;
  uniform vec2 uShadowTexel;
  uniform float uHasShadow;
  uniform sampler2D tCloudShadow;
  uniform vec2 uCloudCenter;
  uniform float uCloudSize;
  uniform vec2 uCloudSunOffset;
  uniform vec3 uCloudRefl;
  uniform float uHasCloud;
  uniform float uDebug;

  varying vec3 vWorldPos;
  varying vec2 vSlope;
  varying float vHeight;
  varying float vFold;
  varying float vShore;
  varying float vTerrainY;
  varying vec4 vReflCoord;
  varying vec4 vShadowCoord;
  varying vec3 vFogColor;
  varying vec2 vProjScale;

  ${OCEAN_WAVE_GLSL}
  ${SKY_MODEL_GLSL}
  #include <packing>

  float fbm3(vec2 p) {
    float s = 0.0, a = 0.5;
    for (int i = 0; i < 3; i++) { s += valueNoise(p) * a; p = p * 2.13 + 11.7; a *= 0.5; }
    return s;
  }
  float fbm4(vec2 p) {
    float s = 0.0, a = 0.5;
    for (int i = 0; i < 4; i++) { s += valueNoise(p) * a; p = p * 2.17 + 7.3; a *= 0.5; }
    return s;
  }

  // 片元级细浪：只算坡度、不算位移，逐像素求值不受网格分辨率限制。
  // fade 按波长 × 距离淡出，防止远处摩尔纹。
  void chop(vec2 p, vec2 dir, float L, float slopeAmt, float fade, float warp, inout vec2 g) {
    if (fade <= 0.003) return;
    float k = 6.2831853 / L;
    float c = 2.1 * sqrt(1.5613 * L);
    float f = k * (dot(dir, p) - c * time + warp);
    g += dir * (slopeAmt * fade) * cos(f);
  }

  // 太阳阴影贴图里的一次深度比较。
  float shadowTap(vec2 uv, float z) {
    float d = unpackRGBAToDepth(texture2D(uShadowMap, uv));
    return step(z - 0.0012, d);
  }

  void main() {
    vec3 toCam = cameraPosition - vWorldPos;
    float dist = length(toCam);
    vec3 V = toCam / max(dist, 1e-4);
    vec2 p = vWorldPos.xz;
    vec3 sunDir = normalize(uSunDir);
    vec3 sunCol = uSunTrans * uSunIrr;
    // 天光（半球积分的近似）：阴影里的泡沫、浅水靠它照亮。
    vec3 skyLight = vec3(0.2518, 0.3237, 0.4436);

    // ---- 细浪法线（逐像素）：涌浪坡度 + 6 个倍频梯度 + 两层涟漪法线图 ----
    vec2 g = vSlope;
    float wn = valueNoise(p * 0.045 + vec2(time * 0.9, -time * 0.6));
    // 坡度幅度：细浪合计均方根约 0.17，加上涟漪图后 ~0.2 —— 接近这片海况的
    // 实测海面坡度统计（0.15~0.2）。坡度再大，倒影扰动和耀斑都会过猛。
    chop(p, vec2(0.604, 0.797), 42.0, 0.150, 1.0 - smoothstep(1300.0, 4200.0, dist),  wn * 2.2, g);
    chop(p, vec2(0.993, 0.120), 30.0, 0.135, 1.0 - smoothstep( 900.0, 3000.0, dist), -wn * 2.6, g);
    chop(p, vec2(0.193, 0.981), 22.0, 0.120, 1.0 - smoothstep( 660.0, 2200.0, dist),  wn * 3.0, g);
    chop(p, vec2(0.921, 0.388), 16.0, 0.105, 1.0 - smoothstep( 480.0, 1600.0, dist), -wn * 3.2, g);
    chop(p, vec2(0.905,-0.425), 11.5, 0.090, 1.0 - smoothstep( 340.0, 1150.0, dist),  wn * 3.5, g);
    chop(p, vec2(0.377, 0.926),  8.2, 0.075, 1.0 - smoothstep( 240.0,  820.0, dist), 0.0, g);

    // 涟漪图：两层不同尺度、不同流向（第二层横着风向漂），随风移动。
    // 贴图坐标与世界轴对齐，法线的 xy 直接就是世界坡度。
    // 坡度幅度与淡出距离要配合：朝向镜头的陡波面既反射头顶较暗的天空、
    // 反射率又最低，会在浪尖周围勾出一圈圈细暗线；涟漪坡度越大、在远处
    // 保留得越久，这种线越多。所以幅度取小，并在低于像素尺度前就淡出。
    vec2 uvA = (p + WIND * time * 1.6) * (1.0 / 23.0);
    vec2 uvB = (p + vec2(-WIND.y, WIND.x) * time * 1.3 + 7.0) * (1.0 / 7.5);
    float fadeA = 1.0 - smoothstep(60.0, 800.0, dist);
    float fadeB = 1.0 - smoothstep(20.0, 260.0, dist);
    vec3 nA = texture2D(uNormalA, uvA).xyz * 2.0 - 1.0;
    vec3 nB = texture2D(uNormalB, uvB).xyz * 2.0 - 1.0;
    // 浅水里涌浪被海底拖平，但风生的小涟漪还在：这里只衰减一部分
    float rippleShore = mix(0.6, 1.0, vShore);
    vec2 gLow = g;    // 大尺度波面（涌浪 + 风浪）的坡度
    g += nA.xy * (0.085 * fadeA * rippleShore);
    g += nB.xy * (0.065 * fadeB * rippleShore);

    // 坡度软限幅：各项叠加后偶尔超过 0.5（27°）的波面，反射的是头顶方向最暗
    // 的天空，同时反射率又最低 —— 在浪尖周围勾出一圈圈细暗线。把坡度限制在
    // 这个角度以内，明暗只随坡度单调变化，暗线就没了；细浪的质感还在。
    float slopeMag = length(g);
    g *= min(slopeMag, 0.5) / max(slopeMag, 1e-4);

    vec3 n = normalize(vec3(-g.x, 1.0, -g.y));
    // 反射率只跟大尺度波面走：细涟漪在屏幕上只有一两个像素宽，如果也让它
    // 左右反射率，"波面正对镜头"的等值线会成了一圈圈一像素宽的暗线。细涟漪
    // 只负责扰动反射方向（上面的 n）—— 这也是真实镜头在一个像素的受光面积
    // 上做的事。
    vec3 nLow = normalize(vec3(-gLow.x, 1.0, -gLow.y));

    // ---- 遮蔽：舰船阴影 + 云影 ----
    float shadow = 1.0;
    if (uHasShadow > 0.5) {
      vec3 sc = vShadowCoord.xyz / vShadowCoord.w;
      if (sc.x > 0.002 && sc.x < 0.998 && sc.y > 0.002 && sc.y < 0.998 && sc.z < 1.0) {
        vec2 tx = uShadowTexel * 0.5;
        shadow = (shadowTap(sc.xy + vec2(-tx.x, -tx.y), sc.z) + shadowTap(sc.xy + vec2( tx.x, -tx.y), sc.z)
                + shadowTap(sc.xy + vec2(-tx.x,  tx.y), sc.z) + shadowTap(sc.xy + vec2( tx.x,  tx.y), sc.z)) * 0.25;
      }
    }
    float sunVis = texture2D(tCloudShadow, (p - uCloudCenter) / uCloudSize + 0.5).r;
    float ndl = max(dot(n, sunDir), 0.0);

    // ---- 水体颜色：深水散射 + 波峰透光 ----
    // 深海离水辐射率只有天空辐照度的百分之几，蓝通道最高 —— 远离耀斑的
    // 海面在照片里是偏暗的蓝。波峰处水柱被阳光照亮，透出青绿。
    vec3 deep = vec3(0.0013, 0.0079, 0.0201);
    // 波峰处水柱被阳光照透，略亮、略偏青绿 —— 只是深水色的 1.6 倍左右，
    // 对比再大整片海面就会随波浪忽明忽暗。
    vec3 sub  = vec3(0.0022, 0.0125, 0.0259);
    vec3 light = sunCol * (0.5 + 0.5 * ndl) * sunVis * shadow + skyLight;
    vec3 water = mix(deep, sub, smoothstep(-0.8, 1.5, vHeight) * 0.75) * light;
    // 浅水：水柱变薄，水体偏青绿
    float depth = max(vHeight - vTerrainY, 0.0);
    float shallow = 1.0 - smoothstep(0.0, 5.0, depth);
    water = mix(water, vec3(0.0120, 0.0860, 0.0940) * light * 0.5, shallow * 0.8);

    // ---- Fresnel 反射 ----
    float ndv = max(dot(nLow, V), 1e-3);
    float F = 0.02 + 0.98 * pow(1.0 - ndv, 5.0);
    vec3 R = reflect(-V, n);
    // 晴空按真实的反射方向取解析天空。
    vec3 reflSky = sampleSky(R, sunDir);
    // 云的倒影：反射光线与云层平面的交点，查云影贴图（渲染管线把同一片云
    // 的分布俯视画成的小图）。按真实交点算，云影随波面坡度连贯地扭动；
    // 早先是从镜像画面里采云，波面一陡采样位置就乱跳，云被剪成碎片。
    float reflCloud = 0.0;
    if (uHasCloud > 0.5 && R.y > 0.0) {
      vec2 cp = cameraPosition.xz + R.xz / R.y * float(${CLOUD_HEIGHT}) - uCloudSunOffset;
      vec2 cuv = (cp - uCloudCenter) / uCloudSize + 0.5;
      float outside = max(abs(cuv.x - 0.5), abs(cuv.y - 0.5)) * 2.0;
      float vis = texture2D(tCloudShadow, clamp(cuv, 0.0, 1.0)).r;
      // 贴图里是"阳光可见度"（云下 0.22），还原成云量。贴图覆盖范围之外、
      // 以及贴着地平线的方向上，云倒影淡出（天空里的云在那里也融进雾色）。
      reflCloud = clamp((1.0 - vis) / 0.78, 0.0, 1.0)
                * (1.0 - smoothstep(0.80, 0.98, outside))
                * smoothstep(0.03, 0.14, R.y);
    }
    vec3 refl = mix(reflSky, uCloudRefl, reflCloud * 0.85);
    // 舰船、岛屿的倒影：渲染管线用镜像相机把水面以上的场景画进一张贴图
    // （天空部分的 alpha 为 0），这里按投影坐标采样，叠在解析的天空上。
    float reflCover = 0.0;
    vec3 reflTex = vec3(0.0);
    if (uHasReflection > 0.5) {
      // 把坡度换算到相机的"右 / 前"方向：波面朝某侧倾斜，反射光线就朝反侧
      // 偏转约 2 × 坡度角，对应画面上的偏移量。只用大尺度波面：细涟漪的
      // 偏移逐像素乱跳，会把倒影剪碎。
      vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
      vec3 camFwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
      vec2 rightXZ = normalize(camRight.xz + vec2(1e-5, 0.0));
      vec2 fwdXZ = normalize(camFwd.xz + vec2(1e-5, 0.0));
      vec2 distort = vec2(dot(gLow, rightXZ), -dot(gLow, fwdXZ)) * 2.0 * vProjScale;
      // 偏移限幅：一个像素里的波面朝向各不相同，大部分光线还是落在倒影的
      // 几何位置附近。不限幅的话，远处岛屿（贴图里一条细横条）会被坡度映射
      // 拉成满屏的细环；限幅后它是一条贴在岛下方的暗带，船的倒影也连着船。
      distort = clamp(distort, vec2(-0.18), vec2(0.18));
      vec2 proj = vReflCoord.xy / max(vReflCoord.w, 1e-4);
      // 贴图边缘不扰动，避免采到画面外
      vec2 edge = smoothstep(vec2(0.0), vec2(0.12), proj) * smoothstep(vec2(1.0), vec2(0.88), proj);
      proj = clamp(proj + distort * edge * vShore, 0.0, 1.0);
      // 波面每一点的坡度不同，反射的是张开的立体角而不是一根光线：坡度越陡、
      // 越近，倒影越散。
      vec2 rt = uReflTexel * (1.0 + slopeMag * 6.0) * (1.0 - smoothstep(300.0, 2500.0, dist) * 0.7);
      // alpha 是遮罩（1 = 物体）。先预乘再加权，遮罩的加权和决定这一处
      // 有多少取自贴图、多少取自解析的天空。
      vec4 s0 = texture2D(uReflTex, proj) * 0.4;
      vec4 s1 = texture2D(uReflTex, proj + vec2(rt.x, rt.y)) * 0.15;
      vec4 s2 = texture2D(uReflTex, proj + vec2(-rt.x, rt.y)) * 0.15;
      vec4 s3 = texture2D(uReflTex, proj + vec2(rt.x, -rt.y)) * 0.15;
      vec4 s4 = texture2D(uReflTex, proj + vec2(-rt.x, -rt.y)) * 0.15;
      float cover = s0.a + s1.a + s2.a + s3.a + s4.a;
      // 远处的物体（地平线上的岛）倒影本来只有几个像素高，被偏移与柔化摊开
      // 后成了几团暗斑；按距离淡出，只保留近处舰船的倒影。
      cover *= 1.0 - smoothstep(300.0, 900.0, dist);
      vec3 texSum = s0.rgb * s0.a + s1.rgb * s1.a + s2.rgb * s2.a + s3.rgb * s3.a + s4.rgb * s4.a;
      refl = refl * (1.0 - cover) + texSum;
      reflCover = cover;
      reflTex = s0.rgb;
    }
    vec3 color = water * (1.0 - F) + refl * F;

    // ---- 次表面散射：逆光时波背透出青绿 ----
    // 透出的光约占阳光辐照度的 1%（绿通道最高），只在逆光且波峰较高时出现。
    float back = pow(max(dot(V, -sunDir), 0.0), 4.0);
    float sss = back * smoothstep(0.2, 1.6, vHeight) * (0.3 + 0.7 * ndl);
    color += sunCol * vec3(0.0020, 0.0110, 0.0095) * sss * sunVis * shadow;

    // ---- 太阳耀斑：GGX 法线分布。近处细浪能解析时又细又亮，远处细浪低于
    // 像素尺度，粗糙度随距离升高，耀斑摊开成一条光路。
    vec3 H = normalize(V + sunDir);
    float ndh = max(dot(n, H), 0.0);
    float vdh = max(dot(V, H), 0.0);
    float rough = mix(0.045, 0.30, smoothstep(40.0, 3500.0, dist));
    float a2 = rough * rough;
    float denom = ndh * ndh * (a2 - 1.0) + 1.0;
    float D = a2 / (3.14159265 * denom * denom);
    float FH = 0.02 + 0.98 * pow(1.0 - vdh, 5.0);
    float specSharp = D * FH / max(4.0 * ndv, 1e-3);
    vec3 preSpec = color;
    vec3 specTerm = sunCol * specSharp * ndl * shadow * sunVis;
    color += specTerm;

    // ---- 白沫 ----
    // 泡沫纹理：沿风向拉丝、随波漂移
    float uAxis = dot(p, WIND);
    float vAxis = dot(p, vec2(-WIND.y, WIND.x));
    // 波峰折叠：vFold 在平坦处 ~1 附近，波峰处水平位移汇聚时明显变小
    // 这片海况下白沫只出现在少数陡峭的波尖上：阈值要明显高出涟漪图带来的
    // 坡度底噪（~0.2），否则整片海面都在翻白。
    float crestFold = smoothstep(0.46, 0.24, vFold);
    float crestFoam = crestFold * smoothstep(0.55, 1.5, vHeight);
    // 细浪过陡处翻白
    float chopBreak = smoothstep(0.52, 0.90, slopeMag) * (1.0 - smoothstep(250.0, 1200.0, dist));
    float crestFade = 1.0 - smoothstep(1400.0, 3000.0, dist);
    float foamAmt = 0.0;
    // 白沫是零星的：先算判定量，确实可能翻白的地方才去采样泡沫纹理
    //（那是 7 层噪声，逐像素全算的话是海面着色器里最贵的一项）。
    if ((crestFoam > 0.002 || chopBreak > 0.002) && crestFade > 0.002) {
      float foamTex = smoothstep(0.05, 0.55, fbm4(vec2(uAxis - time * 7.0, vAxis * 3.0) * 0.035));
      float trailTex = smoothstep(0.10, 0.60, fbm3(vec2(uAxis - time * 4.5 + 30.0, vAxis * 2.2) * 0.030));
      foamAmt = (crestFoam * (0.55 + 0.45 * foamTex)
               + crestFoam * trailTex * 0.5
               + chopBreak * 0.25 * trailTex) * crestFade;
    }
    // 拍岸浪：以水深为相位，一波波平行于岸线向岸推进的碎沫带（外缘散成
    // 碎沫、近岸处连成一片），再加紧贴水线的一道白边（浪花冲上沙滩的回卷）。
    // 只在水深 4m 以内计算。
    float surfFade = 1.0 - smoothstep(700.0, 2600.0, dist);
    if (depth < 4.0 && surfFade > 0.002) {
      float shorePhase = depth * 2.4 + time * 1.7 + fbm3(p * 0.02) * 3.0;
      float band = smoothstep(0.50, 0.95, sin(shorePhase) * 0.5 + 0.5);
      float surfZone = (1.0 - smoothstep(0.3, 3.8, depth)) * smoothstep(0.25, 0.7, depth + vHeight * 0.5);
      float surfNoise = smoothstep(0.10, 0.62, fbm3(p * 0.13 + vec2(time * 0.35, -time * 0.27)));
      float surf = (surfZone * band * (0.25 + 0.75 * surfNoise) + smoothstep(0.75, 0.05, depth) * 0.75) * surfFade;
      foamAmt = clamp(foamAmt + surf, 0.0, 0.94);
    }

    vec3 foamCol = vec3(0.88, 0.91, 0.93) * (sunCol * (0.35 + 0.65 * ndl) * shadow * sunVis + skyLight) * 0.3183099;
    color = mix(color, foamCol, foamAmt);

    // ---- 远景雾：与 scene.fog (FogExp2, 密度 0.0002) 对齐，颜色随方位 ----
    float fog = 1.0 - exp(-dist * dist * 0.00000004);
    // 海面网格到边缘（~5km）之外是天空：最后一段距离整体融进雾色，地平线不露缝
    fog = max(fog, smoothstep(3600.0, 5000.0, dist));
    vec3 fogColor = vFogColor;
    color = mix(color, fogColor, fog);

    // 浅水略微透明，透出海底的沙色（只在最浅的一两米里明显）；深水不透明
    float alpha = mix(0.80, 1.0, smoothstep(0.0, 3.0, depth));
    gl_FragColor = vec4(color, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    if (uDebug > 14.5) return;

    // 调试视图（预览页 debug=1..14）：把中间量直接画出来（不做色调映射，
    // 读数即原值），便于核对。
    if (uDebug > 0.5) {
      vec3 dbg = vec3(0.0);
      // 分段编码（不受色调映射影响）：黑 = 水深 >5m，红 = 0~5m，黄 = 0~1m，白 = 陆地
      if (uDebug < 1.5) dbg = vec3(step(-5.0, vTerrainY), step(-1.0, vTerrainY), step(0.0, vTerrainY));
      else if (uDebug < 2.5) dbg = vec3(sunVis, clamp(dist / 2000.0, 0.0, 1.0), vShore);
      else if (uDebug < 3.5) dbg = vec3(shadow, clamp(vFold * 0.5, 0.0, 1.0), clamp(vHeight * 0.5 + 0.5, 0.0, 1.0));
      else if (uDebug < 4.5) dbg = vec3(foamAmt, clamp(slopeMag, 0.0, 1.0), clamp(F, 0.0, 1.0));
      // 倒影诊断：5 = 贴图遮罩，6 = 贴图颜色，7 = 解析天空（伽马提亮）
      else if (uDebug < 5.5) dbg = vec3(reflCover);
      else if (uDebug < 6.5) dbg = reflTex * 0.25;
      else if (uDebug < 7.5) dbg = pow(clamp(reflSky, 0.0, 1.0), vec3(1.0 / 2.2));
      // 耀斑诊断：8 = 加耀斑之前的颜色，9 = 耀斑项（×0.02）
      else if (uDebug < 8.5) dbg = preSpec;
      else if (uDebug < 9.5) dbg = clamp(specTerm * 0.02, 0.0, 1.0);
      // 分项诊断（各自做伽马提亮，暗部才看得见）：10 = 倒影，11 = 水体色，
      // 12 = 反射率，13 = 加耀斑之前的颜色，14 = 云倒影的强度
      else if (uDebug < 10.5) dbg = pow(clamp(refl, 0.0, 1.0), vec3(1.0 / 2.2));
      else if (uDebug < 11.5) dbg = pow(clamp(water, 0.0, 1.0), vec3(1.0 / 2.2));
      else if (uDebug < 12.5) dbg = vec3(F);
      else if (uDebug < 13.5) dbg = pow(clamp(preSpec, 0.0, 1.0), vec3(1.0 / 2.2));
      else dbg = vec3(reflCloud);
      gl_FragColor = vec4(dbg, 1.0);
    }
  }
`;

export function createWater(scene, terrain = null) {
  const geometry = createGradedGridGeometry();
  const ripples = createRippleNormalMaps();
  // 与场景里的天空穹顶共用同一组大气 uniform（没有穹顶时自己建一份）。
  const skyUniforms = scene.userData.skyDome?.material.uniforms || createSkyUniforms();

  let heightMap = createDeepHeightTexture();
  const bounds = new THREE.Vector4(-5000, -5000, 10000, 10000);
  let hasTerrain = 0;
  if (terrain && typeof terrain.buildHeightTexture === 'function') {
    heightMap = terrain.buildHeightTexture();
    const size = terrain.mapSize || 10000;
    bounds.set(-size / 2, -size / 2, size, size);
    hasTerrain = 1;
  }

  const material = new THREE.ShaderMaterial({
    uniforms: {
      time: OCEAN_TIME,
      uSunDir: skyUniforms.uSunDir,
      uCameraPos: { value: new THREE.Vector3() },
      uSunTrans: skyUniforms.uSunTrans,
      uTauR: skyUniforms.uTauR,
      uTauM: skyUniforms.uTauM,
      uMieG: skyUniforms.uMieG,
      uSunIrr: skyUniforms.uSunIrr,
      uRayleighGain: skyUniforms.uRayleighGain,
      uHazeGain: skyUniforms.uHazeGain,
      uAirmassBlend: skyUniforms.uAirmassBlend,
      uReflTex: { value: null },
      uReflTexel: { value: new THREE.Vector2(1 / 960, 1 / 540) },
      uReflMatrix: { value: new THREE.Matrix4() },
      uHasReflection: { value: 0 },
      uNormalA: { value: ripples.a },
      uNormalB: { value: ripples.b },
      uShadowMap: { value: null },
      uShadowMatrix: { value: new THREE.Matrix4() },
      uShadowTexel: { value: new THREE.Vector2(1 / 2048, 1 / 2048) },
      uHasShadow: { value: 0 },
      tCloudShadow: CLOUD_SHADOW_UNIFORMS.tCloudShadow,
      uCloudCenter: CLOUD_SHADOW_UNIFORMS.uCloudCenter,
      uCloudSize: CLOUD_SHADOW_UNIFORMS.uCloudSize,
      uCloudSunOffset: CLOUD_SHADOW_UNIFORMS.uSunOffset,
      // 云在水里的倒影色：云底的灰白（云顶的受光面在水里看不到）
      uCloudRefl: { value: new THREE.Color(0.70, 0.71, 0.72) },
      uHasCloud: { value: 0 },
      uHeightMap: { value: heightMap },
      uHeightBounds: { value: bounds },
      uHasTerrain: { value: hasTerrain },
      uDebug: { value: 0 },
    },
    vertexShader,
    fragmentShader,
    side: THREE.FrontSide,
    // 浅水要透出海底：整体按透明处理，深度仍然写入（水下的东西照旧被挡住）。
    transparent: true,
    depthWrite: true,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.frustumCulled = false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  // 透明物体里第一个画：泡沫、水花等排在它之后才能叠在水面上。
  mesh.renderOrder = -10;
  // 网格跟随相机，位置对齐到最细一格（见 followCamera）。
  mesh.userData.fineSize = FINE_SIZE;
  // 太阳阴影在每次渲染前绑定：阴影贴图由渲染管线在本次 render 的阴影
  // pass 里刚更新过，这里取最新的贴图与矩阵。
  mesh.onBeforeRender = (_renderer, scn) => {
    const sun = scn.userData.sun;
    const u = material.uniforms;
    if (sun && sun.castShadow && sun.shadow.map) {
      u.uShadowMap.value = sun.shadow.map.texture;
      u.uShadowMatrix.value.copy(sun.shadow.matrix);
      u.uShadowTexel.value.set(1 / sun.shadow.mapSize.x, 1 / sun.shadow.mapSize.y);
      u.uHasShadow.value = 1;
    } else {
      u.uHasShadow.value = 0;
    }
    // 云影贴图由渲染管线在第一帧建好；没有它（或还没画）就不算云的倒影。
    u.uHasCloud.value = CLOUD_SHADOW_UNIFORMS.tCloudShadow.value ? 1 : 0;
  };
  mesh.position.y = 0;
  scene.add(mesh);
  scene.userData.water = mesh;
  return mesh;
}

// 海面网格跟随相机：位置对齐到最细一格（4m），近处的采样点才不会游动。
// 渲染管线每帧调用。
export function followCamera(water, camera) {
  if (!water) return;
  water.position.x = Math.round(camera.position.x / FINE_SIZE) * FINE_SIZE;
  water.position.z = Math.round(camera.position.z / FINE_SIZE) * FINE_SIZE;
}

// 供预览 / 调试读取的常量。
export const OCEAN_GRID = Object.freeze({ size: GRID_SIZE, segments: GRID_SEGMENTS, fineCells: FINE_CELLS, fineSize: FINE_SIZE });
