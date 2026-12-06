// Boundary-only policies: no background requests or privileged observations.
export class ProgressWindow {
  constructor({ repeats = 3, recoveryAttempts = 2 } = {}) {
    this.repeats = repeats; this.recoveryAttempts = recoveryAttempts;
    this.entries = []; this.recoveries = 0; this.blocked = null;
  }
  fingerprint(status, inventory) {
    const pos = status.pos || [];
    return JSON.stringify({ pos: pos.map(n => Math.round(n * 2) / 2), dimension: status.dimension,
      inventory: inventory.items || inventory.inventory || inventory });
  }
  inspect(action, state) {
    const key = JSON.stringify(action);
    if (this.blocked?.key === key && this.blocked.state === state)
      return { stalled: true, reason: 'unchanged_failed_action', ...this.blocked };
    return null;
  }
  record(action, state, entry) {
    const key = JSON.stringify(action);
    this.entries.push({ key, state, error: entry.error });
    this.entries = this.entries.slice(-12);
    // A repeated error is direct evidence. Repeated reads/looks without world
    // progress are also evidence; successful manufacturing waits are exempt.
    const recent = this.entries.slice(-this.repeats);
    const observing = /^(status|inventory|get_block|find_blocks|get_entities|look|posture)$/.test(action.route);
    const same = recent.length === this.repeats && recent.every(e => e.state === state)
      && (recent.every(e => e.key === key && e.error && e.error === entry.error)
        || (observing && recent.every(e => e.key === key)));
    if (!same) return null;
    this.blocked = { key, state, error: entry.error, action };
    this.recoveries++;
    return { stalled: true, reason: 'repeated_without_progress', attempts: this.recoveries,
      exhausted: this.recoveries > this.recoveryAttempts, ...this.blocked };
  }
}

export function survivalDecision(status, inventory, { combat = false } = {}) {
  if (status.alive === false || status.health <= 0) return { kind: 'halt', reason: 'dead' };
  if (!status.ready || status.busy) return { kind: 'halt', reason: 'not_ready_or_busy' };
  const items = inventory.items || inventory.inventory || [];
  const food = ['cooked_beef', 'cooked_porkchop', 'bread', 'baked_potato', 'apple']
    .find(name => Array.isArray(items) && items.some(i => i.name === name && i.count > 0));
  const dangerous = status.in_lava || (status.in_water && status.oxygen <= 4);
  if (dangerous || status.health <= 4) return { kind: 'halt', reason: 'survival_critical' };
  const underThreat = status.nearest_hostile?.dist <= 8;
  // Eating in contact range competes with shielding; do not force it there.
  if (food && status.food < 18 && (!underThreat || !combat))
    return { kind: 'consume', item: food, reason: 'food_low' };
  if (status.on_fire && !combat) return { kind: 'halt', reason: 'on_fire' };
  return null;
}

export async function survivalBoundary(client, { signal, combat = false, trace = () => {}, memory = {} } = {}) {
  const status = await client.call('status', undefined, { signal });
  const inventory = await client.call('inventory', undefined, { signal });
  if (status.ready && status.alive !== false && !status.busy && status.health > 8
    && !status.on_fire && !status.in_lava && !(status.nearest_hostile?.dist <= 16) && Array.isArray(status.pos))
    memory.safe = { pos: [...status.pos], dimension: status.dimension, at: Date.now() };
  const retreat = status.ready && !status.busy && status.nearest_hostile?.dist <= 8 && status.health <= 8;
  if (retreat && memory.safe && memory.safe.dimension === status.dimension && Date.now() - memory.safe.at < 60000) {
    const [x, y, z] = memory.safe.pos;
    trace('survival_intervention', { decision: { kind: 'retreat', target: memory.safe }, status });
    await client.call('move_to', { x, y, z, range: 1, timeout: 5000 }, { signal, timeoutMs: 7000 });
    const after = await client.call('status', undefined, { signal });
    if (after.health <= 4 || after.nearest_hostile?.dist <= 8)
      throw Object.assign(new Error('survival_retreat_unverified'), { code: 'survival_retreat_unverified' });
    return survivalBoundary(client, { signal, combat, trace, memory });
  }
  const decision = survivalDecision(status, inventory, { combat });
  if (!decision) return { status, inventory };
  trace('survival_intervention', { decision, status });
  if (decision.kind === 'halt') throw Object.assign(new Error(decision.reason), { code: decision.reason });
  await client.call('use_item', { item: decision.item, ms: 1600 }, { signal });
  const after = await client.call('status', undefined, { signal });
  if (after.food <= status.food) throw Object.assign(new Error('survival_food_unverified'), { code: 'survival_food_unverified' });
  return { status: after, inventory: await client.call('inventory', undefined, { signal }) };
}
