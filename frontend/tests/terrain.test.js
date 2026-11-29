import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { Terrain } from '../src/game/terrain.js';

// 地形契约：岛屿在水面以上、海床从岸边降到外海、高度贴图与 CPU 的高度查询
// 一致（海面着色器靠它算浅水与拍岸浪）、植被是实例化的且不进倒影、销毁干净。

const ISLANDS = [
  { x: 300, z: -200, radius: 420, height: 90 },
  { x: -900, z: 600, radius: 600, height: 140 },
];
const N = 257;

// IEEE 半精度 → 数值（与 terrain.js 的 toHalf 相反）。
function fromHalf(bits) {
  const sign = (bits & 0x8000) ? -1 : 1;
  const exp = (bits >> 10) & 0x1f;
  const mant = bits & 0x3ff;
  if (exp === 0) return sign * mant * 2 ** -24;
  if (exp === 0x1f) return sign * Infinity;
  return sign * (1 + mant / 1024) * 2 ** (exp - 15);
}

describe('Terrain heights', () => {
  const scene = new THREE.Scene();
  const terrain = new Terrain(scene, 7, ISLANDS);

  it('is deterministic for the same seed and islands', () => {
    const again = new Terrain(new THREE.Scene(), 7, ISLANDS);
    expect(again.heights.length).toBe(terrain.heights.length);
    let diff = 0;
    for (let i = 0; i < terrain.heights.length; i++) diff = Math.max(diff, Math.abs(again.heights[i] - terrain.heights[i]));
    expect(diff).toBe(0);
    again.destroy();
  });

  it('raises every island above the sea and keeps the open sea deep', () => {
    for (const isl of ISLANDS) {
      expect(terrain.getHeightAt(isl.x, isl.z)).toBeGreaterThan(isl.height * 0.4);
      expect(terrain.isLand(isl.x, isl.z)).toBe(true);
    }
    expect(terrain.getHeightAt(4000, 4000)).toBeLessThan(-8);
    expect(terrain.getHeightAt(-4500, 3000)).toBeLessThan(-8);
    expect(terrain.isLand(4000, 4000)).toBe(false);
  });

  it('slopes the sea floor down from the shore to the open sea', () => {
    for (const isl of ISLANDS) {
      let prev = -Infinity;
      [1.04, 1.12, 1.2, 1.28, 1.34].forEach((f, k) => {
        const h = terrain.getHeightAt(isl.x + isl.radius * f, isl.z);
        if (k > 0) expect(h).toBeLessThan(prev - 0.1);     // 单调变深
        prev = h;
      });
      // 岸边是浅滩（不到 2m 深），岛架外缘接近外海海床
      expect(terrain.getHeightAt(isl.x + isl.radius * 1.04, isl.z)).toBeGreaterThan(-2);
      expect(terrain.getHeightAt(isl.x + isl.radius * 1.34, isl.z)).toBeLessThan(-8);
    }
  });

  it('has a beach rather than a wall at the waterline', () => {
    // 从岛心往外走，高度是连续下降的：相邻 20m 采样点的落差有上限
    const isl = ISLANDS[0];
    let prev = terrain.getHeightAt(isl.x, isl.z);
    for (let r = 20; r <= isl.radius * 1.3; r += 20) {
      const h = terrain.getHeightAt(isl.x + r, isl.z);
      expect(prev - h).toBeLessThan(14);
      prev = h;
    }
  });

  it('returns a safe value outside the map', () => {
    expect(terrain.getHeightAt(20000, 20000)).toBeLessThan(0);
  });
});

describe('Terrain mesh and colours', () => {
  const scene = new THREE.Scene();
  const terrain = new Terrain(scene, 7, ISLANDS);
  const geo = terrain.mesh.geometry;

  it('is one mesh in the scene receiving shadows', () => {
    expect(scene.children).toContain(terrain.mesh);
    expect(terrain.mesh.isMesh).toBe(true);
    expect(terrain.mesh.receiveShadow).toBe(true);
    expect(terrain.mesh.material.isMeshStandardMaterial).toBe(true);
    expect(terrain.mesh.material.vertexColors).toBe(true);
    expect(terrain.mesh.material.roughness).toBeGreaterThan(0.9);
    expect(terrain.mapSize).toBe(10000);
  });

  it('colours every vertex: pale sand, dark vegetation, darker sea floor', () => {
    const pos = geo.attributes.position;
    const col = geo.attributes.color;
    expect(col.count).toBe(pos.count);
    const luma = (i) => 0.2126 * col.getX(i) + 0.7152 * col.getY(i) + 0.0722 * col.getZ(i);
    let maxSand = 0;
    let sumVegG = 0;
    let sumVegR = 0;
    let nVeg = 0;
    let maxSea = 0;
    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i) - 1;                    // 存储高度 → 世界高度
      for (let k = 0; k < 3; k++) {
        const v = k === 0 ? col.getX(i) : k === 1 ? col.getY(i) : col.getZ(i);
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
      if (y > 0.8 && y < 2.4) maxSand = Math.max(maxSand, luma(i));
      if (y > 4) { sumVegG += col.getY(i); sumVegR += col.getX(i); nVeg++; }
      if (y < -3) maxSea = Math.max(maxSea, luma(i));
    }
    expect(maxSand).toBeGreaterThan(0.3);
    expect(maxSea).toBeLessThan(maxSand);           // 水下比沙滩暗
    expect(nVeg).toBeGreaterThan(100);
    expect(sumVegG / nVeg).toBeGreaterThan(sumVegR / nVeg);   // 植被偏绿
  });

  it('has upward-facing normals everywhere', () => {
    const n = geo.attributes.normal;
    for (let i = 0; i < n.count; i += 7) expect(n.getY(i)).toBeGreaterThan(0.3);
  });
});

describe('Terrain.buildHeightTexture', () => {
  const terrain = new Terrain(new THREE.Scene(), 7, ISLANDS);
  const tex = terrain.buildHeightTexture();

  it('is a single-channel half-float map matching the CPU heights', () => {
    expect(tex.isDataTexture).toBe(true);
    expect(tex.image.width).toBe(N);
    expect(tex.image.height).toBe(N);
    expect(tex.image.data).toBeInstanceOf(Uint16Array);
    expect(tex.format).toBe(THREE.RedFormat);
    expect(tex.type).toBe(THREE.HalfFloatType);
    // 每行 257 × 2 字节不是 4 的倍数：必须按 1 字节对齐，否则 GPU 逐行错位
    expect(tex.unpackAlignment).toBe(1);
    expect(tex.minFilter).toBe(THREE.LinearFilter);
    expect(tex.wrapS).toBe(THREE.ClampToEdgeWrapping);

    const step = terrain.mapSize / (N - 1);
    for (const [i, j] of [[0, 0], [256, 256], [128, 64], [200, 30], [64, 200], [128, 128]]) {
      const x = -terrain.mapSize / 2 + i * step;
      const z = -terrain.mapSize / 2 + j * step;
      const stored = fromHalf(tex.image.data[j * N + i]);
      expect(stored).toBeCloseTo(terrain.getHeightAt(x, z), 1);     // 半精度约 3 位有效数字
    }
  });

  it('stores the world height (sea floor ≈ -10, island tops above 0)', () => {
    const d = tex.image.data;
    expect(fromHalf(d[0])).toBeLessThan(-9);
    const step = terrain.mapSize / (N - 1);
    for (const isl of ISLANDS) {
      const i = Math.round((isl.x + terrain.mapSize / 2) / step);
      const j = Math.round((isl.z + terrain.mapSize / 2) / step);
      expect(fromHalf(d[j * N + i])).toBeGreaterThan(isl.height * 0.3);
    }
  });
});

describe('Terrain trees', () => {
  const scene = new THREE.Scene();
  const terrain = new Terrain(scene, 7, ISLANDS);

  it('are instanced per island, registered on the scene, and excluded from the reflection', () => {
    expect(terrain.treeMeshes.length).toBeGreaterThanOrEqual(1);
    expect(terrain.treeMeshes.length).toBeLessThanOrEqual(ISLANDS.length);
    let total = 0;
    const m = new THREE.Matrix4();
    const p = new THREE.Vector3();
    const q = new THREE.Quaternion();
    const s = new THREE.Vector3();
    for (const mesh of terrain.treeMeshes) {
      expect(mesh.isInstancedMesh).toBe(true);
      expect(scene.children).toContain(mesh);
      expect(mesh.userData.noReflect).toBe(true);
      expect(mesh.castShadow).toBe(false);
      expect(mesh.boundingSphere).not.toBeNull();           // 整岛剔除靠它
      expect(mesh.geometry.attributes.position.count).toBeLessThanOrEqual(8);
      expect(mesh.instanceColor).not.toBeNull();
      for (let i = 0; i < mesh.count; i++) {
        mesh.getMatrixAt(i, m);
        m.decompose(p, q, s);
        // 树种在陆地上，树根贴着地面；树冠是实景尺寸（几米到十几米高）
        const ground = terrain.getHeightAt(p.x, p.z);
        expect(ground).toBeGreaterThan(0);
        expect(Math.abs(p.y - ground)).toBeLessThan(0.05);
        expect(s.y).toBeGreaterThan(4);
        expect(s.y).toBeLessThan(25);
        expect(s.x).toBeGreaterThan(1);
        expect(s.x).toBeLessThan(8);
      }
      total += mesh.count;
    }
    expect(total).toBeGreaterThan(500);
    expect(total).toBeLessThanOrEqual(48000);
  });

  it('cover a meaningful share of each island with trees', () => {
    const counts = terrain.treeMeshes.map((t) => t.count);
    for (const c of counts) expect(c).toBeGreaterThan(200);
  });
});

describe('Terrain.destroy', () => {
  it('removes the mesh and every tree from the scene and can be called twice', () => {
    const scene = new THREE.Scene();
    const terrain = new Terrain(scene, 7, ISLANDS);
    const meshes = scene.children.length;
    expect(meshes).toBeGreaterThan(2);
    terrain.destroy();
    expect(scene.children).toHaveLength(0);
    expect(terrain.mesh).toBeNull();
    expect(terrain.treeMeshes).toHaveLength(0);
    expect(terrain._treeGeo).toBeNull();
    expect(terrain._treeMat).toBeNull();
    expect(() => terrain.destroy()).not.toThrow();
    // 高度数据仍在：销毁后仍可查询
    expect(terrain.getHeightAt(ISLANDS[0].x, ISLANDS[0].z)).toBeGreaterThan(0);
  });
});
