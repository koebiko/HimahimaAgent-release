import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { gzipSync } from 'node:zlib';
import { setTimeout as delay } from 'node:timers/promises';
import { callRemote, WORKER } from '../lib/remote.mjs';

function localBash() {
  if (process.platform !== 'win32') return existsSync('/bin/bash') ? '/bin/bash' : null;
  const result = spawnSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true });
  for (const executable of (result.stdout || '').trim().split(/\r?\n/)) {
    const candidate = path.resolve(path.dirname(executable), '../bin/bash.exe');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}
const bash = localBash();

test('real bootstrap detaches a worker, persists deployment failure, deduplicates and queries safe state', {
  skip: !bash && 'Bash is not installed', timeout: 20000,
}, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-bootstrap-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = directory.replaceAll('\\', '/') + '/root with spaces';
  const config = { host: 'local-test-only', root };
  const id = 'c'.repeat(32);
  const request = { id, root, commit: '1'.repeat(40), repository: root + '/missing-local-repository',
    profiles: root + '/profiles.json', spec: { schema: 1, name: 'test', experiments: [] } };
  let sshCalls = 0;
  const localTransport = (command, args, options) => {
    assert.equal(command, 'ssh'); sshCalls++;
    // Execute the actual SSH bootstrap locally; never start SSH or use a network repository.
    assert.ok(args.at(-1).length < 1000);
    return spawn(bash, ['-c', args.at(-1)], { ...options, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  };
  const payload = Buffer.from(JSON.stringify(request)).toString('base64');
  await callRemote(config, 'run', id, payload, { spawn: localTransport });
  let result;
  for (let i = 0; i < 50; i++) {
    result = await callRemote(config, 'status', id, '', { spawn: localTransport });
    if (result.deployment === 'failed') break;
    await delay(100);
  }
  assert.equal(result.deployment, 'failed', JSON.stringify(result));
  assert.equal(result.execution, 'failed');
  assert.ok(result.error);
  assert.equal(result.runDir, path.join(root, 'runs', id));
  const before = await fs.readFile(path.join(root, 'requests', id, 'receipt.json'), 'utf8');
  const duplicate = await callRemote(config, 'run', id, payload, { spawn: localTransport });
  assert.equal(duplicate.deployment, 'failed');
  assert.equal(await fs.readFile(path.join(root, 'requests', id, 'receipt.json'), 'utf8'), before);
  await fs.writeFile(path.join(result.runDir, 'state.json'), JSON.stringify({ name: 'test', status: 'blocked',
    jobs: [{ id: 'x', status: 'pending', row: { config: { secret: 'MUST_NOT_LEAK' } } }] }));
  const queried = await callRemote(config, 'status', id, '', { spawn: localTransport });
  assert.equal(queried.state.pending, 1);
  assert.doesNotMatch(JSON.stringify(queried), /MUST_NOT_LEAK/);
  assert.ok(sshCalls >= 4);

  // Resume the real detached supervisor against a tiny local harness replacement.
  // It accepts only resume/state, so deployment or extra CLI arguments fail this check.
  const resumedId = 'd'.repeat(32), requestDir = path.join(root, 'requests', resumedId);
  const runDir = path.join(root, 'runs', resumedId), checkout = path.join(runDir, 'checkout');
  await fs.mkdir(path.join(checkout, 'benchmarks/minecraft'), { recursive: true });
  await fs.mkdir(requestDir, { recursive: true });
  await fs.writeFile(path.join(requestDir, 'worker.mjs'), WORKER);
  await fs.writeFile(path.join(requestDir, 'request.json'), JSON.stringify({ ...request, id: resumedId }));
  await fs.writeFile(path.join(requestDir, 'receipt.json'), JSON.stringify({ id: resumedId, runDir,
    deployment: 'completed', execution: 'failed', stateStatus: 'stopped', error: 'previous failure' }));
  await fs.writeFile(path.join(runDir, 'state.json'), JSON.stringify({ name: 'resume', status: 'stopped', jobs: [{ id: 'one', status: 'pending' }] }));
  await fs.writeFile(path.join(checkout, 'benchmarks/minecraft/experiments.js'), `
    const fs = require('node:fs');
    if (process.argv.length !== 5 || process.argv[2] !== 'resume' || process.argv[3] !== '--state') process.exit(9);
    const p = process.argv[4], s = JSON.parse(fs.readFileSync(p));
    s.status = 'completed'; s.jobs[0].status = 'completed'; s.jobs[0].outcome = 'success';
    fs.writeFileSync(p, JSON.stringify(s));
  `);
  await callRemote(config, 'resume', resumedId, '', { spawn: localTransport });
  const resumed = await callRemote(config, 'status', resumedId, '', { spawn: localTransport });
  assert.equal(resumed.execution, 'completed', JSON.stringify(resumed));
  assert.equal(resumed.state.succeeded, 1);
  assert.equal(resumed.error, undefined);
  const receiptPath = path.join(requestDir, 'receipt.json');
  const interrupted = JSON.parse(await fs.readFile(receiptPath, 'utf8'));
  interrupted.execution = 'running'; interrupted.supervisorPid = 2147483647;
  await fs.writeFile(receiptPath, JSON.stringify(interrupted));
  const missing = await callRemote(config, 'status', resumedId, '', { spawn: localTransport });
  assert.equal(missing.execution, 'interrupted');
  assert.equal(missing.error, 'supervisor_process_missing');
});

// f13fe302: `logs` loaded and gunzipped a >512 MB environment.jsonl.gz in one
// string and failed with ERR_STRING_TOO_LONG. Streaming must return exact tails
// and truncate `read` at 400 kB without materializing the whole file.
test('remote logs streams gzip tails and read truncates large files', {
  skip: !bash && 'Bash is not installed', timeout: 20000,
}, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-logs-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const root = directory.replaceAll('\\', '/') + '/root with spaces';
  const id = 'e'.repeat(32);
  const runDir = path.join(root, 'runs', id);
  await fs.mkdir(runDir, { recursive: true });
  const lines = Array.from({ length: 5000 }, (_, index) =>
    JSON.stringify({ seq: index, text: 'x'.repeat(200) }));
  const file = path.join(runDir, 'environment.jsonl.gz');
  await fs.writeFile(file, gzipSync(Buffer.from(`${lines.join('\n')}\n`)));
  const remoteFile = `${root}/runs/${id}/environment.jsonl.gz`;
  const config = { host: 'local-test-only', root };
  const localTransport = (command, args, options) => {
    assert.equal(command, 'ssh');
    return spawn(bash, ['-c', args.at(-1)], options);
  };
  const tail = await callRemote(config, 'logs', id, JSON.stringify({ file: remoteFile, lines: 3 }), { spawn: localTransport });
  assert.deepEqual(JSON.parse(tail.log.split('\n').at(-1)).seq, 4999);
  assert.equal(tail.log.split('\n').length, 3);
  const filtered = await callRemote(config, 'logs', id,
    JSON.stringify({ file: remoteFile, lines: 2, match: '"seq":4249,' }), { spawn: localTransport });
  assert.equal(filtered.log.split('\n').length, 1);
  assert.match(filtered.log, /"seq":4249,/);
  const read = await callRemote(config, 'read', id, remoteFile, { spawn: localTransport });
  assert.equal(read.content.length, 400000);
  assert.match(read.content, /^\{"seq":0,/);
  assert.equal(read.content.includes('"seq":4999,'), false);
});
