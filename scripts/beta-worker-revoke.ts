import { lstat, realpath, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  assertPrivateDirectory,
  readPrivateFile,
  tokenDigest,
} from '../packages/security/src/index.js';
import { uuid } from '../packages/domain/src/index.js';
import { operatorPool } from './operator-database.js';

type WorkerCredential = {
  token: string;
  organization_id: string;
  project_id: string;
  subject_id: string;
  session_id: string;
  scopes: string[];
  source_publisher: boolean;
};

function parseArguments(argv: string[]): Record<string, string> {
  if (argv.length % 2 !== 0) throw new Error('Arguments must be --name value pairs');
  const values: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (
      (key !== '--project-id' && key !== '--secret-dir') ||
      !value ||
      value.startsWith('--') ||
      key in values
    )
      throw new Error('Unknown, missing, or duplicate argument');
    values[key] = value;
  }
  return values;
}

async function privateLocalDirectory(path: string): Promise<string> {
  const rootPath = resolve('.local');
  const rootStat = await lstat(rootPath);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || (rootStat.mode & 0o077) !== 0)
    throw new Error('Local credential root must be private');
  const root = await realpath(rootPath);
  const requested = resolve(path);
  const targetStat = await lstat(requested);
  if (targetStat.isSymbolicLink() || !targetStat.isDirectory())
    throw new Error('Worker secret path must be a directory');
  const target = await realpath(requested);
  if (dirname(target) !== root)
    throw new Error('Worker secret directory must be directly inside .local');
  await assertPrivateDirectory(target, 'Worker secret directory must be private');
  return target;
}

async function run(): Promise<void> {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Local beta worker revocation is disabled in production');
  const values = parseArguments(process.argv.slice(2));
  const projectId = values['--project-id'];
  const secretPath = values['--secret-dir'];
  if (!projectId || !secretPath) throw new Error('Missing required argument');
  const secretDirectory = await privateLocalDirectory(secretPath);
  if (!uuid.safeParse(projectId).success) throw new Error('Invalid project ID');
  const credential = JSON.parse(
    (await readPrivateFile(resolve(secretDirectory, 'context-worker.json'), 16_384)).toString(
      'utf8',
    ),
  ) as WorkerCredential;
  if (
    !uuid.safeParse(credential.organization_id).success ||
    credential.project_id !== projectId ||
    !uuid.safeParse(credential.subject_id).success ||
    !uuid.safeParse(credential.session_id).success ||
    typeof credential.token !== 'string' ||
    !credential.token.startsWith('ctx_') ||
    credential.source_publisher !== true ||
    credential.scopes.join(',') !== 'context:read,context:publish'
  )
    throw new Error('Secret directory does not contain the requested project worker credential');
  const databaseUrlText = (
    await readPrivateFile(resolve(secretDirectory, 'worker-database-url'), 16_384)
  )
    .toString('utf8')
    .trim();
  const databaseUrl = new URL(databaseUrlText);
  const databaseHost = databaseUrl.hostname.replace(/^\[|\]$/gu, '');
  if (
    !['postgres:', 'postgresql:'].includes(databaseUrl.protocol) ||
    !['localhost', '127.0.0.1', '::1'].includes(databaseHost) ||
    databaseUrl.search ||
    databaseUrl.hash ||
    !/^context_worker_[a-f0-9]{16}$/u.test(decodeURIComponent(databaseUrl.username))
  )
    throw new Error('Worker database credential must be a local generated worker login');
  const loginRole = decodeURIComponent(databaseUrl.username);
  const operatorUrlFile = process.env.MIGRATION_DATABASE_URL_FILE;
  const operatorUrlValue = process.env.MIGRATION_DATABASE_URL;
  if (operatorUrlFile && operatorUrlValue)
    throw new Error('Configure one local operator connection source');
  const operatorUrlText = operatorUrlFile
    ? (await readPrivateFile(operatorUrlFile, 16_384)).toString('utf8').trim()
    : operatorUrlValue;
  if (!operatorUrlText) throw new Error('Missing local operator connection');
  const operatorUrl = new URL(operatorUrlText);
  const operatorHost = operatorUrl.hostname.replace(/^\[|\]$/gu, '');
  if (
    !['postgres:', 'postgresql:'].includes(operatorUrl.protocol) ||
    !['localhost', '127.0.0.1', '::1'].includes(operatorHost) ||
    operatorUrl.search ||
    operatorUrl.hash ||
    operatorUrl.hostname !== databaseUrl.hostname ||
    operatorUrl.port !== databaseUrl.port ||
    operatorUrl.pathname !== databaseUrl.pathname
  )
    throw new Error('Operator and worker database connections must target the same local database');
  const pool = await operatorPool();
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [projectId]);
      const binding = await client.query<{
        organization_id: string;
        project_id: string;
      }>(
        'SELECT organization_id,project_id FROM app.worker_project_bindings WHERE login_role=$1 AND project_id=$2 FOR UPDATE',
        [loginRole, projectId],
      );
      if (!binding.rowCount || binding.rows[0]!.organization_id !== credential.organization_id)
        throw new Error('Worker database binding does not match the supplied credential');
      const session = await client.query<{
        organization_id: string;
        project_id: string;
        subject_id: string;
        source_publisher: boolean;
      }>(
        `UPDATE app.sessions SET revoked_at=COALESCE(revoked_at,clock_timestamp())
         WHERE id=$1 AND organization_id=$2 AND project_id=$3 AND subject_id=$4
           AND token_hash=$5 AND source_publisher
         RETURNING organization_id,project_id,subject_id,source_publisher`,
        [
          credential.session_id,
          credential.organization_id,
          projectId,
          credential.subject_id,
          tokenDigest(credential.token),
        ],
      );
      if (!session.rowCount)
        throw new Error('Worker session does not match the supplied credential');
      await client.query('DELETE FROM app.worker_project_bindings WHERE login_role=$1', [
        loginRole,
      ]);
      const revokeRole = await client.query<{ sql: string }>(
        `SELECT format('REVOKE context_worker FROM %I', $1::text) AS sql`,
        [loginRole],
      );
      await client.query(revokeRole.rows[0]!.sql);
      const dropRole = await client.query<{ sql: string }>(
        `SELECT format('DROP ROLE %I', $1::text) AS sql`,
        [loginRole],
      );
      await client.query(dropRole.rows[0]!.sql);
      for (const [operation, targetId] of [
        ['session.revoke', credential.session_id],
        ['worker.unbind', projectId],
      ] as const) {
        await client.query(
          `INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
           VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
          [
            credential.organization_id,
            projectId,
            credential.subject_id,
            targetId,
            operation,
            JSON.stringify({ login_role: loginRole }),
          ],
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }
  try {
    await rm(secretDirectory, { recursive: true });
  } catch {
    throw new Error('Worker revoked, but private local secret cleanup needs operator attention');
  }
  process.stdout.write(`worker_revoked=true\nproject_id=${projectId}\n`);
}

run().catch(() => {
  process.stderr.write(
    'Local beta worker revocation failed. Confirm the worker is stopped and the private project credentials match. No credential values were printed.\n',
  );
  process.exitCode = 1;
});
