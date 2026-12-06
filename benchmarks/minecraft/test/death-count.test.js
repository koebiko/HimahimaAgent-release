import assert from 'node:assert/strict';
import test from 'node:test';
import { countDeaths } from '../src/death-count.js';

test('countDeaths counts death events and ignores the rest', () => {
  assert.equal(countDeaths([{ type: 'death' }, { type: 'chat' }, { type: 'death' }]), 2);
  assert.equal(countDeaths([]), 0);
  assert.equal(countDeaths(undefined), 0);
});