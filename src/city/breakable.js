// Breakable city fixtures: hinged doors and shattering windows.
//
//   makeDoor(opts)    -> Breakable  (real revolute hinge, optional lock, kick/shoot open)
//   makeWindow(opts)  -> Breakable  (fixed pane that bursts into physical glass shards)
//   updateBreakables(dt)
//
// Breakable = { entity, kind, locked, broken, isOpen/opened,
//               open(), close(), unlock(), lock(), damage(amount, info), burst(impulse), dispose() }
//
// NOTE on the API sheet: it lists both an `open` field and an `open()` method. One JS property
// cannot be both, so `open()` is the method (as written with parens) and the boolean state is
// published as `isOpen` **and** `opened`. Everything else matches the sheet exactly.

import * as THREE from 'three';
import { Game } from '../game.js';
import { revoluteJoint, removeJoint, RAPIER, entities } from '../physics.js';

const DEG = Math.PI / 180;

// deterministic little PRNG so shard patterns are reproducible per fixture
function hashRng(seed) {
  let s = (seed >>> 0) || 0x9e3779b9;
  return function rnd() {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

const registry = new Set();
const shards = [];           // {entity, ttl}
const pending = [];          // breakables queued to burst on the next update (deferred = safe)
export const BREAKABLES = registry;

let MAX_SHARDS = 220;
export function setShardBudget(n) { MAX_SHARDS = Math.max(20, n | 0); }

const _e = new THREE.Euler(0, 0, 0, 'YXZ');
const _q = new THREE.Quaternion();

function noise(position, loudness) {
  try { Game.ai?.noise?.(position, loudness); } catch (e) { /* AI module not up yet */ }
}
function sound(key, position, opts) {
  try { Game.audio?.play?.(key, { position, ...opts }); } catch (e) { /* audio optional */ }
}

// ── shared base ──────────────────────────────────────────────────────────────
class Breakable {
  constructor(kind, entity, opts) {
    this.kind = kind;
    this.entity = entity;
    this.id = opts.id ?? `${kind}_${entity.id}`;
    this.locked = !!opts.locked;
    this.broken = false;
    this.isOpen = false;
    this.opened = false;
    this.loudness = opts.loudness ?? 1;
    this.roomId = opts.roomId ?? null;
    this.buildingId = opts.buildingId ?? null;
    this.floor = opts.floor ?? 0;
    this.navPortal = -1;                 // filled in by the generator
    this.disposed = false;
    this.cityToken = opts.cityToken ?? null;
    entity.userData.breakable = this;
    entity.userData.cityToken = this.cityToken;
    registry.add(this);
  }
  get position() { return this.entity.removed ? this._lastPos.clone() : this.entity.position; }
  unlock() { this.locked = false; return true; }
  lock() { if (!this.broken) this.locked = true; return this.locked; }
  damage(amount, info = {}) {
    if (this.broken || this.entity.removed) return;
    this.entity.damage(amount, info);
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    registry.delete(this);
    if (this.joint) { removeJoint(this.joint); this.joint = null; }
    if (this.entity && !this.entity.removed) Game.remove(this.entity);
  }
}

// ── doors ────────────────────────────────────────────────────────────────────
// opts: {position:{x,y,z}, width, height, thickness, axis:'x'|'z',
//        hinge:-1|1 (which end the hinge sits on), swing:-1|1 (direction it opens),
//        locked, anchor:Entity (static body to hinge to), material, tint,
//        lockHealth, panelHealth, name, id, buildingId, floor, roomId}
export function makeDoor(opts) {
  const w = opts.width ?? 1.0;
  const h = opts.height ?? 2.1;
  const t = opts.thickness ?? 0.09;
  const axis = opts.axis === 'z' ? 'z' : 'x';
  const hinge = opts.hinge >= 0 ? 1 : -1;
  const swing = opts.swing >= 0 ? 1 : -1;
  const pos = opts.position;

  // Built with identity rotation so the hinge's zero angle *is* "closed".
  const size = axis === 'x' ? [w, h, t] : [t, h, w];
  const entity = Game.createEntity({
    shape: { type: 'box', size },
    position: { x: pos.x, y: pos.y, z: pos.z },
    type: 'dynamic',
    material: opts.material || 'wood',
    tint: opts.tint,
    name: opts.name || 'Door',
    kind: 'prop',
    tags: ['door', 'city'],
    health: opts.panelHealth ?? 190,
    angularDamping: 1.2,
    linearDamping: 0.4,
  });
  entity.userData.noShatter = true;
  entity.userData.city = true;

  const b = new Breakable('door', entity, opts);
  b.width = w; b.height = h; b.axis = axis; b.hinge = hinge; b.swing = swing;
  b.lockHealth = b.lockMaxHealth = opts.lockHealth ?? 120;
  b.anchor = opts.anchor || null;
  b.joint = null;
  b._drive = 0;
  b._driveTime = 0;
  b._lastPos = new THREE.Vector3(pos.x, pos.y, pos.z);
  b.maxAngle = (opts.maxAngle ?? 105) * DEG;
  b.rngSign = swing;

  // hinge anchor: one edge of the leaf
  const leafLocal = axis === 'x' ? [hinge * w * 0.5, 0, 0] : [0, 0, hinge * w * 0.5];
  if (b.anchor && b.anchor.rb && !b.anchor.removed) {
    const at = b.anchor.rb.translation();
    const anchorLocal = [pos.x + leafLocal[0] - at.x, pos.y - at.y, pos.z + leafLocal[2] - at.z];
    const lim = swing > 0 ? [-0.02, b.maxAngle] : [-b.maxAngle, 0.02];
    b.joint = revoluteJoint(b.anchor, entity, anchorLocal, leafLocal, [0, 1, 0], lim);
  }

  // A locked door is simply immovable until the lock fails — cheap and rock solid.
  if (b.locked) setFixed(entity, true);

  entity.onDamage = (amount, info) => doorDamaged(b, amount, info);
  entity.onDestroy = (info) => { queueBurst(b, info); };

  Object.assign(b, {
    open() {
      if (b.broken) return true;
      if (b.locked) { sound('metal', b.position, { volume: 0.35, pitch: 1.4 }); return false; }
      b._drive = 1; b._driveTime = 1.2;
      b.entity.rb.wakeUp?.();
      sound('wood', b.position, { volume: 0.3, pitch: 1.3 });
      return true;
    },
    close() {
      if (b.broken) return false;
      b._drive = -1; b._driveTime = 1.2;
      b.entity.rb.wakeUp?.();
      return true;
    },
    unlock() {
      if (!b.locked) return true;
      b.locked = false;
      setFixed(b.entity, false);
      sound('click', b.position, { volume: 0.5 });
      return true;
    },
    lock() {
      if (b.broken) return false;
      b.locked = true;
      setFixed(b.entity, true);
      return true;
    },
    kick(strength = 1, dir = null) {
      const p = b.position;
      const d = dir || new THREE.Vector3(0, 0, 1);
      b.damage(55 * strength, { type: 'blunt', point: p, normal: d, dir: d });
      if (!b.broken && !b.locked) {
        b.entity.applyImpulse({ x: d.x * 14 * strength, y: 0, z: d.z * 14 * strength }, p);
        b._drive = 1; b._driveTime = 0.8;
      }
      noise(p, 0.75 * strength);
      sound('thud', p, { volume: 0.8 });
    },
    burst(impulse) { queueBurst(b, { impulse }); },
  });
  return b;
}

function setFixed(entity, fixed) {
  if (!entity || entity.removed || !entity.rb || entity.rb.handle < 0) return;
  try {
    entity.rb.setBodyType(fixed ? RAPIER.RigidBodyType.Fixed : RAPIER.RigidBodyType.Dynamic, true);
  } catch (e) { /* body already gone */ }
}

function doorDamaged(b, amount, info) {
  if (b.broken) return;
  const bullet = info && info.type === 'bullet';
  if (b.locked) {
    b.lockHealth -= amount * (bullet ? 1.9 : 1.0);
    if (b.lockHealth <= 0) {
      b.locked = false;
      setFixed(b.entity, false);
      b.entity.rb.wakeUp?.();
      b._drive = 1; b._driveTime = 0.9;
      const p = b.position;
      noise(p, 0.9);
      sound('metal', p, { volume: 0.9, pitch: 0.8 });
      Game.fx?.debris?.(p, 'metal', 5);
    }
  }
  if (amount > 4) noise(b.position, Math.min(1, amount / 90));
}

// ── windows ──────────────────────────────────────────────────────────────────
// opts: {position, width, height, thickness, axis:'x'|'z', tint, shards, health}
export function makeWindow(opts) {
  const w = opts.width ?? 1.4;
  const h = opts.height ?? 1.5;
  const t = opts.thickness ?? 0.06;
  const axis = opts.axis === 'z' ? 'z' : 'x';
  const pos = opts.position;
  const size = axis === 'x' ? [w, h, t] : [t, h, w];

  const entity = Game.createEntity({
    shape: { type: 'box', size },
    position: { x: pos.x, y: pos.y, z: pos.z },
    type: 'fixed',
    material: 'glass',
    tint: opts.tint,
    name: opts.name || 'Window',
    kind: 'prop',
    tags: ['window', 'city', 'glass'],
    health: opts.health ?? 16,
  });
  entity.userData.noShatter = true;     // we own the shatter, keep systems.js from double-popping
  entity.userData.city = true;

  const b = new Breakable('window', entity, opts);
  b.width = w; b.height = h; b.axis = axis;
  b.shardCount = opts.shards ?? 9;
  b.locked = false;
  b._lastPos = new THREE.Vector3(pos.x, pos.y, pos.z);
  b.rng = hashRng(opts.seed ?? (entity.id * 2654435761));

  entity.onDamage = (amount) => { if (amount > 2) noise(b.position, 0.25); };
  entity.onDestroy = (info) => { queueBurst(b, info); };

  Object.assign(b, {
    open() { return false; },                       // panes do not swing
    close() { return false; },
    burst(impulse) { queueBurst(b, { impulse }); },
    smash(dir) { queueBurst(b, { dir }); },
  });
  return b;
}

// ── bursting (always deferred one frame so we never mutate the world mid-callback) ──
function queueBurst(b, info) {
  if (b.broken || b._queued) return;
  b._queued = true;
  b._burstInfo = info || {};
  pending.push(b);
}

function burstDoor(b, info) {
  b.broken = true;
  b.locked = false;
  b.isOpen = true; b.opened = true;
  setFixed(b.entity, false);
  if (b.joint) { removeJoint(b.joint); b.joint = null; }
  const p = b.position;
  b._lastPos.copy(p);
  const imp = info.impulse;
  const dir = info.dir || (b.axis === 'x' ? new THREE.Vector3(0, 0, b.swing) : new THREE.Vector3(b.swing, 0, 0));
  const e = b.entity;
  e.dead = false;                       // the leaf survives as a loose physical object
  e.health = Math.max(30, e.maxHealth * 0.35);
  e.destructible = false;
  if (imp) e.applyImpulse(imp);
  else e.applyImpulse({ x: dir.x * 26, y: 5, z: dir.z * 26 });
  e.applyTorqueImpulse({ x: 0, y: (b.rngSign ?? 1) * 4, z: 0 });
  noise(p, 1.0);
  sound('wood', p, { volume: 1.0, pitch: 0.75 });
  Game.fx?.debris?.(p, 'wood', 10);
  Game.fx?.dust?.(p, 6);
}

function burstWindow(b, info) {
  b.broken = true;
  const e = b.entity;
  const p = e.removed ? b._lastPos.clone() : e.position;
  b._lastPos.copy(p);
  const rnd = b.rng;
  const n = Math.min(b.shardCount, Math.max(3, MAX_SHARDS - shards.length));
  const along = b.axis === 'x' ? 'x' : 'z';
  const outward = b.axis === 'x' ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(1, 0, 0);
  if (info && info.dir) {
    const d = info.dir;
    const s = (along === 'x' ? d.z : d.x) >= 0 ? 1 : -1;
    outward.multiplyScalar(s);
  } else if (rnd() < 0.5) outward.multiplyScalar(-1);

  const cols = Math.max(2, Math.round(Math.sqrt(n * (b.width / b.height))));
  const rows = Math.max(2, Math.ceil(n / cols));
  let made = 0;
  for (let r = 0; r < rows && made < n; r++) {
    for (let c = 0; c < cols && made < n; c++) {
      const u = (c + 0.5) / cols - 0.5;
      const v = (r + 0.5) / rows - 0.5;
      const sw = (b.width / cols) * (0.55 + rnd() * 0.35);
      const sh = (b.height / rows) * (0.55 + rnd() * 0.35);
      const px = p.x + (along === 'x' ? u * b.width : (rnd() - 0.5) * 0.05);
      const pz = p.z + (along === 'z' ? u * b.width : (rnd() - 0.5) * 0.05);
      const py = p.y + v * b.height;
      let shard = null;
      try {
        shard = Game.createEntity({
          shape: { type: 'box', size: along === 'x' ? [sw, sh, 0.03] : [0.03, sh, sw] },
          position: { x: px, y: py, z: pz },
          material: 'glass',
          kind: 'debris',
          name: 'Glass shard',
          tags: ['debris', 'glass', 'city-shard'],
          health: 4,
          linvel: {
            x: outward.x * (1.4 + rnd() * 2.6) + (rnd() - 0.5) * 1.2,
            y: 0.6 + rnd() * 1.6,
            z: outward.z * (1.4 + rnd() * 2.6) + (rnd() - 0.5) * 1.2,
          },
        });
      } catch (err) { shard = null; }
      if (!shard) continue;
      shard.userData.noShatter = true;
      shard.userData.cityShard = true;
      shard.userData.cityToken = b.cityToken;
      shard.applyTorqueImpulse({ x: (rnd() - 0.5) * 0.5, y: (rnd() - 0.5) * 0.5, z: (rnd() - 0.5) * 0.5 });
      shards.push({ entity: shard, ttl: 14 + rnd() * 8 });
      made++;
    }
  }
  while (shards.length > MAX_SHARDS) {
    const old = shards.shift();
    if (old && old.entity && !old.entity.removed) Game.remove(old.entity);
  }
  noise(p, 0.95);
  sound('glass', p, { volume: 1.0, pitch: 0.9 + rnd() * 0.3 });
  Game.fx?.debris?.(p, 'glass', 10);
  if (!e.removed) Game.remove(e);
}

// ── per-frame ────────────────────────────────────────────────────────────────
export function updateBreakables(dt) {
  if (!(dt > 0)) dt = 0;

  if (pending.length) {
    const batch = pending.splice(0, pending.length);
    for (const b of batch) {
      b._queued = false;
      if (b.broken || b.disposed) continue;
      try {
        if (b.kind === 'door') burstDoor(b, b._burstInfo || {});
        else burstWindow(b, b._burstInfo || {});
      } catch (e) { console.warn('breakable burst failed', e); }
      b._burstInfo = null;
    }
  }

  for (const b of registry) {
    if (b.kind !== 'door' || b.disposed) continue;
    const e = b.entity;
    if (!e || e.removed) continue;
    const rq = e.rb.rotation();
    _q.set(rq.x, rq.y, rq.z, rq.w);
    _e.setFromQuaternion(_q, 'YXZ');
    const angle = _e.y;
    b.angle = angle;
    b.isOpen = b.broken || Math.abs(angle) > 0.32;
    b.opened = b.isOpen;
    if (b._driveTime > 0 && !b.locked && !b.broken) {
      b._driveTime -= dt;
      const target = b._drive > 0 ? b.swing * b.maxAngle * 0.82 : 0;
      const av = e.rb.angvel();
      const err = target - angle;
      const torque = err * 0.55 - av.y * 0.16;
      e.applyTorqueImpulse({ x: 0, y: torque * Math.max(dt, 1e-3) * 60 * 0.05, z: 0 });
      if (Math.abs(err) < 0.08 && Math.abs(av.y) < 0.25) b._driveTime = 0;
    }
  }

  for (let i = shards.length - 1; i >= 0; i--) {
    const s = shards[i];
    if (!s.entity || s.entity.removed) { shards.splice(i, 1); continue; }
    s.ttl -= dt;
    if (s.ttl <= 0) { Game.remove(s.entity); shards.splice(i, 1); }
  }
}

/** Remove shards (all of them, or only those belonging to one city token). */
export function clearShards(token) {
  for (let i = shards.length - 1; i >= 0; i--) {
    const s = shards[i];
    if (token !== undefined && s.entity && s.entity.userData.cityToken !== token) continue;
    if (s.entity && !s.entity.removed) Game.remove(s.entity);
    shards.splice(i, 1);
  }
  for (const e of [...entities.values()]) {
    if (!e.userData || !e.userData.cityShard || e.removed) continue;
    if (token !== undefined && e.userData.cityToken !== token) continue;
    Game.remove(e);
  }
}

/** Dispose a list of breakables (or all of them when called with no argument). */
export function disposeBreakables(list) {
  const target = list || [...registry];
  for (const b of target) { try { b.dispose(); } catch (e) { /* already gone */ } }
  pending.length = 0;
  clearShards();
}
