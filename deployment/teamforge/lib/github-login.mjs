import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveGithubConnection } from './github-connection.mjs';

const exec = promisify(execFile);
export async function loginWithGithubCli(req, res, userId) {
  const directory = await mkdtemp(join(tmpdir(), 'teamforge-github-login-'));
  const binary = process.env.VERCEL ? join(process.cwd(), 'bin/gh') : 'gh';
  const env = { ...process.env, GH_CONFIG_DIR: directory, GH_BROWSER: 'true', BROWSER: 'true', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' };
  delete env.GH_TOKEN; delete env.GITHUB_TOKEN;
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/x-ndjson');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  const send = (event) => { if (!res.destroyed) res.write(`${JSON.stringify(event)}\n`); };
  let child;
  let timer;
  let heartbeat;
  try {
    send({ type: 'starting' });
    child = spawn(binary, ['auth', 'login', '--hostname', 'github.com', '--git-protocol', 'https', '--web', '--insecure-storage', '--clipboard=false'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.end('\n');
    let output = '';
    let sentCode = false;
    const observe = (chunk) => {
      output = (output + chunk.toString()).slice(-8000);
      const code = output.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
      if (code && !sentCode) { sentCode = true; send({ type: 'device', code: code[1], url: 'https://github.com/login/device' }); }
    };
    child.stdout.on('data', observe);
    child.stderr.on('data', observe);
    timer = setTimeout(() => child.kill('SIGTERM'), 240000);
    heartbeat = setInterval(() => send({ type: 'waiting' }), 10000);
    const onClose = () => child.kill('SIGTERM');
    res.on('close', onClose);
    const exit = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    res.off('close', onClose);
    if (exit !== 0) throw new Error('GitHub sign-in was not completed. Please connect again.');
    const { stdout } = await exec(binary, ['auth', 'token', '--hostname', 'github.com'], { env, timeout: 10000 });
    const token = stdout.trim();
    const response = await fetch('https://api.github.com/user', { headers: { authorization: `Bearer ${token}`, 'user-agent': 'teamforge' }, signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('GitHub did not confirm the signed-in account.');
    const user = await response.json();
    await saveGithubConnection(userId, { token, login: user.login, connectedAt: new Date().toISOString() });
    send({ type: 'complete', login: user.login });
  } catch (error) {
    send({ type: 'error', error: error.code === 'ENOENT' ? 'GitHub sign-in is temporarily unavailable. Please retry shortly.' : 'GitHub sign-in did not finish. Please try again and approve the code in GitHub.' });
  } finally {
    clearTimeout(timer); clearInterval(heartbeat);
    child?.kill('SIGTERM');
    await rm(directory, { recursive: true, force: true });
    res.end();
  }
}
