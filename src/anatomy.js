// anatomy.js — skeleton + organs for ragdolls.
//
// A human here is not a bag of meat: every limb owns a piece of SKELETON and a
// set of ORGAN volumes described in that limb's own local space.  When a bullet
// hits a limb, ragdoll.js hands us the impact point + travel direction and we
// walk that segment through the limb, collecting whatever bones and organs it
// passes through.  What it hits decides what happens:
//
//   brain      instant death
//   heart      cardiac arrest — unconscious in <1 s, dead in ~1.5 s
//   lung       hypoxia — consciousness drains over ~20 s (both) / ~40 s (one)
//   artery     fast arterial bleed-out, pulsing spray
//   spine      paralysis of everything below the hit
//   liver/kidney/stomach/intestines   heavy internal bleeding, slow death
//   bone       fractures -> the joint goes floppy, a broken leg can't stand
//   meat only  survivable, which is the entire point
//
// NOTHING here runs per-frame per-organ.  Organ/bone resolution happens only on
// actual damage events; the per-frame `tick` early-outs unless the body actually
// has an active condition (bleeding, hypoxia, cardiac arrest).
//
// Geometry is built once per bone/organ DEFINITION and shared by every ragdoll
// in the world; materials are shared too (organs are the same colour in every
// body).  X-ray meshes are only built the first time X-ray is switched on.
//
// Public surface (main.js should do `Game.anatomy = AnatomyAPI`):
//   Game.anatomy.setXray(bool) / toggleXray() / xray
//   Game.anatomy.of(ragdoll) -> Anatomy | null
//   Game.anatomy.report(ragdoll) -> plain object describing every organ + bone
//   Game.anatomy.update(dt)     (debris ageing; also driven from gore.js)
//   Game.anatomy.ORGANS / BONES / ORGAN_TYPES / stats() / clearDebris()

import * as THREE from 'three';
import { Game } from './game.js';

// ── tuning ───────────────────────────────────────────────────────────────────
export const ANATOMY_CFG = {
  maxDebris: 64,        // hard cap on loose organs + bone fragments in the world
  debrisLife: 60,       // seconds before a piece is recycled
  xraySkinOpacity: 0.16,
  xrayOrganOpacity: 0.80,
  xrayBoneOpacity: 0.88,
  basePenetration: 0.40, // metres of tissue a hit with no energy info reaches
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const rnd = (a, b) => a + Math.random() * (b - a);

// How much lung capacity a body simply shrugs off (bruised lung, cracked ribs).
// Beyond this, breathing fails and consciousness starts draining.
const LUNG_RESERVE = 0.12;

// ── organ behaviour table ────────────────────────────────────────────────────
// color   : debris tint + x-ray colour
// lethal  : short description used by the UI / death cause
// spill   : the organ becomes loose debris when the limb is opened up
export const ORGAN_TYPES = {
  brain: { color: 0xd9a8a0, spill: true, label: 'brain' },
  heart: { color: 0x8e1c1c, spill: true, label: 'heart' },
  lung: { color: 0xc06e70, spill: true, label: 'lung' },
  liver: { color: 0x6a2418, spill: true, label: 'liver' },
  stomach: { color: 0xb0895c, spill: true, label: 'stomach' },
  intestines: { color: 0xbf8a63, spill: true, label: 'intestines' },
  kidney: { color: 0x77291f, spill: true, label: 'kidney' },
  artery: { color: 0xb01818, spill: false, label: 'artery' },
  spine: { color: 0xd8cbb0, spill: false, label: 'spinal cord' },
};

// ── ORGAN TABLE ──────────────────────────────────────────────────────────────
// pos/radius are in the PARENT LIMB's local space (metres).  The character faces
// -Z, its own right hand is at +X, so "front" = -Z and "back" = +Z.
//
//   chest   box 0.36 x 0.26 x 0.21   (half 0.180 / 0.130 / 0.105)
//   abdomen box 0.28 x 0.20 x 0.19   (half 0.140 / 0.100 / 0.095)
//   pelvis  box 0.28 x 0.20 x 0.20
//   head    sphere r 0.13    neck capsule r 0.06
//   thigh   capsule r 0.072  upper arm capsule r 0.055
export const ORGANS = [
  { id: 'brain', name: 'Brain', type: 'brain', limb: 'head', pos: [0, 0.015, 0.005], radius: 0.082, health: 12 },

  { id: 'heart', name: 'Heart', type: 'heart', limb: 'chest', pos: [-0.030, -0.012, -0.022], radius: 0.052, health: 16 },
  { id: 'lungLeft', name: 'Left lung', type: 'lung', limb: 'chest', pos: [-0.088, 0.022, -0.002], radius: 0.070, health: 26 },
  { id: 'lungRight', name: 'Right lung', type: 'lung', limb: 'chest', pos: [0.088, 0.022, -0.002], radius: 0.070, health: 26 },
  { id: 'aorta', name: 'Aorta', type: 'artery', limb: 'chest', pos: [0.002, 0.062, 0.012], radius: 0.026, health: 8, bleed: 0.30 },
  { id: 'spineThoracic', name: 'Thoracic cord', type: 'spine', limb: 'chest', pos: [0, -0.005, 0.078], radius: 0.030, health: 20, level: 'chest' },

  { id: 'spineCervical', name: 'Cervical cord', type: 'spine', limb: 'neck', pos: [0, 0, 0.016], radius: 0.026, health: 14, level: 'neck' },
  { id: 'carotidLeft', name: 'Left carotid', type: 'artery', limb: 'neck', pos: [-0.028, 0.005, -0.012], radius: 0.016, health: 5, bleed: 0.16 },
  { id: 'carotidRight', name: 'Right carotid', type: 'artery', limb: 'neck', pos: [0.028, 0.005, -0.012], radius: 0.016, health: 5, bleed: 0.16 },

  { id: 'liver', name: 'Liver', type: 'liver', limb: 'abdomen', pos: [0.052, 0.048, -0.008], radius: 0.058, health: 30, bleed: 0.055 },
  { id: 'stomach', name: 'Stomach', type: 'stomach', limb: 'abdomen', pos: [-0.048, 0.042, -0.012], radius: 0.046, health: 20, bleed: 0.025 },
  { id: 'kidneyLeft', name: 'Left kidney', type: 'kidney', limb: 'abdomen', pos: [-0.078, -0.008, 0.048], radius: 0.030, health: 14, bleed: 0.030 },
  { id: 'kidneyRight', name: 'Right kidney', type: 'kidney', limb: 'abdomen', pos: [0.078, -0.008, 0.048], radius: 0.030, health: 14, bleed: 0.030 },
  { id: 'spineLumbar', name: 'Lumbar cord', type: 'spine', limb: 'abdomen', pos: [0, -0.005, 0.072], radius: 0.028, health: 18, level: 'abdomen' },
  { id: 'intestines', name: 'Intestines', type: 'intestines', limb: 'abdomen', pos: [0, -0.048, -0.012], radius: 0.062, health: 34, bleed: 0.030 },

  { id: 'bowel', name: 'Lower bowel', type: 'intestines', limb: 'pelvis', pos: [0, 0.040, -0.010], radius: 0.062, health: 26, bleed: 0.026 },

  { id: 'femoralLeft', name: 'Left femoral artery', type: 'artery', limb: 'leftThigh', pos: [0.012, 0.075, -0.028], radius: 0.022, health: 6, bleed: 0.13 },
  { id: 'femoralRight', name: 'Right femoral artery', type: 'artery', limb: 'rightThigh', pos: [-0.012, 0.075, -0.028], radius: 0.022, health: 6, bleed: 0.13 },
  { id: 'brachialLeft', name: 'Left brachial artery', type: 'artery', limb: 'leftUpperArm', pos: [0.010, 0.010, -0.020], radius: 0.016, health: 5, bleed: 0.085 },
  { id: 'brachialRight', name: 'Right brachial artery', type: 'artery', limb: 'rightUpperArm', pos: [-0.010, 0.010, -0.020], radius: 0.016, health: 5, bleed: 0.085 },
];

// ── BONE TABLE ───────────────────────────────────────────────────────────────
// Bones are NOT separate rigid bodies (17 limbs is already a lot for the solver);
// each limb carries its own bone geometry + per-bone health.  `structural: true`
// means breaking it makes the limb floppy — the joints around it are released.
// `spine` marks a vertebral column segment: breaking it paralyses below.
// `shape` is used both for the X-ray mesh, for hit tests and for bone debris.
const B = (id, name, shape, opts = {}) => ({ id, name, shape, pos: opts.pos || [0, 0, 0], rot: opts.rot || null, health: opts.health ?? 20, structural: !!opts.structural, spine: opts.spine || null, tag: opts.tag || null });

// Bone health is deliberately BELOW the health of the limb that carries it: in
// a real body the femur shatters long before the leg comes off, so a solid hit
// fractures first and only a much bigger one dismembers.
export const BONES = {
  head: [
    B('skull', 'Skull', { type: 'sphere', radius: 0.100 }, { pos: [0, 0.012, 0], health: 30, tag: 'skull' }),
    B('jaw', 'Jaw', { type: 'box', size: [0.095, 0.032, 0.085] }, { pos: [0, -0.072, -0.030], health: 11 }),
  ],
  neck: [
    B('cervicalSpine', 'Cervical vertebrae', { type: 'capsule', radius: 0.021, halfHeight: 0.032 }, { pos: [0, 0, 0.014], health: 14, structural: true, spine: 'neck' }),
  ],
  chest: [
    B('thoracicSpine', 'Thoracic vertebrae', { type: 'capsule', radius: 0.024, halfHeight: 0.095 }, { pos: [0, 0, 0.078], health: 26, structural: true, spine: 'chest' }),
    B('sternum', 'Sternum', { type: 'box', size: [0.055, 0.175, 0.020] }, { pos: [0, -0.010, -0.090], health: 16 }),
    B('ribs', 'Ribcage', { type: 'ribcage', size: [0.310, 0.215, 0.185], ribs: 7 }, { pos: [0, 0.005, -0.005], health: 22, tag: 'ribs' }),
    B('clavicleLeft', 'Left clavicle', { type: 'capsule', radius: 0.013, halfHeight: 0.055 }, { pos: [-0.072, 0.102, -0.042], rot: [0, 0, Math.PI / 2], health: 9 }),
    B('clavicleRight', 'Right clavicle', { type: 'capsule', radius: 0.013, halfHeight: 0.055 }, { pos: [0.072, 0.102, -0.042], rot: [0, 0, Math.PI / 2], health: 9 }),
  ],
  abdomen: [
    B('lumbarSpine', 'Lumbar vertebrae', { type: 'capsule', radius: 0.024, halfHeight: 0.070 }, { pos: [0, 0, 0.070], health: 22, structural: true, spine: 'abdomen' }),
    B('floatingRibs', 'Floating ribs', { type: 'ribcage', size: [0.235, 0.075, 0.165], ribs: 3 }, { pos: [0, 0.058, -0.005], health: 12 }),
  ],
  pelvis: [
    B('pelvisBone', 'Pelvis', { type: 'box', size: [0.235, 0.115, 0.135] }, { pos: [0, -0.015, 0], health: 30, structural: true }),
    B('sacrum', 'Sacrum', { type: 'capsule', radius: 0.022, halfHeight: 0.042 }, { pos: [0, 0.045, 0.066], health: 16 }),
  ],
  leftUpperArm: [B('humerusL', 'Left humerus', { type: 'capsule', radius: 0.019, halfHeight: 0.082 }, { health: 17, structural: true })],
  rightUpperArm: [B('humerusR', 'Right humerus', { type: 'capsule', radius: 0.019, halfHeight: 0.082 }, { health: 17, structural: true })],
  leftForearm: [
    B('radiusL', 'Left radius', { type: 'capsule', radius: 0.0125, halfHeight: 0.080 }, { pos: [0.014, 0, 0], health: 12 }),
    B('ulnaL', 'Left ulna', { type: 'capsule', radius: 0.0135, halfHeight: 0.082 }, { pos: [-0.014, 0, 0], health: 14, structural: true }),
  ],
  rightForearm: [
    B('radiusR', 'Right radius', { type: 'capsule', radius: 0.0125, halfHeight: 0.080 }, { pos: [-0.014, 0, 0], health: 12 }),
    B('ulnaR', 'Right ulna', { type: 'capsule', radius: 0.0135, halfHeight: 0.082 }, { pos: [0.014, 0, 0], health: 14, structural: true }),
  ],
  leftHand: [B('metacarpalsL', 'Left hand bones', { type: 'box', size: [0.042, 0.095, 0.020] }, { pos: [0, 0.005, 0], health: 8, structural: true })],
  rightHand: [B('metacarpalsR', 'Right hand bones', { type: 'box', size: [0.042, 0.095, 0.020] }, { pos: [0, 0.005, 0], health: 8, structural: true })],
  leftThigh: [B('femurL', 'Left femur', { type: 'capsule', radius: 0.025, halfHeight: 0.130 }, { health: 24, structural: true })],
  rightThigh: [B('femurR', 'Right femur', { type: 'capsule', radius: 0.025, halfHeight: 0.130 }, { health: 24, structural: true })],
  leftShin: [
    B('tibiaL', 'Left tibia', { type: 'capsule', radius: 0.020, halfHeight: 0.132 }, { pos: [0.011, 0, 0.002], health: 20, structural: true }),
    B('fibulaL', 'Left fibula', { type: 'capsule', radius: 0.0105, halfHeight: 0.126 }, { pos: [-0.020, 0, 0.004], health: 11 }),
  ],
  rightShin: [
    B('tibiaR', 'Right tibia', { type: 'capsule', radius: 0.020, halfHeight: 0.132 }, { pos: [-0.011, 0, 0.002], health: 20, structural: true }),
    B('fibulaR', 'Right fibula', { type: 'capsule', radius: 0.0105, halfHeight: 0.126 }, { pos: [0.020, 0, 0.004], health: 11 }),
  ],
  leftFoot: [B('tarsalsL', 'Left foot bones', { type: 'box', size: [0.055, 0.032, 0.155] }, { pos: [0, -0.008, -0.012], health: 10, structural: true })],
  rightFoot: [B('tarsalsR', 'Right foot bones', { type: 'box', size: [0.055, 0.032, 0.155] }, { pos: [0, -0.008, -0.012], health: 10, structural: true })],
};

// which limbs go dead when a given spine level is cut
export const PARALYSIS_LIMBS = {
  neck: ['chest', 'abdomen', 'pelvis',
    'leftUpperArm', 'leftForearm', 'leftHand', 'rightUpperArm', 'rightForearm', 'rightHand',
    'leftThigh', 'leftShin', 'leftFoot', 'rightThigh', 'rightShin', 'rightFoot'],
  chest: ['abdomen', 'pelvis', 'leftThigh', 'leftShin', 'leftFoot', 'rightThigh', 'rightShin', 'rightFoot'],
  abdomen: ['pelvis', 'leftThigh', 'leftShin', 'leftFoot', 'rightThigh', 'rightShin', 'rightFoot'],
};
const PARALYSIS_RANK = { neck: 3, chest: 2, abdomen: 1 };
const LEG_LIMBS = ['pelvis', 'leftThigh', 'leftShin', 'leftFoot', 'rightThigh', 'rightShin', 'rightFoot'];

// ── indexes (built once) ─────────────────────────────────────────────────────
const ORGANS_BY_LIMB = Object.create(null);
for (const o of ORGANS) (ORGANS_BY_LIMB[o.limb] || (ORGANS_BY_LIMB[o.limb] = [])).push(o);
const ORGAN_BY_ID = Object.create(null);
for (const o of ORGANS) ORGAN_BY_ID[o.id] = o;

// the bone that a stump should expose, per limb
const STUMP_BONE = {
  head: 'skull', neck: 'cervicalSpine', chest: 'thoracicSpine', abdomen: 'lumbarSpine', pelvis: 'pelvisBone',
  leftUpperArm: 'humerusL', rightUpperArm: 'humerusR', leftForearm: 'ulnaL', rightForearm: 'ulnaR',
  leftHand: 'metacarpalsL', rightHand: 'metacarpalsR',
  leftThigh: 'femurL', rightThigh: 'femurR', leftShin: 'tibiaL', rightShin: 'tibiaR',
  leftFoot: 'tarsalsL', rightFoot: 'tarsalsR',
};

// ── shared geometry / materials ──────────────────────────────────────────────
const BONE_COLOR = 0xefe6cf;
const geoCache = new Map();
let RIB_TORUS = null;

function ribGroup(size, count = 6) {
  // Open arcs of rib sharing a single torus geometry, scaled into an egg shape
  // and left open at the front where the sternum sits.
  if (!RIB_TORUS) RIB_TORUS = new THREE.TorusGeometry(1, 0.055, 5, 20, Math.PI * 1.55);
  const g = new THREE.Group();
  const [w, h, d] = size;
  const n = Math.max(2, count);
  for (let i = 0; i < n; i++) {
    const f = i / (n - 1);                       // 0 = top rib, 1 = bottom rib
    const taper = 0.70 + 0.44 * Math.sin(Math.PI * (0.22 + 0.66 * f));
    const m = new THREE.Mesh(RIB_TORUS, boneMaterial());
    m.rotation.x = Math.PI / 2;
    m.rotation.z = -Math.PI * 0.275;             // centre the gap on the front (-Z)
    m.position.set(0, h * (0.44 - f * 0.90), 0);
    m.scale.set(w * 0.5 * taper, d * 0.5 * taper, 0.26);
    g.add(m);
  }
  return g;
}

let _boneMat = null;
function boneMaterial() {
  if (!_boneMat) {
    _boneMat = new THREE.MeshStandardMaterial({ color: BONE_COLOR, roughness: 0.62, metalness: 0.0 });
  }
  return _boneMat;
}
let _boneXrayMat = null;
let _ribXrayMat = null;
// Ribs get their own, lighter material: at full opacity the ribcage simply hides
// the thoracic organs, and seeing the heart and lungs is the point of X-ray.
function boneXrayMaterial(light) {
  if (light) {
    if (!_ribXrayMat) {
      _ribXrayMat = new THREE.MeshStandardMaterial({
        color: BONE_COLOR, roughness: 0.55, metalness: 0.0,
        transparent: true, opacity: 0.45,
        depthTest: false, depthWrite: false,
      });
    }
    return _ribXrayMat;
  }
  if (!_boneXrayMat) {
    _boneXrayMat = new THREE.MeshStandardMaterial({
      color: BONE_COLOR, roughness: 0.55, metalness: 0.0,
      transparent: true, opacity: ANATOMY_CFG.xrayBoneOpacity,
      depthTest: false, depthWrite: false,
    });
  }
  return _boneXrayMat;
}
const _organXrayMats = new Map();
function organXrayMaterial(type) {
  let m = _organXrayMats.get(type);
  if (!m) {
    m = new THREE.MeshStandardMaterial({
      color: (ORGAN_TYPES[type] || ORGAN_TYPES.liver).color,
      roughness: 0.38, metalness: 0.0,
      emissive: (ORGAN_TYPES[type] || ORGAN_TYPES.liver).color, emissiveIntensity: 0.22,
      transparent: true, opacity: ANATOMY_CFG.xrayOrganOpacity,
      depthTest: false, depthWrite: false,
    });
    _organXrayMats.set(type, m);
  }
  return m;
}

function shapeGeometry(shape, key) {
  if (key && geoCache.has(key)) return geoCache.get(key);
  let g;
  switch (shape.type) {
    case 'sphere': g = new THREE.SphereGeometry(shape.radius, 14, 10); break;
    case 'capsule': g = new THREE.CapsuleGeometry(shape.radius, shape.halfHeight * 2, 4, 10); break;
    case 'box': g = new THREE.BoxGeometry(shape.size[0], shape.size[1], shape.size[2]); break;
    default: g = new THREE.BoxGeometry(0.05, 0.05, 0.05);
  }
  if (key) geoCache.set(key, g);
  return g;
}

function boneMesh(def, xray) {
  const isRibs = def.shape.type === 'ribcage';
  const m = xray ? boneXrayMaterial(isRibs) : boneMaterial();
  let node;
  if (isRibs) {
    node = ribGroup(def.shape.size, def.shape.ribs);
    if (xray) node.traverse((o) => { if (o.isMesh) o.material = m; });
  } else {
    node = new THREE.Mesh(shapeGeometry(def.shape, 'bone:' + def.id), m);
  }
  node.position.set(def.pos[0], def.pos[1], def.pos[2]);
  if (def.rot) node.rotation.set(def.rot[0], def.rot[1], def.rot[2]);
  return node;
}

function organMesh(def) {
  const mesh = new THREE.Mesh(shapeGeometry({ type: 'sphere', radius: def.radius }, 'organ:' + def.id), organXrayMaterial(def.type));
  mesh.position.set(def.pos[0], def.pos[1], def.pos[2]);
  // give the long organs a little shape instead of perfect spheres
  if (def.type === 'artery' || def.type === 'spine') mesh.scale.set(1, def.limb === 'chest' || def.limb === 'abdomen' || def.limb === 'neck' ? 2.6 : 3.4, 1);
  else if (def.type === 'lung') mesh.scale.set(0.85, 1.25, 0.9);
  else if (def.type === 'intestines') mesh.scale.set(1.5, 0.8, 1.0);
  return mesh;
}

// ── geometry maths ───────────────────────────────────────────────────────────
// First intersection of the ray (p0, d) with a sphere, within [0, len]. -1 = miss.
function raySphere(p0x, p0y, p0z, dx, dy, dz, c, r, len) {
  const mx = p0x - c[0], my = p0y - c[1], mz = p0z - c[2];
  const b = mx * dx + my * dy + mz * dz;
  const cc = mx * mx + my * my + mz * mz - r * r;
  if (cc > 0 && b > 0) return -1;
  const disc = b * b - cc;
  if (disc < 0) return -1;
  let t = -b - Math.sqrt(disc);
  if (t < 0) t = 0;
  return t <= len ? t : -1;
}

// Squared distance between segment [p1,p1+d1*l1] and segment [p2,p2+d2*l2],
// plus the parameter along segment 1 where it happens.  (Ericson, RTCD 5.1.9)
const _ss = { t: 0 };
function segSegDist2(p1, d1, l1, p2, d2, l2) {
  const rx = p1[0] - p2[0], ry = p1[1] - p2[1], rz = p1[2] - p2[2];
  const a = l1 * l1, e = l2 * l2;
  const f = (d2[0] * rx + d2[1] * ry + d2[2] * rz) * l2;
  const c = (d1[0] * rx + d1[1] * ry + d1[2] * rz) * l1;
  const b = (d1[0] * d2[0] + d1[1] * d2[1] + d1[2] * d2[2]) * l1 * l2;
  let s, t;
  const denom = a * e - b * b;
  if (denom > 1e-12) s = clamp((b * f - c * e) / denom, 0, 1);
  else s = 0;
  t = (b * s + f) / (e || 1);
  if (t < 0) { t = 0; s = clamp(-c / (a || 1), 0, 1); }
  else if (t > 1) { t = 1; s = clamp((b - c) / (a || 1), 0, 1); }
  const cx = rx + d1[0] * l1 * s - d2[0] * l2 * t;
  const cy = ry + d1[1] * l1 * s - d2[1] * l2 * t;
  const cz = rz + d1[2] * l1 * s - d2[2] * l2 * t;
  _ss.t = s * l1;
  return cx * cx + cy * cy + cz * cz;
}

// Ray vs axis-aligned box (already in the box's own frame). -1 = miss.
function rayBox(p0, d, half, centre, len) {
  let tmin = 0, tmax = len;
  for (let i = 0; i < 3; i++) {
    const o = p0[i] - centre[i];
    if (Math.abs(d[i]) < 1e-9) { if (Math.abs(o) > half[i]) return -1; continue; }
    const inv = 1 / d[i];
    let t1 = (-half[i] - o) * inv, t2 = (half[i] - o) * inv;
    if (t1 > t2) { const s = t1; t1 = t2; t2 = s; }
    if (t1 > tmin) tmin = t1;
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }
  return tmin;
}

const _CAP_AXIS = [0, 1, 0];
function rayBoneShape(p0, d, len, def) {
  const s = def.shape;
  switch (s.type) {
    case 'sphere': return raySphere(p0[0], p0[1], p0[2], d[0], d[1], d[2], def.pos, s.radius, len);
    case 'box': {
      const half = [s.size[0] * 0.5, s.size[1] * 0.5, s.size[2] * 0.5];
      return rayBox(p0, d, half, def.pos, len);
    }
    case 'ribcage': {
      // The ribcage is a shell; treat it as its bounding box (nearly every chest
      // shot clips a rib, which is exactly what happens in reality).
      const half = [s.size[0] * 0.5, s.size[1] * 0.5, s.size[2] * 0.5];
      return rayBox(p0, d, half, def.pos, len);
    }
    case 'capsule': {
      // capsule axis is local +Y unless the def rotates it 90° about Z (clavicles)
      const rotX = def.rot && Math.abs(def.rot[2]) > 0.5;
      const ax = rotX ? [1, 0, 0] : _CAP_AXIS;
      const hh = s.halfHeight;
      const base = [def.pos[0] - ax[0] * hh, def.pos[1] - ax[1] * hh, def.pos[2] - ax[2] * hh];
      const d2 = segSegDist2(p0, d, len, base, ax, hh * 2);
      return d2 <= s.radius * s.radius ? _ss.t : -1;
    }
    default: return -1;
  }
}

// ── module state ─────────────────────────────────────────────────────────────
let XRAY = false;
const debris = [];             // [{ent, t}] loose organs + bone fragments
const _q = new THREE.Quaternion();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _p0 = [0, 0, 0];
const _dl = [0, 0, 0];

function pushDebris(ent) {
  if (!ent) return;
  debris.push({ ent, t: 0 });
  while (debris.length > ANATOMY_CFG.maxDebris) {
    const old = debris.shift();
    if (old && old.ent && !old.ent.removed) Game.remove(old.ent);
  }
}

/** Age loose organs / bone fragments. Driven from gore.js updateGore. */
export function updateAnatomyDebris(dt) {
  if (!(dt > 0) || !debris.length) return;
  for (let i = debris.length - 1; i >= 0; i--) {
    const c = debris[i];
    if (!c.ent || c.ent.removed) { debris.splice(i, 1); continue; }
    c.t += dt;
    if (c.t > ANATOMY_CFG.debrisLife) { Game.remove(c.ent); debris.splice(i, 1); }
  }
}

export function clearAnatomyDebris() {
  for (const c of debris) if (c.ent && !c.ent.removed) Game.remove(c.ent);
  debris.length = 0;
}

// ── Anatomy ──────────────────────────────────────────────────────────────────
export class Anatomy {
  constructor(ragdoll) {
    this.ragdoll = ragdoll;
    this.organs = [];              // [{def, damage, frac, destroyed, spilled}]
    this.organsByLimb = Object.create(null);
    this.bones = [];               // [{def, limb, health, maxHealth, broken}]
    this.bonesByLimb = Object.create(null);

    // ── live physiology ──
    this.lungFunction = 1;         // 1 = both lungs, 0.5 = one, 0 = none
    this.internalBleed = 0;        // bloodLevel/s from ruptured organs
    this.arterialBleed = 0;        // bloodLevel/s from cut arteries
    this.cardiac = false;          // heart destroyed
    this.cardiacT = 0;
    this.asphyxT = 0;
    this.paralysis = null;         // null | 'neck' | 'chest' | 'abdomen'
    this.brokenBones = new Set();
    this.brokenLimbs = new Set();
    this.disabledLimbs = new Set();// broken OR paralysed
    this.legsOk = true;
    this.active = false;           // any ongoing condition -> tick does work
    this.suppressRecovery = false;
    this.lastHit = null;
    this._coughT = 0;
    this._pulse = 0;
    this._xrayBuilt = false;
    this._xrayOn = false;
    this._skinSaved = null;

    for (const def of ORGANS) {
      const st = { def, damage: 0, frac: 0, destroyed: false, spilled: false };
      this.organs.push(st);
      (this.organsByLimb[def.limb] || (this.organsByLimb[def.limb] = [])).push(st);
    }
    for (const limbName of Object.keys(BONES)) {
      const list = [];
      for (const def of BONES[limbName]) {
        const st = { def, limb: limbName, health: def.health, maxHealth: def.health, broken: false };
        this.bones.push(st);
        list.push(st);
      }
      this.bonesByLimb[limbName] = list;
    }

    if (XRAY) this.applyXray(true);
  }

  // ── introspection ──────────────────────────────────────────────────────────
  organ(id) { const d = ORGAN_BY_ID[id]; return d ? this.organs.find((o) => o.def === d) : null; }
  bone(id) { return this.bones.find((b) => b.def.id === id) || null; }

  report() {
    return {
      organs: this.organs.map((o) => ({
        id: o.def.id, name: o.def.name, type: o.def.type, limb: o.def.limb,
        damage: +o.frac.toFixed(3), destroyed: o.destroyed, spilled: o.spilled,
      })),
      bones: this.bones.map((b) => ({
        id: b.def.id, name: b.def.name, limb: b.limb,
        health: +b.health.toFixed(1), max: b.maxHealth, broken: b.broken,
      })),
      lungFunction: +this.lungFunction.toFixed(2),
      bleedRate: +(this.internalBleed + this.arterialBleed).toFixed(3),
      cardiac: this.cardiac,
      paralysis: this.paralysis,
      brokenBones: [...this.brokenBones],
      brokenLimbs: [...this.brokenLimbs],
      legsOk: this.legsOk,
    };
  }

  // ── hit resolution ─────────────────────────────────────────────────────────
  /**
   * Resolve one damage event on `limb`.  Returns
   * `{organs:[{id,type,frac}], bones:[brokenIds], absorbed}` — never null.
   */
  hitLimb(limb, amount, info = {}) {
    const out = { organs: [], bones: [], absorbed: 0 };
    const r = this.ragdoll;
    if (!limb || limb.removed || r.removed || !(amount > 1.2)) return out;
    const name = limb.userData?.limbName;
    if (!name) return out;
    const type = info.type || 'blunt';
    // Electricity is a whole-body effect and is already ticked in _hazards.
    // Fire only reaches the insides once the limb itself is cooked through.
    if (type === 'shock') return out;
    if (type === 'fire' && limb.health > limb.maxHealth * 0.3) return out;

    const organs = this.organsByLimb[name];
    const bones = this.bonesByLimb[name];
    if (!organs && !bones) return out;

    const path = this._localSegment(limb, info, type);
    const hits = [];

    if (path) {
      if (bones) {
        for (const b of bones) {
          if (b.broken) continue;
          const t = rayBoneShape(_p0, _dl, path.len, b.def);
          if (t >= 0) hits.push({ t, bone: b });
        }
      }
      if (organs) {
        for (const o of organs) {
          if (o.spilled) continue;
          const t = raySphere(_p0[0], _p0[1], _p0[2], _dl[0], _dl[1], _dl[2], o.def.pos, o.def.radius, path.len);
          if (t >= 0) hits.push({ t, organ: o });
        }
      }
      hits.sort((a, b) => a.t - b.t);
    } else {
      // No geometry information (melee swing, blast wave, crush).  Resolve by
      // region instead: whether a structure is reached is proportional to how
      // much of the limb's cross-section it occupies and to how hard the hit
      // was relative to the limb.  A light knock never reaches bone, which is
      // what keeps ordinary walking/landing contacts from snapping femurs.
      const cross = limbCrossSection(limb);
      const severity = clamp(amount / Math.max(6, limb.maxHealth * 0.55), 0, 1);
      const deep = severity * (type === 'explosion' ? 1 : type === 'sharp' ? 0.8
        : type === 'blunt' ? 0.35 : type === 'fire' ? 0.25 : 0.6);
      const reachesBone = amount > limb.maxHealth * 0.22;
      if (bones && reachesBone) {
        for (const b of bones) {
          if (b.broken) continue;
          const bs = b.def.shape;
          const area = bs.type === 'capsule' ? Math.PI * bs.radius * bs.radius * 1.6
            : bs.type === 'sphere' ? Math.PI * bs.radius * bs.radius
              : (bs.size[0] * bs.size[2]);
          if (Math.random() < clamp(area / cross, 0.05, 0.9) * (0.4 + 0.6 * severity)) {
            hits.push({ t: rnd(0, 1), bone: b, blunt: true });
          }
        }
      }
      if (organs) {
        for (const o of organs) {
          if (o.spilled) continue;
          const area = Math.PI * o.def.radius * o.def.radius;
          if (Math.random() < clamp(area / cross, 0, 0.85) * deep) hits.push({ t: rnd(0, 1), organ: o });
        }
      }
      hits.sort((a, b) => a.t - b.t);
    }

    if (!hits.length) return out;

    // Walk the path.  Each structure takes a bite out of the remaining damage.
    let remaining = amount;
    const boneMul = type === 'blunt' ? 0.70 : type === 'explosion' ? 0.60 : 0.75;
    for (const h of hits) {
      if (remaining < 0.6) break;
      if (h.bone) {
        const d = remaining * boneMul;
        this._damageBone(h.bone, d, limb, info);
        if (h.bone.broken) out.bones.push(h.bone.def.id);
        remaining -= d * 0.55;
        out.absorbed += d * 0.55;
      } else {
        const d = remaining * 0.8;
        const res = this._damageOrgan(h.organ, d, limb, info);
        if (res) out.organs.push(res);
        remaining -= d * 0.3;
        out.absorbed += d * 0.3;
      }
    }
    if (out.organs.length) this.lastHit = out.organs[out.organs.length - 1];
    this._refreshActive();
    return out;
  }

  // Build the bullet's path through the limb, in limb-local space.
  // Writes into the module scratch `_p0` / `_dl`; returns {len} or null.
  _localSegment(limb, info, type) {
    const point = info.point, dir = info.dir || info.direction;
    if (!point || !dir) return null;
    if (!Number.isFinite(point.x) || !Number.isFinite(dir.x)) return null;
    const dl = Math.hypot(dir.x, dir.y, dir.z);
    if (dl < 1e-6) return null;

    const t = limb.rb.translation(), rq = limb.rb.rotation();
    _q.set(rq.x, rq.y, rq.z, rq.w).conjugate();
    _v.set(point.x - t.x, point.y - t.y, point.z - t.z).applyQuaternion(_q);
    _v2.set(dir.x / dl, dir.y / dl, dir.z / dl).applyQuaternion(_q);

    // penetration depth in tissue
    let pen = ANATOMY_CFG.basePenetration;
    if (Number.isFinite(info.energy) && info.energy > 0) pen = clamp(info.energy / 1400, 0.07, 0.95);
    if (info.penetrated) pen = Math.max(pen, 0.55);
    if (type === 'sharp') pen = Math.min(pen, 0.32);
    if (type === 'explosion') pen = Math.min(pen, 0.22);
    if (type === 'laser') pen = Math.max(pen, 0.5);

    // start a little before the surface so a graze still registers
    const back = 0.045;
    _p0[0] = _v.x - _v2.x * back; _p0[1] = _v.y - _v2.y * back; _p0[2] = _v.z - _v2.z * back;
    _dl[0] = _v2.x; _dl[1] = _v2.y; _dl[2] = _v2.z;
    return { len: pen + back };
  }

  // ── bones ──────────────────────────────────────────────────────────────────
  _damageBone(st, dmg, limb, info) {
    if (st.broken || !(dmg > 0)) return;
    st.health -= dmg;
    const r = this.ragdoll;
    r.pain = Math.min(1, r.pain + dmg * 0.006);
    if (st.health > 0) return;
    this.breakBone(st, limb, info);
  }

  /** Fracture a bone. Public so tools/debug can snap a specific bone. */
  breakBone(st, limb, info = {}) {
    if (!st || st.broken) return false;
    st.broken = true;
    st.health = 0;
    this.brokenBones.add(st.def.id);
    const r = this.ragdoll;

    const at = limb && !limb.removed ? (info.point || limb.position) : r.position;
    Game.audio?.play?.('bone', { position: at, volume: 0.85 });
    Game.fx?.debris?.(at, 'bone', 4);
    r.pain = Math.min(1, r.pain + 0.55);
    r.stunned = Math.max(r.stunned, 0.35);
    r.scream?.(0.8);

    // a shattered ribcage tears the lungs it was protecting
    if (st.def.tag === 'ribs') {
      for (const o of this.organsByLimb.chest || []) {
        if (o.def.type === 'lung') this._damageOrgan(o, o.def.health * 0.12, limb, info);
      }
    }
    // a broken vertebra cuts the cord inside it
    if (st.def.spine) {
      const cord = this.organs.find((o) => o.def.type === 'spine' && o.def.level === st.def.spine);
      if (cord && !cord.destroyed) this._damageOrgan(cord, cord.def.health * 1.2, limb, info);
      this.setParalysis(st.def.spine);
    }

    if (st.def.structural) {
      this.brokenLimbs.add(st.limb);
      this._releaseLimb(st.limb);
    }
    this._refreshStructure();
    if (this._xrayOn) this._markBoneBroken(st);
    return true;
  }

  // Let the joints around a broken limb go slack so it flops.
  _releaseLimb(limbName) {
    const r = this.ragdoll;
    if (!r.jointOf) return;
    const recs = [];
    const own = r.jointOf[limbName];
    if (own) recs.push(own);
    for (const c of (r.childrenOf?.[limbName] || [])) { const j = r.jointOf[c]; if (j) recs.push(j); }
    for (const rec of recs) {
      rec.disabled = true;
      if (!rec.joint) continue;
      try {
        if (rec.motorized) rec.joint.configureMotorPosition(rec.motor[0], 0, 0.02 * (r.refTorque || 1));
      } catch (e) { rec.motorized = false; }
      try { rec.joint.setLimits?.(-2.7, 2.7); } catch (e) { /* not a hinge */ }
    }
    const limb = r.byName?.[limbName];
    if (limb && limb.userData) limb.userData.limbDisabled = true;
    r._tone = undefined;   // force the motor tone pass to re-run
  }

  /** Cut the cord at `level` ('neck' | 'chest' | 'abdomen'). */
  setParalysis(level) {
    if (!PARALYSIS_LIMBS[level]) return;
    if (this.paralysis && PARALYSIS_RANK[this.paralysis] >= PARALYSIS_RANK[level]) return;
    this.paralysis = level;
    const r = this.ragdoll;
    r.pain = 1;
    r.stunned = Math.max(r.stunned, 1.2);
    r.scream?.(1);
    Game.toast?.(`${r.name}: spinal cord severed (${level})`);
    for (const n of PARALYSIS_LIMBS[level]) this._releaseLimb(n);
    this._refreshStructure();
  }

  _refreshStructure() {
    const dis = this.disabledLimbs;
    dis.clear();
    for (const n of this.brokenLimbs) dis.add(n);
    if (this.paralysis) for (const n of PARALYSIS_LIMBS[this.paralysis]) dis.add(n);
    let ok = !this.paralysis;
    if (ok) for (const n of LEG_LIMBS) if (dis.has(n)) { ok = false; break; }
    this.legsOk = ok;
    this.ragdoll.legsOk = ok;
    this.ragdoll.paralysis = this.paralysis;
  }

  // ── organs ─────────────────────────────────────────────────────────────────
  _damageOrgan(st, dmg, limb, info = {}) {
    if (!st || st.spilled || !(dmg > 0)) return null;
    const def = st.def;
    const r = this.ragdoll;
    const before = st.frac;
    st.damage += dmg;
    st.frac = clamp(st.damage / def.health, 0, 1);
    const gained = st.frac - before;
    if (gained <= 0) return null;
    const wasDestroyed = st.destroyed;
    st.destroyed = st.frac >= 1;

    const pt = info.point || (limb && !limb.removed ? limb.position : r.position);
    r.pain = Math.min(1, r.pain + gained * 0.9);

    switch (def.type) {
      case 'brain': {
        r.consciousness = 0;
        if (st.frac >= 0.5) {
          r.knockout?.(9999);
          r.die?.('brain destroyed');
        } else {
          r.stunned = Math.max(r.stunned, 4);
        }
        break;
      }
      case 'heart': {
        if (st.frac >= 0.4 && !this.cardiac) {
          this.cardiac = true;
          this.cardiacT = 0;
          this.internalBleed += 0.50;
          Game.fx?.blood?.(pt, new THREE.Vector3(0, 1, 0), 26);
        } else {
          this.internalBleed += gained * 0.22;
        }
        break;
      }
      case 'lung': {
        // A punctured lung kills by suffocation, not by blood loss — keep the
        // haemothorax small so hypoxia is clearly what is draining the body.
        this.lungFunction = Math.max(0, this.lungFunction - gained * 0.5);
        this.internalBleed += gained * 0.012;
        break;
      }
      case 'artery': {
        this.arterialBleed += gained * (def.bleed || 0.1);
        this._arterialSpray(limb, pt, def);
        break;
      }
      case 'spine': {
        if (st.frac >= 0.6) this.setParalysis(def.level);
        else { r.stunned = Math.max(r.stunned, 1.0); r.pain = 1; }
        break;
      }
      case 'stomach':
      case 'intestines': {
        this.internalBleed += gained * (def.bleed || 0.03);
        if (st.frac >= 0.7 && !st.spilled) this._spillOne(st, limb, pt, true);
        break;
      }
      default: {   // liver, kidney
        this.internalBleed += gained * (def.bleed || 0.03);
        break;
      }
    }

    if (!wasDestroyed && st.destroyed) {
      Game.toast?.(`${r.name}: ${def.name.toLowerCase()} destroyed`);
    }
    this._refreshActive();
    return { id: def.id, type: def.type, name: def.name, frac: st.frac, destroyed: st.destroyed };
  }

  _arterialSpray(limb, pt, def) {
    if (!limb || limb.removed) return;
    const dirv = _v2.set(rnd(-0.5, 0.5), rnd(0.5, 1), rnd(-0.5, 0.5)).normalize();
    Game.fx?.blood?.(pt.clone ? pt.clone() : pt, dirv.clone(), 26);
    // gore.js keeps the wound alive; flag it as arterial so it pulses
    const bleedFn = this.ragdoll._bleedHook;
    if (bleedFn) bleedFn(limb, 26, pt, { arterial: true, rate: 2.6 });
  }

  // ── spilling ───────────────────────────────────────────────────────────────
  _organWorld(st, limb, out) {
    const d = st.def.pos;
    if (limb && !limb.removed) {
      const t = limb.rb.translation(), rq = limb.rb.rotation();
      _q.set(rq.x, rq.y, rq.z, rq.w);
      out.set(d[0], d[1], d[2]).applyQuaternion(_q);
      return out.set(t.x + out.x, t.y + out.y, t.z + out.z);
    }
    return out.copy(this.ragdoll.position);
  }

  _spillOne(st, limb, point, burst) {
    if (st.spilled) return null;
    st.spilled = true;
    st.destroyed = true;
    st.damage = Math.max(st.damage, st.def.health);
    st.frac = 1;
    const type = ORGAN_TYPES[st.def.type] || ORGAN_TYPES.liver;
    if (!type.spill) return null;

    const p = this._organWorld(st, limb, new THREE.Vector3());
    const vel = limb && !limb.removed ? limb.rb.linvel() : { x: 0, y: 0, z: 0 };
    const dir = new THREE.Vector3(rnd(-1, 1), rnd(-0.1, 1), rnd(-1, 1)).normalize();
    const speed = burst ? rnd(1.4, 3.4) : rnd(0.4, 1.6);
    let ent = null;
    try {
      ent = Game.createEntity({
        shape: { type: 'sphere', radius: Math.max(0.024, st.def.radius * 0.82) },
        position: { x: p.x + dir.x * 0.03, y: p.y + dir.y * 0.03, z: p.z + dir.z * 0.03 },
        linvel: { x: vel.x * 0.5 + dir.x * speed, y: vel.y * 0.5 + dir.y * speed + 0.8, z: vel.z * 0.5 + dir.z * speed },
        angvel: { x: rnd(-6, 6), y: rnd(-6, 6), z: rnd(-6, 6) },
        material: 'flesh',
        kind: 'debris',
        name: st.def.name,
        tint: type.color,
        health: 5,
        density: 1.02,
        linearDamping: 0.45,
        angularDamping: 0.8,
        tags: ['gore', 'organ'],
      });
    } catch (e) { /* world full */ }
    if (ent) {
      ent.userData.organ = st.def.id;
      pushDebris(ent);
    }
    Game.fx?.blood?.(p, new THREE.Vector3(0, 1, 0), 18);
    Game.fx?.bloodPool?.(p);
    if (this._xrayOn) this._hideOrganMesh(st);
    this.internalBleed += (st.def.bleed || 0.02) * 1.4;
    this._refreshActive();
    return ent;
  }

  /** Spill everything a limb was carrying — organs AND bones. Used when a limb is gibbed. */
  spillFrom(limb, point) {
    if (!limb) return;
    const name = limb.userData?.limbName;
    if (!name) return;
    for (const st of this.organsByLimb[name] || []) {
      if (!st.spilled) this._spillOne(st, limb, point, true);
    }
    for (const st of this.bonesByLimb[name] || []) {
      this._spawnBoneFragment(st, limb, point);
      if (!st.broken) this.breakBone(st, limb, { point });
    }
    this._refreshActive();
  }

  _spawnBoneFragment(st, limb, point) {
    const def = st.def;
    const p = new THREE.Vector3();
    if (limb && !limb.removed) {
      const t = limb.rb.translation(), rq = limb.rb.rotation();
      _q.set(rq.x, rq.y, rq.z, rq.w);
      p.set(def.pos[0], def.pos[1], def.pos[2]).applyQuaternion(_q);
      p.set(t.x + p.x, t.y + p.y, t.z + p.z);
    } else if (point) p.copy(point);

    let shape = def.shape;
    if (shape.type === 'ribcage') shape = { type: 'box', size: [shape.size[0] * 0.5, 0.02, shape.size[2] * 0.28] };
    else if (shape.type === 'capsule') shape = { type: 'capsule', radius: shape.radius, halfHeight: shape.halfHeight * 0.55 };
    else if (shape.type === 'box') shape = { type: 'box', size: [def.shape.size[0] * 0.7, def.shape.size[1] * 0.7, def.shape.size[2] * 0.7] };
    else if (shape.type === 'sphere') shape = { type: 'sphere', radius: def.shape.radius * 0.72 };

    const dir = new THREE.Vector3(rnd(-1, 1), rnd(0, 1), rnd(-1, 1)).normalize();
    const speed = rnd(1.2, 3.6);
    let ent = null;
    try {
      ent = Game.createEntity({
        shape,
        position: { x: p.x, y: p.y, z: p.z },
        linvel: { x: dir.x * speed, y: dir.y * speed + 1, z: dir.z * speed },
        angvel: { x: rnd(-9, 9), y: rnd(-9, 9), z: rnd(-9, 9) },
        material: 'bone',
        kind: 'debris',
        name: def.name,
        health: 12,
        linearDamping: 0.1,
        angularDamping: 0.4,
        tags: ['gore', 'bone'],
      });
    } catch (e) { /* skip */ }
    if (ent) { ent.userData.bone = def.id; pushDebris(ent); }
    return ent;
  }

  // ── exposed bone at a stump ────────────────────────────────────────────────
  /**
   * Stick a jagged bone end out of a cut.  `local` is the joint anchor in the
   * limb's local frame (i.e. exactly where the cut is).
   */
  exposeBone(limb, local) {
    if (!limb || limb.removed || !limb.object3d || !local) return null;
    const name = limb.userData?.limbName;
    const boneId = STUMP_BONE[name];
    const bones = this.bonesByLimb[name];
    let def = null;
    if (bones) def = (bones.find((b) => b.def.id === boneId) || bones[0])?.def;
    const r = def && def.shape.type === 'capsule' ? def.shape.radius
      : def && def.shape.type === 'box' ? Math.min(def.shape.size[0], def.shape.size[2]) * 0.45
        : def && def.shape.type === 'sphere' ? def.shape.radius * 0.35 : 0.018;

    const grp = new THREE.Group();
    const shaftGeo = shapeGeometry({ type: 'capsule', radius: r, halfHeight: 0.038 }, `stump:${r.toFixed(4)}`);
    const shaft = new THREE.Mesh(shaftGeo, boneMaterial());
    grp.add(shaft);
    // splinters — a snapped bone end, not a clean cut
    const splGeo = shapeGeometry({ type: 'box', size: [r * 0.55, 0.040, r * 0.55] }, `splinter:${r.toFixed(4)}`);
    for (let i = 0; i < 3; i++) {
      const s = new THREE.Mesh(splGeo, boneMaterial());
      const a = (i / 3) * Math.PI * 2 + rnd(-0.4, 0.4);
      s.position.set(Math.cos(a) * r * 0.65, 0.040, Math.sin(a) * r * 0.65);
      s.rotation.set(rnd(-0.35, 0.35), a, rnd(-0.35, 0.35));
      grp.add(s);
    }

    // orient the stub along the anchor direction (the cut normal)
    const len = Math.hypot(local[0], local[1], local[2]) || 1;
    const ax = new THREE.Vector3(local[0] / len, local[1] / len, local[2] / len);
    grp.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), ax);
    grp.position.set(local[0] * 1.02, local[1] * 1.02, local[2] * 1.02);
    grp.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    grp.userData.exposedBone = true;
    limb.object3d.add(grp);
    limb.userData.boneExposed = true;
    return grp;
  }

  // ── per-frame physiology ───────────────────────────────────────────────────
  _refreshActive() {
    this.active = !!(this.cardiac || this.lungFunction < 1 - LUNG_RESERVE
      || this.internalBleed > 0 || this.arterialBleed > 0);
    this.suppressRecovery = this.active;
  }

  tick(dt) {
    if (!this.active || !(dt > 0)) return;
    const r = this.ragdoll;
    if (r.removed) return;

    const bleed = this.internalBleed + this.arterialBleed;
    if (bleed > 0) {
      r.bloodLevel = Math.max(0, r.bloodLevel - bleed * dt);
      // arteries clot far more slowly than a normal wound, but they do slow
      this.arterialBleed *= Math.exp(-dt * 0.02);
      this.internalBleed *= Math.exp(-dt * 0.012);
      if (this.arterialBleed < 0.002) this.arterialBleed = 0;
      if (this.internalBleed < 0.002) this.internalBleed = 0;
    }

    if (!r.alive) { this._refreshActive(); return; }

    // ── cardiac arrest: out cold in under a second, dead in ~1.5 s ──
    if (this.cardiac) {
      this.cardiacT += dt;
      r.consciousness = Math.max(0, r.consciousness - dt * 1.6);
      r.pain = 1;
      if (this.cardiacT > 1.5) { r.die('heart destroyed'); return; }
    }

    // ── hypoxia: one lung ≈ 40 s to unconsciousness, both ≈ 18 s ──
    // LUNG_RESERVE is the bruising a body simply compensates for; below that,
    // oxygen debt builds and consciousness runs out.
    if (this.lungFunction < 1 - LUNG_RESERVE) {
      const deficit = ((1 - this.lungFunction) - LUNG_RESERVE) / (1 - LUNG_RESERVE);
      r.consciousness = Math.max(0, r.consciousness - dt * deficit * 0.055);
      this._coughT -= dt;
      if (this._coughT <= 0) {
        this._coughT = rnd(1.6, 3.4) / Math.max(0.35, deficit);
        this._coughBlood(deficit);
      }
      if (r.consciousness <= 0.001) {
        this.asphyxT += dt;
        if (this.asphyxT > 5) { r.die('asphyxiated'); return; }
      } else this.asphyxT = 0;
    }

    this._refreshActive();
  }

  _coughBlood(deficit) {
    const r = this.ragdoll;
    const head = r.limb?.('head');
    if (!head || head.removed) return;
    const t = head.rb.translation(), rq = head.rb.rotation();
    _q.set(rq.x, rq.y, rq.z, rq.w);
    _v.set(0, -0.045, -0.115).applyQuaternion(_q);
    _v.set(t.x + _v.x, t.y + _v.y, t.z + _v.z);
    _v2.set(0, -0.2, -1).applyQuaternion(_q).normalize();
    Game.fx?.blood?.(_v.clone(), _v2.clone(), Math.round(4 + deficit * 10));
    if (r.consciousness > 0.05) Game.audio?.play?.('flesh', { position: _v.clone(), volume: 0.35 });
  }

  // ── X-ray ──────────────────────────────────────────────────────────────────
  _buildXray() {
    if (this._xrayBuilt) return;
    this._xrayBuilt = true;
    const r = this.ragdoll;
    this._xrayNodes = [];
    for (const limbName of Object.keys(this.bonesByLimb)) {
      const limb = r.byName?.[limbName];
      if (!limb || limb.removed || !limb.object3d) continue;
      const grp = new THREE.Group();
      grp.userData.anatomyXray = true;
      // bones first, organs on top: with depthTest off, draw order is what
      // decides visibility, and we want both readable at once.
      for (const st of this.bonesByLimb[limbName]) {
        const node = boneMesh(st.def, true);
        node.renderOrder = 20;
        node.traverse?.((o) => { o.renderOrder = 20; });
        st.mesh = node;
        if (st.broken) node.rotation.z += 0.28;
        grp.add(node);
      }
      for (const st of this.organsByLimb[limbName] || []) {
        const m = organMesh(st.def);
        m.renderOrder = 22;
        st.mesh = m;
        if (st.spilled) m.visible = false;
        grp.add(m);
      }
      limb.object3d.add(grp);
      this._xrayNodes.push(grp);
    }
  }

  applyXray(on) {
    const r = this.ragdoll;
    if (on) {
      this._buildXray();
      if (this._xrayNodes) for (const g of this._xrayNodes) g.visible = true;
      if (!this._skinSaved) {
        this._skinSaved = [];
        for (const l of r.limbs) {
          const tt = l.userData?.tintTargets;
          if (!tt) continue;
          for (const m of tt) {
            this._skinSaved.push({ m, transparent: m.transparent, opacity: m.opacity, depthWrite: m.depthWrite });
            m.transparent = true;
            m.opacity = ANATOMY_CFG.xraySkinOpacity;
            m.depthWrite = false;
            m.needsUpdate = true;
          }
        }
      }
    } else {
      if (this._xrayNodes) for (const g of this._xrayNodes) g.visible = false;
      if (this._skinSaved) {
        for (const s of this._skinSaved) {
          s.m.transparent = s.transparent; s.m.opacity = s.opacity;
          s.m.depthWrite = s.depthWrite; s.m.needsUpdate = true;
        }
        this._skinSaved = null;
      }
    }
    this._xrayOn = !!on;
  }

  _markBoneBroken(st) { if (st.mesh) st.mesh.rotation.z += 0.28; }
  _hideOrganMesh(st) { if (st.mesh) st.mesh.visible = false; }

  dispose() {
    this.applyXray(false);
    this._xrayNodes = null;
    this._xrayBuilt = false;
    for (const b of this.bones) b.mesh = null;
    for (const o of this.organs) o.mesh = null;
  }
}

// Approximate cross-sectional area of a limb, used by the probabilistic path.
function limbCrossSection(limb) {
  const s = limb.shape;
  if (!s) return 0.02;
  if (s.type === 'sphere') return Math.PI * s.radius * s.radius;
  if (s.type === 'capsule') return Math.PI * s.radius * s.radius * 1.4;
  if (s.type === 'box') return s.size[0] * s.size[2] * 1.6;
  return 0.02;
}

// ── module API ───────────────────────────────────────────────────────────────
export function setXray(on) {
  XRAY = !!on;
  for (const r of Game.ragdolls) {
    try { r.anatomy?.applyXray(XRAY); } catch (e) { console.warn('[anatomy] xray', e); }
  }
  return XRAY;
}
export function toggleXray() { return setXray(!XRAY); }
export function isXray() { return XRAY; }

export function anatomyOf(ragdoll) { return ragdoll && ragdoll.anatomy ? ragdoll.anatomy : null; }

export function anatomyStats() {
  return { debris: debris.length, xray: XRAY, organs: ORGANS.length, boneDefs: Object.values(BONES).reduce((a, b) => a + b.length, 0) };
}

export const AnatomyAPI = {
  ORGANS, BONES, ORGAN_TYPES, PARALYSIS_LIMBS, CFG: ANATOMY_CFG,
  Anatomy,
  setXray, toggleXray, isXray,
  get xray() { return XRAY; },
  of: anatomyOf,
  report(ragdoll) { return ragdoll?.anatomy ? ragdoll.anatomy.report() : null; },
  organsIn(limbName) { return ORGANS_BY_LIMB[limbName] || []; },
  bonesIn(limbName) { return BONES[limbName] || []; },
  update: updateAnatomyDebris,
  stats: anatomyStats,
  clearDebris: clearAnatomyDebris,
  /** Debug helper: break a named bone on a ragdoll. */
  breakBone(ragdoll, boneId) {
    const a = ragdoll?.anatomy; if (!a) return false;
    const st = a.bone(boneId); if (!st) return false;
    return a.breakBone(st, ragdoll.byName?.[st.limb] || null, {});
  },
  /** Debug helper: destroy a named organ on a ragdoll. */
  destroyOrgan(ragdoll, organId) {
    const a = ragdoll?.anatomy; if (!a) return false;
    const st = a.organ(organId); if (!st) return false;
    a._damageOrgan(st, st.def.health * 1.5, ragdoll.byName?.[st.def.limb] || null, {});
    return true;
  },
};

// Self-register so anatomy works even before main.js is updated. main.js should
// still do `Game.anatomy = AnatomyAPI` explicitly (see README of this module).
if (!Game.anatomy) Game.anatomy = AnatomyAPI;

export default AnatomyAPI;
