// src/mission/interact.js
// NIGHTFALL — look-at interaction. Owns the "what am I pointing at and what can I do with it"
// question for the player controller: doors, windows, locks, ladders, loose items, bodies, and
// anything the city module registers by hand.
//
//   import { Interact } from './interact.js';
//   Interact.attach(Player);        // done by player.js on spawn
//   Interact.update(dt);            // driven from Player.update()
//   Interact.press() / release();   // E down / up
//   Interact.kick();                // Q — the loud way through a locked door
//
// Everything that reaches outside this module is null-guarded: `src/city/breakable.js` and the
// HUD are written in parallel and may not exist yet.
import * as THREE from 'three';
import { Game } from '../game.js';
import { raycast } from '../physics.js';
import { ITEMS } from '../items/index.js';

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export const INTERACT_CFG = {
  range: 2.6,           // metres the look-at probe reaches
  kickRange: 2.4,
  pickLockTime: 2.4,    // seconds of held E to defeat a lock
  pickLockNoise: 0.16,  // quiet, but not silent
  doorNoise: 0.14,
  kickDamage: 90,
  kickImpulse: 34,
  kickNoise: 0.9,
  probeRadius: 0.35,    // slack around the look ray for registered volumes
};

// ── registered interactables ─────────────────────────────────────────────────
// The city module (or anything else) can hand us a hand-built interactable:
//   Game.interact.register({ position, radius, label, kind, use(player), canUse(player) })
//   Game.interact.register({ entity, label, use(player) })
let _regSeq = 1;
const registry = [];

// ── breakable index (doors / windows come from src/city/breakable.js) ────────
const _cityIndex = new Map();     // entity.id -> Breakable
let _cityRef = null;
let _cityStamp = 0;

function refreshCityIndex(force) {
  const city = Game.city || null;
  const now = performance.now();
  if (!force && city === _cityRef && now - _cityStamp < 1000) return;
  _cityRef = city;
  _cityStamp = now;
  _cityIndex.clear();
  if (!city) return;
  for (const list of [city.doors, city.windows, city.breakables]) {
    if (!Array.isArray(list)) continue;
    for (const b of list) {
      const e = b && b.entity;
      if (e && e.id != null) _cityIndex.set(e.id, b);
    }
  }
}

/** Resolve the Breakable that owns `ent`, however the city chose to tag it. */
export function breakableFor(ent) {
  if (!ent) return null;
  const ud = ent.userData || {};
  const direct = ud.breakable || ud.door || ud.window || ud.parentBreakable;
  if (direct && typeof direct === 'object' && typeof direct.damage === 'function') return direct;
  refreshCityIndex(false);
  const found = _cityIndex.get(ent.id);
  if (found) return found;
  // a door leaf may point at its owner entity instead of the Breakable record
  const parent = ud.ownerEntity;
  if (parent && parent !== ent) return breakableFor(parent);
  return null;
}

// ── ladders ──────────────────────────────────────────────────────────────────
function ladderBounds(ent, meta) {
  const t = ent ? ent.rb.translation() : { x: 0, y: 0, z: 0 };
  let bottom = meta?.bottom, top = meta?.top;
  let x = meta?.x ?? meta?.position?.x ?? t.x;
  let z = meta?.z ?? meta?.position?.z ?? t.z;
  if (bottom == null || top == null) {
    let h = 3;
    const s = ent && ent.shape;
    if (s) {
      if (s.type === 'box' && s.size) h = s.size[1];
      else if (s.halfHeight != null) h = s.halfHeight * 2 + (s.radius || 0) * 2;
      else if (s.radius != null) h = s.radius * 2;
    }
    bottom = t.y - h / 2;
    top = t.y + h / 2;
  }
  return { bottom, top, x, z, entity: ent || null };
}

function ladderFor(ent) {
  if (!ent) return null;
  const ud = ent.userData || {};
  if (ud.ladder) return ladderBounds(ent, ud.ladder === true ? null : ud.ladder);
  if (ud.climb) return ladderBounds(ent, ud.climb === true ? null : ud.climb);
  if (ent.tags && typeof ent.tags.has === 'function' && (ent.tags.has('ladder') || ent.tags.has('climb'))) {
    return ladderBounds(ent, null);
  }
  if (/ladder|fire\s*escape|drainpipe/i.test(ent.name || '')) return ladderBounds(ent, null);
  return null;
}

// ── descriptor helpers ───────────────────────────────────────────────────────
/**
 * The Breakable contract lists `open` as both a state flag and a method, so whichever one the
 * city module actually shipped, we cope: prefer the callable, read the flag from whatever
 * boolean is available.
 */
function doorState(b) {
  const openFn = typeof b.open === 'function' ? () => b.open()
    : typeof b.openDoor === 'function' ? () => b.openDoor()
      : typeof b.toggle === 'function' ? () => b.toggle() : null;
  const closeFn = typeof b.close === 'function' ? () => b.close()
    : typeof b.closeDoor === 'function' ? () => b.closeDoor()
      : typeof b.toggle === 'function' ? () => b.toggle() : null;
  const isOpen = typeof b.open === 'boolean' ? b.open
    : typeof b.opened === 'boolean' ? b.opened
      : typeof b.isOpen === 'boolean' ? b.isOpen : false;
  return { openFn, closeFn, isOpen };
}

function doorDescriptor(b, ent, player) {
  if (b.broken) return null;
  const st = doorState(b);
  if (b.locked) {
    return {
      kind: 'lock', entity: ent, breakable: b,
      label: 'Pick lock', hint: 'hold E · Q to kick',
      hold: true, holdTime: INTERACT_CFG.pickLockTime,
      act(p) {
        try { b.unlock(); } catch (e) { return false; }
        p?.makeNoise?.(INTERACT_CFG.pickLockNoise, ent ? ent.position : p.position);
        Game.audio?.play?.('click', { position: ent ? ent.position : undefined, volume: 0.4 });
        try { st.openFn?.(); } catch (e) { /* some locks only unlatch */ }
        Game.ui?.toast?.('Lock picked');
        return true;
      },
    };
  }
  return {
    kind: 'door', entity: ent, breakable: b,
    label: st.isOpen ? 'Close door' : 'Open door', hint: 'E',
    hold: false,
    act(p) {
      try {
        const fn = st.isOpen ? st.closeFn : st.openFn;
        if (!fn) return false;
        fn();
      } catch (e) { return false; }
      p?.makeNoise?.(INTERACT_CFG.doorNoise, ent ? ent.position : p.position);
      return true;
    },
  };
}

function windowDescriptor(b, ent) {
  if (b.broken) return null;
  return {
    kind: 'window', entity: ent, breakable: b,
    label: 'Break window', hint: 'E · loud',
    hold: true, holdTime: 0.45,
    act(p) {
      const at = ent ? ent.position : p.position;
      try {
        b.damage(400, { type: 'blunt', point: at, normal: p.viewDir.clone().negate(), dir: p.viewDir.clone(), source: p.entity });
      } catch (e) { return false; }
      try { b.burst?.(p.viewDir.clone().multiplyScalar(8)); } catch (e) { /* optional */ }
      p?.makeNoise?.(0.85, at);
      return true;
    },
  };
}

function itemDescriptor(ent) {
  const key = ent.spawnKey;
  const named = (key && ITEMS[key] && ITEMS[key].name) || ent.name || 'item';
  return {
    kind: 'item', entity: ent,
    label: `Take ${named}`, hint: 'E',
    hold: false,
    act(p) { return !!p.pickUp(ent); },
  };
}

function bodyDescriptor(ent, rag) {
  const state = rag.alive ? 'body' : 'corpse';
  return {
    kind: 'body', entity: ent, ragdoll: rag,
    label: `Drag ${state}`, hint: 'G',
    hold: false,
    act(p) { return !!p.grabBody(rag); },
  };
}

function ladderDescriptor(l, ent) {
  return {
    kind: 'ladder', entity: ent, ladder: l,
    label: 'Climb', hint: 'E',
    hold: false,
    act(p) { return Interact.startClimb(l); },
  };
}

function registryDescriptor(r) {
  return {
    kind: r.kind || 'custom', entity: r.entity || null, registered: r,
    label: r.label || 'Use', hint: r.hint || (r.holdTime ? 'hold E' : 'E'),
    hold: !!r.holdTime, holdTime: r.holdTime || 0,
    act(p) {
      try { return r.use ? r.use(p) !== false : false; } catch (e) { console.warn('[interact] use()', e); return false; }
    },
  };
}

// ── the module ───────────────────────────────────────────────────────────────
const _from = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();

export const Interact = {
  player: null,
  target: null,        // current descriptor | null
  prompt: null,        // 'Open door  [E]' | null
  holdProgress: 0,     // 0..1 while a hold action charges
  climbing: null,      // {bottom, top, x, z, entity} while on a ladder
  held: false,         // is E down
  registry,

  attach(player) {
    this.player = player;
    if (!Game.interact) Game.interact = Interact;
    refreshCityIndex(true);
    return this;
  },

  detach() {
    this.player = null;
    this.target = null;
    this.prompt = null;
    this.holdProgress = 0;
    this.climbing = null;
    this.held = false;
    _setPromptEl(null);
  },

  /** Register a hand-built interactable. Returns a handle you can pass to unregister(). */
  register(def) {
    if (!def) return null;
    const r = {
      id: _regSeq++,
      entity: def.entity || null,
      position: def.position ? new THREE.Vector3(def.position.x, def.position.y, def.position.z) : null,
      radius: def.radius ?? 1.2,
      label: def.label || 'Use',
      hint: def.hint || null,
      kind: def.kind || 'custom',
      holdTime: def.holdTime || 0,
      canUse: def.canUse || null,
      use: def.use || null,
    };
    registry.push(r);
    return r;
  },

  unregister(handle) {
    const i = registry.indexOf(handle);
    if (i >= 0) registry.splice(i, 1);
    return i >= 0;
  },

  clearRegistry() { registry.length = 0; },

  // ── ladders ────────────────────────────────────────────────────────────────
  startClimb(l) {
    if (!l || !this.player) return false;
    this.climbing = l;
    this.player.velocity.set(0, 0, 0);
    Game.ui?.toast?.('Climbing');
    return true;
  },

  stopClimb(hopForward) {
    if (!this.climbing) return false;
    this.climbing = null;
    if (hopForward && this.player) {
      const d = this.player.viewDir;
      this.player.velocity.x += d.x * 2.2;
      this.player.velocity.z += d.z * 2.2;
      this.player.velocity.y = Math.max(this.player.velocity.y, 1.5);
    }
    return true;
  },

  // ── per-frame ──────────────────────────────────────────────────────────────
  update(dt) {
    const p = this.player;
    if (!p || !p.alive) { this.target = null; this.prompt = null; _setPromptEl(null); return; }

    if (this.climbing) {
      this.target = { kind: 'ladder-exit', label: 'Let go', hint: 'E · Space', hold: false, act: () => this.stopClimb(true) };
      this.prompt = 'Let go  [E]';
      this.holdProgress = 0;
      _setPromptEl(this.prompt);
      return;
    }

    this.target = this.probe();

    // hold-to-act charging
    const t = this.target;
    if (t && t.hold && this.held) {
      this.holdProgress = clamp(this.holdProgress + dt / Math.max(0.05, t.holdTime || 1), 0, 1);
      if (this.holdProgress >= 1) {
        this.holdProgress = 0;
        this.held = false;
        t.act(p);
        this.target = this.probe();
      }
    } else if (this.holdProgress > 0) {
      this.holdProgress = clamp(this.holdProgress - dt * 2.2, 0, 1);
    }

    this.prompt = this.target
      ? `${this.target.label}  [${this.target.hint || 'E'}]${this.target.hold && this.holdProgress > 0 ? ` ${Math.round(this.holdProgress * 100)}%` : ''}`
      : null;
    _setPromptEl(this.prompt);
  },

  /** Look-at probe. Returns a descriptor or null. Pure — safe to call any time. */
  probe(maxDist) {
    const p = this.player;
    if (!p) return null;
    const range = maxDist ?? INTERACT_CFG.range;
    _from.copy(p.eye);
    _dir.copy(p.viewDir);

    const hit = raycast(_from, _dir, range, p.raycastExcludes());
    if (hit && hit.entity) {
      const d = this.resolve(hit.entity, p);
      if (d) { d.point = hit.point; d.distance = hit.distance; return d; }
    }

    // registered volumes: nearest one whose centre is close to the look ray
    let best = null, bestScore = Infinity;
    for (const r of registry) {
      let cx, cy, cz;
      if (r.position) { cx = r.position.x; cy = r.position.y; cz = r.position.z; }
      else if (r.entity && !r.entity.removed) { const t = r.entity.rb.translation(); cx = t.x; cy = t.y; cz = t.z; }
      else continue;
      _v.set(cx - _from.x, cy - _from.y, cz - _from.z);
      const along = _v.dot(_dir);
      if (along < -0.4 || along > range + r.radius) continue;
      _v2.copy(_dir).multiplyScalar(Math.max(0, along)).sub(_v);
      const perp = _v2.length();
      if (perp > r.radius + INTERACT_CFG.probeRadius) continue;
      if (r.canUse && !r.canUse(p)) continue;
      const score = perp + Math.abs(along) * 0.05;
      if (score < bestScore) { bestScore = score; best = r; }
    }
    if (best) return registryDescriptor(best);

    return null;
  },

  /** Entity -> descriptor. Exported behaviour: doors, windows, ladders, items, bodies. */
  resolve(ent, player) {
    const p = player || this.player;
    if (!ent || ent.removed || !p) return null;

    for (const r of registry) {
      if (r.entity === ent && (!r.canUse || r.canUse(p))) return registryDescriptor(r);
    }

    const ud = ent.userData || {};
    if (ud.interact && typeof ud.interact.use === 'function') {
      return registryDescriptor({ ...ud.interact, entity: ent });
    }

    const b = breakableFor(ent);
    if (b) {
      const kind = b.kind || (ud.window ? 'window' : 'door');
      if (kind === 'window') { const d = windowDescriptor(b, ent); if (d) return d; }
      else { const d = doorDescriptor(b, ent, p); if (d) return d; }
    }

    const l = ladderFor(ent);
    if (l) return ladderDescriptor(l, ent);

    if (ent.kind === 'limb' && ent.owner && ent.owner.isRagdoll) {
      const rag = ent.owner;
      const downed = !rag.alive || (rag.consciousness ?? 1) <= 0.06;
      if (downed && !p.carrying) return bodyDescriptor(ent, rag);
      return null;
    }

    if (ent.kind === 'item' && !ent.removed) return itemDescriptor(ent);

    return null;
  },

  // ── input ──────────────────────────────────────────────────────────────────
  /** E pressed. Instant actions fire here; hold actions start charging. */
  press() {
    const p = this.player;
    if (!p || !p.alive) return false;
    this.held = true;
    if (this.climbing) { this.stopClimb(true); return true; }
    const t = this.target || this.probe();
    if (!t) return false;
    if (t.hold) return false;              // charged in update()
    this.target = t;
    const ok = t.act(p);
    this.target = this.probe();
    return ok !== false;
  },

  release() {
    this.held = false;
    this.holdProgress = 0;
  },

  /**
   * Kick. The loud alternative to picking a lock: dumps blunt damage into whatever is in front
   * of you, shoves it, and broadcasts a very audible noise event.
   */
  kick() {
    const p = this.player;
    if (!p || !p.alive) return false;
    _from.copy(p.eye);
    _dir.copy(p.viewDir);
    const hit = raycast(_from, _dir, INTERACT_CFG.kickRange, p.raycastExcludes());
    if (!hit || !hit.entity) return false;
    const ent = hit.entity;
    const at = hit.point;
    const info = {
      type: 'blunt', point: at.clone(), normal: hit.normal.clone(),
      dir: _dir.clone(), source: p.entity, kick: true,
    };

    const b = breakableFor(ent);
    let acted = false;
    if (b) {
      try { b.damage(INTERACT_CFG.kickDamage, info); acted = true; } catch (e) { /* keep going */ }
      try { b.burst?.(_dir.clone().multiplyScalar(INTERACT_CFG.kickImpulse)); } catch (e) { /* optional */ }
      if (!b.broken && !b.locked) {
        try { doorState(b).openFn?.(); } catch (e) { /* */ }
      }
    }
    if (!acted) {
      try { ent.damage(INTERACT_CFG.kickDamage * 0.6, info); } catch (e) { /* */ }
    }
    if (!ent.isStatic) {
      _v.copy(_dir).multiplyScalar(INTERACT_CFG.kickImpulse * Math.min(4, ent.mass || 1));
      try { ent.applyImpulse(_v, at); } catch (e) { /* fixed */ }
    }

    Game.audio?.play?.(ent.material?.hitSound || 'wood', { position: at, volume: 0.9 });
    Game.fx?.impact?.(at, hit.normal, ent.materialKey, 40);
    p.makeNoise(INTERACT_CFG.kickNoise, at);
    p.kicks = (p.kicks || 0) + 1;
    return true;
  },

  dispose() {
    this.detach();
    registry.length = 0;
    _cityIndex.clear();
    _cityRef = null;
  },
};

// ── fallback prompt element ──────────────────────────────────────────────────
// hud.js owns the HUD. If it exposes a prompt sink we use it; otherwise (sandbox, tests,
// integrator not finished) we draw the smallest possible amber prompt ourselves.
let _promptEl = null;
let _lastPrompt = ' ';

function _setPromptEl(text) {
  if (text === _lastPrompt) return;
  _lastPrompt = text;
  const sink = Game.hud?.setPrompt || Game.mission?.hud?.setPrompt;
  if (typeof sink === 'function') {
    try { sink(text); return; } catch (e) { /* fall through to our own */ }
  }
  if (typeof document === 'undefined' || !document.body) return;
  if (!text) { if (_promptEl) _promptEl.style.display = 'none'; return; }
  if (!_promptEl) {
    _promptEl = document.createElement('div');
    _promptEl.id = 'nf-interact-prompt';
    _promptEl.style.cssText = [
      'position:fixed', 'left:50%', 'top:58%', 'transform:translateX(-50%)',
      'font:600 13px/1.4 ui-monospace,Menlo,Consolas,monospace', 'letter-spacing:.08em',
      'color:#ffc46b', 'text-shadow:0 1px 3px #000', 'pointer-events:none',
      'z-index:40', 'text-transform:uppercase', 'opacity:.92',
    ].join(';');
    document.body.appendChild(_promptEl);
  }
  _promptEl.textContent = text;
  _promptEl.style.display = '';
}

export default Interact;
