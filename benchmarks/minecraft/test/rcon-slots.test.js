import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { FixtureRcon } from '../../../cairn-fork/src/competition/fixture-admin.js';

test('RCON accepts the explicitly assigned port and defaults remain restricted', async t => {
  const server = net.createServer(socket => socket.once('data', data => {
    const packet = Buffer.alloc(14);
    packet.writeInt32LE(10, 0); packet.writeInt32LE(data.readInt32LE(4), 4); packet.writeInt32LE(2, 8);
    socket.write(packet);
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const defaults = new FixtureRcon();
  await assert.rejects(defaults.connect({ host: '127.0.0.1', port, password: 'test' }), /endpoint_mismatch/);
  const rcon = new FixtureRcon({ port });
  t.after(() => rcon.close());
  await rcon.connect({ host: '127.0.0.1', port, password: 'test' });
  rcon.close();
  await assert.rejects(new FixtureRcon({ port }).connect({ host: '0.0.0.0', port, password: 'test' }), /endpoint_mismatch/);
});

function rconReply(socket, id, type, body) {
  const bytes = Buffer.from(body, 'utf8');
  const packet = Buffer.alloc(bytes.length + 14);
  packet.writeInt32LE(bytes.length + 10, 0);
  packet.writeInt32LE(id, 4); packet.writeInt32LE(type, 8);
  bytes.copy(packet, 12);
  socket.write(packet);
}

// f13fe302: the server killed its RCON listener mid-run (get_block took 115 s),
// yet the world process stayed alive. The fixture connection must be able to
// reconnect with its cached endpoint instead of poisoning every later command.
test('a timed-out command reconnects with the cached endpoint and answers the retry', async t => {
  let connections = 0, commands = 0;
  const sockets = new Set();
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    connections++;
    let buffer = Buffer.alloc(0);
    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 4) {
        const length = buffer.readInt32LE(0);
        if (buffer.length < length + 4) return;
        const packet = buffer.subarray(0, length + 4);
        buffer = buffer.subarray(length + 4);
        const id = packet.readInt32LE(4), type = packet.readInt32LE(8);
        const body = packet.subarray(12, packet.length - 2).toString('utf8');
        if (type === 3) { rconReply(socket, id, 2, ''); continue; }
        commands++;
        // The first listener swallowed the command without answering, exactly
        // like a world thread stalled behind the 292k getBlock flood.
        if (connections === 1) continue;
        rconReply(socket, id, 0, `${body}:pong`);
      }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { for (const socket of sockets) socket.destroy(); return new Promise(resolve => server.close(resolve)); });
  const port = server.address().port;
  const rcon = new FixtureRcon({ port });
  t.after(() => rcon.close());
  await rcon.connect({ host: '127.0.0.1', port, password: 'test' });
  await assert.rejects(rcon.command('tick freeze', 30), { code: 'rcon_timeout' });
  await rcon.reconnect(2000);
  assert.equal(await rcon.command('tick unfreeze', 2000), 'tick unfreeze:pong');
  assert.equal(connections, 2, 'reconnect must open a fresh socket');
  assert.equal(commands, 2, 'both the timed-out and retried command reached a server');
});
