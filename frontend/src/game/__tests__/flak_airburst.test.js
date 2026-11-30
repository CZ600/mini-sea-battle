// Flak air-burst behaviour: an AA shell that reaches the top of its arc
// without connecting self-destructs there (silent black puff) instead of
// flying the full parabola into the sea; a hit bursts at the hit position
// with sound for the player's own flak.
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { ProjectileManager } from '../projectile.js';
import { SOFT_KIND, FIRE_KIND } from '../fx_pools.js';

const AA_SPEED = 220;
const AA_DRAG = 0.10;

function makeManager() {
  const scene = new THREE.Scene();
  const calls = { playExplosion: 0 };
  const audio = { playExplosion: () => { calls.playExplosion++; } };
  const mgr = new ProjectileManager(scene, null, audio);
  return { mgr, calls };
}

// A hostile squadron duck-type: owner 'enemy' so player flak may hit it.
function makeSquadron(x, y, z) {
  const sq = {
    alive: true,
    owner: 'enemy',
    position: new THREE.Vector3(x, y, z),
    damageTaken: [],
    takeDamage(d) { this.damageTaken.push(d); },
  };
  return sq;
}

// Step until every shell is gone (or a step cap hits), like the game loop.
function runUntilClear(mgr, squadrons, maxSteps = 1000) {
  let steps = 0;
  while (mgr.projectiles.length > 0 && steps < maxSteps) {
    mgr.update(0.05, null, [], squadrons);
    steps++;
  }
  return steps;
}

// 这一刻特效池里活着的粒子各是什么种类。
function kinds(fx) {
  const soft = new Set();
  for (let i = 0; i < fx.soft._max; i++) if (fx.soft._alive[i]) soft.add(fx.soft._kind[i]);
  const fire = new Set();
  for (let i = 0; i < fx.fire._max; i++) if (fx.fire._alive[i]) fire.add(fx.fire._kind[i]);
  return { soft, fire };
}

describe('Flak air-burst', () => {
  it('a missed flak shell bursts at the apex instead of splashing into the sea', () => {
    const { mgr } = makeManager();
    // Arcing shot: apex comes well before the shell could ever reach water.
    mgr.fire(new THREE.Vector3(0, 3, 0), new THREE.Vector3(0.6, 0.8, 0), 8, 'player', AA_SPEED, AA_DRAG, 'flak');
    runUntilClear(mgr, []);

    expect(mgr.projectiles.length).toBe(0);   // died mid-air
    expect(mgr.fx.stats.splashes).toBe(0);    // never reached the sea
    expect(mgr.fx.stats.explosions).toBe(1);  // one burst, in the air
    expect(mgr.fx.stats.last.kind).toBe('air');
    expect(mgr.fx.stats.last.y).toBeGreaterThan(20);   // at the apex, well above the muzzle
  });

  it('an air-burst is a flash plus a lingering black smoke puff', () => {
    const { mgr } = makeManager();
    mgr.spawnFlakBurst(new THREE.Vector3(0, 80, 0), false);
    expect(mgr.fx.fire.count).toBeGreaterThan(0);     // the flash / fireball
    expect(mgr.fx.soft.count).toBeGreaterThan(0);     // the smoke puff
    const k = kinds(mgr.fx);
    expect(k.fire.has(FIRE_KIND.flash)).toBe(true);
    for (const kd of k.soft) expect(kd).toBe(SOFT_KIND.smoke);
    // The smoke is dark (soot), not the pale propellant smoke
    const p = mgr.fx.soft._p;
    for (let i = 0; i < mgr.fx.soft._max; i++) {
      if (mgr.fx.soft._alive[i]) expect(p.tint[i]).toBeLessThan(-0.6);
    }
    // The flash is over in a blink; the smoke lingers for a couple of seconds
    for (let i = 0; i < 12; i++) mgr.update(0.05, null, []);
    expect(mgr.fx.fire.count).toBe(0);
    expect(mgr.fx.soft.count).toBeGreaterThan(0);
  });

  it('a missed flak burst is silent (no explosion sound)', () => {
    const { mgr, calls } = makeManager();
    mgr.fire(new THREE.Vector3(0, 3, 0), new THREE.Vector3(0, 1, 0), 8, 'player', 100, AA_DRAG, 'flak');
    runUntilClear(mgr, []);

    expect(mgr.projectiles.length).toBe(0);
    expect(calls.playExplosion).toBe(0);
  });

  it('a flak hit on a squadron bursts at the hit position with sound', () => {
    const { mgr, calls } = makeManager();
    const sq = makeSquadron(0, 80, 0);
    mgr.fire(new THREE.Vector3(0, 3, 0), new THREE.Vector3(0, 1, 0), 8, 'player', 100, AA_DRAG, 'flak');
    runUntilClear(mgr, [sq]);

    expect(sq.damageTaken.length).toBe(1);    // proximity fuse connected
    expect(calls.playExplosion).toBeGreaterThanOrEqual(1);
    // burst visuals at the hit point — right next to the squadron
    const last = mgr.fx.stats.last;
    expect(last.kind).toBe('air');
    expect(last.power).toBeGreaterThan(0.9);
    expect(Math.hypot(last.x - sq.position.x, last.y - sq.position.y, last.z - sq.position.z)).toBeLessThan(16);
  });
});
