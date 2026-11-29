import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  chamferRect, rect, ellipse, superEllipse, xform,
  loft, chamferBox, taperedBox, roundedRect,
  GeoBatch, addRailing, lathe, latheForward,
} from '../src/game/ship_geo.js';

// 建模工具箱的几何契约：轮廓的朝向与范围、放样的顶点 / 索引结构与外法线、
// 合并批次的索引偏移、栏杆与旋转体的尺寸。

const signedArea = (pts) => pts.reduce((s, [x, y], i) => {
  const [nx, ny] = pts[(i + 1) % pts.length];
  return s + x * ny - nx * y;
}, 0) / 2;

function triangleOutward(geo, centre) {
  // 每个三角形的几何法线（按逆时针绕序）与"三角形重心 → 外部"同向
  const p = geo.attributes.position;
  const idx = geo.index.array;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const n = new THREE.Vector3();
  const mid = new THREE.Vector3();
  for (let i = 0; i < idx.length; i += 3) {
    a.fromBufferAttribute(p, idx[i]);
    b.fromBufferAttribute(p, idx[i + 1]);
    c.fromBufferAttribute(p, idx[i + 2]);
    n.copy(b).sub(a).cross(c.clone().sub(a));
    mid.copy(a).add(b).add(c).multiplyScalar(1 / 3);
    if (n.lengthSq() < 1e-12) continue;    // 退化三角形（例如龙骨处的零宽面）
    if (n.clone().normalize().dot(mid.clone().sub(centre).normalize()) < 0.05) return false;
  }
  return true;
}

describe('profiles', () => {
  it('chamferRect is counter-clockwise, inside its box, and clamps the chamfer', () => {
    const pts = chamferRect(6, 4, 0.5, 2, 1);
    expect(pts).toHaveLength(8);
    expect(signedArea(pts)).toBeGreaterThan(0);
    for (const [x, y] of pts) {
      expect(x).toBeGreaterThanOrEqual(2 - 3 - 1e-9);
      expect(x).toBeLessThanOrEqual(2 + 3 + 1e-9);
      expect(y).toBeGreaterThanOrEqual(1 - 1e-9);
      expect(y).toBeLessThanOrEqual(5 + 1e-9);
    }
    // 倒角大到超过半边时被截住，轮廓仍是合法的凸多边形
    const big = chamferRect(2, 2, 5, 0, 0);
    expect(signedArea(big)).toBeGreaterThan(0);
    for (const [x, y] of big) {
      expect(Math.abs(x)).toBeLessThanOrEqual(1 + 1e-9);
      expect(y).toBeGreaterThanOrEqual(-1e-9);
      expect(y).toBeLessThanOrEqual(2 + 1e-9);
    }
  });

  it('rect / ellipse / superEllipse are centred, closed and counter-clockwise', () => {
    for (const pts of [rect(4, 2, 0, 0), ellipse(3, 2, 16, 1, 1), superEllipse(3, 2, 4, 20, 0, 0)]) {
      expect(signedArea(pts)).toBeGreaterThan(0);
    }
    const e = ellipse(3, 2, 64, 0, 0);
    for (const [x, y] of e) expect((x * x) / 9 + (y * y) / 4).toBeCloseTo(1, 5);
    // 超椭圆 n=2 就是椭圆；n 越大越方（同角度下半径更大）
    const soft = superEllipse(1, 1, 2, 8);
    const boxy = superEllipse(1, 1, 6, 8);
    expect(Math.hypot(...boxy[1])).toBeGreaterThan(Math.hypot(...soft[1]));
  });

  it('xform scales and translates every point', () => {
    const out = xform([[1, 2], [3, 4]], 2, 0.5, 10, -1);
    expect(out).toEqual([[12, 0], [16, 1]]);
  });
});

describe('loft', () => {
  const stations = [
    { z: -2, pts: rect(4, 2, 0, -1) },
    { z: 0, pts: rect(4, 2, 0, -1) },
    { z: 2, pts: rect(4, 2, 0, -1) },
  ];

  it('allocates two vertex slots per profile point and one quad strip between stations', () => {
    const geo = loft(stations);
    expect(geo.attributes.position.count).toBe(3 * 4 * 2);
    expect(geo.index.count).toBe(2 * 4 * 6);
    expect(geo.attributes.uv.count).toBe(geo.attributes.position.count);
  });

  it('shares vertices on smooth edges and splits them on hard edges', () => {
    const used = (geo) => new Set(geo.index.array).size;
    expect(used(loft(stations))).toBe(3 * 4);          // 平滑：每个点只用"起点"槽
    expect(used(loft(stations, { hard: 'all' }))).toBe(3 * 4 * 2);
    expect(used(loft(stations, { hard: [0, 2] }))).toBe(3 * 4 + 3 * 2);
  });

  it('adds a triangle fan per closed end (n - 2 triangles for an n-gon)', () => {
    const open = loft(stations);
    const both = loft(stations, { capStart: true, capEnd: true });
    expect(both.attributes.position.count).toBe(open.attributes.position.count + 2 * 4);
    expect(both.index.count).toBe(open.index.count + 2 * 3 * 2);
    expect(loft(stations, { capStart: true }).index.count).toBe(open.index.count + 3 * 2);
  });

  it('winds every face outward (the prism is visible from outside with FrontSide)', () => {
    expect(triangleOutward(loft(stations, { hard: 'all', capStart: true, capEnd: true }), new THREE.Vector3(0, 0, 0))).toBe(true);
    expect(triangleOutward(chamferBox(4, 2, 6, 0.3), new THREE.Vector3(0, 0, 0))).toBe(true);
    expect(triangleOutward(taperedBox(4, 2, 2.5, 1.5, 5, { c: 0.2 }), new THREE.Vector3(0, 0, 0))).toBe(true);
    const tube = loft([{ z: 0, pts: roundedRect(2, 1, 0.3) }, { z: 3, pts: roundedRect(2, 1, 0.3) }], { capStart: true, capEnd: true });
    expect(triangleOutward(tube, new THREE.Vector3(0, 0, 1.5))).toBe(true);
  });

  it('gives hard-edged lofts flat face normals (sharp armour plates)', () => {
    const geo = loft(stations, { hard: 'all', capStart: true, capEnd: true });
    const n = geo.attributes.normal;
    for (let i = 0; i < n.count; i++) {
      const x = Math.abs(n.getX(i));
      const y = Math.abs(n.getY(i));
      const z = Math.abs(n.getZ(i));
      expect(x + y + z).toBeCloseTo(1, 5);          // 轴对齐的面法线
    }
  });

  it('smooths normals around curved profiles (round funnels and barrels)', () => {
    const geo = loft([{ z: 0, pts: ellipse(1, 1, 16) }, { z: 2, pts: ellipse(1, 1, 16) }]);
    const n = geo.attributes.normal;
    const pos = geo.attributes.position;
    // 只看索引真正用到的顶点（平滑轮廓的第二个槽位是空着的）
    for (const i of new Set(geo.index.array)) {
      // 圆柱侧面：法线从轴线指向顶点
      const radial = new THREE.Vector3(pos.getX(i), pos.getY(i), 0).normalize();
      expect(new THREE.Vector3(n.getX(i), n.getY(i), n.getZ(i)).dot(radial)).toBeCloseTo(1, 4);
    }
  });
});

describe('GeoBatch', () => {
  const box = (s) => new THREE.BoxGeometry(s, s, s);

  it('merges geometries with correct index offsets and consistent attributes', () => {
    const batch = new GeoBatch();
    expect(batch.empty).toBe(true);
    batch.add(box(1));
    batch.add(box(2));
    const geo = batch.build();
    const count = geo.attributes.position.count;
    expect(count).toBe(48);
    expect(batch.count).toBe(count);
    expect(geo.attributes.normal.count).toBe(count);
    expect(geo.attributes.uv.count).toBe(count);
    expect(geo.attributes.color).toBeUndefined();
    const max = Math.max(...geo.index.array);
    expect(max).toBe(count - 1);
    expect(geo.boundingSphere).not.toBeNull();
  });

  it('offsets the second piece when it is placed elsewhere', () => {
    const batch = new GeoBatch();
    batch.place(box(1), -10, 0, 0);
    batch.place(box(1), 10, 0, 0);
    const geo = batch.build();
    geo.computeBoundingBox();
    expect(geo.boundingBox.min.x).toBeCloseTo(-10.5, 5);
    expect(geo.boundingBox.max.x).toBeCloseTo(10.5, 5);
    // 左边那块的所有顶点都在左半边：第二批的顶点没有被写成第一批的
    const p = geo.attributes.position;
    for (let i = 0; i < 24; i++) expect(p.getX(i)).toBeLessThan(0);
    for (let i = 24; i < 48; i++) expect(p.getX(i)).toBeGreaterThan(0);
  });

  it('scales, rotates and transforms normals with the geometry', () => {
    const batch = new GeoBatch();
    batch.place(box(1), 0, 5, 0, { sy: 3, ry: Math.PI / 4 });
    const geo = batch.build();
    geo.computeBoundingBox();
    expect(geo.boundingBox.max.y - geo.boundingBox.min.y).toBeCloseTo(3, 5);
    // 绕 y 转 45°：x / z 方向的跨度变为 √2
    expect(geo.boundingBox.max.x - geo.boundingBox.min.x).toBeCloseTo(Math.SQRT2, 4);
    const n = geo.attributes.normal;
    for (let i = 0; i < n.count; i++) expect(Math.hypot(n.getX(i), n.getY(i), n.getZ(i))).toBeCloseTo(1, 5);
  });

  it('adds a colour attribute as soon as one piece carries a colour', () => {
    const batch = new GeoBatch();
    batch.add(box(1), null, { color: [2, 0.2, 0.1] });    // HDR 航行灯
    batch.add(box(1));
    const geo = batch.build();
    const c = geo.attributes.color;
    expect(c.count).toBe(48);
    expect(c.getX(0)).toBeCloseTo(2, 5);              // HDR 航行灯：亮度可以大于 1
    expect(c.getY(0)).toBeCloseTo(0.2, 5);
    expect(c.getZ(0)).toBeCloseTo(0.1, 5);
    expect([c.getX(24), c.getY(24), c.getZ(24)]).toEqual([1, 1, 1]);    // 没指定颜色的块是白
  });

  it('builds tubes between two points', () => {
    const batch = new GeoBatch();
    batch.tube(0, 0, 0, 0, 10, 0, 0.5, 8);           // 竖管：两端的盖面是水平的
    batch.tube(0, 10, 0, 6, 10, 0, 0.5, 8, 0.25);    // 横管，越到末端越细
    const geo = batch.build();
    geo.computeBoundingBox();
    expect(geo.boundingBox.min.y).toBeCloseTo(0, 5);
    expect(geo.boundingBox.max.y).toBeCloseTo(10.5, 5);      // 横管的半径
    expect(geo.boundingBox.max.x).toBeGreaterThanOrEqual(6 - 1e-6);
    expect(geo.boundingBox.max.x).toBeLessThan(6.01);        // 末端盖面是平的
    const before = batch.count;
    expect(before).toBeGreaterThan(0);
    batch.tube(1, 1, 1, 1, 1, 1, 0.5);                        // 长度为 0：忽略
    expect(batch.count).toBe(before);
  });
});

describe('addRailing', () => {
  it('places posts along the path at the given spacing with rails on top', () => {
    const batch = new GeoBatch();
    addRailing(batch, [[0, 2, 0], [16, 2, 0], [16, 2, 8]], { spacing: 1.6, heights: [0.5, 1.0], r: 0.03 });
    const geo = batch.build();
    geo.computeBoundingBox();
    expect(geo.boundingBox.min.x).toBeLessThan(0.1);
    expect(geo.boundingBox.max.x).toBeGreaterThan(15.9);
    expect(geo.boundingBox.max.z).toBeGreaterThan(7.9);
    expect(geo.boundingBox.min.y).toBeCloseTo(2, 1);
    expect(geo.boundingBox.max.y).toBeCloseTo(3, 1);          // 甲板 + 最高一道横杆
    // 第一段 16m：10 个间隔；第二段 8m：5 个间隔；转角处的立柱不重复，末尾补上终点
    const posts = 10 + 5 + 1;
    const railSegments = (10 + 5) * 2;
    const perTube = new THREE.CylinderGeometry(1, 1, 1, 4, 1).attributes.position.count;
    expect(batch.count).toBe((posts + railSegments) * perTube);
  });

  it('does nothing for a degenerate path', () => {
    const batch = new GeoBatch();
    addRailing(batch, [[0, 0, 0]]);
    expect(batch.empty).toBe(true);
  });
});

describe('lathe', () => {
  it('revolves a profile around +y and can point it forward along +z', () => {
    const up = lathe([[0.2, 0], [0.1, 4]], 12);
    up.computeBoundingBox();
    expect(up.boundingBox.min.y).toBeCloseTo(0, 5);
    expect(up.boundingBox.max.y).toBeCloseTo(4, 5);
    expect(up.boundingBox.max.x).toBeCloseTo(0.2, 5);
    const fwd = latheForward([[0.2, 0], [0.1, 4]], 12);
    fwd.computeBoundingBox();
    expect(fwd.boundingBox.min.z).toBeCloseTo(0, 5);
    expect(fwd.boundingBox.max.z).toBeCloseTo(4, 5);
    expect(fwd.boundingBox.max.y).toBeCloseTo(0.2, 5);
    expect(fwd.boundingBox.max.x).toBeCloseTo(0.2, 5);
  });

  it('lifts a zero radius to a tiny positive value so the surface never degenerates', () => {
    const cone = latheForward([[0, 0], [0.3, 0], [0.05, 3]], 10);
    cone.computeBoundingBox();
    expect(cone.attributes.position.count).toBeGreaterThan(10);
    expect(cone.index.count).toBeGreaterThan(10);
    expect(cone.boundingBox.max.z).toBeCloseTo(3, 5);
  });
});
