import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';
import { redisCommand } from '../lib/store.mjs';
import { redisCollaborationStore } from '../lib/collaboration-store.mjs';
import { postgresCollaborationStore, applyCollaborationSchema } from '../lib/postgres-collaboration-store.mjs';
import { importCollaborationSnapshot, migrateCollaboration, readCollaborationSnapshot, MigrationCommitUncertain } from '../lib/collaboration-migration.mjs';
import { acquireStorageOperation, routedCollaborationStore } from '../lib/collaboration-storage-router.mjs';

const enabled = Boolean(process.env.TEAMFORGE_TEST_DATABASE_URL && process.env.KV_REST_API_TOKEN);
test('live Redis to Postgres cutover preserves ACLs, pending invites, runtime credentials, sessions and idempotency', { skip: !enabled }, async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const prefix = `teamforge:migration-test:${suffix}:`;
  const schema = 'migration_test_' + suffix;
  const url = new URL(process.env.TEAMFORGE_TEST_DATABASE_URL);
  url.searchParams.set('sslmode', 'verify-full');
  url.hostname = url.hostname.replace('-pooler.', '.');
  const admin = new pg.Pool({ connectionString: url.toString(), max: 1, connectionTimeoutMillis: 10000 });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  // Each checked-out connection sets its schema; transaction pooling must not
  // route a later statement to a connection with someone else's search_path.
  const client = await admin.connect();
  await client.query(`SET search_path TO "${schema}"`);
  const pool = { query: (...args) => client.query(...args), connect: async () => ({ query: (...args) => client.query(...args), release() {} }) };
  const command = args => redisCommand(args.map(value => String(value).replaceAll('teamforge:v2:', prefix)));
  const redis = redisCollaborationStore(command);
  const store = routedCollaborationStore(redis, command, () => postgresCollaborationStore(pool, redis));
  const owner = { id: 'migration-owner', name: 'Owner', email: 'owner@example.test', owner: true };
  const member = { id: 'migration-member', name: 'Member', email: 'member@example.test', owner: false };
  const outsider = { id: 'migration-outsider', name: 'Outsider', email: 'outsider@example.test', owner: false };
  try {
    const channel = await store.create(owner, { name: 'migration-room', context: 'Keep this context', repo: 'example/repository' });
    const privateRoom = await store.create(owner, { name: 'other-room' });
    await store.accept(member, await store.invite(owner, channel.id, member.email));
    const pendingInvite = await store.invite(owner, privateRoom.id, outsider.email);
    const message = await store.post(member, channel.id, { content: 'Preserve this message', requestId: 'original-request' });
    const runtime = { name: 'test-runtime', secretHash: 'fixture-hash', credential: 'encrypted-fixture', status: 'ready' };
    await store.write(`runtime:${channel.id}`, runtime);
    await store.write('session:fixture', { channel: channel.id, actor: member }, 'EX', 60);
    const ticket = await store.ticket(member, channel.id);
    const before = await readCollaborationSnapshot(command, prefix);
    await applyCollaborationSchema(pool);
    await pool.query('CREATE TABLE tf_migrations(id text PRIMARY KEY, snapshot jsonb NOT NULL, counts jsonb NOT NULL)');
    // An invalid late row must roll back channels, memberships and every earlier
    // write, leaving the source usable for a clean retry.
    await assert.rejects(importCollaborationSnapshot(pool, { ...before, runtimes: [{ channel: 'missing-channel', data: runtime }] }));
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM tf_channels')).rows[0].count, 0);
    await command(['SET','teamforge:v2:storage-mode','migrating']);
    const failedReader = args => args[0] === 'SMEMBERS' ? Promise.reject(new Error('Simulated snapshot read failure')) : command(args);
    await assert.rejects(migrateCollaboration(pool, failedReader, { prefix }), /snapshot read failure/);
    assert.equal(await command(['GET','teamforge:v2:storage-mode']), 'migrating', 'a recovering worker cannot reopen another migration fence');
    await command(['SET','teamforge:v2:storage-mode','redis']);
    const admitted = await acquireStorageOperation(redis, command, () => postgresCollaborationStore(pool, redis));
    const lostAckPool = {
      query: (...args) => pool.query(...args),
      async connect() {
        const connection = await pool.connect();
        let imported = false;
        return {
          release: (...args) => connection.release(...args),
          async query(sql, ...args) {
            if (sql.startsWith('INSERT INTO tf_migrations')) imported = true;
            const result = await connection.query(sql, ...args);
            if (sql === 'COMMIT' && imported) throw new Error('Simulated lost commit acknowledgement');
            return result;
          },
        };
      },
    };
    const interrupted = assert.rejects(migrateCollaboration(lostAckPool, command, { prefix }), MigrationCommitUncertain);
    try {
      const deadline = Date.now() + 15000;
      while (await command(['GET','teamforge:v2:storage-mode']) !== 'migrating') {
        assert.ok(Date.now() < deadline, 'migration should fence new admissions');
        await delay(50);
      }
      await assert.rejects(store.list(owner), { status: 503 });
      // An already admitted launch still persists its sandbox and credentials.
      await admitted.store.write(`runtime:${channel.id}`, runtime);
    } finally { await admitted.release(); }
    await interrupted;
    assert.equal(await command(['GET','teamforge:v2:storage-mode']), 'migrating');
    await assert.rejects(store.create(owner, { name: 'must-stay-fenced' }), { status: 503 });
    const counts = await migrateCollaboration(pool, command, { prefix });
    assert.equal(counts.channels, 2);
    assert.equal(await command(['GET','teamforge:v2:storage-mode']), 'postgres');
    assert.deepEqual(await store.list(owner), [channel, privateRoom]);
    assert.deepEqual(await store.list(member), [channel]);
    assert.deepEqual(await store.messages(member, channel.id), [message]);
    assert.deepEqual(await store.read(`runtime:${channel.id}`), runtime);
    assert.deepEqual(await store.read('session:fixture'), { channel: channel.id, actor: member });
    assert.equal((await store.consume(channel.id, ticket)).id, member.id);
    assert.equal((await store.post(member, channel.id, { content: message.content, requestId: 'original-request' })).id, message.id);
    await assert.rejects(store.post(member, channel.id, { content: 'Different', requestId: 'original-request' }), { status: 409 });
    await assert.rejects(store.channel(member, privateRoom.id), { status: 404 });
    await assert.rejects(store.accept(member, pendingInvite), { status: 403 });
    await store.accept(outsider, pendingInvite);
    await assert.rejects(store.accept(outsider, pendingInvite), { status: 410 });
    await store.revoke(owner, channel.id, member.id);
    await assert.rejects(store.ticket(member, channel.id), { status: 404 });
    await assert.rejects(store.messages(member, channel.id), { status: 404 });
    const created = await store.create(owner, { name: 'postgres-only' });
    assert.equal(await command(['GET',`teamforge:v2:channel:${created.id}`]), null);
    assert.deepEqual(await migrateCollaboration(pool, command, { prefix }), counts, 'retry must not resurrect revoked membership or overwrite new records');
    assert.deepEqual(await importCollaborationSnapshot(pool, before), counts, 'a delayed importer must recheck the journal under the SQL lock');
    await assert.rejects(store.channel(member, channel.id), { status: 404 });
    assert.equal((await store.list(owner)).length, 3);
    await command(['SET','teamforge:v2:storage-mode','migrating']);
    await assert.rejects(store.create(owner, { name: 'blocked-during-migration' }), { status: 503 });
  } finally {
    let cursor = '0';
    const keys = [];
    do { const result = await redisCommand(['SCAN',cursor,'MATCH',prefix+'*','COUNT',200]); cursor=String(result[0]); keys.push(...result[1]); } while (cursor !== '0');
    if (keys.length) await redisCommand(['DEL',...keys]);
    await client.query('SET search_path TO public');
    await client.query(`DROP SCHEMA "${schema}" CASCADE`);
    client.release();
    await admin.end();
  }
});
