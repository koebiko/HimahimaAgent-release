import { mkdirSync, openSync, closeSync, readFileSync, writeSync, fsyncSync,
  renameSync, unlinkSync, existsSync, truncateSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = message => { throw new Error(message); };

function readFrame(text) {
  let frame;
  try { frame = JSON.parse(text); } catch { fail('journal_corrupt'); }
  if (![1, 2].includes(frame?.format) || frame.format !== frame.state?.format) fail('journal_format_unsupported');
  if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 0
    || !frame.state || frame.checksum !== digest(frame.state)
    || frame.sequence !== frame.state.run?.eventSequence) fail('journal_corrupt');
  return frame;
}

function writeDurable(filename, content, flags = 'w') {
  const descriptor = openSync(filename, flags);
  try {
    const buffer = Buffer.from(content);
    let offset = 0;
    while (offset < buffer.length) offset += writeSync(descriptor, buffer, offset, buffer.length - offset);
    fsyncSync(descriptor);
  } finally { closeSync(descriptor); }
}

export function openEventStore(directory) {
  const root = path.resolve(directory);
  mkdirSync(root, { recursive: true });
  const lockPath = path.join(root, 'writer.lock');
  const token = randomUUID();
  let lock;
  try { lock = openSync(lockPath, 'wx'); } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner;
    try { owner = JSON.parse(readFileSync(lockPath, 'utf8')); } catch { fail('writer_lock_unreadable'); }
    if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) fail('writer_lock_unreadable');
    try { process.kill(owner.pid, 0); fail('writer_already_open'); } catch (probe) {
      if (probe.code !== 'ESRCH') throw probe;
    }
    unlinkSync(lockPath);
    lock = openSync(lockPath, 'wx');
  }
  try { writeSync(lock, JSON.stringify({ pid: process.pid, token })); fsyncSync(lock); }
  finally { closeSync(lock); }
  let closed = false;
  let poisoned = false;
  const journalPath = path.join(root, 'events.jsonl');
  const checkpointPath = path.join(root, 'checkpoint.json');
  const close = () => {
    if (closed) return;
    closed = true;
    if (JSON.parse(readFileSync(lockPath, 'utf8')).token === token) unlinkSync(lockPath);
  };
  let latest = null;
  try {
    if (existsSync(checkpointPath)) latest = readFrame(readFileSync(checkpointPath, 'utf8'));
    if (existsSync(journalPath)) {
      const buffer = readFileSync(journalPath);
      const boundary = buffer.lastIndexOf(10) + 1;
      let previous = null;
      for (const line of buffer.subarray(0, boundary).toString('utf8').split('\n').filter(Boolean)) {
        const frame = readFrame(line);
        if (previous !== null && frame.sequence !== previous + 1) fail('journal_sequence_gap');
        previous = frame.sequence;
        if (latest && frame.sequence === latest.sequence && frame.checksum !== latest.checksum) fail('journal_checkpoint_mismatch');
        if (!latest || frame.sequence > latest.sequence) {
          if (latest && frame.sequence !== latest.sequence + 1) fail('journal_sequence_gap');
          latest = frame;
        }
      }
      if (boundary < buffer.length) truncateSync(journalPath, boundary);
    }
  } catch (error) { close(); throw error; }
  const frameFor = (state, type) => ({ format: state.format, sequence: state.run.eventSequence, type,
    state, checksum: digest(state) });
  const guard = () => { if (closed || poisoned) fail('journal_writer_unavailable'); };
  return Object.freeze({
    load: () => structuredClone(latest?.state ?? null),
    append(state, type) {
      guard();
      if (state.run.eventSequence !== (latest ? latest.sequence + 1 : 0)) fail('journal_sequence_gap');
      const frame = frameFor(state, type);
      try { writeDurable(journalPath, `${JSON.stringify(frame)}\n`, 'a'); }
      catch (error) { poisoned = true; throw error; }
      latest = structuredClone(frame);
    },
    checkpoint(state) {
      guard();
      const frame = frameFor(state, 'checkpoint');
      if (frame.sequence !== latest?.sequence || frame.checksum !== latest.checksum) fail('journal_checkpoint_mismatch');
      const temporary = path.join(root, `checkpoint.${token}.tmp`);
      try { writeDurable(temporary, JSON.stringify(frame)); renameSync(temporary, checkpointPath); }
      finally { if (existsSync(temporary)) unlinkSync(temporary); }
    },
    close,
  });
}
