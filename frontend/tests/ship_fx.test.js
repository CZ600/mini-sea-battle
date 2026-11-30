import { describe, it, expect, vi, afterEach } from 'vitest';
import * as THREE from 'three';
import { ShipFX, SinkMotion, applySinkPose, clearSinkPose, SHIP_FX_TUNING } from '../src/game/ship_fx.js';
import { Ship, getClassConfig, LEVEL_CONFIG } from '../src/game/ship.js';
import { EnemyShip, EnemyManager } from '../src/game/enemy.js';
import { buildShipModel } from '../src/game/ship_model.js';
import { SOFT_CLASS, FIRE_KIND } from '../src/game/fx_pools.js';

// 挂在每艘船上的特效状态：烟囱排烟（随航速变多、变黑、拖着走）、损伤火焰
// （血量低于 50% 着火、低于 20% 更大、回到线以上熄灭）、沉没（殉爆 → 起火 →
// 带姿态下沉 → 水面留下残骸）。

const DT = 1 / 60;
const NO_KEYS = { w: false, a: false, s: false, d: false };
const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);

function makeShip(cls = 'destroyer', level = 8) {
  const scene = new THREE.Scene();
  const ship = new Ship(scene, level, cls);
  return { scene, ship, fx: scene.userData._fx, sfx: ship.shipFx };
}

// 跑 seconds 秒，收集 soft.spawn 的调用：[{ cls, o }]
function run(sfx, st, seconds, spy) {
  for (let k = 0; k < Math.round(seconds / DT); k++) sfx.tick(DT, st);
  return spy.mock.calls.map(([cls, o]) => ({ cls, o }));
}

afterEach(() => { vi.restoreAllMocks(); });

describe('ShipFX.levelFor (damage → fire)', () => {
  it('is 0 down to 50%, 1 below it, and 2 below 20%', () => {
    expect(ShipFX.levelFor(1)).toBe(0);
    expect(ShipFX.levelFor(0.5)).toBe(0);
    expect(ShipFX.levelFor(0.49)).toBe(1);
    expect(ShipFX.levelFor(0.2)).toBe(1);
    expect(ShipFX.levelFor(0.19)).toBe(2);
    expect(ShipFX.levelFor(0)).toBe(2);
    expect(SHIP_FX_TUNING.fireThreshold).toBe(0.5);
    expect(SHIP_FX_TUNING.criticalThreshold).toBe(0.2);
  });
});

describe('the model registers funnels and fire points', () => {
  const cases = [
    ['battleship', 8, 2], ['cruiser', 8, 1], ['destroyer', 8, 1], ['carrier', 8, 1], ['submarine', 8, 0],
  ];

  it.each(cases)('%s: funnels above the deck, at least three places to catch fire', (cls, level, funnels) => {
    const model = buildShipModel(getClassConfig(cls, level), cls);
    expect(model.funnels).toHaveLength(funnels);
    for (const f of model.funnels) {
      expect(f.y).toBeGreaterThan(model.deckY);       // 烟囱口在甲板之上
      expect(f.r).toBeGreaterThan(0.1);
    }
    expect(model.firePoints.length).toBeGreaterThanOrEqual(3);
    for (const p of model.firePoints) expect(p.y).toBeGreaterThan(0);
  });

  it('the early boats get a funnel and fire points too', () => {
    const model = buildShipModel(LEVEL_CONFIG[2], null);
    expect(model.funnels).toHaveLength(1);
    expect(model.firePoints.length).toBeGreaterThanOrEqual(3);
  });
});

describe('funnel smoke', () => {
  it('puffs come out of the funnel mouth and are carried along with the ship', () => {
    const { ship, sfx, fx } = makeShip('battleship');
    ship.position.set(100, 0, 50);
    ship.mesh.position.set(100, 0, 50);
    ship.heading = Math.PI / 2;                         // 朝 +x
    ship.mesh.rotation.y = ship.heading;
    const spy = vi.spyOn(fx.soft, 'spawn');
    const spawns = run(sfx, {
      x: 100, z: 50, heading: ship.heading, velocityHeading: ship.heading, speed: 12, maxSpeed: ship.maxSpeed,
      dive: 0, hpFrac: 1, alive: true, player: true,
    }, 1.0, spy);
    const funnel = spawns.filter((s) => s.cls === SOFT_CLASS.ambient);
    expect(funnel.length).toBeGreaterThan(4);
    // 位置：烟囱口在船体坐标里的位置经船的变换
    ship.mesh.updateMatrixWorld(true);
    const inner = ship.mesh.userData.hull.inner;
    const mouths = ship.shipFx.funnels.map((f) => new THREE.Vector3(f.x, f.y, f.z).applyMatrix4(inner.matrixWorld));
    for (const s of funnel.slice(0, 6)) {
      const d = Math.min(...mouths.map((m) => m.distanceTo(new THREE.Vector3(s.o.x, s.o.y, s.o.z))));
      expect(d).toBeLessThan(1.5);
    }
    // 带着船的速度朝 +x 走，并向上冲
    for (const s of funnel) {
      expect(Math.abs(s.o.vx - 12)).toBeLessThan(2.5);
      expect(s.o.vy).toBeGreaterThan(2);
    }
  });

  it('a ship at rest barely smokes; at flank speed it smokes more, darker, and lower', () => {
    const { ship, sfx, fx } = makeShip('destroyer');
    const spy = vi.spyOn(fx.soft, 'spawn');
    const base = { x: 0, z: 0, heading: 0, velocityHeading: 0, dive: 0, hpFrac: 1, alive: true, player: true, maxSpeed: ship.maxSpeed };
    const idle = run(sfx, { ...base, speed: 0 }, 6, spy).filter((s) => s.cls === SOFT_CLASS.ambient);
    spy.mockClear();
    const flank = run(sfx, { ...base, speed: ship.maxSpeed }, 6, spy).filter((s) => s.cls === SOFT_CLASS.ambient);
    expect(flank.length).toBeGreaterThan(idle.length * 1.5);
    expect(mean(flank.map((s) => s.o.tint))).toBeLessThan(mean(idle.map((s) => s.o.tint)) - 0.4);
    // 停船时热气笔直往上升；全速时烟贴着船尾低低地拖出去
    expect(mean(idle.map((s) => s.o.buoy))).toBeGreaterThan(1.5);
    expect(mean(flank.map((s) => s.o.buoy))).toBeLessThan(0.6);
    // 烟团进了"烟囱排烟"那个区段（进倒影的那个网格）
    for (const s of flank) expect(s.cls).toBe(SOFT_CLASS.ambient);
  });

  it('follows the ship wherever it goes', () => {
    const { ship, sfx, fx } = makeShip('cruiser');
    const spy = vi.spyOn(fx.soft, 'spawn');
    ship.mesh.position.set(-300, 0, 120);
    ship.mesh.rotation.y = 2.1;
    run(sfx, { x: -300, z: 120, heading: 2.1, velocityHeading: 2.1, speed: 5, maxSpeed: ship.maxSpeed, dive: 0, hpFrac: 1, alive: true, player: true }, 1, spy);
    const spawns = spy.mock.calls.filter(([cls]) => cls === SOFT_CLASS.ambient).map(([, o]) => o);
    expect(spawns.length).toBeGreaterThan(0);
    for (const o of spawns) expect(Math.hypot(o.x + 300, o.z - 120)).toBeLessThan(40);
  });

  it('stops when the ship dives, and other ships far from the camera do not smoke at all', () => {
    const { scene, ship, sfx, fx } = makeShip('destroyer');
    const spy = vi.spyOn(fx.soft, 'spawn');
    const st = { x: 0, z: 0, heading: 0, velocityHeading: 0, speed: 8, maxSpeed: ship.maxSpeed, dive: 0.6, hpFrac: 1, alive: true, player: true };
    run(sfx, st, 1, spy);
    expect(spy.mock.calls.length).toBe(0);
    st.dive = 0;
    scene.userData._mainCamera = { position: new THREE.Vector3(4000, 20, 0) };
    run(sfx, { ...st, player: false }, 1, spy);
    expect(spy.mock.calls.length).toBe(0);              // 别人的船离镜头 4 公里：不冒烟
    run(sfx, st, 1, spy);
    expect(spy.mock.calls.length).toBeGreaterThan(0);   // 自己的船始终冒烟
  });

  it('survives an upgrade (the model is rebuilt)', () => {
    const { ship, sfx, fx } = makeShip('battleship', 8);
    const before = sfx.funnels.length;
    ship.upgradeToLevel(9);
    expect(sfx.inner).toBe(ship.mesh.userData.hull.inner);
    expect(sfx.funnels.length).toBe(before);
    const spy = vi.spyOn(fx.soft, 'spawn');
    ship.mesh.updateMatrixWorld(true);
    run(sfx, { x: 0, z: 0, heading: 0, velocityHeading: 0, speed: 6, maxSpeed: ship.maxSpeed, dive: 0, hpFrac: 1, alive: true, player: true }, 1, spy);
    expect(spy.mock.calls.some(([cls]) => cls === SOFT_CLASS.ambient)).toBe(true);
  });
});

describe('damage fire', () => {
  const st = (ship, hpFrac) => ({
    x: 0, z: 0, heading: 0, velocityHeading: 0, speed: 0, maxSpeed: ship.maxSpeed, dive: 0, hpFrac, alive: true, player: true,
  });

  it('nothing burns above half health', () => {
    const { ship, sfx, fx } = makeShip('cruiser');
    const fireSpy = vi.spyOn(fx.fire, 'spawn');
    run(sfx, st(ship, 0.51), 2, vi.spyOn(fx.soft, 'spawn'));
    expect(sfx.fireLevel).toBe(0);
    expect(fireSpy).not.toHaveBeenCalled();
  });

  it('below 50% two places burn: flames, a glow on the deck, dark smoke, embers', () => {
    const { ship, sfx, fx } = makeShip('cruiser');
    const fireSpy = vi.spyOn(fx.fire, 'spawn');
    const softSpy = vi.spyOn(fx.soft, 'spawn');
    const sparkSpy = vi.spyOn(fx.sparks, 'spawn');
    run(sfx, st(ship, 0.3), 2, softSpy);
    expect(sfx.fireLevel).toBe(1);
    expect(sfx.fireCount).toBe(SHIP_FX_TUNING.fireAnchors[0]);
    const kinds = new Set(fireSpy.mock.calls.map((c) => c[0]));
    expect(kinds.has(FIRE_KIND.flame)).toBe(true);
    expect(kinds.has(FIRE_KIND.glow)).toBe(true);
    const smoke = softSpy.mock.calls.filter(([cls]) => cls === SOFT_CLASS.fire);
    expect(smoke.length).toBeGreaterThan(3);
    for (const [, o] of smoke) {
      expect(o.tint).toBeLessThan(-0.6);                 // 油烟是黑的
      expect(o.vy).toBeGreaterThan(2.5);                 // 升得快
    }
    expect(sparkSpy.mock.calls.length).toBeGreaterThan(0);
  });

  it('below 20% the fire spreads and grows', () => {
    const { ship, sfx, fx } = makeShip('cruiser');
    const fireSpy = vi.spyOn(fx.fire, 'spawn');
    run(sfx, st(ship, 0.3), 2, vi.spyOn(fx.soft, 'spawn'));
    const level1 = sfx.fireCount;
    const flameSize1 = Math.max(...fireSpy.mock.calls.filter((c) => c[0] === FIRE_KIND.flame).map((c) => c[4]));
    fireSpy.mockClear();
    run(sfx, st(ship, 0.12), 2, vi.spyOn(fx.soft, 'spawn'));
    expect(sfx.fireLevel).toBe(2);
    expect(sfx.fireCount).toBe(SHIP_FX_TUNING.fireAnchors[1]);
    expect(sfx.fireCount).toBeGreaterThan(level1);
    const flameSize2 = Math.max(...fireSpy.mock.calls.filter((c) => c[0] === FIRE_KIND.flame).map((c) => c[4]));
    expect(flameSize2).toBeGreaterThan(flameSize1 * 1.4);
  });

  it('goes out when the ship is repaired back over the line — with a puff of steam', () => {
    const { ship, sfx, fx } = makeShip('destroyer');
    const softSpy = vi.spyOn(fx.soft, 'spawn');
    const fireSpy = vi.spyOn(fx.fire, 'spawn');
    run(sfx, st(ship, 0.3), 1, softSpy);
    expect(sfx.fireCount).toBeGreaterThan(0);
    softSpy.mockClear();
    fireSpy.mockClear();
    run(sfx, st(ship, 0.7), 0.5, softSpy);
    expect(sfx.fireLevel).toBe(0);
    expect(sfx.fireCount).toBe(0);
    expect(fireSpy).not.toHaveBeenCalled();               // 不再有新的火
    const steam = softSpy.mock.calls.filter(([cls, o]) => cls === SOFT_CLASS.fire && o.tint > -0.3);
    expect(steam.length).toBeGreaterThan(0);
  });

  it('is put out by the sea as the deck goes under', () => {
    const { ship, sfx, fx } = makeShip('destroyer');
    run(sfx, st(ship, 0.3), 0.5, vi.spyOn(fx.soft, 'spawn'));
    expect(sfx.fireCount).toBe(2);
    ship.mesh.position.y = -12;                           // 甲板已经在水下
    ship.mesh.updateMatrixWorld(true);
    run(sfx, st(ship, 0.3), 0.2, vi.spyOn(fx.soft, 'spawn'));
    expect(sfx.fireCount).toBe(0);
  });
});

describe('sinking', () => {
  const st = (extra = {}) => ({
    x: 0, z: 0, heading: 0, velocityHeading: 0, speed: 0, maxSpeed: 16, dive: 0, hpFrac: 0, alive: false, player: true,
    sinkProgress: 0.4, lowSide: 1, ...extra,
  });

  it('blows up along the turrets first, then burns and churns the water while it goes down', () => {
    const { ship, sfx, fx } = makeShip('battleship');
    const foamSpy = vi.spyOn(fx.foam, 'spawn');
    const turrets = ship.turrets.map((t) => t.group.position);
    ship.mesh.updateMatrixWorld(true);
    sfx.startSinking(turrets);
    expect(sfx.sinking).toBe(true);
    expect(fx.stats.explosions).toBe(0);
    // 第一次殉爆马上就来
    sfx.tick(DT, st({ sinkProgress: 0 }));
    expect(fx.stats.explosions).toBe(1);
    const total = sfx._sink.bursts.length + 1;
    for (let k = 0; k < 60 * 4; k++) sfx.tick(DT, st({ sinkProgress: k / 240 }));
    expect(fx.stats.explosions).toBe(total);             // SHIP_FX_TUNING.sinkBursts[0] ~ [1] 次
    expect(total).toBeGreaterThanOrEqual(SHIP_FX_TUNING.sinkBursts[0]);
    expect(total).toBeLessThanOrEqual(SHIP_FX_TUNING.sinkBursts[1]);
    expect(foamSpy.mock.calls.length).toBeGreaterThan(20);   // 船体周围翻涌的白沫
    expect(sfx.fireCount).toBeGreaterThan(0);                // 甲板上起了火
  });

  it('leaves a burning oil slick on the surface once the hull is under', () => {
    const { sfx, fx } = makeShip('destroyer');
    sfx.startSinking(null);
    const foamSpy = vi.spyOn(fx.foam, 'spawn');
    sfx.finishSinking({ x: 20, z: -30, heading: 0 });
    expect(sfx.sunk).toBe(true);
    expect(sfx.sinking).toBe(false);
    expect(fx._wrecks.length).toBe(1);
    expect(fx._wrecks[0].x).toBe(20);
    expect(foamSpy.mock.calls.length).toBeGreaterThan(5);
    const before = fx.fireCount;
    sfx.tick(DT, st());
    expect(fx.fireCount).toBe(before);                   // 沉完之后这艘船不再发粒子
  });

  it('the hull goes down slowly at first, listing and trimming as it goes', () => {
    const m = new SinkMotion();
    m.start(40, 3);
    expect(m.active).toBe(true);
    expect(m.duration).toBeGreaterThanOrEqual(SHIP_FX_TUNING.sinkTime[0] * 0.9);
    expect(m.duration).toBeLessThanOrEqual(SHIP_FX_TUNING.sinkTime[1] * 1.1);
    const p0 = m.pose();
    expect(p0.depth).toBeLessThan(0.01);
    expect(Math.abs(p0.roll)).toBeLessThan(0.05);
    let last = -1;
    for (let k = 0; k < 30; k++) {
      m.advance(m.duration / 60);
      const p = m.pose();
      expect(p.depth).toBeGreaterThan(last);             // 一直往下
      last = p.depth;
    }
    const half = m.pose();
    // 前半段只沉了三成左右：先慢后快
    expect(half.depth).toBeLessThan((3 + 3) * 0.4);
    expect(Math.sign(half.roll)).toBe(m.rollDir);
    expect(Math.sign(half.pitch)).toBe(m.trimDir);
    expect(m.lowSide).toBe(m.rollDir > 0 ? -1 : 1);
    for (let k = 0; k < 60; k++) m.advance(m.duration / 60);
    expect(m.done).toBe(true);
    expect(m.pose().depth).toBeCloseTo(3 + 3, 5);        // 甲板没入水中 3 米
  });

  it('big ships take longer to go under, and no two sinkings are alike', () => {
    let small = 0;
    let big = 0;
    const rolls = new Set();
    const trims = new Set();
    for (let k = 0; k < 200; k++) {
      const a = new SinkMotion();
      a.start(12, 2);
      const b = new SinkMotion();
      b.start(70, 4);
      small += a.duration;
      big += b.duration;
      rolls.add(a.rollDir);
      trims.add(a.trimDir);
    }
    expect(big / 200).toBeGreaterThan(small / 200 + 1.5);
    expect(rolls.size).toBe(2);
    expect(trims.size).toBe(2);
  });

  it('poses the hull about its own axes', () => {
    const mesh = new THREE.Group();
    applySinkPose(mesh, 2.5, { depth: 4, pitch: 0.12, roll: -0.3 });
    expect(mesh.rotation.order).toBe('YXZ');
    expect(mesh.rotation.y).toBe(2.5);
    expect(mesh.rotation.x).toBeCloseTo(0.12, 6);
    expect(mesh.rotation.z).toBeCloseTo(-0.3, 6);
    expect(mesh.position.y).toBe(-4);
    clearSinkPose(mesh, 2.5);
    expect(mesh.rotation.x).toBe(0);
    expect(mesh.rotation.z).toBe(0);
    expect(mesh.position.y).toBe(0);
    expect(mesh.rotation.y).toBe(2.5);
  });
});

describe('Ship integration', () => {
  it('a living ship smokes from its funnels and catches fire as it loses health', () => {
    const { ship, fx } = makeShip('destroyer');
    const softSpy = vi.spyOn(fx.soft, 'spawn');
    ship.speed = 10;
    for (let k = 0; k < 60; k++) ship.update(DT, { ...NO_KEYS, w: true }, null);
    expect(softSpy.mock.calls.some(([cls]) => cls === SOFT_CLASS.ambient)).toBe(true);
    expect(fx.fireCount).toBe(0);
    ship.hp = ship.maxHp * 0.15;
    for (let k = 0; k < 30; k++) ship.update(DT, NO_KEYS, null);
    expect(ship.shipFx.fireLevel).toBe(2);
    expect(fx.fireCount).toBeGreaterThan(0);
  });

  it('sink() starts the show; the hull then goes down on its own and disappears; revive() brings it back', () => {
    const { ship, fx } = makeShip('cruiser');
    ship.heading = 1.1;
    ship.sink();
    expect(ship.alive).toBe(false);
    expect(ship.sinking).toBe(true);
    expect(ship.shipFx.sinking).toBe(true);
    const y0 = ship.mesh.position.y;
    for (let k = 0; k < 90; k++) ship.update(DT, NO_KEYS, null);      // 1.5 秒
    expect(ship.mesh.position.y).toBeLessThan(y0 - 0.05);
    expect(Math.abs(ship.mesh.rotation.z) + Math.abs(ship.mesh.rotation.x)).toBeGreaterThan(0.01);
    expect(ship.mesh.visible).toBe(true);
    for (let k = 0; k < 60 * 12; k++) ship.update(DT, NO_KEYS, null);
    expect(ship.sinking).toBe(false);
    expect(ship.mesh.visible).toBe(false);
    expect(ship.shipFx.sunk).toBe(true);
    expect(fx._wrecks.length).toBe(1);
    ship.revive();
    expect(ship.alive).toBe(true);                     // 回归：不恢复存活标记的话，再被击沉时 sink() 直接返回
    expect(ship.mesh.visible).toBe(true);
    expect(ship.mesh.position.y).toBe(0);
    expect(ship.mesh.rotation.x).toBe(0);
    expect(ship.mesh.rotation.z).toBe(0);
    expect(ship.mesh.rotation.y).toBeCloseTo(1.1, 6);
    ship.sink();
    expect(ship.sinking).toBe(true);                   // 可以再沉一次
  });
});

describe('enemy ships', () => {
  function makeEnemy(scene, type = 'destroyer') {
    return new EnemyShip(scene, null, 0, 0, 6, type);
  }

  it('an AI ship smokes from its funnel while it steams', () => {
    const scene = new THREE.Scene();
    const e = makeEnemy(scene);
    const fx = scene.userData._fx;
    const spy = vi.spyOn(fx.soft, 'spawn');
    e.speed = 9;
    for (let k = 0; k < 60; k++) {
      e.mesh.position.x += 9 * DT;
      e._tickWake(DT);
      e._tickFx(DT);
    }
    expect(spy.mock.calls.some(([cls]) => cls === SOFT_CLASS.ambient)).toBe(true);
  });

  it('being sunk: the bars go away, the hull settles and lists, then it is gone', () => {
    const scene = new THREE.Scene();
    const e = makeEnemy(scene);
    e.hp = 0;
    e.beginSink();
    expect(e.alive).toBe(false);
    expect(e.sinking).toBe(true);
    expect(e.sunk).toBeUndefined();
    expect(e.hpBarBg.visible).toBe(false);
    expect(e.factionMarker.visible).toBe(false);
    expect(scene.children.includes(e.mesh)).toBe(true);          // 还在场景里沉
    const y0 = e.mesh.position.y;
    for (let k = 0; k < 120; k++) { e.updateSinking(DT); e._tickFx(DT); }
    expect(e.mesh.position.y).toBeLessThan(y0);
    for (let k = 0; k < 60 * 12; k++) { e.updateSinking(DT); e._tickFx(DT); }
    expect(e.sunk).toBe(true);
    expect(e.sinking).toBe(false);
    expect(e.mesh.visible).toBe(false);
  });

  it('EnemyManager keeps a sinking ship in the scene until it is under, then frees it', () => {
    const scene = new THREE.Scene();
    const mgr = new EnemyManager(scene, null);
    const e = makeEnemy(scene);
    mgr.enemies.push(e);
    const live = makeEnemy(scene);
    mgr.enemies.push(live);
    const geo = e.mesh.children[0].children[0].geometry;
    const dispose = vi.spyOn(geo, 'dispose');
    mgr.destroyEnemy(e);
    expect(mgr.getAliveCount()).toBe(1);
    expect(scene.children.includes(e.mesh)).toBe(true);
    expect(dispose).not.toHaveBeenCalled();
    for (let k = 0; k < 60 * 12; k++) mgr.update(DT, { x: 0, z: 0 }, 0, 0, null, null, null);
    expect(scene.children.includes(e.mesh)).toBe(false);
    expect(mgr.enemies.includes(e)).toBe(false);
    expect(dispose).toHaveBeenCalled();
    expect(mgr.enemies.includes(live)).toBe(true);              // 活着的还在
  });

  it('a new wave does not cut off the ships that are still going down', () => {
    const scene = new THREE.Scene();
    const mgr = new EnemyManager(scene, null);
    const e = makeEnemy(scene);
    mgr.enemies.push(e);
    mgr.destroyEnemy(e);
    expect(() => mgr.spawn({ x: 0, z: 0 }, 4)).not.toThrow();
    expect(mgr.enemies.includes(e)).toBe(true);
    expect(scene.children.includes(e.mesh)).toBe(true);
    mgr.clear();
    expect(mgr.enemies.length).toBe(0);
    expect(scene.children.includes(e.mesh)).toBe(false);
  });
});
