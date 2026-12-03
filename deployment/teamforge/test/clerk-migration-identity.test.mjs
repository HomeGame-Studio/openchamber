import test from 'node:test';
import assert from 'node:assert/strict';
import { actorFor, runtimeActor } from '../lib/collaboration-actor.mjs';

function fixture(t, { mapped = true, banned = false, sessionUser = 'user_new', metadata = {} } = {}) {
  const env = { NODE_ENV: 'test', CLERK_SECRET_KEY: 'sk_test_fixture', CLERK_API_URL: 'https://api.clerk.com',
    TEAMFORGE_OWNER_USER_ID: 'user_old', TEAMFORGE_OWNER_EMAIL: '', TEAMFORGE_CLERK_LEGACY_INSTANCE_ID: 'ins_old' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const user = { object: 'user', id: 'user_new', external_id: 'user_old',
    private_metadata: mapped ? { teamforgeUserId: 'user_old', teamforgeSourceInstance: 'ins_old' } : {}, unsafe_metadata: metadata,
    banned, locked: false, first_name: 'Member', primary_email_address_id: 'email_member',
    email_addresses: [{ id: 'email_member', email_address: 'member@example.test', verification: { status: 'verified' }, linked_to: [] }],
    phone_numbers: [], external_accounts: [], web3_wallets: [], saml_accounts: [] };
  t.mock.method(globalThis, 'fetch', async url => {
    const target = new URL(url instanceof Request ? url.url : String(url));
    assert.equal(target.hostname, 'api.clerk.com');
    if (target.pathname === '/v1/users/user_new') return Response.json(user);
    if (target.pathname === '/v1/users/user_old') return Response.json({ errors: [{ code: 'resource_not_found', message: 'Not found' }] }, { status: 404 });
    if (target.pathname === '/v1/users/count') return Response.json({ total_count: 1 });
    if (target.pathname === '/v1/users') {
      assert.equal(target.searchParams.get('external_id'), 'user_old');
      return Response.json([user]);
    }
    assert.equal(target.pathname, '/v1/sessions/sess_new');
    return Response.json({ object: 'session', id: 'sess_new', status: 'active', user_id: sessionUser,
      expire_at: Date.now() + 60000, abandon_at: Date.now() + 60000 });
  });
}

test('a migrated sign-in retains its Teamforge identity and ownership', async t => {
  fixture(t);
  const actor = await actorFor('user_new');
  assert.equal(actor.id, 'user_old');
  assert.equal(actor.clerkUserId, 'user_new');
  assert.equal(actor.owner, true);
});

test('existing channel GitHub bindings resolve the migrated Clerk account', async t => {
  fixture(t);
  assert.equal((await actorFor('user_old')).clerkUserId, 'user_new');
  const actor = await runtimeActor({ id: 'user_old', sessionId: 'sess_new' });
  assert.equal(actor.id, 'user_old');
});

test('a migrated account cannot reuse another Clerk subject’s session', async t => {
  fixture(t, { sessionUser: 'user_old' });
  await assert.rejects(runtimeActor({ id: 'user_old', sessionId: 'sess_new' }), { status: 401 });
});

test('external IDs and user-editable metadata alone cannot claim an existing identity', async t => {
  fixture(t, { mapped: false, metadata: { teamforgeUserId: 'user_old' } });
  assert.equal((await actorFor('user_new')).id, 'user_new');
  await assert.rejects(actorFor('user_old'), { status: 401 });
});

test('a migrated banned account remains blocked when resolved through its old identity', async t => {
  fixture(t, { banned: true });
  await assert.rejects(actorFor('user_old'), { status: 403 });
});
