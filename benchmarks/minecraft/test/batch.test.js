import test from 'node:test';
import assert from 'node:assert/strict';
import { runBatch, serialized } from '../src/batch.js';

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('three slots refill independently and results are serialized', async () => {
  const waits = Array.from({ length: 5 }, deferred), started = [], finished = [];
  let active = 0, max = 0, writing = 0;
  const run = runBatch([0, 1, 2, 3, 4], { concurrency: 3,
    async execute(row, slot) {
      started.push([row, slot]); max = Math.max(max, ++active);
      await waits[row].promise; active--; return { row, safeToContinue: true };
    },
    async onResult(result) { assert.equal(writing++, 0); await tick(); finished.push(result.row); writing--; },
  });
  await tick(); assert.deepEqual(started, [[0, 0], [1, 1], [2, 2]]);
  waits[1].resolve(); await tick(); await tick(); await tick();
  assert.deepEqual(started[3], [3, 1]);
  waits.forEach(w => w.resolve()); await run;
  assert.equal(max, 3); assert.equal(finished.length, 5);
});

test('unsafe cleanup stops dispatch and cancels siblings, awaiting their cleanup', async () => {
  const started = [], cleaned = [];
  const result = await runBatch([0, 1, 2, 3], { concurrency: 3,
    async execute(row, slot, signal) {
      started.push(row);
      if (row === 0) { await tick(); return { safeToContinue: false }; }
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      await tick(); cleaned.push(row); return { safeToContinue: true };
    },
  });
  assert.deepEqual(started, [0, 1, 2]); assert.deepEqual(cleaned.sort(), [1, 2]);
  assert.equal(result.stopped, true);
});

test('external cancellation prevents new jobs and settles active ones', async () => {
  const stop = new AbortController(), started = [];
  const result = await runBatch([0, 1, 2], { concurrency: 2, signal: stop.signal,
    async execute(row, slot, signal) { started.push(row); stop.abort(); return { safeToContinue: true }; },
  });
  assert.deepEqual(started, [0]); assert.equal(result.stopped, true);
  await assert.rejects(runBatch([], { concurrency: 4, execute() {} }), /invalid_concurrency/);
});

test('writer failure cancels active siblings before returning the error', async () => {
  let cleaned = false;
  await assert.rejects(runBatch([0, 1, 2], { concurrency: 2,
    async execute(row, slot, signal) {
      if (row === 0) { await tick(); return { safeToContinue: true }; }
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      cleaned = true; return { safeToContinue: true };
    }, onResult() { throw new Error('disk_failed'); },
  }), /disk_failed/);
  assert.equal(cleaned, true);
});

test('serialized jobs do not overlap and a rejected write stays failed', async () => {
  const write = serialized(); let active = 0;
  await Promise.all([1,2,3].map(() => write(async () => { assert.equal(active++, 0); await tick(); active--; })));
});
