// Enterable buildings: shells with real openings, partitioned interiors, dogleg stairwells,
// rooftop huts and fire escapes.
//
// Nothing here touches THREE or the physics world directly — it writes into the generator's
// build context (`ctx`), which batches every static surface into merged meshes and compound
// colliders, and defers doors/windows/nav links until the block bodies exist.
//
//   buildBuilding(ctx, spec) -> building record (goes straight into CityMap.buildings)

import { furnishRoom, propACUnit, propVent, propWaterTank, propCrate } from './props.js';

export const B = {
  WT: 0.32,          // exterior wall thickness
  IT: 0.16,          // interior wall thickness
  FH: 3.4,           // floor-to-floor
  SLAB: 0.28,
  DOOR_W: 1.06,
  DOOR_H: 2.14,
  WIN_W: 1.5,
  WIN_H: 1.5,
  WIN_SILL: 1.0,
  CORR: 2.4,         // corridor width
  CORE: 7.0,         // stairwell core length along X
  CORE_LAND: 1.6,    // solid landing strip at the core's -X end
  PARAPET: 0.95,
  NAV_CELL: 0.9,
  ROOF_CELL: 1.0,
};
B.WALL_H = B.FH - B.SLAB;

const ROOM_TYPES_UPPER = ['office', 'office', 'apartment', 'apartment', 'storeroom'];
const ROOM_TYPES_GROUND = ['shop', 'shop', 'office', 'storeroom'];

/**
 * spec = {
 *   id, cx, cz, w, d, floors, style,
 *   frontDir: -1|+1        which X facade holds the main entrance
 *   backDoor: bool
 *   feSide: -1|+1|0        which Z facade carries the fire escape (0 = none)
 *   blockId, isTarget, name
 * }
 */
export function buildBuilding(ctx, spec) {
  const rng = ctx.rng;
  const { cx, cz, w, d } = spec;
  const floors = Math.max(1, spec.floors | 0);
  const id = spec.id;

  const x0 = cx - w / 2, x1 = cx + w / 2;
  const z0 = cz - d / 2, z1 = cz + d / 2;
  const ix0 = x0 + B.WT, ix1 = x1 - B.WT;
  const iz0 = z0 + B.WT, iz1 = z1 - B.WT;

  const wallMat = spec.style === 'brick' ? 'brick' : (spec.style === 'plaster' ? 'plaster' : 'concreteWall');
  const innerMat = 'plasterIn';

  // the stairwell core sits at the +X end, spanning the corridor band and the north strip
  // The stairwell is an open shaft across the full interior depth at the +X end, fronted by a
  // landing strip that stays solid on every storey. Both room strips stop at the shaft.
  const hasCore = floors > 1 && (ix1 - ix0) > B.CORE + 7;
  const coreX0 = hasCore ? ix1 - B.CORE : ix1;
  const coreZ0 = iz0;
  const coreZ1 = iz1;
  const landX1 = coreX0 + B.CORE_LAND;          // solid landing strip [coreX0, landX1]

  const rec = {
    id,
    name: spec.name || `Building ${id}`,
    position: ctx.vec(cx, floors * B.FH * 0.5, cz),
    size: ctx.vec(w, floors * B.FH, d),
    floors,
    footprint: { x0, x1, z0, z1 },
    rooms: [],
    entrances: [],
    doors: [],
    windows: [],
    stairs: [],
    roofY: floors * B.FH,
    layers: [],
    roofLayer: null,
    fireEscape: null,
    isTarget: !!spec.isTarget,
    blockId: spec.blockId,
  };

  ctx.navBlockGroundHard(x0 - 0.05, z0 - 0.05, x1 + 0.05, z1 + 0.05);

  // ── nav layers, one per storey plus the roof ────────────────────────────────
  for (let f = 0; f < floors; f++) {
    const lid = `b${id}f${f}`;
    const layer = ctx.navLayer(lid, {
      kind: 'floor', y: f * B.FH, cell: B.NAV_CELL,
      x0: ix0, z0: iz0,
      cols: (ix1 - ix0) / B.NAV_CELL, rows: (iz1 - iz0) / B.NAV_CELL,
      tag: 'indoor', owner: id, floor: f,
    });
    layer.blockAll();
    layer.free(ix0 + 0.05, iz0 + 0.05, ix1 - 0.05, iz1 - 0.05);
    if (hasCore) {
      // the shaft is open air except for the landing strip
      layer.blockHard(landX1, coreZ0, ix1, coreZ1);
    }
    rec.layers.push(lid);
  }
  const roofLid = `b${id}roof`;
  const roofLayer = ctx.navLayer(roofLid, {
    kind: 'roof', y: floors * B.FH, cell: B.ROOF_CELL,
    x0: x0, z0: z0, cols: w / B.ROOF_CELL, rows: d / B.ROOF_CELL,
    tag: 'roof', owner: id, floor: floors,
  });
  roofLayer.blockAll();
  roofLayer.free(x0 + 0.8, z0 + 0.8, x1 - 0.8, z1 - 0.8);
  rec.roofLayer = roofLid;

  // ── room plan, identical footprint on every storey ─────────────────────────
  const plan = planFloors(spec, { ix0, ix1, iz0, iz1, coreX0, hasCore }, rng, floors);

  // ── shell ──────────────────────────────────────────────────────────────────
  const frontDir = spec.frontDir >= 0 ? 1 : -1;
  const entranceX = frontDir > 0 ? x1 - B.WT / 2 : x0 + B.WT / 2;
  const backX = frontDir > 0 ? x0 + B.WT / 2 : x1 - B.WT / 2;

  for (let f = 0; f < floors; f++) {
    const fy = f * B.FH;
    const lid = `b${id}f${f}`;
    const wallTop = fy + B.WALL_H;

    // west + east facades (run along Z)
    for (const side of [-1, 1]) {
      const wx = side < 0 ? x0 + B.WT / 2 : x1 - B.WT / 2;
      const openings = [];
      const isFront = (side === frontDir);
      const isBack = (side === -frontDir);
      if (f === 0 && isFront) {
        openings.push({ a: cz - B.DOOR_W / 2 - 0.06, b: cz + B.DOOR_W / 2 + 0.06, y0: fy, y1: fy + B.DOOR_H, door: 'front' });
      } else if (f === 0 && isBack && spec.backDoor) {
        openings.push({ a: cz - B.DOOR_W / 2 - 0.06, b: cz + B.DOOR_W / 2 + 0.06, y0: fy, y1: fy + B.DOOR_H, door: 'back' });
      } else {
        const wins = spreadWindows(iz0 + 1.0, iz1 - 1.0, 2, B.WIN_W);
        for (const c of wins) openings.push({ a: c - B.WIN_W / 2, b: c + B.WIN_W / 2, y0: fy + B.WIN_SILL, y1: fy + B.WIN_SILL + B.WIN_H, win: true });
      }
      wallRun(ctx, wallMat, { axis: 'z', fixed: wx, from: z0, to: z1, y0: fy, y1: wallTop, thickness: B.WT, openings, nav: lid, floorY: fy });

      for (const op of openings) {
        const mid = (op.a + op.b) / 2;
        if (op.door) {
          const dz = mid;
          const dpos = { x: wx, y: fy + B.DOOR_H / 2, z: dz };
          const dref = ctx.door({
            position: dpos, width: B.DOOR_W, height: B.DOOR_H, thickness: 0.11, axis: 'z',
            hinge: 1, swing: side, locked: op.door === 'back' && rng() < 0.75,
            material: 'wood', tint: 0x6b4a2e, name: `${rec.name} door`,
            buildingId: id, floor: 0, blockId: spec.blockId, lockHealth: 150, panelHealth: 230,
            kind: 'entrance',
          });
          rec.entrances.push({ position: ctx.vec(wx + side * 0.9, 0, dz), doorRef: dref });
          rec.doors.push(dref);
          // punch the doorway through both grids and link them
          const oa = Math.min(wx, wx + side * 2.4), ob = Math.max(wx, wx + side * 2.4);
          ctx.navFreeGround(oa, dz - B.DOOR_W / 2 - 0.3, ob, dz + B.DOOR_W / 2 + 0.3);
          const ia = Math.min(wx, wx - side * 2.2), ib = Math.max(wx, wx - side * 2.2);
          ctx.navFree(lid, ia, dz - B.DOOR_W / 2, ib, dz + B.DOOR_W / 2);
          ctx.navLink({
            kind: 'door', entry: true, buildingId: id, doorRef: dref,
            a: { ground: true, x: wx + side * 1.5, z: dz },
            b: { layer: lid, x: wx - side * 1.5, z: dz },
          });
        } else if (op.win) {
          addPane(ctx, rec, spec, { axis: 'z', x: wx, y: (op.y0 + op.y1) / 2, z: mid, w: B.WIN_W, h: B.WIN_H, floor: f, lid, breakable: false });
        }
      }
    }

    // north + south facades (run along X)
    for (const side of [-1, 1]) {
      const wz = side < 0 ? z0 + B.WT / 2 : z1 - B.WT / 2;
      const openings = [];
      const feHere = spec.feSide === side;
      const count = Math.max(2, Math.round((ix1 - ix0) / 5.2));
      const wins = spreadWindows(ix0 + 1.2, ix1 - 1.2, count, B.WIN_W);
      const shopFront = f === 0 && spec.shopGround && side === spec.shopSide;
      for (const c of wins) {
        const hw = shopFront ? 1.15 : B.WIN_W / 2;
        const y0 = shopFront ? fy + 0.5 : fy + B.WIN_SILL;
        const y1 = shopFront ? fy + 2.5 : fy + B.WIN_SILL + B.WIN_H;
        openings.push({ a: c - hw, b: c + hw, y0, y1, win: true, shop: shopFront });
      }
      let feWin = null;
      if (feHere && f >= 1) {
        feWin = { a: spec.feX - 0.7, b: spec.feX + 0.7, y0: fy + 0.75, y1: fy + 2.25, win: true, fe: true };
        // keep it clear of ordinary windows
        for (let i = openings.length - 1; i >= 0; i--) {
          if (openings[i].b > feWin.a - 0.5 && openings[i].a < feWin.b + 0.5) openings.splice(i, 1);
        }
        openings.push(feWin);
      }
      openings.sort((p, q) => p.a - q.a);
      wallRun(ctx, wallMat, { axis: 'x', fixed: wz, from: x0 + B.WT, to: x1 - B.WT, y0: fy, y1: wallTop, thickness: B.WT, openings, nav: lid, floorY: fy });

      for (const op of openings) {
        const mid = (op.a + op.b) / 2;
        addPane(ctx, rec, spec, {
          axis: 'x', x: mid, y: (op.y0 + op.y1) / 2, z: wz, w: op.b - op.a, h: op.y1 - op.y0,
          floor: f, lid, breakable: !!op.fe || (op.shop && rng() < 0.8) || (f === 0 && rng() < 0.3),
          fe: !!op.fe,
        });
      }
    }

    // ── interior partitions for this storey ─────────────────────────────────
    buildInterior(ctx, rec, spec, plan, f, { ix0, ix1, iz0, iz1, coreX0, coreZ0, coreZ1, landX1, hasCore }, innerMat, lid);

    // ── slab above this storey (also the roof slab on the last one) ─────────
    const slabY = (f + 1) * B.FH - B.SLAB / 2;
    const hole = hasCore ? { x0: landX1, x1: ix1, z0: coreZ0, z1: coreZ1 } : null;
    slabWithHole(ctx, 'concreteFloor', x0, x1, z0, z1, slabY, B.SLAB, hole);

    // ── stair flights from this storey to the next surface ──────────────────
    if (hasCore) buildStairs(ctx, rec, spec, f, floors, { coreX0, landX1, coreZ0, coreZ1, ix1, iz1, cz }, lid);
  }

  // ── roof ────────────────────────────────────────────────────────────────────
  buildRoof(ctx, rec, spec, floors, { x0, x1, z0, z1, ix1, coreX0, landX1, coreZ0, coreZ1, hasCore }, roofLid);

  // ── fire escape ─────────────────────────────────────────────────────────────
  if (spec.feSide) buildFireEscape(ctx, rec, spec, floors, { z0, z1, cz }, roofLid);

  return rec;
}

// ── wall runs with openings ──────────────────────────────────────────────────
// Produces a handful of cuboids: full-height piers between openings, plus one sill and one
// lintel band per opening. Only pieces that reach the floor block navigation.
function wallRun(ctx, mat, o) {
  const { axis, fixed, y0, y1, thickness, nav } = o;
  const floorY = o.floorY ?? y0;
  const from = Math.min(o.from, o.to), to = Math.max(o.from, o.to);
  const ops = (o.openings || []).slice().sort((a, b) => a.a - b.a);
  const emit = (a, b, ya, yb, blocks) => {
    if (b - a < 0.012 || yb - ya < 0.012) return;
    const cu = (a + b) / 2, cy = (ya + yb) / 2;
    const su = b - a, sy = yb - ya;
    if (axis === 'x') ctx.solid(mat, cu, cy, fixed, su, sy, thickness, 0, blocks ? nav : null);
    else ctx.solid(mat, fixed, cy, cu, thickness, sy, su, 0, blocks ? nav : null);
  };
  let cursor = from;
  for (const op of ops) {
    const a = Math.max(from, op.a), b = Math.min(to, op.b);
    if (b <= a) continue;
    emit(cursor, a, y0, y1, true);
    emit(a, b, y0, op.y0, op.y0 - y0 > 0.05 && op.y0 <= floorY + 0.45);  // sill
    emit(a, b, op.y1, y1, false);                                        // lintel
    cursor = Math.max(cursor, b);
  }
  emit(cursor, to, y0, y1, true);
}

function slabWithHole(ctx, mat, x0, x1, z0, z1, cy, th, hole) {
  const push = (a, b, c, d) => {
    if (b - a < 0.02 || d - c < 0.02) return;
    ctx.solid(mat, (a + b) / 2, cy, (c + d) / 2, b - a, th, d - c, 0, null);
  };
  if (!hole) { push(x0, x1, z0, z1); return; }
  push(x0, hole.x0, z0, z1);
  push(hole.x1, x1, z0, z1);
  push(hole.x0, hole.x1, z0, hole.z0);
  push(hole.x0, hole.x1, hole.z1, z1);
}

function spreadWindows(a, b, count, width) {
  const span = b - a;
  const n = Math.max(1, Math.min(count, Math.floor(span / (width + 1.2))));
  const out = [];
  for (let i = 0; i < n; i++) out.push(a + span * ((i + 0.5) / n));
  return out;
}

// ── window panes ─────────────────────────────────────────────────────────────
function addPane(ctx, rec, spec, o) {
  const lit = o.floor > 0 && ctx.rng() < 0.42;
  if (o.breakable && ctx.windowBudget() > 0) {
    const ref = ctx.window({
      position: { x: o.x, y: o.y, z: o.z },
      width: o.w, height: o.h, thickness: 0.06, axis: o.axis,
      buildingId: rec.id, floor: o.floor, blockId: spec.blockId,
      name: 'Window', shards: 9, fireEscape: !!o.fe,
    });
    rec.windows.push(ref);
    if (o.fe) rec.feWindows = (rec.feWindows || []).concat([{ ref, floor: o.floor, x: o.x, y: o.y, z: o.z, lid: o.lid }]);
    if (lit) ctx.light(o.x, o.y, o.z, 0xffd9a0, 0.9, 7, 'window');
    return ref;
  }
  // static pane: merged visual + one thin collider
  const m = lit ? 'glassLit' : 'glass';
  if (o.axis === 'x') {
    ctx.visual(m, o.x, o.y, o.z, o.w, o.h, 0.05, 0);
    ctx.collider(o.x, o.y, o.z, o.w, o.h, 0.06, 0);
  } else {
    ctx.visual(m, o.x, o.y, o.z, 0.05, o.h, o.w, 0);
    ctx.collider(o.x, o.y, o.z, 0.06, o.h, o.w, 0);
  }
  if (lit) ctx.light(o.x, o.y, o.z, 0xffd9a0, 0.8, 6.5, 'window');
  return null;
}

// ── floor plans ──────────────────────────────────────────────────────────────
function planFloors(spec, g, rng, floors) {
  const { ix0, ix1, iz0, iz1, coreX0, hasCore } = g;
  const cz = spec.cz;
  const stripX1 = hasCore ? coreX0 : ix1;
  const strips = [
    { key: 'n', z0: cz + B.CORR / 2, z1: iz1, x0: ix0, x1: stripX1 },
    { key: 's', z0: iz0, z1: cz - B.CORR / 2, x0: ix0, x1: stripX1 },
  ];
  const plan = [];
  for (let f = 0; f < floors; f++) {
    const rooms = [];
    for (const st of strips) {
      const span = st.x1 - st.x0;
      if (span < 3.0 || st.z1 - st.z0 < 2.4) continue;
      const n = Math.max(1, Math.min(6, Math.round(span / 5.6)));
      const cuts = [];
      for (let i = 0; i <= n; i++) cuts.push(st.x0 + (span * i) / n);
      for (let i = 0; i < n; i++) {
        rooms.push({
          x0: cuts[i], x1: cuts[i + 1], z0: st.z0, z1: st.z1,
          strip: st.key, floor: f, index: rooms.length,
        });
      }
    }
    plan.push(rooms);
  }
  // room types: ground floor is public-facing, upper floors are offices/flats
  for (let f = 0; f < floors; f++) {
    for (const r of plan[f]) {
      const pool = f === 0 ? ROOM_TYPES_GROUND : ROOM_TYPES_UPPER;
      r.type = pool[Math.floor(rng() * pool.length)];
    }
    if (f === 0 && plan[0].length) {
      // the room nearest the entrance becomes the lobby
      const frontX = spec.frontDir > 0 ? ix1 : ix0;
      let best = plan[0][0], bd = Infinity;
      for (const r of plan[0]) {
        const dd = Math.abs((r.x0 + r.x1) / 2 - frontX);
        if (dd < bd) { bd = dd; best = r; }
      }
      best.type = 'lobby';
    }
  }
  return plan;
}

// ── interior partitions, doors and furniture for one storey ─────────────────
function buildInterior(ctx, rec, spec, plan, f, g, mat, lid) {
  const rng = ctx.rng;
  const { ix0, ix1, iz0, iz1, coreX0, coreZ0, coreZ1, hasCore } = g;
  const cz = spec.cz;
  const fy = f * B.FH;
  const top = fy + B.WALL_H;
  const rooms = plan[f];
  const corridorN = cz + B.CORR / 2, corridorS = cz - B.CORR / 2;
  const stripX1 = hasCore ? coreX0 : ix1;

  // corridor walls (with a doorway per room)
  const doorwaysN = [], doorwaysS = [];
  for (const r of rooms) {
    const c = (r.x0 + r.x1) / 2;
    const dw = { a: c - B.DOOR_W / 2, b: c + B.DOOR_W / 2, y0: fy, y1: fy + B.DOOR_H, room: r };
    (r.strip === 'n' ? doorwaysN : doorwaysS).push(dw);
  }
  wallRun(ctx, mat, { axis: 'x', fixed: corridorN, from: ix0, to: stripX1, y0: fy, y1: top, thickness: B.IT, openings: doorwaysN, nav: lid, floorY: fy });
  wallRun(ctx, mat, { axis: 'x', fixed: corridorS, from: ix0, to: stripX1, y0: fy, y1: top, thickness: B.IT, openings: doorwaysS, nav: lid, floorY: fy });

  // partitions between rooms in the same strip (and the wall onto the stair shaft)
  for (const r of rooms) {
    if (Math.abs(r.x1 - ix1) < 0.05) continue;   // that edge is the exterior wall
    wallRun(ctx, mat, {
      axis: 'z', fixed: r.x1, from: r.z0, to: r.z1, y0: fy, y1: top, thickness: B.IT,
      openings: [], nav: lid, floorY: fy,
    });
  }

  // register rooms + hang doors + furnish
  for (const r of rooms) {
    const c = { x: (r.x0 + r.x1) / 2, z: (r.z0 + r.z1) / 2 };
    const rw = r.x1 - r.x0, rd = r.z1 - r.z0;
    const roomId = `b${rec.id}f${f}r${r.index}`;
    const wallZ = r.strip === 'n' ? corridorN : corridorS;
    const swingSide = r.strip === 'n' ? 1 : -1;

    ctx.setClip({ x0: r.x0 + 0.05, z0: r.z0 + 0.05, x1: r.x1 - 0.05, z1: r.z1 - 0.05 });
    furnishRoom(ctx, {
      cx: c.x, cz: c.z, w: rw, d: rd, y: fy, type: r.type, layerId: lid,
      loose: f === 0 ? 0.35 : 0.22,
      door: { x: c.x, z: wallZ },
    });
    ctx.setClip(null);

    // doorway is always open for navigation; only some get an actual leaf.
    // Freed *after* furnishing so nothing can ever seal a room off.
    ctx.navFree(lid, c.x - B.DOOR_W / 2, wallZ - 1.6, c.x + B.DOOR_W / 2, wallZ + 1.6);

    const wantDoor = rec.isTarget || f === 0 || rng() < 0.45;
    let dref = null;
    if (wantDoor && ctx.doorBudget() > 0) {
      dref = ctx.door({
        position: { x: c.x, y: fy + B.DOOR_H / 2, z: wallZ },
        width: B.DOOR_W, height: B.DOOR_H, thickness: 0.08, axis: 'x',
        hinge: 1, swing: swingSide, locked: r.type === 'storeroom' && rng() < 0.55,
        material: 'wood', tint: 0x7a5836, name: `${r.type} door`,
        buildingId: rec.id, floor: f, roomId, blockId: spec.blockId,
        lockHealth: 85, panelHealth: 150, kind: 'interior',
      });
      rec.doors.push(dref);
    }
    ctx.navLink({
      kind: 'door', entry: false, buildingId: rec.id, doorRef: dref, roomId,
      a: { layer: lid, x: c.x, z: wallZ + swingSide * 1.4 },
      b: { layer: lid, x: c.x, z: wallZ - swingSide * 1.4 },
    });

    const room = {
      id: roomId, center: ctx.vec(c.x, fy + 1.4, c.z), size: ctx.vec(rw, B.WALL_H, rd),
      type: r.type, floor: f, buildingId: rec.id, layerId: lid, doorRef: dref,
      bounds: { x0: r.x0, x1: r.x1, z0: r.z0, z1: r.z1 },
    };
    rec.rooms.push(room);
    if (rng() < 0.75) ctx.light(c.x, fy + 2.7, c.z, 0xffe0b0, 1.1, Math.max(rw, rd) * 0.9 + 2, 'interior');
  }

  // corridor is a room too — the AI needs it as a place, and it holds the hallway props
  const corrRoom = {
    id: `b${rec.id}f${f}corr`,
    center: ctx.vec((ix0 + ix1) / 2, fy + 1.4, cz),
    size: ctx.vec(ix1 - ix0, B.WALL_H, B.CORR),
    type: 'hallway', floor: f, buildingId: rec.id, layerId: lid, doorRef: null,
    bounds: { x0: ix0, x1: ix1, z0: corridorS, z1: corridorN },
  };
  rec.rooms.push(corrRoom);
  ctx.light((ix0 + ix1) * 0.5, fy + 2.8, cz, 0xffd6a0, 0.9, 9, 'interior');
  if (hasCore) ctx.navFree(lid, coreX0 - 1.4, cz - B.CORR / 2 + 0.15, coreX0 + 0.5, cz + B.CORR / 2 - 0.15);
}

// ── dogleg stairs, one per storey transition ─────────────────────────────────
function buildStairs(ctx, rec, spec, f, floors, g, lid) {
  const { coreX0, landX1, coreZ0, coreZ1, ix1 } = g;
  const fy = f * B.FH;
  const midY = fy + B.FH / 2;
  const topY = (f + 1) * B.FH;
  const upperLid = f + 1 < floors ? `b${rec.id}f${f + 1}` : rec.roofLayer;

  const zMid = (coreZ0 + coreZ1) / 2;
  const laneS = (coreZ0 + zMid) / 2;         // corridor-side lane (flight 2)
  const laneN = (zMid + coreZ1) / 2;         // north lane (flight 1)
  const laneW = Math.min(1.6, (coreZ1 - coreZ0) * 0.42);

  const runX0 = landX1, runX1 = ix1 - 1.5;
  const run = runX1 - runX0;
  if (run < 2.0) return;

  // the landing strip stays solid on every storey — free it for navigation
  ctx.navFree(lid, coreX0 + 0.1, coreZ0 + 0.1, landX1 - 0.05, coreZ1 - 0.1);
  ctx.solid('concreteFloor', (coreX0 + landX1) / 2, fy - B.SLAB / 2, (coreZ0 + coreZ1) / 2,
    landX1 - coreX0, B.SLAB, coreZ1 - coreZ0, 0, null);

  const flight = (x0, x1, y0, y1, z, lane) => {
    const len = Math.hypot(x1 - x0, y1 - y0);
    const ang = Math.atan2(y1 - y0, x1 - x0);
    const cxm = (x0 + x1) / 2, cym = (y0 + y1) / 2;
    ctx.rampCollider(cxm, cym - 0.09, z, len, 0.22, lane, ang);
    const steps = Math.max(6, Math.round((y1 - y0) / 0.19));
    for (let i = 0; i < steps; i++) {
      const t0 = i / steps, t1 = (i + 1) / steps;
      const sx0 = x0 + (x1 - x0) * t0, sx1 = x0 + (x1 - x0) * t1;
      const sy = y0 + (y1 - y0) * t1;
      ctx.visual('concreteFloor', (sx0 + sx1) / 2, sy - 0.08, z, Math.abs(sx1 - sx0) + 0.01, 0.16, lane, 0);
      ctx.visual('concreteFloor', sx0 + (sx1 - sx0) * (x1 > x0 ? 0 : 1), sy - (y1 - y0) / steps / 2 - 0.08, z, 0.06, Math.abs(y1 - y0) / steps, lane, 0);
    }
    // handrail
    ctx.visual('metalDark', cxm, cym + 0.95, z + lane / 2, len, 0.06, 0.06, 0);
  };

  // flight 1: north lane, +X, half rise
  flight(runX0, runX1, fy, midY, laneN, laneW);
  // half landing across the full core depth
  ctx.solid('concreteFloor', (runX1 + ix1) / 2, midY - 0.11, (coreZ0 + coreZ1) / 2,
    Math.max(0.6, ix1 - runX1), 0.22, coreZ1 - coreZ0, 0, null);
  // flight 2: corridor lane, -X, second half rise
  flight(runX1, runX0, midY, topY, laneS, laneW);

  // nav: landing -> flight 1 -> half landing -> flight 2 -> upper landing
  const key = (s) => `b${rec.id}s${f}${s}`;
  ctx.freeNode(key('a'), (coreX0 + landX1) / 2, fy, laneN, 'stair');
  const n1 = 3;
  for (let i = 1; i <= n1; i++) {
    const t = i / (n1 + 1);
    ctx.freeNode(key('f1_' + i), runX0 + run * t, fy + (B.FH / 2) * t, laneN, 'stair');
  }
  ctx.freeNode(key('h'), (runX1 + ix1) / 2, midY, (coreZ0 + coreZ1) / 2, 'stair');
  for (let i = 1; i <= n1; i++) {
    const t = i / (n1 + 1);
    ctx.freeNode(key('f2_' + i), runX1 - run * t, midY + (B.FH / 2) * t, laneS, 'stair');
  }

  const chain = [
    { layer: lid, x: (coreX0 + landX1) / 2, z: laneS },
    { free: key('a') },
  ];
  for (let i = 1; i <= n1; i++) chain.push({ free: key('f1_' + i) });
  chain.push({ free: key('h') });
  for (let i = 1; i <= n1; i++) chain.push({ free: key('f2_' + i) });
  chain.push({ layer: upperLid, x: (coreX0 + landX1) / 2, z: laneS });

  for (let i = 1; i < chain.length; i++) {
    ctx.navLink({ kind: 'stair', entry: false, buildingId: rec.id, a: chain[i - 1], b: chain[i] });
  }
  rec.stairs.push({ floor: f, position: ctx.vec((coreX0 + landX1) / 2, fy, laneS), to: f + 1 });
}

// ── roof: parapet, stair hut with a door, rooftop clutter ───────────────────
function buildRoof(ctx, rec, spec, floors, g, roofLid) {
  const rng = ctx.rng;
  const { x0, x1, z0, z1, ix1, coreX0, landX1, coreZ0, coreZ1, hasCore } = g;
  const ry = floors * B.FH;

  // parapet — with a gap where the fire escape lands
  const p = B.PARAPET, t = 0.28;
  const feGap = spec.feSide ? [{ a: spec.feX - 1.5, b: spec.feX + 1.5, y0: ry, y1: ry + p }] : [];
  for (const side of [-1, 1]) {
    const pz = side < 0 ? z0 + t / 2 : z1 - t / 2;
    wallRun(ctx, 'concreteWall', {
      axis: 'x', fixed: pz, from: x0, to: x1, y0: ry, y1: ry + p, thickness: t,
      openings: spec.feSide === side ? feGap : [], nav: null, floorY: ry,
    });
  }
  ctx.solid('concreteWall', x0 + t / 2, ry + p / 2, (z0 + z1) / 2, t, p, z1 - z0, 0, null);
  ctx.solid('concreteWall', x1 - t / 2, ry + p / 2, (z0 + z1) / 2, t, p, z1 - z0, 0, null);

  if (hasCore) {
    // hut over the shaft, with a door on its -X face onto the roof
    const hz0 = Math.max(z0 + 0.4, coreZ0 - 0.3), hz1 = Math.min(z1 - 0.4, coreZ1 + 0.3);
    const hx0 = coreX0 - 0.3, hx1 = Math.min(x1 - 0.4, ix1 + 0.3);
    const H = 2.6;
    const dz = (hz0 + hz1) / 2;
    ctx.navBlock(roofLid, (hx0 + hx1) / 2, (hz0 + hz1) / 2, (hx1 - hx0) / 2 + 0.1, (hz1 - hz0) / 2 + 0.1);
    wallRun(ctx, 'concreteWall', {
      axis: 'z', fixed: hx0, from: hz0, to: hz1, y0: ry, y1: ry + H, thickness: 0.24,
      openings: [{ a: dz - B.DOOR_W / 2 - 0.05, b: dz + B.DOOR_W / 2 + 0.05, y0: ry, y1: ry + B.DOOR_H }],
      nav: null, floorY: ry,
    });
    ctx.solid('concreteWall', (hx0 + hx1) / 2, ry + H / 2, hz0, hx1 - hx0, H, 0.24, 0, null);
    ctx.solid('concreteWall', (hx0 + hx1) / 2, ry + H / 2, hz1, hx1 - hx0, H, 0.24, 0, null);
    ctx.solid('concreteWall', hx1, ry + H / 2, (hz0 + hz1) / 2, 0.24, H, hz1 - hz0, 0, null);
    ctx.solid('concreteFloor', (hx0 + hx1) / 2, ry + H + 0.1, (hz0 + hz1) / 2, hx1 - hx0 + 0.3, 0.2, hz1 - hz0 + 0.3, 0, null);

    const dref = ctx.door({
      position: { x: hx0, y: ry + B.DOOR_H / 2, z: dz },
      width: B.DOOR_W, height: B.DOOR_H, thickness: 0.1, axis: 'z',
      hinge: 1, swing: -1, locked: rng() < 0.5,
      material: 'metal', tint: 0x6a6f75, name: `${rec.name} roof door`,
      buildingId: rec.id, floor: floors, blockId: spec.blockId,
      lockHealth: 140, panelHealth: 260, kind: 'roof',
    });
    rec.doors.push(dref);
    rec.roofDoor = dref;

    // the landing strip is inside the hut; free it on the roof grid and link out through the door
    ctx.navFree(roofLid, coreX0 + 0.15, coreZ0 + 0.15, landX1 - 0.1, coreZ1 - 0.15);
    ctx.navFree(roofLid, hx0 - 1.4, dz - B.DOOR_W / 2, hx0 + 0.9, dz + B.DOOR_W / 2);
    ctx.navLink({
      kind: 'door', entry: false, buildingId: rec.id, doorRef: dref,
      a: { layer: roofLid, x: coreX0 + 0.7, z: dz },
      b: { layer: roofLid, x: hx0 - 1.5, z: dz },
    });
  }

  // rooftop clutter
  const n = 2 + Math.floor(rng() * 3);
  for (let i = 0; i < n; i++) {
    const px = x0 + 2.2 + rng() * Math.max(0.5, (x1 - x0) - 4.4);
    const pz = z0 + 2.2 + rng() * Math.max(0.5, (z1 - z0) - 4.4);
    if (hasCore && px > coreX0 - 1.5 && pz > coreZ0 - 1.5) continue;
    const r = rng();
    if (r < 0.45) propACUnit(ctx, px, ry, pz, rng() * 3, roofLid);
    else if (r < 0.72) propVent(ctx, px, ry, pz, rng() * 3, roofLid);
    else if (r < 0.86) propCrate(ctx, px, ry, pz, rng() * 3, roofLid, 0.85);
    else propWaterTank(ctx, px, ry, pz, roofLid);
  }
  ctx.light((x0 + x1) / 2, ry + 2.4, (z0 + z1) / 2, 0x9fb4c8, 0.35, 14, 'interior');
}

// ── fire escape: the second way in ──────────────────────────────────────────
function buildFireEscape(ctx, rec, spec, floors, g, roofLid) {
  const side = spec.feSide;
  const zFace = side > 0 ? g.z1 : g.z0;
  const outward = side;
  const zPlat = zFace + outward * 0.95;
  const feX = spec.feX;
  const PL = 7.0, PW = 1.7;
  const roofY = floors * B.FH;
  const levels = [];
  for (let f = 1; f < floors; f++) levels.push(f * B.FH);
  levels.push(roofY);

  const key = (s) => `b${rec.id}fe${s}`;
  const nodes = [];

  // ground node right under the escape
  ctx.navFreeGround(feX - PL / 2, zPlat - PW, feX + PL / 2, zPlat + PW);
  const groundPoint = { ground: true, x: feX + PL * 0.42, z: zPlat + outward * 0.4 };

  let prev = groundPoint;
  let prevY = 0;
  let dir = -1;   // first flight runs toward -X
  for (let i = 0; i < levels.length; i++) {
    const y = levels[i];
    // platform
    ctx.solid('metalGrate', feX, y - 0.07, zPlat, PL, 0.14, PW, 0, null);
    // railings
    ctx.visual('metalDark', feX, y + 0.55, zPlat + outward * PW / 2, PL, 0.06, 0.06, 0);
    ctx.visual('metalDark', feX, y + 1.05, zPlat + outward * PW / 2, PL, 0.06, 0.06, 0);
    for (let k = 0; k <= 4; k++) {
      ctx.visual('metalDark', feX - PL / 2 + (PL * k) / 4, y + 0.55, zPlat + outward * PW / 2, 0.07, 1.15, 0.07, 0);
    }
    ctx.collider(feX, y + 0.6, zPlat + outward * PW / 2, PL, 1.2, 0.12, 0);
    // support posts
    ctx.visual('metalDark', feX - PL / 2 + 0.2, y - B.FH / 2, zPlat + outward * PW / 2, 0.12, B.FH, 0.12, 0);
    ctx.visual('metalDark', feX + PL / 2 - 0.2, y - B.FH / 2, zPlat + outward * PW / 2, 0.12, B.FH, 0.12, 0);

    // ramp from the previous level
    const run = PL - 1.2;
    const rx0 = dir < 0 ? feX + run / 2 : feX - run / 2;
    const rx1 = dir < 0 ? feX - run / 2 : feX + run / 2;
    const len = Math.hypot(rx1 - rx0, y - prevY);
    const ang = Math.atan2(y - prevY, rx1 - rx0);
    ctx.rampCollider((rx0 + rx1) / 2, (prevY + y) / 2 - 0.08, zPlat, len, 0.2, 1.1, ang);
    const steps = Math.max(8, Math.round((y - prevY) / 0.2));
    for (let s = 0; s < steps; s++) {
      const t = (s + 1) / steps;
      ctx.visual('metalGrate', rx0 + (rx1 - rx0) * (t - 0.5 / steps), prevY + (y - prevY) * t - 0.07, zPlat, Math.abs(rx1 - rx0) / steps + 0.01, 0.1, 1.1, 0);
    }

    const nk = key('p' + i);
    ctx.freeNode(nk, feX + (dir < 0 ? -1 : 1) * (PL * 0.36), y, zPlat, 'fireEscape');
    const midK = key('r' + i);
    ctx.freeNode(midK, (rx0 + rx1) / 2, (prevY + y) / 2, zPlat, 'fireEscape');
    ctx.navLink({ kind: 'fire-escape', entry: i === 0, buildingId: rec.id, a: prev, b: { free: midK } });
    ctx.navLink({ kind: 'fire-escape', entry: false, buildingId: rec.id, a: { free: midK }, b: { free: nk } });
    nodes.push({ key: nk, y, i });

    prev = { free: nk };
    prevY = y;
    dir = -dir;
  }

  // link the top platform onto the roof
  const top = nodes[nodes.length - 1];
  ctx.navFree(roofLid, feX - PL / 2, zFace - outward * 2.2, feX + PL / 2, zFace + outward * 0.2);
  ctx.navLink({
    kind: 'fire-escape', entry: true, buildingId: rec.id,
    a: { free: top.key }, b: { layer: roofLid, x: feX, z: zFace - outward * 1.6 },
  });
  // a gap in the parapet so you can actually step off
  ctx.navFree(roofLid, feX - 1.6, zFace - outward * 1.9, feX + 1.6, zFace + outward * 0.3);

  // windows on each landing lead inside
  for (const fw of (rec.feWindows || [])) {
    const lvl = nodes.find((n) => Math.abs(n.y - fw.floor * B.FH) < 0.01);
    if (!lvl) continue;
    ctx.navFree(fw.lid, fw.x - 0.9, zFace - outward * 2.4, fw.x + 0.9, zFace - outward * 0.2);
    ctx.navLink({
      kind: 'window', entry: true, buildingId: rec.id, windowRef: fw.ref,
      a: { free: lvl.key }, b: { layer: fw.lid, x: fw.x, z: zFace - outward * 1.7 },
    });
  }

  rec.fireEscape = { side, x: feX, z: zPlat, levels: levels.slice(), width: PL };
  ctx.navBlockGround(feX - PL / 2 - 0.1, zPlat - 0.4, feX - PL / 2 + 0.35, zPlat + 0.4);
  ctx.navBlockGround(feX + PL / 2 - 0.35, zPlat - 0.4, feX + PL / 2 + 0.1, zPlat + 0.4);
}

export { wallRun, slabWithHole };
