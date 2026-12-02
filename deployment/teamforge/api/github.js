import { requireAuth } from '../lib/auth.mjs';
import { actorFor } from '../lib/collaboration-actor.mjs';
import { acquireCollaborationStore } from '../lib/collaboration-store.mjs';
import { githubAppConfigured, githubInstallUrl, githubManageUrl, orgInstallation } from '../lib/github-app.mjs';
import { getGithubConnection, revokeGithubConnection } from '../lib/github-connection.mjs';
import { loginWithGithubCli } from '../lib/github-login.mjs';

export default async function handler(req, res) {
  if (!['GET', 'POST', 'DELETE'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  const auth = await requireAuth(req);
  if (auth.preview) return res.status(401).json({ error: 'Sign in to manage your GitHub connection.' });
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  if (req.method !== 'GET' && process.env.VERCEL && req.headers.origin !== (process.env.TEAMFORGE_PUBLIC_ORIGIN || 'https://teamforge-tawny-two.vercel.app')) return res.status(403).json({ error: 'Open GitHub settings from Teamforge and retry.' });
  res.setHeader('Cache-Control', 'no-store');
  let operation;
  try {
    operation = await acquireCollaborationStore();
    const actor = await actorFor(auth.userId);
    const canConnect = ['owner', 'admin'].includes(await operation.store.role(actor));
    if (req.method === 'POST') {
      await operation.store.requireAdmin(actor);
      if (!process.env.GITHUB_CONNECTION_SECRET) return res.status(503).json({ error: 'GitHub sign-in is being configured. Please retry shortly.' });
      return await loginWithGithubCli(req, res, auth.userId);
    }
    if (req.method === 'DELETE') { await revokeGithubConnection(auth.userId); return res.status(200).json({ connected: false, revoked: true }); }
    const connection = await getGithubConnection(auth.userId);
    if (connection) return res.status(200).json({ configured: true, connected: true, method: 'cli', login: connection.login, canConnect });
    if (!canConnect) return res.status(200).json({ connected: false, method: 'cli', canConnect: false });
    if (!actor.owner || !githubAppConfigured()) return res.status(200).json({ configured: Boolean(process.env.GITHUB_CONNECTION_SECRET), connected: false, method: 'cli' });
    const installation = await orgInstallation();
    return res.status(200).json({ configured: githubAppConfigured(), connected: Boolean(installation), installUrl: githubInstallUrl(), manageUrl: githubManageUrl(installation), organization: process.env.TEAMFORGE_ALLOWED_REPO_OWNER || 'HomeGame-Studio' });
  } catch (error) {
    return res.status(error.status || 502).json({ error: error.status === 403 ? 'Only workspace admins can connect GitHub.' : 'Could not check GitHub access. Please try again.' });
  } finally { await operation?.release(); }
}
