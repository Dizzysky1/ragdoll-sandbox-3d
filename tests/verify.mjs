// Headless end-to-end check: real physics + ragdoll + anatomy + ballistics, no renderer.
// Run from the project root: node verify.mjs      (temporary file, delete after)
import * as THREE from 'three';
import { Game } from '../src/game.js';
import { initPhysics, stepPhysics, entities } from '../src/physics.js';
import { spawnHuman, updateRagdolls } from '../src/ragdoll.js';
import { AnatomyAPI } from '../src/anatomy.js';
import { updateBallistics } from '../src/ballistics.js';
import { updateGore } from '../src/gore.js';
import { spawnItem } from '../src/items/index.js';

await initPhysics();
Game.scene = new THREE.Group();
Game.anatomy = AnatomyAPI;
Game.spawnHuman = spawnHuman;

// invisible ground, same as main.js
Game.createEntity({
  shape: { type: 'box', size: [400, 4, 400] }, position: { x: 0, y: -2, z: 0 },
  type: 'fixed', material: 'concrete', name: 'Ground', kind: 'static',
  mesh: new THREE.Group(), destructible: false,
});

const DT = 1 / 60;
function tick(seconds) {
  const n = Math.round(seconds / DT);
  for (let i = 0; i < n; i++) {
    stepPhysics(DT);
    for (const e of entities.values()) if (e.onUpdate && !e.removed) { try { e.onUpdate(DT); } catch {} }
    updateBallistics(DT);
    updateRagdolls(DT);
    updateGore(DT);
  }
}

function shoot(targetName, gunKey) {
  for (const r of [...Game.ragdolls]) r.remove();
  const man = spawnHuman({ x: 0, y: 1.2, z: -8 });
  tick(3);
  const settled = +man.byName.pelvis.rb.translation().y.toFixed(3);

  const target = man.byName[targetName].position;
  const gun = spawnItem(gunKey, { x: 0, y: target.y, z: 0 });
  const w = gun.userData.weapon;
  gun.rb.setTranslation({ x: 0, y: target.y, z: 0 }, true);
  w.aimAt(target);                       // the new unambiguous aiming API
  gun.rb.setBodyType(1, true);           // pin it so recoil can't move it

  const dot = (() => {
    const f = w.forward();
    const d = new THREE.Vector3(target.x, target.y, target.z)
      .sub(new THREE.Vector3(...Object.values(w.muzzlePoint()).slice(0, 3))).normalize();
    return +(f.x * d.x + f.y * d.y + f.z * d.z).toFixed(4);
  })();

  const hp0 = man.health;
  w.fire();
  tick(3);
  const rep = AnatomyAPI.report(man);
  return {
    settledPelvisY: settled,
    aimDot: dot,
    hp: hp0 + ' -> ' + +man.health.toFixed(1),
    alive: man.alive,
    organs: rep.organs.filter((o) => o.damage > 0).map((o) => o.name + (o.destroyed ? '*' : '')),
    bones: (rep.bones || []).filter((b) => b.broken).map((b) => b.id),
  };
}

console.log('HEAD  (rifle):', JSON.stringify(shoot('head', 'rifle')));
console.log('CHEST (rifle):', JSON.stringify(shoot('chest', 'rifle')));
console.log('ARM   (pistol):', JSON.stringify(shoot('leftForearm', 'pistol')));

// survival check: does the arm-shot victim live?
tick(20);
const survivor = Game.ragdolls[0];
console.log('ARM victim after 20s:', JSON.stringify({
  alive: survivor.alive, hp: +survivor.health.toFixed(1),
  consciousness: +survivor.consciousness.toFixed(2),
}));
console.log('entities:', entities.size);
