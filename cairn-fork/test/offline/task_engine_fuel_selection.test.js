import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTask } from '../../src/competition/task-engine/resolver.js';
import { createTaskFacts } from '../../src/competition/task-engine/facts.js';
test('existing charcoal supplies an iron smelting batch instead of searching for coal', () => {
  const facts = { ...createTaskFacts(), inventory:{ raw_iron:3,charcoal:1 },
    position:{x:0,y:64,z:0,dimension:'minecraft:overworld'},
    facilities:[{type:'furnace',pos:[1,64,0],dimension:'minecraft:overworld',sourceEventId:'furnace:observed'}] };
  const result = resolveTask({ goal:{id:'iron',output:{item:'iron_ingot',count:3},requirements:{}},facts });
  assert.equal(result.status,'ready',result.reason);
  assert.equal(result.leaf.kind,'smelt');
  assert.equal(result.leaf.fuel,'charcoal');
  assert.equal(result.leaf.inputs.charcoal,1);
  assert.equal(result.leaf.inputs.coal,undefined);
});
