// ─────────────────────────────────────────────────────────────────────────────
// NIGHT CITY LIGHTING — NIGHTFALL
//
// Owns every light in the district and the stealth system's read of "am I
// standing in the light?". In a stealth game played at night the lighting IS
// the level design, so this module is deliberately opinionated:
//
//   • sodium street lamps  — warm amber, downward cone, the pools you must cross
//   • lit windows          — cool interior spill leaking onto the pavement
//   • neon signs           — saturated, with a ballast flicker and buzz
//   • interior lights      — warm, small radius, inside rooms
//   • moonlight            — a cold low directional key (the `city_night`
//                            environment preset in render.js)
//   • fog + fake shafts    — so distance and light volume read at night
//
// THE BUDGET IS THE WHOLE DESIGN. Three.js is a forward renderer: every light
// that is *present in the scene graph and visible* costs a per-fragment loop
// iteration on every lit pixel, and changing how many there are recompiles every
// shader (a multi-hundred-millisecond hitch). So:
//
//   1. Two FIXED pools are allocated once and never resized: N shadow-casting
//      SpotLights and M unshadowed PointLights. They are permanently `visible`
//      and permanently `castShadow`-or-not. "Off" means `intensity = 0`, never
//      `visible = false` and never `castShadow = false` — either of those
//      changes the program cache key and triggers a recompile mid-mission.
//   2. Shadow map *rendering* for an idle caster is skipped with
//      `shadow.autoUpdate = false`, which WebGLShadowMap honours without
//      touching the uniform layout. Active casters are refreshed round-robin.
//   3. The district can hold thousands of light sources. Only the pooled
//      handful nearest the camera are real lights; everything else is emissive
//      geometry (one draw call) which costs nothing per-pixel-per-light.
//
// Public API — see the bottom of the file for the `CityLighting` surface.
//
//   initCityLighting(opts)          once, after initRender()
//   buildCityLighting(cityOrArray)  after generateCity()
//   updateCityLighting(dt, camera)  EVERY FRAME, before renderFrame(dt)
//   lightingAt(position, opts)      -> 0..1  (stealth exposure)
//   killLight(ref) / reviveLight(ref) / killLightNear(point, radius)
//   disposeCityLighting()
// ─────────────────────────────────────────────────────────────────────────────
import * as THREE from 'three';
import { Game } from '../game.js';
import { raycast, entitiesInSphere, onEntityRemoved } from '../physics.js';
import {
  getRenderTargets, getQuality, setEnvironment, setKeyLightShadow, addDynamicLight,
} from '../render.js';

// ─────────────────────────────────────────────────────────────────────────────
// Budget
//
// These are the numbers to tune if the frame time moves. `shadowCasters` and
// `pointLights` are read ONCE, at initCityLighting(); changing them afterwards
// is ignored on purpose, because resizing a pool is exactly the shader
// recompile this module exists to avoid.
// ─────────────────────────────────────────────────────────────────────────────
export const LIGHT_BUDGET = {
  shadowCasters: 4,        // SpotLights with a shadow map. HARD CAP.
  pointLights: 16,         // unshadowed PointLights near the camera
  shadowMapSize: 1024,     // per caster, on 'high' (scaled down below)

  pointCullRadius: 55,     // m — beyond this a source is emissive geometry only
  pointFadeBand: 0.80,     // start fading a pooled light at this fraction of the cull radius

  shadowTakeRadius: 26,    // m — a caster may only be *assigned* inside this
  shadowKeepRadius: 38,    // m — ...and is only released outside this  (hysteresis)
  shadowEvictRatio: 0.60,  // a new candidate must be this much closer to steal a slot

  fadeTime: 0.30,          // s — crossfade when a pool slot changes owner
  selectInterval: 0.09,    // s — how often the selection pass runs
  shadowRefreshFrames: 2,  // depth-map refresh stagger for active casters
  bindPollFrames: 6,       // how often bound lamp entities are checked for damage

  glowGain: 0.26,          // emissive billboard brightness (drives bloom)
  shaftGain: 0.10,         // light-shaft cone brightness
  shaftMaxDistance: 80,    // m — shafts fade out past this
  maxGlowQuads: 6000,      // safety cap on emissive geometry

  // The city's light descriptors carry no units — the spec's example is
  // `intensity: 12`, a gameplay number. Three r163 is physically based
  // (useLegacyLights = false), so a PointLight's intensity is candela and the
  // irradiance it delivers is intensity / distance^2. A lamp 4.3m above the
  // pavement at "12" therefore lands ~0.6 lux on asphalt — invisible.
  // A real sodium street lamp is a couple of hundred candela at that height, so
  // the descriptor value is multiplied by this to get renderer units.
  //
  // Each kind then applies its own `iscale` on top, because a street lamp hangs
  // 4-5m above the pavement while a lit window or a neon tube sits less than a
  // metre off the wall it lights. With inverse-square falloff that proximity
  // dominates, so a single global scale blows the shop fronts out.
  //
  // IMPORTANT: this scales the *renderer* only. lightingAt() normalises against
  // the raw descriptor value, so retuning the look can never silently retune the
  // stealth system.
  //
  // The value is DERIVED, not fixed: `autoCalibrate` below rewrites it from the
  // district's own numbers at build time. Set autoCalibrate:false to pin it.
  intensityScale: 7,

  // The light list carries no units and different city generators pick wildly
  // different ranges (the shipping generator emits street lamps at ~2.4, an
  // earlier draft used ~13). Rather than guess, take the district's median
  // street-lamp intensity to BE the reference lamp: the renderer scale is solved
  // so that lamp lands at `targetStreetCandela`, and lightingAt's reference is
  // set to the same median so "standing under a typical street lamp" is 1.0.
  // The whole module is then unit-agnostic.
  autoCalibrate: true,
  targetStreetCandela: 115,
};

// `lightingAt` calibration. Documented contract:
//   >= 0.60  brightly lit — standing in a lamp pool, guards see you far off
//   0.25..0.60 partially lit
//   <= 0.15  effectively hidden
const EXPOSURE = {
  ambientFloor: 0.020,     // never truly zero — the sky is not black
  moonOpen: 0.110,         // clear line to the moon
  moonOccluded: 0.015,     // under cover / in an alley
  gain: 1.00,              // derived by calibrate() from the district's geometry
  poolTarget: 0.86,        // what "standing in a street lamp's pool" should read
  probeHeight: 1.0,        // m — the height the pool target is calibrated at
  refIntensity: 12,        // derived: the district's median street-lamp intensity
  losBlocked: 0.05,        // fraction of a light that leaks around an occluder
  maxRays: 6,              // LOS raycasts per query (strongest contributors only)
  cacheQuantize: 0.5,      // m — query memo grid
};

export const EXPOSURE_LEVELS = { hidden: 0.15, partial: 0.25, lit: 0.60 };

// ─────────────────────────────────────────────────────────────────────────────
// Per-kind defaults. Anything the city supplies on a light descriptor wins;
// these only fill in what is missing.
// ─────────────────────────────────────────────────────────────────────────────
const KINDS = {
  street: {
    color: 0xffab52, intensity: 13, radius: 17,
    glow: [0.52, 0.52], nudge: 0.10, glowGain: 1.00, iscale: 1.00,
    shadow: true, shaft: true, breakable: true,
    flicker: 0.015, faultyChance: 0.14,
  },
  window: {
    // cool interior spill — fluorescent / TV light leaking through glass
    color: 0xa9c6ff, intensity: 4.2, radius: 8.5,
    glow: [0.46, 0.58], nudge: 0.30, glowGain: 0.80, iscale: 0.45,
    shadow: false, shaft: false, breakable: false,
    flicker: 0.0, faultyChance: 0.04,
  },
  neon: {
    color: 0xff2f7a, intensity: 6.5, radius: 11,
    glow: [1.15, 0.38], nudge: 0.25, glowGain: 1.25, iscale: 0.70,
    shadow: false, shaft: false, breakable: true,
    flicker: 0.30, faultyChance: 0.35,
  },
  interior: {
    color: 0xffc98a, intensity: 7, radius: 10,
    glow: [0.48, 0.48], nudge: 0.10, glowGain: 0.70, iscale: 0.45,
    shadow: true, shaft: false, breakable: true,
    flicker: 0.0, faultyChance: 0.06,
  },
};
const DEFAULT_KIND = 'street';

// used when a neon light arrives without a colour
const NEON_PALETTE = [0xff2f7a, 0x28e0ff, 0xff6a1f, 0x9d5bff, 0x2bff8a, 0xff1f3d, 0xffe23a];

// lamp housing names/tags we will happily associate a light with
const LAMP_TAGS = ['lamp', 'light', 'streetlight', 'street_lamp', 'neon', 'sign', 'lantern', 'bulb'];
const LAMP_NAME_RE = /lamp|light|neon|sign|lantern|bulb|sconce|fixture/i;

// ─────────────────────────────────────────────────────────────────────────────
// Module state
// ─────────────────────────────────────────────────────────────────────────────
let inited = false;
let scene = null;
let sceneCamera = null;

/** @type {Src[]} every light source in the district, index === id */
const sources = [];
const byEntityId = new Map();   // physics entity id -> Src
let maxRadius = 0;

const pointPool = [];   // { light, srcId }
const castPool = [];    // { spot, target, srcId }

let glowMesh = null, glowGeo = null, glowMat = null, glowColorAttr = null;
let shaftMesh = null, shaftGeo = null, shaftMat = null, shaftColorAttr = null;
let glowDirty = false;
let shaftDirty = false;

let elapsed = 0;
let sinceSelect = 1e9;
let frame = 0;
let lastQuality = null;
let removalHook = null;

// per-frame stats, surfaced for the HUD / profiling
export const LightingStats = {
  sources: 0, alive: 0, shadowCasters: 0, activePoints: 0,
  shadowRefreshes: 0, selectMs: 0, updateMs: 0,
};

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _camPos = new THREE.Vector3();

// scratch reused by the selection pass so it never allocates
const _cand = [];
let _candN = 0;
const _dirtyGlow = [];   // source ids whose emissive colour changed this frame

/**
 * The invariant this whole module is built around: the number of lights the
 * renderer sees, and how many of them cast shadows, must NEVER change after
 * init — that is what recompiles every shader. A test (or an assert in dev) can
 * poll this and check it is constant for the whole mission.
 */
export function poolSignature() {
  let pts = 0, spots = 0, shadowed = 0;
  scene?.traverse?.((o) => {
    if (!o.isLight || o.visible === false) return;
    if (o.isPointLight) pts++;
    else if (o.isSpotLight) spots++;
    if (o.castShadow) shadowed++;
  });
  return { pointLights: pts, spotLights: spots, shadowCasting: shadowed };
}

// ─────────────────────────────────────────────────────────────────────────────
// Spatial hash for lightingAt() — without it every query is O(all lights)
// ─────────────────────────────────────────────────────────────────────────────
const GRID_CELL = 16;
const grid = new Map();
const _gridKey = (cx, cz) => cx * 73856093 ^ cz * 19349663;

function gridInsert(src) {
  const cx = Math.floor(src.position.x / GRID_CELL);
  const cz = Math.floor(src.position.z / GRID_CELL);
  const k = _gridKey(cx, cz);
  let a = grid.get(k);
  if (!a) { a = []; grid.set(k, a); }
  a.push(src.id);
}

// ─────────────────────────────────────────────────────────────────────────────
// Shaders — emissive billboards ("glows") and light-shaft cones.
//
// Both write straight to gl_FragColor and then run the two GUARDED includes,
// exactly like the sky dome in render.js. Do NOT add the `_pars` includes:
// WebGLProgram already injects colorspace_pars into every fragment prefix and
// tonemapping_pars whenever renderer.toneMapping != NoToneMapping, and
// duplicating them silently breaks compilation.
//
// When the EffectComposer is running (quality medium/high) three renders to a
// render target, which forces NoToneMapping + LinearSRGB in-material and lets
// OutputPass do the conversion — so these chunks compile to nothing there and
// the values stay HDR for UnrealBloomPass to pick up. On 'low' there is no
// composer, the includes become real code, and the glows tone-map correctly.
// ─────────────────────────────────────────────────────────────────────────────
const GLOW_VERT = /* glsl */`
attribute vec2 aCorner;
attribute vec3 aSize;      // x,y = billboard half-extent, z = view-space nudge
attribute vec3 aColor;
uniform float uFogDensity;
varying vec2  vC;
varying vec3  vCol;
varying float vFog;
void main() {
  vC = aCorner;
  vCol = aColor;
  vec4 mv = modelViewMatrix * vec4( position, 1.0 );
  float dist = max( 0.0, -mv.z );
  // pull the quad toward the camera so a window glow is not buried in its wall
  mv.xyz += vec3( aCorner.x * aSize.x, aCorner.y * aSize.y, aSize.z );
  // haze: distant sources dim but never vanish — that is what a skyline looks like
  float t = uFogDensity * dist;
  vFog = 0.20 + 0.80 * exp( -t * t );
  gl_Position = projectionMatrix * mv;
}
`;

const GLOW_FRAG = /* glsl */`
uniform float uGain;
varying vec2  vC;
varying vec3  vCol;
varying float vFog;
void main() {
  float d = length( vC );
  if ( d > 1.0 ) discard;
  float f = 1.0 - d;
  // A tight hot core (which is what blooms and reads as the bulb) over a very
  // low halo. The halo has to stay dim or it lifts the blacks the player hides in.
  float core = pow( f, 13.0 ) * 2.40;
  float mid  = pow( f, 3.4 ) * 0.17;
  float halo = pow( f, 1.3 ) * 0.040;
  vec3 c = vCol * ( core + mid + halo ) * uGain * vFog;
  gl_FragColor = vec4( c, 1.0 );

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const SHAFT_VERT = /* glsl */`
attribute vec3  aColor;
attribute float aT;        // 0 at the lamp head, 1 at the ground
uniform float uFogDensity;
uniform float uMaxDist;
varying vec3  vCol;
varying float vT;
varying float vFade;
varying vec3  vNrm;
varying vec3  vView;
void main() {
  vCol = aColor;
  vT = aT;
  vec4 mv = modelViewMatrix * vec4( position, 1.0 );
  float dist = max( 0.0, -mv.z );
  vNrm = normalize( normalMatrix * normal );
  vView = normalize( -mv.xyz );
  float t = uFogDensity * dist;
  vFade = ( 0.25 + 0.75 * exp( -t * t ) ) * ( 1.0 - smoothstep( uMaxDist * 0.62, uMaxDist, dist ) );
  gl_Position = projectionMatrix * mv;
}
`;

const SHAFT_FRAG = /* glsl */`
uniform float uGain;
varying vec3  vCol;
varying float vT;
varying float vFade;
varying vec3  vNrm;
varying vec3  vView;
void main() {
  // grazing angles look denser — the standard cheap stand-in for a volume
  float rim = 1.0 - abs( dot( normalize( vNrm ), normalize( vView ) ) );
  rim = pow( clamp( rim, 0.0, 1.0 ), 1.35 );
  float drop = pow( clamp( 1.0 - vT, 0.0, 1.0 ), 1.6 );
  vec3 c = vCol * rim * drop * vFade * uGain;
  gl_FragColor = vec4( c, 1.0 );

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// init
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Allocate the fixed light pools. Call ONCE, after initRender().
 * @param {object} [opts]
 * @param {boolean} [opts.environment=true] also switch render.js to `city_night`
 * @param {number}  [opts.shadowCasters]    override the cap (read once, here)
 * @param {number}  [opts.pointLights]      override the cap (read once, here)
 */
export function initCityLighting(opts = {}) {
  if (inited) return CityLighting;

  const rt = getRenderTargets();
  scene = opts.scene || rt.scene || Game.scene;
  sceneCamera = opts.camera || rt.camera || Game.camera;
  if (!scene) throw new Error('[lighting] initCityLighting() needs a scene — call initRender() first');

  if (Number.isFinite(opts.shadowCasters)) LIGHT_BUDGET.shadowCasters = Math.max(0, opts.shadowCasters | 0);
  if (Number.isFinite(opts.pointLights)) LIGHT_BUDGET.pointLights = Math.max(0, opts.pointLights | 0);

  if (opts.environment !== false) {
    setEnvironment('city_night');
    // A district is hundreds of metres wide and the moon has to keep throwing
    // long building silhouettes wherever the player walks, so the key light's
    // ortho box gets much wider than the sandbox's 60u.
    setKeyLightShadow({ halfExtent: 62, near: 1, far: 340, distance: 160, lead: 34, snap: 1.0 });
  }

  buildPools();

  lastQuality = getQuality();
  removalHook = (ent) => {
    const s = ent && byEntityId.get(ent.id);
    if (s && s.alive) killLight(s.id, { silent: true });
  };
  try { onEntityRemoved(removalHook); } catch (e) { /* headless / no physics yet */ }

  inited = true;
  // convenience for modules that only have the Game hub
  if (Game && !Game.lighting) Game.lighting = CityLighting;
  return CityLighting;
}

function shadowSizeFor(q) {
  const base = LIGHT_BUDGET.shadowMapSize;
  if (q === 'low') return Math.max(256, base >> 2);
  if (q === 'medium') return Math.max(512, base >> 1);
  return base;
}

function buildPools() {
  const size = shadowSizeFor(getQuality());

  for (let i = 0; i < LIGHT_BUDGET.pointLights; i++) {
    const l = new THREE.PointLight(0xffffff, 0, 12, 2);
    l.castShadow = false;          // never flipped — flipping it recompiles
    l.visible = true;              // never flipped — hiding it recompiles
    l.position.set(0, -400, 0);
    l.userData.cityPoolSlot = i;
    scene.add(l);
    pointPool.push({ light: l, srcId: -1 });
  }

  for (let i = 0; i < LIGHT_BUDGET.shadowCasters; i++) {
    // half-angle 1.02rad => a ~117deg cone, about what a shaded street-lamp head
    // throws. Wider than this and the 1024px shadow map loses too much density.
    const s = new THREE.SpotLight(0xffffff, 0, 24, 1.02, 0.6, 2);
    s.castShadow = true;           // permanently true, for the same reason
    s.visible = true;
    // park idle casters somewhere harmless and NON-DEGENERATE: a spot whose
    // target sits on its own position produces a NaN light matrix.
    s.position.set(0, 400, 0);
    const tgt = new THREE.Object3D();
    tgt.position.set(0, 399, 0);
    scene.add(tgt);
    s.target = tgt;

    s.shadow.mapSize.set(size, size);
    s.shadow.bias = -0.0011;
    s.shadow.normalBias = 0.035;
    s.shadow.radius = 3;
    s.shadow.camera.near = 0.5;
    s.shadow.camera.far = 30;
    // render each map once so `shadow.map` exists; after that idle casters are
    // frozen with autoUpdate=false and cost nothing.
    s.shadow.autoUpdate = false;
    s.shadow.needsUpdate = true;
    s.userData.cityCasterSlot = i;
    scene.add(s);
    castPool.push({ spot: s, target: tgt, srcId: -1 });
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Build from the city's light list
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Ingest the district's lights.
 * @param {object|Array} [source] a CityMap, `{lights:[...]}`, a bare array of
 *        light descriptors, or nothing (falls back to `Game.city`).
 * @returns {{total:number, byKind:Object}} summary
 */
export function buildCityLighting(source) {
  if (!inited) initCityLighting();
  clearSources();

  const list = normalizeList(source);
  const byKind = { street: 0, window: 0, neon: 0, interior: 0 };

  for (let i = 0; i < list.length; i++) {
    const raw = list[i] || {};
    const kind = KINDS[raw.kind] ? raw.kind : DEFAULT_KIND;
    const K = KINDS[kind];
    const id = sources.length;

    const pos = toVec3(raw.position);
    if (!pos) continue;

    let color;
    if (raw.color != null) color = new THREE.Color(raw.color);
    else if (kind === 'neon') color = new THREE.Color(NEON_PALETTE[hash1(id * 7 + 3) * NEON_PALETTE.length | 0]);
    else color = new THREE.Color(K.color);

    const intensity = numOr(raw.intensity, K.intensity);
    const radius = Math.max(0.5, numOr(raw.radius, K.radius));

    const h = hash1(id * 13 + 91);
    const faulty = h < K.faultyChance;

    // Keep the city's own descriptor object. src/mission/player.js computes the
    // player's lightExposure straight off Game.city.lights and skips any entry
    // with `on === false || alive === false || broken === true`, so killLight()
    // writes those flags back here. That is what keeps the stealth read and the
    // render in sync when a lamp is shot out, without either module reaching
    // into the other's file.
    if (raw.id == null) raw.id = id;

    const src = {
      id, kind, position: pos, color, raw,
      baseColor: color.clone(),
      intensity, radius,
      iscale: K.iscale ?? 1,
      lum: Math.min(1.6, intensity / EXPOSURE.refIntensity),
      alive: raw.on !== false,
      // flicker
      flickerAmp: K.flicker, faulty,
      phase: hash1(id * 31 + 7) * 100,
      buzz: 0.6 + hash1(id * 17 + 5) * 1.6,
      flick: 1,
      // crossfades
      pFade: 0, pTarget: 0,
      cFade: 0, cTarget: 0,
      // damage
      dying: 0,
      entity: null,
      // geometry indices
      glowIndex: -1, shaftIndex: -1, shaftVerts: 0,
      // scratch
      dist: 1e9,
    };
    sources.push(src);
    gridInsert(src);
    maxRadius = Math.max(maxRadius, radius);
    byKind[kind]++;
  }

  const calibration = calibrate();
  buildGlowGeometry();
  buildShaftGeometry();
  bindLampEntities();
  refreshEmissive(true);

  LightingStats.sources = sources.length;
  return { total: sources.length, byKind, calibration };
}

/**
 * Solve the renderer scale and the stealth reference from the district's own
 * numbers, so neither depends on the city generator's choice of units.
 * Returns what it decided, for the report / HUD.
 */
function calibrate() {
  if (!sources.length) return null;
  const pick = (k) => sources.filter((s) => s.kind === k && s.intensity > 0).map((s) => s.intensity);
  let sample = pick('street');
  let basedOn = 'street';
  if (sample.length < 3) { sample = pick('interior'); basedOn = 'interior'; }
  if (sample.length < 3) { sample = sources.filter((s) => s.intensity > 0).map((s) => s.intensity); basedOn = 'all'; }
  if (!sample.length) return null;

  sample.sort((a, b) => a - b);
  const median = sample[sample.length >> 1];
  if (!(median > 0) || !isFinite(median)) return null;

  // the reference kind's iscale is already folded into the renderer path, so
  // divide it out here to solve for the shared global scale
  const refIscale = (KINDS[basedOn === 'all' ? DEFAULT_KIND : basedOn] || KINDS.street).iscale || 1;

  if (LIGHT_BUDGET.autoCalibrate) {
    const solved = LIGHT_BUDGET.targetStreetCandela / (median * refIscale);
    LIGHT_BUDGET.intensityScale = Math.min(4000, Math.max(0.05, solved));
  }
  EXPOSURE.refIntensity = median;
  for (const s of sources) s.lum = Math.min(1.6, s.intensity / EXPOSURE.refIntensity);

  // Normalising on intensity alone is not enough: how lit the pavement actually
  // is also depends on how high the district hangs its lamps relative to their
  // radius. A lamp 6m up with a 13m radius only reaches (1 - 5/13)^2 = 0.37 of
  // its own peak at the player's chest. Solve the gain from the reference lamp's
  // real geometry so that "standing in a lamp pool" lands at POOL_TARGET on
  // every district, and the documented 0.15 / 0.25 / 0.60 bands keep meaning
  // what they say.
  const ref = sources.filter((s) => s.kind === basedOn && s.intensity > 0);
  if (ref.length) {
    const ys = ref.map((s) => s.position.y).sort((a, b) => a - b);
    const rs = ref.map((s) => s.radius).sort((a, b) => a - b);
    const y = ys[ys.length >> 1];
    const r = rs[rs.length >> 1];
    const d = Math.max(0.5, y - EXPOSURE.probeHeight);
    if (r > d) {
      const f = 1 - d / r;
      const reach = f * f;                       // same falloff lightingAt uses
      EXPOSURE.gain = Math.min(6, Math.max(0.4, EXPOSURE.poolTarget / reach));
    }
  }

  return {
    basedOn, medianIntensity: +median.toFixed(3),
    intensityScale: +LIGHT_BUDGET.intensityScale.toFixed(3),
    refIntensity: +median.toFixed(3),
    exposureGain: +EXPOSURE.gain.toFixed(3),
  };
}

function normalizeList(source) {
  if (Array.isArray(source)) return source;
  if (source && Array.isArray(source.lights)) return source.lights;
  const c = Game?.city;
  if (c && Array.isArray(c.lights)) return c.lights;
  return [];
}

function toVec3(p) {
  if (!p) return null;
  if (p.isVector3) return p.clone();
  if (Array.isArray(p) && p.length >= 3) return new THREE.Vector3(p[0], p[1], p[2]);
  if (Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)) return new THREE.Vector3(p.x, p.y, p.z);
  return null;
}
function numOr(v, d) { return Number.isFinite(v) ? v : d; }

// deterministic 0..1 from an integer
function hash1(n) {
  let x = (n | 0) * 374761393 + 668265263;
  x = (x ^ (x >>> 13)) * 1274126177;
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

function clearSources() {
  releaseAllSlots();
  sources.length = 0;
  byEntityId.clear();
  grid.clear();
  maxRadius = 0;
  disposeEmissive();
}

function releaseAllSlots() {
  for (const s of pointPool) { s.srcId = -1; s.light.intensity = 0; s.light.position.set(0, -400, 0); }
  for (const s of castPool) {
    s.srcId = -1; s.spot.intensity = 0;
    s.spot.position.set(0, 400, 0); s.target.position.set(0, 399, 0);
    s.spot.shadow.autoUpdate = false;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Emissive geometry
//
// One BufferGeometry of camera-facing quads for every source (lamp housings,
// lit panes, neon tubes) and one of downward cones for street lamps. Both are
// a single draw call each; killing a light just zeroes its colour range.
// ─────────────────────────────────────────────────────────────────────────────
function buildGlowGeometry() {
  const n = Math.min(sources.length, LIGHT_BUDGET.maxGlowQuads);
  if (n === 0) return;

  const pos = new Float32Array(n * 4 * 3);
  const corner = new Float32Array(n * 4 * 2);
  const size = new Float32Array(n * 4 * 3);
  const color = new Float32Array(n * 4 * 3);
  const index = new Uint32Array(n * 6);

  const C = [[-1, -1], [1, -1], [1, 1], [-1, 1]];

  for (let i = 0; i < n; i++) {
    const s = sources[i];
    s.glowIndex = i;
    const K = KINDS[s.kind];
    // slightly bigger halo for a brighter fixture, but sub-linear
    const scale = Math.min(1.9, 0.72 + 0.42 * Math.sqrt(Math.max(0.2, s.intensity / K.intensity)));
    const w = K.glow[0] * scale;
    const h = K.glow[1] * scale;

    for (let v = 0; v < 4; v++) {
      const o3 = (i * 4 + v) * 3;
      const o2 = (i * 4 + v) * 2;
      pos[o3] = s.position.x; pos[o3 + 1] = s.position.y; pos[o3 + 2] = s.position.z;
      corner[o2] = C[v][0]; corner[o2 + 1] = C[v][1];
      size[o3] = w; size[o3 + 1] = h; size[o3 + 2] = K.nudge;
    }
    const b = i * 4;
    const o = i * 6;
    index[o] = b; index[o + 1] = b + 1; index[o + 2] = b + 2;
    index[o + 3] = b; index[o + 4] = b + 2; index[o + 5] = b + 3;
  }

  glowGeo = new THREE.BufferGeometry();
  glowGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  glowGeo.setAttribute('aCorner', new THREE.BufferAttribute(corner, 2));
  glowGeo.setAttribute('aSize', new THREE.BufferAttribute(size, 3));
  glowColorAttr = new THREE.BufferAttribute(color, 3);
  glowColorAttr.setUsage(THREE.DynamicDrawUsage);
  glowGeo.setAttribute('aColor', glowColorAttr);
  glowGeo.setIndex(new THREE.BufferAttribute(index, 1));
  glowGeo.computeBoundingSphere();

  glowMat = new THREE.ShaderMaterial({
    name: 'CityGlow',
    uniforms: {
      uGain: { value: LIGHT_BUDGET.glowGain },
      uFogDensity: { value: 0.0125 },
    },
    vertexShader: GLOW_VERT,
    fragmentShader: GLOW_FRAG,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: true,
    fog: false,
    toneMapped: true,
    side: THREE.DoubleSide,
  });

  glowMesh = new THREE.Mesh(glowGeo, glowMat);
  glowMesh.frustumCulled = false;
  glowMesh.renderOrder = 950;
  glowMesh.name = 'city-light-glows';
  glowMesh.userData.noPick = true;
  scene.add(glowMesh);
}

function buildShaftGeometry() {
  const shafted = sources.filter((s) => KINDS[s.kind].shaft && s.position.y > 1.6);
  if (!shafted.length) return;

  const SEG = 14;
  const vertsPer = SEG * 3;
  const total = shafted.length * vertsPer;

  const pos = new Float32Array(total * 3);
  const nrm = new Float32Array(total * 3);
  const col = new Float32Array(total * 3);
  const tt = new Float32Array(total);

  let w = 0;
  for (const s of shafted) {
    s.shaftIndex = w;
    s.shaftVerts = vertsPer;
    const height = Math.min(9.5, Math.max(2.5, s.position.y - 0.05));
    const rBase = Math.min(4.2, 1.05 + height * 0.30);
    const ax = s.position.x, ay = s.position.y - 0.18, az = s.position.z;
    const by = ay - height;

    for (let i = 0; i < SEG; i++) {
      const a0 = (i / SEG) * Math.PI * 2;
      const a1 = ((i + 1) / SEG) * Math.PI * 2;
      const x0 = ax + Math.cos(a0) * rBase, z0 = az + Math.sin(a0) * rBase;
      const x1 = ax + Math.cos(a1) * rBase, z1 = az + Math.sin(a1) * rBase;
      // outward normal of the cone wall (approximate — good enough for a rim term)
      const mx = (Math.cos(a0) + Math.cos(a1)) * 0.5, mz = (Math.sin(a0) + Math.sin(a1)) * 0.5;
      const ny = rBase / Math.max(0.001, height);
      const nl = Math.hypot(mx, ny, mz) || 1;

      const tri = [[ax, ay, az, 0], [x0, by, z0, 1], [x1, by, z1, 1]];
      for (const [px, py, pz, t] of tri) {
        const o = w * 3;
        pos[o] = px; pos[o + 1] = py; pos[o + 2] = pz;
        nrm[o] = mx / nl; nrm[o + 1] = ny / nl; nrm[o + 2] = mz / nl;
        tt[w] = t;
        w++;
      }
    }
  }

  shaftGeo = new THREE.BufferGeometry();
  shaftGeo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  shaftGeo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  shaftColorAttr = new THREE.BufferAttribute(col, 3);
  shaftColorAttr.setUsage(THREE.DynamicDrawUsage);
  shaftGeo.setAttribute('aColor', shaftColorAttr);
  shaftGeo.setAttribute('aT', new THREE.BufferAttribute(tt, 1));
  shaftGeo.computeBoundingSphere();

  shaftMat = new THREE.ShaderMaterial({
    name: 'CityLightShaft',
    uniforms: {
      uGain: { value: LIGHT_BUDGET.shaftGain },
      uFogDensity: { value: 0.0125 },
      uMaxDist: { value: LIGHT_BUDGET.shaftMaxDistance },
    },
    vertexShader: SHAFT_VERT,
    fragmentShader: SHAFT_FRAG,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: true,
    fog: false,
    toneMapped: true,
    side: THREE.DoubleSide,
  });

  shaftMesh = new THREE.Mesh(shaftGeo, shaftMat);
  shaftMesh.frustumCulled = false;
  shaftMesh.renderOrder = 940;
  shaftMesh.name = 'city-light-shafts';
  shaftMesh.userData.noPick = true;
  scene.add(shaftMesh);
}

function disposeEmissive() {
  if (glowMesh) { scene.remove(glowMesh); glowGeo.dispose(); glowMat.dispose(); }
  if (shaftMesh) { scene.remove(shaftMesh); shaftGeo.dispose(); shaftMat.dispose(); }
  glowMesh = glowGeo = glowMat = glowColorAttr = null;
  shaftMesh = shaftGeo = shaftMat = shaftColorAttr = null;
}

/**
 * Push the current colour/brightness of changed sources into the emissive
 * buffers. Only the sources listed in `_dirtyGlow` are rewritten (flicker marks
 * them), so a 2000-light district does not rewrite 24000 floats every frame.
 */
function writeEmissiveFor(s) {
  if (glowColorAttr && s.glowIndex >= 0) {
    const arr = glowColorAttr.array;
    const b = (s.alive || s.dying > 0) ? s.flick * KINDS[s.kind].glowGain : 0;
    const r = s.color.r * b, g = s.color.g * b, bl = s.color.b * b;
    let o = s.glowIndex * 12;
    for (let v = 0; v < 4; v++) { arr[o] = r; arr[o + 1] = g; arr[o + 2] = bl; o += 3; }
    glowDirty = true;
  }
  if (shaftColorAttr && s.shaftIndex >= 0) {
    const arr = shaftColorAttr.array;
    const b = (s.alive || s.dying > 0) ? s.flick : 0;
    const r = s.color.r * b, g = s.color.g * b, bl = s.color.b * b;
    const end = s.shaftIndex + s.shaftVerts;
    for (let i = s.shaftIndex; i < end; i++) {
      const o = i * 3;
      arr[o] = r; arr[o + 1] = g; arr[o + 2] = bl;
    }
    shaftDirty = true;
  }
}

function refreshEmissive(force) {
  if (force) {
    for (const s of sources) writeEmissiveFor(s);
    _dirtyGlow.length = 0;
  } else if (_dirtyGlow.length) {
    for (let i = 0; i < _dirtyGlow.length; i++) writeEmissiveFor(sources[_dirtyGlow[i]]);
    _dirtyGlow.length = 0;
  }
  // One upload per changed buffer per frame. ~7KB for a 600-light district —
  // far cheaper than the draw calls it saves.
  if (glowColorAttr && glowDirty) { glowColorAttr.needsUpdate = true; glowDirty = false; }
  if (shaftColorAttr && shaftDirty) { shaftColorAttr.needsUpdate = true; shaftDirty = false; }
}

function markDirty(s) { _dirtyGlow.push(s.id); }

// ─────────────────────────────────────────────────────────────────────────────
// Destructibility — associate a light with the physical fixture that emits it
// ─────────────────────────────────────────────────────────────────────────────
function bindLampEntities() {
  for (const s of sources) {
    if (s.entity || !KINDS[s.kind].breakable) continue;
    let near;
    try { near = entitiesInSphere(s.position, 2.4); } catch (e) { return; }  // no physics world yet
    let best = null, bestScore = -1;
    for (const e of near) {
      if (!e || e.removed || e.kind === 'limb') continue;
      if (e.volume > 12) continue;                       // that's a wall, not a lamp
      const named = LAMP_NAME_RE.test(e.name || '');
      let tagged = false;
      if (e.tags) for (const t of LAMP_TAGS) if (e.tags.has?.(t)) { tagged = true; break; }
      const d = e.position.distanceTo(s.position);
      const score = (tagged ? 6 : 0) + (named ? 4 : 0) + (2.4 - d);
      // an unnamed, untagged blob only wins if it is genuinely the closest thing
      if ((tagged || named || d < 1.2) && score > bestScore) { bestScore = score; best = e; }
    }
    if (best) bindLightToEntity(s.id, best);
  }
}

/** Explicitly associate a light with a physics entity so damage extinguishes it. */
export function bindLightToEntity(ref, entity) {
  const s = resolve(ref);
  if (!s || !entity) return false;
  s.entity = entity;
  byEntityId.set(entity.id, s);
  return true;
}

/**
 * Extinguish a light. Idempotent.
 * @param {number|object} ref  id, Src, or a bound physics entity
 * @param {object} [opts] `{silent}` suppresses the pop/spark/noise
 */
export function killLight(ref, opts = {}) {
  const s = resolve(ref);
  if (!s || !s.alive) return false;
  s.alive = false;
  s.dying = 0.55;                // stutters out rather than snapping to black
  markDirty(s);
  // publish to the shared descriptor so player.js / detection.js stop counting it
  if (s.raw) { s.raw.on = false; s.raw.alive = false; s.raw.broken = true; }

  if (!opts.silent) {
    try {
      const l = addDynamicLight(s.color.getHex(), s.intensity * LIGHT_BUDGET.intensityScale * s.iscale * 1.5, s.radius * 0.9, 0.22);
      if (l) l.position.copy(s.position);
    } catch (e) { /* renderer not up */ }
    Game.fx?.spark?.(s.position, new THREE.Vector3(0, -1, 0), 10);
    Game.audio?.play?.('glass', { position: s.position, volume: 0.5 });
    Game.ai?.noise?.(s.position, opts.loudness ?? 0.45);
  }
  return true;
}

/** Relight a killed light. */
export function reviveLight(ref) {
  const s = resolve(ref);
  if (!s || s.alive) return false;
  s.alive = true;
  s.dying = 0;
  s.flick = 1;
  markDirty(s);
  if (s.raw) { s.raw.on = true; s.raw.alive = true; s.raw.broken = false; }
  return true;
}

/**
 * Kill every light within `radius` of a point — the easy hook for a bullet
 * impact handler that does not want to know about light ids.
 * @returns {number[]} the ids that were extinguished
 */
export function killLightNear(point, radius = 2.5, opts) {
  const out = [];
  const p = toVec3(point);
  if (!p) return out;
  for (const s of nearbySources(p, radius)) {
    if (s.alive && s.position.distanceTo(p) <= radius && KINDS[s.kind].breakable) {
      if (killLight(s.id, opts)) out.push(s.id);
    }
  }
  return out;
}

/** All light sources within `radius` of a point (records, not THREE lights). */
export function lightsNear(point, radius = 10) {
  const p = toVec3(point);
  if (!p) return [];
  const out = [];
  for (const s of nearbySources(p, radius)) {
    if (s.position.distanceTo(p) <= radius) out.push(s);
  }
  return out;
}

export function getLight(ref) { return resolve(ref) || null; }
export function getLights() { return sources; }

function resolve(ref) {
  if (ref == null) return null;
  if (typeof ref === 'number') return sources[ref] || null;
  if (ref.id != null && sources[ref.id] === ref) return ref;      // a Src
  if (ref.rb || ref.colliders) return byEntityId.get(ref.id) || null;  // a physics Entity
  if (ref.id != null) return sources[ref.id] || null;
  return null;
}

function nearbySources(p, radius) {
  const out = [];
  const r = Math.max(radius, 0);
  const span = Math.ceil(r / GRID_CELL);
  const cx = Math.floor(p.x / GRID_CELL), cz = Math.floor(p.z / GRID_CELL);
  for (let dx = -span; dx <= span; dx++) {
    for (let dz = -span; dz <= span; dz++) {
      const a = grid.get(_gridKey(cx + dx, cz + dz));
      if (!a) continue;
      for (let i = 0; i < a.length; i++) out.push(sources[a[i]]);
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-frame update
// ─────────────────────────────────────────────────────────────────────────────
/**
 * Advance flicker, pick pool occupants, drive the crossfades.
 * THE INTEGRATOR MUST CALL THIS EVERY FRAME, before renderFrame(dt).
 */
export function updateCityLighting(dt, camera) {
  if (!inited || !sources.length) return;
  const t0 = (typeof performance !== 'undefined') ? performance.now() : 0;
  const d = Math.min(Math.max(dt || 0, 0), 0.1);
  elapsed += d;
  frame++;

  const cam = camera || sceneCamera || getRenderTargets().camera || Game.camera;
  if (cam) _camPos.setFromMatrixPosition(cam.matrixWorld);

  // quality changes only resize shadow maps — a texture realloc, not a recompile
  const q = getQuality();
  if (q !== lastQuality) {
    lastQuality = q;
    const size = shadowSizeFor(q);
    for (const s of castPool) {
      s.spot.shadow.mapSize.set(size, size);
      if (s.spot.shadow.map) { s.spot.shadow.map.dispose(); s.spot.shadow.map = null; }
      s.spot.shadow.needsUpdate = true;
    }
  }

  // keep the emissive haze matched to the scene fog
  const fog = scene.fog;
  if (fog && fog.isFogExp2) {
    if (glowMat) glowMat.uniforms.uFogDensity.value = fog.density;
    if (shaftMat) shaftMat.uniforms.uFogDensity.value = fog.density;
  }

  if (frame % LIGHT_BUDGET.bindPollFrames === 0) pollBoundEntities();

  updateFlicker(d);

  sinceSelect += d;
  if (sinceSelect >= LIGHT_BUDGET.selectInterval) {
    const s0 = (typeof performance !== 'undefined') ? performance.now() : 0;
    select();
    sinceSelect = 0;
    LightingStats.selectMs = ((typeof performance !== 'undefined') ? performance.now() : 0) - s0;
  }

  applyPools(d);
  refreshEmissive(false);

  LightingStats.updateMs = ((typeof performance !== 'undefined') ? performance.now() : 0) - t0;
}

// Shot-out lamps: poll the bound fixture rather than monkey-patching its
// onDamage, so whoever owns props.js keeps full control of its own callbacks.
function pollBoundEntities() {
  for (const [, s] of byEntityId) {
    if (!s.alive) continue;
    const e = s.entity;
    if (!e) continue;
    if (e.removed || e.dead || (e.maxHealth > 0 && e.health <= e.maxHealth * 0.65)) {
      killLight(s.id);
    }
  }
}

function updateFlicker(d) {
  for (const s of sources) {
    let f;
    if (s.dying > 0) {
      s.dying -= d;
      // dying stutter: two quick recoveries, then out
      const t = Math.max(0, s.dying / 0.55);
      const st = (Math.sin(t * 42) > 0.15 ? 1 : 0.08) * t;
      f = st;
      if (s.dying <= 0) { s.dying = 0; f = 0; }
    } else if (!s.alive) {
      f = 0;
    } else if (s.faulty) {
      // failing ballast: mostly on, with irregular dropouts
      const n = Math.sin(elapsed * 7.3 * s.buzz + s.phase) * Math.sin(elapsed * 2.1 + s.phase * 1.7);
      const drop = n > 0.72 ? 0.18 : 1.0;
      f = drop * (1 - s.flickerAmp * 0.5 + s.flickerAmp * 0.5 * Math.sin(elapsed * 41 * s.buzz + s.phase));
    } else if (s.flickerAmp > 0) {
      // mains buzz — small, fast, deterministic
      f = 1 - s.flickerAmp + s.flickerAmp * (0.5 + 0.5 * Math.sin(elapsed * 37 * s.buzz + s.phase));
    } else {
      f = 1;
    }
    if (Math.abs(f - s.flick) > 0.004) { s.flick = f; markDirty(s); }
  }
}

// ── selection ────────────────────────────────────────────────────────────────
function select() {
  const cullR = LIGHT_BUDGET.pointCullRadius;
  const cull2 = cullR * cullR;

  _candN = 0;
  for (let i = 0; i < sources.length; i++) {
    const s = sources[i];
    _v.subVectors(s.position, _camPos);
    const d2 = _v.lengthSq();
    s.dist = Math.sqrt(d2);
    if (!s.alive && s.dying <= 0) continue;
    if (d2 > cull2) continue;
    _cand[_candN++] = s;
  }

  selectCasters();
  selectPoints();
}

function selectCasters() {
  if (!castPool.length) return;
  const take = LIGHT_BUDGET.shadowTakeRadius;
  const keep = LIGHT_BUDGET.shadowKeepRadius;

  // 1. release occupants that wandered out of the keep radius or died
  for (const slot of castPool) {
    if (slot.srcId < 0) continue;
    const s = sources[slot.srcId];
    if (!s || (!s.alive && s.dying <= 0) || s.dist > keep) {
      if (s) {
        s.cTarget = 0;
        // same reasoning as the point pool: nothing to crossfade if the caster
        // is already out of range or dead
        if (s.dist > LIGHT_BUDGET.pointCullRadius || (!s.alive && s.dying <= 0)) s.cFade = 0;
      }
      slot.releasing = true;
    }
  }

  // 2. candidate list: shadow-worthy sources inside the take radius
  const cands = [];
  for (let i = 0; i < _candN; i++) {
    const s = _cand[i];
    if (!KINDS[s.kind].shadow || !s.alive) continue;
    if (s.dist > take) continue;
    cands.push(s);
  }
  cands.sort((a, b) => a.dist - b.dist);

  const assigned = new Set();
  for (const slot of castPool) if (slot.srcId >= 0 && !slot.releasing) assigned.add(slot.srcId);

  // 3. fill genuinely free slots (fully faded out, or never used)
  for (const cand of cands) {
    if (assigned.has(cand.id)) continue;
    const free = castPool.find((sl) => sl.srcId < 0 || (sl.releasing && sources[sl.srcId].cFade <= 0.001));
    if (!free) break;
    if (free.srcId >= 0) sources[free.srcId].cFade = 0;
    free.srcId = cand.id;
    free.releasing = false;
    cand.cTarget = 1;
    assigned.add(cand.id);
    // point the cone straight down at the pavement
    free.spot.position.copy(cand.position);
    free.target.position.set(cand.position.x, cand.position.y - 6, cand.position.z);
    free.target.updateMatrixWorld();
    free.spot.distance = Math.max(6, cand.radius * 1.5);
    free.spot.color.copy(cand.color);
    free.spot.shadow.camera.far = free.spot.distance + 2;
    free.spot.shadow.camera.updateProjectionMatrix();
    free.spot.shadow.needsUpdate = true;
  }

  // 4. hysteresis eviction — a new candidate must be decisively closer
  const best = cands.find((c) => !assigned.has(c.id));
  if (best) {
    let worst = null;
    for (const slot of castPool) {
      if (slot.srcId < 0 || slot.releasing) continue;
      const s = sources[slot.srcId];
      if (!worst || s.dist > sources[worst.srcId].dist) worst = slot;
    }
    if (worst && best.dist < sources[worst.srcId].dist * LIGHT_BUDGET.shadowEvictRatio) {
      sources[worst.srcId].cTarget = 0;
      worst.releasing = true;
    }
  }

  let active = 0;
  for (const slot of castPool) if (slot.srcId >= 0 && sources[slot.srcId].cFade > 0.001) active++;
  LightingStats.shadowCasters = active;
}

function selectPoints() {
  if (!pointPool.length) return;

  // importance: brightness over distance, with a retention bonus so an already
  // pooled light does not get bumped by a marginally better newcomer
  const scored = [];
  for (let i = 0; i < _candN; i++) {
    const s = _cand[i];
    // a source fully driven by its shadow-casting spot does not need a point too
    if (s.cTarget === 1 && s.cFade > 0.98) continue;
    const imp = (s.intensity * s.flick) / (1 + s.dist * s.dist * 0.02);
    scored.push({ s, imp: imp * (s.pFade > 0 ? 1.3 : 1) });
  }
  scored.sort((a, b) => b.imp - a.imp);

  const want = new Set();
  const n = Math.min(LIGHT_BUDGET.pointLights, scored.length);
  for (let i = 0; i < n; i++) want.add(scored[i].s.id);

  // release
  for (const slot of pointPool) {
    if (slot.srcId < 0) continue;
    const s = sources[slot.srcId];
    if (!want.has(slot.srcId) || (!s.alive && s.dying <= 0)) {
      s.pTarget = 0;
      slot.releasing = true;
      // A slot only becomes reusable once its occupant has faded out, so
      // migrating a full pool normally costs fade-out + fade-in (~2x fadeTime).
      // That is right when the player walks past a light, but after a big jump
      // (spawn, teleport, a cut to a new camera) every slot is held by something
      // now far away and the district would light up half a second late. An
      // occupant that is already past the cull radius contributes exactly zero
      // light, so there is nothing to fade — drop it instantly and let the slot
      // be reused on this very pass.
      if (s.dist > LIGHT_BUDGET.pointCullRadius || (!s.alive && s.dying <= 0)) s.pFade = 0;
    } else {
      s.pTarget = 1;
      slot.releasing = false;
    }
  }

  const held = new Set();
  for (const slot of pointPool) if (slot.srcId >= 0 && !slot.releasing) held.add(slot.srcId);

  for (const id of want) {
    if (held.has(id)) continue;
    const free = pointPool.find((sl) => sl.srcId < 0 || (sl.releasing && sources[sl.srcId].pFade <= 0.001));
    if (!free) break;
    if (free.srcId >= 0) sources[free.srcId].pFade = 0;
    const s = sources[id];
    free.srcId = id;
    free.releasing = false;
    s.pTarget = 1;
    held.add(id);
    free.light.position.copy(s.position);
    free.light.color.copy(s.color);
    free.light.distance = s.radius;
    free.light.decay = 2;
  }
}

// ── apply ────────────────────────────────────────────────────────────────────
function approach(cur, target, rate) {
  const dd = target - cur;
  if (Math.abs(dd) <= rate) return target;
  return cur + Math.sign(dd) * rate;
}

function applyPools(d) {
  const rate = d / Math.max(0.016, LIGHT_BUDGET.fadeTime);
  const cullR = LIGHT_BUDGET.pointCullRadius;
  const fadeStart = cullR * LIGHT_BUDGET.pointFadeBand;

  // Fades are advanced by the slot that owns them — a source is in at most one
  // point slot and one caster slot, so nothing is stepped twice and a source
  // that fell out of the candidate set still finishes fading out.
  let activePoints = 0;
  for (const slot of pointPool) {
    const l = slot.light;
    if (slot.srcId < 0) { if (l.intensity !== 0) l.intensity = 0; continue; }
    const s = sources[slot.srcId];
    s.pFade = approach(s.pFade, s.pTarget, rate);
    if (s.pFade <= 0.001) {
      l.intensity = 0;
      if (slot.releasing) { slot.srcId = -1; slot.releasing = false; }
      continue;
    }
    // distance band fade so a light entering/leaving the cull sphere is already dark
    const df = s.dist >= cullR ? 0 : (s.dist <= fadeStart ? 1 : 1 - (s.dist - fadeStart) / (cullR - fadeStart));
    l.position.copy(s.position);
    l.color.copy(s.color);
    l.distance = s.radius;
    // (1 - cFade): when a shadow-casting spot takes this source over, the point
    // representation crossfades out. Both use decay 2 and the same distance, so
    // inside the spot's cone the illumination is identical and the ground pool —
    // the bit the player reads — does not change brightness during the swap.
    l.intensity = s.intensity * LIGHT_BUDGET.intensityScale * s.iscale * s.flick * s.pFade * df * (1 - s.cFade);
    if (l.intensity > 0.001) activePoints++;
  }
  LightingStats.activePoints = activePoints;

  let refreshes = 0;
  for (let i = 0; i < castPool.length; i++) {
    const slot = castPool[i];
    const sp = slot.spot;
    if (slot.srcId < 0) { if (sp.intensity !== 0) sp.intensity = 0; sp.shadow.autoUpdate = false; continue; }
    const s = sources[slot.srcId];
    s.cFade = approach(s.cFade, s.cTarget, rate);
    if (s.cFade <= 0.001) {
      sp.intensity = 0;
      sp.shadow.autoUpdate = false;
      if (slot.releasing) { slot.srcId = -1; slot.releasing = false; sp.position.set(0, 400, 0); slot.target.position.set(0, 399, 0); }
      continue;
    }
    sp.position.copy(s.position);
    slot.target.position.set(s.position.x, s.position.y - 6, s.position.z);
    slot.target.updateMatrixWorld();
    sp.color.copy(s.color);
    sp.intensity = s.intensity * LIGHT_BUDGET.intensityScale * s.iscale * s.flick * s.cFade;
    // Round-robin depth refresh. autoUpdate stays false so WebGLShadowMap skips
    // the pass entirely on the frames we do not tick — the uniform slot and the
    // program cache key are untouched either way.
    sp.shadow.autoUpdate = false;
    if ((frame + i) % LIGHT_BUDGET.shadowRefreshFrames === 0) { sp.shadow.needsUpdate = true; refreshes++; }
  }
  LightingStats.shadowRefreshes = refreshes;

  let alive = 0;
  for (const s of sources) if (s.alive) alive++;
  LightingStats.alive = alive;
}

// ─────────────────────────────────────────────────────────────────────────────
// lightingAt — the stealth read
// ─────────────────────────────────────────────────────────────────────────────
const _cache = new Map();
let _cacheFrame = -1;

/**
 * How lit is this point?  **This is the canonical light-exposure query.**
 *
 * Contract:
 *   returns a number in [0, 1]
 *     >= 0.60  brightly lit  (standing in a lamp pool)
 *     0.25..0.60 partially lit
 *     <= 0.15  effectively hidden (a dark alley reads ~0.03-0.06)
 *   Never negative, never NaN, safe before buildCityLighting() (returns the floor).
 *
 * It is computed from exactly the same list the city published
 * (`Game.city.lights`), so it can be swapped in for a caller's own loop without
 * changing the level design: distance falloff `(1 - d/radius)^2` scaled by
 * `intensity / 12`, plus a moonlight term, minus occlusion. Dead lights
 * contribute nothing, so shooting out a lamp really does darken its pool.
 *
 * @param {THREE.Vector3|{x,y,z}} position
 * @param {object} [opts]
 * @param {boolean} [opts.los=true]   raycast the strongest contributors
 * @param {number}  [opts.maxRays=6]  LOS raycast budget for this query
 * @param {object|object[]} [opts.exclude] entity/entities the rays ignore (the player)
 * @param {boolean} [opts.moon=true]  include the moonlight term
 * @param {boolean} [opts.cache=true] reuse a result from this frame at the same 0.5m cell
 * @returns {number} 0..1
 */
export function lightingAt(position, opts = {}) {
  const p = toVec3(position);
  if (!p) return EXPOSURE.ambientFloor;

  const useCache = opts.cache !== false;
  let key = null;
  if (useCache) {
    if (_cacheFrame !== frame || _cache.size > 4096) { _cache.clear(); _cacheFrame = frame; }
    const q = EXPOSURE.cacheQuantize;
    key = `${Math.round(p.x / q)}|${Math.round(p.y / q)}|${Math.round(p.z / q)}|${opts.los === false ? 0 : 1}`;
    const hit = _cache.get(key);
    if (hit !== undefined) return hit;
  }

  const doLos = opts.los !== false;
  const maxRays = Number.isFinite(opts.maxRays) ? opts.maxRays : EXPOSURE.maxRays;
  const exclude = opts.exclude || null;

  // 1. gather raw contributions from every source whose sphere contains p
  const contrib = [];
  const near = nearbySources(p, maxRadius);
  for (let i = 0; i < near.length; i++) {
    const s = near[i];
    if (!s.alive && s.dying <= 0) continue;
    const dx = s.position.x - p.x, dy = s.position.y - p.y, dz = s.position.z - p.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 >= s.radius * s.radius) continue;
    const dd = Math.sqrt(d2);
    const f = 1 - dd / s.radius;
    const c = s.lum * f * f * (s.alive ? s.flick : s.flick * 0.5);
    if (c <= 0.0005) continue;
    contrib.push({ s, c, d: dd });
  }

  // 2. line of sight for the strongest few; the rest are assumed visible (they
  //    are, by construction, too weak to matter to the stealth read)
  let sum = 0;
  if (contrib.length) {
    contrib.sort((a, b) => b.c - a.c);
    const rays = doLos ? Math.min(maxRays, contrib.length) : 0;
    for (let i = 0; i < contrib.length; i++) {
      const e = contrib[i];
      if (i < rays && e.d > 0.35) {
        _dir.set(e.s.position.x - p.x, e.s.position.y - p.y, e.s.position.z - p.z).divideScalar(e.d);
        let blocked = false;
        try {
          const hit = raycast(p, _dir, e.d - 0.30, exclude);
          blocked = !!hit;
        } catch (err) { blocked = false; }
        sum += blocked ? e.c * EXPOSURE.losBlocked : e.c;
      } else {
        sum += e.c;
      }
    }
  }

  // 3. moonlight — an open street is measurably brighter than a covered alley
  let moon = 0;
  if (opts.moon !== false) {
    const sky = getRenderTargets().skyUniforms;
    if (sky) {
      const md = sky.uSunDir.value;
      let blocked = false;
      if (doLos) {
        _v2.set(p.x, p.y + 0.15, p.z);
        _dir.set(md.x, md.y, md.z);
        try { blocked = !!raycast(_v2, _dir, 55, exclude); } catch (err) { blocked = false; }
      }
      moon = blocked ? EXPOSURE.moonOccluded : EXPOSURE.moonOpen;
    }
  }

  const out = Math.min(1, Math.max(0, EXPOSURE.ambientFloor + moon + sum * EXPOSURE.gain));
  if (useCache) _cache.set(key, out);
  return out;
}

/** Alias — `player.js` talks about `lightExposure`, this reads the same number. */
export const lightExposureAt = lightingAt;

// ─────────────────────────────────────────────────────────────────────────────
// Teardown
// ─────────────────────────────────────────────────────────────────────────────
export function disposeCityLighting() {
  if (!inited) return;
  clearSources();
  for (const s of pointPool) scene.remove(s.light);
  for (const s of castPool) {
    if (s.spot.shadow.map) { s.spot.shadow.map.dispose(); s.spot.shadow.map = null; }
    scene.remove(s.spot); scene.remove(s.target);
  }
  pointPool.length = 0;
  castPool.length = 0;
  setKeyLightShadow({ halfExtent: 30, near: 1, far: 190, distance: 85, lead: 24, snap: 1.0 });
  _cache.clear();
  if (Game.lighting === CityLighting) Game.lighting = null;
  inited = false;
}

// ─────────────────────────────────────────────────────────────────────────────
// Hub surface
// ─────────────────────────────────────────────────────────────────────────────
// ── integrator-facing aliases ────────────────────────────────────────────────
// src/mission-main.js calls initLighting(city) / updateLighting(dt) /
// disposeLighting(). These are the names it uses; the *CityLighting names above
// are the full-control versions (separate init and build).

/**
 * One-call setup: allocate the pools (first time only) and ingest the district.
 * Safe to call again for a new contract — the pools are reused, so regenerating
 * the city never recompiles a shader.
 * @param {object|Array} [cityOrLights] CityMap, {lights}, array, or omit for Game.city
 */
export function initLighting(cityOrLights, opts) {
  initCityLighting(opts);
  return buildCityLighting(cityOrLights);
}

/** Per-frame tick. Call before renderFrame(dt). */
export function updateLighting(dt, camera) { return updateCityLighting(dt, camera); }

/**
 * Drop the district's lights. Keeps the pools allocated (so the next contract
 * does not recompile); pass {full:true} to tear the pools down as well.
 */
export function disposeLighting(opts = {}) {
  if (opts.full) return disposeCityLighting();
  if (!inited) return;
  clearSources();
  LightingStats.sources = 0;
  LightingStats.alive = 0;
  return undefined;
}

export const CityLighting = {
  init: initCityLighting,
  build: buildCityLighting,
  update: updateCityLighting,
  initLighting,
  updateLighting,
  disposeLighting,
  lightingAt,
  lightExposureAt: lightingAt,
  killLight,
  reviveLight,
  killLightNear,
  bindLightToEntity,
  lightsNear,
  getLight,
  getLights,
  poolSignature,
  dispose: disposeCityLighting,
  BUDGET: LIGHT_BUDGET,
  LEVELS: EXPOSURE_LEVELS,
  stats: LightingStats,
};

export default CityLighting;
