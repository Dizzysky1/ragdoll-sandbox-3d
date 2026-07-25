// src/mission/hud.js — NIGHTFALL in-mission HUD.
//
// The screen belongs to the city, not to the interface. Everything here is either
// a stealth signal you cannot infer from the world (how close a guard is to being
// sure about you) or a number you would otherwise have to guess (rounds left).
// Nothing else is drawn.
//
// The detection meter is the centrepiece and escalates on three axes at once so it
// reads in peripheral vision: colour (grey ▸ amber ▸ orange ▸ red), shape (a closed
// ring opens into an aperture of four chevrons) and motion (still ▸ slow pulse ▸
// fast pulse ▸ shake). Its four bands are:
//
//     0.00 ─ 0.12   clear    — you are a shadow; the meter is almost invisible
//     0.12 ─ 0.45   noticed  — something moved and someone is looking
//     0.45 ─ 0.80   alert    — they are walking toward it
//     0.80 ─ 1.00   blown    — confirmed sighting
//
// Everything is read through `Game.*` with null guards, so the HUD renders happily
// against a half-booted world.
//
// Integration:
//   initHUD(document.getElementById('ui-root'));   // once
//   updateHUD(dt);                                 // every frame
//   Game.hud.setPrompt('Open door', 'E');          // player/interact module
//   Game.hud.setPrompt(null);

import * as THREE from 'three';
import { Game } from '../game.js';
import { raycast, world } from '../physics.js';

const NS_SVG = 'http://www.w3.org/2000/svg';

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = String(v);
      else if (k.slice(0, 2) === 'on' && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else el.setAttribute(k, String(v));
    }
  }
  for (const kid of kids.flat(3)) {
    if (kid == null || kid === false) continue;
    el.appendChild(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
function s(tag, attrs, ...kids) {
  const el = document.createElementNS(NS_SVG, tag);
  if (attrs) for (const k of Object.keys(attrs)) { if (attrs[k] != null) el.setAttribute(k, String(attrs[k])); }
  for (const kid of kids.flat(3)) { if (kid) el.appendChild(kid); }
  return el;
}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ── detection bands ──────────────────────────────────────────────────────────
export const DETECTION_BANDS = [
  { at: 0.00, id: 'clear', label: 'CLEAR' },
  { at: 0.12, id: 'notice', label: 'NOTICED' },
  { at: 0.45, id: 'alert', label: 'SUSPECT' },
  { at: 0.80, id: 'blown', label: 'SPOTTED' },
];

/** Which band a 0..1 detection value falls in. Exported so it can be tested directly. */
export function detectionBand(v) {
  const d = clamp(v || 0, 0, 1);
  let band = DETECTION_BANDS[0];
  for (const b of DETECTION_BANDS) if (d >= b.at) band = b;
  return band;
}

const ALERT_WORDS = ['CALM', 'SUSPICIOUS', 'SEARCHING', 'ALERTED'];
function alertNumber(v) {
  if (typeof v === 'number') return Math.round(clamp(v, 0, 3));
  const t = String(v || '').toLowerCase();
  if (t.indexOf('alert') === 0 || t === 'combat' || t === 'hunting') return 3;
  if (t.indexOf('search') === 0) return 2;
  if (t.indexOf('susp') === 0 || t.indexOf('invest') === 0) return 1;
  return 0;
}

// ── world ▸ screen ───────────────────────────────────────────────────────────
const _mvp = new THREE.Matrix4();
const _v4 = new THREE.Vector4();

function viewWidth(o) {
  if (o && o.width) return o.width;
  const c = Game.renderer?.domElement;
  if (c && c.clientWidth) return c.clientWidth;
  return (typeof window !== 'undefined' && window.innerWidth) || 1280;
}
function viewHeight(o) {
  if (o && o.height) return o.height;
  const c = Game.renderer?.domElement;
  if (c && c.clientHeight) return c.clientHeight;
  return (typeof window !== 'undefined' && window.innerHeight) || 720;
}

/**
 * Project a world point to CSS pixels. Uses the camera's own view-projection —
 * no renderer involvement — and reports points behind the camera with a flipped
 * direction so an off-screen arrow still points the right way.
 *
 * Returns {x, y, ndcX, ndcY, behind, onScreen, distance} or null.
 */
export function projectToScreen(world, opts) {
  const cam = (opts && opts.camera) || Game.camera;
  if (!cam || !world || !cam.projectionMatrix || !cam.matrixWorldInverse) return null;
  const w = viewWidth(opts), hgt = viewHeight(opts);
  _mvp.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
  _v4.set(world.x || 0, world.y || 0, world.z || 0, 1).applyMatrix4(_mvp);
  const cw = _v4.w;
  const behind = cw <= 1e-6;
  const inv = 1 / (behind ? (-cw || 1) : cw);
  const ndcX = _v4.x * inv;
  const ndcY = _v4.y * inv;
  const camPos = cam.position || { x: 0, y: 0, z: 0 };
  const dx = (world.x || 0) - camPos.x, dy = (world.y || 0) - camPos.y, dz = (world.z || 0) - camPos.z;
  return {
    x: (ndcX * 0.5 + 0.5) * w,
    y: (-ndcY * 0.5 + 0.5) * hgt,
    ndcX, ndcY, behind,
    onScreen: !behind && Math.abs(ndcX) <= 1 && Math.abs(ndcY) <= 1,
    distance: Math.sqrt(dx * dx + dy * dy + dz * dz),
    width: w, height: hgt,
  };
}

// ── build ────────────────────────────────────────────────────────────────────

const RING_R = 30;
const RING_C = 2 * Math.PI * RING_R;

const ui = {
  root: null, el: null,
  detect: null, ring: null, apertureG: null, band: null, alert: null,
  marker: null, markerDist: null, markerLabel: null, markerArrow: null,
  noiseWrap: null, noiseBars: [],
  lightWrap: null, lightFill: null, lightWord: null,
  health: null, healthFill: null, healthNum: null,
  ammo: null, ammoNow: null, ammoMax: null, ammoName: null,
  prompt: null, promptKey: null, promptText: null,
  compass: null, compassTicks: [],
  objective: null, toasts: null, damage: null,
};

const last = {};
function setText(el, v) { if (el && last[el._k] !== v) { last[el._k] = v; el.textContent = v; } }
let keySerial = 0;
function keyed(el) { el._k = 'k' + (keySerial++); return el; }

function buildDetector() {
  const ring = s('circle', {
    class: 'nf-ring-fill', cx: 40, cy: 40, r: RING_R, fill: 'none',
    'stroke-width': 3, 'stroke-linecap': 'round',
    'stroke-dasharray': RING_C, 'stroke-dashoffset': RING_C,
    transform: 'rotate(-90 40 40)',
  });
  const aperture = s('g', { class: 'nf-aperture' });
  for (let i = 0; i < 4; i++) {
    const a = 45 + i * 90;
    aperture.appendChild(s('path', {
      class: 'nf-chev', d: 'M-7 4 L0 -3 L7 4',
      transform: 'rotate(' + a + ' 0 0) translate(0 -18)',
    }));
  }
  const g = s('svg', { class: 'nf-detect-svg', viewBox: '0 0 80 80' },
    s('circle', { class: 'nf-ring-track', cx: 40, cy: 40, r: RING_R, fill: 'none', 'stroke-width': 3 }),
    ring,
    s('g', { transform: 'translate(40 40)' },
      s('path', { class: 'nf-core', d: 'M0 -6 L6 0 L0 6 L-6 0 Z' }),
      aperture,
    ),
  );
  ui.ring = ring;
  ui.apertureG = aperture;
  ui.band = keyed(h('div', { class: 'nf-detect-band', text: 'CLEAR' }));
  ui.alert = keyed(h('div', { class: 'nf-detect-alert', text: 'CALM' }));
  // the dial is what pulses/shakes — the labels under it must stay still and legible
  ui.detect = h('div', { class: 'nf-detect s-clear' },
    h('div', { class: 'nf-detect-dial' }, g), ui.band, ui.alert);
  return h('div', { class: 'nf-centre' }, ui.detect);
}

function buildMarker() {
  ui.markerDist = keyed(h('span', { class: 'nf-mk-dist', text: '' }));
  ui.markerLabel = keyed(h('span', { class: 'nf-mk-label', text: '' }));
  ui.markerArrow = s('svg', { class: 'nf-mk-arrow', viewBox: '0 0 24 24' },
    s('path', { d: 'M12 3 L20 20 L12 15 L4 20 Z' }));
  ui.marker = h('div', { class: 'nf-marker hidden' },
    s('svg', { class: 'nf-mk-glyph', viewBox: '0 0 24 24' },
      s('path', { class: 'nf-mk-diamond', d: 'M12 2 L22 12 L12 22 L2 12 Z' }),
      s('path', { class: 'nf-mk-inner', d: 'M12 7 L17 12 L12 17 L7 12 Z' })),
    ui.markerArrow,
    h('span', { class: 'nf-mk-text' }, ui.markerLabel, ui.markerDist),
  );
  return ui.marker;
}

function buildCompass() {
  const strip = h('div', { class: 'nf-compass-strip' });
  ui.compassTicks = [];
  for (let deg = 0; deg < 360; deg += 15) {
    const major = deg % 45 === 0;
    const label = deg % 90 === 0 ? ['N', 'E', 'S', 'W'][deg / 90]
      : major ? ['', 'NE', '', 'SE', '', 'SW', '', 'NW'][deg / 45] : '';
    const el = h('span', { class: 'nf-ctick' + (major ? ' major' : '') + (label === 'N' ? ' north' : '') },
      h('i', {}), label ? h('b', { text: label }) : null);
    strip.appendChild(el);
    ui.compassTicks.push({ deg, el });
  }
  ui.compass = h('div', { class: 'nf-compass' }, strip, h('div', { class: 'nf-compass-pin' }));
  return ui.compass;
}

function buildNoise() {
  ui.noiseBars = [];
  const bars = h('div', { class: 'nf-noise-bars' });
  for (let i = 0; i < 5; i++) { const b = h('i', {}); bars.appendChild(b); ui.noiseBars.push(b); }
  ui.noiseWrap = h('div', { class: 'nf-noise' },
    h('span', { class: 'nf-mini-l', text: 'NOISE' }), bars);

  ui.lightFill = h('i', { class: 'nf-light-fill' });
  ui.lightWord = keyed(h('b', { class: 'nf-light-word', text: 'SHADOW' }));
  ui.lightWrap = h('div', { class: 'nf-light' },
    h('span', { class: 'nf-mini-l', text: 'LIGHT' }),
    h('span', { class: 'nf-light-bar' }, ui.lightFill),
    ui.lightWord);

  return h('div', { class: 'nf-signals' }, ui.noiseWrap, ui.lightWrap);
}

function buildVitals() {
  ui.healthFill = h('i', { class: 'nf-hp-fill' });
  ui.healthNum = keyed(h('b', { class: 'nf-hp-num', text: '100' }));
  ui.health = h('div', { class: 'nf-hp' },
    h('span', { class: 'nf-mini-l', text: 'VITALS' }),
    h('span', { class: 'nf-hp-bar' }, ui.healthFill),
    ui.healthNum);
  return ui.health;
}

function buildAmmo() {
  ui.ammoNow = keyed(h('b', { class: 'nf-ammo-now', text: '—' }));
  ui.ammoMax = keyed(h('em', { class: 'nf-ammo-max', text: '' }));
  ui.ammoName = keyed(h('span', { class: 'nf-ammo-name', text: 'unarmed' }));
  ui.ammo = h('div', { class: 'nf-ammo' },
    ui.ammoName,
    h('span', { class: 'nf-ammo-count' }, ui.ammoNow, ui.ammoMax));
  return ui.ammo;
}

function buildPrompt() {
  ui.promptKey = keyed(h('kbd', { class: 'nf-prompt-key', text: 'E' }));
  ui.promptText = keyed(h('span', { class: 'nf-prompt-text', text: '' }));
  ui.prompt = h('div', { class: 'nf-prompt hidden' }, ui.promptKey, ui.promptText);
  return ui.prompt;
}

/** Mount the HUD. Safe to call twice — the previous one is removed. */
export function initHUD(rootEl) {
  disposeHUD();
  ui.root = rootEl || document.body;
  ui.objective = keyed(h('div', { class: 'nf-objective', text: '' }));
  ui.toasts = h('div', { class: 'nf-toasts' });

  ui.damage = h('div', { class: 'nf-damage' });
  ui.el = h('div', { class: 'nf-hud' },
    ui.damage,
    buildCompass(),
    ui.objective,
    ui.toasts,
    buildDetector(),
    h('div', { class: 'nf-cross' }),
    buildMarker(),
    h('div', { class: 'nf-corner nf-bl' }, buildVitals(), buildNoise()),
    h('div', { class: 'nf-corner nf-br' }, buildAmmo()),
    buildPrompt(),
  );
  ui.root.appendChild(ui.el);
  publishHud();
  HUD.el = ui.el;
  updateHUD(0);
  return ui.el;
}

/**
 * `Game.hud` is the HUD. It is published as an accessor rather than a plain field
 * because callers (mission-main.js among them) assign extra helpers onto the slot
 * after boot — absorbing those instead of being replaced by them keeps setPrompt(),
 * toast() and flashAlert() alive for interact.js and mission.js.
 */
function publishHud() {
  try {
    Object.defineProperty(Game, 'hud', {
      configurable: true,
      enumerable: true,
      get: () => HUD,
      set: (v) => { if (v && v !== HUD && typeof v === 'object') Object.assign(HUD, v); },
    });
  } catch (err) {
    Game.hud = HUD;
  }
}

export function disposeHUD() {
  if (ui.el && ui.el.parentNode) ui.el.parentNode.removeChild(ui.el);
  ui.el = null;
  try { delete Game.hud; } catch (err) { /* non-configurable */ }
  if (Game.hud === HUD) Game.hud = null;
}

// ── per-frame ────────────────────────────────────────────────────────────────

let smoothDetect = 0;
let alertFlash = 0;
let damageFlash = 0;
let promptState = null;
let weaponKey = null;
const toasts = [];

/** Pretty name for an item key, taken from the kit the player actually chose. */
function nameForKey(key) {
  if (!key) return null;
  const items = Game.mission?.loadout?.items;
  if (Array.isArray(items)) {
    const e = items.find((i) => i.itemKey === key || i.id === key);
    if (e) return e.name;
  }
  return String(key).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function readWeapon() {
  const p = Game.player;
  if (!p) return null;
  const held = p.equipped || p.heldItem || p.weapon || null;
  const w = (held && held.userData && held.userData.weapon) || (held && held.ammo != null ? held : null) || p.weaponState || null;
  const name = (held && held.name) || p.weaponName || (w && w.name) || nameForKey(weaponKey);
  return { w, name, held };
}

export function updateHUD(dt) {
  if (!ui.el) return;
  const step = (typeof dt === 'number' && dt > 0) ? Math.min(dt, 0.2) : 0;

  // the HUD only exists while a contract is running
  const mstate = Game.mission?.state;
  const live = !mstate || mstate === 'playing';
  ui.el.classList.toggle('nf-off', !live);
  if (!live) return;

  // ── detection ──
  const raw = clamp(Game.ai?.detection ?? 0, 0, 1);
  // ease up fast, fall away slowly: being noticed should feel abrupt, cooling off should not
  const k = raw > smoothDetect ? 1 - Math.pow(0.0001, step || 0.016) : 1 - Math.pow(0.35, step || 0.016);
  smoothDetect += (raw - smoothDetect) * (step ? clamp(k, 0, 1) : 1);
  const d = clamp(smoothDetect, 0, 1);
  const band = detectionBand(raw);
  ui.ring.setAttribute('stroke-dashoffset', String(RING_C * (1 - d)));
  ui.apertureG.setAttribute('transform', 'scale(' + (1 + d * 0.85).toFixed(3) + ') rotate(' + (d * 45).toFixed(1) + ')');
  const cls = 'nf-detect s-' + band.id + (alertFlash > 0 ? ' flash' : '');
  if (ui.detect.className !== cls) ui.detect.className = cls;
  ui.detect.style.setProperty('--nf-d', d.toFixed(3));
  setText(ui.band, band.label);
  if (alertFlash > 0) alertFlash -= step;

  const alertN = alertNumber(Game.ai?.alertLevel);
  setText(ui.alert, ALERT_WORDS[alertN] || ALERT_WORDS[0]);
  ui.alert.className = 'nf-detect-alert a' + alertN;

  // ── objective line ──
  setText(ui.objective, Game.mission?.objectiveLine?.() || '');

  // ── target / extraction marker ──
  updateMarker();

  // ── noise ──
  const noise = clamp(Game.player?.noiseLevel ?? 0, 0, 1);
  for (let i = 0; i < ui.noiseBars.length; i++) {
    const on = noise > (i + 0.35) / ui.noiseBars.length;
    const want = 'nf-nb' + (on ? ' on' : '') + (on && i >= 3 ? ' hot' : '');
    if (ui.noiseBars[i].className !== want) ui.noiseBars[i].className = want;
  }

  // ── light exposure ──
  const lx = clamp(Game.player?.lightExposure ?? 0, 0, 1);
  ui.lightFill.style.width = (lx * 100).toFixed(1) + '%';
  const lw = lx < 0.22 ? 'SHADOW' : lx < 0.55 ? 'DIM' : lx < 0.8 ? 'LIT' : 'EXPOSED';
  setText(ui.lightWord, lw);
  const lcls = 'nf-light ' + (lx < 0.22 ? 'safe' : lx < 0.55 ? 'ok' : lx < 0.8 ? 'warn' : 'bad');
  if (ui.lightWrap.className !== lcls) ui.lightWrap.className = lcls;

  // ── vitals ──
  const p = Game.player;
  const maxHp = (p && p.maxHealth) || 100;
  const hp = clamp((p && typeof p.health === 'number') ? p.health : maxHp, 0, maxHp);
  const hf = hp / maxHp;
  ui.healthFill.style.width = (hf * 100).toFixed(1) + '%';
  ui.healthFill.className = 'nf-hp-fill' + (hf < 0.3 ? ' crit' : hf < 0.6 ? ' warn' : '');
  setText(ui.healthNum, String(Math.round(hp)));

  // ── ammo ──
  const wp = readWeapon();
  if (wp && wp.w && typeof wp.w.ammo === 'number' && Number.isFinite(wp.w.ammo)) {
    setText(ui.ammoNow, String(Math.max(0, Math.round(wp.w.ammo))));
    setText(ui.ammoMax, '/' + (wp.w.maxAmmo ?? wp.w.ammo));
    ui.ammo.className = 'nf-ammo' + (wp.w.reloading > 0 ? ' reloading' : (wp.w.ammo <= 0 ? ' empty' : ''));
  } else {
    setText(ui.ammoNow, wp && wp.held ? '∞' : '—');
    setText(ui.ammoMax, '');
    ui.ammo.className = 'nf-ammo';
  }
  setText(ui.ammoName, (wp && wp.name) || 'unarmed');

  // ── compass ──
  updateCompass();

  // ── damage vignette ──
  if (damageFlash > 0) {
    damageFlash = Math.max(0, damageFlash - (step || 0.016) * 1.9);
    ui.damage.style.opacity = damageFlash.toFixed(3);
  } else if (ui.damage.style.opacity !== '0') {
    ui.damage.style.opacity = '0';
  }

  // ── toasts ──
  for (let i = toasts.length - 1; i >= 0; i--) {
    toasts[i].t -= step;
    if (toasts[i].t <= 0) { toasts[i].el.remove(); toasts.splice(i, 1); }
  }
}

const _wdir = new THREE.Vector3();

function updateCompass() {
  const cam = Game.camera;
  if (!cam || !ui.compassTicks.length) return;
  try { cam.getWorldDirection(_wdir); } catch (err) { return; }
  const yaw = Math.atan2(_wdir.x, -_wdir.z) * 180 / Math.PI;   // 0° = -Z = north
  const half = 60;               // degrees visible either side
  for (const t of ui.compassTicks) {
    let delta = t.deg - yaw;
    delta = ((delta + 180) % 360 + 360) % 360 - 180;
    if (Math.abs(delta) > half) { if (t.el.style.display !== 'none') t.el.style.display = 'none'; continue; }
    if (t.el.style.display === 'none') t.el.style.display = '';
    const f = delta / half;                       // -1..1
    t.el.style.left = (50 + f * 50).toFixed(2) + '%';
    t.el.style.opacity = (1 - Math.abs(f) * 0.75).toFixed(2);
  }
}

function updateMarker() {
  const mk = ui.marker;
  const want = Game.mission?.markerTarget?.();
  if (!want || !want.position || !Game.camera) { if (!mk.classList.contains('hidden')) mk.classList.add('hidden'); return; }
  const pr = projectToScreen(want.position);
  if (!pr) { mk.classList.add('hidden'); return; }
  mk.classList.remove('hidden');

  const w = pr.width, hgt = pr.height;
  const cx = w * 0.5, cy = hgt * 0.5;
  let x = pr.x, y = pr.y, edge = false;
  const pad = 46;
  if (!pr.onScreen) {
    // Pin it to the edge of a padded rectangle, pointing the way you have to turn.
    edge = true;
    let vx = pr.x - cx, vy = pr.y - cy;
    if (pr.behind) { vx = -vx; vy = -vy; }
    if (!vx && !vy) vy = -1;
    const maxX = Math.max(1, cx - pad), maxY = Math.max(1, cy - pad);
    const scale = Math.min(maxX / Math.max(Math.abs(vx), 1e-6), maxY / Math.max(Math.abs(vy), 1e-6));
    x = clamp(cx + vx * scale, pad, w - pad);
    y = clamp(cy + vy * scale, pad, hgt - pad);
    ui.markerArrow.style.transform = 'rotate(' + (Math.atan2(vy, vx) * 180 / Math.PI + 90).toFixed(1) + 'deg)';
  }
  mk.style.transform = 'translate(' + Math.round(x) + 'px,' + Math.round(y) + 'px)';

  const occluded = isOccluded(want.position);
  const cls = 'nf-marker' + (edge ? ' edge' : '') + (occluded ? ' occluded' : '')
    + (want.kind === 'exfil' ? ' exfil' : '');
  if (mk.className !== cls) mk.className = cls;
  setText(ui.markerLabel, want.label || '');
  setText(ui.markerDist, pr.distance != null ? Math.round(pr.distance) + ' m' : '');
}

// Occlusion: one ray, ten times a second — enough for the marker to fade in and out
// as the target passes behind a wall, cheap enough to ignore.
const _from = new THREE.Vector3();
const _dir = new THREE.Vector3();
let occT = 0, occState = false, occFails = 0;
function isOccluded(worldPos) {
  const cam = Game.camera;
  const cast = Game.raycast || raycast;
  if (!cam || occFails > 3 || typeof cast !== 'function' || (cast === raycast && !world)) return false;
  const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
  if (now - occT < 100) return occState;
  occT = now;
  try {
    _from.copy(cam.position);
    _dir.set(worldPos.x - _from.x, worldPos.y - _from.y, worldPos.z - _from.z);
    const len = _dir.length();
    if (len < 1.2) { occState = false; return occState; }
    _dir.divideScalar(len);
    occState = !!cast(_from, _dir, len - 0.8, null);
  } catch (err) { occFails++; occState = false; }
  return occState;
}

// ── public surface ───────────────────────────────────────────────────────────

export const HUD = {
  el: null,
  projectToScreen,
  detectionBand,

  /** Interaction prompt. `setPrompt(null)` clears it. */
  setPrompt(text, key) {
    if (!ui.prompt) return;
    const t = text == null || text === '' ? null : String(text);
    const k = key ? String(key) : 'E';
    if (promptState === t + '|' + k) return;
    promptState = t + '|' + k;
    if (!t) { ui.prompt.classList.add('hidden'); return; }
    ui.promptText.textContent = t;
    ui.promptKey.textContent = k;
    ui.prompt.classList.remove('hidden');
  },
  clearPrompt() { HUD.setPrompt(null); },

  /** Short-lived line under the compass. */
  toast(msg, seconds) {
    if (!ui.toasts || !msg) return;
    const el = h('div', { class: 'nf-toast', text: String(msg) });
    ui.toasts.appendChild(el);
    toasts.push({ el, t: seconds || 2.6 });
    while (toasts.length > 4) { const old = toasts.shift(); old.el.remove(); }
  },

  /** Called when a sighting is confirmed — one hard visual beat. */
  flashAlert() { alertFlash = 0.5; },

  /** player.js: the equipped item changed. Gives the ammo block its label. */
  setWeapon(itemKey) { weaponKey = itemKey || null; },

  /** player.js: took a hit. Red vignette, scaled by how much it hurt. */
  onPlayerDamage(amount) {
    damageFlash = clamp(Math.max(damageFlash, (amount || 0) / 45), 0.12, 1);
    if (ui.damage) ui.damage.style.opacity = damageFlash.toFixed(3);
  },

  setVisible(v) { if (ui.el) ui.el.classList.toggle('nf-off', !v); },

  /** Test/inspection hook: the live element map. */
  _ui: ui,
};

export default HUD;
