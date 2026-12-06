import { plan, replan } from '../advisor/planner.js';
import { getAdvisorCostSnapshot } from '../advisor/deepseek.js';
import { survivalBoundary, ProgressWindow } from './m7.js';
import { CompetitionClient, executePlan, executeRuntimeSkill } from './adapter.js';

// The original planner/replanner contract with an asynchronous HTTP embodiment.
// This polls status during actions; it does not claim original per-tick reflex parity.
export class CompetitionAgent {
  constructor(client = new CompetitionClient(), options = {}) {
    this.client = client;
    this.options = options;
    this.state = options.state || {};
    this.plan = options.plan || plan;
    this.replan = options.replan || replan;
    this.cost = options.costSnapshot || getAdvisorCostSnapshot;
  }

  async pursue(goal) {
    const deadline = Date.now() + (this.options.timeoutMs ?? 360000);
    const attempts = [];
    const recoveries = [];
    let failure = null, remaining = [];
    const progress = new ProgressWindow(this.options.m7?.progressOptions);
    const survivalMemory = {};
    for (let cycle = 0; cycle <= (this.options.maxReplans ?? 2); cycle++) {
      if (Date.now() >= deadline || this.options.signal?.aborted) return { ok: false, reason: 'mission_deadline_or_abort', attempts, recoveries };
      const budget = this.cost();
      if (budget.refuseNewCalls) return { ok: false, reason: 'advisor_budget_exhausted', attempts, recoveries };
      let snapshot;
      const decisionId = `decision-${cycle + 1}`;
      const planId = `plan-${cycle + 1}`;
      this.client.traceContextState = { decisionId, planId };
      const trace = (type, data = {}) => this.options.trace?.(type, { decisionId, planId, ...data });
      trace('decision_start', { cycle, memory: this.state, budget });
      try {
        if (this.options.m7?.survival) await survivalBoundary(this.client, {
          ...this.options.m7, signal: this.options.signal, trace, memory: survivalMemory });
        trace('recovery_start', { memory: this.state });
        const recovery = await this.recover(Math.max(1, deadline - Date.now()));
        trace('recovery_end', { recovery, memory: this.state });
        if (recovery) recoveries.push(recovery);
        if (recovery?.loggedOut) { trace('decision_end', { status: 'survival_logout' }); return { ok: false, reason: 'survival_logout', attempts, recoveries }; }
        snapshot = await this.client.settledSnapshot();
        trace('decision_observation', { snapshot, failure, remainingQueue: remaining });
        trace('plan_start', { label: cycle === 0 ? 'initial' : 'replan' });
        const proposal = cycle === 0 ? await this.plan(goal, snapshot) : await this.replan(goal, snapshot, failure, remaining);
        trace('plan_proposal', { proposal });
        if (!proposal.ok) { trace('plan_end', { status: 'no_valid_plan' }); trace('decision_end', { status: 'no_valid_plan' }); return { ok: false, reason: 'no_valid_plan', attempts, recoveries }; }
        const execution = await executePlan(this.client, proposal.plan, { state: this.state,
          proposedFromSnapshot: snapshot, timeoutMs: Math.max(1, deadline - Date.now()), signal: this.options.signal, trace: this.options.trace, m7: this.options.m7 });
        trace('plan_end', { execution, memory: this.state });
        trace('decision_end', { status: execution.ok ? 'plan_completed' : 'execution_failed' });
        attempts.push({ cycle, plan: proposal.plan, execution });
        if (execution.ok) return { ok: true, reason: 'plan_completed', attempts, recoveries, finalSnapshot: execution.finalSnapshot };
        failure = { skill: execution.failedCall?.skill, params: execution.failedCall?.params, reason: execution.reason, details: execution.details };
        if (this.options.m7?.progress) {
          const after = await this.client.call('status', undefined, { signal: this.options.signal });
          const inventory = await this.client.call('inventory', undefined, { signal: this.options.signal });
          const stalled = progress.record({ route: failure.skill, args: failure.params }, progress.fingerprint(after, inventory), { error: execution.reason });
          if (stalled) { failure.stall = stalled; trace('stall_detected', stalled); }
          if (stalled?.exhausted) return { ok: false, reason: 'stalled', attempts, recoveries };
        }
        remaining = proposal.plan.slice(execution.steps.length + 1);
      } catch (error) {
        trace('plan_end', { status: 'error', error: { code: error.code, details: error.details } });
        trace('decision_end', { status: 'error', memory: this.state });
        return { ok: false, reason: error.code || 'planning_or_recovery_failed', attempts, recoveries };
      }
    }
    return { ok: false, reason: 'replan_limit_reached', attempts, recoveries };
  }

  async recover(timeoutMs) {
    let snapshot = await this.client.settledSnapshot();
    const events = [];
    if (!snapshot.http.alive) {
      const death = snapshot.http.lastDeath || this.state.lastDeath;
      await this.client.waitReady({ timeoutMs: Math.min(timeoutMs, 30000) });
      snapshot = await this.client.settledSnapshot();
      if (death?.pos && snapshot.position && (!death.dimension || death.dimension === snapshot.position.dimension) && !snapshot.nearbyHostiles.some(h => h.distance <= 16)
        && Math.hypot(snapshot.position.x - death.pos[0], snapshot.position.z - death.pos[2]) <= 64) {
        events.push(await executeRuntimeSkill(this.client, { skill: 'recover_drops', params: {
          x: death.pos[0], y: death.pos[1], z: death.pos[2], dimension: snapshot.position.dimension,
        } }, { state: this.state, timeoutMs: Math.min(timeoutMs, 30000), trace: this.options.trace }));
        snapshot = await this.client.settledSnapshot();
      }
    }
    const mustLogout = snapshot.health <= 4 || snapshot.http.inLava || snapshot.http.onFire || snapshot.hazardFlags.oxygenLow;
    if (mustLogout) {
      await executeRuntimeSkill(this.client, { skill: 'logout', params: { reason: 'http_survival_critical' } }, { state: this.state, trace: this.options.trace });
      return { loggedOut: true, events };
    }
    if (snapshot.food < 18) {
      const foods = ['cooked_beef', 'cooked_porkchop', 'cooked_salmon', 'cooked_chicken', 'bread', 'baked_potato', 'carrot', 'apple'];
      const item = foods.find(name => snapshot.inventory.some(i => i.name === name && i.count > 0));
      if (item) events.push(await executePlan(this.client, [{ skill: 'consume', params: { item } }], { state: this.state, timeoutMs: Math.min(timeoutMs, 15000), trace: this.options.trace }));
    }
    if (snapshot.nearbyHostiles.some(h => h.distance <= 16)) {
      events.push(await executePlan(this.client, [{ skill: 'flee', params: { from: 'nearest_hostile', distance: 20 } }], { state: this.state, timeoutMs: Math.min(timeoutMs, 30000), trace: this.options.trace }));
    }
    return events.length ? { events } : null;
  }
}
