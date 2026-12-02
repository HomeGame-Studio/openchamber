import test from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/collaboration.js';
import { digest } from '../lib/collaboration-types.mjs';

function fixture(t, flags, ownerByEmail = false, { action = 'github-publish', account = 'active', session = 'active' } = {}) {
  const credential = 'disposable-runtime-credential';
  const token = 'w'.repeat(43);
  const userId = 'user_owner_fixture';
  const email = 'owner@example.test';
  const cachedActor = { id: userId, name: 'Stale cached name', email, owner: true };
  if (session !== 'missing-binding') cachedActor.sessionId = 'sess_fixture';
  const channel = { id: 'channel-fixture', name: 'fixture', repo: 'HomeGame-Studio/fixture', githubUserId: userId };
  const environment = {
    NODE_ENV: 'test',
    CLERK_SECRET_KEY: 'sk_test_disposable_fixture', CLERK_API_URL: 'https://api.clerk.com',
    TEAMFORGE_OWNER_USER_ID: ownerByEmail ? '' : userId,
    TEAMFORGE_OWNER_EMAIL: ownerByEmail ? email : '',
    KV_REST_API_URL: 'https://redis.example.test', KV_REST_API_TOKEN: 'disposable-redis-token',
  };
  const saved = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const commands = [];
  // Every test has its own Redis boundary, including identity cache and leases.
  const identityCache = new Map();
  const clerkUsers = [];
  const clerkSessions = [];
  const clerkRequests = [];
  t.mock.method(console, 'error', () => {});
  // Only external HTTP services are substituted; the route, Clerk SDK,
  // storage admission and collaboration store execute their real code.
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const target = new URL(url instanceof Request ? url.url : String(url));
    if (target.hostname === 'redis.example.test') {
      const command = JSON.parse(options.body);
      commands.push(command);
      let result;
      if (command[0] === 'EVAL' && command[3] === 'teamforge:v2:storage-mode') result = 'redis';
      else if (command[0] === 'GET' && command[1].startsWith('teamforge:v2:identity:')) result = identityCache.get(command[1]) ?? null;
      else if (command[0] === 'SET' && command[1].startsWith('teamforge:v2:identity:')) {
        result = command.includes('NX') && identityCache.has(command[1]) ? null : 'OK';
        if (result) identityCache.set(command[1], command[2]);
      }
      else if (command[0] === 'EVAL' && command[3].startsWith('teamforge:v2:identity:')) {
        result = identityCache.get(command[3]) === command[4] ? Number(identityCache.delete(command[3])) : 0;
      }
      else if (command[0] === 'ZREM') result = 1;
      else if (command[0] === 'GET' && command[1] === `teamforge:v2:runtime:${channel.id}`) result = JSON.stringify({ secretHash: digest(credential) });
      else if (command[0] === 'GET' && command[1] === `teamforge:v2:session:${digest(token)}`) result = JSON.stringify({ actor: cachedActor, channel: channel.id });
      else if (command[0] === 'GET' && command[1] === `teamforge:v2:channel:${channel.id}`) result = JSON.stringify(channel);
      else if (command[0] === 'SMEMBERS' && command[1] === 'teamforge:v2:channels') result = [channel.id];
      // The active-owner control reaches this busy lock. No GitHub credential
      // needs to be loaded, and no publish can occur in this fixture.
      else if (command[0] === 'SET' && command[1] === `teamforge:v2:lock:${channel.id}`) result = null;
      else assert.fail('Unexpected Redis operation');
      return Response.json({ result });
    }
    assert.equal(target.hostname, 'api.clerk.com');
    clerkRequests.push(target.pathname);
    if (target.pathname === '/v1/sessions/sess_fixture') {
      clerkSessions.push('sess_fixture');
      if (session === 'deleted') return Response.json({ errors: [{ code: 'resource_not_found', message: 'Session not found' }] }, { status: 404 });
      return Response.json({ object: 'session', id: 'sess_fixture', status: session === 'revoked' ? 'revoked' : 'active',
        user_id: session === 'wrong-subject' ? 'different-user' : userId,
        expire_at: Date.now() + (session === 'expired' ? -60000 : 3600000), abandon_at: Date.now() + 3600000 });
    }
    assert.equal(target.pathname, `/v1/users/${userId}`);
    clerkUsers.push(userId);
    if (account === 'deleted') return Response.json({ errors: [{ code: 'resource_not_found', message: 'User not found' }] }, { status: 404 });
    return Response.json({
      object: 'user', id: userId, first_name: 'Fixture', last_name: 'Owner',
      banned: false, locked: false, ...flags,
      primary_email_address_id: 'email-fixture',
      email_addresses: [{ id: 'email-fixture', email_address: email, verification: { status: 'verified' }, linked_to: [] }],
      phone_numbers: [], web3_wallets: [], external_accounts: [], saml_accounts: [],
    });
  });
  const response = {
    statusCode: 200, body: null,
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  return {
    commands, clerkUsers, clerkSessions, clerkRequests, response,
    run: () => handler({
      method: 'POST', url: '/api/collaboration', headers: { authorization: `Bearer ${credential}` },
      body: { action, channel: channel.id, input: { action: 'push' }, token, protocol: 2 },
    }, response),
  };
}

for (const flag of ['banned', 'locked']) {
  for (const ownerByEmail of [false, true]) {
    test(`${flag} Clerk owners cannot publish through a valid runtime credential (${ownerByEmail ? 'email' : 'ID'} ownership)`, async t => {
      const f = fixture(t, { [flag]: true }, ownerByEmail);
      await f.run();
      assert.equal(f.response.statusCode, 403);
      assert.deepEqual(f.response.body, { error: 'This account cannot access the workspace. Contact its administrator.' });
      assert.deepEqual(f.clerkUsers, ['user_owner_fixture']);
      assert.ok(!f.commands.some(command => command[0] === 'SET'));
      assert.ok(!f.commands.some(command => command[0] === 'GET' && command[1].startsWith('teamforge:github:')));
      assert.equal(f.commands.filter(command => command[0] === 'ZREM').length, 1);
    });
  }
}

test('an active verified owner still reaches publish admission', async t => {
  const f = fixture(t, { banned: false, locked: false });
  await f.run();
  assert.equal(f.response.statusCode, 409);
  assert.deepEqual(f.response.body, { error: 'Another channel operation is running. Retry shortly.' });
  assert.equal(f.commands.filter(command => command[0] === 'SET').length, 1);
  assert.equal(f.commands.filter(command => command[0] === 'ZREM').length, 1);
});

for (const flag of ['banned', 'locked']) test(`role changes allow ${flag} targets but preserve immutable ownership`, async t => {
  fixture(t, { [flag]: true }, true);
  const { assertRoleTarget } = await import('../lib/collaboration-actor.mjs');
  await assert.rejects(assertRoleTarget('user_owner_fixture'), { status: 403 });
  process.env.TEAMFORGE_OWNER_EMAIL = 'different-owner@example.test';
  await assertRoleTarget('user_owner_fixture');
});

for (const action of ['authorize', 'workspace', 'runtime-skills']) {
  for (const account of ['banned', 'locked', 'deleted']) {
    test(`${action} rejects a cached gateway actor whose account is ${account} before checking its session`, async t => {
      const f = fixture(t, account === 'deleted' ? {} : { [account]: true }, false, { action, account });
      await f.run();
      assert.equal(f.response.statusCode, account === 'deleted' ? 401 : 403);
      assert.deepEqual(f.clerkUsers, ['user_owner_fixture']);
      assert.deepEqual(f.clerkSessions, []);
      assert.ok(!f.commands.some(command => command[0] === 'GET' && command[1] === 'teamforge:v2:channel:channel-fixture'));
      assert.equal(f.commands.filter(command => command[0] === 'ZREM').length, 1);
    });
  }
  for (const session of ['revoked', 'wrong-subject', 'missing-binding', 'deleted', 'expired']) {
    test(`${action} rejects a cached gateway actor with a ${session} source session`, async t => {
      const f = fixture(t, {}, false, { action, session });
      await f.run();
      assert.equal(f.response.statusCode, 401);
      assert.deepEqual(f.clerkRequests, ['/v1/users/user_owner_fixture',
        ...(session === 'missing-binding' ? [] : ['/v1/sessions/sess_fixture'])]);
      assert.ok(!f.commands.some(command => command[0] === 'GET' && command[1] === 'teamforge:v2:channel:channel-fixture'));
      assert.equal(f.commands.filter(command => command[0] === 'ZREM').length, 1);
    });
  }
  test(`${action} admits an active matching source session using the refreshed identity`, async t => {
    const f = fixture(t, {}, false, { action });
    await f.run();
    assert.deepEqual(f.clerkRequests, ['/v1/users/user_owner_fixture', '/v1/sessions/sess_fixture']);
    if (action === 'runtime-skills') {
      // This fixture uses the actual Redis store, whose skills operation is
      // intentionally unavailable. Reaching it proves the auth gate admitted us.
      assert.equal(f.response.statusCode, 503);
      assert.equal(f.response.body.error, 'Shared skills require PostgreSQL storage.');
    } else {
      assert.equal(f.response.statusCode, 200);
      assert.equal(action === 'authorize' ? f.response.body.author : f.response.body.actor.name, 'Fixture Owner');
    }
    assert.equal(f.commands.filter(command => command[0] === 'ZREM').length, 1);
  });
}
