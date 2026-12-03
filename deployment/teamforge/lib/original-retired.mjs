// Original Teamforge data stays in storage; its public entry points do no work.
export default function originalRetired(_req, res) {
  res.setHeader('cache-control', 'no-store');
  return res.status(410).json({ code: 'original_teamforge_retired', error: 'Original Teamforge is no longer available. Open the collaboration workspace.', workspace: '/collaborate.html' });
}
