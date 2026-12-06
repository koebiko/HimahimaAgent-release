import fs from 'node:fs/promises';
import { createWriteStream, createReadStream } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createGzip, createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { createInterface } from 'node:readline';
import { fingerprint, manifest, compareManifests } from './world.js';
const EXCLUDED = ['session.lock'];
const hasContentChanges = changes => changes.added.length || changes.removed.length || changes.contentChanged.length;
const worldHash = directory => fingerprint(directory, { exclude: EXCLUDED });

async function archiveMatchesManifest(archive, entries) {
  const expected = new Map(entries.map(entry => [entry.path, entry]));
  try {
    const input = createReadStream(archive).pipe(createGunzip());
    const lines = createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      const entry = JSON.parse(line);
      if (entry.type === 'directory') continue;
      if (entry.type !== 'file' || typeof entry.path !== 'string') return false;
      const previous = expected.get(entry.path);
      if (!previous) return false;
      const bytes = Buffer.from(entry.content, 'base64');
      if (bytes.length !== previous.size || entry.sha256 !== previous.sha256
        || createHash('sha256').update(bytes).digest('hex') !== previous.sha256) return false;
      expected.delete(entry.path);
    }
    return expected.size === 0;
  } catch { return false; }
}

// Streaming JSONL frames keep the largest buffer bounded by one region file.
// Only a frozen world with save-off and a completed save-all flush may be passed.
export async function captureInitialWorld(world, artifacts, { retries = 2, beforeVerify, afterFileRead,
  freezeCompletedAt, saveOffCompletedAt, flushCompletedAt } = {}) {
  const directory = path.join(artifacts, 'initial-worlds');
  await fs.mkdir(directory, { recursive: true });
  for (let attempt = 0; attempt <= retries; attempt++) {
    const startedAt = new Date().toISOString();
    const temporary = path.join(directory, `${randomUUID()}.tmp`);
    const beforeManifest = [];
    const hash = createHash('sha256');
    let files = 0, rawBytes = 0;
    async function* frames(current = world) {
      for (const entry of (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
        const absolute = path.join(current, entry.name);
        const relative = path.relative(world, absolute).replaceAll('\\', '/');
        if (EXCLUDED.includes(relative)) continue;
        if (entry.isSymbolicLink()) throw new Error('initial_world_symlink');
        hash.update(relative + '\0');
        if (entry.isDirectory()) {
          yield JSON.stringify({ path: relative, type: 'directory' }) + '\n';
          yield* frames(absolute);
        } else if (entry.isFile()) {
          const bytes = await fs.readFile(absolute);
          await afterFileRead?.(relative, bytes);
          const info = await fs.stat(absolute);
          const sha256 = createHash('sha256').update(bytes).digest('hex');
          hash.update(bytes);
          beforeManifest.push({ path: relative, size: bytes.length, mtimeMs: info.mtimeMs, sha256 });
          files++;
          rawBytes += bytes.length;
          yield JSON.stringify({ path: relative, type: 'file', sha256, content: bytes.toString('base64') }) + '\n';
        } else throw new Error('initial_world_special_file');
      }
    }
    try {
      await pipeline(frames(), createGzip(), createWriteStream(temporary, { flags: 'wx' }));
      const before = hash.digest('hex');
      const file = path.join(directory, `${before}.world.jsonl.gz`);
      await beforeVerify?.();
      const afterManifest = await manifest(world, { exclude: EXCLUDED });
      const changes = compareManifests(beforeManifest, afterManifest);
      if (hasContentChanges(changes)) {
        if (attempt < retries) continue;
        throw Object.assign(new Error('initial_world_changed'), { code: 'initial_world_changed', changes,
          beforeManifest, afterManifest, temporaryArchive: temporary, archiveStatus: 'temporary' });
      }
      let reused = false;
      try {
        await fs.access(file);
        if (await archiveMatchesManifest(file, beforeManifest)) {
          await fs.rm(temporary);
          reused = true;
        }
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!reused) await fs.rename(temporary, file);
      return { file, worldHash: before, worldHashScope: 'deployed-world-excluding-session-lock-v1', excludedPaths: EXCLUDED,
        format: 'world-jsonl-gzip-v1', files, rawBytes, archiveBytes: (await fs.stat(file)).size, reused,
        startedAt, completedAt: new Date().toISOString(), freezeCompletedAt, saveOffCompletedAt, flushCompletedAt,
        beforeManifest, afterManifest, changes };
    } catch (error) {
      if (!error.archiveStatus) error.archiveStatus = 'temporary';
      error.temporaryArchive ||= temporary;
      throw error;
    }
  }
}

export async function restoreInitialWorld(archive, destination, expectedHash) {
  const root = path.resolve(destination);
  await fs.mkdir(root); // Never overwrite another world, including an active one.
  const input = createReadStream(archive).pipe(createGunzip());
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    const entry = JSON.parse(line);
    if (typeof entry.path !== 'string' || entry.path.includes('\\') || entry.path.split('/').some(part => !part || part === '..' || part === '.')
      || path.isAbsolute(entry.path) || entry.path.includes(':')) throw new Error('invalid_world_archive_path');
    const target = path.resolve(root, entry.path);
    if (!target.startsWith(root + path.sep)) throw new Error('invalid_world_archive_path');
    if (entry.type === 'directory') await fs.mkdir(target, { recursive: true });
    else if (entry.type === 'file') {
      const bytes = Buffer.from(entry.content, 'base64');
      if (createHash('sha256').update(bytes).digest('hex') !== entry.sha256) throw new Error('world_archive_corrupt');
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, bytes, { flag: 'wx' });
    } else throw new Error('invalid_world_archive_entry');
  }
  const actual = await worldHash(root);
  if (expectedHash && actual !== expectedHash) throw new Error('world_archive_hash_mismatch');
  return actual;
}
