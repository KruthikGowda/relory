import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { operatorPool } from './operator-database.js';

async function migrate() {
  const pool = await operatorPool();
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(77102341)');
      await client.query(
        'CREATE TABLE IF NOT EXISTS public.schema_migrations(name text PRIMARY KEY,checksum text NOT NULL,applied_at timestamptz NOT NULL DEFAULT now())',
      );
      const files = (await readdir(new URL('../migrations/', import.meta.url)))
        .filter((file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file))
        .sort();
      for (const file of files) {
        const migration = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
        const name = file.slice(0, -4);
        const checksum = createHash('sha256').update(migration).digest('hex');
        const applied = await client.query(
          'SELECT checksum FROM public.schema_migrations WHERE name=$1',
          [name],
        );
        if (!applied.rowCount) {
          await client.query(migration);
          await client.query('INSERT INTO public.schema_migrations(name,checksum) VALUES($1,$2)', [
            name,
            checksum,
          ]);
        } else if (applied.rows[0]?.checksum !== checksum) {
          throw new Error('Applied migration checksum changed; add a new migration instead');
        }
      }
      await client.query('COMMIT');
      process.stdout.write('Migrations applied.\n');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
}
migrate().catch(() => {
  process.stderr.write('Migration failed; verify the owner connection and context_app role.\n');
  process.exitCode = 1;
});
