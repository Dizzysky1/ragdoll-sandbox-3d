// Integration layer: boots every subsystem, owns the frame loop, builds the starting scene.
import * as THREE from 'three';
import { Game } from './game.js';
import { initPhysics, stepPhysics, entities, CFG } from './physics.js';
import { initRender, renderFrame, setEnvironment, ENVIRONMENTS, onResize, addDynamicLight } from './render.js';
import { CameraController } from './camera.js';
import { initEffects, updateEffects, FX } from './effects.js';
import { initAudio, Audio } from './audio.js';
import { updateSystems, Systems } from './systems.js';
import { spawnHuman, updateRagdolls } from './ragdoll.js';
import { gib, sever, updateGore } from './gore.js';
import { spawnItem, ITEMS } from './items/index.js';
import { initUI, updateUI, toast } from './ui.js';
import { initTools, Tools, TOOLS } from './tools.js';

const canvas = document.getElementById('view');
const bootStatus = document.getElementById('boot-status');
const setStatus = (s) => { if (bootStatus) bootStatus.textContent = s; };

let envIndex = 0;

async function boot() {
  setStatus('starting physics…');
  await initPhysics();

  setStatus('building renderer…');
  const { scene, camera, renderer } = initRender(canvas);
  Game.scene = scene; Game.camera = camera; Game.renderer = renderer;
  Game.cameraCtl = new CameraController(camera, renderer.domElement);

  setStatus('spawning effects…');
  initEffects();
  Game.fx = FX;
  initAudio();
  Game.audio = Audio;
  Game.systems = Systems;

  // hooks the feature modules expect from the integrator
  Game.addDynamicLight = (color, intensity, distance, life) => addDynamicLight(color, intensity, distance, life);
  Game.gib = (limb) => gib(limb);
  Game.sever = (rag, name, pt) => sever(rag, name, pt);
  Game.spawnHuman = (position, opts) => spawnHuman(position, opts);
  Game.spawnItem = (key, pos, opts) => spawnItem(key, pos, opts);
  Game.toast = (m) => toast(m);
  Game.environments = ENVIRONMENTS;
  Game.setEnvironment = (name) => {
    if (name == null) {
      envIndex = (envIndex + 1) % ENVIRONMENTS.length;
      name = ENVIRONMENTS[envIndex].id;
    } else {
      const i = ENVIRONMENTS.findIndex((e) => e.id === name);
      if (i >= 0) envIndex = i;
    }
    setEnvironment(name);
    toast?.(`Environment: ${ENVIRONMENTS[envIndex]?.name ?? name}`);
    return name;
  };

  setStatus('wiring controls…');
  initTools(canvas);
  Game.tools = Tools;
  const uiApi = initUI();
  Game.ui = Object.assign({ toast, updateUI, typing: false }, uiApi || {});
  // vehicles.js suppresses its driving keys while this is true
  document.addEventListener('focusin', (e) => {
    Game.ui.typing = !!(e.target && e.target.matches('input, textarea, [contenteditable]'));
  });
  document.addEventListener('focusout', () => { Game.ui.typing = false; });

  setStatus('building the sandbox…');
  buildStartingScene();

  window.addEventListener('resize', () => onResize());
  window.addEventListener('keydown', onKey);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', () => { if (triggerHeld) { setTrigger(false); triggerHeld = false; } });

  document.body.classList.add('booted');
  window.Game = Game; // handy for the console
  requestAnimationFrame(loop);
}

function buildStartingScene() {
  // Physics ground. render.js draws the visible ground plane at y=0, so this body is invisible
  // and its top face sits exactly at y=0.
  Game.createEntity({
    shape: { type: 'box', size: [400, 4, 400] },
    position: { x: 0, y: -2, z: 0 },
    type: 'fixed', material: 'concrete', name: 'Ground', kind: 'static',
    mesh: new THREE.Group(),
    destructible: false,
  });

  const tries = [
    ['crate_wood', { x: -3.2, y: 0.6, z: -2 }],
    ['crate_wood', { x: -3.2, y: 1.8, z: -2 }],
    ['crate_metal', { x: 3.4, y: 0.6, z: -3 }],
    ['crate_glass', { x: 4.8, y: 0.6, z: -1.4 }],
    ['tnt_barrel', { x: 6.5, y: 0.8, z: 2 }],
    ['pistol', { x: 1.6, y: 0.4, z: 2.2 }],
    ['sledgehammer', { x: -1.6, y: 0.4, z: 2.2 }],
    ['ball_rubber', { x: 0.8, y: 3.5, z: -4 }],
  ];
  for (const [key, pos] of tries) {
    if (ITEMS[key]) { try { spawnItem(key, pos); } catch (e) { console.warn('spawn failed', key, e); } }
  }

  try {
    spawnHuman({ x: 0, y: 1.2, z: 0 });
    spawnHuman({ x: 2.2, y: 1.2, z: -1.5 });
  } catch (e) { console.warn('human spawn failed', e); }
}

// The entity a weapon trigger should act on: whatever the grab tool is holding,
// else the current selection.
function triggerTarget() {
  const g = TOOLS.find((t) => t.id === 'grab');
  const e = (g && g.body) || Tools.selection;
  return e && !e.removed ? e : null;
}

function setTrigger(on, alt) {
  const e = triggerTarget();
  if (!e) return false;
  const w = e.userData && e.userData.weapon;
  if (w) {
    if (alt && w.altFire) { if (on) w.altFire(); return true; }   // gravity gun pull, etc.
    if (w.setTrigger) w.setTrigger(on);
    else if (on && w.fire) w.fire();
    return true;
  }
  if (on) {
    const m = e.userData && e.userData.machine;
    if (m && m.toggle) { m.toggle(); return true; }
  }
  return false;
}

let triggerHeld = false;

function onKey(e) {
  if (Game.ui && Game.ui.typing) return;
  if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
  const k = e.key.toLowerCase();
  if (k === 'p') { Game.paused = !Game.paused; toast?.(Game.paused ? 'Paused' : 'Resumed'); }
  if (k === '\\') { Game.slowmo = !Game.slowmo; toast?.(Game.slowmo ? 'Slow motion' : 'Normal speed'); }
  if ((e.key === 'Control' || e.key === 'Enter') && !triggerHeld) {
    triggerHeld = setTrigger(true, e.shiftKey);   // shift = alternate fire
    if (triggerHeld) e.preventDefault();
  }
}

function onKeyUp(e) {
  if ((e.key === 'Control' || e.key === 'Enter') && triggerHeld) {
    setTrigger(false);
    triggerHeld = false;
  }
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

  CFG.timeScale = Game.slowmo ? 0.22 : 1;

  if (!Game.paused) {
    stepPhysics(dt);
    const sdt = dt * CFG.timeScale;
    for (const e of entities.values()) {
      if (e.onUpdate && !e.removed) {
        try { e.onUpdate(sdt); } catch (err) { console.warn('onUpdate', e.name, err); e.onUpdate = null; }
      }
    }
    safe(() => updateSystems(sdt));
    safe(() => updateRagdolls(sdt));
    safe(() => updateGore(sdt));
  }

  safe(() => Game.cameraCtl && Game.cameraCtl.update(dt));
  safe(() => Tools.update && Tools.update(dt));
  safe(() => updateEffects(Game.paused ? 0 : dt * CFG.timeScale));
  safe(() => updateUI(dt));
  renderFrame(dt);
}

let errCount = 0;
function safe(fn) {
  try { fn(); } catch (e) {
    if (errCount++ < 20) console.error(e);
  }
}

boot().catch((e) => {
  console.error(e);
  setStatus('failed to start: ' + e.message);
});
