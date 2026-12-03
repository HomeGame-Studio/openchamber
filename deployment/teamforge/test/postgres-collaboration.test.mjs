import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { postgresCollaborationStore, applyCollaborationSchema } from '../lib/postgres-collaboration-store.mjs';
import { CollaborationError, digest } from '../lib/collaboration-types.mjs';

const owner = { id: 'owner', name: 'Owner', email: 'owner@example.test', owner: true };
const alice = { id: 'alice', name: 'Alice', email: 'alice@example.test', owner: false };
const bob = { id: 'bob', name: 'Bob', email: 'bob@example.test', owner: false };
const status = expected => error => error instanceof CollaborationError && error.status === expected;

// Redis is an external boundary here. Durable storage always uses real Postgres;
// recording Redis calls also catches an accidental durable write or stale ACL read.
function ephemeralBoundary() {
  const calls = [];
  const values = new Map();
  return {
    calls, values,
    key: suffix => `test:${suffix}`,
    async read(suffix) { calls.push(['read', suffix]); return values.get(suffix) ?? null; },
    async write(suffix, value, ...options) { calls.push(['write', suffix, value, ...options]); values.set(suffix, value); return 'OK'; },
    async consume(id, token) { calls.push(['consume', id, token]); return { id: alice.id, name: alice.name }; },
    async lock(id) { calls.push(['lock', id]); return 'test-lock'; },
    async unlock(id, token) { calls.push(['unlock', id, token]); },
    async ticket() { assert.fail('Tickets must authorize against Postgres, not Redis.'); },
    async channel() { assert.fail('Redis membership must not authorize Postgres channels.'); },
  };
}

test('Postgres collaboration contracts', { skip: !process.env.TEAMFORGE_TEST_DATABASE_URL }, async t => {
  const url = new URL(process.env.TEAMFORGE_TEST_DATABASE_URL);
  // Transaction pooling cannot preserve search_path between statements.
  url.hostname = url.hostname.replace('-pooler.', '.');
  if (url.hostname.endsWith('.neon.tech')) url.searchParams.set('sslmode', 'verify-full');
  const schema = `tf_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new Pool({ connectionString: url.href, max: 1 });
  let pool;
  let created = false;
  t.after(async () => {
    try {
      if (pool) await pool.end();
      if (created) await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally { await admin.end(); }
  });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  created = true;
  url.searchParams.set('options', `-c search_path=${schema}`);
  pool = new Pool({ connectionString: url.href, max: 8 });
  assert.equal((await pool.query('SELECT current_schema() AS name')).rows[0].name, schema);
  await applyCollaborationSchema(pool);
  await applyCollaborationSchema(pool);
  const ephemeral = ephemeralBoundary();
  const store = postgresCollaborationStore(pool, ephemeral);
  const create = name => store.create(owner, { name });
  const join = async (channel, actor = alice) => store.accept(actor, await store.invite(owner, channel.id, actor.email));

  await t.test('channel validation, concurrent names, ownership and access match the original store', async () => {
    assert.deepEqual(await store.list(alice), []);
    await assert.rejects(store.create(alice, { name: 'private' }), status(403));
    await assert.rejects(create('Invalid Name'), status(400));
    await assert.rejects(store.create(owner, { name: 'too-long', context: 'x'.repeat(16001) }), status(400));
    const input = { name: ' channels ', context: ' Context ', repo: "HomeGame/repo'quoted" };
    const outcomes = await Promise.allSettled([store.create(owner, input), store.create(owner, input)]);
    const success = outcomes.find(row => row.status === 'fulfilled');
    const failure = outcomes.find(row => row.status === 'rejected');
    assert.ok(success);
    assert.ok(failure && status(409)(failure.reason));
    const channel = success.value;
    assert.deepEqual(channel, { id: channel.id, name: 'channels', context: 'Context', repo: input.repo, githubUserId: owner.id, createdAt: channel.createdAt });
    assert.ok(Number.isSafeInteger(channel.createdAt));
    assert.deepEqual(await store.channel(owner, channel.id), channel);
    await assert.rejects(store.channel(alice, channel.id), status(404));
    await assert.rejects(store.channel(owner, 'missing'), status(404));
    assert.deepEqual(await store.list(owner), [channel]);
    assert.deepEqual(await store.list(alice), []);
    assert.deepEqual(ephemeral.calls, []);
  });

  await t.test('repository changes are channel-scoped, preserve memberships and commit with runtime state', async () => {
    const a = await store.create(owner, { name: 'repo-a', repo: 'HomeGame-Studio/shared' });
    const b = await store.create(owner, { name: 'repo-b', repo: a.repo });
    await join(a);
    await store.write(`runtime:${a.id}`, { name: 'vm', repositorySwitch: { id: 'operation' } });
    await assert.rejects(store.setRepository(alice, a.id, { repo: 'HomeGame-Studio/new' }, a.repo), status(403));
    await assert.rejects(store.setRepository(owner, a.id, { repo: 'HomeGame-Studio/new' }, a.repo, { directory: '/new' }, 'wrong-operation'), status(409));
    assert.equal((await store.channel(owner, a.id)).repo, a.repo);
    const saved = await store.setRepository(owner, a.id, { repo: 'HomeGame-Studio/new', context: 'New context' }, a.repo, { name: 'vm', directory: '/new' }, 'operation');
    assert.equal(saved.repo, 'HomeGame-Studio/new');
    assert.equal((await store.channel(alice, a.id)).context, 'New context');
    assert.equal((await store.channel(owner, b.id)).repo, a.repo);
    assert.deepEqual(await store.read(`runtime:${a.id}`), { name: 'vm', directory: '/new' });
    await assert.rejects(store.setRepository(owner, a.id, { repo: a.repo }, a.repo), status(409));
    await store.revoke(owner, a.id, alice.id);
  });

  await t.test('invitations are email-bound, expiring, single-use and grant membership atomically', async () => {
    const channel = await create('invitations');
    await assert.rejects(store.invite(alice, channel.id, bob.email), status(403));
    await assert.rejects(store.invite(owner, 'missing', bob.email), status(404));
    await assert.rejects(store.invite(owner, channel.id, 'bad email'), status(400));
    const token = await store.invite(owner, channel.id, 'ALICE@example.test');
    await assert.rejects(store.accept(bob, token), status(403));
    assert.equal((await pool.query('SELECT token_hash FROM tf_invites WHERE token_hash = $1', [digest(token)])).rowCount, 1);
    const results = await Promise.allSettled([store.accept(alice, token), store.accept(alice, token)]);
    assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
    assert.ok(results.some(row => row.status === 'rejected' && status(410)(row.reason)));
    assert.deepEqual(await store.channel(alice, channel.id), channel);
    assert.deepEqual(await store.members(alice, channel.id), [{ id: alice.id, name: alice.name, email: alice.email, role: 'member' }]);
    assert.deepEqual(await store.list(alice), [channel]);
    await assert.rejects(store.accept(alice, 'not-a-token'), status(410));
    const expired = await store.invite(owner, channel.id, bob.email);
    await pool.query('UPDATE tf_invites SET expires_at = $1 WHERE token_hash = $2', [Date.now() - 1, digest(expired)]);
    await assert.rejects(store.accept(bob, expired), status(410));
    await assert.rejects(store.channel(bob, channel.id), status(404));
  });

  await t.test('failed invitation claims roll back profile, membership and token consumption', async () => {
    const channel = await create('claim-rollback');
    const actor = { id: 'blocked', name: 'Blocked', email: 'blocked@example.test' };
    const token = await store.invite(owner, channel.id, actor.email);
    await pool.query("ALTER TABLE tf_memberships ADD CONSTRAINT test_claim_failure CHECK (user_id <> 'blocked')");
    try {
      await assert.rejects(store.accept(actor, token), { code: '23514' });
      assert.equal((await pool.query('SELECT 1 FROM tf_members WHERE id = $1', [actor.id])).rowCount, 0);
      assert.equal((await pool.query('SELECT 1 FROM tf_memberships WHERE user_id = $1', [actor.id])).rowCount, 0);
      assert.equal((await pool.query('SELECT 1 FROM tf_invites WHERE token_hash = $1', [digest(token)])).rowCount, 1);
    } finally { await pool.query('ALTER TABLE tf_memberships DROP CONSTRAINT test_claim_failure'); }
    assert.deepEqual(await store.accept(actor, token), channel);
  });

  await t.test('revocation closes every protected method and ticket creation uses SQL membership', async () => {
    const channel = await create('revocation');
    await join(channel);
    const ticket = await store.ticket(alice, channel.id);
    assert.deepEqual(ephemeral.calls.at(-1), ['write', `ticket:${digest(ticket)}`, { actor: { id: alice.id, name: alice.name }, channel: channel.id }, 'EX', 60]);
    const boundTicket = await store.ticket({ ...alice, sessionId: 'sess_alice' }, channel.id);
    assert.deepEqual(ephemeral.calls.at(-1), ['write', `ticket:${digest(boundTicket)}`, { actor: { id: alice.id, name: alice.name, sessionId: 'sess_alice' }, channel: channel.id }, 'EX', 60]);
    await assert.rejects(store.revoke(alice, channel.id, owner.id), status(403));
    await store.revoke(owner, channel.id, alice.id);
    const calls = ephemeral.calls.length;
    for (const operation of [
      () => store.channel(alice, channel.id), () => store.members(alice, channel.id),
      () => store.messages(alice, channel.id), () => store.post(alice, channel.id, { content: 'denied', requestId: 'denied-1' }),
      () => store.ticket(alice, channel.id),
    ]) await assert.rejects(operation(), status(404));
    assert.equal(ephemeral.calls.length, calls);
    assert.deepEqual(await store.members(owner, channel.id), []);
    assert.ok(!(await store.list(alice)).some(row => row.id === channel.id));
    await store.revoke(owner, channel.id, alice.id);
    await join(channel, { ...alice, name: 'Updated Alice' });
    assert.deepEqual(await store.members(owner, channel.id), [{ id: alice.id, name: 'Updated Alice', email: alice.email, role: 'member' }]);
  });

  await t.test('concurrent requests deduplicate, conflict on content and expire after 24 hours', async () => {
    const channel = await create('deduplication');
    await join(channel);
    const input = { content: ' hello ', requestId: 'same-request' };
    const results = await Promise.all(Array.from({ length: 8 }, () => store.post(alice, channel.id, input)));
    for (const result of results) assert.deepEqual(result, results[0]);
    assert.equal(results[0].content, 'hello');
    assert.deepEqual(await store.messages(owner, channel.id), [results[0]]);
    const competing = await Promise.allSettled([
      store.post(alice, channel.id, { content: 'one', requestId: 'competing-request' }),
      store.post(alice, channel.id, { content: 'two', requestId: 'competing-request' }),
    ]);
    assert.equal(competing.filter(row => row.status === 'fulfilled').length, 1);
    assert.ok(competing.some(row => row.status === 'rejected' && status(409)(row.reason)));
    const request = (await pool.query('SELECT message, expires_at FROM tf_requests WHERE channel_id = $1 AND request_id = $2', [channel.id, input.requestId])).rows[0];
    assert.equal(Number(request.expires_at) - request.message.createdAt, 86400000);
    await pool.query('UPDATE tf_requests SET expires_at = $1 WHERE channel_id = $2 AND request_id = $3', [Date.now() - 1, channel.id, input.requestId]);
    const next = await store.post(alice, channel.id, input);
    assert.notEqual(next.id, results[0].id);
    const otherAuthor = await store.post(owner, channel.id, input);
    assert.notEqual(otherAuthor.id, next.id);
    const otherChannel = await create('deduplication-other');
    assert.notEqual((await store.post(owner, otherChannel.id, input)).id, otherAuthor.id);
    for (const invalid of [{ content: '', requestId: 'valid-id' }, { content: 'ok', requestId: 'short' }, { content: 'x'.repeat(32001), requestId: 'valid-id' }]) {
      await assert.rejects(store.post(owner, channel.id, invalid), status(400));
    }
  });

  await t.test('failed request writes cannot leave a message behind', async () => {
    const channel = await create('post-rollback');
    const input = { content: 'preserve retry', requestId: 'fail-request' };
    await pool.query("ALTER TABLE tf_requests ADD CONSTRAINT test_post_failure CHECK (request_id <> 'fail-request')");
    try {
      await assert.rejects(store.post(owner, channel.id, input), { code: '23514' });
      assert.deepEqual(await store.messages(owner, channel.id), []);
      assert.equal((await pool.query('SELECT 1 FROM tf_requests WHERE channel_id = $1', [channel.id])).rowCount, 0);
    } finally { await pool.query('ALTER TABLE tf_requests DROP CONSTRAINT test_post_failure'); }
    const saved = await store.post(owner, channel.id, input);
    assert.deepEqual(await store.messages(owner, channel.id), [saved]);
  });

  await t.test('imported messages retain insertion order, 500 retention and 200 display limit', async () => {
    const channel = await create('history');
    const original = await store.post(owner, channel.id, { content: 'old request', requestId: 'old-request' });
    // Reverse timestamps deliberately: ordinal, not time or UUID, owns ordering.
    await pool.query(`INSERT INTO tf_messages (id, channel_id, author_id, author, content, created_at)
      SELECT 'import-' || n, $1, 'former-member', 'Former Member', 'legacy-' || n, 2000 - n
      FROM generate_series(1, 500) AS n ORDER BY n`, [channel.id]);
    const last = await store.post(owner, channel.id, { content: 'latest', requestId: 'last-request' });
    const messages = await store.messages(owner, channel.id);
    assert.equal(messages.length, 200);
    assert.equal(messages[0].content, 'legacy-302');
    assert.equal(messages[198].content, 'legacy-500');
    assert.deepEqual(messages[199], last);
    assert.equal(Number((await pool.query('SELECT count(*) FROM tf_messages WHERE channel_id = $1', [channel.id])).rows[0].count), 500);
    assert.deepEqual(await store.post(owner, channel.id, { content: 'old request', requestId: 'old-request' }), original);
    assert.deepEqual(await store.messages(owner, channel.id), messages);
  });

  await t.test('shared skills persist, enforce both channel memberships, and reject stale edits', async () => {
    const source = await create('skill-source'); const target = await create('skill-target');
    await join(source);
    const definition = { name: 'review-pr', description: 'Review changes', instructions: 'Inspect the diff and tests.' };
    const skill = await store.saveSkill(alice, source.id, definition);
    assert.deepEqual(await postgresCollaborationStore(pool, ephemeral).skills(alice, source.id), [skill]);
    await assert.rejects(store.skills(bob, source.id), status(404));
    await assert.rejects(store.saveSkill(bob, source.id, definition), status(404));
    await assert.rejects(store.saveSkill(alice, source.id, { ...definition, name: '../escape' }), status(400));
    await assert.rejects(store.shareSkill(alice, source.id, { id: skill.id, revision: skill.revision, target: target.id }), status(404));
    await join(target);
    const copy = await store.shareSkill(alice, source.id, { id: skill.id, revision: skill.revision, target: target.id });
    assert.notEqual(copy.id, skill.id); assert.equal(copy.instructions, skill.instructions);
    await assert.rejects(store.shareSkill(alice, source.id, { id: skill.id, revision: skill.revision, target: target.id }), status(409));
    const outcomes = await Promise.allSettled([
      store.saveSkill(alice, source.id, { ...skill, instructions: 'First edit' }),
      store.saveSkill(owner, source.id, { ...skill, instructions: 'Second edit' }),
    ]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    assert.ok(outcomes.some(result => result.status === 'rejected' && status(409)(result.reason)));
    const latest = (await store.skills(alice, source.id))[0];
    await assert.rejects(store.deleteSkill(alice, source.id, skill), status(409));
    await store.deleteSkill(alice, source.id, latest);
    assert.deepEqual(await store.skills(alice, source.id), []);
    assert.deepEqual(await store.skills(alice, target.id), [copy]);
    await store.revoke(owner, target.id, alice.id);
    await assert.rejects(store.skills(alice, target.id), status(404));
    await assert.rejects(store.deleteSkill(alice, target.id, copy), status(404));
  });

  await t.test('runtime JSON stays in SQL while sessions, tickets, locks and other prefixes stay ephemeral', async () => {
    const channel = await create('runtime');
    const runtime = { name: 'vm-test', status: 'running', credential: { ciphertext: 'test-only-encrypted-value' }, createdAt: 123, nested: { keep: [1, null, true] } };
    const before = ephemeral.calls.length;
    assert.equal(await store.read(`runtime:${channel.id}`), null);
    assert.equal(await store.write(`runtime:${channel.id}`, runtime), 'OK');
    assert.deepEqual(await postgresCollaborationStore(pool, ephemeral).read(`runtime:${channel.id}`), runtime);
    await store.write(`runtime:${channel.id}`, { ...runtime, status: 'failed' });
    assert.equal((await store.read(`runtime:${channel.id}`)).status, 'failed');
    assert.equal(ephemeral.calls.length, before);
    await assert.rejects(store.write('runtime:missing-channel', runtime), { code: '23503' });
    await store.write('session:test', { channel: channel.id }, 'EX', 28800);
    assert.deepEqual(await store.read('session:test'), { channel: channel.id });
    await store.write('runtime-other:test', { ephemeral: true }, 'NX', 'EX', 60);
    assert.deepEqual(ephemeral.calls.at(-1), ['write', 'runtime-other:test', { ephemeral: true }, 'NX', 'EX', 60]);
    assert.deepEqual(await store.read('runtime-other:test'), { ephemeral: true });
    assert.equal(store.key('session:test'), 'test:session:test');
    assert.deepEqual(await store.consume(channel.id, 'test-ticket'), { id: alice.id, name: alice.name });
    assert.equal(await store.lock(channel.id), 'test-lock');
    await store.unlock(channel.id, 'test-lock');
    assert.deepEqual(ephemeral.calls.slice(-3), [['consume', channel.id, 'test-ticket'], ['lock', channel.id], ['unlock', channel.id, 'test-lock']]);
  });
  await t.test('admins manage other roles and own GitHub bindings without expanding private channel access', async () => {
    const shared = await create('admin-shared');
    const hidden = await create('admin-hidden');
    await join(shared, alice); await join(shared, bob);
    await assert.rejects(store.setRole({ ...alice, admin: true }, shared.id, bob.id, 'admin'), status(403));
    await store.setRole(owner, shared.id, alice.id, 'admin');
    assert.equal(await store.role(alice), 'admin');
    await store.setRole(alice, shared.id, bob.id, 'admin');
    await join(shared, owner);
    const oldOwner = process.env.TEAMFORGE_OWNER_USER_ID;
    process.env.TEAMFORGE_OWNER_USER_ID = owner.id;
    try {
      await assert.rejects(store.setRole(alice, shared.id, owner.id, 'member'), status(403));
      await assert.rejects(store.revoke(alice, shared.id, owner.id), status(403));
      assert.equal((await store.members(alice, shared.id)).find(row => row.id === owner.id).role, 'owner');
    } finally {
      if (oldOwner === undefined) delete process.env.TEAMFORGE_OWNER_USER_ID;
      else process.env.TEAMFORGE_OWNER_USER_ID = oldOwner;
    }

    await assert.rejects(store.setRole(alice, shared.id, alice.id, 'member'), status(403));
    await assert.rejects(store.setRole(alice, shared.id, bob.id, 'owner'), status(400));
    await assert.rejects(store.channel(alice, hidden.id), status(404));
    await assert.rejects(store.invite(alice, hidden.id, bob.email), status(404));
    const own = await store.create(alice, { name: 'alice-created', repo: 'HomeGame-Studio/a' });
    assert.equal((await store.channel(alice, own.id)).githubUserId, alice.id);
    await assert.rejects(store.channel(bob, own.id), status(404));
    await store.setRepository(alice, shared.id, { repo: 'HomeGame-Studio/a' }, '');
    await store.setRepository(bob, shared.id, { repo: 'HomeGame-Studio/b' }, 'HomeGame-Studio/a');
    assert.equal((await store.channel(owner, shared.id)).githubUserId, bob.id);
    assert.equal((await store.channel(owner, own.id)).githubUserId, alice.id);
    await store.accept(bob, await store.invite(alice, own.id, bob.email));
    assert.equal(await store.role(bob), 'admin');
    await store.revoke(alice, shared.id, bob.id);
    await assert.rejects(store.setRepository(bob, shared.id, { repo: 'HomeGame-Studio/c' }, 'HomeGame-Studio/b'), status(404));
    await store.setRole(alice, own.id, bob.id, 'member');
    const stale = { ...bob, admin: true };
    await assert.rejects(store.requireAdmin(stale), status(403));
    await assert.rejects(store.create(stale, { name: 'forbidden' }), status(403));
    await assert.rejects(store.setRole(stale, own.id, alice.id, 'admin'), status(403));
    await assert.rejects(store.invite(stale, own.id, alice.email), status(403));
    await assert.rejects(store.revoke(stale, own.id, alice.id), status(403));
    await store.setRole(owner, own.id, alice.id, 'member');
    assert.equal((await store.channel(alice, own.id)).id, own.id);
  });

  await t.test('channel removal preserves chats, runtime, files references, skills and membership independently', async () => {
    const channel = await create('removed-channel'); await join(channel, alice);
    const message = await store.post(alice, channel.id, { content: 'Keep this conversation', requestId: 'keep-chat' });
    const runtime = { name: 'persisted-sandbox', directory: '/repo', credential: 'encrypted-fixture' };
    await store.write(`runtime:${channel.id}`, runtime);
    const skill = await store.saveSkill(alice, channel.id, { name: 'keep', description: 'Keep', instructions: 'Keep this skill' });
    await assert.rejects(store.removeChannel(alice, channel.id, channel.name), status(403));
    await assert.rejects(store.removeChannel(owner, channel.id, 'wrong-name'), status(400));
    assert.equal((await store.channel(owner, channel.id)).removedAt, undefined);
    const removed = await store.removeChannel(owner, channel.id, channel.name);
    assert.ok(removed.removedAt);
    assert.ok(!(await store.list(owner)).some(row => row.id === channel.id));
    assert.deepEqual(await store.list(alice, { removed: true }), [removed]);
    assert.deepEqual(await store.list(bob, { removed: true }), []);
    assert.deepEqual(await store.messages(alice, channel.id), [message]);
    assert.deepEqual(await store.read(`runtime:${channel.id}`), runtime);
    assert.deepEqual(await store.skills(alice, channel.id), [skill]);
    await assert.rejects(store.restoreChannel(alice, channel.id), status(403));
    assert.equal((await store.removeChannel(owner, channel.id, channel.name)).removedAt, removed.removedAt);
    assert.equal((await store.restoreChannel(owner, channel.id)).removedAt, undefined);
    assert.deepEqual(await store.list(alice, { removed: true }), []);
    assert.ok((await store.list(alice)).some(row => row.id === channel.id));
  });

  await t.test('onboarding uses an immutable marker and never adopts a private welcome name', async () => {
    const privateWelcome = await create('welcome');
    await join(privateWelcome, alice);
    const newcomer = { id: 'newcomer', name: 'New teammate', email: 'new@example.test', sessionId: 'session-new' };
    const before = await store.list(alice);
    const [welcome, same] = await Promise.all([store.ensureWelcome(newcomer), store.ensureWelcome({ ...alice, sessionId: 'session-alice' })]);
    assert.equal(welcome.id, same.id); assert.notEqual(welcome.id, privateWelcome.id);
    assert.equal(welcome.systemKind, 'welcome'); assert.match(welcome.name, /^welcome-/);
    assert.equal(welcome.repo, '');
    assert.deepEqual(await store.list(newcomer), [welcome]);
    assert.deepEqual((await store.list(alice)).filter(row => row.id !== welcome.id), before);
    await assert.rejects(store.channel(newcomer, privateWelcome.id), status(404));
    assert.equal((await store.channel(owner, privateWelcome.id)).systemKind, undefined);
    assert.equal((await store.ensureWelcome(newcomer)).id, welcome.id);
    await assert.rejects(store.removeChannel(owner, welcome.id, welcome.name), status(403));
    await assert.rejects(store.setRepository(owner, welcome.id, { repo: 'HomeGame-Studio/private' }, ''), status(403));
    await assert.rejects(store.revoke(owner, welcome.id, newcomer.id), status(403));
    await assert.rejects(store.createGrant(owner, welcome.id, bob.email), status(403));
    await assert.rejects(pool.query('UPDATE tf_channels SET system_kind=NULL WHERE id=$1', [welcome.id]), /immutable/);
    await assert.rejects(pool.query("UPDATE tf_channels SET system_kind='welcome' WHERE id=$1", [privateWelcome.id]), /immutable/);
    await assert.rejects(pool.query("UPDATE tf_channels SET repo='private' WHERE id=$1", [welcome.id]), /without a repository/);
    await assert.rejects(pool.query('DELETE FROM tf_channels WHERE id=$1', [welcome.id]), /cannot be deleted/);
    const fake = await store.create(owner, { name: 'fake-welcome', systemKind: 'welcome' });
    assert.equal((await store.channel(owner, fake.id)).systemKind, undefined);
  });

  await t.test('pending private grants require the intended email, session, fresh signed factor age and single-use challenge', async () => {
    const channel = await create('code-grants');
    const recipient = { ...bob, sessionId: 'current-session', clerkUserId: 'new-company-bob', firstFactorAge: 0 };
    await assert.rejects(store.createGrant(alice, channel.id, bob.email), status(403));
    await assert.rejects(store.createGrant(owner, channel.id, 'invalid'), status(400));
    const grant = await store.createGrant(owner, channel.id, ' BOB@example.test ');
    assert.deepEqual(await store.pendingGrants({ ...alice, sessionId: 'alice-session' }), []);
    assert.deepEqual(await store.pendingGrants(recipient), [grant]);
    await assert.rejects(store.channel(recipient, channel.id), status(404));
    await assert.rejects(store.beginGrant({ ...recipient, email: alice.email }, grant.id), status(410));
    const proof = await store.beginGrant(recipient, grant.id);
    assert.ok(proof.expiresAt <= Date.now() + 300000);
    for (const challenge of [undefined, null, 1, {}, [], [proof.challenge], '', 'a'.repeat(42), 'a'.repeat(44), '!'.repeat(43)]) {
      await assert.rejects(store.acceptGrant(recipient, grant.id, challenge), status(410));
    }
    for (const firstFactorAge of [undefined, null, -1, 6, '0', NaN, 0.5]) {
      await assert.rejects(store.acceptGrant({ ...recipient, firstFactorAge }, grant.id, proof.challenge), status(403));
    }
    await assert.rejects(store.acceptGrant({ ...recipient, sessionId: 'another-session' }, grant.id, proof.challenge), status(410));
    await assert.rejects(store.acceptGrant({ ...recipient, id: 'another-actor' }, grant.id, proof.challenge), status(410));
    await assert.rejects(store.acceptGrant({ ...recipient, email: alice.email }, grant.id, proof.challenge), status(410));
    const outcomes = await Promise.allSettled([
      store.acceptGrant({ ...recipient, firstFactorAge: 5 }, grant.id, proof.challenge),
      store.acceptGrant(recipient, grant.id, proof.challenge),
    ]);
    assert.equal(outcomes.filter(row => row.status === 'fulfilled').length, 1);
    assert.ok(outcomes.some(row => row.status === 'rejected' && status(410)(row.reason)));
    assert.equal((await store.channel(recipient, channel.id)).id, channel.id);
    assert.deepEqual(await store.pendingGrants(recipient), []);
    assert.equal((await pool.query('SELECT * FROM tf_grant_challenges WHERE grant_id=$1', [grant.id])).rowCount, 0);
    await assert.rejects(store.createGrant(owner, channel.id, bob.email), status(409));
    await store.revoke(owner, channel.id, bob.id);
    await assert.rejects(store.acceptGrant(recipient, grant.id, proof.challenge), status(410));
    await assert.rejects(store.channel(recipient, channel.id), status(404));
  });

  await t.test('reissued, expired and removed-channel grants cannot revive stale access', async () => {
    const channel = await create('grant-lifecycle');
    const recipient = { ...alice, sessionId: 'alice-session', firstFactorAge: 0 };
    let grant = await store.createGrant(owner, channel.id, alice.email);
    const first = await store.beginGrant(recipient, grant.id);
    const second = await store.beginGrant(recipient, grant.id);
    await assert.rejects(store.acceptGrant(recipient, grant.id, first.challenge), status(410));
    const replacement = await store.createGrant(owner, channel.id, alice.email);
    await assert.rejects(store.acceptGrant(recipient, grant.id, second.challenge), status(410));
    grant = replacement;
    const proof = await store.beginGrant(recipient, grant.id);
    await pool.query('UPDATE tf_grant_challenges SET expires_at=0 WHERE grant_id=$1', [grant.id]);
    await assert.rejects(store.acceptGrant(recipient, grant.id, proof.challenge), status(410));
    const fresh = await store.beginGrant(recipient, grant.id);
    await pool.query('UPDATE tf_channel_grants SET expires_at=0 WHERE id=$1', [grant.id]);
    await assert.rejects(store.acceptGrant(recipient, grant.id, fresh.challenge), status(410));
    assert.deepEqual(await store.pendingGrants(recipient), []);
    grant = await store.createGrant(owner, channel.id, alice.email);
    const pending = await store.beginGrant(recipient, grant.id);
    await store.removeChannel(owner, channel.id, channel.name);
    await assert.rejects(store.beginGrant(recipient, grant.id), status(410));
    await assert.rejects(store.acceptGrant(recipient, grant.id, pending.challenge), status(410));
    assert.deepEqual(await store.pendingGrants(recipient), []);
    await store.restoreChannel(owner, channel.id);
    await store.revoke(owner, channel.id, alice.id);
    await assert.rejects(store.acceptGrant(recipient, grant.id, pending.challenge), status(410));
  });

  await t.test('a failed grant acceptance rolls back membership and preserves the challenge for retry', async () => {
    const channel = await create('grant-rollback');
    const recipient = { id: 'rollback-recipient', name: 'New member', email: 'rollback@example.test', sessionId: 'rollback-session', firstFactorAge: 0 };
    const grant = await store.createGrant(owner, channel.id, recipient.email);
    const proof = await store.beginGrant(recipient, grant.id);
    await pool.query(`CREATE FUNCTION reject_grant_member() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.id = 'rollback-recipient' THEN RAISE EXCEPTION 'fixture failure'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_grant_member BEFORE INSERT ON tf_members FOR EACH ROW EXECUTE FUNCTION reject_grant_member()`);
    try { await assert.rejects(store.acceptGrant(recipient, grant.id, proof.challenge), /fixture failure/); }
    finally { await pool.query('DROP TRIGGER reject_grant_member ON tf_members; DROP FUNCTION reject_grant_member()'); }
    await assert.rejects(store.channel(recipient, channel.id), status(404));
    assert.equal((await pool.query('SELECT 1 FROM tf_grant_challenges WHERE token_hash=$1', [digest(proof.challenge)])).rowCount, 1);
    assert.equal((await store.acceptGrant(recipient, grant.id, proof.challenge)).id, channel.id);
  });

});
