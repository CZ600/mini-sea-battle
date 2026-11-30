import * as THREE from 'three';
import { applyHalfLambert } from './scene.js';
import { fxOf } from './fx.js';

export const TORPEDO_TIERS = {
  1: { speed: 22.2, range: 400, baseCooldown: 8 },
  2: { speed: 16.7, range: 600, baseCooldown: 8 },
  3: { speed: 12.5, range: 800, baseCooldown: 8 },
};

const RANGE_SCALE_PER_LEVEL = 1.05;
const SPEED_SCALE_PER_LEVEL = 1.03;
const COOLDOWN_SCALE_PER_LEVEL = 0.95;
const TORPEDO_Y = -0.5;
const TORPEDO_RADIUS = 0.2;
const TORPEDO_LENGTH = 2.5;
const HIT_RADIUS = 3;
// 鱼雷尾迹：每前进这么远，在水面上冒出一点泡沫（螺旋桨搅出的气泡浮上来）。
const WAKE_SPACING = 3.5;

export function getTorpedoStats(tier, level) {
  const base = TORPEDO_TIERS[tier];
  if (!base) return null;
  const levelsAbove4 = Math.max(0, level - 4);
  return {
    speed: base.speed * Math.pow(SPEED_SCALE_PER_LEVEL, levelsAbove4),
    range: base.range * Math.pow(RANGE_SCALE_PER_LEVEL, levelsAbove4),
    cooldown: base.baseCooldown * Math.pow(COOLDOWN_SCALE_PER_LEVEL, levelsAbove4),
  };
}

export function calcSpreadAngles(tubeCount, spread) {
  if (tubeCount === 0) return [];
  if (tubeCount === 1) return [0];
  const maxAngle = spread === 'wide' ? 15 * Math.PI / 180 : 5 * Math.PI / 180;
  const angles = [];
  for (let i = 0; i < tubeCount; i++) {
    angles.push(-maxAngle + (2 * maxAngle * i) / (tubeCount - 1));
  }
  return angles;
}

// 所有鱼雷共用的几何与材质（以前每条鱼雷各建一份，射完再逐个释放）。
let _parts = null;
function torpedoParts() {
  if (_parts) return _parts;
  const bodyMat = new THREE.MeshPhongMaterial({ color: 0x444444 });
  applyHalfLambert(bodyMat);
  const bodyGeo = new THREE.CylinderGeometry(TORPEDO_RADIUS, TORPEDO_RADIUS, TORPEDO_LENGTH, 8);
  const triShape = new THREE.Shape();
  triShape.moveTo(0, -1.5);
  triShape.lineTo(1.3, 1);
  triShape.lineTo(-1.3, 1);
  triShape.closePath();
  const markerGeo = new THREE.ShapeGeometry(triShape);
  const markerMat = {
    player: new THREE.MeshBasicMaterial({ color: 0x00ffff, side: THREE.DoubleSide, transparent: true, opacity: 0.85 }),
    enemy: new THREE.MeshBasicMaterial({ color: 0xff0000, side: THREE.DoubleSide, transparent: true, opacity: 0.85 }),
  };
  _parts = { bodyMat, bodyGeo, markerGeo, markerMat };
  return _parts;
}

// 建一条鱼雷的模型（外壳 + 水面上的三角标记）。
export function makeTorpedoMesh(owner) {
  const p = torpedoParts();
  const mesh = new THREE.Group();
  const body = new THREE.Mesh(p.bodyGeo, p.bodyMat);
  body.rotation.x = Math.PI / 2;
  mesh.add(body);
  const marker = new THREE.Mesh(p.markerGeo, p.markerMat[owner === 'player' ? 'player' : 'enemy']);
  marker.position.y = 3.0;
  mesh.add(marker);
  return mesh;
}

// 鱼雷上方三角标记的材质：两种阵营各一份，所有鱼雷共享。
export function makeTorpedoMarkerMaterial(friendly) {
  return torpedoParts().markerMat[friendly ? 'player' : 'enemy'];
}

// 扇形瞄准面的几何按张角缓存（管数 × 散布只有十来种组合）；以前每帧重建一次
// 几何与材质。几何是单位半径的扇形，朝向与大小由节点的旋转与缩放给出。
const _fanGeos = new Map();
function fanGeometry(halfAngle) {
  const key = Math.round(halfAngle * 1000);
  let geo = _fanGeos.get(key);
  if (geo) return geo;
  const segs = 24;
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  // 航向 a 在扇形平面上的坐标是 (sin a, −cos a)；从航向 0 画到 2 × halfAngle
  for (let i = 0; i <= segs; i++) {
    const a = (2 * halfAngle * i) / segs;
    shape.lineTo(Math.sin(a), -Math.cos(a));
  }
  shape.closePath();
  geo = new THREE.ShapeGeometry(shape);
  _fanGeos.set(key, geo);
  return geo;
}

const _fanMat = new THREE.MeshBasicMaterial({
  color: 0xffaa00, transparent: true, opacity: 0.35, side: THREE.DoubleSide, depthWrite: false,
});
const _aimMat = new THREE.MeshBasicMaterial({
  color: 0x00ff88, transparent: true, opacity: 0.25, side: THREE.DoubleSide, depthWrite: false,
});

// 把单位扇形摆到地面上：顶点在 origin，从航向 aimYaw − halfAngle 张到 aimYaw + halfAngle。
function placeFan(mesh, origin, aimYaw, halfAngle, radius) {
  // 先在扇形平面里转（rotation.z），让扇形从航向 aimYaw − halfAngle 张开；再绕
  // x 轴放平（rotation.x = −90°）—— XYZ 顺序下正好先 z 后 x。
  mesh.rotation.set(-Math.PI / 2, 0, aimYaw - halfAngle);
  mesh.scale.setScalar(radius);
  mesh.position.set(origin.x, 1.5, origin.z);
}

export class TorpedoManager {
  constructor(scene, terrain, audio) {
    this.scene = scene;
    this.terrain = terrain;
    this.audio = audio;
    this.torpedoes = [];
    this.fanArcs = [];
    this._aimFan = null;
    // 鱼雷命中时的爆炸、身后的气泡尾迹（fx.js）
    this.fx = fxOf(scene);
  }

  // damageMul scales the tier-formula hit damage — used by AIRCRAFT torpedo
  // drops (CARRIER.airTorpedoDamageMul); ship-launched torpedoes leave it at 1.
  fire(origin, heading, tier, level, tubeCount, spread, owner, damageMul = 1.0) {
    const stats = getTorpedoStats(tier, level);
    if (!stats) return;

    const angles = calcSpreadAngles(tubeCount, spread);

    for (const offsetAngle of angles) {
      const angle = heading + offsetAngle;
      const mesh = makeTorpedoMesh(owner);
      mesh.position.set(origin.x, TORPEDO_Y, origin.z);
      mesh.rotation.y = angle;
      this.scene.add(mesh);

      this.torpedoes.push({
        mesh,
        heading: angle,
        velocity: new THREE.Vector3(
          Math.sin(angle) * stats.speed,
          0,
          Math.cos(angle) * stats.speed
        ),
        speed: stats.speed,
        range: stats.range,
        distanceTraveled: 0,
        owner,
        tier,
        damageMul,
        wakeAcc: 0,
      });
    }

    if (angles.length > 1) {
      const halfAngle = (angles[angles.length - 1] - angles[0]) / 2;
      const fanMesh = new THREE.Mesh(fanGeometry(halfAngle), _fanMat);
      placeFan(fanMesh, origin, heading, halfAngle, stats.range * 0.25);
      this.scene.add(fanMesh);
      this.fanArcs.push({ mesh: fanMesh, life: 2.0 });
    }
  }

  update(dt, ship, enemies) {
    const fx = this.fx;
    for (let i = this.torpedoes.length - 1; i >= 0; i--) {
      const t = this.torpedoes[i];

      t.distanceTraveled += t.speed * dt;
      const pos = t.mesh.position;
      pos.addScaledVector(t.velocity, dt);

      // 气泡尾迹：水面上的一条白沫，跟着鱼雷往前伸
      t.wakeAcc += t.speed * dt;
      while (t.wakeAcc >= WAKE_SPACING) {
        t.wakeAcc -= WAKE_SPACING;
        fx.foam.spawn(pos.x + (Math.random() - 0.5) * 0.8, pos.z + (Math.random() - 0.5) * 0.8,
          (Math.random() - 0.5) * 0.5, (Math.random() - 0.5) * 0.5,
          5 + Math.random() * 3, 1.3 + Math.random() * 0.8, 0.55);
      }

      // 鱼雷的航向：命中时火星与碎片顺着它喷
      const dir = { x: Math.sin(t.heading), y: 0, z: Math.cos(t.heading) };
      let hit = false;

      if (t.owner === 'player') {
        for (const enemy of enemies) {
          if (!enemy.alive) continue;
          const ep = enemy.mesh.position;

          // Turrets keep the circular check (their mesh is square and does
          // not rotate). Enemy ships use an OBB — transform the torpedo into
          // the ship's local frame then expand the local AABB by HIT_RADIUS,
          // mirroring server torpedo.py (half_w + R / half_l + R).
          let hitEnemy;
          if (enemy.type === 'ship') {
            const relX = pos.x - ep.x;
            const relZ = pos.z - ep.z;
            const h = enemy.heading;
            const cosH = Math.cos(h);
            const sinH = Math.sin(h);
            const localX =  relX * cosH + relZ * sinH;
            const localZ = -relX * sinH + relZ * cosH;
            hitEnemy = Math.abs(localX) < (enemy.shipWidth  || enemy.size) / 2 + HIT_RADIUS &&
                       Math.abs(localZ) < (enemy.shipLength || enemy.size) / 2 + HIT_RADIUS;
          } else {
            const dx = pos.x - ep.x;
            const dz = pos.z - ep.z;
            const dist = Math.sqrt(dx * dx + dz * dz);
            hitEnemy = dist < HIT_RADIUS + enemy.size / 2;
          }

          if (hitEnemy) {
            // Aircraft torpedoes carry a damage multiplier (airTorpedoDamageMul);
            // ship-launched ones use the bare tier formula.
            enemy.takeDamage((50 + t.tier * 20) * 2 * (t.damageMul || 1.0));
            fx.explosion(pos.x, 0.6, pos.z, 'torpedo', 1 + (t.tier || 1) * 0.15, dir);
            if (this.audio) this.audio.playTorpedoHit(this._distToPlayer(pos, ship));
            hit = true;
            break;
          }
        }
      }

      if (!hit && t.owner === 'enemy' && ship && ship.alive) {
        const sp = ship.position;
        // OBB in the player ship's local frame, expanded by HIT_RADIUS —
        // matches the cannon hitbox and avoids the circular approximation
        // that stretched the hit area along the ship's longer axis.
        const relX = pos.x - sp.x;
        const relZ = pos.z - sp.z;
        const h = ship.heading;
        const cosH = Math.cos(h);
        const sinH = Math.sin(h);
        const localX =  relX * cosH + relZ * sinH;
        const localZ = -relX * sinH + relZ * cosH;
        if (Math.abs(localX) < ship.shipWidth / 2 + HIT_RADIUS &&
            Math.abs(localZ) < ship.shipLength / 2 + HIT_RADIUS) {
          ship.takeDamage((30 + t.tier * 15) * 2);
          fx.explosion(pos.x, 0.6, pos.z, 'torpedo', 1 + (t.tier || 1) * 0.15, dir);
          if (this.audio) this.audio.playTorpedoHit(this._distToPlayer(pos, ship));
          hit = true;
        }
      }

      // 航程走完：燃料耗尽，沉下去（最后冒一串气泡）
      if (t.distanceTraveled >= t.range) hit = true;

      if (hit) {
        this.scene.remove(t.mesh);
        this.torpedoes.splice(i, 1);
      }
    }

    for (let i = this.fanArcs.length - 1; i >= 0; i--) {
      const f = this.fanArcs[i];
      f.life -= dt;
      if (f.life <= 0) {
        this.scene.remove(f.mesh);
        this.fanArcs.splice(i, 1);
      } else {
        _fanMat.opacity = 0.35 * (f.life / 2.0);
      }
    }
  }

  // Horizontal distance from an impact point to the player ship, in meters,
  // for distance-based impact-sound attenuation. The player ship keeps both a
  // `.position` Vector3 and a mesh position in sync.
  _distToPlayer(point, ship) {
    if (!ship) return 0;
    const sp = ship.position || (ship.mesh && ship.mesh.position);
    if (!sp) return 0;
    const dx = point.x - sp.x;
    const dz = point.z - sp.z;
    return Math.sqrt(dx * dx + dz * dz);
  }

  updateAimFan(visible, origin, aimYaw, tubeCount, spread, range) {
    if (!visible) {
      if (this._aimFan) {
        this.scene.remove(this._aimFan);
        this._aimFan = null;
      }
      return;
    }

    const angles = calcSpreadAngles(tubeCount, spread);
    const halfAngle = angles.length > 1 ? (angles[angles.length - 1] - angles[0]) / 2 : 2 * Math.PI / 180;
    if (!this._aimFan) {
      this._aimFan = new THREE.Mesh(fanGeometry(halfAngle), _aimMat);
      this.scene.add(this._aimFan);
    } else {
      this._aimFan.geometry = fanGeometry(halfAngle);
    }
    placeFan(this._aimFan, origin, aimYaw, halfAngle, range * 0.25);
  }

  destroy() {
    for (const t of this.torpedoes) this.scene.remove(t.mesh);
    this.torpedoes = [];
    if (this._aimFan) {
      this.scene.remove(this._aimFan);
      this._aimFan = null;
    }
    for (const f of this.fanArcs) this.scene.remove(f.mesh);
    this.fanArcs = [];
  }
}
