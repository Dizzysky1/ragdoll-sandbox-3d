// audio.js — 100% synthesized sound. No asset files, no network, no decoding.
// Every key is a short procedural "voice" built from oscillators + filtered noise.
import { Game } from './game.js';

let ctx = null;
let master = null;      // final gain
let comp = null;        // limiter/compressor
let noiseBuf = null;
let muted = false;
let inited = false;
let resumeHooked = false;

const MAX_VOICES = 24;
const voiceEnds = [];             // active voice end-times (ctx time), compacted in place
const buckets = new Map();        // key -> {tokens, t}
const RATE = 15;                  // max repeats of one key per second
const BURST = 6;

// ── context bootstrap ────────────────────────────────────────────────────────
function makeContext() {
  if (ctx) return ctx;
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  ctx = new AC({ latencyHint: 'interactive' });

  comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -14;
  comp.knee.value = 22;
  comp.ratio.value = 7;
  comp.attack.value = 0.003;
  comp.release.value = 0.20;

  master = ctx.createGain();
  master.gain.value = 0.7;

  master.connect(comp);
  comp.connect(ctx.destination);

  // 2s of white noise, reused by every noisy voice
  const len = Math.floor(ctx.sampleRate * 2);
  noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = noiseBuf.getChannelData(0);
  let last = 0;
  for (let i = 0; i < len; i++) {
    const w = Math.random() * 2 - 1;
    last = (last + 0.02 * w) / 1.02;   // a touch of brown noise for body
    d[i] = w * 0.72 + last * 2.2;
  }
  return ctx;
}

function hookResume() {
  if (resumeHooked || typeof window === 'undefined') return;
  resumeHooked = true;
  const kick = () => {
    makeContext();
    if (ctx && ctx.state === 'suspended') ctx.resume();
    window.removeEventListener('pointerdown', kick, true);
    window.removeEventListener('keydown', kick, true);
    window.removeEventListener('touchstart', kick, true);
  };
  window.addEventListener('pointerdown', kick, true);
  window.addEventListener('keydown', kick, true);
  window.addEventListener('touchstart', kick, true);
}

export function initAudio() {
  if (inited) return;
  inited = true;
  hookResume();
  try { makeContext(); } catch (e) { ctx = null; }
  return ctx;
}

// ── node helpers ─────────────────────────────────────────────────────────────
function gain(v = 1) { const g = ctx.createGain(); g.gain.value = v; return g; }

function bq(type, f, q = 1) {
  const b = ctx.createBiquadFilter();
  b.type = type; b.frequency.value = f; b.Q.value = q;
  return b;
}

function osc(type, f) {
  const o = ctx.createOscillator();
  o.type = type; o.frequency.value = f;
  return o;
}

function noise(t, dur, rate = 1) {
  const s = ctx.createBufferSource();
  s.buffer = noiseBuf;
  s.loop = true;
  s.playbackRate.value = rate;
  s.start(t + Math.random() * 0.0005, Math.random() * 1.5);
  s.stop(t + dur + 0.02);
  return s;
}

// exponential decay envelope
function decay(g, t, peak, dur, atk = 0.002) {
  const p = Math.max(0.0002, peak);
  g.gain.cancelScheduledValues(t);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(p, t + atk);
  g.gain.exponentialRampToValueAtTime(0.0001, t + Math.max(atk + 0.01, dur));
  g.gain.setValueAtTime(0, t + Math.max(atk + 0.01, dur) + 0.005);
}

function sweep(param, t, a, b, dur, exp = true) {
  param.cancelScheduledValues(t);
  param.setValueAtTime(a, t);
  if (exp && a > 0 && b > 0) param.exponentialRampToValueAtTime(b, t + dur);
  else param.linearRampToValueAtTime(b, t + dur);
}

function R(a, b) { return a + Math.random() * (b - a); }

// ── voices: (t, out, pitch) => duration ──────────────────────────────────────
const SOUNDS = {
  // — guns —
  shot(t, out, p) {
    const dur = 0.30;
    const n = noise(t, 0.20, 1);
    const lp = bq('lowpass', 2200 * p, 0.8);
    sweep(lp.frequency, t, 3400 * p, 420 * p, 0.16);
    const ng = gain(); decay(ng, t, 0.85, 0.20, 0.001);
    n.connect(lp); lp.connect(ng); ng.connect(out);

    const body = osc('sine', 260 * p);
    sweep(body.frequency, t, 300 * p, 55 * p, 0.12);
    const bg = gain(); decay(bg, t, 0.55, 0.16, 0.001);
    body.connect(bg); bg.connect(out);
    body.start(t); body.stop(t + 0.2);

    const crack = noise(t, 0.05, 1.6);
    const hp = bq('highpass', 2600 * p, 0.7);
    const cg = gain(); decay(cg, t, 0.5, 0.05, 0.0005);
    crack.connect(hp); hp.connect(cg); cg.connect(out);
    return dur;
  },

  rifle(t, out, p) {
    const dur = 0.42;
    const n = noise(t, 0.32, 1.15);
    const lp = bq('lowpass', 4000 * p, 1.1);
    sweep(lp.frequency, t, 5200 * p, 500 * p, 0.28);
    const ng = gain(); decay(ng, t, 0.9, 0.30, 0.0008);
    n.connect(lp); lp.connect(ng); ng.connect(out);

    const sub = osc('triangle', 120 * p);
    sweep(sub.frequency, t, 150 * p, 42 * p, 0.22);
    const sg = gain(); decay(sg, t, 0.6, 0.26, 0.001);
    sub.connect(sg); sg.connect(out);
    sub.start(t); sub.stop(t + 0.32);

    // tail slap
    const tail = noise(t + 0.05, 0.30, 0.6);
    const bp = bq('bandpass', 700, 0.6);
    const tg = gain(); decay(tg, t + 0.05, 0.22, 0.30, 0.02);
    tail.connect(bp); bp.connect(tg); tg.connect(out);
    return dur;
  },

  shotgun(t, out, p) {
    const dur = 0.55;
    for (let i = 0; i < 2; i++) {
      const tt = t + i * 0.012;
      const n = noise(tt, 0.40, 0.8 + i * 0.3);
      const lp = bq('lowpass', 1600 * p, 0.9);
      sweep(lp.frequency, tt, 2800 * p, 260 * p, 0.32);
      const ng = gain(); decay(ng, tt, i ? 0.5 : 0.95, 0.38, 0.001);
      n.connect(lp); lp.connect(ng); ng.connect(out);
    }
    const boom = osc('sine', 110 * p);
    sweep(boom.frequency, t, 140 * p, 34 * p, 0.30);
    const bg = gain(); decay(bg, t, 0.8, 0.34, 0.001);
    boom.connect(bg); bg.connect(out);
    boom.start(t); boom.stop(t + 0.4);
    return dur;
  },

  explosion(t, out, p) {
    const dur = 1.5;
    // crack
    const c = noise(t, 0.10, 1.8);
    const hp = bq('highpass', 1800, 0.6);
    const cg = gain(); decay(cg, t, 0.75, 0.10, 0.0005);
    c.connect(hp); hp.connect(cg); cg.connect(out);
    // body
    const n = noise(t, 1.25, 0.55);
    const lp = bq('lowpass', 900 * p, 1.0);
    sweep(lp.frequency, t, 1600 * p, 70 * p, 1.1);
    const ng = gain(); decay(ng, t, 1.0, 1.25, 0.006);
    n.connect(lp); lp.connect(ng); ng.connect(out);
    // sub
    const sub = osc('sine', 90 * p);
    sweep(sub.frequency, t, 95 * p, 22 * p, 0.8);
    const sg = gain(); decay(sg, t, 0.95, 0.9, 0.004);
    sub.connect(sg); sg.connect(out);
    sub.start(t); sub.stop(t + 1.0);
    // rumble tail
    const r = noise(t + 0.2, 1.1, 0.3);
    const rlp = bq('lowpass', 220, 0.7);
    const rg = gain(); decay(rg, t + 0.2, 0.35, 1.1, 0.15);
    r.connect(rlp); rlp.connect(rg); rg.connect(out);
    return dur;
  },

  // — material impacts —
  flesh(t, out, p) {
    const dur = 0.20;
    const n = noise(t, 0.14, 0.7);
    const lp = bq('lowpass', 620 * p, 1.4);
    sweep(lp.frequency, t, 900 * p, 240 * p, 0.12);
    const ng = gain(); decay(ng, t, 0.7, 0.14, 0.002);
    n.connect(lp); lp.connect(ng); ng.connect(out);
    const o = osc('sine', 150 * p);
    sweep(o.frequency, t, 170 * p, 62 * p, 0.11);
    const g = gain(); decay(g, t, 0.4, 0.13, 0.002);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.16);
    return dur;
  },

  splat(t, out, p) {
    const dur = 0.42;
    const n = noise(t, 0.34, 0.55);
    const bp = bq('bandpass', 700 * p, 1.1);
    sweep(bp.frequency, t, 1500 * p, 180 * p, 0.30);
    const ng = gain(); decay(ng, t, 0.85, 0.34, 0.003);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    const o = osc('sawtooth', 110 * p);
    sweep(o.frequency, t, 190 * p, 45 * p, 0.22);
    const lp = bq('lowpass', 500, 0.8);
    const g = gain(); decay(g, t, 0.3, 0.24, 0.004);
    o.connect(lp); lp.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.3);
    return dur;
  },

  bone(t, out, p) {
    const dur = 0.20;
    const n = noise(t, 0.10, 1.4);
    const bp = bq('bandpass', 1700 * p, 7);
    const ng = gain(); decay(ng, t, 0.8, 0.10, 0.0005);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    const o = osc('triangle', 520 * p);
    sweep(o.frequency, t, 700 * p, 210 * p, 0.07);
    const g = gain(); decay(g, t, 0.45, 0.09, 0.0005);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.12);
    return dur;
  },

  wood(t, out, p) {
    const dur = 0.22;
    const n = noise(t, 0.13, 1.0);
    const bp = bq('bandpass', 760 * p, 3.2);
    const ng = gain(); decay(ng, t, 0.65, 0.13, 0.001);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    const o = osc('triangle', 220 * p);
    sweep(o.frequency, t, 260 * p, 130 * p, 0.10);
    const g = gain(); decay(g, t, 0.42, 0.12, 0.001);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.16);
    return dur;
  },

  metal(t, out, p) {
    const dur = 0.75;
    const parts = [1180, 1837, 2489, 3271];
    for (let i = 0; i < parts.length; i++) {
      const o = osc(i === 0 ? 'triangle' : 'sine', parts[i] * p * R(0.99, 1.01));
      const g = gain();
      decay(g, t, 0.32 / (i + 1), 0.55 - i * 0.09, 0.001);
      o.connect(g); g.connect(out);
      o.start(t); o.stop(t + 0.7);
    }
    const n = noise(t, 0.09, 1.5);
    const bp = bq('bandpass', 3200 * p, 1.6);
    const ng = gain(); decay(ng, t, 0.6, 0.09, 0.0005);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    return dur;
  },

  glass(t, out, p) {
    const dur = 0.55;
    const parts = [3150, 4720, 6180, 7900];
    for (let i = 0; i < parts.length; i++) {
      const o = osc('sine', parts[i] * p * R(0.97, 1.03));
      sweep(o.frequency, t, parts[i] * p, parts[i] * p * 0.86, 0.35, false);
      const g = gain();
      const st = t + i * 0.012;
      decay(g, st, 0.26 / (1 + i * 0.5), 0.3 + Math.random() * 0.2, 0.0008);
      o.connect(g); g.connect(out);
      o.start(t); o.stop(t + 0.55);
    }
    const n = noise(t, 0.22, 1.9);
    const hp = bq('highpass', 4200, 0.8);
    const ng = gain(); decay(ng, t, 0.5, 0.22, 0.0005);
    n.connect(hp); hp.connect(ng); ng.connect(out);
    return dur;
  },

  plastic(t, out, p) {
    const dur = 0.14;
    const n = noise(t, 0.08, 1.2);
    const bp = bq('bandpass', 1050 * p, 2.2);
    const ng = gain(); decay(ng, t, 0.6, 0.08, 0.0008);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    const o = osc('square', 430 * p);
    sweep(o.frequency, t, 480 * p, 260 * p, 0.05);
    const g = gain(); decay(g, t, 0.18, 0.06, 0.0008);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.1);
    return dur;
  },

  rubber(t, out, p) {
    const dur = 0.26;
    const n = noise(t, 0.10, 0.6);
    const lp = bq('lowpass', 420 * p, 1.2);
    const ng = gain(); decay(ng, t, 0.45, 0.10, 0.002);
    n.connect(lp); lp.connect(ng); ng.connect(out);
    const o = osc('sine', 96 * p);
    o.frequency.setValueAtTime(78 * p, t);
    o.frequency.linearRampToValueAtTime(150 * p, t + 0.05);
    o.frequency.exponentialRampToValueAtTime(70 * p, t + 0.22);
    const g = gain(); decay(g, t, 0.55, 0.24, 0.004);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.3);
    return dur;
  },

  stone(t, out, p) {
    const dur = 0.30;
    const n = noise(t, 0.20, 0.75);
    const lp = bq('lowpass', 700 * p, 1.0);
    sweep(lp.frequency, t, 1400 * p, 260 * p, 0.16);
    const ng = gain(); decay(ng, t, 0.75, 0.20, 0.001);
    n.connect(lp); lp.connect(ng); ng.connect(out);
    const o = osc('sine', 130 * p);
    sweep(o.frequency, t, 150 * p, 55 * p, 0.15);
    const g = gain(); decay(g, t, 0.5, 0.18, 0.001);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.24);
    return dur;
  },

  cloth(t, out, p) {
    const dur = 0.20;
    const n = noise(t, 0.16, 1.1);
    const hp = bq('highpass', 1400 * p, 0.7);
    const lp = bq('lowpass', 5200, 0.7);
    const ng = gain(); decay(ng, t, 0.28, 0.16, 0.012);
    n.connect(hp); hp.connect(lp); lp.connect(ng); ng.connect(out);
    return dur;
  },

  thud(t, out, p) {
    const dur = 0.32;
    const o = osc('sine', 120 * p);
    sweep(o.frequency, t, 135 * p, 38 * p, 0.24);
    const g = gain(); decay(g, t, 0.8, 0.26, 0.002);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.32);
    const n = noise(t, 0.10, 0.5);
    const lp = bq('lowpass', 380, 1.0);
    const ng = gain(); decay(ng, t, 0.35, 0.10, 0.002);
    n.connect(lp); lp.connect(ng); ng.connect(out);
    return dur;
  },

  // — motion / tools —
  swing(t, out, p) {
    const dur = 0.30;
    const n = noise(t, 0.26, 1.0);
    const bp = bq('bandpass', 500, 1.6);
    bp.frequency.setValueAtTime(320 * p, t);
    bp.frequency.exponentialRampToValueAtTime(2100 * p, t + 0.13);
    bp.frequency.exponentialRampToValueAtTime(360 * p, t + 0.26);
    const ng = gain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.linearRampToValueAtTime(0.42, t + 0.10);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.26);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    return dur;
  },

  saw(t, out, p) {
    const dur = 0.45;
    const o = osc('sawtooth', 190 * p);
    const o2 = osc('sawtooth', 193 * p);
    const lp = bq('lowpass', 2600, 3);
    const lfo = osc('sine', 42);
    const lfoG = gain(30);
    lfo.connect(lfoG); lfoG.connect(o.frequency);
    const g = gain(); decay(g, t, 0.34, 0.42, 0.02);
    o.connect(lp); o2.connect(lp); lp.connect(g); g.connect(out);
    const n = noise(t, 0.42, 1.4);
    const bp = bq('bandpass', 3400, 2);
    const ng = gain(); decay(ng, t, 0.16, 0.42, 0.02);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    o.start(t); o.stop(t + 0.46);
    o2.start(t); o2.stop(t + 0.46);
    lfo.start(t); lfo.stop(t + 0.46);
    return dur;
  },

  engine(t, out, p) {
    const dur = 0.5;
    const o = osc('sawtooth', 58 * p);
    const o2 = osc('square', 29 * p);
    const lp = bq('lowpass', 420, 2.2);
    const g = gain(); decay(g, t, 0.4, 0.48, 0.05);
    o.connect(lp); o2.connect(lp); lp.connect(g); g.connect(out);
    const n = noise(t, 0.48, 0.4);
    const nlp = bq('lowpass', 700, 0.8);
    const ng = gain(); decay(ng, t, 0.12, 0.48, 0.05);
    n.connect(nlp); nlp.connect(ng); ng.connect(out);
    o.start(t); o.stop(t + 0.52);
    o2.start(t); o2.stop(t + 0.52);
    return dur;
  },

  // — energy —
  fire(t, out, p) {
    const dur = 0.75;
    const n = noise(t, 0.7, 0.42);
    const bp = bq('bandpass', 620 * p, 0.9);
    const g = gain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.30, t + 0.08);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.7);
    n.connect(bp); bp.connect(g); g.connect(out);
    // crackle
    for (let i = 0; i < 4; i++) {
      const st = t + Math.random() * 0.6;
      const c = noise(st, 0.03, 2.2);
      const hp = bq('highpass', 2400, 1);
      const cg = gain(); decay(cg, st, 0.22, 0.03, 0.0006);
      c.connect(hp); hp.connect(cg); cg.connect(out);
    }
    return dur;
  },

  electric(t, out, p) {
    const dur = 0.34;
    const carrier = osc('sawtooth', 62 * p);
    const ringG = gain(0);            // ring modulation: gain driven by a fast osc
    const modu = osc('square', 320 * p);
    const modG = gain(0.5);
    modu.connect(modG); modG.connect(ringG.gain);
    carrier.connect(ringG);
    const bp = bq('bandpass', 1800 * p, 1.4);
    const g = gain(); decay(g, t, 0.5, 0.32, 0.001);
    ringG.connect(bp); bp.connect(g); g.connect(out);
    carrier.start(t); carrier.stop(t + 0.36);
    modu.start(t); modu.stop(t + 0.36);

    const n = noise(t, 0.30, 1.7);
    const hp = bq('highpass', 2600, 0.8);
    const ng = gain(); decay(ng, t, 0.30, 0.30, 0.001);
    n.connect(hp); hp.connect(ng); ng.connect(out);
    return dur;
  },

  laser(t, out, p) {
    const dur = 0.30;
    const o = osc('sawtooth', 1600 * p);
    sweep(o.frequency, t, 2100 * p, 240 * p, 0.24);
    const lp = bq('lowpass', 4200, 6);
    sweep(lp.frequency, t, 6000, 700, 0.24);
    const g = gain(); decay(g, t, 0.42, 0.26, 0.001);
    o.connect(lp); lp.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.32);

    const s = osc('sine', 2600 * p);
    sweep(s.frequency, t, 3200 * p, 900 * p, 0.20);
    const sg = gain(); decay(sg, t, 0.20, 0.20, 0.001);
    s.connect(sg); sg.connect(out);
    s.start(t); s.stop(t + 0.26);
    return dur;
  },

  freeze(t, out, p) {
    const dur = 0.70;
    const n = noise(t, 0.6, 1.6);
    const bp = bq('bandpass', 2000, 3);
    sweep(bp.frequency, t, 900, 7000, 0.5);
    const ng = gain();
    ng.gain.setValueAtTime(0.0001, t);
    ng.gain.linearRampToValueAtTime(0.30, t + 0.12);
    ng.gain.exponentialRampToValueAtTime(0.0001, t + 0.6);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    const a = osc('sine', 2100 * p), b = osc('sine', 3150 * p);
    const g = gain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.14, t + 0.15);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.68);
    a.connect(g); b.connect(g); g.connect(out);
    a.start(t); a.stop(t + 0.7); b.start(t); b.stop(t + 0.7);
    return dur;
  },

  // — voice —
  scream(t, out, p) {
    const dur = 1.0;
    const base = 430 * p;
    const src = osc('sawtooth', base);
    const src2 = osc('sawtooth', base * 1.01);
    src.frequency.setValueAtTime(base * 0.8, t);
    src.frequency.exponentialRampToValueAtTime(base * 1.9, t + 0.16);
    src.frequency.exponentialRampToValueAtTime(base * 1.35, t + 0.6);
    src.frequency.exponentialRampToValueAtTime(base * 0.7, t + 0.95);
    src2.frequency.setValueAtTime(base * 0.8, t);
    src2.frequency.exponentialRampToValueAtTime(base * 1.88, t + 0.16);
    src2.frequency.exponentialRampToValueAtTime(base * 1.33, t + 0.6);
    src2.frequency.exponentialRampToValueAtTime(base * 0.7, t + 0.95);

    const vib = osc('sine', 6.5), vibG = gain(base * 0.06);
    vib.connect(vibG); vibG.connect(src.frequency); vibG.connect(src2.frequency);

    const f1 = bq('bandpass', 720, 6);
    const f2 = bq('bandpass', 1180, 8);
    const f3 = bq('bandpass', 2650, 9);
    const g1 = gain(0.7), g2 = gain(0.5), g3 = gain(0.28);
    const g = gain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.linearRampToValueAtTime(0.42, t + 0.06);
    g.gain.setValueAtTime(0.42, t + 0.55);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.98);

    src.connect(f1); src.connect(f2); src.connect(f3);
    src2.connect(f1); src2.connect(f2);
    f1.connect(g1); f2.connect(g2); f3.connect(g3);
    g1.connect(g); g2.connect(g); g3.connect(g);
    g.connect(out);

    const br = noise(t, 0.95, 1.2);
    const bhp = bq('highpass', 1800, 0.7);
    const bg = gain(); decay(bg, t, 0.10, 0.95, 0.08);
    br.connect(bhp); bhp.connect(bg); bg.connect(out);

    src.start(t); src.stop(t + 1.0);
    src2.start(t); src2.stop(t + 1.0);
    vib.start(t); vib.stop(t + 1.0);
    return dur;
  },

  // — UI —
  click(t, out, p) {
    const dur = 0.06;
    const n = noise(t, 0.02, 2);
    const hp = bq('highpass', 2800, 0.8);
    const ng = gain(); decay(ng, t, 0.35, 0.02, 0.0004);
    n.connect(hp); hp.connect(ng); ng.connect(out);
    const o = osc('square', 1500 * p);
    const g = gain(); decay(g, t, 0.12, 0.035, 0.0004);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.05);
    return dur;
  },

  tick(t, out, p) {
    const dur = 0.04;
    const o = osc('sine', 2100 * p);
    const g = gain(); decay(g, t, 0.16, 0.025, 0.0004);
    o.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.04);
    return dur;
  },

  spawn(t, out, p) {
    const dur = 0.40;
    const notes = [523, 784, 1046];
    for (let i = 0; i < notes.length; i++) {
      const st = t + i * 0.055;
      const o = osc('triangle', notes[i] * p);
      const g = gain(); decay(g, st, 0.22, 0.22, 0.004);
      o.connect(g); g.connect(out);
      o.start(st); o.stop(st + 0.26);
    }
    const n = noise(t, 0.12, 1.8);
    const hp = bq('highpass', 3000, 0.8);
    const ng = gain(); decay(ng, t, 0.10, 0.12, 0.004);
    n.connect(hp); hp.connect(ng); ng.connect(out);
    return dur;
  },

  delete(t, out, p) {
    const dur = 0.32;
    const o = osc('sawtooth', 700 * p);
    sweep(o.frequency, t, 780 * p, 120 * p, 0.26);
    const lp = bq('lowpass', 2200, 2);
    sweep(lp.frequency, t, 3000, 500, 0.26);
    const g = gain(); decay(g, t, 0.3, 0.28, 0.003);
    o.connect(lp); lp.connect(g); g.connect(out);
    o.start(t); o.stop(t + 0.32);
    const n = noise(t, 0.16, 0.8);
    const bp = bq('bandpass', 800, 1.2);
    const ng = gain(); decay(ng, t, 0.16, 0.16, 0.003);
    n.connect(bp); bp.connect(ng); ng.connect(out);
    return dur;
  },
};

// looping voices — sustained sources returned so the caller can stop them
const LOOPS = {
  fire(out, p) {
    const n = ctx.createBufferSource();
    n.buffer = noiseBuf; n.loop = true; n.playbackRate.value = 0.45;
    const bp = bq('bandpass', 560 * p, 0.85);
    const lfo = osc('sine', 0.9), lfoG = gain(260);
    lfo.connect(lfoG); lfoG.connect(bp.frequency);
    const g = gain(0);
    g.gain.setTargetAtTime(0.28, ctx.currentTime, 0.15);
    n.connect(bp); bp.connect(g); g.connect(out);
    n.start(); lfo.start();
    return { nodes: [n, lfo], g };
  },
  engine(out, p) {
    const o = osc('sawtooth', 56 * p), o2 = osc('square', 28 * p), o3 = osc('sawtooth', 84 * p);
    const lp = bq('lowpass', 460, 2.5);
    const lfo = osc('sine', 7.2), lfoG = gain(5 * p);
    lfo.connect(lfoG); lfoG.connect(o.frequency);
    const g = gain(0);
    g.gain.setTargetAtTime(0.30, ctx.currentTime, 0.12);
    o.connect(lp); o2.connect(lp); o3.connect(lp); lp.connect(g); g.connect(out);
    o.start(); o2.start(); o3.start(); lfo.start();
    return { nodes: [o, o2, o3, lfo], g };
  },
  saw(out, p) {
    const o = osc('sawtooth', 200 * p), o2 = osc('sawtooth', 203 * p);
    const lp = bq('lowpass', 3000, 3.5);
    const lfo = osc('sine', 38), lfoG = gain(26);
    lfo.connect(lfoG); lfoG.connect(o.frequency);
    const n = ctx.createBufferSource();
    n.buffer = noiseBuf; n.loop = true; n.playbackRate.value = 1.5;
    const bp = bq('bandpass', 3600, 2.2);
    const ng = gain(0.12);
    const g = gain(0);
    g.gain.setTargetAtTime(0.26, ctx.currentTime, 0.08);
    o.connect(lp); o2.connect(lp); lp.connect(g);
    n.connect(bp); bp.connect(ng); ng.connect(g);
    g.connect(out);
    o.start(); o2.start(); lfo.start(); n.start();
    return { nodes: [o, o2, lfo, n], g };
  },
  electric(out, p) {
    const carrier = osc('sawtooth', 64 * p);
    const ring = gain(0);
    const modu = osc('square', 300 * p), modG = gain(0.5);
    modu.connect(modG); modG.connect(ring.gain);
    carrier.connect(ring);
    const bp = bq('bandpass', 1700 * p, 1.5);
    const g = gain(0);
    g.gain.setTargetAtTime(0.22, ctx.currentTime, 0.05);
    ring.connect(bp); bp.connect(g); g.connect(out);
    carrier.start(); modu.start();
    return { nodes: [carrier, modu], g };
  },
  laser(out, p) {
    const o = osc('sawtooth', 900 * p), o2 = osc('sine', 1810 * p);
    const lp = bq('lowpass', 3200, 4);
    const g = gain(0);
    g.gain.setTargetAtTime(0.16, ctx.currentTime, 0.03);
    o.connect(lp); o2.connect(lp); lp.connect(g); g.connect(out);
    o.start(); o2.start();
    return { nodes: [o, o2], g };
  },
};

// ── spatialisation ───────────────────────────────────────────────────────────
function spatial(out, position) {
  const cam = Game.camera;
  if (!position || !cam) return 1;
  const px = position.x || 0, py = position.y || 0, pz = position.z || 0;
  const cp = cam.position;
  const dx = px - cp.x, dy = py - cp.y, dz = pz - cp.z;
  const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
  const att = 1 / (1 + (dist / 7) * (dist / 7) * 0.9);
  if (att < 0.012) return 0;
  // camera right vector straight out of the world matrix (no allocation)
  const e = cam.matrixWorld.elements;
  const rx = e[0], ry = e[1], rz = e[2];
  const inv = dist > 0.0001 ? 1 / dist : 0;
  let pan = (dx * rx + dy * ry + dz * rz) * inv;
  if (pan > 1) pan = 1; else if (pan < -1) pan = -1;
  if (out.pan) out.pan.pan.value = pan * 0.85;
  return att;
}

function takeToken(key) {
  const now = ctx.currentTime;
  let b = buckets.get(key);
  if (!b) { b = { tokens: BURST, t: now }; buckets.set(key, b); }
  b.tokens = Math.min(BURST, b.tokens + (now - b.t) * RATE);
  b.t = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

function reapVoices(now) {
  let w = 0;
  for (let i = 0; i < voiceEnds.length; i++) {
    if (voiceEnds[i] > now) voiceEnds[w++] = voiceEnds[i];
  }
  voiceEnds.length = w;
}

// ── public API ───────────────────────────────────────────────────────────────
export const Audio = {
  play(key, opts) {
    if (muted) return null;
    if (!ctx) { hookResume(); if (!inited) initAudio(); }
    if (!ctx || !master) return null;
    const fn = SOUNDS[key];
    if (!fn) return null;
    if (ctx.state === 'suspended') { ctx.resume(); return null; }

    const now = ctx.currentTime;
    reapVoices(now);
    if (voiceEnds.length >= MAX_VOICES) return null;
    if (!takeToken(key)) return null;

    const volume = opts && opts.volume != null ? opts.volume : 1;
    const pitch = opts && opts.pitch ? opts.pitch : 1;

    const out = gain(0);
    let node = out;
    let pan = null;
    if (opts && opts.position && ctx.createStereoPanner) {
      pan = ctx.createStereoPanner();
      out.connect(pan);
      node = pan;
      out.pan = pan;
    }
    const att = spatial(out, opts && opts.position);
    if (att <= 0) { try { out.disconnect(); } catch (e) { } return null; }
    out.gain.value = Math.max(0, Math.min(3, volume)) * att;
    node.connect(master);

    let dur = 0.3;
    try { dur = fn(now + 0.001, out, Math.max(0.25, Math.min(4, pitch))) || 0.3; }
    catch (e) { try { node.disconnect(); } catch (e2) { } return null; }

    voiceEnds.push(now + dur);
    const kill = out;
    const killNode = node;
    setTimeout(() => {
      try { kill.disconnect(); } catch (e) { }
      if (killNode !== kill) { try { killNode.disconnect(); } catch (e) { } }
    }, (dur + 0.35) * 1000);
    return { duration: dur };
  },

  loop(key, opts) {
    const stopped = { stop() { }, set() { } };
    if (muted) return stopped;
    if (!ctx) { hookResume(); if (!inited) initAudio(); }
    if (!ctx || !master) return stopped;
    if (ctx.state === 'suspended') ctx.resume();

    const volume = opts && opts.volume != null ? opts.volume : 1;
    const pitch = opts && opts.pitch ? opts.pitch : 1;

    const out = gain(0);
    let node = out;
    let pan = null;
    if (ctx.createStereoPanner) {
      pan = ctx.createStereoPanner();
      out.connect(pan);
      node = pan;
      out.pan = pan;
    }
    node.connect(master);
    const att = spatial(out, opts && opts.position);
    out.gain.value = Math.max(0, Math.min(3, volume)) * (opts && opts.position ? att : 1);

    const builder = LOOPS[key];
    if (builder) {
      let v;
      try { v = builder(out, Math.max(0.25, Math.min(4, pitch))); }
      catch (e) { try { node.disconnect(); } catch (e2) { } return stopped; }
      let alive = true;
      return {
        stop() {
          if (!alive) return; alive = false;
          const t = ctx.currentTime;
          try { v.g.gain.cancelScheduledValues(t); v.g.gain.setTargetAtTime(0, t, 0.05); } catch (e) { }
          setTimeout(() => {
            for (const n of v.nodes) { try { n.stop(); } catch (e) { } try { n.disconnect(); } catch (e) { } }
            try { out.disconnect(); } catch (e) { }
            if (node !== out) { try { node.disconnect(); } catch (e) { } }
          }, 260);
        },
        set(o) {
          if (!alive || !o) return;
          if (o.volume != null) out.gain.value = Math.max(0, Math.min(3, o.volume));
          if (o.position) { const a = spatial(out, o.position); out.gain.value *= a; }
        },
      };
    }

    // no sustained voice for this key — retrigger the one-shot on an interval
    const period = Math.max(60, (opts && opts.interval ? opts.interval : 0.28) * 1000);
    const o2 = { volume, pitch, position: opts && opts.position };
    Audio.play(key, o2);
    const id = setInterval(() => Audio.play(key, o2), period);
    let alive = true;
    return {
      stop() { if (!alive) return; alive = false; clearInterval(id); try { node.disconnect(); } catch (e) { } },
      set(o) { if (o && o.volume != null) o2.volume = o.volume; if (o && o.position) o2.position = o.position; },
    };
  },

  setMuted(b) {
    muted = !!b;
    if (master) {
      const t = ctx ? ctx.currentTime : 0;
      master.gain.cancelScheduledValues(t);
      master.gain.setTargetAtTime(muted ? 0 : 0.7, t, 0.03);
    }
  },

  get muted() { return muted; },
  setVolume(v) {
    if (!master || !ctx) return;
    master.gain.setTargetAtTime(Math.max(0, Math.min(1.5, v)), ctx.currentTime, 0.03);
  },
  get context() { return ctx; },
  get keys() { return Object.keys(SOUNDS); },
};

export default Audio;
