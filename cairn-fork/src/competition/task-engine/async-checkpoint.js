import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export const CHECKPOINT_KIND = 'task-engine-async-checkpoint';
// The harness asks for a fresh agent checkpoint by dropping this marker file;
// the controller claims it at the top of its loop, where every branch returns.
export const CHECKPOINT_REQUEST_FILE = 'checkpoint.request';

export function checkpointContract({ task, finalGoal, versions }) {
  return createHash('sha256').update(JSON.stringify({
    finalGoal, mode: task.mode ?? 'task', stages: task.stages ?? [], target: task.target ?? null,
    requirements: task.requirements ?? null, initialMethod: task.initialMethod ?? null,
    code: versions?.code ?? null,
  })).digest('hex');
}

export function writeCheckpoint(directory, payload) {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, 'checkpoint.json');
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
  const descriptor = fs.openSync(temporary, 'w');
  try {
    fs.writeSync(descriptor, JSON.stringify(payload));
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
  fs.renameSync(temporary, file);
}

export function readCheckpoint(directory) {
  const file = path.join(directory, 'checkpoint.json');
  if (!fs.existsSync(file)) return null;
  let saved;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('checkpoint_corrupt'); }
  if (saved?.schema !== 1 || saved.kind !== CHECKPOINT_KIND || typeof saved.contract !== 'string') {
    throw new Error('checkpoint_corrupt');
  }
  return saved;
}
// The exploration state is nested Maps/Sets (visited cells, blocked descend edges, the active
// branch and its failure maps). Without it a restored run re-descends from scratch and loses
// every quarantine, which is what made the first restore run fail where its source succeeded.
const encode = value => {
  if (value instanceof Map) return { $map: [...value].map(([key, item]) => [encode(key), encode(item)]) };
  if (value instanceof Set) return { $set: [...value].map(encode) };
  if (Array.isArray(value)) return value.map(encode);
  if (typeof value === 'number' && !Number.isFinite(value)) return { $num: String(value) };
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, encode(item)]));
  }
  return value ?? null;
};
const decode = value => {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === 'object') {
    if (Array.isArray(value.$map)) return new Map(value.$map.map(([key, item]) => [decode(key), decode(item)]));
    if (Array.isArray(value.$set)) return new Set(value.$set.map(decode));
    if (typeof value.$num === 'string') return Number(value.$num);
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, decode(item)]));
  }
  return value;
};

export function snapshotExploration(state) {
  return state ? { schema: 1, data: encode(state) } : null;
}

export function restoreExploration(snapshot) {
  if (!snapshot) return null;
  if (snapshot.schema !== 1 || !snapshot.data) throw new Error('invalid_exploration_snapshot');
  return decode(snapshot.data);
}

export function claimCheckpointRequest(directory) {
  const file = path.join(directory, CHECKPOINT_REQUEST_FILE);
  try { fs.unlinkSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}