// gore.js — bleeding, dismemberment, gibbing.
//
// Everything here is driven by ragdoll.js (which owns the vitals) and by weapons
// that call Entity.damage().  All effect/audio calls go through Game and are
// null-guarded because effects.js / audio.js may not be loaded yet.
//
//   bleed(limb, amount, point)   register/boost a bleeding wound
//   sever(ragdoll, limbName, pt) cut a limb off at its parent joint
//   gib(limb)                    pulp a limb into flesh chunks
//   updateGore(dt)               drain bleeders, age chunks, enforce caps

import * as THREE from 'three';
import { Game } from './game.js';
import { removeJoint, raycast } from './physics.js';
import { updateAnatomyDebris, clearAnatomyDebris } from './anatomy.js';

// ── tuning ───────────────────────────────────────────────────────────────────
export const GORE_CFG = {
  maxChunks: 200,          // hard cap on flesh debris in the world
  maxBleeders: 64,         // hard cap on simultaneous wounds
  chunkLife: 45,           // seconds before a chunk is recycled
  bloodPerRate: 0.022,     // bloodLevel drained per rate-unit per second
  clotRate: 0.35,          // exponential decay of a normal wound
  severClotRate: 0.055,    // severed stumps barely clot
  arterialClotRate: 0.02,  // a cut artery essentially does not clot
  pulseRate: 1.7,          // heartbeats per second for arterial spray
  dropletInterval: 0.34,   // bleed "units" between emitted droplets
  poolInterval: 0.9,       // seconds between ground pools per wound
};

const BLOOD_DARK = 0x5a0d0d;
const BLOOD_BRIGHT = 0x8e1414;

// ── state ────────────────────────────────────────────────────────────────────
const bleeders = new Map();   // limb.id -> wound
const chunks = [];            // [{ent, t}]
let externallyDriven = false; // set once main.js calls updateGore itself
let idleGuard = 0;

const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _dn = new THREE.Vector3(0, -1, 0);

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rnd = (a, b) => a + Math.random() * (b - a);

function limbPoint(limb) {
  const t = limb.rb.translation();
  return new THREE.Vector3(t.x, t.y, t.z);
}

// ── bleeding ─────────────────────────────────────────────────────────────────
/**
 * Open (or deepen) a bleeding wound on a limb.
 * @param {Entity} limb   the bleeding entity (usually kind:'limb')
 * @param {number} amount damage magnitude that caused it
 * @param {THREE.Vector3=} point world-space wound position
 * @param {{arterial?:boolean, rate?:number}=} opts
 *        `arterial` makes the wound spray in pulses instead of trickling —
 *        anatomy.js sets it when a bullet opens an artery.
 */
export function bleed(limb, amount, point, opts) {
  if (!limb || limb.removed || !(amount > 0)) return null;

  let w = bleeders.get(limb.id);
  if (!w) {
    if (bleeders.size >= GORE_CFG.maxBleeders) {
      // drop the weakest existing wound to make room
      let weakest = null;
      for (const b of bleeders.values()) if (!weakest || b.rate < weakest.rate) weakest = b;
      if (weakest) bleeders.delete(weakest.limb.id);
    }
    w = {
      limb, ragdoll: limb.owner && limb.owner.isRagdoll ? limb.owner : null,
      rate: 0, ttl: 0, acc: 0, poolT: rnd(0, GORE_CFG.poolInterval), severed: false,
      arterial: false, pulse: rnd(0, 6.28),
      local: new THREE.Vector3(),
    };
    bleeders.set(limb.id, w);
  }
  if (!w.ragdoll && limb.owner && limb.owner.isRagdoll) w.ragdoll = limb.owner;

  w.rate = Math.min(w.rate + amount * 0.06, 3.2);
  w.ttl = Math.max(w.ttl, 3 + amount * 0.14);
  if (opts) {
    if (opts.arterial) { w.arterial = true; w.ttl = Math.max(w.ttl, 999); }
    if (opts.rate) w.rate = Math.max(w.rate, Math.min(opts.rate, 3.2));
  }

  // remember the wound position in the limb's local frame so the spray follows it
  const p = point || limbPoint(limb);
  if (limb.object3d) {
    limb.object3d.updateMatrixWorld();
    w.local.copy(p);
    limb.object3d.worldToLocal(w.local);
    if (!isFinite(w.local.x)) w.local.set(0, 0, 0);
  }

  // instant spray
  const v = limb.rb.linvel();
  _v0.set(v.x * 0.25 + rnd(-0.6, 0.6), v.y * 0.25 + rnd(0.4, 1.4), v.z * 0.25 + rnd(-0.6, 0.6)).normalize();
  Game.fx?.blood?.(p, _v0, clamp(amount * 0.7, 3, 40));
  return w;
}

function woundPoint(w, out) {
  const limb = w.limb;
  if (limb.object3d) {
    limb.object3d.updateMatrixWorld();
    out.copy(w.local);
    limb.object3d.localToWorld(out);
    if (isFinite(out.x)) return out;
  }
  const t = limb.rb.translation();
  return out.set(t.x, t.y, t.z);
}

// ── severing ─────────────────────────────────────────────────────────────────
/**
 * Detach `limbName` from its parent. Returns the detached limb or null.
 * Severing head / neck / chest is instantly fatal (handled by Ragdoll.notifySever).
 */
export function sever(ragdoll, limbName, point) {
  if (!ragdoll || ragdoll.removed || !ragdoll.byName) return null;
  const limb = ragdoll.byName[limbName];
  if (!limb || limb.removed) return null;

  const canonical = limb.userData?.limbName || limbName;
  const rec = ragdoll.jointOf ? ragdoll.jointOf[canonical] : null;
  if (!rec || rec.severed) return null;          // torso segments have no parent joint

  const parent = ragdoll.byName[rec.parent];

  removeJoint(rec.joint);
  rec.severed = true;
  rec.joint = null;

  // mark the whole subtree as detached so muscles stop driving it
  const subtree = markDetached(ragdoll, canonical);
  limb.userData.severed = true;

  // Jointed limbs overlap on purpose (the joint disabled their contacts).  The
  // moment the joint goes, those contacts switch back on and the solver blasts
  // the overlapping pair apart.  Slide the whole detached subtree clear of the
  // cut first so it separates cleanly instead of launching into orbit.
  separateSubtree(subtree, rec, limb);

  const p = point ? _v0.copy(point) : limbPoint(limb);
  const cut = new THREE.Vector3(p.x, p.y, p.z);

  // stumps on both sides of the cut — raw meat ring plus the bone sticking out
  // of it, so a severed arm visibly carries its humerus.
  addStump(limb, rec.b, stumpRadius(limb));
  if (parent && !parent.removed) addStump(parent, rec.a, stumpRadius(parent) * 0.9);
  const anat = ragdoll.anatomy;
  if (anat) {
    try {
      anat.exposeBone(limb, rec.b);
      if (parent && !parent.removed) anat.exposeBone(parent, rec.a);
    } catch (e) { console.warn('[gore] exposeBone', e); }
  }

  // heavy, slow-clotting bleeding on both ends
  const wa = bleed(limb, 42, cut);
  if (wa) { wa.severed = true; wa.rate = 3.2; wa.ttl = 999; }
  if (parent && !parent.removed) {
    const wb = bleed(parent, 55, cut);
    if (wb) { wb.severed = true; wb.rate = 3.2; wb.ttl = 999; }
  }

  // kick the limb away
  const away = new THREE.Vector3(rnd(-1, 1), rnd(0.2, 1), rnd(-1, 1)).normalize();
  const k = limb.mass * 3.4;
  limb.applyImpulse(away.multiplyScalar(k));
  limb.rb.applyTorqueImpulse({
    x: rnd(-1, 1) * limb.mass * 0.06,
    y: rnd(-1, 1) * limb.mass * 0.06,
    z: rnd(-1, 1) * limb.mass * 0.06,
  }, true);

  Game.fx?.blood?.(cut, new THREE.Vector3(0, 1, 0), 40);
  Game.fx?.gibChunk?.(cut, new THREE.Vector3(rnd(-2, 2), rnd(1, 3), rnd(-2, 2)), 'flesh');
  Game.audio?.play?.('splat', { position: cut, volume: 0.9 });

  ragdoll.notifySever?.(canonical, limb);
  return limb;
}

function stumpRadius(limb) {
  const s = limb.shape;
  if (!s) return 0.05;
  if (s.type === 'sphere') return s.radius * 0.55;
  if (s.type === 'capsule') return s.radius * 0.92;
  if (s.type === 'box') return Math.min(s.size[0], s.size[2]) * 0.48;
  return 0.05;
}

function markDetached(ragdoll, name) {
  const stack = [name];
  const kids = ragdoll.childrenOf || {};
  const out = [];
  while (stack.length) {
    const n = stack.pop();
    const l = ragdoll.byName ? ragdoll.byName[n] : null;
    if (l && !l.removed) { l.userData.detached = true; out.push(l); }
    const cs = kids[n];
    if (cs) for (const c of cs) stack.push(c);
  }
  return out;
}

const _sepA = new THREE.Vector3();
const _sepB = new THREE.Vector3();
const _sepQ = new THREE.Quaternion();

function localToWorldPoint(ent, local, out) {
  const t = ent.rb.translation(), r = ent.rb.rotation();
  _sepQ.set(r.x, r.y, r.z, r.w);
  out.set(local[0], local[1], local[2]).applyQuaternion(_sepQ);
  return out.set(t.x + out.x, t.y + out.y, t.z + out.z);
}

// Slide `subtree` clear of the cut, along the bone axis, by a little more than
// the limbs were overlapping.
function separateSubtree(subtree, rec, limb) {
  if (!subtree || !subtree.length) return;
  const t = limb.rb.translation();
  localToWorldPoint(limb, rec.b, _sepA);            // the cut, on the child side
  _sepB.set(t.x - _sepA.x, t.y - _sepA.y, t.z - _sepA.z);
  if (_sepB.lengthSq() < 1e-8) _sepB.set(0, 1, 0);
  _sepB.normalize().multiplyScalar(0.07);
  for (const l of subtree) {
    if (!l || l.removed) continue;
    const p = l.rb.translation();
    l.rb.setTranslation({ x: p.x + _sepB.x, y: p.y + _sepB.y, z: p.z + _sepB.z }, true);
    l.sync();
  }
}

function addStump(limb, local, radius) {
  if (!limb || !limb.object3d || !local) return;
  const geo = new THREE.SphereGeometry(Math.max(0.02, radius), 10, 8);
  const mat = new THREE.MeshStandardMaterial({ color: BLOOD_DARK, roughness: 0.5, metalness: 0.0 });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(local[0], local[1], local[2]);
  // squash along the dominant anchor axis so it reads as a cut disc
  const ax = Math.abs(local[0]), ay = Math.abs(local[1]), az = Math.abs(local[2]);
  if (ay >= ax && ay >= az) mesh.scale.set(1.05, 0.5, 1.05);
  else if (ax >= az) mesh.scale.set(0.5, 1.05, 1.05);
  else mesh.scale.set(1.05, 1.05, 0.5);
  mesh.castShadow = true;
  mesh.userData.goreStump = true;
  limb.object3d.add(mesh);
}

// ── gibbing ──────────────────────────────────────────────────────────────────
/** Destroy a limb entirely, replacing it with flesh chunks. */
export function gib(limb) {
  if (!limb || limb.removed) return [];
  const ragdoll = limb.owner && limb.owner.isRagdoll ? limb.owner : null;
  const canonical = limb.userData?.limbName || null;
  const pos = limbPoint(limb);
  const vel = limb.rb.linvel();

  // cut it free first so the parent gets a stump + bleeds
  if (ragdoll && canonical && ragdoll.jointOf && ragdoll.jointOf[canonical] &&
      !ragdoll.jointOf[canonical].severed) {
    sever(ragdoll, canonical, pos);
  }
  // orphan any children that were hanging off it
  if (ragdoll && canonical && ragdoll.childrenOf && ragdoll.childrenOf[canonical]) {
    for (const c of ragdoll.childrenOf[canonical]) {
      const rec = ragdoll.jointOf[c];
      if (rec && !rec.severed) sever(ragdoll, c, pos);
    }
  }

  bleeders.delete(limb.id);

  // Everything the limb was carrying comes out: organs become squishy debris,
  // bones become bone fragments.  This is what makes a gibbed torso readable.
  if (ragdoll && ragdoll.anatomy) {
    try { ragdoll.anatomy.spillFrom(limb, pos); }
    catch (e) { console.warn('[gore] spillFrom', e); }
  }

  const n = 4 + ((Math.random() * 4) | 0);
  const size = Math.cbrt(Math.max(0.0008, limb.volume || 0.004));
  const out = [];
  for (let i = 0; i < n; i++) {
    const r = clamp(size * rnd(0.18, 0.34), 0.022, 0.075);
    const dir = new THREE.Vector3(rnd(-1, 1), rnd(-0.2, 1), rnd(-1, 1)).normalize();
    const speed = rnd(1.6, 5.2);
    let chunk = null;
    try {
      chunk = Game.createEntity({
        shape: { type: 'sphere', radius: r },
        position: {
          x: pos.x + dir.x * r * 2.2,
          y: pos.y + dir.y * r * 2.2,
          z: pos.z + dir.z * r * 2.2,
        },
        linvel: {
          x: vel.x * 0.4 + dir.x * speed,
          y: vel.y * 0.4 + dir.y * speed + 1.2,
          z: vel.z * 0.4 + dir.z * speed,
        },
        angvel: { x: rnd(-8, 8), y: rnd(-8, 8), z: rnd(-8, 8) },
        material: 'flesh',
        kind: 'debris',
        name: 'gib',
        tint: i % 2 === 0 ? BLOOD_BRIGHT : BLOOD_DARK,
        health: 4,
        linearDamping: 0.12,
        angularDamping: 0.5,
        tags: ['gore'],
      });
    } catch (e) { /* world full / bad shape — skip */ }
    if (chunk) { registerChunk(chunk); out.push(chunk); }
    Game.fx?.gibChunk?.(pos, dir.clone().multiplyScalar(speed), 'flesh');
  }

  Game.fx?.blood?.(pos, new THREE.Vector3(0, 1, 0), 45);
  Game.fx?.bloodPool?.(pos);
  Game.audio?.play?.('splat', { position: pos, volume: 1 });

  ragdoll?.notifyGib?.(canonical, limb);
  Game.remove(limb);
  return out;
}

function registerChunk(ent) {
  chunks.push({ ent, t: 0 });
  while (chunks.length > GORE_CFG.maxChunks) {
    const old = chunks.shift();
    if (old && old.ent && !old.ent.removed) Game.remove(old.ent);
  }
}

// ── per-frame ────────────────────────────────────────────────────────────────
export function updateGore(dt) {
  externallyDriven = true;
  idleGuard = 0;
  _tick(dt);
}

/** Called by updateRagdolls so gore still works if main.js never calls updateGore. */
export function tickGoreIfIdle(dt) {
  if (externallyDriven) {
    idleGuard += dt;
    if (idleGuard < 0.5) return;   // updateGore stopped being called — take over again
    externallyDriven = false;
  }
  _tick(dt);
}

function _tick(dt) {
  if (!(dt > 0)) return;
  if (dt > 0.1) dt = 0.1;

  // ── wounds ──
  if (bleeders.size) {
    for (const [id, w] of bleeders) {
      const limb = w.limb;
      if (!limb || limb.removed) { bleeders.delete(id); continue; }

      const decay = w.arterial ? GORE_CFG.arterialClotRate
        : w.severed ? GORE_CFG.severClotRate : GORE_CFG.clotRate;
      w.rate *= Math.exp(-dt * decay);
      w.ttl -= dt;

      const rag = w.ragdoll;
      if (rag && !rag.removed) {
        rag.bloodLevel = Math.max(0, rag.bloodLevel - w.rate * dt * GORE_CFG.bloodPerRate);
      }

      // droplets — a cut artery spits in time with the heartbeat instead of
      // dribbling, so an arterial wound reads completely differently on screen
      if (w.arterial) {
        const prev = w.pulse;
        w.pulse += dt * GORE_CFG.pulseRate * Math.PI * 2;
        if (Math.floor(w.pulse / (Math.PI * 2)) !== Math.floor(prev / (Math.PI * 2))) {
          const p = woundPoint(w, _v1);
          const v = limb.rb.linvel();
          // spray out along the wound's own outward direction, hard
          _v0.copy(w.local);
          if (_v0.lengthSq() < 1e-6) _v0.set(0, 1, 0);
          _v0.normalize();
          if (limb.object3d) {
            limb.object3d.updateMatrixWorld();
            _v0.transformDirection(limb.object3d.matrixWorld);
          }
          _v0.x += v.x * 0.12 + rnd(-0.25, 0.25);
          _v0.y += v.y * 0.12 + rnd(0.25, 0.7);
          _v0.z += v.z * 0.12 + rnd(-0.25, 0.25);
          _v0.normalize();
          Game.fx?.blood?.(p.clone(), _v0.clone(), clamp(w.rate * 14, 8, 34));
        }
      } else {
        w.acc += w.rate * dt;
        if (w.acc >= GORE_CFG.dropletInterval) {
          w.acc = 0;
          const p = woundPoint(w, _v1);
          const v = limb.rb.linvel();
          _v0.set(v.x * 0.2 + rnd(-0.5, 0.5), v.y * 0.2 + rnd(-0.2, 0.8), v.z * 0.2 + rnd(-0.5, 0.5));
          if (_v0.lengthSq() < 1e-6) _v0.set(0, -1, 0);
          _v0.normalize();
          Game.fx?.blood?.(p.clone(), _v0.clone(), clamp(w.rate * 6, 2, 18));
        }
      }

      // pooling
      w.poolT -= dt;
      if (w.poolT <= 0 && w.rate > 0.25) {
        w.poolT = GORE_CFG.poolInterval / clamp(w.rate, 0.3, 3);
        const p = woundPoint(w, _v1);
        const hit = raycast(p, _dn, 4, limb);
        if (hit) {
          Game.fx?.bloodPool?.(hit.point);
          Game.fx?.decal?.(hit.point, hit.normal, BLOOD_DARK, rnd(0.25, 0.7));
        }
      }

      if (w.ttl <= 0 || w.rate < 0.02) bleeders.delete(id);
    }
  }

  // ── chunk ageing ──
  if (chunks.length) {
    for (let i = chunks.length - 1; i >= 0; i--) {
      const c = chunks[i];
      if (!c.ent || c.ent.removed) { chunks.splice(i, 1); continue; }
      c.t += dt;
      if (c.t > GORE_CFG.chunkLife) { Game.remove(c.ent); chunks.splice(i, 1); }
    }
  }

  // ── loose organs / bone fragments age on the same clock ──
  updateAnatomyDebris(dt);
}

// ── introspection (handy for the UI / debugging) ─────────────────────────────
export function goreStats() {
  return { bleeders: bleeders.size, chunks: chunks.length };
}

export function clearGore() {
  for (const c of chunks) if (c.ent && !c.ent.removed) Game.remove(c.ent);
  chunks.length = 0;
  bleeders.clear();
  clearAnatomyDebris();
}
