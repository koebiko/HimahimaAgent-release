import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DEFAULT_HELPER = fileURLToPath(new URL('./model-tokenizer.py', import.meta.url));
const FALLBACK_ID = 'utf8-bytes-conservative-bound/v1';
const STARTUP_TIMEOUT_MS = 30000;
const REQUEST_TIMEOUT_MS = 5000;
const CLOSE_TIMEOUT_MS = 1000;

export function conservativeByteContextPolicy(policy = {}) {
  const result = { ...policy };
  const hardTokenLimit = result.hardMaxInputTokens ?? 4096;
  const templateMargin = result.templateMarginTokens ?? 512;
  const safeByteLimit = Math.max(1, hardTokenLimit - templateMargin);
  result.maxInputBytes = Math.min(result.maxInputBytes ?? 6000, safeByteLimit);
  result.hardMaxInputBytes = Math.min(result.hardMaxInputBytes ?? 16384, safeByteLimit);
  return result;
}

function byteCounter() {
  return {
    mode: 'utf8-byte-upper-bound', tokenizerId: FALLBACK_ID,
    countMessages: async messages => Buffer.byteLength(JSON.stringify(messages), 'utf8'),
    truncate: async (value, length) => {
      let result = '';
      for (const character of value) {
        if (Buffer.byteLength(result + character, 'utf8') > length) break;
        result += character;
      }
      return result;
    },
    close: async () => {},
  };
}

export async function createModelTokenizer({ directory = process.env.TASK_ENGINE_TOKENIZER_DIRECTORY,
  python = process.env.TASK_ENGINE_TOKENIZER_PYTHON ?? 'python', helperPath = DEFAULT_HELPER,
  env = process.env, spawnProcess = spawn, startupTimeoutMs = STARTUP_TIMEOUT_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS, closeTimeoutMs = CLOSE_TIMEOUT_MS } = {}) {
  if (typeof directory !== 'string' || !directory.trim()) return byteCounter();

  let child;
  try {
    child = spawnProcess(python, [helperPath, '--tokenizer-directory', path.resolve(directory)], {
      env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
  } catch {
    return byteCounter();
  }
  const lines = createInterface({ input: child.stdout });
  const waiting = [];
  const received = [];
  let ended = false, stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  const failPending = error => {
    ended = true;
    for (const waiter of waiting.splice(0)) waiter.reject(error);
  };
  const abortHelper = error => {
    try { child.kill(); } catch {}
    failPending(error);
  };
  lines.on('line', line => {
    let value;
    try { value = JSON.parse(line); } catch { failPending(new Error('tokenizer_helper_invalid_json')); return; }
    const waiter = waiting.shift();
    if (waiter) waiter.resolve(value); else received.push(value);
  });
  child.once('error', error => failPending(Object.assign(error, { code: 'tokenizer_helper_spawn_failed' })));
  child.once('exit', (code, signal) => failPending(Object.assign(
    new Error(`tokenizer_helper_exited:${code ?? signal}${stderr ? `:${stderr.trim().slice(-500)}` : ''}`),
    { code: 'tokenizer_helper_exited' })));
  child.stdin.on('error', error => abortHelper(Object.assign(error, { code: 'tokenizer_helper_stdin_failed' })));
  const next = (timeoutMs, timeoutCode = 'tokenizer_helper_request_timeout') => {
    if (received.length) return Promise.resolve(received.shift());
    if (ended) return Promise.reject(new Error('tokenizer_helper_unavailable'));
    return new Promise((resolve, reject) => {
      let timer;
      const waiter = {
        resolve(value) { clearTimeout(timer); resolve(value); },
        reject(error) { clearTimeout(timer); reject(error); },
      };
      waiting.push(waiter);
      timer = setTimeout(() => {
        const index = waiting.indexOf(waiter);
        if (index === -1) return;
        abortHelper(Object.assign(new Error(timeoutCode), { code: timeoutCode }));
      }, timeoutMs);
    });
  };
  const send = async (payload, { timeoutMs = requestTimeoutMs, timeoutCode } = {}) => {
    if (ended || child.stdin.destroyed) throw new Error('tokenizer_helper_unavailable');
    const responsePromise = next(timeoutMs, timeoutCode);
    try { child.stdin.write(JSON.stringify(payload) + '\n'); }
    catch (error) { abortHelper(Object.assign(error, { code: 'tokenizer_helper_stdin_failed' })); }
    const response = await responsePromise;
    if (response.error) throw Object.assign(new Error(response.error), { code: 'tokenizer_count_failed' });
    return response;
  };
  try {
    const ready = await send({ type: 'ready' }, { timeoutMs: startupTimeoutMs,
      timeoutCode: 'tokenizer_helper_startup_timeout' });
    if (ready.ready !== true || typeof ready.tokenizerId !== 'string' || !ready.tokenizerId) {
      throw new Error('tokenizer_helper_not_ready');
    }
    let closed = false;
    return {
      mode: 'huggingface', tokenizerId: ready.tokenizerId,
      async countMessages(messages) {
        const result = await send({ type: 'count', messages }, { timeoutMs: requestTimeoutMs });
        if (!Number.isSafeInteger(result.count) || result.count < 0) throw new Error('tokenizer_count_invalid');
        return result.count;
      },
      async truncate(value, length) {
        const result = await send({ type: 'truncate', value, length });
        if (typeof result.value !== 'string') throw new Error('tokenizer_truncation_invalid');
        return result.value;
      },
      async close() {
        if (closed) return;
        closed = true;
        if (!ended) {
          await new Promise(resolve => {
            let settled = false;
            let shutdownTimer;
            const finish = () => {
              if (settled) return;
              settled = true;
              clearTimeout(shutdownTimer);
              child.removeListener('exit', finish);
              resolve();
            };
            child.once('exit', finish);
            shutdownTimer = setTimeout(() => {
              abortHelper(Object.assign(new Error('tokenizer_helper_close_timeout'),
                { code: 'tokenizer_helper_close_timeout' }));
              finish();
            }, closeTimeoutMs);
            try {
              if (!child.stdin.destroyed) {
                child.stdin.write(JSON.stringify({ type: 'close' }) + '\n');
                child.stdin.end();
              } else finish();
            } catch (error) {
              abortHelper(Object.assign(error, { code: 'tokenizer_helper_stdin_failed' }));
              finish();
            }
          });
        }
        lines.close();
      },
    };
  } catch {
    abortHelper(Object.assign(new Error('tokenizer_helper_startup_failed'),
      { code: 'tokenizer_helper_startup_failed' }));
    lines.close();
    return byteCounter();
  }
}
