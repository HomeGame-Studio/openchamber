import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { digest } from '../lib/collaboration-types.mjs';

// Independent module instances share only the simulated external Redis service.
const first = (await import('../lib/runtime-identity.mjs?worker=first')).cachedRuntimeActor;
const second = (await import('../lib/runtime-identity.mjs?worker=second')).cachedRuntimeActor;
const identity = { id: 'user_fixture', sessionId: 'sess_fixture' };
const cacheKey = value => 'teamforge:v2:identity:' + digest((process.env.CLERK_PUBLISHABLE_KEY || '') + ':' + value.id + ':' + value.sessionId);

function fixture(t) {
  const environment = { NODE_ENV: 'test', CLERK_SECRET_KEY: 'sk_test_disposable_fixture', CLERK_API_URL: 'https://api.clerk.com',
    TEAMFORGE_OWNER_USER_ID: '', TEAMFORGE_OWNER_EMAIL: '', CLERK_PUBLISHABLE_KEY: '' };
  const saved = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => { for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  let clock = Date.now();
  const records = new Map();
  const commands = [];
  const clerkReads = [];
  const state = { banned: false };
  const read = key => {
    const record = records.get(key);
    if (record && record.expires <= clock) records.delete(key);
    return records.get(key)?.value ?? null;
  };
  const command = async args => {
    commands.push(args);
    const [op, key, value] = args;
    if (op === 'GET') return read(key);
    if (op === 'SET') {
      if (args.includes('NX') && read(key) !== null) return null;
      const px = args.indexOf('PX');
      assert.ok(px >= 0, 'cache entries and leases must expire');
      assert.ok(args[px + 1] > 0);
      records.set(key, { value, expires: clock + args[px + 1] });
      return 'OK';
    }
    assert.equal(op, 'EVAL'); assert.equal(args[2], 1);
    return read(args[3]) === args[4] ? Number(records.delete(args[3])) : 0;
  };
  t.mock.method(globalThis, 'fetch', async url => {
    const target = new URL(url instanceof Request ? url.url : String(url));
    assert.equal(target.hostname, 'api.clerk.com');
    clerkReads.push(target.pathname);
    if (target.pathname === '/v1/users/user_fixture') return Response.json({
      object: 'user', id: identity.id, first_name: 'Fresh', last_name: 'Member', banned: state.banned, locked: false,
      primary_email_address_id: 'email-fixture',
      email_addresses: [{ id: 'email-fixture', email_address: 'member@example.test', verification: { status: 'verified' }, linked_to: [] }],
      phone_numbers: [], web3_wallets: [], external_accounts: [], saml_accounts: [],
    });
    assert.match(target.pathname, /^\/v1\/sessions\/sess_(fixture|other)$/);
    return Response.json({ object: 'session', id: target.pathname.split('/').at(-1), status: 'active',
      user_id: target.pathname.endsWith('/sess_fixture') ? identity.id : 'different-user',
      expire_at: Date.now() + 3600000, abandon_at: Date.now() + 3600000 });
  });
  const options = { command, now: () => clock, wait: () => setImmediate() };
  return { records, commands, clerkReads, state, options, command, now: () => clock, advance: ms => { clock += ms; } };
}

test('concurrent workers share one account/session verification through Redis', async t => {
  const f = fixture(t);
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? first : second)(identity, f.options)));
  for (const actor of results) { assert.equal(actor.id, identity.id); assert.equal(actor.sessionId, identity.sessionId); }
  assert.deepEqual(f.clerkReads, ['/v1/users/user_fixture', '/v1/sessions/sess_fixture']);
  assert.equal(f.commands.filter(args => args[0] === 'SET' && args[1] === cacheKey(identity)).length, 1);
});

test('an expired shared identity cannot keep a newly banned account authorized', async t => {
  const f = fixture(t);
  await first(identity, f.options);
  f.state.banned = true;
  f.advance(10001);
  await assert.rejects(second(identity, f.options), { status: 403 });
  assert.deepEqual(f.clerkReads, ['/v1/users/user_fixture', '/v1/sessions/sess_fixture', '/v1/users/user_fixture']);
  assert.equal(f.records.has(cacheKey(identity)), false);
});

test('a different source session cannot reuse the same user positive cache', async t => {
  const f = fixture(t);
  await first(identity, f.options);
  await assert.rejects(second({ ...identity, sessionId: 'sess_other' }, f.options), { status: 401 });
  assert.equal(f.records.has(cacheKey({ ...identity, sessionId: 'sess_other' })), false);
  assert.equal(f.clerkReads.at(-1), '/v1/sessions/sess_other');
  assert.equal((await second(identity, f.options)).sessionId, 'sess_fixture');
  assert.equal(f.clerkReads.length, 4);
});

test('changing Clerk instances invalidates a still-fresh runtime identity cache', async t => {
  const f = fixture(t);
  await first(identity, f.options);
  process.env.CLERK_PUBLISHABLE_KEY = 'pk_test_new_instance';
  f.state.banned = true;
  await assert.rejects(second(identity, f.options), { status: 403 });
  assert.equal(f.clerkReads.at(-1), '/v1/users/user_fixture');
});

test('cached records with a mismatched subject or session are verified again', async t => {
  const f = fixture(t);
  await first(identity, f.options);
  for (const mismatch of [{ id: 'different-user' }, { sessionId: 'sess_other' }]) {
    const record = f.records.get(cacheKey(identity));
    const saved = JSON.parse(record.value);
    record.value = JSON.stringify({ ...saved, actor: { ...saved.actor, ...mismatch } });
    const actor = await second(identity, f.options);
    assert.equal(actor.id, identity.id); assert.equal(actor.sessionId, identity.sessionId);
  }
  assert.equal(f.clerkReads.length, 6);
});

test('failed verification releases its lease and caches neither success nor failure', async t => {
  const f = fixture(t); f.state.banned = true;
  await assert.rejects(first(identity, f.options), { status: 403 });
  assert.equal(f.records.size, 0);
  assert.equal(f.commands.filter(args => args[0] === 'SET' && args[1] === cacheKey(identity)).length, 0);
  f.state.banned = false;
  assert.equal((await second(identity, f.options)).name, 'Fresh Member');
  assert.deepEqual(f.clerkReads, ['/v1/users/user_fixture', '/v1/users/user_fixture', '/v1/sessions/sess_fixture']);
});

test('Redis read latency cannot extend the absolute identity validity window', async t => {
  const f = fixture(t);
  await first(identity, f.options); f.state.banned = true;
  let delayed = false;
  const command = async args => {
    const value = await f.command(args);
    if (!delayed && args[0] === 'GET' && args[1] === cacheKey(identity)) { delayed = true; f.advance(10001); }
    return value;
  };
  await assert.rejects(second(identity, { ...f.options, command }), { status: 403 });
  assert.equal(f.clerkReads.at(-1), '/v1/users/user_fixture');
});

test('a delayed lease winner reuses a cache populated since its first read', async t => {
  const f = fixture(t);
  let reached, release;
  const attempted = new Promise(resolve => { reached = resolve; });
  const resume = new Promise(resolve => { release = resolve; });
  let delayed = false;
  const command = async args => {
    if (!delayed && args[0] === 'SET' && args.includes('NX')) {
      delayed = true; reached(); await resume;
    }
    return f.command(args);
  };
  const waiter = second(identity, { ...f.options, command });
  await attempted;
  try { await first(identity, f.options); } finally { release(); }
  await waiter;
  assert.deepEqual(f.clerkReads, ['/v1/users/user_fixture', '/v1/sessions/sess_fixture']);
});

test('lease contention has an elapsed-time budget including Redis latency', async t => {
  const f = fixture(t); const started = f.now();
  const command = async args => {
    f.advance(1000);
    assert.ok(args[0] === 'GET' || args[0] === 'SET');
    return null; // Another worker holds the lease and has not filled the cache.
  };
  await assert.rejects(first(identity, { ...f.options, command, wait: async ms => { f.advance(ms); } }), { status: 503 });
  // Allow one in-flight GET/SET pair beyond the six-second polling deadline.
  assert.ok(f.now() - started <= 8100, `contention waited ${f.now() - started}ms`);
  assert.deepEqual(f.clerkReads, []);
});
