#!/usr/bin/env node
// Explicit, destructive LIVE acceptance on the isolated local fixture. No LLM.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { CompetitionClient, executePlan, executeRuntimeSkill } from '../src/competition/adapter.js';
import { SKILL_NAMES } from '../src/skills/schema.js';
import { FixtureAdmin, loadFixtureConfig, fixtureError, FIXTURE_PATHS, FIXTURE_USER, REPO_ROOT, ARENA } from '../src/competition/fixture-admin.js';

const xyz = pos => ({ x: pos[0], y: pos[1], z: pos[2] });
const counts = items => (items || []).reduce((out, item) => {
  out[item.name] = (out[item.name] || 0) + item.count; return out;
}, {});
const n = (inventory, name) => inventory[name] || 0;
const distance = (position, target) => position ? Math.hypot(position.x - target[0], position.y - target[1], position.z - target[2]) : Infinity;
const sameCounts = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].every(key => n(a, key) === n(b, key));
const total = inventory => Object.values(inventory).reduce((sum, value) => sum + value, 0);
function requireScene(condition, code) { if (!condition) throw fixtureError(code); }
const observed = (label, position, name) => ({ label, position, name });
const chest = (label, position) => observed(label, position, 'chest');

// Stable CLI order. Every scene resets its own initial conditions; --case can
// select any subset. Logout is also attempted unconditionally in final cleanup.
const CASES = [
  { name: 'basic', timeoutMs: 180000, origin: [4.5, 100, 4.5],
    inventory: { iron_axe: 1, cobblestone: 2 },
    blocks: [chest('delivery', [4, 100, 7]), observed('table', [6, 100, 7], 'crafting_table'),
      ...[0, 1, 2].map(i => observed(`log${i}`, [8, 100 + i, 4], 'oak_log')),
      observed('placement', [8, 100, 5], 'air')],
    cow: [13.5, 100, 6.5],
    expectedEffect: 'Observe; move by coordinates, block and cow; collect three logs; craft three recipes into 12 planks; equip; place; deliver eight planks.',
    knownLimits: ['Exposed wood and a stationary fixture cow; no dangerous travel or buried collection.'],
    async run(t) {
      await t.plan('observe', {}, 'Fresh live world observation');
      await t.plan('goto', { ...xyz([6.5, 100, 4.5]), range: 0 }, 'Walk to a different supported cell');
      const coordinatePosition = (await t.snapshot()).position;
      await t.plan('goto', { block: 'crafting_table', maxDistance: 20, range: 2 }, 'Approach the placed table');
      const blockPosition = (await t.snapshot()).position;
      await t.plan('goto', { entity: 'cow', maxDistance: 20, range: 2 }, 'Approach the stationary fixture cow');
      const entityPosition = (await t.snapshot()).position;
      await t.plan('collect', { block: 'oak_log', count: 3, maxDistance: 20, finishTree: false }, 'Gain three real logs');
      const collected = counts((await t.snapshot()).inventory);
      await t.plan('craft', { item: 'oak_planks', count: 3 }, 'Consume three logs and gain 12 planks');
      const crafted = counts((await t.snapshot()).inventory);
      await t.plan('equip', { item: 'iron_axe', destination: 'hand' }, 'Hold the supplied axe');
      const held = (await t.client.call('inventory')).held;
      await t.plan('place', { block: 'cobblestone', ...xyz([8, 100, 5]) }, 'Place one cobblestone at the supported target');
      await t.plan('deposit', { items: [{ name: 'oak_planks', count: 8 }], maxDistance: 20 }, 'Deliver eight planks to the only chest');
      const after = await t.post();
      t.check('Movement targets reached', distance(coordinatePosition, [6.5, 100, 4.5]) <= 1
        && distance(blockPosition, [6, 100, 7]) <= 3 && distance(entityPosition, t.scene.cow) <= 3.5,
      { coordinatePosition, blockPosition, entityPosition });
      t.check('Collection and recipe count have real deltas', n(collected, 'oak_log') === 3
        && n(crafted, 'oak_log') === 0 && n(crafted, 'oak_planks') === 12, { collected, crafted });
      t.check('Equipment and placement observed', held?.name === 'iron_axe'
        && after.blocks.placement.name === 'cobblestone' && n(after.counts, 'cobblestone') === 1, { held, block: after.blocks.placement });
      t.check('Chest delivery observed', n(after.chests.delivery, 'oak_planks') === 8 && n(after.counts, 'oak_planks') === 4,
        { chest: after.chests.delivery, inventory: after.counts });
    } },
  { name: 'smelt', timeoutMs: 120000, origin: [4.5, 100, 4.5],
    inventory: { raw_iron: 2, coal: 1 }, blocks: [observed('furnace', [6, 100, 4], 'furnace')],
    expectedEffect: 'Operate a real furnace and retrieve one iron ingot from supplied raw iron and fuel.',
    knownLimits: ['Preplaced empty furnace; furnace crafting and multi-batch fuel accounting are not covered here.'],
    async run(t) {
      await t.plan('smelt', { input: 'raw_iron', output: 'iron_ingot', count: 1, fuel: 'coal',
        furnace: xyz([6, 100, 4]), maxDistance: 12, waitTimeoutMs: 45000 }, 'Retrieve an actual smelted ingot');
      const after = await t.post();
      t.check('Smelted ingot retrieved and input consumed', n(after.counts, 'iron_ingot') >= 1
        && n(after.counts, 'raw_iron') < 2 && n(after.counts, 'coal') === 0,
      { before: t.record.initial.counts, after: after.counts });
    } },
  { name: 'consume_flee', timeoutMs: 100000, origin: [24.5, 100, 16.5],
    inventory: { cooked_beef: 2 }, blocks: [],
    expectedEffect: 'Consume food while actually hungry, then move away from an explicit safe source.',
    knownLimits: ['Hunger setup briefly uses easy with mob spawning disabled; execution is peaceful.',
      'Explicit-position flee only; nearest_hostile, pursuit and reactive hostile escape remain unverified.'],
    async prepare(t) {
      t.record.hungerSetup = await t.admin.depleteFood(t.client);
      t.record.initial.snapshot = await t.snapshot();
      t.record.initial.status = await t.client.call('status');
      requireScene(Number.isFinite(t.record.initial.status.food) && t.record.initial.status.food < 20, 'initial_food_not_below_twenty');
    },
    async run(t) {
      // Re-read immediately before the consume call; a full hunger no-op cannot pass.
      const foodBefore = (await t.client.call('status')).food;
      requireScene(Number.isFinite(foodBefore) && foodBefore < 20, 'consume_would_be_full_food_noop');
      await t.plan('consume', { item: 'cooked_beef' }, 'Eat one beef and increase actual food');
      const consumed = await t.client.call('status');
      const consumedInventory = counts((await t.client.call('inventory')).items);
      const start = (await t.snapshot()).position;
      const source = [20.5, 100, 16.5];
      await t.plan('flee', { from: xyz(source), distance: 8 }, 'Increase separation from the explicit source');
      const after = await t.post();
      t.check('Hungry food consumption observed', consumed.food > foodBefore && n(consumedInventory, 'cooked_beef') === 1,
        { foodBefore, foodAfter: consumed.food, inventoryAfterConsumption: consumedInventory });
      t.check('Flee changed position away from source', distance(after.snapshot.position, source) >= distance(start, source) + 6
        && distance(after.snapshot.position, [start.x, start.y, start.z]) >= 6,
      { start, source, end: after.snapshot.position });
    } },
  ...['fish_until', 'fish_and_deposit'].map(name => ({ name, timeoutMs: 240000, origin: [10.5, 100, 5.5],
    inventory: { fishing_rod: 1 }, pool: true,
    blocks: [chest('delivery', [9, 100, 3]), chest('decoy', [12, 100, 4]),
      observed('waterSurface', [10, 99, 10], 'water'), observed('waterMiddle', [10, 98, 10], 'water'),
      observed('waterBottom', [10, 97, 10], 'water'), observed('poolFloor', [10, 96, 10], 'stone'),
      observed('openSky', [10, 112, 10], 'air')],
    expectedEffect: name === 'fish_until' ? 'Catch real loot into inventory with a Lure III / Luck III rod.'
      : 'Catch real loot and deliver its exact deltas to the designated chest, leaving the nearer decoy empty.',
    knownLimits: ['Open-sky 7x7 pool, three water blocks deep, stone bank; max two attempts of 90 seconds each.',
      'Random catch type is accepted; a zero catch, timeout or partial execution error is a failure.'],
    async prepare(t) {
      const rod = t.record.initial.inventory.items.find(item => item.name === 'fishing_rod');
      t.record.rod = rod;
      await t.client.call('look', { x: 10.5, y: 99, z: 10.5 });
    },
    async run(t) {
      const params = { catches: 1, maxAttempts: 2, attemptTimeoutMs: 90000, pickupTimeoutMs: 8000,
        ...(name === 'fish_and_deposit' ? { depositChest: xyz([9, 100, 3]), depositRod: false, depositMaxDistance: 20 } : {}) };
      const result = await t.plan(name, params, name === 'fish_until' ? 'Observe caught inventory delta'
        : 'Deliver actual caught deltas to the exact chest');
      const after = await t.post();
      const caught = result?.caughtCounts || {};
      const received = name === 'fish_until' ? after.counts : after.chests.delivery;
      t.check('Real catch and destination inventory observed', total(caught) > 0
        && Object.entries(caught).every(([item, count]) => n(received, item) - (name === 'fish_until' ? n(t.record.initial.counts, item) : 0) >= count),
      { caught, received, execution: result });
      t.check('Rod retained and decoy untouched', n(after.counts, 'fishing_rod') >= 1 && total(after.chests.decoy) === 0
        && (name === 'fish_until' || Object.entries(caught).every(([item]) => n(after.counts, item) === n(t.record.initial.counts, item))),
      { inventory: after.counts, decoy: after.chests.decoy, delivery: after.chests.delivery });
    } })),
  { name: 'mining', timeoutMs: 180000, origin: [4.5, 100, 4.5], inventory: { stone_pickaxe: 1 },
    blocks: [chest('delivery', [3, 100, 7]), chest('decoy', [9, 100, 6]),
      observed('coal', [7, 100, 4], 'coal_ore'), observed('iron', [10, 100, 4], 'iron_ore')],
    expectedEffect: 'Mine one exposed coal ore, then mine iron and return its raw-iron delta to the designated chest.',
    knownLimits: ['Ready stone pickaxe and exposed ore; progression is tested separately.'],
    async run(t) {
      await t.plan('mine_until', { ores: ['coal_ore'], count: 1, maxAttempts: 3, maxDistance: 20 }, 'Gain coal from the fixture ore');
      const coalInventory = counts((await t.snapshot()).inventory);
      await t.plan('mine_and_return', { ores: ['iron_ore'], count: 1, maxAttempts: 3, maxDistance: 20,
        returnChest: xyz([3, 100, 7]), returnRange: 2, returnMaxDistance: 24, depositMaxDistance: 24,
        depositMinedItems: true }, 'Mine iron, return, and deposit only the mined raw iron');
      const after = await t.post();
      t.check('Both ores physically mined', n(coalInventory, 'coal') >= 1 && after.blocks.coal.name === 'air'
        && after.blocks.iron.name === 'air', { coalInventory, coal: after.blocks.coal, iron: after.blocks.iron });
      t.check('Returned mined deltas to exact chest', n(after.chests.delivery, 'raw_iron') >= 1 && total(after.chests.decoy) === 0
        && n(after.counts, 'raw_iron') === 0 && n(after.counts, 'coal') >= 1
        && distance(after.snapshot.position, [3, 100, 7]) <= 4,
      { inventory: after.counts, delivery: after.chests.delivery, decoy: after.chests.decoy, position: after.snapshot.position });
    } },
  { name: 'progression', timeoutMs: 300000, origin: [4.5, 100, 4.5], inventory: { oak_log: 8 },
    blocks: [observed('table', [6, 100, 6], 'crafting_table'),
      ...[7, 8, 9, 10, 11, 12].map(x => observed(`stone${x}`, [x, 100, 4], 'stone')),
      observed('iron', [12, 100, 7], 'iron_ore')],
    expectedEffect: 'Starting without any pickaxe, craft wooden then stone tools, mine real stone prerequisites, and finally obtain raw iron.',
    knownLimits: ['Supplied logs and preplaced table; higher iron/diamond tool progression and field-kit packing remain unverified.'],
    async run(t) {
      requireScene(!Object.keys(t.record.initial.counts).some(item => item.endsWith('_pickaxe')), 'progression_already_has_pickaxe');
      const result = await t.plan('mine_with_progression', { ores: ['iron_ore'], count: 1, maxAttempts: 4,
        maxDistance: 24, prepMaxAttempts: 16, prepMaxDistance: 24, equipCraftedTools: true },
      'Bootstrap missing wooden and stone pickaxes before harvesting iron');
      const after = await t.post();
      t.check('Actual prerequisite tool progression occurred', n(after.counts, 'wooden_pickaxe') >= 1
        && n(after.counts, 'stone_pickaxe') >= 1 && n(after.counts, 'oak_log') < 8
        && Object.entries(after.blocks).some(([label, block]) => label.startsWith('stone') && block.name === 'air'),
      { before: t.record.initial.counts, after: after.counts, result });
      t.check('Iron goal harvested after progression', n(after.counts, 'raw_iron') >= 1 && after.blocks.iron.name === 'air',
        { iron: after.blocks.iron, inventory: after.counts });
    } },
  { name: 'excavate', timeoutMs: 180000, origin: [24.5, 100, 18.5], inventory: { iron_pickaxe: 1 },
    volume: { from: [20, 90, 10], to: [35, 99, 25] },
    blocks: [observed('firstStep', [25, 99, 18], 'stone'), observed('secondStep', [26, 98, 18], 'stone'),
      observed('thirdStep', [27, 97, 18], 'stone'), observed('endSupport', [27, 96, 18], 'stone')],
    expectedEffect: 'Excavate three staircase steps from feet Y100 to Y97, keep end support, and retrace the recorded route to the surface.',
    knownLimits: ['Dry stone volume and eastward descent; fluids, hazards, early ore stop and deep shafts are not covered.'],
    async run(t) {
      await t.plan('equip', { item: 'iron_pickaxe' }, 'Hold a suitable excavation tool');
      const descent = await t.plan('excavate_shaft', { targetY: 97, direction: 'east', maxDepth: 3, hazardScanDepth: 1 },
        'Dig and descend three actual supported steps');
      const below = await t.post();
      const support = await t.client.call('get_block', { pos: [Math.floor(below.snapshot.position.x),
        Math.floor(below.snapshot.position.y) - 1, Math.floor(below.snapshot.position.z)] });
      t.check('Three-step descent and intact support observed', Math.abs(below.snapshot.position.y - 97) < 0.25
        && Math.floor(below.snapshot.position.x) === 27 && Math.floor(below.snapshot.position.z) === 18
        && ['firstStep', 'secondStep', 'thirdStep'].every(label => below.blocks[label].name === 'air')
        && below.blocks.endSupport.name === 'stone' && support.name === 'stone',
      { descent, position: below.snapshot.position, blocks: below.blocks, support });
      await t.plan('excavate_shaft', { targetY: 97, returnToSurface: true }, 'Use the same session escape trail to return');
      const returned = await t.post();
      t.check('Recorded route returned to surface', distance(returned.snapshot.position, t.scene.origin) <= 1.5
        && Math.abs(returned.snapshot.position.y - 100) < 0.25 && returned.snapshot.http.alive,
      { position: returned.snapshot.position, runtimeState: sanitized(t.state) });
    } },
  { name: 'workstation', timeoutMs: 140000, origin: [4.5, 100, 4.5],
    inventory: { crafting_table: 1, furnace: 1, stone_pickaxe: 1 },
    blocks: [observed('portableTable', [6, 100, 4], 'air'), observed('portableFurnace', [6, 100, 6], 'air')],
    expectedEffect: 'Place portable table/furnace, then recover both using shared session provenance rather than supplied break coordinates.',
    knownLimits: ['Recovery of fixtures placed by this session only; existing third-party workstations are not authorized or exercised.'],
    async run(t) {
      for (const [workstation, pos] of [['crafting_table', [6, 100, 4]], ['furnace', [6, 100, 6]]]) {
        await t.runtime('place_workstation', { workstation, action: 'place', ...xyz(pos), searchRadius: 0, verticalRadius: 0 },
          `Place a real ${workstation} and record its origin`);
      }
      const placed = await t.post();
      t.record.provenanceAfterPlace = sanitized(t.state);
      t.check('Both portable workstations placed', placed.blocks.portableTable.name === 'crafting_table'
        && placed.blocks.portableFurnace.name === 'furnace' && n(placed.counts, 'crafting_table') === 0
        && n(placed.counts, 'furnace') === 0, { blocks: placed.blocks, inventory: placed.counts });
      for (const workstation of ['crafting_table', 'furnace']) {
        await t.runtime('place_workstation', { workstation, action: 'break_and_carry' },
          `Resolve ${workstation} from session provenance and recover it`);
      }
      const after = await t.post();
      t.check('Recovered both through session provenance', after.blocks.portableTable.name === 'air'
        && after.blocks.portableFurnace.name === 'air' && n(after.counts, 'crafting_table') === 1 && n(after.counts, 'furnace') === 1,
      { blocks: after.blocks, inventory: after.counts, provenance: sanitized(t.state) });
    } },
  { name: 'build_dryrun', timeoutMs: 60000, origin: [4.5, 100, 4.5], inventory: { cobblestone: 1 },
    blocks: [observed('target', [6, 100, 4], 'air'), observed('support', [6, 99, 4], 'stone'),
      observed('neighbor', [7, 100, 4], 'air')],
    expectedEffect: 'Validate a one-block build/BOM with dryRun:true while leaving world and inventory unchanged.',
    knownLimits: ['Dry-run runtime validation only. Actual construction is deliberately uncovered.',
      'build_from_schematic uses executePlan because the schema exposes it as advisor-callable dry-run-only. No planner/model is used.'],
    async run(t) {
      const result = await t.plan('build_from_schematic', { dryRun: true, anchor: xyz([6, 100, 4]),
        blocks: [{ name: 'cobblestone', offset: { x: 0, y: 0, z: 0 } }] }, 'Validate one placement without executing it');
      const after = await t.post();
      t.check('Dry-run produced a real validation result', result?.dryRun === true && result.ok === true,
        { validation: result });
      t.check('World and inventory unchanged', sameCounts(after.counts, t.record.initial.counts)
        && Object.entries(after.blocks).every(([label, block]) => block.name === t.record.initial.blocks[label].name),
      { before: t.record.initial.counts, after: after.counts, blocks: after.blocks });
    } },
  { name: 'recover_drops', timeoutMs: 90000, origin: [4.5, 100, 4.5], inventory: {},
    blocks: [], drops: [10.5, 100.2, 4.5],
    expectedEffect: 'Move to a tagged summoned item stack and pick up three apples with runtime recover_drops.',
    knownLimits: ['Pickup path ONLY: summoned items do not exercise actual death, respawn, last-death state or post-death lifecycle.'],
    async prepare(t) {
      t.record.initial.entities = await t.client.call('get_entities', { radius: 16, types: ['item'] });
      requireScene(t.record.initial.entities.entities.some(entity => entity.name === 'item'), 'fixture_drop_not_observed');
    },
    async run(t) {
      const result = await t.runtime('recover_drops', { ...xyz([10.5, 100, 4.5]),
        dimension: t.record.initial.snapshot.position.dimension, range: 0.4, waitMs: 4000, settleMs: 500 },
      'Reach and actually collect the tagged apple stack');
      const after = await t.post();
      const items = await t.client.call('get_entities', { radius: 16, types: ['item'] });
      t.check('Summoned stack picked up', n(after.counts, 'apple') === 3 && !items.entities.some(entity => entity.name === 'item'),
        { inventory: after.counts, remainingItems: items, result });
    } },
  { name: 'logout', timeoutMs: 60000, origin: [4.5, 100, 4.5], inventory: {}, blocks: [],
    expectedEffect: 'Execute runtime logout and observe that the fixture player disconnects.',
    knownLimits: ['Clean authenticated operator logout; forced network failure is not covered.'],
    async run(t) {
      await t.runtime('logout', { reason: 'competition-live-fixture-cleanup' }, 'Disconnect the authenticated fixture session');
      let players;
      const deadline = Date.now() + 10000;
      do {
        players = await t.admin.players({ allowEmpty: true });
        if (!players.length) break;
        await delay(250);
      } while (Date.now() < deadline);
      t.record.actual = { onlinePlayers: players, authenticatedSessionClosed: !t.client.token };
      t.check('Runtime logout observed on Minecraft server', players.length === 0 && !t.client.token, t.record.actual);
    } },
];

const args = process.argv.slice(2);
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`;
const reportPath = path.join(REPO_ROOT, 'reports/competition-skills', runId, 'report.json');
const secrets = new Set();
const report = {
  schemaVersion: 1, runId, startedAt: new Date().toISOString(), mode: 'LIVE', cloudRequests: 0,
  fixture: { configPaths: FIXTURE_PATHS, api: 'http://127.0.0.1:18901/api/v1', minecraft: '127.0.0.1:25566',
    rcon: '127.0.0.1:25576', version: 'vanilla 1.21.11', username: FIXTURE_USER, arena: ARENA,
    setupOrigin: 'Authorized RCON initial inventories/world in the separate skill-test-world; never original user world.' },
  knownLimits: ['These are controlled live scenes, not general survival guarantees.',
    'Hostile-source flee, actual death/respawn recovery, live building and cloud planning are not covered.',
    'No-op branches are not credited as demonstrated skill effects.'],
  scenes: [], cleanup: {}, ok: false,
};
let client, admin;

function sanitized(value) {
  const json = JSON.stringify(value, (key, item) => /password|token|authorization|secret/i.test(key) ? undefined : item);
  if (json === undefined) return null;
  let clean = json;
  for (const secret of secrets) if (secret) clean = clean.split(JSON.stringify(secret).slice(1, -1)).join('[REDACTED]');
  return JSON.parse(clean);
}
function save() {
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  fs.writeFileSync(reportPath, JSON.stringify(sanitized(report), null, 2) + '\n');
}
function code(error) { return /^[a-z0-9_]{1,100}$/i.test(error?.code || '') ? error.code : 'fixture_failed'; }

function scopedClient(raw, scope) {
  return new Proxy(raw, {
    get(target, key, receiver) {
      if (key !== 'call') return Reflect.get(target, key, receiver);
      return (route, body, options = {}) => {
        requireScene(!scope.closed && Date.now() < scope.deadline, 'scene_timeout');
        return target.call(route, body, { ...options,
          timeoutMs: Math.max(1, Math.min(options.timeoutMs ?? target.timeoutMs, scope.deadline - Date.now())),
          signal: options.signal ? AbortSignal.any([scope.abort.signal, options.signal]) : scope.abort.signal });
      };
    },
  });
}

async function capture(live, scene) {
  // Capture position BEFORE chest inspection, which may pathfind to open a GUI.
  const snapshot = await live.settledSnapshot();
  const status = await live.call('status');
  const inventory = await live.call('inventory');
  const blocks = {};
  for (const spec of scene.blocks || []) blocks[spec.label] = await live.call('get_block', { pos: spec.position });
  const chests = {};
  for (const spec of (scene.blocks || []).filter(spec => spec.name === 'chest')) {
    const view = await live.call('window_view', { target: { pos: spec.position } });
    requireScene(Array.isArray(view.sections?.container), 'chest_contents_unavailable');
    chests[spec.label] = counts(view.sections.container);
  }
  return { snapshot, status, inventory, counts: counts(inventory.items), blocks, chests,
    observationNote: 'Snapshot/status precede chest GUI reads; those read-only inspections may move the bot.' };
}

async function runScene(scene) {
  const record = { name: scene.name, outcome: 'unverified', timeoutMs: scene.timeoutMs,
    startedAt: new Date().toISOString(), declaredSetup: { origin: scene.origin, inventory: scene.inventory,
      blocks: scene.blocks, cow: scene.cow, pool: scene.pool, volume: scene.volume, drops: scene.drops },
    expectedEffect: scene.expectedEffect, knownLimits: scene.knownLimits || [],
    initial: null, calls: [], actualPostconditions: [], stage: 'setup' };
  report.scenes.push(record);
  const scope = { closed: false, deadline: Date.now() + scene.timeoutMs, abort: new AbortController() };
  const live = scopedClient(client, scope);
  admin.beginScene(scope.deadline);
  // Each scene resets the world, so session state (owned workstations, escape
  // trail, deposit lock) must start fresh too. It persists only within a scene:
  // excavate's descent and return share one trail, workstation's place and
  // break_and_carry share one provenance. A module-level state leaked the
  // progression scene's workstations into later scenes (ambiguous_workstation).
  const sceneState = {};
  let timer;
  const t = {
    scene, record, client: live, state: sceneState, admin,
    snapshot: () => live.settledSnapshot(),
    check(label, passed, actual) { record.actualPostconditions.push({ label, outcome: passed ? 'passed' : 'failed', actual }); },
    async post() { const result = await capture(live, scene); record.actual = result; return result; },
    async execute(kind, skill, params, expectedEffect) {
      record.stage = 'execution';
      const call = { skill, params };
      const attempt = { kind, call, expectedEffect, startedAt: new Date().toISOString(), outcome: 'unverified' };
      record.calls.push(attempt);
      const options = { state: sceneState, signal: scope.abort.signal, timeoutMs: Math.max(1, scope.deadline - Date.now()) };
      try {
        const result = kind === 'runtime' ? await executeRuntimeSkill(live, call, options) : await executePlan(live, [call], options);
        attempt.result = sanitized(result);
        attempt.outcome = result.ok === true ? 'passed' : 'failed';
        requireScene(result.ok === true, 'skill_execution_failed');
        return kind === 'runtime' ? result.state : result.steps?.at(-1)?.state;
      } catch (error) { attempt.outcome = 'failed'; attempt.error = code(error); throw error; }
      finally { attempt.elapsedMs = Date.now() - Date.parse(attempt.startedAt); }
    },
    plan(skill, params, expected) { return this.execute('plan', skill, params, expected); },
    runtime(skill, params, expected) { return this.execute('runtime', skill, params, expected); },
  };
  try {
    await Promise.race([(async () => {
      await live.call('stop', {});
      await admin.reset(scene.origin);
      if (scene.pool) await admin.pool();
      if (scene.volume) await admin.fill(scene.volume.from, scene.volume.to, 'stone');
      for (const spec of scene.blocks || []) if (spec.name !== 'air') await admin.block(spec.position, spec.name);
      for (const [item, count] of Object.entries(scene.inventory)) if (item !== 'fishing_rod') await admin.give(item, count);
      if (scene.inventory.fishing_rod) await admin.fishingRod(live);
      if (scene.cow) await admin.spawnCow(scene.cow);
      if (scene.drops) await admin.spawnDrops(scene.drops);
      record.initial = await capture(live, scene);
      // Undo any observation-only movement before recording the execution origin.
      await admin.teleport(scene.origin);
      record.initial.snapshot = await live.settledSnapshot();
      record.initial.status = await live.call('status');
      requireScene(record.initial.status.username === FIXTURE_USER && record.initial.snapshot.http.ready
        && record.initial.snapshot.http.alive && !record.initial.snapshot.hazardFlags.falling
        && !record.initial.snapshot.http.inLava && !record.initial.snapshot.http.onFire
        && record.initial.snapshot.nearbyHostiles.every(entity => entity.distance > 16), 'unsafe_initial_status');
      requireScene(sameCounts(record.initial.counts, scene.inventory), 'initial_inventory_mismatch');
      requireScene(Object.entries(record.initial.blocks).every(([label, block]) => block.name === scene.blocks.find(spec => spec.label === label).name), 'initial_blocks_mismatch');
      requireScene(Object.values(record.initial.chests).every(items => total(items) === 0), 'initial_chest_not_empty');
      if (scene.prepare) await scene.prepare(t);
      await scene.run(t);
      record.stage = 'verification';
      requireScene(record.actualPostconditions.length > 0, 'scene_has_no_postconditions');
      record.outcome = record.actualPostconditions.every(check => check.outcome === 'passed') ? 'passed' : 'failed';
    })(), new Promise((_, reject) => { timer = setTimeout(() => {
      scope.abort.abort(); reject(fixtureError('scene_timeout'));
    }, scene.timeoutMs); })]);
  } catch (error) {
    record.outcome = 'failed'; record.failure = { stage: record.stage, code: code(error) };
    if (error.code === 'scene_timeout' || scope.abort.signal.aborted) record.timedOut = true;
  } finally {
    clearTimeout(timer); scope.closed = true; scope.abort.abort();
    record.adminCommands = admin.receipts(); record.runtimeState = sanitized(sceneState);
    record.finishedAt = new Date().toISOString(); record.elapsedMs = Date.now() - Date.parse(record.startedAt);
    save();
    console.log(JSON.stringify({ scene: scene.name, outcome: record.outcome, failure: record.failure, report: reportPath }));
  }
  return record;
}

try {
  let selected;
  if (args.length === 0) selected = CASES;
  else {
    requireScene(args.length === 2 && args[0] === '--case', 'usage_expected_case_comma_separated_names');
    const names = args[1].split(',');
    requireScene(names.length > 0 && names.every(name => CASES.some(scene => scene.name === name)), 'unknown_fixture_case');
    selected = CASES.filter(scene => names.includes(scene.name));
  }
  report.selectedCases = selected.map(scene => scene.name);
  report.availableCases = CASES.map(scene => scene.name);
  const config = loadFixtureConfig();
  secrets.add(config.password); secrets.add(config.rcon.password);
  admin = new FixtureAdmin();
  await admin.connect(config);
  await admin.players({ allowEmpty: true });
  client = new CompetitionClient({ baseUrl: config.baseUrl, timeoutMs: 15000 });
  const login = await client.login(config.username, config.password);
  secrets.add(client.token);
  requireScene(login.botUsername === FIXTURE_USER, 'fixture_login_username_mismatch');
  await client.waitReady({ timeoutMs: 60000 });
  await admin.players();
  for (const scene of selected) {
    const result = await runScene(scene);
    if (result.timedOut) {
      for (const skipped of selected.slice(selected.indexOf(scene) + 1)) report.scenes.push({ name: skipped.name,
        outcome: 'unverified', reason: 'previous_scene_timed_out_no_further_world_mutation' });
      break;
    }
  }
} catch (error) { report.failure = { code: code(error) }; }
finally {
  if (client?.token) {
    try { await client.call('stop', {}, { timeoutMs: 4000 }); report.cleanup.stop = 'passed'; }
    catch (error) { report.cleanup.stop = { outcome: 'failed', code: code(error) }; }
    try { await client.logout(); report.cleanup.logout = 'passed'; }
    catch (error) { report.cleanup.logout = { outcome: 'failed', code: code(error) }; }
  } else report.cleanup.logout = 'already_logged_out_or_not_logged_in';
  admin?.close();
  report.coverage = Object.fromEntries(SKILL_NAMES.map(skill => {
    const attempts = report.scenes.flatMap(scene => (scene.calls || []).filter(call => call.call.skill === skill).map(call => ({ scene: scene.name,
      callOutcome: call.outcome, sceneOutcome: scene.outcome })));
    return [skill, { outcome: !attempts.length ? 'unverified' : attempts.some(attempt => attempt.callOutcome === 'passed' && attempt.sceneOutcome === 'passed') ? 'passed' : 'failed', attempts }];
  }));
  report.ok = !report.failure && report.scenes.length > 0 && report.scenes.every(scene => scene.outcome === 'passed')
    && !Object.values(report.cleanup).some(value => value?.outcome === 'failed');
  report.finishedAt = new Date().toISOString(); report.elapsedMs = Date.now() - Date.parse(report.startedAt);
  save();
  console.log(JSON.stringify({ ok: report.ok, scenes: report.scenes.map(({ name, outcome }) => ({ name, outcome })), report: reportPath }));
  process.exitCode = report.ok ? 0 : 1;
}
