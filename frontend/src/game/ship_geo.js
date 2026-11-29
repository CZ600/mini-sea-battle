import * as THREE from 'three';

// 舰船建模的几何工具箱。
//
// 舰船由大量小零件组成：栏杆立柱、系缆桩、舱盖、吊艇架…… 如果每个零件
// 都是一个 Mesh，一艘船就是上百次绘制，十几艘船同屏时 CPU 提交开销会
// 压垮核显。所以这里的思路是：
//   - loft()：把"一串截面沿轴线放样"做成通用工具，炮塔炮室、烟囱、舰桥、
//     舰岛、小艇、潜艇舰体都由它生成，支持硬边（棱角分明的装甲板）；
//   - GeoBatch：把同一材质的所有静态零件合并成一个网格（按材质分批）；
//   - 会动的炮塔/炮管另走实例化（见 ship_model.js）。

// ── 截面轮廓 ─────────────────────────────────────────────────────────────

// 倒角矩形：底边在 y0，左右居中于 x0。逆时针，从左下角开始。
// 倒角让装甲板 / 舱室在掠射光下有一条亮边，比纯长方体自然得多。
export function chamferRect(w, h, c = 0, x0 = 0, y0 = 0) {
  const hw = w / 2;
  const hh = h / 2;
  const k = Math.max(0, Math.min(c, hw * 0.9, hh * 0.9));
  const cx = x0;
  const cy = y0 + hh;
  return [
    [cx - hw + k, cy - hh], [cx + hw - k, cy - hh], [cx + hw, cy - hh + k], [cx + hw, cy + hh - k],
    [cx + hw - k, cy + hh], [cx - hw + k, cy + hh], [cx - hw, cy + hh - k], [cx - hw, cy - hh + k],
  ];
}

// 矩形轮廓（无倒角）。
export function rect(w, h, x0 = 0, y0 = 0) {
  const hw = w / 2;
  return [[x0 - hw, y0], [x0 + hw, y0], [x0 + hw, y0 + h], [x0 - hw, y0 + h]];
}

// 椭圆 / 圆：中心 (x0, y0)。
export function ellipse(rx, ry, seg = 16, x0 = 0, y0 = 0) {
  const pts = [];
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    pts.push([x0 + Math.cos(a) * rx, y0 + Math.sin(a) * ry]);
  }
  return pts;
}

// 超椭圆：n=2 是椭圆，n 越大越方。潜艇耐压舰体（顶部略平）用它。
export function superEllipse(rx, ry, n, seg = 20, x0 = 0, y0 = 0) {
  const pts = [];
  for (let i = 0; i < seg; i++) {
    const a = (i / seg) * Math.PI * 2;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    pts.push([x0 + Math.sign(ca) * Math.abs(ca) ** (2 / n) * rx, y0 + Math.sign(sa) * Math.abs(sa) ** (2 / n) * ry]);
  }
  return pts;
}

// 对轮廓做线性变形（缩放 / 平移 / 收分）。
export function xform(pts, sx = 1, sy = 1, dx = 0, dy = 0) {
  return pts.map(([x, y]) => [x * sx + dx, y * sy + dy]);
}

// ── 放样 ─────────────────────────────────────────────────────────────────

// 把一串截面沿 z 轴放样成闭合网格。
//   stations: [{ z, pts: [[x, y], ...] }, ...]，各截面的点数必须相同，逆时针。
//   hard:     哪些轮廓点是硬边 —— 'all'（全部，例如装甲盒）、点序号数组、
//             或 (i) => boolean。硬边两侧的顶点不共享，着色时棱角分明；
//             其余点平滑着色（圆筒、船体侧面）。
//   capStart / capEnd: 两端是否封盖。
//   uvScale: 贴图坐标按"米 × uvScale"生成 —— 所有零件共享世界尺度的贴图。
export function loft(stations, { hard = null, capStart = false, capEnd = false, uvScale = 1 } = {}) {
  const n = stations[0].pts.length;
  const pos = [];
  const uv = [];
  const idx = [];

  for (const st of stations) {
    // u 取轮廓累计弧长：贴图沿轮廓连续包裹（烟囱、炮管）。
    let acc = 0;
    const arcs = [0];
    for (let i = 1; i <= n; i++) {
      const a = st.pts[i - 1];
      const b = st.pts[i % n];
      acc += Math.hypot(b[0] - a[0], b[1] - a[1]);
      arcs.push(acc);
    }
    for (let i = 0; i < n; i++) {
      const [x, y] = st.pts[i];
      // 每个点两个槽位：smooth 的点只用"起点"槽，硬边的点两侧各占一个。
      pos.push(x, y, st.z, x, y, st.z);
      uv.push(arcs[i] * uvScale, st.z * uvScale, arcs[i] * uvScale, st.z * uvScale);
    }
  }

  const isHard = typeof hard === 'function' ? hard
    : Array.isArray(hard) ? (i) => hard.includes(i)
      : hard === 'all' ? () => true : () => false;
  const vi = (s, i, side) => (s * n + i) * 2 + (isHard(i) ? side : 0);

  for (let s = 0; s < stations.length - 1; s++) {
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const a = vi(s, i, 0);
      const b = vi(s, j, 1);
      const c = vi(s + 1, j, 1);
      const d = vi(s + 1, i, 0);
      idx.push(a, b, c, a, c, d);
    }
  }

  // 端盖：轮廓按扇形三角化（本文件里的轮廓都是凸的）。
  const cap = (s, front) => {
    const st = stations[s];
    const base = pos.length / 3;
    let area2 = 0;
    for (let i = 0; i < n; i++) {
      const [x, y] = st.pts[i];
      const [nx, ny] = st.pts[(i + 1) % n];
      area2 += x * ny - nx * y;
      pos.push(x, y, st.z);
      uv.push(x * uvScale, y * uvScale);
    }
    const ccw = area2 > 0;
    for (let i = 1; i < n - 1; i++) {
      if (ccw === front) idx.push(base, base + i, base + i + 1);
      else idx.push(base, base + i + 1, base + i);
    }
  };
  if (capStart) cap(0, false);
  if (capEnd) cap(stations.length - 1, true);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();

  // 平滑点的法线改取轮廓在该点的二维外法线。computeVertexNormals 按三角形
  // 的面积加权，而四边形斜切成两个三角形之后左右两侧并不对称（一侧多出一
  // 个三角形），圆筒的法线会整体偏向一边，着色时高光歪斜。
  const nAttr = geo.attributes.normal;
  for (let s = 0; s < stations.length; s++) {
    const pts = stations[s].pts;
    for (let i = 0; i < n; i++) {
      if (isHard(i)) continue;
      const a = pts[(i + n - 1) % n];
      const b = pts[(i + 1) % n];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (len < 1e-9) continue;
      // 逆时针轮廓：切向量顺时针转 90° 指向外
      nAttr.setXYZ((s * n + i) * 2, (b[1] - a[1]) / len, -(b[0] - a[0]) / len, 0);
    }
  }
  return geo;
}

// 带倒角的长方体（棱边是硬边）：舱室、炮室底座、平台。
export function chamferBox(w, h, d, c = 0) {
  const p = chamferRect(w, h, c, 0, -h / 2);
  return loft([{ z: -d / 2, pts: p }, { z: d / 2, pts: p }], { hard: 'all', capStart: true, capEnd: true });
}

// 沿 z 轴收分 / 倾斜的棱柱体：前后两个尺寸不同的倒角矩形。
export function taperedBox(w0, h0, w1, h1, d, { c = 0, z0 = -d / 2, shift0 = 0, shift1 = 0 } = {}) {
  // 轮廓都用"底边 y=0、居中"定义，再各自平移，保证点是逐对应的。
  const p0 = chamferRect(w0, h0, c, shift0, -h0 / 2);
  const p1 = chamferRect(w1, h1, c, shift1, -h1 / 2);
  return loft([{ z: z0, pts: p0 }, { z: z0 + d, pts: p1 }], { hard: 'all', capStart: true, capEnd: true });
}

// 圆角长方体截面（平滑边）：烟囱、鱼雷发射管。
export function roundedRect(w, h, r, seg = 3) {
  r = Math.min(r, w / 2, h / 2);
  const hw = w / 2 - r;
  const hh = h / 2 - r;
  const pts = [];
  const corners = [[hw, hh, 0], [-hw, hh, Math.PI / 2], [-hw, -hh, Math.PI], [hw, -hh, Math.PI * 1.5]];
  for (const [cx, cy, a0] of corners) {
    for (let i = 0; i <= seg; i++) {
      const a = a0 + (i / seg) * Math.PI / 2;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
  }
  return pts;
}

// ── 几何合并 ─────────────────────────────────────────────────────────────

const _nm = new THREE.Matrix3();
const _v = new THREE.Vector3();
const _n = new THREE.Vector3();

// 把同一材质的多个几何合并成一个。
export class GeoBatch {
  constructor() {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.idx = [];
    this.col = null;
    this.count = 0;
  }

  // uv: 'keep' 保留原贴图坐标（× uvScale）；'box' 按法线朝向做盒式投影
  //（每个面用它相切的那两个世界轴），让平板 / 舱室的贴图保持世界尺度。
  // color: [r, g, b] 可选，给这块几何写顶点色（线性；>1 的值是 HDR 发光，
  // 例如航行灯）。只要有一块几何带颜色，整批都带顶点色属性。
  add(geometry, matrix = null, { uv = 'keep', uvScale = 1, color = null } = {}) {
    let geo = geometry;
    if (!geo.index) {
      const count = geo.attributes.position.count;
      const seq = new Uint32Array(count);
      for (let i = 0; i < count; i++) seq[i] = i;
      geo.setIndex(new THREE.BufferAttribute(seq, 1));
    }
    if (!geo.attributes.normal) geo.computeVertexNormals();
    const p = geo.attributes.position;
    const nAttr = geo.attributes.normal;
    const uvAttr = geo.attributes.uv;
    if (matrix) _nm.getNormalMatrix(matrix);
    if (color && !this.col) {
      this.col = new Array(this.count * 3).fill(1);
    }
    const base = this.count;
    for (let i = 0; i < p.count; i++) {
      _v.fromBufferAttribute(p, i);
      _n.fromBufferAttribute(nAttr, i);
      if (matrix) {
        _v.applyMatrix4(matrix);
        _n.applyMatrix3(_nm).normalize();
      }
      this.pos.push(_v.x, _v.y, _v.z);
      this.nor.push(_n.x, _n.y, _n.z);
      let u = 0;
      let v = 0;
      if (uv === 'box') {
        const ax = Math.abs(_n.x);
        const ay = Math.abs(_n.y);
        const az = Math.abs(_n.z);
        if (ay >= ax && ay >= az) { u = _v.x; v = _v.z; } else if (ax >= az) { u = _v.z; v = _v.y; } else { u = _v.x; v = _v.y; }
      } else if (uvAttr) {
        u = uvAttr.getX(i);
        v = uvAttr.getY(i);
      }
      this.uv.push(u * uvScale, v * uvScale);
      if (this.col) {
        if (color) this.col.push(color[0], color[1], color[2]);
        else this.col.push(1, 1, 1);
      }
    }
    const index = geo.index.array;
    for (let i = 0; i < index.length; i++) this.idx.push(base + index[i]);
    this.count += p.count;
    return this;
  }

  // 两点之间的圆管（栏杆立柱、桅杆、吊艇架、系缆桩……）。
  tube(ax, ay, az, bx, by, bz, r, seg = 6, r2 = r) {
    const dx = bx - ax;
    const dy = by - ay;
    const dz = bz - az;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-5) return this;
    const geo = new THREE.CylinderGeometry(r, r2, len, seg, 1);
    const m = new THREE.Matrix4();
    _v.set(dx / len, dy / len, dz / len);
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), _v);
    m.compose(new THREE.Vector3((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), q, new THREE.Vector3(1, 1, 1));
    return this.add(geo, m);
  }

  // 放置一个几何：位置 + 旋转（ry 绕竖轴、rx / rz 为弧度）+ 缩放。
  place(geometry, x, y, z, { ry = 0, rx = 0, rz = 0, sx = 1, sy = 1, sz = 1, uv = 'keep', uvScale = 1, color = null } = {}) {
    const m = new THREE.Matrix4();
    m.compose(
      new THREE.Vector3(x, y, z),
      new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ')),
      new THREE.Vector3(sx, sy, sz),
    );
    return this.add(geometry, m, { uv, uvScale, color });
  }

  get empty() { return this.count === 0; }

  build() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (this.col) geo.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geo.setIndex(this.idx);
    geo.computeBoundingSphere();
    return geo;
  }
}

// ── 栏杆 ─────────────────────────────────────────────────────────────────

// 沿折线铺栏杆：按 spacing 立柱，再在 heights 指定的几道高度拉横杆。
// path: [[x, y, z], ...]（船体局部坐标，y 是甲板高度）。
export function addRailing(batch, path, { spacing = 1.6, heights = [0.5, 1.0], r = 0.035 } = {}) {
  const samples = [];
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const steps = Math.max(1, Math.round(len / spacing));
    for (let s = 0; s < steps; s++) {
      const t = s / steps;
      samples.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
    }
  }
  samples.push(path[path.length - 1]);
  if (samples.length < 2) return;
  for (let i = 0; i < samples.length; i++) {
    const [x, y, z] = samples[i];
    const top = Math.max(...heights);
    batch.tube(x, y, z, x, y + top, z, r, 4);
    if (i > 0) {
      const [px, py, pz] = samples[i - 1];
      for (const h of heights) {
        batch.tube(px, py + h, pz, x, y + h, z, r * 0.8, 4);
      }
    }
  }
}

// ── 旋转体 ───────────────────────────────────────────────────────────────

// profile: [[半径, 高度], ...]，绕 y 轴旋转。炮管、探照灯、通气管、螺旋桨桨毂。
export function lathe(profile, seg = 12) {
  const pts = profile.map(([r, y]) => new THREE.Vector2(Math.max(r, 1e-4), y));
  return new THREE.LatheGeometry(pts, seg);
}

// 朝 +z 方向的炮管：把旋转体从 y 轴转到 z 轴。
export function latheForward(profile, seg = 12) {
  const geo = lathe(profile, seg);
  geo.rotateX(Math.PI / 2);
  return geo;
}
