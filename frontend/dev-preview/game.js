// 引擎集成测试页（仅开发用）：直接驱动真正的 GameEngine —— 单机对局或
// 4v10 组队战，用来核对新渲染管线在真实玩法循环里的表现并抓运行时错误。
//   mode=solo|team   ship=battleship   level=8
//   yaw / pitch      环绕机位的偏航 / 俯仰（默认是游戏里的第三人称追尾视角）
//   hud=0|err        不显示 / 显示错误详情
//   auto=fire        自动前进并不停开火（核对炮口效应、尾迹在真实玩法循环里的表现）
//   hp=30            开局后把玩家的血量设为 30%（核对损伤火焰；低于 20% 火势更大）
//   sinkat=12 sinkn=2  开局第 12 秒让最近的 2 艘敌舰被击沉（核对沉没特效走的是真实的玩法路径）

import { GameEngine } from '/src/game/engine.js';

const params = new URLSearchParams(location.search);
const canvas = document.getElementById('view');
const hudEl = document.getElementById('hud');

const errors = [];
const origError = console.error.bind(console);
console.error = (...args) => {
  const text = args.map((a) => (a && a.message) || String(a)).join(' ');
  if (errors.length < 6 && !errors.includes(text)) errors.push(text);
  origError(...args);
};
window.addEventListener('error', (e) => { if (errors.length < 6) errors.push(`${e.message} @ ${e.filename}:${e.lineno}`); });
window.addEventListener('unhandledrejection', (e) => { if (errors.length < 6) errors.push('unhandled: ' + (e.reason && e.reason.message || e.reason)); });

const engine = new GameEngine();
engine.init(canvas);

const level = Math.max(4, Math.min(10, Number(params.get('level') || 8)));
const cls = params.get('ship') || 'battleship';
if (params.get('mode') === 'team') engine.startTeam(level, cls);
else engine.start(level, cls);

engine.controls.orbitYaw = Number(params.get('yaw') || 0);
engine.controls.orbitPitch = Number(params.get('pitch') || -0.18);

let lastHud = null;
engine.onHudUpdate = (h) => { lastHud = h; };

if (params.get('auto') === 'fire') {
  const drive = () => {
    engine.controls.keys.w = true;
    engine.controls.wantsFire = true;
    requestAnimationFrame(drive);
  };
  requestAnimationFrame(drive);
}

// 场景钩子：见文件头的 hp / sinkat。
const hpPct = params.get('hp');
if (hpPct !== null && engine.ship) engine.ship.hp = engine.ship.maxHp * Number(hpPct) / 100;
let sinkAt = params.has('sinkat') ? Number(params.get('sinkat')) * 1000 : null;
const sinkN = Number(params.get('sinkn') || 2);
const t0 = performance.now();
const fxStats = () => {
  const fx = engine.projectileManager && engine.projectileManager.fx;
  if (!fx) return null;
  return {
    soft: fx.softCount, fire: fx.fireCount, sparks: fx.sparkCount, foam: fx.foamCount, tracers: fx.tracers.count,
    explosions: fx.stats.explosions, splashes: fx.stats.splashes,
    playerFire: engine.ship && engine.ship.shipFx ? engine.ship.shipFx.fireLevel : -1,
  };
};

let ticks = 0;
setInterval(() => {
  ticks++;
  if (sinkAt !== null && performance.now() - t0 >= sinkAt) {
    // 走真实的玩法路径：血量归零，由引擎自己的结算去击沉它
    const list = engine.enemyManager ? engine.enemyManager.enemies.filter((e) => e.alive) : [];
    const px = engine.ship.position.x; const pz = engine.ship.position.z;
    list.sort((a, b) => Math.hypot(a.mesh.position.x - px, a.mesh.position.z - pz) - Math.hypot(b.mesh.position.x - px, b.mesh.position.z - pz));
    for (const e of list.slice(0, sinkN)) e.hp = 0;
    sinkAt = null;
  }
  const s = engine.renderer.stats;
  const h = lastHud;
  const lines = [
    `模式 ${params.get('mode') || 'solo'}  画质 ${s.tier}${s.scale < 1 ? ` @${s.scale}` : ''}  MSAA ${s.msaa}`,
    `引擎 FPS ${Math.round(engine._fps)}  绘制 ${s.calls} 次 / ${Math.round(s.triangles / 1000)}k 三角形`,
    h ? `HP ${Math.round(h.hp)}/${h.maxHp}  航速 ${Math.round(h.speed)} km/h  敌舰 ${h.enemyCount}  波次 ${h.wave}  等级 ${h.level}` : '',
  ];
  if (errors.length) lines.push(`⚠ 错误 ${errors.length} 条\n${errors.map((e) => '⚠ ' + e.replace(/\s+/g, ' ').slice(0, 700)).join('\n')}`);
  hudEl.textContent = lines.filter(Boolean).join('\n');
  document.getElementById('out').textContent = 'STATS ' + JSON.stringify({
    errors, fps: Math.round(engine._fps), tier: s.tier, scale: s.scale, msaa: s.msaa,
    calls: s.calls, triangles: s.triangles,
    size: [engine.renderer.domElement.width, engine.renderer.domElement.height],
    hud: h && { hp: Math.round(h.hp), enemyCount: h.enemyCount, wave: h.wave },
    fx: fxStats(),
    ticks,
  });
}, 500);
if (params.get('hud') === '0') hudEl.classList.add('off');
if (params.get('hud') === 'err') hudEl.style.maxWidth = '94vw';
