import { randomUUID } from 'node:crypto';
import { redisCommand } from './store.mjs';
import { CollaborationError } from './collaboration-types.mjs';
import { collaborationPool } from './collaboration-postgres.mjs';
import { postgresCollaborationStore } from './postgres-collaboration-store.mjs';

export const STORAGE_MODE_KEY = 'teamforge:v2:storage-mode';
export const STORAGE_ACTIVE_KEY = 'teamforge:v2:storage-active';
// Registration and the migration fence share a single Redis transaction. A
// migration can freeze admission, then wait for admitted operations to finish.
export const ADMIT_STORAGE_OPERATION = `
  local mode=redis.call('GET',KEYS[1]) or 'redis'
  if mode == 'redis' then
    local now=redis.call('TIME'); local ms=now[1]*1000+math.floor(now[2]/1000)
    redis.call('ZADD',KEYS[2],ms+660000,ARGV[1])
  end
  return mode`;

export async function collaborationStorageMode(command = redisCommand) {
  return await command(['GET', STORAGE_MODE_KEY]) || 'redis';
}

export async function acquireStorageOperation(redis, command = redisCommand, getPostgres = () => postgresCollaborationStore(collaborationPool(), redis)) {
  const lease = randomUUID();
  const mode = await command(['EVAL', ADMIT_STORAGE_OPERATION, 2, STORAGE_MODE_KEY, STORAGE_ACTIVE_KEY, lease]);
  if (mode === 'postgres') return { store: getPostgres(), release: async () => {} };
  if (mode !== 'redis') throw new CollaborationError('Workspace storage is being upgraded. Please retry in a moment.', 503);
  return { store: redis, release: () => command(['ZREM', STORAGE_ACTIVE_KEY, lease]) };
}

export function routedCollaborationStore(redis, command = redisCommand, getPostgres = () => postgresCollaborationStore(collaborationPool(), redis)) {
  return Object.fromEntries(Object.entries(redis).map(([name, value]) => [name, ['key', 'unlock'].includes(name) ? value : async (...args) => {
    const operation = await acquireStorageOperation(redis, command, getPostgres);
    try { return await operation.store[name](...args); }
    finally { await operation.release(); }
  }]));
}
