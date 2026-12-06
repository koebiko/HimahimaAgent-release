import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const groups = process.argv.slice(2).map(value => value.toUpperCase());
const allowed = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6'];
if (groups.some(group => !allowed.includes(group))) {
  console.error('Usage: node cairn-fork/scripts/test-harness-hardening.js [H0 H1 H2 H3 H4 H5 H6]');
  process.exitCode = 2;
} else {
  console.error('H0-H6 offline functional gates: one top-level test per part; missing production features fail. No game or cloud model calls.');
  const result = spawnSync(process.execPath, ['--v8-pool-size=1', '--import', './scripts/resource-lock-bootstrap.js',
    '--import', './test/acceptance/task-engine/deny-network.js', '--test', '--test-isolation=none',
    '--test-concurrency=1', './test/acceptance/task-engine/hardening.test.js'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)), windowsHide: true, stdio: 'inherit',
    env: { ...process.env, UV_THREADPOOL_SIZE: '1', TASK_ENGINE_HARDENING_GROUPS: [...new Set(groups.length ? groups : allowed)].join(',') },
  });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
}
