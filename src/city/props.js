// Static and dynamic props for the NIGHTFALL district.
//
// Everything here is written against the small `ctx` surface the generator hands down, so props
// never touch THREE or the physics world directly. That is what lets the generator batch every
// static prop into a handful of merged meshes and a handful of compound colliders.
//
//   ctx.solid(mat, x,y,z, sx,sy,sz, rot, navLayer)   visual + collider + nav obstacle
//   ctx.visual(mat, x,y,z, sx,sy,sz, rot)            visual only
//   ctx.cyl(mat, x,y,z, radius, height)              visual only (round detail, merged separately)
//   ctx.collider(x,y,z, sx,sy,sz, rot)               physics only
//   ctx.navBlock(layerId, x,z, hx,hz)                nav obstacle only (axis aligned)
//   ctx.navBlockRot(layerId, x,z, hx,hz, rot)        nav obstacle, rotated (uses its AABB)
//   ctx.light(x,y,z, color, intensity, radius, kind)
//   ctx.entity(opts)                                 tracked Game.createEntity
//   ctx.rng()                                        seeded 0..1
//
// `rot` is a Y rotation in radians. A prop's "forward" (its +Z local axis) points the way it faces.

import * as THREE from 'three';

/** local (dx,dz) rotated by rot around (x,z). Returns {x, z}. */
export function at(x, z, rot, dx, dz) {
  const c = Math.cos(rot), s = Math.sin(rot);
  return { x: x + dx * c + dz * s, z: z - dx * s + dz * c };
}

// ── interior furniture ───────────────────────────────────────────────────────

export function propDesk(ctx, x, y, z, rot, nav) {
  const w = 1.6, d = 0.75, h = 0.74;
  ctx.visual('wood', x, y + h, z, w, 0.06, d, rot);
  const l = at(x, z, rot, -w * 0.42, 0), r = at(x, z, rot, w * 0.42, 0);
  ctx.visual('wood', l.x, y + h * 0.5, l.z, 0.06, h, d * 0.9, rot);
  ctx.visual('wood', r.x, y + h * 0.5, r.z, 0.06, h, d * 0.9, rot);
  const pc = at(x, z, rot, w * 0.24, -d * 0.08);
  ctx.visual('plastic', pc.x, y + 0.82, pc.z, 0.44, 0.32, 0.06, rot);
  ctx.collider(x, y + h * 0.5, z, w, h, d, rot);
  ctx.navBlockRot(nav, x, z, w * 0.5 + 0.3, d * 0.5 + 0.3, rot);
  return { w, d, h };
}

export function propChair(ctx, x, y, z, rot, nav) {
  ctx.visual('wood', x, y + 0.45, z, 0.46, 0.06, 0.46, rot);
  const b = at(x, z, rot, 0, -0.2);
  ctx.visual('wood', b.x, y + 0.72, b.z, 0.46, 0.5, 0.06, rot);
  ctx.visual('metalDark', x, y + 0.22, z, 0.1, 0.44, 0.1, rot);
  ctx.visual('metalDark', x, y + 0.03, z, 0.42, 0.05, 0.42, rot);
  ctx.collider(x, y + 0.45, z, 0.5, 0.9, 0.5, rot);
  ctx.navBlock(nav, x, z, 0.42, 0.42);
  return { w: 0.5, d: 0.5, h: 0.9 };
}

export function propShelf(ctx, x, y, z, rot, nav) {
  const w = 1.5, d = 0.42, h = 2.0;
  ctx.solid('wood', x, y + h * 0.5, z, w, h, d, rot, null);
  for (let i = 1; i < 4; i++) {
    const s = at(x, z, rot, 0, d * 0.06);
    ctx.visual('woodDark', s.x, y + (h / 4) * i, s.z, w * 0.96, 0.05, d * 0.9, rot);
  }
  ctx.navBlockRot(nav, x, z, w * 0.5 + 0.3, d * 0.5 + 0.35, rot);
  return { w, d, h };
}

export function propBed(ctx, x, y, z, rot, nav) {
  const w = 1.35, d = 2.0, h = 0.5;
  ctx.solid('wood', x, y + 0.26, z, w, 0.34, d, rot, null);
  ctx.visual('fabric', x, y + 0.52, z, w * 0.98, 0.2, d * 0.96, rot);
  const p = at(x, z, rot, 0, -d * 0.36);
  ctx.visual('fabricB', p.x, y + 0.68, p.z, w * 0.7, 0.14, 0.4, rot);
  const hb = at(x, z, rot, 0, d * 0.5);
  ctx.visual('woodDark', hb.x, y + 0.62, hb.z, w, 0.7, 0.08, rot);
  ctx.navBlockRot(nav, x, z, w * 0.5 + 0.25, d * 0.5 + 0.25, rot);
  return { w, d, h };
}

export function propCabinet(ctx, x, y, z, rot, nav) {
  const w = 0.9, d = 0.5, h = 1.35;
  ctx.solid('metal', x, y + h * 0.5, z, w, h, d, rot, null);
  for (let i = 0; i < 3; i++) {
    const f = at(x, z, rot, 0, d * 0.51);
    ctx.visual('metalDark', f.x, y + 0.25 + i * 0.42, f.z, w * 0.8, 0.04, 0.04, rot);
  }
  ctx.navBlockRot(nav, x, z, w * 0.5 + 0.3, d * 0.5 + 0.3, rot);
  return { w, d, h };
}

export function propCounter(ctx, x, y, z, rot, nav) {
  const w = 2.6, d = 0.7, h = 1.05;
  ctx.solid('wood', x, y + h * 0.5, z, w, h, d, rot, null);
  ctx.visual('stone', x, y + h + 0.03, z, w + 0.14, 0.06, d + 0.14, rot);
  ctx.navBlockRot(nav, x, z, w * 0.5 + 0.3, d * 0.5 + 0.4, rot);
  return { w, d, h };
}

export function propTable(ctx, x, y, z, rot, nav) {
  const w = 1.2, d = 0.9, h = 0.76;
  ctx.visual('wood', x, y + h, z, w, 0.06, d, rot);
  ctx.visual('woodDark', x, y + h * 0.5, z, 0.14, h, 0.14, rot);
  ctx.visual('woodDark', x, y + 0.04, z, 0.7, 0.06, 0.6, rot);
  ctx.collider(x, y + h * 0.5, z, w, h, d, rot);
  ctx.navBlockRot(nav, x, z, w * 0.5 + 0.3, d * 0.5 + 0.3, rot);
  return { w, d, h };
}

export function propSofa(ctx, x, y, z, rot, nav) {
  const w = 1.9, d = 0.85, h = 0.8;
  ctx.solid('fabric', x, y + 0.32, z, w, 0.44, d, rot, null);
  const bk = at(x, z, rot, 0, -d * 0.36);
  ctx.visual('fabric', bk.x, y + 0.62, bk.z, w, 0.62, 0.2, rot);
  const al = at(x, z, rot, -w * 0.46, 0), ar = at(x, z, rot, w * 0.46, 0);
  ctx.visual('fabric', al.x, y + 0.56, al.z, 0.18, 0.5, d, rot);
  ctx.visual('fabric', ar.x, y + 0.56, ar.z, 0.18, 0.5, d, rot);
  ctx.navBlockRot(nav, x, z, w * 0.5 + 0.25, d * 0.5 + 0.3, rot);
  return { w, d, h };
}

export function propCrate(ctx, x, y, z, rot, nav, size = 0.8) {
  ctx.solid('wood', x, y + size * 0.5, z, size, size, size, rot, null);
  ctx.visual('woodDark', x, y + size * 0.98, z, size * 1.02, size * 0.06, size * 1.02, rot);
  ctx.navBlockRot(nav, x, z, size * 0.5 + 0.25, size * 0.5 + 0.25, rot);
  return { w: size, d: size, h: size };
}

export function propPallet(ctx, x, y, z, rot, nav) {
  ctx.solid('woodDark', x, y + 0.07, z, 1.2, 0.14, 0.9, rot, null);
  ctx.navBlockRot(nav, x, z, 0.7, 0.55, rot);
  return { w: 1.2, d: 0.9, h: 0.15 };
}

export function propLocker(ctx, x, y, z, rot, nav) {
  const w = 0.9, d = 0.45, h = 1.85;
  ctx.solid('metalDark', x, y + h * 0.5, z, w, h, d, rot, null);
  const f = at(x, z, rot, 0, d * 0.51);
  ctx.visual('metal', f.x, y + h * 0.5, f.z, w * 0.46, h * 0.94, 0.03, rot);
  ctx.navBlockRot(nav, x, z, w * 0.5 + 0.3, d * 0.5 + 0.3, rot);
  return { w, d, h };
}

export function propPlant(ctx, x, y, z, rot, nav) {
  ctx.cyl('stone', x, y + 0.2, z, 0.24, 0.4);
  ctx.visual('grass', x, y + 0.85, z, 0.55, 0.95, 0.55, rot);
  ctx.collider(x, y + 0.55, z, 0.5, 1.1, 0.5, 0);
  ctx.navBlock(nav, x, z, 0.5, 0.5);
  return { w: 0.55, d: 0.55, h: 1.3 };
}

export function propRug(ctx, x, y, z, rot) {
  ctx.visual('fabricB', x, y + 0.012, z, 2.2, 0.02, 1.6, rot);
}

// ── exterior street furniture ────────────────────────────────────────────────

export function propStreetLamp(ctx, x, y, z, dir, nav, colour = 0xffb45a) {
  const H = 6.2;
  ctx.cyl('metalDark', x, y + H * 0.5, z, 0.11, H);
  ctx.visual('metalDark', x + dir * 0.95, y + H, z, 1.9, 0.12, 0.12, 0);
  ctx.visual('glassLit', x + dir * 1.75, y + H - 0.14, z, 0.55, 0.16, 0.32, 0);
  ctx.collider(x, y + H * 0.5, z, 0.3, H, 0.3, 0);
  ctx.navBlock(nav, x, z, 0.5, 0.5);
  ctx.light(x + dir * 1.75, y + H - 0.3, z, colour, 2.4, 13, 'street');
  return { h: H };
}

export function propBin(ctx, x, y, z, rot, nav) {
  ctx.cyl('metalDark', x, y + 0.45, z, 0.32, 0.9);
  ctx.visual('metal', x, y + 0.93, z, 0.72, 0.06, 0.72, rot);
  ctx.collider(x, y + 0.45, z, 0.64, 0.9, 0.64, 0);
  ctx.navBlock(nav, x, z, 0.6, 0.6);
}

export function propBench(ctx, x, y, z, rot, nav) {
  ctx.solid('wood', x, y + 0.45, z, 1.8, 0.08, 0.5, rot, null);
  const b = at(x, z, rot, 0, -0.22);
  ctx.visual('wood', b.x, y + 0.72, b.z, 1.8, 0.42, 0.07, rot);
  const l = at(x, z, rot, -0.75, 0), r = at(x, z, rot, 0.75, 0);
  ctx.visual('metalDark', l.x, y + 0.22, l.z, 0.1, 0.44, 0.44, rot);
  ctx.visual('metalDark', r.x, y + 0.22, r.z, 0.1, 0.44, 0.44, rot);
  ctx.navBlockRot(nav, x, z, 1.05, 0.5, rot);
}

export function propBollard(ctx, x, y, z, nav) {
  ctx.cyl('metalDark', x, y + 0.5, z, 0.11, 1.0);
  ctx.collider(x, y + 0.5, z, 0.24, 1.0, 0.24, 0);
  ctx.navBlock(nav, x, z, 0.4, 0.4);
}

export function propPlanter(ctx, x, y, z, rot, nav) {
  ctx.solid('concrete', x, y + 0.35, z, 1.5, 0.7, 1.0, rot, null);
  ctx.visual('grass', x, y + 0.85, z, 1.3, 0.4, 0.8, rot);
  ctx.navBlockRot(nav, x, z, 0.9, 0.65, rot);
}

export function propTree(ctx, x, y, z, nav) {
  ctx.cyl('woodDark', x, y + 1.6, z, 0.2, 3.2);
  ctx.visual('grass', x, y + 3.6, z, 2.6, 2.4, 2.6, 0.6);
  ctx.collider(x, y + 1.6, z, 0.45, 3.2, 0.45, 0);
  ctx.navBlock(nav, x, z, 0.7, 0.7);
}

export function propDumpster(ctx, x, y, z, rot, nav) {
  ctx.solid('metalDark', x, y + 0.65, z, 2.1, 1.3, 1.15, rot, null);
  ctx.visual('metal', x, y + 1.34, z, 2.14, 0.09, 1.19, rot);
  ctx.navBlockRot(nav, x, z, 1.2, 0.75, rot);
}

export function propCar(ctx, x, y, z, rot, nav, bodyMat = 'carA') {
  const L = 4.3, W = 1.85;
  ctx.solid(bodyMat, x, y + 0.72, z, L, 0.82, W, rot, null);
  const cab = at(x, z, rot, -0.15, 0);
  ctx.visual('glass', cab.x, y + 1.36, cab.z, 2.3, 0.62, W * 0.9, rot);
  ctx.visual(bodyMat, cab.x, y + 1.7, cab.z, 2.1, 0.1, W * 0.9, rot);
  for (const [ox, oz] of [[-1.4, -0.82], [-1.4, 0.82], [1.4, -0.82], [1.4, 0.82]]) {
    const p = at(x, z, rot, ox, oz);
    ctx.visual('rubber', p.x, y + 0.33, p.z, 0.66, 0.66, 0.26, rot);
  }
  ctx.navBlockRot(nav, x, z, L * 0.5 + 0.35, W * 0.5 + 0.4, rot);
}

export function propFence(ctx, x, y, z, len, rot, nav) {
  ctx.visual('metalDark', x, y + 1.0, z, len, 0.08, 0.06, rot);
  ctx.visual('metalDark', x, y + 1.85, z, len, 0.08, 0.06, rot);
  const n = Math.max(2, Math.round(len / 1.6));
  for (let i = 0; i <= n; i++) {
    const p = at(x, z, rot, (i / n - 0.5) * len, 0);
    ctx.visual('metalDark', p.x, y + 1.0, p.z, 0.09, 2.0, 0.09, rot);
  }
  ctx.collider(x, y + 1.0, z, len, 2.0, 0.18, rot);
  ctx.navBlockRot(nav, x, z, len * 0.5, 0.3, rot);
}

export function propHydrant(ctx, x, y, z, nav) {
  ctx.cyl('carB', x, y + 0.4, z, 0.16, 0.8);
  ctx.visual('carB', x, y + 0.85, z, 0.3, 0.16, 0.3, 0);
  ctx.collider(x, y + 0.45, z, 0.34, 0.9, 0.34, 0);
  ctx.navBlock(nav, x, z, 0.4, 0.4);
}

export function propACUnit(ctx, x, y, z, rot, nav) {
  ctx.solid('metal', x, y + 0.45, z, 1.2, 0.9, 1.0, rot, null);
  ctx.cyl('metalDark', x, y + 0.95, z, 0.42, 0.12);
  ctx.navBlockRot(nav, x, z, 0.85, 0.75, rot);
}

export function propVent(ctx, x, y, z, rot, nav) {
  ctx.solid('metal', x, y + 0.6, z, 0.8, 1.2, 0.8, rot, null);
  ctx.visual('metalDark', x, y + 1.26, z, 1.0, 0.14, 1.0, rot);
  ctx.navBlockRot(nav, x, z, 0.7, 0.7, rot);
}

export function propWaterTank(ctx, x, y, z, nav) {
  ctx.cyl('woodDark', x, y + 1.9, z, 1.3, 2.6);
  ctx.visual('metalDark', x, y + 0.3, z, 2.4, 0.6, 2.4, 0);
  ctx.collider(x, y + 1.9, z, 2.6, 2.6, 2.6, 0);
  ctx.navBlock(nav, x, z, 1.7, 1.7);
}

export function propBarrier(ctx, x, y, z, rot, nav) {
  ctx.visual('carC', x, y + 0.5, z, 2.0, 0.16, 0.14, rot);
  ctx.visual('carC', x, y + 0.9, z, 2.0, 0.16, 0.14, rot);
  const l = at(x, z, rot, -0.85, 0), r = at(x, z, rot, 0.85, 0);
  ctx.visual('carC', l.x, y + 0.5, l.z, 0.12, 1.0, 0.5, rot);
  ctx.visual('carC', r.x, y + 0.5, r.z, 0.12, 1.0, 0.5, rot);
  ctx.collider(x, y + 0.5, z, 2.0, 1.0, 0.5, rot);
  ctx.navBlockRot(nav, x, z, 1.1, 0.4, rot);
}

export function propNeonSign(ctx, x, y, z, rot, colour) {
  ctx.visual('metalDark', x, y, z, 2.4, 0.9, 0.16, rot);
  ctx.visual('neon', x, y, z, 2.1, 0.6, 0.22, rot);
  ctx.light(x, y, z, colour, 1.5, 9, 'neon');
}

// ── dynamic (entity) props — the only city props with their own rigid body ───
const DYNAMIC_DEFS = {
  crate: { shape: { type: 'box', size: [0.7, 0.7, 0.7] }, material: 'wood', name: 'Crate', dy: 0.36 },
  bigcrate: { shape: { type: 'box', size: [1.0, 1.0, 1.0] }, material: 'wood', name: 'Crate', dy: 0.51 },
  barrel: { shape: { type: 'cylinder', radius: 0.34, halfHeight: 0.5 }, material: 'metal', name: 'Barrel', dy: 0.52 },
  bottle: { shape: { type: 'cylinder', radius: 0.06, halfHeight: 0.14 }, material: 'glass', name: 'Bottle', dy: 0.16 },
  box: { shape: { type: 'box', size: [0.5, 0.4, 0.6] }, material: 'plastic', name: 'Box', dy: 0.21 },
  chairloose: { shape: { type: 'box', size: [0.46, 0.9, 0.46] }, material: 'wood', name: 'Chair', dy: 0.46 },
};

export function spawnDynamicProp(ctx, kind, x, y, z, rot) {
  const d = DYNAMIC_DEFS[kind] || DYNAMIC_DEFS.crate;
  const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rot || 0);
  return ctx.entity({
    shape: d.shape,
    position: { x, y: y + d.dy, z },
    quaternion: { x: q.x, y: q.y, z: q.z, w: q.w },
    material: d.material,
    name: d.name,
    kind: 'prop',
    tags: ['city', 'loose'],
  });
}

// ── room furnishing ──────────────────────────────────────────────────────────
// room = {cx, cz, w, d, y, type, layerId, loose}
export function furnishRoom(ctx, room) {
  const rng = ctx.rng;
  let slots = wallSlots(room);
  // never block the room's own doorway, or the strip of floor just inside it
  if (room.door) {
    const clear = room.doorClearance ?? 1.9;
    slots = slots.filter((s) => Math.hypot(s.x - room.door.x, s.z - room.door.z) > clear);
  }
  shuffle(slots, rng);
  const budget = Math.max(2, Math.min(slots.length, Math.floor(room.w * room.d / 7) + 2));
  let placed = 0;
  const put = (fn, ...extra) => {
    if (placed >= budget || !slots.length) return false;
    const s = slots.pop();
    fn(ctx, s.x, room.y, s.z, s.rot, room.layerId, ...extra);
    placed++;
    return true;
  };

  switch (room.type) {
    case 'office': {
      const n = 1 + (rng() < 0.55 ? 1 : 0);
      for (let i = 0; i < n; i++) {
        const s = slots.pop(); if (!s) break;
        propDesk(ctx, s.x, room.y, s.z, s.rot, room.layerId);
        const c = at(s.x, s.z, s.rot, 0, 0.95);
        propChair(ctx, c.x, room.y, c.z, s.rot + Math.PI, room.layerId);
        placed++;
      }
      put(propCabinet);
      put(propShelf);
      if (rng() < 0.5) put(propPlant);
      break;
    }
    case 'apartment': {
      put(propBed);
      put(propCabinet);
      if (rng() < 0.7) put(propSofa);
      if (rng() < 0.7) {
        const s = slots.pop();
        if (s) {
          propTable(ctx, s.x, room.y, s.z, s.rot, room.layerId);
          const c = at(s.x, s.z, s.rot, 0.95, 0);
          propChair(ctx, c.x, room.y, c.z, s.rot + Math.PI * 0.5, room.layerId);
          placed++;
        }
      }
      if (rng() < 0.5) put(propShelf);
      propRug(ctx, room.cx, room.y, room.cz, rng() * 3);
      break;
    }
    case 'shop': {
      put(propCounter);
      put(propShelf); put(propShelf);
      if (rng() < 0.6) put(propCrate, 0.75);
      if (rng() < 0.5) put(propPlant);
      break;
    }
    case 'storeroom': {
      put(propShelf); put(propShelf);
      const stacks = 2 + Math.floor(rng() * 3);
      for (let i = 0; i < stacks; i++) {
        const s = slots.pop(); if (!s) break;
        const tall = rng() < 0.45 ? 2 : 1;
        for (let k = 0; k < tall; k++) {
          propCrate(ctx, s.x, room.y + k * 0.8, s.z, s.rot + rng() * 0.3, k === 0 ? room.layerId : null, 0.78);
        }
        placed++;
      }
      if (rng() < 0.6) put(propPallet);
      if (rng() < 0.5) put(propLocker);
      break;
    }
    case 'lobby': {
      put(propCounter);
      if (rng() < 0.8) put(propSofa);
      put(propPlant);
      if (rng() < 0.5) put(propBench);
      propRug(ctx, room.cx, room.y, room.cz, 0);
      break;
    }
    default: {   // hallway / utility
      if (rng() < 0.5) put(propPlant);
      if (rng() < 0.35) put(propCabinet);
      break;
    }
  }

  if (room.loose && rng() < room.loose) {
    const kinds = room.type === 'storeroom' ? ['crate', 'bigcrate', 'barrel'] : ['crate', 'box', 'bottle', 'chairloose'];
    const k = kinds[Math.floor(rng() * kinds.length)];
    const lx = room.cx + (rng() - 0.5) * room.w * 0.35;
    const lz = room.cz + (rng() - 0.5) * room.d * 0.35;
    if (!room.door || Math.hypot(lx - room.door.x, lz - room.door.z) > 1.6) {
      spawnDynamicProp(ctx, k, lx, room.y, lz, rng() * 6.283);
    }
  }
}

// Candidate positions hugging the walls of a room, facing inward.
function wallSlots(room) {
  const out = [];
  const inset = 0.62;
  const hx = room.w * 0.5 - inset, hz = room.d * 0.5 - inset;
  if (hx <= 0.2 || hz <= 0.2) return out;
  const count = (len) => Math.max(1, Math.floor(len / 1.8));
  const nX = count(room.w - inset * 2), nZ = count(room.d - inset * 2);
  for (let i = 0; i < nX; i++) {
    const t = nX === 1 ? 0 : (i / (nX - 1) - 0.5) * 2 * hx;
    out.push({ x: room.cx + t, z: room.cz - hz, rot: 0 });
    out.push({ x: room.cx + t, z: room.cz + hz, rot: Math.PI });
  }
  for (let i = 0; i < nZ; i++) {
    const t = nZ === 1 ? 0 : (i / (nZ - 1) - 0.5) * 2 * hz;
    out.push({ x: room.cx - hx, z: room.cz + t, rot: Math.PI * 0.5 });
    out.push({ x: room.cx + hx, z: room.cz + t, rot: -Math.PI * 0.5 });
  }
  return out;
}

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
  }
}
