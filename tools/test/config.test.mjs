import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRemoteConfig } from '../lib/config.mjs';

test('remote config requires a host, absolute root and absolute profiles path', () => {
  assert.deepEqual(validateRemoteConfig({
    host: 'bench@worker',
    root: '/srv/experiments',
    profiles: '/srv/config/profiles.json',
  }), {
    host: 'bench@worker',
    root: '/srv/experiments',
    repository: undefined,
    profiles: '/srv/config/profiles.json',
    remote: 'origin',
    envFile: undefined,
  });
});

test('remote config rejects shell metacharacters in host and relative remote paths', () => {
  assert.throws(() => validateRemoteConfig({
    host: 'worker; touch /tmp/pwned', root: '/srv/run', profiles: '/srv/profiles.json',
  }), /host/);
  assert.throws(() => validateRemoteConfig({
    host: 'worker', root: 'runs', profiles: '/srv/profiles.json',
  }), /root.*absolute/i);
  assert.throws(() => validateRemoteConfig({
    host: 'worker', root: '/srv/run', profiles: 'profiles.json',
  }), /profiles.*absolute/i);
});

 test('remote config rejects unknown keys', () => {
  assert.throws(() => validateRemoteConfig({
    host: 'worker', root: '/srv/run', profiles: '/srv/profiles.json', extra: 'x',
  }), /unknown.*extra/i);
});

test('remote config accepts explicit local submodule repositories and rejects relative sources', () => {
  const base = { host: 'worker', root: '/srv/run', profiles: '/srv/profiles.json' };
  assert.deepEqual(validateRemoteConfig({ ...base, submoduleRepositories: { 'mc-agent-api': '/srv/api.bundle' } }).submoduleRepositories,
    { 'mc-agent-api': '/srv/api.bundle' });
  assert.throws(() => validateRemoteConfig({ ...base, submoduleRepositories: { 'mc-agent-api': 'relative.bundle' } }), /submodule/);
});
