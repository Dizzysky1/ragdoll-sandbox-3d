// Headless verification for src/mission/player.js + src/mission/interact.js.
// Real physics, real ragdolls, real ballistics; a THREE.Group stands in for the scene and there
// is no renderer, no DOM and no pointer lock.
//
//   node verify-player.mjs
//
// Temporary harness — delete when the numbers have been read.
import * as THREE from 'three';
import { Game } from '../src/game.js';
import { initPhysics, stepPhysics, entities, world } from '../src/physics.js';
import { spawnHuman, updateRagdolls } from '../src/ragdoll.js';
import { AnatomyAPI } from '../src/anatomy.js';
import { updateBallistics, BULLETS } from '../src/ballistics.js';
import { updateGore } from '../src/gore.js';
import { spawnItem } from '../src/items/index.js';
import { Player, PLAYER_CFG } from '../src/mission/player.js';
import { Interact } from '../src/mission/interact.js';

await initPhysics();
Game.scene = new THREE.Group();
Game.anatomy = AnatomyAPI;
Game.spawnHuman = spawnHuman;

const DT = 1 / 60;
const r3 = (n) => Math.round(n * 1000) / 1000;
const PASS = [];
function check(name, ok, detail) {
  PASS.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail ?? ''}`);
}

function lookAt(p) {
  const e = Player.eye;
  const dx = p.x - e.x, dy = p.y - e.y, dz = p.z - e.z;
  Player.look(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz)));
}

function tick(seconds, before) {
  const n = Math.max(1, Math.round(seconds / DT));
  for (let i = 0; i < n; i++) {
    if (before) before(i);
    stepPhysics(DT);
    for (const e of entities.values()) if (e.onUpdate && !e.removed) { try { e.onUpdate(DT); } catch { /* */ } }
    updateBallistics(DT);
    updateRagdolls(DT);
    updateGore(DT);
    Player.update(DT);
  }
}

// ── test world: floor, kerb, staircase, wall, ramp ───────────────────────────
const fixed = (size, pos, material = 'concrete', name = 'block') => Game.createEntity({
  shape: { type: 'box', size }, position: pos, type: 'fixed',
  material, name, kind: 'static', mesh: new THREE.Group(), destructible: false,
});

fixed([200, 4, 200], { x: 0, y: -2, z: 0 }, 'concrete', 'Ground');
// 0.20 m kerb at x = +4
fixed([6, 0.2, 12], { x: 6.5, y: 0.1, z: 0 }, 'concrete', 'Kerb');
// staircase of 8 x 0.18 m risers going +z from z = 10
for (let i = 0; i < 8; i++) {
  fixed([4, 0.18 * (i + 1), 0.32], { x: 0, y: 0.18 * (i + 1) / 2, z: 10.3 + i * 0.32 }, 'concrete', 'Step' + i);
}
fixed([4, 0.3, 3], { x: 0, y: 1.44 + 0.15, z: 14.2 }, 'concrete', 'Landing');
// solid wall at z = -8
fixed([20, 4, 0.4], { x: 0, y: 2, z: -30 }, 'concrete', 'Wall');
// 25 degree ramp going -x
const ramp = Game.createEntity({
  shape: { type: 'box', size: [8, 0.3, 4] }, position: { x: -10, y: 1.6, z: 0 }, type: 'fixed',
  quaternion: new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, -25 * Math.PI / 180)),
  material: 'concrete', name: 'Ramp', kind: 'static', mesh: new THREE.Group(), destructible: false,
});
// occluder for the light test
fixed([0.4, 3, 4], { x: 30.8, y: 1.5, z: 0 }, 'concrete', 'Occluder');

stepPhysics(DT); // let the query pipeline see the static world

// ── (a) flat-floor walk: speed, no sinking, no jitter ────────────────────────
Player.spawn({ x: -50, y: 0.05, z: -50 });
Player.look(-Math.PI / 2, 0);   // facing +X down an empty lane
check('spawned', Player.spawned && Player.alive, `health=${Player.health}`);

tick(0.6);                   // settle
const restY = Player.position.y;

Player.setInput({ KeyW: true });
const ys = [];
const start = Player.position.clone();
tick(2.0, () => ys.push(Player.position.y));
const end = Player.position.clone();
Player.clearInput();
const walked = Math.hypot(end.x - start.x, end.z - start.z);
const walkSpeed = walked / 2.0;
const yMin = Math.min(...ys), yMax = Math.max(...ys);
const yMean = ys.reduce((a, b) => a + b, 0) / ys.length;
const yStd = Math.sqrt(ys.reduce((a, b) => a + (b - yMean) ** 2, 0) / ys.length);

check('(a) walks at the configured speed', Math.abs(walkSpeed - PLAYER_CFG.walkSpeed) < 0.25,
  `${r3(walkSpeed)} m/s (target ${PLAYER_CFG.walkSpeed})`);
check('(a) does not sink', Math.abs(yMean) < 0.03 && yMin > -0.03,
  `rest y=${r3(restY)} mean=${r3(yMean)} min=${r3(yMin)} max=${r3(yMax)}`);
check('(a) does not jitter', yStd < 0.005, `y std-dev=${r3(yStd)} m over 120 frames`);

// ── (b) kerb, stairs, wall ───────────────────────────────────────────────────
Player.dispose(false);
Player.spawn({ x: 3.0, y: 0.05, z: 0 });
Player.look(-Math.PI / 2, 0);            // face +x
tick(0.4);
const kerbY0 = Player.position.y;
Player.setInput({ KeyW: true });
tick(2.0);
Player.clearInput();
const kerbY1 = Player.position.y;
const kerbX = Player.position.x;
check('(b) climbs a 0.20 m kerb', kerbY1 > 0.17 && kerbX > 5.0,
  `y ${r3(kerbY0)} -> ${r3(kerbY1)}, x=${r3(kerbX)}`);

Player.dispose(false);
Player.spawn({ x: 0, y: 0.05, z: 9.0 });
Player.look(Math.PI, 0);                 // face +z
tick(0.4);
const stairY0 = Player.position.y;
Player.setInput({ KeyW: true });
tick(2.5);
Player.clearInput();
const stairY1 = Player.position.y, stairZ1 = Player.position.z;
check('(b) climbs a 8 x 0.18 m staircase', stairY1 > 1.3 && stairZ1 > 13.0,
  `y ${r3(stairY0)} -> ${r3(stairY1)}, z=${r3(stairZ1)} (landing top = 1.59)`);

Player.dispose(false);
Player.spawn({ x: 0, y: 0.05, z: -26.0 });
Player.look(0, 0);                       // face -z, into the wall
tick(0.3);
Player.setInput({ KeyW: true });
tick(2.5);
Player.clearInput();
const wallZ = Player.position.z;
const wallSpeed = Player.speed;
check('(b) is blocked by a wall', wallZ > -29.9 && wallZ < -29.0 && wallSpeed < 0.2,
  `stopped at z=${r3(wallZ)} (wall face z=-29.8), measured speed=${r3(wallSpeed)} m/s`);

// ramp
Player.dispose(false);
Player.spawn({ x: -6.0, y: 0.05, z: 0 });
Player.look(Math.PI / 2, 0);             // face -x
tick(0.3);
const rampY0 = Player.position.y;
Player.setInput({ KeyW: true });
tick(3.0);
Player.clearInput();
check('(b) walks up a 25 deg ramp', Player.position.y > rampY0 + 0.5,
  `y ${r3(rampY0)} -> ${r3(Player.position.y)} at x=${r3(Player.position.x)}`);

// ── (c) crouch: eye height, speed, noise ─────────────────────────────────────
Player.dispose(false);
Player.spawn({ x: -50, y: 0.05, z: -40 });
Player.look(-Math.PI / 2, 0);
tick(0.4);
const eyeStand = Player.eyeHeight;
Player.setInput({ KeyW: true });
tick(1.2);
const standSpeed = Player.speed, standNoise = Player.noiseLevel, standHeight = Player.height;

Player.setInput({ KeyW: true, ControlLeft: true });
tick(1.2);
const crouchEye = Player.eyeHeight, crouchSpeed = Player.speed, crouchNoise = Player.noiseLevel;
const crouchHeight = Player.height;
Player.clearInput();
tick(0.6);

check('(c) crouch lowers the eye', crouchEye < eyeStand - 0.5 && Player.crouching === false,
  `eye ${r3(eyeStand)} -> ${r3(crouchEye)} m; capsule ${r3(standHeight)} -> ${r3(crouchHeight)} m`);
check('(c) crouch slows you down', crouchSpeed < standSpeed * 0.6,
  `${r3(standSpeed)} -> ${r3(crouchSpeed)} m/s`);
check('(c) crouch quietens you', crouchNoise < standNoise * 0.35,
  `noiseLevel ${r3(standNoise)} -> ${r3(crouchNoise)}`);

// ── (d) sprint noise + noise events ──────────────────────────────────────────
const heard = [];
Game.ai = { noise: (pos, loud) => heard.push({ pos: pos.clone ? pos.clone() : pos, loud }), agents: [] };

Player.dispose(false);
Player.spawn({ x: -60, y: 0.05, z: -30 });
Player.look(-Math.PI / 2, 0);
tick(0.4);

heard.length = 0;
Player.setInput({ KeyW: true, ControlLeft: true });
tick(3.0);
const crouchEvents = heard.length, crouchNoise2 = Player.noiseLevel;
const crouchWalkSpeed = Player.speed;

heard.length = 0;
Player.clearInput();
Player.setInput({ KeyW: true, ShiftLeft: true });
tick(3.0);
const sprintEvents = heard.length;
const sprintNoise = Player.noiseLevel, sprintSpeed = Player.speed;
const sprintLoud = heard.length ? heard.reduce((a, h) => a + h.loud, 0) / heard.length : 0;
Player.clearInput();

check('(d) sprinting is loud', Player.sprinting === true && sprintNoise > 0.55 && sprintNoise > crouchNoise2 * 4,
  `sprint noiseLevel=${r3(sprintNoise)} @ ${r3(sprintSpeed)} m/s vs crouch-walk ${r3(crouchNoise2)} @ ${r3(crouchWalkSpeed)} m/s`);
check('(d) sprinting emits AI noise events', sprintEvents >= 8 && crouchEvents === 0,
  `3 s sprint -> ${sprintEvents} events (mean loudness ${r3(sprintLoud)}); 3 s crouch-walk -> ${crouchEvents} events`);

// ── (e) light exposure: lit vs occluded ──────────────────────────────────────
// lamp at x=30, occluder wall at x=30.8. Player at x=29 sees it; player at x=32 does not.
Game.city = { lights: [{ position: { x: 30, y: 3.2, z: 0 }, intensity: 8, radius: 12, kind: 'street' }] };

Player.dispose(false);
Player.spawn({ x: 29.0, y: 0.05, z: 0 });
Player.look(0, 0);
tick(2.0);
const litExposure = Player.lightExposure;

Player.dispose(false);
Player.spawn({ x: 32.0, y: 0.05, z: 0 });
Player.look(0, 0);
tick(2.0);
const shadowExposure = Player.lightExposure;

Player.dispose(false);
Game.city = { lights: [] };
Player.spawn({ x: -50, y: 0.05, z: -50 });
tick(1.0);
const darkExposure = Player.lightExposure;

check('(e) lit under a lamp with line of sight', litExposure > 0.7,
  `lightExposure=${r3(litExposure)} at 2.7 m from an 8-intensity / 12 m lamp`);
check('(e) hidden behind an occluder', shadowExposure < 0.1,
  `lightExposure=${r3(shadowExposure)} 1.2 m behind a concrete wall (ambient floor ${PLAYER_CFG.ambientLight})`);
check('(e) no lights = darkness', darkExposure <= PLAYER_CFG.ambientLight + 0.001, `lightExposure=${r3(darkExposure)}`);

// ── (f) firing an equipped weapon ────────────────────────────────────────────
Game.city = { lights: [] };
Player.dispose(true);
Player.spawn({ x: -50, y: 0.05, z: -50 });
Player.look(0, 0);        // face -z
tick(0.4);

const victim = spawnHuman({ x: -50, y: 1.2, z: -56 });
tick(2.0);
const hp0 = victim.health;

lookAt(victim.byName.chest.position);
const gun = Player.equip('rifle');
check('(f) weapon equips and is visible in view space', !!gun && gun.object3d.visible === true
  && gun.position.distanceTo(Player.eye) < 1.2,
  `${Player.equippedKey}, ${r3(gun.position.distanceTo(Player.eye))} m from the eye, ammo ${Player.ammo.in}/${Player.ammo.max}`);

heard.length = 0;
const bulletsBefore = BULLETS.length;
Player.aiming = true;
tick(0.15);
heard.length = 0;
Player.setFiring(true);
tick(0.35);
const bulletsPeak = BULLETS.length;
Player.setFiring(false);
tick(2.5);

const rep = AnatomyAPI.report(victim);
check('(f) firing spawns real projectiles', bulletsPeak > bulletsBefore && Player.shotsFired > 0,
  `${Player.shotsFired} shots, ${bulletsPeak} live rounds, ammo left ${Player.ammo.in}`);
check('(f) rounds damage the target ragdoll', victim.health < hp0 - 5,
  `hp ${r3(hp0)} -> ${r3(victim.health)}, alive=${victim.alive}, organs hit: ${(rep?.organs || []).filter((o) => o.damage > 0).map((o) => o.name).join(',') || 'none'}`);
check('(f) gunfire is a loud AI noise event', heard.length >= Player.shotsFired && heard.every((h) => h.loud > 0.5),
  `${heard.length} events, loudness ${r3(heard[0]?.loud ?? 0)}`);
check('(f) the player never shoots himself', Player.health === Player.maxHealth, `health=${Player.health}`);

// ── (g) takedown from behind vs from the front ───────────────────────────────
for (const r of [...Game.ragdolls]) r.remove();
Player.dispose(true);
Player.spawn({ x: -50, y: 0.05, z: -50 });
Player.look(0, 0);                  // player faces -z
Player.equip('knife');
tick(0.5);

// guard at z = -51.2 facing -z (i.e. away from the player): player is behind him
const backTarget = spawnHuman({ x: -50, y: 1.2, z: -51.2 }, { yaw: 0 });
tick(1.5);
Player.look(0, 0);
heard.length = 0;
const behindResult = Player.takedown();
tick(1.0);
check('(g) takedown from behind kills', behindResult.ok === true && backTarget.alive === false,
  `${JSON.stringify({ ...behindResult, ragdoll: undefined })} alive=${backTarget.alive} cause=${backTarget.deathCause}`);
check('(g) the takedown was silent', heard.length === 0 && backTarget.silentKill === true,
  `AI noise events during the kill: ${heard.length}`);

for (const r of [...Game.ragdolls]) r.remove();
heard.length = 0;
// guard at z = -1.2 facing +z (yaw = PI => forward is +z): he is looking straight at us
const frontTarget = spawnHuman({ x: -50, y: 1.2, z: -51.2 }, { yaw: Math.PI });
tick(1.5);
Player.look(0, 0);
const frontResult = Player.takedown();
check('(g) a frontal takedown is refused', frontResult.ok === false && frontTarget.alive === true,
  `reason=${frontResult.reason} behind=${frontResult.behind}`);

// and refused when the AI says he has spotted us
for (const r of [...Game.ragdolls]) r.remove();
const seenTarget = spawnHuman({ x: -50, y: 1.2, z: -51.2 }, { yaw: 0 });
Game.ai.agents = [{ ragdoll: seenTarget, state: 'alerted', detection: 1 }];
tick(1.5);
Player.look(0, 0);
const seenResult = Player.takedown();
Game.ai.agents = [];
check('(g) a takedown on a guard who has spotted you is refused',
  seenResult.ok === false && seenResult.reason === 'spotted' && seenTarget.alive === true,
  `reason=${seenResult.reason}`);

// a guard who is merely *searching* (lost contact, low awareness) is still fair game
for (const r of [...Game.ragdolls]) r.remove();
const searchTarget = spawnHuman({ x: -50, y: 1.2, z: -51.2 }, { yaw: 0 });
Game.ai.agents = [{ ragdoll: searchTarget, state: 'searching', awareness: 0.2 }];
tick(1.5);
Player.look(0, 0);
const searchResult = Player.takedown();
Game.ai.agents = [];
check('(g) a searching guard who has lost you can still be taken down',
  searchResult.ok === true && searchTarget.alive === false,
  `state=searching awareness=0.2 -> ok=${searchResult.ok}`);

// ── (h) pick up, drag and drop a body ────────────────────────────────────────
for (const r of [...Game.ragdolls]) r.remove();
Player.dispose(true);
Player.spawn({ x: -50, y: 0.05, z: -50 });
Player.look(0, 0);
tick(0.4);
const corpse = spawnHuman({ x: -50, y: 1.2, z: -51.4 }, { yaw: 0 });
corpse.die('test');
tick(2.5);

const bodyStart = corpse.position.clone();
const grabbed = Player.grabBody();
check('(h) picks up a body', !!grabbed && Player.carrying === corpse,
  `grabbed ${grabbed ? grabbed.name : 'nothing'} at ${r3(bodyStart.distanceTo(Player.position))} m`);

Player.look(Math.PI, 0);          // turn around and walk +z, away from the body's resting place
Player.setInput({ KeyW: true });
const dragStart = Player.position.clone();
tick(4.0);
Player.clearInput();
tick(0.5);
const bodyEnd = corpse.position.clone();
const playerMoved = Player.position.distanceTo(dragStart);
const bodyMoved = bodyEnd.distanceTo(bodyStart);
const dragSpeed = playerMoved / 4.0;

check('(h) the body is dragged along', bodyMoved > 2.0 && corpse.position.distanceTo(Player.position) < 2.6,
  `player moved ${r3(playerMoved)} m, body moved ${r3(bodyMoved)} m, gap ${r3(corpse.position.distanceTo(Player.position))} m`);
check('(h) dragging carries a movement penalty', dragSpeed < PLAYER_CFG.walkSpeed * 0.75,
  `${r3(dragSpeed)} m/s while dragging vs ${r3(walkSpeed)} m/s free (${Math.round(100 * dragSpeed / walkSpeed)}%)`);

const dropped = Player.dropBody();
tick(1.0);
check('(h) drops the body', dropped === true && Player.carrying === null,
  `body left at ${r3(corpse.position.x)},${r3(corpse.position.y)},${r3(corpse.position.z)}`);

// ── (i) interaction: doors, locks, kicks, items, ladders ─────────────────────
// a stand-in Breakable exactly matching the API-MISSION contract
let doorNoise = 0;
const doorEnt = Game.createEntity({
  shape: { type: 'box', size: [0.9, 2.0, 0.08] }, position: { x: -50, y: 1.0, z: -52.0 },
  type: 'fixed', material: 'wood', name: 'Door', kind: 'static', mesh: new THREE.Group(),
});
const doorBreak = {
  entity: doorEnt, kind: 'door', locked: true, opened: false, broken: false, hp: 120,
  open() { this.opened = true; }, close() { this.opened = false; },
  unlock() { this.locked = false; },
  damage(a) { this.hp -= a; if (this.hp <= 0) { this.broken = true; this.locked = false; this.opened = true; } },
  burst() { },
};
doorEnt.userData.breakable = doorBreak;

Player.dispose(true);
Player.spawn({ x: -50, y: 0.05, z: -50 });
Player.look(0, 0);
tick(0.5);

const probe = Interact.probe();
check('(i) look-at finds the locked door', probe && probe.kind === 'lock',
  `prompt "${Interact.prompt}"`);

Interact.press();                     // starts the hold
tick(2.6);
Interact.release();
check('(i) holding E picks the lock', doorBreak.locked === false && doorBreak.opened === true,
  `locked=${doorBreak.locked} open=${doorBreak.opened}`);

// kick the (re-locked) door down instead
doorBreak.locked = true; doorBreak.opened = false; doorBreak.hp = 120; doorBreak.broken = false;
heard.length = 0;
Interact.kick();
Interact.kick();
check('(i) kicking is the loud way through', doorBreak.hp < 120 && heard.length === 2 && heard[0].loud > 0.8,
  `door hp 120 -> ${doorBreak.hp}, ${heard.length} loud noise events @ ${r3(heard[0]?.loud ?? 0)}`);

// pick up a loose item
const loose = spawnItem('pistol', { x: -50, y: 0.4, z: -51.2 });
tick(1.0);
lookAt(loose.position);
const itemProbe = Interact.probe();
const before = Player.inventory.length;
if (itemProbe && itemProbe.kind === 'item') Interact.press();
check('(i) E picks up a loose item', Player.inventory.length === before + 1 && loose.userData.heldByPlayer === true,
  `inventory: ${Player.inventory.map((r) => r.key).join(',')}`);

// ladder
const ladderEnt = Game.createEntity({
  shape: { type: 'box', size: [0.6, 4.0, 0.12] }, position: { x: -45, y: 2.0, z: -50 },
  type: 'fixed', material: 'metal', name: 'Ladder', kind: 'static', mesh: new THREE.Group(),
  tags: ['ladder'],
});
Player.dispose(false);
Player.spawn({ x: -45, y: 0.05, z: -49.4 });
Player.look(0, 0);   // face -z, at the ladder
tick(0.4);
const ladderProbe = Interact.probe();
Interact.press();
if (!Interact.climbing) console.log('   (ladder probe was:', ladderProbe && ladderProbe.kind, ')');
const climbY0 = Player.position.y;
Player.setInput({ KeyW: true });
tick(1.2);
Player.clearInput();
const climbY1 = Player.position.y;
Interact.stopClimb(false);
check('(i) ladders can be climbed', ladderProbe && ladderProbe.kind === 'ladder' && climbY1 > climbY0 + 1.5,
  `y ${r3(climbY0)} -> ${r3(climbY1)} in 1.2 s`);

// ── (j) damage and death ─────────────────────────────────────────────────────
Player.dispose(true);
Player.spawn({ x: -50, y: 0.05, z: -50 });
tick(0.3);
let deathCalls = 0;
Player.onDeath = () => { deathCalls++; };
Game.mission = { onPlayerKilled: () => { deathCalls += 10; } };
Player.entity.damage(45, { type: 'bullet' });
const hpMid = Player.health;
Player.entity.damage(120, { type: 'bullet' });
tick(0.3);
check('(j) the player takes damage and dies', hpMid === 55 && Player.health === 0 && Player.alive === false
  && deathCalls === 11,
  `100 -> ${hpMid} -> ${Player.health}; onDeath + Mission.onPlayerKilled both fired`);

// ── (k) inventory / slots ────────────────────────────────────────────────────
Player.dispose(true);
Player.spawn({ x: -50, y: 0.05, z: -50 });
Player.inventory.set(['pistol', 'knife', 'sniper']);
Player.equipSlot(2);
const slotKey = Player.equippedKey;
Player.equipSlot(1);
tick(0.3);
check('(k) 1..4 selects inventory slots', Player.inventory.length === 3 && slotKey === 'sniper'
  && Player.equippedKey === 'knife',
  `slots ${Player.inventory.map((r, i) => (i + 1) + ':' + r.key).join(' ')} — holding ${Player.equippedKey}`);

// ── perf sanity: cost of Player.update() ─────────────────────────────────────
Game.city = { lights: Array.from({ length: 40 }, (_, i) => ({
  position: { x: Math.cos(i) * 12, y: 3, z: Math.sin(i) * 12 }, intensity: 8, radius: 14, kind: 'street',
})) };
Player.setInput({ KeyW: true });
tick(0.5);
const t0 = performance.now();
for (let i = 0; i < 600; i++) Player.update(DT);
const per = (performance.now() - t0) / 600;
Player.clearInput();
check('(perf) Player.update stays cheap', per < 0.5,
  `${r3(per)} ms/frame with 40 city lights (budget at 60 fps = 16.7 ms)`);

// ── summary ──────────────────────────────────────────────────────────────────
const failed = PASS.filter((p) => !p.ok);
console.log('\n' + '-'.repeat(70));
console.log(`${PASS.length - failed.length}/${PASS.length} checks passed.  entities=${entities.size}  bullets=${BULLETS.length}`);
if (failed.length) { console.log('FAILED: ' + failed.map((f) => f.name).join(' | ')); process.exitCode = 1; }
