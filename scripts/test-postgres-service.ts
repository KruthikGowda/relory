import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import pg from 'pg';

const connectionString = process.env.TEST_POSTGRES_URL;
const appPassword = randomBytes(32).toString('base64url');

async function run(): Promise<void> {
  if (!connectionString || !process.env.PGPASSWORD)
    throw new Error('TEST_POSTGRES_URL and PGPASSWORD are required');
  const url = new URL(connectionString);
  if (url.protocol !== 'postgresql:' || !url.hostname || url.password)
    throw new Error('TEST_POSTGRES_URL must be a PostgreSQL service connection string');

  let admin: pg.Client;
  for (let attempt = 0; ; attempt++) {
    admin = new pg.Client({ connectionString, connectionTimeoutMillis: 2000 });
    try {
      await admin.connect();
      break;
    } catch {
      await admin.end().catch(() => undefined);
      if (attempt >= 29) throw new Error('PostgreSQL service did not become ready in time');
      await delay(1000);
    }
  }
  let roleCreated = false;
  try {
    const role = await admin.query<{ sql: string }>(
      "SELECT format('CREATE ROLE context_app LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS', $1::text) AS sql",
      [appPassword],
    );
    await admin.query(role.rows[0]!.sql);
    roleCreated = true;

    const exitCode = await new Promise<number>((resolve) => {
      const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run'], {
        stdio: 'inherit',
        env: { ...process.env, TEST_APP_PASSWORD: appPassword },
      });
      child.on('error', () => resolve(1));
      child.on('exit', (code) => resolve(code ?? 1));
    });
    if (exitCode !== 0) process.exitCode = exitCode;
    else
      process.stdout.write(
        'PASS: integration suite used PostgreSQL service and restricted role.\n',
      );
  } finally {
    if (roleCreated) await admin.query('DROP ROLE context_app').catch(() => undefined);
    await admin.end();
  }
}

run().catch(() => {
  process.stderr.write('PostgreSQL service integration failed; credentials were not logged.\n');
  process.exitCode = 1;
});
