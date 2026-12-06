#!/usr/bin/env node
// Wait for the competition map switch, then launch the run automatically.
//
//   node tools/competition-autostart.mjs [--after 14:00] [--spec experiments/competition-local-mainline-8h.json]
//
// Probing logs in with the competition account, so nothing else may be running against the same
// account while this watches. After the start time it waits for the reset (a not-ready/error
// probe) and then for a stable ready+survival state; if no reset is seen within `--force-after`
// minutes it starts on whatever is ready.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadExternalApiCredentials } from '../benchmarks/minecraft/src/external-live.js';
import { CompetitionClient } from '../cairn-fork/src/competition/adapter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};
const spec = option('--spec', 'experiments/competition-local-mainline-8h.json');
const after = option('--after', '14:00');
const intervalMs = Number(option('--interval-ms', '20000'));
const forceAfterMin = Number(option('--force-after-min', '12'));
const stableProbes = Number(option('--stable-probes', '2'));

const [hour, minute] = after.split(':').map(Number);
const startAt = new Date();
startAt.setHours(hour, minute, 0, 0);
if (startAt.getTime() < Date.now() - 6 * 3600_000) startAt.setDate(startAt.getDate() + 1);

const log = (event, data = {}) => process.stdout.write(`${JSON.stringify({ event, at: new Date().toISOString(), ...data })}\n`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const credentials = loadExternalApiCredentials();
const client = new CompetitionClient({ baseUrl: credentials.url, timeoutMs: 20000 });

log('autostart_armed', { spec, after, startAt: startAt.toISOString(), forceAfterMin });
while (Date.now() < startAt.getTime()) await sleep(Math.min(30000, startAt.getTime() - Date.now()));
log('autostart_window_open');

let sawReset = false, readyStreak = 0, token = false;
const deadline = startAt.getTime() + forceAfterMin * 60000;
for (;;) {
  let probe;
  try {
    if (!token) { await client.login(credentials.username, credentials.password); token = true; log('probe_login'); }
    const status = await client.call('status', {});
    const ready = status.ready === true && String(status.gamemode || '').toLowerCase() === 'survival';
    probe = { ready, pos: status.pos ?? null, health: status.health ?? null };
    if (ready) { readyStreak += 1; } else { readyStreak = 0; sawReset = true; }
  } catch (error) {
    token = false;
    readyStreak = 0;
    sawReset = true;
    probe = { error: error?.code ?? String(error?.message ?? error) };
  }
  const forced = Date.now() >= deadline;
  log('probe', { ...probe, sawReset, readyStreak, forced });
  if (readyStreak >= stableProbes && (sawReset || forced)) break;
  await sleep(intervalMs);
}

log('autostart_launching', { spec });
const child = spawn('bash', ['tools/competition-run.sh', spec], { cwd: ROOT, stdio: 'inherit' });
child.on('exit', code => { log('competition_run_exited', { code }); process.exit(code ?? 0); });
