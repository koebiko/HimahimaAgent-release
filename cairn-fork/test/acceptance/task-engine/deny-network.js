import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { syncBuiltinESMExports } from 'node:module';

const denied = () => { throw new Error('Acceptance tests cannot open network connections; inject model/API transport.'); };
globalThis.fetch = async () => denied();
http.request = http.get = https.request = https.get = denied;
net.Socket.prototype.connect = denied;
tls.connect = denied;
syncBuiltinESMExports();
