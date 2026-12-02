import pg from 'pg';

let pool;
export function collaborationPool() {
  if (!pool) {
    if (!process.env.DATABASE_URL) throw new Error('Postgres is not configured.');
    const url = new URL(process.env.DATABASE_URL);
    url.searchParams.set('sslmode', 'verify-full');
    pool = new pg.Pool({ connectionString: url.toString(), max: 3, connectionTimeoutMillis: 10000, idleTimeoutMillis: 10000, statement_timeout: 15000, allowExitOnIdle: true });
    // Never log driver errors, which may include database connection details.
    pool.on('error', () => console.error('Collaboration database connection failed.'));
  }
  return pool;
}
