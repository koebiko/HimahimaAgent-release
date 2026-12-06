import assert from 'node:assert/strict';
import test from 'node:test';

const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');
const world = inventory => ({ status: { dimension: 'overworld', pos: [0.5, 64, 0.5] }, inventory });
const goal = { kind: 'item', item: 'raw_iron', quantity: 3, key: 'raw_iron:3' };

test('raw iron offers underground_mine as soon as a stone pickaxe exists', async () => {
  const { availableMethods } = await loadLedger();
  const methods = availableMethods(goal, world({ stone_pickaxe: 1 }));
  assert.ok(methods.includes('underground_mine'), `expected underground_mine, got ${methods}`);
  assert.ok(!availableMethods(goal, world({ wooden_pickaxe: 1 })).includes('underground_mine'),
    'a wooden pickaxe cannot mine iron ore');
});