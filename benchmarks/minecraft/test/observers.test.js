import test from 'node:test';
import assert from 'node:assert/strict';
import { startGateway } from '../src/gateway.js';
import { createTaskObserver, portalBaseline, regionDirectory } from '../src/observers.js';
import { createBlazeObserver } from '../src/blaze-observer.js';

test('gateway hands observers the original body and server response, and an observer failure never reaches the agent', async () => {
  const seen = [];
  const gateway = await startGateway({
    runId: 'run1', budgetMs: 1000, elapsed: () => 5, observeEvents: false,
    call: async (route, body) => ({ interacted: body.pos, above: { before: 'air', after: 'water' } }),
    onReceipt(receipt) {
      seen.push(receipt);
      if (receipt.route === 'interact') throw new Error('observer_exploded');
    },
  });
  try {
    const response = await fetch(`${gateway.url}/interact`, { method: 'POST',
      body: JSON.stringify({ pos: [10, 100, 12], item: 'water_bucket' }), headers: { 'content-type': 'application/json' } });
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).result.above, { before: 'air', after: 'water' });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].route, 'interact');
    assert.deepEqual(seen[0].body, { pos: [10, 100, 12], item: 'water_bucket' });
    assert.equal(seen[0].ok, true);
    assert.equal(seen[0].result.above.after, 'water');
    assert.equal(gateway.receipts.length, 1);
  } finally { await gateway.close(); }
});

test('portal baseline only trusts the frozen snapshot and reports uncovered cells as unknown', async () => {
  const cells = new Map([['4,100,4', 'minecraft:air'], ['5,100,4', 'minecraft:stone']]);
  const baseline = portalBaseline({ digest: 'a'.repeat(64),
    index: { getBlock: (x, y, z) => cells.get(`${x},${y},${z}`) ?? null } });
  assert.equal(baseline.source, 'server_world_snapshot');
  assert.equal(baseline.digest, 'a'.repeat(64));
  const covered = await baseline.probe([4, 100, 4]);
  assert.equal(covered.name, 'minecraft:air');
  assert.equal(covered.source, 'server_world_snapshot');
  const uncovered = await baseline.probe([9999, 100, 9999]);
  assert.equal(uncovered.name, 'unknown');
  assert.equal(uncovered.source, 'unavailable');
  assert.equal(regionDirectory('/world', 'minecraft:overworld').replaceAll('\\', '/'), '/world/region');
  assert.equal(regionDirectory('/world', 'minecraft:the_nether').replaceAll('\\', '/'), '/world/DIM-1/region');
  assert.throws(() => regionDirectory('/world', 'minecraft:the_end2'), /invalid_dimension/);
});

test('nether tasks route to their own observer and other tasks get none', () => {
  const shared = { runId: 'run1', player: 'Skill_Agent', spec: {}, elapsed: () => 0,
    command: async () => '', call: async () => ({}), evidence: [], record: () => {} };
  const portal = createTaskObserver({ ...shared, task: { id: '09_cast_portal' } });
  assert.equal(portal.taskId, '09_cast_portal');
  assert.equal(portal.evidenceMode, 'append');
  const blaze = createTaskObserver({ ...shared, task: { id: '10_blaze_rods' }, fortress: null });
  assert.equal(blaze.taskId, '10_blaze_rods');
  assert.equal(blaze.evidenceMode, 'replace');
  assert.equal(createTaskObserver({ ...shared, task: { id: '01_skeleton' } }), null);
});

test('blaze observer reads real 1.21.11 empty-inventory and unset-score replies as empty, not as read failures', async () => {
  const observer = createBlazeObserver({
    runId: 'run1', player: 'Skill_Agent', now: () => 100, requireFortressTemplate: false,
    async command(text) {
      if (text.startsWith('scoreboard objectives add')) return 'An objective already exists by that name';
      if (text.startsWith('scoreboard players get')) return `Can't get value of ${text.split(' ')[4]} for Skill_Agent; none is set`;
      if (text.startsWith('function ')) return `Running function ${text.slice(9)}`;
      if (text.startsWith('data get entity')) return 'Found no elements matching Inventory[{id:"minecraft:blaze_rod"}]';
      if (text.includes('advancements=')) return 'Test failed';
      return '';
    },
  });
  await observer.prepare();
  const collected = await observer.collect({ counts: { blaze_rod: 0 }, dimension: 'minecraft:the_nether', atMs: 100 });
  assert.equal(collected.verdict.inventory.apiCount, 0);
  assert.ok(!collected.verdict.reasons.includes('inventory_readback_failed'));
  assert.ok(!collected.verdict.reasons.includes('kill_score_unverified'));
  assert.ok(!collected.verdict.reasons.includes('pickup_score_unverified'));
  assert.ok(collected.verdict.reasons.includes('credited_below_eight'));
  assert.deepEqual(collected.events, []);
});

test('fortress_visited latches on the server advancement even after the player leaves the declared box', async () => {
  const observer = createBlazeObserver({
    runId: 'run1', player: 'Skill_Agent', now: () => 500,
    fortress: { verified: true, templateHash: 'b'.repeat(64), structure: 'minecraft:fortress',
      dimension: 'minecraft:the_nether', origin: [0, 64, 0],
      bounds: { min: [-10, 40, -10], max: [10, 80, 10] } },
    async command(text) {
      if (text.startsWith('scoreboard objectives add')) return 'An objective already exists by that name';
      if (text.startsWith('scoreboard players get')) return 'none is set';
      if (text.startsWith('function ')) return 'Running function';
      if (text.startsWith('data get entity')) return 'Found no elements matching Inventory[{id:"minecraft:blaze_rod"}]';
      if (text.includes('advancements={benchmark:10_blaze_rods/find_fortress=true}')) return 'Test passed';
      if (text.includes('advancements=')) return 'Test failed';
      if (text.includes('dx=')) return 'Test failed';
      return '';
    },
  });
  await observer.prepare();
  const collected = await observer.collect({ counts: { blaze_rod: 0 }, dimension: 'minecraft:the_nether', atMs: 500 });
  assert.equal(collected.events.length, 1);
  assert.equal(collected.events[0].kind, 'fortress_visited');
  assert.equal(collected.events[0].source, 'server_advancement');
  assert.equal(collected.events[0].boundsCheck, 'failed');
  assert.ok(!collected.verdict.reasons.includes('fortress_not_visited'));
  assert.ok(collected.verdict.warnings.includes('fortress_bounds_check_failed_after_advancement'));
});
