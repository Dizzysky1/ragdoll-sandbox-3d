# RAGDOLL SANDBOX 3D

A People-Playground-style physics sandbox, in 3D. Three.js + Rapier3D, no game engine.

```bash
npm install
npm run dev      # http://localhost:3014
```

## What's in it

**Ragdolls.** 17 jointed body parts with real muscle simulation — a living human stands, staggers,
gets knocked over and hauls itself back up. Kill it and the muscles decay over half a second and it
goes completely limp. Vitals are health, consciousness, blood level, pain and stun; damage to the
head counts triple, arms count half. Limbs bleed, sever, char and burn, and spasm under electricity.
Bleed out and you die about six seconds after losing a limb.

**100 items** across 8 categories: building blocks, melee weapons, 16 guns, explosives, machines,
nature, vehicles and people. Guns raycast, recoil and run dry. Melee damage scales with sharpness
and swing speed. Turrets track the nearest living human. Cars drive with the arrow keys.

**Materials matter.** 14 of them — flesh, bone, wood, steel, glass, ice, rubber, concrete, gold,
explosive, fuel — each with its own density, hardness, toughness, brittleness, flammability and
conductivity. Glass shatters, steel dents, wood burns, ice is frictionless, and only conductive
things carry a current.

**Simulation systems.** Fire spreads by heating neighbours, so a burning crate can take out a wooden
floor and then the person standing on it. Electricity conducts between touching conductive bodies.
Explosions do line-of-sight checks and gib anything close to the centre.

## Controls

| | |
|---|---|
| Left mouse | Use the active tool |
| Right / middle drag | Orbit / pan the camera |
| `V` | Toggle orbit and fly camera (`WASD`, `Q`/`E`, shift to sprint) |
| `1`–`0` | Switch tool |
| `Ctrl` or `Enter` | Fire the held or selected weapon / toggle a machine |
| `Space` | Pause · `T` slow motion · `N` next environment · `O` mute |
| `H` | Help with the full keybind list |

Tools: grab, spawn, select, delete, freeze, ignite, shock, heal, weld, rope, force, wind, paint.

## Architecture

Modules never import each other. They import `game.js`, which is a hub of service references that
`main.js` fills in at boot — so every feature area could be built independently against the contract
in `API.md`.

| File | Owns |
|---|---|
| `physics.js` | Rapier world, the `Entity` type, joints, raycasts, impact events, stepping |
| `materials.js` | Physical material table |
| `game.js` | Shared service hub |
| `render.js` / `camera.js` | Lighting, sky, shadows, post-processing, orbit + fly camera |
| `ragdoll.js` / `gore.js` | Humans, muscles, vitals, bleeding, severing, gibbing |
| `items/` | The 100-item catalogue and all weapon/machine/vehicle behaviour |
| `ui.js` / `tools.js` | Palette, toolbar, property panel, and all mouse tools |
| `effects.js` / `audio.js` / `systems.js` | Particles and decals, synthesized sound, fire/electricity/explosions |
| `main.js` | Boot, frame loop, starting scene |

Two things are load-bearing and easy to break:

- **Collision events are buffered and dispatched after `world.step()`.** Calling back into Rapier
  from inside its own drain callback trips its re-entrancy guard.
- **A removed `Entity` keeps a no-op `DEAD_RB` stub in place of its rigid body.** Stale references
  are unavoidable across this many systems; without the stub they reach into freed WASM memory and
  trap.

Sound and particles are entirely procedural. There are no asset files in this project.
