// Narrow batch-read cache for /get_section (16×16×16, order "yzx").
//
// The section payload carries block names only: no `properties`, no `diggable`, and buried
// cells collapse to "occluded". It therefore serves pure geometry/name scans exclusively;
// water/waterlogged/collision-state blocks fall back to a single get_block, and so does every
// occluded cell unless the caller explicitly accepts a buried marker.
import minecraftData from 'minecraft-data';

const data = minecraftData('1.21.11');
const SECTIONS_PER_SIDE = 16;
const SECTION_VOLUME = SECTIONS_PER_SIDE ** 3;
export const DEFAULT_SECTION_TTL_MS = 1500;
export const DEFAULT_SECTION_LIMIT = 32;

// Blocks whose section entry cannot stand in for a real observation: waterlogged states and
// every block whose collision shape depends on a state index. The explicit list below keeps
// water/sweet berries on the single-block path even if the data tables ever change.
const NEEDS_PROPS_BLOCKS = (() => {
  const names = new Set(['water', 'flowing_water', 'sweet_berry_bush']);
  const shapes = data.blockCollisionShapes?.blocks ?? {};
  for (const [name, block] of Object.entries(data.blocksByName ?? {})) {
    if (Array.isArray(shapes[name])) names.add(name);
    if (block?.states?.some(state => state.name === 'waterlogged')) names.add(name);
  }
  return names;
})();

const bare = name => String(name ?? '').replace(/^minecraft:/, '');
const finiteTriple = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const clampRetry = value => Number.isFinite(value) && value >= 0 ? Math.min(value, 60000) : null;

export function sectionIndex(dx, dy, dz) {
  return (dy << 8) | (dz << 4) | dx;
}

export function decodeSection(result) {
  if (!result || !Array.isArray(result.palette) || !Array.isArray(result.data)) return null;
  if (result.order && result.order !== 'yzx') return null;
  const origin = finiteTriple(result.origin)
    ? result.origin.map(value => Math.floor(value))
    : finiteTriple(result.section) ? result.section.map(value => value * SECTIONS_PER_SIDE) : null;
  if (!origin) return null;
  const values = new Uint16Array(SECTION_VOLUME);
  if (result.encoding === 'flat') {
    for (let index = 0; index < SECTION_VOLUME; index++) values[index] = result.data[index] ?? 0;
  } else {
    let index = 0;
    for (const run of result.data) {
      if (!Array.isArray(run) || run.length < 2) return null;
      const paletteIndex = run[0];
      const length = Math.min(run[1], SECTION_VOLUME - index);
      for (let offset = 0; offset < length; offset++) values[index++] = paletteIndex;
    }
  }
  return { origin, palette: result.palette.map(bare), values };
}

// `call(route, body, options)` is the controller's observation client, so every fallback
// get_block flows through the same logical/remote counters as the rest of the session.
export function createSectionCache({ call, now = Date.now, ttlMs = DEFAULT_SECTION_TTL_MS,
  limit = DEFAULT_SECTION_LIMIT, dimension = () => 'overworld', signal = null } = {}) {
  if (typeof call !== 'function') throw new Error('invalid_section_cache_call');
  const entries = new Map();
  const inFlight = new Map();
  const epochs = new Map();
  const sectionRetryAt = new Map();
  let globalEpoch = 0;
  let degradedUntil = 0;
  let rateLimitedUntil = 0;
  const counters = { getSection: 0, hits: 0, propFallbacks: 0, occludedFallbacks: 0, blockFallbacks: 0 };
  const dimensionKey = () => {
    try { return bare(dimension?.() ?? 'overworld') || 'overworld'; } catch { return 'overworld'; }
  };
  const sectionOf = pos => [0, 1, 2].map(axis => Math.floor(pos[axis] / SECTIONS_PER_SIDE));
  const sectionKeyOf = section => `${dimensionKey()}:${section.join(',')}`;
  const trim = (map, cap) => {
    while (map.size > cap) map.delete(map.keys().next().value);
  };
  const backoffFor = (error, id) => {
    const code = error?.code ?? error?.message;
    const retry = clampRetry(error?.details?.retry_after_ms ?? error?.retry_after_ms);
    if (code === 'rate_limited') {
      rateLimitedUntil = now() + (retry ?? 1000);
      return;
    }
    if (code === 'not_loaded' || code === 'out_of_range') {
      sectionRetryAt.set(id, now() + 30000);
      trim(sectionRetryAt, limit * 4);
      return;
    }
    if (code === 'request_timeout' || code === 'operation_aborted' || code === 'interrupted') {
      rateLimitedUntil = now() + (retry ?? 1000);
      return;
    }
    // benchmark_route_denied, an old API without the route, or any unknown failure: stop
    // dispatching sections for a while and let the single-block path carry the scan.
    degradedUntil = now() + 30000;
  };
  const fallbackBlock = async (pos, readSignal) => {
    counters.blockFallbacks++;
    try {
      return await call('get_block', { pos }, { signal: readSignal ?? signal, timeoutMs: 900 });
    } catch {
      return null;
    }
  };
  async function loadSection(id, section, readSignal) {
    const cached = entries.get(id);
    if (cached && now() < cached.expires) {
      entries.delete(id);
      entries.set(id, cached);
      return cached;
    }
    if (cached) entries.delete(id);
    if (now() < Math.max(rateLimitedUntil, degradedUntil)) return null;
    if (now() < (sectionRetryAt.get(id) ?? 0)) return null;
    const pending = inFlight.get(id);
    if (pending) return pending.promise;
    const sectionEpoch = epochs.get(id) ?? 0;
    const capturedGlobal = globalEpoch;
    counters.getSection++;
    const promise = Promise.resolve()
      .then(() => call('get_section', { pos: section.map(value => value * SECTIONS_PER_SIDE) },
        { signal: readSignal ?? signal, timeoutMs: 1800 }))
      .then(result => {
        // A dig/place/reset while this request was in flight makes the payload unusable: drop
        // it and never write it back. The caller retries with a fresh request.
        if (sectionEpoch !== (epochs.get(id) ?? 0) || capturedGlobal !== globalEpoch) return { stale: true };
        const decoded = decodeSection(result);
        if (!decoded) return null;
        decoded.expires = now() + ttlMs;
        entries.set(id, decoded);
        trim(entries, limit);
        return decoded;
      })
      .catch(error => {
        if (readSignal?.aborted || signal?.aborted) return null;
        backoffFor(error, id);
        return null;
      })
      .finally(() => {
        if (inFlight.get(id)?.promise === promise) inFlight.delete(id);
      });
    inFlight.set(id, { promise, sectionEpoch, globalEpoch: capturedGlobal });
    return promise;
  }
  function invalidateSection(section) {
    const id = sectionKeyOf(section);
    entries.delete(id);
    inFlight.delete(id);
    epochs.set(id, (epochs.get(id) ?? 0) + 1);
    if (epochs.size > limit * 8) {
      const keys = [...epochs.keys()];
      for (const key of keys.slice(0, epochs.size - limit * 4)) epochs.delete(key);
    }
  }
  function invalidatePos(pos) {
    if (!finiteTriple(pos)) return;
    const point = pos.map(value => Math.floor(value));
    const section = sectionOf(point);
    invalidateSection(section);
    const local = point.map((value, axis) => ((value % SECTIONS_PER_SIDE) + SECTIONS_PER_SIDE) % SECTIONS_PER_SIDE);
    for (const [axis, edge, delta] of [[0, 0, -1], [0, 15, 1], [1, 0, -1], [1, 15, 1], [2, 0, -1], [2, 15, 1]]) {
      if (local[axis] !== edge) continue;
      const neighbour = [...section];
      neighbour[axis] += delta;
      invalidateSection(neighbour);
    }
  }
  async function read(pos, { allowOccluded = false, signal: readSignal = null } = {}) {
    if (!finiteTriple(pos)) return null;
    const point = pos.map(value => Math.floor(value));
    const section = sectionOf(point);
    // `id` is resolved per attempt: a dimension change invalidates through reset(), which
    // bumps the global epoch; a stale id would only make the retry refetch under the old key.
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = sectionKeyOf(section);
      const loaded = await loadSection(id, section, readSignal);
      if (loaded?.stale) continue;
      if (!loaded) return fallbackBlock(point, readSignal);
      const dx = point[0] - loaded.origin[0];
      const dy = point[1] - loaded.origin[1];
      const dz = point[2] - loaded.origin[2];
      if (dx < 0 || dx > 15 || dy < 0 || dy > 15 || dz < 0 || dz > 15) return fallbackBlock(point, readSignal);
      const name = loaded.palette[loaded.values[sectionIndex(dx, dy, dz)]];
      if (!name) return fallbackBlock(point, readSignal);
      if (NEEDS_PROPS_BLOCKS.has(name)) {
        counters.propFallbacks++;
        return fallbackBlock(point, readSignal);
      }
      if (name === 'occluded') {
        if (allowOccluded) {
          counters.hits++;
          return { name: 'occluded', occluded: true };
        }
        counters.occludedFallbacks++;
        return fallbackBlock(point, readSignal);
      }
      counters.hits++;
      return { name };
    }
    return fallbackBlock(point, readSignal);
  }
  function invalidateBody(body) {
    const pos = finiteTriple(body?.pos) ? body.pos
      : [body?.x, body?.y, body?.z].every(Number.isFinite) ? [body.x, body.y, body.z] : null;
    if (pos) invalidatePos(pos);
  }
  return {
    read,
    invalidateBody,
    invalidatePos,
    // Dimension change or death/respawn: every cached section belongs to the old world state.
    reset() {
      globalEpoch++;
      entries.clear();
      inFlight.clear();
      epochs.clear();
      sectionRetryAt.clear();
      rateLimitedUntil = 0;
      degradedUntil = 0;
    },
    stats: () => ({ ...counters }),
  };
}
