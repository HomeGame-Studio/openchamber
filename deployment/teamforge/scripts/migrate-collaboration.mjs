import { collaborationPool } from '../lib/collaboration-postgres.mjs';
import { redisCommand } from '../lib/store.mjs';
import { migrateCollaboration } from '../lib/collaboration-migration.mjs';

const pool = collaborationPool();
try {
  const origin = process.env.TEAMFORGE_PUBLIC_ORIGIN || 'https://teamforge-tawny-two.vercel.app';
  const response = await fetch(origin + '/api/health', { signal: AbortSignal.timeout(15000) });
  const health = await response.json();
  if (health.storageMigration !== 1) throw new Error('Deploy migration-aware API before running cutover.');
  console.log(JSON.stringify({ migrated: await migrateCollaboration(pool, redisCommand) }));
} catch {
  console.error('Collaboration migration did not finish. Inspect storage mode and rerun; no credentials or records are logged.');
  process.exitCode = 1;
} finally { await pool.end(); }
