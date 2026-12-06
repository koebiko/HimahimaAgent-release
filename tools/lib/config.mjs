import path from 'node:path';

const KEYS = new Set(['host', 'root', 'repository', 'profiles', 'remote', 'envFile', 'python', 'submoduleRepositories']);
const HOST = /^[A-Za-z0-9_.@:-]+$/;

export function validateRemoteConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('remote config must be an object');
  const extra = Object.keys(value).filter(key => !KEYS.has(key));
  if (extra.length) throw new Error(`unknown remote config key: ${extra.join(', ')}`);
  if (typeof value.host !== 'string' || !HOST.test(value.host) || value.host.startsWith('-')) throw new Error('invalid host');
  for (const key of ['root', 'profiles', 'envFile', 'python']) {
    const p = value[key];
    if (p !== undefined && (typeof p !== 'string' || !path.posix.isAbsolute(p) || p.split('/').includes('..'))) {
      throw new Error(`${key} must be an absolute remote path without traversal`);
    }
  }
  if (!value.root) throw new Error('root must be an absolute remote path');
  if (!value.profiles) throw new Error('profiles must be an absolute remote path');
  if (value.repository !== undefined && (typeof value.repository !== 'string' || !value.repository.trim())) throw new Error('repository must be a non-empty URL');
  if (value.remote !== undefined && (typeof value.remote !== 'string' || value.remote.startsWith('-') || !/^[A-Za-z0-9_.-]+$/.test(value.remote))) throw new Error('invalid remote name');
  if (value.submoduleRepositories !== undefined) {
    if (!value.submoduleRepositories || typeof value.submoduleRepositories !== 'object' || Array.isArray(value.submoduleRepositories)) throw new Error('invalid submodule repositories');
    for (const [name, source] of Object.entries(value.submoduleRepositories)) {
      if (!/^[A-Za-z0-9_-]+$/.test(name) || typeof source !== 'string' || !path.posix.isAbsolute(source)
        || source.split('/').includes('..')) throw new Error('invalid submodule repository');
    }
  }
  return { host: value.host, root: value.root, repository: value.repository, profiles: value.profiles, remote: value.remote ?? 'origin', envFile: value.envFile,
    ...(value.python !== undefined ? { python: value.python } : {}),
    ...(value.submoduleRepositories !== undefined ? { submoduleRepositories: { ...value.submoduleRepositories } } : {}) };
}
