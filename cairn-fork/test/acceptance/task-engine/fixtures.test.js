import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProtocol, validateDecisionForContext } from '../../../src/competition/task-engine/protocol/index.js';
import { context, decisionFor, method, operation, receipt, decisionFixture, triggers } from './helpers.js';

test('acceptance fixtures conform to M0 without authorizing synthetic runtime observations', () => {
  for (const kind of ['stage_plan', 'exception_replan', 'goal_reselect']) {
    const request = context(kind, decisionFixture().state);
    validateProtocol('DecisionContext', request); validateDecisionForContext(decisionFor(request), request);
    assert.ok(triggers(kind));
  }
  validateProtocol('MethodSpec', method()); validateProtocol('OperationIntent', operation());
  validateProtocol('ExecutionReceipt', receipt(operation()));
});
