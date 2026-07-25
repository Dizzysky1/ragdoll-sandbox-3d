// Interaction tools: everything the left mouse button does in the sandbox.
// Right / middle mouse belong to the camera — we never swallow those.
import * as THREE from 'three';
import { Game } from './game.js';
import {
  raycast, entitiesInSphere, entities, onEntityRemoved,
  fixedJoint, sphericalJoint, removeJoint, CFG,
} from './physics.js';
import { ITEMS, spawnItem } from './items/index.js';

// ── constants ────────────────────────────────────────────────────────────────
const ACCENT = 0xff9f2e;
const MAX_DIST = 800;

export const PAINT_PALETTE = [
  0xffffff, 0xff4d3d, 0xff9f2e, 0xffe14d, 0x5ad46a,
  0x3aa8ff, 0x9b6bff, 0xff6bc1, 0x8d949c, 0x1b1c20,
];

// ── module state ─────────────────────────────────────────────────────────────
let canvasEl = null;
const keys = new Set();
const mouse = { x: 0, y: 0, px: 0, py: 0 };
let overUI = false;
let pointerDown = false;

const _rc = new THREE.Raycaster();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();

// ── helpers ──────────────────────────────────────────────────────────────────
export function screenRay(clientX, clientY) {
  const cam = Game.camera;
  const el = canvasEl || Game.renderer?.domElement || document.getElementById('view');
  const origin = new THREE.Vector3();
  const dir = new THREE.Vector3(0, 0, -1);
  if (!cam || !el) return { origin, dir };
  const rect = el.getBoundingClientRect();
  const w = rect.width || el.clientWidth || 1;
  const h = rect.height || el.clientHeight || 1;
  const ndcX = ((clientX - rect.left) / w) * 2 - 1;
  const ndcY = -((clientY - rect.top) / h) * 2 + 1;
  _rc.setFromCamera({ x: ndcX, y: ndcY }, cam);
  origin.copy(_rc.ray.origin);
  dir.copy(_rc.ray.direction).normalize();
  return { origin, dir };
}

function pick(ray, exclude = null, maxDist = MAX_DIST) {
  if (!ray) return null;
  try { return raycast(ray.origin, ray.dir, maxDist, exclude); } catch (err) { return null; }
}

// point in the world when nothing was hit: ground plane, else fixed distance
function fallbackPoint(ray, dist) {
  if (ray.dir.y < -0.0015) {
    const t = -ray.origin.y / ray.dir.y;
    if (t > 0.3 && t < dist * 3) return ray.origin.clone().addScaledVector(ray.dir, t);
  }
  return ray.origin.clone().addScaledVector(ray.dir, dist);
}

function cameraForward(out) {
  const cam = Game.camera;
  if (!cam) return out.set(0, 0, -1);
  return cam.getWorldDirection(out).normalize();
}

function isGrabbable(e) {
  return !!(e && e.rb && !e.rb.isFixed());
}

// the ground / level geometry is not a selectable or deletable prop
function isWorld(e) { return !!e && (e.kind === 'static' || e.name === 'Ground'); }

// ui.js registers its hooks here — main.js reassigns Game.ui after initUI(), so we
// keep our own reference instead of relying on that object staying put.
const uiHooks = {};
export function registerUI(hooks) { Object.assign(uiHooks, hooks || {}); }

function toast(msg) {
  if (uiHooks.toast) uiHooks.toast(msg);
  else Game.ui?.toast?.(msg);
}

function limbOwner(e) {
  const o = e && e.owner;
  if (!o) return null;
  if (Array.isArray(o.limbs) || typeof o.remove === 'function') return o;
  return null;
}

function removeWhole(e) {
  if (!e || e.removed) return;
  const owner = limbOwner(e);
  if (owner) {
    const limbs = Array.isArray(owner.limbs) ? [...owner.limbs] : [];
    try { owner.remove?.(); } catch (err) { /* fall through to limb sweep */ }
    for (const l of limbs) if (l && !l.removed) Game.remove(l);
    const i = Game.ragdolls ? Game.ragdolls.indexOf(owner) : -1;
    if (i >= 0) Game.ragdolls.splice(i, 1);
    Game.audio?.play?.('delete');
    return;
  }
  Game.remove(e);
  Game.audio?.play?.('delete');
}

export function duplicate(e) {
  if (!e || e.removed) return null;
  const p = e.position;
  p.y += 0.5;
  p.x += 0.4;
  if (e.spawnKey && ITEMS && ITEMS[e.spawnKey]) {
    try {
      const made = spawnItem(e.spawnKey, { x: p.x, y: p.y, z: p.z });
      Game.audio?.play?.('spawn');
      return made;
    } catch (err) { /* fall back to raw clone */ }
  }
  if (!e.shape) return null;
  const r = e.rb.rotation();
  const made = Game.createEntity({
    shape: e.shape,
    position: { x: p.x, y: p.y, z: p.z },
    quaternion: { x: r.x, y: r.y, z: r.z, w: r.w },
    material: e.materialKey,
    name: e.name,
    kind: e.kind,
    type: e.rb.isFixed() ? 'fixed' : 'dynamic',
  });
  Game.audio?.play?.('spawn');
  return made;
}

// ── shared scene gizmos (created lazily, owned by tools.js) ──────────────────
let gizmoRoot = null;
let marker = null, markerRing = null, markerGhost = null, markerStem = null;
let selBox = null;
let previewLine = null;

function ensureGizmos() {
  if (!Game.scene) return false;
  if (gizmoRoot && gizmoRoot.parent === Game.scene) return true;
  if (!gizmoRoot) {
    gizmoRoot = new THREE.Group();
    gizmoRoot.name = 'tool-gizmos';
    gizmoRoot.matrixAutoUpdate = true;

    const lineMat = () => new THREE.MeshBasicMaterial({
      color: ACCENT, transparent: true, opacity: 0.9, depthTest: false, toneMapped: false,
    });

    marker = new THREE.Group();
    markerRing = new THREE.Mesh(new THREE.TorusGeometry(0.55, 0.035, 8, 40), lineMat());
    markerRing.rotation.x = -Math.PI / 2;
    markerGhost = new THREE.Mesh(
      new THREE.BoxGeometry(0.55, 0.55, 0.55),
      new THREE.MeshBasicMaterial({
        color: ACCENT, transparent: true, opacity: 0.22, depthTest: false,
        wireframe: false, toneMapped: false,
      }));
    markerGhost.position.y = 0.42;
    markerStem = new THREE.Mesh(new THREE.CylinderGeometry(0.012, 0.012, 1.2, 6), lineMat());
    markerStem.position.y = 0.6;
    marker.add(markerRing, markerGhost, markerStem);
    marker.visible = false;
    marker.renderOrder = 998;
    marker.traverse((o) => { o.renderOrder = 998; o.frustumCulled = false; });

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
    previewLine = new THREE.Line(g, new THREE.LineBasicMaterial({
      color: ACCENT, transparent: true, opacity: 0.95, depthTest: false, toneMapped: false,
    }));
    previewLine.visible = false;
    previewLine.frustumCulled = false;
    previewLine.renderOrder = 999;

    gizmoRoot.add(marker, previewLine);
  }
  Game.scene.add(gizmoRoot);
  return true;
}

function setPreviewLine(a, b) {
  if (!ensureGizmos()) return;
  const p = previewLine.geometry.attributes.position;
  p.setXYZ(0, a.x, a.y, a.z);
  p.setXYZ(1, b.x, b.y, b.z);
  p.needsUpdate = true;
  previewLine.geometry.computeBoundingSphere();
  previewLine.visible = true;
}
function hidePreviewLine() { if (previewLine) previewLine.visible = false; }

function updateSelectionBox() {
  const sel = Tools.selection;
  if (!ensureGizmos()) return;
  if (!sel || sel.removed || !sel.object3d) {
    if (selBox) selBox.visible = false;
    return;
  }
  if (!selBox) {
    selBox = new THREE.BoxHelper(sel.object3d, ACCENT);
    selBox.material.depthTest = false;
    selBox.material.transparent = true;
    selBox.material.toneMapped = false;
    selBox.renderOrder = 999;
    selBox.frustumCulled = false;
    gizmoRoot.add(selBox);
  }
  selBox.visible = true;
  try { selBox.setFromObject(sel.object3d); } catch (err) { selBox.visible = false; }
}

// ── joint bookkeeping ────────────────────────────────────────────────────────
function registerJoint(rec) { Tools.joints.push(rec); return rec; }

function destroyJointRecord(rec) {
  for (const j of rec.joints) removeJoint(j);
  rec.joints.length = 0;
  for (const s of rec.segments) if (s && !s.removed) Game.remove(s);
  rec.segments.length = 0;
  rec.dead = true;
}

function pruneJoints() {
  for (let i = Tools.joints.length - 1; i >= 0; i--) {
    const rec = Tools.joints[i];
    const gone = rec.dead || !rec.a || !rec.b || rec.a.removed || rec.b.removed ||
      rec.segments.some((s) => s && s.removed);
    if (gone) {
      if (!rec.dead) destroyJointRecord(rec);
      Tools.joints.splice(i, 1);
    }
  }
}

function jointsTouching(e) {
  return Tools.joints.filter((r) => r.a === e || r.b === e || r.segments.includes(e));
}

// closest distance between a ray and a segment
function raySegmentDistance(ray, a, b) {
  const u = _v1.copy(ray.dir);
  const v = _v2.copy(b).sub(a);
  const w0 = _v3.copy(ray.origin).sub(a);
  const A = u.dot(u), B = u.dot(v), C = v.dot(v), D = u.dot(w0), E = v.dot(w0);
  const denom = A * C - B * B;
  let s, t;
  if (Math.abs(denom) < 1e-6) { s = 0; t = C > 1e-6 ? E / C : 0; }
  else { s = (B * E - C * D) / denom; t = (A * E - B * D) / denom; }
  s = Math.max(0, s);
  t = Math.min(1, Math.max(0, t));
  const pa = new THREE.Vector3().copy(ray.origin).addScaledVector(ray.dir, s);
  const pb = new THREE.Vector3().copy(a).addScaledVector(new THREE.Vector3().copy(b).sub(a), t);
  return pa.distanceTo(pb);
}

function cutJointsAlong(ray) {
  let cut = 0;
  for (let i = Tools.joints.length - 1; i >= 0; i--) {
    const rec = Tools.joints[i];
    if (!rec.a || !rec.b || rec.a.removed || rec.b.removed) continue;
    const pa = rec.a.position, pb = rec.b.position;
    if (raySegmentDistance(ray, pa, pb) < 0.45) {
      destroyJointRecord(rec);
      Tools.joints.splice(i, 1);
      cut++;
    }
  }
  if (cut) { toast(`cut ${cut} link${cut > 1 ? 's' : ''}`); Game.audio?.play?.('click'); }
  return cut;
}

function localAnchor(e, worldPoint) {
  if (!e.object3d || !worldPoint) return [0, 0, 0];
  e.object3d.updateMatrixWorld(true);
  const l = e.object3d.worldToLocal(worldPoint.clone());
  return [l.x, l.y, l.z];
}

// ── held weapons: hold-and-aim mode ──────────────────────────────────────────
// A gun lying on the floor is a useless prop — it points wherever it fell. So a
// weapon picked up with the Grab tool *latches*: it keeps following the cursor
// after the mouse is released, steers its muzzle down the aim ray, and the left
// mouse button becomes the trigger.
//
//   LMB on a weapon ....... pick it up (hold mode). No shot is fired on pickup.
//   LMB while holding ..... FIRE. Hold it down for automatics, click for semi.
//   mouse move ............ reposition + aim (the gun rides the cursor ray)
//   wheel ................. push / pull the hold distance
//   R ..................... reload   (R still rotates a non-weapon prop)
//   Esc / switch tool ..... drop it back to being a normal prop
//
// Orientation is driven with angular-velocity steering under an acceleration
// cap, never by writing the rotation directly: the gun still collides, still
// gets shoved, and a recoil torque impulse visibly kicks the muzzle before the
// controller hauls it back on target.
const HOLD = {
  minY: 1.0,          // never let a held gun sag into the dirt
  minDist: 2.2, maxDist: 40,
  gain: 10,           // rad/s of correction per rad of angular error
  maxRate: 11,        // rad/s cap — stops it whipping round
  maxAccel: 90,       // rad/s² cap — the slack that lets recoil read
  deadzone: 0.004,    // rad (0.23°) — stop fighting once it is on target
  angDamp: 1.4,
};

const UP = new THREE.Vector3(0, 1, 0);
const ORIGIN = new THREE.Vector3(0, 0, 0);
const _m4 = new THREE.Matrix4();

const Weapon = {
  entity: null, w: null,
  dist: 5,
  triggerDown: false,
  recoil: 0,                       // 0..1, drives crosshair bloom
  hit: 0,                          // 0..1, hit-marker flash
  aimPoint: new THREE.Vector3(),
  aimDir: new THREE.Vector3(0, 0, -1),
  fixQ: new THREE.Quaternion(),    // local-forward → -Z correction
  lastAmmo: 0, lastCd: 0,
  aimEnt: null,                    // whatever the crosshair is over right now
  prevEnt: null, prevHp: 0,        // …and its health as of last frame
  probes: [],                      // pending hit confirmations for slow bullets
};

function weaponOf(e) {
  const w = e && !e.removed && e.userData ? e.userData.weapon : null;
  if (!w) return null;
  return (typeof w.fire === 'function' || typeof w.setTrigger === 'function') ? w : null;
}

function numAmmo(w) { return typeof w.ammo === 'number' ? w.ammo : Infinity; }

function muzzleLocal(w) {
  const m = w && w.muzzle;
  if (!m) return new THREE.Vector3(0, 0, -0.4);
  if (Array.isArray(m)) return new THREE.Vector3(m[0] || 0, m[1] || 0, m[2] || 0);
  return new THREE.Vector3(m.x || 0, m.y || 0, m.z || 0);
}

function muzzleWorld(e, w) {
  e.object3d.updateMatrixWorld(true);
  return e.object3d.localToWorld(muzzleLocal(w));
}

// The contract says local forward is -Z, but derive it from the muzzle offset
// anyway so a weapon built on another axis still aims correctly.
function forwardLocal(w) {
  const m = muzzleLocal(w);
  if (m.lengthSq() < 1e-6) return new THREE.Vector3(0, 0, -1);
  const ax = Math.abs(m.x), ay = Math.abs(m.y), az = Math.abs(m.z);
  if (az >= ax && az >= ay) return new THREE.Vector3(0, 0, Math.sign(m.z) || -1);
  if (ax >= ay) return new THREE.Vector3(Math.sign(m.x) || 1, 0, 0);
  return new THREE.Vector3(0, Math.sign(m.y) || 1, 0);
}

export function holdWeapon(e, dist) {
  const w = weaponOf(e);
  if (!w || !isGrabbable(e)) return false;
  if (Weapon.entity && Weapon.entity !== e) releaseWeapon(false);
  Weapon.entity = e;
  Weapon.w = w;
  Weapon.dist = THREE.MathUtils.clamp(dist || 5, HOLD.minDist, 12);
  Weapon.triggerDown = false;
  Weapon.recoil = 0;
  Weapon.hit = 0;
  Weapon.lastAmmo = numAmmo(w);
  Weapon.lastCd = w.cd || 0;
  Weapon.probes.length = 0;
  Weapon.aimEnt = null; Weapon.prevEnt = null; Weapon.prevHp = 0;
  Weapon.fixQ.setFromUnitVectors(forwardLocal(w), new THREE.Vector3(0, 0, -1));

  // Hang the gun from its centre of mass, not from its mesh origin. A gun is a
  // compound body (receiver + barrel + grip + stock) so the two are metres
  // apart in spirit — pulling on the origin leaks a constant torque that the
  // aim controller can only balance at a couple of degrees of permanent droop.
  grab.body = e;
  grab.local.set(0, 0, 0);
  try {
    const c = e.rb.worldCom ? e.rb.worldCom() : e.rb.translation();
    e.object3d.updateMatrixWorld(true);
    grab.local.copy(e.object3d.worldToLocal(new THREE.Vector3(c.x, c.y, c.z)));
  } catch (err) { grab.local.set(0, 0, 0); }
  grab.dist = Weapon.dist;
  grab.rotating = false;
  grab.oldAngDamp = e.rb.angularDamping?.() ?? 0.15;
  e.rb.setAngularDamping?.(HOLD.angDamp);
  if (e.frozen) e.setFrozen(false);
  e.rb.wakeUp();

  Tools.version++;
  Game.audio?.play?.('click');
  toast(`${e.name} up — LMB fire · R reload · Esc drop`);
  return true;
}

export function releaseWeapon(announce = true) {
  const e = Weapon.entity, w = Weapon.w;
  if (!e) return false;
  Weapon.entity = null;
  Weapon.w = null;
  Weapon.triggerDown = false;
  Weapon.probes.length = 0;
  Weapon.aimEnt = null; Weapon.prevEnt = null; Weapon.prevHp = 0;
  if (w) { try { w.setTrigger?.(false); } catch (err) { /* weapon module churn */ } }
  if (e && !e.removed) e.rb.setAngularDamping?.(grab.oldAngDamp ?? 0.15);
  if (grab.body === e) grab.body = null;
  hidePreviewLine();
  Tools.version++;
  if (announce && e) toast(`dropped ${e.name}`);
  return true;
}

/** LMB / Ctrl / Enter → weapon trigger. `alt` routes to altFire when present. */
export function setWeaponTrigger(on, alt) {
  const w = Weapon.w;
  if (!w) return false;
  Weapon.triggerDown = !!on;
  try {
    if (alt && w.altFire) { if (on) w.altFire(); }
    else if (w.setTrigger) w.setTrigger(!!on);
    else if (on && w.fire) w.fire();
  } catch (err) { console.error('[tools] weapon trigger', err); }
  Tools.version++;
  return true;
}

export function reloadHeldWeapon() {
  const e = Weapon.entity || (weaponOf(Tools.selection) ? Tools.selection : null);
  const w = weaponOf(e);
  if (!w) return false;
  if (typeof w.reload !== 'function') return false;
  if (w.reloading > 0) { toast('already reloading'); return false; }
  if (isFinite(numAmmo(w)) && numAmmo(w) >= w.maxAmmo) { toast('magazine full'); return false; }
  const ok = w.reload();
  if (ok !== false) { Game.audio?.play?.('click'); toast(`reloading ${e.name}`); }
  Tools.version++;
  return true;
}

/** The weapon a trigger press should act on: held first, then the selection. */
export function weaponTarget() {
  if (Weapon.entity && !Weapon.entity.removed) return Weapon.entity;
  const s = Tools.selection;
  return (s && !s.removed && weaponOf(s)) ? s : null;
}

// Steer the muzzle onto the cursor ray with capped angular acceleration.
function aimHeldWeapon(e, w, ray, step) {
  const muzzle = muzzleWorld(e, w);

  // what the cursor is actually pointing at — the gun is never a target
  const hit = pick(ray, e);
  const aimPoint = hit ? hit.point.clone() : fallbackPoint(ray, 60);
  const dir = aimPoint.clone().sub(muzzle);
  if (dir.lengthSq() < 0.25) dir.copy(ray.dir);
  else {
    dir.normalize();
    if (dir.dot(ray.dir) < 0.15) dir.copy(ray.dir);   // aim point is behind the muzzle
  }
  dir.normalize();
  Weapon.aimPoint.copy(aimPoint);
  Weapon.aimDir.copy(dir);
  Weapon.aimEnt = (hit && hit.entity && !isWorld(hit.entity)) ? hit.entity : null;

  // desired orientation: local forward down `dir`, roll levelled against world up
  _m4.lookAt(ORIGIN, dir, UP);
  const qWant = new THREE.Quaternion().setFromRotationMatrix(_m4).multiply(Weapon.fixQ);

  const r = e.rb.rotation();
  const qNow = new THREE.Quaternion(r.x, r.y, r.z, r.w);
  const qErr = qWant.multiply(qNow.invert()).normalize();
  if (qErr.w < 0) { qErr.x = -qErr.x; qErr.y = -qErr.y; qErr.z = -qErr.z; qErr.w = -qErr.w; }

  const s = Math.sqrt(Math.max(0, 1 - qErr.w * qErr.w));
  let ex = 0, ey = 0, ez = 0;
  if (s > 1e-5) {
    const k = (2 * Math.atan2(s, qErr.w)) / s;
    ex = qErr.x * k; ey = qErr.y * k; ez = qErr.z * k;
  }

  const errLen = Math.hypot(ex, ey, ez);
  let tx = 0, ty = 0, tz = 0;
  if (errLen > HOLD.deadzone) {
    const g = Math.min(HOLD.gain, HOLD.maxRate / errLen);
    tx = ex * g; ty = ey * g; tz = ez * g;
  }

  const av = e.rb.angvel();
  let dx = tx - av.x, dy = ty - av.y, dz = tz - av.z;
  const dl = Math.hypot(dx, dy, dz);
  const maxD = HOLD.maxAccel * step;
  if (dl > maxD && dl > 1e-6) { const f = maxD / dl; dx *= f; dy *= f; dz *= f; }
  e.rb.setAngvel({ x: av.x + dx, y: av.y + dy, z: av.z + dz }, true);
  e.rb.wakeUp();
}

// A shot is anything that spends ammo or resets the cooldown — that way this
// keeps working no matter how weapons.js implements fire() this week, and it
// also catches shots fired from the Ctrl/Enter binding in main.js.
function trackShots(e, w, dt) {
  const ammo = numAmmo(w);
  const cd = w.cd || 0;
  const fired = (ammo < Weapon.lastAmmo) || (cd > Weapon.lastCd + 1e-4);
  Weapon.lastAmmo = ammo;
  Weapon.lastCd = cd;

  Weapon.recoil = Math.max(0, Weapon.recoil - dt * 2.6);
  Weapon.hit = Math.max(0, Weapon.hit - dt * 2.4);

  if (fired) {
    Weapon.recoil = Math.min(1, Weapon.recoil + 0.55);
    // A hitscan weapon has already applied its damage by the time we get here
    // (fire() runs in the entity onUpdate pass, this runs in the tools pass),
    // so the only honest baseline is last frame's health for whatever the
    // crosshair was over.
    const prev = Weapon.prevEnt;
    if (prev && (prev.removed || prev.health < Weapon.prevHp - 0.01)) Weapon.hit = 1;
    // …and a projectile weapon lands later, so also watch what is downrange.
    const h = pick({ origin: muzzleWorld(e, w), dir: Weapon.aimDir.clone() }, e, 250);
    const t = h && h.entity;
    if (t && !isWorld(t) && typeof t.health === 'number') {
      Weapon.probes.push({ e: t, hp: t.health, t: 0.9 });
      if (Weapon.probes.length > 10) Weapon.probes.shift();
    }
  }

  // hit marker: truthful, not predicted — we watch the target's health drop
  for (let i = Weapon.probes.length - 1; i >= 0; i--) {
    const p = Weapon.probes[i];
    p.t -= dt;
    if (!p.e || p.e.removed || p.e.health < p.hp - 0.01) {
      Weapon.hit = 1;
      Weapon.probes.splice(i, 1);
    } else if (p.t <= 0) Weapon.probes.splice(i, 1);
  }

  // baseline for the next frame, captured after this frame's damage settled
  Weapon.prevEnt = Weapon.aimEnt;
  Weapon.prevHp = (Weapon.aimEnt && !Weapon.aimEnt.removed) ? Weapon.aimEnt.health : 0;
}

function weaponHUDState() {
  const held = (Weapon.entity && !Weapon.entity.removed) ? Weapon.entity : null;
  const sel = (!held && Tools.selection && !Tools.selection.removed && weaponOf(Tools.selection))
    ? Tools.selection : null;
  const e = held || sel;
  const w = weaponOf(e);
  if (!e || !w) return null;
  const ammo = numAmmo(w);
  const reloadT = w.reloading > 0 ? w.reloading : 0;
  const reloadFull = w.reloadTime || 1.6;
  return {
    entity: e,
    name: e.name || 'Weapon',
    kind: w.kind || 'gun',
    ammo, maxAmmo: (typeof w.maxAmmo === 'number' ? w.maxAmmo : 0),
    infinite: !isFinite(ammo),
    auto: !!w.auto,
    rpm: w.rpm | 0,
    reloading: reloadT,
    reloadFrac: reloadT > 0 ? THREE.MathUtils.clamp(1 - reloadT / reloadFull, 0, 1) : 0,
    empty: isFinite(ammo) && ammo <= 0,
    held: !!held,
    firing: held ? Weapon.triggerDown : false,
    recoil: held ? Weapon.recoil : 0,
    hit: held ? Weapon.hit : 0,
    dist: Weapon.dist,
  };
}

// ── TOOL: grab ───────────────────────────────────────────────────────────────
const grab = {
  id: 'grab', name: 'Grab', icon: '🖐️', key: '1', alt: 'G',
  hint: 'Drag bodies · pick up a gun to aim it, then LMB fires · R reload / rotate',
  body: null, dist: 6, local: new THREE.Vector3(), oldAngDamp: 0.15, rotating: false,

  onDown(ctx) {
    // already holding a gun? then the mouse is a trigger, not a hand.
    if (Weapon.entity && !Weapon.entity.removed) {
      setWeaponTrigger(true, keys.has('shift'));
      return true;
    }
    const hit = ctx.hit;
    if (!hit || !isGrabbable(hit.entity)) return false;
    const e = hit.entity;
    if (weaponOf(e)) return holdWeapon(e, hit.distance);

    this.body = e;
    this.dist = Math.max(1.2, hit.distance);
    e.object3d.updateMatrixWorld(true);
    this.local.copy(e.object3d.worldToLocal(hit.point.clone()));
    this.oldAngDamp = e.rb.angularDamping?.() ?? 0.15;
    e.rb.setAngularDamping?.(3.2);
    e.rb.wakeUp();
    if (e.frozen) e.setFrozen(false);
    Game.audio?.play?.('click');
    return true;
  },

  onUp() {
    // a held weapon stays held — releasing only lets the trigger go
    if (Weapon.entity && !Weapon.entity.removed) {
      if (Weapon.triggerDown) setWeaponTrigger(false);
      return;
    }
    if (!this.body) return;
    if (!this.body.removed) this.body.rb.setAngularDamping?.(this.oldAngDamp);
    this.body = null;
    this.rotating = false;
    hidePreviewLine();
  },

  onDeactivate() { releaseWeapon(false); },

  onWheel(ev) {
    if (!this.body) return false;
    this.dist = THREE.MathUtils.clamp(this.dist * (1 - Math.sign(ev.deltaY) * 0.1),
      Weapon.entity ? HOLD.minDist : 1.0, Weapon.entity ? HOLD.maxDist : 90);
    if (Weapon.entity) { Weapon.dist = this.dist; Tools.version++; }
    return true;
  },

  update(dt) {
    const e = this.body;
    if (!e) return;
    if (e.removed) { this.body = null; if (Weapon.entity === e) releaseWeapon(false); return; }
    const step = Math.min(dt, 1 / 30);
    const ray = screenRay(mouse.x, mouse.y);
    const target = _v1.copy(ray.origin).addScaledVector(ray.dir, this.dist);

    e.object3d.updateMatrixWorld(true);

    const wep = (Weapon.entity === e) ? Weapon.w : null;
    if (wep) {
      // held guns keep aiming height instead of being dragged into the floor
      if (target.y < HOLD.minY) target.y = HOLD.minY;
      aimHeldWeapon(e, wep, ray, step);
      trackShots(e, wep, dt);
      this.rotating = false;
    } else if (keys.has('r')) {
      this.rotating = true;
      const dx = mouse.x - mouse.px, dy = mouse.y - mouse.py;
      mouse.px = mouse.x; mouse.py = mouse.y;   // consume the delta once
      if (dx || dy) {
        const cam = Game.camera;
        const right = _v2.setFromMatrixColumn(cam.matrixWorld, 0).normalize();
        _q1.setFromAxisAngle(new THREE.Vector3(0, 1, 0), dx * 0.012);
        _q2.setFromAxisAngle(right, dy * 0.012);
        _q1.multiply(_q2);
        const r = e.rb.rotation();
        const cur = new THREE.Quaternion(r.x, r.y, r.z, r.w);
        cur.premultiply(_q1).normalize();
        e.rb.setRotation({ x: cur.x, y: cur.y, z: cur.z, w: cur.w }, true);
        e.rb.setAngvel({ x: 0, y: 0, z: 0 }, true);
        e.sync();
        e.object3d.updateMatrixWorld(true);
      }
      // keep the spring at rest while rotating so the two don't fight
      this.local.copy(e.object3d.worldToLocal(target.clone()));
    } else this.rotating = false;

    const grabWorld = e.object3d.localToWorld(this.local.clone());
    const delta = target.clone().sub(grabWorld);

    const lv = e.rb.linvel(), av = e.rb.angvel();
    const com = e.rb.worldCom ? e.rb.worldCom() : e.rb.translation();
    const r = grabWorld.clone().sub(new THREE.Vector3(com.x, com.y, com.z));
    const pointVel = new THREE.Vector3(lv.x, lv.y, lv.z)
      .add(new THREE.Vector3(av.x, av.y, av.z).cross(r));

    const K = 110, C = 2 * Math.sqrt(K) * 1.05;
    const acc = delta.multiplyScalar(K).addScaledVector(pointVel, -C);
    acc.y -= CFG.gravity;                       // hold it against gravity
    const MAX_ACC = 520;
    if (acc.lengthSq() > MAX_ACC * MAX_ACC) acc.setLength(MAX_ACC);

    const m = Math.min(e.mass, 60);
    e.applyImpulse(acc.multiplyScalar(m * step), grabWorld);
    // the drag line is noise once the crosshair is doing the talking
    if (wep) hidePreviewLine(); else setPreviewLine(grabWorld, target);
  },
};

// ── TOOL: spawn ──────────────────────────────────────────────────────────────
const spawn = {
  id: 'spawn', name: 'Spawn', icon: '📦', key: '2', alt: 'B',
  hint: 'Place the selected item. Hold Shift = rapid fire · [ ] = distance',
  repeatT: 0, lastPoint: new THREE.Vector3(),

  point(ray) {
    const hit = pick(ray);
    if (hit) {
      const n = hit.normal.lengthSq() > 0.01 ? hit.normal : new THREE.Vector3(0, 1, 0);
      return { p: hit.point.clone().addScaledVector(n, 0.45), n };
    }
    return { p: fallbackPoint(ray, Tools.spawnDist), n: new THREE.Vector3(0, 1, 0) };
  },

  place(ray) {
    const key = Tools.spawnKey;
    if (!key || !ITEMS || !ITEMS[key]) { toast('pick an item from the palette first'); return false; }
    const { p } = this.point(ray);
    try {
      const made = spawnItem(key, { x: p.x, y: p.y, z: p.z });
      Game.audio?.play?.('spawn');
      // a dropped gun is a useless prop until someone picks it up — say so, once
      if (!Tools.taughtAiming) {
        const first = Array.isArray(made) ? made[0] : made;
        if (weaponOf(first)) {
          Tools.taughtAiming = true;
          toast('Grab (1) the weapon to aim it — then left-click to fire');
        }
      }
    } catch (err) {
      console.error('[tools] spawn failed', key, err);
      toast(`could not spawn ${key}`);
      return false;
    }
    return true;
  },

  onDown(ctx) { this.repeatT = 0.22; return this.place(ctx.ray); },
  onUp() { this.repeatT = 0; },

  onWheel(ev) {
    if (!ev.shiftKey) return false;              // plain wheel stays camera dolly
    Tools.spawnDist = THREE.MathUtils.clamp(Tools.spawnDist - Math.sign(ev.deltaY) * 1.2, 2, 90);
    return true;
  },

  update(dt) {
    if (!ensureGizmos()) return;
    const ray = screenRay(mouse.x, mouse.y);
    const { p, n } = this.point(ray);
    marker.visible = !overUI;
    marker.position.copy(p);
    _q1.setFromUnitVectors(new THREE.Vector3(0, 1, 0), n.clone().normalize());
    marker.quaternion.copy(_q1);
    const t = performance.now() * 0.002;
    markerGhost.rotation.y = t;
    markerGhost.position.y = 0.42 + Math.sin(t * 2) * 0.05;
    this.lastPoint.copy(p);

    if (pointerDown && keys.has('shift')) {
      this.repeatT -= dt;
      if (this.repeatT <= 0) { this.repeatT = 0.14; this.place(ray); }
    }
  },

  onDeactivate() { if (marker) marker.visible = false; },
};

// ── TOOL: select ─────────────────────────────────────────────────────────────
const select = {
  id: 'select', name: 'Select', icon: '🎯', key: '3', alt: 'C',
  hint: 'Click a body to inspect it. Click empty space to clear',
  onDown(ctx) {
    const e = ctx.entity && !isWorld(ctx.entity) ? ctx.entity : null;
    Tools.selection = e;
    if (e) Game.audio?.play?.('click');
    updateSelectionBox();
    return !!e;
  },
};

// ── TOOL: delete ─────────────────────────────────────────────────────────────
const del = {
  id: 'delete', name: 'Delete', icon: '🗑️', key: '4', alt: 'X',
  hint: 'Click or drag to remove bodies · click a rope/weld to cut it',
  hitAny(ctx) {
    if (ctx.entity && !isWorld(ctx.entity)) {
      for (const rec of jointsTouching(ctx.entity)) { destroyJointRecord(rec); }
      pruneJoints();
      if (Tools.selection === ctx.entity) Tools.selection = null;
      removeWhole(ctx.entity);
      return true;
    }
    return cutJointsAlong(ctx.ray) > 0;
  },
  onDown(ctx) { return this.hitAny(ctx); },
  onMove(ctx) { if (pointerDown) this.hitAny(ctx); },
};

// ── TOOL: freeze ─────────────────────────────────────────────────────────────
const freeze = {
  id: 'freeze', name: 'Freeze', icon: '❄️', key: '5', alt: 'Z',
  hint: 'Toggle a body between frozen and dynamic · drag over many',
  stroke: new Set(),
  toggle(e) {
    if (!e || e.removed || this.stroke.has(e.id)) return false;
    this.stroke.add(e.id);
    e.setFrozen(!e.frozen);
    Game.audio?.play?.('freeze');
    return true;
  },
  onDown(ctx) { this.stroke.clear(); return this.toggle(ctx.entity); },
  onMove(ctx) { if (pointerDown) this.toggle(ctx.entity); },
  onUp() { this.stroke.clear(); },
};

// ── TOOL: ignite ─────────────────────────────────────────────────────────────
const ignite = {
  id: 'ignite', name: 'Ignite', icon: '🔥', key: '6', alt: 'I',
  hint: 'Set things on fire in a small radius · wheel = brush size',
  burn(ctx) {
    const p = ctx.point || fallbackPoint(ctx.ray, Tools.spawnDist);
    const r = Tools.brushRadius;
    if (Game.systems?.igniteArea) { Game.systems.igniteArea(p, r); }
    else for (const e of entitiesInSphere(p, r)) e.ignite?.(1);
    Game.fx?.smoke?.(p, 4);
    Game.audio?.play?.('fire');
    return true;
  },
  onDown(ctx) { return this.burn(ctx); },
  onMove(ctx) { if (pointerDown) this.burn(ctx); },
  onWheel(ev) {
    if (!ev.shiftKey) return false;
    Tools.brushRadius = THREE.MathUtils.clamp(Tools.brushRadius - Math.sign(ev.deltaY) * 0.25, 0.4, 8);
    return true;
  },
};

// ── TOOL: shock ──────────────────────────────────────────────────────────────
const shock = {
  id: 'shock', name: 'Shock', icon: '⚡', key: '7', alt: 'K',
  hint: 'Zap a body with electricity · wheel = power',
  zap(ctx) {
    const e = ctx.entity;
    if (!e) return false;
    if (Game.systems?.shock) Game.systems.shock(e, Tools.shockPower);
    else {
      e.charge = Tools.shockPower;
      e.shockTime = 1.2;
      e.damage?.(Tools.shockPower * 0.25, { type: 'shock', point: ctx.point });
    }
    Game.fx?.spark?.(ctx.point || e.position, ctx.normal || new THREE.Vector3(0, 1, 0), 10);
    Game.audio?.play?.('electric');
    return true;
  },
  onDown(ctx) { return this.zap(ctx); },
  onMove(ctx) { if (pointerDown) this.zap(ctx); },
  onWheel(ev) {
    if (!ev.shiftKey) return false;
    Tools.shockPower = THREE.MathUtils.clamp(Tools.shockPower - Math.sign(ev.deltaY) * 5, 5, 200);
    return true;
  },
};

// ── TOOL: heal ───────────────────────────────────────────────────────────────
const heal = {
  id: 'heal', name: 'Heal', icon: '💚', key: '8', alt: 'J',
  hint: 'Restore health, put out fires, revive ragdolls',
  fix(e) {
    if (!e || e.removed) return;
    e.health = e.maxHealth;
    e.dead = false;
    e.extinguish?.();
    e.temperature = 20;
    e.charge = 0;
    e.shockTime = 0;
  },
  onDown(ctx) {
    const e = ctx.entity;
    if (!e) return false;
    const owner = limbOwner(e);
    if (owner) {
      for (const l of owner.limbs || []) this.fix(l);
      owner.health = owner.maxHealth ?? owner.health;
      owner.alive = true;
      owner.revive?.();
    } else this.fix(e);
    Game.fx?.flash?.(0x5ad46a, 0.25);
    Game.audio?.play?.('click');
    toast(`healed ${e.name}`);
    return true;
  },
};

// ── TOOL: weld / rope ────────────────────────────────────────────────────────
function makeLinker(id, name, icon, key, alt, hint) {
  return {
    id, name, icon, key, alt, hint,
    first: null, firstLocal: null,

    onDown(ctx) {
      const e = ctx.entity;
      if (!e) { this.cancel(); return false; }
      if (!this.first) {
        this.first = e;
        this.firstLocal = localAnchor(e, ctx.point);
        toast(`${name}: pick the second body`);
        Game.audio?.play?.('click');
        return true;
      }
      if (e === this.first) { this.cancel(); return true; }
      const anchorB = localAnchor(e, ctx.point);
      const made = (id === 'weld')
        ? makeWeld(this.first, e, this.firstLocal, anchorB)
        : makeRope(this.first, e, this.firstLocal, anchorB);
      this.cancel();
      if (made) { toast(`${name} created`); Game.audio?.play?.('metal'); }
      return true;
    },

    cancel() { this.first = null; this.firstLocal = null; hidePreviewLine(); },
    onDeactivate() { this.cancel(); },

    update() {
      if (!this.first || this.first.removed) { this.cancel(); return; }
      this.first.object3d.updateMatrixWorld(true);
      const a = this.first.object3d.localToWorld(new THREE.Vector3(...this.firstLocal));
      const ray = screenRay(mouse.x, mouse.y);
      const hit = pick(ray);
      setPreviewLine(a, hit ? hit.point : fallbackPoint(ray, 14));
    },
  };
}

function makeWeld(a, b, anchorA, anchorB) {
  try {
    const j = fixedJoint(a, b, anchorA, anchorB);
    return registerJoint({ kind: 'weld', a, b, joints: [j], segments: [], dead: false });
  } catch (err) { console.error('[tools] weld failed', err); return null; }
}

function makeRope(a, b, anchorA, anchorB) {
  a.object3d.updateMatrixWorld(true);
  b.object3d.updateMatrixWorld(true);
  const pa = a.object3d.localToWorld(new THREE.Vector3(...anchorA));
  const pb = b.object3d.localToWorld(new THREE.Vector3(...anchorB));
  const dist = pa.distanceTo(pb);
  if (dist < 0.25) { toast('too close for a rope'); return null; }
  if (dist > 40) { toast('too far for a rope'); return null; }

  // n segments evenly spaced between the two anchors. Every joint anchor is placed so
  // that the linked points coincide exactly at rest — otherwise the solver starts the
  // rope pre-stretched and the whole chain detonates on the first step.
  const n = THREE.MathUtils.clamp(Math.round(dist / 0.6), 1, 8);
  const segLen = dist / (n + 1);
  const radius = Math.min(0.07, segLen * 0.22);
  const half = Math.max(0.02, segLen * 0.5 - radius);

  const segs = [];
  const joints = [];
  try {
    const dir = pb.clone().sub(pa).normalize();
    const up = new THREE.Vector3(0, 1, 0);
    const quat = new THREE.Quaternion().setFromUnitVectors(up, dir.lengthSq() > 0 ? dir : up);
    for (let i = 0; i < n; i++) {
      const p = pa.clone().lerp(pb, (i + 1) / (n + 1));
      const s = Game.createEntity({
        shape: { type: 'capsule', radius, halfHeight: half },
        position: { x: p.x, y: p.y, z: p.z },
        quaternion: { x: quat.x, y: quat.y, z: quat.z, w: quat.w },
        material: 'rubber', density: 6, name: 'Rope', kind: 'debris',
        angularDamping: 2.5, linearDamping: 0.6, destructible: false,
      });
      segs.push(s);
    }
    // body A ↔ first segment: the segment anchor sits a full segment "behind" its centre
    joints.push(sphericalJoint(a, segs[0], anchorA, [0, -segLen, 0]));
    // segment ↔ segment: half a segment either side, so both anchors land on the seam
    for (let i = 1; i < segs.length; i++) {
      joints.push(sphericalJoint(segs[i - 1], segs[i], [0, segLen * 0.5, 0], [0, -segLen * 0.5, 0]));
    }
    // last segment ↔ body B
    joints.push(sphericalJoint(segs[segs.length - 1], b, [0, segLen, 0], anchorB));
  } catch (err) {
    console.error('[tools] rope failed', err);
    for (const j of joints) removeJoint(j);
    for (const s of segs) Game.remove(s);
    return null;
  }
  return registerJoint({ kind: 'rope', a, b, joints, segments: segs, dead: false });
}

const weld = makeLinker('weld', 'Weld', '🔩', '9', 'L',
  'Click two bodies to rigidly bolt them together');
const rope = makeLinker('rope', 'Rope', '🪢', '0', '0',
  'Click two bodies to hang a rope chain between them');

// ── TOOL: force / push ───────────────────────────────────────────────────────
const force = {
  id: 'force', name: 'Force', icon: '💥', key: 'U', alt: 'U',
  hint: 'Drag from a body and release to launch it · wheel = power',
  body: null, from: new THREE.Vector3(), localPoint: null, dist: 6,

  onDown(ctx) {
    if (!isGrabbable(ctx.entity)) return false;
    this.body = ctx.entity;
    this.dist = Math.max(1, ctx.hit.distance);
    this.from.copy(ctx.point);
    this.localPoint = localAnchor(ctx.entity, ctx.point);
    return true;
  },

  update() {
    if (!this.body) return;
    if (this.body.removed) { this.body = null; hidePreviewLine(); return; }
    const ray = screenRay(mouse.x, mouse.y);
    setPreviewLine(this.from, ray.origin.clone().addScaledVector(ray.dir, this.dist));
  },

  onUp() {
    const e = this.body;
    this.body = null;
    hidePreviewLine();
    if (!e || e.removed) return;
    const ray = screenRay(mouse.x, mouse.y);
    const to = ray.origin.clone().addScaledVector(ray.dir, this.dist);
    const dir = to.sub(this.from);
    const len = dir.length();
    if (len < 0.05) return;
    dir.normalize();
    const power = Tools.forcePower * Math.min(len, 12) * 0.5;
    e.object3d.updateMatrixWorld(true);
    const at = e.object3d.localToWorld(new THREE.Vector3(...(this.localPoint || [0, 0, 0])));
    e.applyImpulse(dir.multiplyScalar(power * Math.min(e.mass, 60)), at);
    Game.fx?.dust?.(at, 6);
    Game.audio?.play?.('thud');
  },

  onWheel(ev) {
    Tools.forcePower = THREE.MathUtils.clamp(Tools.forcePower - Math.sign(ev.deltaY) * 2, 2, 120);
    return true;
  },
};

// ── TOOL: wind ───────────────────────────────────────────────────────────────
const wind = {
  id: 'wind', name: 'Wind', icon: '🌬️', key: 'Y', alt: 'Y',
  hint: 'Hold to blow everything away from the camera · wheel = radius',
  onDown() { return true; },
  update(dt) {
    if (!pointerDown || Tools.active !== 'wind') { if (Tools.active === 'wind') hidePreviewLine(); return; }
    const ray = screenRay(mouse.x, mouse.y);
    const hit = pick(ray);
    const center = hit ? hit.point : fallbackPoint(ray, Tools.spawnDist);
    const dir = cameraForward(new THREE.Vector3());
    const r = Tools.windRadius;
    const step = Math.min(dt, 1 / 30);
    for (const e of entitiesInSphere(center, r)) {
      if (!isGrabbable(e)) continue;
      const d = e.position.distanceTo(center);
      const falloff = 1 - Math.min(1, d / r);
      const m = Math.min(e.mass, 40);
      e.applyImpulse(dir.clone().multiplyScalar(Tools.windPower * falloff * m * step));
    }
    Game.fx?.dust?.(center, 2);
    setPreviewLine(center, center.clone().addScaledVector(dir, r * 0.8));
  },
  onUp() { hidePreviewLine(); },
  onWheel(ev) {
    if (!ev.shiftKey) return false;
    Tools.windRadius = THREE.MathUtils.clamp(Tools.windRadius - Math.sign(ev.deltaY) * 0.8, 1.5, 30);
    return true;
  },
};

// ── TOOL: paint ──────────────────────────────────────────────────────────────
const paint = {
  id: 'paint', name: 'Paint', icon: '🎨', key: 'M', alt: 'M',
  hint: 'Click to tint a body · wheel = pick colour',
  apply(e) {
    if (!e || !e.object3d) return false;
    const color = PAINT_PALETTE[Tools.paintIndex % PAINT_PALETTE.length];
    e.object3d.traverse((o) => {
      if (!o.isMesh || !o.material) return;
      if (!o.userData.__painted) {
        o.material = Array.isArray(o.material) ? o.material.map((m) => m.clone()) : o.material.clone();
        o.userData.__painted = true;
      }
      const list = Array.isArray(o.material) ? o.material : [o.material];
      for (const m of list) m.color?.setHex(color);
    });
    e.userData.tint = color;
    return true;
  },
  onDown(ctx) {
    if (!ctx.entity) return false;
    this.apply(ctx.entity);
    Game.audio?.play?.('click');
    return true;
  },
  onMove(ctx) { if (pointerDown) this.apply(ctx.entity); },
  onWheel(ev) {
    if (!ev.shiftKey) return false;
    Tools.paintIndex = (Tools.paintIndex + (ev.deltaY > 0 ? 1 : PAINT_PALETTE.length - 1)) % PAINT_PALETTE.length;
    toast(`colour ${Tools.paintIndex + 1}/${PAINT_PALETTE.length}`);
    return true;
  },
};

// ── registry ─────────────────────────────────────────────────────────────────
export const TOOLS = [grab, spawn, select, del, freeze, ignite, shock, heal, weld, rope, force, wind, paint];
const BY_ID = new Map(TOOLS.map((t) => [t.id, t]));

export const GLOBAL_KEYS = [
  { keys: '1 – 0', desc: 'Switch tool (the toolbar shows every tool and its letter)' },
  { keys: 'LMB', desc: 'Use the active tool' },
  { keys: 'RMB / MMB', desc: 'Camera orbit / pan — never captured by tools' },
  { keys: 'LMB on a gun', desc: 'SHOOTING — Grab (1) a weapon to pick it up. It then aims wherever your cursor points; left-click FIRES (hold for automatics). No shot on pickup.' },
  { keys: 'R', desc: 'Reload the weapon you are holding' },
  { keys: 'Esc', desc: 'Drop the held weapon · back to Grab · cancel a weld/rope · close this panel' },
  { keys: 'Ctrl / Enter', desc: 'Alternate trigger for the held or selected weapon (Shift = alt-fire)' },
  { keys: 'Wheel', desc: 'Grab: push/pull the held body or gun · Force: power · otherwise camera dolly' },
  { keys: 'Shift + Wheel', desc: 'Spawn distance, brush radius, shock power, wind radius, paint colour' },
  { keys: 'R (prop)', desc: 'Hold while grabbing a non-weapon prop to rotate it with the mouse' },
  { keys: 'Shift', desc: 'Hold with Spawn to place items repeatedly' },
  { keys: '[  ]', desc: 'Spawn distance' },
  { keys: 'Del / ⌫', desc: 'Delete the selected body' },
  { keys: 'F', desc: 'Freeze / unfreeze the selected body' },
  { keys: 'Space', desc: 'Pause / play' },
  { keys: 'T', desc: 'Slow motion' },
  { keys: 'N', desc: 'Next environment' },
  { keys: 'O', desc: 'Mute / unmute' },
  { keys: 'H  /  ?', desc: 'Show or hide this help' },
  { keys: 'W A S D Q E', desc: 'Fly camera (V toggles orbit / fly) — owned by camera.js' },
];

// ── the Tools singleton ──────────────────────────────────────────────────────
export const Tools = {
  active: 'grab',
  activeTool: grab,
  spawnKey: null,
  selection: null,
  joints: [],

  // tunables surfaced in the HUD / cursor hint
  spawnDist: 12,
  brushRadius: 1.4,
  shockPower: 40,
  forcePower: 18,
  windPower: 34,
  windRadius: 6,
  paintIndex: 2,

  mouse,
  keys,
  get overUI() { return overUI; },
  get pointerDown() { return pointerDown; },
  muted: false,
  version: 0,   // bumped whenever something the UI shows changes

  // ── weapons ──
  weapon: null,          // HUD snapshot, rebuilt every frame (null = no weapon in hand)
  taughtAiming: false,
  get heldWeapon() { return Weapon.entity; },
  get aimPoint() { return Weapon.aimPoint; },
  holdWeapon,
  releaseWeapon,
  setWeaponTrigger,
  reloadHeldWeapon,
  weaponTarget,

  setActive(id) {
    const t = BY_ID.get(id);
    if (!t || t === this.activeTool) return;
    releaseWeapon(false);
    this.activeTool?.onDeactivate?.();
    this.activeTool = t;
    this.active = t.id;
    this.version++;
    t.onActivate?.();
    if (marker) marker.visible = (t.id === 'spawn');
    hidePreviewLine();
  },

  tool(id) { return BY_ID.get(id); },

  update(dt) {
    ensureGizmos();
    pruneJoints();
    if (this.selection && this.selection.removed) this.selection = null;
    if (Weapon.entity && Weapon.entity.removed) releaseWeapon(false);
    if (marker) marker.visible = (this.active === 'spawn') && !overUI;
    this.activeTool?.update?.(dt);
    this.weapon = weaponHUDState();
    updateSelectionBox();
  },

  clearAll,
  duplicate,
  togglePause,
  toggleSlowmo,
  toggleMute,
  cycleEnvironment,
};

// ── world-level actions (used by ui.js and the keyboard) ─────────────────────
export function clearAll() {
  releaseWeapon(false);
  for (const rec of [...Tools.joints]) destroyJointRecord(rec);
  Tools.joints.length = 0;
  Tools.selection = null;
  if (Game.clearAll) { Game.clearAll(); toast('world cleared'); return; }
  for (const r of [...(Game.ragdolls || [])]) { try { r.remove?.(); } catch (err) { /* ignore */ } }
  if (Game.ragdolls) Game.ragdolls.length = 0;
  let n = 0;
  for (const e of [...entities.values()]) {
    if (e.kind === 'static' || e.tags?.has?.('keep')) continue;
    Game.remove(e);
    n++;
  }
  Game.audio?.play?.('delete');
  toast(`cleared ${n} bodies`);
}

export function togglePause() {
  Game.paused = !Game.paused;
  Tools.version++;
  Game.audio?.play?.('click');
  toast(Game.paused ? 'paused' : 'running');
}

export function toggleSlowmo() {
  Game.slowmo = !Game.slowmo;
  CFG.timeScale = Game.slowmo ? 0.25 : 1;
  Tools.version++;
  Game.audio?.play?.('click');
  toast(Game.slowmo ? 'slow motion' : 'normal speed');
}

export function toggleMute() {
  Tools.muted = !Tools.muted;
  Game.audio?.setMuted?.(Tools.muted);
  Tools.version++;
  toast(Tools.muted ? 'sound off' : 'sound on');
}

export function cycleEnvironment() {
  if (!Game.setEnvironment) { toast('no environments loaded'); return; }
  try { Game.setEnvironment(); } catch (err) { console.error('[tools] setEnvironment', err); }
  Tools.version++;
}

export function deleteSelection() {
  const e = Tools.selection;
  if (!e) { toast('nothing selected'); return; }
  for (const rec of jointsTouching(e)) destroyJointRecord(rec);
  pruneJoints();
  Tools.selection = null;
  removeWhole(e);
}

export function freezeSelection() {
  const e = Tools.selection;
  if (!e) { toast('nothing selected'); return; }
  e.setFrozen(!e.frozen);
  Game.audio?.play?.('freeze');
  toast(e.frozen ? `${e.name} frozen` : `${e.name} released`);
}

// ── input plumbing ───────────────────────────────────────────────────────────
function insideUI(target) {
  return !!(target && target.closest && target.closest('#ui-root'));
}

function ctxFor(ev) {
  const ray = screenRay(ev.clientX, ev.clientY);
  const hit = pick(ray);
  return {
    event: ev, x: ev.clientX, y: ev.clientY, ray, hit,
    entity: hit ? hit.entity : null,
    point: hit ? hit.point : null,
    normal: hit ? hit.normal : null,
  };
}

let consumed = false;

function onPointerDown(ev) {
  if (insideUI(ev.target)) { return; }
  if (ev.pointerType === 'mouse' && ev.button !== 0) return;   // camera owns RMB/MMB
  const el = canvasEl;
  if (el && ev.target !== el && !el.contains(ev.target)) return;
  mouse.x = ev.clientX; mouse.y = ev.clientY;
  mouse.px = ev.clientX; mouse.py = ev.clientY;
  pointerDown = true;
  const ctx = ctxFor(ev);
  consumed = !!Tools.activeTool?.onDown?.(ctx);
  if (consumed) { ev.preventDefault(); ev.stopPropagation(); }
}

function onPointerMove(ev) {
  mouse.px = mouse.x; mouse.py = mouse.y;
  mouse.x = ev.clientX; mouse.y = ev.clientY;
  overUI = insideUI(ev.target);
  if (!pointerDown && overUI) return;
  const needsCtx = !!Tools.activeTool?.onMove;
  if (needsCtx) Tools.activeTool.onMove(ctxFor(ev));
  if (pointerDown && consumed) { ev.preventDefault(); ev.stopPropagation(); }
}

function onPointerUp(ev) {
  if (!pointerDown) return;
  if (ev.type === 'pointerup' && ev.pointerType === 'mouse' && ev.button !== 0) return;
  pointerDown = false;
  mouse.x = ev.clientX; mouse.y = ev.clientY;
  Tools.activeTool?.onUp?.(ctxFor(ev));
  if (consumed) { ev.preventDefault(); ev.stopPropagation(); }
  consumed = false;
}

function onWheel(ev) {
  if (insideUI(ev.target)) return;
  if (Tools.activeTool?.onWheel?.(ev)) {
    ev.preventDefault();
    ev.stopPropagation();
    Tools.version++;
  }
}

function typing(ev) {
  const t = ev.target;
  return !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable));
}

function onKeyDown(ev) {
  const k = ev.key.length === 1 ? ev.key.toLowerCase() : ev.key.toLowerCase();
  keys.add(k);
  if (ev.shiftKey) keys.add('shift');
  if (typing(ev)) return;

  // tool hotkeys — digits work bare, letters only without modifiers
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return;
  for (const t of TOOLS) {
    const digit = /^[0-9]$/.test(t.key);
    if ((digit && ev.key === t.key) || (t.alt && k === t.alt.toLowerCase())) {
      // pressing Grab again while a gun is in hand puts it back down
      if (t.id === Tools.active && t.id === 'grab' && Weapon.entity) releaseWeapon(true);
      else { Tools.setActive(t.id); toast(`${t.icon} ${t.name}`); }
      ev.preventDefault();
      return;
    }
  }

  switch (k) {
    // R reloads whatever weapon is in hand. Only a *non-weapon* prop still uses
    // R-drag to rotate, and that path reads the key set directly in grab.update.
    case 'r':
      if (!ev.repeat && (Weapon.entity || weaponOf(Tools.selection))) {
        reloadHeldWeapon();
        ev.preventDefault();
      }
      break;
    case 'escape':
      if (Weapon.entity) { releaseWeapon(true); break; }
      Tools.activeTool?.onDeactivate?.();
      Tools.setActive('grab');
      (uiHooks.closeHelp || Game.ui?.closeHelp)?.call(null);
      break;
    case 'delete': case 'backspace': deleteSelection(); ev.preventDefault(); break;
    case 'f': freezeSelection(); break;
    case ' ': togglePause(); ev.preventDefault(); break;
    case 't': toggleSlowmo(); break;
    case 'n': cycleEnvironment(); break;
    case 'o': toggleMute(); break;
    case 'h': case '?': case '/':
      (uiHooks.toggleHelp || Game.ui?.toggleHelp)?.call(null);
      ev.preventDefault();
      break;
    case '[': Tools.spawnDist = Math.max(2, Tools.spawnDist - 1); Tools.version++; break;
    case ']': Tools.spawnDist = Math.min(90, Tools.spawnDist + 1); Tools.version++; break;
    default: break;
  }
}

function onKeyUp(ev) {
  const k = ev.key.toLowerCase();
  keys.delete(k);
  if (k === 'shift') keys.delete('shift');
  if (!ev.shiftKey) keys.delete('shift');
}

function onBlur() {
  keys.clear();
  pointerDown = false;
  consumed = false;
  if (Weapon.triggerDown) setWeaponTrigger(false);   // never leave an auto firing
}

let inited = false;
export function initTools(canvas) {
  canvasEl = canvas || document.getElementById('view');
  Game.tools = Tools;
  if (inited) return Tools;
  inited = true;

  // capture-phase on window so tools get first refusal before the camera controller
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('pointermove', onPointerMove, true);
  window.addEventListener('pointerup', onPointerUp, true);
  window.addEventListener('pointercancel', onPointerUp, true);
  window.addEventListener('wheel', onWheel, { capture: true, passive: false });
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', onBlur);

  onEntityRemoved((e) => {
    if (Tools.selection === e) Tools.selection = null;
    if (Weapon.entity === e) releaseWeapon(false);
    if (grab.body === e) grab.body = null;
    if (force.body === e) force.body = null;
    if (weld.first === e) weld.cancel();
    if (rope.first === e) rope.cancel();
  });

  // pick a sane default item so the spawn tool is usable immediately
  if (!Tools.spawnKey && ITEMS) {
    const first = Object.keys(ITEMS)[0];
    if (first) Tools.spawnKey = first;
  }
  return Tools;
}

export default Tools;
