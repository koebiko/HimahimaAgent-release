import { createProtocolRegistry, ProtocolError, validateProtocol } from '../protocol/index.js';

const identifier = value => typeof value === 'string' && /^[a-zA-Z0-9_.:/@-]{1,160}$/.test(value);
const count = (value, path, minimum = 0) => {
  if (!Number.isSafeInteger(value) || value < minimum) throw new ProtocolError('invalid_semantics', path);
  return value;
};
const quantityMap = (input, path) => {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ProtocolError('invalid_semantics', path);
  return new Map(Object.entries(input).map(([item, quantity]) => {
    if (!identifier(item)) throw new ProtocolError('invalid_semantics', path);
    return [item, count(quantity, `${path}.${item}`)];
  }));
};
const rejectPlan = (status, reason) => { throw Object.assign(new Error(reason), { status }); };
const copyState = state => ({ stock: new Map(state.stock), protected: new Map(state.protected), steps: [...state.steps] });

export function createMethodRegistry() {
  const protocol = createProtocolRegistry();
  const methods = new Map(), skills = new Map();

  function checkSupport({ stageId, methodId } = {}) {
    const missing = new Set();
    let supported = true;
    const inspect = spec => {
      if (!spec) { supported = false; return; }
      const result = protocol.checkSupport(spec);
      if (result.status !== 'supported') supported = false;
      result.missingCapabilities.forEach(capability => missing.add(capability));
      if (spec.skillId && !skills.has(spec.skillId)) {
        supported = false;
        missing.add(spec.skillId);
      }
    };
    if (stageId) {
      const stage = protocol.get('StageSpec', stageId);
      inspect(stage);
      if (stage && methodId && !stage.methodIds.includes(methodId)) supported = false;
      for (const selected of methodId ? [methodId] : stage?.methodIds ?? []) inspect(methods.get(selected));
    } else if (methodId) inspect(methods.get(methodId));
    else supported = false;
    return { status: supported ? 'supported' : 'unsupported', missingCapabilities: [...missing].sort() };
  }

  function resolve(request) {
    const { target, inventory = {}, otherReservations = {}, inProcess = {}, facilities = [],
      sourceConstraints = [], maxDependencyDepth = 16 } = request ?? {};
    if (!target || !identifier(target.item) || !['total', 'incremental'].includes(target.mode)) {
      throw new ProtocolError('invalid_semantics', '$.target');
    }
    count(target.quantity, '$.target.quantity', 1);
    count(maxDependencyDepth, '$.maxDependencyDepth', 1);
    const stock = quantityMap(inventory, '$.inventory');
    const reservations = quantityMap(otherReservations, '$.otherReservations');
    const processing = quantityMap(inProcess, '$.inProcess');
    if (!Array.isArray(facilities) || !Array.isArray(sourceConstraints)) throw new ProtocolError('invalid_semantics', '$.facilities');
    for (const [item, reserved] of reservations) stock.set(item, Math.max(0, (stock.get(item) ?? 0) - reserved));
    const initial = { stock, protected: new Map(), steps: [] };
    const conditionSatisfied = (condition, stock) => condition.kind === 'item'
      ? (stock.get(condition.item) ?? 0) >= condition.quantity
      : condition.kind === 'all' ? condition.conditions.every(nested => conditionSatisfied(nested, stock))
        : condition.kind === 'any' && condition.conditions.some(nested => conditionSatisfied(nested, stock));

    const requireFacility = constraints => {
      for (const constraint of constraints) {
        if (!constraint || !identifier(constraint.facilityType) || !identifier(constraint.bindingId)
          || typeof constraint.sameFacility !== 'boolean' || !['run', 'session'].includes(constraint.scope)) {
          throw new ProtocolError('invalid_semantics', '$.sourceConstraints');
        }
        if (!facilities.some(facility => facility.verified === true && facility.type === constraint.facilityType
          && facility.bindingId === constraint.bindingId)) rejectPlan('blocked', 'source_facility_unverified');
      }
    };
    function requireCondition(condition, state, path) {
      if (condition.kind === 'item') return ensure(condition.item, condition.quantity, state, path);
      if (condition.kind === 'all') {
        for (const nested of condition.conditions) requireCondition(nested, state, path);
        return;
      }
      if (condition.kind === 'any') {
        for (const nested of condition.conditions) {
          const trial = copyState(state);
          try {
            requireCondition(nested, trial, path);
            Object.assign(state, trial);
            return;
          } catch (error) { if (!error.status) throw error; }
        }
      }
      rejectPlan('blocked', 'precondition_observation_required');
    }
    function ensure(item, requested, state, path = []) {
      const deficit = requested - (state.stock.get(item) ?? 0);
      if (deficit <= 0) return;
      if ((processing.get(item) ?? 0) > 0) rejectPlan('waiting', 'owned_output_in_process');
      if (path.includes(item)) rejectPlan('blocked', 'dependency_cycle');
      if (path.length >= maxDependencyDepth) rejectPlan('blocked', 'dependency_depth_exceeded');
      const candidates = [...methods.values()].filter(method => method.outputs.some(output => output.item === item));
      const supported = candidates.filter(method => checkSupport({ methodId: method.id }).status === 'supported');
      if (!supported.length) rejectPlan(path.length ? 'blocked' : 'unsupported', 'unsupported_dependency_method');
      const needsDependencies = method => {
        const produced = method.outputs.find(output => output.item === item).quantity;
        const executions = Math.ceil(deficit / produced);
        return method.inputs.some(input => (state.stock.get(input.item) ?? 0)
          - (input.consumed ? state.protected.get(input.item) ?? 0 : 0)
          < input.quantity * (input.consumed ? executions : 1));
      };
      const failures = [];
      for (const method of supported.sort((left, right) =>
        Number(needsDependencies(left)) - Number(needsDependencies(right)) || left.id.localeCompare(right.id))) {
        const trial = copyState(state);
        const produced = method.outputs.find(output => output.item === item).quantity;
        const executions = count(Math.ceil(deficit / produced), '$.executions', 1);
        const inputs = method.inputs.map(input => ({ ...input,
          quantity: count(input.quantity * (input.consumed ? executions : 1), '$.inputs.quantity', 1) }));
        const outputs = method.outputs.map(output => ({ ...output,
          quantity: count(output.quantity * executions, '$.outputs.quantity', 1) }));
        try {
          requireFacility(method.sourceConstraints);
          for (const requested of sourceConstraints.filter(constraint => constraint.sameFacility)) {
            const bindings = method.sourceConstraints.filter(constraint => constraint.facilityType === requested.facilityType);
            if (bindings.some(binding => binding.bindingId !== requested.bindingId || binding.scope !== requested.scope)) {
              rejectPlan('blocked', 'source_facility_mismatch');
            }
            if (item === target.item && !bindings.some(binding => binding.bindingId === requested.bindingId)) {
              rejectPlan('blocked', 'source_facility_unbound');
            }
          }
          const nextPath = [...path, item];
          for (const condition of method.preconditions) requireCondition(condition, trial, nextPath);
          const shortages = [];
          for (const input of inputs.filter(input => input.consumed)) {
            const available = Math.max(0, (trial.stock.get(input.item) ?? 0) - (trial.protected.get(input.item) ?? 0));
            const held = Math.min(input.quantity, available);
            trial.stock.set(input.item, (trial.stock.get(input.item) ?? 0) - held);
            if (held < input.quantity) shortages.push({ ...input, quantity: input.quantity - held });
          }
          const tools = inputs.filter(input => !input.consumed);
          const inheritedProtection = new Map(trial.protected);
          for (const input of tools) {
            ensure(input.item, input.quantity, trial, nextPath);
            trial.protected.set(input.item, Math.max(input.quantity, trial.protected.get(input.item) ?? 0));
          }
          for (const input of shortages) {
            ensure(input.item, count(input.quantity + (trial.protected.get(input.item) ?? 0), '$.protectedQuantity'), trial, nextPath);
            trial.stock.set(input.item, trial.stock.get(input.item) - input.quantity);
          }
          const beforeConsumption = new Map(trial.stock);
          for (const input of inputs.filter(input => input.consumed)) beforeConsumption.set(input.item,
            count((beforeConsumption.get(input.item) ?? 0) + input.quantity, '$.availableQuantity'));
          if (!method.preconditions.every(condition => conditionSatisfied(condition, beforeConsumption))) {
            rejectPlan('blocked', 'precondition_invalidated_by_dependency');
          }
          trial.protected = inheritedProtection;
          for (const output of outputs) trial.stock.set(output.item,
            count((trial.stock.get(output.item) ?? 0) + output.quantity, '$.availableQuantity'));
          trial.steps.push({ methodId: method.id, executions, inputs, outputs });
          Object.assign(state, trial);
          return;
        } catch (error) {
          if (!error.status) throw error;
          failures.push(error);
        }
      }
      const failure = failures.find(error => error.status === 'waiting') ?? failures[0];
      rejectPlan(failure.status, failure.message);
    }
    try {
      requireFacility(sourceConstraints);
      const desired = target.mode === 'incremental'
        ? count((stock.get(target.item) ?? 0) + target.quantity, '$.target.quantity') : target.quantity;
      ensure(target.item, desired, initial);
      return { status: initial.steps.length ? 'ready' : 'satisfied', steps: initial.steps };
    } catch (error) {
      if (!error.status) throw error;
      return { status: error.status, reason: error.message, steps: [] };
    }
  }

  return Object.freeze({
    registerCapability: spec => protocol.register('CapabilitySpec', spec),
    registerStage: spec => protocol.register('StageSpec', spec),
    registerMethod(spec) {
      const validated = validateProtocol('MethodSpec', spec);
      if (validated.outputs.length === 1 && validated.outputs[0].quantity !== validated.outputPerExecution) {
        throw new ProtocolError('invalid_semantics', '$.outputPerExecution');
      }
      for (const field of ['inputs', 'outputs']) {
        if (new Set(validated[field].map(resource => resource.item)).size !== validated[field].length) {
          throw new ProtocolError('invalid_semantics', `$.${field}`);
        }
      }
      const registered = protocol.register('MethodSpec', validated);
      methods.set(registered.id, registered);
      return registered;
    },
    registerSkill({ id, execute } = {}) {
      if (!identifier(id) || typeof execute !== 'function') throw new ProtocolError('invalid_semantics', '$.skill');
      if (skills.has(id)) throw new ProtocolError('duplicate_registration', id);
      skills.set(id, Object.freeze({ id, execute }));
    },
    getMethod: id => methods.get(id) ?? null,
    checkSupport,
    resolve,
    async dispatch(input) {
      const method = methods.get(input?.methodId);
      if (checkSupport({ methodId: input?.methodId }).status !== 'supported') throw new ProtocolError('unsupported_capability');
      const intent = validateProtocol('OperationIntent', input.intent);
      if (intent.methodId !== method.id) throw new ProtocolError('invalid_semantics', '$.intent.methodId');
      const executions = count(input.executions, '$.executions', 1);
      count(input.deadlineAt, '$.deadlineAt');
      const produced = count(executions * method.outputPerExecution, '$.quantity', 1);
      let quantity = method.quantitySemantics === 'executions' ? executions : produced;
      if (method.quantitySemantics === 'inventory_target') {
        if (method.outputs.length !== 1) throw new ProtocolError('invalid_semantics', '$.outputs');
        const stock = quantityMap(input.inventory, '$.inventory');
        quantity = count((stock.get(method.outputs[0].item) ?? 0) + produced, '$.quantity', 1);
      }
      const result = validateProtocol('ExecutionReceipt', await skills.get(method.skillId).execute({
        ...input, intent, executions, quantity,
        deadlineAt: Math.min(input.deadlineAt, intent.budget.deadlineAt, intent.budget.runDeadlineAt),
      }));
      if (result.operationId !== intent.id || result.nodeId !== intent.nodeId
        || Object.keys(intent.scope).some(key => result.scope[key] !== intent.scope[key])) {
        throw new ProtocolError('invalid_semantics', '$.receipt.correlation');
      }
      return result;
    },
  });
}
