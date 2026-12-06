import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

export function requestId(commit, spec, rerun = false) {
  const seed = `${commit}\n${canonicalJson(spec)}${rerun ? `\n${randomUUID()}` : ''}`;
  return createHash('sha256').update(seed).digest('hex').slice(0, 32);
}

export async function compileSpec(raw, cwd) {
  if (raw?.kind === 'model-latency') {
    const { compileLatencySpec } = await import('./latency-spec.mjs');
    return compileLatencySpec(raw);
  }
  const mod = await import(pathToFileURL(resolve(cwd, 'benchmarks/minecraft/src/experiment-spec.js')).href);
  if (typeof mod.compileExperimentSpec !== 'function') throw new Error('experiment-spec.js must export compileExperimentSpec(raw)');
  return mod.compileExperimentSpec(raw);
}
