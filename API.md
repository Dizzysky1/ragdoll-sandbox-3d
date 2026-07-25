# RAGDOLL SANDBOX 3D — module contract

A People-Playground-style 3D physics sandbox. Vite + Three.js r163 + Rapier3D (`@dimforge/rapier3d-compat` 0.14).
Project root: `C:\Users\Luke\Music\pplayground3d`. Dev server: `npm run dev` on port 3013.

**These files already exist and are FROZEN — read them, do not edit them:**
`src/physics.js`, `src/materials.js`, `src/game.js`, `index.html`, `vite.config.js`, `package.json`.

Everyone writes ES modules, vanilla JS (no TS, no JSX), `import * as THREE from 'three'`.

---

## Core: `src/physics.js`

```js
import { createEntity, removeEntity, raycast, entitiesInSphere, entities,
         onImpact, onEntityRemoved, sphericalJoint, revoluteJoint, fixedJoint,
         removeJoint, RAPIER, world, CFG, geometryFor, threeMaterialFor } from './physics.js';
```

`createEntity(opts)` — but prefer **`Game.createEntity(opts)`** (same thing + adds mesh to the scene).

```js
Game.createEntity({
  shape: {type:'box', size:[1,1,1]},        // or sphere{radius} capsule{radius,halfHeight}
                                            // cylinder{radius,halfHeight} cone{radius,halfHeight}
                                            // convex{points:[x,y,z,...]}
  shapes: [{shape, offset:[x,y,z], rot:[x,y,z,w]}],  // compound alternative to `shape`
  position: {x,y,z},
  quaternion: {x,y,z,w},                    // optional
  material: 'wood',                         // key from materials.js
  type: 'dynamic'|'fixed'|'kinematic',      // default dynamic
  name: 'Crate', kind: 'prop'|'item'|'limb'|'static'|'debris',
  mesh: THREE.Object3D,                     // optional custom visual (overrides auto mesh)
  tint: 0xff0000, density, ccd: true, sensor: false, health: 200,
  tags: ['weapon'], owner: ragdollOrNull, spawnKey: 'crate_wood',
});
```

Returns an `Entity`:
```
e.id e.name e.kind e.material e.materialKey e.rb e.colliders[] e.object3d e.owner e.userData e.tags
e.health e.maxHealth e.dead e.frozen e.burning e.temperature e.charge e.shockTime e.volume e.mass
e.position (THREE.Vector3 copy)  e.velocity  e.setPosition(x,y,z)  e.setRotation(quat)
e.applyImpulse(vec3, worldPoint?)  e.applyTorqueImpulse(vec3)  e.setFrozen(bool)
e.damage(amount, {type:'blunt'|'sharp'|'bullet'|'fire'|'shock'|'explosion'|'laser', point, normal, source})
e.ignite(strength)  e.extinguish()  e.remove()
e.onDamage(amount, info)  e.onDestroy(info)  e.onUpdate(dt)  e.onTouch(otherEntity)  e.onRemove()
```
Assign the `on*` callbacks to add behaviour. `onUpdate` is called every frame by main.js for
every entity that defines it — that is how machines/turrets/timers work.

`raycast(originVec3, dirVec3Normalized, maxDist, excludeEntityOrArray)` →
`{entity, collider, point:Vector3, normal:Vector3, distance} | null`

`onImpact(cb)` → `cb({a, b, force})` fires when two entities collide hard.

Joints: `sphericalJoint(entA, entB, anchorA[3], anchorB[3])`,
`revoluteJoint(entA, entB, anchorA[3], anchorB[3], axis[3], [min,max])`,
`fixedJoint(entA, entB, anchorA[3], anchorB[3])`. Anchors are **local** to each body.
`removeJoint(j)` to break one.

## Core: `src/materials.js`
`MATERIALS` map + `mat(key)`. Keys: `flesh bone wood metal aluminium glass plastic rubber concrete ice cloth gold explosive fuel`.
Each has `density friction restitution hardness toughness brittle flammable burnRate conductive gore color roughness metalness hitSound`.

## Core: `src/game.js`
```js
import { Game } from './game.js';
Game.scene Game.camera Game.renderer Game.cameraCtl
Game.fx Game.audio Game.systems Game.ui Game.tools Game.ragdolls[] Game.paused Game.slowmo
Game.createEntity(opts)   Game.remove(entity)
```
Never import a sibling feature module directly; go through `Game.*`. That's what keeps this buildable in parallel.

---

## Module ownership (do not create or edit files outside your list)

| Module | Files |
|---|---|
| Rendering & camera | `src/render.js`, `src/camera.js` |
| Ragdolls & gore | `src/ragdoll.js`, `src/gore.js` |
| Items & weapons | `src/items/index.js`, `src/items/props.js`, `src/items/weapons.js`, `src/items/machines.js`, `src/items/nature.js`, `src/items/vehicles.js` |
| UI & tools | `src/ui.js`, `src/tools.js`, `src/styles.css` |
| Effects, audio, sim systems | `src/effects.js`, `src/audio.js`, `src/systems.js` |

`src/main.js` is owned by the integrator (do not write it).

---

## Required exports per module

### `src/render.js`
```js
export function initRender(canvas) // -> {scene, camera, renderer}
export function renderFrame(dt)
export function setEnvironment(name) // 'day' | 'sunset' | 'night' | 'void' | 'storm'
export const ENVIRONMENTS = [{id, name}]
export function onResize()
```

### `src/camera.js`
```js
export class CameraController {
  constructor(camera, domElement)
  update(dt); focus(vec3); enabled = true
}
```

### `src/ragdoll.js`
```js
export class Ragdoll { limbs[]; alive; health; update(dt); remove(); }
export function spawnHuman(position, opts) // -> Ragdoll, pushes into Game.ragdolls
export function updateRagdolls(dt)
```

### `src/gore.js`
```js
export function bleed(limb, amount, point)
export function sever(ragdoll, limbName, point)
export function gib(limb)
export function updateGore(dt)
```

### `src/items/index.js`
```js
export const CATEGORIES = [{id:'props', name:'Props', icon:'📦'}, ...]
export const ITEMS = { key: {key, name, category, icon, desc, spawn(position, opts) => Entity|Entity[]} }
export function spawnItem(key, position, opts)
```
`icon` is one or two emoji. `spawn()` must use `Game.createEntity` so visuals land in the scene.

### `src/ui.js`
```js
export function initUI()      // builds palette / toolbar / hud into #ui-root
export function updateUI(dt)
export function toast(msg)
```

### `src/tools.js`
```js
export const TOOLS = [{id, name, icon, hint}]
export const Tools = {
  active, setActive(id), update(dt),
  // wired to canvas by tools.js itself
}
export function initTools(canvas)
```

### `src/effects.js`
```js
export function initEffects()
export function updateEffects(dt)
export const FX = {
  blood(point, dirVec3, amount), bloodPool(point), gibChunk(point, vel, materialKey),
  spark(point, normal, count), smoke(point, amount), dust(point, amount),
  impact(point, normal, materialKey, force), explosion(point, radius),
  muzzleFlash(point, dir), tracer(from, to), shockArc(a, b), laserBeam(from, to, color, life),
  debris(point, materialKey, count), flash(color, intensity), decal(point, normal, color, size),
  fireSprite(entity)  // attach/refresh burning visual for an entity
}
```

### `src/audio.js`
```js
export function initAudio()
export const Audio = { play(key, opts), loop(key, opts) /* -> {stop()} */, setMuted(b) }
```
All sound is synthesized with the Web Audio API — no asset files. Keys used by other modules:
`shot shotgun rifle explosion flesh bone wood metal glass plastic rubber stone cloth
fire electric saw laser swing thud splat click spawn delete freeze scream engine tick`

### `src/systems.js`
```js
export function updateSystems(dt)   // fire spread, burning damage, electricity conduction, temperature
export const Systems = {
  explode(point, {radius=5, power=40, damage=250, fire=false, source=null}),
  shock(entity, power),
  igniteArea(point, radius),
}
```

---

## Ballistics + anatomy contract (v2)

Bullets are **real projectile entities**, not raycasts. `src/ballistics.js` owns them.

```js
import { fireBullet, BULLETS } from './ballistics.js';
fireBullet({
  origin, dir,            // muzzle world position + normalized direction
  speed: 780,             // m/s
  mass: 0.008,            // kg
  caliber: 0.0079,        // metres
  damage: 40,             // baseline at full energy
  shooter: weaponEntity,  // never hit the gun that fired it
  kind: 'bullet' | 'pellet' | 'nail' | 'harpoon' | 'rocket' | 'plasma',
});
```

A bullet that hits something calls:
```js
hit.entity.damage(amount, {
  type: 'bullet', point, normal,
  dir,            // normalized travel direction at impact
  energy,         // joules remaining — drives wound severity
  caliber,        // metres
  penetrated,     // true if it punched through and kept going
  source,         // the weapon entity
});
```

`ragdoll.js` reads `info.point` + `info.dir` + `info.energy` to resolve **which organ or bone**
was struck. Organ hits are the lethality model: brain and heart are near-instant, lungs suffocate,
a severed spine paralyses, a nicked artery bleeds out fast, and a bullet that only finds meat is
survivable. Anatomy lives in `src/anatomy.js`.

`Game.anatomy` is published by main.js for cross-module use. Null-guard it.

## Feel targets
- 60 fps with ~10 ragdolls + 150 props on a mid GPU.
- Lighting: soft shadows, physically-plausible tone mapping, ambient occlusion look, coloured environments.
- Ragdolls flail, limbs break/sever, blood sprays and pools, bodies burn and char, electricity makes them spasm.
- Loads of items: guns, melee, explosives, machines, contraptions, building blocks.
