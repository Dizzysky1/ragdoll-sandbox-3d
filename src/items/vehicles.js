// src/items/vehicles.js
// Jointed vehicles. The car / motorbike / hoverboard are drivable with the arrow
// keys — the most recently spawned drivable vehicle is the active one.
import * as THREE from 'three';
import { Game } from '../game.js';
import { revoluteJoint, raycast } from '../physics.js';
import {
  M, mkBox, mkCyl, mkTaper, mkSph, mkCone, mkTorus, grp, qEuler, quatEuler,
  FWD, UP, RIGHT, dirOf, pointOf, toLocal, applyKnock, applyAccel, clamp, rnd, throttle,
} from './props.js';

// ── input ────────────────────────────────────────────────────────────────────
const KEYS = Object.create(null);
if (typeof window !== 'undefined' && !window.__pp3dVehicleKeys) {
  window.__pp3dVehicleKeys = true;
  window.addEventListener('keydown', (ev) => { KEYS[ev.code] = true; }, { passive: true });
  window.addEventListener('keyup', (ev) => { KEYS[ev.code] = false; }, { passive: true });
  window.addEventListener('blur', () => { for (const k in KEYS) KEYS[k] = false; });
}

let activeVehicle = null;
export function setActiveVehicle(e) { activeVehicle = e; }
export function getActiveVehicle() { return activeVehicle && !activeVehicle.removed ? activeVehicle : null; }

function input(e) {
  if (activeVehicle !== e || (Game.ui && Game.ui.typing)) return { thr: 0, steer: 0, jump: false };
  return {
    thr: (KEYS.ArrowUp ? 1 : 0) - (KEYS.ArrowDown ? 1 : 0),
    steer: (KEYS.ArrowRight ? 1 : 0) - (KEYS.ArrowLeft ? 1 : 0),
    jump: !!KEYS.Space,
  };
}

// ── parts ────────────────────────────────────────────────────────────────────
const TIRE = () => M(0x1c1e21, { roughness: 0.95, metalness: 0 });
const RIM = (c = 0xb9bfc6) => M(c, { roughness: 0.3, metalness: 0.9 });

function wheelMesh(r, w, rimColor) {
  const g = new THREE.Group();
  const tire = mkCyl(r, w, TIRE(), [0, 0, 0], [0, 0, Math.PI / 2], 20);
  g.add(tire);
  g.add(mkCyl(r * 0.58, w * 1.06, RIM(rimColor), [0, 0, 0], [0, 0, Math.PI / 2], 16));
  for (let i = 0; i < 5; i++) {
    const a = (i / 5) * Math.PI * 2;
    g.add(mkBox(w * 1.02, r * 0.9, r * 0.14, RIM(rimColor), [0, Math.sin(a) * r * 0.25, Math.cos(a) * r * 0.25], [a, 0, 0]));
  }
  g.add(mkCyl(r * 0.16, w * 1.2, RIM(0x6a7078), [0, 0, 0], [0, 0, Math.PI / 2], 10));
  return g;
}

/** Adds a wheel jointed to `chassis` at local point `lp`, spinning about local X. */
function addWheel(chassis, lp, r, w, rimColor) {
  const world = pointOf(chassis, new THREE.Vector3(lp[0], lp[1], lp[2]));
  const q = chassis.rb.rotation();
  const wheel = Game.createEntity({
    shapes: [{ shape: { type: 'cylinder', radius: r, halfHeight: w / 2 }, rot: qEuler(0, 0, Math.PI / 2) }],
    position: { x: world.x, y: world.y, z: world.z },
    quaternion: { x: q.x, y: q.y, z: q.z, w: q.w },
    material: 'rubber', name: 'Wheel', kind: 'prop', health: 120,
    angularDamping: 0.05, mesh: wheelMesh(r, w, rimColor),
  });
  revoluteJoint(chassis, wheel, lp, [0, 0, 0], [1, 0, 0]);
  wheel.userData.side = lp[0] < 0 ? -1 : 1;
  wheel.userData.driveI = 0.5 * (wheel.mass || 0.05) * r * r;
  wheel.userData.radius = r;
  return wheel;
}

/** Shared drive loop for wheeled vehicles. */
function driveWheels(chassis, v, dt) {
  const { thr, steer } = input(chassis);
  const axis = dirOf(chassis, RIGHT);
  for (const wl of v.wheels) {
    if (!wl || wl.removed) continue;
    let t = thr;
    if (steer !== 0) t += -steer * wl.userData.side * (v.steerMix ?? 0.7);
    t = clamp(t, -1.6, 1.6);
    if (t !== 0) {
      const imp = -t * wl.userData.driveI * (v.alpha ?? 60) * dt;
      wl.applyTorqueImpulse({ x: axis.x * imp, y: axis.y * imp, z: axis.z * imp });
    } else {
      const av = wl.rb.angvel();
      const along = av.x * axis.x + av.y * axis.y + av.z * axis.z;
      const imp = -along * wl.userData.driveI * (v.brake ?? 6) * dt;
      wl.applyTorqueImpulse({ x: axis.x * imp, y: axis.y * imp, z: axis.z * imp });
    }
  }
  return thr;
}

// ─────────────────────────────────────────────────────────────────────────────

export const VEHICLES = {
  cart: {
    name: 'Cart', category: 'vehicles', icon: '🛒',
    desc: 'A wooden cart on four free-rolling wheels.',
    spawn(position, opts = {}) {
      const wood = M(0x9c6b3f, { roughness: 0.9 });
      const chassis = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [1.3, 0.16, 2.0] }, offset: [0, 0.55, 0] },
          { shape: { type: 'box', size: [1.3, 0.5, 0.12] }, offset: [0, 0.8, -0.95] },
          { shape: { type: 'box', size: [0.12, 0.5, 2.0] }, offset: [-0.6, 0.8, 0] },
          { shape: { type: 'box', size: [0.12, 0.5, 2.0] }, offset: [0.6, 0.8, 0] },
        ],
        position, quaternion: opts.quaternion, material: 'wood', name: 'Cart', kind: 'prop', health: 240,
        mesh: (() => {
          const g = grp(
            mkBox(1.3, 0.16, 2.0, wood, [0, 0.55, 0]),
            mkBox(1.3, 0.5, 0.12, wood, [0, 0.8, -0.95]),
            mkBox(0.12, 0.5, 2.0, wood, [-0.6, 0.8, 0]),
            mkBox(0.12, 0.5, 2.0, wood, [0.6, 0.8, 0]),
            mkCyl(0.05, 0.9, wood, [0, 0.9, 1.35], [0.4, 0, 0], 8),
          );
          return g;
        })(),
      });
      const wheels = [
        addWheel(chassis, [-0.68, 0.36, 0.7], 0.36, 0.16, 0x8a5c30),
        addWheel(chassis, [0.68, 0.36, 0.7], 0.36, 0.16, 0x8a5c30),
        addWheel(chassis, [-0.68, 0.36, -0.7], 0.36, 0.16, 0x8a5c30),
        addWheel(chassis, [0.68, 0.36, -0.7], 0.36, 0.16, 0x8a5c30),
      ];
      chassis.userData.vehicle = { type: 'cart', wheels, driven: false };
      return [chassis, ...wheels];
    },
  },

  car: {
    name: 'Car', category: 'vehicles', icon: '🚗',
    desc: 'Drive it with the arrow keys — the newest car is the one you steer.',
    spawn(position, opts = {}) {
      const paint = M(opts.color ?? 0xc0392b, { roughness: 0.35, metalness: 0.45 });
      const glass = M(0x9fd4e8, { roughness: 0.1, metalness: 0.2, transparent: true, opacity: 0.45 });
      const trim = M(0x2b2f34, { roughness: 0.6, metalness: 0.4 });
      const chassis = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [1.7, 0.42, 3.9] }, offset: [0, 0.6, 0] },
          { shape: { type: 'box', size: [1.5, 0.55, 1.9] }, offset: [0, 1.06, 0.15] },
        ],
        position: { x: position.x, y: position.y + 0.1, z: position.z }, quaternion: opts.quaternion,
        material: 'metal', name: 'Car', kind: 'prop', density: 1.4, health: 600,
        mesh: (() => {
          const g = grp(
            mkBox(1.7, 0.42, 3.9, paint, [0, 0.6, 0]),
            mkBox(1.5, 0.5, 1.9, paint, [0, 1.06, 0.15]),
            mkBox(1.44, 0.36, 0.06, glass, [0, 1.1, -0.78], [0.32, 0, 0]),
            mkBox(1.44, 0.36, 0.06, glass, [0, 1.1, 1.08], [-0.32, 0, 0]),
            mkBox(0.06, 0.32, 1.5, glass, [0.74, 1.12, 0.15]),
            mkBox(0.06, 0.32, 1.5, glass, [-0.74, 1.12, 0.15]),
            mkBox(1.74, 0.16, 0.3, trim, [0, 0.48, -1.95]),
            mkBox(1.74, 0.16, 0.3, trim, [0, 0.48, 1.95]),
            mkBox(0.3, 0.14, 0.06, M(0xfff3c4, { roughness: 0.2, emissive: 0x554400 }), [0.6, 0.66, -1.96]),
            mkBox(0.3, 0.14, 0.06, M(0xfff3c4, { roughness: 0.2, emissive: 0x554400 }), [-0.6, 0.66, -1.96]),
            mkBox(0.3, 0.12, 0.06, M(0xc0392b, { roughness: 0.3, emissive: 0x440000 }), [0.6, 0.7, 1.96]),
            mkBox(0.3, 0.12, 0.06, M(0xc0392b, { roughness: 0.3, emissive: 0x440000 }), [-0.6, 0.7, 1.96]),
            mkCyl(0.05, 0.3, trim, [0.45, 0.44, 2.0], [Math.PI / 2, 0, 0], 8),
          );
          return g;
        })(),
      });
      const R = 0.42;
      const wheels = [
        addWheel(chassis, [-0.9, 0.34, -1.3], R, 0.28, 0xd0d6dc),
        addWheel(chassis, [0.9, 0.34, -1.3], R, 0.28, 0xd0d6dc),
        addWheel(chassis, [-0.9, 0.34, 1.3], R, 0.28, 0xd0d6dc),
        addWheel(chassis, [0.9, 0.34, 1.3], R, 0.28, 0xd0d6dc),
      ];
      const v = { type: 'car', wheels, driven: true, alpha: 78, steerMix: 0.8, brake: 7 };
      chassis.userData.vehicle = v;
      v.makeActive = () => setActiveVehicle(chassis);
      setActiveVehicle(chassis);
      chassis.onUpdate = (dt) => {
        const thr = driveWheels(chassis, v, dt);
        if (thr !== 0 && Math.random() < 0.06) Game.audio?.play?.('engine');
      };
      return [chassis, ...wheels];
    },
  },

  motorbike: {
    name: 'Motorbike', category: 'vehicles', icon: '🏍️',
    desc: 'Two wheels, self-balancing, arrow keys to ride.',
    spawn(position, opts = {}) {
      const paint = M(opts.color ?? 0x1f6fb2, { roughness: 0.35, metalness: 0.6 });
      const trim = M(0x2b2f34, { roughness: 0.6, metalness: 0.5 });
      const chrome = M(0xc9d0d7, { roughness: 0.15, metalness: 1 });
      const chassis = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [0.3, 0.44, 1.9] }, offset: [0, 0.72, 0] },
          { shape: { type: 'box', size: [0.26, 0.5, 0.3] }, offset: [0, 1.0, -0.75] },
        ],
        position: { x: position.x, y: position.y + 0.1, z: position.z }, quaternion: opts.quaternion,
        material: 'metal', name: 'Motorbike', kind: 'prop', density: 1.2, health: 320,
        mesh: (() => grp(
          mkBox(0.28, 0.34, 1.4, paint, [0, 0.76, 0]),
          mkBox(0.34, 0.22, 0.6, paint, [0, 0.98, -0.1]),
          mkBox(0.3, 0.16, 0.5, trim, [0, 0.96, 0.55]),
          mkCyl(0.05, 0.85, chrome, [0, 0.95, -0.75], [0.35, 0, 0], 10),
          mkCyl(0.03, 0.62, chrome, [0, 1.28, -0.86], [0, 0, Math.PI / 2], 8),
          mkBox(0.22, 0.28, 0.3, trim, [0, 0.55, 0.1]),
          mkCyl(0.06, 0.7, chrome, [0.14, 0.5, 0.6], [Math.PI / 2, 0, 0], 10),
          mkBox(0.24, 0.18, 0.06, M(0xfff3c4, { roughness: 0.2, emissive: 0x554400 }), [0, 1.1, -0.95]),
        ))(),
      });
      const wheels = [
        addWheel(chassis, [0, 0.36, -0.92], 0.4, 0.16, 0x9aa1a8),
        addWheel(chassis, [0, 0.36, 0.92], 0.4, 0.16, 0x9aa1a8),
      ];
      const v = { type: 'bike', wheels, driven: true, alpha: 95, steerMix: 0, brake: 5 };
      chassis.userData.vehicle = v;
      v.makeActive = () => setActiveVehicle(chassis);
      setActiveVehicle(chassis);
      chassis.onUpdate = (dt) => {
        const { steer } = input(chassis);
        driveWheels(chassis, v, dt);
        // self-balance: torque that rolls the local up axis back toward world up
        const up = dirOf(chassis, UP);
        const corr = new THREE.Vector3().crossVectors(up, UP);
        const m = chassis.mass || 1;
        chassis.applyTorqueImpulse({ x: corr.x * 2.4 * m * dt, y: corr.y * 2.4 * m * dt, z: corr.z * 2.4 * m * dt });
        const av = chassis.rb.angvel();
        chassis.applyTorqueImpulse({ x: -av.x * 0.6 * m * dt, y: -av.y * 0.35 * m * dt, z: -av.z * 0.6 * m * dt });
        if (steer !== 0) {
          const yaw = dirOf(chassis, UP).multiplyScalar(-steer * 1.6 * m * dt);
          chassis.applyTorqueImpulse({ x: yaw.x, y: yaw.y, z: yaw.z });
        }
      };
      return [chassis, ...wheels];
    },
  },

  trolley: {
    name: 'Shopping Trolley', category: 'vehicles', icon: '🛒',
    desc: 'A wire basket on four wobbly casters.',
    spawn(position, opts = {}) {
      const wire = M(0xaeb5bd, { roughness: 0.35, metalness: 0.9 });
      const meshes = [
        mkBox(0.9, 0.06, 1.3, wire, [0, 0.62, 0]),
        mkBox(0.9, 0.55, 0.06, wire, [0, 0.9, -0.62]),
        mkBox(0.9, 0.55, 0.06, wire, [0, 0.9, 0.62], [-0.25, 0, 0]),
        mkBox(0.06, 0.55, 1.3, wire, [-0.45, 0.9, 0]),
        mkBox(0.06, 0.55, 1.3, wire, [0.45, 0.9, 0]),
        mkCyl(0.03, 0.9, wire, [0, 1.25, 0.72], [0, 0, Math.PI / 2], 8),
        mkBox(0.06, 0.7, 0.06, wire, [-0.42, 0.92, 0.7], [0.3, 0, 0]),
        mkBox(0.06, 0.7, 0.06, wire, [0.42, 0.92, 0.7], [0.3, 0, 0]),
      ];
      for (let i = -3; i <= 3; i++) meshes.push(mkBox(0.03, 0.5, 0.03, wire, [i * 0.13, 0.9, -0.62]));
      for (let i = -3; i <= 3; i++) meshes.push(mkBox(0.03, 0.03, 1.28, wire, [i * 0.13, 1.14, 0]));

      const chassis = Game.createEntity({
        shapes: [
          { shape: { type: 'box', size: [0.9, 0.08, 1.3] }, offset: [0, 0.62, 0] },
          { shape: { type: 'box', size: [0.9, 0.55, 0.08] }, offset: [0, 0.9, -0.62] },
          { shape: { type: 'box', size: [0.08, 0.55, 1.3] }, offset: [-0.45, 0.9, 0] },
          { shape: { type: 'box', size: [0.08, 0.55, 1.3] }, offset: [0.45, 0.9, 0] },
        ],
        position, quaternion: opts.quaternion, material: 'aluminium',
        name: 'Shopping Trolley', kind: 'prop', density: 0.6, health: 180,
        mesh: grp(...meshes),
      });
      const wheels = [
        addWheel(chassis, [-0.38, 0.14, -0.5], 0.14, 0.08, 0x8f959d),
        addWheel(chassis, [0.38, 0.14, -0.5], 0.14, 0.08, 0x8f959d),
        addWheel(chassis, [-0.38, 0.14, 0.5], 0.14, 0.08, 0x8f959d),
        addWheel(chassis, [0.38, 0.14, 0.5], 0.14, 0.08, 0x8f959d),
      ];
      chassis.userData.vehicle = { type: 'trolley', wheels, driven: false };
      return [chassis, ...wheels];
    },
  },

  helicopter_blade: {
    name: 'Helicopter Rotor', category: 'vehicles', icon: '🚁',
    desc: 'A spinning rotor that lifts itself — and slices what it hits.',
    spawn(position, opts = {}) {
      const rotor = new THREE.Group();
      rotor.name = 'rotor';
      rotor.position.set(0, 0.5, 0);
      const bl = M(0x33383f, { roughness: 0.6, metalness: 0.4 });
      for (let i = 0; i < 4; i++) {
        const b = mkBox(3.2, 0.05, 0.28, bl);
        b.rotation.y = (i / 4) * Math.PI * 2;
        rotor.add(b);
      }
      rotor.add(mkCyl(0.18, 0.22, M(0x8f959d, { roughness: 0.3, metalness: 0.95 }), [0, 0.02, 0], null, 12));

      const e = Game.createEntity({
        shapes: [
          { shape: { type: 'cylinder', radius: 0.3, halfHeight: 0.28 }, offset: [0, 0.2, 0] },
          { shape: { type: 'cylinder', radius: 1.6, halfHeight: 0.06 }, offset: [0, 0.5, 0] },
        ],
        position: { x: position.x, y: position.y + 0.4, z: position.z }, quaternion: opts.quaternion,
        material: 'aluminium', name: 'Helicopter Rotor', kind: 'item', density: 1.2, health: 260,
        mesh: grp(
          mkCyl(0.3, 0.56, M(0xd9a11c, { roughness: 0.5, metalness: 0.5 }), [0, 0.2, 0], null, 14),
          mkCyl(0.09, 0.5, M(0x8f959d, { roughness: 0.3, metalness: 0.95 }), [0, 0.45, 0], null, 10),
          mkBox(0.5, 0.12, 0.5, M(0x3a3f46, { roughness: 0.6, metalness: 0.6 }), [0, -0.02, 0]),
          rotor,
        ),
      });
      e.userData.melee = { sharpness: 0.85, damageMult: 1.4, _t: 0 };
      const st = { on: opts.on !== false, spin: 0, lift: opts.lift ?? 26 };
      const w = {
        kind: 'machine', ammo: 1, maxAmmo: 1, auto: false, rpm: 60, cd: 0, trigger: false,
        fire() { st.on = !st.on; Game.audio?.play?.('engine'); return true; },
        reload() { return false; },
        setTrigger(v) { if (v) w.fire(); },
      };
      e.userData.weapon = w;
      e.userData.machine = { type: 'rotor', state: st, toggle: w.fire };
      e.onUpdate = (dt) => {
        if (!st.on) { st.spin = Math.max(0, st.spin - dt * 0.6); }
        else st.spin = Math.min(1, st.spin + dt * 0.5);
        rotor.rotation.y += dt * 40 * st.spin;
        if (st.spin <= 0.01) return;
        applyAccel(e, dirOf(e, UP), st.lift * st.spin * st.spin, dt);
        const m = e.mass || 1;
        const torque = dirOf(e, UP).multiplyScalar(-0.5 * st.spin * m * dt);
        e.applyTorqueImpulse({ x: torque.x, y: torque.y, z: torque.z });
      };
      return e;
    },
  },

  hoverboard: {
    name: 'Hoverboard', category: 'vehicles', icon: '🛹',
    desc: 'Floats above the ground; arrow keys nudge it around.',
    spawn(position, opts = {}) {
      const deck = M(0x7a3fb2, { roughness: 0.4, metalness: 0.3 });
      const glow = M(0x66ffdd, { roughness: 0.2, emissive: 0x22bb99 });
      const e = Game.createEntity({
        shape: { type: 'box', size: [0.62, 0.14, 1.7] },
        position: { x: position.x, y: position.y + 1.0, z: position.z }, quaternion: opts.quaternion,
        material: 'plastic', name: 'Hoverboard', kind: 'item', density: 0.8, health: 180,
        mesh: grp(
          mkBox(0.62, 0.12, 1.7, deck),
          mkBox(0.56, 0.04, 1.6, M(0xd8d8d2, { roughness: 0.8 }), [0, 0.08, 0]),
          mkBox(0.5, 0.06, 0.34, glow, [0, -0.09, -0.55]),
          mkBox(0.5, 0.06, 0.34, glow, [0, -0.09, 0.55]),
          mkTorus(0.16, 0.04, glow, [0, -0.1, -0.55], [Math.PI / 2, 0, 0], 14),
          mkTorus(0.16, 0.04, glow, [0, -0.1, 0.55], [Math.PI / 2, 0, 0], 14),
          mkCone(0.1, 0.24, M(0x2b2f34, { roughness: 0.6 }), [0, 0.1, -0.9], [Math.PI / 2, 0, 0], 8),
        ),
      });
      const v = { type: 'hover', driven: true, height: opts.height ?? 1.3 };
      e.userData.vehicle = v;
      v.makeActive = () => setActiveVehicle(e);
      setActiveVehicle(e);
      e.onUpdate = (dt) => {
        const m = e.mass || 1;
        const down = new THREE.Vector3(0, -1, 0);
        const from = e.position;
        const hit = raycast(from, down, v.height * 2.2, e);
        if (hit) {
          const err = v.height - hit.distance;
          const vy = e.velocity.y;
          const acc = clamp(err * 55 - vy * 9, -20, 90);
          applyAccel(e, UP, acc, dt);
        }
        // keep it level
        const up = dirOf(e, UP);
        const corr = new THREE.Vector3().crossVectors(up, UP);
        e.applyTorqueImpulse({ x: corr.x * 2.2 * m * dt, y: corr.y * 2.2 * m * dt, z: corr.z * 2.2 * m * dt });
        const av = e.rb.angvel();
        e.applyTorqueImpulse({ x: -av.x * 0.9 * m * dt, y: -av.y * 0.5 * m * dt, z: -av.z * 0.9 * m * dt });

        const { thr, steer } = input(e);
        if (thr !== 0) applyAccel(e, dirOf(e, FWD), thr * 16, dt);
        if (steer !== 0) {
          const yaw = UP.clone().multiplyScalar(-steer * 1.4 * m * dt);
          e.applyTorqueImpulse({ x: yaw.x, y: yaw.y, z: yaw.z });
        }
        if (Math.random() < 0.25) {
          Game.fx?.spark?.(pointOf(e, new THREE.Vector3(0, -0.12, rnd(-0.6, 0.6))), UP, 1);
        }
      };
      return e;
    },
  },

  coaster_segment: {
    name: 'Coaster Track', category: 'vehicles', icon: '🎢',
    desc: 'A banked track segment — chain them into a ride.',
    spawn(position, opts = {}) {
      const rail = M(0xc0392b, { roughness: 0.4, metalness: 0.6 });
      const tie = M(0x4a5058, { roughness: 0.6, metalness: 0.7 });
      const segs = 14, len = 10, drop = 3.2;
      const shapes = [], meshes = [];
      for (let i = 0; i < segs; i++) {
        const u = i / (segs - 1);
        const z = -len / 2 + u * len;
        const y = drop * Math.cos(u * Math.PI) * 0.5 + drop * 0.5;
        const slope = Math.atan2(-drop * Math.PI * Math.sin(u * Math.PI) * 0.5 / segs, len / segs);
        for (const sx of [-0.5, 0.5]) {
          shapes.push({ shape: { type: 'box', size: [0.16, 0.16, len / segs + 0.12] }, offset: [sx, y + 0.3, z] });
          meshes.push(mkBox(0.16, 0.16, len / segs + 0.14, rail, [sx, y + 0.3, z], [slope, 0, 0]));
        }
        shapes.push({ shape: { type: 'box', size: [1.3, 0.1, 0.16] }, offset: [0, y + 0.2, z] });
        meshes.push(mkBox(1.3, 0.1, 0.16, tie, [0, y + 0.2, z]));
        meshes.push(mkBox(0.14, Math.max(0.1, y + 0.2), 0.14, tie, [0, (y + 0.2) / 2, z]));
      }
      return Game.createEntity({
        shapes, position, quaternion: opts.quaternion, material: 'metal',
        name: 'Coaster Track', kind: 'static', type: 'fixed', mesh: grp(...meshes),
      });
    },
  },
};

export default VEHICLES;
