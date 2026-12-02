import { requireAuth } from '../lib/auth.mjs';
import { isWorkspaceOwner } from '../lib/channel-access.mjs';
import { githubAppConfigured, githubInstallUrl, githubManageUrl, orgInstallation } from '../lib/github-app.mjs';
import { getGithubConnection, revokeGithubConnection } from '../lib/github-connection.mjs';
import { loginWithGithubCli } from '../lib/github-login.mjs';

export default async function handler(req, res) {
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  const auth = await requireAuth(req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  if (!(await isWorkspaceOwner(auth))) return res.status(403).json({ error: 'Only the workspace owner can connect GitHub.' });
  if (req.method !== 'GET' && process.env.VERCEL && req.headers.origin !== (process.env.TEAMFORGE_PUBLIC_ORIGIN || 'https://teamforge-tawny-two.vercel.app')) return res.status(403).json({ error: 'Open GitHub settings from Teamforge and retry.' });
  res.setHeader('Cache-Control', 'no-store');
  try {
    if (req.method === 'POST') {
      if (!process.env.GITHUB_CONNECTION_SECRET) return res.status(503).json({ error: 'GitHub sign-in is being configured. Please retry shortly.' });
      return await loginWithGithubCli(req, res, auth.userId);
    }
    if (req.method === 'DELETE') { await revokeGithubConnection(auth.userId); return res.status(200).json({ connected: false, revoked: true }); }
    const connection = await getGithubConnection(auth.userId);
    if (connection) return res.status(200).json({ configured: true, connected: true, method: 'cli', login: connection.login });
    if (!githubAppConfigured()) return res.status(200).json({ configured: Boolean(process.env.GITHUB_CONNECTION_SECRET), connected: false, method: 'cli' });
    const installation = await orgInstallation();
    return res.status(200).json({ configured: githubAppConfigured(), connected: Boolean(installation), installUrl: githubInstallUrl(), manageUrl: githubManageUrl(installation), organization: process.env.TEAMFORGE_ALLOWED_REPO_OWNER || 'HomeGame-Studio' });
  } catch {
    return res.status(502).json({ error: 'Could not check the GitHub App installation. Please try again.' });
  }
}
