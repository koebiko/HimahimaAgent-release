const TASK_ID = '12_trade';

function offsetFor(instance) {
  if (instance === undefined || instance === null || instance === 'default') return 0;
  if (instance === 'mirror') return 16;
  throw Object.assign(new Error('unknown_instance'), { code: 'unknown_instance' });
}

function initial(entry) {
  return { ...entry, phase: 'initial' };
}

function villagerTradeAdvancement({ item, tag, profession }) {
  return {
    criteria: {
      traded: {
        trigger: 'minecraft:villager_trade',
        conditions: {
          item: { items: [`minecraft:${item}`], count: { min: 1 } },
          villager: {
            type: 'minecraft:villager',
            nbt: `{Tags:["${tag}"],VillagerData:{profession:"minecraft:${profession}"}}`,
          },
        },
      },
    },
    requirements: [['traded']],
  };
}

function summonVillager(commands, pos, tag, profession, recipes) {
  commands.push(`summon minecraft:villager ${pos.join(' ')} `
    + `{Tags:["${tag}"],NoAI:1b,Silent:1b,Invulnerable:1b,PersistenceRequired:1b,`
    + `VillagerData:{profession:"minecraft:${profession}",level:2,type:"minecraft:plains"},`
    + `Offers:{Recipes:[${recipes}]}}`);
}

export function buildScenario(taskId, instance = 'default', context = {}) {
  if (taskId !== TASK_ID) return null;
  const offset = offsetFor(instance ?? 'default');
  const origin = [4.5 + offset, 100, 4.5];
  const maxX = 48 + offset;
  const fisherman = [18.5 + offset, 100, 8.5];
  const leatherworker = [38.5 + offset, 100, 24.5];
  const commands = [
    'gamerule doDaylightCycle false',
    'gamerule doMobSpawning false',
    'time set 1000',
    'weather clear',
    'difficulty normal',
    `fill 0 99 0 ${maxX} 99 32 minecraft:stone`,
    `fill 0 100 0 ${maxX} 112 32 minecraft:air`,
    `fill 0 100 0 ${maxX} 102 0 minecraft:bedrock`,
    `fill 0 100 32 ${maxX} 102 32 minecraft:bedrock`,
    `fill 0 100 0 0 102 32 minecraft:bedrock`,
    `fill ${maxX} 100 0 ${maxX} 102 32 minecraft:bedrock`,
    `kill @e[type=!minecraft:player,x=0,y=95,z=0,dx=${maxX},dy=17,dz=32]`,
  ];
  summonVillager(commands, fisherman, 'trade_fisherman', 'fisherman',
    '{buy:{id:"minecraft:cod",count:6},sell:{id:"minecraft:emerald",count:1},'
    + 'maxUses:16,xp:0,priceMultiplier:0.0f,demand:0,specialPrice:0}');
  summonVillager(commands, leatherworker, 'trade_leatherworker', 'leatherworker',
    '{buy:{id:"minecraft:emerald",count:4},sell:{id:"minecraft:leather_leggings",count:1},'
    + 'maxUses:16,xp:0,priceMultiplier:0.0f,demand:0,specialPrice:0}');
  return {
    origin,
    respawn: [Math.floor(origin[0]), Math.floor(origin[1]), Math.floor(origin[2])],
    dimension: 'minecraft:overworld',
    bounds: { min: [0, 95, 0], max: [maxX, 112, 32] },
    inventory: { cod: 24 },
    equipment: [],
    blocks: [],
    commands,
    activateCommands: [],
    checks: [
      initial({ kind: 'block', pos: [Math.floor(origin[0]), 99, Math.floor(origin[2])], name: 'stone' }),
      initial({ kind: 'block', pos: [Math.floor(fisherman[0]), 99, Math.floor(fisherman[2])], name: 'stone' }),
      initial({ kind: 'block', pos: [Math.floor(leatherworker[0]), 99, Math.floor(leatherworker[2])], name: 'stone' }),
      initial({ kind: 'block', pos: [0, 100, 0], name: 'bedrock' }),
      initial({ kind: 'inventory_absent', items: ['emerald', 'leather_leggings'] }),
      initial({ kind: 'entity', type: 'minecraft:villager', tag: 'trade_fisherman', min: 1,
        pos: fisherman, radius: 2 }),
      initial({ kind: 'entity', type: 'minecraft:villager', tag: 'trade_leatherworker', min: 1,
        pos: leatherworker, radius: 2 }),
      initial({ kind: 'dimension', dimension: 'minecraft:overworld' }),
    ],
    signals: [
      {
        key: 'sold_cod_to_fisherman',
        advancement: villagerTradeAdvancement({ item: 'emerald', tag: 'trade_fisherman', profession: 'fisherman' }),
      },
      {
        key: 'bought_leather_leggings_from_leatherworker',
        advancement: villagerTradeAdvancement({
          item: 'leather_leggings',
          tag: 'trade_leatherworker',
          profession: 'leatherworker',
        }),
      },
    ],
    templateRequirements: [],
    furnace: null,
    limits: [
      'model_verified once with api-model (77s, 0 deaths); other models and harnesses are not qualified by that run',
      'only the MineExplorer 0019 / JSON id=1097 trade chain and NoAI villager form are reused; the original village/structure assets were not found in this workspace, so the layout is a synthetic flat platform and the find-villagers exploration is reduced to a separated walk',
      'the sale signal observes the item bought (emerald), not the cod price; the single-offer fisherman and zero-start economy carry the cod-for-emerald proof',
      'the purchase signal observes leather_leggings bought from the tagged leatherworker; it does not by itself prove the payment was four emeralds',
      'advancement parent links do not enforce completion order in Minecraft; ordered completion needs the evaluator ordered trade steps plus event timestamps, backed by the zero-start economy',
      'the current live.js snapshot does not read checks or signals, and gateway.js does not emit villager-trade evidence, so ordered sale-then-purchase remains unverified until the common runner integrates it',
      'entity tags are not exposed by mc-agent-api get_entities; the start entity checks need RCON selector or data readback',
      'villager offer NBT uses the 1.21.11 item-stack form with lowercase count and pinned priceMultiplier/demand/specialPrice; command acceptance and the exact four-emerald affordability still need a live setup check',
      'NoAI is intentional: the villagers stay at their separated points and trading does not require villager AI',
      'natural mob spawning is disabled to prevent wandering traders or other villagers from becoming an external emerald source; if the common layer re-enables it, the zero-external-source claim needs a runtime entity readback',
      'the bedrock perimeter walls and cleanup kill only cover the declared bounds; villagers, chests, or emerald sources outside the bounds would invalidate the zero-external-source claim if the runner teleports the player outside',
      '24 cod at 6 cod per emerald is exactly enough for the 4-emerald leggings; eating or wasting cod can make the task unsolvable and no extra food is provided',
      'the evaluator 12_trade rule currently consumes ordered trade events with paid/took maps and a revenue check, not the advancement signals directly; the common runner must normalize server-side trade responses or add an adapter',
    ],
  };
}
