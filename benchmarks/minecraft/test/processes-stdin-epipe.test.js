import assert from 'node:assert/strict';
import test from 'node:test';
import { startProcess } from '../src/processes.js';

test('requestFinalSnapshot survives a worker that closed its stdin (EPIPE)', async () => {
  const worker = startProcess(process.execPath,
    ['-e', 'process.stdin.destroy(); setTimeout(() => process.exit(0), 400);'],
    { cwd: process.cwd(), env: process.env, role: 'benchmark-agent' });
  await new Promise(resolve => setTimeout(resolve, 80));
  let rejected = false;
  await worker.requestFinalSnapshot({ requestId: 'epipe-test' }, { timeoutMs: 600 })
    .catch(() => { rejected = true; });
  assert.ok(rejected, 'snapshot request should reject, not crash the process');
  // stop() writes a graceful command without a write callback; a broken pipe must not crash either.
  await worker.stop({ gracefulCommand: '{"requestId":"stop-test"}', timeoutMs: 400, force: true }).catch(() => {});
  await worker.forceStop({ timeoutMs: 600 }).catch(() => {});
});
