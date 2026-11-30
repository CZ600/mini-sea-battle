import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { ProjectileManager, splashPower, impactPower } from '../src/game/projectile.js';
import { SOFT_KIND } from '../src/game/fx_pools.js';

// 炮弹落水的水花。特效都在场景共用的特效池里（fx.js）：水柱 / 水珠 / 水雾是
// 软粒子（种类 = 水花），水面上的泡沫是贴在波面上的点。落水只开花、不冒火。

function makeAudio() {
  const calls = { playExplosion: 0 };
  return {
    playExplosion: () => { calls.playExplosion++; },
    _calls: calls,
  };
}

function makeManager() {
  const scene = new THREE.Scene();
  const audio = makeAudio();
  const mgr = new ProjectileManager(scene, null, audio);
  return { mgr, scene, audio };
}

// 池里活着的软粒子中，指定种类的那一些的下标。
function softOf(fx, kind) {
  const out = [];
  for (let i = 0; i < fx.soft._max; i++) {
    if (fx.soft._alive[i] && fx.soft._kind[i] === kind) out.push(i);
  }
  return out;
}

describe('Projectile water-hit splash effect', () => {
  it('creates a splash (water, not an explosion) on water hit', () => {
    const { mgr } = makeManager();
    mgr.fire(new THREE.Vector3(0, 50, 0), new THREE.Vector3(0, -1, 0), 10, 'player');

    for (let i = 0; i < 15; i++) mgr.update(0.05, null, []);

    expect(mgr.fx.stats.splashes).toBe(1);
    expect(mgr.fx.stats.explosions).toBe(0);
    expect(softOf(mgr.fx, SOFT_KIND.spray).length).toBeGreaterThan(0);   // 水柱、水珠、水雾
    expect(mgr.fx.foam.count).toBeGreaterThan(0);                        // 水面上留下泡沫
    expect(mgr.fx.fire.count).toBe(0);                                   // 没有火
  });

  it('a splash is made only of water: every soft particle it spawns is spray', () => {
    const { mgr } = makeManager();
    mgr._createSplash(new THREE.Vector3(0, 0, 0), 1);
    for (let i = 0; i < mgr.fx.soft._max; i++) {
      if (mgr.fx.soft._alive[i]) expect(mgr.fx.soft._kind[i]).toBe(SOFT_KIND.spray);
    }
  });

  it('each splash adds its own foam on the water', () => {
    const { mgr } = makeManager();
    mgr._createSplash(new THREE.Vector3(0, 0, 0), 1);
    const foam1 = mgr.fx.foam.count;
    const soft1 = mgr.fx.soft.count;
    expect(foam1).toBeGreaterThan(0);
    mgr._createSplash(new THREE.Vector3(20, 0, 0), 1);
    expect(mgr.fx.stats.splashes).toBe(2);
    expect(mgr.fx.foam.count).toBeGreaterThan(foam1);
    expect(mgr.fx.soft.count).toBeGreaterThan(soft1);
  });

  it('splash water is white-blue spray, not fire colours', () => {
    const { mgr } = makeManager();
    mgr._createSplash(new THREE.Vector3(0, 0, 0), 1);
    const fragShader = mgr.fx.soft._mesh.material.fragmentShader;
    // 水花的反照率：白里带一点蓝
    expect(fragShader).toMatch(/vec3\(0\.90,\s*0\.94,\s*0\.97\)/);
    expect(mgr.fx.fire.count).toBe(0);
  });

  it('a miss into the sea is silent (no explosion sound)', () => {
    const { mgr, audio } = makeManager();
    mgr.fire(new THREE.Vector3(0, 50, 0), new THREE.Vector3(0, -1, 0), 10, 'player');
    for (let i = 0; i < 15; i++) mgr.update(0.05, null, []);

    expect(audio._calls.playExplosion).toBe(0);
    expect(mgr.fx.stats.splashes).toBe(1);
  });

  it('does NOT play explosion sound for enemy projectiles hitting water', () => {
    const { mgr, audio } = makeManager();
    mgr.fire(new THREE.Vector3(0, 50, 0), new THREE.Vector3(0, -1, 0), 10, 'enemy');
    for (let i = 0; i < 15; i++) mgr.update(0.05, null, []);

    expect(audio._calls.playExplosion).toBe(0);
    expect(mgr.fx.stats.splashes).toBe(1);
  });

  it('cleans up after lifetime expires', () => {
    const { mgr } = makeManager();
    mgr._createSplash(new THREE.Vector3(0, 0, 0), 1);
    expect(mgr.fx.soft.count).toBeGreaterThan(0);

    for (let i = 0; i < 200; i++) mgr.update(0.05, null, []);   // 10 s
    expect(mgr.fx.soft.count).toBe(0);
    expect(mgr.fx.foam.count).toBe(0);
  });

  it('splash particles start moving upward for water-column effect', () => {
    const { mgr } = makeManager();
    mgr._createSplash(new THREE.Vector3(0, 0, 0), 1);
    const p = mgr.fx.soft._p;
    const spray = softOf(mgr.fx, SOFT_KIND.spray);
    const upward = spray.filter((i) => p.vy[i] > 0);
    expect(upward.length).toBe(spray.length);
    // 水柱冲得快，柱脚翻起来的白浪慢
    const fast = spray.filter((i) => p.vy[i] > 8).length;
    expect(fast).toBeGreaterThan(0);
  });

  it('bigger shells throw a taller column and more spray', () => {
    const light = makeManager().mgr;
    light._createSplash(new THREE.Vector3(0, 0, 0), splashPower('flak', 8));
    const heavy = makeManager().mgr;
    heavy._createSplash(new THREE.Vector3(0, 0, 0), splashPower('shell', 130));
    const peak = (fx) => Math.max(...softOf(fx, SOFT_KIND.spray).map((i) => fx.soft._p.vy[i]));
    expect(peak(heavy.fx)).toBeGreaterThan(peak(light.fx) * 1.5);
    expect(softOf(heavy.fx, SOFT_KIND.spray).length).toBeGreaterThan(softOf(light.fx, SOFT_KIND.spray).length);
    expect(impactPower('shell', 130)).toBeGreaterThan(impactPower('flak', 8));
  });

  it('destroy() drops the projectiles; the scene FX is cleared separately', () => {
    const { mgr } = makeManager();
    mgr._createSplash(new THREE.Vector3(0, 0, 0));
    mgr._createSplash(new THREE.Vector3(10, 0, 10));
    expect(mgr.fx.stats.splashes).toBe(2);
    expect(mgr.fx.soft.count).toBeGreaterThan(0);
    mgr.destroy();
    // 特效挂在场景上（所有的船、炮弹共用），不随炮弹管理器一起走
    expect(mgr.projectiles.length).toBe(0);
    expect(mgr.muzzle).toBeNull();
    mgr.fx.clear();
    expect(mgr.fx.soft.count).toBe(0);
    expect(mgr.fx.foam.count).toBe(0);
  });

  it('multiple simultaneous splashes are all independent', () => {
    const { mgr } = makeManager();
    const positions = [
      new THREE.Vector3(0, 0, 0),
      new THREE.Vector3(10, 0, 5),
      new THREE.Vector3(-5, 0, 15),
    ];
    for (const p of positions) mgr._createSplash(p, 1);
    expect(mgr.fx.stats.splashes).toBe(3);
    // 每一朵水花的粒子都落在自己那一朵的落点附近
    const foam = mgr.fx.foam;
    for (const pos of positions) {
      let near = 0;
      for (let i = 0; i < foam._max; i++) {
        if (!foam._alive[i]) continue;
        if (Math.hypot(foam._p.x[i] - pos.x, foam._p.z[i] - pos.z) < 4) near++;
      }
      expect(near).toBeGreaterThan(0);
    }
  });
});
