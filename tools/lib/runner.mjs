import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile as nodeExecFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validateRemoteConfig } from './config.mjs';
import { compileSpec, requestId } from './spec.mjs';
import { callRemote, publishBundle } from './remote.mjs';

const execFileDefault = promisify(nodeExecFile);
async function git(args, options = {}, execFile = execFileDefault) {
  const { stdout } = await execFile('git', args, { encoding: 'utf8', windowsHide: true, ...options });
  return stdout.trim();
}

export async function assertCleanRepository(cwd, execFile = execFileDefault) {
  const status = await git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'], { cwd }, execFile);
  if (status) throw new Error(`working tree must be clean, including untracked files and submodules:\n${status}`);
  const submodules = await git(['submodule', 'foreach', '--recursive', 'git status --porcelain --untracked-files=all'], { cwd }, execFile);
  if (submodules.split(/\r?\n/).some(line => line.trim() && !line.startsWith('Entering '))) throw new Error(`submodule working tree must be clean:\n${submodules}`);
}

async function publishApiBundle({ cwd, config, pin, temporary, execFile, publish }) {
  const api = path.join(cwd, 'mc-agent-api');
  const pinnedRepo = path.join(temporary, 'api.git');
  const bundle = path.join(temporary, 'api.bundle');
  await git(['init', '--bare', '--initial-branch=main', pinnedRepo], { cwd }, execFile);
  try {
    const gitDir = await git(['rev-parse', '--absolute-git-dir'], { cwd: api }, execFile);
    if (!path.isAbsolute(gitDir) || gitDir === await git(['rev-parse', '--absolute-git-dir'], { cwd }, execFile)) {
      throw new Error('mc-agent-api is not initialized');
    }
    await git(['fetch', '--no-tags', '--update-shallow', '--', gitDir, `${pin}:refs/heads/main`], { cwd: pinnedRepo }, execFile);
  } catch (error) {
    throw new Error(`cannot read pinned mc-agent-api commit ${pin} from the local submodule; initialize or fetch it before running`, { cause: error });
  }
  await git(['bundle', 'create', bundle, 'HEAD', 'refs/heads/main'], { cwd: pinnedRepo }, execFile);
  const shallow = await fs.readFile(path.join(pinnedRepo, 'shallow'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  const boundaries = shallow.trim().split(/\s+/).filter(Boolean).sort();
  // The same commit can be shipped with different shallow boundaries.
  const sourceKey = boundaries.length
    ? createHash('sha1').update(JSON.stringify([pin, boundaries])).digest('hex') : pin;
  return { source: await publish(config, sourceKey, bundle), shallow: boundaries };
}

export async function startRun({ cwd, specPath, remoteConfigPath, rerun = false, execFile = execFileDefault, remoteCall = callRemote, compile = compileSpec, publish = publishBundle }) {
  await assertCleanRepository(cwd, execFile);
  const raw = JSON.parse(await fs.readFile(path.resolve(cwd, specPath), 'utf8'));
  const spec = await compile(raw, cwd);
  const configPath = path.resolve(cwd, remoteConfigPath ?? 'tools/remote.local.json');
  const config = validateRemoteConfig(JSON.parse(await fs.readFile(configPath, 'utf8')));
  const commit = await git(['rev-parse', 'HEAD'], { cwd }, execFile);
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('invalid Git commit');
  const id = requestId(commit, spec, rerun);
  let submoduleRepositories = config.submoduleRepositories;
  const latency = spec.kind === 'model-latency';
  const publishSource = latency || (config.repository?.startsWith('/') && config.repository.endsWith('.bundle'));
  let repository = config.repository, apiShallow;
  if (!publishSource) {
    const branch = await git(['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd }, execFile);
    if (!branch || branch === 'HEAD' || branch.startsWith('-')) throw new Error('run requires a checked-out branch');
    repository ??= await git(['remote', 'get-url', config.remote], { cwd }, execFile);
    if (!repository) throw new Error(`cannot determine repository URL for git remote ${config.remote}`);
    await git(['push', config.remote, `${commit}:refs/heads/${branch}`], { cwd }, execFile);
  }
  const apiEntry = latency ? '' : await git(['ls-tree', commit, '--', 'mc-agent-api'], { cwd }, execFile);
  const apiPin = /^160000 commit ([a-f0-9]{40})\tmc-agent-api$/.exec(apiEntry)?.[1];
  if (publishSource || apiPin) {
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-remote-bundle-'));
    try {
      if (apiPin) {
        const { source, shallow } = await publishApiBundle({ cwd, config, pin: apiPin, temporary, execFile, publish });
        submoduleRepositories = { ...submoduleRepositories, 'mc-agent-api': source };
        if (shallow.length) apiShallow = shallow;
      }
      if (publishSource) {
        const bundle = path.join(temporary, 'source.bundle');
        await git(['bundle', 'create', bundle, 'HEAD'], { cwd }, execFile);
        repository = await publish(config, commit, bundle);
      }
    } finally { await fs.rm(temporary, { recursive: true, force: true }); }
  }
  const request = { id, root: config.root, repository, commit, profiles: config.profiles, envFile: config.envFile, spec,
    ...(config.python ? { python: config.python } : {}),
    ...(apiShallow ? { apiShallow } : {}),
    ...(submoduleRepositories ? { submoduleRepositories } : {}) };
  try { return await remoteCall(config, 'run', id, Buffer.from(JSON.stringify(request)).toString('base64')); }
  catch (error) { throw Object.assign(new Error(`Remote dispatch uncertain; query run ${id}: ${error.message}`), { runId: id }); }
}

export async function inspectRun({ cwd, remoteConfigPath = 'tools/remote.local.json', id, action = 'status', remoteCall = callRemote, execFile = execFileDefault }) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('run id must be a 32 character lowercase hex value');
  const config = validateRemoteConfig(JSON.parse(await fs.readFile(path.resolve(cwd, remoteConfigPath), 'utf8')));
  return remoteCall(config, action, id, '');
}

export async function fetchLog({ cwd, remoteConfigPath = 'tools/remote.local.json', id, tail = 200, file, match, remoteCall = callRemote }) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('run id must be a 32 character lowercase hex value');
  const config = validateRemoteConfig(JSON.parse(await fs.readFile(path.resolve(cwd, remoteConfigPath), 'utf8')));
  const result = await remoteCall(config, 'logs', id, JSON.stringify({ lines: tail, ...(file ? { file } : {}), ...(match ? { match } : {}) }));
  if (result.error) throw new Error(result.error);
  return result.log;
}

export async function readRunFile({ cwd, remoteConfigPath = 'tools/remote.local.json', id, file, remoteCall = callRemote }) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('run id must be a 32 character lowercase hex value');
  const config = validateRemoteConfig(JSON.parse(await fs.readFile(path.resolve(cwd, remoteConfigPath), 'utf8')));
  const result = await remoteCall(config, 'read', id, file);
  if (result.error) throw new Error(result.error);
  return result.content;
}

export async function summarizeRunFile({ cwd, remoteConfigPath = 'tools/remote.local.json', id, file, remoteCall = callRemote }) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('run id must be a 32 character lowercase hex value');
  const config = validateRemoteConfig(JSON.parse(await fs.readFile(path.resolve(cwd, remoteConfigPath), 'utf8')));
  const result = await remoteCall(config, 'summarize', id, file);
  if (result.error) throw new Error(result.error);
  return result.summary;
}

export async function waitForRun({ cwd, remoteConfigPath, id, intervalMs = 2000, remoteCall = callRemote, execFile = execFileDefault }) {
  for (;;) {
    const result = await inspectRun({ cwd, remoteConfigPath, id, remoteCall, execFile });
    if (['failed', 'busy', 'unknown'].includes(result.deployment)
      || ['failed', 'completed', 'blocked', 'stopped', 'interrupted'].includes(result.execution)
      || ['blocked', 'stopped', 'failed'].includes(result.stateStatus)) return result;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}
