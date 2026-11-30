import * as THREE from 'three';
import { createSkyUniforms } from './atmosphere.js';
import { CLOUD_SHADOW_UNIFORMS } from './render_pipeline.js';

// 贴水面特效（航行水花、艉流带）与炮口烟雾共用的一点基础设施：
//   - 天空 / 太阳的 uniform（与天空穹顶共享同一组对象，改一处全部生效）；
//   - 泡沫的着色公式 —— 和 water.js 里的白沫是同一条，泡沫才会像是海面
//     的一部分，而不是贴在水面上的白色贴图；
//   - 太阳阴影贴图的绑定（舰船的影子会落在自己的尾迹上）。

// ── 实例化广告牌的公共小件（炮口效应与 fx_pools.js 的各个特效池共用）────

// 64×64 的随机数，四个通道各自独立；双线性采样 + 平铺就是一层平滑的值噪声，
// 比在片元着色器里逐像素算哈希便宜得多（核显上烟的过绘很多）。
let _noiseTex = null;
export function noiseTexture() {
  if (_noiseTex) return _noiseTex;
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  let s = 0x9e3779b9;
  for (let i = 0; i < data.length; i++) {
    s = (s * 1664525 + 1013904223) >>> 0;
    data[i] = s >>> 24;
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  _noiseTex = tex;
  return tex;
}

// 单位四边形（两个三角形），范围 −0.5 … 0.5：所有广告牌网格的基础几何。
export const BILLBOARD_QUAD = new Float32Array([
  -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0,
  -0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0,
]);

// 一组定长的实例属性。
export function instanceAttributes(geo, n, layout) {
  const out = {};
  for (const [name, k] of Object.entries(layout)) {
    const a = new THREE.InstancedBufferAttribute(new Float32Array(n * k), k);
    a.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute(name, a);
    out[name] = a;
  }
  return out;
}

// 把前 count 个实例的属性整段标记为待上传。
export function flushAttrs(attrs, count) {
  for (const a of Object.values(attrs)) {
    a.clearUpdateRanges();
    a.addUpdateRange(0, count * a.itemSize);
    a.needsUpdate = true;
  }
}

// 场景里天空穹顶的那组大气 uniform；没有穹顶时（单元测试、独立预览）自己建一份。
export function skyUniformsOf(scene) {
  const u = scene && scene.userData && scene.userData.skyDome && scene.userData.skyDome.material.uniforms;
  const sky = u || createSkyUniforms();
  return {
    uSunDir: sky.uSunDir,
    uSunTrans: sky.uSunTrans,
    uTauR: sky.uTauR,
    uTauM: sky.uTauM,
    uMieG: sky.uMieG,
    uSunIrr: sky.uSunIrr,
    uRayleighGain: sky.uRayleighGain,
    uHazeGain: sky.uHazeGain,
    uAirmassBlend: sky.uAirmassBlend,
  };
}

// 海面的远景雾（指数平方，密度与 scene.fog 一致）。调用方自行混色。
export function seaFogFactor(dist) {
  return 1 - Math.exp(-dist * dist * 0.00000004);
}

// 用在片元着色器里：接在 SKY_MODEL_GLSL 与 #include <packing> 之后（这里要
// 用 packing 里的 unpackRGBAToDepth 读太阳阴影贴图）。
export const SEA_SHADING_GLSL = /* glsl */`
uniform sampler2D tCloudShadow;
uniform vec2 uCloudCenter;
uniform float uCloudSize;
uniform float uHasCloud;
uniform sampler2D uShadowMap;
uniform mat4 uShadowMatrix;
uniform vec2 uShadowTexel;
uniform float uHasShadow;

float shadowTap(vec2 uv, float z) {
  float d = unpackRGBAToDepth(texture2D(uShadowMap, uv));
  return step(z - 0.0012, d);
}

// 太阳阴影贴图里的四次比较（与海面着色器同样的滤波）。
float sunShadowAt(vec4 coord) {
  if (uHasShadow < 0.5) return 1.0;
  vec3 sc = coord.xyz / coord.w;
  if (sc.x <= 0.002 || sc.x >= 0.998 || sc.y <= 0.002 || sc.y >= 0.998 || sc.z >= 1.0) return 1.0;
  vec2 tx = uShadowTexel * 0.5;
  return (shadowTap(sc.xy + vec2(-tx.x, -tx.y), sc.z) + shadowTap(sc.xy + vec2( tx.x, -tx.y), sc.z)
        + shadowTap(sc.xy + vec2(-tx.x,  tx.y), sc.z) + shadowTap(sc.xy + vec2( tx.x,  tx.y), sc.z)) * 0.25;
}

// 阳光被头顶的云遮掉多少。
float sunVisAt(vec2 xz) {
  float vis = texture2D(tCloudShadow, (xz - uCloudCenter) / uCloudSize + 0.5).r;
  return mix(1.0, vis, uHasCloud);
}

// 泡沫的辐射亮度：漫反射面，直射阳光按半兰伯特包裹（泡沫是多层散射，
// 背光面不会全黑），再加天光。公式与常数和 water.js 的白沫完全相同。
vec3 foamRadiance(vec3 worldPos, vec3 n, float sunShadow) {
  vec3 sunDir = normalize(uSunDir);
  vec3 sunCol = uSunTrans * uSunIrr;
  vec3 skyLight = vec3(0.2518, 0.3237, 0.4436);
  float ndl = max(dot(n, sunDir), 0.0);
  return vec3(0.88, 0.91, 0.93)
       * (sunCol * (0.35 + 0.65 * ndl) * sunShadow * sunVisAt(worldPos.xz) + skyLight) * 0.3183099;
}

// 远景雾色：取"相机 → 本点"水平方向上的天空色（与海面着色器同样的取法），
// 泡沫在远处和它所在的那片海融进同一个颜色。
vec3 seaFogColor(vec3 worldPos) {
  vec2 toV = worldPos.xz - cameraPosition.xz;
  float tl = max(length(toV), 1.0);
  return sampleSky(normalize(vec3(toV.x / tl, 0.015, toV.y / tl)), normalize(uSunDir));
}
`;

// 一组完整的海面着色 uniform（天空 + 云影 + 太阳阴影）。各材质各建一组，
// 其中天空与云影的 uniform 对象是共享的。
export function createSeaUniforms(scene) {
  return {
    ...skyUniformsOf(scene),
    tCloudShadow: CLOUD_SHADOW_UNIFORMS.tCloudShadow,
    uCloudCenter: CLOUD_SHADOW_UNIFORMS.uCloudCenter,
    uCloudSize: CLOUD_SHADOW_UNIFORMS.uCloudSize,
    uHasCloud: { value: 0 },
    uShadowMap: { value: null },
    uShadowMatrix: { value: new THREE.Matrix4() },
    uShadowTexel: { value: new THREE.Vector2(1 / 2048, 1 / 2048) },
    uHasShadow: { value: 0 },
  };
}

// 太阳阴影在每次渲染前绑定：阴影贴图由渲染管线在本次 render 的阴影 pass
// 里刚更新过，这里取最新的贴图与矩阵。作为 mesh.onBeforeRender 使用：
//   mesh.onBeforeRender = (_r, scn) => bindSunShadow(uniforms, scn);
export function bindSunShadow(uniforms, scene) {
  const sun = scene && scene.userData.sun;
  if (sun && sun.castShadow && sun.shadow.map) {
    uniforms.uShadowMap.value = sun.shadow.map.texture;
    uniforms.uShadowMatrix.value.copy(sun.shadow.matrix);
    uniforms.uShadowTexel.value.set(1 / sun.shadow.mapSize.x, 1 / sun.shadow.mapSize.y);
    uniforms.uHasShadow.value = 1;
  } else {
    uniforms.uHasShadow.value = 0;
  }
  uniforms.uHasCloud.value = CLOUD_SHADOW_UNIFORMS.tCloudShadow.value ? 1 : 0;
}
