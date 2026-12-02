import { storageMode } from '../lib/store.mjs';
import { collaborationStorageMode } from '../lib/collaboration-storage-router.mjs';
import { collaborationPool } from '../lib/collaboration-postgres.mjs';

export default async function handler(_req, res) {
  res.setHeader('cache-control', 'no-store');
  try {
    const collaboration = await collaborationStorageMode();
    if (collaboration === 'postgres') await collaborationPool().query('SELECT 1 FROM tf_channels LIMIT 1');
    const ok = ['redis', 'postgres'].includes(collaboration);
    res.status(ok ? 200 : 503).json({ ok, gateway: Boolean(process.env.AI_GATEWAY_API_KEY), auth: Boolean(process.env.CLERK_PUBLISHABLE_KEY && process.env.CLERK_SECRET_KEY), storage: collaboration, legacyStorage: storageMode(), storageMigration: 1 });
  } catch { res.status(503).json({ ok: false, error: 'Workspace storage is unavailable.' }); }
}
