// Behavior tests for the sailing wake system: emission is speed-gated and
// dive-aware, spray particles fly ballistically, foam hugs the surface, and
// the wake (trail ribbon + V arms) accumulates while underway and dies out
// after the ship stops.
import { describe, it, expect, beforeEach } from 'vitest';
import * as THREE from 'three';
import { Ship } from '../ship.js';
import { WAKE_TUNING } from '../wake.js';

function makeShip() {
  const scene = new THREE.Scene();
  const ship = new Ship(scene, 5, null);
  ship.position.set(0, 0, 0);
  ship.heading = 0;
  ship.velocityHeading = 0;
  return ship;
}

// 活着的粒子下标（水花系统在 ship.wake 里，粒子池是几个平行的定长数组）。
function alive(ship) {
  const w = ship.wake;
  const out = [];
  for (let i = 0; i < w._max; i++) if (w._alive[i]) out.push(i);
  return out;
}

function activeCount(ship) {
  return alive(ship).length;
}

describe('wake emission gating', () => {
  let ship;
  beforeEach(() => { ship = makeShip(); });

  it('emits spray/foam while under way', () => {
    ship.speed = ship.maxSpeed;
    for (let i = 0; i < 60; i++) ship.tickWake(1 / 30);
    expect(activeCount(ship)).toBeGreaterThan(10);
  });

  it('emits nothing when stopped', () => {
    ship.speed = 0;
    for (let i = 0; i < 60; i++) ship.tickWake(1 / 30);
    expect(activeCount(ship)).toBe(0);
  });

  it('emits nothing while diving/submerged', () => {
    ship.speed = ship.maxSpeed;
    ship.diveTransition = 1;
    for (let i = 0; i < 60; i++) ship.tickWake(1 / 30);
    expect(activeCount(ship)).toBe(0);
    expect(ship.wake._trail.count).toBe(0);
  });
});

describe('wake particle behavior', () => {
  let ship;
  beforeEach(() => { ship = makeShip(); });

  it('emits both spray (ballistic) and foam (surface) particles', () => {
    ship.speed = ship.maxSpeed;
    for (let i = 0; i < 120; i++) ship.tickWake(1 / 30);
    const w = ship.wake;
    const types = new Set(alive(ship).map((i) => w._type[i]));
    expect(types.has(0)).toBe(true);
    expect(types.has(1)).toBe(true);
  });

  it('spray particles fall and die out; foam particles stay at the surface', () => {
    ship.speed = ship.maxSpeed;
    for (let i = 0; i < 60; i++) ship.tickWake(1 / 30);
    // Long soak at rest: every particle must eventually retire.
    ship.speed = 0;
    for (let i = 0; i < 400; i++) ship.tickWake(0.05);
    expect(activeCount(ship)).toBe(0);
    // Nothing ever sinks below the water plane while alive.
    ship.speed = ship.maxSpeed;
    for (let i = 0; i < 60; i++) ship.tickWake(1 / 30);
    const w = ship.wake;
    for (const i of alive(ship)) {
      expect(w._py[i]).toBeGreaterThanOrEqual(0.18);
    }
  });
});

describe('wake trail ribbon', () => {
  let ship;
  beforeEach(() => { ship = makeShip(); });

  it('accumulates sections while underway and caps the history', () => {
    ship.speed = ship.maxSpeed;
    for (let i = 0; i < 200; i++) {
      ship.position.x += Math.sin(ship.velocityHeading) * ship.speed * (1 / 30);
      ship.position.z += Math.cos(ship.velocityHeading) * ship.speed * (1 / 30);
      ship.tickWake(1 / 30);
    }
    const w = ship.wake;
    expect(w._trail.count).toBeGreaterThan(2);
    expect(w._trail.count).toBeLessThanOrEqual(w._maxTrail);
    expect(w._trailMesh.visible).toBe(true);
    // 画出来的顶点数与段数对得上，且都在缓冲容量之内
    const geo = w._trailMesh.geometry;
    expect(geo.drawRange.count).toBeGreaterThan(0);
    expect(geo.drawRange.count).toBeLessThanOrEqual(geo.attributes.position.count);
  });

  it('dies out after the ship stops', () => {
    ship.speed = ship.maxSpeed;
    for (let i = 0; i < 100; i++) {
      ship.position.x += ship.speed * (1 / 30);
      ship.tickWake(1 / 30);
    }
    ship.speed = 0;
    for (let i = 0; i < 70; i++) ship.tickWake(0.5); // 35s > trail life
    const w = ship.wake;
    // 记录还在（不追加也不清空），但每一段都过了寿命，泡沫强度为 0
    for (let i = 0; i < w._trail.count; i++) {
      expect(w._t - w._trail.birth[i]).toBeGreaterThanOrEqual(WAKE_TUNING.trailLife);
    }
    for (let i = 0; i < w._arms[0].count; i++) {
      expect(w._t - w._arms[0].birth[i]).toBeGreaterThanOrEqual(WAKE_TUNING.armLife);
    }
    expect(activeCount(ship)).toBe(0);
  });
});
