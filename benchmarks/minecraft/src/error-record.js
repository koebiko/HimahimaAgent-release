const SECRET_KEY = /authorization|api.?key|private.?key|password|secret|token|cookie|credential/i;
const SECRET_VALUE = /(\b(?:token|api[_-]?key|password|secret|authorization)\s*[:=]\s*)([^\s,;]+)/ig;

function clean(value, seen = new WeakSet()) {
  if (typeof value === 'string') return value.replace(SECRET_VALUE, '$1[REDACTED]')
    .replace(/\bBearer\s+[^\s,;]+/ig, 'Bearer [REDACTED]');
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) return value.map(entry => clean(entry, seen));
  return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_KEY.test(key))
    .map(([key, entry]) => [key, clean(entry, seen)]));
}

export function serializeError(error, { maxCauseDepth = 12 } = {}) {
  const ancestors = new Set();
  function visit(current, depth) {
    if (!current || (typeof current !== 'object' && typeof current !== 'function'))
      return { name: 'Error', message: String(current) };
    if (ancestors.has(current)) return { truncated: 'circular_cause' };
    if (depth > maxCauseDepth) return { truncated: 'cause_depth_limit' };
    ancestors.add(current);
    const result = {};
    for (const key of ['name', 'code', 'message', 'stack', 'path', 'syscall']) {
      const value = current[key];
      if (value !== undefined) result[key] = clean(value);
    }
    if (current.details !== undefined) result.details = clean(current.details);
    for (const key of ['changes', 'beforeManifest', 'afterManifest', 'temporaryArchive', 'archiveStatus']) {
      if (current[key] !== undefined) result[key] = clean(current[key]);
    }
    if (current.cause !== undefined) result.cause = visit(current.cause, depth + 1);
    ancestors.delete(current);
    return result;
  }
  return visit(error, 0);
}
