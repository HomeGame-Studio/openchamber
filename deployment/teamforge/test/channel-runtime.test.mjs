import test from 'node:test';
import assert from 'node:assert/strict';
import { ensureOpenChamber, installFork, repositoryLayoutScript, repositoryCredentialCleanupScript } from '../lib/channel-runtime.mjs';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import * as crypto from 'node:crypto';
import vm from 'node:vm';

function installerFixture({ failStart = false } = {}) {
  const archive = Buffer.from('synthetic fork archive');
  const hash = crypto.createHash('sha256').update(archive).digest('hex');
  const destination = '/opt/teamforge/releases/' + hash;
  const current = '/opt/teamforge/current';
  const events = [];
  const commands = [];
  const files = new Map([
    ['/opt/teamforge/package.json', Buffer.from('{"name":"previous-installation"}')],
    ['/root/teamforge/config.json', JSON.stringify({ secret: 'test-only-root-credential' })],
  ]);
  const links = new Map([[current, '/opt/teamforge/releases/previous']]);
  const fs = {
    mkdirSync(path) { events.push(['mkdir', path]); },
    writeFileSync(path, bytes) { files.set(path, bytes); },
    unlinkSync(path) { files.delete(path); },
    readFileSync(path) { assert.ok(files.has(path), 'Unexpected file read: ' + path); return files.get(path); },
    existsSync(path) { return links.has(path) || path === current + '/node_modules/.bin/openchamber'; },
    rmSync(path) { links.delete(path); },
    symlinkSync(target, path) { links.set(path, target); },
    renameSync(source, target) { events.push(['swap']); links.set(target, links.get(source)); links.delete(source); },
  };
  const childProcess = {
    execFileSync(command, args, options) {
      commands.push({ command, args: [...args], options });
      if (command === 'npm') { events.push(['npm']); return; }
      assert.equal(command, 'runuser');
      assert.equal(args[1], 'builder');
      const action = args.includes('stop') ? 'stop' : 'serve';
      events.push([action]);
      if (action === 'serve' && failStart) throw new Error('Fixture start failed');
    },
  };
  const sandbox = {
    asUser(user) {
      assert.equal(user, 'root');
      return { async runCommand(command) {
        assert.equal(command.cmd, 'node');
        assert.equal(command.args[0], '-e');
        const [, script, portal, checksum] = command.args;
        let exitCode = 0;
        await vm.runInNewContext(script, {
          require(name) {
            if (name === 'node:fs') return fs;
            if (name === 'node:child_process') return childProcess;
            if (name === 'node:crypto') return crypto;
            throw new Error('Unexpected installer dependency: ' + name);
          },
          process: { argv: ['node', portal, checksum], exit(code) { exitCode = code; } },
          Buffer, URL, AbortSignal, console: { error() {} },
          async fetch(input, options) {
            const url = new URL(input);
            if (url.pathname === '/health') { events.push(['health']); return Response.json({}); }
            if (url.pathname === '/api/session/active') { events.push(['idle']); return Response.json({ data: {} }); }
            if (url.pathname === '/openchamber-homegame.tgz') return new Response(archive);
            assert.equal(url.pathname, '/__teamforge/maintenance');
            assert.equal(options.method, 'POST');
            assert.equal(options.headers.authorization, 'Bearer test-only-root-credential');
            events.push([url.searchParams.get('paused') === '1' ? 'pause' : 'unpause']);
            return new Response('OK');
          },
        }, { filename: 'channel-installer-fixture.js' });
        return { exitCode };
      } };
    },
  };
  return { sandbox, hash, destination, current, events, commands, links };
}

test('fork install explicitly targets its release even beneath an existing npm package', async () => {
  const fixture = installerFixture();
  await installFork(fixture.sandbox, { sha256: fixture.hash }, 'https://teamforge.example');
  const installs = fixture.commands.filter(command => command.command === 'npm');
  assert.equal(installs.length, 1);
  const { args, options } = installs[0];
  assert.ok(args.includes('--prefix'), 'cwd alone lets npm select the ancestor installation');
  assert.equal(args[args.indexOf('--prefix') + 1], fixture.destination);
  assert.equal(options.cwd, fixture.destination);
  assert.ok(args.includes('--omit=dev'));
  assert.ok(args.includes('--ignore-scripts'));
  assert.ok(args.includes(fixture.destination + '/fork.tgz'));
  assert.equal(fixture.links.get(fixture.current), fixture.destination);
  const events = fixture.events.map(([name]) => name);
  assert.ok(events.indexOf('npm') < events.indexOf('pause'), 'install before taking the live workspace offline');
  assert.ok(events.indexOf('pause') < events.lastIndexOf('idle'), 'pause before the final activity check');
  assert.ok(events.lastIndexOf('idle') < events.indexOf('stop'));
  assert.ok(events.indexOf('stop') < events.indexOf('swap'));
  assert.ok(events.indexOf('swap') < events.indexOf('serve'));
  assert.ok(events.indexOf('serve') < events.indexOf('unpause'));
});

test('fork install releases maintenance when replacement startup fails', async () => {
  const fixture = installerFixture({ failStart: true });
  await assert.rejects(installFork(fixture.sandbox, { sha256: fixture.hash }, 'https://teamforge.example'), /Workspace upgrade failed/);
  const events = fixture.events.map(([name]) => name);
  assert.ok(events.includes('pause'));
  assert.ok(events.includes('serve'));
  assert.equal(events.at(-1), 'unpause');
});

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
