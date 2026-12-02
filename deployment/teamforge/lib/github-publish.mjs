import { z } from 'zod';
import { getGithubConnection } from './github-connection.mjs';
import { validateRepoBinding } from './repo-binding.mjs';

const maxBytes = 1024 * 1024;
const sha = z.string().regex(/^[a-f0-9]{40}$/i).transform(value => value.toLowerCase());
const mode = z.enum(['100644', '100755']).default('100644');
const file = z.union([
  z.object({ path: z.string().min(1).max(512), content: z.string().max(4 * Math.ceil(maxBytes / 3)), mode }).strict(),
  z.object({ path: z.string().min(1).max(512), delete: z.literal(true), mode }).strict(),
]);
const payload = z.object({
  action: z.enum(['push', 'pr']).default('push'),
  branch: z.string().regex(/^teamforge\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/),
  baseSha: sha,
  message: z.string().trim().min(1).max(4000).optional(),
  files: z.array(file).max(100).default([]),
  title: z.string().trim().min(1).max(256).optional(),
  body: z.string().max(32000).default(''),
  draft: z.literal(true).optional(),
}).strict();

class PublishError extends Error {
  constructor(message, status = 400, code = 'github_publish_invalid') {
    super(message); this.status = status; this.code = code;
  }
}
const conflict = () => new PublishError('The branch moved or GitHub rejected the update. Fetch its current HEAD and retry without force.', 409, 'github_publish_conflict');
const reconnect = () => new PublishError('Reconnect GitHub with repository Contents and Pull requests write permissions. The read-only App connection cannot publish.', 403, 'github_publish_permissions');
const unavailable = () => new PublishError('GitHub could not complete publishing. Check the branch before retrying.', 502, 'github_publish_unavailable');

function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) throw unavailable();
  return result.data;
}

// Match recognizable credential shapes, not ordinary words such as "token".
// Do not include a match or its surrounding content in the public error.
function rejectSecrets(text) {
  if (/\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{50,}\b|\bsk-(?:proj|ant)-[A-Za-z0-9_-]{32,}|-----(?:BEGIN|END) (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/.test(text)) {
    throw new PublishError('Publishing was blocked because the content contains a recognizable credential or private key. Remove it before retrying.', 400, 'github_publish_secret');
  }
}

function validateInput(input) {
  const result = payload.safeParse(input);
  if (!result.success) throw new PublishError('Use push or pr, a teamforge/<slug> branch, a full base SHA, and at most 100 regular files. PRs must be drafts.');
  const value = result.data;
  if (value.branch.includes('..') || value.branch.endsWith('.') || value.branch.toLowerCase().endsWith('.lock')) throw new PublishError('Choose a valid teamforge/<slug> branch.');
  if (value.files.length && !value.message) throw new PublishError('Provide a commit message.');
  if (value.action === 'push' && !value.files.length) throw new PublishError('Provide files to push.');
  if (value.action === 'pr' && !value.title) throw new PublishError('Provide a pull request title.');
  for (const text of [value.branch, value.message ?? '', value.title ?? '', value.body]) rejectSecrets(text);
  const paths = new Set();
  let bytes = 0;
  for (const entry of value.files) {
    rejectSecrets(entry.path);
    const parts = entry.path.split('/');
    const forbidden = parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part)
      || /^(?:\.git|\.gitconfig|\.git-credentials|\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.vercel|\.netrc|_netrc|\.npmrc|\.pypirc|credentials(?:\..*)?|secrets?(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$/i.test(part)
      || /\.(?:pem|key|p12|pfx|keystore)$/i.test(part) || /^service[-_]account.*\.json$/i.test(part));
    if (forbidden || /[\\:\x00-\x1f\x7f]/.test(entry.path) || paths.has(entry.path)) throw new PublishError('Files must have unique relative paths without traversal, Git metadata, or credential files.');
    paths.add(entry.path);
    if (entry.delete) continue;
    const decoded = Buffer.from(entry.content, 'base64');
    if (decoded.toString('base64') !== entry.content) throw new PublishError('File contents must be canonical base64.');
    bytes += decoded.length;
    if (bytes > maxBytes) throw new PublishError('Publish at most 1 MiB of decoded file content per request.', 413);
    rejectSecrets(decoded.toString('utf8'));
  }
  for (const path of paths) {
    const segments = path.split('/');
    while (segments.pop() && segments.length) {
      if (paths.has(segments.join('/'))) throw new PublishError('A file and its child paths cannot be published together.');
    }
  }
  return value;
}

function githubApi(repo, token, fetchImpl) {
  const root = `https://api.github.com/repos/${repo.split('/').map(encodeURIComponent).join('/')}`;
  return async (path, { method = 'GET', body, missing = false } = {}) => {
    let response;
    try {
      response = await fetchImpl(root + path, {
        method, redirect: 'error', signal: AbortSignal.timeout(15000),
        headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json',
          'content-type': 'application/json', 'user-agent': 'teamforge-publish', 'X-GitHub-Api-Version': '2026-03-10' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { throw unavailable(); }
    if (missing && response.status === 404) return null;
    if ([401, 403, 404].includes(response.status)) throw reconnect();
    if ([409, 422].includes(response.status)) throw conflict();
    if (!response.ok) throw unavailable();
    try { return await response.json(); } catch { throw unavailable(); }
  };
}

const branchSchema = z.object({ name: z.string(), protected: z.boolean(), commit: z.object({ sha }) });
async function getBranch(api, name, missing = false) {
  const result = await api(`/branches/${encodeURIComponent(name)}`, { missing });
  if (result === null) return null;
  const branch = parse(branchSchema, result);
  if (branch.name !== name) throw unavailable();
  return branch;
}

const pullSchema = z.object({
  number: z.number().int().positive(), draft: z.boolean(), state: z.literal('open'),
  head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
  base: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }) }),
});
async function findPull(api, repo, branch, base) {
  const query = new URLSearchParams({ state: 'open', head: `${repo.split('/')[0]}:${branch}`, base, per_page: '100' });
  const rows = parse(z.array(pullSchema), await api(`/pulls?${query}`));
  if (rows.some(row => row.head.ref !== branch || row.base.ref !== base || row.head.repo.full_name.toLowerCase() !== repo.toLowerCase() || row.base.repo.full_name.toLowerCase() !== repo.toLowerCase())) throw unavailable();
  if (rows.length > 1 || rows.some(row => !row.draft)) throw new PublishError('This branch already has a non-draft or ambiguous pull request. Use another teamforge branch.', 409, 'github_publish_conflict');
  return rows[0] ?? null;
}

async function pushFiles(api, input, existing) {
  const parent = parse(z.object({ sha, tree: z.object({ sha }) }), await api(`/git/commits/${input.baseSha}`));
  if (parent.sha !== input.baseSha) throw unavailable();
  const tree = [];
  for (const entry of input.files) {
    const item = { path: entry.path, mode: entry.mode, type: 'blob', sha: null };
    if (!entry.delete) {
      const blob = parse(z.object({ sha }), await api('/git/blobs', { method: 'POST', body: { encoding: 'base64', content: entry.content } }));
      item.sha = blob.sha;
    }
    tree.push(item);
  }
  const savedTree = parse(z.object({ sha }), await api('/git/trees', { method: 'POST', body: { base_tree: parent.tree.sha, tree } }));
  const commit = parse(z.object({ sha }), await api('/git/commits', { method: 'POST', body: { message: input.message, tree: savedTree.sha, parents: [input.baseSha] } }));
  const ref = `refs/heads/${input.branch}`;
  const result = existing
    ? await api(`/git/refs/heads/${encodeURIComponent(input.branch)}`, { method: 'PATCH', body: { sha: commit.sha, force: false } })
    : await api('/git/refs', { method: 'POST', body: { ref, sha: commit.sha } });
  const updated = parse(z.object({ ref: z.string(), object: z.object({ type: z.literal('commit'), sha }) }), result);
  if (updated.ref !== ref || updated.object.sha !== commit.sha) throw unavailable();
  return commit.sha;
}

export async function publishGithub(channel, input, { fetchImpl = fetch, getConnection = getGithubConnection } = {}) {
  const value = validateInput(input);
  let repo;
  try { repo = validateRepoBinding({ repo: channel?.repo }).repo; }
  catch { throw new PublishError('Connect a repository in the allowed HomeGame organization before publishing.', 403, 'github_publish_repository'); }
  if (repo.split('/').some(part => part === '.' || part === '..')) throw new PublishError('Connect a valid repository before publishing.', 403, 'github_publish_repository');
  if (!channel.githubUserId) throw reconnect();
  let connection;
  try { connection = await getConnection(channel.githubUserId); } catch { throw reconnect(); }
  const credential = z.object({ token: z.string().min(1) }).safeParse(connection);
  if (!credential.success) throw reconnect();
  const api = githubApi(repo, credential.data.token, fetchImpl);
  const metadata = parse(z.object({ full_name: z.string(), default_branch: z.string().min(1), permissions: z.object({ push: z.boolean() }).optional() }), await api(''));
  if (metadata.full_name.toLowerCase() !== repo.toLowerCase()) throw new PublishError('The connected repository identity changed. Reconnect its channel binding.', 403, 'github_publish_repository');
  if (metadata.permissions?.push !== true) throw reconnect();
  if (value.branch === metadata.default_branch) throw new PublishError('Publishing directly to the default branch is not allowed.', 403, 'github_publish_protected');
  const existing = await getBranch(api, value.branch, true);
  if (existing?.protected) throw new PublishError('This branch is protected. Choose another teamforge branch.', 403, 'github_publish_protected');
  const base = existing ?? await getBranch(api, metadata.default_branch);
  if (base.commit.sha !== value.baseSha) {
    if (existing) throw new PublishError('baseSha must match the current target branch HEAD. Check the published branch before retrying.', 409, 'github_publish_conflict');
    const comparison = await api(`/compare/${value.baseSha}...${base.commit.sha}`, { missing: true });
    const ancestry = z.object({ status: z.enum(['ahead', 'identical']), base_commit: z.object({ sha }), merge_base_commit: z.object({ sha }) }).safeParse(comparison);
    if (!ancestry.success || ancestry.data.base_commit.sha !== value.baseSha || ancestry.data.merge_base_commit.sha !== value.baseSha) {
      throw new PublishError('The proposed base is not an ancestor of the default branch. Start from the connected repository default branch.', 409, 'github_publish_conflict');
    }
  }
  if (!existing && !value.files.length) throw new PublishError('An empty PR request requires an existing published branch.', 409, 'github_publish_conflict');
  const pull = value.action === 'pr' ? await findPull(api, repo, value.branch, metadata.default_branch) : null;
  const commit = value.files.length ? await pushFiles(api, value, existing) : value.baseSha;
  const result = { branch: value.branch, commit };
  if (value.action === 'push') return result;
  try {
    const saved = pull
      ? await api(`/pulls/${pull.number}`, { method: 'PATCH', body: { title: value.title, body: value.body } })
      : await api('/pulls', { method: 'POST', body: { title: value.title, body: value.body, head: value.branch, base: metadata.default_branch, draft: true } });
    const pr = parse(pullSchema, saved);
    if (!pr.draft || pr.head.ref !== value.branch || pr.base.ref !== metadata.default_branch
      || pr.head.repo.full_name.toLowerCase() !== repo.toLowerCase() || pr.base.repo.full_name.toLowerCase() !== repo.toLowerCase()) throw unavailable();
    return { ...result, prUrl: `https://github.com/${repo}/pull/${pr.number}` };
  } catch (error) {
    const safe = error instanceof PublishError ? error : unavailable();
    safe.branch = result.branch; safe.commit = result.commit;
    throw safe;
  }
}
