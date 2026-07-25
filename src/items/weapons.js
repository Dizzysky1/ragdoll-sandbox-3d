// src/items/weapons.js
// Melee weapons, guns and explosives. Every weapon is a real physics entity
// tagged 'weapon' with `userData.weapon = {fire, reload, ammo, ...}`.
import * as THREE from 'three';
import { Game } from '../game.js';
import { raycast, entitiesInSphere, onImpact } from '../physics.js';
import { fireBullet, sweepEntity } from '../ballistics.js';
import {
  M, mkBox, mkCyl, mkTaper, mkSph, mkCone, mkTorus, mkIco, grp, qEuler,
  FWD, UP, RIGHT, dirOf, pointOf, applyKnock, applyAccel, clamp, rnd,
} from './props.js';

// ─────────────────────────────────────────────────────────────────────────────
// melee damage — impact driven
// ─────────────────────────────────────────────────────────────────────────────

/** Apply a velocity-scaled melee hit from weapon `w` onto `target`. */
export function meleeHit(w, target, force) {
  const md = w && w.userData && w.userData.melee;
  if (!md || !target || target === w || target.removed || w.removed) return;
  if (target.owner && w.owner && target.owner === w.owner) return;
  const now = performance.now();
  if (now - (md._t || 0) < 90) return;

  const wv = w.velocity, tv = target.velocity;
  const relV = wv.clone().sub(tv);
  let speed = relV.length();
  // heavy contact force counts even when the weapon itself is barely moving
  if (force > 0) speed = Math.max(speed, Math.sqrt(force) * 0.12);
  if (speed < 2.2) return;
  md._t = now;

  const sharp = md.sharpness ?? 0.2;
  const dmg = (md.damageMult ?? 1) * (0.5 + sharp * 1.5) * Math.pow(Math.min(speed, 32), 1.3) * 1.5;
  const point = target.position.clone().lerp(w.position, 0.5);
  const dir = relV.lengthSq() > 0.04 ? relV.normalize() : dirOf(w, FWD);
  const normal = dir.clone().negate();

  target.damage(dmg, { type: sharp > 0.4 ? 'sharp' : 'blunt', point, normal, source: w });
  applyKnock(target, dir, Math.min(speed * 0.4, 12), point);
  Game.fx?.impact?.(point, normal, target.materialKey, dmg);
  if (target.material && target.material.gore) Game.fx?.blood?.(point, dir, dmg * 0.6);
  else Game.fx?.spark?.(point, normal, sharp > 0.5 ? 4 : 2);
  Game.audio?.play?.((target.material && target.material.hitSound) || 'thud');
}

// module-level impact listener: hard collisions involving a weapon do bonus damage
onImpact(({ a, b, force }) => {
  if (a.userData && a.userData.melee) meleeHit(a, b, force);
  if (b.userData && b.userData.melee) meleeHit(b, a, force);
});

// ─────────────────────────────────────────────────────────────────────────────
// shared gun plumbing
// ─────────────────────────────────────────────────────────────────────────────

const STEEL = () => M(0x8f959d, { roughness: 0.3, metalness: 0.95 });
const DARK = (c = 0x2a2d32) => M(c, { roughness: 0.55, metalness: 0.45 });
const POLY = (c = 0x33383f) => M(c, { roughness: 0.75, metalness: 0.1 });
const WOODM = () => M(0x8a5c30, { roughness: 0.85 });

/**
 * Builds a generic firearm: receiver + barrel(s) + grip + magazine (+stock/scope/foregrip).
 * Local forward is -Z, muzzle sits at the far -Z end.
 */
function gunFactory(cfg = {}) {
  const L = cfg.L ?? 0.34, H = cfg.H ?? 0.1, W = cfg.W ?? 0.06;
  const barrelLen = cfg.barrelLen ?? 0.26, barrelR = cfg.barrelR ?? 0.022;
  const nBarrels = cfg.barrels ?? 1;
  const bodyC = cfg.color ?? 0x2a2d32, accentC = cfg.accent ?? 0x3d434b;
  const gripLen = cfg.gripLen ?? 0.16, magLen = cfg.mag ?? 0;
  const barrelY = cfg.barrelY ?? 0.008;
  const barrelSpread = cfg.barrelSpread ?? 0.05;

  const build = () => {
    const g = new THREE.Group();
    const body = POLY(bodyC), acc = DARK(accentC), st = STEEL();

    g.add(mkBox(W, H, L, body));
    g.add(mkBox(W * 0.62, H * 0.3, L * 0.86, acc, [0, H * 0.52, 0]));                 // top rail
    if (cfg.ejector !== false) g.add(mkBox(W * 0.5, H * 0.34, L * 0.2, st, [W * 0.42, H * 0.1, -L * 0.05]));

    // barrels
    const barrels = new THREE.Group();
    barrels.name = 'barrels';
    for (let i = 0; i < nBarrels; i++) {
      let ox = 0, oy = barrelY;
      if (nBarrels === 2) ox = (i === 0 ? -1 : 1) * barrelSpread;
      else if (nBarrels > 2) {
        const a = (i / nBarrels) * Math.PI * 2;
        ox = Math.cos(a) * barrelSpread; oy = barrelY + Math.sin(a) * barrelSpread;
      }
      barrels.add(mkCyl(barrelR, barrelLen, st, [ox, oy, -(L / 2 + barrelLen / 2)], [Math.PI / 2, 0, 0], 12));
    }
    if (nBarrels > 2) {
      barrels.add(mkCyl(barrelSpread * 1.25, 0.06, DARK(0x24272b), [0, barrelY, -(L / 2 + barrelLen - 0.03)], [Math.PI / 2, 0, 0], 14));
      barrels.add(mkCyl(barrelSpread * 1.25, 0.06, DARK(0x24272b), [0, barrelY, -(L / 2 + 0.05)], [Math.PI / 2, 0, 0], 14));
    }
    g.add(barrels);

    if (cfg.grip !== false) {
      g.add(mkBox(W * 0.92, gripLen, 0.07, acc, [0, -H / 2 - gripLen / 2 + 0.015, L * 0.24], [0.34, 0, 0]));
    }
    if (magLen > 0) {
      g.add(mkBox(W * 0.8, magLen, cfg.magD ?? 0.05, acc, [0, -H / 2 - magLen / 2 + 0.01, -L * 0.02], [cfg.magTilt ?? 0.1, 0, 0]));
    }
    if (cfg.drum) g.add(mkCyl(0.11, 0.06, acc, [0, -H / 2 - 0.09, -L * 0.02], [0, 0, Math.PI / 2], 16));
    if (cfg.stock) {
      g.add(mkBox(W * 0.7, H * 0.55, 0.16, acc, [0, -0.012, L / 2 + 0.08]));
      g.add(mkBox(W * 0.9, H * 1.05, 0.06, acc, [0, -0.02, L / 2 + 0.18]));
    }
    if (cfg.scope) {
      g.add(mkCyl(0.032, 0.22, DARK(0x1c1f23), [0, H * 0.52 + 0.05, -0.02], [Math.PI / 2, 0, 0], 14));
      g.add(mkCyl(0.045, 0.04, DARK(0x1c1f23), [0, H * 0.52 + 0.05, -0.12], [Math.PI / 2, 0, 0], 14));
      g.add(mkBox(0.02, 0.05, 0.02, acc, [0, H * 0.5 + 0.01, 0.05]));
    }
    if (cfg.foregrip) g.add(mkBox(W * 0.75, 0.11, 0.055, acc, [0, -H / 2 - 0.05, -L * 0.42], [-0.2, 0, 0]));
    if (cfg.wood) {
      g.add(mkBox(W * 1.02, H * 0.7, L * 0.4, WOODM(), [0, -0.01, L * 0.26]));
    }
    if (cfg.extra) cfg.extra(g);
    return g;
  };

  const shapes = [{ shape: { type: 'box', size: [W, H, L] } }];
  shapes.push({
    shape: { type: 'box', size: [Math.max(barrelR * 2, barrelSpread * 2.2), Math.max(barrelR * 2, barrelSpread * 2.2), barrelLen] },
    offset: [0, barrelY, -(L / 2 + barrelLen / 2)],
  });
  if (cfg.grip !== false) shapes.push({ shape: { type: 'box', size: [W * 0.9, gripLen, 0.09] }, offset: [0, -H / 2 - gripLen / 2 + 0.015, L * 0.24] });
  if (cfg.stock) shapes.push({ shape: { type: 'box', size: [W * 0.9, H, 0.24] }, offset: [0, -0.015, L / 2 + 0.11] });

  return { build, shapes, muzzle: [0, barrelY, -(L / 2 + barrelLen + 0.03)] };
}

function muzzlePoint(e) { return pointOf(e, e.userData.weapon.muzzle); }

// ── aiming ───────────────────────────────────────────────────────────────────
// Every weapon in this game carries its muzzle on local **-Z**. That trips people up because
// `THREE.Object3D.lookAt()` points an object's **+Z** at the target (only Camera and Light look
// down -Z), so `obj.lookAt(target)` aims a gun exactly 180 degrees backwards. Rather than expect
// callers to remember the convention, weapons expose `w.forward()` / `w.aimAt()` and everything
// in here — firing included — derives its direction from that single definition.

const _fwdLocal = new THREE.Vector3();
const _aimTarget = new THREE.Vector3();
const _aimDir = new THREE.Vector3();

/** Local muzzle axis, taken from the dominant axis of the muzzle offset. */
function forwardLocal(w, out) {
  const o = out || new THREE.Vector3();
  const m = w && w.muzzle;
  if (!m) return o.set(0, 0, -1);
  const mx = m.x || 0, my = m.y || 0, mz = m.z || 0;
  const ax = Math.abs(mx), ay = Math.abs(my), az = Math.abs(mz);
  if (ax < 1e-6 && ay < 1e-6 && az < 1e-6) return o.set(0, 0, -1);
  if (az >= ax && az >= ay) return o.set(0, 0, Math.sign(mz) || -1);
  if (ax >= ay) return o.set(Math.sign(mx) || 1, 0, 0);
  return o.set(0, Math.sign(my) || 1, 0);
}

/** Accepts a Vector3, a plain {x,y,z}, or any Entity / limb. */
function targetPoint(t, out) {
  if (!t) return null;
  if (t.isVector3) return out.copy(t);
  if (t.rb && typeof t.rb.translation === 'function') {
    const p = t.rb.translation();
    return out.set(p.x, p.y, p.z);
  }
  if (typeof t.x === 'number') return out.set(t.x, t.y || 0, t.z || 0);
  return null;
}

/** Give a weapon the aiming API that tools.js, turrets and tests should all go through. */
function attachAim(e, w) {
  /** World-space direction the muzzle is pointing — the exact vector a shot travels along. */
  w.forward = () => dirOf(e, forwardLocal(w, _fwdLocal));
  /** World-space position of the muzzle. */
  w.muzzlePoint = () => pointOf(e, w.muzzle);
  /**
   * Body rotation that puts the muzzle axis on `target`. Applied twice inside aimAt() because
   * rotating the body also swings the muzzle, so one pass is slightly off at close range.
   */
  w.aimQuaternion = (target) => {
    const p = targetPoint(target, _aimTarget);
    if (!p || e.removed) return null;
    _aimDir.copy(p).sub(w.muzzlePoint());
    if (_aimDir.lengthSq() < 1e-8) return null;
    _aimDir.normalize();
    const cur = e.rb.rotation();
    return new THREE.Quaternion()
      .setFromUnitVectors(w.forward(), _aimDir)
      .multiply(new THREE.Quaternion(cur.x, cur.y, cur.z, cur.w));
  };
  /** Point the muzzle at `target` and return the quaternion used (null if it could not). */
  w.aimAt = (target) => {
    let q = null;
    for (let i = 0; i < 2; i++) {
      const next = w.aimQuaternion(target);
      if (!next) return q;
      q = next;
      e.rb.setRotation({ x: q.x, y: q.y, z: q.z, w: q.w }, true);
      e.sync();          // keep object3d in step so tools.js's muzzleWorld() is never stale
    }
    return q;
  };
}

function fireDir(e, spread) {
  const w = e.userData && e.userData.weapon;
  const d = w && w.forward ? w.forward() : dirOf(e, FWD);
  if (spread > 0) {
    d.x += (Math.random() * 2 - 1) * spread;
    d.y += (Math.random() * 2 - 1) * spread;
    d.z += (Math.random() * 2 - 1) * spread;
    d.normalize();
  }
  return d;
}

/** Single hitscan shot. Returns the raycast hit (or null). */
function hitscan(e, o) {
  const from = muzzlePoint(e);
  const dir = o.dir || fireDir(e, o.spread || 0);
  const range = o.range ?? 250;
  const hit = raycast(from, dir, range, e);
  const to = hit ? hit.point : from.clone().addScaledVector(dir, range);
  if (o.beam) Game.fx?.laserBeam?.(from, to, o.beamColor ?? 0xff4444, o.beamLife ?? 0.09);
  else Game.fx?.tracer?.(from, to);

  const t = hit && hit.entity;
  if (t) {
    t.damage(o.dmg, { type: o.type || 'bullet', point: hit.point, normal: hit.normal, source: e });
    applyKnock(t, dir, o.knock ?? 1.5, hit.point);
    Game.fx?.impact?.(hit.point, hit.normal, t.materialKey, o.dmg);
    if (t.material && t.material.gore) Game.fx?.blood?.(hit.point, dir, o.dmg * 0.6);
    if (o.ignite) t.ignite?.(o.ignite);
    if (o.freeze) { t.extinguish?.(); t.temperature = -40; t.setFrozen?.(true); Game.audio?.play?.('freeze'); }
    if (o.shock) Game.systems?.shock?.(t, o.shock);
    Game.audio?.play?.((t.material && t.material.hitSound) || 'thud');
  }
  return hit;
}

/**
 * Fire one kinetic round out of the muzzle. Everything after this point is `ballistics.js`:
 * the round is a real entity that flies, drops, drags, deforms, penetrates and ricochets.
 */
function shootBullet(e, o) {
  return fireBullet({
    origin: muzzlePoint(e),
    dir: o.dir || dirOf(e, FWD),
    spread: o.spread || 0,
    speed: o.speed, mass: o.mass, caliber: o.caliber,
    damage: o.dmg, knock: o.knock, drag: o.drag,
    kind: o.kind || 'bullet',
    tracer: o.tracer,
    pin: o.pin, pull: o.pull,
    meshKey: o.meshKey, meshFactory: o.meshFactory,
    stretch: o.stretch, colliderRadius: o.colliderRadius,
    offset: o.offset, gravityScale: o.gravityScale,
    shooter: e, source: e,
  });
}

function recoil(e, dir, speed) {
  e.applyImpulse(dir.clone().multiplyScalar(-speed * (e.mass || 1)), muzzlePoint(e));
  e.applyTorqueImpulse(dirOf(e, RIGHT).multiplyScalar(-speed * 0.02 * (e.mass || 1)));
}

function flash(e, dir) {
  Game.fx?.muzzleFlash?.(muzzlePoint(e), dir);
}

/** Build a gun entity from a definition. */
function makeGun(def) {
  const G = def.gun;
  return (position, opts = {}) => {
    const e = Game.createEntity({
      shapes: G.shapes, position, quaternion: opts.quaternion,
      material: def.material || 'metal', name: def.name, kind: 'item',
      mesh: G.build(), tags: ['weapon', 'gun'], ccd: true,
      health: def.health ?? 150, density: def.density,
    });
    const w = {
      kind: 'gun',
      ammo: def.ammo, maxAmmo: def.ammo,
      auto: !!def.auto, rpm: def.rpm ?? 300,
      cd: 0, reloading: 0, reloadTime: def.reloadTime ?? 1.6,
      trigger: false, spin: 0, intent: 0, shotsFired: 0,
      muzzle: new THREE.Vector3(G.muzzle[0], G.muzzle[1], G.muzzle[2]),
      sound: def.sound || 'shot',
      _wallTick: performance.now(),

      /** Seconds between rounds right now (the minigun's varies with spin-up). */
      interval() { return 60 / Math.max(1, def.rpmFn ? def.rpmFn(w) : w.rpm); },

      /**
       * Advance the fire-control clock. `cd` is a *shot debt*, not a simple gate: for automatic
       * weapons it is allowed to run negative so a slow frame still pays out every round that
       * came due during it. Without that an 1800 rpm minigun could never beat the frame rate.
       */
      tick(dt) {
        if (!(dt > 0)) return;
        if (dt > 1) dt = 1;
        w.cd -= dt;
        const floor = -w.interval() * 2;          // never bank more than two rounds
        if (w.cd < floor) w.cd = floor;
        if (!w.auto && w.cd < 0) w.cd = 0;        // a semi-auto never banks anything
        if (w.intent > 0) w.intent -= dt;
        if (w.reloading > 0) {
          w.reloading -= dt;
          if (w.reloading <= 0) { w.reloading = 0; w.ammo = w.maxAmmo; Game.audio?.play?.('click'); }
        }
      },

      /**
       * The bug this fixes: the cooldown used to be decremented *only* from `entity.onUpdate`,
       * so whenever the frame loop was throttled, paused or simply not delivering updates the
       * gate never reopened and every trigger pull after the first was silently swallowed.
       * If no frame has been delivered for a while, credit the real time that has passed.
       */
      catchUp() {
        const now = performance.now();
        const gap = (now - w._wallTick) / 1000;
        if (gap > 0.25) {
          w._wallTick = now;
          w.tick(gap);
          if (def.tick) { try { def.tick(e, w, gap); } catch (err) { /* keep the trigger alive */ } }
        }
        return gap;
      },

      fire() {
        if (e.removed) return false;
        w.intent = 0.35;                          // spin-up weapons need to see trigger intent
        w.catchUp();
        if (w.reloading > 0) return false;
        if (w.cd > 0) return false;
        if (w.ammo <= 0) { Game.audio?.play?.('click'); w.reload(); return false; }
        if (def.canFire && !def.canFire(e, w)) return false;
        const iv = w.interval();
        w.ammo--;
        w.cd = w.auto ? w.cd + iv : iv;
        w.shotsFired++;
        try { def.shoot(e, w); } catch (err) { console.warn('shoot', def.name, err); }
        if (w.ammo <= 0 && def.autoReload !== false) w.reload();
        return true;
      },
      reload() {
        if (w.reloading > 0 || w.ammo >= w.maxAmmo) return false;
        w.reloading = w.reloadTime;
        return true;
      },
      setTrigger(v) { w.trigger = !!v; if (v && !w.auto) w.fire(); },
    };
    e.userData.weapon = w;
    attachAim(e, w);
    e.onUpdate = (dt) => {
      w._wallTick = performance.now();
      w.tick(dt);
      if (def.tick) def.tick(e, w, dt);
      if (w.trigger && w.auto) {
        // pay out every round that came due this frame, not just one
        let guard = 0;
        while (w.cd <= 0 && guard < 16 && w.fire()) guard++;
      }
    };
    if (def.setup) def.setup(e, w);
    return e;
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// projectiles
// ─────────────────────────────────────────────────────────────────────────────

function spawnProjectile(owner, o) {
  const from = muzzlePoint(owner);
  const dir = o.dir;
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
  const p = Game.createEntity({
    shape: o.shape, position: { x: from.x + dir.x * 0.35, y: from.y + dir.y * 0.35, z: from.z + dir.z * 0.35 },
    quaternion: { x: q.x, y: q.y, z: q.z, w: q.w },
    material: o.material || 'metal', name: o.name || 'Projectile', kind: 'debris',
    mesh: o.mesh, ccd: true, density: o.density, health: o.health ?? 40,
    linvel: { x: dir.x * o.speed, y: dir.y * o.speed, z: dir.z * o.speed },
    angularDamping: o.angularDamping ?? 0.9,
  });
  if (o.gravityScale != null) { try { p.rb.setGravityScale(o.gravityScale, true); } catch (err) { /* older rapier */ } }
  p.userData.shooter = owner;
  let life = 0;
  const prev = p.position.clone();
  const strike = (other, point) => {
    if (!other || other === owner || other.removed || p.removed) return;
    if (p.userData._done) return;
    p.userData._done = true;
    if (point) { try { p.rb.setTranslation({ x: point.x, y: point.y, z: point.z }, true); } catch (err) { /* */ } }
    o.hit(p, other);
  };
  p.onUpdate = (dt) => {
    life += dt;
    if (o.trail) o.trail(p, dt, life);
    // Sweep from where it was to where it is: a 34 m/s rocket covers half a metre per tick and a
    // slow frame is far worse, so contact events alone let it tunnel straight through walls.
    if (o.hit && !p.userData._done && !p.removed) {
      const h = sweepEntity(p, prev, owner);
      if (h && h.entity) { strike(h.entity, h.point); }
    }
    if (!p.removed) prev.copy(p.position);
    if (life > (o.life ?? 8) && !p.removed) { if (o.expire) o.expire(p); else p.remove(); }
  };
  if (o.hit) p.onTouch = (other) => strike(other, null);
  return p;
}

function detonate(ent, cfg) {
  if (!ent || ent.userData._boomed) return;
  ent.userData._boomed = true;
  const p = ent.position;
  Game.systems?.explode?.(p, {
    radius: cfg.radius ?? 5, power: cfg.power ?? 40, damage: cfg.damage ?? 250,
    fire: !!cfg.fire, source: cfg.source || ent,
  });
  Game.fx?.explosion?.(p, cfg.radius ?? 5);
  Game.fx?.flash?.(0xffb050, clamp((cfg.radius ?? 5) / 12, 0.2, 1));
  Game.audio?.play?.('explosion');
  if (cfg.fire) Game.systems?.igniteArea?.(p, (cfg.radius ?? 5) * 0.7);
  if (cfg.keep !== true) ent.remove();
}

// ── projectile meshes ────────────────────────────────────────────────────────
function rocketMesh() {
  return grp(
    mkCyl(0.075, 0.34, M(0x4a5058, { roughness: 0.4, metalness: 0.8 })),
    mkCone(0.075, 0.16, M(0xc0392b, { roughness: 0.5 }), [0, 0.24, 0]),
    mkCyl(0.05, 0.1, M(0x22252a, { roughness: 0.8 }), [0, -0.2, 0], null, 10),
    mkBox(0.012, 0.12, 0.14, M(0x7a8089, { roughness: 0.5, metalness: 0.7 }), [0, -0.14, 0]),
    mkBox(0.14, 0.12, 0.012, M(0x7a8089, { roughness: 0.5, metalness: 0.7 }), [0, -0.14, 0]),
  );
}
function grenadeShellMesh(c = 0x3f5a33) {
  return grp(
    mkSph(0.075, M(c, { roughness: 0.7, metalness: 0.3 }), null, 12),
    mkCyl(0.03, 0.05, M(0x8a9099, { roughness: 0.4, metalness: 0.9 }), [0, 0.07, 0], null, 8),
  );
}
function nailMesh() {
  return grp(
    mkCyl(0.011, 0.18, M(0xb9bfc6, { roughness: 0.3, metalness: 0.95 }), null, null, 8),
    mkCone(0.011, 0.05, M(0xd0d6dc, { roughness: 0.3, metalness: 0.95 }), [0, 0.11, 0], null, 8),
    mkCyl(0.028, 0.012, M(0xb9bfc6, { roughness: 0.3, metalness: 0.95 }), [0, -0.09, 0], null, 8),
  );
}
function harpoonMesh() {
  return grp(
    mkCyl(0.022, 0.7, M(0x6d737a, { roughness: 0.35, metalness: 0.9 }), null, null, 8),
    mkCone(0.055, 0.18, M(0xbfc6cd, { roughness: 0.25, metalness: 0.95 }), [0, 0.42, 0], null, 8),
    mkBox(0.005, 0.1, 0.09, M(0x9aa1a8, { roughness: 0.3, metalness: 0.9 }), [0, 0.3, 0.04], [0.5, 0, 0]),
    mkBox(0.09, 0.1, 0.005, M(0x9aa1a8, { roughness: 0.3, metalness: 0.9 }), [0, -0.3, 0]),
  );
}
function plasmaMesh() {
  return grp(
    mkIco(0.11, M(0x66ffdd, { roughness: 0.15, metalness: 0.0, emissive: 0x2ad4b0 }), null, 1),
    mkIco(0.16, M(0x2ad4b0, { roughness: 0.4, transparent: true, opacity: 0.35 }), null, 0),
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MELEE
// ─────────────────────────────────────────────────────────────────────────────

function makeMelee(def) {
  return (position, opts = {}) => {
    const e = Game.createEntity({
      shapes: def.shapes, position, quaternion: opts.quaternion,
      material: def.material || 'metal', name: def.name, kind: 'item',
      mesh: def.build(), tags: ['weapon', 'melee'], ccd: true,
      health: def.health ?? 220, density: def.density,
    });
    e.userData.sharpness = def.sharpness ?? 0.2;
    e.userData.damageMult = def.damageMult ?? 1;
    e.userData.melee = { sharpness: e.userData.sharpness, damageMult: e.userData.damageMult, _t: 0 };
    e.onTouch = (other) => meleeHit(e, other, 0);

    const w = {
      kind: 'melee', ammo: Infinity, maxAmmo: Infinity, auto: false,
      rpm: 160, cd: 0, trigger: false,
      muzzle: new THREE.Vector3(0, 0, -(def.reach ?? 0.4)),
      fire() {
        if (w.cd > 0 || e.removed) return false;
        w.cd = 0.32;
        const f = dirOf(e, FWD), m = e.mass || 1;
        e.applyImpulse(f.clone().multiplyScalar((def.swing ?? 9) * m));
        e.applyTorqueImpulse(dirOf(e, RIGHT).multiplyScalar(-(def.swing ?? 9) * 0.02 * m));
        Game.audio?.play?.('swing');
        return true;
      },
      reload() { return false; },
      setTrigger(v) { w.trigger = !!v; if (v) w.fire(); },
    };
    e.userData.weapon = w;
    attachAim(e, w);
    e.onUpdate = (dt) => {
      if (w.cd > 0) w.cd -= dt;
      if (def.tick) def.tick(e, w, dt);
    };
    if (def.setup) def.setup(e, w);
    return e;
  };
}

const bladeMat = () => M(0xd3d9df, { roughness: 0.18, metalness: 0.98 });
const handleMat = (c = 0x2b2f34) => M(c, { roughness: 0.85, metalness: 0.05 });
const haftMat = () => M(0x8a5c30, { roughness: 0.9 });

export const MELEE = {
  knife: {
    name: 'Combat Knife', category: 'melee', icon: '🔪',
    desc: 'Small, fast and disturbingly sharp.',
    spawn: makeMelee({
      name: 'Combat Knife', sharpness: 0.95, damageMult: 0.9, reach: 0.28, swing: 11, density: 6,
      shapes: [{ shape: { type: 'box', size: [0.02, 0.05, 0.28] }, offset: [0, 0, -0.16] },
      { shape: { type: 'box', size: [0.035, 0.04, 0.13] }, offset: [0, 0, 0.06] }],
      build: () => grp(
        mkBox(0.018, 0.05, 0.28, bladeMat(), [0, 0, -0.16]),
        mkCone(0.03, 0.07, bladeMat(), [0, 0, -0.32], [-Math.PI / 2, 0, 0], 4),
        mkBox(0.05, 0.075, 0.022, handleMat(0x3b4046), [0, 0, -0.005]),
        mkBox(0.032, 0.038, 0.13, handleMat(), [0, 0, 0.07]),
        mkBox(0.036, 0.042, 0.02, handleMat(0x1c1f22), [0, 0, 0.14]),
      ),
    }),
  },
  machete: {
    name: 'Machete', category: 'melee', icon: '🗡️',
    desc: 'A wide chopping blade for messy work.',
    spawn: makeMelee({
      name: 'Machete', sharpness: 0.9, damageMult: 1.35, reach: 0.45, swing: 10, density: 6,
      shapes: [{ shape: { type: 'box', size: [0.02, 0.09, 0.5] }, offset: [0, 0, -0.3] },
      { shape: { type: 'box', size: [0.04, 0.05, 0.16] }, offset: [0, 0, 0.06] }],
      build: () => grp(
        mkBox(0.016, 0.085, 0.5, bladeMat(), [0, 0.01, -0.3]),
        mkBox(0.02, 0.03, 0.5, M(0xa8b0b8, { roughness: 0.3, metalness: 0.95 }), [0, 0.045, -0.3]),
        mkCone(0.05, 0.09, bladeMat(), [0, 0.01, -0.58], [-Math.PI / 2, 0, 0], 4),
        mkBox(0.06, 0.09, 0.02, handleMat(0x1c1f22), [0, 0, -0.03]),
        mkBox(0.04, 0.05, 0.17, handleMat(0x4a3324), [0, 0, 0.07]),
      ),
    }),
  },
  katana: {
    name: 'Katana', category: 'melee', icon: '⚔️',
    desc: 'Long folded blade that slices clean through.',
    spawn: makeMelee({
      name: 'Katana', sharpness: 1.0, damageMult: 1.5, reach: 0.7, swing: 12, density: 5,
      shapes: [{ shape: { type: 'box', size: [0.018, 0.06, 0.9] }, offset: [0, 0, -0.5] },
      { shape: { type: 'box', size: [0.04, 0.045, 0.28] }, offset: [0, 0, 0.14] }],
      build: () => grp(
        mkBox(0.014, 0.055, 0.9, M(0xe4eaf0, { roughness: 0.1, metalness: 1 }), [0, 0, -0.5]),
        mkBox(0.016, 0.016, 0.9, M(0xb9c2ca, { roughness: 0.25, metalness: 1 }), [0, 0.02, -0.5]),
        mkCone(0.04, 0.1, M(0xe4eaf0, { roughness: 0.1, metalness: 1 }), [0, 0, -0.98], [-Math.PI / 2, 0, 0], 4),
        mkCyl(0.055, 0.016, M(0x3a2f1e, { roughness: 0.5, metalness: 0.6 }), [0, 0, -0.03], [Math.PI / 2, 0, 0], 12),
        mkBox(0.036, 0.045, 0.3, handleMat(0x1d1f22), [0, 0, 0.14]),
        mkCyl(0.028, 0.02, M(0xc9a227, { roughness: 0.3, metalness: 1 }), [0, 0, 0.29], [Math.PI / 2, 0, 0], 10),
      ),
    }),
  },
  axe: {
    name: 'Fire Axe', category: 'melee', icon: '🪓',
    desc: 'Heavy head, sharp bit — takes limbs off.',
    spawn: makeMelee({
      name: 'Fire Axe', sharpness: 0.75, damageMult: 2.0, reach: 0.55, swing: 9, density: 4,
      shapes: [{ shape: { type: 'box', size: [0.05, 0.24, 0.16] }, offset: [0, 0, -0.42] },
      { shape: { type: 'box', size: [0.05, 0.05, 0.9] }, offset: [0, 0, 0.05] }],
      build: () => grp(
        mkCyl(0.026, 0.95, haftMat(), [0, 0, 0.05], [Math.PI / 2, 0, 0], 10),
        mkBox(0.05, 0.05, 0.12, handleMat(0xc0392b), [0, 0, 0.48]),
        mkBox(0.045, 0.13, 0.13, M(0x4d5359, { roughness: 0.5, metalness: 0.85 }), [0, 0, -0.4]),
        mkBox(0.02, 0.24, 0.11, bladeMat(), [0, 0, -0.47]),
        mkBox(0.038, 0.07, 0.1, M(0x4d5359, { roughness: 0.5, metalness: 0.85 }), [0, 0.06, -0.33]),
      ),
    }),
  },
  sledgehammer: {
    name: 'Sledgehammer', category: 'melee', icon: '🔨',
    desc: 'Pure blunt force — pulps whatever it lands on.',
    spawn: makeMelee({
      name: 'Sledgehammer', sharpness: 0.03, damageMult: 3.6, reach: 0.6, swing: 8, density: 6,
      shapes: [{ shape: { type: 'cylinder', radius: 0.09, halfHeight: 0.13 }, offset: [0, 0, -0.5], rot: qEuler(0, 0, Math.PI / 2) },
      { shape: { type: 'box', size: [0.05, 0.05, 1.0] }, offset: [0, 0, 0.02] }],
      build: () => grp(
        mkCyl(0.028, 1.05, haftMat(), [0, 0, 0.02], [Math.PI / 2, 0, 0], 10),
        mkBox(0.055, 0.055, 0.16, handleMat(0x1d2024), [0, 0, 0.46]),
        mkCyl(0.09, 0.26, M(0x565c63, { roughness: 0.55, metalness: 0.85 }), [0, 0, -0.5], [0, 0, Math.PI / 2], 14),
        mkCyl(0.095, 0.03, M(0x2f3439, { roughness: 0.6, metalness: 0.7 }), [-0.13, 0, -0.5], [0, 0, Math.PI / 2], 14),
        mkCyl(0.095, 0.03, M(0x2f3439, { roughness: 0.6, metalness: 0.7 }), [0.13, 0, -0.5], [0, 0, Math.PI / 2], 14),
      ),
    }),
  },
  bat: {
    name: 'Baseball Bat', category: 'melee', icon: '🏏',
    desc: 'Classic blunt instrument with a satisfying crack.',
    spawn: makeMelee({
      name: 'Baseball Bat', material: 'wood', sharpness: 0.05, damageMult: 2.1, reach: 0.5, swing: 11,
      shapes: [{ shape: { type: 'cylinder', radius: 0.055, halfHeight: 0.3 }, offset: [0, 0, -0.35], rot: qEuler(Math.PI / 2, 0, 0) },
      { shape: { type: 'cylinder', radius: 0.028, halfHeight: 0.28 }, offset: [0, 0, 0.25], rot: qEuler(Math.PI / 2, 0, 0) }],
      build: () => grp(
        mkTaper(0.056, 0.036, 0.66, M(0xbd8f52, { roughness: 0.8 }), [0, 0, -0.34], [-Math.PI / 2, 0, 0], 14),
        mkTaper(0.036, 0.026, 0.5, M(0xbd8f52, { roughness: 0.8 }), [0, 0, 0.24], [-Math.PI / 2, 0, 0], 14),
        mkCyl(0.055, 0.03, M(0x8a6234, { roughness: 0.8 }), [0, 0, -0.67], [Math.PI / 2, 0, 0], 14),
        mkCyl(0.03, 0.16, M(0x1f2226, { roughness: 0.95 }), [0, 0, 0.42], [Math.PI / 2, 0, 0], 12),
      ),
    }),
  },
  crowbar: {
    name: 'Crowbar', category: 'melee', icon: '🔧',
    desc: 'Bent steel bar. Familiar, isn\'t it.',
    spawn: makeMelee({
      name: 'Crowbar', sharpness: 0.3, damageMult: 1.9, reach: 0.45, swing: 10, density: 7,
      shapes: [{ shape: { type: 'box', size: [0.035, 0.06, 0.85] }, offset: [0, 0, 0] },
      { shape: { type: 'box', size: [0.035, 0.16, 0.1] }, offset: [0, 0.09, -0.42] }],
      build: () => {
        const m = M(0xd05a26, { roughness: 0.55, metalness: 0.75 });
        return grp(
          mkCyl(0.024, 0.86, m, [0, 0, 0], [Math.PI / 2, 0, 0], 10),
          mkCyl(0.024, 0.2, m, [0, 0.08, -0.41], [-0.7, 0, 0], 10),
          mkBox(0.03, 0.05, 0.09, m, [0, 0.17, -0.46], [0.6, 0, 0]),
          mkCyl(0.024, 0.14, m, [0, 0.05, 0.44], [0.8, 0, 0], 10),
        );
      },
    }),
  },
  spear: {
    name: 'Spear', category: 'melee', icon: '🔱',
    desc: 'Long reach, pierces straight through.',
    spawn: makeMelee({
      name: 'Spear', material: 'wood', sharpness: 1.0, damageMult: 1.3, reach: 1.0, swing: 14, density: 1.5,
      shapes: [{ shape: { type: 'cylinder', radius: 0.03, halfHeight: 0.9 }, offset: [0, 0, 0.15], rot: qEuler(Math.PI / 2, 0, 0) },
      { shape: { type: 'box', size: [0.03, 0.08, 0.32] }, offset: [0, 0, -0.9] }],
      build: () => grp(
        mkCyl(0.028, 1.8, haftMat(), [0, 0, 0.15], [Math.PI / 2, 0, 0], 10),
        mkCyl(0.036, 0.1, M(0x4a3324, { roughness: 0.9 }), [0, 0, -0.7], [Math.PI / 2, 0, 0], 10),
        mkBox(0.016, 0.075, 0.24, bladeMat(), [0, 0, -0.86]),
        mkCone(0.045, 0.14, bladeMat(), [0, 0, -1.03], [-Math.PI / 2, 0, 0], 4),
      ),
    }),
  },
  pitchfork: {
    name: 'Pitchfork', category: 'melee', icon: '🍴',
    desc: 'Three prongs of rustic agony.',
    spawn: makeMelee({
      name: 'Pitchfork', material: 'wood', sharpness: 0.9, damageMult: 1.25, reach: 0.9, swing: 12, density: 1.6,
      shapes: [{ shape: { type: 'cylinder', radius: 0.03, halfHeight: 0.8 }, offset: [0, 0, 0.25], rot: qEuler(Math.PI / 2, 0, 0) },
      { shape: { type: 'box', size: [0.28, 0.05, 0.45] }, offset: [0, 0, -0.75] }],
      build: () => {
        const g = grp(
          mkCyl(0.028, 1.6, haftMat(), [0, 0, 0.25], [Math.PI / 2, 0, 0], 10),
          mkBox(0.26, 0.05, 0.06, M(0x6d737a, { roughness: 0.4, metalness: 0.9 }), [0, 0, -0.56]),
        );
        for (const x of [-0.1, 0, 0.1]) {
          g.add(mkCyl(0.016, 0.42, M(0xb9bfc6, { roughness: 0.3, metalness: 0.95 }), [x, 0, -0.77], [Math.PI / 2, 0, 0], 8));
          g.add(mkCone(0.016, 0.08, bladeMat(), [x, 0, -1.02], [-Math.PI / 2, 0, 0], 8));
        }
        return g;
      },
    }),
  },
  mace: {
    name: 'Spiked Mace', category: 'melee', icon: '🏐',
    desc: 'A spiked iron ball on a stick.',
    spawn: makeMelee({
      name: 'Spiked Mace', sharpness: 0.5, damageMult: 2.8, reach: 0.5, swing: 9, density: 6,
      shapes: [{ shape: { type: 'sphere', radius: 0.14 }, offset: [0, 0, -0.48] },
      { shape: { type: 'box', size: [0.05, 0.05, 0.75] }, offset: [0, 0, 0.05] }],
      build: () => {
        const m = M(0x4a5057, { roughness: 0.6, metalness: 0.85 });
        const g = grp(
          mkCyl(0.026, 0.78, handleMat(0x3a2a1c), [0, 0, 0.06], [Math.PI / 2, 0, 0], 10),
          mkSph(0.12, m, [0, 0, -0.48], 14),
          mkCyl(0.04, 0.1, m, [0, 0, -0.32], [Math.PI / 2, 0, 0], 10),
        );
        const dirs = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, -1], [0.7, 0.7, 0], [-0.7, 0.7, 0], [0.7, -0.7, 0], [-0.7, -0.7, 0]];
        for (const d of dirs) {
          const s = mkCone(0.028, 0.11, M(0xb3bac1, { roughness: 0.3, metalness: 0.95 }), [d[0] * 0.15, d[1] * 0.15, -0.48 + d[2] * 0.15], null, 6);
          s.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(d[0], d[1], d[2]).normalize());
          g.add(s);
        }
        return g;
      },
    }),
  },
  shovel: {
    name: 'Shovel', category: 'melee', icon: '🥄',
    desc: 'Flat steel scoop with a nasty edge.',
    spawn: makeMelee({
      name: 'Shovel', material: 'wood', sharpness: 0.45, damageMult: 1.7, reach: 0.55, swing: 10, density: 2,
      shapes: [{ shape: { type: 'cylinder', radius: 0.03, halfHeight: 0.5 }, offset: [0, 0, 0.2], rot: qEuler(Math.PI / 2, 0, 0) },
      { shape: { type: 'box', size: [0.24, 0.06, 0.32] }, offset: [0, 0, -0.6] }],
      build: () => grp(
        mkCyl(0.028, 1.0, haftMat(), [0, 0, 0.2], [Math.PI / 2, 0, 0], 10),
        mkBox(0.09, 0.05, 0.1, handleMat(0x3a2a1c), [0, 0, 0.68]),
        mkBox(0.22, 0.03, 0.3, M(0x7d848b, { roughness: 0.5, metalness: 0.85 }), [0, 0, -0.58], [0.12, 0, 0]),
        mkBox(0.22, 0.02, 0.05, bladeMat(), [0, -0.02, -0.73]),
        mkBox(0.03, 0.06, 0.16, M(0x7d848b, { roughness: 0.5, metalness: 0.85 }), [0, 0.02, -0.4]),
      ),
    }),
  },
  hammer: {
    name: 'Claw Hammer', category: 'melee', icon: '🔨',
    desc: 'One-handed, quick, and blunt.',
    spawn: makeMelee({
      name: 'Claw Hammer', sharpness: 0.15, damageMult: 1.6, reach: 0.3, swing: 12, density: 6,
      shapes: [{ shape: { type: 'box', size: [0.05, 0.06, 0.16] }, offset: [0, 0, -0.24] },
      { shape: { type: 'box', size: [0.04, 0.04, 0.36] }, offset: [0, 0, 0.02] }],
      build: () => grp(
        mkCyl(0.021, 0.4, handleMat(0x2f7d4f), [0, 0, 0.03], [Math.PI / 2, 0, 0], 10),
        mkCyl(0.038, 0.09, M(0x5b6169, { roughness: 0.5, metalness: 0.9 }), [0, 0, -0.28], [Math.PI / 2, 0, 0], 12),
        mkBox(0.045, 0.05, 0.1, M(0x5b6169, { roughness: 0.5, metalness: 0.9 }), [0, 0, -0.2]),
        mkBox(0.035, 0.09, 0.06, M(0x5b6169, { roughness: 0.5, metalness: 0.9 }), [0, 0.05, -0.15], [-0.6, 0, 0]),
      ),
    }),
  },
  chainsaw: {
    name: 'Chainsaw', category: 'melee', icon: '🪚',
    desc: 'Pull the trigger and hold on — it never stops cutting.',
    spawn: makeMelee({
      name: 'Chainsaw', sharpness: 1.0, damageMult: 1.6, reach: 0.6, swing: 6, density: 3, health: 260,
      shapes: [{ shape: { type: 'box', size: [0.16, 0.2, 0.3] }, offset: [0, 0, 0.16] },
      { shape: { type: 'box', size: [0.05, 0.12, 0.6] }, offset: [0, 0.01, -0.32] }],
      build: () => {
        const body = M(0xd9a11c, { roughness: 0.6, metalness: 0.2 });
        const bar = M(0x9aa1a8, { roughness: 0.35, metalness: 0.9 });
        const g = grp(
          mkBox(0.16, 0.2, 0.3, body, [0, 0, 0.16]),
          mkBox(0.17, 0.09, 0.12, M(0x2b2f34, { roughness: 0.8 }), [0, 0.07, 0.05]),
          mkBox(0.03, 0.13, 0.03, M(0x2b2f34, { roughness: 0.8 }), [0, 0.14, 0.3]),
          mkBox(0.15, 0.03, 0.16, M(0x2b2f34, { roughness: 0.8 }), [0, 0.15, 0.16]),
          mkBox(0.04, 0.11, 0.62, bar, [0, 0.01, -0.32]),
          mkCyl(0.055, 0.042, bar, [0, 0.01, -0.62], [Math.PI / 2, 0, 0], 12),
        );
        const teeth = new THREE.Group();
        teeth.name = 'teeth';
        const tm = M(0xdde3e9, { roughness: 0.2, metalness: 1 });
        for (let i = 0; i < 14; i++) {
          const z = -0.05 - i * 0.045;
          teeth.add(mkBox(0.045, 0.022, 0.02, tm, [0, 0.065, z]));
          teeth.add(mkBox(0.045, 0.022, 0.02, tm, [0, -0.045, z]));
        }
        g.add(teeth);
        return g;
      },
      setup(e, w) {
        w.running = false;
        w.auto = true;
        w.fire = () => { w.running = !w.running; Game.audio?.play?.('saw'); return true; };
        w.setTrigger = (v) => { if (v) w.fire(); };
        e.userData.chainsaw = w;
      },
      tick(e, w, dt) {
        if (!w.running) return;
        w._acc = (w._acc || 0) + dt;
        const teeth = e.object3d && e.object3d.getObjectByName('teeth');
        if (teeth) teeth.position.z = ((teeth.position.z + dt * 6) % 0.045);
        if (w._acc < 0.07) return;
        const step = w._acc; w._acc = 0;
        const tip = pointOf(e, new THREE.Vector3(0, 0.01, -0.45));
        const fwd = dirOf(e, FWD);
        Game.fx?.spark?.(tip, fwd, 1);
        let touched = false;
        for (const t of entitiesInSphere(tip, 0.45)) {
          if (t === e || t.removed || t.isStatic) continue;
          touched = true;
          t.damage(140 * step, { type: 'sharp', point: tip, normal: fwd.clone().negate(), source: e });
          if (t.material && t.material.gore) Game.fx?.blood?.(tip, fwd, 8);
          applyKnock(t, fwd, 0.8, tip);
        }
        if (touched) Game.audio?.play?.('saw');
      },
    }),
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// GUNS
// ─────────────────────────────────────────────────────────────────────────────

export const GUNS = {
  pistol: {
    name: 'Pistol', category: 'guns', icon: '🔫',
    desc: 'Reliable 9mm sidearm.',
    spawn: makeGun({
      name: 'Pistol', ammo: 15, rpm: 340, reloadTime: 1.3,
      gun: gunFactory({ L: 0.2, H: 0.095, W: 0.05, barrelLen: 0.1, barrelR: 0.018, gripLen: 0.15, mag: 0.02, color: 0x2e3238 }),
      shoot(e, w) {
        const dir = fireDir(e, 0);
        shootBullet(e, {
          dir, spread: 0.004, speed: 360, mass: 0.008, caliber: 0.009,
          dmg: 34, knock: 1.6, tracer: 0.12,
        });
        recoil(e, dir, 1.2); flash(e, dir); Game.audio?.play?.('shot');
      },
    }),
  },
  revolver: {
    name: 'Revolver', category: 'guns', icon: '🤠',
    desc: 'Six heavy magnum rounds, huge punch.',
    spawn: makeGun({
      name: 'Revolver', ammo: 6, rpm: 150, reloadTime: 2.2,
      gun: gunFactory({
        L: 0.16, H: 0.09, W: 0.048, barrelLen: 0.17, barrelR: 0.021, gripLen: 0.15, color: 0x3a3f45,
        extra(g) { g.add(mkCyl(0.045, 0.08, M(0x6b727a, { roughness: 0.3, metalness: 0.95 }), [0, 0.005, 0.0], [Math.PI / 2, 0, 0], 12)); },
      }),
      shoot(e, w) {
        const dir = fireDir(e, 0);
        shootBullet(e, {
          dir, spread: 0.005, speed: 430, mass: 0.0155, caliber: 0.0113,
          dmg: 70, knock: 3.2, tracer: 0.2,
        });
        recoil(e, dir, 2.8); flash(e, dir); Game.audio?.play?.('shot');
      },
    }),
  },
  smg: {
    name: 'SMG', category: 'guns', icon: '💥',
    desc: 'Fast, twitchy and inaccurate at range.',
    spawn: makeGun({
      name: 'SMG', ammo: 32, rpm: 950, auto: true, reloadTime: 1.6,
      gun: gunFactory({ L: 0.3, H: 0.1, W: 0.055, barrelLen: 0.13, gripLen: 0.16, mag: 0.2, stock: true, color: 0x24272c }),
      shoot(e, w) {
        const dir = fireDir(e, 0);
        shootBullet(e, {
          dir, spread: 0.014, speed: 400, mass: 0.008, caliber: 0.009,
          dmg: 22, knock: 1.0, tracer: 0.2,
        });
        recoil(e, dir, 0.7); flash(e, dir); Game.audio?.play?.('shot');
      },
    }),
  },
  rifle: {
    name: 'Assault Rifle', category: 'guns', icon: '🎯',
    desc: 'Full-auto workhorse with decent range.',
    spawn: makeGun({
      name: 'Assault Rifle', ammo: 30, rpm: 660, auto: true, reloadTime: 2.0,
      gun: gunFactory({ L: 0.42, H: 0.1, W: 0.06, barrelLen: 0.3, gripLen: 0.16, mag: 0.22, magTilt: 0.25, stock: true, foregrip: true, scope: true, color: 0x2b2f35 }),
      shoot(e, w) {
        const dir = fireDir(e, 0);
        shootBullet(e, {
          dir, spread: 0.004, speed: 780, mass: 0.008, caliber: 0.0079,
          dmg: 42, knock: 1.8, tracer: 0.3,
        });
        recoil(e, dir, 1.1); flash(e, dir); Game.audio?.play?.('rifle');
      },
    }),
  },
  shotgun: {
    name: 'Shotgun', category: 'guns', icon: '🦆',
    desc: 'Nine pellets of close-range persuasion.',
    spawn: makeGun({
      name: 'Shotgun', ammo: 6, rpm: 75, reloadTime: 2.6,
      gun: gunFactory({ L: 0.4, H: 0.1, W: 0.07, barrelLen: 0.42, barrelR: 0.028, barrels: 2, barrelSpread: 0.032, gripLen: 0.15, stock: true, wood: true, color: 0x33261a }),
      shoot(e, w) {
        const dir = fireDir(e, 0);
        // ten real pellets in a cone — each one flies, drops and penetrates on its own
        for (let i = 0; i < 10; i++) {
          shootBullet(e, {
            dir, spread: 0.075, kind: 'pellet',
            speed: 400 + rnd(-25, 25), mass: 0.0035, caliber: 0.0084,
            dmg: 15, knock: 1.1, tracer: 0.08,
          });
        }
        recoil(e, dir, 4.5); flash(e, dir); Game.audio?.play?.('shotgun');
      },
    }),
  },
  sniper: {
    name: 'Sniper Rifle', category: 'guns', icon: '🔭',
    desc: 'One shot, one very large hole.',
    spawn: makeGun({
      name: 'Sniper Rifle', ammo: 5, rpm: 45, reloadTime: 3.0,
      gun: gunFactory({ L: 0.5, H: 0.1, W: 0.06, barrelLen: 0.62, barrelR: 0.024, gripLen: 0.16, mag: 0.12, stock: true, scope: true, foregrip: true, color: 0x1f2429 }),
      shoot(e, w) {
        const dir = fireDir(e, 0);
        shootBullet(e, {
          dir, spread: 0.002, speed: 900, mass: 0.0117, caliber: 0.0127,
          dmg: 190, knock: 7, drag: 0.26, tracer: 1,
        });
        recoil(e, dir, 6); flash(e, dir); Game.audio?.play?.('rifle');
      },
    }),
  },
  minigun: {
    name: 'Minigun', category: 'guns', icon: '🌀',
    desc: 'Spins up, then deletes everything in front of it.',
    spawn: makeGun({
      name: 'Minigun', ammo: 250, rpm: 1800, auto: true, reloadTime: 5, density: 5,
      gun: gunFactory({ L: 0.44, H: 0.16, W: 0.15, barrelLen: 0.5, barrelR: 0.018, barrels: 6, barrelSpread: 0.055, gripLen: 0.17, drum: true, color: 0x30353b }),
      rpmFn: (w) => 240 + 1560 * w.spin,
      canFire: (e, w) => w.spin > 0.55,
      tick(e, w, dt) {
        // `intent` covers a bare fire() call: the barrels have to spool up either way
        const want = (w.trigger || w.intent > 0) ? 1 : 0;
        w.spin = clamp(w.spin + (want ? dt / 1.1 : -dt / 1.4), 0, 1);
        const b = e.object3d && e.object3d.getObjectByName('barrels');
        if (b) b.rotation.z += w.spin * dt * 26;
        if (w.spin > 0.02 && w.spin < 0.56 && w.trigger) Game.audio?.play?.('engine');
      },
      shoot(e, w) {
        const dir = fireDir(e, 0);
        shootBullet(e, {
          dir, spread: 0.022, speed: 850, mass: 0.010, caliber: 0.0079,
          dmg: 26, knock: 1.2, tracer: 0.25,
        });
        recoil(e, dir, 0.5); flash(e, dir); Game.audio?.play?.('shot');
      },
    }),
  },
  nailgun: {
    name: 'Nailgun', category: 'guns', icon: '📌',
    desc: 'Fires steel nails that pin bodies to walls.',
    spawn: makeGun({
      name: 'Nailgun', ammo: 40, rpm: 260, auto: true, reloadTime: 1.8,
      gun: gunFactory({ L: 0.24, H: 0.11, W: 0.07, barrelLen: 0.1, barrelR: 0.016, gripLen: 0.16, mag: 0.16, color: 0xc03a2f, accent: 0x2b2f34 }),
      shoot(e, w) {
        const dir = fireDir(e, 0);
        // A nail that punches into something and stops inside it stays there: ballistics.js
        // welds it to whatever it stopped in with a fixed joint.
        shootBullet(e, {
          dir, spread: 0.007, kind: 'nail',
          speed: 95, mass: 0.02, caliber: 0.004,
          dmg: 34, knock: 1.2, pin: true,
          meshKey: 'nail', meshFactory: nailMesh, colliderRadius: 0.016, offset: 0.2,
        });
        recoil(e, dir, 0.6); flash(e, dir); Game.audio?.play?.('shot');
      },
    }),
  },
  harpoon_gun: {
    name: 'Harpoon Gun', category: 'guns', icon: '🐋',
    desc: 'Spears a target and yanks it toward you.',
    spawn: makeGun({
      name: 'Harpoon Gun', ammo: 3, rpm: 50, reloadTime: 2.6,
      gun: gunFactory({ L: 0.32, H: 0.12, W: 0.08, barrelLen: 0.34, barrelR: 0.034, gripLen: 0.16, stock: true, color: 0x1e5f6b, accent: 0x2b2f34 }),
      shoot(e, w) {
        const dir = fireDir(e, 0);
        // heavy and slow: it arcs, it hits hard, it pins, and it drags the target back
        shootBullet(e, {
          dir, spread: 0.004, kind: 'harpoon',
          speed: 62, mass: 1.1, caliber: 0.045,
          dmg: 130, knock: 6, pin: true, pull: 1, drag: 0.5,
          meshKey: 'harpoon', meshFactory: harpoonMesh, colliderRadius: 0.05, offset: 0.55,
        });
        recoil(e, dir, 3); flash(e, dir); Game.audio?.play?.('shot');
      },
    }),
  },
  rocket_launcher: {
    name: 'Rocket Launcher', category: 'guns', icon: '🚀',
    desc: 'One rocket, one crater.',
    spawn: makeGun({
      name: 'Rocket Launcher', ammo: 1, rpm: 40, reloadTime: 3.2, density: 3,
      gun: gunFactory({
        L: 0.9, H: 0.17, W: 0.17, barrelLen: 0.24, barrelR: 0.085, gripLen: 0.16, ejector: false,
        color: 0x3f5233, accent: 0x2a331f, scope: true,
        extra(g) { g.add(mkCyl(0.1, 0.16, M(0x2a331f, { roughness: 0.8 }), [0, 0, 0.5], [Math.PI / 2, 0, 0], 14)); },
      }),
      shoot(e, w) {
        const dir = fireDir(e, 0.004);
        const r = spawnProjectile(e, {
          dir, speed: 34, shape: { type: 'capsule', radius: 0.08, halfHeight: 0.16 },
          material: 'metal', name: 'Rocket', mesh: rocketMesh(), gravityScale: 0.12, life: 7, density: 1.5,
          trail: (p) => { Game.fx?.smoke?.(p.position, 0.35); },
          expire: (p) => detonate(p, { radius: 6.5, power: 55, damage: 320, fire: true, source: e }),
          hit: (p, other) => detonate(p, { radius: 6.5, power: 55, damage: 320, fire: true, source: e }),
        });
        r.userData.rocket = true;
        recoil(e, dir, 3.5); flash(e, dir); Game.audio?.play?.('shot');
      },
    }),
  },
  grenade_launcher: {
    name: 'Grenade Launcher', category: 'guns', icon: '🧨',
    desc: 'Lobs bouncing grenades that blow on contact.',
    spawn: makeGun({
      name: 'Grenade Launcher', ammo: 6, rpm: 90, reloadTime: 3.0, density: 3,
      gun: gunFactory({
        L: 0.4, H: 0.14, W: 0.12, barrelLen: 0.3, barrelR: 0.055, gripLen: 0.16, stock: true, drum: true,
        color: 0x35383c, accent: 0x22252a,
      }),
      shoot(e, w) {
        const dir = fireDir(e, 0.01).add(new THREE.Vector3(0, 0.1, 0)).normalize();
        spawnProjectile(e, {
          dir, speed: 22, shape: { type: 'sphere', radius: 0.075 },
          material: 'explosive', name: 'Grenade', mesh: grenadeShellMesh(0x4a5a2f), life: 3.2, density: 2,
          expire: (p) => detonate(p, { radius: 5, power: 45, damage: 240, source: e }),
          hit: (p, other) => detonate(p, { radius: 5, power: 45, damage: 240, source: e }),
        });
        recoil(e, dir, 2); flash(e, dir); Game.audio?.play?.('shot');
      },
    }),
  },
  flamethrower: {
    name: 'Flamethrower', category: 'guns', icon: '🔥',
    desc: 'Sprays a cone of fire that sets everything alight.',
    spawn: makeGun({
      name: 'Flamethrower', ammo: 300, rpm: 260, auto: true, reloadTime: 3.5, density: 2,
      gun: gunFactory({
        L: 0.34, H: 0.12, W: 0.09, barrelLen: 0.36, barrelR: 0.03, gripLen: 0.16, color: 0x8a3a1e, accent: 0x2b2f34,
        extra(g) {
          g.add(mkCyl(0.075, 0.34, M(0xc0392b, { roughness: 0.6, metalness: 0.3 }), [0.06, -0.02, 0.3], [Math.PI / 2, 0, 0], 12));
          g.add(mkCyl(0.075, 0.34, M(0xd9a11c, { roughness: 0.6, metalness: 0.3 }), [-0.06, -0.02, 0.3], [Math.PI / 2, 0, 0], 12));
          g.add(mkTorus(0.045, 0.012, M(0x8f959d, { roughness: 0.3, metalness: 0.95 }), [0, 0.008, -0.34], [Math.PI / 2, 0, 0], 12));
        },
      }),
      shoot(e, w) {
        const from = muzzlePoint(e);
        const dir = fireDir(e, 0.05);
        const tip = from.clone().addScaledVector(dir, 2.0);
        Game.fx?.smoke?.(tip, 0.25);
        Game.fx?.spark?.(tip, dir, 3);
        Game.audio?.play?.('fire');
        for (const t of entitiesInSphere(from, 5.2)) {
          if (t === e || t.removed) continue;
          const to = t.position.sub(from);
          const d = to.length();
          if (d < 0.2 || d > 5) continue;
          if (to.divideScalar(d).dot(dir) < 0.78) continue;
          t.ignite?.(1);
          t.temperature = Math.max(t.temperature, 320);
          t.damage(6, { type: 'fire', point: t.position, normal: dir.clone().negate(), source: e });
        }
      },
    }),
  },
  laser_cannon: {
    name: 'Laser Cannon', category: 'guns', icon: '🔺',
    desc: 'A searing beam that burns straight through.',
    spawn: makeGun({
      name: 'Laser Cannon', ammo: 24, rpm: 130, auto: true, reloadTime: 2.4,
      gun: gunFactory({
        L: 0.4, H: 0.13, W: 0.09, barrelLen: 0.34, barrelR: 0.035, gripLen: 0.16, stock: true,
        color: 0x20262e, accent: 0x9b1c1c,
        extra(g) {
          g.add(mkCyl(0.05, 0.1, M(0xff4444, { roughness: 0.2, emissive: 0xaa1111 }), [0, 0.01, -0.2], [Math.PI / 2, 0, 0], 12));
          g.add(mkBox(0.02, 0.06, 0.2, M(0xff4444, { roughness: 0.2, emissive: 0xaa1111 }), [0.05, 0.02, 0.02]));
          g.add(mkBox(0.02, 0.06, 0.2, M(0xff4444, { roughness: 0.2, emissive: 0xaa1111 }), [-0.05, 0.02, 0.02]));
        },
      }),
      shoot(e, w) {
        const dir = fireDir(e, 0.002);
        hitscan(e, { dir, dmg: 85, knock: 0.6, range: 400, type: 'laser', ignite: 1, beam: true, beamColor: 0xff3344, beamLife: 0.1 });
        recoil(e, dir, 0.4); flash(e, dir); Game.audio?.play?.('laser');
      },
    }),
  },
  plasma_rifle: {
    name: 'Plasma Rifle', category: 'guns', icon: '⚡',
    desc: 'Slow glowing bolts that detonate in green fire.',
    spawn: makeGun({
      name: 'Plasma Rifle', ammo: 18, rpm: 180, auto: true, reloadTime: 2.2,
      gun: gunFactory({
        L: 0.42, H: 0.13, W: 0.08, barrelLen: 0.26, barrelR: 0.04, gripLen: 0.16, stock: true, foregrip: true,
        color: 0x1c2b2a, accent: 0x14504a,
        extra(g) {
          g.add(mkSph(0.06, M(0x2ad4b0, { roughness: 0.2, emissive: 0x17998a }), [0, 0.02, 0.06], 12));
          g.add(mkTorus(0.05, 0.012, M(0x66ffdd, { roughness: 0.2, emissive: 0x2ad4b0 }), [0, 0.008, -0.32], [Math.PI / 2, 0, 0], 12));
        },
      }),
      shoot(e, w) {
        const dir = fireDir(e, 0.01);
        spawnProjectile(e, {
          dir, speed: 30, shape: { type: 'sphere', radius: 0.11 },
          material: 'plastic', name: 'Plasma Bolt', mesh: plasmaMesh(), gravityScale: 0.02, life: 4, density: 0.3,
          trail: (p) => { Game.fx?.spark?.(p.position, UP, 1); },
          expire: (p) => p.remove(),
          hit: (p, other) => {
            const pt = p.position;
            other.damage(95, { type: 'laser', point: pt, normal: UP.clone(), source: e });
            other.ignite?.(1);
            Game.systems?.explode?.(pt, { radius: 2.4, power: 16, damage: 60, fire: true, source: e });
            Game.fx?.explosion?.(pt, 2.2);
            Game.audio?.play?.('laser');
            p.remove();
          },
        });
        recoil(e, dir, 0.8); flash(e, dir); Game.audio?.play?.('laser');
      },
    }),
  },
  freeze_ray: {
    name: 'Freeze Ray', category: 'guns', icon: '❄️',
    desc: 'Flash-freezes anything it touches solid.',
    spawn: makeGun({
      name: 'Freeze Ray', ammo: 20, rpm: 150, auto: true, reloadTime: 2.4,
      gun: gunFactory({
        L: 0.36, H: 0.13, W: 0.09, barrelLen: 0.28, barrelR: 0.042, gripLen: 0.16, stock: true,
        color: 0x1d3a4d, accent: 0x2f6f92,
        extra(g) {
          g.add(mkCyl(0.06, 0.16, M(0xa8dcf0, { roughness: 0.1, transparent: true, opacity: 0.7 }), [0, 0.02, 0.1], [Math.PI / 2, 0, 0], 12));
          g.add(mkTorus(0.055, 0.013, M(0xd6f2ff, { roughness: 0.1, emissive: 0x6fc9e8 }), [0, 0.008, -0.3], [Math.PI / 2, 0, 0], 12));
        },
      }),
      shoot(e, w) {
        const dir = fireDir(e, 0.006);
        hitscan(e, { dir, dmg: 14, knock: 0.4, range: 90, type: 'shock', freeze: true, beam: true, beamColor: 0x9fe6ff, beamLife: 0.14 });
        recoil(e, dir, 0.3); Game.audio?.play?.('freeze');
      },
    }),
  },
  gravity_gun: {
    name: 'Gravity Gun', category: 'guns', icon: '🧲',
    desc: 'Blast things away, or hold the trigger to pull them in.',
    spawn: makeGun({
      name: 'Gravity Gun', ammo: 999, rpm: 200, reloadTime: 0.1,
      gun: gunFactory({
        L: 0.36, H: 0.16, W: 0.11, barrelLen: 0.2, barrelR: 0.05, gripLen: 0.17, stock: true,
        color: 0x2b3138, accent: 0xd97a1c,
        extra(g) {
          g.add(mkTorus(0.11, 0.022, M(0xd97a1c, { roughness: 0.4, metalness: 0.6 }), [0, 0.01, -0.26], [Math.PI / 2, 0, 0], 16));
          g.add(mkSph(0.055, M(0x66ccff, { roughness: 0.15, emissive: 0x2288cc }), [0, 0.01, -0.24], 12));
          for (const s of [-1, 1]) g.add(mkBox(0.02, 0.05, 0.22, M(0xd97a1c, { roughness: 0.4, metalness: 0.6 }), [s * 0.07, 0.01, -0.2]));
        },
      }),
      setup(e, w) {
        w.altFire = () => {
          const from = muzzlePoint(e), dir = fireDir(e, 0);
          const hit = raycast(from, dir, 45, e);
          Game.fx?.laserBeam?.(from, hit ? hit.point : from.clone().addScaledVector(dir, 45), 0x66ccff, 0.08);
          if (hit && hit.entity && !hit.entity.isStatic) {
            const pull = from.clone().sub(hit.entity.position).normalize();
            applyKnock(hit.entity, pull, 12, hit.point);
          }
          return true;
        };
      },
      shoot(e, w) {
        w.ammo = w.maxAmmo;
        const from = muzzlePoint(e), dir = fireDir(e, 0);
        const hit = raycast(from, dir, 45, e);
        const to = hit ? hit.point : from.clone().addScaledVector(dir, 45);
        Game.fx?.laserBeam?.(from, to, 0x66ccff, 0.1);
        Game.fx?.flash?.(0x66ccff, 0.15);
        for (const t of entitiesInSphere(to, 3.2)) {
          if (t === e || t.removed || t.isStatic) continue;
          const push = t.position.sub(to);
          const d = push.length() || 0.001;
          applyKnock(t, push.divideScalar(d), clamp(18 - d * 3, 3, 18), t.position);
        }
        recoil(e, dir, 1.5);
        Game.audio?.play?.('electric');
      },
    }),
  },
};

// ─────────────────────────────────────────────────────────────────────────────
// EXPLOSIVES
// ─────────────────────────────────────────────────────────────────────────────

/** Wires up the standard "blows up when damaged / burned / destroyed" behaviour. */
function armExplosive(e, cfg) {
  e.onDestroy = () => detonate(e, cfg);
  const prevDamage = e.onDamage;
  e.onDamage = (amount, info) => {
    if (prevDamage) prevDamage(amount, info);
    const t = info && info.type;
    if (t === 'fire' || t === 'explosion' || t === 'laser' || (t === 'bullet' && Math.random() < 0.5)) detonate(e, cfg);
  };
}

function fuseWeapon(e, cfg, fuse) {
  const w = {
    kind: 'explosive', ammo: 1, maxAmmo: 1, auto: false, rpm: 60, cd: 0, trigger: false,
    fuse: -1, fuseTime: fuse,
    fire() {
      if (w.fuse >= 0) return false;
      w.fuse = w.fuseTime;
      Game.audio?.play?.('tick');
      return true;
    },
    reload() { return false; },
    setTrigger(v) { if (v) w.fire(); },
    detonateNow() { detonate(e, cfg); return true; },
  };
  e.userData.weapon = w;
  e.userData.explosive = w;
  e.onUpdate = (dt) => {
    if (w.fuse < 0) return;
    const before = w.fuse;
    w.fuse -= dt;
    if (Math.floor(before * 2) !== Math.floor(w.fuse * 2)) Game.audio?.play?.('tick');
    if (w.fuse <= 0) detonate(e, cfg);
  };
  return w;
}

export const EXPLOSIVES = {
  grenade: {
    name: 'Frag Grenade', category: 'explosives', icon: '💣',
    desc: 'Pull the pin, count to four, run.',
    spawn: (position, opts = {}) => {
      const e = Game.createEntity({
        shape: { type: 'sphere', radius: 0.09 }, position, material: 'explosive',
        name: 'Frag Grenade', kind: 'item', tags: ['weapon', 'explosive'], ccd: true, health: 30,
        mesh: grp(
          mkSph(0.09, M(0x46592f, { roughness: 0.7, metalness: 0.25 }), null, 14),
          mkTorus(0.075, 0.012, M(0x33421f, { roughness: 0.8 }), [0, 0, 0], [Math.PI / 2, 0, 0], 14),
          mkTorus(0.075, 0.012, M(0x33421f, { roughness: 0.8 }), [0, 0, 0], [0, 0, 0], 14),
          mkCyl(0.03, 0.06, M(0x8f959d, { roughness: 0.35, metalness: 0.95 }), [0, 0.1, 0], null, 8),
          mkTorus(0.028, 0.008, M(0xc9c9c9, { roughness: 0.3, metalness: 0.9 }), [0.04, 0.12, 0], [0, Math.PI / 2, 0], 10),
        ),
      });
      const cfg = { radius: 5.5, power: 48, damage: 260 };
      fuseWeapon(e, cfg, opts.fuse ?? 4);
      armExplosive(e, cfg);
      return e;
    },
  },
  c4: {
    name: 'C4 Charge', category: 'explosives', icon: '🧱',
    desc: 'Stick it down and trigger it whenever you like.',
    spawn: (position, opts = {}) => {
      const e = Game.createEntity({
        shape: { type: 'box', size: [0.34, 0.1, 0.24] }, position, quaternion: opts.quaternion,
        material: 'explosive', name: 'C4 Charge', kind: 'item', tags: ['weapon', 'explosive'], health: 40,
        mesh: grp(
          mkBox(0.34, 0.1, 0.24, M(0xdcd7c4, { roughness: 0.85 })),
          mkBox(0.12, 0.06, 0.1, M(0x2b2f34, { roughness: 0.6 }), [0.08, 0.07, 0]),
          mkSph(0.018, M(0xff2222, { roughness: 0.2, emissive: 0xaa0000 }), [0.08, 0.11, 0], 8),
          mkCyl(0.006, 0.14, M(0xc0392b, { roughness: 0.7 }), [0.0, 0.07, 0.06], [0, 0, Math.PI / 2], 6),
        ),
      });
      const cfg = { radius: 8, power: 70, damage: 420, fire: true };
      const w = fuseWeapon(e, cfg, opts.fuse ?? 0.4);
      w.fire = () => { detonate(e, cfg); return true; };
      w.setTrigger = (v) => { if (v) w.fire(); };
      armExplosive(e, cfg);
      if (opts.impact) e.onTouch = () => detonate(e, cfg);
      return e;
    },
  },
  tnt_barrel: {
    name: 'TNT Barrel', category: 'explosives', icon: '🛢️',
    desc: 'A barrel of high explosive. Shoot it.',
    spawn: (position) => {
      const e = Game.createEntity({
        shape: { type: 'cylinder', radius: 0.42, halfHeight: 0.55 },
        position: { x: position.x, y: position.y + 0.55, z: position.z },
        material: 'explosive', name: 'TNT Barrel', kind: 'prop', tags: ['explosive'], health: 60,
        mesh: (() => {
          const red = M(0xb03020, { roughness: 0.8 });
          const band = M(0x7a1e14, { roughness: 0.7, metalness: 0.3 });
          const g = grp(mkCyl(0.42, 1.1, red, null, null, 18));
          g.add(mkTorus(0.43, 0.035, band, [0, 0.35, 0], [Math.PI / 2, 0, 0], 18));
          g.add(mkTorus(0.43, 0.035, band, [0, -0.35, 0], [Math.PI / 2, 0, 0], 18));
          g.add(mkCyl(0.43, 0.05, band, [0, 0.55, 0], null, 18));
          g.add(mkBox(0.5, 0.22, 0.02, M(0xf5e6c8, { roughness: 0.9 }), [0, 0.02, 0.42]));
          return g;
        })(),
      });
      const cfg = { radius: 9, power: 80, damage: 480, fire: true };
      fuseWeapon(e, cfg, 2.5);
      armExplosive(e, cfg);
      return e;
    },
  },
  landmine: {
    name: 'Landmine', category: 'explosives', icon: '⚠️',
    desc: 'Buried trigger — steps on it, loses legs.',
    spawn: (position) => {
      const e = Game.createEntity({
        shape: { type: 'cylinder', radius: 0.26, halfHeight: 0.05 },
        position: { x: position.x, y: position.y + 0.05, z: position.z },
        material: 'explosive', name: 'Landmine', kind: 'prop', tags: ['explosive'], health: 25,
        mesh: grp(
          mkCyl(0.26, 0.1, M(0x4a5a2f, { roughness: 0.9 }), null, null, 16),
          mkCyl(0.13, 0.05, M(0x2b2f34, { roughness: 0.7 }), [0, 0.06, 0], null, 12),
          mkCyl(0.05, 0.04, M(0xc0392b, { roughness: 0.5 }), [0, 0.09, 0], null, 10),
        ),
      });
      const cfg = { radius: 5, power: 55, damage: 300 };
      const w = fuseWeapon(e, cfg, 0.15);
      armExplosive(e, cfg);
      e.onTouch = (other) => {
        if (!other || other.isStatic) return;
        if (other.velocity.lengthSq() < 0.6 && (other.mass || 0) < 0.02) return;
        w.fire();
      };
      return e;
    },
  },
  dynamite: {
    name: 'Dynamite', category: 'explosives', icon: '🧨',
    desc: 'Three sticks and a short fuse.',
    spawn: (position, opts = {}) => {
      const e = Game.createEntity({
        shape: { type: 'box', size: [0.2, 0.28, 0.13] },
        position, quaternion: opts.quaternion, material: 'explosive',
        name: 'Dynamite', kind: 'item', tags: ['weapon', 'explosive'], health: 25,
        mesh: (() => {
          const red = M(0xb03020, { roughness: 0.85 });
          const g = new THREE.Group();
          for (const x of [-0.06, 0, 0.06]) g.add(mkCyl(0.032, 0.28, red, [x, 0, 0], null, 10));
          g.add(mkBox(0.21, 0.06, 0.14, M(0x6b4a2a, { roughness: 0.95 })));
          g.add(mkCyl(0.005, 0.14, M(0x2b2f34, { roughness: 0.9 }), [0, 0.2, 0], [0, 0, 0.4], 6));
          return g;
        })(),
      });
      const cfg = { radius: 7, power: 62, damage: 340, fire: true };
      fuseWeapon(e, cfg, opts.fuse ?? 3);
      armExplosive(e, cfg);
      return e;
    },
  },
  nuke: {
    name: 'Mini Nuke', category: 'explosives', icon: '☢️',
    desc: 'Small warhead, enormous regret. Five second fuse.',
    spawn: (position, opts = {}) => {
      const e = Game.createEntity({
        shapes: [{ shape: { type: 'cylinder', radius: 0.35, halfHeight: 0.55 } },
        { shape: { type: 'cone', radius: 0.35, halfHeight: 0.2 }, offset: [0, 0.72, 0] }],
        position: { x: position.x, y: position.y + 0.6, z: position.z },
        material: 'explosive', name: 'Mini Nuke', kind: 'item', tags: ['weapon', 'explosive'], health: 120,
        mesh: (() => {
          const body = M(0xd8d8d2, { roughness: 0.4, metalness: 0.5 });
          const g = grp(mkCyl(0.35, 1.1, body, null, null, 18));
          g.add(mkCone(0.35, 0.4, M(0xc0392b, { roughness: 0.5, metalness: 0.3 }), [0, 0.72, 0], null, 18));
          g.add(mkTorus(0.36, 0.03, M(0xd9a11c, { roughness: 0.5, metalness: 0.6 }), [0, 0.2, 0], [Math.PI / 2, 0, 0], 18));
          g.add(mkTorus(0.36, 0.03, M(0xd9a11c, { roughness: 0.5, metalness: 0.6 }), [0, -0.2, 0], [Math.PI / 2, 0, 0], 18));
          for (let i = 0; i < 3; i++) {
            const a = (i / 3) * Math.PI * 2;
            g.add(mkBox(0.02, 0.3, 0.3, M(0x8a9099, { roughness: 0.4, metalness: 0.8 }), [Math.cos(a) * 0.2, -0.45, Math.sin(a) * 0.2], [0, -a, 0]));
          }
          return g;
        })(),
      });
      const cfg = { radius: 30, power: 260, damage: 4000, fire: true };
      fuseWeapon(e, cfg, opts.fuse ?? 5);
      armExplosive(e, cfg);
      return e;
    },
  },
  fuel_can: {
    name: 'Fuel Can', category: 'explosives', icon: '⛽',
    desc: 'Full of petrol — puncture it near a flame.',
    spawn: (position, opts = {}) => {
      const e = Game.createEntity({
        shape: { type: 'box', size: [0.36, 0.46, 0.2] },
        position: { x: position.x, y: position.y + 0.23, z: position.z }, quaternion: opts.quaternion,
        material: 'fuel', name: 'Fuel Can', kind: 'prop', tags: ['explosive'], health: 45,
        mesh: (() => {
          const red = M(0xc0392b, { roughness: 0.55, metalness: 0.35 });
          const g = grp(mkBox(0.36, 0.46, 0.2, red));
          g.add(mkBox(0.28, 0.05, 0.05, M(0x8f959d, { roughness: 0.35, metalness: 0.9 }), [0, 0.26, 0]));
          g.add(mkCyl(0.05, 0.09, M(0x2b2f34, { roughness: 0.7 }), [0.12, 0.26, 0], null, 10));
          g.add(mkBox(0.37, 0.02, 0.21, M(0x8a2318, { roughness: 0.7 }), [0, 0.1, 0]));
          g.add(mkBox(0.37, 0.02, 0.21, M(0x8a2318, { roughness: 0.7 }), [0, -0.1, 0]));
          return g;
        })(),
      });
      const cfg = { radius: 6, power: 40, damage: 180, fire: true };
      armExplosive(e, cfg);
      return e;
    },
  },
  propane_tank: {
    name: 'Propane Tank', category: 'explosives', icon: '🫙',
    desc: 'Pressurised gas cylinder. Do not shoot. (Shoot it.)',
    spawn: (position) => {
      const e = Game.createEntity({
        shape: { type: 'capsule', radius: 0.28, halfHeight: 0.35 },
        position: { x: position.x, y: position.y + 0.63, z: position.z },
        material: 'metal', name: 'Propane Tank', kind: 'prop', tags: ['explosive'], health: 90,
        mesh: (() => {
          const w = M(0xe6e2d8, { roughness: 0.45, metalness: 0.4 });
          const g = grp(new THREE.Mesh(new THREE.CapsuleGeometry(0.28, 0.7, 6, 16), w));
          g.children[0].castShadow = true; g.children[0].receiveShadow = true;
          g.add(mkTorus(0.13, 0.02, M(0x8f959d, { roughness: 0.3, metalness: 0.95 }), [0, 0.66, 0], [Math.PI / 2, 0, 0], 14));
          g.add(mkCyl(0.05, 0.1, M(0x8f959d, { roughness: 0.3, metalness: 0.95 }), [0, 0.68, 0], null, 10));
          g.add(mkCyl(0.29, 0.1, M(0xc0392b, { roughness: 0.6 }), [0, 0.15, 0], null, 16));
          return g;
        })(),
      });
      const cfg = { radius: 7.5, power: 65, damage: 300, fire: true };
      armExplosive(e, cfg);
      return e;
    },
  },
  firework: {
    name: 'Firework', category: 'explosives', icon: '🎆',
    desc: 'Screams into the sky then bursts in colour.',
    spawn: (position, opts = {}) => {
      const e = Game.createEntity({
        shapes: [{ shape: { type: 'cylinder', radius: 0.09, halfHeight: 0.3 } },
        { shape: { type: 'cone', radius: 0.09, halfHeight: 0.1 }, offset: [0, 0.4, 0] }],
        position: { x: position.x, y: position.y + 0.35, z: position.z }, quaternion: opts.quaternion,
        material: 'explosive', name: 'Firework', kind: 'item', tags: ['weapon', 'explosive'], health: 30,
        mesh: (() => {
          const g = grp(mkCyl(0.09, 0.6, M(0x2f6f92, { roughness: 0.75 }), null, null, 12));
          g.add(mkCone(0.09, 0.2, M(0xd9a11c, { roughness: 0.6 }), [0, 0.4, 0], null, 12));
          g.add(mkTorus(0.095, 0.014, M(0xc0392b, { roughness: 0.7 }), [0, 0.12, 0], [Math.PI / 2, 0, 0], 12));
          g.add(mkTorus(0.095, 0.014, M(0xc0392b, { roughness: 0.7 }), [0, -0.12, 0], [Math.PI / 2, 0, 0], 12));
          g.add(mkCyl(0.012, 0.7, M(0x8a5c30, { roughness: 0.9 }), [0, -0.6, 0], null, 6));
          return g;
        })(),
      });
      const cfg = { radius: 3.5, power: 26, damage: 120, fire: true };
      const w = fuseWeapon(e, cfg, 6);
      const colors = [0xff3355, 0x44ff88, 0x4488ff, 0xffcc33, 0xff66ff];
      w.fire = () => {
        if (w.launched) return false;
        w.launched = true; w.burn = 1.4;
        Game.audio?.play?.('fire');
        return true;
      };
      w.setTrigger = (v) => { if (v) w.fire(); };
      e.onUpdate = (dt) => {
        if (!w.launched) return;
        if (w.burn > 0) {
          w.burn -= dt;
          applyAccel(e, dirOf(e, UP), 55, dt);
          Game.fx?.smoke?.(pointOf(e, new THREE.Vector3(0, -0.35, 0)), 0.4);
          Game.fx?.spark?.(pointOf(e, new THREE.Vector3(0, -0.35, 0)), UP, 3);
          if (w.burn <= 0) {
            const p = e.position;
            for (let i = 0; i < 5; i++) {
              Game.fx?.spark?.(p, new THREE.Vector3(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize(), 14);
            }
            Game.fx?.flash?.(colors[(Math.random() * colors.length) | 0], 0.5);
            detonate(e, cfg);
          }
        }
      };
      armExplosive(e, cfg);
      return e;
    },
  },
};

export default { MELEE, GUNS, EXPLOSIVES };
