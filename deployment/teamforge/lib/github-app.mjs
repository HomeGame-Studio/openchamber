import { createSign } from 'node:crypto';
import { getGithubConnection } from './github-connection.mjs';

const api = 'https://api.github.com';

export function githubAppConfigured() {
  return Boolean(process.env.GITHUB_APP_ID && process.env.GITHUB_APP_PRIVATE_KEY && process.env.GITHUB_APP_SLUG);
}

export function githubInstallUrl() {
  const slug = process.env.GITHUB_APP_SLUG || '';
  return githubAppConfigured() && /^[a-z0-9-]+$/i.test(slug)
    ? `https://github.com/apps/${slug}/installations/new`
    : null;
}

export function createAppJwt(now = Date.now()) {
  if (!githubAppConfigured()) throw new Error('GitHub App is not configured.');
  const issued = Math.floor(now / 1000);
  const encoded = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const content = `${encoded({ alg: 'RS256', typ: 'JWT' })}.${encoded({ iat: issued - 60, exp: issued + 540, iss: process.env.GITHUB_APP_ID })}`;
  const signer = createSign('RSA-SHA256');
  signer.update(content);
  signer.end();
  const key = process.env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, '\n');
  return `${content}.${signer.sign(key).toString('base64url')}`;
}

async function githubRequest(path, { token, method = 'GET', body } = {}) {
  const options = { method, headers: { accept: 'application/vnd.github+json', 'user-agent': 'teamforge-repo-agent' }, signal: AbortSignal.timeout(12000) };
  if (token) options.headers.authorization = `Bearer ${token}`;
  if (body) { options.headers['content-type'] = 'application/json'; options.body = JSON.stringify(body); }
  const response = await fetch(`${api}${path}`, options);
  if (response.status === 404) return null;
  if (!response.ok) {
    const error = new Error(`GitHub returned ${response.status} while checking repository access.`);
    error.status = response.status;
    throw error;
  }
  return response.json();
}

function authorizationRequired(message, code = 'github_authorization_required', url = githubInstallUrl()) {
  const error = new Error(message);
  error.code = code;
  error.installUrl = url;
  return error;
}

export function githubManageUrl(installation, owner = process.env.TEAMFORGE_ALLOWED_REPO_OWNER || 'HomeGame-Studio') {
  return installation?.id && Number.isSafeInteger(Number(installation.id))
    ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/installations/${installation.id}`
    : null;
}

export async function orgInstallation(owner = process.env.TEAMFORGE_ALLOWED_REPO_OWNER || 'HomeGame-Studio') {
  if (!githubAppConfigured()) return null;
  const installation = await githubRequest(`/orgs/${encodeURIComponent(owner)}/installation`, { token: createAppJwt() });
  return installation?.account?.login?.toLowerCase() === owner.toLowerCase() ? installation : null;
}

export async function repoCloneAuth(repo, userId, { personalOnly = false } = {}) {
  const [owner, name] = repo.split('/');
  const allowedOwner = process.env.TEAMFORGE_ALLOWED_REPO_OWNER || 'HomeGame-Studio';
  if (!owner || !name || owner.toLowerCase() !== allowedOwner.toLowerCase() || !/^[A-Za-z0-9_.-]{1,100}$/.test(name)) throw new Error('Repository is outside the allowed organization.');
  let publicRepo;
  try { publicRepo = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`); }
  catch (error) { if (!githubAppConfigured()) throw error; }
  if (publicRepo && !publicRepo.private && publicRepo.full_name?.toLowerCase() === repo.toLowerCase()) return null;
  const connection = await getGithubConnection(userId);
  if (connection) {
    let accessible;
    try { accessible = await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, { token: connection.token }); }
    catch (error) {
      if (error.status === 401) throw authorizationRequired('Your GitHub connection expired. Connect GitHub again.');
      if (error.status === 403) throw new Error('GitHub denied access. Your organization may require SSO authorization or approval for GitHub CLI.');
      throw error;
    }
    if (!accessible || accessible.full_name?.toLowerCase() !== repo.toLowerCase()) throw new Error(`Your connected GitHub account (${connection.login}) cannot access this repository. Check the link and your repository permissions.`);
    return { username: 'x-access-token', password: connection.token };
  }
  if (personalOnly || !githubAppConfigured()) throw authorizationRequired('Connect your GitHub account to open this private repository.');
  const installation = await orgInstallation(owner);
  if (!installation) throw authorizationRequired('Authorize the Teamforge GitHub App for this organization to use a private repository.');
  let result;
  try {
    result = await githubRequest(`/app/installations/${installation.id}/access_tokens`, {
      token: createAppJwt(),
      method: 'POST',
      body: { repositories: [name], permissions: { contents: 'read' } },
    });
  } catch (error) {
    if (error.status === 404 || error.status === 422) throw authorizationRequired('Add this repository to the Teamforge GitHub App installation, then retry.', 'github_authorization_required', githubManageUrl(installation, owner));
    throw error;
  }
  const accessible = result?.token
    ? await githubRequest(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, { token: result.token })
    : null;
  if (!accessible || accessible.full_name?.toLowerCase() !== repo.toLowerCase()) {
    throw authorizationRequired('Add this repository to the Teamforge GitHub App installation, then retry.', 'github_authorization_required', githubManageUrl(installation, owner));
  }
  return { username: 'x-access-token', password: result.token };
}
