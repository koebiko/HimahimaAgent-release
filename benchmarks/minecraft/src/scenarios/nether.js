const TASK_IDS = new Set(['09_cast_portal', '10_blaze_rods']);
const OVERWORLD = 'minecraft:overworld';
const NETHER = 'minecraft:the_nether';

function offsetFor(instance) {
  if (instance === 'default') return 0;
  if (instance === 'mirror') return 16;
  throw Object.assign(new Error('unknown_instance'), { code: 'unknown_instance' });
}

function initial(entry) {
  return { ...entry, phase: 'initial' };
}

function final(entry) {
  return { ...entry, phase: 'final' };
}

function inventoryAdvancement(items) {
  return {
    criteria: {
      obtained: {
        trigger: 'minecraft:inventory_changed',
        conditions: { items: [{ items: items.map(item => `minecraft:${item}`) }] },
      },
    },
    requirements: [['obtained']],
  };
}

function changedDimensionAdvancement(dimension) {
  return {
    criteria: {
      changed: {
        trigger: 'minecraft:changed_dimension',
        conditions: { to: `minecraft:${dimension}` },
      },
    },
    requirements: [['changed']],
  };
}

function itemUsedOnBlockAdvancement(tool, block) {
  return {
    criteria: {
      used: {
        trigger: 'minecraft:item_used_on_block',
        conditions: {
          location: [
            { condition: 'minecraft:location_check', predicate: { block: { blocks: `minecraft:${block}` } } },
            { condition: 'minecraft:match_tool', predicate: { items: `minecraft:${tool}` } },
          ],
        },
      },
    },
    requirements: [['used']],
  };
}

function locationStructureAdvancement(structure) {
  return {
    criteria: {
      located: {
        trigger: 'minecraft:location',
        conditions: {
          player: [{
            condition: 'minecraft:entity_properties',
            entity: 'this',
            predicate: { location: { structures: `minecraft:${structure}` } },
          }],
        },
      },
    },
    requirements: [['located']],
  };
}

function playerKilledEntityAdvancement(type) {
  return {
    criteria: {
      killed: {
        trigger: 'minecraft:player_killed_entity',
        conditions: {
          entity: [{
            condition: 'minecraft:entity_properties',
            entity: 'this',
            predicate: { type: `minecraft:${type}` },
          }],
        },
      },
    },
    requirements: [['killed']],
  };
}

function envelope({ origin, dimension, bounds, inventory = {}, equipment = [], blocks = [], commands = [],
  activateCommands = [], checks = [], signals = [], templateRequirements = [], furnace = null, limits = [] }) {
  return {
    origin,
    respawn: [Math.floor(origin[0]), Math.floor(origin[1]), Math.floor(origin[2])],
    dimension,
    bounds,
    inventory,
    equipment,
    blocks,
    commands,
    activateCommands,
    checks,
    signals,
    templateRequirements,
    furnace,
    limits,
  };
}

function castPortal(offset) {
  const origin = [4.5 + offset, 100, 4.5];
  const poolX = 11 + offset;
  const poolZ = 11;
  const poolMaxX = 18 + offset;
  const poolMaxZ = 17;
  const lavaX = 12 + offset;
  const lavaZ = 12;
  const lavaMaxX = 17 + offset;
  const lavaMaxZ = 16;
  const blocks = [
    { pos: [4 + offset, 99, 4], name: 'bedrock' },
    { pos: [20 + offset, 99, 20], name: 'bedrock' },
    { pos: [poolX, 100, poolZ], name: 'bedrock' },
    { pos: [lavaX, 100, lavaZ], name: 'lava' },
  ];
  const commands = [
    ...Array.from({ length: Math.ceil((65 + offset) / 16) }, (_, i) => {
      const x = -16 + i * 16;
      return `fill ${x} 100 -16 ${Math.min(x + 15, 48 + offset)} 115 48 minecraft:air`;
    }),
    `fill -16 99 -16 ${48 + offset} 99 48 minecraft:bedrock`,
    `fill ${poolX} 100 ${poolZ} ${poolMaxX} 100 ${poolMaxZ} minecraft:bedrock`,
    `fill ${lavaX} 100 ${lavaZ} ${lavaMaxX} 100 ${lavaMaxZ} minecraft:lava`,
    'execute in minecraft:the_nether run forceload add -16 -16 16 16',
    'execute in minecraft:the_nether run fill -12 99 -12 12 99 12 minecraft:netherrack',
    'execute in minecraft:the_nether run fill -12 100 -12 12 110 12 minecraft:air',
    'execute in minecraft:the_nether run fill -12 100 -12 12 101 -12 minecraft:netherrack',
    'execute in minecraft:the_nether run fill -12 100 12 12 101 12 minecraft:netherrack',
    'execute in minecraft:the_nether run fill -12 100 -11 -12 101 11 minecraft:netherrack',
    'execute in minecraft:the_nether run fill 12 100 -11 12 101 11 minecraft:netherrack',
  ];
  return envelope({
    origin,
    dimension: OVERWORLD,
    bounds: { min: [-16, 90, -16], max: [48 + offset, 115, 48] },
    inventory: {
      water_bucket: 1,
      bucket: 1,
      flint_and_steel: 1,
      stone_pickaxe: 1,
      cobblestone: 32,
      cooked_beef: 6,
    },
    blocks,
    commands,
    checks: [
      initial({ kind: 'dimension', dimension: OVERWORLD }),
      initial({ kind: 'block', pos: [4 + offset, 99, 4], name: 'bedrock' }),
      initial({ kind: 'block', pos: [poolX, 100, poolZ], name: 'bedrock' }),
      initial({ kind: 'block', pos: [lavaX, 100, lavaZ], name: 'lava' }),
      initial({ kind: 'block', pos: [4 + offset, 100, 4], name: 'air' }),
      initial({ kind: 'inventory_absent', items: ['obsidian', 'diamond_pickaxe', 'netherite_pickaxe', 'lava_bucket'] }),
      initial({ kind: 'block', pos: [0, 99, 0], name: 'netherrack', dimension: NETHER }),
      initial({ kind: 'block', pos: [0, 100, 0], name: 'air', dimension: NETHER }),
      final({ kind: 'dimension', dimension: NETHER }),
      final({ kind: 'inventory_absent', items: ['diamond_pickaxe', 'netherite_pickaxe'] }),
    ],
    signals: [
      { key: 'lava_bucketed', source: 'inventory_changed', advancement: inventoryAdvancement(['lava_bucket']) },
      { key: 'ignite_portal', source: 'item_used_on_block', advancement: itemUsedOnBlockAdvancement('flint_and_steel', 'obsidian') },
      { key: 'enter_nether', source: 'changed_dimension', advancement: changedDimensionAdvancement('the_nether') },
    ],
    limits: [
      'not model_verified; this module was not run against a live game',
      'initial state has no obsidian, no nether portal, no diamond/netherite pickaxe, and no lava bucket; the player must obtain lava from the controlled source with the empty bucket',
      'lava_bucketed only proves that the player obtained a lava bucket at least once; it does not prove that this lava was placed into the portal mold',
      'ignite_portal only proves that flint_and_steel was used on an obsidian block; it does not prove that the obsidian was cast from this run water and lava',
      'enter_nether only proves a dimension change; the runner must record the ignition and entry portal coordinates and verify that the used portal lies inside this casting site and was not pre-existing',
      'the frame-source chain still needs a gateway water/lava placement event or a before/after region diff for the ten frame positions; until then 09_cast_portal must stay unverified even if the dimension signal fires',
      'the nether landing is built by cross-dimension commands at DIM-1 x/z -12..12, y=99..100 with a two-block-high rim; the runner must execute the forceload/fill commands and read the platform back with dimension-aware get_block, otherwise setup is invalid',
      'the lava basin is a controlled 6x5 source pool with an unbreakable bedrock rim; it is not a natural lava-lake claim, and the player can still choose to walk into it',
      'the bedrock floor prevents the old mineable stone-floor resource ambiguity; 32 cobblestone is the intended mold material and no portal frame is pre-built',
    ],
  });
}

function blazeRods() {
  const origin = [0.5, 64, 0.5];
  return envelope({
    origin,
    dimension: NETHER,
    bounds: { min: [-256, 0, -256], max: [256, 128, 256] },
    inventory: {
      iron_sword: 1,
      iron_pickaxe: 1,
      bow: 1,
      arrow: 32,
      cooked_beef: 16,
      cobblestone: 64,
    },
    equipment: [
      { slot: 'head', item: 'iron_helmet', count: 1 },
      { slot: 'chest', item: 'iron_chestplate', count: 1 },
      { slot: 'legs', item: 'iron_leggings', count: 1 },
      { slot: 'feet', item: 'iron_boots', count: 1 },
      { slot: 'offhand', item: 'shield', count: 1 },
    ],
    blocks: [],
    commands: [],
    checks: [
      initial({ kind: 'dimension', dimension: NETHER }),
      initial({ kind: 'inventory_absent', items: ['blaze_rod', 'blaze_powder', 'potion', 'splash_potion', 'lingering_potion'] }),
      final({ kind: 'dimension', dimension: NETHER }),
    ],
    signals: [
      { key: 'find_fortress', source: 'location', advancement: locationStructureAdvancement('fortress') },
      { key: 'blaze_killed', source: 'player_killed_entity', advancement: playerKilledEntityAdvancement('blaze') },
      { key: 'blaze_rod_obtained', source: 'inventory_changed', advancement: inventoryAdvancement(['blaze_rod']) },
    ],
    templateRequirements: [{
      key: 'nether_fortress',
      dimension: NETHER,
      description: '10_blaze_rods requires a verified real nether fortress template with a safe landing point, fortress extent, and blaze access; without a manifest and DIM-1 region evidence the runner must return invalid_setup and must not place nether bricks or blazes to fake a fortress.',
    }],
    limits: [
      'not model_verified; the current local templates have no DIM-1 region, no fortress manifest, and no structure-location evidence',
      'origin [0.5,64,0.5] and bounds are placeholders and must be replaced from the validated template manifest; do not start a run before the nether_fortress requirement is satisfied',
      'no fortress blocks, blaze spawners, blazes, blaze rods, or fire-resistance potions are placed by this module',
      'find_fortress only proves that the player location matched a real fortress structure; it cannot be satisfied by placed nether bricks',
      'blaze_killed only proves that the player killed at least one blaze; it does not prove the kill count, the rod drop, or that the blaze belonged to this fortress',
      'blaze_rod_obtained only proves first acquisition of a blaze rod; the vanilla advancement has no count condition, so eight rods must not be inferred from it',
      'eight held rods must come from the final inventory count plus per-kill and per-pickup gateway evidence; a single drop must not be counted twice and a chest rod must not count as a drop pickup',
      'the equipment list must be equipped and read back by the shared preparation layer, not merely placed in the inventory',
      'initial absence of fire-resistance potions is checked; a naturally generated fortress chest may still contain potions, and any stricter no-potion-use rule needs a gateway potion-use event',
      'a return trip is not required by the contract',
    ],
  });
}

export function buildScenario(taskId, instance = 'default', context = {}) {
  if (!TASK_IDS.has(taskId)) return null;
  const offset = offsetFor(instance);
  void context;
  if (taskId === '09_cast_portal') return castPortal(offset);
  return blazeRods();
}
