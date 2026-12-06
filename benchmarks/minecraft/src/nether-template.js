import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fingerprint as fingerprintDirectory } from './world.js';

export const NETHER_DIMENSION = 'minecraft:the_nether';
export const FORTRESS_STRUCTURE = 'minecraft:fortress';
export const DEFAULT_PREPARATION_BUDGET_MS = 180_000;
export const DEFAULT_MAX_CHUNKS = 196;

const AIR = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);
const SAFE_FLOORS = new Set([
  'minecraft:nether_bricks',
  'minecraft:netherrack',
  'minecraft:blackstone',
  'minecraft:basalt',
  'minecraft:smooth_basalt',
  'minecraft:polished_blackstone',
  'minecraft:polished_blackstone_bricks',
  'minecraft:cracked_polished_blackstone_bricks',
]);
const HAZARDS = new Set([
  'minecraft:lava',
  'minecraft:fire',
  'minecraft:soul_fire',
  'minecraft:magma_block',
  'minecraft:campfire',
  'minecraft:soul_campfire',
  'minecraft:nether_portal',
  'minecraft:cactus',
  'minecraft:sweet_berry_bush',
]);
const COMMAND_ERROR = /unknown (?:or incomplete )?command|incorrect argument|invalid |expected |not a valid|cannot |could not|failed|syntax|<--\[HERE\]/i;
const SPAWNER_BLOCK = 'minecraft:mob_spawner';
const BLAZE = 'minecraft:blaze';

export function preparationError(code, detail) {
  return Object.assign(new Error(code), detail === undefined ? { code } : { code, detail });
}

export function assertPreparationBudget(deadline, phase = 'preparation') {
  if (Number.isFinite(deadline) && Date.now() >= deadline) throw preparationError('preparation_timeout', { phase });
}

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function sha256Text(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function truncate(value, limit = 600) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length <= limit ? text : `${text.slice(0, limit)}…(${text.length} chars)`;
}

export function createEvidenceRecorder({ runId, startedAt = Date.now(), clock = () => Date.now() - startedAt } = {}) {
  const events = [];
  const record = event => {
    const atMs = Number.isFinite(event?.atMs) ? event.atMs : clock();
    const canonical = {
      ...event,
      runId,
      atMs,
      at: new Date(startedAt + atMs).toISOString(),
      source: event?.source || 'unknown',
      kind: event?.kind || 'unknown',
    };
    events.push(canonical);
    return canonical;
  };
  return { events, record };
}

// ---------------------------------------------------------------------------
// NBT / Anvil region reader
// ---------------------------------------------------------------------------

const NBT_END = 0;
const NBT_BYTE = 1;
const NBT_SHORT = 2;
const NBT_INT = 3;
const NBT_LONG = 4;
const NBT_FLOAT = 5;
const NBT_DOUBLE = 6;
const NBT_BYTE_ARRAY = 7;
const NBT_STRING = 8;
const NBT_LIST = 9;
const NBT_COMPOUND = 10;
const NBT_INT_ARRAY = 11;
const NBT_LONG_ARRAY = 12;

export function parseNbt(buffer) {
  if (!Buffer.isBuffer(buffer)) throw preparationError('nbt_invalid_buffer');
  let offset = 0;
  const need = count => {
    if (offset + count > buffer.length) throw preparationError('nbt_truncated', { offset, count });
  };
  const i8 = () => { need(1); return buffer.readInt8(offset++); };
  const u16 = () => { need(2); const value = buffer.readUInt16BE(offset); offset += 2; return value; };
  const i16 = () => { need(2); const value = buffer.readInt16BE(offset); offset += 2; return value; };
  const i32 = () => { need(4); const value = buffer.readInt32BE(offset); offset += 4; return value; };
  const i64 = () => { need(8); const value = buffer.readBigInt64BE(offset); offset += 8; return value; };
  const f32 = () => { need(4); const value = buffer.readFloatBE(offset); offset += 4; return value; };
  const f64 = () => { need(8); const value = buffer.readDoubleBE(offset); offset += 8; return value; };
  const text = () => {
    const length = u16();
    need(length);
    const value = buffer.toString('utf8', offset, offset + length);
    offset += length;
    return value;
  };

  function payload(type) {
    switch (type) {
      case NBT_END: return null;
      case NBT_BYTE: return i8();
      case NBT_SHORT: return i16();
      case NBT_INT: return i32();
      case NBT_LONG: return i64();
      case NBT_FLOAT: return f32();
      case NBT_DOUBLE: return f64();
      case NBT_BYTE_ARRAY: {
        const length = i32();
        if (length < 0) throw preparationError('nbt_invalid_length', { type, length });
        need(length);
        const value = buffer.subarray(offset, offset + length);
        offset += length;
        return value;
      }
      case NBT_STRING: return text();
      case NBT_LIST: {
        const elementType = i8();
        const length = i32();
        if (length < 0 || length > 10_000_000) throw preparationError('nbt_invalid_length', { type, length });
        const result = [];
        for (let index = 0; index < length; index++) result.push(payload(elementType));
        return result;
      }
      case NBT_COMPOUND: {
        const result = {};
        while (true) {
          const childType = i8();
          if (childType === NBT_END) break;
          const name = text();
          result[name] = payload(childType);
        }
        return result;
      }
      case NBT_INT_ARRAY: {
        const length = i32();
        if (length < 0 || length > 10_000_000) throw preparationError('nbt_invalid_length', { type, length });
        const result = [];
        for (let index = 0; index < length; index++) result.push(i32());
        return result;
      }
      case NBT_LONG_ARRAY: {
        const length = i32();
        if (length < 0 || length > 10_000_000) throw preparationError('nbt_invalid_length', { type, length });
        const result = [];
        for (let index = 0; index < length; index++) result.push(i64());
        return result;
      }
      default:
        throw preparationError('nbt_unknown_tag', { type, offset });
    }
  }

  const rootType = i8();
  if (rootType === NBT_END) return { name: '', type: rootType, value: null };
  const name = text();
  const value = payload(rootType);
  return { name, type: rootType, value, remaining: buffer.length - offset };
}

function decompressRegionPayload(compression, payload) {
  if (compression === 1) return zlib.gunzipSync(payload);
  if (compression === 2) return zlib.inflateSync(payload);
  if (compression === 3) return payload;
  throw preparationError('unsupported_region_compression', { compression });
}

function numeric(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function blockEntitiesFromChunk(nbt) {
  const list = Array.isArray(nbt?.block_entities) ? nbt.block_entities
    : Array.isArray(nbt?.TileEntities) ? nbt.TileEntities : [];
  const chunkX = numeric(nbt?.xPos, 0);
  const chunkZ = numeric(nbt?.zPos, 0);
  return list.filter(entry => entry && typeof entry === 'object').map(entry => {
    let x = numeric(entry.x);
    let z = numeric(entry.z);
    if (x === null) x = chunkX * 16 + numeric(entry.lx, 0);
    else if (Math.floor(x / 16) !== chunkX) x = chunkX * 16 + x;
    if (z === null) z = chunkZ * 16 + numeric(entry.lz, 0);
    else if (Math.floor(z / 16) !== chunkZ) z = chunkZ * 16 + z;
    return {
      id: typeof entry.id === 'string' ? entry.id : null,
      pos: [x, numeric(entry.y, 0), z],
      nbt: entry,
    };
  });
}

function structureStartsFromChunk(nbt) {
  const raw = nbt?.structures?.starts;
  if (!raw) return [];
  const entries = Array.isArray(raw)
    ? raw.map((value, index) => [String(value?.id ?? index), value])
    : Object.entries(raw);
  const result = [];
  for (const [key, start] of entries) {
    if (!start || typeof start !== 'object') continue;
    const id = typeof start.id === 'string' ? start.id : key;
    const children = Array.isArray(start.Children) ? start.Children : [];
    const pieces = children
      .filter(piece => piece && Array.isArray(piece.BB) && piece.BB.length === 6)
      .map(piece => ({
        id: typeof piece.id === 'string' ? piece.id : 'unknown',
        bb: piece.BB.map(value => numeric(value, 0)),
        raw: piece,
      }));
    if (!pieces.length && Array.isArray(start.BB) && start.BB.length === 6) {
      pieces.push({ id, bb: start.BB.map(value => numeric(value, 0)), raw: start });
    }
    result.push({
      id,
      chunkX: numeric(start.ChunkX, numeric(nbt?.xPos, 0)),
      chunkZ: numeric(start.ChunkZ, numeric(nbt?.zPos, 0)),
      pieces,
      raw: start,
    });
  }
  return result;
}

export function parseRegionBuffer(buffer) {
  if (!Buffer.isBuffer(buffer)) throw preparationError('region_invalid_header');
  if (buffer.length < 8192) {
    return { chunks: [], errors: [{ index: -1, code: 'region_incomplete' }] };
  }
  const chunks = [];
  const errors = [];
  for (let index = 0; index < 1024; index++) {
    const base = index * 4;
    const sectorOffset = (buffer[base] << 16) | (buffer[base + 1] << 8) | buffer[base + 2];
    const sectorCount = buffer[base + 3];
    if (!sectorOffset || !sectorCount) continue;
    const start = sectorOffset * 4096;
    if (start + 5 > buffer.length) { errors.push({ index, code: 'region_chunk_out_of_range' }); continue; }
    const length = buffer.readInt32BE(start);
    if (length <= 1 || start + 4 + length > buffer.length) { errors.push({ index, code: 'region_chunk_invalid_length' }); continue; }
    const compression = buffer[start + 4];
    try {
      const raw = decompressRegionPayload(compression, buffer.subarray(start + 5, start + 4 + length));
      const parsed = parseNbt(raw);
      const nbt = parsed.value;
      if (!nbt || typeof nbt !== 'object') throw preparationError('region_chunk_not_compound');
      const chunk = {
        index,
        compression,
        nbt,
        xPos: numeric(nbt.xPos),
        zPos: numeric(nbt.zPos),
        dataVersion: numeric(nbt.DataVersion),
      };
      chunk.blockEntities = blockEntitiesFromChunk(nbt);
      chunk.structureStarts = structureStartsFromChunk(nbt);
      chunks.push(chunk);
    } catch (error) {
      errors.push({ index, code: error.code || 'region_chunk_parse_failed' });
    }
  }
  return { chunks, errors };
}

export async function readRegionDirectory(regionDirectory, { deadline } = {}) {
  assertPreparationBudget(deadline, 'read_region');
  const names = (await fs.readdir(regionDirectory).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })).filter(name => /^r\.-?\d+\.-?\d+\.mca$/.test(name)).sort();
  const regions = [];
  const chunks = [];
  const errors = [];
  for (const name of names) {
    assertPreparationBudget(deadline, 'read_region');
    const file = path.join(regionDirectory, name);
    let buffer = await fs.readFile(file);
    let parsed = parseRegionBuffer(buffer);
    for (let attempt = 0; attempt < 3 && parsed.errors.some(error => error.code === 'region_incomplete'); attempt++) {
      await delay(500);
      buffer = await fs.readFile(file);
      parsed = parseRegionBuffer(buffer);
    }
    regions.push({ file: name, bytes: buffer.length, sha256: sha256Buffer(buffer), chunks: parsed.chunks.length });
    chunks.push(...parsed.chunks);
    for (const error of parsed.errors) errors.push({ file: name, ...error });
  }
  return { regions, chunks, errors };
}

export function readLevelDatBuffer(buffer) {
  const raw = zlib.gunzipSync(buffer);
  const root = parseNbt(raw).value;
  const data = root?.Data ?? root ?? {};
  const settings = data.WorldGenSettings ?? data.worldGenSettings ?? {};
  const dimensions = settings.dimensions ?? {};
  const seedCandidates = [
    settings.seed,
    dimensions['minecraft:overworld']?.generator?.settings?.seed,
    dimensions['minecraft:the_nether']?.generator?.settings?.seed,
    dimensions['minecraft:the_end']?.generator?.settings?.seed,
  ];
  const seed = seedCandidates.find(value => typeof value === 'bigint' || Number.isFinite(Number(value)));
  const version = data.Version ?? {};
  return {
    seed: seed === undefined ? null : String(seed),
    version: typeof version.Name === 'string' ? version.Name : (typeof version.Id === 'string' ? version.Id : null),
    snapshot: version.Snapshot === true,
    levelName: typeof data.LevelName === 'string' ? data.LevelName : null,
    dataVersion: numeric(data.DataVersion),
  };
}

// ---------------------------------------------------------------------------
// Chunk block-state decoding
// ---------------------------------------------------------------------------

function decodeSection(section) {
  const states = section?.block_states;
  if (!states || !Array.isArray(states.palette)) return null;
  const names = states.palette.map(entry => (typeof entry?.Name === 'string' ? entry.Name : 'minecraft:air'));
  const data = Array.isArray(states.data) ? states.data : null;
  if (names.length <= 1 || !data) return () => names[0] ?? 'minecraft:air';
  const bits = Math.max(4, Math.ceil(Math.log2(names.length)));
  const perLong = Math.floor(64 / bits);
  const mask = (1n << BigInt(bits)) - 1n;
  return index => {
    const longIndex = Math.floor(index / perLong);
    const value = data[longIndex];
    if (value === undefined) return 'minecraft:air';
    const shifted = (value >> BigInt((index % perLong) * bits)) & mask;
    return names[Number(shifted)] ?? 'minecraft:air';
  };
}

function chunkBlockGetter(nbt) {
  const sections = new Map();
  for (const section of Array.isArray(nbt?.sections) ? nbt.sections : []) {
    const getter = decodeSection(section);
    if (getter) sections.set(numeric(section.Y, 0), getter);
  }
  return (x, y, z) => {
    const getter = sections.get(y >> 4);
    if (!getter) return 'minecraft:air';
    const index = ((y & 15) << 8) | ((z & 15) << 4) | (x & 15);
    return getter(index);
  };
}

export function buildWorldIndex(chunks) {
  const byChunk = new Map();
  for (const chunk of chunks) {
    if (!Number.isFinite(chunk?.xPos) || !Number.isFinite(chunk?.zPos)) continue;
    byChunk.set(`${chunk.xPos},${chunk.zPos}`, chunkBlockGetter(chunk.nbt));
  }
  return {
    chunkCount: byChunk.size,
    chunks: byChunk,
    getBlock(x, y, z) {
      if (![x, y, z].every(Number.isFinite)) return null;
      const getter = byChunk.get(`${Math.floor(x) >> 4},${Math.floor(z) >> 4}`);
      return getter ? getter(Math.floor(x), Math.floor(y), Math.floor(z)) : null;
    },
  };
}

// ---------------------------------------------------------------------------
// Server-side structure checks
// ---------------------------------------------------------------------------

export function parseLocateStructure(response) {
  if (typeof response !== 'string') return null;
  const match = response.match(/nearest\s+(\S+)\s+is at\s+\[\s*(-?\d+)\s*,\s*(?:~|-?\d+)\s*,\s*(-?\d+)\s*\]\s*(?:\((\d+)\s+blocks?\s+away\))?/i);
  if (!match) return null;
  const x = Number(match[2]);
  const z = Number(match[3]);
  if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
  return {
    structure: match[1],
    pos: [x, null, z],
    distance: match[4] === undefined ? null : Number(match[4]),
    chunkX: Math.floor(x / 16),
    chunkZ: Math.floor(z / 16),
  };
}

export function findFortressStarts(chunks) {
  const starts = [];
  for (const chunk of chunks) {
    for (const start of chunk.structureStarts || []) {
      if (start.id === FORTRESS_STRUCTURE || /fortress/i.test(start.id)) {
        starts.push({ ...start, sourceChunk: [chunk.xPos, chunk.zPos] });
      }
    }
  }
  return starts;
}

export function findSpawnerEntityIds(blockEntity) {
  const nbt = blockEntity?.nbt ?? blockEntity ?? {};
  const ids = new Set();
  const direct = nbt?.SpawnData?.entity?.id ?? nbt?.SpawnData?.id ?? nbt?.EntityId;
  if (typeof direct === 'string') ids.add(direct);
  for (const potential of Array.isArray(nbt?.SpawnPotentials) ? nbt.SpawnPotentials : []) {
    const id = potential?.data?.entity?.id ?? potential?.entity?.id ?? potential?.data?.id;
    if (typeof id === 'string') ids.add(id);
  }
  return [...ids];
}

export function findBlazeSpawner(chunks) {
  const spawners = [];
  for (const chunk of chunks) {
    for (const blockEntity of chunk.blockEntities || []) {
      if (blockEntity.id !== SPAWNER_BLOCK && blockEntity.id !== 'minecraft:spawner') continue;
      const entityIds = findSpawnerEntityIds(blockEntity);
      spawners.push({
        pos: blockEntity.pos,
        entityIds,
        chunk: [chunk.xPos, chunk.zPos],
        nbt: blockEntity.nbt,
      });
    }
  }
  return {
    all: spawners,
    blaze: spawners.find(spawner => spawner.entityIds.includes(BLAZE)) || null,
  };
}

export function unionPieceBounds(pieces) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const piece of pieces || []) {
    if (!Array.isArray(piece?.bb) || piece.bb.length !== 6) continue;
    const [x1, y1, z1, x2, y2, z2] = piece.bb;
    minX = Math.min(minX, x1); minY = Math.min(minY, y1); minZ = Math.min(minZ, z1);
    maxX = Math.max(maxX, x2); maxY = Math.max(maxY, y2); maxZ = Math.max(maxZ, z2);
  }
  if (![minX, minY, minZ, maxX, maxY, maxZ].every(Number.isFinite)) return null;
  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

export function expandBounds(bounds, margin = 0) {
  if (!bounds) return null;
  return {
    min: [Math.floor(bounds.min[0] - margin), Math.max(0, Math.floor(bounds.min[1] - margin)), Math.floor(bounds.min[2] - margin)],
    max: [Math.ceil(bounds.max[0] + margin), Math.min(255, Math.ceil(bounds.max[1] + margin)), Math.ceil(bounds.max[2] + margin)],
  };
}

function includePoint(bounds, point) {
  return {
    min: [Math.min(bounds.min[0], point[0]), Math.min(bounds.min[1], point[1]), Math.min(bounds.min[2], point[2])],
    max: [Math.max(bounds.max[0], point[0]), Math.max(bounds.max[1], point[1]), Math.max(bounds.max[2], point[2])],
  };
}

function isAir(name) { return AIR.has(name); }
function isHazard(name) { return HAZARDS.has(name); }
function isSafeFloor(name) { return SAFE_FLOORS.has(name); }

function countAirCells(world, pos, radiusXZ = 3, radiusY = 2) {
  let air = 0;
  let hazard = 0;
  for (let dx = -radiusXZ; dx <= radiusXZ; dx++) {
    for (let dz = -radiusXZ; dz <= radiusXZ; dz++) {
      for (let dy = -radiusY; dy <= radiusY; dy++) {
        const name = world.getBlock(pos[0] + dx, pos[1] + dy, pos[2] + dz);
        if (isAir(name)) air++;
        else if (isHazard(name)) hazard++;
      }
    }
  }
  return { air, hazard };
}

async function readBlockName(readBlock, world, dimension, pos) {
  if (typeof readBlock === 'function') {
    const value = await readBlock(dimension, pos);
    if (typeof value === 'string') return { name: value, source: 'injected_readblock' };
    if (value && typeof value.name === 'string') return { name: value.name, source: value.source || 'injected_readblock' };
  }
  const name = world.getBlock(...pos);
  return { name, source: name === null ? 'region_nbt_missing' : 'region_nbt' };
}

function collectFortressBlockCandidates({ world, pieces, deadline, limit = 240 }) {
  const candidates = [];
  let examined = 0;
  for (const piece of pieces) {
    if (!Array.isArray(piece.bb)) continue;
    const [minX, minY, minZ, maxX, maxY, maxZ] = piece.bb;
    const yStart = Math.min(minY, maxY);
    const yEnd = Math.min(Math.max(minY, maxY), yStart + 16);
    for (let y = yStart; y <= yEnd; y += 3) {
      for (let x = Math.min(minX, maxX); x <= Math.max(minX, maxX); x += 3) {
        for (let z = Math.min(minZ, maxZ); z <= Math.max(minZ, maxZ); z += 3) {
          examined++;
          if (examined % 1024 === 0) assertPreparationBudget(deadline, 'fortress_block_scan');
          if (world.getBlock(x, y, z) === 'minecraft:nether_bricks') {
            candidates.push({ pos: [x, y, z], piece: piece.id });
            if (candidates.length >= limit) return { candidates, examined };
          }
        }
      }
    }
  }
  return { candidates, examined };
}

function pickSpreadCandidates(candidates, count, minDistance) {
  const picked = [];
  for (const candidate of candidates) {
    if (picked.length >= count) break;
    const spread = picked.every(item => Math.abs(item.pos[0] - candidate.pos[0])
      + Math.abs(item.pos[2] - candidate.pos[2]) >= minDistance);
    if (spread) picked.push(candidate);
  }
  for (const candidate of candidates) {
    if (picked.length >= count) break;
    if (!picked.includes(candidate)) picked.push(candidate);
  }
  return picked;
}

// Select up to maxSentinels spread-out nether_bricks positions from the loaded
// region NBT, then corroborate every one with execute if block. The command is
// only used to confirm world data; it never places a block.
async function findFortressBlock({ world, pieces, command, record, deadline, maxSentinels = 5 }) {
  const scanned = collectFortressBlockCandidates({ world, pieces, deadline });
  const ordered = pickSpreadCandidates(scanned.candidates, Math.max(8, maxSentinels), 12);
  const samples = [];
  let block = null;
  for (const candidate of ordered) {
    if (samples.length >= maxSentinels) break;
    assertPreparationBudget(deadline, 'fortress_block_readback');
    let corroborated = null;
    if (typeof command === 'function') {
      try {
        const response = await command(`execute in ${NETHER_DIMENSION} run execute if block ${candidate.pos.join(' ')} minecraft:nether_bricks`,
          { allowError: true, timeoutMs: 5000 });
        corroborated = /Test passed/.test(response);
      } catch { corroborated = false; }
    }
    record({
      kind: 'fortress_block_readback',
      source: 'server_world_readback',
      block: 'minecraft:nether_bricks',
      pos: candidate.pos,
      piece: candidate.piece,
      commandCheck: corroborated,
    });
    if (corroborated === false) continue;
    const sample = {
      block: 'minecraft:nether_bricks',
      pos: candidate.pos,
      piece: candidate.piece,
      commandCheck: corroborated,
    };
    samples.push(sample);
    if (!block) block = sample;
  }
  return {
    ...(block || { block: null, pos: null, piece: null }),
    examined: scanned.examined,
    candidateCount: scanned.candidates.length,
    samples,
  };
}

function fortressStartDistance(start, located) {
  const x = (start.chunkX + 0.5) * 16;
  const z = (start.chunkZ + 0.5) * 16;
  return Math.hypot(x - located.pos[0], z - located.pos[2]);
}

function chunkRangeForBounds(bounds) {
  return {
    chunkX0: Math.floor(bounds.min[0] / 16),
    chunkZ0: Math.floor(bounds.min[2] / 16),
    chunkX1: Math.floor(bounds.max[0] / 16),
    chunkZ1: Math.floor(bounds.max[2] / 16),
  };
}

function pickBlazeSpawner(chunks, start) {
  const found = findBlazeSpawner(chunks);
  const startX = (start.chunkX + 0.5) * 16;
  const startZ = (start.chunkZ + 0.5) * 16;
  const blaze = found.all
    .filter(item => item.entityIds.includes(BLAZE))
    .sort((left, right) => Math.hypot(left.pos[0] - startX, left.pos[2] - startZ)
      - Math.hypot(right.pos[0] - startX, right.pos[2] - startZ))[0] || null;
  return { found, blaze };
}

async function chooseSafeOrigin({ world, bounds, start, spawner, command, record, deadline, readBlock }) {
  const startX = (start.chunkX + 0.5) * 16;
  const startZ = (start.chunkZ + 0.5) * 16;
  const spawnerX = spawner?.pos?.[0];
  const spawnerZ = spawner?.pos?.[2];
  const yMin = Math.max(1, Math.floor(bounds.min[1] - 8));
  const yMax = Math.min(250, Math.ceil(bounds.max[1] + 8));
  const candidates = [];
  for (const key of world.chunks.keys()) {
    assertPreparationBudget(deadline, 'safe_origin_scan');
    const [chunkX, chunkZ] = key.split(',').map(Number);
    const baseX = chunkX * 16;
    const baseZ = chunkZ * 16;
    for (let x = baseX; x < baseX + 16; x++) {
      for (let z = baseZ; z < baseZ + 16; z++) {
        for (let y = yMax; y >= yMin; y--) {
          const floor = world.getBlock(x, y - 1, z);
          if (!isSafeFloor(floor)) continue;
          if (!isAir(world.getBlock(x, y, z)) || !isAir(world.getBlock(x, y + 1, z))) continue;
          let hazard = false;
          for (let dx = -1; dx <= 1 && !hazard; dx++) {
            for (let dz = -1; dz <= 1 && !hazard; dz++) {
              for (let dy = -1; dy <= 2; dy++) {
                if (isHazard(world.getBlock(x + dx, y + dy, z + dz))) { hazard = true; break; }
              }
            }
          }
          if (hazard) continue;
          const distanceStart = Math.hypot(x - startX, z - startZ);
          const distanceSpawner = Number.isFinite(spawnerX) ? Math.hypot(x - spawnerX, z - spawnerZ) : 32;
          const score = distanceStart + Math.max(0, 12 - distanceSpawner) * 4;
          candidates.push({ pos: [x, y, z], floor, distanceStart, distanceSpawner, score });
          if (candidates.length >= 4000) break;
        }
        if (candidates.length >= 4000) break;
      }
      if (candidates.length >= 4000) break;
    }
    if (candidates.length >= 4000) break;
  }
  candidates.sort((left, right) => left.score - right.score);
  for (const candidate of candidates.slice(0, 24)) {
    assertPreparationBudget(deadline, 'safe_origin_validate');
    const [x, y, z] = candidate.pos;
    const feet = await readBlockName(readBlock, world, NETHER_DIMENSION, [x, y, z]);
    const head = await readBlockName(readBlock, world, NETHER_DIMENSION, [x, y + 1, z]);
    const floor = await readBlockName(readBlock, world, NETHER_DIMENSION, [x, y - 1, z]);
    if (!isAir(feet.name) || !isAir(head.name) || !isSafeFloor(floor.name)) continue;
    let feetCheck = null;
    let floorCheck = null;
    if (typeof command === 'function') {
      try {
        const feetResponse = await command(`execute in ${NETHER_DIMENSION} run execute if block ${x} ${y} ${z} minecraft:air`,
          { allowError: true, timeoutMs: 5000 });
        feetCheck = /Test passed/.test(feetResponse);
        const floorResponse = await command(`execute in ${NETHER_DIMENSION} run execute if block ${x} ${y - 1} ${z} ${floor.name}`,
          { allowError: true, timeoutMs: 5000 });
        floorCheck = /Test passed/.test(floorResponse);
      } catch { /* command corroboration is optional; world data remains authoritative */ }
    }
    if (feetCheck === false || floorCheck === false) continue;
    const origin = [x + 0.5, y, z + 0.5];
    const respawn = [x, y, z];
    const air = countAirCells(world, [x, y, z]);
    record({
      kind: 'safe_origin',
      source: 'server_world_readback',
      origin,
      respawn,
      feet: feet.name,
      head: head.name,
      floor: floor.name,
      feetReadbackSource: feet.source,
      floorReadbackSource: floor.source,
      commandCheck: { feet: feetCheck, floor: floorCheck },
      distanceToStart: candidate.distanceStart,
      distanceToSpawner: candidate.distanceSpawner,
      airCells: air,
    });
    return {
      origin,
      respawn,
      feet,
      head,
      floor,
      air,
      candidate,
      commandCheck: { feet: feetCheck, floor: floorCheck },
    };
  }
  return null;
}

async function forceloadChunks({ command, chunkX0, chunkZ0, chunkX1, chunkZ1, deadline, record }) {
  assertPreparationBudget(deadline, 'forceload');
  const x0 = chunkX0 * 16;
  const z0 = chunkZ0 * 16;
  const x1 = chunkX1 * 16 + 15;
  const z1 = chunkZ1 * 16 + 15;
  const response = await command(`execute in ${NETHER_DIMENSION} run forceload add ${x0} ${z0} ${x1} ${z1}`,
    { allowError: true, timeoutMs: 20000 });
  record({
    kind: 'forceload',
    source: 'server_command',
    chunkRange: [chunkX0, chunkZ0, chunkX1, chunkZ1],
    response: truncate(response),
  });
  if (/unknown|invalid|incorrect|failed|too many/i.test(response)) {
    throw preparationError('forceload_rejected', { response: truncate(response) });
  }
  const until = Math.min(deadline, Date.now() + 30_000);
  for (let chunkX = chunkX0; chunkX <= chunkX1; chunkX++) {
    for (let chunkZ = chunkZ0; chunkZ <= chunkZ1; chunkZ++) {
      let loaded = false;
      while (!loaded) {
        assertPreparationBudget(deadline, 'chunk_load');
        if (Date.now() >= until) throw preparationError('chunk_load_timeout', { chunk: [chunkX, chunkZ] });
        const reply = await command(`execute in ${NETHER_DIMENSION} run execute if loaded ${chunkX * 16} 64 ${chunkZ * 16}`,
          { allowError: true, timeoutMs: 5000 });
        loaded = /Test passed/.test(reply);
        if (!loaded) await delay(200);
      }
    }
  }
}

async function saveAll({ command, record }) {
  const response = await command('save-all flush', { allowError: true, timeoutMs: 30_000 });
  record({ kind: 'save_all', source: 'server_command', response: truncate(response) });
  if (/unknown|invalid|incorrect|failed/i.test(response)) throw preparationError('save_all_failed', { response });
  await delay(250);
}

function pieceCountByType(pieces) {
  const counts = {};
  for (const piece of pieces) counts[piece.id] = (counts[piece.id] || 0) + 1;
  return counts;
}

// ---------------------------------------------------------------------------
// Main verification workflow
// ---------------------------------------------------------------------------

export async function verifyNetherTemplate({
  command,
  readBlock = null,
  call = null,
  evidence,
  deadline = Infinity,
  worldDirectory,
  maxChunks = DEFAULT_MAX_CHUNKS,
}) {
  if (typeof command !== 'function') throw preparationError('command_callback_required');
  if (typeof evidence !== 'function') throw preparationError('evidence_callback_required');
  if (typeof worldDirectory !== 'string' || !worldDirectory) throw preparationError('world_directory_required');
  const record = event => evidence(event);
  const regionDirectory = path.join(worldDirectory, 'DIM-1', 'region');
  const locatedResponse = await command(
    `execute in ${NETHER_DIMENSION} positioned 0 64 0 run locate structure ${FORTRESS_STRUCTURE}`,
    { allowError: true, timeoutMs: 20_000 },
  );
  record({
    kind: 'structure_locate_response',
    source: 'server_command',
    command: `locate structure ${FORTRESS_STRUCTURE}`,
    response: truncate(locatedResponse),
  });
  const located = parseLocateStructure(locatedResponse);
  if (!located) {
    return { ok: false, status: 'structure_not_found', reasons: ['locate_structure_failed'], locatedResponse };
  }
  record({
    kind: 'structure_located',
    source: 'server_command',
    structure: located.structure,
    pos: located.pos,
    distance: located.distance,
    chunk: [located.chunkX, located.chunkZ],
  });

  const maxRadius = Math.max(1, Math.floor((Math.sqrt(maxChunks) - 1) / 2));
  let radius = 1;
  let snapshot = null;
  let start = null;
  let pieces = [];
  let spawner = null;
  let blastRadiusUsed = null;
  let fortressChunksLoaded = false;
  let fortressChunkCount = null;
  while (radius <= maxRadius) {
    assertPreparationBudget(deadline, 'fortress_expand');
    const chunkX0 = located.chunkX - radius;
    const chunkZ0 = located.chunkZ - radius;
    const chunkX1 = located.chunkX + radius;
    const chunkZ1 = located.chunkZ + radius;
    const count = (chunkX1 - chunkX0 + 1) * (chunkZ1 - chunkZ0 + 1);
    if (count > maxChunks) break;
    blastRadiusUsed = radius;
    await forceloadChunks({ command, chunkX0, chunkZ0, chunkX1, chunkZ1, deadline, record });
    await saveAll({ command, record });
    snapshot = await readRegionDirectory(regionDirectory, { deadline });
    record({
      kind: 'world_snapshot',
      source: 'local_file_read',
      radius,
      chunks: snapshot.chunks.length,
      regions: snapshot.regions,
      parseErrors: snapshot.errors.slice(0, 20),
    });
    const starts = findFortressStarts(snapshot.chunks);
    if (starts.length) {
      starts.sort((left, right) => fortressStartDistance(left, located) - fortressStartDistance(right, located));
      start = starts[0];
      pieces = start.pieces;
      if (!pieces.length) {
        pieces = [{
          id: 'locate_fallback',
          bb: [located.pos[0] - 48, 32, located.pos[2] - 48, located.pos[0] + 48, 100, located.pos[2] + 48],
        }];
      }
      const fortressBounds = unionPieceBounds(pieces);
      if (fortressBounds) {
        const range = chunkRangeForBounds(fortressBounds);
        fortressChunkCount = (range.chunkX1 - range.chunkX0 + 1) * (range.chunkZ1 - range.chunkZ0 + 1);
      }
      const picked = pickBlazeSpawner(snapshot.chunks, start);
      spawner = picked.blaze;
      record({
        kind: 'fortress_starts',
        source: 'server_world_readback',
        count: starts.length,
        selected: {
          id: start.id,
          chunk: [start.chunkX, start.chunkZ],
          pieces: pieces.length,
          pieceTypes: pieceCountByType(pieces),
          chunkCount: fortressChunkCount,
        },
        spawners: picked.found.all.map(item => ({ pos: item.pos, entityIds: item.entityIds })),
      });
    }
    if (start && spawner) break;
    if (!spawner && start && radius >= maxRadius && fortressChunkCount && fortressChunkCount <= maxChunks
      && Date.now() < deadline - 45_000) {
      const fortressBounds = unionPieceBounds(pieces);
      const range = chunkRangeForBounds(fortressBounds);
      await forceloadChunks({ command, ...range, deadline, record });
      await saveAll({ command, record });
      snapshot = await readRegionDirectory(regionDirectory, { deadline });
      fortressChunksLoaded = true;
      record({
        kind: 'fortress_forceload',
        source: 'server_command',
        chunkRange: [range.chunkX0, range.chunkZ0, range.chunkX1, range.chunkZ1],
        chunks: fortressChunkCount,
        bounds: fortressBounds,
      });
      record({
        kind: 'world_snapshot',
        source: 'local_file_read',
        radius: 'fortress_bounds',
        chunks: snapshot.chunks.length,
        regions: snapshot.regions,
        parseErrors: snapshot.errors.slice(0, 20),
      });
      spawner = pickBlazeSpawner(snapshot.chunks, start).blaze;
      if (spawner) break;
    }
    radius++;
  }

  if (!start) {
    return {
      ok: false,
      status: 'structure_data_missing',
      reasons: ['fortress_start_not_found_in_loaded_region'],
      located,
      chunksLoaded: snapshot?.chunks.length || 0,
      regions: snapshot?.regions || [],
    };
  }
  if (!spawner) {
    return {
      ok: false,
      status: 'blaze_area_not_found',
      reasons: ['no_mob_spawner_with_blaze_in_loaded_fortress_chunks'],
      located,
      fortress: { chunk: [start.chunkX, start.chunkZ], pieces: pieces.length },
      chunksLoaded: snapshot.chunks.length,
      regions: snapshot.regions,
      spawners: findBlazeSpawner(snapshot.chunks).all.map(item => ({ pos: item.pos, entityIds: item.entityIds })),
      fortressChunkCount,
    };
  }

  const world = buildWorldIndex(snapshot.chunks);
  const fortressBlock = await findFortressBlock({ world, pieces, command, record, deadline });
  if (!fortressBlock.block) {
    return {
      ok: false,
      status: 'fortress_blocks_missing',
      reasons: ['no_nether_bricks_found_in_fortress_pieces'],
      located,
      chunksLoaded: snapshot.chunks.length,
      examined: fortressBlock.examined,
    };
  }

  let spawnerCheck = null;
  let spawnerData = null;
  const [sx, sy, sz] = spawner.pos;
  try {
    const response = await command(`execute in ${NETHER_DIMENSION} run execute if block ${sx} ${sy} ${sz} minecraft:spawner`,
      { allowError: true, timeoutMs: 5000 });
    spawnerCheck = /Test passed/.test(response);
  } catch { spawnerCheck = false; }
  try {
    spawnerData = await command(`execute in ${NETHER_DIMENSION} run data get block ${sx} ${sy} ${sz}`,
      { allowError: true, timeoutMs: 5000 });
  } catch { spawnerData = null; }
  const spawnerNbtConfirmsBlaze = typeof spawnerData === 'string' && /minecraft:blaze|"blaze"/i.test(spawnerData);
  const spawnerAir = countAirCells(world, spawner.pos, 4, 3);
  record({
    kind: 'blaze_spawner',
    source: 'server_world_readback',
    pos: spawner.pos,
    entityIds: spawner.entityIds,
    chunk: spawner.chunk,
    commandCheck: spawnerCheck,
    commandDataConfirmsBlaze: spawnerNbtConfirmsBlaze,
    commandData: truncate(spawnerData),
    airCells: spawnerAir,
  });
  if (spawnerCheck === false) {
    return {
      ok: false,
      status: 'blaze_area_not_found',
      reasons: ['spawner_block_readback_failed'],
      located,
      spawner: { pos: spawner.pos, entityIds: spawner.entityIds },
    };
  }

  const fortressBounds = unionPieceBounds(pieces) || expandBounds({ min: [sx - 48, sy - 32, sz - 48], max: [sx + 48, sy + 48, sz + 48] }, 0);
  const safe = await chooseSafeOrigin({ world, bounds: fortressBounds, start, spawner, command, record, deadline, readBlock });
  if (!safe) {
    return {
      ok: false,
      status: 'safe_origin_not_found',
      reasons: ['no_safe_air_column_above_solid_floor'],
      located,
      fortressBounds,
      chunksLoaded: snapshot.chunks.length,
    };
  }

  let bounds = expandBounds(fortressBounds, 16);
  bounds = includePoint(bounds, safe.respawn);
  bounds = includePoint(bounds, spawner.pos);
  bounds = expandBounds(bounds, 0);
  const fortressRange = chunkRangeForBounds(fortressBounds);
  const pregeneratedFortressChunks = snapshot.chunks.filter(chunk => chunk.xPos >= fortressRange.chunkX0
    && chunk.xPos <= fortressRange.chunkX1 && chunk.zPos >= fortressRange.chunkZ0
    && chunk.zPos <= fortressRange.chunkZ1).length;

  if (typeof call === 'function') {
    // Optional live API corroboration. The standalone tool leaves this unset;
    // the shared runner can inject a client without changing this module.
    try {
      const result = await call('get_entities', { radius: 24 });
      record({ kind: 'api_entity_snapshot', source: 'api_call', result: truncate(result) });
    } catch (error) {
      record({ kind: 'api_entity_snapshot', source: 'api_call', error: error.code || 'api_call_failed' });
    }
  }

  record({
    kind: 'fortress_verified',
    source: 'server_world_readback',
    structure: FORTRESS_STRUCTURE,
    chunk: [start.chunkX, start.chunkZ],
    pieces: pieces.length,
    pieceTypes: pieceCountByType(pieces),
    bounds,
    block: fortressBlock,
    sentinelBlocks: fortressBlock.samples.length,
    spawner: { pos: spawner.pos, entityIds: spawner.entityIds, airCells: spawnerAir },
    safeOrigin: safe.origin,
  });

  return {
    ok: true,
    status: 'verified',
    located,
    origin: safe.origin,
    respawn: safe.respawn,
    bounds,
    sceneBounds: bounds,
    sentinelBlocks: fortressBlock.samples.map(sample => ({
      pos: sample.pos,
      name: sample.block,
      dimension: NETHER_DIMENSION,
      source: 'server_world_readback',
      commandCheck: sample.commandCheck,
      piece: sample.piece,
    })),
    fortress: {
      structure: FORTRESS_STRUCTURE,
      chunk: [start.chunkX, start.chunkZ],
      pieceCount: pieces.length,
      pieceTypes: pieceCountByType(pieces),
      bounds: fortressBounds,
      chunkCount: fortressChunkCount,
      pregeneratedChunks: pregeneratedFortressChunks,
      blockSample: fortressBlock,
    },
    blazeArea: {
      pos: spawner.pos,
      entityIds: spawner.entityIds,
      chunk: spawner.chunk,
      commandCheck: spawnerCheck,
      commandDataConfirmsBlaze: spawnerNbtConfirmsBlaze,
      airCells: spawnerAir,
    },
    safeOrigin: {
      origin: safe.origin,
      respawn: safe.respawn,
      feet: safe.feet,
      head: safe.head,
      floor: safe.floor,
      air: safe.air,
      commandCheck: safe.commandCheck,
    },
    chunksLoaded: snapshot.chunks.length,
    regions: snapshot.regions,
    radius: blastRadiusUsed,
    fortressChunkCount,
    pregeneratedFortressChunks,
  };
}

// ---------------------------------------------------------------------------
// Manifest and scenario integration
// ---------------------------------------------------------------------------

export function buildTemplateManifest({
  verification,
  templateHash,
  templateDirectory,
  templateWorldDirectory,
  worldDirectory,
  levelName,
  dependencyCache,
  server,
  preparationId,
  preparedAt,
  evidence,
}) {
  const nameOf = value => (typeof value === 'string' ? value : value?.name || null);
  const safe = verification.safeOrigin || null;
  const safeLanding = safe ? {
    checked: true,
    pos: safe.origin,
    respawn: safe.respawn,
    feet: nameOf(safe.feet),
    head: nameOf(safe.head),
    floor: nameOf(safe.floor),
    source: 'server_world_readback',
    commandChecks: safe.commandCheck || null,
    airCells: safe.air || null,
  } : { checked: false, pos: null };
  const sentinelBlocks = (verification.sentinelBlocks || []).map(entry => ({
    pos: entry.pos,
    name: entry.name || entry.block,
    dimension: entry.dimension || NETHER_DIMENSION,
    source: entry.source || 'server_world_readback',
    commandCheck: entry.commandCheck === true,
    ...(entry.piece ? { piece: entry.piece } : {}),
  }));
  const blazeArea = verification.blazeArea ? {
    ...verification.blazeArea,
    block: 'minecraft:spawner',
    natural: true,
    provenance: 'server_world_readback:block_entity',
    spawnDataEntityId: (verification.blazeArea.entityIds || []).find(id => /blaze/i.test(String(id))) || null,
  } : null;
  const payload = {
    schemaVersion: 1,
    verified: verification.ok === true,
    status: verification.status,
    templateHash,
    templateHashScope: 'world-directory-v1',
    hashScope: 'world',
    templateDirectory,
    templateWorldDirectory: templateWorldDirectory || worldDirectory || null,
    worldDirectory: worldDirectory || templateWorldDirectory || null,
    levelName: levelName || null,
    structure: FORTRESS_STRUCTURE,
    dimension: NETHER_DIMENSION,
    origin: verification.origin || null,
    respawn: verification.respawn || null,
    bounds: verification.bounds || null,
    sceneBounds: verification.sceneBounds || verification.bounds || null,
    fortress: verification.fortress || null,
    blazeArea,
    safeOrigin: safe,
    safeLanding,
    sentinelBlocks,
    dependencyCache: dependencyCache || null,
    server: server || null,
    preparationId,
    preparedAt,
    reasons: verification.reasons || [],
    evidence: evidence || [],
  };
  payload.evidenceHash = sha256Text(JSON.stringify(payload.evidence));
  return payload;
}

export function applyManifestToScenario(scenario, manifest) {
  if (!scenario || !manifest || manifest.verified !== true) throw preparationError('manifest_not_verified');
  if (manifest.dimension !== NETHER_DIMENSION) throw preparationError('manifest_dimension_mismatch');
  if (!Array.isArray(manifest.origin) || manifest.origin.length !== 3 || !manifest.origin.every(Number.isFinite)) {
    throw preparationError('manifest_origin_invalid');
  }
  scenario.origin = [...manifest.origin];
  scenario.respawn = Array.isArray(manifest.respawn) && manifest.respawn.length === 3
    ? [...manifest.respawn] : manifest.origin.map(Math.floor);
  const appliedBounds = manifest.sceneBounds?.min && manifest.sceneBounds?.max
    ? manifest.sceneBounds : manifest.bounds;
  if (appliedBounds && Array.isArray(appliedBounds.min) && Array.isArray(appliedBounds.max)) {
    scenario.bounds = { min: [...appliedBounds.min], max: [...appliedBounds.max] };
  }
  scenario.templateHash = manifest.templateHash;
  scenario.templateHashScope = manifest.templateHashScope || 'world-directory-v1';
  scenario.safeLanding = manifest.safeLanding ? { ...manifest.safeLanding } : null;
  scenario.templateEvidence = Array.isArray(manifest.evidence) ? manifest.evidence : [];
  return scenario;
}

// The prepared-template hash covers the world directory only. Server jars,
// libraries and versions are a shared dependency cache and are deliberately
// excluded so the same dependency files can be reused by every template/run.
export async function fingerprintPreparedTemplate(worldDirectory) {
  return fingerprintDirectory(worldDirectory);
}
