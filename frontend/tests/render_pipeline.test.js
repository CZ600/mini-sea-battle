import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as THREE from 'three';
import {
  QUALITY_PRESETS, AUTO_LADDER, CLOUD_SHADOW_SIZE, CLOUD_SHADOW_UNIFORMS, RenderPipeline,
} from '../src/game/render_pipeline.js';
import { SUN_DIR, CLOUD_HEIGHT } from '../src/game/atmosphere.js';
import {
  GRAPHICS_QUALITY_PRESETS, GRAPHICS_QUALITY_LABELS,
  getGraphicsQuality, setGraphicsQuality, subscribeGraphicsQuality,
} from '../src/game/graphics_settings.js';

// 渲染管线本身要 WebGL 上下文，Node 里建不出来；这里测的是它的数据契约
// （画质档位、降档阶梯、共享 uniform）和几处靠源码结构守住的不变量。

describe('quality presets', () => {
  it('define every knob for high / medium / low', () => {
    for (const tier of ['high', 'medium', 'low']) {
      const p = QUALITY_PRESETS[tier];
      expect(p, tier).toBeDefined();
      for (const key of ['msaa', 'fxaa', 'reflection', 'shadowMapSize', 'bloom', 'hdr']) {
        expect(p[key], `${tier}.${key}`).toBeDefined();
      }
    }
  });

  it('step down monotonically from high to low', () => {
    const order = ['high', 'medium', 'low'];
    for (let i = 1; i < order.length; i++) {
      const hi = QUALITY_PRESETS[order[i - 1]];
      const lo = QUALITY_PRESETS[order[i]];
      expect(hi.shadowMapSize).toBeGreaterThanOrEqual(lo.shadowMapSize);
      expect(hi.reflection).toBeGreaterThanOrEqual(lo.reflection);
    }
  });

  it('never combine MSAA with FXAA, and drop HDR extras on the low tier', () => {
    const { high, medium, low } = QUALITY_PRESETS;
    expect(high.msaa).toBeGreaterThan(0);
    expect(high.fxaa).toBe(false);
    expect(medium.fxaa).toBe(true);
    expect(low.hdr).toBe(false);
    expect(low.bloom).toBe(false);
    expect(low.reflection).toBe(0);
    // 低档仍然保留阴影（舰船的影子是画面里最重要的一个提示）
    expect(low.shadowMapSize).toBeGreaterThan(0);
  });
});

describe('auto quality ladder', () => {
  it('starts at full-resolution high and ends at low', () => {
    expect(AUTO_LADDER[0]).toEqual({ tier: 'high', scale: 1.0 });
    expect(AUTO_LADDER[AUTO_LADDER.length - 1].tier).toBe('low');
  });

  it('only uses known tiers and sane render scales, never going back up', () => {
    const rank = { high: 0, medium: 1, low: 2 };
    for (let i = 0; i < AUTO_LADDER.length; i++) {
      const step = AUTO_LADDER[i];
      expect(QUALITY_PRESETS[step.tier]).toBeDefined();
      expect(step.scale).toBeGreaterThan(0.5);
      expect(step.scale).toBeLessThanOrEqual(1);
      if (i > 0) expect(rank[step.tier]).toBeGreaterThanOrEqual(rank[AUTO_LADDER[i - 1].tier]);
    }
  });
});

describe('cloud shadow uniforms (shared by water and every lit material)', () => {
  it('cover a square that follows the camera, with the sun offset for slanted light', () => {
    expect(CLOUD_SHADOW_UNIFORMS.uCloudCenter.value).toBeInstanceOf(THREE.Vector2);
    expect(CLOUD_SHADOW_UNIFORMS.uCloudSize.value).toBe(CLOUD_SHADOW_SIZE);
    const off = CLOUD_SHADOW_UNIFORMS.uSunOffset.value;
    expect(off.x).toBeCloseTo((SUN_DIR.x / SUN_DIR.y) * CLOUD_HEIGHT, 6);
    expect(off.y).toBeCloseTo((SUN_DIR.z / SUN_DIR.y) * CLOUD_HEIGHT, 6);
  });
});

describe('RenderPipeline facade (engines only know renderer.render(scene, camera))', () => {
  it('exposes the renderer surface the engines use', () => {
    const proto = RenderPipeline.prototype;
    for (const name of ['render', 'dispose', 'setShadowTarget', 'getContext']) {
      expect(typeof proto[name], name).toBe('function');
    }
    for (const name of ['domElement', 'info']) {
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      expect(desc, name).toBeDefined();
      expect(typeof desc.get).toBe('function');
    }
  });

  it('binds the FXAA input before drawing it (medium tier once rendered black)', () => {
    const src = RenderPipeline.prototype.render.toString();
    const bind = src.indexOf('tDiffuse.value = this._ldrRT.texture');
    const draw = src.indexOf('_draw(this._fxaaMat, null)');
    expect(bind).toBeGreaterThanOrEqual(0);
    expect(draw).toBeGreaterThan(bind);
  });

  it('restores everything it changes for the reflection pass', () => {
    const src = RenderPipeline.prototype.render.toString();
    // 太阳日面开关、穹顶的倒影标记、场景背景、清屏色与自动清屏：都要先存后还。
    expect(src).toMatch(/uSunDisk\.value = prevDisk/);
    expect(src).toMatch(/uReflPass\.value = 1/);
    expect(src).toMatch(/uReflPass\.value = 0/);
    expect(src).toMatch(/scene\.background = background/);
    expect(src).toMatch(/r\.setClearColor\(_clearColor, prevClearAlpha\)/);
    expect(src).toMatch(/r\.autoClear = prevAutoClear/);
    // 倒影贴图的清屏 alpha 必须是 0：海面着色器用 alpha 区分"有物体"与"空白"
    expect(src).toMatch(/setClearColor\((?:0x0+|0), 0\)/);
  });
});

describe('graphics quality setting', () => {
  let store;
  beforeEach(() => {
    store = new Map();
    vi.stubGlobal('localStorage', {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('lists auto / high / medium / low with Chinese labels', () => {
    expect([...GRAPHICS_QUALITY_PRESETS]).toEqual(['auto', 'high', 'medium', 'low']);
    for (const q of GRAPHICS_QUALITY_PRESETS) expect(GRAPHICS_QUALITY_LABELS[q]).toBeTruthy();
  });

  it('defaults to auto', () => {
    expect(getGraphicsQuality()).toBe('auto');
  });

  it('round-trips every preset through localStorage', () => {
    for (const q of GRAPHICS_QUALITY_PRESETS) {
      setGraphicsQuality(q);
      expect(getGraphicsQuality()).toBe(q);
      expect(store.get('wow.graphicsQuality')).toBe(q);
    }
  });

  it('falls back to auto on an unknown stored value and ignores unknown input', () => {
    store.set('wow.graphicsQuality', 'ultra');
    expect(getGraphicsQuality()).toBe('auto');
    setGraphicsQuality('high');
    setGraphicsQuality('cinematic');
    expect(getGraphicsQuality()).toBe('high');
  });

  it('notifies subscribers once per change until they unsubscribe', () => {
    const seen = [];
    const off = subscribeGraphicsQuality((q) => seen.push(q));
    setGraphicsQuality('low');
    setGraphicsQuality('medium');
    expect(seen).toEqual(['low', 'medium']);
    off();
    setGraphicsQuality('high');
    expect(seen).toEqual(['low', 'medium']);
  });

  it('works for the session when storage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(getGraphicsQuality()).toBe('auto');
    const seen = [];
    subscribeGraphicsQuality((q) => seen.push(q));
    expect(() => setGraphicsQuality('medium')).not.toThrow();
    expect(seen).toEqual(['medium']);
  });
});
