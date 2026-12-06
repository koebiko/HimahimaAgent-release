import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getTask } from './tasks.js';
import { prepareRunConfig } from './live-batch.js';
import { validateTaskEngineTask } from './task-engine-agent.js';

export const jsonDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = code => { throw new Error(code); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const fields = ['task', 'agent', 'profile', 'instance', 'seed', 'scenarioVariant', 'timeoutMs', 'repeat', 'actionInterface',
  'localSkillController', 'jevActionPolicy', 'jevModel', 'checkpointIntervalMs', 'externalApi', 'maxAttempts', 'worldTime'];
const namePattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/;
const ALLOWED_GAMEMODES = new Set(['survival', 'creative', 'adventure']);
function keys(value, allowed) {
  if (!object(value)) fail('invalid_experiment_object');
  for (const key of Object.keys(value)) if (!allowed.includes(key)) fail(`unknown_experiment_field:${key}`);
}

function normalizeExternalApi(value) {
  if (value === undefined) return undefined;
  if (value === true) return { requireGamemode: 'survival' };
  if (!object(value)) fail('invalid_external_api');
  for (const key of Object.keys(value)) {
    if (!['url', 'requireGamemode', 'readyTimeoutMs'].includes(key)) fail('invalid_external_api');
  }
  const normalized = {};
  if (value.url !== undefined) {
    if (typeof value.url !== 'string' || !value.url.trim()) fail('invalid_external_api');
    let parsed;
    try { parsed = new URL(value.url); } catch { fail('invalid_external_api'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      fail('invalid_external_api');
    }
    normalized.url = value.url.replace(/\/+$/, '');
  }
  // The competition resets the map at the start; the bot may need several minutes to be able to
  // join again. Two minutes of readiness waiting is not enough for that window.
  if (value.readyTimeoutMs !== undefined) {
    if (!Number.isSafeInteger(value.readyTimeoutMs) || value.readyTimeoutMs < 1000
      || value.readyTimeoutMs > 1800000) fail('invalid_external_api');
    normalized.readyTimeoutMs = value.readyTimeoutMs;
  }
  if (value.requireGamemode !== undefined) {
    if (typeof value.requireGamemode !== 'string' || !ALLOWED_GAMEMODES.has(value.requireGamemode)) {
      fail('invalid_external_api');
    }
    normalized.requireGamemode = value.requireGamemode;
  } else {
    normalized.requireGamemode = 'survival';
  }
  return normalized;
}

/** Pure validation: safe to run locally before any push or SSH. */
export function compileExperimentSpec(source) {
  keys(source, ['schema', 'name', 'defaults', 'execution', 'experiments']);
  if ((source.schema ?? 1) !== 1) fail('unsupported_experiment_schema');
  if (typeof source.name !== 'string' || !namePattern.test(source.name)) fail('invalid_group_name');
  const defaults = source.defaults ?? {}, execution = source.execution ?? {};
  keys(defaults, fields); keys(execution, ['concurrency', 'onFailure', 'observerMode', 'retryInfra']);
  const concurrency = execution.concurrency ?? 1, onFailure = execution.onFailure ?? 'continue';
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3) fail('invalid_concurrency');
  if (!['continue', 'stop'].includes(onFailure)) fail('invalid_failure_policy');
  if (execution.observerMode !== undefined && typeof execution.observerMode !== 'boolean') fail('invalid_observer_mode');
  // Only infrastructure failures are retried; a timeout or an unverified verdict is a result.
  const retryInfra = execution.retryInfra ?? 0;
  if (!Number.isSafeInteger(retryInfra) || retryInfra < 0 || retryInfra > 3) fail('invalid_retry_infra');
  if (!Array.isArray(source.experiments) || !source.experiments.length) fail('empty_experiment_group');
  const ids = new Set();
  const experiments = source.experiments.map(entry => {
    keys(entry, ['id', 'restore', ...fields]);
    if (typeof entry.id !== 'string' || !namePattern.test(entry.id)) fail('invalid_experiment_id');
    if (ids.has(entry.id)) fail('duplicate_experiment_id');
    ids.add(entry.id);
    // A trial may start from a saved checkpoint pair instead of a fresh world. Shape is checked
    // here; the manifest itself is read and verified in resolveExperimentGroup.
    if (entry.restore !== undefined) {
      if (!object(entry.restore)) fail('invalid_restore');
      for (const key of Object.keys(entry.restore)) {
        if (!['manifest', 'allowCodeChange', 'allowGoalChange'].includes(key)) fail('invalid_restore');
      }
      if (typeof entry.restore.manifest !== 'string' || !path.isAbsolute(entry.restore.manifest)) {
        fail('invalid_restore_manifest');
      }
      for (const flag of ['allowCodeChange', 'allowGoalChange']) {
        if (entry.restore[flag] !== undefined && typeof entry.restore[flag] !== 'boolean') fail('invalid_restore');
      }
      if (entry.externalApi !== undefined) fail('restore_requires_local_driver');
    }
    const row = { instance: 'default', repeat: 0, ...structuredClone(defaults), ...structuredClone(entry) };
    if (typeof row.task !== 'string') fail('invalid_task');
    getTask(row.task);
    if (!['cairn', 'api-model', 'script', 'task-engine'].includes(row.agent)) fail('unknown_agent');
    if (row.agent === 'task-engine') validateTaskEngineTask(row.task);
    if (typeof row.profile !== 'string' || !namePattern.test(row.profile)) fail('invalid_profile');
    if (!['default', 'mirror'].includes(row.instance)) fail('invalid_instance');
    if (!Number.isSafeInteger(row.repeat) || row.repeat < 0) fail('invalid_repeat');
    if (row.timeoutMs !== undefined && (!Number.isSafeInteger(row.timeoutMs) || row.timeoutMs <= 0)) fail('invalid_budget');
    if (row.checkpointIntervalMs !== undefined
      && (!Number.isSafeInteger(row.checkpointIntervalMs) || row.checkpointIntervalMs < 15000)) fail('invalid_checkpoint_interval');
    if (row.worldTime !== undefined
      && (!Number.isSafeInteger(row.worldTime) || row.worldTime < 0 || row.worldTime >= 24000)) fail('invalid_world_time');
    if (row.actionInterface !== undefined && (row.agent !== 'api-model' || !['raw', 'skills', 'mixed'].includes(row.actionInterface))) fail('invalid_action_interface');
    if (row.localSkillController !== undefined && (row.localSkillController !== 'tinyjev'
      || row.agent !== 'task-engine' || concurrency !== 1)) fail('invalid_tinyjev_trial');
    if (row.jevActionPolicy !== undefined && (!['legacy', 'observe', 'active'].includes(row.jevActionPolicy)
      || row.agent !== 'task-engine'
      || (row.jevActionPolicy !== 'legacy' && row.localSkillController !== 'tinyjev'))) {
      fail('invalid_jev_action_policy');
    }
    if (row.seed !== undefined) {
      if (typeof row.seed !== 'string' || !/^-?\d{1,20}$/.test(row.seed)
        || BigInt(row.seed) < -(1n << 63n) || BigInt(row.seed) >= (1n << 63n)) fail('invalid_world_seed');
      if (row.scenarioVariant !== undefined && row.scenarioVariant !== 'natural_seed') fail('seed_requires_natural_world');
      row.scenarioVariant = 'natural_seed';
    }
    if (row.scenarioVariant === 'natural_seed') {
      if (!['07_iron_pickaxe', 'iron_expedition', 'underground_diamond', 'diamond_pickaxe'].includes(row.task) || !['task-engine', 'cairn'].includes(row.agent)) fail('natural_seed_unsupported');
      if (row.seed === undefined) fail('natural_seed_requires_seed');
      if (row.instance !== 'default') fail('natural_seed_requires_default_instance');
    } else if (row.scenarioVariant !== undefined && (row.scenarioVariant !== 'blocked_local_sources'
      || row.agent !== 'task-engine' || row.task !== '07_iron_pickaxe')) fail('unsupported_scenario_variant');
    if (['iron_expedition', 'underground_diamond', 'diamond_pickaxe'].includes(row.task) && (row.scenarioVariant !== 'natural_seed' || row.localSkillController !== 'tinyjev')) {
      fail('iron_expedition_requires_natural_seed_and_tinyjev');
    }
    if (row.jevModel !== undefined && (typeof row.jevModel !== 'string' || !namePattern.test(row.jevModel)
      || row.localSkillController !== 'tinyjev')) fail('invalid_jev_model');
    if (row.maxAttempts !== undefined && (!Number.isSafeInteger(row.maxAttempts) || row.maxAttempts < 1)) {
      fail('invalid_max_attempts');
    }
    if (row.externalApi !== undefined) {
      row.externalApi = normalizeExternalApi(row.externalApi);
      if (concurrency !== 1) fail('invalid_external_api_concurrency');
      if (row.instance !== 'default') fail('external_api_requires_default_instance');
      if (row.seed !== undefined || row.scenarioVariant !== undefined) fail('external_api_forbids_seed_and_variant');
    }
    if (row.task === 'survival_mainline' && (row.agent !== 'task-engine'
      || row.localSkillController !== 'tinyjev' || !row.externalApi)) {
      fail('survival_mainline_requires_external_tinyjev');
    }
    return row;
  });
  const jevModels = experiments.map(row => row.jevModel);
  const configuredModels = jevModels.filter(value => value !== undefined);
  if (configuredModels.length && (configuredModels.length !== jevModels.length || new Set(configuredModels).size > 1)) {
    fail('inconsistent_jev_model');
  }
  return { schema: 1, name: source.name, execution: { concurrency, onFailure, retryInfra,
    ...(execution.observerMode === undefined ? {} : { observerMode: execution.observerMode }) }, experiments };
}

/** Profiles are remote-local file aliases; the experiment spec cannot supply commands or secrets. */
export async function resolveExperimentGroup(source, profilesFile) {
  const group = compileExperimentSpec(source);
  const profilesPath = path.resolve(profilesFile);
  const registry = JSON.parse(await fs.readFile(profilesPath, 'utf8'));
  if (!object(registry) || !object(registry.profiles)) fail('invalid_profiles');
  const configs = new Map(), rows = [];
  for (const experiment of group.experiments) {
    const configFile = Object.hasOwn(registry.profiles, experiment.profile) ? registry.profiles[experiment.profile] : undefined;
    if (typeof configFile !== 'string' || !configFile) fail(`unknown_profile:${experiment.profile}`);
    const absolute = path.resolve(path.dirname(profilesPath), configFile);
    if (!configs.has(absolute)) configs.set(absolute, JSON.parse(await fs.readFile(absolute, 'utf8')));
    const original = configs.get(absolute);
    if (!object(original)) fail('invalid_profile_config');
    const row = { id: experiment.id, taskId: experiment.task, agent: experiment.agent,
      instance: experiment.instance, repeat: experiment.repeat, timeoutMs: experiment.timeoutMs };
    if (experiment.restore) {
      let manifest;
      try { manifest = JSON.parse(await fs.readFile(experiment.restore.manifest, 'utf8')); }
      catch { fail('invalid_restore_manifest'); }
      if (manifest?.schema !== 1 || manifest.kind !== 'checkpoint-pair') fail('invalid_restore_manifest');
      if (manifest.taskId !== experiment.task && experiment.restore.allowGoalChange !== true) {
        fail('restore_task_mismatch');
      }
      if (!Number.isFinite(manifest.consumedMs) || manifest.consumedMs < 0) fail('invalid_restore_manifest');
      const budget = experiment.timeoutMs ?? getTask(experiment.task).budgetMs;
      if (manifest.consumedMs >= budget) fail('restore_budget_exceeded');
      if (typeof manifest.worldArchive !== 'string' || !path.isAbsolute(manifest.worldArchive)) {
        fail('invalid_restore_manifest');
      }
      try { await fs.access(manifest.worldArchive); } catch { fail('restore_world_archive_missing'); }
      row.restore = { consumedMs: manifest.consumedMs, manifestPath: experiment.restore.manifest,
        allowCodeChange: experiment.restore.allowCodeChange === true,
        allowGoalChange: experiment.restore.allowGoalChange === true };
    }
    const config = structuredClone(original);
    if (experiment.agent !== 'script' && (!Number.isSafeInteger(config.maxModelCalls)
      || config.maxModelCalls < (experiment.agent === 'task-engine' ? 0 : 1))) fail('invalid_profile_model_call_cap');
    if (!experiment.externalApi) {
      const template = config.taskTemplates?.[experiment.task]?.templateDirectory ?? config.templateDirectory;
      for (const location of [config.java, config.serverJar, template]) {
        if (typeof location !== 'string' || !path.isAbsolute(location)) fail('profile_runtime_paths_must_be_absolute');
      }
    }
    // Scenarios are selected by the spec, so a profile cannot silently change the scene.
    delete config.taskEngineScenarioVariant; delete config.cairnScenarioVariant; delete config.worldSeed;
    if (experiment.scenarioVariant !== undefined) {
      config[experiment.agent === 'cairn' ? 'cairnScenarioVariant' : 'taskEngineScenarioVariant'] = experiment.scenarioVariant;
    }
    if (experiment.seed !== undefined) config.worldSeed = experiment.seed;
    delete config.localSkillController; delete config.jevActionPolicy; delete config.jevModel;
    delete config.checkpointIntervalMs; delete config.externalApi; delete config.worldTime;
    if (experiment.worldTime !== undefined) config.worldTime = experiment.worldTime;
    if (experiment.localSkillController === 'tinyjev') {
      if (config.taskEngineVersion !== 'v2' || config.modelBilling !== 'local' || config.maxModelCalls < 1) {
        fail('tinyjev_requires_v2_local_profile');
      }
      config.localSkillController = 'tinyjev';
    }
    if (experiment.jevModel !== undefined) config.jevModel = experiment.jevModel;
    if (experiment.jevActionPolicy !== undefined) config.jevActionPolicy = experiment.jevActionPolicy;
    if (experiment.checkpointIntervalMs !== undefined) config.checkpointIntervalMs = experiment.checkpointIntervalMs;
    if (experiment.maxAttempts !== undefined) {
      config.taskEngineRunBudget = { ...(config.taskEngineRunBudget ?? {}), maxAttempts: experiment.maxAttempts };
    }
    if (experiment.externalApi !== undefined) config.externalApi = structuredClone(experiment.externalApi);
    row.config = prepareRunConfig(config, [row], { actionInterface: experiment.actionInterface,
      timeoutMs: experiment.timeoutMs, preserveModelCallCap: true });
    row.configSha256 = jsonDigest(row.config);
    rows.push(row);
  }
  return { group, rows };
}
