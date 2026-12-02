export function validateRepoBinding(value, allowedOwner = process.env.TEAMFORGE_ALLOWED_REPO_OWNER || 'HomeGame-Studio') {
  let repo = String(value?.repo || '').trim();
  if (/^https:\/\//i.test(repo)) {
    try {
      const url = new URL(repo);
      if (url.hostname.toLowerCase() !== 'github.com' || url.username || url.password || url.search || url.hash) throw new Error();
      repo = url.pathname.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
    } catch { throw new Error('Paste a GitHub repository link or owner/repo.'); }
  }
  const context = String(value?.context || '').trim();
  if (!new RegExp(`^${allowedOwner.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[A-Za-z0-9_.-]{1,100}$`, 'i').test(repo)) {
    throw new Error(`Choose a repository in ${allowedOwner}/repo format.`);
  }
  if (context.length > 8000) throw new Error('Repository context is limited to 8,000 characters.');
  return { repo, context, updatedAt: new Date().toISOString() };
}
