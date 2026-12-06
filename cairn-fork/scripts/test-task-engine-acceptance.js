import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const offlineIndex = args.indexOf('--offline');
const offline = offlineIndex !== -1;
if (offline) args.splice(offlineIndex, 1);
const evidenceIndex = args.indexOf('--live-evidence');
let evidence;
if (evidenceIndex !== -1) {
  evidence = args[evidenceIndex + 1]; args.splice(evidenceIndex, 2);
  if (!evidence || evidence.startsWith('--')) throw new Error('--live-evidence requires a manifest path');
}
const groups = args.length ? [...new Set(args.map(value => value.toUpperCase()))] : ['M5', 'M6', 'M7'];
if (groups.some(group => !['M4', 'M5', 'M6', 'M7'].includes(group))) {
  console.error('Usage: node cairn-fork/scripts/test-task-engine-acceptance.js [--offline] [M4 M5 M6 M7] [--live-evidence manifest.json]');
  process.exitCode = 2;
} else {
  console.error(offline ? 'OFFLINE acceptance only; passing is not full integrated acceptance.'
    : 'FULL acceptance: module tests + existing live evidence; does not launch game/model jobs.');
  const files = ['fixtures', ...groups.map(group => group.toLowerCase()), ...(!offline ? ['live-evidence'] : [])]
    .map(name => path.join(root, 'test/acceptance/task-engine', `${name}.test.js`));
  const result = spawnSync(process.execPath, ['--v8-pool-size=1', '--import', './scripts/resource-lock-bootstrap.js',
    '--import', './test/acceptance/task-engine/deny-network.js',
    '--test', '--test-isolation=none', '--test-concurrency=1', ...files], {
    cwd: root, env: { ...process.env, UV_THREADPOOL_SIZE: '1',
      ...(evidence ? { TASK_ENGINE_ACCEPTANCE_LIVE_MANIFEST: path.resolve(evidence) } : {}) }, stdio: 'inherit', windowsHide: true,
  });
  if (result.error) console.error(result.error.message);
  process.exitCode = result.status ?? 1;
}
