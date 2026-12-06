import { HTTP_SKILLS, executePlan } from '../../../cairn-fork/src/competition/adapter.js';
import { skillSchemaForPrompt, validateSkillCall } from '../../../cairn-fork/src/skills/schema.js';

export const OBSERVATION_ROUTES = new Set(['status', 'inventory', 'get_entities', 'find_blocks', 'get_block', 'get_section']);
export const RAW_ACTION_ROUTES = new Set(['move_to', 'dig', 'craft', 'place', 'interact', 'use_item', 'attack',
  'shoot', 'equip', 'posture', 'look', 'control', 'window/view', 'window/act', 'stop']);
// window/view can open a container and occupy the action lock, so it belongs
// to execution, not the common read-only observation channel.
const skills = new Set(HTTP_SKILLS.filter(name => name !== 'observe'));
export const CONTROLLER_VERSION = 'shared-decision-loop-v2';
export function validateActionInterface(value = 'raw') {
  if (!['raw', 'skills', 'mixed'].includes(value)) throw new Error('invalid_action_interface');
  return value;
}
export function classifyDecision(decision, mode = 'raw') {
  validateActionInterface(mode);
  if (!decision || typeof decision !== 'object') return null;
  if (decision.skill !== undefined && decision.route !== undefined) return null;
  if (decision.skill !== undefined) {
    if (mode === 'raw' || !skills.has(decision.skill) || !validateSkillCall({ skill: decision.skill, params: decision.params }).ok) return null;
    if (decision.kind && decision.kind !== 'skill') return null;
    return { kind: 'skill', skill: decision.skill, params: decision.params };
  }
  const { route, args } = decision;
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
  const kind = OBSERVATION_ROUTES.has(route) ? 'observation' : RAW_ACTION_ROUTES.has(route) ? 'raw' : null;
  if (!kind || (decision.kind && decision.kind !== kind) || (kind === 'raw' && mode === 'skills')) return null;
  return { kind, route, args };
}
export function interfacePrompt(mode, rawDescription) {
  validateActionInterface(mode);
  const observation = `Shared observation channel in all groups: {"kind":"observation","route":"...","args":{...}}.
Every decision already includes status, inventory, entities(radius 32) and a nearby exposed-block summary(radius 16, per-name counts and nearest positions) by default; extra queries cost one decision.
status/inventory:{}; get_entities:{radius:32}; find_blocks:{types:["oak_log"],radius:32} (exposed blocks, radius<=64); get_block:{pos:[x,y,z]}.
Choose exactly one observation or execution per response, or {"done":true}. JSON only. Never use privileged information.
The independent evaluator determines success. Return from an action does not prove the goal.`;
  const raw = mode === 'skills' ? '' : `\nRaw execution channel: {"kind":"raw","route":"...","args":{...}}.\n${rawDescription}`;
  const high = mode === 'raw' ? '' : `\nSkill execution channel: {"kind":"skill","skill":"...","params":{...}}.
Do not emit a plan array. Choose one skill. Runtime-only skills and observe are not selectable.
Skill craft count means recipe executions, while raw craft count means output items.
${skillSchemaForPrompt().split('\n\n').filter(part => !part.startsWith('- observe:')).join('\n\n')}`;
  return observation + raw + high;
}
// Cairn snapshots (toCairnSnapshot) always carry position+inventory+nearbyBlocks+http.
// Mining skills embed them in return values (state, finalResult, preparation,
// mineResult, ...) and in error details. Strip them wherever nested so only the
// shared observation channel feeds world state into the model history.
function isCairnSnapshot(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && 'position' in value && 'inventory' in value && 'nearbyBlocks' in value && 'http' in value;
}
function stripSnapshots(value, depth = 0) {
  if (depth > 32) return undefined;
  if (isCairnSnapshot(value)) return undefined;
  if (Array.isArray(value)) return value.map(item => stripSnapshots(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [key, nested] of Object.entries(value)) {
    if (isCairnSnapshot(nested)) continue;
    const cleaned = stripSnapshots(nested, depth + 1);
    if (cleaned !== undefined) out[key] = cleaned;
  }
  return out;
}
export async function executeDecision(client, decision, { signal, remainingMs, state, trace, runSkill = executePlan } = {}) {
  if (decision.kind !== 'skill') return client.call(decision.route, decision.args, { signal, timeoutMs: Math.min(30000, remainingMs) });
  const result = await runSkill(client, [{ skill: decision.skill, params: decision.params }], {
    signal, timeoutMs: remainingMs, state, trace, reactive: false, apiTimeoutMs: 30000,
  });
  if (!result.ok) throw Object.assign(new Error(result.reason), { code: result.reason, details: stripSnapshots(result.details) });
  // The shared loop provides its own observation (including nearby blocks for
  // every group); no full snapshot may reach only the skill groups' history.
  return { ok: true, steps: stripSnapshots(result.steps) };
}
