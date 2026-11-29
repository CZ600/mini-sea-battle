import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { createShipFloat, updateSceneVisuals, FLOAT_RANGE } from '../src/game/scene_sync.js';
import { OCEAN_TIME, SWELL_SPECTRUM, oceanHeightAt } from '../src/game/ocean_waves.js';

// 浮态同步的行为契约：船跟着浪起伏、幅度有界、每个时间戳只算一次、下潜后
// 不再随浪、转向时向舷外倾；以及"不进倒影"的对象清单。

const sumAmp = SWELL_SPECTRUM.reduce((s, w) => s + w.amp, 0);
const DT = 1 / 60;

function makeShip(shipClass = 'destroyer', length = 37, width = 6) {
  const group = new THREE.Group();
  const inner = new THREE.Group();
  group.add(inner);
  inner.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()));
  group.userData.hull = createShipFloat(inner, length, width, shipClass);
  return { group, inner };
}

function makeScene(...groups) {
  const scene = new THREE.Scene();
  for (const g of groups) scene.add(g);
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 30, -100);
  camera.lookAt(0, 0, 0);
  return { scene, camera };
}

// 推进 n 帧：时间戳按 60Hz 递增，海面时钟同步前进；每帧先回调再同步。
function run(frames, { scene, camera }, step) {
  let now = 1000;
  for (let i = 0; i < frames; i++) {
    OCEAN_TIME.value += DT * 0.5;
    if (step) step(i);
    updateSceneVisuals(scene, camera, DT, now);
    now += DT * 1000;
  }
  return now;
}

// 找一个波高明显不为 0 的 (x, z)：用来区分"随浪"与"不随浪"。
function findWavySpot() {
  for (let i = 0; i < 400; i++) {
    const x = (i * 137.5) % 900 - 450;
    const z = (i * 271.3) % 900 - 450;
    const h = oceanHeightAt(x, z, 100, 0);
    if (Math.abs(h) > 0.3) return { x, z, h };
 }
  return { x: 0, z: 0, h: oceanHeightAt(0, 0, 100, 0) };
}

describe('createShipFloat', () => {
  it('registers the inner node, hull size and a per-class response', () => {
    const inner = new THREE.Group();
    const hull = createShipFloat(inner, 63, 11, 'battleship');
    expect(hull.inner).toBe(inner);
    expect(hull.length).toBe(63);
    expect(hull.width).toBe(11);
    for (const key of ['heave', 'pitch', 'roll', 'turnHeel']) {
      expect(typeof hull.response[key]).toBe('number');
    }
    // 刚登记时还没初始化：第一帧才会采样
    expect(hull.float.init).toBe(false);
  });

  it('gives big ships a gentler motion and small ships more turn heel', () => {
    const response = (cls) => createShipFloat(new THREE.Group(), 10, 2, cls).response;
    const bb = response('battleship');
    const dd = response('destroyer');
    expect(bb.roll).toBeLessThan(dd.roll);
    expect(bb.pitch).toBeLessThan(dd.pitch);
    expect(bb.turnHeel).toBeLessThan(dd.turnHeel);
  });

  it('falls back to a default response for unknown classes', () => {
    const a = createShipFloat(new THREE.Group(), 10, 2, 'frigate').response;
    const b = createShipFloat(new THREE.Group(), 10, 2, null).response;
    expect(a).toEqual(b);
    expect(a.heave).toBeGreaterThan(0);
  });
});

describe('updateSceneVisuals — ship floating', () => {
  it('keeps heave and angles within the bounds of the wave field', () => {
    const { group, inner } = makeShip();
    const ctx = makeScene(group);
    run(240, ctx);
    for (let k = 0; k < 4; k++) {
      run(30, ctx);
      expect(Number.isFinite(inner.position.y)).toBe(true);
      // 升沉是船底 5 个采样点的加权平均，不会超过波高总和
      expect(Math.abs(inner.position.y)).toBeLessThanOrEqual(sumAmp * 1.3);
      expect(Math.abs(inner.rotation.x)).toBeLessThan(0.3);
      expect(Math.abs(inner.rotation.z)).toBeLessThan(0.3);
      // 横摇 / 纵摇之外的自由度不动：逻辑层（group）完全不碰
      expect(inner.rotation.y).toBe(0);
      expect(inner.position.x).toBe(0);
      expect(inner.position.z).toBe(0);
      expect(group.position.length()).toBe(0);
      expect(group.rotation.x).toBe(0);
    }
  });

  it('settles on the wave height under the hull (not on a static offset)', () => {
    OCEAN_TIME.value = 100;
    const { x, z } = findWavySpot();
    const { group, inner } = makeShip('destroyer', 20, 5);    // 小船：5 个采样点几乎在同一点
    group.position.set(x, 0, z);
    const ctx = makeScene(group);
    run(400, ctx, () => { OCEAN_TIME.value = 100; });         // 冻结海面，只让惯性收敛
    const target = oceanHeightAt(x, z, 100, 0);
    expect(Math.abs(inner.position.y - target)).toBeLessThan(0.02);
  });

  it('moves smoothly: no jump between consecutive frames', () => {
    const { group, inner } = makeShip();
    const ctx = makeScene(group);
    run(60, ctx);
    let prev = inner.position.y;
    for (let i = 0; i < 120; i++) {
      run(1, ctx);
      expect(Math.abs(inner.position.y - prev)).toBeLessThan(0.05);
      prev = inner.position.y;
    }
  });

  it('runs once per timestamp', () => {
    const { group, inner } = makeShip();
    const ctx = makeScene(group);
    OCEAN_TIME.value = 50;
    expect(updateSceneVisuals(ctx.scene, ctx.camera, DT, 777)).toBe(true);
    const y = inner.position.y;
    group.position.x += 100;
    OCEAN_TIME.value += 10;
    expect(updateSceneVisuals(ctx.scene, ctx.camera, DT, 777)).toBe(false);
    expect(inner.position.y).toBe(y);
    expect(updateSceneVisuals(ctx.scene, ctx.camera, DT, 778)).toBe(true);
  });

  it('skips ships beyond FLOAT_RANGE or hidden', () => {
    const far = makeShip();
    far.group.position.set(FLOAT_RANGE + 500, 0, 0);
    const hidden = makeShip();
    hidden.group.visible = false;
    const ctx = makeScene(far.group, hidden.group);
    run(120, ctx);
    expect(far.inner.position.y).toBe(0);
    expect(hidden.inner.position.y).toBe(0);
  });

  it('stops following the waves once the ship is submerged', () => {
    OCEAN_TIME.value = 100;
    const { x, z } = findWavySpot();
    const surfaced = makeShip('submarine', 20, 5);
    surfaced.group.position.set(x, 0, z);
    const dived = makeShip('submarine', 20, 5);
    dived.group.position.set(x, -5, z);          // 潜深 5m：潜得越深响应越小
    const ctx = makeScene(surfaced.group, dived.group);
    run(400, ctx, () => { OCEAN_TIME.value = 100; });
    expect(surfaced.inner.position.y).not.toBe(0);
    expect(dived.inner.position.y).toBe(0);
  });
});

describe('updateSceneVisuals — turning heel', () => {
  // 同一时间、同一位置、同样前进的两艘船，一艘左转一艘右转：波浪带来的横摇
  // 完全相同，两者横摇之差只可能来自转向。
  function rollAfterTurn(turnRate, shipClass = 'destroyer', speed = 12) {
    const { group, inner } = makeShip(shipClass);
    const ctx = makeScene(group);
    let yaw = 0;
    run(90, ctx, () => {
      yaw += turnRate * DT;
      group.rotation.y = yaw;
      group.position.x += Math.sin(yaw) * speed * DT;
      group.position.z += Math.cos(yaw) * speed * DT;
    });
    return inner.rotation.z;
  }

  it('heels outward: a left turn lowers the starboard side (positive roll)', () => {
    const left = rollAfterTurn(0.4);
    const right = rollAfterTurn(-0.4);
    expect(left - right).toBeGreaterThan(0.02);
    expect(left).toBeGreaterThan(0);
    expect(right).toBeLessThan(0);
  });

  it('is symmetric for mirrored turns (apart from the waves under each path)', () => {
    // 两艘船走的路线不同，脚下的浪也不同：只要求镜像转向的横倾大小基本相等
    expect(rollAfterTurn(0.4) + rollAfterTurn(-0.4)).toBeCloseTo(0, 1);
  });

  it('keeps the heel plausible in the sharpest arcade turns', () => {
    // 转向角速度被限在 ±1 rad/s、航速 30 m/s：v·ω/g 照搬是 4 弧度，实际被
    // 软限幅压在十几度以内 —— 加上浪带来的横摇也不该超过 20°。
    for (const cls of ['destroyer', 'generic']) {
      for (const rate of [0.4, 1.0]) {
        const roll = rollAfterTurn(rate, cls, 30);
        expect(Math.abs(roll)).toBeGreaterThan(0.05);
        expect(Math.abs(roll)).toBeLessThan(0.35);
      }
    }
  });

  it('heels more with speed and with a harder rudder', () => {
    const gentle = Math.abs(rollAfterTurn(0.1, 'destroyer', 4));
    const hard = Math.abs(rollAfterTurn(0.6, 'destroyer', 16));
    expect(hard).toBeGreaterThan(gentle + 0.05);
  });
});

describe('updateSceneVisuals — overlay list (excluded from the water reflection)', () => {
  it('collects exactly the objects that must not be mirrored', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const marked = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    marked.userData.noReflect = true;
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial());
    const overlayMat = new THREE.MeshBasicMaterial({ depthTest: false });
    const overlay = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), overlayMat);
    const multi = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      [new THREE.MeshBasicMaterial(), new THREE.MeshBasicMaterial({ depthTest: false })],
    );
    const plain = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    const group = new THREE.Group();
    group.add(marked, sprite, overlay, multi, plain);
    scene.add(group);

    updateSceneVisuals(scene, camera, DT, 1);
    const list = scene.userData._overlayList;
    expect(list).toHaveLength(4);
    for (const o of [marked, sprite, overlay, multi]) expect(list).toContain(o);
    expect(list).not.toContain(plain);
    expect(list).not.toContain(group);
  });

  it('rebuilds the list every call', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
    mesh.userData.noReflect = true;
    scene.add(mesh);
    updateSceneVisuals(scene, camera, DT, 1);
    expect(scene.userData._overlayList).toEqual([mesh]);
    mesh.userData.noReflect = false;
    updateSceneVisuals(scene, camera, DT, 2);
    expect(scene.userData._overlayList).toEqual([]);
  });
});
