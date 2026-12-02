import { hasPersistentStore, redisCommand } from './store.mjs';

const localRuns = new Map();
const localSlots = new Map();

export async function claimRunSlot(channel, id) {
  if (hasPersistentStore()) return (await redisCommand(['SET', `teamforge:run-slot:${channel}`, id, 'NX', 'EX', 1800])) === 'OK';
  if (localSlots.has(channel)) return false;
  localSlots.set(channel, id);
  return true;
}

export async function releaseRunSlot(channel, id) {
  if (hasPersistentStore()) {
    const script = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
    await redisCommand(['EVAL', script, 1, `teamforge:run-slot:${channel}`, id]);
  } else if (localSlots.get(channel) === id) localSlots.delete(channel);
}

export async function saveRun(run) {
  if (process.env.VERCEL && !hasPersistentStore()) throw new Error('Persistent storage is required for coding runs.');
  if (hasPersistentStore()) await redisCommand(['SET', `teamforge:run:${run.id}`, JSON.stringify(run), 'EX', 604800]);
  else localRuns.set(run.id, structuredClone(run));
  return run;
}

export async function getRun(id) {
  if (!/^run_[a-f0-9-]{36}$/.test(id || '')) return null;
  if (hasPersistentStore()) {
    const value = await redisCommand(['GET', `teamforge:run:${id}`]);
    return value ? JSON.parse(value) : null;
  }
  return localRuns.get(id) || null;
}
