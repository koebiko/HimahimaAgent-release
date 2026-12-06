import fs from 'node:fs/promises';
import path from 'node:path';
import { createPortalObserver, createCommandBlockReader } from './portal-observer.js';
import { createBlazeObserver, blazeDatapackFiles } from './blaze-observer.js';
import { parseRegionBuffer, buildWorldIndex } from './nether-template.js';

const OVERWORLD = 'minecraft:overworld';
const NETHER = 'minecraft:the_nether';
const END = 'minecraft:the_end';
const fail = code => Object.assign(new Error(code), { code });

export function regionDirectory(world, dimension) {
  if (dimension === OVERWORLD) return path.join(world, 'region');
  if (dimension === NETHER) return path.join(world, 'DIM-1', 'region');
  if (dimension === END) return path.join(world, 'DIM1', 'region');
  throw fail('invalid_dimension');
}

// Only a frozen world copy (save-off plus a completed save-all flush) may be
// read here. The parsed index is an immutable pre-run snapshot; it never reads
// the live world the agent is mutating.
export async function frozenWorldIndex(world, dimension) {
  const directory = regionDirectory(world, dimension);
  const names = (await fs.readdir(directory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })).filter(name => /^r\.-?\d+\.-?\d+\.mca$/.test(name)).sort();
  const chunks = [];
  for (const name of names) chunks.push(...parseRegionBuffer(await fs.readFile(path.join(directory, name))).chunks);
  const index = buildWorldIndex(chunks);
  return { dimension, regionFiles: names.length, chunkCount: index.chunkCount,
    getBlock: (x, y, z) => index.getBlock(x, y, z) };
}

export function portalBaseline({ index, digest }) {
  return {
    source: 'server_world_snapshot',
    digest,
    capturedAtMs: 0,
    probe: async pos => {
      const name = index.getBlock(pos[0], pos[1], pos[2]);
      return name === null
        ? { name: 'unknown', pos, dimension: OVERWORLD, source: 'unavailable' }
        : { name, pos, dimension: OVERWORLD, source: 'server_world_snapshot' };
    },
  };
}

export function blazeDatapackEntries({ runId, player }) {
  return blazeDatapackFiles({ runId, player });
}

function portalAdapter({ runId, player, spec, elapsed, command, call, evidence, record, baseline }) {
  const observer = createPortalObserver({
    runId, player, elapsed, scenario: spec, command, call, baseline,
    readBlock: createCommandBlockReader({ command }),
    evidence: event => evidence.push(event),
  });
  return {
    taskId: '09_cast_portal',
    evidenceMode: 'append',
    async initialize({ state, signal }) {
      const result = await observer.initialize({ state, signal });
      record('observer_initialized', { taskId: '09_cast_portal', ok: result.ok, reasons: result.reasons,
        baseline: result.baseline ? { coverage: result.baseline.coverage, scanAvailable: result.baseline.scanAvailable,
          perCellSource: result.baseline.perCellSource, obsidian: result.baseline.obsidian.length,
          portals: result.baseline.portals.length } : null,
        site: observer.site });
      return result;
    },
    setBudget(value) { observer.setBudget(value); },
    noteReceipt(receipt) { observer.noteReceipt(receipt); },
    async observe({ state, signal }) { await observer.observe({ state, signal }); },
    async finalize({ state, signal }) {
      const verdict = await observer.finalize({ state, signal });
      record('observer_final', { taskId: '09_cast_portal', ok: verdict.ok, reasons: verdict.reasons,
        frame: verdict.frame, ignited: verdict.ignited, dimensionChanged: verdict.dimensionChanged,
        baselineCoverage: verdict.baselineCoverage, baselinePerCellSource: verdict.baselinePerCellSource,
        foreignPortals: verdict.foreignPortals, summary: observer.summary() });
      return verdict;
    },
    summary: () => observer.summary(),
  };
}

function blazeAdapter({ runId, player, elapsed, command, call, record, fortress }) {
  const observer = createBlazeObserver({
    runId, player, command, call, fortress,
    readBlock: createCommandBlockReader({ command }),
    now: () => elapsed(),
    requireTravel: false,
    // The datapack is written into the run world copy before the server starts,
    // so no post-start install or reload is needed here.
    installDatapack: null,
  });
  let latest = null;
  return {
    taskId: '10_blaze_rods',
    evidenceMode: 'replace',
    async initialize({ state, signal }) {
      void signal;
      const prepared = await observer.prepare();
      latest = await observer.collect({ counts: state?.counts || null, dimension: state?.dimension || null, atMs: elapsed() });
      record('observer_initialized', { taskId: '10_blaze_rods', ok: prepared.ok,
        datapackProbe: prepared.datapackProbe, datapackInstalled: prepared.datapackInstalled,
        killBaseline: prepared.killBaseline, pickupBaseline: prepared.pickupBaseline,
        pickupStatAvailable: prepared.pickupStatAvailable, fortress: prepared.fortress,
        warnings: prepared.warnings });
      return { ok: prepared.ok, reasons: [], manifest: prepared.fortress };
    },
    setBudget() {},
    noteReceipt() {},
    async observe({ state }) {
      latest = await observer.collect({ counts: state?.counts || null, dimension: state?.dimension || null, atMs: elapsed() });
      return { events: latest.events, verdict: latest.verdict };
    },
    async finalize({ state }) {
      latest = await observer.collect({ counts: state?.counts || null, dimension: state?.dimension || null,
        atMs: elapsed(), final: true });
      const verdict = latest.verdict;
      record('observer_final', { taskId: '10_blaze_rods', ok: verdict.ok, reasons: verdict.reasons,
        outcome: verdict.outcome, kill: verdict.kill, pickupStat: verdict.pickupStat,
        inventory: verdict.inventory, datapackProbe: verdict.datapackProbe,
        warnings: verdict.warnings, errors: verdict.errors, summary: observer.snapshot() });
      return { ok: verdict.ok, reasons: verdict.reasons, events: latest.events };
    },
    summary: () => (latest ? { verdict: latest.verdict, snapshot: observer.snapshot() } : observer.snapshot()),
  };
}

export function createTaskObserver(options) {
  if (options.task.id === '09_cast_portal') return portalAdapter(options);
  if (options.task.id === '10_blaze_rods') return blazeAdapter(options);
  return null;
}
