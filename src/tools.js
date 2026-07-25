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

// ── TOOL: grab ───────────────────────────────────────────────────────────────
const grab = {
  id: 'grab', name: 'Grab', icon: '🖐️', key: '1', alt: 'G',
  hint: 'Drag bodies around. Wheel = push/pull · hold R = rotate',
  body: null, dist: 6, local: new THREE.Vector3(), oldAngDamp: 0.15, rotating: false,

  onDown(ctx) {
    const hit = ctx.hit;
    if (!hit || !isGrabbable(hit.entity)) return false;
    const e = hit.entity;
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
    if (!this.body) return;
    if (!this.body.removed) this.body.rb.setAngularDamping?.(this.oldAngDamp);
    this.body = null;
    this.rotating = false;
    hidePreviewLine();
  },

  onWheel(ev) {
    if (!this.body) return false;
    this.dist = THREE.MathUtils.clamp(this.dist * (1 - Math.sign(ev.deltaY) * 0.1), 1.0, 90);
    return true;
  },

  update(dt) {
    const e = this.body;
    if (!e) return;
    if (e.removed) { this.body = null; return; }
    const step = Math.min(dt, 1 / 30);
    const ray = screenRay(mouse.x, mouse.y);
    const target = _v1.copy(ray.origin).addScaledVector(ray.dir, this.dist);

    e.object3d.updateMatrixWorld(true);

    // hold R to spin the held object with the mouse
    if (keys.has('r')) {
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
    setPreviewLine(grabWorld, target);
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
      spawnItem(key, { x: p.x, y: p.y, z: p.z });
      Game.audio?.play?.('spawn');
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
  { keys: 'Esc', desc: 'Back to Grab, cancel a pending weld/rope, close this panel' },
  { keys: 'Wheel', desc: 'Grab: push/pull the held body · Force: power · otherwise camera dolly' },
  { keys: 'Shift + Wheel', desc: 'Spawn distance, brush radius, shock power, wind radius, paint colour' },
  { keys: 'R', desc: 'Hold while grabbing to rotate the held body with the mouse' },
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

  setActive(id) {
    const t = BY_ID.get(id);
    if (!t || t === this.activeTool) return;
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
    if (marker) marker.visible = (this.active === 'spawn') && !overUI;
    this.activeTool?.update?.(dt);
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
      Tools.setActive(t.id);
      toast(`${t.icon} ${t.name}`);
      ev.preventDefault();
      return;
    }
  }

  switch (k) {
    case 'escape':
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

function onBlur() { keys.clear(); pointerDown = false; consumed = false; }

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
