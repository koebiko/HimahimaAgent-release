import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compileExperimentSpec, resolveExperimentGroup } from '../src/experiment-spec.js';

const spec = () => ({ schema: 1, name: 'iron-seeds', defaults: {
  task: '07_iron_pickaxe', agent: 'task-engine', profile: 'local-model', timeoutMs: 600000,
}, experiments: [{ id: 'seed-1', seed: '1001' }, { id: 'seed-2', seed: '9223372036854775807' }] });

test('group expands defaults without mutating source and makes seed generation explicit', () => {
  const source = spec(), group = compileExperimentSpec(source);
  assert.equal(group.experiments.length, 2);
  assert.deepEqual(group.execution, { concurrency: 1, onFailure: 'continue', retryInfra: 0 });
  assert.equal(group.experiments[1].seed, '9223372036854775807');
  assert.equal(group.experiments[0].scenarioVariant, 'natural_seed');
  assert.equal(group.experiments[0].instance, 'default');
  assert.equal(group.experiments[0].task, '07_iron_pickaxe');
  assert.equal(source.experiments[0].task, undefined);
  group.experiments[0].timeoutMs = 1;
  assert.equal(source.defaults.timeoutMs, 600000);
});

test('rejects duplicates, unknown fields, invalid seeds and unsupported seed scenarios', () => {
  const cases = [
    [s => s.experiments.push({ id: 'seed-1', seed: '3' }), /duplicate_experiment_id/],
    [s => s.defaults.timoutMs = 3, /unknown_experiment_field/],
    [s => s.execution = { concurrency: 4 }, /invalid_concurrency/],
    [s => s.experiments[0].seed = 1001, /invalid_world_seed/],
    [s => s.experiments[0].seed = '9223372036854775808', /invalid_world_seed/],
    [s => s.defaults.task = '13_workshop', /natural_seed_unsupported/],
    [s => s.defaults.agent = 'api-model', /natural_seed_unsupported/],
    [s => s.experiments[0].scenarioVariant = 'blocked_local_sources', /seed_requires_natural_world/],
    [s => s.defaults.timeoutMs = -1, /invalid_budget/],
    [s => delete s.defaults.profile, /invalid_profile/],
    [s => s.experiments[0].id = '../escape', /invalid_experiment_id/],
    [s => s.experiments[0].id = 123, /invalid_experiment_id/],
    [s => s.name = 123, /invalid_group_name/],
  ];
  for (const [change, error] of cases) { const source = spec(); change(source); assert.throws(() => compileExperimentSpec(source), error); }
});

test('the expedition group uses four distinct natural seeds and requests spectator mode', async () => {
  const source = JSON.parse(await fs.readFile(new URL('../../../experiments/iron-expedition-4-random.json', import.meta.url)));
  const group = compileExperimentSpec(source);
  assert.deepEqual(group.execution, { concurrency: 1, onFailure: 'continue', retryInfra: 0, observerMode: true });
  assert.equal(new Set(group.experiments.map(row => row.seed)).size, 4);
  assert.ok(group.experiments.every(row => row.task === 'iron_expedition' && row.scenarioVariant === 'natural_seed'));
});

test('resolves allowlisted profiles, preserves model cap and binds each row to immutable config', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'experiment-profile-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const config = { templateDirectory: path.join(directory, 'server'), java: path.join(directory, 'java'), serverJar: path.join(directory, 'server.jar'),
    maxModelCalls: 3, taskEngineVersion: 'v1', taskEngineLimits: {}, taskEngineGoals: {
      '07_iron_pickaxe': { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 }, requirements: { craftedThisRun: true } },
    } };
  await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify(config));
  const profiles = path.join(directory, 'profiles.json');
  await fs.writeFile(profiles, JSON.stringify({ profiles: { 'local-model': './config.json' } }));
  const resolved = await resolveExperimentGroup(spec(), profiles);
  assert.equal(resolved.rows[0].config.maxModelCalls, 3);
  assert.equal(resolved.rows[0].config.worldSeed, '1001');
  assert.equal(resolved.rows[1].config.worldSeed, '9223372036854775807');
  assert.equal(resolved.rows[0].config.taskEngineScenarioVariant, 'natural_seed');
  assert.equal(resolved.rows[0].timeoutMs, 600000);
  assert.match(resolved.rows[0].configSha256, /^[0-9a-f]{64}$/);
  resolved.rows[0].config.worldSeed = '9';
  assert.equal(resolved.rows[1].config.worldSeed, '9223372036854775807');
  const invalid = spec(); invalid.defaults.profile = 'missing';
  await assert.rejects(resolveExperimentGroup(invalid, profiles), /unknown_profile/);
});

test('validates jevActionPolicy values, tinyjev requirement, default legacy fallback, and configSha256 differentiation', async t => {
  const { validateTaskEngineConfig } = await import('../src/task-engine-agent.js');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'experiment-jev-policy-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const profile = {
    templateDirectory: path.join(directory, 'server'),
    java: path.join(directory, 'java'),
    serverJar: path.join(directory, 'server.jar'),
    maxModelCalls: 8,
    modelBilling: 'local',
    taskEngineVersion: 'v2',
    taskEngineRunBudget: { maxAttempts: 40 },
    taskEngineLimits: {},
    taskEngineGoals: {
      '07_iron_pickaxe': { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 }, requirements: { craftedThisRun: true } },
    },
  };
  await fs.writeFile(path.join(directory, 'profile.json'), JSON.stringify(profile));
  const profiles = path.join(directory, 'profiles.json');
  await fs.writeFile(profiles, JSON.stringify({ profiles: { 'local-v2': './profile.json' } }));

  const defaultSpec = spec();
  defaultSpec.defaults.profile = 'local-v2';
  defaultSpec.defaults.localSkillController = 'tinyjev';
  const resolvedDefault = await resolveExperimentGroup(defaultSpec, profiles);
  assert.equal(validateTaskEngineConfig(resolvedDefault.rows[0].config, '07_iron_pickaxe').jevActionPolicy, 'legacy');

  const observeSpec = spec();
  observeSpec.defaults.profile = 'local-v2';
  observeSpec.defaults.localSkillController = 'tinyjev';
  observeSpec.defaults.jevActionPolicy = 'observe';
  const resolvedObserve = await resolveExperimentGroup(observeSpec, profiles);
  assert.equal(resolvedObserve.rows[0].config.jevActionPolicy, 'observe');
  assert.notEqual(resolvedObserve.rows[0].configSha256, resolvedDefault.rows[0].configSha256);

  const activeSpec = spec();
  activeSpec.defaults.profile = 'local-v2';
  activeSpec.defaults.localSkillController = 'tinyjev';
  activeSpec.defaults.jevActionPolicy = 'active';
  const resolvedActive = await resolveExperimentGroup(activeSpec, profiles);
  assert.equal(resolvedActive.rows[0].config.jevActionPolicy, 'active');
  assert.notEqual(resolvedActive.rows[0].configSha256, resolvedDefault.rows[0].configSha256);
  assert.notEqual(resolvedActive.rows[0].configSha256, resolvedObserve.rows[0].configSha256);

  const nonTinySpec = spec();
  nonTinySpec.defaults.profile = 'local-v2';
  nonTinySpec.defaults.jevActionPolicy = 'active';
  assert.throws(() => compileExperimentSpec(nonTinySpec), /invalid_jev_action_policy/);

  assert.throws(
    () => validateTaskEngineConfig({ ...profile, localSkillController: 'heuristic', jevActionPolicy: 'active' }, '07_iron_pickaxe'),
    /invalid_jev_action_policy/,
  );

  const nonTinyObserve = spec();
  nonTinyObserve.defaults.profile = 'local-v2';
  nonTinyObserve.defaults.jevActionPolicy = 'observe';
  assert.throws(() => compileExperimentSpec(nonTinyObserve), /invalid_jev_action_policy/);

  const badPolicySpec = spec();
  badPolicySpec.defaults.profile = 'local-v2';
  badPolicySpec.defaults.localSkillController = 'tinyjev';
  badPolicySpec.defaults.jevActionPolicy = 'always';
  assert.throws(() => compileExperimentSpec(badPolicySpec), /invalid_jev_action_policy/);
});

test('jevModel binds the decider checkpoint to tinyjev runs and stays unique per group', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'experiment-jev-model-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const profile = {
    templateDirectory: path.join(directory, 'server'),
    java: path.join(directory, 'java'),
    serverJar: path.join(directory, 'server.jar'),
    maxModelCalls: 8,
    modelBilling: 'local',
    taskEngineVersion: 'v2',
    taskEngineRunBudget: { maxAttempts: 40 },
    taskEngineLimits: {},
    taskEngineGoals: {
      '07_iron_pickaxe': { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 }, requirements: { craftedThisRun: true } },
    },
  };
  await fs.writeFile(path.join(directory, 'profile.json'), JSON.stringify(profile));
  const profiles = path.join(directory, 'profiles.json');
  await fs.writeFile(profiles, JSON.stringify({ profiles: { 'local-v2': './profile.json' } }));

  const tiny = () => ({ schema: 1, name: 'decider-4b', defaults: {
    task: '07_iron_pickaxe', agent: 'task-engine', profile: 'local-v2', timeoutMs: 600000,
    localSkillController: 'tinyjev', jevActionPolicy: 'active',
  }, experiments: [{ id: 'seed-1', seed: '1001' }, { id: 'seed-2', seed: '1002' }] });

  const withModel = tiny();
  withModel.defaults.jevModel = 'decider-4b';
  const compiled = compileExperimentSpec(withModel);
  assert.equal(compiled.experiments[0].jevModel, 'decider-4b');
  const resolved = await resolveExperimentGroup(withModel, profiles);
  assert.equal(resolved.rows[0].config.jevModel, 'decider-4b');

  const defaultModel = await resolveExperimentGroup(tiny(), profiles);
  assert.equal(defaultModel.rows[0].config.jevModel, undefined);
  assert.notEqual(defaultModel.rows[0].configSha256, resolved.rows[0].configSha256);

  const nonTiny = tiny();
  nonTiny.defaults.localSkillController = undefined;
  delete nonTiny.defaults.jevActionPolicy;
  nonTiny.defaults.jevModel = 'decider-4b';
  assert.throws(() => compileExperimentSpec(nonTiny), /invalid_jev_model/);

  const badName = tiny();
  badName.defaults.jevModel = '../decider-4b';
  assert.throws(() => compileExperimentSpec(badName), /invalid_jev_model/);

  const partial = tiny();
  partial.experiments[0].jevModel = 'decider-4b';
  assert.throws(() => compileExperimentSpec(partial), /inconsistent_jev_model/);

  const mixed = tiny();
  mixed.defaults.jevModel = 'decider-4b';
  mixed.experiments[1].jevModel = 'TinyJev-AnkitAI-0.6B';
  assert.throws(() => compileExperimentSpec(mixed), /inconsistent_jev_model/);
});

// Short smoke runs need a smaller in-run checkpoint interval than the 300 s default
// so the world/agent pair can be verified inside an 8-minute budget.
test('checkpointIntervalMs is an opt-in experiment field and clears profile leftovers', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'experiment-checkpoint-interval-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const profile = {
    templateDirectory: path.join(directory, 'server'),
    java: path.join(directory, 'java'),
    serverJar: path.join(directory, 'server.jar'),
    maxModelCalls: 8,
    checkpointIntervalMs: 300000,
    taskEngineVersion: 'v1',
    taskEngineLimits: {},
    taskEngineGoals: {
      '07_iron_pickaxe': { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 }, requirements: { craftedThisRun: true } },
    },
  };
  await fs.writeFile(path.join(directory, 'profile.json'), JSON.stringify(profile));
  const profiles = path.join(directory, 'profiles.json');
  await fs.writeFile(profiles, JSON.stringify({ profiles: { 'local-model': './profile.json' } }));

  const configured = spec();
  configured.defaults.checkpointIntervalMs = 60000;
  const compiled = compileExperimentSpec(configured);
  assert.equal(compiled.experiments[0].checkpointIntervalMs, 60000);
  const resolved = await resolveExperimentGroup(configured, profiles);
  assert.equal(resolved.rows[0].config.checkpointIntervalMs, 60000);

  const defaults = await resolveExperimentGroup(spec(), profiles);
  assert.equal(defaults.rows[0].config.checkpointIntervalMs, undefined, 'the profile value must not leak');
  assert.notEqual(defaults.rows[0].configSha256, resolved.rows[0].configSha256);

  for (const value of [14999, 0, -1, 60000.5, '60000']) {
    const invalid = spec();
    invalid.defaults.checkpointIntervalMs = value;
    assert.throws(() => compileExperimentSpec(invalid), /invalid_checkpoint_interval/);
  }
});

test('survival_mainline, externalApi, and maxAttempts compile and resolve without local java/template paths', async t => {
  const source = JSON.parse(await fs.readFile(new URL('../../../experiments/survival-competition-3h-decider4b.json', import.meta.url)));
  const compiled = compileExperimentSpec(source);
  assert.equal(compiled.experiments.length, 1);
  assert.equal(compiled.experiments[0].task, 'survival_mainline');
  assert.equal(compiled.experiments[0].timeoutMs, 10800000);
  assert.equal(compiled.experiments[0].maxAttempts, 4000);
  assert.deepEqual(compiled.experiments[0].externalApi, {
    url: 'http://127.0.0.1:18999/api/v1',
    requireGamemode: 'survival',
  });

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'experiment-external-api-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const profile = {
    maxModelCalls: 9999,
    maxTokens: 4096,
    modelBilling: 'local',
    taskEngineVersion: 'v2',
    taskEngineRunBudget: { maxAttempts: 288 },
    taskEngineLimits: { maxDependencyDepth: 16 },
  };
  await fs.writeFile(path.join(directory, 'profile.json'), JSON.stringify(profile));
  const profiles = path.join(directory, 'profiles.json');
  await fs.writeFile(profiles, JSON.stringify({ profiles: { 'qwen3-14b': './profile.json' } }));

  const resolved = await resolveExperimentGroup(source, profiles);
  assert.equal(resolved.rows[0].config.taskEngineRunBudget.maxAttempts, 4000);
  assert.deepEqual(resolved.rows[0].config.externalApi, {
    url: 'http://127.0.0.1:18999/api/v1',
    requireGamemode: 'survival',
  });

  const withCredsUrl = structuredClone(source);
  withCredsUrl.defaults.externalApi.url = 'http://user:pass@127.0.0.1:18999/api/v1';
  assert.throws(() => compileExperimentSpec(withCredsUrl), /invalid_external_api/);

  const badMode = structuredClone(source);
  badMode.defaults.externalApi.requireGamemode = 'spectator';
  assert.throws(() => compileExperimentSpec(badMode), /invalid_external_api/);

  const badAttempts = structuredClone(source);
  badAttempts.defaults.maxAttempts = 0;
  assert.throws(() => compileExperimentSpec(badAttempts), /invalid_max_attempts/);

  const missingExternal = structuredClone(source);
  delete missingExternal.defaults.externalApi;
  assert.throws(() => compileExperimentSpec(missingExternal), /survival_mainline_requires_external_tinyjev/);
});

test('the 60m diamond group runs the underground mainline on four natural seeds', async () => {
  const source = JSON.parse(await fs.readFile(
    new URL('../../../experiments/underground-diamond-4-random-60m-night.json', import.meta.url)));
  const group = compileExperimentSpec(source);
  assert.equal(group.experiments.length, 4);
  assert.equal(new Set(group.experiments.map(row => row.seed)).size, 4);
  assert.ok(group.experiments.every(row => row.task === 'underground_diamond'
    && row.scenarioVariant === 'natural_seed' && row.localSkillController === 'tinyjev'));
  assert.ok(group.experiments.every(row => row.timeoutMs === 3600000));
});

test('the diamond fixture smoke stays on the fixed mine', async () => {
  const source = JSON.parse(await fs.readFile(
    new URL('../../../experiments/diamond-fixture-smoke-decider4b.json', import.meta.url)));
  const group = compileExperimentSpec(source);
  assert.equal(group.experiments.length, 1);
  assert.equal(group.experiments[0].task, '08_diamond');
  assert.equal(group.experiments[0].scenarioVariant, undefined);
  assert.equal(group.execution.observerMode, true);
});

test('the diamond_pickaxe night group runs four natural seeds for a 60-minute night regression', async () => {
  const source = JSON.parse(await fs.readFile(
    new URL('../../../experiments/diamond-pickaxe-4-random-60m-night.json', import.meta.url)));
  const group = compileExperimentSpec(source);
  assert.equal(group.experiments.length, 4);
  assert.equal(new Set(group.experiments.map(row => row.seed)).size, 4);
  assert.ok(group.experiments.every(row => row.task === 'diamond_pickaxe'
    && row.scenarioVariant === 'natural_seed' && row.localSkillController === 'tinyjev'
    && row.timeoutMs === 3600000 && row.worldTime === 13000));
});

test('the 20m competition short run compiles against the external survival server', async () => {
  const source = JSON.parse(await fs.readFile(
    new URL('../../../experiments/survival-competition-local-20m-decider4b.json', import.meta.url)));
  const group = compileExperimentSpec(source);
  assert.equal(group.experiments.length, 1);
  assert.equal(group.experiments[0].task, 'survival_mainline');
  assert.equal(group.experiments[0].timeoutMs, 1200000);
  assert.equal(group.experiments[0].maxAttempts, 1200);
  assert.equal(group.experiments[0].externalApi.url, undefined);
  assert.equal(group.execution.onFailure, 'stop');
});
test('restore shape and retryInfra are validated before any file is read', () => {
  const cases = [
    [s => { s.experiments[0].restore = { manifest: 'relative.json' }; }, /invalid_restore_manifest/],
    [s => { s.experiments[0].restore = { manifest: '/tmp/pair.json', extra: 1 }; }, /invalid_restore/],
    [s => { s.experiments[0].restore = { manifest: '/tmp/pair.json', allowCodeChange: 'yes' }; }, /invalid_restore/],
    [s => { s.experiments[0].restore = 'pair.json'; }, /invalid_restore/],
    [s => { s.execution = { retryInfra: 4 }; }, /invalid_retry_infra/],
    [s => { s.execution = { retryInfra: -1 }; }, /invalid_retry_infra/],
  ];
  for (const [mutate, expected] of cases) {
    const source = spec();
    mutate(source);
    assert.throws(() => compileExperimentSpec(source), expected);
  }
  const source = spec();
  source.execution = { retryInfra: 2 };
  assert.equal(compileExperimentSpec(source).execution.retryInfra, 2);
});

test('a restored trial binds the verified checkpoint pair to its row', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'experiment-restore-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const config = { templateDirectory: path.join(directory, 'server'), java: path.join(directory, 'java'),
    serverJar: path.join(directory, 'server.jar'), maxModelCalls: 3, taskEngineVersion: 'v1', taskEngineLimits: {},
    taskEngineGoals: { '07_iron_pickaxe': { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 },
      requirements: { craftedThisRun: true } } } };
  await fs.writeFile(path.join(directory, 'config.json'), JSON.stringify(config));
  const profiles = path.join(directory, 'profiles.json');
  await fs.writeFile(profiles, JSON.stringify({ profiles: { 'local-model': './config.json' } }));
  const archive = path.join(directory, 'world.jsonl.gz');
  await fs.writeFile(archive, 'archive');
  const manifestPath = path.join(directory, '0003.json');
  const manifest = { schema: 1, kind: 'checkpoint-pair', taskId: '07_iron_pickaxe', commit: 'a'.repeat(40),
    sequence: 3, consumedMs: 120000, levelName: 'skill-test-world', worldArchive: archive };
  const write = async value => fs.writeFile(manifestPath, JSON.stringify(value));
  await write(manifest);
  const source = spec();
  source.experiments = [{ id: 'restore-1', seed: '1001', restore: { manifest: manifestPath, allowCodeChange: true } }];
  const resolved = await resolveExperimentGroup(source, profiles);
  assert.deepEqual(resolved.rows[0].restore, { consumedMs: 120000, manifestPath, allowCodeChange: true,
    allowGoalChange: false });

  await write({ ...manifest, taskId: '13_workshop' });
  await assert.rejects(resolveExperimentGroup(source, profiles), /restore_task_mismatch/);
  await write({ ...manifest, consumedMs: 600000 });
  await assert.rejects(resolveExperimentGroup(source, profiles), /restore_budget_exceeded/);
  await write({ ...manifest, worldArchive: path.join(directory, 'missing.gz') });
  await assert.rejects(resolveExperimentGroup(source, profiles), /restore_world_archive_missing/);
  await write({ ...manifest, kind: 'something-else' });
  await assert.rejects(resolveExperimentGroup(source, profiles), /invalid_restore_manifest/);
});
