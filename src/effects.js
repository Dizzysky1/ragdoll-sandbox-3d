// effects.js — pooled GPU particle systems, decals, beams, flashes.
// Everything is allocated once at init; runtime calls only write into flat typed arrays.
import * as THREE from 'three';
import { Game } from './game.js';
import { mat } from './materials.js';
import { raycast, world } from './physics.js';

const GROUND_Y = 0.015;
const DECAL_FADE_IN = 0.18;   // seconds; absolute, independent of decal lifetime
// Painted content fills only the middle ~60% of an atlas cell, so the quad is scaled up
// to make the `size` argument mean the visible width of the splat rather than the quad's.
const DECAL_QUAD_SCALE = 1.6;

// ── small helpers (no allocation) ────────────────────────────────────────────
const _tmpQ = new THREE.Quaternion();
const _rollQ = new THREE.Quaternion();
const _rayO = { x: 0, y: 0, z: 0 };
// dedicated: _orient() clobbers _tmpV/_tmpV2/_tmpV3, so a direction handed to
// decals.add() must never be one of those.
const _dirV = new THREE.Vector3();
const _tmpV = new THREE.Vector3();
const _tmpV2 = new THREE.Vector3();
const _tmpV3 = new THREE.Vector3();
const _tmpM = new THREE.Matrix4();
const _tmpS = new THREE.Vector3(1, 1, 1);
const _UP = new THREE.Vector3(0, 1, 0);
const _FWD = new THREE.Vector3(0, 0, 1);

function gx(p) { return p ? (p.x || 0) : 0; }
function gy(p) { return p ? (p.y || 0) : 0; }
function gz(p) { return p ? (p.z || 0) : 0; }
function rnd(a, b) { return a + Math.random() * (b - a); }

// per-instance colour jitter so a cluster of splats never looks like one stamp
function jitterColor(base, lo, hi) {
  const k = rnd(lo, hi);
  const r = Math.min(255, ((base >> 16) & 255) * k) | 0;
  const g = Math.min(255, ((base >> 8) & 255) * k * rnd(0.82, 1.1)) | 0;
  const b = Math.min(255, (base & 255) * k * rnd(0.82, 1.1)) | 0;
  return (r << 16) | (g << 8) | b;
}

function shapeRadius(s) {
  if (!s) return 0.3;
  switch (s.type) {
    case 'box': return Math.max(s.size[0], s.size[1], s.size[2]) * 0.5;
    case 'sphere': return s.radius;
    case 'capsule':
    case 'cylinder':
    case 'cone': return Math.max(s.radius, s.halfHeight);
    default: return 0.35;
  }
}

// ── procedural sprite textures ───────────────────────────────────────────────
function canvas(size) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  return c;
}

function texSoft(size = 64) {
  const c = canvas(size), g = c.getContext('2d');
  const grd = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grd.addColorStop(0.0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.35, 'rgba(255,255,255,0.72)');
  grd.addColorStop(0.7, 'rgba(255,255,255,0.20)');
  grd.addColorStop(1.0, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.needsUpdate = true;
  return t;
}

function texSharp(size = 32) {
  const c = canvas(size), g = c.getContext('2d');
  const grd = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  grd.addColorStop(0.0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.18, 'rgba(255,255,255,0.95)');
  grd.addColorStop(0.42, 'rgba(255,255,255,0.28)');
  grd.addColorStop(1.0, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, size, size);
  const t = new THREE.CanvasTexture(c);
  t.needsUpdate = true;
  return t;
}

function texPuff(size = 96) {
  const c = canvas(size), g = c.getContext('2d');
  const h = size / 2;
  for (let i = 0; i < 18; i++) {
    const a = Math.random() * Math.PI * 2;
    const r = Math.random() * h * 0.42;
    const x = h + Math.cos(a) * r, y = h + Math.sin(a) * r;
    const rad = h * (0.20 + Math.random() * 0.30);
    const grd = g.createRadialGradient(x, y, 0, x, y, rad);
    grd.addColorStop(0, 'rgba(255,255,255,0.36)');
    grd.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grd;
    g.beginPath(); g.arc(x, y, rad, 0, Math.PI * 2); g.fill();
  }
  // circular mask so edges never clip square
  g.globalCompositeOperation = 'destination-in';
  const m = g.createRadialGradient(h, h, 0, h, h, h);
  m.addColorStop(0.0, 'rgba(255,255,255,1)');
  m.addColorStop(0.72, 'rgba(255,255,255,0.9)');
  m.addColorStop(1.0, 'rgba(255,255,255,0)');
  g.fillStyle = m; g.fillRect(0, 0, size, size);
  g.globalCompositeOperation = 'source-over';
  const t = new THREE.CanvasTexture(c);
  t.needsUpdate = true;
  return t;
}

// ── splat atlas ──────────────────────────────────────────────────────────────
// One 4x4 texture holding 16 hand-rolled splat variants. Instances pick a cell
// (plus a mirror flip, a roll and an aspect ratio) so repeats never read as repeats.
// Symmetry is the enemy here: evenly-spaced satellite lobes are what made the old
// single sprite look like a paw print, so every angle/radius below is biased random.
const ATLAS_N = 4;
const ATLAS_CELL = 128;
const CELL_UV = 1 / ATLAS_N;
const CELLS_POOL = [0, 1, 2, 3, 4, 5, 6];      // ground pools — irregular, asymmetric
const CELLS_DIR = [7, 8, 9, 10, 11, 12];       // directional spatter — tail toward +X
const CELLS_MARK = [13, 14, 15];               // generic soft marks — scorch, bullet holes

// closed wobbly path through n jittered control points, smoothed via midpoints
function blobPath(g, cx, cy, rx, ry, wobble, n) {
  const px = [], py = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const k = 1 - wobble + Math.random() * wobble * 2;
    px.push(cx + Math.cos(a) * rx * k);
    py.push(cy + Math.sin(a) * ry * k);
  }
  g.beginPath();
  g.moveTo((px[n - 1] + px[0]) / 2, (py[n - 1] + py[0]) / 2);
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    g.quadraticCurveTo(px[i], py[i], (px[i] + px[j]) / 2, (py[i] + py[j]) / 2);
  }
  g.closePath();
}

function drawPoolCell(g, S) {
  const R = S * 0.24;
  // thin outer film: off-centre so the mass is never symmetrical
  const ox = rnd(-R * 0.22, R * 0.22), oy = rnd(-R * 0.22, R * 0.22);
  g.fillStyle = 'rgba(255,255,255,0.55)';
  blobPath(g, ox, oy, R * rnd(0.95, 1.25), R * rnd(0.82, 1.12), 0.34, 13); g.fill();
  // thick core, offset again — this is what reads dark in the shader
  g.fillStyle = 'rgba(255,255,255,1)';
  blobPath(g, ox + rnd(-R * 0.24, R * 0.24), oy + rnd(-R * 0.24, R * 0.24),
    R * rnd(0.5, 0.76), R * rnd(0.46, 0.7), 0.28, 11); g.fill();
  // a lobe or two fused onto one side only
  const lobeA = Math.random() * Math.PI * 2;
  for (let i = 0, n = 1 + (Math.random() * 2 | 0); i < n; i++) {
    const a = lobeA + rnd(-0.7, 0.7);
    const d = R * rnd(0.6, 1.0);
    g.fillStyle = 'rgba(255,255,255,0.9)';
    blobPath(g, ox + Math.cos(a) * d, oy + Math.sin(a) * d,
      R * rnd(0.2, 0.42), R * rnd(0.18, 0.36), 0.4, 9); g.fill();
  }
  // detached droplets: random angles clustered to one side, never evenly spaced
  const bias = Math.random() * Math.PI * 2;
  const spread = rnd(0.5, 1.6);
  for (let i = 0, n = 5 + (Math.random() * 6 | 0); i < n; i++) {
    const a = bias + (Math.random() - 0.5) * Math.PI * 2 * spread;
    const d = R * rnd(1.15, 1.62);
    const sr = R * rnd(0.045, 0.17);
    g.fillStyle = 'rgba(255,255,255,' + rnd(0.72, 1) + ')';
    blobPath(g, ox + Math.cos(a) * d, oy + Math.sin(a) * d,
      sr * rnd(0.75, 1.5), sr, 0.42, 8); g.fill();
  }
  // fine specks
  for (let i = 0, n = 8 + (Math.random() * 10 | 0); i < n; i++) {
    const a = bias + (Math.random() - 0.5) * 6.2;
    const d = R * rnd(0.9, 1.68);
    g.fillStyle = 'rgba(255,255,255,' + rnd(0.5, 0.95) + ')';
    g.beginPath();
    g.ellipse(ox + Math.cos(a) * d, oy + Math.sin(a) * d,
      S * rnd(0.004, 0.014), S * rnd(0.004, 0.012), Math.random() * 3.14, 0, 6.2832);
    g.fill();
  }
}

function drawDirCell(g, S) {
  const R = S * 0.19;
  // impact mass sits back on the -X side, everything streaks toward +X
  const cx = -S * 0.13, cy = rnd(-S * 0.03, S * 0.03);
  g.fillStyle = 'rgba(255,255,255,0.5)';
  blobPath(g, cx, cy, R * rnd(1.0, 1.35), R * rnd(0.8, 1.1), 0.36, 13); g.fill();
  g.fillStyle = 'rgba(255,255,255,1)';
  blobPath(g, cx + rnd(-R * 0.2, R * 0.2), cy + rnd(-R * 0.2, R * 0.2),
    R * rnd(0.52, 0.8), R * rnd(0.42, 0.68), 0.3, 11); g.fill();

  // run marks dripping back off the mass
  for (let i = 0, n = 2 + (Math.random() * 3 | 0); i < n; i++) {
    const sx = cx + rnd(-R * 0.7, R * 0.7);
    const len = R * rnd(0.5, 1.5);
    g.fillStyle = 'rgba(255,255,255,' + rnd(0.55, 0.9) + ')';
    g.beginPath();
    g.ellipse(sx, cy + len * 0.5, S * rnd(0.008, 0.018), len * 0.5, 0, 0, 6.2832);
    g.fill();
  }

  // cone of droplets thrown forward: smaller and sparser with distance
  for (let i = 0, n = 16 + (Math.random() * 12 | 0); i < n; i++) {
    const f = Math.random();
    const x = cx + R * 0.6 + f * S * 0.46;
    const y = cy + (Math.random() - 0.5) * S * 0.36 * (0.25 + f);
    if (Math.abs(y) > S * 0.4 || x > S * 0.44) continue;
    const sr = S * rnd(0.006, 0.030) * (1.15 - f * 0.75);
    g.fillStyle = 'rgba(255,255,255,' + rnd(0.6, 1) + ')';
    blobPath(g, x, y, sr * rnd(1.0, 2.1), sr, 0.4, 7); g.fill();
  }
}

function drawMarkCell(g, S) {
  const R = S * 0.3;
  const ox = rnd(-S * 0.02, S * 0.02), oy = rnd(-S * 0.02, S * 0.02);
  const grd = g.createRadialGradient(ox, oy, 0, ox, oy, R);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.55, 'rgba(255,255,255,0.8)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.save();
  blobPath(g, ox, oy, R * rnd(0.92, 1.05), R * rnd(0.92, 1.05), 0.16, 14);
  g.clip();
  g.fillStyle = grd;
  g.fillRect(-S / 2, -S / 2, S, S);
  g.restore();
}

function texSplatAtlas() {
  const S = ATLAS_CELL, N = ATLAS_N;
  const c = canvas(S * N), g = c.getContext('2d');
  g.clearRect(0, 0, S * N, S * N);
  for (let idx = 0; idx < N * N; idx++) {
    const x0 = (idx % N) * S, y0 = ((idx / N) | 0) * S;
    g.save();
    g.beginPath(); g.rect(x0, y0, S, S); g.clip();   // guard: never bleed into a neighbour
    g.translate(x0 + S / 2, y0 + S / 2);
    if (CELLS_DIR.indexOf(idx) >= 0) drawDirCell(g, S);
    else if (CELLS_MARK.indexOf(idx) >= 0) drawMarkCell(g, S);
    else drawPoolCell(g, S);
    g.restore();
  }
  const t = new THREE.CanvasTexture(c);
  t.needsUpdate = true;
  return t;
}

function texStar(size = 128) {
  const c = canvas(size), g = c.getContext('2d');
  const h = size / 2;
  const grd = g.createRadialGradient(h, h, 0, h, h, h * 0.55);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.45, 'rgba(255,255,255,0.35)');
  grd.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grd; g.fillRect(0, 0, size, size);
  g.strokeStyle = 'rgba(255,255,255,0.85)';
  g.lineWidth = size * 0.035;
  g.lineCap = 'round';
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2 + 0.3;
    const len = h * (0.55 + Math.random() * 0.42);
    g.beginPath();
    g.moveTo(h, h);
    g.lineTo(h + Math.cos(a) * len, h + Math.sin(a) * len);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.needsUpdate = true;
  return t;
}

// ── shaders ──────────────────────────────────────────────────────────────────
const VS_POINTS = /* glsl */`
attribute float psize;
attribute float palpha;
attribute vec3 pcolor;
uniform float uScale;
varying vec3 vColor;
varying float vAlpha;
void main() {
  vColor = pcolor;
  vAlpha = palpha;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  float d = max(0.15, -mv.z);
  gl_PointSize = clamp(psize * uScale / d, 1.0, 340.0);
  gl_Position = projectionMatrix * mv;
}`;

const FS_POINTS = /* glsl */`
uniform sampler2D uMap;
varying vec3 vColor;
varying float vAlpha;
void main() {
  vec4 t = texture2D(uMap, gl_PointCoord);
  float a = t.a * vAlpha;
  if (a < 0.008) discard;
  gl_FragColor = vec4(vColor, a);
}`;

const VS_DECAL = /* glsl */`
attribute vec3 icolor;
attribute float ialpha;
attribute vec4 iuv;          // xy = atlas cell corner, zw = signed cell size (negative = mirrored)
varying vec3 vC;
varying float vA;
varying vec2 vUv;
void main() {
  vC = icolor; vA = ialpha;
  vUv = iuv.xy + uv * iuv.zw;
  gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
}`;

const FS_DECAL = /* glsl */`
uniform sampler2D uMap;
varying vec3 vC;
varying float vA;
varying vec2 vUv;
void main() {
  float t = texture2D(uMap, vUv).a;   // texture alpha doubles as film thickness
  float a = t * vA;
  if (a < 0.012) discard;
  // pooled blood goes near-black in the middle and stays redder where the film is thin
  gl_FragColor = vec4(vC * mix(1.15, 0.45, t), a);
}`;

const VS_LINE = /* glsl */`
attribute vec3 lcolor;
attribute float lalpha;
varying vec3 vC;
varying float vA;
void main() {
  vC = lcolor; vA = lalpha;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const FS_LINE = /* glsl */`
varying vec3 vC;
varying float vA;
void main() {
  if (vA < 0.01) discard;
  gl_FragColor = vec4(vC, vA);
}`;

// shared uniform object referenced by every points material
const U_SCALE = { value: 520 };

function markRange(attr, floats) {
  attr.needsUpdate = true;
  if (typeof attr.clearUpdateRanges === 'function') {
    attr.clearUpdateRanges();
    attr.addUpdateRange(0, floats);
  } else if (attr.updateRange) {
    attr.updateRange.offset = 0;
    attr.updateRange.count = floats;
  }
}

// ── pooled CPU-simulated particle system ─────────────────────────────────────
class ParticleSystem {
  constructor(opts) {
    const n = this.cap = opts.capacity;
    this.count = 0;
    this.cursor = 0;

    this.pos = new Float32Array(n * 3);
    this.vel = new Float32Array(n * 3);
    this.colA = new Float32Array(n * 3);
    this.colB = new Float32Array(n * 3);
    this.colOut = new Float32Array(n * 3);
    this.life = new Float32Array(n);
    this.maxLife = new Float32Array(n);
    this.size0 = new Float32Array(n);
    this.sizeOut = new Float32Array(n);
    this.alpha0 = new Float32Array(n);
    this.alphaOut = new Float32Array(n);

    this.gravity = opts.gravity ?? -18;
    this.drag = opts.drag ?? 0.2;
    this.grow = opts.grow ?? 0;
    this.ground = opts.ground || 'none';   // none | bounce | stick | kill | splat
    this.bounce = opts.bounce ?? 0.32;
    this.turb = opts.turbulence || 0;
    this.onGround = null;

    const geo = new THREE.BufferGeometry();
    this.aPos = new THREE.BufferAttribute(this.pos, 3);
    this.aCol = new THREE.BufferAttribute(this.colOut, 3);
    this.aSize = new THREE.BufferAttribute(this.sizeOut, 1);
    this.aAlpha = new THREE.BufferAttribute(this.alphaOut, 1);
    this.aPos.setUsage(THREE.DynamicDrawUsage);
    this.aCol.setUsage(THREE.DynamicDrawUsage);
    this.aSize.setUsage(THREE.DynamicDrawUsage);
    this.aAlpha.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.aPos);
    geo.setAttribute('pcolor', this.aCol);
    geo.setAttribute('psize', this.aSize);
    geo.setAttribute('palpha', this.aAlpha);
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    const material = new THREE.ShaderMaterial({
      uniforms: { uMap: { value: opts.texture }, uScale: U_SCALE },
      vertexShader: VS_POINTS,
      fragmentShader: FS_POINTS,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      blending: opts.additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });

    this.geo = geo;
    this.points = new THREE.Points(geo, material);
    this.points.frustumCulled = false;
    this.points.renderOrder = opts.additive ? 12 : 10;
    this.points.matrixAutoUpdate = false;
  }

  _swap(i, j) {
    if (i === j) return;
    const i3 = i * 3, j3 = j * 3;
    const { pos, vel, colA, colB, colOut } = this;
    for (let k = 0; k < 3; k++) {
      pos[i3 + k] = pos[j3 + k];
      vel[i3 + k] = vel[j3 + k];
      colA[i3 + k] = colA[j3 + k];
      colB[i3 + k] = colB[j3 + k];
      colOut[i3 + k] = colOut[j3 + k];
    }
    this.life[i] = this.life[j];
    this.maxLife[i] = this.maxLife[j];
    this.size0[i] = this.size0[j];
    this.sizeOut[i] = this.sizeOut[j];
    this.alpha0[i] = this.alpha0[j];
    this.alphaOut[i] = this.alphaOut[j];
  }

  // colours are plain hex ints — decoded with arithmetic, no allocation
  spawn(x, y, z, vx, vy, vz, cA, cB, size, alpha, life) {
    let i;
    if (this.count < this.cap) i = this.count++;
    else { i = this.cursor; this.cursor = (this.cursor + 1) % this.cap; }
    const i3 = i * 3;
    this.pos[i3] = x; this.pos[i3 + 1] = y; this.pos[i3 + 2] = z;
    this.vel[i3] = vx; this.vel[i3 + 1] = vy; this.vel[i3 + 2] = vz;
    const ar = ((cA >> 16) & 255) / 255, ag = ((cA >> 8) & 255) / 255, ab = (cA & 255) / 255;
    const br = ((cB >> 16) & 255) / 255, bg = ((cB >> 8) & 255) / 255, bb = (cB & 255) / 255;
    this.colA[i3] = ar; this.colA[i3 + 1] = ag; this.colA[i3 + 2] = ab;
    this.colB[i3] = br; this.colB[i3 + 1] = bg; this.colB[i3 + 2] = bb;
    this.colOut[i3] = ar; this.colOut[i3 + 1] = ag; this.colOut[i3 + 2] = ab;
    this.life[i] = life; this.maxLife[i] = life;
    this.size0[i] = size; this.sizeOut[i] = size;
    this.alpha0[i] = alpha; this.alphaOut[i] = 0;
    return i;
  }

  update(dt, time) {
    const { pos, vel, colA, colB, colOut, life, maxLife, size0, sizeOut, alpha0, alphaOut } = this;
    const g = this.gravity, grow = this.grow, mode = this.ground, turb = this.turb;
    const damp = Math.max(0.05, 1 - this.drag * dt);
    let i = 0;
    while (i < this.count) {
      const l = life[i] - dt;
      if (l <= 0) { this.count--; this._swap(i, this.count); continue; }
      life[i] = l;
      const i3 = i * 3;

      let vx = vel[i3], vy = vel[i3 + 1], vz = vel[i3 + 2];
      vy += g * dt;
      vx *= damp; vy *= damp; vz *= damp;
      if (turb) {
        const px = pos[i3], pz = pos[i3 + 2];
        vx += Math.sin(pz * 2.3 + time * 2.1 + i) * turb * dt;
        vz += Math.cos(px * 2.1 + time * 1.7 + i) * turb * dt;
      }

      let x = pos[i3] + vx * dt;
      let y = pos[i3 + 1] + vy * dt;
      let z = pos[i3 + 2] + vz * dt;

      if (mode !== 'none' && y < GROUND_Y) {
        if (mode === 'kill') { this.count--; this._swap(i, this.count); continue; }
        if (mode === 'splat') {
          if (this.onGround) this.onGround(x, GROUND_Y, z, i);
          this.count--; this._swap(i, this.count); continue;
        }
        y = GROUND_Y;
        if (mode === 'bounce') {
          vy = Math.abs(vy) * this.bounce;
          vx *= 0.55; vz *= 0.55;
          if (vy < 0.4) { vy = 0; vx *= 0.2; vz *= 0.2; }
        } else { // stick
          vx = 0; vy = 0; vz = 0;
        }
      }

      pos[i3] = x; pos[i3 + 1] = y; pos[i3 + 2] = z;
      vel[i3] = vx; vel[i3 + 1] = vy; vel[i3 + 2] = vz;

      const t = l / maxLife[i];               // 1 → 0
      const k = 1 - t;
      const fade = t > 0.86 ? (1 - t) * 7.14 : t * 1.1628;
      alphaOut[i] = alpha0[i] * (fade > 1 ? 1 : fade);
      sizeOut[i] = size0[i] * (1 + grow * k);
      colOut[i3] = colA[i3] + (colB[i3] - colA[i3]) * k;
      colOut[i3 + 1] = colA[i3 + 1] + (colB[i3 + 1] - colA[i3 + 1]) * k;
      colOut[i3 + 2] = colA[i3 + 2] + (colB[i3 + 2] - colA[i3 + 2]) * k;
      i++;
    }

    const n = this.count;
    this.geo.setDrawRange(0, n);
    if (n > 0) {
      markRange(this.aPos, n * 3);
      markRange(this.aCol, n * 3);
      markRange(this.aSize, n);
      markRange(this.aAlpha, n);
    }
  }
}

// ── pooled decals (instanced quads laid on surfaces) ─────────────────────────
class DecalPool {
  constructor(cap, texture) {
    this.cap = cap;
    this.used = 0;
    this.cursor = 0;
    this.dirty = true;

    const geo = new THREE.PlaneGeometry(1, 1);
    this.icolor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    this.ialpha = new THREE.InstancedBufferAttribute(new Float32Array(cap), 1);
    this.iuv = new THREE.InstancedBufferAttribute(new Float32Array(cap * 4), 4);
    this.icolor.setUsage(THREE.DynamicDrawUsage);
    this.ialpha.setUsage(THREE.DynamicDrawUsage);
    this.iuv.setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('icolor', this.icolor);
    geo.setAttribute('ialpha', this.ialpha);
    geo.setAttribute('iuv', this.iuv);

    const material = new THREE.ShaderMaterial({
      uniforms: { uMap: { value: texture } },
      vertexShader: VS_DECAL,
      fragmentShader: FS_DECAL,
      transparent: true,
      depthWrite: false,
      depthTest: true,
      polygonOffset: true,
      polygonOffsetFactor: -6,
      polygonOffsetUnits: -6,
      side: THREE.DoubleSide,
    });

    this.mesh = new THREE.InstancedMesh(geo, material, cap);
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 6;
    this.mesh.matrixAutoUpdate = false;

    this.px = new Float32Array(cap);
    this.py = new Float32Array(cap);
    this.pz = new Float32Array(cap);
    this.qx = new Float32Array(cap);
    this.qy = new Float32Array(cap);
    this.qz = new Float32Array(cap);
    this.qw = new Float32Array(cap);
    this.size = new Float32Array(cap);
    this.sx = new Float32Array(cap);
    this.sy = new Float32Array(cap);
    this.target = new Float32Array(cap);
    this.growRate = new Float32Array(cap);
    this.life = new Float32Array(cap);
    this.maxLife = new Float32Array(cap);
    this.a0 = new Float32Array(cap);
  }

  // Builds a rotation whose +Z is the surface normal and, when `dir` is given,
  // whose +X follows the impact direction projected onto the surface.
  _orient(nx, ny, nz, dir, roll) {
    _tmpV.set(nx, ny, nz);
    if (_tmpV.lengthSq() < 1e-6) _tmpV.set(0, 1, 0);
    _tmpV.normalize();

    _tmpV2.set(0, 0, 0);
    if (dir) {
      _tmpV2.set(dir.x || 0, dir.y || 0, dir.z || 0);
      _tmpV2.addScaledVector(_tmpV, -_tmpV2.dot(_tmpV));   // project onto the surface plane
    }
    if (_tmpV2.lengthSq() < 1e-6) {
      _tmpV2.set(_tmpV.y, -_tmpV.x, 0);
      if (_tmpV2.lengthSq() < 1e-6) _tmpV2.set(1, 0, 0);
    }
    _tmpV2.normalize();
    _tmpV3.crossVectors(_tmpV, _tmpV2).normalize();
    _tmpM.makeBasis(_tmpV2, _tmpV3, _tmpV);
    _tmpQ.setFromRotationMatrix(_tmpM);
    if (roll) { _rollQ.setFromAxisAngle(_tmpV, roll); _tmpQ.premultiply(_rollQ); }
    return _tmpQ;
  }

  // kind: 'pool' | 'dir' | 'mark'.  dir is optional and only meaningful for 'dir'.
  add(x, y, z, nx, ny, nz, colorHex, size, life, targetSize, alpha, kind, dir) {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.cap;
    if (this.used < this.cap) this.used++;

    const directional = kind === 'dir';
    const cells = directional ? CELLS_DIR : (kind === 'mark' ? CELLS_MARK : CELLS_POOL);
    // a directional splat must keep its tail aligned, so it only gets a tiny roll
    const roll = directional ? rnd(-0.25, 0.25) : Math.random() * Math.PI * 2;
    this._orient(nx, ny, nz, directional ? dir : null, roll);

    this.px[i] = x + _tmpV.x * 0.018;
    this.py[i] = y + _tmpV.y * 0.018;
    this.pz[i] = z + _tmpV.z * 0.018;
    this.qx[i] = _tmpQ.x; this.qy[i] = _tmpQ.y; this.qz[i] = _tmpQ.z; this.qw[i] = _tmpQ.w;
    this.size[i] = size;
    // non-uniform aspect: stretched along the throw for spatter, gently squashed for pools
    this.sx[i] = directional ? rnd(1.35, 2.15) : rnd(0.86, 1.18);
    this.sy[i] = directional ? rnd(0.8, 1.05) : rnd(0.86, 1.18);
    this.target[i] = targetSize ?? size;
    this.growRate[i] = targetSize && targetSize > size ? (targetSize - size) / 2.5 : 0;
    this.life[i] = life;
    this.maxLife[i] = life;
    this.a0[i] = alpha;

    // atlas cell + random mirror (a mirrored cell reads as a different splat)
    const cell = cells[(Math.random() * cells.length) | 0];
    let u = (cell % ATLAS_N) * CELL_UV;
    let v = ((cell / ATLAS_N) | 0) * CELL_UV;
    let du = CELL_UV, dv = CELL_UV;
    if (!directional && Math.random() < 0.5) { u += CELL_UV; du = -CELL_UV; }
    if (Math.random() < 0.5) { v += CELL_UV; dv = -CELL_UV; }
    const ua = this.iuv.array;
    ua[i * 4] = u; ua[i * 4 + 1] = v; ua[i * 4 + 2] = du; ua[i * 4 + 3] = dv;
    this.iuv.needsUpdate = true;

    const r = ((colorHex >> 16) & 255) / 255, g = ((colorHex >> 8) & 255) / 255, b = (colorHex & 255) / 255;
    this.icolor.array[i * 3] = r;
    this.icolor.array[i * 3 + 1] = g;
    this.icolor.array[i * 3 + 2] = b;
    this.icolor.needsUpdate = true;
    this._writeMatrix(i);
    this.dirty = true;
    this.mesh.count = this.used;
    return i;
  }

  // grow an existing pool decal near a point instead of stacking a new one
  grow(x, z, amount) {
    let best = -1, bestD = 0.36;
    for (let i = 0; i < this.used; i++) {
      if (this.life[i] <= 0 || this.growRate[i] === 0) continue;
      const dx = this.px[i] - x, dz = this.pz[i] - z;
      const d = dx * dx + dz * dz;
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best < 0) return false;
    // Hard cap: past roughly a metre the atlas cell is magnified so far that the crisp
    // irregular edge turns into a blurry haze. Further blood makes new neighbouring
    // splats instead of inflating one giant blob.
    this.target[best] = Math.min(this.target[best] + amount, 1.05);
    this.life[best] = Math.max(this.life[best], this.maxLife[best] * 0.85);
    return true;
  }

  _writeMatrix(i) {
    _tmpV.set(this.px[i], this.py[i], this.pz[i]);
    _tmpQ.set(this.qx[i], this.qy[i], this.qz[i], this.qw[i]);
    const q = this.size[i] * DECAL_QUAD_SCALE;
    _tmpS.set(q * this.sx[i], q * this.sy[i], 1);
    _tmpM.compose(_tmpV, _tmpQ, _tmpS);
    this.mesh.setMatrixAt(i, _tmpM);
  }

  update(dt) {
    let matDirty = this.dirty;
    for (let i = 0; i < this.used; i++) {
      if (this.life[i] <= 0) { if (this.ialpha.array[i] !== 0) { this.ialpha.array[i] = 0; } continue; }
      this.life[i] -= dt;
      if (this.growRate[i] > 0 && this.size[i] < this.target[i]) {
        this.size[i] = Math.min(this.target[i], this.size[i] + this.growRate[i] * dt);
        this._writeMatrix(i);
        matDirty = true;
      }
      const t = this.life[i] / this.maxLife[i];
      const fade = t > 0.25 ? 1 : t * 4;                 // fade out over the last quarter of life
      // fade-in must be an absolute time, not a fraction: a 110s blood pool used to
      // spend ~6.6s invisible before it faded up.
      const elapsed = this.maxLife[i] - this.life[i];
      const rise = elapsed < DECAL_FADE_IN ? elapsed / DECAL_FADE_IN : 1;
      this.ialpha.array[i] = this.a0[i] * fade * rise;
    }
    this.ialpha.needsUpdate = true;
    if (matDirty) { this.mesh.instanceMatrix.needsUpdate = true; this.dirty = false; }
  }
}

// ── module state ─────────────────────────────────────────────────────────────
let inited = false;
let attached = false;
let root = null;
let time = 0;

let PS = null;              // named particle systems
let decals = null;
let lines = null;           // {slots, geo, obj, arrays}
let shockPool = null;
let ringPool = null;
let flashPool = null;
let beamPool = null;
let flashEl = null;
let flashV = 0;
let flashShown = -1;
let lightBudget = 0;
let spatterBudget = 0;

const emitters = new Map();  // entity -> {t, lt, r}

const TEX = {};

// generic pooled-mesh helper ---------------------------------------------------
function makeMeshPool(size, factory) {
  const items = [];
  for (let i = 0; i < size; i++) {
    const o = factory(i);
    o.visible = false;
    items.push({ obj: o, mat: o.material, life: 0, maxLife: 1, data: { a: 0, b: 0, c: 0 } });
  }
  return { items, cursor: 0, take() { const it = items[this.cursor]; this.cursor = (this.cursor + 1) % items.length; return it; } };
}

export function initEffects() {
  if (inited) return;
  inited = true;

  TEX.soft = texSoft(64);
  TEX.sharp = texSharp(32);
  TEX.puff = texPuff(96);
  TEX.splat = texSplatAtlas();
  TEX.star = texStar(128);

  root = new THREE.Group();
  root.name = 'FX';
  root.matrixAutoUpdate = false;
  root.frustumCulled = false;

  PS = {
    blood: new ParticleSystem({ capacity: 2000, texture: TEX.soft, gravity: -20, drag: 0.35, grow: 0.2, ground: 'splat' }),
    smoke: new ParticleSystem({ capacity: 1500, texture: TEX.puff, gravity: 1.1, drag: 1.25, grow: 2.6, ground: 'none', turbulence: 0.9 }),
    fire: new ParticleSystem({ capacity: 1200, texture: TEX.soft, gravity: 3.4, drag: 2.1, grow: 0.55, ground: 'none', additive: true, turbulence: 1.4 }),
    spark: new ParticleSystem({ capacity: 1000, texture: TEX.sharp, gravity: -22, drag: 0.5, grow: -0.55, ground: 'bounce', additive: true, bounce: 0.35 }),
    debris: new ParticleSystem({ capacity: 900, texture: TEX.soft, gravity: -20, drag: 0.25, grow: -0.3, ground: 'bounce', bounce: 0.28 }),
    dust: new ParticleSystem({ capacity: 800, texture: TEX.puff, gravity: -0.8, drag: 1.7, grow: 2.2, ground: 'none', turbulence: 0.5 }),
  };
  for (const k in PS) root.add(PS[k].points);

  decals = new DecalPool(250, TEX.splat);
  root.add(decals.mesh);

  // blood that lands on the floor turns into a growing pool
  PS.blood.onGround = (x, y, z) => {
    if (Math.random() < 0.55) return;
    if (decals.grow(x, z, 0.05)) return;
    decals.add(x, GROUND_Y, z, 0, 1, 0, jitterColor(0x66090b, 0.8, 1.12),
      rnd(0.08, 0.17), 90, rnd(0.2, 0.46), 0.9, 'pool');
  };

  // ── line pool (tracers + shock arcs), rebuilt every frame ──
  const LINE_SLOTS = 64, MAX_VERTS = 1400;
  const lpos = new Float32Array(MAX_VERTS * 3);
  const lcol = new Float32Array(MAX_VERTS * 3);
  const lal = new Float32Array(MAX_VERTS);
  const lgeo = new THREE.BufferGeometry();
  const aLPos = new THREE.BufferAttribute(lpos, 3).setUsage(THREE.DynamicDrawUsage);
  const aLCol = new THREE.BufferAttribute(lcol, 3).setUsage(THREE.DynamicDrawUsage);
  const aLAl = new THREE.BufferAttribute(lal, 1).setUsage(THREE.DynamicDrawUsage);
  lgeo.setAttribute('position', aLPos);
  lgeo.setAttribute('lcolor', aLCol);
  lgeo.setAttribute('lalpha', aLAl);
  lgeo.setDrawRange(0, 0);
  lgeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
  const lmat = new THREE.ShaderMaterial({
    vertexShader: VS_LINE, fragmentShader: FS_LINE,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  const lobj = new THREE.LineSegments(lgeo, lmat);
  lobj.frustumCulled = false;
  lobj.renderOrder = 14;
  lobj.matrixAutoUpdate = false;
  root.add(lobj);

  const slots = [];
  for (let i = 0; i < LINE_SLOTS; i++) {
    slots.push({ active: false, arc: false, ax: 0, ay: 0, az: 0, bx: 0, by: 0, bz: 0, r: 1, g: 1, b: 1, life: 0, maxLife: 1, width: 0.08, segs: 1 });
  }
  lines = { slots, cursor: 0, geo: lgeo, obj: lobj, pos: lpos, col: lcol, al: lal, aPos: aLPos, aCol: aLCol, aAl: aLAl, maxVerts: MAX_VERTS };

  // ── explosion shells + ground rings ──
  const shellGeo = new THREE.SphereGeometry(1, 20, 14);
  shockPool = makeMeshPool(8, () => {
    const m = new THREE.Mesh(shellGeo, new THREE.MeshBasicMaterial({
      color: 0xff8a2a, transparent: true, opacity: 0, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
    }));
    m.renderOrder = 13;
    root.add(m);
    return m;
  });

  const ringGeo = new THREE.RingGeometry(0.72, 1.0, 48);
  ringGeo.rotateX(-Math.PI / 2);
  ringPool = makeMeshPool(8, () => {
    const m = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({
      color: 0xffa040, transparent: true, opacity: 0, depthWrite: false,
      blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
    }));
    m.renderOrder = 13;
    root.add(m);
    return m;
  });

  // ── muzzle flash billboards ──
  const quad = new THREE.PlaneGeometry(1, 1);
  flashPool = makeMeshPool(10, () => {
    const m = new THREE.Mesh(quad, new THREE.MeshBasicMaterial({
      map: TEX.star, color: 0xffe0a0, transparent: true, opacity: 0,
      depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
    }));
    m.renderOrder = 15;
    root.add(m);
    return m;
  });

  // ── laser beams ──
  const beamGeo = new THREE.CylinderGeometry(1, 1, 1, 10, 1, true);
  beamPool = makeMeshPool(10, () => {
    const m = new THREE.Mesh(beamGeo, new THREE.MeshBasicMaterial({
      color: 0xff2020, transparent: true, opacity: 0,
      depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, fog: false,
    }));
    m.renderOrder = 15;
    root.add(m);
    return m;
  });

  // ── screen flash overlay ──
  if (typeof document !== 'undefined' && document.body) {
    flashEl = document.createElement('div');
    flashEl.id = 'fx-flash';
    flashEl.style.cssText =
      'position:fixed;left:0;top:0;right:0;bottom:0;pointer-events:none;z-index:60;' +
      'opacity:0;background:#ffffff;mix-blend-mode:screen;will-change:opacity;';
    document.body.appendChild(flashEl);
  }

  attach();
}

function attach() {
  if (attached || !root) return;
  if (Game.scene) { Game.scene.add(root); attached = true; }
}

function light(color, intensity, distance, life) {
  if (lightBudget <= 0) return;
  lightBudget--;
  Game.addDynamicLight?.(color, intensity, distance, life);
}

// ── line slot helper ─────────────────────────────────────────────────────────
function takeLine() {
  const s = lines.slots;
  for (let i = 0; i < s.length; i++) {
    const idx = (lines.cursor + i) % s.length;
    if (!s[idx].active) { lines.cursor = (idx + 1) % s.length; return s[idx]; }
  }
  const idx = lines.cursor;
  lines.cursor = (idx + 1) % s.length;
  return s[idx];
}

function rebuildLines(dt) {
  const { slots, pos, col, al } = lines;
  let v = 0;
  const maxV = lines.maxVerts;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (!s.active) continue;
    s.life -= dt;
    if (s.life <= 0) { s.active = false; continue; }
    const t = s.life / s.maxLife;
    const a = t > 0.5 ? 1 : t * 2;
    const segs = s.segs;
    let px = s.ax, py = s.ay, pz = s.az;
    for (let k = 1; k <= segs; k++) {
      if (v + 2 > maxV) break;
      const f = k / segs;
      let qx = s.ax + (s.bx - s.ax) * f;
      let qy = s.ay + (s.by - s.ay) * f;
      let qz = s.az + (s.bz - s.az) * f;
      if (s.arc && k < segs) {
        const j = s.width * (1 - Math.abs(f * 2 - 1)) * 2;
        qx += (Math.random() - 0.5) * j;
        qy += (Math.random() - 0.5) * j;
        qz += (Math.random() - 0.5) * j;
      }
      const v3 = v * 3;
      pos[v3] = px; pos[v3 + 1] = py; pos[v3 + 2] = pz;
      pos[v3 + 3] = qx; pos[v3 + 4] = qy; pos[v3 + 5] = qz;
      col[v3] = s.r; col[v3 + 1] = s.g; col[v3 + 2] = s.b;
      col[v3 + 3] = s.r; col[v3 + 4] = s.g; col[v3 + 5] = s.b;
      al[v] = a; al[v + 1] = a;
      v += 2;
      px = qx; py = qy; pz = qz;
    }
  }
  lines.geo.setDrawRange(0, v);
  if (v > 0) {
    markRange(lines.aPos, v * 3);
    markRange(lines.aCol, v * 3);
    markRange(lines.aAl, v);
  }
}

// ── mesh pool update ─────────────────────────────────────────────────────────
function updateMeshPool(pool, dt, fn) {
  for (let i = 0; i < pool.items.length; i++) {
    const it = pool.items[i];
    if (it.life <= 0) continue;
    it.life -= dt;
    if (it.life <= 0) { it.obj.visible = false; it.mat.opacity = 0; continue; }
    fn(it, it.life / it.maxLife);
  }
}

// ── directional spatter ──────────────────────────────────────────────────────
// One raycast along the spray direction; whatever it lands on (wall, prop, floor)
// gets an elongated splat aligned to the throw. Budgeted per frame so a gib storm
// can't turn into a raycast storm.
function spatter(x, y, z, dx, dy, dz, amount) {
  if (spatterBudget <= 0 || !world) return;
  spatterBudget--;
  _rayO.x = x; _rayO.y = y; _rayO.z = z;
  _dirV.set(dx, dy, dz);
  let hit = null;
  try { hit = raycast(_rayO, _dirV, 5, null); } catch (e) { return; }
  if (!hit || !hit.point || hit.distance < 0.25) return;
  // kept small: a decal is a flat quad, so an oversized splat visibly overhangs the
  // edges of small props like crates
  const s = Math.min(0.5, 0.12 + amount * 0.018 + hit.distance * 0.03);
  decals.add(hit.point.x, hit.point.y, hit.point.z,
    hit.normal.x, hit.normal.y, hit.normal.z,
    jitterColor(0x7a0c0e, 0.82, 1.14), s, 80, 0, rnd(0.7, 0.92), 'dir', _dirV);
}

// ── public FX API ────────────────────────────────────────────────────────────
export const FX = {
  blood(point, dir, amount = 8) {
    if (!inited) return;
    const n = Math.min(60, Math.max(1, amount | 0));
    const x = gx(point), y = gy(point), z = gz(point);
    let dx = gx(dir), dy = gy(dir), dz = gz(dir);
    const dl = Math.hypot(dx, dy, dz);
    if (dl < 1e-4) { dx = 0; dy = 1; dz = 0; } else { dx /= dl; dy /= dl; dz /= dl; }
    for (let i = 0; i < n; i++) {
      const s = rnd(1.4, 6.5);
      PS.blood.spawn(
        x + rnd(-0.05, 0.05), y + rnd(-0.05, 0.05), z + rnd(-0.05, 0.05),
        dx * s + rnd(-1.8, 1.8), dy * s + rnd(-0.6, 2.4), dz * s + rnd(-1.8, 1.8),
        0x9c1010, 0x3d0505, rnd(0.045, 0.11), rnd(0.7, 1.0), rnd(0.8, 2.2));
    }
    if (n > 6) {
      for (let i = 0; i < 3; i++) {
        PS.dust.spawn(x, y, z, rnd(-0.4, 0.4), rnd(0.1, 0.7), rnd(-0.4, 0.4),
          0x7a1414, 0x3a0808, rnd(0.16, 0.3), 0.32, rnd(0.35, 0.7));
      }
      spatter(x, y, z, dx, dy, dz, n);
    }
  },

  bloodPool(point) {
    if (!inited) return;
    const x = gx(point), z = gz(point);
    if (decals.grow(x, z, 0.09)) return;
    decals.add(x, GROUND_Y, z, 0, 1, 0, jitterColor(0x6b0a0c, 0.8, 1.12),
      0.16, 110, rnd(0.45, 0.85), 0.92, 'pool');
  },

  gibChunk(point, vel, materialKey = 'flesh') {
    if (!inited) return;
    const m = mat(materialKey);
    const x = gx(point), y = gy(point), z = gz(point);
    const vx = gx(vel), vy = gy(vel), vz = gz(vel);
    for (let i = 0; i < 7; i++) {
      PS.debris.spawn(
        x + rnd(-0.08, 0.08), y + rnd(-0.08, 0.08), z + rnd(-0.08, 0.08),
        vx * 0.6 + rnd(-3.2, 3.2), vy * 0.6 + rnd(0.6, 4.6), vz * 0.6 + rnd(-3.2, 3.2),
        m.color, m.color, rnd(0.09, 0.2), 0.95, rnd(1.4, 3.0));
    }
    if (m.gore) {
      FX.blood(point, vel && (vx || vy || vz) ? vel : { x: 0, y: 1, z: 0 }, 16);
      decals.add(x, GROUND_Y, z, 0, 1, 0, jitterColor(0x5e0809, 0.8, 1.12),
        0.18, 100, rnd(0.35, 0.7), 0.85, 'pool');
    }
  },

  spark(point, normal, count = 10) {
    if (!inited) return;
    const x = gx(point), y = gy(point), z = gz(point);
    let nx = gx(normal), ny = gy(normal), nz = gz(normal);
    const nl = Math.hypot(nx, ny, nz);
    if (nl < 1e-4) { nx = 0; ny = 1; nz = 0; } else { nx /= nl; ny /= nl; nz /= nl; }
    const n = Math.min(48, Math.max(1, count | 0));
    for (let i = 0; i < n; i++) {
      const s = rnd(2.5, 11);
      PS.spark.spawn(x, y, z,
        nx * s + rnd(-3.5, 3.5), ny * s + rnd(-1.5, 4.0), nz * s + rnd(-3.5, 3.5),
        0xfffbe0, 0xff4a05, rnd(0.03, 0.075), 1.0, rnd(0.18, 0.6));
    }
    light(0xffb050, 3.2, 5, 0.09);
  },

  smoke(point, amount = 6) {
    if (!inited) return;
    const x = gx(point), y = gy(point), z = gz(point);
    const n = Math.min(40, Math.max(1, amount | 0));
    for (let i = 0; i < n; i++) {
      PS.smoke.spawn(x + rnd(-0.15, 0.15), y + rnd(-0.1, 0.2), z + rnd(-0.15, 0.15),
        rnd(-0.7, 0.7), rnd(0.5, 2.0), rnd(-0.7, 0.7),
        0x5c5c5e, 0x16161a, rnd(0.35, 0.75), rnd(0.18, 0.34), rnd(1.6, 3.6));
    }
  },

  dust(point, amount = 6) {
    if (!inited) return;
    const x = gx(point), y = gy(point), z = gz(point);
    const n = Math.min(40, Math.max(1, amount | 0));
    for (let i = 0; i < n; i++) {
      PS.dust.spawn(x + rnd(-0.2, 0.2), y + rnd(-0.05, 0.2), z + rnd(-0.2, 0.2),
        rnd(-1.3, 1.3), rnd(0.1, 1.1), rnd(-1.3, 1.3),
        0xc3b49a, 0x8d8071, rnd(0.28, 0.6), rnd(0.14, 0.3), rnd(0.7, 1.8));
    }
  },

  impact(point, normal, materialKey = 'concrete', force = 1) {
    if (!inited) return;
    const m = mat(materialKey);
    const f = Math.max(0.15, Math.min(4, force));
    const x = gx(point), y = gy(point), z = gz(point);

    if (m.gore) {
      FX.blood(point, normal || { x: 0, y: 1, z: 0 }, Math.round(4 + f * 6));
      return;
    }
    if (m.metalness > 0.5) {
      FX.spark(point, normal, Math.round(4 + f * 8));
      for (let i = 0; i < 2; i++) {
        PS.smoke.spawn(x, y, z, rnd(-0.3, 0.3), rnd(0.3, 1.0), rnd(-0.3, 0.3),
          0x777777, 0x2a2a2a, 0.22, 0.16, 0.7);
      }
      return;
    }
    if (m.brittle) {
      const n = Math.round(4 + f * 7);
      for (let i = 0; i < n; i++) {
        PS.debris.spawn(x, y, z, rnd(-3.5, 3.5), rnd(0.4, 4.4), rnd(-3.5, 3.5),
          m.color, m.color, rnd(0.04, 0.11), 0.9, rnd(0.6, 1.6));
      }
      FX.dust(point, 3);
      return;
    }
    // splinters / soft debris
    const n = Math.round(2 + f * 5);
    for (let i = 0; i < n; i++) {
      PS.debris.spawn(x, y, z, rnd(-2.6, 2.6), rnd(0.3, 3.4), rnd(-2.6, 2.6),
        m.color, m.color, rnd(0.04, 0.1), 0.85, rnd(0.5, 1.4));
    }
    FX.dust(point, 2 + (f > 1.5 ? 3 : 0));
  },

  explosion(point, radius = 4) {
    if (!inited) return;
    const x = gx(point), y = gy(point), z = gz(point);
    const r = Math.max(0.5, radius);

    // expanding shell
    const sh = shockPool.take();
    sh.life = 0.42; sh.maxLife = 0.42; sh.data.a = r;
    sh.obj.visible = true;
    sh.obj.position.set(x, y, z);
    sh.obj.scale.setScalar(r * 0.18);
    sh.mat.opacity = 0.6;
    sh.mat.color.setHex(0xff9430);

    // ground ripple
    if (y - GROUND_Y < r * 1.4) {
      const rg = ringPool.take();
      rg.life = 0.55; rg.maxLife = 0.55; rg.data.a = r * 2.1;
      rg.obj.visible = true;
      rg.obj.position.set(x, GROUND_Y + 0.02, z);
      rg.obj.scale.setScalar(r * 0.25);
      rg.mat.opacity = 0.55;
    }

    // fireball
    const fn = Math.min(90, Math.round(24 + r * 9));
    for (let i = 0; i < fn; i++) {
      const s = rnd(0.3, 1) * r * 3.1;
      const a = Math.random() * Math.PI * 2, u = Math.random() * 2 - 1;
      const sq = Math.sqrt(1 - u * u);
      PS.fire.spawn(x, y, z,
        Math.cos(a) * sq * s, u * s * 0.75 + rnd(0.5, 3), Math.sin(a) * sq * s,
        0xffc862, 0x8f1b02, rnd(0.45, 1.15) * Math.min(2.2, r * 0.42), 0.72, rnd(0.35, 0.95));
    }
    // smoke plume
    const sn = Math.min(60, Math.round(14 + r * 5));
    for (let i = 0; i < sn; i++) {
      PS.smoke.spawn(x + rnd(-r * 0.4, r * 0.4), y + rnd(-0.2, r * 0.5), z + rnd(-r * 0.4, r * 0.4),
        rnd(-1.6, 1.6) * r * 0.4, rnd(0.6, 3.4), rnd(-1.6, 1.6) * r * 0.4,
        0x4c4a48, 0x131315, rnd(0.6, 1.5) * Math.min(2, r * 0.4), rnd(0.3, 0.5), rnd(2.2, 5.0));
    }
    // sparks + debris
    FX.spark(point, { x: 0, y: 1, z: 0 }, Math.min(40, Math.round(10 + r * 5)));
    const dn = Math.min(40, Math.round(8 + r * 4));
    for (let i = 0; i < dn; i++) {
      const s = rnd(3, 12) * Math.min(2, r * 0.4);
      const a = Math.random() * Math.PI * 2, u = Math.random() * 2 - 1;
      const sq = Math.sqrt(1 - u * u);
      PS.debris.spawn(x, y, z, Math.cos(a) * sq * s, Math.abs(u) * s + 2, Math.sin(a) * sq * s,
        0x3a3430, 0x141210, rnd(0.05, 0.14), 0.9, rnd(1.0, 2.4));
    }
    FX.dust(point, Math.min(24, Math.round(6 + r * 3)));

    // scorch mark
    decals.add(x, GROUND_Y, z, 0, 1, 0, 0x14100e, r * 0.9, 70, r * 1.15, 0.72, 'mark');

    lightBudget += 2;
    light(0xffb060, 40 + r * 26, r * 7, 0.34);

    // brief screen flash if the camera is nearby
    const cam = Game.camera;
    if (cam) {
      const d = Math.hypot(cam.position.x - x, cam.position.y - y, cam.position.z - z);
      if (d < r * 6) FX.flash(0xffcc88, Math.min(0.55, (1 - d / (r * 6)) * 0.5));
    }
  },

  muzzleFlash(point, dir) {
    if (!inited) return;
    const x = gx(point), y = gy(point), z = gz(point);
    let dx = gx(dir), dy = gy(dir), dz = gz(dir);
    const dl = Math.hypot(dx, dy, dz);
    if (dl < 1e-4) { dx = 0; dy = 0; dz = -1; } else { dx /= dl; dy /= dl; dz /= dl; }

    const it = flashPool.take();
    it.life = 0.055; it.maxLife = 0.055;
    it.data.a = rnd(0.35, 0.6);
    it.data.b = Math.random() * 6.283;
    it.obj.visible = true;
    it.obj.position.set(x + dx * 0.12, y + dy * 0.12, z + dz * 0.12);
    it.obj.scale.setScalar(it.data.a);
    it.mat.opacity = 1;

    for (let i = 0; i < 10; i++) {
      const s = rnd(3, 13);
      PS.spark.spawn(x + dx * 0.1, y + dy * 0.1, z + dz * 0.1,
        dx * s + rnd(-2.2, 2.2), dy * s + rnd(-1.6, 2.2), dz * s + rnd(-2.2, 2.2),
        0xfff8d0, 0xff5c10, rnd(0.03, 0.06), 1, rnd(0.06, 0.22));
    }
    for (let i = 0; i < 5; i++) {
      PS.fire.spawn(x + dx * 0.16, y + dy * 0.16, z + dz * 0.16,
        dx * rnd(1, 4), dy * rnd(1, 4) + 0.4, dz * rnd(1, 4),
        0xffe9a8, 0xa03000, rnd(0.1, 0.22), 0.9, rnd(0.05, 0.13));
    }
    for (let i = 0; i < 3; i++) {
      PS.smoke.spawn(x + dx * 0.2, y + dy * 0.2, z + dz * 0.2,
        dx * rnd(0.5, 2) + rnd(-0.3, 0.3), rnd(0.2, 0.9), dz * rnd(0.5, 2) + rnd(-0.3, 0.3),
        0x6a6a6a, 0x1c1c1e, rnd(0.14, 0.28), 0.2, rnd(0.6, 1.4));
    }
    lightBudget += 1;
    light(0xffcc80, 12, 6, 0.06);
  },

  tracer(from, to) {
    if (!inited) return;
    const s = takeLine();
    s.active = true; s.arc = false; s.segs = 1;
    s.ax = gx(from); s.ay = gy(from); s.az = gz(from);
    s.bx = gx(to); s.by = gy(to); s.bz = gz(to);
    s.r = 1.0; s.g = 0.86; s.b = 0.52;
    s.life = 0.06; s.maxLife = 0.06;
  },

  shockArc(a, b) {
    if (!inited) return;
    const s = takeLine();
    s.active = true; s.arc = true; s.segs = 7;
    s.ax = gx(a); s.ay = gy(a); s.az = gz(a);
    s.bx = gx(b); s.by = gy(b); s.bz = gz(b);
    s.r = 0.72; s.g = 0.88; s.b = 1.0;
    s.width = 0.12 + Math.hypot(s.bx - s.ax, s.by - s.ay, s.bz - s.az) * 0.09;
    s.life = 0.09; s.maxLife = 0.09;
    if (Math.random() < 0.3) {
      lightBudget += 1;
      light(0x88bbff, 6, 5, 0.07);
    }
    PS.spark.spawn(s.bx, s.by, s.bz, rnd(-2, 2), rnd(0, 3), rnd(-2, 2),
      0xdaf0ff, 0x3070ff, 0.045, 1, rnd(0.1, 0.3));
  },

  laserBeam(from, to, color = 0xff2a2a, life = 0.08) {
    if (!inited) return;
    const ax = gx(from), ay = gy(from), az = gz(from);
    const bx = gx(to), by = gy(to), bz = gz(to);
    _tmpV.set(bx - ax, by - ay, bz - az);
    const len = _tmpV.length();
    if (len < 1e-4) return;
    _tmpV2.copy(_tmpV).multiplyScalar(1 / len);
    const it = beamPool.take();
    it.life = life; it.maxLife = life;
    it.obj.visible = true;
    it.obj.position.set(ax + _tmpV.x * 0.5, ay + _tmpV.y * 0.5, az + _tmpV.z * 0.5);
    it.obj.quaternion.setFromUnitVectors(_UP, _tmpV2);
    it.obj.scale.set(0.035, len, 0.035);
    it.mat.color.setHex(color);
    it.mat.opacity = 0.95;
    const s2 = takeLine();
    s2.active = true; s2.arc = false; s2.segs = 1;
    s2.ax = ax; s2.ay = ay; s2.az = az; s2.bx = bx; s2.by = by; s2.bz = bz;
    s2.r = ((color >> 16) & 255) / 255; s2.g = ((color >> 8) & 255) / 255; s2.b = (color & 255) / 255;
    s2.life = life; s2.maxLife = life;
  },

  debris(point, materialKey = 'concrete', count = 8) {
    if (!inited) return;
    const m = mat(materialKey);
    const x = gx(point), y = gy(point), z = gz(point);
    const n = Math.min(40, Math.max(1, count | 0));
    for (let i = 0; i < n; i++) {
      PS.debris.spawn(x + rnd(-0.1, 0.1), y + rnd(-0.1, 0.1), z + rnd(-0.1, 0.1),
        rnd(-3.4, 3.4), rnd(0.6, 4.6), rnd(-3.4, 3.4),
        m.color, m.color, rnd(0.05, 0.14), 0.9, rnd(0.9, 2.2));
    }
    FX.dust(point, Math.max(2, n >> 1));
  },

  flash(color = 0xffffff, intensity = 0.4) {
    if (!flashEl) return;
    const v = Math.max(0, Math.min(1, intensity));
    if (v <= flashV) return;
    flashV = v;
    flashEl.style.background = '#' + (color & 0xffffff).toString(16).padStart(6, '0');
  },

  // kind defaults to a soft round mark; pass 'pool' or 'dir' (with a direction) for gore
  decal(point, normal, color = 0x111111, size = 0.5, kind = 'mark', dir = null) {
    if (!inited) return;
    decals.add(gx(point), gy(point), gz(point),
      gx(normal), normal ? gy(normal) : 1, gz(normal),
      color, size, 60, size, 0.8, kind, dir);
  },

  // directional spatter straight onto a known surface, no raycast
  bloodSpatter(point, normal, dir, size = 0.5) {
    if (!inited) return;
    decals.add(gx(point), gy(point), gz(point),
      gx(normal), normal ? gy(normal) : 1, gz(normal),
      jitterColor(0x7a0c0e, 0.82, 1.14), size, 80, 0, 0.85, 'dir', dir);
  },

  fireSprite(entity) {
    if (!inited || !entity || entity.removed) return;
    let rec = emitters.get(entity);
    if (!rec) {
      rec = { t: 0, lt: 0, r: shapeRadius(entity.shape), keep: 0 };
      emitters.set(entity, rec);
    }
    rec.keep = 0.5;
  },

  removeFireSprite(entity) {
    if (entity) emitters.delete(entity);
  },

  // exposed for debugging / integration
  get particleCount() {
    if (!inited) return 0;
    let n = 0;
    for (const k in PS) n += PS[k].count;
    return n;
  },
};

// ── main tick ────────────────────────────────────────────────────────────────
export function updateEffects(dt) {
  if (!inited) return;
  if (!attached) attach();
  const d = Math.min(0.05, Math.max(0.0001, dt || 0));
  time += d;
  lightBudget = 3;
  spatterBudget = 2;

  // point-size scale from the live camera / canvas
  const cam = Game.camera, rnd3 = Game.renderer;
  if (cam && cam.isPerspectiveCamera && rnd3) {
    const h = rnd3.domElement ? rnd3.domElement.clientHeight || rnd3.domElement.height : 800;
    U_SCALE.value = (h * 0.5) / Math.tan(cam.fov * 0.5 * Math.PI / 180);
  }

  // fire emitters bound to burning entities
  if (emitters.size) {
    for (const [ent, rec] of emitters) {
      if (!ent || ent.removed || !ent.burning) { emitters.delete(ent); continue; }
      rec.keep -= d;
      if (rec.keep <= -2) { emitters.delete(ent); continue; }
      const t = ent.rb ? ent.rb.translation() : null;
      if (!t) { emitters.delete(ent); continue; }
      const r = rec.r || 0.3;
      rec.t += d;
      const step = 0.035;
      while (rec.t > step) {
        rec.t -= step;
        // Additive flame over a bright daylit floor saturates to white if the colour is
        // near-white or the alpha is high, so keep it strongly orange and translucent —
        // the flame should read by its hue, not by brightness alone.
        PS.fire.spawn(
          // biased to the upper half: emitting from the centre buries the flame inside
          // the object's own mesh, which made burning crates look barely alight
          t.x + rnd(-r, r) * 0.75, t.y + rnd(r * 0.15, r * 1.15), t.z + rnd(-r, r) * 0.75,
          rnd(-0.5, 0.5), rnd(1.4, 3.4), rnd(-0.5, 0.5),
          0xffb43c, 0x7e1600, rnd(0.3, 0.62) * (0.7 + r * 1.2), 0.5, rnd(0.34, 0.68));
        if (Math.random() < 0.35) {
          PS.smoke.spawn(t.x + rnd(-r, r) * 0.6, t.y + r * 0.6, t.z + rnd(-r, r) * 0.6,
            rnd(-0.35, 0.35), rnd(0.9, 2.0), rnd(-0.35, 0.35),
            0x3f3d3b, 0x121212, rnd(0.22, 0.5), 0.24, rnd(1.4, 3.0));
        }
      }
      rec.lt -= d;
      if (rec.lt <= 0) {
        rec.lt = 0.09 + Math.random() * 0.07;
        light(0xff7a20, 5 + Math.random() * 5 + r * 6, 4 + r * 5, 0.16);
      }
    }
  }

  for (const k in PS) PS[k].update(d, time);
  decals.update(d);
  rebuildLines(d);

  updateMeshPool(shockPool, d, (it, t) => {
    const k = 1 - t;
    it.obj.scale.setScalar(it.data.a * (0.18 + k * 1.05));
    it.mat.opacity = 0.6 * t * t;
  });
  updateMeshPool(ringPool, d, (it, t) => {
    const k = 1 - t;
    it.obj.scale.setScalar(it.data.a * (0.12 + k * 1.0));
    it.mat.opacity = 0.5 * t;
  });
  updateMeshPool(flashPool, d, (it, t) => {
    if (Game.camera) { it.obj.quaternion.copy(Game.camera.quaternion); it.obj.rotateZ(it.data.b); }
    it.obj.scale.setScalar(it.data.a * (1.25 - t * 0.35));
    it.mat.opacity = t;
  });
  updateMeshPool(beamPool, d, (it, t) => {
    it.mat.opacity = 0.95 * t;
  });

  // screen flash decay
  if (flashEl) {
    if (flashV > 0) {
      flashV -= d * 3.2;
      if (flashV < 0) flashV = 0;
    }
    if (flashV !== flashShown) {
      flashShown = flashV;
      flashEl.style.opacity = flashV.toFixed(3);
    }
  }
}

export default FX;
