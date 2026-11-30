// 每帧渲染前的场景视觉同步。
//
// 三件事，都不触碰任何玩法逻辑：
//   1. 舰船浮态 —— 按 ocean_waves 的波高在船艏 / 艉 / 两舷采样，驱动模型
//      内层节点的升沉、纵摇、横摇与转向横倾；
//   2. 收集"不该出现在海面倒影里"的对象（界面叠加物、贴水面的泡沫）；
//   3. 登记主相机与点粒子的像素比例，驱动船已沉没的尾迹继续老化。
//
// 约定：buildShipModel() 把舰船模型挂成
//     group（逻辑变换：位置 + 航向）→ inner（浮态变换）→ 网格
// 并在 group.userData.hull 登记船体尺寸。逻辑代码只读写 group，血条、
// 名牌等直接挂在 group 下，不随船摇晃。
import { oceanHeightAt, OCEAN_TIME } from './ocean_waves.js';

// 点粒子换算成屏幕像素用的比例（投影矩阵的 y 缩放 × 画面高的一半），由
// 渲染管线每帧更新；没有渲染管线时（单元测试）是个合理的默认值。
export const POINT_SCALE = { value: 500 };

// 离相机超过这个距离就不再更新浮态：那时 0.5m 的误差不到 1 像素。
export const FLOAT_RANGE = 1500;
const GRAVITY = 9.8;
// 转向横倾的上限（弧度，约 13°）。这个游戏里舰船是在几十米的半径上转向的
//（比真实军舰小一个数量级），v·ω/g 照搬会把小船的横倾算到四五十度。
export const HEEL_MAX = 0.23;

// 各舰种对波浪的响应：大舰对短波"感觉"不到，横摇也轻；转向时的舷外
// 横倾（排水量舰船的特性）与 v²/(R·g) 成正比，小舰更明显。
const FLOAT_RESPONSE = {
  destroyer: { heave: 1.0, pitch: 1.0, roll: 1.15, turnHeel: 1.0 },
  cruiser: { heave: 0.95, pitch: 0.9, roll: 1.0, turnHeel: 0.85 },
  battleship: { heave: 0.85, pitch: 0.7, roll: 0.7, turnHeel: 0.45 },
  carrier: { heave: 0.85, pitch: 0.6, roll: 0.55, turnHeel: 0.35 },
  submarine: { heave: 1.0, pitch: 0.9, roll: 0.45, turnHeel: 0.5 },
};
const DEFAULT_RESPONSE = { heave: 1.0, pitch: 1.0, roll: 1.0, turnHeel: 0.8 };

// 船体登记信息。inner 是随浪摇晃的内层节点。
export function createShipFloat(inner, length, width, shipClass) {
  return {
    inner,
    length,
    width,
    response: FLOAT_RESPONSE[shipClass] || DEFAULT_RESPONSE,
    float: {
      init: false, lastX: 0, lastZ: 0, lastYaw: 0, speed: 0, yawRate: 0,
      heave: 0, pitch: 0, roll: 0,
    },
  };
}

const wrapAngle = (a) => {
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
};

function updateFloat(hull, group, t, dt, camDist) {
  const fs = hull.float;
  const resp = hull.response;
  const yaw = group.rotation.y;
  const px = group.position.x;
  const pz = group.position.z;

  if (!fs.init) {
    fs.init = true;
    fs.lastX = px;
    fs.lastZ = pz;
    fs.lastYaw = yaw;
  }
  // 航速与转向角速度由位移推得（不依赖任何引擎字段），刷新 / 重生瞬移
  // 时限幅，避免横倾突然打满。
  const spd = dt > 1e-4 ? Math.min(60, Math.hypot(px - fs.lastX, pz - fs.lastZ) / dt) : 0;
  const yawRate = dt > 1e-4 ? Math.max(-1, Math.min(1, wrapAngle(yaw - fs.lastYaw) / dt)) : 0;
  fs.lastX = px;
  fs.lastZ = pz;
  fs.lastYaw = yaw;
  const track = 1 - Math.exp(-dt * 4);
  fs.speed += (spd - fs.speed) * track;
  fs.yawRate += (yawRate - fs.yawRate) * track;

  // 四个采样点都在船体投影内（艏艉取 42% 船长，两舷取 45% 船宽）。
  const sinH = Math.sin(yaw);
  const cosH = Math.cos(yaw);
  const hl = hull.length * 0.42;
  const hb = hull.width * 0.45;
  const hF = oceanHeightAt(px + sinH * hl, pz + cosH * hl, t, camDist);
  const hA = oceanHeightAt(px - sinH * hl, pz - cosH * hl, t, camDist);
  // 船体局部 +x 是左舷（船艏朝 +z）。
  const hP = oceanHeightAt(px + cosH * hb, pz - sinH * hb, t, camDist);
  const hS = oceanHeightAt(px - cosH * hb, pz + sinH * hb, t, camDist);
  const hC = oceanHeightAt(px, pz, t, camDist);

  // 下潜后不再随浪（mesh 的 y 即潜深）：潜得越深响应越小。
  const dive = Math.max(0, Math.min(1, 1 + group.position.y / 2.5));

  const heaveT = resp.heave * (hC * 0.5 + (hF + hA + hP + hS) * 0.125) * dive;
  // rotation.x 为正时船艏下沉，所以艏高取负。
  const pitchT = -resp.pitch * Math.atan2(hF - hA, 2 * hl) * dive;
  // 转向横倾：向舷外倾（左转 → 右舷下沉 → rotation.z 为正）。用双曲正切
  // 软限幅：小舵量时几乎就是原值，满舵时平滑地贴着上限。
  const heelRaw = resp.turnHeel * 1.3 * fs.speed * fs.yawRate / GRAVITY;
  const heel = HEEL_MAX * Math.tanh(heelRaw / HEEL_MAX) * dive;
  const rollT = (resp.roll * Math.atan2(hP - hS, 2 * hb) + heel) * dive;

  // 舰船有惯性：升沉、纵摇快一些，横摇慢一些。
  const kFast = 1 - Math.exp(-dt * 5);
  const kSlow = 1 - Math.exp(-dt * 3.2);
  fs.heave += (heaveT - fs.heave) * kFast;
  fs.pitch += (pitchT - fs.pitch) * kFast;
  fs.roll += (rollT - fs.roll) * kSlow;

  hull.inner.position.y = fs.heave;
  hull.inner.rotation.set(fs.pitch, 0, fs.roll);
}

function isOverlay(obj) {
  if (obj.userData.noReflect) return true;
  if (obj.isSprite) return true;
  const m = obj.material;
  if (!m) return false;
  if (Array.isArray(m)) return m.some((x) => x && x.depthTest === false);
  return m.depthTest === false;
}

// 每帧调用一次（同一时间戳内的重复调用会被忽略）。返回是否真的执行了。
export function updateSceneVisuals(scene, camera, dt, now = performance.now()) {
  if (scene.userData._visSyncAt === now) return false;
  scene.userData._visSyncAt = now;
  // 主相机：水花等特效按它做远近分级。
  scene.userData._mainCamera = camera;
  // 船已经没了的尾迹（击沉的敌舰、退出的玩家）：泡沫继续老化，散完自清。
  const fading = scene.userData._fadingWakes;
  if (fading && fading.length) {
    for (let i = fading.length - 1; i >= 0; i--) {
      const w = fading[i];
      w.tick(dt, null);
      if (w.isSpent) w.destroy();
    }
  }

  const t = OCEAN_TIME.value;
  const overlay = scene.userData._overlayList || (scene.userData._overlayList = []);
  overlay.length = 0;
  const cx = camera.position.x;
  const cz = camera.position.z;

  scene.traverse((obj) => {
    if (isOverlay(obj)) overlay.push(obj);
    const hull = obj.userData.hull;
    if (hull && obj.visible) {
      const d = Math.hypot(obj.position.x - cx, obj.position.z - cz);
      if (d < FLOAT_RANGE) updateFloat(hull, obj, t, dt, d);
    }
  });
  return true;
}
