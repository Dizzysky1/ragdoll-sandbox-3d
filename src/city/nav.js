// Navigation graph for the NIGHTFALL city district.
//
// The district is navigated as a set of *layers*: one big ground layer covering the streets,
// pavements, plazas and alleys; one layer per building floor; one layer per rooftop. Each layer
// is a uniform occupancy grid (blocked / free). Free cells become nodes, orthogonally and
// diagonally connected inside their own layer.
//
// Layers are stitched together by explicit *portal* links — doorways, windows, stair flights and
// fire escapes — so an agent can path from a street corner, through a front door, along a
// corridor, up a stairwell and out onto a roof in a single query.
//
// Everything here is pure data + integer maths: no physics, no THREE scene access, so it is cheap
// to build and safe to run headless.

import * as THREE from 'three';

// ── binary heap keyed on f-score ─────────────────────────────────────────────
class MinHeap {
  constructor() { this.ids = []; this.keys = []; }
  get size() { return this.ids.length; }
  clear() { this.ids.length = 0; this.keys.length = 0; }
  push(id, key) {
    const ids = this.ids, keys = this.keys;
    let i = ids.length;
    ids.push(id); keys.push(key);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= keys[i]) break;
      const ti = ids[p]; ids[p] = ids[i]; ids[i] = ti;
      const tk = keys[p]; keys[p] = keys[i]; keys[i] = tk;
      i = p;
    }
  }
  pop() {
    const ids = this.ids, keys = this.keys;
    const top = ids[0];
    const lastId = ids.pop(), lastKey = keys.pop();
    if (ids.length) {
      ids[0] = lastId; keys[0] = lastKey;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < keys.length && keys[l] < keys[m]) m = l;
        if (r < keys.length && keys[r] < keys[m]) m = r;
        if (m === i) break;
        const ti = ids[m]; ids[m] = ids[i]; ids[i] = ti;
        const tk = keys[m]; keys[m] = keys[i]; keys[i] = tk;
        i = m;
      }
    }
    return top;
  }
}

// Layer/node tags are plain strings: 'street' | 'indoor' | 'roof' | 'stair' | 'fireEscape'.

// A grid layer. `blocked` is 1 = solid, 0 = walkable.
class NavLayer {
  constructor(id, opts) {
    this.id = id;
    this.kind = opts.kind || 'floor';        // 'ground' | 'floor' | 'roof'
    this.y = opts.y || 0;                    // walking surface height
    this.cell = opts.cell || 1;
    this.x0 = opts.x0; this.z0 = opts.z0;
    this.cols = Math.max(1, Math.ceil(opts.cols));
    this.rows = Math.max(1, Math.ceil(opts.rows));
    this.tag = opts.tag || 0;
    this.owner = opts.owner ?? null;         // building id, or null outdoors
    this.floor = opts.floor ?? -1;
    this.blocked = new Uint8Array(this.cols * this.rows);
    this.locked = new Uint8Array(this.cols * this.rows);  // 1 = never auto-freed (kept solid)
    this.nodeAt = new Int32Array(this.cols * this.rows).fill(-1);
  }
  gx(x) { return Math.floor((x - this.x0) / this.cell); }
  gz(z) { return Math.floor((z - this.z0) / this.cell); }
  cx(gx) { return this.x0 + (gx + 0.5) * this.cell; }
  cz(gz) { return this.z0 + (gz + 0.5) * this.cell; }
  inside(gx, gz) { return gx >= 0 && gz >= 0 && gx < this.cols && gz < this.rows; }

  // rect in world space; pad expands it (use for wall thickness / clearance)
  rect(x0, z0, x1, z1, fn, pad = 0) {
    const a = Math.min(x0, x1) - pad, b = Math.min(z0, z1) - pad;
    const c = Math.max(x0, x1) + pad, d = Math.max(z0, z1) + pad;
    let gxa = this.gx(a), gza = this.gz(b), gxb = this.gx(c - 1e-6), gzb = this.gz(d - 1e-6);
    gxa = Math.max(0, gxa); gza = Math.max(0, gza);
    gxb = Math.min(this.cols - 1, gxb); gzb = Math.min(this.rows - 1, gzb);
    for (let gz = gza; gz <= gzb; gz++) {
      const row = gz * this.cols;
      for (let gx = gxa; gx <= gxb; gx++) fn(row + gx, gx, gz);
    }
  }
  block(x0, z0, x1, z1, pad = 0) { this.rect(x0, z0, x1, z1, (i) => { this.blocked[i] = 1; }, pad); }
  blockHard(x0, z0, x1, z1, pad = 0) {
    this.rect(x0, z0, x1, z1, (i) => { this.blocked[i] = 1; this.locked[i] = 1; }, pad);
  }
  free(x0, z0, x1, z1, pad = 0) {
    this.rect(x0, z0, x1, z1, (i) => { if (!this.locked[i]) this.blocked[i] = 0; }, pad);
  }
  blockAll() { this.blocked.fill(1); }
}

export class NavGraph {
  constructor() {
    this.layers = new Map();
    this.nx = []; this.ny = []; this.nz = [];
    this.ntag = []; this.nlayer = []; this.nportal = [];
    this._edges = [];            // [a, b, cost, portalIdx]
    this.portals = [];           // {id, kind, a, b, locked, breakableId, buildingId}
    this.adjStart = null;
    this.adjNode = null;
    this.adjCost = null;
    this.adjPortal = null;
    this.finalized = false;
    this._hash = new Map();      // spatial hash for nearest()
    this._hashCell = 4;
    this._g = null; this._came = null; this._cameEdge = null; this._stamp = null; this._gen = 0;
    this._heap = new MinHeap();
    this.bannedPortals = null;   // Set of portal ids temporarily unusable
    this.stats = { nodes: 0, edges: 0, portals: 0, layers: 0 };
  }

  addLayer(id, opts) {
    const l = new NavLayer(id, opts);
    this.layers.set(id, l);
    return l;
  }
  layer(id) { return this.layers.get(id); }

  addNode(x, y, z, layerId, tag = 0) {
    const i = this.nx.length;
    this.nx.push(x); this.ny.push(y); this.nz.push(z);
    this.ntag.push(tag); this.nlayer.push(layerId); this.nportal.push(-1);
    return i;
  }

  // Turn every free cell of a layer into a node and connect it to its neighbours.
  buildLayerNodes(layer) {
    const { cols, rows, blocked, nodeAt } = layer;
    for (let gz = 0; gz < rows; gz++) {
      for (let gx = 0; gx < cols; gx++) {
        const i = gz * cols + gx;
        if (blocked[i]) continue;
        nodeAt[i] = this.addNode(layer.cx(gx), layer.y, layer.cz(gz), layer.id, layer.tag);
      }
    }
    const diag = layer.cell * Math.SQRT2;
    for (let gz = 0; gz < rows; gz++) {
      for (let gx = 0; gx < cols; gx++) {
        const i = gz * cols + gx;
        const a = nodeAt[i];
        if (a < 0) continue;
        // +X and +Z orthogonals
        if (gx + 1 < cols) { const b = nodeAt[i + 1]; if (b >= 0) this.link(a, b, layer.cell); }
        if (gz + 1 < rows) { const b = nodeAt[i + cols]; if (b >= 0) this.link(a, b, layer.cell); }
        // diagonals, only when both orthogonal neighbours are open (no corner cutting)
        if (gx + 1 < cols && gz + 1 < rows) {
          const b = nodeAt[i + cols + 1];
          if (b >= 0 && nodeAt[i + 1] >= 0 && nodeAt[i + cols] >= 0) this.link(a, b, diag);
        }
        if (gx > 0 && gz + 1 < rows) {
          const b = nodeAt[i + cols - 1];
          if (b >= 0 && nodeAt[i - 1] >= 0 && nodeAt[i + cols] >= 0) this.link(a, b, diag);
        }
      }
    }
  }

  nodeAtWorld(layerId, x, z) {
    const l = this.layers.get(layerId);
    if (!l) return -1;
    const gx = l.gx(x), gz = l.gz(z);
    if (!l.inside(gx, gz)) return -1;
    return l.nodeAt[gz * l.cols + gx];
  }

  // nearest free node in a layer to (x,z), searching outward in rings
  nearestInLayer(layerId, x, z, maxRing = 6) {
    const l = this.layers.get(layerId);
    if (!l) return -1;
    const cgx = l.gx(x), cgz = l.gz(z);
    for (let r = 0; r <= maxRing; r++) {
      let best = -1, bestD = Infinity;
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          if (r > 0 && Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
          const gx = cgx + dx, gz = cgz + dz;
          if (!l.inside(gx, gz)) continue;
          const n = l.nodeAt[gz * l.cols + gx];
          if (n < 0) continue;
          const d = (this.nx[n] - x) ** 2 + (this.nz[n] - z) ** 2;
          if (d < bestD) { bestD = d; best = n; }
        }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  link(a, b, cost, portal = -1) {
    if (a < 0 || b < 0 || a === b) return;
    this._edges.push(a, b, cost, portal);
  }

  // A portal is a link that crosses layers (door / window / stair / fire escape).
  addPortal(a, b, opts = {}) {
    if (a < 0 || b < 0) return -1;
    const id = this.portals.length;
    const p = {
      id, kind: opts.kind || 'door', a, b,
      locked: !!opts.locked, breakable: opts.breakable || null,
      buildingId: opts.buildingId ?? null, entry: !!opts.entry,
    };
    this.portals.push(p);
    const dx = this.nx[a] - this.nx[b], dy = this.ny[a] - this.ny[b], dz = this.nz[a] - this.nz[b];
    const base = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1;
    const cost = base + (opts.extraCost ?? (p.locked ? 6 : 0.5));
    this.link(a, b, cost, id);
    this.nportal[a] = id; this.nportal[b] = id;
    return id;
  }

  finalize() {
    const n = this.nx.length;
    const e = this._edges;
    const m = e.length / 4;
    const deg = new Uint32Array(n + 1);
    for (let i = 0; i < m; i++) { deg[e[i * 4]]++; deg[e[i * 4 + 1]]++; }
    const start = new Uint32Array(n + 1);
    let acc = 0;
    for (let i = 0; i < n; i++) { start[i] = acc; acc += deg[i]; }
    start[n] = acc;
    const cursor = start.slice();
    const adjNode = new Int32Array(acc);
    const adjCost = new Float32Array(acc);
    const adjPortal = new Int32Array(acc).fill(-1);
    for (let i = 0; i < m; i++) {
      const a = e[i * 4], b = e[i * 4 + 1], c = e[i * 4 + 2], p = e[i * 4 + 3];
      let k = cursor[a]++; adjNode[k] = b; adjCost[k] = c; adjPortal[k] = p;
      k = cursor[b]++; adjNode[k] = a; adjCost[k] = c; adjPortal[k] = p;
    }
    this.adjStart = start; this.adjNode = adjNode; this.adjCost = adjCost; this.adjPortal = adjPortal;
    this._g = new Float64Array(n);
    this._came = new Int32Array(n);
    this._cameEdge = new Int32Array(n);
    this._stamp = new Int32Array(n);
    this._edges = e;   // kept for debugging / rebuilds
    this.finalized = true;

    // spatial hash for nearest()
    this._hash.clear();
    const cs = this._hashCell;
    for (let i = 0; i < n; i++) {
      const key = `${Math.floor(this.nx[i] / cs)},${Math.floor(this.ny[i] / cs)},${Math.floor(this.nz[i] / cs)}`;
      let arr = this._hash.get(key);
      if (!arr) { arr = []; this._hash.set(key, arr); }
      arr.push(i);
    }
    this.stats = { nodes: n, edges: m, portals: this.portals.length, layers: this.layers.size };
    return this;
  }

  // Closest node to an arbitrary world point.
  nearest(pos, maxDist = 12) {
    const x = pos.x ?? pos[0], y = pos.y ?? pos[1], z = pos.z ?? pos[2];
    const cs = this._hashCell;
    const bx = Math.floor(x / cs), by = Math.floor(y / cs), bz = Math.floor(z / cs);
    let best = -1, bestD = maxDist * maxDist;
    const rings = Math.max(1, Math.ceil(maxDist / cs));
    for (let r = 0; r <= rings; r++) {
      for (let dy = -r; dy <= r; dy++) for (let dz = -r; dz <= r; dz++) for (let dx = -r; dx <= r; dx++) {
        if (r > 0 && Math.abs(dx) !== r && Math.abs(dy) !== r && Math.abs(dz) !== r) continue;
        const arr = this._hash.get(`${bx + dx},${by + dy},${bz + dz}`);
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const n = arr[i];
          // vertical mismatch is penalised hard so a street point never snaps to a 3rd floor
          const ddy = (this.ny[n] - y) * 3;
          const d = (this.nx[n] - x) ** 2 + ddy * ddy + (this.nz[n] - z) ** 2;
          if (d < bestD) { bestD = d; best = n; }
        }
      }
      if (best >= 0 && r >= 1) break;
    }
    return best;
  }

  _h(a, b) {
    const dx = this.nx[a] - this.nx[b], dy = this.ny[a] - this.ny[b], dz = this.nz[a] - this.nz[b];
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  // Core A*. Returns an array of node indices, or null.
  searchNodes(startNode, goalNode, opts = {}) {
    if (!this.finalized) this.finalize();
    if (startNode < 0 || goalNode < 0) return null;
    if (startNode === goalNode) return [startNode];
    const banned = opts.banPortals || this.bannedPortals;
    const avoidLocked = !!opts.avoidLocked;
    const gen = ++this._gen;
    const g = this._g, came = this._came, cameEdge = this._cameEdge, stamp = this._stamp;
    const heap = this._heap; heap.clear();
    g[startNode] = 0; came[startNode] = -1; cameEdge[startNode] = -1; stamp[startNode] = gen;
    heap.push(startNode, this._h(startNode, goalNode));
    const closed = new Set();
    let expansions = 0;
    const maxExp = opts.maxExpansions || 250000;
    while (heap.size) {
      const cur = heap.pop();
      if (closed.has(cur)) continue;
      closed.add(cur);
      if (cur === goalNode) break;
      if (++expansions > maxExp) return null;
      const s = this.adjStart[cur], e = this.adjStart[cur + 1];
      for (let k = s; k < e; k++) {
        const nb = this.adjNode[k];
        if (closed.has(nb)) continue;
        const pid = this.adjPortal[k];
        if (pid >= 0) {
          if (banned && banned.has(pid)) continue;
          if (avoidLocked && this.portals[pid].locked && !this.portals[pid].breakable?.broken) continue;
        }
        const ng = g[cur] + this.adjCost[k];
        if (stamp[nb] === gen && ng >= g[nb]) continue;
        stamp[nb] = gen; g[nb] = ng; came[nb] = cur; cameEdge[nb] = pid;
        heap.push(nb, ng + this._h(nb, goalNode));
      }
    }
    if (stamp[goalNode] !== gen) return null;
    const out = [];
    let c = goalNode;
    while (c !== -1) { out.push(c); c = came[c]; }
    out.reverse();
    return out;
  }

  // Public path query. from/to are anything with {x,y,z}. Returns THREE.Vector3[] or null.
  findPath(from, to, opts = {}) {
    const a = this.nearest(from, opts.snapDist || 14);
    const b = this.nearest(to, opts.snapDist || 14);
    const nodes = this.searchNodes(a, b, opts);
    if (!nodes) return null;
    const pts = [];
    for (const n of nodes) pts.push(new THREE.Vector3(this.nx[n], this.ny[n], this.nz[n]));
    // drop collinear interior points so the AI gets long straight legs
    const simplified = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const p = simplified[simplified.length - 1], c = pts[i], q = pts[i + 1];
      const ax = c.x - p.x, ay = c.y - p.y, az = c.z - p.z;
      const bx = q.x - c.x, by = q.y - c.y, bz = q.z - c.z;
      const la = Math.hypot(ax, ay, az), lb = Math.hypot(bx, by, bz);
      if (la < 1e-6 || lb < 1e-6) continue;
      const dot = (ax * bx + ay * by + az * bz) / (la * lb);
      if (dot < 0.999) simplified.push(c);
    }
    if (pts.length > 1) simplified.push(pts[pts.length - 1]);
    const tv = new THREE.Vector3(to.x, to.y ?? simplified[simplified.length - 1].y, to.z);
    if (simplified[simplified.length - 1].distanceTo(tv) > 0.35) simplified.push(tv);
    return simplified;
  }

  // Which portals does the shortest route use? Used by the two-route validator.
  routePortals(from, to, opts = {}) {
    const a = typeof from === 'number' ? from : this.nearest(from, 14);
    const b = typeof to === 'number' ? to : this.nearest(to, 14);
    const nodes = this.searchNodes(a, b, opts);
    if (!nodes) return null;
    const used = [];
    for (let i = 1; i < nodes.length; i++) {
      const cur = nodes[i - 1], nxt = nodes[i];
      const s = this.adjStart[cur], e = this.adjStart[cur + 1];
      for (let k = s; k < e; k++) {
        if (this.adjNode[k] === nxt && this.adjPortal[k] >= 0) { used.push(this.adjPortal[k]); break; }
      }
    }
    return { nodes, portals: used };
  }

  // True if `to` can be reached from `from` by at least `count` routes that share no
  // *entry* portal (front door vs fire escape vs roof hatch).
  distinctRoutes(from, to, count = 2, opts = {}) {
    const routes = [];
    const banned = new Set(opts.banPortals ? [...opts.banPortals] : []);
    for (let i = 0; i < count; i++) {
      const r = this.routePortals(from, to, { ...opts, banPortals: banned });
      if (!r) break;
      routes.push(r);
      const entries = r.portals.filter((p) => this.portals[p].entry);
      if (!entries.length) break;   // route never crossed an entry portal: can't diversify
      for (const p of entries) banned.add(p);
    }
    return routes;
  }

  dispose() {
    this.layers.clear();
    this.nx.length = this.ny.length = this.nz.length = 0;
    this.ntag.length = this.nlayer.length = this.nportal.length = 0;
    this._edges.length = 0;
    this.portals.length = 0;
    this._hash.clear();
    this.adjStart = this.adjNode = this.adjCost = this.adjPortal = null;
    this._g = this._came = this._cameEdge = this._stamp = null;
    this.finalized = false;
  }
}

// ── module-level convenience ─────────────────────────────────────────────────
let activeGraph = null;
export function setActiveNav(graph) { activeGraph = graph; return graph; }
export function getActiveNav() { return activeGraph; }

/** findPath(from, to) -> THREE.Vector3[] | null  — uses the active graph unless one is passed. */
export function findPath(from, to, graphOrOpts, maybeOpts) {
  let graph = activeGraph, opts = maybeOpts || {};
  if (graphOrOpts instanceof NavGraph) graph = graphOrOpts;
  else if (graphOrOpts) opts = graphOrOpts;
  if (!graph) return null;
  return graph.findPath(from, to, opts);
}

export function createNavGraph() { return new NavGraph(); }
