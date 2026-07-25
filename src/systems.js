// systems.js — the simulation layer: explosions, fire spread, electricity,
// impact damage and destruction. Ticks are throttled; per-frame work is O(n) flag checks.
import * as THREE from 'three';
import { Game } from './game.js';
import { entities, entitiesInSphere, raycast, onImpact, CFG } from './physics.js';

// ── tuning ───────────────────────────────────────────────────────────────────
export const SIM = {
  ambient: 20,             // °C the world settles back to
  igniteTemp: 250,         // above this, flammable things can catch
  heatRadius: 1.5,         // extra reach of a flame beyond an object's radius
  heatPerSec: 600,         // temperature added to a neighbour at point-blank
  coolRate: 0.35,          // exponential cooling toward ambient
  // equilibrium for a neighbour ≈ ambient + heatPerSec*step*falloff² / (1-e^(-coolRate*step)).
  // With the values above a body inside ~1.3 units of a flame passes igniteTemp; further out it
  // just gets warm and cools back down. Retune these two together, never one alone.
  wetDecay: 0.12,          // wetness lost per fire tick
  fireHz: 10,
  elecHz: 20,
  maxDebris: 300,
  pairCooldown: 0.12,      // seconds between damaging contacts for the same pair
  conductRadius: 1.4,
  chargeHopLoss: 0.62,
  shockDamage: 0.05,       // health per second per charge unit
};

const FIRE_STEP = 1 / SIM.fireHz;
const ELEC_STEP = 1 / SIM.elecHz;

// ── scratch (never reallocated) ──────────────────────────────────────────────
const _imp = { x: 0, y: 0, z: 0 };
const _tq = { x: 0, y: 0, z: 0 };
const _pt = new THREE.Vector3();
const _nrm = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _a = new THREE.Vector3();
const _b = new THREE.Vector3();

let fireAcc = 0;
let elecAcc = 0;
let hooked = false;

const charged = new Set();          // entities with charge or shockTime > 0
const burning = new Set();          // entities currently on fire
const debrisRing = [];              // spawned shatter debris, oldest first
const pairTimes = new Map();        // packed pair id -> last damage time
let clock = 0;

function radiusOf(e) {
  const s = e && e.shape;
  if (!s) return 0.3;
  switch (s.type) {
    case 'box': return Math.max(s.size[0], s.size[1], s.size[2]) * 0.5;
    case 'sphere': return s.radius;
    case 'capsule':
    case 'cylinder':
    case 'cone': return Math.max(s.radius, s.halfHeight);
    default: return 0.35;
  }
}

function posOf(e, out) {
  const t = e.rb.translation();
  out.set(t.x, t.y, t.z);
  return out;
}

// ── impact damage ────────────────────────────────────────────────────────────
function pairKey(a, b) {
  const lo = a.id < b.id ? a.id : b.id;
  const hi = a.id < b.id ? b.id : a.id;
  return lo * 1048576 + hi;
}

function handleImpact(info) {
  const a = info.a, b = info.b, force = info.force;
  if (!a || !b || a.removed || b.removed) return;
  if (force <= CFG.impactThreshold) return;

  const key = pairKey(a, b);
  const last = pairTimes.get(key);
  if (last !== undefined && clock - last < SIM.pairCooldown) return;
  pairTimes.set(key, clock);
  if (pairTimes.size > 2048) {
    for (const [k, v] of pairTimes) if (clock - v > 2) pairTimes.delete(k);
  }

  const over = force - CFG.impactThreshold;
  const base = over * CFG.damageScale;

  posOf(a, _a); posOf(b, _b);
  // fresh vectors: damage handlers in other modules may keep the reference
  const point = _pt.copy(_a).add(_b).multiplyScalar(0.5).clone();
  _nrm.copy(_a).sub(_b);
  if (_nrm.lengthSq() < 1e-6) _nrm.set(0, 1, 0); else _nrm.normalize();
  const nA = _nrm.clone();
  const nB = nA.clone().negate();

  const fx = Game.fx;
  const audio = Game.audio;
  const loud = Math.min(1, over / 6000);

  applyHit(a, base, point, nA, loud, fx, audio);
  applyHit(b, base, point, nB, loud, fx, audio);
}

function applyHit(e, base, point, normal, loud, fx, audio) {
  if (!e || e.removed || !e.destructible) return;
  const m = e.material;
  const dmg = base * (1 - m.hardness);
  if (dmg > 0.5) e.damage(dmg, { type: 'blunt', point, normal });
  if (loud > 0.03) {
    fx?.impact?.(point, normal, e.materialKey, 0.4 + loud * 3);
    audio?.play?.(m.hitSound || 'thud', {
      volume: 0.25 + loud * 0.75,
      pitch: 0.85 + Math.random() * 0.3,
      position: point,
    });
  }
}

function ensureHooks() {
  if (hooked) return;
  hooked = true;
  onImpact(handleImpact);
}

// ── destruction ──────────────────────────────────────────────────────────────
function trackDebris(e) {
  debrisRing.push(e);
  // drop already-removed corpses from the front, then trim the oldest survivors
  while (debrisRing.length && debrisRing[0].removed) debrisRing.shift();
  while (debrisRing.length > SIM.maxDebris) {
    const old = debrisRing.shift();
    if (old && !old.removed) Game.remove(old);
  }
}

function shatter(e) {
  const m = e.material;
  const t = e.rb.translation();
  const v = e.rb.linvel();
  const r = radiusOf(e);
  const n = 3 + Math.floor(Math.random() * 4);
  const size = Math.max(0.07, Math.min(0.5, Math.cbrt(Math.max(0.001, e.volume) / n) * 0.85));

  for (let i = 0; i < n; i++) {
    const px = t.x + (Math.random() - 0.5) * r;
    const py = t.y + (Math.random() - 0.5) * r;
    const pz = t.z + (Math.random() - 0.5) * r;
    let d = null;
    try {
      d = Game.createEntity({
        shape: { type: 'box', size: [size * (0.7 + Math.random() * 0.6), size * (0.7 + Math.random() * 0.6), size * (0.7 + Math.random() * 0.6)] },
        position: { x: px, y: py, z: pz },
        material: e.materialKey,
        kind: 'debris',
        name: (e.name || 'object') + ' shard',
        tags: ['debris'],
        linvel: { x: v.x + (Math.random() - 0.5) * 4, y: v.y + Math.random() * 3, z: v.z + (Math.random() - 0.5) * 4 },
        health: 6,
      });
    } catch (err) { d = null; }
    if (!d) continue;
    d.userData.noShatter = true;
    d.__handled = false;
    d.applyTorqueImpulse({ x: (Math.random() - 0.5) * 0.4, y: (Math.random() - 0.5) * 0.4, z: (Math.random() - 0.5) * 0.4 });
    if (e.burning) d.ignite?.(0.8);
    trackDebris(d);
  }

  _pt.set(t.x, t.y, t.z);
  Game.fx?.debris?.(_pt, e.materialKey, 8 + n * 2);
  Game.audio?.play?.(m.hitSound || 'stone', { volume: 0.9, pitch: 0.9 + Math.random() * 0.3, position: _pt });
}

function handleDeath(e) {
  e.__handled = true;
  const t = e.rb ? e.rb.translation() : null;
  if (t) _pt.set(t.x, t.y, t.z); else _pt.set(0, 0, 0);

  // limbs belong to the ragdoll/gore module — just decorate, never delete
  if (e.kind === 'limb') {
    Game.fx?.blood?.(_pt, { x: 0, y: 1, z: 0 }, 14);
    Game.fx?.bloodPool?.(_pt);
    Game.audio?.play?.('splat', { volume: 0.8, position: _pt });
    return;
  }

  const m = e.material;
  if (m.brittle && !e.userData.noShatter && e.volume > 0.004) {
    shatter(e);
  } else {
    Game.fx?.debris?.(_pt, e.materialKey, 6);
    Game.fx?.dust?.(_pt, 5);
    Game.audio?.play?.(m.hitSound || 'thud', { volume: 0.6, pitch: 0.8, position: _pt });
    if (m.gore) { Game.fx?.blood?.(_pt, { x: 0, y: 1, z: 0 }, 12); Game.fx?.bloodPool?.(_pt); }
  }

  burning.delete(e);
  charged.delete(e);
  Game.fx?.removeFireSprite?.(e);
  Game.remove(e);
}

// ── fire ─────────────────────────────────────────────────────────────────────
function fireTick(step) {
  const fx = Game.fx;

  // 1. burning entities: damage, fuel, heat radiation
  if (burning.size) {
    for (const e of burning) {
      if (!e || e.removed || e.dead || !e.burning) { burning.delete(e); fx?.removeFireSprite?.(e); continue; }
      if (e.wet > 0) {
        e.extinguish();
        burning.delete(e);
        fx?.removeFireSprite?.(e);
        fx?.smoke?.(posOf(e, _pt), 8);
        continue;
      }
      const m = e.material;
      e.burnTime += step;
      e.temperature = Math.max(e.temperature, 520);
      e.damage(m.burnRate * step, { type: 'fire' });
      if (e.dead) { burning.delete(e); fx?.removeFireSprite?.(e); continue; }

      // fuel runs out
      const fuel = 6 + m.flammable * 16 + e.volume * 24;
      if (e.burnTime > fuel) {
        e.extinguish();
        e.__burnedOut = true;
        burning.delete(e);
        fx?.removeFireSprite?.(e);
        fx?.smoke?.(posOf(e, _pt), 10);
        continue;
      }

      fx?.fireSprite?.(e);

      // radiate heat
      const r = radiusOf(e);
      const reach = r + SIM.heatRadius;
      posOf(e, _a);
      const near = entitiesInSphere(_a, reach);
      for (let i = 0; i < near.length; i++) {
        const o = near[i];
        if (o === e || o.removed || o.burning) continue;
        posOf(o, _b);
        const d = _a.distanceTo(_b);
        const fall = 1 - Math.min(1, d / reach);
        o.temperature += SIM.heatPerSec * step * fall * fall;
        if (o.wet > 0) o.wet = Math.max(0, o.wet - step * 0.6);
      }
    }
  }

  // 2. everything else: ignition checks, cooling, wetness
  for (const e of entities.values()) {
    if (e.removed) continue;
    if (e.burning) { if (!burning.has(e)) { burning.add(e); Game.fx?.fireSprite?.(e); } continue; }
    if (e.wet > 0) e.wet = Math.max(0, e.wet - SIM.wetDecay * step);

    if (e.temperature > SIM.ambient + 0.5) {
      const m = e.material;
      if (m.flammable > 0 && e.temperature > SIM.igniteTemp && e.wet <= 0 && !e.dead && !e.__burnedOut) {
        if (Math.random() < m.flammable * step * 2) {
          e.ignite(1);
          if (e.burning) {
            burning.add(e);
            Game.fx?.fireSprite?.(e);
            Game.audio?.play?.('fire', { volume: 0.35, position: posOf(e, _pt) });
          }
        }
      }
      // cool toward ambient
      e.temperature += (SIM.ambient - e.temperature) * (1 - Math.exp(-SIM.coolRate * step));
      if (e.temperature < SIM.ambient + 0.4) e.temperature = SIM.ambient;
    }
  }
}

// ── electricity ──────────────────────────────────────────────────────────────
const _visited = new Set();

function elecTick(step) {
  if (!charged.size) return;
  _visited.clear();
  const fx = Game.fx;

  // snapshot: propagation mutates the set
  const list = [];
  for (const e of charged) list.push(e);

  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || e.removed) { charged.delete(e); continue; }
    if (e.charge <= 0.5) continue;

    // continuous shock damage
    e.damage(e.charge * SIM.shockDamage * step, { type: 'shock' });
    if (e.material.flammable > 0 && e.charge > 45 && Math.random() < 0.10 * step * 10) {
      e.temperature = Math.max(e.temperature, 320);
    }

    if (!e.material.conductive) continue;
    if (_visited.has(e.id)) continue;
    _visited.add(e.id);

    const r = radiusOf(e);
    posOf(e, _a);
    const near = entitiesInSphere(_a, r + SIM.conductRadius);
    const passed = e.charge * SIM.chargeHopLoss;
    if (passed < 2) continue;

    for (let j = 0; j < near.length; j++) {
      const o = near[j];
      if (o === e || o.removed || !o.material.conductive) continue;
      if (_visited.has(o.id)) continue;
      if (o.charge >= passed * 0.98) continue;
      o.charge = passed;
      o.shockTime = Math.max(o.shockTime, 0.25 + passed * 0.006);
      charged.add(o);
      if (Math.random() < 0.55) {
        posOf(o, _b);
        fx?.shockArc?.(_a, _b);
      }
      if (o.material.flammable > 0 && passed > 60 && Math.random() < 0.05) {
        o.temperature = Math.max(o.temperature, 360);
      }
    }
  }
}

// ── explosions ───────────────────────────────────────────────────────────────
function explode(point, opts) {
  ensureHooks();
  const o = opts || {};
  const radius = o.radius ?? 5;
  const power = o.power ?? 40;
  const damage = o.damage ?? 250;
  const fire = !!o.fire;
  const source = o.source || null;

  const px = point.x || 0, py = point.y || 0, pz = point.z || 0;
  _pt.set(px, py, pz);
  const center = _pt.clone();   // handed to damage handlers, must not be recycled

  Game.fx?.explosion?.(_pt, radius);
  Game.audio?.play?.('explosion', { volume: Math.min(1.4, 0.7 + radius * 0.08), position: _pt, pitch: Math.max(0.55, 1.25 - radius * 0.05) });

  const list = entitiesInSphere(_pt, radius);
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || e.removed || e === source) continue;

    posOf(e, _b);
    _dir.copy(_b).sub(_pt);
    let d = _dir.length();
    if (d > radius) continue;
    if (d < 0.05) { _dir.set(0, 1, 0); d = 0.05; } else _dir.multiplyScalar(1 / d);

    let fall = 1 - d / radius;
    fall = fall * fall;

    // line of sight — objects hiding behind cover take much less
    const hit = raycast(_pt, _dir, d + 0.2, source);
    if (hit && hit.entity && hit.entity !== e && hit.distance > 0.06 && hit.distance < d - 0.35) {
      fall *= 0.3;
    }

    const m = e.mass || 1;
    const dv = power * fall * 0.65;
    _imp.x = _dir.x * dv * m;
    _imp.y = (_dir.y + 0.28) * dv * m;
    _imp.z = _dir.z * dv * m;
    if (!e.frozen) {
      e.applyImpulse(_imp);
      const spin = dv * m * 0.03;
      _tq.x = (Math.random() - 0.5) * spin;
      _tq.y = (Math.random() - 0.5) * spin;
      _tq.z = (Math.random() - 0.5) * spin;
      e.applyTorqueImpulse(_tq);
    }

    const dealt = damage * fall;
    if (dealt > 0.5) e.damage(dealt, { type: 'explosion', point: center, source });

    // limbs at the heart of the blast are vaporised
    if (e.kind === 'limb' && d < radius * 0.35 && !e.removed) {
      Game.gib?.(e);
    }

    if (fire && e.material.flammable > 0 && e.wet <= 0 && !e.removed) {
      e.temperature = Math.max(e.temperature, 480);
      e.ignite(1);
      if (e.burning) { burning.add(e); Game.fx?.fireSprite?.(e); }
    }
    if (e.material.conductive && e.material.gore) {
      // flesh gets a jolt from the shock front — reads as a twitch
      e.shockTime = Math.max(e.shockTime, 0.15 * fall);
    }
  }

  if (fire) igniteArea(_pt, radius * 0.7);
}

function igniteArea(point, radius) {
  ensureHooks();
  _pt.set(point.x || 0, point.y || 0, point.z || 0);
  const list = entitiesInSphere(_pt, radius);
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (!e || e.removed || e.burning) continue;
    posOf(e, _b);
    const d = _pt.distanceTo(_b);
    const fall = 1 - Math.min(1, d / Math.max(0.001, radius));
    e.wet = 0;
    e.temperature = Math.max(e.temperature, 200 + 400 * fall);
    if (e.material.flammable > 0 && Math.random() < 0.35 + e.material.flammable * 0.65 * fall) {
      e.__burnedOut = false;
      e.ignite(1);
      if (e.burning) { burning.add(e); Game.fx?.fireSprite?.(e); }
    }
  }
  Game.fx?.smoke?.(_pt, 6);
}

function shock(entity, power = 60) {
  ensureHooks();
  if (!entity || entity.removed) return;
  const p = Math.max(1, power);
  entity.charge = Math.max(entity.charge, p);
  entity.shockTime = Math.max(entity.shockTime, 0.3 + p * 0.008);
  charged.add(entity);
  Game.audio?.play?.('electric', { volume: Math.min(1, 0.35 + p * 0.006), position: posOf(entity, _pt) });
  // visible discharge straight down to the ground under the target
  _b.copy(_pt); _b.y = Math.max(0.02, _pt.y - 0.6);
  Game.fx?.shockArc?.(_pt, _b);
}

// ── main tick ────────────────────────────────────────────────────────────────
export function updateSystems(dt) {
  ensureHooks();
  const d = Math.min(0.1, Math.max(0, dt || 0));
  clock += d;

  // per-frame: death handling + charge/shock decay (cheap flag work only)
  for (const e of entities.values()) {
    if (e.dead && !e.__handled && !e.removed) handleDeath(e);
  }

  if (charged.size) {
    for (const e of charged) {
      if (!e || e.removed) { charged.delete(e); continue; }
      if (e.charge > 0) {
        e.charge *= Math.exp(-2.1 * d);
        if (e.charge < 0.5) e.charge = 0;
      }
      if (e.shockTime > 0) {
        e.shockTime -= d;
        if (e.shockTime < 0) e.shockTime = 0;
        // spasm: conductive dynamic bodies get random jolts while charged
        if (e.charge > 8 && !e.frozen && e.kind !== 'static' && Math.random() < 0.35) {
          const m = e.mass || 1;
          const k = Math.min(4, e.charge * 0.02) * m;
          _imp.x = (Math.random() - 0.5) * k;
          _imp.y = Math.random() * k * 0.7;
          _imp.z = (Math.random() - 0.5) * k;
          e.applyImpulse(_imp);
        }
      }
      if (e.charge === 0 && e.shockTime === 0) charged.delete(e);
    }
  }

  fireAcc += d;
  if (fireAcc >= FIRE_STEP) {
    const step = fireAcc;
    fireAcc = 0;
    fireTick(Math.min(0.4, step));
  }

  elecAcc += d;
  if (elecAcc >= ELEC_STEP) {
    const step = elecAcc;
    elecAcc = 0;
    elecTick(Math.min(0.25, step));
  }
}

export const Systems = {
  explode,
  shock,
  igniteArea,

  // helpers other modules may find useful — all optional
  extinguish(entity) {
    if (!entity) return;
    entity.extinguish();
    entity.wet = Math.max(entity.wet, 1);
    burning.delete(entity);
    Game.fx?.removeFireSprite?.(entity);
  },
  wet(entity, amount = 1) {
    if (!entity) return;
    entity.wet = Math.max(entity.wet, amount);
    if (entity.burning) Systems.extinguish(entity);
  },
  ignite(entity, strength = 1) {
    if (!entity || entity.removed || entity.wet > 0) return;
    entity.__burnedOut = false;
    entity.ignite(strength);
    if (entity.burning) { burning.add(entity); Game.fx?.fireSprite?.(entity); }
  },
  registerDebris(e) { if (e) trackDebris(e); },
  get burningCount() { return burning.size; },
  get chargedCount() { return charged.size; },
  get debrisCount() { return debrisRing.length; },
  config: SIM,
};

export default Systems;
