import test from 'node:test';
import assert from 'node:assert/strict';
import { buildServerOverrides } from '../src/server-config.js';
import * as serverConfig from '../src/server-config.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('benchmark slots have three fixed independent port groups', () => {
  assert.equal(typeof serverConfig.benchmarkSlot, 'function');
  assert.deepEqual(serverConfig.benchmarkSlot(), serverConfig.benchmarkSlot(0));
  for (let index = 0; index < 3; index++) {
    assert.deepEqual(serverConfig.benchmarkSlot(index), {
      index, minecraftPort: 25566 + index, rconPort: 25576 + index, apiPort: 18901 + index,
    });
  }
  for (const invalid of [-1, 3, 0.5, NaN, Infinity, '1', null]) {
    assert.throws(() => serverConfig.benchmarkSlot(invalid), /slot/i);
  }
});

test('server overrides select slot ports and enable status', () => {
  const overrides = buildServerOverrides({ slot: { index: 2, minecraftPort: 25568, rconPort: 25578, apiPort: 18903 } });
  assert.equal(overrides['server-port'], '25568');
  assert.equal(overrides['rcon.port'], '25578');
  assert.equal(overrides['enable-status'], 'true');
});

test('MOTD survives properties readback with two lines and literal field escapes', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'benchmark-motd-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const motd = 'Slot #3 | 07_iron_pickaxe: craft pickaxe\\n safely\nagent=task-engine | repeat=2 | budget=90s';
  const overrides = buildServerOverrides({ motd });
  const file = path.join(directory, 'server.properties');
  await fs.writeFile(file, Object.entries(overrides).map(([key, value]) => `${key}=${value}`).join('\n'));
  const raw = await fs.readFile(file, 'utf8');
  const lines = raw.split('\n').filter(line => line.startsWith('motd='));
  assert.equal(lines.length, 1);
  assert.equal(lines[0].slice(5).replace(/\\(u[0-9a-f]{4}|.)/gi, (_, value) =>
    value.startsWith('u') ? String.fromCharCode(parseInt(value.slice(1), 16))
      : ({ n: '\n', r: '\r', t: '\t' }[value] ?? value)), motd);
  assert.equal(raw.includes('\nagent='), false);
});

test('observer mode reserves three extra slots with spectator as the default mode', () => {
  const overrides = buildServerOverrides({ observer: true });

  assert.equal(overrides['max-players'], '4');
  assert.equal(overrides.gamemode, 'spectator');
  assert.equal(overrides['force-gamemode'], 'false');
});

test('default benchmark server configuration remains single-player', () => {
  const overrides = buildServerOverrides();

  assert.equal(overrides['max-players'], '1');
  assert.equal(Object.hasOwn(overrides, 'gamemode'), false);
  assert.equal(Object.hasOwn(overrides, 'force-gamemode'), false);
});

test('natural-world benchmark keeps survival unless observer mode is enabled', () => {
  const regular = buildServerOverrides({ naturalWorld: true });
  const observed = buildServerOverrides({ naturalWorld: true, observer: true });

  assert.equal(regular.gamemode, 'survival');
  assert.equal(observed.gamemode, 'spectator');
  assert.equal(observed['max-players'], '4');
});

test('natural-world seed is preserved when observer mode is enabled', () => {
  const overrides = buildServerOverrides({ naturalWorld: true, observer: true, seed: '123456' });

  assert.equal(overrides['level-seed'], '123456');
  assert.equal(overrides.gamemode, 'spectator');
});
