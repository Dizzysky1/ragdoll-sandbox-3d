// Physical material definitions. Drives both physics response and appearance.
//
//  density      kg/m^3-ish (rapier density, tuned for game feel not realism)
//  friction     0..2
//  restitution  0..1 bounciness
//  hardness     0..1 — resistance to blunt damage
//  toughness    health per litre of volume (health = toughness * volume * 1000)
//  brittle      shatters into shards instead of denting
//  flammable    0..1 chance/sec to ignite when hot; 0 = won't burn
//  burnRate     health lost per second while burning
//  conductive   carries electricity
//  gore         bleeds when damaged
//  hitSound     key into audio.js

export const MATERIALS = {
  flesh: {
    name: 'Flesh', color: 0xd9a08a, roughness: 0.75, metalness: 0.0,
    density: 1.05, friction: 0.9, restitution: 0.05,
    hardness: 0.1, toughness: 55, brittle: false,
    flammable: 0.5, burnRate: 6, conductive: true, gore: true,
    hitSound: 'flesh',
  },
  bone: {
    name: 'Bone', color: 0xefe6cf, roughness: 0.55, metalness: 0.0,
    density: 1.6, friction: 0.6, restitution: 0.15,
    hardness: 0.45, toughness: 140, brittle: true,
    flammable: 0.1, burnRate: 2, conductive: false, gore: true,
    hitSound: 'bone',
  },
  wood: {
    name: 'Wood', color: 0x9c6b3f, roughness: 0.85, metalness: 0.0,
    density: 0.6, friction: 0.7, restitution: 0.2,
    hardness: 0.35, toughness: 90, brittle: false,
    flammable: 0.9, burnRate: 8, conductive: false, gore: false,
    hitSound: 'wood',
  },
  metal: {
    name: 'Steel', color: 0x8d949c, roughness: 0.35, metalness: 0.95,
    density: 7.8, friction: 0.4, restitution: 0.3,
    hardness: 0.9, toughness: 600, brittle: false,
    flammable: 0, burnRate: 0, conductive: true, gore: false,
    hitSound: 'metal',
  },
  aluminium: {
    name: 'Aluminium', color: 0xc3cad2, roughness: 0.25, metalness: 0.9,
    density: 2.7, friction: 0.4, restitution: 0.35,
    hardness: 0.7, toughness: 300, brittle: false,
    flammable: 0, burnRate: 0, conductive: true, gore: false,
    hitSound: 'metal',
  },
  glass: {
    name: 'Glass', color: 0xbfe3ea, roughness: 0.05, metalness: 0.0,
    opacity: 0.35, transparent: true,
    density: 2.5, friction: 0.25, restitution: 0.15,
    hardness: 0.5, toughness: 45, brittle: true,
    flammable: 0, burnRate: 0, conductive: false, gore: false,
    hitSound: 'glass',
  },
  plastic: {
    name: 'Plastic', color: 0xe0554e, roughness: 0.5, metalness: 0.0,
    density: 0.95, friction: 0.5, restitution: 0.35,
    hardness: 0.3, toughness: 70, brittle: false,
    flammable: 0.7, burnRate: 5, conductive: false, gore: false,
    hitSound: 'plastic',
  },
  rubber: {
    name: 'Rubber', color: 0x2b2b30, roughness: 0.95, metalness: 0.0,
    density: 1.2, friction: 1.5, restitution: 0.85,
    hardness: 0.25, toughness: 120, brittle: false,
    flammable: 0.5, burnRate: 4, conductive: false, gore: false,
    hitSound: 'rubber',
  },
  concrete: {
    name: 'Concrete', color: 0x8a8a86, roughness: 0.95, metalness: 0.0,
    density: 2.4, friction: 0.9, restitution: 0.1,
    hardness: 0.8, toughness: 400, brittle: true,
    flammable: 0, burnRate: 0, conductive: false, gore: false,
    hitSound: 'stone',
  },
  ice: {
    name: 'Ice', color: 0xa8dcf0, roughness: 0.1, metalness: 0.0,
    opacity: 0.55, transparent: true,
    density: 0.92, friction: 0.05, restitution: 0.2,
    hardness: 0.3, toughness: 40, brittle: true,
    flammable: 0, burnRate: 0, conductive: false, gore: false,
    hitSound: 'glass',
  },
  cloth: {
    name: 'Cloth', color: 0x4a6fa5, roughness: 1.0, metalness: 0.0,
    density: 0.3, friction: 1.0, restitution: 0.05,
    hardness: 0.05, toughness: 30, brittle: false,
    flammable: 1.0, burnRate: 12, conductive: false, gore: false,
    hitSound: 'cloth',
  },
  gold: {
    name: 'Gold', color: 0xd8b24a, roughness: 0.2, metalness: 1.0,
    density: 19.3, friction: 0.4, restitution: 0.2,
    hardness: 0.6, toughness: 350, brittle: false,
    flammable: 0, burnRate: 0, conductive: true, gore: false,
    hitSound: 'metal',
  },
  explosive: {
    name: 'Explosive', color: 0xb03020, roughness: 0.8, metalness: 0.0,
    density: 1.6, friction: 0.7, restitution: 0.1,
    hardness: 0.2, toughness: 60, brittle: false,
    flammable: 1.0, burnRate: 20, conductive: false, gore: false,
    hitSound: 'plastic',
  },
  fuel: {
    name: 'Fuel', color: 0xc8a23a, roughness: 0.3, metalness: 0.1,
    density: 0.85, friction: 0.4, restitution: 0.15,
    hardness: 0.2, toughness: 50, brittle: false,
    flammable: 1.0, burnRate: 25, conductive: false, gore: false,
    hitSound: 'metal',
  },
};

export function mat(key) {
  return MATERIALS[key] || MATERIALS.plastic;
}

export const MATERIAL_KEYS = Object.keys(MATERIALS);
