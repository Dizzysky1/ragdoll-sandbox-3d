// src/items/nature.js
// Terrain scatter and environmental volumes (water, lava, tornado, meteors).
import * as THREE from 'three';
import { Game } from '../game.js';
import { entitiesInSphere } from '../physics.js';
import {
  M, mkBox, mkCyl, mkTaper, mkSph, mkIco, mkCone, mkTorus, grp, qEuler, quatEuler,
  FWD, UP, dirOf, pointOf, toLocal, applyKnock, applyAccel, clamp, rnd, throttle,
} from './props.js';

const ROCK = (c = 0x7b7d78) => M(c, { roughness: 1, metalness: 0 });
const BARK = () => M(0x6a4a2c, { roughness: 0.95 });
const LEAF = (c = 0x3f7d34) => M(c, { roughness: 0.95 });

function lumpyRock(r, mtl, pos, detail = 0) {
  const m = mkIco(r, mtl, pos, detail);
  m.scale.set(rnd(0.85, 1.2), rnd(0.7, 1.05), rnd(0.85, 1.2));
  m.rotation.set(rnd(0, 6), rnd(0, 6), rnd(0, 6));
  return m;
}

export const NATURE = {
  boulder: {
    name: 'Boulder', category: 'nature', icon: '🪨',
    desc: 'A massive lump of stone.',
    spawn: (position, opts = {}) => {
      const r = opts.radius ?? 0.95;
      return Game.createEntity({
        shape: { type: 'sphere', radius: r * 0.92 },
        position: { x: position.x, y: position.y + r, z: position.z },
        material: 'concrete', name: 'Boulder', kind: 'prop',
        mesh: grp(
          lumpyRock(r, ROCK(0x6f716c), null, 1),
          lumpyRock(r * 0.45, ROCK(0x82847e), [r * 0.5, r * 0.35, -r * 0.3], 0),
        ),
      });
    },
  },

  rock_small: {
    name: 'Rock', category: 'nature', icon: '🥔',
    desc: 'A throwable chunk of stone.',
    spawn: (position) => Game.createEntity({
      shape: { type: 'sphere', radius: 0.24 },
      position: { x: position.x, y: position.y + 0.25, z: position.z },
      material: 'concrete', name: 'Rock', kind: 'prop',
      mesh: grp(lumpyRock(0.27, ROCK(0x74766f), null, 0)),
    }),
  },

  tree: {
    name: 'Tree', category: 'nature', icon: '🌲',
    desc: 'Trunk and canopy — topples and burns beautifully.',
    spawn: (position, opts = {}) => {
      const h = opts.height ?? 4.2;
      const trunkH = h * 0.62;
      return Game.createEntity({
        shapes: [
          { shape: { type: 'cylinder', radius: 0.26, halfHeight: trunkH / 2 }, offset: [0, trunkH / 2, 0] },
          { shape: { type: 'sphere', radius: 1.25 }, offset: [0, trunkH + 0.9, 0] },
          { shape: { type: 'sphere', radius: 0.85 }, offset: [0.75, trunkH + 0.3, 0.3] },
          { shape: { type: 'sphere', radius: 0.8 }, offset: [-0.6, trunkH + 0.5, -0.55] },
        ],
        position, material: 'wood', name: 'Tree', kind: 'prop', health: 420,
        mesh: (() => {
          const g = grp(
            mkTaper(0.2, 0.34, trunkH, BARK(), [0, trunkH / 2, 0], null, 10),
            mkCyl(0.42, 0.2, BARK(), [0, 0.08, 0], null, 10),
          );
          g.add(lumpyRock(1.3, LEAF(0x3f7d34), [0, trunkH + 0.9, 0], 1));
          g.add(lumpyRock(0.9, LEAF(0x4a8d3c), [0.75, trunkH + 0.3, 0.3], 0));
          g.add(lumpyRock(0.85, LEAF(0x356b2b), [-0.6, trunkH + 0.5, -0.55], 0));
          for (const a of [0.6, 2.4, 4.5]) {
            g.add(mkCyl(0.07, 0.9, BARK(), [Math.cos(a) * 0.3, trunkH * 0.75, Math.sin(a) * 0.3], [Math.sin(a) * 0.6, 0, Math.cos(a) * 0.6], 6));
          }
          return g;
        })(),
      });
    },
  },

  bush: {
    name: 'Bush', category: 'nature', icon: '🌿',
    desc: 'A dry shrub — instant kindling.',
    spawn: (position) => Game.createEntity({
      shapes: [{ shape: { type: 'sphere', radius: 0.62 }, offset: [0, 0.55, 0] }],
      position, material: 'wood', name: 'Bush', kind: 'prop', density: 0.25, health: 60,
      mesh: (() => {
        const g = new THREE.Group();
        g.add(lumpyRock(0.55, LEAF(0x4d7a33), [0, 0.55, 0], 0));
        g.add(lumpyRock(0.34, LEAF(0x5e8f3d), [0.34, 0.42, 0.2], 0));
        g.add(lumpyRock(0.3, LEAF(0x3d6329), [-0.3, 0.48, -0.22], 0));
        g.add(mkCyl(0.06, 0.3, BARK(), [0, 0.15, 0], null, 6));
        return g;
      })(),
    }),
  },

  log: {
    name: 'Log', category: 'nature', icon: '🪵',
    desc: 'A felled trunk that rolls and burns.',
    spawn: (position, opts = {}) => Game.createEntity({
      shapes: [{ shape: { type: 'cylinder', radius: 0.35, halfHeight: 1.1 }, rot: qEuler(0, 0, Math.PI / 2) }],
      position: { x: position.x, y: position.y + 0.36, z: position.z }, quaternion: opts.quaternion,
      material: 'wood', name: 'Log', kind: 'prop',
      mesh: grp(
        mkCyl(0.35, 2.2, BARK(), [0, 0, 0], [0, 0, Math.PI / 2], 14),
        mkCyl(0.355, 0.06, M(0xc7a273, { roughness: 0.9 }), [1.1, 0, 0], [0, 0, Math.PI / 2], 14),
        mkCyl(0.355, 0.06, M(0xc7a273, { roughness: 0.9 }), [-1.1, 0, 0], [0, 0, Math.PI / 2], 14),
        mkCyl(0.09, 0.5, BARK(), [0.3, 0.3, 0.1], [0.4, 0, 0.9], 6),
      ),
    }),
  },

  ice_block: {
    name: 'Ice Slab', category: 'nature', icon: '🧊',
    desc: 'A huge frictionless slab of ice.',
    spawn: (position, opts = {}) => Game.createEntity({
      shape: { type: 'box', size: [2.4, 1.0, 2.4] },
      position: { x: position.x, y: position.y + 0.5, z: position.z }, quaternion: opts.quaternion,
      material: 'ice', name: 'Ice Slab', kind: 'prop',
      mesh: (() => {
        const ice = M(0xb6e6f7, { roughness: 0.08, metalness: 0.05, transparent: true, opacity: 0.55 });
        const g = grp(mkBox(2.4, 1.0, 2.4, ice));
        g.add(mkBox(1.2, 0.3, 1.2, M(0xdff4ff, { roughness: 0.05, transparent: true, opacity: 0.4 }), [0.3, 0.55, -0.2]));
        g.add(mkBox(0.7, 0.25, 0.7, M(0xdff4ff, { roughness: 0.05, transparent: true, opacity: 0.4 }), [-0.6, 0.5, 0.5]));
        return g;
      })(),
    }),
  },

  water_pool: {
    name: 'Water Pool', category: 'nature', icon: '💧',
    desc: 'Floats bodies, puts out fires, drags things down.',
    spawn(position, opts = {}) {
      const W = opts.size ?? 8, D = opts.depth ?? 2;
      const e = Game.createEntity({
        shape: { type: 'box', size: [W, D, W] },
        position: { x: position.x, y: position.y - D / 2 + 0.05, z: position.z },
        material: 'plastic', name: 'Water', kind: 'static', type: 'fixed', sensor: true,
        destructible: false,
        mesh: (() => {
          const water = M(0x2b7fbf, { roughness: 0.08, metalness: 0.2, transparent: true, opacity: 0.55 });
          const g = grp(mkBox(W, D, W, water));
          g.add(mkBox(W * 1.01, 0.04, W * 1.01, M(0x8fd0f0, { roughness: 0.05, transparent: true, opacity: 0.35 }), [0, D / 2 - 0.02, 0]));
          return g;
        })(),
      });
      const st = { acc: 0, hx: W / 2, hy: D / 2, hz: W / 2 };
      e.userData.machine = { type: 'water', state: st };
      e.onUpdate = (dt) => {
        const step = throttle(st, dt, 0.05);
        if (!step) return;
        const c = e.position;
        for (const t of entitiesInSphere(c, W * 0.85)) {
          if (t === e || t.removed || t.isStatic) continue;
          const lp = toLocal(e, t.position);
          if (Math.abs(lp.x) > st.hx || Math.abs(lp.z) > st.hz || lp.y > st.hy || lp.y < -st.hy - 1.5) continue;
          const depth = clamp((st.hy - lp.y) / (st.hy * 2), 0, 1);
          if (t.burning) { t.extinguish?.(); Game.fx?.smoke?.(t.position, 0.6); }
          t.temperature = Math.min(t.temperature, 22);
          t.wet = 1;
          applyAccel(t, UP, 30 * depth, step);
          const v = t.velocity;
          const s = v.length();
          if (s > 0.05) applyAccel(t, v.divideScalar(s).negate(), Math.min(s * 2.6, 26), step);
          if (s > 3 && Math.random() < 0.3) Game.fx?.dust?.(t.position, 3);
        }
      };
      return e;
    },
  },

  lava_pool: {
    name: 'Lava Pool', category: 'nature', icon: '🌋',
    desc: 'Molten rock — ignites and melts anything that falls in.',
    spawn(position, opts = {}) {
      const W = opts.size ?? 7, D = opts.depth ?? 1.6;
      const e = Game.createEntity({
        shape: { type: 'box', size: [W, D, W] },
        position: { x: position.x, y: position.y - D / 2 + 0.05, z: position.z },
        material: 'concrete', name: 'Lava', kind: 'static', type: 'fixed', sensor: true,
        destructible: false,
        mesh: (() => {
          const lava = M(0xd8471c, { roughness: 0.55, metalness: 0.1, emissive: 0x7a1c05 });
          const g = grp(mkBox(W, D, W, lava));
          g.add(mkBox(W * 1.01, 0.05, W * 1.01, M(0xffa23a, { roughness: 0.4, emissive: 0xc23c08 }), [0, D / 2 - 0.02, 0]));
          for (let i = 0; i < 6; i++) {
            g.add(mkBox(rnd(0.5, 1.4), 0.06, rnd(0.5, 1.4), M(0x2b2320, { roughness: 1 }),
              [rnd(-W / 2 + 1, W / 2 - 1), D / 2, rnd(-W / 2 + 1, W / 2 - 1)]));
          }
          return g;
        })(),
      });
      const st = { acc: 0, hx: W / 2, hy: D / 2, hz: W / 2 };
      e.userData.machine = { type: 'lava', state: st };
      e.onUpdate = (dt) => {
        const step = throttle(st, dt, 0.08);
        if (!step) return;
        const c = e.position;
        if (Math.random() < 0.35) Game.fx?.smoke?.(new THREE.Vector3(c.x + rnd(-W / 3, W / 3), c.y + st.hy, c.z + rnd(-W / 3, W / 3)), 0.4);
        for (const t of entitiesInSphere(c, W * 0.85)) {
          if (t === e || t.removed || t.isStatic) continue;
          const lp = toLocal(e, t.position);
          if (Math.abs(lp.x) > st.hx || Math.abs(lp.z) > st.hz || lp.y > st.hy || lp.y < -st.hy - 1.5) continue;
          t.ignite?.(1.5);
          t.temperature = Math.max(t.temperature, 900);
          t.damage(55 * step, { type: 'fire', point: t.position, normal: UP.clone(), source: e });
          applyAccel(t, UP, 16, step);
          Game.fx?.spark?.(t.position, UP, 2);
        }
      };
      return e;
    },
  },

  tornado: {
    name: 'Tornado', category: 'nature', icon: '🌪️',
    desc: 'A vortex that rips everything nearby into the air.',
    spawn(position, opts = {}) {
      const R = opts.radius ?? 11;
      const funnel = new THREE.Group();
      funnel.name = 'funnel';
      const mtl = M(0x9aa0a6, { roughness: 1, transparent: true, opacity: 0.28 });
      for (let i = 0; i < 6; i++) {
        const y = 1 + i * 2.2;
        const r = 0.8 + i * 0.8;
        const ring = mkTorus(r, 0.22, mtl, [rnd(-0.3, 0.3), y, rnd(-0.3, 0.3)], [Math.PI / 2, 0, 0], 18);
        funnel.add(ring);
      }
      const e = Game.createEntity({
        shape: { type: 'cylinder', radius: 0.6, halfHeight: 0.15 },
        position: { x: position.x, y: position.y + 0.15, z: position.z },
        material: 'metal', name: 'Tornado', kind: 'static', type: 'fixed', destructible: false,
        mesh: grp(
          mkCyl(0.7, 0.3, M(0x3a3f46, { roughness: 0.6, metalness: 0.7 }), [0, 0, 0], null, 16),
          mkTorus(0.7, 0.06, M(0x9fe6ff, { roughness: 0.3, emissive: 0x226688 }), [0, 0.16, 0], [Math.PI / 2, 0, 0], 18),
          funnel,
        ),
      });
      const st = { acc: 0, R, on: true, spin: 0 };
      e.userData.machine = { type: 'tornado', state: st, toggle() { st.on = !st.on; } };
      e.onUpdate = (dt) => {
        if (!st.on) return;
        st.spin += dt * 3;
        funnel.rotation.y = st.spin;
        for (let i = 0; i < funnel.children.length; i++) {
          const c = funnel.children[i];
          c.position.x = Math.cos(st.spin * 1.4 + i) * (0.2 + i * 0.12);
          c.position.z = Math.sin(st.spin * 1.4 + i) * (0.2 + i * 0.12);
        }
        const step = throttle(st, dt, 0.05);
        if (!step) return;
        const c = e.position;
        for (const t of entitiesInSphere(c, st.R)) {
          if (t === e || t.removed || t.isStatic) continue;
          const to = t.position.sub(c);
          to.y = 0;
          const d = to.length();
          if (d > st.R || d < 0.001) continue;
          const radial = to.divideScalar(d);
          const tangential = new THREE.Vector3(-radial.z, 0, radial.x);
          const f = 1 - d / st.R;
          applyAccel(t, tangential, 36 * f, step);
          applyAccel(t, radial.clone().negate(), 16 * f, step);
          applyAccel(t, UP, 30 * f, step);
        }
      };
      return e;
    },
  },

  meteor_spawner: {
    name: 'Meteor Strike', category: 'nature', icon: '☄️',
    desc: 'Rains flaming rocks from the sky onto this spot.',
    spawn(position, opts = {}) {
      const e = Game.createEntity({
        shape: { type: 'cylinder', radius: 0.9, halfHeight: 0.08 },
        position: { x: position.x, y: position.y + 0.08, z: position.z },
        material: 'metal', name: 'Meteor Beacon', kind: 'static', type: 'fixed', destructible: false,
        mesh: grp(
          mkCyl(0.9, 0.16, M(0x2f3439, { roughness: 0.7, metalness: 0.6 }), null, null, 20),
          mkTorus(0.78, 0.06, M(0xff6622, { roughness: 0.4, emissive: 0x992200 }), [0, 0.1, 0], [Math.PI / 2, 0, 0], 20),
          mkCone(0.18, 0.4, M(0xff9944, { roughness: 0.4, emissive: 0xaa3300 }), [0, 0.28, 0], null, 10),
        ),
      });
      const st = { acc: 0, every: opts.every ?? 2.4, spread: opts.spread ?? 7, on: true };
      e.userData.machine = { type: 'meteor', state: st, toggle() { st.on = !st.on; } };
      e.onUpdate = (dt) => {
        if (!st.on) return;
        if (!throttle(st, dt, st.every)) return;
        const c = e.position;
        const r = rnd(0.6, 1.5);
        const from = {
          x: c.x + rnd(-st.spread, st.spread),
          y: c.y + rnd(26, 34),
          z: c.z + rnd(-st.spread, st.spread),
        };
        const m = Game.createEntity({
          shape: { type: 'sphere', radius: r },
          position: from, material: 'concrete', name: 'Meteor', kind: 'debris', ccd: true,
          linvel: { x: (c.x - from.x) * 0.6, y: -34, z: (c.z - from.z) * 0.6 },
          mesh: grp(
            lumpyRock(r, M(0x3a322c, { roughness: 1 }), null, 1),
            lumpyRock(r * 1.05, M(0xff7722, { roughness: 0.5, emissive: 0xaa2200, transparent: true, opacity: 0.5 }), null, 0),
          ),
        });
        m.ignite?.(1);
        let life = 0, done = false;
        const blow = () => {
          if (done || m.removed) return;
          done = true;
          const p = m.position;
          Game.systems?.explode?.(p, { radius: 5 + r * 3, power: 55, damage: 320, fire: true, source: m });
          Game.fx?.explosion?.(p, 5 + r * 3);
          Game.audio?.play?.('explosion');
          Game.systems?.igniteArea?.(p, 4 + r * 2);
          m.remove();
        };
        m.onUpdate = (dtt) => {
          life += dtt;
          Game.fx?.smoke?.(m.position, 0.6);
          if (life > 8) blow();
        };
        m.onTouch = () => blow();
        Game.audio?.play?.('fire');
      };
      return e;
    },
  },
};

export default NATURE;
