import { z } from 'zod';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hasPersistentStore, redisCommand } from './store.mjs';

export const digest = value => createHash('sha256').update(String(value)).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');
export class CollaborationError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}
export function validateChannel(input) {
  const name = String(input.name || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(name)) throw new CollaborationError('Use up to 60 lowercase letters, numbers, and hyphens.');
  const context = String(input.context || '').trim();
  if (context.length > 16000) throw new CollaborationError('Channel context is limited to 16,000 characters.');
  return { name, context };
}

// All updates to membership and human chat are serialized by Redis, across Functions.
export function collaborationStore(command = redisCommand, prefix = 'teamforge:v2:') {
  const key = suffix => prefix + suffix;
  const read = async suffix => { const raw = await command(['GET', key(suffix)]); return raw ? JSON.parse(raw) : null; };
  const write = (suffix, value, ...options) => command(['SET', key(suffix), JSON.stringify(value), ...options]);
  async function channel(actor, id) {
    const row = await read(`channel:${id}`);
    if (!row || (!actor.owner && !await command(['SISMEMBER', key(`access:${id}`), actor.id]))) throw new CollaborationError('Channel not found.', 404);
    return row;
  }
  const owner = actor => { if (!actor.owner) throw new CollaborationError('Only the workspace owner can do that.', 403); };
  return {
    read, write, key, channel,
    async list(actor) {
      const ids = await command(['SMEMBERS', key('channels')]) || [];
      const rows = await Promise.all(ids.map(async id => { try { return await channel(actor, id); } catch (e) { if (e.status === 404) return null; throw e; } }));
      return rows.filter(Boolean).sort((a, b) => a.createdAt - b.createdAt);
    },
    async create(actor, input) {
      owner(actor);
      const row = { ...validateChannel(input), id: randomUUID(), repo: input.repo || '', githubUserId: actor.id, createdAt: Date.now() };
      const result = await command(['EVAL', `if redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then return 0 end
        redis.call('HSET', KEYS[1], ARGV[1], ARGV[2]); redis.call('SET', KEYS[2], ARGV[3]); redis.call('SADD', KEYS[3], ARGV[2]); return 1`, 3,
        key('names'), key(`channel:${row.id}`), key('channels'), row.name, row.id, JSON.stringify(row)]);
      if (!result) throw new CollaborationError('That channel name is already in use.', 409);
      return row;
    },
    async invite(actor, id, email) {
      owner(actor); await channel(actor, id);
      if (!z.string().max(254).regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/).safeParse(email).success) throw new CollaborationError('Enter a valid email address.');
      const token = secret();
      await write(`invite:${digest(token)}`, { channel: id, email: email.toLowerCase(), expires: Date.now() + 86400000 }, 'EX', 86400);
      return token;
    },
    async accept(actor, token) {
      const inviteKey = key(`invite:${digest(token)}`);
      const result = await command(['EVAL', `local raw=redis.call('GET',KEYS[1]); if not raw then return '' end
        local inv=cjson.decode(raw); if inv.email ~= ARGV[1] then return 'email' end
        redis.call('SADD', ARGV[2]..'access:'..inv.channel, ARGV[3]);
        redis.call('HSET', ARGV[2]..'members', ARGV[3], ARGV[4]); redis.call('DEL',KEYS[1]); return inv.channel`, 1,
        inviteKey, actor.email || '', prefix, actor.id, JSON.stringify({ id: actor.id, name: actor.name, email: actor.email })]);
      if (result === 'email') throw new CollaborationError('Sign in with the email address this invitation was sent to.', 403);
      if (!result) throw new CollaborationError('This invitation expired or was already used.', 410);
      return channel(actor, result);
    },
    async members(actor, id) {
      await channel(actor, id);
      const ids = await command(['SMEMBERS', key(`access:${id}`)]) || [];
      return Promise.all(ids.map(async subject => JSON.parse(await command(['HGET', key('members'), subject]) || JSON.stringify({ id: subject, name: 'Teammate' }))));
    },
    async revoke(actor, id, subject) { owner(actor); await channel(actor, id); await command(['SREM', key(`access:${id}`), subject]); },
    async messages(actor, id) {
      await channel(actor, id);
      return (await command(['LRANGE', key(`messages:${id}`), -200, -1]) || []).map(JSON.parse);
    },
    async post(actor, id, input) {
      await channel(actor, id);
      const content = String(input.content || '').trim();
      if (!content || content.length > 32000 || !/^[\w-]{8,100}$/.test(input.requestId || '')) throw new CollaborationError('Enter a message and retry.');
      const message = { id: randomUUID(), authorId: actor.id, author: actor.name, content, createdAt: Date.now() };
      const result = await command(['EVAL', `local old=redis.call('GET',KEYS[1]); if old then return old end
        redis.call('SET',KEYS[1],ARGV[1],'EX',86400); redis.call('RPUSH',KEYS[2],ARGV[1]); redis.call('LTRIM',KEYS[2],-500,-1); return ARGV[1]`, 2,
        key(`request:${id}:${actor.id}:${input.requestId}`), key(`messages:${id}`), JSON.stringify(message)]);
      const saved = JSON.parse(result);
      if (saved.content !== content) throw new CollaborationError('This message identifier was already used. Please retry.', 409);
      return saved;
    },
    async ticket(actor, id) {
      await channel(actor, id);
      const token = secret();
      await write(`ticket:${digest(token)}`, { actor: { id: actor.id, name: actor.name }, channel: id }, 'EX', 60);
      return token;
    },
    async consume(id, token) {
      const result = await command(['EVAL', `local raw=redis.call('GET',KEYS[1]); if not raw then return '' end
        if cjson.decode(raw).channel ~= ARGV[1] then return '' end
        redis.call('DEL',KEYS[1]); return raw`, 1, key(`ticket:${digest(token)}`), id]);
      if (!result) throw new CollaborationError('This link expired. Open the workspace from Teamforge again.', 401);
      const ticket = JSON.parse(result);
      return ticket.actor;
    },
    async lock(id) { const token = secret(); return await command(['SET', key(`lock:${id}`), token, 'NX', 'EX', 600]) ? token : null; },
    async unlock(id, token) { await command(['EVAL', `if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end return 0`, 1, key(`lock:${id}`), token]); },
  };
}
export function requireCollaborationStorage() {
  if (!hasPersistentStore()) throw new CollaborationError('Shared workspace storage is unavailable. Please try again shortly.', 503);
}
