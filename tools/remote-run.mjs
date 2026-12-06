#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startRun, inspectRun, waitForRun, fetchLog, readRunFile, summarizeRunFile } from './lib/runner.mjs';

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!['run', 'status', 'resume', 'logs', 'read', 'summarize'].includes(command)) throw new Error('usage: node tools/remote-run.mjs run --spec file [--remote-config file] [--wait] [--rerun] | status|resume|logs --run id [--tail n] | read|summarize --run id --file path');
  const opts = { command, remoteConfig: 'tools/remote.local.json', wait: false, rerun: false };
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--wait' && command === 'run') opts.wait = true;
    else if (arg === '--rerun' && command === 'run') opts.rerun = true;
    else if (arg === '--tail' && command === 'logs') {
      const value = rest[++i];
      if (!/^[1-9][0-9]{0,3}$/.test(value ?? '')) throw new Error('--tail requires a positive line count');
      opts.tail = Number(value);
    }
    else if (arg === '--match' && command === 'logs') {
      const value = rest[++i];
      if (!value) throw new Error('--match requires a value');
      opts.match = value;
    }
    else if (arg === '--file' && ['read', 'summarize', 'logs'].includes(command)) {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error('--file requires a value');
      opts.file = value;
    }
    else if (['--spec', '--remote-config', '--run'].includes(arg)) {
      const value = rest[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      const key = { '--spec': 'spec', '--remote-config': 'remoteConfig', '--run': 'run' }[arg];
      opts[key] = value;
    } else throw new Error(`unknown option: ${arg}`);
  }
  if (command === 'run' && !opts.spec) throw new Error('run requires --spec');
  if (command !== 'run' && !opts.run) throw new Error(`${command} requires --run`);
  if (['read', 'summarize'].includes(command) && !opts.file) throw new Error(`${command} requires --file`);
  if (command === 'run' && opts.run) throw new Error('--run is only valid with status or resume');
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let result;
  if (opts.command === 'logs') {
    const log = await fetchLog({ cwd, remoteConfigPath: opts.remoteConfig, id: opts.run, tail: opts.tail, file: opts.file, match: opts.match });
    process.stdout.write(log);
    return;
  }
  if (opts.command === 'read') {
    process.stdout.write(await readRunFile({ cwd, remoteConfigPath: opts.remoteConfig, id: opts.run, file: opts.file }));
    return;
  }
  if (opts.command === 'summarize') {
    process.stdout.write(await summarizeRunFile({ cwd, remoteConfigPath: opts.remoteConfig, id: opts.run, file: opts.file }));
    return;
  }
  if (opts.command === 'run') {
    result = await startRun({ cwd, specPath: opts.spec, remoteConfigPath: opts.remoteConfig, rerun: opts.rerun });
    if (opts.wait) result = await waitForRun({ cwd, remoteConfigPath: opts.remoteConfig, id: result.id });
  } else result = await inspectRun({ cwd, remoteConfigPath: opts.remoteConfig, id: opts.run, action: opts.command });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (['failed', 'busy', 'unknown'].includes(result.deployment) || ['failed', 'blocked', 'stopped', 'interrupted'].includes(result.execution)
    || ['blocked', 'stopped', 'failed'].includes(result.stateStatus)) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
