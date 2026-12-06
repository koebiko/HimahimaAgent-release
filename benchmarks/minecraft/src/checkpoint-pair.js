import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { captureInitialWorld, restoreInitialWorld } from './initial-world.js';
import { CHECKPOINT_REQUEST_FILE, readCheckpoint } from '../../../cairn-fork/src/competition/task-engine/async-checkpoint.js';

export const CHECKPOINT_PAIR_SCHEMA = 1;

// Missing checkpoint.json is "not written yet"; a corrupt file is a real error and
// must reach the caller's checkpointFailed counter instead of looking like a skip.
function readAgentCheckpoint(agentDirectory) {
  return readCheckpoint(agentDirectory);
}

async function writeJsonAtomically(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value));
  await fs.rename(temporary, file);
}

// Freeze, flush and archive the world only after the agent checkpoint is known to
// describe the same instant. save-on/tick unfreeze live in finally so no error can
// leave the server frozen or with writing disabled (f13fe302 froze 60 s every 5 min).
async function archivePair({ command, worldDirectory, levelName, artifactsDirectory, agentCheckpoint,
  runId, taskId, commit, consumedMs, sequence, signal, now }) {
  await command('tick freeze', signal);
  const freezeCompletedAt = new Date(now()).toISOString();
  try {
    await command('save-off', signal);
    try {
      await command('save-all flush', signal, 60000);
      const capture = await captureInitialWorld(path.join(worldDirectory, levelName), artifactsDirectory, {
        freezeCompletedAt, saveOffCompletedAt: new Date(now()).toISOString() });
      const manifest = { schema: CHECKPOINT_PAIR_SCHEMA, kind: 'checkpoint-pair', runId, taskId, commit,
        sequence, levelName, savedAt: agentCheckpoint.savedAt, consumedMs, worldHash: capture.worldHash,
        worldArchive: capture.file, worldArchiveFormat: capture.format, agentCheckpoint };
      const file = path.join(artifactsDirectory, 'checkpoints', runId, `${String(sequence).padStart(4, '0')}.json`);
      await writeJsonAtomically(file, manifest);
      return { file, manifest };
    } finally {
      await command('save-on', signal, 15000).catch(() => {});
    }
  } finally {
    await command('tick unfreeze', signal).catch(() => {});
  }
}

// waitForFresh: ask the agent for a checkpoint at a quiescent loop boundary via
// checkpoint.request, wait for the new savedAt, then freeze and archive. A busy
// agent that never reaches the boundary is a skip, not a frozen world.
export async function captureCheckpointPair({ command, worldDirectory, levelName, agentDirectory,
  artifactsDirectory, runId, taskId, commit, consumedMs, signal, now = Date.now,
  waitForFresh = true, freshTimeoutMs = 15000, pollMs = 250, sequence = 1 }) {
  let agentCheckpoint = readAgentCheckpoint(agentDirectory);
  if (waitForFresh) {
    const requestFile = path.join(agentDirectory, CHECKPOINT_REQUEST_FILE);
    const requestAt = now();
    await writeJsonAtomically(requestFile, { requestedAt: requestAt });
    try {
      const realUntil = Date.now() + freshTimeoutMs;
      while (!agentCheckpoint || agentCheckpoint.savedAt < requestAt) {
        if (Date.now() >= realUntil) return { skipped: true, reason: 'agent_not_quiescent' };
        await delay(pollMs, undefined, { signal }).catch(() => {});
        agentCheckpoint = readAgentCheckpoint(agentDirectory);
      }
    } finally {
      await fs.rm(requestFile, { force: true }).catch(() => {});
    }
  }
  if (!agentCheckpoint) return { skipped: true, reason: 'no_agent_checkpoint' };
  return archivePair({ command, worldDirectory, levelName, artifactsDirectory, agentCheckpoint,
    runId, taskId, commit, consumedMs, sequence, signal, now });
}

// worldDirectory is the fresh working directory (runtime/<runId>); the archived
// world is restored into its levelName subdirectory. restoreInitialWorld refuses
// to overwrite an existing world, so a restore never clobbers a live run.
export async function restoreCheckpointPair({ manifest, worldDirectory, agentDirectory }) {
  if (manifest?.schema !== CHECKPOINT_PAIR_SCHEMA || manifest.kind !== 'checkpoint-pair') {
    throw new Error('invalid_checkpoint_pair');
  }
  await fs.mkdir(worldDirectory, { recursive: true });
  await restoreInitialWorld(manifest.worldArchive, path.join(worldDirectory, manifest.levelName), manifest.worldHash);
  await writeJsonAtomically(path.join(agentDirectory, 'checkpoint.json'), manifest.agentCheckpoint);
  return { worldDirectory, agentDirectory };
}