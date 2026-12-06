import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const loadGraph = () => import('../../src/competition/task-engine/demand-graph.js');
const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');
const loadController = () => import('../../src/competition/task-engine/async-controller.js');

const world = (inventory, pos = [0.5, 64, 0.5], at = 1000) => ({
  status: { dimension: 'overworld', pos, alive: true },
  inventory,
  equipped: new Set(),
  at,
});
const ledgerFor = async () => {
  const { createPlanLedger, parseGoal } = await loadLedger();
  return { ledger: createPlanLedger({ finalGoal: 'iron_pickaxe:1', now: () => 1000 }), root: parseGoal('iron_pickaxe:1') };
};
const site = (overrides = {}) => ({ id: 7, pos: [4, 64, 4], dimension: 'overworld', at: 900,
  items: { raw_iron: 3 }, ...overrides });

test('a lost demanded item prefers its drop site over re-mining', async () => {
  const { nextDemand } = await loadGraph();
  const { ledger, root } = await ledgerFor();
  const result = nextDemand(root, world({ stone_pickaxe: 1 }), ledger, { dropSites: [site()] });
  assert.equal(result?.goal.item, 'raw_iron');
  assert.equal(result.strategy.kind, 'pickup');
  assert.equal(result.strategy.site.id, 7);
});

test('an excluded site falls back to mining', async () => {
  const { nextDemand } = await loadGraph();
  const { ledger, root } = await ledgerFor();
  const result = nextDemand(root, world({ stone_pickaxe: 1 }), ledger,
    { dropSites: [site()], exclude: new Set([7]) });
  assert.equal(result?.strategy.kind, 'mine');
});

test('an expired site or an unrelated item never hijacks the demand', async () => {
  const { nextDemand } = await loadGraph();
  const { ledger, root } = await ledgerFor();
  const expired = nextDemand(root, world({ stone_pickaxe: 1 }), ledger, {
    dropSites: [site({ at: 1000 - 240000 - 1 })],
  });
  assert.equal(expired.strategy.kind, 'mine');
  const unrelated = nextDemand(root, world({ stone_pickaxe: 1 }), ledger, {
    dropSites: [site({ items: { dirt: 4 } })],
  });
  assert.equal(unrelated.strategy.kind, 'mine');
});

const task = { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} };
const scope = { worldId: 'demand-recovery', sessionId: 'player' };

// A death fixture that keeps the agent dead so the drop plan survives to the checkpoint.
function deathRun() {
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 20, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const stock = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1, crafting_table: 1,
    cooked_beef: 8, raw_iron: 3 };
  const death = { pos: [0.5, 20, 0.5], dropped_items_at: [0.5, 20, 0.5], t: 1000, cause: 'shot' };
  let statusCalls = 0;
  let deathEventSent = false;
  const client = { async call(route) {
    if (route === 'status') {
      statusCalls++;
      if (statusCalls > 6) return { ...status, alive: false, health: 0, last_death: death };
      return { ...status, last_death: death };
    }
    if (route === 'inventory') {
      return { items: Object.entries(stock).filter(([, count]) => count > 0)
        .map(([name, count]) => ({ name, count })) };
    }
    if (route === 'events') {
      if (statusCalls > 6) deathEventSent = true;
      return { events: deathEventSent ? [{ seq: 1, type: 'death', ...death }] : [], last_seq: deathEventSent ? 1 : 0 };
    }
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: 'air' };
    if (['posture', 'stop', 'chat', 'move_to', 'equip', 'control', 'dig', 'craft', 'place'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  return { client, stock };
}

function pickupRun(events) {
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 20, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const stock = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1, crafting_table: 1,
    cooked_beef: 8 };
  const client = { async call(route) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') {
      return { items: Object.entries(stock).filter(([, count]) => count > 0)
        .map(([name, count]) => ({ name, count })) };
    }
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: 'air' };
    if (['posture', 'stop', 'chat', 'move_to', 'equip', 'control', 'dig', 'craft', 'place'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  return { client, events };
}

test('a queued drop with the missing ore becomes a graph pickup instead of a new branch', async () => {
  const { runAsyncAchievementController } = await loadController();
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'demand-recovery-'));
  try {
    const first = deathRun();
    await runAsyncAchievementController({
      client: first.client, task, scope, directory,
      signal: AbortSignal.timeout(1500),
      budget: { deadlineAt: Date.now() + 1500 },
      jev: {},
      trace: () => {},
    });
    const checkpoint = path.join(directory, 'checkpoint.json');
    const saved = JSON.parse(fs.readFileSync(checkpoint, 'utf8'));
    assert.equal(saved.deathDrops.sites.length, 1, 'the death must queue a drop site');
    // The ore is the only demanded item on the site: no tool/gear priority applies.
    saved.deathDrops.sites[0].items = { raw_iron: 3 };
    fs.writeFileSync(checkpoint, JSON.stringify(saved));

    const { client, events } = pickupRun([]);
    const abort = new AbortController();
    await runAsyncAchievementController({
      client, task, scope, directory,
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]),
      budget: { deadlineAt: Date.now() + 5000 },
      jev: {},
      trace: (event, data) => {
        events.push([event, data]);
        if (event === 'demand_pickup_selected') abort.abort();
      },
    });
    const pickup = events.find(([event]) => event === 'demand_pickup_selected');
    assert.ok(pickup, `expected the graph to select the drop site, got ${events.map(([event]) => event).join(',')}`);
    assert.equal(pickup[1].goal, 'raw_iron:3');
    assert.equal(events.some(([event]) => event === 'iron_branch_started'), false,
      'a recoverable ore must not re-open mining');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});