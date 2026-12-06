import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { validateDecisionForContext } from '../../../src/competition/task-engine/protocol/index.js';
import { captureCode } from '../../../../benchmarks/minecraft/src/storage.js';

async function artifact(base, reference, jsonLines = false) {
  assert.equal(typeof reference?.path, 'string', 'raw artifact path required');
  assert.match(reference.sha256, /^[a-f0-9]{64}$/);
  const bytes = await fs.readFile(path.resolve(base, reference.path));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), reference.sha256, 'artifact changed');
  const text = (reference.path.endsWith('.gz') ? gunzipSync(bytes) : bytes).toString('utf8');
  return jsonLines ? text.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : JSON.parse(text);
}

// This reads existing artifacts only. It never starts a server, model or queue.
test('integrated acceptance: six independent serial live runs and raw decision/effect evidence', async t => {
  const filename = process.env.TASK_ENGINE_ACCEPTANCE_LIVE_MANIFEST;
  assert.ok(filename, 'Full acceptance requires --live-evidence <manifest.json>; use --offline for module-only checks.');
  const manifest = JSON.parse(await fs.readFile(filename, 'utf8'));
  assert.equal(manifest.schemaVersion, 1);
  assert.match(manifest.codeSha, /^[a-f0-9]{64}$/);
  assert.match(manifest.commit, /^[a-f0-9]{40}$/);
  const tempBase = path.resolve(tmpdir());
  const temporary = await fs.mkdtemp(path.join(tempBase, 'task-engine-evidence-'));
  t.after(async () => {
    const absolute = path.resolve(temporary);
    assert.equal(path.dirname(absolute), tempBase);
    assert.ok(path.basename(absolute).startsWith('task-engine-evidence-'));
    await fs.rm(absolute, { recursive: true, force: true });
  });
  const current = await captureCode(fileURLToPath(new URL('../../../../', import.meta.url)), temporary);
  assert.equal(manifest.codeSha, current.sha256, 'live evidence must match current production code, not an old successful build');
  assert.equal(manifest.commit, current.revisions['.']);
  assert.equal(manifest.runs.length, 6);
  assert.deepEqual(manifest.runs.map(entry => entry.id), ['L1', 'L2', 'L3', 'L4', 'L5', 'L6']);
  const runIds = new Set(), prompts = new Map(); let previousEnd = -Infinity;
  for (const entry of manifest.runs) {
    await t.test(entry.id, async () => {
      const base = path.dirname(filename);
      const report = await artifact(base, entry.report);
      const journal = await artifact(base, entry.journal, true);
      const observer = await artifact(base, entry.observer);
      assert.equal(report.agent, 'task-engine'); assert.equal(report.mode, 'live');
      assert.equal(report.setup?.ok, true); assert.equal(report.outcome, 'success');
      assert.equal(report.lastVerdict?.outcome, 'success'); assert.equal(report.safeToContinue, true);
      assert.equal(report.provenance?.codeUnchangedDuringRun, true);
      assert.equal(report.provenance.code.sha256, manifest.codeSha);
      assert.equal(report.provenance.code.revisions['.'], manifest.commit);
      assert.ok(!runIds.has(report.runId), 'cannot reuse a prior run for another scenario'); runIds.add(report.runId);
      const start = Date.parse(report.startedAt), end = Date.parse(report.finishedAt);
      assert.ok(Number.isFinite(start) && Number.isFinite(end) && start >= previousEnd && end >= start, 'runs must be serial');
      previousEnd = end;
      assert.equal(observer.schemaVersion, 1); assert.equal(observer.origin, 'independent_fixture');
      assert.equal(observer.runId, report.runId); assert.ok(observer.events.length > 0);
      assert.ok(observer.events.every((event, i, events) => Number.isFinite(event.atMs)
        && event.atMs >= 0 && (i === 0 || event.atMs >= events[i - 1].atMs)), 'ordered observer clock required');
      assert.ok(journal.every(event => event.runId === report.runId), 'journal belongs to this run');
      const wiring = journal.find(event => event.type === 'controller_config');
      for (const module of ['M5', 'M6', 'M7']) assert.ok(wiring?.modules?.includes(module), `${module} production wiring missing`);
      const requests = journal.filter(event => event.type === 'model_request');
      const expected = { L1: [], L2: [], L3: ['exception_replan'], L4: ['stage_plan', 'goal_reselect'], L5: [], L6: [] }[entry.id];
      assert.deepEqual(requests.map(event => event.context?.kind), expected);
      for (const request of requests) {
        assert.ok(request.body?.model && request.body?.messages?.length >= 2);
        const system = request.body.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
        assert.ok(system.length > 30); prompts.set(request.context.kind, system);
        const applied = journal.filter(event => event.type === 'decision_applied' && event.contextId === request.context.id);
        assert.equal(applied.length, 1); validateDecisionForContext(applied[0].decision, request.context);
        assert.equal(applied[0].decision.action, 'select', 'positive live case needs an applied plan');
        assert.ok(observer.events.some(event => event.type === 'goal_progress' && event.afterContextId === request.context.id
          && Number.isFinite(event.delta) && event.delta > 0), 'observer must see progress after the decision');
      }
      if (entry.id === 'L1' || entry.id === 'L2') {
        assert.equal(report.taskId, entry.id === 'L1' ? '07_iron_pickaxe' : '13_workshop');
        const selected = journal.filter(event => event.type === 'method_selected'); assert.ok(selected.length > 0);
        for (const method of selected) assert.ok(journal.some(event => event.type === 'skill_start'
          && event.operationId === method.operationId && event.methodId === method.methodId), 'registry choice must reach a skill');
      }
      if (entry.id === 'L3') {
        const failure = journal.findIndex(event => event.type === 'node_blocked');
        const exhausted = journal.findIndex(event => event.type === 'recovery_exhausted');
        const asked = journal.findIndex(event => event.type === 'model_request');
        assert.ok(failure >= 0 && exhausted > failure && asked > exhausted);
      }
      if (entry.id === 'L5') {
        for (const batch of ['response_lost_after_commit', 'request_lost_before_commit']) {
          const forwarded = observer.events.filter(event => event.type === 'transport_forward' && event.batch === batch && event.forwarded);
          assert.equal(forwarded.length, 1, `${batch}: exactly one actual dispatch`);
          assert.ok(observer.events.some(event => event.type === 'worker_restarted' && event.batch === batch));
          const balance = observer.events.find(event => event.type === 'batch_balance' && event.batch === batch);
          assert.ok(Number.isSafeInteger(balance?.expectedUnits) && balance.expectedUnits > 0);
          assert.equal(balance.loadedUnits, balance.expectedUnits); assert.equal(balance.takenUnits, balance.expectedUnits);
          assert.equal(balance.finalInputUnits, 0);
        }
      }
      if (entry.id === 'L6') {
        for (const reason of ['danger', 'cancelled']) {
          const interrupt = observer.events.find(event => event.type === 'interrupted' && event.reason === reason);
          const idle = observer.events.find(event => event.type === 'idle_confirmed' && event.reason === reason);
          assert.ok(interrupt && idle && idle.atMs >= interrupt.atMs);
          assert.ok(idle.atMs - interrupt.atMs <= observer.cleanupTimeoutMs);
          assert.ok(!observer.events.some(event => event.type === 'action_dispatch'
            && event.atMs > interrupt.atMs && event.atMs < idle.atMs), 'no new action while stop unconfirmed');
        }
      }
    });
  }
  assert.equal(new Set(prompts.values()).size, 3, 'real calls must use three separate prompts');
});
