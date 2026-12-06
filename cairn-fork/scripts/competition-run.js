#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import OpenAI from 'openai';
import config from '../src/config.js';
import { completeWithMetrics } from '../src/advisor/deepseek.js';
import { setLlmCall } from '../src/advisor/planner.js';
import { CompetitionClient } from '../src/competition/adapter.js';
import { CompetitionAgent } from '../src/competition/agent.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (fs.existsSync(path.join(ROOT, '.env'))) process.loadEnvFile(path.join(ROOT, '.env'));
const { values } = parseArgs({ options: { goal: { type: 'string' }, 'local-config': { type: 'boolean' },
  'skill-fixture': { type: 'boolean' }, 'max-model-calls': { type: 'string', default: '3' },
  'timeout-seconds': { type: 'string', default: '360' } } });
const maxCalls = Number(values['max-model-calls']);
const timeoutMs = Number(values['timeout-seconds']) * 1000;
if (!values.goal || !Number.isSafeInteger(maxCalls) || maxCalls < 1 || maxCalls > 100 || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  console.error('usage: npm.cmd run competition:run -- --goal "..." [--local-config|--skill-fixture] [--max-model-calls 3] [--timeout-seconds 360]');
  process.exit(1);
}
const output = path.join(ROOT, 'reports/competition-runs', new Date().toISOString().replace(/[:.]/g, '-'));
fs.mkdirSync(output, { recursive: true });
const report = { startedAt: new Date().toISOString(), goal: values.goal, maxModelCalls: maxCalls, timeoutMs,
  model: config.deepseek.model, receipts: [], ok: false };
let client;
const controller = new AbortController();
const onInterrupt = () => controller.abort();
process.once('SIGINT', onInterrupt);
process.once('SIGTERM', onInterrupt);
try {
  let baseUrl = process.env.MC_AGENT_URL || 'http://127.0.0.1:18900/api/v1';
  let username = process.env.MC_AGENT_USERNAME, password = process.env.MC_AGENT_PASSWORD;
  if (values['local-config'] || values['skill-fixture']) {
    if (values['local-config'] && values['skill-fixture']) throw new Error('choose_one_local_config');
    const file = values['skill-fixture'] ? '../local-test/skill-fixture/api-config.json' : '../mc-agent-api/config.json';
    const local = JSON.parse(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));
    if (local.auth.type !== 'offline' || local.http.host !== '127.0.0.1') throw new Error('local_config_must_be_loopback');
    baseUrl = `http://127.0.0.1:${local.http.port}/api/v1`;
    username ||= local.auth.allowedUsernames?.[0] || 'Cairn_Agent';
    password = local.auth.password;
  }
  if (!username || !password || !config.deepseek.apiKey) throw new Error('missing_configuration');
  const provider = new OpenAI({ apiKey: config.deepseek.apiKey, baseURL: config.deepseek.baseUrl, maxRetries: 0, timeout: 30000 });
  let calls = 0;
  setLlmCall(async messages => {
    if (calls >= maxCalls) throw new Error('model_call_limit');
    calls++;
    const scoped = messages.map(m => ({ ...m }));
    scoped[0].content += '\nHTTP embodiment: exposed-only find_blocks (radius <=64). Skills use observed inventory and world prerequisites. '
      + 'Do not assume workstation access or tools. build_from_schematic remains dryRun-only. '
      + 'Runtime-only logout, place_workstation and recover_drops cannot be proposed. Mining and fishing have bounded deadlines.';
    const result = await completeWithMetrics(scoped, { client: provider, timeoutMs: 30000, maxTokens: 1024,
      responseFormatJson: false, signal: controller.signal });
    report.receipts.push(result.responseMetrics);
    return result.content;
  });
  client = new CompetitionClient({ baseUrl });
  await client.login(username, password);
  password = null;
  await client.waitReady();
  report.before = await client.settledSnapshot();
  const agent = new CompetitionAgent(client, { maxReplans: maxCalls - 1, timeoutMs, signal: controller.signal });
  report.result = await agent.pursue(values.goal);
  report.ok = report.result.ok;
  report.providerCalls = calls;
  report.runtimeTrace = agent.state.trace || [];
} catch (error) {
  report.failure = error.code || 'run_failed';
} finally {
  setLlmCall(null);
  if (client?.token) {
    await client.call('stop', {}, { timeoutMs: 3000 }).catch(() => {});
    try { await client.logout(); report.loggedOut = true; }
    catch { report.ok = false; report.loggedOut = false; }
  }
  report.finishedAt = new Date().toISOString();
  report.elapsedMs = Date.parse(report.finishedAt) - Date.parse(report.startedAt);
  report.costNote = 'Cost receipts use Cairn configured/default token prices, not the custom API actual bill.';
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ok: report.ok, reason: report.result?.reason || report.failure, providerCalls: report.providerCalls,
    elapsedMs: report.elapsedMs, report: path.join(output, 'report.json') }));
  process.exitCode = report.ok ? 0 : 1;
}
