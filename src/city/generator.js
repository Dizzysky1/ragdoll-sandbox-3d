// Procedural night-city district for NIGHTFALL.
//
//   generateCity(seed, opts) -> CityMap        deterministic for a given seed
//   disposeCity(city)                          removes every entity / geometry / material it made
//
// Design notes
//  * Determinism: one seeded PRNG (mulberry32 over an xmur3 string hash). Math.random is never
//    called anywhere in src/city.
//  * Draw calls: every static surface is written into a per-block, per-material vertex batch and
//    merged with BufferGeometryUtils.mergeGeometries into a single mesh. Only doors, windows,
//    loose props and shards get their own object.
//  * Physics: static colliders are gathered per block and handed to Rapier as a few compound
//    fixed bodies (chunked), not one body per surface.
//  * Navigation: nav.js grids one layer per storey / roof plus one big ground layer, stitched by
//    door / window / stair / fire-escape portals. The generator then *proves* the target room has
//    two entry-disjoint routes from the player spawn before it returns.

import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { Game } from '../game.js';
import { entities } from '../physics.js';
import { NavGraph, setActiveNav, findPath as navFindPath } from './nav.js';
import { makeDoor, makeWindow, updateBreakables, disposeBreakables, clearShards } from './breakable.js';
import { buildBuilding, B } from './buildings.js';
import {
  propStreetLamp, propBin, propBench, propBollard, propPlanter, propTree, propDumpster,
  propCar, propFence, propHydrant, propNeonSign, propBarrier, spawnDynamicProp, propCrate,
} from './props.js';

export { updateBreakables };

// ── seeded PRNG ──────────────────────────────────────────────────────────────
function xmur3(str) {
  let h = 1779033703 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return function () {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return h >>> 0;
  };
}
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function makeRng(seed) {
  const h = xmur3(String(seed));
  return mulberry32(h());
}

// ── material palette (generated, no external assets) ────────────────────────
const PALETTE = {
  road: { color: 0x1a1b1f, roughness: 0.97 },
  pavement: { color: 0x44454a, roughness: 0.96 },
  kerb: { color: 0x63646a, roughness: 0.9 },
  line: { color: 0xb3ab84, roughness: 0.8 },
  concreteWall: { color: 0x4e5057, roughness: 0.93 },
  concreteFloor: { color: 0x3f4147, roughness: 0.95 },
  brick: { color: 0x5f3a32, roughness: 0.96 },
  plaster: { color: 0x6e6a5f, roughness: 0.92 },
  plasterIn: { color: 0x827d72, roughness: 0.93 },
  wood: { color: 0x6f4c2f, roughness: 0.86 },
  woodDark: { color: 0x43301d, roughness: 0.87 },
  metal: { color: 0x767c84, roughness: 0.45, metalness: 0.72 },
  metalDark: { color: 0x35383d, roughness: 0.6, metalness: 0.55 },
  metalGrate: { color: 0x45494f, roughness: 0.72, metalness: 0.45 },
  glass: { color: 0x121f27, roughness: 0.1, metalness: 0.25, transparent: true, opacity: 0.42 },
  glassLit: { color: 0xffc98a, roughness: 0.28, emissive: 0xff9f45, emissiveIntensity: 1.15 },
  neon: { color: 0xff5590, roughness: 0.4, emissive: 0xff3d7f, emissiveIntensity: 1.5 },
  fabric: { color: 0x39414f, roughness: 1.0 },
  fabricB: { color: 0x54392f, roughness: 1.0 },
  stone: { color: 0x66655f, roughness: 0.9 },
  grass: { color: 0x273d24, roughness: 1.0 },
  rubber: { color: 0x18181b, roughness: 1.0 },
  plastic: { color: 0xa9a498, roughness: 0.6 },
  carA: { color: 0x27303c, roughness: 0.35, metalness: 0.55 },
  carB: { color: 0x6d1f1f, roughness: 0.35, metalness: 0.55 },
  carC: { color: 0xb4913a, roughness: 0.5, metalness: 0.3 },
};

// six faces of a unit cube: [nx,ny,nz, corners(4 x xyz), uAxis, vAxis]
const FACES = [
  { n: [1, 0, 0], v: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]], u: 2, w: 1 },
  { n: [-1, 0, 0], v: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]], u: 2, w: 1 },
  { n: [0, 1, 0], v: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]], u: 0, w: 2 },
  { n: [0, -1, 0], v: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]], u: 0, w: 2 },
  { n: [0, 0, 1], v: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]], u: 0, w: 1 },
  { n: [0, 0, -1], v: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]], u: 0, w: 1 },
];
const UV_SCALE = 0.45;

class Batch {
  constructor() { this.groups = new Map(); }
  bucket(group, mat) {
    let g = this.groups.get(group);
    if (!g) { g = new Map(); this.groups.set(group, g); }
    let b = g.get(mat);
    if (!b) { b = { pos: [], nor: [], uv: [], idx: [], n: 0, extra: [] }; g.set(mat, b); }
    return b;
  }
  box(group, mat, x, y, z, sx, sy, sz, rot) {
    const b = this.bucket(group, mat);
    const hx = sx * 0.5, hy = sy * 0.5, hz = sz * 0.5;
    const c = rot ? Math.cos(rot) : 1, s = rot ? Math.sin(rot) : 0;
    const dims = [sx, sy, sz];
    for (let f = 0; f < 6; f++) {
      const face = FACES[f];
      const nu = face.n;
      const nx = nu[0] * c + nu[2] * s, ny = nu[1], nz = -nu[0] * s + nu[2] * c;
      const su = dims[face.u] * UV_SCALE, sv = dims[face.w] * UV_SCALE;
      const base = b.n;
      for (let k = 0; k < 4; k++) {
        const vv = face.v[k];
        const lx = vv[0] * hx, ly = vv[1] * hy, lz = vv[2] * hz;
        b.pos.push(x + lx * c + lz * s, y + ly, z - lx * s + lz * c);
        b.nor.push(nx, ny, nz);
        const uu = k === 0 || k === 3 ? 0 : 1;
        const vw = k < 2 ? 0 : 1;
        b.uv.push(uu * su, vw * sv);
      }
      b.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
      b.n += 4;
    }
  }
  geometry(group, mat, geom) { this.bucket(group, mat).extra.push(geom); }
}

// ── build context handed to buildings.js / props.js ─────────────────────────
let cityTokenSeq = 0;

class BuildCtx {
  constructor(seed, opts) {
    this.token = `city#${++cityTokenSeq}`;
    this.seedValue = seed;
    this.opts = opts;
    this.rngSource = makeRng(seed);
    this.rng = () => this.rngSource();
    this.batch = new Batch();
    this.group = 'roads';
    this.colliders = new Map();          // group -> [{x,y,z,sx,sy,sz,q}]
    this.graph = new NavGraph();
    this.lights = [];
    this.doorSpecs = [];
    this.windowSpecs = [];
    this.navLinks = [];
    this.freeNodes = [];
    this.freeNodeIds = new Map();
    this.trackedEntities = [];
    this.meshes = [];
    this.materials = new Map();
    this.geometries = [];
    this.clip = null;
    this._doorBudget = opts.doorBudget ?? 100;     // interior doors only (see door())
    this._windowBudget = opts.windowBudget ?? 100;
    this._cylCache = new Map();
    this.colliderCount = 0;
    this.boxCount = 0;
  }

  vec(x, y, z) { return new THREE.Vector3(x, y, z); }
  beginGroup(g) { this.group = g; }
  doorBudget() { return this._doorBudget; }
  windowBudget() { return this._windowBudget; }

  material(key) {
    let m = this.materials.get(key);
    if (m) return m;
    const p = PALETTE[key] || PALETTE.concreteWall;
    m = new THREE.MeshStandardMaterial({
      color: p.color,
      roughness: p.roughness ?? 0.9,
      metalness: p.metalness ?? 0,
      transparent: !!p.transparent,
      opacity: p.opacity ?? 1,
      emissive: p.emissive ?? 0x000000,
      emissiveIntensity: p.emissiveIntensity ?? 1,
      side: p.transparent ? THREE.DoubleSide : THREE.FrontSide,
    });
    m.name = 'city_' + key;
    this.materials.set(key, m);
    return m;
  }

  visual(mat, x, y, z, sx, sy, sz, rot) {
    this.batch.box(this.group, mat, x, y, z, sx, sy, sz, rot || 0);
    this.boxCount++;
  }
  cyl(mat, x, y, z, radius, height) {
    const key = `${radius.toFixed(3)}_${height.toFixed(3)}`;
    let g = this._cylCache.get(key);
    if (!g) { g = new THREE.CylinderGeometry(radius, radius, height, 10, 1); this._cylCache.set(key, g); }
    const c = g.clone();
    c.translate(x, y, z);
    this.batch.geometry(this.group, mat, c);
    this.boxCount++;
  }
  collider(x, y, z, sx, sy, sz, rot) {
    let arr = this.colliders.get(this.group);
    if (!arr) { arr = []; this.colliders.set(this.group, arr); }
    const q = rot ? new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rot) : null;
    arr.push({ x, y, z, sx, sy, sz, q });
    this.colliderCount++;
  }
  rampCollider(x, y, z, len, thick, width, angle) {
    let arr = this.colliders.get(this.group);
    if (!arr) { arr = []; this.colliders.set(this.group, arr); }
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), angle);
    arr.push({ x, y, z, sx: len, sy: thick, sz: width, q });
    this.colliderCount++;
  }
  solid(mat, x, y, z, sx, sy, sz, rot, nav) {
    this.visual(mat, x, y, z, sx, sy, sz, rot);
    this.collider(x, y, z, sx, sy, sz, rot);
    if (nav) this.navBlockRot(nav, x, z, sx * 0.5, sz * 0.5, rot || 0);
  }

  // ── navigation authoring ──────────────────────────────────────────────────
  navLayer(id, o) { return this.graph.addLayer(id, o); }
  // `clip` keeps a prop's navigation footprint inside the room it stands in, so a bed pushed
  // against a partition can never seal off the corridor on the other side of that wall.
  setClip(rect) { this.clip = rect || null; }
  navBlock(layerId, x, z, hx, hz) {
    if (!layerId) return;
    const l = this.graph.layer(layerId);
    if (!l) return;
    let a = x - hx, b = z - hz, c = x + hx, d = z + hz;
    if (this.clip) {
      a = Math.max(a, this.clip.x0); b = Math.max(b, this.clip.z0);
      c = Math.min(c, this.clip.x1); d = Math.min(d, this.clip.z1);
      if (c <= a || d <= b) return;
    }
    l.block(a, b, c, d);
  }
  navBlockRot(layerId, x, z, hx, hz, rot) {
    if (!layerId) return;
    if (!rot) return this.navBlock(layerId, x, z, hx, hz);
    const c = Math.abs(Math.cos(rot)), s = Math.abs(Math.sin(rot));
    this.navBlock(layerId, x, z, hx * c + hz * s, hx * s + hz * c);
  }
  navFree(layerId, x0, z0, x1, z1) {
    if (!layerId) return;
    const l = this.graph.layer(layerId);
    if (l) l.free(x0, z0, x1, z1);
  }
  navBlockGround(x0, z0, x1, z1) { this.graph.layer('ground')?.block(x0, z0, x1, z1); }
  // building footprints are permanent: nothing may reopen ground cells underneath them
  navBlockGroundHard(x0, z0, x1, z1) { this.graph.layer('ground')?.blockHard(x0, z0, x1, z1); }
  navFreeGround(x0, z0, x1, z1) { this.graph.layer('ground')?.free(x0, z0, x1, z1); }
  freeNode(key, x, y, z, tag) { this.freeNodes.push({ key, x, y, z, tag }); }
  navLink(spec) { this.navLinks.push(spec); }

  light(x, y, z, color, intensity, radius, kind) {
    this.lights.push({ position: new THREE.Vector3(x, y, z), color, intensity, radius, kind });
  }

  entity(o) {
    const e = Game.createEntity(o);
    e.userData.city = true;
    e.userData.cityToken = this.token;
    this.trackedEntities.push(e);
    return e;
  }

  door(o) {
    // entrances and roof hatches are route-critical: they are never rationed
    const rationed = o.kind !== 'entrance' && o.kind !== 'roof';
    if (rationed) {
      if (this._doorBudget <= 0) return null;
      this._doorBudget--;
    }
    const spec = { ...o, id: `door_${this.doorSpecs.length}`, breakable: null };
    this.doorSpecs.push(spec);
    return spec;
  }
  window(o) {
    if (this._windowBudget <= 0) return null;
    this._windowBudget--;
    const spec = { ...o, id: `win_${this.windowSpecs.length}`, breakable: null };
    this.windowSpecs.push(spec);
    return spec;
  }

  // ── flush ─────────────────────────────────────────────────────────────────
  flushGeometry() {
    let meshes = 0;
    for (const [group, mats] of this.batch.groups) {
      for (const [matKey, b] of mats) {
        const parts = [];
        if (b.n > 0) {
          const g = new THREE.BufferGeometry();
          g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(b.pos), 3));
          g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(b.nor), 3));
          g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(b.uv), 2));
          g.setIndex(b.n > 65535 ? new THREE.BufferAttribute(new Uint32Array(b.idx), 1)
            : new THREE.BufferAttribute(new Uint16Array(b.idx), 1));
          parts.push(g);
        }
        for (const e of b.extra) parts.push(e);
        if (!parts.length) continue;
        let merged;
        if (parts.length === 1) merged = parts[0];
        else {
          merged = mergeGeometries(parts, false);
          for (const p of parts) p.dispose();
          if (!merged) continue;
        }
        merged.computeBoundingSphere();
        const mesh = new THREE.Mesh(merged, this.material(matKey));
        mesh.name = `city_${group}_${matKey}`;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.matrixAutoUpdate = false;
        mesh.updateMatrix();
        Game.scene?.add(mesh);
        this.meshes.push(mesh);
        this.geometries.push(merged);
        meshes++;
      }
    }
    this.batch.groups.clear();
    for (const g of this._cylCache.values()) g.dispose();
    this._cylCache.clear();
    return meshes;
  }

  flushColliders(maxPerBody = 380) {
    let bodies = 0;
    for (const [group, arr] of this.colliders) {
      for (let i = 0; i < arr.length; i += maxPerBody) {
        const chunk = arr.slice(i, i + maxPerBody);
        let cx = 0, cy = 0, cz = 0;
        for (const c of chunk) { cx += c.x; cy += c.y; cz += c.z; }
        cx /= chunk.length; cy /= chunk.length; cz /= chunk.length;
        const shapes = chunk.map((c) => ({
          shape: { type: 'box', size: [Math.max(0.02, c.sx), Math.max(0.02, c.sy), Math.max(0.02, c.sz)] },
          offset: [c.x - cx, c.y - cy, c.z - cz],
          rot: c.q ? [c.q.x, c.q.y, c.q.z, c.q.w] : undefined,
        }));
        const e = Game.createEntity({
          shapes, position: { x: cx, y: cy, z: cz },
          type: 'fixed', material: 'concrete', name: `City ${group}`, kind: 'static',
          mesh: new THREE.Group(), destructible: false, tags: ['city', 'static'],
        });
        e.userData.city = true;
        e.userData.cityToken = this.token;
        this.trackedEntities.push(e);
        bodies++;
      }
    }
    this.colliders.clear();
    return bodies;
  }

  flushBreakables() {
    const doors = [], windows = [];
    for (const spec of this.doorSpecs) {
      const anchor = Game.createEntity({
        shape: { type: 'box', size: [0.1, 0.1, 0.1] },
        position: {
          x: spec.position.x + (spec.axis === 'x' ? (spec.hinge >= 0 ? 1 : -1) * spec.width * 0.5 : 0),
          y: spec.position.y,
          z: spec.position.z + (spec.axis === 'z' ? (spec.hinge >= 0 ? 1 : -1) * spec.width * 0.5 : 0),
        },
        type: 'fixed', material: 'metal', name: 'Hinge', kind: 'static',
        mesh: new THREE.Group(), sensor: true, destructible: false, tags: ['city'],
      });
      anchor.userData.city = true;
      anchor.userData.cityToken = this.token;
      this.trackedEntities.push(anchor);
      const b = makeDoor({ ...spec, anchor, cityToken: this.token });
      spec.breakable = b;
      b.specId = spec.id;
      doors.push(b);
    }
    for (const spec of this.windowSpecs) {
      const b = makeWindow({ ...spec, cityToken: this.token });
      spec.breakable = b;
      b.specId = spec.id;
      windows.push(b);
    }
    return { doors, windows };
  }

  // ── nav assembly ──────────────────────────────────────────────────────────
  buildNav() {
    const g = this.graph;
    for (const layer of g.layers.values()) g.buildLayerNodes(layer);
    for (const fn of this.freeNodes) {
      this.freeNodeIds.set(fn.key, g.addNode(fn.x, fn.y, fn.z, '_free', fn.tag));
    }
    const resolve = (ep) => {
      if (!ep) return -1;
      if (ep.free !== undefined) return this.freeNodeIds.has(ep.free) ? this.freeNodeIds.get(ep.free) : -1;
      const lid = ep.ground ? 'ground' : ep.layer;
      return g.nearestInLayer(lid, ep.x, ep.z, 7);
    };
    let made = 0;
    for (const link of this.navLinks) {
      const a = resolve(link.a), b = resolve(link.b);
      if (a < 0 || b < 0) continue;
      const br = link.doorRef?.breakable || link.windowRef?.breakable || null;
      const pid = g.addPortal(a, b, {
        kind: link.kind, entry: !!link.entry, buildingId: link.buildingId,
        locked: !!(br && br.locked), breakable: br,
      });
      if (br) br.navPortal = pid;
      if (link.doorRef) link.doorRef.navPortal = pid;
      made++;
    }
    g.finalize();
    setActiveNav(g);
    return made;
  }

  disposeMaterials() {
    for (const m of this.materials.values()) m.dispose();
    this.materials.clear();
  }
}

// ── district layout ──────────────────────────────────────────────────────────
const DEFAULTS = {
  blocksX: 3, blocksZ: 3, blockSize: 36, streetWidth: 12, pavement: 2.6,
  minFloors: 2, maxFloors: 4,
};

const DISTRICT_NAMES = [
  'Kestrel Row', 'Halden Quarter', 'Old Wharfside', 'Meridian Yards', 'Blackreach',
  'Saltmarket', 'Vestry Lane', 'Ferrow Cross', 'Grayling End', 'Ashcombe',
];

function pick(rng, arr) { return arr[Math.floor(rng() * arr.length)]; }

function layoutDistrict(ctx, cfg) {
  const rng = ctx.rng;
  const { blocksX, blocksZ, blockSize, streetWidth, pavement } = cfg;
  const total = blocksX * blockSize + (blocksX + 1) * streetWidth;
  const totalZ = blocksZ * blockSize + (blocksZ + 1) * streetWidth;
  const minX = -total / 2, minZ = -totalZ / 2;
  const bounds = { min: { x: minX, z: minZ }, max: { x: -minX, z: -minZ } };

  // ground nav layer covers the whole district
  const ground = ctx.navLayer('ground', {
    kind: 'ground', y: 0.06, cell: 1.2, x0: minX, z0: minZ,
    cols: total / 1.2, rows: totalZ / 1.2, tag: 'street',
  });
  ground.blockHard(minX, minZ, minX + 1.4, -minZ);
  ground.blockHard(-minX - 1.4, minZ, -minX, -minZ);
  ground.blockHard(minX, minZ, -minX, minZ + 1.4);
  ground.blockHard(minX, -minZ - 1.4, -minX, -minZ);

  // physics ground + road surface
  ctx.beginGroup('roads');
  ctx.collider(0, -1.5, 0, total + 8, 3, totalZ + 8);
  ctx.visual('road', 0, -0.02, 0, total, 0.04, totalZ, 0);

  const cells = [];
  for (let j = 0; j < blocksZ; j++) {
    for (let i = 0; i < blocksX; i++) {
      const bx0 = minX + streetWidth + i * (blockSize + streetWidth);
      const bz0 = minZ + streetWidth + j * (blockSize + streetWidth);
      cells.push({ i, j, x0: bx0, z0: bz0, x1: bx0 + blockSize, z1: bz0 + blockSize, type: 'buildings' });
    }
  }

  // one plaza, one car park, the rest built up
  const order = cells.map((c, k) => k);
  for (let k = order.length - 1; k > 0; k--) {
    const s = Math.floor(rng() * (k + 1));
    const t = order[k]; order[k] = order[s]; order[s] = t;
  }
  cells[order[0]].type = 'plaza';
  cells[order[1]].type = 'carpark';

  // road markings, one dashed centre line per street corridor
  for (let i = 0; i <= blocksX; i++) {
    const sx = minX + i * (blockSize + streetWidth) + streetWidth / 2;
    for (let z = minZ + 2; z < -minZ - 2; z += 6) ctx.visual('line', sx, 0.02, z + 1.5, 0.16, 0.03, 3, 0);
  }
  for (let j = 0; j <= blocksZ; j++) {
    const sz = minZ + j * (blockSize + streetWidth) + streetWidth / 2;
    for (let x = minX + 2; x < -minX - 2; x += 6) ctx.visual('line', x + 1.5, 0.02, sz, 3, 0.03, 0.16, 0);
  }

  const buildings = [];
  let buildingId = 0;

  for (const cell of cells) {
    const gid = `blk_${cell.i}_${cell.j}`;
    ctx.beginGroup(gid);
    // pavement ring + kerbs
    pavementRing(ctx, cell, pavement);

    const ix0 = cell.x0 + pavement, ix1 = cell.x1 - pavement;
    const iz0 = cell.z0 + pavement, iz1 = cell.z1 - pavement;

    if (cell.type === 'plaza') {
      buildPlaza(ctx, cell, ix0, iz0, ix1, iz1);
    } else if (cell.type === 'carpark') {
      buildCarPark(ctx, cell, ix0, iz0, ix1, iz1);
    } else {
      const innerD = iz1 - iz0;
      const alley = 4.6 + rng() * 1.8;
      let d0 = 10.5 + rng() * 3.2;
      let d1 = innerD - alley - d0;
      if (d1 < 9.8) { d1 = 9.8; d0 = innerD - alley - d1; }
      const rows = [
        { z0: iz0, z1: iz0 + d0, feSide: 1 },
        { z0: iz1 - d1, z1: iz1, feSide: -1 },
      ];
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        const d = row.z1 - row.z0;
        if (d < 9.4) continue;
        const w = ix1 - ix0;
        const cx = (ix0 + ix1) / 2, cz = (row.z0 + row.z1) / 2;
        const floors = rng() < 0.14 ? 1 : (cfg.minFloors + Math.floor(rng() * (cfg.maxFloors - cfg.minFloors + 1)));
        const spec = {
          id: buildingId++, cx, cz, w, d, floors,
          style: pick(rng, ['brick', 'plaster', 'concrete']),
          frontDir: rng() < 0.5 ? -1 : 1,
          backDoor: rng() < 0.6,
          feSide: floors >= 2 ? row.feSide : 0,
          feX: cx - w * 0.5 + 5.0 + rng() * Math.max(1, w * 0.35),
          shopGround: rng() < 0.55,
          shopSide: rng() < 0.5 ? -1 : 1,
          blockId: gid,
          isTarget: false,
          name: `${pick(rng, ['Kestrel', 'Ivory', 'Marlow', 'Dockside', 'Ferrow', 'Halden', 'Vestry', 'Coldharbour'])} ${pick(rng, ['House', 'Chambers', 'Works', 'Building', 'Court', 'Lofts'])}`,
        };
        const rec = buildBuilding(ctx, spec);
        rec.cell = gid;
        buildings.push(rec);

        // neon over the shopfront
        if (spec.shopGround && rng() < 0.7) {
          const nz = spec.shopSide > 0 ? spec.cz + d / 2 + 0.2 : spec.cz - d / 2 - 0.2;
          propNeonSign(ctx, cx + (rng() - 0.5) * w * 0.4, 3.6, nz,
            spec.shopSide > 0 ? 0 : Math.PI, pick(rng, [0xff4f8f, 0x53d6ff, 0xffb347, 0x8affa0]));
        }
      }
      // alley dressing
      const az = (iz0 + d0 + (iz1 - d1)) / 2;
      const n = 2 + Math.floor(rng() * 3);
      for (let k = 0; k < n; k++) {
        const px = ix0 + 2 + rng() * (ix1 - ix0 - 4);
        const r = rng();
        if (r < 0.4) propDumpster(ctx, px, 0.14, az + (rng() - 0.5) * 1.4, rng() < 0.5 ? 0 : Math.PI / 2, 'ground');
        else if (r < 0.7) propCrate(ctx, px, 0.14, az + (rng() - 0.5) * 1.6, rng() * 3, 'ground', 0.9);
        else spawnDynamicProp(ctx, pick(rng, ['crate', 'barrel', 'box']), px, 0.14, az + (rng() - 0.5) * 1.4, rng() * 6.28);
      }
    }

    // street furniture on this block's pavement
    dressPavement(ctx, cell, pavement);
  }

  return { bounds, cells, buildings, total, totalZ };
}

function pavementRing(ctx, cell, pw) {
  const h = 0.14;
  const { x0, x1, z0, z1 } = cell;
  ctx.visual('pavement', (x0 + x1) / 2, h / 2, z0 + pw / 2, x1 - x0, h, pw, 0);
  ctx.visual('pavement', (x0 + x1) / 2, h / 2, z1 - pw / 2, x1 - x0, h, pw, 0);
  ctx.visual('pavement', x0 + pw / 2, h / 2, (z0 + z1) / 2, pw, h, z1 - z0 - pw * 2, 0);
  ctx.visual('pavement', x1 - pw / 2, h / 2, (z0 + z1) / 2, pw, h, z1 - z0 - pw * 2, 0);
  ctx.collider((x0 + x1) / 2, h / 2, z0 + pw / 2, x1 - x0, h, pw, 0);
  ctx.collider((x0 + x1) / 2, h / 2, z1 - pw / 2, x1 - x0, h, pw, 0);
  ctx.collider(x0 + pw / 2, h / 2, (z0 + z1) / 2, pw, h, z1 - z0 - pw * 2, 0);
  ctx.collider(x1 - pw / 2, h / 2, (z0 + z1) / 2, pw, h, z1 - z0 - pw * 2, 0);
  // kerbs
  ctx.visual('kerb', (x0 + x1) / 2, 0.09, z0 - 0.07, x1 - x0 + 0.3, 0.18, 0.14, 0);
  ctx.visual('kerb', (x0 + x1) / 2, 0.09, z1 + 0.07, x1 - x0 + 0.3, 0.18, 0.14, 0);
  ctx.visual('kerb', x0 - 0.07, 0.09, (z0 + z1) / 2, 0.14, 0.18, z1 - z0 + 0.3, 0);
  ctx.visual('kerb', x1 + 0.07, 0.09, (z0 + z1) / 2, 0.14, 0.18, z1 - z0 + 0.3, 0);
}

function dressPavement(ctx, cell, pw) {
  const rng = ctx.rng;
  const { x0, x1, z0, z1 } = cell;
  const y = 0.14;
  // furniture hugs the kerb, never the middle of the pavement — the lane along each
  // building facade has to stay walkable or entrances get sealed off.
  const k = 0.55;
  const edges = [
    { fixed: z0 + k, along: 'x', a: x0 + 3, b: x1 - 3, dir: -1 },
    { fixed: z1 - k, along: 'x', a: x0 + 3, b: x1 - 3, dir: 1 },
    { fixed: x0 + k, along: 'z', a: z0 + 3, b: z1 - 3, dir: -1 },
    { fixed: x1 - k, along: 'z', a: z0 + 3, b: z1 - 3, dir: 1 },
  ];
  for (const e of edges) {
    const span = e.b - e.a;
    const lamps = Math.max(2, Math.round(span / 15));
    for (let i = 0; i < lamps; i++) {
      const t = e.a + span * ((i + 0.5) / lamps);
      const px = e.along === 'x' ? t : e.fixed;
      const pz = e.along === 'x' ? e.fixed : t;
      propStreetLamp(ctx, px, y, pz, e.dir, 'ground');
    }
    const extras = 2 + Math.floor(rng() * 3);
    for (let i = 0; i < extras; i++) {
      const t = e.a + rng() * span;
      const px = e.along === 'x' ? t : e.fixed;
      const pz = e.along === 'x' ? e.fixed : t;
      const r = rng();
      const rot = e.along === 'x' ? 0 : Math.PI / 2;
      if (r < 0.3) propBin(ctx, px, y, pz, rot, 'ground');
      else if (r < 0.55) propBench(ctx, px, y, pz, rot, 'ground');
      else if (r < 0.72) propHydrant(ctx, px, y, pz, 'ground');
      else if (r < 0.86) propBollard(ctx, px, y, pz, 'ground');
      else propPlanter(ctx, px, y, pz, rot, 'ground');
    }
  }
  // parked cars along the kerb
  const cars = 1 + Math.floor(rng() * 3);
  for (let i = 0; i < cars; i++) {
    const side = Math.floor(rng() * 4);
    const t = rng();
    let px, pz, rot;
    if (side === 0) { px = x0 + 5 + t * (x1 - x0 - 10); pz = z0 - 2.4; rot = Math.PI / 2; }
    else if (side === 1) { px = x0 + 5 + t * (x1 - x0 - 10); pz = z1 + 2.4; rot = Math.PI / 2; }
    else if (side === 2) { px = x0 - 2.4; pz = z0 + 5 + t * (z1 - z0 - 10); rot = 0; }
    else { px = x1 + 2.4; pz = z0 + 5 + t * (z1 - z0 - 10); rot = 0; }
    propCar(ctx, px, 0.02, pz, rot, 'ground', pick(rng, ['carA', 'carB', 'carC']));
  }
}

function buildPlaza(ctx, cell, x0, z0, x1, z1) {
  const rng = ctx.rng;
  ctx.visual('stone', (x0 + x1) / 2, 0.08, (z0 + z1) / 2, x1 - x0, 0.16, z1 - z0, 0);
  ctx.collider((x0 + x1) / 2, 0.08, (z0 + z1) / 2, x1 - x0, 0.16, z1 - z0, 0);
  const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
  // centrepiece
  ctx.solid('stone', cx, 0.5, cz, 5.2, 0.85, 5.2, 0, 'ground');
  ctx.solid('stone', cx, 1.6, cz, 1.6, 1.6, 1.6, Math.PI * 0.25, 'ground');
  ctx.light(cx, 3.0, cz, 0x9ec8ff, 1.3, 12, 'street');
  const n = 6 + Math.floor(rng() * 5);
  for (let i = 0; i < n; i++) {
    const ang = (i / n) * Math.PI * 2 + rng() * 0.4;
    const rad = 8 + rng() * 6;
    const px = cx + Math.cos(ang) * rad, pz = cz + Math.sin(ang) * rad;
    const r = rng();
    if (r < 0.35) propTree(ctx, px, 0.16, pz, 'ground');
    else if (r < 0.62) propBench(ctx, px, 0.16, pz, ang, 'ground');
    else if (r < 0.85) propPlanter(ctx, px, 0.16, pz, ang, 'ground');
    else propBin(ctx, px, 0.16, pz, ang, 'ground');
  }
  for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
    propStreetLamp(ctx, cx + sx * 11, 0.16, cz + sz * 11, sx, 'ground', 0xdff0ff);
  }
}

function buildCarPark(ctx, cell, x0, z0, x1, z1) {
  const rng = ctx.rng;
  ctx.visual('road', (x0 + x1) / 2, 0.08, (z0 + z1) / 2, x1 - x0, 0.16, z1 - z0, 0);
  ctx.collider((x0 + x1) / 2, 0.08, (z0 + z1) / 2, x1 - x0, 0.16, z1 - z0, 0);
  // bays
  const bayW = 2.6, rows = 2;
  const nBays = Math.floor((x1 - x0 - 2) / bayW);
  for (let r = 0; r < rows; r++) {
    const bz = z0 + 3 + r * ((z1 - z0 - 6) || 1);
    for (let i = 0; i <= nBays; i++) {
      const bx = x0 + 1 + i * bayW;
      ctx.visual('line', bx, 0.17, bz + 2.5, 0.12, 0.02, 5, 0);
    }
    ctx.visual('line', (x0 + x1) / 2, 0.17, bz + 5, x1 - x0 - 2, 0.02, 0.12, 0);
    for (let i = 0; i < nBays; i++) {
      if (rng() < 0.45) {
        propCar(ctx, x0 + 1 + (i + 0.5) * bayW, 0.16, bz + 2.5, Math.PI / 2, 'ground', pick(rng, ['carA', 'carB', 'carC']));
      }
    }
  }
  // perimeter fence with a gap
  const gap = x0 + 6 + rng() * (x1 - x0 - 12);
  propFence(ctx, (x0 + gap - 4) / 2, 0.16, z0, Math.max(1, gap - 4 - x0), 0, 'ground');
  propFence(ctx, (gap + 4 + x1) / 2, 0.16, z0, Math.max(1, x1 - gap - 4), 0, 'ground');
  propFence(ctx, (x0 + x1) / 2, 0.16, z1, x1 - x0, 0, 'ground');
  for (const [sx, sz] of [[-1, -1], [1, 1]]) {
    propStreetLamp(ctx, (x0 + x1) / 2 + sx * (x1 - x0) * 0.3, 0.16, (z0 + z1) / 2 + sz * (z1 - z0) * 0.3, sx, 'ground', 0xc8d8ff);
  }
  const junk = 2 + Math.floor(rng() * 3);
  for (let i = 0; i < junk; i++) {
    propBarrier(ctx, x0 + 2 + rng() * (x1 - x0 - 4), 0.16, z0 + 2 + rng() * (z1 - z0 - 4), rng() * 3, 'ground');
  }
}

// ── cover + spawn analysis ───────────────────────────────────────────────────
function buildLightIndex(lights) {
  const cell = 10;
  const map = new Map();
  for (let i = 0; i < lights.length; i++) {
    const L = lights[i];
    const r = L.radius;
    const gx0 = Math.floor((L.position.x - r) / cell), gx1 = Math.floor((L.position.x + r) / cell);
    const gz0 = Math.floor((L.position.z - r) / cell), gz1 = Math.floor((L.position.z + r) / cell);
    for (let gz = gz0; gz <= gz1; gz++) {
      for (let gx = gx0; gx <= gx1; gx++) {
        const k = gx + ',' + gz;
        let a = map.get(k);
        if (!a) { a = []; map.set(k, a); }
        a.push(i);
      }
    }
  }
  return {
    exposure(x, y, z) {
      const a = map.get(Math.floor(x / cell) + ',' + Math.floor(z / cell));
      if (!a) return 0;
      let best = 0;
      for (const i of a) {
        const L = lights[i];
        const dx = L.position.x - x, dy = L.position.y - y, dz = L.position.z - z;
        const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (dist >= L.radius) continue;
        const e = (1 - dist / L.radius) * Math.min(1.4, L.intensity) / 1.4;
        if (e > best) best = e;
      }
      return best;
    },
  };
}

// A cover point is a walkable cell that has something solid beside it and is not standing in a
// pool of light. The normal points away from whatever it is hiding behind.
function computeCover(ctx, lights, limit = 500) {
  const g = ctx.graph;
  const index = buildLightIndex(lights);
  const layers = [...g.layers.values()];
  const outdoor = layers.filter((l) => l.kind === 'ground');
  const indoor = layers.filter((l) => l.kind !== 'ground');
  // outdoor shadow matters most for stealth, so it gets the bigger share of the budget
  const quota = new Map();
  const outBudget = Math.round(limit * 0.45);
  for (const l of outdoor) quota.set(l, Math.round(outBudget / Math.max(1, outdoor.length)));
  for (const l of indoor) quota.set(l, Math.max(3, Math.round((limit - outBudget) / Math.max(1, indoor.length))));

  const out = [];
  for (const layer of layers) {
    const found = [];
    for (let gz = 1; gz < layer.rows - 1; gz++) {
      for (let gx = 1; gx < layer.cols - 1; gx++) {
        const i = gz * layer.cols + gx;
        if (layer.blocked[i]) continue;
        let nx = 0, nz = 0, walls = 0;
        if (layer.blocked[i - 1]) { nx += 1; walls++; }
        if (layer.blocked[i + 1]) { nx -= 1; walls++; }
        if (layer.blocked[i - layer.cols]) { nz += 1; walls++; }
        if (layer.blocked[i + layer.cols]) { nz -= 1; walls++; }
        if (!walls || walls > 3) continue;
        const x = layer.cx(gx), z = layer.cz(gz), y = layer.y;
        const exposure = index.exposure(x, y + 1.5, z);
        if (exposure > 0.45) continue;
        const len = Math.hypot(nx, nz) || 1;
        found.push({
          position: new THREE.Vector3(x, y, z),
          normal: new THREE.Vector3(nx / len, 0, nz / len),
          exposure: +exposure.toFixed(3),
          layer: layer.id,
          indoor: layer.kind !== 'ground',
        });
      }
    }
    const want = quota.get(layer) || 4;
    if (found.length <= want) { out.push(...found); continue; }
    const step = found.length / want;
    for (let k = 0; k < want; k++) out.push(found[Math.floor(k * step)]);
  }
  return out;
}

function pickSpawns(ctx, layout, lights, rng) {
  const g = ctx.graph;
  const ground = g.layer('ground');
  const index = buildLightIndex(lights);
  const player = [];
  const bounds = layout.bounds;
  const edge = 6;
  const candidates = [
    { x: bounds.min.x + edge, z: bounds.min.z + edge },
    { x: bounds.max.x - edge, z: bounds.min.z + edge },
    { x: bounds.min.x + edge, z: bounds.max.z - edge },
    { x: bounds.max.x - edge, z: bounds.max.z - edge },
    { x: 0, z: bounds.min.z + edge },
    { x: 0, z: bounds.max.z - edge },
  ];
  for (const c of candidates) {
    const n = g.nearestInLayer('ground', c.x, c.z, 8);
    if (n < 0) continue;
    player.push(new THREE.Vector3(g.nx[n], 0.1, g.nz[n]));
  }

  // guards: outdoors at street junctions, indoors in corridors
  const guards = [];
  const civilians = [];
  const streetPts = [];
  for (let gz = 2; gz < ground.rows - 2; gz += 7) {
    for (let gx = 2; gx < ground.cols - 2; gx += 7) {
      const i = gz * ground.cols + gx;
      if (ground.blocked[i]) continue;
      streetPts.push(new THREE.Vector3(ground.cx(gx), 0.1, ground.cz(gz)));
    }
  }
  for (let k = streetPts.length - 1; k > 0; k--) {
    const s = Math.floor(rng() * (k + 1));
    const t = streetPts[k]; streetPts[k] = streetPts[s]; streetPts[s] = t;
  }
  for (const p of streetPts) {
    if (guards.length >= 8) break;
    if (index.exposure(p.x, 1.6, p.z) < 0.75) guards.push(p);
  }
  for (const p of streetPts.slice(guards.length, guards.length + 10)) civilians.push(p);

  return { player, guards, civilians, target: [] };
}

// ── target selection with a real two-route proof ────────────────────────────
function chooseTarget(ctx, buildings, spawnPoint, rng) {
  const g = ctx.graph;
  const order = buildings
    .map((b, i) => ({ b, i, k: rng() }))
    .sort((a, c) => (c.b.floors - a.b.floors) || (a.k - c.k))
    .map((o) => o.b);

  let fallback = null;
  for (const b of order) {
    if (b.floors < 2) continue;
    const rooms = b.rooms
      .filter((r) => r.type !== 'hallway' && r.floor >= 1)
      .sort((p, q) => (q.floor - p.floor) || 0);
    for (const room of rooms) {
      const probe = { x: room.center.x, y: room.floor * B.FH + 0.2, z: room.center.z };
      const routes = g.distinctRoutes(spawnPoint, probe, 2);
      if (routes.length >= 2) {
        return { building: b, room, routes, ok: true };
      }
      if (!fallback && routes.length === 1) fallback = { building: b, room, routes, ok: false };
    }
  }
  return fallback;
}

// ── public API ───────────────────────────────────────────────────────────────
export function generateCity(seed = 'nightfall', opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  let attempt = 0;
  let result = null;
  let usedSeed = seed;

  while (attempt < 3 && !result) {
    usedSeed = attempt === 0 ? seed : `${seed}#${attempt}`;
    const ctx = new BuildCtx(usedSeed, cfg);
    const layout = layoutDistrict(ctx, cfg);
    const meshCount = ctx.flushGeometry();
    const bodyCount = ctx.flushColliders();
    const { doors, windows } = ctx.flushBreakables();

    // link the deferred references back into the building records
    for (const b of layout.buildings) {
      b.doors = b.doors.map((s) => s && s.breakable).filter(Boolean);
      b.windows = b.windows.map((s) => s && s.breakable).filter(Boolean);
      b.entrances = b.entrances.map((e) => ({
        position: e.position,
        doorId: e.doorRef ? e.doorRef.id : null,
        door: e.doorRef ? e.doorRef.breakable : null,
      }));
      if (b.roofDoor) b.roofDoor = b.roofDoor.breakable || null;
      for (const r of b.rooms) r.door = r.doorRef ? r.doorRef.breakable : null;
    }

    const portalCount = ctx.buildNav();
    const spawns = pickSpawns(ctx, layout, ctx.lights, ctx.rng);
    if (!spawns.player.length) { destroyCtx(ctx); attempt++; continue; }

    const target = chooseTarget(ctx, layout.buildings, spawns.player[0], ctx.rng);
    if (!target || !target.ok) {
      if (attempt < 2) { destroyCtx(ctx); attempt++; continue; }
      if (!target) { destroyCtx(ctx); attempt++; continue; }
    }

    target.building.isTarget = true;
    spawns.target = [target.room.center.clone()];
    // put a couple of guards inside the target building
    const guardRooms = target.building.rooms.filter((r) => r.type === 'hallway');
    for (const gr of guardRooms.slice(0, 3)) {
      spawns.guards.push(new THREE.Vector3(gr.center.x, gr.floor * B.FH + 0.1, gr.center.z));
    }
    const civRooms = target.building.rooms.filter((r) => r.type !== 'hallway' && r.id !== target.room.id);
    for (const cr of civRooms.slice(0, 4)) {
      spawns.civilians.push(new THREE.Vector3(cr.center.x, cr.floor * B.FH + 0.1, cr.center.z));
    }

    const cover = computeCover(ctx, ctx.lights);
    const t1 = (typeof performance !== 'undefined' ? performance.now() : Date.now());
    const rngName = makeRng(usedSeed + ':name');
    const graph = ctx.graph;

    const city = {
      seed,
      resolvedSeed: usedSeed,
      name: DISTRICT_NAMES[Math.floor(rngName() * DISTRICT_NAMES.length)],
      bounds: layout.bounds,
      buildings: layout.buildings.map(publicBuilding),
      doors,
      windows,
      lights: ctx.lights,
      spawns,
      navGraph: graph,
      cover,
      // extras (additive; the frozen fields above are untouched)
      target: {
        buildingId: target.building.id,
        roomId: target.room.id,
        room: target.room,
        position: target.room.center.clone(),
        routes: target.routes.length,
        routeLengths: target.routes.map((r) => r.nodes.length),
        verified: !!target.ok,
      },
      nav: graph,
      findPath: (from, to, o) => graph.findPath(from, to, o),
      update: (dt) => updateBreakables(dt),
      stats: {
        genMs: +(t1 - t0).toFixed(1),
        meshes: meshCount,
        staticBodies: bodyCount,
        colliders: ctx.colliderCount,
        boxes: ctx.boxCount,
        drawCalls: meshCount + doors.length + windows.length + ctx.trackedEntities.filter((e) => e.object3d && e.object3d.isMesh).length,
        entities: ctx.trackedEntities.length + doors.length + windows.length,
        doors: doors.length,
        windows: windows.length,
        lights: ctx.lights.length,
        cover: cover.length,
        navNodes: graph.stats.nodes,
        navEdges: graph.stats.edges,
        navPortals: portalCount,
        navLayers: graph.stats.layers,
        buildings: layout.buildings.length,
        rooms: layout.buildings.reduce((s, b) => s + b.rooms.length, 0),
        attempts: attempt + 1,
      },
      _ctx: ctx,
      _internalBuildings: layout.buildings,
      disposed: false,
    };
    result = city;
  }

  if (!result) throw new Error('generateCity: could not produce a valid district for seed ' + seed);
  return result;
}

function publicBuilding(b) {
  return {
    id: b.id,
    name: b.name,
    position: b.position,
    size: b.size,
    floors: b.floors,
    rooms: b.rooms,
    entrances: b.entrances,
    doors: b.doors,
    windows: b.windows,
    stairs: b.stairs,
    fireEscape: b.fireEscape,
    roofY: b.roofY,
    roofDoor: b.roofDoor || null,
    footprint: b.footprint,
    layers: b.layers,
    roofLayer: b.roofLayer,
    isTarget: b.isTarget,
  };
}

function destroyCtx(ctx) {
  disposeBreakables(ctx.doorSpecs.map((s) => s.breakable).concat(ctx.windowSpecs.map((s) => s.breakable)).filter(Boolean));
  clearShards(ctx.token);
  for (const e of ctx.trackedEntities) if (e && !e.removed) Game.remove(e);
  ctx.trackedEntities.length = 0;
  for (const m of ctx.meshes) { m.parent?.remove(m); }
  for (const g of ctx.geometries) g.dispose();
  ctx.meshes.length = 0; ctx.geometries.length = 0;
  ctx.disposeMaterials();
  ctx.graph.dispose();
}

export function disposeCity(city) {
  if (!city || city.disposed) return;
  city.disposed = true;
  const ctx = city._ctx;

  disposeBreakables([...(city.doors || []), ...(city.windows || [])]);
  clearShards(ctx ? ctx.token : undefined);

  if (ctx) {
    for (const e of ctx.trackedEntities) if (e && !e.removed) Game.remove(e);
    ctx.trackedEntities.length = 0;
    for (const m of ctx.meshes) { m.parent?.remove(m); m.geometry = null; }
    for (const g of ctx.geometries) g.dispose();
    ctx.meshes.length = 0;
    ctx.geometries.length = 0;
    ctx.disposeMaterials();
    ctx.doorSpecs.length = 0;
    ctx.windowSpecs.length = 0;
    ctx.navLinks.length = 0;
    ctx.freeNodes.length = 0;
    ctx.freeNodeIds.clear();
  }

  // belt and braces: anything still carrying *this* city's token goes
  if (ctx) {
    for (const e of [...entities.values()]) {
      if (e.userData && e.userData.cityToken === ctx.token && !e.removed) Game.remove(e);
    }
  }

  city.navGraph?.dispose?.();
  if (setActiveNav && city.navGraph) setActiveNav(null);
  city.buildings = [];
  city.doors = [];
  city.windows = [];
  city.lights = [];
  city.cover = [];
  city._ctx = null;
  city._internalBuildings = null;
}

export { navFindPath as findPath };
export default { generateCity, disposeCity, updateBreakables };
