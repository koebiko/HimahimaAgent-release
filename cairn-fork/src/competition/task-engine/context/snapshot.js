import { ProtocolError, validateProtocol } from '../protocol/index.js';
import { validateLedger, equalScope } from '../ledger/index.js';
import { deepFreeze } from '../protocol/schemas.js';

const clone = value => structuredClone(value);

// Capture exactly one M2 snapshot and verify that the run header, ledger view
// and nodes describe the same observation. No later stage may re-read storage.
export async function captureSnapshot(readSnapshot) {
  if (typeof readSnapshot !== 'function') throw new ProtocolError('invalid_semantics', '$.readSnapshot');
  const source = await readSnapshot();
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new ProtocolError('invalid_semantics', '$.snapshot');
  }
  const snapshot = clone(source);
  if (!snapshot.run || !snapshot.ledger || !Array.isArray(snapshot.nodes)) {
    throw new ProtocolError('invalid_semantics', '$.snapshot');
  }
  const run = validateProtocol('RunSnapshot', snapshot.run);
  validateLedger(snapshot.ledger);
  if (!equalScope(run.scope, snapshot.ledger.snapshot.scope)) {
    throw new ProtocolError('invalid_semantics', '$.snapshot.scope');
  }
  if (run.factRevision !== snapshot.ledger.snapshot.factRevision
    || run.eventSequence !== snapshot.ledger.snapshot.eventSequence) {
    throw new ProtocolError('invalid_semantics', '$.snapshot.revision');
  }
  const nodes = snapshot.nodes.map(node => validateProtocol('TaskNode', node));
  const nodeIds = nodes.map(node => node.id);
  if (JSON.stringify(run.nodeIds) !== JSON.stringify(nodeIds)
    || new Set(nodeIds).size !== nodeIds.length) {
    throw new ProtocolError('invalid_semantics', '$.snapshot.nodes');
  }
  return deepFreeze({ ...snapshot, run, nodes });
}
