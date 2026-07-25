// src/ballistics.js
// Real projectiles. Bullets are physical entities that are swept forward with a raycast every
// frame (a 780 m/s round covers 13 m in a 60 Hz tick, so contact events are useless), then the
// first hit along that segment is resolved by hand: deform, penetrate, ricochet or stop.
//
//   import { fireBullet, updateBallistics, BULLETS } from './ballistics.js';
//
// main.js only has to call `updateBallistics(dt)` once per frame. If it never does, every bullet
// drives itself from its own `entity.onUpdate(dt)` (which main.js already dispatches), so the
// system works either way — the first call to updateBallistics() switches bullets out of
// self-driving mode so nothing is ever stepped twice.
import * as THREE from 'three';
import { Game } from './game.js';
import { RAPIER, world, entityForCollider, CFG, fixedJoint, removeJoint } from './physics.js';
import { mat } from './materials.js';

// ── tuning ───────────────────────────────────────────────────────────────────
export const BALLISTICS = {
  maxBullets: 120,        // hard global cap: live + spent, oldest recycled first
  spentLife: 6.5,         // seconds a stopped round lingers as debris
  maxLife: 10,            // seconds a round may stay in flight
  maxSegment: 22,         // metres per integration substep
  maxSubsteps: 6,
  airDensity: 1.225,
  penConstant: 100,       // joules per (hardness^1.5 * toughness * metre * reference-area)
  refArea: Math.PI * 0.00395 * 0.00395,  // 7.9 mm frontal area — the yardstick for penetration
  tissueDrag: 3.0,        // how fast energy bleeds off while traversing a material
  deformGain: 1.35,
  knockGain: 1.0,
  minEnergy: 4,           // joules below which a round is spent
};

// metres of travel a body stays un-hittable after a round has punched through it
const REHIT_CLEAR = 1.5;

const _tmp = new THREE.Vector3();
const _tmp2 = new THREE.Vector3();
const _tmp3 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _AXIS_Y = new THREE.Vector3(0, 1, 0);

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rand = (a, b) => a + Math.random() * (b - a);

// ── raycast sweep (allocation-free; physics.js's raycast() builds a Set per call) ────────────
let _ray = null;
const _rayO = { x: 0, y: 0, z: 0 };
const _rayD = { x: 0, y: 0, z: 0 };
let _skip = null;      // array of entities to ignore
let _only = null;      // restrict to a single entity

function _pred(col) {
  if (col.isSensor()) return false;
  const e = entityForCollider(col.handle);
  if (_only) return e === _only;
  if (_skip && e) {
    for (let i = 0; i < _skip.length; i++) if (_skip[i] === e) return false;
  }
  return true;
}

const _hit = {
  entity: null, collider: null, distance: 0,
  point: new THREE.Vector3(), normal: new THREE.Vector3(),
};

/** Cast from (ox,oy,oz) along a normalised (dx,dy,dz). Returns a SHARED hit record or null. */
function sweep(ox, oy, oz, dx, dy, dz, maxDist, skip, only) {
  if (!world || !(maxDist > 0)) return null;
  if (!_ray) _ray = new RAPIER.Ray(_rayO, _rayD);
  _rayO.x = ox; _rayO.y = oy; _rayO.z = oz;
  _rayD.x = dx; _rayD.y = dy; _rayD.z = dz;
  _skip = skip || null; _only = only || null;
  let h = null;
  try {
    h = world.castRayAndGetNormal(_ray, maxDist, true, undefined, undefined, undefined, undefined, _pred);
  } catch (e) { h = null; }
  _skip = null; _only = null;
  if (!h) return null;
  const d = h.timeOfImpact;
  _hit.entity = entityForCollider(h.collider.handle) || null;
  _hit.collider = h.collider;
  _hit.distance = d;
  _hit.point.set(ox + dx * d, oy + dy * d, oz + dz * d);
  _hit.normal.set(h.normal.x, h.normal.y, h.normal.z);
  return _hit;
}

/**
 * Sweep an arbitrary entity (rocket, grenade) from `prev` to where it is now so it cannot
 * tunnel through thin geometry. Returns a fresh {entity, point, normal, distance} or null.
 */
export function sweepEntity(ent, prev, exclude) {
  if (!ent || ent.removed) return null;
  const t = ent.rb.translation();
  _tmp.set(t.x - prev.x, t.y - prev.y, t.z - prev.z);
  const dist = _tmp.length();
  if (dist < 1e-4) return null;
  _tmp.divideScalar(dist);
  const skip = _skipBuf; skip.length = 0; skip.push(ent);
  if (exclude) { if (Array.isArray(exclude)) for (const e of exclude) skip.push(e); else skip.push(exclude); }
  const h = sweep(prev.x, prev.y, prev.z, _tmp.x, _tmp.y, _tmp.z, dist, skip, null);
  if (!h) return null;
  return {
    entity: h.entity, distance: h.distance,
    point: h.point.clone(), normal: h.normal.clone(), dir: _tmp.clone(),
  };
}
const _skipBuf = [];

// ── pooled visuals ───────────────────────────────────────────────────────────
// One tapered cylinder along +Y reused by every kinetic round; the mesh is stretched along the
// travel axis so a round in flight reads as a streak, and squashed flat once it mushrooms.
let _slugGeo = null;
function slugGeometry() {
  if (!_slugGeo) {
    _slugGeo = new THREE.CylinderGeometry(0.22, 0.5, 1, 8, 1);
    _slugGeo.translate(0, -0.15, 0);   // nose slightly ahead of centre
  }
  return _slugGeo;
}

// deformation buckets: bright copper jacket -> dark scuffed lead splash
const _slugMats = [];
function slugMaterials() {
  if (_slugMats.length) return _slugMats;
  const defs = [
    [0xffcf8a, 0.22, 0.95, 0x5a3410],
    [0xc79055, 0.36, 0.85, 0x2a1706],
    [0x8f7048, 0.52, 0.7, 0x120b04],
    [0x5d5148, 0.7, 0.5, 0x000000],
    [0x36322f, 0.88, 0.35, 0x000000],
  ];
  for (const [color, roughness, metalness, emissive] of defs) {
    _slugMats.push(new THREE.MeshStandardMaterial({
      color, roughness, metalness, emissive, emissiveIntensity: 1,
    }));
  }
  return _slugMats;
}

const _meshPools = new Map();   // key -> THREE.Object3D[]
function takeMesh(key, factory) {
  let pool = _meshPools.get(key);
  if (!pool) { pool = []; _meshPools.set(key, pool); }
  const m = pool.pop();
  if (m) {
    m.visible = true;
    m.scale.set(1, 1, 1);
    m.position.set(0, 0, 0);
    m.quaternion.identity();
    return m;
  }
  const made = factory();
  made.traverse?.((o) => { if (o.isMesh) { o.castShadow = false; o.receiveShadow = false; } });
  return made;
}
function giveMesh(key, mesh) {
  if (!mesh) return;
  if (mesh.parent) mesh.parent.remove(mesh);
  mesh.visible = false;
  let pool = _meshPools.get(key);
  if (!pool) { pool = []; _meshPools.set(key, pool); }
  if (pool.length < 48) pool.push(mesh);
}

function makeSlugMesh() {
  const m = new THREE.Mesh(slugGeometry(), slugMaterials()[0]);
  m.castShadow = false; m.receiveShadow = false;
  m.frustumCulled = false;
  return m;
}

// ── bullet records (pooled) ──────────────────────────────────────────────────
export const BULLETS = [];
const _recPool = [];
let _seq = 1;
// Heartbeat from the central driver. main.js calls updateBallistics() every frame, but it does
// so inside safe() and after the per-entity onUpdate pass, so a one-way "main is driving" latch
// would freeze every round in mid-air the moment that call threw or got reordered. Instead each
// bullet self-drives from its own onUpdate whenever this heartbeat has gone stale, which means
// rounds keep flying whether or not the integrator ever wires updateBallistics() up.
let _centralTick = 0;
const CENTRAL_TIMEOUT = 250;   // ms without a central call before bullets drive themselves

function takeRecord() {
  const b = _recPool.pop();
  if (b) return b;
  return {
    id: 0, ent: null, mesh: null, meshKey: 'slug',
    pos: new THREE.Vector3(), prev: new THREE.Vector3(), vel: new THREE.Vector3(),
    spinAxis: new THREE.Vector3(0, 1, 0), spinRate: 0, spinAngle: 0,
    ignore: [],
    mass: 0.008, caliber: 0.0079, cd0: 0.3, dragK: 0,
    damage: 30, knock: 2, e0: 1, gravityScale: 1,
    deform: 0, age: 0, spentAge: 0, state: 'live',
    kind: 'bullet', shooter: null, source: null,
    tracer: false, pin: false, pull: 0, joint: null,
    stretch: 1, hits: 0, ricochets: 0, lastImpactEnergy: null,
    dist: 0, penList: [],
    alignY: true, onStop: null,
  };
}

function releaseRecord(b) {
  b.ent = null; b.mesh = null; b.shooter = null; b.source = null;
  b.joint = null; b.onStop = null; b.ignore.length = 0;
  if (_recPool.length < BALLISTICS.maxBullets + 16) _recPool.push(b);
}

// ── public: fire ─────────────────────────────────────────────────────────────
/**
 * fireBullet({origin, dir, speed, mass, caliber, damage, shooter, kind, ...})
 * Returns the bullet Entity (or null if the world isn't up yet).
 */
export function fireBullet(opts) {
  if (!world || !opts || !opts.origin || !opts.dir) return null;

  const kind = opts.kind || 'bullet';
  const preset = PRESETS[kind] || PRESETS.bullet;

  const speed = opts.speed ?? preset.speed;
  const mass = opts.mass ?? preset.mass;
  const caliber = opts.caliber ?? preset.caliber;

  const dir = _tmp.set(opts.dir.x, opts.dir.y, opts.dir.z);
  if (dir.lengthSq() < 1e-9) return null;
  dir.normalize();
  const spread = opts.spread || 0;
  if (spread > 0) {
    dir.x += rand(-spread, spread);
    dir.y += rand(-spread, spread);
    dir.z += rand(-spread, spread);
    dir.normalize();
  }

  recycleIfFull();

  const b = takeRecord();
  b.id = _seq++;
  b.kind = kind;
  b.mass = mass;
  b.caliber = caliber;
  b.cd0 = opts.drag ?? preset.drag;
  b.damage = opts.damage ?? preset.damage;
  b.knock = opts.knock ?? preset.knock;
  b.gravityScale = opts.gravityScale ?? preset.gravityScale;
  b.deform = 0;
  b.age = 0; b.spentAge = 0; b.hits = 0;
  b.ricochets = 0;                 // records are pooled — every counter must be reset here
  b.lastImpactEnergy = null;
  b.dist = 0;
  b.penList.length = 0;
  b.state = 'live';
  b.tracer = opts.tracer != null ? (Math.random() < opts.tracer) : false;
  b.pin = !!opts.pin;
  b.pull = opts.pull || 0;
  b.joint = null;
  b.onStop = opts.onStop || null;
  b.shooter = opts.shooter || null;
  b.source = opts.source || opts.shooter || null;
  b.spinAngle = 0;
  b.spinRate = 0;
  b.spinAxis.set(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize();
  b.e0 = 0.5 * mass * speed * speed;

  const off = opts.offset ?? preset.offset;
  b.pos.set(opts.origin.x + dir.x * off, opts.origin.y + dir.y * off, opts.origin.z + dir.z * off);
  b.prev.copy(b.pos);
  b.vel.copy(dir).multiplyScalar(speed);

  b.meshKey = opts.meshKey || preset.meshKey || 'slug';
  b.alignY = opts.alignY !== false;
  b.mesh = takeMesh(b.meshKey, opts.meshFactory || preset.meshFactory || makeSlugMesh);
  b.stretch = opts.stretch ?? preset.stretch ?? 1;

  const r = opts.colliderRadius ?? preset.colliderRadius;
  const ent = Game.createEntity({
    shape: { type: 'sphere', radius: r },
    position: { x: b.pos.x, y: b.pos.y, z: b.pos.z },
    material: opts.material || preset.material,
    name: preset.name, kind: 'debris',
    tags: ['bullet', 'projectile'],
    mesh: b.mesh, sensor: true, ccd: true,
    // rapier densities in this game are tuned-light; keep the *body* light and consistent with
    // everything else, the real ballistic mass lives on the record and drives the trajectory
    density: clamp(mass / ((4 / 3) * Math.PI * r * r * r), 0.05, 8),
    destructible: false, health: 1e6,
    linearDamping: 0, angularDamping: 0.2,
  });
  ent.object3d?.traverse?.((o) => { if (o.isMesh) { o.castShadow = false; o.receiveShadow = false; } });
  ent.userData.bullet = b;
  ent.userData.shooter = b.shooter;
  try { ent.rb.setGravityScale(0, false); } catch (e) { /* older rapier */ }
  b.ent = ent;

  b.ignore.length = 0;
  b.ignore.push(ent);
  if (b.shooter) b.ignore.push(b.shooter);
  if (opts.ignore) {
    if (Array.isArray(opts.ignore)) for (const e of opts.ignore) { if (e) b.ignore.push(e); }
    else b.ignore.push(opts.ignore);
  }
  // never hit the ragdoll that is holding the gun with its own muzzle
  if (b.shooter && b.shooter.owner && b.shooter.owner.limbs) {
    for (const l of b.shooter.owner.limbs) if (l) b.ignore.push(l);
  }

  updateDrag(b);
  applyVisual(b);

  // Self-driving: if main.js never calls updateBallistics(), this keeps the round alive because
  // main.js already dispatches entity.onUpdate() every frame.
  ent.onUpdate = (dt) => {
    if (performance.now() - _centralTick < CENTRAL_TIMEOUT) return;   // updateBallistics has it
    stepBullet(b, dt);
  };

  BULLETS.push(b);
  return ent;
}

// per-kind defaults
const PRESETS = {
  bullet: {
    speed: 780, mass: 0.008, caliber: 0.0079, drag: 0.30, damage: 40, knock: 2.0,
    gravityScale: 1, offset: 0.12, colliderRadius: 0.018, material: 'metal',
    name: 'Bullet', meshKey: 'slug', stretch: 1, meshFactory: makeSlugMesh,
  },
  pellet: {
    speed: 400, mass: 0.0035, caliber: 0.0084, drag: 0.47, damage: 14, knock: 1.1,
    gravityScale: 1, offset: 0.12, colliderRadius: 0.014, material: 'metal',
    name: 'Pellet', meshKey: 'slug', stretch: 0.55, meshFactory: makeSlugMesh,
  },
  nail: {
    speed: 95, mass: 0.02, caliber: 0.004, drag: 0.6, damage: 34, knock: 1.2,
    gravityScale: 1, offset: 0.2, colliderRadius: 0.016, material: 'metal',
    name: 'Nail', meshKey: 'nail', stretch: 0, meshFactory: makeSlugMesh,
  },
  harpoon: {
    speed: 62, mass: 1.1, caliber: 0.045, drag: 0.5, damage: 130, knock: 6,
    gravityScale: 1, offset: 0.5, colliderRadius: 0.05, material: 'metal',
    name: 'Harpoon', meshKey: 'harpoon', stretch: 0, meshFactory: makeSlugMesh,
  },
};

function updateDrag(b) {
  const area = Math.PI * (b.caliber * 0.5) * (b.caliber * 0.5) * (1 + 3.2 * b.deform);
  const cd = b.cd0 * (1 + 2.2 * b.deform);
  b.dragK = 0.5 * BALLISTICS.airDensity * cd * area / Math.max(1e-5, b.mass);
}

// ── visuals ──────────────────────────────────────────────────────────────────
function applyVisual(b) {
  const mesh = b.mesh;
  if (!mesh) return;
  if (b.stretch > 0) {
    const speed = b.vel.length();
    const len = clamp(speed * 0.0055, 0.045, 0.55) * b.stretch * (1 - 0.72 * b.deform);
    const rad = b.caliber * (1.6 + 3.6 * b.deform);
    mesh.scale.set(rad, Math.max(rad * 0.9, len), rad);
    if (mesh.isMesh) {
      const mats = slugMaterials();
      mesh.material = mats[Math.min(mats.length - 1, Math.floor(b.deform * mats.length))];
    }
  }
  orient(b);
}

function orient(b) {
  if (!b.ent || b.ent.removed) return;
  if (b.deform > 0.12 && b.state === 'live') {
    // deformed rounds tumble instead of flying nose-first
    b.spinAngle += b.spinRate;
    _q.setFromAxisAngle(b.spinAxis, b.spinAngle);
  } else if (b.alignY) {
    const speed = b.vel.length();
    if (speed > 1e-4) {
      _tmp3.copy(b.vel).divideScalar(speed);
      _q.setFromUnitVectors(_AXIS_Y, _tmp3);
    } else return;
  } else return;
  try { b.ent.rb.setRotation({ x: _q.x, y: _q.y, z: _q.z, w: _q.w }, false); } catch (e) { /* gone */ }
  if (b.mesh) b.mesh.quaternion.copy(_q);
}

// ── stepping ─────────────────────────────────────────────────────────────────
/** Call once per frame from main.js: `updateBallistics(dt)`. Optional — bullets self-drive. */
export function updateBallistics(dt) {
  _centralTick = performance.now();
  if (!(dt > 0)) return;
  if (dt > 0.1) dt = 0.1;
  for (let i = BULLETS.length - 1; i >= 0; i--) stepBullet(BULLETS[i], dt);
}

function stepBullet(b, dt) {
  if (!b || !b.ent || b.ent.removed) { if (b) kill(b); return; }
  if (!(dt > 0)) return;
  if (dt > 0.1) dt = 0.1;

  if (b.state !== 'live') {
    b.spentAge += dt;
    if (b.state === 'spent' && b.spentAge > BALLISTICS.spentLife) kill(b);
    else if (b.state === 'stuck' && b.spentAge > BALLISTICS.spentLife * 2.4) kill(b);
    else if (b.ent.rb.translation().y < -12) kill(b);
    return;
  }

  b.age += dt;
  if (b.age > BALLISTICS.maxLife) { kill(b); return; }

  b.prev.copy(b.pos);

  // substep by distance so drag/gravity stay accurate over a long frame
  const frameDist = b.vel.length() * dt;
  let n = Math.ceil(frameDist / BALLISTICS.maxSegment);
  if (!(n >= 1)) n = 1;
  if (n > BALLISTICS.maxSubsteps) n = BALLISTICS.maxSubsteps;
  const h = dt / n;

  const g = CFG.gravity * b.gravityScale;

  for (let s = 0; s < n && b.state === 'live'; s++) {
    const v = b.vel;
    const speed = v.length();
    if (speed < 1e-3) { stop(b, b.pos, null); return; }

    // a = gravity + quadratic drag  (dedicated vectors: damage callbacks can re-enter this file)
    const kdrag = b.dragK * speed;
    _acc.set(-v.x * kdrag, g - v.y * kdrag, -v.z * kdrag);

    // deformed rounds wobble as they tumble
    if (b.deform > 0.15) {
      const j = b.deform * speed * 0.9;
      _acc.x += rand(-j, j); _acc.y += rand(-j, j); _acc.z += rand(-j, j);
    }

    _delta.copy(v).multiplyScalar(h).addScaledVector(_acc, 0.5 * h * h);   // Δp
    const segLen = _delta.length();

    if (segLen > 1e-6) {
      _segDir.copy(_delta).divideScalar(segLen);
      const hit = sweep(b.pos.x, b.pos.y, b.pos.z, _segDir.x, _segDir.y, _segDir.z, segLen, b.ignore, null);
      if (hit) {
        // consume the shared hit record immediately — the next sweep overwrites it
        const hEnt = hit.entity;
        _hitPoint.copy(hit.point);
        _hitNormal.copy(hit.normal);
        // advance velocity over the part of the step actually flown
        const frac = hit.distance / segLen;
        b.vel.addScaledVector(_acc, h * frac);
        b.pos.copy(_hitPoint);
        b.dist += hit.distance;
        expirePenetrations(b);
        resolveHit(b, hEnt, _hitPoint, _hitNormal, _segDir);
        if (b.state !== 'live') break;
        continue;
      }
    }

    b.pos.add(_delta);
    b.vel.addScaledVector(_acc, h);
    b.dist += segLen;
    expirePenetrations(b);
  }

  if (b.state !== 'live') return;

  if (b.pos.y < -14 || b.pos.lengthSq() > 250000) { kill(b); return; }

  // push the body to where we integrated it to
  try {
    b.ent.rb.setTranslation({ x: b.pos.x, y: b.pos.y, z: b.pos.z }, false);
    b.ent.rb.setLinvel({ x: b.vel.x, y: b.vel.y, z: b.vel.z }, false);
  } catch (e) { kill(b); return; }
  if (b.mesh) b.mesh.position.copy(b.pos);
  applyVisual(b);

  if (b.tracer && Game.fx && Game.fx.tracer) {
    try { Game.fx.tracer(b.prev, b.pos); } catch (e) { /* fx optional */ }
  }
}

/** Let a body become hittable again once the round has carried well clear of it. */
function expirePenetrations(b) {
  const list = b.penList;
  for (let i = list.length - 1; i >= 0; i--) {
    if (b.dist < list[i].until) continue;
    const j = b.ignore.indexOf(list[i].ent);
    if (j >= 0) b.ignore.splice(j, 1);
    list.splice(i, 1);
  }
}

const _hitPoint = new THREE.Vector3();
const _hitNormal = new THREE.Vector3();
const _dirIn = new THREE.Vector3();
const _exit = new THREE.Vector3();
const _acc = new THREE.Vector3();
const _delta = new THREE.Vector3();
const _segDir = new THREE.Vector3();
const _ric = new THREE.Vector3();

// ── impact resolution ────────────────────────────────────────────────────────
function resolveHit(b, ent, point, normal, dir) {
  b.hits++;
  _dirIn.copy(dir);

  const m = ent && ent.material ? ent.material : mat('concrete');
  const hard = clamp(m.hardness ?? 0.5, 0.02, 1);
  const tough = m.toughness ?? 100;
  const dens = m.density ?? 1;

  // normal must face back toward the incoming round
  if (normal.dot(_dirIn) > 0) normal.negate();
  const cosI = clamp(-_dirIn.dot(normal), 0, 1);

  const speedIn = b.vel.length();
  const E = 0.5 * b.mass * speedIn * speedIn;

  if (E < BALLISTICS.minEnergy) { stop(b, point, ent); return; }

  const thickness = thicknessOf(ent, point, _dirIn);

  // ── ricochet: shallow angle onto something hard ────────────────────────────
  const shallow = cosI < 0.4;
  const hardEnough = hard >= 0.45 && !m.gore;
  if (shallow && hardEnough && b.deform < 0.92 && E > 25 &&
      Math.random() < ((0.4 - cosI) / 0.4) * hard * 1.15) {
    ricochet(b, ent, point, normal, E, hard, m, thickness);
    return;
  }

  // ── penetration budget ────────────────────────────────────────────────────
  const area = Math.PI * (b.caliber * 0.5) * (b.caliber * 0.5) * (1 + 3.2 * b.deform);
  const obliquity = 1 / Math.max(0.25, cosI);      // angled plate is effectively thicker
  const Ereq = Math.pow(hard, 1.5) * tough * thickness * obliquity *
    (area / BALLISTICS.refArea) * BALLISTICS.penConstant;

  let penetrated = E > Ereq;
  let Eout = 0;
  if (penetrated) {
    Eout = E - Ereq;
    const traverse = 1 - Math.exp(-thickness * dens * BALLISTICS.tissueDrag);
    Eout *= (1 - traverse);
    if (Eout < BALLISTICS.minEnergy * 2) { penetrated = false; Eout = 0; }
  }

  const deposited = E - Eout;

  // ── deformation ───────────────────────────────────────────────────────────
  // scales with the energy arriving and how hard (and how substantial) the target is:
  // concrete flattens the round into a disc, steel splashes it, flesh barely marks it.
  const before = b.deform;
  const d = clamp((E / Math.max(1, b.e0)) * Math.pow(hard, 1.6) *
    Math.min(1, thickness / 0.05) * BALLISTICS.deformGain, 0, 1);
  b.deform = clamp(b.deform + d, 0, 1);
  if (b.deform > before) {
    updateDrag(b);
    b.spinRate = 0.35 + b.deform * 1.1;
    b.spinAxis.set(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize();
  }
  b.lastImpactEnergy = E;

  // ── damage ────────────────────────────────────────────────────────────────
  if (ent && !ent.removed) {
    const amount = b.damage * (deposited / Math.max(1, b.e0)) * (1 + b.deform * 0.6);
    try {
      ent.damage(amount, {
        type: 'bullet',
        point: point.clone(),
        normal: normal.clone(),
        dir: _dirIn.clone(),
        energy: E,
        caliber: b.caliber,
        penetrated,
        source: b.source,
      });
    } catch (e) { console.warn('bullet damage', e); }

    // knockback proportional to the energy actually dumped into the target
    if (!ent.isStatic) {
      const kn = b.knock * BALLISTICS.knockGain * clamp(deposited / Math.max(1, b.e0), 0, 1.2);
      const tm = ent.mass || 1;
      _tmp2.copy(_dirIn).multiplyScalar(kn * tm);
      try { ent.applyImpulse(_tmp2, point); } catch (e) { /* fixed body */ }
    }
  }

  impactFx(b, ent, point, normal, m, deposited, penetrated, thickness);

  if (!penetrated) { stop(b, point, ent); return; }

  // ── through and through ───────────────────────────────────────────────────
  const speedOut = Math.sqrt(2 * Eout / b.mass);
  // slight deflection, worse the more the round is chewed up
  const defl = 0.015 + b.deform * 0.1 + hard * 0.05;
  _tmp3.copy(_dirIn);
  _tmp3.x += rand(-defl, defl); _tmp3.y += rand(-defl, defl); _tmp3.z += rand(-defl, defl);
  _tmp3.normalize();
  b.vel.copy(_tmp3).multiplyScalar(speedOut);

  // step out past the far face
  const step = thickness + Math.max(0.01, b.caliber * 2);
  _exit.copy(point).addScaledVector(_tmp3, step);
  b.pos.copy(_exit);
  // One pass through a body is ONE wound, not one per sub-collider. `thickness` is only a chord
  // estimate, and a limb built from several colliders (or a capsule struck off-centre) would
  // otherwise be re-entered and re-resolved several times over — which shows up downstream as
  // one bullet resolving half a dozen separate organ hits. Suppress this body for the next
  // stretch of travel instead of trying to prove geometrically that we are clear of it.
  if (ent && !ent.removed) {
    b.penList.push({ ent, until: b.dist + REHIT_CLEAR });
    b.ignore.push(ent);
  }

  // exit wound
  if (m.gore && Game.fx) {
    try {
      Game.fx.blood?.(_exit, _tmp3, clamp(deposited * 0.02, 4, 26));
      Game.fx.bloodPool?.(_exit);
    } catch (e) { /* fx optional */ }
  } else if (Game.fx) {
    try { Game.fx.debris?.(_exit, ent ? ent.materialKey : 'concrete', 2); } catch (e) { /* */ }
  }
}

function ricochet(b, ent, point, normal, E, hard, m, thickness) {
  const speedIn = b.vel.length();
  // reflect, keeping most of the tangential component
  const vn = b.vel.dot(normal);
  _ric.copy(b.vel).addScaledVector(normal, -2 * vn);
  const retain = clamp(0.42 + 0.3 * (1 - hard), 0.25, 0.75);
  _ric.normalize();
  const scatter = 0.06 + b.deform * 0.12;
  _ric.x += rand(-scatter, scatter); _ric.y += rand(-scatter, scatter); _ric.z += rand(-scatter, scatter);
  _ric.normalize();
  const speedOut = speedIn * retain;
  b.vel.copy(_ric).multiplyScalar(speedOut);

  const Eout = 0.5 * b.mass * speedOut * speedOut;
  const deposited = E - Eout;

  const before = b.deform;
  b.deform = clamp(b.deform + (E / Math.max(1, b.e0)) * Math.pow(hard, 1.6) * 0.45, 0, 1);
  if (b.deform > before) {
    updateDrag(b);
    b.spinRate = 0.4 + b.deform * 1.2;
    b.spinAxis.set(rand(-1, 1), rand(-1, 1), rand(-1, 1)).normalize();
  }

  if (ent && !ent.removed) {
    const amount = b.damage * (deposited / Math.max(1, b.e0)) * 0.5;
    try {
      ent.damage(amount, {
        type: 'bullet', point: point.clone(), normal: normal.clone(), dir: _dirIn.clone(),
        energy: E, caliber: b.caliber, penetrated: false, source: b.source,
      });
    } catch (e) { /* ignore */ }
  }

  b.pos.copy(point).addScaledVector(_ric, Math.max(0.02, b.caliber * 4));

  if (Game.fx) {
    try {
      Game.fx.spark?.(point, normal, 7);
      Game.fx.decal?.(point, normal, 0x1a1a1a, b.caliber * 10);
    } catch (e) { /* */ }
  }
  try {
    Game.audio?.play?.('metal', { position: point, volume: 0.5, pitch: 1.7 + Math.random() * 0.5 });
  } catch (e) { /* */ }
  b.ricochets = (b.ricochets || 0) + 1;
  if (b.ricochets > 4 || speedOut < 12) stop(b, b.pos, null);
}

/** How much material lies along `dir` inside `ent` starting at `point`. */
function thicknessOf(ent, point, dir) {
  if (!ent) return 0.05;
  const probe = 4;
  const h = sweep(
    point.x + dir.x * probe, point.y + dir.y * probe, point.z + dir.z * probe,
    -dir.x, -dir.y, -dir.z, probe - 1e-4, null, ent,
  );
  if (h && h.entity === ent) return clamp(probe - h.distance, 0.004, probe);
  // fall back to a cube-root of volume estimate
  const v = ent.volume || 0.05;
  return clamp(Math.cbrt(v), 0.01, 2);
}

function impactFx(b, ent, point, normal, m, deposited, penetrated, thickness) {
  if (!Game.fx) return;
  try {
    Game.fx.impact?.(point, normal, ent ? ent.materialKey : 'concrete', clamp(deposited * 0.06, 2, 60));
    if (m.gore) {
      Game.fx.blood?.(point, _dirIn, clamp(deposited * 0.03, 5, 30));
    } else {
      Game.fx.spark?.(point, normal, penetrated ? 3 : 5);
      Game.fx.decal?.(point, normal, 0x131313, b.caliber * (penetrated ? 9 : 13));
      if (deposited > 300) Game.fx.debris?.(point, ent ? ent.materialKey : 'concrete', 3);
    }
  } catch (e) { /* fx optional */ }
  try {
    Game.audio?.play?.(m.hitSound || 'thud', {
      position: point, volume: clamp(deposited / 900, 0.18, 1),
      pitch: 0.85 + Math.random() * 0.4,
    });
  } catch (e) { /* */ }
}

// ── end of life ──────────────────────────────────────────────────────────────
function stop(b, point, ent) {
  if (b.state !== 'live') return;
  b.pos.copy(point);
  b.state = 'spent';
  b.spentAge = 0;

  const e = b.ent;
  if (!e || e.removed) { kill(b); return; }

  // hand the round back to rapier as ordinary debris
  try {
    e.rb.setTranslation({ x: b.pos.x, y: b.pos.y, z: b.pos.z }, true);
    e.rb.setGravityScale(1, true);
    const s = clamp(b.vel.length() * 0.05, 0, 3);
    _tmp2.copy(b.vel);
    if (_tmp2.lengthSq() > 1e-6) _tmp2.normalize().multiplyScalar(s);
    e.rb.setLinvel({ x: _tmp2.x, y: _tmp2.y, z: _tmp2.z }, true);
    e.rb.setAngvel({ x: rand(-8, 8), y: rand(-8, 8), z: rand(-8, 8) }, true);
    for (const c of e.colliders) { try { c.setSensor(false); } catch (err) { /* */ } }
  } catch (err) { kill(b); return; }

  // shrink the streak down to a slug lying on the ground
  if (b.mesh && b.stretch > 0) {
    const rad = b.caliber * (1.7 + 3.8 * b.deform);
    b.mesh.scale.set(rad, Math.max(rad * 0.55, b.caliber * 2.6 * (1 - 0.6 * b.deform)), rad);
    if (b.mesh.isMesh) {
      const mats = slugMaterials();
      b.mesh.material = mats[Math.min(mats.length - 1, Math.floor(b.deform * mats.length))];
    }
  }

  // pin into whatever it stopped in (nails, harpoons)
  if (b.pin && ent && !ent.removed && !ent.isStatic) {
    try {
      const t = ent.rb.translation(), r = ent.rb.rotation();
      _q.set(r.x, r.y, r.z, r.w).invert();
      _tmp2.set(b.pos.x - t.x, b.pos.y - t.y, b.pos.z - t.z).applyQuaternion(_q);
      b.joint = fixedJoint(e, ent, [0, 0, 0], [_tmp2.x, _tmp2.y, _tmp2.z]);
      b.state = 'stuck';
    } catch (err) { b.joint = null; }
  }

  if (b.pull && ent && !ent.removed && !ent.isStatic && b.shooter && !b.shooter.removed) {
    try {
      _tmp2.copy(b.shooter.position).sub(ent.position);
      const d = _tmp2.length() || 1;
      _tmp2.divideScalar(d).multiplyScalar(clamp(d * 0.9, 3, 16) * (ent.mass || 1));
      ent.applyImpulse(_tmp2, b.pos);
    } catch (err) { /* */ }
  }

  if (b.onStop) { try { b.onStop(b, ent); } catch (err) { /* */ } }
}

function kill(b) {
  const i = BULLETS.indexOf(b);
  if (i >= 0) BULLETS.splice(i, 1);
  if (b.joint) { try { removeJoint(b.joint); } catch (e) { /* */ } b.joint = null; }
  const e = b.ent;
  const mesh = b.mesh;
  const key = b.meshKey;
  if (e && !e.removed) { e.onUpdate = null; try { Game.remove(e); } catch (err) { /* */ } }
  giveMesh(key, mesh);
  releaseRecord(b);
}

function recycleIfFull() {
  const cap = BALLISTICS.maxBullets;
  if (BULLETS.length < cap) return;
  // spent rounds first (oldest), then the oldest round in flight
  let idx = -1, best = -1;
  for (let i = 0; i < BULLETS.length; i++) {
    const b = BULLETS[i];
    if (b.state !== 'live' && b.spentAge > best) { best = b.spentAge; idx = i; }
  }
  if (idx < 0) idx = 0;   // BULLETS is append-ordered, so [0] is the oldest
  kill(BULLETS[idx]);
  while (BULLETS.length >= cap) kill(BULLETS[0]);
}

/** Drop every round on the floor — used by "clear world" style commands and tests. */
export function clearBullets() {
  while (BULLETS.length) kill(BULLETS[0]);
}

/** Diagnostics. */
export function ballisticsStats() {
  let live = 0, spent = 0, stuck = 0;
  for (const b of BULLETS) {
    if (b.state === 'live') live++;
    else if (b.state === 'stuck') stuck++;
    else spent++;
  }
  let pooled = 0;
  for (const p of _meshPools.values()) pooled += p.length;
  return {
    total: BULLETS.length, live, spent, stuck, pooledMeshes: pooled, records: _recPool.length,
    centrallyDriven: (performance.now() - _centralTick) < CENTRAL_TIMEOUT,
  };
}

export default { fireBullet, updateBallistics, BULLETS, BALLISTICS, sweepEntity, clearBullets, ballisticsStats };
