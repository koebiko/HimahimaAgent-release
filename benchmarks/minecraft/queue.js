import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { captureCode } from './src/storage.js';
import { settleQueueResources } from './src/queue-health.js';
import { prepareRunConfig, runLiveBatch } from './src/live-batch.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const file = path.resolve(process.argv[2] || path.join(root, 'runtime/test-queue.json'));
const command = process.argv[3] || 'status';
const digest = data => createHash('sha256').update(data).digest('hex');
const save = async state => {
  await fs.writeFile(file + '.tmp', JSON.stringify(state, null, 2));
  await fs.rename(file + '.tmp', file);
};
const identity = async () => {
  const code = await captureCode(path.resolve(root, '../..'), path.join(root, 'artifacts'));
  return { code: code.sha256, env: digest(await fs.readFile(path.resolve(root, '../../cairn-fork/.env'))) };
};

if (command === 'init' || command === 'init-full') {
  try { await fs.access(file); throw new Error('queue_already_exists'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  await fs.mkdir(path.dirname(file), { recursive: true });
  const base = JSON.parse(await fs.readFile(path.join(root, 'config.local.json')));
  const full = command === 'init-full';
  const variants = {
    baseline: { ...base, m7: {} },
    survival: { ...base, m7: { survival: true, combat: true } },
    progress: { ...base, m7: { progress: true } },
    ...(full ? { taskEngine: JSON.parse(await fs.readFile(path.join(root, 'config.task-engine.replan.local.json'))) } : {}),
  };
  const configs = {};
  for (const [name, config] of Object.entries(variants)) {
    const target = path.join(path.dirname(file), `queue-${name}.json`);
    const body = JSON.stringify(config, null, 2);
    await fs.writeFile(target, body);
    configs[name] = { file: target, sha256: digest(body) };
  }
  const jobs = (full ? [
    ...['01_skeleton', '02_bed_and_beef', '05_shield', '07_iron_pickaxe', '08_diamond',
      '09_cast_portal', '10_blaze_rods', '12_trade', '13_workshop', '15_three_skeletons']
      .map(task => ({ task, variant: 'baseline', agent: 'api-model' })),
    { task: '07_iron_pickaxe', variant: 'taskEngine', agent: 'task-engine',
      purpose: 'exception_replan' },
  ] : [
    ...['07_iron_pickaxe', '08_diamond', '09_cast_portal', '10_blaze_rods'].map(task => ({ task, variant: 'baseline' })),
    { task: '15_three_skeletons', variant: 'baseline' },
    { task: '15_three_skeletons', variant: 'survival' },
    { task: '08_diamond', variant: 'progress' },
    { task: '05_shield', variant: 'progress' },
  ]).map((job, index) => ({ id: index + 1, ...job, status: 'pending' }));
  await save({ schema: 1, createdAt: new Date().toISOString(), identity: await identity(), configs, jobs,
    note: full
      ? 'Full benchmark except 06_phantom, plus task-engine exception-replan. One coordinator, up to three games, serial model queue.'
      : 'Continuation of interrupted baseline, followed by M7 pilots. Feature flags off for baseline; no phantom. One coordinator, up to three games.' });
} else if (command === 'status') {
  const state = JSON.parse(await fs.readFile(file));
  console.log(JSON.stringify(state.jobs, null, 2));
} else if (command === 'resume') {
  const lock = await fs.open(file + '.lock', 'wx');
  try {
    const state = JSON.parse(await fs.readFile(file));
    if (state.jobs.some(job => job.status === 'running')) throw new Error('active_job_requires_review');
    const currentIdentity = await identity();
    if (currentIdentity.env !== state.identity.env) throw new Error('queue_env_changed_requires_review');
    for (const config of Object.values(state.configs))
      if (digest(await fs.readFile(config.file)) !== config.sha256) throw new Error('queue_config_changed');
    state.revisions ||= [];
    state.revisions.push({ at: new Date().toISOString(), identity: state.identity, reason: 'isolated_task_failure_queue_continuation' });
    for (const job of state.jobs.filter(job => job.status === 'blocked')) {
      job.resourceCheck = await settleQueueResources();
      if (!job.resourceCheck.ready) throw new Error('queue_resources_not_released');
      // The failed trial remains failed. Resume advances to the next task,
      // rather than silently retrying or changing its verdict.
      job.status = 'completed';
    }
    state.identity = currentIdentity;
    await save(state);
  } finally { await lock.close(); await fs.unlink(file + '.lock'); }
} else if (command === 'run') {
  const lock = await fs.open(file + '.lock', 'wx');
  try {
    const state = JSON.parse(await fs.readFile(file));
    if (state.jobs.some(job => job.status === 'running')) throw new Error('interrupted_job_requires_review');
    const args = process.argv.slice(4);
    if (args.length && (args.length !== 2 || args[0] !== '--concurrency')) throw new Error('invalid_queue_arguments');
    const concurrency = args.length ? Number(args[1]) : 1;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3) throw new Error('invalid_concurrency');
    const jobs = state.jobs.filter(job => job.status === 'pending');
    const rows = [];
    for (const job of jobs) {
      const config = state.configs[job.variant];
      const body = await fs.readFile(config.file);
      if (digest(body) !== config.sha256) throw new Error('queue_config_changed');
      const row = { taskId: job.task, agent: job.agent || 'api-model', instance: job.instance || 'default',
        repeat: job.repeat || 0, jobId: job.id };
      rows.push({ ...row, config: prepareRunConfig(JSON.parse(body), [row]) });
    }
    if (!rows.length) { console.log(JSON.stringify({ pending: 0 })); }
    else {
      const admission = await settleQueueResources();
      if (!admission.ready) throw new Error('queue_resources_not_released');
      const { reports } = await runLiveBatch(rows, { concurrency,
      async beforeRun(row, slot) {
      const job = state.jobs.find(entry => entry.id === row.jobId);
      const current = await identity();
      if (JSON.stringify(current) !== JSON.stringify(state.identity)) throw new Error('queue_code_or_env_changed');
      const config = state.configs[job.variant];
      if (digest(await fs.readFile(config.file)) !== config.sha256) throw new Error('queue_config_changed');
      job.status = 'running'; job.slot = slot; job.startedAt = new Date().toISOString(); await save(state);
      },
      async afterRun(report, row, event) {
      const job = state.jobs.find(entry => entry.id === row.jobId);
      job.exitCode = report.outcome === 'success' ? 0 : 1;
      job.result = event; job.finishedAt = new Date().toISOString();
      job.safeToContinue = report.safeToContinue === true;
      job.status = job.safeToContinue ? 'completed' : 'blocked';
      job.resourceCheck = { ready: job.safeToContinue, scope: 'assigned_slot', checkedAt: job.finishedAt };
      await save(state);
      },
      });
      const resources = await settleQueueResources();
      state.lastResourceCheck = resources;
      await save(state);
      if (!resources.ready || reports.some(report => report.outcome !== 'success')) process.exitCode = 1;
    }
  } finally { await lock.close(); await fs.unlink(file + '.lock'); }
} else throw new Error('unknown_queue_command');
