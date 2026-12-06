import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompetitionClient } from '../../../src/competition/adapter.js';
import { replyFor } from './helpers.js';

export async function scenarios(entries) {
  const failures = [];
  for (const [name, work] of entries) {
    try { await work(); }
    catch (error) { failures.push(`${name}: ${error.stack ?? error}`); }
  }
  assert.equal(failures.length, 0, failures.join('\n\n'));
}

export function goal(item, quantity, extra = {}) {
  return { external: true, goal: { schemaVersion: '1.0.0', id: `acceptance:${item}`, title: item,
    score: null, contentStatus: 'implemented', eligibility: 'unknown', eligibilityEvidenceIds: [],
    requiredCapabilities: [], routes: [], completion: { kind: 'item', item: `minecraft:${item}`, quantity, scope: 'current' },
    sources: [{ document: 'synthetic H0-H6 fixture', revision: '1', license: null,
      adaptation: 'Public transport fixture; no live or scored completion claim.' }] },
    target: { item: `minecraft:${item}`, quantity, mode: 'total' }, requirements: {}, sourceConstraints: [], ...extra };
}

export function worldFixture(t, { inventory = {}, blocks = [], intercept } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-hardening-'));
  t.after(() => {
    const target = path.resolve(directory);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    assert.ok(path.basename(target).startsWith('harness-hardening-'));
    fs.rmSync(target, { recursive: true, force: true });
  });
  const state = { inventory: { ...inventory }, blocks: structuredClone(blocks), calls: [],
    pos: [0, 64, 0], drops: [], requests: [], events: [] };
  const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:9', serialObservations: true });
  client.call = async (route, body, control) => {
    state.calls.push({ route, body: structuredClone(body ?? null) });
    const overridden = await intercept?.({ route, body, control, state });
    if (overridden !== undefined) return overridden;
    if (route === 'status') return { ready: true, alive: true, busy: null, health: 20, food: 20,
      on_ground: true, dimension: 'overworld', pos: [...state.pos] };
    if (route === 'inventory') return { items: Object.entries(state.inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })), empty_slots: 30 };
    if (route === 'advancements') return { ready: false };
    if (route === 'get_entities') return { entities: state.drops };
    if (route === 'find_blocks') {
      if (!body?.types) return { blocks: {} };
      const blocks = state.blocks.filter(block => body.types.includes(block.name));
      return { total: blocks.length, blocks: structuredClone(blocks.slice(0, body.limit ?? 64)) };
    }
    if (route === 'get_block') return structuredClone(state.blocks.find(block =>
      JSON.stringify(block.pos) === JSON.stringify(body.pos)) ?? { name: body.pos[1] < 64 ? 'stone' : 'air', pos: body.pos });
    if (route === 'dig') {
      const index = state.blocks.findIndex(block => JSON.stringify(block.pos) === JSON.stringify(body.pos));
      assert.ok(index >= 0, 'must not dig an exhausted coordinate');
      const [block] = state.blocks.splice(index, 1);
      const item = { stone: 'cobblestone', iron_ore: 'raw_iron', deepslate_iron_ore: 'raw_iron' }[block.name] ?? block.name;
      state.inventory[item] = (state.inventory[item] ?? 0) + 1;
      return { dug: block.name, gained: { [item]: 1 } };
    }
    if (route === 'craft') {
      const recipes = { oak_planks: { input: 'oak_log', used: 1, output: 4 },
        birch_planks: { input: 'birch_log', used: 1, output: 4 }, stick: { input: 'oak_planks', used: 2, output: 4 } };
      const recipe = recipes[body.item];
      assert.ok(recipe, `fixture recipe missing: ${body.item}`);
      const count = body.count ?? 1;
      assert.ok((state.inventory[recipe.input] ?? 0) >= recipe.used * count, 'actual recipe input must exist');
      state.inventory[recipe.input] -= recipe.used * count;
      state.inventory[body.item] = (state.inventory[body.item] ?? 0) + recipe.output * count;
      return { gained: recipe.output * count };
    }
    if (route === 'move_to') { state.pos = [body.x, body.y, body.z]; return { reached: true }; }
    if (route === 'stop' || route === 'equip') return {};
    throw new Error(`unexpected fixture route: ${route}`);
  };
  const at = Date.now();
  return { directory, client, state,
    scope: { worldId: 'world:hardening', sessionId: 'session:hardening', runId: path.basename(directory) },
    versions: { code: 'acceptance-fixture', catalog: 'fixture', config: 'fixture', prompt: 'fixture', model: null },
    budget: { runDeadlineAt: at + 20000, deadlineAt: at + 20000, maxAttempts: 32,
      maxModelCalls: 0, attemptsUsed: 0, modelCallsUsed: 0 },
    trace: async (type, fields) => state.events.push({ type, ...structuredClone(fields) }),
    model: { complete: async request => {
      state.requests.push(structuredClone(request.context));
      return JSON.stringify(replyFor(request));
    } },
  };
}

export function productionExport(exports, name, section) {
  assert.equal(typeof exports[name], 'function', `${section}: production export ${name} is required; no test-side implementation permitted`);
  return exports[name];
}
