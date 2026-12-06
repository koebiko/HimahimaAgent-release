import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureSpec, skeletonAdvancement } from '../src/fixtures.js';
import { getTask } from '../src/tasks.js';

test('portal arena fills stay within vanilla block limits in both variants', () => {
  for (const instance of ['default', 'mirror']) {
    const spec = fixtureSpec(getTask('09_cast_portal'), instance);
    for (const command of spec.commands) {
      const fill = command.match(/\bfill (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+)/);
      if (!fill) continue;
      const c = fill.slice(1).map(Number);
      const volume = [0, 1, 2].reduce((n, i) => n * (Math.abs(c[i + 3] - c[i]) + 1), 1);
      assert.ok(volume <= 32768, `${volume}: ${command}`);
    }
  }
});

test('respawn uses integer block coordinates even when the player starts at a cell center', () => {
  for (const id of ['01_skeleton', '07_iron_pickaxe', '13_workshop']) {
    const fixture = fixtureSpec(getTask(id));
    assert.ok(fixture.respawn.every(Number.isInteger));
    assert.deepEqual(fixture.respawn, fixture.origin.map(Math.floor));
  }
});

test('initial fixtures provide prerequisites rather than target products', () => {
  const iron = fixtureSpec(getTask('07_iron_pickaxe'));
  assert.deepEqual(iron.inventory, {});
  assert.ok(iron.blocks.some(block => block.name === 'iron_ore'));
  const workshop = fixtureSpec(getTask('13_workshop'));
  assert.equal(workshop.inventory.iron_boots, undefined);
  assert.equal(workshop.inventory.iron_ingot, undefined);
  assert.ok(workshop.blocks.some(block => block.name === 'blast_furnace'));
  assert.match(JSON.stringify(skeletonAdvancement()), /benchmark_target/);
});
