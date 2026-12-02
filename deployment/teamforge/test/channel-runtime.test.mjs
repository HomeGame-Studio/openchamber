import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureOpenChamber, repositoryLayoutScript, repositoryCredentialCleanupScript } from '../lib/channel-runtime.mjs';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

test('reopening a healthy workspace does not start OpenChamber twice', async () => {
  await ensureOpenChamber({
    runCommand: async () => ({ exitCode: 0 }),
    asUser: () => { throw new Error('Already running on port 3000'); },
  });
});
test('repository checkout is placed in the agent workspace without overwriting existing files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'teamforge-layout-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'repo'); const target = join(root, 'sandbox');
  await mkdir(join(source, '.git'), { recursive: true });
  await writeFile(join(source, 'README.md'), 'repository context');
  await mkdir(target);
  await writeFile(join(target, 'draft.txt'), 'keep this');
  assert.throws(() => execFileSync(process.execPath, ['-e', repositoryLayoutScript, source, target], { stdio: 'pipe' }));
  assert.equal(await readFile(join(target, 'draft.txt'), 'utf8'), 'keep this');
  await rm(join(target, 'draft.txt'));
  execFileSync(process.execPath, ['-e', repositoryLayoutScript, source, target]);
  assert.equal(await readFile(join(target, 'README.md'), 'utf8'), 'repository context');
  execFileSync(process.execPath, ['-e', repositoryLayoutScript, source, target]);
});
test('a stopped workspace starts OpenChamber as the unprivileged builder', async () => {
  let started = false;
  await ensureOpenChamber({
    runCommand: async () => ({ exitCode: 1 }),
    asUser: user => { assert.equal(user, 'builder'); return { runCommand: async command => { started = true; assert.equal(command.cwd, '/vercel/sandbox'); return { exitCode: 0 }; } }; },
  });
  assert.equal(started, true);
});
test('private clones lose their URL credentials and credential helpers before agent access', async t => {
  const root = await mkdtemp(join(tmpdir(), 'teamforge-credentials-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = args => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git(['init']); git(['remote', 'add', 'origin', 'https://user:test-secret@github.com/HomeGame-Studio/example.git']);
  git(['config', 'credential.helper', '!echo password=test-secret']);
  git(['config', 'http.https://github.com/.extraheader', 'Authorization: test-secret']);
  execFileSync(process.execPath, ['-e', repositoryCredentialCleanupScript, root, 'https://github.com/HomeGame-Studio/example.git']);
  const config = await readFile(join(root, '.git/config'), 'utf8');
  assert.doesNotMatch(config, /test-secret|credential|extraheader|password/);
  assert.equal(git(['remote', 'get-url', 'origin']).toString().trim(), 'https://github.com/HomeGame-Studio/example.git');
});
