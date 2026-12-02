import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { sealConnection, openConnection, saveGithubConnection, deleteGithubConnection, getGithubConnection, revokeGithubConnection } from '../lib/github-connection.mjs';
import { repoCloneAuth } from '../lib/github-app.mjs';

test('saved GitHub credentials are encrypted and bound to the authenticated user', () => {
  process.env.GITHUB_CONNECTION_SECRET = randomBytes(32).toString('base64');
  const encrypted = sealConnection({ token: 'test-secret', login: 'alice' }, 'user_a');
  assert.ok(!encrypted.includes('test-secret'));
  assert.equal(openConnection(encrypted, 'user_a').token, 'test-secret');
  assert.throws(() => openConnection(encrypted, 'user_b'));
  assert.throws(() => openConnection(encrypted.slice(0, -4) + 'AAAA', 'user_a'));
});

test('disconnect revokes only the stored credential and retains it if GitHub refuses', async () => {
  process.env.GITHUB_CONNECTION_SECRET = randomBytes(32).toString('base64');
  await saveGithubConnection('rotation-owner', { token: 'disposable-test-token', login: 'alice' });
  const oldFetch = globalThis.fetch;
  let status = 500;
  globalThis.fetch = async (url, options) => {
    assert.equal(url, 'https://api.github.com/credentials/revoke');
    assert.equal(options.headers.authorization, undefined);
    assert.deepEqual(JSON.parse(options.body), { credentials: ['disposable-test-token'] });
    return new Response('', { status });
  };
  try {
    await assert.rejects(revokeGithubConnection('rotation-owner'));
    assert.ok(await getGithubConnection('rotation-owner'));
    status = 202;
    await revokeGithubConnection('rotation-owner');
    assert.equal(await getGithubConnection('rotation-owner'), null);
  } finally { globalThis.fetch = oldFetch; }
});

test('private repo lookup uses the binding owner connection, and disconnect removes access', async () => {
  process.env.GITHUB_CONNECTION_SECRET = randomBytes(32).toString('base64');
  const oldFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    calls.push(options.headers.authorization);
    if (options.headers.authorization === 'Bearer user-secret') return new Response(JSON.stringify({ full_name: 'HomeGame-Studio/private', private: true }));
    return new Response('{}', { status: 404 });
  };
  try {
    await saveGithubConnection('owner', { token: 'user-secret', login: 'alice' });
    assert.deepEqual(await repoCloneAuth('HomeGame-Studio/private', 'owner'), { username: 'x-access-token', password: 'user-secret' });
    await assert.rejects(repoCloneAuth('HomeGame-Studio/private', 'other'), { code: 'github_authorization_required' });
    await deleteGithubConnection('owner');
    await assert.rejects(repoCloneAuth('HomeGame-Studio/private', 'owner'), { code: 'github_authorization_required' });
  } finally { globalThis.fetch = oldFetch; }
});

test('revocation cannot delete a replacement connection saved while GitHub responds', async () => {
  process.env.GITHUB_CONNECTION_SECRET = randomBytes(32).toString('base64');
  await saveGithubConnection('reconnecting-owner', { token: 'old-test-token' });
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    await saveGithubConnection('reconnecting-owner', { token: 'replacement-test-token' });
    return new Response('', { status: 202 });
  };
  try {
    await revokeGithubConnection('reconnecting-owner');
    assert.equal((await getGithubConnection('reconnecting-owner')).token, 'replacement-test-token');
  } finally { globalThis.fetch = oldFetch; }
});
