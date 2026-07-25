// Headless verification for src/city/* — real Rapier physics, THREE.Group standing in for the
// scene, no renderer.  Run from the project root:  node verify-city.mjs
import * as THREE from 'three';
import { Game } from '../src/game.js';
import { initPhysics, stepPhysics, entities } from '../src/physics.js';
import { generateCity, disposeCity } from '../src/city/generator.js';
import { updateBreakables } from '../src/city/breakable.js';

await initPhysics();
Game.scene = new THREE.Group();

const DT = 1 / 60;
function tick(seconds) {
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n; i++) {
    stepPhysics(DT);
    for (const e of entities.values()) if (e.onUpdate && !e.removed) { try { e.onUpdate(DT); } catch {} }
    updateBreakables(DT);
  }
}

function h32(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h.toString(16).padStart(8, '0');
}
const r3 = (v) => `${v.x.toFixed(3)},${v.y.toFixed(3)},${v.z.toFixed(3)}`;
function fingerprint(city) {
  const p = [];
  p.push('seed', city.resolvedSeed, city.name);
  p.push('bounds', JSON.stringify(city.bounds));
  for (const b of city.buildings) {
    p.push(`B${b.id}|${r3(b.position)}|${r3(b.size)}|${b.floors}|${b.rooms.length}|${b.entrances.length}`);
    for (const r of b.rooms) p.push(`  R${r.id}|${r.type}|${r3(r.center)}|${r3(r.size)}`);
  }
  for (const d of city.doors) p.push(`D|${r3(d.entity.position)}|${d.locked ? 1 : 0}|${d.kind}`);
  for (const w of city.windows) p.push(`W|${r3(w.entity.position)}`);
  for (const l of city.lights) p.push(`L|${r3(l.position)}|${l.kind}|${l.intensity}|${l.radius}`);
  for (const c of city.cover) p.push(`C|${r3(c.position)}|${r3(c.normal)}`);
  for (const k of ['player', 'target', 'guards', 'civilians']) {
    for (const v of city.spawns[k]) p.push(`S${k}|${r3(v)}`);
  }
  const s = city.stats;
  p.push(`N|${s.navNodes}|${s.navEdges}|${s.navPortals}|${s.navLayers}|${s.colliders}|${s.meshes}`);
  p.push(`T|${city.target.buildingId}|${city.target.roomId}|${city.target.routes}`);
  return { hash: h32(p.join('\n')), lines: p.length };
}

const base = entities.size;
console.log('--- baseline entities:', base);

// ── (a) determinism ──────────────────────────────────────────────────────────
console.log('\n=== (a) determinism ===');
const cityA1 = generateCity('nightfall-01');
const fpA1 = fingerprint(cityA1);
const statsA1 = { ...cityA1.stats };
disposeCity(cityA1);
console.log('  after dispose #1, entities =', entities.size, '(baseline', base + ')');

const cityA2 = generateCity('nightfall-01');
const fpA2 = fingerprint(cityA2);
disposeCity(cityA2);

const cityB = generateCity('nightfall-02');
const fpB = fingerprint(cityB);
const statsB = { ...cityB.stats };
disposeCity(cityB);

console.log('  seed "nightfall-01" run 1 :', fpA1.hash, `(${fpA1.lines} fields)`);
console.log('  seed "nightfall-01" run 2 :', fpA2.hash, `(${fpA2.lines} fields)`);
console.log('  seed "nightfall-02"       :', fpB.hash, `(${fpB.lines} fields)`);
console.log('  identical for same seed   :', fpA1.hash === fpA2.hash ? 'YES' : 'NO  <-- FAIL');
console.log('  different for other seed  :', fpA1.hash !== fpB.hash ? 'YES' : 'NO  <-- FAIL');

// ── (b) budget ───────────────────────────────────────────────────────────────
console.log('\n=== (b) generation cost ===');
const city = generateCity('nightfall-01');
const S = city.stats;
console.table({
  'generation ms': S.genMs,
  'merged static meshes (draw calls)': S.meshes,
  'total draw calls (incl. doors/windows/props)': S.drawCalls,
  'static box surfaces batched': S.boxes,
  'physics colliders (static)': S.colliders,
  'static compound bodies': S.staticBodies,
  'entities created': S.entities,
  'entities live': entities.size - base,
  'buildings': S.buildings,
  'rooms': S.rooms,
  'doors': S.doors,
  'windows': S.windows,
  'lights': S.lights,
  'cover points': S.cover,
  'nav nodes': S.navNodes,
  'nav edges': S.navEdges,
  'nav portals': S.navPortals,
  'nav layers': S.navLayers,
});
console.log('  district:', city.name, JSON.stringify(city.bounds));

// timing spread over a few seeds
const times = [];
for (const s of ['t1', 't2', 't3']) {
  const c = generateCity(s);
  times.push(c.stats.genMs);
  disposeCity(c);
}
console.log('  generation ms across 3 more seeds:', times.join(', '));

// ── (c) reachability ─────────────────────────────────────────────────────────
console.log('\n=== (c) navigation ===');
const g = city.navGraph;
const spawn = city.spawns.player[0];
console.log('  player spawn:', r3(spawn));
let reachedInteriors = 0, failedInteriors = [];
let reachedRoofs = 0, failedRoofs = [];
for (const b of city.buildings) {
  // ground-floor corridor of each building must be reachable from the street
  const hall = b.rooms.find((r) => r.type === 'hallway' && r.floor === 0);
  if (hall) {
    const path = g.findPath(spawn, { x: hall.center.x, y: 0.2, z: hall.center.z });
    if (path && path.length > 1) reachedInteriors++; else failedInteriors.push(b.id);
  }
  // top floor too
  const top = b.rooms.filter((r) => r.floor === b.floors - 1 && r.type !== 'hallway')[0];
  if (top && b.floors > 1) {
    const path = g.findPath(spawn, { x: top.center.x, y: top.floor * 3.4 + 0.2, z: top.center.z });
    if (!path) failedInteriors.push(b.id + '(top)');
  }
  if (b.floors > 1) {
    const rp = g.findPath(spawn, { x: b.position.x, y: b.roofY + 0.2, z: b.position.z });
    if (rp) reachedRoofs++; else failedRoofs.push(b.id);
  }
}
console.log(`  building interiors reachable from spawn: ${reachedInteriors}/${city.buildings.length}`);
if (failedInteriors.length) console.log('    unreachable:', failedInteriors.join(', '));
console.log(`  rooftops reachable: ${reachedRoofs}/${city.buildings.filter((b) => b.floors > 1).length}`);
if (failedRoofs.length) console.log('    unreachable roofs:', failedRoofs.join(', '));

// every room reachable?
let roomsOk = 0, roomsBad = 0;
for (const b of city.buildings) {
  for (const r of b.rooms) {
    const p = g.findPath(spawn, { x: r.center.x, y: r.floor * 3.4 + 0.2, z: r.center.z });
    if (p) roomsOk++; else roomsBad++;
  }
}
console.log(`  rooms reachable: ${roomsOk}/${roomsOk + roomsBad}`);

const tp = { x: city.target.position.x, y: city.target.room.floor * 3.4 + 0.2, z: city.target.position.z };
const routes = g.distinctRoutes(spawn, tp, 3);
console.log(`  target: building ${city.target.buildingId} room ${city.target.roomId} (${city.target.room.type}, floor ${city.target.room.floor})`);
console.log(`  entry-disjoint routes to target: ${routes.length}  (verified at generation: ${city.target.verified})`);
routes.forEach((r, i) => {
  const kinds = r.portals.map((p) => g.portals[p].kind + (g.portals[p].entry ? '*' : ''));
  console.log(`    route ${i + 1}: ${r.nodes.length} waypoints, portals: ${kinds.join(' -> ') || '(none)'}`);
});
const wp = g.findPath(spawn, tp);
console.log(`  findPath waypoints to target: ${wp ? wp.length : 'NO PATH'}`);

// pathing timing
const t0 = performance.now();
for (let i = 0; i < 50; i++) {
  const b = city.buildings[i % city.buildings.length];
  g.findPath(spawn, { x: b.position.x, y: 0.2, z: b.position.z });
}
console.log(`  50 street->building paths in ${(performance.now() - t0).toFixed(1)} ms`);

// ── (d) breakables ───────────────────────────────────────────────────────────
console.log('\n=== (d) breakables ===');
tick(0.5);
const lockedDoor = city.doors.find((d) => d.locked && !d.broken) || city.doors[0];
console.log(`  door "${lockedDoor.entity.name}" locked=${lockedDoor.locked} open()=${lockedDoor.open()}`);
let hits = 0;
while (!lockedDoor.broken && hits < 30) {
  lockedDoor.damage(45, { type: 'blunt', point: lockedDoor.position, dir: new THREE.Vector3(0, 0, 1) });
  hits++;
  tick(0.1);
  if (!lockedDoor.locked && !lockedDoor.broken && hits > 6) break;
}
tick(1.0);
console.log(`  after ${hits} hits: locked=${lockedDoor.locked} broken=${lockedDoor.broken} isOpen=${lockedDoor.isOpen} angle=${(lockedDoor.angle ?? 0).toFixed(2)} rad`);

const kickDoor = city.doors.find((d) => d !== lockedDoor && !d.broken);
const before = kickDoor.entity.position.clone();
for (let i = 0; i < 8 && !kickDoor.broken; i++) { kickDoor.kick(1.4, new THREE.Vector3(0, 0, 1)); tick(0.15); }
tick(1.0);
console.log(`  kicked door: broken=${kickDoor.broken} moved=${kickDoor.entity.position.distanceTo(before).toFixed(2)} m`);

const win = city.windows.find((w) => !w.broken);
const shardsBefore = [...entities.values()].filter((e) => e.userData.cityShard).length;
win.damage(40, { type: 'bullet', point: win.position, dir: new THREE.Vector3(0, 0, 1) });
tick(0.2);
const shardsAfter = [...entities.values()].filter((e) => e.userData.cityShard).length;
console.log(`  window broken=${win.broken}, glass shards spawned=${shardsAfter - shardsBefore}, pane removed=${win.entity.removed}`);
tick(1.5);
const moving = [...entities.values()].filter((e) => e.userData.cityShard && e.velocity.length() > 0.05).length;
console.log(`  shards physically simulating after 1.5 s: ${moving}/${shardsAfter - shardsBefore}`);

// noise hook
let noises = 0;
Game.ai = { noise: () => { noises++; } };
const w2 = city.windows.find((w) => !w.broken);
w2.burst();
tick(0.2);
const d2 = city.doors.find((d) => !d.broken);
d2.burst();
tick(0.2);
console.log(`  Game.ai.noise() calls from a window + a door burst: ${noises}`);
Game.ai = null;

// simulate a while to be sure nothing explodes
const t1 = performance.now();
tick(3);
console.log(`  3 s of physics with the full district: ${(performance.now() - t1).toFixed(0)} ms (${((performance.now() - t1) / 180).toFixed(2)} ms/step)`);

// ── (e) disposal ─────────────────────────────────────────────────────────────
console.log('\n=== (e) disposal ===');
const beforeDispose = entities.size;
disposeCity(city);
tick(0.2);
console.log(`  entities before dispose: ${beforeDispose}`);
console.log(`  entities after  dispose: ${entities.size}  (baseline ${base})`);
console.log(`  leaked: ${entities.size - base} ${entities.size === base ? 'OK' : '<-- FAIL'}`);
console.log(`  scene children left: ${Game.scene.children.length}`);

console.log('\nDONE');
