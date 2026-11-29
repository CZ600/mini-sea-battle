import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  CLASS_NAMES, createShipMaterials, hullHalfBeamFraction, createHullGeometry,
  buildTurretDefs, buildShipModel, createMarkerSprite,
} from '../src/game/ship_model.js';
import { getClassConfig, LEVEL_CONFIG } from '../src/game/ship.js';

// 舰船模型对玩法的契约（玩家 Ship 与敌方 EnemyShip 共用这一条建模路径）：
//   - 层级：group（逻辑变换）→ inner（浮态）→ 网格；
//   - 炮塔保留 group / body / barrelPivot 三个节点，瞄准逻辑照旧转动它们；
//   - 静态零件按材质合并、炮塔走实例化：每艘船的绘制次数有上限；
//   - 没有 DOM（Node / 测试环境）时贴图为空但建模照常。
// 只断言结构与不变量，不锁具体尺寸。

const CLASSES = ['destroyer', 'cruiser', 'battleship', 'carrier', 'submarine'];
const cfgFor = (shipClass) => (shipClass ? getClassConfig(shipClass, 10) : LEVEL_CONFIG[3]);

function allMeshes(root) {
  const out = [];
  root.traverse((o) => { if (o.isMesh || o.isInstancedMesh) out.push(o); });
  return out;
}

function triangleNormalsUp(geo) {
  const p = geo.attributes.position;
  const idx = geo.index.array;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const n = new THREE.Vector3();
  let worst = Infinity;
  for (let i = 0; i < idx.length; i += 3) {
    a.fromBufferAttribute(p, idx[i]);
    b.fromBufferAttribute(p, idx[i + 1]);
    c.fromBufferAttribute(p, idx[i + 2]);
    n.copy(b).sub(a).cross(c.clone().sub(a));
    if (n.lengthSq() < 1e-12) continue;
    worst = Math.min(worst, n.normalize().y);
  }
  return worst;
}

describe('hullHalfBeamFraction (plan view of the hull)', () => {
  it('is full width amidships and closes to a point at the bow', () => {
    expect(hullHalfBeamFraction(0.5)).toBe(1);
    expect(hullHalfBeamFraction(0.999)).toBeLessThanOrEqual(0.02);
    expect(hullHalfBeamFraction(0.9)).toBeLessThan(hullHalfBeamFraction(0.7));
  });

  it('ends in a transom stern wider than the bow tip', () => {
    expect(hullHalfBeamFraction(0)).toBeGreaterThan(hullHalfBeamFraction(1));
    expect(hullHalfBeamFraction(0)).toBeLessThan(1);
    for (let t = 0; t <= 1; t += 0.05) {
      expect(hullHalfBeamFraction(t)).toBeGreaterThan(0);
      expect(hullHalfBeamFraction(t)).toBeLessThanOrEqual(1);
    }
  });

  it('blends into the parallel body without a kink', () => {
    // 中体两端的角度变化很小：艏弧 / 艉弧以零斜率接入
    const f = hullHalfBeamFraction;
    expect(f(0.65) - f(0.67)).toBeLessThan(0.005);
    expect(f(0.35) - f(0.33)).toBeLessThan(0.02);
  });
});

describe('createHullGeometry', () => {
  const L = 60;
  const B = 10;
  const { hullGeo, deckGeo, surface } = createHullGeometry(L, B, 6, 3, {});

  it('returns a lofted hull and a separate deck, both with uvs', () => {
    for (const g of [hullGeo, deckGeo]) {
      expect(g.attributes.position.count).toBeGreaterThan(100);
      expect(g.attributes.uv.count).toBe(g.attributes.position.count);
      expect(g.attributes.normal.count).toBe(g.attributes.position.count);
      expect(g.index.count).toBeGreaterThan(300);
    }
    expect(surface.length).toBe(L);
    expect(surface.beam).toBe(B);
  });

  it('spans the length and the beam, from keel to deck', () => {
    hullGeo.computeBoundingBox();
    const bb = hullGeo.boundingBox;
    expect(bb.max.z - bb.min.z).toBeCloseTo(L, 3);
    expect(bb.max.x).toBeLessThanOrEqual(B / 2 + 1e-6);
    expect(bb.min.x).toBeGreaterThanOrEqual(-B / 2 - 1e-6);
    expect(bb.max.x).toBeGreaterThan(B / 2 * 0.9);            // 平行中体确实到全宽
    expect(bb.min.y).toBeCloseTo(-3, 5);
    expect(bb.max.y).toBeCloseTo(6, 5);
  });

  it('winds the deck so it faces up (it is drawn with FrontSide)', () => {
    expect(triangleNormalsUp(deckGeo)).toBeGreaterThan(0.5);
  });

  it('is symmetric port / starboard', () => {
    const p = hullGeo.attributes.position;
    const seen = new Set();
    for (let i = 0; i < p.count; i++) seen.add(`${p.getX(i).toFixed(4)},${p.getY(i).toFixed(4)},${p.getZ(i).toFixed(4)}`);
    for (let i = 0; i < p.count; i++) {
      if (Math.abs(p.getX(i)) < 1e-6) continue;
      expect(seen.has(`${(-p.getX(i)).toFixed(4)},${p.getY(i).toFixed(4)},${p.getZ(i).toFixed(4)}`)).toBe(true);
    }
  });
});

describe('createShipMaterials', () => {
  it('returns the documented set of materials', () => {
    const mats = createShipMaterials(false, 'destroyer');
    for (const key of ['hull', 'deck', 'super', 'turret', 'barrel', 'glass', 'trim', 'boat', 'dark', 'canvas', 'emissive', 'decal', 'flag']) {
      expect(mats[key], key).toBeDefined();
    }
    for (const key of ['hull', 'deck', 'super', 'turret', 'barrel']) {
      expect(mats[key].isMeshStandardMaterial, key).toBe(true);
    }
  });

  it('gives every ship its own material instances (dispose / recolour are safe)', () => {
    const a = createShipMaterials(false, 'destroyer');
    const b = createShipMaterials(false, 'destroyer');
    expect(a.hull).not.toBe(b.hull);
    expect(a.turret).not.toBe(b.turret);
  });

  it('keeps the hull matte: ship steel is painted, not mirror-like', () => {
    const mats = createShipMaterials(false, 'battleship');
    expect(mats.hull.metalness).toBeLessThan(0.4);
    expect(mats.hull.roughness).toBeGreaterThan(0.4);
  });
});

describe('buildTurretDefs', () => {
  it('places main turrets on the centreline inside the hull', () => {
    for (const cls of CLASSES) {
      const cfg = cfgFor(cls);
      const defs = buildTurretDefs(cfg, cls);
      expect(defs.length, cls).toBeGreaterThanOrEqual(1);
      for (const d of defs) {
        expect(Math.abs(d.x)).toBeLessThan(cfg.width / 2);
        expect(Math.abs(d.z)).toBeLessThan(cfg.length / 2);
        expect(d.yawRange).toBeGreaterThan(0);
      }
    }
  });
});

describe('buildShipModel', () => {
  const cases = [...CLASSES, null];

  it('builds every class, including the generic early ship, without a DOM', () => {
    for (const cls of cases) {
      const model = buildShipModel(cfgFor(cls), cls);
      for (const key of ['group', 'mats', 'turrets', 'secondaryTurrets', 'aaMounts', 'deckY', 'hasBridge', 'scopedCameraHeight', 'turretSize']) {
        expect(model[key], `${cls}.${key}`).toBeDefined();
      }
      expect(Number.isFinite(model.scopedCameraHeight)).toBe(true);
      expect(model.scopedCameraHeight).toBeGreaterThan(model.deckY);
      expect(model.deckY).toBeGreaterThan(0);
    }
  });

  it('hangs the meshes under a single inner node used for the floating motion', () => {
    for (const cls of cases) {
      const { group } = buildShipModel(cfgFor(cls), cls);
      expect(group.isGroup).toBe(true);
      expect(group.children).toHaveLength(1);
      const inner = group.children[0];
      expect(inner.isGroup).toBe(true);
      expect(group.userData.hull).toBeDefined();
      expect(group.userData.hull.inner).toBe(inner);
      expect(group.userData.hull.length).toBe(cfgFor(cls).length);
      expect(group.userData.hull.width).toBe(cfgFor(cls).width);
      // 所有网格都在 inner 之下：玩法挂在 group 下的血条、名牌不会跟着摇晃
      for (const m of allMeshes(group)) {
        let o = m;
        while (o && o !== inner) o = o.parent;
        expect(o).toBe(inner);
      }
    }
  });

  it('keeps the draw-call count per ship bounded by batching and instancing', () => {
    for (const cls of cases) {
      const { group } = buildShipModel(cfgFor(cls), cls);
      const meshes = allMeshes(group);
      expect(meshes.length, `${cls}`).toBeGreaterThan(4);
      expect(meshes.length, `${cls}`).toBeLessThanOrEqual(26);
      // 炮塔 / 炮管是实例化的（同口径共用几何）
      const instanced = meshes.filter((m) => m.isInstancedMesh);
      expect(instanced.length, cls).toBeGreaterThanOrEqual(2);
    }
  });

  it('gives every gun mount the nodes the aiming code rotates', () => {
    for (const cls of cases) {
      const model = buildShipModel(cfgFor(cls), cls);
      const mounts = [...model.turrets, ...model.secondaryTurrets, ...model.aaMounts];
      expect(mounts.length, cls).toBeGreaterThanOrEqual(1);
      for (const m of mounts) {
        expect(m.group.isObject3D).toBe(true);
        expect(m.group.children).toContain(m.body);
        expect(m.body.children).toContain(m.barrelPivot);
        expect(m.barrelPivot.position.y).toBeGreaterThan(m.body.position.y * 0.5);
        // 炮位在甲板附近、船体范围之内
        expect(m.group.position.y).toBeGreaterThan(0);
        expect(m.group.position.y).toBeLessThan(model.deckY + cfgFor(cls).length * 0.5);
        expect(Math.abs(m.group.position.z)).toBeLessThanOrEqual(cfgFor(cls).length / 2 + 1);
      }
    }
  });

  it('keeps instanced guns out of raycasting', () => {
    const { group } = buildShipModel(cfgFor('battleship'), 'battleship');
    const ray = new THREE.Raycaster(new THREE.Vector3(0, 50, 0), new THREE.Vector3(0, -1, 0));
    for (const m of allMeshes(group).filter((x) => x.isInstancedMesh)) {
      const hits = [];
      expect(() => m.raycast(ray, hits)).not.toThrow();
      expect(hits).toHaveLength(0);
    }
  });

  it('reports the bridge view only where it makes sense', () => {
    expect(buildShipModel(cfgFor('carrier'), 'carrier').hasBridge).toBe(true);
    // 潜艇没有舰桥视角
    const sub = buildShipModel(cfgFor('submarine'), 'submarine');
    expect(sub.hasBridge).toBe(false);
  });

  it('has geometry with finite coordinates and non-zero extent', () => {
    for (const cls of cases) {
      const { group } = buildShipModel(cfgFor(cls), cls);
      let total = 0;
      for (const m of allMeshes(group)) {
        const p = m.geometry.attributes.position;
        total += m.geometry.index ? m.geometry.index.count / 3 : p.count / 3;
        for (let i = 0; i < p.count * 3; i++) {
          if (!Number.isFinite(p.array[i])) throw new Error(`${cls}: NaN in geometry`);
        }
        m.geometry.computeBoundingBox();
        const bb = m.geometry.boundingBox;
        const size = bb.getSize(new THREE.Vector3());
        expect(size.length(), `${cls}`).toBeGreaterThan(1e-3);
      }
      expect(total, cls).toBeGreaterThan(1000);
    }
  });
});

describe('CLASS_NAMES', () => {
  it('names every class for the faction marker', () => {
    for (const cls of CLASSES) expect(CLASS_NAMES[cls]).toBeTruthy();
  });
});

describe('createMarkerSprite', () => {
  it('returns a sprite (overlay, never mirrored) even without a DOM', () => {
    const sprite = createMarkerSprite('敌方·驱逐舰');
    expect(sprite.isSprite).toBe(true);
  });
});
