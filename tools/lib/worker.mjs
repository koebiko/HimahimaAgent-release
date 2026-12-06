import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

function defaultRun(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'inherit', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => {
      process.stderr.write(chunk);
      stderr = (stderr + chunk).slice(-65536);
    });
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(Object.assign(
      new Error(stderr || `${command} failed with exit code ${code}`), { code: code ?? 1 })));
  });
}

function atomicWrite(file, value) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function processState(pid) {
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return error.code === 'ESRCH' ? 'dead' : error.code === 'EPERM' ? 'alive' : 'unknown'; }
}

async function ensureNodeModules({ root, pkgDir, pkgName, runCommand }) {
  const lockPath = path.join(pkgDir, 'package-lock.json');
  if (!fs.existsSync(lockPath)) {
    await runCommand('npm', ['ci'], { cwd: pkgDir });
    return;
  }
  const lockHash = createHash('sha256').update(fs.readFileSync(lockPath)).digest('hex').slice(0, 16);
  const nodeMajor = process.versions.node.split('.')[0];
  const cacheDir = path.join(root, 'cache', 'node', `${pkgName}-node${nodeMajor}-${lockHash}`);
  const readyFile = path.join(cacheDir, '.ready');
  const cachedModules = path.join(cacheDir, 'node_modules');
  if (!fs.existsSync(readyFile) || !fs.existsSync(cachedModules)) {
    const staging = `${cacheDir}.${process.pid}.${Date.now()}.tmp`;
    fs.mkdirSync(staging, { recursive: true });
    try {
      fs.copyFileSync(path.join(pkgDir, 'package.json'), path.join(staging, 'package.json'));
      fs.copyFileSync(lockPath, path.join(staging, 'package-lock.json'));
      const npmrcPath = path.join(pkgDir, '.npmrc');
      if (fs.existsSync(npmrcPath)) fs.copyFileSync(npmrcPath, path.join(staging, '.npmrc'));
      await runCommand('npm', ['ci'], { cwd: staging });
      fs.writeFileSync(path.join(staging, '.ready'), `${lockHash}\n`, { mode: 0o600 });
      fs.mkdirSync(path.dirname(cacheDir), { recursive: true });
      if (!fs.existsSync(cacheDir)) fs.renameSync(staging, cacheDir);
      else fs.rmSync(staging, { recursive: true, force: true });
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
  }
  const linkDir = path.join(pkgDir, 'node_modules');
  fs.rmSync(linkDir, { recursive: true, force: true });
  fs.mkdirSync(linkDir, { recursive: true });
  for (const entry of fs.readdirSync(cachedModules)) {
    fs.symlinkSync(path.join(cachedModules, entry), path.join(linkDir, entry));
  }
}

function pruneRunArtifacts({ runDir, checkout, completed }) {
  try {
    fs.rmSync(path.join(runDir, 'mc-agent-api.git'), { recursive: true, force: true });
    const runtimeDir = path.join(checkout, 'benchmarks', 'minecraft', 'runtime');
    if (fs.existsSync(runtimeDir)) {
      for (const entry of fs.readdirSync(runtimeDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const trialDir = path.join(runtimeDir, entry.name);
        for (const worldDir of ['skill-test-world', 'world', 'world_nether', 'world_the_end']) {
          fs.rmSync(path.join(trialDir, worldDir), { recursive: true, force: true });
        }
      }
    }
    if (completed) {
      for (const target of [
        path.join(checkout, 'cairn-fork', 'node_modules'),
        path.join(checkout, 'mc-agent-api', 'node_modules'),
        path.join(checkout, 'benchmarks', 'minecraft', '.bundler-cache'),
        path.join(runDir, 'python-env'),
      ]) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      // Keep the newest two checkpoint manifests per run; world archives are
      // content-addressed and also referenced by report restore recipes, so they
      // are never pruned here.
      const checkpointRoot = path.join(checkout, 'benchmarks', 'minecraft', 'artifacts', 'checkpoints');
      if (fs.existsSync(checkpointRoot)) {
        for (const run of fs.readdirSync(checkpointRoot, { withFileTypes: true })) {
          if (!run.isDirectory()) continue;
          const dir = path.join(checkpointRoot, run.name);
          const manifests = fs.readdirSync(dir).filter(file => file.endsWith('.json'))
            .sort((a, b) => (Number.parseInt(b, 10) || 0) - (Number.parseInt(a, 10) || 0));
          for (const file of manifests.slice(2)) fs.rmSync(path.join(dir, file), { force: true });
        }
      }
    }
  } catch { /* Best-effort pruning must never mask execution status. */ }
}

/** Worker environment for the harness: cache roots plus the decision-model directory the spec selects. */
export function harnessEnvFor(req) {
  const harnessEnv = {
    ...process.env,
    MC_BUNDLER_CACHE_DIR: path.join(req.root, 'cache', 'bundler'),
    MC_PYTHON_ENV_CACHE_DIR: path.join(req.root, 'cache', 'python-env'),
  };
  const jevModel = req.spec?.experiments?.find(row => row.jevModel !== undefined)?.jevModel
    ?? req.spec?.defaults?.jevModel;
  if (typeof jevModel === 'string' && jevModel.trim()) harnessEnv.MC_JEV_MODEL_DIR = jevModel.trim();
  return harnessEnv;
}

export async function runWorker({ requestDir, mode = 'run', runCommand = defaultRun }) {
  const req = JSON.parse(fs.readFileSync(path.join(requestDir, 'request.json'), 'utf8'));
  const receiptPath = path.join(requestDir, 'receipt.json');
  const lockPath = path.join(req.root, 'active-run.json');
  const runDir = path.join(req.root, 'runs', req.id);
  const checkout = path.join(runDir, 'checkout');
  let receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
  const save = (patch, { clearError = false } = {}) => {
    receipt = { ...receipt, ...patch, updatedAt: new Date().toISOString() };
    if (clearError) { delete receipt.error; delete receipt.exitCode; }
    atomicWrite(receiptPath, receipt);
  };

  function acquire() {
    fs.mkdirSync(req.root, { recursive: true });
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(fd, JSON.stringify({ id: req.id, pid: process.pid, startedAt: new Date().toISOString() }));
        fs.closeSync(fd);
        return { acquired: true };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let content, owner;
        try { content = fs.readFileSync(lockPath, 'utf8'); owner = JSON.parse(content); }
        catch { return { acquired: false, busy: true }; }
        const state = Number.isInteger(owner.pid) && owner.pid > 0 ? processState(owner.pid) : 'unknown';
        if (state !== 'dead') return { acquired: false, busy: owner.id !== req.id, owner };
        let reclaim;
        try { reclaim = fs.openSync(lockPath + '.reclaim', 'wx', 0o600); }
        catch { return { acquired: false, busy: true }; }
        try {
          const current = fs.readFileSync(lockPath, 'utf8');
          if (current === content && processState(owner.pid) === 'dead') fs.unlinkSync(lockPath);
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        finally { fs.closeSync(reclaim); fs.unlinkSync(lockPath + '.reclaim'); }
      }
    }
    return { acquired: false, busy: true };
  }

  const lock = acquire();
  if (!lock.acquired) {
    if (lock.busy && lock.owner?.id !== req.id) {
      save({ deployment: 'busy', execution: 'pending', ...(lock.owner?.id ? { activeRunId: lock.owner.id } : {}) });
    }
    return receipt;
  }

  let phase = mode === 'resume' ? 'harness' : 'running';
  try {
    fs.mkdirSync(runDir, { recursive: true });
    save({ supervisorPid: process.pid, logPath: path.join(requestDir, 'worker.log'), runDir });
    if (mode === 'resume') {
      save({ execution: 'running', stateStatus: 'running', activeRunId: undefined }, { clearError: true });
    } else {
      if (!/^[0-9a-f]{40}$/.test(req.commit)) throw new Error('invalid_commit');
      save({ commit: req.commit, deployment: 'running', execution: 'pending', stateStatus: undefined, activeRunId: undefined }, { clearError: true });
      if (!fs.existsSync(checkout)) await runCommand('git', ['clone', '--no-checkout', '--', req.repository, checkout]);
      await runCommand('git', ['-C', checkout, 'checkout', '--detach', req.commit]);
      if (req.spec.kind !== 'model-latency') {
        const sources = { ...req.submoduleRepositories };
        if (req.apiShallow !== undefined) {
          if (!Array.isArray(req.apiShallow) || !req.apiShallow.length
            || !req.apiShallow.every(sha => typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha))
            || !path.isAbsolute(sources['mc-agent-api'] ?? '')) throw new Error('invalid_api_shallow_bundle');
          const bare = path.join(runDir, 'mc-agent-api.git');
          await runCommand('git', ['init', '--bare', '--initial-branch=main', bare]);
          fs.writeFileSync(path.join(bare, 'shallow'), req.apiShallow.join('\n') + '\n');
          await runCommand('git', ['-C', bare, 'fetch', '--no-tags', '--', sources['mc-agent-api'], 'HEAD:refs/heads/main']);
          sources['mc-agent-api'] = bare;
        }
        for (const [name, source] of Object.entries(sources)) {
          await runCommand('git', ['-C', checkout, 'config', `submodule.${name}.url`, source]);
        }
        await runCommand('git', [...(Object.keys(req.submoduleRepositories ?? {}).length ? ['-c', 'protocol.file.allow=always'] : []),
          '-C', checkout, 'submodule', 'update', '--init', '--recursive']);
        await ensureNodeModules({ root: req.root, pkgDir: path.join(checkout, 'cairn-fork'), pkgName: 'cairn-fork', runCommand });
        await ensureNodeModules({ root: req.root, pkgDir: path.join(checkout, 'mc-agent-api'), pkgName: 'mc-agent-api', runCommand });
        if (req.envFile) {
          const envPath = path.resolve(req.envFile);
          const env = fs.readFileSync(envPath);
          const destination = path.join(checkout, 'cairn-fork', '.env');
          fs.writeFileSync(destination, env, { mode: 0o600 });
          fs.chmodSync(destination, 0o600);
        }
      }
      phase = 'harness';
      save({ deployment: 'completed', execution: 'running' });
    }
    const stateFile = path.join(runDir, 'state.json');
    const harnessEnv = harnessEnvFor(req);
    const harnessArgs = mode === 'resume'
      ? ['benchmarks/minecraft/experiments.js', 'resume', '--state', stateFile]
      : ['benchmarks/minecraft/experiments.js', 'run', '--spec', path.join(requestDir, 'spec.json'),
        '--profiles', req.profiles, '--state', stateFile, '--commit', req.commit];
    if (req.spec.kind === 'model-latency') {
      await runCommand(req.python ?? 'python3', [path.join(checkout, 'tools/model-latency-launch.py'),
        '--spec', path.join(requestDir, 'spec.json'), '--state', stateFile, '--commit', req.commit], { env: harnessEnv });
    } else if (req.spec.experiments?.some(row =>
      (row.localSkillController ?? req.spec.defaults?.localSkillController) === 'tinyjev')) {
      await runCommand(req.python ?? 'python3', ['-u', path.join(checkout, 'tools/tinyjev-experiment.py'),
        stateFile, ...harnessArgs], { cwd: checkout, env: harnessEnv });
    } else await runCommand('node', harnessArgs, { cwd: checkout, env: harnessEnv });
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const completed = state.status === 'completed';
    pruneRunArtifacts({ runDir, checkout, completed });
    save({ deployment: 'completed', execution: completed ? 'completed' : 'failed', stateStatus: state.status,
      ...(completed ? {} : { error: state.error ?? `experiment group ${state.status ?? 'did not complete'}` }) }, { clearError: completed });
  } catch (error) {
    if (phase === 'harness') pruneRunArtifacts({ runDir, checkout, completed: false });
    let stateStatus;
    try { stateStatus = JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8')).status; } catch {}
    save({ deployment: phase === 'running' ? 'failed' : 'completed', execution: 'failed',
      ...(stateStatus ? { stateStatus } : {}), error: String(error.message), exitCode: error.code ?? 1 });
  } finally {
    let owner;
    try { owner = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch {}
    if (owner?.pid === process.pid && owner?.id === req.id) fs.rmSync(lockPath, { force: true });
  }
  return receipt;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [requestDir, mode = 'run'] = process.argv.slice(2);
  runWorker({ requestDir, mode }).catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
