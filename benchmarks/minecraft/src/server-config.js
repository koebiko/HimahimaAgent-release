export const OBSERVER_SLOTS = 3;

export function benchmarkSlot(index = 0) {
  if (!Number.isInteger(index) || index < 0 || index > 2) throw new RangeError('invalid_benchmark_slot');
  return { index, minecraftPort: 25566 + index, rconPort: 25576 + index, apiPort: 18901 + index };
}

// Values here are ready for server.properties, including Java property escapes.
function propertyText(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t').replace(/[^\x20-\x7e]/g,
      character => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export function buildServerOverrides({ naturalWorld = false, observer = false, seed = '',
  slot = benchmarkSlot(), motd } = {}) {
  return {
    'server-ip': '127.0.0.1',
    'server-port': String(slot.minecraftPort),
    'enable-status': 'true',
    ...(motd === undefined ? {} : { motd: propertyText(motd) }),
    'online-mode': 'false',
    'enforce-secure-profile': 'false',
    'enable-rcon': 'true',
    'rcon.port': String(slot.rconPort),
    'broadcast-rcon-to-ops': 'false',
    'spawn-protection': '0',
    'pause-when-empty-seconds': '-1',
    'view-distance': '5',
    'simulation-distance': '5',
    'max-players': String(1 + (observer ? OBSERVER_SLOTS : 0)),
    difficulty: 'normal',
    ...(observer ? { gamemode: 'spectator', 'force-gamemode': 'false' }
      : naturalWorld ? { gamemode: 'survival' } : {}),
    ...(naturalWorld ? { 'level-seed': seed, 'level-type': 'minecraft:normal',
      'generator-settings': '{}', 'generate-structures': 'true' } : {}),
  };
}
