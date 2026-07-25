// Core physics world + entity registry. Everything spawnable in the sandbox is an Entity.
import RAPIER from '@dimforge/rapier3d-compat';
import * as THREE from 'three';
import { mat } from './materials.js';

export { RAPIER };

export let world = null;
let eventQueue = null;

export const entities = new Map();       // id -> Entity
const byCollider = new Map();            // colliderHandle -> Entity
let nextId = 1;

const impactListeners = [];
const removeListeners = [];

// ── tuning ───────────────────────────────────────────────────────────────────
export const CFG = {
  gravity: -18,          // punchier than real g, feels better at this scale
  fixedDt: 1 / 60,
  maxSubSteps: 4,
  timeScale: 1,
  impactThreshold: 900,  // contact force before it counts as a hit
  damageScale: 0.010,    // damage = (force - threshold) * scale * (1 - hardness)
};

const _v = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();

// ── init ─────────────────────────────────────────────────────────────────────
export async function initPhysics() {
  await RAPIER.init();
  world = new RAPIER.World({ x: 0, y: CFG.gravity, z: 0 });
  world.integrationParameters.numSolverIterations = 8;
  eventQueue = new RAPIER.EventQueue(true);
  return world;
}

// ── geometry helpers ─────────────────────────────────────────────────────────
// shape: {type, ...}
//   box       {size:[x,y,z]}
//   sphere    {radius}
//   capsule   {radius, halfHeight}   (halfHeight = half of the cylindrical part)
//   cylinder  {radius, halfHeight}
//   cone      {radius, halfHeight}
//   convex    {points: Float32Array|number[]}
//   compound  {parts:[{shape, offset:[x,y,z], rot:[x,y,z,w]}]}
function colliderDescFor(shape) {
  switch (shape.type) {
    case 'box': {
      const [x, y, z] = shape.size;
      return RAPIER.ColliderDesc.cuboid(x / 2, y / 2, z / 2);
    }
    case 'sphere': return RAPIER.ColliderDesc.ball(shape.radius);
    case 'capsule': return RAPIER.ColliderDesc.capsule(shape.halfHeight, shape.radius);
    case 'cylinder': return RAPIER.ColliderDesc.cylinder(shape.halfHeight, shape.radius);
    case 'cone': return RAPIER.ColliderDesc.cone(shape.halfHeight, shape.radius);
    case 'convex': {
      const pts = shape.points instanceof Float32Array ? shape.points : new Float32Array(shape.points);
      return RAPIER.ColliderDesc.convexHull(pts) || RAPIER.ColliderDesc.ball(0.2);
    }
    default: return RAPIER.ColliderDesc.cuboid(0.2, 0.2, 0.2);
  }
}

export function geometryFor(shape) {
  switch (shape.type) {
    case 'box': return new THREE.BoxGeometry(shape.size[0], shape.size[1], shape.size[2]);
    case 'sphere': return new THREE.SphereGeometry(shape.radius, 20, 14);
    case 'capsule': return new THREE.CapsuleGeometry(shape.radius, shape.halfHeight * 2, 6, 14);
    case 'cylinder': return new THREE.CylinderGeometry(shape.radius, shape.radius, shape.halfHeight * 2, 20);
    case 'cone': return new THREE.ConeGeometry(shape.radius, shape.halfHeight * 2, 20);
    case 'convex': {
      const g = new THREE.BufferGeometry();
      const pts = shape.points instanceof Float32Array ? shape.points : new Float32Array(shape.points);
      g.setAttribute('position', new THREE.BufferAttribute(pts, 3));
      g.computeVertexNormals();
      return g;
    }
    default: return new THREE.BoxGeometry(0.4, 0.4, 0.4);
  }
}

export function shapeVolume(shape) {
  switch (shape.type) {
    case 'box': return shape.size[0] * shape.size[1] * shape.size[2];
    case 'sphere': return (4 / 3) * Math.PI * shape.radius ** 3;
    case 'capsule': return Math.PI * shape.radius ** 2 * (shape.halfHeight * 2) + (4 / 3) * Math.PI * shape.radius ** 3;
    case 'cylinder': return Math.PI * shape.radius ** 2 * shape.halfHeight * 2;
    case 'cone': return (1 / 3) * Math.PI * shape.radius ** 2 * shape.halfHeight * 2;
    default: return 0.05;
  }
}

const matCache = new Map();
export function threeMaterialFor(matKey, tint) {
  const key = matKey + '|' + (tint ?? '');
  if (matCache.has(key)) return matCache.get(key);
  const m = mat(matKey);
  const tm = new THREE.MeshStandardMaterial({
    color: tint ?? m.color,
    roughness: m.roughness ?? 0.8,
    metalness: m.metalness ?? 0,
    transparent: !!m.transparent,
    opacity: m.opacity ?? 1,
  });
  matCache.set(key, tm);
  return tm;
}

// A stand-in installed on an Entity once its rigid body has been destroyed. Any code still
// holding a stale reference (gore, machines, tools) then gets harmless zeroes instead of
// reaching into freed WASM memory, which traps as "unreachable" and kills the frame loop.
const DEAD_RB = {
  handle: -1,
  translation: () => ({ x: 0, y: 0, z: 0 }),
  rotation: () => ({ x: 0, y: 0, z: 0, w: 1 }),
  linvel: () => ({ x: 0, y: 0, z: 0 }),
  angvel: () => ({ x: 0, y: 0, z: 0 }),
  mass: () => 0,
  isFixed: () => true, isDynamic: () => false, isKinematic: () => false, isSleeping: () => true,
  isEnabled: () => false, numColliders: () => 0, collider: () => null,
  angularDamping: () => 0, linearDamping: () => 0, gravityScale: () => 0,
  wakeUp() {}, sleep() {},
  applyImpulse() {}, applyImpulseAtPoint() {}, applyTorqueImpulse() {},
  addForce() {}, addForceAtPoint() {}, addTorque() {}, resetForces() {}, resetTorques() {},
  setTranslation() {}, setRotation() {}, setLinvel() {}, setAngvel() {},
  setNextKinematicTranslation() {}, setNextKinematicRotation() {},
  setBodyType() {}, setEnabled() {}, setGravityScale() {},
  setAngularDamping() {}, setLinearDamping() {},
  lockRotations() {}, lockTranslations() {}, setEnabledRotations() {}, setEnabledTranslations() {},
  setAdditionalMass() {}, userData: null,
};

// ── Entity ───────────────────────────────────────────────────────────────────
export class Entity {
  constructor(opts) {
    this.id = nextId++;
    this.name = opts.name || 'object';
    this.kind = opts.kind || 'prop';          // prop | limb | item | static | debris
    this.materialKey = opts.material || 'plastic';
    this.material = mat(this.materialKey);
    this.rb = opts.rb;
    this.colliders = opts.colliders || [];
    this.object3d = opts.object3d;
    this.shape = opts.shape;
    this.owner = opts.owner || null;          // ragdoll for limbs, parent item for parts
    this.userData = opts.userData || {};
    this.spawnKey = opts.spawnKey || null;    // item registry key, for save/load

    const vol = opts.volume ?? (this.shape ? shapeVolume(this.shape) : 0.05);
    this.volume = vol;
    this.maxHealth = opts.health ?? Math.max(8, this.material.toughness * vol * 1000 * 0.001 + this.material.toughness * 0.35);
    this.health = this.maxHealth;
    this.destructible = opts.destructible !== false;
    this.dead = false;
    this.removed = false;

    // simulation state used by fire/electricity systems
    this.temperature = 20;
    this.burning = false;
    this.burnTime = 0;
    this.charge = 0;
    this.shockTime = 0;
    this.frozen = false;
    this.wet = 0;

    this.onDamage = null;   // (amount, info) => void
    this.onDestroy = null;  // (info) => void
    this.onUpdate = null;   // (dt) => void  — per-frame hook for machines/items
    this.tags = opts.tags ? new Set(opts.tags) : new Set();
  }

  get position() { const t = this.rb.translation(); _v.set(t.x, t.y, t.z); return _v.clone(); }
  get isStatic() { return this.rb.isFixed(); }

  setPosition(x, y, z) { this.rb.setTranslation({ x, y, z }, true); this.sync(); }
  setRotation(q) { this.rb.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true); this.sync(); }

  applyImpulse(v, point) {
    if (this.removed || this.rb.isFixed()) return;
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) return;
    this.rb.wakeUp();
    if (point) this.rb.applyImpulseAtPoint({ x: v.x, y: v.y, z: v.z }, { x: point.x, y: point.y, z: point.z }, true);
    else this.rb.applyImpulse({ x: v.x, y: v.y, z: v.z }, true);
  }
  applyTorqueImpulse(v) {
    if (this.removed || this.rb.isFixed()) return;
    if (!Number.isFinite(v.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)) return;
    this.rb.applyTorqueImpulse({ x: v.x, y: v.y, z: v.z }, true);
  }

  get mass() { return this.rb.mass() || 1; }
  get velocity() { const l = this.rb.linvel(); return new THREE.Vector3(l.x, l.y, l.z); }

  setFrozen(f) {
    if (this.removed) return;
    if (this.rb.isFixed() && !this.wasDynamic) return;
    this.frozen = f;
    if (f) {
      this.wasDynamic = true;
      this.rb.setBodyType(RAPIER.RigidBodyType.Fixed, true);
    } else {
      this.rb.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    }
  }

  // type: blunt | sharp | bullet | fire | shock | explosion | laser | acid
  damage(amount, info = {}) {
    if (this.dead || this.removed || !this.destructible || !(amount > 0)) return;
    this.health -= amount;
    if (this.onDamage) this.onDamage(amount, info);
    if (this.owner && this.owner.onLimbDamage) this.owner.onLimbDamage(this, amount, info);
    if (this.health <= 0) {
      this.dead = true;
      if (this.onDestroy) this.onDestroy(info);
    }
  }

  ignite(strength = 1) {
    if (this.material.flammable <= 0 || this.burning) return;
    this.burning = true;
    this.burnTime = 0;
    this.temperature = Math.max(this.temperature, 400 * strength);
  }
  extinguish() { this.burning = false; this.temperature = Math.min(this.temperature, 60); }

  sync() {
    if (!this.object3d || this.removed) return;
    const t = this.rb.translation();
    const r = this.rb.rotation();
    this.object3d.position.set(t.x, t.y, t.z);
    this.object3d.quaternion.set(r.x, r.y, r.z, r.w);
  }

  remove() { removeEntity(this); }
}

// ── entity creation ──────────────────────────────────────────────────────────
// opts: {shape | shapes[], position, quaternion, material, name, kind, type:'dynamic'|'fixed'|'kinematic',
//        mesh (THREE.Object3D override), tint, sensor, density, ccd, tags, owner, health, spawnKey}
export function createEntity(opts) {
  const pos = opts.position || { x: 0, y: 0, z: 0 };
  const type = opts.type || 'dynamic';
  let desc;
  if (type === 'fixed') desc = RAPIER.RigidBodyDesc.fixed();
  else if (type === 'kinematic') desc = RAPIER.RigidBodyDesc.kinematicPositionBased();
  else desc = RAPIER.RigidBodyDesc.dynamic();

  desc.setTranslation(pos.x, pos.y, pos.z);
  if (opts.quaternion) {
    const q = opts.quaternion;
    desc.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w });
  }
  if (opts.linvel) desc.setLinvel(opts.linvel.x, opts.linvel.y, opts.linvel.z);
  if (opts.angvel) desc.setAngvel(opts.angvel);
  desc.setLinearDamping(opts.linearDamping ?? 0.05);
  desc.setAngularDamping(opts.angularDamping ?? 0.15);
  if (opts.ccd) desc.setCcdEnabled(true);

  const rb = world.createRigidBody(desc);

  const m = mat(opts.material || 'plastic');
  const parts = opts.shapes || [{ shape: opts.shape }];
  const colliders = [];
  let volume = 0;

  for (const part of parts) {
    const cd = colliderDescFor(part.shape);
    cd.setDensity(opts.density ?? m.density);
    cd.setFriction(m.friction);
    cd.setRestitution(m.restitution);
    if (part.offset) cd.setTranslation(part.offset[0], part.offset[1], part.offset[2]);
    if (part.rot) cd.setRotation({ x: part.rot[0], y: part.rot[1], z: part.rot[2], w: part.rot[3] });
    if (opts.sensor) cd.setSensor(true);
    cd.setActiveEvents(RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS | RAPIER.ActiveEvents.COLLISION_EVENTS);
    cd.setContactForceEventThreshold(CFG.impactThreshold * 0.5);
    const col = world.createCollider(cd, rb);
    colliders.push(col);
    volume += shapeVolume(part.shape);
  }

  // visual
  let object3d = opts.mesh;
  if (!object3d) {
    if (parts.length === 1) {
      object3d = new THREE.Mesh(geometryFor(parts[0].shape), threeMaterialFor(opts.material || 'plastic', opts.tint));
    } else {
      object3d = new THREE.Group();
      for (const part of parts) {
        const mesh = new THREE.Mesh(geometryFor(part.shape), threeMaterialFor(opts.material || 'plastic', opts.tint));
        if (part.offset) mesh.position.set(...part.offset);
        if (part.rot) mesh.quaternion.set(...part.rot);
        object3d.add(mesh);
      }
    }
  }
  object3d.traverse?.((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });

  const ent = new Entity({
    ...opts, rb, colliders, object3d, volume,
    shape: parts[0].shape,
  });
  ent.object3d.userData.entity = ent;
  entities.set(ent.id, ent);
  for (const c of colliders) byCollider.set(c.handle, ent);
  ent.sync();
  return ent;
}

export function removeEntity(ent) {
  if (!ent || ent.removed) return;
  ent.removed = true;
  entities.delete(ent.id);
  for (const c of ent.colliders) byCollider.delete(c.handle);
  try { if (ent.onRemove) ent.onRemove(); } catch (e) { console.warn('onRemove', e); }
  for (const l of removeListeners) { try { l(ent); } catch (e) { console.warn('onEntityRemoved', e); } }
  if (ent.rb && ent.rb !== DEAD_RB) {
    try { world.removeRigidBody(ent.rb); } catch (e) { /* already gone */ }
  }
  ent.rb = DEAD_RB;
  ent.colliders = [];
  if (ent.object3d && ent.object3d.parent) ent.object3d.parent.remove(ent.object3d);
}

export function entityForCollider(handle) { return byCollider.get(handle); }
export function entityForColliderObj(col) { return col ? byCollider.get(col.handle) : null; }

export function onImpact(cb) { impactListeners.push(cb); }
export function onEntityRemoved(cb) { removeListeners.push(cb); }

// ── joints ───────────────────────────────────────────────────────────────────
export function sphericalJoint(a, b, anchorA, anchorB, opts = {}) {
  const jd = RAPIER.JointData.spherical(
    { x: anchorA[0], y: anchorA[1], z: anchorA[2] },
    { x: anchorB[0], y: anchorB[1], z: anchorB[2] });
  const j = world.createImpulseJoint(jd, a.rb, b.rb, true);
  j.setContactsEnabled(false);
  return j;
}

export function revoluteJoint(a, b, anchorA, anchorB, axis, limits, opts = {}) {
  const jd = RAPIER.JointData.revolute(
    { x: anchorA[0], y: anchorA[1], z: anchorA[2] },
    { x: anchorB[0], y: anchorB[1], z: anchorB[2] },
    { x: axis[0], y: axis[1], z: axis[2] });
  if (limits) { jd.limitsEnabled = true; jd.limits = [limits[0], limits[1]]; }
  const j = world.createImpulseJoint(jd, a.rb, b.rb, true);
  j.setContactsEnabled(false);
  return j;
}

export function fixedJoint(a, b, anchorA, anchorB) {
  const jd = RAPIER.JointData.fixed(
    { x: anchorA[0], y: anchorA[1], z: anchorA[2] }, { x: 0, y: 0, z: 0, w: 1 },
    { x: anchorB[0], y: anchorB[1], z: anchorB[2] }, { x: 0, y: 0, z: 0, w: 1 });
  const j = world.createImpulseJoint(jd, a.rb, b.rb, true);
  j.setContactsEnabled(false);
  return j;
}

export function removeJoint(j) { if (j) try { world.removeImpulseJoint(j, true); } catch (e) { /* already gone */ } }

// ── queries ──────────────────────────────────────────────────────────────────
const _ray = { origin: { x: 0, y: 0, z: 0 }, dir: { x: 0, y: 0, z: 0 } };

// returns {entity, collider, point, normal, distance} | null
export function raycast(origin, dir, maxDist = 500, exclude = null) {
  _ray.origin.x = origin.x; _ray.origin.y = origin.y; _ray.origin.z = origin.z;
  _ray.dir.x = dir.x; _ray.dir.y = dir.y; _ray.dir.z = dir.z;
  const ray = new RAPIER.Ray(_ray.origin, _ray.dir);
  const excludeSet = exclude ? (Array.isArray(exclude) ? new Set(exclude.map(e => e.id)) : new Set([exclude.id])) : null;
  const hit = world.castRayAndGetNormal(ray, maxDist, true, undefined, undefined, undefined, undefined,
    (col) => {
      if (col.isSensor()) return false;
      if (!excludeSet) return true;
      const e = byCollider.get(col.handle);
      return !(e && excludeSet.has(e.id));
    });
  if (!hit) return null;
  const d = hit.timeOfImpact;
  return {
    entity: byCollider.get(hit.collider.handle) || null,
    collider: hit.collider,
    distance: d,
    point: new THREE.Vector3(origin.x + dir.x * d, origin.y + dir.y * d, origin.z + dir.z * d),
    normal: new THREE.Vector3(hit.normal.x, hit.normal.y, hit.normal.z),
  };
}

export function entitiesInSphere(center, radius) {
  const out = [];
  const r2 = radius * radius;
  for (const e of entities.values()) {
    const t = e.rb.translation();
    const dx = t.x - center.x, dy = t.y - center.y, dz = t.z - center.z;
    if (dx * dx + dy * dy + dz * dz <= r2) out.push(e);
  }
  return out;
}

// ── stepping ─────────────────────────────────────────────────────────────────
let accumulator = 0;
export function stepPhysics(dt) {
  accumulator += Math.min(dt, 0.1) * CFG.timeScale;
  let steps = 0;
  while (accumulator >= CFG.fixedDt && steps < CFG.maxSubSteps) {
    world.step(eventQueue);
    drainEvents();
    dispatchEvents();          // outside the WASM callback — safe to touch the world here
    accumulator -= CFG.fixedDt;
    steps++;
  }
  if (steps === CFG.maxSubSteps) accumulator = 0;
  for (const e of entities.values()) e.sync();
  return steps;
}

// Rapier's drain callbacks run inside the WASM world; calling back into the world from there
// (spawning debris, removing a body, applying an impulse) trips rapier's re-entrancy guard
// with "recursive use of an object". So we only collect during the drain and dispatch after.
const _impactBuf = [];
const _touchBuf = [];

function drainEvents() {
  eventQueue.drainContactForceEvents((ev) => {
    const a = byCollider.get(ev.collider1());
    const b = byCollider.get(ev.collider2());
    if (!a || !b) return;
    if (a.owner && a.owner === b.owner) return;  // limbs of the same ragdoll
    const force = ev.maxForceMagnitude();
    if (force < CFG.impactThreshold) return;
    _impactBuf.push(a, b, force);
  });
  eventQueue.drainCollisionEvents((h1, h2, started) => {
    if (!started) return;
    const a = byCollider.get(h1), b = byCollider.get(h2);
    if (!a || !b) return;
    _touchBuf.push(a, b);
  });
}

function dispatchEvents() {
  for (let i = 0; i < _impactBuf.length; i += 3) {
    const a = _impactBuf[i], b = _impactBuf[i + 1], force = _impactBuf[i + 2];
    if (a.removed || b.removed) continue;
    const info = { a, b, force };
    for (const l of impactListeners) {
      try { l(info); } catch (e) { console.warn('impact listener', e); }
    }
  }
  _impactBuf.length = 0;

  for (let i = 0; i < _touchBuf.length; i += 2) {
    const a = _touchBuf[i], b = _touchBuf[i + 1];
    if (a.removed || b.removed) continue;
    try { if (a.onTouch) a.onTouch(b); } catch (e) { console.warn('onTouch', e); }
    if (b.removed) continue;
    try { if (b.onTouch) b.onTouch(a); } catch (e) { console.warn('onTouch', e); }
  }
  _touchBuf.length = 0;
}

export function clearWorld(keepFn) {
  for (const e of [...entities.values()]) {
    if (keepFn && keepFn(e)) continue;
    removeEntity(e);
  }
}
