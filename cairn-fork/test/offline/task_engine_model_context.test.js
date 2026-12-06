import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contextFixture } from '../acceptance/task-engine/m4-fixture.js';
import { createContextCompiler } from '../../src/competition/task-engine/context/index.js';
import { context as decisionContext } from '../acceptance/task-engine/helpers.js';
import { createModelRequest } from '../../src/competition/task-engine/context/model-view.js';

test('production message size stays bounded across ten thousand redundant search operations', () => {
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/task-engine/model-context-replay.json', import.meta.url)))[0];
  const sizes = [100,1000,10000].map(count => {
    const data = structuredClone(fixture.modelData);
    data.rawFacts.observations = Array.from({length:count}, (_,i) => ({query:'find_blocks',
      queryKey:'find_blocks:oak_log:64:64',types:['oak_log'],radius:64,outcome:'known',total:0,
      eventId:`search:${i}`,origin:{pos:[i/1000,64,0],dimension:'minecraft:overworld'}}));
    data.operations = Array.from({length:count},(_,i) => ({leaf:{kind:'discover',types:['oak_log'],radius:64},
      receipt:{status:'success',operationId:`operation:${i}`}}));
    const request = createModelRequest({...fixture,modelData:data});
    assert.deepEqual(request.bindings,createModelRequest(fixture).bindings);
    return Buffer.byteLength(JSON.stringify(request.messages));
  });
  assert.ok(sizes[2] < sizes[0] + 200, JSON.stringify(sizes));
});

test('production preparation produces self-contained frozen messages, including a valid output example', async t => {
  const env = contextFixture(t);
  const original = env.options.readDecisionInput;
  const compiler = createContextCompiler({ ...env.options, readDecisionInput: (kind, snapshot) => ({
    ...original(kind, snapshot), modelData: { mode: 'competition', taskBrief: '尽可能获得成就分数',
      rawFacts: { inventory: {}, inventoryObservations: [{ eventId: 'inv:complete', counts: {}, observedAt: 1000 }],
        observations: [{ eventId: 'inv:complete', query: 'inventory', outcome: 'known', endedAt: 1000 }],
        position: { x: 5.5, y: 100, z: 8.3, dimension: 'minecraft:overworld' } } }
  }) });
  const prepared = await compiler.prepare(env.request('stage_plan'));
  assert.ok(prepared.modelRequest, 'compiler must return the actual frozen model request');
  const { messages, bindings } = prepared.modelRequest;
  assert.ok(Object.isFrozen(messages));
  const view = JSON.parse(messages[1].content);
  assert.equal(view.remainingSeconds, 9);
  assert.equal(view.inventorySummary, '背包为空（完整库存观察）');
  assert.ok(view.options.length === bindings.length && bindings.length === 2);
  assert.match(messages[0].content, /示例/);
  assert.match(messages[0].content, /"decision":"set_goal"/);
  for (const field of ['factIds', 'evidenceIds', 'problemFingerprint', 'schemaVersion', 'responseSchema', 'diagnostics', 'achievementId']) {
    assert.ok(!JSON.stringify(messages).includes(field), field);
  }
  assert.ok(!view.resources?.some(row => ['unknown','stale'].includes(row.knowledge)));
  assert.equal(prepared.audit.inputTokens, env.options.countMessages(messages));
});

test('compiler prefers the ordinary budget but admits a compacted complex request up to hard cap',async t=>{
  const env=contextFixture(t);
  const policy={...env.options.policy,maxInputTokens:100,hardMaxInputTokens:2000};
  const compiler=createContextCompiler({...env.options,policy,tokenizerId:'fixture-tokenizer'});
  const prepared=await compiler.prepare(env.request('stage_plan'));
  assert.ok(prepared.audit.inputTokens>100);
  assert.ok(prepared.audit.inputTokens<=2000);
  assert.equal(prepared.context.diagnostics.maxInputTokens,2000);
  assert.match(prepared.context.diagnostics.tokenCounting,/tokenizer/i);
});

test('model view preserves option differences, known zeros, and readable facility identity', async () => {
  const module = await import('../../src/competition/task-engine/context/model-view.js').catch(() => ({}));
  assert.equal(typeof module.buildModelView, 'function', 'readable model view is missing');
  const samples = JSON.parse(readFileSync(new URL('../fixtures/task-engine/model-context-replay.json', import.meta.url)));
  const context = structuredClone(samples[0].context);
  context.candidates[0].proposal.retainResources = [{ item: 'minecraft:coal', quantity: 1 }];
  context.candidates[1].proposal.sourceConstraints = [{ facilityType:'minecraft:furnace', bindingId:'facility:opaque', sameFacility:true, scope:'run' }];
  const { modelContext, bindings } = module.buildModelView({ context, capturedAt:samples[0].capturedAt,
    modelFacts: { facilities:[{bindingId:'facility:opaque',type:'minecraft:furnace',position:[1,64,2]}] } });
  assert.equal(bindings.length, 3);
  assert.ok(modelContext.knownZeroResources.includes('minecraft:iron_pickaxe'));
  assert.ok(modelContext.options[0].retainResources);
  assert.ok(modelContext.options[1].sourceRequirements);
  assert.ok(modelContext.options.every(option=>option.target===undefined), 'option name already carries the readable candidate description');
  assert.ok(modelContext.knownZeroResources?.includes('minecraft:iron_pickaxe'));
  assert.ok(!modelContext.resources?.some(resource=>resource.availableQuantity===0
    && resource.inProcessQuantity===0 && resource.reservedQuantity===0));
  assert.ok(JSON.stringify(modelContext).includes('[1,64,2]'));
  assert.ok(!JSON.stringify(modelContext).includes('facility:opaque'));
});

test('two synthetic samples retain pre-request evidence in the production message builder', async () => {
  const module = await import('../../src/competition/task-engine/context/model-view.js').catch(() => ({}));
  assert.equal(typeof module.createModelRequest, 'function');
  const samples = JSON.parse(readFileSync(new URL('../fixtures/task-engine/model-context-replay.json', import.meta.url)));
  assert.equal(samples.length, 2);
  for (const sample of samples) {
    const request = module.createModelRequest(sample);
    const view = JSON.parse(request.messages[1].content);
    assert.equal(view.inventorySummary, '背包为空（完整库存观察）');
    assert.deepEqual(view.position.coordinates, [sample.modelData.rawFacts.position.x,64,0]);
    assert.ok(JSON.stringify(view).includes('path_not_found'));
    assert.ok(JSON.stringify(view).includes('[3,64,0]'));
    assert.equal(view.options.length, 3);
    assert.ok(request.messages[0].content.includes('示例'));
    assert.ok(!JSON.stringify(view).match(/(?:batch:|evidence:|fact:|stage:)[a-f0-9]{20}/));
  }
});

test('all decision kinds include a matching structured example, with competition scoring conditions visible',()=>{
  for(const kind of ['stage_plan','exception_replan','goal_reselect']) {
    const context=decisionContext(kind);
    const request=createModelRequest({context,modelData:{mode:'competition'}});
    const view=JSON.parse(request.messages[1].content);
    assert.ok(view.options.every(o=>o.goalType));
    assert.match(request.messages[0].content,/示例选项/);
    assert.match(request.messages[0].content, /尽可能获得成就分数/);
    assert.ok(view.commonRequirements?.completion || view.options.some(o=>o.completion));
    if(kind==='goal_reselect')assert.ok(view.options.every(o=>o.score!==undefined));
  }
});

test('a selected exploration resource retains its failed operation and search evidence outside the old dependency subtree',async t=>{
  const env=contextFixture(t),original=env.options.readDecisionInput;
  const sample=JSON.parse(readFileSync(new URL('../fixtures/task-engine/model-context-replay.json',import.meta.url)))[0];
  const compiler=createContextCompiler({...env.options,readDecisionInput:(kind,snapshot)=>{
    const input=original(kind,snapshot);
    input.modelData={...sample.modelData,optionTargets:Object.fromEntries(input.candidates.map(({candidate},i)=>
      [candidate.id,{type:'explore_for_resource',resource:'minecraft:oak_log',option:`direction_${i}`}]))};
    return input;
  }});
  const result=await compiler.prepare(env.request('exception_replan'));
  const text=result.modelRequest.messages[1].content;
  assert.ok(text.includes('path_not_found'));
  assert.ok(text.includes('[3,64,0]'));
});
