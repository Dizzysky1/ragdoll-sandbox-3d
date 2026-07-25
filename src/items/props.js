// src/items/props.js
// Building blocks + the shared mesh/math helpers used by every other item module.
// Nothing in here imports a sibling feature module — only physics/materials/game.
import * as THREE from 'three';
import { Game } from '../game.js';
import { sphericalJoint, revoluteJoint } from '../physics.js';

// ─────────────────────────────────────────────────────────────────────────────
// shared helpers (exported — weapons/machines/nature/vehicles all use these)
// ─────────────────────────────────────────────────────────────────────────────

export const FWD = new THREE.Vector3(0, 0, -1);   // every item's "forward" is local -Z
export const UP = new THREE.Vector3(0, 1, 0);
export const RIGHT = new THREE.Vector3(1, 0, 0);

export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const rnd = (a, b) => a + Math.random() * (b - a);

const _matCache = new Map();
/** Cached MeshStandardMaterial. */
export function M(color, opts) {
  const key = color + '|' + (opts ? JSON.stringify(opts) : '');
  let m = _matCache.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({ color, roughness: 0.75, metalness: 0.0, ...(opts || {}) });
    _matCache.set(key, m);
  }
  return m;
}

function finish(m, pos, rot) {
  if (pos) m.position.set(pos[0] || 0, pos[1] || 0, pos[2] || 0);
  if (rot) m.rotation.set(rot[0] || 0, rot[1] || 0, rot[2] || 0);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

export function mkBox(w, h, d, mtl, pos, rot) {
  return finish(new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mtl), pos, rot);
}
export function mkCyl(r, h, mtl, pos, rot, seg = 16) {
  return finish(new THREE.Mesh(new THREE.CylinderGeometry(r, r, h, seg), mtl), pos, rot);
}
export function mkTaper(rTop, rBot, h, mtl, pos, rot, seg = 16) {
  return finish(new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBot, h, seg), mtl), pos, rot);
}
export function mkSph(r, mtl, pos, seg = 16) {
  return finish(new THREE.Mesh(new THREE.SphereGeometry(r, seg, Math.max(6, seg >> 1)), mtl), pos);
}
export function mkIco(r, mtl, pos, detail = 0) {
  return finish(new THREE.Mesh(new THREE.IcosahedronGeometry(r, detail), mtl), pos);
}
export function mkCone(r, h, mtl, pos, rot, seg = 14) {
  return finish(new THREE.Mesh(new THREE.ConeGeometry(r, h, seg), mtl), pos, rot);
}
export function mkTorus(r, tube, mtl, pos, rot, seg = 18, tseg = 10) {
  return finish(new THREE.Mesh(new THREE.TorusGeometry(r, tube, tseg, seg), mtl), pos, rot);
}
export function grp(...kids) {
  const g = new THREE.Group();
  for (const k of kids) if (k) g.add(k);
  return g;
}

/** Euler -> [x,y,z,w] array, for compound collider `rot` fields. */
export function qEuler(x, y, z) {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z));
  return [q.x, q.y, q.z, q.w];
}
/** Euler -> {x,y,z,w}, for createEntity's `quaternion`. */
export function quatEuler(x, y, z) {
  const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(x, y, z));
  return { x: q.x, y: q.y, z: q.z, w: q.w };
}

const _q = new THREE.Quaternion();
/** world-space direction of a body-local vector */
export function dirOf(e, local) {
  const r = e.rb.rotation();
  _q.set(r.x, r.y, r.z, r.w);
  return local.clone().applyQuaternion(_q);
}
/** world-space position of a body-local point */
export function pointOf(e, local) {
  const r = e.rb.rotation(), t = e.rb.translation();
  _q.set(r.x, r.y, r.z, r.w);
  return local.clone().applyQuaternion(_q).add(new THREE.Vector3(t.x, t.y, t.z));
}
/** world point -> body-local point */
export function toLocal(e, world) {
  const r = e.rb.rotation(), t = e.rb.translation();
  _q.set(r.x, r.y, r.z, r.w).invert();
  return world.clone().sub(new THREE.Vector3(t.x, t.y, t.z)).applyQuaternion(_q);
}

/** Mass-independent knockback: gives the target `speed` m/s along `dir`. */
export function applyKnock(e, dir, speed, point) {
  if (!e || e.removed || e.rb.isFixed()) return;
  e.applyImpulse(dir.clone().multiplyScalar(speed * (e.mass || 1)), point);
}
/** Mass-independent acceleration over dt. */
export function applyAccel(e, dir, accel, dt, point) {
  if (!e || e.removed || e.rb.isFixed()) return;
  e.applyImpulse(dir.clone().multiplyScalar(accel * dt * (e.mass || 1)), point);
}

/** Pick the best limb of a ragdoll to aim at / target. */
export function ragdollTarget(r) {
  if (!r || r.alive === false) return null;
  const limbs = r.limbs || [];
  let fallback = null;
  for (const l of limbs) {
    if (!l || l.removed || l.dead) continue;
    if (!fallback) fallback = l;
    const n = (l.name || '').toLowerCase();
    if (n.includes('torso') || n.includes('chest') || n.includes('pelvis') || n.includes('body')) return l;
  }
  return fallback;
}
/** Nearest living ragdoll limb within `range` of `pos` (THREE.Vector3-ish). */
export function nearestRagdollTarget(pos, range) {
  let best = null, bd = range * range;
  const list = Game.ragdolls || [];
  for (let i = 0; i < list.length; i++) {
    const t = ragdollTarget(list[i]);
    if (!t) continue;
    const p = t.rb.translation();
    const dx = p.x - pos.x, dy = p.y - pos.y, dz = p.z - pos.z;
    const d = dx * dx + dy * dy + dz * dz;
    if (d < bd) { bd = d; best = t; }
  }
  return best;
}

/** Small helper so machines can cheaply skip frames. */
export function throttle(state, dt, interval) {
  state.acc = (state.acc || 0) + dt;
  if (state.acc < interval) return 0;
  const step = state.acc;
  state.acc = 0;
  return step;
}

// ─────────────────────────────────────────────────────────────────────────────
// mesh builders for the building blocks
// ─────────────────────────────────────────────────────────────────────────────

function crateMesh(s, bodyColor, trimColor, bodyOpts) {
  const body = M(bodyColor, bodyOpts || { roughness: 0.85 });
  const trim = M(trimColor, { roughness: 0.6, metalness: bodyOpts && bodyOpts.metalness ? 0.7 : 0.1 });
  const g = grp(mkBox(s, s, s, body));
  const t = s * 0.09;
  const o = s / 2 - t / 2;
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) g.add(mkBox(t, s * 1.004, t, trim, [sx * o, 0, sz * o]));
  for (const sy of [-1, 1]) for (const sz of [-1, 1]) g.add(mkBox(s * 1.004, t, t, trim, [0, sy * o, sz * o]));
  for (const sy of [-1, 1]) for (const sx of [-1, 1]) g.add(mkBox(t, t, s * 1.004, trim, [sx * o, sy * o, 0]));
  return g;
}

function slabMesh(w, h, d, color, opts, stripes) {
  const g = grp(mkBox(w, h, d, M(color, opts)));
  if (stripes) {
    const s = M(0x2f3236, { roughness: 0.9 });
    for (let i = -1; i <= 1; i++) g.add(mkBox(w * 1.005, h * 0.16, d * 0.1, s, [0, 0, i * d * 0.3]));
  }
  return g;
}

function makeCrate(materialKey, size, bodyColor, trimColor, bodyOpts, label) {
  return (position, opts = {}) => Game.createEntity({
    shape: { type: 'box', size: [size, size, size] },
    position, quaternion: opts.quaternion,
    material: materialKey, name: label, kind: 'prop',
    mesh: crateMesh(size, bodyColor, trimColor, bodyOpts),
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// items
// ─────────────────────────────────────────────────────────────────────────────

export const PROPS = {
  crate_wood: {
    name: 'Wooden Crate', category: 'building', icon: '📦',
    desc: 'A sturdy wooden crate that burns nicely.',
    spawn: makeCrate('wood', 1, 0xa9773f, 0x6d4a26, { roughness: 0.9 }, 'Wooden Crate'),
  },
  crate_metal: {
    name: 'Steel Crate', category: 'building', icon: '🧰',
    desc: 'Heavy steel box — hard to break, great to drop.',
    spawn: makeCrate('metal', 1, 0x767d86, 0x4b5158, { roughness: 0.4, metalness: 0.9 }, 'Steel Crate'),
  },
  crate_glass: {
    name: 'Glass Crate', category: 'building', icon: '🔷',
    desc: 'Fragile glass cube that shatters on impact.',
    spawn: makeCrate('glass', 1, 0xbfe3ea, 0x9fc6cf, { roughness: 0.05, transparent: true, opacity: 0.4 }, 'Glass Crate'),
  },
  crate_ice: {
    name: 'Ice Block', category: 'building', icon: '🧊',
    desc: 'Slippery frozen block with almost no friction.',
    spawn: makeCrate('ice', 1, 0xa8dcf0, 0x88c4dc, { roughness: 0.1, transparent: true, opacity: 0.6 }, 'Ice Block'),
  },
  crate_concrete: {
    name: 'Concrete Block', category: 'building', icon: '🪨',
    desc: 'Dense concrete cube — a proper wrecking weight.',
    spawn: makeCrate('concrete', 1, 0x8f8f8a, 0x6d6d68, { roughness: 0.97 }, 'Concrete Block'),
  },

  plank: {
    name: 'Plank', category: 'building', icon: '🪵',
    desc: 'A long wooden plank for ramps and bridges.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'box', size: [3, 0.12, 0.5] },
      position, quaternion: opts.quaternion, material: 'wood', name: 'Plank', kind: 'prop',
      mesh: grp(
        mkBox(3, 0.12, 0.5, M(0xa9773f, { roughness: 0.9 })),
        mkBox(3.01, 0.02, 0.06, M(0x7a5528, { roughness: 0.95 }), [0, 0.065, 0.12]),
        mkBox(3.01, 0.02, 0.06, M(0x7a5528, { roughness: 0.95 }), [0, 0.065, -0.14]),
      ),
    }),
  },

  beam: {
    name: 'Steel Beam', category: 'building', icon: '🏗️',
    desc: 'An I-beam of solid structural steel.',
    spawn: (position, opts = {}) => {
      const mtl = M(0x8a9099, { roughness: 0.45, metalness: 0.9 });
      return Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [4, 0.08, 0.5] }, offset: [0, 0.21, 0] },
          { shape: { type: 'box', size: [4, 0.08, 0.5] }, offset: [0, -0.21, 0] },
          { shape: { type: 'box', size: [4, 0.34, 0.12] } },
        ],
        position, quaternion: opts.quaternion, material: 'metal', name: 'Steel Beam', kind: 'prop',
        mesh: grp(
          mkBox(4, 0.08, 0.5, mtl, [0, 0.21, 0]),
          mkBox(4, 0.08, 0.5, mtl, [0, -0.21, 0]),
          mkBox(4, 0.34, 0.12, mtl),
        ),
      });
    },
  },

  wall_concrete: {
    name: 'Concrete Wall', category: 'building', icon: '🧱',
    desc: 'A free-standing wall segment you can knock over.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'box', size: [3, 2.6, 0.35] },
      position, quaternion: opts.quaternion, material: 'concrete', name: 'Concrete Wall', kind: 'prop',
      mesh: (() => {
        const g = grp(mkBox(3, 2.6, 0.35, M(0x8f8f8a, { roughness: 0.97 })));
        const line = M(0x76766f, { roughness: 1 });
        for (let r = -1; r <= 1; r++) g.add(mkBox(3.005, 0.03, 0.37, line, [0, r * 0.65, 0]));
        for (let c = -1; c <= 1; c += 2) g.add(mkBox(0.03, 2.61, 0.37, line, [c * 0.75, 0, 0]));
        return g;
      })(),
    }),
  },

  ramp: {
    name: 'Ramp', category: 'building', icon: '📐',
    desc: 'An angled slab for launching things off.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'box', size: [4, 0.3, 2.4] },
      position, quaternion: opts.quaternion || quatEuler(0, 0, -0.42),
      material: 'concrete', name: 'Ramp', kind: 'prop', type: opts.type || 'fixed',
      mesh: slabMesh(4, 0.3, 2.4, 0x9a9a94, { roughness: 0.95 }, true),
    }),
  },

  platform: {
    name: 'Platform', category: 'building', icon: '⬛',
    desc: 'A fixed floating platform to build on.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'box', size: [6, 0.4, 6] },
      position, quaternion: opts.quaternion, material: 'metal', name: 'Platform', kind: 'static', type: 'fixed',
      mesh: (() => {
        const g = grp(mkBox(6, 0.4, 6, M(0x5c626a, { roughness: 0.5, metalness: 0.8 })));
        const edge = M(0x2f3338, { roughness: 0.7, metalness: 0.5 });
        g.add(mkBox(6.1, 0.12, 0.2, edge, [0, 0.2, 2.95]));
        g.add(mkBox(6.1, 0.12, 0.2, edge, [0, 0.2, -2.95]));
        g.add(mkBox(0.2, 0.12, 6.1, edge, [2.95, 0.2, 0]));
        g.add(mkBox(0.2, 0.12, 6.1, edge, [-2.95, 0.2, 0]));
        return g;
      })(),
    }),
  },

  pillar: {
    name: 'Pillar', category: 'building', icon: '🏛️',
    desc: 'A tall concrete column, top-heavy and topple-prone.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'cylinder', radius: 0.35, halfHeight: 1.6 },
      position: { x: position.x, y: position.y + 1.6, z: position.z },
      quaternion: opts.quaternion, material: 'concrete', name: 'Pillar', kind: 'prop',
      mesh: (() => {
        const c = M(0xa5a49c, { roughness: 0.95 });
        const g = grp(mkCyl(0.35, 3.2, c, [0, 0, 0], null, 18));
        g.add(mkCyl(0.46, 0.18, c, [0, 1.6, 0], null, 18));
        g.add(mkCyl(0.46, 0.18, c, [0, -1.6, 0], null, 18));
        return g;
      })(),
    }),
  },

  glass_pane: {
    name: 'Glass Pane', category: 'building', icon: '🪟',
    desc: 'A thin sheet of glass, begging to be broken.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'box', size: [2.2, 2.2, 0.06] },
      position: { x: position.x, y: position.y + 1.1, z: position.z },
      quaternion: opts.quaternion, material: 'glass', name: 'Glass Pane', kind: 'prop',
      mesh: grp(
        mkBox(2.2, 2.2, 0.06, M(0xcfeef5, { roughness: 0.03, metalness: 0.05, transparent: true, opacity: 0.32 })),
        mkBox(2.26, 0.07, 0.09, M(0x6a7078, { roughness: 0.5, metalness: 0.7 }), [0, 1.1, 0]),
        mkBox(2.26, 0.07, 0.09, M(0x6a7078, { roughness: 0.5, metalness: 0.7 }), [0, -1.1, 0]),
      ),
    }),
  },

  ball_wood: {
    name: 'Wooden Ball', category: 'building', icon: '🟤',
    desc: 'A solid wooden sphere that rolls forever.',
    spawn: (position) => Game.createEntity({
      shape: { type: 'sphere', radius: 0.45 }, position, material: 'wood', name: 'Wooden Ball', kind: 'prop',
      mesh: mkSph(0.45, M(0xa9773f, { roughness: 0.85 }), null, 22),
    }),
  },
  ball_metal: {
    name: 'Cannonball', category: 'building', icon: '⚫',
    desc: 'Dense iron sphere — smashes almost anything.',
    spawn: (position) => Game.createEntity({
      shape: { type: 'sphere', radius: 0.35 }, position, material: 'metal', name: 'Cannonball', kind: 'prop',
      mesh: mkSph(0.35, M(0x3b4046, { roughness: 0.45, metalness: 0.9 }), null, 22),
    }),
  },
  ball_rubber: {
    name: 'Rubber Ball', category: 'building', icon: '🔴',
    desc: 'Extremely bouncy — never stops.',
    spawn: (position) => Game.createEntity({
      shape: { type: 'sphere', radius: 0.4 }, position, material: 'rubber', name: 'Rubber Ball', kind: 'prop',
      tint: 0xd23b3b,
      mesh: grp(
        mkSph(0.4, M(0xd23b3b, { roughness: 0.9 }), null, 22),
        mkTorus(0.4, 0.035, M(0xf2f2f2, { roughness: 0.9 }), [0, 0, 0], [Math.PI / 2, 0, 0], 24),
      ),
    }),
  },

  gold_bar: {
    name: 'Gold Bar', category: 'building', icon: '🪙',
    desc: 'Ludicrously heavy for its size.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'box', size: [0.6, 0.16, 0.3] },
      position, quaternion: opts.quaternion, material: 'gold', name: 'Gold Bar', kind: 'prop',
      mesh: (() => {
        const g = M(0xe0bb52, { roughness: 0.22, metalness: 1 });
        return grp(mkBox(0.6, 0.09, 0.3, g, [0, -0.035, 0]), mkBox(0.52, 0.08, 0.24, g, [0, 0.045, 0]));
      })(),
    }),
  },

  brick: {
    name: 'Brick', category: 'building', icon: '🧱',
    desc: 'One humble brick. Stack them up.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'box', size: [0.5, 0.22, 0.25] },
      position, quaternion: opts.quaternion, material: 'concrete', name: 'Brick', kind: 'prop',
      mesh: grp(
        mkBox(0.5, 0.22, 0.25, M(0x9c4a35, { roughness: 0.95 })),
        mkBox(0.505, 0.03, 0.255, M(0xc9c2b4, { roughness: 1 }), [0, -0.11, 0]),
      ),
    }),
  },

  ground: {
    name: 'Ground Plane', category: 'building', icon: '🟩',
    desc: 'A big static floor to build the whole scene on.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'box', size: [140, 1, 140] },
      position: { x: position.x, y: position.y - 0.5, z: position.z },
      material: 'concrete', name: 'Ground', kind: 'static', type: 'fixed', destructible: false,
      mesh: grp(
        mkBox(140, 1, 140, M(opts.color ?? 0x6f7469, { roughness: 1 })),
        mkBox(140.2, 0.06, 140.2, M(0x5b6055, { roughness: 1 }), [0, 0.48, 0]),
      ),
    }),
  },

  arena: {
    name: 'Arena Walls', category: 'building', icon: '🏟️',
    desc: 'Four tall walls that keep the carnage contained.',
    spawn: (position, opts = {}) => {
      const S = opts.size ?? 30, H = opts.height ?? 6, T = 0.6;
      const mtl = M(0x6b6f74, { roughness: 0.9 });
      const out = [];
      const defs = [
        [0, H / 2, -S / 2, S + T, H, T],
        [0, H / 2, S / 2, S + T, H, T],
        [-S / 2, H / 2, 0, T, H, S + T],
        [S / 2, H / 2, 0, T, H, S + T],
      ];
      for (const [x, y, z, w, h, d] of defs) {
        out.push(Game.createEntity({
          shape: { type: 'box', size: [w, h, d] },
          position: { x: position.x + x, y: position.y + y, z: position.z + z },
          material: 'concrete', name: 'Arena Wall', kind: 'static', type: 'fixed', destructible: false,
          mesh: grp(mkBox(w, h, d, mtl), mkBox(w * 1.005, 0.25, d * 1.4, M(0xc4a23c, { roughness: 0.8 }), [0, h / 2 - 0.15, 0])),
        }));
      }
      return out;
    },
  },

  stairs: {
    name: 'Staircase', category: 'building', icon: '🪜',
    desc: 'A fixed flight of concrete steps.',
    spawn: (position, opts = {}) => {
      const n = 8, rise = 0.3, run = 0.5, w = 2.2;
      const mtl = M(0x8f8f8a, { roughness: 0.95 });
      const shapes = [], meshes = [];
      for (let i = 0; i < n; i++) {
        const h = rise * (i + 1);
        const off = [0, h / 2, -i * run];
        shapes.push({ shape: { type: 'box', size: [w, h, run] }, offset: off });
        meshes.push(mkBox(w, h, run, mtl, off));
      }
      return Game.createEntity({
        shapes, position, quaternion: opts.quaternion, material: 'concrete',
        name: 'Staircase', kind: 'static', type: 'fixed', mesh: grp(...meshes),
      });
    },
  },

  ladder: {
    name: 'Ladder', category: 'building', icon: '🪜',
    desc: 'A wooden ladder — flimsy and very flammable.',
    spawn: (position, opts = {}) => {
      const H = 3.4, rails = M(0xa9773f, { roughness: 0.9 });
      const shapes = [
        { shape: { type: 'box', size: [0.1, H, 0.1] }, offset: [-0.35, H / 2, 0] },
        { shape: { type: 'box', size: [0.1, H, 0.1] }, offset: [0.35, H / 2, 0] },
      ];
      const meshes = [mkBox(0.1, H, 0.1, rails, [-0.35, H / 2, 0]), mkBox(0.1, H, 0.1, rails, [0.35, H / 2, 0])];
      for (let i = 0; i < 8; i++) {
        const y = 0.3 + i * 0.4;
        shapes.push({ shape: { type: 'box', size: [0.8, 0.07, 0.07] }, offset: [0, y, 0] });
        meshes.push(mkBox(0.8, 0.07, 0.07, rails, [0, y, 0]));
      }
      return Game.createEntity({
        shapes, position, quaternion: opts.quaternion, material: 'wood',
        name: 'Ladder', kind: 'prop', mesh: grp(...meshes),
      });
    },
  },

  trampoline: {
    name: 'Trampoline', category: 'building', icon: '🤸',
    desc: 'Rubber mat that flings anything that lands on it.',
    spawn: (position) => {
      const frame = M(0x3a3f46, { roughness: 0.5, metalness: 0.7 });
      const shapes = [{ shape: { type: 'box', size: [3, 0.18, 3] }, offset: [0, 0.7, 0] }];
      const meshes = [mkBox(3, 0.18, 3, M(0x22262b, { roughness: 0.95 }), [0, 0.7, 0]),
      mkTorus(1.62, 0.09, frame, [0, 0.72, 0], [Math.PI / 2, 0, 0], 26)];
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
        shapes.push({ shape: { type: 'box', size: [0.14, 0.7, 0.14] }, offset: [sx * 1.35, 0.35, sz * 1.35] });
        meshes.push(mkBox(0.14, 0.7, 0.14, frame, [sx * 1.35, 0.35, sz * 1.35]));
      }
      return Game.createEntity({
        shapes, position, material: 'rubber', name: 'Trampoline', kind: 'static', type: 'fixed',
        mesh: grp(...meshes),
      });
    },
  },

  seesaw: {
    name: 'Seesaw', category: 'building', icon: '🛝',
    desc: 'A hinged plank on a wedge — great for launching bodies.',
    spawn: (position) => {
      const pivot = Game.createEntity({
        shapes: [{ shape: { type: 'box', size: [0.5, 0.5, 0.9] } }],
        position: { x: position.x, y: position.y + 0.25, z: position.z },
        material: 'metal', name: 'Seesaw Pivot', kind: 'static', type: 'fixed',
        mesh: grp(
          mkCone(0.45, 0.5, M(0x5c626a, { roughness: 0.5, metalness: 0.8 }), [0, 0, 0], null, 4),
          mkCyl(0.09, 1.0, M(0x8a9099, { roughness: 0.3, metalness: 0.95 }), [0, 0.25, 0], [Math.PI / 2, 0, 0]),
        ),
      });
      const plank = Game.createEntity({
        shape: { type: 'box', size: [5, 0.18, 0.9] },
        position: { x: position.x, y: position.y + 0.55, z: position.z },
        material: 'wood', name: 'Seesaw Plank', kind: 'prop',
        mesh: grp(
          mkBox(5, 0.18, 0.9, M(0xa9773f, { roughness: 0.9 })),
          mkBox(0.9, 0.2, 0.92, M(0xc0392b, { roughness: 0.8 }), [-2.0, 0.01, 0]),
          mkBox(0.9, 0.2, 0.92, M(0x2980b9, { roughness: 0.8 }), [2.0, 0.01, 0]),
        ),
      });
      revoluteJoint(pivot, plank, [0, 0.25, 0], [0, -0.09, 0], [0, 0, 1]);
      return [pivot, plank];
    },
  },

  chain: {
    name: 'Chain', category: 'building', icon: '⛓️',
    desc: 'A hanging chain of jointed steel links.',
    spawn: (position, opts = {}) => {
      const n = clamp(opts.links ?? 10, 2, 24), step = 0.26, out = [];
      const mtl = M(0x9aa2ab, { roughness: 0.35, metalness: 0.92 });
      for (let i = 0; i < n; i++) {
        const yaw = i % 2 ? 0 : Math.PI / 2;
        const e = Game.createEntity({
          shapes: [{ shape: { type: 'box', size: [0.16, 0.28, 0.16] } }],
          position: { x: position.x, y: position.y - i * step, z: position.z },
          material: 'metal', name: 'Chain Link', kind: 'prop', density: 3,
          type: i === 0 && opts.anchored !== false ? 'fixed' : 'dynamic',
          mesh: grp(mkTorus(0.12, 0.035, mtl, [0, 0, 0], [Math.PI / 2, yaw, 0], 16)),
        });
        if (i > 0) sphericalJoint(out[i - 1], e, [0, -step / 2, 0], [0, step / 2, 0]);
        out.push(e);
      }
      return out;
    },
  },

  domino_set: {
    name: 'Dominoes', category: 'building', icon: '🁣',
    desc: 'A row of standing tiles waiting to topple.',
    spawn: (position, opts = {}) => {
      const n = clamp(opts.count ?? 12, 2, 40), gap = 0.42, out = [];
      const mtl = M(0xf0ece1, { roughness: 0.6 });
      const dot = M(0x24262a, { roughness: 0.7 });
      for (let i = 0; i < n; i++) {
        out.push(Game.createEntity({
          shape: { type: 'box', size: [0.36, 0.7, 0.09] },
          position: { x: position.x, y: position.y + 0.35, z: position.z + i * gap },
          material: 'plastic', name: 'Domino', kind: 'prop',
          mesh: grp(
            mkBox(0.36, 0.7, 0.09, mtl),
            mkBox(0.3, 0.015, 0.095, dot, [0, 0, 0]),
            mkSph(0.04, dot, [0, 0.18, 0.05], 8),
            mkSph(0.04, dot, [0, -0.18, 0.05], 8),
          ),
        }));
      }
      return out;
    },
  },
};

export default PROPS;
