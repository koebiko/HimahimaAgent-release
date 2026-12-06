import { ProtocolError } from '../protocol/index.js';
import { createModelRequest } from './model-view.js';

const count = (value, path, minimum = 0) => {
  if (!Number.isSafeInteger(value) || value < minimum) throw new ProtocolError('invalid_semantics', path);
  return value;
};

export function inputLimit(policy, byteCount = false) {
  if (!policy || typeof policy !== 'object') throw new ProtocolError('invalid_semantics', '$.policy');
  if (byteCount) {
    const hard = count(policy.hardMaxInputBytes ?? 16384, '$.policy.hardMaxInputBytes', 1);
    const target = count(policy.maxInputBytes ?? 6000, '$.policy.maxInputBytes', 1);
    return { target: Math.min(target, hard), hard };
  }
  const maxInputTokens = count(policy.maxInputTokens, '$.policy.maxInputTokens', 1);
  const hardMaxInputTokens = count(policy.hardMaxInputTokens ?? maxInputTokens,
    '$.policy.hardMaxInputTokens', 1);
  const modelContextTokens = count(policy.modelContextTokens, '$.policy.modelContextTokens', 1);
  const reservedOutputTokens = count(policy.reservedOutputTokens, '$.policy.reservedOutputTokens');
  const templateMarginTokens = count(policy.templateMarginTokens, '$.policy.templateMarginTokens');
  const capacity = modelContextTokens - reservedOutputTokens - templateMarginTokens;
  if (!Number.isSafeInteger(capacity)) throw new ProtocolError('invalid_semantics', '$.policy');
  return { target: Math.min(maxInputTokens, capacity), hard: Math.min(hardMaxInputTokens, capacity) };
}

export async function measureContext(context, countMessages, modelRequest = createModelRequest({ context })) {
  const measured = await countMessages(modelRequest.messages);
  return count(measured, '$.countMessages');
}

// Try optional detail first, then drop it, then compact free text. Every
// necessary field (completion, constraints, resources, legal candidates and
// budget) survives all three modes; if none fit the caller must fail closed.
export async function fitContext({ assemble, limit, targetLimit = limit, countMessages, maxPackingPasses, buildRequest = context => createModelRequest({context}) }) {
  const modes = [
    { includeOptional: true, compact: false },
    { includeOptional: false, compact: false },
    { includeOptional: false, compact: true },
  ];
  let context = null;
  let counted = 0;
  let modelRequest;
  let expanded = null;
  for (const mode of modes) {
    const candidate = assemble(mode);
    const request = buildRequest(candidate);
    const tokens = await measureContext(candidate, countMessages, request);
    if (tokens <= targetLimit) {
      context = candidate;
      counted = tokens;
      modelRequest = request;
      break;
    }
    if (tokens <= limit) expanded = { context: candidate, tokens, request };
  }
  if (!context && expanded) ({ context, counted, modelRequest } = { context: expanded.context,
    counted: expanded.tokens, modelRequest: expanded.request });
  if (!context) throw new ProtocolError('context_budget_exceeded');
  let displayed = counted;
  for (let pass = 0; pass < maxPackingPasses; pass++) {
    context.diagnostics.inputTokens = displayed;
    const tokens = await measureContext(context, countMessages, modelRequest);
    if (tokens <= displayed) {
      if (tokens > limit) throw new ProtocolError('context_budget_exceeded');
      return { context, modelRequest, inputTokens: tokens };
    }
    displayed = tokens;
    if (displayed > limit) throw new ProtocolError('context_budget_exceeded');
  }
  throw new ProtocolError('context_budget_exceeded');
}
