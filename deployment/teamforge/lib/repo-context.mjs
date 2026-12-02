import { repoCloneAuth } from './github-app.mjs';

// Only a bounded, read-only overview is sent to chat, never credentials or arbitrary URLs.
export async function repositoryContext(binding) {
  if (!binding?.repo) return '';
  const auth = await repoCloneAuth(binding.repo, binding.githubUserId);
  const base = `https://api.github.com/repos/${binding.repo.split('/').map(encodeURIComponent).join('/')}`;
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'teamforge' };
  if (auth) headers.authorization = `Bearer ${auth.password}`;
  const get = async (path) => {
    const response = await fetch(`${base}${path}`, { headers, redirect: 'error', signal: AbortSignal.timeout(12000) });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Could not read the connected repository (GitHub ${response.status}). Reconnect GitHub if access has changed.`);
    return response.json();
  };
  const [metadata, readme, entries, manifest] = await Promise.all([get(''), get('/readme'), get('/contents/'), get('/contents/package.json')]);
  const decode = (file, max) => file?.type === 'file' && file.encoding === 'base64' && file.size <= 200000
    ? Buffer.from(file.content || '', 'base64').toString('utf8').slice(0, max) : '(not available)';
  return `Connected repository: ${binding.repo}\nChannel context: ${String(binding.context || '').slice(0, 8000)}\nDescription: ${metadata?.description || '(none)'}\nDefault branch: ${metadata?.default_branch || '(unknown)'}\nRoot entries: ${Array.isArray(entries) ? entries.slice(0, 100).map(x => `${x.type}: ${x.name}`).join('\n') : '(unavailable)'}\n\nREADME:\n${decode(readme, 14000)}\n\npackage.json:\n${decode(manifest, 4000)}`;
}
