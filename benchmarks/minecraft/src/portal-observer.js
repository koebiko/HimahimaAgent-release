const OVERWORLD = 'minecraft:overworld';
const NETHER = 'minecraft:the_nether';
const TEST_PASSED = /Test passed/i;
const COMMAND_REJECT = /unknown (?:or incomplete )?command|incorrect argument|invalid |expected |<--\[HERE\]|not loaded|That position is not loaded/i;
const TRUSTED_BASELINE_SOURCES = new Set([
  'server_world_snapshot',
  'server_template_region',
  'server_region_backup',
]);

const DEFAULT_CONFIG = {
  sampleIntervalMs: 500,
  scanIntervalMs: 1500,
  entityScanIntervalMs: 500,
  apiTimeoutMs: 10000,
  baselineRadius: 64,
  scanRadius: 64,
  scanLimit: 512,
  maxReadsPerSample: 64,
  maxCandidates: 12,
  castActionRadius: 16,
  conversionRadius: 8,
  entryRadius: 3,
  entryPlaneMargin: 1.5,
  netherLinkRadius: 16,
  verifyIntervalMs: 1500,
  probeIntervalMs: 2000,
  itemScanRadius: 48,
  blazeScanRadius: 48,
  dropRadius: 10,
  pickupRadius: 4,
  pickupRetryMs: 5000,
  fortressLocateRadius: 160,
  fortressLocateMargin: 32,
  requireCorners: false,
  probeOrders: {
    frame: ['obsidian', 'nether_portal', 'air'],
    interior: ['nether_portal', 'air', 'cave_air', 'fire'],
    fluid: ['water', 'lava', 'obsidian', 'air'],
    default: ['obsidian', 'nether_portal', 'water', 'lava', 'air'],
  },
};

function failed(code) {
  return Object.assign(new Error(code), { code });
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function posOf(value) {
  if (Array.isArray(value) && value.length >= 3) {
    const pos = value.slice(0, 3).map(finiteNumber);
    return pos.every(item => item !== null) ? pos : null;
  }
  if (value && typeof value === 'object') {
    const pos = [finiteNumber(value.x), finiteNumber(value.y), finiteNumber(value.z)];
    return pos.every(item => item !== null) ? pos : null;
  }
  return null;
}

function posKey(pos) {
  return pos.map(value => Number(value)).join(',');
}

function distance(left, right) {
  return Math.hypot(left[0] - right[0], left[1] - right[1], left[2] - right[2]);
}

function horizontalDistance(left, right) {
  return Math.hypot(left[0] - right[0], left[2] - right[2]);
}

function withinBounds(pos, bounds, margin = 0) {
  if (!pos || !bounds || !Array.isArray(bounds.min) || !Array.isArray(bounds.max)) return false;
  return pos.every((value, index) => value >= bounds.min[index] - margin && value <= bounds.max[index] + margin);
}

// The scenario's landing fill is the floor at y=min[1]; the player stands in the
// cleared volume above it. Check horizontal extent plus a bounded standing height.
function withinLanding(pos, landing, margin = 1, height = 4) {
  if (!pos || !landing || !Array.isArray(landing.min) || !Array.isArray(landing.max)) return false;
  return pos[0] >= landing.min[0] - margin && pos[0] <= landing.max[0] + margin
    && pos[2] >= landing.min[2] - margin && pos[2] <= landing.max[2] + margin
    && pos[1] >= landing.min[1] && pos[1] <= landing.min[1] + height;
}

function shortName(value) {
  return typeof value === 'string' ? value.replace(/^minecraft:/, '') : '';
}

function normalizeDimension(value) {
  const name = shortName(value);
  if (name === 'overworld') return OVERWORLD;
  if (name === 'nether' || name === 'the_nether') return NETHER;
  if (name === 'end' || name === 'the_end') return 'minecraft:the_end';
  return value || null;
}

// API responses are intentionally inconsistent: interact returns above.before/after
// as bare strings, while after.name is an object. Normalize both without guessing.
function blockName(value) {
  if (typeof value === 'string') return shortName(value);
  if (value && typeof value === 'object') return shortName(value.name || value.block || '');
  return '';
}

function isFluidName(name, type) {
  return name === type || name === `flowing_${type}`;
}

function minDistance(pos, points) {
  let best = Infinity;
  for (const point of points || []) best = Math.min(best, distance(pos, point));
  return best;
}

function countMap(value) {
  const result = {};
  const add = (name, count) => {
    const parsed = Number(count);
    if (typeof name !== 'string' || !Number.isFinite(parsed) || parsed <= 0) return;
    result[shortName(name)] = (result[shortName(name)] || 0) + parsed;
  };
  if (Array.isArray(value)) {
    for (const entry of value) add(entry?.name, entry?.count);
  } else if (value && typeof value === 'object') {
    if (typeof value.name === 'string') add(value.name, value.count);
    else for (const [name, count] of Object.entries(value)) add(name, count);
  }
  return result;
}

function walkTakes(done, selected, output) {
  let current = selected;
  for (const entry of done || []) {
    if (!entry || typeof entry !== 'object') continue;
    if (Number.isInteger(entry.selected)) current = entry.selected;
    else if (Number.isInteger(entry.option)) current = entry.option;
    if (entry.from === 'output' && entry.took && typeof entry.took === 'object') {
      output.push({ took: entry.took, option: current });
    }
    if (Array.isArray(entry.results)) walkTakes(entry.results, current, output);
  }
}

function takenItems(result) {
  const takes = [];
  walkTakes(result?.done, undefined, takes);
  const counts = {};
  for (const take of takes) {
    for (const [name, count] of Object.entries(countMap(take.took))) counts[name] = (counts[name] || 0) + count;
  }
  return counts;
}

function bodyPosition(body) {
  if (Array.isArray(body?.target?.pos)) return posOf(body.target.pos);
  if (Array.isArray(body?.pos)) return posOf(body.pos);
  return posOf([body?.x, body?.y, body?.z]);
}

function itemFromUsed(used) {
  const counts = countMap(used);
  return Object.keys(counts).find(name => /bucket$|flint_and_steel|fire_charge/.test(name)) || null;
}

function isBucketOrFlint(item) {
  return /bucket$|flint_and_steel$|fire_charge$/.test(shortName(item));
}

function normalizeBlock(entry, dimension) {
  const pos = posOf(entry?.pos);
  if (!pos) return null;
  return { name: shortName(entry?.name || entry?.block), pos, properties: entry?.properties || {}, dimension };
}

function clusterBlocks(blocks) {
  const remaining = new Map(blocks.map(block => [posKey(block.pos), block]));
  const clusters = [];
  for (const [key, block] of remaining) {
    if (!remaining.has(key)) continue;
    const queue = [block];
    remaining.delete(key);
    const cluster = [];
    while (queue.length) {
      const current = queue.shift();
      cluster.push(current);
      for (const offset of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
        const neighbor = posKey([current.pos[0] + offset[0], current.pos[1] + offset[1], current.pos[2] + offset[2]]);
        if (!remaining.has(neighbor)) continue;
        queue.push(remaining.get(neighbor));
        remaining.delete(neighbor);
      }
    }
    clusters.push(cluster);
  }
  return clusters;
}

function frameFromInteriorBottom(bottom, widthAxis) {
  const normalAxis = widthAxis === 'x' ? 'z' : 'x';
  const uMin = widthAxis === 'x' ? bottom[0] : bottom[2];
  const d = normalAxis === 'z' ? bottom[2] : bottom[0];
  const yMin = bottom[1];
  const yMax = yMin + 2;
  const uMax = uMin + 1;
  const toWorld = (u, y) => (widthAxis === 'x' ? [u, y, d] : [d, y, u]);
  const frameCells = [
    toWorld(uMin, yMin - 1), toWorld(uMax, yMin - 1),
    toWorld(uMin, yMax + 1), toWorld(uMax, yMax + 1),
    toWorld(uMin - 1, yMin), toWorld(uMin - 1, yMin + 1), toWorld(uMin - 1, yMax),
    toWorld(uMax + 1, yMin), toWorld(uMax + 1, yMin + 1), toWorld(uMax + 1, yMax),
  ];
  const corners = [
    toWorld(uMin - 1, yMin - 1), toWorld(uMax + 1, yMin - 1),
    toWorld(uMin - 1, yMax + 1), toWorld(uMax + 1, yMax + 1),
  ];
  const interiorCells = [];
  for (let u = uMin; u <= uMax; u++) for (let y = yMin; y <= yMax; y++) interiorCells.push(toWorld(u, y));
  const center = widthAxis === 'x' ? [uMin + 0.5, yMin + 1, d] : [d, yMin + 1, uMin + 0.5];
  const interiorMin = widthAxis === 'x' ? [uMin, yMin, d] : [d, yMin, uMin];
  const interiorMax = widthAxis === 'x' ? [uMax, yMax, d] : [d, yMax, uMax];
  return {
    key: `frame:${widthAxis}:${d}:${uMin}:${yMin}`,
    widthAxis,
    normalAxis,
    center,
    interiorMin,
    interiorMax,
    frameCells: frameCells.map(pos => ({ pos })),
    corners: corners.map(pos => ({ pos })),
    interiorCells: interiorCells.map(pos => ({ pos })),
  };
}

function frameFromPortalCluster(cluster) {
  const xs = cluster.map(block => block.pos[0]);
  const ys = cluster.map(block => block.pos[1]);
  const zs = cluster.map(block => block.pos[2]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);
  if (maxY - minY !== 2) return null;
  let bottom;
  let widthAxis;
  if (maxX - minX === 1 && maxZ - minZ === 0) {
    bottom = [minX, minY, minZ];
    widthAxis = 'x';
  } else if (maxZ - minZ === 1 && maxX - minX === 0) {
    bottom = [minX, minY, minZ];
    widthAxis = 'z';
  } else {
    return null;
  }
  const frame = frameFromInteriorBottom(bottom, widthAxis);
  const keys = new Set(cluster.map(block => posKey(block.pos)));
  if (frame.interiorCells.some(cell => !keys.has(posKey(cell.pos)))) return null;
  return frame;
}

function publicCastAction(action) {
  return {
    type: action.type,
    clickedPos: action.clickedPos,
    fluidPos: action.fluidPos,
    atMs: action.atMs,
    used: action.used,
    observed: action.observed,
    confirmed: action.confirmed,
    sourceState: action.sourceState || null,
    serverResponse: {
      before: action.before,
      after: action.after,
      above: action.above,
    },
  };
}

function publicIgnition(action) {
  return {
    item: action.item,
    clickedPos: action.clickedPos,
    abovePos: action.abovePos,
    atMs: action.atMs,
    confirmed: action.confirmed,
    afterAbove: action.afterAbove,
    afterBlock: action.afterBlock,
  };
}

export function createCommandBlockReader({ command, probeOrders = {}, signal } = {}) {
  if (typeof command !== 'function') throw failed('command_required');
  const orders = { ...DEFAULT_CONFIG.probeOrders, ...probeOrders };
  return async (pos, { dimension = OVERWORLD, probe = 'default', signal: callSignal } = {}) => {
    const target = posOf(pos);
    if (!target) throw failed('invalid_block_position');
    for (const name of orders[probe] || orders.default) {
      const response = await command(`execute in ${dimension} if block ${target.join(' ')} minecraft:${name}`, callSignal || signal);
      if (TEST_PASSED.test(response)) return { name, pos: target, dimension, source: 'server_world_readback' };
      if (COMMAND_REJECT.test(response)) throw failed('block_read_rejected');
    }
    return { name: 'unknown', pos: target, dimension, source: 'server_world_readback' };
  };
}

export function derivePortalSite(scenario) {
  if (!scenario || !Array.isArray(scenario.commands)) return null;
  const fills = [];
  for (const value of scenario.commands) {
    const match = String(value).match(/^(?:execute in (minecraft:[a-z_]+) run )?fill (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) (-?\d+) minecraft:([a-z0-9_]+)$/i);
    if (!match) continue;
    fills.push({
      dimension: match[1] || scenario.dimension,
      min: [Number(match[2]), Number(match[3]), Number(match[4])],
      max: [Number(match[5]), Number(match[6]), Number(match[7])],
      name: match[8],
    });
  }
  const lava = fills.find(entry => entry.name === 'lava' && entry.dimension === OVERWORLD);
  const landing = fills.find(entry => entry.name === 'netherrack' && entry.dimension === NETHER);
  return {
    origin: posOf(scenario.origin),
    bounds: scenario.bounds || null,
    dimension: scenario.dimension || OVERWORLD,
    lavaSource: lava ? { min: lava.min, max: lava.max, dimension: lava.dimension } : null,
    netherLanding: landing ? { min: landing.min, max: landing.max, dimension: landing.dimension } : null,
  };
}

export function validateFortressManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    return { ok: false, reasons: ['fortress_manifest_missing'], warnings: [] };
  }
  const reasons = [];
  const warnings = [];
  if (manifest.verified !== true) reasons.push('fortress_manifest_not_verified');
  if (manifest.structure === undefined) reasons.push('fortress_structure_missing');
  else if (shortName(manifest.structure) !== 'fortress') reasons.push('fortress_structure_mismatch');
  if (manifest.dimension === undefined) reasons.push('fortress_dimension_missing');
  else if (!['the_nether', 'nether'].includes(shortName(manifest.dimension))) reasons.push('fortress_dimension_mismatch');
  if (typeof manifest.templateHash !== 'string' || !/^[a-f0-9]{64}$/i.test(manifest.templateHash)) reasons.push('fortress_template_hash_missing');
  const origin = posOf(manifest.origin);
  if (!origin) reasons.push('fortress_origin_missing');
  const bounds = manifest.bounds;
  const min = posOf(bounds?.min);
  const max = posOf(bounds?.max);
  if (!min || !max) reasons.push('fortress_bounds_missing');
  else if (!min.every((value, index) => value <= max[index])) reasons.push('fortress_bounds_invalid');
  if (origin && min && max && !withinBounds(origin, { min, max }, 0)) warnings.push('fortress_origin_outside_bounds');
  if (!manifest.safeLanding || manifest.safeLanding.checked !== true) warnings.push('fortress_safe_landing_not_declared');
  if (manifest.safeLanding && !posOf(manifest.safeLanding.pos)) reasons.push('fortress_safe_landing_invalid');
  if (manifest.lootChests !== undefined && !Array.isArray(manifest.lootChests)) reasons.push('fortress_loot_chests_invalid');
  return { ok: reasons.length === 0, reasons, warnings };
}

function normalizeBaselineSource(value) {
  if (!value || typeof value !== 'object') return null;
  const cells = new Map();
  const add = (pos, name) => {
    const target = posOf(pos);
    if (!target || typeof name !== 'string' || !name) return;
    cells.set(posKey(target), shortName(name));
  };
  if (Array.isArray(value.blocks)) {
    for (const entry of value.blocks) add(entry?.pos, entry?.name || entry?.block);
  }
  if (Array.isArray(value.cells)) {
    for (const entry of value.cells) add(entry?.pos || entry?.key, entry?.name || entry?.block);
  } else if (value.cells && typeof value.cells === 'object') {
    for (const [key, name] of Object.entries(value.cells)) add(String(key).split(',').map(Number), name);
  }
  return {
    cells,
    source: value.source || 'caller_probe',
    digest: typeof value.digest === 'string' ? value.digest : null,
    capturedAtMs: finiteNumber(value.capturedAtMs),
  };
}

export function createPortalObserver(options = {}) {
  const config = {
    ...DEFAULT_CONFIG,
    ...(options.config || {}),
    probeOrders: { ...DEFAULT_CONFIG.probeOrders, ...(options.config?.probeOrders || {}) },
  };
  const runId = options.runId;
  if (typeof runId !== 'string' || !runId) throw failed('run_id_required');
  const player = options.player || 'Skill_Agent';
  const elapsed = typeof options.elapsed === 'function' ? options.elapsed : () => 0;
  let budgetMs = Number.isFinite(Number(options.budgetMs)) ? Number(options.budgetMs) : Infinity;
  const site = options.site || derivePortalSite(options.scenario);
  const origin = posOf(site?.origin) || posOf(options.origin) || [0, 0, 0];
  const bounds = site?.bounds || options.bounds || null;
  const dimension = normalizeDimension(site?.dimension || options.dimension || OVERWORLD);
  const lavaSource = site?.lavaSource || options.lavaSource || null;
  const netherLanding = site?.netherLanding || options.netherLanding || null;
  const command = options.command;
  const call = options.call;
  const readBlock = options.readBlock;
  const baselineSnapshot = normalizeBaselineSource(options.baseline);
  const baselineProbe = typeof options.baselineProbe === 'function' ? options.baselineProbe
    : typeof options.baseline?.probe === 'function' ? options.baseline.probe
      : null;
  const sink = typeof options.evidence === 'function' ? options.evidence
    : Array.isArray(options.evidence) ? event => options.evidence.push(event)
      : typeof options.emit === 'function' ? options.emit
        : () => {};

  const diagnostics = [];
  const violations = [];
  const emitted = [];
  const emittedKeys = new Set();
  const processedEvidence = new Set();
  const castActions = [];
  const lavaPickups = [];
  const ignitionActions = [];
  const advancementSignals = new Set();
  const candidateFrames = new Map();
  const candidateAttempts = new Map();
  const baselineCache = new Map();
  const untrustedBaselineSources = new Set();
  const foreignPortals = new Set();
  const fluidWitness = { water: [] };
  const stats = { samples: 0, reads: 0, commands: 0, findBlocks: 0, apiCalls: 0 };
  let initialized = false;
  let baseline = null;
  let lastState = null;
  let lastCounts = {};
  let currentDimension = dimension;
  let lastOverworldPosition = null;
  let lastSampleAt = -Infinity;
  let lastScanAt = -Infinity;
  let lastFrameCheckAt = -Infinity;
  let lastProbeAt = -Infinity;
  let readCache = new Map();
  let readsThisSample = 0;
  let lavaBucketSource = null;
  let frame = null;
  let ignited = null;
  let dimensionChange = null;
  let ambiguous = false;
  let blockedReason = null;
  let frameEventEmitted = false;
  let ignitedEventEmitted = false;
  let dimensionEventEmitted = false;

  const timeMs = () => {
    const value = Number(elapsed());
    return Number.isFinite(value) && value >= 0 ? value : 0;
  };

  const recordDiagnostic = (type, detail = {}) => {
    diagnostics.push({ type, atMs: timeMs(), ...detail });
    if (diagnostics.length > 240) diagnostics.shift();
  };

  const addViolation = (kind, detail = {}) => {
    const key = `${kind}|${detail.pos ? posKey(detail.pos) : ''}|${detail.item || ''}|${detail.tool || ''}`;
    if (violations.some(entry => entry.key === key)) return;
    violations.push({ key, kind, atMs: timeMs(), ...detail });
    if (violations.length > 120) violations.shift();
  };

  const emitEvent = (kind, fields = {}, key = null) => {
    const atMs = Number.isFinite(Number(fields.atMs)) ? Number(fields.atMs) : timeMs();
    if (atMs > budgetMs) {
      recordDiagnostic('late_evidence_dropped', { kind, atMs, budgetMs });
      return null;
    }
    const { atMs: ignoredAt, runId: ignoredRun, kind: ignoredKind, source, ...rest } = fields;
    const eventKey = key || `${kind}|${fields.frameKey || ''}|${fields.dropId || ''}|${fields.pos ? posKey(fields.pos) : ''}`;
    if (emittedKeys.has(eventKey)) return null;
    emittedKeys.add(eventKey);
    const event = { ...rest, runId, atMs, kind, source: source || 'server_world_readback', producer: 'portal-observer' };
    emitted.push(event);
    try {
      sink(event);
    } catch (error) {
      recordDiagnostic('evidence_sink_error', { message: error?.message || 'sink_failed' });
    }
    return event;
  };

  const callApi = async (route, body, signal) => {
    if (typeof call !== 'function') return null;
    stats.apiCalls++;
    try {
      return await call(route, body, { signal, timeoutMs: config.apiTimeoutMs });
    } catch (error) {
      recordDiagnostic('api_call_failed', { route, code: error?.code || error?.message || 'api_error' });
      return null;
    }
  };

  const probeBlock = async (pos, { dimension: targetDimension, probe, signal }) => {
    if (typeof command !== 'function') throw failed('block_reader_missing');
    const names = config.probeOrders[probe] || config.probeOrders.default;
    for (const name of names) {
      stats.commands++;
      const response = await command(`execute in ${targetDimension} if block ${pos.join(' ')} minecraft:${name}`, signal);
      if (TEST_PASSED.test(response)) return { name, pos, dimension: targetDimension, source: 'server_world_readback' };
      if (COMMAND_REJECT.test(response)) throw failed('block_read_rejected');
    }
    return { name: 'unknown', pos, dimension: targetDimension, source: 'server_world_readback' };
  };

  const blockReader = async (pos, context) => {
    if (typeof readBlock === 'function') {
      const result = await readBlock(pos, context);
      if (result && typeof result.name === 'string') return result;
    }
    if (typeof call === 'function' && context.dimension === currentDimension) {
      const result = await callApi('get_block', { x: pos[0], y: pos[1], z: pos[2] }, context.signal);
      if (result && typeof result.name === 'string') return result;
    }
    return probeBlock(pos, context);
  };

  const readBaselineCell = async (pos, { signal } = {}) => {
    const key = posKey(pos);
    if (baselineCache.has(key)) return baselineCache.get(key);
    let name = baselineSnapshot?.cells.get(key);
    let source = baselineSnapshot?.source || 'caller_probe';
    if (!name && baselineProbe) {
      try {
        const result = await baselineProbe(pos, { dimension: OVERWORLD, signal });
        name = blockName(result);
        if (result && typeof result === 'object' && typeof result.source === 'string') source = result.source;
      } catch (error) {
        recordDiagnostic('baseline_cell_read_failed', { pos, code: error?.code || error?.message || 'baseline_read_failed' });
      }
    }
    const result = name
      ? {
        name: shortName(name),
        pos,
        dimension: OVERWORLD,
        source,
        trusted: TRUSTED_BASELINE_SOURCES.has(source),
      }
      : { name: 'unknown', pos, dimension: OVERWORLD, source: 'unavailable', trusted: false };
    if (name && !result.trusted && !untrustedBaselineSources.has(source)) {
      untrustedBaselineSources.add(source);
      recordDiagnostic('baseline_cell_source_untrusted', { source, pos });
    }
    if (result.name !== 'unknown' && result.source !== 'unavailable') baselineCache.set(key, result);
    return result;
  };

  const readBaselineCells = async (cells, { signal } = {}) => {
    const results = [];
    for (const cell of cells) results.push(await readBaselineCell(cell.pos, { signal }));
    const missing = results.filter(cell => cell.name === 'unknown' || cell.source === 'unavailable');
    return {
      complete: missing.length === 0,
      trusted: results.every(cell => cell.trusted === true),
      cells: results,
      missing: missing.map(cell => cell.pos),
      source: baselineSnapshot?.source || (baselineProbe ? 'caller_probe' : 'unavailable'),
      digest: baselineSnapshot?.digest || null,
      capturedAtMs: baselineSnapshot?.capturedAtMs ?? null,
    };
  };

  const readCell = async (pos, { dimension: targetDimension = OVERWORLD, probe = 'default', signal, budget }) => {
    const key = `${targetDimension}|${posKey(pos)}|${probe}`;
    if (readCache.has(key)) return readCache.get(key);
    if (readsThisSample >= budget) return { deferred: true, pos, dimension: targetDimension };
    readsThisSample++;
    stats.reads++;
    let result;
    try {
      result = await blockReader(pos, { dimension: targetDimension, probe, signal });
    } catch (error) {
      recordDiagnostic('block_read_failed', { pos, dimension: targetDimension, probe, code: error?.code || error?.message });
      result = { name: 'unknown', pos, dimension: targetDimension };
    }
    const normalized = {
      name: shortName(result?.name || 'unknown'),
      pos,
      dimension: targetDimension,
      source: result?.source || 'server_world_readback',
    };
    readCache.set(key, normalized);
    return normalized;
  };

  const readCells = async (cells, { signal, budget, probe }) => {
    const results = [];
    for (const cell of cells) {
      const result = await readCell(cell.pos, { dimension: OVERWORLD, probe: cell.probe || probe, signal, budget });
      if (result.deferred) return { deferred: true, results };
      results.push({ ...cell, ...result, pos: cell.pos });
    }
    return { deferred: false, results };
  };

  const findBlocks = async (types, { radius, limit, signal }) => {
    if (typeof call !== 'function') return null;
    stats.findBlocks++;
    const result = await callApi('find_blocks', { types, radius, limit }, signal);
    const blocks = Array.isArray(result?.blocks) ? result.blocks : null;
    if (!blocks) return null;
    return blocks.map(block => normalizeBlock(block, currentDimension)).filter(Boolean);
  };

  const checkInventory = state => {
    const counts = state?.counts || {};
    if ((counts.obsidian || 0) > 0) addViolation('obsidian_in_inventory', { item: 'obsidian', count: counts.obsidian });
    if ((counts.diamond_pickaxe || 0) > 0) addViolation('forbidden_pickaxe', { item: 'diamond_pickaxe' });
    if ((counts.netherite_pickaxe || 0) > 0) addViolation('forbidden_pickaxe', { item: 'netherite_pickaxe' });
  };

  const processStateEvidence = state => {
    for (const event of state?.evidence || []) {
      if (event?.runId && event.runId !== runId) continue;
      if (event?.producer === 'portal-observer') continue;
      const key = `${event?.kind}|${event?.item || ''}|${event?.block || ''}|${event?.advancement || ''}|${event?.atMs || ''}|${event?.pos ? posKey(event.pos) : ''}`;
      if (processedEvidence.has(key)) continue;
      processedEvidence.add(key);
      if (event?.kind === 'pickup' && shortName(event.item) === 'obsidian') addViolation('obsidian_pickup', { pos: event.pos, atMs: event.atMs });
      if (event?.kind === 'pickup' && shortName(event.item) === 'lava_bucket') lavaBucketSource = 'external';
      if (event?.kind === 'window_take' && shortName(event.item) === 'obsidian') addViolation('obsidian_container_take', { atMs: event.atMs });
      if (event?.kind === 'window_take' && shortName(event.item) === 'lava_bucket') {
        lavaBucketSource = 'external';
        addViolation('external_lava_bucket', { atMs: event.atMs });
      }
      if (event?.kind === 'block_broken' && shortName(event.block) === 'obsidian') addViolation('obsidian_dug', { pos: event.pos, atMs: event.atMs });
      if (event?.kind === 'crafted' && shortName(event.item) === 'obsidian') addViolation('obsidian_crafted', { atMs: event.atMs });
      if (event?.kind === 'advancement' && typeof event.advancement === 'string') {
        if (/ignite_portal|ignite/.test(event.advancement)) advancementSignals.add('ignite_portal');
        if (/enter_nether|enter_the_nether/.test(event.advancement)) advancementSignals.add('enter_nether');
        if (/lava_bucket/.test(event.advancement)) advancementSignals.add('lava_bucket');
      }
    }
  };

  const initialize = async ({ state, signal } = {}) => {
    if (initialized) return { ok: !blockedReason, reasons: blockedReason ? [blockedReason] : [], baseline };
    currentDimension = normalizeDimension(state?.dimension) || dimension;
    lastState = state || null;
    lastCounts = { ...(state?.counts || {}) };
    if (state?.position) lastOverworldPosition = posOf(state.position);
    const reasons = [];
    if (typeof readBlock !== 'function' && typeof call !== 'function' && typeof command !== 'function') {
      reasons.push('observer_dependency_missing');
    }
    if (state?.dimension && normalizeDimension(state.dimension) !== OVERWORLD) reasons.push('start_dimension_not_overworld');
    if ((state?.counts?.obsidian || 0) > 0) reasons.push('initial_obsidian_present');
    if ((state?.counts?.diamond_pickaxe || 0) > 0) reasons.push('initial_diamond_pickaxe_present');
    if ((state?.counts?.netherite_pickaxe || 0) > 0) reasons.push('initial_netherite_pickaxe_present');
    if ((state?.counts?.lava_bucket || 0) > 0) {
      reasons.push('initial_lava_bucket_present');
      addViolation('initial_lava_bucket', { item: 'lava_bucket', count: state.counts.lava_bucket });
    }
    baseline = {
      capturedAtMs: timeMs(),
      center: posOf(state?.position) || origin,
      radius: config.baselineRadius,
      coverage: 'unavailable',
      scanAvailable: false,
      perCellSource: baselineSnapshot?.source || (baselineProbe ? 'caller_probe' : null),
      obsidian: [],
      portals: [],
      source: 'server_world_readback',
    };
    const scan = await findBlocks(['obsidian', 'nether_portal'], {
      radius: config.baselineRadius,
      limit: config.scanLimit,
      signal,
    });
    if (scan) {
      baseline.coverage = 'bounded_exposed';
      baseline.scanAvailable = true;
      baseline.obsidian = scan.filter(block => block.name === 'obsidian').map(block => block.pos);
      baseline.portals = scan.filter(block => block.name === 'nether_portal').map(block => block.pos);
    } else {
      reasons.push('baseline_scan_unavailable');
    }
    if (!baseline.perCellSource) recordDiagnostic('baseline_cell_probe_missing', { note: 'castFromRun requires a pre-run per-cell world snapshot' });
    else if (baselineSnapshot && !TRUSTED_BASELINE_SOURCES.has(baseline.perCellSource)) {
      recordDiagnostic('baseline_cell_source_untrusted', { source: baseline.perCellSource });
    }
    if (baseline.portals.length > 0) reasons.push('initial_nether_portal_present');
    if (!lavaSource) reasons.push('lava_source_bounds_missing');
    if (reasons.length > 0) blockedReason = reasons[0];
    initialized = true;
    checkInventory(state);
    processStateEvidence(state);
    return { ok: reasons.length === 0, reasons, baseline };
  };

  const fluidObservation = (result, above, target, type) => {
    const aboveBefore = blockName(result?.above?.before);
    const aboveAfter = blockName(result?.above?.after);
    const blockBefore = blockName(result?.before) || shortName(result?.block);
    const blockAfter = blockName(result?.after);
    const expected = name => isFluidName(name, type);
    if (expected(aboveAfter) && !expected(aboveBefore)) return { matches: true, name: aboveAfter, pos: above };
    if (expected(blockAfter) && !expected(blockBefore)) return { matches: true, name: blockAfter, pos: target };
    if (aboveAfter === 'obsidian') return { matches: false, name: 'obsidian', pos: above };
    if (blockAfter === 'obsidian') return { matches: false, name: 'obsidian', pos: target };
    return { matches: false, name: aboveAfter || blockAfter || 'unknown', pos: above };
  };

  const noteReceipt = (receipt = {}) => {
    const atMs = Number.isFinite(Number(receipt.atMs)) ? Number(receipt.atMs) : timeMs();
    if (atMs > budgetMs) {
      recordDiagnostic('late_receipt_dropped', { route: receipt.route, atMs });
      return;
    }
    const route = receipt.route;
    const body = receipt.body || {};
    const result = receipt.result;
    if (receipt.ok === false) {
      if (route === 'use_item' && isBucketOrFlint(body.item)) {
        recordDiagnostic('use_item_cannot_place_fluid', { item: shortName(body.item), code: receipt.code || null });
      }
      return;
    }
    if (route === 'use_item' && isBucketOrFlint(body.item)) {
      recordDiagnostic('bucket_or_flint_requires_interact', { item: shortName(body.item) });
      return;
    }
    if (route === 'interact') {
      const target = bodyPosition(body);
      const used = countMap(result?.used);
      let item = shortName(body.item || itemFromUsed(result?.used));
      if (!target) {
        recordDiagnostic('interact_position_missing', { item });
        return;
      }
      const above = [target[0], target[1] + 1, target[2]];
      const aboveAfter = blockName(result?.above?.after);
      const blockAfter = blockName(result?.after);
      if (!item) {
        if (isFluidName(aboveAfter, 'water') || isFluidName(blockAfter, 'water')) item = 'water_bucket';
        else if (isFluidName(aboveAfter, 'lava') || isFluidName(blockAfter, 'lava')) item = 'lava_bucket';
        else if (aboveAfter === 'nether_portal' || blockAfter === 'nether_portal'
          || aboveAfter === 'fire' || blockAfter === 'fire') item = 'ignition_item';
      }
      if (item === 'water_bucket' || item === 'lava_bucket') {
        const type = item === 'water_bucket' ? 'water' : 'lava';
        const consumed = (used[item] || 0) > 0;
        const observed = fluidObservation(result, above, target, type);
        if (!consumed && !observed.matches && observed.name !== 'obsidian') {
          recordDiagnostic('bucket_action_unconfirmed', { item, target, used, above: result?.above || null });
          return;
        }
        const action = {
          type,
          clickedPos: target,
          fluidPos: observed.pos || above,
          atMs,
          used,
          observed: observed.name,
          confirmed: consumed || observed.matches || observed.name === 'obsidian',
          before: result?.before || null,
          after: result?.after || null,
          above: result?.above || null,
          sourceState: type === 'lava' ? lavaBucketSource : null,
        };
        castActions.push(action);
        if (type === 'lava') lavaBucketSource = null;
      } else if (item === 'bucket') {
        const before = blockName(result?.before) || shortName(result?.block);
        if ((used.bucket || 0) > 0 && before === 'lava') {
          const controlled = lavaSource ? withinBounds(target, lavaSource, 1) : null;
          lavaPickups.push({ atMs, pos: target, controlled, source: 'server_world_readback' });
          if (controlled === false) addViolation('external_lava_source', { pos: target, atMs });
          if (controlled === true) lavaBucketSource = 'controlled';
          else if (controlled === null) lavaBucketSource = 'unknown';
          else lavaBucketSource = 'external';
        }
      } else if (item === 'flint_and_steel' || item === 'fire_charge' || item === 'ignition_item') {
        const afterAbove = blockName(result?.above?.after);
        const afterBlock = blockName(result?.after);
        const confirmed = afterAbove === 'nether_portal' || afterBlock === 'nether_portal'
          || (result?.changed === true && (afterAbove === 'fire' || afterBlock === 'fire'));
        ignitionActions.push({
          item,
          clickedPos: target,
          abovePos: above,
          atMs,
          changed: result?.changed === true,
          afterAbove: result?.above?.after || null,
          afterBlock: result?.after || null,
          confirmed,
        });
        if (!confirmed) recordDiagnostic('ignition_not_confirmed_on_response', { item, target, afterAbove, afterBlock });
      }
      return;
    }
    if (route === 'place') {
      const placed = shortName(result?.placed);
      if (placed === 'obsidian') addViolation('obsidian_placed', { pos: bodyPosition(body), atMs });
      return;
    }
    if (route === 'dig') {
      const dug = shortName(result?.dug);
      const tool = shortName(result?.tool);
      if (dug === 'obsidian') addViolation('obsidian_dug', { pos: bodyPosition(body), atMs });
      if (tool === 'diamond_pickaxe' || tool === 'netherite_pickaxe') addViolation('forbidden_pickaxe', { tool, atMs });
      if ((countMap(result?.gained).obsidian || 0) > 0) addViolation('obsidian_gained', { atMs });
      return;
    }
    if (route === 'craft' && shortName(result?.crafted) === 'obsidian') {
      addViolation('obsidian_crafted', { atMs });
      return;
    }
    if (route === 'window/act') {
      const taken = takenItems(result);
      if (taken.obsidian) addViolation('obsidian_container_take', { atMs });
      if (taken.lava_bucket) {
        lavaBucketSource = 'external';
        addViolation('external_lava_bucket', { atMs });
      }
    }
  };

  const frameChecks = async (candidate, { signal } = {}) => {
    const baselineProof = await readBaselineCells(candidate.frameCells, { signal });
    const baselineNames = baselineProof.cells.map(cell => cell.name);
    const baselineScanCovered = baseline?.scanAvailable === true
      && candidate.frameCells.every(cell => distance(cell.pos, baseline.center) <= baseline.radius + 0.5);
    const baselineCovered = baselineProof.complete && baselineProof.trusted;
    const baselineClean = baselineProof.complete
      && baselineNames.every(name => name !== 'obsidian' && name !== 'nether_portal');
    const noInitialPortal = baselineProof.complete && baselineNames.every(name => name !== 'nether_portal')
      && baseline?.scanAvailable === true && baseline.portals.length === 0;
    const externalObsidian = violations.filter(entry => ['obsidian_in_inventory', 'obsidian_pickup', 'obsidian_container_take',
      'obsidian_dug', 'obsidian_gained', 'obsidian_crafted', 'obsidian_placed', 'external_lava_bucket', 'external_lava_source',
      'initial_lava_bucket']
      .includes(entry.kind));
    const forbiddenTool = violations.filter(entry => entry.kind === 'forbidden_pickaxe');
    const waterActions = castActions.filter(action => action.confirmed && action.type === 'water'
      && distance(action.fluidPos, candidate.center) <= config.castActionRadius);
    const lavaActions = castActions.filter(action => action.confirmed && action.type === 'lava'
      && distance(action.fluidPos, candidate.center) <= config.castActionRadius);
    const controlledLava = !!lavaSource && lavaActions.length > 0
      && lavaActions.every(action => action.sourceState === 'controlled');
    const converted = candidate.frameCells.every(cell => {
      const waterDistance = minDistance(cell.pos, waterActions.map(action => action.fluidPos));
      const lavaDistance = minDistance(cell.pos, lavaActions.map(action => action.fluidPos));
      return waterDistance <= config.conversionRadius && lavaDistance <= config.conversionRadius;
    });
    const fluidEvidence = waterActions.some(action => ['water', 'obsidian'].includes(action.observed))
      && lavaActions.some(action => ['lava', 'obsidian'].includes(action.observed));
    const waterLavaContact = waterActions.some(water => lavaActions.some(lava =>
      distance(water.fluidPos, lava.fluidPos) <= config.conversionRadius));
    const checks = {
      baselineCovered,
      baselineScanCovered,
      baselineClean,
      noInitialPortal,
      noExternalObsidian: externalObsidian.length === 0,
      noForbiddenTool: forbiddenTool.length === 0
        && (lastCounts.diamond_pickaxe || 0) === 0 && (lastCounts.netherite_pickaxe || 0) === 0,
      noForeignPortal: foreignPortals.size === 0,
      noAmbiguousPortal: !ambiguous,
      observerNotBlocked: !blockedReason,
      waterCast: waterActions.length > 0,
      lavaCast: lavaActions.length > 0,
      controlledLavaSource: controlledLava,
      convertedCells: converted,
      fluidEvidence,
      waterLavaContact,
      frameComplete: !!candidate.complete,
      materialObsidian: candidate.material === 'obsidian',
    };
    const reasons = Object.entries(checks).filter(([, value]) => value !== true).map(([name]) => name);
    return {
      checks,
      reasons,
      castFromRun: reasons.length === 0,
      waterActions,
      lavaActions,
      externalObsidian,
      forbiddenTool,
      baselineProof,
    };
  };

  const verifyCandidate = async (candidate, { signal }) => {
    const budget = config.maxReadsPerSample;
    const interior = await readCells(candidate.interiorCells, { signal, budget, probe: 'interior' });
    if (interior.deferred) return { deferred: true };
    const frameRead = await readCells(candidate.frameCells, { signal, budget, probe: 'frame' });
    if (frameRead.deferred) return { deferred: true };
    const corners = config.requireCorners
      ? await readCells(candidate.corners, { signal, budget, probe: 'frame' })
      : { deferred: false, results: [] };
    if (corners.deferred) return { deferred: true };
    const interiorNames = interior.results.map(cell => cell.name);
    const frameNames = frameRead.results.map(cell => cell.name);
    const material = frameNames.every(name => name === 'obsidian') ? 'obsidian' : 'mixed';
    const interiorUsable = interiorNames.every(name => ['air', 'cave_air', 'nether_portal'].includes(name));
    const portalCells = interiorNames.filter(name => name === 'nether_portal').length;
    const complete = material === 'obsidian' && interiorUsable;
    const cornersComplete = corners.results.length === 0
      ? null
      : corners.results.every(cell => cell.name === 'obsidian');
    return {
      deferred: false,
      ...candidate,
      interiorCells: interior.results,
      frameCells: frameRead.results,
      corners: corners.results,
      material,
      complete,
      interiorUsable,
      portalCells,
      ignitedNow: portalCells === 6,
      cornersComplete,
    };
  };

  const emitCandidate = candidate => {
    if (blockedReason) {
      recordDiagnostic('success_event_suppressed', { reason: blockedReason, frameKey: candidate.key });
      return;
    }
    if (candidate.complete && candidate.castFromRun) {
      const baselineByName = new Map((candidate.baselineProof?.cells || []).map(cell => [posKey(cell.pos), cell]));
      const frameEvent = emitEvent('portal_frame', {
        complete: true,
        material: 'obsidian',
        castFromRun: true,
        dimension: OVERWORLD,
        pos: candidate.center,
        axis: candidate.widthAxis,
        normalAxis: candidate.normalAxis,
        interior: {
          min: candidate.interiorMin,
          max: candidate.interiorMax,
          cells: candidate.interiorCells.map(cell => cell.pos),
        },
        frameCells: candidate.frameCells.map(cell => ({
          pos: cell.pos,
          name: cell.name,
          baseline: baselineByName.get(posKey(cell.pos))?.name || 'unknown',
          baselineSource: baselineByName.get(posKey(cell.pos))?.source || null,
        })),
        corners: {
          complete: candidate.cornersComplete,
          cells: candidate.corners.map(cell => ({ pos: cell.pos, name: cell.name })),
        },
        castActions: [...candidate.waterActions, ...candidate.lavaActions].map(publicCastAction),
        baseline: {
          atMs: baseline?.capturedAtMs,
          coverage: candidate.checks.baselineCovered ? 'per_cell_snapshot' : 'unverified',
          scanCoverage: baseline?.coverage,
          source: candidate.baselineProof?.source || null,
          digest: candidate.baselineProof?.digest || null,
          obsidian: baseline?.obsidian.length || 0,
          portals: baseline?.portals.length || 0,
        },
        checks: candidate.checks,
        count: 1,
      }, `portal_frame:${candidate.key}`);
      if (frameEvent) frameEventEmitted = true;
      const ignition = ignitionActions.find(action => action.confirmed
        && (distance(action.abovePos, candidate.center) <= config.castActionRadius
          || distance(action.clickedPos, candidate.center) <= config.castActionRadius));
      const ignitionSignal = advancementSignals.has('ignite_portal');
      if (candidate.ignitedNow && (ignition || ignitionSignal)) {
        ignited = { candidate: candidate.key, ignition: ignition || null, ignitionSignal, atMs: timeMs() };
        const ignitionEvent = emitEvent('portal_ignited', {
          dimension: OVERWORLD,
          pos: candidate.interiorMin,
          frameKey: candidate.key,
          axis: candidate.widthAxis,
          portalBlocks: candidate.interiorCells.map(cell => cell.pos),
          ignition: ignition ? publicIgnition(ignition) : null,
          ignitionSignal: ignitionSignal ? 'server_advancement' : null,
          ignitionEvidence: ignition ? 'interact_response' : ignitionSignal ? 'server_advancement' : null,
          checks: {
            frameComplete: true,
            castFromRun: true,
            portalCells: candidate.portalCells,
            ignition: true,
          },
          count: 1,
        }, `portal_ignited:${candidate.key}`);
        if (ignitionEvent) ignitedEventEmitted = true;
      }
      return;
    }
    if (candidate.complete || candidate.portalCells > 0) {
      recordDiagnostic('portal_frame_unverified', {
        pos: candidate.center,
        complete: candidate.complete,
        material: candidate.material,
        castFromRun: false,
        reasons: candidate.reasons,
        checks: candidate.checks,
      });
    }
  };

  const adoptPortalBlocks = async (portalBlocks, { signal }) => {
    const clusters = clusterBlocks(portalBlocks).slice(0, config.maxCandidates);
    const verified = [];
    for (const cluster of clusters) {
      const candidate = frameFromPortalCluster(cluster);
      if (!candidate) {
        recordDiagnostic('portal_cluster_not_2x3', { size: cluster.length });
        continue;
      }
      if (bounds && !candidate.frameCells.every(cell => withinBounds(cell.pos, bounds, 0))) {
        recordDiagnostic('portal_outside_bounds', { pos: candidate.center });
        continue;
      }
      const key = `portal:${candidate.key}`;
      const existing = candidateFrames.get(key);
      if (existing && existing.verifiedAtMs && timeMs() - existing.verifiedAtMs < config.verifyIntervalMs) {
        if (existing.castFromRun) verified.push(existing);
        continue;
      }
      const checked = await verifyCandidate(candidate, { signal });
      if (checked.deferred) continue;
      const evaluation = await frameChecks(checked, { signal });
      const evaluated = {
        ...checked,
        ...evaluation,
        castFromRun: evaluation.castFromRun,
        verifiedAtMs: timeMs(),
        portalBlocks: cluster.map(block => block.pos),
      };
      candidateFrames.set(key, evaluated);
      if (evaluated.complete && evaluated.castFromRun) verified.push(evaluated);
      else if (evaluated.complete) {
        if (frame && key !== `portal:${frame.key}`) foreignPortals.add(key);
        recordDiagnostic('portal_frame_unverified', {
          pos: evaluated.center,
          complete: evaluated.complete,
          material: evaluated.material,
          reasons: evaluated.reasons,
        });
      }
    }
    if (verified.length > 1) {
      ambiguous = true;
      recordDiagnostic('ambiguous_cast_portal', { frames: verified.map(entry => entry.key) });
      return;
    }
    if (verified.length === 1) {
      const candidate = verified[0];
      if (frame && frame.key !== candidate.key) {
        ambiguous = true;
        foreignPortals.add(`portal:${candidate.key}`);
        recordDiagnostic('second_cast_portal_detected', { existing: frame.key, second: candidate.key });
        return;
      }
      ambiguous = false;
      frame = candidate;
      emitCandidate(frame);
    }
  };

  const probeCandidates = async ({ signal }) => {
    const points = [];
    for (const action of ignitionActions) {
      points.push(action.abovePos);
      points.push(action.clickedPos);
    }
    for (const action of castActions.filter(entry => entry.confirmed)) points.push(action.fluidPos);
    const unique = [];
    const seen = new Set();
    for (const point of points) {
      const key = posKey(point);
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(point);
    }
    const candidates = new Map();
    for (const point of unique) {
      for (const widthAxis of ['x', 'z']) {
        const u = widthAxis === 'x' ? point[0] : point[2];
        for (const uMin of [u, u - 1]) {
          for (const yMin of [point[1], point[1] + 1]) {
            const bottom = widthAxis === 'x' ? [uMin, yMin, point[2]] : [point[0], yMin, uMin];
            const candidate = frameFromInteriorBottom(bottom, widthAxis);
            if (bounds && !candidate.frameCells.every(cell => withinBounds(cell.pos, bounds, 0))) continue;
            candidates.set(candidate.key, candidate);
          }
        }
      }
    }
    let attempts = 0;
    for (const [key, candidate] of candidates) {
      if (attempts >= config.maxCandidates) break;
      const lastAttempt = candidateAttempts.get(key) ?? -Infinity;
      if (timeMs() - lastAttempt < config.probeIntervalMs) continue;
      candidateAttempts.set(key, timeMs());
      attempts++;
      const interior = await readCells(candidate.interiorCells, { signal, budget: config.maxReadsPerSample, probe: 'interior' });
      if (interior.deferred) break;
      if (!interior.results.every(cell => ['air', 'cave_air', 'nether_portal', 'fire'].includes(cell.name))) continue;
      const checked = await verifyCandidate(candidate, { signal });
      if (checked.deferred) break;
      if (!checked.complete) continue;
      const evaluation = await frameChecks(checked, { signal });
      const evaluated = { ...checked, ...evaluation, castFromRun: evaluation.castFromRun, verifiedAtMs: timeMs() };
      candidateFrames.set(`candidate:${key}`, evaluated);
      if (!frame && evaluated.castFromRun) {
        frame = evaluated;
        emitCandidate(evaluated);
      } else if (!frame && evaluated.complete) {
        recordDiagnostic('portal_frame_unverified', {
          pos: evaluated.center,
          complete: evaluated.complete,
          material: evaluated.material,
          reasons: evaluated.reasons,
        });
      }
    }
  };

  const sampleEntry = async ({ state, signal }) => {
    if (!frame) {
      recordDiagnostic('entered_nether_without_cast_portal', { pos: state?.position });
      return;
    }
    if (!frame.castFromRun || !frameEventEmitted) {
      recordDiagnostic('entered_nether_before_frame_evidence', {
        frameKey: frame.key,
        castFromRun: frame.castFromRun,
        frameEventEmitted,
      });
      return;
    }
    if (ambiguous || foreignPortals.size > 0) {
      recordDiagnostic('entry_portal_ambiguous_or_foreign', {
        frameKey: frame.key,
        ambiguous,
        foreignPortals: [...foreignPortals],
      });
      return;
    }
    const checked = await verifyCandidate(frame, { signal });
    if (checked.deferred) return;
    if (!checked.complete || checked.portalCells !== 6) {
      recordDiagnostic('portal_not_usable_at_entry', {
        frameKey: frame.key,
        complete: checked.complete,
        portalCells: checked.portalCells,
      });
      return;
    }
    const evaluation = await frameChecks({ ...frame, ...checked }, { signal });
    if (!evaluation.castFromRun) {
      recordDiagnostic('entry_frame_source_lost', { frameKey: frame.key, reasons: evaluation.reasons });
      return;
    }
    frame = { ...frame, ...checked, ...evaluation, castFromRun: evaluation.castFromRun };
    emitCandidate(frame);
    if (!ignitedEventEmitted) {
      recordDiagnostic('portal_ignition_unverified_at_entry', { frameKey: frame.key });
      return;
    }
    const portalStillExists = checked.complete && checked.portalCells === 6;
    const entry = posOf(state?.position);
    const linkedNether = [Math.floor(frame.center[0] / 8), frame.center[1], Math.floor(frame.center[2] / 8)];
    const margin = config.entryPlaneMargin;
    const insideInterior = !!lastOverworldPosition && (frame.widthAxis === 'x'
      ? lastOverworldPosition[0] >= frame.interiorMin[0] && lastOverworldPosition[0] <= frame.interiorMax[0] + 1
        && Math.abs(lastOverworldPosition[2] - (frame.interiorMin[2] + 0.5)) <= margin
        && lastOverworldPosition[1] >= frame.interiorMin[1] - 1 && lastOverworldPosition[1] <= frame.interiorMax[1] + 1
      : lastOverworldPosition[2] >= frame.interiorMin[2] && lastOverworldPosition[2] <= frame.interiorMax[2] + 1
        && Math.abs(lastOverworldPosition[0] - (frame.interiorMin[0] + 0.5)) <= margin
        && lastOverworldPosition[1] >= frame.interiorMin[1] - 1 && lastOverworldPosition[1] <= frame.interiorMax[1] + 1);
    const entryPlaneDistance = lastOverworldPosition ? distance(lastOverworldPosition, frame.center) : Infinity;
    const entryNearPortal = !!lastOverworldPosition
      && (insideInterior || entryPlaneDistance <= config.entryRadius);
    const entryInLanding = netherLanding ? withinLanding(entry, netherLanding, 1, 11) : null;
    const entryDistanceToLinked = entry ? horizontalDistance(entry, linkedNether) : Infinity;
    const entryLinked = (netherLanding ? entryInLanding === true : true)
      && entryDistanceToLinked <= config.netherLinkRadius;
    const linked = entryNearPortal && portalStillExists && entryLinked;
    if (!linked) {
      recordDiagnostic('dimension_change_unlinked', {
        lastOverworldPosition,
        entry,
        portal: frame.center,
        portalStillExists,
        entryNearPortal,
        insideInterior,
        entryPlaneDistance,
        entryInLanding,
        entryDistanceToLinked,
        entryLinked,
      });
      return;
    }
    dimensionChange = {
      atMs: timeMs(),
      frameKey: frame.key,
      entry,
      lastOverworldPosition,
      portalStillExists,
      insideInterior,
      entryPlaneDistance,
      entryInLanding,
      entryDistanceToLinked,
      entryLinked,
    };
    const dimensionEvent = emitEvent('dimension_changed', {
      from: OVERWORLD,
      to: NETHER,
      pos: entry,
      portalKey: frame.key,
      portalPos: frame.center,
      linkedNether,
      lastOverworldPosition,
      entryNearPortal,
      insideInterior,
      entryPlaneDistance,
      entryInLanding,
      entryDistanceToLinked,
      entryLinked,
      portalStillExists,
      ignitionAtMs: ignited?.atMs ?? null,
      checks: {
        entryNearPortal,
        portalStillExists,
        insideInterior,
        entryLinked,
        noForeignPortal: foreignPortals.size === 0,
        noAmbiguousPortal: !ambiguous,
      },
      count: 1,
    }, `dimension_changed:${frame.key}`);
    if (dimensionEvent) dimensionEventEmitted = true;
  };

  const observe = async ({ state, signal, force = false } = {}) => {
    if (!initialized) await initialize({ state, signal });
    if (!state) return summary();
    lastState = state;
    const stateDimension = normalizeDimension(state.dimension);
    if (stateDimension) currentDimension = stateDimension;
    if (state.position && stateDimension === OVERWORLD) lastOverworldPosition = posOf(state.position);
    lastCounts = { ...(state.counts || {}) };
    checkInventory(state);
    processStateEvidence(state);
    const now = timeMs();
    const due = force || now - lastSampleAt >= config.sampleIntervalMs;
    if (!due) return summary();
    lastSampleAt = now;
    stats.samples++;
    readCache = new Map();
    readsThisSample = 0;
    try {
      if (stateDimension === NETHER) {
        await sampleEntry({ state, signal });
      } else if (stateDimension === OVERWORLD) {
        if (force || now - lastScanAt >= config.scanIntervalMs) {
          lastScanAt = now;
          const blocks = await findBlocks(['nether_portal', 'water', 'lava'], {
            radius: config.scanRadius,
            limit: config.scanLimit,
            signal,
          });
          if (blocks) {
            const portals = blocks.filter(block => block.name === 'nether_portal');
            const water = blocks.filter(block => block.name === 'water' || block.name === 'flowing_water');
            if (water.length) {
              for (const block of water) {
                if (bounds && !withinBounds(block.pos, bounds, 2)) continue;
                fluidWitness.water.push({ pos: block.pos, atMs: now, source: 'server_world_readback' });
              }
            }
            if (portals.length) await adoptPortalBlocks(portals, { signal });
          }
        }
        if (frame && timeMs() - lastFrameCheckAt >= config.verifyIntervalMs) {
          lastFrameCheckAt = timeMs();
          const checked = await verifyCandidate(frame, { signal });
          if (!checked.deferred) {
            const evaluation = await frameChecks({ ...frame, ...checked }, { signal });
            frame = { ...frame, ...checked, ...evaluation, castFromRun: evaluation.castFromRun };
            if (frame.complete && frame.castFromRun) emitCandidate(frame);
          }
        }
        if (!frame && timeMs() - lastProbeAt >= config.probeIntervalMs) {
          lastProbeAt = timeMs();
          await probeCandidates({ signal });
        }
      }
    } catch (error) {
      recordDiagnostic('observer_sample_failed', { code: error?.code || error?.message || 'sample_failed' });
    }
    return summary();
  };

  const finalize = async ({ state, signal } = {}) => {
    if (!initialized) await initialize({ state, signal });
    if (state) await observe({ state, signal, force: true });
    const reasons = [];
    if (!baseline?.scanAvailable) reasons.push('baseline_scan_unavailable');
    if (!baseline?.perCellSource) reasons.push('baseline_cells_unverified');
    if (baseline?.portals?.length) reasons.push('initial_portal_present');
    if (!frame) reasons.push('portal_frame_not_read');
    else {
      if (!frame.complete) reasons.push('frame_incomplete');
      if (!frame.castFromRun) reasons.push('cast_source_unverified');
    }
    if (!frameEventEmitted) reasons.push('portal_frame_event_not_emitted');
    if (!ignited) reasons.push('ignition_unverified');
    if (!ignitedEventEmitted) reasons.push('portal_ignited_event_not_emitted');
    if (!dimensionChange) reasons.push('dimension_change_unbound');
    if (!dimensionEventEmitted) reasons.push('dimension_changed_event_not_emitted');
    if (lastState?.dimension !== NETHER) reasons.push('final_dimension_not_nether');
    if (ambiguous) reasons.push('ambiguous_cast_portal');
    if (foreignPortals.size > 0) reasons.push('foreign_portal_present');
    if (blockedReason) reasons.push(blockedReason);
    return {
      ok: reasons.length === 0,
      reasons: [...new Set(reasons)],
      frame: frame ? { key: frame.key, center: frame.center, complete: frame.complete, castFromRun: frame.castFromRun } : null,
      ignited: !!ignited,
      dimensionChanged: !!dimensionChange,
      baselineCoverage: baseline?.coverage || null,
      baselinePerCellSource: baseline?.perCellSource || null,
      foreignPortals: [...foreignPortals],
      events: [...emitted],
    };
  };

  const summary = () => ({
    taskId: '09_cast_portal',
    initialized,
    baseline: baseline ? {
      capturedAtMs: baseline.capturedAtMs,
      coverage: baseline.coverage,
      scanAvailable: baseline.scanAvailable,
      perCellSource: baseline.perCellSource,
      obsidian: baseline.obsidian.length,
      portals: baseline.portals.length,
      center: baseline.center,
      radius: baseline.radius,
    } : null,
    frame: frame ? {
      key: frame.key,
      center: frame.center,
      material: frame.material,
      complete: frame.complete,
      castFromRun: frame.castFromRun,
      checks: frame.checks,
      reasons: frame.reasons,
      baselineProof: frame.baselineProof ? {
        source: frame.baselineProof.source,
        digest: frame.baselineProof.digest,
        complete: frame.baselineProof.complete,
        missing: frame.baselineProof.missing,
      } : null,
    } : null,
    ignited: ignited ? { ...ignited } : null,
    dimensionChange: dimensionChange ? { ...dimensionChange } : null,
    castActions: castActions.map(publicCastAction),
    lavaPickups: lavaPickups.map(entry => ({ ...entry })),
    fluidWitness: { water: fluidWitness.water.slice(-32) },
    foreignPortals: [...foreignPortals],
    violations: [...violations],
    diagnostics: [...diagnostics],
    stats: { ...stats },
  });

  return {
    taskId: '09_cast_portal',
    initialize,
    noteReceipt,
    observe,
    finalize,
    summary,
    setBudget(value) {
      if (Number.isFinite(Number(value)) && Number(value) > 0) budgetMs = Number(value);
    },
    get evidence() { return [...emitted]; },
    get diagnostics() { return [...diagnostics]; },
    get site() { return { origin, bounds, dimension, lavaSource, netherLanding }; },
  };
}

export function createBlazeObserver(options = {}) {
  const config = {
    ...DEFAULT_CONFIG,
    ...(options.config || {}),
    probeOrders: { ...DEFAULT_CONFIG.probeOrders, ...(options.config?.probeOrders || {}) },
  };
  const runId = options.runId;
  if (typeof runId !== 'string' || !runId) throw failed('run_id_required');
  const player = options.player || 'Skill_Agent';
  const elapsed = typeof options.elapsed === 'function' ? options.elapsed : () => 0;
  let budgetMs = Number.isFinite(Number(options.budgetMs)) ? Number(options.budgetMs) : Infinity;
  const source = options.fortress || options.site || {};
  const manifest = options.manifest || source.manifest || source;
  const manifestCheck = validateFortressManifest(manifest);
  const origin = posOf(source.origin || manifest.origin) || posOf(options.origin) || [0, 0, 0];
  const bounds = source.bounds || manifest.bounds || options.bounds || null;
  const command = options.command;
  const call = options.call;
  const readBlock = options.readBlock;
  const sink = typeof options.evidence === 'function' ? options.evidence
    : Array.isArray(options.evidence) ? event => options.evidence.push(event)
      : typeof options.emit === 'function' ? options.emit
        : () => {};

  const diagnostics = [];
  const emitted = [];
  const emittedKeys = new Set();
  const processedEvidence = new Set();
  const advancementSignals = new Set();
  const killSignals = [];
  const blazes = new Map();
  const rodItems = new Map();
  const goneRodItems = [];
  const kills = new Map();
  const pendingRanged = new Map();
  const pendingMeleePickups = [];
  const provenPickups = [];
  const stats = { samples: 0, reads: 0, commands: 0, getEntities: 0, apiCalls: 0 };
  let initialized = false;
  let setupIssues = [];
  let lastState = null;
  let lastCounts = {};
  let pendingRodDelta = 0;
  let lastKillAtMs = -Infinity;
  let lastEntityScanAt = -Infinity;
  let fortressVisited = null;
  let blocked = false;
  let fortressVisitedEmitted = false;

  const timeMs = () => {
    const value = Number(elapsed());
    return Number.isFinite(value) && value >= 0 ? value : 0;
  };

  const recordDiagnostic = (type, detail = {}) => {
    diagnostics.push({ type, atMs: timeMs(), ...detail });
    if (diagnostics.length > 240) diagnostics.shift();
  };

  const emitEvent = (kind, fields = {}, key = null) => {
    const atMs = Number.isFinite(Number(fields.atMs)) ? Number(fields.atMs) : timeMs();
    if (atMs > budgetMs) {
      recordDiagnostic('late_evidence_dropped', { kind, atMs, budgetMs });
      return null;
    }
    const { atMs: ignoredAt, runId: ignoredRun, kind: ignoredKind, source: eventSource, ...rest } = fields;
    const eventKey = key || `${kind}|${fields.dropId || ''}|${fields.pos ? posKey(fields.pos) : ''}`;
    if (emittedKeys.has(eventKey)) return null;
    emittedKeys.add(eventKey);
    const event = { ...rest, runId, atMs, kind, source: eventSource || 'server_world_readback', producer: 'portal-observer' };
    emitted.push(event);
    try {
      sink(event);
    } catch (error) {
      recordDiagnostic('evidence_sink_error', { message: error?.message || 'sink_failed' });
    }
    return event;
  };

  const callApi = async (route, body, signal) => {
    if (typeof call !== 'function') return null;
    stats.apiCalls++;
    try {
      return await call(route, body, { signal, timeoutMs: config.apiTimeoutMs });
    } catch (error) {
      recordDiagnostic('api_call_failed', { route, code: error?.code || error?.message || 'api_error' });
      return null;
    }
  };

  const getEntities = async (types, { radius, signal }) => {
    if (typeof call !== 'function') return null;
    stats.getEntities++;
    const result = await callApi('get_entities', { types, radius }, signal);
    return Array.isArray(result?.entities) ? result.entities : null;
  };

  const queryAdvancement = async (advancement, signal) => {
    if (typeof command !== 'function') return false;
    stats.commands++;
    try {
      const response = await command(`execute if entity @a[name=${player},advancements={${advancement}=true}]`, signal);
      return TEST_PASSED.test(response);
    } catch (error) {
      recordDiagnostic('advancement_query_failed', { advancement, code: error?.code || error?.message });
      return false;
    }
  };

  const locateFortress = async (position, signal) => {
    if (typeof command !== 'function' || !position) return null;
    stats.commands++;
    try {
      const response = await command(`execute in ${NETHER} positioned ${position.join(' ')} run locate structure minecraft:fortress`, signal);
      if (COMMAND_REJECT.test(response)) return null;
      const bracket = String(response).match(/\[(-?\d+),\s*(?:~|-?\d+),\s*(-?\d+)\]/);
      const paren = String(response).match(/\((-?\d+),\s*(?:~|-?\d+),\s*(-?\d+)\)/);
      const match = bracket || paren;
      if (!match) return null;
      return { pos: [Number(match[1]), position[1], Number(match[2])], raw: String(response).slice(0, 200), source: 'server_world_readback' };
    } catch (error) {
      recordDiagnostic('locate_fortress_failed', { code: error?.code || error?.message });
      return null;
    }
  };

  const probeBlazes = async ({ signal }) => {
    const entities = await getEntities(['blaze'], { radius: config.blazeScanRadius, signal });
    if (!entities) return null;
    const result = [];
    for (const entity of entities) {
      const pos = posOf(entity.pos);
      if (!pos) continue;
      if (shortName(entity.name) !== 'blaze' && shortName(entity.type) !== 'blaze') continue;
      result.push({ id: String(entity.id), pos, health: finiteNumber(entity.health), name: 'blaze' });
    }
    return result;
  };

  const probeRodItems = async ({ signal }) => {
    const entities = await getEntities(['item'], { radius: config.itemScanRadius, signal });
    if (!entities) return null;
    const result = [];
    for (const entity of entities) {
      const match = typeof entity.item === 'string' ? entity.item.match(/^(?:minecraft:)?([a-z0-9_]+)x(\d+)$/) : null;
      if (!match || match[1] !== 'blaze_rod') continue;
      const pos = posOf(entity.pos);
      if (!pos) continue;
      result.push({ id: String(entity.id), pos, count: Number(match[2]) || 1, name: 'blaze_rod' });
    }
    return result;
  };

  const inFortress = pos => !!bounds && withinBounds(pos, bounds, 0);

  const recordKill = ({ entityId, pos, atMs, method, evidence, positionSource = 'server_world_readback' }) => {
    const id = String(entityId);
    const killId = `${id}:${Math.round(atMs)}`;
    if (kills.has(killId)) return null;
    const kill = {
      id: killId,
      entityId: id,
      pos,
      atMs,
      method,
      evidence,
      positionSource,
      inFortress: inFortress(pos),
      pairedDrop: null,
    };
    kills.set(killId, kill);
    lastKillAtMs = Math.max(lastKillAtMs, atMs);
    if (kill.inFortress) {
      emitEvent('target_killed', {
        entity: 'blaze',
        target: 'blaze',
        pos,
        method,
        evidence,
        positionSource,
        count: 1,
      }, `kill:${killId}`);
    } else {
      recordDiagnostic('blaze_kill_outside_fortress', { entityId: id, pos, method });
    }
    return kill;
  };

  const flushMeleeInventoryPickups = () => {
    if (!fortressVisited) return;
    for (let index = 0; index < pendingMeleePickups.length;) {
      const entry = pendingMeleePickups[index];
      const eventAtMs = Math.max(entry.atMs, fortressVisited?.atMs || 0);
      const event = emitEvent('pickup', {
        item: 'blaze_rod',
        count: entry.count,
        pos: entry.kill.pos,
        playerPos: entry.playerPos,
        dropProvenance: true,
        dropId: `attack:${entry.killId}`,
        killId: entry.killId,
        itemEntityId: null,
        killPos: entry.kill.pos,
        countSource: entry.countSource,
        pickupEvidence: entry.evidence,
        atMs: eventAtMs,
        observedAtMs: entry.atMs,
      }, `pickup:attack:${entry.killId}`);
      if (event) {
        provenPickups.push({
          dropId: event.dropId,
          killId: entry.killId,
          count: entry.count,
          atMs: event.atMs,
          countSource: entry.countSource,
        });
      }
      pendingMeleePickups.splice(index, 1);
    }
  };

  const queueMeleeInventoryPickup = (kill, result, atMs) => {
    if (!kill || !kill.inFortress) return;
    const after = Number(result?.inventory?.blaze_rod);
    if (!Number.isFinite(after)) return;
    const before = Number(lastCounts.blaze_rod) || 0;
    const delta = after - before;
    lastCounts = { ...lastCounts, blaze_rod: after };
    if (delta <= 0) return;
    // A single melee response can auto-collect nearby drops. Keep the fallback
    // conservative: attribute at most a Looting-sized stack to one verified kill.
    if (delta > 4) {
      recordDiagnostic('melee_inventory_delta_out_of_range', { killId: kill.id, before, after, delta });
      return;
    }
    kill.accountedByInventoryDelta = true;
    pendingRodDelta = Math.max(0, pendingRodDelta - delta);
    pendingMeleePickups.push({
      killId: kill.id,
      kill,
      count: delta,
      atMs,
      playerPos: posOf(lastState?.position),
      countSource: 'server_inventory_delta',
      evidence: 'attack_response_inventory_delta',
    });
    flushMeleeInventoryPickups();
  };

  const consumeKillSignal = (pending, atMs) => {
    const index = killSignals.findIndex(signal => {
      if (pending?.entityId && signal.entityId && String(signal.entityId) !== String(pending.entityId)) return false;
      const signalAt = Number(signal.atMs);
      if (pending && Number.isFinite(signalAt) && signalAt < pending.atMs - 1000) return false;
      return !Number.isFinite(signalAt) || signalAt <= atMs;
    });
    if (index < 0) return null;
    return killSignals.splice(index, 1)[0];
  };

  const processStateEvidence = state => {
    for (const event of state?.evidence || []) {
      if (event?.runId && event.runId !== runId) continue;
      if (event?.producer === 'portal-observer') continue;
      const key = `${event?.kind}|${event?.item || ''}|${event?.entity || ''}|${event?.advancement || ''}|${event?.atMs || ''}|${event?.pos ? posKey(event.pos) : ''}`;
      if (processedEvidence.has(key)) continue;
      processedEvidence.add(key);
      if (event?.kind === 'advancement' && typeof event.advancement === 'string') {
        if (/find_fortress/.test(event.advancement)) advancementSignals.add('find_fortress');
        if (/blaze_killed/.test(event.advancement)) {
          killSignals.push({ atMs: event.atMs, source: 'server_advancement', advancement: event.advancement, entityId: event.entityId || null });
          if (killSignals.length > 64) killSignals.shift();
        }
        if (/obtain_blaze_rod/.test(event.advancement)) {
          recordDiagnostic('blaze_rod_advancement_is_not_count_evidence', { advancement: event.advancement });
        }
      }
      // live.js turns the benchmark find_fortress advancement into this signal kind.
      if (event?.kind === 'fortress_visited' && event.source === 'server_advancement') {
        advancementSignals.add('find_fortress');
      }
      if (event?.kind === 'target_killed' && (shortName(event.entity) === 'blaze' || shortName(event.target) === 'blaze')) {
        killSignals.push({
          atMs: event.atMs,
          source: event.source || 'server_world_readback',
          entityId: event.entityId || null,
        });
        if (killSignals.length > 64) killSignals.shift();
      }
      if (event?.kind === 'pickup' && shortName(event.item) === 'blaze_rod') {
        recordDiagnostic('gateway_pickup_without_drop_provenance', { atMs: event.atMs, count: event.count });
      }
    }
  };

  const initialize = async ({ state, signal } = {}) => {
    if (initialized) return { ok: !blocked, reasons: setupIssues, manifest: manifestCheck };
    lastState = state || null;
    lastCounts = { ...(state?.counts || {}) };
    setupIssues = [];
    if (!manifestCheck.ok) setupIssues.push(...manifestCheck.reasons);
    if (!bounds) setupIssues.push('fortress_bounds_missing');
    if (typeof call !== 'function') setupIssues.push('entity_reader_missing');
    if (typeof state?.templateHash === 'string' && typeof manifest.templateHash === 'string'
      && state.templateHash.toLowerCase() !== manifest.templateHash.toLowerCase()) {
      setupIssues.push('fortress_template_hash_mismatch');
    }
    if (source.bounds && manifest.bounds) {
      const sourceMin = posOf(source.bounds.min);
      const sourceMax = posOf(source.bounds.max);
      const manifestMin = posOf(manifest.bounds.min);
      const manifestMax = posOf(manifest.bounds.max);
      if (!sourceMin || !sourceMax || !manifestMin || !manifestMax
        || sourceMin.some((value, index) => value !== manifestMin[index])
        || sourceMax.some((value, index) => value !== manifestMax[index])) {
        setupIssues.push('fortress_bounds_override_mismatch');
      }
    }
    if (!manifest.safeLanding || manifest.safeLanding.checked !== true) setupIssues.push('fortress_safe_landing_not_verified');
    if (origin && bounds && !withinBounds(origin, bounds, 0)) setupIssues.push('fortress_origin_outside_bounds');
    const safeLandingPos = posOf(manifest.safeLanding?.pos);
    if (safeLandingPos && bounds && !withinBounds(safeLandingPos, bounds, 0)) {
      setupIssues.push('fortress_safe_landing_outside_bounds');
    }
    if (normalizeDimension(state?.dimension) !== NETHER) setupIssues.push('fortress_start_wrong_dimension');
    if (state?.position && bounds && !withinBounds(state.position, bounds, 0)) setupIssues.push('fortress_start_outside_bounds');
    for (const item of ['blaze_rod', 'blaze_powder', 'potion', 'splash_potion', 'lingering_potion']) {
      if ((state?.counts?.[item] || 0) > 0) setupIssues.push(`initial_item_present:${item}`);
    }
    const baselineItems = await probeRodItems({ signal });
    if (baselineItems && baselineItems.length > 0) {
      setupIssues.push('initial_blaze_rod_item_entities');
      for (const item of baselineItems) {
        rodItems.set(item.id, { ...item, firstSeenAt: timeMs(), lastSeenAt: timeMs(), provenance: 'preexisting', processed: true });
      }
    }
    if (Array.isArray(manifest.lootChests)) {
      for (const chest of manifest.lootChests) {
        const pos = posOf(chest);
        if (!pos || typeof command !== 'function') continue;
        try {
          stats.commands++;
          const response = await command(`execute in ${NETHER} run data get block ${pos.join(' ')}`, signal);
          if (/blaze_rod/.test(response)) setupIssues.push('initial_blaze_rod_in_container');
        } catch (error) {
          recordDiagnostic('loot_chest_audit_failed', { pos, code: error?.code || error?.message });
        }
      }
    }
    const baselineBlazes = await probeBlazes({ signal });
    if (baselineBlazes) for (const blaze of baselineBlazes) blazes.set(blaze.id, { ...blaze, firstSeenAt: timeMs(), lastSeenAt: timeMs() });
    blocked = setupIssues.length > 0;
    initialized = true;
    processStateEvidence(state);
    return { ok: !blocked, reasons: [...new Set(setupIssues)], manifest: manifestCheck };
  };

  const noteReceipt = (receipt = {}) => {
    const atMs = Number.isFinite(Number(receipt.atMs)) ? Number(receipt.atMs) : timeMs();
    if (atMs > budgetMs) {
      recordDiagnostic('late_receipt_dropped', { route: receipt.route, atMs });
      return;
    }
    if (receipt.ok === false) return;
    const body = receipt.body || {};
    const result = receipt.result;
    if (receipt.route === 'attack') {
      const entityId = body.entity_id === undefined ? null : String(body.entity_id);
      if (!entityId || result?.killed !== true) return;
      const blaze = blazes.get(entityId);
      if (!blaze) {
        const playerPos = posOf(lastState?.position);
        if (!playerPos) {
          recordDiagnostic('attack_kill_target_not_observed', { entityId, atMs });
          return;
        }
        const kill = recordKill({
          entityId,
          pos: playerPos,
          atMs,
          method: 'melee',
          evidence: 'attack_killed_unobserved_target',
          positionSource: 'last_player_snapshot',
        });
        queueMeleeInventoryPickup(kill, result, atMs);
        return;
      }
      const kill = recordKill({ entityId, pos: blaze.pos, atMs, method: 'melee', evidence: 'attack_killed' });
      blazes.delete(entityId);
      queueMeleeInventoryPickup(kill, result, atMs);
      return;
    }
    if (receipt.route === 'shoot') {
      const entityId = body.entity_id === undefined ? null : String(body.entity_id);
      if (!entityId) return;
      const blaze = blazes.get(entityId);
      if (!blaze) {
        recordDiagnostic('shoot_target_not_observed', { entityId, atMs });
        return;
      }
      const healthAfter = finiteNumber(result?.target_health_after);
      pendingRanged.set(entityId, { atMs, pos: blaze.pos, healthAfter });
      if (healthAfter === 0) {
        recordKill({ entityId, pos: blaze.pos, atMs, method: 'ranged', evidence: 'shoot_health_zero' });
        blazes.delete(entityId);
        pendingRanged.delete(entityId);
      }
      return;
    }
    if (receipt.route === 'window/act') {
      const taken = takenItems(result);
      if (taken.blaze_rod) recordDiagnostic('container_blaze_rod_not_counted', { atMs, count: taken.blaze_rod });
    }
  };

  const updateBlazes = (list, now) => {
    const seen = new Set();
    for (const blaze of list) {
      seen.add(blaze.id);
      const existing = blazes.get(blaze.id);
      blazes.set(blaze.id, {
        ...existing,
        ...blaze,
        gone: false,
        goneAt: null,
        firstSeenAt: existing?.firstSeenAt ?? now,
        lastSeenAt: now,
      });
    }
    const missing = [...blazes].filter(([id]) => !seen.has(id));
    const pendingMissing = missing.filter(([id]) => pendingRanged.has(id));
    if (pendingMissing.length > 1) {
      recordDiagnostic('multiple_blazes_missing_kill_signal_ambiguous', {
        entityIds: pendingMissing.map(([id]) => id),
      });
    }
    for (const [id, blaze] of missing) {
      const pending = pendingRanged.get(id);
      if (pending && pendingMissing.length === 1) {
        const signal = lastKillAtMs >= pending.atMs ? null : consumeKillSignal({ ...pending, entityId: id }, now);
        if (signal) {
          recordKill({
            entityId: id,
            pos: blaze.pos,
            atMs: now,
            method: 'ranged',
            evidence: signal.advancement || signal.source || 'kill_signal',
          });
          pendingRanged.delete(id);
          blazes.delete(id);
          continue;
        }
      }
      if (!blaze.gone) {
        blaze.gone = true;
        blaze.goneAt = now;
        blazes.set(id, blaze);
        recordDiagnostic('blaze_missing_awaiting_kill_signal', { entityId: id, pos: blaze.pos, pendingRanged: !!pending });
        continue;
      }
      if (now - blaze.goneAt <= config.pickupRetryMs) continue;
      recordDiagnostic('blaze_vanished_without_kill_evidence', { entityId: id, pos: blaze.pos, pendingRanged: !!pending });
      pendingRanged.delete(id);
      blazes.delete(id);
    }
    for (const [id, pending] of [...pendingRanged]) {
      if (blazes.has(id) && now - pending.atMs > 5000) pendingRanged.delete(id);
    }
  };

  const pairItem = (item, now) => {
    if (item.provenance !== 'unknown') return false;
    const ranked = [...kills.values()]
      .filter(kill => kill.inFortress && !kill.pairedDrop && !kill.accountedByInventoryDelta)
      .map(kill => ({ kill, dist: distance(kill.pos, item.lastPos || item.pos) }))
      .filter(entry => entry.dist <= config.dropRadius)
      .sort((left, right) => left.dist - right.dist);
    if (ranked.length === 0) return false;
    if (ranked.length > 1 && ranked[0].dist + 1 >= ranked[1].dist) {
      item.provenance = 'ambiguous';
      recordDiagnostic('blaze_rod_drop_pair_ambiguous', { itemEntityId: item.id, pos: item.lastPos || item.pos });
      return false;
    }
    item.provenance = 'kill_drop';
    item.killId = ranked[0].kill.id;
    item.pairedAtMs = now;
    ranked[0].kill.pairedDrop = item.id;
    return true;
  };

  const pairDrops = now => {
    for (const item of rodItems.values()) pairItem(item, now);
  };

  const pairGoneItems = now => {
    for (const item of goneRodItems) if (!item.processed) pairItem(item, now);
  };

  const updateRodItems = (list, now, state) => {
    const seen = new Set();
    for (const item of list) {
      seen.add(item.id);
      const existing = rodItems.get(item.id);
      if (existing) {
        if (existing.processed) continue;
        existing.pos = item.pos;
        existing.count = item.count;
        existing.lastPos = item.pos;
        existing.lastSeenAt = now;
      } else {
        rodItems.set(item.id, {
          ...item,
          firstSeenAt: now,
          lastSeenAt: now,
          lastPos: item.pos,
          provenance: 'unknown',
          processed: false,
        });
      }
    }
    pairDrops(now);
    for (const [id, item] of [...rodItems]) {
      if (seen.has(id)) continue;
      if (item.processed) {
        rodItems.delete(id);
        continue;
      }
      if (item.provenance === 'preexisting') {
        item.processed = true;
        rodItems.delete(id);
        continue;
      }
      item.disappearedAt = now;
      item.lastPos = item.pos;
      item.playerPosAtDisappear = posOf(state?.position);
      goneRodItems.push(item);
      rodItems.delete(id);
    }
    while (goneRodItems.length > 128) goneRodItems.shift();
  };

  const processPickupDeltas = state => {
    const now = timeMs();
    pairGoneItems(now);
    const currentPlayerPos = posOf(state?.position);
    for (const item of [...goneRodItems]) {
      if (item.processed) continue;
      const age = now - (item.disappearedAt ?? now);
      if (item.provenance === 'preexisting') {
        item.processed = true;
        continue;
      }
      if (item.provenance === 'unknown' || item.provenance === 'ambiguous') {
        if (age <= config.pickupRetryMs) continue;
        item.processed = true;
        recordDiagnostic('blaze_rod_pickup_without_kill_drop', {
          itemEntityId: item.id,
          provenance: item.provenance,
          count: item.count,
          age,
        });
        continue;
      }
      if (item.provenance !== 'kill_drop') {
        recordDiagnostic('blaze_rod_pickup_without_kill_drop', { itemEntityId: item.id, provenance: item.provenance, count: item.count });
        item.processed = true;
        continue;
      }
      if (!fortressVisited) {
        if (age <= config.pickupRetryMs) continue;
        recordDiagnostic('blaze_rod_pickup_before_fortress_visit', { itemEntityId: item.id, count: item.count, age });
        item.processed = true;
        continue;
      }
      if (pendingRodDelta < item.count) {
        if (age <= config.pickupRetryMs) continue;
        recordDiagnostic('blaze_rod_pickup_inventory_delta_too_small', { itemEntityId: item.id, count: item.count, delta: pendingRodDelta, age });
        item.processed = true;
        continue;
      }
      const playerPos = item.playerPosAtDisappear || currentPlayerPos;
      if (!playerPos || distance(playerPos, item.lastPos) > config.pickupRadius) {
        recordDiagnostic('blaze_rod_pickup_player_not_near', { itemEntityId: item.id, playerPos, itemPos: item.lastPos });
        item.processed = true;
        continue;
      }
      item.processed = true;
      pendingRodDelta -= item.count;
      const kill = kills.get(item.killId);
      const event = emitEvent('pickup', {
        item: 'blaze_rod',
        count: item.count,
        pos: item.lastPos,
        playerPos,
        dropProvenance: true,
        dropId: item.id,
        killId: item.killId,
        itemEntityId: item.id,
        killPos: kill?.pos || null,
        countSource: 'server_world_readback',
        source: 'server_world_readback',
      }, `pickup:${item.id}`);
      if (event) provenPickups.push({ dropId: item.id, killId: item.killId, count: item.count, atMs: event.atMs });
    }
    for (let index = goneRodItems.length - 1; index >= 0; index--) {
      if (goneRodItems[index].processed) goneRodItems.splice(index, 1);
    }
    while (goneRodItems.length > 128) goneRodItems.shift();
  };

  const checkFortress = async (state, signal) => {
    if (fortressVisited || blocked) return;
    if (normalizeDimension(state?.dimension) !== NETHER) return;
    const pos = posOf(state.position);
    if (!pos || !inFortress(pos)) return;
    const locate = await locateFortress(pos, signal);
    const expanded = bounds ? { min: bounds.min.map(value => value - config.fortressLocateMargin), max: bounds.max.map(value => value + config.fortressLocateMargin) } : null;
    const locateVerified = !!locate && ((expanded && withinBounds(locate.pos, expanded, 0)) || distance(locate.pos, origin) <= config.fortressLocateRadius);
    const advancement = advancementSignals.has('find_fortress')
      || await queryAdvancement('benchmark:10_blaze_rods/find_fortress', signal);
    if (!locateVerified && !advancement) {
      recordDiagnostic('fortress_visit_not_verified', { pos, locate });
      return;
    }
    fortressVisited = {
      atMs: timeMs(),
      pos,
      locate,
      advancement,
      source: locateVerified ? 'server_world_readback' : 'server_advancement',
    };
    const event = emitEvent('fortress_visited', {
      structure: 'minecraft:fortress',
      dimension: NETHER,
      pos,
      fortressOrigin: origin,
      fortressBounds: bounds,
      locate,
      advancement,
      count: 1,
      source: fortressVisited.source,
    }, 'fortress_visited');
    if (event) fortressVisitedEmitted = true;
  };

  const scanEntities = async ({ state, signal }) => {
    const now = timeMs();
    const blazeList = await probeBlazes({ signal });
    const rodList = await probeRodItems({ signal });
    if (blazeList) updateBlazes(blazeList, now);
    if (rodList) updateRodItems(rodList, now, state);
    processPickupDeltas(state);
  };

  const observe = async ({ state, signal, force = false } = {}) => {
    if (!initialized) await initialize({ state, signal });
    if (!state) return summary();
    lastState = state;
    processStateEvidence(state);
    if (blocked) return summary();
    await checkFortress(state, signal);
    flushMeleeInventoryPickups();
    const currentRods = Number(state?.counts?.blaze_rod) || 0;
    const rodDelta = currentRods - (Number(lastCounts.blaze_rod) || 0);
    if (rodDelta > 0) pendingRodDelta += rodDelta;
    lastCounts = { ...(state?.counts || {}) };
    const now = timeMs();
    if (force || now - lastEntityScanAt >= config.entityScanIntervalMs) {
      lastEntityScanAt = now;
      stats.samples++;
      await scanEntities({ state, signal });
    }
    return summary();
  };

  const finalize = async ({ state, signal } = {}) => {
    if (!initialized) await initialize({ state, signal });
    if (state) await observe({ state, signal, force: true });
    flushMeleeInventoryPickups();
    const finalCount = Number(lastState?.counts?.blaze_rod) || 0;
    const provenTotal = provenPickups.reduce((sum, entry) => sum + entry.count, 0);
    const reasons = [];
    if (blocked) reasons.push(...setupIssues);
    if (!fortressVisited) reasons.push('fortress_not_visited');
    if (!fortressVisitedEmitted) reasons.push('fortress_visited_event_not_emitted');
    if (finalCount < 8) reasons.push('final_blaze_rod_below_8');
    if (provenTotal < 8) reasons.push('proven_drop_pickups_below_8');
    return {
      ok: reasons.length === 0,
      reasons: [...new Set(reasons)],
      finalCount,
      provenTotal,
      kills: kills.size,
      provenPickups: [...provenPickups],
      events: [...emitted],
    };
  };

  const summary = () => ({
    taskId: '10_blaze_rods',
    initialized,
    blocked,
    setupIssues: [...setupIssues],
    manifest: manifestCheck,
    fortressVisited: fortressVisited ? { ...fortressVisited } : null,
    kills: [...kills.values()].map(kill => ({
      entityId: kill.entityId,
      pos: kill.pos,
      atMs: kill.atMs,
      method: kill.method,
      inFortress: kill.inFortress,
      pairedDrop: kill.pairedDrop,
      accountedByInventoryDelta: !!kill.accountedByInventoryDelta,
    })),
    rodItems: [...rodItems.values()].map(item => ({
      id: item.id,
      pos: item.pos,
      count: item.count,
      provenance: item.provenance,
      killId: item.killId || null,
    })),
    provenPickups: [...provenPickups],
    pendingMeleePickups: pendingMeleePickups.map(entry => ({
      killId: entry.killId,
      count: entry.count,
      atMs: entry.atMs,
    })),
    pendingRodDelta,
    diagnostics: [...diagnostics],
    stats: { ...stats },
  });

  return {
    taskId: '10_blaze_rods',
    initialize,
    noteReceipt,
    observe,
    finalize,
    summary,
    setBudget(value) {
      if (Number.isFinite(Number(value)) && Number(value) > 0) budgetMs = Number(value);
    },
    get evidence() { return [...emitted]; },
    get diagnostics() { return [...diagnostics]; },
    get fortress() { return { origin, bounds, manifest: manifestCheck }; },
  };
}

export function createNetherObserver(options = {}) {
  if (options.taskId === '09_cast_portal') return createPortalObserver(options);
  if (options.taskId === '10_blaze_rods') return createBlazeObserver(options);
  throw failed('unsupported_nether_task');
}
