import { setTimeout as delay } from 'node:timers/promises';
import minecraftData from 'minecraft-data';
import { survivalBoundary } from './m7.js';
import { isSurvivalRecoveryNeeded } from './survival-recovery.js';
import { validateAdvisorPlan, validateSkillCall, RUNTIME_ONLY_SKILL_NAMES } from '../skills/schema.js';
import { validatePlanActivation } from '../advisor/plan_guard.js';
import { CORE_SKILLS, runCoreSkill } from './core-skills.js';
import { UTILITY_SKILLS, runUtilitySkill } from './utility-skills.js';
import { MINING_SKILLS, runMiningSkill } from './mining-skills.js';

const registry = minecraftData('1.21.11');
const sessions = new WeakMap();
const supported = [...CORE_SKILLS, ...UTILITY_SKILLS, ...MINING_SKILLS, 'logout', 'recover_drops'];
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
const counts = snapshot => (snapshot.inventory || []).reduce((out, i) => { out[i.name] = (out[i.name] || 0) + i.count; return out; }, {});

export function taskEngineShouldPreempt(status, { taskEngine = false } = {}) {
  return status?.alive === false || status?.health <= 0 || !status?.ready
    || status?.health <= 8 || status?.in_lava || status?.on_fire
    || isSurvivalRecoveryNeeded(status);
}

function guard(call, s, proposal, runtime = false, taskEngine = false) {
  if (!s.http?.ready || !s.http.alive || s.http.busy || !s.position) fail('bot_not_ready_alive_idle');
  const advisory = runtime || taskEngine ? [{ skill: 'observe', params: {} }] : [call];
  const checked = validatePlanActivation(advisory, s, { proposedFromSnapshot: proposal });
  if (!checked.ok) fail('activation_rejected', checked);
  if (runtime && !taskEngine && (s.http.inLava || s.http.onFire || s.hazardFlags.falling || s.health <= 8 || s.nearbyHostiles.some(h => h.distance <= 16))) fail('unsafe_runtime_action');
}

function makeContext(client, options) {
  if (!sessions.has(client)) sessions.set(client, {});
  const state = options.state || sessions.get(client);
  const deadline = Date.now() + (options.timeoutMs ?? 360000);
  let operations = 0;
  const context = {
    client, state, registry, counts, signal: options.signal,
    remainingMs() {
      if (options.signal?.aborted) fail('operation_aborted');
      const left = deadline - Date.now();
      if (left <= 0) fail('skill_deadline_exceeded');
      return Math.ceil(left);
    },
    async sleep(ms) { await delay(Math.min(ms, this.remainingMs()), undefined, { signal: options.signal }); this.remainingMs(); },
    async read(route, body, opts = {}) {
      if (route === 'window/view') return this.call(route, body, opts);
      return client.call(route, body, { ...opts, timeoutMs: Math.min(opts.timeoutMs ?? client.timeoutMs ?? 15000, this.remainingMs()), signal: options.signal });
    },
    async snapshot() { this.remainingMs(); return client.snapshot(); },
    async checkpoint() {
      this.remainingMs();
      const s = !options.taskEngine && client.settledSnapshot ? await client.settledSnapshot() : await client.snapshot();
      guard(this.activeCall, s, undefined, RUNTIME_ONLY_SKILL_NAMES.includes(this.activeCall.skill), options.taskEngine === true);
      return s;
    },
    async call(route, body, opts = {}) {
      if (++operations > 4096) fail('operation_limit_exceeded');
      const before = await this.checkpoint();
      let preempted = false, monitoring = false, active = true;
      let monitorWork = Promise.resolve();
      const controller = new AbortController();
      const signals = [controller.signal, ...(options.signal ? [options.signal] : [])];
      const survival = ['flee', 'consume'].includes(this.activeCall.skill);
      const timer = options.reactive === false ? null : setInterval(() => {
        if (monitoring || preempted) return;
        monitoring = true;
        monitorWork = (async () => {
        try {
          const s = await client.call('status', undefined, { timeoutMs: 2500 });
          if (!active) return;
          const danger = taskEngineShouldPreempt(s, options) || (!options.taskEngine && !survival
            && (s.health < before.health || s.nearest_hostile?.dist <= 16));
          if (danger) {
            preempted = true;
            options.trace?.('reactive_preemption', { skillId: this.skillId, skill: this.activeCall,
              before, observation: s, intervention: 'stop_and_abort' });
            state.lastDeath = s.last_death ? { ...s.last_death, dimension: before.position?.dimension } : state.lastDeath;
            await client.call('stop', {}, { timeoutMs: 2500 }).catch(() => {});
            controller.abort();
          }
        } catch (error) {
          if (active && !preempted) {
            preempted = true;
            options.trace?.('reactive_preemption', { skillId:this.skillId,
              intervention:'status_unavailable', reason:error.code ?? error.message });
            await client.call('stop', {}, {timeoutMs:2500}).catch(() => {});
            controller.abort();
          }
        }
        finally { monitoring = false; }
        })();
      }, options.monitorIntervalMs ?? 500);
      timer?.unref();
      try {
        const result = await client.call(route, body, { ...opts,
          timeoutMs: Math.min(opts.timeoutMs ?? 65000, options.apiTimeoutMs ?? Infinity, this.remainingMs()), signal: AbortSignal.any(signals) });
        if (preempted) fail('reactive_preempted');
        if (result?.interrupted_by) fail('action_interrupted', { cause: result.interrupted_by, partialResult: result });
        return result;
      } catch (err) {
        await client.call('stop', {}, { timeoutMs: 2500 }).catch(() => {});
        if (preempted) fail('reactive_preempted');
        throw err;
      } finally { active = false; if (timer) clearInterval(timer); await monitorWork; }
    },
    async run(skill, params = {}) {
      const call = { skill, params };
      const v = validateSkillCall(call);
      if (!v.ok || !supported.includes(skill)) fail('invalid_internal_skill', { reason: v.reason });
      const ctx = Object.create(this);
      ctx.activeCall = call;
      ctx.skillId = `skill-${client.traceSkillSequence = (client.traceSkillSequence || 0) + 1}`;
      const fields = { skillId: ctx.skillId, parentSkillId: this.skillId, skill, params };
      const perform = async () => {
      options.trace?.('skill_start', { ...fields, memoryBefore: state });
      try {
      if (skill !== 'logout') await ctx.checkpoint();
      let result;
      if (CORE_SKILLS.includes(skill)) result = await runCoreSkill(ctx, skill, params);
      else if (UTILITY_SKILLS.includes(skill)) result = await runUtilitySkill(ctx, skill, params);
      else if (MINING_SKILLS.includes(skill)) result = await runMiningSkill(ctx, skill, params);
      else if (skill === 'logout') { await client.logout(); result = { loggedOut: true }; }
      else result = await recoverDrops(ctx, params);
      state.trace ||= [];
      if (state.trace.length < 512) state.trace.push({ skill, params, finishedAt: new Date().toISOString() });
      options.trace?.('skill_end', { ...fields, result, memoryAfter: state });
      return result;
      } catch (error) {
        options.trace?.('skill_error', { ...fields, error: { name: error.name, code: error.code, details: error.details }, memoryAfter: state });
        throw error;
      }
      };
      return client.withTraceContext ? client.withTraceContext({ skillId: ctx.skillId }, perform) : perform();
    },
  };
  return context;
}

export async function executePlan(client, plan, options = {}) {
  const steps = [];
  const schema = validateAdvisorPlan(plan);
  if (!schema.ok) return { ok: false, reason: schema.reason, steps };
  if (!plan.length || plan.length > (options.maxPlanSteps ?? 64)) return { ok: false, reason: 'plan_step_limit', steps };
  const blocked = plan.find(c => !(options.allowedSkills || supported).includes(c.skill));
  if (blocked) return { ok: false, reason: `unsupported HTTP skill: ${blocked.skill}`, steps };
  if (options.smokeOrigin && plan.some(c => c.skill === 'goto' && (!Number.isFinite(c.params.x) || !Number.isFinite(c.params.z)
    || Math.hypot(c.params.x - options.smokeOrigin.x, c.params.z - options.smokeOrigin.z) > 1.5
    || Math.abs(c.params.y - options.smokeOrigin.y) > 0.1))) return { ok: false, reason: 'smoke movement exceeds origin bound', steps };
  const ctx = makeContext(client, options);
  let call;
  try {
    const fresh = !options.taskEngine && client.settledSnapshot ? await client.settledSnapshot() : await client.snapshot();
    const activation = validatePlanActivation(options.taskEngine ? [{ skill: 'observe', params: {} }] : plan, fresh, { proposedFromSnapshot: options.proposedFromSnapshot });
    if (!activation.ok) fail('activation_rejected', activation);
    for (call of plan) {
      if (options.m7?.survival && !['consume', 'flee', 'logout'].includes(call.skill))
        await survivalBoundary(client, { signal: options.signal, combat: options.m7.combat, trace: options.trace });
      steps.push({ call, ok: true, state: await ctx.run(call.skill, call.params || {}) });
    }
    return { ok: true, steps, finalSnapshot: await ctx.snapshot() };
  } catch (err) {
    await client.call('stop', {}, { timeoutMs: 2500 }).catch(() => {});
    return { ok: false, reason: err.code || 'execution_failed', details: err.details, failedCall: call, steps };
  }
}

export async function executeRuntimeSkill(client, call, options = {}) {
  if (!RUNTIME_ONLY_SKILL_NAMES.includes(call.skill)) return { ok: false, reason: 'not_runtime_skill' };
  try { return { ok: true, state: await makeContext(client, options).run(call.skill, call.params || {}) }; }
  catch (err) { return { ok: false, reason: err.code || 'runtime_skill_failed', details: err.details }; }
}

async function recoverDrops(ctx, p) {
  const initial = await ctx.snapshot();
  if (p.dimension && p.dimension !== initial.position.dimension) fail('recovery_dimension_mismatch');
  const before = counts(initial);
  await ctx.run('goto', { x: p.x, y: p.y, z: p.z, range: p.range ?? 0.4 });
  const deadline = Date.now() + Math.min(p.waitMs ?? 6000, ctx.remainingMs());
  const targets = await ctx.read('get_entities', { radius: 12, types: ['item'] });
  for (const e of (targets.entities || []).slice(0, 24)) {
    await ctx.run('goto', { x: e.pos[0], y: e.pos[1], z: e.pos[2], range: 0.4 });
    await ctx.sleep(250);
  }
  let gained;
  do {
    const after = counts(await ctx.snapshot());
    gained = Object.fromEntries(Object.entries(after).filter(([name, n]) => n > (before[name] || 0)).map(([name, n]) => [name, n - (before[name] || 0)]));
    if (Object.keys(gained).length) break;
    if (Date.now() < deadline) await ctx.sleep(250);
  } while (Date.now() < deadline);
  if (!Object.keys(gained || {}).length) fail('recovery_no_inventory_gain');
  if (p.settleMs) await ctx.sleep(Math.min(p.settleMs, ctx.remainingMs()));
  return { recovered: gained, position: (await ctx.snapshot()).position };
}
