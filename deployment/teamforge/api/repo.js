import { authorizeChannel, isWorkspaceOwner } from '../lib/channel-access.mjs';
import { getRepoBinding, setRepoBinding } from '../lib/store.mjs';
import { validateRepoBinding } from '../lib/repo-binding.mjs';
import { repoCloneAuth } from '../lib/github-app.mjs';

export default async function handler(req, res) {
  if (!['GET', 'PUT'].includes(req.method)) return res.status(405).json({ error: 'Method not allowed' });
  const channel = req.method === 'GET'
    ? new URL(req.url, 'http://localhost').searchParams.get('channel')
    : req.body?.channel;
  const auth = await authorizeChannel(req, channel || '');
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  const owner = await isWorkspaceOwner(auth);
  if (req.method === 'PUT' && !owner) return res.status(403).json({ error: 'Only the workspace owner can connect a repository.' });
  try {
    if (req.method === 'PUT') {
      const binding = validateRepoBinding(req.body);
      await repoCloneAuth(binding.repo, auth.userId);
      binding.githubUserId = auth.userId;
      await setRepoBinding(channel, binding);
    }
    return res.status(200).json({ binding: await getRepoBinding(channel), owner });
  } catch (error) {
    const body = { error: error.message || 'Repository settings are unavailable.' };
    if (error.code) body.code = error.code;
    if (error.installUrl) body.installUrl = error.installUrl;
    return res.status(error.code?.startsWith('github_') ? 409 : req.method === 'PUT' ? 400 : 502).json(body);
  }
}
