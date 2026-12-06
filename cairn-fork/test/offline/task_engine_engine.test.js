import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTaskEngine, taskProgress } from '../../src/competition/task-engine/engine.js';
import { createTaskFacts } from '../../src/competition/task-engine/facts.js';
import { executeLeaf } from '../../src/competition/task-engine/executor.js';
import { RECIPES } from '../../src/competition/task-engine/catalog.js';

const goal = { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 }, requirements: { craftedThisRun: true } };
function fixture() {
  const facts = createTaskFacts();
  facts.status = { ready: true, health: 20, alive: true };
  facts.position = { x: 0, y: 64, z: 0, dimension: 'minecraft:overworld' };
  return facts;
}
test('engine serializes leaves, incrementally journals and requires both inventory and source contracts without invoking a model', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'task-engine-'));
  const path = join(dir, 'trace.jsonl');
  let facts = fixture();
  let inFlight = 0;
  let calls = 0;
  let modelCalls = 0;
  try {
    const result = await runTaskEngine({ client: { call: async () => ({}) }, goal, deadlineAt: Date.now() + 10000,
      tracePath: path, requestReplan: () => { modelCalls++; throw new Error('model forbidden'); },
      readFacts: async () => facts,
      resolve: () => ({ status: 'ready', leaf: { key: 'craft-pickaxe', kind: 'craft', item: 'iron_pickaxe', count: 1 } }),
      execute: async () => {
        assert.equal(++inFlight, 1);
        const logged = (await readFile(path, 'utf8')).trim().split('\n').map(JSON.parse);
        assert.equal(logged.at(-1).type, 'leaf_start');
        calls++;
        facts.inventory.iron_pickaxe = 1;
        facts.craftedThisRun.iron_pickaxe = 1;
        inFlight--;
        return { ok: true, facts };
      },
    });
    assert.equal(result.status, 'success');
    assert.equal(calls, 1);
    assert.equal(modelCalls, 0);
    assert.equal(result.progress.judgeVerified, false);
    assert.deepEqual(result.evidence.events.map(e => e.type), [
      'task_start', 'node_selected', 'leaf_start', 'leaf_end', 'node_completed', 'task_end',
    ]);
    facts.craftedThisRun = {};
    assert.equal(taskProgress(goal, facts).contractSatisfied, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('engine caps repeated unchanged failures and switches candidates before unresolved_route', async () => {
  const facts = fixture();
  const first = { pos: [1, 64, 0], dimension: facts.position.dimension };
  const second = { pos: [2, 64, 0], dimension: facts.position.dimension };
  const attempted = [];
  const result = await runTaskEngine({ client: { call: async () => ({}) }, goal, deadlineAt: Date.now() + 10000,
    readFacts: async () => facts,
    resolve: ({ excludedCandidates }) => {
      const source = [first, second].find(candidate => !excludedCandidates.has(JSON.stringify([
        'oak_log', null, candidate.dimension, candidate.pos])));
      return source ? { status: 'ready', leaf: { key: 'collect', kind: 'collect', item: 'oak_log', source } }
        : { status: 'blocked', reason: 'unresolved_route' };
    },
    execute: async ({ leaf }) => { attempted.push(leaf.source.pos[0]); return { ok: false, status: 'blocked', reason: 'unreachable', facts }; },
  });
  assert.deepEqual(attempted, [1, 1, 2, 2]);
  assert.equal(result.reason, 'unresolved_route');
});

test('unrelated inventory pickups do not reset failure exclusions', async () => {
  // Pickup items must stay outside ITEM_CATALOG: catalogued items are "related"
  // inventory changes and legitimately reset failure exclusions. dirt became
  // catalogued with the Odyssey import; poppy/oak_leaves remain unrelated.
  const facts = fixture();
  const first = { pos: [1, 64, 0], dimension: facts.position.dimension };
  const second = { pos: [2, 64, 0], dimension: facts.position.dimension };
  const attempted = [];
  let reads = 0;
  const result = await runTaskEngine({ client: { call: async () => ({}) }, goal, deadlineAt: Date.now() + 10000,
    readFacts: async () => { reads++; facts.inventory.poppy = reads; facts.inventory.oak_leaves = reads; return facts; },
    resolve: ({ excludedCandidates }) => {
      const source = [first, second].find(candidate => !excludedCandidates.has(JSON.stringify([
        'oak_log', null, candidate.dimension, candidate.pos])));
      return source ? { status: 'ready', leaf: { key: 'collect', kind: 'collect', item: 'oak_log',
        source: { ...source, sourceEventId: `refresh-${reads}` } } }
        : { status: 'blocked', reason: 'unresolved_route' };
    },
    execute: async ({ leaf }) => { attempted.push(leaf.source.pos[0]); return { ok: false, status: 'blocked', reason: 'out_of_reach', facts }; },
  });
  assert.deepEqual(attempted, [1, 1, 2, 2]);
  assert.equal(result.reason, 'unresolved_route');
});

test('refreshed source event ids and growing block observations do not reset failure exclusions', async () => {
  const facts = fixture();
  const first = { pos: [1, 64, 0], dimension: facts.position.dimension };
  const second = { pos: [2, 64, 0], dimension: facts.position.dimension };
  const attempted = [];
  let reads = 0;
  const result = await runTaskEngine({ client: { call: async () => ({}) }, goal, deadlineAt: Date.now() + 10000,
    readFacts: async () => {
      reads++;
      facts.blockObservations.push({ pos: [9, 64, reads], dimension: facts.position.dimension,
        name: 'stone', observedAt: reads });
      return facts;
    },
    resolve: ({ excludedCandidates }) => {
      const source = [first, second].find(candidate => !excludedCandidates.has(JSON.stringify([
        'oak_log', null, candidate.dimension, candidate.pos])));
      return source ? { status: 'ready', leaf: { key: 'collect', kind: 'collect', item: 'oak_log',
        source: { ...source, sourceEventId: `refresh-${reads}` } } }
        : { status: 'blocked', reason: 'unresolved_route' };
    },
    execute: async ({ leaf }) => { attempted.push(leaf.source.pos[0]); return { ok: false, status: 'blocked', reason: 'out_of_reach', facts }; },
  });
  assert.deepEqual(attempted, [1, 1, 2, 2]);
  assert.equal(result.reason, 'unresolved_route');
});

test('cancellation during journal flush prevents the selected leaf from starting', async () => {
  const controller = new AbortController();
  let executes = 0;
  const result = await runTaskEngine({ client: { call: async () => ({}) }, goal,
    signal: controller.signal, deadlineAt: Date.now() + 1000,
    readFacts: async () => fixture(),
    resolve: () => ({ status: 'ready', leaf: { key: 'craft', kind: 'craft' } }),
    trace: async type => { if (type === 'leaf_start') controller.abort(); },
    execute: async () => { executes++; },
  });
  assert.equal(executes, 0);
  assert.equal(result.reason, 'cancelled');
});

test('engine observes cancellation, original deadline and survival without executing another leaf', async () => {
  const facts = fixture();
  let executes = 0;
  let stops = 0;
  const controller = new AbortController();
  controller.abort();
  const base = { client: { call: async route => { if (route === 'stop') stops++; return {}; } }, goal,
    readFacts: async () => facts, execute: async () => { executes++; } };
  assert.equal((await runTaskEngine({ ...base, signal: controller.signal, deadlineAt: Date.now() + 1000 })).reason, 'cancelled');
  assert.equal((await runTaskEngine({ ...base, deadlineAt: 5, now: () => 5 })).status, 'deadline');
  facts.status.health = 3;
  assert.equal((await runTaskEngine({ ...base, deadlineAt: Date.now() + 1000 })).reason, 'survival');
  assert.equal(executes, 0);
  assert.equal(stops, 3);
});

test('real resolver and executor complete stocked workshop with proven furnace withdrawals and no collection or model calls', async () => {
  const dimension = 'minecraft:overworld';
  const inventory = { iron_ore: 4, coal: 1 };
  const furnacePos = [3, 64, 2];
  const skills = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ready: true, alive: true, health: 20, food: 20,
      busy: false, on_ground: true, pos: [0, 64, 0], dimension };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, n]) => n > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: body.types.filter(name => ['crafting_table', 'blast_furnace'].includes(name))
      .map(name => ({ name, pos: name === 'blast_furnace' ? furnacePos : [5, 64, 2] })) };
    if (route === 'get_block') return { name: body.pos[0] === 3 ? 'blast_furnace' : 'crafting_table' };
    if (route === 'window/view') return { window: 'blast_furnace', sections: { input: [], fuel: [], output: [] }, info: { burning: false } };
    if (route === 'stop') return {};
    throw new Error(`unexpected route ${route}`);
  } };
  const workshop = { id: 'workshop-boots', output: { item: 'iron_boots', count: 1 },
    requirements: { craftedThisRun: true, smeltedThisRun: { item: 'iron_ingot', count: 4, furnaceType: 'blast_furnace' } } };
  const result = await runTaskEngine({ client, goal: workshop, deadlineAt: Date.now() + 10000,
    requestReplan: () => { throw new Error('model forbidden'); },
    execute: options => executeLeaf({ ...options, executePlanFn: async (_, plan) => {
      const call = plan[0];
      skills.push(call.skill);
      let state;
      if (call.skill === 'smelt') {
        inventory.iron_ore -= call.params.count;
        inventory.coal--;
        inventory.iron_ingot = (inventory.iron_ingot ?? 0) + call.params.count;
        state = { input: 'iron_ore', output: 'iron_ingot', inputLoaded: call.params.count,
          outputTaken: call.params.count, fuelName: 'coal', fuelLoaded: 1, lockedFurnacePos: furnacePos };
      } else if (call.skill === 'craft') {
        assert.equal(call.params.item, 'iron_boots');
        inventory.iron_ingot -= 4;
        inventory.iron_boots = 1;
        state = { crafted: 'iron_boots', gained: 1 };
      } else throw new Error(`unexpected skill ${call.skill}`);
      return { ok: true, steps: [{ call, ok: true, state }] };
    } }),
  });
  assert.equal(result.status, 'success', result.reason);
  assert.deepEqual(skills, ['smelt', 'craft']);
  assert.equal(result.progress.smeltedCount, 4);
  assert.equal(result.modelCalls, 0);
  assert.equal(result.finalFacts.craftedThisRun.iron_boots, 1);
});

test('empty-inventory iron chain replans from observed deltas through tool upgrades, deployment and smelting', async () => {
  const dimension = 'minecraft:overworld';
  const counts = {};
  const stations = new Map();
  const actions = [];
  const sources = { oak_log: [8, 64, 0], stone: [9, 64, 0], coal_ore: [10, 64, 0], iron_ore: [11, 64, 0] };
  const client = { async call(route, body) {
    if (route === 'status') return { ready: true, alive: true, health: 20, busy: false, on_ground: true, pos: [0, 64, 0], dimension };
    if (route === 'inventory') return { items: Object.entries(counts).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: body.types.flatMap(name => sources[name]
      ? [{ name, pos: sources[name] }] : stations.has(name) ? [{ name, pos: stations.get(name) }] : []) };
    if (route === 'get_block') return { name: [...stations, ...Object.entries(sources)]
      .find(([, pos]) => JSON.stringify(pos) === JSON.stringify(body.pos))?.[0] ?? 'air' };
    if (route === 'window/view') return { window: 'furnace', sections: { input: [], fuel: [], output: [] }, info: { burning: false } };
    if (route === 'stop') return {};
    throw new Error(route);
  } };
  const result = await runTaskEngine({ client, goal, deadlineAt: Date.now() + 10000,
    requestReplan: () => { throw new Error('model forbidden'); },
    execute: options => executeLeaf({ ...options,
      executeRuntimeSkillFn: async (_, call) => {
        const item = call.params.workstation;
        const pos = item === 'furnace' ? [3, 64, 0] : [4, 64, 0];
        counts[item]--; stations.set(item, pos); actions.push(`deploy:${item}`);
        return { ok: true, state: { position: { x: pos[0], y: pos[1], z: pos[2] }, placed: 1 } };
      },
      executePlanFn: async (_, plan) => {
        const call = plan[0], p = call.params;
        actions.push(`${call.skill}:${p.item ?? p.block ?? p.output}`);
        let state;
        if (call.skill === 'collect') {
          counts[p.block] = (counts[p.block] ?? 0) + p.count;
          state = { item: p.block, gained: { [p.block]: p.count } };
        } else if (call.skill === 'craft') {
          // The craft route addresses a product, not a recipe: with catalog
          // expansion some products have several ready recipes (oak_planks from
          // oak_log or stripped_oak_log), and the server picks the one the
          // inventory satisfies. Mirror that instead of taking the first entry.
          const recipe = RECIPES[p.item].find(r => r.status === 'ready'
            && Object.entries(r.inputs).every(([item, n]) => (counts[item] ?? 0) >= n * p.count));
          if (!recipe) throw new Error(`${p.item} has no craftable ready recipe`);
          for (const [item, n] of Object.entries(recipe.inputs)) {
            assert.ok((counts[item] ?? 0) >= n * p.count, `${p.item} lacks ${item}`);
            counts[item] -= n * p.count;
          }
          const gained = recipe.outputCount * p.count;
          counts[p.item] = (counts[p.item] ?? 0) + gained;
          state = { crafted: p.item, gained };
        } else if (call.skill === 'smelt') {
          counts[p.input] -= p.count; counts.coal -= Math.ceil(p.count / 8);
          counts[p.output] = (counts[p.output] ?? 0) + p.count;
          state = { output: p.output, input: p.input, inputLoaded: p.count, outputTaken: p.count,
            fuelName: 'coal', fuelLoaded: Math.ceil(p.count / 8), lockedFurnacePos: p.furnace };
        } else throw new Error(call.skill);
        return { ok: true, steps: [{ call, ok: true, state }] };
      },
    }),
  });
  assert.equal(result.status, 'success', result.reason);
  assert.ok(actions.indexOf('craft:wooden_pickaxe') < actions.indexOf('collect:cobblestone'));
  assert.ok(actions.indexOf('craft:stone_pickaxe') < actions.indexOf('collect:raw_iron'));
  assert.equal(result.modelCalls, 0);
});

test('engine uses one evidence-backed route revision and then resumes deterministic progress', async () => {
  const current = fixture();
  current.observations.push({ eventId: 'public-empty', query: 'find_blocks', queryKey: 'find_blocks:oak_log:16:64',
    outcome: 'known', origin: { dimension: current.position.dimension, pos: [0, 64, 0] } });
  let modelCalls = 0;
  const leaves = [];
  let safeReads = 0;
  const result = await runTaskEngine({
    client: { async call(route, body) {
      if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
      return {};
    } }, goal, deadlineAt: Date.now() + 5000,
    readFacts: async (_, options = {}) => {
      current.observations.push({ query: 'status', outcome: 'known' }, { query: 'inventory', outcome: 'known' });
      for (const request of options.getBlocks ?? []) {
        const eventId = `safe-read-${++safeReads}`;
        current.observations.push({ eventId, query: 'get_block', outcome: 'known',
          queryKey: `get_block:${request.pos.join(',')}:${request.dimension}` });
        current.blockObservations.push({ ...request, name: request.pos[1] < 64 ? 'stone' : 'air',
          sourceEventId: eventId, observedAt: Date.now() });
      }
      return current;
    },
    resolve: () => current.position.x === 0 && current.position.z === 0
      ? { status: 'blocked', reason: 'unresolved_route', tree: { item: 'oak_log' } }
      : { status: 'ready', leaf: { kind: 'craft', key: 'final-craft', item: 'iron_pickaxe', count: 1 } },
    requestReplan: async payload => {
      modelCalls++;
      assert.equal(payload.goal.output.item, 'iron_pickaxe');
      return JSON.stringify({ decision: 'choose_route', routeId: payload.routes[0].id });
    },
    execute: async ({ leaf }) => {
      leaves.push(leaf.kind);
      if (leaf.kind === 'navigate') {
        [current.position.x, current.position.y, current.position.z] = leaf.pos;
      } else { current.inventory.iron_pickaxe = 1; current.craftedThisRun.iron_pickaxe = 1; }
      return { ok: true, facts: current };
    },
  });
  assert.equal(result.status, 'success', result.reason);
  assert.equal(result.modelCalls, 1);
  assert.equal(modelCalls, 1);
  assert.deepEqual(leaves, ['navigate', 'craft']);
  assert.equal(result.exceptionFingerprints.length, 1);
});
