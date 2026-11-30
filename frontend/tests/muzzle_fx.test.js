import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { MuzzleFX, muzzlePower, MUZZLE_TUNING } from '../src/game/muzzle_fx.js';
import { ProjectileManager } from '../src/game/projectile.js';

const DT = 1 / 60;
const ORIGIN = new THREE.Vector3(0, 4, 20);
const FORWARD = new THREE.Vector3(0, 0.15, 1).normalize();

function makeFx() {
  return new MuzzleFX(new THREE.Scene(), { smoke: 120, flash: 40 });
}

// 池子里活着的烟团的下标。
function alive(fx) {
  const out = [];
  for (let i = 0; i < fx._smokeMax; i++) if (fx._pAlive[i]) out.push(i);
  return out;
}

// 当前活着的烟团，按"不透明度 × 面积"汇总 —— 近似这片烟在画面上的总量。
function smokeLoad(fx) {
  const p = fx._p;
  let sum = 0;
  for (let i = 0; i < fx._smokeMax; i++) {
    if (!fx._pAlive[i]) continue;
    const u = p.age[i] / p.life[i];
    const r = p.r1[i] - (p.r1[i] - p.r0[i]) * Math.exp(-p.age[i] / 0.32);
    sum += p.a0[i] * Math.pow(1 - u, 1.25) * r * r;
  }
  return sum;
}

describe('muzzlePower (calibre from damage)', () => {
  it('grows with per-shell damage', () => {
    expect(muzzlePower('shell', 130)).toBeGreaterThan(muzzlePower('shell', 55));
    expect(muzzlePower('shell', 55)).toBeGreaterThan(muzzlePower('shell', 30));
  });

  it('a battleship is about twice a destroyer, and never unbounded', () => {
    const bb = muzzlePower('shell', 130);
    const dd = muzzlePower('shell', 30);
    expect(bb / dd).toBeGreaterThan(1.7);
    expect(bb / dd).toBeLessThan(2.4);
    expect(muzzlePower('shell', 100000)).toBeLessThanOrEqual(2.2);
    expect(muzzlePower('shell', 0)).toBeGreaterThanOrEqual(0.45);
  });

  it('secondaries and AA are small fixed calibres', () => {
    expect(muzzlePower('secondary', 40)).toBeLessThan(muzzlePower('shell', 30));
    expect(muzzlePower('flak', 6)).toBeLessThan(muzzlePower('secondary', 40));
  });
});

describe('MuzzleFX blast', () => {
  it('a shot spawns smoke and a muzzle flash', () => {
    const fx = makeFx();
    fx.blast(ORIGIN, FORWARD, muzzlePower('shell', 55));
    expect(fx.smokeCount).toBeGreaterThan(4);
    expect(fx.flashCount).toBeGreaterThanOrEqual(2);   // 火球 + 火舌
  });

  it('bigger calibre means more, bigger and longer-lived smoke', () => {
    const small = makeFx();
    small.blast(ORIGIN, FORWARD, muzzlePower('shell', 30));
    const big = makeFx();
    big.blast(ORIGIN, FORWARD, muzzlePower('shell', 130));
    expect(big.smokeCount).toBeGreaterThan(small.smokeCount);
    const maxR = (fx) => Math.max(...alive(fx).map((i) => fx._p.r1[i]));
    const maxLife = (fx) => Math.max(...alive(fx).map((i) => fx._p.life[i]));
    expect(maxR(big)).toBeGreaterThan(maxR(small) * 1.6);
    expect(maxLife(big)).toBeGreaterThan(maxLife(small));
    // 半秒之后，大口径的烟仍然明显更多
    for (let i = 0; i < 30; i++) { small.update(DT); big.update(DT); }
    expect(smokeLoad(big)).toBeGreaterThan(smokeLoad(small) * 2);
  });

  it('the flash is over in a fraction of a second', () => {
    const fx = makeFx();
    fx.blast(ORIGIN, FORWARD, muzzlePower('shell', 130));
    expect(fx.flashCount).toBe(3);   // 大口径：火球 + 火舌 + 冲击环
    for (let i = 0; i < 20; i++) fx.update(DT);
    expect(fx.flashCount).toBe(0);
    expect(fx.smokeCount).toBeGreaterThan(0);
  });

  it('smoke stays where it was fired, then dissipates', () => {
    const fx = makeFx();
    fx.blast(ORIGIN, FORWARD, muzzlePower('shell', 130));
    // 冲出去的头 0.3 秒
    for (let i = 0; i < 18; i++) fx.update(DT);
    const pos = alive(fx).map((i) => new THREE.Vector3(fx._p.x[i], fx._p.y[i], fx._p.z[i]));
    const cx = pos.reduce((a, p) => a + p.x, 0) / pos.length;
    const cz = pos.reduce((a, p) => a + p.z, 0) / pos.length;
    // 之后的三秒里，烟团中心只是随风缓慢漂移
    for (let i = 0; i < 180; i++) fx.update(DT);
    const later = alive(fx).map((i) => new THREE.Vector3(fx._p.x[i], fx._p.y[i], fx._p.z[i]));
    const lx = later.reduce((a, p) => a + p.x, 0) / later.length;
    const lz = later.reduce((a, p) => a + p.z, 0) / later.length;
    expect(Math.hypot(lx - cx, lz - cz)).toBeLessThan(MUZZLE_TUNING.windSpeed * 3 + 1);
    expect(later.length).toBeLessThanOrEqual(pos.length);
    // 按寿命设定，最后一片烟也要散尽
    const maxLife = Math.max(...Array.from(fx._p.life));
    for (let i = 0; i < (maxLife + 1) * 60; i++) fx.update(DT);
    expect(fx.smokeCount).toBe(0);
  });

  it('puffs expand and erode as they age, and the cloud thins out', () => {
    const fx = makeFx();
    fx.blast(ORIGIN, FORWARD, muzzlePower('shell', 55));
    const ia = fx._sAttr.iA.array;
    // 实例缓冲里的汇总：最大直径、最大侵蚀阈值、不透明度之和
    const measure = () => {
      fx._updateSmoke(0);
      let size = 0; let erode = 0; let alpha = 0;
      for (let j = 0; j < fx._sGeo.instanceCount; j++) {
        size = Math.max(size, ia[j * 4]);
        erode = Math.max(erode, ia[j * 4 + 3]);
        alpha += ia[j * 4 + 2];
      }
      return { size, erode, alpha };
    };
    const early = measure();
    for (let i = 0; i < 45; i++) fx.update(DT);
    const later = measure();
    expect(later.size).toBeGreaterThan(early.size * 1.3);
    expect(later.erode).toBeGreaterThan(early.erode);
    const maxLife = Math.max(...alive(fx).map((i) => fx._p.life[i]));
    for (let i = 0; i < maxLife * 0.8 * 60; i++) fx.update(DT);
    expect(measure().alpha).toBeLessThan(later.alpha * 0.4);
  });

  it('barrels of one turret firing together share a bounded smoke budget', () => {
    // 合并计量：同一点、同一瞬间连开三管，后两管的权重依次是 1/(1+k·g)、1/(1+2k·g)
    const fx = makeFx();
    const g = 1.8;
    const k = MUZZLE_TUNING.mergeK;
    expect(fx._mergeScale(ORIGIN, g)).toBeCloseTo(1, 6);
    expect(fx._mergeScale(ORIGIN, g)).toBeCloseTo(1 / (1 + k * g), 6);
    expect(fx._mergeScale(ORIGIN, g)).toBeCloseTo(1 / (1 + 2 * k * g), 6);
    // 三管合计不到单管的 2.2 倍
    const total = 1 + 1 / (1 + k * g) + 1 / (1 + 2 * k * g);
    expect(total).toBeGreaterThan(1.6);
    expect(total).toBeLessThan(2.2);
    // 齐射里的每一发都确实生成了烟
    const triple = makeFx();
    for (let b = 0; b < 3; b++) triple.blast(ORIGIN, FORWARD, g);
    const single = makeFx();
    single.blast(ORIGIN, FORWARD, g);
    expect(triple.smokeCount).toBe(single.smokeCount * 3);
    // 烟团大小带随机，这里只卡范围；精确的上界由上面的合并计量给出
    expect(smokeLoad(triple)).toBeGreaterThan(smokeLoad(single));
    expect(smokeLoad(triple)).toBeLessThan(smokeLoad(single) * 2.6);
    // 隔了足够久再开火就是全新的一次
    for (let i = 0; i < 60; i++) fx.update(DT);
    expect(fx._mergeScale(ORIGIN, g)).toBeCloseTo(1, 6);
  });

  it('shots from far apart are not merged', () => {
    const fx = makeFx();
    expect(fx._mergeScale(ORIGIN, 1)).toBeCloseTo(1, 6);
    const far = new THREE.Vector3(ORIGIN.x + MUZZLE_TUNING.mergeRange * 2, ORIGIN.y, ORIGIN.z);
    expect(fx._mergeScale(far, 1)).toBeCloseTo(1, 6);
    // 邻近炮塔（半程以内）：部分合并
    const near = new THREE.Vector3(ORIGIN.x + MUZZLE_TUNING.mergeRange * 0.5, ORIGIN.y, ORIGIN.z);
    const s = fx._mergeScale(near, 1);
    expect(s).toBeGreaterThan(0.5);
    expect(s).toBeLessThan(1);
  });

  it('reuses pool slots instead of growing without bound', () => {
    const fx = new MuzzleFX(new THREE.Scene(), { smoke: 16, flash: 8 });
    for (let i = 0; i < 200; i++) {
      fx.blast(new THREE.Vector3(i, 5, 0), FORWARD, 2);
      fx.update(DT);
    }
    expect(fx.smokeCount).toBeLessThanOrEqual(16);
    expect(fx.flashCount).toBeLessThanOrEqual(8);
    expect(fx._sGeo.instanceCount).toBe(fx.smokeCount);
  });
});

describe('MuzzleFX rendering', () => {
  it('draws smoke as camera-facing billboards that fade when the camera is inside them', () => {
    const fx = makeFx();
    const vs = fx._smoke.material.vertexShader;
    expect(vs).toContain('viewMatrix');
    expect(vs).toMatch(/smoothstep\(\s*0\.85,\s*2\.0,\s*camR\s*\)/);
    expect(fx._smoke.material.transparent).toBe(true);
    expect(fx._smoke.material.depthWrite).toBe(false);
    expect(fx._smoke.material.blending).toBe(THREE.NormalBlending);
  });

  it('draws the flash additively in HDR so the bloom picks it up', () => {
    const fx = makeFx();
    expect(fx._flash.material.blending).toBe(THREE.AdditiveBlending);
    expect(fx._flash.material.uniforms.uHdr.value).toBeGreaterThan(2);
    expect(fx._flash.material.vertexShader).toMatch(/cross\(ax,\s*toCam\)/);   // 火舌绕炮管轴朝向相机
  });

  it('lights the smoke with the scene sun and clouds, and applies the sea fog', () => {
    const fx = makeFx();
    const fs = fx._smoke.material.fragmentShader;
    expect(fs).toContain('sunVisAt(');
    expect(fs).toContain('seaFogColor(');
    expect(fs).toContain('uSunTrans');
    expect(fs).toContain('#include <tonemapping_fragment>');
  });

  it('hides the meshes while there is nothing to draw', () => {
    const fx = makeFx();
    fx.update(DT);
    expect(fx._smoke.visible).toBe(false);
    expect(fx._flash.visible).toBe(false);
    fx.blast(ORIGIN, FORWARD, 1);
    fx.update(DT);
    expect(fx._smoke.visible).toBe(true);
    expect(fx._flash.visible).toBe(true);
  });

  it('dispose() takes everything out of the scene', () => {
    const scene = new THREE.Scene();
    const fx = new MuzzleFX(scene, { smoke: 8, flash: 8 });
    expect(scene.children.length).toBe(2);
    fx.dispose();
    expect(scene.children.length).toBe(0);
  });
});

describe('ProjectileManager integration', () => {
  function makeManager() {
    return new ProjectileManager(new THREE.Scene(), null, null);
  }

  it('every gun shot leaves a muzzle effect at the muzzle', () => {
    const mgr = makeManager();
    expect(mgr.muzzle).toBeInstanceOf(MuzzleFX);
    mgr.fire(ORIGIN, FORWARD, 130, 'player', 227, 0.03);
    expect(mgr.muzzle.smokeCount).toBeGreaterThan(5);
    expect(mgr.muzzle.flashCount).toBeGreaterThan(0);
    // 炮口效应就在炮口附近（头一帧还没来得及飞远）
    const i = alive(mgr.muzzle)[0];
    expect(Math.hypot(mgr.muzzle._p.x[i] - ORIGIN.x, mgr.muzzle._p.z[i] - ORIGIN.z)).toBeLessThan(25);
  });

  it('depth charges and bombs (dropped, not fired) get no muzzle effect', () => {
    const mgr = makeManager();
    mgr.fire(ORIGIN, FORWARD, 300, 'player', 110, 0.06, 'depth_charge');
    mgr.fire(ORIGIN, FORWARD, 100, 'enemy', 60, 0.02, 'bomb');
    expect(mgr.muzzle.smokeCount).toBe(0);
    expect(mgr.muzzle.flashCount).toBe(0);
  });

  it('a small-calibre shot makes less smoke than a battleship shell', () => {
    const light = makeManager();
    light.fire(ORIGIN, FORWARD, 6, 'player', 220, 0.1, 'flak');
    const heavy = makeManager();
    heavy.fire(ORIGIN, FORWARD, 130, 'player', 227, 0.03);
    expect(heavy.muzzle.smokeCount).toBeGreaterThan(light.muzzle.smokeCount);
  });

  it('advances muzzle effects with the projectiles and cleans them up on destroy', () => {
    const mgr = makeManager();
    mgr.spawnMuzzle(ORIGIN, FORWARD, 1);
    expect(mgr.muzzle.smokeCount).toBeGreaterThan(0);
    for (let i = 0; i < 60 * 6; i++) mgr.update(DT, null, []);
    expect(mgr.muzzle.smokeCount).toBe(0);
    mgr.spawnMuzzle(ORIGIN, FORWARD, 1);
    mgr.destroy();
    expect(mgr.muzzle).toBeNull();
  });
});
