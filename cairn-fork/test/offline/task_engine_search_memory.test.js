import test from 'node:test';
import assert from 'node:assert/strict';
import { findReusableQuery } from '../../src/competition/task-engine/search-memory.js';
const position = { x: 0, y: 64, z: 0, dimension: 'minecraft:overworld' };
const entry = { query: 'find_blocks', queryKey: 'find_blocks:oak_log:64:64', outcome: 'known',
  origin: { pos: [0,64,0], dimension: position.dimension }, observedAt: 1000 };
test('nearby repeated searches reuse a recent loaded-view query, but a new region does not', () => {
  const request = { types: ['oak_log'], radius: 64, position: { ...position, x: 1 }, now: 1100 };
  assert.equal(findReusableQuery([entry], request), entry);
  assert.equal(findReusableQuery([entry], { ...request, position: { ...position, x: 32 } }), null);
  assert.equal(findReusableQuery([entry], { ...request, position: { ...position, dimension: 'minecraft:the_nether' } }), null);
  assert.equal(findReusableQuery([entry], { ...request, now: 40000 }), null);
});
test('new loading or terrain invalidation prevents reuse; truncated results never prove an empty search', () => {
  const request = { types: ['oak_log'], radius:64, position, now:1100, invalidatedAt:1050 };
  assert.equal(findReusableQuery([entry], request), null);
  assert.equal(findReusableQuery([{ ...entry, truncated:true }], { ...request, invalidatedAt:0 }), null);
});

test('timestamped queries need a current origin and cannot outlive invalidation', () => {
  const request = { types: ['oak_log'], radius: 64, position, now: 1100 };
  assert.equal(findReusableQuery([{ ...entry, origin: undefined }], request), null);
  assert.equal(findReusableQuery([{ ...entry, observedAt: undefined, endedAt: undefined }], {
    ...request, invalidatedAt: 1,
  }), null);
  assert.equal(findReusableQuery([{ ...entry, observedAt: 1200 }], request), null);
});
