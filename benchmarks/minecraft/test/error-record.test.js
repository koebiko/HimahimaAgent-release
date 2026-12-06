import test from 'node:test';
import assert from 'node:assert/strict';
import { serializeError } from '../src/error-record.js';
import { runTrial } from '../src/runner.js';
import { createJournal } from '../src/journal.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('serializes nested causes with secret redaction and circular cause protection', () => {
  const root = Object.assign(new Error('failed token=abc123'), {
    code: 'E_FAIL', details: { authorization: 'Bearer topsecret', path: '/tmp/world', note: 'api_key=hidden' },
  });
  const cause = Object.assign(new Error('inner password=hunter2'), { code: 'E_INNER', cause: root });
  root.cause = cause;
  const record = serializeError(root);
  assert.equal(record.name, 'Error');
  assert.equal(record.code, 'E_FAIL');
  assert.match(record.message, /\[REDACTED\]/);
  assert.equal(record.details.path, '/tmp/world');
  assert.doesNotMatch(JSON.stringify(record), /abc123|topsecret|hidden|hunter2/);
  assert.equal(record.cause.cause.truncated, 'circular_cause');
});

test('preserves ordinary error details and cause chain', () => {
  const error = Object.assign(new Error('outer'), { code: 'E_OUTER', details: { pos: [1, 2, 3] },
    cause: Object.assign(new Error('inner'), { code: 'E_INNER' }) });
  assert.deepEqual(serializeError(error), {
    name: 'Error', code: 'E_OUTER', message: 'outer', stack: error.stack, details: { pos: [1, 2, 3] },
    cause: { name: 'Error', code: 'E_INNER', message: 'inner', stack: error.cause.stack },
  });
});

test('preserves initial-world capture diagnostics through serialization and runner reports', async () => {
  const diagnostics = {
    changes: { added: [], removed: [], contentChanged: [{ path: 'level.dat' }], mtimeChanged: [] },
    beforeManifest: [{ path: 'level.dat', sha256: 'before' }],
    afterManifest: [{ path: 'level.dat', sha256: 'after' }],
    temporaryArchive: '/artifacts/initial-worlds/failed.tmp', archiveStatus: 'temporary',
  };
  const failure = Object.assign(new Error('initial_world_changed'), { code: 'initial_world_changed', ...diagnostics });
  assert.deepEqual(Object.fromEntries(Object.keys(diagnostics).map(key => [key, serializeError(failure)[key]])), diagnostics);

  const records = [];
  const report = await runTrial({ id: 'task', budgetMs: 100 }, {
    prepare: async () => { throw failure; }, stop: async () => {}, close: async () => {},
    record: (type, data) => records.push({ type, ...data }),
  });
  for (const key of Object.keys(diagnostics)) assert.deepEqual(report.error[key], diagnostics[key]);
  for (const key of Object.keys(diagnostics)) assert.deepEqual(records.find(event => event.type === 'driver_error').error[key], diagnostics[key]);

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-error-diagnostics-'));
  const file = path.join(directory, 'events.jsonl');
  createJournal(file)('capture_failed', { error: failure });
  const journalError = JSON.parse(await fs.readFile(file, 'utf8')).error;
  for (const key of Object.keys(diagnostics)) assert.deepEqual(journalError[key], diagnostics[key]);
});

test('runner report and journal keep sanitized error causes and actionable details', async () => {
  const inner = Object.assign(new Error('socket closed'), { code: 'E_SOCKET' });
  const failure = Object.assign(new Error('request token=private-value'), { code: 'E_REQUEST',
    details: { path: '/world/region', authorization: 'Bearer private-value' }, cause: inner });
  const records = [];
  const report = await runTrial({ id: 'task', budgetMs: 100 }, {
    prepare: async () => { throw failure; }, stop: async () => {}, close: async () => {},
    record: (type, data) => records.push({ type, ...data }),
  });
  assert.equal(report.error.cause.code, 'E_SOCKET');
  assert.equal(report.error.details.path, '/world/region');
  assert.doesNotMatch(JSON.stringify(report), /private-value|Bearer/);
  assert.equal(records.find(event => event.type === 'driver_error').error.cause.code, 'E_SOCKET');

  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-error-journal-'));
  const file = path.join(directory, 'events.jsonl');
  createJournal(file)('failure', { error: failure });
  const entry = JSON.parse(await fs.readFile(file, 'utf8'));
  assert.equal(entry.error.cause.code, 'E_SOCKET');
  assert.doesNotMatch(JSON.stringify(entry), /private-value|Bearer/);
});
