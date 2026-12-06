import assert from 'node:assert/strict';
import test from 'node:test';

const loadWork = () => import('../../src/competition/task-engine/plan-work.js');
const key = pos => pos.join(',');

// A column world: the map overrides a height rule; everything else is air so a probe can fall
// through. Reads are counted so the bounded probe cannot quietly expand into a full column scan.
function columnWorld(blocks) {
  const map = new Map(Object.entries(blocks));
  let reads = 0;
  const read = async pos => {
    reads++;
    return { name: map.get(key(pos)) ?? 'air', diggable: true };
  };
  return { read, reads: () => reads };
}

const fill = (x, z, from, to, name) => {
  const blocks = {};
  for (let y = from; y <= to; y++) blocks[key([x, y, z])] = name;
  return blocks;
};

test('a canopy column probes through leaves to the ground stand', async () => {
  const { surfaceGroundStand } = await loadWork();
  const world = columnWorld({
    ...fill(0, 0, 63, 63, 'stone'),
    ...fill(0, 0, 71, 75, 'oak_leaves'),
  });
  const stand = await surfaceGroundStand(world.read, 0.5, 0.5, { startY: 81, depth: 40 });
  assert.deepEqual(stand, [0, 64, 0]);
  assert.ok(world.reads() <= 42, `canopy probe reads ${world.reads()}`);
});

test('a trunk column has no stand because the cells above the ground are blocked', async () => {
  const { surfaceGroundStand } = await loadWork();
  const world = columnWorld({
    ...fill(0, 0, 63, 63, 'stone'),
    ...fill(0, 0, 64, 79, 'stripped_oak_log'),
  });
  const stand = await surfaceGroundStand(world.read, 0.5, 0.5, { startY: 81, depth: 40 });
  assert.equal(stand, null);
});

test('a cave floor stand is found and its column is roofed', async () => {
  const { surfaceGroundStand, columnRoofed } = await loadWork();
  const world = columnWorld({
    ...fill(0, 0, 39, 39, 'stone'),
    ...fill(0, 0, 44, 48, 'stone'),
  });
  const stand = await surfaceGroundStand(world.read, 0.5, 0.5, { startY: 41, depth: 40 });
  assert.deepEqual(stand, [0, 40, 0]);
  assert.equal(await columnRoofed(world.read, stand, { depth: 10 }), true);
});

test('a canopy column is open, a stone ceiling above is roofed, and open sky is open', async () => {
  const { columnRoofed } = await loadWork();
  const canopy = columnWorld({
    ...fill(0, 0, 71, 75, 'oak_leaves'),
    ...fill(0, 0, 74, 75, 'oak_log'),
  });
  assert.equal(await columnRoofed(canopy.read, [0.5, 64, 0.5], { depth: 10 }), false);
  const cave = columnWorld({ ...fill(0, 0, 68, 68, 'stone') });
  assert.equal(await columnRoofed(cave.read, [0.5, 64, 0.5], { depth: 10 }), true);
  const open = columnWorld({});
  assert.equal(await columnRoofed(open.read, [0.5, 64, 0.5], { depth: 10 }), false);
});

test('water and empty columns yield no stand and never exceed the probe depth', async () => {
  const { surfaceGroundStand } = await loadWork();
  const water = columnWorld(fill(0, 0, 0, 320, 'water'));
  assert.equal(await surfaceGroundStand(water.read, 0, 0, { startY: 81, depth: 40 }), null);
  assert.ok(water.reads() <= 41, `water probe reads ${water.reads()}`);
  const empty = columnWorld({});
  assert.equal(await surfaceGroundStand(empty.read, 0, 0, { startY: 81, depth: 40 }), null);
  assert.ok(empty.reads() <= 41, `empty probe reads ${empty.reads()}`);
});