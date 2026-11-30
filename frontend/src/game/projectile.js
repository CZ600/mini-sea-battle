import * as THREE from 'three';
import { GRAVITY, PROJECTILE_INITIAL_SPEED, PROJECTILE_MAX_LIFETIME, PROJECTILE_DRAG, AA_HIT_RADIUS, ASW_BLAST_RADIUS, ASW_FUSE_DELAY } from './config.js';
import { MuzzleFX, muzzlePower } from './muzzle_fx.js';
import { fxOf } from './fx.js';

// 从炮管里打出来的弹种（其余的深弹 / 炸弹是投放的，没有炮口）。
const GUN_WEAPONS = new Set(['shell', 'secondary', 'flak']);

// 命中爆炸的"口径量级"（见 fx.js）：决定火球、火星、烟的大小与数量。
export function impactPower(weapon, damage) {
  if (weapon === 'flak') return 0.3;
  if (weapon === 'secondary') return 0.6;
  if (weapon === 'bomb') return 0.9;
  if (weapon === 'depth_charge') return 0.5;
  return 0.55 + 0.72 * muzzlePower(weapon, damage);
}

// 落水水柱的大小：同一把尺子，高炮的水花只有一小朵。
export function splashPower(weapon, damage) {
  if (weapon === 'flak') return 0.25;
  if (weapon === 'secondary') return 0.55;
  if (weapon === 'bomb') return 0.9;
  return 0.5 + 0.75 * muzzlePower(weapon, damage);
}

const _dir = new THREE.Vector3();

export class ProjectileManager {
  constructor(scene, terrain, audio) {
    this.scene = scene;
    this.terrain = terrain;
    this.audio = audio;
    this.projectiles = [];
    // 场景共用的特效：曳光带、爆炸、水花都在那五个池里（fx.js）。
    this.fx = fxOf(scene);
    // 炮口焰与炮口烟：玩家、AI、联机里的所有舰炮共用这一个实例。
    this.muzzle = new MuzzleFX(scene);
    this._aswTargets = [];
  }

  fire(origin, direction, damage, owner, muzzleSpeed = PROJECTILE_INITIAL_SPEED, drag = PROJECTILE_DRAG, weapon = 'shell') {
    const pos = new THREE.Vector3(origin.x, origin.y, origin.z);
    const p = {
      pos,
      velocity: new THREE.Vector3(
        direction.x * muzzleSpeed,
        direction.y * muzzleSpeed,
        direction.z * muzzleSpeed
      ),
      drag,
      damage,
      owner,
      weapon,
      lifetime: 0,
      // Depth-charge fuse (s). null while airborne; armed to ASW_FUSE_DELAY on
      // water entry, then counts down to the delayed underwater detonation.
      fuse: null,
      // 身后的曳光带（tracer.js）；太远或池满时是 null，每帧 feed() 再试
      trail: this.fx.tracers.acquire(weapon, owner, pos.x, pos.y, pos.z),
    };
    this.projectiles.push(p);

    // 炮口效应在炮口原地生成、原地消散，不跟着弹走。
    if (GUN_WEAPONS.has(weapon)) {
      this.muzzle.blast(origin, direction, muzzlePower(weapon, damage));
    }
  }

  // 在任意位置补一个炮口效应（联机模式下服务器权威的炮弹没有经过本机的
  // fire()：第一次在快照里看到一枚新炮弹时由 multiplayer_engine 调用）。
  spawnMuzzle(position, direction, power = 1) {
    if (this.muzzle) this.muzzle.blast(position, direction, power);
  }

  update(dt, ship, enemies, squadrons = []) {
    if (this.muzzle) this.muzzle.update(dt);
    // 场景共用的特效（曳光带、烟、火、水花……）跟着炮弹一起往前推。三个引擎
    // 每帧都会调用这里，所以特效的推进挂在这一处。
    this.fx.update(dt);
    const fx = this.fx;
    const tracers = fx.tracers;
    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const p = this.projectiles[i];
      p.lifetime += dt;
      const pos = p.pos;

      // A charge that has splashed bobs at the surface while its fuse runs
      // down; it detonates (AoE submarines only) when the fuse expires.
      if (p.fuse !== null) {
        p.fuse -= dt;
        pos.y = 0.35 + Math.sin(p.lifetime * 3) * 0.12;
        p.trail = tracers.feed(p.trail, p.weapon, p.owner, pos.x, pos.y, pos.z);
        if (p.fuse <= 0) {
          this._detonateDepthCharge(p, ship);
          this._remove(i, p, false);
        }
        continue;
      }

      const drag = 1.0 - (p.drag ?? PROJECTILE_DRAG) * dt;
      p.velocity.multiplyScalar(drag);
      p.velocity.y -= GRAVITY * dt;
      pos.addScaledVector(p.velocity, dt);
      // 曳光带跟着弹头往前长
      p.trail = tracers.feed(p.trail, p.weapon, p.owner, pos.x, pos.y, pos.z);

      let hit = false;

      // Depth charges never resolve as direct hull hits — they splash, then
      // detonate on the fuse with a submarines-only AoE (below).
      if (p.weapon === 'depth_charge' && pos.y <= 0) {
        p.fuse = ASW_FUSE_DELAY;
        pos.y = 0.35;
        this._createSplash(pos, splashPower(p.weapon, p.damage));
      } else if (pos.y <= 0) {
        // Water — splash only, no explosion sound (a miss into the sea is silent).
        this._createSplash(pos, splashPower(p.weapon, p.damage));
        hit = true;
      }

      // Terrain
      if (!hit && this.terrain) {
        const th = this.terrain.getHeightAt(pos.x, pos.z);
        if (th > 0 && pos.y <= th) {
          fx.explosion(pos.x, pos.y, pos.z, 'ground', impactPower(p.weapon, p.damage), _dir.copy(p.velocity).normalize());
          if (p.owner === 'player' && this.audio) this.audio.playExplosion(this._distToPlayer(pos, ship));
          hit = true;
        }
      }

      // Hit player ship — OBB in the ship's local space.
      // The hull rotates with heading, so an axis-aligned box would shift the
      // hit area sideways as the ship turns. Transform the projectile into the
      // ship's local frame (inverse heading) then test the local AABB, where
      // local X = ship width and local Z = ship length. Vertical extent runs
      // from just below the keel up to the top of the shortest turret
      // (deck + 0.15 + turretSize * 0.9, the lowest non-superfiring housing),
      // so high-arc shells that clip a turret roof still count as a hit.
      // Depth charges never resolve as direct hull hits (they splash and
      // detonate on the fuse only) — skip them in both direct-hit branches.
      if (!hit && p.owner === 'enemy' && p.weapon !== 'depth_charge' && ship && ship.alive) {
        const sp = ship.mesh.position;
        const relX = pos.x - sp.x;
        const relZ = pos.z - sp.z;
        const h = ship.heading;
        const cosH = Math.cos(h);
        const sinH = Math.sin(h);
        const localX =  relX * cosH + relZ * sinH;
        const localZ = -relX * sinH + relZ * cosH;
        const sh = ship.shipHeight || 2.5;
        const ts = ship.turretSize || 1.0;
        // deckY 是按船种压缩过的真实甲板高度（旧公式 cfg.height+1 仅作回退）。
        const turretTop = (ship.deckY ?? (sh + 1)) + 0.15 + ts * 0.9;
        // Fully-submerged submarines are immune to ordinary shells (they pass
        // overhead through the water column). Depth-charge weapons bypass this.
        const immune = ship.fullySubmerged && p.weapon !== 'depth_charge';
        if (!immune &&
            Math.abs(localX) < ship.shipWidth / 2 + 0.5 &&
            Math.abs(localZ) < ship.shipLength / 2 + 0.5 &&
            pos.y >= sp.y - 1 &&
            pos.y <= sp.y + turretTop + 0.5) {
          ship.takeDamage(p.damage);
          fx.explosion(pos.x, pos.y, pos.z, 'hull', impactPower(p.weapon, p.damage), _dir.copy(p.velocity).normalize());
          if (this.audio) this.audio.playExplosion(this._distToPlayer(pos, ship));
          hit = true;
        }
      }

      // Hit enemy
      if (!hit && p.owner === 'player' && p.weapon !== 'depth_charge') {
        for (const enemy of enemies) {
          if (!enemy.alive) continue;
          const ep = enemy.mesh.position;

          // Enemy ships use an OBB (rotated to heading) just like the player,
          // so the hit area tracks the hull regardless of which way it points.
          // Vertical box spans from just above the keel up to the bridge top
          // (deckhouse + forward bridge block), matching the tallest solid
          // superstructure but excluding the thin mast above it. Turrets keep the
          // axis-aligned size cube — their mesh is genuinely square and they
          // don't rotate.
          let hitEnemy;
          if (enemy.type === 'ship') {
            const relX = pos.x - ep.x;
            const relZ = pos.z - ep.z;
            const h = enemy.heading;
            const cosH = Math.cos(h);
            const sinH = Math.sin(h);
            const localX =  relX * cosH + relZ * sinH;
            const localZ = -relX * sinH + relZ * cosH;
            // Bridge top (excl. mast): deckY + 0.1 + deckhouseH + fwdBlockH
            //   = deckY + 0.1 + height*(0.5 + 0.8)*1.08  （巡洋舰比例的建筑常量）
            // deckY 取模型真实甲板高度（干舷按船种压缩过），旧公式 1+height*2.274
            // 仅在拿不到模型数据时回退。
            const sh = enemy.shipHeight || 2.5;
            const deck = enemy._deckY ?? (sh + 1);
            const bridgeTop = deck + 0.1 + sh * 1.404;
            hitEnemy = Math.abs(localX) < (enemy.shipWidth  || enemy.size) / 2 + 0.5 &&
                       Math.abs(localZ) < (enemy.shipLength || enemy.size) / 2 + 0.5 &&
                       pos.y >= ep.y - 1 &&
                       pos.y <= ep.y + bridgeTop + 0.5;
          } else {
            const halfSize = enemy.size / 2;
            hitEnemy = Math.abs(pos.x - ep.x) < halfSize + 1 &&
                       pos.y >= ep.y - 1 &&
                       pos.y <= ep.y + enemy.size + 3 &&
                       Math.abs(pos.z - ep.z) < halfSize + 1;
          }

          if (hitEnemy) {
            enemy.takeDamage(p.damage);
            fx.explosion(pos.x, pos.y, pos.z, 'hull', impactPower(p.weapon, p.damage), _dir.copy(p.velocity).normalize());
            if (this.audio) this.audio.playExplosion(this._distToPlayer(pos, ship));
            hit = true;
            break;
          }
        }
      }

      // Flak vs aircraft: a flak shell detonates within AA_HIT_RADIUS (3D) of a
      // squadron's position, damaging it. Mirrors the server projectile.py flak
      // branch. Only hostile squadrons are hit (owner faction check); friendly
      // fire is skipped by never matching the squadron's owner faction.
      if (!hit && p.weapon === 'flak' && squadrons.length > 0) {
        const r2 = AA_HIT_RADIUS * AA_HIT_RADIUS;
        for (const sq of squadrons) {
          if (!sq || !sq.alive) continue;
          // Faction filter: player flak only hits enemy squadrons, enemy flak
          // only hits the player's. Squadron.owner is the faction string.
          if (sq.owner === p.owner) continue;
          const sp = sq.position;
          const dx = sp.x - pos.x;
          const dy = sp.y - pos.y;
          const dz = sp.z - pos.z;
          if (dx * dx + dy * dy + dz * dz <= r2) {
            sq.takeDamage(p.damage);
            this.spawnFlakBurst(pos, true);
            if (this.audio && p.owner === 'player') this.audio.playExplosion(this._distToPlayer(pos, ship));
            hit = true;
            break;
          }
        }
      }

      // Flak air-burst: a proximity-fused shell that tops out without
      // connecting self-destructs at the apex of its arc — a silent black
      // puff (misses are quiet; only hits get sound). Mirrors the server's
      // flak apex cut in projectile.py.
      if (!hit && p.weapon === 'flak' && p.velocity.y <= 0) {
        this.spawnFlakBurst(pos, false);
        hit = true;
      }

      if (!hit && p.lifetime > PROJECTILE_MAX_LIFETIME) hit = true;

      if (hit) this._remove(i, p);
    }
  }

  // 撤掉一枚弹。默认让它身后的曳光带留在空中自己散掉；深弹是当场引爆，
  // 曳光带直接撤掉。
  _remove(index, p, fade = true) {
    if (fade) this.fx.tracers.fade(p.trail);
    else this.fx.tracers.release(p.trail);
    this.projectiles.splice(index, 1);
  }

  // 别的系统（引擎的组队伤害结算）在管理器之外判定了一次命中：把这笔账
  // 记到这枚弹上 —— 爆炸、撤弹、曳光带散掉。返回是否找到了这枚弹。
  retire(p, explosion = null) {
    const i = this.projectiles.indexOf(p);
    if (i < 0) return false;
    if (explosion) this.fx.explosion(p.pos.x, p.pos.y, p.pos.z, explosion, impactPower(p.weapon, p.damage), _dir.copy(p.velocity).normalize());
    this._remove(i, p, false);
    return true;
  }

  // ASW AoE targets: every submarine that depth charges can damage. Set each
  // frame by the engine (player ship + enemy subs +, in multiplayer, other
  // players' subs). Each entry must expose { position, shipClass, alive,
  // takeDamage } — same duck-type as Ship / EnemyShip.
  setAswTargets(subs) {
    this._aswTargets = Array.isArray(subs) ? subs : [];
  }

  // Detonate a depth charge: AoE-damage every submarine within ASW_BLAST_RADIUS
  // (horizontal) — surfaced or fully-submerged. Other ship classes take no
  // damage at all (the blast is shaped to threaten submarines only). A big
  // delayed underwater burst is rendered at the detonation point.
  _detonateDepthCharge(p, playerShip) {
    const pos = p.pos;
    const targets = this._aswTargets;
    const r2 = ASW_BLAST_RADIUS * ASW_BLAST_RADIUS;
    for (const s of targets) {
      if (!s || !s.alive) continue;
      if (s.shipClass !== 'submarine') continue;
      // Don't hit the shooter's own sub (player depth-charging their own hull).
      if (s === playerShip && p.owner === 'player') continue;
      // Same-faction subs are skipped too: AI depth-charging a hostile sub must
      // not friendly-fire a nearby friendly one (EnemyShip-family units expose
      // .faction; the player Ship relies on the identity check above).
      if (s.faction && s.faction === p.owner) continue;
      const sp = s.position || (s.mesh && s.mesh.position);
      if (!sp) continue;
      const dx = sp.x - pos.x;
      const dz = sp.z - pos.z;
      if (dx * dx + dz * dz <= r2) {
        s.takeDamage(p.damage);
      }
    }
    // 水下炸开：水面鼓起来、炸成一大蓬白浪（炸没炸中都看得到）
    this.fx.underwaterBlast(pos.x, pos.z, 0.9 + (p.damage || 300) / 500);
    if (this.audio && p.owner === 'player') this.audio.playExplosion(this._distToPlayer(pos, playerShip));
  }

  // Horizontal distance from an impact point to the player ship, in meters.
  // Used to attenuate impact sound volume with distance. The player ship keeps
  // both a mesh position and a `.position` Vector3 in sync; prefer `.position`
  // (set directly by the engine) and fall back to mesh if absent.
  _distToPlayer(point, ship) {
    if (!ship) return 0;
    const sp = ship.position || (ship.mesh && ship.mesh.position);
    if (!sp) return 0;
    const dx = point.x - sp.x;
    const dz = point.z - sp.z;
    return Math.sqrt(dx * dx + dz * dz);
  }

  // ── 特效入口（其他系统也用：引擎的组队伤害结算、联机引擎的服务器事件）──

  // 炮弹落水：水柱、水珠、水雾与水面上的泡沫。power 是口径量级（1 ≈ 巡洋舰主炮）。
  _createSplash(position, power = 1) {
    this.fx.splash(position.x, position.z, power);
  }

  // 高射炮弹空炸：小而热的闪光，随后是留在空中的黑烟团。命中飞机的那一下更大。
  spawnFlakBurst(position, hit = false) {
    this.fx.explosion(position.x, position.y, position.z, 'air', hit ? 0.95 : 0.5);
  }

  // 通用命中爆炸（引擎在几处直接调用）。kind 见 fx.js。
  spawnExplosion(position, kind = 'hull', power = 1, dir = null) {
    this.fx.explosion(position.x, position.y, position.z, kind, power, dir);
  }

  destroy() {
    if (this.muzzle) {
      this.muzzle.dispose();
      this.muzzle = null;
    }
    for (const p of this.projectiles) this.fx.tracers.release(p.trail);
    this.projectiles = [];
  }
}
