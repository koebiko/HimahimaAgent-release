import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repository = fileURLToPath(new URL('../../..', import.meta.url));
const cli = path.join(repository, 'benchmarks/minecraft/experiments.js');
const run = args => spawnSync(process.execPath, ['--v8-pool-size=1', cli, ...args], { cwd: repository, encoding: 'utf8' });

test('CLI expands the ten-seed example without remote or game side effects', () => {
  const result = run(['plan', '--spec', 'experiments/iron-pickaxe-10-seeds.json']);
  assert.equal(result.status, 0, result.stderr);
  const group = JSON.parse(result.stdout);
  assert.equal(group.experiments.length, 10);
  assert.equal(group.experiments[9].seed, '1010');
  assert.equal(group.profilesResolved, false);
  assert.equal(group.experiments[0].scenarioVariant, 'natural_seed');
  const rejected = run(['run', '--spec', 'experiments/iron-pickaxe-10-seeds.json']);
  assert.equal(rejected.status, 1);
  assert.equal(JSON.parse(rejected.stderr).error, 'experiment_profiles_required');
});

test('CLI resolved plans do not disclose remote profile contents', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'experiment-cli-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'spec.json'), JSON.stringify({ name: 'workshop', experiments: [
    { id: 'workshop-1', task: '13_workshop', agent: 'api-model', profile: 'mixed' },
  ] }));
  await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify({ actionInterface: 'mixed', maxModelCalls: 3,
    apiKey: 'PRIVATE_TEST_VALUE', java: path.join(directory, 'java'), serverJar: path.join(directory, 'server.jar'), templateDirectory: directory }));
  await fs.writeFile(path.join(directory, 'profiles.json'), JSON.stringify({ profiles: { mixed: './config.json' } }));
  const result = run(['plan', '--spec', path.join(directory, 'spec.json'), '--profiles', path.join(directory, 'profiles.json')]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).profilesResolved, true);
  assert.doesNotMatch(result.stdout, /PRIVATE_TEST_VALUE/);
});
