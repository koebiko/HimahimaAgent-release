// Destructive administration for the isolated local skill fixture ONLY.
// No environment/CLI endpoint overrides, shell commands, or production fallback.
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const FIXTURE_ROOT = path.resolve(REPO_ROOT, '../local-test/skill-fixture');
export const FIXTURE_USER = 'Skill_Agent';
export const FIXTURE_TAG = 'cairn_skill_fixture';
export const ARENA = Object.freeze({ min: [0, 90, 0], max: [48, 319, 32], floorY: 99 });
export const FIXTURE_PATHS = Object.freeze({
  api: path.join(FIXTURE_ROOT, 'api-config.json'),
  rcon: path.join(FIXTURE_ROOT, 'rcon.json'),
  properties: path.join(FIXTURE_ROOT, 'server/server.properties'),
});

export function fixtureError(code) { return Object.assign(new Error(code), { code }); }
function requireFixture(condition, code) { if (!condition) throw fixtureError(code); }

// Vanilla rewrites server.properties in java.util.Properties format on every
// boot/shutdown, escaping ':' and '=' as '\:' / '\='. Decode those escapes so
// the strict checks below compare real values instead of stored syntax.
function propertiesValue(raw) {
  return raw.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, esc) => {
    if (esc[0] === 'u') return String.fromCharCode(parseInt(esc.slice(1), 16));
    return { t: '\t', n: '\n', r: '\r', f: '\f' }[esc] ?? esc;
  });
}

// Reject junction/symlink redirection as well as unexpected endpoints. Reading a
// random local RCON credential file must never authorize editing its server.
function checkedFile(file) {
  const canonical = fs.realpathSync(file);
  requireFixture(canonical.toLowerCase() === path.resolve(file).toLowerCase(), 'fixture_path_redirected');
  return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
}

export function loadFixtureConfig() {
  const api = JSON.parse(checkedFile(FIXTURE_PATHS.api));
  const rcon = JSON.parse(checkedFile(FIXTURE_PATHS.rcon));
  const properties = Object.fromEntries(checkedFile(FIXTURE_PATHS.properties).split(/\r?\n/)
    .filter(line => line.trim() && !/^\s*[#!]/.test(line))
    .map(line => { const at = line.indexOf('='); return [line.slice(0, at).trim(), propertiesValue(line.slice(at + 1).trim())]; }));
  requireFixture(api.http?.host === '127.0.0.1' && api.http.port === 18901, 'fixture_api_endpoint_mismatch');
  requireFixture(api.minecraft?.host === '127.0.0.1' && api.minecraft.port === 25566
    && api.minecraft.version === '1.21.11', 'fixture_minecraft_endpoint_mismatch');
  requireFixture(api.auth?.type === 'offline' && typeof api.auth.password === 'string' && api.auth.password.length > 0
    && Array.isArray(api.auth.allowedUsernames) && api.auth.allowedUsernames.length === 1
    && api.auth.allowedUsernames[0] === FIXTURE_USER, 'fixture_auth_mismatch');
  requireFixture(rcon.host === '127.0.0.1' && rcon.port === 25576
    && typeof rcon.password === 'string' && rcon.password.length > 0, 'fixture_rcon_endpoint_mismatch');
  requireFixture(properties['server-ip'] === '127.0.0.1' && properties['server-port'] === '25566'
    && properties['enable-rcon'] === 'true' && properties['rcon.port'] === '25576'
    && properties['rcon.password'] === rcon.password && properties['online-mode'] === 'false'
    && properties['level-name'] === 'skill-test-world' && properties['level-type'] === 'minecraft:flat',
  'fixture_server_properties_mismatch');
  return { baseUrl: 'http://127.0.0.1:18901/api/v1', username: FIXTURE_USER,
    password: api.auth.password, rcon };
}

// Minecraft RCON is little-endian and length-prefixed. Vanilla answers each
// command with a single response packet, so completion is detected by the
// command's own request id. An empty "barrier" command must NOT be sent:
// vanilla 1.21.11 closes the connection when it receives one.
export class FixtureRcon {
  #socket;
  #config = null;
  #buffer = Buffer.alloc(0);
  #pending = null;
  #nextId = 1;
  #chain = Promise.resolve();
  #port;

  constructor({ port = 25576 } = {}) {
    requireFixture(Number.isSafeInteger(port) && port >= 1 && port <= 65535, 'fixture_rcon_endpoint_mismatch');
    this.#port = port;
  }

  async connect({ host, port, password }, timeoutMs = 8000) {
    requireFixture(!this.#socket, 'rcon_already_connected');
    requireFixture(host === '127.0.0.1' && port === this.#port, 'fixture_rcon_endpoint_mismatch');
    const socket = net.createConnection({ host, port });
    this.#socket = socket;
    // A reconnect must start from a clean transport: no stale half-packet and no
    // rejected exchange inherited from the dead socket.
    this.#buffer = Buffer.alloc(0);
    this.#pending = null;
    socket.setNoDelay(true);
    socket.on('data', chunk => { if (this.#socket === socket) this.#receive(chunk); });
    socket.on('error', () => { if (this.#socket === socket) this.#fail('rcon_socket_error'); });
    socket.on('close', () => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.#buffer = Buffer.alloc(0);
      this.#fail('rcon_closed');
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.destroy(); reject(fixtureError('rcon_connect_timeout')); }, timeoutMs);
      const done = fn => value => {
        clearTimeout(timer); socket.off('connect', connected); socket.off('error', failed); fn(value);
      };
      const connected = done(resolve);
      const failed = done(() => reject(fixtureError('rcon_connect_failed')));
      socket.once('connect', connected); socket.once('error', failed);
    });
    this.#config = { host, port, password };
    const id = this.#nextId++;
    await this.#exchange({ id, type: 3, body: password, timeoutMs, auth: true });
  }

  // The live harness reconnects after an RCON timeout instead of failing the
  // whole trial: the server restarts its RCON listener while the world survives.
  async reconnect(timeoutMs = 8000) {
    requireFixture(this.#config, 'rcon_reconnect_unavailable');
    this.close();
    this.#chain = Promise.resolve();
    await this.connect(this.#config, timeoutMs);
    return 'reconnected';
  }

  command(command, timeoutMs = 8000) {
    requireFixture(typeof command === 'string' && command.length > 0 && !/[\0\r\n]/.test(command), 'invalid_rcon_command');
    const work = this.#chain.then(() => this.#exchange({ id: this.#nextId++, type: 2, body: command, timeoutMs }));
    this.#chain = work.catch(() => {});
    return work;
  }

  #write(id, type, body) {
    const bytes = Buffer.from(body, 'utf8');
    requireFixture(bytes.length <= 4000, 'rcon_command_too_large');
    const packet = Buffer.alloc(bytes.length + 14);
    packet.writeInt32LE(bytes.length + 10, 0);
    packet.writeInt32LE(id, 4); packet.writeInt32LE(type, 8);
    bytes.copy(packet, 12);
    this.#socket.write(packet);
  }

  #exchange({ id, type, body, timeoutMs, auth = false }) {
    return new Promise((resolve, reject) => {
      if (!this.#socket || this.#socket.destroyed) { reject(fixtureError('rcon_not_connected')); return; }
      const timer = setTimeout(() => { this.#fail('rcon_timeout'); this.close(); }, Math.max(1, timeoutMs));
      this.#pending = { id, auth,
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); } };
      try {
        this.#write(id, type, body);
      } catch { this.#fail('rcon_write_failed'); this.close(); }
    });
  }

  #receive(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readInt32LE(0);
      if (length < 10 || length > 4 * 1024 * 1024) { this.#fail('rcon_invalid_packet'); this.close(); return; }
      if (this.#buffer.length < length + 4) return;
      const packet = this.#buffer.subarray(0, length + 4);
      this.#buffer = this.#buffer.subarray(length + 4);
      const pending = this.#pending;
      if (!pending) continue;
      if (packet[packet.length - 1] !== 0 || packet[packet.length - 2] !== 0) {
        this.#fail('rcon_invalid_packet'); this.close(); return;
      }
      const id = packet.readInt32LE(4), type = packet.readInt32LE(8);
      if (id === -1) { this.#fail('rcon_auth_failed'); this.close(); return; }
      if (pending.auth) {
        if (id === pending.id && type === 2) { this.#pending = null; pending.resolve('authenticated'); }
      } else if (id === pending.id && type === 0) {
        this.#pending = null;
        pending.resolve(packet.subarray(12, packet.length - 2).toString('utf8'));
      }
    }
  }

  #fail(code) { const pending = this.#pending; this.#pending = null; pending?.reject(fixtureError(code)); }
  close() {
    const socket = this.#socket;
    this.#socket = null;
    this.#buffer = Buffer.alloc(0);
    this.#chain = Promise.resolve();
    this.#fail('rcon_closed');
    socket?.destroy();
  }
}

const COMMAND_ERROR = /unknown (?:or incomplete )?command|incorrect argument|invalid |expected |not a valid|cannot |could not|failed|syntax|<--\[HERE\]/i;

export class FixtureAdmin {
  #rcon = new FixtureRcon();
  #deadline = Infinity;
  #receipts = [];

  async connect(config) { await this.#rcon.connect(config.rcon); }
  beginScene(deadline) { this.#deadline = deadline; this.#receipts = []; }
  receipts() { return this.#receipts.slice(); }
  close() { this.#rcon.close(); }

  async #command(command, accepts = text => !!text && !COMMAND_ERROR.test(text)) {
    const remaining = this.#deadline - Date.now();
    requireFixture(remaining > 0, 'scene_timeout');
    const response = await this.#rcon.command(command, Math.min(8000, remaining));
    const accepted = accepts(response);
    this.#receipts.push({ command, response, accepted });
    requireFixture(accepted, 'fixture_command_rejected');
    return response;
  }

  async players({ allowEmpty = false } = {}) {
    const response = await this.#command('list');
    const match = response.match(/There are (\d+) of a max of \d+ players online:\s*(.*)$/i);
    requireFixture(match, 'fixture_player_list_unrecognized');
    const names = match[2].split(',').map(value => value.trim()).filter(Boolean);
    requireFixture(Number(match[1]) === names.length
      && ((allowEmpty && names.length === 0) || (names.length === 1 && names[0] === FIXTURE_USER)),
    'fixture_has_unexpected_players');
    return names;
  }

  #point(pos) {
    requireFixture(Array.isArray(pos) && pos.length === 3 && pos.every((n, i) => Number.isFinite(n)
      && n >= ARENA.min[i] && n <= ARENA.max[i]), 'fixture_position_outside_arena');
    return pos.join(' ');
  }

  async fill(from, to, block) {
    requireFixture(/^(air|stone|water|cobblestone)$/.test(block), 'fixture_fill_block_not_allowed');
    const a = this.#point(from), b = this.#point(to);
    requireFixture(from.every(Number.isInteger) && to.every(Number.isInteger)
      && from.every((n, i) => n <= to[i])
      && from.reduce((n, v, i) => n * (to[i] - v + 1), 1) <= 32768, 'fixture_fill_bounds_invalid');
    return this.#command(`fill ${a} ${b} minecraft:${block} replace`,
      text => /^Successfully filled \d+ block/.test(text) || /^No blocks (?:were )?filled/.test(text));
  }

  async block(pos, block) {
    requireFixture(/^(stone|cobblestone|air|water|oak_log|coal_ore|iron_ore|crafting_table|furnace|chest)(?:\[facing=north\])?$/.test(block),
      'fixture_block_not_allowed');
    requireFixture(pos.every(Number.isInteger), 'fixture_block_position_not_integer');
    return this.#command(`setblock ${this.#point(pos)} minecraft:${block} replace`,
      text => /^(Changed the block|Could not set the block)/.test(text));
  }

  async teleport(pos) { return this.#command(`tp ${FIXTURE_USER} ${this.#point(pos)} 0 0`); }

  async give(item, count) {
    requireFixture(/^[a-z_]+$/.test(item) && Number.isInteger(count) && count > 0 && count <= 64, 'fixture_give_invalid');
    return this.#command(`give ${FIXTURE_USER} minecraft:${item} ${count}`);
  }

  async spawnCow(pos) {
    return this.#command(`summon minecraft:cow ${this.#point(pos)} {Tags:["${FIXTURE_TAG}"],NoAI:1b,Silent:1b,Invulnerable:1b,PersistenceRequired:1b}`);
  }

  async spawnDrops(pos) {
    return this.#command(`summon minecraft:item ${this.#point(pos)} {Tags:["${FIXTURE_TAG}"],PickupDelay:0s,Age:0s,Item:{id:"minecraft:apple",count:3}}`);
  }

  async fishingRod(client) {
    await this.give('fishing_rod', 1);
    await client.call('equip', { item: 'fishing_rod', slot: 'hand' });
    // /enchant avoids relying on version-specific item component SNBT syntax.
    await this.#command(`enchant ${FIXTURE_USER} minecraft:lure 3`);
    await this.#command(`enchant ${FIXTURE_USER} minecraft:luck_of_the_sea 3`);
  }

  async reset(origin) {
    await this.players();
    await this.#command('difficulty peaceful');
    await this.#command('time set 6000');
    await this.#command('weather clear 1000000');
    // These names changed in 1.21.11. Probe the response rather than assuming
    // an old gamerule worked. No gamerule is needed for a bounded daytime run.
    await this.#command(`kill @e[tag=${FIXTURE_TAG},type=!minecraft:player]`,
      text => /^Killed /.test(text) || /^No entit(?:y|ies) (?:was |were )?found/.test(text));
    for (const type of ['item', 'experience_orb']) {
      await this.#command(`kill @e[type=minecraft:${type},x=0,y=90,z=0,dx=48,dy=229,dz=32]`,
        text => /^Killed /.test(text) || /^No entit(?:y|ies) (?:was |were )?found/.test(text));
    }
    // Vanilla 1.21.11 returns an empty string when the player is already in the
    // target mode; only an actual change prints "Set ... game mode to ...".
    await this.#command(`gamemode survival ${FIXTURE_USER}`,
      text => text === '' || /game mode to Survival Mode/i.test(text));
    await this.#command(`clear ${FIXTURE_USER}`, text => /^Removed /.test(text) || /^No items were found/.test(text));
    await this.#command(`effect clear ${FIXTURE_USER}`, text => /^Removed /.test(text) || /(?:no|does not have any) effects/i.test(text));
    await this.#command(`effect give ${FIXTURE_USER} minecraft:instant_health 1 10 true`);
    await this.#command(`effect give ${FIXTURE_USER} minecraft:saturation 1 10 true`);
    await this.fill([0, 99, 0], [48, 99, 32], 'stone');
    await this.teleport(origin);
    await this.fill([0, 90, 0], [48, 98, 32], 'air');
    await this.fill([0, 100, 0], [48, 112, 32], 'air');
    for (const [from, to] of [ [[0, 100, 0], [48, 102, 0]], [[0, 100, 32], [48, 102, 32]],
      [[0, 100, 1], [0, 102, 31]], [[48, 100, 1], [48, 102, 31]] ]) await this.fill(from, to, 'stone');
    await this.teleport(origin);
    // Let the short reset effects expire before the inventory/status baseline.
    await delay(1200);
    await this.#command(`effect clear ${FIXTURE_USER}`, text => /^Removed /.test(text) || /(?:no|does not have any) effects/i.test(text));
  }

  async pool() {
    await this.fill([6, 96, 6], [14, 99, 14], 'stone');
    await this.fill([7, 97, 7], [13, 99, 13], 'water');
    await this.fill([6, 100, 6], [14, 319, 14], 'air');
  }

  async depleteFood(client) {
    // Peaceful refills hunger. Briefly use easy in daylight, with spawning
    // disabled if the server recognizes a tested gamerule spelling.
    let rule;
    for (const candidate of ['minecraft:spawn_mobs', 'spawn_mobs', 'doMobSpawning']) {
      const response = await this.#rcon.command(`gamerule ${candidate} false`, 5000);
      const accepted = /(?:now set to|is already set to|is currently set to).*false/i.test(response) && !COMMAND_ERROR.test(response);
      this.#receipts.push({ command: `gamerule ${candidate} false`, response, accepted, probe: true });
      if (accepted) { rule = candidate; break; }
    }
    requireFixture(rule, 'fixture_mob_spawning_rule_unrecognized');
    await this.#command('difficulty easy');
    try {
      await this.#command(`effect give ${FIXTURE_USER} minecraft:hunger 20 255 true`);
      const deadline = Math.min(this.#deadline, Date.now() + 20000);
      let status;
      do {
        status = await client.call('status');
        if (Number.isFinite(status.food) && status.food <= 4) break;
        await delay(250);
      } while (Date.now() < deadline);
      requireFixture(Number.isFinite(status?.food) && status.food <= 4, 'fixture_hunger_not_depleted');
      return { foodDuringDepletion: status.food, difficultyDuringDepletion: 'easy', spawningDisabledRule: rule };
    } finally {
      await this.#command(`effect clear ${FIXTURE_USER} minecraft:hunger`);
      await this.#command('difficulty peaceful');
    }
  }
}
