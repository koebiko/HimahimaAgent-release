import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';

export async function fileHash(file) {
  return createHash('sha256').update(await fs.readFile(file)).digest('hex');
}

let captureTail = Promise.resolve();
export function captureCode(repository, artifacts) {
  const pending = captureTail.then(() => captureCodeInternal(repository, artifacts));
  captureTail = pending.catch(() => {});
  return pending;
}

async function captureCodeInternal(repository, artifacts) {
  const files = {};
  async function walk(relative) {
    if (/^(?:\.env(?:\..*)?|keys\.json|config\.local\.json)$/i.test(path.basename(relative))) return;
    const absolute = path.join(repository, relative);
    let stat;
    try { stat = await fs.lstat(absolute); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) throw new Error('code_snapshot_symlink');
    if (stat.isDirectory()) {
      for (const name of (await fs.readdir(absolute)).sort()) await walk(`${relative}/${name}`);
    } else if (stat.isFile()) files[relative] = (await fs.readFile(absolute)).toString('base64');
  }
  for (const relative of ['benchmarks/minecraft/src', 'benchmarks/minecraft/tasks', 'benchmarks/minecraft/worker.js',
    'benchmarks/minecraft/cli.js', 'benchmarks/minecraft/queue.js', 'benchmarks/minecraft/experiments.js', 'benchmarks/minecraft/package.json', 'cairn-fork/src',
    'cairn-fork/scripts', 'mc-agent-api/src', ...['cairn-fork', 'mc-agent-api'].flatMap(root =>
      [`${root}/package.json`, `${root}/package-lock.json`])]) await walk(relative);
  const body = Buffer.from(JSON.stringify({ schemaVersion: 1, encoding: 'base64', files }));
  const sha256 = createHash('sha256').update(body).digest('hex');
  const directory = path.join(artifacts, 'code');
  await fs.mkdir(directory, { recursive: true });
  const archive = path.join(directory, `${sha256}.json.gz`);
  try { await fs.writeFile(archive, gzipSync(body), { flag: 'wx' }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stored = gunzipSync(await fs.readFile(archive));
    if (createHash('sha256').update(stored).digest('hex') !== sha256) throw new Error('code_archive_corrupt');
  }
  const revisions = {};
  for (const root of ['.', 'cairn-fork', 'mc-agent-api']) {
    try { revisions[root] = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(repository, root), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); }
    catch { revisions[root] = null; }
  }
  let dirty = null;
  try {
    dirty = execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=normal'], {
      cwd: repository, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim().length > 0;
  } catch { /* A deployment archive can lack git metadata; unknown is not clean. */ }
  return { sha256, archive, fileCount: Object.keys(files).length, revisions, dirty,
    node: process.version, platform: process.platform, arch: process.arch,
    note: 'Archive contains actual source including uncommitted edits; excludes env, credentials and installed dependencies.' };
}

export function compactReport(report) {
  const evidence = [], indices = new Map();
  const intern = events => (events || []).map(event => {
    const key = JSON.stringify(event);
    if (!indices.has(key)) { indices.set(key, evidence.length); evidence.push(event); }
    return indices.get(key);
  });
  const observations = report.observations.map(({ state, ...entry }) => {
    const { evidence: events, ...rest } = state;
    return { ...entry, state: { ...rest, evidenceRefs: intern(events) } };
  });
  return { ...report, schemaVersion: 2, evidence, observations };
}

export async function writeReport(file, report) {
  await fs.writeFile(`${file}.tmp`, gzipSync(Buffer.from(JSON.stringify(compactReport(report)))));
  await fs.rename(`${file}.tmp`, file);
}

export async function readReport(file) {
  const raw = await fs.readFile(file);
  const data = JSON.parse(file.endsWith('.gz') ? gunzipSync(raw).toString() : raw.toString());
  if (data.schemaVersion === 2) for (const entry of data.observations || []) {
    entry.state.evidence = entry.state.evidenceRefs.map(index => data.evidence[index]);
  }
  return data;
}

export async function compressJournal(file) {
  let raw;
  try { raw = await fs.readFile(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const compressed = gzipSync(raw);
  if (!gunzipSync(compressed).equals(raw)) throw new Error('journal_compression_mismatch');
  await fs.writeFile(`${file}.gz`, compressed, { flag: 'wx' });
  await fs.unlink(file);
  return `${file}.gz`;
}
