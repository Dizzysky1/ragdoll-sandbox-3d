// Headless verification for src/mission/ai.js + src/mission/detection.js.
// Real Rapier physics, real ragdolls, real weapons — a THREE.Group stands in for the
// scene and there is no renderer.  Run from the project root:  node verify-ai.mjs
import * as THREE from 'three';
import { Game } from '../src/game.js';
import { initPhysics, stepPhysics, entities } from '../src/physics.js';
import { spawnHuman, updateRagdolls } from '../src/ragdoll.js';
import { AnatomyAPI } from '../src/anatomy.js';
import { updateBallistics } from '../src/ballistics.js';
import { updateGore } from '../src/gore.js';
import { spawnItem } from '../src/items/index.js';
import { AI, updateAI, noise, alarm, AI_CFG } from '../src/mission/ai.js';
import { PlayerProbe, RayStats, DETECT } from '../src/mission/detection.js';

await initPhysics();
Game.scene = new THREE.Group();
Game.anatomy = AnatomyAPI;
Game.spawnHuman = spawnHuman;
Game.spawnItem = spawnItem;
Game.ai = AI;

Game.createEntity({
  shape: { type: 'box', size: [600, 4, 600] }, position: { x: 0, y: -2, z: 0 },
  type: 'fixed', material: 'concrete', name: 'Ground', kind: 'static',
  mesh: new THREE.Group(), destructible: false,
});

// ── player stub ──────────────────────────────────────────────────────────────
// Mirrors the real src/mission/player.js contract: `position` is FEET-anchored and
// `eyeHeight` is live (1.62 standing / 0.95 crouched). ANCHOR=1 switches to a
// centre-anchored capsule with no eyeHeight, to prove the fallback ray-probe works.
const ANCHOR = process.env.ANCHOR === 'center' ? 'center' : 'feet';
const player = {
  position: new THREE.Vector3(0, 0, 0),
  velocity: new THREE.Vector3(),
  crouching: false, sprinting: false, noiseLevel: 0, lightExposure: 1,
  alive: true, health: 100,
};
if (ANCHOR === 'feet') player.eyeHeight = 1.62;
Game.player = player;

function setPlayer(x, z, o = {}) {
  player.crouching = !!o.crouch;
  const feetY = o.y ?? 0;
  if (ANCHOR === 'feet') {
    player.position.set(x, feetY, z);
    player.eyeHeight = player.crouching ? 0.95 : 1.62;
  } else {
    player.position.set(x, feetY + (player.crouching ? 0.62 : 0.95), z);
  }
  player.sprinting = !!o.sprint;
  player.noiseLevel = o.noiseLevel ?? 0;
  player.lightExposure = o.light ?? 1;
  player.velocity.set(o.vx ?? 0, 0, o.vz ?? 0);
}

const DT = 1 / 60;
let aiMs = 0, aiFrames = 0;

function tick(seconds, each) {
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n; i++) {
    stepPhysics(DT);
    for (const e of entities.values()) if (e.onUpdate && !e.removed) { try { e.onUpdate(DT); } catch { } }
    updateBallistics(DT);
    updateRagdolls(DT);
    updateGore(DT);
    const t0 = process.hrtime.bigint();
    updateAI(DT);
    aiMs += Number(process.hrtime.bigint() - t0) / 1e6; aiFrames++;
    if (each) each(i);
  }
}

function clearWorldAgents() {
  AI.reset();
  for (const r of [...Game.ragdolls]) r.remove();
  for (const e of [...entities.values()]) {
    if (e.name === 'Ground' || e.kind === 'static' && e.name === 'Ground') continue;
    if (e.name === 'Ground') continue;
    if (e.kind === 'static' && e.name !== 'Ground') e.remove();
    else if (e.name !== 'Ground') e.remove();
  }
  setPlayer(0, 0, { light: 1 });
  PlayerProbe.entity = null;
}

function wall(x, z, w, h, d) {
  return Game.createEntity({
    shape: { type: 'box', size: [w, h, d] }, position: { x, y: h / 2, z },
    type: 'fixed', material: 'concrete', name: 'Wall', kind: 'static',
    mesh: new THREE.Group(), destructible: false,
  });
}

const yawTo = (fx, fz) => Math.atan2(-fx, -fz);
const f2 = (v) => +v.toFixed(2);
const f3 = (v) => +v.toFixed(3);
const line = (s) => console.log(s);
const hdr = (s) => console.log('\n──── ' + s + ' ' + '─'.repeat(Math.max(0, 58 - s.length)));

const agentFor = (r) => (r && r.agent) || null;

const results = {};

// ═════════════════════════════════════════════════════════════════════════════
// (a) a guard walks a patrol route, stays upright and reaches his waypoints
// ═════════════════════════════════════════════════════════════════════════════
hdr('(a) patrol locomotion');
{
  for (const useNav of [false, true]) {
    clearWorldAgents();
    setPlayer(0, 400, { light: 0 });                 // player far away, invisible
    // A deliberate L-shaped detour: if the agent really consumes the nav path the
    // distance walked must come out noticeably longer than the straight line.
    let navCalls = 0;
    Game.nav = useNav ? {
      findPath(from, to) {
        navCalls++;
        return [{ x: from.x, y: from.y, z: to.z }, { x: to.x, y: to.y, z: to.z }];
      },
    } : null;

    const route = [
      { x: 0, y: 0, z: -12 }, { x: 12, y: 0, z: -6 }, { x: 9, y: 0, z: 7 }, { x: -4, y: 0, z: 4 },
    ];
    const g = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, { route, weapon: 'pistol', name: 'Patroller' }));
    tick(2);                                          // settle

    let minUpright = 1, falls = 0, dist = 0, minSupport = 1;
    const reached = new Set();
    let prev = g.pos.clone();
    tick(60, () => {
      const r = g.ragdoll;
      minUpright = Math.min(minUpright, r.uprightness);
      minSupport = Math.min(minSupport, r.support);
      if (r.uprightness < 0.35) falls++;
      dist += prev.distanceTo(g.pos); prev.copy(g.pos);
      for (let i = 0; i < route.length; i++) {
        const p = route[i];
        if (Math.hypot(p.x - g.pos.x, p.z - g.pos.z) < 2.0) reached.add(i);
      }
    });
    const r = g.ragdoll;
    const res = {
      nav: useNav ? 'stub findPath (L-shaped detour)' : 'none (direct steering)',
      navCalls,
      waypointsReached: reached.size + '/' + route.length,
      pathDistance_m: f2(dist),
      avgSpeed_ms: f2(dist / 60),
      finalUprightness: f3(r.uprightness),
      minUprightness: f3(minUpright),
      framesBelow035: falls,
      minSupport: f3(minSupport),
      alive: r.alive,
      pelvisY: f3(r.limb('pelvis').rb.translation().y),
    };
    line(JSON.stringify(res));
    results['patrol_' + (useNav ? 'nav' : 'direct')] = res;
  }
  Game.nav = null;
}

// ═════════════════════════════════════════════════════════════════════════════
// (b) light exposure — lit vs shadow at the same distance
// (c) movement — sprint vs walk vs crouch
// ═════════════════════════════════════════════════════════════════════════════
function detectTrial(label, dist, opts, maxT = 20, px = 0, pz = null) {
  clearWorldAgents();
  // guard at origin facing -Z; player straight ahead at -dist
  setPlayer(0, 400, { light: 0 });                  // out of sight while he settles
  const g = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, { route: [{ x: 0, y: 0, z: 0 }], weapon: null, patrolRadius: 0 }));
  g.ragdoll.yaw = g.ragdoll.targetYaw = yawTo(0, -1);
  tick(1.5);
  // clean slate: he is standing his post, unaware
  g.meter = 0; g.suspicion = 0; g.state = 'patrol'; g.sinceSeen = 99; g.waitT = 999;
  setPlayer(px, pz === null ? -dist : pz, opts);
  let t = 0, timeToSpot = null, rate = 0;
  tick(maxT, () => {
    t += DT;
    g.ragdoll.targetYaw = yawTo(0, -1);              // he is standing his post
    if (rate === 0 && t >= 0.5) rate = g.meter / t;
    if (timeToSpot === null && g.meter >= 1) timeToSpot = t;
  });
  const res = {
    label, dist_m: f2(dist),
    playerAt: '(' + px + ',' + (pz === null ? -dist : pz) + ')',
    light: opts.light ?? 1,
    posture: opts.crouch ? 'crouched' : opts.sprint ? 'sprinting' : 'walking',
    fillRate_perSec: f3(rate),
    meterAfter: f3(g.meter),
    timeToSpotted_s: timeToSpot === null ? 'never (>' + maxT + 's)' : f2(timeToSpot),
    state: g.state,
    alertLevel: AI.alertLevel,
  };
  line(JSON.stringify(res));
  results[label] = res;
  return res;
}

function detectTrialAt(label, px, pz, opts, maxT) {
  const d = Math.hypot(px, pz);
  return detectTrial(label, d, opts, maxT, px, pz);
}

hdr('(b) light exposure at 10 m, standing still in the open');
detectTrial('lit_1.0', 10, { light: 1.0 }, 12);
detectTrial('dim_0.4', 10, { light: 0.4 }, 12);
detectTrial('shadow_0.0', 10, { light: 0.0 }, 12);

hdr('(b2) cone and range gates');
detectTrialAt('behind_guard', 0, 10, { light: 1 }, 12);      // player standing behind him
detectTrialAt('beyond_range_30m', 0, -30, { light: 1 }, 12); // past the 26 m sight range
detectTrialAt('edge_of_cone', 12, -8, { light: 1 }, 12);     // ~56 deg off the nose

hdr('(c) movement, fully lit at 10 m');
detectTrial('move_sprint', 10, { light: 1, sprint: true, noiseLevel: 0.9, vx: 0, vz: 5 }, 12);
detectTrial('move_walk', 10, { light: 1, noiseLevel: 0.3, vz: 1.6 }, 12);
detectTrial('move_crouch', 10, { light: 1, crouch: true, noiseLevel: 0.05 }, 12);

// ═════════════════════════════════════════════════════════════════════════════
// (d) breaking line of sight drains the meter and de-escalates
// ═════════════════════════════════════════════════════════════════════════════
hdr('(d) breaking line of sight');
{
  clearWorldAgents();
  setPlayer(0, 400, { light: 0 });
  const g = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, { route: [{ x: 0, y: 0, z: 0 }], weapon: null }));
  g.ragdoll.yaw = g.ragdoll.targetYaw = yawTo(0, -1);
  tick(1.5, () => { g.ragdoll.targetYaw = yawTo(0, -1); });
  g.meter = 0; g.suspicion = 0; g.state = 'patrol'; g.sinceSeen = 99; g.waitT = 999;
  setPlayer(0, -10, { light: 1 });
  let t = 0;
  tick(1.2, () => { t += DT; g.ragdoll.targetYaw = yawTo(0, -1); });
  const peak = g.meter, peakState = g.state;

  wall(0, -6, 8, 3.2, 0.5);                       // slam a wall between them
  const samples = [];
  let tt = 0;
  tick(9, (i) => {
    tt += DT;
    g.ragdoll.targetYaw = yawTo(0, -1);
    if (i % 60 === 0) samples.push(f3(g.meter));
  });
  const res = {
    meterWithLOS: f3(peak), stateWithLOS: peakState,
    meterEachSecondAfterWall: samples,
    finalMeter: f3(g.meter),
    finalState: g.state,
    alertLevel: AI.alertLevel,
  };
  line(JSON.stringify(res));
  results.los_break = res;
}

// ═════════════════════════════════════════════════════════════════════════════
// (e) a noise event draws the nearest guard
// ═════════════════════════════════════════════════════════════════════════════
hdr('(e) noise investigation');
{
  clearWorldAgents();
  setPlayer(0, 400, { light: 0 });
  const near = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, { route: [{ x: 0, y: 0, z: 0 }], weapon: null }));
  const far = agentFor(AI.spawnGuard({ x: 60, y: 0.05, z: 0 }, { route: [{ x: 60, y: 0, z: 0 }], weapon: null }));
  tick(2);
  const src = new THREE.Vector3(0, 1, -18);
  const d0 = Math.hypot(src.x - near.pos.x, src.z - near.pos.z);
  const fd0 = Math.hypot(src.x - far.pos.x, src.z - far.pos.z);
  noise(src, 0.75);                                 // breaking glass
  const stateAfterNoise = near.state;
  const suspicion = f3(near.suspicion);
  const farSuspicion = f3(far.suspicion);
  const seq = [near.state];
  let closest = d0;
  tick(60, () => {
    if (seq[seq.length - 1] !== near.state) seq.push(near.state);
    closest = Math.min(closest, Math.hypot(src.x - near.pos.x, src.z - near.pos.z));
  });
  const d1 = Math.hypot(src.x - near.pos.x, src.z - near.pos.z);
  const fd1 = Math.hypot(src.x - far.pos.x, src.z - far.pos.z);
  const res = {
    nearGuard: {
      suspicionOnHearing: suspicion, stateOnHearing: stateAfterNoise,
      distanceToNoise: f2(d0) + ' -> ' + f2(d1),
      closestApproach_m: f2(closest),
      closed_m: f2(d0 - closest),
      stateSequence: seq.join(' -> '),
    },
    farGuard_60m: { suspicion: farSuspicion, state: far.state, distance: f2(fd0) + ' -> ' + f2(fd1) },
    alertLevel: AI.alertLevel,
  };
  line(JSON.stringify(res));
  results.noise = res;
}

// ═════════════════════════════════════════════════════════════════════════════
// (+) a guard who is shot but survives raises the alarm himself
// ═════════════════════════════════════════════════════════════════════════════
hdr('(+) wounded guard reacts');
{
  clearWorldAgents();
  setPlayer(0, -30, { light: 0 });                   // unseen shooter in the dark
  const hit = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, { route: [{ x: 0, y: 0, z: 0 }], weapon: 'pistol' }));
  const mate = agentFor(AI.spawnGuard({ x: 14, y: 0.05, z: 0 }, { route: [{ x: 14, y: 0, z: 0 }], weapon: 'pistol' }));
  tick(2);
  const before = AI.alertLevel;
  const arm = hit.ragdoll.limb('leftForearm');
  arm.damage(14, { type: 'bullet', point: arm.position, normal: new THREE.Vector3(0, 0, 1) });
  tick(3);
  const res = {
    alertBefore: before,
    woundedAlive: hit.ragdoll.alive,
    woundedState: hit.state,
    mateState: mate.state,
    alertLevel: AI.alertLevel,
  };
  line(JSON.stringify(res));
  results.wounded = res;
}

// ═════════════════════════════════════════════════════════════════════════════
// (+) null-safety: no player, no city, no nav, no item spawner
// ═════════════════════════════════════════════════════════════════════════════
hdr('(+) null-safety (briefing screen: nothing published yet)');
{
  clearWorldAgents();
  const savedPlayer = Game.player, savedItem = Game.spawnItem;
  Game.player = null; Game.city = null; Game.nav = null; Game.spawnItem = null;
  const g = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, {}));
  const c = agentFor(AI.spawnCivilian({ x: 5, y: 0.05, z: 0 }));
  let threw = null;
  let quiet = null;
  try {
    tick(8);
    quiet = { detection: AI.detection, alertLevel: AI.alertLevel, guardState: g.state };
    noise(new THREE.Vector3(0, 1, 5), 1);
    alarm(new THREE.Vector3(0, 1, 5));
    tick(14);
    for (const a of AI.agents) a.__minUp = 1;
    tick(10, () => { for (const a of AI.agents) a.__minUp = Math.min(a.__minUp, a.ragdoll.uprightness); });
  } catch (e) { threw = String(e && e.message); }
  const res = {
    threw,
    withNoPlayerPublished: quiet,
    afterAlarm: { detection: f3(AI.detection), alertLevel: AI.alertLevel },
    guardArmed: !!g.gun, guardState: g.state, civilianState: c.state,
    guardUpright: f3(g.ragdoll.uprightness), civilianUpright: f3(c.ragdoll.uprightness),
    minUprightLast10s: [f3(g.__minUp ?? 1), f3(c.__minUp ?? 1)],
  };
  line(JSON.stringify(res));
  results.null_safety = res;
  Game.player = savedPlayer; Game.spawnItem = savedItem;
}

// ═════════════════════════════════════════════════════════════════════════════
// (f) a guard finds a corpse and raises the alarm
// ═════════════════════════════════════════════════════════════════════════════
hdr('(f) body discovery');
{
  clearWorldAgents();
  setPlayer(0, 400, { light: 0 });
  const victim = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: -12 }, { route: [{ x: 0, y: 0, z: -12 }], weapon: null }));
  const patrol = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, {
    route: [{ x: 0, y: 0, z: -14 }, { x: 0, y: 0, z: 0 }], weapon: 'pistol',
  }));
  tick(2);
  const before = AI.alertLevel;
  victim.ragdoll.die('test');                        // silent, but the body is left in the open
  tick(1);
  const afterDeath = { alertLevel: AI.alertLevel, evidence: AI.evidence.length };
  let alarmAt = null, discovered = null;
  let t = 0;
  tick(30, () => {
    t += DT;
    if (discovered === null && patrol.foundEvidence) discovered = t;
    if (alarmAt === null && AI.alertLevel >= 3) alarmAt = t;
  });
  const res = {
    alertBeforeKill: before,
    afterDeath,
    sawBodyAt_s: discovered === null ? 'never' : f2(discovered),
    alarmAt_s: alarmAt === null ? 'never' : f2(alarmAt),
    finalAlertLevel: AI.alertLevel,
    patrolState: patrol.state,
  };
  line(JSON.stringify(res));
  results.body_discovery = res;
}

// ═════════════════════════════════════════════════════════════════════════════
// (g) a silent, unseen kill leaves the world unaware
// ═════════════════════════════════════════════════════════════════════════════
hdr('(f2) a hidden body is not found');
{
  clearWorldAgents();
  setPlayer(0, 400, { light: 0 });
  // a small room off the patrol route; the body goes inside it
  wall(-2.5, -12, 1, 3, 6); wall(2.5, -12, 1, 3, 6);
  wall(0, -15, 6, 3, 1); wall(0, -9, 6, 3, 1);
  const victim = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: -12 }, { route: [{ x: 0, y: 0, z: -12 }], weapon: null }));
  const patrol = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, {
    route: [{ x: 0, y: 0, z: -7.5 }, { x: 0, y: 0, z: 0 }], weapon: 'pistol',
  }));
  tick(2);
  victim.ragdoll.die('hidden takedown');
  let maxAlert = 0, passes = 0;
  let wasNear = false;
  tick(45, () => {
    maxAlert = Math.max(maxAlert, AI.alertLevel);
    const near = Math.abs(patrol.pos.z + 7.5) < 2.5;
    if (near && !wasNear) passes++;
    wasNear = near;
  });
  const res = {
    patrolPassesWithin2mOfTheWall: passes,
    closestPatrolApproachToBody_m: f2(Math.hypot(patrol.pos.x, patrol.pos.z + 12)),
    sawBody: !!patrol.foundEvidence || AI.evidence.some((e) => e.discovered),
    maxAlertLevel: maxAlert,
    finalAlertLevel: AI.alertLevel,
    pass: maxAlert === 0,
  };
  line(JSON.stringify(res));
  results.hidden_body = res;
}

hdr('(g) silent unseen kill');
{
  clearWorldAgents();
  setPlayer(2, 2, { light: 0, crouch: true });        // hiding in shadow beside the kill
  wall(0, -20, 30, 4, 1);                            // solid wall between the two guards
  const victim = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, { route: [{ x: 0, y: 0, z: 0 }], weapon: null }));
  const other = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: -40 }, { route: [{ x: 0, y: 0, z: -40 }], weapon: 'pistol' }));
  tick(2);
  const preAlert = AI.alertLevel;
  victim.ragdoll.die('silent takedown');
  let maxAlert = 0, maxDetect = 0;
  tick(25, () => {
    maxAlert = Math.max(maxAlert, AI.alertLevel);
    maxDetect = Math.max(maxDetect, AI.detection);
  });
  const res = {
    alertBefore: preAlert,
    maxAlertLevelAfterKill: maxAlert,
    maxDetectionAfterKill: f3(maxDetect),
    finalAlertLevel: AI.alertLevel,
    otherGuardState: other.state,
    otherGuardSuspicion: f3(other.suspicion),
    pass: maxAlert === 0,
  };
  line(JSON.stringify(res));
  results.silent_kill = res;
}

// ═════════════════════════════════════════════════════════════════════════════
// alerted guards actually shoot
// ═════════════════════════════════════════════════════════════════════════════
hdr('(+) onTakedown: silent kill vs. knockout');
{
  clearWorldAgents();
  setPlayer(2, 2, { light: 0, crouch: true });
  const a = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: 0 }, { route: [{ x: 0, y: 0, z: 0 }], weapon: 'pistol' }));
  const b = agentFor(AI.spawnGuard({ x: 0, y: 0.05, z: -50 }, { route: [{ x: 0, y: 0, z: -50 }], weapon: 'pistol' }));
  tick(2);
  // lethal + silent: exactly what player.js does on F from behind
  a.ragdoll.die('takedown');
  AI.onTakedown(a.ragdoll, { silent: true, lethal: true });
  tick(6);
  const afterKill = AI.alertLevel;

  // now knock the second one out instead of killing him
  b.ragdoll.knockout(4);
  AI.onTakedown(b.ragdoll, { silent: true, lethal: false });
  tick(2);
  const whileOut = { alertLevel: AI.alertLevel, state: b.state, conscious: f3(b.ragdoll.consciousness) };
  let wokeAt = null, t = 0;
  tick(25, () => { t += DT; if (wokeAt === null && b.state === 'alerted') wokeAt = t; });
  const res = {
    silentLethal_alertLevel: afterKill,
    knockedOut_whileUnconscious: whileOut,
    wokeAndRaisedAlarmAt_s: wokeAt === null ? 'never' : f2(wokeAt),
    finalAlertLevel: AI.alertLevel,
  };
  line(JSON.stringify(res));
  results.takedown = res;
}

hdr('(+) alerted guards engage');
{
  clearWorldAgents();
  setPlayer(0, -14, { light: 1, sprint: true, noiseLevel: 1 });
  const g1 = agentFor(AI.spawnGuard({ x: -3, y: 0.05, z: 0 }, { weapon: 'pistol', skill: 0.6 }));
  const g2 = agentFor(AI.spawnGuard({ x: 3, y: 0.05, z: 0 }, { weapon: 'smg', skill: 0.6 }));
  tick(2);
  alarm(new THREE.Vector3(0, 1, -14));
  tick(12);
  const res = {
    states: [g1.state, g2.state],
    shotsFired: [g1.shots, g2.shots],
    alertLevel: AI.alertLevel,
    bothUpright: [f3(g1.ragdoll.uprightness), f3(g2.ragdoll.uprightness)],
    bothAlive: [g1.ragdoll.alive, g2.ragdoll.alive],
    distanceToPlayer: [f2(g1.sightDist), f2(g2.sightDist)],
  };
  line(JSON.stringify(res));
  results.engage = res;
}

// ═════════════════════════════════════════════════════════════════════════════
// (h) 20 agents — per-frame cost
// ═════════════════════════════════════════════════════════════════════════════
hdr('(h) performance, 20 agents');
{
  clearWorldAgents();
  setPlayer(0, 0, { light: 1 });
  // a small block of walls so the raycasts have something to hit
  for (let i = 0; i < 8; i++) wall(-30 + i * 9, -18, 7, 6, 1);
  for (let i = 0; i < 8; i++) wall(-30 + i * 9, 18, 7, 6, 1);
  for (let i = 0; i < 14; i++) {
    const ang = (i / 14) * Math.PI * 2;
    agentFor(AI.spawnGuard({ x: Math.cos(ang) * 22, y: 0.05, z: Math.sin(ang) * 22 }, { weapon: 'pistol', patrolRadius: 7 }));
  }
  for (let i = 0; i < 6; i++) {
    const ang = (i / 6) * Math.PI * 2;
    agentFor(AI.spawnCivilian({ x: Math.cos(ang) * 13, y: 0.05, z: Math.sin(ang) * 13 }));
  }
  setPlayer(0, 120, { light: 0 });                  // nobody has seen anything: steady state
  tick(3);

  function measure(label, seconds) {
    RayStats.rays = 0; RayStats.frames = 0; RayStats.frameRays = 0; RayStats.peak = 0;
    aiMs = 0; aiFrames = 0;
    let fallFrames = 0;
    const t0 = process.hrtime.bigint();
    tick(seconds, () => {
      for (const a of AI.agents) if (a.ragdoll.alive && a.ragdoll.uprightness < 0.35) fallFrames++;
    });
    const wall_ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const r = {
      scenario: label,
      agents: AI.agents.length,
      bodies: entities.size,
      updateAI_ms_per_frame: f3(aiMs / aiFrames),
      raycasts_per_frame: f2(RayStats.rays / RayStats.frames),
      peak_raycasts_in_one_frame: RayStats.peak,
      wholeSim_ms_per_frame_incl_physics: f3(wall_ms / (seconds / DT)),
      alertLevel: AI.alertLevel,
      upright: AI.agents.filter((a) => a.ragdoll.alive && a.ragdoll.uprightness > 0.6).length
        + '/' + AI.agents.filter((a) => a.ragdoll.alive).length,
      agentFrames_below035_upright: fallFrames + ' of ' + (AI.agents.length * Math.round(seconds / DT)),
    };
    line(JSON.stringify(r));
    return r;
  }
  results.perf_calm = measure('calm patrol', 20);
  setPlayer(0, 0, { light: 1, sprint: true, noiseLevel: 1 });
  alarm(new THREE.Vector3(0, 1, 0));
  tick(1);
  results.perf_alarm = measure('full alarm, everyone hunting + firing', 15);
}

hdr('summary');
console.log(JSON.stringify(results, null, 1));
