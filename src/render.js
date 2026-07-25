// ─────────────────────────────────────────────────────────────────────────────
// RENDERING MODULE
// Owns: WebGLRenderer, scene, camera, lighting, procedural sky + IBL, ground,
//       post-processing stack, environment presets, pooled dynamic lights.
//
// Everything here is procedural — no external textures, HDRs or fonts. Works
// fully offline.
//
// Public API (see API.md):
//   initRender(canvas) -> {scene, camera, renderer}
//   renderFrame(dt)
//   setEnvironment(name)
//   ENVIRONMENTS
//   onResize()
// Extras used by other modules:
//   setQuality('low'|'medium'|'high')  getQuality()
//   setGroundVisible(bool)             isGroundVisible()
//   addDynamicLight(color, intensity, distance, life) -> THREE.PointLight
//   releaseDynamicLight(light)         updateDynamicLights(dt)
//   getEnvironment()                   getRenderTargets()
// ─────────────────────────────────────────────────────────────────────────────
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { SSAOPass } from 'three/examples/jsm/postprocessing/SSAOPass.js';

// ── module-level refs (render.js keeps its own; main.js copies them onto Game) ─
let renderer = null;
let scene = null;
let camera = null;
let canvasEl = null;

let composer = null;
let renderPass = null;
let bloomPass = null;
let ssaoPass = null;
let outputPass = null;

let sun = null;            // key light (sun / moon)
let sunTarget = null;
let hemi = null;           // sky/ground bounce
let ambient = null;
let rimA = null;           // cool rim
let rimB = null;           // warm fill
let lightningLight = null; // storm strobe

let skyMesh = null;        // sky dome in the main scene
let skyMat = null;
let skyU = null;           // visible sky uniforms
let envScene = null;       // tiny scene used to bake the PMREM env map
let envSky = null;
let envSkyMat = null;      // IBL dome — deliberately NOT the same material as the
let envU = null;           // visible sky (see deriveIBL)

let pmrem = null;
let envRT = null;

let groundMesh = null;
let groundMat = null;
let groundTex = null;

let quality = 'high';
let groundVisible = true;
let elapsed = 0;
let resizeBound = null;

const MAX_DYNAMIC_LIGHTS = 12;
const dynamicPool = [];    // {light, active, life, age, base, order}
let dynOrder = 0;

const _tmpV = new THREE.Vector3();

// ─────────────────────────────────────────────────────────────────────────────
// Environment presets
// ─────────────────────────────────────────────────────────────────────────────
export const ENVIRONMENTS = [
  { id: 'day', name: 'Clear Day' },
  { id: 'sunset', name: 'Sunset' },
  { id: 'night', name: 'Night' },
  { id: 'void', name: 'Void Studio' },
  { id: 'storm', name: 'Thunderstorm' },
];

// ADDITIVE — NIGHTFALL. `ENVIRONMENTS` above is what the sandbox UI enumerates and
// it is deliberately untouched, so play.html shows the same five buttons it always
// did. Mission code that wants the city preset either calls
// setEnvironment('city_night') directly or reads this list.
export const ALL_ENVIRONMENTS = [
  ...ENVIRONMENTS,
  { id: 'city_night', name: 'Night City' },
];

// Default bloom, i.e. exactly what UnrealBloomPass was constructed with before
// per-environment bloom existed. Any preset without a `bloom` block gets this,
// so the original five are unchanged.
const DEFAULT_BLOOM = { strength: 0.5, radius: 0.55, threshold: 0.9 };

// Full definitions. `sunDir` points FROM the origin TOWARDS the light.
const ENV_DEFS = {
  day: {
    exposure: 1.0,
    sunDir: [-0.55, 0.85, -0.4], sunColor: 0xfff2dc, sunIntensity: 3.9,
    // hemi sky is what an up-facing surface sees when the sun is blocked, so it
    // is the single biggest driver of shadow hue. Keep it cool but desaturated.
    hemiSky: 0xd2dbe2, hemiGround: 0x8c8175, hemiIntensity: 0.56,
    ambient: 0x6e6b66, ambientIntensity: 0.24,
    rimAColor: 0x9fb2c6, rimAIntensity: 0.12, rimADir: [0.7, 0.35, 0.65],
    rimBColor: 0xffd7a8, rimBIntensity: 0.3, rimBDir: [-0.7, 0.2, 0.6],
    skyTop: 0x2a67d2, skyHorizon: 0x93bade, skyBottom: 0x6f7d88,
    skyExponent: 0.42, groundBlend: 0.55, sunSize: 0.00055, sunPower: 1.0, haze: 0.55,
    fog: 0xa3c2de, fogDensity: 0.0034,
    groundColor: 0x8a8884, groundRough: 0.92, groundEnv: 0.3,
    envIntensity: 1.0, iblDesat: 0.75, iblGain: 1.06,
    skyVisible: true, background: null,
    lightning: false,
  },
  sunset: {
    exposure: 1.12,
    sunDir: [0.92, 0.17, -0.35], sunColor: 0xff9a4d, sunIntensity: 2.7,
    hemiSky: 0xf0a97e, hemiGround: 0x3a2c24, hemiIntensity: 0.55,
    ambient: 0x4c3d3a, ambientIntensity: 0.34,
    rimAColor: 0x6f82c6, rimAIntensity: 0.4, rimADir: [-0.85, 0.3, 0.4],
    rimBColor: 0xffb070, rimBIntensity: 0.45, rimBDir: [0.2, 0.5, 0.8],
    skyTop: 0x1d2a63, skyHorizon: 0xff8f46, skyBottom: 0x2b1a20,
    skyExponent: 0.45, groundBlend: 0.5, sunSize: 0.0011, sunPower: 1.35, haze: 1.8,
    fog: 0xcf7040, fogDensity: 0.0062,
    groundColor: 0x7b6558, groundRough: 0.92, groundEnv: 0.45,
    envIntensity: 1.0, iblDesat: 0.45, iblGain: 1.05,
    skyVisible: true, background: null,
    lightning: false,
  },
  night: {
    // Night has to stay playable: moonlit, not black. Shapes must read.
    exposure: 1.5,
    sunDir: [-0.45, 0.78, 0.5], sunColor: 0xc3d2ff, sunIntensity: 1.7,
    hemiSky: 0x5a6478, hemiGround: 0x1d2028, hemiIntensity: 0.75,
    ambient: 0x343a4c, ambientIntensity: 0.62,
    rimAColor: 0x7f9be0, rimAIntensity: 0.3, rimADir: [0.8, 0.25, -0.5],
    rimBColor: 0xff9a5e, rimBIntensity: 0.22, rimBDir: [-0.6, 0.15, 0.7],
    skyTop: 0x070d1c, skyHorizon: 0x243550, skyBottom: 0x080a10,
    skyExponent: 0.7, groundBlend: 0.6, sunSize: 0.0016, sunPower: 0.7, haze: 0.4,
    fog: 0x121c30, fogDensity: 0.0078,
    groundColor: 0x4e5560, groundRough: 0.9, groundEnv: 0.5,
    envIntensity: 1.0, iblDesat: 0.5, iblGain: 1.15,
    skyVisible: true, background: null,
    lightning: false,
  },
  void: {
    exposure: 1.0,
    sunDir: [0.45, 1.0, 0.6], sunColor: 0xffffff, sunIntensity: 2.4,
    hemiSky: 0x76767e, hemiGround: 0x151517, hemiIntensity: 0.7,
    ambient: 0x2a2a2e, ambientIntensity: 0.45,
    rimAColor: 0x88a0ff, rimAIntensity: 0.5, rimADir: [-0.8, 0.3, -0.5],
    rimBColor: 0xffffff, rimBIntensity: 0.35, rimBDir: [0.6, 0.2, -0.75],
    // sky mesh hidden — these values only feed the IBL bake (soft studio dome)
    skyTop: 0xbfc2c8, skyHorizon: 0x8b8e95, skyBottom: 0x2a2b2e,
    skyExponent: 0.5, groundBlend: 0.4, sunSize: 0.05, sunPower: 0.6, haze: 0.0,
    fog: 0x35373d, fogDensity: 0.0042,
    groundColor: 0x35363a, groundRough: 0.85, groundEnv: 0.55,
    envIntensity: 1.05, iblDesat: 0.15, iblGain: 1.0,
    skyVisible: false, background: 0x35373d,
    lightning: false,
  },
  storm: {
    exposure: 1.08,
    sunDir: [-0.35, 0.82, -0.45], sunColor: 0xaebccd, sunIntensity: 1.5,
    hemiSky: 0x69737f, hemiGround: 0x2a2d33, hemiIntensity: 0.9,
    ambient: 0x454a52, ambientIntensity: 0.55,
    rimAColor: 0x7f92aa, rimAIntensity: 0.28, rimADir: [0.85, 0.25, 0.4],
    rimBColor: 0xb8c0c9, rimBIntensity: 0.22, rimBDir: [-0.7, 0.2, -0.6],
    skyTop: 0x252d38, skyHorizon: 0x5b6673, skyBottom: 0x1f2228,
    skyExponent: 0.5, groundBlend: 0.5, sunSize: 0.004, sunPower: 0.35, haze: 0.6,
    fog: 0x49535e, fogDensity: 0.0125,
    groundColor: 0x4b4f55, groundRough: 0.95, groundEnv: 0.5,
    envIntensity: 1.0, iblDesat: 0.35, iblGain: 1.05,
    skyVisible: true, background: null,
    lightning: true,
  },

  // ── ADDITIVE: NIGHTFALL night-city preset ──────────────────────────────────
  // Nothing above this line changed. This preset is deliberately much darker
  // than `night`: `night` has to keep a sandbox readable with no local lights,
  // whereas here the city's own sodium lamps, windows and neon (src/city/
  // lighting.js) are the only reason anything is visible. Ambient/hemi are
  // pushed down hard so unlit geometry is genuinely black enough to hide in,
  // and the moon is a cold rim key rather than a fill.
  city_night: {
    exposure: 1.18,
    sunDir: [-0.36, 0.60, 0.71], sunColor: 0x8fa8dc, sunIntensity: 0.72,
    hemiSky: 0x25314c, hemiGround: 0x090a0e, hemiIntensity: 0.20,
    ambient: 0x0d1120, ambientIntensity: 0.26,
    // cold sky bounce down the street canyons
    rimAColor: 0x42639e, rimAIntensity: 0.09, rimADir: [0.72, 0.42, -0.55],
    // the district's own sodium glow bouncing off wet asphalt — very low, warm
    rimBColor: 0xff9646, rimBIntensity: 0.10, rimBDir: [-0.5, 0.14, 0.75],
    skyTop: 0x02040c, skyHorizon: 0x141d33, skyBottom: 0x010204,
    skyExponent: 0.55, groundBlend: 0.75, sunSize: 0.0024, sunPower: 0.5, haze: 0.32,
    fog: 0x080d1a, fogDensity: 0.0125,
    groundColor: 0x272b33, groundRough: 0.84, groundEnv: 0.45,
    envIntensity: 0.85, iblDesat: 0.55, iblGain: 1.08,
    skyVisible: true, background: null,
    lightning: false,
    // additive-only fields — undefined on every other preset
    stars: 1.0,
    hideGround: true,
    // Tight and selective: only the bulbs and neon should bloom, and the halo
    // must stay small enough that it never lifts the shadows the player hides in.
    bloom: { strength: 0.45, radius: 0.20, threshold: 0.90 },
  },
};

let envName = 'day';
let envDef = ENV_DEFS.day;
// live bloom settings — survives composer rebuilds (setQuality)
let bloomCfg = { ...DEFAULT_BLOOM };

// ─────────────────────────────────────────────────────────────────────────────
// Sky shader (gradient dome + sun disc + glow). Fully procedural.
// ─────────────────────────────────────────────────────────────────────────────
const SKY_VERT = /* glsl */`
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

const SKY_FRAG = /* glsl */`
#include <common>
uniform vec3  uTop;
uniform vec3  uHorizon;
uniform vec3  uBottom;
uniform vec3  uSunColor;
uniform vec3  uSunDir;
uniform float uExponent;
uniform float uGroundBlend;
uniform float uSunSize;
uniform float uSunPower;
uniform float uHaze;
uniform float uFlash;
varying vec3  vDir;

// ── additive (NIGHTFALL) ─────────────────────────────────────────────────────
// Everything star-related is behind a #define that ONLY the city_night preset
// switches on. A runtime "if ( uStars > 0.0 )" would have been correct too, but
// merely having the extra code in the shader shifted one pixel of the sunset
// preset by 1/255 (driver register allocation / FMA contraction). With the
// preprocessor guard the original five compile a character-identical source and
// are provably bit-identical. The material recompiles once on the switch INTO
// city_night, which is a menu action, never mid-mission.
#ifdef NIGHTFALL_STARS
uniform float uStars;
uniform float uTime;

float nfHash21( vec2 p ) {
  p = fract( p * vec2( 127.371, 311.7 ) );
  p += dot( p, p + 47.53 );
  return fract( p.x * p.y );
}

// Star field + a faint galactic band, sampled from the view direction.
vec3 nfStars( vec3 d, float t ) {
  vec2 uv = vec2( atan( d.z, d.x ) * 0.1591549431, asin( clamp( d.y, -1.0, 1.0 ) ) * 0.3183098862 );
  vec3 acc = vec3( 0.0 );

  // two octaves of point stars at different densities
  for ( int o = 0; o < 2; o++ ) {
    float scale = ( o == 0 ) ? 300.0 : 148.0;
    float thresh = ( o == 0 ) ? 0.9825 : 0.9915;
    float gain = ( o == 0 ) ? 1.0 : 2.3;
    vec2 g = uv * scale;
    vec2 id = floor( g );
    vec2 f = fract( g ) - 0.5;
    float h = nfHash21( id + float( o ) * 31.7 );
    if ( h > thresh ) {
      vec2 off = vec2( nfHash21( id + 5.3 ), nfHash21( id + 19.1 ) ) - 0.5;
      float dd = length( f - off * 0.72 );
      float s = smoothstep( 0.19, 0.0, dd );
      float tw = 0.62 + 0.38 * sin( t * 1.7 + h * 260.0 );
      // slight colour scatter: cool white through faint amber
      vec3 tint = mix( vec3( 0.78, 0.86, 1.0 ), vec3( 1.0, 0.9, 0.74 ), nfHash21( id + 3.1 ) );
      acc += tint * s * tw * gain;
    }
  }

  // milky band across a tilted great circle
  vec3 axis = normalize( vec3( 0.42, 0.78, -0.46 ) );
  float band = 1.0 - abs( dot( d, axis ) );
  band = pow( clamp( band, 0.0, 1.0 ), 26.0 );
  acc += vec3( 0.30, 0.34, 0.46 ) * band * 0.22;

  // nothing sits below the skyline
  return acc * smoothstep( -0.03, 0.26, d.y );
}
#endif

// NOTE: do NOT include <colorspace_pars_fragment> or <tonemapping_pars_fragment>
// here. WebGLProgram already injects colorspace_pars into every fragment prefix,
// and injects tonemapping_pars whenever renderer.toneMapping != NoToneMapping
// (i.e. when we draw straight to the canvas on 'low' quality). Including them
// duplicates LinearTosRGB()/toneMapping() and the shader silently fails to
// compile — which showed up as a black sky with the composer disabled.
// The two in-body includes below are guarded and compile to nothing when the
// corresponding feature is off.

void main() {
  vec3 d = normalize( vDir );
  float h = d.y;

  float up = pow( clamp( h, 0.0, 1.0 ), max( uExponent, 0.001 ) );
  vec3 col = mix( uHorizon, uTop, up );

  float down = pow( clamp( -h, 0.0, 1.0 ), max( uGroundBlend, 0.001 ) );
  col = mix( col, uBottom, down );

  vec3 sd = normalize( uSunDir );
  float cd = clamp( dot( d, sd ), 0.0, 1.0 );

  // crisp disc
  float inner = 1.0 - uSunSize;
  float outer = 1.0 - uSunSize * 0.15;
  float disc = smoothstep( inner, outer, cd );

  // atmospheric glow around the sun + broad haze near the horizon
  float glow = pow( cd, 260.0 ) * 0.85
             + pow( cd, 14.0 ) * 0.22 * uHaze
             + pow( cd, 3.0 )  * 0.05 * uHaze;

  float horizonHaze = pow( 1.0 - clamp( abs( h ), 0.0, 1.0 ), 8.0 ) * 0.15 * uHaze;
  col = mix( col, uHorizon, horizonHaze );

  col += uSunColor * ( disc * 3.2 + glow ) * uSunPower;

#ifdef NIGHTFALL_STARS
  col += nfStars( d, uTime ) * uStars;
#endif

  col += vec3( uFlash );

  gl_FragColor = vec4( col, 1.0 );

  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ─────────────────────────────────────────────────────────────────────────────
// Procedural ground texture (checker + grid + speckle), generated on a canvas.
// The base is white so the material `color` can tint it per environment.
// ─────────────────────────────────────────────────────────────────────────────
function makeGroundTexture() {
  const S = 512;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const ctx = c.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, S, S);

  // 4x4 checker — one cell = 1 world unit at the repeat we use
  const cell = S / 4;
  ctx.fillStyle = '#e6e6e6';
  for (let y = 0; y < 4; y++) {
    for (let x = 0; x < 4; x++) {
      if ((x + y) % 2 === 0) ctx.fillRect(x * cell, y * cell, cell, cell);
    }
  }

  // fine speckle so grazing light has something to catch
  let seed = 1337;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < 9000; i++) {
    const a = 0.02 + rnd() * 0.05;
    ctx.fillStyle = rnd() > 0.5 ? `rgba(0,0,0,${a})` : `rgba(255,255,255,${a})`;
    ctx.fillRect(rnd() * S, rnd() * S, 1 + rnd() * 2, 1 + rnd() * 2);
  }

  // minor grid lines
  ctx.strokeStyle = 'rgba(0,0,0,0.13)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let i = 1; i < 4; i++) {
    ctx.moveTo(i * cell + 0.5, 0); ctx.lineTo(i * cell + 0.5, S);
    ctx.moveTo(0, i * cell + 0.5); ctx.lineTo(S, i * cell + 0.5);
  }
  ctx.stroke();

  // major line at the tile border
  ctx.strokeStyle = 'rgba(0,0,0,0.28)';
  ctx.lineWidth = 3;
  ctx.strokeRect(1.5, 1.5, S - 3, S - 3);

  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(125, 125);          // 500u plane / 4u per tile
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  tex.needsUpdate = true;
  return tex;
}

// ─────────────────────────────────────────────────────────────────────────────
// init
// ─────────────────────────────────────────────────────────────────────────────
export function initRender(canvas) {
  canvasEl = canvas || document.getElementById('view');

  renderer = new THREE.WebGLRenderer({
    canvas: canvasEl,
    antialias: true,
    alpha: false,
    powerPreference: 'high-performance',
    stencil: false,
  });
  renderer.setPixelRatio(pixelRatioFor(quality));
  renderer.setSize(window.innerWidth, window.innerHeight, true);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.0;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.autoClear = true;
  renderer.setClearColor(0x000000, 1);

  scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0xc0d8ee, 0.0032);

  camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 6000);
  camera.position.set(14, 9, 18);
  camera.lookAt(0, 1.5, 0);

  // ── lights ────────────────────────────────────────────────────────────────
  sun = new THREE.DirectionalLight(0xfff2dc, 3.3);
  sun.castShadow = true;
  sunTarget = new THREE.Object3D();
  sunTarget.position.set(0, 0, 0);
  scene.add(sunTarget);
  sun.target = sunTarget;
  configureSunShadow(shadowSizeFor(quality));
  scene.add(sun);

  hemi = new THREE.HemisphereLight(0x9dc6ff, 0x6d5c42, 0.55);
  scene.add(hemi);

  ambient = new THREE.AmbientLight(0x506070, 0.22);
  scene.add(ambient);

  rimA = new THREE.DirectionalLight(0x5b8fe0, 0.55);
  rimA.castShadow = false;
  scene.add(rimA);

  rimB = new THREE.DirectionalLight(0xffd7a8, 0.4);
  rimB.castShadow = false;
  scene.add(rimB);

  lightningLight = new THREE.DirectionalLight(0xdfe8ff, 0.0);
  lightningLight.castShadow = false;
  lightningLight.position.set(60, 90, -40);
  scene.add(lightningLight);

  // ── sky dome ──────────────────────────────────────────────────────────────
  skyU = {
    uTop: { value: new THREE.Color(0x2a6cd4) },
    uHorizon: { value: new THREE.Color(0xc3dcf2) },
    uBottom: { value: new THREE.Color(0x6f7d88) },
    uSunColor: { value: new THREE.Color(0xfff2dc) },
    uSunDir: { value: new THREE.Vector3(-0.55, 0.85, -0.4).normalize() },
    uExponent: { value: 0.62 },
    uGroundBlend: { value: 0.55 },
    uSunSize: { value: 0.00055 },
    uSunPower: { value: 1.0 },
    uHaze: { value: 1.0 },
    uFlash: { value: 0.0 },
    uStars: { value: 0.0 },   // additive; 0 for the original five presets
    uTime: { value: 0.0 },
  };

  skyMat = new THREE.ShaderMaterial({
    name: 'SkyDome',
    defines: {},               // NIGHTFALL_STARS is added only by city_night
    uniforms: skyU,
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: true,
    fog: false,
    toneMapped: true,
  });

  const skyGeo = new THREE.SphereGeometry(1, 48, 32);
  skyMesh = new THREE.Mesh(skyGeo, skyMat);
  skyMesh.scale.setScalar(3000);
  skyMesh.renderOrder = -1000;
  skyMesh.frustumCulled = false;
  skyMesh.matrixAutoUpdate = true;
  scene.add(skyMesh);

  // Tiny scene used only for baking the environment map.
  //
  // It gets its OWN material/uniforms rather than sharing the visible dome's.
  // The visible sky wants saturation (it is scenery); the IBL sky wants to be a
  // believable *light source*. Baking a vivid blue dome makes every unlit
  // up-facing surface — above all the ground — go blue-violet in shadow. So the
  // bake uses a desaturated, slightly brighter version of the same gradient.
  envU = {
    uTop: { value: new THREE.Color(0x2a6cd4) },
    uHorizon: { value: new THREE.Color(0xc3dcf2) },
    uBottom: { value: new THREE.Color(0x6f7d88) },
    uSunColor: { value: new THREE.Color(0xfff2dc) },
    uSunDir: { value: new THREE.Vector3(-0.55, 0.85, -0.4).normalize() },
    uExponent: { value: 0.62 },
    uGroundBlend: { value: 0.55 },
    uSunSize: { value: 0.00055 },
    uSunPower: { value: 1.0 },
    uHaze: { value: 1.0 },
    uFlash: { value: 0.0 },
    uStars: { value: 0.0 },   // never stars in the IBL bake — they are not a light source
    uTime: { value: 0.0 },
  };
  envSkyMat = new THREE.ShaderMaterial({
    name: 'SkyDomeIBL',
    uniforms: envU,
    vertexShader: SKY_VERT,
    fragmentShader: SKY_FRAG,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
  });

  envScene = new THREE.Scene();
  envSky = new THREE.Mesh(skyGeo, envSkyMat);
  envSky.scale.setScalar(60);
  envSky.frustumCulled = false;
  envScene.add(envSky);

  pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();

  // ── ground ────────────────────────────────────────────────────────────────
  groundTex = makeGroundTexture();
  groundTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy?.() || 1);
  groundMat = new THREE.MeshStandardMaterial({
    color: 0x9aa2a8,
    map: groundTex,
    roughness: 0.92,
    metalness: 0.0,
    envMapIntensity: 0.4,
  });
  groundMesh = new THREE.Mesh(new THREE.PlaneGeometry(500, 500, 1, 1), groundMat);
  groundMesh.rotation.x = -Math.PI / 2;
  groundMesh.position.y = 0;          // physics ground body is invisible; this is THE ground
  groundMesh.receiveShadow = true;
  groundMesh.castShadow = false;
  groundMesh.name = 'visual-ground';
  groundMesh.userData.noPick = true;
  scene.add(groundMesh);

  // ── pooled dynamic lights (fixed count => no shader recompiles) ────────────
  buildDynamicPool();

  // ── post-processing ───────────────────────────────────────────────────────
  buildComposer();

  // ── environment ───────────────────────────────────────────────────────────
  setEnvironment('day');

  resizeBound = () => onResize();
  window.addEventListener('resize', resizeBound);

  return { scene, camera, renderer };
}

function pixelRatioFor(q) {
  const dpr = typeof devicePixelRatio === 'number' ? devicePixelRatio : 1;
  if (q === 'low') return Math.min(dpr, 1);
  if (q === 'medium') return Math.min(dpr, 1.5);
  return Math.min(dpr, 2);
}

function shadowSizeFor(q) {
  if (q === 'low') return 1024;
  if (q === 'medium') return 2048;
  return 4096;
}

// Tight ~60-unit box around the origin. normalBias (not a big constant bias)
// kills acne without lifting contact shadows off the ground.
function configureSunShadow(size) {
  if (!sun) return;
  const cam = sun.shadow.camera;
  // keyShadow defaults to exactly the values this used to hardcode (30/1/190)
  cam.left = -keyShadow.halfExtent; cam.right = keyShadow.halfExtent;
  cam.top = keyShadow.halfExtent; cam.bottom = -keyShadow.halfExtent;
  cam.near = keyShadow.near; cam.far = keyShadow.far;
  cam.updateProjectionMatrix();

  sun.shadow.mapSize.set(size, size);
  sun.shadow.bias = -0.00018;
  sun.shadow.normalBias = 0.024;
  sun.shadow.radius = 2.2;
  if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; }
  sun.shadow.needsUpdate = true;
}

// ─────────────────────────────────────────────────────────────────────────────
// Post-processing chain
// ─────────────────────────────────────────────────────────────────────────────
function disposeComposer() {
  if (!composer) return;
  for (const p of composer.passes) { try { p.dispose?.(); } catch (e) { /* noop */ } }
  composer.passes.length = 0;
  try { composer.dispose?.(); } catch (e) { /* noop */ }
  composer = null;
  renderPass = null;
  bloomPass = null;
  ssaoPass = null;
  outputPass = null;
}

function buildComposer() {
  disposeComposer();
  if (quality === 'low') return;   // plain forward render, no composer at all

  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);

  composer = new EffectComposer(renderer);
  composer.setPixelRatio(pixelRatioFor(quality));
  composer.setSize(w, h);

  renderPass = new RenderPass(scene, camera);
  composer.addPass(renderPass);

  if (quality === 'high') {
    ssaoPass = new SSAOPass(scene, camera, w, h, 24);
    ssaoPass.kernelRadius = 0.55;
    ssaoPass.minDistance = 0.0016;
    ssaoPass.maxDistance = 0.12;
    ssaoPass.output = SSAOPass.OUTPUT.Default;
    composer.addPass(ssaoPass);
  }

  // subtle — only genuinely hot pixels (fire, muzzle flash, lasers) bloom.
  // bloomCfg is DEFAULT_BLOOM (0.5 / 0.55 / 0.9) for every preset that does not
  // declare its own, so this is the same pass it always was.
  bloomPass = new UnrealBloomPass(
    new THREE.Vector2(w, h), bloomCfg.strength, bloomCfg.radius, bloomCfg.threshold,
  );
  composer.addPass(bloomPass);

  outputPass = new OutputPass();
  composer.addPass(outputPass);
}

export function setQuality(q) {
  if (q !== 'low' && q !== 'medium' && q !== 'high') return quality;
  if (q === quality) return quality;
  quality = q;
  if (!renderer) return quality;

  renderer.setPixelRatio(pixelRatioFor(quality));
  configureSunShadow(shadowSizeFor(quality));
  buildComposer();
  onResize();
  return quality;
}

export function getQuality() { return quality; }

// ─────────────────────────────────────────────────────────────────────────────
// Environments
// ─────────────────────────────────────────────────────────────────────────────
export function setEnvironment(name) {
  const def = ENV_DEFS[name] || ENV_DEFS.day;
  envName = ENV_DEFS[name] ? name : 'day';
  envDef = def;
  if (!renderer || !scene) return envName;

  renderer.toneMappingExposure = def.exposure;

  // key light
  const dir = new THREE.Vector3(def.sunDir[0], def.sunDir[1], def.sunDir[2]).normalize();
  sun.position.copy(dir).multiplyScalar(85);
  sun.color.setHex(def.sunColor);
  sun.intensity = def.sunIntensity;
  sunTarget.position.set(0, 0, 0);
  sunTarget.updateMatrixWorld();

  // fills
  hemi.color.setHex(def.hemiSky);
  hemi.groundColor.setHex(def.hemiGround);
  hemi.intensity = def.hemiIntensity;

  ambient.color.setHex(def.ambient);
  ambient.intensity = def.ambientIntensity;

  rimA.color.setHex(def.rimAColor);
  rimA.intensity = def.rimAIntensity;
  rimA.position.set(def.rimADir[0], def.rimADir[1], def.rimADir[2]).normalize().multiplyScalar(60);

  rimB.color.setHex(def.rimBColor);
  rimB.intensity = def.rimBIntensity;
  rimB.position.set(def.rimBDir[0], def.rimBDir[1], def.rimBDir[2]).normalize().multiplyScalar(60);

  lightningLight.intensity = 0;

  // sky
  skyU.uTop.value.setHex(def.skyTop);
  skyU.uHorizon.value.setHex(def.skyHorizon);
  skyU.uBottom.value.setHex(def.skyBottom);
  skyU.uSunColor.value.setHex(def.sunColor);
  skyU.uSunDir.value.copy(dir);
  skyU.uExponent.value = def.skyExponent;
  skyU.uGroundBlend.value = def.groundBlend;
  skyU.uSunSize.value = def.sunSize;
  skyU.uSunPower.value = def.sunPower;
  skyU.uHaze.value = def.haze;
  skyU.uFlash.value = 0;
  skyU.uStars.value = def.stars ?? 0;      // additive: 0 unless the preset asks
  setStarDefine((def.stars ?? 0) > 0);     // and the code is not even compiled in
  skyMesh.visible = def.skyVisible !== false;

  // IBL dome: same gradient, pulled toward neutral so shadows stay believable
  const desat = def.iblDesat ?? 0.5;
  const gain = def.iblGain ?? 1.0;
  deriveIBL(envU.uTop.value, def.skyTop, desat, gain);
  deriveIBL(envU.uHorizon.value, def.skyHorizon, desat, gain);
  deriveIBL(envU.uBottom.value, def.skyBottom, desat * 0.5, gain);
  envU.uSunColor.value.setHex(def.sunColor);          // keep the sun spec warm
  envU.uSunDir.value.copy(dir);
  envU.uExponent.value = def.skyExponent;
  envU.uGroundBlend.value = def.groundBlend;
  envU.uSunSize.value = Math.max(def.sunSize, 0.002); // slightly softer highlight
  envU.uSunPower.value = def.sunPower;
  envU.uHaze.value = def.haze;
  envU.uFlash.value = 0;
  envU.uStars.value = 0;

  // background for skyless environments
  if (def.background != null) {
    if (scene.background && scene.background.isColor) scene.background.setHex(def.background);
    else scene.background = new THREE.Color(def.background);
  } else {
    scene.background = null;
  }

  // fog matched to the sky
  if (!scene.fog || !scene.fog.isFogExp2) scene.fog = new THREE.FogExp2(def.fog, def.fogDensity);
  scene.fog.color.setHex(def.fog);
  scene.fog.density = def.fogDensity;

  // ground tint
  groundMat.color.setHex(def.groundColor);
  groundMat.roughness = def.groundRough;
  groundMat.envMapIntensity = def.groundEnv ?? 0.5;
  groundMat.needsUpdate = true;
  // additive: a preset may suppress the 500u sandbox plane (the city lays its own
  // streets). `hideGround` is undefined on the original five => no change.
  applyGroundVisibility();

  // additive: per-preset bloom. Presets without a `bloom` block get DEFAULT_BLOOM,
  // which is byte-for-byte the values UnrealBloomPass was always constructed with.
  bloomCfg = { ...DEFAULT_BLOOM, ...(def.bloom || {}) };
  applyBloom();

  // storm state
  storm.enabled = !!def.lightning;
  storm.active = false;
  storm.next = 2.0 + Math.random() * 5.0;

  regenerateEnvMap();
  return envName;
}

export function getEnvironment() { return envName; }

// Toggle the star block in the visible sky dome only (the IBL dome never gets
// it — stars are not a light source). Only touches the material when the flag
// actually changes, so this is not a per-frame recompile.
function setStarDefine(on) {
  if (!skyMat) return;
  // NOTE: the define's VALUE is '' (that is how you emit a bare `#define X` in
  // three), so this must be a key-presence test. `!!skyMat.defines.X` is always
  // false and would leave the star code compiled in forever once city_night had
  // been visited.
  const has = Object.prototype.hasOwnProperty.call(skyMat.defines, 'NIGHTFALL_STARS');
  if (has === !!on) return;
  if (on) skyMat.defines.NIGHTFALL_STARS = '';
  else delete skyMat.defines.NIGHTFALL_STARS;
  skyMat.needsUpdate = true;
}

// Pull `hex` toward its own luminance by `desat` (0 = untouched, 1 = grey) and
// scale by `gain`. Writes into `out` (a THREE.Color) in the working color space.
function deriveIBL(out, hex, desat, gain) {
  out.setHex(hex);
  const l = out.r * 0.2126 + out.g * 0.7152 + out.b * 0.0722;
  out.r += (l - out.r) * desat;
  out.g += (l - out.g) * desat;
  out.b += (l - out.b) * desat;
  out.multiplyScalar(gain);
  return out;
}

function regenerateEnvMap() {
  if (!pmrem || !envScene) return;
  const prev = envRT;
  try {
    envRT = pmrem.fromScene(envScene, 0.03, 0.1, 200);
    scene.environment = envRT.texture;
    scene.environmentIntensity = envDef.envIntensity ?? 1.0;
  } catch (e) {
    console.warn('[render] PMREM bake failed:', e);
    return;
  }
  if (prev) prev.dispose();
}

// ─────────────────────────────────────────────────────────────────────────────
// Ground
// ─────────────────────────────────────────────────────────────────────────────
export function setGroundVisible(b) {
  groundVisible = !!b;
  applyGroundVisibility();
  return groundVisible;
}
export function isGroundVisible() { return groundVisible; }

// `envDef.hideGround` is undefined for the original five presets, so this is
// identical to the previous `groundMesh.visible = groundVisible`.
function applyGroundVisibility() {
  if (!groundMesh) return;
  groundMesh.visible = groundVisible && !envDef.hideGround;
}

// ─────────────────────────────────────────────────────────────────────────────
// Bloom (ADDITIVE). city/lighting.js tunes this so lamps and neon glow without
// lifting the blacks. Passing nothing restores the current environment's preset.
// ─────────────────────────────────────────────────────────────────────────────
function applyBloom() {
  if (!bloomPass) return;
  bloomPass.strength = bloomCfg.strength;
  bloomPass.radius = bloomCfg.radius;
  bloomPass.threshold = bloomCfg.threshold;
}

export function setBloom(cfg) {
  if (cfg) bloomCfg = { ...bloomCfg, ...cfg };
  else bloomCfg = { ...DEFAULT_BLOOM, ...(envDef.bloom || {}) };
  applyBloom();
  return { ...bloomCfg };
}

export function getBloom() { return { ...bloomCfg }; }

/** Override tone-mapping exposure (pass nothing to restore the preset's value). */
export function setExposure(v) {
  if (!renderer) return 1;
  renderer.toneMappingExposure = (typeof v === 'number' && isFinite(v)) ? v : envDef.exposure;
  return renderer.toneMappingExposure;
}

/** Retune the exponential fog without switching environment. */
export function setFog(color, density) {
  if (!scene || !scene.fog) return null;
  if (color != null) scene.fog.color.set(color);
  if (typeof density === 'number' && isFinite(density)) scene.fog.density = density;
  return { color: scene.fog.color.getHex(), density: scene.fog.density };
}

// ─────────────────────────────────────────────────────────────────────────────
// Dynamic lights — fixed pool, always in the scene so the light count (and
// therefore the compiled shader permutation) never changes at runtime.
// ─────────────────────────────────────────────────────────────────────────────
function buildDynamicPool() {
  for (const slot of dynamicPool) { if (slot.light.parent) slot.light.parent.remove(slot.light); }
  dynamicPool.length = 0;
  for (let i = 0; i < MAX_DYNAMIC_LIGHTS; i++) {
    const l = new THREE.PointLight(0xffffff, 0, 8, 2);
    l.castShadow = false;
    l.visible = true;            // kept visible with intensity 0 => no recompile
    l.userData.dynamicSlot = i;
    scene.add(l);
    dynamicPool.push({ light: l, active: false, life: 0, age: 0, base: 0, order: 0 });
  }
}

/**
 * Grab a pooled PointLight for an explosion / fire / muzzle flash.
 * @param {number|THREE.Color} color
 * @param {number} intensity   peak intensity
 * @param {number} distance    falloff distance (world units)
 * @param {number} life        seconds until it fades out. <= 0 keeps it alive
 *                             until releaseDynamicLight() is called.
 * @returns {THREE.PointLight} position it yourself: light.position.copy(p)
 */
export function addDynamicLight(color = 0xffaa44, intensity = 8, distance = 12, life = 0.35) {
  if (!dynamicPool.length) return null;

  let slot = dynamicPool.find((s) => !s.active);
  if (!slot) {
    // recycle the oldest (smallest order) — steals from the longest-running one
    slot = dynamicPool[0];
    for (const s of dynamicPool) if (s.order < slot.order) slot = s;
  }

  slot.active = true;
  slot.life = life;
  slot.age = 0;
  slot.base = intensity;
  slot.order = ++dynOrder;

  const l = slot.light;
  if (color instanceof THREE.Color) l.color.copy(color); else l.color.setHex(color);
  l.distance = distance;
  l.decay = 2;
  l.intensity = intensity;
  l.castShadow = false;
  l.userData.persistent = life <= 0;
  return l;
}

/** Return a light acquired with life <= 0 back to the pool. */
export function releaseDynamicLight(light) {
  if (!light) return;
  const slot = dynamicPool.find((s) => s.light === light);
  if (!slot) return;
  slot.active = false;
  slot.light.intensity = 0;
}

export function updateDynamicLights(dt) {
  for (const s of dynamicPool) {
    if (!s.active) { if (s.light.intensity !== 0) s.light.intensity = 0; continue; }
    if (s.life <= 0) { s.light.intensity = s.base; continue; }  // persistent
    s.age += dt;
    const t = s.age / s.life;
    if (t >= 1) {
      s.active = false;
      s.light.intensity = 0;
    } else {
      // fast, punchy falloff — reads like a real flash
      const f = Math.pow(1 - t, 1.6);
      s.light.intensity = s.base * f;
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Storm lightning
// ─────────────────────────────────────────────────────────────────────────────
const storm = { enabled: false, active: false, next: 4, t: 0, dur: 0.7, strength: 1 };

function flashEnvelope(t) {
  const attack = Math.min(1, t * 45);
  const decay = Math.exp(-t * 3.8);
  const strobe = 0.45 + 0.55 * Math.max(0, Math.sin(t * 44));
  return Math.max(0, attack * decay * strobe);
}

function updateStorm(dt) {
  if (!lightningLight) return;

  if (!storm.enabled) {
    if (lightningLight.intensity !== 0) {
      lightningLight.intensity = 0;
      skyU.uFlash.value = 0;
      hemi.intensity = envDef.hemiIntensity;
      renderer.toneMappingExposure = envDef.exposure;
    }
    return;
  }

  if (storm.active) {
    storm.t += dt;
    if (storm.t >= storm.dur) {
      storm.active = false;
      storm.next = 3.5 + Math.random() * 9;
      lightningLight.intensity = 0;
      skyU.uFlash.value = 0;
      hemi.intensity = envDef.hemiIntensity;
      renderer.toneMappingExposure = envDef.exposure;
    } else {
      const e = flashEnvelope(storm.t) * storm.strength;
      lightningLight.intensity = 16 * e;
      skyU.uFlash.value = 0.85 * e;
      hemi.intensity = envDef.hemiIntensity * (1 + 2.4 * e);
      renderer.toneMappingExposure = envDef.exposure * (1 + 0.32 * e);
    }
  } else {
    storm.next -= dt;
    if (storm.next <= 0) {
      storm.active = true;
      storm.t = 0;
      storm.dur = 0.55 + Math.random() * 0.5;
      storm.strength = 0.45 + Math.random() * 0.75;
      const a = Math.random() * Math.PI * 2;
      lightningLight.position.set(Math.cos(a) * 80, 70 + Math.random() * 50, Math.sin(a) * 80);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Frame
// ─────────────────────────────────────────────────────────────────────────────
export function renderFrame(dt) {
  if (!renderer || !scene || !camera) return;
  const d = Math.min(Math.max(dt || 0, 0), 0.1);
  elapsed += d;

  // the sky dome always rides with the camera
  if (skyMesh && skyMesh.visible) skyMesh.position.copy(camera.position);
  // additive: only read inside the `uStars > 0.0` branch, so this is inert for
  // the original five presets.
  if (skyU) skyU.uTime.value = elapsed;

  // keep the shadow frustum centred on the action (camera focus point)
  updateSunFraming();

  updateDynamicLights(d);
  updateStorm(d);

  if (composer && quality !== 'low') composer.render(d);
  else renderer.render(scene, camera);
}

// Slide the sun (and therefore its ortho shadow box) so the 60-unit shadow
// volume always surrounds whatever the camera is looking at.
const _sunAnchor = new THREE.Vector3();
function updateSunFraming() {
  if (!sun) return;
  camera.getWorldDirection(_tmpV);
  _sunAnchor.copy(camera.position)
    .addScaledVector(_tmpV, Math.min(keyShadow.lead, camera.position.length() * 0.5 + 8));
  _sunAnchor.y = 0;
  // snap to texel-ish increments to stop shadow crawl while panning
  const step = keyShadow.snap;
  _sunAnchor.x = Math.round(_sunAnchor.x / step) * step;
  _sunAnchor.z = Math.round(_sunAnchor.z / step) * step;

  const dir = skyU.uSunDir.value;
  sun.position.set(
    _sunAnchor.x + dir.x * keyShadow.distance,
    _sunAnchor.y + dir.y * keyShadow.distance,
    _sunAnchor.z + dir.z * keyShadow.distance,
  );
  sunTarget.position.copy(_sunAnchor);
  sunTarget.updateMatrixWorld();
}

// ─────────────────────────────────────────────────────────────────────────────
// Resize
// ─────────────────────────────────────────────────────────────────────────────
export function onResize() {
  if (!renderer || !camera) return;
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);

  camera.aspect = w / h;
  camera.updateProjectionMatrix();

  renderer.setPixelRatio(pixelRatioFor(quality));
  renderer.setSize(w, h, true);

  if (composer) {
    composer.setPixelRatio(pixelRatioFor(quality));
    composer.setSize(w, h);
  }
  if (bloomPass) bloomPass.setSize(w, h);
}

// ─────────────────────────────────────────────────────────────────────────────
// Teardown (used by hot-reload / tests; harmless otherwise)
// ─────────────────────────────────────────────────────────────────────────────
export function disposeRender() {
  if (resizeBound) window.removeEventListener('resize', resizeBound);
  resizeBound = null;
  disposeComposer();
  if (envRT) { envRT.dispose(); envRT = null; }
  if (pmrem) { pmrem.dispose(); pmrem = null; }
  if (groundTex) { groundTex.dispose(); groundTex = null; }
  if (renderer) { renderer.dispose(); }
}

export function getRenderTargets() {
  return {
    renderer, scene, camera, composer, sun, hemi, ambient, ground: groundMesh, sky: skyMesh,
    // additive fields — nothing previously read this object by shape
    rimA, rimB, bloom: bloomPass, ssao: ssaoPass, skyUniforms: skyU, envDef,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Sun/moon shadow framing (ADDITIVE hook).
//
// The sandbox wants a tight 60u shadow box around the origin. A city district is
// hundreds of metres across and the moon has to keep casting long silhouettes
// wherever the player walks, so city/lighting.js widens the ortho box and pushes
// the anchor further ahead of the camera. Defaults reproduce the original values
// exactly, so calling this with no arguments is a no-op for the sandbox.
// ─────────────────────────────────────────────────────────────────────────────
const keyShadow = { halfExtent: 30, near: 1, far: 190, distance: 85, lead: 24, snap: 1.0 };

export function setKeyLightShadow(opts = {}) {
  Object.assign(keyShadow, opts);
  if (!sun) return { ...keyShadow };
  const cam = sun.shadow.camera;
  cam.left = -keyShadow.halfExtent; cam.right = keyShadow.halfExtent;
  cam.top = keyShadow.halfExtent; cam.bottom = -keyShadow.halfExtent;
  cam.near = keyShadow.near; cam.far = keyShadow.far;
  cam.updateProjectionMatrix();
  sun.shadow.needsUpdate = true;
  return { ...keyShadow };
}

export function getKeyLightShadow() { return { ...keyShadow }; }
