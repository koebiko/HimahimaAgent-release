import test from 'node:test';
import assert from 'node:assert/strict';
import { buildModelFacts } from '../../src/competition/task-engine/bridge/model-facts.js';
import { createContextCompiler } from '../../src/competition/task-engine/context/index.js';
import { contextFixture } from '../acceptance/task-engine/m4-fixture.js';

test('inventory failure is an observation gap, never an empty inventory fact', () => {
  const result=buildModelFacts({rawFacts:{inventory:null,inventoryObservations:[{eventId:'old',counts:{}}],
    observations:[{eventId:'failed',query:'inventory',outcome:'unknown'}],unknownQueries:[{query:'inventory',reason:'timeout'}]}});
  assert.equal(result.inventorySummary,undefined);
  assert.equal(result.exception.missingInformation[0].reason,'timeout');
});

test('batch completion is retained for internal auditing but never expanded as an inventory item',async t=>{
  const env=contextFixture(t),original=env.options.readDecisionInput;
  const compiler=createContextCompiler({...env.options,readDecisionInput:(kind,snapshot)=>{
    const input=original(kind,snapshot);
    input.completion={kind:'all',conditions:[input.completion,{kind:'event',eventType:'crafted_batch',
      subject:'batch:01234567890123456789012345678901',quantity:1,scope:'run',sourceConstraint:null}]};
    return input;
  }});
  const prepared=await compiler.prepare(env.request('stage_plan'));
  assert.ok(!prepared.context.resources.some(r=>r.subject.startsWith('batch:')));
});

test('in-process material is described at its actual facility, not promoted to a product',()=>{
  const result=buildModelFacts({now:100,snapshot:{ledger:{facts:[{kind:'in_process',subject:'minecraft:raw_iron',quantity:3,
    knowledge:'known',expiresAt:200,location:{dimension:'overworld',coordinates:[1,64,2]}}]}}});
  assert.deepEqual(result.processing,[{subject:'minecraft:raw_iron',quantity:3,position:[1,64,2],dimension:'overworld'}]);
  assert.ok(!JSON.stringify(result).includes('iron_ingot'));
});

test('search coverage stays explicit, and only identical failures are grouped',()=>{
  const op=pos=>({leaf:{kind:'collect',item:'oak_log',source:{pos}},receipt:{status:'failed',error:{code:'path_not_found'}}});
  const result=buildModelFacts({rawFacts:{observations:[{eventId:'search',query:'find_blocks',types:['oak_log'],radius:64,
    total:100,truncated:true,outcome:'known'}]},operations:[op([1,2,3]),op([1,2,3]),op([4,5,6])]});
  assert.equal(result.observations[0].coverage,'结果被截断');
  const failures=[...result.exception.attempted,result.exception.problem];
  assert.equal(failures.length,2);
  assert.equal(failures[0].occurrences,2);
});

test('overlapping searches and successful discoveries collapse to bounded spatial facts',()=>{
  const result=buildModelFacts({rawFacts:{observations:[
    {eventId:'q1',query:'find_blocks',types:['oak_log'],origin:{pos:[0,64,0]},radius:16,outcome:'known',
      total:2,truncated:true},
    {eventId:'q2',query:'find_blocks',types:['oak_log'],origin:{pos:[8,64,0]},radius:16,outcome:'known',
      total:1,completeCoverage:true},
  ],knownSources:[{sourceEventId:'q1',block:'oak_log',pos:[3,64,0]},
    {sourceEventId:'q2',block:'oak_log',pos:[9,64,0]}]},operations:[{leaf:{kind:'discover',types:['oak_log'],origin:{pos:[12,64,0]},radius:16},
    receipt:{status:'success',operationId:'discover-1'}}]});
  assert.equal(result.observations.length,1);
  assert.equal(result.observations[0].coverage,'结果被截断');
  assert.equal(result.observations[0].reportedTotal,2);
  assert.equal(result.observations[0].found.length,2);
  assert.equal(result.observations[0].discovered,true);
  assert.equal(result.observations[0].origin.length,3);
  assert.equal(result.observations[0].areas,undefined);
  assert.ok(!result.events?.some(event=>event.type==='discover'));
});
