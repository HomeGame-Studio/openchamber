import { actorFor } from './collaboration-actor.mjs';
import { repositorySession } from './repository-session.mjs';
import { channelLease, finishRepositorySwitch } from './channel-repository.mjs';
import { Sandbox, APIError } from '@vercel/sandbox';
import { readFile } from 'node:fs/promises';
import { configureAgentNetwork } from './agent-network.mjs';
import { provisionArtifactTools, ARTIFACT_TOOLS_VERSION } from './artifact-tools.mjs';
import { configureImageGeneration, DEFAULT_IMAGE_MODEL } from './image-generation.mjs';
import { repoCloneAuth } from './github-app.mjs';
import { sealConnection, openConnection } from './github-connection.mjs';
import { secret, digest, CollaborationError } from './collaboration-store.mjs';

export const OPENCHAMBER_VERSION = '2.8.2-homegame';
export const sharedSkillsConfigScript = String.raw`
const fs = require('node:fs');
const path = '/home/builder/.config/opencode/opencode.json';
const config = JSON.parse(fs.readFileSync(path, 'utf8'));
const root = '/opt/teamforge/shared-skills';
config.skills = { ...config.skills, paths: [...new Set([...(config.skills?.paths || []), root])] };
fs.writeFileSync(path, JSON.stringify(config));
`;
export const builderContextScript = String.raw`
const fs = require('node:fs');
const file = '/home/builder/TEAMFORGE_CONTEXT.md';
const marker = '\n## Teamforge connected tools\n';
const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(marker)[0] : '';
fs.writeFileSync(file, previous + marker + process.argv[1]);
`;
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
  const probe = () => sandbox.runCommand({ cmd: 'node', args: ['--input-type=module', '-e', 'try { const r=await fetch("http://127.0.0.1:3000/health",{signal:AbortSignal.timeout(3000)}); const h=await r.json(); process.exit(r.ok&&h.openchamberVersion?0:1) } catch { process.exit(1) }'], timeoutMs: 5000 });
  if ((await probe()).exitCode === 0) return;
  const started = await sandbox.asUser('builder').runCommand({ cmd: '/opt/teamforge/current/node_modules/.bin/openchamber', args: ['serve', '--port', '3000', '--host', '127.0.0.1'], cwd: '/vercel/sandbox', env: { HOME: '/home/builder', OPENCHAMBER_RELAY_HOST: 'off', TEAMFORGE_QUIET_SESSION_MOVE: '1' }, timeoutMs: 60000 });
  if (started.exitCode !== 0 && (await probe()).exitCode === 0) return;
  await checked(started, 'OpenChamber could not start.');
}
function provisionFingerprint(channel, build, portal, configuration) {
  if (!configuration.revision) return null;
  return digest(JSON.stringify({
    configuration, build: build.sha256, portal,
    channel: { id: channel.id, name: channel.name, repo: channel.repo, context: channel.context, githubUserId: channel.githubUserId },
  }));
}

// Reuse never resumes, reprovisions or unpauses compute. Uncontended joins may
// extend the current session's lifetime; their lease also permits normal recovery.
async function reuseCompletedRuntime(store, id, portal, configuration, requestedAt, recoveryLease) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer;
  const busy = () => new CollaborationError('The workspace could not be reused yet. Reopen it to retry.', 409);
  const recoverOrRetry = () => { if (recoveryLease) return null; throw busy(); };
  try {
    return await Promise.race([
      (async () => {
        const channel = await store.channel({ owner: true }, id);
        signal.throwIfAborted();
        const build = JSON.parse(await readFile(new URL('../public/openchamber-build.json', import.meta.url), 'utf8'));
        signal.throwIfAborted();
        if (!/^[a-f0-9]{64}$/.test(build.sha256)) throw busy();
        const record = await store.read(`runtime:${id}`);
        signal.throwIfAborted();
        const fingerprint = provisionFingerprint(channel, build, portal, configuration);
        if (!fingerprint || !record?.name || !record.origin || record.status !== 'ready' || record.repositorySwitch
          || !(record.openCompletedAt > requestedAt) || record.provisionFingerprint !== fingerprint) return recoverOrRetry();
        const current = await Sandbox.get({ name: record.name, resume: false, signal });
        signal.throwIfAborted();
        // Sandbox methods auto-resume stopped compute; use only this session.
        let session;
        try { session = current.currentSession(); } catch { return recoverOrRetry(); }
        let health;
        try { health = await session.runCommand({ cmd: 'node', args: ['--input-type=module', '-e',
          'try { const signal=AbortSignal.timeout(3000); const [r,g]=await Promise.all([fetch("http://127.0.0.1:3000/health",{signal}),fetch("http://127.0.0.1:1024/",{signal})]); const h=await r.json(); process.exit(r.ok&&h.openchamberVersion&&h.isOpenCodeReady&&g.status===401?0:1) } catch { process.exit(2) }'], timeoutMs: 5000, signal });
        } catch (error) {
          signal.throwIfAborted();
          if (error instanceof APIError && (error.response.status === 410
            || (error.response.status === 422 && ['sandbox_stopping', 'sandbox_snapshotting'].includes(error.json?.error?.code)))) return recoverOrRetry();
          throw error;
        }
        signal.throwIfAborted();
        if (health.exitCode === 1) return recoverOrRetry();
        if (health.exitCode !== 0) throw busy();
        if (current.domain(1024) !== record.origin) throw busy();
        if (recoveryLease) {
          await recoveryLease.check();
          signal.throwIfAborted();
          await session.extendTimeout(30 * 60 * 1000, { signal });
          signal.throwIfAborted();
        }
        return { origin: record.origin, name: current.name, record };
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(busy()); }, 5000); }),
    ]);
  } catch (error) {
    if (error instanceof CollaborationError && error.status === 404) throw error;
    throw busy();
  } finally { clearTimeout(timer); }
}

export async function openChannelRuntime(store, channel, portal, { trustApprovals = {}, deferRepositoryRecovery = false } = {}) {
  // Wait on the shared lock across portal workers. Always reread channel and
  // runtime state under the lock: it also protects repository changes.
  const requestedAt = Date.now();
  const gatewayKey = process.env.AI_GATEWAY_API_KEY;
  const configuration = {
    revision: process.env.VERCEL_GIT_COMMIT_SHA || null,
    modelKeyHash: digest(gatewayKey || ''), connectionKeyHash: digest(process.env.GITHUB_CONNECTION_SECRET || ''),
    version: OPENCHAMBER_VERSION, artifacts: ARTIFACT_TOOLS_VERSION, imageModel: DEFAULT_IMAGE_MODEL,
  };
  const deadline = performance.now() + 540000;
  let lock = await store.lock(channel.id);
  const contended = !lock;
  while (!lock && performance.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, Math.min(500, deadline - performance.now())));
    if (performance.now() < deadline) lock = await store.lock(channel.id);
  }
  if (!lock) throw new CollaborationError('Another workspace operation is still running. Please retry shortly.', 409);
  if (contended) {
    try {
      const { origin, name } = await reuseCompletedRuntime(store, channel.id, portal, configuration, requestedAt);
      return { origin, name };
    }
    finally { await store.unlock(channel.id, lock); }
  }
  const lease = channelLease(store, channel.id, lock);
  let sandbox;
  let settingUp = false;
  try {
    const reused = await reuseCompletedRuntime(store, channel.id, portal, configuration, 0, lease);
    await lease.check();
    if (reused) {
      // Publish a completed join for overlapping waiters, under the same lock.
      // Keep this write outside the probe timer: await it before releasing ownership.
      await store.write(`runtime:${channel.id}`, { ...reused.record, openCompletedAt: Date.now() });
      return { origin: reused.origin, name: reused.name };
    }
    channel = await store.channel({ owner: true }, channel.id);
    const build = JSON.parse(await readFile(new URL('../public/openchamber-build.json', import.meta.url), 'utf8'));
    if (!/^[a-f0-9]{64}$/.test(build.sha256)) throw new Error('Invalid workspace build.');
    let record = await store.read(`runtime:${channel.id}`);
    if (record?.name) {
      // A later failed reopen must not leave a prior completion reusable.
      if (record.provisionFingerprint || record.openCompletedAt) {
        record = { ...record };
        delete record.provisionFingerprint; delete record.openCompletedAt;
        await store.write(`runtime:${channel.id}`, record);
      }
      sandbox = await Sandbox.get({ name: record.name, resume: true });
      await sandbox.extendTimeout(30 * 60 * 1000);
    } else {
      if (!gatewayKey) throw new CollaborationError('Model access is not configured.', 503);
      let personalOnly = false;
      if (channel.repo) {
        const connector = await actorFor(channel.githubUserId);
        personalOnly = !connector.owner;
        await store.requireAdmin(connector);
        await store.channel(connector, channel.id);
      }
      const cloneAuth = channel.repo ? await repoCloneAuth(channel.repo, channel.githubUserId, { personalOnly }) : null;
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
        skills: { paths: ['/opt/teamforge/shared-skills'] },
      };
      await sandbox.asUser('builder').writeFiles([
        { path: '/home/builder/.config/opencode/opencode.json', content: JSON.stringify(config) },
        { path: '/home/builder/TEAMFORGE_CONTEXT.md', content: `# Channel ${channel.name}\n\n${channel.context}\n\nWork in /vercel/sandbox. This repository and conversation are shared with channel members. Inspect existing work before editing. Do not push or deploy without an explicit request.\n` },
        { path: '/home/builder/.config/openchamber/settings.json', content: JSON.stringify({ lastDirectory: '/vercel/sandbox', homeDirectory: '/vercel/sandbox', theme: 'dark' }) },
      ]);
    }
    // Also repair already-created workspaces from the original clone-path layout.
    if (channel.repo && !record.directory) await prepareRepository(sandbox, channel.repo);
    const token = openConnection(record.credential, `runtime:${channel.id}`).token;
    await configureAgentNetwork(sandbox, portal, gatewayKey);
    await provisionArtifactTools(sandbox);
    const origin = sandbox.domain(1024);
    await checked(await sandbox.asUser('root').runCommand({ cmd: 'install', args: ['-d', '-o', 'root', '-g', 'root', '-m', '755', '/opt/teamforge/shared-skills'] }), 'Could not prepare shared skills.');
    await checked(await sandbox.asUser('builder').runCommand({ cmd: 'node', args: ['-e', sharedSkillsConfigScript] }), 'Could not configure shared skills.');
    await checked(await sandbox.runCommand('bash', ['-lc', 'mkdir -p /home/ubuntu/teamforge-staging; chmod 700 /home/ubuntu/teamforge-staging']), 'Could not prepare protected runtime configuration.');
    await sandbox.writeFiles([
      { path: '/home/ubuntu/teamforge-staging/agent-broker.mjs', mode: 0o600, content: await readFile(new URL('./agent-broker.mjs', import.meta.url)) },
      { path: '/home/ubuntu/teamforge-staging/agent-github-cli.mjs', mode: 0o600, content: await readFile(new URL('./agent-github-cli.mjs', import.meta.url)) },
      { path: '/home/ubuntu/teamforge-staging/gateway.mjs', mode: 0o600, content: await readFile(new URL('./channel-gateway.mjs', import.meta.url)) },
      { path: '/home/ubuntu/teamforge-staging/shared-skills.mjs', mode: 0o600, content: await readFile(new URL('./shared-skills.mjs', import.meta.url)) },
      { path: '/home/ubuntu/teamforge-staging/config.json', mode: 0o600, content: JSON.stringify({ channel: channel.id, origin, portal, secret: token, sharedSkills: true }) },
    ]);
    await checked(await sandbox.runCommand('bash', ['-lc', 'set -e; sudo mv /home/ubuntu/teamforge-staging/agent-broker.mjs /root/teamforge/agent-broker.mjs; sudo install -o root -g root -m 755 /home/ubuntu/teamforge-staging/agent-github-cli.mjs /usr/local/bin/teamforge-github; sudo rm /home/ubuntu/teamforge-staging/agent-github-cli.mjs; sudo mv /home/ubuntu/teamforge-staging/gateway.mjs /root/teamforge/gateway.mjs; sudo mv /home/ubuntu/teamforge-staging/shared-skills.mjs /root/teamforge/shared-skills.mjs; sudo mv /home/ubuntu/teamforge-staging/config.json /root/teamforge/config.json; sudo chmod 600 /root/teamforge/*; sudo chown root:root /root/teamforge/*; sudo sysctl -w net.ipv4.ip_unprivileged_port_start=1025 >/dev/null']), 'Could not protect the workspace gateway.');
    await checked(await sandbox.asUser('root').runCommand({ cmd: 'bash', args: ['-lc', `set -e
cd /root/teamforge
version=$(sha256sum gateway.mjs shared-skills.mjs config.json | sha256sum | cut -d ' ' -f 1)
previous=$(cat running-version 2>/dev/null || true)
if [ "$version" != "$previous" ] || ! curl -s --max-time 2 http://127.0.0.1:1024/ >/dev/null; then
  pkill -f '^node /root/teamforge/gateway.mjs$' || true
  nohup node /root/teamforge/gateway.mjs >gateway.log 2>&1 </dev/null &
  printf '%s' "$version" >running-version
fi`], timeoutMs: 10000 }), 'The workspace gateway could not start.');
    await checked(await sandbox.asUser('root').runCommand({ cmd: 'bash', args: ['-lc', `set -e
cd /root/teamforge
version=$(sha256sum agent-broker.mjs config.json | sha256sum | cut -d ' ' -f 1)
previous=$(cat agent-broker-version 2>/dev/null || true)
if [ "$version" != "$previous" ] || ! curl -fs --max-time 2 http://127.0.0.1:1023/health >/dev/null; then
  pkill -f '^node /root/teamforge/agent-broker.mjs$' || true
  nohup node /root/teamforge/agent-broker.mjs >agent-broker.log 2>&1 </dev/null &
  printf '%s' "$version" >agent-broker-version
fi`], timeoutMs: 10000 }), 'The GitHub publishing tool could not start.');
    if (record.repositorySwitch) {
      ({ channel, record } = await recoverRuntimeRepository(store, channel, record, sandbox, lease, { deferRepositoryRecovery, trustApprovals }));
    }
    await checked(await sandbox.asUser('builder').runCommand({ cmd: 'node', args: ['-e', builderContextScript, `Public HTTPS websites are available through your webfetch and websearch tools. Read linked documentation and search for current information when needed.
GitHub publishing uses the connected channel repository. Keep credentials out of files, commands, logs, and messages. Do not run gh auth login or ask the user for a token.
When the user asks to push or open a PR: make and test the requested change, commit it locally, then run teamforge-github publish --branch teamforge/<task-name> --title "<PR title>" --body-file <description-file>. This publishes the branch and opens a draft PR. For only a branch, use teamforge-github push --branch teamforge/<task-name>. Run teamforge-github --help for syntax. Share the returned PR URL in chat.
Publish only after the user requests it. Do not publish secrets, merge PRs, change the default branch, force-push, or use another repository. If no repository is connected, ask the owner to connect one from the channel landing page.
When asked for a downloadable document, presentation, spreadsheet, PDF, or image, create the actual file under the current repository’s outputs folder and validate its format before replying. Return a Markdown link with its absolute workspace path so teammates can open it and use Download. Do not return only generation code or rename plain text to a binary file extension. Keep any temporary generation dependencies outside the repository's dependency files.
Use /opt/teamforge/artifact-tools/teamforge-python for file generation: python-pptx for PPTX, python-docx for DOCX, openpyxl for XLSX, reportlab for PDF, and Pillow for PNG, JPEG, WebP, GIF, TIFF, BMP and ICO. Python standard libraries support CSV, JSON, text, HTML, SVG and ZIP. This isolated toolkit is preinstalled; do not change the project dependencies. Reopen Office files with the corresponding library and verify raster images with Pillow before sharing.
For AI-generated or edited images, use the enabled openchamber_image tool and wait for its completed result before claiming success. Its generated image appears in chat; share the returned file path for download. Use /opt/teamforge/artifact-tools/teamforge-python and Pillow to convert the completed image if another image format is requested. Do not substitute a drawn placeholder for an AI-generated image. If generation fails, report the actual failure. Creating a live Google Sheet or Google Doc requires an authorized Google integration; without one, provide an importable file and clearly state that it has not been uploaded to Google Drive.
`], timeoutMs: 10000 }), 'Could not update connected-tool instructions.');
    if (record.build !== build.sha256) {
      await installFork(sandbox, build, portal);
      record = { ...record, build: build.sha256 };
    }
    await ensureOpenChamber(sandbox);
    await checked(await sandbox.runCommand({ cmd: 'node', args: ['--input-type=module', '-e', 'for(let i=0;i<60;i++){try{const h=await(await fetch("http://127.0.0.1:3000/health")).json(); const gate=await fetch("http://127.0.0.1:1024/"); if(h.isOpenCodeReady&&gate.status===401)process.exit(0)}catch{} await new Promise(r=>setTimeout(r,500))}process.exit(1)'], timeoutMs: 35000 }), 'The agent server is still starting. Reopen the workspace to retry.');
    await configureImageGeneration(sandbox, { enable: !record.imageGenerationConfigured });
    await lease.check();
    record = { ...record, directory: record.directory || '/vercel/sandbox', quietRepositoryMove: true, origin, status: 'ready', imageGenerationConfigured: true, updatedAt: Date.now(),
      openCompletedAt: Date.now(), provisionFingerprint: provisionFingerprint(channel, build, portal, configuration) };
    await store.write(`runtime:${channel.id}`, record);
    return { origin, name: sandbox.name };
  } catch (error) {
    if (settingUp && sandbox) {
      await sandbox.stop().catch(() => {});
      const record = await store.read(`runtime:${channel.id}`);
      if (record) await store.write(`runtime:${channel.id}`, { ...record, status: 'failed' });
    }
    throw error;
  } finally {
    if (sandbox) await repositorySession(sandbox, { action: 'unpause' }).catch(() => {});
    lease.close(); await store.unlock(channel.id, lock);
  }
}

export async function recoverRuntimeRepository(store, channel, record, sandbox, lease, { deferRepositoryRecovery = false, trustApprovals = {} } = {}) {
  await ensureOpenChamber(sandbox);
  if (deferRepositoryRecovery) return { channel, record };
  return finishRepositorySwitch(store, channel, record, sandbox, lease, repositorySession, trustApprovals);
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
  let paused = await maintenance('1');
  for (let attempt = 0; paused.status === 409 && attempt < 40; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 500));
    paused = await maintenance('1');
  }
  if (!paused.ok) throw new Error('Workspace requests are still finishing. Retry shortly.');
  await requireIdle();
  const current = '/opt/teamforge/current';
  const oldCli = fs.existsSync(current) ? current + '/node_modules/.bin/openchamber' : '/opt/teamforge/node_modules/.bin/openchamber';
  if (fs.existsSync(oldCli)) cp.execFileSync('runuser', ['-u', 'builder', '--', 'env', 'HOME=/home/builder', oldCli, 'stop', '--port', '3000'], {stdio: 'ignore', timeout: 60000});
  fs.rmSync(current + '.next', {force: true});
  fs.symlinkSync(destination, current + '.next');
  fs.renameSync(current + '.next', current);
  cp.execFileSync('runuser', ['-u', 'builder', '--', 'env', 'HOME=/home/builder', 'TEAMFORGE_QUIET_SESSION_MOVE=1', current + '/node_modules/.bin/openchamber', 'serve', '--port', '3000', '--host', '127.0.0.1'], {stdio: 'ignore', timeout: 60000});
  } finally { await maintenance('0'); }
})().catch(error => { console.error(error.message); process.exit(1); });
`;
  await checked(await sandbox.asUser('root').runCommand({ cmd: 'node', args: ['-e', script, portal, build.sha256], timeoutMs: 360000 }), 'Workspace upgrade failed. Existing files are preserved; retry when the agent is idle.');
}
