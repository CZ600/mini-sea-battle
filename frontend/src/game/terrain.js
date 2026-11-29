import * as THREE from 'three';
import { PerlinNoise } from './noise.js';
import { applyEnvironmentShading } from './scene.js';

const MAP_SIZE = 10000;
const SEGMENTS = 256;

// 岛架：岛屿边缘向外到这个倍数半径的范围内，海床从岸边缓降到外海深度。
// 浅水区的水色、拍岸浪（见 water.js）都落在这条带里。不能太宽：浅水是
// 半透明的，带太宽会让岛边一整片海水被海底的沙色冲淡。
const SHELF_OUTER = 1.35;
const SEA_FLOOR = -9;        // 外海海床（存放在 heights 里的值；世界 y 再减 1）
const SHORE_FLOOR = -0.4;    // 岸边的海床

function seededRandom(seed) {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return (s - 1) / 2147483646;
  };
}

// float32 → float16 位模式（高度贴图用 R16F，线性过滤在 WebGL2 里是核心功能）。
function toHalf(v) {
  const f = new Float32Array(1);
  const u = new Uint32Array(f.buffer);
  f[0] = v;
  const x = u[0];
  const sign = (x >> 16) & 0x8000;
  let exp = (x >> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00;
  exp = exp - 127 + 15;
  if (exp >= 0x1f) return sign | 0x7c00;
  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = (mant | 0x800000) >> (1 - exp);
    return sign | (mant >> 13);
  }
  return sign | (exp << 10) | (mant >> 13);
}

let _detailTex = null;
// 地表细节贴图（可平铺的灰度颗粒）：打散大面积纯色的"塑料感"，近看有土石颗粒。
function getDetailTexture() {
  if (_detailTex) return _detailTex;
  const N = 256;
  const noise = new PerlinNoise(777);
  const data = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      // 用周期化的方式采样：把平铺坐标绕到环面上，保证四边无缝
      const a = (x / N) * Math.PI * 2;
      const b = (y / N) * Math.PI * 2;
      const n = noise.fbm(Math.cos(a) * 6 + 11, Math.sin(a) * 6 + Math.cos(b) * 6, 3)
        * 0.5 + noise.fbm(Math.sin(b) * 14 + 3, Math.cos(a) * 14 + Math.sin(b) * 14, 2) * 0.5;
      const v = Math.max(0, Math.min(255, Math.round(226 + n * 34)));
      const o = (y * N + x) * 4;
      data[o] = v; data[o + 1] = v; data[o + 2] = v; data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, N, N, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.needsUpdate = true;
  _detailTex = tex;
  return tex;
}

export class Terrain {
  constructor(scene, terrainSeed, islands) {
    this.scene = scene;
    this.mapSize = MAP_SIZE;
    this.noise = new PerlinNoise(123);
    this.heights = new Float32Array((SEGMENTS + 1) * (SEGMENTS + 1));

    const geo = new THREE.PlaneGeometry(MAP_SIZE, MAP_SIZE, SEGMENTS, SEGMENTS);
    geo.rotateX(-Math.PI / 2);

    const positions = geo.attributes.position.array;

    if (islands && islands.length > 0) {
      this.islandCenters = islands.map(i => ({
        x: i.x, z: i.z, radius: i.radius, height: i.height,
      }));
    } else {
      const rng = terrainSeed ? seededRandom(terrainSeed) : Math.random;
      this.islandCenters = [];
      // 山体密度比原来增加 100%（5 -> 10）
      for (let i = 0; i < 10; i++) {
        // 最高高度提升至原来的 300%（最大值 60 -> 180）
        const height = 20 + rng() * 180;
        // 底座面积随高度放大：高山配更宽的底座，避免尖塔感
        // 矮山(height≈20):  约 350~550；高山(height≈200): 约 800~1000
        const radius = 300 + (height / 200) * 500 + rng() * 200;
        this.islandCenters.push({
          x: (rng() - 0.5) * MAP_SIZE * 0.7,
          z: (rng() - 0.5) * MAP_SIZE * 0.7,
          radius,
          height,
        });
      }
    }

    for (let i = 0; i < positions.length; i += 3) {
      const x = positions[i];
      const z = positions[i + 2];

      // 地面原始高度：海床噪声（-6~0）+ 各岛屿的抛物面隆起。
      let ground = this.noise.fbm(x * 0.0003, z * 0.0003, 4) * 3 - 3;
      // 岛架因子：0 = 外海，1 = 岸边
      let shelf = 0;
      for (const island of this.islandCenters) {
        const dx = x - island.x;
        const dz = z - island.z;
        const dist = Math.sqrt(dx * dx + dz * dz);
        if (dist < island.radius) {
          const factor = 1 - (dist / island.radius);
          // 山体不是规则的圆锥：叠一层山脊状的起伏（每座岛各不相同），
          // 峰顶被拉成山脊、坡面上出现沟谷，岸线也随之变得曲折。
          const ridge = this.noise.fbm((x - island.x) * 0.0045 + island.x * 0.017, (z - island.z) * 0.0045 + island.z * 0.013, 3);
          ground += island.height * Math.pow(factor, 1.6) * (0.62 + 0.76 * (ridge * 0.5 + 0.5));
        }
        const f = dist / island.radius;
        if (f < SHELF_OUTER) {
          const t = (f - 1) / (SHELF_OUTER - 1);
          const s = 1 - t * t * (3 - 2 * t);
          if (s > shelf) shelf = s;
        }
      }

      // 岸线过渡：ground 从 -3 升到 0.5 的过程中，海床剖面平滑并入
      // "+2 米的滩台"，水线处不再是一堵 6 米高的坎。水下完全是海床剖面
      //（远处 -9m，岸边 -0.4m），不受海床噪声起伏的影响。
      const beachT = Math.max(0, Math.min(1, (ground + 3) / 3.5));
      const beach = beachT * beachT * (3 - 2 * beachT);
      const seabed = SHORE_FLOOR - (1 - shelf) * (SHORE_FLOOR - SEA_FLOOR);
      const h = seabed * (1 - beach) + (ground + 2) * beach;
      positions[i + 1] = h;
      this.heights[i / 3] = h;
    }

    geo.computeVertexNormals();

    // 顶点色：沙滩 / 植被 / 岩石按高度与坡度混合，叠加大尺度的植被斑块与
    // 小尺度的颗粒变化。反射率按实景取：植被很暗（0.05~0.15），在正午的
    // 阳光下显示为深绿而不是荧光绿；岩石是偏暖的深灰。
    const normals = geo.attributes.normal.array;
    const colors = new Float32Array(positions.length);
    const shadeNoise = new PerlinNoise(4242);
    // 森林分布：决定哪里种树（见 _buildTrees），也让同一片地方的地面变成
    // 树荫下的暗色 —— 两处用同一个噪声才对得上。
    this._forestNoise = new PerlinNoise(909);
    const forest = this._forestNoise;
    const clamp01 = (v) => Math.max(0, Math.min(1, v));
    for (let i = 0; i < positions.length; i += 3) {
      const h = positions[i + 1];
      const x = positions[i];
      const z = positions[i + 2];
      const ny = normals[i + 1];                        // 1 = 水平，越小越陡
      const nBig = shadeNoise.fbm(x * 0.0022 + 7, z * 0.0022, 3);      // ~450m 尺度的植被斑块
      const nMid = shadeNoise.fbm(x * 0.011 + 31, z * 0.011, 3);       // ~90m 尺度的起伏
      const nFine = shadeNoise.fbm(x * 0.05, z * 0.05 + 13, 2);        // ~20m 颗粒
      // Perlin 噪声的实际取值集中在 ±0.35 以内：先拉开到 0~1 的满量程再用，
      // 否则算出来的"变化"只有百分之几，整座岛看着是一个颜色。
      const big = clamp01(0.5 + nBig * 1.5);
      const mid = clamp01(0.5 + nMid * 1.6);
      const fine = clamp01(0.5 + nFine * 1.5);
      let r; let g; let b;
      if (h < 0.6) {
        // 水下沙底：越深越暗、越偏蓝绿
        const d = Math.min(1, -h / 5);
        r = 0.44 - 0.30 * d; g = 0.42 - 0.24 * d; b = 0.34 - 0.14 * d;
      } else if (h < 2.6) {
        // 沙滩；贴着水线的一圈被浪打湿，颜色更深
        const wet = 1 - clamp01((h - 0.6) / 1.1);
        r = 0.52 - 0.24 * wet; g = 0.48 - 0.23 * wet; b = 0.38 - 0.19 * wet;
      } else {
        // 林间空地：橄榄绿到枯黄的草地，随大尺度斑块与颗粒变化
        const dry = clamp01((big - 0.35) * 1.6 + (mid - 0.5) * 0.5);
        // 明暗变化幅度要够大：ACES 在亮部压缩对比，变化小了整座岛就是一色。
        const shade = 0.40 + 1.25 * mid * mid + 0.30 * (fine - 0.5);
        r = (0.085 + 0.075 * dry) * shade;
        g = (0.115 + 0.050 * dry) * shade;
        b = (0.042 + 0.018 * dry) * shade;
        // 有林的地方地面是树荫下的腐殖土，很暗：树的间隙看起来是阴影而
        // 不是草地，整片林子才连成一块有厚度的深绿。
        const forestW = clamp01((forest.fbm(x * 0.009, z * 0.009, 3) + 0.18) / 0.28);
        r = r * (1 - forestW) + 0.020 * forestW;
        g = g * (1 - forestW) + 0.028 * forestW;
        b = b * (1 - forestW) + 0.013 * forestW;
        // 岩石：陡坡、以及高处的裸岩（海拔越高岩石越多）
        const steep = clamp01((0.86 - ny) / 0.16);
        const high = clamp01((h - 45 - 25 * (mid - 0.5)) / 60);
        const rockW = Math.max(steep, high * (0.55 + 0.45 * mid));
        const rock = 0.85 + 0.3 * (fine - 0.5);
        r = r * (1 - rockW) + 0.235 * rockW * rock;
        g = g * (1 - rockW) + 0.205 * rockW * rock;
        b = b * (1 - rockW) + 0.175 * rockW * rock;
      }
      colors[i] = r; colors[i + 1] = g; colors[i + 2] = b;
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const map = getDetailTexture();
    map.repeat.set(MAP_SIZE / 10, MAP_SIZE / 10);
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map,
      roughness: 0.96,
      metalness: 0.0,
    });
    applyEnvironmentShading(mat);
    this.mesh = new THREE.Mesh(geo, mat);
    this.mesh.position.y = -1;
    this.mesh.receiveShadow = true;
    scene.add(this.mesh);

    this._buildTrees(scene);
  }

  // 岛上的植被：低多边形的树冠（圆锥）走 GPU 实例化，每座岛一个实例网格
  // （在镜头背后的岛整块剔除）。树以 ~7.5m 的间距铺满海拔 3~75m、坡度不陡、
  // 森林噪声通过的地方，树冠宽 6~9m 彼此搭接 —— 从几百米外看，岛是一片连
  // 绵的林冠，峰顶与陡壁露岩，滩地裸露。
  _buildTrees(scene) {
    this.treeMeshes = [];
    if (!this.islandCenters.length) return;
    const forest = this._forestNoise || new PerlinNoise(909);
    const rng = seededRandom(2024);
    const step = 7.5;
    const maxTrees = 48000;
    const perIsland = [];
    let total = 0;
    for (const island of this.islandCenters) {
      const list = [];
      const reach = island.radius * 0.96;
      for (let gx = -reach; gx <= reach; gx += step) {
        for (let gz = -reach; gz <= reach; gz += step) {
          const x = island.x + gx + (rng() - 0.5) * step * 0.9;
          const z = island.z + gz + (rng() - 0.5) * step * 0.9;
          if (gx * gx + gz * gz > reach * reach) continue;
          const h = this.getHeightAt(x, z) + 1;        // 存储高度
          if (h < 3.2 || h > 78) continue;
          // 坡度：由相邻格点的高度差估计
          const d = 39;
          const sx = (this.getHeightAt(x + d, z) - this.getHeightAt(x - d, z)) / (2 * d);
          const sz = (this.getHeightAt(x, z + d) - this.getHeightAt(x, z - d)) / (2 * d);
          if (sx * sx + sz * sz > 0.42) continue;
          if (forest.fbm(x * 0.009, z * 0.009, 3) < -0.18) continue;
          list.push({ x, z, y: h - 1, s: 0.75 + rng() * 0.6, rot: rng() * Math.PI * 2, tint: rng() });
        }
      }
      perIsland.push(list);
      total += list.length;
    }
    if (!total) return;
    // 总数超限时各岛等比例抽稀，而不是排在后面的岛一棵树都分不到
    const keep = total > maxTrees ? maxTrees / total : 1;

    // 树冠：6 个顶点的五棱锥（锥顶 + 底面一圈）。材质是平面着色，法线在片元里
    // 由导数求出，所以每个面不必独占顶点 —— 同样外观下顶点数只有圆锥的一半
    //（四万棵树的瓶颈就在顶点处理）。底圈各点半径略有出入，再配上每棵树的
    // 随机朝向，树形不至于千篇一律。
    const SEG = 5;
    const shapeRng = seededRandom(77);
    const pos = [0, 1, 0];
    const nor = [0, 1, 0];
    for (let i = 0; i < SEG; i++) {
      const a = (i / SEG) * Math.PI * 2;
      const r = 0.82 + shapeRng() * 0.3;
      pos.push(Math.cos(a) * r, -0.04 + shapeRng() * 0.08, Math.sin(a) * r);
      nor.push(0, 1, 0);
    }
    const idx = [];
    for (let i = 0; i < SEG; i++) idx.push(0, 1 + ((i + 1) % SEG), 1 + i);   // 从外看逆时针
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.setIndex(idx);
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, metalness: 0, flatShading: true });
    applyEnvironmentShading(mat);
    this._treeGeo = geo;
    this._treeMat = mat;
    const m = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const col = new THREE.Color();
    for (const list of perIsland) {
      const spots = keep < 1 ? list.filter(() => rng() < keep) : list;
      if (!spots.length) continue;
      const mesh = new THREE.InstancedMesh(geo, mat, spots.length);
      for (let i = 0; i < spots.length; i++) {
        const t = spots[i];
        const hgt = (8 + 6 * t.s) * t.s;
        q.setFromAxisAngle(up, t.rot);
        m.compose(new THREE.Vector3(t.x, t.y, t.z), q, new THREE.Vector3(2.6 + 1.8 * t.s, hgt, 2.4 + 1.8 * t.s));
        mesh.setMatrixAt(i, m);
        // 树冠色：深绿到偏黄的绿，带个体的深浅差（林冠的反射率很低）
        col.setRGB(0.025 + 0.035 * t.tint, 0.062 + 0.052 * t.tint, 0.019 + 0.016 * t.tint);
        mesh.setColorAt(i, col);
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.castShadow = false;
      mesh.receiveShadow = false;
      // 树不进倒影：倒影贴图是半分辨率的，树冠在那儿只剩噪点，却要多画
      // 二十多万个三角形；岛的倒影由地形本身给出。
      mesh.userData.noReflect = true;
      scene.add(mesh);
      this.treeMeshes.push(mesh);
    }
  }

  getHeightAt(x, z) {
    const halfSize = MAP_SIZE / 2;
    const step = MAP_SIZE / SEGMENTS;
    const ix = (x + halfSize) / step;
    const iz = (z + halfSize) / step;
    // 地图最外一圈格点（x 或 z 正好等于 +halfSize）也是有效数据：夹到最后
    // 一个格子上，而不是当作越界。
    const x0 = Math.min(SEGMENTS - 1, Math.floor(ix));
    const z0 = Math.min(SEGMENTS - 1, Math.floor(iz));
    const fx = ix - x0;
    const fz = iz - z0;

    if (x0 < 0 || z0 < 0 || ix > SEGMENTS || iz > SEGMENTS) return -5;

    const getIdx = (xi, zi) => zi * (SEGMENTS + 1) + xi;
    const h00 = this.heights[getIdx(x0, z0)];
    const h10 = this.heights[getIdx(x0 + 1, z0)];
    const h01 = this.heights[getIdx(x0, z0 + 1)];
    const h11 = this.heights[getIdx(x0 + 1, z0 + 1)];

    return ((h00 * (1 - fx) + h10 * fx) * (1 - fz) + (h01 * (1 - fx) + h11 * fx) * fz) - 1;
  }

  isLand(x, z) { return this.getHeightAt(x, z) > 0; }

  // 世界高度（y）贴图（R16F，线性过滤）：海面着色器用它求水柱高度，
  // 决定浅水水色、拍岸浪和近岸的浪高衰减。行 0 ↔ z 最小，与 getHeightAt 一致。
  buildHeightTexture() {
    const n = SEGMENTS + 1;
    const data = new Uint16Array(n * n);
    for (let i = 0; i < data.length; i++) data[i] = toHalf(this.heights[i] - 1);
    const tex = new THREE.DataTexture(data, n, n, THREE.RedFormat, THREE.HalfFloatType);
    // 每行 257 × 2 字节不是 4 的倍数：必须按 1 字节对齐解包，否则 GPU 读行时逐行错位。
    tex.unpackAlignment = 1;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    return tex;
  }

  destroy() {
    if (this.mesh) {
      if (this.scene) this.scene.remove(this.mesh);
      this.mesh.geometry.dispose();
      this.mesh.material.dispose();
      this.mesh = null;
    }
    for (const t of this.treeMeshes || []) {
      if (this.scene) this.scene.remove(t);
    }
    this.treeMeshes = [];
    // 几何与材质在各岛的实例网格间共享，只释放一次
    if (this._treeGeo) this._treeGeo.dispose();
    if (this._treeMat) this._treeMat.dispose();
    this._treeGeo = null;
    this._treeMat = null;
  }

  generateMinimapImage() {
    const res = SEGMENTS + 1;
    const canvas = document.createElement('canvas');
    canvas.width = res;
    canvas.height = res;
    const ctx = canvas.getContext('2d');
    const imgData = ctx.createImageData(res, res);
    for (let i = 0; i < this.heights.length; i++) {
      const h = this.heights[i];
      const p = i * 4;
      if (h > 30) {
        imgData.data[p] = 100; imgData.data[p + 1] = 90; imgData.data[p + 2] = 70;
      } else if (h > 7) {
        imgData.data[p] = 45; imgData.data[p + 1] = 95; imgData.data[p + 2] = 30;
      } else if (h > 0) {
        imgData.data[p] = 130; imgData.data[p + 1] = 120; imgData.data[p + 2] = 75;
      } else {
        imgData.data[p] = 10; imgData.data[p + 1] = 42; imgData.data[p + 2] = 80;
      }
      imgData.data[p + 3] = 255;
    }
    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }
}
