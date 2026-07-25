// detection.js — the senses. Everything here answers one question: "how fast is this
// agent becoming aware of the player right now?"  It owns no state machine and no
// behaviour; ai.js drives it and reacts to the numbers.
//
// The model is deliberately *graded*. A guard never flips from blind to omniscient:
// he accumulates a 0..1 detection meter at a rate that is the product of five
// independent, individually readable factors —
//
//   rate = BASE · (distance · angle · light + proximity) · movement · lineOfSight · alertness
//
// Every one of those is something the player can see themselves doing something about:
// stand in shadow, stay far away, stay out of the cone, crouch, break line of sight.
// The meter drains when line of sight breaks, so ducking behind a wall genuinely helps.
//
// Light exposure is the strongest lever by design: it scales BOTH the rate and the
// usable range of the cone, so a guard's effective sight range in pitch darkness is
// `darkRangeFloor` (22%) of his lit range. Standing still in a dark alley 10 m from a
// guard is mathematically undetectable; the same spot under a street lamp is ~1 second.
//
// Frozen-engine dependencies only: physics.raycast + Game.

import * as THREE from 'three';
import { Game } from '../game.js';
import { raycast } from '../physics.js';

const DEG = Math.PI / 180;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ── tuning ───────────────────────────────────────────────────────────────────
// Numbers are seconds / metres / radians. Everything a designer would want to
// touch lives here and nowhere else.
export const DETECT = {
  // cones
  guardFov: 118 * DEG,      // full angle, so ±59° from the nose
  guardRange: 26,           // metres, in good light
  civFov: 100 * DEG,
  civRange: 15,
  proximityRadius: 2.8,     // you are *felt* this close, cone or no cone (still needs LOS)

  // meter dynamics
  baseRate: 1.6,            // meter/second at point blank, centred, lit, walking
  drainRate: 0.34,          // meter/second once LOS is lost
  drainAlerted: 0.15,       // slower once he's actively hunting you
  linger: 0.55,             // seconds he keeps staring at where you were before draining
  suspicionDecay: 0.055,    // per second — the hearing/evidence channel bleeds off slowly

  // light
  darkRangeFloor: 0.22,     // fraction of range still usable at lightExposure = 0
  lightFloor: 0.05,         // fraction of rate still available at lightExposure = 0
  lightGamma: 0.8,          // <1 => the first bit of light hurts you more than the last bit

  // shaping
  distFalloff: 0.75,        // exponent on the linear (1 - d/range) term
  edgeFalloff: 0.65,        // rate multiplier lost at the very edge of the cone
  peripheral: 0.32,         // multiplier for someone inside proximityRadius but outside the cone

  // movement
  crouchMul: 0.45,
  sprintMul: 1.9,
  noiseMul: 0.45,           // × player.noiseLevel
  speedMul: 0.25,           // × min(1, speed/4 m·s⁻¹)

  // line of sight
  losSlack: 0.45,           // a hit this close to the sample point counts as "reached it"
  closeSampleRange: 14,     // beyond this we only spend one ray on a visible player
  wallMargin: 1.2,          // a blocker this far in front of the player ends the query early

  // per-state perception multipliers — a hunting guard notices you faster
  alertMul: { patrol: 1.0, suspicious: 1.15, investigating: 1.3, searching: 1.35, alerted: 1.5, dead: 0 },

  // thresholds the state machine reads
  suspiciousAt: 0.30,
  investigateAt: 0.70,
  spottedAt: 1.0,

  // hearing
  noiseRadius: 48,          // metres at loudness 1.0
  noiseGain: 1.15,          // suspicion added at zero distance (clamped to 1)
  noiseFalloff: 0.95,       // exponent: ~linear, so a shot still carries at 30 m
  noiseOcclusion: 0.5,      // multiplier when a wall is between ear and source
  noiseJitter: 0.14,        // metres of positional error per metre of distance
  noiseJitterMax: 7,

  // evidence
  corpseRadius: 8,
  bloodRadius: 4.5,
  evidenceCos: 0.15,        // cos of the arc a body/blood pool is noticed in (~±81°) — wider
                            //  than the vision cone, because you do not need to be staring at
                            //  a corpse to register it
};

// ── ray budget accounting ────────────────────────────────────────────────────
export const RayStats = { rays: 0, frameRays: 0, frames: 0, peak: 0 };

export function beginFrame() {
  RayStats.frames++;
  if (RayStats.frameRays > RayStats.peak) RayStats.peak = RayStats.frameRays;
  RayStats.frameRays = 0;
}
export function resetRayStats() {
  RayStats.rays = 0; RayStats.frameRays = 0; RayStats.frames = 0; RayStats.peak = 0;
}
export function raysPerFrame() {
  return RayStats.frames ? RayStats.rays / RayStats.frames : 0;
}

// ── player probe ─────────────────────────────────────────────────────────────
// Player.position may be the capsule centre or the feet depending on how player.js
// anchors its character controller, and we must not guess wrong — a 0.9 m error in
// the sample points is the difference between "sees you" and "sees the floor".
// So we resolve it once a second with a single downward ray fired from just above
// head height: it either lands on the top of the player's own capsule (centre
// anchored) or starts inside it (feet anchored, distance ≈ 0).  As a bonus it
// discovers the player's Entity, which lets LOS rays recognise the player as a
// non-blocker.
const _v = new THREE.Vector3();
const _dir = new THREE.Vector3();
const DOWN = new THREE.Vector3(0, -1, 0);

export const PlayerProbe = {
  valid: false,
  pos: new THREE.Vector3(),
  head: new THREE.Vector3(),
  chest: new THREE.Vector3(),
  knees: new THREE.Vector3(),
  light: 1, crouch: false, sprint: false, noise: 0, speed: 0,
  alive: true,
  entity: null,
  headOff: 0.82,            // resolved offset of the crown above Player.position
  headLive: false,          // true when headOff comes from Player.eyeHeight each frame
  _probeT: 0,
  _resolved: false,
};

function resolveAnchor(P, p) {
  _v.set(p.x, p.y + 1.35, p.z);
  RayStats.rays++; RayStats.frameRays++;
  const h = raycast(_v, DOWN, 3.2, null);
  if (!h) return;                                   // no collider yet — keep the default
  if (h.distance < 0.06) {                          // started inside the capsule => feet anchored
    P.headOff = (pl && pl.height ? pl.height : 1.8) * 0.95;
    P._resolved = true;
    return;
  }
  const topY = h.point.y;
  const off = topY - p.y;
  if (off > 0.15 && off < 1.6) {                    // plausible crown of a standing capsule
    P.headOff = off;
    P._resolved = true;
    if (h.entity && !P.entity) P.entity = h.entity;  // the player's own body
  }
}

/** Sample Game.player once per frame. Everything downstream reads PlayerProbe. */
export function refreshPlayer(dt) {
  const P = PlayerProbe;
  const pl = Game.player;
  if (!pl || !pl.position || pl.alive === false) {
    P.valid = false;
    return P;
  }
  const p = pl.position;
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) { P.valid = false; return P; }

  P.pos.set(p.x, p.y, p.z);
  if (pl.entity) P.entity = pl.entity;

  // player.js publishes a live `eyeHeight` above its (feet-anchored) position and
  // shrinks it while crouching, so when it is there we take it verbatim every
  // frame and must NOT apply our own crouch scaling on top — that would count the
  // crouch twice and sink the sample points into the pavement.
  if (typeof pl.eyeHeight === 'number' && pl.eyeHeight > 0.2) {
    P.headOff = pl.eyeHeight + 0.08;
    P.headLive = true;
    P._resolved = true;
  } else {
    P.headLive = false;
    P._probeT -= dt;
    if (P._probeT <= 0) { P._probeT = P._resolved ? 2.0 : 0.35; resolveAnchor(P, p); }
  }

  P.crouch = !!pl.crouching;
  P.sprint = !!pl.sprinting;
  P.noise = clamp(pl.noiseLevel ?? 0, 0, 1);
  P.light = clamp(pl.lightExposure ?? 1, 0, 1);
  P.alive = pl.alive !== false;
  const vel = pl.velocity;
  P.speed = vel ? Math.hypot(vel.x || 0, vel.z || 0) : 0;

  const crownOff = P.headLive ? P.headOff : P.headOff * (P.crouch ? 0.68 : 1);
  P.head.set(p.x, p.y + crownOff - 0.10, p.z);
  P.chest.set(p.x, p.y + crownOff - 0.48 * (P.crouch ? 0.7 : 1), p.z);
  P.knees.set(p.x, p.y + crownOff - 1.20 * (P.crouch ? 0.55 : 1), p.z);
  P.valid = true;
  return P;
}

// ── line of sight ────────────────────────────────────────────────────────────
const _los = { clear: false, block: 0 };

/**
 * One ray from `from` to `to`. Returns the shared `_los` record — do not keep it.
 * A hit within `losSlack` of the destination, or on the player's own body, counts
 * as clear: that is what stops the player's own collider from shadowing them.
 */
export function losClear(from, to, exclude) {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (dist < 1e-4) { _los.clear = true; _los.block = 0; return _los; }
  _dir.set(dx / dist, dy / dist, dz / dist);
  RayStats.rays++; RayStats.frameRays++;
  const h = raycast(from, _dir, dist, exclude);
  if (!h) { _los.clear = true; _los.block = dist; return _los; }
  _los.block = h.distance;
  if (PlayerProbe.entity && h.entity === PlayerProbe.entity) { _los.clear = true; return _los; }
  _los.clear = h.distance >= dist - DETECT.losSlack;
  return _los;
}

/**
 * How much of the player is exposed to this eye, 0..1.
 * Costs one ray in the common cases (fully visible far away / solidly walled off),
 * two or three only when the silhouette is partially broken by cover — which is
 * exactly when the extra precision is worth paying for.
 */
export function losFraction(eye, exclude, distance) {
  const P = PlayerProbe;
  const near = distance < DETECT.closeSampleRange;

  const chest = losClear(eye, P.chest, exclude);
  if (chest.clear) {
    if (!near) return 1;
    return losClear(eye, P.knees, exclude).clear ? 1 : 0.62;   // legs in cover
  }
  // solid wall well in front of the player: no point sampling the rest of him
  if (chest.block < distance - DETECT.wallMargin) return 0;

  if (losClear(eye, P.head, exclude).clear) return 0.45;       // head over a crate
  if (near && losClear(eye, P.knees, exclude).clear) return 0.3;
  return 0;
}

// ── vision ───────────────────────────────────────────────────────────────────
/**
 * Detection meter gain for one agent, in meter-units per second. 0 means "drain".
 * `agent` must carry: eye (Vector3), forward (unit Vector3), fov, range, state,
 * exclude (array of entities the ray must ignore — its own limbs).
 * Writes agent.losFrac / agent.sightDist / agent.inCone as a side effect so the
 * state machine and any debug HUD can read them without recomputing.
 */
export function visionGain(agent) {
  const P = PlayerProbe;
  agent.losFrac = 0; agent.inCone = false; agent.sightDist = Infinity;
  if (!P.valid || !P.alive) return 0;

  const eye = agent.eye;
  const dx = P.chest.x - eye.x, dy = P.chest.y - eye.y, dz = P.chest.z - eye.z;
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  agent.sightDist = d;

  // 1. range gate — scaled by light, so darkness shrinks the cone itself
  const light = P.light;
  const effRange = agent.range * (DETECT.darkRangeFloor + (1 - DETECT.darkRangeFloor) * light);
  const prox = DETECT.proximityRadius;
  if (d > effRange && d > prox) return 0;

  // 2. cone gate — cheap dot product before any ray is spent
  const inv = d > 1e-5 ? 1 / d : 0;
  const cosA = (dx * inv) * agent.forward.x + (dy * inv) * agent.forward.y + (dz * inv) * agent.forward.z;
  const half = agent.fov * 0.5;
  const cosHalf = Math.cos(half);
  const inCone = cosA >= cosHalf;
  agent.inCone = inCone;
  if (!inCone && d > prox) return 0;

  // 3. line of sight — the only part that costs rays
  const vis = losFraction(eye, agent.exclude, d);
  agent.losFrac = vis;
  if (vis <= 0) return 0;

  // 4. the graded terms
  const distF = Math.pow(clamp(1 - d / Math.max(0.5, effRange), 0, 1), DETECT.distFalloff);
  let angF;
  if (inCone) {
    const t = Math.acos(clamp(cosA, -1, 1)) / Math.max(1e-3, half);
    angF = 1 - DETECT.edgeFalloff * t * t;
  } else {
    angF = DETECT.peripheral;
  }
  const lightF = DETECT.lightFloor + (1 - DETECT.lightFloor) * Math.pow(light, DETECT.lightGamma);
  const proxF = clamp(1 - d / prox, 0, 1) * 0.55;   // someone right beside you registers regardless

  const motionF = (P.crouch ? DETECT.crouchMul : 1)
    * (P.sprint ? DETECT.sprintMul : 1)
    * (1 + DETECT.noiseMul * P.noise)
    * (1 + DETECT.speedMul * Math.min(1, P.speed / 4));

  const alertF = DETECT.alertMul[agent.state] ?? 1;

  return DETECT.baseRate * (distF * angF * lightF + proxF) * motionF * vis * alertF;
}

/** Integrate one agent's meter. `gain` is the value from visionGain, `dt` its real elapsed time. */
export function integrateMeter(agent, gain, dt) {
  if (gain > 0) {
    agent.meter = Math.min(1, agent.meter + gain * dt);
    agent.sinceSeen = 0;
  } else {
    agent.sinceSeen += dt;
    if (agent.sinceSeen > DETECT.linger) {
      const drain = agent.state === 'alerted' || agent.state === 'searching'
        ? DETECT.drainAlerted : DETECT.drainRate;
      agent.meter = Math.max(0, agent.meter - drain * dt);
    }
  }
  if (agent.suspicion > 0) agent.suspicion = Math.max(0, agent.suspicion - DETECT.suspicionDecay * dt);
  return agent.meter;
}

// ── hearing ──────────────────────────────────────────────────────────────────
/** Unoccluded audibility of a sound at `pos` for an ear at `earPos`, 0..1. */
export function hearingResponse(earPos, pos, loudness) {
  const radius = DETECT.noiseRadius * loudness;
  if (radius <= 0) return 0;
  const dx = pos.x - earPos.x, dy = (pos.y - earPos.y) * 0.6, dz = pos.z - earPos.z;
  const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (d >= radius) return 0;
  // Near-linear falloff on a radius that is itself proportional to loudness: a
  // gunshot is still worth investigating from 25 m away, a footstep is not worth
  // anything from 8 m. Squaring this was the difference between guards reacting
  // to a smashed window across the street and shrugging it off entirely.
  return Math.pow(1 - d / radius, DETECT.noiseFalloff);
}

/** Positional error a listener has about a distant sound, in metres. */
export function hearingJitter(distance) {
  return Math.min(DETECT.noiseJitterMax, distance * DETECT.noiseJitter);
}

export default {
  DETECT, PlayerProbe, RayStats,
  refreshPlayer, losClear, losFraction, visionGain, integrateMeter,
  hearingResponse, hearingJitter, beginFrame, resetRayStats, raysPerFrame,
};
