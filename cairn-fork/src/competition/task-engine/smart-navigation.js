import { setTimeout as delay } from 'node:timers/promises';
import { cellKey, distance } from './plan-ledger.js';
import { knownDryStand, navigateApiSegment, navigationArrival, navigationReader } from './api-navigation.js';
import { selectNavigationMaterial } from './navigation-materials.js';
import { discoverLocalTraversal } from './local-traversal.js';
import { isBodyClear, isWaterCell } from './traversal-geometry.js';

export const CARDINAL = [['north', 0, -1], ['east', 1, 0], ['south', 0, 1], ['west', -1, 0]];
const boatItem = /_(?:boat|raft)$/;
const directFailures = new Set(['path_not_found', 'stalled', 'no_path', 'deadline', 'timeout', 'move_timeout', 'request_timeout']);
const statusPoint = status => ({ x: status.pos[0], y: status.pos[1], z: status.pos[2], dimension: status.dimension });
const codeOf = error => error.code ?? error.message;

async function directCorridorCrossesWater(probeBlock, fromPos, toPos, maxProbeSteps = 10) {
  const dx = toPos[0] - fromPos[0];
  const dz = toPos[2] - fromPos[2];
  const dist = Math.hypot(dx, dz);
  if (dist < 1) return false;
  const dy = toPos[1] - fromPos[1];
  const fromY = Math.round(fromPos[1]);
  const toY = Math.round(toPos[1]);
  const hasWaterAt = async (bx, y, bz) => {
    const [feet, below] = await Promise.all([probeBlock([bx, y, bz]), probeBlock([bx, y - 1, bz])]);
    return isWaterCell(feet) || (isBodyClear(feet) && isWaterCell(below));
  };
  const steps = Math.min(Math.ceil(dist), maxProbeSteps);
  for (let step = 1; step <= steps; step++) {
    const t = step / steps;
    const bx = Math.floor(fromPos[0] + dx * t);
    const bz = Math.floor(fromPos[2] + dz * t);
    const by = Math.round(fromPos[1] + dy * t);
    if (await hasWaterAt(bx, by, bz)) return true;
    if (toY < fromY && toY !== by && await hasWaterAt(bx, toY, bz)) return true;
  }
  // The sampled line already includes the destination cell (step === steps); judging cells beside
  // the landing vetoed every coastal walk, so only water on the corridor itself blocks move_to.
  return false;
}

export function buildingMaterial(world) {
  return selectNavigationMaterial(world.inventory ?? {}, 'bridge', world.reservations);
}

export function createMoveProgress(target, initial) {
  let bestDist = distance(initial, target);
  let stallSteps = 0;
  return {
    record(position) {
      const current = distance(position, target);
      const progressed = current < bestDist - 0.25;
      if (progressed) {
        bestDist = current;
        stallSteps = 0;
      } else stallSteps++;
      return { progressed, stalled: stallSteps >= 6 };
    },
  };
}

export function createSmartNavigation({ client, actions, ledger, getWorld, remaining: runRemaining = () => Infinity,
  onStep = () => {}, onRebasedProgress = () => {}, onStand = () => {}, scanBlock = null }) {
  let navigation = null;
  let carriedMovement = null;

  async function navigate(destination, { range = 1, rules, signal,
    forceLocal = false, avoidWater = false, localRadius = 12, maxSteps = 6, budgetMs = 18000, allowed,
    validateStep, validateCut, maxBlockReads, ignoreEmergency = false, cutTool } = {}) {
    const { status, inventory, reservations } = getWorld();
    const version = ledger.planVersion;
    const deathCount = ledger.deathCount;
    const start = [...status.pos];
    const interrupted = () => signal?.aborted || ledger.planVersion !== version
      || (!ignoreEmergency && ledger.emergency);
    const targetKey = [version, status.dimension, ...destination].join(':');
    if (carriedMovement) {
      const { from, to, dimension, planVersion } = carriedMovement;
      carriedMovement = null;
      if (planVersion === version && dimension === status.dimension && distance(start, to) < 0.5
        && distance(from, destination) - distance(to, destination) > 0.25) {
        onRebasedProgress({ destination, planVersion, from, to });
      }
    }
    if (navigation?.key !== targetKey) {
      navigation = { key: targetKey, progress: createMoveProgress(destination, start), direct: true };
    }
    const routeState = navigation;
    const segmentDeadline = Date.now() + budgetMs;
    const remaining = () => Math.min(runRemaining(), segmentDeadline - Date.now());
    const read = navigationReader(client, { signal, remaining });
    // One 2s block cache shared by the corridor probe, arrival checks and every deterministic
    // retry; cuts/placements evict the touched column so safety re-reads stay fresh.
    const probeCache = new Map();
    const probeBlock = pos => {
      const id = pos.join(',');
      const cached = probeCache.get(id);
      if (cached && Date.now() < cached.expires) return cached.promise;
      const entry = { expires: Infinity, promise: null };
      entry.promise = read('get_block', { pos }).then(block => {
        entry.expires = Date.now() + 2000;
        return block;
      }, error => {
        if (probeCache.get(id) === entry) probeCache.delete(id);
        if (error.code === 'not_loaded') return null;
        throw error;
      });
      probeCache.set(id, entry);
      return entry.promise;
    };
    const cacheForget = pos => {
      for (const dy of [-1, 0, 1]) probeCache.delete([pos[0], pos[1] + dy, pos[2]].join(','));
    };
    // The corridor water probe is a name-only scan: a section-cache block is sufficient there.
    const probeWater = pos => (scanBlock
      ? Promise.resolve(scanBlock(pos)).catch(() => null)
      : probeBlock(pos).catch(() => null));
    // Route search and safety re-reads stay on the direct single-block reader: they need
    // `diggable`/`properties`. Only the corridor water probe uses the section scan above.
    const cachedRead = (route, args) => route === 'get_block' ? probeBlock(args.pos) : read(route, args);
    const act = async (route, body, timeoutMs = 5000) => {
      if (interrupted()) throw new Error('interrupted');
      const time = Math.min(timeoutMs, remaining());
      if (time <= 100) throw new Error('deadline');
      const receipt = await actions.call(route, body, { signal, timeoutMs: time, version, light: true,
        emergency: ignoreEmergency });
      if ((route === 'place' || route === 'dig') && Array.isArray(body?.pos)) cacheForget(body.pos);
      return receipt;
    };
    const settled = async state => {
      if (remaining() <= 100) return false;
      // The competition server glides +0.2..0.3m after key release; let that tail play out before
      // sampling, then require two consecutive still samples inside the arrival radius.
      await delay(Math.min(120, Math.max(0, remaining() - 80)), undefined, { signal });
      let before = state;
      let stable = 0;
      for (let sample = 0; sample < 3 && remaining() > 75; sample++) {
        if (sample) await delay(75, undefined, { signal });
        const after = await read('status');
        const still = await navigationArrival(cachedRead, destination, range, after)
          && distance(before.pos, after.pos) < 0.09;
        stable = still ? stable + 1 : 0;
        if (stable >= 2) return true;
        before = after;
      }
      return false;
    };
    let cutsConfirmed = 0;
    let blockReads = 0;
    let result;
    let mode = 'deterministic';
    let after = status;
    // Any per-step constraint makes the direct move_to and boat shortcuts invalid: both bypass
    // the cell-by-cell terrain checks the caller asked for.
    const constrained = Boolean(allowed || validateStep || validateCut);
    try {
      if (interrupted()) return { status: 'interrupted', reason: 'interrupted' };
      after = await read('status');
      if (await navigationArrival(cachedRead, destination, range, after) && await settled(after)) {
        return { status: 'arrived', progressed: false };
      }

      if (avoidWater) {
        const destCell = [Math.floor(destination[0]), Math.round(destination[1]), Math.floor(destination[2])];
        const [destFeet, destBelow] = await Promise.all([
          probeWater(destCell),
          probeWater([destCell[0], destCell[1] - 1, destCell[2]]),
        ]);
        if (isWaterCell(destFeet) || isWaterCell(destBelow)) {
          result = { status: 'path_not_found', reason: 'water_anchor', progressed: false };
        }
      }
      if (!result) {
        if (status.in_vehicle && distance(start, destination) <= range + 1) {
          mode = 'dismount';
          await act('dismount', {});
          after = await read('status');
        } else if (!forceLocal && !constrained && routeState.direct && (!status.in_water || status.in_vehicle)) {
          const crossesWater = !status.in_vehicle
            && await directCorridorCrossesWater(probeWater, start, destination);
          if (crossesWater) {
            routeState.direct = false;
          } else {
            mode = 'direct';
            try {
              const timeout = Math.min(8000, remaining() - 200);
              if (timeout < 100) throw new Error('deadline');
              const [x, y, z] = destination;
              await act('move_to', { x, y, z, range, timeout }, timeout + 200);
            } catch (error) {
              if (!interrupted() && !directFailures.has(codeOf(error))) throw error;
            }
            after = interrupted() ? getWorld().status : await read('status');
            routeState.direct = false;
          }
        }
      }
      if (!result && !interrupted() && await navigationArrival(cachedRead, destination, range, after) && await settled(after)) result = { status: 'arrived' };
      if (!result && !interrupted()) {
        const boat = !constrained && (rules?.swim ?? !rules) && !status.in_vehicle && !routeState.boatAttempted
          && distance(start, destination) > 16
          && Object.keys(inventory).find(item => boatItem.test(item) && inventory[item] > 0);
        if (boat) {
          const local = await discoverLocalTraversal(client, statusPoint(after), {
            signal, toward: statusPoint({ pos: destination, dimension: after.dimension }),
          });
          const entry = local.find(step => ['wade', 'swim'].includes(step.mode)
            && distance(step.pos, destination) < distance(start, destination));
          if (entry) {
            routeState.boatAttempted = true;
            const [x, y, z] = entry.pos.map(Math.floor);
            const water = [x, y - Number(entry.mode === 'swim'), z];
            if (isWaterCell(await probeWater(water))) {
              try {
                const placed = await act('use_item', { item: boat, target: { pos: water } });
                const id = placed?.entity?.id ?? placed?.entity_id;
                if (Number.isSafeInteger(id)) await act('interact', { entity_id: id });
                after = await read('status');
                if (after.in_vehicle) {
                  routeState.direct = true;
                  return { status: 'moving', progressed: false };
                }
              } catch (error) {
                if (interrupted()) throw error;
              }
            }
          }
        }
        mode = 'deterministic';
        result = await navigateApiSegment({ read: cachedRead, act, destination, signal, remaining, rules, range,
          reservations, localRadius, maxSteps, allowed, validateStep, validateCut, maxBlockReads, cutTool,
          positionCost: pos => ledger.blockedCell(after.dimension, pos) ? 2
            : Number(cellKey(after.dimension, pos) === ledger.trail.at(-2)),
          onCut: pos => { cutsConfirmed++; cacheForget(pos); },
          onStand, onBlockReads: count => { blockReads = count; } });
        after = await read('status');
        if (result.status === 'arrived' && !await settled(after)) result.status = 'moving';
      }
      if (!interrupted() && after.on_ground && !after.in_water && !after.in_vehicle && distance(start, after.pos) > 0.25
        && await knownDryStand(pos => cachedRead('get_block', { pos }).catch(() => null),
          [Math.floor(after.pos[0]), Math.round(after.pos[1]), Math.floor(after.pos[2])])) onStand(after);
    } catch (error) {
      const reason = codeOf(error);
      after = getWorld().status;
      if (!interrupted() && !['deadline', 'interrupted', 'cancelled', 'request_timeout', 'not_idle',
        'reconcile_required', 'operation_aborted', 'dead'].includes(reason)) throw error;
      result = { status: ['deadline', 'request_timeout'].includes(reason) ? 'deadline' : 'interrupted', reason };
    }
    const sameWorld = after?.pos && after.dimension === status.dimension && ledger.deathCount === deathCount;
    const physicalSuccess = Boolean(sameWorld && (distance(start, after.pos) > 0.25 || cutsConfirmed));
    onStep({ mode, physicalSuccess, failure: result?.reason, destination, from: start, to: after?.pos,
      cutsConfirmed, blockReads, dispatchedPlanVersion: version, planVersion: ledger.planVersion });
    if (!sameWorld || interrupted()) {
      if (physicalSuccess && !ledger.emergency && !signal?.aborted && ledger.planVersion !== version) {
        carriedMovement = { from: start, to: [...after.pos], dimension: status.dimension, planVersion: ledger.planVersion };
      }
      return { status: 'interrupted', reason: 'interrupted' };
    }
    const progress = routeState.progress.record(after.pos);
    return { ...result, status: result.status === 'moving' && progress.stalled && !cutsConfirmed ? 'stalled' : result.status,
      progressed: Boolean(result.progressed || progress.progressed || cutsConfirmed) };
  }

  const smartMoveTo = (destination, { range, signal, forceLocal, avoidWater, rules, localRadius, maxSteps,
    budgetMs, maxBlockReads, ignoreEmergency, allowed, validateStep, validateCut, cutTool } = {}) =>
    navigate(destination, { range, signal, forceLocal, avoidWater, rules, localRadius, maxSteps, budgetMs,
      maxBlockReads, ignoreEmergency, allowed, validateStep, validateCut, cutTool });
  smartMoveTo.segment = (destination, options) => navigate(destination, { ...options, forceLocal: true });
  return smartMoveTo;
}
