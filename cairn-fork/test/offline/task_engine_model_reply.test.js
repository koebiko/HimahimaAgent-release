import test from 'node:test';
import assert from 'node:assert/strict';
import { context } from '../acceptance/task-engine/helpers.js';
import { decisionFixture, triggers, replyFor } from '../acceptance/task-engine/helpers.js';
import { createDecisionCoordinator } from '../../src/competition/task-engine/decision/index.js';

test('structured goals bind to original internal candidates and reject forged metadata or target parameters', async () => {
  const module = await import('../../src/competition/task-engine/decision/model-reply.js').catch(() => ({}));
  assert.equal(typeof module.parseModelReply, 'function');
  const internal = context('exception_replan', {now:1000,planRevision:1,factRevision:1,eventSequence:3,semanticKey:'reply',
    budget:{runDeadlineAt:120000,deadlineAt:120000,maxAttempts:2,attemptsUsed:0,maxModelCalls:3,modelCallsUsed:0}});
  const target={type:'explore_for_resource',resource:'minecraft:oak_log',option:'south'};
  const bindings=[{option:'south',candidateId:internal.candidates[0].id,target}];
  const reply={decision:'set_goal',target,reasonCode:'source_unreachable'};
  const parsed=module.parseModelReply(JSON.stringify(reply),{context:internal,bindings});
  assert.equal(parsed.candidateId,internal.candidates[0].id);
  assert.equal(parsed.contextId,internal.id);
  assert.equal(parsed.reason,'source_unreachable');
  for(const bad of [ {...reply,target:{...target,resource:'minecraft:diamond'}}, {...reply,contextId:'other'},
    {...reply,target:{...target,option:'invented'}}, {...reply,decision:'end',target:null},
    {...reply,target:{...target,code:'give()'}}, {...reply,reasonCode:'anything'} ]) {
    assert.throws(()=>module.parseModelReply(JSON.stringify(bad),{context:internal,bindings}));
  }
  assert.throws(()=>module.parseModelReply('{"decision":"blocked","decision":"set_goal","target":null,"reasonCode":"insufficient_information"}',{context:internal,bindings}));
  assert.throws(()=>module.parseModelReply('{"decision":"set_goal","target":{"type":"explore_for_resource","option":"north","option":"south","resource":"minecraft:oak_log"},"reasonCode":"source_unreachable"}',{context:internal,bindings}));
});

test('new decision-relevant readable evidence invalidates an in-flight reply even if candidate IDs are unchanged',async()=>{
  const env=decisionFixture(),prepare=env.options.prepareDecision;
  env.options.prepareDecision=async kind=>{
    const prepared=await prepare(kind);
    if(env.state.factRevision===1)return prepared;
    const messages=structuredClone(prepared.modelRequest.messages);
    const view=JSON.parse(messages[1].content);
    view.events=[{type:'facility_destroyed',position:[1,64,2]}];
    messages[1].content=JSON.stringify(view);
    return {...prepared,modelRequest:{...prepared.modelRequest,messages}};
  };
  env.respondWith(async request=>{env.state.factRevision++;env.state.eventSequence++;return JSON.stringify(replyFor(request));});
  const result=await createDecisionCoordinator(env.options).evaluate({cycleId:'changed-visible-evidence',signals:triggers('stage_plan')});
  assert.equal(result.status,'blocked');
  assert.equal(result.reason,'stale_decision');
  assert.equal(env.applied.length,0);
});
