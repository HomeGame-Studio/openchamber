import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { attachmentSummary, getAttachment, modelContent, resolveAttachments, saveAttachment, validateUpload } from '../lib/attachments.mjs';
import { createAppJwt, githubInstallUrl, repoCloneAuth } from '../lib/github-app.mjs';

test('stores a small file only in its channel and adds its text to model context', async () => {
  const file = validateUpload({ name: 'notes.md', type: 'text/markdown', base64: Buffer.from('Ship the UI first.').toString('base64') });
  const saved = await saveAttachment('build-room', 'user_1', file);
  assert.deepEqual(saved, attachmentSummary(file));
  assert.equal((await getAttachment(file.id, 'general')), null);
  assert.equal((await resolveAttachments([file.id], 'build-room'))[0].name, 'notes.md');
  assert.match(modelContent('Use the notes', [file]), /Ship the UI first/);
  await assert.rejects(resolveAttachments([file.id], 'general'));
});

test('rejects oversized, empty, or repeated attachments', async () => {
  assert.throws(() => validateUpload({ name: 'empty.txt', type: 'text/plain', base64: '' }));
  assert.throws(() => validateUpload({ name: 'big.txt', type: 'text/plain', base64: Buffer.alloc(1024 * 1024 + 1).toString('base64') }));
  await assert.rejects(resolveAttachments(['att_123', 'att_123'], 'build-room'));
  await assert.rejects(resolveAttachments(['a', 'b', 'c', 'd'], 'build-room'));
});

test('passes images as image parts while keeping binary files out of chat context', () => {
  const image = validateUpload({ name: 'shot.png', type: 'image/png', base64: Buffer.from('fake-image').toString('base64') });
  const pdf = validateUpload({ name: 'brief.pdf', type: 'application/pdf', base64: Buffer.from('fake-pdf').toString('base64') });
  const result = modelContent('Review these', [image, pdf]);
  assert.equal(result[1].type, 'image_url');
  assert.match(result[0].text, /does not receive its contents/);
});

test('public repositories clone without credentials', async () => {
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ full_name: 'HomeGame-Studio/teamforge', private: false }), { status: 200 });
  try { assert.equal(await repoCloneAuth('HomeGame-Studio/teamforge'), null); }
  finally { globalThis.fetch = oldFetch; }
});

test('private repositories prompt for account authorization without requiring an App', async () => {
  const oldFetch = globalThis.fetch;
  const old = Object.fromEntries(['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG'].map((key) => [key, process.env[key]]));
  globalThis.fetch = async () => new Response('{}', { status: 404 });
  for (const key of Object.keys(old)) delete process.env[key];
  try {
    await assert.rejects(repoCloneAuth('HomeGame-Studio/private'), (error) => error.code === 'github_authorization_required' && !error.installUrl);
  } finally {
    globalThis.fetch = oldFetch;
    for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test('private repositories without an installation return the GitHub authorization URL', async () => {
  const oldFetch = globalThis.fetch;
  const old = Object.fromEntries(['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG'].map((key) => [key, process.env[key]]));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.GITHUB_APP_ID = '12345';
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
  process.env.GITHUB_APP_SLUG = 'teamforge-test';
  globalThis.fetch = async () => new Response('{}', { status: 404 });
  try {
    await assert.rejects(repoCloneAuth('HomeGame-Studio/private'), (error) => error.code === 'github_authorization_required' && error.installUrl === 'https://github.com/apps/teamforge-test/installations/new');
  } finally {
    globalThis.fetch = oldFetch;
    for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test('GitHub App signs a short-lived JWT and creates a read-only repo token', async () => {
  const oldFetch = globalThis.fetch;
  const old = Object.fromEntries(['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG'].map((key) => [key, process.env[key]]));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  process.env.GITHUB_APP_ID = '12345';
  process.env.GITHUB_APP_PRIVATE_KEY = privateKey.export({ type: 'pkcs8', format: 'pem' });
  process.env.GITHUB_APP_SLUG = 'teamforge-test';
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/orgs/HomeGame-Studio/installation')) return new Response(JSON.stringify({ id: 42, account: { login: 'HomeGame-Studio' } }));
    if (url.endsWith('/app/installations/42/access_tokens')) return new Response(JSON.stringify({ token: 'short-lived' }));
    if (options.headers.authorization) return new Response(JSON.stringify({ full_name: 'HomeGame-Studio/private', private: true }));
    return new Response('{}', { status: 404 });
  };
  try {
    assert.match(createAppJwt().split('.')[2], /^[A-Za-z0-9_-]+$/);
    assert.match(githubInstallUrl(), /teamforge-test/);
    assert.deepEqual(await repoCloneAuth('HomeGame-Studio/private'), { username: 'x-access-token', password: 'short-lived' });
    const tokenRequest = calls.find((call) => call.url.endsWith('/access_tokens'));
    assert.deepEqual(JSON.parse(tokenRequest.options.body), { repositories: ['private'], permissions: { contents: 'read' } });
  } finally {
    globalThis.fetch = oldFetch;
    for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

test('personal-only private access never falls back to an organization installation', async t => {
  const old = Object.fromEntries(['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_APP_SLUG'].map(key => [key, process.env[key]]));
  Object.assign(process.env, { GITHUB_APP_ID: 'fixture', GITHUB_APP_PRIVATE_KEY: 'fixture-unused', GITHUB_APP_SLUG: 'fixture' });
  t.after(() => { for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value; });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => { calls.push(url); return new Response('{}', { status: 404 }); });
  await assert.rejects(repoCloneAuth('HomeGame-Studio/private', 'admin-without-account', { personalOnly: true }), { code: 'github_authorization_required' });
  assert.deepEqual(calls, ['https://api.github.com/repos/HomeGame-Studio/private']);
});
