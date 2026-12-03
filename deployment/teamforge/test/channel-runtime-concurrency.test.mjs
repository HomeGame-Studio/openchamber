import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { Sandbox, APIError } from '@vercel/sandbox';
import { redisCollaborationStore } from '../lib/collaboration-store.mjs';
import { sealConnection } from '../lib/github-connection.mjs';

// Separate module instances model requests handled by different portal workers.
const first = (await import('../lib/channel-runtime.mjs?worker=first')).openChannelRuntime;
const second = (await import('../lib/channel-runtime.mjs?worker=second')).openChannelRuntime;
const portal = 'https://portal.example.test';
const build = { sha256: 'a'.repeat(64) };
const room = { id: 'alpha', name: 'Alpha', repo: '', context: 'Alpha context' };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(t) {
  const environment = { VERCEL_GIT_COMMIT_SHA: 'fixture-revision', AI_GATEWAY_API_KEY: 'fixture-gateway', GITHUB_CONNECTION_SECRET: Buffer.alloc(32, 7).toString('base64') };
  const saved = Object.fromEntries(Object.keys(environment).map(key => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => { for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const readFile = fs.readFile;
  const readMock = t.mock.method(fs, 'readFile', (path, ...args) => String(path).endsWith('/public/openchamber-build.json')
    ? Promise.resolve(JSON.stringify(build)) : readFile(path, ...args));
  syncBuiltinESMExports();
  t.after(() => { readMock.mock.restore(); syncBuiltinESMExports(); });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  t.mock.method(performance, 'now', () => Date.now());

  // Only the Redis transport is replaced; serialization, lock tokens, channel
  // lookup and runtime persistence all run through the production store.
  const records = new Map();
  const commands = [];
  const read = key => {
    if (records.get(key)?.expires <= Date.now()) records.delete(key);
    return records.get(key)?.value ?? null;
  };
  const command = async args => {
    commands.push(args);
    const [op, key, value] = args;
    if (state.redisFailure && op === 'SET' && args.includes('NX')) throw new Error('Fixture Redis unavailable');
    if (op === 'GET') return read(key);
    if (op === 'SET') {
      if (args.includes('NX') && read(key) !== null) return null;
      const ex = args.indexOf('EX');
      records.set(key, { value, expires: ex < 0 ? Infinity : Date.now() + args[ex + 1] * 1000 });
      return 'OK';
    }
    assert.equal(op, 'EVAL');
    assert.equal(args[2], 1);
    if (read(args[3]) !== args[4]) return 0;
    if (key.includes("redis.call('EXPIRE'")) { records.get(args[3]).expires = Date.now() + 600000; return 1; }
    assert.ok(key.includes("redis.call('DEL'"));
    return Number(records.delete(args[3]));
  };
  const stores = [redisCollaborationStore(command), redisCollaborationStore(command)];
  const created = [];
  const resumed = [];
  const stopped = [];
  const provisions = [];
  const sdkCommands = [];
  const entered = deferred();
  const release = deferred();
  const state = { hold: false, fail: false };
  const sandbox = name => ({
    name, cwd: '/vercel/sandbox',
    domain(port) { assert.equal(port, 1024); return `https://${name}.example.test`; },
    async extendTimeout() {},
    async update() { provisions.push(name); },
    async writeFiles() {},
    async createUser() {},
    async stop() { stopped.push(name); },
    asUser() { return this; },
    currentSession() { return this; },
    async runCommand(command) {
      sdkCommands.push(command);
      if (command?.signal && state.waitProbe) { entered.resolve(); await state.waitProbe; }
      if (command?.signal && state.probeFail) return { exitCode: 1 };
      if (state.hold) { state.hold = false; entered.resolve(); await release.promise; }
      if (state.fail) throw new Error('Fixture sandbox unavailable');
      return { exitCode: 0, stdout: async () => '{}' };
    },
  });
  t.mock.method(Sandbox, 'create', async options => { created.push(options.name); return sandbox(options.name); });
  t.mock.method(Sandbox, 'get', async options => { resumed.push(options.name); if (state.waitGet) { entered.resolve(); await state.waitGet; } return sandbox(options.name); });
  return {
    stores, commands, created, resumed, stopped, provisions, sdkCommands, entered, release, state,
    async seed(channel = room, ready = false) {
      await stores[0].write(`channel:${channel.id}`, channel);
      if (ready) await stores[0].write(`runtime:${channel.id}`, {
        name: `tf-room-${channel.id}`, status: 'ready', build: build.sha256, directory: '/vercel/sandbox',
        credential: sealConnection({ token: 'fixture-runtime' }, `runtime:${channel.id}`),
        origin: `https://tf-room-${channel.id}.example.test`,
      });
    },
    async tick(ms = 500) { t.mock.timers.tick(ms); await setImmediate(); },
  };
}

for (const ready of [false, true]) {
  test(`two concurrent ${ready ? 'warm' : 'cold'} opens wait and return the same channel runtime`, async t => {
    const f = fixture(t);
    await f.seed(room, ready);
    f.state.hold = true;
    const leader = first(f.stores[0], room, portal);
    await f.entered.promise;
    let waiterFinished = false;
    const waiter = second(f.stores[1], room, portal).finally(() => { waiterFinished = true; });
    const results = Promise.allSettled([leader, waiter]);
    await setImmediate();
    const finishedWhileLocked = waiterFinished;
    await f.tick(1);
    f.release.resolve();
    await leader;
    await f.tick();
    const outcomes = await results;
    assert.equal(finishedWhileLocked, false, 'second member must wait for the active channel operation');
    assert.deepEqual(outcomes.map(row => row.status), ['fulfilled', 'fulfilled']);
    assert.deepEqual(outcomes[0].value, outcomes[1].value);
    assert.equal(outcomes[0].value.name, 'tf-room-alpha');
    assert.equal(f.created.length, ready ? 0 : 1, 'concurrent opens must never create another sandbox');
    assert.equal((await f.stores[0].read('runtime:alpha')).status, 'ready');
    assert.equal(f.stopped.length, 0);
    assert.equal(f.provisions.length, 1, 'waiter must not repeat provisioning');
    assert.equal(await f.stores[0].read('lock:alpha'), null);
  });
}

test('a busy channel does not delay or return the runtime of a different channel', async t => {
  const f = fixture(t);
  const beta = { ...room, id: 'beta', name: 'Beta' };
  await f.seed(); await f.seed(beta);
  f.state.hold = true;
  const alpha = first(f.stores[0], room, portal);
  await f.entered.promise;
  const betaResult = await second(f.stores[1], beta, portal);
  f.release.resolve();
  const alphaResult = await alpha;
  assert.equal(alphaResult.name, 'tf-room-alpha');
  assert.equal(betaResult.name, 'tf-room-beta');
  assert.notEqual(alphaResult.origin, betaResult.origin);
  assert.deepEqual(f.created.sort(), ['tf-room-alpha', 'tf-room-beta']);
});

test('persistent contention ends with a bounded 409 and leaves the owner lock and runtime intact', async t => {
  const f = fixture(t);
  await f.seed(room, true);
  const token = await f.stores[0].lock(room.id);
  const original = await f.stores[0].read('runtime:alpha');
  const waiting = second(f.stores[1], room, portal);
  let finished = false;
  const outcome = Promise.allSettled([waiting]).then(result => { finished = true; return result; });
  await setImmediate();
  await f.tick(539999);
  assert.equal(finished, false, 'contention waits for the full budget');
  await f.tick(1);
  const [result] = await outcome;
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason.status, 409);
  assert.equal(result.reason.message, 'Another workspace operation is still running. Please retry shortly.');
  assert.equal(await f.stores[0].renew(room.id, token), true);
  assert.deepEqual(await f.stores[0].read('runtime:alpha'), original);
  assert.equal(f.created.length + f.resumed.length, 0);
  const attempts = f.commands.filter(args => args[0] === 'SET' && args.includes('NX')).length;
  await f.tick(600000);
  assert.equal(f.commands.filter(args => args[0] === 'SET' && args.includes('NX')).length, attempts, 'timed-out requests must not keep polling');
});

test('a waiter rereads the channel after another operation releases its lock', async t => {
  const f = fixture(t);
  await f.seed();
  const token = await f.stores[0].lock(room.id);
  const waiting = second(f.stores[1], room, portal);
  const outcome = Promise.allSettled([waiting]);
  await setImmediate();
  // The channel disappears while waiting. A stale caller snapshot cannot create it.
  await f.stores[0].write('channel:alpha', null);
  await f.stores[0].unlock(room.id, token);
  await f.tick();
  const [result] = await outcome;
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason.status, 404);
  assert.equal(f.created.length + f.resumed.length, 0);
  assert.equal(await f.stores[0].read('lock:alpha'), null);
});

test('startup failure makes the waiter retry; a new open can recover the same sandbox', async t => {
  const f = fixture(t);
  await f.seed();
  f.state.hold = true;
  const leader = first(f.stores[0], room, portal);
  const failed = assert.rejects(leader, /Fixture sandbox unavailable/);
  await f.entered.promise;
  const waiter = second(f.stores[1], room, portal);
  const outcome = Promise.allSettled([waiter]);
  await setImmediate();
  f.state.fail = true;
  f.release.resolve();
  await failed;
  assert.equal((await f.stores[0].read('runtime:alpha')).status, 'failed');
  f.state.fail = false;
  await f.tick();
  const [result] = await outcome;
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason.status, 409);
  assert.equal(f.resumed.length, 0);
  const recovered = await second(f.stores[1], room, portal);
  assert.equal(recovered.name, 'tf-room-alpha');
  assert.deepEqual(f.created, ['tf-room-alpha']);
  assert.deepEqual(f.resumed, ['tf-room-alpha']);
  assert.equal((await f.stores[0].read('runtime:alpha')).status, 'ready');
});

test('a storage error while waiting propagates without creating or releasing a runtime', async t => {
  const f = fixture(t);
  await f.seed();
  const token = await f.stores[0].lock(room.id);
  const waiting = second(f.stores[1], room, portal);
  const outcome = Promise.allSettled([waiting]);
  await setImmediate();
  f.state.redisFailure = true;
  await f.tick();
  const [result] = await outcome;
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason.message, 'Fixture Redis unavailable');
  assert.equal(await f.stores[0].renew(room.id, token), true);
  assert.equal(f.created.length + f.resumed.length, 0);
});

for (const elapsed of [180000, 300000]) test(`cold startup completing after ${elapsed / 1000}s is reused without provisioning twice`, async t => {
  const f = fixture(t);
  await f.seed();
  f.state.hold = true;
  const leader = first(f.stores[0], room, portal);
  await f.entered.promise;
  const waiter = second(f.stores[1], room, portal);
  const outcome = Promise.allSettled([waiter]);
  await setImmediate();
  await f.tick(elapsed);
  f.release.resolve();
  const expected = await leader;
  const before = f.sdkCommands.length;
  await f.tick();
  const [result] = await outcome;
  assert.equal(result.status, 'fulfilled');
  assert.deepEqual(result.value, expected);
  assert.equal(f.created.length, 1);
  assert.equal(f.provisions.length, 1);
  assert.equal(f.sdkCommands.length - before, 1, 'reuse performs only the health probe');
  const record = await f.stores[0].read('runtime:alpha');
  assert.match(record.provisionFingerprint, /^[a-f0-9]{64}$/);
  assert.ok(record.openCompletedAt >= 1000 + elapsed);
  assert.ok(!JSON.stringify(record).includes('fixture-gateway'));
});

for (const change of ['revision', 'model-key', 'connection-key', 'build', 'portal', 'repo', 'context', 'binding', 'missing-revision', 'pending-switch', 'stale']) {
  test(`contended reuse refuses ${change} without starting provisioning`, async t => {
    const f = fixture(t);
    await f.seed();
    await first(f.stores[0], room, portal);
    await f.tick(1);
    const token = await f.stores[0].lock(room.id);
    let targetPortal = portal;
    if (change === 'revision') process.env.VERCEL_GIT_COMMIT_SHA = 'other-revision';
    if (change === 'model-key') process.env.AI_GATEWAY_API_KEY = 'other-key';
    if (change === 'connection-key') process.env.GITHUB_CONNECTION_SECRET = Buffer.alloc(32, 8).toString('base64');
    if (change === 'missing-revision') delete process.env.VERCEL_GIT_COMMIT_SHA;
    if (change === 'build') { build.sha256 = 'b'.repeat(64); t.after(() => { build.sha256 = 'a'.repeat(64); }); }
    if (change === 'portal') targetPortal = 'https://other.example.test';
    if (['repo', 'context', 'binding'].includes(change)) await f.stores[0].write('channel:alpha', {
      ...room, [change === 'binding' ? 'githubUserId' : change]: 'changed',
    });
    const waiting = second(f.stores[1], room, targetPortal);
    const outcome = Promise.allSettled([waiting]);
    await setImmediate();
    await f.tick(1);
    const record = await f.stores[0].read('runtime:alpha');
    if (change !== 'stale') record.openCompletedAt = Date.now();
    if (change === 'pending-switch') record.repositorySwitch = { id: 'pending' };
    await f.stores[0].write('runtime:alpha', record);
    await f.stores[0].unlock(room.id, token);
    await f.tick();
    const [result] = await outcome;
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.status, 409);
    assert.equal(f.provisions.length, 1);
    assert.equal(f.resumed.length, 0);
    assert.equal(await f.stores[0].read('lock:alpha'), null);
  });
}

for (const failure of ['unhealthy', 'hung-get', 'hung-probe']) test(`reuse ${failure} fails within five seconds without a provisioning fallback`, async t => {
  const f = fixture(t);
  await f.seed();
  await first(f.stores[0], room, portal);
  const token = await f.stores[0].lock(room.id);
  const waiting = second(f.stores[1], room, portal);
  const outcome = Promise.allSettled([waiting]);
  await setImmediate();
  await f.tick(1);
  const record = await f.stores[0].read('runtime:alpha');
  record.openCompletedAt = Date.now();
  await f.stores[0].write('runtime:alpha', record);
  if (failure === 'unhealthy') f.state.probeFail = true;
  else if (failure === 'hung-get') f.state.waitGet = f.release.promise;
  else f.state.waitProbe = f.release.promise;
  await f.stores[0].unlock(room.id, token);
  await f.tick();
  if (failure !== 'unhealthy') {
    await f.entered.promise;
    await f.tick(5000);
  }
  const [result] = await outcome;
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason.status, 409);
  const commands = f.sdkCommands.length;
  f.release.resolve();
  await setImmediate();
  assert.equal(f.sdkCommands.length, commands, 'late SDK completion cannot run a probe or mutate the runtime');
  assert.equal(f.provisions.length, 1);
  assert.equal(f.stopped.length, 0);
  assert.equal(await f.stores[0].read('lock:alpha'), null);
});

test('a failed intervening reopen invalidates the earlier completion before changing the runtime', async t => {
  const f = fixture(t);
  await f.seed();
  f.state.hold = true;
  const leader = first(f.stores[0], room, portal);
  await f.entered.promise;
  const waiting = second(f.stores[1], room, portal);
  const outcome = Promise.allSettled([waiting]);
  await setImmediate();
  await f.tick(1);
  f.release.resolve();
  await leader;
  f.state.fail = true;
  await assert.rejects(first(f.stores[0], room, portal), /Fixture sandbox unavailable/);
  f.state.fail = false;
  assert.equal((await f.stores[0].read('runtime:alpha')).provisionFingerprint, undefined);
  const resumed = f.resumed.length;
  await f.tick();
  const [result] = await outcome;
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason.status, 409);
  assert.equal(f.resumed.length, resumed);
});

for (const sessionState of ['missing', 'stopped']) test(`reuse cannot auto-resume a ${sessionState} SDK session`, async t => {
  const f = fixture(t);
  await f.seed();
  await first(f.stores[0], room, portal);
  const token = await f.stores[0].lock(room.id);
  const waiting = second(f.stores[1], room, portal);
  const outcome = Promise.allSettled([waiting]);
  await setImmediate();
  await f.tick(1);
  const record = await f.stores[0].read('runtime:alpha');
  record.openCompletedAt = Date.now();
  await f.stores[0].write('runtime:alpha', record);
  let resumeRequests = 0;
  let commandRequests = 0;
  // Run the installed SDK's Sandbox/Session logic, replacing only its transport.
  const current = new Sandbox({
    sandbox: { name: record.name }, routes: [],
    session: sessionState === 'missing' ? undefined : { id: 'fixture-session', status: 'stopped' },
    client: {
      async runCommand() {
        commandRequests++;
        throw new APIError(new Response(null, { status: 410 }), { message: 'Fixture session stopped' });
      },
      async getSandbox() { resumeRequests++; throw new Error('Fixture unexpected resume'); },
    },
  });
  t.mock.method(Sandbox, 'get', async options => {
    assert.equal(options.resume, false);
    return current;
  });
  await f.stores[0].unlock(room.id, token);
  await f.tick();
  const [result] = await outcome;
  assert.equal(result.status, 'rejected');
  assert.equal(result.reason.status, 409);
  assert.equal(resumeRequests, 0, 'a reuse probe must never ask the provider to resume compute');
  assert.equal(commandRequests, sessionState === 'missing' ? 0 : 1);
  await f.tick(5000);
  assert.equal(resumeRequests, 0);
  assert.equal(f.provisions.length, 1);
  assert.equal(await f.stores[0].read('lock:alpha'), null);
});
