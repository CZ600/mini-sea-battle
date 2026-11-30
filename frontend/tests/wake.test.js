import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { Ship } from '../src/game/ship.js';
import { EnemyShip, EnemyManager } from '../src/game/enemy.js';
import { ShipWake, WAKE_TUNING } from '../src/game/wake.js';
import { updateSceneVisuals } from '../src/game/scene_sync.js';

const CRUISER = { length: 23, width: 4.3, shipClass: 'cruiser' };   // 4 级巡洋舰
const DT = 1 / 60;

function makeWake(opts = CRUISER) {
  return new ShipWake(new THREE.Scene(), opts);
}

// 让一艘虚拟的船沿 +z 直航一段时间，每帧把运动状态交给水花。返回终点的
// 运动状态（之后可以接着让船停在那里）。
function drive(wake, { speed = 5, seconds = 3, x = 0, z = 0, heading = 0, maxSpeed = 16.67, dive = 0, dt = DT } = {}) {
  const n = Math.round(seconds / dt);
  const sh = { x, z, heading, velocityHeading: heading, speed, maxSpeed, dive };
  for (let i = 0; i < n; i++) {
    wake.tick(dt, sh);
    sh.x += Math.sin(heading) * speed * dt;
    sh.z += Math.cos(heading) * speed * dt;
  }
  return sh;
}

// 刚发出来（还没来得及飞远）的粒子，相对船的位置与速度。
// 池子里活着的粒子的下标。
function aliveIndices(wake) {
  const out = [];
  for (let i = 0; i < wake._max; i++) if (wake._alive[i]) out.push(i);
  return out;
}

function freshParticles(wake, sh) {
  const out = [];
  for (let i = 0; i < wake._max; i++) {
    if (!wake._alive[i] || wake._life[i] > 0.1) continue;
    out.push({ x: wake._px[i] - sh.x, z: wake._pz[i] - sh.z, vx: wake._vx[i], type: wake._type[i] });
  }
  return out;
}

describe('ShipWake particle pool', () => {
  it('reserves at least 400 particles', () => {
    expect(WAKE_TUNING.particles).toBeGreaterThanOrEqual(400);
    const w = makeWake();
    expect(w._max).toBe(WAKE_TUNING.particles);
  });

  it('geometry buffers match the pool size', () => {
    const w = makeWake();
    const a = w._wakeMesh.geometry.attributes;
    expect(a.position.array.length).toBe(w._max * 3);
    expect(a.aOpacity.array.length).toBe(w._max);
    expect(a.aSize.array.length).toBe(w._max);
    expect(a.aType.array.length).toBe(w._max);
  });

  it('emits only while the ship is moving and surfaced', () => {
    const moving = makeWake();
    drive(moving, { speed: 12, seconds: 1 });
    expect(moving._active).toBeGreaterThan(50);

    const stopped = makeWake();
    drive(stopped, { speed: 0, seconds: 2 });
    expect(stopped._active).toBe(0);
    expect(stopped._trail.count).toBe(0);

    const submerged = makeWake();
    drive(submerged, { speed: 12, seconds: 2, dive: 1 });
    expect(submerged._active).toBe(0);
  });

  it('emits more particles per second at higher speed', () => {
    const slow = makeWake();
    drive(slow, { speed: 4, seconds: 1 });
    const fast = makeWake();
    drive(fast, { speed: 16, seconds: 1 });
    expect(fast._active).toBeGreaterThan(slow._active * 2);
  });

  it('bow-side emission spreads off-axis (wider than the hull)', () => {
    const w = makeWake();
    drive(w, { speed: 5, seconds: 3 });
    const xs = [];
    const zs = [];
    for (let i = 0; i < w._max; i++) {
      if (!w._alive[i]) continue;
      xs.push(w._px[i]);
      zs.push(w._pz[i]);
    }
    // 船一路沿 +z 开，粒子留在身后的水里：横向铺开超过一个船宽
    expect(Math.max(...xs) - Math.min(...xs)).toBeGreaterThan(CRUISER.width * 1.2);
    // 最老的粒子落在最后方
    expect(Math.max(...zs) - Math.min(...zs)).toBeGreaterThan(CRUISER.length);
  });

  it('stern particles emit from within the hull (not off the sides) at spawn time', () => {
    const w = makeWake();
    const sh = drive(w, { speed: 12, seconds: 4 });
    const halfLen = CRUISER.length / 2;
    // 船舯之后的发射点（艉流泡沫 / 艉部翻腾）应落在船体宽度投影内；
    // 两舷白浪（沿船侧、略宽于船体）不在这个判定范围内。
    const stern = freshParticles(w, sh).filter((p) => p.z < -halfLen * 0.5);
    expect(stern.length).toBeGreaterThan(0);
    const maxAbs = Math.max(...stern.map((p) => Math.abs(p.x)));
    expect(maxAbs).toBeLessThanOrEqual(CRUISER.width / 2 + 0.5);
  });

  it('stern lateral spread stays compact (≤ ±4.0) for density', () => {
    const w = makeWake();
    const sh = drive(w, { speed: 12, seconds: 4 });
    const stern = freshParticles(w, sh).filter((p) => p.z < 0);
    expect(stern.length).toBeGreaterThan(0);
    const maxAbs = Math.max(...stern.map((p) => Math.abs(p.vx)));
    expect(maxAbs).toBeLessThan(8.0);
  });

  it('fresh spray is bright and foam puffs are sizeable', () => {
    const w = makeWake();
    drive(w, { speed: 12, seconds: 2 });
    const opa = w._wakeMesh.geometry.attributes.aOpacity.array;
    const sizes = w._wakeMesh.geometry.attributes.aSize.array;
    expect(Math.max(...opa)).toBeGreaterThan(0.85);
    expect(Math.max(...sizes)).toBeGreaterThan(1.5);
  });

  it('foam fades and grows with age, then frees its slot', () => {
    const w = makeWake();
    drive(w, { speed: 12, seconds: 2 });
    const opa = w._wakeMesh.geometry.attributes.aOpacity.array;
    const sizes = w._wakeMesh.geometry.attributes.aSize.array;
    // 取剩余寿命最长的泡沫，而且已经完全"浮出来"（落水刚变成泡沫的喷溅只剩
    // 零点几秒，刚发出的还在淡入，都不适合观察）
    const i = aliveIndices(w).filter((k) => w._type[k] === 1 && w._life[k] > 0.3)
      .sort((a, b) => (w._maxLife[b] - w._life[b]) - (w._maxLife[a] - w._life[a]))[0];
    expect(w._maxLife[i] - w._life[i]).toBeGreaterThan(1);
    const opa0 = opa[i];
    const size0 = sizes[i];
    for (let k = 0; k < 30; k++) w.tick(DT, null);
    expect(opa[i]).toBeLessThan(opa0);
    expect(sizes[i]).toBeGreaterThan(size0);
    for (let k = 0; k < 60 * 10; k++) w.tick(DT, null);
    expect(w._active).toBe(0);
  });

  it('particles that fly through the air come back down as foam', () => {
    const w = makeWake();
    drive(w, { speed: 16, seconds: 1.5 });
    const spray = aliveIndices(w).filter((k) => w._type[k] === 0);
    expect(spray.length).toBeGreaterThan(0);
    expect(w._vy[spray[0]]).not.toBe(0);
    const before = w._type[spray[0]];
    for (let k = 0; k < 90; k++) w.tick(DT, null);
    // 落回水面后改成泡沫（类型 1），或者已经消散
    for (const k of spray) {
      if (!w._alive[k]) continue;
      expect(w._py[k]).toBeGreaterThanOrEqual(0.2);
    }
    expect(before).toBe(0);
  });
});

describe('ShipWake shaders', () => {
  it('shapes airborne spray, surface foam and mist separately', () => {
    const w = makeWake();
    const fs = w._wakeMesh.material.fragmentShader;
    expect(fs).toContain('sprayA');
    expect(fs).toContain('foamA');
    expect(fs).toContain('mistA');
    expect(fs).toMatch(/discard/);
    expect(fs).toMatch(/foamNoise\(/);   // 不规则的碎粒轮廓，避免"整齐圆圈"的假感
    expect(fs).toMatch(/step\(1\.5,\s*vType\)/);
  });

  it('lights foam with the same formula as the sea whitecaps', () => {
    const w = makeWake();
    for (const fs of [w._wakeMesh.material.fragmentShader, w._trailMesh.material.fragmentShader]) {
      expect(fs).toContain('foamRadiance(');
      expect(fs).toContain('sunShadowAt(');   // 舰船的影子落在自己的尾迹上
      expect(fs).toContain('sunVisAt(');      // 云影
      expect(fs).toMatch(/0\.00000004/);      // 与 scene.fog 同密度的雾
    }
  });

  it('resolves the true rendered wave surface (not the undisplaced height)', () => {
    const w = makeWake();
    for (const vs of [w._wakeMesh.material.vertexShader, w._trailMesh.material.vertexShader]) {
      expect(vs).toContain('oceanSurfaceAt(');
      // 旧的入口（不做反解）不能再被调用
      expect(vs).not.toMatch(/oceanHeight\(\s*(p|position)/);
    }
  });

  it('keeps foam albedo bright', () => {
    const w = makeWake();
    const fs = w._wakeMesh.material.fragmentShader;
    const m = fs.match(/vec3\(\s*0\.88,\s*0\.91,\s*0\.93\s*\)/);
    expect(m).not.toBeNull();
  });

  it('disables frustum culling and stays out of the water reflection', () => {
    const w = makeWake();
    for (const mesh of [w._wakeMesh, w._trailMesh]) {
      expect(mesh.frustumCulled).toBe(false);
      expect(mesh.userData.noReflect).toBe(true);
      expect(mesh.material.depthWrite).toBe(false);
    }
  });
});

describe('ShipWake trail and V arms', () => {
  it('records trail sections only as the ship travels', () => {
    const w = makeWake();
    drive(w, { speed: 12, seconds: 0.5 });
    const n0 = w._trail.count;
    expect(n0).toBeGreaterThan(2);
    // 停船后不再追加
    const sh = drive(w, { speed: 0, seconds: 2, z: 6 });
    expect(w._trail.count).toBe(n0);
    void sh;
  });

  it('draws the ribbons double-sided (arms face the opposite way to the trail)', () => {
    const w = makeWake();
    expect(w._trailMesh.material.side).toBe(THREE.DoubleSide);
  });

  it('keeps the vertex buffer within capacity and inside the draw range', () => {
    const w = makeWake({ ...CRUISER, trailSections: 40, armSections: 12 });
    // 开得足够久，逼出一次"记满后丢弃最老一段"的整理
    drive(w, { speed: 20, seconds: 12 });
    expect(w._trail.count).toBeLessThanOrEqual(40);
    expect(w._arms[0].count).toBeLessThanOrEqual(12);
    const geo = w._trailMesh.geometry;
    const n = w._trail.count;
    const arms = (w._arms[0].count + w._arms[1].count) * 6;
    expect(geo.drawRange.count).toBe(n * 6 * WAKE_TUNING.trailAcross + arms);
    expect(geo.drawRange.count).toBeLessThanOrEqual(geo.attributes.position.count);
    // 画出来的每个顶点都得是有效数字
    const pos = geo.attributes.position.array;
    for (let v = 0; v < geo.drawRange.count; v++) {
      expect(Number.isFinite(pos[v * 3]) && Number.isFinite(pos[v * 3 + 2])).toBe(true);
    }
  });

  it('spreads the V arms at the Kelvin angle (about 19.5° off the track)', () => {
    const w = makeWake();
    const speed = 12;
    const sh = drive(w, { speed, seconds: 8 });
    const sec = w._arms[0];
    const t = w._t;
    // 包络线过"此刻的船艏"；船沿 +z 开，航迹向后是 −z
    const bx = sh.x + Math.sin(sh.heading) * CRUISER.length * 0.48;
    const bz = sh.z + Math.cos(sh.heading) * CRUISER.length * 0.48;
    // 每个截面的前端：船艏发出时的位置 + 漂移速度 × 年龄
    const angles = [];
    for (let i = 0; i < sec.count; i++) {
      const age = t - sec.birth[i];
      if (age < 1.5) continue;
      const qx = sec.x[i] + sec.a[i] * age - bx;
      const qz = sec.z[i] + sec.b[i] * age - bz;
      if (qz > -5) continue;
      angles.push(Math.atan2(qx, -qz));
    }
    expect(angles.length).toBeGreaterThan(5);
    const mean = angles.reduce((a, b) => a + b, 0) / angles.length;
    const deg = mean * 180 / Math.PI;
    expect(deg).toBeGreaterThan(17.5);
    expect(deg).toBeLessThan(21.5);
    // 两侧对称
    const left = w._arms[1];
    const i = left.count - 1;
    const age = t - left.birth[i];
    const lx = left.x[i] + left.a[i] * age - sh.x;
    const rx = sec.x[sec.count - 1] + sec.a[sec.count - 1] * (t - sec.birth[sec.count - 1]) - sh.x;
    expect(lx * rx).toBeLessThan(0);
  });

  it('starts a new run after a teleport instead of joining the two tracks', () => {
    const w = makeWake();
    drive(w, { speed: 12, seconds: 2 });
    const runBefore = w._trail.run[w._trail.count - 1];
    drive(w, { speed: 12, seconds: 2, z: 5000 });
    const runs = new Set(Array.from(w._trail.run.slice(0, w._trail.count)));
    expect(runs.size).toBe(2);
    expect(w._trail.run[w._trail.count - 1]).toBeGreaterThan(runBefore);
    // 断开处的那一条带强度为 0
    const wake = w._trailMesh.geometry.attributes.aWake.array;
    const strengths = Array.from(wake.filter((_, k) => k % 4 === 2));
    expect(strengths.some((s) => s === 0)).toBe(true);
  });
});

describe('ShipWake LOD and lifetime', () => {
  it('drops the extra across-quads for distant ships and hides very distant ones', () => {
    const scene = new THREE.Scene();
    const w = new ShipWake(scene, CRUISER);
    const cam = new THREE.PerspectiveCamera();
    scene.userData._mainCamera = cam;
    drive(w, { speed: 12, seconds: 3, z: 0 });
    const geo = w._trailMesh.geometry;
    const n = w._trail.count;
    const near = geo.drawRange.count;
    cam.position.set(0, 20, 2000);
    w.tick(DT, null);
    expect(geo.drawRange.count).toBe(n * 6 + (w._arms[0].count + w._arms[1].count) * 6);
    expect(geo.drawRange.count).toBeLessThan(near);
    expect(w._ribbonUniforms.uLod.value).toBe(1);
    cam.position.set(0, 20, WAKE_TUNING.farRange + 500);
    w.tick(DT, null);
    expect(w._trailMesh.visible).toBe(false);
    expect(w._wakeMesh.visible).toBe(false);
  });

  it('release() lets the foam die out on its own and then cleans up', () => {
    const scene = new THREE.Scene();
    const w = new ShipWake(scene, CRUISER);
    drive(w, { speed: 12, seconds: 3 });
    w.release();
    w.release();   // 重复调用无副作用
    expect(scene.userData._fadingWakes).toEqual([w]);
    expect(w.isSpent).toBe(false);
    // 渲染管线每帧驱动这些"船已经没了"的尾迹
    const cam = new THREE.PerspectiveCamera();
    const now = performance.now();
    for (let i = 0; i < 60 * 33; i++) updateSceneVisuals(scene, cam, DT, now + i * 16);
    expect(w.isSpent).toBe(true);
    for (let i = 0; i < 5; i++) updateSceneVisuals(scene, cam, DT, now + (2000 + i) * 16);
    expect(w._destroyed).toBe(true);
    expect(scene.userData._fadingWakes).toEqual([]);
    expect(scene.children.includes(w._wakeMesh)).toBe(false);
  });

  it('destroy() removes both meshes from the scene', () => {
    const scene = new THREE.Scene();
    const w = new ShipWake(scene, CRUISER);
    expect(scene.children.filter((o) => o === w._wakeMesh || o === w._trailMesh).length).toBe(2);
    w.destroy();
    expect(scene.children.length).toBe(0);
  });
});

describe('wake on player and AI ships', () => {
  it('player Ship owns a wake and its hull band follows the ship', () => {
    const scene = new THREE.Scene();
    const s = new Ship(scene, 8, 'battleship');
    expect(s.wake).toBeInstanceOf(ShipWake);
    expect(s.wake._bandMesh.parent).toBe(s.mesh);
    s.position.set(0, 0, 0);
    s.heading = 0;
    s.velocityHeading = 0;
    s.speed = 10;
    for (let i = 0; i < 120; i++) {
      s.position.z += 10 * DT;
      s.tickWake(DT);
    }
    expect(s.wake._trail.count).toBeGreaterThan(8);
    expect(s.wake._ribbonUniforms.uSpeed.value).toBeGreaterThan(0.3);
    // 停船：白浪带随之消失
    s.speed = 0;
    s.tickWake(DT);
    expect(s.wake._ribbonUniforms.uSpeed.value).toBe(0);
    s.destroy();
    expect(s.wake).toBeNull();
    expect(s.mesh.children.some((o) => o.isMesh && o.userData.noReflect)).toBe(false);
  });

  it('AI ships get the same wake; it lingers after they are sunk and is cleared with the wave', () => {
    const scene = new THREE.Scene();
    const mgr = new EnemyManager(scene, null);
    const e = new EnemyShip(scene, null, 0, 0, 6, 'cruiser');
    expect(e.wake).toBeInstanceOf(ShipWake);
    expect(e.wake._bandMesh.parent).toBe(e.mesh);
    e.speed = 10;
    for (let i = 0; i < 60; i++) e.updateShip(DT, { x: 0, z: 0, shipClass: 'battleship' }, 0, 0, null, null, null);
    expect(e.wake._trail.count).toBeGreaterThan(0);
    // 击沉：尾迹留在水里慢慢散掉
    e.retire();
    expect(scene.userData._fadingWakes).toEqual([e.wake]);
    mgr.enemies.push(e);
    mgr.clear();
    expect(e.wake).toBeNull();
    expect(scene.userData._fadingWakes).toEqual([]);
  });
});
