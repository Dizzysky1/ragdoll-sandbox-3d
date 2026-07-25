// src/mission/loadout.js — NIGHTFALL pre-mission loadout.
//
// The kit you carry is the first real decision of a contract. Everything here is
// built on top of the existing spawnable catalogue (`src/items/index.js`): a loadout
// entry never invents a weapon, it points at an item key and layers the mission-mode
// stats (noise, concealment, weight) that the sandbox does not model on its own.
//
// Rules, in one place:
//   • 5 slots: 1 primary, 1 sidearm, 1 melee, 2 gear.
//   • 8.0 kg carry weight — the binding constraint. A sniper rifle (4.2) plus a
//     suppressed pistol (1.0) and a knife (0.4) leaves 2.4 for gear; a shotgun and
//     a revolver leave almost nothing.
//   • Concealment is the kit's *silhouette*: the minimum concealment across every
//     item you carry. Walk in with a rifle on your back and civilians read you as
//     armed long before you do anything. Published as `loadout.concealment` for
//     detection.js to fold into its vision model (optional — it is null-guarded there).
//   • Noise floor is the loudest thing you brought. `Mission.onShotFired(key)` uses
//     the per-entry `noise` to decide whether a shot broke the "silent" objective.
//
// Exports: LOADOUT_RULES, KIT, KIT_KEYS, PRESETS, makeLoadout, defaultLoadout,
//          createLoadoutScreen.

import { ITEMS } from '../items/index.js';

// ── tiny DOM helper ──────────────────────────────────────────────────────────
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = String(v);
      else if (k === 'html') el.innerHTML = String(v);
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

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

// ── rules ────────────────────────────────────────────────────────────────────

export const LOADOUT_RULES = {
  maxWeight: 8.0,
  slots: [
    { id: 'primary', name: 'Primary', capacity: 1, hint: 'Long gun. Heavy, loud, impossible to hide.' },
    { id: 'sidearm', name: 'Sidearm', capacity: 1, hint: 'Concealable. Suppressed if you want to stay quiet.' },
    { id: 'melee', name: 'Melee', capacity: 1, hint: 'Silent, but you have to be close enough to touch them.' },
    { id: 'gear', name: 'Gear', capacity: 2, hint: 'Charges, traps and distractions.' },
  ],
};

const SLOT_CAP = {};
for (const s of LOADOUT_RULES.slots) SLOT_CAP[s.id] = s.capacity;

// ── the catalogue ────────────────────────────────────────────────────────────
// `item` is a key in ITEMS. `suppressed` entries are the same physical weapon fitted
// with a can — the player module spawns `item` and reads `suppressed` off the entry.

const RAW_KIT = [
  // ── sidearms ──
  {
    id: 'pistol_supp', item: 'pistol', slot: 'sidearm', suppressed: true,
    name: 'Pistol — Suppressed', weight: 1.0,
    damage: 34, noise: 0.12, ammo: 15, reserve: 45, concealment: 0.95, range: 40,
    note: 'The contract weapon. Quiet enough that a body hits the floor louder than the shot.',
  },
  {
    id: 'pistol', item: 'pistol', slot: 'sidearm',
    name: 'Pistol', weight: 0.9,
    damage: 34, noise: 0.70, ammo: 15, reserve: 60, concealment: 0.90, range: 45,
    note: 'Same gun without the can. Faster to draw, heard across two streets.',
  },
  {
    id: 'revolver', item: 'revolver', slot: 'sidearm',
    name: 'Revolver', weight: 1.4,
    damage: 70, noise: 0.88, ammo: 6, reserve: 24, concealment: 0.72, range: 50,
    note: 'Drops a man through a door. Everyone within a block knows where you are.',
  },

  // ── primaries ──
  {
    id: 'sniper', item: 'sniper', slot: 'primary',
    name: 'Sniper Rifle', weight: 4.2,
    damage: 190, noise: 0.92, ammo: 5, reserve: 15, concealment: 0.12, range: 400,
    note: 'Take the roof, take the shot, walk out during the confusion.',
  },
  {
    id: 'rifle', item: 'rifle', slot: 'primary',
    name: 'Assault Rifle', weight: 3.6,
    damage: 42, noise: 0.86, ammo: 30, reserve: 120, concealment: 0.16, range: 180,
    note: 'For when the plan is already dead and you just want to leave.',
  },
  {
    id: 'smg_supp', item: 'smg', slot: 'primary', suppressed: true,
    name: 'SMG — Suppressed', weight: 2.8,
    damage: 22, noise: 0.32, ammo: 32, reserve: 96, concealment: 0.42, range: 60,
    note: 'A compromise: quiet-ish, fast, and it still shows under a coat.',
  },
  {
    id: 'smg', item: 'smg', slot: 'primary',
    name: 'SMG', weight: 2.4,
    damage: 22, noise: 0.80, ammo: 32, reserve: 128, concealment: 0.45, range: 60,
    note: 'Thirty-two rounds of very public opinion.',
  },
  {
    id: 'shotgun', item: 'shotgun', slot: 'primary',
    name: 'Shotgun', weight: 3.4,
    damage: 150, noise: 1.00, ammo: 6, reserve: 24, concealment: 0.14, range: 18,
    note: 'Ten pellets. Nothing about this is subtle, including the doors.',
  },
  {
    id: 'nailgun', item: 'nailgun', slot: 'primary',
    name: 'Nailgun', weight: 2.0,
    damage: 34, noise: 0.34, ammo: 40, reserve: 80, concealment: 0.52, range: 25,
    note: 'A tool, not a weapon — which is exactly why nobody looks twice at it.',
  },
  {
    id: 'harpoon_gun', item: 'harpoon_gun', slot: 'primary',
    name: 'Harpoon Gun', weight: 3.8,
    damage: 130, noise: 0.42, ammo: 3, reserve: 6, concealment: 0.10, range: 35,
    note: 'Pins the body where it falls and drags it back to you. Grim, but tidy.',
  },

  // ── melee ──
  {
    id: 'knife', item: 'knife', slot: 'melee',
    name: 'Combat Knife', weight: 0.4,
    damage: 60, noise: 0.04, ammo: null, concealment: 1.00, range: 1.2,
    note: 'Silent takedown from behind. The only weapon that never raises an alarm.',
  },
  {
    id: 'machete', item: 'machete', slot: 'melee',
    name: 'Machete', weight: 1.1,
    damage: 95, noise: 0.10, ammo: null, concealment: 0.55, range: 1.6,
    note: 'Heavier, messier, and it leaves a great deal for the guards to find.',
  },
  {
    id: 'katana', item: 'katana', slot: 'melee',
    name: 'Katana', weight: 1.3,
    damage: 120, noise: 0.10, ammo: null, concealment: 0.20, range: 2.0,
    note: 'Absurd. Effective. You will not be walking past a doorman with this.',
  },
  {
    id: 'crowbar', item: 'crowbar', slot: 'melee',
    name: 'Crowbar', weight: 1.2,
    damage: 80, noise: 0.22, ammo: null, concealment: 0.60, range: 1.5,
    note: 'Opens locked doors and locked people. Saves you kicking either.',
  },

  // ── gear ──
  {
    id: 'c4', item: 'c4', slot: 'gear',
    name: 'C4 Charge', weight: 1.0,
    damage: 420, noise: 1.00, ammo: 1, concealment: 0.80, range: 8,
    note: 'Breaching charge. Place it, walk away, trigger it when you want the room empty.',
  },
  {
    id: 'grenade', item: 'grenade', slot: 'gear',
    name: 'Frag Grenade', weight: 0.7,
    damage: 260, noise: 1.00, ammo: 1, concealment: 0.85, range: 5.5,
    note: 'Four second fuse. Ends the stealth run and most of the street.',
  },
  {
    id: 'firework', item: 'firework', slot: 'gear',
    name: 'Signal Firework', weight: 0.9,
    damage: 120, noise: 0.75, ammo: 1, concealment: 0.70, range: 3.5,
    note: 'Distraction. Light it somewhere else and every guard walks somewhere else.',
  },
  {
    id: 'landmine', item: 'landmine', slot: 'gear',
    name: 'Landmine', weight: 1.1,
    damage: 300, noise: 1.00, ammo: 1, concealment: 0.75, range: 5,
    note: 'A trap for the route you are not going to use on the way out.',
  },
  {
    id: 'fuel_can', item: 'fuel_can', slot: 'gear',
    name: 'Fuel Can', weight: 1.6,
    damage: 180, noise: 0.90, ammo: 1, concealment: 0.65, range: 6,
    note: 'Arson reads as an accident right up until the coroner disagrees.',
  },
  {
    id: 'dynamite', item: 'dynamite', slot: 'gear',
    name: 'Dynamite', weight: 0.8,
    damage: 340, noise: 1.00, ammo: 1, concealment: 0.72, range: 7,
    note: 'Three sticks, three second fuse, no second thoughts.',
  },
];

/** The playable kit, keyed by entry id, resolved against the real item catalogue. */
export const KIT = {};
for (const raw of RAW_KIT) {
  const item = ITEMS[raw.item];
  if (!item) {
    // The catalogue is frozen, so this only fires if an item key is ever renamed.
    console.warn('[loadout] no such item in the catalogue: ' + raw.item + ' (entry ' + raw.id + ')');
    continue;
  }
  KIT[raw.id] = {
    id: raw.id,
    itemKey: raw.item,
    slot: raw.slot,
    name: raw.name || item.name,
    icon: item.icon,
    desc: item.desc,
    note: raw.note,
    suppressed: !!raw.suppressed,
    weight: raw.weight,
    damage: raw.damage,
    noise: raw.noise,
    ammo: raw.ammo,
    reserve: raw.reserve ?? 0,
    concealment: raw.concealment,
    range: raw.range,
  };
}

export const KIT_KEYS = Object.keys(KIT);

/** Every entry that can go in a given slot. */
export function kitForSlot(slotId) {
  return KIT_KEYS.map((k) => KIT[k]).filter((e) => e.slot === slotId);
}

// ── loadout objects ──────────────────────────────────────────────────────────

/**
 * Build an immutable-ish loadout summary from a list of entry ids.
 * Silently drops unknown ids, over-capacity slots and anything past the weight limit,
 * so a hand-written `Mission.start(seed, ['sniper','knife'])` can never produce an
 * illegal kit.
 */
export function makeLoadout(ids, name) {
  const chosen = [];
  const perSlot = {};
  let weight = 0;
  for (const id of (Array.isArray(ids) ? ids : [])) {
    const e = KIT[id] || KIT[String(id)];
    if (!e) continue;
    if (chosen.indexOf(e) >= 0) continue;
    const used = perSlot[e.slot] || 0;
    if (used >= (SLOT_CAP[e.slot] || 0)) continue;
    if (weight + e.weight > LOADOUT_RULES.maxWeight + 1e-6) continue;
    perSlot[e.slot] = used + 1;
    weight += e.weight;
    chosen.push(e);
  }
  // slot order drives the 1..4 hotkeys the player module binds
  const order = { primary: 0, sidearm: 1, melee: 2, gear: 3 };
  chosen.sort((a, b) => (order[a.slot] - order[b.slot]));

  // Concealment is the whole silhouette — gear included, because it is on you.
  // `noiseFloor` is the loudest thing you can *shoot*: gear is deliberate, a weapon
  // is what you reach for when a guard turns around, so only weapons set the floor.
  const weapons = chosen.filter((e) => e.slot !== 'gear');
  const concealment = chosen.length ? Math.min(...chosen.map((e) => e.concealment)) : 1;
  const noiseFloor = weapons.length ? Math.max(...weapons.map((e) => e.noise)) : 0;
  const gearNoise = chosen.length - weapons.length ? Math.max(...chosen.filter((e) => e.slot === 'gear').map((e) => e.noise)) : 0;
  return {
    name: name || 'Custom',
    ids: chosen.map((e) => e.id),
    items: chosen,
    keys: chosen.map((e) => e.itemKey),
    weight: Math.round(weight * 10) / 10,
    maxWeight: LOADOUT_RULES.maxWeight,
    concealment,
    noiseFloor,
    gearNoise,
    silent: noiseFloor <= 0.35,
    profile: concealment >= 0.8 ? 'concealed' : concealment >= 0.4 ? 'bulky' : 'openly armed',
    /** Noise of a shot from an entry id (or item key). 1 when we do not recognise it. */
    noiseOf(idOrKey) {
      const e = KIT[idOrKey] || chosen.find((c) => c.itemKey === idOrKey);
      return e ? e.noise : 1;
    },
    has(id) { return chosen.some((e) => e.id === id || e.itemKey === id); },
  };
}

export const PRESETS = [
  { id: 'ghost', name: 'Ghost', ids: ['pistol_supp', 'knife', 'c4'], blurb: 'In quiet, out quiet.' },
  { id: 'marksman', name: 'Marksman', ids: ['sniper', 'pistol_supp', 'knife'], blurb: 'One roof, one round.' },
  { id: 'infiltrator', name: 'Infiltrator', ids: ['smg_supp', 'pistol_supp', 'crowbar', 'firework'], blurb: 'Doors and distractions.' },
  { id: 'loud', name: 'Loud', ids: ['shotgun', 'revolver', 'machete', 'grenade'], blurb: 'No plan survives you.' },
];

export function defaultLoadout() { return makeLoadout(PRESETS[0].ids, PRESETS[0].name); }

// ── the screen ───────────────────────────────────────────────────────────────

const PCT = (v) => Math.round(clamp(v, 0, 1) * 100);

function statBar(label, value, cls) {
  return h('div', { class: 'nf-stat' },
    h('span', { class: 'nf-stat-l', text: label }),
    h('span', { class: 'nf-stat-bar' }, h('i', { class: 'nf-stat-fill ' + (cls || ''), style: 'width:' + PCT(value) + '%' })),
  );
}

/**
 * Build the loadout screen.
 *   opts.initial   — loadout (or array of ids) to start from
 *   opts.onConfirm — (loadout) => void   "Insert"
 *   opts.onBack    — () => void          back to the briefing
 * Returns { el, getLoadout(), setLoadout(l), destroy() }.
 */
export function createLoadoutScreen(opts = {}) {
  const selected = new Map();          // slotId -> [entry]
  for (const s of LOADOUT_RULES.slots) selected.set(s.id, []);

  const slotsEl = h('div', { class: 'nf-slots' });
  const listEl = h('div', { class: 'nf-kit-list' });
  const detailEl = h('div', { class: 'nf-kit-detail' });
  const weightFill = h('i', { class: 'nf-weight-fill' });
  const weightTxt = h('b', { class: 'nf-weight-num', text: '0.0' });
  const profileTxt = h('span', { class: 'nf-profile', text: '—' });
  const presetsEl = h('div', { class: 'nf-presets' });
  const goBtn = h('button', { class: 'nf-btn nf-btn-go', text: 'Insert ▸', onclick: () => opts.onConfirm?.(current()) });

  let filter = LOADOUT_RULES.slots[0].id;
  let detailFor = null;

  function totalWeight() {
    let w = 0;
    for (const list of selected.values()) for (const e of list) w += e.weight;
    return w;
  }
  function allIds() {
    const out = [];
    for (const s of LOADOUT_RULES.slots) for (const e of selected.get(s.id)) out.push(e.id);
    return out;
  }
  function current() { return makeLoadout(allIds(), 'Custom'); }

  function isSelected(entry) { return selected.get(entry.slot).indexOf(entry) >= 0; }
  function wouldFit(entry) {
    const list = selected.get(entry.slot);
    const cap = SLOT_CAP[entry.slot];
    const replacing = list.length >= cap ? list[0].weight : 0;
    return totalWeight() - replacing + entry.weight <= LOADOUT_RULES.maxWeight + 1e-6;
  }

  function toggle(entry) {
    const list = selected.get(entry.slot);
    const at = list.indexOf(entry);
    if (at >= 0) { list.splice(at, 1); render(); return; }
    const cap = SLOT_CAP[entry.slot];
    // A full slot swaps its oldest occupant out — clicking never dead-ends.
    if (list.length >= cap) list.shift();
    if (totalWeight() + entry.weight > LOADOUT_RULES.maxWeight + 1e-6) {
      // drop gear until it fits; if it still does not, refuse
      const gear = selected.get('gear');
      while (gear.length && totalWeight() + entry.weight > LOADOUT_RULES.maxWeight + 1e-6) gear.pop();
      if (totalWeight() + entry.weight > LOADOUT_RULES.maxWeight + 1e-6) { flashWeight(); return; }
    }
    list.push(entry);
    render();
  }

  let flashT = null;
  function flashWeight() {
    const bar = weightFill.parentNode;
    if (!bar) return;
    bar.classList.add('over');
    if (flashT) clearTimeout(flashT);
    flashT = setTimeout(() => bar.classList.remove('over'), 420);
  }

  function applyIds(ids) {
    for (const s of LOADOUT_RULES.slots) selected.set(s.id, []);
    const l = makeLoadout(ids);
    for (const e of l.items) selected.get(e.slot).push(e);
    render();
  }

  // ── rendering ──
  function renderSlots() {
    slotsEl.textContent = '';
    for (const s of LOADOUT_RULES.slots) {
      const list = selected.get(s.id);
      const row = h('div', { class: 'nf-slot' + (filter === s.id ? ' on' : ''), onclick: () => { filter = s.id; render(); } },
        h('div', { class: 'nf-slot-head' },
          h('span', { class: 'nf-slot-name', text: s.name }),
          h('span', { class: 'nf-slot-cap', text: list.length + '/' + s.capacity }),
        ),
        h('div', { class: 'nf-slot-body' },
          list.length
            ? list.map((e) => h('div', {
              class: 'nf-slot-item', title: 'Remove ' + e.name,
              onclick: (ev) => { ev.stopPropagation(); toggle(e); },
            },
              h('span', { class: 'nf-slot-icon', text: e.icon }),
              h('span', { class: 'nf-slot-label', text: e.name }),
              h('span', { class: 'nf-slot-w', text: e.weight.toFixed(1) }),
            ))
            : h('div', { class: 'nf-slot-empty', text: s.hint }),
        ),
      );
      slotsEl.appendChild(row);
    }
  }

  function renderList() {
    listEl.textContent = '';
    for (const entry of kitForSlot(filter)) {
      const on = isSelected(entry);
      const fits = on || wouldFit(entry);
      const card = h('button', {
        class: 'nf-kit' + (on ? ' on' : '') + (fits ? '' : ' heavy'),
        onclick: () => toggle(entry),
        onmouseenter: () => { detailFor = entry; renderDetail(); },
        onfocus: () => { detailFor = entry; renderDetail(); },
      },
        h('span', { class: 'nf-kit-icon', text: entry.icon }),
        h('span', { class: 'nf-kit-body' },
          h('span', { class: 'nf-kit-name', text: entry.name }),
          h('span', { class: 'nf-kit-tags' },
            h('em', { class: 'nf-tag ' + (entry.noise <= 0.35 ? 'quiet' : entry.noise >= 0.8 ? 'loud' : 'mid'), text: entry.noise <= 0.15 ? 'silent' : entry.noise <= 0.35 ? 'quiet' : entry.noise >= 0.8 ? 'loud' : 'sharp' }),
            entry.suppressed ? h('em', { class: 'nf-tag supp', text: 'suppressed' }) : null,
            h('em', { class: 'nf-tag', text: entry.weight.toFixed(1) + ' kg' }),
          ),
        ),
        h('span', { class: 'nf-kit-dmg', text: entry.ammo ? entry.ammo + '×' + entry.damage : String(entry.damage) }),
      );
      listEl.appendChild(card);
    }
  }

  function renderDetail() {
    const e = detailFor || selected.get(filter)[0] || kitForSlot(filter)[0];
    detailEl.textContent = '';
    if (!e) return;
    detailEl.appendChild(h('div', { class: 'nf-detail-head' },
      h('span', { class: 'nf-detail-icon', text: e.icon }),
      h('span', { class: 'nf-detail-name', text: e.name }),
      h('span', { class: 'nf-detail-slot', text: e.slot }),
    ));
    detailEl.appendChild(h('p', { class: 'nf-detail-note', text: e.note }));
    detailEl.appendChild(h('div', { class: 'nf-stats' },
      statBar('Damage', clamp(e.damage / 200, 0.04, 1), 'dmg'),
      statBar('Noise', e.noise, e.noise <= 0.35 ? 'quiet' : e.noise >= 0.8 ? 'loud' : 'mid'),
      statBar('Concealment', e.concealment, 'conceal'),
      statBar('Range', clamp(e.range / 120, 0.03, 1), 'range'),
    ));
    detailEl.appendChild(h('div', { class: 'nf-detail-rows' },
      h('span', {}, 'Ammo ', h('b', { text: e.ammo == null ? '—' : e.ammo + (e.reserve ? ' +' + e.reserve : '') })),
      h('span', {}, 'Weight ', h('b', { text: e.weight.toFixed(1) + ' kg' })),
      h('span', {}, 'Spawns ', h('b', { text: e.itemKey })),
    ));
  }

  function renderWeight() {
    const w = totalWeight();
    const frac = w / LOADOUT_RULES.maxWeight;
    weightFill.setAttribute('style', 'width:' + PCT(frac) + '%');
    weightFill.className = 'nf-weight-fill' + (frac > 0.85 ? ' hot' : '');
    weightTxt.textContent = w.toFixed(1);
    const l = current();
    profileTxt.textContent = l.profile.toUpperCase();
    profileTxt.className = 'nf-profile ' + (l.concealment >= 0.8 ? 'good' : l.concealment >= 0.4 ? 'warn' : 'bad');
    goBtn.disabled = l.items.length === 0;
  }

  function renderPresets() {
    presetsEl.textContent = '';
    presetsEl.appendChild(h('span', { class: 'nf-presets-l', text: 'Presets' }));
    for (const p of PRESETS) {
      presetsEl.appendChild(h('button', {
        class: 'nf-preset', title: p.blurb, onclick: () => applyIds(p.ids),
      }, h('b', { text: p.name }), h('em', { text: p.blurb })));
    }
  }

  function render() { renderSlots(); renderList(); renderDetail(); renderWeight(); }

  const el = h('div', { class: 'nf-screen nf-loadout' },
    h('div', { class: 'nf-scan' }),
    h('header', { class: 'nf-head' },
      h('span', { class: 'nf-head-mark', text: 'NIGHTFALL' }),
      h('span', { class: 'nf-head-title', text: 'Loadout' }),
      h('span', { class: 'nf-head-sub', text: 'Five slots · ' + LOADOUT_RULES.maxWeight.toFixed(1) + ' kg' }),
    ),
    h('div', { class: 'nf-loadout-grid' },
      h('section', { class: 'nf-card nf-col-slots' },
        h('h3', { class: 'nf-card-title', text: 'Carrying' }),
        slotsEl,
        h('div', { class: 'nf-weight' },
          h('span', { class: 'nf-weight-l', text: 'Weight' }),
          h('span', { class: 'nf-weight-bar' }, weightFill),
          h('span', { class: 'nf-weight-v' }, weightTxt, h('em', { text: '/' + LOADOUT_RULES.maxWeight.toFixed(1) + ' kg' })),
        ),
        h('div', { class: 'nf-silhouette' },
          h('span', { class: 'nf-sil-l', text: 'Silhouette' }), profileTxt,
        ),
        presetsEl,
      ),
      h('section', { class: 'nf-card nf-col-list' },
        h('h3', { class: 'nf-card-title', text: 'Armoury' }),
        listEl,
      ),
      h('section', { class: 'nf-card nf-col-detail' }, detailEl),
    ),
    h('footer', { class: 'nf-foot' },
      h('button', { class: 'nf-btn', text: '◂ Briefing', onclick: () => opts.onBack?.() }),
      h('span', { class: 'nf-foot-note', text: 'Loud weapons trade the whole district for stopping power.' }),
      goBtn,
    ),
  );

  renderPresets();
  applyIds(opts.initial && opts.initial.ids ? opts.initial.ids : (Array.isArray(opts.initial) ? opts.initial : PRESETS[0].ids));

  return {
    el,
    getLoadout: current,
    setLoadout(l) { applyIds(l && l.ids ? l.ids : l); },
    destroy() { if (flashT) clearTimeout(flashT); el.remove?.(); },
  };
}

// ── compatibility re-export ──────────────────────────────────────────────────
// `src/mission-main.js` imports `initMissionUI` from here. The implementation lives
// in mission.js, which owns the state machine those screens render — this keeps the
// integrator's import working without it having to care which file it came from.
export { initMissionUI, disposeMissionUI, missionUIRoot } from './mission.js';

export default { KIT, KIT_KEYS, PRESETS, LOADOUT_RULES, makeLoadout, defaultLoadout, createLoadoutScreen };
