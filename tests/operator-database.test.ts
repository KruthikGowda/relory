import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operatorPool } from '../scripts/operator-database.js';

const names = ['NODE_ENV', 'MIGRATION_DATABASE_URL', 'MIGRATION_DATABASE_URL_FILE', 'DB_TLS'];
const saved = new Map<string, string | undefined>();
let directory: string;

beforeEach(async () => {
  for (const name of names) saved.set(name, process.env[name]);
  for (const name of names) delete process.env[name];
  directory = await mkdtemp(join(tmpdir(), 'context-migration-secret-'));
  await chmod(directory, 0o700);
});

afterEach(async () => {
  for (const name of names) {
    const value = saved.get(name);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  saved.clear();
  await rm(directory, { recursive: true, force: true });
});

describe('production operator database credential', () => {
  it('rejects direct owner URLs in production', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DB_TLS = 'true';
    process.env.MIGRATION_DATABASE_URL = 'postgresql://operator@db.example/context';
    await expect(operatorPool()).rejects.toThrow('MIGRATION_DATABASE_URL_FILE');
  });

  it('reads the production owner URL from a private file and requires TLS', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DB_TLS = 'true';
    const file = join(directory, 'database-url');
    await writeFile(file, 'postgresql://operator@db.example/context\n', { mode: 0o600 });
    process.env.MIGRATION_DATABASE_URL_FILE = file;
    const pool = await operatorPool();
    await pool.end();

    process.env.DB_TLS = 'false';
    await expect(operatorPool()).rejects.toThrow('Verified TLS required');
  });

  it('rejects migration URL files with unsafe permissions or URL options', async () => {
    process.env.NODE_ENV = 'production';
    process.env.DB_TLS = 'true';
    const file = join(directory, 'database-url');
    await writeFile(file, 'postgresql://operator@db.example/context?sslmode=disable', {
      mode: 0o600,
    });
    process.env.MIGRATION_DATABASE_URL_FILE = file;
    await expect(operatorPool()).rejects.toThrow('URL options');

    await writeFile(file, 'postgresql://operator@db.example/context', { mode: 0o644 });
    await chmod(file, 0o644);
    await expect(operatorPool()).rejects.toThrow('permissions are unsafe');
  });
});
