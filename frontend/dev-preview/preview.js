// 画面预览页（仅开发用，不参与构建）：用游戏的真实模块搭一个可控的场景，
// 供逐项核对画面与测量帧耗时。所有变量都走 URL 参数，方便无头浏览器截图：
//
//   ship=battleship,cruiser   舰种列表（generic = 1~3 级的无舰种小船），none = 不放船
//   level=10                  舰船等级
//   cam=205,-14,95            相机：绕目标的方位角(°)、俯仰角(°)、距离(m)
//   target=0,5,0              相机注视点
//   t=40                      海面时钟（波浪相位），frames=6 渲染几帧
//   sun=25 sunaz=120          太阳仰角 / 方位角（度）—— 探索不同时段的光照
//   atmo=tauM:0.12,rayleighGain:3.6   覆盖大气模型参数
//   q=high|medium|low         画质档位（默认 high）
//   exposure=0.9              曝光
//   island=1                  在相机附近放一座岛（看浅水与拍岸浪）
//   speed=12                  舰船航速（生成航行尾迹）
//   move=1                    船真的往前开（默认只在原地转粒子，不出尾迹），镜头跟着船
//   fire=1                    所有船的主炮齐射一次；fireage=0.6 是开火后过了多少秒
//   freeze=1                  之后把时间停住（配合 fireage 拍确定的时刻）
//   fireyaw=0 firepitch=8    炮塔指向：相对船艏的旋回角 / 俯仰角（度）；firebarrels=2 每座炮塔开几根管
//   hud=0                     不显示调试信息
//
// 战斗特效演示（fx=...，可以逗号叠加；fxage=<秒> 之后截图）：
//   fire        舰船着火：hp=<血量百分比>（默认 30；低于 20 火势更大），fireship=<第几艘>
//   sink        舰船被击沉：sinkship=<第几艘>，fxage 就是沉没后过了多久
//   boom        一次命中爆炸：boom=hull|ground|torpedo|air boompower=<口径> boompos=x,y,z
//   splash      炮弹落水的水柱：splashpower=<口径> splashpos=x,z
//   underwater  深水炸弹的水下爆炸：splashpos=x,z
//   tracers     从各炮塔打出一轮真正的炮弹（曳光带、落水）：tracers=main|flak|all，
//               指向用 fireyaw / firepitch，fxage 是开火后过了多久
//
// 渲染完成后把统计信息写进 <pre id="out">（供 --dump-dom 读取）。

import * as THREE from 'three';
import { createScene, createRenderer, createCamera } from '/src/game/scene.js';
import { createWater } from '/src/game/water.js';
import { Terrain } from '/src/game/terrain.js';
import { Ship } from '/src/game/ship.js';
import { SUN_DIR, ATMOSPHERE } from '/src/game/atmosphere.js';
import { OCEAN_TIME } from '/src/game/ocean_waves.js';
import { setGraphicsQuality } from '/src/game/graphics_settings.js';
// 战斗特效演示要用的模块静态导入：顶层 await 会让无头浏览器在导入完成前就导出 DOM。
import { fxOf } from '/src/game/fx.js';
import { ProjectileManager } from '/src/game/projectile.js';
import * as cfg from '/src/game/config.js';
import { getTurretFireData } from '/src/game/turret.js';
import { MuzzleFX, muzzlePower } from '/src/game/muzzle_fx.js';

const params = new URLSearchParams(location.search);
const num = (k, d) => (params.has(k) ? Number(params.get(k)) : d);
const vec = (k, d) => (params.has(k) ? params.get(k).split(',').map(Number) : d);
const DEG = Math.PI / 180;

// 收集控制台错误：着色器编译失败在无头模式下只能从这里看到。
const errors = [];
const origError = console.error.bind(console);
console.error = (...args) => { errors.push(args.map((a) => (a && a.message) || String(a)).join(' ')); origError(...args); };
window.addEventListener('error', (e) => errors.push(`${e.message} @ ${e.filename}:${e.lineno}`));

// ── 太阳与大气（必须在建场景之前改：灯光颜色、天空 uniform 都在那时取值）──
const baseElev = Math.asin(SUN_DIR.y) / DEG;
const baseAz = Math.atan2(SUN_DIR.x, SUN_DIR.z) / DEG;
const elev = num('sun', baseElev);
const az = num('sunaz', baseAz);
SUN_DIR.set(Math.cos(elev * DEG) * Math.sin(az * DEG), Math.sin(elev * DEG), Math.cos(elev * DEG) * Math.cos(az * DEG)).normalize();
for (const pair of (params.get('atmo') || '').split(',')) {
  const [k, v] = pair.split(':');
  if (k && v !== undefined && k in ATMOSPHERE) ATMOSPHERE[k] = Number(v);
}

setGraphicsQuality(params.get('q') || 'high');

const scene = createScene();
const { renderer } = createRenderer(document.getElementById('view'));
const { camera } = createCamera();
renderer._r.toneMappingExposure = num('exposure', renderer._r.toneMappingExposure);

// 固定的岛屿布局：舰船周围 ±2km 内是开阔海面，远处几座岛做地平线上的剪影。
const FAR_ISLANDS = [
  { x: 2700, z: -2100, radius: 760, height: 170 },
  { x: -2600, z: 2300, radius: 620, height: 120 },
  { x: -3400, z: -1500, radius: 900, height: 210 },
  { x: 1500, z: 3300, radius: 520, height: 80 },
];
const terrain = params.get('island') === '1'
  ? new Terrain(scene, 0, [{ x: 190, z: 60, radius: 430, height: 95 }, ...FAR_ISLANDS])
  : new Terrain(scene, 0, FAR_ISLANDS);
const water = createWater(scene, terrain);
// 对照实验：norefl=1 关掉平面倒影（海面只用解析天空），用来区分问题来自
// 倒影贴图还是来自水面本身。
if (params.get('norefl') === '1') renderer._updateReflectionCamera = () => false;
// 对照实验：noshadow=1 关掉太阳阴影，用来区分"材质太暗"和"被错误地判成阴影"。
if (params.get('noshadow') === '1') scene.userData.sun.castShadow = false;
water.material.uniforms.uDebug.value = num('debug', 0);
// 调参：wf=deepR:0.002,deepG:0.013 之类的水面着色参数目前直接写在着色器里。

// ── 舰船 ──
const level = Math.max(1, Math.min(10, num('level', 10)));
const speed = num('speed', 0);
const shipList = (params.get('ship') || 'battleship').split(',').filter((s) => s && s !== 'none');
const ships = shipList.map((name, i) => {
  const cls = name === 'generic' ? null : name;
  const ship = new Ship(scene, cls ? level : Math.min(level, 3), cls);
  const len = ship.shipLength;
  const gap = num('spacing', 0);
  const x = (i - (shipList.length - 1) / 2) * (gap || len * 1.9);
  ship.position.set(x, 0, 0);
  ship.heading = num('heading', 90) * DEG;
  ship.velocityHeading = ship.heading;
  ship.speed = speed;
  ship.mesh.position.set(x, 0, 0);
  ship.mesh.rotation.y = ship.heading;
  return ship;
});
if (ships[0]) renderer.setShadowTarget(() => ships[0].mesh);
// 对照实验：nowake=1 关掉所有船的航行水花，nowake=points|ribbons|band 只关
// 其中一部分 —— 用来量水花各项的开销。
const nowake = params.get('nowake');
if (nowake === '1') for (const s of ships) { s.wake.destroy(); s.wake = null; }
else if (nowake) for (const s of ships) {
  const hide = () => {
    if (nowake === 'points') s.wake._wakeMesh.visible = false;
    if (nowake === 'ribbons') s.wake._trailMesh.visible = false;
    if (nowake === 'band') s.wake._bandMesh.visible = false;
  };
  hide();
  // _updateLod 每帧会重新置可见，这里持续压住
  const tick = s.wake.tick.bind(s.wake);
  s.wake.tick = (dt, sh) => { tick(dt, sh); hide(); };
}

// 调试：hide=water,sky,terrain,trees,ships 逐个隐藏，定位是哪个模块出的问题。
for (const name of (params.get('hide') || '').split(',')) {
  if (name === 'water') water.visible = false;
  if (name === 'sky') scene.userData.skyDome.visible = false;
  if (name === 'terrain') terrain.mesh.visible = false;
  if (name === 'trees') for (const t of terrain.treeMeshes) t.visible = false;
  if (name === 'ships') for (const s of ships) s.mesh.visible = false;
}

// ── 标定球（calib=1）：三颗反射率已知（0.18 / 0.5 / 1.0）的纯漫反射球，
// 用来直接读出"反射率 → 显示值"的映射，校准曝光与光照。
let calib = [];
if (params.get('calib') === '1') {
  for (const [i, a] of [0.18, 0.5, 1.0].entries()) {
    const m = new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(a, a, a), roughness: 1, metalness: 0 });
    const sph = new THREE.Mesh(new THREE.SphereGeometry(2.2, 32, 16), m);
    sph.position.set((i - 1) * 6, 6, 0);
    sph.castShadow = false; sph.receiveShadow = false;
    scene.add(sph);
    calib.push(sph);
  }
}

// 调试：paintdeck=red 把顶点数最少的带贴图网格（航母甲板面）染成纯色
if (params.get('paintdeck') && ships[0]) {
  let target = null;
  ships[0].mesh.traverse((o) => {
    if (o.isMesh && o.material.map && (!target || o.geometry.attributes.position.count < target.geometry.attributes.position.count)) target = o;
  });
  if (target) {
    target.material = new THREE.MeshStandardMaterial({ color: params.get('paintdeck'), roughness: 0.8, metalness: 0 });
    target.position.y += num('liftdesk', 0);
    target.geometry.computeBoundingBox();
    const bb = target.geometry.boundingBox;
    console.error('painted deck mesh', target.geometry.attributes.position.count, 'verts; pos', JSON.stringify(target.position), 'bbox y', bb.min.y.toFixed(2), bb.max.y.toFixed(2), 'x', bb.min.x.toFixed(1), bb.max.x.toFixed(1), 'z', bb.min.z.toFixed(1), bb.max.z.toFixed(1), 'side', target.material.side, 'visible', target.visible, 'parent children', target.parent.children.length);
  }
}

// 调试：hidebatch=<材质颜色hex> 隐藏第一艘船上使用该颜色材质的普通网格
if (params.get('hidebatch') && ships[0]) {
  const key = params.get('hidebatch').toLowerCase();
  ships[0].mesh.traverse((o) => {
    if (o.isMesh && !o.isInstancedMesh && o.material.color && o.material.color.getHexString() === key) o.visible = false;
  });
}
// 调试：hideverts=<顶点数> 隐藏第一艘船上顶点数正好相同的普通网格
if (params.get('hideverts') && ships[0]) {
  const key = Number(params.get('hideverts'));
  ships[0].mesh.traverse((o) => {
    if (o.isMesh && !o.isInstancedMesh && o.geometry.attributes.position.count === key) o.visible = false;
  });
}

// 光源隔离：noibl=1 关环境贴图、nohemi=1 关半球光、nosun=1 关太阳。
for (const l of scene.children) {
  if (l.isHemisphereLight && params.get('nohemi') === '1') l.visible = false;
}
if (params.get('noibl') === '1') scene.userData.skyDome.userData.noEnv = true;

// ── 相机 ──
// 默认机位：侧光（太阳在画面左前方 ~65°），船体受光面与阴影面都看得见。
const [yawDeg, pitchDeg, dist] = vec('cam', [110, -14, 95]);
const tgt = new THREE.Vector3(...vec('target', [0, 5, 0]));
{
  const yaw = yawDeg * DEG;
  const pitch = pitchDeg * DEG;
  camera.position.set(
    tgt.x + Math.sin(yaw) * Math.cos(pitch) * dist,
    tgt.y + Math.sin(-pitch) * dist,
    tgt.z + Math.cos(yaw) * Math.cos(pitch) * dist,
  );
  camera.lookAt(tgt);
  camera.updateMatrixWorld();
}

// ── 逐帧渲染 ──
const frames = Math.max(1, num('frames', 6));
const dt = num('dt', 1 / 60);
const preroll = num('preroll', 150);
OCEAN_TIME.value = num('t', 40);
const dome = scene.userData.skyDome;

// turn=角速度（rad/s）：船一边前进一边转向，用来看转向横倾。
const turnRate = num('turn', 0);
const move = params.get('move') === '1';

// 镜头相对领航船的偏移：船往前开时镜头跟着走。
const lead = ships[0] || null;
let camOffset = null;
let tgtOffset = null;
if (lead && move) {
  camOffset = camera.position.clone().sub(lead.position);
  tgtOffset = tgt.clone().sub(lead.position);
}

// 炮口效应（fire=1 时建）；空转的每一步跟着推进。
let muzzleFx = null;
// 战斗特效（fx=... 时建）与曳光演示用的炮弹管理器。
let worldFx = null;
let projMgr = null;

function stepWater() {
  OCEAN_TIME.value += dt * 0.5;
  if (muzzleFx) muzzleFx.update(dt);
  if (projMgr) projMgr.update(dt, null, []);          // 里面会推进特效池
  else if (worldFx) worldFx.update(dt);
  else if (scene.userData._fx) scene.userData._fx.update(dt);   // 舰船自己的排烟
  dome.material.uniforms.time.value = OCEAN_TIME.value;
  if (lead && move) {
    lead.position.x += Math.sin(lead.heading) * speed * dt;
    lead.position.z += Math.cos(lead.heading) * speed * dt;
    lead.mesh.position.set(lead.position.x, 0, lead.position.z);
    tgt.set(lead.position.x + tgtOffset.x, tgtOffset.y, lead.position.z + tgtOffset.z);
    camera.position.set(tgt.x + camOffset.x, tgt.y + camOffset.y, tgt.z + camOffset.z);
    camera.lookAt(tgt);
    camera.updateMatrixWorld();
  }
  water.material.uniforms.uCameraPos.value.copy(camera.position);
  for (const s of ships) {
    if (!s.alive) s.updateSinking(dt);
    // 沉没中的船不再前进，也不再拖出新的尾迹（与引擎里的做法一致）
    if (s.alive) s.tickWake(dt);
    else if (s.wake) s.wake.tick(dt, null);
    s.tickFx(dt);
    if (turnRate) {
      s.heading += turnRate * dt;
      s.mesh.rotation.y = s.heading;
      s.mesh.position.x += Math.sin(s.heading) * speed * dt;
      s.mesh.position.z += Math.cos(s.heading) * speed * dt;
    }
  }
}
// 先空转一段让尾迹铺开（不渲染）
for (let i = 0; i < preroll; i++) stepWater();

// ── 开火演示：把每座炮塔转到指定指向，从每根炮管的炮口触发炮口效应，再让
// 船继续开 fireage 秒 —— 用来拍开火之后各个时刻的画面。──
if (params.get('fire') === '1') {
  muzzleFx = new MuzzleFX(scene);
  const yaw = num('fireyaw', 0) * DEG;
  const pitch = num('firepitch', 8) * DEG;
  const nBarrels = Math.max(1, Math.min(3, num('firebarrels', 2)));
  const only = params.get('fireship');      // 只让第几艘船开火（默认全部）
  for (const [si, s] of ships.entries()) {
    if (only !== null && Number(only) !== si) continue;
    for (const t of s.turrets) {
      t.currentYaw = yaw;
      t.currentPitch = pitch;
      t.group.rotation.y = yaw;
      t.barrelPivot.rotation.x = -pitch;
    }
    s.mesh.updateMatrixWorld(true);
    for (const t of s.turrets) {
      for (let b = 0; b < Math.min(nBarrels, t.barrels.length); b++) {
        const { origin, direction } = getTurretFireData(t, s.heading, b);
        muzzleFx.blast(origin, direction, muzzlePower('shell', s.damage));
      }
    }
  }
  for (let i = 0; i < Math.round(num('fireage', 0.6) / dt); i++) stepWater();
}

// ── 战斗特效演示（见文件头的 fx= 参数）──
const fxList = (params.get('fx') || '').split(',').filter(Boolean);
if (fxList.length) {
  worldFx = fxOf(scene);
  // 对照实验：nofx=tracers,soft,fire,sparks,foam 把对应的特效网格挪到镜头不渲染的图层
  const off = (params.get('nofx') || '').split(',');
  const hide = (m) => { if (m) m.layers.set(31); };
  for (const n of off) {
    if (n === 'tracers') hide(worldFx.tracers._mesh);
    if (n === 'soft') { hide(worldFx.soft._main && worldFx.soft._main.mesh); hide(worldFx.soft._refl && worldFx.soft._refl.mesh); }
    if (n === 'fire') hide(worldFx.fire._mesh);
    if (n === 'sparks') hide(worldFx.sparks._mesh);
    if (n === 'foam') hide(worldFx.foam._mesh);
  }
  const only = (key) => {
    const v = params.get(key);
    return v === null ? null : Number(v);
  };
  for (const name of fxList) {
    if (name === 'fire') {
      const pick = only('fireship');
      for (const [si, s] of ships.entries()) {
        if (pick !== null && pick !== si) continue;
        s.hp = s.maxHp * num('hp', 30) / 100;
      }
    } else if (name === 'sink') {
      const pick = only('sinkship');
      for (const [si, s] of ships.entries()) {
        if (pick !== null && pick !== si) continue;
        s.sink();
      }
    } else if (name === 'boom') {
      // boomon=<炮塔序号>：在领航船的那座炮塔上炸（看爆炸相对舰体的大小）
      let bx; let by; let bz;
      const on = only('boomon');
      if (on !== null && ships[0] && ships[0].turrets[on]) {
        ships[0].mesh.updateMatrixWorld(true);
        const w = ships[0].turrets[on].group.getWorldPosition(new THREE.Vector3());
        bx = w.x; by = w.y + 0.6; bz = w.z;
      } else {
        [bx, by, bz] = vec('boompos', [0, 4, 15]);
      }
      worldFx.explosion(bx, by, bz, params.get('boom') || 'hull', num('boompower', 1.6), null);
    } else if (name === 'splash') {
      const [sx, sz] = vec('splashpos', [0, 25]);
      worldFx.splash(sx, sz, num('splashpower', 1.5));
    } else if (name === 'underwater') {
      const [sx, sz] = vec('splashpos', [0, 25]);
      worldFx.underwaterBlast(sx, sz, num('splashpower', 1.5));
    } else if (name === 'tracers') {
      const which = params.get('tracers') || 'main';
      const yaw = num('fireyaw', 0) * DEG;
      const pitch = num('firepitch', 4) * DEG;
      const flakPitch = num('flakpitch', 70) * DEG;
      projMgr = new ProjectileManager(scene, terrain, null);
      for (const [si, s] of ships.entries()) {
        const owner = si === 0 ? 'player' : 'enemy';
        if (which === 'main' || which === 'all') {
          for (const t of s.turrets) { t.currentYaw = yaw; t.currentPitch = pitch; t.group.rotation.y = yaw; t.barrelPivot.rotation.x = -pitch; }
          for (const t of s.secondaryTurrets) { t.currentYaw = yaw; t.currentPitch = pitch; t.group.rotation.y = yaw; t.barrelPivot.rotation.x = -pitch; }
          s.mesh.updateMatrixWorld(true);
          for (const t of s.turrets) {
            for (let b = 0; b < t.barrels.length; b++) {
              const { origin, direction } = getTurretFireData(t, s.heading, b);
              projMgr.fire(origin, direction, s.damage, owner, cfg.getMuzzleSpeed(s.shipClass), cfg.getCannonDrag(s.shipClass), 'shell');
            }
          }
          for (const t of s.secondaryTurrets) {
            for (let b = 0; b < t.barrels.length; b++) {
              const { origin, direction } = getTurretFireData(t, s.heading, b);
              projMgr.fire(origin, direction, cfg.SECONDARY.damage, owner, cfg.SECONDARY.muzzleSpeed, cfg.SECONDARY.drag, 'secondary');
            }
          }
        }
        if (which === 'flak' || which === 'all') {
          const aa = cfg.getClassAa(s.shipClass);
          const tier = aa ? cfg.getAaTier(aa.tier) : null;
          if (tier) {
            for (const m of s.aaMounts) { m.currentYaw = yaw + 0.3; m.currentPitch = flakPitch; m.group.rotation.y = yaw + 0.3; m.barrelPivot.rotation.x = -flakPitch; }
            s.mesh.updateMatrixWorld(true);
            for (const m of s.aaMounts) {
              for (let b = 0; b < m.barrels.length; b++) {
                const { origin, direction } = getTurretFireData(m, s.heading, b);
                projMgr.fire(origin, direction, tier.damage, owner, tier.muzzleSpeed, cfg.AA_DRAG, 'flak');
              }
            }
          }
        }
      }
    }
  }
  for (let i = 0; i < Math.round(num('fxage', 0.5) / dt); i++) stepWater();
}

const gl = renderer.getContext();
const px = new Uint8Array(4);
const times = [];
let frame = 0;

// 调试：showrt=a / rgb 把倒影贴图（镜像相机画的那张）整张盖在画面上，
// amp=8 放大微弱值 —— 用来直接看贴图里的遮罩或颜色。
let blitReflection = null;
if (params.get('showrt')) {
  const channel = params.get('showrt') === 'a' ? 'vec3(c.a)' : 'c.rgb';
  const blitMat = new THREE.ShaderMaterial({
    uniforms: { t: { value: null }, uAmp: { value: num('amp', 1) } },
    vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `uniform sampler2D t; uniform float uAmp; varying vec2 vUv;
      void main(){ vec4 c = texture2D(t, vUv); gl_FragColor = vec4(${channel} * uAmp, 1.0); }`,
    depthTest: false, depthWrite: false,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blitMat);
  quad.frustumCulled = false;
  const quadScene = new THREE.Scene();
  quadScene.add(quad);
  const quadCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  blitReflection = () => {
    const rt = renderer._reflRT;
    if (!rt) return;
    blitMat.uniforms.t.value = rt.texture;
    const r = renderer._r;
    r.setRenderTarget(null);
    r.render(quadScene, quadCamera);
  };
}

// freeze=1：渲染完成后不再推进模拟（截图的时刻不确定，要拍开火后第 N 毫秒
// 的画面就得把时间停在那里）。
const freeze = params.get('freeze') === '1';

// 统计完成后继续渲染：无头浏览器截图的时刻不确定，画布里要始终有完整的一帧。
function idle() {
  if (!freeze) stepWater();
  renderer.render(scene, camera);
  if (blitReflection) blitReflection();
  requestAnimationFrame(idle);
}

function step() {
  stepWater();
  const t0 = performance.now();
  renderer.render(scene, camera);
  // 读回一个像素，强制 GPU 完成本帧：得到的是真实帧耗时而非提交耗时
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  times.push(performance.now() - t0);
  frame++;
  if (frame < frames) {
    requestAnimationFrame(step);
  } else {
    finish();
    requestAnimationFrame(idle);
  }
}

function finish() {
  const s = renderer.stats;
  const warm = times.slice(2);
  const u = water.material.uniforms;
  const info = {
    errors,
    tier: s.tier,
    scale: s.scale,
    msaa: s.msaa,
    calls: s.calls,
    triangles: s.triangles,
    frameMsCpu: +s.frameMs.toFixed(2),
    frameMsGpuMean: +(warm.reduce((a, b) => a + b, 0) / Math.max(1, warm.length)).toFixed(2),
    frameMsAll: times.map((t) => +t.toFixed(1)),
    size: [renderer._r.domElement.width, renderer._r.domElement.height],
    reflection: u.uHasReflection.value,
    shadow: u.uHasShadow.value,
    gl: gl.getParameter(gl.VERSION),
    ships: ships.map((s2) => `${s2.shipClass || 'generic'} L${s2.shipLength}m × ${s2.shipWidth}m`),
  };
  // 特效池里此刻的粒子数，以及各个顶点缓冲里非有限值（NaN / Infinity）的个数
  const wfx = scene.userData._fx;
  if (wfx) {
    info.fx = { soft: wfx.softCount, fire: wfx.fireCount, sparks: wfx.sparkCount, foam: wfx.foamCount, tracers: wfx.tracers.count };
    const bad = (arr) => { let c = 0; for (let i = 0; i < arr.length; i++) if (!Number.isFinite(arr[i])) c++; return c; };
    const t = wfx.tracers;
    const tb = t._buf.array;
    let tmax = 0;
    for (let i = 0; i < tb.length; i++) { const v = Math.abs(tb[i]); if (Number.isFinite(v) && v > tmax) tmax = v; }
    info.fxBad = {
      tracers: bad(tb), tracerMax: +tmax.toFixed(1), tracerActive: t._active,
      softA: wfx.soft._refl ? bad(wfx.soft._refl.attr.iPos.array) : 0,
      softB: wfx.soft._main ? bad(wfx.soft._main.attr.iPos.array) : 0,
      fire: bad(wfx.fire._mesh.geometry.attributes.iPos.array),
    };
  }
  // 材质诊断：第一艘船的每个网格用了什么材质、贴图多大、几何有多少顶点
  info.meshes = [];
  ships[0]?.mesh.traverse((o) => {
    if (!o.isMesh && !o.isInstancedMesh) return;
    const m = o.material;
    info.meshes.push(`${o.isInstancedMesh ? 'inst' : 'mesh'} ${m.type.replace('Mesh', '')} map=${m.map ? m.map.image.width + 'x' + m.map.image.height : '-'} nmap=${m.normalMap ? 1 : 0} verts=${o.geometry.attributes.position.count} color=${m.color ? m.color.getHexString() : ''}`);
  });
  // 导出第一艘船上各类贴图的缩略图（dumptex=1），dataURL 写进隐藏元素供外部提取
  if (params.get('dumptex') === '1' && ships[0]) {
    const seen = new Set();
    let k = 0;
    ships[0].mesh.traverse((o) => {
      const img = o.material && o.material.map && o.material.map.image;
      if (!img || seen.has(img)) return;
      seen.add(img);
      const c = document.createElement('canvas');
      c.width = 512; c.height = 128;
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      const el = document.createElement('pre');
      el.id = 'tex' + (k++);
      el.textContent = c.toDataURL('image/png');
      document.body.appendChild(el);
    });
  }
  document.getElementById('out').textContent = 'STATS ' + JSON.stringify(info);
  document.body.dataset.done = '1';
  if (params.get('hud') !== '0') {
    // 错误直接显示在画面上：无头截图时读不到控制台，只能从像素里看。
    const errText = errors.slice(0, 4).map((e) => '⚠ ' + e.replace(/\s+/g, ' ').slice(0, 900)).join('\n');
    document.getElementById('hud').textContent =
      `画质 ${s.tier}${s.scale < 1 ? ` @${s.scale}` : ''}  MSAA ${s.msaa}\n` +
      `绘制 ${s.calls} 次 / ${Math.round(s.triangles / 1000)}k 三角形\n` +
      `GPU 帧耗时 ${info.frameMsGpuMean} ms（${info.size[0]}×${info.size[1]}）\n` +
      `倒影 ${info.reflection ? '开' : '关'}  阴影 ${info.shadow ? '开' : '关'}\n` +
      (errors.length ? `错误 ${errors.length} 条\n${errText}\n` : '');
    if (params.get('hud') === 'err') {
      const h = document.getElementById('hud');
      h.style.maxWidth = '96vw'; h.style.maxHeight = '96vh'; h.style.overflow = 'hidden'; h.style.fontSize = '11px';
    }
  }
  window.__preview = { info, scene, camera, renderer, ships, water, THREE };
}

// 性能模式（perf=1）：不用 rAF，在页面加载期间同步连渲若干帧，每帧读回
// 一个像素强制 GPU 完成 —— 无头浏览器不挂虚拟时钟时 performance.now()
// 走真实时间，测得的就是真实帧耗时（包含倒影 / 阴影 / 辉光全部 pass）。
if (params.get('perf') === '1') {
  const n = frames + 4;
  const perf = [];
  const timed = () => {
    stepWater();
    const t0 = performance.now();
    renderer.render(scene, camera);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return +(performance.now() - t0).toFixed(2);
  };
  // 交错 A/B（ab=water|sky|terrain|trees|ships 逐帧切换显隐；abq=high,low
  // 按块切换画质档位）：这台机器的后台负载随时在变，隔一段时间各测一次的
  // 数字没法比。交替测、各取最小值，差值才是该项的真实开销。
  const ab = params.get('ab');
  const abq = params.get('abq');
  let abInfo = null;
  if (ab || abq) {
    const groups = {
      water: [water], sky: [dome], terrain: [terrain.mesh],
      trees: [...terrain.treeMeshes], ships: ships.map((s) => s.mesh),
      wake: ships.map((s) => s.wake).filter(Boolean),
    };
    const stat = (a) => { const s = [...a].sort((x, y) => x - y); return { min: s[0], median: s[s.length >> 1], n: s.length }; };
    if (ab) {
      const objs = groups[ab] || [];
      const on = [];
      const off = [];
      for (let i = 0; i < n; i++) {
        const v = i % 2 === 0;
        for (const o of objs) { if (o.enabled !== undefined) o.enabled = v; else o.visible = v; }
        (v ? on : off).push(timed());
      }
      for (const o of objs) { if (o.enabled !== undefined) o.enabled = true; else o.visible = true; }
      abInfo = { on: stat(on.slice(4)), off: stat(off.slice(4)) };
    } else {
      const tiers = abq.split(',');
      const res = tiers.map(() => []);
      for (let b = 0; b * 8 < n; b++) {
        tiers.forEach((q, k) => {
          setGraphicsQuality(q);
          for (let i = 0; i < 4; i++) timed();      // 切换后先热身（重建渲染目标）
          for (let i = 0; i < 4; i++) res[k].push(timed());
        });
      }
      abInfo = {};
      tiers.forEach((q, k) => { abInfo[q] = stat(res[k]); });
    }
  }
  for (let i = 0; i < (abInfo ? 2 : n); i++) perf.push(timed());
  const warm = perf.slice(frames);
  const info = {
    errors,
    tier: renderer.stats.tier, scale: renderer.stats.scale, msaa: renderer.stats.msaa,
    calls: renderer.stats.calls, triangles: renderer.stats.triangles,
    size: [renderer._r.domElement.width, renderer._r.domElement.height],
    ships: ships.length,
    frameMsAll: perf,
    frameMsWarm: warm,
    ab: abInfo,
    frameMsGpuMean: +(warm.reduce((a, b) => a + b, 0) / Math.max(1, warm.length)).toFixed(2),
    frameMsGpuMax: Math.max(...warm),
  };
  document.getElementById('out').textContent = 'STATS ' + JSON.stringify(info);
  document.body.dataset.done = '1';
} else if (params.get('sync') !== '0') {
  // 同步模式（特效演示的默认）：不等 rAF，直接同步连渲几帧再写统计。无头浏览器
  // 里 rAF 链偶尔不触发，统计就读不到；而且同步渲染停下的时刻一定就是 fxage
  // 那一刻（rAF 空转会在截图前把模拟继续往前推）。sync=0 回到 rAF 链。
  for (let i = 0; i < frames; i++) {
    if (!freeze) stepWater();
    const t0 = performance.now();
    renderer.render(scene, camera);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    times.push(performance.now() - t0);
    frame++;
  }
  finish();
  requestAnimationFrame(idle);
} else {
  requestAnimationFrame(step);
}
