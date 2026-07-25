// ai.js — guards and civilians for NIGHTFALL.
//
// Every NPC is an ordinary sandbox `Ragdoll` (Game.spawnHuman). They are physics
// bodies with muscles, organs and blood, not kinematic pawns: this module never
// teleports one. It steers them by handing the ragdoll's own balance controller a
// facing and a move direction and then adding a bounded assist impulse at the
// pelvis — the same channel the engine's panic-flee uses — so a walking guard is
// genuinely balancing the whole time and a shove, a shot or a corpse underfoot
// puts him on the floor exactly like it should.
//
// ── state machine ────────────────────────────────────────────────────────────
//
//     patrol ──► suspicious ──► investigating ──► searching ──► alerted
//        ▲            │               │               │            │
//        └────────────┴───────────────┴───────────────┘            │
//                     (meter drains / search times out)            │
//        ▲                                                         │
//        └──────────────── all-clear timeout ──────────────────────┘
//                                                            dead ◄─ (any)
//
//   patrol         walks a route (guards) or wanders (civilians), scanning
//   suspicious     stops, turns toward the stimulus, keeps looking
//   investigating  walks to the stimulus / last known position
//   searching      sweeps nearby cover for a while, then gives up
//   alerted        guards hunt and shoot; civilians run and scream
//
// Escalation is driven by `awareness = max(detectionMeter, suspicion)`, where the
// meter is the vision channel (detection.js) and suspicion is the hearing/evidence
// channel. Thresholds live in DETECT (0.30 / 0.70 / 1.00).
//
// ── raycast budget ───────────────────────────────────────────────────────────
// Vision is the only expensive part, so agents are sensed in round-robin slices:
// each agent runs its full sense pass once every SENSE_SLICE frames and integrates
// its meter over the real elapsed time since its last pass, which makes the result
// independent of both the frame rate and the slice size. Distance and cone tests
// are pure arithmetic and run before any ray is spent, so an agent facing away or
// out of range costs nothing at all.

import * as THREE from 'three';
import { Game } from '../game.js';
import { raycast, RAPIER } from '../physics.js';
import {
  DETECT, PlayerProbe, RayStats,
  refreshPlayer, losClear, visionGain, integrateMeter,
  hearingResponse, hearingJitter, beginFrame, raysPerFrame,
} from './detection.js';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rnd = (a, b) => a + Math.random() * (b - a);
const TAU = Math.PI * 2;

// ── tuning ───────────────────────────────────────────────────────────────────
export const AI_CFG = {
  // scheduling
  senseSlice: 4,            // frames between full sense passes for a given agent
  avoidEvery: 8,            // frames between obstacle-probe rays while walking

  // Locomotion (m/s). These are not free parameters: a jointed ragdoll balancing
  // on its own two feet has a real top speed. Measured on this body plan, gait
  // stays clean to ~2.2 m/s, gets visibly wobbly at 2.6 and face-plants at 3.1,
  // so the hunt speed is a fast jog and nothing here asks for a sprint.
  patrolSpeed: 1.15,
  investigateSpeed: 1.9,
  huntSpeed: 2.4,
  fleeSpeed: 2.4,
  driveAccel: 5.0,          // m/s² of assist the AI may add on top of the ragdoll's own drive
  waypointRadius: 1.1,
  arriveRadius: 1.7,
  repathInterval: 1.1,
  stuckTime: 1.6,
  stuckDist: 0.35,
  separation: 1.6,          // metres of personal space between agents
  separationGain: 1.4,

  // patrol
  patrolWait: [1.4, 3.2],
  patrolLookSweep: 0.7,     // radians either side while waiting
  wanderRadius: 14,

  // investigation / search
  suspiciousHold: 5.0,
  inspectTime: 1.7,         // staring at a body before shouting
  searchTime: 15,
  searchStops: 3,
  searchRadius: 9,
  lostContactTime: 7.0,     // alerted -> searching once the player stays hidden

  // alarm
  shoutRadius: 34,          // an agent who spots you alerts friends this far away
  alarmHold: 40,            // seconds the district stays hot after the last contact
  alarmSpread: 3.0,         // metres of slop in a relayed position

  // combat
  weapon: 'pistol',
  engageRange: 34,
  reactionTime: [0.35, 0.75],
  burstOn: [0.22, 0.5],
  burstOff: [0.65, 1.5],
  aimJitterInterval: 0.22,
  accuracy: [0.45, 0.8],    // skill range; 1 would be an aimbot and is deliberately unreachable
  aimSpread: 0.085,         // radians of error at skill 0, at 10 m
  fireArc: 0.4,             // must be facing within this angle before pulling
  gunOffset: 0.44,          // metres in front of the chest
  gunshotLoudness: 1.0,

  // noise emitted by the AI itself
  screamLoudness: 0.45,
  screamInterval: 2.4,
};

export const STATES = ['patrol', 'suspicious', 'investigating', 'searching', 'alerted', 'dead'];
const ALERT_NAMES = ['calm', 'suspicious', 'searching', 'alarm'];

// ── module state ─────────────────────────────────────────────────────────────
const agents = [];
const evidence = [];
let agentSerial = 1;
let evidenceSerial = 1;
let frame = 0;
let simTime = 0;
let alarmT = 0;               // seconds of district-wide alarm left
const alarmPoint = new THREE.Vector3();
let detectedFired = false;    // Mission.onPlayerDetected fires once per alarm

// scratch — nothing in the hot path allocates
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _aim = new THREE.Vector3();

// ── agent ────────────────────────────────────────────────────────────────────
function makeAgent(ragdoll, kind, opts) {
  const a = {
    id: agentSerial++,
    kind,                                  // 'guard' | 'civilian'
    ragdoll,
    state: 'patrol',
    stateT: 0,

    // senses
    eye: new THREE.Vector3(),
    forward: new THREE.Vector3(0, 0, -1),
    pos: new THREE.Vector3(),
    fov: kind === 'guard' ? DETECT.guardFov : DETECT.civFov,
    range: kind === 'guard' ? DETECT.guardRange : DETECT.civRange,
    exclude: ragdoll.limbs.slice(),
    meter: 0,
    suspicion: 0,
    sinceSeen: 99,
    losFrac: 0,
    inCone: false,
    sightDist: Infinity,
    senseAcc: 0,
    phase: agents.length % AI_CFG.senseSlice,

    // memory
    lastKnown: new THREE.Vector3(),
    hasLastKnown: false,
    stimulus: new THREE.Vector3(),
    hasStimulus: false,
    foundEvidence: null,
    inspectT: 0,
    lostT: 0,

    // navigation
    home: new THREE.Vector3(),
    route: null,
    routeIdx: 0,
    goal: new THREE.Vector3(),
    hasGoal: false,
    path: [],
    pathIdx: 0,
    repathT: 0,
    waitT: 0,
    lookT: 0,
    lookYaw: 0,
    stuckT: 0,
    lastPos: new THREE.Vector3(),
    avoidT: 0,
    avoidX: 0, avoidZ: 0,

    // search
    searchList: [],
    searchIdx: 0,
    searchT: 0,

    // combat
    gun: null,
    weaponKey: opts.weapon === undefined ? AI_CFG.weapon : opts.weapon,   // null => unarmed
    skill: opts.skill ?? rnd(AI_CFG.accuracy[0], AI_CFG.accuracy[1]),
    reaction: rnd(AI_CFG.reactionTime[0], AI_CFG.reactionTime[1]),
    reactionT: 0,
    burstOn: false,
    burstT: 0,
    aimT: 0,
    aimErr: new THREE.Vector3(),
    shots: 0,
    hurtPending: null,
    wakeAlarm: false,        // knocked out rather than killed: he tells everyone when he comes round
    screamT: 0,
    awareness: 0,            // max(meter, suspicion) — read by player.js's takedown check
    alive: true,
  };
  a.reactionT = a.reaction;
  ragdoll.agent = a;         // so anyone holding a Ragdoll can find its brain
  return a;
}

function agentPos(a) {
  const r = a.ragdoll;
  const l = r.limb ? (r.limb('pelvis') || r.limb('chest') || r.limbs[0]) : null;
  if (!l || l.removed) return null;
  const t = l.rb.translation();
  a.pos.set(t.x, t.y, t.z);
  return a.pos;
}

function refreshSenseFrame(a) {
  const r = a.ragdoll;
  const head = r.limb('head') || r.limb('chest');
  if (head && !head.removed) {
    const t = head.rb.translation();
    a.eye.set(t.x, t.y + (head.userData.limbName === 'head' ? 0.02 : 0.5), t.z);
  } else {
    a.eye.copy(a.pos).setY(a.pos.y + 0.6);
  }
  // Facing comes from the ragdoll's own yaw (character faces -Z), not the head's
  // physical rotation: that is where the AI has decided to look, and it is stable
  // even while the body is being jostled.
  a.forward.set(-Math.sin(r.yaw), 0, -Math.cos(r.yaw));
}

// ── locomotion ───────────────────────────────────────────────────────────────
function setGoal(a, x, y, z) {
  a.goal.set(x, y, z);
  a.hasGoal = true;
  a.repathT = 0;
  a.stuckT = 0;
}

function clearGoal(a) {
  a.hasGoal = false;
  a.path.length = 0;
  a.pathIdx = 0;
  const r = a.ragdoll;
  if (r._moveDir) r._moveDir.set(0, 0, 0);
}

function buildPath(a) {
  a.path.length = 0;
  a.pathIdx = 0;
  const nav = Game.nav;
  if (nav && typeof nav.findPath === 'function') {
    let pts = null;
    try { pts = nav.findPath(a.pos, a.goal); } catch (e) { pts = null; }
    if (pts && !Array.isArray(pts) && Array.isArray(pts.points)) pts = pts.points;
    if (Array.isArray(pts)) {
      for (const p of pts) {
        if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.z)) continue;
        a.path.push(new THREE.Vector3(p.x, Number.isFinite(p.y) ? p.y : a.pos.y, p.z));
      }
      // drop leading waypoints we are already standing on
      while (a.path.length > 1 && horizDist(a.path[0], a.pos) < AI_CFG.waypointRadius) a.path.shift();
    }
  }
  if (!a.path.length) a.path.push(a.goal.clone());   // degrade to direct steering
}

function horizDist(p, q) {
  const dx = p.x - q.x, dz = p.z - q.z;
  return Math.sqrt(dx * dx + dz * dz);
}

/** One ray forward; if it is blocked, pick the clearer of two 55° detours. */
function avoid(a, dx, dz) {
  const y = a.pos.y + 0.5;
  _v1.set(a.pos.x, y, a.pos.z);
  _v2.set(a.pos.x + dx * 1.8, y, a.pos.z + dz * 1.8);
  if (losClear(_v1, _v2, a.exclude).clear) { a.avoidT = 0; return false; }
  const c = Math.cos(0.95), s = Math.sin(0.95);
  for (const sign of Math.random() < 0.5 ? [1, -1] : [-1, 1]) {
    const nx = dx * c - dz * s * sign, nz = dx * s * sign + dz * c;
    _v2.set(a.pos.x + nx * 1.8, y, a.pos.z + nz * 1.8);
    if (losClear(_v1, _v2, a.exclude).clear) {
      a.avoidX = nx; a.avoidZ = nz; a.avoidT = 0.6;
      return true;
    }
  }
  a.avoidX = -dz; a.avoidZ = dx; a.avoidT = 0.5;   // boxed in: slide sideways
  return true;
}

/**
 * Hand the ragdoll a facing and a move direction, then add a bounded assist
 * impulse at the pelvis. The assist is capped by `driveAccel` and gated on the
 * ragdoll actually standing (`support`, `uprightness`), so it can never be the
 * thing that knocks a guard over — if he is falling, it switches itself off.
 */
function drive(a, dx, dz, speed, dt) {
  const r = a.ragdoll;
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) { if (r._moveDir) r._moveDir.set(0, 0, 0); return; }
  dx /= len; dz /= len;

  // Knocked down: stop asking him to walk *or* turn. The engine's own get-up
  // controller needs a still pelvis to lever the torso over the feet, and a
  // standing move order fights it — that is the difference between a guard who
  // picks himself up in two seconds and one who squirms on his face forever.
  if (r.downed || !(r.uprightness > 0.5) || !(r.support > 0.15)) {
    if (r._moveDir) r._moveDir.set(0, 0, 0);
    return;
  }

  r.targetYaw = Math.atan2(-dx, -dz);

  // Self-limiting gait, two terms:
  //  · the more he is already leaning, the less we ask of him — otherwise a guard
  //    who clips a kerb at a jog keeps being shoved forward into the fall;
  //  · slow down to turn. The ragdoll slews its facing at 2.5 rad/s, so driving at
  //    full speed through a doubling-back waypoint means running sideways, and a
  //    body running sideways falls over. People slow down for corners; so does he.
  speed *= clamp((r.uprightness - 0.5) / 0.35, 0.3, 1);
  const align = clamp(-Math.sin(r.yaw) * dx + -Math.cos(r.yaw) * dz, -1, 1);
  speed *= 0.3 + 0.7 * clamp(align + 0.2, 0, 1);

  const mag = clamp(speed / AI_CFG.huntSpeed, 0.35, 1);
  if (r._moveDir) r._moveDir.set(dx * mag, 0, dz * mag);

  const pelvis = r.limb('pelvis');
  if (!pelvis || pelvis.removed) return;

  const v = pelvis.rb.linvel();
  let ex = dx * speed - v.x, ez = dz * speed - v.z;
  const em = Math.hypot(ex, ez);
  const cap = AI_CFG.driveAccel * dt;
  if (em > cap) { const k = cap / em; ex *= k; ez *= k; }
  const m = r.totalMass * r.support;
  pelvis.rb.applyImpulse({ x: ex * m, y: 0, z: ez * m }, true);
}

/** Walk toward the active goal. Returns true once we have arrived. */
function stepMove(a, dt, speed) {
  if (!a.hasGoal) return true;
  if (horizDist(a.goal, a.pos) <= AI_CFG.arriveRadius) { clearGoal(a); return true; }

  a.repathT -= dt;
  if (a.repathT <= 0 || !a.path.length) { a.repathT = AI_CFG.repathInterval; buildPath(a); }

  let wp = a.path[a.pathIdx];
  while (wp && horizDist(wp, a.pos) < AI_CFG.waypointRadius && a.pathIdx < a.path.length - 1) {
    a.pathIdx++; wp = a.path[a.pathIdx];
  }
  if (!wp) { clearGoal(a); return true; }
  if (a.pathIdx >= a.path.length - 1 && horizDist(wp, a.pos) < AI_CFG.arriveRadius) {
    clearGoal(a); return true;
  }

  let dx = wp.x - a.pos.x, dz = wp.z - a.pos.z;

  // Separation. Two guards converging on the same alarm point used to run into
  // each other at 3 m/s and both go down; these are real physics bodies, so they
  // have to be told to give each other room. Pure arithmetic — no rays.
  {
    const inv = 1 / (Math.hypot(dx, dz) || 1);
    dx *= inv; dz *= inv;
    let sx = 0, sz = 0;
    for (let i = 0; i < agents.length; i++) {
      const o = agents[i];
      if (o === a || !o.alive || o.state === 'dead') continue;
      const ox = a.pos.x - o.pos.x, oz = a.pos.z - o.pos.z;
      const d2 = ox * ox + oz * oz;
      if (d2 > AI_CFG.separation * AI_CFG.separation || d2 < 1e-4) continue;
      const d = Math.sqrt(d2);
      const w = (AI_CFG.separation - d) / AI_CFG.separation;
      sx += (ox / d) * w; sz += (oz / d) * w;
    }
    if (sx || sz) {
      dx += sx * AI_CFG.separationGain;
      dz += sz * AI_CFG.separationGain;
    }
  }

  a.avoidT -= dt;
  if (a.avoidT > 0) { dx = a.avoidX; dz = a.avoidZ; }
  else if ((frame + a.id) % AI_CFG.avoidEvery === 0) {
    const d = Math.hypot(dx, dz) || 1;
    if (avoid(a, dx / d, dz / d)) { dx = a.avoidX; dz = a.avoidZ; }
  }

  drive(a, dx, dz, speed, dt);

  // stuck detection — wedged on a kerb or a corpse: repath and try a detour
  a.stuckT += dt;
  if (a.stuckT >= AI_CFG.stuckTime) {
    if (horizDist(a.lastPos, a.pos) < AI_CFG.stuckDist) {
      a.repathT = 0;
      a.avoidX = -dz; a.avoidZ = dx; a.avoidT = 0.8;
    }
    a.stuckT = 0;
    a.lastPos.copy(a.pos);
  }
  return false;
}

/** Stand still and sweep the head back and forth. */
function idleLook(a, dt, center) {
  const r = a.ragdoll;
  if (r._moveDir) r._moveDir.set(0, 0, 0);
  a.lookT -= dt;
  if (a.lookT <= 0) {
    a.lookT = rnd(1.1, 2.2);
    a.lookYaw = (center ?? r.yaw) + rnd(-AI_CFG.patrolLookSweep, AI_CFG.patrolLookSweep);
  }
  r.targetYaw = a.lookYaw;
}

function faceTowards(a, p) {
  const dx = p.x - a.pos.x, dz = p.z - a.pos.z;
  if (Math.abs(dx) + Math.abs(dz) < 1e-4) return;
  a.ragdoll.targetYaw = Math.atan2(-dx, -dz);
}

// ── weapons ──────────────────────────────────────────────────────────────────
function equip(a, key) {
  if (a.gun || !key) return;
  const spawn = Game.spawnItem;
  if (typeof spawn !== 'function') return;
  const chest = a.ragdoll.limb('chest');
  if (!chest) return;
  const p = chest.position;
  let e = null;
  try { e = spawn(key, { x: p.x, y: p.y, z: p.z - AI_CFG.gunOffset }); } catch (err) { e = null; }
  if (!e || Array.isArray(e) || !e.userData || !e.userData.weapon) return;
  // The gun is carried, not simulated: fixed body so recoil cannot move it, and
  // sensor colliders so it neither shoves its owner nor blocks anybody's sight
  // line (physics.raycast skips sensors).
  try { e.rb.setBodyType(RAPIER.RigidBodyType.Fixed, true); } catch (err) { /* fine */ }
  for (const c of e.colliders) { try { c.setSensor(true); } catch (err) { /* fine */ } }
  e.destructible = false;
  e.userData.aiAgent = a;
  a.gun = e;
  a.exclude.push(e);
}

function holdWeapon(a, aimPoint) {
  const g = a.gun;
  if (!g || g.removed) return;
  const chest = a.ragdoll.limb('chest');
  if (!chest || chest.removed) { dropWeapon(a); return; }
  const c = chest.rb.translation();
  const f = a.forward;
  try {
    g.rb.setTranslation({
      x: c.x + f.x * AI_CFG.gunOffset,
      y: c.y + 0.02,
      z: c.z + f.z * AI_CFG.gunOffset,
    }, true);
    g.sync();
    const w = g.userData.weapon;
    if (aimPoint) w.aimAt(aimPoint);
    else { _v3.set(c.x + f.x * 12, c.y, c.z + f.z * 12); w.aimAt(_v3); }
  } catch (err) { /* body gone mid-frame */ }
}

function dropWeapon(a) {
  const g = a.gun;
  a.gun = null;
  if (!g || g.removed) return;
  const i = a.exclude.indexOf(g);
  if (i >= 0) a.exclude.splice(i, 1);
  try {
    for (const c of g.colliders) c.setSensor(false);
    g.rb.setBodyType(RAPIER.RigidBodyType.Dynamic, true);
    g.destructible = true;
    g.userData.aiAgent = null;
  } catch (err) { /* already gone */ }
}

/**
 * Aim with a human-sized error and pull the trigger. Error is refreshed on a slow
 * timer so a burst walks across the target instead of shimmering, it grows with
 * range and with the player's speed, and it shrinks with the guard's skill —
 * which tops out well short of perfect on purpose.
 */
function shoot(a, dt) {
  const g = a.gun;
  if (!g || g.removed) return;
  const w = g.userData.weapon;
  const P = PlayerProbe;

  a.aimT -= dt;
  if (a.aimT <= 0) {
    a.aimT = AI_CFG.aimJitterInterval;
    const spread = AI_CFG.aimSpread * (1 - a.skill) * (0.35 + a.sightDist / 10)
      * (1 + 0.5 * Math.min(1, P.speed / 4));
    a.aimErr.set(rnd(-1, 1), rnd(-0.6, 0.6), rnd(-1, 1)).normalize()
      .multiplyScalar(spread * Math.max(1, a.sightDist) * rnd(0.4, 1));
  }
  _aim.copy(P.chest).add(a.aimErr);

  // do not shoot a colleague in the back
  _v1.copy(_aim).sub(a.eye);
  const d = _v1.length();
  if (d > 1e-3) {
    _v1.multiplyScalar(1 / d);
    RayStats.rays++; RayStats.frameRays++;
    const h = raycast(a.eye, _v1, Math.min(d, AI_CFG.engageRange), a.exclude);
    if (h && h.entity && h.entity.owner && h.entity.owner.isRagdoll) {
      const other = agentOf(h.entity.owner);
      if (other && other !== a && other.alive) return;
    }
  }

  holdWeapon(a, _aim);
  let fired = false;
  try { fired = w.fire(); } catch (err) { fired = false; }
  if (fired) {
    a.shots++;
    try { emitNoise(w.muzzlePoint(), AI_CFG.gunshotLoudness, a); } catch (err) { /* ignore */ }
  }
}

function agentOf(ragdoll) {
  for (let i = 0; i < agents.length; i++) if (agents[i].ragdoll === ragdoll) return agents[i];
  return null;
}

// ── evidence ─────────────────────────────────────────────────────────────────
function addEvidence(kind, position, ragdoll) {
  for (const e of evidence) {
    if (e.kind === kind && e.ragdoll === ragdoll && ragdoll) return e;
    if (!ragdoll && e.kind === kind && horizDist(e.position, position) < 1.2) return e;
  }
  const ev = {
    id: evidenceSerial++,
    kind,                                   // 'corpse' | 'blood'
    position: new THREE.Vector3(position.x, position.y, position.z),
    ragdoll: ragdoll || null,
    radius: kind === 'corpse' ? DETECT.corpseRadius : DETECT.bloodRadius,
    seenBy: new Set(),
    discovered: false,
    t: simTime,
  };
  evidence.push(ev);
  if (evidence.length > 80) evidence.shift();
  return ev;
}

/** Public hook so gore / the player's body-dragging can drop a blood mark. */
function bloodMark(position) { return addEvidence('blood', position, null); }

function updateEvidence(dt) {
  // corpses follow their body (the player may be dragging it into a cupboard)
  for (let i = evidence.length - 1; i >= 0; i--) {
    const ev = evidence[i];
    const r = ev.ragdoll;
    if (ev.kind === 'corpse') {
      if (!r || r.removed) { evidence.splice(i, 1); continue; }
      const c = r.limb ? (r.limb('chest') || r.limbs[0]) : null;
      if (c && !c.removed) {
        const t = c.rb.translation();
        // moved far enough to count as a different hiding place: forget who saw it
        if (horizDist(ev.position, t) > 2.5) ev.seenBy.clear();
        ev.position.set(t.x, t.y, t.z);
      }
    }
  }
  // register bodies nobody has told us about yet (the contract target, bystanders)
  const list = Game.ragdolls;
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r || r.removed || r.alive) continue;
    if (r._aiCorpseLogged) continue;
    r._aiCorpseLogged = true;
    const p = r.position;
    addEvidence('corpse', p, r);
    addEvidence('blood', p, null);
  }
}

/** One cheap ray at most: is there something incriminating in front of this agent? */
function scanEvidence(a) {
  if (a.kind !== 'guard' && a.kind !== 'civilian') return false;
  for (let i = 0; i < evidence.length; i++) {
    const ev = evidence[i];
    if (ev.seenBy.has(a.id)) continue;
    if (ev.ragdoll === a.ragdoll) continue;
    const dx = ev.position.x - a.pos.x, dz = ev.position.z - a.pos.z;
    const d = Math.sqrt(dx * dx + dz * dz);
    if (d > ev.radius) continue;
    if (d > 2.5) {
      const inv = 1 / d;
      const cosA = dx * inv * a.forward.x + dz * inv * a.forward.z;
      if (cosA < DETECT.evidenceCos) continue;          // behind him: not yet
    }
    _v1.set(ev.position.x, ev.position.y + 0.35, ev.position.z);
    if (!losClear(a.eye, _v1, a.exclude).clear) continue;
    ev.seenBy.add(a.id);
    a.foundEvidence = ev;
    a.stimulus.copy(ev.position);
    a.hasStimulus = true;
    a.suspicion = Math.max(a.suspicion, 0.78);
    return true;
  }
  return false;
}

// ── noise ────────────────────────────────────────────────────────────────────
function emitNoise(position, loudness, source) {
  if (!position || !(loudness > 0)) return;
  const l = clamp(loudness, 0, 2);
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i];
    if (a === source || !a.alive || a.state === 'dead') continue;
    if (!agentPos(a)) continue;
    let h = hearingResponse(a.eye, position, l);
    if (h <= 0.001) continue;
    // one ray: a wall between you and the sound muffles it badly
    _v1.set(position.x, position.y + 0.4, position.z);
    if (!losClear(a.eye, _v1, a.exclude).clear) h *= DETECT.noiseOcclusion;
    if (h <= 0.02) continue;

    // loudness already widened the radius; do not charge for it twice
    const bump = DETECT.noiseGain * h;
    a.suspicion = clamp(a.suspicion + bump, 0, 1);

    // he heard *roughly* where — far-off shots do not hand him your address
    const dist = a.eye.distanceTo(position);
    const j = hearingJitter(dist);
    a.stimulus.set(
      position.x + rnd(-j, j),
      position.y,
      position.z + rnd(-j, j));
    a.hasStimulus = true;
    if (a.state === 'patrol' && a.suspicion >= DETECT.suspiciousAt) enterState(a, 'suspicious');
  }
}

// ── alarms ───────────────────────────────────────────────────────────────────
function raiseAlarm(position, radius, origin) {
  alarmT = Math.max(alarmT, AI_CFG.alarmHold);
  alarmPoint.set(position.x, position.y, position.z);
  for (let i = 0; i < agents.length; i++) {
    const a = agents[i];
    if (!a.alive || a.state === 'dead') continue;
    if (a === origin) continue;
    if (!agentPos(a)) continue;
    const d = horizDist(a.pos, position);
    if (radius && d > radius) continue;
    const s = AI_CFG.alarmSpread;
    a.lastKnown.set(position.x + rnd(-s, s), position.y, position.z + rnd(-s, s));
    a.hasLastKnown = true;
    a.stimulus.copy(a.lastKnown);
    a.hasStimulus = true;
    a.suspicion = 1;
    enterState(a, 'alerted');
  }
}

// ── state machine ────────────────────────────────────────────────────────────
function enterState(a, s) {
  if (a.state === s || a.state === 'dead') return;
  a.state = s;
  a.stateT = 0;
  a.inspectT = 0;
  // Always drop the old destination. A guard who is told the alarm has gone off
  // must not keep walking to the patrol waypoint he happened to be heading for.
  clearGoal(a);
  if (s === 'patrol') {
    a.foundEvidence = null;
    a.hasStimulus = false;
    a.hasLastKnown = false;
  } else if (s === 'suspicious') {
    /* stands still */
  } else if (s === 'investigating') {
    const t = a.hasStimulus ? a.stimulus : (a.hasLastKnown ? a.lastKnown : null);
    if (t) setGoal(a, t.x, t.y, t.z); else enterState(a, 'searching');
  } else if (s === 'searching') {
    const c = a.hasLastKnown ? a.lastKnown : (a.hasStimulus ? a.stimulus : a.pos);
    a.searchList = searchPoints(c, AI_CFG.searchStops);
    a.searchIdx = 0;
    a.searchT = AI_CFG.searchTime;
  } else if (s === 'alerted') {
    a.lostT = 0;
    a.reactionT = a.reaction;
  }
}

function searchPoints(center, n) {
  const out = [];
  const cover = Game.city && Game.city.cover;
  if (Array.isArray(cover)) {
    const r2 = AI_CFG.searchRadius * AI_CFG.searchRadius;
    for (let i = 0; i < cover.length && out.length < n * 2; i++) {
      const p = cover[i] && cover[i].position;
      if (!p) continue;
      const dx = p.x - center.x, dz = p.z - center.z;
      if (dx * dx + dz * dz > r2) continue;
      out.push(new THREE.Vector3(p.x, p.y ?? center.y, p.z));
    }
  }
  while (out.length < n) {
    const ang = Math.random() * TAU, rad = rnd(3, AI_CFG.searchRadius);
    out.push(new THREE.Vector3(center.x + Math.cos(ang) * rad, center.y, center.z + Math.sin(ang) * rad));
  }
  // keep the closest n so the sweep looks purposeful
  out.sort((p, q) => horizDist(p, center) - horizDist(q, center));
  return out.slice(0, n);
}

function behavePatrol(a, dt) {
  const speed = AI_CFG.patrolSpeed;
  if (a.waitT > 0) {
    a.waitT -= dt;
    idleLook(a, dt, null);
    return;
  }
  if (!a.hasGoal) {
    if (a.route && a.route.length) {
      const p = a.route[a.routeIdx % a.route.length];
      a.routeIdx = (a.routeIdx + 1) % a.route.length;
      setGoal(a, p.x, p.y, p.z);
    } else {
      const ang = Math.random() * TAU, rad = rnd(4, AI_CFG.wanderRadius);
      setGoal(a, a.home.x + Math.cos(ang) * rad, a.home.y, a.home.z + Math.sin(ang) * rad);
    }
  }
  if (stepMove(a, dt, speed)) a.waitT = rnd(AI_CFG.patrolWait[0], AI_CFG.patrolWait[1]);
}

function behaveSuspicious(a, dt) {
  const t = a.hasStimulus ? a.stimulus : (a.hasLastKnown ? a.lastKnown : null);
  if (t) faceTowards(a, t);
  else idleLook(a, dt, null);
  if (a.ragdoll._moveDir) a.ragdoll._moveDir.set(0, 0, 0);
  // The louder / more definite the stimulus, the sooner he stops squinting at it
  // and walks over to look. A faint rustle gets the full 5 s of standing and
  // staring; a smashed window gets about a second and a half.
  const hold = AI_CFG.suspiciousHold * clamp(1.15 - Math.max(a.meter, a.suspicion), 0.25, 1);
  if (a.stateT > hold) {
    if (a.hasStimulus) enterState(a, 'investigating');
    else enterState(a, 'patrol');
  }
}

function behaveInvestigating(a, dt) {
  const arrived = stepMove(a, dt, AI_CFG.investigateSpeed);
  if (!arrived) return;
  const ev = a.foundEvidence;
  if (ev && !ev.discovered) {
    faceTowards(a, ev.position);
    a.inspectT += dt;
    if (a.inspectT >= AI_CFG.inspectTime) {
      ev.discovered = true;
      if (a.kind === 'guard') {
        raiseAlarm(ev.position, 0, null);       // 0 radius = the whole district
        Game.audio?.play?.('scream', { position: a.pos, volume: 0.5 });
      } else {
        a.ragdoll.scream?.(1);
        emitNoise(a.pos, AI_CFG.screamLoudness, a);
        enterState(a, 'alerted');
      }
      a.foundEvidence = null;
    }
    return;
  }
  a.inspectT += dt;
  idleLook(a, dt, null);
  if (a.inspectT > 2.2) enterState(a, 'searching');
}

function behaveSearching(a, dt) {
  a.searchT -= dt;
  if (a.searchT <= 0) {
    a.meter = 0; a.suspicion = 0;
    enterState(a, 'patrol');
    return;
  }
  if (!a.hasGoal) {
    if (a.searchIdx < a.searchList.length) {
      const p = a.searchList[a.searchIdx++];
      setGoal(a, p.x, p.y, p.z);
    } else {
      idleLook(a, dt, null);
      if (a.searchT > 2) a.searchT = 2;
      return;
    }
  }
  if (stepMove(a, dt, AI_CFG.investigateSpeed)) idleLook(a, dt, null);
}

function behaveAlerted(a, dt) {
  const P = PlayerProbe;
  const seeing = a.losFrac > 0 && a.sinceSeen < 0.4 && P.valid;

  if (a.kind === 'civilian') {
    const from = a.hasLastKnown ? a.lastKnown : alarmPoint;
    const dx = a.pos.x - from.x, dz = a.pos.z - from.z;
    const d = Math.hypot(dx, dz) || 1;
    setGoal(a, a.pos.x + (dx / d) * 8, a.pos.y, a.pos.z + (dz / d) * 8);
    stepMove(a, dt, AI_CFG.fleeSpeed);
    a.screamT -= dt;
    if (a.screamT <= 0) {
      a.screamT = AI_CFG.screamInterval;
      a.ragdoll.scream?.(0.9);
      emitNoise(a.pos, AI_CFG.screamLoudness, a);
    }
    if (a.stateT > 22) enterState(a, 'patrol');
    return;
  }

  if (seeing) {
    a.lostT = 0;
    a.lastKnown.copy(P.chest);
    a.hasLastKnown = true;
    faceTowards(a, P.chest);

    const dist = a.sightDist;
    const inArc = a.forward.x * (P.chest.x - a.pos.x) + a.forward.z * (P.chest.z - a.pos.z);
    const facing = inArc > 0 && Math.acos(clamp(
      inArc / Math.max(1e-4, Math.hypot(P.chest.x - a.pos.x, P.chest.z - a.pos.z)), -1, 1)) < AI_CFG.fireArc;

    if (a.gun && dist < AI_CFG.engageRange) {
      if (a.ragdoll._moveDir) a.ragdoll._moveDir.set(0, 0, 0);   // plant to shoot
      a.reactionT -= dt;
      if (a.reactionT <= 0 && facing) {
        a.burstT -= dt;
        if (a.burstT <= 0) {
          a.burstOn = !a.burstOn;
          a.burstT = a.burstOn ? rnd(AI_CFG.burstOn[0], AI_CFG.burstOn[1])
            : rnd(AI_CFG.burstOff[0], AI_CFG.burstOff[1]);
        }
        if (a.burstOn) shoot(a, dt);
      } else {
        holdWeapon(a, P.chest);
      }
      // close the distance a little if he is far out
      if (dist > AI_CFG.engageRange * 0.7) {
        setGoal(a, P.chest.x, P.chest.y, P.chest.z);
        stepMove(a, dt, AI_CFG.investigateSpeed);
      } else clearGoal(a);
      return;
    }
    // unarmed: charge
    setGoal(a, P.chest.x, P.chest.y, P.chest.z);
    stepMove(a, dt, AI_CFG.huntSpeed);
    return;
  }

  a.burstOn = false;
  a.lostT += dt;
  if (a.hasLastKnown) {
    if (!a.hasGoal) setGoal(a, a.lastKnown.x, a.lastKnown.y, a.lastKnown.z);
    if (stepMove(a, dt, AI_CFG.huntSpeed)) idleLook(a, dt, null);
  } else if (a.hasStimulus) {
    if (!a.hasGoal) setGoal(a, a.stimulus.x, a.stimulus.y, a.stimulus.z);
    if (stepMove(a, dt, AI_CFG.huntSpeed)) idleLook(a, dt, null);
  } else {
    idleLook(a, dt, null);
  }
  if (a.lostT > AI_CFG.lostContactTime) enterState(a, 'searching');
}

// ── per-agent update ─────────────────────────────────────────────────────────
function updateAgent(a, dt) {
  const r = a.ragdoll;
  if (!r || r.removed) { a.state = 'dead'; a.alive = false; return; }

  if (!r.alive) {
    if (a.alive) {
      a.alive = false;
      a.state = 'dead';
      a.meter = 0; a.suspicion = 0;
      dropWeapon(a);
      const p = r.position;
      addEvidence('corpse', p, r);
      addEvidence('blood', p, null);
      r._aiCorpseLogged = true;
    }
    return;
  }
  if (!agentPos(a)) return;
  refreshSenseFrame(a);

  // a hit registered last frame: if he is still standing, he knows he is under fire
  if (a.hurtPending) {
    const h = a.hurtPending;
    a.hurtPending = null;
    a.suspicion = 1;
    const src = PlayerProbe.valid ? PlayerProbe.chest : h;
    a.lastKnown.copy(src); a.hasLastKnown = true;
    a.stimulus.copy(src); a.hasStimulus = true;
    enterState(a, 'alerted');
    if (a.kind === 'guard') raiseAlarm(src, AI_CFG.shoutRadius, null);
  }

  // knocked out / concussed: no senses, no legs. Drop the accumulated sense time
  // too, or he integrates the whole blackout in one go the instant he comes round.
  if (r.consciousness < 0.25 || r.stunned > 0.35) {
    if (r._moveDir) r._moveDir.set(0, 0, 0);
    a.senseAcc = 0;
    return;
  }

  // He was choked out rather than killed, and he has just woken up. Everyone is
  // about to hear about it — which is the price of a non-lethal takedown.
  if (a.wakeAlarm && r.consciousness > 0.5) {
    a.wakeAlarm = false;
    a.suspicion = 1;
    enterState(a, 'alerted');
    if (a.kind === 'guard') raiseAlarm(a.pos, 0, a);
    else { a.ragdoll.scream?.(1); emitNoise(a.pos, AI_CFG.screamLoudness, a); }
  }

  a.stateT += dt;
  a.senseAcc += dt;

  // ── sensing slice ──
  if ((frame % AI_CFG.senseSlice) === a.phase) {
    const sdt = a.senseAcc;
    a.senseAcc = 0;
    const gain = visionGain(a);
    integrateMeter(a, gain, sdt);
    if (gain > 0) {
      a.lastKnown.copy(PlayerProbe.chest);
      a.hasLastKnown = true;
      a.stimulus.copy(PlayerProbe.chest);
      a.hasStimulus = true;
    }
    if (!a.foundEvidence && a.state !== 'alerted') scanEvidence(a);
  }

  // ── escalation ──
  const aware = Math.max(a.meter, a.suspicion);
  if (a.meter >= DETECT.spottedAt) {
    if (a.state !== 'alerted') {
      enterState(a, 'alerted');
      if (a.kind === 'guard') raiseAlarm(a.lastKnown, AI_CFG.shoutRadius, a);
      else { a.suspicion = 1; alarmT = Math.max(alarmT, AI_CFG.alarmHold * 0.5); }
    }
  } else if (aware >= DETECT.investigateAt) {
    if (a.state === 'patrol' || a.state === 'suspicious') enterState(a, 'investigating');
  } else if (aware >= DETECT.suspiciousAt) {
    if (a.state === 'patrol') enterState(a, 'suspicious');
  } else if (a.state === 'suspicious' && aware < DETECT.suspiciousAt * 0.6) {
    enterState(a, 'patrol');
  }

  // ── behaviour ──
  switch (a.state) {
    case 'patrol': behavePatrol(a, dt); break;
    case 'suspicious': behaveSuspicious(a, dt); break;
    case 'investigating': behaveInvestigating(a, dt); break;
    case 'searching': behaveSearching(a, dt); break;
    case 'alerted': behaveAlerted(a, dt); break;
    default: break;
  }

  if (a.gun && a.state !== 'alerted') holdWeapon(a, null);
}

// ── public API ───────────────────────────────────────────────────────────────

/** Step every agent. Call once per frame from the mission loop, after updateRagdolls. */
export function updateAI(dt) {
  if (Game.paused) return;
  if (!(dt > 0)) return;
  if (dt > 0.1) dt = 0.1;
  frame++;
  simTime += dt;
  beginFrame();

  refreshPlayer(dt);
  updateEvidence(dt);

  if (alarmT > 0) alarmT = Math.max(0, alarmT - dt);

  let maxAware = 0;
  let level = alarmT > 0 ? 3 : 0;
  let alive = 0;

  for (let i = agents.length - 1; i >= 0; i--) {
    const a = agents[i];
    if (!a.ragdoll || a.ragdoll.removed) { dropWeapon(a); agents.splice(i, 1); continue; }
    try { updateAgent(a, dt); } catch (err) { console.warn('[ai] agent update failed', err); }
    if (a.state === 'dead') { a.awareness = 0; continue; }
    alive++;
    const aware = Math.max(a.meter, a.suspicion);
    a.awareness = aware;
    if (aware > maxAware) maxAware = aware;
    if (a.state === 'alerted') level = 3;
    else if (a.state === 'investigating' || a.state === 'searching') level = Math.max(level, 2);
    else if (a.state === 'suspicious') level = Math.max(level, 1);
  }

  AI.detection = clamp(maxAware, 0, 1);
  AI.alertLevel = level;
  AI.alertName = ALERT_NAMES[level];
  AI.aliveAgents = alive;
  AI.evidence = evidence;
  AI.raysPerFrame = raysPerFrame();

  if (level >= 3 && !detectedFired) {
    detectedFired = true;
    try { Game.mission?.onPlayerDetected?.(); } catch (err) { /* mission not ready */ }
  } else if (level === 0) detectedFired = false;
}

/**
 * Something made a sound. `loudness` is roughly 0..1:
 *   sprinting footstep 0.2 · door 0.5 · breaking glass 0.75 · gunshot 1.0
 * Audible radius is DETECT.noiseRadius × loudness (48 m at 1.0), attenuated with
 * distance and halved through a wall. Agents get a *jittered* source position, so
 * a distant shot draws attention to a neighbourhood, not to your exact tile.
 */
export function noise(position, loudness = 0.5) {
  if (!position) return;
  emitNoise(position, loudness, null);
}

/** Full district alert. Everyone converges on `position`. */
export function alarm(position) {
  const p = position || alarmPoint;
  raiseAlarm(p, 0, null);
}

/**
 * The player took someone down by hand. Called by player.js as
 * `Game.ai.onTakedown(ragdoll, { silent, lethal, by })`.
 *
 * A silent lethal takedown deliberately does nothing loud: the body simply becomes
 * evidence (updateEvidence picks it up), so the only way it costs you is if someone
 * walks past it. A *non-lethal* takedown is a loan, not a gift — he wakes up and
 * raises the alarm himself.
 */
export function onTakedown(ragdoll, opts = {}) {
  if (!ragdoll) return;
  const a = agentOf(ragdoll);
  if (opts.silent === false) {
    const p = ragdoll.position;
    emitNoise(p, 0.45, a);
  }
  if (!a) return;
  if (opts.lethal === false) {
    a.wakeAlarm = true;
    a.meter = 0;
    a.suspicion = 0;
    clearGoal(a);
  }
}

/**
 * Spawn a patrolling guard. Returns the **Ragdoll** (with `.agent` attached), so
 * mission.js and friends can treat it like any other body.
 * opts: { route:[{x,y,z}], patrolRadius, weapon:'pistol'|'smg'|…|null, skill:0..1,
 *         yaw, shirt, pants, name }
 */
export function spawnGuard(position, opts = {}) {
  const spawn = Game.spawnHuman;
  if (typeof spawn !== 'function') return null;
  const r = spawn(position, {
    name: opts.name || 'Guard',
    yaw: opts.yaw ?? Math.random() * TAU,
    shirt: opts.shirt ?? 0x22262e,
    pants: opts.pants ?? 0x1b1e24,
    shoes: 0x121215,
    muscleStrength: opts.muscleStrength ?? 1.0,
  });
  const a = makeAgent(r, 'guard', opts);
  a.home.set(position.x, position.y, position.z);
  a.pos.copy(a.home);
  a.lastPos.copy(a.home);

  if (Array.isArray(opts.route) && opts.route.length) {
    a.route = opts.route.map((p) => new THREE.Vector3(p.x, p.y ?? position.y, p.z));
  } else {
    const rad = opts.patrolRadius ?? 9;
    const n = 3 + ((Math.random() * 2) | 0);
    const base = Math.random() * TAU;
    a.route = [];
    for (let i = 0; i < n; i++) {
      const ang = base + (i / n) * TAU;
      a.route.push(new THREE.Vector3(
        position.x + Math.cos(ang) * rad, position.y, position.z + Math.sin(ang) * rad));
    }
  }
  hookRagdoll(a);
  agents.push(a);
  a.phase = (agents.length - 1) % AI_CFG.senseSlice;
  equip(a, a.weaponKey);
  return r;
}

/** Spawn a civilian: wanders, panics, screams, never shoots. Returns the Ragdoll. */
export function spawnCivilian(position, opts = {}) {
  const spawn = Game.spawnHuman;
  if (typeof spawn !== 'function') return null;
  const r = spawn(position, {
    name: opts.name || 'Civilian',
    yaw: opts.yaw ?? Math.random() * TAU,
  });
  const a = makeAgent(r, 'civilian', opts);
  a.weaponKey = null;
  a.home.set(position.x, position.y, position.z);
  a.pos.copy(a.home);
  a.lastPos.copy(a.home);
  hookRagdoll(a);
  agents.push(a);
  a.phase = (agents.length - 1) % AI_CFG.senseSlice;
  return r;
}

// Per-limb damage hooks. We only *record* the hit; it is acted on at the start of
// the next AI tick, by which time a lethal wound has already killed him. That is
// what lets a clean, silent kill leave the district completely unaware, while a
// guard who survives being shot at reacts immediately.
function hookRagdoll(a) {
  for (const l of a.ragdoll.limbs) {
    const prev = l.onDamage;
    l.onDamage = (amount, info) => {
      if (prev) { try { prev(amount, info); } catch (e) { /* keep ours alive */ } }
      if (amount < 1.5) return;
      const p = info && info.point ? info.point : a.pos;
      a.hurtPending = new THREE.Vector3(p.x, p.y, p.z);
    };
  }
}

/** Remove every agent (mission restart). Corpses and evidence go with them. */
export function reset() {
  for (const a of agents) {
    dropWeapon(a);
    try { a.ragdoll?.remove?.(); } catch (err) { /* already gone */ }
  }
  agents.length = 0;
  evidence.length = 0;
  alarmT = 0;
  detectedFired = false;
  simTime = 0;
  AI.detection = 0;
  AI.alertLevel = 0;
  AI.alertName = ALERT_NAMES[0];
}

export const AI = {
  agents,
  detection: 0,          // 0..1, max awareness across all agents — the HUD meter
  alertLevel: 0,         // 0 calm · 1 suspicious · 2 searching · 3 alarm
  alertName: 'calm',
  updateAI,
  noise,
  alarm,
  spawnGuard,
  spawnCivilian,
  // extras the integrator and sibling modules use; not part of the required surface
  reset,
  clear: reset,
  onTakedown,
  bloodMark,
  evidence,
  aliveAgents: 0,
  raysPerFrame: 0,
  cfg: AI_CFG,
  detectCfg: DETECT,
  get alarmActive() { return alarmT > 0; },
  get alarmPoint() { return alarmPoint; },
};

export default AI;
