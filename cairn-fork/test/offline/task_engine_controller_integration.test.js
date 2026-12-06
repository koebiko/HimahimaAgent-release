import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompetitionClient } from '../../src/competition/adapter.js';
import { runAchievementController } from '../../src/competition/task-engine/controller.js';
import { restoreTaskRuntime } from '../../src/competition/task-engine/runtime/index.js';

const scope = { worldId: 'world:integration', sessionId: 'session:integration', runId: 'run:integration' };
const versions = { code: 'offline-fixture', catalog: 'fixture', config: 'fixture', prompt: 'fixture', model: null };
const item = (name, quantity) => ({ kind: 'item', item: name, quantity, scope: 'current' });
const event = (name, quantity) => ({ kind: 'event', eventType: 'crafted', subject: name,
  quantity, scope: 'run', sourceConstraint: null });
function task(id, output, quantity, crafted = true) {
  return { goal: { schemaVersion: '1.0.0', id, title: id, score: 1, contentStatus: 'implemented',
    eligibility: 'eligible', eligibilityEvidenceIds: ['rule:offline'], requiredCapabilities: [], routes: [],
    sources: [{ document: 'test fixture', revision: '1', license: null, adaptation: 'Synthetic offline goal, no live claim.' }],
    completion: crafted ? { kind: 'all', conditions: [item(output, quantity), event(output, quantity)] } : item(output, quantity) },
    target: { item: output, quantity, mode: 'total' }, requirements: { craftedThisRun: crafted }, sourceConstraints: [] };
}
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-integration-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('controller-integration-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const counts = { oak_log: 1 }, calls = [];
  const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:9', serialObservations: true });
  client.call = async (route, body) => {
    calls.push(route);
    if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
      on_ground: true, pos: [0, 64, 0], dimension: 'overworld', busy: null };
    if (route === 'inventory') return { items: Object.entries(counts).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'advancements') return { ready: false };
    if (route === 'craft') {
      if (body.item === 'oak_planks' && counts.oak_log > 0) { counts.oak_log--; counts.oak_planks = (counts.oak_planks ?? 0) + 4; return { gained: 4 }; }
      if (body.item === 'stick' && counts.oak_planks >= 2) { counts.oak_planks -= 2; counts.stick = (counts.stick ?? 0) + 4; return { gained: 4 }; }
      throw new Error('missing_fixture_recipe_input');
    }
    if (route === 'stop') return {};
    throw new Error(`unexpected:${route}`);
  };
  const at = Date.now(), budget = { runDeadlineAt: at + 30000, deadlineAt: at + 30000,
    maxAttempts: 20, maxModelCalls: 0, attemptsUsed: 0, modelCallsUsed: 0 };
  return { directory, client, counts, calls, budget };
}

test('controller refreshes and reconciles an interrupted craft, then continues the original goal', async t => {
  const f = fixture(t), call = f.client.call;
  let interrupted = false;
  f.client.call = async (route, body) => {
    if (route === 'craft' && !interrupted) {
      interrupted = true;
      throw Object.assign(new Error('hurt before craft'), { code: 'interrupted' });
    }
    return call(route, body);
  };
  const result = await runAchievementController({ ...f, scope: { ...scope, runId: 'run:interrupted' }, versions,
    task: task('generic:planks', 'minecraft:oak_planks', 4) });
  assert.equal(result.status, 'success', result.reason);
  assert.ok(result.runtime.reconciliations.some(entry => entry.outcome === 'no_effect'));
  assert.equal(f.counts.oak_planks, 4);
});

test('controller crosses resource-free regions and uses the production budget only when collecting', async t => {
  const f = fixture(t), call = f.client.call;
  delete f.counts.oak_log;
  let z = 0, moves = 0, removed = false;
  f.client.call = async (route, body) => {
    if (route === 'status') return { ...(await call(route, body)), pos: [0,64,z] };
    if (route === 'move_to') { z = body.z; moves++; return { pos:[0,64,z] }; }
    if (route === 'find_blocks') return { total: z <= -256 && !removed ? 1 : 0,
      blocks: z <= -256 && !removed ? [{ name:'oak_log',pos:[0,64,z-1] }] : [] };
    if (route === 'get_block') return { name: removed ? 'air' : 'oak_log', pos: body.pos };
    if (route === 'dig') { removed = true; f.counts.oak_log = 1; return { dug:'oak_log',gained:{oak_log:1} }; }
    return call(route, body);
  };
  const result = await runAchievementController({ ...f, budget: { ...f.budget, maxAttempts:2 },
    scope: { ...scope, runId:'run:desert' }, versions, task:task('generic:log','minecraft:oak_log',1,false) });
  assert.equal(result.status,'success',result.reason);
  assert.ok(moves >= 11);
  assert.equal(result.runtime.run.budget.attemptsUsed,1);
});

test('controller surfaces through HTTP before resuming a production action', async t => {
  const f = fixture(t), call = f.client.call;
  let submerged = true, ascents = 0;
  f.client.call = async (route, body) => {
    if (route === 'status') return { ...(await call(route, body)),
      in_water:submerged, submerged, oxygen:submerged ? 3 : 20 };
    if (route === 'move') { ascents++; submerged = false; return {pos:[0,65,0]}; }
    if (route === 'craft') assert.equal(submerged,false,'production must wait until breathing is restored');
    return call(route, body);
  };
  const result = await runAchievementController({ ...f,scope:{...scope,runId:'run:water'},versions,
    task:task('generic:planks','minecraft:oak_planks',4) });
  assert.equal(result.status,'success',result.reason);
  assert.ok(ascents>0);
});

test('a dig interrupted after obtaining its item is not repeated or discarded', async t => {
  const f = fixture(t), call = f.client.call;
  delete f.counts.oak_log;
  let digs = 0, removed = false;
  f.client.call = async (route,body) => {
    if (route === 'find_blocks') return {total:removed?0:1,blocks:removed?[]:[{name:'oak_log',pos:[1,64,0]}]};
    if (route === 'get_block') return {name:removed?'air':'oak_log',pos:body.pos};
    if (route === 'dig') {
      digs++; removed = true; f.counts.oak_log = 1;
      throw Object.assign(new Error('hurt after block was mined'),{code:'interrupted'});
    }
    return call(route,body);
  };
  const result = await runAchievementController({...f,scope:{...scope,runId:'run:partial-dig'},versions,
    task:task('generic:log','minecraft:oak_log',1,false)});
  assert.equal(result.status,'success',result.reason);
  assert.equal(digs,1);
  assert.equal(f.counts.oak_log,1);
});

test('a removed source without recovered yield is settled blocked and another source is used', async t => {
  const f = fixture(t), call = f.client.call;
  delete f.counts.oak_log;
  const removed = new Set();
  f.client.call = async (route, body) => {
    if (route === 'find_blocks') return { total: 2 - removed.size,
      blocks: [1, 4].filter(value => !removed.has(value)).map(value => ({ name: 'oak_log', pos: [value, 64, 0] })) };
    if (route === 'get_block') return { name: removed.has(body.pos?.[0] ?? body.x) ? 'air' : 'oak_log',
      pos: body.pos ?? [body.x, body.y, body.z] };
    if (route === 'dig') {
      const position = body.pos?.[0] ?? body.x;
      assert.ok(!removed.has(position), 'unknown collection must not be replayed');
      removed.add(position);
      if (position === 4) f.counts.oak_log = 1;
      return { dug: 'oak_log', gained: position === 4 ? { oak_log: 1 } : {} };
    }
    return call(route, body);
  };
  const result = await runAchievementController({ ...f, maxIterations: 20,
    scope: { ...scope, runId: 'run:blocked-residual' }, versions,
    task: task('generic:log', 'minecraft:oak_log', 1, false) });
  assert.equal(result.status, 'success', result.reason);
  assert.ok(result.runtime.reconciliations.some(entry => entry.outcome === 'blocked'));
  assert.equal(removed.size, 2);
});

test('a temporary observation failure is retried before any production dispatch', async t => {
  const f = fixture(t), call = f.client.call;
  let failures = 0;
  const events = [];
  f.client.call = async (route, body) => {
    if (route === 'inventory' && failures++ === 0) throw Object.assign(new Error('temporary connection reset'), { code: 'ECONNRESET' });
    return call(route, body);
  };
  const result = await runAchievementController({ ...f, recoveryPolicy: { observationDelays: [1, 1, 1] },
    trace: async (type, fields) => events.push({ type, fields }),
    scope: { ...scope, runId: 'run:transient-observation' }, versions,
    task: task('generic:planks', 'minecraft:oak_planks', 4) });
  assert.equal(result.status, 'success', result.reason);
  assert.ok(events.some(entry => entry.type === 'observation_retry'));
  assert.equal(result.runtime.moduleStates['controller:state'].value.recoveryPolicy.observationFailures, 0);
});

test('an unresolved craft is terminal-lost after bounded checks without replaying its write', async t => {
  const f = fixture(t), call = f.client.call;
  let writes = 0;
  const events = [];
  f.client.call = async (route, body) => {
    if (route === 'craft') {
      writes++;
      f.counts.oak_log = 0;
      throw Object.assign(new Error('response lost after consuming input'), { code: 'request_timeout' });
    }
    // After the terminal lost close the controller replans from the last verified
    // snapshot; exploration must not crash the fixture on unhandled routes.
    if (route === 'get_block') return { name: 'air', pos: body.pos ?? [body.x, body.y, body.z] };
    if (route === 'move_to') return { pos: [body.x, body.y ?? 64, body.z] };
    return call(route, body);
  };
  const result = await runAchievementController({ ...f, maxIterations: 6,
    recoveryPolicy: { maxReconcileRounds: 1 }, trace: async type => events.push(type),
    scope: { ...scope, runId: 'run:quarantine' }, versions,
    task: task('generic:planks', 'minecraft:oak_planks', 4) });
  assert.notEqual(result.status, 'infra_error');
  assert.equal(writes, 1);
  assert.ok(events.includes('operation_quarantined'));
  assert.ok(events.includes('operation_lost'));
  assert.equal(result.runtime.run.reconcileOperationIds.length, 0);
  const lost = result.runtime.reconciliations.find(entry => entry.outcome === 'lost');
  assert.ok(lost, 'bounded reconciliation must end in a terminal lost close');
  assert.equal(lost.lostReason, 'reconciliation_exhausted');
});

test('controller digs stairs out of a two-block pit and resumes its blocked collection', async t => {
  const f=fixture(t), call=f.client.call, world=new Map(); delete f.counts.oak_log;
  let position={x:0.5,y:64,z:0.5}, removed=false;
  const key=p=>p.join(',');
  const name=p=>world.get(key(p)) ?? (key(p)==='3,66,0' && !removed ? 'oak_log'
    : p[1]<64 || p[0]>=1 && p[1]<66 ? 'dirt':'air');
  f.client.call=async(route,body)=>{
    if(route==='status') return {...await call(route,body),pos:[position.x,position.y,position.z]};
    if(route==='find_blocks') return {total:removed?0:1,blocks:removed?[]:[{name:'oak_log',pos:[3,66,0]}]};
    if(route==='get_block') {const p=body.pos ?? [body.x,body.y,body.z];return {name:name(p),pos:p,harvest_tool_ok:position.y>=66};}
    if(route==='move_to') {
      const target=[Math.floor(body.x),Math.floor(body.y ?? position.y),Math.floor(body.z)];
      if(name([target[0],target[1]-1,target[2]])==='air' || name(target)!=='air'
        || body.y>position.y+1.1) throw Object.assign(new Error('pit wall'),{code:'path_not_found'});
      position={x:body.x,y:body.y ?? position.y,z:body.z};return {pos:[position.x,position.y,position.z]};
    }
    if(route==='dig') {
      const p=body.pos ?? [body.x,body.y,body.z], block=name(p);
      if(block==='oak_log') {
        if(position.y<66) throw Object.assign(new Error('pit wall'),{code:'out_of_reach'});
        removed=true;f.counts.oak_log=1;return {dug:block,gained:{oak_log:1}};
      }
      assert.equal(block,'dirt');world.set(key(p),'air');f.counts.dirt=(f.counts.dirt??0)+1;
      return {dug:block,gained:{dirt:1}};
    }
    return call(route,body);
  };
  const result=await runAchievementController({...f,scope:{...scope,runId:'run:pit'},versions,
    task:task('generic:log','minecraft:oak_log',1,false)});
  assert.equal(result.status,'success',result.reason);
  assert.ok(position.y>=66);
  assert.ok(result.runtime.reconciliations.length>0);
});

test('controller clears an observed leaf obstruction and retries the original log', async t => {
  const f=fixture(t), call=f.client.call;delete f.counts.oak_log;
  let leaf=true, log=true, leavesDug=0;
  f.client.call=async(route,body)=>{
    if(route==='find_blocks') return {total:log?1:0,blocks:log?[{name:'oak_log',pos:[2,64,0]}]:[]};
    if(route==='get_block') {
      const p=body.pos ?? [body.x,body.y,body.z];
      return {name:p[1]===63?'dirt':p.join()==='1,64,0' && leaf?'oak_leaves'
        :p.join()==='2,64,0' && log?'oak_log':'air',pos:p,harvest_tool_ok:!leaf};
    }
    if(route==='move_to' && leaf) throw Object.assign(new Error('leaves block approach'),{code:'path_not_found'});
    if(route==='dig') {
      const p=body.pos ?? [body.x,body.y,body.z];
      if(p.join()==='1,64,0') {leaf=false;leavesDug++;return {dug:'oak_leaves',gained:{}};}
      if(leaf) throw Object.assign(new Error('leaf obstruction'),{code:'out_of_reach'});
      log=false;f.counts.oak_log=1;return {dug:'oak_log',gained:{oak_log:1}};
    }
    return call(route,body);
  };
  const result=await runAchievementController({...f,scope:{...scope,runId:'run:leaves'},versions,
    task:task('generic:log','minecraft:oak_log',1,false)});
  assert.equal(result.status,'success',result.reason);
  assert.equal(leavesDug,1);
  assert.equal(f.counts.oak_log,1);
});

test('partial byte-counter policy from a worker retains the controller defaults', async t => {
  const f=fixture(t);
  const result=await runAchievementController({...f,scope:{...scope,runId:'run:worker-policy'},versions,
    contextPolicy:{maxInputBytes:3584,hardMaxInputBytes:3584},
    task:task('generic:planks','minecraft:oak_planks',4)});
  assert.equal(result.status,'success',result.reason);
});

test('formal v2 controller crafts through real M2/M3/M6/M7 and persists receipts without a model call', async t => {
  const f = fixture(t);
  const result = await runAchievementController({ ...f, scope, versions,
    task: task('generic:planks', 'minecraft:oak_planks', 4) });
  assert.equal(result.status, 'success', JSON.stringify({ reason: result.reason, receipts: result.runtime?.receipts,
    counts: f.counts, calls: f.calls }));
  assert.equal(result.modelCalls, 0);
  assert.equal(f.calls.filter(route => route === 'craft').length, 1);
  assert.equal(result.runtime.receipts.length, 1);
  assert.equal(result.runtime.run.budget.attemptsUsed, 1);
  assert.ok(result.runtime.ledger.facts.some(fact => fact.eventType === 'crafted'));
  assert.ok(result.runtime.moduleStates['controller:state']);
  assert.ok(result.metrics.phases.execute.count > 0);
  const restored = await runAchievementController({ ...f, scope, versions,
    task: task('generic:planks', 'minecraft:oak_planks', 4) });
  assert.equal(restored.status, 'success', restored.reason);
  assert.equal(restored.runtime.run.budget.attemptsUsed, 1);
  assert.equal(f.calls.filter(route => route === 'craft').length, 1);
});

test('formal controller preserves one ledger and budget when advancing to a second generic goal', async t => {
  const f = fixture(t);
  const result = await runAchievementController({ ...f, scope, versions,
    tasks: [task('generic:planks', 'minecraft:oak_planks', 4), task('generic:sticks', 'minecraft:stick', 4)] });
  assert.equal(result.status, 'success', result.reason);
  assert.equal(result.runtime.archivedStages.length, 1);
  assert.equal(result.runtime.run.budget.runDeadlineAt, f.budget.runDeadlineAt);
  assert.equal(result.runtime.run.budget.attemptsUsed, 2);
  assert.ok(result.runtime.ledger.facts.some(fact => fact.eventType === 'crafted' && fact.subject === 'minecraft:oak_planks'));
});

test('restart reconciles a persisted undelivered craft before retrying, with the original attempt budget', async t => {
  const f = fixture(t), goal = task('generic:planks', 'minecraft:oak_planks', 4);
  const done = await runAchievementController({ ...f, scope, versions, task: goal });
  assert.equal(done.status, 'success');
  // Construct the exact crash checkpoint after durable intent, before dispatch.
  const lines = fs.readFileSync(path.join(f.directory, 'events.jsonl'), 'utf8').trim().split('\n');
  const parsed = lines.map(line => JSON.parse(line));
  const intentIndex = parsed.findIndex(entry => JSON.stringify(entry).includes('operation_intent'));
  assert.ok(intentIndex >= 0);
  fs.writeFileSync(path.join(f.directory, 'events.jsonl'), `${lines.slice(0, intentIndex + 1).join('\n')}\n`);
  // The checkpoint otherwise contains later confirmed completion.
  for (const name of fs.readdirSync(f.directory).filter(name => /snapshot|checkpoint/.test(name))) fs.unlinkSync(path.join(f.directory, name));
  f.counts.oak_log = 1; delete f.counts.oak_planks;
  const before = f.calls.filter(route => route === 'craft').length;
  const trace = [];
  const restored = await runAchievementController({ ...f, scope, versions, task: goal,
    trace: async (type, fields) => { if (type === 'task_operation') trace.push(fields); } });
  assert.equal(restored.status, 'success', JSON.stringify({ reason: restored.reason, trace, receipts: restored.runtime?.receipts }));
  assert.equal(restored.runtime.reconciliations.length, 1);
  assert.equal(restored.runtime.reconciliations[0].outcome, 'no_effect');
  assert.equal(restored.runtime.run.budget.attemptsUsed, 2);
  assert.equal(f.calls.filter(route => route === 'craft').length - before, 1);
});
