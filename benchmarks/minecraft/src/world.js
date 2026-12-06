import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';

// No level.dat or chunks are copied: vanilla generates a fresh world.
export async function createNaturalWorld({ source, root, runId, seed: requestedSeed }) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(runId)) throw new Error('invalid_run_id');
  const properties = await fs.readFile(path.join(source, 'server.properties'), 'utf8');
  const levelName = properties.match(/^level-name=(.+)$/m)?.[1]?.trim();
  if (!levelName || !/^[a-zA-Z0-9_-]+$/.test(levelName)) throw new Error('invalid_world_name');
  const eula = await fs.readFile(path.join(source, 'eula.txt'), 'utf8');
  if (!/^eula=true\s*$/m.test(eula)) throw new Error('eula_not_accepted');
  const seed = requestedSeed === undefined ? randomBytes(8).readBigInt64BE().toString() : String(requestedSeed);
  if (!/^-?\d{1,20}$/.test(seed) || BigInt(seed) < -(1n << 63n) || BigInt(seed) >= (1n << 63n)) throw new Error('invalid_world_seed');
  await fs.mkdir(root, { recursive: true });
  const directory = path.join(await fs.realpath(root), runId);
  await fs.mkdir(directory);
  await fs.mkdir(path.join(directory, levelName));
  await fs.writeFile(path.join(directory, 'server.properties'), properties);
  await fs.writeFile(path.join(directory, 'eula.txt'), eula);
  return { directory, levelName, seed, generation: requestedSeed === undefined ? 'fresh-random-seed' : 'fresh-fixed-seed',
    templateHash: await fingerprint(path.join(directory, levelName)), templateHashScope: 'world-directory-v1' };
}

function inside(parent, child) { const relative = path.relative(parent, child); return relative === '' || !relative.startsWith('..') && !path.isAbsolute(relative); }

export async function fingerprint(directory, { exclude = [] } = {}) {
  const hash = createHash('sha256');
  async function walk(current) {
    const entries = (await fs.readdir(current, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      const relative = path.relative(directory, file).replaceAll('\\', '/');
      if (exclude.includes(relative)) continue;
      if (entry.isSymbolicLink()) throw new Error('world_symlink_not_allowed');
      hash.update(relative + '\0');
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) hash.update(await fs.readFile(file));
      else throw new Error('world_special_file_not_allowed');
    }
  }
  await walk(directory);
  return hash.digest('hex');
}

export async function manifest(directory, { exclude = [] } = {}) {
  const files = [];
  async function walk(current) {
    const entries = (await fs.readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const absolute = path.join(current, entry.name);
      const relative = path.relative(directory, absolute).replaceAll('\\', '/');
      if (exclude.includes(relative)) continue;
      if (entry.isSymbolicLink()) throw new Error('world_symlink_not_allowed');
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile()) {
        const info = await fs.stat(absolute);
        const sha256 = createHash('sha256').update(await fs.readFile(absolute)).digest('hex');
        files.push({ path: relative, size: info.size, mtimeMs: info.mtimeMs, sha256 });
      } else throw new Error('world_special_file_not_allowed');
    }
  }
  await walk(directory);
  return files;
}

export function compareManifests(before, after) {
  const left = new Map(before.map(file => [file.path, file]));
  const right = new Map(after.map(file => [file.path, file]));
  const added = [], removed = [], contentChanged = [], mtimeChanged = [];
  for (const [filePath, file] of right) {
    const previous = left.get(filePath);
    if (!previous) added.push(file);
    else {
      if (previous.sha256 !== file.sha256 || previous.size !== file.size) contentChanged.push({ path: filePath, before: previous, after: file });
      else if (previous.mtimeMs !== file.mtimeMs) mtimeChanged.push({ path: filePath, before: previous, after: file });
    }
  }
  for (const [filePath, file] of left) if (!right.has(filePath)) removed.push(file);
  return { added, removed, contentChanged, mtimeChanged };
}

export async function restoreWorld({ source, root, runId }) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(runId)) throw new Error('invalid_run_id');
  const original = await fs.realpath(source);
  const requestedRoot = path.resolve(root);
  if (inside(original, requestedRoot) || inside(requestedRoot, original)) throw new Error('overlapping_world_paths');
  await fs.mkdir(root, { recursive: true });
  const destinationRoot = await fs.realpath(root);
  if (inside(original, destinationRoot) || inside(destinationRoot, original)) throw new Error('overlapping_world_paths');
  const destination = path.join(destinationRoot, runId);
  try { await fs.mkdir(destination); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('run_directory_exists'); throw error; }
  await fingerprint(original);
  for (const entry of await fs.readdir(original)) {
    await fs.cp(path.join(original, entry), path.join(destination, entry), { recursive: true, force: false, errorOnExist: true });
  }
  return destination;
}

// Worlds are mutable: always copy them. Executables and bundled libraries live
// outside the replica and are shared by the Java bundler instead.
export async function restoreServerTemplate({ source, root, runId }) {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(runId)) throw new Error('invalid_run_id');
  const original = await fs.realpath(source);
  await fs.mkdir(root, { recursive: true });
  const destinationRoot = await fs.realpath(root);
  if (inside(original, destinationRoot) || inside(destinationRoot, original)) throw new Error('overlapping_world_paths');
  const properties = await fs.readFile(path.join(original, 'server.properties'), 'utf8');
  const levelName = properties.match(/^level-name=(.+)$/m)?.[1]?.trim();
  if (!levelName || !/^[a-zA-Z0-9_-]+$/.test(levelName)) throw new Error('invalid_world_name');
  const world = path.join(original, levelName);
  if (!(await fs.lstat(world)).isDirectory()) throw new Error('world_not_directory');
  const templateHash = await fingerprint(world); // Also rejects links before copying.
  for (const file of ['server.properties', 'eula.txt']) {
    if (!(await fs.lstat(path.join(original, file))).isFile()) throw new Error('template_file_not_regular');
  }
  const destination = path.join(destinationRoot, runId);
  try { await fs.mkdir(destination); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('run_directory_exists'); throw error; }
  await fs.cp(world, path.join(destination, levelName), { recursive: true, force: false, errorOnExist: true });
  for (const file of ['server.properties', 'eula.txt']) await fs.copyFile(path.join(original, file), path.join(destination, file));
  // Verify the private copy, rather than scanning the original three times.
  if (await fingerprint(path.join(destination, levelName)) !== templateHash) throw new Error('template_changed_during_copy');
  return { directory: destination, templateHash, templateHashScope: 'world-directory-v1', levelName };
}
