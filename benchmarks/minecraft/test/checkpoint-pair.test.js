import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { captureCheckpointPair, restoreCheckpointPair } from '../src/checkpoint-pair.js';
import { fingerprint } from '../src/world.js';
import { writeCheckpoint, readCheckpoint, CHECKPOINT_KIND } from '../../../cairn-fork/src/competition/task-engine/async-checkpoint.js';

const tmpRoot = () => fs.mkdtemp(path.join(os.tmpdir(), 'ckpt-pair-'));

async function setup({ savedAt = 1500, corrupt = false, absent = false } = {}) {
  const root = await tmpRoot();
  const worldDirectory = path.join(root, 'runtime', 'run-1');
  const levelName = 'world';
  await fs.mkdir(path.join(worldDirectory, levelName, 'region'), { recursive: true });
  await fs.writeFile(path.join(worldDirectory, levelName, 'region', 'r.0.0.mca'), Buffer.from('region-bytes-000'));
  await fs.writeFile(path.join(worldDirectory, levelName, 'level.dat'), Buffer.from('level-data'));
  const agentDirectory = path.join(worldDirectory, 'task-engine-state');
  if (!absent) {
    if (corrupt) { await fs.mkdir(agentDirectory, { recursive: true }); await fs.writeFile(path.join(agentDirectory, 'checkpoint.json'), '{broken'); }
    else writeCheckpoint(agentDirectory, { schema: 1, kind: CHECKPOINT_KIND, contract: 'c', savedAt,
      consumedMs: 5000, ledger: { finalKey: 'iron_ingot:3' }, history: { crafted: { furnace: 1 }, smelted: {} } });
  }
  const calls = [];
  const command = async (text) => { calls.push(text); return 'ok'; };
  let clock = 1000;
  const now = () => clock;
  return { root, worldDirectory, levelName, agentDirectory, artifactsDirectory: path.join(root, 'artifacts'),
    command, calls, now, setClock: value => { clock = value; } };
}

const base = env => ({ command: env.command, worldDirectory: env.worldDirectory, levelName: env.levelName,
  agentDirectory: env.agentDirectory, artifactsDirectory: env.artifactsDirectory, runId: 'run-1',
  taskId: '07_iron_pickaxe', commit: 'abc', consumedMs: 5000, now: env.now, sequence: 1, pollMs: 1 });

test('capture freezes, waits for a fresh agent checkpoint, then archives the world as a pair', async () => {
  const env = await setup({ savedAt: 1500 });
  const result = await captureCheckpointPair(base(env));
  assert.ok(result, 'expected a checkpoint pair');
  assert.deepEqual(env.calls, ['tick freeze', 'save-off', 'save-all flush', 'save-on', 'tick unfreeze']);
  const { manifest } = result;
  assert.equal(manifest.kind, 'checkpoint-pair');
  assert.equal(manifest.worldHash, await fingerprint(path.join(env.worldDirectory, env.levelName), { exclude: ['session.lock'] }));
  assert.equal(manifest.agentCheckpoint.savedAt, 1500);
  assert.equal(manifest.consumedMs, 5000);
  assert.equal(manifest.agentCheckpoint.history.crafted.furnace, 1);
  const onDisk = JSON.parse(await fs.readFile(result.file, 'utf8'));
  assert.deepEqual(onDisk, manifest);
  await fs.rm(env.root, { recursive: true, force: true });
});

test('capture without waitForFresh uses the existing checkpoint (graceful stop)', async () => {
  const env = await setup({ savedAt: 500 });
  const result = await captureCheckpointPair({ ...base(env), waitForFresh: false });
  assert.ok(result);
  assert.equal(result.manifest.agentCheckpoint.savedAt, 500);
  assert.deepEqual(env.calls, ['tick freeze', 'save-off', 'save-all flush', 'save-on', 'tick unfreeze']);
  await fs.rm(env.root, { recursive: true, force: true });
});

// f13fe302: every 5 minutes the harness froze the world first and then waited up
// to 60 s for a checkpoint the active loop never wrote. A busy agent is a skip:
// zero admin commands, no frozen world.
test('capture skips without freezing when no fresh checkpoint appears', async () => {
  const env = await setup({ savedAt: 500 }); // older than requestAt=1000
  const result = await captureCheckpointPair({ ...base(env), freshTimeoutMs: 5 });
  assert.deepEqual(result, { skipped: true, reason: 'agent_not_quiescent' });
  assert.deepEqual(env.calls, [], 'a busy agent must not freeze the world');
  await assert.rejects(fs.access(path.join(env.agentDirectory, 'checkpoint.request')), { code: 'ENOENT' });
  await fs.rm(env.root, { recursive: true, force: true });
});

test('capture waits for the checkpoint.request answer before freezing the world', async () => {
  const env = await setup({ savedAt: 500 });
  const order = [];
  const command = async text => { order.push(text); return 'ok'; };
  // The agent answers the request a few polls later, as the loop-top claim does.
  setTimeout(() => {
    order.push('agent:write');
    writeCheckpoint(env.agentDirectory, { schema: 1, kind: CHECKPOINT_KIND, contract: 'c', savedAt: 2000,
      consumedMs: 5000, ledger: { finalKey: 'iron_ingot:3' }, history: { crafted: {}, smelted: {} } });
  }, 5);
  const result = await captureCheckpointPair({ ...base(env), command, pollMs: 1, freshTimeoutMs: 5000 });
  assert.ok(result?.file, 'a fresh agent checkpoint must be archived');
  assert.equal(result.manifest.agentCheckpoint.savedAt, 2000);
  assert.deepEqual(order, ['agent:write', 'tick freeze', 'save-off', 'save-all flush', 'save-on', 'tick unfreeze']);
  await assert.rejects(fs.access(path.join(env.agentDirectory, 'checkpoint.request')), { code: 'ENOENT' });
  await fs.rm(env.root, { recursive: true, force: true });
});

test('a failed flush still re-enables saving and unfreezes the world', async () => {
  const env = await setup({ savedAt: 500 });
  const calls = [];
  const command = async (text, _signal, timeoutMs) => {
    calls.push(text);
    if (text === 'save-all flush') throw Object.assign(new Error('flush_failed'), { code: 'flush_failed' });
    return 'ok';
  };
  await assert.rejects(captureCheckpointPair({ ...base(env), command, waitForFresh: false }), /flush_failed/);
  assert.deepEqual(calls, ['tick freeze', 'save-off', 'save-all flush', 'save-on', 'tick unfreeze']);
  await fs.rm(env.root, { recursive: true, force: true });
});

test('a corrupt checkpoint is reported instead of silently archived or frozen', async () => {
  const env = await setup({ corrupt: true });
  await assert.rejects(captureCheckpointPair({ ...base(env), waitForFresh: false }), /checkpoint_corrupt/);
  assert.deepEqual(env.calls, []);
  await fs.rm(env.root, { recursive: true, force: true });
});

test('restore rebuilds the world and agent checkpoint from a pair', async () => {
  const env = await setup({ savedAt: 1500 });
  const { manifest } = await captureCheckpointPair(base(env));
  const restoredWorld = path.join(env.root, 'runtime', 'run-2');
  const restoredAgent = path.join(restoredWorld, 'task-engine-state');
  await restoreCheckpointPair({ manifest, worldDirectory: restoredWorld, agentDirectory: restoredAgent });
  assert.equal(await fingerprint(path.join(restoredWorld, env.levelName), { exclude: ['session.lock'] }), manifest.worldHash);
  assert.deepEqual(readCheckpoint(restoredAgent), manifest.agentCheckpoint);
  await assert.rejects(restoreCheckpointPair({ manifest, worldDirectory: restoredWorld, agentDirectory: restoredAgent }),
    /EEXIST|exist/i);
  await fs.rm(env.root, { recursive: true, force: true });
});