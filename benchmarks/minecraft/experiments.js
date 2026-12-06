import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { compileExperimentSpec, resolveExperimentGroup } from './src/experiment-spec.js';
import { createGroupState, executeExperimentGroup, groupSummary, readGroupState } from './src/experiment-group.js';

const repository = fileURLToPath(new URL('../..', import.meta.url));
const envFile = path.join(repository, 'cairn-fork/.env');
const git = args => execFileSync('git', args, { cwd: repository, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
async function environmentHash() {
  try { return createHash('sha256').update(await fs.readFile(envFile)).digest('hex'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function verifyIdentity(state) {
  if (git(['rev-parse', 'HEAD']) !== state.commit) throw new Error('group_commit_changed');
  if (git(['status', '--porcelain=v1', '--untracked-files=normal'])) throw new Error('group_working_tree_dirty');
  if (await environmentHash() !== state.environmentSha256) throw new Error('group_environment_changed');
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    spec: { type: 'string' }, profiles: { type: 'string' }, state: { type: 'string' },
    commit: { type: 'string' }, help: { type: 'boolean' },
  } });
  const [command] = positionals;
  if (values.help || !command) {
    console.log('node benchmarks/minecraft/experiments.js plan|run --spec <group.json> [--profiles <profiles.json>] [--state <state.json>] [--commit <sha>]\n'
      + 'node benchmarks/minecraft/experiments.js status|resume --state <state.json>\n'
      + 'plan validates without launching Minecraft or a model; run requires profiles and a clean checkout.');
    return;
  }
  if (positionals.length !== 1 || !['plan', 'run', 'status', 'resume'].includes(command)) throw new Error('invalid_experiment_command');
  if (command === 'status' || command === 'resume') {
    if (!values.state || values.spec || values.profiles || values.commit) throw new Error('state_required_without_spec');
    const summary = command === 'status' ? groupSummary(await readGroupState(values.state))
      : await executeExperimentGroup(values.state, { verifyIdentity });
    console.log(JSON.stringify(summary));
    if (command === 'resume' && summary.status !== 'completed') process.exitCode = 1;
    return;
  }
  if (!values.spec) throw new Error('experiment_spec_required');
  const source = JSON.parse(await fs.readFile(values.spec, 'utf8'));
  const group = compileExperimentSpec(source);
  if (command === 'plan' && !values.profiles) {
    console.log(JSON.stringify({ mode: 'plan', profilesResolved: false, ...group }, null, 2));
    return;
  }
  if (!values.profiles) throw new Error('experiment_profiles_required');
  const resolved = await resolveExperimentGroup(group, values.profiles);
  if (command === 'plan') {
    // Do not print profile contents: they can contain deployment-specific credentials.
    console.log(JSON.stringify({ mode: 'plan', profilesResolved: true, ...group,
      configs: resolved.rows.map(({ id, configSha256 }) => ({ id, configSha256 })) }, null, 2));
    return;
  }
  const commit = values.commit ?? git(['rev-parse', 'HEAD']);
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('invalid_commit');
  const identity = { commit, environmentSha256: await environmentHash() };
  await verifyIdentity(identity);
  const stateFile = path.resolve(values.state ?? path.join(repository, 'benchmarks/minecraft/runtime/experiment-groups', group.name, 'state.json'));
  await createGroupState(stateFile, resolved, identity);
  const summary = await executeExperimentGroup(stateFile, { verifyIdentity });
  console.log(JSON.stringify({ ...summary, stateFile }));
  if (summary.status !== 'completed') process.exitCode = 1;
}

try { await main(); }
catch (error) {
  console.error(JSON.stringify({ error: /^[a-z0-9_:.-]{1,160}$/i.test(error.message) ? error.message : 'experiment_group_failed' }));
  process.exitCode = 1;
}
