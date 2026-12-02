import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { applyCollaborationSchema } from './postgres-collaboration-store.mjs';
import { STORAGE_MODE_KEY, STORAGE_ACTIVE_KEY } from './collaboration-storage-router.mjs';

export class MigrationCommitUncertain extends Error {}
const migrationLock = "SELECT pg_advisory_xact_lock(hashtext('teamforge-collaboration-migration'))";

async function migrationJournal(pool) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Wait for any previous import whose COMMIT acknowledgement was lost.
    await client.query(migrationLock);
    const result = await client.query('SELECT counts FROM tf_migrations WHERE id=$1', ['redis-v1']);
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}

async function scan(command, pattern) {
  const keys = new Set();
  let cursor = '0';
  do {
    const result = await command(['SCAN', cursor, 'MATCH', pattern, 'COUNT', 200]);
    cursor = String(result[0]);
    for (const key of result[1]) keys.add(key);
  } while (cursor !== '0');
  return [...keys];
}

export async function readCollaborationSnapshot(command, prefix = 'teamforge:v2:') {
  const snapshot = { channels: [], members: [], memberships: [], messages: [], runtimes: [], invites: [], requests: [] };
  const ids = await command(['SMEMBERS', prefix + 'channels']) || [];
  for (const id of ids) {
    const raw = await command(['GET', prefix + 'channel:' + id]);
    if (!raw) throw new Error('A channel record is missing; migration aborted.');
    const channel = JSON.parse(raw);
    if (channel.id !== id) throw new Error('A channel identity is inconsistent; migration aborted.');
    snapshot.channels.push(channel);
    const runtime = await command(['GET', prefix + 'runtime:' + id]);
    if (runtime) snapshot.runtimes.push({ channel: id, data: JSON.parse(runtime) });
    for (const user of await command(['SMEMBERS', prefix + 'access:' + id]) || []) {
      snapshot.memberships.push({ channel: id, user });
      if (!snapshot.members.some(member => member.id === user)) {
        const member = await command(['HGET', prefix + 'members', user]);
        snapshot.members.push(member ? JSON.parse(member) : { id: user, name: 'Teammate', email: '' });
      }
    }
    for (const message of await command(['LRANGE', prefix + 'messages:' + id, 0, -1]) || []) snapshot.messages.push({ channel: id, data: JSON.parse(message) });
  }
  for (const key of await scan(command, prefix + 'invite:*')) {
    const raw = await command(['GET', key]);
    if (raw) snapshot.invites.push({ hash: key.slice((prefix + 'invite:').length), ...JSON.parse(raw) });
  }
  for (const key of await scan(command, prefix + 'request:*')) {
    const result = await command(['EVAL', `local raw=redis.call('GET',KEYS[1]); if not raw then return {} end
      local t=redis.call('TIME'); return {raw, t[1]*1000+math.floor(t[2]/1000)+redis.call('PTTL',KEYS[1])}`, 1, key]);
    if (!result?.length) continue;
    const [channel, author, request] = key.slice((prefix + 'request:').length).split(':');
    if (!channel || !author || !request) throw new Error('Invalid request identity; migration aborted.');
    snapshot.requests.push({ channel, author, request, message: JSON.parse(result[0]), expires: Number(result[1]) });
  }
  return snapshot;
}

export async function importCollaborationSnapshot(pool, snapshot) {
  const client = await pool.connect();
  let commitStarted = false;
  let commitUncertain = false;
  try {
    await client.query('BEGIN');
    await client.query(migrationLock);
    const previous = await client.query('SELECT counts FROM tf_migrations WHERE id=$1', ['redis-v1']);
    if (previous.rowCount) {
      commitStarted = true;
      await client.query('COMMIT');
      return previous.rows[0].counts;
    }
    for (const row of snapshot.channels) await client.query('INSERT INTO tf_channels(id,name,context,repo,github_user_id,created_at) VALUES($1,$2,$3,$4,$5,$6)', [row.id,row.name,row.context,row.repo,row.githubUserId,row.createdAt]);
    for (const row of snapshot.members) await client.query('INSERT INTO tf_members(id,name,email) VALUES($1,$2,$3)', [row.id,row.name,row.email || '']);
    for (const row of snapshot.memberships) await client.query('INSERT INTO tf_memberships(channel_id,user_id) VALUES($1,$2)', [row.channel,row.user]);
    for (const row of snapshot.invites) await client.query('INSERT INTO tf_invites(token_hash,channel_id,email,expires_at) VALUES($1,$2,$3,$4)', [row.hash,row.channel,row.email,row.expires]);
    for (const {channel, data: row} of snapshot.messages) await client.query('INSERT INTO tf_messages(id,channel_id,author_id,author,content,created_at) VALUES($1,$2,$3,$4,$5,$6)', [row.id,channel,row.authorId,row.author,row.content,row.createdAt]);
    for (const row of snapshot.requests) await client.query('INSERT INTO tf_requests(channel_id,author_id,request_id,message,expires_at) VALUES($1,$2,$3,$4,$5)', [row.channel,row.author,row.request,JSON.stringify(row.message),row.expires]);
    for (const row of snapshot.runtimes) await client.query('INSERT INTO tf_runtimes(channel_id,data) VALUES($1,$2)', [row.channel,JSON.stringify(row.data)]);
    const counts = Object.fromEntries(Object.entries(snapshot).map(([name, rows]) => [name, rows.length]));
    for (const [name, expected] of Object.entries(counts)) {
      const { rows } = await client.query(`SELECT count(*)::int AS count FROM tf_${name}`);
      if (rows[0].count !== expected) throw new Error('Target record counts do not match the migration snapshot.');
    }
    // This immutable snapshot is a recovery copy; runtime credentials are still
    // ciphertext. It is never returned by a public route or written to disk.
    await client.query('INSERT INTO tf_migrations(id,snapshot,counts) VALUES($1,$2,$3)', ['redis-v1',JSON.stringify(snapshot),JSON.stringify(counts)]);
    commitStarted = true;
    await client.query('COMMIT');
    return counts;
  } catch (error) {
    if (commitStarted) {
      commitUncertain = true;
      throw new MigrationCommitUncertain('Import commit outcome is uncertain. Keep storage fenced and rerun migration.');
    }
    await client.query('ROLLBACK'); throw error;
  } finally { client.release(commitUncertain); }
}

export async function migrateCollaboration(pool, command, { prefix = 'teamforge:v2:', modeKey = STORAGE_MODE_KEY, activeKey = STORAGE_ACTIVE_KEY } = {}) {
  const token = randomUUID();
  const lockKey = modeKey + ':migration-lock';
  if (!await command(['SET',lockKey,token,'NX','EX',900])) throw new Error('A storage migration is already running.');
  let committed = false;
  let frozen = false;
  let inheritedFence = false;
  try {
    await applyCollaborationSchema(pool);
    await pool.query('CREATE TABLE IF NOT EXISTS tf_migrations(id text PRIMARY KEY, snapshot jsonb NOT NULL, counts jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now())');
    const existing = await migrationJournal(pool);
    committed = existing.rowCount > 0;
    const mode = await command(['EVAL', `local mode=redis.call('GET',KEYS[1]) or 'redis'; if mode == 'redis' or mode == 'migrating' then redis.call('SET',KEYS[1],'migrating') end; return mode`,1,modeKey]);
    if (mode === 'postgres' && committed) return existing.rows[0].counts;
    if (!['redis','migrating'].includes(mode)) throw new Error('Unexpected storage state; migration aborted.');
    frozen = true;
    inheritedFence = mode === 'migrating';
    const deadline = Date.now() + 700000;
    while (true) {
      const active = await command(['EVAL', `local t=redis.call('TIME'); local ms=t[1]*1000+math.floor(t[2]/1000); redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',ms); return redis.call('ZCARD',KEYS[1])`,1,activeKey]);
      const launches = await scan(command, prefix + 'lock:*');
      if (!active && !launches.length) break;
      if (Date.now() > deadline) throw new Error('Active workspace operations did not drain; migration aborted.');
      await delay(1000);
    }
    const counts = committed ? existing.rows[0].counts : await importCollaborationSnapshot(pool, await readCollaborationSnapshot(command, prefix));
    committed = true;
    const switched = await command(['EVAL', `if redis.call('GET',KEYS[1]) ~= ARGV[1] or redis.call('GET',KEYS[2]) ~= 'migrating' then return 0 end; redis.call('SET',KEYS[2],'postgres'); return 1`,2,lockKey,modeKey,token]);
    if (!switched) throw new Error('Import committed; rerun migration to finish cutover.');
    return counts;
  } catch (error) {
    // Before commit Redis remains authoritative. After commit keep the fence;
    // a retry uses the committed journal and cannot reimport stale records.
    if (frozen && !inheritedFence && !committed && !(error instanceof MigrationCommitUncertain)) await command(['EVAL', `if redis.call('GET',KEYS[1]) == ARGV[1] and redis.call('GET',KEYS[2]) == 'migrating' then redis.call('SET',KEYS[2],'redis') end`,2,lockKey,modeKey,token]);
    throw error;
  } finally {
    await command(['EVAL', `if redis.call('GET',KEYS[1]) == ARGV[1] then redis.call('DEL',KEYS[1]) end`,1,lockKey,token]);
  }
}
