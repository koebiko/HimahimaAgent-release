import assert from 'node:assert/strict';
import test from 'node:test';
import { advancementScore, evaluate } from '../src/evaluator.js';
import { getTask } from '../src/tasks.js';

const scored = (id, atMs) => ({ id, atMs });

test('advancementScore drops the initial set, deduplicates ids and truncates at the budget', () => {
  const score = advancementScore({
    budgetMs: 30000,
    lookupRule: () => ({ points: 2, difficulty: 1, classification: 'fixture' }),
    initial: ['minecraft:story/mine_stone'],
    observed: [
      scored('minecraft:story/mine_stone', 1000),
      scored('minecraft:story/iron_tools', 5000),
      scored('minecraft:story/iron_tools', 7000),
      scored('minecraft:story/obtain_armor', 9000),
      scored('minecraft:story/mine_diamond', 12000),
      scored('minecraft:story/shiny_gear', 40000),
      scored('minecraft:story/lava_bucket', 20000),
      scored('minecraft:story/form_obsidian', 25000),
    ],
  });
  assert.equal(score.rawScore, 2 * 5);
  assert.equal(score.observed, 5);
  assert.equal(score.earned.some(entry => entry.id === 'minecraft:story/mine_stone'), false);
  assert.equal(score.earned.some(entry => entry.id === 'minecraft:story/shiny_gear'), false);
  assert.equal(score.milestones.ironPickaxeMs, 5000);
  assert.equal(score.milestones.ironBootsMs, 9000);
  assert.equal(score.milestones.firstDiamondMs, 12000);
  assert.equal(score.milestones.diamondBootsMs, null);
  assert.equal(score.milestones.lavaBucketMs, 20000);
  assert.equal(score.milestones.obsidianMs, 25000);
});

test('the underground_diamond judge requires the mined diamonds, crafted boots, lava bucket and obsidian', () => {
  const task = getTask('underground_diamond');
  const event = (kind, extra, atMs = 1000) => ({ kind, count: 1, atMs, runId: 'run-1', ...extra });
  const state = {
    ready: true, alive: true, health: 20,
    counts: { iron_pickaxe: 1, diamond_boots: 1, lava_bucket: 1, obsidian: 1 },
    evidence: [
      event('crafted', { item: 'iron_pickaxe', source: 'gateway_craft' }),
      event('block_broken', { block: 'deepslate_diamond_ore', gained: { diamond: 4 }, count: 4,
        source: 'gateway_dig' }),
      event('crafted', { item: 'diamond_boots', source: 'gateway_craft' }),
      event('crafted', { item: 'bucket', source: 'gateway_craft' }),
      event('block_broken', { block: 'obsidian', gained: { obsidian: 1 }, source: 'gateway_dig' }),
    ],
  };
  const verdict = evaluate(task, state, { runId: 'run-1', deadlineMs: 60000 });
  assert.equal(verdict.outcome, 'success');
  assert.ok(verdict.groups.every(group => group.met));
});

test('the diamond_pickaxe judge requires three mined diamonds, an iron pickaxe and the crafted pickaxe', () => {
  const task = getTask('diamond_pickaxe');
  const at = (kind, extra) => ({ kind, count: 1, atMs: 1000, runId: 'run-1', ...extra });
  const base = {
    ready: true, alive: true, health: 20,
    counts: { iron_pickaxe: 1, diamond: 3, diamond_pickaxe: 1 },
    evidence: [
      at('crafted', { item: 'iron_pickaxe', source: 'gateway_craft' }),
      at('block_broken', { block: 'deepslate_diamond_ore', gained: { diamond: 3 }, count: 3, source: 'gateway_dig' }),
      at('crafted', { item: 'diamond_pickaxe', source: 'gateway_craft' }),
    ],
  };
  assert.equal(evaluate(task, base, { runId: 'run-1', deadlineMs: 60000 }).outcome, 'success');
  // Without the ore digs and without the pickaxe craft the diamond stage stays unmet.
  const short = { ...base, counts: { ...base.counts, diamond: 2, diamond_pickaxe: 0 },
    evidence: base.evidence.filter(event => event.kind !== 'block_broken' && event.item !== 'diamond_pickaxe') };
  assert.notEqual(evaluate(task, short, { runId: 'run-1', deadlineMs: 60000 }).outcome, 'success');
  const missingCraft = { ...base, counts: { iron_pickaxe: 1 } };
  assert.notEqual(evaluate(task, missingCraft, { runId: 'run-1', deadlineMs: 60000 }).outcome, 'success');
});

test('the diamond_pickaxe judge counts separate one-diamond ore digs', () => {
  const task = getTask('diamond_pickaxe');
  const at = (kind, extra) => ({ kind, count: 1, atMs: 1000, runId: 'run-1', ...extra });
  const state = {
    ready: true, alive: true, health: 20,
    counts: { iron_pickaxe: 1, diamond: 3, diamond_pickaxe: 1 },
    evidence: [
      at('crafted', { item: 'iron_pickaxe', source: 'gateway_craft' }),
      // The live gateway emits one block_broken per dig and a diamond ore drops exactly one.
      at('block_broken', { block: 'diamond_ore', gained: { diamond: 1 }, source: 'gateway_dig' }),
      at('block_broken', { block: 'deepslate_diamond_ore', gained: { diamond: 1 }, source: 'gateway_dig' }),
      at('block_broken', { block: 'deepslate_diamond_ore', gained: { diamond: 1 }, source: 'gateway_dig' }),
      at('crafted', { item: 'diamond_pickaxe', source: 'gateway_craft' }),
    ],
  };
  const verdict = evaluate(task, state, { runId: 'run-1', deadlineMs: 60000 });
  assert.equal(verdict.outcome, 'success', JSON.stringify(verdict.groups));
});

test('the diamond stage accepts the crafted pickaxe when a dig event was lost', () => {
  const task = getTask('diamond_pickaxe');
  const at = (kind, extra) => ({ kind, count: 1, atMs: 1000, runId: 'run-1', ...extra });
  const base = [at('crafted', { item: 'iron_pickaxe', source: 'gateway_craft' })];
  // Only one of the three ore digs left an event; the pickaxe craft proves the other two.
  const state = {
    ready: true, alive: true, health: 20,
    counts: { iron_pickaxe: 1, diamond_pickaxe: 1 },
    evidence: [...base,
      at('block_broken', { block: 'deepslate_diamond_ore', gained: { diamond: 1 }, source: 'gateway_dig' }),
      at('crafted', { item: 'diamond_pickaxe', source: 'gateway_craft' })],
  };
  assert.equal(evaluate(task, state, { runId: 'run-1', deadlineMs: 60000 }).outcome, 'success');
  // Without the craft and with a single dig the stage stays unmet.
  const incomplete = { ...state, counts: { iron_pickaxe: 1 }, evidence: [...base, state.evidence[1]] };
  assert.notEqual(evaluate(task, incomplete, { runId: 'run-1', deadlineMs: 60000 }).outcome, 'success');
});

test('a restored trial may carry pre-checkpoint crafts with their original provenance', () => {
  const task = getTask('diamond_pickaxe');
  const at = (kind, extra) => ({ kind, count: 1, atMs: 1000, runId: 'run-2', ...extra });
  const carried = { kind: 'crafted', item: 'iron_pickaxe', count: 1, atMs: 0, runId: 'run-1',
    source: 'checkpoint_restore' };
  const state = {
    ready: true, alive: true, health: 20,
    counts: { iron_pickaxe: 1, diamond_pickaxe: 1 },
    evidence: [carried,
      at('block_broken', { block: 'deepslate_diamond_ore', gained: { diamond: 1 }, source: 'gateway_dig' }),
      at('crafted', { item: 'diamond_pickaxe', source: 'gateway_craft' })],
  };
  const restoredFrom = { runId: 'run-1', commit: 'a'.repeat(40), sequence: 4, consumedMs: 1200000 };
  // Without the restore provenance the carried craft belongs to another run and is ignored.
  assert.notEqual(evaluate(task, state, { runId: 'run-2', deadlineMs: 3600000 }).outcome, 'success');
  const verdict = evaluate(task, state, { runId: 'run-2', deadlineMs: 3600000, restoredFrom });
  assert.equal(verdict.outcome, 'success');
  const iron = verdict.stages.find(stage => stage.group === 'iron_pickaxe');
  assert.equal(iron.met, true);
  // A foreign run id that is not the restored one is still refused.
  const foreign = { ...state, evidence: [{ ...carried, runId: 'run-9' }, ...state.evidence.slice(1)] };
  assert.notEqual(evaluate(task, foreign, { runId: 'run-2', deadlineMs: 3600000, restoredFrom }).outcome, 'success');
  // A carried event without the restore source cannot smuggle itself in.
  const laundered = { ...state, evidence: [{ ...carried, source: 'gateway_craft' }, ...state.evidence.slice(1)] };
  assert.notEqual(evaluate(task, laundered, { runId: 'run-2', deadlineMs: 3600000, restoredFrom }).outcome, 'success');
});
