// HTTP embodiment: Cairn's schema and activation guard remain the authority.
// Skills are composed through the HTTP session, not a fake Mineflayer bot.
import { setTimeout as delay } from 'node:timers/promises';
import { ADVISOR_SKILL_NAMES, RUNTIME_ONLY_SKILL_NAMES } from '../skills/schema.js';

export const HTTP_SKILLS = Object.freeze([...ADVISOR_SKILL_NAMES]);
export const HTTP_RUNTIME_SKILLS = Object.freeze([...RUNTIME_ONLY_SKILL_NAMES]);
const apiError = code => Object.assign(new Error(code), { code });

export class CompetitionClient {
  constructor({ baseUrl = 'http://127.0.0.1:18900/api/v1', timeoutMs = 15000, serialObservations = false } = {}) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw apiError('invalid_api_url');
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.timeoutMs = timeoutMs;
    this.serialObservations = serialObservations === true;
    this.token = null;
  }

  async call(route, body, { timeoutMs = this.timeoutMs, signal } = {}) {
    let response;
    try {
      response = await fetch(`${this.baseUrl}/${route}`, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error',
        headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...this.traceHeaders?.(),
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs)))]) : AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))),
      });
      const data = await response.json();
      if (!response.ok || !data.ok) {
        // Never propagate arbitrary server messages (which can contain credentials).
        const code = /^[a-z0-9_]{1,60}$/.test(data.error?.code || '') ? data.error.code : `http_${response.status}`;
        const error = apiError(code);
        const detailKeys = ['pos', 'cause', 'health', 'nearest_hostile', 'inner_code', 'done', 'failed_op', 'window',
          'retry_after_ms'];
        // A failed /dig receipt carries the server-side ray diagnostic: eye distance, whether the
        // body was on the ground and the request ping. These are the only extra keys allowed.
        if (route === 'dig' && code === 'dig_unconfirmed') {
          detailKeys.push('eye_dist', 'on_ground', 'ping_ms');
        }
        error.details = Object.fromEntries(detailKeys
          .filter(k => data.error?.[k] !== undefined).map(k => [k, data.error[k]]));
        throw error;
      }
      return data.result ?? data;
    } catch (err) {
      if (signal?.aborted) throw apiError('operation_aborted');
      if (err.name === 'TimeoutError' || err.name === 'AbortError') throw apiError('request_timeout');
      if (err.code && /^[a-z0-9_]{1,60}$/.test(err.code)) throw err;
      // Keep the transport cause so the harness can tell a refused socket from a parse failure:
      // only whitelisted code-like tokens survive, never messages, URLs or credentials.
      const rawCause = err?.cause?.code || err?.code || err?.name;
      const cause = typeof rawCause === 'string' && /^[A-Za-z0-9_.-]{1,60}$/.test(rawCause) ? rawCause : null;
      const error = apiError('request_failed');
      if (cause) error.details = { cause };
      throw error;
    }
  }

  async login(username, password) {
    const login = await this.call('auth/login', { username, password });
    if (typeof login.token !== 'string' || !login.token) throw apiError('missing_login_token');
    this.token = login.token;
    return { botUsername: login.bot_username, expiresAt: login.expires_at ?? null };
  }

  async logout() {
    if (!this.token) return;
    try { await this.call('auth/logout', {}); } finally { this.token = null; }
  }

  async waitReady({ timeoutMs = 60000, pollMs = 500, requireGamemode = null, signal } = {}) {
    const deadline = Date.now() + timeoutMs;
    let lastCode = 'not_ready';
    let reconnectSent = false;
    const expectedMode = requireGamemode ? String(requireGamemode).toLowerCase() : null;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw apiError('operation_aborted');
      try {
        const s = await this.call('status', undefined, {
          timeoutMs: Math.max(1, Math.min(this.timeoutMs, deadline - Date.now())),
          signal,
        });
        const modeOk = !expectedMode || String(s.gamemode || '').toLowerCase() === expectedMode;
        if (s.ready && s.alive !== false && s.health > 0 && modeOk) return s;
        lastCode = s.ready && !modeOk ? `wrong_gamemode_${s.gamemode || 'unknown'}` : (s.readiness_state || 'not_ready');
      } catch (err) {
        if (signal?.aborted || err.code === 'operation_aborted') throw apiError('operation_aborted');
        lastCode = err.code;
        if (!['not_connected', 'not_spawned', 'wrong_server', 'not_ready', 'backend_unavailable', 'death_loop_cooldown', 'request_timeout', 'request_failed'].includes(lastCode)) throw err;
      }
      if (!reconnectSent && deadline - Date.now() < timeoutMs / 2) {
        reconnectSent = true;
        try {
          await this.call('connect', {}, {
            timeoutMs: Math.max(1, Math.min(this.timeoutMs, deadline - Date.now())),
            signal,
          });
        } catch (err) {
          if (signal?.aborted || err.code === 'operation_aborted') throw apiError('operation_aborted');
        }
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        await delay(Math.max(1, Math.min(pollMs, remaining)), undefined, { signal });
      } catch {
        if (signal?.aborted) throw apiError('operation_aborted');
      }
    }
    throw apiError(`ready_timeout_${lastCode}`);
  }

  async snapshot() {
    if (this.serialObservations) {
      const status = await this.call('status');
      const inventory = await this.call('inventory');
      const entities = await this.call('get_entities', { radius: 24, types: ['hostile', 'animal', 'player'] });
      const blocks = await this.call('find_blocks', { radius: 16 });
      return toCairnSnapshot(status, inventory, entities, blocks);
    }
    const [status, inventory, entities, blocks] = await Promise.all([
      this.call('status'), this.call('inventory'),
      this.call('get_entities', { radius: 24, types: ['hostile', 'animal', 'player'] }),
      this.call('find_blocks', { radius: 16 }),
    ]);
    return toCairnSnapshot(status, inventory, entities, blocks);
  }

  async settledSnapshot({ timeoutMs = 2000, pollMs = 100 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let snapshot = await this.snapshot();
    while (snapshot.hazardFlags.falling && snapshot.http.ready && snapshot.http.alive
      && !snapshot.http.inLava && !snapshot.http.onFire && Date.now() < deadline) {
      await delay(Math.max(1, Math.min(pollMs, deadline - Date.now())));
      snapshot = await this.snapshot();
    }
    // Persistent falling is returned as unsafe, never reclassified as safe.
    return snapshot;
  }
}

export function toCairnSnapshot(s, inventory = {}, entities = {}, blocks = {}) {
  const hazard = s.in_lava || s.on_fire || s.alive === false || !s.ready || s.health <= 0;
  const time = (s.time_of_day ?? 0) % 24000;
  const hostiles = (entities.entities || []).filter(e => e.type === 'hostile').map(e => ({ name: e.name, distance: e.dist }));
  if (s.nearest_hostile && !hostiles.some(e => e.name === s.nearest_hostile.name && e.distance === s.nearest_hostile.dist)) {
    hostiles.push({ name: s.nearest_hostile.name, distance: s.nearest_hostile.dist });
  }
  return {
    position: Array.isArray(s.pos) && s.pos.length === 3 ? { x: s.pos[0], y: s.pos[1], z: s.pos[2], dimension: s.dimension } : null,
    health: s.health, food: s.food, saturation: s.saturation,
    timeOfDay: time < 1000 ? 'dawn' : time < 12000 ? 'day' : time < 13000 ? 'dusk' : 'night',
    inventory: inventory.items || [], equipment: { held: inventory.held ?? null, armor: inventory.armor ?? {}, armorScore: s.armor_points ?? 0 },
    nearbyHostiles: hostiles, nearbyBlocks: blocks.blocks || {}, activeEffects: s.effects || [],
    reactiveState: hazard ? 'HAZARD' : 'NORMAL', currentSkill: null, queueLength: 0,
    pathfinder: { owner: null, idle: !s.busy },
    hazardFlags: { inWater: s.in_water === true, oxygenLevel: s.oxygen,
      oxygenLow: s.in_water === true && typeof s.oxygen === 'number' && s.oxygen <= 4,
      onGround: s.on_ground, falling: s.on_ground === false && s.in_water !== true,
      usingHeldItem: !!s.using_item, autoEatEating: false },
    // Status flags are retained explicitly; this is a polled HTTP runtime, not Cairn's tick reflex loop.
    http: { ready: s.ready === true, alive: s.alive !== false && s.health > 0, busy: s.busy ?? null,
      onGround: s.on_ground, sneaking: s.sneaking === true, inLava: s.in_lava === true, onFire: s.on_fire === true,
      lastDeath: s.last_death ?? null, dimension: s.dimension, oxygen: s.oxygen },
  };
}

export { executePlan, executeRuntimeSkill } from './runtime.js';
