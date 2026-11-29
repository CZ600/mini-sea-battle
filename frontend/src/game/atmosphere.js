import * as THREE from 'three';

// 大气与天空。
//
// 天空颜色由一个单次散射模型给出：瑞利散射（空气分子，按波长）+ 米氏散射
// （气溶胶，前向偏心）。视线穿过的大气质量越大（越贴近地平线）散射越饱和，
// 地平线自然比天顶亮；阳光在到达散射点前先被大气衰减，太阳越低，直射光
// 和天光越偏暖。同一套参数同时决定：
//   - 天空穹顶的着色（SKY_MODEL_GLSL）
//   - 平行光（太阳）的颜色与强度 —— 直射 = 阳光辐照度 × 大气透过率
//   - 场景雾的颜色 —— JS 版 skyRadiance() 在地平线方向上的取值
// 所以雾、海面、天空在远处能接上同一个颜色，而不是各调各的。

// 太阳方向（单位向量）：仰角 35°，方位 120°（方位角从 +z 轴往 +x 方向量）。
// 舰船的默认航向是 +z、相机在船尾后方往 +z 看：太阳在玩家的左后方，与视线
// 约成 60°。这样镜头能看到的面——自己舰船的船尾与左舷、迎面而来的敌舰的
// 舰艏与右舷——都在受光面，侧面与正面又有足够的明暗差，船体有体积感；
// 阳光不直射镜头，海面保持深邃的蓝色。玩家把镜头转向太阳时，能看到耀斑。
export const SUN_DIR = new THREE.Vector3(0.7094, 0.5736, -0.4096).normalize();

export const ATMOSPHERE = {
  // 阳光辐照度尺度（大气层顶、垂直入射）。整个场景的光照都以它为单位，
  // 曝光（scene.js 的 TONE_MAPPING_EXPOSURE）为 1.0：这样旧的不经光照的特效
  // 材质（曳光、水柱、火球、瞄准线，颜色直接输出、数值在 0~1）保持原有亮度。
  sunIrr: 4.8,
  // 瑞利散射的天顶光学厚度（红 / 绿 / 蓝）。蓝通道最大，所以天顶偏蓝、
  // 低太阳时直射光偏暖。
  tauR: [0.046, 0.108, 0.265],
  // 气溶胶（米氏）天顶光学厚度：越大天越灰白、地平线越亮。0.06 ≈ 晴天略带霾。
  tauM: 0.06,
  // 气溶胶散射的前向偏心度（0~1）：越接近 1，太阳周围的光晕越集中。
  mieG: 0.84,
  // 单次散射模型比真实天空暗（漏掉了多次散射），按实测的"天光 / 阳光"比
  // 标定：晴天太阳 17° 高时，天顶天光约为向阳白色面亮度的 20%。
  rayleighGain: 8.5,
  // 气溶胶霾（太阳周围的光晕、地平线的灰白）的增益。两项合起来让天空的
  // 半球辐照度约为阳光（法向）的三成：再高，舰船的阴面会被填得太亮。
  hazeGain: 2.6,
  // 大气质量混合系数。单次散射里，视线越贴地平线穿过的空气越多，亮度
  // 应随之涨 3 倍以上；但真实天空以多次散射为主，那部分不随视线方向
  // 变化，实测地平线只比天顶亮 2~3 倍（单次散射模型里是 6 倍以上）。这里把
  // 大气质量向 1（天顶）收拢。
  airmassBlend: 0.1,
};

// 云层（积云）高度（米）：云在天空中的视运动、云影在海面上的偏移都由它决定。
export const CLOUD_HEIGHT = 1500;
// 主风向（与 ocean_waves.js 一致）。
export const WIND = Object.freeze([0.8206, 0.5715]);

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// 阳光穿过大气到达海面的透过率（按波长）—— 也就是直射阳光的颜色。
export function sunTransmittance(params = ATMOSPHERE, sunDir = SUN_DIR) {
  const mSun = 1 / (Math.max(sunDir.y, 0.02) + 0.045);
  return params.tauR.map((t) => Math.exp(-(t + params.tauM) * mSun));
}

// skyRadiance() 的 JS 版：给定视线方向（单位向量，y 分量为仰角正弦），
// 返回晴空（不含云、不含日面）的线性辐射亮度 [r, g, b]。
export function skyRadiance(dir, params = ATMOSPHERE, sunDir = SUN_DIR) {
  const h = Math.max(dir.y, 0);
  const len = Math.hypot(dir.x, dir.y, dir.z) || 1;
  const mu = clamp((dir.x * sunDir.x + dir.y * sunDir.y + dir.z * sunDir.z) / len, -1, 1);
  const m = 1 + (Math.min(1 / (h + 0.045), 24) - 1) * params.airmassBlend;
  const trans = sunTransmittance(params, sunDir);
  const g = params.mieG;
  const g2 = g * g;
  const phase = (1 - g2) / (12.566371 * Math.pow(1 + g2 - 2 * g * mu, 1.5));
  const haze = 0.9 * params.hazeGain * phase * (1 - Math.exp(-params.tauM * m * 1.6));
  const rayleigh = 0.0596831 * params.rayleighGain * (1 + mu * mu);
  return params.tauR.map((tauR, i) => {
    const tau = tauR + params.tauM;
    const scatter = rayleigh * (tauR / tau) * (1 - Math.exp(-tau * m));
    return params.sunIrr * trans[i] * (scatter + haze);
  });
}

const _fogDir = new THREE.Vector3();
const _fwd = new THREE.Vector3();

// 场景雾的颜色：取相机朝向上、略高于地平线的天空色。朝着太阳时雾偏暖
// 偏亮，背着太阳时偏冷。海面着色器对每个顶点做同样的事（sampleSky），
// 所以雾里的舰船、海面、天空在远处接到同一个颜色上。
// camera 为 null 时用背光方向（开场还没相机）。
export function updateSceneFog(scene, camera) {
  if (!scene.fog) return;
  if (camera) {
    camera.getWorldDirection(_fwd);
    _fogDir.set(_fwd.x, 0.015, _fwd.z).normalize();
  } else {
    _fogDir.set(-SUN_DIR.x, 0.015, -SUN_DIR.z).normalize();
  }
  const [r, g, b] = skyRadiance(_fogDir);
  scene.fog.color.setRGB(r, g, b);
}

// ── GLSL ──────────────────────────────────────────────────────────────────

// 晴空模型（无云、无日面）。各着色器通过 createSkyUniforms() 共享同一组
// uniform 对象，改一处全部生效。dir 为单位视线向量。
export const SKY_MODEL_GLSL = /* glsl */`
uniform vec3 uSunDir;
uniform vec3 uSunTrans;
uniform vec3 uTauR;
uniform float uTauM;
uniform float uMieG;
uniform float uSunIrr;
uniform float uRayleighGain;
uniform float uHazeGain;
uniform float uAirmassBlend;

vec3 sampleSky(vec3 dir, vec3 sunDir) {
  float h = max(dir.y, 0.0);
  float mu = clamp(dot(dir, sunDir), -1.0, 1.0);
  // 视线穿过的大气质量：天顶 ≈ 1，贴着地平线迅速增大（经验公式）。多次
  // 散射不随视线方向变化，所以把大气质量向天顶收拢。
  float m = 1.0 + (min(1.0 / (h + 0.045), 24.0) - 1.0) * uAirmassBlend;
  vec3 tau = uTauR + vec3(uTauM);
  // 瑞利散射：(1 + mu²) 相函数，按波长分配，路径越长越饱和。
  vec3 scatter = uSunIrr * uSunTrans * (0.0596831 * uRayleighGain * (1.0 + mu * mu))
               * (uTauR / tau) * (vec3(1.0) - exp(-tau * m));
  // 米氏散射（气溶胶霾）：HG 相函数，强烈前向 —— 太阳周围一圈亮晕。
  float g2 = uMieG * uMieG;
  float phase = (1.0 - g2) / (12.566371 * pow(1.0 + g2 - 2.0 * uMieG * mu, 1.5));
  float haze = (0.9 * uHazeGain * phase) * (1.0 - exp(-uTauM * m * 1.6));
  return scatter + uSunIrr * uSunTrans * haze;
}
`;

// 云层的基础噪声：积云在"云层平面"（世界坐标，高度 CLOUD_HEIGHT）上的
// 原始密度 m ∈ [0, 1]，阈值化之前的那一层。天空穹顶和云影贴图共用它，
// 云的形状、漂移速度才对得上。调用方自带 time uniform。
export const CLOUD_BASE_GLSL = /* glsl */`
const vec2 WIND = vec2(${WIND[0]}, ${WIND[1]});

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
float fbm5(vec2 p) {
  float s = 0.0, a = 0.5;
  for (int i = 0; i < 5; i++) { s += valueNoise(p) * a; p = p * 2.11 + 3.9; a *= 0.5; }
  return s;
}

// 平面坐标 planePos（米，世界 xz）处的积云原始密度。特征尺度 ~1.6km，
// 沿风向漂移 ~8m/s。域扭曲让云团有内部结构而不是一团噪声。
float cloudBase(vec2 planePos, float time) {
  vec2 q = planePos * (1.0 / 1600.0) + WIND * time * 0.005;
  vec2 w = vec2(fbm3(q * 0.9), fbm3(q * 0.9 + 17.3));
  float d = fbm5(q + w * 0.55);
  return d * 0.5 + 0.5;
}
`;

// 建一组天空 uniform（对象可被多个材质共享）。
export function createSkyUniforms(params = ATMOSPHERE) {
  const trans = sunTransmittance(params);
  return {
    time: { value: 0 },
    uSunDir: { value: SUN_DIR.clone() },
    uSunTrans: { value: new THREE.Color(trans[0], trans[1], trans[2]) },
    uTauR: { value: new THREE.Vector3(params.tauR[0], params.tauR[1], params.tauR[2]) },
    uTauM: { value: params.tauM },
    uMieG: { value: params.mieG },
    uSunIrr: { value: params.sunIrr },
    uRayleighGain: { value: params.rayleighGain },
    uHazeGain: { value: params.hazeGain },
    uAirmassBlend: { value: params.airmassBlend },
    // 云的受光面 / 背光面颜色（线性、与天空同一亮度单位）与覆盖率偏移。
    uCloudLit: { value: new THREE.Color(0.95, 0.90, 0.80) },
    uCloudShade: { value: new THREE.Color(0.42, 0.46, 0.54) },
    uCirrusTint: { value: new THREE.Color(0.48, 0.48, 0.50) },
    uCloudCover: { value: 0.0 },
    // 日面开关：环境光照贴图与海面倒影 pass 不画日面（避免过曝的光斑）。
    uSunDisk: { value: 1 },
    // 倒影 pass 标记：为 1 时穹顶把 alpha 写 0（海面着色器据此跳过贴图里的
    // 天空，只用其中的物体；见 water.js）。
    uReflPass: { value: 0 },
  };
}

// 天空穹顶。方向取"相机 → 顶点"的世界向量，所以无论相机在地图上移到哪里，
// 太阳方位与地平线都不变；地平线以下沿用水平方向的雾色，与远处海面衔接。
export function createSkyDome(uniforms) {
  const geo = new THREE.SphereGeometry(9000, 48, 24);
  const mat = new THREE.ShaderMaterial({
    uniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: /* glsl */`
      varying vec3 vWorldDir;
      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldDir = worldPos.xyz - cameraPosition;
        vec4 clip = projectionMatrix * viewMatrix * worldPos;
        // 推到远平面：穹顶永远排在所有物体之后，不需要随相机移动。
        clip.z = clip.w * 0.99999;
        gl_Position = clip;
      }
    `,
    fragmentShader: /* glsl */`
      uniform float time;
      uniform vec3 uCloudLit;
      uniform vec3 uCloudShade;
      uniform vec3 uCirrusTint;
      uniform float uCloudCover;
      uniform float uSunDisk;
      uniform float uReflPass;
      varying vec3 vWorldDir;

      ${SKY_MODEL_GLSL}
      ${CLOUD_BASE_GLSL}

      void main() {
        vec3 dir = normalize(vWorldDir);
        vec3 sunDir = normalize(uSunDir);
        float h = dir.y;

        // ---- 晴空 ----
        vec3 horizonDir = normalize(vec3(dir.x, 0.0, dir.z));
        vec3 color = sampleSky(h > 0.0 ? dir : horizonDir, sunDir);
        // 地平线以下是海。环境光照贴图是从这面穹顶生成的：舰船的下半球面对的
        // 必须是暗色的海面，而不是明亮的天空，否则船会被"从下面"照亮，发白
        // 而没有体积感。紧贴地平线保留一条窄的亮雾带：海面网格的远缘在这里
        // 融进雾色，地平线不露缝。
        float seaMix = smoothstep(-0.035, -0.003, h);
        color = mix(vec3(0.0108, 0.0252, 0.0408), color, seaMix);

        // 水平方向上朝向太阳的程度：给云和暮色染色用。
        vec2 flatDir = dir.xz;
        float flatLen = length(flatDir);
        float sunAz = flatLen > 1e-4
          ? max(dot(flatDir / flatLen, normalize(sunDir.xz)), 0.0) : 0.0;

        if (h > 0.0) {
          // ---- 高空卷云：投影到 6km 高的平面，沿风向拉丝的半透明薄云 ----
          if (h > 0.05) {
            vec2 hp = cameraPosition.xz + dir.xz / max(h, 0.08) * 6000.0;
            vec2 hu = vec2(dot(hp, vec2(0.94, 0.34)), dot(hp, vec2(-0.34, 0.94)));
            hu = hu * vec2(1.0 / 9000.0, 1.0 / 2200.0) + WIND * time * 0.0035;
            float hn = fbm4(hu) * 0.5 + 0.5;
            float cirr = smoothstep(0.60, 0.92, hn) * 0.40 * smoothstep(0.06, 0.25, h);
            vec3 cirrCol = uCirrusTint * mix(vec3(1.0), uSunTrans / max(uSunTrans.g, 1e-3), 0.22 + 0.30 * pow(sunAz, 3.0));
            color = mix(color, cirrCol, cirr);
          }

          // ---- 积云：视线与云层平面求交（世界坐标，随相机视差移动）----
          if (h > 0.045) {
            vec2 planePos = cameraPosition.xz + dir.xz / max(h, 0.05) * float(${CLOUD_HEIGHT});
            vec2 q = planePos * (1.0 / 1600.0) + WIND * time * 0.005;
            vec2 w = vec2(fbm3(q * 0.9), fbm3(q * 0.9 + 17.3));
            float m = cloudBase(planePos, time);
            float d = m * 2.0 - 1.0;   // 阈值化之前的原始 fbm 值

            // 仰角越低投影距离越远：阈值带展宽让云变软，融进地平线的大气里。
            float width = mix(0.46, 0.24, smoothstep(0.05, 0.35, h));
            float base = 0.56 - width * 0.15 - uCloudCover;
            float dens = smoothstep(base, base + width, m);
            // 边缘被高频噪声蚕食：云不再是硬边的白色剪影（它们的倒影会把
            // 海面割成碎块），而是向外散成细碎的絮。
            float erode = fbm4(q * 5.3 + w * 0.3) * 0.5 + 0.5;
            dens *= smoothstep(0.18, 0.62, erode + dens * 0.55);
            dens *= 0.82 + 0.18 * (fbm3(q * 14.0 + w) * 0.5 + 0.5);

            if (dens > 0.003) {
              // 低角度阳光水平穿云：向阳侧偏移采样，密度差给出受光面与银边。
              vec2 sunOff = normalize(sunDir.xz) * 0.10;
              float dSun = fbm4(q + w * 0.55 + sunOff);
              float lit = clamp(0.5 + (d - dSun) * 2.2, 0.0, 1.0);
              // 厚处（云核）底部偏灰，薄处（边缘）透亮 —— 积云的经典层次。
              float core = smoothstep(base + width * 0.2, base + width * 1.7, m);
              vec3 cloudCol = mix(uCloudLit, uCloudShade, core * 0.7);
              cloudCol *= mix(0.84, 1.1, lit);
              cloudCol += uSunTrans * uSunIrr * pow(lit, 6.0) * (1.0 - core) * 0.02;   // 迎光银边
              cloudCol *= 0.85 + 0.15 * smoothstep(0.0, 0.5, h);         // 地平线处沉入雾色

              // 投影距离过远（仰角 < 0.2）后淡出，避免欠采样竖纹。
              float alpha = dens * 0.95 * smoothstep(0.055, 0.20, h);
              color = mix(color, cloudCol, alpha);
            }
          }
        }

        // ---- 日面与边缘光晕（uSunDisk = 0 时不画）----
        float mu = dot(dir, sunDir);
        vec3 diskCol = uSunTrans / max(uSunTrans.g, 1e-3) * uSunIrr;
        color += diskCol * (pow(max(mu, 0.0), 1200.0) * 0.45
                          + smoothstep(0.999975, 0.99999, mu) * 2.5) * uSunDisk;

        // 倒影 pass 里穹顶的 alpha 写 0：海面着色器只取贴图里的舰船、岛屿等
        // 物体（alpha = 1），晴空与云由它自己按反射方向解析计算。
        gl_FragColor = vec4(color, uReflPass > 0.5 ? 0.0 : 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });

  const sky = new THREE.Mesh(geo, mat);
  sky.frustumCulled = false;
  sky.renderOrder = -1000;
  return sky;
}
