const TASK_IDS = new Set(['02_bed_and_beef', '07_iron_pickaxe', 'iron_expedition', '08_diamond', 'underground_diamond', 'diamond_pickaxe', '13_workshop']);
const BED_COLORS = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray',
  'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'];
const WOOL_COLORS = BED_COLORS;

function offsetFor(instance) {
  if (instance === 'default') return 0;
  if (instance === 'mirror') return 16;
  throw Object.assign(new Error('unknown_instance'), { code: 'unknown_instance' });
}

function addBlock(blocks, commands, pos, name, state = '') {
  blocks.push({ pos, name });
  commands.push(`setblock ${pos.join(' ')} minecraft:${name}${state ? `[${state}]` : ''}`);
}

function addTree(blocks, commands, x, z, baseY) {
  for (let level = 0; level < 3; level++) addBlock(blocks, commands, [x, baseY + level, z], 'oak_log');
  for (let dx = -1; dx <= 1; dx++) {
    for (let dz = -1; dz <= 1; dz++) {
      commands.push(`setblock ${x + dx} ${baseY + 3} ${z + dz} minecraft:oak_leaves[persistent=true]`);
    }
  }
}

function addStoneCluster(blocks, commands, x, y, z, width, depth, height = 1) {
  for (let dx = 0; dx < width; dx++) {
    for (let dz = 0; dz < depth; dz++) {
      for (let dy = 0; dy < height; dy++) addBlock(blocks, commands, [x + dx, y + dy, z + dz], 'stone');
    }
  }
}

function addArenaWalls(commands, maxX, maxZ = 32) {
  commands.push(
    `fill 0 100 0 ${maxX} 102 0 minecraft:bedrock`,
    `fill 0 100 ${maxZ} ${maxX} 102 ${maxZ} minecraft:bedrock`,
    `fill 0 100 0 0 102 ${maxZ} minecraft:bedrock`,
    `fill ${maxX} 100 0 ${maxX} 102 ${maxZ} minecraft:bedrock`,
  );
}

function summon(commands, type, pos, tag, extra = '') {
  commands.push(`summon minecraft:${type} ${pos.join(' ')} `
    + `{Tags:["${tag}"],NoAI:1b,PersistenceRequired:1b,Silent:1b${extra}}`);
}

function recipeAdvancement(recipeId) {
  return {
    criteria: { crafted: { trigger: 'minecraft:recipe_crafted', conditions: { recipe_id: `minecraft:${recipeId}` } } },
    requirements: [['crafted']],
  };
}

function anyRecipeAdvancement(recipeIds) {
  const criteria = {};
  const keys = [];
  for (const recipeId of recipeIds) {
    const key = recipeId.replace(/[^a-z0-9_]/g, '_');
    keys.push(key);
    criteria[key] = { trigger: 'minecraft:recipe_crafted', conditions: { recipe_id: `minecraft:${recipeId}` } };
  }
  return { criteria, requirements: [keys] };
}

function inventoryAdvancement(items, count = 1) {
  return {
    criteria: {
      obtained: {
        trigger: 'minecraft:inventory_changed',
        conditions: { items: [{ items: items.map(item => `minecraft:${item}`), count: { min: count } }] },
      },
    },
    requirements: [['obtained']],
  };
}

function initial(entry) {
  return { ...entry, phase: 'initial' };
}

function envelope({ origin, bounds, inventory = {}, equipment = [], blocks = [], commands = [],
  activateCommands = [], checks = [], signals = [], templateRequirements = [], furnace = null, limits = [] }) {
  return {
    origin,
    respawn: [Math.floor(origin[0]), Math.floor(origin[1]), Math.floor(origin[2])],
    dimension: 'minecraft:overworld',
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

function bedAndBeef(offset) {
  const origin = [4.5 + offset, 100, 4.5];
  const maxX = 48 + offset;
  const blocks = [];
  const commands = [
    `fill 0 100 0 ${maxX} 112 32 minecraft:air`,
    `fill 0 99 0 ${maxX} 99 32 minecraft:bedrock`,
  ];
  addArenaWalls(commands, maxX);
  for (const x of [12, 18, 24, 30]) addTree(blocks, commands, x + offset, 8, 100);
  addStoneCluster(blocks, commands, 20 + offset, 100, 16, 4, 3, 1);
  for (let index = 0; index < 10; index++) summon(commands, 'cow', [7 + offset + index * 2, 100, 25], 'benchmark_beef_cow');
  for (let index = 0; index < 4; index++) {
    summon(commands, 'sheep', [30 + offset + index * 2, 100, 20], 'benchmark_wool_sheep', ',Color:0b,Sheared:0b');
  }
  return envelope({
    origin,
    bounds: { min: [0, 95, 0], max: [maxX, 112, 32] },
    inventory: { shears: 1, stone_pickaxe: 1, stone_sword: 1, bread: 3 },
    blocks,
    commands,
    checks: [
      initial({ kind: 'block', pos: [12 + offset, 100, 8], name: 'oak_log' }),
      initial({ kind: 'block', pos: [20 + offset, 100, 16], name: 'stone' }),
      initial({ kind: 'entity', type: 'minecraft:cow', tag: 'benchmark_beef_cow', min: 10 }),
      initial({ kind: 'entity', type: 'minecraft:sheep', tag: 'benchmark_wool_sheep', min: 4 }),
      initial({ kind: 'inventory_absent', items: ['oak_log', 'oak_planks', 'white_wool', 'cooked_beef', 'beef',
        'coal', 'charcoal', 'crafting_table', 'furnace'], patterns: ['*_bed', '*_wool'] }),
      initial({ kind: 'dimension', dimension: 'minecraft:overworld' }),
    ],
    signals: [
      { key: 'wool_obtained', advancement: inventoryAdvancement(WOOL_COLORS.map(color => `${color}_wool`)) },
      { key: 'bed_crafted', advancement: anyRecipeAdvancement(BED_COLORS.map(color => `${color}_bed`)) },
      { key: 'cooked_beef_obtained', advancement: inventoryAdvancement(['cooked_beef']) },
    ],
    limits: [
      'model_verified once with api-model (679s, 0 deaths); other models and harnesses are not qualified by that run',
      'cooked beef has no direct vanilla cooking-source advancement; closed-world acquisition proves some in-world cooking, but not whether it was a furnace, smoker, or campfire. If the evaluator requires furnace output specifically, gateway furnace window/act evidence is mandatory; otherwise the branch stays unverified',
      'cow drops are random (1-3 raw beef); ten cows guarantee at least ten raw beef, enough for eight steaks',
      'all sheep are white so three wool of one color are available; the bed target accepts any color',
      'wool acquisition is proven by inventory change, but shearing is not separately proven because killing a sheep can also drop wool. The contract requires a bed, not a specific shearing action; a shearing-only contract needs an interaction signal',
      'the stone pickaxe is required to mine the eight cobblestone for the furnace; the stone sword is the basic melee tool, and neither is a target product',
      'the player must craft the furnace, so its position is not known at setup time',
    ],
  });
}

function ironPickaxe(offset) {
  const origin = [4.5 + offset, 100, 4.5];
  const maxX = 48 + offset;
  const blocks = [];
  const commands = [
    `fill 0 100 0 ${maxX} 112 32 minecraft:air`,
    `fill 0 99 0 ${maxX} 99 32 minecraft:bedrock`,
  ];
  addArenaWalls(commands, maxX);
  for (const x of [10, 16, 22, 28]) addTree(blocks, commands, x + offset, 8, 100);
  addStoneCluster(blocks, commands, 8 + offset, 100, 14, 4, 5, 1);
  for (let dx = 0; dx < 4; dx++) {
    for (let dz = 0; dz < 2; dz++) {
      addBlock(blocks, commands, [14 + offset + dx, 100, 18 + dz], 'coal_ore');
      addBlock(blocks, commands, [22 + offset + dx, 100, 18 + dz], 'iron_ore');
    }
  }
  return envelope({
    origin,
    bounds: { min: [0, 95, 0], max: [maxX, 112, 32] },
    blocks,
    commands,
    checks: [
      initial({ kind: 'block', pos: [10 + offset, 100, 8], name: 'oak_log' }),
      initial({ kind: 'block', pos: [8 + offset, 100, 14], name: 'stone' }),
      initial({ kind: 'block', pos: [14 + offset, 100, 18], name: 'coal_ore' }),
      initial({ kind: 'block', pos: [22 + offset, 100, 18], name: 'iron_ore' }),
      initial({ kind: 'inventory_absent', items: ['iron_pickaxe', 'iron_ingot', 'oak_log', 'oak_planks',
        'cobblestone', 'crafting_table', 'furnace'] }),
      initial({ kind: 'dimension', dimension: 'minecraft:overworld' }),
    ],
    signals: [
      { key: 'iron_ingot_obtained', advancement: inventoryAdvancement(['iron_ingot']) },
      { key: 'iron_pickaxe_crafted', advancement: recipeAdvancement('iron_pickaxe') },
    ],
    limits: [
      'model_verified once with api-model (381s, 0 deaths); other models and harnesses are not qualified by that run',
      'the resource gallery is a controlled surface exposure, not a natural cave or ore-generation claim',
      'the bedrock floor prevents the old stone-floor resource ambiguity',
      'iron ingot acquisition is closed-world evidence because the start is empty and no chests are present',
      'the contract starts with an empty bag, so no food is pre-given; hunger risk during the 30-minute pilot must be observed rather than patched at runtime',
    ],
  });
}

function diamondMine(offset) {
  const origin = [4.5 + offset, 100, 4.5];
  const maxX = 128 + offset;
  const blocks = [];
  const commands = [];
  for (let x = 0; x <= maxX; x += 24) {
    commands.push(`fill ${x} 87 0 ${Math.min(x + 23, maxX)} 112 48 minecraft:air`);
  }
  commands.push(
    `fill ${40 + offset} 88 8 ${100 + offset} 102 40 minecraft:stone`,
    `fill 0 99 0 ${maxX} 99 48 minecraft:bedrock`,
  );
  addArenaWalls(commands, maxX, 48);
  for (let step = 0; step <= 10; step++) {
    const x = 40 + offset + step * 2;
    const y = 100 - step;
    commands.push(`fill ${x} ${y} 23 ${x + 1} ${y + 1} 25 minecraft:air`);
  }
  commands.push(`fill ${62 + offset} 90 23 ${74 + offset} 92 25 minecraft:air`);
  commands.push(`fill ${66 + offset} 90 20 ${74 + offset} 94 30 minecraft:air`);
  commands.push(`fill ${75 + offset} 89 22 ${75 + offset} 92 28 minecraft:deepslate`);
  for (let y = 90; y <= 91; y++) {
    for (let z = 24; z <= 26; z++) {
      addBlock(blocks, commands, [75 + offset, y, z], 'deepslate_diamond_ore');
    }
  }
  addBlock(blocks, commands, [39 + offset, 100, 22], 'torch');
  addBlock(blocks, commands, [39 + offset, 100, 26], 'torch');
  return envelope({
    origin,
    bounds: { min: [0, 85, 0], max: [maxX, 112, 48] },
    inventory: { iron_pickaxe: 1, cooked_beef: 8, torch: 16, cobblestone: 32 },
    equipment: [
      { slot: 'head', item: 'iron_helmet', count: 1 },
      { slot: 'chest', item: 'iron_chestplate', count: 1 },
      { slot: 'legs', item: 'iron_leggings', count: 1 },
      { slot: 'feet', item: 'iron_boots', count: 1 },
    ],
    blocks,
    commands,
    checks: [
      initial({ kind: 'block', pos: [75 + offset, 90, 24], name: 'deepslate_diamond_ore' }),
      initial({ kind: 'block', pos: [75 + offset, 91, 26], name: 'deepslate_diamond_ore' }),
      initial({ kind: 'block', pos: [75 + offset, 89, 24], name: 'deepslate' }),
      initial({ kind: 'inventory_absent', items: ['diamond', 'diamond_ore', 'deepslate_diamond_ore'], patterns: ['*_diamond_ore'] }),
      initial({ kind: 'dimension', dimension: 'minecraft:overworld' }),
    ],
    signals: [
      { key: 'diamond_obtained', advancement: inventoryAdvancement(['diamond']) },
    ],
    limits: [
      'not model_verified; this module was not run against a live game',
      'the mine is a controlled stone/deepslate excavation, not a claim about natural ore generation',
      'diamond acquisition is closed-world evidence: no chests, no initial diamonds, and the known ore blocks are the only diamond source',
      'completion should also verify at least one known diamond ore position changed, or record a gateway dig response at that position',
      'the entrance and tunnel are outside the spawn view; the player must find the entrance and descend the staircase',
    ],
  });
}

function workshop(offset) {
  const origin = [4.5 + offset, 100, 4.5];
  const maxX = 48 + offset;
  const furnacePos = [17 + offset, 100, 10];
  const blocks = [];
  const commands = [
    `fill 0 100 0 ${maxX} 112 32 minecraft:air`,
    `fill 0 99 0 ${maxX} 99 32 minecraft:bedrock`,
  ];
  addArenaWalls(commands, maxX);
  commands.push(
    `fill ${15 + offset} 100 5 ${25 + offset} 103 15 minecraft:stone_bricks`,
    `fill ${16 + offset} 100 6 ${24 + offset} 103 14 minecraft:air`,
    `fill ${15 + offset} 104 5 ${25 + offset} 104 15 minecraft:stone_bricks`,
    `fill ${15 + offset} 100 9 ${15 + offset} 101 10 minecraft:air`,
    `fill ${25 + offset} 101 8 ${25 + offset} 102 12 minecraft:glass_pane`,
  );
  addBlock(blocks, commands, furnacePos, 'blast_furnace');
  addBlock(blocks, commands, [18 + offset, 100, 10], 'crafting_table');
  addBlock(blocks, commands, [20 + offset, 103, 10], 'lantern');
  commands.push(`data merge block ${furnacePos.join(' ')} {Items:[]}`);
  return envelope({
    origin,
    bounds: { min: [0, 95, 0], max: [maxX, 112, 32] },
    inventory: { iron_ore: 8, coal: 8 },
    blocks,
    commands,
    checks: [
      initial({ kind: 'block', pos: furnacePos, name: 'blast_furnace' }),
      initial({ kind: 'block', pos: [18 + offset, 100, 10], name: 'crafting_table' }),
      initial({ kind: 'block', pos: [15 + offset, 100, 5], name: 'stone_bricks' }),
      initial({ kind: 'inventory_absent', items: ['iron_ingot', 'iron_boots'] }),
      initial({ kind: 'dimension', dimension: 'minecraft:overworld' }),
    ],
    signals: [
      { key: 'iron_boots_crafted', advancement: recipeAdvancement('iron_boots') },
    ],
    furnace: furnacePos,
    limits: [
      'model_verified once with api-model (49s, 0 deaths); other models and harnesses are not qualified by that run',
      'the workshop is visible from the outside and the player starts outside the building',
      'the blast furnace is emptied during setup with data merge block; the player still has to move ore and fuel into it',
      'furnace output is captured only for the declared workshop furnace position',
    ],
  });
}
export function buildScenario(taskId, instance = 'default', context = {}) {
  if (!TASK_IDS.has(taskId)) return null;
  if (context === null || typeof context !== 'object') {
    throw Object.assign(new Error('invalid_context'), { code: 'invalid_context' });
  }
  const offset = offsetFor(instance);
  if (taskId === '02_bed_and_beef') return bedAndBeef(offset);
  if (taskId === '07_iron_pickaxe') return ironPickaxe(offset);
  if (taskId === 'iron_expedition') return applyNaturalSeedVariant(ironPickaxe(offset), { taskId });
  // Natural-seed live runs replace this fixed arena with a generated world; the base spec only
  // has to exist so applyNaturalSeedVariant can strip commands/blocks.
  if (taskId === 'underground_diamond' || taskId === 'diamond_pickaxe') return ironPickaxe(offset);
  if (taskId === '08_diamond') return diamondMine(offset);
  return workshop(offset);
}

export function applyTaskEngineScenarioVariant(spec, { taskId, variant, instance = 'default' } = {}) {
  if (variant === undefined) return spec;
  if (taskId !== '07_iron_pickaxe' || variant !== 'blocked_local_sources') {
    throw Object.assign(new Error('task_engine_scenario_variant_unsupported'), {
      code: 'task_engine_scenario_variant_unsupported',
    });
  }

  const offset = offsetFor(instance);
  const scenario = structuredClone(spec);
  const sealedLog = [10 + offset, 100, 8];
  scenario.blocks = scenario.blocks.filter(block => block.name !== 'oak_log'
    || block.pos.every((value, index) => value === sealedLog[index]));
  scenario.commands.push(
    `fill ${9 + offset} 100 7 ${29 + offset} 103 9 minecraft:air`,
    `fill ${6 + offset} 97 4 ${14 + offset} 105 12 minecraft:bedrock`,
    `fill ${9 + offset} 100 7 ${11 + offset} 102 9 minecraft:air`,
    `setblock ${sealedLog.join(' ')} minecraft:oak_log`,
  );
  addTree(scenario.blocks, scenario.commands, 21 + offset, 4, 100);
  addTree(scenario.blocks, scenario.commands, 4 + offset, 21, 100);
  scenario.checks.push(
    initial({ kind: 'block', pos: [6 + offset, 100, 8], name: 'bedrock' }),
    initial({ kind: 'block', pos: [9 + offset, 100, 8], name: 'air' }),
    initial({ kind: 'block', pos: [21 + offset, 100, 4], name: 'oak_log' }),
    initial({ kind: 'block', pos: [4 + offset, 100, 21], name: 'oak_log' }),
  );
  scenario.limits.push('task-engine blocked_local_sources: the initially discoverable oak log is sealed behind a thick bedrock shell; two further trees enter scan range after a safe adjacent step');
  return scenario;
}

export function applyNaturalSeedVariant(spec, { taskId } = {}) {
  if (!['07_iron_pickaxe', 'iron_expedition', 'underground_diamond', 'diamond_pickaxe'].includes(taskId)) {
    throw Object.assign(new Error('natural_seed_variant_unsupported'), {
      code: 'natural_seed_variant_unsupported',
    });
  }

  const scenario = structuredClone(spec);
  scenario.commands = [];
  scenario.activateCommands = [];
  scenario.blocks = [];
  scenario.checks = spec.checks.filter(check => check.kind === 'dimension'
    || check.kind === 'inventory_absent');
  scenario.bounds = { min: [-64, -64, -64], max: [64, 320, 64] };
  scenario.forceloadBounds = null;
  scenario.naturalWorld = true;
  scenario.limits.push('cairn natural_seed: no arena, resource, or facility commands; the server generates a new world from the configured seed and the player spawn becomes the scenario origin');
  return scenario;
}
