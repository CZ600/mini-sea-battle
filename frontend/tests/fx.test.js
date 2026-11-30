import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { BattleFX, fxOf, FX_TUNING } from '../src/game/fx.js';
import { GRAPHICS_TIER } from '../src/game/graphics_settings.js';
import { SOFT_KIND, FIRE_KIND, FOAM_TYPE } from '../src/game/fx_pools.js';

// 爆炸 / 水花 / 水下爆炸 / 残骸火的"配方"：在哪儿发生了什么、有多大，决定发
// 哪些粒子、多少、什么颜色；离镜头越远、画质越低，粒子越少。

const DT = 1 / 60;

function make(opts = {}) {
  const scene = new THREE.Scene();
  const fx = new BattleFX(scene, {
    soft: { ambient: 40, burst: 400, fire: 150 }, fire: 240, sparks: 240, foam: 240, tracers: { slots: 8 }, ...opts,
  });
  return { scene, fx };
}

function softRows(fx) {
  const p = fx.soft._p;
  const out = [];
  for (let i = 0; i < fx.soft._max; i++) {
    if (!fx.soft._alive[i]) continue;
    out.push({ i, kind: fx.soft._kind[i], tint: p.tint[i], fadeIn: p.fadeIn[i], life: p.life[i], vy: p.vy[i], cls: i < fx.soft._sizes[0] ? 0 : i < fx.soft._sizes[0] + fx.soft._sizes[1] ? 1 : 2 });
  }
  return out;
}

function fireRows(fx) {
  const p = fx.fire._p;
  const out = [];
  for (let i = 0; i < fx.fire._max; i++) {
    if (!fx.fire._alive[i]) continue;
    out.push({ i, kind: fx.fire._kind[i], size: p.s1[i], life: p.life[i], i0: p.i0[i] });
  }
  return out;
}

function foamTypes(fx) {
  const out = new Set();
  for (let i = 0; i < fx.foam._max; i++) if (fx.foam._alive[i]) out.add(fx.foam._type[i]);
  return out;
}

const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);

afterEach(() => { GRAPHICS_TIER.value = 'high'; });

describe('fxOf', () => {
  it('hands out one BattleFX per scene until it is disposed', () => {
    const scene = new THREE.Scene();
    const a = fxOf(scene);
    expect(a).toBeInstanceOf(BattleFX);
    expect(fxOf(scene)).toBe(a);
    a.dispose();
    expect(scene.userData._fx).toBeNull();
    expect(fxOf(scene)).not.toBe(a);
  });

  it('owns five pools drawn with six meshes', () => {
    const { scene, fx } = make();
    // 软粒子两个网格（排烟进倒影 / 其余不进）+ 火 + 火星 + 泡沫 + 曳光带
    expect(scene.children.length).toBe(6);
    for (const m of scene.children) expect(m.visible).toBe(false);
    fx.dispose();
    expect(scene.children.length).toBe(0);
  });
});

describe('explosion recipes', () => {
  it('a shell hitting a hull: flash, fireballs, sparks, debris, and smoke that starts pale and darkens', () => {
    const { fx } = make();
    fx.explosion(10, 4, -7, 'hull', 1.8, { x: 0, y: -0.2, z: 1 });
    const fire = fireRows(fx);
    expect(fire.some((r) => r.kind === FIRE_KIND.flash)).toBe(true);
    expect(fire.filter((r) => r.kind === FIRE_KIND.fireball).length).toBeGreaterThanOrEqual(3);
    const soft = softRows(fx);
    expect(soft.filter((r) => r.kind === SOFT_KIND.debris).length).toBeGreaterThan(0);
    const smoke = soft.filter((r) => r.kind === SOFT_KIND.smoke);
    expect(smoke.length).toBeGreaterThan(3);
    // 两批烟：浅色的立刻就有，深色的慢慢浮现
    const pale = smoke.filter((r) => r.fadeIn < 0.1);
    const dark = smoke.filter((r) => r.fadeIn >= 0.4);
    expect(pale.length).toBeGreaterThan(0);
    expect(dark.length).toBeGreaterThan(0);
    expect(mean(dark.map((r) => r.tint))).toBeLessThan(mean(pale.map((r) => r.tint)) - 0.2);
    // 烟是往上走的，火星顺着来弹方向喷（弹朝下飞 → 火星被掀向上方）
    expect(mean(smoke.map((r) => r.vy))).toBeGreaterThan(0.5);
    expect(fx.sparkCount).toBeGreaterThan(8);
    expect(fx.stats.explosions).toBe(1);
    expect(fx.stats.last).toMatchObject({ kind: 'hull', power: 1.8 });
  });

  it('the dark smoke only shows up after the flash', () => {
    const { fx } = make();
    fx.explosion(0, 6, 0, 'hull', 1.5);
    // 不透明度 = 峰值 × 淡入进度：刚炸开时深色那批几乎是透明的
    const progress = (row, t) => Math.min(1, t / row.fadeIn);
    const smoke = softRows(fx).filter((r) => r.kind === SOFT_KIND.smoke);
    const dark = smoke.filter((r) => r.fadeIn >= 0.4);
    for (const r of dark) expect(progress(r, 0.05)).toBeLessThan(0.2);
    for (const r of dark) expect(progress(r, 1.0)).toBe(1);
  });

  it('an air-burst: small hot flash and a black puff that lingers, no water', () => {
    const { fx } = make();
    fx.explosion(0, 80, 0, 'air', 0.9);
    const fire = fireRows(fx);
    expect(fire.some((r) => r.kind === FIRE_KIND.flash)).toBe(true);
    const soft = softRows(fx);
    expect(soft.length).toBeGreaterThan(0);
    for (const r of soft) {
      expect(r.kind).toBe(SOFT_KIND.smoke);
      expect(r.tint).toBeLessThan(-0.6);              // 黑烟
    }
    expect(fx.foamCount).toBe(0);
    expect(fx.stats.splashes).toBe(0);
    expect(fx.stats.last.kind).toBe('air');
  });

  it('a shell hitting land throws up earth-coloured dust, hardly any fire', () => {
    const { fx } = make();
    fx.explosion(0, 3, 0, 'ground', 1.5);
    const dust = softRows(fx).filter((r) => r.kind === SOFT_KIND.smoke);
    expect(dust.length).toBeGreaterThan(3);
    for (const r of dust) expect(r.tint).toBeGreaterThan(0.8);
    expect(softRows(fx).some((r) => r.kind === SOFT_KIND.spray)).toBe(false);
    const fire = fireRows(fx);
    expect(fire.filter((r) => r.kind === FIRE_KIND.fireball).length).toBeLessThanOrEqual(3);
  });

  it('a torpedo hit on the waterline: a big fireball, oil smoke, and the sea thrown up', () => {
    const { fx } = make();
    fx.explosion(5, 0.6, 5, 'torpedo', 1.3);
    const fire = fireRows(fx);
    expect(fire.filter((r) => r.kind === FIRE_KIND.fireball).length).toBeGreaterThanOrEqual(3);
    const soft = softRows(fx);
    expect(soft.filter((r) => r.kind === SOFT_KIND.spray).length).toBeGreaterThan(3);   // 水柱、水珠
    const smoke = soft.filter((r) => r.kind === SOFT_KIND.smoke);
    for (const r of smoke.filter((s) => s.fadeIn >= 0.4)) expect(r.tint).toBeLessThan(-0.5);
    expect(fx.stats.splashes).toBe(1);
    expect(fx.foamCount).toBeGreaterThan(4);
    expect(fx.stats.explosions).toBe(1);
  });

  it('a bigger shell makes a bigger, busier explosion', () => {
    const small = make().fx;
    small.explosion(0, 4, 0, 'hull', 0.5);
    const big = make().fx;
    big.explosion(0, 4, 0, 'hull', 2.2);
    const maxSize = (fx) => Math.max(...fireRows(fx).filter((r) => r.kind === FIRE_KIND.fireball).map((r) => r.size));
    expect(maxSize(big)).toBeGreaterThan(maxSize(small) * 1.8);
    expect(softRows(big).length).toBeGreaterThan(softRows(small).length);
    expect(big.sparkCount).toBeGreaterThan(small.sparkCount);
    expect(fireRows(big).find((r) => r.kind === FIRE_KIND.flash).size).toBeGreaterThan(
      fireRows(small).find((r) => r.kind === FIRE_KIND.flash).size);
  });

  it('far away it saves the things nobody could see, and a lower tier draws fewer still', () => {
    const near = make();
    expect(near.fx.density).toBe(FX_TUNING.density.high);
    near.fx.explosion(0, 4, 0, 'hull', 1.5);
    const far = make();
    far.scene.userData._mainCamera = { position: new THREE.Vector3(1800, 20, 0) };
    far.fx.explosion(0, 4, 0, 'hull', 1.5);
    expect(far.fx.lod(0, 0)).toBeLessThan(0.5);
    expect(softRows(far.fx).length).toBeLessThan(softRows(near.fx).length);
    // 火星、碎片在这个距离上不到一个像素，干脆不画
    expect(far.fx.sparkCount).toBe(0);
    expect(softRows(far.fx).some((r) => r.kind === SOFT_KIND.debris)).toBe(false);
    // 画质档位
    const low = make();
    GRAPHICS_TIER.value = 'low';
    expect(low.fx.density).toBe(FX_TUNING.density.low);
    low.fx.explosion(0, 4, 0, 'hull', 1.5);
    expect(softRows(low.fx).length).toBeLessThan(softRows(near.fx).length);
  });
});

describe('splash and underwater blast', () => {
  it('a shell falling into the sea throws up a column, spray and a ring of foam — never fire', () => {
    const { fx } = make();
    fx.splash(3, -4, 1.5);
    const soft = softRows(fx);
    expect(soft.length).toBeGreaterThan(8);
    for (const r of soft) expect(r.kind).toBe(SOFT_KIND.spray);
    expect(soft.filter((r) => r.vy > 8).length).toBeGreaterThan(0);          // 水柱
    expect(fx.fireCount).toBe(0);
    expect(fx.sparkCount).toBe(0);
    expect(fx.foamCount).toBeGreaterThan(3);
    expect(fx.stats.splashes).toBe(1);
  });

  it('a battleship splash towers over an AA shell splash', () => {
    const light = make().fx;
    light.splash(0, 0, 0.25);
    const heavy = make().fx;
    heavy.splash(0, 0, 2.0);
    const peak = (fx) => Math.max(...softRows(fx).map((r) => r.vy));
    expect(peak(heavy)).toBeGreaterThan(peak(light) * 2);
    expect(softRows(heavy).length).toBeGreaterThan(softRows(light).length * 2);
  });

  it('a depth charge: a glow under the surface, the sea bulging up, and a wide sheet of foam', () => {
    const { fx } = make();
    fx.underwaterBlast(0, 0, 1.4);
    expect(fireRows(fx).some((r) => r.kind === FIRE_KIND.flash)).toBe(true);
    const spray = softRows(fx).filter((r) => r.kind === SOFT_KIND.spray);
    expect(spray.length).toBeGreaterThan(10);
    expect(Math.max(...spray.map((r) => Math.hypot(r.vy)))).toBeGreaterThan(5);
    expect(fx.foamCount).toBeGreaterThan(10);
    expect(foamTypes(fx)).toEqual(new Set([FOAM_TYPE.foam, FOAM_TYPE.mist]));
  });
});

describe('wrecks, housekeeping', () => {
  it('a wreck burns oil on the surface for a while, then goes out', () => {
    const { fx } = make();
    fx.wreck(0, 0, 6, 8);
    expect(fx._wrecks.length).toBe(1);
    for (let k = 0; k < 90; k++) fx.update(DT);
    const flames = fireRows(fx).filter((r) => r.kind === FIRE_KIND.flame).length;
    expect(flames).toBeGreaterThan(2);
    const smoke = softRows(fx).filter((r) => r.kind === SOFT_KIND.smoke);
    expect(smoke.length).toBeGreaterThan(1);
    for (const r of smoke) expect(r.tint).toBeLessThan(-0.6);
    for (let k = 0; k < 600; k++) fx.update(DT);
    expect(fx._wrecks.length).toBe(0);
    expect(fireRows(fx).filter((r) => r.kind === FIRE_KIND.flame).length).toBe(0);
  });

  it('droplets falling back onto the surface leave a little foam nearby, none far away', () => {
    const { scene, fx } = make();
    fx.foamHit(0, 0, 0.5);
    expect(fx.foamCount).toBe(1);
    scene.userData._mainCamera = { position: new THREE.Vector3(3000, 0, 0) };
    fx.foamHit(0, 0, 0.5);
    expect(fx.foamCount).toBe(1);
  });

  it('clear() empties every pool at once; update() advances them all', () => {
    const { fx } = make();
    fx.explosion(0, 4, 0, 'hull', 1.5);
    fx.splash(20, 0, 1);
    const tracers = fx.tracers.acquire('shell', 'player', 0, 5, 0);
    expect(tracers).not.toBeNull();
    expect(fx.softCount + fx.fireCount + fx.sparkCount + fx.foamCount).toBeGreaterThan(10);
    fx.clear();
    expect([fx.softCount, fx.fireCount, fx.sparkCount, fx.foamCount, fx.tracers.count]).toEqual([0, 0, 0, 0, 0]);
    expect(tracers.slot).toBe(-1);
    for (const m of fx.soft.scene.children) expect(m.visible).toBe(false);
    // 推进：所有粒子按寿命走完
    fx.explosion(0, 4, 0, 'hull', 1.5);
    for (let k = 0; k < 60 * 12; k++) fx.update(DT);
    expect([fx.softCount, fx.fireCount, fx.sparkCount, fx.foamCount]).toEqual([0, 0, 0, 0]);
  });
});
