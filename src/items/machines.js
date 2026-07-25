// src/items/machines.js
// Autonomous contraptions: turrets, traps, saws, presses, emitters.
// All behaviour lives in entity.onUpdate / entity.onTouch and early-outs cheaply.
import * as THREE from 'three';
import { Game } from '../game.js';
import { raycast, entitiesInSphere, revoluteJoint } from '../physics.js';
import { meleeHit } from './weapons.js';
import {
  M, mkBox, mkCyl, mkTaper, mkSph, mkCone, mkTorus, grp, qEuler, quatEuler,
  FWD, UP, RIGHT, dirOf, pointOf, toLocal, applyKnock, applyAccel,
  clamp, rnd, throttle, nearestRagdollTarget,
} from './props.js';

const METAL = (c = 0x5c626a) => M(c, { roughness: 0.45, metalness: 0.85 });
const RUST = (c = 0x8a5a30) => M(c, { roughness: 0.85, metalness: 0.3 });
const HAZARD = () => M(0xd9a11c, { roughness: 0.7, metalness: 0.2 });

function isConductive(e) { return !!(e.material && e.material.conductive); }
function isMagnetic(e) {
  const k = e.materialKey;
  return k === 'metal' || k === 'aluminium' || k === 'gold';
}

/** Shared hitscan used by the turrets. */
function machineShot(src, from, dir, dmg, range, opts = {}) {
  const hit = raycast(from, dir, range, src);
  const to = hit ? hit.point : from.clone().addScaledVector(dir, range);
  Game.fx?.muzzleFlash?.(from, dir);
  Game.fx?.tracer?.(from, to);
  Game.audio?.play?.(opts.sound || 'shot');
  const t = hit && hit.entity;
  if (t) {
    t.damage(dmg, { type: opts.type || 'bullet', point: hit.point, normal: hit.normal, source: src });
    applyKnock(t, dir, opts.knock ?? 1.4, hit.point);
    Game.fx?.impact?.(hit.point, hit.normal, t.materialKey, dmg);
    if (t.material && t.material.gore) Game.fx?.blood?.(hit.point, dir, dmg * 0.6);
  }
  return hit;
}

/** Point a child mesh along a world direction, compensating for the body rotation. */
const _iq = new THREE.Quaternion();
function aimChild(e, child, worldDir) {
  const r = e.rb.rotation();
  _iq.set(r.x, r.y, r.z, r.w).invert();
  const local = worldDir.clone().applyQuaternion(_iq).normalize();
  child.quaternion.setFromUnitVectors(FWD, local);
}

// ─────────────────────────────────────────────────────────────────────────────

export const MACHINES = {
  turret: {
    name: 'Auto Turret', category: 'machines', icon: '🎯',
    desc: 'Tracks the nearest ragdoll and shoots it.',
    spawn(position, opts = {}) {
      const head = new THREE.Group();
      head.name = 'head';
      head.position.set(0, 0.86, 0);
      head.add(mkBox(0.34, 0.28, 0.42, METAL(0x4a5058)));
      head.add(mkCyl(0.045, 0.5, METAL(0x2f3439), [0.07, 0.02, -0.34], [Math.PI / 2, 0, 0], 12));
      head.add(mkCyl(0.045, 0.5, METAL(0x2f3439), [-0.07, 0.02, -0.34], [Math.PI / 2, 0, 0], 12));
      head.add(mkBox(0.1, 0.1, 0.1, M(0xc0392b, { roughness: 0.3, emissive: 0x661111 }), [0, 0.16, -0.16]));
      head.add(mkBox(0.24, 0.16, 0.14, METAL(0x33383e), [0, -0.18, 0.05]));

      const root = grp(
        mkCyl(0.44, 0.24, METAL(0x3a3f46), [0, 0.12, 0], null, 18),
        mkCyl(0.16, 0.56, METAL(0x5c626a), [0, 0.46, 0], null, 14),
        mkTorus(0.42, 0.05, HAZARD(), [0, 0.02, 0], [Math.PI / 2, 0, 0], 20),
        head,
      );

      const e = Game.createEntity({
        shapes: [
          { shape: { type: 'cylinder', radius: 0.44, halfHeight: 0.12 }, offset: [0, 0.12, 0] },
          { shape: { type: 'box', size: [0.36, 0.7, 0.4] }, offset: [0, 0.62, 0] },
        ],
        position, quaternion: opts.quaternion, material: 'metal',
        name: 'Auto Turret', kind: 'prop', type: opts.type || 'fixed', health: 500, mesh: root,
      });

      const st = { acc: 0, cd: 0, target: null, range: opts.range ?? 32 };
      e.userData.machine = { type: 'turret', state: st };
      e.onUpdate = (dt) => {
        if (st.cd > 0) st.cd -= dt;
        const pos = e.rb.translation();
        if (throttle(st, dt, 0.2)) {
          st.target = nearestRagdollTarget(pos, st.range);
        }
        const t = st.target;
        if (!t || t.removed) return;
        const from = pointOf(e, new THREE.Vector3(0, 0.88, 0));
        const tp = t.rb.translation();
        const dir = new THREE.Vector3(tp.x - from.x, tp.y - from.y, tp.z - from.z);
        const dist = dir.length();
        if (dist < 0.01 || dist > st.range) return;
        dir.divideScalar(dist);
        aimChild(e, head, dir);
        if (st.cd > 0) return;
        const origin = from.clone().addScaledVector(dir, 0.6);
        const los = raycast(origin, dir, st.range, e);
        if (!los || !los.entity || !los.entity.owner) return;
        st.cd = 0.16;
        machineShot(e, origin, dir, 26, st.range, { knock: 1.5 });
      };
      return e;
    },
  },

  flame_turret: {
    name: 'Flame Turret', category: 'machines', icon: '🔥',
    desc: 'Roasts anyone who wanders into its cone.',
    spawn(position, opts = {}) {
      const head = new THREE.Group();
      head.name = 'head';
      head.position.set(0, 0.8, 0);
      head.add(mkBox(0.3, 0.26, 0.36, METAL(0x8a3a1e)));
      head.add(mkCyl(0.055, 0.4, METAL(0x2f3439), [0, 0.01, -0.3], [Math.PI / 2, 0, 0], 12));
      head.add(mkTorus(0.07, 0.016, M(0xd9a11c, { roughness: 0.4, emissive: 0x552200 }), [0, 0.01, -0.5], [Math.PI / 2, 0, 0], 12));
      const root = grp(
        mkCyl(0.4, 0.22, METAL(0x3a3f46), [0, 0.11, 0], null, 16),
        mkCyl(0.14, 0.5, METAL(0x5c626a), [0, 0.42, 0], null, 12),
        mkCyl(0.1, 0.45, M(0xc0392b, { roughness: 0.6, metalness: 0.3 }), [0.22, 0.32, 0.2], null, 12),
        mkCyl(0.1, 0.45, M(0xd9a11c, { roughness: 0.6, metalness: 0.3 }), [-0.22, 0.32, 0.2], null, 12),
        head,
      );
      const e = Game.createEntity({
        shapes: [
          { shape: { type: 'cylinder', radius: 0.4, halfHeight: 0.11 }, offset: [0, 0.11, 0] },
          { shape: { type: 'box', size: [0.6, 0.7, 0.5] }, offset: [0, 0.6, 0.05] },
        ],
        position, quaternion: opts.quaternion, material: 'metal',
        name: 'Flame Turret', kind: 'prop', type: opts.type || 'fixed', health: 380, mesh: root,
      });
      const st = { acc: 0, target: null, range: opts.range ?? 12 };
      e.userData.machine = { type: 'flame_turret', state: st };
      e.onUpdate = (dt) => {
        const step = throttle(st, dt, 0.12);
        if (!step) return;
        const pos = e.rb.translation();
        st.target = nearestRagdollTarget(pos, st.range);
        const t = st.target;
        if (!t || t.removed) return;
        const from = pointOf(e, new THREE.Vector3(0, 0.82, 0));
        const tp = t.rb.translation();
        const dir = new THREE.Vector3(tp.x - from.x, tp.y - from.y, tp.z - from.z);
        const dist = dir.length() || 1;
        dir.divideScalar(dist);
        aimChild(e, head, dir);
        Game.fx?.smoke?.(from.clone().addScaledVector(dir, 1.2), 0.3);
        Game.fx?.spark?.(from.clone().addScaledVector(dir, 1.5), dir, 3);
        Game.audio?.play?.('fire');
        for (const o of entitiesInSphere(from, st.range)) {
          if (o === e || o.removed) continue;
          const to = o.position.sub(from);
          const d = to.length();
          if (d < 0.3 || d > st.range) continue;
          if (to.divideScalar(d).dot(dir) < 0.8) continue;
          o.ignite?.(1);
          o.temperature = Math.max(o.temperature, 300);
          o.damage(10 * step, { type: 'fire', point: o.position, normal: dir.clone().negate(), source: e });
        }
      };
      return e;
    },
  },

  sawblade: {
    name: 'Spinning Saw', category: 'machines', icon: '🪚',
    desc: 'A screaming circular blade that shreds anything nearby.',
    spawn(position, opts = {}) {
      const R = opts.radius ?? 0.75;
      const disc = M(0xc9d0d7, { roughness: 0.25, metalness: 0.95 });
      const g = grp(
        mkCyl(R, 0.05, disc, [0, 0, 0], null, 28),
        mkCyl(R * 0.28, 0.075, METAL(0x4a5058), [0, 0, 0], null, 16),
        mkCyl(R * 0.09, 0.14, METAL(0x2f3439), [0, 0, 0], null, 10),
      );
      const tm = M(0xe8eef4, { roughness: 0.15, metalness: 1 });
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        const tooth = mkBox(0.12, 0.055, 0.1, tm, [Math.cos(a) * R, 0, Math.sin(a) * R]);
        tooth.rotation.y = -a;
        g.add(tooth);
      }
      // body quaternion tips the Y-axis cylinder so the disc stands upright
      const q = quatEuler(Math.PI / 2, 0, 0);
      const e = Game.createEntity({
        shape: { type: 'cylinder', radius: R, halfHeight: 0.04 },
        position: { x: position.x, y: position.y + R * 0.9, z: position.z },
        quaternion: q, material: 'metal', name: 'Spinning Saw', kind: 'prop',
        type: 'kinematic', mesh: g, health: 600,
      });
      const base = new THREE.Quaternion(q.x, q.y, q.z, q.w);
      const spin = new THREE.Quaternion();
      const axis = new THREE.Vector3(0, 1, 0);
      const out = new THREE.Quaternion();
      const st = { acc: 0, ang: 0, rpm: opts.rpm ?? 26 };
      e.userData.machine = { type: 'sawblade', state: st };
      e.userData.melee = { sharpness: 1, damageMult: 2.4, _t: 0 };
      e.onUpdate = (dt) => {
        st.ang += dt * st.rpm;
        spin.setFromAxisAngle(axis, st.ang);
        out.copy(base).multiply(spin);
        e.rb.setNextKinematicRotation({ x: out.x, y: out.y, z: out.z, w: out.w });
        const step = throttle(st, dt, 0.05);
        if (!step) return;
        const c = e.position;
        for (const t of entitiesInSphere(c, R + 0.25)) {
          if (t === e || t.removed || t.isStatic) continue;
          const lp = toLocal(e, t.position);
          if (Math.abs(lp.y) > 0.4) continue;
          t.damage(200 * step, { type: 'sharp', point: t.position, normal: UP.clone(), source: e });
          const tang = new THREE.Vector3(-lp.z, 0, lp.x);
          const w = dirOf(e, tang.normalize());
          applyKnock(t, w, 3.5 * step * 10, t.position);
          if (t.material && t.material.gore) Game.fx?.blood?.(t.position, w, 10);
          else Game.fx?.spark?.(t.position, UP, 3);
          Game.audio?.play?.('saw');
        }
      };
      return e;
    },
  },

  crusher: {
    name: 'Hydraulic Press', category: 'machines', icon: '🗜️',
    desc: 'A piston that cycles down and flattens whatever is underneath.',
    spawn(position, opts = {}) {
      const frameMeshes = [
        mkBox(2.6, 0.3, 2.0, METAL(0x4a5058), [0, 0.15, 0]),
        mkBox(0.28, 3.2, 0.28, METAL(0x3a3f46), [-1.1, 1.6, 0]),
        mkBox(0.28, 3.2, 0.28, METAL(0x3a3f46), [1.1, 1.6, 0]),
        mkBox(2.6, 0.34, 0.6, METAL(0x4a5058), [0, 3.35, 0]),
        mkBox(2.62, 0.1, 2.02, HAZARD(), [0, 0.31, 0]),
      ];
      const frame = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [2.6, 0.3, 2.0] }, offset: [0, 0.15, 0] },
          { shape: { type: 'box', size: [0.28, 3.2, 0.28] }, offset: [-1.1, 1.6, 0] },
          { shape: { type: 'box', size: [0.28, 3.2, 0.28] }, offset: [1.1, 1.6, 0] },
          { shape: { type: 'box', size: [2.6, 0.34, 0.6] }, offset: [0, 3.35, 0] },
        ],
        position, material: 'metal', name: 'Press Frame', kind: 'static', type: 'fixed',
        mesh: grp(...frameMeshes),
      });
      const topY = position.y + 2.6;
      const piston = Game.createEntity({
        shape: { type: 'box', size: [1.9, 0.5, 1.7] },
        position: { x: position.x, y: topY, z: position.z },
        material: 'metal', name: 'Press Ram', kind: 'prop', type: 'kinematic',
        mesh: grp(
          mkBox(1.9, 0.5, 1.7, METAL(0x6a7078)),
          mkBox(1.92, 0.12, 1.72, HAZARD(), [0, -0.25, 0]),
          mkCyl(0.16, 1.2, METAL(0x8f959d), [-0.6, 0.7, 0], null, 12),
          mkCyl(0.16, 1.2, METAL(0x8f959d), [0.6, 0.7, 0], null, 12),
        ),
      });
      const st = { t: 0, acc: 0 };
      piston.userData.machine = { type: 'crusher', state: st };
      piston.onUpdate = (dt) => {
        st.t += dt;
        const y = position.y + 1.75 + Math.cos(st.t * 1.5) * 1.15;
        piston.rb.setNextKinematicTranslation({ x: position.x, y, z: position.z });
      };
      piston.onTouch = (o) => {
        if (!o || o.isStatic || o.removed) return;
        const down = Math.sin(st.t * 1.5) > 0;
        if (!down) return;
        o.damage(70, { type: 'blunt', point: o.position, normal: UP.clone(), source: piston });
        if (o.material && o.material.gore) Game.fx?.blood?.(o.position, UP, 14);
        Game.audio?.play?.('thud');
      };
      return [frame, piston];
    },
  },

  conveyor: {
    name: 'Conveyor Belt', category: 'machines', icon: '🛞',
    desc: 'Drags anything resting on it steadily along.',
    spawn(position, opts = {}) {
      const L = 5, W = 1.4;
      const meshes = [
        mkBox(L, 0.26, W, M(0x24272b, { roughness: 0.95 }), [0, 0.6, 0]),
        mkBox(L + 0.1, 0.1, W + 0.14, METAL(0x4a5058), [0, 0.42, 0]),
      ];
      for (const sx of [-1, 1]) {
        meshes.push(mkCyl(0.18, W + 0.1, METAL(0x6a7078), [sx * (L / 2 - 0.05), 0.6, 0], [Math.PI / 2, 0, 0], 14));
        for (const sz of [-1, 1]) meshes.push(mkBox(0.14, 0.48, 0.14, METAL(0x3a3f46), [sx * (L / 2 - 0.3), 0.24, sz * (W / 2 - 0.1)]));
      }
      for (let i = -2; i <= 2; i++) meshes.push(mkBox(0.06, 0.29, W, HAZARD(), [i * 0.9, 0.6, 0]));

      const e = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [L, 0.26, W] }, offset: [0, 0.6, 0] },
          { shape: { type: 'box', size: [L, 0.48, 0.14] }, offset: [0, 0.24, 0] },
        ],
        position, quaternion: opts.quaternion, material: 'rubber',
        name: 'Conveyor Belt', kind: 'static', type: 'fixed', mesh: grp(...meshes),
      });
      const st = { acc: 0, speed: opts.speed ?? 5 };
      e.userData.machine = { type: 'conveyor', state: st, reverse() { st.speed = -st.speed; } };
      e.onUpdate = (dt) => {
        const step = throttle(st, dt, 0.05);
        if (!step) return;
        const c = e.position;
        const along = dirOf(e, RIGHT);
        for (const t of entitiesInSphere(c, 3.6)) {
          if (t === e || t.removed || t.isStatic) continue;
          const lp = toLocal(e, t.position);
          if (Math.abs(lp.x) > L / 2 + 0.3 || Math.abs(lp.z) > W / 2 + 0.4) continue;
          if (lp.y < 0.55 || lp.y > 1.6) continue;
          const cur = t.velocity.dot(along);
          const delta = st.speed - cur;
          if (Math.abs(delta) < 0.05) continue;
          applyKnock(t, along, clamp(delta, -8 * step * 12, 8 * step * 12), null);
        }
      };
      return e;
    },
  },

  catapult: {
    name: 'Launch Pad', category: 'machines', icon: '🚀',
    desc: 'Anything touching it gets flung across the map.',
    spawn(position, opts = {}) {
      const e = Game.createEntity({
        shapes: [{ shape: { type: 'box', size: [2.2, 0.3, 2.2] }, offset: [0, 0.15, 0] }],
        position, quaternion: opts.quaternion, material: 'metal',
        name: 'Launch Pad', kind: 'static', type: 'fixed',
        mesh: (() => {
          const g = grp(mkBox(2.2, 0.3, 2.2, METAL(0x3a3f46), [0, 0.15, 0]));
          g.add(mkBox(2.0, 0.08, 2.0, M(0xd9a11c, { roughness: 0.5, emissive: 0x3a2a00 }), [0, 0.32, 0]));
          for (let i = 0; i < 3; i++) {
            g.add(mkCone(0.16, 0.3, M(0xc0392b, { roughness: 0.5 }), [0, 0.45, -0.6 + i * 0.6], [0, 0, 0], 8));
          }
          return g;
        })(),
      });
      const st = { cd: 0, power: opts.power ?? 26 };
      e.userData.machine = { type: 'catapult', state: st };
      e.onUpdate = (dt) => { if (st.cd > 0) st.cd -= dt; };
      e.onTouch = (o) => {
        if (!o || o.isStatic || o.removed || st.cd > 0) return;
        st.cd = 0.35;
        const up = dirOf(e, UP);
        const fwd = dirOf(e, FWD);
        const d = up.multiplyScalar(1).addScaledVector(fwd, 0.45).normalize();
        applyKnock(o, d, st.power, null);
        Game.fx?.dust?.(o.position, 8);
        Game.audio?.play?.('thud');
      };
      return e;
    },
  },

  tesla_coil: {
    name: 'Tesla Coil', category: 'machines', icon: '⚡',
    desc: 'Arcs lightning into anything conductive nearby.',
    spawn(position, opts = {}) {
      const e = Game.createEntity({
        shapes: [
          { shape: { type: 'cylinder', radius: 0.5, halfHeight: 0.15 }, offset: [0, 0.15, 0] },
          { shape: { type: 'cylinder', radius: 0.24, halfHeight: 0.8 }, offset: [0, 1.1, 0] },
          { shape: { type: 'sphere', radius: 0.4 }, offset: [0, 2.1, 0] },
        ],
        position, material: 'metal', name: 'Tesla Coil', kind: 'prop', type: opts.type || 'fixed', health: 300,
        mesh: (() => {
          const g = grp(
            mkCyl(0.5, 0.3, METAL(0x3a3f46), [0, 0.15, 0], null, 16),
            mkCyl(0.22, 1.6, M(0x8a5c30, { roughness: 0.6, metalness: 0.4 }), [0, 1.1, 0], null, 14),
            mkTorus(0.4, 0.14, M(0xc9c9d2, { roughness: 0.2, metalness: 1 }), [0, 2.1, 0], [Math.PI / 2, 0, 0], 22),
            mkSph(0.18, M(0x9fe6ff, { roughness: 0.15, emissive: 0x2288cc }), [0, 2.1, 0], 12),
          );
          for (let i = 0; i < 12; i++) g.add(mkTorus(0.23, 0.02, M(0xc47a2c, { roughness: 0.4, metalness: 0.9 }), [0, 0.45 + i * 0.11, 0], [Math.PI / 2, 0, 0], 16));
          return g;
        })(),
      });
      const st = { acc: 0, range: opts.range ?? 7, power: opts.power ?? 28 };
      e.userData.machine = { type: 'tesla', state: st };
      e.onUpdate = (dt) => {
        const step = throttle(st, dt, 0.28);
        if (!step) return;
        const top = pointOf(e, new THREE.Vector3(0, 2.1, 0));
        let n = 0;
        for (const t of entitiesInSphere(top, st.range)) {
          if (t === e || t.removed || n >= 3) continue;
          if (!isConductive(t)) continue;
          n++;
          Game.systems?.shock?.(t, st.power);
          Game.fx?.shockArc?.(top, t.position);
          Game.fx?.spark?.(t.position, UP, 3);
          t.damage(6, { type: 'shock', point: t.position, normal: UP.clone(), source: e });
        }
        if (n > 0) Game.audio?.play?.('electric');
      };
      return e;
    },
  },

  battery: {
    name: 'Battery', category: 'machines', icon: '🔋',
    desc: 'Electrifies anything conductive that touches it.',
    spawn(position, opts = {}) {
      const e = Game.createEntity({
        shape: { type: 'box', size: [0.6, 0.5, 0.4] },
        position: { x: position.x, y: position.y + 0.25, z: position.z }, quaternion: opts.quaternion,
        material: 'metal', name: 'Battery', kind: 'prop', health: 120,
        mesh: grp(
          mkBox(0.6, 0.5, 0.4, M(0x1d2a3a, { roughness: 0.6, metalness: 0.3 })),
          mkBox(0.6, 0.1, 0.4, M(0x2b3f57, { roughness: 0.5 }), [0, 0.2, 0]),
          mkCyl(0.06, 0.1, M(0xc0392b, { roughness: 0.3, metalness: 0.9 }), [0.17, 0.3, 0], null, 10),
          mkCyl(0.06, 0.1, M(0x2b2f34, { roughness: 0.3, metalness: 0.9 }), [-0.17, 0.3, 0], null, 10),
          mkBox(0.3, 0.16, 0.02, M(0xd9a11c, { roughness: 0.6 }), [0, 0, 0.21]),
        ),
      });
      const st = { cd: 0 };
      e.userData.machine = { type: 'battery', state: st };
      e.onUpdate = (dt) => { if (st.cd > 0) st.cd -= dt; };
      e.onTouch = (o) => {
        if (!o || o.removed || st.cd > 0 || !isConductive(o)) return;
        st.cd = 0.2;
        Game.systems?.shock?.(o, 34);
        Game.fx?.shockArc?.(e.position, o.position);
        Game.audio?.play?.('electric');
        o.damage(5, { type: 'shock', point: o.position, normal: UP.clone(), source: e });
      };
      return e;
    },
  },

  live_wire: {
    name: 'Live Wire', category: 'machines', icon: '🔌',
    desc: 'A bare cable carrying a very unhealthy current.',
    spawn(position, opts = {}) {
      const e = Game.createEntity({
        shapes: [{ shape: { type: 'cylinder', radius: 0.06, halfHeight: 1.5 }, rot: qEuler(0, 0, Math.PI / 2) }],
        position: { x: position.x, y: position.y + 0.1, z: position.z }, quaternion: opts.quaternion,
        material: 'metal', name: 'Live Wire', kind: 'prop', health: 60,
        mesh: (() => {
          const g = grp(mkCyl(0.055, 3, M(0x2b2f34, { roughness: 0.9 }), [0, 0, 0], [0, 0, Math.PI / 2], 10));
          for (let i = -1; i <= 1; i++) g.add(mkCyl(0.07, 0.3, M(0xd9a11c, { roughness: 0.7 }), [i * 0.9, 0, 0], [0, 0, Math.PI / 2], 10));
          g.add(mkCyl(0.045, 0.36, M(0xc9c9d2, { roughness: 0.2, metalness: 1 }), [1.5, 0, 0], [0, 0, Math.PI / 2], 10));
          g.add(mkCyl(0.045, 0.36, M(0xc9c9d2, { roughness: 0.2, metalness: 1 }), [-1.5, 0, 0], [0, 0, Math.PI / 2], 10));
          return g;
        })(),
      });
      const st = { acc: 0, cd: 0 };
      e.userData.machine = { type: 'wire', state: st };
      e.onUpdate = (dt) => {
        if (st.cd > 0) st.cd -= dt;
        const step = throttle(st, dt, 0.4);
        if (step && Math.random() < 0.5) {
          const a = pointOf(e, new THREE.Vector3(rnd(-1.4, 1.4), 0, 0));
          Game.fx?.spark?.(a, UP, 2);
        }
      };
      e.onTouch = (o) => {
        if (!o || o.removed || st.cd > 0 || !isConductive(o)) return;
        st.cd = 0.15;
        Game.systems?.shock?.(o, 40);
        Game.fx?.shockArc?.(e.position, o.position);
        Game.audio?.play?.('electric');
        o.damage(8, { type: 'shock', point: o.position, normal: UP.clone(), source: e });
      };
      return e;
    },
  },

  fan: {
    name: 'Industrial Fan', category: 'machines', icon: '🌬️',
    desc: 'Blasts a cone of wind that shoves everything away.',
    spawn(position, opts = {}) {
      const blades = new THREE.Group();
      blades.name = 'blades';
      blades.position.set(0, 1.05, -0.12);
      for (let i = 0; i < 4; i++) {
        const b = mkBox(0.62, 0.16, 0.05, METAL(0x9aa1a8));
        b.rotation.z = (i / 4) * Math.PI * 2;
        b.position.set(Math.cos((i / 4) * Math.PI * 2) * 0.34, Math.sin((i / 4) * Math.PI * 2) * 0.34, 0);
        blades.add(b);
      }
      blades.add(mkCyl(0.14, 0.16, METAL(0x4a5058), [0, 0, 0], [Math.PI / 2, 0, 0], 12));

      const root = grp(
        mkBox(0.9, 0.16, 0.9, METAL(0x3a3f46), [0, 0.08, 0]),
        mkCyl(0.1, 0.9, METAL(0x5c626a), [0, 0.55, 0], null, 10),
        mkTorus(0.72, 0.08, METAL(0x6a7078), [0, 1.05, -0.1], [0, 0, 0], 22),
        mkTorus(0.5, 0.03, METAL(0x8f959d), [0, 1.05, -0.1], [0, 0, 0], 20),
        blades,
      );
      const e = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [0.9, 0.16, 0.9] }, offset: [0, 0.08, 0] },
          { shape: { type: 'cylinder', radius: 0.75, halfHeight: 0.14 }, offset: [0, 1.05, -0.1], rot: qEuler(Math.PI / 2, 0, 0) },
        ],
        position, quaternion: opts.quaternion, material: 'metal',
        name: 'Industrial Fan', kind: 'prop', type: opts.type || 'fixed', health: 240, mesh: root,
      });
      const st = { acc: 0, range: opts.range ?? 14, power: opts.power ?? 26, on: true };
      e.userData.machine = { type: 'fan', state: st, toggle() { st.on = !st.on; } };
      e.onUpdate = (dt) => {
        if (!st.on) return;
        blades.rotation.z += dt * 22;
        const step = throttle(st, dt, 0.05);
        if (!step) return;
        const from = pointOf(e, new THREE.Vector3(0, 1.05, -0.2));
        const dir = dirOf(e, FWD);
        const mid = from.clone().addScaledVector(dir, st.range * 0.5);
        for (const t of entitiesInSphere(mid, st.range * 0.7)) {
          if (t === e || t.removed || t.isStatic) continue;
          const to = t.position.sub(from);
          const d = to.length();
          if (d < 0.3 || d > st.range) continue;
          const nd = to.divideScalar(d);
          const cone = nd.dot(dir);
          if (cone < 0.68) continue;
          applyAccel(t, dir, st.power * (1 - d / st.range) * cone, step);
        }
      };
      return e;
    },
  },

  magnet: {
    name: 'Electromagnet', category: 'machines', icon: '🧲',
    desc: 'Sucks in every metal object around it.',
    spawn(position, opts = {}) {
      const e = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [1.0, 0.3, 0.5] }, offset: [0, 1.35, 0] },
          { shape: { type: 'box', size: [0.32, 0.6, 0.5] }, offset: [-0.34, 0.9, 0] },
          { shape: { type: 'box', size: [0.32, 0.6, 0.5] }, offset: [0.34, 0.9, 0] },
          { shape: { type: 'cylinder', radius: 0.35, halfHeight: 0.6 }, offset: [0, 0.6, 0] },
        ],
        position, quaternion: opts.quaternion, material: 'metal',
        name: 'Electromagnet', kind: 'prop', type: opts.type || 'fixed', health: 340,
        mesh: grp(
          mkCyl(0.42, 0.2, METAL(0x3a3f46), [0, 0.1, 0], null, 16),
          mkCyl(0.16, 1.1, METAL(0x5c626a), [0, 0.65, 0], null, 12),
          mkBox(1.0, 0.3, 0.5, M(0xc0392b, { roughness: 0.5, metalness: 0.5 }), [0, 1.35, 0]),
          mkBox(0.32, 0.62, 0.5, M(0xc0392b, { roughness: 0.5, metalness: 0.5 }), [-0.34, 0.89, 0]),
          mkBox(0.32, 0.62, 0.5, M(0x2f3439, { roughness: 0.5, metalness: 0.7 }), [0.34, 0.89, 0]),
          mkBox(0.34, 0.1, 0.52, M(0x9aa1a8, { roughness: 0.2, metalness: 1 }), [-0.34, 0.55, 0]),
          mkBox(0.34, 0.1, 0.52, M(0x9aa1a8, { roughness: 0.2, metalness: 1 }), [0.34, 0.55, 0]),
        ),
      });
      const st = { acc: 0, range: opts.range ?? 9, power: opts.power ?? 34, on: true };
      e.userData.machine = { type: 'magnet', state: st, toggle() { st.on = !st.on; } };
      e.onUpdate = (dt) => {
        if (!st.on) return;
        const step = throttle(st, dt, 0.06);
        if (!step) return;
        const core = pointOf(e, new THREE.Vector3(0, 0.6, 0));
        for (const t of entitiesInSphere(core, st.range)) {
          if (t === e || t.removed || t.isStatic || !isMagnetic(t)) continue;
          const to = core.clone().sub(t.position);
          const d = to.length();
          if (d < 0.4) continue;
          applyAccel(t, to.divideScalar(d), st.power * (1 - d / st.range), step);
        }
      };
      return e;
    },
  },

  spike_trap: {
    name: 'Spike Trap', category: 'machines', icon: '🔺',
    desc: 'A bed of steel spikes. Do not fall on it.',
    spawn(position, opts = {}) {
      const g = grp(mkBox(2.0, 0.16, 2.0, METAL(0x3a3f46), [0, 0.08, 0]));
      const sp = M(0xc4ccd4, { roughness: 0.2, metalness: 0.95 });
      const shapes = [{ shape: { type: 'box', size: [2.0, 0.16, 2.0] }, offset: [0, 0.08, 0] }];
      for (let i = -2; i <= 2; i++) for (let j = -2; j <= 2; j++) {
        g.add(mkCone(0.075, 0.5, sp, [i * 0.42, 0.4, j * 0.42], null, 6));
      }
      shapes.push({ shape: { type: 'box', size: [1.9, 0.5, 1.9] }, offset: [0, 0.4, 0] });
      const e = Game.createEntity({
        shapes, position, quaternion: opts.quaternion, material: 'metal',
        name: 'Spike Trap', kind: 'prop', type: opts.type || 'fixed', health: 400, mesh: g,
      });
      e.userData.melee = { sharpness: 1, damageMult: 2.2, _t: 0 };
      const st = { acc: 0 };
      e.userData.machine = { type: 'spikes', state: st };
      e.onTouch = (o) => {
        if (!o || o.removed || o.isStatic) return;
        const sp2 = o.velocity.lengthSq();
        const dmg = 25 + Math.min(sp2 * 2.5, 160);
        o.damage(dmg, { type: 'sharp', point: o.position, normal: UP.clone(), source: e });
        if (o.material && o.material.gore) Game.fx?.blood?.(o.position, UP, dmg * 0.4);
        Game.audio?.play?.((o.material && o.material.hitSound) || 'metal');
      };
      e.onUpdate = (dt) => {
        const step = throttle(st, dt, 0.25);
        if (!step) return;
        const c = e.position;
        for (const t of entitiesInSphere(c, 1.7)) {
          if (t === e || t.removed || t.isStatic) continue;
          const lp = toLocal(e, t.position);
          if (lp.y < 0.1 || lp.y > 0.9 || Math.abs(lp.x) > 1.05 || Math.abs(lp.z) > 1.05) continue;
          t.damage(16 * step, { type: 'sharp', point: t.position, normal: UP.clone(), source: e });
          if (t.material && t.material.gore) Game.fx?.blood?.(t.position, UP, 3);
        }
      };
      return e;
    },
  },

  guillotine: {
    name: 'Guillotine', category: 'machines', icon: '🔻',
    desc: 'Step on the plate and the blade comes down.',
    spawn(position, opts = {}) {
      const wood = M(0x6b4a2a, { roughness: 0.9 });
      const frame = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [1.8, 0.24, 1.4] }, offset: [0, 0.12, 0] },
          { shape: { type: 'box', size: [0.2, 3.4, 0.2] }, offset: [-0.8, 1.8, 0] },
          { shape: { type: 'box', size: [0.2, 3.4, 0.2] }, offset: [0.8, 1.8, 0] },
          { shape: { type: 'box', size: [1.8, 0.24, 0.3] }, offset: [0, 3.5, 0] },
        ],
        position, quaternion: opts.quaternion, material: 'wood',
        name: 'Guillotine Frame', kind: 'static', type: 'fixed',
        mesh: grp(
          mkBox(1.8, 0.24, 1.4, wood, [0, 0.12, 0]),
          mkBox(0.2, 3.4, 0.2, wood, [-0.8, 1.8, 0]),
          mkBox(0.2, 3.4, 0.2, wood, [0.8, 1.8, 0]),
          mkBox(1.9, 0.26, 0.32, wood, [0, 3.5, 0]),
          mkBox(0.5, 0.16, 0.5, M(0x8a2318, { roughness: 0.9 }), [0, 0.3, 0]),
        ),
      });
      const blade = Game.createEntity({
        shapes: [{ shape: { type: 'box', size: [1.3, 0.5, 0.1] } }],
        position: { x: position.x, y: position.y + 2.9, z: position.z },
        material: 'metal', name: 'Guillotine Blade', kind: 'prop', density: 12, ccd: true, health: 600,
        mesh: grp(
          mkBox(1.3, 0.5, 0.09, M(0xb9c1c9, { roughness: 0.2, metalness: 0.98 })),
          mkBox(1.3, 0.16, 0.12, M(0xe4eaf0, { roughness: 0.1, metalness: 1 }), [0, -0.28, 0], [0, 0, 0.14]),
          mkBox(1.34, 0.16, 0.16, M(0x4a5058, { roughness: 0.5, metalness: 0.8 }), [0, 0.26, 0]),
        ),
      });
      blade.userData.melee = { sharpness: 1, damageMult: 3.2, _t: 0 };
      blade.onTouch = (o) => meleeHit(blade, o, 0);
      blade.setFrozen(true);

      const plate = Game.createEntity({
        shape: { type: 'box', size: [0.9, 0.08, 0.9] },
        position: { x: position.x, y: position.y + 0.28, z: position.z + 0.5 },
        material: 'wood', name: 'Trigger Plate', kind: 'static', type: 'fixed',
        mesh: grp(mkBox(0.9, 0.08, 0.9, M(0xc0392b, { roughness: 0.8 }))),
      });
      const st = { fired: false, reset: 0 };
      const machine = {
        type: 'guillotine', state: st,
        drop() {
          if (st.fired) return;
          st.fired = true;
          blade.setFrozen(false);
          blade.applyImpulse({ x: 0, y: -6 * (blade.mass || 1), z: 0 });
          Game.audio?.play?.('metal');
        },
      };
      plate.userData.machine = machine;
      blade.userData.machine = machine;
      plate.onTouch = (o) => { if (o && !o.isStatic && o !== blade) machine.drop(); };
      return [frame, blade, plate];
    },
  },

  trapdoor: {
    name: 'Trapdoor', category: 'machines', icon: '🚪',
    desc: 'Holds weight for a moment, then swings open.',
    spawn(position, opts = {}) {
      const metal = METAL(0x4a5058);
      const frame = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [0.24, 0.2, 2.4] }, offset: [-1.32, 0, 0] },
          { shape: { type: 'box', size: [0.24, 0.2, 2.4] }, offset: [1.32, 0, 0] },
          { shape: { type: 'box', size: [2.9, 0.2, 0.24] }, offset: [0, 0, -1.32] },
          { shape: { type: 'box', size: [2.9, 0.2, 0.24] }, offset: [0, 0, 1.32] },
        ],
        position, quaternion: opts.quaternion, material: 'metal',
        name: 'Trapdoor Frame', kind: 'static', type: 'fixed',
        mesh: grp(
          mkBox(0.24, 0.2, 2.4, metal, [-1.32, 0, 0]),
          mkBox(0.24, 0.2, 2.4, metal, [1.32, 0, 0]),
          mkBox(2.9, 0.2, 0.24, metal, [0, 0, -1.32]),
          mkBox(2.9, 0.2, 0.24, metal, [0, 0, 1.32]),
        ),
      });
      const door = Game.createEntity({
        shape: { type: 'box', size: [2.4, 0.14, 2.4] },
        position: { x: position.x, y: position.y, z: position.z },
        material: 'metal', name: 'Trapdoor', kind: 'prop', health: 300,
        mesh: (() => {
          const g = grp(mkBox(2.4, 0.14, 2.4, METAL(0x6a7078)));
          for (let i = -1; i <= 1; i++) g.add(mkBox(2.42, 0.16, 0.12, HAZARD(), [0, 0, i * 0.7]));
          return g;
        })(),
      });
      revoluteJoint(frame, door, [-1.2, 0, 0], [-1.2, 0, 0], [0, 0, 1]);
      door.setFrozen(true);
      const st = { timer: -1, open: false };
      const machine = {
        type: 'trapdoor', state: st,
        open() { if (!st.open) { st.open = true; door.setFrozen(false); Game.audio?.play?.('metal'); } },
        close() { st.open = false; st.timer = -1; door.setFrozen(true); },
      };
      door.userData.machine = machine;
      door.onTouch = (o) => {
        if (!o || o.isStatic || st.open || st.timer >= 0) return;
        st.timer = opts.delay ?? 0.5;
      };
      door.onUpdate = (dt) => {
        if (st.timer < 0) return;
        st.timer -= dt;
        if (st.timer <= 0) { st.timer = -1; machine.open(); }
      };
      return [frame, door];
    },
  },

  rocket_engine: {
    name: 'Rocket Engine', category: 'machines', icon: '🛰️',
    desc: 'Bolt it on, light it, and watch things leave.',
    spawn(position, opts = {}) {
      const e = Game.createEntity({
        shapes: [
          { shape: { type: 'cylinder', radius: 0.24, halfHeight: 0.45 }, offset: [0, 0.15, 0] },
          { shape: { type: 'cone', radius: 0.3, halfHeight: 0.18 }, offset: [0, -0.45, 0], rot: qEuler(Math.PI, 0, 0) },
        ],
        position: { x: position.x, y: position.y + 0.6, z: position.z }, quaternion: opts.quaternion,
        material: 'metal', name: 'Rocket Engine', kind: 'item', health: 200, tags: ['machine'],
        mesh: (() => {
          const g = grp(
            mkCyl(0.24, 0.9, M(0xd8d8d2, { roughness: 0.4, metalness: 0.6 }), [0, 0.15, 0], null, 16),
            mkTaper(0.3, 0.14, 0.36, METAL(0x3a3f46), [0, -0.45, 0], null, 16),
            mkTorus(0.25, 0.03, M(0xc0392b, { roughness: 0.5 }), [0, 0.45, 0], [Math.PI / 2, 0, 0], 16),
            mkBox(0.14, 0.16, 0.06, M(0xd9a11c, { roughness: 0.6 }), [0, 0.3, 0.24]),
          );
          for (let i = 0; i < 3; i++) {
            const a = (i / 3) * Math.PI * 2;
            g.add(mkBox(0.03, 0.3, 0.22, METAL(0x8f959d), [Math.cos(a) * 0.22, -0.2, Math.sin(a) * 0.22], [0, -a, 0]));
          }
          return g;
        })(),
      });
      const st = { on: opts.on !== false, thrust: opts.thrust ?? 48 };
      const w = {
        kind: 'machine', ammo: 1, maxAmmo: 1, auto: false, rpm: 60, cd: 0, trigger: false,
        fire() { st.on = !st.on; Game.audio?.play?.('engine'); return true; },
        reload() { return false; },
        setTrigger(v) { if (v) w.fire(); },
      };
      e.userData.weapon = w;
      e.userData.machine = { type: 'engine', state: st, toggle: w.fire };
      let acc = 0;
      e.onUpdate = (dt) => {
        if (!st.on) return;
        const up = dirOf(e, UP);
        applyAccel(e, up, st.thrust, dt, pointOf(e, new THREE.Vector3(0, -0.4, 0)));
        acc += dt;
        if (acc > 0.05) {
          acc = 0;
          const nozzle = pointOf(e, new THREE.Vector3(0, -0.62, 0));
          Game.fx?.smoke?.(nozzle, 0.6);
          Game.fx?.spark?.(nozzle, up.clone().negate(), 3);
        }
      };
      return e;
    },
  },

  pendulum_hammer: {
    name: 'Pendulum Hammer', category: 'machines', icon: '🔨',
    desc: 'A swinging wrecking hammer on a fixed pivot.',
    spawn(position, opts = {}) {
      const H = 3.6;
      const anchor = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [0.3, H, 0.3] }, offset: [0, H / 2, 0] },
          { shape: { type: 'box', size: [1.2, 0.26, 0.3] }, offset: [0.45, H, 0] },
        ],
        position, quaternion: opts.quaternion, material: 'metal',
        name: 'Pendulum Frame', kind: 'static', type: 'fixed',
        mesh: grp(
          mkBox(0.3, H, 0.3, METAL(0x3a3f46), [0, H / 2, 0]),
          mkBox(1.2, 0.26, 0.3, METAL(0x4a5058), [0.45, H, 0]),
          mkBox(0.8, 0.16, 0.8, METAL(0x2f3439), [0, 0.08, 0]),
          mkCyl(0.09, 0.44, METAL(0x8f959d), [0.9, H, 0], [Math.PI / 2, 0, 0], 12),
        ),
      });
      const arm = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [0.16, 2.4, 0.16] }, offset: [0, -1.2, 0] },
          { shape: { type: 'cylinder', radius: 0.34, halfHeight: 0.3 }, offset: [0, -2.5, 0], rot: qEuler(Math.PI / 2, 0, 0) },
        ],
        position: { x: position.x + 0.9, y: position.y + H, z: position.z },
        material: 'metal', name: 'Pendulum Hammer', kind: 'prop', density: 9, ccd: true, health: 700,
        mesh: grp(
          mkBox(0.16, 2.4, 0.16, METAL(0x6a7078), [0, -1.2, 0]),
          mkCyl(0.34, 0.6, METAL(0x4a5058), [0, -2.5, 0], [Math.PI / 2, 0, 0], 16),
          mkCyl(0.36, 0.06, M(0x2f3439, { roughness: 0.6, metalness: 0.7 }), [0, -2.5, 0.3], [Math.PI / 2, 0, 0], 16),
          mkCyl(0.36, 0.06, M(0x2f3439, { roughness: 0.6, metalness: 0.7 }), [0, -2.5, -0.3], [Math.PI / 2, 0, 0], 16),
        ),
      });
      revoluteJoint(anchor, arm, [0.9, H, 0], [0, 0, 0], [0, 0, 1]);
      arm.userData.melee = { sharpness: 0.05, damageMult: 3.4, _t: 0 };
      arm.onTouch = (o) => meleeHit(arm, o, 0);
      arm.applyImpulse({ x: -2.4 * (arm.mass || 1), y: 0, z: 0 }, pointOf(arm, new THREE.Vector3(0, -2.5, 0)));
      arm.userData.machine = {
        type: 'pendulum',
        push() { arm.applyImpulse({ x: -2.4 * (arm.mass || 1), y: 0, z: 0 }, pointOf(arm, new THREE.Vector3(0, -2.5, 0))); },
      };
      return [anchor, arm];
    },
  },
};

export default MACHINES;
