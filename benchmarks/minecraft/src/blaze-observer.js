const NETHER = 'minecraft:the_nether';
const OVERWORLD = 'minecraft:overworld';
const DEFAULT_PLAYER = 'Skill_Agent';
const TASK_ID = '10_blaze_rods';
const MARKER = 'blaze_rod';
const CUSTOM_DATA = 'minecraft:custom_data';
const SCORE_SEQUENCE = 'blaze_seq';
const SCORE_KILLS = 'blaze_kills';
const SCORE_PICKED = 'blaze_picked';
const FUNCTION_ROOT = 'benchmark:blaze';
const PACK_FORMAT = { min_format: [94, 1], max_format: [94, 1] };

const fail = code => Object.assign(new Error(code), { code });
const isFiniteNumber = value => (typeof value === 'number'
  || (typeof value === 'string' && value.trim() !== ''))
  && Number.isFinite(Number(value));
const unique = values => [...new Set(values)];

function assertRunId(runId) {
  if (typeof runId !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(runId)) throw fail('invalid_run_id');
  return runId;
}

function assertPlayer(player) {
  if (typeof player !== 'string' || !/^[A-Za-z0-9_]{1,16}$/.test(player)) throw fail('invalid_player');
  return player;
}

function normalizeBlockName(value) {
  if (typeof value !== 'string') return null;
  return value.trim().replace(/^minecraft:/, '').toLowerCase();
}

function normalizeDimension(value) {
  if (typeof value !== 'string') return null;
  return ({
    overworld: OVERWORLD,
    nether: NETHER,
    the_nether: NETHER,
    end: 'minecraft:the_end',
    the_end: 'minecraft:the_end',
  })[value] || value;
}

function position(value) {
  if (!Array.isArray(value) || value.length !== 3 || !value.every(isFiniteNumber)) return null;
  return value.map(Number);
}

function normalizeBounds(value) {
  if (!value) return null;
  const min = position(value.min || value[0]);
  const max = position(value.max || value[1]);
  if (!min || !max || min.some((entry, index) => entry > max[index])) return null;
  return { min, max };
}

function positionKey(value) {
  const pos = position(value);
  return pos ? pos.join(',') : null;
}

function uuidKey(value) {
  if (Array.isArray(value) && value.length === 4 && value.every(isFiniteNumber)) {
    return value.map(Number).join(',');
  }
  if (typeof value === 'string' && value.trim()) return value.trim();
  return null;
}

function positionInBounds(value, bounds, margin = 0) {
  if (!bounds) return true;
  const pos = position(value);
  if (!pos) return false;
  return pos.every((coordinate, index) => coordinate >= bounds.min[index] - margin
    && coordinate <= bounds.max[index] + margin);
}

function scoreValue(response) {
  const text = String(response ?? '').replace(/§./g, '');
  const bracket = text.match(/has\s+(-?\d+)\s+\[[^\]]+\]/);
  if (bracket) return Number(bracket[1]);
  const colon = text.match(/:\s*(-?\d+)\s*$/);
  if (colon) return Number(colon[1]);
  return null;
}

function dataPayloads(response) {
  const text = (Array.isArray(response) ? response.join('\n') : String(response ?? '')).replace(/§./g, '');
  const output = [];
  for (const line of text.split(/\r?\n/)) {
    for (const marker of ['has the following entity data:', 'has the following block data:',
      'has the following storage data:']) {
      const index = line.indexOf(marker);
      if (index >= 0) {
        output.push(line.slice(index + marker.length).trim());
        break;
      }
    }
  }
  return output;
}

function looksLikeEmptyData(response) {
  return /no matching element|no elements? matching|no such element|unable to get data|cannot find|no entity was found|none is set/i.test(String(response ?? '').replace(/§./g, ''));
}

function coerceBare(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (raw === 'null') return null;
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[bBsSlLfFdD]?$/.test(raw)) {
    return Number(raw.replace(/[bBsSlLfFdD]$/, ''));
  }
  return raw;
}

// A deliberately small SNBT parser for command readback. It covers compounds,
// lists, quoted and unquoted keys, numeric suffixes, and [I;...]/[L;...]/[B;...]
// arrays. It is exported so the integration can validate real server output.
export function parseSnbt(input) {
  const text = String(input ?? '').trim();
  let index = 0;

  const skip = () => {
    while (index < text.length && /\s/.test(text[index])) index++;
  };

  const parseQuoted = () => {
    const quote = text[index++];
    let output = '';
    while (index < text.length) {
      const character = text[index++];
      if (character === quote) return output;
      if (character !== '\\') {
        output += character;
        continue;
      }
      const escaped = text[index++];
      if (escaped === 'n') output += '\n';
      else if (escaped === 'r') output += '\r';
      else if (escaped === 't') output += '\t';
      else if (escaped === 'b') output += '\b';
      else if (escaped === 'f') output += '\f';
      else if (escaped === 'u') {
        output += String.fromCharCode(Number.parseInt(text.slice(index, index + 4), 16));
        index += 4;
      } else output += escaped;
    }
    throw fail('snbt_unterminated_string');
  };

  const parseBareValue = () => {
    const start = index;
    while (index < text.length && !/[,\]}\s]/.test(text[index])) index++;
    if (start === index) throw fail('snbt_empty_value');
    return coerceBare(text.slice(start, index));
  };

  const parseCompound = () => {
    const output = {};
    index++;
    skip();
    if (text[index] === '}') {
      index++;
      return output;
    }
    while (index < text.length) {
      skip();
      let key;
      if (text[index] === '"' || text[index] === "'") key = parseQuoted();
      else {
        const start = index;
        while (index < text.length && !/[:{}\]\s,]/.test(text[index])) index++;
        key = text.slice(start, index).trim();
      }
      if (!key) throw fail('snbt_empty_key');
      skip();
      if (text[index] !== ':') throw fail('snbt_expected_colon');
      index++;
      output[key] = parseValue();
      skip();
      if (text[index] === ',') {
        index++;
        continue;
      }
      if (text[index] === '}') {
        index++;
        return output;
      }
      throw fail('snbt_expected_comma_or_brace');
    }
    throw fail('snbt_unterminated_compound');
  };

  const parseList = () => {
    index++;
    skip();
    const prefix = text.slice(index, index + 2);
    if (/^[BIL];$/.test(prefix)) {
      index += 2;
      const output = [];
      skip();
      if (text[index] === ']') {
        index++;
        return output;
      }
      while (index < text.length) {
        skip();
        const start = index;
        while (index < text.length && !/[,\]]/.test(text[index])) index++;
        output.push(coerceBare(text.slice(start, index).trim()));
        skip();
        if (text[index] === ',') {
          index++;
          continue;
        }
        if (text[index] === ']') {
          index++;
          return output;
        }
        throw fail('snbt_expected_comma_or_bracket');
      }
      throw fail('snbt_unterminated_array');
    }
    const output = [];
    skip();
    if (text[index] === ']') {
      index++;
      return output;
    }
    while (index < text.length) {
      output.push(parseValue());
      skip();
      if (text[index] === ',') {
        index++;
        continue;
      }
      if (text[index] === ']') {
        index++;
        return output;
      }
      throw fail('snbt_expected_comma_or_bracket');
    }
    throw fail('snbt_unterminated_list');
  };

  function parseValue() {
    skip();
    const character = text[index];
    if (character === '{') return parseCompound();
    if (character === '[') return parseList();
    if (character === '"' || character === "'") return parseQuoted();
    return parseBareValue();
  }

  const parsed = parseValue();
  skip();
  if (index !== text.length) throw fail('snbt_trailing_data');
  return parsed;
}

function inventoryStacks(response) {
  const payloads = dataPayloads(response);
  if (!payloads.length) {
    if (looksLikeEmptyData(response)) return [];
    throw fail('inventory_readback_unparseable');
  }
  const parsed = parseSnbt(payloads[0]);
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.filter(entry => entry && typeof entry === 'object' && entry.id === 'minecraft:blaze_rod').map((entry, index) => ({
    stackIndex: index,
    slot: isFiniteNumber(entry.Slot) ? Number(entry.Slot) : null,
    id: typeof entry.id === 'string' ? entry.id : null,
    count: isFiniteNumber(entry.count) ? Math.max(0, Math.floor(Number(entry.count))) : 1,
    components: entry.components && typeof entry.components === 'object'
      ? entry.components : entry.tag && typeof entry.tag === 'object' ? entry.tag : {},
  }));
}

function entityList(response) {
  const payloads = dataPayloads(response);
  return payloads.map(payload => {
    try {
      const parsed = parseSnbt(payload);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }).filter(Boolean);
}

function snbtQuoted(value) {
  return JSON.stringify(String(value));
}

function datapackFileMap({ runId, player }) {
  const marker = `benchmark_blaze_drop:${snbtQuoted(MARKER)}`;
  const run = `benchmark_run:${snbtQuoted(runId)}`;
  const lootTable = {
    type: 'minecraft:entity',
    pools: [{
      bonus_rolls: 0.0,
      conditions: [{ condition: 'minecraft:killed_by_player' }],
      entries: [{
        type: 'minecraft:item',
        functions: [
          {
            add: false,
            count: { type: 'minecraft:uniform', max: 1.0, min: 0.0 },
            function: 'minecraft:set_count',
          },
          {
            count: { type: 'minecraft:uniform', max: 1.0, min: 0.0 },
            enchantment: 'minecraft:looting',
            function: 'minecraft:enchanted_count_increase',
          },
          {
            function: 'minecraft:set_custom_data',
            tag: { benchmark_blaze_drop: MARKER, benchmark_run: runId, benchmark_registered: 'no' },
          },
        ],
        name: 'minecraft:blaze_rod',
      }],
      rolls: 1.0,
    }],
    random_sequence: 'minecraft:entities/blaze',
  };
  const tickSelector = `@e[type=minecraft:item,nbt={Item:{id:"minecraft:blaze_rod",components:{"${CUSTOM_DATA}":{${marker},${run},benchmark_registered:"no"}}}},tag=!benchmark_blaze_registered]`;
  const tick = `execute in ${NETHER} as ${tickSelector} run function ${FUNCTION_ROOT}/register_drop\n`;
  const register = [
    'tag @s add benchmark_blaze_registered',
    `execute if data entity @s Item.components."${CUSTOM_DATA}"{benchmark_registered:"no"} run function ${FUNCTION_ROOT}/assign_drop`,
    '',
  ].join('\n');
  const assign = [
    `scoreboard players add #drop_seq ${SCORE_SEQUENCE} 1`,
    `data modify entity @s Item.components."${CUSTOM_DATA}" merge value {benchmark_registered:"yes",benchmark_drop_id:0,benchmark_drop_count:1,benchmark_drop_dimension:${snbtQuoted(NETHER)},benchmark_kill_count:0}`,
    `execute store result entity @s Item.components."${CUSTOM_DATA}".benchmark_drop_id int 1 run scoreboard players get #drop_seq ${SCORE_SEQUENCE}`,
    `execute store result entity @s Item.components."${CUSTOM_DATA}".benchmark_drop_count int 1 run data get entity @s Item.count`,
    `data modify entity @s Item.components."${CUSTOM_DATA}".benchmark_drop_uuid set from entity @s UUID`,
    `data modify entity @s Item.components."${CUSTOM_DATA}".benchmark_drop_pos set from entity @s Pos`,
    `data modify entity @s Item.components."${CUSTOM_DATA}".benchmark_player_pos set from entity ${player} Pos`,
    `execute store result entity @s Item.components."${CUSTOM_DATA}".benchmark_kill_count int 1 run scoreboard players get ${player} ${SCORE_KILLS}`,
    '',
  ].join('\n');
  const load = [
    `scoreboard objectives add ${SCORE_SEQUENCE} dummy`,
    `scoreboard objectives add ${SCORE_KILLS} minecraft.killed:minecraft.blaze`,
    `scoreboard objectives add ${SCORE_PICKED} minecraft.picked_up:minecraft.blaze_rod`,
    '',
  ].join('\n');
  return {
    'pack.mcmeta': JSON.stringify({ pack: { ...PACK_FORMAT, description: 'Blaze rod drop provenance' } }, null, 2),
    'data/minecraft/loot_table/entities/blaze.json': JSON.stringify(lootTable, null, 2),
    'data/minecraft/tags/function/tick.json': JSON.stringify({ values: [`${FUNCTION_ROOT}/tick`] }, null, 2),
    'data/minecraft/tags/function/load.json': JSON.stringify({ values: [`${FUNCTION_ROOT}/load`] }, null, 2),
    [`data/benchmark/function/blaze/tick.mcfunction`]: tick,
    [`data/benchmark/function/blaze/register_drop.mcfunction`]: register,
    [`data/benchmark/function/blaze/assign_drop.mcfunction`]: assign,
    [`data/benchmark/function/blaze/load.mcfunction`]: load,
  };
}

export function blazeDatapackFiles({ runId, player = DEFAULT_PLAYER } = {}) {
  assertRunId(runId);
  assertPlayer(player);
  return datapackFileMap({ runId, player });
}

function normalizeFortress(fortress) {
  if (!fortress || typeof fortress !== 'object') return null;
  // config.templateManifest.nether_fortress is normally passed directly. Accept
  // {manifest:{...}} as well so the observer can be wired without an adapter.
  const source = fortress.manifest && typeof fortress.manifest === 'object' ? fortress.manifest : fortress;
  const templateBounds = normalizeBounds(source.bounds);
  const pieceBounds = normalizeBounds(source.fortress?.bounds || source.structureBounds);
  const origin = position(source.origin)
    || position(source.safeOrigin?.origin)
    || position(source.safeOrigin);
  const sentinels = [];
  if (Array.isArray(source.sentinelBlocks)) {
    for (const entry of source.sentinelBlocks) {
      const pos = position(entry?.pos);
      const name = normalizeBlockName(entry?.name);
      if (pos && name) sentinels.push({
        pos,
        name,
        dimension: normalizeDimension(entry?.dimension) || NETHER,
        role: 'declared_sentinel',
      });
    }
  }
  const sample = source.fortress?.blockSample;
  if (sample && position(sample.pos)) {
    const name = normalizeBlockName(sample.block || sample.name);
    if (name) sentinels.push({
      pos: position(sample.pos),
      name,
      dimension: NETHER,
      role: 'fortress_sample',
    });
  }
  const blazeArea = source.blazeArea;
  if (blazeArea && position(blazeArea.pos)
    && Array.isArray(blazeArea.entityIds)
    && blazeArea.entityIds.some(id => /blaze/i.test(String(id)))) {
    sentinels.push({
      pos: position(blazeArea.pos),
      name: 'spawner',
      dimension: NETHER,
      role: 'blaze_spawner',
    });
  }
  const deduped = [];
  const seen = new Set();
  for (const sentinel of sentinels) {
    const key = `${positionKey(sentinel.pos)}:${sentinel.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(sentinel);
  }
  return {
    verified: source.verified === true,
    templateHash: typeof source.templateHash === 'string' ? source.templateHash : null,
    structureId: source.fortress?.structure || source.structureId || source.structure || 'minecraft:fortress',
    dimension: normalizeDimension(source.dimension || source.fortress?.dimension) || NETHER,
    origin,
    // The piece bounds are the real fortress extent. The top-level manifest
    // bounds also cover the safe landing area and are kept for auditing.
    bounds: pieceBounds || templateBounds,
    pieceBounds,
    templateBounds,
    sentinels: deduped,
    safeOrigin: position(source.safeOrigin?.origin) || position(source.safeOrigin) || origin,
    raw: source,
  };
}

export function createBlazeObserver({
  runId,
  player = DEFAULT_PLAYER,
  command,
  readBlock = null,
  call = null,
  evidence = null,
  now = null,
  startedAtMs = null,
  fortress = null,
  installDatapack = null,
  requireDatapack = true,
  requireFortressTemplate = true,
  requireFortressAdvancement = true,
  requireTravel = false,
  requireDropInFortress = true,
  rejectReissuedDrops = true,
  requireEntityLifecycle = false,
  requirePickupStat = true,
  fortressMargin = 8,
  scanDropEntities = true,
  includeRaw = false,
  logger = null,
} = {}) {
  if (typeof command !== 'function') throw fail('command_required');
  assertRunId(runId);
  assertPlayer(player);
  const clockInjected = typeof now === 'function' || isFiniteNumber(startedAtMs);
  const clock = typeof now === 'function'
    ? now
    : () => (isFiniteNumber(startedAtMs) ? Date.now() - Number(startedAtMs) : Date.now());
  const normalizedFortress = normalizeFortress(fortress);
  const warnings = [];
  if (!clockInjected) warnings.push('wall_clock_atMs');
  // evidence may be a pull source (array or zero-argument function) or a push
  // sink (function with one declared parameter). Supporting both keeps the
  // observer compatible with the shared runner's evidence collector and with
  // the standalone readback integrations.
  const evidenceSource = Array.isArray(evidence)
    ? () => evidence
    : typeof evidence === 'function' && evidence.length === 0 ? evidence : null;
  const evidenceSink = typeof evidence === 'function' && evidence.length >= 1 ? evidence : null;
  const errors = [];
  const drops = new Map();
  const pickupEvents = new Map();
  const emittedPickups = new Map();
  let prepared = false;
  let prepareResult = null;
  let datapackProbe = 'unprobed';
  let datapackInstalled = false;
  let killBaseline = 0;
  let killCount = 0;
  let pickedBaseline = 0;
  let pickedCount = 0;
  let lastInventoryStacks = [];
  let lastInventory = null;
  let lastCounts = null;
  let fortressEvent = null;
  let fortressStatus = normalizedFortress?.verified ? 'unvisited' : 'template_unverified';
  let fortressSentinels = [];
  let lastObservedAtMs = null;
  let inventoryReadFailed = false;
  let killAvailable = true;
  let killReadFailed = false;
  let pickedAvailable = true;
  let pickedReadFailed = false;
  let lastInventoryResponse = null;
  let lastDropResponse = null;

  const log = message => {
    if (typeof logger === 'function') logger(message);
  };

  const run = async text => command(text);

  const emitEvidence = event => {
    if (!evidenceSink) return;
    try {
      evidenceSink(event);
    } catch {
      warnings.push('evidence_sink_failed');
    }
  };

  const readKillCount = async () => {
    const response = await run(`scoreboard players get ${player} ${SCORE_KILLS}`);
    const value = scoreValue(response);
    if (value !== null) {
      killAvailable = true;
      killReadFailed = false;
      return value;
    }
    if (/none is set/i.test(String(response))) {
      killAvailable = true;
      killReadFailed = false;
      return 0;
    }
    throw fail('kill_score_unreadable');
  };

  const readPickedCount = async () => {
    const response = await run(`scoreboard players get ${player} ${SCORE_PICKED}`);
    const value = scoreValue(response);
    if (value !== null) {
      pickedAvailable = true;
      pickedReadFailed = false;
      return value;
    }
    if (/none is set/i.test(String(response))) {
      pickedAvailable = true;
      pickedReadFailed = false;
      return 0;
    }
    throw fail('pickup_score_unreadable');
  };

  const readInventory = async () => {
    lastInventoryResponse = await run(`data get entity ${player} Inventory[{id:"minecraft:blaze_rod"}]`);
    return inventoryStacks(lastInventoryResponse);
  };

  const dropArea = bounds => {
    if (!bounds) return '';
    const [minX, minY, minZ] = bounds.min;
    const [maxX, maxY, maxZ] = bounds.max;
    return `,x=${minX},y=${minY},z=${minZ},dx=${Math.max(1, maxX - minX + 0.001)},dy=${Math.max(1, maxY - minY + 0.001)},dz=${Math.max(1, maxZ - minZ + 0.001)}`;
  };

  const readDrops = async () => {
    const area = dropArea(normalizedFortress?.bounds);
    lastDropResponse = await run(`execute in ${NETHER} as @e[type=minecraft:item,nbt={Item:{id:"minecraft:blaze_rod"}}${area},limit=64] run data get entity @s`);
    return entityList(lastDropResponse);
  };

  const checkBlockSentinel = async sentinel => {
    if (readBlock) {
      const probes = [
        () => readBlock(sentinel.pos, { dimension: sentinel.dimension, probe: sentinel.name, role: sentinel.role }),
        () => readBlock(sentinel.pos, sentinel.dimension),
      ];
      for (const probe of probes) {
        try {
          const result = await probe();
          const name = typeof result === 'string' ? result : result?.name || result?.block || result?.id;
          if (normalizeBlockName(name) === sentinel.name) return true;
          if (result !== undefined && result !== null) break;
        } catch {
          // Try the next readBlock signature, then the command readback.
        }
      }
    }
    const response = await run(`execute in ${sentinel.dimension || NETHER} if block ${sentinel.pos.join(' ')} minecraft:${sentinel.name}`);
    return /Test passed/i.test(String(response));
  };

  const checkAdvancement = async advancement => {
    try {
      const response = await run(`execute in ${NETHER} if entity @a[name=${player},advancements={${advancement}=true}]`);
      return /Test passed/i.test(String(response));
    } catch {
      return false;
    }
  };

  const checkBounds = async () => {
    if (!normalizedFortress?.bounds) return { ok: false, declared: false };
    const [minX, minY, minZ] = normalizedFortress.bounds.min;
    const [maxX, maxY, maxZ] = normalizedFortress.bounds.max;
    const selector = `@a[name=${player},dimension=${NETHER},x=${minX},y=${minY},z=${minZ},dx=${Math.max(1, maxX - minX + 0.001)},dy=${Math.max(1, maxY - minY + 0.001)},dz=${Math.max(1, maxZ - minZ + 0.001)}]`;
    let response;
    try {
      response = await run(`execute in ${NETHER} if entity ${selector}`);
    } catch {
      response = await run(`execute in ${NETHER} if entity @a[name=${player},x=${minX},y=${minY},z=${minZ},dx=${Math.max(1, maxX - minX + 0.001)},dy=${Math.max(1, maxY - minY + 0.001)},dz=${Math.max(1, maxZ - minZ + 0.001)}]`);
    }
    return { ok: /Test passed/i.test(String(response)), declared: true };
  };

  const ingestExternalEvidence = list => {
    if (!Array.isArray(list)) return;
    for (const event of list) {
      if (!event || event.runId !== runId) continue;
      if (event.kind === 'fortress_visited' && !fortressEvent && normalizedFortress?.verified
        && fortressSentinels.every(sentinel => sentinel.ok)) {
        const atMs = isFiniteNumber(event.atMs) ? Number(event.atMs) : clock();
        fortressEvent = {
          evidenceId: `blaze:${runId}:fortress_visited`,
          runId,
          atMs,
          detectedAtMs: atMs,
          observedAtMs: atMs,
          kind: 'fortress_visited',
          count: 1,
          source: event.source === 'server_advancement' ? 'server_advancement' : 'server_world_readback',
          advancement: typeof event.advancement === 'string' ? event.advancement : undefined,
          external: true,
          evidence: { ingestedFrom: 'injected_evidence', sourceAtMs: atMs },
        };
        fortressStatus = 'visited';
        emitEvidence(fortressEvent);
      }
    }
  };

  const prepare = async ({ install = installDatapack } = {}) => {
    if (prepared) return prepareResult;
    const files = blazeDatapackFiles({ runId, player });
    if (typeof install === 'function') {
      await install(files, { runId, player, taskId: TASK_ID });
      datapackInstalled = true;
      // A datapack written after the server has started is not active until a
      // reload. The preferred integration still writes before server start.
      try {
        await run('reload');
      } catch {
        warnings.push('datapack_reload_failed');
      }
    }
    for (const text of [
      `scoreboard objectives add ${SCORE_SEQUENCE} dummy`,
      `scoreboard objectives add ${SCORE_KILLS} minecraft.killed:minecraft.blaze`,
      `scoreboard objectives add ${SCORE_PICKED} minecraft.picked_up:minecraft.blaze_rod`,
    ]) {
      try {
        await run(text);
      } catch (error) {
        if (!/already exists/i.test(String(error?.message || ''))) warnings.push(`objective_setup_failed:${text.split(' ')[2]}`);
      }
    }
    try {
      killBaseline = await readKillCount();
      killCount = killBaseline;
    } catch {
      killBaseline = 0;
      killCount = 0;
      killAvailable = false;
      warnings.push('kill_objective_unavailable');
    }
    try {
      pickedBaseline = await readPickedCount();
      pickedCount = pickedBaseline;
    } catch {
      pickedBaseline = 0;
      pickedCount = 0;
      pickedAvailable = false;
      warnings.push('pickup_objective_unavailable');
    }
    if (requirePickupStat && !pickedAvailable) throw fail('pickup_objective_unavailable');
    try {
      await run(`function ${FUNCTION_ROOT}/load`);
    } catch {
      warnings.push('datapack_load_function_failed');
    }
    try {
      // Use the function command directly. `execute if function` fails when the
      // tick body has no matching drops, which would falsely report a missing
      // datapack; a direct function call only fails when the function is absent.
      await run(`function ${FUNCTION_ROOT}/tick`);
      datapackProbe = 'loaded';
    } catch {
      try {
        const response = await run(`execute if function ${FUNCTION_ROOT}/tick`);
        datapackProbe = /Test (passed|failed)/i.test(String(response)) ? 'loaded' : 'failed';
      } catch {
        datapackProbe = 'failed';
      }
    }
    if (requireDatapack && datapackProbe !== 'loaded') throw fail('datapack_probe_failed');
    if (normalizedFortress) {
      if (normalizedFortress.dimension !== NETHER) throw fail('fortress_dimension_mismatch');
      if (requireFortressTemplate) {
        if (!normalizedFortress.verified || !normalizedFortress.templateHash) throw fail('fortress_template_unverified');
        if (!normalizedFortress.bounds) throw fail('fortress_bounds_missing');
        if (requireTravel && normalizedFortress.origin && positionInBounds(normalizedFortress.origin, normalizedFortress.bounds, 0)) {
          throw fail('fortress_origin_inside_bounds');
        }
        if (!requireTravel && normalizedFortress.origin
          && positionInBounds(normalizedFortress.origin, normalizedFortress.bounds, 0)) {
          warnings.push('fortress_origin_inside_bounds');
        }
        if (!normalizedFortress.sentinels.length) warnings.push('fortress_sentinel_missing');
        for (const sentinel of normalizedFortress.sentinels) {
          const ok = await checkBlockSentinel(sentinel);
          fortressSentinels.push({ ...sentinel, ok });
          if (!ok) throw fail(`fortress_sentinel_mismatch:${positionKey(sentinel.pos)}`);
        }
      } else {
        warnings.push('fortress_template_not_required');
      }
    } else if (requireFortressTemplate) {
      throw fail('fortress_template_missing');
    }
    if (evidenceSource) {
      try {
        const external = await evidenceSource();
        ingestExternalEvidence(Array.isArray(external) ? external : external?.events);
      } catch {
        warnings.push('external_evidence_unavailable');
      }
    }
    prepared = true;
    prepareResult = {
      ok: true,
      runId,
      player,
      datapackInstalled,
      datapackProbe,
      datapackFiles: Object.keys(files),
      killBaseline,
      pickupBaseline: pickedBaseline,
      pickupStatAvailable: pickedAvailable,
      fortress: normalizedFortress ? {
        verified: normalizedFortress.verified,
        templateHash: normalizedFortress.templateHash,
        origin: normalizedFortress.origin,
        bounds: normalizedFortress.bounds,
        pieceBounds: normalizedFortress.pieceBounds,
        templateBounds: normalizedFortress.templateBounds,
        sentinels: fortressSentinels,
      } : null,
      warnings: unique(warnings),
    };
    log(`blaze observer prepared: ${runId}`);
    return prepareResult;
  };

  const updateDrops = (entities, atMs) => {
    const seen = new Set();
    for (const entity of entities) {
      const item = entity.Item && typeof entity.Item === 'object' ? entity.Item : entity.item;
      if (!item || item.id !== 'minecraft:blaze_rod') continue;
      const components = item.components && typeof item.components === 'object'
        ? item.components : item.tag && typeof item.tag === 'object' ? item.tag : {};
      const custom = components[CUSTOM_DATA];
      if (!custom || custom.benchmark_blaze_drop !== MARKER) continue;
      if (custom.benchmark_run !== runId) {
        warnings.push('foreign_run_drop_entity');
        continue;
      }
      const dropUuid = uuidKey(custom.benchmark_drop_uuid) || uuidKey(entity.UUID);
      if (!dropUuid) continue;
      const entityUuid = uuidKey(entity.UUID);
      // The original loot item entity carries benchmark_drop_uuid. A different
      // current entity UUID means the stack was re-issued into the world (for
      // example, the player dropped it again or a command copied it). Do not
      // treat that re-issued entity as a fresh kill drop.
      const reissued = !!(entityUuid && dropUuid && entityUuid !== dropUuid);
      const rawDropId = Number(custom.benchmark_drop_id);
      const dropId = Number.isInteger(rawDropId) && rawDropId > 0 ? rawDropId : null;
      const rawCount = isFiniteNumber(item.count) ? item.count : item.Count;
      const count = isFiniteNumber(rawCount) ? Math.max(1, Math.floor(Number(rawCount))) : 1;
      const declaredCount = isFiniteNumber(custom.benchmark_drop_count)
        ? Math.max(1, Math.floor(Number(custom.benchmark_drop_count))) : null;
      const killCountAtDrop = isFiniteNumber(custom.benchmark_kill_count)
        ? Number(custom.benchmark_kill_count) : null;
      const existing = drops.get(dropUuid);
      if (existing) {
        existing.lastSeenAtMs = atMs;
        existing.count = Math.max(existing.count, count);
        if (declaredCount !== null) {
          existing.declaredCount = existing.declaredCount === null
            ? declaredCount : Math.min(existing.declaredCount, declaredCount);
        }
        existing.dropId = existing.dropId ?? dropId;
        existing.pos = existing.pos || position(entity.Pos);
        existing.entityUuid = entityUuid;
        existing.killCountAtDrop = existing.killCountAtDrop ?? killCountAtDrop;
        if (reissued) {
          existing.reissued = true;
          existing.reissuedAtMs = atMs;
          warnings.push('player_reissued_drop_entity');
        }
        existing.status = 'present';
      } else {
        drops.set(dropUuid, {
          dropUuid,
          dropId,
          entityUuid,
          count,
          declaredCount,
          firstSeenAtMs: atMs,
          lastSeenAtMs: atMs,
          pos: position(entity.Pos),
          killCountAtDrop,
          reissued,
          reissuedAtMs: reissued ? atMs : null,
          status: 'present',
          source: 'server_world_readback',
        });
        if (reissued) warnings.push('player_reissued_drop_entity');
      }
      seen.add(dropUuid);
    }
    for (const [dropUuid, drop] of drops) {
      if (seen.has(dropUuid)) continue;
      if (drop.status === 'present') {
        drop.status = 'missing';
        drop.missingAtMs = atMs;
      }
    }
  };

  const checkFortress = async (atMs, dimension = null) => {
    if (fortressEvent) return;
    if (dimension && dimension !== NETHER) {
      fortressStatus = 'not_in_nether';
      return;
    }
    if (!normalizedFortress || !normalizedFortress.verified) {
      fortressStatus = 'template_unverified';
      return;
    }
    const bench = await checkAdvancement(`benchmark:${TASK_ID}/find_fortress`);
    const vanilla = bench ? false : await checkAdvancement('minecraft:nether/find_fortress');
    if (!bench && !vanilla && requireFortressAdvancement) {
      fortressStatus = 'unvisited';
      return;
    }
    const bounds = await checkBounds();
    if (!bench && !vanilla && !bounds.declared) {
      fortressStatus = 'bounds_missing';
      return;
    }
    if (bounds.declared && !bounds.ok) {
      // The server advancement already proves the player stood inside a real
      // fortress structure. Moving outside the declared box afterwards must not
      // erase that proof, so the event latches and the mismatch stays auditable.
      if (!bench && !vanilla) {
        fortressStatus = 'bounds_check_failed';
        return;
      }
      warnings.push('fortress_bounds_check_failed_after_advancement');
    }
    fortressEvent = {
      evidenceId: `blaze:${runId}:fortress_visited`,
      runId,
      atMs,
      detectedAtMs: atMs,
      observedAtMs: atMs,
      kind: 'fortress_visited',
      count: 1,
      source: bench || vanilla ? 'server_advancement' : 'server_world_readback',
      advancement: bench ? `benchmark:${TASK_ID}/find_fortress` : vanilla ? 'minecraft:nether/find_fortress' : undefined,
      dimension: NETHER,
      structure: normalizedFortress.structureId,
      templateHash: normalizedFortress.templateHash,
      bounds: normalizedFortress.bounds,
      templateBounds: normalizedFortress.templateBounds,
      originInsideBounds: normalizedFortress.origin
        ? positionInBounds(normalizedFortress.origin, normalizedFortress.bounds, 0) : null,
      boundsCheck: bounds.declared ? (bounds.ok ? 'passed' : 'failed') : 'not_declared',
      sentinelCheck: fortressSentinels.length
        ? (fortressSentinels.every(sentinel => sentinel.ok) ? 'passed' : 'failed') : 'not_declared',
      evidence: {
        advancementChecked: true,
        sentinels: fortressSentinels,
      },
    };
    fortressStatus = 'visited';
    emitEvidence(fortressEvent);
  };

  const reconcileInventory = (stacks, atMs, counts) => {
    pickupEvents.clear();
    const next = new Map();
    const inventory = {
      stacks: stacks.length,
      marked: 0,
      unmarked: 0,
      foreign: 0,
      invalid: 0,
      reissued: 0,
      lifecycleMissing: 0,
      pickupStatMismatch: 0,
      outsideFortress: 0,
      noKill: 0,
      credited: 0,
    };
    for (const stack of stacks) {
      const custom = stack.components[CUSTOM_DATA];
      const count = Math.max(0, Number(stack.count) || 0);
      if (!custom || custom.benchmark_blaze_drop !== MARKER) {
        inventory.unmarked += count;
        continue;
      }
      inventory.marked += count;
      if (custom.benchmark_run !== runId) {
        inventory.foreign += count;
        continue;
      }
      const dropId = Number(custom.benchmark_drop_id);
      const dropUuid = uuidKey(custom.benchmark_drop_uuid);
      if (!Number.isInteger(dropId) || dropId <= 0 || !dropUuid) {
        inventory.invalid += count;
        continue;
      }
      const killCountAtDrop = isFiniteNumber(custom.benchmark_kill_count)
        ? Number(custom.benchmark_kill_count) : null;
      const declaredCount = isFiniteNumber(custom.benchmark_drop_count)
        ? Math.max(1, Math.floor(Number(custom.benchmark_drop_count))) : null;
      if (requireDropInFortress && normalizedFortress?.bounds
        && (!positionInBounds(custom.benchmark_drop_pos, normalizedFortress.bounds, fortressMargin)
          || (custom.benchmark_player_pos !== undefined
            && !positionInBounds(custom.benchmark_player_pos, normalizedFortress.bounds, fortressMargin)))) {
        inventory.outsideFortress += count;
        continue;
      }
      if (!killAvailable || killReadFailed || killCount - killBaseline <= 0) {
        inventory.noKill += count;
        continue;
      }
      if (killCountAtDrop === null || killCountAtDrop <= killBaseline || killCountAtDrop > killCount) {
        inventory.noKill += count;
        continue;
      }
      const key = String(dropId);
      const current = next.get(key);
      if (current) {
        if (current.dropUuid !== dropUuid) {
          warnings.push('duplicate_drop_id_with_different_uuid');
          inventory.invalid += current.count + count;
          next.delete(key);
          continue;
        }
        current.count += count;
        if (declaredCount !== null) {
          current.maxCount = current.maxCount === null
            ? declaredCount : Math.min(current.maxCount, declaredCount);
        }
        current.stackIndexes.push(stack.stackIndex);
        current.slots.push(stack.slot ?? stack.stackIndex);
      } else {
        next.set(key, {
          dropId,
          dropUuid,
          count,
          maxCount: declaredCount,
          stackIndexes: [stack.stackIndex],
          slots: [stack.slot ?? stack.stackIndex],
          custom,
        });
      }
    }
    for (const [key, entry] of next) {
      const ledger = drops.get(entry.dropUuid);
      let count = entry.count;
      if (rejectReissuedDrops && ledger?.reissued) {
        inventory.reissued += count;
        continue;
      }
      let pickupProof = ledger
        ? (ledger.status === 'missing' ? 'entity_lifecycle' : 'entity_still_present')
        : 'inventory_identity';
      if (requireEntityLifecycle && pickupProof !== 'entity_lifecycle') {
        inventory.lifecycleMissing += count;
        warnings.push('entity_lifecycle_required');
        continue;
      }
      if (entry.maxCount !== null && count > entry.maxCount) {
        warnings.push('inventory_count_exceeds_drop_count');
        count = entry.maxCount;
      }
      if (ledger) {
        if (ledger.dropId !== null && ledger.dropId !== entry.dropId) {
          warnings.push('drop_ledger_id_mismatch');
          inventory.invalid += count;
          continue;
        }
        const ledgerMax = ledger.declaredCount ?? ledger.count;
        if (count > ledgerMax) {
          warnings.push('inventory_count_exceeds_drop_entity');
          count = ledgerMax;
        }
      }
      if (count <= 0) continue;
      inventory.credited += count;
      const event = {
        evidenceId: `blaze:${runId}:pickup:${entry.dropId}`,
        runId,
        atMs,
        observedAtMs: atMs,
        kind: 'pickup',
        item: 'blaze_rod',
        count,
        source: 'server_world_readback',
        dropProvenance: true,
        dropId: entry.dropId,
        dropUuid: entry.dropUuid,
        dropEntityUuid: entry.dropUuid,
        runMarker: entry.custom.benchmark_run,
        dimension: NETHER,
        dropPos: position(entry.custom.benchmark_drop_pos),
        playerPos: position(entry.custom.benchmark_player_pos),
        killCountAtDrop: isFiniteNumber(entry.custom.benchmark_kill_count)
          ? Number(entry.custom.benchmark_kill_count) : null,
        killCountAtRead: killCount,
        killDelta: killCount - killBaseline,
        dropCount: entry.maxCount,
        pickupProof,
        inventory: {
          path: 'Inventory',
          component: CUSTOM_DATA,
          stackIndexes: entry.stackIndexes,
          slots: entry.slots,
        },
        dropEntity: ledger ? {
          firstSeenAtMs: ledger.firstSeenAtMs,
          lastSeenAtMs: ledger.lastSeenAtMs,
          missingAtMs: ledger.missingAtMs ?? null,
          observedCount: ledger.count,
          declaredCount: ledger.declaredCount,
          reissued: ledger.reissued === true,
          reissuedAtMs: ledger.reissuedAtMs ?? null,
          status: ledger.status,
        } : null,
      };
      pickupEvents.set(key, event);
    }
    const pickedDelta = pickedAvailable && !pickedReadFailed ? pickedCount - pickedBaseline : null;
    if (requirePickupStat && (pickedDelta === null || pickedDelta < inventory.credited)) {
      // A server-assigned drop id in the inventory is not enough if the player
      // never actually picked up that many blaze rods. Container-only retrieval,
      // hopper transfer, or duplication would show credited > pickedDelta.
      inventory.pickupStatMismatch = inventory.credited;
      inventory.credited = 0;
      pickupEvents.clear();
    } else {
      for (const event of pickupEvents.values()) {
        const previous = emittedPickups.get(event.evidenceId);
        if (!previous || previous.count !== event.count || previous.dropUuid !== event.dropUuid) {
          emittedPickups.set(event.evidenceId, { count: event.count, dropUuid: event.dropUuid });
          emitEvidence({ ...event, replace: true });
        }
      }
    }
    lastInventoryStacks = stacks;
    lastInventory = inventory;
    lastCounts = counts;
    return inventory;
  };

  const verdict = ({ counts = lastCounts, dimension = null, atMs = lastObservedAtMs } = {}) => {
    const reasons = [];
    if (!fortressEvent) reasons.push(fortressStatus === 'visited' ? 'fortress_event_missing' : 'fortress_not_visited');
    if (!killAvailable || killReadFailed) reasons.push('kill_score_unverified');
    if (requirePickupStat && (!pickedAvailable || pickedReadFailed)) reasons.push('pickup_score_unverified');
    if (killCount - killBaseline <= 0) reasons.push('no_blaze_kill_delta');
    if (inventoryReadFailed) reasons.push('inventory_readback_failed');
    if (!prepared) reasons.push('observer_not_prepared');
    let credited = 0;
    for (const event of pickupEvents.values()) credited += event.count;
    const pickedDelta = pickedAvailable && !pickedReadFailed ? pickedCount - pickedBaseline : null;
    if (requirePickupStat && pickedDelta !== null && pickedDelta < credited) {
      reasons.push('pickup_stat_below_credited');
    }
    if (credited < 8) reasons.push('credited_below_eight');
    if (dimension && dimension !== NETHER) reasons.push('not_in_nether');
    const rawApiCount = counts && (counts.blaze_rod ?? counts['minecraft:blaze_rod']);
    const apiCount = isFiniteNumber(rawApiCount) ? Number(rawApiCount) : null;
    const inventoryCount = apiCount === null ? credited : apiCount;
    if (inventoryCount < 8) reasons.push('inventory_below_eight');
    return {
      outcome: reasons.length === 0 && credited >= 8 && inventoryCount >= 8
        ? 'success' : (fortressEvent || credited > 0 ? 'unverified' : 'pending'),
      reasons,
      ok: reasons.length === 0 && credited >= 8 && inventoryCount >= 8,
      taskId: TASK_ID,
      runId,
      atMs,
      fortress: fortressEvent,
      kill: {
        baseline: killBaseline,
        current: killCount,
        delta: killCount - killBaseline,
        verified: killAvailable && !killReadFailed,
      },
      pickupStat: {
        baseline: pickedBaseline,
        current: pickedCount,
        delta: pickedAvailable && !pickedReadFailed ? pickedCount - pickedBaseline : null,
        verified: pickedAvailable && !pickedReadFailed,
      },
      inventory: {
        apiCount,
        readbackMarked: credited,
        credited,
        pickupBaseline: pickedBaseline,
        pickupCurrent: pickedCount,
        pickupDelta: pickedDelta,
        pickupStatMismatch: lastInventory?.pickupStatMismatch ?? 0,
      },
      pickups: [...pickupEvents.values()],
      warnings: unique(warnings),
      errors: unique(errors),
      datapackProbe,
      datapackInstalled,
    };
  };

  const collect = async ({ counts = null, dimension = null, atMs = null, final = false } = {}) => {
    if (!prepared) throw fail('observer_not_prepared');
    const observedAtMs = isFiniteNumber(atMs) ? Number(atMs) : clock();
    const localErrors = [];
    try {
      killCount = await readKillCount();
    } catch {
      killReadFailed = true;
      localErrors.push('kill_score_read_failed');
      errors.push('kill_score_read_failed');
    }
    try {
      pickedCount = await readPickedCount();
    } catch {
      pickedReadFailed = true;
      localErrors.push('pickup_score_read_failed');
      errors.push('pickup_score_read_failed');
    }
    // Belt-and-suspenders registration: if the tick tag was not merged, this
    // single function call still registers drops that are still on the ground.
    try {
      await run(`function ${FUNCTION_ROOT}/tick`);
    } catch {
      warnings.push('drop_tick_function_failed');
    }
    let observedDimension = normalizeDimension(dimension);
    if (!observedDimension && typeof call === 'function') {
      try {
        const status = await call('status');
        observedDimension = normalizeDimension(status?.dimension);
      } catch {
        warnings.push('status_fallback_failed');
      }
    }
    let stacks = [];
    inventoryReadFailed = false;
    try {
      stacks = await readInventory();
    } catch {
      inventoryReadFailed = true;
      localErrors.push('inventory_readback_failed');
      errors.push('inventory_readback_failed');
      if (typeof call === 'function') {
        try {
          const inventory = await call('inventory');
          if (inventory && isFiniteNumber(inventory.items?.length)) {
            warnings.push('inventory_custom_data_unavailable');
          }
        } catch {
          warnings.push('inventory_api_fallback_failed');
        }
      }
    }
    if (scanDropEntities) {
      try {
        updateDrops(await readDrops(), observedAtMs);
      } catch {
        localErrors.push('drop_scan_failed');
        warnings.push('drop_scan_failed');
      }
    }
    try {
      await checkFortress(observedAtMs, observedDimension);
    } catch {
      localErrors.push('fortress_check_failed');
      warnings.push('fortress_check_failed');
    }
    const inventory = reconcileInventory(stacks, observedAtMs, counts);
    lastObservedAtMs = observedAtMs;
    if (final && inventoryReadFailed) warnings.push('final_inventory_readback_failed');
    const result = verdict({ counts, dimension: observedDimension, atMs: observedAtMs });
    return {
      atMs: observedAtMs,
      events: takeEvidence(),
      snapshot: snapshot(),
      verdict: result,
      errors: localErrors,
    };
  };

  const takeEvidence = () => {
    // The evaluator consumes this array in order. fortress_visited is detected
    // before pickups are reconciled in the same observe pass, so keeping it
    // first preserves the required stage order without fabricating atMs=0.
    const pickups = [...pickupEvents.values()]
      .sort((left, right) => left.atMs - right.atMs || left.dropId - right.dropId);
    return fortressEvent ? [fortressEvent, ...pickups] : pickups;
  };

  const snapshot = () => {
    const inventory = {
      ...(lastInventory || {
        marked: 0,
        unmarked: 0,
        foreign: 0,
        invalid: 0,
        reissued: 0,
        lifecycleMissing: 0,
        pickupStatMismatch: 0,
        outsideFortress: 0,
        noKill: 0,
        credited: 0,
      }),
      stacks: lastInventoryStacks.map(stack => ({
        stackIndex: stack.stackIndex,
        slot: stack.slot,
        id: stack.id,
        count: stack.count,
        custom: stack.components[CUSTOM_DATA] || null,
      })),
    };
    return {
      runId,
      player,
      prepared,
      datapack: {
        installed: datapackInstalled,
        probe: datapackProbe,
        files: Object.keys(datapackFileMap({ runId, player })),
      },
      kill: {
        baseline: killBaseline,
        current: killCount,
        delta: killCount - killBaseline,
        verified: killAvailable && !killReadFailed,
      },
      fortress: {
        status: fortressStatus,
        event: fortressEvent,
        template: normalizedFortress ? {
          verified: normalizedFortress.verified,
          templateHash: normalizedFortress.templateHash,
          origin: normalizedFortress.origin,
          bounds: normalizedFortress.bounds,
          pieceBounds: normalizedFortress.pieceBounds,
          templateBounds: normalizedFortress.templateBounds,
          safeOrigin: normalizedFortress.safeOrigin,
          sentinels: fortressSentinels,
        } : null,
      },
      inventory,
      drops: [...drops.values()],
      pickups: [...pickupEvents.values()],
      warnings: unique(warnings),
      errors: unique(errors),
      lastObservedAtMs,
      raw: includeRaw ? { inventory: lastInventoryResponse, drops: lastDropResponse } : undefined,
    };
  };

  return {
    runId,
    player,
    prepare,
    collect,
    takeEvidence,
    snapshot,
    verdict,
    readKillCount,
    readInventory,
    readDrops,
    get prepared() { return prepared; },
    get fortress() { return normalizedFortress; },
    get fortressEvent() { return fortressEvent; },
    get warnings() { return [...warnings]; },
    get errors() { return [...errors]; },
    get killBaseline() { return killBaseline; },
    get killCount() { return killCount; },
    get killVerified() { return killAvailable && !killReadFailed; },
    get pickupVerified() { return pickedAvailable && !pickedReadFailed && pickedCount - pickedBaseline >= 0; },
  };
}

export const BLAZE_OBSERVER = {
  taskId: TASK_ID,
  defaultPlayer: DEFAULT_PLAYER,
  dimension: NETHER,
  marker: MARKER,
  customDataComponent: CUSTOM_DATA,
  scoreSequence: SCORE_SEQUENCE,
  scoreKills: SCORE_KILLS,
  scorePicked: SCORE_PICKED,
  functionRoot: FUNCTION_ROOT,
  overworld: OVERWORLD,
};
