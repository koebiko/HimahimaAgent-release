import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { inspectResourceLock } from '../../../cairn-fork/scripts/resource-lock.js';
import { assertNoUncontrolledLocalMinecraftServerSync } from '../../../cairn-fork/scripts/local-minecraft-server-policy.js';

const repositoryRoot = fileURLToPath(new URL('../../../cairn-fork', import.meta.url));
async function freePort(port) {
  const server = net.createServer();
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
    await new Promise(resolve => server.close(resolve));
    return true;
  } catch { return false; }
}
export async function inspectQueueResources({ externalOnly = false } = {}) {
  const lock = inspectResourceLock(path.resolve(repositoryRoot));
  if (lock.exists && !lock.reclaimable) return { ready: false, reason: lock.state };
  if (externalOnly) return { ready: true, lockState: lock.state, externalOnly: true };
  try { assertNoUncontrolledLocalMinecraftServerSync({ ports: [25565, 25575, 25566, 25567, 25568, 25576, 25577, 25578] }); }
  catch (error) { return { ready: false, reason: error.code || 'minecraft_process_check_failed' }; }
  for (const port of [18901, 18902, 18903, 25566, 25567, 25568, 25576, 25577, 25578])
    if (!await freePort(port)) return { ready: false, reason: 'port_occupied', port };
  return { ready: true, lockState: lock.state };
}
export async function settleQueueResources({ inspect = inspectQueueResources, externalOnly = false, timeoutMs = 30000, intervalMs = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let result;
  do {
    result = await inspect({ externalOnly });
    if (result.ready) return { ...result, checkedAt: new Date().toISOString() };
    if (Date.now() >= deadline) break;
    await delay(Math.min(intervalMs, deadline - Date.now()));
  } while (true);
  return { ...result, checkedAt: new Date().toISOString() };
}
