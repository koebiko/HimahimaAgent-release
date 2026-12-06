import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

import { CompetitionClient } from '../../../cairn-fork/src/competition/adapter.js';
import { createExecutionBoundary } from '../../../cairn-fork/src/competition/task-engine/execution-boundary.js';
import { startGateway } from '../src/gateway.js';

const apiPackage = new URL('../../../mc-agent-api/package.json', import.meta.url);
const fromApi = createRequire(apiPackage);

test('the pinned 1.3.27 dispatcher supports async status, posture, action locking and stop over HTTP', { skip: !existsSync(apiPackage) && 'Requires the local mc-agent-api checkout' }, async t => {
  assert.equal(fromApi('./package.json').version, '1.3.27');
  const { dispatch } = fromApi('./src/dispatch.js');
  const { Session } = fromApi('./src/session.js');
  const { Vec3 } = fromApi('vec3');
  const started = Promise.withResolvers();
  const controls = new Map();
  const session = Object.assign(Object.create(Session.prototype), {
    alive: true, worldReady: true, busy: null, posture: { sneak: false, shield: false, jump: false },
    readiness: { guardsWorld: false, isReady: () => true },
    log() {}, nearestHostile: () => null,
  });
  session.bot = {
    username: 'Benchmark', entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0, pitch: 0, onGround: true },
    world: {}, game: { dimension: 'overworld', gameMode: 'survival' }, experience: { level: 0, progress: 0 },
    time: { timeOfDay: 6000, isDay: true }, oxygenLevel: 20, health: 20, food: 20,
    inventory: { slots: [], items: () => [], emptySlotCount: () => 36 },
    blockAt: pos => ({ name: pos.y < 64 ? 'stone' : 'air', diggable: pos.y < 64, getProperties: () => ({}) }),
    canDigBlock: block => block.diggable,
    getControlState: key => controls.get(key) === true,
    setControlState(key, value) {
      controls.set(key, value);
      if (key === 'forward' && value) {
        started.resolve([...session.activeStopOn]);
        this.entity.position = this.entity.position.offset(0, 0, -0.4);
      }
    },
    clearControlStates: () => controls.clear(),
    pathfinder: { setGoal() {} },
  };
  // The fixture replaces the Minecraft bot and worker IPC. Requests and
  // responses still pass through the benchmark HTTP gateway and real dispatcher.
  const gateway = await startGateway({ runId: 'api-contract', budgetMs: 5000, elapsed: () => 0, observeEvents: false,
    async call(route, body = {}) {
      const args = Array.isArray(body.pos) ? { ...body, x: body.pos[0], y: body.pos[1], z: body.pos[2] } : body;
      const { body: response } = await dispatch(session, route.replace('/', '_'), args);
      if (!response.ok) throw Object.assign(new Error(response.error.code), { code: response.error.code });
      return response.result;
    },
  });
  t.after(() => gateway.close());
  const client = new CompetitionClient({ baseUrl: gateway.url });
  const getStatus = () => client.call('status');
  const initial = await getStatus();
  assert.equal(initial.ready, true);
  assert.equal(initial.oxygen, 20);
  assert.equal(initial.submerged, false);
  assert.equal(initial.on_ground, true);
  assert.equal(initial.busy, null);
  assert.deepEqual((await client.call('inventory')).items, []);
  assert.equal((await client.call('get_block', { pos: [0, 63, 0] })).name, 'stone');
  assert.equal((await client.call('posture', { sneak: true, jump: true })).jumping, true);
  assert.equal((await client.call('posture', { sneak: true })).jumping, false);
  await assert.rejects(client.call('window/act', { pos: [0, 64, 0], ops: [] }), { code: 'bad_args' });

  const unused = async () => assert.fail('legacy boundary callbacks are unused');
  const boundary = createExecutionBoundary({
    laneKey: '1.3.16-api-contract', cleanupTimeoutMs: 5500,
    async readState() {
      const { ready, alive, busy } = await getStatus();
      return { safe: ready, alive, idle: busy == null };
    },
    stop: control => client.call('stop', {}, control),
    persistIntent: unused, perform: unused, verifyEffect: unused,
  });
  const deadlineAt = Date.now() + 2500;
  const pending = boundary.executePrimitive({ deadlineAt,
    perform: control => client.call('control', { forward: true, ms: 650, stop_on: [] }, control) });
  const stopped = assert.rejects(pending, { code: 'cancelled' });
  assert.deepEqual(await started.promise, ['death']);
  assert.equal((await getStatus()).busy, 'control');
  await assert.rejects(client.call('control', { forward: true, ms: 50 }), { code: 'busy' });
  await boundary.interrupt({ reason: 'water' });
  await stopped;
  assert.equal((await getStatus()).busy, null);
  assert.equal(controls.get('forward'), false);
  const moved = await boundary.executePrimitive({ deadlineAt, perform: control =>
    client.call('control', { forward: true, ms: 50, stop_on: [] }, control) });
  assert.equal(moved.moved, 0.4);
  assert.ok(moved.pos[2] < initial.pos[2]);
});
