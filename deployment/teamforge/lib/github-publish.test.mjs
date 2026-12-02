import test from 'node:test';
import assert from 'node:assert/strict';
import { publishGithub } from './github-publish.mjs';

const channel = { repo: 'HomeGame-Studio/connected', githubUserId: 'channel-owner' };
const token = 'gho_FAKE_publish_boundary_fixture';
const baseSha = 'a'.repeat(40);
const treeSha = 'b'.repeat(40);
const blobSha = 'c'.repeat(40);
const commitSha = 'd'.repeat(40);
const encode = content => Buffer.from(content).toString('base64');
const input = () => ({ action: 'push', branch: 'teamforge/example', baseSha, message: 'Publish changes', files: [{ path: 'src/app.js', content: encode('export const ready = true;'), mode: '100644' }] });
const status = expected => error => error.status === expected && !JSON.stringify(error).includes(token) && !error.message.includes(token);

function github(options = {}) {
  const calls = [];
  const identities = [];
  let head = options.existing ? baseSha : null;
  const branch = 'teamforge/example';
  const pull = (number = 17) => ({
    number, draft: true, state: 'open',
    head: { ref: branch, repo: { full_name: channel.repo } },
    base: { ref: options.defaultBranch ?? 'main', repo: { full_name: channel.repo } },
    html_url: `https://evil.test/${token}`, extra: { token },
  });
  const response = (data, code = 200) => Response.json(data, { status: code });
  const fetchImpl = async (url, request) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.github.com');
    assert.ok(parsed.pathname.startsWith(`/repos/${channel.repo}`));
    assert.equal(request.redirect, 'error');
    assert.equal(request.headers.authorization, `Bearer ${token}`);
    assert.ok(request.signal instanceof AbortSignal);
    const path = decodeURIComponent(parsed.pathname.slice(`/repos/${channel.repo}`.length));
    const body = request.body ? JSON.parse(request.body) : undefined;
    calls.push({ path, method: request.method, body, query: Object.fromEntries(parsed.searchParams) });
    if (options.throwFetch) throw new Error(`provider leaked ${token}`);
    if (options.failPath === path) return response({ message: `provider leaked ${token}`, token }, options.failStatus ?? 403);
    if (path === '') return response({ full_name: options.repo ?? channel.repo, default_branch: options.defaultBranch ?? 'main', permissions: { push: options.push ?? true } });
    if (path === `/branches/${branch}`) return head ? response({ name: branch, protected: options.protected ?? false, commit: { sha: head } }) : response({}, 404);
    if (path === `/branches/${options.defaultBranch ?? 'main'}`) return response({ name: options.defaultBranch ?? 'main', protected: true, commit: { sha: options.defaultSha ?? baseSha } });
    if (path.startsWith('/compare/')) return response({
      status: options.compareStatus ?? 'ahead',
      base_commit: { sha: options.compareBase ?? baseSha },
      merge_base_commit: { sha: options.mergeBase ?? baseSha },
    });
    if (path === `/git/commits/${baseSha}`) return response({ sha: baseSha, tree: { sha: treeSha } });
    if (path === '/git/blobs') return response({ sha: blobSha, token }, 201);
    if (path === '/git/trees') return response({ sha: treeSha, token }, 201);
    if (path === '/git/commits') return response({ sha: commitSha, token }, 201);
    if (path === '/git/refs' || path === `/git/refs/heads/${branch}`) {
      if (options.refRace) return response({ message: token }, 422);
      if (path === '/git/refs') { assert.equal(head, null); assert.equal(body.ref, `refs/heads/${branch}`); }
      else { assert.equal(body.force, false); assert.equal(head, baseSha); }
      head = body.sha;
      return response({ ref: `refs/heads/${branch}`, object: { type: 'commit', sha: head }, token });
    }
    if (path === '/pulls' && request.method === 'GET') {
      assert.equal(parsed.searchParams.get('head'), `HomeGame-Studio:${branch}`);
      assert.equal(parsed.searchParams.get('base'), options.defaultBranch ?? 'main');
      return response(options.pull ? [{ ...pull(), ...options.pull }] : []);
    }
    if (path === '/pulls' && request.method === 'POST') {
      assert.equal(body.draft, true);
      assert.equal(body.base, options.defaultBranch ?? 'main');
      return response(pull(), 201);
    }
    if (path === '/pulls/17' && request.method === 'PATCH') return response(pull());
    assert.fail(`Unexpected GitHub route: ${request.method} ${path}`);
  };
  return {
    calls, identities,
    options: { fetchImpl, getConnection: async id => { identities.push(id); return { token }; } },
    head: () => head,
  };
}
const writes = fixture => fixture.calls.filter(call => call.method !== 'GET');

test('creates only a bound teamforge branch from the default HEAD with regular blobs, modes and deletions', async () => {
  const fixture = github();
  const value = input();
  value.files.push({ path: 'bin/run.sh', content: encode('#!/bin/sh\necho ready'), mode: '100755' }, { path: 'obsolete.txt', delete: true, mode: '100644' });
  const result = await publishGithub(channel, value, fixture.options);
  assert.deepEqual(result, { branch: value.branch, commit: commitSha });
  assert.deepEqual(fixture.identities, ['channel-owner']);
  assert.equal(fixture.head(), commitSha);
  assert.deepEqual(fixture.calls.find(call => call.path === '/git/trees').body, {
    base_tree: treeSha, tree: [
      { path: 'src/app.js', mode: '100644', type: 'blob', sha: blobSha },
      { path: 'bin/run.sh', mode: '100755', type: 'blob', sha: blobSha },
      { path: 'obsolete.txt', mode: '100644', type: 'blob', sha: null },
    ],
  });
  assert.deepEqual(fixture.calls.find(call => call.path === '/git/commits').body, { message: value.message, tree: treeSha, parents: [baseSha] });
  assert.ok(!JSON.stringify(result).includes(token));
  assert.ok(!fixture.calls.some(call => call.method === 'DELETE'));
});

test('existing branches require matching HEAD and update only by fast-forward', async () => {
  const fixture = github({ existing: true });
  await publishGithub(channel, input(), fixture.options);
  assert.deepEqual(fixture.calls.find(call => call.path.startsWith('/git/refs/')).body, { sha: commitSha, force: false });
  for (const setup of [{ existing: true }, { defaultSha: commitSha }]) {
    const mismatch = github(setup);
    await assert.rejects(publishGithub(channel, { ...input(), baseSha: treeSha }, mismatch.options), status(409));
    assert.deepEqual(writes(mismatch), []);
  }
});

test('a new branch can start at an older clone base proven to be an ancestor of default HEAD', async () => {
  for (const compareStatus of ['ahead', 'identical']) {
    const fixture = github({ defaultSha: commitSha, compareStatus });
    const result = await publishGithub(channel, input(), fixture.options);
    assert.equal(result.commit, commitSha);
    const comparison = fixture.calls.find(call => call.path.startsWith('/compare/'));
    assert.equal(comparison.path, `/compare/${baseSha}...${commitSha}`);
    assert.equal(comparison.method, 'GET');
    assert.deepEqual(fixture.calls.find(call => call.path === '/git/commits').body.parents, [baseSha]);
    assert.ok(fixture.calls.indexOf(comparison) < fixture.calls.findIndex(call => call.method !== 'GET'));
    assert.ok(!writes(fixture).some(call => call.path.includes('heads/main')));
  }
});

test('new branch ancestry must match both base SHA and merge base and may not diverge', async () => {
  for (const setup of [
    { compareStatus: 'diverged' }, { compareStatus: 'behind' },
    { compareBase: treeSha }, { mergeBase: treeSha },
    { failPath: `/compare/${baseSha}...${commitSha}`, failStatus: 404 },
  ]) {
    const fixture = github({ defaultSha: commitSha, ...setup });
    await assert.rejects(publishGithub(channel, input(), fixture.options), status(409));
    assert.deepEqual(writes(fixture), []);
  }
  const existing = github({ existing: true });
  await assert.rejects(publishGithub(channel, { ...input(), baseSha: treeSha }, existing.options), status(409));
  assert.ok(!existing.calls.some(call => call.path.startsWith('/compare/')));
  assert.deepEqual(writes(existing), []);
});

test('a concurrent ref change rejects the push without force or a PR', async () => {
  for (const existing of [false, true]) {
    const fixture = github({ existing, refRace: true });
    await assert.rejects(publishGithub(channel, { ...input(), action: 'pr', title: 'Draft' }, fixture.options), status(409));
    assert.equal(fixture.head(), existing ? baseSha : null);
    assert.ok(!writes(fixture).some(call => call.path === '/pulls'));
    assert.ok(!writes(fixture).some(call => call.body?.force === true));
  }
});

test('publishes and creates a draft PR against the repository default with a constructed safe URL', async () => {
  const fixture = github({ defaultBranch: 'release/current' });
  const result = await publishGithub(channel, { ...input(), action: 'pr', title: 'Review changes', body: 'Tests passed.' }, fixture.options);
  assert.deepEqual(result, { branch: 'teamforge/example', commit: commitSha, prUrl: `https://github.com/${channel.repo}/pull/17` });
  const posted = fixture.calls.find(call => call.path === '/pulls' && call.method === 'POST');
  assert.deepEqual(posted.body, { title: 'Review changes', body: 'Tests passed.', head: 'teamforge/example', base: 'release/current', draft: true });
  assert.ok(fixture.calls.indexOf(posted) > fixture.calls.findIndex(call => call.path === '/git/refs'));
});

test('empty-file PR retry updates the existing draft without creating an empty commit', async () => {
  const fixture = github({ existing: true, pull: {} });
  const result = await publishGithub(channel, { action: 'pr', branch: 'teamforge/example', baseSha, title: 'Updated draft', body: 'New description', files: [] }, fixture.options);
  assert.equal(result.commit, baseSha);
  assert.deepEqual(writes(fixture), [{ path: '/pulls/17', method: 'PATCH', body: { title: 'Updated draft', body: 'New description' }, query: {} }]);
  const absent = github();
  await assert.rejects(publishGithub(channel, { action: 'pr', branch: 'teamforge/example', baseSha, title: 'No branch' }, absent.options), status(409));
  assert.deepEqual(writes(absent), []);
});

test('default, protected and non-draft PR targets are refused before writes', async () => {
  for (const [setup, expected] of [[{ defaultBranch: 'teamforge/example' }, 403], [{ existing: true, protected: true }, 403], [{ existing: true, pull: { draft: false } }, 409]]) {
    const fixture = github(setup);
    await assert.rejects(publishGithub(channel, { ...input(), action: 'pr', title: 'Draft' }, fixture.options), status(expected));
    assert.deepEqual(writes(fixture), []);
  }
});

test('missing, read-only and inaccessible connections request reconnect without App escalation', async () => {
  const fixture = github();
  for (const connection of [null, {}, { token: '' }]) {
    await assert.rejects(publishGithub(channel, input(), { ...fixture.options, getConnection: async () => connection }), error => status(403)(error) && error.code === 'github_publish_permissions');
  }
  assert.deepEqual(fixture.calls, []);
  for (const setup of [{ push: false }, { failPath: '', failStatus: 401 }, { failPath: '/git/blobs', failStatus: 403 }]) {
    const denied = github(setup);
    await assert.rejects(publishGithub(channel, input(), denied.options), error => status(403)(error) && /Reconnect GitHub/.test(error.message));
    assert.ok(!denied.calls.some(call => call.path.startsWith('/git/refs')));
  }
});

test('input cannot override the repo, credential owner, URL, force flag or branch namespace', async () => {
  const fixture = github();
  for (const override of [
    { repo: 'Other/private' }, { githubUserId: 'other-user' }, { url: 'https://evil.test' }, { force: true },
    { action: 'delete' }, { draft: false }, { branch: 'main' }, { branch: 'refs/heads/teamforge/x' },
    { branch: 'teamforge/../main' }, { branch: 'teamforge/a..b' }, { branch: 'teamforge/a.lock' },
    { branch: 'teamforge/a?url=evil' }, { branch: 'teamforge/a\n' }, { baseSha: 'main' },
  ]) await assert.rejects(publishGithub(channel, { ...input(), ...override }, fixture.options), status(400));
  for (const repo of ['Other/connected', 'HomeGame-Studio/..', 'https://evil.test/HomeGame-Studio/connected']) {
    await assert.rejects(publishGithub({ ...channel, repo }, input(), fixture.options), status(403));
  }
  assert.deepEqual(fixture.calls, []);
  assert.deepEqual(fixture.identities, []);
  const mismatch = github({ repo: 'HomeGame-Studio/other' });
  await assert.rejects(publishGithub(channel, input(), mismatch.options), status(403));
  assert.deepEqual(writes(mismatch), []);
});

test('paths, metadata, secret files, symlinks, submodules, base64 and duplicate paths fail before credentials load', async () => {
  const fixture = github();
  for (const path of ['/etc/passwd', '../outside', 'src/../secret', 'src//app', 'src/./app', 'C:/config', 'src\\app', 'bad\0path', '.git/config', 'x/.GiT/config', '.git./config', '.env', 'x/.env.production', '.git-credentials', '.ssh/id_ed25519', '.aws/credentials', '.npmrc', 'x/token.pem', 'service-account.json']) {
    await assert.rejects(publishGithub(channel, { ...input(), files: [{ path, content: encode('test') }] }, fixture.options), status(400));
  }
  for (const files of [
    [{ path: 'link', content: encode('../secret'), mode: '120000' }],
    [{ path: 'module', content: '', mode: '160000' }],
    [{ path: 'file', content: 'aGVsbG8' }], [{ path: 'file', content: '!!!!' }],
    [{ path: 'file', content: 'aB==' }], [{ path: 'file', content: '', delete: true }],
    [{ path: 'file', content: '' }, { path: 'file', delete: true }],
    [{ path: 'src', content: '' }, { path: 'src/file', content: '' }],
  ]) await assert.rejects(publishGithub(channel, { ...input(), files }, fixture.options), status(400));
  assert.deepEqual(fixture.identities, []);
});

test('100 files and 1 MiB decoded are accepted; larger aggregate requests are refused', async () => {
  const fixture = github();
  const files = Array.from({ length: 100 }, (_, index) => ({ path: `src/${index}.txt`, content: index ? '' : Buffer.alloc(1024 * 1024).toString('base64') }));
  await publishGithub(channel, { ...input(), files }, fixture.options);
  assert.equal(fixture.calls.filter(call => call.path === '/git/blobs').length, 100);
  const excess = github();
  await assert.rejects(publishGithub(channel, { ...input(), files: [...files, { path: 'extra', content: '' }] }, excess.options), status(400));
  await assert.rejects(publishGithub(channel, { ...input(), files: [{ path: 'a', content: Buffer.alloc(600000).toString('base64') }, { path: 'b', content: Buffer.alloc(600000).toString('base64') }] }, excess.options), status(413));
  assert.deepEqual(excess.identities, []);
});

test('provider bodies, redirects, fetch errors and connection failures never escape as credentials', async () => {
  for (const setup of [{ throwFetch: true }, { failPath: '', failStatus: 302 }, { failPath: '', failStatus: 500 }]) {
    const fixture = github(setup);
    await assert.rejects(publishGithub(channel, input(), fixture.options), status(502));
  }
  await assert.rejects(publishGithub(channel, input(), { getConnection: async () => { throw new Error(token); } }), status(403));
});

test('PR failure after a successful push returns only safe recovery identifiers', async () => {
  const fixture = github({ failPath: '/pulls/17', failStatus: 403, pull: {} });
  await assert.rejects(publishGithub(channel, { ...input(), action: 'pr', title: 'Draft' }, fixture.options), error => {
    assert.ok(status(403)(error));
    assert.equal(error.branch, 'teamforge/example');
    assert.equal(error.commit, commitSha);
    return true;
  });
  assert.equal(fixture.head(), commitSha);
});

test('recognizable credentials in decoded files and publish text fail before credential lookup or GitHub writes', async () => {
  // Synthetic shapes, never real credentials; construct them instead of storing tokens.
  const sensitive = [
    ...['p', 'o', 'u', 's', 'r'].map(kind => `gh${kind}_` + 'A'.repeat(36)),
    'github_pat_' + 'A'.repeat(22) + '_' + 'B'.repeat(59),
    'sk-proj-' + 'C'.repeat(48), 'sk-ant-api03-' + 'D'.repeat(95),
    ...['', 'RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'ENCRYPTED '].flatMap(kind =>
      ['BEGIN', 'END'].map(edge => `-----${edge} ${kind}PRIVATE KEY-----`)),
  ];
  for (const credential of sensitive) {
    for (const field of ['file', 'message', 'title', 'body']) {
      const fixture = github();
      const value = { ...input(), action: 'pr', title: 'Safe title', body: 'Safe description' };
      if (field === 'file') value.files.push({ path: 'src/fixture.txt', content: encode(`before\0${credential}\0after`) });
      else value[field] = `before ${credential} after`;
      await assert.rejects(publishGithub(channel, value, fixture.options), error => {
        assert.equal(error.code, 'github_publish_secret');
        assert.equal(error.status, 400);
        assert.ok(!error.message.includes(credential));
        assert.ok(!JSON.stringify(error).includes(credential));
        return true;
      });
      assert.deepEqual(fixture.identities, []);
      assert.deepEqual(fixture.calls, []);
    }
  }
});

test('generic credential terminology, short placeholders and public-key delimiters remain publishable', async () => {
  const fixture = github();
  const text = 'token password secret API_KEY ghp_example github_pat_<your-token> sk-proj-example sk-ant-example -----BEGIN PUBLIC KEY-----';
  const result = await publishGithub(channel, {
    ...input(), action: 'pr', message: text, title: text, body: text,
    files: [{ path: 'docs/auth.md', content: encode(text) }],
  }, fixture.options);
  assert.equal(result.commit, commitSha);
  assert.equal(result.prUrl, `https://github.com/${channel.repo}/pull/17`);
});
