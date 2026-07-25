// ragdoll.js — jointed human bodies with muscles, vitals and gore hooks.
//
// A human is ~1.8 units tall, built from 17 jointed `Entity` limbs (kind:'limb',
// material:'flesh', owner:<Ragdoll>).  While alive and conscious a PD "muscle"
// controller holds the body upright; on death the controller fades out over a
// few tenths of a second and the body goes fully limp.
//
// Coordinate convention: the character FACES -Z (three.js "forward"), +Y is up,
// the character's own right hand is at +X and its left hand at -X.
//   * knees flex backwards  -> shin swings toward +Z  -> revolute axis (-1,0,0)
//   * elbows flex forwards  -> hand swings toward -Z  -> revolute axis (+1,0,0)
// Both hinge limits start just *inside* the spawn pose, so the joint never rests
// exactly on a limit boundary (a classic solver-jitter source).  Knees are held
// straight by that limit — bone against bone — which is how a real leg carries
// weight and why it never needs an explosive joint torque to stand up.

import * as THREE from 'three';
import { Game } from './game.js';
import {
  sphericalJoint, revoluteJoint, removeJoint,
  raycast, entitiesInSphere, onEntityRemoved, RAPIER, CFG,
} from './physics.js';
import { bleed, sever, gib, tickGoreIfIdle } from './gore.js';
import { Anatomy } from './anatomy.js';

// ── scratch ──────────────────────────────────────────────────────────────────
const _q0 = new THREE.Quaternion();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _imp = { x: 0, y: 0, z: 0 };
const AXIS_Y = new THREE.Vector3(0, 1, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);
const BLACK = new THREE.Color(0x14100e);

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rnd = (a, b) => a + Math.random() * (b - a);

// ── body plan ────────────────────────────────────────────────────────────────
// pos = limb centre in the local "standing at origin, feet on y=0" frame.
// imp = importance multiplier when converting limb damage -> whole-body damage.
// shell = clothing layer grown over the limb (visual only).
const HALF = { arm: 0.225, leg: 0.10 };

// Muscle gains live on the JOINTS (see JOINT_DEFS); a limb def only carries its
// shape, mass, clothing and damage bookkeeping.
const LIMB_DEFS = {
  head: {
    shape: { type: 'sphere', radius: 0.13 }, pos: [0, 1.67, 0],
    health: 42, imp: 3.0, shell: null, angularDamping: 0.9,
  },
  neck: {
    shape: { type: 'capsule', radius: 0.06, halfHeight: 0.035 }, pos: [0, 1.53, 0],
    health: 26, imp: 2.5, shell: null, density: 4.0, angularDamping: 1.0,
  },
  chest: {
    shape: { type: 'box', size: [0.36, 0.26, 0.21] }, pos: [0, 1.36, 0],
    health: 78, imp: 2.0, shell: 'shirt', shellGrow: 0.02, angularDamping: 0.95,
  },
  abdomen: {
    shape: { type: 'box', size: [0.28, 0.20, 0.19] }, pos: [0, 1.15, 0],
    health: 62, imp: 1.5, shell: 'shirt', shellGrow: 0.018, angularDamping: 0.95,
  },
  pelvis: {
    shape: { type: 'box', size: [0.28, 0.20, 0.20] }, pos: [0, 1.00, 0],
    health: 62, imp: 1.3, shell: 'pants', shellGrow: 0.018, angularDamping: 0.95,
  },

  leftUpperArm: {
    shape: { type: 'capsule', radius: 0.055, halfHeight: 0.095 }, pos: [-HALF.arm, 1.29, 0],
    health: 36, imp: 0.5, shell: 'shirt', shellGrow: 0.012, tilt: -0.14, angularDamping: 0.7,
  },
  leftForearm: {
    shape: { type: 'capsule', radius: 0.048, halfHeight: 0.092 }, pos: [-HALF.arm, 1.00, 0],
    health: 30, imp: 0.5, shell: null, tilt: -0.14, angularDamping: 0.7,
  },
  leftHand: {
    shape: { type: 'box', size: [0.065, 0.15, 0.05] }, pos: [-HALF.arm, 0.78, 0],
    health: 18, imp: 0.35, shell: null, tilt: -0.14, density: 1.5, angularDamping: 0.7,
  },
  rightUpperArm: {
    shape: { type: 'capsule', radius: 0.055, halfHeight: 0.095 }, pos: [HALF.arm, 1.29, 0],
    health: 36, imp: 0.5, shell: 'shirt', shellGrow: 0.012, tilt: 0.14, angularDamping: 0.7,
  },
  rightForearm: {
    shape: { type: 'capsule', radius: 0.048, halfHeight: 0.092 }, pos: [HALF.arm, 1.00, 0],
    health: 30, imp: 0.5, shell: null, tilt: 0.14, angularDamping: 0.7,
  },
  rightHand: {
    shape: { type: 'box', size: [0.065, 0.15, 0.05] }, pos: [HALF.arm, 0.78, 0],
    health: 18, imp: 0.35, shell: null, tilt: 0.14, density: 1.5, angularDamping: 0.7,
  },

  leftThigh: {
    shape: { type: 'capsule', radius: 0.072, halfHeight: 0.143 }, pos: [-HALF.leg, 0.705, 0],
    health: 52, imp: 0.5, shell: 'pants', shellGrow: 0.014, angularDamping: 0.85,
  },
  leftShin: {
    shape: { type: 'capsule', radius: 0.055, halfHeight: 0.145 }, pos: [-HALF.leg, 0.29, 0],
    health: 42, imp: 0.5, shell: 'pants', shellGrow: 0.012, angularDamping: 0.85,
  },
  leftFoot: {
    shape: { type: 'box', size: [0.10, 0.07, 0.26] }, pos: [-HALF.leg, 0.035, -0.045],
    health: 22, imp: 0.35, shell: 'shoe', shellGrow: 0.012, density: 1.4, angularDamping: 0.9,
  },
  rightThigh: {
    shape: { type: 'capsule', radius: 0.072, halfHeight: 0.143 }, pos: [HALF.leg, 0.705, 0],
    health: 52, imp: 0.5, shell: 'pants', shellGrow: 0.014, angularDamping: 0.85,
  },
  rightShin: {
    shape: { type: 'capsule', radius: 0.055, halfHeight: 0.145 }, pos: [HALF.leg, 0.29, 0],
    health: 42, imp: 0.5, shell: 'pants', shellGrow: 0.012, angularDamping: 0.85,
  },
  rightFoot: {
    shape: { type: 'box', size: [0.10, 0.07, 0.26] }, pos: [HALF.leg, 0.035, -0.045],
    health: 22, imp: 0.35, shell: 'shoe', shellGrow: 0.012, density: 1.4, angularDamping: 0.9,
  },
};

// parent, child, anchorInParent, anchorInChild, [axis, limits] for revolutes.
//
// `muscle: [maxTorque, kp, kd]` drives BALL joints with an action/reaction torque
// pair: +T on the child, -T on the parent.  maxTorque is a multiple of the body's
// reference torque (totalMass·|g|·0.5), so the muscles stay correctly scaled if
// the body plan or the world gravity changes.  Because the pair conserves angular
// momentum the reaction travels down the chain into the feet and the ground —
// that is what actually holds a standing human up.
//
// `motor: [target, stiffness, damping]` drives HINGE joints with Rapier's
// force-based revolute motor; stiffness/damping are also multiples of the
// reference torque.  Motors are solved *inside* the constraint solver, so knees
// and ankles can be stiff enough to carry the body without ever exploding —
// which is exactly why the load-bearing hinges use motors and not free torques.
const JOINT_DEFS = [
  // spine / head
  { name: 'waist', parent: 'pelvis', child: 'abdomen', a: [0, 0.06, 0], b: [0, -0.09, 0], type: 'ball', muscle: [0.11, 2.2, 0.50] },
  { name: 'spine', parent: 'abdomen', child: 'chest', a: [0, 0.09, 0], b: [0, -0.12, 0], type: 'ball', muscle: [0.05, 2.2, 0.50] },
  { name: 'neck', parent: 'chest', child: 'neck', a: [0, 0.12, 0], b: [0, -0.05, 0], type: 'ball', muscle: [0.015, 2.5, 0.55] },
  { name: 'skull', parent: 'neck', child: 'head', a: [0, 0.05, 0], b: [0, -0.09, 0], type: 'ball', muscle: [0.012, 2.5, 0.55] },

  // arms — shoulder ball, elbow hinge (flexes forward, -Z), wrist tight hinge
  { name: 'leftShoulder', parent: 'chest', child: 'leftUpperArm', a: [-HALF.arm, 0.08, 0], b: [0, 0.15, 0], type: 'ball', muscle: [0.012, 2.0, 0.45] },
  { name: 'leftElbow', parent: 'leftUpperArm', child: 'leftForearm', a: [0, -0.15, 0], b: [0, 0.14, 0], type: 'hinge', axis: [1, 0, 0], limits: [-0.05, 2.4], motor: [0.03, 0.15, 0.03] },
  { name: 'leftWrist', parent: 'leftForearm', child: 'leftHand', a: [0, -0.14, 0], b: [0, 0.075, 0], type: 'hinge', axis: [1, 0, 0], limits: [-0.6, 0.6], motor: [0, 0.10, 0.02] },
  { name: 'rightShoulder', parent: 'chest', child: 'rightUpperArm', a: [HALF.arm, 0.08, 0], b: [0, 0.15, 0], type: 'ball', muscle: [0.012, 2.0, 0.45] },
  { name: 'rightElbow', parent: 'rightUpperArm', child: 'rightForearm', a: [0, -0.15, 0], b: [0, 0.14, 0], type: 'hinge', axis: [1, 0, 0], limits: [-0.05, 2.4], motor: [0.03, 0.15, 0.03] },
  { name: 'rightWrist', parent: 'rightForearm', child: 'rightHand', a: [0, -0.14, 0], b: [0, 0.075, 0], type: 'hinge', axis: [1, 0, 0], limits: [-0.6, 0.6], motor: [0, 0.10, 0.02] },

  // legs — hip ball, knee hinge (flexes backward, +Z), ankle tight hinge.
  // Knee/ankle carry the body weight, so they use Rapier's *implicit* revolute
  // motors (solved inside the constraint solver -> stiff but never explosive).
  { name: 'leftHip', parent: 'pelvis', child: 'leftThigh', a: [-HALF.leg, -0.08, 0], b: [0, 0.215, 0], type: 'ball', muscle: [0.25, 2.2, 0.50] },
  { name: 'leftKnee', parent: 'leftThigh', child: 'leftShin', a: [0, -0.215, 0], b: [0, 0.20, 0], type: 'hinge', axis: [-1, 0, 0], limits: [-0.02, 2.4], motor: [0, 3.0, 0.5] },
  { name: 'leftAnkle', parent: 'leftShin', child: 'leftFoot', a: [0, -0.20, 0], b: [0, 0.055, 0.045], type: 'hinge', axis: [1, 0, 0], limits: [-0.42, 0.42], motor: [0, 5.0, 0.8] },
  { name: 'rightHip', parent: 'pelvis', child: 'rightThigh', a: [HALF.leg, -0.08, 0], b: [0, 0.215, 0], type: 'ball', muscle: [0.25, 2.2, 0.50] },
  { name: 'rightKnee', parent: 'rightThigh', child: 'rightShin', a: [0, -0.215, 0], b: [0, 0.20, 0], type: 'hinge', axis: [-1, 0, 0], limits: [-0.02, 2.4], motor: [0, 3.0, 0.5] },
  { name: 'rightAnkle', parent: 'rightShin', child: 'rightFoot', a: [0, -0.20, 0], b: [0, 0.055, 0.045], type: 'hinge', axis: [1, 0, 0], limits: [-0.42, 0.42], motor: [0, 5.0, 0.8] },
];

// convenience aliases so callers can say leftLowerLeg / leftUpperLeg / torso …
const ALIASES = {
  leftUpperLeg: 'leftThigh', leftLowerLeg: 'leftShin',
  rightUpperLeg: 'rightThigh', rightLowerLeg: 'rightShin',
  leftLowerArm: 'leftForearm', rightLowerArm: 'rightForearm',
  torso: 'chest', hips: 'pelvis', stomach: 'abdomen',
};

const CORE = new Set(['chest', 'abdomen', 'pelvis']);
const VITAL = new Set(['head', 'neck', 'chest']);

const SKIN_TONES = [0xf1c9a8, 0xe8b28c, 0xd39a72, 0xb87a53, 0x8d5a3b, 0x66412c, 0xf6d5bb, 0xa96f4c];
const SHIRT_TONES = [0x3f6fb5, 0xb5453f, 0x3f9d6d, 0xd4b13a, 0x6c4f9e, 0xd1d5da, 0x2b2f38, 0xc46a2b];
const PANTS_TONES = [0x2c3a55, 0x3a3f46, 0x5a4433, 0x24303a, 0x6b6f76, 0x1f2429];
const SHOE_TONES = [0x1b1b1f, 0x2e2118, 0x3a3a40];

const pick = (arr) => arr[(Math.random() * arr.length) | 0];

// ── small helpers ────────────────────────────────────────────────────────────
function inertiaScalar(shape, mass) {
  switch (shape.type) {
    case 'sphere': return 0.4 * mass * shape.radius * shape.radius;
    case 'box': {
      const [w, h, d] = shape.size;
      return mass * (w * w + h * h + d * d) / 18;
    }
    case 'capsule': {
      const r = shape.radius, L = shape.halfHeight * 2 + 2 * r;
      const tr = mass * (0.25 * r * r + L * L / 12);
      const ax = 0.5 * mass * r * r;
      return (2 * tr + ax) / 3;
    }
    default: return mass * 0.01;
  }
}

function shellGeometry(shape, grow) {
  switch (shape.type) {
    case 'box':
      return new THREE.BoxGeometry(shape.size[0] + grow * 2, shape.size[1] + grow * 2, shape.size[2] + grow * 2);
    case 'capsule':
      return new THREE.CapsuleGeometry(shape.radius + grow, shape.halfHeight * 2, 4, 12);
    case 'sphere':
      return new THREE.SphereGeometry(shape.radius + grow, 14, 10);
    default:
      return new THREE.BoxGeometry(0.2, 0.2, 0.2);
  }
}

function limbGeometry(shape) {
  switch (shape.type) {
    case 'box': return new THREE.BoxGeometry(shape.size[0], shape.size[1], shape.size[2]);
    case 'sphere': return new THREE.SphereGeometry(shape.radius, 18, 12);
    case 'capsule': return new THREE.CapsuleGeometry(shape.radius, shape.halfHeight * 2, 5, 14);
    default: return new THREE.BoxGeometry(0.2, 0.2, 0.2);
  }
}

// Rotation error (world frame) that would take `q` onto `targetQ`, as an
// axis*angle vector written into `out`.
function orientError(q, targetQ, out) {
  _q2.copy(q).invert().premultiply(targetQ);        // qErr = target · current⁻¹
  if (_q2.w < 0) { _q2.x = -_q2.x; _q2.y = -_q2.y; _q2.z = -_q2.z; _q2.w = -_q2.w; }
  const w = clamp(_q2.w, -1, 1);
  const s = Math.sqrt(Math.max(1e-9, 1 - w * w));
  const f = s < 1e-4 ? 2 : (2 * Math.acos(w)) / s;  // small angle: θ ≈ 2·sin(θ/2)
  return out.set(_q2.x * f, _q2.y * f, _q2.z * f);
}

// Muscle torque for one joint, written into `out` (world frame, N·m).
//
//   spring  = clamp(kp · orientationError, ±1) · maxT      — saturating, so a
//             muscle has a finite strength like a real one.
//   damping = −c · (ω_child − ω_parent), with c capped at Ieff·DAMP_SAFE/dt.
//
// That cap matters more than anything else here.  These limbs have inertias of
// ~1e-4, so an explicitly-integrated damping coefficient large enough to look
// right will reverse a limb's spin every frame and the whole ragdoll shakes
// itself apart within a second.  Capping c at a fraction of I/dt makes the
// damping unconditionally stable no matter how strong the muscle is.
const DAMP_SAFE = 0.7;

function muscleTorque(childQ, childW, parentW, targetQ, maxT, kp, kd, Ieff, dt, out) {
  orientError(childQ, targetQ, out);
  let x = kp * out.x, y = kp * out.y, z = kp * out.z;
  const m = Math.sqrt(x * x + y * y + z * z);
  if (m > 1) { const k = 1 / m; x *= k; y *= k; z *= k; }
  x *= maxT; y *= maxT; z *= maxT;

  const c = Math.min(maxT * kd, Ieff * DAMP_SAFE / dt);
  x -= c * (childW.x - parentW.x);
  y -= c * (childW.y - parentW.y);
  z -= c * (childW.z - parentW.z);
  return out.set(x, y, z);
}

const ZERO_W = { x: 0, y: 0, z: 0 };
const TRUNK = ['pelvis', 'abdomen', 'chest', 'neck', 'head'];

// One-sided "postural tone": how hard a limb holds its world-space target pose
// while the body is actually standing.  Scaled by the limb's own inertia and by
// `support`, so it costs nothing to tune and disappears the instant the ragdoll
// is knocked down, knocked out or killed.
const POSE_KP = {
  pelvis: 800, abdomen: 800, chest: 800, neck: 550, head: 550,
  leftThigh: 700, rightThigh: 700, leftShin: 650, rightShin: 650,
  leftFoot: 420, rightFoot: 420,
  leftUpperArm: 130, rightUpperArm: 130,
  leftForearm: 90, rightForearm: 90, leftHand: 60, rightHand: 60,
};
const POSE_SCR_Q = new THREE.Quaternion();
const POSE_SCR_V = new THREE.Vector3();

function posePD(limb, targetQ, kp, gain, dt) {
  const ud = limb.userData;
  const r = limb.rb.rotation();
  POSE_SCR_Q.set(r.x, r.y, r.z, r.w);
  orientError(POSE_SCR_Q, targetQ, POSE_SCR_V);
  const w = limb.rb.angvel();
  const c = DAMP_SAFE / dt;                     // largest stable explicit damping
  const k = ud.inertia * gain * dt;
  let tx = (kp * POSE_SCR_V.x - c * w.x) * k;
  let ty = (kp * POSE_SCR_V.y - c * w.y) * k;
  let tz = (kp * POSE_SCR_V.z - c * w.z) * k;
  const cap = ud.inertia * SPIN_CAP;
  const m2 = tx * tx + ty * ty + tz * tz;
  if (m2 > cap * cap) { const s = cap / Math.sqrt(m2); tx *= s; ty *= s; tz *= s; }
  _imp.x = tx; _imp.y = ty; _imp.z = tz;
  limb.rb.applyTorqueImpulse(_imp, true);
}
const _a0 = new THREE.Vector3();
const _a1 = new THREE.Vector3();
const _qa = new THREE.Quaternion();

// World position of a foot's ankle (the foot body is offset forward by its toes).
function ankleWorld(foot, out) {
  if (!foot || foot.removed) return out.set(0, 0, 0);
  const t = foot.rb.translation(), r = foot.rb.rotation();
  _qa.set(r.x, r.y, r.z, r.w);
  out.set(0, 0.055, 0.045).applyQuaternion(_qa);
  return out.set(t.x + out.x, t.y + out.y, t.z + out.z);
}
const MAX_SPEED = 45;  // hard ceiling on limb linear speed (sanity clamp)
const MAX_SPIN = 45;   // hard ceiling on limb angular speed
const SPIN_CAP = 3;    // rad/s of angular velocity a single muscle may add to a limb per frame

function pushImpulse(limb, x, y, z) {
  if (!limb || limb.removed) return;
  _imp.x = x; _imp.y = y; _imp.z = z;
  limb.rb.wakeUp();
  limb.rb.applyImpulse(_imp, true);
}

// ── Ragdoll ──────────────────────────────────────────────────────────────────
let ragdollSerial = 1;

export class Ragdoll {
  constructor(position = { x: 0, y: 0, z: 0 }, opts = {}) {
    this.id = ragdollSerial++;
    this.name = opts.name || `Human ${this.id}`;
    this.isRagdoll = true;

    // ── vitals ──
    this.maxHealth = 100;
    this.health = 100;
    this.consciousness = 1;      // 0..1
    this.bloodLevel = 1;         // 0..1
    this.pain = 0;               // 0..1, decays
    this.stunned = 0;            // seconds
    this.alive = true;
    this.dying = false;
    this.deathCause = null;
    this.removed = false;

    // ── anatomy (filled in by _build) ──
    this.anatomy = null;         // Anatomy instance — skeleton + organs
    this.paralysis = null;       // null | 'neck' | 'chest' | 'abdomen'
    this.legsOk = true;          // false once a leg bone breaks or the cord is cut
    this._bleedHook = (limb, amount, point, opts) => bleed(limb, amount, point, opts);

    // ── muscles ──
    this.muscleStrength = clamp(opts.muscleStrength ?? rnd(0.78, 1.0), 0, 1);
    this.baseMuscle = this.muscleStrength;
    this.balanceGain = 1;

    // ── appearance ──
    this.skinColor = new THREE.Color(opts.skin ?? pick(SKIN_TONES));
    this.shirtColor = new THREE.Color(opts.shirt ?? pick(SHIRT_TONES));
    this.pantsColor = new THREE.Color(opts.pants ?? pick(PANTS_TONES));
    this.shoeColor = new THREE.Color(opts.shoes ?? pick(SHOE_TONES));
    // subtle per-human tone jitter
    const j = rnd(-0.045, 0.045);
    this.skinColor.offsetHSL(rnd(-0.012, 0.012), rnd(-0.05, 0.05), j);

    // ── structure ──
    this.limbs = [];
    this.byName = Object.create(null);
    this.joints = [];            // [{name, joint, parent, child, a, b, severed}]
    this.jointOf = Object.create(null);   // childLimbName -> joint record
    this.childrenOf = Object.create(null);// parentLimbName -> [childLimbName]
    this.severedLimbs = [];

    // ── internals ──
    this._pending = [];          // deferred sever/gib requests (never mutate mid-callback)
    this._t = 0;
    this._scanT = rnd(0, 0.5);
    this._groundT = rnd(0, 0.1);
    this._groundY = position.y ?? 0;
    this._screamCd = 0;
    this._painSoundCd = 0;
    this._fleeDir = new THREE.Vector3();
    this._fleeT = 0;
    this._moveDir = new THREE.Vector3();
    this.grounded = true;
    this.uprightness = 1;
    this.support = 0;
    this.downed = false;
    this._getUp = 0;

    this.yaw = opts.yaw ?? 0;
    this.targetYaw = this.yaw;
    this.faceQ = new THREE.Quaternion().setFromAxisAngle(AXIS_Y, this.yaw);

    const anchor = opts.anchor || 'feet';
    const baseY = anchor === 'center' ? (position.y ?? 0) - 0.9 : (position.y ?? 0) + 0.02;
    this.origin = new THREE.Vector3(position.x ?? 0, baseY, position.z ?? 0);

    this._build(opts);
  }

  // ── construction ───────────────────────────────────────────────────────────
  _build(opts) {
    const q = this.faceQ;
    const cosY = Math.cos(this.yaw), sinY = Math.sin(this.yaw);

    for (const key of Object.keys(LIMB_DEFS)) {
      const d = LIMB_DEFS[key];
      const [lx, ly, lz] = d.pos;
      // rotate local offset by the spawn yaw (rotation about +Y)
      const wx = lx * cosY + lz * sinY;
      const wz = -lx * sinY + lz * cosY;

      const role = d.shell === 'shirt' ? 'shirt' : d.shell === 'pants' ? 'pants' : 'skin';
      const baseColor = this.skinColor;

      const bodyMat = new THREE.MeshStandardMaterial({
        color: baseColor.clone(), roughness: 0.72, metalness: 0.0,
      });
      const mesh = new THREE.Mesh(limbGeometry(d.shape), bodyMat);
      const tintTargets = [bodyMat];

      if (d.shell) {
        const shellColor = d.shell === 'shirt' ? this.shirtColor
          : d.shell === 'pants' ? this.pantsColor : this.shoeColor;
        const shellMat = new THREE.MeshStandardMaterial({
          color: shellColor.clone(), roughness: 0.88, metalness: 0.0,
        });
        const shellMesh = new THREE.Mesh(shellGeometry(d.shape, d.shellGrow ?? 0.014), shellMat);
        mesh.add(shellMesh);
        tintTargets.push(shellMat);
      }

      if (key === 'head') this._decorateHead(mesh, tintTargets);

      const limb = Game.createEntity({
        shape: d.shape,
        position: { x: this.origin.x + wx, y: this.origin.y + ly, z: this.origin.z + wz },
        quaternion: { x: q.x, y: q.y, z: q.z, w: q.w },
        material: 'flesh',
        kind: 'limb',
        name: this.name + ' ' + key,
        owner: this,
        mesh,
        health: d.health,
        density: d.density,
        linearDamping: d.linearDamping ?? 0.18,
        angularDamping: d.angularDamping ?? 0.8,
        tags: ['ragdoll'],
        userData: { limbName: key, role },
      });

      const ud = limb.userData;
      ud.limbName = key;
      ud.role = role;
      ud.importance = d.imp;
      ud.tilt = d.tilt || 0;
      ud.tintTargets = tintTargets;
      ud.baseColors = tintTargets.map((m) => m.color.clone());
      ud.char = 0;
      ud.detached = false;
      ud.severed = false;
      ud.inertia = Math.max(1e-6, inertiaScalar(d.shape, limb.mass));
      ud.targetQ = new THREE.Quaternion();
      if (d.tilt) ud.tiltQ = new THREE.Quaternion().setFromAxisAngle(AXIS_Z, d.tilt);

      this.limbs.push(limb);
      this.byName[key] = limb;
    }

    for (const k of Object.keys(ALIASES)) this.byName[k] = this.byName[ALIASES[k]];

    // Reference torque: what a muscle rated 1.0 can produce.  Derived from the
    // real body mass and the world gravity so the tuning survives changes to
    // either.  ~0.8 N·m here, i.e. a realistic human hip in these units.
    this.totalMass = this.limbs.reduce((a, l) => a + l.mass, 0);
    this.refTorque = this.totalMass * Math.abs(CFG.gravity) * 0.5;

    // joints
    for (const jd of JOINT_DEFS) {
      const A = this.byName[jd.parent], B = this.byName[jd.child];
      if (!A || !B) continue;
      let joint;
      if (jd.type === 'hinge') joint = revoluteJoint(A, B, jd.a, jd.b, jd.axis, jd.limits);
      else joint = sphericalJoint(A, B, jd.a, jd.b);
      const rec = {
        name: jd.name, joint, parent: jd.parent, child: jd.child,
        a: jd.a, b: jd.b, severed: false,
        motor: jd.motor || null, muscle: jd.muscle || null,
      };
      if (jd.motor && joint.configureMotorModel) {
        try {
          joint.configureMotorModel(RAPIER.MotorModel.ForceBased);
          joint.configureMotorPosition(jd.motor[0],
            jd.motor[1] * this.refTorque, jd.motor[2] * this.refTorque);
          rec.motorized = true;
        } catch (e) { rec.motor = null; }
      }
      this.joints.push(rec);
      this.jointOf[jd.child] = rec;
      (this.childrenOf[jd.parent] || (this.childrenOf[jd.parent] = [])).push(jd.child);
    }

    this._standHeight = 1.00;  // pelvis height above ground when standing

    // Skeleton + organs.  Pure data: no meshes are created until X-ray is on,
    // and nothing here is touched again until the body actually takes damage.
    try { this.anatomy = new Anatomy(this); } catch (e) { console.warn('[ragdoll] anatomy failed', e); }

    if (opts.limp) this.knockout(9999);
  }

  _decorateHead(mesh, tintTargets) {
    const eyeMat = new THREE.MeshStandardMaterial({ color: 0x1b1b22, roughness: 0.35 });
    const eyeGeo = new THREE.SphereGeometry(0.022, 8, 6);
    for (const sx of [-1, 1]) {
      const eye = new THREE.Mesh(eyeGeo, eyeMat);
      eye.position.set(sx * 0.048, 0.028, -0.115);
      mesh.add(eye);
    }
    const hairMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color(pick([0x1d1510, 0x3b2a1c, 0x6b4a2a, 0x2b2b2f, 0x8a6a3a, 0xb8b0a4])),
      roughness: 0.95,
    });
    const hair = new THREE.Mesh(new THREE.SphereGeometry(0.134, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.62), hairMat);
    hair.position.y = 0.012;
    mesh.add(hair);
    tintTargets.push(eyeMat, hairMat);
  }

  // ── queries ────────────────────────────────────────────────────────────────
  get position() {
    const c = this.byName.chest || this.limbs[0];
    return c && !c.removed ? c.position : new THREE.Vector3();
  }

  limb(name) {
    const l = this.byName[name];
    return l && !l.removed ? l : null;
  }

  aliveLimbs() { return this.limbs.filter((l) => !l.removed); }

  // ── per-frame ──────────────────────────────────────────────────────────────
  update(dt) {
    if (this.removed) return;
    if (!(dt > 0)) return;
    if (dt > 0.1) dt = 0.1;
    this._t += dt;

    // 1. deferred structural changes queued from damage callbacks
    if (this._pending.length) this._flushPending();

    // 2. drop removed limbs
    if (this._dirtyLimbs) this._compact();
    if (!this.limbs.length) { this.remove(); return; }

    const pelvis = this.limb('pelvis');
    const chest = this.limb('chest');

    // 3. environment reactions (fire / electricity)
    this._hazards(dt);

    // 4. vitals (+ organ physiology: bleeding, hypoxia, cardiac arrest)
    if (this.anatomy && this.anatomy.active) this.anatomy.tick(dt);
    this._vitals(dt);

    // 5. death fade — muscles relax visibly over ~0.5 s
    if (!this.alive || this.consciousness <= 0.02) {
      this.muscleStrength = Math.max(0, this.muscleStrength - dt * 2.0);
    } else if (this.muscleStrength < this.baseMuscle) {
      this.muscleStrength = Math.min(this.baseMuscle, this.muscleStrength + dt * 0.35);
    }

    // 6. posture / balance
    const effort = clamp(
      this.muscleStrength * this.consciousness * (this.stunned > 0 ? 0.12 : 1) * (1 - 0.45 * this.pain),
      0, 1);
    this._setMuscleTone(effort);
    if (effort > 0.02 && chest && pelvis) {
      this._groundT -= dt;
      if (this._groundT <= 0) { this._groundT = 0.1; this._probeGround(pelvis); }
      this._posture(dt, effort, pelvis, chest);
    }

    // 7. cheap panic AI
    if (this.alive && this.consciousness > 0.45) {
      this._scanT -= dt;
      if (this._scanT <= 0) { this._scanT = 0.45; this._scanThreats(); }
      if (this._fleeT > 0) this._fleeT -= dt;
    } else {
      this._fleeT = 0;
      this._moveDir.set(0, 0, 0);
    }

    // 8. sanity clamp — a severed limb wedged in geometry, a bad explosion or a
    //    solver hiccup must never be able to fling a body across the level.
    for (const l of this.limbs) {
      if (l.removed) continue;
      const v = l.rb.linvel();
      const s2 = v.x * v.x + v.y * v.y + v.z * v.z;
      if (s2 > MAX_SPEED * MAX_SPEED) {
        const k = MAX_SPEED / Math.sqrt(s2);
        l.rb.setLinvel({ x: v.x * k, y: v.y * k, z: v.z * k }, true);
      }
      const w = l.rb.angvel();
      const a2 = w.x * w.x + w.y * w.y + w.z * w.z;
      if (a2 > MAX_SPIN * MAX_SPIN) {
        const k = MAX_SPIN / Math.sqrt(a2);
        l.rb.setAngvel({ x: w.x * k, y: w.y * k, z: w.z * k }, true);
      }
    }

    // 9. cooldowns
    if (this._screamCd > 0) this._screamCd -= dt;
    if (this._painSoundCd > 0) this._painSoundCd -= dt;
    if (this.stunned > 0) this.stunned -= dt;
    this.pain = Math.max(0, this.pain - dt * 0.25);
  }

  _compact() {
    this._dirtyLimbs = false;
    this.limbs = this.limbs.filter((l) => !l.removed);
    for (const k of Object.keys(this.byName)) {
      if (this.byName[k] && this.byName[k].removed) delete this.byName[k];
    }
  }

  _flushPending() {
    const q = this._pending;
    this._pending = [];
    for (const p of q) {
      if (this.removed) break;
      if (p.type === 'sever') sever(this, p.limbName, p.point);
      else if (p.type === 'gib') {
        const l = this.limb(p.limbName);
        if (l) gib(l);
      }
    }
  }

  // Joint motors (knees/ankles/elbows/wrists) carry the standing load. Their
  // stiffness follows the muscle effort, so a corpse's joints go completely
  // slack — that is what makes the death transition read instantly.
  _setMuscleTone(effort) {
    const e = effort * effort;                    // squared: limp fades fast
    if (this._tone !== undefined && Math.abs(e - this._tone) < 0.02) return;
    this._tone = e;
    for (const rec of this.joints) {
      if (!rec.motorized || rec.severed || rec.disabled || !rec.joint) continue;
      const m = rec.motor;
      try {
        rec.joint.configureMotorPosition(m[0],
          m[1] * this.refTorque * e,
          m[2] * this.refTorque * (0.12 + 0.88 * e));
      } catch (err) { rec.motorized = false; }
    }
  }

  // ── posture / balance controller ───────────────────────────────────────────
  _probeGround(pelvis) {
    const p = pelvis.rb.translation();
    _v0.set(p.x, p.y, p.z);
    _v1.set(0, -1, 0);
    const hit = raycast(_v0, _v1, 3.0, this.limbs);
    if (hit) { this._groundY = hit.point.y; this.grounded = (p.y - hit.point.y) < 1.35; }
    else { this.grounded = false; }
  }

  _posture(dt, effort, pelvis, chest) {
    // how upright is the chest?  (its local +Y in world vs world up)
    const cr = chest.rb.rotation();
    _q1.set(cr.x, cr.y, cr.z, cr.w);
    _v0.set(0, 1, 0).applyQuaternion(_q1);
    this.uprightness = clamp(_v0.y, -1, 1);

    // the target facing slowly tracks targetYaw so the body can turn
    let dy = this.targetYaw - this.yaw;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    this.yaw += clamp(dy, -2.5 * dt, 2.5 * dt);
    this.faceQ.setFromAxisAngle(AXIS_Y, this.yaw);

    // Face-planted, the muscles mostly give up — no floor-worming — unless the
    // body is actively trying to get back up (see `_getUp` further down).
    const flat = this.uprightness < 0.35;
    const gain = effort * (flat ? Math.max(0.22, this._getUp) : 1) * this.balanceGain;

    // ── joint muscles: action/reaction torque pairs across every ball joint ──
    const W = this.refTorque * gain;
    for (const rec of this.joints) {
      if (rec.severed || rec.disabled || !rec.muscle) continue;
      const child = this.byName[rec.child];
      const parent = this.byName[rec.parent];
      if (!child || !parent || child.removed || parent.removed) continue;
      if (child.userData.detached) continue;

      const tq = child.userData.tiltQ
        ? _q0.copy(this.faceQ).multiply(child.userData.tiltQ)
        : _q0.copy(this.faceQ);
      const cr2 = child.rb.rotation();
      _q1.set(cr2.x, cr2.y, cr2.z, cr2.w);
      const Ieff = Math.min(child.userData.inertia, parent.userData.inertia);
      const T = muscleTorque(_q1, child.rb.angvel(), parent.rb.angvel(), tq,
        rec.muscle[0] * W, rec.muscle[1], rec.muscle[2], Ieff, dt, _v1);

      // safety valve: never hand either body more than SPIN_CAP rad/s in a frame
      const cap = Ieff * SPIN_CAP;
      const mag = T.length() * dt;
      const s = mag > cap ? cap / mag : 1;

      _imp.x = T.x * dt * s; _imp.y = T.y * dt * s; _imp.z = T.z * dt * s;
      child.rb.applyTorqueImpulse(_imp, true);
      _imp.x = -_imp.x; _imp.y = -_imp.y; _imp.z = -_imp.z;
      parent.rb.applyTorqueImpulse(_imp, true);
    }

    // ── root virtual torque: the one place we allow a "free" torque, so the
    //    pelvis has an absolute world reference to lean against ──
    if (!pelvis.userData.detached && !pelvis.userData.limbDisabled) {

      const prq = pelvis.rb.rotation();
      _q1.set(prq.x, prq.y, prq.z, prq.w);
      const T = muscleTorque(_q1, pelvis.rb.angvel(), ZERO_W, this.faceQ,
        0.10 * W, 2.2, 0.50, pelvis.userData.inertia, dt, _v1);
      const rcap = pelvis.userData.inertia * SPIN_CAP;
      const rmag = T.length() * dt;
      const rs = rmag > rcap ? rcap / rmag : 1;
      _imp.x = T.x * dt * rs; _imp.y = T.y * dt * rs; _imp.z = T.z * dt * rs;
      pelvis.rb.applyTorqueImpulse(_imp, true);
    }

    if (!this.grounded) { this.support = 0; return; }

    // ── centre of mass & foot state ──
    let cx = 0, cz = 0, m = 0;
    for (const l of this.limbs) {
      if (l.userData.detached) continue;
      const t = l.rb.translation();
      const w = l.mass;
      cx += t.x * w; cz += t.z * w; m += w;
    }
    if (m <= 0) { this.support = 0; return; }
    cx /= m; cz /= m;

    let lf = this.limb('leftFoot'), rf = this.limb('rightFoot');
    if (lf && lf.userData.detached) lf = null;
    if (rf && rf.userData.detached) rf = null;
    if (!lf && !rf) { this.support = 0; this._getUp = 0; return; }  // nothing to stand on

    let contact = 0;
    if (lf && lf.rb.translation().y - this._groundY < 0.20) contact += rf ? 0.5 : 1;
    if (rf && rf.rb.translation().y - this._groundY < 0.20) contact += lf ? 0.5 : 1;

    // ── LEG SUPPORT ────────────────────────────────────────────────────────
    // The legs hold the body up.  Simulating that through joint torques alone is
    // impossible at this mass scale (a limb's own inertia is thousands of times
    // smaller than the load it carries), so the standing load is modelled the way
    // a real skeleton carries it: as a distributed support force that cancels
    // most of body weight while the legs are actually planted and the torso is
    // actually upright.  Lose either — get shot, catch fire, get knocked down,
    // die — and `support` collapses to 0 and the body falls under full gravity.
    const upFactor = clamp((this.uprightness - 0.30) / 0.45, 0, 1);
    this.downed = upFactor < 0.2 || contact < 0.5;

    // ── STRUCTURE: a broken femur/tibia/pelvis or a cut spinal cord means the
    // legs simply cannot carry the body any more.  `support` is what cancels
    // body weight, so zeroing it drops the body under full gravity and it can
    // never get back up — which is exactly what a broken leg does to a person.
    if (this.legsOk === false) {
      this.support = 0;
      this._getUp = 0;
      return;
    }

    // A conscious human that has been knocked over spends a moment gathering
    // itself and then hauls itself back up: partial support + postural tone is
    // enough to lever the torso upright, after which normal standing takes over.
    if (this.downed && this.alive && this.consciousness > 0.55 && this.stunned <= 0 && this.pain < 0.6) {
      this._getUp = Math.min(1, this._getUp + dt * 0.85);
    } else {
      this._getUp = Math.max(0, this._getUp - dt * 2.5);
    }
    const support = Math.max(gain * upFactor * contact, gain * this._getUp * 0.95);
    this.support = support;
    if (support <= 0.01) return;

    // ── POSTURAL TONE: hold every limb near its standing orientation ──
    for (const l of this.limbs) {
      const ud = l.userData;
      if (ud.detached || ud.limbDisabled) continue;
      const kp = POSE_KP[ud.limbName];
      if (!kp) continue;
      if (ud.tiltQ) _q0.copy(this.faceQ).multiply(ud.tiltQ);
      else _q0.copy(this.faceQ);
      posePD(l, _q0, kp, support, dt);
    }

    const g = Math.abs(CFG.gravity);
    const pt = pelvis.rb.translation();
    const pv = pelvis.rb.linvel();
    // height servo on top of gravity cancellation, so it settles standing tall
    const hErr = (this._groundY + this._standHeight) - pt.y;
    const servo = clamp(hErr * 26 - pv.y * 5.5, -0.5 * g, 0.6 * g);
    const aUp = (g * 0.94 + servo) * support * dt;
    for (const l of this.limbs) {
      const ud = l.userData;
      if (ud.detached) continue;
      pushImpulse(l, 0, l.mass * aUp, 0);
    }

    // ── BALANCE: a righting couple between the shoulders and the feet.
    // Equal-and-opposite, so it adds no net force — it only rotates the body
    // back over its feet, exactly like the ankle/hip strategies a real human
    // uses.  `lean` is how far the centre of mass has strayed from mid-stance.
    // Reference the stance on the ANKLES, not the foot bodies: the foot box is
    // offset forward (toes), so using its centre would bake in a permanent
    // backward lean error and the body would slowly fold forward chasing it.
    if (lf) ankleWorld(lf, _a0);
    if (rf) ankleWorld(rf, _a1);
    if (!lf) _a0.copy(_a1);
    if (!rf) _a1.copy(_a0);
    const fwdX = -Math.sin(this.yaw), fwdZ = -Math.cos(this.yaw);
    const fx = (_a0.x + _a1.x) * 0.5 + fwdX * 0.03;
    const fz = (_a0.z + _a1.z) * 0.5 + fwdZ * 0.03;
    const mvX = this._moveDir.x, mvZ = this._moveDir.z;

    const leanX = cx - fx - mvX * 0.10;
    const leanZ = cz - fz - mvZ * 0.10;
    const ux = clamp(-leanX * 190 - pv.x * 30, -70, 70);
    const uz = clamp(-leanZ * 190 - pv.z * 30, -70, 70);
    // Push the whole upper body as a unit (pushing only the chest would just
    // fold the spine) and take the reaction out through the planted feet.
    let upperMass = 0;
    for (const nm of TRUNK) {
      const l = this.limb(nm);
      if (!l || l.userData.detached) continue;
      const k = l.mass * support * dt;
      pushImpulse(l, ux * k, 0, uz * k);
      upperMass += l.mass;
    }
    const feet = [];
    if (lf && !lf.userData.detached) feet.push(lf);
    if (rf && !rf.userData.detached) feet.push(rf);
    if (feet.length) {
      const k = -upperMass * support * dt / feet.length;
      for (const f of feet) pushImpulse(f, ux * k, 0, uz * k);
    }

    // ── STEPPING: drag each foot toward the point under the centre of mass ──
    const rgtX = Math.cos(this.yaw), rgtZ = -Math.sin(this.yaw);
    const STEP_KP = 26, STEP_KD = 6, STEP_AHEAD = 0.17;
    for (const side of [-1, 1]) {
      const foot = side < 0 ? lf : rf;
      if (!foot || foot.userData.detached) continue;
      const t = side < 0 ? _a0 : _a1;                   // ankle, not foot centre
      const v = foot.rb.linvel();
      const ex = (cx + rgtX * side * HALF.leg + mvX * STEP_AHEAD) - t.x;
      const ez = (cz + rgtZ * side * HALF.leg + mvZ * STEP_AHEAD) - t.z;
      const s = foot.mass * support * dt;
      pushImpulse(foot,
        clamp(ex * STEP_KP - v.x * STEP_KD, -22, 22) * s, 0,
        clamp(ez * STEP_KP - v.z * STEP_KD, -22, 22) * s);
    }

    // ── LOCOMOTION: drive the body along _moveDir when panicking ──
    if (mvX || mvZ) {
      const drive = 9 * support * dt;
      pushImpulse(pelvis, mvX * drive * pelvis.mass, 0, mvZ * drive * pelvis.mass);
    }
  }

  // ── hazards: fire, electricity ─────────────────────────────────────────────
  _hazards(dt) {
    let burning = 0;
    let shocked = 0;
    for (const limb of this.limbs) {
      const ud = limb.userData;

      if (limb.burning) {
        burning++;
        ud.char = Math.min(1, ud.char + dt * 0.34);
        this._applyChar(limb);
        // flail while on fire
        if (this.alive && this.consciousness > 0.15) {
          const f = limb.mass * 3.5 * dt;
          pushImpulse(limb, rnd(-1, 1) * f * 30, rnd(0, 1) * f * 22, rnd(-1, 1) * f * 30);
          limb.rb.applyTorqueImpulse({
            x: rnd(-1, 1) * ud.inertia * 9, y: rnd(-1, 1) * ud.inertia * 9, z: rnd(-1, 1) * ud.inertia * 9,
          }, true);
        }
        // slow spread along the skeleton
        if (Math.random() < dt * 0.55) {
          const kids = this.childrenOf[ud.limbName];
          const rec = this.jointOf[ud.limbName];
          const cand = [];
          if (kids) for (const k of kids) { const c = this.limb(k); if (c && !c.burning) cand.push(c); }
          if (rec) { const p = this.limb(rec.parent); if (p && !p.burning) cand.push(p); }
          if (cand.length) cand[(Math.random() * cand.length) | 0].ignite?.(0.7);
        }
      } else if (ud.char > 0 && ud.charApplied !== ud.char) {
        this._applyChar(limb);
      }

      if (limb.shockTime > 0) {
        // violent spasm: random impulses + total loss of muscle control
        shocked++;
        const f = limb.mass * 26 * dt;
        pushImpulse(limb, rnd(-1, 1) * f, rnd(-0.3, 1) * f, rnd(-1, 1) * f);
        limb.rb.applyTorqueImpulse({
          x: rnd(-1, 1) * ud.inertia * 26, y: rnd(-1, 1) * ud.inertia * 26, z: rnd(-1, 1) * ud.inertia * 26,
        }, true);
      }
    }

    if (shocked > 0) {
      const sev = Math.min(shocked, 4) / 4;
      this.consciousness = Math.max(0, this.consciousness - dt * (0.6 + sev * 1.6));
      this.stunned = Math.max(this.stunned, 0.35 + sev * 0.5);
      this.pain = Math.min(1, this.pain + dt * (0.5 + sev));
      this.health -= dt * (3 + sev * 9);
      if (this._painSoundCd <= 0) {
        this._painSoundCd = 0.35;
        Game.audio?.play?.('electric', { position: this.position, volume: 0.5 });
      }
      if (this.health <= 0) this.die('electrocuted');
    }
    this.shocked = shocked > 0;

    if (burning > 0 && this.alive) {
      this.health -= dt * 1.6 * Math.min(burning, 4);
      this.pain = Math.min(1, this.pain + dt * 0.7 * Math.min(burning, 3));
      this.consciousness = Math.max(0, this.consciousness - dt * 0.10 * Math.min(burning, 4));
      if (this._screamCd <= 0) this.scream(0.85);
      if (this.health <= 0) this.die('burned');
    }
    this.burning = burning > 0;
  }

  _applyChar(limb) {
    const ud = limb.userData;
    const c = clamp(ud.char, 0, 1);
    ud.charApplied = c;
    const tt = ud.tintTargets;
    if (!tt) return;
    for (let i = 0; i < tt.length; i++) {
      const base = ud.baseColors[i];
      if (!base) continue;
      tt[i].color.copy(base).lerp(BLACK, c * 0.92);
      if (tt[i].roughness !== undefined) tt[i].roughness = Math.min(1, 0.72 + c * 0.28);
    }
  }

  // ── vitals bookkeeping ─────────────────────────────────────────────────────
  _vitals(dt) {
    this.bloodLevel = clamp(this.bloodLevel, 0, 1);

    if (this.alive) {
      // low blood -> failing consciousness -> death
      if (this.bloodLevel < 0.55) {
        const sev = (0.55 - this.bloodLevel) / 0.55;
        this.consciousness = Math.max(0, this.consciousness - dt * (0.10 + sev * 0.85));
      } else if (this.consciousness < 1 && this.pain < 0.5 && this.stunned <= 0
                 && !(this.anatomy && this.anatomy.suppressRecovery)) {
        // no recovering from a punctured lung, a cut artery or a stopped heart
        this.consciousness = Math.min(1, this.consciousness + dt * 0.22);
      }
      if (this.bloodLevel <= 0.06) this.die('bled out');
      if (this.health <= 0) this.die('trauma');
    } else {
      this.consciousness = 0;
    }
  }

  // ── damage entry point (called by Entity.damage via owner hook) ────────────
  onLimbDamage(limb, amount, info = {}) {
    if (this.removed || !limb || amount <= 0) return;
    const ud = limb.userData || {};
    const name = ud.limbName || 'limb';
    const type = info.type || 'blunt';
    const detached = !!ud.detached;

    // a limb that is no longer attached only hurts a fraction as much
    const importance = (ud.importance ?? 0.5) * (detached ? 0.18 : 1);
    let body = amount * importance * 0.55;

    // fire/shock are already ticked in _hazards; avoid double-dipping
    if (type === 'fire') body *= 0.45;
    if (type === 'shock') body *= 0.4;

    // ── ANATOMY: what did the hit actually go through? ───────────────────────
    // With a bullet we get point+dir, so we walk that segment through the limb's
    // own bone and organ volumes; without it (melee, blast, crush) we resolve by
    // region instead.  Organ consequences (arrest, hypoxia, paralysis, arterial
    // bleeding) are applied inside hitLimb — here we only use the result to
    // decide how much *systemic* trauma the hit caused.
    let anat = null;
    if (this.anatomy && !detached && type !== 'shock') {
      try { anat = this.anatomy.hitLimb(limb, amount, info); }
      catch (e) { console.warn('[ragdoll] anatomy hit failed', e); }
    }
    this.lastOrganHit = anat && anat.organs.length ? anat.organs[anat.organs.length - 1] : null;

    // A round that only found meat is far less systemically damaging than one
    // that ploughed through an organ — that is the whole point of the model.
    if (anat) {
      if (anat.organs.length) {
        let worst = 0;
        for (const o of anat.organs) worst = Math.max(worst, o.frac);
        body *= 1 + worst * 0.35 + (anat.organs.length - 1) * 0.08;
      } else if (type === 'bullet' || type === 'laser') {
        body *= 0.45;                       // through-and-through soft tissue
      }
      // The generic health pool must never upstage the organ model: no single
      // hit may take a healthy body more than 60% of the way to dead by
      // "trauma" alone.  Anything more lethal than that has to come from what
      // the round actually destroyed (brain, heart, cord, artery) or from the
      // limb being pulped outright, both handled below.
      body = Math.min(body, this.maxHealth * 0.6);
    }

    if (this.alive) this.health -= body;

    // pain / stun / consciousness
    const shock = clamp(body / 45, 0, 1);
    this.pain = Math.min(1, this.pain + shock * 0.9);
    if (shock > 0.25) this.stunned = Math.max(this.stunned, shock * 0.8);
    this.consciousness = Math.max(0, this.consciousness - shock * (VITAL.has(name) ? 0.55 : 0.18));

    // bleeding
    if (limb.material?.gore) {
      const bleedMul = type === 'sharp' ? 1.4 : type === 'bullet' ? 1.25
        : type === 'explosion' ? 1.1 : type === 'laser' ? 0.5 : type === 'fire' ? 0.05 : 0.55;
      if (amount * bleedMul > 1.5) bleed(limb, amount * bleedMul, info.point);
    }

    // flinch — visible reaction to being hit
    if (!detached && info.point && this.alive) {
      const n = info.normal;
      const k = Math.min(amount, 60) * limb.mass * 0.30;
      if (n) pushImpulse(limb, -n.x * k, -n.y * k * 0.4 + k * 0.15, -n.z * k);
      else pushImpulse(limb, rnd(-1, 1) * k * 0.3, k * 0.2, rnd(-1, 1) * k * 0.3);
    }

    // sound
    if (this._painSoundCd <= 0 && amount > 3) {
      this._painSoundCd = 0.18;
      Game.audio?.play?.(amount > 25 ? 'splat' : 'flesh', { position: info.point || limb.position });
    }
    if (this.alive && shock > 0.22 && this._screamCd <= 0) this.scream(clamp(shock + 0.3, 0, 1));

    // ── structural failure ──
    const severable = !CORE.has(name) && !detached && !ud.severed && !!this.jointOf[name];
    if (amount >= limb.maxHealth * 2.1) {
      // massively over-killed: pulp it
      if (severable || !CORE.has(name)) this._pending.push({ type: 'gib', limbName: name });
      else {
        // torso obliterated -> instantly fatal, the body comes apart and its
        // insides come out with it
        bleed(limb, 90, info.point);
        try { this.anatomy?.spillFrom(limb, info.point); } catch (e) { /* ignore */ }
        this.dismember(info.point);
        this.die('obliterated');
      }
    } else if (limb.health <= 0) {
      if (severable) this._pending.push({ type: 'sever', limbName: name, point: info.point });
      else if (CORE.has(name)) this.die(name === 'chest' ? 'chest destroyed' : 'torso destroyed');
    }

    // Vital lethality now comes almost entirely from the organ model above
    // (brain / heart / cord / arteries).  These are the structural backstops:
    // a limb pulped to zero health is gone regardless of what was inside it.
    if (this.alive && !detached) {
      if (name === 'head' && limb.health <= 0) this.die('head destroyed');
      else if (name === 'neck' && limb.health <= 0) this.die('broken neck');
    }

    if (this.alive && this.health <= 0) this.die('trauma');
  }

  // ── gore callbacks (invoked from gore.js) ──────────────────────────────────
  notifySever(limbName, limb) {
    const canonical = limb?.userData?.limbName || limbName;
    this.severedLimbs.push(canonical);
    this.pain = 1;
    this.consciousness = Math.max(0, this.consciousness - 0.38);
    this.stunned = Math.max(this.stunned, 0.9);
    this.health -= 12;
    this.scream(1);
    Game.audio?.play?.('bone', { position: limb ? limb.position : this.position });
    if (VITAL.has(canonical)) {
      this.die(canonical === 'head' ? 'decapitated' : canonical === 'neck' ? 'decapitated' : 'torn apart');
    } else if (this.health <= 0) this.die('dismembered');
  }

  notifyGib(limbName, limb) {
    const canonical = limb?.userData?.limbName || limbName;
    this._dirtyLimbs = true;
    this.pain = 1;
    this.health -= 18;
    this.consciousness = Math.max(0, this.consciousness - 0.5);
    if (CORE.has(canonical) || VITAL.has(canonical)) this.die('gibbed');
    else if (this.health <= 0) this.die('gibbed');
  }

  /** Rip every severable limb off at once (point-blank explosions, gore tools). */
  dismember(point) {
    for (const rec of this.joints) {
      if (rec.severed || CORE.has(rec.child)) continue;
      this._pending.push({ type: 'sever', limbName: rec.child, point });
    }
  }

  // ── state transitions ──────────────────────────────────────────────────────
  scream(force = 1) {
    if (!this.alive || this.consciousness < 0.15) return;
    if (this._screamCd > 0) return;
    this._screamCd = rnd(1.1, 2.0);
    Game.audio?.play?.('scream', { position: this.position, volume: clamp(force, 0.2, 1) });
  }

  knockout(seconds = 5) {
    this.consciousness = 0;
    this.stunned = Math.max(this.stunned, seconds);
    this.muscleStrength = 0;
  }

  die(cause = 'unknown') {
    if (!this.alive) return;
    this.alive = false;
    this.dying = true;
    this.deathCause = cause;
    this.health = Math.min(this.health, 0);
    this.consciousness = 0;
    this._moveDir.set(0, 0, 0);
    this._fleeT = 0;
    // go limp: limbs keep a touch of damping so corpses settle instead of sliding
    for (const l of this.limbs) {
      if (l.removed) continue;
      l.rb.setAngularDamping(0.45);
      l.rb.setLinearDamping(0.12);
    }
    Game.audio?.play?.('thud', { position: this.position, volume: 0.6 });
    this.onDeath?.(cause);
  }

  // ── panic ──────────────────────────────────────────────────────────────────
  _scanThreats() {
    const pelvis = this.limb('pelvis');
    if (!pelvis) return;
    const p = pelvis.rb.translation();
    _v0.set(p.x, p.y, p.z);
    let ax = 0, az = 0, w = 0;

    const near = entitiesInSphere(_v0, 5.0);
    for (const e of near) {
      if (e.owner === this || e.removed) continue;
      let weight = 0;
      if (e.burning) weight = 1.0;
      else if (e.kind === 'limb' && e.owner && e.owner.alive === false) weight = 0.28;
      else if (e.kind === 'debris' && e.materialKey === 'flesh') weight = 0.12;
      if (!weight) continue;
      const t = e.rb.translation();
      const dx = p.x - t.x, dz = p.z - t.z;
      const d2 = dx * dx + dz * dz + 0.01;
      const s = weight / d2;
      ax += dx * s; az += dz * s; w += s;
    }

    if (w > 0.06) {
      const len = Math.hypot(ax, az) || 1;
      this._fleeDir.set(ax / len, 0, az / len);
      this._fleeT = 1.2;
      this._moveDir.copy(this._fleeDir);
      this.targetYaw = Math.atan2(-this._fleeDir.x, -this._fleeDir.z);
      if (this._screamCd <= 0 && Math.random() < 0.35) this.scream(0.6);
    } else if (this._fleeT <= 0) {
      this._moveDir.set(0, 0, 0);
    }
  }

  // ── teardown ───────────────────────────────────────────────────────────────
  remove() {
    if (this.removed) return;
    this.removed = true;
    try { this.anatomy?.dispose(); } catch (e) { /* already gone */ }
    for (const rec of this.joints) {
      if (!rec.severed) { removeJoint(rec.joint); rec.severed = true; }
    }
    this.joints.length = 0;
    for (const l of this.limbs) { if (!l.removed) Game.remove(l); }
    this.limbs.length = 0;
    this.byName = Object.create(null);
    const i = Game.ragdolls.indexOf(this);
    if (i >= 0) Game.ragdolls.splice(i, 1);
  }
}

// ── module API ───────────────────────────────────────────────────────────────

/** Spawn a human. `position` is the point the FEET land on (opts.anchor:'center' to centre it). */
export function spawnHuman(position = { x: 0, y: 0, z: 0 }, opts = {}) {
  const r = new Ragdoll(position, opts);
  Game.ragdolls.push(r);
  return r;
}

/** Step every ragdoll; drop the ones that removed themselves. */
export function updateRagdolls(dt) {
  if (Game.paused) return;
  const list = Game.ragdolls;
  for (let i = list.length - 1; i >= 0; i--) {
    const r = list[i];
    if (!r) { list.splice(i, 1); continue; }
    if (r.removed) { list.splice(i, 1); continue; }
    try { r.update(dt); } catch (err) { console.error('[ragdoll] update failed', err); }
    if (r.removed) { const j = list.indexOf(r); if (j >= 0) list.splice(j, 1); }
  }
  // safety net: keep gore ticking even if the integrator forgets updateGore()
  tickGoreIfIdle(dt);
}

// keep ragdoll bookkeeping honest when limbs are deleted by other systems
onEntityRemoved((ent) => {
  const r = ent && ent.owner;
  if (!r || !r.isRagdoll || r.removed) return;
  r._dirtyLimbs = true;
  const rec = r.jointOf[ent.userData?.limbName];
  if (rec && !rec.severed) { removeJoint(rec.joint); rec.severed = true; }
});

export default Ragdoll;
