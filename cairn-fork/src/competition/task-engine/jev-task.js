const quotas = { pickup: 1, hunt: 2, gather: 3, station: 1, landmark: 2 };

async function chooseJev(model, state, candidates, { signal } = {}) {
  if (!candidates.length) return { kind: 'empty' };
  const criteria = Object.fromEntries(candidates.map((candidate, index) => [`a${index}`, candidate.label]));
  criteria.replan = 'These currently available actions cannot help';
  let id;
  try {
    id = await model?.choose({ state: JSON.stringify(state), questions: { action: { type: 'choice',
      instructions: 'Choose a short action for the active goal.',
      criteria } } }, { signal });
  } catch {
    id = null;
  }
  if (signal?.aborted) return { kind: 'interrupted' };
  if (id === 'replan') return { kind: 'replan' };
  if (typeof id === 'string' && id !== 'replan' && Object.hasOwn(criteria, id)) {
    return { kind: 'action', value: candidates[Number(id.slice(1))] };
  }
  const fallback = candidates.find(candidate => candidate.reachability !== 'unconfirmed');
  return fallback ? { kind: 'fallback', value: fallback } : { kind: 'empty' };
}

export function selectTask(model, state, choices, options = {}) {
  const counts = new Map();
  const candidates = choices.filter(candidate => {
    const count = counts.get(candidate.kind) ?? 0;
    counts.set(candidate.kind, count + 1);
    return count < (quotas[candidate.kind] ?? 1);
  }).slice(0, 5);
  if (candidates.length === 1 && candidates[0].distance <= 16 && !candidates[0].failed
    && candidates[0].reachability !== 'unconfirmed') {
    return { kind: 'action', value: candidates[0] };
  }
  return chooseJev(model, state, candidates, options);
}
