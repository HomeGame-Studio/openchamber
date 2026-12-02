import { z } from 'zod';
import { Sandbox } from '@vercel/sandbox';
import { repoCloneAuth } from './github-app.mjs';
import { repositoryCredentialCleanupScript, repositoryLayoutScript } from './channel-runtime.mjs';

export function parseAgentEvents(output) {
  const events = [];
  const text = [];
  let sessionId = null;
  for (const line of String(output || '').split('\n')) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (z.string().regex(/^ses_[A-Za-z0-9_-]+$/).safeParse(event.sessionID).success) sessionId = event.sessionID;
    if (event.type === 'text' && z.string().safeParse(event.part?.text).success) text.push(event.part.text);
    if (event.type === 'tool_use') {
      const tool = String(event.part?.tool || 'tool').slice(0, 40);
      const title = String(event.part?.state?.title || tool).slice(0, 180);
      events.push({ tool, title, status: event.part?.state?.status || 'running' });
    }
    if (event.type === 'error') events.push({ tool: 'error', title: String(event.error?.message || event.error || 'Agent error').slice(0, 180), status: 'failed' });
  }
  return { summary: text.join('\n').trim().slice(-16000), events: events.slice(-20), sessionId };
}

async function ensureOpenCode(sandbox) {
  const found = await sandbox.runCommand('bash', ['-lc', 'command -v opencode || true']);
  const path = (await found.stdout()).trim();
  if (path) return path;
  const install = await sandbox.runCommand('bash', ['-lc', 'set -o pipefail; curl -fsSL https://opencode.ai/install | bash']);
  if (install.exitCode !== 0) throw new Error('Could not install OpenCode in the sandbox.');
  return '/home/vercel-sandbox/.opencode/bin/opencode';
}

export async function startSandboxRun(run, binding, parent = null, files = []) {
  const gateway = process.env.AI_GATEWAY_API_KEY;
  if (!gateway) throw new Error('Coding agents need an AI Gateway key.');
  const cloneAuth = parent ? null : await repoCloneAuth(binding.repo, binding.githubUserId);
  const sandbox = parent
    ? await Sandbox.get({ name: parent.sandboxName, resume: true })
    : await Sandbox.create({
      name: `teamforge-${run.id.slice(4)}`,
      source: { type: 'git', url: `https://github.com/${binding.repo}.git`, ...(cloneAuth || {}), depth: 1 },
      timeout: 30 * 60 * 1000,
      resources: { vcpus: 2 },
      snapshotExpiration: 24 * 60 * 60 * 1000,
    });
  try {
    const layout = await sandbox.asUser('root').runCommand('node', ['-e', repositoryLayoutScript, `${sandbox.cwd}/${binding.repo.split('/')[1]}`, '/vercel/sandbox']);
    if (layout.exitCode !== 0) throw new Error('Could not locate the repository safely.');
    const cleanup = await sandbox.asUser('root').runCommand('node', ['-e', repositoryCredentialCleanupScript, '/vercel/sandbox', `https://github.com/${binding.repo}.git`]);
    if (cleanup.exitCode !== 0) throw new Error('Could not remove repository credentials before starting the agent.');
    const binary = await ensureOpenCode(sandbox);
    const config = {
      $schema: 'https://opencode.ai/config.json',
      enabled_providers: ['vercel'],
      provider: { vercel: { models: { [run.model]: {} } } },
      model: `vercel/${run.model}`,
    };
    await sandbox.fs.mkdir('/home/vercel-sandbox/.config/opencode', { recursive: true });
    await sandbox.fs.writeFile('/home/vercel-sandbox/.config/opencode/opencode.json', JSON.stringify(config));
    await sandbox.update({ networkPolicy: {
      allow: {
        'ai-gateway.vercel.sh': [{ transform: [{ headers: { 'x-api-key': gateway } }] }],
        'registry.npmjs.org': [],
        'models.dev': [],
      },
    } });
    const attachmentPaths = [];
    if (files.length) {
      await sandbox.fs.mkdir('/tmp/teamforge-attachments', { recursive: true });
      for (const file of files) {
        const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, '_');
        const path = `/tmp/teamforge-attachments/${file.id}-${safeName}`;
        await sandbox.fs.writeFile(path, Buffer.from(file.base64, 'base64'));
        attachmentPaths.push(path);
      }
    }
    const prompt = `Work on this repository in the isolated sandbox. Do the task, inspect files, make focused edits, and run relevant tests. Do not push, deploy, or access credentials. Report what changed and what remains.\n\nChannel context:\n${binding.context || '(none)'}\n\nAttached files (provided by the user; inspect them as needed):\n${attachmentPaths.join('\n') || '(none)'}\n\nTask from ${run.authorName}:\n${run.prompt}`;
    const taskFile = `/tmp/${run.id}.md`;
    await sandbox.fs.writeFile(taskFile, prompt);
    const command = await sandbox.runCommand({
      cmd: binary,
      args: ['run', '--format', 'json', '--auto', '--agent', 'build', '--model', `vercel/${run.model}`, '--dir', '/vercel/sandbox', ...(parent?.sessionId ? ['--session', parent.sessionId] : []), '--file', taskFile, 'Carry out the attached Teamforge task.'],
      cwd: '/vercel/sandbox',
      detached: true,
      timeoutMs: 25 * 60 * 1000,
    });
    return { sandboxName: sandbox.name, commandId: command.cmdId };
  } catch (error) {
    await sandbox.stop().catch(() => {});
    throw error;
  }
}

async function readCommandLog(command) {
  let stdout = '';
  let stderr = '';
  const signal = AbortSignal.timeout(1500);
  try {
    for await (const entry of command.logs({ signal })) {
      if (entry.stream === 'stdout') stdout = (stdout + entry.data).slice(-500000);
      else stderr = (stderr + entry.data).slice(-20000);
    }
  } catch (error) {
    if (error.name !== 'TimeoutError' && error.name !== 'AbortError') throw error;
  }
  return { stdout, stderr };
}

export async function inspectSandboxRun(run) {
  const sandbox = await Sandbox.get({ name: run.sandboxName, resume: false });
  if (sandbox.status === 'failed' || sandbox.status === 'aborted') return { status: 'failed', error: 'The coding sandbox stopped unexpectedly.' };
  if (sandbox.status === 'stopped') return { status: 'failed', error: 'The coding sandbox expired before its results were collected.' };
  const command = await sandbox.getCommand(run.commandId);
  const { stdout, stderr } = await readCommandLog(command);
  const parsed = parseAgentEvents(stdout);
  let exitCode = command.exitCode;
  if (exitCode === null) {
    try { exitCode = (await command.wait({ signal: AbortSignal.timeout(300) })).exitCode; }
    catch (error) { if (error.name !== 'TimeoutError' && error.name !== 'AbortError') throw error; }
  }
  if (exitCode === null) return { status: 'running', ...parsed };
  if (exitCode !== 0) return { status: 'failed', ...parsed, error: stderr.slice(-1000) || 'OpenCode stopped before completing the run.' };
  const intent = await sandbox.runCommand('git', ['add', '-N', '.']);
  if (intent.exitCode !== 0) throw new Error('Could not inspect the agent changes.');
  const diff = await sandbox.runCommand('git', ['diff', '--binary', 'HEAD']);
  const status = await sandbox.runCommand('git', ['status', '--short']);
  const fullDiff = await diff.stdout();
  const files = (await status.stdout()).slice(0, 5000);
  await sandbox.stop().catch(() => {});
  return { status: 'complete', ...parsed, diff: fullDiff.slice(0, 750000), diffTruncated: fullDiff.length > 750000, files };
}

export async function abortSandboxRun(run) {
  if (!run.sandboxName || !run.commandId) return;
  const sandbox = await Sandbox.get({ name: run.sandboxName, resume: false });
  if (sandbox.status !== 'running') return;
  const command = await sandbox.getCommand(run.commandId);
  await command.kill('SIGTERM').catch(() => {});
  await sandbox.stop().catch(() => {});
}
