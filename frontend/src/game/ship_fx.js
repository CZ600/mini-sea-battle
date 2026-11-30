import * as THREE from 'three';
import { WIND } from './ocean_waves.js';
import { fxOf } from './fx.js';
import { SOFT_KIND, SOFT_CLASS, FIRE_KIND } from './fx_pools.js';
import { hullHalfBeamFraction, hullOptsFor } from './ship_model.js';

// 挂在一艘船上的特效状态：烟囱排烟、损伤火焰、沉没。它不拥有任何网格 —— 粒子
// 都发到场景共用的特效池里（fx.js），这里只记"该在哪儿、以什么速率发"。
// 玩家船（ship.js）与 AI 舰船（enemy.js）共用同一套。
//
//   new ShipFX(fx, mesh, { funnels, firePoints, length, width, shipClass, deckY })
//   shipFx.tick(dt, st)   每帧；st = { x, z, heading, velocityHeading, speed,
//                                 maxSpeed, dive, hpFrac, alive, player,
//                                 sinkProgress, lowSide }
//
// funnels / firePoints 是建模器登记的烟囱口与着火点（船体坐标，挂在随浪摇晃
// 的 inner 节点下），所以烟从管口冒出来、火在甲板上烧，船怎么晃它们怎么跟。

export const SHIP_FX_TUNING = Object.freeze({
  // 烟囱排烟。方括号里是 [停船, 全速]：锅炉负荷随航速变，烟也就跟着变。
  funnelRate: [7, 16],        // 每秒每根烟囱冒出几个烟团
  funnelExit: [2.8, 4.8],     // 米/秒：烟气冲出管口的速度
  funnelRise: [2.2, 0.25],    // 米/秒：冲劲过去之后继续上升的速度。停船时热气
                              // 笔直往上升；全速时烟被船拖着走，贴着船尾低低地拖出去
  funnelSize: [2.6, 4.4],     // 米：烟团最终的宽度（再按烟囱口径缩放）
  funnelAlpha: [0.28, 0.42],  // 单个烟团的不透明度：烟要看得见，又不能挡住镜头
  funnelTint: [0.3, -0.35],   // 色调：低速是灰白偏黄的淡烟，全速是黑烟
  funnelLife: [3.4, 4.2],     // 秒
  funnelCarry: 0.55,          // 1/秒：烟气相对空气的水平速度衰减率（越小拖得越长）
  funnelExitDrag: 2.2,        // 1/秒：冲出管口后的垂直速度衰减率
  funnelRange: 650,           // 米：其他舰船离镜头超过这个距离就不再冒烟
  // 损伤火焰
  fireThreshold: 0.5,         // 血量低于 50%：着火
  criticalThreshold: 0.2,     // 低于 20%：火势更大
  fireAnchors: [2, 4],        // 两档火势各有几处着火点
  fireScale: [1.5, 2.6],      // 每处火的大小（火舌高 1.5 ~ 2.5 米 / 3 ~ 5 米）
  // 沉没
  sinkTime: [5.5, 8.5],       // 秒：小艇 / 大舰从开始下沉到完全没入
  sinkRoll: [0.16, 0.36],     // 弧度：最终的横倾
  sinkTrim: [0.04, 0.13],     // 弧度：最终的纵倾
  sinkBursts: [3, 6],         // 殉爆的次数（含最初的那一下）
  wreckFire: [5, 9],          // 秒：船没入之后，海面上的油火还能烧多久
});

const _v = new THREE.Vector3();
const lerp = (r, t) => r[0] + (r[1] - r[0]) * t;
const rnd = Math.random;

// ── 沉没时船体的姿态 ───────────────────────────────────────────────────────

// 真实的舰船沉没：先是向一侧歪、艏或艉先沉，中间可能停顿一下，最后整船被
// 拖下去。这里用一条"先慢后快"的曲线近似：深度按 u^1.7 增长（u 是时间占比），
// 横倾与纵倾随着下沉逐渐加大，最初两三秒还带着进水后的左右摇晃。
// 每次沉没随机一份：往哪边歪、艏艉谁先沉、歪多少、沉多久。
export class SinkMotion {
  constructor() {
    this.active = false;
    this.t = 0;
    this.duration = 1;
    this.depth = 1;
    this.rollDir = 1;
    this.roll = 0;
    this.trimDir = 1;
    this.trim = 0;
    this.phase = 0;
  }

  // length：船长（米）；deckY：甲板高度（米，船体坐标）。大舰沉得慢一些。
  start(length, deckY) {
    const T = SHIP_FX_TUNING;
    const big = Math.max(0, Math.min(1, (length - 15) / 40));
    this.t = 0;
    this.active = true;
    this.duration = lerp(T.sinkTime, big) * (0.9 + rnd() * 0.2);
    this.depth = deckY + 3.0;                 // 甲板没入水中 3 米
    this.rollDir = rnd() < 0.5 ? -1 : 1;
    this.roll = T.sinkRoll[0] + rnd() * (T.sinkRoll[1] - T.sinkRoll[0]);
    this.trimDir = rnd() < 0.5 ? -1 : 1;      // +1：艉先沉
    this.trim = T.sinkTrim[0] + rnd() * (T.sinkTrim[1] - T.sinkTrim[0]);
    this.phase = rnd() * 6.2832;
  }

  advance(dt) { this.t += dt; }

  get progress() { return Math.min(1, this.t / this.duration); }
  get done() { return this.t >= this.duration; }

  // 横倾后没入水中的那一舷（船体坐标 x 的符号：+ 是左舷）—— 那里翻涌得最厉害。
  get lowSide() { return this.rollDir > 0 ? -1 : 1; }

  // 当前的 { depth, pitch, roll }：下沉深度（米）、纵倾与横倾（弧度）。
  pose() {
    const u = this.progress;
    const wobble = Math.sin(this.t * 2.6 + this.phase) * 0.035 * Math.max(0, 1 - u * 3);
    return {
      depth: this.depth * Math.pow(u, 1.7),
      pitch: this.trimDir * this.trim * u,
      roll: this.rollDir * this.roll * Math.pow(u, 1.2) + wobble,
    };
  }
}

// 把沉没姿态写到船的 group 上。欧拉顺序用 YXZ：先航向、再纵倾、最后横倾，
// 纵倾与横倾才是绕船自己的横轴与纵轴转（默认的 XYZ 顺序下 rotation.x 绕的是
// 世界的 x 轴，船头朝向一变，"艏先沉"就成了横着歪）。
export function applySinkPose(mesh, heading, p) {
  mesh.rotation.order = 'YXZ';
  mesh.rotation.set(p.pitch, heading, p.roll);
  mesh.position.y = -p.depth;
}

// 船重新浮起来（联机重生）：姿态复位。
export function clearSinkPose(mesh, heading) {
  mesh.rotation.order = 'YXZ';
  mesh.rotation.set(0, heading, 0);
  mesh.position.y = 0;
}

// ── 每艘船一份的特效状态 ───────────────────────────────────────────────────

const newFire = (p, scale) => ({ x: p.x, y: p.y, z: p.z, scale, flame: 0, smoke: 0, ember: 0, glow: 0 });

export class ShipFX {
  constructor(fx, mesh, info) {
    this.fx = fx;
    this._anchors = [];       // 正在烧的火
    this._level = 0;          // 0 没火 / 1 着火 / 2 大火
    this._sink = null;
    this._order = null;
    this.setModel(mesh, info);
  }

  // 换了模型（升级）之后重新登记烟囱口与着火点。
  setModel(mesh, info) {
    this.mesh = mesh;
    this.inner = (mesh.userData.hull && mesh.userData.hull.inner) || mesh;
    this.funnels = info.funnels || [];
    this.firePoints = info.firePoints || [];
    this.length = info.length || 10;
    this.width = info.width || 3;
    this.deckY = info.deckY ?? 2;
    this.hullOpts = hullOptsFor(info.shipClass);
    this._funnelAcc = new Float32Array(this.funnels.length);
    if (!this._order || this._order.length !== this.firePoints.length) {
      // 着火点的先后顺序每艘船随机一次：同样的伤，火烧在哪儿不一样
      this._order = this.firePoints.map((_, i) => i);
      for (let i = this._order.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        const tmp = this._order[i];
        this._order[i] = this._order[j];
        this._order[j] = tmp;
      }
    }
    // 旧模型上的火作废；下一帧按当前血量重新点起来
    this._anchors.length = 0;
    this._level = -1;
  }

  get fireLevel() { return Math.max(0, this._level); }
  get fireCount() { return this._anchors.length; }
  get sinking() { return !!this._sink && !this._sink.done; }
  get sunk() { return !!this._sink && this._sink.done; }

  // 血量比例 → 火势等级。
  static levelFor(hpFrac) {
    const T = SHIP_FX_TUNING;
    if (!(hpFrac < T.fireThreshold)) return 0;
    return hpFrac < T.criticalThreshold ? 2 : 1;
  }

  tick(dt, st) {
    if (st.alive) {
      this._tickFunnel(dt, st);
      this._setDamage(st.hpFrac ?? 1);
      this._tickFires(dt, st, 1);
    } else if (this._sink && !this._sink.done) {
      this._tickSinking(dt, st);
    }
  }

  // ── 烟囱排烟 ─────────────────────────────────────────────────────────────

  // 其他舰船的烟：离镜头越远越少，出了范围就不冒了。玩家的船始终冒。
  _funnelLod(st) {
    if (st.player) return 1;
    const d = this.fx.camDist(st.x, st.z);
    const R = SHIP_FX_TUNING.funnelRange;
    return d >= R ? 0 : Math.pow(1 - d / R, 0.7) * this.fx.density;
  }

  _tickFunnel(dt, st) {
    const n = this.funnels.length;
    if (n === 0 || (st.dive || 0) > 0.3) return;
    const k = this._funnelLod(st);
    if (k <= 0.01) return;
    const T = SHIP_FX_TUNING;
    const speed = Math.abs(st.speed || 0);
    const s = Math.min(1, speed / (st.maxSpeed || 16.67));      // 锅炉负荷 ≈ 航速比
    const rate = lerp(T.funnelRate, s) * k;
    const vh = st.velocityHeading ?? st.heading;
    const sinV = Math.sin(vh);
    const cosV = Math.cos(vh);
    // 烟囱口跟着船的浮态（升沉、摇晃）走
    this.inner.updateWorldMatrix(true, false);
    for (let i = 0; i < n; i++) {
      const acc = (this._funnelAcc[i] += rate * dt);
      if (acc < 1) continue;
      const count = Math.min(Math.floor(acc), 4);
      this._funnelAcc[i] = acc - count;
      const f = this.funnels[i];
      for (let j = 0; j < count; j++) {
        _v.set(f.x, f.y, f.z);
        this.inner.localToWorld(_v);
        this._emitFunnel(_v, f.r, s, sinV, cosV, speed);
      }
    }
  }

  _emitFunnel(pos, pipeR, s, sinV, cosV, speed) {
    const T = SHIP_FX_TUNING;
    const scale = Math.max(0.6, Math.min(1.6, pipeR / 0.45));   // 粗烟囱的烟团大
    const jit = pipeR * 0.7;
    this.fx.soft.spawn(SOFT_CLASS.ambient, {
      x: pos.x + (rnd() - 0.5) * jit,
      y: pos.y,
      z: pos.z + (rnd() - 0.5) * jit,
      // 烟气是跟着船一起走的（带着船的速度），离了管口才被空气拖慢、随风飘
      vx: sinV * speed + (rnd() - 0.5) * 0.6,
      vy: lerp(T.funnelExit, s) * (0.8 + rnd() * 0.4),
      vz: cosV * speed + (rnd() - 0.5) * 0.6,
      life: lerp(T.funnelLife, s) * (0.85 + rnd() * 0.3),
      r0: [pipeR * 1.3, pipeR * 1.1],
      r1: lerp(T.funnelSize, s) * scale * (0.8 + rnd() * 0.45),
      a: lerp(T.funnelAlpha, s) * (0.8 + rnd() * 0.4),
      tint: lerp(T.funnelTint, s) + (rnd() - 0.5) * 0.2,
      kind: SOFT_KIND.smoke,
      drag: T.funnelCarry, vdrag: T.funnelExitDrag,
      buoy: lerp(T.funnelRise, s),
      grow: 0.9 + 0.3 * (1 - s), fadeIn: 0.15, erode: 0.05,
    });
  }

  // ── 损伤火焰 ─────────────────────────────────────────────────────────────

  // 按血量调整火势：过线了就点起来，回到线以上（损管技能）就熄灭。
  _setDamage(hpFrac) {
    const lvl = ShipFX.levelFor(hpFrac);
    if (lvl === this._level) return;
    this._level = lvl;
    const T = SHIP_FX_TUNING;
    const want = lvl === 0 ? 0 : T.fireAnchors[lvl - 1];
    const scale = lvl === 0 ? 1 : T.fireScale[lvl - 1];
    // 火灭了：浇上去的水变成一股蒸汽
    if (want < this._anchors.length) {
      for (const a of this._anchors) this._steam(a);
      this._anchors.length = 0;
    }
    // 多出来的位置补上新火
    const n = this.firePoints.length;
    while (n > 0 && this._anchors.length < want) {
      const p = this.firePoints[this._order[this._anchors.length % n]];
      this._anchors.push(newFire(p, scale));
    }
    for (const a of this._anchors) a.scale = scale;
  }

  _world(p) {
    _v.set(p.x, p.y, p.z);
    return this.inner.localToWorld(_v);
  }

  // 每处火：火舌往上蹿，火光照亮甲板，烟和火星往上走。k 是发射量的比例。
  _tickFires(dt, st, k) {
    const anchors = this._anchors;
    if (anchors.length === 0) return;
    const fx = this.fx;
    // 火焰被风往一边带
    const windX = WIND[0] * 0.6;
    const windZ = WIND[1] * 0.6;
    let extinguished = false;
    this.inner.updateWorldMatrix(true, false);
    for (const a of anchors) {
      const w = this._world(a);
      if (w.y < 0.25) {
        // 水漫上来了：这处火熄掉，冒一股蒸汽
        a.dead = true;
        extinguished = true;
        this._steam(a);
        continue;
      }
      const sc = a.scale;
      // 火舌
      a.flame += 9 * sc * k * dt;
      while (a.flame >= 1) {
        a.flame -= 1;
        const h = (0.9 + rnd() * 0.9) * sc;
        fx.fire.spawn(FIRE_KIND.flame,
          w.x + (rnd() - 0.5) * 0.9 * sc, w.y + h * 0.45, w.z + (rnd() - 0.5) * 0.9 * sc,
          h * 0.75, 1.6 + rnd() * 0.8, 0.42 + rnd() * 0.3,
          {
            aspect: 1.5, vx: (rnd() - 0.5) * 0.8 + windX, vy: 1.6 + rnd() * 1.8,
            vz: (rnd() - 0.5) * 0.8 + windZ, grow: 0, fall: 1.4, fadeIn: 0.05,
          });
      }
      // 火光：一团贴着甲板的暖光，忽明忽暗
      a.glow -= dt;
      if (a.glow <= 0) {
        a.glow = 0.25 + rnd() * 0.25;
        fx.fire.spawn(FIRE_KIND.glow, w.x, w.y + 0.6 * sc, w.z, (5 + rnd() * 3) * sc, (0.6 + rnd() * 0.25) * k, 0.5, { fall: 0.6, fadeIn: 0.05 });
      }
      // 油烟：又浓又黑，升得比火舌高得多
      a.smoke += 3.2 * sc * k * dt;
      while (a.smoke >= 1) {
        a.smoke -= 1;
        fx.smoke(
          w.x + (rnd() - 0.5) * 1.2 * sc, w.y + 0.8 * sc, w.z + (rnd() - 0.5) * 1.2 * sc,
          (rnd() - 0.5) * 1.2, 3.2 + rnd() * 1.6, (rnd() - 0.5) * 1.2,
          3.6 + rnd() * 2.2, 0.6 * sc, (5 + rnd() * 3) * sc, 0.42, -0.7 - rnd() * 0.2,
          { cls: SOFT_CLASS.fire, drag: 0.8, vdrag: 1.4, buoy: 2.6, grow: 0.55, fadeIn: 0.2 },
        );
      }
      // 火星
      a.ember += 1.4 * sc * k * dt;
      while (a.ember >= 1) {
        a.ember -= 1;
        fx.sparks.spawn(w.x, w.y + 0.3, w.z, (rnd() - 0.5) * 3, 3 + rnd() * 4, (rnd() - 0.5) * 3, 0.8 + rnd() * 0.8, 0.13, 2.6, 0.25);
      }
    }
    if (extinguished) this._anchors = anchors.filter((a) => !a.dead);
  }

  _steam(a) {
    const w = this._world(a);
    const fx = this.fx;
    for (let i = 0; i < 5; i++) {
      fx.smoke(
        w.x + (rnd() - 0.5) * 1.2, w.y + 0.3, w.z + (rnd() - 0.5) * 1.2,
        (rnd() - 0.5) * 2, 1.2 + rnd() * 1.5, (rnd() - 0.5) * 2,
        1.8 + rnd() * 1.2, 0.6, 2.6 + rnd() * 1.5, 0.4, -0.05,
        { cls: SOFT_CLASS.fire, drag: 1.2, vdrag: 1.2, buoy: 1.6, grow: 1.0, fadeIn: 0.08 },
      );
    }
  }

  // ── 沉没 ─────────────────────────────────────────────────────────────────

  // 船被击沉。turretPoints 是炮塔在船体坐标里的位置：殉爆多发生在炮塔 /
  // 弹药库，所以先在那些地方依次炸开，同时甲板上到处起火。
  startSinking(turretPoints) {
    const T = SHIP_FX_TUNING;
    this._anchors.length = 0;
    this._level = 0;
    const spots = (turretPoints && turretPoints.length) ? turretPoints : this.firePoints;
    const nB = T.sinkBursts[0] + Math.floor(rnd() * (T.sinkBursts[1] - T.sinkBursts[0] + 1));
    const bursts = [];
    for (let i = 0; i < nB; i++) {
      const p = spots[Math.floor(rnd() * spots.length)];
      bursts.push({ t: i === 0 ? 0 : 0.35 + rnd() * 2.6, x: p.x, y: p.y, z: p.z, power: (i === 0 ? 2.2 : 1.1) + rnd() * 0.7 });
    }
    bursts.sort((a, b) => a.t - b.t);
    const pending = [];
    const n = this.firePoints.length;
    const nF = Math.min(n, 3 + Math.floor(rnd() * 2));
    for (let i = 0; i < nF; i++) {
      const p = this.firePoints[this._order[i % n]];
      pending.push({ point: p, scale: 1.3 + rnd() * 0.5, delay: 0.1 + rnd() * 0.6 });
    }
    this._sink = { t: 0, bursts, pending, foam: 0, done: false };
  }

  _tickSinking(dt, st) {
    const s = this._sink;
    const fx = this.fx;
    s.t += dt;
    // 沉船是场面性的东西：再远也保留一部分
    const k = Math.max(0.35, fx.lod(st.x, st.z));
    this.inner.updateWorldMatrix(true, false);

    // 殉爆：按时刻表在炮塔 / 弹药库的位置依次炸开
    while (s.bursts.length && s.bursts[0].t <= s.t) {
      const b = s.bursts.shift();
      const w = this._world(b);
      fx.explosion(w.x, w.y + 0.6, w.z, 'hull', b.power, null);
    }
    // 起火
    for (const f of s.pending) {
      f.delay -= dt;
      if (f.delay <= 0) this._anchors.push(newFire(f.point, f.scale));
    }
    if (s.pending.length) s.pending = s.pending.filter((f) => f.delay > 0);

    // 船体周围翻涌的白沫：越到后面越猛，偏向横倾后没入水中的那一舷
    const prog = st.sinkProgress ?? 0;
    s.foam += (8 + 36 * prog) * k * (this.length / 40) * dt;
    const n = Math.min(Math.floor(s.foam), 12);
    s.foam -= n;
    if (n > 0) {
      const L = this.length;
      const halfBeam = this.width * 0.5;
      const opts = this.hullOpts;
      const low = st.lowSide || 0;
      const cosH = Math.cos(st.heading);
      const sinH = Math.sin(st.heading);
      for (let i = 0; i < n; i++) {
        const t = 0.03 + rnd() * 0.94;
        const side = (low !== 0 && rnd() < 0.6) ? low : (rnd() < 0.5 ? -1 : 1);
        const hb = Math.max(0.02, hullHalfBeamFraction(t, opts)) * halfBeam * (0.9 + rnd() * 0.25);
        _v.set(side * hb, 0.1, -L / 2 + t * L);
        this.inner.localToWorld(_v);
        const sp = 0.4 + rnd() * 1.2 + prog * 1.5;
        fx.foam.spawn(_v.x, _v.z, side * cosH * sp, -side * sinH * sp,
          (2.4 + rnd() * 1.8) * (1 + prog), (0.9 + this.width * 0.12) * (0.8 + rnd() * 0.6), 0.9);
      }
    }
    this._tickFires(dt, st, k);
  }

  // 船体完全没入：最后一大片翻涌的白沫、水雾，海面上留下一片漂着油火的残骸。
  // 之后这艘船就不再需要特效了（sunk）。
  finishSinking(st) {
    const s = this._sink;
    if (!s || s.done) return;
    s.done = true;
    const fx = this.fx;
    const k = Math.max(0.35, fx.lod(st.x, st.z));
    const cosH = Math.cos(st.heading);
    const sinH = Math.sin(st.heading);
    fx.foamRing(st.x, st.z, 0.8 + this.length / 60, { radius: this.width * 0.25, speed: 2.0 });
    // 一片不规则的碎沫：空气和残骸被船体带下去，再从各处涌上来
    const n = Math.round((10 + this.length * 0.25) * k);
    for (let i = 0; i < n; i++) {
      const lz = (rnd() - 0.5) * this.length * 0.6;
      const lx = (rnd() - 0.5) * this.width * 0.7;
      const a = rnd() * 6.2832;
      const sp = 0.6 + rnd() * 2.2;
      fx.foam.spawn(st.x + lx * cosH + lz * sinH, st.z - lx * sinH + lz * cosH,
        Math.cos(a) * sp, Math.sin(a) * sp, 3.5 + rnd() * 2.5, 1.2 + this.width * 0.09 + rnd() * 1.2, 0.75);
    }
    for (let i = 0; i < Math.round(4 * k); i++) {
      fx.smoke(st.x + (rnd() - 0.5) * this.width, 0.5, st.z + (rnd() - 0.5) * this.length * 0.5,
        (rnd() - 0.5) * 1.5, 1.2 + rnd() * 1.2, (rnd() - 0.5) * 1.5, 2.2 + rnd() * 1.5,
        1.2, 5 + rnd() * 2, 0.24, -0.02, { drag: 1.1, vdrag: 1.1, buoy: 1.0, grow: 0.9, fadeIn: 0.2 });
    }
    fx.wreck(st.x, st.z, this.width * 0.7, lerp(SHIP_FX_TUNING.wreckFire, rnd()));
  }
}

// 场景的特效系统 + 一艘船的特效状态（测试与预览页用）。
export function shipFxOf(scene, mesh, info) {
  return new ShipFX(fxOf(scene), mesh, info);
}
