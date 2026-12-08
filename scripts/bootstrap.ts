import { randomUUID } from 'node:crypto';
import { mkdir, open, unlink } from 'node:fs/promises';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { operatorPool } from './operator-database.js';

async function bootstrap() {
  if (process.env.NODE_ENV === 'production' || !process.env.MIGRATION_DATABASE_URL)
    throw new Error('Local bootstrap unavailable');
  const pool = await operatorPool();
  await mkdir('.local', { recursive: true, mode: 0o700 });
  // Reserve the output before mutating the database, and never overwrite credentials.
  const credentials = await open('.local/connections.json', 'wx', 0o600);
  let committed = false;
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const org = randomUUID(),
        provider = randomUUID(),
        consumer = randomUUID(),
        subject = randomUUID();
      await client.query('INSERT INTO app.organizations VALUES($1,$2)', [org, 'Local pilot']);
      await client.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
        subject,
        org,
      ]);
      const connections = [];
      for (const [project, name] of [
        [provider, 'Shared contracts'],
        [consumer, 'Consumer project'],
      ] as const) {
        await client.query(
          'INSERT INTO app.projects(id,organization_id,name,share_contracts) VALUES($1,$2,$3,true)',
          [project, org, name],
        );
        await client.query("INSERT INTO app.memberships VALUES($1,$2,$3,'maintainer')", [
          org,
          project,
          subject,
        ]);
        for (const review of [false, true]) {
          const token = newToken(),
            session = randomUUID();
          const scopes = review
            ? ['context:read', 'context:review']
            : ['context:read', 'context:publish', 'work:write'];
          await client.query(
            "INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at,revoked_at) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp()+interval '1 hour',NULL)",
            [session, org, project, subject, tokenDigest(token), scopes],
          );
          connections.push({ name, project, token, session, review });
        }
      }
      await client.query('INSERT INTO app.dependencies VALUES($1,$2,$3)', [
        org,
        consumer,
        provider,
      ]);
      await credentials.writeFile(JSON.stringify({ organization: org, connections }, null, 2));
      await credentials.sync();
      await client.query('COMMIT');
      committed = true;
      process.stdout.write(
        'Local pilot created. Credentials written once to ignored .local/connections.json (0600); expire in one hour.\n',
      );
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
    await credentials.close();
    if (!committed) await unlink('.local/connections.json');
  }
}
bootstrap().catch(() => {
  process.stderr.write(
    'Bootstrap failed. Requires a migrated development database and no existing credentials file.\n',
  );
  process.exitCode = 1;
});
