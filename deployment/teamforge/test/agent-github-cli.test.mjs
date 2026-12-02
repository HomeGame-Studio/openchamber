import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, copyFile, rm, rename, chmod, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { main } from '../lib/agent-github-cli.mjs';

const execute = promisify(execFile);
const branch = 'teamforge/test-change';
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'teamforge-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = async (...args) => (await execute('git', args, {
    cwd: root, env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' },
  })).stdout.trimEnd();
  await git('init', '-b', 'main');
  await git('remote', 'add', 'origin', 'https://github.com/HomeGame-Studio/fixture.git');
  await writeFile(join(root, 'original.txt'), 'original\n');
  await writeFile(join(root, 'deleted.txt'), 'delete me\n');
  const commit = async message => { await git('add', '-A'); await git('commit', '-m', message); return git('rev-parse', 'HEAD'); };
  const base = await commit('Base');
  await git('update-ref', 'refs/remotes/origin/main', base);
  await git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  const requests = [];
  let respond = (_payload, index) => ({ branch: _payload.branch, commit: String(index + 1).repeat(40), prUrl: _payload.action === 'pr' ? 'https://github.com/example/repo/pull/1' : null });
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.url, '/github');
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.authorization, undefined);
    const payload = JSON.parse(Buffer.concat(chunks));
    requests.push(payload);
    const result = await respond(payload, requests.length - 1);
    res.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const fetchImpl = (url, options) => {
    assert.equal(url, 'http://127.0.0.1:1023/github');
    assert.equal(options.redirect, 'error');
    return fetch(`http://127.0.0.1:${server.address().port}/github`, options);
  };
  let output = '';
  const run = (args = [], cwd = root) => main(['push', '--branch', branch, ...args], { cwd, fetchImpl, stdout: { write: value => { output += value; } } });
  const publish = (args = []) => main(['publish', '--branch', branch, '--title', 'Fixture PR', ...args], { cwd: root, fetchImpl, stdout: { write: value => { output += value; } } });
  const state = async () => JSON.parse(await readFile(join(root, '.git/teamforge-publish.json'), 'utf8'));
  return { root, git, commit, base, requests, run, publish, state, fetchImpl, output: () => output, respond: fn => { respond = fn; } };
}

test('publishes committed binary content, modes, renames and deletions without changing the checkout', async t => {
  const f = await fixture(t);
  await rename(join(f.root, 'original.txt'), join(f.root, 'renamed space.txt'));
  await rm(join(f.root, 'deleted.txt'));
  await writeFile(join(f.root, 'binary.dat'), Buffer.from([0, 255, 128, 10]));
  await writeFile(join(f.root, 'run.sh'), '#!/bin/sh\nexit 0\n');
  await chmod(join(f.root, 'run.sh'), 0o755);
  await writeFile(join(f.root, '$(touch NOT_EXECUTED).txt'), 'literal filename');
  const head = await f.commit('Implement feature');
  const before = await f.git('status', '--porcelain=v1');
  const result = await f.publish(['--message', 'Publish snapshot']);
  const payload = f.requests[0];
  assert.equal(payload.action, 'pr');
  assert.equal(payload.baseSha, f.base);
  assert.equal(payload.draft, true);
  assert.equal(payload.title, 'Fixture PR');
  assert.equal(payload.message, 'Publish snapshot');
  assert.equal(payload.repository, 'HomeGame-Studio/fixture');
  assert.deepEqual(payload.files.find(file => file.path === 'original.txt'), { path: 'original.txt', delete: true });
  assert.deepEqual(payload.files.find(file => file.path === 'deleted.txt'), { path: 'deleted.txt', delete: true });
  assert.equal(payload.files.find(file => file.path === 'run.sh').mode, '100755');
  assert.deepEqual(Buffer.from(payload.files.find(file => file.path === 'binary.dat').content, 'base64'), Buffer.from([0, 255, 128, 10]));
  assert.equal(payload.files.find(file => file.path === 'renamed space.txt').mode, '100644');
  assert.equal(await f.git('status', '--porcelain=v1'), before);
  assert.equal(await f.git('rev-parse', 'HEAD'), head);
  assert.deepEqual((await f.state()).branches[branch], { localHead: head, remoteHead: result.commit });
  assert.deepEqual(JSON.parse(f.output()), result);
});

test('subsequent publishes use previous local HEAD for diff and remote commit for base, with independent branches', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'first.txt'), 'one');
  await f.commit('First');
  const first = await f.run();
  await writeFile(join(f.root, 'second.txt'), 'two');
  const secondHead = await f.commit('Second');
  await mkdir(join(f.root, 'nested'));
  await f.run([], join(f.root, 'nested'));
  assert.equal(f.requests[1].baseSha, first.commit);
  assert.deepEqual(f.requests[1].files.map(file => file.path), ['second.txt']);
  await f.run(['--branch', 'teamforge/other']);
  assert.equal(f.requests[2].baseSha, f.base);
  assert.deepEqual(f.requests[2].files.map(file => file.path), ['first.txt', 'second.txt']);
  assert.equal(Object.keys((await f.state()).branches).length, 2);
  assert.equal((await f.state()).branches[branch].localHead, secondHead);
});

test('push followed by publish can open a PR without new changes; body file stays local', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'first.txt'), 'one');
  await f.commit('First');
  const pushed = await f.run();
  const bodyPath = join(f.root, '.git', 'pr-body.md');
  await writeFile(bodyPath, 'Summary\n\nLiteral $() and `text`.\n');
  await f.publish(['--body-file', bodyPath]);
  assert.equal(f.requests[0].action, 'push');
  assert.equal(f.requests[0].message, 'First');
  assert.equal('draft' in f.requests[0], false);
  assert.equal(f.requests[1].baseSha, pushed.commit);
  assert.deepEqual(f.requests[1].files, []);
  assert.equal(f.requests[1].body, 'Summary\n\nLiteral $() and `text`.\n');
  assert.equal(f.requests[1].message, 'First');
});

for (const kind of ['unstaged', 'staged', 'untracked']) test(`refuses ${kind} work and preserves files`, async t => {
  const f = await fixture(t);
  const name = kind === 'untracked' ? 'new.txt' : 'original.txt';
  await writeFile(join(f.root, name), 'do not lose');
  if (kind === 'staged') await f.git('add', name);
  await assert.rejects(f.run(), /dirty.*commit/i);
  assert.equal(await readFile(join(f.root, name), 'utf8'), 'do not lose');
  assert.equal(f.requests.length, 0);
});

for (const kind of ['symlink', 'submodule']) test(`rejects committed ${kind} changes`, async t => {
  const f = await fixture(t);
  if (kind === 'symlink') { await symlink('original.txt', join(f.root, 'link')); await f.commit('Add link'); }
  else { await mkdir(join(f.root, 'module')); await f.git('update-index', '--add', '--cacheinfo', `160000,${f.base},module`); await f.git('commit', '-m', 'Add gitlink'); }
  await assert.rejects(f.run(), /symlinks or submodules/);
  assert.equal(f.requests.length, 0);
});

test('accepts 1 MiB decoded content while rejecting excessive file counts and decoded bytes', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 101; i++) await writeFile(join(f.root, `file-${i}`), 'x');
  await f.commit('Too many');
  await assert.rejects(f.run(), /100 changed files/);
  for (let i = 0; i < 101; i++) await rm(join(f.root, `file-${i}`));
  assert.equal(f.requests.length, 0);
  await writeFile(join(f.root, 'large.dat'), Buffer.alloc(512 * 1024, 42));
  await writeFile(join(f.root, 'second.dat'), Buffer.alloc(512 * 1024, 43));
  await f.commit('At decoded limit');
  await f.run();
  const encodedBytes = Buffer.byteLength(JSON.stringify(f.requests[0]));
  assert.ok(encodedBytes > 1024 * 1024 && encodedBytes < 2 * 1024 * 1024);
  assert.equal(f.requests[0].files.reduce((bytes, file) => bytes + Buffer.from(file.content, 'base64').length, 0), 1024 * 1024);
  await writeFile(join(f.root, 'large.dat'), Buffer.alloc(512 * 1024, 44));
  await writeFile(join(f.root, 'second.dat'), Buffer.alloc(512 * 1024 + 1, 45));
  await f.commit('Over decoded limit');
  await assert.rejects(f.run(), /1 MiB/);
  assert.equal(f.requests.length, 1);
});

test('failed or malformed broker response preserves prior state and releases lock', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'first.txt'), 'one'); await f.commit('First'); await f.run();
  const original = await readFile(join(f.root, '.git/teamforge-publish.json'), 'utf8');
  await writeFile(join(f.root, 'first.txt'), 'two'); await f.commit('Second');
  f.respond(() => ({ status: 409, error: 'fixture conflict' }));
  await assert.rejects(f.run(), /HTTP 409/);
  f.respond(() => ({ branch, commit: 'bad' }));
  await assert.rejects(f.run(), /invalid result/);
  assert.equal(await readFile(join(f.root, '.git/teamforge-publish.json'), 'utf8'), original);
  f.respond(() => ({ branch, commit: 'a'.repeat(40), prUrl: null }));
  await f.run();
  assert.equal(f.requests.at(-1).baseSha, '1'.repeat(40));
});

test('invalid state and concurrent publishers fail closed without losing state', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'first.txt'), 'one'); await f.commit('First');
  const path = join(f.root, '.git/teamforge-publish.json');
  await writeFile(path, '{broken');
  await assert.rejects(f.run(), /state is invalid/);
  await rm(path);
  let release, arrived;
  const waiting = new Promise(resolve => { arrived = resolve; });
  f.respond(async () => { arrived(); await new Promise(resolve => { release = resolve; }); return { branch, commit: 'b'.repeat(40) }; });
  const running = f.run();
  await waiting;
  try { await assert.rejects(f.run(), /Publish lock/); }
  finally { release(); }
  await running;
  assert.equal(f.requests.length, 1);
});

test('default branch discovery requires an unambiguous local origin ref and never fetches', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'first.txt'), 'one'); await f.commit('First');
  await f.git('symbolic-ref', '--delete', 'refs/remotes/origin/HEAD');
  await f.run();
  await f.git('update-ref', 'refs/remotes/origin/master', f.base);
  await assert.rejects(f.run(['--branch', 'teamforge/new']), /origin default branch/);
  assert.equal(f.requests.length, 1);
});

test('a reported successful push with PR failure saves the anchor for a PR-only retry', async t => {
  const f = await fixture(t);
  await writeFile(join(f.root, 'first.txt'), 'one'); const localHead = await f.commit('First');
  f.respond(() => ({ status: 502, branch, commit: 'c'.repeat(40), error: 'PR unavailable' }));
  await assert.rejects(f.publish(), /Branch pushed.*state was saved/);
  assert.deepEqual((await f.state()).branches[branch], { localHead, remoteHead: 'c'.repeat(40) });
  f.respond(() => ({ branch, commit: 'c'.repeat(40), prUrl: 'https://github.com/example/repo/pull/2' }));
  await f.publish();
  assert.deepEqual(f.requests[1].files, []);
  assert.equal(f.requests[1].baseSha, 'c'.repeat(40));
});

test('rejects endpoint/repository overrides and invalid arguments; help needs no repository', async () => {
  for (const args of [[], ['publish', '--branch', branch], ['push', '--branch', 'main'], ['push', '--branch', 'teamforge/a..b'], ['push', '--branch', branch, '--url', 'https://example.test'], ['push', '--cwd', '/tmp']]) {
    await assert.rejects(main(args, { cwd: '/nonexistent', fetchImpl: () => assert.fail('must not send') }));
  }
  let help = '';
  await main(['--help'], { cwd: '/nonexistent', stdout: { write: text => { help += text; } } });
  assert.match(help, /Commit all changes first/);
});

test('installed extensionless executable provides help and JSON errors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'teamforge-cli-install-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, 'teamforge-github');
  await copyFile(new URL('../lib/agent-github-cli.mjs', import.meta.url), executable);
  await chmod(executable, 0o755);
  const result = await execute(executable, ['--help'], { cwd: root });
  assert.match(result.stdout, /teamforge-github publish/);
  await assert.rejects(execute(executable, ['push', '--branch', 'main'], { cwd: root }), error => {
    assert.equal(error.code, 1);
    assert.match(JSON.parse(error.stderr).error, /--branch/);
    assert.equal(error.stdout, '');
    return true;
  });
});
