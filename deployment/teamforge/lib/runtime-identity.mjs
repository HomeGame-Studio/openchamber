import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeActor } from './collaboration-actor.mjs';
import { CollaborationError, digest } from './collaboration-types.mjs';
import { redisCommand } from './store.mjs';

const lifetime = 10000;
export async function cachedRuntimeActor(identity, { command = redisCommand, verify = runtimeActor, now = Date.now, wait = delay } = {}) {
  if (!identity.sessionId) return verify(identity);
  // An authentication cutover invalidates previously cached account checks.
  const key = 'teamforge:v2:identity:' + digest((process.env.CLERK_PUBLISHABLE_KEY || '') + ':' + identity.id + ':' + identity.sessionId);
  const lock = key + ':lock';
  const token = randomUUID();
  const deadline = now() + 6000;
  const read = async () => {
    const raw = await command(['GET', key]);
    if (raw) {
      const cached = JSON.parse(raw);
      if (cached.until > now() && cached.actor.id === identity.id && cached.actor.sessionId === identity.sessionId) return cached.actor;
    }
    return null;
  };
  while (now() < deadline) {
    const cached = await read();
    if (cached) return cached;
    if (await command(['SET', lock, token, 'NX', 'PX', 5000])) {
      try {
        const filled = await read();
        if (filled) return filled;
        const started = now();
        const actor = await verify(identity);
        const remaining = lifetime - (now() - started);
        if (remaining > 0) await command(['SET', key, JSON.stringify({ actor, until: started + lifetime }), 'PX', remaining]);
        return actor;
      } finally {
        await command(['EVAL', "if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0", 1, lock, token]);
      }
    }
    await wait(100);
  }
  throw new CollaborationError('Sign-in verification is busy. Please retry shortly.', 503);
}
