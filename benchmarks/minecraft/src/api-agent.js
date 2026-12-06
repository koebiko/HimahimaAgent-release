import { survivalBoundary, ProgressWindow } from '../../../cairn-fork/src/competition/m7.js';
import { classifyDecision, executeDecision, interfacePrompt, validateActionInterface, CONTROLLER_VERSION } from './action-interface.js';

const API_DESCRIPTION = `Choose one public Minecraft API call per response. JSON only: {"route":"...","args":{...}} or {"done":true}.
No commands, scripts, privileged state or invented entities. Decide all actions from observations.
status/inventory: {}; get_entities:{radius:32}; find_blocks:{types:["oak_log"],radius:32} (radius max 64, exposed blocks only); get_block:{pos:[x,y,z]}.
move_to:{x,y,z,range:1} or {entity_id,range:2}; dig:{pos:[x,y,z],collect:true}; craft:{item,count} (count is output items).
place:{item,pos:[x,y,z]}; interact:{pos:[x,y,z],item} or {entity_id,item}; buckets and flint_and_steel use interact.
attack:{entity_id,timeout:15000,max_hits:10}; shoot:{entity_id,weapon:"bow",charge_ms:1100}; use_item:{item,ms:1000}.
equip:{item,slot:"hand|off-hand|head|torso|legs|feet"}; posture:{shield:true} (omitted flags become false); look:{x,y,z}; control:{forward:true,ms:500}.
window/view:{target:{pos:[x,y,z]}} or {target:{entity_id}} returns sections and options.
window/act:{target:{pos:[x,y,z]},ops:[{op:"put",item,count,to:"input|fuel|container"},{op:"take",from:"output",item,count}]}; trade ops:[{op:"select",option:0,times:1}].
The evaluator independently checks completion; accepted API calls do not prove the goal.`;

export async function runApiAgent({ client, complete, goal, signal, maxModelCalls, budgetMs, record, beforeAction,
  acquireModel, trace = () => {}, correlation = () => ({}), m7 = {}, actionInterface = 'raw' }) {
  validateActionInterface(actionInterface);
  const started = Date.now();
  const history = [];
  const skillState = {};
  const systemPrompt = interfacePrompt(actionInterface, API_DESCRIPTION);
  trace('controller_config', { controllerVersion: CONTROLLER_VERSION, actionInterface, observationPolicy: 'shared-status-inventory-entities-blocks-v2', historyLimit: 12, m7 });
  const progress = new ProgressWindow(m7.progressOptions);
  const survivalMemory = {};
  for (let step = 0; step < maxModelCalls && !signal.aborted; step++) {
    const decisionId = `decision-${step + 1}`;
    client.traceContextState = { decisionId };
    trace('decision_start', { decisionId, step: step + 1 });
    if (m7.survival) await survivalBoundary(client, { signal, combat: m7.combat, trace, memory: survivalMemory });
    const release = await acquireModel?.({ signal, deadlineAt: started + budgetMs });
    let status, inventory, content;
    try {
    if (signal.aborted) throw Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' });
    status = await client.call('status', undefined, { signal });
    inventory = await client.call('inventory', undefined, { signal });
    const entities = await client.call('get_entities', { radius: 32 }, { signal });
    // Symmetric default observation for all groups: same call/params as the Cairn
    // snapshot's nearbyBlocks, so no interface gets free extra block information.
    const blocks = await client.call('find_blocks', { radius: 16 }, { signal });
    trace('decision_observation', { decisionId, observation: { status, inventory, entities, blocks },
      historySelection: { total: history.length, kept: Math.min(history.length, 12), dropped: Math.max(0, history.length - 12) } });
    content = await complete([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: JSON.stringify({ goal, remainingMs: Math.max(0, budgetMs - (Date.now() - started)), status, inventory, entities, blocks, history: history.slice(-12) }) },
    ], { decisionId });
    } finally { await release?.(); }
    let decision;
    try { decision = JSON.parse(content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')); }
    catch { history.push({ error: 'invalid_json' }); trace('decision_end', { decisionId, ...correlation(), status: 'invalid_json' }); continue; }
    if (decision && decision.done === true) {
      trace('decision_end', { decisionId, ...correlation(), status: 'agent_declared_done' });
      return { ok: true, reason: 'agent_declared_done', steps: history };
    }
    const selected = classifyDecision(decision, actionInterface);
    if (!selected) {
      history.push({ error: 'invalid_public_api_call' });
      trace('decision_end', { decisionId, ...correlation(), status: 'invalid_public_api_call', decision }); continue;
    }
    const entry = { ...selected, decisionId, ...correlation(), actionId: `action-${step + 1}` };
    if (m7.survival) await survivalBoundary(client, { signal, combat: m7.combat, trace, memory: survivalMemory });
    const fresh = m7.progress ? await client.call('status', undefined, { signal }) : status;
    const freshInventory = m7.progress ? await client.call('inventory', undefined, { signal }) : inventory;
    const fingerprint = progress.fingerprint(fresh, freshInventory);
    const action = entry.kind === 'skill' ? { route: `skill:${entry.skill}`, args: entry.params } : { route: entry.route, args: entry.args };
    const blocked = m7.progress && progress.inspect(action, fingerprint);
    if (blocked) {
      trace('stall_action_rejected', blocked);
      history.push({ error: 'stalled_action_rejected', evidence: blocked,
        instruction: 'Change the failed precondition or choose a different approach; do not repeat this action unchanged.' });
      if (++progress.recoveries > progress.recoveryAttempts + 1) return { ok: false, reason: 'stalled', steps: history };
      continue;
    }
    client.traceContextState = { decisionId, ...correlation(), actionId: entry.actionId };
    beforeAction?.(entry);
    try { entry.result = await executeDecision(client, selected, { signal, remainingMs: Math.max(1, budgetMs - (Date.now() - started)), state: skillState, trace }); }
    catch (error) { entry.error = error.code || 'action_failed'; entry.errorDetails = error.details; }
    history.push(entry);
    if (m7.progress) {
      const stalled = progress.record(action, fingerprint, entry);
      if (stalled) {
        trace('stall_detected', stalled);
        history.push({ error: 'stalled', evidence: stalled,
          instruction: 'No progress: refresh only relevant state or choose a different approach. Recovery shares the original deadline.' });
        if (stalled.exhausted) return { ok: false, reason: 'stalled', steps: history };
      }
    }
    record?.(entry);
    trace('decision_end', { decisionId, ...correlation(), actionId: entry.actionId, status: entry.error ? 'action_error' : 'action_returned' });
  }
  return { ok: false, reason: signal.aborted ? 'deadline' : 'model_call_limit', steps: history };
}
