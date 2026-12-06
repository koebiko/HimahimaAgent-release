import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runTaskEngineMainline } from '../../benchmarks/minecraft/src/task-engine-agent.js';
import { CompetitionClient } from '../src/competition/adapter.js';
import { FIXTURE_TAG, FixtureAdmin, FixtureRcon, loadFixtureConfig, REPO_ROOT } from '../src/competition/fixture-admin.js';
import { navigationIdle } from '../src/competition/task-engine/api-navigation.js';
import { ironCenter } from '../src/competition/task-engine/iron-expedition.js';
import { IRON_EXPEDITION_RECIPES } from '../src/competition/task-engine/plan-ledger.js';

const config = loadFixtureConfig();
const api = new CompetitionClient(config);
const admin = new FixtureAdmin();
const rcon = new FixtureRcon();
const origin = [22.5, 100, 26.5];
const armor = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'];
const scenarios = ['solid', 'cave'];
const selected = process.argv.slice(2);
assert.ok(selected.every(name => scenarios.includes(name)), 'unknown iron fixture');

async function setBlock(pos, block) {
  assert.match(await rcon.command(`setblock ${pos.join(' ')} minecraft:${block}`), /Changed the block|Could not set the block/i);
}

async function prepareScene(name) {
  admin.beginScene(Date.now() + 45000);
  await api.call('stop', {});
  await admin.reset(origin);
  await admin.fill([0, 90, 0], [48, 98, 32], 'stone');
  if (name === 'solid') {
    for (const [x, z] of [[25, 25], [26, 25], [25, 28], [26, 28], [29, 28]]) {
      for (let y = 100; y <= 103; y++) await admin.block([x, y, z], 'oak_log');
    }
    for (const [x, z] of [[21, 25], [21, 27], [23, 27], [22, 28], [24, 26], [20, 26], [20, 24], [19, 26]]) {
      assert.match(await rcon.command(`summon minecraft:pig ${x + 0.5} 100 ${z + 0.5} {Tags:["${FIXTURE_TAG}"],NoAI:1b,PersistenceRequired:1b}`), /Summoned/);
    }
    await admin.fill([23, 100, 23], [26, 100, 24], 'stone');
    for (let x = 20; x <= 26; x++) await admin.block([x, 100, 29], 'coal_ore');
  } else {
    for (const item of ['stone_pickaxe', 'stone_sword', 'stone_axe', 'stone_shovel', 'crafting_table', 'furnace']) {
      await admin.give(item, 1);
    }
    for (const [item, count] of [['stick', 12], ['oak_log', 8], ['cooked_porkchop', 8], ['torch', 16], ['coal', 8]]) {
      await admin.give(item, count);
    }
  }
  // Fill side walls with enough ore across the expected working area.
  for (let step = name === 'cave' ? 3 : 2; step <= 8; step++) {
    const y = 100 - step;
    const z = 26 - step;
    if (name === 'solid') {
      assert.match(await rcon.command(`fill 17 ${y} ${z} 31 ${y} ${z + 3} minecraft:iron_ore`), /Successfully filled|No blocks were filled/i);
      continue;
    }
    const widths = [21, 23];
    for (const x of widths) {
      for (const height of [y, y + 1]) await setBlock([x, height, z], 'iron_ore');
    }
  }
  if (name === 'cave') {
    for (let x = 23; x <= 27; x++) {
      for (const y of [98, 99]) await setBlock([x, y, 24], 'cave_air');
      for (const y of [98, 99]) await setBlock([x, y, 23], 'iron_ore');
    }
    // A hazardous adjacent column at the next stair edge forces a turn.
    await setBlock([22, 96, 21], 'lava');
    for (let offset = 1; offset <= 6; offset++) {
      const y = 97 - offset;
      for (const z of [22, 23, 24]) {
        for (const height of [y, y + 1]) await setBlock([22 - offset, height, z], 'iron_ore');
      }
    }
  }
}

await admin.connect(config);
const results = [];
try {
  await rcon.connect(config.rcon);
  assert.match(await rcon.command('list'), /There are 0 of a max of \d+ players online:\s*$/i);
  await api.login(config.username, config.password);
  await api.waitReady({ timeoutMs: 15000, pollMs: 100 });
  for (const name of scenarios.filter(scene => !selected.length || selected.includes(scene))) {
    await prepareScene(name);
    const events = [];
    let firstFood;
    let navigationModelCalls = 0;
    const originalCall = api.call.bind(api);
    const observedApi = { async call(route, body, options) {
      const result = await originalCall(route, body, options);
      if (route === 'inventory') {
        if (!firstFood && result.items.some(item => /^cooked_/.test(item.name))) {
          firstFood = Date.now();
          console.log(name, 'food ready');
        }
        if (result.items.some(item => item.durability_used > 0)
          && !events.some(({ event }) => event === 'inventory_wear_observed')) {
          events.push({ event: 'inventory_wear_observed' });
        }
      }
      return result;
    } };
    const result = await runTaskEngineMainline({ stage: 'iron_expedition', client: observedApi,
      scope: { worldId: 'skill-fixture', sessionId: 'iron-' + name },
      jev: { async choose({ state }) {
        if (!state || !JSON.parse(state).active_goal) navigationModelCalls++;
        return 'a0';
      } }, budget: { deadlineAt: Date.now() + 600000, maxAttempts: 1200 },
      trace(event, data) {
        events.push({ event, data });
        if (['iron_expedition_departed', 'iron_cave_entered', 'iron_cave_exited', 'iron_resupply_started',
          'iron_expedition_returned'].includes(event)) {
          console.log(name, event, data.pos);
        }
        if (event === 'iron_milestone') console.log(name, event, data.item);
      },
    });
    const status = await api.call('status');
    const pack = await api.call('inventory');
    const returned = events.find(({ event }) => event === 'iron_expedition_returned')?.data;
    const steps = events.filter(({ event }) => event === 'iron_stair_advanced');
    const worn = Object.values(pack.armor ?? {}).map(item => item?.name);
    const caveEntered = events.findIndex(({ event }) => event === 'iron_cave_entered');
    const caveExited = events.findIndex(({ event }, index) => index > caveEntered && event === 'iron_cave_exited');
    const checks = { result: result.ok, gear: armor.every(item => worn.includes(item))
      && Object.keys(IRON_EXPEDITION_RECIPES).filter(item => !armor.includes(item))
        .every(item => pack.items.some(stack => stack.name === item)),
      entrance: Boolean(returned) && status.on_ground && navigationIdle(status)
        && Math.hypot(...ironCenter(returned.entry).map((value, axis) => value - status.pos[axis])) <= 0.45
        && returned.entry[1] === origin[1],
      dug: steps.length >= 2,
      cave: name === 'solid' ? caveEntered < 0 : caveEntered >= 0 && caveExited > caveEntered
        && events.some(({ event }, index) => index > caveExited && event === 'iron_stair_advanced'),
      turn: name === 'solid' || steps.some(({ data }) => data.direction !== 'north'),
      food: Boolean(firstFood), wear: events.some(({ event }) => event === 'inventory_wear_observed'),
      navigationModelCalls: navigationModelCalls === 0,
    };
    const record = { name, result, checks, passed: Object.values(checks).every(Boolean), entry: returned?.entry,
      final: status.pos, steps: steps.length, firstFood, events };
    results.push(record);
    console.log(`${record.passed ? 'PASS' : 'FAIL'} ${name} ${steps.length} stairs ${result.reason} ${JSON.stringify(checks)}`);
  }
} finally {
  await api.logout().catch(() => {});
  admin.close();
  rcon.close();
  const folder = join(REPO_ROOT, 'reports', 'basic-actions', new Date().toISOString().replaceAll(':', '-'));
  await mkdir(folder, { recursive: true });
  const report = join(folder, 'iron-expedition.json');
  await writeFile(report, JSON.stringify({ results }, null, 2));
  console.log(report);
}
if (!results.length || results.some(record => !record.passed)) process.exitCode = 1;
