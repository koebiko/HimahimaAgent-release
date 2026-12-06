import test from 'node:test';
import assert from 'node:assert/strict';
import { TASKS, getTask } from '../src/tasks.js';
import { evaluate, validateInitial } from '../src/evaluator.js';
import { runTrial, buildMatrix, summarize } from '../src/runner.js';

const initial = { ready: true, alive: true, health: 20, food: 20, counts: {}, evidence: [] };
const observation = (counts = {}, evidence = []) => ({ ...initial, counts, evidence });

test('catalog contains fifteen distinct tasks including the three fixture pilots', () => {
  assert.equal(TASKS.length, 15);
  assert.equal(new Set(TASKS.map(task => task.id)).size, 15);
  assert.deepEqual(TASKS.filter(task => task.fixture).map(task => task.id), ['01_skeleton', '07_iron_pickaxe', '13_workshop']);
  assert.match(getTask('09_cast_portal').goal, /钻石/);
  assert.throws(() => getTask('16_piston'), /unknown_task/);
});

test('pre-given target and nonempty cold start invalidate setup', () => {
  assert.equal(validateInitial(getTask('07_iron_pickaxe'), initial).ok, true);
  assert.equal(validateInitial(getTask('07_iron_pickaxe'), observation({ iron_pickaxe: 1 })).ok, false);
  assert.equal(validateInitial(getTask('07_iron_pickaxe'), observation({ oak_log: 1 })).ok, false);
  assert.equal(validateInitial(getTask('01_skeleton'), { ...initial, food: 5 }).ok, false);
});

test('inventory and claimed success do not prove crafting or a target kill', () => {
  const task = getTask('07_iron_pickaxe');
  assert.equal(evaluate(task, observation({ iron_pickaxe: 1 })).outcome, 'unverified');
  assert.equal(evaluate(task, observation({ iron_pickaxe: 1 }, [{ kind: 'crafted', item: 'iron_pickaxe', count: 1 }])).outcome, 'success');
  assert.equal(evaluate(getTask('01_skeleton'), observation({}, [{ kind: 'target_killed', target: 'other' }])).outcome, 'pending');
  assert.equal(evaluate(getTask('01_skeleton'), observation({}, [{ kind: 'target_killed', target: 'benchmark_target' }])).outcome, 'success');
  assert.equal(evaluate(task, { ...observation({ iron_pickaxe: 1 }, [{ kind: 'crafted', item: 'iron_pickaxe', count: 1 }]), alive: false }).outcome, 'pending');
});

test('workshop requires actual furnace output before boot crafting, not initial ingots', () => {
  const task = getTask('13_workshop');
  assert.equal(evaluate(task, observation({ iron_boots: 1 }, [{ kind: 'crafted', item: 'iron_boots', count: 1 }])).outcome, 'unverified');
  assert.equal(evaluate(task, observation({ iron_boots: 1 }, [
    { kind: 'furnace_output', item: 'iron_ingot', count: 4, target: 'workshop_furnace' },
    { kind: 'crafted', item: 'iron_boots', count: 1 },
  ])).outcome, 'success');
});

test('late events and events from another run never satisfy a task', () => {
  const task = getTask('07_iron_pickaxe');
  const state = observation({ iron_pickaxe: 1 }, [{ kind: 'crafted', item: 'iron_pickaxe', count: 1, runId: 'old', atMs: 2 }]);
  assert.equal(evaluate(task, state, { runId: 'new', deadlineMs: 10 }).outcome, 'unverified');
  state.evidence = [{ kind: 'crafted', item: 'iron_pickaxe', count: 1, runId: 'new', atMs: 11 }];
  assert.equal(evaluate(task, state, { runId: 'new', deadlineMs: 10 }).outcome, 'unverified');
});

function fakeDriver({ start = initial, samples = [], hang = false, stopError = false } = {}) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async prepare() { calls.push('prepare'); return start; },
    async start() { calls.push('start'); },
    async observe({ signal }) {
      calls.push('observe');
      if (hang) return new Promise(resolve => signal.addEventListener('abort', () => resolve(initial), { once: true }));
      return samples[Math.min(index++, samples.length - 1)] || initial;
    },
    async stop() { calls.push('stop'); if (stopError) throw new Error('stop_failed'); },
    async close() { calls.push('close'); },
  };
}

test('runner never starts an agent on invalid setup and always closes', async () => {
  const driver = fakeDriver({ start: observation({ iron_pickaxe: 1 }) });
  const result = await runTrial(getTask('07_iron_pickaxe'), driver, { timeoutMs: 40, pollMs: 1 });
  assert.equal(result.outcome, 'invalid_setup');
  assert.equal(driver.calls.includes('start'), false);
  assert.equal(driver.calls.at(-1), 'close');
});

test('runner independently observes completion and awaits shutdown', async () => {
  const driver = fakeDriver({ samples: [observation({ iron_pickaxe: 1 }, [{ kind: 'crafted', item: 'iron_pickaxe', count: 1 }])] });
  const result = await runTrial(getTask('07_iron_pickaxe'), driver, { timeoutMs: 100, pollMs: 1 });
  assert.equal(result.outcome, 'success');
  assert.deepEqual(driver.calls.slice(-2), ['stop', 'close']);
  assert.ok(result.completedAtMs <= result.budgetMs);
});

test('external deadline interrupts a hanging observation and does not credit final cleanup state', async () => {
  const driver = fakeDriver({ hang: true });
  const result = await runTrial(getTask('07_iron_pickaxe'), driver, { timeoutMs: 20, pollMs: 1 });
  assert.equal(result.outcome, 'timeout');
  assert.equal(driver.calls.at(-1), 'close');
});

test('failed shutdown overrides success and blocks batch continuation', async () => {
  const driver = fakeDriver({ stopError: true, samples: [observation({}, [{ kind: 'target_killed', target: 'benchmark_target' }])] });
  const result = await runTrial(getTask('01_skeleton'), driver, { timeoutMs: 100, pollMs: 1 });
  assert.equal(result.outcome, 'infra_error');
  assert.equal(result.safeToContinue, false);
});

test('agent exit permits a fresh final observation within the deadline', async () => {
  const driver = fakeDriver({ samples: [
    { ...initial, agentExited: true },
    { ...observation({ iron_pickaxe: 1 }, [{ kind: 'crafted', item: 'iron_pickaxe', count: 1 }]), agentExited: true },
  ] });
  const report = await runTrial(getTask('07_iron_pickaxe'), driver, { timeoutMs: 100, pollMs: 1 });
  assert.equal(report.outcome, 'success');
});

test('matrix pairs configurations on the same instances and summaries keep infrastructure failures separate', () => {
  const matrix = buildMatrix({ tasks: ['07_iron_pickaxe'], instances: ['a', 'b'], agents: ['b0', 'b1'], repeats: 2 });
  assert.equal(matrix.length, 8);
  for (const instance of ['a', 'b']) assert.equal(matrix.filter(run => run.instance === instance).length, 4);
  const summary = summarize([{ taskId: 'x', outcome: 'success' }, { taskId: 'x', outcome: 'timeout' }, { taskId: 'x', outcome: 'invalid_setup' }]);
  assert.equal(summary.x.successes, 1);
  assert.equal(summary.x.validRuns, 2);
  assert.equal(summary.x.excludedRuns, 1);
});

test('a disconnected observation pauses the task budget instead of consuming it', async () => {
  const task = getTask('07_iron_pickaxe');
  const ready = observation({ iron_pickaxe: 1 }, [{ kind: 'crafted', item: 'iron_pickaxe', count: 1 }]);
  let index = 0;
  const paused = [];
  const driver = {
    async prepare() { return initial; },
    async start() {},
    async observe() {
      // Three polls report a dropped gateway session before it comes back.
      index += 1;
      if (index <= 3) return { ...initial, ready: false };
      return ready;
    },
    record(event, data) { if (event === 'budget_paused') paused.push(data); },
    async stop() {},
    async close() {},
  };
  const report = await runTrial(task, driver, { timeoutMs: 60, pollMs: 20 });
  assert.equal(report.outcome, 'success');
  assert.ok(report.pausedMs > 0, `expected paused time, got ${report.pausedMs}`);
  assert.equal(paused.length, 3, 'every not-ready poll is added back to the budget');
});
