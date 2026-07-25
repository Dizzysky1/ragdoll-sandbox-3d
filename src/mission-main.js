// NIGHTFALL — integration layer for the assassin mission mode.
// Boots the shared engine, generates a district, and runs the mission loop.
import * as THREE from 'three';
import { Game } from './game.js';
import { initPhysics, stepPhysics, entities, CFG, clearWorld } from './physics.js';
import { initRender, renderFrame, setEnvironment, onResize, addDynamicLight } from './render.js';
import { initEffects, updateEffects, FX } from './effects.js';
import { initAudio, Audio } from './audio.js';
import { updateSystems, Systems } from './systems.js';
import { AnatomyAPI } from './anatomy.js';
import { updateBallistics } from './ballistics.js';
import { spawnHuman, updateRagdolls } from './ragdoll.js';
import { gib, sever, updateGore } from './gore.js';
import { spawnItem } from './items/index.js';

import { generateCity, disposeCity } from './city/generator.js';
import { updateBreakables } from './city/breakable.js';
import * as Lighting from './city/lighting.js';
import { Player } from './mission/player.js';
import { AI, updateAI } from './mission/ai.js';
import { Mission } from './mission/mission.js';
import { initHUD, updateHUD } from './mission/hud.js';
import { initMissionUI } from './mission/loadout.js';

const canvas = document.getElementById('view');
const bootStatus = document.getElementById('boot-status');
const setStatus = (s) => { if (bootStatus) bootStatus.textContent = s; };

let city = null;

async function boot() {
  setStatus('starting physics…');
  await initPhysics();

  setStatus('building renderer…');
  const { scene, camera, renderer } = initRender(canvas);
  Game.scene = scene; Game.camera = camera; Game.renderer = renderer;

  setStatus('waking the city…');
  initEffects(); Game.fx = FX;
  initAudio(); Game.audio = Audio;
  Game.systems = Systems;
  Game.anatomy = AnatomyAPI;
  Game.addDynamicLight = (c, i, d, l) => addDynamicLight(c, i, d, l);
  Game.gib = (limb) => gib(limb);
  Game.sever = (r, n, p) => sever(r, n, p);
  Game.spawnHuman = (p, o) => spawnHuman(p, o);
  Game.spawnItem = (k, p, o) => spawnItem(k, p, o);

  Game.player = Player;
  Game.ai = AI;
  Game.mission = Mission;

  setStatus('drawing up the contract…');
  // initHUD publishes Game.hud (setPrompt, toast, …) — never reassign it, interact.js reads it.
  initHUD(document.getElementById('hud-root'));
  initMissionUI(document.getElementById('menu-root'));

  // Mission asks us to build a district when a contract starts.
  Mission.buildWorld = (seed, loadout) => buildDistrict(seed, loadout);
  Mission.teardownWorld = () => teardownDistrict();

  window.addEventListener('resize', () => onResize());
  window.addEventListener('keydown', onKey);

  document.body.classList.add('booted');
  window.Game = Game;
  requestAnimationFrame(loop);

  Mission.newContract();   // straight into the briefing
}

function buildDistrict(seed, loadout) {
  teardownDistrict();
  setEnvironment('city_night');
  city = generateCity(seed);
  Game.city = city;
  Game.nav = city.nav || (city.findPath ? { findPath: (a, b) => city.findPath(a, b) } : null);
  Lighting.initLighting?.(city);

  // The briefing is what the player actually read, so it wins on naming.
  const briefed = Mission.contract && Mission.contract.district;
  if (briefed) city.name = typeof briefed === 'string' ? briefed : (briefed.name || city.name);

  const spawn = city.spawns?.player?.[0] || { x: 0, y: 1, z: 0 };
  Player.spawn(spawn);
  safe(() => equipLoadout(loadout));
  safe(() => populate(city));      // never let one failure abort the district
  return city;
}

// Mission.loadout is a structured kit; the inventory wants engine ITEMS keys.
// `ids` are loadout ids ('pistol_supp'), `keys`/`items[].itemKey` are engine keys ('pistol').
function equipLoadout(loadout) {
  if (!loadout || !Player.inventory?.set) return;
  const keys = Array.isArray(loadout)
    ? loadout
    : loadout.keys || (loadout.items || []).map((i) => i.itemKey).filter(Boolean);
  if (keys.length) Player.inventory.set(keys);
}

// Guards and civilians. The city hands us spawn points but nothing lives there until
// we fill them in. Capped so the whole district stays inside the frame budget.
const MAX_GUARDS = 12;
const MAX_CIVILIANS = 8;

function populate(city) {
  const guards = (city.spawns?.guards || []).slice(0, MAX_GUARDS);
  const civilians = (city.spawns?.civilians || []).slice(0, MAX_CIVILIANS);
  let spawned = 0;

  for (const p of guards) {
    try { if (AI.spawnGuard(toVec(p))) spawned++; } catch (e) { console.warn('guard spawn', e); }
  }
  for (const p of civilians) {
    try { if (AI.spawnCivilian(toVec(p))) spawned++; } catch (e) { console.warn('civilian spawn', e); }
  }
  return spawned;
}

function toVec(p) {
  // spawn points may be Vector3 or plain objects; ragdolls want a little clearance
  return { x: p.x, y: (p.y ?? 0) + 0.1, z: p.z };
}

function teardownDistrict() {
  if (!city) return;
  Lighting.disposeLighting?.();
  Player.dispose?.();
  AI.clear?.();
  disposeCity(city);
  city = null;
  Game.city = null;
  clearWorld((e) => false);
}

function onKey(e) {
  if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName)) return;
  if (e.key === 'F2') { e.preventDefault(); AnatomyAPI.toggleXray(); }
}

// ── frame loop ───────────────────────────────────────────────────────────────
let last = performance.now();
let fpsAccum = 0, fpsFrames = 0;

function loop(now) {
  requestAnimationFrame(loop);
  let dt = (now - last) / 1000;
  last = now;
  if (dt > 0.25) dt = 0.25;

  fpsAccum += dt; fpsFrames++;
  if (fpsAccum >= 0.4) {
    Game.stats.fps = Math.round(fpsFrames / fpsAccum);
    Game.stats.bodies = entities.size;
    fpsAccum = 0; fpsFrames = 0;
  }

  const playing = Mission.state === 'playing' && !Game.paused;
  if (playing) {
    stepPhysics(dt);
    const sdt = dt * CFG.timeScale;
    for (const e of entities.values()) {
      if (e.onUpdate && !e.removed) {
        try { e.onUpdate(sdt); } catch (err) { console.warn('onUpdate', e.name, err); e.onUpdate = null; }
      }
    }
    safe(() => updateBallistics(sdt));
    safe(() => updateSystems(sdt));
    safe(() => updateRagdolls(sdt));
    safe(() => updateGore(sdt));
    safe(() => updateBreakables(sdt));
    safe(() => Player.update(sdt));      // drives the camera itself
    safe(() => updateAI(sdt));
    safe(() => Lighting.updateLighting?.(sdt));
    safe(() => Mission.update?.(sdt));
  }

  safe(() => updateEffects(playing ? dt * CFG.timeScale : 0));
  safe(() => updateHUD(dt));
  renderFrame(dt);
}

let errCount = 0;
function safe(fn) {
  try { fn(); } catch (e) { if (errCount++ < 20) console.error(e); }
}

boot().catch((e) => {
  console.error(e);
  setStatus('failed to start: ' + e.message);
});
