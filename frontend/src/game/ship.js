import * as THREE from 'three';
import { SUBMARINE } from './config.js';
import { buildShipModel, disposeShipMesh } from './ship_model.js';
import { ShipWake } from './wake.js';
import { ShipFX, SinkMotion, applySinkPose, clearSinkPose } from './ship_fx.js';
import { fxOf } from './fx.js';

export const LEVEL_CONFIG = {
  // Hull height scaled to ~60% of the original freeboard so ships sit lower
  // in the water; collision boxes derive from this via getClassConfig().
  1:  { length: 7,  width: 2,  height: 0.9, hp: 300,  turnRadius: 20, fireCooldown: 5.0, damage: 30, frontTurrets: 1, backTurrets: 0, hasBridge: false },
  2:  { length: 13, width: 3,  height: 1.2, hp: 450,  turnRadius: 30, fireCooldown: 4.5, damage: 35, frontTurrets: 1, backTurrets: 1, hasBridge: false },
  3:  { length: 18, width: 4,  height: 1.5, hp: 660,  turnRadius: 35, fireCooldown: 4.0, damage: 40, frontTurrets: 2, backTurrets: 1, hasBridge: false },
  4:  { length: 23, width: 5,  height: 1.8, hp: 900,  turnRadius: 40, fireCooldown: 3.5, damage: 45, frontTurrets: 2, backTurrets: 2, hasBridge: true },
  5:  { length: 28, width: 6,  height: 2.1, hp: 1200, turnRadius: 45, fireCooldown: 3.2, damage: 50, frontTurrets: 2, backTurrets: 2, hasBridge: true },
  6:  { length: 33, width: 7,  height: 2.4, hp: 1560, turnRadius: 50, fireCooldown: 2.8, damage: 55, frontTurrets: 3, backTurrets: 2, hasBridge: true },
  7:  { length: 38, width: 8,  height: 2.7, hp: 1950, turnRadius: 55, fireCooldown: 2.5, damage: 60, frontTurrets: 3, backTurrets: 2, hasBridge: true },
  8:  { length: 43, width: 9,  height: 3.0, hp: 2400, turnRadius: 60, fireCooldown: 2.2, damage: 65, frontTurrets: 3, backTurrets: 3, hasBridge: true },
  9:  { length: 48, width: 10, height: 3.3, hp: 2850, turnRadius: 65, fireCooldown: 2.0, damage: 70, frontTurrets: 3, backTurrets: 3, hasBridge: true },
  10: { length: 53, width: 11, height: 3.6, hp: 3300, turnRadius: 70, fireCooldown: 1.8, damage: 80, frontTurrets: 3, backTurrets: 3, hasBridge: true },
};

export const CLASS_CONFIG = {
  // lengthMul stretches the hull (width/height untouched): destroyer/cruiser
  // hulls run long and slim — turrets & bridge take a smaller share of the
  // hull length, so the silhouette reads sleek rather than stubby.
  destroyer: {
    4:  { hpMul: 0.6,  speedMul: 1.4, turnMul: 0.7, damageMul: 0.7, cooldownMul: 1.0, torpedoTiers: [1, 2, 3], torpedoTubeCount: 4, sizeMul: 0.55, lengthMul: 1.28, turretMul: 0.65, spacingMul: 0.7, barrels: 1 },
    5:  { hpMul: 0.6,  speedMul: 1.4, turnMul: 0.7, damageMul: 0.7, cooldownMul: 1.0, torpedoTiers: [1, 2, 3], torpedoTubeCount: 4, sizeMul: 0.55, lengthMul: 1.28, turretMul: 0.65, spacingMul: 0.7, barrels: 1 },
    6:  { hpMul: 0.6,  speedMul: 1.4, turnMul: 0.7, damageMul: 0.7, cooldownMul: 1.0, torpedoTiers: [1, 2, 3], torpedoTubeCount: 5, sizeMul: 0.55, lengthMul: 1.28, turretMul: 0.65, spacingMul: 0.7, barrels: 2 },
    7:  { hpMul: 0.6,  speedMul: 1.4, turnMul: 0.7, damageMul: 0.7, cooldownMul: 1.0, torpedoTiers: [1, 2, 3], torpedoTubeCount: 5, sizeMul: 0.55, lengthMul: 1.28, turretMul: 0.65, spacingMul: 0.7, barrels: 2 },
    8:  { hpMul: 0.6,  speedMul: 1.4, turnMul: 0.7, damageMul: 0.7, cooldownMul: 1.0, torpedoTiers: [1, 2, 3], torpedoTubeCount: 6, sizeMul: 0.55, lengthMul: 1.28, turretMul: 0.65, spacingMul: 0.7, barrels: 2 },
    9:  { hpMul: 0.6,  speedMul: 1.4, turnMul: 0.7, damageMul: 0.7, cooldownMul: 1.0, torpedoTiers: [1, 2, 3], torpedoTubeCount: 6, sizeMul: 0.55, lengthMul: 1.28, turretMul: 0.65, spacingMul: 0.7, barrels: 2 },
    10: { hpMul: 0.6,  speedMul: 1.4, turnMul: 0.7, damageMul: 0.7, cooldownMul: 1.0, torpedoTiers: [1, 2, 3], torpedoTubeCount: 8, sizeMul: 0.55, lengthMul: 1.28, turretMul: 0.65, spacingMul: 0.7, barrels: 2 },
  },
  // turretMul 0.8/0.65: cruiser & destroyer turrets scaled down — with the
  // longer (1.7x) gunhouses they otherwise blanket most of the deck.
  cruiser: {
    4:  { hpMul: 1.0, speedMul: 1.0, turnMul: 1.0, damageMul: 1.3, cooldownMul: 0.7, torpedoTiers: [1], torpedoTubeCount: 2, sizeMul: 0.85, lengthMul: 1.22, turretMul: 0.8, spacingMul: 0.85, barrels: 1 },
    5:  { hpMul: 1.0, speedMul: 1.0, turnMul: 1.0, damageMul: 1.3, cooldownMul: 0.7, torpedoTiers: [1], torpedoTubeCount: 2, sizeMul: 0.85, lengthMul: 1.22, turretMul: 0.8, spacingMul: 0.85, barrels: 1 },
    6:  { hpMul: 1.0, speedMul: 1.0, turnMul: 1.0, damageMul: 1.3, cooldownMul: 0.7, torpedoTiers: [1], torpedoTubeCount: 2, sizeMul: 0.85, lengthMul: 1.22, turretMul: 0.8, spacingMul: 0.85, barrels: 2 },
    7:  { hpMul: 1.0, speedMul: 1.0, turnMul: 1.0, damageMul: 1.3, cooldownMul: 0.7, torpedoTiers: [1], torpedoTubeCount: 3, sizeMul: 0.85, lengthMul: 1.22, turretMul: 0.8, spacingMul: 0.85, barrels: 2 },
    8:  { hpMul: 1.0, speedMul: 1.0, turnMul: 1.0, damageMul: 1.3, cooldownMul: 0.7, torpedoTiers: [1], torpedoTubeCount: 3, sizeMul: 0.85, lengthMul: 1.22, turretMul: 0.8, spacingMul: 0.85, barrels: 2 },
    9:  { hpMul: 1.0, speedMul: 1.0, turnMul: 1.0, damageMul: 1.3, cooldownMul: 0.7, torpedoTiers: [1], torpedoTubeCount: 4, sizeMul: 0.85, lengthMul: 1.22, turretMul: 0.8, spacingMul: 0.85, barrels: 2 },
    10: { hpMul: 1.0, speedMul: 1.0, turnMul: 1.0, damageMul: 1.3, cooldownMul: 0.7, torpedoTiers: [1], torpedoTubeCount: 4, sizeMul: 0.85, lengthMul: 1.22, turretMul: 0.8, spacingMul: 0.85, barrels: 2 },
  },
  // Battleship: Lv6-7 double turrets; Lv8-10 triple turrets in A-B-X layout
  // (2 front + 1 back). get_class_config keeps DPM constant via the
  // equivalent-barrels factor derived from BASE_TURRET_COUNT.
  // lengthMul stretches the hull (width/height untouched): a longer, sleeker
  // spindle and more deck room so turrets can train without clipping the
  // bridge superstructure.
  battleship: {
    4:  { hpMul: 1.4, speedMul: 0.7, turnMul: 1.4, damageMul: 3.075, cooldownMul: 1.2, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.0, lengthMul: 1.18, turretMul: 1.0, spacingMul: 1.0, barrels: 1 },
    5:  { hpMul: 1.4, speedMul: 0.7, turnMul: 1.4, damageMul: 3.075, cooldownMul: 1.2, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.0, lengthMul: 1.18, turretMul: 1.0, spacingMul: 1.0, barrels: 1 },
    6:  { hpMul: 1.4, speedMul: 0.7, turnMul: 1.4, damageMul: 3.075, cooldownMul: 1.2, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.0, lengthMul: 1.18, turretMul: 1.0, spacingMul: 1.0, barrels: 2 },
    7:  { hpMul: 1.4, speedMul: 0.7, turnMul: 1.4, damageMul: 3.075, cooldownMul: 1.2, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.0, lengthMul: 1.18, turretMul: 1.0, spacingMul: 1.0, barrels: 2 },
    8:  { hpMul: 1.4, speedMul: 0.7, turnMul: 1.4, damageMul: 3.075, cooldownMul: 1.2, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.0, lengthMul: 1.18, turretMul: 1.0, spacingMul: 1.0, barrels: 3, frontTurrets: 2, backTurrets: 1 },
    9:  { hpMul: 1.4, speedMul: 0.7, turnMul: 1.4, damageMul: 3.075, cooldownMul: 1.2, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.0, lengthMul: 1.18, turretMul: 1.0, spacingMul: 1.0, barrels: 3, frontTurrets: 2, backTurrets: 1 },
    10: { hpMul: 1.4, speedMul: 0.7, turnMul: 1.4, damageMul: 3.075, cooldownMul: 1.2, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.0, lengthMul: 1.18, turretMul: 1.0, spacingMul: 1.0, barrels: 3, frontTurrets: 2, backTurrets: 2 },
  },
  // Submarine: very fragile, slow on the surface, relies on torpedoes.
  // A single deck gun (frontTurrets=1, backTurrets=0) keeps DPM low.
  // getClassConfig() holds salvo DPM constant vs BASE_TURRET_COUNT (4 single
  // barrels at Lv4), so a 1-turret ship gets a 4x per-shot multiplier;
  // damageMul=0.1 keeps the resulting single-gun DPM (~0.4x of a destroyer
  // gun) clearly inferior. Mid/long-range torpedo tiers only. Surface speed
  // here; underwater speed handled in stage 2 (dive mechanic).
  submarine: {
    4:  { hpMul: 0.4, speedMul: 0.6, turnMul: 0.6, damageMul: 0.1, cooldownMul: 1.0, torpedoTiers: [2, 3], torpedoTubeCount: 4, sizeMul: 0.5, turretMul: 0.5, spacingMul: 0.7, barrels: 1, frontTurrets: 1, backTurrets: 0 },
    5:  { hpMul: 0.4, speedMul: 0.6, turnMul: 0.6, damageMul: 0.1, cooldownMul: 1.0, torpedoTiers: [2, 3], torpedoTubeCount: 4, sizeMul: 0.5, turretMul: 0.5, spacingMul: 0.7, barrels: 1, frontTurrets: 1, backTurrets: 0 },
    6:  { hpMul: 0.4, speedMul: 0.6, turnMul: 0.6, damageMul: 0.1, cooldownMul: 1.0, torpedoTiers: [2, 3], torpedoTubeCount: 4, sizeMul: 0.5, turretMul: 0.5, spacingMul: 0.7, barrels: 1, frontTurrets: 1, backTurrets: 0 },
    7:  { hpMul: 0.4, speedMul: 0.6, turnMul: 0.6, damageMul: 0.1, cooldownMul: 1.0, torpedoTiers: [2, 3], torpedoTubeCount: 5, sizeMul: 0.5, turretMul: 0.5, spacingMul: 0.7, barrels: 1, frontTurrets: 1, backTurrets: 0 },
    8:  { hpMul: 0.4, speedMul: 0.6, turnMul: 0.6, damageMul: 0.1, cooldownMul: 1.0, torpedoTiers: [2, 3], torpedoTubeCount: 5, sizeMul: 0.5, turretMul: 0.5, spacingMul: 0.7, barrels: 1, frontTurrets: 1, backTurrets: 0 },
    9:  { hpMul: 0.4, speedMul: 0.6, turnMul: 0.6, damageMul: 0.1, cooldownMul: 1.0, torpedoTiers: [2, 3], torpedoTubeCount: 6, sizeMul: 0.5, turretMul: 0.5, spacingMul: 0.7, barrels: 1, frontTurrets: 1, backTurrets: 0 },
    10: { hpMul: 0.4, speedMul: 0.6, turnMul: 0.6, damageMul: 0.1, cooldownMul: 1.0, torpedoTiers: [2, 3], torpedoTubeCount: 6, sizeMul: 0.5, turretMul: 0.5, spacingMul: 0.7, barrels: 1, frontTurrets: 1, backTurrets: 0 },
  },
  // Carrier: tough hull (2nd to battleship), slow & unwieldy, weak
  // self-defense guns, no torpedoes. Its real power is aircraft (stage 3);
  // stage 1 ships it as a heavy, under-armed platform so it can be picked and
  // fought while the aircraft system is built out.
  // turretMul 0.5: small deck-edge DP mounts (laid out along both flight-deck
  // edges in buildTurretDefs) — the deck centreline stays clear for aircraft.
  carrier: {
    4:  { hpMul: 1.2, speedMul: 0.6, turnMul: 1.5, damageMul: 0.4, cooldownMul: 1.0, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.1, turretMul: 0.5, spacingMul: 1.0, barrels: 1 },
    5:  { hpMul: 1.2, speedMul: 0.6, turnMul: 1.5, damageMul: 0.4, cooldownMul: 1.0, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.1, turretMul: 0.5, spacingMul: 1.0, barrels: 1 },
    6:  { hpMul: 1.2, speedMul: 0.6, turnMul: 1.5, damageMul: 0.4, cooldownMul: 1.0, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.1, turretMul: 0.5, spacingMul: 1.0, barrels: 1 },
    7:  { hpMul: 1.2, speedMul: 0.6, turnMul: 1.5, damageMul: 0.4, cooldownMul: 1.0, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.1, turretMul: 0.5, spacingMul: 1.0, barrels: 1 },
    8:  { hpMul: 1.2, speedMul: 0.6, turnMul: 1.5, damageMul: 0.4, cooldownMul: 1.0, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.1, turretMul: 0.5, spacingMul: 1.0, barrels: 1 },
    9:  { hpMul: 1.2, speedMul: 0.6, turnMul: 1.5, damageMul: 0.4, cooldownMul: 1.0, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.1, turretMul: 0.5, spacingMul: 1.0, barrels: 1 },
    10: { hpMul: 1.2, speedMul: 0.6, turnMul: 1.5, damageMul: 0.4, cooldownMul: 1.0, torpedoTiers: [], torpedoTubeCount: 0, sizeMul: 1.1, turretMul: 0.5, spacingMul: 1.0, barrels: 1 },
  },
};

// Reference turret count before per-class multi-barrel / A-B-X overrides.
// Used by getClassConfig() to hold DPM constant when turret count changes.
const BASE_TURRET_COUNT = {
  4: 4, 5: 4, 6: 5, 7: 5, 8: 6, 9: 6, 10: 6,
};

export const DRIFT_CONFIG = {
  default:    { recovery_base: 2.5, speed_factor: 0.14, max_angle: 0.40 },
  destroyer:  { recovery_base: 2.5, speed_factor: 0.10, max_angle: 0.65 },
  cruiser:    { recovery_base: 2.5, speed_factor: 0.14, max_angle: 0.45 },
  battleship: { recovery_base: 2.0, speed_factor: 0.05, max_angle: 0.25 },
  // Submarine: low freeboard and slow surface speed → minimal drift; underwater
  // handling (stage 2) will use a separate profile.
  submarine:  { recovery_base: 2.0, speed_factor: 0.08, max_angle: 0.30 },
  // Carrier: largest, most unwieldy hull — tightest drift recovery.
  carrier:    { recovery_base: 1.8, speed_factor: 0.04, max_angle: 0.20 },
};

export function getDriftConfig(shipClass) {
  if (!shipClass) return DRIFT_CONFIG.default;
  return DRIFT_CONFIG[shipClass] || DRIFT_CONFIG.default;
}

const BASE_MAX_SPEED = 16.67;

export function getClassConfig(shipClass, level) {
  if (!shipClass || level < 4 || level > 10) return null;
  const cc = CLASS_CONFIG[shipClass]?.[level];
  if (!cc) return null;
  const base = LEVEL_CONFIG[level];
  const sm = cc.sizeMul || 1.0;
  const barrels = cc.barrels || 1;

  // Optional per-class turret layout override (e.g. battleship A-B-X),
  // otherwise fall back to the shared LEVEL_CONFIG layout.
  const frontTurrets = cc.frontTurrets ?? base.frontTurrets;
  const backTurrets = cc.backTurrets ?? base.backTurrets;
  const newTurrets = frontTurrets + backTurrets;

  // Hold DPM constant: the original layout (BASE_TURRET_COUNT single-barrel
  // turrets) had a fixed per-shot damage. The new layout fires more shots
  // (newTurrets * barrels), so each shot's damage scales down so that the
  // total damage per salvo is preserved.
  const baseSalvoShots = BASE_TURRET_COUNT[level] ?? (base.frontTurrets + base.backTurrets);
  const newSalvoShots = newTurrets * barrels;
  const dmgScale = baseSalvoShots / newSalvoShots;

  return {
    hp: Math.round(base.hp * cc.hpMul),
    maxSpeed: BASE_MAX_SPEED * cc.speedMul,
    turnRadius: Math.round(base.turnRadius * cc.turnMul),
    damage: Math.round(base.damage * cc.damageMul * dmgScale),
    fireCooldown: +(base.fireCooldown * cc.cooldownMul).toFixed(2),
    frontTurrets,
    backTurrets,
    hasBridge: base.hasBridge,
    length: Math.round(base.length * sm * (cc.lengthMul || 1.0)),
    width: +(base.width * sm).toFixed(1),
    height: +(base.height * sm).toFixed(1),
    torpedoTiers: cc.torpedoTiers,
    torpedoTubeCount: cc.torpedoTubeCount,
    turretMul: cc.turretMul || 1.0,
    barrels,
  };
}

export function getTorpedoTubes(shipClass, level) {
  const cc = CLASS_CONFIG[shipClass]?.[level];
  if (!cc || cc.torpedoTubeCount === 0) return [];
  const count = cc.torpedoTubeCount;
  const tubes = [];
  for (let i = 0; i < count; i++) {
    const side = i % 2 === 0 ? 'port' : 'starboard';
    tubes.push({
      side,
      angle: side === 'port' ? Math.PI / 2 : -Math.PI / 2,
      index: i,
    });
  }
  return tubes;
}

const ACCEL = BASE_MAX_SPEED / 15;
const DECEL_FRICTION = 0.98;
// Bridge ships (Lv4+) keep a slightly narrower arc than the full 360° of
// early-game ships — the island blocks dead-ast/fire arcs. Widened from 2.2
// to 2.6 (≈149°/side) so front and rear groups overlap at the beam and oblique
// quarters (e.g. ±150°) can still bring a turret group to bear.
// Turret layout (buildTurretDefs) and the whole visual model live in
// ship_model.js, shared with enemy ships so both sides look identical.

export class Ship {
  constructor(scene, level = 1, shipClass = null) {
    this.scene = scene;
    this.level = level;
    this.shipClass = shipClass;
    const cfg = this._getConfig(level);
    this.shipLength = cfg.length;
    this.shipWidth = cfg.width;
    this.shipHeight = cfg.height;
    this.turnRadius = cfg.turnRadius;
    this.maxHp = cfg.hp;
    this.maxSpeed = cfg.maxSpeed || BASE_MAX_SPEED;
    this.fireCooldown = cfg.fireCooldown;
    this.damage = cfg.damage;
    this.barrels = cfg.barrels || 1;
    this.torpedoTubes = getTorpedoTubes(shipClass, level);

    this.heading = 0;
    this.velocityHeading = 0;
    this.speed = 0;
    this.position = new THREE.Vector3(0, 0, 0);
    this.hp = this.maxHp;
    this.alive = true;
    this.sinking = false;
    this.sinkTimer = 0;
    this.turrets = [];

    // Submarine dive state. Only meaningful for shipClass === 'submarine' but
    // the fields exist on every ship (always surfaced) so callers don't need
    // to special-case non-submarines.
    this.submerged = false;          // target dive state
    this.diveDepth = 0;              // current depth in m (0=surfaced)
    this.diveTransition = 0;         // 0=surfaced, 1=submerged (eased)
    this.surfaceMaxSpeed = this.maxSpeed;       // cached surfaced speed
    this.underwaterMaxSpeed = this.maxSpeed * SUBMARINE.underwaterSpeedMul;
    this.surfaceTurnRadius = this.turnRadius;
    this.underwaterTurnRadius = this.turnRadius * SUBMARINE.underwaterTurnMul;

    this._buildMesh(cfg);
    this.scene.add(this.mesh);
    this._initWake();
  }

  _getConfig(level) {
    const classCfg = getClassConfig(this.shipClass, level);
    return classCfg || LEVEL_CONFIG[level];
  }

  _buildMesh(cfg) {
    // 全部视觉建模（放样船体/贴图/上层建筑/炮塔/副炮/防空炮塔）在
    // ship_model.js 中程序化生成，并与敌方舰船共用同一套代码 —— 双方涂装
    // 一致，阵营只靠血条颜色与文字标记区分。
    const model = buildShipModel(cfg, this.shipClass);
    this.mesh = model.group;
    this.hasBridge = model.hasBridge;
    this.turretSize = model.turretSize; // exposed for hitbox height computation
    this.deckY = model.deckY;           // 实际甲板高度（干舷按船种压缩过）
    this.scopedCameraHeight = model.scopedCameraHeight;
    this.turrets = model.turrets.map(t => ({
      group: t.group,
      body: t.body,
      barrelPivot: t.barrelPivot,
      barrel: t.barrels[0],
      barrels: t.barrels,
      barrelLen: t.barrelLen,
      barrelGap: t.barrelGap,
      currentYaw: t.yawCenter,
      currentPitch: 0,
      cooldown: 0,
      yawCenter: t.yawCenter,
      yawRange: t.yawRange,
      isFront: t.isFront,
    }));
    // 副炮塔（战列/巡洋）与防空炮塔：与主炮塔同构的旋回/俯仰机构，
    // 各自维护冷却。副炮由玩家切换操控，防空全自动。
    this.secondaryTurrets = (model.secondaryTurrets || []).map(t => ({ ...t }));
    this.aaMounts = (model.aaMounts || []).map(t => ({ ...t }));
    // 烟囱排烟、损伤火焰、沉没特效（ship_fx.js）：粒子都在场景共用的池里。
    this._initFx(model);
  }

  _fxInfo(model) {
    return {
      funnels: model.funnels, firePoints: model.firePoints,
      length: this.shipLength, width: this.shipWidth,
      shipClass: this.shipClass, deckY: model.deckY,
    };
  }

  _initFx(model) {
    if (this.shipFx) this.shipFx.setModel(this.mesh, this._fxInfo(model));
    else this.shipFx = new ShipFX(fxOf(this.scene), this.mesh, this._fxInfo(model));
  }

  // ── 烟囱排烟与损伤火焰 ────────────────────────────────────────────────
  // 每帧驱动。单人 / 组队由 update() 调用；联机模式下 mesh 由服务器状态直接
  // 驱动、不经过 update()，由 multiplayer_engine 显式调用（与 tickWake 并列）。
  tickFx(dt) {
    if (!this.shipFx) return;
    this.shipFx.tick(dt, {
      x: this.position.x,
      z: this.position.z,
      heading: this.heading,
      velocityHeading: this.velocityHeading,
      speed: this.speed,
      maxSpeed: this.maxSpeed,
      dive: this.diveTransition,
      hpFrac: this.maxHp > 0 ? this.hp / this.maxHp : 1,
      alive: this.alive,
      player: this.fxPlayer !== false,
      sinkProgress: this._sinkMotion ? this._sinkMotion.progress : 1,
      lowSide: this._sinkMotion ? this._sinkMotion.lowSide : 0,
    });
  }

  // ── 航行水花 ────────────────────────────────────────────────────────
  // 水花与尾迹（艉流带、船艏 V 形臂、白浪 / 喷溅粒子）都在 wake.js 里，玩家
  // 船、AI 舰船和联机里的其他船共用同一套；这里只把船的运动状态交给它。
  _initWake() {
    this.wake = new ShipWake(this.scene, {
      length: this.shipLength,
      width: this.shipWidth,
      shipClass: this.shipClass,
      parent: this.mesh,
    });
  }

  _destroyWake() {
    if (this.wake) {
      this.wake.destroy();
      this.wake = null;
    }
  }

  // 每帧驱动水花。单人 / 组队由 update() 调用；联机模式下 mesh 由服务器状态
  // 直接驱动、不经过 update()，由 multiplayer_engine 显式调用。
  tickWake(dt) {
    if (!this.wake) return;
    this.wake.tick(dt, {
      x: this.position.x,
      z: this.position.z,
      heading: this.heading,
      velocityHeading: this.velocityHeading,
      speed: this.speed,
      maxSpeed: this.maxSpeed,
      dive: this.diveTransition,
    });
  }

  upgradeToLevel(newLevel) {
    const pos = this.position.clone();
    const heading = this.heading;
    const vh = this.velocityHeading;
    const alive = this.alive;

    disposeShipMesh(this.mesh);
    this.scene.remove(this.mesh);
    this._destroyWake();

    this.level = newLevel;
    const cfg = this._getConfig(newLevel);
    this.shipLength = cfg.length;
    this.shipWidth = cfg.width;
    this.shipHeight = cfg.height;
    this.turnRadius = cfg.turnRadius;
    this.maxHp = cfg.hp;
    this.hp = cfg.hp;
    this.maxSpeed = cfg.maxSpeed || BASE_MAX_SPEED;
    this.fireCooldown = cfg.fireCooldown;
    this.damage = cfg.damage;
    this.barrels = cfg.barrels || 1;
    this.torpedoTubes = getTorpedoTubes(this.shipClass, newLevel);
    this.turrets = [];
    // Re-cache dive profiles for the new level's speed/turn.
    this.surfaceMaxSpeed = this.maxSpeed;
    this.underwaterMaxSpeed = this.maxSpeed * SUBMARINE.underwaterSpeedMul;
    this.surfaceTurnRadius = this.turnRadius;
    this.underwaterTurnRadius = this.turnRadius * SUBMARINE.underwaterTurnMul;

    this._buildMesh(cfg);
    this._initWake();
    this.position.copy(pos);
    this.heading = heading;
    this.velocityHeading = vh;
    this.alive = alive;
    this.mesh.position.copy(pos);
    this.mesh.rotation.y = heading;
    this.scene.add(this.mesh);
  }

  update(dt, keys, terrain) {
    if (!this.alive) {
      this.updateSinking(dt);
      if (this.wake) this.wake.tick(dt, null);
      this.tickFx(dt);
      return;
    }

    // Speed-dependent acceleration: faster at low speed, slower at high speed
    const speedRatio = Math.abs(this.speed) / this.maxSpeed;
    const accel = ACCEL * (1.5 - speedRatio);
    if (keys.w) this.speed += accel * dt;
    if (keys.s) this.speed -= accel * dt;
    if (!keys.w && !keys.s) {
      this.speed *= DECEL_FRICTION;
      if (Math.abs(this.speed) < 0.1) this.speed = 0;
    }
    this.speed = Math.max(-this.maxSpeed * 0.3, Math.min(this.maxSpeed, this.speed));

    if (Math.abs(this.speed) > 0.5) {
      const turnRate = this.speed / this.turnRadius;
      if (keys.a) this.heading += turnRate * dt;
      if (keys.d) this.heading -= turnRate * dt;
    }

    this._applyDrift(dt);

    const newX = this.position.x + Math.sin(this.velocityHeading) * this.speed * dt;
    const newZ = this.position.z + Math.cos(this.velocityHeading) * this.speed * dt;
    const half = 5000;
    this.position.x = Math.max(-half, Math.min(half, newX));
    this.position.z = Math.max(-half, Math.min(half, newZ));

    if (terrain) {
      const corners = this.getCorners();
      for (const c of corners) {
        if (terrain.isLand(c.x, c.z)) {
          this.hp = 0;
          this.sink();
          return;
        }
      }
    }

    // Advance the dive transition (handles speed/turn swap + mesh sink).
    this.updateDiveTransition(dt);

    this.mesh.rotation.y = this.heading;

    this.tickWake(dt);
    this.tickFx(dt);

    for (const t of this.turrets) {
      if (t.cooldown > 0) t.cooldown -= dt;
    }
    // Secondary battery + AA mounts tick their own cooldowns here too (AA
    // cooldowns are consumed by the engine's auto-defense pass).
    for (const t of this.secondaryTurrets) {
      if (t.cooldown > 0) t.cooldown = Math.max(0, t.cooldown - dt);
    }
    for (const m of this.aaMounts) {
      if (m.cooldown > 0) m.cooldown = Math.max(0, m.cooldown - dt);
    }
  }

  // Toggle the submarine's target dive state. No-op for non-submarines so the
  // engine can call it unconditionally. Returns true if a toggle was accepted.
  toggleDive() {
    if (this.shipClass !== 'submarine' || !this.alive) return false;
    this.submerged = !this.submerged;
    return true;
  }

  // Advance diveDepth / diveTransition toward the target state, swap maxSpeed
  // and turnRadius between surfaced/submerged profiles, and sink the mesh to
  // reflect depth. Called once per update tick while alive.
  updateDiveTransition(dt) {
    if (this.shipClass !== 'submarine') {
      this.mesh.position.set(this.position.x, 0, this.position.z);
      return;
    }

    // Ease diveTransition toward 0 (surfaced) or 1 (submerged).
    const target = this.submerged ? 1 : 0;
    const rate = 1 / SUBMARINE.transitionTime;
    if (this.diveTransition < target) {
      this.diveTransition = Math.min(target, this.diveTransition + rate * dt);
    } else if (this.diveTransition > target) {
      this.diveTransition = Math.max(target, this.diveTransition - rate * dt);
    }
    this.diveDepth = this.diveTransition * SUBMARINE.diveDepth;

    // Lerp speed/turn profiles by the transition.
    this.maxSpeed = this.surfaceMaxSpeed + (this.underwaterMaxSpeed - this.surfaceMaxSpeed) * this.diveTransition;
    this.turnRadius = this.surfaceTurnRadius + (this.underwaterTurnRadius - this.surfaceTurnRadius) * this.diveTransition;

    // Mesh y follows depth (negative = below water plane).
    this.mesh.position.set(this.position.x, -this.diveDepth, this.position.z);
  }

  // A submarine is "fully submerged" (hidden + shell-immune) once its current
  // depth clears the shell-immunity threshold. Non-submarines never are.
  get fullySubmerged() {
    return this.shipClass === 'submarine' && this.diveDepth >= SUBMARINE.shellImmunityDepth;
  }

  _applyDrift(dt) {
    const driftCfg = getDriftConfig(this.shipClass);
    let diff = this.heading - this.velocityHeading;
    while (diff > Math.PI) diff -= 2 * Math.PI;
    while (diff < -Math.PI) diff += 2 * Math.PI;

    const speedRatio = Math.abs(this.speed) <= 0.5 ? 0 : Math.abs(this.speed) / this.maxSpeed;
    const recovery = driftCfg.recovery_base * (1 - speedRatio * (1 - driftCfg.speed_factor));
    const maxStep = recovery * dt;

    if (Math.abs(diff) <= maxStep) {
      this.velocityHeading = this.heading;
    } else {
      this.velocityHeading += Math.sign(diff) * maxStep;
    }

    let finalDiff = this.heading - this.velocityHeading;
    while (finalDiff > Math.PI) finalDiff -= 2 * Math.PI;
    while (finalDiff < -Math.PI) finalDiff += 2 * Math.PI;
    if (Math.abs(finalDiff) > driftCfg.max_angle) {
      this.velocityHeading = this.heading - Math.sign(finalDiff) * driftCfg.max_angle;
    }
  }

  getCorners() {
    const halfL = this.shipLength / 2;
    const halfW = this.shipWidth / 2;
    const cos = Math.cos(this.heading);
    const sin = Math.sin(this.heading);
    return [
      { x: this.position.x + sin * halfL + cos * halfW, z: this.position.z + cos * halfL - sin * halfW },
      { x: this.position.x + sin * halfL - cos * halfW, z: this.position.z + cos * halfL + sin * halfW },
      { x: this.position.x - sin * halfL + cos * halfW, z: this.position.z - cos * halfL - sin * halfW },
      { x: this.position.x - sin * halfL - cos * halfW, z: this.position.z - cos * halfL + sin * halfW },
    ];
  }

  // 被击沉：安排殉爆与火灾（ship_fx.js），并按一条"先慢后快"的曲线带着姿态
  // 沉下去。之后每帧由 updateSinking() 推进。
  sink() {
    if (!this.alive) return;
    this.alive = false;
    this.sinking = true;
    this.sinkTimer = 0;
    const m = this._sinkMotion || (this._sinkMotion = new SinkMotion());
    m.start(this.shipLength, this.deckY ?? 2);
    if (this.shipFx) {
      this.shipFx.startSinking(this.turrets.map(t => t.group.position));
    }
  }

  // 沉没动画。船走完曲线就把模型藏起来，并在海面上留下一片残骸火。
  // 单人 / 组队由 update() 调用；联机模式下由 multiplayer_engine 对每艘
  // 沉没中的船显式调用（那时 update() 不会被调到）。
  updateSinking(dt) {
    const m = this._sinkMotion;
    if (!m || !m.active) return;
    m.advance(dt);
    applySinkPose(this.mesh, this.heading, m.pose());
    this.sinkTimer = m.t;
    if (m.done) {
      m.active = false;
      this.sinking = false;
      this.mesh.visible = false;
      if (this.shipFx) {
        this.shipFx.finishSinking({
          x: this.mesh.position.x, z: this.mesh.position.z, heading: this.heading,
        });
      }
    }
  }

  // 联机重生：船从沉没状态恢复 —— 存活标记、姿态复位、模型重新可见。
  revive() {
    this.alive = true;
    this.sinking = false;
    this.sinkTimer = 0;
    this._sinkMotion = null;
    clearSinkPose(this.mesh, this.heading);
    this.mesh.visible = true;
  }

  takeDamage(amount) {
    this.hp -= amount;
    if (this.hp <= 0) {
      this.hp = 0;
      this.sink();
    }
  }

  getReloadProgress() {
    if (this.turrets.length === 0) return 1;
    return Math.min(...this.turrets.map(t => 1 - Math.max(0, t.cooldown) / this.fireCooldown));
  }

  // 撤掉这艘船：模型拿出场景并释放几何与材质（每艘船单独实例，不释放的话
  // 重开一局 / 联机重生时旧模型会一直占着显存），尾迹与特效状态一并清掉。
  destroy() {
    this.scene.remove(this.mesh);
    disposeShipMesh(this.mesh);
    this._destroyWake();
    this.shipFx = null;
  }
}
