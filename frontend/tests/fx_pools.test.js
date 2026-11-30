import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  SoftPool, FirePool, SparkPool, FoamPool, SOFT_KIND, SOFT_CLASS, FIRE_KIND, FOAM_TYPE,
} from '../src/game/fx_pools.js';
import { WIND } from '../src/game/ocean_waves.js';

// 特效池：定长数组 + 实例化网格，粒子死了槽位就地复用。这里核对粒子的运动
// （烟随风飘、往上走；水珠走抛物线、落回水面就没了）、排序、区段互不挤占，
// 以及清场与释放。

const DT = 1 / 60;

function aliveOf(pool) {
  const out = [];
  for (let i = 0; i < pool._max; i++) if (pool._alive[i]) out.push(i);
  return out;
}

const windDir = new THREE.Vector2(WIND[0], WIND[1]).normalize();

describe('SoftPool', () => {
  it('keeps each class inside its own range, even when a class overflows (regression)', () => {
    // 回归：区段游标的初值曾是 0 而不是区段起点，爆发类的粒子全落进了烟囱排烟的区段
    const pool = new SoftPool(new THREE.Scene(), { ambient: 4, burst: 6, fire: 3 });
    for (let k = 0; k < 30; k++) {
      for (const c of [SOFT_CLASS.ambient, SOFT_CLASS.burst, SOFT_CLASS.fire]) {
        pool.spawn(c, { x: 0, y: 5, z: 0, life: 50, r0: 1, r1: 1 });
      }
    }
    const idx = aliveOf(pool);
    expect(idx.length).toBe(13);
    expect(idx.filter((i) => i < 4).length).toBe(4);
    expect(idx.filter((i) => i >= 4 && i < 10).length).toBe(6);
    expect(idx.filter((i) => i >= 10).length).toBe(3);
    expect(pool.count).toBe(13);
  });

  it('count is right straight after a spawn, and drops as particles die', () => {
    const pool = new SoftPool(new THREE.Scene(), { burst: 16 });
    expect(pool.count).toBe(0);
    pool.spawn(SOFT_CLASS.burst, { x: 0, y: 5, z: 0, life: 1, r0: 1, r1: 2 });
    pool.spawn(SOFT_CLASS.burst, { x: 0, y: 5, z: 0, life: 3, r0: 1, r1: 2 });
    expect(pool.count).toBe(2);
    for (let i = 0; i < 70; i++) pool.update(DT);
    expect(pool.count).toBe(1);
    for (let i = 0; i < 200; i++) pool.update(DT);
    expect(pool.count).toBe(0);
    // 一个没有配额的类别不收粒子
    expect(pool.spawn(SOFT_CLASS.ambient, { x: 0, y: 0, z: 0, life: 1, r0: 1, r1: 1 })).toBe(-1);
  });

  it('smoke drifts downwind, keeps rising, grows and then fades away', () => {
    const scene = new THREE.Scene();
    const pool = new SoftPool(scene, { burst: 16 });
    const i = pool.spawn(SOFT_CLASS.burst, { x: 0, y: 10, z: 0, vx: 0, vy: 0, vz: 0, life: 4, r0: 1, r1: 6, a: 0.5, drag: 1, buoy: 1.5, grow: 1 });
    const p = pool._p;
    expect(p.y[i]).toBe(10);
    for (let k = 0; k < 60; k++) pool.update(DT);
    // 随风：水平位移与风向同向
    const dot = p.x[i] * windDir.x + p.z[i] * windDir.y;
    expect(dot).toBeGreaterThan(0.5);
    // 上升：垂直速度向浮升速度（1.5 米/秒）收敛，一秒后到 0.95，升了约 0.55 米
    expect(p.y[i]).toBeGreaterThan(10.4);
    expect(p.y[i]).toBeLessThan(10.8);
    expect(p.vy[i]).toBeCloseTo(1.5 * (1 - Math.exp(-1)), 2);
    // 水平速度向风速收敛（drag = 1/秒：一秒后走完了 63%）
    expect(p.vx[i]).toBeCloseTo(windDir.x * 2.2 * (1 - Math.exp(-1)), 3);
    for (let k = 0; k < 60; k++) pool.update(DT);
    expect(p.vy[i]).toBeGreaterThan(1.25);
    for (let k = 0; k < 240; k++) pool.update(DT);
    expect(pool._alive[i]).toBe(0);
  });

  it('writes size, opacity and erosion into the instance buffer, far-to-near', () => {
    const scene = new THREE.Scene();
    scene.userData._mainCamera = { position: new THREE.Vector3(0, 0, 0), quaternion: new THREE.Quaternion() };
    const pool = new SoftPool(scene, { burst: 16 });
    // 三个烟团，离镜头 10 / 30 / 20 米
    pool.spawn(SOFT_CLASS.burst, { x: 10, y: 5, z: 0, life: 10, r0: 1, r1: 4, a: 0.8, grow: 1 });
    pool.spawn(SOFT_CLASS.burst, { x: 30, y: 5, z: 0, life: 10, r0: 1, r1: 4, a: 0.8, grow: 1 });
    pool.spawn(SOFT_CLASS.burst, { x: 20, y: 5, z: 0, life: 10, r0: 1, r1: 4, a: 0.8, grow: 1 });
    pool.update(DT);
    const main = pool._main;
    expect(main.geo.instanceCount).toBe(3);
    expect(main.mesh.visible).toBe(true);
    // 由远到近：30, 20, 10（一帧里被风吹动了几厘米）
    const pos = Array.from(main.attr.iPos.array);
    expect([Math.round(pos[0]), Math.round(pos[3]), Math.round(pos[6])]).toEqual([30, 20, 10]);
    expect(pos[2]).toBeCloseTo(0, 3);
    const ia = main.attr.iA.array;
    const ib = main.attr.iB.array;
    // 一帧之后：尺寸略微长大、不透明度淡入中、侵蚀阈值很低
    expect(ia[0]).toBeGreaterThan(1);
    expect(ia[0]).toBeLessThan(1.1);
    expect(ia[3]).toBeGreaterThan(0);
    expect(ia[3]).toBeLessThanOrEqual(0.8);
    expect(ib[3]).toBe(SOFT_KIND.smoke);
    expect(ib[0]).toBeLessThan(0.1);
  });

  it('an exit burst dies down fast with vdrag, while a lazy one keeps climbing', () => {
    const pool = new SoftPool(new THREE.Scene(), { ambient: 4 });
    const quick = pool.spawn(SOFT_CLASS.ambient, { x: 0, y: 0, z: 0, vy: 6, life: 10, r0: 1, r1: 1, drag: 0.5, vdrag: 3, buoy: 0.3 });
    const lazy = pool.spawn(SOFT_CLASS.ambient, { x: 50, y: 0, z: 0, vy: 6, life: 10, r0: 1, r1: 1, drag: 0.5, vdrag: 0.3, buoy: 0.3 });
    for (let k = 0; k < 60; k++) pool.update(DT);
    const p = pool._p;
    expect(p.vy[quick]).toBeLessThan(1);
    expect(p.vy[lazy]).toBeGreaterThan(4);
    expect(p.y[lazy]).toBeGreaterThan(p.y[quick] * 1.5);
  });

  it('spray flies a ballistic arc, dies when it falls back into the sea and says where', () => {
    const scene = new THREE.Scene();
    const pool = new SoftPool(scene, { burst: 16 });
    const hits = [];
    pool.onWaterHit = (x, z, size) => hits.push([x, z, size]);
    const i = pool.spawn(SOFT_CLASS.burst, { x: 0, y: 2, z: 0, vx: 3, vy: 9, vz: 0, life: 5, r0: 0.3, r1: 0.3, a: 0.9, kind: SOFT_KIND.spray, drag: 0, grav: 1 });
    let top = 0;
    let prev = 2;
    let turned = false;
    for (let k = 0; k < 240 && pool._alive[i]; k++) {
      pool.update(DT);
      const y = pool._p.y[i];
      if (y < prev) turned = true;
      prev = y;
      top = Math.max(top, y);
    }
    expect(turned).toBe(true);
    expect(top).toBeGreaterThan(5);
    expect(pool._alive[i]).toBe(0);
    expect(hits.length).toBe(1);
    expect(hits[0][0]).toBeGreaterThan(3);       // 一边往前飞一边落下
    expect(pool.count).toBe(0);
  });

  it('funnel smoke goes to the reflected mesh, everything else to the one left out of reflections', () => {
    const scene = new THREE.Scene();
    const pool = new SoftPool(scene, { ambient: 4, burst: 4, fire: 4 });
    expect(scene.children.length).toBe(2);
    expect(pool._refl.mesh.userData.noReflect).toBeUndefined();
    expect(pool._main.mesh.userData.noReflect).toBe(true);
    pool.spawn(SOFT_CLASS.ambient, { x: 0, y: 8, z: 0, life: 5, r0: 1, r1: 1 });
    pool.spawn(SOFT_CLASS.burst, { x: 0, y: 8, z: 0, life: 5, r0: 1, r1: 1 });
    pool.spawn(SOFT_CLASS.fire, { x: 0, y: 8, z: 0, life: 5, r0: 1, r1: 1 });
    pool.update(DT);
    expect(pool._refl.geo.instanceCount).toBe(1);
    expect(pool._main.geo.instanceCount).toBe(2);
  });

  it('fades billboards the camera is about to fly through, and is lit like the scene', () => {
    const pool = new SoftPool(new THREE.Scene(), { burst: 4 });
    const vs = pool._mesh.material.vertexShader;
    expect(vs).toContain('uCamFade');
    expect(vs).toContain('viewMatrix');
    const fs = pool._mesh.material.fragmentShader;
    expect(fs).toContain('sunVisAt(');
    expect(fs).toContain('seaFogColor(');
    expect(fs).toContain('vec3(0.90, 0.94, 0.97)');       // 水花：白里带蓝
    expect(pool._mesh.material.depthWrite).toBe(false);
  });

  it('clear() and dispose()', () => {
    const scene = new THREE.Scene();
    const pool = new SoftPool(scene, { ambient: 2, burst: 2 });
    pool.spawn(SOFT_CLASS.burst, { x: 0, y: 1, z: 0, life: 9, r0: 1, r1: 1 });
    pool.clear();
    expect(pool.count).toBe(0);
    expect(pool._main.mesh.visible).toBe(false);
    pool.dispose();
    expect(scene.children.length).toBe(0);
  });
});

describe('FirePool', () => {
  function kinds(pool) {
    const out = new Set();
    for (let i = 0; i < pool._max; i++) if (pool._alive[i]) out.add(pool._kind[i]);
    return out;
  }

  it('is additive, left out of the water reflection, and sorted by nothing', () => {
    const scene = new THREE.Scene();
    const pool = new FirePool(scene, { fire: 16 });
    expect(pool._mesh.userData.noReflect).toBe(true);
    expect(pool._mesh.material.blendSrc).toBe(THREE.OneFactor);
    expect(pool._mesh.material.blendDst).toBe(THREE.OneFactor);
    expect(pool._mesh.material.depthWrite).toBe(false);
  });

  it('a flash is over in a blink; a fireball lingers a little longer and swells', () => {
    const pool = new FirePool(new THREE.Scene(), { fire: 16 });
    const flash = pool.spawn(FIRE_KIND.flash, 0, 5, 0, 6, 12, 0.1);
    const ball = pool.spawn(FIRE_KIND.fireball, 0, 5, 0, 5, 4, 0.4, { s0: 1, grow: 7 });
    expect(pool.count).toBe(2);
    expect(kinds(pool)).toEqual(new Set([FIRE_KIND.flash, FIRE_KIND.fireball]));
    for (let k = 0; k < 8; k++) pool.update(DT);
    expect(pool._alive[flash]).toBe(0);
    expect(pool._alive[ball]).toBe(1);
    pool.update(0);
    const ia = pool._mesh.geometry ? pool._attr.iA.array : null;
    // 火球从 1 米涨向 5 米
    expect(ia[0]).toBeGreaterThan(2.5);
    expect(ia[0]).toBeLessThan(5);
    // 强度随寿命衰减
    expect(ia[3]).toBeLessThan(4);
    expect(ia[3]).toBeGreaterThan(0.3);
    for (let k = 0; k < 30; k++) pool.update(DT);
    expect(pool.count).toBe(0);
  });

  it('a tall flame is narrower than it is high and sits upright', () => {
    const pool = new FirePool(new THREE.Scene(), { fire: 8 });
    pool.spawn(FIRE_KIND.flame, 0, 1, 0, 2, 2, 0.5, { aspect: 1.5 });
    pool.update(DT);
    const ia = pool._attr.iA.array;
    expect(ia[1] / ia[0]).toBeCloseTo(1.5, 5);
    expect(ia[2]).toBe(0);
    expect(kinds(pool)).toEqual(new Set([FIRE_KIND.flame]));
  });

  it('the colour ramp only goes white-hot at the very top', () => {
    const pool = new FirePool(new THREE.Scene(), { fire: 4 });
    const fs = pool._mesh.material.fragmentShader;
    expect(fs).toContain('fireColor');
    expect(fs).toMatch(/smoothstep\(0\.88,\s*1\.0,\s*t\)/);
    expect(fs).toContain('tonemapping_fragment');
  });

  it('clear() and dispose()', () => {
    const scene = new THREE.Scene();
    const pool = new FirePool(scene, { fire: 8 });
    pool.spawn(FIRE_KIND.flash, 0, 0, 0, 1, 1, 5);
    pool.clear();
    expect(pool.count).toBe(0);
    pool.dispose();
    expect(scene.children.length).toBe(0);
  });
});

describe('SparkPool', () => {
  it('embers fall, cool from white-hot to red, and go out in the water', () => {
    const scene = new THREE.Scene();
    const pool = new SparkPool(scene, { sparks: 16 });
    const i = pool.spawn(0, 0, 10, 0, 12, 0, 3, 0.2, 3, 1);
    pool.update(DT);
    const col0 = Array.from(pool._attr.aCol.array.subarray(0, 3));
    const y0 = pool._p.y[i];
    for (let k = 0; k < 25; k++) pool.update(DT);
    expect(pool._p.vy[i]).toBeLessThan(12);                 // 重力
    expect(pool._p.y[i]).toBeGreaterThan(y0);               // 还在上升段
    const col1 = Array.from(pool._attr.aCol.array.subarray(0, 3));
    // 绿、蓝通道随温度下降 → 更红
    expect(col1[1]).toBeLessThan(col0[1]);
    expect(col1[2]).toBeLessThan(col0[2]);
    for (let k = 0; k < 400 && pool._alive[i]; k++) pool.update(DT);
    expect(pool.count).toBe(0);
    expect(pool._geo.drawRange.count).toBe(0);
  });

  it('only the live sparks are drawn, additively, capped in screen size', () => {
    const scene = new THREE.Scene();
    const pool = new SparkPool(scene, { sparks: 32 });
    for (let k = 0; k < 5; k++) pool.spawn(k, 10, 0, 0, 0, 0, 10, 0.2, 2, 0);
    pool.update(DT);
    expect(pool._geo.drawRange.count).toBe(5);
    // 贴着水面的火星立刻熄灭，不占绘制
    pool.spawn(0, 0, 0, 0, 0, 0, 0, 10, 0.2, 2, 1);
    pool.update(DT);
    expect(pool._geo.drawRange.count).toBe(5);
    expect(pool._mesh.userData.noReflect).toBe(true);
    expect(pool._mesh.material.blendSrc).toBe(THREE.OneFactor);
    expect(pool._mesh.material.vertexShader).toMatch(/gl_PointSize = min\(/);
    pool.clear();
    expect(pool.count).toBe(0);
    expect(pool._geo.drawRange.count).toBe(0);
    pool.dispose();
    expect(scene.children.length).toBe(0);
  });
});

describe('FoamPool', () => {
  it('foam sits on the wave surface like the wake foam, spreads out and dissipates', () => {
    const scene = new THREE.Scene();
    const pool = new FoamPool(scene, { foam: 16 });
    const i = pool.spawn(0, 0, 2, 0, 4, 2, 1);
    expect(pool._mesh.material.vertexShader).toContain('oceanSurfaceAt');
    expect(pool._mesh.userData.noReflect).toBe(true);
    let maxOpacity = 0;
    let lastSize = 0;
    for (let k = 0; k < 300; k++) {
      pool.update(DT);
      if (!pool._alive[i]) break;
      const opa = pool._attr.aOpacity.array[0];
      maxOpacity = Math.max(maxOpacity, opa);
      lastSize = pool._attr.aSize.array[0];
    }
    expect(maxOpacity).toBeGreaterThan(0.5);
    expect(lastSize).toBeGreaterThan(2);                    // 越摊越大
    expect(pool.count).toBe(0);                             // 最后散尽
  });

  it('water mist is a type of its own', () => {
    const pool = new FoamPool(new THREE.Scene(), { foam: 8 });
    pool.spawn(0, 0, 0, 0, 2, 4, 0.5, FOAM_TYPE.mist);
    pool.update(DT);
    expect(pool._attr.aType.array[0]).toBe(FOAM_TYPE.mist);
    expect(pool._geo.drawRange.count).toBe(1);
    pool.dispose();
  });
});

describe('no allocation while running', () => {
  it('spawning and updating do not grow the pools', () => {
    const scene = new THREE.Scene();
    const pool = new SoftPool(scene, { burst: 64 });
    for (let k = 0; k < 500; k++) {
      pool.spawn(SOFT_CLASS.burst, { x: 0, y: 5, z: 0, life: 1, r0: 1, r1: 2 });
      pool.update(DT);
    }
    expect(pool._max).toBe(64);
    expect(pool.count).toBeLessThanOrEqual(64);
    expect(pool._main.attr.iPos.array.length).toBe(64 * 3);
  });
});
