// 仅供 wow-visuals 工作副本使用的 Vite 包装配置：沿用 frontend/vite.config.js
// 的全部设置，只把缓存目录指到副本内部，避免经 node_modules 联接写回原项目。
import base from '../frontend/vite.config.js';

export default {
  ...base,
  root: new URL('../frontend', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
  cacheDir: new URL('./vite-cache', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
};
