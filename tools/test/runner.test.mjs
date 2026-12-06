import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { startRun, waitForRun } from '../lib/runner.mjs';
import { runWorker } from '../lib/worker.mjs';
import { parseArgs } from '../remote-run.mjs';

const commit = 'a'.repeat(40);
async function setup(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-runner-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const specPath = path.join(cwd, 'group.json'), configPath = path.join(cwd, 'remote.json');
  const raw = { schema: 1, name: 'group', experiments: [{ id: 'one' }] };
  await fs.writeFile(specPath, JSON.stringify(raw));
  await fs.writeFile(configPath, JSON.stringify({ host: 'worker', root: '/srv/runs', profiles: '/srv/profiles.json', remote: 'origin' }));
  return { cwd, specPath, configPath, raw };
}

function fakeGit(calls, { pushError } = {}) {
  return async (command, args, options) => {
    calls.push({ command, args, options });
    const value = args[0] === 'status' || args[0] === 'submodule' ? ''
      : args[0] === 'rev-parse' ? commit
        : args[0] === 'symbolic-ref' ? 'main'
          : args[0] === 'remote' ? 'https://example.invalid/repo.git' : '';
    if (args[0] === 'push' && pushError) throw pushError;
    return { stdout: value, stderr: '' };
  };
}

test('spec validation completes before push; failed push never dispatches remote work', async t => {
  const f = await setup(t), calls = [];
  let dispatched = false;
  await assert.rejects(startRun({ cwd: f.cwd, specPath: f.specPath, remoteConfigPath: f.configPath,
    execFile: fakeGit(calls, { pushError: new Error('push rejected') }),
    compile: async raw => { assert.deepEqual(raw, f.raw); return { schema: 1, name: 'group', experiments: [] }; },
    remoteCall: async () => { dispatched = true; } }), /push rejected/);
  assert.equal(calls.some(call => call.args[0] === 'push'), true);
  assert.equal(dispatched, false);
});

test('compile failure prevents push and remote dispatch', async t => {
  const f = await setup(t), calls = [];
  await assert.rejects(startRun({ cwd: f.cwd, specPath: f.specPath, remoteConfigPath: f.configPath,
    execFile: fakeGit(calls), compile: async () => { throw new Error('invalid local spec'); },
    remoteCall: async () => assert.fail('must not dispatch') }), /invalid local spec/);
  assert.equal(calls.some(call => call.args[0] === 'push'), false);
});

test('harness run refreshes configured bundles from the committed source and exact API pin', async t => {
  const f = await setup(t);
  const exec = promisify(execFile);
  const git = async (cwd, ...args) => (await exec('git', args, { cwd })).stdout.trim();
  const commitEmpty = (cwd, message) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-m', message);
  const apiSource = path.join(f.cwd, 'api-source'), cwd = path.join(f.cwd, 'main');
  await git(f.cwd, 'init', '-b', 'main', apiSource);
  await commitEmpty(apiSource, 'pinned');
  const pin = await git(apiSource, 'rev-parse', 'HEAD');
  await git(f.cwd, 'init', '-b', 'main', cwd);
  await git(cwd, '-c', 'protocol.file.allow=always', 'submodule', 'add', apiSource, 'mc-agent-api');
  await commitEmpty(cwd, 'record pin');
  const sourceCommit = await git(cwd, 'rev-parse', 'HEAD');
  const api = path.join(cwd, 'mc-agent-api');
  await commitEmpty(api, 'newer local branch tip');
  const newer = await git(api, 'rev-parse', 'HEAD');
  await git(api, 'checkout', '--detach', pin);
  await fs.writeFile(f.configPath, JSON.stringify({ host: 'worker', root: '/srv/runs', profiles: '/srv/profiles.json',
    repository: '/srv/old-main.bundle', python: '/srv/model env/bin/python',
    submoduleRepositories: { 'mc-agent-api': '/srv/old-api.bundle', other: '/srv/other.bundle' } }));
  const published = new Set();
  await startRun({ cwd, specPath: f.specPath, remoteConfigPath: f.configPath,
    execFile: (command, args, options) => {
      assert.notEqual(args[0], 'push');
      return exec(command, args, options);
    },
    compile: async raw => raw,
    publish: async (config, sha, file) => {
      const checkout = path.join(f.cwd, sha);
      await git(f.cwd, 'clone', '--', file, checkout);
      assert.equal(await git(checkout, 'rev-parse', 'HEAD'), sha);
      if (sha === pin) await assert.rejects(git(checkout, 'cat-file', '-e', newer));
      published.add(sha);
      return `${config.root}/sources/${sha}.bundle`;
    },
    remoteCall: async (config, action, id, payload) => {
      const request = JSON.parse(Buffer.from(payload, 'base64').toString());
      assert.deepEqual(published, new Set([sourceCommit, pin]));
      assert.equal(request.repository, `${config.root}/sources/${sourceCommit}.bundle`);
      assert.equal(request.python, '/srv/model env/bin/python');
      assert.deepEqual(request.submoduleRepositories, {
        'mc-agent-api': `${config.root}/sources/${pin}.bundle`, other: '/srv/other.bundle',
      });
    } });
});

test('a detached bundle deployment reconstructs a shallow pinned API on the worker', async t => {
  const f = await setup(t);
  const exec = promisify(execFile);
  const git = async (cwd, ...args) => (await exec('git', args, { cwd })).stdout.trim();
  const commit = (cwd, message) => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '-m', message);
  const apiSource = path.join(f.cwd, 'api source'), cwd = path.join(f.cwd, 'main 路径');
  await git(f.cwd, 'init', '-b', 'main', apiSource);
  await commit(apiSource, 'parent');
  await commit(apiSource, 'pinned');
  const pin = await git(apiSource, 'rev-parse', 'HEAD');
  await git(f.cwd, 'init', '-b', 'main', cwd);
  await git(cwd, '-c', 'protocol.file.allow=always', 'submodule', 'add', '--depth', '1',
    pathToFileURL(apiSource).href, 'mc-agent-api');
  await commit(cwd, 'record pin');
  await git(cwd, 'checkout', '--detach', 'HEAD');
  assert.equal(await git(path.join(cwd, 'mc-agent-api'), 'rev-parse', '--is-shallow-repository'), 'true');
  await fs.writeFile(f.configPath, JSON.stringify({ host: 'worker', root: '/srv/runs', profiles: '/srv/profiles.json',
    repository: '/srv/old-main.bundle' }));
  await startRun({ cwd, specPath: f.specPath, remoteConfigPath: f.configPath, compile: async raw => raw,
    publish: async (_config, sha, file) => {
      const destination = path.join(f.cwd, sha + '.bundle');
      await fs.copyFile(file, destination);
      return destination;
    },
    remoteCall: async (_config, _action, id, payload) => {
      const request = JSON.parse(Buffer.from(payload, 'base64').toString());
      assert.deepEqual(request.apiShallow, [pin]);
      request.root = path.join(f.cwd, 'worker');
      const requestDir = path.join(request.root, 'requests', id);
      await fs.mkdir(requestDir, { recursive: true });
      await fs.writeFile(path.join(requestDir, 'request.json'), JSON.stringify(request));
      await fs.writeFile(path.join(requestDir, 'receipt.json'), '{}');
      const receipt = await runWorker({ requestDir, runCommand: async (command, args, options) => {
        if (command === 'git') await exec(command, args, options);
        if (command === 'node') await fs.writeFile(args[args.indexOf('--state') + 1],
          JSON.stringify({ status: 'completed', jobs: [] }));
      } });
      assert.equal(receipt.deployment, 'completed', receipt.error);
      assert.equal(receipt.execution, 'completed', receipt.error);
      assert.equal(await git(path.join(receipt.runDir, 'checkout', 'mc-agent-api'), 'rev-parse', 'HEAD'), pin);
    } });
});

test('--remote-config is assigned to the option consumed by run', () => {
  assert.equal(parseArgs(['run', '--spec', 'g.json', '--remote-config', 'custom.json']).remoteConfig, 'custom.json');
});

test('wait polls through deployment completion until execution completes', async t => {
  const f = await setup(t), results = [
    { deployment: 'completed', execution: 'running' },
    { deployment: 'completed', execution: 'completed', stateStatus: 'completed' },
  ];
  let calls = 0;
  const result = await waitForRun({ cwd: f.cwd, remoteConfigPath: f.configPath, id: 'b'.repeat(32), intervalMs: 0,
    remoteCall: async () => { calls++; return results.shift(); } });
  assert.equal(calls, 2);
  assert.equal(result.execution, 'completed');
});

test('wait stops on busy or interrupted supervisors', async t => {
  const f = await setup(t);
  for (const terminal of [{ deployment: 'busy' }, { deployment: 'completed', execution: 'interrupted' }]) {
    let calls = 0;
    const result = await waitForRun({ cwd: f.cwd, remoteConfigPath: f.configPath, id: 'c'.repeat(32), intervalMs: 0,
      remoteCall: async () => { calls++; return terminal; } });
    assert.equal(calls, 1);
    assert.equal(result, terminal);
  }
});

test('uncertain dispatch includes the generated rerun id for a safe status query', async t => {
  const f = await setup(t), calls = [];
  let dispatchedId;
  await assert.rejects(startRun({ cwd: f.cwd, specPath: f.specPath, remoteConfigPath: f.configPath, rerun: true,
    execFile: fakeGit(calls), compile: async raw => raw,
    remoteCall: async (config, action, id) => { dispatchedId = id; throw new Error('connection lost'); } }), error => {
    assert.equal(error.runId, dispatchedId);
    assert.ok(error.message.includes(dispatchedId));
    return true;
  });
  assert.match(dispatchedId, /^[a-f0-9]{32}$/);
});

test('the harness environment selects MC_JEV_MODEL_DIR from the spec', async () => {
  const { harnessEnvFor } = await import('../lib/worker.mjs');
  const selected = harnessEnvFor({ root: '/srv/runs', spec: {
    experiments: [{ id: 'one' }, { id: 'two', jevModel: 'decider-4b' }] } });
  assert.equal(selected.MC_JEV_MODEL_DIR, 'decider-4b');
  assert.equal(selected.MC_PYTHON_ENV_CACHE_DIR, path.join('/srv/runs', 'cache', 'python-env'));
  assert.equal(harnessEnvFor({ root: '/srv/runs', spec: { experiments: [{ id: 'one' }] } }).MC_JEV_MODEL_DIR, undefined);
  assert.equal(harnessEnvFor({ root: '/srv/runs', spec: { experiments: [{ id: 'one' }], defaults: { jevModel: 'decider-4b' } } })
    .MC_JEV_MODEL_DIR, 'decider-4b');
});
