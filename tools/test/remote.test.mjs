import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runWorker } from '../lib/worker.mjs';

async function fixture(t, { mode = 'run', state = null, receipt = {} } = {}) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-worker-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const root = path.join(base, 'remote root'), requestDir = path.join(root, 'requests', 'a'.repeat(32));
  const runDir = path.join(root, 'runs', 'a'.repeat(32));
  await fs.mkdir(requestDir, { recursive: true });
  await fs.mkdir(runDir, { recursive: true });
  const request = { id: 'a'.repeat(32), root, repository: 'repo', commit: '1'.repeat(40), profiles: '/remote/profiles.json', envFile: undefined,
    spec: { schema: 1, name: 'demo', experiments: [] } };
  await fs.writeFile(path.join(requestDir, 'request.json'), JSON.stringify(request));
  await fs.writeFile(path.join(requestDir, 'spec.json'), JSON.stringify(request.spec));
  if (state) await fs.writeFile(path.join(runDir, 'state.json'), JSON.stringify(state));
  await fs.writeFile(path.join(requestDir, 'receipt.json'), JSON.stringify({ id: request.id, ...receipt }));
  return { base, root, requestDir, runDir, request, mode };
}

function successfulCommand(calls, stateStatus = 'completed') {
  return async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'clone') await fs.mkdir(args.at(-1), { recursive: true });
    if (command === 'node') {
      const stateArg = args[args.indexOf('--state') + 1];
      await fs.mkdir(path.dirname(stateArg), { recursive: true });
      await fs.writeFile(stateArg, JSON.stringify({ schema: 1, name: 'demo', commit: '1'.repeat(40), status: stateStatus, jobs: [] }));
    }
  };
}

test('run deploys a fixed checkout and invokes harness with all mutable files outside checkout', async t => {
  const f = await fixture(t), calls = [];
  const result = await runWorker({ requestDir: f.requestDir, mode: 'run', runCommand: successfulCommand(calls) });
  assert.equal(result.deployment, 'completed');
  assert.equal(result.execution, 'completed');
  assert.equal(result.runDir, f.runDir);
  const harness = calls.find(call => call.command === 'node');
  assert.deepEqual(harness.args.slice(0, 2), ['benchmarks/minecraft/experiments.js', 'run']);
  assert.equal(harness.args[harness.args.indexOf('--commit') + 1], f.request.commit);
  assert.equal(path.dirname(harness.args[harness.args.indexOf('--spec') + 1]), f.requestDir);
  assert.equal(path.dirname(harness.args[harness.args.indexOf('--state') + 1]), f.runDir);
  assert.equal(harness.args[harness.args.indexOf('--profiles') + 1], f.request.profiles);
  assert.equal(calls.filter(call => call.command === 'npm').length, 2);
  assert.equal(await fs.stat(path.join(f.root, 'active-run.json')).then(() => true, () => false), false);
});

test('deployment failure is queryable and releases the root lock', async t => {
  const f = await fixture(t);
  const result = await runWorker({ requestDir: f.requestDir, mode: 'run', runCommand: async () => { throw new Error('offline git failure'); } });
  assert.equal(result.deployment, 'failed');
  assert.match(result.error, /offline git failure/);
  await assert.rejects(fs.stat(path.join(f.root, 'active-run.json')));
});

test('latency runs use the Python lease launcher without installing game dependencies or submodules', async t => {
  const f = await fixture(t), calls = [];
  f.request.spec.kind = 'model-latency';
  f.request.python = '/srv/model env/bin/python';
  await fs.writeFile(path.join(f.requestDir, 'request.json'), JSON.stringify(f.request));
  const result = await runWorker({ requestDir: f.requestDir, runCommand: async (command, args, options) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'clone') await fs.mkdir(args.at(-1), { recursive: true });
    if (command === f.request.python) await fs.writeFile(path.join(f.runDir, 'state.json'), JSON.stringify({ status: 'completed', jobs: [] }));
  } });
  assert.equal(result.execution, 'completed');
  assert.equal(calls.filter(x => x.command === 'npm' || x.args.includes('submodule')).length, 0);
  const python = calls.find(x => x.command === f.request.python);
  assert.ok(python.args[0].endsWith('model-latency-launch.py'));
  assert.equal(python.args[python.args.indexOf('--commit') + 1], f.request.commit);
});

test('deployment uses configured submodule source while keeping the recorded commit', async t => {
  const f = await fixture(t), calls = [];
  f.request.submoduleRepositories = { 'mc-agent-api': '/srv/api.bundle' };
  await fs.writeFile(path.join(f.requestDir, 'request.json'), JSON.stringify(f.request));
  await runWorker({ requestDir: f.requestDir, runCommand: successfulCommand(calls) });
  const configIndex = calls.findIndex(call => call.command === 'git' && call.args.includes('submodule.mc-agent-api.url'));
  const updateIndex = calls.findIndex(call => call.command === 'git' && call.args.includes('update'));
  assert.ok(configIndex >= 0 && configIndex < updateIndex);
  assert.equal(calls[configIndex].args.at(-1), '/srv/api.bundle');
  assert.ok(calls[updateIndex].args.includes('protocol.file.allow=always'));
});

test('a second group reports busy without changing the active owner or receipt', async t => {
  const f = await fixture(t), owner = { id: 'b'.repeat(32), pid: process.pid };
  await fs.writeFile(path.join(f.root, 'active-run.json'), JSON.stringify(owner));
  const before = await fs.readFile(path.join(f.requestDir, 'receipt.json'), 'utf8');
  let invoked = false;
  const result = await runWorker({ requestDir: f.requestDir, mode: 'run', runCommand: async () => { invoked = true; } });
  assert.equal(result.deployment, 'busy');
  assert.equal(result.activeRunId, owner.id);
  assert.equal(invoked, false);
  assert.notEqual(await fs.readFile(path.join(f.requestDir, 'receipt.json'), 'utf8'), before);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.requestDir, 'receipt.json'), 'utf8')).deployment, 'busy');
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(f.root, 'active-run.json'), 'utf8')), owner);
});

test('same request already owned by a live supervisor leaves its receipt untouched', async t => {
  const f = await fixture(t), owner = { id: f.request.id, pid: process.pid };
  await fs.writeFile(path.join(f.root, 'active-run.json'), JSON.stringify(owner));
  const before = await fs.readFile(path.join(f.requestDir, 'receipt.json'), 'utf8');
  const result = await runWorker({ requestDir: f.requestDir, mode: 'run', runCommand: async () => assert.fail('must not run') });
  assert.equal(result.deployment, undefined);
  assert.equal(await fs.readFile(path.join(f.requestDir, 'receipt.json'), 'utf8'), before);
});

test('resume only calls harness resume with state and does not deploy or copy environment', async t => {
  const state = { schema: 1, name: 'demo', status: 'stopped', jobs: [{ id: 'x', status: 'pending' }] };
  const f = await fixture(t, { state, receipt: { deployment: 'completed', execution: 'failed', error: 'previous failure', runDir: undefined } });
  const calls = [];
  const result = await runWorker({ requestDir: f.requestDir, mode: 'resume', runCommand: successfulCommand(calls) });
  assert.equal(result.deployment, 'completed');
  assert.equal(result.execution, 'completed');
  assert.equal(result.error, undefined);
  assert.deepEqual(calls.map(call => call.command), ['node']);
  assert.deepEqual(calls[0].args.slice(0, 3), ['benchmarks/minecraft/experiments.js', 'resume', '--state']);
  assert.equal(calls[0].args.length, 4);
});

async function setupLockableCheckout(checkout, extraArtifacts = false) {
  for (const pkg of ['cairn-fork', 'mc-agent-api']) {
    const dir = path.join(checkout, pkg);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: pkg, version: '1.0.0' }));
    await fs.writeFile(path.join(dir, 'package-lock.json'), JSON.stringify({ name: pkg, lockfileVersion: 3 }));
  }
  await fs.mkdir(path.join(checkout, '.git'), { recursive: true });
  await fs.writeFile(path.join(checkout, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await fs.mkdir(path.join(checkout, 'mc-agent-api', '.git'), { recursive: true });
  if (extraArtifacts) {
    await fs.mkdir(path.join(checkout, 'benchmarks', 'minecraft', 'runtime', 'trial-1', 'skill-test-world'), { recursive: true });
    await fs.writeFile(path.join(checkout, 'benchmarks', 'minecraft', 'runtime', 'trial-1', 'skill-test-world', 'region.mca'), 'world');
    await fs.writeFile(path.join(checkout, 'benchmarks', 'minecraft', 'runtime', 'trial-1', 'agent-report.json'), '{"ok":true}');
    await fs.writeFile(path.join(checkout, 'benchmarks', 'minecraft', 'runtime', 'trial-1', 'environment.jsonl.gz'), 'gz');
    await fs.mkdir(path.join(checkout, 'benchmarks', 'minecraft', 'reports'), { recursive: true });
    await fs.writeFile(path.join(checkout, 'benchmarks', 'minecraft', 'reports', 'summary.json'), '{}');
    await fs.mkdir(path.join(checkout, 'benchmarks', 'minecraft', 'artifacts'), { recursive: true });
    await fs.writeFile(path.join(checkout, 'benchmarks', 'minecraft', 'artifacts', 'code.json'), '{}');
    await fs.mkdir(path.join(checkout, 'benchmarks', 'minecraft', '.bundler-cache'), { recursive: true });
    await fs.writeFile(path.join(checkout, 'benchmarks', 'minecraft', '.bundler-cache', 'blob'), 'x');
  }
}

test('worker caches node_modules by package-lock hash across runs and forwards shared cache env dirs', async t => {
  const f1 = await fixture(t);
  const run2Id = 'b'.repeat(32);
  const reqDir2 = path.join(f1.root, 'requests', run2Id);
  const runDir2 = path.join(f1.root, 'runs', run2Id);
  await fs.mkdir(reqDir2, { recursive: true });
  await fs.mkdir(runDir2, { recursive: true });
  const req2 = { ...f1.request, id: run2Id };
  await fs.writeFile(path.join(reqDir2, 'request.json'), JSON.stringify(req2));
  await fs.writeFile(path.join(reqDir2, 'spec.json'), JSON.stringify(req2.spec));
  await fs.writeFile(path.join(reqDir2, 'receipt.json'), JSON.stringify({ id: run2Id }));

  const makeRunner = calls => async (command, args, options = {}) => {
    calls.push({ command, args, options });
    if (command === 'git' && args[0] === 'clone') {
      await setupLockableCheckout(args.at(-1));
    }
    if (command === 'npm' && args[0] === 'ci') {
      const modDir = path.join(options.cwd, 'node_modules', 'minecraft-data');
      await fs.mkdir(modDir, { recursive: true });
      await fs.writeFile(path.join(modDir, 'package.json'), '{"name":"minecraft-data"}');
    }
    if (command === 'node') {
      const checkout = options.cwd;
      // During execution, dependencies must resolve via checkout/*/node_modules.
      await fs.stat(path.join(checkout, 'cairn-fork', 'node_modules', 'minecraft-data', 'package.json'));
      await fs.stat(path.join(checkout, 'mc-agent-api', 'node_modules', 'minecraft-data', 'package.json'));
      assert.equal(options.env.MC_BUNDLER_CACHE_DIR, path.join(f1.root, 'cache', 'bundler'));
      assert.equal(options.env.MC_PYTHON_ENV_CACHE_DIR, path.join(f1.root, 'cache', 'python-env'));
      const stateArg = args[args.indexOf('--state') + 1];
      await fs.writeFile(stateArg, JSON.stringify({ status: 'completed', jobs: [] }));
    }
  };

  const calls1 = [];
  const res1 = await runWorker({ requestDir: f1.requestDir, mode: 'run', runCommand: makeRunner(calls1) });
  assert.equal(res1.execution, 'completed');
  assert.equal(calls1.filter(c => c.command === 'npm').length, 2);

  const calls2 = [];
  const res2 = await runWorker({ requestDir: reqDir2, mode: 'run', runCommand: makeRunner(calls2) });
  assert.equal(res2.execution, 'completed');
  assert.equal(calls2.filter(c => c.command === 'npm').length, 0, 'second run must hit shared node_modules cache');
});

test('pruneRunArtifacts strips heavy transient artifacts on completion while keeping reports, shared cache, and failed resume state', async t => {
  const exists = p => fs.lstat(p).then(() => true, () => false);

  // Completed run: strips worlds, .git, .bundler-cache, python-env, mc-agent-api.git, and checkout node_modules links.
  const fDone = await fixture(t);
  const doneCheckout = path.join(fDone.runDir, 'checkout');
  await fs.mkdir(path.join(fDone.runDir, 'mc-agent-api.git'), { recursive: true });
  await fs.mkdir(path.join(fDone.runDir, 'python-env', 'bin'), { recursive: true });
  await fs.writeFile(path.join(fDone.runDir, 'python-env', 'bin', 'python'), '');

  const doneRes = await runWorker({
    requestDir: fDone.requestDir,
    mode: 'run',
    runCommand: async (command, args, options = {}) => {
      if (command === 'git' && args[0] === 'clone') await setupLockableCheckout(args.at(-1), true);
      if (command === 'npm' && args[0] === 'ci') {
        const modDir = path.join(options.cwd, 'node_modules', 'minecraft-data');
        await fs.mkdir(modDir, { recursive: true });
        await fs.writeFile(path.join(modDir, 'package.json'), '{"name":"minecraft-data"}');
      }
      if (command === 'node') {
        await fs.writeFile(args[args.indexOf('--state') + 1], JSON.stringify({ status: 'completed', jobs: [] }));
      }
    },
  });
  assert.equal(doneRes.execution, 'completed');
  assert.equal(await exists(path.join(fDone.runDir, 'mc-agent-api.git')), false);
  assert.equal(await exists(path.join(fDone.runDir, 'python-env')), false);
  assert.equal(await exists(path.join(doneCheckout, 'benchmarks', 'minecraft', '.bundler-cache')), false);
  assert.equal(await exists(path.join(doneCheckout, 'benchmarks', 'minecraft', 'runtime', 'trial-1', 'skill-test-world')), false);
  assert.equal(await exists(path.join(doneCheckout, 'cairn-fork', 'node_modules')), false);
  assert.equal(await exists(path.join(doneCheckout, 'mc-agent-api', 'node_modules')), false);
  // Preserved outputs, git metadata, and shared cache contents:
  assert.equal(await exists(path.join(doneCheckout, '.git')), true);
  assert.equal(await exists(path.join(doneCheckout, 'mc-agent-api', '.git')), true);
  assert.equal(await exists(path.join(fDone.runDir, 'state.json')), true);
  assert.equal(await exists(path.join(doneCheckout, 'benchmarks', 'minecraft', 'reports', 'summary.json')), true);
  assert.equal(await exists(path.join(doneCheckout, 'benchmarks', 'minecraft', 'artifacts', 'code.json')), true);
  assert.equal(await exists(path.join(doneCheckout, 'benchmarks', 'minecraft', 'runtime', 'trial-1', 'agent-report.json')), true);
  assert.equal(await exists(path.join(doneCheckout, 'benchmarks', 'minecraft', 'runtime', 'trial-1', 'environment.jsonl.gz')), true);
  const cacheNodes = await fs.readdir(path.join(fDone.root, 'cache', 'node'));
  assert.equal(cacheNodes.length, 2);
  for (const dir of cacheNodes) {
    assert.equal(await exists(path.join(fDone.root, 'cache', 'node', dir, 'node_modules', 'minecraft-data', 'package.json')), true);
  }

  // Failed run: deletes heavy world & temp bare repo, but keeps node_modules links & .git for resume.
  const fFail = await fixture(t);
  const failCheckout = path.join(fFail.runDir, 'checkout');
  await fs.mkdir(path.join(fFail.runDir, 'mc-agent-api.git'), { recursive: true });
  const failRes = await runWorker({
    requestDir: fFail.requestDir,
    mode: 'run',
    runCommand: async (command, args, options = {}) => {
      if (command === 'git' && args[0] === 'clone') await setupLockableCheckout(args.at(-1), true);
      if (command === 'npm' && args[0] === 'ci') {
        const modDir = path.join(options.cwd, 'node_modules', 'minecraft-data');
        await fs.mkdir(modDir, { recursive: true });
        await fs.writeFile(path.join(modDir, 'package.json'), '{"name":"minecraft-data"}');
      }
      if (command === 'node') {
        await fs.writeFile(args[args.indexOf('--state') + 1], JSON.stringify({ status: 'failed', jobs: [] }));
      }
    },
  });
  assert.equal(failRes.execution, 'failed');
  assert.equal(await exists(path.join(fFail.runDir, 'mc-agent-api.git')), false);
  assert.equal(await exists(path.join(failCheckout, 'benchmarks', 'minecraft', 'runtime', 'trial-1', 'skill-test-world')), false);
  assert.equal(await exists(path.join(failCheckout, '.git')), true);
  assert.equal(await exists(path.join(failCheckout, 'cairn-fork', 'node_modules', 'minecraft-data', 'package.json')), true);
});
