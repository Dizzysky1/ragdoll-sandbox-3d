// src/mission/player.js
// NIGHTFALL — first-person player controller.
//
// The player is a CAPSULE on a KINEMATIC-POSITION body driven by Rapier's
// KinematicCharacterController. It is never a dynamic body: the solver must never be allowed to
// shove the camera around, and autostep/snap-to-ground are what make a procedural city with
// kerbs, stairs and thresholds actually walkable.
//
// Integration (src/mission-main.js), every frame, AFTER stepPhysics(dt) and the entity
// onUpdate pass, BEFORE renderFrame(dt):
//
//     import { Player } from './mission/player.js';
//     Game.player = Player;
//     Player.spawn(city.spawns.player[0]);   // once, after the city exists
//     Player.update(dt);                     // every frame
//     // on mission restart: Player.dispose();
//
// Player.update() drives Game.camera itself (position + orientation + ADS fov), so
// Game.cameraCtl is disabled while a player exists.
//
// Outputs the stealth system reads:  Player.noiseLevel, Player.lightExposure  (both 0..1),
// Player.crouching, Player.sprinting, Player.position, Player.velocity.
//
// `Player.velocity` is the controller's *intent* (what it asks the character controller for);
// `Player.speed` is the horizontal distance actually covered per second after collisions. Read
// `speed` for anything that should be false when you are pushed up against a wall.
import * as THREE from 'three';
import { Game } from '../game.js';
import { RAPIER, world, raycast, entityForCollider, CFG } from '../physics.js';
import { spawnItem, ITEMS } from '../items/index.js';
import { Interact } from './interact.js';

const DEG = Math.PI / 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ── tuning ───────────────────────────────────────────────────────────────────
export const PLAYER_CFG = {
  // capsule
  radius: 0.30,
  standHalf: 0.60,          // half-height of the cylindrical part → 1.80 m tall standing
  crouchHalf: 0.18,         // → 0.96 m tall crouched
  eyeStand: 1.62,
  eyeCrouch: 0.95,
  eyeLerp: 12,

  // controller
  ccdOffset: 0.02,
  stepHeight: 0.45,         // clears a 0.2 m kerb and any normal stair riser
  stepMinWidth: 0.16,
  snapToGround: 0.35,
  maxSlopeClimb: 50 * DEG,
  minSlopeSlide: 56 * DEG,
  characterMass: 82,

  // movement
  walkSpeed: 3.4,
  sprintSpeed: 6.0,
  crouchSpeed: 1.45,
  climbSpeed: 2.4,
  climbSnap: 0.45,         // how firmly a ladder pulls you onto its centreline
  accelGround: 13,
  accelAir: 2.4,
  groundFriction: 9.5,
  stopSpeed: 1.2,
  jumpSpeed: 6.2,
  // Downward bias while grounded, in m/s. Keep this SMALL: it is folded into the same desired
  // translation the character controller uses to decide whether to autostep, and a large
  // downward component makes rapier refuse to step up a stair riser at walking pace.
  groundStick: 0.5,
  carryMult: 0.45,          // dragging a body
  aimMult: 0.55,            // ADS
  backMult: 0.82,
  strafeMult: 0.92,

  // feel
  bobAmount: 0.036,
  bobLateral: 0.022,
  bobRoll: 0.9 * DEG,
  leanRoll: 1.5 * DEG,
  swayAmount: 0.030,
  mouseSensitivity: 0.0022,
  pitchLimit: 88 * DEG,
  fovAim: 45,

  // vitals
  maxHealth: 100,
  regenDelay: 7,
  regenRate: 4,

  // stealth
  strideWalk: 1.00,
  strideSprint: 1.45,
  strideCrouch: 0.85,
  footstepFloor: 0.09,      // below this a footstep emits no AI noise at all
  noiseDecay: 1.7,
  ambientLight: 0.06,
  lightCandidates: 12,
  losPerFrame: 4,
  lightRange: 26,
  lightScanInterval: 0.35,
  exposureLerp: 6,

  // interaction
  takedownRange: 1.9,
  carryRange: 2.4,
  hipSpread: 0.0125,        // radians of cone at the hip
  aimSpread: 0.0015,
  sprintSpread: 0.05,
};

// how loud a footfall is on each material, relative to concrete
const SURFACE_NOISE = {
  concrete: 1.0, metal: 1.18, aluminium: 1.12, glass: 1.1, ice: 0.9, gold: 1.0,
  wood: 0.92, plastic: 0.85, bone: 0.95, explosive: 0.9, fuel: 0.85,
  rubber: 0.55, cloth: 0.38, flesh: 0.5,
};

// how far a shot carries, per weapon. Suppressed variants (whatever the loadout module adds)
// are detected by name/key and drop to a whisper.
const WEAPON_NOISE = {
  pistol: 0.78, revolver: 0.95, smg: 0.82, rifle: 0.92, shotgun: 1.0, sniper: 1.0,
  minigun: 1.0, nailgun: 0.42, harpoon_gun: 0.34, rocket_launcher: 1.0, grenade_launcher: 1.0,
  crossbow: 0.18, taser: 0.3,
};

// ── scratch ──────────────────────────────────────────────────────────────────
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _e1 = new THREE.Euler(0, 0, 0, 'YXZ');
const _UP = { x: 0, y: 1, z: 0 };
const _desired = { x: 0, y: 0, z: 0 };

// ── input ────────────────────────────────────────────────────────────────────
const keys = Object.create(null);
let mouseDX = 0, mouseDY = 0;
let inputAttached = false;
let inputEl = null;

function typing() {
  if (Game.ui && Game.ui.typing) return true;
  if (typeof document === 'undefined') return false;
  const a = document.activeElement;
  return !!(a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable));
}

function onKeyDown(ev) {
  if (typing()) return;
  const c = ev.code;
  if (keys[c]) return;                      // ignore auto-repeat
  keys[c] = true;
  if (!Player.spawned || !Player.alive) return;
  switch (c) {
    case 'KeyE': Interact.press(); ev.preventDefault(); break;
    case 'KeyQ': Interact.kick(); ev.preventDefault(); break;
    case 'KeyF': Player.takedown(); ev.preventDefault(); break;
    case 'KeyG': Player.toggleCarry(); ev.preventDefault(); break;
    case 'KeyR': Player.reload(); ev.preventDefault(); break;
    case 'KeyC': Player.crouchToggle = !Player.crouchToggle; break;
    case 'Digit1': Player.equipSlot(0); break;
    case 'Digit2': Player.equipSlot(1); break;
    case 'Digit3': Player.equipSlot(2); break;
    case 'Digit4': Player.equipSlot(3); break;
    case 'Space': ev.preventDefault(); break;
    default: break;
  }
}

function onKeyUp(ev) {
  const c = ev.code;
  keys[c] = false;
  if (c === 'KeyE') Interact.release();
}

function onMouseMove(ev) {
  if (!Player.pointerLocked) return;
  mouseDX += ev.movementX || 0;
  mouseDY += ev.movementY || 0;
}

function onMouseDown(ev) {
  if (!Player.spawned) return;
  if (!Player.pointerLocked) { Player.requestPointerLock(); return; }
  if (!Player.alive) return;
  if (ev.button === 0) Player.setFiring(true);
  else if (ev.button === 2) Player.aiming = true;
}

function onMouseUp(ev) {
  if (ev.button === 0) Player.setFiring(false);
  else if (ev.button === 2) Player.aiming = false;
}

function onContextMenu(ev) { if (Player.spawned) ev.preventDefault(); }

function onPointerLockChange() {
  const el = inputEl;
  Player.pointerLocked = typeof document !== 'undefined' && el && document.pointerLockElement === el;
  if (!Player.pointerLocked) Player.releaseInput();
}

function onBlur() { Player.releaseInput(); }

function attachInput(el) {
  if (inputAttached || typeof window === 'undefined') return;
  inputEl = el || null;
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);
  document.addEventListener('pointerlockchange', onPointerLockChange);
  document.addEventListener('mousemove', onMouseMove);
  document.addEventListener('mouseup', onMouseUp);
  if (inputEl) {
    inputEl.addEventListener('mousedown', onMouseDown);
    inputEl.addEventListener('contextmenu', onContextMenu);
    inputEl.addEventListener('click', () => { if (!Player.pointerLocked && Player.alive) Player.requestPointerLock(); });
  }
  inputAttached = true;
}

function detachInput() {
  if (!inputAttached || typeof window === 'undefined') return;
  window.removeEventListener('keydown', onKeyDown);
  window.removeEventListener('keyup', onKeyUp);
  window.removeEventListener('blur', onBlur);
  document.removeEventListener('pointerlockchange', onPointerLockChange);
  document.removeEventListener('mousemove', onMouseMove);
  document.removeEventListener('mouseup', onMouseUp);
  if (inputEl) {
    inputEl.removeEventListener('mousedown', onMouseDown);
    inputEl.removeEventListener('contextmenu', onContextMenu);
  }
  inputEl = null;
  inputAttached = false;
}

const down = (...codes) => codes.some((c) => !!keys[c]);

// ── internals ────────────────────────────────────────────────────────────────
let ent = null;                 // the capsule Entity
let collider = null;
let controller = null;
let carrier = null;             // fake "owner" shared by the capsule and everything it holds
const carriedLimbs = new Set();
let heldRec = null;             // inventory record currently in hand
let baseFov = 60;

// character-controller obstacle filter: never collide with ourselves, our gun, the body we
// are dragging, or loose debris (bullets, shards, gore).
function charFilter(col) {
  if (col.isSensor()) return false;
  const e = entityForCollider(col.handle);
  if (!e) return true;
  if (e === ent) return false;
  if (e.owner === carrier) return false;
  if (carriedLimbs.has(e)) return false;
  if (e.kind === 'debris') return false;
  return true;
}

function capsuleCentre(half) { return half + PLAYER_CFG.radius; }

// ── Player ───────────────────────────────────────────────────────────────────
export const Player = {
  // ── contract surface ──
  spawned: false,
  alive: false,
  health: PLAYER_CFG.maxHealth,
  maxHealth: PLAYER_CFG.maxHealth,
  velocity: new THREE.Vector3(),
  crouching: false,
  sprinting: false,
  noiseLevel: 0,
  lightExposure: 0,
  carrying: null,               // Ragdoll being dragged, or null
  inventory: makeInventory(),

  // ── extras the HUD / mission / AI may read ──
  entity: null,
  grounded: false,
  climbing: false,
  aiming: false,
  firing: false,
  pointerLocked: false,
  crouchToggle: false,        // C toggles; Ctrl is hold-to-crouch
  forceCrouch: false,         // scripted override (cutscenes, vents)
  yaw: 0,
  pitch: 0,
  eyeHeight: PLAYER_CFG.eyeStand,
  height: PLAYER_CFG.standHalf * 2 + PLAYER_CFG.radius * 2,
  speed: 0,                     // horizontal speed, m/s
  surface: 'concrete',
  shotsFired: 0,
  noiseEvents: 0,
  kicks: 0,
  takedowns: 0,
  lastDamage: null,
  onDeath: null,                // integrator hook; Mission.onPlayerKilled() is called too

  // read-only-ish live vectors (interact.js copies from these)
  eye: new THREE.Vector3(),
  viewDir: new THREE.Vector3(0, 0, -1),

  // ── internal state ──
  _pos: new THREE.Vector3(),
  _half: PLAYER_CFG.standHalf,
  _eye: PLAYER_CFG.eyeStand,
  _bobPhase: 0,
  _bob: new THREE.Vector3(),
  _roll: 0,
  _lean: 0,
  _sway: new THREE.Vector2(),
  _stride: 0,
  _spike: 0,
  _surfT: 0,
  _surfLoud: 1,
  _lights: [],
  _lightT: 1e9,
  _lightCursor: 0,
  _expTarget: 0,
  _hurtT: 99,
  _lastShots: 0,
  _wasGrounded: true,
  _lastAim: new THREE.Vector3(0, 0, -1),
  _carryLimb: null,
  _prevCamCtl: null,

  // ── lifecycle ─────────────────────────────────────────────────────────────
  /**
   * Put the player into the world. `position` is where the FEET go (city spawn points are
   * ground points). Safe to call again to respawn.
   */
  spawn(position = { x: 0, y: 0, z: 0 }) {
    if (!world) throw new Error('[player] physics world is not up yet');
    this.dispose(false);

    const cfg = PLAYER_CFG;
    carrier = { isPlayer: true, isRagdoll: false, limbs: [], player: Player, name: 'Player' };

    ent = Game.createEntity({
      shapes: [{
        shape: { type: 'capsule', radius: cfg.radius, halfHeight: cfg.standHalf },
        offset: [0, capsuleCentre(cfg.standHalf), 0],
      }],
      position: { x: position.x || 0, y: position.y || 0, z: position.z || 0 },
      type: 'kinematic',
      material: 'flesh',
      name: 'Player',
      kind: 'prop',
      tags: ['player'],
      mesh: new THREE.Group(),        // first person: nothing to draw
      owner: carrier,
      health: 1e7,
      density: 0.9,
    });
    carrier.limbs.push(ent);
    ent.userData.player = Player;
    ent.userData.isPlayer = true;
    // damage taken by the capsule (bullets, blasts, fire) becomes player damage
    ent.onDamage = (amount, info) => { Player.damage(amount, info); };
    collider = ent.colliders[0];
    this.entity = ent;

    controller = world.createCharacterController(cfg.ccdOffset);
    controller.setUp(_UP);
    controller.enableAutostep(cfg.stepHeight, cfg.stepMinWidth, true);
    controller.enableSnapToGround(cfg.snapToGround);
    controller.setMaxSlopeClimbAngle(cfg.maxSlopeClimb);
    controller.setMinSlopeSlideAngle(cfg.minSlopeSlide);
    controller.setApplyImpulsesToDynamicBodies(true);
    controller.setCharacterMass(cfg.characterMass);
    controller.setSlideEnabled(true);
    this._snapOn = true;

    this._pos.set(position.x || 0, position.y || 0, position.z || 0);
    this._half = cfg.standHalf;
    this._eye = cfg.eyeStand;
    this.eyeHeight = cfg.eyeStand;
    this.height = cfg.standHalf * 2 + cfg.radius * 2;
    this.velocity.set(0, 0, 0);
    this.health = this.maxHealth = cfg.maxHealth;
    this.alive = true;
    this.spawned = true;
    this.crouching = false;
    this.crouchToggle = false;
    this.sprinting = false;
    this.grounded = false;
    this.climbing = false;
    this.aiming = false;
    this.firing = false;
    this.noiseLevel = 0;
    this.lightExposure = 0;
    this.speed = 0;
    this.shotsFired = 0;
    this.noiseEvents = 0;
    this.kicks = 0;
    this.takedowns = 0;
    this._spike = 0;
    this._stride = 0;
    this._bobPhase = 0;
    this._hurtT = 99;
    this._lastShots = 0;
    this._lightT = 1e9;
    this._lights.length = 0;
    this._wasGrounded = true;

    // face whatever direction the spawn point suggests, else -Z
    this.yaw = position.yaw ?? 0;
    this.pitch = 0;
    this._updateView();

    if (Game.camera) {
      baseFov = Game.camera.fov || 60;
      Game.camera.near = Math.min(Game.camera.near, 0.06);
      Game.camera.updateProjectionMatrix?.();
    }
    if (Game.cameraCtl) { this._prevCamCtl = Game.cameraCtl.enabled; Game.cameraCtl.enabled = false; }

    Interact.attach(this);
    attachInput(Game.renderer?.domElement || (typeof document !== 'undefined' ? document.querySelector('canvas') : null));

    this._syncBody();
    return this;
  },

  /** Tear the player down (mission restart). `full` also clears the inventory. */
  dispose(full = true) {
    this.setFiring(false);
    this.dropBody();
    if (heldRec) { holster(heldRec); heldRec = null; }
    if (full) {
      for (const rec of this.inventory) { if (rec.entity && !rec.entity.removed) Game.remove(rec.entity); }
      this.inventory.length = 0;
    }
    if (controller) { try { world.removeCharacterController(controller); } catch (e) { /* gone */ } controller = null; }
    if (ent && !ent.removed) Game.remove(ent);
    ent = null; collider = null; carrier = null;
    carriedLimbs.clear();
    this.entity = null;
    this.spawned = false;
    this.alive = false;
    this.carrying = null;
    Interact.detach();
    if (full) detachInput();
    if (Game.cameraCtl && this._prevCamCtl != null) Game.cameraCtl.enabled = this._prevCamCtl;
    return this;
  },

  // ── queries the rest of the mission code uses ─────────────────────────────
  get position() { return this._pos.clone(); },
  /** Centre of mass — better than the feet for line-of-sight tests. */
  get center() { return new THREE.Vector3(this._pos.x, this._pos.y + this._half + PLAYER_CFG.radius, this._pos.z); },
  get eyePosition() { return this.eye.clone(); },
  get equipped() { return heldRec ? heldRec.entity : null; },
  get equippedKey() { return heldRec ? heldRec.key : null; },
  get weapon() { return heldRec && heldRec.entity && !heldRec.entity.removed ? heldRec.entity.userData.weapon || null : null; },
  get ammo() { const w = this.weapon; return w ? { in: w.ammo, max: w.maxAmmo, reloading: w.reloading > 0 } : null; },
  get moving() { return this.speed > 0.25; },
  /** What the HUD should print for the current look-at target, or null. */
  get prompt() { return Interact.prompt; },

  /** Everything a look-ray or LOS probe must skip. */
  raycastExcludes() {
    const out = [];
    if (ent) out.push(ent);
    if (heldRec && heldRec.entity && !heldRec.entity.removed) out.push(heldRec.entity);
    for (const l of carriedLimbs) if (!l.removed) out.push(l);
    return out;
  },

  // ── per-frame ─────────────────────────────────────────────────────────────
  update(dt) {
    if (!this.spawned || !ent || ent.removed) return;
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1;
    if (Game.paused) { this._applyCamera(dt); return; }

    this._look(dt);
    this._crouch(dt);
    if (Interact.climbing) this._moveClimb(dt);
    else this._move(dt);
    this._syncBody();
    this._applyCamera(dt);
    this._weapon(dt);
    this._carry(dt);
    this._noise(dt);
    this._light(dt);
    this._vitals(dt);
    Interact.update(dt);
  },

  // ── look ───────────────────────────────────────────────────────────────────
  _look() {
    this._lookDX = mouseDX; this._lookDY = mouseDY;
    if (mouseDX || mouseDY) {
      const s = PLAYER_CFG.mouseSensitivity * (this.aiming ? 0.55 : 1);
      this.yaw -= mouseDX * s;
      this.pitch -= mouseDY * s;
      mouseDX = 0; mouseDY = 0;
    }
    this.pitch = clamp(this.pitch, -PLAYER_CFG.pitchLimit, PLAYER_CFG.pitchLimit);
    if (this.yaw > Math.PI) this.yaw -= Math.PI * 2;
    else if (this.yaw < -Math.PI) this.yaw += Math.PI * 2;
    this._updateView();
  },

  _updateView() {
    _e1.set(this.pitch, this.yaw, 0);
    _q1.setFromEuler(_e1);
    this.viewDir.set(0, 0, -1).applyQuaternion(_q1);
    this.eye.set(this._pos.x, this._pos.y + this._eye, this._pos.z);
  },

  /** Horizontal forward / right, from yaw only. */
  _basis(fwd, right) {
    const s = Math.sin(this.yaw), c = Math.cos(this.yaw);
    fwd.set(-s, 0, -c);
    right.set(c, 0, -s);
  },

  // ── crouch ─────────────────────────────────────────────────────────────────
  _crouch(dt) {
    const want = (this.pointerLocked || !inputAttached)
      ? (down('ControlLeft', 'ControlRight') || this.crouchToggle || this.forceCrouch === true)
      : (this.crouchToggle || this.forceCrouch === true);

    if (want && !this.crouching) this._setStance(true);
    else if (!want && this.crouching && this._headroom()) this._setStance(false);

    const targetEye = this.crouching ? PLAYER_CFG.eyeCrouch : PLAYER_CFG.eyeStand;
    this._eye += (targetEye - this._eye) * Math.min(1, dt * PLAYER_CFG.eyeLerp);
    this.eyeHeight = this._eye;
  },

  _setStance(crouch) {
    const cfg = PLAYER_CFG;
    const half = crouch ? cfg.crouchHalf : cfg.standHalf;
    this._half = half;
    this.crouching = crouch;
    this.height = half * 2 + cfg.radius * 2;
    if (collider) {
      try {
        collider.setHalfHeight(half);
        collider.setTranslationWrtParent({ x: 0, y: capsuleCentre(half), z: 0 });
      } catch (e) { console.warn('[player] stance change failed', e); }
    }
  },

  /** Is there room to stand back up? */
  _headroom() {
    const cfg = PLAYER_CFG;
    const from = _v1.set(this._pos.x, this._pos.y + cfg.crouchHalf * 2 + cfg.radius * 1.5, this._pos.z);
    const need = (cfg.standHalf * 2 + cfg.radius * 2) - (cfg.crouchHalf * 2 + cfg.radius * 1.5) + 0.06;
    const hit = raycast(from, _v2.set(0, 1, 0), need, this.raycastExcludes());
    return !hit;
  },

  // ── ground / air movement ──────────────────────────────────────────────────
  /** Snap-to-ground has to be off while climbing or the ladder just drops you back down. */
  _setSnap(on) {
    if (this._snapOn === on || !controller) return;
    this._snapOn = on;
    try {
      if (on) controller.enableSnapToGround(PLAYER_CFG.snapToGround);
      else controller.disableSnapToGround();
    } catch (e) { /* older rapier */ }
  },

  _move(dt) {
    const cfg = PLAYER_CFG;
    this._setSnap(true);
    this.climbing = false;
    const usable = this.alive && (this.pointerLocked || !inputAttached);

    let fx = 0, fz = 0;
    if (usable) {
      const f = (down('KeyW', 'ArrowUp') ? 1 : 0) - (down('KeyS', 'ArrowDown') ? 1 : 0);
      const r = (down('KeyD', 'ArrowRight') ? 1 : 0) - (down('KeyA', 'ArrowLeft') ? 1 : 0);
      fx = r; fz = f;
    }
    const wish = _v1.set(0, 0, 0);
    if (fx || fz) {
      this._basis(_v2, _v3);
      wish.addScaledVector(_v2, fz).addScaledVector(_v3, fx);
      const l = Math.hypot(wish.x, wish.z);
      if (l > 1e-5) { wish.x /= l; wish.z /= l; }
    }

    this.sprinting = usable && !!fz && fz > 0 && down('ShiftLeft', 'ShiftRight')
      && !this.crouching && !this.aiming && !this.carrying;

    let target = this.crouching ? cfg.crouchSpeed : this.sprinting ? cfg.sprintSpeed : cfg.walkSpeed;
    if (fz < 0) target *= cfg.backMult;
    else if (!fz && fx) target *= cfg.strafeMult;
    if (this.carrying) target *= cfg.carryMult;
    if (this.aiming && !this.crouching) target *= cfg.aimMult;
    if (!(fx || fz)) target = 0;

    const vel = this.velocity;

    // friction first (quake-style), then acceleration toward the wish direction
    if (this.grounded) {
      const sp = Math.hypot(vel.x, vel.z);
      if (sp > 0) {
        const control = Math.max(sp, cfg.stopSpeed);
        const drop = control * cfg.groundFriction * dt;
        const k = Math.max(0, sp - drop) / sp;
        vel.x *= k; vel.z *= k;
      }
      if (target > 0) accelerate(vel, wish, target, cfg.accelGround, dt);
      // jump
      if (usable && down('Space')) {
        vel.y = cfg.jumpSpeed;
        this.grounded = false;
        this._spikeNoise(0.35, this._pos);
      } else if (vel.y <= 0) {
        vel.y = -cfg.groundStick;
      }
    } else {
      if (target > 0) accelerate(vel, wish, target, cfg.accelAir, dt);
      vel.y += CFG.gravity * dt;
      if (vel.y < -55) vel.y = -55;
    }

    _desired.x = vel.x * dt;
    _desired.y = vel.y * dt;
    _desired.z = vel.z * dt;
    sanitize(_desired);

    controller.computeColliderMovement(collider, _desired, undefined, undefined, charFilter);
    const mv = controller.computedMovement();
    const wasGrounded = this.grounded;
    this.grounded = controller.computedGrounded();

    this._pos.x += mv.x;
    this._pos.y += mv.y;
    this._pos.z += mv.z;

    // `velocity` stays the *intent*: autostep resolves a stair riser by returning almost no
    // horizontal movement for a frame or two, and folding that back into the velocity would
    // stall the character dead against every kerb in the city. `speed` is the honest, measured
    // number — that is what the bob, the footsteps and the noise model read, so standing on the
    // spot pushing into a wall is correctly silent.
    this.speed = dt > 1e-5 ? Math.hypot(mv.x, mv.z) / dt : 0;
    if (!wasGrounded && _desired.y > 0 && mv.y < _desired.y - 1e-4) vel.y = 0;   // head bump

    // landing
    if (this.grounded && !this._wasGrounded) {
      const impact = -Math.min(0, this._fallSpeed || 0);
      if (impact > 3.5) {
        const loud = clamp(impact / 13, 0.15, 1);
        this._spikeNoise(loud, this._pos);
        this.emitNoise(loud, this._pos);
        if (impact > 12) this.damage((impact - 12) * 7, { type: 'blunt', fall: true });
      }
      if (vel.y < 0) vel.y = -PLAYER_CFG.groundStick;
    }
    this._fallSpeed = this.grounded ? 0 : vel.y;
    this._wasGrounded = this.grounded;
  },

  // ── ladders ────────────────────────────────────────────────────────────────
  _moveClimb(dt) {
    const cfg = PLAYER_CFG;
    const l = Interact.climbing;
    this._setSnap(false);
    this.climbing = true;
    this.sprinting = false;
    const usable = this.alive && (this.pointerLocked || !inputAttached);

    const f = usable ? (down('KeyW', 'ArrowUp') ? 1 : 0) - (down('KeyS', 'ArrowDown') ? 1 : 0) : 0;
    const vel = this.velocity;
    vel.x = 0; vel.z = 0;
    vel.y = f * cfg.climbSpeed * (down('ShiftLeft', 'ShiftRight') ? 1.5 : 1);

    // pull gently toward the ladder centreline (the rungs themselves stop you going through)
    const dx = clamp(l.x - this._pos.x, -1, 1) * cfg.climbSnap * 6;
    const dz = clamp(l.z - this._pos.z, -1, 1) * cfg.climbSnap * 6;

    _desired.x = dx * dt; _desired.y = vel.y * dt; _desired.z = dz * dt;
    sanitize(_desired);
    controller.computeColliderMovement(collider, _desired, undefined, undefined, charFilter);
    const mv = controller.computedMovement();
    this._pos.x += mv.x; this._pos.y += mv.y; this._pos.z += mv.z;
    this.grounded = controller.computedGrounded();
    this.speed = dt > 1e-5 ? Math.hypot(mv.x, mv.y, mv.z) / dt : 0;

    if (usable && down('Space')) { Interact.stopClimb(true); return; }
    if (this._pos.y >= l.top - 0.25 && f > 0) { Interact.stopClimb(true); return; }
    if (this._pos.y <= l.bottom + 0.05 && f < 0 && this.grounded) Interact.stopClimb(false);
  },

  // ── body / camera ──────────────────────────────────────────────────────────
  _syncBody() {
    if (!ent || ent.removed) return;
    const p = this._pos;
    try {
      ent.rb.setTranslation({ x: p.x, y: p.y, z: p.z }, true);
      ent.rb.setNextKinematicTranslation({ x: p.x, y: p.y, z: p.z });
    } catch (e) { /* body gone */ }
    ent.sync();
    this._updateView();
  },

  _applyCamera(dt) {
    const cfg = PLAYER_CFG;

    // head bob — one full cycle per stride, vertical at double rate
    const hs = this.speed;
    const strideLen = this.crouching ? cfg.strideCrouch : this.sprinting ? cfg.strideSprint : cfg.strideWalk;
    if (this.grounded && hs > 0.2) this._bobPhase += (hs / strideLen) * Math.PI * 2 * dt;
    const amp = clamp(hs / cfg.walkSpeed, 0, 1.45) * (this.grounded ? 1 : 0.15)
      * (this.crouching ? 0.55 : 1) * (this.aiming ? 0.4 : 1);
    const bobY = Math.sin(this._bobPhase * 2) * cfg.bobAmount * amp;
    const bobX = Math.cos(this._bobPhase) * cfg.bobLateral * amp;
    this._bob.set(bobX, bobY, 0);

    // lean: a little roll toward the strafe direction, plus the bob's own roll
    const strafe = (down('KeyD', 'ArrowRight') ? 1 : 0) - (down('KeyA', 'ArrowLeft') ? 1 : 0);
    this._lean += (-strafe * cfg.leanRoll - this._lean) * Math.min(1, dt * 7);
    this._roll = this._lean + Math.cos(this._bobPhase) * cfg.bobRoll * amp;

    // weapon sway lags the view a touch
    this._sway.x += (-(this._lookDX || 0) * 0.0012 - this._sway.x) * Math.min(1, dt * 9);
    this._sway.y += (-(this._lookDY || 0) * 0.0012 - this._sway.y) * Math.min(1, dt * 9);
    this._sway.x = clamp(this._sway.x, -cfg.swayAmount, cfg.swayAmount);
    this._sway.y = clamp(this._sway.y, -cfg.swayAmount, cfg.swayAmount);

    const cam = Game.camera;
    if (!cam) return;
    _e1.set(this.pitch, this.yaw, this._roll);
    _q1.setFromEuler(_e1);
    cam.quaternion.copy(_q1);
    _v1.set(this._bob.x, this._bob.y, 0).applyQuaternion(_q1);
    cam.position.set(this.eye.x + _v1.x, this.eye.y + _v1.y, this.eye.z + _v1.z);
    cam.updateMatrixWorld?.();

    const wantFov = this.aiming ? cfg.fovAim : baseFov;
    if (Math.abs(cam.fov - wantFov) > 0.05) {
      cam.fov += (wantFov - cam.fov) * Math.min(1, dt * 10);
      cam.updateProjectionMatrix?.();
    }
  },

  // ── weapons ────────────────────────────────────────────────────────────────
  /**
   * Equip an item by catalogue key. Spawns it if it isn't already in the inventory.
   * Pass null to holster everything. Returns the Entity, or null.
   */
  equip(itemKey) {
    if (!this.spawned) return null;
    if (!itemKey) { if (heldRec) holster(heldRec); heldRec = null; return null; }
    let rec = this.inventory.find((r) => r.key === itemKey);
    if (!rec) rec = this.inventory.add(itemKey);
    if (!rec || !rec.entity || rec.entity.removed) return null;
    if (heldRec === rec) return rec.entity;
    if (heldRec) holster(heldRec);
    heldRec = rec;
    unholster(rec);
    this._aimWeapon(1 / 60, true);   // snap it into view immediately, not on the next frame
    this._lastShots = rec.entity.userData.weapon?.shotsFired ?? 0;
    Game.hud?.setWeapon?.(rec.key);
    return rec.entity;
  },

  equipSlot(i) {
    const rec = this.inventory[i];
    if (!rec) return null;
    if (heldRec === rec) return this.equip(null);
    return this.equip(rec.key);
  },

  /** Take a loose world entity into the inventory (E on an item). */
  pickUp(entity) {
    if (!entity || entity.removed || !this.spawned) return null;
    const rec = this.inventory.adopt(entity);
    if (!rec) { Game.ui?.toast?.('No free slot'); return null; }
    holster(rec);
    Game.audio?.play?.('click', { volume: 0.4 });
    Game.ui?.toast?.(`Picked up ${rec.name}`);
    if (!heldRec) this.equip(rec.key);
    this.makeNoise(0.1, this._pos);
    return rec;
  },

  reload() {
    const w = this.weapon;
    if (!w || typeof w.reload !== 'function') return false;
    const ok = w.reload();
    if (ok) this.makeNoise(0.18, this._pos);
    return ok;
  },

  setFiring(on) {
    this.firing = !!on && this.alive;
    const w = this.weapon;
    if (!w) return;
    try { w.setTrigger(this.firing); } catch (e) { /* weapon gone */ }
  },

  /** Fire one round right now (used by tests and by scripted beats). */
  fire() {
    const w = this.weapon;
    if (!w || typeof w.fire !== 'function') return false;
    this._aimWeapon(1 / 60, true);
    const ok = w.fire();
    if (ok) this._afterShot(w);
    this._lastShots = w.shotsFired ?? 0;   // _weapon() must not count this shot twice
    return ok;
  },

  _weapon(dt) {
    const e = heldRec && heldRec.entity;
    if (!e || e.removed) { if (heldRec) heldRec = null; return; }
    this._aimWeapon(dt, false);

    // A gun's fire-control clock lives in its entity.onUpdate. If the integrator's per-entity
    // update pass has not run recently (paused loop, different ordering), drive it ourselves —
    // the wrapper records every dispatch so we can never step it twice.
    const ud = e.userData;
    if (ud._nfTick != null && performance.now() - ud._nfTick > 60 && ud._nfOrigUpdate) {
      try { ud._nfOrigUpdate(dt); } catch (err) { /* weapon tick */ }
    }

    const w = ud.weapon;
    if (w) {
      const fired = (w.shotsFired ?? 0) - this._lastShots;
      if (fired > 0) { for (let i = 0; i < Math.min(fired, 4); i++) this._afterShot(w); }
      this._lastShots = w.shotsFired ?? 0;
    }
  },

  /** Place the held weapon in view space and converge its muzzle on the crosshair. */
  _aimWeapon(dt, instant) {
    const e = heldRec && heldRec.entity;
    if (!e || e.removed) return;
    const cfg = PLAYER_CFG;
    const w = e.userData.weapon;

    _e1.set(this.pitch, this.yaw, this._roll * 0.5);
    _q1.setFromEuler(_e1);
    const right = _v1.set(1, 0, 0).applyQuaternion(_q1);
    const up = _v2.set(0, 1, 0).applyQuaternion(_q1);
    const fwd = _v3.set(0, 0, -1).applyQuaternion(_q1);

    const len = heldRec.length || 0.4;
    const ox = (this.aiming ? 0.0 : 0.155) + this._sway.x;
    const oy = (this.aiming ? -0.062 : -0.135) + this._sway.y + this._bob.y * 0.5;
    const oz = -(0.26 + len * 0.22);

    const px = this.eye.x + right.x * ox + up.x * oy + fwd.x * oz;
    const py = this.eye.y + right.y * ox + up.y * oy + fwd.y * oz;
    const pz = this.eye.z + right.z * ox + up.z * oy + fwd.z * oz;
    try {
      e.rb.setTranslation({ x: px, y: py, z: pz }, false);
      e.rb.setNextKinematicTranslation({ x: px, y: py, z: pz });
      e.rb.setRotation({ x: _q1.x, y: _q1.y, z: _q1.z, w: _q1.w }, false);
    } catch (err) { return; }
    e.sync();

    if (!w || typeof w.aimAt !== 'function') return;

    // where the crosshair actually lands
    _v1.copy(this.eye);
    _v2.copy(this.viewDir);
    const hit = raycast(_v1, _v2, 300, this.raycastExcludes());
    const dist = hit ? Math.max(1.2, hit.distance) : 120;

    // cone of inaccuracy: tight down the sights, looser at the hip, awful while sprinting
    let cone = this.aiming ? cfg.aimSpread : cfg.hipSpread;
    if (this.sprinting) cone = cfg.sprintSpread;
    else if (!this.grounded) cone *= 2.2;
    else cone *= 1 + (this.speed / cfg.walkSpeed) * (this.aiming ? 0.5 : 1.1);
    if (this.crouching) cone *= 0.65;

    _v3.copy(this.viewDir);
    if (cone > 0 && !instant) {
      _v3.x += (Math.random() * 2 - 1) * cone;
      _v3.y += (Math.random() * 2 - 1) * cone;
      _v3.z += (Math.random() * 2 - 1) * cone;
      _v3.normalize();
    }
    this._lastAim.copy(_v3);
    _v1.copy(this.eye).addScaledVector(_v3, dist);
    try { w.aimAt(_v1); } catch (err) { /* aim failed, keep view rotation */ }
  },

  _afterShot(w) {
    this.shotsFired++;
    const loud = weaponNoise(heldRec, w);
    const at = (w.muzzlePoint && w.muzzlePoint()) || this._pos;
    this._spikeNoise(loud, at);
    this.emitNoise(loud, at);
    // a shot shoves the view up and to one side
    this.pitch = clamp(this.pitch + (0.006 + loud * 0.012) * (this.aiming ? 0.55 : 1), -PLAYER_CFG.pitchLimit, PLAYER_CFG.pitchLimit);
    this.yaw += (Math.random() * 2 - 1) * 0.004 * (this.aiming ? 0.5 : 1);
  },

  // ── stealth: takedown ──────────────────────────────────────────────────────
  /**
   * Silent takedown. Only works from behind a target that has not spotted you.
   * Lethal when a blade is equipped, otherwise a knockout. Never emits an AI noise event.
   * Returns {ok:true, ragdoll, lethal} or {ok:false, reason}.
   */
  takedown(opts = {}) {
    if (!this.spawned || !this.alive) return { ok: false, reason: 'dead' };
    const cfg = PLAYER_CFG;
    const range = opts.range ?? cfg.takedownRange;
    const me = this._pos;

    let best = null, bestD = Infinity;
    for (const r of Game.ragdolls || []) {
      if (!r || r.removed || r.takenDown) continue;
      if (!r.alive && (r.consciousness ?? 0) <= 0) continue;
      const p = r.position;
      const dx = p.x - me.x, dz = p.z - me.z;
      const d = Math.hypot(dx, dz);
      if (d > range || Math.abs(p.y - (me.y + 1.0)) > 1.6) continue;
      // must be looking at them
      const lx = dx / (d || 1), lz = dz / (d || 1);
      if (this.viewDir.x * lx + this.viewDir.z * lz < 0.25) continue;
      if (d < bestD) { bestD = d; best = r; }
    }
    if (!best) return { ok: false, reason: 'no-target' };

    // behind check: the target's own facing must point away from us
    const yaw = best.yaw || 0;
    const fx = -Math.sin(yaw), fz = -Math.cos(yaw);
    const p = best.position;
    let tx = me.x - p.x, tz = me.z - p.z;
    const tl = Math.hypot(tx, tz) || 1;
    tx /= tl; tz /= tl;
    const behind = fx * tx + fz * tz;               // -1 = dead behind, +1 = face to face
    if (behind > -0.2 && !opts.force) return { ok: false, reason: 'facing', behind: +behind.toFixed(3) };

    if (targetAware(best) && !opts.force) return { ok: false, reason: 'spotted' };

    const lethal = opts.lethal ?? bladeEquipped();
    // silence first: consciousness gates Ragdoll.scream(), so drop it before anything else
    best.consciousness = 0;
    best.stunned = Math.max(best.stunned || 0, lethal ? 0 : 45);
    best.muscleStrength = 0;
    best.takenDown = true;
    best.silentKill = true;
    best.killedByPlayer = true;

    if (lethal) {
      const a = Game.anatomy;
      try {
        if (a && typeof a.destroyOrgan === 'function') {
          if (!a.destroyOrgan(best, 'brainstem')) a.destroyOrgan(best, 'brain');
        }
        a?.breakBone?.(best, 'c_spine');
      } catch (e) { /* anatomy optional */ }
      try { best.die('takedown'); } catch (e) { /* */ }
      const neck = best.limb?.('head') || best.limb?.('chest');
      if (neck) Game.fx?.blood?.(neck.position, this.viewDir, 14);
    } else {
      try { best.knockout(opts.seconds ?? 60); } catch (e) { best.consciousness = 0; }
    }

    // shove them gently to the floor away from the noise of a fall
    const chest = best.limb?.('chest');
    if (chest) {
      _v1.copy(this.viewDir).multiplyScalar(1.1 * (chest.mass || 1));
      _v1.y -= 0.6 * (chest.mass || 1);
      try { chest.applyImpulse(_v1); } catch (e) { /* */ }
    }

    this.takedowns++;
    // deliberately NO Game.ai.noise() here — this is the whole point of a silent kill
    try { Game.ai?.onTakedown?.(best, { silent: true, lethal, by: this }); } catch (e) { /* */ }
    Game.mission?.onSilentKill?.(best, lethal);
    Game.ui?.toast?.(lethal ? 'Silent kill' : 'Knocked out');
    return { ok: true, ragdoll: best, lethal, behind: +behind.toFixed(3) };
  },

  // ── stealth: bodies ────────────────────────────────────────────────────────
  toggleCarry() { return this.carrying ? this.dropBody() : this.grabBody(); },

  /** Grab a downed ragdoll (or the nearest one in front of you) and start dragging it. */
  grabBody(rag) {
    if (!this.spawned || this.carrying) return null;
    let target = rag || null;
    if (!target) {
      const me = this._pos;
      let bestD = Infinity;
      for (const r of Game.ragdolls || []) {
        if (!r || r.removed) continue;
        if (r.alive && (r.consciousness ?? 1) > 0.06) continue;
        const p = r.position;
        const dx = p.x - me.x, dz = p.z - me.z;
        const d = Math.hypot(dx, dz);
        if (d > PLAYER_CFG.carryRange) continue;
        const l = d || 1;
        if (this.viewDir.x * (dx / l) + this.viewDir.z * (dz / l) < 0.1) continue;
        if (d < bestD) { bestD = d; target = r; }
      }
    }
    if (!target || target.removed) return null;
    const limb = target.limb?.('chest') || target.limb?.('pelvis') || target.limbs?.[0];
    if (!limb) return null;
    this.carrying = target;
    this._carryLimb = limb;
    carriedLimbs.clear();
    for (const l of target.limbs || []) carriedLimbs.add(l);
    target.beingCarried = true;
    Game.ui?.toast?.('Dragging body');
    return target;
  },

  dropBody() {
    if (!this.carrying) return false;
    const r = this.carrying;
    if (r) r.beingCarried = false;
    this.carrying = null;
    this._carryLimb = null;
    carriedLimbs.clear();
    return true;
  },

  _carry(dt) {
    const r = this.carrying;
    if (!r) return;
    if (r.removed || !this._carryLimb || this._carryLimb.removed) { this.dropBody(); return; }
    const limb = this._carryLimb;

    // hold point: low, just in front of the feet — you drag, you do not fireman-carry
    this._basis(_v2, _v3);
    const hx = this._pos.x + _v2.x * 0.95;
    const hz = this._pos.z + _v2.z * 0.95;
    const hy = this._pos.y + 0.42;

    const t = limb.rb.translation();
    _v1.set(hx - t.x, hy - t.y, hz - t.z);
    const d = _v1.length();
    if (d > 3.2) { this.dropBody(); Game.ui?.toast?.('Lost the body'); return; }
    if (d > 1e-4) {
      _v1.divideScalar(d).multiplyScalar(Math.min(d * 9, 6.5));
      try { limb.rb.wakeUp(); limb.rb.setLinvel({ x: _v1.x, y: _v1.y, z: _v1.z }, true); } catch (e) { this.dropBody(); }
    }
    // dragging scrapes
    if (this.speed > 0.4) this._spike = Math.max(this._spike, 0.22);
  },

  // ── noise ──────────────────────────────────────────────────────────────────
  /** Emit an audible event the AI can hear, and register it on `noiseLevel`. */
  makeNoise(loudness, position) {
    this._spikeNoise(loudness, position);
    this.emitNoise(loudness, position);
  },

  _spikeNoise(loudness) { this._spike = Math.max(this._spike, clamp(loudness, 0, 1)); },

  emitNoise(loudness, position) {
    const l = clamp(loudness, 0, 1);
    if (l <= 0) return;
    const p = position ? new THREE.Vector3(position.x, position.y, position.z) : this.position;
    this.noiseEvents++;
    try { Game.ai?.noise?.(p, l); } catch (e) { /* AI module is parallel work */ }
  },

  _noise(dt) {
    const cfg = PLAYER_CFG;

    // what am I standing on?
    this._surfT -= dt;
    if (this._surfT <= 0) {
      this._surfT = 0.15;
      _v1.set(this._pos.x, this._pos.y + 0.25, this._pos.z);
      _v2.set(0, -1, 0);
      const h = raycast(_v1, _v2, 0.6, this.raycastExcludes());
      const key = h && h.entity ? h.entity.materialKey : null;
      this.surface = key || 'concrete';
      this._surfLoud = SURFACE_NOISE[this.surface] ?? 1;
    }

    // continuous movement noise
    let n = 0;
    if (this.grounded && !this.climbing) {
      n = clamp((this.speed - 0.12) / cfg.sprintSpeed, 0, 1);
      n = Math.pow(n, 0.8);
      if (this.crouching) n *= 0.17;
      else if (this.sprinting) n = Math.max(n, 0.62);
      n *= this._surfLoud;
      if (this.carrying) n = Math.max(n, 0.26);
    } else if (this.climbing) {
      n = clamp(this.speed / cfg.climbSpeed, 0, 1) * 0.22;
    }

    // footstep events
    if (this.grounded && this.speed > 0.3) {
      const strideLen = this.crouching ? cfg.strideCrouch : this.sprinting ? cfg.strideSprint : cfg.strideWalk;
      this._stride += this.speed * dt;
      if (this._stride >= strideLen) {
        this._stride = 0;
        const loud = clamp(n, 0, 1);
        if (loud >= cfg.footstepFloor) this.emitNoise(loud, this._pos);
        Game.audio?.play?.(this.surface === 'cloth' ? 'cloth' : this.surface === 'wood' ? 'wood' : 'thud', {
          position: this._pos, volume: clamp(loud * 0.35, 0.04, 0.4), pitch: 0.8 + Math.random() * 0.3,
        });
      }
    } else {
      this._stride = Math.min(this._stride, 0.6);
    }

    this._spike = Math.max(0, this._spike - cfg.noiseDecay * dt);
    this.noiseLevel = clamp(Math.max(n, this._spike), 0, 1);
  },

  // ── light exposure ─────────────────────────────────────────────────────────
  _light(dt) {
    const cfg = PLAYER_CFG;
    this._lightT += dt;
    if (this._lightT >= cfg.lightScanInterval) { this._lightT = 0; this._gatherLights(); }

    const list = this._lights;
    const chest = _v1.set(this._pos.x, this._pos.y + this._half + PLAYER_CFG.radius * 0.9, this._pos.z);
    const excl = this.raycastExcludes();

    // stagger the line-of-sight rays: only a few lights are re-tested per frame
    const n = Math.min(cfg.losPerFrame, list.length);
    for (let i = 0; i < n; i++) {
      const c = list[(this._lightCursor + i) % list.length];
      if (!c) continue;
      _v2.set(c.x - chest.x, c.y - chest.y, c.z - chest.z);
      const d = _v2.length();
      c.dist = d;
      if (d < 1e-3 || d > c.radius) { c.vis = 0; continue; }
      _v2.divideScalar(d);
      const hit = raycast(chest, _v2, d - 0.12, excl);
      c.vis = hit ? 0 : 1;
    }
    if (list.length) this._lightCursor = (this._lightCursor + n) % list.length;

    let sum = 0;
    for (const c of list) {
      if (!c.vis) continue;
      const d = Math.hypot(c.x - chest.x, c.y - chest.y, c.z - chest.z);
      if (d >= c.radius) continue;
      const f = 1 - d / c.radius;
      sum += f * f * (3 - 2 * f) * c.power;   // smoothstep: bright pool, quick falloff, zero at the edge
    }

    const ambient = Game.city?.ambientLight ?? cfg.ambientLight;
    let target = clamp(ambient + sum, 0, 1);
    if (this.crouching) target *= 0.85;     // smaller silhouette
    this._expTarget = target;
    this.lightExposure += (target - this.lightExposure) * Math.min(1, dt * cfg.exposureLerp);
    if (this.lightExposure < 1e-4) this.lightExposure = 0;
  },

  _gatherLights() {
    const cfg = PLAYER_CFG;
    const out = this._lights;
    const prev = new Map();
    for (const c of out) prev.set(c.key, c.vis);
    out.length = 0;

    const px = this._pos.x, py = this._pos.y + 1.2, pz = this._pos.z;
    const push = (x, y, z, intensity, radius, key) => {
      const r = radius > 0.2 ? radius : 10;
      const dx = x - px, dy = y - py, dz = z - pz;
      const d2 = dx * dx + dy * dy + dz * dz;
      const reach = Math.min(r, cfg.lightRange);
      if (d2 > reach * reach) return;
      out.push({
        x, y, z, radius: reach, key,
        power: clamp(Math.sqrt((intensity ?? 1) / 8), 0.25, 1.35),
        dist: Math.sqrt(d2), vis: prev.get(key) ?? 1,
      });
    };

    const cityLights = Game.city?.lights;
    if (Array.isArray(cityLights) && cityLights.length) {
      for (let i = 0; i < cityLights.length; i++) {
        const L = cityLights[i];
        if (!L) continue;
        const p = L.position || L;
        if (L.on === false || L.alive === false || L.broken === true) continue;
        push(p.x, p.y, p.z, L.intensity, L.radius ?? L.distance, L.id ?? ('c' + i));
      }
    } else if (Game.scene) {
      // fallback: whatever real lights are in the scene (lighting.js may own them directly)
      let i = 0;
      Game.scene.traverse((o) => {
        if (!o.isLight || o.isAmbientLight || o.isHemisphereLight || o.isDirectionalLight) return;
        if (!(o.intensity > 0)) return;
        o.getWorldPosition(_v3);
        push(_v3.x, _v3.y, _v3.z, o.intensity, o.distance, o.uuid || ('s' + (i++)));
      });
    }

    out.sort((a, b) => a.dist - b.dist);
    if (out.length > cfg.lightCandidates) out.length = cfg.lightCandidates;
    if (this._lightCursor >= out.length) this._lightCursor = 0;
  },

  // ── vitals ─────────────────────────────────────────────────────────────────
  /** Take damage. Called automatically when the capsule entity is hit. */
  damage(amount, info = {}) {
    if (!this.alive || !(amount > 0)) return;
    this.health -= amount;
    this._hurtT = 0;
    this.lastDamage = { amount, type: info.type || 'blunt', at: performance.now() };
    Game.hud?.onPlayerDamage?.(amount, info);
    Game.fx?.flash?.(0x8a0f12, clamp(amount / 60, 0.1, 0.55));
    if (this.health <= 0) { this.health = 0; this.die(info); }
  },

  heal(amount) {
    if (!this.alive) return;
    this.health = clamp(this.health + amount, 0, this.maxHealth);
  },

  die(info = {}) {
    if (!this.alive) return;
    this.alive = false;
    this.setFiring(false);
    this.dropBody();
    Interact.stopClimb(false);
    this.velocity.set(0, 0, 0);
    this.exitPointerLock();
    Game.audio?.play?.('thud', { position: this._pos, volume: 0.9 });
    try { this.onDeath?.(info); } catch (e) { console.warn('[player] onDeath', e); }
    try { Game.mission?.onPlayerKilled?.(info); } catch (e) { /* mission is parallel work */ }
  },

  _vitals(dt) {
    this._hurtT += dt;
    if (this.alive && this.health < this.maxHealth && this._hurtT > PLAYER_CFG.regenDelay) {
      this.health = clamp(this.health + PLAYER_CFG.regenRate * dt, 0, this.maxHealth);
    }
    if (!this.alive) {
      // slump: drop the eye to the floor so the death view reads
      this._eye += (0.35 - this._eye) * Math.min(1, dt * 3);
      this.eyeHeight = this._eye;
    }
  },

  // ── pointer lock ───────────────────────────────────────────────────────────
  requestPointerLock() {
    const el = inputEl;
    if (!el || typeof document === 'undefined') return false;
    try { el.requestPointerLock(); return true; } catch (e) { return false; }
  },

  exitPointerLock() {
    if (typeof document === 'undefined') return;
    try { document.exitPointerLock?.(); } catch (e) { /* */ }
  },

  releaseInput() {
    for (const k of Object.keys(keys)) keys[k] = false;
    mouseDX = 0; mouseDY = 0;
    this.setFiring(false);
    this.aiming = false;
    Interact.release();
  },

  /** Test/scripting hook: drive the controller without a keyboard. */
  setInput(map) {
    for (const k of Object.keys(map)) keys[k] = !!map[k];
    return this;
  },
  clearInput() { for (const k of Object.keys(keys)) keys[k] = false; return this; },
  look(yaw, pitch) { this.yaw = yaw; this.pitch = pitch ?? this.pitch; this._updateView(); return this; },
};

// ── inventory ────────────────────────────────────────────────────────────────
// An Array (so `inventory.length`, `inventory[0]`, `for..of` all behave) with the few helpers
// loadout.js needs bolted on. Four slots, keys 1..4.
function makeInventory() {
  const inv = [];
  inv.max = 4;

  /** Add by catalogue key — spawns the item if needed. */
  inv.add = (key, opts) => {
    if (!key || !ITEMS[key]) { console.warn('[player] unknown item key: ' + key); return null; }
    const existing = inv.find((r) => r.key === key);
    if (existing) return existing;
    if (inv.length >= inv.max) return null;
    const res = spawnItem(key, { x: 0, y: -900, z: 0 }, opts || {});
    const e = Array.isArray(res) ? res[0] : res;
    if (!e || !e.rb) return null;
    return inv.adopt(e, key);
  };

  /** Take an already-existing world entity into a slot. */
  inv.adopt = (e, key) => {
    if (!e || e.removed) return null;
    const already = inv.find((r) => r.entity === e);
    if (already) return already;
    if (inv.length >= inv.max) return null;
    const k = key || e.spawnKey || e.name || 'item';
    const rec = {
      key: k,
      name: (ITEMS[k] && ITEMS[k].name) || e.name || k,
      icon: (ITEMS[k] && ITEMS[k].icon) || '❔',
      entity: e,
      length: entityLength(e),
      slot: inv.length,
    };
    prepHeld(e);
    inv.push(rec);
    return rec;
  };

  inv.has = (key) => inv.some((r) => r.key === key);
  inv.remove = (key) => {
    const i = inv.findIndex((r) => r.key === key);
    if (i < 0) return false;
    const rec = inv[i];
    if (rec.entity && !rec.entity.removed) Game.remove(rec.entity);
    inv.splice(i, 1);
    inv.forEach((r, n) => { r.slot = n; });
    return true;
  };
  /** Replace the whole loadout in one call — what loadout.js wants. */
  inv.set = (keys) => {
    for (const rec of [...inv]) inv.remove(rec.key);
    for (const k of keys || []) inv.add(k);
    return inv;
  };
  return inv;
}

function entityLength(e) {
  const s = e.shape;
  if (!s) return 0.4;
  if (s.type === 'box' && s.size) return Math.max(s.size[0], s.size[1], s.size[2]);
  if (s.halfHeight != null) return s.halfHeight * 2;
  if (s.radius != null) return s.radius * 2;
  return 0.4;
}

/** Turn a world item into something the player can hold: kinematic, weightless, friendly-fire safe. */
function prepHeld(e) {
  try {
    e.rb.setBodyType(RAPIER.RigidBodyType.KinematicPositionBased, true);
    e.rb.setGravityScale(0, false);
  } catch (err) { /* older rapier */ }
  e.owner = carrier;                                  // bullets ignore the shooter's owner's limbs
  e.userData.heldByPlayer = true;
  e.destructible = false;
  // wrap the weapon's own fire-control tick so we can tell whether it is being dispatched
  const ud = e.userData;
  if (e.onUpdate && !ud._nfOrigUpdate) {
    ud._nfOrigUpdate = e.onUpdate;
    ud._nfTick = performance.now();
    e.onUpdate = (dt) => { ud._nfTick = performance.now(); ud._nfOrigUpdate(dt); };
  }
}

function holster(rec) {
  const e = rec && rec.entity;
  if (!e || e.removed) return;
  try {
    e.rb.setTranslation({ x: 0, y: -900, z: 0 }, false);
    e.rb.setNextKinematicTranslation({ x: 0, y: -900, z: 0 });
    e.rb.setEnabled(false);
  } catch (err) { /* */ }
  if (e.object3d) e.object3d.visible = false;
}

function unholster(rec) {
  const e = rec && rec.entity;
  if (!e || e.removed) return;
  try { e.rb.setEnabled(true); } catch (err) { /* */ }
  if (e.object3d) e.object3d.visible = true;
  prepHeld(e);
}

// ── helpers ──────────────────────────────────────────────────────────────────
/** One NaN in the desired translation makes rapier return zero movement on every axis. */
function sanitize(d) {
  if (!Number.isFinite(d.x)) d.x = 0;
  if (!Number.isFinite(d.y)) d.y = 0;
  if (!Number.isFinite(d.z)) d.z = 0;
}

function accelerate(vel, wishDir, wishSpeed, accel, dt) {
  const cur = vel.x * wishDir.x + vel.z * wishDir.z;
  const add = wishSpeed - cur;
  if (add <= 0) return;
  let a = accel * dt * wishSpeed;
  if (a > add) a = add;
  vel.x += wishDir.x * a;
  vel.z += wishDir.z * a;
}

function weaponNoise(rec, w) {
  if (!rec) return 0.8;
  const key = rec.key || '';
  if (/silenc|suppress|sup_|_sup/i.test(key) || w?.suppressed || rec.entity?.userData?.suppressed) return 0.18;
  if (w && typeof w.noise === 'number') return clamp(w.noise, 0, 1);
  if (w && w.kind === 'melee') return 0.12;
  return WEAPON_NOISE[key] ?? 0.85;
}

function bladeEquipped() {
  const e = heldRec && heldRec.entity;
  if (!e || e.removed) return false;
  const m = e.userData.melee;
  return !!(m && (m.sharpness ?? 0) > 0.4);
}

/** Has this ragdoll's AI agent already clocked us? Null-safe: no AI module means no witnesses. */
function targetAware(rag) {
  const ai = Game.ai;
  if (!ai) return false;
  const agents = ai.agents;
  if (!Array.isArray(agents)) return false;
  for (const a of agents) {
    if (!a) continue;
    const r = a.ragdoll || a.body || a.rag || a.human;
    if (r !== rag) continue;
    const st = a.state || a.mode;
    if (st === 'alerted' || st === 'combat') return true;
    // 'searching' means they lost you: creeping up behind one is still fair game, so the
    // awareness meter (ai.js publishes `awareness = max(detectionMeter, suspicion)`) decides.
    const d = a.awareness ?? a.detection ?? a.meter ?? 0;
    return d > 0.55;
  }
  return false;
}

export default Player;
