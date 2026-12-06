#!/usr/bin/env node
// One bounded smoke, with a local fixture or one real OpenAI-compatible request.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import OpenAI from 'openai';
import config from '../src/config.js';
import { plan, setLlmCall } from '../src/advisor/planner.js';
import { completeWithMetrics } from '../src/advisor/deepseek.js';
import { HTTP_SKILLS, CompetitionClient, executePlan } from '../src/competition/adapter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
const args = process.argv.slice(2);
if (args.some(arg => !['--cloud', '--local-config'].includes(arg))) {
  console.error('usage: npm run competition:smoke -- [--cloud] [--local-config]');
  process.exit(1);
}
const cloud = args.includes('--cloud');
const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${cloud ? 'cloud' : 'fixture'}`;
const output = path.join(ROOT, 'reports', 'competition-smoke', runId);
fs.mkdirSync(output, { recursive: true });
const report = {
  schemaVersion: 1, runId, startedAt: new Date().toISOString(), mode: cloud ? 'cloud' : 'fixture',
  node: process.version, apiVersion: 'mc-agent-api 1.3.x', supportedSkills: HTTP_SKILLS,
  limits: { providerCalls: cloud ? 1 : 0, providerTimeoutMs: 30000, maxCompletionTokens: 512,
    maxPlanSteps: 6, movementRadiusBlocks: 1.5 },
  providerCalls: 0, checks: {}, ok: false,
};
function gitRevision(root) {
  try {
    let dir = path.join(root, '.git');
    if (fs.statSync(dir).isFile()) dir = path.resolve(root, fs.readFileSync(dir, 'utf8').trim().replace(/^gitdir: /, ''));
    const head = fs.readFileSync(path.join(dir, 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref: ')) return head;
    const ref = head.slice(5);
    if (fs.existsSync(path.join(dir, ref))) return fs.readFileSync(path.join(dir, ref), 'utf8').trim();
    return fs.readFileSync(path.join(dir, 'packed-refs'), 'utf8').split(/\r?\n/).find(line => line.endsWith(` ${ref}`))?.split(' ')[0] || 'unavailable';
  } catch { return 'unavailable'; }
}
report.revision = gitRevision(ROOT);
report.apiRevision = gitRevision(path.join(ROOT, '../mc-agent-api'));
report.sourceHashes = Object.fromEntries(['scripts/competition-smoke.js', 'src/competition/adapter.js', 'src/advisor/planner.js',
  'src/competition/runtime.js', 'src/competition/core-skills.js', 'src/competition/utility-skills.js', 'src/competition/mining-skills.js',
  'src/advisor/plan_guard.js', 'src/skills/schema.js', 'src/advisor/deepseek.js', 'package-lock.json']
  .map(file => [file, createHash('sha256').update(fs.readFileSync(path.join(ROOT, file))).digest('hex')]));
report.workingTreeNote = 'The adapter may be uncommitted; sourceHashes identify the executed files.';
const client = new CompetitionClient({ baseUrl: process.env.MC_AGENT_URL || 'http://127.0.0.1:18900/api/v1' });
let origin;
let originalPosture;
let postureTouched = false;
let movementTouched = false;
let stage = 'configuration';
let goal;
function requireCheck(condition, code) { if (!condition) throw Object.assign(new Error(code), { code }); }

try {
  let password = process.env.MC_AGENT_PASSWORD;
  let username = process.env.MC_AGENT_USERNAME || 'Cairn_Smoke';
  if (args.includes('--local-config')) {
    const local = JSON.parse(fs.readFileSync(path.join(ROOT, '../mc-agent-api/config.json'), 'utf8'));
    requireCheck(local.auth.type === 'offline' && new URL(client.baseUrl).hostname === '127.0.0.1'
      && Number(new URL(client.baseUrl).port) === local.http.port, 'local_config_requires_matching_loopback_api');
    password = local.auth.password;
    if (!process.env.MC_AGENT_USERNAME && local.auth.allowedUsernames?.length) username = local.auth.allowedUsernames[0];
  }
  requireCheck(!!password, 'MC_AGENT_PASSWORD_missing_use_local_config_for_local_smoke');
  if (cloud) requireCheck(!!config.deepseek.apiKey && !!config.deepseek.model, 'model_configuration_missing');
  stage = 'login';
  await client.login(username, password);
  password = null;
  report.checks.login = true;
  stage = 'readiness';
  const ready = await client.waitReady();
  report.checks.ready = true;
  originalPosture = { sneak: ready.sneaking === true, shield: ready.blocking === true, jump: ready.jumping === true };
  stage = 'observation';
  const before = await client.settledSnapshot();
  origin = before.position;
  requireCheck(origin && before.http.ready && before.http.alive && before.reactiveState === 'NORMAL', 'unsafe_smoke_origin');
  requireCheck(before.nearbyHostiles.every(h => h.distance > 16), 'hostile_near_smoke_origin');
  report.before = before;
  report.checks.observation = true;
  const advancements = await client.call('advancements', { status: 'completed', include_recipes: false });
  report.completedAdvancements = advancements.advancements?.length ?? 0;
  report.checks.advancements = true;
  stage = 'movement_preflight';
  // Admit one adjacent walkable cell using observations, without admin commands or block changes.
  let target;
  const solid = new Set(['grass_block', 'dirt', 'stone', 'cobblestone', 'deepslate', 'sandstone']);
  const clear = new Set(['air', 'cave_air', 'short_grass', 'tall_grass', 'fern']);
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const x = Math.floor(origin.x) + dx, y = Math.floor(origin.y), z = Math.floor(origin.z) + dz;
    const [floor, feet, head] = await Promise.all([y - 1, y, y + 1].map(yy => client.call('get_block', { pos: [x, yy, z] })));
    if (solid.has(floor.name) && clear.has(feet.name) && clear.has(head.name)) {
      target = { x: x + 0.5, y: origin.y, z: z + 0.5, range: 0 }; break;
    }
  }
  requireCheck(!!target, 'no_safe_adjacent_smoke_cell');
  report.target = target;
  stage = 'posture';
  postureTouched = true;
  await client.call('posture', { ...originalPosture, sneak: !originalPosture.sneak });
  const sneaking = await client.call('status');
  requireCheck(sneaking.sneaking === !originalPosture.sneak, 'posture_not_observed');
  await client.call('posture', originalPosture);
  const postureRestored = await client.call('status');
  requireCheck(postureRestored.sneaking === originalPosture.sneak, 'posture_restore_not_observed');
  postureTouched = false;
  report.checks.posture = true;
  report.checks.postureRestored = true;
  stage = 'planning';
  goal = `HTTP smoke test. Output exactly three steps: observe, goto ${JSON.stringify(target)}, observe. `
    + 'Use only observe and goto. Copy the explicit x,y,z,range exactly. Do not collect, craft, place or interact.';
  const fixture = JSON.stringify({ plan: [{ skill: 'observe', params: {} }, { skill: 'goto', params: target }, { skill: 'observe', params: {} }] });
  let provider;
  if (cloud) {
    provider = new OpenAI({ apiKey: config.deepseek.apiKey, baseURL: config.deepseek.baseUrl, maxRetries: 0, timeout: 30000 });
    report.model = config.deepseek.model;
    // No provider URL/credential is written to the report.
  }
  setLlmCall(async messages => {
    const scoped = messages.map(m => ({ ...m }));
    scoped[0].content += '\nHTTP embodiment: only observe and goto with explicit x,y,z,range are available in this smoke. ' + goal;
    const context = JSON.parse(scoped[1].content);
    if (context.activation) {
      context.activation.allowedSkillNames = context.activation.allowedSkillNames.filter(s => ['observe', 'goto'].includes(s));
      scoped[1].content = JSON.stringify(context);
    }
    if (!cloud) return fixture;
    requireCheck(report.providerCalls < 1, 'provider_call_limit_reached');
    report.providerCalls++;
    const result = await completeWithMetrics(scoped, { client: provider, timeoutMs: 30000, maxTokens: 512, responseFormatJson: false });
    report.providerMetrics = result.responseMetrics;
    report.costNote = 'Cairn estimates use configured/default DeepSeek token rates; these are not the custom provider bill.';
    return result.content;
  });
  // Re-snapshot after preflight/posture so activation compares against the actual planning state.
  const proposedFromSnapshot = await client.settledSnapshot();
  const proposal = await plan(goal, proposedFromSnapshot);
  requireCheck(proposal.ok, 'planner_rejected_response');
  report.plan = proposal.plan;
  requireCheck(proposal.plan.length === 3 && proposal.plan[0].skill === 'observe'
    && proposal.plan[1].skill === 'goto' && proposal.plan[2].skill === 'observe'
    && ['x', 'y', 'z', 'range'].every(k => proposal.plan[1].params[k] === target[k]), 'smoke_plan_contract_failed');
  report.checks.planning = true;
  stage = 'execution';
  movementTouched = true;
  const execution = await executePlan(client, proposal.plan, { proposedFromSnapshot, allowedSkills: ['observe', 'goto'], smokeOrigin: origin });
  report.execution = execution;
  requireCheck(execution.ok, 'execution_failed');
  const after = execution.finalSnapshot;
  requireCheck(after.http.alive && after.health >= before.health, 'health_regressed');
  requireCheck(Math.floor(after.position.x) === Math.floor(target.x) && Math.floor(after.position.z) === Math.floor(target.z), 'movement_not_observed');
  report.checks.movement = true;
  report.checks.execution = true;
  report.ok = true;
} catch (error) {
  // Do not include raw provider exceptions, which can echo request headers/body.
  report.failure = { stage, code: error.code && /^[a-zA-Z0-9_ :./-]{1,240}$/.test(error.code) ? error.code : 'smoke_failed' };
  report.ok = false;
} finally {
  setLlmCall(null);
  if (client.token && postureTouched) {
    try { await client.call('posture', originalPosture); report.checks.postureRestored = true; }
    catch { report.ok = false; report.checks.postureRestored = false; }
  }
  if (client.token && movementTouched && origin) {
    try {
      await client.call('stop', {});
      const returnTarget = { x: Math.floor(origin.x) + 0.5, y: origin.y, z: Math.floor(origin.z) + 0.5 };
      await client.call('move_to', { ...returnTarget, range: 0, timeout: 10000 });
      await client.call('stop', {});
      await delay(250);
      const restored = await client.call('status');
      requireCheck(restored.alive !== false && Math.floor(restored.pos[0]) === Math.floor(origin.x)
        && Math.floor(restored.pos[2]) === Math.floor(origin.z), 'position_restore_failed');
      report.checks.positionRestored = true;
      report.restoredPosition = restored.pos;
    } catch { report.ok = false; report.checks.positionRestored = false; }
  }
  if (client.token) {
    try { await client.logout(); report.checks.logout = true; }
    catch { report.ok = false; report.checks.logout = false; }
  }
  report.finishedAt = new Date().toISOString();
  report.elapsedMs = Date.parse(report.finishedAt) - Date.parse(report.startedAt);
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ok: report.ok, mode: report.mode, checks: report.checks,
    failure: report.failure, providerCalls: report.providerCalls, elapsedMs: report.elapsedMs,
    report: path.join(output, 'report.json') }));
  process.exitCode = report.ok ? 0 : 1;
}
