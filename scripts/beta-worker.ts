import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, lstat, realpath, rm } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import { newToken, parseSourceEncryptionKey, tokenDigest } from '../packages/security/src/index.js';
import { uuid } from '../packages/domain/src/index.js';
import { operatorPool } from './operator-database.js';

type Values = Record<string, string>;

function parseArgs(argv: string[]): Values {
  if (argv.length % 2 !== 0) throw new Error('Arguments must be --name value pairs');
  const values: Values = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith('--') || !value || value.startsWith('--'))
      throw new Error('Arguments must be --name value pairs');
    const name = key.slice(2);
    if (!['organization-id', 'project-id', 'output-dir', 'ttl'].includes(name) || name in values)
      throw new Error('Unknown or duplicate argument');
    values[name] = value;
  }
  return values;
}

function envLine(name: string, value: string): string {
  if (/[\r\n\0]/u.test(value)) throw new Error('Worker settings contain an invalid value');
  return `${name}=${JSON.stringify(value)}`;
}

async function assertPrivatePath(path: string): Promise<string> {
  const rootPath = resolve('.local');
  const rootStat = await lstat(rootPath);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || (rootStat.mode & 0o077) !== 0)
    throw new Error('Worker output path must use a private non-symlink .local directory');
  const root = await realpath(rootPath);
  const target = resolve(path);
  const canonicalParent = await realpath(dirname(target));
  const canonicalTarget = resolve(canonicalParent, basename(target));
  const pathFromRoot = relative(root, canonicalTarget);
  if (
    !pathFromRoot ||
    pathFromRoot === '..' ||
    pathFromRoot.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) ||
    isAbsolute(pathFromRoot)
  )
    throw new Error('Worker output must be inside .local');
  const directories = [
    root,
    ...pathFromRoot
      .split(/[\\/]/u)
      .slice(0, -1)
      .map((_, index, parts) => resolve(root, ...parts.slice(0, index + 1))),
  ];
  for (const directory of directories) {
    const stat = await lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o077) !== 0)
      throw new Error('Worker output path must use private non-symlink directories');
  }
  return canonicalTarget;
}

async function writePrivateFile(path: string, value: string): Promise<void> {
  const file = await open(path, 'wx', 0o600);
  try {
    if (((await file.stat()).mode & 0o777) !== 0o600)
      throw new Error('Worker secret permissions must be 0600');
    await file.writeFile(value);
    await file.sync();
  } finally {
    await file.close();
  }
}

async function run(): Promise<void> {
  if (process.env.NODE_ENV === 'production')
    throw new Error('Beta worker provisioning is disabled in production');
  const values = parseArgs(process.argv.slice(2));
  const organizationId = values['organization-id'];
  const projectId = values['project-id'];
  const ttl = Number(values.ttl ?? '28800');
  const requestedOutputDirectory = resolve(values['output-dir'] ?? '');
  if (!uuid.safeParse(organizationId).success || !uuid.safeParse(projectId).success)
    throw new Error('Organization and project UUIDs are required');
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 28800)
    throw new Error('Worker credential lifetime must be 60–28800 seconds');
  if (!values['output-dir']) throw new Error('Missing --output-dir');
  const baseUrl = new URL(process.env.PUBLIC_URL ?? '');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(baseUrl.hostname);
  if (
    !loopback ||
    baseUrl.protocol !== 'http:' ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash ||
    baseUrl.pathname !== '/'
  )
    throw new Error('Beta worker provisioning requires a loopback HTTP API URL');
  const migrationUrl = new URL(process.env.MIGRATION_DATABASE_URL ?? '');
  const databaseHost = migrationUrl.hostname.replace(/^\[|\]$/gu, '');
  if (
    !['postgres:', 'postgresql:'].includes(migrationUrl.protocol) ||
    !['localhost', '127.0.0.1', '::1'].includes(databaseHost) ||
    migrationUrl.search ||
    migrationUrl.hash
  )
    throw new Error('Beta worker provisioning requires a loopback PostgreSQL operator connection');
  const encryptionKey = process.env.SOURCE_SECRET_ENCRYPTION_KEY ?? '';
  parseSourceEncryptionKey(encryptionKey);
  const outputDirectory = await assertPrivatePath(requestedOutputDirectory);
  await mkdir(outputDirectory, { mode: 0o700 });
  const directoryStat = await lstat(outputDirectory);
  if (
    directoryStat.isSymbolicLink() ||
    !directoryStat.isDirectory() ||
    (directoryStat.mode & 0o077) !== 0
  ) {
    await rm(outputDirectory, { recursive: true, force: true });
    throw new Error('Worker output directory permissions must be 0700');
  }

  const loginRole = `context_worker_${randomBytes(8).toString('hex')}`;
  const databasePassword = randomBytes(32).toString('base64url');
  const token = newToken();
  const subjectId = randomUUID();
  const sessionId = randomUUID();
  const expiresAt = new Date(Date.now() + ttl * 1000);
  const scopes = ['context:read', 'context:publish'];
  const databaseUrl = new URL(migrationUrl);
  databaseUrl.username = loginRole;
  databaseUrl.password = databasePassword;
  const paths = {
    credential: resolve(outputDirectory, 'context-worker.json'),
    databaseUrl: resolve(outputDirectory, 'worker-database-url'),
    encryptionKey: resolve(outputDirectory, 'provider-encryption-key'),
    env: resolve(outputDirectory, 'worker.env'),
  };
  const environment =
    [
      envLine('NODE_ENV', 'development'),
      envLine('WORKER_PROJECT_ID', projectId!),
      envLine('WORKER_DATABASE_URL_FILE', paths.databaseUrl),
      envLine('WORKER_CONTEXT_CREDENTIAL_FILE', paths.credential),
      envLine('PROVIDER_CREDENTIAL_KEY_FILE', paths.encryptionKey),
      envLine('GITLAB_API_URL', process.env.GITLAB_API_URL ?? 'https://gitlab.com/api/v4'),
      envLine('CONTEXT_API_URL', baseUrl.origin),
      envLine('WORKER_CONCURRENCY', '1'),
      envLine('DB_TLS', 'false'),
    ].join('\n') + '\n';
  const credential = {
    token,
    organization_id: organizationId,
    project_id: projectId,
    subject_id: subjectId,
    session_id: sessionId,
    scopes,
    source_publisher: true,
    expires_at: expiresAt.toISOString(),
  };
  const pool = await operatorPool();
  let committed = false;
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [projectId]);
      const project = await client.query(
        'SELECT 1 FROM app.projects WHERE id=$1 AND organization_id=$2 FOR UPDATE',
        [projectId, organizationId],
      );
      if (!project.rowCount) throw new Error('Project not found in organization');
      const existingWorker = await client.query(
        'SELECT 1 FROM app.worker_project_bindings WHERE project_id=$1 LIMIT 1',
        [projectId],
      );
      if (existingWorker.rowCount) throw new Error('This project already has a bound worker');
      const roleSql = await client.query<{ sql: string }>(
        `SELECT format('CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS', $1::text,$2::text) AS sql`,
        [loginRole, databasePassword],
      );
      await client.query(roleSql.rows[0]!.sql);
      const grantSql = await client.query<{ sql: string }>(
        `SELECT format('GRANT context_worker TO %I',$1::text) AS sql`,
        [loginRole],
      );
      await client.query(grantSql.rows[0]!.sql);
      await client.query(
        'INSERT INTO app.worker_project_bindings(login_role,organization_id,project_id) VALUES($1,$2,$3)',
        [loginRole, organizationId, projectId],
      );
      await client.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
        subjectId,
        organizationId,
      ]);
      await client.query('INSERT INTO app.memberships VALUES($1,$2,$3,$4)', [
        organizationId,
        projectId,
        subjectId,
        'contributor',
      ]);
      await client.query(
        `INSERT INTO app.sessions(
          id,organization_id,project_id,subject_id,token_hash,scopes,expires_at,source_publisher
        ) VALUES($1,$2,$3,$4,$5,$6,$7,true)`,
        [sessionId, organizationId, projectId, subjectId, tokenDigest(token), scopes, expiresAt],
      );
      for (const event of [
        { operation: 'worker.bind', target: projectId, details: { login_role: loginRole } },
        { operation: 'subject.create', target: subjectId, details: { service: 'project_worker' } },
        { operation: 'membership.set', target: subjectId, details: { role: 'contributor' } },
        {
          operation: 'session.create',
          target: sessionId,
          details: { scopes, expires_at: expiresAt.toISOString(), source_publisher: true },
        },
      ]) {
        await client.query(
          `INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
           VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
          [
            organizationId,
            projectId,
            event.operation === 'worker.bind' ? null : subjectId,
            event.target,
            event.operation,
            JSON.stringify(event.details),
          ],
        );
      }
      await writePrivateFile(paths.credential, `${JSON.stringify(credential, null, 2)}\n`);
      await writePrivateFile(paths.databaseUrl, `${databaseUrl.href}\n`);
      await writePrivateFile(paths.encryptionKey, `${encryptionKey.trim()}\n`);
      await writePrivateFile(paths.env, environment);
      await client.query('COMMIT');
      committed = true;
      process.stdout.write(
        `project_id=${projectId}\nworker_login_role=${loginRole}\nworker_env_file=${paths.env}\nworker_secret_dir=${outputDirectory}\nexpires_at=${expiresAt.toISOString()}\n`,
      );
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
    if (!committed) await rm(outputDirectory, { recursive: true, force: true });
  }
}

run().catch(() => {
  process.stderr.write(
    'Beta worker provisioning failed; verify the private local project and operator connection. No credential values were printed.\n',
  );
  process.exitCode = 1;
});
