// src/items/index.js
// The spawnable catalogue. Aggregates every item module into one registry.
import { Game } from '../game.js';
import { PROPS } from './props.js';
import { MELEE, GUNS, EXPLOSIVES } from './weapons.js';
import { MACHINES } from './machines.js';
import { NATURE } from './nature.js';
import { VEHICLES } from './vehicles.js';

export const CATEGORIES = [
  { id: 'building', name: 'Building', icon: '🧱' },
  { id: 'melee', name: 'Melee', icon: '🔪' },
  { id: 'guns', name: 'Guns', icon: '🔫' },
  { id: 'explosives', name: 'Explosives', icon: '💣' },
  { id: 'machines', name: 'Machines', icon: '⚙️' },
  { id: 'nature', name: 'Nature', icon: '🌲' },
  { id: 'vehicles', name: 'Vehicles', icon: '🚗' },
  { id: 'people', name: 'People', icon: '🧍' },
];

const CATEGORY_IDS = new Set(CATEGORIES.map((c) => c.id));

// ── people (ragdolls live in ragdoll.js — we only ask Game for them) ──────────
function humanSpawner(label, opts) {
  return (position, extra = {}) => {
    const fn = Game.spawnHuman;
    if (typeof fn !== 'function') {
      console.warn('[items] Game.spawnHuman is not wired up yet — cannot spawn ' + label);
      Game.ui?.toast?.('Ragdolls are still loading…');
      return null;
    }
    return fn(position, { name: label, ...opts, ...extra }) || null;
  };
}

const PEOPLE = {
  human: {
    name: 'Human', category: 'people', icon: '🧍',
    desc: 'A standard ragdoll with normal muscle strength.',
    spawn: humanSpawner('Human', { muscleStrength: 1 }),
  },
  human_strong: {
    name: 'Strongman', category: 'people', icon: '💪',
    desc: 'A ragdoll with very stiff, powerful muscles.',
    spawn: humanSpawner('Strongman', { muscleStrength: 3, tint: 0xe0b090 }),
  },
  human_limp: {
    name: 'Limp Body', category: 'people', icon: '🫠',
    desc: 'Completely slack — no muscle tone at all.',
    spawn: humanSpawner('Limp Body', { muscleStrength: 0, tint: 0xc99a86 }),
  },
  crash_dummy: {
    name: 'Crash Dummy', category: 'people', icon: '🚸',
    desc: 'A tough yellow-and-black test dummy.',
    spawn: humanSpawner('Crash Dummy', { muscleStrength: 1.5, tint: 0xf2c318, health: 260, dummy: true }),
  },
};

// ── registry ─────────────────────────────────────────────────────────────────

export const ITEMS = {};

function register(map) {
  for (const key of Object.keys(map)) {
    const def = map[key];
    if (ITEMS[key]) { console.warn('[items] duplicate item key: ' + key); continue; }
    if (typeof def.spawn !== 'function') { console.warn('[items] item has no spawn(): ' + key); continue; }
    if (!CATEGORY_IDS.has(def.category)) { console.warn('[items] unknown category on ' + key + ': ' + def.category); }
    ITEMS[key] = {
      key,
      name: def.name || key,
      category: def.category,
      icon: def.icon || '❔',
      desc: def.desc || '',
      spawn: def.spawn,
    };
  }
}

register(PROPS);
register(MELEE);
register(GUNS);
register(EXPLOSIVES);
register(MACHINES);
register(NATURE);
register(VEHICLES);
register(PEOPLE);

export const ITEM_KEYS = Object.keys(ITEMS);

/** Spawn an item by key. Returns Entity | Entity[] | null. */
export function spawnItem(key, position, opts = {}) {
  const item = ITEMS[key];
  if (!item) { console.warn('[items] unknown item key: ' + key); return null; }
  const pos = position || { x: 0, y: 3, z: 0 };
  let result;
  try {
    result = item.spawn(pos, opts || {});
  } catch (err) {
    console.error('[items] failed to spawn ' + key, err);
    return null;
  }
  const list = Array.isArray(result) ? result : (result ? [result] : []);
  for (const e of list) {
    if (e && typeof e === 'object' && 'id' in e && !e.spawnKey) e.spawnKey = key;
  }
  Game.audio?.play?.('spawn');
  return result;
}

/** All items belonging to a category id. */
export function itemsInCategory(categoryId) {
  return ITEM_KEYS.map((k) => ITEMS[k]).filter((i) => i.category === categoryId);
}

/** Simple name/key search for the palette's search box. */
export function searchItems(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return ITEM_KEYS.map((k) => ITEMS[k]);
  return ITEM_KEYS.map((k) => ITEMS[k]).filter((i) =>
    i.key.includes(q) || i.name.toLowerCase().includes(q) || i.desc.toLowerCase().includes(q));
}

export default { CATEGORIES, ITEMS, spawnItem, itemsInCategory, searchItems };
