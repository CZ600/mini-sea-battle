import * as THREE from 'three';
import { POINT_SCALE } from './scene_sync.js';
import { SKY_MODEL_GLSL } from './atmosphere.js';
import { SEA_SHADING_GLSL, createSeaUniforms, bindSunShadow } from './fx_common.js';

// 炮弹曳光带。
//
// 每一发在空中飞的弹（主炮、副炮、高射炮弹，以及投下的炸弹 / 深水炸弹）身后
// 拖一条带：头上是亮而白的热曳光，往后渐暗渐红；大口径的炮弹再往后留下一缕
// 灰烟。带由弹最近经过的若干个点连成，所以它顺着弹道弯，而不是一条直线。
// 弹落水 / 命中之后，留在空中的那一段自己散掉。
//
// 所有带画在同一个网格里（一次绘制），宽度在镜头空间里按屏幕像素算，并有
// 一个最小线宽：再远的曳光也看得见是一条线。带按"离镜头近的优先"分配。

const VERTS_PER_SEG = 6;
const STRIDE = 14;     // 每个顶点：position 3 + aDir 3 + aCol 3 + aData 5

// 可调参数（也是测试断言的对象）。
export const TRACER_TUNING = Object.freeze({
  slots: 128,          // 同时最多画多少条带
  samples: 12,         // 每条带记多少个经过的点
  minPx: 1.7,          // 屏幕上的最小线宽（像素）
  hdr: 1.15,           // 亮芯的高动态范围倍率：只有弹头超过 1，经辉光溢出成一点光晕
  fadeTime: 0.45,      // 秒：弹没了之后，留在空中的带多久散尽
  farRange: 1500,      // 米：以外不画带
});

// 各弹种的曳光样式：带长（米）、线宽（米）、烟迹比重（0 = 只有曳光）、亮度
// 折减，以及己方 / 敌方的颜色（与旧版的炮弹颜色一致）。
export const TRACER_STYLES = Object.freeze({
  shell:        { length: 48, width: 0.70, smoke: 1.0, dim: 1.0, player: 0xffaa00, enemy: 0xff6644 },
  secondary:    { length: 17, width: 0.34, smoke: 0.4, dim: 1.0, player: 0xffc23d, enemy: 0xff7a55 },
  flak:         { length: 7,  width: 0.17, smoke: 0.0, dim: 1.0, player: 0xfff2a8, enemy: 0xffe14a },
  bomb:         { length: 7,  width: 0.22, smoke: 0.0, dim: 0.4, player: 0xb8c2cc, enemy: 0xc89078 },
  depth_charge: { length: 3,  width: 0.24, smoke: 0.0, dim: 0.4, player: 0xb8c2cc, enemy: 0xc89078 },
});

const WEAPONS = Object.keys(TRACER_STYLES);
const STYLE_INDEX = new Map(WEAPONS.map((w, i) => [w, i]));

const TRACER_VERTEX = /* glsl */`
attribute vec3 aDir;     // 这一段的飞行方向（世界坐标）
attribute vec3 aCol;     // 曳光的颜色（线性）
attribute vec4 aData;    // 沿带(0 头 → 1 尾), 横向(−1/+1), 线宽(米), 不透明度
attribute float aSmoke;  // 烟迹比重
uniform float uPointScale;
uniform float uMinPx;
varying vec2 vA;         // x: 横向 −1..1；y: 沿带 0..1
varying vec3 vCol;
varying float vAlpha;
varying float vSmoke;
varying vec3 vWorld;

void main() {
  vec4 mv = viewMatrix * vec4(position, 1.0);
  // 带的方向投影到镜头平面上，法向就是带的横向。顺着带的方向看过去（sin → 0）
  // 带自然收成一条细线。
  vec3 tangent = normalize((viewMatrix * vec4(aDir, 0.0)).xyz + vec3(1e-5));
  vec3 perp = cross(tangent, normalize(mv.xyz));
  float sl = length(perp);
  perp = sl > 1e-4 ? perp / sl : vec3(1.0, 0.0, 0.0);
  float dist = max(-mv.z, 0.1);
  // 世界里的半宽：按屏幕上的最小线宽兜底
  float halfW = 0.5 * max(aData.z * sl, uMinPx * dist / uPointScale);
  mv.xyz += perp * aData.y * halfW;
  vA = vec2(aData.y, aData.x);
  vCol = aCol;
  vAlpha = aData.w;
  vSmoke = aSmoke;
  vWorld = position;
  gl_Position = projectionMatrix * mv;
}
`;

const TRACER_FRAGMENT = /* glsl */`
uniform float uHdr;
varying vec2 vA;
varying vec3 vCol;
varying float vAlpha;
varying float vSmoke;
varying vec3 vWorld;

${SKY_MODEL_GLSL}
#include <packing>
${SEA_SHADING_GLSL}

void main() {
  float x2 = vA.x * vA.x;
  float along = vA.y;
  float core = exp(-x2 * 9.0);
  float body = exp(-x2 * 2.2);
  // 头部亮而偏白，往后是饱和的橙黄、再暗下去。强度不能给太高：色调映射会
  // 把整条带压成纯白，就看不出颜色了。
  float head = 1.0 - along;
  float glow = 0.35 + 0.65 * head * head;
  vec3 hot = mix(vCol, vec3(1.0, 0.93, 0.78), head * head * 0.6);
  float e = (core * 1.3 + body * 0.45) * glow * vAlpha;
  // 烟迹：弹后留下的一缕灰烟，越靠尾部越浓，被阳光和天光照亮，远处融进雾里
  float smokeA = smoothstep(0.15, 1.0, along) * body * vAlpha;
  smokeA *= vSmoke * 0.5;
  vec3 smoke = vec3(0.82, 0.83, 0.85) * (uSunTrans * uSunIrr * 0.55 + vec3(0.2518, 0.3237, 0.4436)) * 0.3183;
  float dist = length(cameraPosition - vWorld);
  smoke = mix(smoke, seaFogColor(vWorld), 1.0 - exp(-dist * dist * 0.00000004));
  // 预乘混合：亮芯是加色的光，烟迹是正常的半透明体，一次画完
  gl_FragColor = vec4(hot * e * uHdr + smoke * smokeA, smokeA);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// 累计路程与各点的方向（_write 的临时量）。
const _cum = new Float32Array(64);
const _dirs = new Float32Array(64 * 3);

export class TracerPool {
  constructor(scene, opts = {}) {
    this.scene = scene;
    const T = TRACER_TUNING;
    this._max = opts.slots || T.slots;
    const S = this._S = opts.samples || T.samples;
    this._V = (S - 1) * VERTS_PER_SEG;        // 每条带的顶点数
    const max = this._max;

    // 经过的点：每条带 S 个，最新的在第 0 个。
    this._px = new Float32Array(max * S);
    this._py = new Float32Array(max * S);
    this._pz = new Float32Array(max * S);
    this._count = new Uint8Array(max);
    this._style = new Uint8Array(max);
    this._side = new Uint8Array(max);
    this._fade = new Float32Array(max);
    // 这条带的出发点（第一个采样点从这里量起）
    this._baseX = new Float32Array(max);
    this._baseY = new Float32Array(max);
    this._baseZ = new Float32Array(max);
    this._handles = new Array(max).fill(null);
    this._active = 0;

    const data = new Float32Array(max * this._V * STRIDE);
    const buf = this._buf = new THREE.InterleavedBuffer(data, STRIDE);
    buf.setUsage(THREE.DynamicDrawUsage);
    const geo = this._geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.InterleavedBufferAttribute(buf, 3, 0));
    geo.setAttribute('aDir', new THREE.InterleavedBufferAttribute(buf, 3, 3));
    geo.setAttribute('aCol', new THREE.InterleavedBufferAttribute(buf, 3, 6));
    geo.setAttribute('aData', new THREE.InterleavedBufferAttribute(buf, 4, 9));
    geo.setAttribute('aSmoke', new THREE.InterleavedBufferAttribute(buf, 1, 13));
    geo.setDrawRange(0, 0);

    const uniforms = {
      ...createSeaUniforms(scene), uPointScale: POINT_SCALE,
      uMinPx: { value: T.minPx }, uHdr: { value: T.hdr },
    };
    const mat = new THREE.ShaderMaterial({
      uniforms, vertexShader: TRACER_VERTEX, fragmentShader: TRACER_FRAGMENT,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
      // 预乘混合：src + dst × (1 − src.a)
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, blendEquation: THREE.AddEquation,
    });
    this._mesh = new THREE.Mesh(geo, mat);
    this._mesh.frustumCulled = false;
    this._mesh.renderOrder = 6;
    this._mesh.visible = false;
    // 细线在海面倒影里看不出来，不进倒影那一遍渲染。
    this._mesh.userData.noReflect = true;
    this._mesh.onBeforeRender = (_r, scn) => bindSunShadow(uniforms, scn);
    scene.add(this._mesh);

    this._colors = WEAPONS.map((w) => {
      const st = TRACER_STYLES[w];
      return [new THREE.Color(st.player), new THREE.Color(st.enemy)];
    });
  }

  get count() { return this._active; }

  _camDist(x, z) {
    const cam = this.scene.userData && this.scene.userData._mainCamera;
    return cam ? Math.hypot(cam.position.x - x, cam.position.z - z) : 0;
  }

  // 给一枚刚起飞（或刚飞进范围）的弹分配一条带。返回这条带的句柄，之后每帧
  // push()；池满或太远时返回 null。
  acquire(weapon, side, x, y, z) {
    const w = STYLE_INDEX.get(weapon);
    if (w === undefined) return null;
    const d = this._camDist(x, z);
    if (d > TRACER_TUNING.farRange) return null;
    let s;
    if (this._active < this._max) {
      s = this._active++;
    } else {
      // 池子满了：让给离镜头更近的那一条
      let far = -1;
      let farD = -1;
      for (let i = 0; i < this._active; i++) {
        const k = i * this._S;
        const dd = this._camDist(this._px[k], this._pz[k]);
        if (dd > farD) { farD = dd; far = i; }
      }
      if (far < 0 || farD <= d) return null;
      if (this._handles[far]) this._handles[far].slot = -1;
      s = far;
    }
    const k = s * this._S;
    this._style[s] = w;
    this._side[s] = side === 'player' ? 0 : 1;
    this._count[s] = 1;
    this._fade[s] = 0;
    this._px[k] = x; this._py[k] = y; this._pz[k] = z;
    this._baseX[s] = x; this._baseY[s] = y; this._baseZ[s] = z;
    const h = this._handles[s] = { slot: s };
    this._write(s);
    this._sync();
    return h;
  }

  // 每帧调用：有带就往前长一截；没有（之前太远或池满）就再试一次。
  feed(h, weapon, side, x, y, z) {
    if (h && h.slot >= 0) {
      this.push(h.slot, x, y, z);
      return h;
    }
    return this.acquire(weapon, side, x, y, z);
  }

  push(s, x, y, z) {
    const S = this._S;
    const k = s * S;
    this._px[k] = x; this._py[k] = y; this._pz[k] = z;     // 头部永远是弹此刻的位置
    const sp = TRACER_STYLES[WEAPONS[this._style[s]]].length / (S - 1);
    // 最近一个已经记下的点。还没记过时是出发点的位置 —— 注意不能拿"上一帧的
    // 头部"当参照：那样每帧的位移永远比间距短一点的话（战列舰主炮弹 60 帧下
    // 每帧 3.8 米，间距 4.4 米），永远凑不够间距，带就长不出来。
    let ax = this._px[k + 1];
    let ay = this._py[k + 1];
    let az = this._pz[k + 1];
    if (this._count[s] < 2) { ax = this._baseX[s]; ay = this._baseY[s]; az = this._baseZ[s]; }
    const dx = x - ax;
    const dy = y - ay;
    const dz = z - az;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= sp * sp) {
      // 两帧之间飞过的距离可能跨过好几个采样间距（高射炮弹每帧近 4 米，间距不到
      // 1 米）：沿这一段按间距把中间的点补上，带长才是样式里定的那个，而不是
      // "每帧行程 × 点数"。一帧跳得比整条带还远（卡顿、快照补位）就在两点间均分。
      const d = Math.sqrt(d2);
      let m = Math.min(S - 1, Math.ceil(d / sp - 1e-6) - 1);
      let step = sp;
      if (d > sp * (S - 1)) { m = S - 1; step = d / S; }
      // 从离参照点最近的那个开始插（每次插在第 1 个位置，把之前的往后挤），
      // 插完之后第 1 个点仍是离弹头最近的
      for (let j = 1; j <= m; j++) {
        this._px.copyWithin(k + 2, k + 1, k + Math.min(this._count[s], S - 1));
        this._py.copyWithin(k + 2, k + 1, k + Math.min(this._count[s], S - 1));
        this._pz.copyWithin(k + 2, k + 1, k + Math.min(this._count[s], S - 1));
        const f = (j * step) / d;
        this._px[k + 1] = ax + dx * f;
        this._py[k + 1] = ay + dy * f;
        this._pz[k + 1] = az + dz * f;
        if (this._count[s] < S) this._count[s]++;
      }
    }
    this._write(s);
  }

  // 弹没了：留在空中的带自己散尽，而不是立刻消失。
  fade(h) {
    if (!h || h.slot < 0) return;
    this._fade[h.slot] = TRACER_TUNING.fadeTime;
  }

  // 立刻撤掉（清场用）。
  release(h) {
    if (!h || h.slot < 0) return;
    this._handles[h.slot] = null;
    this._drop(h.slot);
    h.slot = -1;
    this._sync();
  }

  // 把第 s 条带撤掉：最后一条补到它的位置上。
  _drop(s) {
    const a = this._active - 1;
    const S = this._S;
    if (s !== a) {
      this._px.copyWithin(s * S, a * S, a * S + S);
      this._py.copyWithin(s * S, a * S, a * S + S);
      this._pz.copyWithin(s * S, a * S, a * S + S);
      this._count[s] = this._count[a];
      this._style[s] = this._style[a];
      this._side[s] = this._side[a];
      this._fade[s] = this._fade[a];
      this._baseX[s] = this._baseX[a]; this._baseY[s] = this._baseY[a]; this._baseZ[s] = this._baseZ[a];
      this._handles[s] = this._handles[a];
      if (this._handles[s]) this._handles[s].slot = s;
      this._write(s);
    }
    this._handles[a] = null;
    this._active = a;
  }

  _sync() {
    this._geo.setDrawRange(0, this._active * this._V);
    this._mesh.visible = this._active > 0;
  }

  // 把第 s 条带写进顶点缓冲的固定区段。
  _write(s) {
    const S = this._S;
    const V = this._V;
    const k = s * S;
    const n = this._count[s];
    const style = TRACER_STYLES[WEAPONS[this._style[s]]];
    const col = this._colors[this._style[s]][this._side[s]];
    const dim = style.dim;
    const fade = this._fade[s] > 0 ? this._fade[s] / TRACER_TUNING.fadeTime : 1;

    // 沿带的累计路程 → 归一化的"沿带"坐标（头 0 → 尾 1）；各点的方向
    let total = 0;
    for (let i = 0; i < n; i++) {
      _cum[i] = total;
      if (i < n - 1) {
        const dx = this._px[k + i] - this._px[k + i + 1];
        const dy = this._py[k + i] - this._py[k + i + 1];
        const dz = this._pz[k + i] - this._pz[k + i + 1];
        total += Math.sqrt(dx * dx + dy * dy + dz * dz);
        const m = total - _cum[i] > 1e-5 ? 1 / (total - _cum[i]) : 0;
        _dirs[i * 3] = dx * m; _dirs[i * 3 + 1] = dy * m; _dirs[i * 3 + 2] = dz * m;
      } else if (n >= 2) {
        _dirs[i * 3] = _dirs[(i - 1) * 3];
        _dirs[i * 3 + 1] = _dirs[(i - 1) * 3 + 1];
        _dirs[i * 3 + 2] = _dirs[(i - 1) * 3 + 2];
      }
    }
    const inv = total > 1e-3 ? 1 / total : 0;

    const data = this._buf.array;
    let v = s * V * STRIDE;
    const put = (i, side) => {
      // 浮点舍入可能让最后一点的 along 略大于 1：钳住，不然 (1 − along) 的非整数幂是 NaN
      const along = Math.min(1, _cum[i] * inv);
      const w = 1 - along;
      data[v] = this._px[k + i];
      data[v + 1] = this._py[k + i];
      data[v + 2] = this._pz[k + i];
      data[v + 3] = _dirs[i * 3];
      data[v + 4] = _dirs[i * 3 + 1];
      data[v + 5] = _dirs[i * 3 + 2];
      data[v + 6] = col.r;
      data[v + 7] = col.g;
      data[v + 8] = col.b;
      data[v + 9] = along;
      data[v + 10] = side;
      data[v + 11] = style.width * (1 - 0.6 * along);
      data[v + 12] = Math.pow(w, 1.3) * dim * fade;
      data[v + 13] = style.smoke;
      v += STRIDE;
    };
    if (n < 2) {
      // 只有一个点：写成零面积，什么都不画
      for (let j = 0; j < V; j++) {
        for (let c = 0; c < STRIDE; c++) data[v + c] = 0;
        data[v] = this._px[k]; data[v + 1] = this._py[k]; data[v + 2] = this._pz[k];
        v += STRIDE;
      }
    } else {
      for (let i = 0; i < n - 1; i++) {
        put(i, -1); put(i + 1, -1); put(i + 1, 1);
        put(i, -1); put(i + 1, 1); put(i, 1);
      }
      for (let j = n - 1; j < S - 1; j++) {
        for (let c = 3; c < STRIDE; c++) data[v + c] = 0;
        data[v] = this._px[k + n - 1]; data[v + 1] = this._py[k + n - 1]; data[v + 2] = this._pz[k + n - 1];
        v += STRIDE;
      }
    }
    this._buf.addUpdateRange(s * V * STRIDE, V * STRIDE);
    this._buf.needsUpdate = true;
  }

  update(dt) {
    if (this._active === 0) return;
    for (let s = 0; s < this._active; s++) {
      if (this._fade[s] > 0) {
        this._fade[s] -= dt;
        if (this._fade[s] <= 0) {
          this._handles[s] = null;
          this._drop(s);
          s--;
        } else {
          this._write(s);
        }
      }
    }
    this._sync();
    // 待上传的区段在渲染后清空；没有渲染的消费方（单元测试）里不让它无限累积。
    if (this._buf.updateRanges.length > 4096) this._buf.clearUpdateRanges();
  }

  // 清场：所有曳光带立即消失（它们的句柄随之作废）。
  clear() {
    for (const h of this._handles) if (h) h.slot = -1;
    this._handles.fill(null);
    this._active = 0;
    this._sync();
  }

  dispose() {
    this.scene.remove(this._mesh);
    this._geo.dispose();
    this._mesh.material.dispose();
    this._geo = null;
    this._mesh = null;
    this._handles.fill(null);
    this._active = 0;
  }
}
