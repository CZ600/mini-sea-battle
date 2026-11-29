import * as THREE from 'three';
import {
  SUN_DIR, ATMOSPHERE, createSkyUniforms, createSkyDome, sunTransmittance, updateSceneFog,
} from './atmosphere.js';
import { RenderPipeline, CLOUD_SHADOW_UNIFORMS } from './render_pipeline.js';

// 场景的"舞台"：灯光、天空、雾，以及包着渲染管线的渲染器。
// 灯光与雾的颜色都来自 atmosphere.js 的同一个大气模型 —— 阳光 = 辐照度 ×
// 透过率，雾 = 地平线方向的天空色 —— 所以舰船、海面、天空在同一个光照下。

export { SUN_DIR };

// 指数平方雾（FogExp2）：海面着色器用同一个密度的平方值自己算雾。
export const FOG_DENSITY = 0.0002;
export const FOG_DENSITY_SQUARED = 0.00000004;

// 色调映射曝光。整个场景的光照尺度（ATMOSPHERE.sunIrr）是按"曝光 1.0"
// 标定的：向阳的白色面落在显示值 ~0.92，舰船的雾灰漆（反射率 0.32）落在
// ~0.77（用已知反射率的标定球实测），与晴天实拍照片一致；同时旧的不经
// 光照的特效材质保持原有亮度。
export const TONE_MAPPING_EXPOSURE = 1.0;

export function createScene() {
  const scene = new THREE.Scene();

  // 太阳：平行光。颜色是阳光穿过大气后的透过率（偏低时偏暖），强度是
  // 大气层顶的辐照度尺度。阴影由渲染管线打开并每帧跟随玩家舰船。
  const trans = sunTransmittance(ATMOSPHERE);
  const sun = new THREE.DirectionalLight(new THREE.Color(trans[0], trans[1], trans[2]), ATMOSPHERE.sunIrr);
  sun.position.copy(SUN_DIR).multiplyScalar(500);
  scene.add(sun);
  scene.add(sun.target);
  scene.userData.sun = sun;

  // 半球光：天光在上、海水的深色在下。主要照顾没有环境贴图的材质
  //（飞机、鱼雷等仍是 Phong 的物件），有环境贴图的材质靠它补一点方向感。
  const hemi = new THREE.HemisphereLight(0x9fb9d6, 0x24323f, 0.22);
  scene.add(hemi);

  // 天空穹顶（大气模型 + 云层）。引擎在水波时钟更新处同步云的漂移时间。
  const skyDome = createSkyDome(createSkyUniforms());
  scene.add(skyDome);
  scene.userData.skyDome = skyDome;

  // 远处薄雾。颜色每帧由渲染管线按相机朝向从天空模型取值（updateSceneFog）。
  scene.fog = new THREE.FogExp2(0xffffff, FOG_DENSITY);
  updateSceneFog(scene, null);
  return scene;
}

/**
 * 为 MeshPhongMaterial / MeshLambertMaterial 注入 Half Lambert 漫反射。
 * Half Lambert = dotNL * 0.5 + 0.5，比标准 Lambert 更柔和，暗部不会完全黑。
 */
export function applyHalfLambert(material) {
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      'float dotNL = saturate( dot( geometryNormal, directLight.direction ) );\n\tvec3 irradiance = dotNL * directLight.color;',
      'float dotNL = saturate( dot( geometryNormal, directLight.direction ) );\n\tdotNL = dotNL * 0.5 + 0.5;\n\tvec3 irradiance = dotNL * directLight.color;'
    );
  };
}

/**
 * 给受光材质（MeshStandardMaterial）接入环境里的云影：直射阳光按"头顶那
 * 片云"的遮蔽程度衰减。云影贴图由渲染管线每几帧更新一次，这里只是让
 * 材质按世界坐标去查它。所有材质共享同一组 uniform。
 */
export function applyEnvironmentShading(material) {
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, CLOUD_SHADOW_UNIFORMS);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vCloudXZ;')
      .replace('#include <worldpos_vertex>', /* glsl */`#include <worldpos_vertex>
        vec4 envWorld = vec4( transformed, 1.0 );
        #ifdef USE_INSTANCING
          envWorld = instanceMatrix * envWorld;
        #endif
        vCloudXZ = ( modelMatrix * envWorld ).xz;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', /* glsl */`#include <common>
        uniform sampler2D tCloudShadow;
        uniform vec2 uCloudCenter;
        uniform float uCloudSize;
        varying vec2 vCloudXZ;`)
      // 平行光（太阳）在照亮这个像素之前，先乘上云的遮蔽。
      .replace('getDirectionalLightInfo( directionalLight, directLight );', /* glsl */`getDirectionalLightInfo( directionalLight, directLight );
        directLight.color *= texture2D( tCloudShadow, ( vCloudXZ - uCloudCenter ) / uCloudSize + 0.5 ).r;`);
  };
  return material;
}

export function createRenderer(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  // 3D 画面的像素比上限 1.5：HUD 是 DOM 层不受影响，而高 DPI 屏幕上把
  // 像素比拉满对核显是很重的负担（自动降档仍会在此基础上继续调）。
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMappingExposure = TONE_MAPPING_EXPOSURE;

  // 引擎拿到的是渲染管线：接口与 WebGLRenderer 一致（render / dispose），
  // 内部完成 HDR、阴影、倒影、辉光与画质分级。
  const pipeline = new RenderPipeline(renderer);

  const onResize = () => {
    renderer.setSize(window.innerWidth, window.innerHeight);
  };
  window.addEventListener('resize', onResize);

  return { renderer: pipeline, cleanup: () => window.removeEventListener('resize', onResize) };
}

export function createCamera() {
  const camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.5, 15000);
  camera.position.set(0, 15, -25);
  camera.lookAt(0, 0, 0);

  const onResize = () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
  };
  window.addEventListener('resize', onResize);

  return { camera, cleanup: () => window.removeEventListener('resize', onResize) };
}
