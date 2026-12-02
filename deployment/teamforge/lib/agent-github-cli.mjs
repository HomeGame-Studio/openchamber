#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify, parseArgs } from 'node:util';

const execute = promisify(execFile);
const endpoint = 'http://127.0.0.1:1023/github';
const limit = 1024 * 1024;
const sha = value => String(value) === value && /^[a-f0-9]{40}$/.test(value);
const branchName = value => String(value) === value && /^teamforge\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(value)
  && !value.includes('..') && !value.endsWith('.') && !value.toLowerCase().endsWith('.lock');
const usage = `Usage:
  teamforge-github push --branch teamforge/<slug> [--message <message>]
  teamforge-github publish --branch teamforge/<slug> --title <title> [--body-file <file>] [--message <message>]

Run inside the bound repository. Commit all changes first, including new files.
Only committed HEAD is published. Publish creates or updates a draft pull request.
Use the same --branch for subsequent updates. Put a PR body file outside the worktree.
Success writes JSON containing branch, commit, and prUrl. No credentials are needed.
`;

async function git(cwd, args, encoding = 'utf8') {
  try {
    const result = await execute('git', ['--no-pager', '--literal-pathspecs', ...args], {
      cwd, encoding, maxBuffer: limit, timeout: 30000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_REPLACE_OBJECTS: '1' },
    });
    return result.stdout;
  } catch {
    // Git stderr can contain repository configuration or file contents.
    throw new Error(`Could not read Git ${args[0]}. Check the repository and committed history; files must fit within 1 MiB.`);
  }
}

async function clean(cwd) {
  if (await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])) {
    throw new Error('Working tree is dirty. Review git status, stage the intended files, and commit them before publishing.');
  }
}

async function firstBase(cwd) {
  try { return (await git(cwd, ['rev-parse', '--verify', 'refs/remotes/origin/HEAD^{commit}'])).trim(); }
  catch {
    const candidates = [];
    for (const name of ['main', 'master']) {
      try { candidates.push((await git(cwd, ['rev-parse', '--verify', `refs/remotes/origin/${name}^{commit}`])).trim()); }
      catch { /* The other conventional default may exist. */ }
    }
    if (candidates.length === 1) return candidates[0];
    throw new Error('Cannot identify the original origin default branch. Set origin/HEAD with git remote set-head origin <default-branch>, then retry.');
  }
}

async function stateFrom(path) {
  let raw;
  try { raw = await readFile(path, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return { version: 1, branches: {} }; throw new Error('Cannot read publish state; no request was sent.'); }
  try {
    const state = JSON.parse(raw);
    if (state.version !== 1 || !state.branches || Object.getPrototypeOf(state.branches) !== Object.prototype) throw new Error();
    for (const [branch, entry] of Object.entries(state.branches)) {
      if (!branchName(branch) || !entry || !sha(entry.localHead) || !sha(entry.remoteHead)) throw new Error();
    }
    return state;
  } catch { throw new Error('Publish state is invalid. Recover .git/teamforge-publish.json before retrying; no request was sent.'); }
}

async function treeEntry(cwd, commit, path) {
  const raw = await git(cwd, ['ls-tree', '-z', '--full-tree', commit, '--', path]);
  if (!raw) return null;
  const tab = raw.indexOf('\t');
  const [mode, type, object] = raw.slice(0, tab).split(' ');
  if (raw.slice(tab + 1, -1) !== path || type !== 'blob' || !['100644', '100755'].includes(mode) || !sha(object)) {
    throw new Error('Publishing symlinks or submodules is unsupported. Commit regular files only.');
  }
  return { mode, object };
}

async function changedFiles(cwd, anchor, head) {
  const raw = await git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-status', '-z', anchor, head, '--']);
  const entries = raw ? raw.slice(0, -1).split('\0') : [];
  if (entries.length % 2 || entries.length > 200) throw new Error('Publish at most 100 changed files at a time.');
  const files = [];
  let bytes = 0;
  for (let i = 0; i < entries.length; i += 2) {
    const [status, path] = entries.slice(i, i + 2);
    if (!['A', 'M', 'D', 'T'].includes(status) || !path || path.length > 512 || /[\x00-\x1f\x7f\\]/.test(path)
      || path.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('Unsupported changed file path or Git change type.');
    }
    // Inspect both sides, including removals and type changes.
    if (status !== 'A') await treeEntry(cwd, anchor, path);
    if (status === 'D') { files.push({ path, delete: true }); continue; }
    const entry = await treeEntry(cwd, head, path);
    if (!entry) throw new Error('A changed file is missing from committed HEAD.');
    const content = await git(cwd, ['show', '--no-ext-diff', '--no-textconv', entry.object], 'buffer');
    bytes += content.length;
    if (bytes > limit) throw new Error('Changed files exceed the 1 MiB publish limit. Split the work into smaller commits and publishes.');
    files.push({ path, content: content.toString('base64'), mode: entry.mode });
  }
  return files;
}

// This file is installed as a standalone, root-owned executable. Tests inject
// fetch at the HTTP boundary; CLI arguments and environment cannot change the URL.
export async function main(argv = process.argv.slice(2), { cwd = process.cwd(), fetchImpl = fetch, stdout = process.stdout } = {}) {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, strict: true, options: {
    branch: { type: 'string' }, title: { type: 'string' }, 'body-file': { type: 'string' }, message: { type: 'string' }, help: { type: 'boolean' },
  } });
  if (values.help) { stdout.write(usage); return; }
  if (positionals.length !== 1 || !['push', 'publish'].includes(positionals[0])) throw new Error('Choose push or publish. Run teamforge-github --help for usage.');
  const branch = values.branch;
  if (!branchName(branch)) throw new Error('--branch must be teamforge/<slug>, using letters, numbers, dots, hyphens, or underscores.');
  const action = positionals[0] === 'publish' ? 'pr' : 'push';
  const title = values.title?.trim();
  if (action === 'pr' && (!title || title.length > 256)) throw new Error('Publish requires --title with 1 to 256 characters.');
  if (values.message !== undefined && (!values.message.trim() || values.message.length > 4000)) throw new Error('--message must contain 1 to 4,000 characters.');
  let body = '';
  if (values['body-file']) {
    const file = await open(resolve(cwd, values['body-file']), 'r');
    try {
      const info = await file.stat();
      if (!info.isFile() || info.size > 65536) throw new Error('--body-file must be a regular file no larger than 64 KiB.');
      body = await file.readFile('utf8');
      if (body.length > 32000) throw new Error('PR body is limited to 32,000 characters.');
    } finally { await file.close(); }
  }
  const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trimEnd();
  const directory = (await git(root, ['rev-parse', '--absolute-git-dir'])).trimEnd();
  const statePath = join(directory, 'teamforge-publish.json');
  const lockPath = join(directory, 'teamforge-publish.lock');
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch { throw new Error('Publish lock exists or is not writable. If no publish is running, remove .git/teamforge-publish.lock and retry.'); }
  try {
    await clean(root);
    const localHead = (await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    if (!sha(localHead)) throw new Error('GitHub publishing requires a SHA-1 Git repository.');
    const state = await stateFrom(statePath);
    const previous = state.branches[branch];
    const anchor = previous?.localHead ?? await firstBase(root);
    const baseSha = previous?.remoteHead ?? anchor;
    if (!sha(anchor) || !sha(baseSha)) throw new Error('Invalid publish base commit.');
    const files = await changedFiles(root, anchor, localHead);
    if (!files.length && (action === 'push' || !previous)) throw new Error('No committed file changes to publish. Use publish on an existing published branch to create or update its draft PR.');
    const message = values.message?.trim() || (await git(root, ['log', '-1', '--format=%s', localHead])).trim() || 'Update workspace';
    if (message.length > 4000) throw new Error('Commit subject exceeds 4,000 characters. Supply a shorter --message.');
    const remote = (await git(root, ['remote', 'get-url', 'origin'])).trim();
    const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?$/.exec(remote);
    if (!match) throw new Error('Restore this checkout’s GitHub origin before publishing.');
    const request = { action, branch, baseSha, message, files, repository: match[1] };
    if (action === 'pr') Object.assign(request, { title, body, draft: true });
    const payload = JSON.stringify(request);
    if (Buffer.byteLength(payload) > 2 * limit) throw new Error('Encoded publish request exceeds 2 MiB. Split the work into smaller commits and publishes.');
    await clean(root);
    if ((await git(root, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim() !== localHead) throw new Error('HEAD changed while preparing the publish. Retry from a stable committed HEAD.');
    let response;
    try {
      response = await fetchImpl(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: payload, redirect: 'error', signal: AbortSignal.timeout(200000) });
    } catch { throw new Error('GitHub broker request failed. Remote outcome may be uncertain; check the branch before retrying. Local publish state is unchanged.'); }
    let result;
    try { result = await response.json(); } catch { throw new Error('GitHub broker returned invalid JSON. Check the remote branch before retrying.'); }
    const partial = !response.ok && action === 'pr' && result?.branch === branch && sha(result.commit);
    if (!response.ok && !partial) throw new Error(`GitHub broker rejected publish (HTTP ${response.status}). Local publish state is unchanged; check branch permissions or conflicts before retrying.`);
    if (result?.branch !== branch || !sha(result.commit) || (!partial && action === 'pr' && (String(result.prUrl) !== result.prUrl || !/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(result.prUrl)))) {
      throw new Error('GitHub broker returned an invalid result. Check the remote branch before retrying; local publish state is unchanged.');
    }
    state.branches[branch] = { localHead, remoteHead: result.commit };
    const temporary = statePath + '.' + randomUUID() + '.tmp';
    try {
      await open(temporary, 'wx', 0o600).then(async file => { try { await file.writeFile(JSON.stringify(state) + '\n'); await file.sync(); } finally { await file.close(); } });
      await rename(temporary, statePath);
    } catch {
      throw new Error(`Remote publish succeeded at ${result.commit}, but local state could not be saved. Recover the branch's localHead=${localHead} and remoteHead=${result.commit} before retrying.`);
    } finally { await unlink(temporary).catch(() => {}); }
    if (partial) throw new Error(`Branch pushed at ${result.commit}, but the draft PR failed (HTTP ${response.status}). Publish state was saved; rerun publish to retry the PR without pushing the files again.`);
    const output = { branch, commit: result.commit, prUrl: result.prUrl ?? null };
    stdout.write(JSON.stringify(output) + '\n');
    return output;
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch(error => {
    process.stderr.write(JSON.stringify({ error: error.message }) + '\n');
    process.exitCode = 1;
  });
}
