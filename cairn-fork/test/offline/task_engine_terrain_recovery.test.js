import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverTerrain, inferTerrainIssue } from '../../src/competition/terrain-recovery.js';

const key = (x, y, z) => `${x},${y},${z}`;
const solidName = name => /^(stone|dirt|grass_block|cobblestone|deepslate|sandstone|wood|planks|netherrack|end_stone)(_|$)/.test(name);
const airName = name => /^(air|cave_air|void_air)$/.test(name);
const distToBlock = (position, [x, y, z]) => Math.hypot(position.x - (x + 0.5), position.y - (y + 0.5), position.z - (z + 0.5));

function clientWith(blocks, inventory = {}, start = { x: 0.5, y: 64, z: 0.5 }, options = {}) {
  const calls = [];
  const position = { ...start };
  const at = pos => blocks.get(key(...pos)) || 'air';
  return {
    calls,
    async snapshot() {
      return { position: { ...position }, inventory: Object.entries(inventory).map(([name, count]) => ({ name, count })) };
    },
    async call(route, body) {
      calls.push([route, body]);
      if (route === 'status') return { pos: [position.x, position.y, position.z], in_water: false, submerged: false, oxygen: 20 };
      if (route === 'get_block') {
        const pos = [body.x, body.y, body.z];
        const name = at(pos);
        const obstructedLog = /_log$/.test(name) && [...blocks.entries()].some(([k, n]) => /leaves$/.test(n)
          && Math.max(...k.split(',').map(Number).map((v, i) => Math.abs(v - pos[i]))) <= 1);
        return { name, pos, harvest_tool_ok: !obstructedLog, diggable: !airName(name) };
      }
      if (route === 'dig') {
        const pos = [body.x, body.y, body.z];
        if (airName(at(pos))) throw Object.assign(new Error('nothing_to_dig'), { code: 'nothing_to_dig' });
        if (distToBlock(position, pos) > 3.5) throw Object.assign(new Error('out_of_reach'), { code: 'out_of_reach' });
        blocks.set(key(...pos), 'air');
        return { dug: 'dirt', gained: {} };
      }
      if (route === 'move') {
        if (body.jump === true) position.y += 1.2;
        return { pos: [position.x, position.y, position.z] };
      }
      if (route === 'place') {
        const pos = [body.x, body.y, body.z];
        if (!airName(at(pos))) throw Object.assign(new Error('occupied'), { code: 'occupied' });
        const feetY = Math.floor(position.y);
        if (feetY === body.y || feetY + 1 === body.y) throw Object.assign(new Error('blocked_by_self'), { code: 'blocked_by_self' });
        if (!solidName(at([body.x, body.y - 1, body.z]))) throw Object.assign(new Error('no_support'), { code: 'no_support' });
        blocks.set(key(...pos), body.item);
        inventory[body.item]--;
        return { placed: body.item, pos };
      }
      if (route === 'move_to') {
        if (options.blockMove?.(body, position)) throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
        const x = Math.floor(body.x), y = Math.floor(body.y), z = Math.floor(body.z);
        if (!solidName(at([x, y - 1, z])) || !airName(at([x, y, z])) || !airName(at([x, y + 1, z])))
          throw Object.assign(new Error('unsupported_or_blocked_destination'), { code: 'path_not_found' });
        position.x = body.x; position.y = body.y; position.z = body.z;
        return { pos: [position.x, position.y, position.z] };
      }
      return {};
    },
  };
}

function twoStepExitWorld() {
  return new Map([
    [key(0, 63, 0), 'stone'],
    [key(1, 64, 0), 'sandstone'], [key(1, 65, 0), 'dirt'],
    [key(2, 65, 0), 'stone'], [key(2, 66, 0), 'dirt'], [key(2, 67, 0), 'dirt'],
  ]);
}

test('infers the raised neighboring surface from pit walls and keeps the exit direction', async () => {
  const client = clientWith(twoStepExitWorld());
  assert.deepEqual(await inferTerrainIssue(client), { kind: 'pit', depth: 2, direction: [1, 0, 0], standY: 66 });
});

test('two-step stairs preserve each support and verify each actual rise before recovery', async () => {
  const blocks = twoStepExitWorld();
  const client = clientWith(blocks);
  const result = await recoverTerrain(client, { kind: 'pit' });
  assert.equal(result.recovered, true);
  assert.equal(result.method, 'dirt_stair');
  assert.equal(Math.floor(result.position.y), 66);
  assert.deepEqual(client.calls.filter(([route]) => route === 'move_to').map(([, body]) => body.y), [65, 66]);
  assert.ok(client.calls.some(([route, body]) => route === 'dig' && key(body.x, body.y, body.z) === key(1, 65, 0)));
  assert.ok(client.calls.some(([route, body]) => route === 'dig' && key(body.x, body.y, body.z) === key(2, 66, 0)));
  assert.ok(client.calls.some(([route, body]) => route === 'dig' && key(body.x, body.y, body.z) === key(2, 67, 0)));
  assert.equal(blocks.get(key(1, 64, 0)), 'sandstone');
  assert.equal(blocks.get(key(2, 65, 0)), 'stone');
  assert.equal(blocks.get(key(0, 63, 0)), 'stone');
});

test('issue depth cannot invent a pit and unstable support is never used', async () => {
  const flat = clientWith(new Map([[key(0, 63, 0), 'stone']]));
  const result = await recoverTerrain(flat, { kind: 'pit', depth: 2, direction: [1, 0, 0] });
  assert.equal(result.recovered, false);
  assert.equal(flat.calls.some(([route]) => ['dig', 'place', 'move_to'].includes(route)), false);

  const sandFloor = clientWith(new Map([[key(0, 63, 0), 'sand'], [key(1, 64, 0), 'stone'], [key(1, 65, 0), 'air'], [key(1, 66, 0), 'air']]));
  assert.equal((await recoverTerrain(sandFloor, { kind: 'pit' })).recovered, false);
});

test('material fallback jumps above and places into the original feet cell', async () => {
  const blocks = new Map([
    [key(0, 63, 0), 'stone'], [key(1, 64, 0), 'water'],
    [key(1, 65, 0), 'stone'],
  ]);
  const client = clientWith(blocks, { dirt: 2 });
  const result = await recoverTerrain(client, { kind: 'pit' });
  assert.equal(result.recovered, true);
  const places = client.calls.filter(([route]) => route === 'place').map(([, body]) => [body.x, body.y, body.z]);
  assert.deepEqual(places, [[0, 64, 0], [0, 65, 0]]);
  assert.ok(client.calls.filter(([route]) => route === 'move').every(([, body]) => body.jump === true));
});

test('leaf recovery generates four approaches and confirms reachable harvestable log', async () => {
  const blocks = new Map([[key(3, 64, 0), 'oak_log'], [key(0, 63, 0), 'stone']]);
  for (let x = 1; x <= 5; x++) blocks.set(key(x, 63, 0), 'stone');
  blocks.set(key(0, 63, 3), 'stone');
  for (let z = -1; z <= 1; z++) { blocks.set(key(3, 63, z), 'stone'); }
  const client = clientWith(blocks, {}, { x: 0.5, y: 64, z: 3.5 }, { blockMove: body => body.x > 4 });
  const result = await recoverTerrain(client, { kind: 'leaf_blocked_log', target: [3, 64, 0] });
  assert.equal(result.recovered, true);
  assert.equal(result.method, 'alternate_approach');
  assert.ok(client.calls.filter(([route]) => route === 'move_to').length >= 2);
  assert.ok(client.calls.filter(([route]) => route === 'move_to').length <= 4);
});

test('leaf cleanup removes adjacent leaves only with progress and confirms the log afterward', async () => {
  const blocks = new Map([[key(3, 64, 0), 'oak_log'], [key(2, 64, 0), 'oak_leaves'], [key(2, 65, 0), 'oak_leaves']]);
  for (let x = 0; x <= 5; x++) blocks.set(key(x, 63, 0), 'stone');
  const client = clientWith(blocks);
  const result = await recoverTerrain(client, { kind: 'leaf_blocked_log', target: [3, 64, 0], approachPoints: [] });
  assert.equal(result.recovered, true);
  assert.equal(result.method, 'cleared_leaves');
  assert.equal(result.cleared.length, 2);
  assert.equal(blocks.get(key(3, 64, 0)), 'oak_log');
  assert.ok(client.calls.filter(([route]) => route === 'dig').every(([, body]) => key(body.x, body.y, body.z) !== key(3, 64, 0)));
});

test('leaf recovery does not report a distant log as accessible when approaches fail', async () => {
  const blocks = new Map([[key(10, 64, 0), 'oak_log']]);
  const client = clientWith(blocks, {}, { x: 0.5, y: 64, z: 0.5 }, { blockMove: () => true });
  const result = await recoverTerrain(client, { kind: 'leaf_blocked_log', target: [10, 64, 0] });
  assert.equal(result.recovered, false);
  assert.equal(result.reason, 'log_unreachable');
});
