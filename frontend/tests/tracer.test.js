import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { TracerPool, TRACER_TUNING, TRACER_STYLES } from '../src/game/tracer.js';

// 炮弹曳光带：所有在飞的弹的带画在同一个网格里。这里核对带的几何（头在弹上、
// 按样式定的长度采样、弯曲的弹道）、生命周期（弹没了带散掉）、池子的分配，
// 以及几个修过的 bug 的回归：缓冲里的 NaN、着色器缺 include。

const DT = 1 / 60;
const STRIDE = 14;
const UP = new THREE.Vector3(0, 1, 0);

function makePool(opts = {}) {
  const scene = new THREE.Scene();
  const pool = new TracerPool(scene, { slots: 8, samples: 8, ...opts });
  return { scene, pool };
}

// 让一枚弹沿 dir 飞 frames 帧，返回它的句柄。
function fly(pool, weapon, side, from, dir, speed, frames, dt = DT) {
  const p = from.clone();
  const h = pool.acquire(weapon, side, p.x, p.y, p.z);
  for (let i = 0; i < frames; i++) {
    p.addScaledVector(dir, speed * dt);
    pool.feed(h, weapon, side, p.x, p.y, p.z);
  }
  return { h, p };
}

// 第 s 条带的顶点数据（Float32Array 的一个切片视图）。
function slotData(pool, s) {
  const V = pool._V;
  return pool._buf.array.subarray(s * V * STRIDE, (s + 1) * V * STRIDE);
}

// 这条带记下的采样点里，最老的一个到最新头部的距离。
function trailLength(pool, s) {
  const S = pool._S;
  const k = s * S;
  const n = pool._count[s];
  const head = new THREE.Vector3(pool._px[k], pool._py[k], pool._pz[k]);
  const tail = new THREE.Vector3(pool._px[k + n - 1], pool._py[k + n - 1], pool._pz[k + n - 1]);
  return head.distanceTo(tail);
}

function allFinite(arr) {
  for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) return false;
  return true;
}

describe('TRACER_STYLES', () => {
  it('small calibres get short, thin tracers; the main battery a long one with smoke', () => {
    expect(TRACER_STYLES.flak.length).toBeLessThan(TRACER_STYLES.secondary.length);
    expect(TRACER_STYLES.secondary.length).toBeLessThan(TRACER_STYLES.shell.length);
    expect(TRACER_STYLES.flak.width).toBeLessThan(TRACER_STYLES.shell.width);
    expect(TRACER_STYLES.shell.smoke).toBeGreaterThan(0);
    expect(TRACER_STYLES.flak.smoke).toBe(0);
  });

  it('tells friend from foe by colour, and keeps the old shell colours', () => {
    expect(TRACER_STYLES.shell.player).toBe(0xffaa00);
    expect(TRACER_STYLES.shell.enemy).toBe(0xff6644);
    const { pool } = makePool();
    const enemy = fly(pool, 'shell', 'enemy', new THREE.Vector3(), UP, 200, 20);
    const own = fly(pool, 'shell', 'player', new THREE.Vector3(), UP, 200, 20);
    const colourOf = (s) => {
      const d = slotData(pool, s);
      return [d[6], d[7], d[8]];
    };
    expect(colourOf(enemy.h.slot)).not.toEqual(colourOf(own.h.slot));
    pool.dispose();
  });
});

describe('TracerPool geometry', () => {
  it('draws one mesh for every trail, not reflected in the water, composited premultiplied', () => {
    const { scene, pool } = makePool();
    expect(scene.children.length).toBe(1);
    const m = pool._mesh;
    expect(m.userData.noReflect).toBe(true);
    expect(m.material.depthWrite).toBe(false);
    // 预乘混合：亮芯是加色的光，烟迹是正常的半透明体
    expect(m.material.blending).toBe(THREE.CustomBlending);
    expect(m.material.blendSrc).toBe(THREE.OneFactor);
    expect(m.material.blendDst).toBe(THREE.OneMinusSrcAlphaFactor);
    expect(m.visible).toBe(false);      // 还没有带
    pool.dispose();
  });

  it('compiles: the shader declares what its fog helper needs (regression)', () => {
    const { pool } = makePool();
    const fs = pool._mesh.material.fragmentShader;
    // seaFogColor 用到 packing 里的 unpackRGBAToDepth：少了这一行整个着色器编译失败
    expect(fs).toContain('#include <packing>');
    expect(fs).toContain('uSunTrans');
    expect(fs).toContain('tonemapping_fragment');
    // 宽度在镜头空间里展开，并按屏幕像素兜底
    expect(pool._mesh.material.vertexShader).toContain('uMinPx');
    expect(pool._mesh.material.vertexShader).toContain('uPointScale');
    pool.dispose();
  });

  it('the head of the trail is always where the shell is now', () => {
    const { pool } = makePool();
    const { h, p } = fly(pool, 'shell', 'player', new THREE.Vector3(0, 5, 0), UP, 227, 20);
    const d = slotData(pool, h.slot);
    expect(d[0]).toBeCloseTo(p.x, 3);
    expect(d[1]).toBeCloseTo(p.y, 3);
    expect(d[2]).toBeCloseTo(p.z, 3);
    pool.dispose();
  });

  it('a trail is about as long as its style says, however far the shell moves per frame', () => {
    // 回归：以前每个采样点就是"上一帧的位置"，高射炮弹每帧飞近 4 米、点数 12 个，
    // 带就有 40 米长（样式里是 7 米）。
    const { pool } = makePool({ samples: 12 });
    const flak = fly(pool, 'flak', 'player', new THREE.Vector3(), UP, 220, 60);
    const step = 220 * DT;
    expect(trailLength(pool, flak.h.slot)).toBeLessThanOrEqual(TRACER_STYLES.flak.length + step * 1.01);
    expect(trailLength(pool, flak.h.slot)).toBeGreaterThan(TRACER_STYLES.flak.length * 0.6);

    const shell = fly(pool, 'shell', 'player', new THREE.Vector3(), UP, 227, 60);
    expect(trailLength(pool, shell.h.slot)).toBeLessThanOrEqual(TRACER_STYLES.shell.length + 227 * DT * 1.01);
    pool.dispose();
  });

  it('grows even when the shell moves less than one spacing per frame (regression)', () => {
    // 回归：参照点曾是"上一帧的头部"，战列舰主炮弹（227 米/秒，60 帧下每帧 3.8 米，
    // 小于 4.4 米的间距）就永远凑不够间距，带一直是零面积。
    const { pool } = makePool({ samples: 12 });
    const { h } = fly(pool, 'shell', 'player', new THREE.Vector3(), UP, 227, 30);
    expect(pool._count[h.slot]).toBe(12);
    expect(trailLength(pool, h.slot)).toBeGreaterThan(TRACER_STYLES.shell.length * 0.7);
    expect(slotData(pool, h.slot)[12]).toBeGreaterThan(0.5);
    pool.dispose();
  });

  it('follows a curved trajectory instead of drawing a straight line', () => {
    const { scene, pool } = makePool({ samples: 12 });
    scene.userData._mainCamera = { position: new THREE.Vector3(0, 0, 0) };
    // 平抛：水平匀速、竖直减速，采样点不该共线
    const h = pool.acquire('shell', 'player', 0, 100, 0);
    const pos = new THREE.Vector3(0, 100, 0);
    const vel = new THREE.Vector3(150, 60, 0);
    for (let i = 0; i < 12; i++) {
      vel.y -= 9.8 * DT;
      pos.addScaledVector(vel, DT);
      pool.feed(h, 'shell', 'player', pos.x, pos.y, pos.z);
    }
    const k = h.slot * 12;
    const a = new THREE.Vector3(pool._px[k], pool._py[k], 0);
    const b = new THREE.Vector3(pool._px[k + 6], pool._py[k + 6], 0);
    const c = new THREE.Vector3(pool._px[k + 11], pool._py[k + 11], 0);
    const straight = a.clone().sub(c).normalize();
    expect(b.clone().sub(c).normalize().distanceTo(straight)).toBeGreaterThan(0.002);
    pool.dispose();
  });

  it('is bright at the head and fades to nothing at the tail', () => {
    const { pool } = makePool({ samples: 8 });
    const { h } = fly(pool, 'shell', 'player', new THREE.Vector3(), UP, 227, 30);
    const d = slotData(pool, h.slot);
    const headAlpha = d[12];
    let tailAlpha = Infinity;
    for (let v = 0; v < pool._V; v++) tailAlpha = Math.min(tailAlpha, d[v * STRIDE + 12]);
    expect(headAlpha).toBeGreaterThan(0.5);
    expect(tailAlpha).toBe(0);
    pool.dispose();
  });

  it('never writes a non-finite value, whatever the frame rate (regression)', () => {
    // 回归：带尾那一点的归一化坐标曾因舍入略大于 1，(1 − x)^1.3 成了 NaN，
    // 画面上就是一块黑方块。
    for (const weapon of Object.keys(TRACER_STYLES)) {
      const { pool } = makePool({ samples: 12 });
      const dir = new THREE.Vector3(0.3, 0.8, 0.5).normalize();
      const h = pool.acquire(weapon, 'player', 0, 0, 0);
      const pos = new THREE.Vector3();
      for (let i = 0; i < 300; i++) {
        const dt = 1 / (20 + Math.floor(Math.random() * 100));
        pos.addScaledVector(dir, 230 * dt);
        pool.feed(h, weapon, 'player', pos.x, pos.y, pos.z);
        pool.update(dt);
      }
      expect(allFinite(pool._buf.array)).toBe(true);
      pool.dispose();
    }
  });
});

describe('TracerPool lifecycle', () => {
  it('a shell that is gone leaves its trail to fade out instead of vanishing', () => {
    const { pool } = makePool();
    const { h } = fly(pool, 'shell', 'player', new THREE.Vector3(), UP, 227, 20);
    pool.fade(h);
    expect(pool.count).toBe(1);
    const before = slotData(pool, h.slot)[12];
    pool.update(TRACER_TUNING.fadeTime * 0.5);
    expect(pool.count).toBe(1);
    expect(slotData(pool, h.slot)[12]).toBeLessThan(before);
    pool.update(TRACER_TUNING.fadeTime);
    expect(pool.count).toBe(0);
    expect(pool._mesh.visible).toBe(false);
    pool.dispose();
  });

  it('gives far shells no trail, and when the pool is full the farthest one gives way', () => {
    const { scene, pool } = makePool({ slots: 4 });
    scene.userData._mainCamera = { position: new THREE.Vector3() };
    const far = [];
    for (let i = 0; i < 4; i++) far.push(pool.acquire('shell', 'player', 0, 0, 1000 + i));
    expect(pool.count).toBe(4);
    expect(pool.acquire('shell', 'player', 0, 0, TRACER_TUNING.farRange + 1)).toBeNull();
    // 池满：离镜头最近的 (z = 10) 挤掉最远的 (z = 1003)
    const near = pool.acquire('shell', 'player', 0, 0, 10);
    expect(near).not.toBeNull();
    expect(pool.count).toBe(4);
    expect(far[3].slot).toBe(-1);
    expect(far[0].slot).toBeGreaterThanOrEqual(0);
    // 被挤掉的句柄再推、再淡出都是空操作
    pool.feed(far[3], 'shell', 'player', 5, 5, 5);
    pool.fade(far[3]);
    expect(pool.count).toBe(4);
    // 比池里所有带都远的新弹分不到带
    expect(pool.acquire('shell', 'player', 0, 0, 1400)).toBeNull();
    pool.dispose();
  });

  it('releasing a trail keeps the others intact and their handles valid', () => {
    const { pool } = makePool();
    const a = pool.acquire('shell', 'player', 0, 0, 0);
    const b = pool.acquire('shell', 'player', 0, 0, 50);
    const c = pool.acquire('shell', 'player', 0, 0, 100);
    pool.feed(a, 'shell', 'player', 0, 3, 1);
    pool.feed(b, 'shell', 'player', 0, 3, 51);
    pool.feed(c, 'shell', 'player', 0, 3, 101);
    pool.release(b);
    expect(b.slot).toBe(-1);
    expect(pool.count).toBe(2);
    // 最后一条补到了空出来的位置上
    expect(c.slot).toBe(1);
    pool.feed(a, 'shell', 'player', 0, 4, 2);
    pool.feed(c, 'shell', 'player', 0, 4, 102);
    expect(allFinite(pool._buf.array)).toBe(true);
    const da = slotData(pool, a.slot);
    const dc = slotData(pool, c.slot);
    expect(da[2]).toBeCloseTo(2, 4);
    expect(dc[2]).toBeCloseTo(102, 3);
    expect(pool._geo.drawRange.count).toBe(2 * pool._V);
    pool.dispose();
  });

  it('feed() keeps trying for a shell that had no trail yet', () => {
    const { scene, pool } = makePool({ slots: 2 });
    scene.userData._mainCamera = { position: new THREE.Vector3() };
    let h = pool.acquire('shell', 'player', 0, 0, 5000);     // 太远
    expect(h).toBeNull();
    h = pool.feed(null, 'shell', 'player', 0, 0, 100);       // 飞进范围了
    expect(h).not.toBeNull();
    expect(pool.count).toBe(1);
    pool.dispose();
  });

  it('clear() drops every trail and invalidates the handles', () => {
    const { pool } = makePool();
    const handles = [];
    for (let i = 0; i < 3; i++) handles.push(pool.acquire('shell', 'player', 0, 0, i * 20));
    pool.clear();
    expect(pool.count).toBe(0);
    for (const h of handles) expect(h.slot).toBe(-1);
    pool.dispose();
  });

  it('dispose() takes the mesh out of the scene', () => {
    const { scene, pool } = makePool();
    pool.dispose();
    expect(scene.children.length).toBe(0);
  });
});
