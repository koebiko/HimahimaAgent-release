const LOW_OXYGEN = 8;
const activeRecoveries = new WeakSet();

export function isSurvivalRecoveryNeeded(status, oxygenThreshold = LOW_OXYGEN) {
  return status?.submerged === true
    || (status?.in_water === true && Number.isFinite(status.oxygen) && status.oxygen <= oxygenThreshold);
}

/** Surface from submersion using only bounded public HTTP calls. */
export async function recoverFromSubmersion(client, {
  signal, maxChecks = 12, pollMs = 250, controlMs = 500, oxygenThreshold = LOW_OXYGEN,
} = {}) {
  if (!client || typeof client.call !== 'function' || typeof client.snapshot !== 'function')
    throw new TypeError('invalid_http_client');
  if (!Number.isSafeInteger(maxChecks) || maxChecks < 1) throw new TypeError('invalid_max_checks');
  if (activeRecoveries.has(client)) return { recovered: false, reason: 'recovery_already_active' };
  activeRecoveries.add(client);
  try {
    const initial = await client.call('status', undefined, { signal });
    if (!isSurvivalRecoveryNeeded(initial, oxygenThreshold)) {
      if (initial?.submerged === false && initial?.in_water === false && !Number.isFinite(initial.oxygen))
        return { recovered: true, status: initial, oxygen: 'unknown', warning: 'oxygen_unknown', condition: 'out_of_water' };
      return { recovered: false, reason: 'not_submerged_or_low_oxygen', status: initial };
    }
    await client.call('stop', {}, { signal }).catch(() => {});
    let status = initial;
    for (let check = 0; check < maxChecks; check++) {
      if (signal?.aborted) throw Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' });
      await client.call('move', { jump: true, ms: controlMs }, { signal });
      status = await client.call('status', undefined, { signal });
      if (status?.submerged === false && Number.isFinite(status.oxygen) && status.oxygen > oxygenThreshold)
        return { recovered: true, checks: check + 1, status, oxygen: status.oxygen };
      if (status?.submerged === false && status?.in_water === false && !Number.isFinite(status.oxygen))
        return { recovered: true, checks: check + 1, status, oxygen: 'unknown', warning: 'oxygen_unknown', condition: 'out_of_water' };
      if (status?.submerged === false && !Number.isFinite(status.oxygen))
        return { recovered: false, checks: check + 1, status, oxygen: 'unknown', warning: 'oxygen_unknown', condition: 'out_of_water', reason: 'oxygen_unknown' };
      if (pollMs > 0) await new Promise((resolve, reject) => {
        const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' })); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, pollMs);
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
    await client.call('stop', {}, { signal }).catch(() => {});
    return { recovered: false, reason: 'ascent_not_confirmed', status };
  } finally { activeRecoveries.delete(client); }
}

