import fs from 'node:fs';
import { createTaskFacts } from '../src/competition/task-engine/facts.js';
import { createTaskResolver } from '../src/competition/task-engine/resolver.js';
import { createResourcePlanner } from '../src/competition/task-engine/planning-state.js';

const cases = JSON.parse(fs.readFileSync(new URL('../test/fixtures/task-engine/lazy-planning-replay.json', import.meta.url), 'utf8'));
const goal = { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 }, requirements: { craftedThisRun: true } };
export async function replayPlanning() {
  const results = [];
  for (const entry of cases) {
    const facts = { ...createTaskFacts(), ...entry.facts };
    const input = { goal, facts, nodeStates: new Map(entry.nodeStates), excludedCandidates: new Set(entry.excludedCandidates) };
    let legacyExpansions = 0;
    const legacy = createTaskResolver({ onExpand: () => {
      if (++legacyExpansions > 20000) throw Object.assign(new Error('diagnostic_expansion_limit'),
        { planningControl: true, status: 'blocked', reason: 'diagnostic_expansion_limit' });
    } });
    let started = performance.now();
    const old = legacy(input);
    const legacyMs = performance.now() - started;
    started = performance.now();
    const planner = createResourcePlanner();
    let next = await planner.resolve(input);
    while (next.status === 'planning_yielded') next = await planner.resolve(input);
    const lazyMs = performance.now() - started;
    results.push({ runId: entry.runId, legacy: { expansions: legacyExpansions, durationMs: legacyMs,
      status: old.status, reason: old.reason ?? null }, lazy: { expansions: next.planning.totalExpansions,
      durationMs: lazyMs, status: next.status, action: next.leaf?.kind, item: next.leaf?.item } });
  }
  return results;
}
if (process.argv[1]?.endsWith('replay-lazy-planning.js')) console.log(JSON.stringify(await replayPlanning(), null, 2));
