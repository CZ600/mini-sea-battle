import { describe, it, expect } from 'vitest';
import {
  OCEAN_WAVE_GLSL, OCEAN_RESOLVE_GLSL, SWELL_SPECTRUM, swellFoldBound, FOLD_FREE_LIMIT,
  oceanField, oceanHeightAt, swellSpeed,
} from '../src/game/ocean_waves.js';

const rnd = (seed => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296)(2024);
const sumAmp = SWELL_SPECTRUM.reduce((s, w) => s + w.amp, 0);

describe('ocean wave field (single source for GPU and CPU)', () => {
  it('generates one explicit gw() call per spectrum entry', () => {
    const calls = (OCEAN_WAVE_GLSL.match(/gw\s*\(/g) || []).length - 1;
    expect(calls).toBe(SWELL_SPECTRUM.length);
    expect(calls).toBeGreaterThanOrEqual(6);
  });

  it('never folds: the surface map is invertible in every direction', () => {
    // 任意方向 Σ S·(d·e)² 的上界（最大特征值）必须明显小于 1 —— 这是波面
    // 不自相交、世界坐标 → 波高一一对应、CPU 反解快速收敛的前提。
    expect(swellFoldBound()).toBeLessThan(FOLD_FREE_LIMIT);
    let minFold = Infinity;
    let maxFold = -Infinity;
    for (let i = 0; i < 2000; i++) {
      const f = oceanField((rnd() - 0.5) * 9000, (rnd() - 0.5) * 9000, rnd() * 900);
      minFold = Math.min(minFold, f.fold);
      maxFold = Math.max(maxFold, f.fold);
    }
    expect(minFold).toBeGreaterThan(0.15);
    expect(maxFold).toBeGreaterThan(1.2);
  });

  it('carries ship-scale chop besides the long swell', () => {
    const chop = SWELL_SPECTRUM.filter(w => w.group === 'chop');
    const swell = SWELL_SPECTRUM.filter(w => w.group === 'swell');
    expect(swell.length).toBeGreaterThanOrEqual(7);
    expect(chop.length).toBeGreaterThanOrEqual(3);
    for (const w of chop) {
      expect(w.length).toBeLessThan(50);
      // 中短波在远处网格变粗后必须按距离收掉。
      expect(Array.isArray(w.fade)).toBe(true);
      expect(w.fade[1]).toBeLessThan(w.fade[0] * 4);
    }
  });

  it('keeps heights inside the range the hull waterline band is designed for', () => {
    // 有义波高 ~1.5m；包络上限 1.30 × 各波振幅之和是理论极端。
    for (let i = 0; i < 500; i++) {
      const h = oceanHeightAt((rnd() - 0.5) * 9000, (rnd() - 0.5) * 9000, rnd() * 900);
      expect(Number.isFinite(h)).toBe(true);
      expect(Math.abs(h)).toBeLessThanOrEqual(sumAmp * 1.30);
    }
    expect(sumAmp * 1.3).toBeLessThan(4.0);
  });

  it('is continuous in space (no isolated spikes)', () => {
    // 各波坡度之和（Σ k·A）是波面斜率的物理上界，再乘波群包络上限 1.3。
    const maxSlope = SWELL_SPECTRUM.reduce((s, w) => s + (2 * Math.PI / w.length) * w.amp, 0) * 1.3;
    expect(maxSlope).toBeLessThan(0.5);
    for (let i = 0; i < 200; i++) {
      const x = (rnd() - 0.5) * 4000;
      const z = (rnd() - 0.5) * 4000;
      const t = rnd() * 600;
      const h0 = oceanHeightAt(x, z, t);
      // 相邻 1m 的波高差不可能超过"斜率上界 × 1m"：超过即数值毛刺。
      const h1 = oceanHeightAt(x + 1, z, t);
      const h2 = oceanHeightAt(x, z + 1, t);
      expect(Math.abs(h1 - h0)).toBeLessThan(maxSlope);
      expect(Math.abs(h2 - h0)).toBeLessThan(maxSlope);
    }
  });

  it('is continuous in time (ships will not jitter)', () => {
    // 波面升降速度上界 = Σ A·k·c（c 为游戏时间下的相速）× 包络上限 1.3。
    const maxRise = SWELL_SPECTRUM.reduce((s, w) => s + w.amp * (2 * Math.PI / w.length) * swellSpeed(w.length), 0) * 1.3;
    for (let i = 0; i < 200; i++) {
      const x = (rnd() - 0.5) * 3000;
      const z = (rnd() - 0.5) * 3000;
      const t = rnd() * 900;
      const h0 = oceanHeightAt(x, z, t);
      const h1 = oceanHeightAt(x, z, t + 0.016);
      expect(Math.abs(h1 - h0)).toBeLessThan(maxRise * 0.016 + 0.005);
    }
  });

  it('inverts the Gerstner displacement exactly', () => {
    // 取一个位移前坐标 q，它的水面顶点落在世界坐标 P = q + disp(q)；
    // 在 P 处采样必须还原出 q 处的波高。
    for (let i = 0; i < 300; i++) {
      const qx = (rnd() - 0.5) * 4000;
      const qz = (rnd() - 0.5) * 4000;
      const t = rnd() * 600;
      const f = oceanField(qx, qz, t);
      const h = oceanHeightAt(qx + f.dispX, qz + f.dispZ, t);
      expect(Math.abs(h - f.h)).toBeLessThan(0.002);
    }
  });

  it('fades distance-LOD waves as a whole (height + displacement)', () => {
    const near = { dispX: 0, dispZ: 0, h: 0, slopeX: 0, slopeZ: 0, fold: 1, jxx: 0, jxz: 0, jzz: 0 };
    const far = { ...near };
    // 找一个位置，让风浪在近处有明确的位移与坡度。
    let x = 0, z = 0;
    for (let i = 0; i < 200; i++) {
      oceanField(i * 37.3, i * 11.7, 3, 0, near);
      if (Math.hypot(near.dispX, near.dispZ) > 0.2) { x = i * 37.3; z = i * 11.7; break; }
    }
    oceanField(x, z, 3, 0, near);
    oceanField(x, z, 3, 9000, far);
    expect(Math.hypot(far.dispX, far.dispZ)).toBeLessThan(Math.hypot(near.dispX, near.dispZ));
    expect(Math.abs(far.slopeX) + Math.abs(far.slopeZ)).toBeLessThan(Math.abs(near.slopeX) + Math.abs(near.slopeZ));
  });

  it('gives surface-hugging geometry the same inversion as the CPU (OCEAN_RESOLVE_GLSL)', () => {
    // 水花、艉流带贴的是"画出来的那片波面"：世界坐标 → 位移前坐标的反解必须
    // 和 CPU 版 oceanHeightAt 用同一张谱（每列波一次调用），迭代次数有上限。
    const calls = (OCEAN_RESOLVE_GLSL.match(/gwJ\s*\(/g) || []).length - 1;
    expect(calls).toBe(SWELL_SPECTRUM.length);
    expect(OCEAN_RESOLVE_GLSL).toContain('oceanSurfaceAt(');
    expect(OCEAN_RESOLVE_GLSL).toMatch(/for\s*\(int it = 0; it < \d+; it\+\+\)/);
    // 原有的入口不受影响
    expect(OCEAN_WAVE_GLSL).toContain('float oceanHeight(');
  });

  it('follows deep-water dispersion', () => {
    expect(swellSpeed(280) / swellSpeed(70)).toBeCloseTo(2, 6);
  });
});
