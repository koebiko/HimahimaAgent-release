import { buildScenario as progression } from './scenarios/progression.js';
import { buildScenario as combat } from './scenarios/combat.js';
import { buildScenario as nether } from './scenarios/nether.js';
import { buildScenario as trade } from './scenarios/trade.js';

export const PLAYER = 'Skill_Agent';
export const FURNACE = [17, 100, 10];

export function fixtureSpec(task, instance = 'default') {
  for (const builder of [progression, combat, nether, trade]) {
    const scenario = builder(task.id, instance, { player: PLAYER, tag: 'benchmark_target' });
    if (scenario) return scenario;
  }
  throw Object.assign(new Error('fixture_not_implemented'), { code: 'unsupported' });
}


export function skeletonAdvancement() {
  return { criteria: { target: { trigger: 'minecraft:player_killed_entity', conditions: {
    entity: [{ condition: 'minecraft:entity_properties', entity: 'this', predicate: {
      type: 'minecraft:skeleton', nbt: '{Tags:["benchmark_target"]}',
    } }],
  } } }, requirements: [['target']] };
}
