import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { TASKS, getTask } from './src/tasks.js';
import { buildMatrix } from './src/runner.js';
import { evaluate } from './src/evaluator.js';
import { readReport } from './src/storage.js';
import { validateTaskEngineTask } from './src/task-engine-agent.js';
import { prepareRunConfig, runLiveBatch } from './src/live-batch.js';

const { values } = parseArgs({ options: {
  list: { type: 'boolean' }, plan: { type: 'boolean' }, live: { type: 'boolean' }, help: { type: 'boolean' },
  observer: { type: 'boolean', default: false },
  tasks: { type: 'string', default: '01_skeleton,07_iron_pickaxe,13_workshop' },
  instances: { type: 'string', default: 'default' }, agents: { type: 'string', default: 'api-model' },
  repeats: { type: 'string', default: '1' }, config: { type: 'string', default: fileURLToPath(new URL('./config.local.json', import.meta.url)) },
  'timeout-ms': { type: 'string' },
  concurrency: { type: 'string', default: '1' },
  'action-interface': { type: 'string' },
  replay: { type: 'string' },
} });

async function main() {
  if (values.help || !values.list && !values.plan && !values.live && !values.replay) {
    console.log('node benchmarks/minecraft/cli.js --list | --plan | --live --config <file> [--observer] | --replay <evidence.json>\n'
      + 'Options: --tasks id,id --instances default,mirror --agents cairn,api-model,script,task-engine --repeats N\n'
      + 'Live observer mode reserves three extra player slots and defaults new players to spectator.\n'
      + 'Shared api-model controller: --action-interface raw|skills|mixed\n'
      + 'Parallel games: --concurrency 1|2|3; model requests share one serial queue.\n'
      + 'Live model calls are limited by each task time budget.');
    return;
  }
  if (values.list) {
    console.log(JSON.stringify(TASKS.map(({ id, goal, budgetMs, scenario, status, qualification }) => ({ id, goal, budgetMs,
      scenario, implementation: status || 'planned', qualification: qualification || 'not_model_verified' })), null, 2));
    return;
  }
  if (values.replay) {
    const data = await readReport(values.replay);
    const task = getTask(data.taskId);
    const state = data.state || data.observations?.at(-1)?.state;
    if (!state) throw new Error('replay_has_no_state');
    console.log(JSON.stringify({ mode: 'replay', taskId: task.id, result: evaluate(task, state, { runId: data.runId, deadlineMs: data.budgetMs }) }, null, 2));
    return;
  }
  const matrix = buildMatrix({ tasks: values.tasks.split(','), instances: values.instances.split(','), agents: values.agents.split(','), repeats: Number(values.repeats) });
  const concurrency = Number(values.concurrency);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3) throw new Error('invalid_concurrency');
  for (const run of matrix) getTask(run.taskId);
  for (const run of matrix) if (run.agent === 'task-engine') validateTaskEngineTask(run.taskId);
  if (values.plan) {
    console.log(JSON.stringify({ mode: 'plan', concurrency, modelConcurrency: 1, runs: matrix, maxTaskWallMs: matrix.reduce((total, row) => total + getTask(row.taskId).budgetMs, 0), note: 'Sum of task budgets, not a parallel batch elapsed-time estimate; setup/cleanup costs and model tokens are not estimated.' }, null, 2));
    return;
  }
  const overrideTimeout = values['timeout-ms'] === undefined ? undefined : Number(values['timeout-ms']);
  const config = prepareRunConfig(JSON.parse(await fs.readFile(path.resolve(values.config), 'utf8')), matrix,
    { actionInterface: values['action-interface'], timeoutMs: overrideTimeout });
  const { reports } = await runLiveBatch(matrix.map(row => ({ ...row, config })),
    { concurrency, observerMode: values.observer, timeoutMs: overrideTimeout });
  if (reports.some(report => report.outcome !== 'success')) process.exitCode = 1;
}

try { await main(); }
catch (error) {
  console.error(/^[a-z0-9_:.-]{1,120}$/i.test(error.message) ? error.message : 'benchmark_failed');
  process.exitCode = 1;
}
