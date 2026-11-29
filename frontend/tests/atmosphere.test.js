import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  SUN_DIR, ATMOSPHERE, CLOUD_HEIGHT, SKY_MODEL_GLSL, CLOUD_BASE_GLSL,
  sunTransmittance, skyRadiance, updateSceneFog, createSkyUniforms,
} from '../src/game/atmosphere.js';

const dirAt = (elevDeg, azDeg) => {
  const e = (elevDeg * Math.PI) / 180;
  const a = (azDeg * Math.PI) / 180;
  return new THREE.Vector3(Math.cos(e) * Math.sin(a), Math.sin(e), Math.cos(e) * Math.cos(a));
};
const azOf = (v) => (Math.atan2(v.x, v.z) * 180) / Math.PI;

describe('sun direction (default lighting of the match)', () => {
  it('is a unit vector well above the horizon', () => {
    expect(SUN_DIR.length()).toBeCloseTo(1, 6);
    expect(SUN_DIR.y).toBeGreaterThan(0.4);
    expect(SUN_DIR.y).toBeLessThan(0.9);
  });

  it('sits behind-left of the default view so camera-facing surfaces are lit', () => {
    // 默认航向 +z、相机在船尾后方：太阳在 -z 一侧（背后），且侧向分量大于
    // 前后分量 —— 以侧光为主，船体才有明暗面。
    expect(SUN_DIR.z).toBeLessThan(0);
    expect(Math.abs(SUN_DIR.x)).toBeGreaterThan(Math.abs(SUN_DIR.z));
  });
});

describe('sunTransmittance', () => {
  it('gives the colour of direct sunlight: every channel in (0, 1], blue lowest', () => {
    const t = sunTransmittance();
    expect(t).toHaveLength(3);
    for (const v of t) {
      expect(v).toBeGreaterThan(0);
      expect(v).toBeLessThanOrEqual(1);
    }
    expect(t[0]).toBeGreaterThanOrEqual(t[1]);
    expect(t[1]).toBeGreaterThanOrEqual(t[2]);
  });

  it('gets dimmer and warmer as the sun lowers', () => {
    const high = sunTransmittance(ATMOSPHERE, dirAt(60, 0));
    const low = sunTransmittance(ATMOSPHERE, dirAt(10, 0));
    for (let i = 0; i < 3; i++) expect(low[i]).toBeLessThan(high[i]);
    // 蓝通道被大气吸收得最多：低太阳时蓝 / 红的比值更小
    expect(low[2] / low[0]).toBeLessThan(high[2] / high[0]);
  });
});

describe('skyRadiance (JS twin of the sky shader)', () => {
  it('is finite and non-negative everywhere on the hemisphere', () => {
    for (let el = 0; el <= 90; el += 15) {
      for (let az = 0; az < 360; az += 30) {
        for (const v of skyRadiance(dirAt(el, az))) {
          expect(Number.isFinite(v)).toBe(true);
          expect(v).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it('is brighter at the horizon than at the zenith', () => {
    const horizon = skyRadiance(dirAt(2, 200));
    const zenith = skyRadiance(dirAt(89, 200));
    for (let i = 0; i < 3; i++) expect(horizon[i]).toBeGreaterThan(zenith[i]);
  });

  it('is brighter toward the sun than away from it, at the same elevation', () => {
    const sunAz = azOf(SUN_DIR);
    const toward = skyRadiance(dirAt(20, sunAz));
    const away = skyRadiance(dirAt(20, sunAz + 180));
    expect(toward[0] + toward[1] + toward[2]).toBeGreaterThan(away[0] + away[1] + away[2]);
  });

  it('has a blue zenith: the sky light alone cannot wash the ships out', () => {
    // 天顶天光 / 阳光（法向）的比值：阴面不会被填得太亮，也不会黑成一团。
    const zenith = skyRadiance(dirAt(89, 0));
    const sun = sunTransmittance().map((t) => t * ATMOSPHERE.sunIrr);
    const ratio = (zenith[1] / sun[1]);
    expect(ratio).toBeGreaterThan(0.03);
    expect(ratio).toBeLessThan(0.25);
  });
});

describe('sky uniforms', () => {
  it('provide every uniform the GLSL sky model declares', () => {
    // 着色器里声明了、JS 里没给的 uniform 在上传时会抛异常 —— 这里守住这份清单。
    const declared = [...SKY_MODEL_GLSL.matchAll(/uniform\s+\w+\s+(\w+)\s*;/g)].map((m) => m[1]);
    expect(declared.length).toBeGreaterThanOrEqual(8);
    const uniforms = createSkyUniforms();
    for (const name of declared) expect(uniforms[name], name).toBeDefined();
  });

  it('share the atmosphere parameters and the sun direction', () => {
    const u = createSkyUniforms();
    expect(u.uSunDir.value.equals(SUN_DIR)).toBe(true);
    expect(u.uSunIrr.value).toBe(ATMOSPHERE.sunIrr);
    expect(u.uTauM.value).toBe(ATMOSPHERE.tauM);
    expect(u.uMieG.value).toBe(ATMOSPHERE.mieG);
    const t = sunTransmittance();
    expect(u.uSunTrans.value.r).toBeCloseTo(t[0], 6);
    expect(u.uSunTrans.value.b).toBeCloseTo(t[2], 6);
    // 倒影 pass 的标记默认关闭
    expect(u.uReflPass.value).toBe(0);
  });

  it('declare the clouds on a world-space plane at CLOUD_HEIGHT', () => {
    expect(CLOUD_BASE_GLSL).toMatch(/cloudBase\s*\(/);
    expect(CLOUD_HEIGHT).toBeGreaterThan(300);
  });
});

describe('updateSceneFog', () => {
  it('is a no-op on a scene without fog', () => {
    expect(() => updateSceneFog(new THREE.Scene(), null)).not.toThrow();
  });

  it('takes the fog colour from the sky in the direction the camera looks', () => {
    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x000000, 0.0002);
    const camera = new THREE.PerspectiveCamera();
    // 默认朝 -z
    camera.updateMatrixWorld();
    updateSceneFog(scene, camera);
    const expected = skyRadiance(new THREE.Vector3(0, 0.015, -1).normalize());
    expect(scene.fog.color.r).toBeCloseTo(expected[0], 6);
    expect(scene.fog.color.g).toBeCloseTo(expected[1], 6);
    expect(scene.fog.color.b).toBeCloseTo(expected[2], 6);

    // 转向太阳一侧：雾色随之变化（朝太阳的雾更亮）
    camera.lookAt(SUN_DIR);
    camera.updateMatrixWorld();
    updateSceneFog(scene, camera);
    const sunward = scene.fog.color.r + scene.fog.color.g + scene.fog.color.b;
    expect(sunward).not.toBeCloseTo(expected[0] + expected[1] + expected[2], 3);
  });

  it('uses the anti-sun direction before there is a camera', () => {
    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x000000, 0.0002);
    updateSceneFog(scene, null);
    const expected = skyRadiance(new THREE.Vector3(-SUN_DIR.x, 0.015, -SUN_DIR.z).normalize());
    expect(scene.fog.color.g).toBeCloseTo(expected[1], 6);
  });
});
