#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { validateRemoteConfig } from './lib/config.mjs';

const RETRY_DELAYS_MS = [1000, 2000, 5000];
const FORWARD_REQUEST_HEADERS = ['accept', 'authorization', 'content-length', 'content-type', 'user-agent', 'x-benchmark-trace'];
const FORWARD_RESPONSE_HEADERS = ['content-type', 'content-length', 'retry-after', 'cache-control'];

function selectHeaders(source, names) {
  const result = {};
  for (const name of names) {
    const value = source?.[name];
    if (value !== undefined) result[name] = value;
  }
  return result;
}

/** Create a local HTTP-to-HTTPS reverse proxy without logging headers or bodies. */
export async function createApiProxy({ target = process.env.MC_AGENT_BRIDGE_TARGET, port = 18999, host = '127.0.0.1', timeoutMs = 60000 } = {}) {
  if (!target) throw new Error('Set MC_AGENT_BRIDGE_TARGET or pass --target.');
  const upstream = new URL(target);
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password || upstream.search || upstream.hash) {
    throw new Error('invalid_bridge_target');
  }
  const isHttps = upstream.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = new transport.Agent({ keepAlive: true, maxSockets: 16 });
  const basePath = upstream.pathname === '/' ? '' : upstream.pathname.replace(/\/+$/, '');
  const upstreamPort = Number(upstream.port) || (isHttps ? 443 : 80);

  const server = http.createServer((req, res) => {
    const incomingUrl = req.url || '/';
    const headers = {
      ...selectHeaders(req.headers, FORWARD_REQUEST_HEADERS),
      host: upstream.host,
      connection: 'keep-alive',
    };
    let settled = false;
    const failUpstream = () => {
      if (settled) return;
      settled = true;
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'bridge_upstream_failed' } }));
      } else if (!res.destroyed) {
        res.destroy();
      }
    };

    const upstreamReq = transport.request({
      hostname: upstream.hostname,
      port: upstreamPort,
      path: `${basePath}${incomingUrl}`,
      method: req.method || 'GET',
      headers,
      agent,
    }, upstreamRes => {
      if (settled || res.destroyed) {
        upstreamRes.resume();
        return;
      }
      settled = true;
      const outHeaders = selectHeaders(upstreamRes.headers, FORWARD_RESPONSE_HEADERS);
      res.writeHead(upstreamRes.statusCode || 502, outHeaders);
      upstreamRes.pipe(res);
      upstreamRes.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
    });

    upstreamReq.setTimeout(timeoutMs, () => {
      upstreamReq.destroy(new Error('bridge_upstream_timeout'));
    });
    upstreamReq.on('error', failUpstream);
    req.on('aborted', () => {
      if (!settled) upstreamReq.destroy();
    });
    req.on('error', () => {
      if (!settled) upstreamReq.destroy();
    });
    req.pipe(upstreamReq);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  return {
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    target: upstream.origin + basePath,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
      agent.destroy();
    },
  };
}

export function parseBridgeArgs(argv) {
  const opts = {
    remoteConfig: 'tools/remote.local.json',
    port: 18999,
    host: '127.0.0.1',
    target: process.env.MC_AGENT_BRIDGE_TARGET,
    proxyOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--proxy-only') {
      opts.proxyOnly = true;
    } else if (['--remote-config', '--remote-host', '--port', '--host', '--target'].includes(arg)) {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value`);
      if (arg === '--port') {
        const parsed = Number(value);
        if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) throw new Error('invalid --port');
        opts.port = parsed;
      } else if (arg === '--remote-config') opts.remoteConfig = value;
      else if (arg === '--remote-host') opts.remoteHost = value;
      else if (arg === '--host') opts.host = value;
      else if (arg === '--target') opts.target = value;
    } else {
      throw new Error(`unknown option: ${arg}`);
    }
  }
  return opts;
}

export function startTunnelLoop({ remoteHost, localHost = '127.0.0.1', port = 18999, spawn = nodeSpawn, log = line => process.stdout.write(`${JSON.stringify(line)}\n`) }) {
  let stopped = false;
  let child = null;
  let retryIndex = 0;
  let retryTimer = null;

  const launch = () => {
    if (stopped) return;
    const startedAt = Date.now();
    const args = [
      '-T', '-N',
      '-o', 'BatchMode=yes',
      '-o', 'ExitOnForwardFailure=yes',
      '-o', 'ServerAliveInterval=15',
      '-o', 'ServerAliveCountMax=3',
      '-o', 'ConnectTimeout=15',
      '-R', `127.0.0.1:${port}:${localHost}:${port}`,
      remoteHost,
    ];
    child = spawn('ssh', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    log({ event: 'tunnel_starting', remoteHost, port });
    let lastError = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', chunk => { lastError = (lastError + chunk).slice(-2000); });
    child.once('error', error => {
      lastError = error.message;
    });
    child.once('close', (code, signalName) => {
      child = null;
      if (stopped) return;
      if (Date.now() - startedAt > 15000) retryIndex = 0;
      const retryInMs = RETRY_DELAYS_MS[Math.min(retryIndex, RETRY_DELAYS_MS.length - 1)];
      retryIndex++;
      log({ event: 'tunnel_disconnected', code, signal: signalName ?? null, retryInMs, error: lastError.trim() || undefined });
      retryTimer = setTimeout(launch, retryInMs);
    });
  };

  launch();

  return {
    stop() {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (child && !child.killed) {
        try { child.kill('SIGTERM'); } catch {}
      }
    },
  };
}

async function main() {
  const opts = parseBridgeArgs(process.argv.slice(2));
  const cwd = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let remoteHost = opts.remoteHost;
  if (!opts.proxyOnly && !remoteHost) {
    const configPath = path.resolve(cwd, opts.remoteConfig);
    const config = validateRemoteConfig(JSON.parse(fs.readFileSync(configPath, 'utf8')));
    remoteHost = config.host;
  }
  const proxy = await createApiProxy({ target: opts.target, port: opts.port, host: opts.host });
  process.stdout.write(`${JSON.stringify({ event: 'proxy_listening', host: proxy.host, port: proxy.port, target: proxy.target })}\n`);
  const tunnel = opts.proxyOnly ? null : startTunnelLoop({ remoteHost, localHost: proxy.host, port: proxy.port });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    tunnel?.stop();
    await proxy.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
