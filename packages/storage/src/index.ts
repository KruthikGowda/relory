import pg from 'pg';
import type { Principal } from '../../domain/src/index.js';
import { readPrivateFile } from '../../security/src/index.js';

export interface Sql {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}
export interface Database {
  query: Sql['query'];
  transaction<T>(p: Principal, fn: (sql: Sql) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
export async function bindPrincipal(sql: Sql, p: Principal): Promise<void> {
  await sql.query(
    `SELECT set_config('app.organization_id',$1,true),set_config('app.project_id',$2,true),set_config('app.subject_id',$3,true),set_config('app.session_id',$4,true)`,
    [p.organizationId, p.projectId, p.subjectId, p.sessionId],
  );
}
export async function connectDatabase(
  url: string,
  tls: boolean,
  caFile?: string,
  poolMax = 10,
): Promise<Database> {
  if (!Number.isInteger(poolMax) || poolMax < 1 || poolMax > 50)
    throw new Error('Database pool maximum must be between 1 and 50');
  const ca = caFile
    ? new TextDecoder('utf-8', { fatal: true }).decode(await readPrivateFile(caFile, 1_048_576))
    : undefined;
  const ssl = tls ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false;
  // URL query parameters cannot silently disable TLS configured by the operator.
  const parsed = new URL(url);
  if (parsed.search)
    throw new Error('Database URL query parameters are not supported; use explicit TLS settings');
  const pool = new pg.Pool({
    connectionString: url,
    ssl,
    max: poolMax,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 2000,
  });
  // node-postgres emits idle client disconnects on the pool. Without a listener,
  // routine failover or shutdown can become an uncaught process exception.
  // Active query failures still reject their caller; never log driver errors.
  pool.on('error', () => undefined);
  const role = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
    'SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user',
  );
  if (role.rows[0]?.rolsuper || role.rows[0]?.rolbypassrls) {
    await pool.end();
    throw new Error('Application database role must not bypass RLS');
  }
  const owner = await pool.query(
    "SELECT 1 FROM pg_tables WHERE schemaname='app' AND tableowner=current_user LIMIT 1",
  );
  if (owner.rowCount) {
    await pool.end();
    throw new Error('Application database role must not own application tables');
  }
  return {
    query: async (text, values) => pool.query(text, values),
    async transaction(p, fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL statement_timeout='2s'");
        await bindPrincipal(client, p);
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    },
    close: async () => pool.end(),
  };
}
