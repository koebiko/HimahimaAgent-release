/** Reuse only a recent, local loaded-view observation, never certify unseen land. */
export function findReusableQuery(observations, { types, radius, position, now = Date.now(),
  maxAgeMs = 30000, invalidatedAt = 0 } = {}) {
  if (!position || !Array.isArray(types)) return null;
  return observations.findLast(entry => {
    if (entry.query !== 'find_blocks' || entry.outcome !== 'known' || entry.truncated) return false;
    const fields = entry.queryKey?.split(':') ?? [];
    const names = entry.types ?? fields[1]?.split(',') ?? [];
    if (!types.every(type => names.includes(type)) || Number(entry.radius ?? fields[2]) < radius) return false;
    const rawTime = entry.observedAt ?? entry.endedAt;
    const time = rawTime == null ? null : Number(rawTime);
    if (rawTime != null && !Number.isFinite(time)) return false;
    if (invalidatedAt > 0 && (time == null || time < invalidatedAt)) return false;
    if (time != null && (now - time < 0 || now - time > maxAgeMs)) return false;
    if (!entry.origin) return time == null; // Legacy synthetic observation at the current origin.
    if (entry.origin.dimension !== position.dimension) return false;
    const delta = Math.hypot(...entry.origin.pos.map((value,i) => value-[position.x,position.y,position.z][i]));
    // Metadata-less legacy entries may be reused only at their exact origin.
    return delta <= (time != null ? 8 : 0);
  }) ?? null;
}
