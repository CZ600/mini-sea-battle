import { SoftPool, FirePool, SparkPool, FoamPool, SOFT_KIND, SOFT_CLASS, FIRE_KIND, FOAM_TYPE } from './fx_pools.js';
import { TracerPool } from './tracer.js';
import { GRAPHICS_TIER } from './graphics_settings.js';
import { OCEAN_TIME, oceanHeightAt } from './ocean_waves.js';

// 战斗特效。
//
// 一个场景一份（fxOf），所有引擎、舰船、炮弹共用。它拥有五个池（见
// fx_pools.js），对外提供的是"配方"：调用方只说在哪里发生了什么、有多大，
// 不用管该发多少粒子、什么颜色、活多久：
//
//   explosion()          命中爆炸：舰体 / 地形 / 鱼雷 / 空炸
//   splash()             炮弹落水的水柱
//   underwaterBlast()    深水炸弹在水下炸开
//   foamRing()           水面上扩散开的一圈泡沫
//
// 粒子的数量按两件事缩放：离镜头多远（lod），以及当前画质档位。远处的爆炸
// 省掉火星、碎片、单个水珠这些在那个距离上根本看不见的东西。

export const FX_TUNING = Object.freeze({
  lodNear: 260,          // 米：以内全量
  detailRange: 560,      // 米：以外不再画火星、碎片、单个水珠这类小东西
  density: Object.freeze({ high: 1, medium: 0.72, low: 0.45 }),   // 各画质档位的粒子数量
  pools: Object.freeze({
    soft: Object.freeze({ ambient: 360, burst: 900, fire: 320 }),
    fire: 520, sparks: 640, foam: 560,
  }),
});

// 一发弹的"口径量级"，与炮口效应同一把尺子：高炮 0.2、副炮 0.5、巡洋舰主炮
// 1.3、战列舰主炮 2。爆炸的大小、火星和烟的数量都按它缩放。
const _d = { x: 0, y: 0, z: 0 };
const rnd = Math.random;

// 朝上的半球里取一个随机方向，写进 _d。
function upDir() {
  const y = rnd();
  const a = rnd() * 6.2832;
  const r = Math.sqrt(Math.max(0, 1 - y * y));
  _d.x = r * Math.cos(a);
  _d.y = y;
  _d.z = r * Math.sin(a);
}

// 来弹方向 dir 周围的一个方向：spread = 0 就是 dir 自己，1 是不看的随机方向。
// 火星、碎片顺着来弹方向喷出去，而不是四面均匀地飞。
function aroundDir(dir, spread) {
  upDir();
  if (!dir) return;
  _d.x = dir.x * (1 - spread) + _d.x * spread * 1.4;
  _d.y = Math.abs(dir.y) * (1 - spread) + _d.y * spread * 1.4;
  _d.z = dir.z * (1 - spread) + _d.z * spread * 1.4;
  const m = 1 / (Math.hypot(_d.x, _d.y, _d.z) || 1);
  _d.x *= m; _d.y *= m; _d.z *= m;
}

// 场景的特效系统：第一次用到时建，之后同一个场景里都拿到同一份。
export function fxOf(scene) {
  if (!scene.userData) scene.userData = {};
  let fx = scene.userData._fx;
  if (!fx) fx = scene.userData._fx = new BattleFX(scene);
  return fx;
}

export class BattleFX {
  constructor(scene, opts = {}) {
    this.scene = scene;
    const T = FX_TUNING;
    const soft = opts.soft || T.pools.soft;
    this.soft = new SoftPool(scene, soft);
    this.fire = new FirePool(scene, { fire: opts.fire ?? T.pools.fire });
    this.sparks = new SparkPool(scene, { sparks: opts.sparks ?? T.pools.sparks });
    this.foam = new FoamPool(scene, { foam: opts.foam ?? T.pools.foam });
    this.tracers = new TracerPool(scene, opts.tracers || {});
    // 水珠、碎片落回水面：在那里补一点泡沫
    this.soft.onWaterHit = (x, z, size) => this.foamHit(x, z, size);
    // 海面上的残骸火（船沉下去之后留下的）
    this._wrecks = [];
    // 统计（测试与调试用）
    this.stats = { explosions: 0, splashes: 0 };
  }

  get softCount() { return this.soft.count; }
  get fireCount() { return this.fire.count; }
  get sparkCount() { return this.sparks.count; }
  get foamCount() { return this.foam.count; }

  // 当前画质档位下该画多少粒子。
  get density() {
    return FX_TUNING.density[GRAPHICS_TIER.value] ?? 1;
  }

  camDist(x, z) {
    const cam = this.scene.userData && this.scene.userData._mainCamera;
    return cam ? Math.hypot(cam.position.x - x, cam.position.z - z) : 0;
  }

  // 这个位置上的特效要画多少：1 = 全量，越远越少。没有镜头（单元测试）时全量。
  lod(x, z) {
    const d = this.camDist(x, z);
    const near = FX_TUNING.lodNear;
    const f = d > near ? Math.pow(near / d, 0.6) : 1;
    return f * this.density;
  }

  // 按比例取整后的数量：只要 lod 还大于 0，至少画一个。
  static amount(n, lod) {
    if (n <= 0 || lod <= 0.03) return 0;
    return Math.max(1, Math.round(n * lod));
  }

  // ── 基元 ────────────────────────────────────────────────────────────────

  // 闪光：爆炸最初几十毫秒里那一下刺眼的亮。
  flash(x, y, z, radius, intensity, life) {
    this.fire.spawn(FIRE_KIND.flash, x, y, z, radius, intensity, life, { fall: 2.4 });
  }

  // 一团烟（或尘土 / 蒸汽，看色调）。
  smoke(x, y, z, vx, vy, vz, life, r0, r1, a, tint, o = {}) {
    this.soft.spawn(o.cls ?? SOFT_CLASS.burst, {
      x, y, z, vx, vy, vz, life, r0, r1, a, tint, kind: SOFT_KIND.smoke,
      drag: 1.0, buoy: 1.6, grow: 0.75, fadeIn: 0.04, ...o,
    });
  }

  // 水面上的一点泡沫（水珠落回来、碎片砸进水里）。
  foamHit(x, z, size) {
    if (this.lod(x, z) < 0.55) return;
    const a = rnd() * 6.2832;
    const sp = 0.3 + rnd() * 0.7;
    this.foam.spawn(x, z, Math.cos(a) * sp, Math.sin(a) * sp, 1.4 + rnd() * 1.2, size * (1.1 + rnd() * 0.6), 0.7);
  }

  // 水面上扩散开的一圈泡沫。
  foamRing(x, z, power = 1, o = {}) {
    const lod = this.lod(x, z);
    const n = BattleFX.amount(4 + 6 * power, lod);
    const R = o.radius ?? 0.6 + 0.9 * power;
    const spd = o.speed ?? (1.4 + 1.6 * Math.sqrt(power));
    for (let i = 0; i < n; i++) {
      const a = (i / n) * 6.2832 + rnd() * 0.7;
      const sp = spd * (0.6 + 0.8 * rnd());
      this.foam.spawn(
        x + Math.cos(a) * R * 0.4, z + Math.sin(a) * R * 0.4,
        Math.cos(a) * sp, Math.sin(a) * sp,
        (2.6 + 2.2 * power) * (0.8 + 0.5 * rnd()), (1.1 + 0.9 * power) * (0.8 + 0.5 * rnd()),
      );
    }
  }

  // ── 配方 ────────────────────────────────────────────────────────────────

  // 命中爆炸。kind：
  //   'hull'     炮弹打中舰体：闪光 + 火球 + 火星 + 烟 + 碎片
  //   'ground'   打中地形：尘土色的烟，火很少
  //   'torpedo'  鱼雷命中水线：更大的火球，沿着舰体炸开的水柱
  //   'air'      空炸（高射炮弹）：小而热的闪光，随后是留在空中的黑烟团
  // power 是口径量级（见文件头）；dir 是来弹方向，火星与碎片顺着它喷。
  explosion(x, y, z, kind = 'hull', power = 1, dir = null) {
    this.stats.explosions++;
    this.stats.last = { x, y, z, kind, power };
    const lod = this.lod(x, z);
    if (lod < 0.05) return;
    const P = power;
    const detail = lod > 0.55 && this.camDist(x, z) <= FX_TUNING.detailRange;
    const amt = BattleFX.amount;
    if (kind === 'air') {
      const R = 1.5 + 3.2 * P;                                  // 火球的半径量级
      this.flash(x, y, z, 2.6 + 5 * P, 16, 0.09);
      let n = amt(2 + P, Math.max(lod, 0.6));
      for (let i = 0; i < n; i++) {
        aroundDir(null, 1);
        const sp = (1.5 + 2.5 * P) * (0.5 + rnd());
        this.fire.spawn(FIRE_KIND.fireball, x + _d.x * R * 0.4 * rnd(), y + _d.y * R * 0.4 * rnd(), z + _d.z * R * 0.4 * rnd(),
          R * 2 * (0.8 + 0.4 * rnd()), 3.4, 0.18 + 0.1 * P,
          { vx: _d.x * sp, vy: _d.y * sp, vz: _d.z * sp, s0: 0.3, grow: 9, fall: 1.3, rotV: (rnd() - 0.5) * 3 });
      }
      // 空炸的黑烟团：炸开后很快涨开、停在原地，慢慢地散
      this.smokeBurst(x, y, z, 2 + 3 * P, 0.3 * R, R * 2.6, 1.9 + 0.9 * P, -0.75, null,
        { lod: Math.max(lod, 0.6), speed: 1.5 + 2.5 * P, rise: 0.3, a: 0.62, drag: 1.7, buoy: 0.45, grow: 1.6, fadeIn: 0.04, twoStage: false });
      if (detail) {
        const m = amt(3 + 6 * P, lod);
        for (let i = 0; i < m; i++) {
          aroundDir(null, 1);
          const sp = (7 + 8 * P) * (0.4 + 0.6 * rnd());
          this.sparks.spawn(x, y, z, _d.x * sp, (rnd() * 2 - 1) * sp, _d.z * sp,
            0.3 + 0.5 * rnd(), 0.14, 3.2, 0.4);
        }
      }
      return;
    }

    if (kind === 'ground') {
      const R = 1.6 + 1.8 * P;
      this.flash(x, y, z, 2.6 + 3 * P, 14 + 6 * P, 0.1);
      let n = amt(1 + P, lod);
      for (let i = 0; i < n; i++) {
        aroundDir(null, 1);
        this.fire.spawn(FIRE_KIND.fireball, x + _d.x * R * 0.5 * rnd(), y + 0.3, z + _d.z * R * 0.5 * rnd(),
          R * 1.8 * (0.8 + 0.4 * rnd()), 3.0, 0.22 + 0.08 * P,
          { vx: _d.x * 2.5, vy: 1.5 + rnd() * 2.5, vz: _d.z * 2.5, s0: 0.3, grow: 7, fall: 1.4, rotV: (rnd() - 0.5) * 3 });
      }
      // 尘土：土黄色的烟，比火药烟多，慢慢扬起来
      n = amt(5 + 7 * P, lod);
      for (let i = 0; i < n; i++) {
        aroundDir(null, 1);
        const sp = 1.5 + rnd() * 3;
        this.smoke(x + _d.x * R * 0.5 * rnd(), y + 0.3, z + _d.z * R * 0.5 * rnd(), _d.x * sp, 2 + rnd() * 3.5, _d.z * sp,
          3 + rnd() * 2.5, 0.4 + 0.3 * P, (4 + 3.5 * P) * (0.8 + 0.5 * rnd()), 0.48, 0.85 + 0.15 * rnd(),
          { drag: 0.9, buoy: 1.2, grow: 0.6 });
      }
      if (detail) {
        const m = amt(4 + 6 * P, lod);
        for (let i = 0; i < m; i++) {
          aroundDir(null, 1);
          const sp = (6 + 7 * P) * (0.4 + 0.6 * rnd());
          this._debris(x, y + 0.3, z, _d.x * sp, _d.y * sp + 3.5, _d.z * sp, 0.16 + 0.12 * P);
        }
      }
      return;
    }

    if (kind === 'torpedo') {
      const R = 3.2 + 2.4 * P;
      this.flash(x, y, z, R * 2.8, 30, 0.17);
      let n = amt(3 + 2 * P, lod);
      for (let i = 0; i < n; i++) {
        aroundDir(null, 1);
        const sp = 2.5 + rnd() * 3.5;
        this.fire.spawn(FIRE_KIND.fireball, x + _d.x * R * 0.5 * rnd(), y + 0.6 + _d.y * R * 0.4 * rnd(), z + _d.z * R * 0.5 * rnd(),
          R * 2 * (0.8 + 0.4 * rnd()), 4.0, 0.4 + 0.15 * P,
          { vx: _d.x * sp, vy: _d.y * sp + 2, vz: _d.z * sp, s0: 0.8, grow: 6, fall: 1.1, rotV: (rnd() - 0.5) * 2.5 });
      }
      // 燃油的烟
      this.smokeBurst(x, y + 1, z, 5 + 4 * P, R * 0.6, R * 2.4, 4 + P, -0.7, null,
        { lod, speed: 3, rise: 4, a: 0.55, buoy: 2.8, fadeIn: 0.2 });
      // 水线上的爆炸把海面一并掀开
      this.splash(x, z, 2.2 + 0.8 * P, { y0: 0.2 });
      this.foamRing(x, z, 2.4 * P);
      if (detail) {
        let m = amt(10 + 10 * P, lod);
        for (let i = 0; i < m; i++) {
          aroundDir(null, 1);
          const sp = (9 + 12 * P) * (0.4 + 0.6 * rnd());
          this.sparks.spawn(x, y + 0.5, z, _d.x * sp, _d.y * sp + 3, _d.z * sp, 0.4 + 0.6 * rnd(), 0.2, 3.4, 1);
        }
        m = amt(4 + 4 * P, lod);
        for (let i = 0; i < m; i++) {
          aroundDir(null, 1);
          const sp = (6 + 8 * P) * (0.4 + 0.6 * rnd());
          this._debris(x, y + 0.5, z, _d.x * sp, _d.y * sp + 4, _d.z * sp, 0.14 + 0.1 * P * rnd());
        }
      }
      return;
    }

    // 'hull'
    const R = 2.6 + 2.6 * P;                                    // 火球的半径量级
    this.flash(x, y, z, R * 2.2, 26 + 14 * P, 0.11 + 0.04 * P);
    // 火球：几团错开的火，顺着来弹方向喷
    let n = amt(3 + 2.5 * P, lod);
    for (let i = 0; i < n; i++) {
      aroundDir(dir, 0.7);
      const sp = (3 + 3 * P) * (0.4 + 0.6 * rnd());
      const off = 0.5 * R * rnd();
      this.fire.spawn(FIRE_KIND.fireball, x + _d.x * off, y + _d.y * off + 0.3, z + _d.z * off,
        R * 1.5 * (0.75 + 0.4 * rnd()), 3.4 + 2.6 * P, 0.28 + 0.12 * P + 0.08 * rnd(),
        { vx: _d.x * sp, vy: _d.y * sp + 1.5, vz: _d.z * sp, s0: 0.5 * R, grow: 7, fall: 1.1, rotV: (rnd() - 0.5) * 2 });
    }
    // 火药烟：先浅后深，往上走
    this.smokeBurst(x, y + 0.3, z, 3 + 4 * P, R * 0.6, R * 2.2, 3 + 0.8 * P, -0.55, dir,
      { lod, speed: 2.5 + P, rise: 1.5, a: 0.5 });
    if (detail) {
      let m = amt(10 + 14 * P, lod);
      for (let i = 0; i < m; i++) {
        aroundDir(dir, 0.9);
        const sp = (9 + 14 * P) * (0.35 + 0.65 * rnd());
        this.sparks.spawn(x, y, z, _d.x * sp, _d.y * sp + 2, _d.z * sp, 0.35 + 0.6 * rnd(), 0.16 + 0.08 * P, 3 + 2 * P, 1);
      }
      m = amt(3 + 4 * P, lod);
      for (let i = 0; i < m; i++) {
        aroundDir(dir, 0.8);
        const sp = (6 + 8 * P) * (0.4 + 0.6 * rnd());
        this._debris(x, y, z, _d.x * sp, _d.y * sp + 3, _d.z * sp, (0.14 + 0.1 * P) * (0.7 + 0.6 * rnd()));
      }
    }
  }

  // 一股烟：n 个烟团从半径 spread 的球里长出来，顺着 dir（或四面八方）散开、
  // 往上升。分先后两批：先是浅色的（立刻就有，散得快），随后深色的那批才
  // 浮现出来 —— 爆炸的烟是从火里长出来、逐渐变深的，不是一开始就一团黑。
  // tint 是深色那批的色调；size 是烟团最终的宽度（米）；life 是深色那批的寿命。
  // twoStage = false 时只有深色的一批（高射炮弹空炸的黑烟团从头黑到尾）。
  smokeBurst(x, y, z, n, spread, size, life, tint, dir, o = {}) {
    const m = BattleFX.amount(n, o.lod ?? 1);
    const speed = o.speed ?? 2.5;
    const rise = o.rise ?? 1.5;
    const a = o.a ?? 0.5;
    for (let i = 0; i < m; i++) {
      aroundDir(dir, 0.9);
      const sp = speed * (0.4 + 0.8 * rnd());
      const off = spread * rnd();
      const dark = o.twoStage === false || i % 2 === 0;
      this.smoke(x + _d.x * off, y + _d.y * off, z + _d.z * off, _d.x * sp, _d.y * sp + rise, _d.z * sp,
        life * (dark ? 0.85 + 0.4 * rnd() : 0.4 + 0.2 * rnd()),
        size * 0.16, size * (0.8 + 0.5 * rnd()), a * (dark ? 1 : 0.7),
        (dark ? tint : tint * 0.25) + (rnd() - 0.5) * 0.2,
        { drag: o.drag ?? 1.0, buoy: o.buoy ?? 1.6, grow: o.grow ?? 0.75, fadeIn: dark ? (o.fadeIn ?? 0.45) : 0.04 });
    }
  }

  // 一块深色的碎片：抛物线飞出去，落进水里溅一点泡沫。
  _debris(x, y, z, vx, vy, vz, r) {
    this.soft.spawn(SOFT_CLASS.burst, {
      x, y, z, vx, vy, vz, life: 2.6, r0: r, r1: r, a: 1, kind: SOFT_KIND.debris,
      drag: 0.3, grav: 0.9, rotV: (rnd() - 0.5) * 12,
    });
  }

  // 炮弹落水：一根水柱冲上去、涨开、塌下来，四周甩出水珠，水面上留下一圈
  // 泡沫。power 是口径量级（高炮 0.25、副炮 0.6、战列舰主炮 2）。
  splash(x, z, power = 1, o = {}) {
    this.stats.splashes++;
    const lod = this.lod(x, z);
    if (lod < 0.05) return;
    const S = power;
    const y0 = o.y0 ?? 0;
    const amt = BattleFX.amount;
    const detail = lod > 0.55 && this.camDist(x, z) <= FX_TUNING.detailRange;

    // 水柱：竖长的水团冲上去，越往上越宽，然后塌回来
    let n = amt(4 + 4 * S, lod);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832;
      const rr = 0.5 * S * rnd();
      const spread = 0.5 + S;
      const g = 0.8 + 0.4 * rnd();
      this.soft.spawn(SOFT_CLASS.burst, {
        x: x + Math.cos(a) * rr, y: y0, z: z + Math.sin(a) * rr,
        vx: Math.cos(a) * spread * rnd(), vy: (7 + 5.5 * S) * (0.75 + 0.5 * rnd()), vz: Math.sin(a) * spread * rnd(),
        life: (0.9 + 0.35 * S) * (0.85 + 0.3 * rnd()),
        r0: [0.9 * S, 1.3 * S], r1: [3.8 * S * g, (8 + 5.5 * S) * g],
        a: 0.78, kind: SOFT_KIND.spray, drag: 0.95, grav: 2.6, grow: 1.6, fadeIn: 0.05, erode: 0.05,
      });
    }
    // 柱顶翻卷的"花菜"：几团跟着冲上去、涨得比柱子快的水团
    n = amt(2 + 2.5 * S, lod);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832;
      const sp = (0.8 + 0.6 * S) * rnd();
      this.soft.spawn(SOFT_CLASS.burst, {
        x: x + Math.cos(a) * 0.5 * S, y: y0 + 0.8 * S, z: z + Math.sin(a) * 0.5 * S,
        vx: Math.cos(a) * sp, vy: (6 + 5 * S) * (0.85 + 0.3 * rnd()), vz: Math.sin(a) * sp,
        life: (1.0 + 0.3 * S) * (0.85 + 0.3 * rnd()),
        r0: 0.6 * S, r1: 2.6 * S * (0.8 + 0.4 * rnd()),
        a: 0.6, kind: SOFT_KIND.spray, drag: 1.0, grav: 3.0, grow: 1.5, fadeIn: 0.12, erode: 0.06,
      });
    }
    // 柱脚翻起来的一圈白浪
    n = amt(2 + 3 * S, lod);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832;
      const sp = (1.2 + 2.2 * Math.sqrt(S)) * rnd();
      this.soft.spawn(SOFT_CLASS.burst, {
        x, y: y0 + 0.25 * S, z, vx: Math.cos(a) * sp, vy: 1 + rnd() * 1.5, vz: Math.sin(a) * sp,
        life: 1.3 * (0.85 + 0.3 * rnd()), r0: 0.8 * S, r1: 3.2 * S * (0.8 + 0.4 * rnd()),
        a: 0.5, kind: SOFT_KIND.spray, drag: 1.3, buoy: 0.6, grow: 1.4, fadeIn: 0.06, erode: 0.08,
      });
    }
    if (detail) {
      // 甩出去的水珠：抛物线，落回水面
      n = amt(10 + 16 * S, lod);
      for (let i = 0; i < n; i++) {
        const a = rnd() * 6.2832;
        const e = (50 + rnd() * 35) * 0.0174533;
        const v = (7 + 5 * S) * (0.6 + 0.7 * rnd());
        const size = (0.4 + 0.3 * rnd()) * Math.pow(S, 0.7);
        this.soft.spawn(SOFT_CLASS.burst, {
          x, y: y0 + 0.2, z,
          vx: Math.cos(a) * Math.cos(e) * v, vy: Math.sin(e) * v, vz: Math.sin(a) * Math.cos(e) * v,
          life: 2.4, r0: size, r1: size, a: 0.9, kind: SOFT_KIND.spray,
          drag: 0.2, grav: 1, grow: 0, fadeIn: 0.03, erode: 0.03, stretch: 0.05,
        });
      }
    }
    // 水雾：又大又淡（也是水，只是薄）
    n = amt(1 + 2 * S, lod);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832;
      this.smoke(x + Math.cos(a) * 0.5 * S, y0 + 0.6 * S, z + Math.sin(a) * 0.5 * S,
        Math.cos(a) * 0.6, 1, Math.sin(a) * 0.6, 1.8 * (0.8 + 0.4 * rnd()),
        1.4 * S, 4.5 * S * (0.8 + 0.4 * rnd()), 0.2, 0, { drag: 1.2, buoy: 0.8, grow: 1.0, kind: SOFT_KIND.spray });
    }
    this.foamRing(x, z, S);
  }

  // 深水炸弹在水下炸开：先是一团透过水面的亮光，然后整片水面鼓起来，炸成
  // 一大蓬白浪，留下一大片慢慢散开的泡沫。
  underwaterBlast(x, z, power = 1) {
    const lod = this.lod(x, z);
    if (lod < 0.05) return;
    const P = power;
    const amt = BattleFX.amount;
    this.flash(x, 0.3, z, 5 + 4 * P, 5, 0.22);
    // 鼓起的水穹：朝各个方向掀开的大水团
    let n = amt(7 + 6 * P, lod);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832;
      const e = (15 + rnd() * 55) * 0.0174533;
      const v = (5 + 3.5 * P) * (0.7 + 0.5 * rnd());
      this.soft.spawn(SOFT_CLASS.burst, {
        x, y: 0.3, z,
        vx: Math.cos(a) * Math.cos(e) * v, vy: Math.sin(e) * v, vz: Math.sin(a) * Math.cos(e) * v,
        life: 1.3 + 0.3 * P, r0: [1.2 * P, 1.0 * P],
        r1: [(4.5 + 2.5 * P) * (0.8 + 0.4 * rnd()), (3.5 + 2 * P) * (0.8 + 0.4 * rnd())],
        a: 0.6, kind: SOFT_KIND.spray, drag: 1.5, grav: 2.2, grow: 1.5, fadeIn: 0.06, erode: 0.1,
      });
    }
    // 中央的水柱比任何炮弹落水都高
    this.splash(x, z, 2.6 + 0.9 * P, { y0: 0.2 });
    this.foamRing(x, z, 2.4 + P, { radius: 1.6 + P, speed: 5 + 1.6 * P });
    // 贴着水面的水雾
    n = amt(3 + 3 * P, lod);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832;
      const sp = 1.5 + rnd() * 2.5;
      this.foam.spawn(x, z, Math.cos(a) * sp, Math.sin(a) * sp, 2.2 + rnd() * 1.5, 4 + 3 * P, 0.5, FOAM_TYPE.mist);
    }
  }

  // 船沉下去之后留在海面上的残骸：漂着油火、冒着黑烟，过一会儿自己熄掉。
  // 它不跟着任何船走，所以由特效系统自己记着。
  wreck(x, z, radius, life) {
    this._wrecks.push({ x, z, r: radius, t: 0, life, flame: 0, smoke: 0 });
  }

  _tickWrecks(dt) {
    const list = this._wrecks;
    for (let i = list.length - 1; i >= 0; i--) {
      const w = list[i];
      w.t += dt;
      if (w.t >= w.life) { list.splice(i, 1); continue; }
      const lod = this.lod(w.x, w.z);
      const fade = Math.min(1, (w.life - w.t) / 3);      // 最后三秒逐渐熄灭
      w.flame += 16 * lod * fade * dt;
      while (w.flame >= 1) {
        w.flame -= 1;
        const a = rnd() * 6.2832;
        const rr = w.r * Math.sqrt(rnd());
        const x = w.x + Math.cos(a) * rr;
        const z = w.z + Math.sin(a) * rr;
        // 油漂在波面上：火苗从当前波面高度往上烧，不然会被浪盖住
        this.fire.spawn(FIRE_KIND.flame, x, oceanHeightAt(x, z, OCEAN_TIME.value) + 0.15, z,
          0.6 + rnd() * 0.7, 1.7 + rnd() * 0.7, 0.45 + rnd() * 0.3,
          { aspect: 1.5, vx: (rnd() - 0.5) * 1.5, vy: 0.8 + rnd() * 1.2, vz: (rnd() - 0.5) * 1.5, fall: 1.5, fadeIn: 0.06 });
      }
      w.smoke += 3.0 * lod * fade * dt;
      while (w.smoke >= 1) {
        w.smoke -= 1;
        const a = rnd() * 6.2832;
        const rr = w.r * rnd();
        this.smoke(w.x + Math.cos(a) * rr, 0.6, w.z + Math.sin(a) * rr,
          (rnd() - 0.5) * 1.2, 2.2 + rnd() * 1.4, (rnd() - 0.5) * 1.2, 4.5 + rnd() * 2,
          0.6, 4.5 + rnd() * 2, 0.4, -0.7 - 0.2 * rnd(), { drag: 0.8, buoy: 2.4, grow: 0.55, fadeIn: 0.2, vdrag: 1.4 });
      }
    }
  }

  // 清场：所有在飞的粒子、曳光带与残骸火立即消失（新一局开始之前）。
  clear() {
    this.soft.clear();
    this.fire.clear();
    this.sparks.clear();
    this.foam.clear();
    this.tracers.clear();
    this._wrecks.length = 0;
  }

  update(dt) {
    if (dt > 0.1) dt = 0.1;
    this._tickWrecks(dt);
    this.soft.update(dt);
    this.fire.update(dt);
    this.sparks.update(dt);
    this.foam.update(dt);
    this.tracers.update(dt);
  }

  dispose() {
    this.soft.dispose();
    this.fire.dispose();
    this.sparks.dispose();
    this.foam.dispose();
    this.tracers.dispose();
    if (this.scene.userData._fx === this) this.scene.userData._fx = null;
  }
}
