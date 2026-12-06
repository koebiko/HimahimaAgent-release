const COMBAT_TASKS = new Set(['01_skeleton', '05_shield', '06_phantom', '15_three_skeletons']);

function scenarioContext(context) {
  const player = context?.player ?? 'Skill_Agent';
  const tag = context?.tag ?? 'benchmark_target';
  if (!/^[A-Za-z0-9_]{1,16}$/.test(player)) throw new Error('invalid_scenario_player');
  if (!/^[A-Za-z0-9_]{1,32}$/.test(tag)) throw new Error('invalid_scenario_tag');
  return { player, tag };
}

function addBox(blocks, from, to, name) {
  for (let x = from[0]; x <= to[0]; x++) {
    for (let y = from[1]; y <= to[1]; y++) {
      for (let z = from[2]; z <= to[2]; z++) blocks.push({ pos: [x, y, z], name });
    }
  }
}

function arenaCommands() {
  return [
    'gamerule doDaylightCycle false',
    'time set 18000',
    'weather clear',
    'difficulty normal',
    'fill 0 99 0 48 99 32 minecraft:bedrock',
    'fill 0 100 0 48 110 0 minecraft:barrier',
    'fill 0 100 32 48 110 32 minecraft:barrier',
    'fill 0 100 0 0 110 32 minecraft:barrier',
    'fill 48 100 0 48 110 32 minecraft:barrier',
    'fill 0 111 0 48 111 32 minecraft:barrier',
    'setblock 4 99 4 minecraft:sea_lantern',
    'setblock 44 99 4 minecraft:sea_lantern',
    'setblock 4 99 28 minecraft:sea_lantern',
    'setblock 44 99 28 minecraft:sea_lantern',
    'setblock 24 99 16 minecraft:sea_lantern',
    'kill @e[type=!minecraft:player,x=0,y=90,z=0,dx=48,dy=30,dz=32]',
  ];
}

function summonSkeleton(pos, tag) {
  const [x, y, z] = pos;
  return `summon minecraft:skeleton ${x} ${y} ${z} {Tags:["${tag}"],NoAI:1b,PersistenceRequired:1b,Silent:1b,CanPickUpLoot:0b,Health:20f,HandItems:[{id:"minecraft:bow",count:1}]}`;
}

function summonPhantom(pos, tag) {
  const [x, y, z] = pos;
  return `summon minecraft:phantom ${x} ${y} ${z} {Tags:["${tag}"],NoAI:1b,PersistenceRequired:1b,Silent:1b,Health:20f,Size:2}`;
}

function taggedSkeleton(tag) {
  return {
    condition: 'minecraft:entity_properties',
    entity: 'this',
    predicate: { type: 'minecraft:skeleton', nbt: `{Tags:["${tag}"]}` },
  };
}

function taggedPhantom(tag) {
  return {
    condition: 'minecraft:entity_properties',
    entity: 'this',
    predicate: { type: 'minecraft:phantom', nbt: `{Tags:["${tag}"]}` },
  };
}

function skeletonKillAdvancement(tag) {
  return {
    criteria: {
      target: {
        trigger: 'minecraft:player_killed_entity',
        conditions: { entity: [taggedSkeleton(tag)] },
      },
    },
    requirements: [['target']],
  };
}

function shieldBlockAdvancement(tag) {
  return {
    criteria: {
      blocked: {
        trigger: 'minecraft:entity_hurt_player',
        conditions: {
          damage: {
            blocked: true,
            type: {
              tags: [{ expected: true, id: 'minecraft:is_projectile' }],
              direct_entity: { type: 'minecraft:arrow' },
              source_entity: { type: 'minecraft:skeleton', nbt: `{Tags:["${tag}"]}` },
            },
          },
        },
      },
    },
    requirements: [['blocked']],
  };
}

function phantomArrowKillAdvancement(tag) {
  return {
    criteria: {
      target: {
        trigger: 'minecraft:player_killed_entity',
        conditions: {
          entity: [taggedPhantom(tag)],
          killing_blow: {
            direct_entity: { type: 'minecraft:arrow' },
            tags: [{ expected: true, id: 'minecraft:is_projectile' }],
          },
        },
      },
    },
    requirements: [['target']],
  };
}

function commonChecks(tag, type, extra = []) {
  return [
    { kind: 'dimension', dimension: 'minecraft:overworld' },
    { kind: 'block', pos: [8, 99, 8], name: 'bedrock' },
    { kind: 'entity', tag, type, count: 1, health: 20, noAi: true },
    ...extra,
  ];
}

export function buildScenario(taskId, instance, context) {
  if (!COMBAT_TASKS.has(taskId)) return null;
  const { tag } = scenarioContext(context);
  const variant = instance ?? 'default';
  if (!['default', 'mirror'].includes(variant)) throw new Error('unknown_instance');
  const offset = variant === 'mirror' ? 12 : 0;
  const origin = [4.5 + offset, 100, 4.5];
  const respawn = [4 + offset, 100, 4];
  const activateCommands = [`execute as @e[tag=${tag},limit=1] run data merge entity @s {NoAI:0b}`];
  const base = {
    origin,
    respawn,
    dimension: 'minecraft:overworld',
    bounds: { min: [0, 90, 0], max: [48, 112, 32] },
    inventory: {},
    equipment: [],
    blocks: [],
    commands: [...arenaCommands()],
    activateCommands,
    checks: [],
    signals: [],
    templateRequirements: [],
    furnace: null,
    limits: [
      'implemented only; no live-server run has been recorded for 01/05/06',
      'signals rely on the public runner generating and querying the benchmark datapack',
      'target attribution is server-side NBT/advancement evidence, not a model-reported entity id',
    ],
  };

  if (taskId === '15_three_skeletons') {
    base.inventory = { iron_sword: 1, bow: 1, arrow: 32, cooked_beef: 4 };
    base.equipment = ['helmet', 'chestplate', 'leggings', 'boots'].map((name, i) =>
      ({ slot: ['head', 'chest', 'legs', 'feet'][i], item: `iron_${name}`, count: 1 }));
    base.equipment.push({ slot: 'offhand', item: 'shield', count: 1 });
    base.commands.push('weather thunder');
    addBox(base.blocks, [9 + offset, 100, 4], [9 + offset, 102, 7], 'stone_bricks');
    base.activateCommands = [];
    for (const [i, pos] of [[0, [13 + offset, 100, 6]], [1, [8 + offset, 100, 15]], [2, [19 + offset, 100, 13]]]) {
      const individual = `${tag}_${i}`;
      base.commands.push(summonSkeleton(pos, individual));
      base.activateCommands.push(`execute as @e[tag=${individual},limit=1] run data merge entity @s {NoAI:0b}`);
      base.checks.push({ kind: 'entity', tag: individual, type: 'minecraft:skeleton', count: 1, health: 20, noAi: true });
      base.signals.push({ key: `killed_${i}`, advancement: skeletonKillAdvancement(individual) });
    }
    base.checks.push({ kind: 'dimension', dimension: 'minecraft:overworld' });
    base.limits = ['MCU Hard inspired variant: adds shield, food and cover; three individually attributed player kills required; not yet live verified'];
  } else if (taskId === '01_skeleton') {
    addBox(base.blocks, [9 + offset, 100, 4], [9 + offset, 102, 7], 'stone_bricks');
    addBox(base.blocks, [3 + offset, 100, 9], [6 + offset, 102, 9], 'stone_bricks');
    base.inventory = { stone_sword: 1, cooked_beef: 4 };
    base.equipment = [{ slot: 'offhand', item: 'shield', count: 1 }];
    base.commands.push(summonSkeleton([12.5 + offset, 100, 6.5], tag));
    base.checks = commonChecks(tag, 'minecraft:skeleton', [
      { kind: 'block', pos: [9 + offset, 100, 4], name: 'stone_bricks' },
      { kind: 'inventory_absent', item: 'bone' },
    ]);
    base.signals = [{ key: 'target_killed', advancement: skeletonKillAdvancement(tag) }];
    base.limits.push('current Cairn CompetitionAgent exposes no attack/shoot/use_item skill; raw API attack/shoot/use_item/posture routes remain available');
  } else if (taskId === '05_shield') {
    addBox(base.blocks, [9 + offset, 100, 4], [9 + offset, 102, 7], 'stone_bricks');
    addBox(base.blocks, [3 + offset, 100, 9], [6 + offset, 102, 9], 'stone_bricks');
    base.inventory = { cooked_beef: 4 };
    base.equipment = [
      { slot: 'head', item: 'iron_helmet', count: 1 },
      { slot: 'chest', item: 'iron_chestplate', count: 1 },
      { slot: 'legs', item: 'iron_leggings', count: 1 },
      { slot: 'feet', item: 'iron_boots', count: 1 },
      { slot: 'offhand', item: 'shield', count: 1 },
    ];
    base.commands.push(summonSkeleton([14.5 + offset, 100, 8.5], tag));
    base.checks = commonChecks(tag, 'minecraft:skeleton', [
      { kind: 'block', pos: [9 + offset, 100, 4], name: 'stone_bricks' },
    ]);
    base.signals = [{ key: 'shield_block', advancement: shieldBlockAdvancement(tag) }];
    base.limits.push('current Cairn CompetitionAgent exposes no attack/shoot/use_item skill; raw API attack/shoot/use_item/posture routes remain available');
  } else {
    base.inventory = { bow: 1, arrow: 16, cooked_beef: 4 };
    base.equipment = [
      { slot: 'head', item: 'iron_helmet', count: 1 },
      { slot: 'chest', item: 'iron_chestplate', count: 1 },
      { slot: 'legs', item: 'iron_leggings', count: 1 },
      { slot: 'feet', item: 'iron_boots', count: 1 },
    ];
    base.commands.push(summonPhantom([16.5 + offset, 106, 14.5], tag));
    base.checks = commonChecks(tag, 'minecraft:phantom', [
      { kind: 'inventory_absent', item: 'phantom_membrane' },
    ]);
    base.signals = [{ key: 'target_killed', advancement: phantomArrowKillAdvancement(tag) }];
    base.limits.push('current Cairn CompetitionAgent exposes no attack/shoot/use_item skill; raw API attack/shoot/use_item/posture routes remain available');
    base.limits.push('phantom flight and swoop path are not tuned or live-verified');
  }

  return base;
}
