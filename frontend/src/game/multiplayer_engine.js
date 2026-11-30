import * as THREE from 'three';
import { createScene, createRenderer, createCamera } from './scene.js';
import { createWater } from './water.js';
import { Terrain } from './terrain.js';
import { Controls } from './controls.js';
import { AudioManager } from './audio.js';
import { WSClient } from './ws_client.js';
import { InputSender } from './input_sender.js';
import { EntityInterpolator } from './entity_interpolator.js';
import { reconcile } from './reconciliation.js';
import { BASE_MAX_SPEED, getMuzzleSpeed, getCannonDrag } from './config.js';
import { CARRIER, getAirGroupConfig, SECONDARY, SUBMARINE, getClassAsw, getAswTier, clampAswAim } from './config.js';
import { Ship, CLASS_CONFIG, getDriftConfig } from './ship.js';
import { turretCanAim, applyCannonSpread, getTurretFireData, aimTurretsAtPoint, aimTurretList, aimAaMountAtPoint } from './turret.js';
import { ProjectileManager, splashPower } from './projectile.js';
import { muzzlePower } from './muzzle_fx.js';
import { TorpedoManager, TORPEDO_TIERS, makeTorpedoMesh, makeTorpedoMarkerMaterial } from './torpedo.js';
import { Squadron } from './aircraft.js';
import { AswAimIndicator, makeAswPlaneMesh } from './asw.js';
import { updateFpsEMA } from './fps.js';

const CAM_DIST = 30;
const CAM_HEIGHT = 15;
const CAM_DIST_SCOPED = 8;
const CAM_HEIGHT_SCOPED = 5;
const FOV_NORMAL = 60;
const FOV_SCOPED = 15;
const RAYCASTER = new THREE.Raycaster();
const SCREEN_CENTER = new THREE.Vector2(0, 0);

export class MultiplayerEngine {
  constructor() {
    this.running = false;
    this.animFrameId = null;
    this.lastTime = 0;
    this.ws = new WSClient();
    this.inputSender = new InputSender(this.ws);
    this.interpolator = new EntityInterpolator();
    this.audio = new AudioManager();
    this.controls = null;
    this._fps = 60;
    this.onHudUpdate = null;
    this.onMinimapUpdate = null;
    this.onGameOver = null;
    this.onDisconnect = null;
    this.onGameStart = null;
    this.onError = null;
    this.onRoomUpdate = null;
    this.onCountdown = null;
    this.onScopeChange = null;
    this.onShipLabelsUpdate = null;
    // Local-only hit/kill feedback (multiplayer). The engine emits
    // { type: 'damage', amount } / { type: 'kill', score } for hits and kills
    // the LOCAL player dealt, derived from server-authoritative snapshot events.
    this.onHitFeedback = null;
    this._dmgAccum = 0;
    this._lastDmgEmit = 0;
    this._eliminated = false;

    this.scene = null;
    this.renderer = null;
    this.camera = null;
    this.terrain = null;
    this.water = null;

    // Local prediction state
    this.localShip = null;
    this.otherShips = {};
    this._gameStarted = false;
    this._myId = null;
    this._ping = 0;
    this._aimTarget = new THREE.Vector3();
    this._currentFov = FOV_NORMAL;
    // ASW (深水炸弹) state: local mirror of the server release cooldown (the
    // server is authoritative), the aim indicator, server-flown battleship
    // strike planes keyed by snapshot id, and the crosshair aim point this
    // frame (for the indicator).
    this._aswCooldown = 0;
    this._aswPlanes = new Map();
    this._lastAimTarget = null;
    this._torpedoCooldowns = [];
    this._localProjMgr = null;
    this._minimapTerrain = null;
    // 服务器权威的炮弹：id → { trail, weapon, x y z px py pz t dt }。只有曳光带
    // （所有带画在同一个网格里），没有单独的弹体网格。
    this._projectileMeshes = new Map();
    // 刚从快照里消失的炮弹：等这一帧的命中事件到齐，再判断是落水还是打中了东西
    this._vanished = [];
    // 按弹道推算出、还没到点的落水水柱：{ at, x, z, power }
    this._pendingSplashes = [];
    this.torpedoManager = null;
    this._myRespawns = 0;
    this._localTeam = null;
    this._labelTempVec = new THREE.Vector3();

    // Carrier state (mirrors engine.js): squadron the local player flies,
    // current view, and visual caches for remote squadrons in the snapshot.
    this.squadron = null;
    this.playerView = 'ship';
    this.ordinanceType = 'torpedo';
    this._airVisuals = {};      // squadId -> { mesh, owner }
    this._inSquadView = false;  // echoed from server snapshot
    // Authoritative local-squadron snapshot (ammo/cd/level) mirrored from the
    // server `airs` array each snapshot; drives the HUD payload.
    this._localSquadronSnap = null;
  }

  init(canvas) {
    // If already initialized with the same canvas, skip
    if (this._initDone && this.renderer?.domElement === canvas) return;

    // If re-initializing with a new canvas (React Strict Mode remount),
    // dispose the old renderer and recreate it
    if (this._initDone && this.renderer?.domElement !== canvas) {
      if (this._rCleanup) this._rCleanup();
      this.renderer.dispose();
      const { renderer, cleanup: rCleanup } = createRenderer(canvas);
      this.renderer = renderer;
      this._rCleanup = rCleanup;
      this.canvas = canvas;
      // Rebind Controls to the new canvas — without this, click/pointerlock
      // listeners stay attached to the (now-detached) old canvas, so the user
      // can never lock the pointer and mouse input / number keys stop working.
      if (this.controls) this.controls.attachCanvas(canvas);
      return;
    }

    // First-time initialization
    this._initDone = true;
    this.canvas = canvas;
    this.scene = createScene();
    const { renderer, cleanup: rCleanup } = createRenderer(canvas);
    this.renderer = renderer;
    this._rCleanup = rCleanup;
    // 太阳阴影相机跟随本地舰船（开局后才创建，所以用函数每次取）。
    renderer.setShadowTarget(() => (this.localShip && this.localShip.ship ? this.localShip.ship.mesh : null));
    const { camera, cleanup: cCleanup } = createCamera();
    this.camera = camera;
    this._cCleanup = cCleanup;
    this.controls = new Controls(canvas);
    this.controls.setAudioManager(this.audio);
    this.aswIndicator = new AswAimIndicator(this.scene);
    this.running = true;
    this.lastTime = performance.now();
    this._loop = this._loop.bind(this);
    this.animFrameId = requestAnimationFrame(this._loop);

    // Remote shell visuals are resolved per weapon on demand (see
    // _updateProjectileVisuals) — small-calibre tracers for flak/secondaries,
    // chunky shells for the main battery.

    // Wire up WS handlers
    this.ws.onMessage = (msg) => this._handleMessage(msg);
    this.ws.onDisconnect = () => {
      if (this.onDisconnect) this.onDisconnect();
    };
  }

  connect(token, userId) {
    this._myId = userId;
    this.ws.connect(token);
  }

  createRoom(mode, level = 1, shipClass = null, respawnLimit = 0) {
    this.ws.send({ type: 'create_room', mode, level, shipClass, respawnLimit });
  }

  joinRoom(roomId) {
    this.ws.send({ type: 'join_room', roomId });
  }

  quickMatch(mode, level = 1, shipClass = null, respawnLimit = 0) {
    this.ws.send({ type: 'quick_match', mode, level, shipClass, respawnLimit });
  }

  ready() {
    this.ws.send({ type: 'ready' });
  }

  leaveRoom() {
    this.ws.send({ type: 'leave_room' });
  }

  // Send a chat message. Length is capped client-side (100 chars) and again
  // server-side; profanity is censored on the server before broadcast.
  sendChat(text) {
    const trimmed = String(text == null ? '' : text).replace(/[\r\n]+/g, ' ').slice(0, 100);
    if (!trimmed.trim()) return;
    this.ws.send({ type: 'chat', msg: trimmed });
  }

  _handleMessage(msg) {
    const type = msg.type;

    if (type === 'room_created' || type === 'room_joined') {
      this._currentRoomId = msg.roomId;
      this._roomMode = msg.mode;
      this._roomLevel = msg.roomLevel || 1;
      this._respawnLimit = msg.respawnLimit || 0;
      if (this.onRoomUpdate) {
        this.onRoomUpdate({
          roomId: msg.roomId,
          mode: msg.mode,
          roomLevel: msg.roomLevel || 1,
          respawnLimit: msg.respawnLimit || 0,
          players: msg.players,
          terrainSeed: msg.terrainSeed,
          islands: msg.islands,
        });
      }
    }

    if (type === 'room_update') {
      this._roomMode = msg.mode || this._roomMode;
      this._roomLevel = msg.roomLevel || this._roomLevel || 1;
      this._respawnLimit = msg.respawnLimit ?? this._respawnLimit;
      if (this.onRoomUpdate) {
        this.onRoomUpdate({
          roomId: this._currentRoomId,
          mode: this._roomMode,
          roomLevel: this._roomLevel,
          respawnLimit: this._respawnLimit,
          players: msg.players,
        });
      }
    }

    if (type === 'countdown') {
      if (this.onCountdown) this.onCountdown(msg.seconds);
    }

    if (type === 'game_start') {
      this._startGame(msg);
    }

    if (type === 'snapshot') {
      this._processSnapshot(msg);
    }

    if (type === 'game_end') {
      this._gameStarted = false;
      this._eliminated = false;
      // Stop the round's ambient/BGM now that the match is over. Without this the
      // loop audio keeps playing on the results screen, and — since the
      // single-player engine owns a SEPARATE AudioManager whose startBGM() guard
      // only dedupes within its own instance — that leftover BGM would stack on
      // top of a solo match's BGM if the player launches one from the lobby.
      if (this.audio) this.audio.stopAll();
      if (this.onGameOver) {
        this.onGameOver(msg.results);
      }
    }

    if (type === 'player_eliminated') {
      this._eliminated = true;
      if (this.onEliminated) {
        this.onEliminated();
      }
    }

    if (type === 'error') {
      if (this.onError) this.onError(msg.msg);
    }

    if (type === 'chat') {
      if (this.onChat) this.onChat(msg);
    }
  }

  _startGame(msg) {
    this._cleanupGame();

    try { this.audio.init(); this.audio.startAmbient(); this.audio.startBGM(); } catch (e) { /* audio unavailable */ }

    // Create terrain from server seed/islands
    this.terrain = new Terrain(this.scene, msg.terrainSeed, msg.islands);
    // 先建地形再建海面：海面着色器要用地形高度图（见 GameEngine.init）。
    this.water = createWater(this.scene, this.terrain);
    this._minimapTerrain = this.terrain.generateMinimapImage?.() || null;

    // Create torpedo manager for rendering
    this.torpedoManager = new TorpedoManager(this.scene, this.terrain, this.audio);
    this._localProjMgr = new ProjectileManager(this.scene, this.terrain, this.audio);

    // Find my player data
    const myPlayer = msg.players.find(p => p.id === this._myId);
    const myLevel = myPlayer?.level || this._roomLevel || 1;
    const myClass = myPlayer?.shipClass || null;

    // Create local ship (for rendering)
    this.localShip = {
      pos_x: 0, pos_z: 0,
      heading: 0, velocityHeading: 0, speed: 0,
      hp: 100, max_hp: 100,
      max_speed: BASE_MAX_SPEED,
      turn_radius: 20,
      alive: true,
      level: myLevel,
      shipClass: myClass,
      ship: null,
      mesh: null,
      skl: { rf: { a: 0, c: 0 }, dc: { a: 0, c: 0 }, ps: { a: 0, c: 0 } },
    };

    // Create detailed ship model
    this._createLocalShipMesh();

    // Set torpedo capabilities
    this._updateControlsCapabilities();
    this._torpedoCooldowns = this.localShip.ship.torpedoTubes.map(() => 0);

    // Clean up old other ships
    for (const id in this.otherShips) {
      this.otherShips[id].ship.destroy();
    }
    this.otherShips = {};
    this.interpolator.clear();

    // Initialize respawn count from server game_start message (definitive source)
    this._myRespawns = msg.respawnLimit ?? this._respawnLimit ?? 0;
    this._respawnLimit = this._myRespawns;

    this._gameStarted = true;
    this._eliminated = false;
    this._ping = 0;
    this._localTeam = null;

    this.controls.orbitYaw = 0;
    this.controls.orbitPitch = -0.18;
    this.controls.scopedWorldYaw = 0;
    this.controls._wasScoped = false;
    this.controls.keys = { w: false, a: false, s: false, d: false };
    this.controls.gear = 1;

    // Notify App that game has started
    if (this.onGameStart) this.onGameStart();
  }

  _updateControlsCapabilities() {
    if (!this.localShip) return;
    const shipClass = this.localShip.shipClass;
    const level = this.localShip.level;
    if (!shipClass || level < 4) {
      this.controls.setTorpedoCapabilities({ availableTiers: [] });
      this.controls.setAswCapability(false);
      this.controls.setSecondaryCapability(false);
      return;
    }
    const cc = CLASS_CONFIG[shipClass]?.[level];
    if (cc) {
      this.controls.setTorpedoCapabilities({ availableTiers: cc.torpedoTiers });
    }
    // ASW availability is per-class (destroyer/cruiser close drop, battleship
    // air strike).
    this.controls.setAswCapability(!!getClassAsw(shipClass));
    // Secondaries follow the modeled side turrets (cruiser / battleship).
    this.controls.setSecondaryCapability(!!(this.localShip.ship && this.localShip.ship.secondaryTurrets.length > 0));
  }

  _createLocalShipMesh() {
    const ship = new Ship(this.scene, this.localShip.level, this.localShip.shipClass);
    ship.mesh.position.set(this.localShip.pos_x, 0, this.localShip.pos_z);
    ship.mesh.visible = false; // hidden until first server snapshot arrives
    this.localShip.ship = ship;
    this.localShip.mesh = ship.mesh;
    this.localShip.max_speed = ship.maxSpeed;
    this.localShip.turn_radius = ship.turnRadius;
    this.localShip.hp = ship.maxHp;
    this.localShip.max_hp = ship.maxHp;
  }

  // Horizontal distance from a world point to the local player's ship, in
  // meters, for distance-based impact-sound attenuation. Returns 0 when the
  // local ship isn't spawned yet or coords are missing (no attenuation).
  _distToLocalShip(x, z) {
    if (!this.localShip) return 0;
    const ship = this.localShip.ship;
    const sp = (ship && ship.position) || (ship && ship.mesh && ship.mesh.position);
    if (!sp || !Number.isFinite(x) || !Number.isFinite(z)) return 0;
    const dx = x - sp.x;
    const dz = z - sp.z;
    return Math.sqrt(dx * dx + dz * dz);
  }

  _findAimTarget() {
    RAYCASTER.setFromCamera(SCREEN_CENTER, this.camera);

    // Try to hit other player ships
    const otherMeshes = [];
    for (const id in this.otherShips) {
      const entry = this.otherShips[id];
      if (entry.lastAlive && entry.ship.mesh) {
        otherMeshes.push(entry.ship.mesh);
      }
    }
    if (otherMeshes.length > 0) {
      const hits = RAYCASTER.intersectObjects(otherMeshes, true);
      if (hits.length > 0) {
        this._aimTarget.copy(hits[0].point);
        return this._aimTarget;
      }
    }

    // Fall back to water/terrain intersection
    const ray = RAYCASTER.ray;
    if (ray.direction.y < 0) {
      const t = -ray.origin.y / ray.direction.y;
      if (t > 0) {
        this._aimTarget.copy(ray.origin).addScaledVector(ray.direction, t);
        if (this.terrain) {
          const th = this.terrain.getHeightAt?.(this._aimTarget.x, this._aimTarget.z);
          if (th > 0) this._aimTarget.y = th;
        }
        return this._aimTarget;
      }
    }

    this._aimTarget.copy(ray.origin).addScaledVector(ray.direction, 500);
    return this._aimTarget;
  }

  _processSnapshot(msg) {
    // Compute ping from echoed client timestamp (RTT / 2)
    if (msg.cts) {
      this._ping = Math.round((Date.now() - msg.cts) / 2);
    }

    // Reconcile local ship
    if (msg.you && this.localShip) {
      const serverState = msg.you;
      this.inputSender.confirmInput(msg.lpi || 0);

      // Update respawn count
      this._myRespawns = serverState.rspn || 0;

      // Update skills state from server
      if (serverState.skl) {
        this.localShip.skl = serverState.skl;
      }

      // Update submarine dive state from server (authoritative). The local
      // prediction toggles immediately on key press; this corrects drift and
      // drives the transition animation via ship.updateDiveTransition each tick.
      if (this.localShip.ship && serverState.dive !== undefined) {
        this.localShip.ship.diveDepth = serverState.dive;
        const DIVE_MAX = 4.0; // matches SUBMARINE.diveDepth
        this.localShip.ship.diveTransition = Math.min(1, serverState.dive / DIVE_MAX);
        // Prefer the server's explicit target flag (diveT); fall back to a
        // depth heuristic for older servers that don't send it.
        this.localShip.ship.submerged = serverState.diveT !== undefined
          ? !!serverState.diveT
          : serverState.dive > DIVE_MAX * 0.5;
      }

      // Track local team for friend/foe detection
      this._localTeam = serverState.team ?? null;

      // Show ship on first snapshot. 船沉完之后模型会被藏起来，那一阵不能再被
      // 这一步翻出来 —— 只在服务器说它活着时才显示。
      if (serverState.alive && !this.localShip.ship.mesh.visible) {
        this.localShip.pos_x = serverState.x;
        this.localShip.pos_z = serverState.z;
        this.localShip.heading = serverState.h;
        this.localShip.velocityHeading = serverState.vh ?? serverState.h;
        this.localShip.speed = serverState.spd;
        this.localShip.ship.mesh.position.set(serverState.x, 0, serverState.z);
        this.localShip.ship.mesh.rotation.y = serverState.h;
        this.localShip.ship.position.set(serverState.x, 0, serverState.z);
        this.localShip.ship.mesh.visible = true;
      }

      // Check for level upgrade
      if (serverState.lvl && serverState.lvl !== this.localShip.level) {
        this.localShip.level = serverState.lvl;
        if (this.localShip.ship) {
          this.localShip.ship.upgradeToLevel(serverState.lvl);
          this.localShip.mesh = this.localShip.ship.mesh;
          this.localShip.max_speed = this.localShip.ship.maxSpeed;
          this.localShip.turn_radius = this.localShip.ship.turnRadius;
          this._updateControlsCapabilities();
          this._torpedoCooldowns = this.localShip.ship.torpedoTubes.map(() => 0);
        }
      }

      if (!serverState.alive && this.localShip.alive) {
        this.localShip.alive = false;
        this.localShip.hp = 0;
        if (this.localShip.ship) this.localShip.ship.sink();
      } else if (serverState.alive && !this.localShip.alive) {
        // Respawned
        this.localShip.alive = true;
        this.localShip.hp = serverState.hp;
        this.localShip.max_hp = serverState.mhp;
        this.localShip.pos_x = serverState.x;
        this.localShip.pos_z = serverState.z;
        this.localShip.heading = serverState.h;
        this.localShip.velocityHeading = serverState.h;
        this.localShip.speed = 0;
        this._eliminated = false;
        if (this.localShip.ship) {
          // 从沉没状态恢复：姿态复位、模型重新可见
          this.localShip.ship.revive();
          this.localShip.ship.mesh.position.set(serverState.x, 0, serverState.z);
          this.localShip.ship.mesh.rotation.y = serverState.h;
          this.localShip.ship.position.set(serverState.x, 0, serverState.z);
        }
      } else if (serverState.alive) {
        reconcile(this.localShip, serverState, this.inputSender.getPendingInputs());
        this.localShip.hp = serverState.hp;
        this.localShip.max_hp = serverState.mhp;
      }

      // 血量同步到船的对象上：损伤火焰（血量低于 50% 着火）按它决定火势。
      if (this.localShip.ship) {
        this.localShip.ship.hp = this.localShip.hp;
        this.localShip.ship.maxHp = this.localShip.max_hp;
      }
    }

    // Interpolate other players
    if (msg.others) {
      this.interpolator.update(msg.others, 0.05);
      this._syncOtherShipMeshes(msg.others);
    }

    // Update projectile visuals
    if (msg.projs) {
      this._updateProjectileVisuals(msg.projs);
    }

    // Update torpedo visuals from server data
    if (msg.torps) {
      this._updateTorpedoVisuals(msg.torps);
    }

    // Update carrier aircraft visuals from server data
    if (msg.airs) {
      this._updateAircraftVisuals(msg.airs);
    }

    // Update battleship ASW strike planes from server data
    if (msg.aswPlanes) {
      this._updateAswPlaneVisuals(msg.aswPlanes);
    }

    // Process events — render a visual explosion at the server-authoritative
    // impact point for every hit (so you see all combat, not just your own),
    // but only play the explosion sound when the local player is involved.
    const hitMarks = [];
    if (msg.evts) {
      const me = String(this._myId ?? '');
      const fx = this._localProjMgr ? this._localProjMgr.fx : null;
      for (const evt of msg.evts) {
        const hasPos = typeof evt.x === 'number' && typeof evt.z === 'number';
        const ex = evt.x;
        const ey = evt.y;
        const ez = evt.z;
        // Depth-charge detonation: always render the big delayed underwater
        // burst (even a clean miss explodes), regardless of whether it hit.
        if (evt.type === 'asw_blast') {
          if (hasPos) fx?.underwaterBlast(ex, ez, 1.5);
          continue;
        }
        // Flak air-burst: a shell that topped out without connecting pops at
        // the apex of its arc — silent black puff (misses make no sound).
        if (evt.type === 'flak_burst') {
          if (hasPos) {
            fx?.explosion(ex, ey ?? 60, ez, 'air', 0.5);
            hitMarks.push({ x: ex, y: ey ?? 60, z: ez });
          }
          continue;
        }
        // Flak detonating on a squadron (air_hit) or shooting one down
        // (air_destroyed): burst at the server-authoritative point. Sound only
        // when the local player is involved (attacker or squadron owner).
        if (evt.type === 'air_hit' || evt.type === 'air_destroyed') {
          const destroyed = evt.type === 'air_destroyed';
          if (hasPos) {
            fx?.explosion(ex, ey ?? 80, ez, 'air', destroyed ? 1.5 : 0.95);
            hitMarks.push({ x: ex, y: ey ?? 80, z: ez });
          }
          const target = String(evt.target ?? '');
          const attacker = String(evt.attacker ?? evt.destroyed_by ?? '');
          if (target === me || attacker === me) {
            this.audio.playExplosion(this._distToLocalShip(ex, ez));
          }
          continue;
        }
        const isHit = evt.type === 'hit';
        const isDestroyed = evt.type === 'entity_destroyed';
        if (!isHit && !isDestroyed) continue;

        // Who dealt this hit/kill. Computed once here and reused by both the
        // feedback block and the local sound block below.
        const attacker = String(evt.attacker ?? evt.destroyed_by ?? '');

        // Track local-player-dealt hits for the floating feedback pop-up:
        // accumulate damage from this player's own hits, and emit a kill event
        // the moment one of this player's targets is destroyed. NPC enemy
        // ("e_...") destructions are attributed to "player" by the server and
        // carry a score; player kills carry destroyed_by = this player's id.
        if (this.onHitFeedback && attacker === me) {
          if (isHit && typeof evt.damage === 'number') {
            this._dmgAccum += evt.damage;
          } else if (isDestroyed) {
            this.onHitFeedback({ type: 'kill', score: evt.score ?? 0 });
          }
        }

        // Hit detection runs server-side, so always trust the provided
        // coordinates. Fall back gracefully if a coordinate is missing
        // (older snapshots / ram events without coords).
        if (hasPos) {
          hitMarks.push({ x: ex, y: ey ?? 2, z: ez });
          if (evt.weapon === 'torpedo') {
            // 水线上的爆炸：火球 + 沿舰体炸开的水柱
            fx?.explosion(ex, 0.6, ez, 'torpedo', 1.3);
          } else if (evt.weapon === 'ram') {
            fx?.explosion(ex, ey ?? 1, ez, 'hull', 0.8);
          } else if (evt.weapon === 'depth_charge') {
            // 水下爆炸的画面已经由同一帧的 asw_blast 事件给出
          } else {
            // 致命的一击本身；随后的殉爆、火灾与沉没由 ship.sink() 安排
            fx?.explosion(ex, ey ?? 2, ez, 'hull', isDestroyed ? 1.6 : 1.3);
          }
        }

        // Sound is local-only to avoid an overwhelming cacophony from
        // distant fights, and attenuates with the impact's distance from the
        // local player's ship so far-away hits read as a muffled rumble.
        const target = String(evt.target ?? '');
        if (target === me || attacker === me) {
          const dist = this._distToLocalShip(ex, ez);
          if (evt.weapon === 'torpedo') {
            this.audio.playTorpedoHit(dist);
          } else {
            this.audio.playExplosion(dist);
          }
        }
      }

      // Flush aggregated damage feedback (≤10 emits/sec). Snapshots arrive at
      // ~20Hz so this naturally batches multi-hit salvos.
      if (this.onHitFeedback && this._dmgAccum > 0) {
        const t = performance.now();
        if (t - this._lastDmgEmit >= 100) {
          this.onHitFeedback({ type: 'damage', amount: Math.round(this._dmgAccum) });
          this._dmgAccum = 0;
          this._lastDmgEmit = t;
        }
      }
    }
    // 这一帧从快照里消失的炮弹：曳光带散掉；落水的按弹道在落点补一朵水柱
    this._resolveVanished(hitMarks);
  }

  // 从这一帧快照里消失的炮弹。它若是在低处、正在下坠时没的，而这一帧的命中
  // 事件又都不在它附近，那就是落水了：按最近两帧的位置估出速度，算出落点与
  // 落水时刻，到点在那儿补一朵水柱（服务器不发落水事件）。
  _resolveVanished(hitMarks) {
    const gone = this._vanished;
    if (!gone.length) return;
    const fx = this._localProjMgr && this._localProjMgr.fx;
    const now = performance.now();
    for (const e of gone) {
      if (!fx) continue;
      fx.tracers.fade(e.trail);
      // 深弹的爆炸由 asw_blast 事件给出；在很高的地方没的（高炮空炸、被击落的
      // 飞机）另有事件
      if (e.weapon === 'depth_charge' || e.y > 40) continue;
      let hit = false;
      for (const m of hitMarks) {
        const dx = m.x - e.x;
        const dy = m.y - e.y;
        const dz = m.z - e.z;
        if (dx * dx + dy * dy + dz * dz < 30 * 30) { hit = true; break; }
      }
      if (hit) continue;
      const dt = e.dt;
      if (!(dt > 0.001)) continue;
      const vy = (e.y - e.py) / dt;
      if (vy > -3) continue;                     // 不在下坠：多半是被什么截住了
      // y + vy·t − ½gt² = 0 的正根
      const t = (vy + Math.sqrt(vy * vy + 2 * 9.8 * Math.max(e.y, 0))) / 9.8;
      if (!(t > 0) || t > 2.5) continue;
      this._pendingSplashes.push({
        at: now + t * 1000,
        x: e.x + ((e.x - e.px) / dt) * t,
        z: e.z + ((e.z - e.pz) / dt) * t,
        power: splashPower(e.weapon, 40),
      });
    }
    gone.length = 0;
  }

  // 服务器权威的炮弹没有经过本机的 fire()：第一次在快照里看到一枚新炮弹时
  // 在炮口补一个炮口效应。快照 50ms 一帧，炮弹已经飞出了炮口几米到十几米
  // （副炮最快）；其他玩家的炮塔在本机并不随瞄准转动，所以按"炮塔耳轴 →
  // 炮弹"的方向把炮口定在炮管长度处。发射者不明（NPC、旧快照）时就放在
  // 炮弹此刻的位置。
  _spawnRemoteMuzzle(p) {
    const mgr = this._localProjMgr;
    if (!mgr || !mgr.muzzle) return;
    const w = p.w || 'shell';
    if (w !== 'shell' && w !== 'secondary' && w !== 'flak') return;
    const owner = this.otherShips[p.owner] && this.otherShips[p.owner].ship;
    const pos = new THREE.Vector3(p.x, p.y, p.z);
    let origin = pos;
    const dir = new THREE.Vector3(0, 0.6, 0.8);
    let power = muzzlePower(w, 40);
    if (owner && w !== 'flak') {
      const mounts = w === 'secondary' ? owner.secondaryTurrets : owner.turrets;
      const pivot = new THREE.Vector3();
      let bestD2 = Infinity;
      let bestT = null;
      for (const t of mounts) {
        t.body.getWorldPosition(pivot);
        const d2 = pivot.distanceToSquared(pos);
        if (d2 < bestD2) { bestD2 = d2; bestT = t; }
      }
      if (bestT && bestD2 < 90 * 90) {
        bestT.body.getWorldPosition(pivot);
        dir.copy(pos).sub(pivot);
        if (dir.lengthSq() > 1e-4) {
          dir.normalize();
          origin = pivot.addScaledVector(dir, bestT.barrelLen);
          power = muzzlePower(w, owner.damage);
        } else {
          origin = pos;
          dir.set(0, 0.6, 0.8);
        }
      } else {
        origin = pos;
      }
    }
    mgr.muzzle.blast(origin, dir, power);
  }

  _updateProjectileVisuals(projs) {
    // Render remote player projectiles from server data. The local player's
    // shells and secondary shells are skipped (predicted by _localProjMgr);
    // weapons WITHOUT local prediction (flak, depth charges, bombs) render the
    // server copy even for the local player, so you can watch your own AA fire.
    const myId = String(this._myId ?? '');
    const mgr = this._localProjMgr;
    const remote = mgr
      ? projs.filter(p => {
          if (String(p.owner) !== myId) return true;
          const w = p.w || 'shell';
          return w !== 'shell' && w !== 'secondary';
        })
      : projs;
    const tracers = mgr ? mgr.fx.tracers : null;
    const now = performance.now();
    const activeIds = new Set();

    // 服务器只给位置：每枚弹只留一条曳光带（所有带画在同一个网格里），
    // 没有单独的弹体网格。
    for (const p of remote) {
      activeIds.add(p.id);
      let entry = this._projectileMeshes.get(p.id);
      if (!entry) {
        entry = {
          trail: null, weapon: p.w || 'shell', owner: String(p.owner) === myId ? 'player' : 'enemy',
          x: p.x, y: p.y, z: p.z, px: p.x, py: p.y, pz: p.z, t: now, dt: 0,
        };
        this._projectileMeshes.set(p.id, entry);
        this._spawnRemoteMuzzle(p);
      }
      // 最近两帧的位置与间隔：弹从快照里消失时用来推算落水点
      entry.px = entry.x; entry.py = entry.y; entry.pz = entry.z;
      entry.x = p.x; entry.y = p.y; entry.z = p.z;
      entry.dt = (now - entry.t) / 1000;
      entry.t = now;
      if (tracers) entry.trail = tracers.feed(entry.trail, entry.weapon, entry.owner, p.x, p.y, p.z);
    }

    // Shells that dropped out of the snapshot: let their tracer fade and (if they
    // fell into the sea) schedule a splash — resolved once this snapshot's hit
    // events are known (_resolveVanished).
    for (const [id, entry] of this._projectileMeshes) {
      if (!activeIds.has(id)) {
        this._projectileMeshes.delete(id);
        this._vanished.push(entry);
      }
    }
  }

  _updateTorpedoVisuals(torps) {
    if (!this._torpedoVisuals) this._torpedoVisuals = {};
    const foam = this.torpedoManager ? this.torpedoManager.fx.foam : null;
    const activeIds = new Set();

    for (const torp of torps) {
      activeIds.add(torp.id);

      if (!this._torpedoVisuals[torp.id]) {
        const mesh = makeTorpedoMesh(String(torp.owner) === String(this._myId ?? '') ? 'player' : 'enemy');
        this.scene.add(mesh);
        this._torpedoVisuals[torp.id] = {
          mesh, marker: mesh.children[1], prevX: torp.x, prevZ: torp.z, wakeAcc: 0,
        };
      }

      const entry = this._torpedoVisuals[torp.id];

      const ownerKey = String(torp.owner);
      const myIdStr = String(this._myId ?? '');
      let isFriendly = ownerKey === myIdStr;
      if (!isFriendly && this._localTeam != null) {
        const otherEntry = this.otherShips[ownerKey];
        const otherTeam = otherEntry?.lastSnap?.team ?? null;
        if (otherTeam != null && otherTeam === this._localTeam) {
          isFriendly = true;
        }
      }
      const targetColor = isFriendly ? 0x00ffff : 0xff0000;
      if (entry.marker.material.color.getHex() !== targetColor) {
        // 标记的材质是共享的：换成对应阵营的那一份，而不是改共享材质的颜色
        entry.marker.material = makeTorpedoMarkerMaterial(isFriendly);
      }

      entry.mesh.position.set(torp.x, -0.5, torp.z);

      // Calculate heading from movement direction
      const dx = torp.x - entry.prevX;
      const dz = torp.z - entry.prevZ;
      const moved = Math.hypot(dx, dz);
      if (moved > 0.01) {
        entry.mesh.rotation.y = Math.atan2(dx, dz);
      }

      // 鱼雷身后的气泡尾迹：沿这两帧之间走过的那一段，每隔几米在水面上冒一点泡沫
      if (foam && moved > 0) {
        entry.wakeAcc += moved;
        let n = 0;
        while (entry.wakeAcc >= 3.5) { entry.wakeAcc -= 3.5; n++; }
        for (let k = 0; k < n; k++) {
          // 第 k 个间隔点在当前位置后面 (wakeAcc + k × 3.5) 米
          const f = (entry.wakeAcc + k * 3.5) / moved;
          foam.spawn(torp.x - dx * f + (Math.random() - 0.5) * 0.8, torp.z - dz * f + (Math.random() - 0.5) * 0.8,
            (Math.random() - 0.5) * 0.5, (Math.random() - 0.5) * 0.5,
            5 + Math.random() * 3, 1.3 + Math.random() * 0.8, 0.55);
        }
      }
      entry.prevX = torp.x;
      entry.prevZ = torp.z;
    }

    // Remove torpedoes no longer in snapshot (safe pattern). 几何与材质是所有
    // 鱼雷共用的，不在这里释放。
    const toRemoveTorps = [];
    for (const id in this._torpedoVisuals) {
      if (!activeIds.has(Number(id))) {
        toRemoveTorps.push(id);
      }
    }
    for (const id of toRemoveTorps) {
      const entry = this._torpedoVisuals[id];
      this.scene.remove(entry.mesh);
      delete this._torpedoVisuals[id];
    }
  }

  _syncOtherShipMeshes(othersSnap) {
    const activeIds = new Set();

    for (const snap of othersSnap) {
      activeIds.add(snap.id);

      if (!this.otherShips[snap.id]) {
        // Create detailed ship model for new player
        const level = snap.lvl || 1;
        const shipClass = snap.shipClass || null;
        const ship = new Ship(this.scene, level, shipClass);
        // 别人的船：烟囱排烟按镜头距离分级（自己的船始终全量）
        ship.fxPlayer = false;
        ship.mesh.position.set(snap.x, 0, snap.z);
        ship.mesh.rotation.y = snap.h;

        // Name label
        const canvas = document.createElement('canvas');
        canvas.width = 256;
        canvas.height = 64;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 24px monospace';
        ctx.textAlign = 'center';
        ctx.fillText(snap.name || snap.id, 128, 40);
        const texture = new THREE.CanvasTexture(canvas);
        const spriteMat = new THREE.SpriteMaterial({ map: texture, transparent: true });
        const sprite = new THREE.Sprite(spriteMat);
        sprite.position.y = 5;
        sprite.scale.set(8, 2, 1);
        ship.mesh.add(sprite);

        this.otherShips[snap.id] = { ship, lastAlive: true, level, shipClass };
      }

      const entry = this.otherShips[snap.id];
      entry.lastSnap = snap;

      // Check for level upgrade
      const newLevel = snap.lvl || 1;
      const newClass = snap.shipClass || null;
      if (newLevel !== entry.level || newClass !== entry.shipClass) {
        entry.ship.upgradeToLevel(newLevel);
        entry.level = newLevel;
        entry.shipClass = newClass;
      }

      if (!snap.alive && entry.lastAlive) {
        entry.ship.sink();
        entry.lastAlive = false;
        continue;
      }

      if (!snap.alive && !entry.lastAlive) continue;

      // Handle respawn: was dead, now alive
      if (snap.alive && !entry.lastAlive) {
        entry.lastAlive = true;
        if (!entry.ship.mesh.visible) {
          entry.ship.mesh.visible = true;
          // Rebuild ship mesh if it was destroyed during sink（旧模型的几何与
          // 材质随 destroy() 一起释放）
          const level = snap.lvl || 1;
          const shipClass = snap.shipClass || null;
          entry.ship.destroy();
          const ship = new Ship(this.scene, level, shipClass);
          ship.fxPlayer = false;
          ship.mesh.position.set(snap.x, 0, snap.z);
          ship.mesh.rotation.y = snap.h;

          // Re-add name label
          const canvas = document.createElement('canvas');
          canvas.width = 256;
          canvas.height = 64;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.font = 'bold 24px monospace';
          ctx.textAlign = 'center';
          ctx.fillText(snap.name || snap.id, 128, 40);
          const texture = new THREE.CanvasTexture(canvas);
          const spriteMat = new THREE.SpriteMaterial({ map: texture, transparent: true });
          const sprite = new THREE.Sprite(spriteMat);
          sprite.position.y = 5;
          sprite.scale.set(8, 2, 1);
          ship.mesh.add(sprite);

          entry.ship = ship;
        }
      }

      if (!snap.alive) continue;

      // Use interpolated position only when enough snapshots exist for interpolation
      if (this.interpolator.isInterpolating(snap.id)) {
        const interp = this.interpolator.getEntity(snap.id);
        entry.ship.mesh.position.set(interp.position.x, 0, interp.position.z);
        entry.ship.mesh.rotation.y = interp.heading;
      } else {
        // Not enough snapshots yet — use raw server position directly
        entry.ship.mesh.position.set(snap.x, 0, snap.z);
        entry.ship.mesh.rotation.y = snap.h;
      }

      // Submarine dive visibility: a fully-submerged ENEMY submarine hides its
      // mesh (and minimap blip, handled in the minimap feed). Teammates (same
      // team) stay visible so friendly subs can be coordinated. FFA (team=null)
      // treats everyone as an enemy.
      const dive = snap.dive || 0;
      const isSubmarine = (snap.shipClass === 'submarine');
      const sameTeam = this._localTeam != null && snap.team === this._localTeam;
      const hidden = isSubmarine && dive >= 1.5 && !sameTeam;
      entry.hidden = hidden;
      if (entry.ship.shipClass === 'submarine') {
        entry.ship.diveDepth = dive;
        entry.ship.mesh.position.y = -dive;
      }
      // Only flip visibility when the ship isn't already hidden by sinking.
      if (!entry.ship.sinking) {
        entry.ship.mesh.visible = !hidden;
      }

      entry.lastAlive = snap.alive;
    }

    // Remove ships no longer in snapshot (safe pattern)
    const toRemoveShips = [];
    for (const id in this.otherShips) {
      if (!activeIds.has(Number(id))) {
        toRemoveShips.push(id);
      }
    }
    for (const id of toRemoveShips) {
      const entry = this.otherShips[id];
      entry.ship.destroy();
      delete this.otherShips[id];
      this.interpolator.removeEntity(id);
    }
  }

  _computeShipLabels() {
    const labels = [];
    if (!this.canvas) return labels;
    const width = this.canvas.clientWidth;
    const height = this.canvas.clientHeight;
    if (!width || !height) return labels;

    const v = this._labelTempVec;
    v.set(0, 0, 0);

    for (const id in this.otherShips) {
      const entry = this.otherShips[id];
      if (!entry.lastSnap) continue;
      const snap = entry.lastSnap;
      if (!snap.alive) continue;
      if (!entry.ship || !entry.ship.mesh || !entry.ship.mesh.visible) continue;

      const labelY = (entry.ship.scopedCameraHeight || 8) + 1.5;
      v.set(snap.x, labelY, snap.z);
      v.project(this.camera);

      if (v.z > 1 || v.z < -1) continue;

      const sx = (v.x + 1) / 2 * width;
      const sy = (1 - v.y) / 2 * height;
      if (sx < -120 || sx > width + 120 || sy < -80 || sy > height + 80) continue;

      const isFriendly = this._localTeam != null && snap.team === this._localTeam;

      labels.push({
        id,
        name: snap.name || String(id),
        hp: snap.hp,
        maxHp: snap.mhp,
        isFriendly,
        x: sx,
        y: sy,
      });
    }
    return labels;
  }

  _loop(time) {
    if (!this.running) return;
    this.animFrameId = requestAnimationFrame(this._loop);

    const dt = Math.min((time - this.lastTime) / 1000, 0.1);
    this.lastTime = time;
    this._fps = updateFpsEMA(this._fps, dt);

    if (this.water) {
      this.water.material.uniforms['time'].value += dt * 0.5;
      this.water.material.uniforms['uCameraPos'].value.copy(this.camera.position);
    }

    // 云的漂移时钟与水波共用同一累计值
    const skyDome = this.scene.userData.skyDome;
    if (skyDome) skyDome.material.uniforms.time.value = this.water.material.uniforms['time'].value;

    if (!this._gameStarted || !this.localShip) {
      if (this.onShipLabelsUpdate) this.onShipLabelsUpdate([]);
      this.renderer.render(this.scene, this.camera);
      return;
    }

    // Local prediction
    if (this.localShip.alive) {
      // In squadron view the player's W/S are altitude controls for the
      // aircraft, not throttle for the ship. updateMotionKeys would clobber
      // them from the ship's gear/speed, so skip it while flying.
      if (this.playerView !== 'squadron') {
        this.controls.updateMotionKeys(this.localShip.speed, this.localShip.max_speed);
      }
      const keys = this.controls.keys;

      // Apply controls locally for immediate feedback
      // Speed-dependent acceleration: faster at low speed, slower at high speed
      const speedRatio = Math.abs(this.localShip.speed) / this.localShip.max_speed;
      const ACCEL = (this.localShip.max_speed / 15) * (1.5 - speedRatio);
      const DECEL_FRICTION = 0.98;
      if (keys.w) this.localShip.speed += ACCEL * dt;
      if (keys.s) this.localShip.speed -= ACCEL * dt;
      if (!keys.w && !keys.s) {
        this.localShip.speed *= DECEL_FRICTION;
        if (Math.abs(this.localShip.speed) < 0.1) this.localShip.speed = 0;
      }
      this.localShip.speed = Math.max(-this.localShip.max_speed * 0.3, Math.min(this.localShip.max_speed, this.localShip.speed));

      if (Math.abs(this.localShip.speed) > 0.5) {
        const turnRate = this.localShip.speed / this.localShip.turn_radius;
        if (keys.a) this.localShip.heading += turnRate * dt;
        if (keys.d) this.localShip.heading -= turnRate * dt;
      }

      // Drift: velocityHeading chases heading
      if (typeof this.localShip.velocityHeading !== 'number') {
        this.localShip.velocityHeading = this.localShip.heading;
      }
      this._applyLocalDrift(dt);

      this.localShip.pos_x += Math.sin(this.localShip.velocityHeading) * this.localShip.speed * dt;
      this.localShip.pos_z += Math.cos(this.localShip.velocityHeading) * this.localShip.speed * dt;

      this.localShip.pos_x = Math.max(-5000, Math.min(5000, this.localShip.pos_x));
      this.localShip.pos_z = Math.max(-5000, Math.min(5000, this.localShip.pos_z));

      // Send input to server
      this.inputSender.update(keys, this.controls.orbitYaw, this.controls.orbitPitch);
      this.inputSender.sendInput();

      // Process skill activations
      const skillActs = this.controls.consumeSkillActivations();
      for (const name of skillActs) {
        this.inputSender.sendSkill(name);
        // Client-side prediction: shorten existing turret cooldowns on rapid_fire
        if (name === 'rapid_fire' && this.localShip.ship) {
          for (const t of this.localShip.ship.turrets) {
            if (t.cooldown > 0) t.cooldown *= 0.7;
          }
        }
      }

      // Submarine dive toggle: send to server + local prediction.
      if (this.controls.consumeDiveToggle()) {
        this.inputSender.sendDive();
        if (this.localShip.ship) this.localShip.ship.toggleDive();
      }

      // Carrier squadron control. The server is authoritative for squadron
      // position + ammo/cooldown; we only stream inputs + spawn a local visual
      // squadron so the player can see/fly it without waiting for the round-trip.
      if (this.controls.consumeViewToggle()) {
        // T = return to ship (or launch with current group).
        this.inputSender.sendToggleView();
        this._toggleCarrierViewLocal(this.ordinanceType);
      }
      // Dedicated air-group buttons (5/6): launch if steering, else switch group.
      const launchGroup = this.controls.consumeSquadronLaunch();
      if (launchGroup) {
        // Always tell the server: it launches if steering, or just re-arms the
        // group if already flying. Mirrored locally below.
        this.inputSender.sendLaunch(launchGroup);
        if (this.playerView !== 'squadron') {
          this._toggleCarrierViewLocal(launchGroup);
        } else if (this.ordinanceType !== launchGroup) {
          // Already flying: switching group means rebuilding the local typed
          // Squadron so its guide/drop match (server's single squadron carries
          // both pools; we just mirror the active type's visuals).
          this.ordinanceType = launchGroup;
          this._toggleCarrierViewLocal(launchGroup);
        }
      }
      // Tab: switch the active air group (torpedo <-> bomber). Mirrors the solo
      // flow: tell the server (launch_squadron with the other group) and rebuild
      // the local Squadron to that type.
      if (this.controls.consumeSquadronSwitch() && this.playerView === 'squadron') {
        const other = this.ordinanceType === 'bomber' ? 'torpedo' : 'bomber';
        this.inputSender.sendLaunch(other);
        this.ordinanceType = other;
        this._toggleCarrierViewLocal(other);
      }
      // Auto-pilot toggle (Y). Server-authoritative, but we mirror locally so
      // the player sees the squadron fly itself without waiting for the snapshot.
      if (this.controls.consumeAutoPilotToggle() && this.localShip.shipClass === 'carrier') {
        if (!this.squadron) this._toggleCarrierViewLocal(this.ordinanceType);
        if (this.squadron) {
          this.squadron.autoPilot = !this.squadron.autoPilot;
          this.squadron._autoTarget = null;
        }
        this.inputSender.sendAutoPilotToggle();
      }
      // Squadron update. In multiplayer the server is authoritative for position
      // and (when auto-pilot is on) the AI. We only feed the local Squadron for
      // manual flight feel + aim guides + re-arm prediction; the snapshot each
      // tick re-syncs position/ammo. Under auto-pilot we feed empty keys so the
      // local Squadron doesn't fight the server's steering, and we DON'T emit
      // local drops — the server's own AI releases them (authoritative).
      if (this.squadron) {
        const enemyList = [];
        for (const id in this.otherShips) {
          const e = this.otherShips[id];
          if (e.lastAlive && e.ship && e.ship.mesh && !e.hidden) enemyList.push(e.ship);
        }
        const squadCtx = {
          carrierPos: { x: this.localShip.pos_x, z: this.localShip.pos_z },
          enemies: enemyList,
          terrain: this.terrain,
        };
        const inView = this.playerView === 'squadron';
        const manualKeys = this.squadron.autoPilot
          ? { w: false, a: false, s: false, d: false }
          : (inView ? this.controls.keys : { w: false, a: false, s: false, d: false });
        this.squadron.update(dt, manualKeys, squadCtx);
        // Crashed (terrain/water impact) -> fall back to ship view so the camera
        // doesn't chase a dead aircraft. Player can re-launch for a fresh one.
        if (inView && !this.squadron.alive) {
          this.playerView = 'ship';
          this.controls.viewMode = 'ship';
        }
        if (this.playerView === 'squadron') {
          this.squadron.updateGuides(true);
          if (this.controls.consumeFire()) {
            this.inputSender.sendDrop(this.ordinanceType);
          }
        } else {
          this.squadron.updateGuides(false);
        }
      }

      this.audio.updateEngineBySpeed(this.localShip.speed, this.localShip.max_speed);
    } else {
      this.audio.updateEngineBySpeed(0, this.localShip.max_speed || 1);
    }

    // Update local ship mesh
    const own = this.localShip.ship;
    if (own) {
      if (this.localShip.alive) {
        const diveY = own.shipClass === 'submarine' ? -own.diveDepth : 0;
        own.mesh.position.set(this.localShip.pos_x, diveY, this.localShip.pos_z);
        own.mesh.rotation.y = this.localShip.heading;
        own.heading = this.localShip.heading;
        own.velocityHeading = this.localShip.velocityHeading;
        own.speed = this.localShip.speed;
        own.position.set(this.localShip.pos_x, 0, this.localShip.pos_z);
        own.tickWake(dt);
      } else {
        // 被击沉了：殉爆、起火、带着姿态沉下去（这条路径上不经过 ship.update()）
        own.updateSinking(dt);
      }
      // 烟囱排烟、损伤火焰（或沉没特效）
      own.tickFx(dt);
    }

    // 其他舰船的水花与排烟：位置就是刚画在 mesh 上的插值位置，航速与运动方向取
    // 最近一次服务器快照。没有尾迹的话，远处的船看起来像贴着水面滑行。
    for (const id in this.otherShips) {
      const entry = this.otherShips[id];
      const os = entry.ship;
      const snap = entry.lastSnap;
      if (!os || !snap) continue;
      if (!snap.alive) {
        // 沉没中：推进姿态与特效
        os.updateSinking(dt);
        os.tickFx(dt);
        continue;
      }
      os.position.set(os.mesh.position.x, 0, os.mesh.position.z);
      os.heading = os.mesh.rotation.y;
      os.velocityHeading = typeof snap.vh === 'number' ? snap.vh : os.heading;
      os.speed = snap.spd || 0;
      os.diveTransition = os.shipClass === 'submarine' ? Math.min(1, os.diveDepth / SUBMARINE.diveDepth) : 0;
      os.tickWake(dt);
      os.tickFx(dt);
    }

    // 远处炮弹的落水：推算出的落点到了时刻，就在那儿补一朵水柱
    const pending = this._pendingSplashes;
    if (pending.length) {
      const fx = this._localProjMgr && this._localProjMgr.fx;
      const now = performance.now();
      for (let i = pending.length - 1; i >= 0; i--) {
        if (pending[i].at <= now) {
          if (fx) fx.splash(pending[i].x, pending[i].z, pending[i].power);
          pending.splice(i, 1);
        }
      }
    }

    // Turret aiming & cooldown
    let currentAimYaw = 0;
    if (this.localShip.ship && this.localShip.ship.turrets.length > 0) {
      const aimTarget = this._findAimTarget();
      this._lastAimTarget = aimTarget;
      // Each turret aims at the aim point along its own line (no more parallel
      // fire). currentAimYaw is the ship-centred yaw used for the fire-arc check.
      currentAimYaw = aimTurretsAtPoint(this.localShip.ship, aimTarget, dt) ?? 0;
      for (const t of this.localShip.ship.turrets) {
        if (t.cooldown > 0) t.cooldown -= dt;
      }

      // Secondary battery: trains only while selected; local cooldowns gate the
      // predicted salvo (server cooldowns are authoritative for damage).
      let secondaryAimYaw = 0;
      if (this.localShip.ship.secondaryTurrets.length > 0) {
        for (const t of this.localShip.ship.secondaryTurrets) {
          if (t.cooldown > 0) t.cooldown = Math.max(0, t.cooldown - dt);
        }
        if (this.controls.weaponMode === 'secondary') {
          secondaryAimYaw = aimTurretList(
            this.localShip.ship.secondaryTurrets, this.localShip.ship.mesh, this.localShip.heading,
            aimTarget, dt, SECONDARY.muzzleSpeed, SECONDARY.drag, Math.PI * 1.5,
          ) ?? 0;
        }
      }

      // AA mounts: visual training on the nearest hostile squadron (server
      // fires the actual flak). Snapshot airs drive the target positions.
      this._updateAaVisualAim(dt);

      // Fire handling — server-authoritative: only consume when turrets
      // actually fire. Secondary mode uses the side battery instead.
      if (this.localShip.alive && this.controls.wantsFire && !this.localShip.ship.fullySubmerged) {
        if (this.controls.weaponMode === 'secondary' && this.localShip.ship.secondaryTurrets.length > 0) {
          const ready = this.localShip.ship.secondaryTurrets.some(
            t => t.cooldown <= 0 && turretCanAim(t, secondaryAimYaw),
          );
          if (ready) {
            this._fireSecondaries(aimTarget, secondaryAimYaw);
            this.controls.consumeFire();
          }
        } else if (this.controls.weaponMode === 'asw') {
          // Depth charges (深水炸弹): server-authoritative drop/air-strike.
          // Gated by the local cooldown mirror; consumed so a held click
          // doesn't spam the server between frames.
          if (this._aswCooldown <= 0) {
            this._fireDepthCharges(aimTarget);
            this.controls.consumeFire();
          }
        } else {
          const isTorpedo = this.controls.weaponMode === 'torpedo' && this.localShip.ship.torpedoTubes.length > 0;
          if (isTorpedo) {
            // Torpedoes: send fire to server, don't consume wantsFire (server-authoritative)
            this._fireTorpedoes();
            this.controls.consumeFire();
          } else {
            // Guns: only consume wantsFire if turrets actually fire
            const ship = this.localShip.ship;
            const canFireNow = ship.turrets.some(t => t.cooldown <= 0 && turretCanAim(t, currentAimYaw));
            if (canFireNow) {
              this._fireGuns(currentAimYaw);
              this.controls.consumeFire();
            }
            // If can't fire yet (turret rotating or on cooldown), DON'T consume — keep wantsFire for next frame
          }
        }
      }
    }

    // Update torpedo cooldowns
    this._updateTorpedoCooldowns(dt);
    // Local mirror of the server's ASW release cooldown (display gating only).
    if (this._aswCooldown > 0) this._aswCooldown = Math.max(0, this._aswCooldown - dt);

    // Torpedo aim fan
    if (this.torpedoManager && this.localShip.ship) {
      const isTorpedoMode = this.controls.weaponMode === 'torpedo';
      const aimYaw = this.controls.scoped
        ? this.controls.scopedWorldYaw
        : this.localShip.heading + this.controls.orbitYaw;
      const tier = this.controls.torpedoTier;
      const stats = TORPEDO_TIERS[tier];
      this.torpedoManager.updateAimFan(
        isTorpedoMode && this.localShip.alive,
        new THREE.Vector3(this.localShip.pos_x, 0, this.localShip.pos_z),
        aimYaw,
        this.localShip.ship.torpedoTubes.length,
        this.controls.torpedoSpread,
        stats ? stats.range : 400
      );
    }

    // Depth-charge aim indicator — close-range fan band (DD/CA) or target
    // rectangle for the battleship air strike.
    this._updateAswIndicator();

    // Update torpedo visuals (trails, fan arcs)
    if (this.torpedoManager) {
      this.torpedoManager.update(dt, null, []);
    }

    // Update local projectile visuals
    if (this._localProjMgr) {
      this._localProjMgr.update(dt, null, []);
    }

    // Camera follow
    const scoped = this.controls.scoped;

    // Squadron (carrier aircraft) view: high trailing chase cam behind the
    // local visual squadron, with free-look (mouse orbits the view, plane
    // position locks to its heading). Mirrors the solo engine's handling.
    if (this.playerView === 'squadron' && this.squadron) {
      const subj = this.squadron;
      const headingYaw = subj.cameraHeading;
      const camDist = 35;
      const camHeight = 25;
      const targetCamPos = new THREE.Vector3(
        subj.position.x - Math.sin(headingYaw) * camDist,
        subj.position.y + camHeight,
        subj.position.z - Math.cos(headingYaw) * camDist
      );
      this.camera.position.lerp(targetCamPos, 0.12);
      const targetFov = this.controls.normalFov || FOV_NORMAL;
      this._currentFov += (targetFov - this._currentFov) * 0.12;
      this.camera.fov = this._currentFov;
      this.camera.updateProjectionMatrix();
      if (this.onScopeChange) this.onScopeChange(false);
      const freeYaw = headingYaw + this.controls.orbitYaw;
      const pitch = Math.max(-1.2, Math.min(0.4, this.controls.orbitPitch));
      const lookDir = new THREE.Vector3(
        Math.sin(freeYaw) * Math.cos(pitch),
        Math.sin(pitch),
        Math.cos(freeYaw) * Math.cos(pitch)
      );
      this.camera.lookAt(this.camera.position.clone().add(lookDir.multiplyScalar(1000)));
      // Keep the water shader's camera-pos uniform fresh.
      if (this.water && this.water.material && this.water.material.uniforms) {
        this.water.material.uniforms['uCameraPos'].value.copy(this.camera.position);
      }
    } else {
    // 进入开镜的边沿：把当前世界朝向锚定为绝对方向，之后船身转向
    // 不再带动瞄准镜；只有鼠标移动会改 scopedWorldYaw。
    if (scoped && !this.controls._wasScoped) {
      this.controls.scopedWorldYaw = this.localShip.heading + this.controls.orbitYaw;
    }
    this.controls._wasScoped = scoped;
    const worldYaw = scoped
      ? this.controls.scopedWorldYaw
      : this.localShip.heading + this.controls.orbitYaw;
    const shipScale = this.localShip.ship ? this.localShip.ship.shipLength / 10 : 1;
    let targetCamPos;
    const hOff = this.controls.heightOffset || 0;
    if (scoped) {
      const scopedH = (this.localShip.ship?.scopedCameraHeight || CAM_HEIGHT_SCOPED) + hOff;
      targetCamPos = new THREE.Vector3(
        this.localShip.pos_x,
        scopedH,
        this.localShip.pos_z
      );
    } else {
      const camDist = CAM_DIST + shipScale * 5;
      const camHeight = CAM_HEIGHT + shipScale * 3 + hOff;
      targetCamPos = new THREE.Vector3(
        this.localShip.pos_x - Math.sin(worldYaw) * camDist,
        camHeight,
        this.localShip.pos_z - Math.cos(worldYaw) * camDist
      );
    }
    const camLerp = scoped ? 0.15 : 0.12;
    this.camera.position.lerp(targetCamPos, camLerp);

    const zoom = this.controls.zoomLevel || 1.0;
    const targetFov = scoped ? FOV_SCOPED / zoom : (this.controls.normalFov || FOV_NORMAL);
    this._currentFov += (targetFov - this._currentFov) * (scoped ? 0.18 : 0.12);
    this.camera.fov = this._currentFov;
    this.camera.updateProjectionMatrix();

    if (this.onScopeChange) {
      this.onScopeChange(scoped);
    }

    const pitch = this.controls.orbitPitch;
    const lookDir = new THREE.Vector3(
      Math.sin(worldYaw) * Math.cos(pitch),
      Math.sin(pitch),
      Math.cos(worldYaw) * Math.cos(pitch)
    );
    this.camera.lookAt(this.camera.position.clone().add(lookDir.multiplyScalar(1000)));
    } // end ship-view camera

    // HUD update
    if (this.onHudUpdate && this.localShip.ship) {
      const ship = this.localShip.ship;
      const aswFit = getClassAsw(this.localShip.shipClass);
      const aswTierCfg = aswFit ? getAswTier(aswFit.tier) : null;
      this.onHudUpdate({
        fps: Math.round(this._fps),
        hp: this.localShip.hp,
        maxHp: this.localShip.max_hp,
        speed: Math.abs(this.localShip.speed * 3.6),
        ping: this._ping,
        packetLoss: this.inputSender.getPacketLoss(),
        level: this.localShip.level,
        shipClass: this.localShip.shipClass,
        respawns: this._myRespawns,
        turrets: ship.turrets.map(t => ({
          cooldown: t.cooldown,
          maxCooldown: ship.fireCooldown,
          isFront: t.isFront,
        })),
        secondaryTurrets: ship.secondaryTurrets.map(t => ({
          cooldown: t.cooldown,
          maxCooldown: SECONDARY.cooldown,
        })),
        hasSecondary: ship.secondaryTurrets.length > 0,
        weaponMode: this.controls.weaponMode,
        torpedoTier: this.controls.torpedoTier,
        torpedoSpread: this.controls.torpedoSpread,
        torpedoTubes: ship.torpedoTubes.map((tube, i) => ({
          index: i,
          cooldown: this._torpedoCooldowns[i] || 0,
          side: tube.side,
          ready: (this._torpedoCooldowns[i] || 0) <= 0,
        })),
        torpedoMaxCooldown: this._getTorpedoCooldown(),
        availableTorpedoTiers: this.controls.availableTorpedoTiers,
        gear: this.controls.gear,
        skills: this.localShip.skl,
        squadron: this._squadronHud(),
        hasAsw: !!aswTierCfg,
        aswAir: !!(aswFit && aswFit.air),
        aswCooldown: this._aswCooldown,
        aswMaxCooldown: aswTierCfg ? aswTierCfg.cooldown : 0,
        // Submarine dive state for the weapon-bar slot (B key indicator).
        dive: this.localShip.shipClass === 'submarine' && ship ? {
          target: !!ship.submerged,          // server-authoritative target state
          transition: ship.diveTransition || 0,
        } : null,
      });
    }

    // Minimap update
    if (this.onMinimapUpdate && this.localShip.ship) {
      const otherEntities = [];
      for (const id in this.otherShips) {
        const entry = this.otherShips[id];
        // Skip fully-submerged enemy submarines (hidden from this player).
        if (entry.lastAlive && entry.ship.mesh && !entry.hidden) {
          otherEntities.push({
            mesh: entry.ship.mesh,
            heading: entry.ship.mesh.rotation.y,
            type: 'ship',
            alive: true,
          });
        }
      }
      // Minimap centre follows the squadron while flying; otherwise the ship.
      const inSquad = this.playerView === 'squadron' && this.squadron && this.squadron.alive;
      this.onMinimapUpdate({
        playerPos: inSquad
          ? { x: this.squadron.position.x, z: this.squadron.position.z }
          : { x: this.localShip.pos_x, z: this.localShip.pos_z },
        playerHeading: inSquad ? this.squadron.heading : this.localShip.heading,
        followPos: inSquad ? { x: this.localShip.pos_x, z: this.localShip.pos_z } : null,
        enemies: otherEntities,
        terrainImage: this._minimapTerrain,
      });
    }

    // Ship labels (HP bar + name) — HTML overlay positions
    if (this.onShipLabelsUpdate) {
      this.camera.updateMatrixWorld();
      this.onShipLabelsUpdate(this._computeShipLabels());
    }

    this.renderer.render(this.scene, this.camera);
  }

  _fireGuns(aimYaw) {
    if (!this.localShip.ship) return;
    const ship = this.localShip.ship;
    const aimTarget = this._findAimTarget();
    let anyFired = false;

    const skl = this.localShip.skl || {};
    const precisionActive = (skl.ps && skl.ps.a > 0) || false;
    const rapidFireActive = (skl.rf && skl.rf.a > 0) || false;
    const spreadMult = precisionActive ? 0.7 : 1.0;
    const cdMult = rapidFireActive ? 0.7 : 1.0;
    const barrels = ship.barrels || 1;
    const muzzleSpeed = getMuzzleSpeed(this.localShip.shipClass);
    const cannonDrag = getCannonDrag(this.localShip.shipClass);

    for (const turret of ship.turrets) {
      if (turret.cooldown <= 0 && turretCanAim(turret, aimYaw)) {
        if (this._localProjMgr) {
          // Per-barrel muzzle positions: each barrel fires from its own point
          // (mirrors server + single-player engine behaviour).
          for (let b = 0; b < barrels; b++) {
            // getTurretFireData folds in the superfiring step height via
            // barrelPivot.localToWorld, so elevated turrets fire from their
            // raised muzzle (mirrors server's muzzle_y = origin_y + y_step).
            // The direction comes from the turret's own converged aim
            // (currentYaw/currentPitch set by aimTurretsAtPoint), so a salvo
            // converges on the target instead of every shell flying parallel.
            const { origin, direction } = getTurretFireData(turret, this.localShip.heading, b);
            const tdx = aimTarget.x - origin.x;
            const tdz = aimTarget.z - origin.z;
            const tdist = Math.sqrt(tdx * tdx + tdz * tdz);
            const dir = applyCannonSpread(direction, tdist, this.localShip.shipClass, spreadMult);
            this._localProjMgr.fire(origin, dir, ship.damage, 'player', muzzleSpeed, cannonDrag);
          }
        }
        turret.cooldown = ship.fireCooldown * cdMult;
        anyFired = true;
      }
    }
    if (anyFired) {
      this.inputSender.sendFire({ x: aimTarget.x, y: aimTarget.y, z: aimTarget.z });
      this.audio.playFire(this.localShip.shipClass);
    }
  }

  // Predicted secondary-battery salvo (Q-switched side turrets). Mirrors
  // _fireGuns: local prediction shells + one server fire message with
  // mode='secondary' so the authoritative server fires from the same mounts.
  _fireSecondaries(aimTarget, secondaryAimYaw) {
    if (!this.localShip.ship) return;
    const ship = this.localShip.ship;
    let anyFired = false;

    const skl = this.localShip.skl || {};
    const precisionActive = (skl.ps && skl.ps.a > 0) || false;
    const rapidFireActive = (skl.rf && skl.rf.a > 0) || false;
    const spreadMult = precisionActive ? 0.7 : 1.0;
    const cdMult = rapidFireActive ? 0.7 : 1.0;
    const barrels = ship.secondaryTurrets[0].barrels.length;

    for (const turret of ship.secondaryTurrets) {
      if (turret.cooldown <= 0 && turretCanAim(turret, secondaryAimYaw)) {
        if (this._localProjMgr) {
          for (let b = 0; b < barrels; b++) {
            const { origin, direction } = getTurretFireData(turret, this.localShip.heading, b);
            const tdx = aimTarget.x - origin.x;
            const tdz = aimTarget.z - origin.z;
            const tdist = Math.sqrt(tdx * tdx + tdz * tdz);
            const dir = applyCannonSpread(direction, tdist, this.localShip.shipClass, spreadMult);
            this._localProjMgr.fire(origin, dir, SECONDARY.damage, 'player', SECONDARY.muzzleSpeed, SECONDARY.drag, 'secondary');
          }
        }
        turret.cooldown = SECONDARY.cooldown * cdMult;
        anyFired = true;
      }
    }
    if (anyFired) {
      this.inputSender.sendFire({ x: aimTarget.x, y: aimTarget.y, z: aimTarget.z, mode: 'secondary' });
      this.audio.playFire(this.localShip.shipClass);
    }
  }

  // Visual-only AA training in multiplayer: the server fires the flak, the
  // local mounts just track the nearest hostile squadron from the snapshot so
  // the barrels point where the shells come from. Team mode simplification:
  // anything not owned by me is treated as hostile for the visual pass.
  _updateAaVisualAim(dt) {
    const ship = this.localShip?.ship;
    if (!ship || !ship.aaMounts || ship.aaMounts.length === 0) return;
    let best = null, bestD2 = Infinity;
    for (const id in this._airVisuals) {
      const e = this._airVisuals[id];
      if (!e || !e.mesh) continue;
      if (e.owner === this._myId) continue;
      const p = e.mesh.position;
      const dx = p.x - this.localShip.pos_x;
      const dz = p.z - this.localShip.pos_z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; best = p; }
    }
    if (!best) return;
    for (const m of ship.aaMounts) {
      if (m.cooldown > 0) m.cooldown = Math.max(0, m.cooldown - dt);
      aimAaMountAtPoint(m, this.localShip.heading, best, dt);
    }
  }

  _fireTorpedoes() {
    if (!this.localShip.ship) return;
    const ship = this.localShip.ship;
    const readyTubes = [];
    for (let i = 0; i < ship.torpedoTubes.length; i++) {
      if ((this._torpedoCooldowns[i] || 0) <= 0) readyTubes.push(i);
    }
    if (readyTubes.length === 0) return;

    const heading = this.controls.scoped
      ? this.controls.scopedWorldYaw
      : this.localShip.heading + this.controls.orbitYaw;
    const tier = this.controls.torpedoTier;
    const spread = this.controls.torpedoSpread;

    // Send to server — torpedoes are server-authoritative
    this.inputSender.sendTorpedo(heading, tier, spread);

    // Set local cooldowns to prevent spam (server will create the actual torpedoes)
    const cd = this._getTorpedoCooldown();
    for (const idx of readyTubes) {
      this._torpedoCooldowns[idx] = cd;
    }
    this.audio.playTorpedoLaunch();
  }

  // Depth-charge (深水炸弹) release — server-authoritative. The aim point is
  // pre-clamped to the class band so the local indicator matches where the
  // server will actually drop / strike (the server clamps again anyway).
  // Destroyer/cruiser: close-range hull drop. Battleship: air strike (the
  // server flies the plane and scatters the charges itself).
  _fireDepthCharges(aimTarget) {
    const fit = getClassAsw(this.localShip.shipClass);
    const tierCfg = fit ? getAswTier(fit.tier) : null;
    if (!fit || !tierCfg || !aimTarget) return;
    const clamped = clampAswAim(
      { x: this.localShip.pos_x, z: this.localShip.pos_z }, aimTarget, fit,
    );
    this.inputSender.sendAswFire(clamped);
    this._aswCooldown = tierCfg.cooldown;
    this.audio.playFire(this.localShip.shipClass);
  }

  // Refresh the depth-charge aim indicator from the crosshair aim point.
  _updateAswIndicator() {
    if (!this.aswIndicator || !this.localShip) return;
    const fit = getClassAsw(this.localShip.shipClass);
    const tierCfg = fit ? getAswTier(fit.tier) : null;
    const active = this.controls.weaponMode === 'asw' && this.localShip.alive
      && fit && tierCfg && this.playerView === 'ship' && this._lastAimTarget;
    if (!active) {
      this.aswIndicator.update(false, null, null, null, null, null, null);
      return;
    }
    const shipPos = { x: this.localShip.pos_x, z: this.localShip.pos_z };
    const aim = { x: this._lastAimTarget.x, z: this._lastAimTarget.z };
    this.aswIndicator.update(
      true, fit.air ? 'air' : 'drop', shipPos, aim,
      clampAswAim(shipPos, aim, fit), fit, tierCfg,
    );
  }

  // Render server-flown battleship ASW strike planes from the snapshot
  // (`aswPlanes`: id/owner/x/z/h/alt). Mirrors _updateAircraftVisuals.
  _updateAswPlaneVisuals(planes) {
    if (!planes || !this.scene) return;
    const activeIds = new Set();
    for (const p of planes) {
      activeIds.add(p.id);
      let entry = this._aswPlanes.get(p.id);
      if (!entry) {
        const mesh = makeAswPlaneMesh(String(p.owner) === String(this._myId) ? 0x66ccff : 0xffa940);
        this.scene.add(mesh);
        entry = { mesh };
        this._aswPlanes.set(p.id, entry);
      }
      entry.mesh.position.set(p.x, p.alt ?? 80, p.z);
      entry.mesh.rotation.y = p.h ?? 0;
    }
    for (const [id, entry] of this._aswPlanes) {
      if (!activeIds.has(id)) {
        this.scene.remove(entry.mesh);
        entry.mesh.traverse(child => {
          if (child.geometry) child.geometry.dispose();
          if (child.material) child.material.dispose();
        });
        this._aswPlanes.delete(id);
      }
    }
  }

  _updateTorpedoCooldowns(dt) {
    for (let i = 0; i < this._torpedoCooldowns.length; i++) {
      if (this._torpedoCooldowns[i] > 0) {
        this._torpedoCooldowns[i] -= dt;
      }
    }
  }

  _getTorpedoCooldown() {
    const tier = this.controls.torpedoTier;
    const base = { 1: 8, 2: 8, 3: 8 };
    const levelsAbove4 = Math.max(0, (this.localShip?.level || 1) - 4);
    return (base[tier] || 8) * Math.pow(0.95, levelsAbove4);
  }

  // Carrier air-group HUD block. Reads authoritative ammo/cd from the server
  // snapshot when available; falls back to the local squadron's mirrored values.
  _squadronHud() {
    const level = this.localShip ? this.localShip.level : 4;
    const cfg = getAirGroupConfig(level);
    const snap = this._localSquadronSnap;
    const sq = this.squadron;
    const isCarrier = this.localShip && this.localShip.shipClass === 'carrier';
    // Prefer server snapshot values; fall back to local squadron (post-mirror)
    // so the HUD still reads correctly between snapshots. The server's single
    // squadron carries BOTH ammo pools; the local typed Squadron only mirrors
    // its own type's pool, so for the non-active type we use the snapshot.
    const tAmmo = snap ? snap.tord : (sq && sq.type === 'torpedo' ? sq.ammo : 0);
    const tCd = snap ? snap.torcd : (sq && sq.type === 'torpedo' ? sq.cd : 0);
    const bAmmo = snap ? snap.bomd : (sq && sq.type === 'bomber' ? sq.ammo : 0);
    const bCd = snap ? snap.bomcd : (sq && sq.type === 'bomber' ? sq.cd : 0);
    const autoPilot = snap ? (snap.ap === 1) : (sq ? !!sq.autoPilot : false);
    const autoPhase = snap ? (snap.phase || 'idle') : (sq ? (sq._autoPhase || 'idle') : 'idle');
    // Rearming flag: squadron within rearmRange of the carrier.
    let rearming = false;
    if (sq && this.localShip) {
      const dx = sq.position.x - this.localShip.pos_x;
      const dz = sq.position.z - this.localShip.pos_z;
      rearming = dx * dx + dz * dz <= CARRIER.rearmRange * CARRIER.rearmRange;
    }
    return {
      carrier: isCarrier,
      view: this.playerView,
      activeType: this.ordinanceType,
      airborne: this.playerView === 'squadron' && !!sq && sq.alive,
      autoPilot,
      autoPhase,
      rearming,
      hp: sq ? sq.hp : CARRIER.aircraftHp,
      maxHp: sq ? sq.maxHp : CARRIER.aircraftHp,
      altitude: sq ? sq.altitude : CARRIER.aircraftAltitude,
      maxAlt: CARRIER.aircraftMaxAlt, minAlt: CARRIER.aircraftCrashAlt,
      torpedo: { ammo: tAmmo, maxAmmo: cfg.torpedo.ammo, cd: tCd, maxCd: cfg.torpedo.cd, salvo: cfg.torpedo.salvo, autoPilot, autoPhase },
      bomber: { ammo: bAmmo, maxAmmo: cfg.bomber.ammo, cd: bCd, maxCd: cfg.bomber.cd, salvo: cfg.bomber.salvo, autoPilot, autoPhase },
    };
  }

  _applyLocalDrift(dt) {
    const ls = this.localShip;
    const driftCfg = getDriftConfig(ls.shipClass);
    let diff = ls.heading - ls.velocityHeading;
    while (diff > Math.PI) diff -= 2 * Math.PI;
    while (diff < -Math.PI) diff += 2 * Math.PI;

    const speedRatio = Math.abs(ls.speed) <= 0.5 ? 0 : Math.abs(ls.speed) / ls.max_speed;
    const recovery = driftCfg.recovery_base * (1 - speedRatio * (1 - driftCfg.speed_factor));
    const maxStep = recovery * dt;

    if (Math.abs(diff) <= maxStep) {
      ls.velocityHeading = ls.heading;
    } else {
      ls.velocityHeading += Math.sign(diff) * maxStep;
    }

    let finalDiff = ls.heading - ls.velocityHeading;
    while (finalDiff > Math.PI) finalDiff -= 2 * Math.PI;
    while (finalDiff < -Math.PI) finalDiff += 2 * Math.PI;
    if (Math.abs(finalDiff) > driftCfg.max_angle) {
      ls.velocityHeading = ls.heading - Math.sign(finalDiff) * driftCfg.max_angle;
    }
  }

  _cleanupGame() {
    if (this.audio) this.audio.stopAll();
    // Reset damage-feedback accumulator so a stale snapshot can't emit after
    // the round ends.
    this._dmgAccum = 0;
    this._lastDmgEmit = 0;
    // Reset carrier view/squadron state so a new round starts in ship view.
    this.playerView = 'ship';
    this.ordinanceType = 'torpedo';
    this.squadron = null;
    this._localSquadronSnap = null;
    if (this.controls) this.controls.viewMode = 'ship';
    if (this.terrain) {
      this.terrain.destroy?.();
      this.terrain = null;
    }
    if (this.water) {
      this.scene.remove(this.water);
      if (this.water.geometry) this.water.geometry.dispose();
      if (this.water.material) this.water.material.dispose();
      this.water = null;
    }
    if (this._localProjMgr) {
      this._localProjMgr.destroy();
      this._localProjMgr = null;
    }
    if (this.torpedoManager) {
      this.torpedoManager.destroy();
      this.torpedoManager = null;
    }
    if (this.localShip && this.localShip.ship) {
      this.localShip.ship.destroy();
      this.localShip = null;
    }
    for (const id in this.otherShips) this.otherShips[id].ship.destroy();
    this.otherShips = {};
    this.interpolator.clear();
    // 远程炮弹只剩曳光带，鱼雷的几何与材质是共用的：都不需要逐个释放。
    this._projectileMeshes.clear();
    this._vanished.length = 0;
    this._pendingSplashes.length = 0;
    if (this._torpedoVisuals) {
      for (const id in this._torpedoVisuals) this.scene.remove(this._torpedoVisuals[id].mesh);
      this._torpedoVisuals = {};
    }
    // 上一局的烟、火、曳光带、残骸火全部清空
    if (this.scene.userData._fx) this.scene.userData._fx.clear();
    // Drop ASW strike-plane meshes + hide the aim indicator; reset the local
    // cooldown mirror so a new round starts ready to drop.
    for (const entry of this._aswPlanes.values()) {
      this.scene.remove(entry.mesh);
      entry.mesh.traverse(child => {
        if (child.geometry) child.geometry.dispose();
        if (child.material) child.material.dispose();
      });
    }
    this._aswPlanes = new Map();
    this._aswCooldown = 0;
    this._lastAimTarget = null;
    if (this.aswIndicator) this.aswIndicator.update(false, null, null, null, null, null, null);
  }

  // Carrier: flip the local view + spawn a local visual squadron. The server
  // also gets a toggle_view/launch and is authoritative, but the local squadron
  // lets the player fly immediately without waiting for the round-trip.
  // `group` selects the active air group — the local Squadron is (re)built with
  // that type so its aim guide + drop match. The server's single authoritative
  // squadron carries BOTH ammo pools; we mirror only the active type's pool here.
  _toggleCarrierViewLocal(group = null) {
    if (this.localShip.shipClass !== 'carrier') return;
    if (this.playerView === 'ship') {
      const wantType = group === 'bomber' ? 'bomber' : 'torpedo';
      if (this.scene) {
        if (!this.squadron || this.squadron.type !== wantType) {
          if (this.squadron) this.squadron.destroy();
          this.squadron = new Squadron(
            this.scene,
            this.localShip.pos_x,
            this.localShip.pos_z,
            'player',
            this.localShip.level,
            wantType
          );
        } else {
          // Re-launch: reposition + re-arm locally (server refills too).
          this.squadron.position.set(this.localShip.pos_x, CARRIER.aircraftAltitude, this.localShip.pos_z);
          this.squadron.heading = this.localShip.heading;
          this.squadron.setLevel(this.localShip.level);
          this.squadron.refill();
        }
      }
      this.ordinanceType = wantType;
      this.playerView = 'squadron';
      this.controls.viewMode = 'squadron';
      this.controls.scoped = false;
    } else {
      this.playerView = 'ship';
      this.controls.viewMode = 'ship';
    }
  }

  // Sync remote (and re-sync local) squadrons from the snapshot `airs` array.
  _updateAircraftVisuals(airs) {
    if (!airs) return;
    const activeIds = new Set();
    for (const a of airs) {
      const id = a.id;
      activeIds.add(id);
      // Don't double-render the local player's squadron (it has its own mesh).
      if (a.owner === this._myId && this.squadron) {
        // Reconcile local squadron position to the authoritative server value.
        this.squadron.position.set(a.x, this.squadron.position.y, a.z);
        this.squadron.heading = a.h;
        this.squadron.mesh.position.copy(this.squadron.position);
        this.squadron.mesh.rotation.y = a.h;
        // Mirror authoritative ammo/cooldown so the HUD reflects the server
        // (the local Squadron doesn't deduct ammo — server is authoritative).
        // The local Squadron has a single typed pool; reflect whichever pool
        // matches its current type. Keep a full {torpedo,bomber} snapshot for HUD.
        if (typeof a.tord === 'number' && this.squadron.type === 'torpedo') this.squadron.ammo = a.tord;
        if (typeof a.bomd === 'number' && this.squadron.type === 'bomber') this.squadron.ammo = a.bomd;
        if (typeof a.torcd === 'number' && this.squadron.type === 'torpedo') this.squadron.cd = a.torcd;
        if (typeof a.bomcd === 'number' && this.squadron.type === 'bomber') this.squadron.cd = a.bomcd;
        // Mirror auto-pilot state so the HUD + local steering match the server.
        if (typeof a.ap === 'number') this.squadron.autoPilot = a.ap === 1;
        if (typeof a.phase === 'string') this.squadron._autoPhase = a.phase;
        this._localSquadronSnap = a;
        continue;
      }
      let entry = this._airVisuals[id];
      if (!entry) {
        const mesh = new THREE.Group();
        const mat = new THREE.MeshBasicMaterial({ color: 0xff4444 });
        const body = new THREE.Mesh(new THREE.ConeGeometry(0.6, 2.5, 6), mat);
        body.rotation.x = Math.PI / 2;
        mesh.add(body);
        const wings = new THREE.Mesh(new THREE.BoxGeometry(3, 0.1, 0.8), mat);
        mesh.add(wings);
        this.scene.add(mesh);
        entry = { mesh, owner: a.owner };
        this._airVisuals[id] = entry;
      }
      entry.mesh.position.set(a.x, a.alt, a.z);
      entry.mesh.rotation.y = a.h;
    }
    // Remove squadrons no longer in the snapshot.
    for (const id in this._airVisuals) {
      if (!activeIds.has(Number(id))) {
        this.scene.remove(this._airVisuals[id].mesh);
        delete this._airVisuals[id];
      }
    }
  }

  destroy() {
    this._initDone = false;
    this.running = false;
    // Detach callbacks so a queued snapshot can't fire stale feedback.
    this.onHitFeedback = null;
    if (this.animFrameId) cancelAnimationFrame(this.animFrameId);
    if (this.audio) this.audio.stopAll();
    this.ws.disconnect();
    if (this.controls) this.controls.destroy();
    this._cleanupGame();
    if (this._rCleanup) this._rCleanup();
    if (this._cCleanup) this._cCleanup();
    if (this.renderer) this.renderer.dispose();
  }
}
