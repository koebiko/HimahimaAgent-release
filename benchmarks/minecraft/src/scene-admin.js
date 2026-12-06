import fs from 'node:fs/promises';
import path from 'node:path';

const SLOTS = { head: 'armor.head', chest: 'armor.chest', legs: 'armor.legs', feet: 'armor.feet', offhand: 'weapon.offhand' };
export const dimensionId = value => ({ overworld: 'minecraft:overworld', nether: 'minecraft:the_nether', the_nether: 'minecraft:the_nether', end: 'minecraft:the_end' })[value] || value;
const failed = code => Object.assign(new Error(code), { code });

export function scopedCommand(dimension, text) {
  if (!/^minecraft:(overworld|the_nether|the_end)$/.test(dimension)) throw failed('invalid_dimension');
  return `execute in ${dimension} run ${text}`;
}

export function normalizeSetupCommand(text) {
  return text.replace(/gamerule doDaylightCycle\b/g, 'gamerule minecraft:advance_time')
    .replace(/gamerule doMobSpawning\b/g, 'gamerule minecraft:spawn_mobs');
}

export function equipmentCommand(player, equipment) {
  const slot = SLOTS[equipment.slot];
  if (!slot || !/^[a-z_]+$/.test(equipment.item)) throw failed('invalid_equipment');
  return `item replace entity ${player} ${slot} with minecraft:${equipment.item} ${equipment.count || 1}`;
}

export async function validateTemplate(scenario, templateManifest, templateHash, source, levelName) {
  for (const requirement of scenario.templateRequirements) {
    const manifest = templateManifest?.[requirement.key];
    if (!manifest || manifest.verified !== true || manifest.templateHash !== templateHash
      || dimensionId(manifest.dimension) !== requirement.dimension) throw failed(`missing_template:${requirement.key}`);
    if (requirement.key === 'nether_fortress') {
      const regions = await fs.readdir(path.join(source, levelName, 'DIM-1', 'region')).catch(() => []);
      if (!regions.some(name => /^r\.-?\d+\.-?\d+\.mca$/.test(name)) || !Array.isArray(manifest.origin)
        || manifest.origin.length !== 3 || !manifest.origin.every(Number.isFinite)) throw failed('fortress_template_unverified');
      scenario.origin = manifest.origin;
      scenario.respawn = manifest.origin.map(Math.floor);
    }
  }
}

export async function validateScene({ scenario, state, command, player, phase = 'initial' }) {
  const checks = [];
  const checkCommand = async (text, dimension = scenario.dimension) => /Test passed/.test(await command(scopedCommand(dimension, `execute ${text}`)));
  // Cross-dimension reads can race an asynchronous forceload. Only those checks
  // get a bounded retry; same-dimension checks keep failing immediately.
  const crossDimensionBlock = async check => {
    const dimension = check.dimension || scenario.dimension;
    const text = `if block ${check.pos.join(' ')} minecraft:${check.name}`;
    const until = Date.now() + 15000;
    for (;;) {
      if (await checkCommand(text, dimension)) return true;
      if (dimension === scenario.dimension || Date.now() >= until) return false;
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  };
  for (const check of scenario.checks) {
    if ((check.phase || 'initial') !== phase) continue;
    let met = false;
    const dimension = check.dimension || scenario.dimension;
    if (check.kind === 'dimension') met = dimensionId(state.dimension) === check.dimension;
    else if (check.kind === 'block') met = await crossDimensionBlock(check);
    else if (check.kind === 'inventory_absent') {
      const items = check.items || (check.item ? [check.item] : []);
      met = items.every(item => !(state.counts[item] > 0));
      for (const pattern of check.patterns || []) {
        const regex = new RegExp('^' + pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
        if (Object.entries(state.counts).some(([item, count]) => count > 0 && regex.test(item))) met = false;
      }
    } else if (check.kind === 'entity') {
      if (!/^[a-zA-Z0-9_:.-]+$/.test(check.type) || !/^[a-zA-Z0-9_-]+$/.test(check.tag)) throw failed('invalid_entity_check');
      const nbt = [];
      if (check.health !== undefined) nbt.push(`Health:${Number(check.health).toFixed(1)}f`);
      if (check.noAi !== undefined) nbt.push(`NoAI:${check.noAi ? 1 : 0}b`);
      const filters = [`type=${check.type}`, `tag=${check.tag}`, ...(nbt.length ? [`nbt={${nbt.join(',')}}`] : [])];
      const response = await command(scopedCommand(dimension, `execute if entity @e[${filters.join(',')}]`));
      const count = Number(response.match(/count:\s*(\d+)/i)?.[1] || 0);
      met = /Test passed/.test(response) && (check.count === undefined || count === check.count) && count >= (check.min ?? 1);
    }
    checks.push({ ...check, met });
  }
  if (phase === 'initial') for (const equipment of scenario.equipment) {
    const met = await checkCommand(`if items entity ${player} ${SLOTS[equipment.slot]} minecraft:${equipment.item}`);
    checks.push({ kind: 'equipment', ...equipment, met });
  }
  if (checks.some(check => !check.met)) throw failed(`scene_${phase}_check_failed`);
  return checks;
}

export function signalEvent(taskId, key) {
  const base = { source: 'server_advancement', count: 1 };
  if (taskId === '15_three_skeletons' && /^killed_[0-2]$/.test(key))
    return { ...base, kind: 'target_killed', target: `benchmark_target_${key.slice(-1)}`, entity: 'skeleton' };
  if (taskId === '01_skeleton' && key === 'target_killed') return { ...base, kind: 'target_killed', target: 'benchmark_target', entity: 'skeleton' };
  if (taskId === '05_shield' && key === 'shield_block') return { ...base, kind: 'shield_blocked', target: 'benchmark_target', projectile: 'arrow' };
  if (taskId === '06_phantom' && key === 'target_killed') return { ...base, kind: 'phantom_killed_by_arrow', target: 'benchmark_target', entity: 'phantom', projectile: 'arrow' };
  if (taskId === '10_blaze_rods' && key === 'find_fortress') return { ...base, kind: 'fortress_visited' };
  return { ...base, kind: 'advancement', advancement: `benchmark:${taskId}/${key}` };
}
