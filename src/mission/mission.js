// src/mission/mission.js — NIGHTFALL contract flow.
//
//   briefing ──accept──▸ loadout ──insert──▸ playing ──▸ success
//        ▲                                      │           │
//        └──────── new contract ────────────────┴──▸ failed ┘
//
// Everything a contract is — the district it happens in, who the target is, what
// they are wearing, which secondary objectives are on the table — is derived from a
// single integer seed through a local PRNG. `Math.random()` is never called during
// generation, so a seed always reproduces the same contract, and "Retry" genuinely
// replays the same job while "New contract" rebuilds the world from scratch.
//
// Cross-module reads are all null-guarded: this file works with no city, no AI and
// no player attached, which is what makes it testable headlessly.
//
// Integration, in order:
//   Mission.onBuild = (seed, loadout) => { /* generate the district, spawn NPCs */ };
//   initMissionUI(document.getElementById('ui-root'));   // once
//   initHUD(document.getElementById('ui-root'));         // once, from hud.js
//   Mission.newContract();                               // shows the briefing
//   ...each frame: Mission.update(dt); updateHUD(dt);
//
// The player/AI modules report events through:
//   Mission.onTargetKilled(info)  Mission.onPlayerDetected()  Mission.onPlayerKilled()
//   Mission.onShotFired(kitIdOrItemKey)  Mission.onNoise(loudness)
//   Mission.onCivilianKilled(r)   Mission.onGuardKilled(r)

import * as THREE from 'three';
import { Game } from '../game.js';
import { createLoadoutScreen, defaultLoadout, makeLoadout } from './loadout.js';

// ── tiny DOM helpers ─────────────────────────────────────────────────────────
const NS_SVG = 'http://www.w3.org/2000/svg';

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = String(v);
      else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, String(v));
    }
  }
  for (const kid of kids.flat(3)) {
    if (kid == null || kid === false) continue;
    el.appendChild(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

function svg(tag, attrs, ...kids) {
  const el = document.createElementNS(NS_SVG, tag);
  if (attrs) for (const k of Object.keys(attrs)) { if (attrs[k] != null) el.setAttribute(k, String(attrs[k])); }
  for (const kid of kids.flat(3)) { if (kid) el.appendChild(kid); }
  return el;
}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const hex = (c) => '#' + (c >>> 0).toString(16).padStart(6, '0');

// ─────────────────────────────────────────────────────────────────────────────
// seeded randomness
// ─────────────────────────────────────────────────────────────────────────────

/** FNV-1a — turns any string into a 32-bit seed. */
export function hashSeed(input) {
  const s = String(input);
  let x = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; }
  return x >>> 0;
}

/**
 * Accept a seed as a number, a numeric string (the form shown on screen — typing
 * `4711` back in must return contract 4711) or any other string, which is hashed.
 */
export function normaliseSeed(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return Math.floor(v) >>> 0;
  const s = String(v).trim();
  if (/^\d{1,10}$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n) && n <= 4294967295) return n >>> 0;
  }
  return hashSeed(s);
}

/** mulberry32. Deterministic, fast, good enough for flavour text and layout picks. */
export function makeRng(seed) {
  let a = (typeof seed === 'number' && Number.isFinite(seed)) ? (Math.floor(seed) >>> 0) : hashSeed(seed);
  if (a === 0) a = 0x9e3779b9;
  const rng = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  rng.int = (n) => Math.floor(rng() * n);
  rng.range = (a2, b2) => a2 + rng() * (b2 - a2);
  rng.pick = (arr) => arr[Math.floor(rng() * arr.length) % arr.length];
  rng.chance = (p) => rng() < p;
  rng.shuffle = (arr) => {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const t = out[i]; out[i] = out[j]; out[j] = t;
    }
    return out;
  };
  return rng;
}

// ─────────────────────────────────────────────────────────────────────────────
// contract generation
// ─────────────────────────────────────────────────────────────────────────────

const D_ADJ = ['Ashen', 'Black', 'Cold', 'Old', 'Low', 'Grey', 'Iron', 'Salt', 'Hollow', 'Pale',
  'Bitter', 'Quiet', 'Drowned', 'Crooked', 'Silent', 'Broken', 'Red'];
const D_NAME = ['Marrow', 'Kessel', 'Vantry', 'Harrow', 'Brack', 'Sable', 'Ostrow', 'Calder',
  'Draymoor', 'Lachlan', 'Verrin', 'Thorne', 'Almsley', 'Kirkwall', 'Pell', 'Gaunt', 'Mereholt', 'Ryke'];
const D_KIND = ['Row', 'Quay', 'Gate', 'Cross', 'Yard', 'Reach', 'Wharf', 'Terrace', 'Rise',
  'Hollow', 'End', 'Bank', 'Mile', 'Junction', 'Wynd', 'Court', 'Locks', 'Arches'];

const D_CHARACTER = [
  'Warehouses, wet asphalt and nobody who wants to be a witness.',
  'Tenements stacked over shuttered shopfronts. Every third lamp is dead.',
  'A finance strip after hours — glass, marble and private security.',
  'Market stalls packed away for the night, canvas snapping in the wind.',
  'Freight yards and container stacks. The noise never quite stops.',
  'Old civic blocks turned into offices nobody visits after six.',
  'A nightlife block: neon, queues, and doormen with earpieces.',
  'Half-demolished terraces and scaffolding all the way to the roofline.',
];
const D_WEATHER = ['light rain', 'heavy rain', 'sea fog', 'clear and cold', 'drizzle', 'low mist', 'still air'];

const FIRST = ['Adrian', 'Kesler', 'Milo', 'Sacha', 'Verity', 'Dmitri', 'Ines', 'Roan', 'Talia',
  'Bastien', 'Corvin', 'Nadia', 'Emrys', 'Lucia', 'Ottoline', 'Rasmus', 'Yusuf', 'Marta',
  'Cassian', 'Ilse', 'Theo', 'Vesna', 'Aurel', 'Petra'];
const LAST = ['Vance', 'Kroeger', 'Halloway', 'Duquesne', 'Ferro', 'Barlow', 'Nkemdi', 'Strand',
  'Achebe', 'Voss', 'Marchetti', 'Okonjo', 'Lindqvist', 'Rennick', 'Adeyemi', 'Sokolov',
  'Grieves', 'Baumann', 'Cortazar', 'Whitlock', 'Ozdemir', 'Pryce'];
const ALIAS_A = ['Grey', 'Iron', 'Pale', 'Silent', 'Little', 'Old', 'Glass', 'Copper', 'Winter', 'Half'];
const ALIAS_B = ['Cardinal', 'Sparrow', 'Ledger', 'Broker', 'Priest', 'Widow', 'Fox', 'Surgeon',
  'Auditor', 'Magpie', 'Wolf', 'Clerk'];

const ROLES = [
  { role: 'Arms Broker', ctx: 'Moves crates through the port that customs is paid not to open.' },
  { role: 'Chemist', ctx: 'Cooks for three separate crews and keeps a ledger on all of them.' },
  { role: 'Money Launderer', ctx: 'Turns street cash into property, one shell company a week.' },
  { role: 'Cartel Accountant', ctx: 'Knows every number, which is why two families want him breathing.' },
  { role: 'Union Fixer', ctx: 'Decides which docks strike and which men stop turning up at all.' },
  { role: 'Precinct Captain', ctx: 'Runs the district like a franchise and takes a cut of everything in it.' },
  { role: 'Data Broker', ctx: 'Sells the addresses of people like you to people like your employer.' },
  { role: 'Club Owner', ctx: 'The club is a front. The basement is the business.' },
  { role: 'Shipping Magnate', ctx: 'Twelve hulls, four flags, and one very specific cargo manifest.' },
  { role: 'Private Contractor', ctx: 'Used to do this job. Got sloppy, got greedy, got listed.' },
  { role: 'City Councillor', ctx: 'Rezoned half the waterfront for a man he swears he never met.' },
  { role: 'Forger', ctx: 'Papers, passports and provenance. Someone he served wants the plates back.' },
  { role: 'Enforcer', ctx: 'Collects debts with a claw hammer. Has outlived his usefulness.' },
  { role: 'Bagman', ctx: 'Carries the payoffs between the precinct and the docks every Thursday.' },
];

const LAST_SEEN = [
  'the third-floor office above the plaza',
  'a corner booth in the bar on the east block',
  'the rooftop terrace, smoking, alone',
  'a black sedan idling in the service alley',
  'the loading bay behind the warehouse',
  'the stairwell landing between floors two and three',
  'the lit window on the top floor — curtains open',
  'the courtyard, doing a slow lap with two men behind him',
  'the counting room at the back of the shop',
  'the balcony overlooking the street',
];

const HABITS = [
  'Never stands still for more than a minute.',
  'Keeps two guards inside arm\'s reach at all times.',
  'Steps outside to smoke roughly every ten minutes.',
  'Drinks alone once the room empties out.',
  'Walks the same route between the office and the car.',
  'Paranoid. Checks the street from the window constantly.',
  'Deaf in one ear — you can get closer than you think.',
  'Trusts the locks more than the men who work for him.',
];

const WARDROBE = [
  { label: 'oxblood overcoat', coat: 0x7a1f24, accent: 0xd9b24c, trousers: 0x1b1b1f },
  { label: 'cream linen suit', coat: 0xd8cbaa, accent: 0x8a2f2f, trousers: 0xc4b696 },
  { label: 'petrol-blue coat', coat: 0x1d3f57, accent: 0xe0a13c, trousers: 0x161a20 },
  { label: 'bottle-green jacket', coat: 0x1f4d33, accent: 0xc9a227, trousers: 0x22262c },
  { label: 'violet dinner jacket', coat: 0x4a2a6b, accent: 0xe8d7a0, trousers: 0x14141a },
  { label: 'burnt-orange parka', coat: 0xb85c1e, accent: 0x2b2f34, trousers: 0x2e3238 },
  { label: 'white tuxedo shirt', coat: 0xe8e6df, accent: 0x8f1d1d, trousers: 0x101216 },
  { label: 'canary yellow coat', coat: 0xd8b12a, accent: 0x24272c, trousers: 0x3a3f45 },
  { label: 'teal silk shirt', coat: 0x1a7f7a, accent: 0xe4b95b, trousers: 0x1c1f24 },
  { label: 'crimson tracksuit', coat: 0x9c1f2e, accent: 0xe8e6df, trousers: 0x9c1f2e },
];

const SECONDARIES = [
  { id: 'undetected', label: 'Never be detected', detail: 'No guard gets a confirmed sighting of you.' },
  { id: 'silent', label: 'Keep it silent', detail: 'No loud shot, no alarm, no scene.' },
  { id: 'no_civilians', label: 'No collateral', detail: 'Civilians walk home tonight.' },
  { id: 'exfil', label: 'Reach the extraction point', detail: 'Leave the district once the work is done.' },
];

const TIME_OF_NIGHT = ['22:40', '23:15', '00:05', '01:20', '02:55', '03:40', '04:10'];

/**
 * Pure, deterministic contract generator. Same seed in, identical contract out.
 * Touches nothing outside this function — no Game, no DOM, no Math.random.
 */
export function generateContract(seed) {
  const s = normaliseSeed(seed) ?? 1;
  const rng = makeRng(s);

  const form = rng.int(4);
  const adj = rng.pick(D_ADJ), core = rng.pick(D_NAME), kind = rng.pick(D_KIND);
  const districtName = form === 0 ? core + ' ' + kind
    : form === 1 ? adj + ' ' + core
      : form === 2 ? adj + ' ' + kind
        : core + '’s ' + kind;

  const roleDef = rng.pick(ROLES);
  const first = rng.pick(FIRST), last = rng.pick(LAST);
  const alias = rng.chance(0.72) ? 'The ' + rng.pick(ALIAS_A) + ' ' + rng.pick(ALIAS_B) : null;
  const wearing = rng.pick(WARDROBE);

  // 2–3 secondaries, order shuffled per seed. Exfil is drawn from the same pool, so
  // some contracts genuinely have no way out to worry about.
  const pool = rng.shuffle(SECONDARIES);
  const count = 2 + (rng.chance(0.55) ? 1 : 0);
  const secondaries = pool.slice(0, count).map((o) => ({
    id: o.id, label: o.label, detail: o.detail, kind: 'secondary',
  }));

  const objectives = [
    { id: 'eliminate', label: 'Eliminate ' + first + ' ' + last, detail: 'The contract is not complete until the target is dead.', kind: 'primary' },
    ...secondaries,
  ];

  const guards = 4 + rng.int(6);
  const civilians = 5 + rng.int(8);

  return {
    seed: s,
    district: {
      name: districtName,
      character: rng.pick(D_CHARACTER),
      weather: rng.pick(D_WEATHER),
      time: rng.pick(TIME_OF_NIGHT),
      blocks: 3 + rng.int(3),
    },
    target: {
      name: first + ' ' + last,
      first, last, alias,
      role: roleDef.role,
      context: roleDef.ctx,
      habit: rng.pick(HABITS),
      lastSeen: rng.pick(LAST_SEEN),
      wearing,
    },
    escort: guards,
    civilians,
    objectives,
    parTime: 240,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// scoring
// ─────────────────────────────────────────────────────────────────────────────

export const GRADE_RULES = {
  par: 240,
  base: 100,
  detection: 6, detectionCap: 36,
  alarm: 20, alarmCap: 40,
  civilian: 12,
  guard: 5,
  perShot: 1.5, shotCap: 25,
  slowPer30: 2, slowCap: 20,
  fastPer30: 2, fastCap: 12,
  silentBonus: 18,
  undetectedBonus: 14,
  cleanBonus: 8,
  objectiveBonus: 5,
  bands: [[115, 'S'], [98, 'A'], [80, 'B'], [62, 'C'], [44, 'D'], [-1e9, 'F']],
};

/**
 * Deterministic grading. Pure function of the run's stats — exported so it can be
 * unit-tested without a mission running.
 */
export function scoreContract(s) {
  const R = GRADE_RULES;
  const t = Math.max(0, s.timeSec || 0);
  const rows = [];
  const add = (label, points) => { if (points) rows.push({ label, points: Math.round(points * 10) / 10 }); };

  let score = R.base;
  rows.push({ label: 'Contract base', points: R.base });

  const det = -Math.min(R.detectionCap, R.detection * (s.detections || 0));
  add('Sightings (' + (s.detections || 0) + ')', det); score += det;

  const alm = -Math.min(R.alarmCap, R.alarm * (s.alarms || 0));
  add('Alarms raised (' + (s.alarms || 0) + ')', alm); score += alm;

  const civ = -R.civilian * (s.civilianKills || 0);
  add('Civilian casualties (' + (s.civilianKills || 0) + ')', civ); score += civ;

  const grd = -R.guard * (s.guardKills || 0);
  add('Guards killed (' + (s.guardKills || 0) + ')', grd); score += grd;

  const shots = -Math.min(R.shotCap, R.perShot * Math.max(0, (s.shotsFired || 0) - 1));
  add('Rounds fired (' + (s.shotsFired || 0) + ')', shots); score += shots;

  const slow = -Math.min(R.slowCap, R.slowPer30 * Math.max(0, (t - R.par) / 30));
  add('Over par time', slow); score += slow;

  const fast = Math.min(R.fastCap, R.fastPer30 * Math.max(0, (R.par - t) / 30));
  add('Under par time', fast); score += fast;

  if (s.silentKill) { add('Silent kill', R.silentBonus); score += R.silentBonus; }
  if (!(s.detections > 0) && (s.peakDetection || 0) < 0.35) {
    add('Never seen', R.undetectedBonus); score += R.undetectedBonus;
  }
  if (!(s.civilianKills > 0) && !(s.guardKills > 0)) { add('No collateral', R.cleanBonus); score += R.cleanBonus; }

  const done = (s.objectives || []).filter((o) => o.kind === 'secondary' && o.state === 'complete').length;
  if (done) { add('Secondary objectives (' + done + ')', R.objectiveBonus * done); score += R.objectiveBonus * done; }

  score = clamp(Math.round(score), 0, 130);
  let grade = 'F';
  if (s.success) {
    for (const [floor, g] of R.bands) { if (score >= floor) { grade = g; break; } }
  } else {
    score = Math.max(0, Math.round(score * 0.35));
  }
  return { score, grade, breakdown: rows };
}

// ─────────────────────────────────────────────────────────────────────────────
// Mission
// ─────────────────────────────────────────────────────────────────────────────

const SPOT_ENTER = 0.85;   // detection at which a sighting is confirmed
const SPOT_LEAVE = 0.5;    // ...and where the same sighting stops counting
const NOISE_LOUD = 0.4;    // above this a shot/noise breaks the "silent" objective
const EXFIL_RADIUS = 4.5;

const listeners = new Set();
const seenDead = new WeakSet();

function emit() { for (const cb of listeners) { try { cb(Mission.state, Mission); } catch (err) { console.warn('[mission] listener', err); } } }

function freshStats() {
  return {
    timeSec: 0, shotsFired: 0, detections: 0, alarms: 0,
    civilianKills: 0, guardKills: 0, peakDetection: 0,
    silentKill: false, noisiestShot: 0,
  };
}

function alertNumber(v) {
  if (typeof v === 'number') return clamp(v, 0, 3);
  const s = String(v || '').toLowerCase();
  if (s.indexOf('alert') === 0 || s === 'combat') return 3;
  if (s.indexOf('search') === 0) return 2;
  if (s.indexOf('susp') === 0 || s.indexOf('invest') === 0) return 1;
  return 0;
}

function vecOf(p) {
  if (!p) return null;
  if (typeof p.x === 'number') return p;
  if (Array.isArray(p) && p.length >= 3) return { x: p[0], y: p[1], z: p[2] };
  return null;
}

function dist2(a, b) {
  if (!a || !b) return Infinity;
  const dx = a.x - b.x, dy = (a.y || 0) - (b.y || 0), dz = a.z - b.z;
  return dx * dx + dy * dy + dz * dz;
}

/** 'guard' | 'civilian' — whatever label the AI module hung on the NPC. */
function roleOf(r) {
  if (!r) return 'civilian';
  const role = String(r.missionRole || r.role || r.userData?.role || r.faction || r.kind || '').toLowerCase();
  if (role.indexOf('guard') >= 0 || role.indexOf('security') >= 0 || role.indexOf('police') >= 0) return 'guard';
  return 'civilian';
}

function ragdollPos(r) {
  const limb = r && r.byName && (r.byName.chest || r.byName.pelvis || r.limbs?.[0]);
  if (limb && !limb.removed) { try { return limb.position; } catch (err) { /* removed mid-frame */ } }
  return null;
}

let seedCounter = 0;
function freshSeed() {
  seedCounter = (seedCounter + 1) | 0;
  return hashSeed(Date.now().toString(36) + ':' + seedCounter + ':' + (Mission.seed >>> 0));
}

export const Mission = {
  state: 'briefing',
  seed: 0,
  contract: null,
  target: null,          // {ragdoll, name, position(), marked}
  objectives: [],
  loadout: null,
  stats: freshStats(),
  result: null,
  extraction: null,
  failReason: null,

  /**
   * Integrator hooks. `buildWorld(seed, loadout)` generates the district for a seed;
   * `teardownWorld()` disposes the previous one and is called first on any rebuild.
   * `onBuild` / `onTeardown` are accepted as aliases.
   */
  buildWorld: null,
  teardownWorld: null,
  onBuild: null,
  onTeardown: null,

  // ── lifecycle ──────────────────────────────────────────────────────────────

  /** Roll a brand new contract and show the briefing. `seed` optional. */
  newContract(seed) {
    const s = normaliseSeed(seed) ?? freshSeed();
    Mission.seed = s;
    Mission.contract = generateContract(s);
    Mission.objectives = Mission.contract.objectives.map((o) => ({ ...o, state: o.kind === 'primary' ? 'active' : 'holding' }));
    Mission.stats = freshStats();
    Mission.result = null;
    Mission.failReason = null;
    Mission.target = null;
    Mission.extraction = null;
    Mission._setState('briefing');
    return Mission.contract;
  },

  /** briefing ▸ loadout */
  toLoadout() {
    if (!Mission.contract) Mission.newContract();
    Mission._setState('loadout');
  },

  /** briefing ◂ loadout */
  toBriefing() {
    if (!Mission.contract) Mission.newContract();
    Mission._setState('briefing');
  },

  /**
   * Enter the district. `seed` may be omitted to keep the current contract;
   * `loadout` may be a loadout object or a bare array of kit ids.
   */
  start(seed, loadout) {
    const want = normaliseSeed(seed);
    if (want != null) {
      if (!Mission.contract || want !== Mission.seed) {
        Mission.seed = want;
        Mission.contract = generateContract(want);
      }
    } else if (!Mission.contract) {
      Mission.newContract();
    }
    Mission.loadout = loadout && loadout.items ? loadout
      : (Array.isArray(loadout) ? makeLoadout(loadout) : (Mission.loadout || defaultLoadout()));

    Mission.objectives = Mission.contract.objectives.map((o) => ({ ...o, state: o.kind === 'primary' ? 'active' : 'holding' }));
    Mission.stats = freshStats();
    Mission.result = null;
    Mission.failReason = null;
    Mission.target = null;
    Mission.extraction = null;
    Mission._spotted = false;
    Mission._alarmLatch = false;
    Mission._scanT = 0;

    const build = Mission.buildWorld || Mission.onBuild;
    const teardown = Mission.teardownWorld || Mission.onTeardown;
    if (Mission._built && teardown) {
      try { teardown(); } catch (err) { console.error('[mission] teardownWorld failed', err); }
      Mission._built = false;
    }
    let built;
    try {
      if (build) { built = build(Mission.seed, Mission.loadout); Mission._built = true; }
    } catch (err) {
      console.error('[mission] buildWorld failed', err);
    }
    if (built && typeof built.then === 'function') {
      return built.then(() => { Mission._enterPlay(); }, (err) => {
        console.error('[mission] buildWorld rejected', err);
        Mission._enterPlay();
      });
    }
    Mission._enterPlay();
    return null;
  },

  _enterPlay() {
    // Anything already lying dead when the contract opens is not your collateral.
    if (Array.isArray(Game.ragdolls)) for (const r of Game.ragdolls) if (r && r.alive === false) seenDead.add(r);
    Mission.extraction = Mission._findExtraction();
    Mission._acquireTarget();
    Mission._equip();
    // A contract with nowhere to run cannot ask you to run there.
    if (!Mission.extraction) {
      const o = Mission.objectives.find((x) => x.id === 'exfil');
      if (o) o.state = 'void';
    }
    Mission._setState('playing');
  },

  /** Same seed, same kit, from the top. */
  restart() {
    return Mission.start(Mission.seed, Mission.loadout);
  },

  /** Walk away. Counts as a failure. */
  abort(reason) {
    if (Mission.state !== 'playing') return;
    Mission._fail(reason || 'Contract aborted');
  },

  // ── events reported by the other modules ───────────────────────────────────

  onTargetKilled(info) {
    if (Mission.state !== 'playing') return;
    const o = Mission.objectives.find((x) => x.id === 'eliminate');
    if (o && o.state === 'complete') return;
    const detection = clamp(Game.ai?.detection ?? 0, 0, 1);
    const alert = alertNumber(Game.ai?.alertLevel);
    const silent = info && typeof info.silent === 'boolean'
      ? info.silent
      : (alert === 0 && detection < 0.35 && Mission.stats.noisiestShot <= NOISE_LOUD);
    Mission.stats.silentKill = !!silent;
    if (!silent) Mission._failObjective('silent');
    if (o) o.state = 'complete';
    const ex = Mission.objectives.find((x) => x.id === 'exfil');
    if (ex && ex.state === 'holding') ex.state = 'active';
    Game.hud?.toast?.('Target eliminated' + (silent ? ' — silently' : ''));
    emit();
    Mission._checkComplete();
  },

  onPlayerDetected() {
    if (Mission.state !== 'playing') return;
    Mission._registerSighting();
  },

  onPlayerKilled() {
    if (Mission.state !== 'playing') return;
    Mission._fail('Operative killed in the field');
  },

  /** One round left the barrel. Pass the kit id or item key so noise can be judged. */
  onShotFired(kitIdOrKey, count) {
    if (Mission.state !== 'playing') return;
    const n = Math.max(1, count || 1);
    Mission.stats.shotsFired += n;
    const noise = Mission.loadout ? Mission.loadout.noiseOf(kitIdOrKey) : 1;
    if (noise > Mission.stats.noisiestShot) Mission.stats.noisiestShot = noise;
    if (noise > NOISE_LOUD) Mission._failObjective('silent');
  },

  /** Any other noise event (breaking glass, a kicked door, a sprint past a guard). */
  onNoise(loudness) {
    if (Mission.state !== 'playing') return;
    const l = clamp(loudness ?? 1, 0, 1);
    if (l > Mission.stats.noisiestShot) Mission.stats.noisiestShot = l;
    if (l > NOISE_LOUD) Mission._failObjective('silent');
  },

  onAlarm() {
    if (Mission.state !== 'playing') return;
    Mission.stats.alarms++;
    Mission._failObjective('silent');
    Mission._failObjective('undetected');
  },

  onCivilianKilled(ragdoll) {
    if (Mission.state !== 'playing') return;
    if (ragdoll) seenDead.add(ragdoll);
    Mission.stats.civilianKills++;
    Mission._failObjective('no_civilians');
  },

  onGuardKilled(ragdoll) {
    if (Mission.state !== 'playing') return;
    if (ragdoll) seenDead.add(ragdoll);
    Mission.stats.guardKills++;
  },

  /**
   * A takedown from behind (player.js). Silent by definition: it must never break
   * the "silent" objective, and a non-lethal knockout is not a casualty at all.
   */
  onSilentKill(ragdoll, lethal) {
    if (Mission.state !== 'playing') return;
    if (ragdoll && Mission.target && ragdoll === Mission.target.ragdoll) {
      if (lethal !== false) Mission.onTargetKilled({ silent: true });
      return;
    }
    if (lethal === false) return;
    if (roleOf(ragdoll) === 'guard') Mission.onGuardKilled(ragdoll);
    else Mission.onCivilianKilled(ragdoll);
  },

  // ── per-frame ──────────────────────────────────────────────────────────────

  update(dt) {
    if (Mission.state !== 'playing') return;
    const step = (typeof dt === 'number' && dt > 0) ? Math.min(dt, 0.25) : 0;
    Mission.stats.timeSec += step;

    // detection — rising-edge counting so one long chase is one sighting
    const d = clamp(Game.ai?.detection ?? 0, 0, 1);
    if (d > Mission.stats.peakDetection) Mission.stats.peakDetection = d;
    if (!Mission._spotted && d >= SPOT_ENTER) { Mission._spotted = true; Mission._registerSighting(); }
    else if (Mission._spotted && d < SPOT_LEAVE) Mission._spotted = false;

    if (alertNumber(Game.ai?.alertLevel) >= 3 && !Mission._alarmLatch) {
      Mission._alarmLatch = true;
      Mission.stats.alarms++;
      Mission._failObjective('silent');
      Mission._failObjective('undetected');
    } else if (alertNumber(Game.ai?.alertLevel) < 2) {
      Mission._alarmLatch = false;
    }

    // the player module may not report shots itself
    const ps = Game.player?.shotsFired;
    if (typeof ps === 'number' && ps > Mission.stats.shotsFired) Mission.stats.shotsFired = ps;

    // player death
    if (Game.player && Game.player.alive === false) { Mission._fail('Operative killed in the field'); return; }

    // target death, in case nothing hooked it
    const t = Mission.target;
    if (t && t.ragdoll && t.ragdoll.alive === false) {
      const o = Mission.objectives.find((x) => x.id === 'eliminate');
      if (!o || o.state !== 'complete') { Mission.onTargetKilled(); return; }
    }

    // collateral sweep — cheap, quarter-second cadence
    Mission._scanT += step;
    if (Mission._scanT >= 0.25) { Mission._scanT = 0; Mission._sweepBodies(); }

    // extraction
    const ex = Mission.objectives.find((x) => x.id === 'exfil');
    if (ex && ex.state === 'active' && Mission.extraction) {
      const p = vecOf(Game.player?.position);
      if (p && dist2(p, Mission.extraction) <= EXFIL_RADIUS * EXFIL_RADIUS) {
        ex.state = 'complete';
        emit();
      }
    }
    Mission._checkComplete();
  },

  // ── queries used by the HUD ────────────────────────────────────────────────

  /** Where the marker should point right now: the target, then the extraction. */
  markerTarget() {
    const el = Mission.objectives.find((o) => o.id === 'eliminate');
    if (el && el.state !== 'complete') {
      const p = Mission.target && Mission.target.position();
      if (p) return { position: p, label: Mission.contract?.target.name || 'Target', kind: 'target' };
      return null;
    }
    const ex = Mission.objectives.find((o) => o.id === 'exfil');
    if (ex && ex.state === 'active' && Mission.extraction) {
      return { position: Mission.extraction, label: 'Extraction', kind: 'exfil' };
    }
    return null;
  },

  objectiveLine() {
    const el = Mission.objectives.find((o) => o.id === 'eliminate');
    if (el && el.state !== 'complete') return 'ELIMINATE — ' + (Mission.contract?.target.name || 'target');
    const ex = Mission.objectives.find((o) => o.id === 'exfil');
    if (ex && ex.state === 'active') return 'EXFILTRATE — reach the extraction point';
    return 'LEAVE WHEN READY';
  },

  subscribe(cb) { listeners.add(cb); return () => listeners.delete(cb); },

  // ── internals ──────────────────────────────────────────────────────────────

  _setState(s) {
    if (Mission.state === s) { emit(); return; }
    Mission.state = s;
    emit();
  },

  _registerSighting() {
    Mission.stats.detections++;
    Mission._failObjective('undetected');
    Game.hud?.flashAlert?.();
  },

  _failObjective(id) {
    const o = Mission.objectives.find((x) => x.id === id);
    if (o && (o.state === 'holding' || o.state === 'active')) { o.state = 'failed'; emit(); }
  },

  _sweepBodies() {
    const list = Game.ragdolls;
    if (!Array.isArray(list)) return;
    for (const r of list) {
      if (!r || r.alive !== false || seenDead.has(r)) continue;
      seenDead.add(r);
      if (Mission.target && r === Mission.target.ragdoll) continue;
      if (roleOf(r) === 'guard') Mission.onGuardKilled(r);
      else Mission.onCivilianKilled(r);
    }
  },

  _findExtraction() {
    const c = Game.city;
    if (!c) return null;
    const direct = vecOf(c.extraction);
    if (direct) return direct;
    const sp = c.spawns || {};
    const from = sp.extraction || sp.exit || sp.player;
    if (Array.isArray(from) && from.length) return vecOf(from[0]);
    return vecOf(from);
  },

  /**
   * Pick the target. Prefers an NPC the AI already put on one of the city's target
   * spawns; failing that it spawns one itself. Either way the ragdoll is re-dressed
   * in the contract's wardrobe so the dossier description matches the man in front
   * of you, and its death is hooked.
   */
  _acquireTarget() {
    const spawns = Game.city?.spawns?.target;
    const list = Array.isArray(spawns) ? spawns : (spawns ? [spawns] : []);
    const rng = makeRng(Mission.seed ^ 0x5f3759df);
    const at = list.length ? vecOf(list[rng.int(list.length)]) : null;

    let rag = null;
    if (at && Array.isArray(Game.ragdolls)) {
      let best = 9 * 9;
      for (const r of Game.ragdolls) {
        if (!r || r.alive === false) continue;
        const p = ragdollPos(r);
        if (!p) continue;
        const d = dist2(p, at);
        if (d < best) { best = d; rag = r; }
      }
    }
    if (!rag && at) {
      rag = Game.ai?.spawnCivilian?.(at) || Game.spawnHuman?.(at, { name: Mission.contract.target.name }) || null;
    }
    if (!rag) {
      // No city, no NPCs — the mission still runs, the HUD simply has nothing to point at.
      Mission.target = {
        ragdoll: null, name: Mission.contract.target.name,
        spawn: at, position: () => (at || null), marked: false,
      };
      return Mission.target;
    }

    Mission._dressTarget(rag);
    rag.isTarget = true;
    rag.missionRole = 'target';
    rag.name = Mission.contract.target.name;

    const prevDie = typeof rag.die === 'function' ? rag.die.bind(rag) : null;
    if (prevDie && !rag._missionHooked) {
      rag._missionHooked = true;
      rag.die = (cause) => {
        const out = prevDie(cause);
        try { Mission.onTargetKilled(); } catch (err) { console.warn('[mission] target death', err); }
        return out;
      };
    }

    Mission.target = {
      ragdoll: rag, name: Mission.contract.target.name, spawn: at, marked: true,
      position: () => ragdollPos(rag) || at || null,
    };
    return Mission.target;
  },

  /** Re-colour the target's clothes and add the two silhouette pieces the dossier names. */
  _dressTarget(rag) {
    const w = Mission.contract?.target?.wearing;
    if (!w || !rag || !Array.isArray(rag.limbs)) return;
    const coat = new THREE.Color(w.coat);
    const trousers = new THREE.Color(w.trousers);
    const accent = new THREE.Color(w.accent);
    for (const limb of rag.limbs) {
      const ud = limb && limb.userData;
      if (!ud || !Array.isArray(ud.tintTargets)) continue;
      const role = ud.role;
      if (role !== 'shirt' && role !== 'pants') continue;
      const mat = ud.tintTargets[ud.tintTargets.length - 1];
      if (!mat || !mat.color) continue;
      mat.color.copy(role === 'shirt' ? coat : trousers);
      if (Array.isArray(ud.baseColors) && ud.baseColors.length) {
        ud.baseColors[ud.baseColors.length - 1] = mat.color.clone();
      }
    }
    // a hat and a sash — cheap procedural geometry, readable from across a street
    try {
      const head = rag.byName?.head;
      if (head && head.object3d && !head.object3d.getObjectByName('nf-hat')) {
        const hatMat = new THREE.MeshStandardMaterial({ color: accent.clone(), roughness: 0.7, metalness: 0.05 });
        const hat = new THREE.Group();
        hat.name = 'nf-hat';
        const crown = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.115, 0.11, 14), hatMat);
        crown.position.y = 0.14;
        const brim = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.19, 0.014, 16), hatMat);
        brim.position.y = 0.09;
        const band = new THREE.Mesh(new THREE.CylinderGeometry(0.104, 0.104, 0.03, 14),
          new THREE.MeshStandardMaterial({ color: coat.clone(), roughness: 0.85 }));
        band.position.y = 0.10;
        hat.add(crown, brim, band);
        hat.traverse((o) => { o.castShadow = true; });
        head.object3d.add(hat);
      }
      const chest = rag.byName?.chest;
      if (chest && chest.object3d && !chest.object3d.getObjectByName('nf-sash')) {
        const sash = new THREE.Mesh(
          new THREE.BoxGeometry(0.40, 0.075, 0.245),
          new THREE.MeshStandardMaterial({ color: accent.clone(), roughness: 0.6, metalness: 0.1 }),
        );
        sash.name = 'nf-sash';
        sash.position.set(0, 0.02, 0);
        sash.rotation.z = 0.42;
        sash.castShadow = true;
        chest.object3d.add(sash);
      }
    } catch (err) { console.warn('[mission] could not dress the target', err); }
  },

  _equip() {
    const p = Game.player;
    const l = Mission.loadout;
    if (!p || !l) return;
    try {
      if (typeof p.applyLoadout === 'function') { p.applyLoadout(l); return; }
      if (typeof p.equip === 'function' && l.keys.length) p.equip(l.keys[0]);
    } catch (err) { console.warn('[mission] equip failed', err); }
  },

  _checkComplete() {
    if (Mission.state !== 'playing') return;
    const el = Mission.objectives.find((o) => o.id === 'eliminate');
    if (!el || el.state !== 'complete') return;
    const ex = Mission.objectives.find((o) => o.id === 'exfil');
    if (ex && ex.state === 'active') return;      // still has to get out
    Mission._succeed();
  },

  _finalise(success) {
    for (const o of Mission.objectives) if (o.state === 'holding') o.state = 'complete';
    Mission.result = scoreContract({
      success,
      timeSec: Mission.stats.timeSec,
      shotsFired: Mission.stats.shotsFired,
      detections: Mission.stats.detections,
      alarms: Mission.stats.alarms,
      civilianKills: Mission.stats.civilianKills,
      guardKills: Mission.stats.guardKills,
      silentKill: Mission.stats.silentKill,
      peakDetection: Mission.stats.peakDetection,
      objectives: Mission.objectives,
    });
    Mission.result.stats = { ...Mission.stats };
    Mission.result.success = success;
    Mission.result.reason = Mission.failReason;
    Mission.result.seed = Mission.seed;
  },

  _succeed() {
    Mission._finalise(true);
    Mission._setState('success');
  },

  _fail(reason) {
    Mission.failReason = reason || 'Contract failed';
    for (const o of Mission.objectives) if (o.state === 'active' && o.id === 'eliminate') o.state = 'failed';
    Mission._finalise(false);
    Mission._setState('failed');
  },

  _spotted: false,
  _alarmLatch: false,
  _scanT: 0,
  _built: false,
};

// ─────────────────────────────────────────────────────────────────────────────
// the briefing / loadout / result UI
// ─────────────────────────────────────────────────────────────────────────────

let root = null;
let host = null;
let unsub = null;
let loadoutScreen = null;
let lastRendered = null;

/** Seeded "surveillance photo" of the target — silhouette in the coat they are wearing. */
function portrait(contract) {
  const t = contract.target;
  const rng = makeRng(contract.seed ^ 0x9e3779b9);
  const coat = hex(t.wearing.coat), accent = hex(t.wearing.accent);
  const jaw = 30 + rng.int(10);
  const shoulder = 74 + rng.int(18);
  const g = svg('svg', { class: 'nf-portrait', viewBox: '0 0 160 190', 'aria-hidden': 'true' },
    svg('rect', { x: 0, y: 0, width: 160, height: 190, fill: '#0a0c0f' }),
    svg('circle', { cx: 80, cy: 150, r: 90, fill: '#12161b' }),
    svg('path', { d: 'M' + (80 - shoulder) + ' 190 Q80 ' + (108 + rng.int(8)) + ' ' + (80 + shoulder) + ' 190 Z', fill: coat }),
    svg('path', { d: 'M62 190 L80 128 L98 190 Z', fill: accent, opacity: '0.85' }),
    svg('ellipse', { cx: 80, cy: 78, rx: jaw, ry: jaw * 1.22, fill: '#1b1f26' }),
    svg('path', { d: 'M' + (80 - jaw - 12) + ' 56 Q80 ' + (30 + rng.int(8)) + ' ' + (80 + jaw + 12) + ' 56 Z', fill: accent }),
    svg('rect', { x: 80 - jaw - 14, y: 54, width: (jaw + 14) * 2, height: 5, fill: accent }),
    svg('rect', { x: 0, y: 0, width: 160, height: 190, fill: 'url(#nf-scan)', opacity: '0.5' }),
  );
  const defs = svg('defs', {},
    svg('pattern', { id: 'nf-scan', width: 3, height: 3, patternUnits: 'userSpaceOnUse' },
      svg('rect', { width: 3, height: 1, fill: 'rgba(0,0,0,0.45)' })),
  );
  g.insertBefore(defs, g.firstChild);
  // frame furniture
  for (const [x, y, rx, ry] of [[6, 6, 1, 1], [154, 6, -1, 1], [6, 184, 1, -1], [154, 184, -1, -1]]) {
    g.appendChild(svg('path', { d: 'M' + x + ' ' + (y + 12 * ry) + ' L' + x + ' ' + y + ' L' + (x + 12 * rx) + ' ' + y, stroke: '#ff9f2e', 'stroke-width': 1.2, fill: 'none', opacity: '0.75' }));
  }
  return g;
}

function objectiveRow(o, withState) {
  const st = o.state || 'holding';
  const icon = st === 'complete' ? '✓' : st === 'failed' ? '✗' : st === 'void' ? '–' : '○';
  return h('li', { class: 'nf-obj ' + st + (o.kind === 'primary' ? ' primary' : '') },
    h('span', { class: 'nf-obj-mark', text: withState ? icon : (o.kind === 'primary' ? '◆' : '◇') }),
    h('span', { class: 'nf-obj-body' },
      h('b', { text: o.label }),
      h('em', { text: o.detail }),
    ),
  );
}

function buildBriefing() {
  const c = Mission.contract;
  const t = c.target;
  const seedInput = h('input', { class: 'nf-seed-input', value: String(c.seed), spellcheck: 'false' });

  return h('div', { class: 'nf-screen nf-briefing' },
    h('div', { class: 'nf-scan' }),
    h('header', { class: 'nf-head' },
      h('span', { class: 'nf-head-mark', text: 'NIGHTFALL' }),
      h('span', { class: 'nf-head-title', text: 'Contract briefing' }),
      h('span', { class: 'nf-head-sub' },
        h('em', { text: 'seed' }), seedInput,
        h('button', {
          class: 'nf-mini', text: 'load',
          onclick: () => { Mission.newContract(seedInput.value.trim()); },
        }),
      ),
    ),
    h('div', { class: 'nf-brief-grid' },
      h('section', { class: 'nf-card nf-district' },
        h('h3', { class: 'nf-card-title', text: 'District' }),
        h('div', { class: 'nf-district-name', text: c.district.name }),
        h('p', { class: 'nf-district-char', text: c.district.character }),
        h('div', { class: 'nf-chips' },
          h('span', { class: 'nf-chip' }, h('em', { text: 'time' }), h('b', { text: c.district.time })),
          h('span', { class: 'nf-chip' }, h('em', { text: 'weather' }), h('b', { text: c.district.weather })),
          h('span', { class: 'nf-chip' }, h('em', { text: 'blocks' }), h('b', { text: String(c.district.blocks) })),
          h('span', { class: 'nf-chip' }, h('em', { text: 'escort' }), h('b', { text: c.escort + ' guards' })),
        ),
        h('h3', { class: 'nf-card-title', text: 'Objectives' }),
        h('ul', { class: 'nf-objs' }, Mission.objectives.map((o) => objectiveRow(o, false))),
      ),
      h('section', { class: 'nf-card nf-dossier' },
        h('h3', { class: 'nf-card-title', text: 'Target dossier' }),
        h('div', { class: 'nf-dossier-top' },
          portrait(c),
          h('div', { class: 'nf-dossier-id' },
            h('div', { class: 'nf-target-name', text: t.name }),
            t.alias ? h('div', { class: 'nf-target-alias', text: '“' + t.alias + '”' }) : null,
            h('div', { class: 'nf-target-role', text: t.role }),
            h('div', { class: 'nf-wearing' },
              h('i', { class: 'nf-swatch', style: 'background:' + hex(t.wearing.coat) + ';border-color:' + hex(t.wearing.accent) }),
              h('span', { text: 'Wearing a ' + t.wearing.label }),
            ),
          ),
        ),
        h('p', { class: 'nf-dossier-line', text: t.context }),
        h('div', { class: 'nf-dossier-rows' },
          h('div', {}, h('em', { text: 'Last seen' }), h('b', { text: t.lastSeen })),
          h('div', {}, h('em', { text: 'Pattern' }), h('b', { text: t.habit })),
        ),
      ),
    ),
    h('footer', { class: 'nf-foot' },
      h('button', { class: 'nf-btn', text: '↻ Another contract', onclick: () => Mission.newContract() }),
      h('span', { class: 'nf-foot-note', text: 'The dossier is the only briefing you get. Read the coat.' }),
      h('button', { class: 'nf-btn nf-btn-go', text: 'Accept ▸', onclick: () => Mission.toLoadout() }),
    ),
  );
}

function buildLoadout() {
  loadoutScreen = createLoadoutScreen({
    initial: Mission.loadout || defaultLoadout(),
    onBack: () => Mission.toBriefing(),
    onConfirm: (l) => { Mission.loadout = l; Mission.start(Mission.seed, l); },
  });
  return loadoutScreen.el;
}

function statRow(label, value, cls) {
  return h('div', { class: 'nf-res-row' + (cls ? ' ' + cls : '') },
    h('em', { text: label }), h('b', { text: value }));
}

function fmtTime(sec) {
  const s = Math.max(0, Math.round(sec));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}

function buildResult() {
  const r = Mission.result || scoreContract({ success: false, objectives: [] });
  const ok = !!r.success;
  const st = r.stats || Mission.stats;
  return h('div', { class: 'nf-screen nf-result ' + (ok ? 'ok' : 'bad') },
    h('div', { class: 'nf-scan' }),
    h('div', { class: 'nf-result-grid' },
      h('section', { class: 'nf-card nf-grade-card' },
        h('div', { class: 'nf-verdict', text: ok ? 'Contract complete' : 'Contract failed' }),
        h('div', { class: 'nf-grade', 'data-g': r.grade }, r.grade),
        h('div', { class: 'nf-score' }, h('b', { text: String(r.score) }), h('em', { text: '/ 130' })),
        r.reason && !ok ? h('div', { class: 'nf-reason', text: r.reason }) : null,
        h('div', { class: 'nf-seed-line', text: 'seed ' + r.seed }),
      ),
      h('section', { class: 'nf-card nf-res-stats' },
        h('h3', { class: 'nf-card-title', text: 'Debrief' }),
        statRow('Time in district', fmtTime(st.timeSec)),
        statRow('Shots fired', String(st.shotsFired), st.shotsFired > 6 ? 'bad' : ''),
        statRow('Times detected', String(st.detections), st.detections ? 'bad' : 'good'),
        statRow('Alarms raised', String(st.alarms), st.alarms ? 'bad' : 'good'),
        statRow('Civilian casualties', String(st.civilianKills), st.civilianKills ? 'bad' : 'good'),
        statRow('Guards killed', String(st.guardKills)),
        statRow('Silent kill', st.silentKill ? 'yes' : 'no', st.silentKill ? 'good' : ''),
        h('h3', { class: 'nf-card-title', text: 'Objectives' }),
        h('ul', { class: 'nf-objs' }, Mission.objectives.map((o) => objectiveRow(o, true))),
      ),
      h('section', { class: 'nf-card nf-res-break' },
        h('h3', { class: 'nf-card-title', text: 'Score' }),
        h('div', { class: 'nf-break' }, r.breakdown.map((b) => h('div', { class: 'nf-break-row' + (b.points < 0 ? ' minus' : ' plus') },
          h('em', { text: b.label }),
          h('b', { text: (b.points > 0 ? '+' : '') + b.points }),
        ))),
      ),
    ),
    h('footer', { class: 'nf-foot' },
      h('button', { class: 'nf-btn', text: '↺ Retry — same seed', onclick: () => Mission.restart() }),
      h('span', { class: 'nf-foot-note', text: 'A new contract rebuilds the district from a new seed.' }),
      h('button', { class: 'nf-btn nf-btn-go', text: 'New contract ▸', onclick: () => Mission.newContract() }),
    ),
  );
}

let renderTick = 0;

function render() {
  if (!host) return;
  if (!Mission.contract) return;
  const state = Mission.state;
  // 'playing' is the only state with no screen — the HUD owns the frame.
  const key = state + ':' + (Mission.contract ? Mission.contract.seed : 'x') + ':' + (state === 'playing' ? '' : renderTick);
  if (key === lastRendered) return;
  lastRendered = key;

  if (loadoutScreen && state !== 'loadout') { loadoutScreen.destroy(); loadoutScreen = null; }
  host.textContent = '';
  host.className = 'nf-ui nf-state-' + state;
  if (state === 'playing') { host.classList.add('nf-hidden'); return; }

  if (state === 'briefing') host.appendChild(buildBriefing());
  else if (state === 'loadout') host.appendChild(buildLoadout());
  else host.appendChild(buildResult());
}

/**
 * Mount the briefing / loadout / result UI into `rootEl`. Call once, after the
 * document exists. Re-renders itself whenever the mission state changes.
 */
export function initMissionUI(rootEl) {
  root = rootEl || document.body;
  if (host && host.parentNode) host.parentNode.removeChild(host);
  host = h('div', { class: 'nf-ui' });
  root.appendChild(host);
  if (!Mission.contract) Mission.newContract();
  if (unsub) unsub();
  unsub = Mission.subscribe(() => { renderTick++; render(); });
  Game.mission = Mission;
  render();
  return host;
}

/** Tear the mission UI down (used when leaving the game mode). */
export function disposeMissionUI() {
  if (unsub) { unsub(); unsub = null; }
  if (loadoutScreen) { loadoutScreen.destroy(); loadoutScreen = null; }
  if (host && host.parentNode) host.parentNode.removeChild(host);
  host = null;
  lastRendered = null;
}

/** The element the screens live in — handy for tests and for the integrator. */
export function missionUIRoot() { return host; }

export default Mission;
