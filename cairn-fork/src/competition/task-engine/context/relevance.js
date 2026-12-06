// Build the bounded requirement closure for a decision: owner subtree,
// dependencies, candidate methods and the facts they can touch.

function addConstraint(constraint, state) {
  if (!constraint) return;
  if (typeof constraint.facilityType === 'string') state.subjects.add(constraint.facilityType);
  if (typeof constraint.bindingId === 'string') state.bindings.add(constraint.bindingId);
}

function addCondition(condition, state) {
  if (!condition || typeof condition !== 'object') return;
  if (condition.kind === 'item') {
    state.subjects.add(condition.item);
    state.itemSubjects.add(condition.item);
    return;
  }
  if (condition.kind === 'location') {
    state.subjects.add(condition.locationTag);
    return;
  }
  if (condition.kind === 'event') {
    state.subjects.add(condition.subject);
    // Batch event subjects identify operations, not inventory items.
    if (!condition.subject.startsWith('batch:')) state.itemSubjects.add(condition.subject);
    if (condition.eventType) state.eventTypes.add(condition.eventType);
    addConstraint(condition.sourceConstraint, state);
    return;
  }
  if (Array.isArray(condition.conditions)) {
    for (const child of condition.conditions) addCondition(child, state);
  }
}

function addMethod(method, state) {
  if (!method) return;
  state.methodIds.add(method.id);
  for (const input of method.inputs) {
    state.subjects.add(input.item);
    state.itemSubjects.add(input.item);
  }
  for (const output of method.outputs) {
    state.subjects.add(output.item);
    state.itemSubjects.add(output.item);
  }
  for (const condition of method.preconditions) addCondition(condition, state);
  for (const constraint of method.sourceConstraints) addConstraint(constraint, state);
}

function newNodeIds(nodes, ownerNodeId) {
  const byId = new Map(nodes.map(node => [node.id, node]));
  const related = new Set();
  const addAncestors = id => {
    let current = byId.get(id);
    while (current && !related.has(current.id)) {
      related.add(current.id);
      current = current.parentId === null ? null : byId.get(current.parentId);
    }
  };
  addAncestors(ownerNodeId);
  const byParent = new Map();
  for (const node of nodes) {
    if (node.parentId === null || node.status === 'cancelled') continue;
    if (!byParent.has(node.parentId)) byParent.set(node.parentId, []);
    byParent.get(node.parentId).push(node.id);
  }
  const descendants = [ownerNodeId];
  while (descendants.length) {
    const id = descendants.pop();
    for (const child of byParent.get(id) ?? []) {
      if (!related.has(child)) {
        related.add(child);
        descendants.push(child);
      }
    }
  }
  const pending = [...related];
  while (pending.length) {
    const node = byId.get(pending.pop());
    for (const dependencyId of node.dependencyIds) {
      if (related.has(dependencyId)) continue;
      addAncestors(dependencyId);
      pending.push(dependencyId);
    }
  }
  return { related, byId };
}

export function computeActiveInvalidations(facts, policy) {
  const mapping = policy?.invalidationEventTypes ?? {};
  const events = facts.filter(fact => fact.kind === 'event'
    && Object.hasOwn(mapping, fact.eventType));
  const active = new Map();
  if (!events.length) return active;
  for (const fact of facts) {
    if (fact.kind !== 'facility') continue;
    for (const event of events) {
      if (mapping[event.eventType] !== fact.kind) continue;
      if (event.subject !== fact.subject) continue;
      if (event.facilityBindingId !== fact.facilityBindingId) continue;
      if (event.eventSequence <= fact.eventSequence) continue;
      if (!active.has(fact.id)) active.set(fact.id, []);
      active.get(fact.id).push(event);
    }
  }
  return active;
}

export function buildRelevance({ snapshot, input, candidates, ownerNodeId, policy, registry }) {
  const state = { subjects: new Set(), itemSubjects: new Set(), bindings: new Set(),
    eventTypes: new Set(), methodIds: new Set() };
  addCondition(input.completion, state);
  for (const constraint of input.sourceConstraints) addConstraint(constraint, state);
  for (const candidate of candidates) {
    for (const methodId of candidate.methodIds) {
      addMethod(registry.getMethod(methodId), state);
    }
    addCondition(candidate.candidate.proposal.completion, state);
    addCondition(candidate.candidate.proposal.exitCondition, state);
    for (const constraint of candidate.candidate.proposal.sourceConstraints) addConstraint(constraint, state);
    for (const retained of candidate.candidate.proposal.retainResources) {
      state.subjects.add(retained.item);
      state.itemSubjects.add(retained.item);
    }
  }
  const { related, byId } = newNodeIds(snapshot.nodes, ownerNodeId);
  for (const id of related) {
    const node = byId.get(id);
    addCondition(node.completion, state);
    addCondition(node.waitingFor, state);
    if (node.methodId) addMethod(registry.getMethod(node.methodId), state);
  }
  const factIds = new Set();
  const facts = snapshot.ledger.facts.filter(fact => {
    const relevant = state.subjects.has(fact.subject)
      || (fact.facilityBindingId !== null && state.bindings.has(fact.facilityBindingId))
      || (fact.kind === 'in_process' && related.has(fact.ownerId));
    if (relevant) factIds.add(fact.id);
    return relevant;
  });
  const reservations = snapshot.ledger.reservations.filter(reservation =>
    factIds.has(reservation.factId) || related.has(reservation.ownerNodeId));
  const extraIds = new Set(reservations.map(reservation => reservation.factId)
    .filter(id => !factIds.has(id)));
  if (extraIds.size) {
    for (const fact of snapshot.ledger.facts) {
      if (extraIds.has(fact.id)) {
        facts.push(fact);
        factIds.add(fact.id);
      }
    }
  }
  return {
    nodeIds: [...related].sort(),
    facts,
    reservations,
    itemSubjects: [...state.itemSubjects].sort(),
    bindingIds: [...state.bindings].sort(),
    methodIds: [...state.methodIds].sort(),
    activeInvalidations: computeActiveInvalidations(facts, policy),
  };
}
