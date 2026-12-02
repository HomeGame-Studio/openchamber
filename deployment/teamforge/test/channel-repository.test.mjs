import test from 'node:test';
import assert from 'node:assert/strict';
import { setChannelRepository, finishRepositorySwitch, boundPublishInput, recoveredRepository } from '../lib/channel-repository.mjs';

test('recovery accepts the same normalized request and rejects different repository or context', () => {
  const channel = { name: 'room', repo: 'HomeGame-Studio/b', context: 'Build B' };
  assert.equal(recoveredRepository(channel, { repo: 'https://github.com/HomeGame-Studio/b.git', context: ' Build B ' }), channel);
  for (const input of [
    { repo: 'HomeGame-Studio/c', context: 'Build B' },
    { repo: 'HomeGame-Studio/b', context: 'New instructions' },
  ]) assert.throws(() => recoveredRepository(channel, input), error => error.status === 409);
});

function fixture() {
  let channel = { id: 'room', name: 'room', repo: 'HomeGame-Studio/a', context: 'A', githubUserId: 'owner' };
  let runtime = { name: 'vm', directory: '/vercel/sandbox', quietRepositoryMove: true };
  const events = []; const locations = new Map([['chat', '/vercel/sandbox'], ['child', '/vercel/sandbox']]);
  let held = false; let renew = true; let failNative = false; let ambiguous = false;
  const store = {
    async requireAdmin(actor) { if (!actor.owner) throw Object.assign(Error('Only admins'), {status:403}); },
    async channel() { return structuredClone(channel); }, async read() { return structuredClone(runtime); },
    async write(key, value) { runtime = structuredClone(value); },
    async lock() { if (held) return null; held = true; return 'lease'; }, async renew() { return renew; }, async unlock() { held = false; },
    async setRepository(actor, id, input, expected, next, operation) {
      assert.equal(channel.repo, expected);
      if (operation) assert.equal(runtime.repositorySwitch.id, operation);
      channel = { ...channel, repo: input.repo, context: input.context, githubUserId: actor.id };
      if (next) runtime = structuredClone(next);
      if (ambiguous) { ambiguous = false; throw Error('Lost commit response'); }
      return structuredClone(channel);
    },
  };
  const dependencies = {
    async actorFor(id) { return { id, owner: id === 'owner' }; },
    async authorize(repo) { events.push(['authorize', repo]); return { password: 'not-exposed' }; },
    async getSandbox() { return { async extendTimeout() {} }; },
    async checkout(sandbox, repo, auth, options) { events.push(['checkout', repo, options.directory]); return options.directory || '/home/builder/teamforge-repositories/' + repo.split('/')[1]; },
    async native(sandbox, input) {
      events.push(['native', input.action]);
      if (input.action === 'inspect') return { sessions: [...locations.keys()].map(id => ({ id })) };
      if (input.action === 'move') {
        locations.set('chat', input.directory);
        if (failNative) throw Error('Interrupted after first move');
        locations.set('child', input.directory);
      }
      return {};
    },
  };
  return { store, dependencies, events, locations, channel: () => channel, runtime: () => runtime, setRuntime: value => { runtime = value; }, busy: () => { held = true; }, loseLease: () => { renew = false; }, interrupt: () => { failNative = true; }, resume: () => { failNative = false; }, ambiguous: () => { ambiguous = true; } };
}
const owner = { id: 'owner', owner: true };
const input = { repo: 'HomeGame-Studio/b', expectedRepo: 'HomeGame-Studio/a', context: 'B' };

test('A to B to A keeps the same runtime and conversations and validates saved checkouts', async () => {
  const f = fixture();
  await setChannelRepository(f.store, owner, 'room', input, f.dependencies);
  assert.equal(f.channel().repo, input.repo); assert.equal(f.runtime().name, 'vm');
  assert.equal(f.runtime().repositorySwitch, undefined);
  await setChannelRepository(f.store, owner, 'room', { repo: 'HomeGame-Studio/a', expectedRepo: input.repo, context: 'A' }, f.dependencies);
  assert.equal(f.runtime().directory, '/vercel/sandbox');
  assert.deepEqual([...f.locations.values()], ['/vercel/sandbox', '/vercel/sandbox']);
  assert.ok(f.events.some(e => e[0] === 'checkout' && e[2] === '/vercel/sandbox'));
  assert.equal(f.events.filter(e => e[0] === 'authorize').length, 2);
});

test('interrupted moves leave a durable marker and retry completes the same operation', async () => {
  const f = fixture(); f.interrupt();
  await assert.rejects(setChannelRepository(f.store, owner, 'room', input, f.dependencies));
  const marker = f.runtime().repositorySwitch.id;
  assert.equal(f.channel().repo, input.expectedRepo);
  f.resume();
  await setChannelRepository(f.store, owner, 'room', input, f.dependencies);
  assert.ok(marker); assert.equal(f.runtime().repositorySwitch, undefined);
  assert.equal(f.channel().repo, input.repo);
});

test('an ambiguous commit response is reread rather than reverting a successful switch', async () => {
  const f = fixture(); f.ambiguous();
  const saved = await setChannelRepository(f.store, owner, 'room', input, f.dependencies);
  assert.equal(saved.repo, input.repo); assert.equal(f.runtime().repositorySwitch, undefined);
});

test('unauthorized, stale, busy and lost-lease requests do not change the binding', async () => {
  for (const failure of ['member', 'stale', 'busy', 'lease']) {
    const f = fixture(); if (failure === 'busy') f.busy(); if (failure === 'lease') f.loseLease();
    await assert.rejects(setChannelRepository(f.store, failure === 'member' ? { id: 'member' } : owner, 'room', failure === 'stale' ? { ...input, expectedRepo: 'old' } : input, f.dependencies));
    assert.equal(f.channel().repo, input.expectedRepo); assert.equal(f.runtime().repositorySwitch, undefined);
  }
});

test('failed private authorization preserves the channel without touching its workspace', async () => {
  const f = fixture(); f.dependencies.authorize = async () => { throw Object.assign(Error('Connect GitHub'), { code: 'github_authorization_required' }); };
  await assert.rejects(setChannelRepository(f.store, owner, 'room', input, f.dependencies), { code: 'github_authorization_required' });
  assert.equal(f.channel().repo, input.expectedRepo); assert.equal(f.events.length, 0);
});

test('a channel without a running workspace can bind a repository directly', async () => {
  const f = fixture(); f.setRuntime(null);
  assert.equal((await setChannelRepository(f.store, owner, 'room', input, f.dependencies)).repo, input.repo);
  assert.deepEqual(f.events, [['authorize', input.repo]]);
});

test('publishing from an earlier checkout is rejected even when repositories share ancestry', () => {
  assert.throws(() => boundPublishInput({ repo: 'HomeGame-Studio/b' }, { repository: 'HomeGame-Studio/a', baseSha: '1'.repeat(40) }), { status: 409 });
  assert.throws(() => boundPublishInput({ repo: 'HomeGame-Studio/b' }, { baseSha: '1'.repeat(40) }), { status: 409 });
  assert.deepEqual(boundPublishInput({ repo: 'HomeGame-Studio/b' }, { repository: 'HomeGame-Studio/b', branch: 'teamforge/change' }), { branch: 'teamforge/change' });
});


test('recovery rechecks the initiating admin before moving files or committing', async () => {
  const f = fixture(); f.interrupt();
  await assert.rejects(setChannelRepository(f.store, owner, 'room', input, f.dependencies));
  f.resume(); const previousEvents = f.events.length;
  await assert.rejects(finishRepositorySwitch(f.store, f.channel(), f.runtime(), {}, { async check() {} }, f.dependencies.native, {}, async id => ({ id, owner: false })), { status: 403 });
  assert.equal(f.events.length, previousEvents);
  assert.ok(f.runtime().repositorySwitch);
  assert.equal(f.channel().repo, input.expectedRepo);
  await setChannelRepository(f.store, owner, 'room', input, f.dependencies);
  assert.equal(f.channel().repo, input.repo);
});
