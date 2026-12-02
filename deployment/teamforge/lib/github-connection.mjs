import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { hasPersistentStore, redisCommand } from './store.mjs';

const local = new Map();
function key() {
  const value = Buffer.from(process.env.GITHUB_CONNECTION_SECRET || '', 'base64');
  if (value.length !== 32) throw new Error('GitHub connection storage is not configured.');
  return value;
}
export function sealConnection(value, userId) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  cipher.setAAD(Buffer.from(userId));
  const encrypted = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return [iv, cipher.getAuthTag(), encrypted].map(x => x.toString('base64')).join('.');
}
export function openConnection(value, userId) {
  const [iv, tag, encrypted] = value.split('.').map(x => Buffer.from(x, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key(), iv);
  decipher.setAAD(Buffer.from(userId));
  decipher.setAuthTag(tag);
  return JSON.parse(Buffer.concat([decipher.update(encrypted), decipher.final()]).toString());
}
export async function getGithubConnection(userId) {
  if (!userId) return null;
  const value = hasPersistentStore() ? await redisCommand(['GET', `teamforge:github:${userId}`]) : local.get(userId);
  return value ? openConnection(value, userId) : null;
}
export async function saveGithubConnection(userId, value) {
  if (process.env.VERCEL && !hasPersistentStore()) throw new Error('Shared storage is required for GitHub connections.');
  const sealed = sealConnection(value, userId);
  if (hasPersistentStore()) await redisCommand(['SET', `teamforge:github:${userId}`, sealed]);
  else local.set(userId, sealed);
}
export async function deleteGithubConnection(userId) {
  if (hasPersistentStore()) await redisCommand(['DEL', `teamforge:github:${userId}`]);
  else local.delete(userId);
}

export async function revokeGithubConnection(userId) {
  const storageKey = `teamforge:github:${userId}`;
  const sealed = hasPersistentStore() ? await redisCommand(['GET', storageKey]) : local.get(userId);
  if (!sealed) return;
  const connection = openConnection(sealed, userId);
  const response = await fetch('https://api.github.com/credentials/revoke', {
    method: 'POST',
    headers: { accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'teamforge', 'X-GitHub-Api-Version': '2026-03-10' },
    body: JSON.stringify({ credentials: [connection.token] }),
    signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 202) throw new Error('GitHub could not revoke this connection. Please retry.');
  // Keep the encrypted record on a failed revocation so the owner can retry.
  if (hasPersistentStore()) await redisCommand(['EVAL', 'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end', 1, storageKey, sealed]);
  else if (local.get(userId) === sealed) local.delete(userId);
}
