import { describe, it, expect, afterEach } from 'vitest';
import * as THREE from 'three';
import { MultiplayerEngine } from '../src/game/multiplayer_engine.js';
import { ProjectileManager } from '../src/game/projectile.js';
import { Ship } from '../src/game/ship.js';

// 联机引擎里"服务器的消息 → 画面上的特效"这几条路径。没有服务器，就用伪造的
// 快照直接喂给 _processSnapshot：远程炮弹的曳光带与落水补花、命中 / 鱼雷 /
// 水下爆炸 / 空炸事件、别的船与自己的船被击沉和重生。

// 联机引擎给别的船挂名牌时要画一张 canvas：Node 里没有 document，给个最小的替身。
// 建船时（贴图生成也会找 canvas）替身不给 2D 上下文，贴图就走"没有贴图"的退路；
// 只有画名牌的那张画布拿到一个能填字的替身上下文。
let unstub = null;
function stubDocument() {
  let building = false;
  globalThis.document = {
    createElement: () => ({
      width: 0, height: 0,
      getContext: () => (building ? null : { fillStyle: '', font: '', textAlign: '', fillText() {} }),
    }),
  };
  const orig = Ship.prototype._buildMesh;
  Ship.prototype._buildMesh = function wrapped(cfg) {
    building = true;
    try { return orig.call(this, cfg); } finally { building = false; }
  };
  unstub = () => { Ship.prototype._buildMesh = orig; };
}

function makeEngine() {
  const engine = new MultiplayerEngine();
  engine.scene = new THREE.Scene();
  engine._localProjMgr = new ProjectileManager(engine.scene, null, null);
  engine._myId = 7;
  return engine;
}

const fxOf = (engine) => engine.scene.userData._fx;

afterEach(() => {
  delete globalThis.document;
  if (unstub) { unstub(); unstub = null; }
});

describe('multiplayer: remote shells', () => {
  it('a shell appearing in the snapshot gets a tracer — and no mesh of its own', () => {
    const e = makeEngine();
    const before = e.scene.children.length;
    e._updateProjectileVisuals([{ id: 1, x: 0, y: 5, z: 0, owner: '99', w: 'shell' }]);
    expect(fxOf(e).tracers.count).toBe(1);
    expect(e.scene.children.length).toBe(before);
    expect(e._projectileMeshes.size).toBe(1);
    e._updateProjectileVisuals([{ id: 1, x: 0, y: 6, z: 30, owner: '99', w: 'shell' }]);
    expect(fxOf(e).tracers.count).toBe(1);
    // 自己的主炮由本机预测，服务器那份不重复画；自己的高炮没有预测，照画
    e._updateProjectileVisuals([{ id: 1, x: 0, y: 6, z: 30, owner: '99', w: 'shell' }, { id: 2, x: 0, y: 8, z: 0, owner: '7', w: 'shell' }]);
    expect(fxOf(e).tracers.count).toBe(1);
    e._updateProjectileVisuals([{ id: 3, x: 0, y: 8, z: 0, owner: '7', w: 'flak' }]);
    expect(fxOf(e).tracers.count).toBe(2);
  });

  it('a shell that drops out of the snapshot while falling schedules a splash where it will land', () => {
    const e = makeEngine();
    // 两帧快照：水平 20 米/秒向 +x，竖直 −22 米/秒，离水面 12 米 → 0.5 秒后落在 (110, 0)
    e._updateProjectileVisuals([{ id: 1, x: 99, y: 13.1, z: 0, owner: '99', w: 'shell' }]);
    e._projectileMeshes.get(1).t -= 50;                   // 下一帧快照是 50 毫秒之后
    e._updateProjectileVisuals([{ id: 1, x: 100, y: 12, z: 0, owner: '99', w: 'shell' }]);
    const t0 = performance.now();
    e._updateProjectileVisuals([]);                      // 从快照里消失了
    e._resolveVanished([]);
    expect(e._pendingSplashes.length).toBe(1);
    const s = e._pendingSplashes[0];
    expect(s.x).toBeCloseTo(110, 0);
    expect(s.z).toBeCloseTo(0, 3);
    expect(s.at - t0).toBeGreaterThan(300);
    expect(s.at - t0).toBeLessThan(800);
    expect(fxOf(e).tracers.count).toBe(1);               // 曳光带还在散
    expect(fxOf(e).stats.splashes).toBe(0);              // 还没到点
  });

  it('a shell that vanished next to a hit event hit something: no splash for it', () => {
    const e = makeEngine();
    e._updateProjectileVisuals([{ id: 1, x: 0, y: 6, z: 0, owner: '99', w: 'shell' }]);
    e._updateProjectileVisuals([{ id: 1, x: 1, y: 5.5, z: 0, owner: '99', w: 'shell' }]);
    e._processSnapshot({ projs: [], evts: [{ type: 'hit', x: 1, y: 6, z: 0, target: '7', attacker: '99', damage: 40 }] });
    expect(e._pendingSplashes.length).toBe(0);
    expect(fxOf(e).stats.explosions).toBe(1);
    expect(fxOf(e).stats.last.kind).toBe('hull');
  });

  it('torpedoes from the server leave a bubble wake on the surface, sharing one mesh', () => {
    const e = makeEngine();
    const meshesBefore = e.scene.children.length;
    e.torpedoManager = { fx: fxOf(e) };
    const a = { id: 5, x: 0, z: 0, owner: '99' };
    e._updateTorpedoVisuals([a]);
    e._updateTorpedoVisuals([{ id: 5, x: 0, z: 22, owner: '99' }]);
    expect(fxOf(e).foamCount).toBeGreaterThanOrEqual(6);
    const entry = e._torpedoVisuals[5];
    expect(entry.mesh).toBeInstanceOf(THREE.Group);
    expect(entry.marker.material.color.getHex()).toBe(0xff0000);
    expect(e.scene.children.includes(entry.mesh)).toBe(true);
    expect(e.scene.children.length).toBe(meshesBefore + 1);   // 只有那条鱼雷的模型
    e._updateTorpedoVisuals([]);
    expect(e.scene.children.length).toBe(meshesBefore);
    expect(e._torpedoVisuals[5]).toBeUndefined();
  });
});

describe('multiplayer: server events', () => {
  const evt = (list) => ({ evts: list });

  it('a torpedo hit, an underwater blast, flak bursts', () => {
    const e = makeEngine();
    e._processSnapshot(evt([{ type: 'hit', x: 0, y: 0, z: 0, target: '99', attacker: '88', weapon: 'torpedo' }]));
    expect(fxOf(e).stats.last.kind).toBe('torpedo');
    expect(fxOf(e).stats.splashes).toBe(1);              // 水线上的爆炸把海面掀开
    e._processSnapshot(evt([{ type: 'asw_blast', x: 40, z: 0, attacker: '99' }]));
    expect(fxOf(e).stats.splashes).toBe(2);
    expect(fxOf(e).foamCount).toBeGreaterThan(10);
    const splashes = fxOf(e).stats.splashes;
    e._processSnapshot(evt([{ type: 'flak_burst', x: 0, y: 60, z: 0 }]));
    expect(fxOf(e).stats.splashes).toBe(splashes);       // 空炸不花水
    expect(fxOf(e).stats.last.kind).toBe('air');
    expect(fxOf(e).stats.last.power).toBeLessThan(1);
    e._processSnapshot(evt([{ type: 'air_destroyed', x: 0, y: 80, z: 0, target: '99', destroyed_by: '88' }]));
    expect(fxOf(e).stats.last.power).toBeGreaterThan(1);
    // 深水炸弹命中的画面已经由同一帧的 asw_blast 给出，不再叠一次火球
    const before = fxOf(e).stats.explosions;
    e._processSnapshot(evt([{ type: 'hit', x: 40, y: 0, z: 0, target: '7', attacker: '99', weapon: 'depth_charge' }]));
    expect(fxOf(e).stats.explosions).toBe(before);
  });

  it('only plays the sound of fights the local player is in', () => {
    const e = makeEngine();
    const calls = [];
    e.audio = { playExplosion: () => calls.push('explosion'), playTorpedoHit: () => calls.push('torpedo') };
    e._processSnapshot(evt([{ type: 'hit', x: 500, y: 2, z: 500, target: '88', attacker: '99', damage: 30 }]));
    expect(calls).toEqual([]);
    e._processSnapshot(evt([{ type: 'hit', x: 10, y: 2, z: 0, target: '7', attacker: '99', damage: 30 }]));
    expect(calls).toEqual(['explosion']);
    e._processSnapshot(evt([{ type: 'hit', x: 0, y: 0, z: 10, target: '99', attacker: '7', weapon: 'torpedo' }]));
    expect(calls).toEqual(['explosion', 'torpedo']);
  });
});

describe('multiplayer: sinking and respawning', () => {
  it("another player's ship sinks when the server says it died, and is rebuilt on respawn", () => {
    stubDocument();
    const e = makeEngine();
    const snap = (alive) => ({ id: 42, lvl: 8, shipClass: 'destroyer', x: 0, z: 0, h: 0, spd: 0, alive, name: 'peer' });
    e._syncOtherShipMeshes([snap(true)]);
    const ship = e.otherShips[42].ship;
    expect(ship.fxPlayer).toBe(false);
    expect(ship.alive).toBe(true);
    e._syncOtherShipMeshes([snap(false)]);
    expect(ship.alive).toBe(false);
    expect(ship.sinking).toBe(true);
    expect(e.scene.children.includes(ship.mesh)).toBe(true);
    const fx = fxOf(e);
    for (let k = 0; k < 30; k++) { ship.updateSinking(1 / 60); ship.tickFx(1 / 60); }
    expect(fx.stats.explosions).toBeGreaterThanOrEqual(1);
    for (let k = 0; k < 60 * 12; k++) { ship.updateSinking(1 / 60); ship.tickFx(1 / 60); }
    expect(ship.mesh.visible).toBe(false);
    expect(fx._wrecks.length).toBe(1);
    // 重生：换一条新船
    e._syncOtherShipMeshes([{ ...snap(true), x: 300 }]);
    const reborn = e.otherShips[42].ship;
    expect(reborn).not.toBe(ship);
    expect(reborn.mesh.visible).toBe(true);
    expect(reborn.mesh.position.x).toBe(300);
    expect(reborn.fxPlayer).toBe(false);
  });

  it('the local ship sinks where the server says it died and comes back upright on respawn', () => {
    const e = makeEngine();
    const ship = new Ship(e.scene, 8, 'cruiser');
    e.localShip = {
      pos_x: 0, pos_z: 0, heading: 0, velocityHeading: 0, speed: 0, hp: ship.maxHp, max_hp: ship.maxHp,
      max_speed: ship.maxSpeed, turn_radius: ship.turnRadius, alive: true, level: 8, shipClass: 'cruiser',
      ship, mesh: ship.mesh, skl: { rf: { a: 0, c: 0 }, dc: { a: 0, c: 0 }, ps: { a: 0, c: 0 } },
    };
    ship.mesh.visible = true;
    e._processSnapshot({ you: { alive: true, x: 0, z: 0, h: 0, hp: ship.maxHp * 0.3, mhp: ship.maxHp } });
    expect(ship.hp).toBeCloseTo(ship.maxHp * 0.3);         // 血量同步到船对象上（着火看它）
    ship.tickFx(1 / 60);
    expect(ship.shipFx.fireLevel).toBe(1);

    e._processSnapshot({ you: { alive: false, x: 0, z: 0, h: 0 } });
    expect(e.localShip.alive).toBe(false);
    expect(ship.sinking).toBe(true);
    // 沉没期间"首次快照时把船显示出来"那一步不能把沉下去的船再翻出来
    ship.mesh.visible = false;
    e._processSnapshot({ you: { alive: false, x: 0, z: 0, h: 0 } });
    expect(ship.mesh.visible).toBe(false);

    e._processSnapshot({ you: { alive: true, x: 500, z: 0, h: 1.2, hp: ship.maxHp, mhp: ship.maxHp } });
    expect(e.localShip.alive).toBe(true);
    expect(ship.alive).toBe(true);
    expect(ship.mesh.visible).toBe(true);
    expect(ship.mesh.position.x).toBe(500);
    expect(ship.mesh.rotation.x).toBe(0);
    expect(ship.mesh.rotation.z).toBe(0);
    expect(ship.sinking).toBe(false);
  });

  it('a new round clears the previous round’s effects and remote visuals', () => {
    stubDocument();
    const e = makeEngine();
    e.torpedoManager = { fx: fxOf(e), destroy() {} };
    e._updateProjectileVisuals([{ id: 1, x: 0, y: 5, z: 0, owner: '99', w: 'shell' }]);
    e._updateTorpedoVisuals([{ id: 5, x: 0, z: 0, owner: '99' }]);
    e._syncOtherShipMeshes([{ id: 42, lvl: 8, shipClass: 'destroyer', x: 0, z: 0, h: 0, alive: true, name: 'p' }]);
    e._localProjMgr.spawnExplosion({ x: 0, y: 0, z: 0 }, 'hull', 2);
    e._pendingSplashes.push({ at: 0, x: 0, z: 0, power: 1 });
    e._cleanupGame();
    const fx = fxOf(e);
    expect([fx.softCount, fx.fireCount, fx.foamCount, fx.tracers.count]).toEqual([0, 0, 0, 0]);
    expect(e._pendingSplashes.length).toBe(0);
    expect(e._projectileMeshes.size).toBe(0);
    expect(Object.keys(e._torpedoVisuals).length).toBe(0);
    expect(e.otherShips).toEqual({});
    expect(e.scene.children.length).toBe(6);              // 只剩场景共用的特效网格
  });
});
