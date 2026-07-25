// Shared service hub. Every module imports this instead of importing each other,
// which keeps the dependency graph acyclic. main.js fills the fields in at boot.
import * as THREE from 'three';
import { createEntity as _createEntity, removeEntity } from './physics.js';

export const Game = {
  scene: null,
  camera: null,
  renderer: null,
  cameraCtl: null,
  fx: null,        // effects.js
  audio: null,     // audio.js
  systems: null,   // systems.js (fire / electricity / explosions)
  ui: null,        // ui.js
  tools: null,     // tools.js
  ragdolls: [],
  paused: false,
  slowmo: false,
  stats: { fps: 0, bodies: 0 },

  // Create a physics entity AND add its visual to the scene. Use this everywhere.
  createEntity(opts) {
    const e = _createEntity(opts);
    if (Game.scene && e.object3d) Game.scene.add(e.object3d);
    return e;
  },
  remove(e) { removeEntity(e); },

  // Convenience: world-space point under the mouse ray at a given distance
  tmpV: new THREE.Vector3(),
};

export default Game;
