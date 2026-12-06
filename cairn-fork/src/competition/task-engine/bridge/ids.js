import { createHash } from 'node:crypto';

const RESOURCE = /^[a-z0-9_.-]+:[a-z0-9_./-]+$/;

// Resource names cross APIs that use either `iron_ingot` or
// `minecraft:iron_ingot`. Namespace only resource fields; callers must not use
// this helper for protocol, method, event, advancement, or binding identifiers.
export function toResourceId(value) {
  if (typeof value !== 'string' || !value) return value;
  if (value.startsWith('minecraft:')) return value;
  return RESOURCE.test(value) ? value : `minecraft:${value}`;
}

export function fromResourceId(value) {
  return typeof value === 'string' && value.startsWith('minecraft:')
    ? value.slice('minecraft:'.length) : value;
}

export function searchSubject(types) {
  const normalized = [...new Set(types.map(fromResourceId))].sort();
  const digest = createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 40);
  return `search:${digest}`;
}

export function normalizeResourceCondition(condition) {
  if (!condition || typeof condition !== 'object') return condition;
  if (condition.kind === 'item') return { ...condition, item: toResourceId(condition.item) };
  if (condition.kind === 'all' || condition.kind === 'any') {
    return { ...condition, conditions: condition.conditions.map(normalizeResourceCondition) };
  }
  return structuredClone(condition);
}

