// 共享的真实感战舰建模器 v2。
//
// 玩家 Ship（ship.js）与敌方 EnemyShip（enemy.js）共用同一套建模代码，
// 保证双方舰船外观完全一致（阵营只靠血条颜色 + 文字标记区分）。模型全部
// 为程序化生成：
//
//   材质 —— MeshStandardMaterial + 程序化贴图（ship_textures.js）：船体钢板
//           的板缝与铆钉、锈痕与盐渍、水线污渍，以及配套的法线图与粗糙度图。
//           天空提供环境光照（渲染管线生成），阳光投下真实阴影。
//   船体 —— 放样船体（尖艏、方艉、圆舭剖面、舷弧、艏部外飘、艏柱前倾）
//           + 甲板梁拱、舵与螺旋桨、锚与锚链孔、系缆桩、绞盘、栏杆。
//   炮塔 —— 倾斜装甲炮室（带尾舱、测距仪护罩）+ 锥形台阶炮管（带套筒与
//           炮口）；同一舰上同口径的炮塔走 GPU 实例化。
//   上层建筑 —— 倒角放样的舱室、带舰桥翼的舰桥、后倾椭圆烟囱、桅杆与
//           横桁、测距仪、探照灯、救生艇与吊艇架、鱼雷发射管、深水炸弹轨。
//           战列舰是宝塔式舰桥，航母是飞行甲板 + 舷侧舰岛，潜艇是耐压
//           舰体 + 指挥塔围壳 —— 各有专属轮廓，不做等比缩放。
//   细节 —— 艏部舷号与舰名贴花、舰艉军旗（随风摆动）、航行灯。
//
// 性能：静态零件按材质合并成网格，一艘战列舰约 15 次绘制；炮塔 / 炮管
// 按口径实例化（每个口径 2 次），旋回与俯仰由空节点驱动。
//
// 对外接口保持不变（见文末 buildShipModel 的返回值）。

import * as THREE from 'three';
import { applyEnvironmentShading } from './scene.js';
import { getClassAa, getClassSecondary } from './config.js';
import { createShipFloat } from './scene_sync.js';
import {
  loft, chamferRect, ellipse, superEllipse, GeoBatch, addRailing, latheForward,
} from './ship_geo.js';
import {
  getHullTextures, getDeckTextures, getSuperstructureTextures, getFlightDeckTextures,
  getPaintRoughness, getDecalTexture, getFlagTexture,
} from './ship_textures.js';

// 阵营文字标记用的船种中文名。
export const CLASS_NAMES = {
  destroyer: '驱逐舰',
  cruiser: '巡洋舰',
  battleship: '战列舰',
  carrier: '航空母舰',
  submarine: '潜艇',
};

const DECK_UV = 1 / 12;    // 甲板贴图 12m 一铺
const SUPER_UV = 1 / 6;    // 上层建筑贴图 6m 一铺

// 比阴影纹素还细的零件不投影：投出来只会是抖动的噪点。
const NO_SHADOW_BATCHES = new Set(['trim', 'glass', 'emissive']);

// ============================================================================
// 材质
// ============================================================================

// 每艘舰单独实例化材质（dispose 安全、友军可改色），但共享缓存贴图。
// 键名与旧版一致：hull / deck / super / turret / barrel / glass / trim / boat。
export function createShipMaterials(isCarrier = false, shipClass = null) {
  const std = (params) => {
    const m = new THREE.MeshStandardMaterial(params);
    applyEnvironmentShading(m);
    return m;
  };
  // 带三张贴图的油漆面：没有贴图（Node 环境）时退化为纯色。
  const painted = (tex, fallback) => std({
    map: tex.map || null,
    normalMap: tex.normalMap || null,
    normalScale: new THREE.Vector2(0.7, 0.7),
    roughnessMap: tex.roughnessMap || null,
    metalnessMap: tex.roughnessMap || null,
    roughness: tex.roughnessMap ? 1.0 : fallback.roughness,
    metalness: tex.roughnessMap ? 1.0 : fallback.metalness,
    color: 0xffffff,
    envMapIntensity: 0.8,
  });

  const hull = painted(getHullTextures(), { roughness: 0.6, metalness: 0.05 });
  const deck = painted(isCarrier ? getFlightDeckTextures() : getDeckTextures(), { roughness: 0.74, metalness: 0.02 });
  const superM = painted(getSuperstructureTextures(), { roughness: 0.56, metalness: 0.02 });
  const paintR = getPaintRoughness();
  const turret = std({ color: 0x8f959b, roughnessMap: paintR, roughness: paintR ? 1.0 : 0.6, metalness: 0.04 });
  const barrel = std({ color: 0x25292d, roughness: 0.4, metalness: 0.8, envMapIntensity: 1.0 });
  // 舰桥玻璃：深色、近乎镜面，映出天空。
  const glass = std({ color: 0x0a141c, roughness: 0.06, metalness: 0.55, envMapIntensity: 1.5 });
  const trim = std({ color: 0x1b1e21, roughness: 0.55, metalness: 0.45 });
  const boat = std({ color: 0xc4c9cd, roughness: 0.6, metalness: 0.02 });
  // 锚、锚链、炮口、烟囱口、水下附体：暗色的锈铁。
  const dark = std({ color: 0x121416, roughness: 0.7, metalness: 0.5 });
  // 帆布罩、救生筏。
  const canvas = std({ color: 0xcfc7ad, roughness: 0.9, metalness: 0.0 });

  // 航行灯：顶点色里存 HDR 亮度，不经光照，辉光会把它点成小光斑。
  const emissive = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });

  // 舷号 / 舰名贴花。
  const decalTex = shipClass ? getDecalTexture(shipClass) : null;
  const decal = decalTex ? std({
    map: decalTex, transparent: true, depthWrite: false, roughness: 0.62, metalness: 0.02,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  }) : null;

  // 舰艉军旗：细分的小网格，顶点着色器里随风摆动。
  const flag = new THREE.ShaderMaterial({
    uniforms: { map: { value: getFlagTexture() }, time: { value: 0 } },
    side: THREE.DoubleSide,
    vertexShader: /* glsl */`
      uniform float time;
      uniform float uLen;
      varying vec2 vUv;
      varying float vShade;
      void main() {
        vUv = uv;
        vec3 p = position;
        // 离旗杆越远摆幅越大；沿旗面传播的两道波
        float w = uv.x;
        float ph = w * 9.0 - time * 6.0;
        p.x += sin(ph) * uLen * 0.07 * w;
        p.y += sin(w * 5.0 - time * 4.3) * uLen * 0.025 * w;
        vShade = 0.84 + 0.16 * cos(ph);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
      }
    `,
    fragmentShader: /* glsl */`
      uniform sampler2D map;
      varying vec2 vUv;
      varying float vShade;
      void main() {
        gl_FragColor = vec4(texture2D(map, vUv).rgb * vShade, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }
    `,
  });

  return { hull, deck, super: superM, turret, barrel, glass, trim, boat, dark, canvas, emissive, decal, flag };
}

// ============================================================================
// 放样船体几何
// ============================================================================

// 平面视图半宽分数：t=0 艉（方艉）→ 平行中体 → 尖艏收敛到 0。
//   艏弧 1 - u^p（p>1，零斜率切出中体）、艉弧外鼓并以零斜率融入中体。
export function hullHalfBeamFraction(t, opts = {}) {
  const bowStart = opts.bowStart ?? 0.66;
  const sternStart = opts.sternStart ?? (1 - bowStart);
  const bowPow = opts.bowPow ?? 1.7;
  const transom = opts.transom ?? 0.62;
  const sternPow = opts.sternPow ?? 1.5;
  if (t >= bowStart) {
    const u = (t - bowStart) / (1 - bowStart);
    return Math.max(0.02, 1 - Math.pow(u, bowPow));
  }
  if (t <= sternStart) {
    const u = t / sternStart;
    return transom + (1 - transom) * (1 - Math.pow(1 - u, sternPow));
  }
  return 1;
}

// 剖面半宽形状：s=0 龙骨（0 宽）→ s=1 甲板边缘（全宽）。
function sectionShape(s, sectionPow) {
  return Math.pow(Math.sin(s * Math.PI / 2), sectionPow);
}

const SHEER_START_F = 0.55;
const SHEER_START_A = 0.25;
const BOW_RAKE_START = 0.88;
const sheerRiseFwd = (t) => (t > SHEER_START_F ? Math.pow((t - SHEER_START_F) / (1 - SHEER_START_F), 2) : 0);
const sheerRiseAft = (t) => (t < SHEER_START_A ? Math.pow((SHEER_START_A - t) / SHEER_START_A, 2) : 0);
const bowRiseFrac = (t, bowStart) => (t > bowStart ? Math.pow((t - bowStart) / (1 - bowStart), 1.5) : 0);

// 世界高度 → 贴图 v 的分段线性映射（与船体贴图的色带锚定）：
//   v ∈ [0, 0.08)    防污漆暗红（水下）
//   v ∈ [0.08, 0.30] 黑色水线带，按米数覆盖波浪起伏范围
//   v ∈ (0.30, 1]    雾灰主船体
// bandBot / bandTop 是水线带在世界高度上的锚点（见 buildShipModel）。
function vForY(y, keelY, deckY, bandBot, bandTop) {
  if (y >= bandTop) return 0.30 + (y - bandTop) / Math.max(deckY - bandTop, 0.01) * 0.70;
  if (y <= bandBot) return 0.08 * Math.max(0, (y - keelY)) / Math.max(bandBot - keelY, 0.01);
  return 0.08 + (y - bandBot) / (bandTop - bandBot) * 0.22;
}

// 船体曲面的参数化描述。几何、贴花、栏杆、甲板设备都从同一组函数取点，
// 保证彼此贴合。
function makeHullSurface(length, beam, deckY, draft, opts) {
  const sectionPow = opts.sectionPow ?? 0.8;
  const sheerFwd = opts.sheerFwd ?? 0;
  const sheerAft = opts.sheerAft ?? 0;
  const bowFlare = opts.bowFlare ?? 0;
  const stemRake = opts.stemRake ?? 0;
  const bowStart = opts.bowStart ?? 0.66;
  const keelY = -draft;
  const halfBeam = beam / 2;
  const zOf = (t) => -length / 2 + t * length;
  const deckAt = (t) => deckY + sheerFwd * sheerRiseFwd(t) + sheerAft * sheerRiseAft(t);
  const rakeAt = (t) => stemRake * (t > BOW_RAKE_START ? Math.pow((t - BOW_RAKE_START) / (1 - BOW_RAKE_START), 2) : 0);
  const flareMul = (t, s) => 1 + bowFlare * bowRiseFrac(t, bowStart) * Math.max(0, (s - 0.45) / 0.55);
  const halfBeamAt = (t) => Math.max(hullHalfBeamFraction(t, opts) * halfBeam, 0.02);
  return {
    keelY, halfBeam, length, beam, zOf, deckAt, rakeAt, halfBeamAt, sectionPow,
    // 舷侧一点：t 沿船长（0 艉 → 1 艏），s 从龙骨（0）到甲板边缘（1），
    // sign = +1 为 +x 舷、-1 为 -x 舷。
    point(t, s, sign) {
      const y = keelY + (deckAt(t) - keelY) * s;
      const x = sign * halfBeamAt(t) * sectionShape(s, sectionPow) * flareMul(t, s);
      return [x, y, zOf(t) + rakeAt(t) * s];
    },
    // 甲板一点：frac 为到中线的横向比例（1 = 甲板边缘）。
    deckPoint(t, frac, sign = 1) {
      return [sign * halfBeamAt(t) * flareMul(t, 1) * frac, deckAt(t), zOf(t) + rakeAt(t)];
    },
    camber: beam * 0.008,    // 甲板梁拱：中线比两舷略高
  };
}

// 放样船体。返回 { hullGeo, deckGeo, surface }：
//   hullGeo —— 左右舷侧板 + 艉封板；u 沿船长 0→1（艉→艏）整船只铺一次，
//              v 按世界高度分段（见 vForY）；
//   deckGeo —— 跟随平面轮廓 + 舷弧 + 梁拱的甲板面，贴图按世界尺度平铺。
export function createHullGeometry(length, beam, deckY, draft, opts = {}) {
  const stations = opts.stations ?? 44;
  const sections = opts.sections ?? 14;
  const bandBot = opts.bandBot ?? -1.0;
  const bandTop = opts.bandTop ?? 0.35;
  const sf = makeHullSurface(length, beam, deckY, draft, opts);

  // —— 舷侧板（左右两片网格，片内共享顶点 → 平滑着色）——
  const sidePos = [];
  const sideUV = [];
  const sideIdx = [];
  const buildSide = (sign) => {
    const base = sidePos.length / 3;
    for (let i = 0; i <= stations; i++) {
      const t = i / stations;
      for (let j = 0; j <= sections; j++) {
        const [x, y, z] = sf.point(t, j / sections, sign);
        sidePos.push(x, y, z);
        sideUV.push(t, vForY(y, sf.keelY, sf.deckAt(t), bandBot, bandTop));
      }
    }
    const stride = sections + 1;
    for (let i = 0; i < stations; i++) {
      for (let j = 0; j < sections; j++) {
        const a = base + i * stride + j;
        const b = a + stride;
        const c = b + 1;
        const d = a + 1;
        if (sign > 0) sideIdx.push(a, c, b, a, d, c);
        else sideIdx.push(a, b, c, a, c, d);
      }
    }
  };
  buildSide(1);
  buildSide(-1);

  // —— 艉封板（方艉）：u 落在贴图最右 5% 的舰名区（0.95 → 1.0）——
  const z0 = sf.zOf(0);
  const hb0 = sf.halfBeamAt(0);
  const deckY0 = sf.deckAt(0);
  for (let j = 0; j < sections; j++) {
    const s0 = j / sections;
    const s1 = (j + 1) / sections;
    const x0 = hb0 * sectionShape(s0, sf.sectionPow);
    const x1 = hb0 * sectionShape(s1, sf.sectionPow);
    const y0 = sf.keelY + (deckY0 - sf.keelY) * s0;
    const y1 = sf.keelY + (deckY0 - sf.keelY) * s1;
    const base = sidePos.length / 3;
    sidePos.push(-x0, y0, z0, x0, y0, z0, x1, y1, z0, -x1, y1, z0);
    sideUV.push(
      0.95, vForY(y0, sf.keelY, deckY0, bandBot, bandTop),
      1.0, vForY(y0, sf.keelY, deckY0, bandBot, bandTop),
      1.0, vForY(y1, sf.keelY, deckY0, bandBot, bandTop),
      0.95, vForY(y1, sf.keelY, deckY0, bandBot, bandTop),
    );
    // j=0 时龙骨处 x=0，第一个三角退化成线段，跳过只留第二个。
    if (j > 0) sideIdx.push(base, base + 2, base + 1);
    sideIdx.push(base, base + 3, base + 2);
  }

  const hullGeo = new THREE.BufferGeometry();
  hullGeo.setAttribute('position', new THREE.Float32BufferAttribute(sidePos, 3));
  hullGeo.setAttribute('uv', new THREE.Float32BufferAttribute(sideUV, 2));
  hullGeo.setIndex(sideIdx);
  hullGeo.computeVertexNormals();

  // —— 甲板面：跟随平面轮廓 + 舷弧 + 艏部外飘 + 梁拱 ——
  const across = 4;
  const deckPos = [];
  const deckUV = [];
  const deckIdx = [];
  const strideD = across + 1;
  for (let i = 0; i <= stations; i++) {
    const t = i / stations;
    const hb = sf.halfBeamAt(t) * (1 + (opts.bowFlare ?? 0) * bowRiseFrac(t, opts.bowStart ?? 0.66));
    const y = sf.deckAt(t);
    const z = sf.zOf(t) + sf.rakeAt(t);
    for (let j = 0; j <= across; j++) {
      const f = (j / across) * 2 - 1;        // -1 … +1 横跨甲板（x 随 j 递增）
      const x = f * hb;
      deckPos.push(x, y + sf.camber * (1 - f * f), z);
      deckUV.push(x * DECK_UV, z * DECK_UV);
    }
  }
  for (let i = 0; i < stations; i++) {
    for (let j = 0; j < across; j++) {
      const a = i * strideD + j;
      const b = (i + 1) * strideD + j;
      const c = b + 1;
      const d = a + 1;
      deckIdx.push(a, c, d, a, b, c);
    }
  }
  const deckGeo = new THREE.BufferGeometry();
  deckGeo.setAttribute('position', new THREE.Float32BufferAttribute(deckPos, 3));
  deckGeo.setAttribute('uv', new THREE.Float32BufferAttribute(deckUV, 2));
  deckGeo.setIndex(deckIdx);
  deckGeo.computeVertexNormals();

  return { hullGeo, deckGeo, surface: sf };
}

// 贴在艏部两舷的舷号：一小片贴合船体曲面的网格，沿舷向外抬 2cm。
// sCenter / sHalf 是剖面参数（0 龙骨 → 1 甲板边缘）。
function createBowDecalGeometry(sf, sCenter, sHalf, t0, t1) {
  const nt = 10;
  const ns = 4;
  const pos = [];
  const uv = [];
  const idx = [];
  for (const sign of [1, -1]) {
    const base = pos.length / 3;
    for (let i = 0; i <= nt; i++) {
      const t = t0 + (t1 - t0) * (i / nt);
      for (let j = 0; j <= ns; j++) {
        const [x, y, z] = sf.point(t, sCenter - sHalf + 2 * sHalf * (j / ns), sign);
        pos.push(x + sign * 0.02, y, z);
        // 贴图左半是舷号。从船外看文字要能顺着读：+x 舷外看船艏在左，
        // 所以 u 从艏向艉增大；-x 舷相反。
        const u = 0.02 + 0.46 * (sign > 0 ? 1 - i / nt : i / nt);
        uv.push(u, 0.06 + 0.88 * (j / ns));
      }
    }
    const stride = ns + 1;
    for (let i = 0; i < nt; i++) {
      for (let j = 0; j < ns; j++) {
        const a = base + i * stride + j;
        const b = a + stride;
        const c = b + 1;
        const d = a + 1;
        if (sign > 0) idx.push(a, c, b, a, d, c);
        else idx.push(a, b, c, a, c, d);
      }
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

// ============================================================================
// 炮塔几何
// ============================================================================

// 炮室长度系数（相对 turretSize）：真实炮塔是"长炮室、短露管"。
const TURRET_HOUSING_LEN_MUL = 1.7;

// 炮室宽度（多管加宽）：三联约 1.76×turretSize。
function turretHousingWidth(turretSize, barrels) {
  return turretSize * (1 + (barrels - 1) * 0.38);
}

// 一座炮塔的静态几何（同口径的炮塔共用，走实例化）。
//   houseGeo  —— 炮座 + 炮室（尾舱、向艏下倾的炮室前顶、陡直的炮室正面、
//                顶部的测距仪护罩），建在"旋回节点"的坐标系里（原点在甲板）；
//   barrelGeo —— 整组炮管 + 炮耳轴护罩，建在"俯仰节点"的坐标系里（炮耳轴
//                为原点，炮管沿 +z）。炮管是锥形台阶的旋转体：粗壮的炮尾、
//                套筒、向炮口收细、带炮口箍。
function buildGunGeometry(size, barrels, barrelLen, barrelGap, style = 'main') {
  const baseY = size * 0.3;
  const house = new GeoBatch();
  const hw = turretHousingWidth(size, barrels);
  const H = size * (style === 'aa' ? 0.5 : 0.88);
  const hl = size * TURRET_HOUSING_LEN_MUL;
  const cham = hw * 0.075;

  if (style === 'aa') {
    // 防空炮：露天炮座（围栏 + 炮座）+ 一面略向后仰的防盾。
    house.place(new THREE.CylinderGeometry(hw * 0.56, hw * 0.6, baseY * 0.8, 12), 0, baseY * 0.4, 0);
    house.place(new THREE.CylinderGeometry(hw * 0.3, hw * 0.34, H * 0.9, 10), 0, baseY * 0.8 + H * 0.45, 0);
    // 防盾：竖立的倒角薄板（截面在 x-y 平面，沿 z 放样出厚度），略微后仰
    const shieldGeo = loft([
      { z: 0, pts: chamferRect(hw * 1.12, H * 1.25, cham * 1.2, 0, 0) },
      { z: size * 0.05, pts: chamferRect(hw * 1.12, H * 1.25, cham * 1.2, 0, 0) },
    ], { hard: 'all', capStart: true, capEnd: true });
    house.place(shieldGeo, 0, baseY * 0.8, hl * 0.3, { rx: -0.12 });
  } else {
    // 炮座：略收腰的圆柱，下沿伸到甲板里（旋回节点比甲板高 0.15m）
    house.place(new THREE.CylinderGeometry(size * 0.52, size * 0.62, baseY + 0.15, 16), 0, (baseY - 0.15) / 2, 0);
    // 装甲炮室：尾舱（较矮）→ 突变到全高 → 平顶
    const bustle = chamferRect(hw * 0.84, H * 0.64, cham, 0, 0);
    const full = chamferRect(hw, H, cham, 0, 0);
    const front = chamferRect(hw * 0.86, H * 0.60, cham * 1.8, 0, 0);
    house.place(loft([
      { z: -hl * 0.50, pts: bustle },
      { z: -hl * 0.36, pts: bustle },
      { z: -hl * 0.36, pts: full },
      { z: hl * 0.20, pts: full },
    ], { hard: 'all', capStart: true }), 0, baseY, 0);
    // 前段单独放样：顶面折棱处顶点不共享，棱线干净；顶面向艏下倾、炮室正面陡直
    house.place(loft([
      { z: hl * 0.20, pts: full },
      { z: hl * 0.50, pts: front },
    ], { hard: 'all', capEnd: true }), 0, baseY, 0);
    // 顶部的测距仪护罩 + 两具潜望镜
    house.place(loft([
      { z: -hl * 0.30, pts: chamferRect(hw * 0.34, H * 0.13, cham * 0.6, 0, 0) },
      { z: -hl * 0.02, pts: chamferRect(hw * 0.30, H * 0.13, cham * 0.6, 0, 0) },
    ], { hard: 'all', capStart: true, capEnd: true }), 0, baseY + H, 0);
    for (const sx of [-1, 1]) {
      house.place(new THREE.CylinderGeometry(size * 0.016, size * 0.016, size * 0.09, 6), sx * hw * 0.22, baseY + H + size * 0.045, hl * 0.06);
    }
  }

  // —— 炮管组 ——
  const barrelsBatch = new GeoBatch();
  const thin = style === 'aa';
  const rB = thin ? Math.max(0.03, size * 0.07) : Math.min(0.24, Math.max(0.09, size * 0.12));
  const L = barrelLen;
  const profile = thin
    ? [[rB * 1.5, -0.02 * L], [rB * 1.5, 0.14 * L], [rB, 0.16 * L], [rB * 0.8, 0.985 * L], [rB * 0.8, L], [rB * 0.5, L]]
    : [
      [rB * 1.75, -0.03 * L], [rB * 1.75, 0.10 * L], [rB * 1.50, 0.12 * L], [rB * 1.50, 0.33 * L],
      [rB * 1.15, 0.35 * L], [rB * 1.15, 0.62 * L], [rB, 0.64 * L], [rB * 0.90, 0.965 * L],
      [rB * 1.02, 0.985 * L], [rB * 1.02, L], [rB * 0.60, L],
    ];
  const tubeGeo = latheForward(profile, 12);
  for (let k = 0; k < barrels; k++) {
    barrelsBatch.place(tubeGeo, (k - (barrels - 1) / 2) * barrelGap, 0, 0);
  }
  // 炮耳轴护罩：横贯炮室的圆筒
  barrelsBatch.place(new THREE.CylinderGeometry(rB * 1.6, rB * 1.6, hw * 0.92, 10), 0, 0, 0, { rz: Math.PI / 2 });

  return { houseGeo: house.build(), barrelGeo: barrelsBatch.build() };
}

// ============================================================================
// 炮塔布局（数值与旧版一致：瞄准弧、弹道解算、防穿模都依赖它们）
// ============================================================================

const YAW_RANGE_FULL = Math.PI;
const YAW_RANGE_BRIDGE = 2.6;

export function buildTurretDefs(cfg, shipClass) {
  const defs = [];

  if (shipClass === 'carrier') {
    // 航母自卫炮贴飞行甲板两舷边缘：艏组占艏段、艉组占艉段、左右交替，
    // 甲板中线完全留给舰载机。
    const size = (0.8 + cfg.width * 0.10) * (cfg.turretMul || 1.0);
    const edgeX = (cfg.width * 0.98) / 2 - size * 0.5;
    const lay = (n, zNear, zFar, firstSide) => {
      for (let i = 0; i < n; i++) {
        const s = n === 1 ? 0.5 : i / (n - 1);
        defs.push({
          z: zNear + (zFar - zNear) * s,
          x: ((i % 2 === 0 ? 1 : -1) * firstSide) * edgeX,
          y: 0.35,
          yawCenter: zNear > 0 ? 0 : Math.PI,
          yawRange: YAW_RANGE_BRIDGE,
          isFront: zNear > 0,
        });
      }
    };
    lay(cfg.frontTurrets, cfg.length * 0.42, cfg.length * 0.33, 1);
    lay(cfg.backTurrets, -cfg.length * 0.28, -cfg.length * 0.42, -1);
    return defs;
  }

  const yawRange = cfg.hasBridge ? YAW_RANGE_BRIDGE : YAW_RANGE_FULL;
  const turretMul = cfg.turretMul || 1.0;
  const barrels = cfg.barrels || 1;
  const turretSize = (0.8 + cfg.width * 0.10) * turretMul;
  const housingWidth = turretHousingWidth(turretSize, barrels);
  const spacing = Math.max(1.2, housingWidth * 1.4);

  // 炮塔回旋时炮室后角的最远扫掠半径：任意朝向都不许扫进舰桥建筑。
  const sweepR = Math.sqrt((housingWidth / 2) ** 2 + (turretSize * TURRET_HOUSING_LEN_MUL / 2) ** 2);
  const deckHalfFrac = shipClass === 'battleship' ? 0.15 : shipClass === 'destroyer' ? 0.10 : 0.11;

  let frontCenter = cfg.length * 0.2;
  let backCenter = -cfg.length * 0.2;

  if (cfg.hasBridge) {
    const bridgeHalf = Math.max(cfg.length * 0.14, cfg.length * deckHalfFrac);
    if (cfg.frontTurrets > 0) {
      const closestOffset = (cfg.frontTurrets - 1) / 2 * spacing;
      frontCenter = Math.max(frontCenter, bridgeHalf + sweepR + 0.3 + closestOffset);
    }
    if (cfg.backTurrets > 0) {
      const closestOffset = (cfg.backTurrets - 1) / 2 * spacing;
      backCenter = Math.min(backCenter, -bridgeHalf - sweepR - 0.5 - closestOffset);
    }
  }

  // 艏部站位上限：最前一座炮塔不越过 t=0.88。
  frontCenter = Math.min(frontCenter, cfg.length * 0.38 - (cfg.frontTurrets - 1) / 2 * spacing);

  const stepH = turretSize * 0.55;
  const nFront = cfg.frontTurrets;
  for (let i = 0; i < nFront; i++) {
    const offset = (i - (nFront - 1) / 2) * spacing;
    defs.push({ z: frontCenter + offset, x: 0, y: (nFront - 1 - i) * stepH, yawCenter: 0, yawRange, isFront: true });
  }
  const nBack = cfg.backTurrets;
  for (let i = 0; i < nBack; i++) {
    const offset = (i - (nBack - 1) / 2) * spacing;
    defs.push({ z: backCenter + offset, x: 0, y: i * stepH, yawCenter: Math.PI, yawRange, isFront: false });
  }
  return defs;
}

// 副炮 / 防空炮的站位（只算位置，不建网格；甲板细节要避开它们）。
const SECONDARY_YAW_RANGE = 2.1;

function beamRailX(z, cfg, hullOpts, keepOut) {
  const halfL = cfg.length / 2;
  const stationT = Math.max(0, Math.min(1, (z + halfL) / cfg.length));
  const localHalf = hullHalfBeamFraction(stationT, hullOpts) * cfg.width * 0.5;
  return Math.min(cfg.width * 0.36, localHalf - keepOut);
}

// 干舷建筑尺寸（舰桥 / 副炮站位 /救生艇共用）。
function superstructureDims(cfg, shipClass) {
  const isBB = shipClass === 'battleship';
  const isDD = shipClass === 'destroyer';
  return {
    isBB, isDD,
    bw: cfg.width * (isBB ? 0.52 : isDD ? 0.44 : cfg.hasBridge ? 0.50 : 0.56),
    bh: cfg.height * (isBB ? 1.05 : isDD ? 0.98 : 1.08),
    bl: cfg.length * (isBB ? 0.30 : isDD ? 0.20 : cfg.hasBridge ? 0.22 : 0.10),
  };
}

// 副炮阵列：战列 / 巡洋的小口径双联装炮塔，成对布置在干舷建筑两舷的
// 侧舷甲板上，朝舷外射击。
function planSecondaryMounts(cfg, shipClass, hullOpts, mainTurretSize, houseHalfX) {
  const fit = getClassSecondary(shipClass);
  if (!fit || fit.mounts <= 0) return [];
  const barrels = fit.barrels || 2;
  const size = mainTurretSize * 0.55;
  const housingWidth = turretHousingWidth(size, barrels);
  const housingLen = size * TURRET_HOUSING_LEN_MUL;
  const sweep = Math.sqrt((housingWidth / 2) ** 2 + (housingLen / 2) ** 2);
  const isBB = shipClass === 'battleship';
  const bw = cfg.width * (isBB ? 0.52 : 0.50);
  const bl = cfg.length * (isBB ? 0.30 : 0.22);
  const boatR = Math.max(0.12, bw * 0.055);
  const boatOuterX = houseHalfX + boatR * 0.9 + boatR;

  const perSide = Math.ceil(fit.mounts / 2);
  const plan = [];
  for (const sideSign of [1, -1]) {
    for (let i = 0; i < perSide; i++) {
      const s = perSide === 1 ? 0.5 : i / (perSide - 1);
      const z = bl * (0.18 - 0.50 * s);
      // 炮塔中心取在建筑侧壁外的侧舷甲板上：回旋扫掠不切建筑侧壁，
      // 也不压侧壁低处扣着的救生艇；外侧不悬出该站位处的船舷。
      const stationT = Math.max(0, Math.min(1, 0.5 + z / cfg.length));
      const localHalf = hullHalfBeamFraction(stationT, hullOpts) * cfg.width * 0.5;
      const x = Math.min(
        localHalf - housingWidth * 0.5 - 0.06,
        Math.max(houseHalfX + sweep + 0.05, boatOuterX + housingWidth * 0.5 + 0.08),
      );
      plan.push({ x: sideSign * x, z, sideSign, size, barrels, pedestalH: size * 0.3, sweep });
    }
  }
  return plan;
}

// 防空炮阵列：全回旋小口径双联装炮塔。战列 / 巡洋是艉部集中阵形（舰桥
// 后缘到艉部，两舷交错）；驱逐 / 航母沿两舷散布。
function planAaMounts(cfg, shipClass, hullOpts, mainTurretSize) {
  const aa = getClassAa(shipClass);
  if (!aa || aa.mounts <= 0) return [];
  const size = Math.max(0.35, mainTurretSize * 0.34);
  const sweep = size * 1.15;
  const halfL = cfg.length / 2;
  const sternBattery = shipClass === 'battleship' || shipClass === 'cruiser';

  const stations = [];
  if (sternBattery) {
    const blFrac = shipClass === 'battleship' ? 0.30 : 0.22;
    const bridgeEdge = cfg.length * blFrac / 2 + size + 0.15;
    for (let i = 0; i < aa.mounts; i++) {
      const t = aa.mounts === 1 ? 0.5 : i / (aa.mounts - 1);
      stations.push({ z: -bridgeEdge + (bridgeEdge - halfL * 0.90) * t, side: i % 2 === 0 ? 1 : -1 });
    }
  } else {
    for (let i = 0; i < aa.mounts; i++) {
      const t = aa.mounts === 1 ? 0.5 : i / (aa.mounts - 1);
      stations.push({ z: halfL * 0.62 - t * halfL * 1.05, side: i % 2 === 0 ? 1 : -1 });
    }
    // 航母：落进舰岛段的 +x 舷站位翻到另一舷，避免防空炮整座埋进舰岛。
    if (shipClass === 'carrier') {
      const islLo = -cfg.length * 0.115, islHi = cfg.length * 0.015;
      for (const st of stations) {
        if (st.side === 1 && st.z >= islLo && st.z <= islHi) st.side = -1;
      }
    }
  }

  // 航母的飞行甲板盖住船体甲板：防空炮座抬到飞行甲板之上才可见。
  const mountYOff = shipClass === 'carrier' ? 0.62 : 0.1;
  const plan = [];
  for (const { z, side } of stations) {
    const railX = beamRailX(z, cfg, hullOpts, sweep * 0.8);
    if (railX < sweep * 0.5) continue;
    plan.push({ x: side * railX, z, side, size, mountYOff, sweep });
  }
  return plan;
}

// ============================================================================
// 总装器：按材质合并静态零件 + 炮塔实例化
// ============================================================================

const _im = new THREE.Matrix4();

class ShipBuilder {
  constructor(root, mats) {
    this.root = root;
    this.mats = mats;
    this.batches = new Map();
    this.guns = new Map();
    // 烟囱口与着火点（船体坐标，挂在 inner 节点下）：烟囱排烟、损伤火焰、
    // 沉没时的殉爆都从这些位置发出来（ship_fx.js）。
    this.funnels = [];
    this.fires = [];
  }

  // 登记一个着火点：甲板或舱室顶上的一块地方。
  fire(x, y, z) {
    this.fires.push({ x, y, z });
  }

  batch(key) {
    let b = this.batches.get(key);
    if (!b) {
      b = new GeoBatch();
      this.batches.set(key, b);
    }
    return b;
  }

  // 放一个零件到某个材质批次。默认用盒式贴图投影（平板保持世界尺度）；
  // 曲面（烟囱、围壳）传 uv: 'keep' 用放样自带的环绕坐标。
  add(key, geo, x, y, z, opts = {}) {
    const uvScale = key === 'deck' ? DECK_UV : SUPER_UV;
    return this.batch(key).place(geo, x, y, z, { uv: 'box', uvScale, ...opts });
  }

  // 登记一座炮塔：只建空节点（旋回 / 俯仰的驱动句柄），网格在 finish() 里实例化。
  gun(kind, geo, mount) {
    let set = this.guns.get(kind);
    if (!set) {
      set = { ...geo, mounts: [] };
      this.guns.set(kind, set);
    }
    set.mounts.push(mount);
  }

  mesh(geo, key, { castShadow = true, receiveShadow = true } = {}) {
    const mesh = new THREE.Mesh(geo, this.mats[key]);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    this.root.add(mesh);
    return mesh;
  }

  finish() {
    for (const [key, b] of this.batches) {
      if (b.empty) continue;
      const mat = this.mats[key];
      if (!mat) continue;
      const mesh = new THREE.Mesh(b.build(), mat);
      mesh.castShadow = !NO_SHADOW_BATCHES.has(key) && key !== 'decal' && key !== 'canvas';
      mesh.receiveShadow = key !== 'emissive';
      if (key === 'decal') mesh.renderOrder = 2;
      this.root.add(mesh);
    }
    for (const set of this.guns.values()) {
      if (!set.mounts.length) continue;
      this.root.add(makeGunInstances(set.houseGeo, this.mats.turret, set.mounts, 'house'));
      this.root.add(makeGunInstances(set.barrelGeo, this.mats.barrel, set.mounts, 'barrels'));
    }
  }
}

// 同口径的炮塔合成一个实例化网格。实例矩阵在每次渲染前从各炮塔的驱动句柄
// 同步（旋回用 group.rotation.y、俯仰用 barrelPivot.rotation.x），所以瞄准
// 代码照旧只操作那几个节点。阴影、倒影、主画面各同步一次。
function makeGunInstances(geo, mat, mounts, part) {
  const inst = new THREE.InstancedMesh(geo, mat, mounts.length);
  inst.frustumCulled = false;
  inst.castShadow = true;
  inst.receiveShadow = true;
  inst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  // 瞄准射线只打船体，不需要逐实例求交。
  inst.raycast = () => {};
  inst.onBeforeRender = () => {
    for (let i = 0; i < mounts.length; i++) {
      const t = mounts[i];
      t.group.updateMatrix();
      if (part === 'house') {
        _im.copy(t.group.matrix);
      } else {
        t.body.updateMatrix();
        t.barrelPivot.updateMatrix();
        _im.multiplyMatrices(t.body.matrix, t.barrelPivot.matrix).premultiply(t.group.matrix);
      }
      inst.setMatrixAt(i, _im);
    }
    inst.instanceMatrix.needsUpdate = true;
  };
  return inst;
}

// 建一座炮塔的驱动句柄。层级与旧版完全一致：
//   group（旋回）{ body（炮室，供瞄准取原点）{ barrelPivot（俯仰）{ barrels[] } } }
function createMount(builder, kind, geo, size, barrels, barrelLen, barrelGap, x, y, z, def = {}) {
  const group = new THREE.Group();
  group.position.set(x, y, z);
  builder.root.add(group);
  const body = new THREE.Object3D();
  body.position.y = size * 0.3;
  group.add(body);
  const barrelPivot = new THREE.Object3D();
  barrelPivot.position.set(0, size * 0.42, size * 0.7);
  body.add(barrelPivot);
  const barrelsList = [];
  for (let b = 0; b < barrels; b++) {
    const o = new THREE.Object3D();
    o.position.set((b - (barrels - 1) / 2) * barrelGap, 0, barrelLen / 2);
    barrelPivot.add(o);
    barrelsList.push(o);
  }
  builder.gun(kind, geo, { group, body, barrelPivot });
  return {
    group, body, barrelPivot, barrels: barrelsList, barrelLen, barrelGap,
    currentYaw: def.yawCenter ?? 0, currentPitch: 0, cooldown: 0,
    ...def,
  };
}

// ============================================================================
// 上层建筑零件
// ============================================================================

// 后倾椭圆烟囱（顶部略收 + 深色烟口 + 两舷的蒸汽管）。
function addFunnel(b, x, y, z, r, h, rake = 0.16) {
  // 放样轴是 z；绕 x 转 -90° 把它立起来，再多转一点让顶部向艉倾斜
  const rx = -Math.PI / 2 - rake;
  const oval = (k) => ellipse(r * k, r * 0.72 * k, 16);
  b.add('super', loft([{ z: 0, pts: oval(1.0) }, { z: h * 0.9, pts: oval(0.93) }, { z: h, pts: oval(0.88) }]), x, y, z, { rx, uv: 'keep', uvScale: SUPER_UV });
  // 烟囱口的黑色围板 + 内腔
  b.add('dark', loft([{ z: h * 0.93, pts: oval(0.97) }, { z: h * 1.01, pts: oval(0.93) }]), x, y, z, { rx, uv: 'keep' });
  const topY = y + h * Math.cos(rake);
  const topZ = z - h * Math.sin(rake);
  b.add('dark', new THREE.CylinderGeometry(r * 0.7, r * 0.7, 0.03, 14), x, topY - 0.02, topZ, { sz: 0.72 });
  // 烟囱口：排烟从管口冒出来。r 是管口的半径。
  b.funnels.push({ x, y: topY, z: topZ, r: r * 0.7 });
  // 蒸汽管
  const t = b.batch('trim');
  for (const sx of [-1, 1]) {
    t.tube(x + sx * r * 0.98, y, z + r * 0.1, x + sx * r * 0.98, y + h * 0.82 * Math.cos(rake), z + r * 0.1 - h * 0.82 * Math.sin(rake), r * 0.07, 5);
  }
}

// 桅杆：后倾的单杆 + 两道横桁 + 雷达天线；可带探照灯平台。返回桅顶坐标。
function addMast(b, x, y, z, h, yardW, { platforms = [], radar = true } = {}) {
  const rake = 0.07;
  const t = b.batch('trim');
  const topY = y + Math.cos(rake) * h;
  const topZ = z - Math.sin(rake) * h;
  t.tube(x, y, z, x, topY, topZ, Math.max(0.05, h * 0.006), 6, Math.max(0.07, h * 0.011));
  for (const f of [0.34, 0.56]) {
    const py = y + Math.cos(rake) * h * f;
    const pz = z - Math.sin(rake) * h * f;
    const w = yardW * (1 - f * 0.45);
    b.add('trim', new THREE.BoxGeometry(w, Math.max(0.05, h * 0.008), Math.max(0.05, h * 0.008)), x, py, pz);
    // 天线：从横桁梢端斜拉到桅顶
    for (const sx of [-1, 1]) t.tube(x + sx * w * 0.48, py, pz, x, topY, topZ, 0.012, 3);
  }
  for (const f of platforms) {
    const py = y + Math.cos(rake) * h * f;
    const pz = z - Math.sin(rake) * h * f;
    const w = yardW * 0.42;
    b.add('trim', new THREE.BoxGeometry(w, 0.05, w * 0.34), x, py, pz + w * 0.06);
    addRailing(t, [
      [x - w / 2, py + 0.025, pz - w * 0.11], [x - w / 2, py + 0.025, pz + w * 0.23],
      [x + w / 2, py + 0.025, pz + w * 0.23], [x + w / 2, py + 0.025, pz - w * 0.11],
    ], { spacing: 0.8, heights: [0.45], r: 0.02 });
    // 探照灯（镜筒 + 玻璃镜面）
    for (const sx of [-1, 1]) {
      const lx = x + sx * w * 0.3;
      const lz = pz + w * 0.06;
      b.add('trim', new THREE.BoxGeometry(w * 0.1, 0.05, w * 0.1), lx, py + 0.05, lz);
      b.add('barrel', new THREE.CylinderGeometry(w * 0.075, w * 0.09, w * 0.11, 10), lx, py + 0.14, lz, { rx: Math.PI / 2.4 });
      b.add('glass', new THREE.CylinderGeometry(w * 0.062, w * 0.062, 0.012, 10), lx, py + 0.14 + w * 0.052, lz + w * 0.034, { rx: Math.PI / 2.4 });
    }
  }
  if (radar) {
    b.add('trim', new THREE.BoxGeometry(yardW * 0.30, Math.max(0.12, h * 0.02), Math.max(0.04, h * 0.006)), x, y + Math.cos(rake) * h * 0.80, z - Math.sin(rake) * h * 0.80);
  }
  return { topY, topZ };
}

// 主炮射击指挥仪：带测距仪"两耳"的钟形座。
function addDirector(b, x, y, z, w) {
  const h = w * 0.34;
  b.add('turret', loft([
    { z: -w * 0.22, pts: chamferRect(w * 0.55, h * 0.8, w * 0.03, 0, 0) },
    { z: w * 0.22, pts: chamferRect(w * 0.62, h, w * 0.04, 0, 0) },
  ], { hard: 'all', capStart: true, capEnd: true }), x, y, z);
  b.add('turret', new THREE.CylinderGeometry(w * 0.045, w * 0.045, w * 0.62, 8), x, y + h * 0.82, z, { rz: Math.PI / 2 });
}

// 环视玻璃带（舰桥窗）。
function addGlassBand(b, x, y, z, w, h, l) {
  b.add('glass', new THREE.BoxGeometry(w, h, l), x, y, z);
}

// 救生艇（放样的尖头小艇）+ 吊艇架。
function addBoat(b, x, y, z, r, len, sideSign) {
  const stations = [];
  const n = 9;
  for (let i = 0; i <= n; i++) {
    const u = i / n;
    const k = Math.max(0.06, Math.pow(1 - Math.pow(2 * u - 1, 2), 0.42));
    stations.push({ z: (u - 0.5) * len, pts: ellipse(r * k, r * 0.82 * k, 10) });
  }
  b.add('boat', loft(stations, { capStart: true, capEnd: true }), x, y, z);
  // 艇内的暗色座板
  b.add('dark', new THREE.BoxGeometry(r * 1.2, 0.03, len * 0.8), x, y + r * 0.5, z);
  // 吊艇架：从舱壁伸出、弯到艇上方的两段弯管
  const davitR = Math.max(0.025, r * 0.12);
  const t = b.batch('trim');
  for (const dz of [-len * 0.3, len * 0.3]) {
    const rootX = x - sideSign * r * 1.25;
    t.tube(rootX, y - r * 0.4, z + dz, rootX, y + r * 1.7, z + dz, davitR, 5);
    t.tube(rootX, y + r * 1.7, z + dz, x, y + r * 1.55, z + dz, davitR, 5);
  }
}

// 三联装鱼雷发射管：回旋座 + 三根并排、略微上仰的发射管。
function addTorpedoMount(b, x, y, z, tubeLen, tubeR, facingSign) {
  b.add('turret', new THREE.CylinderGeometry(tubeR * 1.9, tubeR * 2.2, tubeR * 1.1, 12), x, y + tubeR * 0.55, z);
  const tube = new THREE.CylinderGeometry(tubeR, tubeR * 1.06, tubeLen, 10);
  const pitch = 0.07;
  const yaw = facingSign * (Math.PI / 2 + 0.35);
  const dx = Math.sin(yaw);
  const dz = Math.cos(yaw);
  for (let k = 0; k < 3; k++) {
    const off = (k - 1) * tubeR * 2.15;
    // 横向偏移沿垂直于发射方向的向量
    b.add('super', tube, x + dz * off + dx * tubeLen * 0.08, y + tubeR * 1.7 + Math.sin(pitch) * tubeLen * 0.08, z - dx * off + dz * tubeLen * 0.08,
      { rx: Math.PI / 2 - pitch, ry: yaw, uv: 'keep' });
  }
}

// 航行灯（线性 HDR 值）：+x 舷红、-x 舷绿、桅顶 / 艉灯白。
const NAV_PORT = [3.2, 0.12, 0.08];
const NAV_STARBOARD = [0.1, 2.6, 0.7];
const NAV_WHITE = [2.6, 2.5, 2.2];

// 舰艉军旗：旗杆在 u=0 一侧，旗面向艉（-z）展开，顶点着色器里沿 x 摆动。
function addFlag(b, x, y, z, len, h) {
  const geo = new THREE.PlaneGeometry(len, h, 10, 4);
  geo.translate(len / 2, 0, 0);
  geo.rotateY(Math.PI / 2);          // +x → -z：旗面从旗杆伸向艉
  b.mats.flag.uniforms.uLen = { value: len };
  const mesh = new THREE.Mesh(geo, b.mats.flag);
  mesh.position.set(x, y - h / 2 - h * 0.1, z);
  mesh.frustumCulled = false;
  mesh.onBeforeRender = () => {
    b.mats.flag.uniforms.time.value = performance.now() * 0.001;
  };
  b.root.add(mesh);
}

// ============================================================================
// 上层建筑：水面战舰 + 甲板细节
// ============================================================================

// occupied：已占用的甲板位置 [{ x, z, r, main?, front? }]，细节零件要避开。
function buildSurfaceShip(b, cfg, shipClass, deckY, deckYAt, sf, occupied) {
  const L = cfg.length;
  const W = cfg.width;
  const { isBB, isDD, bw, bh, bl } = superstructureDims(cfg, shipClass);
  const s = Math.max(0.35, L / 60);            // 细节尺度系数（以 60m 舰为基准）
  const clear = (x, z, r) => occupied.every((o) => Math.hypot(o.x - x, o.z - z) > o.r + r);
  const trim = b.batch('trim');
  const houseHalf = bw * 0.85 / 2;

  let deckhouseH = cfg.height * 0.9;
  let topY;                 // 最高的舰桥平台（相机高度参考）
  let mastBaseY;
  let mastBaseZ;
  let mastH;

  if (!cfg.hasBridge) {
    // ── 早期小艇（1~3 级）：一间驾驶舱 + 短烟囱 + 短桅 ──
    const base = deckY + 0.1;
    b.add('super', loft([
      { z: -bl * 0.5, pts: chamferRect(bw * 0.7, deckhouseH * 0.92, bw * 0.03, 0, 0) },
      { z: bl * 0.5, pts: chamferRect(bw * 0.9, deckhouseH, bw * 0.04, 0, 0) },
    ], { hard: 'all', capStart: true, capEnd: true }), 0, base, 0);
    addGlassBand(b, 0, base + deckhouseH * 0.76, bl * 0.36, bw * 0.84, deckhouseH * 0.2, bl * 0.12);
    addFunnel(b, 0, base, -bl * 0.62, Math.max(0.12, bw * 0.1), deckhouseH * 0.9, 0.1);
    mastH = L * 0.075;
    mastBaseY = base + deckhouseH;
    addMast(b, 0, mastBaseY, bl * 0.3, mastH, L * 0.12, { radar: false });
    topY = mastBaseY;
    // 着火点：舱室顶上、艏艉甲板
    b.fire(0, base + deckhouseH, 0);
    b.fire(0, deckYAt(L * 0.40), L * 0.40);
    b.fire(0, deckYAt(-L * 0.40), -L * 0.40);
    // 驾驶舱顶两舷的航行灯
    for (const sx of [-1, 1]) {
      b.add('emissive', new THREE.BoxGeometry(s * 0.08, s * 0.1, s * 0.08), sx * bw * 0.42, base + deckhouseH + s * 0.08, bl * 0.36, { color: sx > 0 ? NAV_PORT : NAV_STARBOARD });
    }
  } else {
    deckhouseH = bh * (isBB ? 0.55 : isDD ? 0.48 : 0.5);
    // ── 干舷建筑：前后两端收窄、略低的倒角放样舱室 ──
    const base = deckY + 0.1;
    const full = chamferRect(bw * 0.85, deckhouseH, bw * 0.03, 0, 0);
    const endR = chamferRect(bw * 0.68, deckhouseH * 0.88, bw * 0.03, 0, 0);
    const endF = chamferRect(bw * 0.72, deckhouseH * 0.94, bw * 0.03, 0, 0);
    b.add('super', loft([
      { z: -bl * 0.5, pts: endR }, { z: -bl * 0.42, pts: full }, { z: bl * 0.42, pts: full }, { z: bl * 0.5, pts: endF },
    ], { hard: 'all', capStart: true, capEnd: true }), 0, base, 0);
    const houseTop = base + deckhouseH;

    // 舷侧的窗与门
    const nWin = Math.max(3, Math.round(bl / (L * 0.035)));
    for (const sx of [-1, 1]) {
      for (let i = 0; i < nWin; i++) {
        const z = bl * (0.34 - 0.68 * (i / Math.max(1, nWin - 1)));
        b.add('glass', new THREE.BoxGeometry(0.03, deckhouseH * 0.2, bl * 0.014), sx * (houseHalf + 0.012), base + deckhouseH * 0.66, z);
      }
      for (const z of [bl * 0.3, -bl * 0.2]) {
        b.add('dark', new THREE.BoxGeometry(0.03, deckhouseH * 0.5, bl * 0.02), sx * (houseHalf + 0.012), base + deckhouseH * 0.26, z);
      }
    }

    // ── 舰桥（按舰种分型）+ 舰桥翼 + 航行灯 ──
    const wing = (wingY, wingW, innerHalf, zc, depth) => {
      for (const sx of [-1, 1]) {
        b.add('super', new THREE.BoxGeometry(wingW - innerHalf, 0.06, depth), sx * (wingW + innerHalf) / 2, wingY, zc);
        addRailing(trim, [
          [sx * wingW, wingY + 0.03, zc + depth * 0.5], [sx * wingW, wingY + 0.03, zc - depth * 0.5], [sx * innerHalf, wingY + 0.03, zc - depth * 0.5],
        ], { spacing: L * 0.028, heights: [s * 0.45, s * 0.9], r: s * 0.03 });
        b.add('emissive', new THREE.BoxGeometry(s * 0.08, s * 0.1, s * 0.08), sx * wingW, wingY + s * 1.0, zc, { color: sx > 0 ? NAV_PORT : NAV_STARBOARD });
      }
    };
    // 带倒角与后倾前缘的舰桥塔楼（底部大、顶部小）
    const tower = (w, h, l, x, y, z, winFrac) => {
      b.add('super', loft([
        { z: -l * 0.5, pts: chamferRect(w * 0.88, h, w * 0.05, 0, 0) },
        { z: l * 0.5, pts: chamferRect(w, h, w * 0.07, 0, 0) },
      ], { hard: 'all', capStart: true, capEnd: true }), x, y, z);
      addGlassBand(b, x, y + h * winFrac, z, w * 0.93, h * 0.17, l * 0.99);
    };

    if (isBB) {
      // 宝塔式舰桥：三层收分塔楼 + 顶部指挥仪
      const t2W = bw * 0.68, t2H = bh * 0.5, t2L = bl * 0.34;
      const t3W = bw * 0.52, t3H = bh * 0.34, t3L = bl * 0.22;
      tower(t2W, t2H, t2L, 0, houseTop, bl * 0.22, 0.8);
      const t2Top = houseTop + t2H;
      tower(t3W, t3H, t3L, 0, t2Top, bl * 0.20, 0.74);
      const t3Top = t2Top + t3H;
      const wingY = t2Top + t3H * 0.3;
      wing(wingY, W * 0.46, t3W / 2, bl * 0.20, t3L * 0.7);
      addDirector(b, 0, t3Top, bl * 0.20, t3W * 1.5);
      topY = t3Top;
      mastBaseY = t2Top;
      mastBaseZ = bl * 0.02;
      mastH = bh * 1.3;
      // 双烟囱（前高后低）
      addFunnel(b, 0, houseTop, -bl * 0.12, Math.max(0.32, bw * 0.21), bh * 0.85);
      addFunnel(b, 0, houseTop, -bl * 0.40, Math.max(0.28, bw * 0.18), bh * 0.68);
    } else if (isDD) {
      const brW = bw * 0.72, brH = bh * 0.68, brL = bl * 0.36;
      tower(brW, brH, brL, 0, houseTop, bl * 0.26, 0.8);
      const topH = brH * 0.16;
      b.add('super', new THREE.BoxGeometry(brW * 0.7, topH, brL * 0.6), 0, houseTop + brH + topH / 2, bl * 0.26);
      wing(houseTop + brH * 0.34, W * 0.45, brW * 0.36, bl * 0.26, brL * 0.7);
      addDirector(b, 0, houseTop + brH + topH, bl * 0.26, brW * 1.2);
      topY = houseTop + brH + topH;
      mastBaseY = houseTop + brH;
      mastBaseZ = bl * 0.2;
      mastH = bh * 0.68;
      addFunnel(b, 0, houseTop, -bl * 0.30, Math.max(0.22, bw * 0.17), bh * 0.78);
    } else {
      const fwdW = bw * 0.7, fwdH = bh * 0.8, fwdL = bl * 0.32;
      tower(fwdW, fwdH, fwdL, 0, houseTop, bl * 0.30, 0.8);
      const topH = fwdH * 0.14;
      const capY = houseTop + fwdH;
      b.add('super', new THREE.BoxGeometry(fwdW * 0.72, topH, fwdL * 0.7), 0, capY + topH / 2, bl * 0.30);
      const wingY = capY + topH;
      wing(wingY, W * 0.46, fwdW * 0.36, bl * 0.30, fwdL * 0.7);
      if (cfg.length > 22) addDirector(b, 0, wingY, bl * 0.30, fwdW * 1.25);
      topY = wingY;
      mastBaseY = capY;
      mastBaseZ = bl * 0.06;
      mastH = bh * 0.9;
      addFunnel(b, 0, houseTop, -bl * 0.30, Math.max(0.3, bw * 0.2), bh * 0.75);
    }

    // ── 着火点：干舷建筑顶上两处、艏艉两舷的甲板各一处 ──
    b.fire(-bw * 0.18, houseTop, -bl * 0.05);
    b.fire(bw * 0.18, houseTop, bl * 0.10);
    b.fire(-W * 0.28, deckYAt(-L * 0.33), -L * 0.33);
    b.fire(W * 0.28, deckYAt(-L * 0.33), -L * 0.33);
    b.fire(-W * 0.28, deckYAt(L * 0.36), L * 0.36);
    b.fire(W * 0.28, deckYAt(L * 0.36), L * 0.36);

    // ── 桅杆 + 桅顶白灯 ──
    const mast = addMast(b, 0, mastBaseY, mastBaseZ, mastH, bw * 0.6, { platforms: isBB ? [0.38, 0.55] : [] });
    b.add('emissive', new THREE.BoxGeometry(s * 0.08, s * 0.1, s * 0.08), 0, mast.topY + s * 0.05, mast.topZ, { color: NAV_WHITE });

    // ── 两舷救生艇与救生筏 ──
    const boatR = Math.max(0.12, bw * 0.055);
    const boatL = Math.max(0.5, bl * 0.15);
    const boatSpots = isDD ? [0] : [bl * 0.12, -bl * 0.1];
    for (const sx of [-1, 1]) {
      for (const zz of boatSpots) {
        addBoat(b, sx * (houseHalf + boatR * 0.9 + boatR), base + deckhouseH * 0.22, zz, boatR, boatL, sx);
      }
      for (const zz of [bl * 0.02, -bl * 0.28]) {
        b.add('canvas', new THREE.CylinderGeometry(boatR * 0.9, boatR * 0.9, 0.05, 12), sx * (houseHalf + 0.12), base + deckhouseH * 0.7, zz, { rz: Math.PI / 2, sz: 2.4 });
      }
    }

    // ── 鱼雷发射管（驱逐舰 / 巡洋舰）：装在干舷建筑顶上，朝两舷展开 ──
    const tubes = cfg.torpedoTubeCount || 0;
    if (tubes > 0) {
      const mounts = Math.min(2, Math.ceil(tubes / 3));
      const tubeLen = L * 0.105;
      const tubeR = Math.max(0.09, L * 0.0085);
      const spots = mounts === 1 ? [-bl * 0.04] : [-bl * 0.04, -bl * 0.62];
      for (let i = 0; i < mounts; i++) {
        addTorpedoMount(b, 0, i === 1 ? deckY + 0.1 : houseTop, spots[i], tubeLen, tubeR, i === 0 ? 1 : -1);
      }
    }

    // 防浪板：最前一座主炮前方、人字形的两片挡板
    const frontTurrets = occupied.filter((o) => o.main && o.front);
    if (!isDD && frontTurrets.length) {
      const bwW = Math.max(0.5, W * 0.16);
      const breakwaterZ = Math.max(...frontTurrets.map((o) => o.z + o.r)) + 0.1;
      if (breakwaterZ < L * 0.46) {
        for (const sx of [-1, 1]) {
          b.add('super', new THREE.BoxGeometry(bwW, Math.max(0.3, cfg.height * 0.22), 0.08), sx * bwW * 0.45, deckYAt(breakwaterZ) + Math.max(0.15, cfg.height * 0.11), breakwaterZ, { ry: sx * 0.45, rx: -0.25 });
        }
      }
    }

    // ── 艏部：锚链孔里的锚、锚链、制链器；艏旗杆 ──
    for (const sx of [-1, 1]) {
      const [hx, hy, hz] = sf.point(0.905, 0.78, sx);
      // 锚链孔
      b.add('dark', new THREE.CylinderGeometry(L * 0.011, L * 0.013, 0.06, 10), hx + sx * 0.01, hy, hz, { rz: sx * (Math.PI / 2 - 0.25), ry: -sx * 0.35 });
      // 锚：锚杆 + 锚冠，贴着船体略斜
      b.add('dark', new THREE.BoxGeometry(0.03, L * 0.028, L * 0.009), hx + sx * 0.025, hy - L * 0.012, hz + L * 0.004, { rx: 0.35 });
      b.add('dark', new THREE.BoxGeometry(0.03, L * 0.007, L * 0.02), hx + sx * 0.025, hy - L * 0.025, hz - L * 0.004, { rx: 0.35 });
      const [cx, cy, cz] = sf.deckPoint(0.86, 0.78, sx);
      // 制链器 + 锚链
      b.add('dark', new THREE.BoxGeometry(L * 0.012, L * 0.008, L * 0.016), cx, cy + L * 0.004, cz);
      trim.tube(hx + sx * 0.02, hy + L * 0.01, hz, cx, cy + L * 0.006, cz, L * 0.0018, 4);
    }
    const [jx, jy, jz] = sf.deckPoint(0.975, 0);
    trim.tube(jx, jy, jz, jx, jy + L * 0.035, jz, L * 0.0016, 5);

    // 绞盘（艏部中线，最前一座炮塔之前）
    const capZ = L * 0.445;
    if (clear(0, capZ, L * 0.02)) {
      const cy = deckYAt(capZ);
      b.add('dark', new THREE.CylinderGeometry(L * 0.012, L * 0.014, L * 0.012, 12), 0, cy + L * 0.006, capZ);
      b.add('dark', new THREE.CylinderGeometry(L * 0.007, L * 0.011, L * 0.008, 12), 0, cy + L * 0.016, capZ);
    }

    // 系缆桩（艏艉）与蘑菇形通风筒（两舷）：沿甲板边，避开炮位
    const bollard = new THREE.CylinderGeometry(L * 0.005, L * 0.005, L * 0.011, 8);
    const ventBase = new THREE.CylinderGeometry(L * 0.006, L * 0.007, L * 0.012, 8);
    const ventCap = new THREE.SphereGeometry(L * 0.011, 8, 5, 0, Math.PI * 2, 0, Math.PI / 2);
    for (const t of [0.07, 0.115, 0.16, 0.72, 0.775, 0.83]) {
      for (const sx of [-1, 1]) {
        const [x, y, z] = sf.deckPoint(t, 0.84, sx);
        if (!clear(x, z, L * 0.018)) continue;
        if (t < 0.5) {
          for (const dz of [-L * 0.006, L * 0.006]) b.add('dark', bollard, x, y + L * 0.0055, z + dz);
        } else {
          b.add('super', ventBase, x, y + L * 0.006, z);
          b.add('super', ventCap, x, y + L * 0.012, z);
        }
      }
    }

    // 舰艉：深水炸弹轨 + 滚放的深水炸弹
    if (!isBB) {
      const rackZ = -L * 0.43;
      const rackY = deckYAt(rackZ);
      for (const sx of [-1, 1]) {
        b.add('dark', new THREE.BoxGeometry(0.04, 0.04, L * 0.085), sx * W * 0.13, rackY + 0.03, rackZ);
        for (let k = 0; k < 3; k++) {
          b.add('dark', new THREE.CylinderGeometry(L * 0.0085, L * 0.0085, W * 0.2, 8), 0, rackY + 0.03 + L * 0.0085, rackZ + L * 0.025 - k * L * 0.03, { rz: Math.PI / 2 });
        }
      }
    }
    // 吊杆：从干舷建筑后部斜伸到舷外
    if (!isDD) {
      for (const sx of [-1, 1]) {
        trim.tube(sx * houseHalf, houseTop - deckhouseH * 0.15, -bl * 0.36, sx * houseHalf * 2.2, houseTop + bh * 0.12, -bl * 0.44, L * 0.003, 5);
      }
    }
  }

  // ── 两舷栏杆：沿甲板边线，遇到炮位断开 ──
  for (const sx of [-1, 1]) {
    let run = [];
    const flush = () => {
      if (run.length > 1) addRailing(trim, run, { spacing: L * 0.035, heights: [s * 0.5, s * 1.0], r: s * 0.03 });
      run = [];
    };
    for (let t = 0.035; t <= 0.965; t += 0.03) {
      const [x, y, z] = sf.deckPoint(t, 0.975, sx);
      if (clear(x, z, s * 0.1) || t < 0.045) run.push([x, y + 0.01, z]);
      else flush();
    }
    flush();
  }

  // ── 舰艉旗杆 + 军旗 + 艉灯；艏部舷号 ──
  const [fx, fy, fz] = sf.deckPoint(0.03, 0);
  const staffH = L * 0.07;
  trim.tube(fx, fy, fz, fx, fy + staffH, fz, L * 0.0016, 5);
  b.add('emissive', new THREE.BoxGeometry(s * 0.07, s * 0.07, s * 0.07), fx, fy + staffH * 0.5, fz + s * 0.06, { color: NAV_WHITE });
  addFlag(b, fx, fy + staffH, fz, L * 0.042, L * 0.028);
  if (cfg.hasBridge && b.mats.decal) {
    const mesh = new THREE.Mesh(createBowDecalGeometry(sf, 0.70, 0.11, 0.72, 0.84), b.mats.decal);
    mesh.receiveShadow = true;
    mesh.renderOrder = 2;
    b.root.add(mesh);
  }

  // ── 水下附体：舵、螺旋桨轴与螺旋桨 ──
  const draft = -sf.keelY;
  b.add('dark', new THREE.BoxGeometry(draft * 0.04, draft * 0.55, L * 0.03), 0, -draft * 0.58, -L * 0.455);
  for (const px of L > 14 ? [-1, 1] : [0]) {
    const x = px * W * 0.17;
    const y = -draft * 0.5;
    const z = -L * 0.435;
    trim.tube(px * W * 0.12, -draft * 0.22, -L * 0.35, x, y, z, L * 0.004, 5);
    b.add('dark', new THREE.CylinderGeometry(L * 0.006, L * 0.009, L * 0.018, 8), x, y, z, { rx: Math.PI / 2 });
    for (let k = 0; k < 3; k++) {
      b.add('dark', new THREE.BoxGeometry(L * 0.017, L * 0.003, L * 0.009), x, y, z - L * 0.006, { rz: (k * Math.PI * 2) / 3 });
    }
  }

  return { scopedCameraHeight: Math.max(topY, mastBaseY) + mastH + 1.5 };
}

// ============================================================================
// 上层建筑：航母
// ============================================================================

function buildCarrier(b, cfg, deckY, deckYAt, sf) {
  const L = cfg.length;
  const W = cfg.width;
  const fdW = W * 0.98;
  const fdL = L * 0.95;
  const fdH = 0.4;
  const s = Math.max(0.5, L / 55);
  const deckTop = deckY + fdH + 0.1;
  const half = fdW / 2;
  const trim = b.batch('trim');

  // ── 飞行甲板：两端略收的厚板；顶面单独一张网格（贴图横跨 / 沿船长铺满）──
  const endIn = half * 0.04;
  // 厚板的截面从 y=0 起算，整块放在甲板高度 deckY + 0.1 之上；顶面比甲板面
  // 低 3cm —— 甲板面是单独的一张网格（贴图横跨 / 沿船长铺满），两层几乎
  // 共面会深度冲突，留出的 3cm 正好是甲板边缘的一圈台阶。
  const lip = 0.03;
  const slab = (w) => chamferRect(w, fdH - lip, 0.06, 0, 0);
  b.add('super', loft([
    { z: -fdL / 2, pts: slab(fdW - endIn * 2) }, { z: -fdL / 2 + fdL * 0.03, pts: slab(fdW) },
    { z: fdL / 2 - fdL * 0.03, pts: slab(fdW) }, { z: fdL / 2, pts: slab(fdW - endIn * 2) },
  ], { hard: 'all', capStart: true, capEnd: true }), 0, deckY + 0.1, 0);
  const top = new THREE.BufferGeometry();
  const tp = [];
  const tu = [];
  const ti = [];
  const nz = 12;
  for (let i = 0; i <= nz; i++) {
    const f = i / nz;
    const z = -fdL / 2 + fdL * f;
    const inset = f < 0.03 ? endIn * (1 - f / 0.03) : f > 0.97 ? endIn * ((f - 0.97) / 0.03) : 0;
    tp.push(-(half - inset), 0, z, half - inset, 0, z);
    tu.push(0.0, f, 1.0, f);
  }
  for (let i = 0; i < nz; i++) {
    const a = i * 2;
    const c = a + 2;
    ti.push(a, c, a + 1, a + 1, c, c + 1);
  }
  top.setAttribute('position', new THREE.Float32BufferAttribute(tp, 3));
  top.setAttribute('uv', new THREE.Float32BufferAttribute(tu, 2));
  top.setIndex(ti);
  top.computeVertexNormals();
  const deckMesh = b.mesh(top, 'deck');
  deckMesh.position.y = deckTop;

  // ── 甲板边廊（两舷的走道 + 栏杆）──
  const catwalk = half * 0.085;
  for (const sx of [-1, 1]) {
    b.add('super', new THREE.BoxGeometry(catwalk, 0.05, fdL * 0.9), sx * (half + catwalk * 0.4), deckTop - fdH - 0.04, 0);
    addRailing(trim, [
      [sx * (half + catwalk * 0.9), deckTop - fdH - 0.015, -fdL * 0.45],
      [sx * (half + catwalk * 0.9), deckTop - fdH - 0.015, fdL * 0.45],
    ], { spacing: L * 0.035, heights: [s * 0.5, s * 1.0], r: s * 0.03 });
  }

  // ── 舷侧舰岛：低矮的舱体（前缘后倾）+ 航海舰桥 + 一体的烟囱 + 雷达桅 ──
  const islZ = -L * 0.05;
  const islL = L * 0.13;
  const islandX = fdW * 0.32;
  const islandW = W * 0.16;
  const islandH = cfg.height * 0.8;
  b.add('super', loft([
    { z: -islL * 0.5, pts: chamferRect(islandW * 0.92, islandH * 0.62, islandW * 0.04, 0, 0) },
    { z: islL * 0.38, pts: chamferRect(islandW, islandH * 0.62, islandW * 0.05, 0, 0) },
    { z: islL * 0.5, pts: chamferRect(islandW * 0.7, islandH * 0.40, islandW * 0.04, 0, 0) },
  ], { hard: 'all', capStart: true, capEnd: true }), islandX, deckTop, islZ);
  const islTop = deckTop + islandH * 0.62;
  const brW = islandW * 0.84;
  const brL = islL * 0.52;
  const brH = islandH * 0.26;
  const brZ = islZ + islL * 0.12;
  b.add('super', loft([
    { z: -brL * 0.5, pts: chamferRect(brW * 0.92, brH, brW * 0.04, 0, 0) },
    { z: brL * 0.5, pts: chamferRect(brW, brH, brW * 0.06, 0, 0) },
  ], { hard: 'all', capStart: true, capEnd: true }), islandX, islTop, brZ);
  addGlassBand(b, islandX, islTop + brH * 0.62, brZ, brW * 1.02, brH * 0.36, brL * 1.02);
  const brTop = islTop + brH;
  // 舰桥两翼伸到飞行甲板上方
  for (const sx of [-1, 1]) {
    const wingX = islandX + sx * brW * 0.72;
    b.add('super', new THREE.BoxGeometry(brW * 0.5, 0.05, brL * 0.7), wingX, brTop, brZ);
    const tip = islandX + sx * brW * 0.97;
    addRailing(trim, [[tip, brTop + 0.025, brZ + brL * 0.35], [tip, brTop + 0.025, brZ - brL * 0.35]], { spacing: L * 0.03, heights: [s * 0.45, s * 0.9], r: s * 0.028 });
    b.add('emissive', new THREE.BoxGeometry(s * 0.08, s * 0.1, s * 0.08), tip, brTop + s * 0.95, brZ, { color: sx > 0 ? NAV_PORT : NAV_STARBOARD });
  }
  addFunnel(b, islandX, islTop, islZ - islL * 0.3, Math.max(0.28, islandW * 0.3), islandH * 0.7, 0.12);
  const mastH = islandH * 0.9;
  const mast = addMast(b, islandX, brTop, islZ + islL * 0.3, mastH, islandW * 0.9);
  b.add('emissive', new THREE.BoxGeometry(s * 0.08, s * 0.1, s * 0.08), islandX, mast.topY + s * 0.05, mast.topZ, { color: NAV_WHITE });

  // 舰岛舷外的救生筏与小艇
  const boatR = Math.max(0.12, W * 0.012);
  for (let i = 0; i < 3; i++) {
    b.add('canvas', new THREE.CylinderGeometry(boatR * 1.3, boatR * 1.3, 0.06, 12), islandX - islandW * 0.5 - 0.1, islTop - islandH * 0.12, islZ - islL * 0.3 + i * islL * 0.3, { rz: Math.PI / 2, sz: 2.2 });
  }
  addBoat(b, islandX + islandW * 0.5 + boatR * 2.2, deckTop + boatR * 0.2, islZ - islL * 0.36, boatR * 1.2, islL * 0.3, 1);

  // 着火点：飞行甲板上三处（中线附近，避开两舷的炮座）与舰岛顶上
  b.fire(-fdW * 0.20, deckTop, -fdL * 0.20);
  b.fire(fdW * 0.15, deckTop, fdL * 0.10);
  b.fire(-fdW * 0.10, deckTop, fdL * 0.30);
  b.fire(islandX, islTop, islZ);

  // 机库甲板：舷侧一排深色的大开口
  for (const sx of [-1, 1]) {
    for (let i = 0; i < 4; i++) {
      const [x, y, z] = sf.point(0.22 + (i / 3) * 0.5, 0.82, sx);
      b.add('dark', new THREE.BoxGeometry(0.04, deckY * 0.34, L * 0.055), x + sx * 0.012, y - deckY * 0.12, z);
    }
  }

  // 甲板艉部停放的三架舰载机（静态：机身 + 机翼 + 立尾）
  const parked = (x, z, ry) => {
    const f = L * 0.075;
    const y = deckTop;
    b.batch('boat').tube(x, y + f * 0.14, z, x, y + f * 0.14, z + f, f * 0.03, 6, f * 0.06);
    b.add('boat', new THREE.BoxGeometry(f * 1.2, f * 0.02, f * 0.3), x, y + f * 0.15, z + f * 0.45, { ry });
    b.add('boat', new THREE.BoxGeometry(f * 0.45, f * 0.02, f * 0.2), x, y + f * 0.2, z + f * 0.06, { ry });
    b.add('trim', new THREE.BoxGeometry(0.02, f * 0.16, f * 0.14), x, y + f * 0.24, z + f * 0.06, { ry });
  };
  parked(-fdW * 0.18, -fdL * 0.3, 0.15);
  parked(-fdW * 0.02, -fdL * 0.36, -0.1);
  parked(fdW * 0.12, -fdL * 0.3, 0.25);

  // 艏旗杆；舰艉旗杆 + 军旗 + 艉灯；艏部舷号
  trim.tube(0, deckTop, fdL * 0.49, 0, deckTop + L * 0.03, fdL * 0.49, L * 0.0016, 5);
  const [fx, fy, fz] = sf.deckPoint(0.03, 0);
  const staffH = L * 0.06;
  trim.tube(fx, fy, fz, fx, fy + staffH, fz, L * 0.0016, 5);
  b.add('emissive', new THREE.BoxGeometry(s * 0.07, s * 0.07, s * 0.07), fx, fy + staffH * 0.5, fz + s * 0.06, { color: NAV_WHITE });
  addFlag(b, fx, fy + staffH, fz, L * 0.04, L * 0.026);
  if (b.mats.decal) {
    const mesh = new THREE.Mesh(createBowDecalGeometry(sf, 0.70, 0.11, 0.72, 0.84), b.mats.decal);
    mesh.renderOrder = 2;
    b.root.add(mesh);
  }

  return { scopedCameraHeight: brTop + mastH + 1.5 };
}

// ============================================================================
// 上层建筑：潜艇
// ============================================================================

// 围壳截面（x 横向，另一个轴向在放样后指向艉）。两端半圆，艏端略尖；
// shift 让上层截面向艉后移，形成后倾的前缘。
function sailProfile(w, l, shift = 0) {
  const r = w / 2;
  const hl = l / 2 - r;
  const seg = 4;
  const pts = [];
  for (let i = 0; i <= seg; i++) {           // 艉端半圆
    const a = (i / seg) * Math.PI;
    pts.push([Math.cos(a) * r, hl + Math.sin(a) * r + shift]);
  }
  for (let i = 0; i <= seg; i++) {           // 艏端半圆（略尖）
    const a = Math.PI + (i / seg) * Math.PI;
    pts.push([Math.cos(a) * r, -hl + Math.sin(a) * r * 0.8 + shift]);
  }
  return pts;
}

function buildSubmarine(b, cfg, deckY, draft) {
  const L = cfg.length;
  const W = cfg.width;
  const R = W * 0.42;
  const s = Math.max(0.3, L / 24);

  // ── 耐压舰体：顶平底圆的超椭圆截面沿船长放样，艏圆、艉收细 ──
  const n = 26;
  const stations = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    let k;
    if (t > 0.62) k = Math.max(0.05, Math.pow(1 - Math.pow((t - 0.62) / 0.38, 2), 0.62));
    else if (t < 0.42) k = 1 - 0.78 * Math.pow((0.42 - t) / 0.42, 1.5);
    else k = 1;
    const ry = R * k;
    stations.push({ z: -L / 2 + t * L, pts: superEllipse(R * k * 0.9, ry, 2.6, 22, 0, deckY * 0.25 - ry * 0.18) });
  }
  const hullGeo = loft(stations, { capStart: true, capEnd: true });
  // 贴图 v 按世界高度锚定到水线带
  const pos = hullGeo.attributes.position;
  const uv = hullGeo.attributes.uv;
  for (let i = 0; i < pos.count; i++) {
    uv.setXY(i, (pos.getZ(i) + L / 2) / L, vForY(pos.getY(i), -draft, deckY, -0.9, 0.3));
  }
  b.mesh(hullGeo, 'hull');

  // ── 上层甲板（外壳甲板）+ 两舷的安全索 ──
  const casingY = deckY;
  b.add('super', new THREE.BoxGeometry(W * 0.5, 0.07, L * 0.64), 0, casingY, L * 0.02);
  const trim = b.batch('trim');
  addRailing(trim, [[W * 0.24, casingY + 0.035, -L * 0.29], [W * 0.24, casingY + 0.035, L * 0.33]], { spacing: L * 0.05, heights: [s * 0.45], r: s * 0.025 });
  addRailing(trim, [[-W * 0.24, casingY + 0.035, L * 0.33], [-W * 0.24, casingY + 0.035, -L * 0.29]], { spacing: L * 0.05, heights: [s * 0.45], r: s * 0.025 });

  // ── 指挥塔围壳：沿高度放样，向上收短并向艉后移（前缘后倾）──
  const sailL = L * 0.14;
  const sailW = W * 0.17;
  const sailH = cfg.height * 1.15;
  const sailZ = L * 0.07;
  // 放样轴 z 绕 x 转 -90° 后指向 +y；截面的第二个轴随之指向 -z（艉）
  b.add('super', loft([
    { z: 0, pts: sailProfile(sailW, sailL, 0) },
    { z: sailH * 0.55, pts: sailProfile(sailW * 0.96, sailL * 0.84, sailL * 0.05) },
    { z: sailH, pts: sailProfile(sailW * 0.86, sailL * 0.58, sailL * 0.14) },
  ], { capEnd: true }), 0, casingY + 0.03, sailZ, { rx: -Math.PI / 2, uv: 'keep', uvScale: SUPER_UV });
  const topY = casingY + sailH;
  b.add('glass', new THREE.BoxGeometry(sailW * 0.8, sailH * 0.1, 0.02), 0, casingY + sailH * 0.78, sailZ + sailL * 0.2);
  // 着火点：围壳顶上与外壳甲板艉部
  b.fire(0, topY, sailZ);
  b.fire(0, casingY, -L * 0.22);
  b.fire(0, casingY, L * 0.24);
  // 潜望镜 × 2、通气管、雷达桅
  trim.tube(-sailW * 0.22, topY - 0.02, sailZ + sailL * 0.02, -sailW * 0.22, topY + L * 0.1, sailZ + sailL * 0.02, s * 0.02, 5);
  trim.tube(sailW * 0.18, topY - 0.02, sailZ + sailL * 0.06, sailW * 0.18, topY + L * 0.13, sailZ + sailL * 0.06, s * 0.016, 5);
  trim.tube(-sailW * 0.2, topY - 0.02, sailZ - sailL * 0.2, -sailW * 0.2, topY + L * 0.055, sailZ - sailL * 0.2, s * 0.03, 5);
  b.add('trim', new THREE.BoxGeometry(sailW * 0.5, 0.025, 0.025), 0, topY + L * 0.075, sailZ - sailL * 0.06);

  // ── 艏鱼雷发射管口、艏舵 / 艉舵、方向舵、螺旋桨 ──
  const tubeR = Math.max(0.07, W * 0.045);
  for (let k = 0; k < 4; k++) {
    b.add('dark', new THREE.CylinderGeometry(tubeR, tubeR, 0.04, 10), (k % 2 ? 1 : -1) * tubeR * 1.1, R * 0.15 + (k > 1 ? tubeR * 1.9 : 0), L * 0.455, { rx: Math.PI / 2 });
  }
  for (const sx of [-1, 1]) b.add('super', new THREE.BoxGeometry(W * 0.3, 0.03, L * 0.045), sx * W * 0.3, -R * 0.25, L * 0.36);
  b.add('super', new THREE.BoxGeometry(0.03, R * 0.8, L * 0.05), 0, 0, -L * 0.47);
  for (const sx of [-1, 1]) b.add('super', new THREE.BoxGeometry(W * 0.26, 0.03, L * 0.04), sx * W * 0.22, -R * 0.1, -L * 0.455);
  b.add('dark', new THREE.CylinderGeometry(R * 0.1, R * 0.16, R * 0.3, 8), 0, -R * 0.05, -L * 0.5, { rx: Math.PI / 2 });
  for (let k = 0; k < 3; k++) {
    b.add('dark', new THREE.BoxGeometry(R * 0.42, 0.02, R * 0.14), 0, -R * 0.05, -L * 0.5 - R * 0.12, { rz: (k * Math.PI * 2) / 3 });
  }

  return { scopedCameraHeight: topY + L * 0.14 + 1.0 };
}

// ============================================================================
// 总装
// ============================================================================

// 每个船种的船体放样参数（与旧版一致）。
// 各舰种的船体型线参数。航行水花（wake.js）用它求水线处的船宽。
export function hullOptsFor(shipClass) {
  switch (shipClass) {
    case 'battleship':
      return {
        bowStart: 0.66, bowPow: 1.6, transom: 0.2, sternStart: 0.32, sternPow: 1.5,
        sectionPow: 0.8,
        sheerFwdMul: 0.3, sheerAftMul: 0.08, bowFlare: 0.45, stemRakeMul: 0.022,
        freeboardMul: 0.65, draftMul: 1.0, draftCap: 3.8,
      };
    case 'cruiser':
      return {
        bowStart: 0.6, bowPow: 1.6, transom: 0.32, sternPow: 1.1, sectionPow: 0.72,
        sheerFwdMul: 0.2, sheerAftMul: 0.06, bowFlare: 0.28, stemRakeMul: 0.016,
        freeboardMul: 0.78, draftMul: 0.8, draftCap: 3.2,
      };
    case 'destroyer':
      return {
        bowStart: 0.58, bowPow: 1.75, transom: 0.5, sternPow: 1.3, sectionPow: 0.6,
        sheerFwdMul: 0.15, sheerAftMul: 0.05, bowFlare: 0.18, stemRakeMul: 0.014,
        freeboardMul: 0.76, draftMul: 0.72, draftCap: 2.4,
      };
    case 'submarine':
      return {
        bowStart: 0.7, bowPow: 1.9, transom: 0.28, sternPow: 1.1, sectionPow: 0.55,
        freeboardMul: 0.85, draftMul: 0.85, draftCap: 2.6,
      };
    case 'carrier':
      return {
        bowStart: 0.75, bowPow: 1.6, transom: 0.75, sternPow: 1.3, sectionPow: 0.9,
        sheerFwdMul: 0.04, sheerAftMul: 0.02, freeboardMul: 0.8, draftMul: 0.8, draftCap: 3.4,
      };
    default:
      return {
        sheerFwdMul: 0.12, sheerAftMul: 0.04, bowFlare: 0.15, stemRakeMul: 0.012,
        freeboardMul: 0.85, draftMul: 0.6, draftCap: 2.9,
      };
  }
}

// 组装整舰模型。玩家 Ship 与敌方 EnemyShip 都走这一条路径。模型层级：
//   group（逻辑变换：位置 + 航向）→ inner（浮态：随浪升沉 / 纵摇 / 横摇）→ 网格
// 血条、名牌等由调用方直接挂在 group 下，不随船摇晃。
// 返回：
//   { group, mats, turrets, secondaryTurrets, aaMounts, deckY, hasBridge,
//     scopedCameraHeight, turretSize, funnels, firePoints }
//   funnels / firePoints 是船体坐标（inner 节点下）里的烟囱口与着火点。
export function buildShipModel(cfg, shipClass) {
  const group = new THREE.Group();
  const inner = new THREE.Group();
  group.add(inner);
  const isCarrier = shipClass === 'carrier';
  const isSub = shipClass === 'submarine';
  const mats = createShipMaterials(isCarrier, shipClass);
  const b = new ShipBuilder(inner, mats);
  const hullOpts = hullOptsFor(shipClass);

  // 干舷压缩：甲板高度按船种压低，露水部分更扁更修长；上层建筑尺寸取自
  // cfg.height，不随干舷缩水。下限 1.6m。
  const baseDeckY = cfg.height + 1.0;
  const deckY = Math.max(1.6, baseDeckY * (hullOpts.freeboardMul ?? 0.9));

  // 吃水与水线带锚定（世界米数）：黑色水线带在露水船体上骑得较高，配合
  // 加深的吃水形成"深坐水"的厚重观感；防污漆（暗红）只在船体倾斜或
  // 下沉时露出。
  const bandBot = -Math.min(1.35, Math.max(0.8, 0.35 * baseDeckY));
  const bandTop = Math.min(0.75, Math.max(0.3, 0.15 * baseDeckY));
  const draftMul = hullOpts.draftMul ?? 0.45;
  const draft = Math.min(hullOpts.draftCap ?? 2.9, Math.max(-bandBot + 0.3, draftMul * baseDeckY));
  hullOpts.bandBot = bandBot;
  hullOpts.bandTop = bandTop;
  hullOpts.sheerFwd = (hullOpts.sheerFwdMul ?? 0) * deckY;
  hullOpts.sheerAft = (hullOpts.sheerAftMul ?? 0) * deckY;
  hullOpts.stemRake = (hullOpts.stemRakeMul ?? 0) * cfg.length;

  // 局部甲板高度（z 处）：炮塔 / 防空炮座 / 防浪板都坐在弯曲的甲板线上。
  const deckYAt = (z) => {
    const t = Math.max(0, Math.min(1, (z + cfg.length / 2) / cfg.length));
    return deckY + hullOpts.sheerFwd * sheerRiseFwd(t) + hullOpts.sheerAft * sheerRiseAft(t);
  };

  // ── 船体 ──
  let sf;
  if (isSub) {
    sf = makeHullSurface(cfg.length, cfg.width, deckY, draft, hullOpts);
  } else {
    const hull = createHullGeometry(cfg.length, cfg.width, deckY, draft, hullOpts);
    sf = hull.surface;
    b.mesh(hull.hullGeo, 'hull');
    if (!isCarrier) b.mesh(hull.deckGeo, 'deck');
  }

  // ── 炮位规划（先算位置：甲板细节要避开它们）──
  const barrels = cfg.barrels || 1;
  const turretSize = (0.8 + cfg.width * 0.10) * (cfg.turretMul || 1.0);
  const barrelLen = turretSize * 1.5;
  const barrelGap = turretSize * 0.55;
  const turretDefs = buildTurretDefs(cfg, shipClass);
  const houseHalfX = superstructureDims(cfg, shipClass).bw * 0.85 / 2;
  const secondaryPlan = planSecondaryMounts(cfg, shipClass, hullOpts, turretSize, houseHalfX);
  const aaPlan = planAaMounts(cfg, shipClass, hullOpts, turretSize);

  const occupied = [];
  for (const d of turretDefs) occupied.push({ x: d.x, z: d.z, r: turretSize * 1.75, main: true, front: d.isFront });
  for (const p of secondaryPlan) occupied.push({ x: p.x, z: p.z, r: p.sweep + 0.1 });
  for (const p of aaPlan) occupied.push({ x: p.x, z: p.z, r: p.sweep + 0.1 });

  // ── 上层建筑 + 甲板细节 ──
  let info;
  if (isSub) info = buildSubmarine(b, cfg, deckY, draft);
  else if (isCarrier) info = buildCarrier(b, cfg, deckY, deckYAt, sf);
  else info = buildSurfaceShip(b, cfg, shipClass, deckY, deckYAt, sf, occupied);

  // ── 炮塔（主炮 / 副炮 / 防空炮）：同口径共用几何，走实例化 ──
  const mainGeo = buildGunGeometry(turretSize, barrels, barrelLen, barrelGap, 'main');
  const turrets = [];
  for (const def of turretDefs) {
    // 超射炮塔下的炮座
    if ((def.y || 0) > 0.01) {
      const housingWidth = turretHousingWidth(turretSize, barrels);
      const pedestalH = def.y + 0.15;
      b.add('turret', new THREE.CylinderGeometry(housingWidth * 0.42, housingWidth * 0.5, pedestalH, 16), def.x, deckYAt(def.z) + pedestalH / 2, def.z);
    }
    turrets.push(createMount(b, 'main', mainGeo, turretSize, barrels, barrelLen, barrelGap, def.x, deckYAt(def.z) + 0.15 + (def.y || 0), def.z, {
      yawCenter: def.yawCenter, yawRange: def.yawRange, isFront: def.isFront,
    }));
  }

  const secondaryTurrets = [];
  if (secondaryPlan.length) {
    const p0 = secondaryPlan[0];
    const geo = buildGunGeometry(p0.size, p0.barrels, p0.size * 1.9, p0.size * 0.55, 'secondary');
    for (const p of secondaryPlan) {
      const housingWidth = turretHousingWidth(p.size, p.barrels);
      // 低矮圆形炮座：把炮塔从甲板上撑起
      b.add('turret', new THREE.CylinderGeometry(housingWidth * 0.42, housingWidth * 0.5, p.pedestalH + 0.15, 14), p.x, deckYAt(p.z) + (p.pedestalH - 0.15) / 2, p.z);
      secondaryTurrets.push(createMount(b, 'secondary', geo, p.size, p.barrels, p.size * 1.9, p.size * 0.55, p.x, deckYAt(p.z) + p.pedestalH, p.z, {
        currentYaw: p.sideSign * Math.PI / 2,
        yawCenter: p.sideSign * Math.PI / 2,
        yawRange: SECONDARY_YAW_RANGE,
        side: p.sideSign,
      }));
    }
  }

  const aaMounts = [];
  if (aaPlan.length) {
    const a0 = aaPlan[0];
    const geo = buildGunGeometry(a0.size, 2, a0.size * 2.2, a0.size * 0.42, 'aa');
    for (const p of aaPlan) {
      aaMounts.push(createMount(b, 'aa', geo, p.size, 2, p.size * 2.2, p.size * 0.42, p.x, deckYAt(p.z) + p.mountYOff, p.z, {
        currentYaw: 0, yawCenter: 0, yawRange: Math.PI, side: p.side,
      }));
    }
  }

  b.finish();

  group.userData.hull = createShipFloat(inner, cfg.length, cfg.width, shipClass);
  return {
    group, mats, turrets, secondaryTurrets, aaMounts, deckY,
    hasBridge: isCarrier || (!!cfg.hasBridge && !isSub),
    scopedCameraHeight: info.scopedCameraHeight,
    turretSize,
    funnels: b.funnels,
    firePoints: b.fires,
  };
}

// 释放一艘船的全部几何与材质。材质是每艘船单独实例的（贴图是共享缓存，
// material.dispose() 不会动贴图），所以船没了要逐个释放，否则 GPU 内存会随
// 击沉的船数一直涨。
export function disposeShipMesh(mesh) {
  mesh.traverse((child) => {
    if (child.geometry) child.geometry.dispose();
    const m = child.material;
    if (Array.isArray(m)) for (const x of m) x.dispose();
    else if (m) m.dispose();
  });
}

// ============================================================================
// 阵营文字标记（敌方识别用：船体不分阵营涂装）
// ============================================================================

const _markerTexCache = new Map();

// 生成带描边的文字 Sprite（自动面向相机，depthTest 关闭穿烟可见）。
export function createMarkerSprite(text, fill = '#ff6a55') {
  let tex = _markerTexCache.get(text);
  if (!tex) {
    const W = 256;
    const H = 64;
    let c = null;
    if (typeof document !== 'undefined') {
      c = document.createElement('canvas');
      c.width = W;
      c.height = H;
    }
    if (!c) {
      // 无 DOM 环境（单元测试）：返回无贴图的空白 Sprite，保持调用方可用。
      return new THREE.Sprite(new THREE.SpriteMaterial({ depthTest: false, transparent: true }));
    }
    const ctx = c.getContext('2d');
    ctx.font = 'bold 32px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = 'rgba(15,8,8,0.9)';
    ctx.lineWidth = 6;
    ctx.strokeText(text, W / 2, H / 2 + 2);
    ctx.fillStyle = fill;
    ctx.fillText(text, W / 2, H / 2 + 2);
    tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    _markerTexCache.set(text, tex);
  }
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex,
    depthTest: false,
    transparent: true,
  }));
  sprite.renderOrder = 1002;
  return sprite;
}
