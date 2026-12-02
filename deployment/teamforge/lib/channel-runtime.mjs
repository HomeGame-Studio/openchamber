import { Sandbox } from '@vercel/sandbox';
import { readFile } from 'node:fs/promises';
import { repoCloneAuth } from './github-app.mjs';
import { sealConnection, openConnection } from './github-connection.mjs';
import { secret, digest, CollaborationError } from './collaboration-store.mjs';

export const OPENCHAMBER_VERSION = '2.8.2-homegame';
export const repositoryLayoutScript = `
const fs = require('node:fs');
const [source, target] = process.argv.slice(1);
if (!fs.existsSync(target + '/.git')) {
  if (!fs.existsSync(source + '/.git')) throw new Error('Cloned repository was not found.');
  if (fs.existsSync(target) && fs.readdirSync(target).length) throw new Error('Workspace contains files; refusing to overwrite them.');
  fs.renameSync(source, target);
}
`;
export const repositoryCredentialCleanupScript = `
const { execFileSync } = require('node:child_process');
const [directory, remote] = process.argv.slice(1);
const git = args => execFileSync('git', ['-c', 'safe.directory=' + directory, '-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const keys = git(['config', '--local', '--name-only', '--list']).trim().split('\\n');
for (const key of new Set(keys)) {
  if (/credential|password|token|extraheader/i.test(key)) git(['config', '--local', '--unset-all', key]);
}
git(['remote', 'set-url', 'origin', remote]);
`;
async function checked(command, description) {
  if (command.exitCode !== 0) throw new CollaborationError(description, 503);
  return command;
}
export async function ensureOpenChamber(sandbox) {
  const probe = await sandbox.runCommand({ cmd: 'node', args: ['--input-type=module', '-e', 'try { const r=await fetch("http://127.0.0.1:3000/health",{signal:AbortSignal.timeout(3000)}); const h=await r.json(); process.exit(r.ok&&h.openchamberVersion?0:1) } catch { process.exit(1) }'], timeoutMs: 5000 });
  if (probe.exitCode === 0) return;
  await checked(await sandbox.asUser('builder').runCommand({ cmd: '/opt/teamforge/current/node_modules/.bin/openchamber', args: ['serve', '--port', '3000', '--host', '127.0.0.1'], cwd: '/vercel/sandbox', env: { HOME: '/home/builder', OPENCHAMBER_RELAY_HOST: 'off' }, timeoutMs: 60000 }), 'OpenChamber could not start.');
}
export async function openChannelRuntime(store, channel, portal) {
  const lock = await store.lock(channel.id);
  if (!lock) throw new CollaborationError('This workspace is already starting. Please retry in a moment.', 409);
  let sandbox;
  let settingUp = false;
  try {
    const build = JSON.parse(await readFile(new URL('../public/openchamber-build.json', import.meta.url), 'utf8'));
    if (!/^[a-f0-9]{64}$/.test(build.sha256)) throw new Error('Invalid workspace build.');
    let record = await store.read(`runtime:${channel.id}`);
    if (record?.name) {
      sandbox = await Sandbox.get({ name: record.name, resume: true });
      await sandbox.extendTimeout(30 * 60 * 1000);
    } else {
      if (!process.env.AI_GATEWAY_API_KEY) throw new CollaborationError('Model access is not configured.', 503);
      const cloneAuth = channel.repo ? await repoCloneAuth(channel.repo, channel.githubUserId) : null;
      const options = {
        name: `tf-room-${channel.id}`, timeout: 60 * 60 * 1000, resources: { vcpus: 2 }, snapshotExpiration: 0,
      };
      if (channel.repo) options.source = { type: 'git', url: `https://github.com/${channel.repo}.git`, ...cloneAuth, depth: 1 };
      sandbox = await Sandbox.create(options);
      const credential = secret();
      record = { name: sandbox.name, status: 'starting', secretHash: digest(credential), credential: sealConnection({ token: credential }, `runtime:${channel.id}`), createdAt: Date.now() };
      await store.write(`runtime:${channel.id}`, record);
    }
    if (record.status !== 'ready') {
      settingUp = true;
      const exists = await sandbox.runCommand('id', ['builder']);
      if (exists.exitCode !== 0) await sandbox.createUser('builder');
      if (channel.repo) await prepareRepository(sandbox, channel.repo);
      await checked(await sandbox.runCommand({ cmd: 'bash', args: ['-lc',
        'set -e; sudo mkdir -p /opt/teamforge /root/teamforge /vercel/sandbox; sudo chmod 700 /root/teamforge; sudo chown -hR builder:builder /vercel/sandbox; sudo install -d -o builder -g ubuntu -m 770 /home/builder/.config /home/builder/.config/opencode'], timeoutMs: 240000 }), 'OpenChamber installation failed.');
      if (!channel.repo) await checked(await sandbox.asUser('builder').runCommand('git', ['-C', '/vercel/sandbox', 'init']), 'Could not initialize the scratch repository.');
      const config = {
        $schema: 'https://opencode.ai/config.json', enabled_providers: ['vercel'], model: 'vercel/anthropic/claude-sonnet-4.6',
        provider: { vercel: { options: { apiKey: 'teamforge-brokered' } } }, instructions: ['/home/builder/TEAMFORGE_CONTEXT.md'],
      };
      await sandbox.asUser('builder').writeFiles([
        { path: '/home/builder/.config/opencode/opencode.json', content: JSON.stringify(config) },
        { path: '/home/builder/TEAMFORGE_CONTEXT.md', content: `# Channel ${channel.name}\n\n${channel.context}\n\nWork in /vercel/sandbox. This repository and conversation are shared with channel members. Inspect existing work before editing. Do not push or deploy without an explicit request.\n` },
        { path: '/home/builder/.config/openchamber/settings.json', content: JSON.stringify({ lastDirectory: '/vercel/sandbox', homeDirectory: '/vercel/sandbox', theme: 'dark' }) },
      ]);
    }
    // Also repair already-created workspaces from the original clone-path layout.
    if (channel.repo) await prepareRepository(sandbox, channel.repo);
    const token = openConnection(record.credential, `runtime:${channel.id}`).token;
    await sandbox.update({ ports: [1024], networkPolicy: { allow: {
      [new URL(portal).hostname]: [],
      'ai-gateway.vercel.sh': [{ transform: [{ headers: { 'x-api-key': process.env.AI_GATEWAY_API_KEY, authorization: `Bearer ${process.env.AI_GATEWAY_API_KEY}` } }] }],
      'registry.npmjs.org': [], 'models.dev': [], 'models.opencode.ai': [],
    } } });
    const origin = sandbox.domain(1024);
    await checked(await sandbox.runCommand('bash', ['-lc', 'mkdir -p /home/ubuntu/teamforge-staging; chmod 700 /home/ubuntu/teamforge-staging']), 'Could not prepare protected runtime configuration.');
    await sandbox.writeFiles([
      { path: '/home/ubuntu/teamforge-staging/gateway.mjs', mode: 0o600, content: await readFile(new URL('./channel-gateway.mjs', import.meta.url)) },
      { path: '/home/ubuntu/teamforge-staging/config.json', mode: 0o600, content: JSON.stringify({ channel: channel.id, origin, portal, secret: token }) },
    ]);
    await checked(await sandbox.runCommand('bash', ['-lc', 'set -e; sudo mv /home/ubuntu/teamforge-staging/gateway.mjs /root/teamforge/gateway.mjs; sudo mv /home/ubuntu/teamforge-staging/config.json /root/teamforge/config.json; sudo chmod 600 /root/teamforge/*; sudo chown root:root /root/teamforge/*; sudo sysctl -w net.ipv4.ip_unprivileged_port_start=1025 >/dev/null']), 'Could not protect the workspace gateway.');
    await checked(await sandbox.asUser('root').runCommand({ cmd: 'bash', args: ['-lc', `set -e
cd /root/teamforge
version=$(sha256sum gateway.mjs config.json | sha256sum | cut -d ' ' -f 1)
previous=$(cat running-version 2>/dev/null || true)
if [ "$version" != "$previous" ] || ! curl -s --max-time 2 http://127.0.0.1:1024/ >/dev/null; then
  pkill -f '^node /root/teamforge/gateway.mjs$' || true
  nohup node /root/teamforge/gateway.mjs >gateway.log 2>&1 </dev/null &
  printf '%s' "$version" >running-version
fi`], timeoutMs: 10000 }), 'The workspace gateway could not start.');
    if (record.build !== build.sha256) {
      await installFork(sandbox, build, portal);
      record = { ...record, build: build.sha256 };
    }
    await ensureOpenChamber(sandbox);
    await checked(await sandbox.runCommand({ cmd: 'node', args: ['--input-type=module', '-e', 'for(let i=0;i<60;i++){try{const h=await(await fetch("http://127.0.0.1:3000/health")).json(); const gate=await fetch("http://127.0.0.1:1024/"); if(h.isOpenCodeReady&&gate.status===401)process.exit(0)}catch{} await new Promise(r=>setTimeout(r,500))}process.exit(1)'], timeoutMs: 35000 }), 'The agent server is still starting. Reopen the workspace to retry.');
    record = { ...record, origin, status: 'ready', updatedAt: Date.now() };
    await store.write(`runtime:${channel.id}`, record);
    return { origin, name: sandbox.name };
  } catch (error) {
    if (settingUp && sandbox) {
      await sandbox.stop().catch(() => {});
      const record = await store.read(`runtime:${channel.id}`);
      if (record) await store.write(`runtime:${channel.id}`, { ...record, status: 'failed' });
    }
    throw error;
  } finally { await store.unlock(channel.id, lock); }
}

async function prepareRepository(sandbox, repo) {
  const source = `${sandbox.cwd}/${repo.split('/')[1]}`;
  await checked(await sandbox.asUser('root').runCommand('node', ['-e', repositoryLayoutScript, source, '/vercel/sandbox']), 'Could not locate the cloned repository without overwriting workspace files.');
  await checked(await sandbox.asUser('root').runCommand('node', ['-e', repositoryCredentialCleanupScript, '/vercel/sandbox', `https://github.com/${repo}.git`]), 'Could not remove clone credentials from the agent workspace.');
  await checked(await sandbox.asUser('root').runCommand('chown', ['-hR', 'builder:builder', '/vercel/sandbox']), 'Could not prepare repository permissions.');
}

// Install a checksum-pinned package built from this fork. Keep the previous
// installation intact until the replacement has installed successfully.
export async function installFork(sandbox, build, portal) {
  const script = `
const fs = require('node:fs');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const [portal, hash] = process.argv.slice(1);
(async () => {
  async function requireIdle() {
    let health;
    try { health = await fetch('http://127.0.0.1:3000/health', {signal: AbortSignal.timeout(3000)}); }
    catch (error) { if (error.cause?.code === 'ECONNREFUSED') return; throw error; }
    if (!health.ok) throw new Error('Workspace health could not be verified.');
    const response = await fetch('http://127.0.0.1:3000/api/session/active', {signal: AbortSignal.timeout(5000)});
    if (!response.ok) throw new Error('Workspace activity could not be verified.');
    const value = await response.json();
    if (Object.keys(value.data || value).length) throw new Error('A session is active. Retry after the agent finishes.');
  }
  await requireIdle();
  const destination = '/opt/teamforge/releases/' + hash;
  const archive = destination + '/fork.tgz';
  fs.mkdirSync(destination, {recursive: true});
  const response = await fetch(new URL('/openchamber-homegame.tgz', portal), {signal: AbortSignal.timeout(90000)});
  if (!response.ok) throw new Error('The fork package is unavailable.');
  const bytes = Buffer.from(await response.arrayBuffer());
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== hash) throw new Error('Fork package verification failed.');
  fs.writeFileSync(archive, bytes);
  cp.execFileSync('npm', ['install', '--prefix', destination, '--omit=dev', '--ignore-scripts', archive], {cwd: destination, stdio: 'ignore', timeout: 240000});
  fs.unlinkSync(archive);
  const credential = JSON.parse(fs.readFileSync('/root/teamforge/config.json', 'utf8')).secret;
  const maintenance = async value => fetch('http://127.0.0.1:1024/__teamforge/maintenance?paused=' + value, {method: 'POST', headers: {authorization: 'Bearer ' + credential}, signal: AbortSignal.timeout(10000)});
  try {
  const paused = await maintenance('1');
  if (!paused.ok) throw new Error('Workspace requests are still finishing. Retry shortly.');
  await requireIdle();
  const current = '/opt/teamforge/current';
  const oldCli = fs.existsSync(current) ? current + '/node_modules/.bin/openchamber' : '/opt/teamforge/node_modules/.bin/openchamber';
  if (fs.existsSync(oldCli)) cp.execFileSync('runuser', ['-u', 'builder', '--', 'env', 'HOME=/home/builder', oldCli, 'stop', '--port', '3000'], {stdio: 'ignore', timeout: 60000});
  fs.rmSync(current + '.next', {force: true});
  fs.symlinkSync(destination, current + '.next');
  fs.renameSync(current + '.next', current);
  cp.execFileSync('runuser', ['-u', 'builder', '--', 'env', 'HOME=/home/builder', current + '/node_modules/.bin/openchamber', 'serve', '--port', '3000', '--host', '127.0.0.1'], {stdio: 'ignore', timeout: 60000});
  } finally { await maintenance('0'); }
})().catch(error => { console.error(error.message); process.exit(1); });
`;
  await checked(await sandbox.asUser('root').runCommand({ cmd: 'node', args: ['-e', script, portal, build.sha256], timeoutMs: 360000 }), 'Workspace upgrade failed. Existing files are preserved; retry when the agent is idle.');
}
