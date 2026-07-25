# NIGHTFALL — assassin mission mode

A stealth assassination game built on the existing sandbox engine. Procedurally generated city
district every mission, one highlighted target, a loadout you pick before you go in, and a detection
system that punishes being seen. Doors, windows and locks are physical and breakable.

**Reuses the sandbox engine unchanged. These files are FROZEN — read them, never edit them:**
`src/physics.js`, `src/materials.js`, `src/game.js`, `src/ragdoll.js`, `src/gore.js`,
`src/anatomy.js`, `src/ballistics.js`, `src/effects.js`, `src/audio.js`, `src/systems.js`,
`src/items/*`. Read `API.md` first — it documents all of them.

The existing sandbox stays playable at `play.html`. The new game is `mission.html` +
`src/mission-main.js` (owned by the integrator). Nothing you write may break the sandbox.

Vanilla ES modules, `import * as THREE from 'three'`, three@0.163 + Rapier 0.14. No external assets
— every texture, sound and material is generated at runtime. That rule is absolute.

---

## Module ownership

| Area | Files |
|---|---|
| City generation + breakables | `src/city/generator.js`, `src/city/buildings.js`, `src/city/props.js`, `src/city/breakable.js`, `src/city/nav.js` |
| Stealth AI + detection | `src/mission/ai.js`, `src/mission/detection.js` |
| Player controller + interaction | `src/mission/player.js`, `src/mission/interact.js` |
| Mission flow, loadout, HUD | `src/mission/mission.js`, `src/mission/loadout.js`, `src/mission/hud.js`, `src/mission/mission.css` |
| Night lighting | `src/city/lighting.js` (+ additive changes to `src/render.js` only) |
| Integration | `mission.html`, `src/mission-main.js` — integrator only, do not write |

Cross-module access goes through `Game.*` (see `src/game.js`) and the `Mission` hub below.
Never import a sibling area's file directly; import only your own files, the frozen engine, and
`./mission/state.js` if the mission owner creates one.

---

## Shared hub

`src/mission-main.js` publishes these before the first frame. Null-guard everything (`Game.x?.y?.()`).

```js
Game.city      // CityMap from generator.js
Game.player    // Player from player.js
Game.ai        // AI module surface
Game.mission   // Mission from mission.js
Game.nav       // nav graph + findPath
```

## City contract — `src/city/generator.js`

```js
export function generateCity(seed, opts) // -> CityMap  (deterministic for a given seed)
export function disposeCity(city)
```
```js
CityMap = {
  seed, bounds: {min:{x,z}, max:{x,z}},
  buildings: [{ id, position, size, floors, rooms:[{center,size,type}], entrances:[{position,doorId}] }],
  doors:    [Breakable],     // hinged, some locked
  windows:  [Breakable],     // shatter
  lights:   [{position, color, intensity, radius, kind:'street'|'window'|'neon'|'interior'}],
  spawns:   { player:[Vector3], target:[Vector3], guards:[Vector3], civilians:[Vector3] },
  navGraph, cover: [{position, normal}],   // shadowed / concealed spots for the AI and the player
}
```
Requirements: streets and alleys, buildings with **enterable interiors** (rooms, corridors, stairs
between floors, rooftops), interior and exterior props, and a layout that always yields at least two
distinct routes to the target. Everything solid is a `Game.createEntity` fixed body. Budget: the
whole district must stay within a few thousand draw calls — **merge static geometry aggressively**
(one merged mesh per material per block) and only give separate entities to things that move, break
or are interacted with.

## Breakables — `src/city/breakable.js`

```js
export function makeDoor(opts)    // -> Breakable, hinged via revoluteJoint, optional lock
export function makeWindow(opts)  // -> Breakable, shatters into glass shards
export function updateBreakables(dt)
Breakable = { entity, kind:'door'|'window'|'wall', locked, open, broken,
              open(), close(), unlock(), damage(amount, info), burst(impulse) }
```
Doors swing on real hinges, can be locked, and can be **kicked or shot open** — accumulate impact
damage until the lock or the panel fails, then let it fly. Windows shatter into physical shards
(reuse the `glass` material and the existing brittle-shatter path in `systems.js`). Breaking
anything is **loud** — call `Game.ai?.noise?.(position, loudness)`.

## Detection — `src/mission/detection.js` + `src/mission/ai.js`

```js
export function updateAI(dt)
export function noise(position, loudness)          // gunshots, breaking glass, running
export function alarm(position)                     // full alert
export const AI = { agents, alertLevel, updateAI, noise, alarm, spawnGuard(pos, opts), spawnCivilian(pos) }
```
NPCs are existing `Ragdoll`s (`Game.spawnHuman`) driven by a state machine:
`patrol → suspicious → investigating → searching → alerted`. Each has a **vision cone** (fov, range,
line-of-sight raycast) whose effectiveness scales with the player's **light exposure**, movement
speed, crouch, and distance. Seeing the player fills a per-agent detection meter; it drains when
line of sight breaks. Guards hear noises and walk to investigate, **discover bodies and blood**, and
raise the alarm. Alerted guards hunt with the nav graph and shoot using the existing weapon items.
A guard killed silently and unseen must never trigger anything.

Publish a single global 0..1 `AI.detection` (the max over agents) for the HUD, plus `AI.alertLevel`.

## Player — `src/mission/player.js`

First-person, built on Rapier's `KinematicCharacterController` (`world.createCharacterController`,
`enableAutostep`, `enableSnapToGround`) — a capsule, never a dynamic body.
```js
export const Player = {
  spawn(position), update(dt), position, velocity,
  crouching, sprinting, noiseLevel, lightExposure,   // 0..1, read by detection.js
  health, alive, equip(itemKey), inventory, carrying,
}
```
WASD, mouse-look via pointer lock, `Shift` sprint, `Ctrl`/`C` crouch, `Space` jump, `E` interact,
`F` silent takedown from behind, `G` pick up / drop a body, `R` reload, `1..4` weapon slots,
LMB fire, RMB aim. Crouching and walking are quiet; sprinting is loud. Shooting uses the existing
`ballistics.js` via the equipped weapon item. Bodies can be **dragged and hidden** so guards don't
find them.

`lightExposure` is the single most important stealth signal: compute it from the city's light list
(distance + line of sight to each nearby light), so standing in shadow genuinely hides you.

## Mission — `src/mission/mission.js`, `loadout.js`, `hud.js`

```js
export const Mission = {
  state: 'briefing'|'loadout'|'playing'|'success'|'failed',
  target, objectives, seed, start(seed, loadout), abort(), restart(),
  onTargetKilled(), onPlayerDetected(), onPlayerKilled(),
}
```
Flow: **briefing** (district name, target dossier, seed) → **loadout** (pick from the existing
weapon catalogue in `src/items/weapons.js` — silenced pistol, sniper, knife, plus tools; weight or
slot limited, and loud weapons are a real trade-off) → **play** → **result** (time, shots fired,
detections, collateral, silent-kill bonus, letter grade). "New contract" reseeds and regenerates the
whole district.

HUD: objective marker on the target (visible through walls at reduced opacity), a **detection meter**
that fills as you're spotted, alert state, noise indicator, ammo, and a compass. Keep it minimal and
diegetic — no clutter. Match the existing dark/amber visual language.

## Lighting — `src/city/lighting.js`

Night city: sodium street lamps, lit windows, neon signs, moonlight, volumetric-ish fog. The mood is
the point — deep shadows you can actually hide in, warm pools of light you must cross. Shadow-casting
lights are expensive: cap them hard (a handful of shadow casters near the player, the rest unshadowed
point lights), and cull by distance. Add a `city_night` environment to `render.js` **additively** —
do not change the existing five environments or the sandbox will regress.

---

## Non-negotiables
- 60 fps with the full district, ~20 NPCs and the player. Measure it and report the number.
- No external assets. No TODOs, no stubs.
- `npx vite build` passes, and `play.html` (the sandbox) still works when you're done.
