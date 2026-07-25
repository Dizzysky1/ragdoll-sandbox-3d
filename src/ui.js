// All the on-screen furniture: item palette, toolbar, status bar, property panel,
// help overlay, toasts and the cursor hint. Everything lives inside #ui-root.
import { Game } from './game.js';
import {
  TOOLS, Tools, GLOBAL_KEYS, registerUI,
  clearAll, duplicate, togglePause, toggleSlowmo, toggleMute, cycleEnvironment,
} from './tools.js';
import { CATEGORIES, ITEMS } from './items/index.js';

// ── element refs ─────────────────────────────────────────────────────────────
let root = null;
let elFps, elBodies, elTool, elPauseDot;
let btnPause, btnSlow, btnClear, btnEnv, btnMute, btnHelp;
let palette, palTabs, palList, palSearch, palToggle;
let toolbar;
let props, pName, pKindIcon, pMat, pMassVal, pSpeedVal, pHpFill, pHpTxt, pStateTxt;
let btnFreeze, btnDelete, btnIgnite, btnShock, btnDupe;
let help, toasts, tooltip, hint, hintIcon, hintSub;
let weaponHud, wpIcon, wpName, wpMode, wpCur, wpMax, wpState, wpFill, wpKeys;
let crosshair, xhTag;

const toolBtns = new Map();     // id -> button
const itemCards = [];           // {el, item, hay}
let activeCat = 'all';
let searchQuery = '';
let helpOpen = false;
let collapsed = false;

// cheap dirty-checking cache for updateUI
const last = {
  fps: -1, bodies: -1, tool: '', paused: null, slowmo: null, muted: null,
  sel: null, hp: 0, mass: 0, speed: 0, state: 0, mx: -1, my: -1, hintTxt: ' ', over: null,
  wp: '', wpShown: null, xhShown: null, gap: -1, xhCls: '',
};

// ── number formatting ────────────────────────────────────────────────────────
// Values in this world span ~6 orders of magnitude (a knife is 0.008 "kg", a
// concrete wall 20000 hp), so every printed number gets adaptive precision:
// ~3 significant figures, k/M suffixes when big, no trailing-zero noise.
function fmtNum(n, unit) {
  if (n == null || !isFinite(n)) return '—';
  const a = Math.abs(n);
  let s;
  if (a >= 1e7) s = (n / 1e6).toFixed(0) + 'M';
  else if (a >= 1e6) s = (n / 1e6).toFixed(1) + 'M';
  else if (a >= 1e4) s = (n / 1e3).toFixed(0) + 'k';
  else if (a >= 1e3) s = (n / 1e3).toFixed(1) + 'k';
  else if (a >= 100) s = n.toFixed(0);
  else if (a >= 10) s = n.toFixed(1);
  else if (a >= 1) s = n.toFixed(2);
  else if (a >= 0.1) s = n.toFixed(2);
  else if (a >= 0.001) s = n.toFixed(3);
  else if (a > 0) s = n.toPrecision(2);
  else s = '0';
  if (s.includes('.')) s = s.replace(/(\.\d*?)0+(?=$|[kM])/, '$1').replace(/\.(?=$|[kM])/, '');
  return unit ? `${s} ${unit}` : s;
}

// Rapier reports 0 for fixed bodies, and freezing a prop makes it fixed — so keep
// the last real mass we saw and fall back to density × volume for anything we
// only ever met while frozen.
const massCache = new WeakMap();
function massOf(e) {
  const m = e.mass;
  if (m > 1e-9) { massCache.set(e, m); return m; }
  const cached = massCache.get(e);
  if (cached) return cached;
  const est = (e.volume || 0) * (e.material?.density || 0);
  return est > 0 ? est : 0;
}

function fmtMass(e) {
  if (!e) return '—';
  if (e.kind === 'static' || (e.rb?.isFixed?.() && !e.frozen && !e.wasDynamic)) return 'static';
  const kg = massOf(e);
  if (!(kg > 0)) return '—';
  if (kg < 1e-3) return fmtNum(kg * 1e6, 'mg');
  if (kg < 1) return fmtNum(kg * 1e3, 'g');
  if (kg >= 1e3) return fmtNum(kg / 1e3, 't');
  return fmtNum(kg, 'kg');
}

// ── tiny DOM helper ──────────────────────────────────────────────────────────
function el(tag, cls, parent, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  if (parent) parent.appendChild(n);
  return n;
}

function btn(cls, parent, label, title, onClick) {
  const b = el('button', cls, parent);
  b.type = 'button';
  b.innerHTML = label;
  if (title) b.dataset.tip = title;
  b.addEventListener('click', (ev) => { ev.stopPropagation(); onClick(ev); });
  bindTip(b);
  return b;
}

// ── tooltips ─────────────────────────────────────────────────────────────────
function bindTip(node) {
  node.addEventListener('mouseenter', () => {
    const t = node.dataset.tip;
    if (!t) return;
    tooltip.innerHTML = t;
    tooltip.classList.add('show');
    const r = node.getBoundingClientRect();
    tooltip.style.visibility = 'hidden';
    requestAnimationFrame(() => {
      const tr = tooltip.getBoundingClientRect();
      let x = r.right + 10, y = r.top + r.height / 2 - tr.height / 2;
      if (x + tr.width > window.innerWidth - 8) x = r.left - tr.width - 10;
      if (x < 8) x = 8;
      y = Math.max(8, Math.min(y, window.innerHeight - tr.height - 8));
      tooltip.style.left = `${x}px`;
      tooltip.style.top = `${y}px`;
      tooltip.style.visibility = 'visible';
    });
  });
  node.addEventListener('mouseleave', () => {
    tooltip.classList.remove('show');
    tooltip.style.visibility = 'hidden';
  });
}

// ── build: status bar ────────────────────────────────────────────────────────
function buildStatusBar() {
  const bar = el('div', 'panel', root);
  bar.id = 'hud-top';

  el('div', 'hud-brand', bar, 'RAGDOLL SANDBOX');
  el('div', 'hud-sep', bar);

  const mk = (label) => {
    const w = el('div', 'hud-stat', bar);
    const v = el('b', null, w, '0');
    el('span', null, w, label);
    return v;
  };
  elFps = mk('fps');
  elBodies = mk('bodies');

  el('div', 'hud-sep', bar);
  const tw = el('div', 'hud-stat hud-tool', bar);
  elTool = el('b', null, tw, 'Grab');

  elPauseDot = el('div', 'hud-paused', bar, '❚❚ PAUSED');

  el('div', 'hud-spacer', bar);

  btnPause = btn('hud-btn', bar, '❚❚', 'Pause / play <kbd>Space</kbd>', () => togglePause());
  btnSlow = btn('hud-btn', bar, '🐢', 'Slow motion <kbd>T</kbd>', () => toggleSlowmo());
  btnEnv = btn('hud-btn', bar, '🌤️', 'Next environment <kbd>N</kbd>', () => cycleEnvironment());
  btnMute = btn('hud-btn', bar, '🔊', 'Mute / unmute <kbd>O</kbd>', () => toggleMute());
  btnClear = btn('hud-btn danger', bar, '🧹', 'Clear the world', () => clearAll());
  btnHelp = btn('hud-btn', bar, '?', 'Help &amp; keybinds <kbd>H</kbd>', () => toggleHelp());
}

// ── build: item palette ──────────────────────────────────────────────────────
function buildPalette() {
  palette = el('div', 'panel', root);
  palette.id = 'palette';

  const head = el('div', 'pal-head', palette);
  el('span', 'pal-title', head, 'ITEMS');
  palToggle = btn('pal-collapse', head, '◀', 'Collapse the palette', () => {
    collapsed = !collapsed;
    palette.classList.toggle('collapsed', collapsed);
    palToggle.innerHTML = collapsed ? '▶' : '◀';
  });

  palSearch = el('input', 'pal-search', palette);
  palSearch.type = 'text';
  palSearch.placeholder = 'search items…';
  palSearch.spellcheck = false;
  palSearch.addEventListener('input', () => {
    searchQuery = palSearch.value.trim().toLowerCase();
    applyFilter();
  });
  palSearch.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Escape') { palSearch.value = ''; searchQuery = ''; applyFilter(); palSearch.blur(); }
  });

  palTabs = el('div', 'pal-tabs', palette);
  palList = el('div', 'pal-list', palette);

  const cats = [{ id: 'all', name: 'All', icon: '✳️' }, ...(Array.isArray(CATEGORIES) ? CATEGORIES : [])];
  for (const c of cats) {
    const t = el('button', 'pal-tab', palTabs);
    t.type = 'button';
    t.dataset.cat = c.id;
    t.innerHTML = `<span>${c.icon || ''}</span>${c.name || c.id}`;
    t.dataset.tip = `${c.name || c.id}`;
    bindTip(t);
    t.addEventListener('click', () => {
      activeCat = c.id;
      for (const o of palTabs.children) o.classList.toggle('on', o.dataset.cat === activeCat);
      applyFilter();
    });
    if (c.id === 'all') t.classList.add('on');
  }

  const items = ITEMS && typeof ITEMS === 'object' ? Object.values(ITEMS) : [];
  for (const it of items) {
    if (!it || !it.key) continue;
    const card = el('button', 'pal-item', palList);
    card.type = 'button';
    card.dataset.key = it.key;
    el('span', 'pal-icon', card, it.icon || '▪');
    el('span', 'pal-name', card, it.name || it.key);
    card.dataset.tip = `<b>${escapeHtml(it.name || it.key)}</b>${it.desc ? `<i>${escapeHtml(it.desc)}</i>` : ''}`;
    bindTip(card);
    card.addEventListener('click', () => selectItem(it.key));
    itemCards.push({
      el: card, item: it,
      hay: `${it.key} ${it.name || ''} ${it.desc || ''} ${it.category || ''}`.toLowerCase(),
    });
  }

  if (!itemCards.length) {
    el('div', 'pal-empty', palList, 'no items registered');
  }
  applyFilter();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function applyFilter() {
  for (const c of itemCards) {
    const catOk = searchQuery ? true : (activeCat === 'all' || c.item.category === activeCat);
    const qOk = !searchQuery || c.hay.includes(searchQuery);
    c.el.style.display = (catOk && qOk) ? '' : 'none';
  }
}

function selectItem(key) {
  const t = Game.tools || Tools;
  t.setActive('spawn');
  t.spawnKey = key;
  for (const c of itemCards) c.el.classList.toggle('on', c.item.key === key);
  const it = ITEMS?.[key];
  toast(`${it?.icon || ''} ${it?.name || key}`);
}

// ── build: toolbar ───────────────────────────────────────────────────────────
function buildToolbar() {
  toolbar = el('div', 'panel', root);
  toolbar.id = 'toolbar';
  for (const t of TOOLS) {
    const b = el('button', 'tool-btn', toolbar);
    b.type = 'button';
    b.dataset.id = t.id;
    el('span', 'ti', b, t.icon);
    el('span', 'tn', b, t.name);
    el('span', 'tk', b, t.key);
    b.dataset.tip = `<b>${escapeHtml(t.name)}</b><i>${escapeHtml(t.hint || '')}</i><kbd>${t.key}</kbd>${t.alt && t.alt !== t.key ? `<kbd>${t.alt}</kbd>` : ''}`;
    bindTip(b);
    b.addEventListener('click', () => (Game.tools || Tools).setActive(t.id));
    toolBtns.set(t.id, b);
  }
}

// ── build: property panel ────────────────────────────────────────────────────
function buildProps() {
  props = el('div', 'panel', root);
  props.id = 'props';

  const head = el('div', 'prop-head', props);
  pKindIcon = el('span', 'prop-icon', head, '🎯');
  pName = el('span', 'prop-name', head, '—');
  btn('prop-close', head, '✕', 'Clear selection', () => { (Game.tools || Tools).selection = null; });

  const row = (label) => {
    const r = el('div', 'prop-row', props);
    el('span', 'prop-label', r, label);
    return el('b', 'prop-val', r, '—');
  };
  pMat = row('Material');
  pMassVal = row('Mass');
  pSpeedVal = row('Speed');
  pStateTxt = row('State');

  const hp = el('div', 'prop-hp', props);
  const hpHead = el('div', 'prop-row', hp);
  el('span', 'prop-label', hpHead, 'Health');
  pHpTxt = el('b', 'prop-val', hpHead, '—');
  const bar = el('div', 'bar', hp);
  pHpFill = el('div', 'bar-fill', bar);

  const acts = el('div', 'prop-actions', props);
  btnFreeze = btn('p-btn', acts, '❄️ Freeze', 'Freeze / unfreeze <kbd>F</kbd>', () => {
    const e = (Game.tools || Tools).selection;
    if (!e) return;
    e.setFrozen(!e.frozen);
    Game.audio?.play?.('freeze');
    toast(e.frozen ? `${e.name} frozen` : `${e.name} released`);
  });
  btnIgnite = btn('p-btn', acts, '🔥 Ignite', 'Set it on fire', () => {
    const e = (Game.tools || Tools).selection;
    if (!e) return;
    e.ignite?.(1);
    Game.audio?.play?.('fire');
    toast(`${e.name} ignited`);
  });
  btnShock = btn('p-btn', acts, '⚡ Shock', 'Send a jolt through it', () => {
    const e = (Game.tools || Tools).selection;
    if (!e) return;
    if (Game.systems?.shock) Game.systems.shock(e, Tools.shockPower);
    else { e.charge = Tools.shockPower; e.shockTime = 1.2; e.damage?.(Tools.shockPower * 0.25, { type: 'shock' }); }
    Game.audio?.play?.('electric');
  });
  btnDupe = btn('p-btn', acts, '⧉ Duplicate', 'Make a copy just above it', () => {
    const e = (Game.tools || Tools).selection;
    if (!e) return;
    const made = duplicate(e);
    toast(made ? `duplicated ${e.name}` : 'cannot duplicate that');
  });
  btnDelete = btn('p-btn danger', acts, '🗑️ Delete', 'Remove it <kbd>Del</kbd>', () => {
    const T = Game.tools || Tools;
    const e = T.selection;
    if (!e) return;
    T.selection = null;
    if (e.owner && (e.owner.limbs || e.owner.remove)) {
      try { e.owner.remove?.(); } catch (err) { /* ignore */ }
      for (const l of e.owner.limbs || []) if (l && !l.removed) Game.remove(l);
      const i = Game.ragdolls.indexOf(e.owner);
      if (i >= 0) Game.ragdolls.splice(i, 1);
    } else Game.remove(e);
    Game.audio?.play?.('delete');
  });
}

// ── build: weapon HUD + crosshair ────────────────────────────────────────────
// Shown whenever a weapon is in hand (picked up with Grab) or merely selected.
// The crosshair only appears in hold mode, because that is the only time the
// muzzle actually tracks the cursor.
function buildWeaponHud() {
  weaponHud = el('div', 'panel', root);
  weaponHud.id = 'weapon-hud';

  const head = el('div', 'wp-head', weaponHud);
  wpIcon = el('span', 'wp-icon', head, '🔫');
  wpName = el('span', 'wp-name', head, '—');
  wpMode = el('span', 'wp-mode', head, 'SEMI');

  const ammo = el('div', 'wp-ammo', weaponHud);
  wpCur = el('b', 'wp-cur', ammo, '0');
  el('span', 'wp-slash', ammo, '/');
  wpMax = el('span', 'wp-max', ammo, '0');
  wpState = el('span', 'wp-state', ammo, '');

  const bar = el('div', 'wp-bar', weaponHud);
  wpFill = el('div', 'wp-fill', bar);

  wpKeys = el('div', 'wp-keys', weaponHud);
}

function buildCrosshair() {
  crosshair = el('div', null, root);
  crosshair.id = 'crosshair';
  el('div', 'xh-dot', crosshair);
  for (const d of ['up', 'dn', 'lf', 'rt']) el('div', `xh-l ${d}`, crosshair);
  const hitm = el('div', 'xh-hit', crosshair);
  el('span', null, hitm);
  el('span', null, hitm);
  xhTag = el('div', 'xh-tag', crosshair, '');
}

// ── build: help overlay ──────────────────────────────────────────────────────
function buildHelp() {
  help = el('div', null, root);
  help.id = 'help';
  const card = el('div', 'help-card panel', help);

  const h = el('div', 'help-head', card);
  el('span', 'help-title', h, 'CONTROLS');
  btn('help-close', h, '✕', 'Close <kbd>H</kbd>', () => toggleHelp(false));

  const body = el('div', 'help-body', card);

  const left = el('div', 'help-col', body);
  const shootNote = el('div', 'help-note shoot', left);
  shootNote.innerHTML =
    '<b>How to shoot</b> Pick the Grab tool <kbd>1</kbd> and left-click a gun to pick it up — '
    + 'it then aims wherever your cursor points. <kbd>LMB</kbd> fires (hold it down for automatics), '
    + '<kbd>R</kbd> reloads, <kbd>Wheel</kbd> pushes it further out, <kbd>Esc</kbd> drops it.';
  el('div', 'help-sub', left, 'TOOLS');
  const tg = el('div', 'help-grid', left);
  for (const t of TOOLS) {
    const k = el('div', 'kb', tg);
    el('span', 'kb-key', k, t.key + (t.alt && t.alt !== t.key ? ` / ${t.alt}` : ''));
    const d = el('span', 'kb-desc', k);
    el('b', null, d, `${t.icon} ${t.name}`);
    el('i', null, d, t.hint || '');
  }

  const right = el('div', 'help-col', body);
  el('div', 'help-sub', right, 'GENERAL');
  const gg = el('div', 'help-grid', right);
  for (const g of GLOBAL_KEYS) {
    const k = el('div', 'kb', gg);
    el('span', 'kb-key', k, g.keys);
    el('span', 'kb-desc', k, g.desc);
  }
  el('div', 'help-note', right,
    'Left mouse always belongs to the active tool. Right and middle mouse drive the camera.');

  help.addEventListener('click', (ev) => { if (ev.target === help) toggleHelp(false); });
}

export function toggleHelp(force) {
  helpOpen = (force === undefined) ? !helpOpen : !!force;
  help.classList.toggle('show', helpOpen);
}
export function closeHelp() { toggleHelp(false); }

// ── toasts ───────────────────────────────────────────────────────────────────
export function toast(msg) {
  if (!toasts) return;
  const t = el('div', 'toast', toasts);
  t.textContent = String(msg);
  while (toasts.children.length > 6) toasts.removeChild(toasts.firstChild);
  requestAnimationFrame(() => t.classList.add('in'));
  setTimeout(() => {
    t.classList.remove('in');
    t.classList.add('out');
    setTimeout(() => t.remove(), 320);
  }, 1900);
}

// ── cursor hint ──────────────────────────────────────────────────────────────
function buildCursor() {
  hint = el('div', null, root);
  hint.id = 'cursor-hint';
  el('div', 'ch-dot', hint);
  hintIcon = el('div', 'ch-icon', hint, '🖐️');
  hintSub = el('div', 'ch-sub', hint, '');
}

function hintTextFor(tool) {
  const T = Game.tools || Tools;
  switch (tool.id) {
    case 'spawn': {
      const it = ITEMS?.[T.spawnKey];
      return `${it ? it.name : 'no item'} · ${T.spawnDist.toFixed(0)}m`;
    }
    case 'ignite': return `r ${T.brushRadius.toFixed(1)}`;
    case 'shock': return `${T.shockPower | 0} kV`;
    case 'force': return `${T.forcePower | 0} pwr`;
    case 'wind': return `r ${T.windRadius.toFixed(1)}`;
    case 'paint': return `col ${T.paintIndex + 1}`;
    case 'weld': case 'rope': return tool.first ? 'pick target' : 'pick anchor';
    default: return '';
  }
}

// ── public API ───────────────────────────────────────────────────────────────
export function initUI() {
  root = document.getElementById('ui-root');
  if (!root) { console.error('[ui] #ui-root missing'); return; }
  root.innerHTML = '';

  tooltip = el('div', null, document.body);
  tooltip.id = 'tooltip';

  buildStatusBar();
  buildPalette();
  buildToolbar();
  buildProps();
  buildWeaponHud();
  buildHelp();
  buildCursor();
  buildCrosshair();

  toasts = el('div', null, root);
  toasts.id = 'toasts';

  // expose to the rest of the game. main.js reassigns Game.ui right after initUI(),
  // so tools.js gets its callbacks through registerUI() as well.
  Game.ui = Object.assign(Game.ui || {}, {
    toast, updateUI, toggleHelp, closeHelp,
    selectItem, setActiveTool: (id) => (Game.tools || Tools).setActive(id),
  });
  registerUI({ toast, toggleHelp, closeHelp });

  syncToolButtons();
  updateUI(0);
  return Game.ui;
}

function syncToolButtons() {
  const active = (Game.tools || Tools).active;
  for (const [id, b] of toolBtns) b.classList.toggle('on', id === active);
}

export function updateUI(dt) {
  if (!root) return;
  const T = Game.tools || Tools;

  // ── status bar ──
  const fps = Math.round(Game.stats?.fps || 0);
  if (fps !== last.fps) { last.fps = fps; elFps.textContent = fps; elFps.className = fps < 30 ? 'low' : ''; }

  const bodies = Game.stats?.bodies | 0;
  if (bodies !== last.bodies) { last.bodies = bodies; elBodies.textContent = bodies; }

  if (T.active !== last.tool) {
    last.tool = T.active;
    elTool.textContent = T.activeTool?.name || T.active;
    syncToolButtons();
    hintIcon.textContent = T.activeTool?.icon || '·';
  }

  if (Game.paused !== last.paused) {
    last.paused = Game.paused;
    elPauseDot.classList.toggle('show', !!Game.paused);
    btnPause.classList.toggle('on', !!Game.paused);
    btnPause.innerHTML = Game.paused ? '▶' : '❚❚';
  }
  if (Game.slowmo !== last.slowmo) {
    last.slowmo = Game.slowmo;
    btnSlow.classList.toggle('on', !!Game.slowmo);
  }
  if (Tools.muted !== last.muted) {
    last.muted = Tools.muted;
    btnMute.classList.toggle('on', !!Tools.muted);
    btnMute.innerHTML = Tools.muted ? '🔇' : '🔊';
  }

  // ── selection panel ──
  const sel = T.selection && !T.selection.removed ? T.selection : null;
  if (sel !== last.sel) {
    last.sel = sel;
    last.hp = ''; last.mass = ''; last.state = ''; last.speed = '';
    props.classList.toggle('show', !!sel);
    if (sel) {
      pName.textContent = sel.name || 'object';
      pKindIcon.textContent = ({ limb: '🦴', item: '🔧', static: '🧱', debris: '🪨' })[sel.kind] || '📦';
      pMat.textContent = sel.material?.name || sel.materialKey || '—';
      props.classList.toggle('is-limb', !!sel.owner);
    }
  }
  if (sel) {
    // health — live, and readable whether it is 12 hp or 20 000
    const hpTxt = sel.destructible === false
      ? 'indestructible'
      : `${fmtNum(Math.max(0, sel.health))} / ${fmtNum(sel.maxHealth)}`;
    if (hpTxt !== last.hp) {
      last.hp = hpTxt;
      const pct = Math.max(0, Math.min(1, sel.health / (sel.maxHealth || 1)));
      pHpFill.style.width = `${(pct * 100).toFixed(1)}%`;
      pHpFill.className = 'bar-fill' + (pct < 0.25 ? ' crit' : pct < 0.6 ? ' warn' : '');
      pHpTxt.textContent = hpTxt;
    }

    const massTxt = fmtMass(sel);
    if (massTxt !== last.mass) { last.mass = massTxt; pMassVal.textContent = massTxt; }

    // speed jitters around 1e-5 for a settled body — don't print that
    const v = sel.velocity.length();
    const speedTxt = (sel.kind === 'static' || sel.frozen) ? '—'
      : (v < 0.03 ? 'at rest' : fmtNum(v, 'm/s'));
    if (speedTxt !== last.speed) { last.speed = speedTxt; pSpeedVal.textContent = speedTxt; }

    const bits = [];
    if (sel.kind === 'static') bits.push('static');
    else bits.push(sel.frozen ? 'frozen' : 'dynamic');
    if (sel.burning) bits.push('burning');
    if (sel.shockTime > 0) bits.push('shocked');
    if (sel.dead) bits.push('broken');
    const st = bits.join(' · ');
    if (st !== last.state) {
      last.state = st;
      pStateTxt.textContent = st;
      pStateTxt.className = 'prop-val' + (sel.burning || sel.dead ? ' hot' : '');
      btnFreeze.innerHTML = sel.frozen ? '☀️ Unfreeze' : '❄️ Freeze';
    }
  }

  // ── weapon HUD + crosshair ──
  updateWeapon(T);

  // ── cursor hint ──
  const m = T.mouse || { x: 0, y: 0 };
  if (m.x !== last.mx || m.y !== last.my) {
    last.mx = m.x; last.my = m.y;
    hint.style.transform = `translate3d(${m.x}px, ${m.y}px, 0)`;
    crosshair.style.transform = `translate3d(${m.x}px, ${m.y}px, 0)`;
  }
  const over = !!T.overUI;
  const aiming = !!(T.weapon && T.weapon.held);
  if (over !== last.over || aiming !== last.xhShown) {
    last.over = over;
    // the tool cursor and the crosshair would just fight for the same pixels
    hint.classList.toggle('hide', over || aiming);
  }

  const txt = hintTextFor(T.activeTool || {});
  if (txt !== last.hintTxt) { last.hintTxt = txt; hintSub.textContent = txt; }
}

const AMMO_ICON = { gun: '🔫', melee: '🔪', explosive: '💣', launcher: '🚀', energy: '⚡' };

function updateWeapon(T) {
  const wp = T.weapon || null;

  const shown = !!wp;
  if (shown !== last.wpShown) {
    last.wpShown = shown;
    weaponHud.classList.toggle('show', shown);
  }

  const aiming = !!(wp && wp.held);
  if (aiming !== last.xhShown) {
    last.xhShown = aiming;
    crosshair.classList.toggle('show', aiming);
  }
  if (!wp) return;

  // one cheap signature covers every text field in the panel
  const ammoTxt = wp.infinite ? '∞' : String(Math.max(0, Math.round(wp.ammo)));
  const maxTxt = wp.infinite ? '∞' : String(Math.round(wp.maxAmmo || 0));
  const stateTxt = wp.reloading > 0 ? 'RELOADING'
    : wp.empty ? 'EMPTY'
      : wp.held ? '' : 'NOT HELD';
  const sig = `${wp.name}|${ammoTxt}|${maxTxt}|${stateTxt}|${wp.auto}|${wp.held}|${wp.kind}`;
  if (sig !== last.wp) {
    last.wp = sig;
    wpIcon.textContent = AMMO_ICON[wp.kind] || '🔫';
    wpName.textContent = wp.name;
    wpMode.textContent = wp.auto ? 'AUTO' : 'SEMI';
    wpMode.className = 'wp-mode' + (wp.auto ? ' auto' : '');
    wpCur.textContent = ammoTxt;
    wpMax.textContent = maxTxt;
    wpState.textContent = stateTxt;
    weaponHud.classList.toggle('empty', !!wp.empty && wp.reloading <= 0);
    weaponHud.classList.toggle('reloading', wp.reloading > 0);
    weaponHud.classList.toggle('loose', !wp.held);
    wpKeys.innerHTML = wp.held
      ? '<kbd>LMB</kbd>fire <kbd>R</kbd>reload <kbd>Wheel</kbd>range <kbd>Esc</kbd>drop'
      : '<kbd>1</kbd>Grab it to aim &amp; fire · <kbd>Ctrl</kbd>fire in place';
  }

  // bar: ammo remaining, or the reload sweep filling back up
  const frac = wp.reloading > 0 ? wp.reloadFrac
    : wp.infinite ? 1
      : (wp.maxAmmo > 0 ? Math.max(0, wp.ammo) / wp.maxAmmo : 1);
  wpFill.style.width = `${(frac * 100).toFixed(1)}%`;

  if (!aiming) return;

  // crosshair bloom: opens up with recoil, wider still while an auto is held down
  const gap = Math.round(6 + wp.recoil * 15 + (wp.firing ? 2 : 0));
  if (gap !== last.gap) { last.gap = gap; crosshair.style.setProperty('--gap', `${gap}px`); }

  const cls = (wp.reloading > 0 ? 'reloading ' : '') + (wp.empty && wp.reloading <= 0 ? 'empty ' : '')
    + (wp.hit > 0.02 ? 'hit' : '');
  if (cls !== last.xhCls) {
    last.xhCls = cls;
    crosshair.className = `show ${cls}`;
    xhTag.textContent = wp.reloading > 0 ? 'RELOADING' : (wp.empty ? 'EMPTY' : '');
  }
  if (wp.hit > 0.02) crosshair.style.setProperty('--hit', wp.hit.toFixed(2));
}

export default { initUI, updateUI, toast, toggleHelp, closeHelp };
