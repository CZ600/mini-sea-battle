// 画质档位（本地持久化）。
//
//   'auto'   —— 默认。从"高"起步，实测帧时间持续偏高时逐级降档
//   'high'   —— HDR + 多重采样 + 4 级阴影 + 海面倒影 + 辉光
//   'medium' —— HDR + FXAA + 2 级阴影 + 低分辨率倒影 + 辉光
//   'low'    —— 直接出画（无 HDR / 辉光 / 倒影），保留阴影
// 渲染管线在创建时读取一次，之后订阅变化；设置面板直接调用 setGraphicsQuality。

const STORAGE_KEY = 'wow.graphicsQuality';

export const GRAPHICS_QUALITY_PRESETS = Object.freeze(['auto', 'high', 'medium', 'low']);

export const GRAPHICS_QUALITY_LABELS = Object.freeze({
  auto: '自动',
  high: '高',
  medium: '中',
  low: '低',
});

const listeners = new Set();

// 当前实际生效的档位（'high' | 'medium' | 'low'）。自动模式下渲染管线每次降档
// 后写回这里，特效按它增减粒子数量。
export const GRAPHICS_TIER = { value: 'high' };

export function getGraphicsQuality() {
  try {
    const v = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
    return GRAPHICS_QUALITY_PRESETS.includes(v) ? v : 'auto';
  } catch {
    return 'auto';
  }
}

export function setGraphicsQuality(quality) {
  if (!GRAPHICS_QUALITY_PRESETS.includes(quality)) return;
  try {
    localStorage.setItem(STORAGE_KEY, quality);
  } catch {
    // 隐私模式等场景下存储不可用：仅对本次会话生效。
  }
  for (const fn of listeners) fn(quality);
}

export function subscribeGraphicsQuality(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
