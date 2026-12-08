import pg from 'pg';
import { readPrivateFile } from '../packages/security/src/private-file.js';

async function migrationDatabaseUrl(): Promise<string> {
  const file = process.env.MIGRATION_DATABASE_URL_FILE;
  const direct = process.env.MIGRATION_DATABASE_URL;
  if (process.env.NODE_ENV === 'production') {
    if (!file || direct)
      throw new Error('Production operator connections require MIGRATION_DATABASE_URL_FILE');
  } else if (file && direct) {
    throw new Error('Configure only one operator connection source');
  }
  const value = file
    ? new TextDecoder('utf-8', { fatal: true }).decode(await readPrivateFile(file, 16_384)).trim()
    : direct;
  if (!value) throw new Error('Missing operator connection');
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search)
    throw new Error('Configure a PostgreSQL operator connection without URL options');
  return value;
}

/** Owner connection is available to operator commands, never HTTP handlers. */
export async function operatorPool(): Promise<pg.Pool> {
  const value = await migrationDatabaseUrl();
  const tls = process.env.DB_TLS === 'true';
  if (process.env.NODE_ENV === 'production' && !tls) throw new Error('Verified TLS required');
  const caFile = process.env.DB_CA_FILE;
  const ca = caFile
    ? new TextDecoder('utf-8', { fatal: true }).decode(await readPrivateFile(caFile, 1_048_576))
    : undefined;
  return new pg.Pool({
    connectionString: value,
    connectionTimeoutMillis: 5000,
    ssl: tls ? { rejectUnauthorized: true, ...(ca ? { ca } : {}) } : false,
  });
}
