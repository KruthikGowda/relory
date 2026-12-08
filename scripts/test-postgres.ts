import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import {
  chmod,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decryptSourceSecret,
  parseGitLabSigningToken,
  parseSourceEncryptionKey,
} from '../packages/security/src/index.js';
import { connectDatabase } from '../packages/storage/src/index.js';
import {
  auditAllProjectContextSecrets,
  auditProjectContextSecrets,
} from './context-secret-audit.js';

const run = promisify(execFile);
const name = `context-test-${randomUUID()}`;
const password = randomBytes(32).toString('hex'),
  appPassword = randomBytes(32).toString('hex'),
  sourceSecretEncryptionKey = randomBytes(32).toString('base64'),
  providerCredentialEncryptionKey = randomBytes(32).toString('base64');
let started = false;
let tlsDirectory: string | undefined;
let stage = 'container startup';

async function verifyPostgresTls(container: string, url: URL, directory: string): Promise<void> {
  const caConfig = join(directory, 'ca.cnf');
  const serverExtensions = join(directory, 'server.ext');
  const caKey = join(directory, 'ca.key');
  const caCertificate = join(directory, 'ca.pem');
  const serverKey = join(directory, 'server.key');
  const serverRequest = join(directory, 'server.csr');
  const serverCertificate = join(directory, 'server.pem');
  const wrongCaKey = join(directory, 'wrong-ca.key');
  const wrongCaCertificate = join(directory, 'wrong-ca.pem');
  const internalPrefix = `context-tls-${randomUUID().replaceAll('-', '')}`;
  const internalKey = `/tmp/${internalPrefix}.key`;
  const internalCertificate = `/tmp/${internalPrefix}.pem`;

  await writeFile(
    caConfig,
    '[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = v3_ca\n[dn]\nCN = Context Test CA\n[v3_ca]\nbasicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n',
    { mode: 0o600 },
  );
  await writeFile(
    serverExtensions,
    'basicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature,keyEncipherment\nextendedKeyUsage = serverAuth\nsubjectAltName = IP:127.0.0.1\n',
    { mode: 0o600 },
  );
  stage = 'test CA generation';
  await run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    caKey,
    '-out',
    caCertificate,
    '-days',
    '2',
    '-config',
    caConfig,
  ]);
  stage = 'server certificate generation';
  await run('openssl', [
    'req',
    '-new',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    serverKey,
    '-out',
    serverRequest,
    '-subj',
    '/CN=127.0.0.1',
  ]);
  await run('openssl', [
    'x509',
    '-req',
    '-in',
    serverRequest,
    '-CA',
    caCertificate,
    '-CAkey',
    caKey,
    '-CAcreateserial',
    '-out',
    serverCertificate,
    '-days',
    '2',
    '-sha256',
    '-extfile',
    serverExtensions,
  ]);
  stage = 'untrusted CA generation';
  await run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    wrongCaKey,
    '-out',
    wrongCaCertificate,
    '-days',
    '2',
    '-config',
    caConfig,
    '-subj',
    '/CN=Untrusted Context Test CA',
  ]);
  await chmod(caCertificate, 0o600);
  await chmod(serverKey, 0o600);
  await chmod(serverCertificate, 0o600);
  await chmod(wrongCaCertificate, 0o600);

  stage = 'PostgreSQL TLS certificate installation';
  await run('docker', ['cp', serverKey, `${container}:${internalKey}`]);
  await run('docker', ['cp', serverCertificate, `${container}:${internalCertificate}`]);
  for (const [path, mode] of [
    [internalKey, '600'],
    [internalCertificate, '600'],
  ] as const) {
    await run('docker', ['exec', '--user', 'root', container, 'chown', 'postgres:postgres', path]);
    await run('docker', ['exec', '--user', 'root', container, 'chmod', mode, path]);
  }

  stage = 'PostgreSQL TLS server restart';
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  await admin.query("ALTER SYSTEM SET ssl = 'on'");
  await admin.query(`ALTER SYSTEM SET ssl_cert_file = '${internalCertificate}'`);
  await admin.query(`ALTER SYSTEM SET ssl_key_file = '${internalKey}'`);
  await admin.end();
  await run('docker', ['restart', container]);

  // Docker may reassign an ephemeral published port when a container restarts.
  // Resolve it again instead of assuming the pre-restart mapping is still valid.
  const publishedPort = await run('docker', ['port', container, '5432/tcp']);
  const mappedPort = Number(publishedPort.stdout.trim().split(':').at(-1));
  if (!Number.isInteger(mappedPort) || mappedPort < 1)
    throw new Error('PostgreSQL test container has no published TLS port');
  url.port = String(mappedPort);

  stage = 'trusted PostgreSQL TLS connection';
  const secureUrl = new URL(url);
  secureUrl.username = 'context_app';
  secureUrl.password = appPassword;
  let secureDb: Awaited<ReturnType<typeof connectDatabase>> | undefined;
  let ready = false;
  let connectionErrorCode = 'UNKNOWN';
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      secureDb = await connectDatabase(secureUrl.toString(), true, caCertificate);
      ready = true;
      break;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code === 'string' && /^[A-Z0-9_]{2,64}$/.test(code)) connectionErrorCode = code;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  if (!ready || !secureDb) {
    const state = await run('docker', [
      'inspect',
      '--format',
      '{{.State.Status}}:{{.State.ExitCode}}',
      container,
    ]).catch(() => ({ stdout: 'unknown:unknown' }));
    const logs = await run('docker', ['logs', '--tail', '8', container]).catch(() => ({
      stdout: '',
      stderr: '',
    }));
    const tlsLogHint = `${logs.stdout}\n${logs.stderr}`
      .split('\n')
      .filter((line) =>
        /FATAL|ERROR|permission denied|certificate|ssl|database system|starting PostgreSQL|listening on|ready to accept/i.test(
          line,
        ),
      )
      .slice(-4)
      .join(' ')
      .replace(/[\r\n]/g, ' ')
      .slice(0, 180);
    stage = `trusted PostgreSQL TLS connection (${connectionErrorCode}; ${state.stdout.trim()}${tlsLogHint ? `; ${tlsLogHint}` : ''})`;
    throw new Error('PostgreSQL TLS verification did not become ready');
  }
  try {
    const result = await secureDb.query('SELECT current_user AS role');
    if (result.rows[0]?.role !== 'context_app')
      throw new Error('TLS connection did not use the restricted application role');
  } finally {
    await secureDb.close();
  }

  stage = 'untrusted PostgreSQL CA rejection';
  let untrustedCaRejected = false;
  try {
    const insecurelyTrustedDb = await connectDatabase(
      secureUrl.toString(),
      true,
      wrongCaCertificate,
    );
    await insecurelyTrustedDb.close();
  } catch {
    untrustedCaRejected = true;
  }
  if (!untrustedCaRejected)
    throw new Error('PostgreSQL TLS accepted a server certificate from an untrusted CA');

  process.stdout.write(
    'PASS: PostgreSQL TLS verified the private CA and rejected an untrusted CA.\n',
  );
}

async function runBackupRestoreDrill(container: string, baseUrl: URL): Promise<void> {
  const suffix = randomUUID().replaceAll('-', '');
  const sourceName = `ctx_restore_source_${suffix}`;
  const targetName = `ctx_restore_target_${suffix}`;
  const sourceUrl = new URL(baseUrl);
  sourceUrl.pathname = `/${sourceName}`;
  const targetUrl = new URL(baseUrl);
  targetUrl.pathname = `/${targetName}`;
  const archivePath = `/tmp/${sourceName}.dump`;
  const admin = new pg.Client({ connectionString: baseUrl.toString() });
  let adminConnected = false;
  let source: pg.Client | undefined;
  let restored: pg.Client | undefined;
  try {
    await admin.connect();
    adminConnected = true;
    await admin.query(`CREATE DATABASE "${sourceName}"`);
    await admin.query(`CREATE DATABASE "${targetName}"`);
    const invokeMigrations = (databaseUrl: string) =>
      run(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./migrate.ts', import.meta.url)),
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, MIGRATION_DATABASE_URL: databaseUrl, NODE_ENV: 'test' },
        },
      );
    await invokeMigrations(sourceUrl.toString());
    source = new pg.Client({ connectionString: sourceUrl.toString() });
    await source.connect();
    const organization = randomUUID();
    const project = randomUUID();
    const consumerProject = randomUUID();
    const subject = randomUUID();
    const record = randomUUID();
    const providerSession = randomUUID();
    const consumerSession = randomUUID();
    const providerTokenHash = createHash('sha256').update(randomBytes(32)).digest('hex');
    const consumerTokenHash = createHash('sha256').update(randomBytes(32)).digest('hex');
    await source.query('INSERT INTO app.organizations(id,name) VALUES($1,$2)', [
      organization,
      'Synthetic restore drill',
    ]);
    await source.query('INSERT INTO app.projects(id,organization_id,name) VALUES($1,$2,$3)', [
      project,
      organization,
      'Restore fixture',
    ]);
    await source.query('INSERT INTO app.projects(id,organization_id,name) VALUES($1,$2,$3)', [
      consumerProject,
      organization,
      'Restore consumer fixture',
    ]);
    await source.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
      subject,
      organization,
    ]);
    await source.query('INSERT INTO app.memberships VALUES($1,$2,$3,$4)', [
      organization,
      project,
      subject,
      'reader',
    ]);
    await source.query('INSERT INTO app.memberships VALUES($1,$2,$3,$4)', [
      organization,
      consumerProject,
      subject,
      'reader',
    ]);
    await source.query(
      'INSERT INTO app.dependencies(organization_id,consumer_project_id,provider_project_id) VALUES($1,$2,$3)',
      [organization, consumerProject, project],
    );
    await source.query(
      `INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at)
       VALUES($1,$2,$3,$4,$5,ARRAY['context:read'],clock_timestamp()+interval '1 hour'),
             ($6,$2,$7,$4,$8,ARRAY['context:read'],clock_timestamp()+interval '1 hour')`,
      [
        providerSession,
        organization,
        project,
        subject,
        providerTokenHash,
        consumerSession,
        consumerProject,
        consumerTokenHash,
      ],
    );
    await source.query(
      `INSERT INTO app.records(organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by)
       VALUES($1,$2,$3,'component_contract',1,'accepted','consumers',clock_timestamp()+interval '1 day',$4)`,
      [organization, project, record, subject],
    );
    await source.query(
      `INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,paths,state,created_by)
       VALUES($1,$2,$3,1,'Restore drill fixture','Synthetic context for an isolated backup restore.',$4,'accepted',$5)`,
      [organization, project, record, ['docs/restore-drill.md'], subject],
    );

    const historicalSecretRecord = randomUUID();
    const otherProjectSecretRecord = randomUUID();
    const inScopeCanary = `r8_${'R'.repeat(37)}`;
    const outOfScopeCanary = `r8_${'S'.repeat(37)}`;
    for (const [recordId, projectId] of [
      [historicalSecretRecord, project],
      [otherProjectSecretRecord, consumerProject],
    ]) {
      await source.query(
        `INSERT INTO app.records(organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by)
         VALUES($1,$2,$3,'decision',1,'accepted','project',clock_timestamp()+interval '1 day',$4)`,
        [organization, projectId, recordId, subject],
      );
    }
    await source.query(
      `INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,paths,state,created_by)
       VALUES($1,$2,$3,1,'Historical synthetic secret',$4,$5,'accepted',$6),
             ($1,$7,$8,1,'Other project synthetic secret',$9,$5,'accepted',$6)`,
      [
        organization,
        project,
        historicalSecretRecord,
        `Synthetic historical provider key ${inScopeCanary}`,
        ['docs/audit-fixture.md'],
        subject,
        consumerProject,
        otherProjectSecretRecord,
        `Synthetic out-of-scope provider key ${outOfScopeCanary}`,
      ],
    );
    const pagedAuditRecords = Array.from(
      { length: 105 },
      (_, index) => `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    );
    await source.query(
      `INSERT INTO app.records(organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by)
       SELECT $1,$2,fixture_id,'decision',1,'accepted','project',clock_timestamp()+interval '1 day',$4
       FROM unnest($3::uuid[]) AS fixture(fixture_id)`,
      [organization, project, pagedAuditRecords, subject],
    );
    await source.query(
      `INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,paths,state,created_by)
       SELECT $1,$2,fixture_id,1,'Historical scan page fixture','Synthetic safe historical version.',$4,'accepted',$5
       FROM unnest($3::uuid[]) AS fixture(fixture_id)`,
      [organization, project, pagedAuditRecords, ['docs/audit-fixture.md'], subject],
    );
    const audit = await auditProjectContextSecrets(
      { query: (sql, parameters) => source!.query(sql, parameters) },
      { projectId: project },
    );
    if (
      !audit.complete ||
      audit.scanned_versions !== 107 ||
      audit.findings.length !== 1 ||
      audit.findings[0]?.record_id !== historicalSecretRecord ||
      audit.findings[0]?.version !== 1 ||
      JSON.stringify(audit).includes(inScopeCanary) ||
      JSON.stringify(audit).includes(outOfScopeCanary)
    )
      throw new Error('Historical secret audit failed isolation or metadata-only reporting');
    const allProjectAudit = await auditAllProjectContextSecrets(
      { query: (sql, parameters) => source!.query(sql, parameters) },
      { maxVersionsPerProject: 1000 },
    );
    if (
      !allProjectAudit.complete ||
      allProjectAudit.scanned_projects !== 2 ||
      allProjectAudit.scanned_versions !== 108 ||
      allProjectAudit.findings.length !== 2 ||
      !allProjectAudit.findings.some(
        (finding) =>
          finding.project_id === project &&
          finding.record_id === historicalSecretRecord &&
          finding.version === 1,
      ) ||
      !allProjectAudit.findings.some(
        (finding) =>
          finding.project_id === consumerProject &&
          finding.record_id === otherProjectSecretRecord &&
          finding.version === 1,
      ) ||
      JSON.stringify(allProjectAudit).includes(inScopeCanary) ||
      JSON.stringify(allProjectAudit).includes(outOfScopeCanary)
    )
      throw new Error('All-project historical secret audit failed scope or metadata checks');
    await source.end();
    source = undefined;

    await run('docker', [
      'exec',
      container,
      'pg_dump',
      '--format=custom',
      '--no-owner',
      '-U',
      'postgres',
      '--dbname',
      sourceName,
      '--file',
      archivePath,
    ]);
    await run('docker', [
      'exec',
      container,
      'pg_restore',
      '--no-owner',
      '-U',
      'postgres',
      '--dbname',
      targetName,
      archivePath,
    ]);
    await run('docker', ['exec', container, 'rm', '-f', archivePath]).catch(() => {});
    await invokeMigrations(targetUrl.toString());

    restored = new pg.Client({ connectionString: targetUrl.toString() });
    await restored.connect();
    const migrationCount = Number(
      (await restored.query('SELECT count(*)::int AS count FROM public.schema_migrations')).rows[0]
        ?.count,
    );
    const expectedMigrations = (await readdir(new URL('../migrations/', import.meta.url))).filter(
      (file) => /^\d{3}_[a-z0-9_]+\.sql$/.test(file),
    ).length;
    if (migrationCount !== expectedMigrations)
      throw new Error('Restored database migration ledger is incomplete');
    const restoredRecord = await restored.query<{ content: string }>(
      'SELECT v.content FROM app.record_versions v WHERE v.record_id=$1 AND v.version=1',
      [record],
    );
    if (restoredRecord.rows[0]?.content !== 'Synthetic context for an isolated backup restore.')
      throw new Error('Restored database omitted the synthetic context fixture');

    // Simulate a deletion recorded after this archive was taken. Import metadata
    // first, gate both provider and dependent consumer auth, then replay as the
    // worker-bound role before allowing either project to authenticate.
    await restored.query(
      `INSERT INTO app.deletion_ledger(record_id,organization_id,project_id,reason)
       VALUES($1,$2,$3,'source_disabled')`,
      [record, organization, project],
    );
    await restored.query(
      `INSERT INTO app.project_recovery_gates(organization_id,project_id,state)
       VALUES($1,$2,'pending')`,
      [organization, project],
    );
    await restored.query(
      `INSERT INTO app.worker_project_bindings(login_role,organization_id,project_id)
       VALUES('postgres',$1,$2)`,
      [organization, project],
    );
    await restored.query('BEGIN');
    try {
      await restored.query('SET LOCAL ROLE context_app');
      const gatedSessions = await restored.query(
        `SELECT count(*)::int AS count FROM (
           SELECT * FROM app.authenticate_token($1)
           UNION ALL SELECT * FROM app.authenticate_token($2)
         ) authenticated`,
        [providerTokenHash, consumerTokenHash],
      );
      if (gatedSessions.rows[0]?.count !== 0)
        throw new Error('Restored provider or dependent consumer authenticated before replay');
    } finally {
      await restored.query('ROLLBACK');
    }
    await restored.query('BEGIN');
    let replayed: number;
    try {
      await restored.query('SET LOCAL ROLE context_worker');
      const result = await restored.query('SELECT app.replay_deletion_ledger($1,$2) AS replayed', [
        project,
        100,
      ]);
      replayed = Number(result.rows[0]?.replayed);
      await restored.query('COMMIT');
    } catch (error) {
      await restored.query('ROLLBACK');
      throw error;
    }
    if (replayed !== 1) throw new Error('Restore deletion replay did not scrub the fixture');
    const scrubbedRecord = await restored.query<{
      title: string;
      content: string;
      paths: string[];
    }>(
      `SELECT v.title,v.content,v.paths FROM app.records r
       JOIN app.record_versions v ON v.record_id=r.id AND v.version=r.current_version
       WHERE r.id=$1 AND r.state='revoked'`,
      [record],
    );
    if (
      scrubbedRecord.rows[0]?.title !== 'Restored context removed' ||
      scrubbedRecord.rows[0]?.content !==
        'This context was removed from the deletion ledger during recovery.' ||
      scrubbedRecord.rows[0]?.paths.length !== 0
    )
      throw new Error('Restore replay left context text or paths searchable');
    const recoveryGate = await restored.query<{ state: string }>(
      'SELECT state FROM app.project_recovery_gates WHERE project_id=$1',
      [project],
    );
    if (recoveryGate.rows[0]?.state !== 'ready')
      throw new Error('Restore replay did not reopen the provider recovery gate');
    const consumerInvalidation = await restored.query(
      `SELECT 1 FROM app.changes WHERE project_id=$1 AND record_id=$2 AND event_kind='invalidate'`,
      [consumerProject, record],
    );
    if (consumerInvalidation.rowCount !== 1)
      throw new Error('Restore replay did not invalidate the dependent consumer cache');
    await restored.query('BEGIN');
    try {
      await restored.query('SET LOCAL ROLE context_app');
      const reopenedSessions = await restored.query(
        `SELECT count(*)::int AS count FROM (
           SELECT * FROM app.authenticate_token($1)
           UNION ALL SELECT * FROM app.authenticate_token($2)
         ) authenticated`,
        [providerTokenHash, consumerTokenHash],
      );
      if (reopenedSessions.rows[0]?.count !== 2)
        throw new Error('Restore replay failed to reopen provider and consumer authentication');
    } finally {
      await restored.query('ROLLBACK');
    }
    process.stdout.write(
      'PASS: post-backup deletion replay gated provider/consumer auth, scrubbed restored context, emitted invalidation, and reopened access.\n',
    );
    const policies = await restored.query<{
      records_forced: boolean;
      versions_forced: boolean;
      api_cannot_read_sessions: boolean;
      api_cannot_read_rate_buckets: boolean;
      api_can_consume_rate_limit: boolean;
    }>(
      `SELECT
         (SELECT relforcerowsecurity FROM pg_class WHERE oid='app.records'::regclass) AS records_forced,
         (SELECT relforcerowsecurity FROM pg_class WHERE oid='app.record_versions'::regclass) AS versions_forced,
         NOT has_table_privilege('context_app','app.sessions','SELECT') AS api_cannot_read_sessions,
         NOT has_table_privilege('context_app','app.rate_limit_buckets','SELECT') AS api_cannot_read_rate_buckets,
         has_function_privilege('context_app','app.consume_rate_limit(text,integer,integer)','EXECUTE') AS api_can_consume_rate_limit`,
    );
    if (
      !policies.rows[0]?.records_forced ||
      !policies.rows[0]?.versions_forced ||
      !policies.rows[0]?.api_cannot_read_sessions ||
      !policies.rows[0]?.api_cannot_read_rate_buckets ||
      !policies.rows[0]?.api_can_consume_rate_limit
    )
      throw new Error('Restored database security policies or grants are incomplete');

    await restored.query('BEGIN');
    try {
      await restored.query('SET LOCAL ROLE context_app');
      const hidden = await restored.query('SELECT id FROM app.records');
      if (hidden.rows.length !== 0)
        throw new Error('Restored forced RLS exposed context without a principal');
    } finally {
      await restored.query('ROLLBACK');
    }
    await restored.query('BEGIN');
    let privateTableDenied = false;
    try {
      await restored.query('SET LOCAL ROLE context_app');
      await restored.query('SELECT token_hash FROM app.sessions');
    } catch {
      privateTableDenied = true;
    } finally {
      await restored.query('ROLLBACK');
    }
    if (!privateTableDenied) throw new Error('Restored app role could read credential storage');
    await restored.query('BEGIN');
    try {
      await restored.query('SET LOCAL ROLE context_app');
      const limiter = await restored.query<{ current_count: number }>(
        'SELECT * FROM app.consume_rate_limit($1,$2,$3)',
        [createHash('sha256').update(randomUUID()).digest('hex'), 3, 60000],
      );
      if (Number(limiter.rows[0]?.current_count) !== 1)
        throw new Error('Restored shared rate-limit function did not execute');
    } finally {
      await restored.query('ROLLBACK');
    }
    process.stdout.write(
      'PASS: synthetic custom-format backup restored with RLS and runtime grants intact.\n',
    );
  } finally {
    await source?.end().catch(() => {});
    await restored?.end().catch(() => {});
    if (adminConnected) {
      await admin
        .query(`DROP DATABASE IF EXISTS "${targetName}" WITH (FORCE)`)
        .catch(() => undefined);
      await admin
        .query(`DROP DATABASE IF EXISTS "${sourceName}" WITH (FORCE)`)
        .catch(() => undefined);
      await admin.end().catch(() => {});
    }
    await run('docker', ['exec', container, 'rm', '-f', archivePath]).catch(() => {});
  }
}

try {
  stage = 'container startup';
  await run(
    'docker',
    [
      'run',
      '--detach',
      '--rm',
      '--name',
      name,
      '-e',
      'POSTGRES_PASSWORD',
      '-p',
      '127.0.0.1::5432',
      'postgres:18.1-alpine',
    ],
    { env: { ...process.env, POSTGRES_PASSWORD: password } },
  );
  started = true;
  const { stdout } = await run('docker', ['port', name, '5432/tcp']);
  const port = Number(stdout.trim().split(':').at(-1));
  if (!Number.isInteger(port) || port < 1) throw new Error('No test database port');
  const url = new URL(`postgresql://postgres@127.0.0.1:${port}/postgres`);
  url.password = password;
  let ready = false;
  for (let attempt = 0; attempt < 30; attempt++) {
    const check = new pg.Client({
      connectionString: url.toString(),
      connectionTimeoutMillis: 1000,
    });
    try {
      await check.connect();
      const statement = await check.query<{ sql: string }>(
        "SELECT format('CREATE ROLE context_app LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS', $1::text) AS sql",
        [appPassword],
      );
      await check.query(statement.rows[0]!.sql);
      ready = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    } finally {
      await check.end();
    }
  }
  if (!ready) throw new Error('Database did not become ready');
  stage = 'PostgreSQL TLS setup';
  tlsDirectory = await mkdtemp(join(tmpdir(), 'context-postgres-tls-'));
  await chmod(tlsDirectory, 0o700);
  await verifyPostgresTls(name, url, tlsDirectory);
  stage = 'isolated PostgreSQL migration and operator integration';
  const workdir = await mkdtemp(join(tmpdir(), 'context-operator-'));
  try {
    const env = {
      ...process.env,
      NODE_ENV: 'development',
      DB_TLS: 'false',
      PUBLIC_URL: 'https://context.example',
      MIGRATION_DATABASE_URL: url.toString(),
      SOURCE_SECRET_ENCRYPTION_KEY: sourceSecretEncryptionKey,
    };
    const invoke = (script: string) => {
      stage = `operator integration: ${script}`;
      return run(
        process.execPath,
        ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL(script, import.meta.url))],
        { cwd: workdir, env },
      );
    };
    const deletionLedger = (...args: string[]) => {
      stage = `deletion ledger integration: ${args[0] ?? 'command'}`;
      return run(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./deletion-ledger.ts', import.meta.url)),
          ...args,
        ],
        { cwd: workdir, env },
      );
    };
    await invoke('./migrate.ts');
    await invoke('./migrate.ts');
    await invoke('./bootstrap.ts');
    await chmod(join(workdir, '.local'), 0o700);
    const localDirectoryStat = await stat(join(workdir, '.local'));
    if ((localDirectoryStat.mode & 0o777) !== 0o700)
      throw new Error('PostgreSQL integration local directory is not private');
    const runBetaInit = (...args: string[]) => {
      stage = 'beta project-scoped credential integration';
      return run(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./beta-init.ts', import.meta.url)),
          ...args,
        ],
        { cwd: workdir, env },
      );
    };
    const runBetaTeammate = (...args: string[]) => {
      stage = 'atomic individual teammate credential integration';
      return run(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./beta-teammate.ts', import.meta.url)),
          ...args,
        ],
        { cwd: workdir, env },
      );
    };
    const runAdminCommand = (...args: string[]) => {
      stage = `beta credential lifecycle integration: ${args[0] ?? 'command'}`;
      return run(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./admin.ts', import.meta.url)),
          ...args,
        ],
        { cwd: workdir, env },
      );
    };
    const betaFirstOutput = '.local/beta-first.json';
    const betaFirstCommand = await runBetaInit(
      '--org-name',
      'Synthetic beta organization',
      '--project-name',
      'Shared library',
      '--role',
      'contributor',
      '--ttl',
      '28800',
      '--output',
      betaFirstOutput,
    );
    const betaFirst = JSON.parse(await readFile(join(workdir, betaFirstOutput), 'utf8')) as {
      token: string;
      organization_id: string;
      project_id: string;
      subject_id: string;
      session_id: string;
      scopes: string[];
      mcp_url: string;
    };
    if (betaFirstCommand.stdout.includes(betaFirst.token))
      throw new Error('Beta initializer printed the shared bearer token');
    const betaFirstMode = await stat(join(workdir, betaFirstOutput));
    if ((betaFirstMode.mode & 0o777) !== 0o600)
      throw new Error('Beta initializer did not create a mode-0600 credential file');
    const betaTeammateOutput = '.local/beta-teammate.json';
    const betaTeammateCommand = await runBetaTeammate(
      '--organization-id',
      betaFirst.organization_id,
      '--project-id',
      betaFirst.project_id,
      '--role',
      'contributor',
      '--work-write',
      'true',
      '--explore',
      'true',
      '--ttl',
      '28800',
      '--output',
      betaTeammateOutput,
    );
    const betaTeammate = JSON.parse(await readFile(join(workdir, betaTeammateOutput), 'utf8')) as {
      token: string;
      organization_id: string;
      project_id: string;
      subject_id: string;
      session_id: string;
      scopes: string[];
      mcp_url: string;
    };
    if (
      betaTeammateCommand.stdout.includes(betaTeammate.token) ||
      betaTeammate.organization_id !== betaFirst.organization_id ||
      betaTeammate.project_id !== betaFirst.project_id ||
      betaTeammate.subject_id === betaFirst.subject_id ||
      betaTeammate.session_id === betaFirst.session_id ||
      betaTeammate.scopes.join(',') !== 'context:read,context:publish,work:write,context:explore'
    )
      throw new Error(
        'Individual beta teammate credential was not independent and least-privileged',
      );
    const betaTeammateMode = await stat(join(workdir, betaTeammateOutput));
    if ((betaTeammateMode.mode & 0o777) !== 0o600)
      throw new Error('Teammate credential was not created mode 0600');
    const invalidTeammateFile = '.local/beta-invalid-project.json';
    try {
      await runBetaTeammate(
        '--organization-id',
        betaFirst.organization_id,
        '--project-id',
        randomUUID(),
        '--output',
        invalidTeammateFile,
      );
      throw new Error(
        'Teammate provisioning unexpectedly accepted a project outside the organization',
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.includes('unexpectedly accepted a project outside')
      )
        throw error;
    }
    if ((await readdir(join(workdir, '.local'))).includes(invalidTeammateFile))
      throw new Error('Failed teammate provisioning left a bearer file behind');
    let readerWorkScopeRejected = false;
    try {
      await runBetaInit(
        '--organization-id',
        betaFirst.organization_id,
        '--subject-id',
        betaFirst.subject_id,
        '--project-name',
        'Invalid reader work scope',
        '--role',
        'reader',
        '--work-write',
        'true',
        '--output',
        '.local/beta-invalid-reader.json',
      );
    } catch {
      readerWorkScopeRejected = true;
    }
    if (
      !readerWorkScopeRejected ||
      (await readdir(join(workdir, '.local'))).includes('beta-invalid-reader.json')
    )
      throw new Error('Beta initializer issued work:write to a reader credential');
    const betaSecondOutput = '.local/beta-second.json';
    const betaSecondCommand = await runBetaInit(
      '--organization-id',
      betaFirst.organization_id,
      '--subject-id',
      betaFirst.subject_id,
      '--project-name',
      'Payments service',
      '--depends-on',
      betaFirst.project_id,
      '--role',
      'reader',
      '--ttl',
      '28800',
      '--output',
      betaSecondOutput,
    );
    const betaSecond = JSON.parse(await readFile(join(workdir, betaSecondOutput), 'utf8')) as {
      token: string;
      organization_id: string;
      project_id: string;
      subject_id: string;
      session_id: string;
      scopes: string[];
      mcp_url: string;
    };
    if (
      betaSecondCommand.stdout.includes(betaSecond.token) ||
      betaSecond.organization_id !== betaFirst.organization_id ||
      betaSecond.subject_id !== betaFirst.subject_id ||
      betaSecond.project_id === betaFirst.project_id ||
      betaSecond.token === betaFirst.token ||
      betaFirst.scopes.join(',') !== 'context:read,context:publish' ||
      betaSecond.scopes.join(',') !== 'context:read' ||
      betaSecond.mcp_url === betaFirst.mcp_url
    )
      throw new Error('Beta project credential is not isolated or least-privileged');
    const betaSecondMode = await stat(join(workdir, betaSecondOutput));
    if ((betaSecondMode.mode & 0o777) !== 0o600)
      throw new Error('Additional beta credential was not mode 0600');
    const betaWorkOutput = '.local/beta-work.json';
    const betaWorkCommand = await runBetaInit(
      '--organization-id',
      betaFirst.organization_id,
      '--subject-id',
      betaFirst.subject_id,
      '--project-name',
      'Task workflow',
      '--role',
      'contributor',
      '--work-write',
      'true',
      '--explore',
      'true',
      '--ttl',
      '28800',
      '--output',
      betaWorkOutput,
    );
    const betaWork = JSON.parse(await readFile(join(workdir, betaWorkOutput), 'utf8')) as {
      token: string;
      organization_id: string;
      project_id: string;
      subject_id: string;
      session_id: string;
      scopes: string[];
      mcp_url: string;
    };
    if (
      betaWorkCommand.stdout.includes(betaWork.token) ||
      betaWork.organization_id !== betaFirst.organization_id ||
      betaWork.subject_id !== betaFirst.subject_id ||
      betaWork.project_id === betaFirst.project_id ||
      betaWork.project_id === betaSecond.project_id ||
      betaWork.scopes.join(',') !== 'context:read,context:publish,work:write,context:explore'
    )
      throw new Error('Optional beta work scope was not project-bound or least-privileged');
    const betaWorkMode = await stat(join(workdir, betaWorkOutput));
    if ((betaWorkMode.mode & 0o777) !== 0o600)
      throw new Error('Work-enabled beta credential was not mode 0600');
    const betaDb = new pg.Client({ connectionString: url.toString() });
    await betaDb.connect();
    try {
      const betaSessions = await betaDb.query<{
        id: string;
        project_id: string;
        token_hash: string;
        scopes: string[];
        expires_at: Date;
      }>(
        'SELECT id,project_id,token_hash,scopes,expires_at FROM app.sessions WHERE id=ANY($1::uuid[]) ORDER BY project_id,id',
        [
          [
            betaFirst.session_id,
            betaTeammate.session_id,
            betaSecond.session_id,
            betaWork.session_id,
          ],
        ],
      );
      const expectedDigests = new Map([
        [betaFirst.session_id, createHash('sha256').update(betaFirst.token).digest('hex')],
        [betaTeammate.session_id, createHash('sha256').update(betaTeammate.token).digest('hex')],
        [betaSecond.session_id, createHash('sha256').update(betaSecond.token).digest('hex')],
        [betaWork.session_id, createHash('sha256').update(betaWork.token).digest('hex')],
      ]);
      if (
        betaSessions.rows.length !== 4 ||
        betaSessions.rows.some(
          (session) =>
            session.token_hash !== expectedDigests.get(session.id) ||
            new Date(session.expires_at).getTime() > Date.now() + 28800_000 ||
            new Date(session.expires_at).getTime() <= Date.now(),
        )
      )
        throw new Error('Beta credentials were not stored as project-bound, expiring digests');
      const teammateMembership = await betaDb.query(
        'SELECT 1 FROM app.memberships WHERE project_id=$1 AND subject_id=$2 AND role=$3',
        [betaFirst.project_id, betaTeammate.subject_id, 'contributor'],
      );
      if (teammateMembership.rowCount !== 1)
        throw new Error('Individual beta teammate membership was not created');
      await runAdminCommand('session.revoke', '--session', betaTeammate.session_id);
      const [revokedTeammate, activeOwner] = await Promise.all([
        betaDb.query('SELECT * FROM app.authenticate_token($1)', [
          createHash('sha256').update(betaTeammate.token).digest('hex'),
        ]),
        betaDb.query('SELECT * FROM app.authenticate_token($1)', [
          createHash('sha256').update(betaFirst.token).digest('hex'),
        ]),
      ]);
      if (revokedTeammate.rowCount !== 0 || activeOwner.rowCount !== 1)
        throw new Error(
          'Revoking one beta teammate affected the other credential or failed to revoke',
        );
      const dependency = await betaDb.query(
        'SELECT 1 FROM app.dependencies WHERE consumer_project_id=$1 AND provider_project_id=$2',
        [betaSecond.project_id, betaFirst.project_id],
      );
      if (dependency.rowCount !== 1) throw new Error('Beta project dependency was not recorded');
    } finally {
      await betaDb.end();
    }
    const providerKeyFile = await open(join(workdir, '.local/provider-key'), 'wx', 0o600);
    await providerKeyFile.writeFile(`${providerCredentialEncryptionKey}\n`);
    await providerKeyFile.sync();
    await providerKeyFile.close();
    const permissions = await stat(join(workdir, '.local/connections.json'));
    if ((permissions.mode & 0o777) !== 0o600) throw new Error('Unsafe credential file permissions');
    let refused = false;
    try {
      await invoke('./bootstrap.ts');
    } catch {
      refused = true;
    }
    if (!refused) throw new Error('Bootstrap overwrote credentials');
    let nextOperatorStage: string | undefined;
    const admin = (...args: string[]) => {
      stage = nextOperatorStage ?? `operator command: ${args[0] ?? 'unknown'}`;
      nextOperatorStage = undefined;
      return run(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./admin.ts', import.meta.url)),
          ...args,
        ],
        { cwd: workdir, env },
      );
    };
    const identifier = (text: string, name: string) => {
      const value = new RegExp(`^${name}=([0-9a-f-]{36})$`, 'm').exec(text)?.[1];
      if (!value) throw new Error(`Missing ${name} from operator command`);
      return value;
    };
    const db = new pg.Client({ connectionString: url.toString() });
    db.on('error', () => {});
    await db.connect();
    const org = identifier(
      (await admin('organization.create', '--name', 'Operator test')).stdout,
      'organization_id',
    );
    const provider = identifier(
      (await admin('project.create', '--organization', org, '--name', 'Provider')).stdout,
      'project_id',
    );
    const consumer = identifier(
      (await admin('project.create', '--organization', org, '--name', 'Consumer')).stdout,
      'project_id',
    );
    const workerProject = identifier(
      (await admin('project.create', '--organization', org, '--name', 'Worker isolation')).stdout,
      'project_id',
    );
    stage = 'project-bound beta worker provisioning';
    const workerOutputDirectory = join(workdir, '.local', 'worker');
    const workerProvision = await run(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        fileURLToPath(new URL('./beta-worker.ts', import.meta.url)),
        '--organization-id',
        org,
        '--project-id',
        workerProject,
        '--output-dir',
        workerOutputDirectory,
      ],
      { cwd: workdir, env: { ...env, PUBLIC_URL: 'http://127.0.0.1:3000' } },
    );
    stage = 'project-bound beta worker output validation';
    if (
      workerProvision.stdout.includes('ctx_') ||
      workerProvision.stdout.includes(sourceSecretEncryptionKey) ||
      !workerProvision.stdout.includes(`project_id=${workerProject}`)
    )
      throw new Error('Beta worker provisioning printed a secret or omitted project metadata');
    const workerFiles = {
      credential: join(workerOutputDirectory, 'context-worker.json'),
      databaseUrl: join(workerOutputDirectory, 'worker-database-url'),
      encryptionKey: join(workerOutputDirectory, 'provider-encryption-key'),
      env: join(workerOutputDirectory, 'worker.env'),
    };
    stage = 'project-bound beta worker secret-file validation';
    for (const path of Object.values(workerFiles)) {
      const mode = (await stat(path)).mode & 0o777;
      if (mode !== 0o600) throw new Error('Beta worker secret file mode was not 0600');
    }
    const workerCredential = JSON.parse(await readFile(workerFiles.credential, 'utf8')) as {
      token: string;
      session_id: string;
      project_id: string;
      scopes: string[];
      source_publisher: boolean;
      expires_at: string;
    };
    if (
      workerCredential.project_id !== workerProject ||
      workerCredential.source_publisher !== true ||
      workerCredential.scopes.join(',') !== 'context:read,context:publish' ||
      workerProvision.stdout.includes(workerCredential.token)
    )
      throw new Error('Beta worker credential was not project-scoped or least-privileged');
    const workerConfig = await readFile(workerFiles.env, 'utf8');
    if (
      workerConfig.includes(workerCredential.token) ||
      workerConfig.includes(sourceSecretEncryptionKey) ||
      workerConfig.includes(new URL(await readFile(workerFiles.databaseUrl, 'utf8')).password)
    )
      throw new Error('Beta worker environment file contains a credential');
    const betaWorkerRole = new URL(await readFile(workerFiles.databaseUrl, 'utf8')).username;
    stage = 'project-bound beta worker database binding validation';
    const workerRoleState = await db.query<{
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      member: boolean;
      project_id: string;
    }>(
      `SELECT r.rolcanlogin,r.rolsuper,r.rolbypassrls,
        pg_has_role(r.oid,'context_worker','MEMBER') AS member,b.project_id
       FROM pg_roles r JOIN app.worker_project_bindings b ON b.login_role=r.rolname
       WHERE r.rolname=$1`,
      [betaWorkerRole],
    );
    const workerRoleInfo = workerRoleState.rows[0];
    if (
      !workerRoleInfo?.rolcanlogin ||
      workerRoleInfo.rolsuper ||
      workerRoleInfo.rolbypassrls ||
      !workerRoleInfo.member ||
      workerRoleInfo.project_id !== workerProject
    )
      throw new Error('Beta worker database login did not have one project-only binding');
    const workerConnection = new pg.Client({
      connectionString: await readFile(workerFiles.databaseUrl, 'utf8'),
    });
    stage = 'project-bound beta worker login isolation';
    try {
      await workerConnection.connect();
      await workerConnection.query('SET ROLE context_worker');
      const activeProject = await workerConnection.query<{ project_id: string }>(
        'SELECT app.worker_active_project() AS project_id',
      );
      if (activeProject.rows[0]?.project_id !== workerProject)
        throw new Error('Beta worker authenticated outside its configured project');
      let crossProjectDenied = false;
      try {
        await workerConnection.query('SELECT app.worker_dispatch_context_fanout($1,1,1)', [
          consumer,
        ]);
      } catch {
        crossProjectDenied = true;
      }
      if (!crossProjectDenied) throw new Error('Beta worker accessed another project');
    } finally {
      await workerConnection.end();
    }
    stage = 'project-bound beta worker revocation';
    const workerRevocation = await run(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        fileURLToPath(new URL('./beta-worker-revoke.ts', import.meta.url)),
        '--project-id',
        workerProject,
        '--secret-dir',
        workerOutputDirectory,
      ],
      { cwd: workdir, env },
    );
    if (
      !workerRevocation.stdout.includes(`project_id=${workerProject}`) ||
      !workerRevocation.stdout.includes('worker_revoked=true') ||
      workerRevocation.stdout.includes(workerCredential.token)
    )
      throw new Error('Beta worker revocation did not report safe project metadata');
    let workerDirectoryRemains = true;
    try {
      await stat(workerOutputDirectory);
    } catch {
      workerDirectoryRemains = false;
    }
    const retiredWorker = await db.query<{
      role_exists: boolean;
      binding_exists: boolean;
      revoked: boolean;
      event_count: number;
    }>(
      `SELECT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=$1) AS role_exists,
        EXISTS(SELECT 1 FROM app.worker_project_bindings WHERE project_id=$2) AS binding_exists,
        EXISTS(SELECT 1 FROM app.sessions WHERE id=$3 AND revoked_at IS NOT NULL) AS revoked,
        (SELECT count(*)::int FROM app.operator_events WHERE project_id=$2 AND operation IN ('session.revoke','worker.unbind')) AS event_count`,
      [betaWorkerRole, workerProject, workerCredential.session_id],
    );
    const retiredWorkerState = retiredWorker.rows[0];
    if (
      workerDirectoryRemains ||
      retiredWorkerState?.role_exists ||
      retiredWorkerState?.binding_exists ||
      !retiredWorkerState?.revoked ||
      Number(retiredWorkerState.event_count) < 2
    )
      throw new Error('Beta worker revocation left active credentials or secret files');
    const reusableEnabled = await admin(
      'project.reusable.set',
      '--project',
      provider,
      '--enabled',
      'true',
    );
    if (!reusableEnabled.stdout.includes('reusable_sharing=true'))
      throw new Error('Operator failed to enable reusable context sharing');
    await admin('project.reusable.set', '--project', provider, '--enabled', 'false');
    const agentContractsEnabled = await admin(
      'project.agent_contracts.set',
      '--project',
      provider,
      '--enabled',
      'true',
    );
    if (!agentContractsEnabled.stdout.includes('agent_contract_sharing=true'))
      throw new Error('Operator failed to enable agent contract sharing');
    await admin('project.agent_contracts.set', '--project', provider, '--enabled', 'false');
    const sourceOutput = await admin(
      'source.register',
      '--organization',
      org,
      '--project',
      provider,
      '--type',
      'gitlab_project',
      '--ref',
      'platform/shared-library',
      '--secret-output',
      '.local/gitlab-hook-token',
    );
    const sourceId = identifier(sourceOutput.stdout, 'source_id');
    let incompleteVisibilityConfirmationRejected = false;
    try {
      await admin(
        'source.visibility.confirm',
        '--source',
        sourceId,
        '--all-members-authorized',
        'false',
      );
    } catch {
      incompleteVisibilityConfirmationRejected = true;
    }
    if (!incompleteVisibilityConfirmationRejected)
      throw new Error('Operator accepted an incomplete source visibility confirmation');
    await admin(
      'source.visibility.confirm',
      '--source',
      sourceId,
      '--all-members-authorized',
      'true',
    );
    const webhookSecret = (
      await readFile(join(workdir, '.local/gitlab-hook-token'), 'utf8')
    ).trim();
    const webhookSecretMode = await stat(join(workdir, '.local/gitlab-hook-token'));
    if ((webhookSecretMode.mode & 0o777) !== 0o600)
      throw new Error('GitLab webhook secret file was not mode 0600');
    if (sourceOutput.stdout.includes(webhookSecret))
      throw new Error('Operator command printed the GitLab webhook secret');
    const providerCredential = 'synthetic-gitlab-read-token';
    const providerCredentialPath = join(workdir, '.local/provider-token');
    const providerCredentialFile = await open(providerCredentialPath, 'wx', 0o600);
    await providerCredentialFile.writeFile(`${providerCredential}\n`);
    await providerCredentialFile.sync();
    await providerCredentialFile.close();
    await symlink('provider-token', join(workdir, '.local/provider-token-link'));
    let symlinkRejected = false;
    try {
      nextOperatorStage = 'rejecting a symlinked GitLab credential file';
      await admin(
        'source.credential.set',
        '--source',
        sourceId,
        '--input',
        '.local/provider-token-link',
        '--key-file',
        '.local/provider-key',
      );
    } catch {
      symlinkRejected = true;
    }
    if (!symlinkRejected) throw new Error('Operator accepted a symlink for provider credentials');
    nextOperatorStage = 'importing a GitLab provider credential';
    const providerCredentialOutput = await admin(
      'source.credential.set',
      '--source',
      sourceId,
      '--input',
      '.local/provider-token',
      '--key-file',
      '.local/provider-key',
    );
    if (providerCredentialOutput.stdout.includes(providerCredential))
      throw new Error('Operator command printed the provider credential');
    const slackSourceOutput = await admin(
      'source.register',
      '--organization',
      org,
      '--project',
      provider,
      '--type',
      'slack_channel',
      '--ref',
      'C0123456789',
    );
    const slackSourceId = identifier(slackSourceOutput.stdout, 'source_id');
    let slackCredentialRejected = false;
    try {
      nextOperatorStage = 'rejecting a Slack metadata credential';
      await admin(
        'source.credential.set',
        '--source',
        slackSourceId,
        '--input',
        '.local/provider-token',
        '--key-file',
        '.local/provider-key',
      );
    } catch {
      slackCredentialRejected = true;
    }
    stage = 'verifying Slack credential CLI rejection';
    if (!slackCredentialRejected)
      throw new Error(
        'Operator accepted an unused provider credential for a Slack metadata source',
      );
    const sourceCheckDb = new pg.Client({ connectionString: url.toString() });
    await sourceCheckDb.connect();
    try {
      const slackCredential = await sourceCheckDb.query(
        `SELECT provider_credential_ciphertext FROM app.source_registry WHERE id=$1`,
        [slackSourceId],
      );
      if (slackCredential.rows[0]?.provider_credential_ciphertext !== null)
        throw new Error('Slack metadata source unexpectedly retained a provider credential');
    } finally {
      await sourceCheckDb.end();
    }
    stage = 'verifying PostgreSQL Slack credential constraint';
    let directSlackCredentialRejected = false;
    const constraintDb = new pg.Client({ connectionString: url.toString() });
    await constraintDb.connect();
    try {
      stage = 'reading Slack source registration metadata';
      const slackSourceType = await constraintDb.query(
        'SELECT source_type FROM app.source_registry WHERE id=$1',
        [slackSourceId],
      );
      stage = 'checking Slack source registration metadata';
      if (slackSourceType.rows[0]?.source_type !== 'slack_channel')
        throw new Error('Registered Slack source did not retain its metadata-only type');
      stage = 'testing PostgreSQL Slack credential constraint';
      await constraintDb.query('BEGIN');
      await constraintDb.query('SAVEPOINT slack_provider_credential');
      try {
        await constraintDb.query(
          `UPDATE app.source_registry SET provider_credential_ciphertext=$2,
           provider_credential_nonce=$3,provider_credential_tag=$4 WHERE id=$1`,
          [slackSourceId, Buffer.alloc(1), Buffer.alloc(12), Buffer.alloc(16)],
        );
      } catch (error) {
        directSlackCredentialRejected =
          (error as { constraint?: unknown }).constraint ===
          'source_provider_credentials_gitlab_only';
      } finally {
        await constraintDb.query('ROLLBACK TO SAVEPOINT slack_provider_credential');
        await constraintDb.query('RELEASE SAVEPOINT slack_provider_credential');
      }
    } finally {
      await constraintDb.query('ROLLBACK').catch(() => undefined);
      await constraintDb.end();
    }
    if (!directSlackCredentialRejected)
      throw new Error(
        'PostgreSQL accepted provider credential material for a Slack metadata source',
      );
    stage = 'continuing operator integration';
    let urlRejected = false;
    try {
      await admin(
        'source.register',
        '--organization',
        org,
        '--project',
        provider,
        '--type',
        'slack_channel',
        '--ref',
        'https://example.invalid/channel',
      );
    } catch {
      urlRejected = true;
    }
    if (!urlRejected) throw new Error('Source registry accepted a URL instead of a provider ID');
    let ttlRejected = false;
    try {
      await admin(
        'session.create',
        '--organization',
        org,
        '--project',
        provider,
        '--subject',
        '00000000-0000-0000-0000-000000000000',
        '--scopes',
        'context:read',
        '--ttl',
        '2592001',
        '--output',
        '.local/too-long.json',
      );
    } catch {
      ttlRejected = true;
    }
    if (!ttlRejected) throw new Error('Operator issued a user session beyond thirty days');
    const subject = identifier(
      (await admin('subject.create', '--organization', org)).stdout,
      'subject_id',
    );
    await admin(
      'membership.set',
      '--organization',
      org,
      '--project',
      provider,
      '--subject',
      subject,
      '--role',
      'contributor',
    );
    const monthResult = await admin(
      'session.create',
      '--organization',
      org,
      '--project',
      provider,
      '--subject',
      subject,
      '--scopes',
      'context:read,context:publish',
      '--ttl',
      '2592000',
      '--output',
      '.local/month-user.json',
    );
    const monthCredential = JSON.parse(
      await readFile(join(workdir, '.local/month-user.json'), 'utf8'),
    ) as { token: string; session_id: string; expires_at: string };
    if (
      monthResult.stdout.includes(monthCredential.token) ||
      Math.abs(Date.parse(monthCredential.expires_at) - Date.now() - 2592000_000) > 60000
    )
      throw new Error('Monthly user credential issuance failed or exposed a bearer');
    const monthAuth = await db.query('SELECT * FROM app.authenticate_token($1)', [
      createHash('sha256').update(monthCredential.token).digest('hex'),
    ]);
    if (monthAuth.rows[0]?.session_id !== monthCredential.session_id)
      throw new Error('Monthly user session did not authenticate');
    await admin('session.revoke', '--session', monthCredential.session_id);
    if (
      (
        await db.query('SELECT * FROM app.authenticate_token($1)', [
          createHash('sha256').update(monthCredential.token).digest('hex'),
        ])
      ).rows.length
    )
      throw new Error('Monthly session remained usable after revocation');
    let monthSourceRejected = false;
    try {
      await admin(
        'session.create',
        '--organization',
        org,
        '--project',
        provider,
        '--subject',
        subject,
        '--scopes',
        'context:read,context:publish',
        '--source-publisher',
        'true',
        '--ttl',
        '2592000',
        '--output',
        '.local/month-source.json',
      );
    } catch {
      monthSourceRejected = true;
    }
    if (!monthSourceRejected) throw new Error('Source publisher received a monthly credential');
    const feedbackSession = randomUUID();
    const feedbackRecord = randomUUID();
    await db.query(
      `INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at)
       VALUES($1,$2,$3,$4,$5,ARRAY['context:read','context:publish'],clock_timestamp()+interval '1 hour')`,
      [
        feedbackSession,
        org,
        provider,
        subject,
        createHash('sha256').update(randomBytes(32)).digest('hex'),
      ],
    );
    await db.query(
      `INSERT INTO app.records(organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by)
       VALUES($1,$2,$3,'component_contract',1,'accepted','project',clock_timestamp()+interval '1 day',$4)`,
      [org, provider, feedbackRecord, subject],
    );
    await db.query(
      `INSERT INTO app.record_versions(organization_id,project_id,record_id,version,title,content,paths,state,created_by)
       VALUES($1,$2,$3,1,'Synthetic feedback contract','Synthetic fixture content.','{}','accepted',$4)`,
      [org, provider, feedbackRecord, subject],
    );
    await db.query(
      `INSERT INTO app.context_feedback(organization_id,project_id,subject_id,session_id,record_id,version,rating)
       VALUES($1,$2,$3,$4,$5,1,'useful')`,
      [org, provider, subject, feedbackSession, feedbackRecord],
    );
    const feedbackSummary = await admin('feedback.summary', '--project', provider, '--days', '30');
    if (
      !feedbackSummary.stdout.includes('feedback_summary=') ||
      !feedbackSummary.stdout.includes('component_contract') ||
      !feedbackSummary.stdout.includes('useful') ||
      !feedbackSummary.stdout.includes('"count":1') ||
      feedbackSummary.stdout.includes(feedbackSession)
    )
      throw new Error('Feedback summary did not return privacy-preserving aggregate counts');
    await admin(
      'membership.set',
      '--organization',
      org,
      '--project',
      consumer,
      '--subject',
      subject,
      '--role',
      'reader',
    );
    // Membership changes invalidate source visibility until the worker verifies
    // the complete mapped roster.
    await admin(
      'source.visibility.confirm',
      '--source',
      sourceId,
      '--all-members-authorized',
      'true',
    );
    await admin('project.sharing.set', '--project', provider, '--enabled', 'true');
    await admin(
      'dependency.add',
      '--organization',
      org,
      '--consumer',
      consumer,
      '--provider',
      provider,
    );
    let reviewerDenied = false;
    try {
      await admin(
        'session.create',
        '--organization',
        org,
        '--project',
        provider,
        '--subject',
        subject,
        '--scopes',
        'context:read,context:review',
        '--ttl',
        '900',
        '--output',
        '.local/denied.json',
      );
    } catch {
      reviewerDenied = true;
    }
    if (!reviewerDenied) throw new Error('Contributor received a reviewer credential');
    let restrictedReadAcknowledgementRequired = false;
    try {
      await admin(
        'session.create',
        '--organization',
        org,
        '--project',
        provider,
        '--subject',
        subject,
        '--scopes',
        'context:read,context:read_restricted',
        '--ttl',
        '900',
        '--output',
        '.local/restricted-without-ack.json',
      );
    } catch {
      restrictedReadAcknowledgementRequired = true;
    }
    if (
      !restrictedReadAcknowledgementRequired ||
      (await readdir(join(workdir, '.local'))).includes('restricted-without-ack.json')
    )
      throw new Error(
        'Operator issued restricted-read scope without the local-agent acknowledgement',
      );
    const localOnlyCredential = await admin(
      'session.create',
      '--organization',
      org,
      '--project',
      provider,
      '--subject',
      subject,
      '--scopes',
      'context:read,context:read_restricted',
      '--trusted-local-only',
      'true',
      '--ttl',
      '900',
      '--output',
      '.local/trusted-local-session.json',
    );
    const localOnlySession = JSON.parse(
      await readFile(join(workdir, '.local/trusted-local-session.json'), 'utf8'),
    ) as { token: string; scopes: string[] };
    if (
      localOnlyCredential.stdout.includes(localOnlySession.token) ||
      localOnlySession.scopes.join(',') !== 'context:read,context:read_restricted'
    )
      throw new Error('Operator local-only credential has unexpected scope or exposed its token');
    const credentialResult = await admin(
      'session.create',
      '--organization',
      org,
      '--project',
      provider,
      '--subject',
      subject,
      '--scopes',
      'context:read,context:publish,work:write',
      '--ttl',
      '28800',
      '--output',
      '.local/operator-session.json',
    );
    const credentialPath = join(workdir, '.local/operator-session.json');
    const issued = JSON.parse(await readFile(credentialPath, 'utf8')) as {
      token: string;
      session_id: string;
    };
    const issuedMode = await stat(credentialPath);
    if ((issuedMode.mode & 0o777) !== 0o600)
      throw new Error('Operator credential was not mode 0600');
    if (credentialResult.stdout.includes(issued.token))
      throw new Error('Operator command printed the token');
    const linkOutputDirectory = join(workdir, '.local-link');
    await symlink(join(workdir, '.local'), linkOutputDirectory, 'dir');
    let symlinkCredentialRejected = false;
    try {
      await admin(
        'session.create',
        '--organization',
        org,
        '--project',
        provider,
        '--subject',
        subject,
        '--scopes',
        'context:read,context:publish',
        '--ttl',
        '28800',
        '--output',
        '.local-link/rejected-rotation.json',
        '--replace-session',
        issued.session_id,
      );
    } catch {
      symlinkCredentialRejected = true;
    }
    if (!symlinkCredentialRejected)
      throw new Error('Operator session rotation followed a symlinked credential directory');
    const afterRejectedRotation = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM app.sessions WHERE id=$1',
      [issued.session_id],
    );
    if (afterRejectedRotation.rows[0]?.revoked_at !== null)
      throw new Error('Rejected credential output left the previous session revoked');

    const rotationOutput = await admin(
      'session.create',
      '--organization',
      org,
      '--project',
      provider,
      '--subject',
      subject,
      '--scopes',
      'context:read,context:publish',
      '--ttl',
      '28800',
      '--output',
      '.local/operator-session-next.json',
      '--replace-session',
      issued.session_id,
    );
    const rotatedCredentialPath = join(workdir, '.local/operator-session-next.json');
    const rotated = JSON.parse(await readFile(rotatedCredentialPath, 'utf8')) as {
      token: string;
      session_id: string;
      scopes: string[];
      replaced_session_id: string;
    };
    if (
      rotationOutput.stdout.includes(rotated.token) ||
      rotated.replaced_session_id !== issued.session_id ||
      rotated.scopes.includes('work:write')
    )
      throw new Error('Operator credential rotation exposed the token or failed to reduce scope');
    const rotationFileMode = await stat(rotatedCredentialPath);
    if ((rotationFileMode.mode & 0o777) !== 0o600)
      throw new Error('Rotated operator credential was not mode 0600');
    const rotationStates = await db.query<{ id: string; revoked_at: Date | null }>(
      'SELECT id,revoked_at FROM app.sessions WHERE id=ANY($1::uuid[]) ORDER BY id',
      [[issued.session_id, rotated.session_id]],
    );
    if (
      rotationStates.rows.length !== 2 ||
      rotationStates.rows.find((session) => session.id === issued.session_id)?.revoked_at ===
        null ||
      rotationStates.rows.find((session) => session.id === rotated.session_id)?.revoked_at !== null
    )
      throw new Error('Credential rotation did not atomically replace the previous session');

    let scopeEscalationRejected = false;
    try {
      await admin(
        'session.create',
        '--organization',
        org,
        '--project',
        provider,
        '--subject',
        subject,
        '--scopes',
        'context:read,context:publish,work:write',
        '--ttl',
        '28800',
        '--output',
        '.local/rejected-escalation.json',
        '--replace-session',
        rotated.session_id,
      );
    } catch {
      scopeEscalationRejected = true;
    }
    const afterRejectedEscalation = await db.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM app.sessions WHERE id=$1',
      [rotated.session_id],
    );
    if (!scopeEscalationRejected || afterRejectedEscalation.rows[0]?.revoked_at !== null)
      throw new Error('Rejected credential scope escalation changed the active session');

    const ledgerRecordId = randomUUID();
    await db.query(
      `INSERT INTO app.deletion_ledger(record_id,organization_id,project_id,reason)
       VALUES($1,$2,$3,'source_disabled')`,
      [ledgerRecordId, org, provider],
    );
    const snapshotPath = '.local/deletion-ledger.json';
    const privateKeyPath = '.local/deletion-ledger-private.pem';
    const publicKeyPath = '.local/deletion-ledger-public.pem';
    await deletionLedger('keygen', privateKeyPath, publicKeyPath);
    const privateKeyMode = await stat(join(workdir, privateKeyPath));
    if ((privateKeyMode.mode & 0o777) !== 0o600)
      throw new Error('Deletion ledger signing key was not mode 0600');
    await deletionLedger('export', snapshotPath, privateKeyPath);
    const snapshotFile = join(workdir, snapshotPath);
    const snapshotPermissions = await stat(snapshotFile);
    if ((snapshotPermissions.mode & 0o777) !== 0o600)
      throw new Error('Deletion ledger export was not mode 0600');
    const verificationOutput = (await deletionLedger('verify', snapshotPath, publicKeyPath)).stdout;
    if (!/^ledger_entries_verified=\d+\n$/.test(verificationOutput))
      throw new Error('Deletion ledger verification did not report its entry count');
    const snapshotText = await readFile(snapshotFile, 'utf8');
    if (!snapshotText.includes(ledgerRecordId) || snapshotText.includes('context text'))
      throw new Error('Deletion ledger snapshot did not contain metadata-only entries');
    const tamperedSnapshotPath = '.local/tampered-deletion-ledger.json';
    const tamperedSnapshot = JSON.parse(snapshotText) as {
      entries: Array<{ reason: string }>;
    };
    tamperedSnapshot.entries[0]!.reason = 'expired';
    const tamperedFile = await open(join(workdir, tamperedSnapshotPath), 'wx', 0o600);
    await tamperedFile.writeFile(`${JSON.stringify(tamperedSnapshot)}\n`);
    await tamperedFile.close();
    let tamperedVerificationRejected = false;
    try {
      await deletionLedger('verify', tamperedSnapshotPath, publicKeyPath);
    } catch {
      tamperedVerificationRejected = true;
    }
    if (!tamperedVerificationRejected)
      throw new Error('Deletion ledger verification accepted a tampered snapshot');
    let tamperedImportRejected = false;
    try {
      await deletionLedger('import', tamperedSnapshotPath, publicKeyPath);
    } catch {
      tamperedImportRejected = true;
    }
    if (!tamperedImportRejected)
      throw new Error('Deletion ledger import accepted a tampered snapshot');
    let overwriteRejected = false;
    try {
      await deletionLedger('export', snapshotPath, privateKeyPath);
    } catch {
      overwriteRejected = true;
    }
    if (!overwriteRejected) throw new Error('Deletion ledger export overwrote an existing file');
    await db.query('DELETE FROM app.deletion_ledger WHERE record_id=$1', [ledgerRecordId]);
    await deletionLedger('import', snapshotPath, publicKeyPath);
    await deletionLedger('import', snapshotPath, publicKeyPath);
    const importedLedger = await db.query<{ project_id: string; reason: string }>(
      'SELECT project_id,reason FROM app.deletion_ledger WHERE record_id=$1',
      [ledgerRecordId],
    );
    if (
      importedLedger.rows[0]?.project_id !== provider ||
      importedLedger.rows[0]?.reason !== 'source_disabled'
    )
      throw new Error('Deletion ledger import did not restore the expected metadata');
    await db.query('UPDATE app.deletion_ledger SET project_id=$2 WHERE record_id=$1', [
      ledgerRecordId,
      consumer,
    ]);
    let projectConflictRejected = false;
    try {
      await deletionLedger('import', snapshotPath, publicKeyPath);
    } catch {
      projectConflictRejected = true;
    }
    if (!projectConflictRejected)
      throw new Error('Deletion ledger import reassigned an entry to a different project');
    const unchangedLedger = await db.query<{ project_id: string }>(
      'SELECT project_id FROM app.deletion_ledger WHERE record_id=$1',
      [ledgerRecordId],
    );
    if (unchangedLedger.rows[0]?.project_id !== consumer)
      throw new Error('Conflicting ledger import was not rolled back');
    const workerRole = 'context_worker_test';
    const workerPassword = randomBytes(32).toString('hex');
    const workerRoleSql = await db.query<{ sql: string }>(
      `SELECT format('CREATE ROLE ${workerRole} LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS', $1::text) AS sql`,
      [workerPassword],
    );
    await db.query(workerRoleSql.rows[0]!.sql);
    await db.query(`GRANT context_worker TO ${workerRole}`);
    await admin('worker.bind', '--login-role', workerRole, '--project', provider);
    try {
      const stored = await db.query<{ token_hash: string }>(
        'SELECT token_hash FROM app.sessions WHERE id=$1',
        [issued.session_id],
      );
      const digest = createHash('sha256').update(issued.token).digest('hex');
      if (stored.rows[0]?.token_hash !== digest)
        throw new Error('Database did not store only the token digest');
      const sessionEvent = await db.query<{ details: { scopes?: string[] } }>(
        `SELECT details FROM app.operator_events WHERE organization_id=$1
         AND target_id=$2 AND operation='session.create'`,
        [org, issued.session_id],
      );
      if (!sessionEvent.rows[0]?.details.scopes?.includes('context:publish'))
        throw new Error('Operator audit omitted the granted scopes');
      await admin('session.revoke', '--session', rotated.session_id);
      const revoked = await db.query('SELECT revoked_at FROM app.sessions WHERE id=$1', [
        rotated.session_id,
      ]);
      if (!revoked.rows[0]?.revoked_at) throw new Error('Operator session revocation failed');
      const source = await db.query<{
        state: string;
        source_ref: string;
        webhook_secret_ciphertext: Buffer;
        webhook_secret_nonce: Buffer;
        webhook_secret_tag: Buffer;
        provider_credential_ciphertext: Buffer;
        provider_credential_nonce: Buffer;
        provider_credential_tag: Buffer;
      }>(
        `SELECT state,source_ref,webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag,
          provider_credential_ciphertext,provider_credential_nonce,provider_credential_tag
         FROM app.source_registry WHERE id=$1`,
        [sourceId],
      );
      const signingKey = decryptSourceSecret(
        {
          ciphertext: source.rows[0]!.webhook_secret_ciphertext,
          nonce: source.rows[0]!.webhook_secret_nonce,
          tag: source.rows[0]!.webhook_secret_tag,
        },
        parseSourceEncryptionKey(sourceSecretEncryptionKey),
      );
      if (
        source.rows[0]?.state !== 'registered' ||
        source.rows[0]?.source_ref !== 'platform/shared-library' ||
        !signingKey.equals(parseGitLabSigningToken(webhookSecret))
      )
        throw new Error('GitLab signing secret was not encrypted at rest');
      const encryptedProviderCredential = {
        ciphertext: source.rows[0]!.provider_credential_ciphertext,
        nonce: source.rows[0]!.provider_credential_nonce,
        tag: source.rows[0]!.provider_credential_tag,
      };
      if (
        source.rows[0]?.provider_credential_ciphertext.toString('utf8') === providerCredential ||
        decryptSourceSecret(
          encryptedProviderCredential,
          parseSourceEncryptionKey(providerCredentialEncryptionKey),
        ).toString('utf8') !== providerCredential
      )
        throw new Error('Provider credential was not encrypted at rest');
      const privileges = await db.query<{ api_can_read: boolean; worker_can_read: boolean }>(
        `SELECT has_function_privilege('context_app','app.source_provider_credential(uuid)','EXECUTE') AS api_can_read,
          has_function_privilege('context_worker','app.source_provider_credential(uuid)','EXECUTE') AS worker_can_read`,
      );
      if (privileges.rows[0]?.api_can_read || !privileges.rows[0]?.worker_can_read)
        throw new Error('Provider credential function is not isolated to the worker role');
      const consumerSourceOutput = await admin(
        'source.register',
        '--organization',
        org,
        '--project',
        consumer,
        '--type',
        'gitlab_project',
        '--ref',
        'platform/consumer-library',
        '--secret-output',
        '.local/gitlab-consumer-hook-token',
      );
      const consumerSourceId = identifier(consumerSourceOutput.stdout, 'source_id');
      await admin(
        'source.credential.set',
        '--source',
        consumerSourceId,
        '--input',
        '.local/provider-token',
        '--key-file',
        '.local/provider-key',
      );
      const workerUrl = new URL(url);
      workerUrl.username = workerRole;
      workerUrl.password = workerPassword;
      const workerDb = new pg.Client({ connectionString: workerUrl.toString() });
      await workerDb.connect();
      try {
        await workerDb.query('SET ROLE context_worker');
        const binding = await workerDb.query<{ project_id: string }>(
          'SELECT app.worker_active_project() AS project_id',
        );
        if (binding.rows[0]?.project_id !== provider)
          throw new Error('Worker login was not project-bound');
        const fanoutPrivileges = await db.query<{
          app_can_dispatch: boolean;
          worker_can_dispatch: boolean;
          app_can_read_backlog: boolean;
          worker_can_read_backlog: boolean;
        }>(
          `SELECT has_function_privilege('context_app',
              'app.worker_dispatch_context_fanout(uuid,integer,integer)','EXECUTE') AS app_can_dispatch,
            has_function_privilege('context_worker',
              'app.worker_dispatch_context_fanout(uuid,integer,integer)','EXECUTE') AS worker_can_dispatch,
            has_function_privilege('context_app',
              'app.worker_context_fanout_backlog(uuid)','EXECUTE') AS app_can_read_backlog,
            has_function_privilege('context_worker',
              'app.worker_context_fanout_backlog(uuid)','EXECUTE') AS worker_can_read_backlog`,
        );
        if (
          fanoutPrivileges.rows[0]?.app_can_dispatch ||
          !fanoutPrivileges.rows[0]?.worker_can_dispatch ||
          fanoutPrivileges.rows[0]?.app_can_read_backlog ||
          !fanoutPrivileges.rows[0]?.worker_can_read_backlog
        )
          throw new Error('Context fanout controls are not restricted to the worker role');
        const fanoutDrain = await workerDb.query<{ worker_dispatch_context_fanout: number }>(
          'SELECT app.worker_dispatch_context_fanout($1,5,50)',
          [provider],
        );
        if (fanoutDrain.rows[0]?.worker_dispatch_context_fanout !== 0)
          throw new Error('Unexpected cross-project fanout remained before the worker drill');
        const fanoutBacklog = await workerDb.query(
          'SELECT * FROM app.worker_context_fanout_backlog($1)',
          [provider],
        );
        if (
          fanoutBacklog.rows[0]?.pending_events !== 0 ||
          fanoutBacklog.rows[0]?.backlog_capped !== false
        )
          throw new Error('Worker fanout backlog telemetry returned an invalid empty state');
        let crossProjectBacklogDenied = false;
        try {
          await workerDb.query('SELECT * FROM app.worker_context_fanout_backlog($1)', [consumer]);
        } catch {
          crossProjectBacklogDenied = true;
        }
        if (!crossProjectBacklogDenied)
          throw new Error('Worker read fanout backlog for another project');
        let crossProjectFanoutDenied = false;
        try {
          await workerDb.query('SELECT app.worker_dispatch_context_fanout($1,5,50)', [consumer]);
        } catch {
          crossProjectFanoutDenied = true;
        }
        if (!crossProjectFanoutDenied)
          throw new Error('Worker dispatched fanout for another project');
        const readAclGeneration = async (requestedSource: string) => {
          const current = await workerDb.query<{ acl_generation: string }>(
            `SELECT acl_generation FROM app.worker_gitlab_acl_inputs()
             WHERE source_id=$1 LIMIT 1`,
            [requestedSource],
          );
          if (!current.rows[0]) throw new Error('Worker could not read the ACL generation');
          return current.rows[0].acl_generation;
        };
        const setAcl = (requestedSource: string, generation: string, authorized = true) =>
          workerDb.query('SELECT app.worker_set_gitlab_acl($1,$2,$3)', [
            requestedSource,
            generation,
            authorized,
          ]);
        await setAcl(sourceId, await readAclGeneration(sourceId));
        const unmapped = await workerDb.query<{ source_id: string }>(
          'SELECT source_id FROM app.worker_gitlab_sources()',
        );
        if (unmapped.rows.some((row) => row.source_id === sourceId))
          throw new Error('Worker enabled a source with an unmapped project member');
        await admin(
          'source.gitlab_user.link',
          '--source',
          sourceId,
          '--subject',
          subject,
          '--gitlab-user-id',
          '42',
        );
        const aclInputs = await workerDb.query<{
          source_id: string;
          subject_id: string;
          gitlab_user_id: string;
          acl_generation: string;
        }>('SELECT * FROM app.worker_gitlab_acl_inputs()');
        if (
          !aclInputs.rows.some(
            (row) =>
              row.source_id === sourceId &&
              row.subject_id === subject &&
              row.gitlab_user_id === '42',
          )
        )
          throw new Error('Worker could not enumerate mapped GitLab identities');
        const providerAcl = aclInputs.rows.find((row) => row.source_id === sourceId)!;
        await setAcl(sourceId, providerAcl.acl_generation);
        const recordedSnapshot = await workerDb.query<{ worker_record_gitlab_snapshot: boolean }>(
          'SELECT app.worker_record_gitlab_snapshot($1,$2,false)',
          [sourceId, 'b'.repeat(40)],
        );
        if (!recordedSnapshot.rows[0]?.worker_record_gitlab_snapshot)
          throw new Error('Bound worker could not record a successful GitLab snapshot');
        const unrelatedSnapshot = await workerDb.query<{
          worker_record_gitlab_snapshot: boolean;
        }>('SELECT app.worker_record_gitlab_snapshot($1,$2,false)', [
          consumerSourceId,
          'c'.repeat(40),
        ]);
        if (unrelatedSnapshot.rows[0]?.worker_record_gitlab_snapshot)
          throw new Error('Worker recorded a GitLab snapshot for another project');
        const workerSources = await workerDb.query<{ source_id: string }>(
          'SELECT source_id FROM app.worker_gitlab_sources()',
        );
        if (!workerSources.rows.some((row) => row.source_id === sourceId))
          throw new Error('Worker could not enumerate GitLab sources in its bound project');
        const staleLinkGeneration = await readAclGeneration(sourceId);
        await admin(
          'source.gitlab_user.link',
          '--source',
          sourceId,
          '--subject',
          subject,
          '--gitlab-user-id',
          '43',
        );
        const staleLinkWrite = await setAcl(sourceId, staleLinkGeneration);
        if (staleLinkWrite.rows[0]?.worker_set_gitlab_acl)
          throw new Error('Worker applied an ACL result from before a mapping was added');
        const closedAfterLink = await workerDb.query<{ source_id: string }>(
          'SELECT source_id FROM app.worker_gitlab_sources()',
        );
        if (closedAfterLink.rows.some((row) => row.source_id === sourceId))
          throw new Error('Adding a GitLab mapping did not close source access');
        await setAcl(sourceId, await readAclGeneration(sourceId));
        const freshAfterLink = await workerDb.query<{ source_id: string }>(
          'SELECT source_id FROM app.worker_gitlab_sources()',
        );
        if (!freshAfterLink.rows.some((row) => row.source_id === sourceId))
          throw new Error('Fresh ACL result did not restore source access after mapping change');
        const staleUnlinkGeneration = await readAclGeneration(sourceId);
        await admin(
          'source.gitlab_user.unlink',
          '--source',
          sourceId,
          '--subject',
          subject,
          '--gitlab-user-id',
          '42',
        );
        const staleWrite = await setAcl(sourceId, staleUnlinkGeneration);
        if (staleWrite.rows[0]?.worker_set_gitlab_acl)
          throw new Error('Worker applied an ACL result from before a mapping was removed');
        const unlinkedSources = await workerDb.query<{ source_id: string }>(
          'SELECT source_id FROM app.worker_gitlab_sources()',
        );
        if (unlinkedSources.rows.some((row) => row.source_id === sourceId))
          throw new Error('Unlinking a GitLab identity did not close source access');
        await admin(
          'source.gitlab_user.link',
          '--source',
          sourceId,
          '--subject',
          subject,
          '--gitlab-user-id',
          '42',
        );
        await setAcl(sourceId, await readAclGeneration(sourceId));
        const relinkedSources = await workerDb.query<{ source_id: string }>(
          'SELECT source_id FROM app.worker_gitlab_sources()',
        );
        if (!relinkedSources.rows.some((row) => row.source_id === sourceId))
          throw new Error('Relinking a GitLab identity did not restore source access');
        await db.query(
          `UPDATE app.source_registry SET gitlab_acl_checked_at=clock_timestamp()-interval '16 minutes'
           WHERE id=$1`,
          [sourceId],
        );
        const expiredSources = await workerDb.query<{ source_id: string }>(
          'SELECT source_id FROM app.worker_gitlab_sources()',
        );
        if (expiredSources.rows.some((row) => row.source_id === sourceId))
          throw new Error('Worker enumerated a source after its ACL check expired');
        await setAcl(sourceId, await readAclGeneration(sourceId));
        const crossProjectAcl = await workerDb.query<{ worker_set_gitlab_acl: boolean }>(
          'SELECT app.worker_set_gitlab_acl($1,$2,true)',
          [consumerSourceId, '0'],
        );
        if (crossProjectAcl.rows[0]?.worker_set_gitlab_acl)
          throw new Error('Worker changed ACL state for another project');
        if (workerSources.rows.some((row) => row.source_id === consumerSourceId))
          throw new Error('Worker enumerated a GitLab source from another project');
        const crossProjectPaths = await workerDb.query(
          'SELECT * FROM app.worker_gitlab_source_paths($1)',
          [consumerSourceId],
        );
        if (crossProjectPaths.rows.length)
          throw new Error('Worker enumerated source paths from another project');
        const sourceLookupPrivileges = await db.query<{
          app_can_list: boolean;
          worker_can_list: boolean;
          app_can_list_paths: boolean;
          worker_can_list_paths: boolean;
          app_can_read_acl_inputs: boolean;
          worker_can_read_acl_inputs: boolean;
          app_can_set_acl: boolean;
          worker_can_set_acl: boolean;
          app_can_record_snapshot: boolean;
          worker_can_record_snapshot: boolean;
          app_can_read_mappings: boolean;
          worker_can_read_mappings: boolean;
        }>(
          `SELECT has_function_privilege('context_app','app.worker_gitlab_sources()','EXECUTE') AS app_can_list,
            has_function_privilege('context_worker','app.worker_gitlab_sources()','EXECUTE') AS worker_can_list,
            has_function_privilege('context_app','app.worker_gitlab_source_paths(uuid)','EXECUTE') AS app_can_list_paths,
            has_function_privilege('context_worker','app.worker_gitlab_source_paths(uuid)','EXECUTE') AS worker_can_list_paths,
            has_function_privilege('context_app','app.worker_gitlab_acl_inputs()','EXECUTE') AS app_can_read_acl_inputs,
            has_function_privilege('context_worker','app.worker_gitlab_acl_inputs()','EXECUTE') AS worker_can_read_acl_inputs,
            has_function_privilege('context_app','app.worker_set_gitlab_acl(uuid,bigint,boolean)','EXECUTE') AS app_can_set_acl,
            has_function_privilege('context_worker','app.worker_set_gitlab_acl(uuid,bigint,boolean)','EXECUTE') AS worker_can_set_acl,
            has_function_privilege('context_app','app.worker_record_gitlab_snapshot(uuid,text,boolean)','EXECUTE') AS app_can_record_snapshot,
            has_function_privilege('context_worker','app.worker_record_gitlab_snapshot(uuid,text,boolean)','EXECUTE') AS worker_can_record_snapshot,
            has_table_privilege('context_app','app.source_gitlab_subjects','SELECT') AS app_can_read_mappings,
            has_table_privilege('context_worker','app.source_gitlab_subjects','SELECT') AS worker_can_read_mappings`,
        );
        if (
          sourceLookupPrivileges.rows[0]?.app_can_list ||
          !sourceLookupPrivileges.rows[0]?.worker_can_list ||
          sourceLookupPrivileges.rows[0]?.app_can_list_paths ||
          !sourceLookupPrivileges.rows[0]?.worker_can_list_paths ||
          sourceLookupPrivileges.rows[0]?.app_can_read_acl_inputs ||
          !sourceLookupPrivileges.rows[0]?.worker_can_read_acl_inputs ||
          sourceLookupPrivileges.rows[0]?.app_can_set_acl ||
          !sourceLookupPrivileges.rows[0]?.worker_can_set_acl ||
          sourceLookupPrivileges.rows[0]?.app_can_record_snapshot ||
          !sourceLookupPrivileges.rows[0]?.worker_can_record_snapshot ||
          sourceLookupPrivileges.rows[0]?.app_can_read_mappings ||
          sourceLookupPrivileges.rows[0]?.worker_can_read_mappings
        )
          throw new Error('Source reconciliation lookup functions are not worker-only');
        const result = await workerDb.query<{
          nonce: Buffer;
          ciphertext: Buffer;
          auth_tag: Buffer;
        }>('SELECT * FROM app.source_provider_credential($1)', [sourceId]);
        if (
          decryptSourceSecret(
            {
              nonce: result.rows[0]!.nonce,
              ciphertext: result.rows[0]!.ciphertext,
              tag: result.rows[0]!.auth_tag,
            },
            parseSourceEncryptionKey(providerCredentialEncryptionKey),
          ).toString('utf8') !== providerCredential
        )
          throw new Error('Worker could not retrieve the encrypted provider credential');
        const crossProjectCredential = await workerDb.query(
          'SELECT * FROM app.source_provider_credential($1)',
          [consumerSourceId],
        );
        if (crossProjectCredential.rows.length)
          throw new Error('Worker retrieved a credential from another project');
        let crossProjectClaimDenied = false;
        try {
          await workerDb.query('SELECT * FROM app.claim_gitlab_deliveries($1,$2,$3)', [
            consumer,
            1,
            60,
          ]);
        } catch {
          crossProjectClaimDenied = true;
        }
        if (!crossProjectClaimDenied)
          throw new Error('Worker claimed deliveries from another project');
      } finally {
        await workerDb.end();
      }
      let rebindDenied = false;
      try {
        await admin('worker.bind', '--login-role', workerRole, '--project', consumer);
      } catch {
        rebindDenied = true;
      }
      if (!rebindDenied) throw new Error('Worker login was rebound to a different project');
      await admin('source.disable', '--source', sourceId);
      const disabledSource = await db.query<{
        state: string;
        webhook_secret_ciphertext: Buffer | null;
        provider_credential_ciphertext: Buffer | null;
      }>(
        'SELECT state,webhook_secret_ciphertext,provider_credential_ciphertext FROM app.source_registry WHERE id=$1',
        [sourceId],
      );
      if (
        disabledSource.rows[0]?.state !== 'disabled' ||
        disabledSource.rows[0]?.webhook_secret_ciphertext !== null ||
        disabledSource.rows[0]?.provider_credential_ciphertext !== null
      )
        throw new Error('Disabling a source did not revoke and clear its encrypted credentials');
      const mappingsAfterDisable = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM app.source_gitlab_subjects WHERE source_id=$1',
        [sourceId],
      );
      if (mappingsAfterDisable.rows[0]?.count !== 0)
        throw new Error('Disabling a source retained GitLab identity mappings');
      const audit = await db.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM app.operator_events WHERE organization_id=$1',
        [org],
      );
      if (Number(audit.rows[0]?.count) < 10)
        throw new Error('Operator provisioning audit is incomplete');
      await admin('worker.unbind', '--login-role', workerRole);
      await db.query(`REVOKE context_worker FROM ${workerRole}`);
      await db.query(`DROP ROLE ${workerRole}`);
    } finally {
      await db.end();
    }
    process.stdout.write(
      'PASS: migrations, project-bound provisioning, private bearer issuance and rotation, source visibility gating, source secret handling, and deletion ledger export/import.\n',
    );
  } finally {
    await rm(workdir, { recursive: true, force: true });
  }
  process.stdout.write(
    'Running integration suite against isolated PostgreSQL 18 with a restricted application connection.\n',
  );
  const exit = await new Promise<number>((resolve) => {
    const child = spawn(process.execPath, ['node_modules/vitest/vitest.mjs', 'run'], {
      stdio: 'inherit',
      env: { ...process.env, TEST_POSTGRES_URL: url.toString(), TEST_APP_PASSWORD: appPassword },
    });
    child.on('error', () => resolve(1));
    child.on('exit', (code) => resolve(code ?? 1));
  });
  process.exitCode = exit;
  if (exit === 0) await runBackupRestoreDrill(name, url);
  if (exit === 0 && process.env.SEARCH_BENCHMARK === '1') {
    const benchmarkExit = await new Promise<number>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./benchmark-search.ts', import.meta.url)),
        ],
        {
          stdio: 'inherit',
          env: {
            ...process.env,
            TEST_POSTGRES_URL: url.toString(),
            TEST_APP_PASSWORD: appPassword,
          },
        },
      );
      child.on('error', () => resolve(1));
      child.on('exit', (code) => resolve(code ?? 1));
    });
    if (benchmarkExit !== 0) process.exitCode = benchmarkExit;
  }
  if (exit === 0 && process.env.FANOUT_BENCHMARK === '1') {
    const benchmarkExit = await new Promise<number>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./benchmark-fanout.ts', import.meta.url)),
        ],
        {
          stdio: 'inherit',
          env: {
            ...process.env,
            TEST_POSTGRES_URL: url.toString(),
            TEST_APP_PASSWORD: appPassword,
          },
        },
      );
      child.on('error', () => resolve(1));
      child.on('exit', (code) => resolve(code ?? 1));
    });
    if (benchmarkExit !== 0) process.exitCode = benchmarkExit;
  }
  if (exit === 0 && process.env.RELEVANCE_BENCHMARK === '1') {
    const benchmarkExit = await new Promise<number>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./benchmark-retrieval-quality.ts', import.meta.url)),
        ],
        {
          stdio: 'inherit',
          env: {
            ...process.env,
            TEST_POSTGRES_URL: url.toString(),
            TEST_APP_PASSWORD: appPassword,
          },
        },
      );
      child.on('error', () => resolve(1));
      child.on('exit', (code) => resolve(code ?? 1));
    });
    if (benchmarkExit !== 0) process.exitCode = benchmarkExit;
  }
  if (exit === 0 && process.env.LIFECYCLE_BENCHMARK === '1') {
    const benchmarkExit = await new Promise<number>((resolve) => {
      const child = spawn(
        process.execPath,
        [
          '--import',
          import.meta.resolve('tsx'),
          fileURLToPath(new URL('./benchmark-lifecycle.ts', import.meta.url)),
        ],
        {
          stdio: 'inherit',
          env: {
            ...process.env,
            TEST_POSTGRES_URL: url.toString(),
            TEST_APP_PASSWORD: appPassword,
          },
        },
      );
      child.on('error', () => resolve(1));
      child.on('exit', (code) => resolve(code ?? 1));
    });
    if (benchmarkExit !== 0) process.exitCode = benchmarkExit;
  }
} catch {
  process.stderr.write(
    `PostgreSQL integration run failed during ${stage}. Check Docker/OpenSSL availability and the test image. Credentials are not logged.\n`,
  );
  process.exitCode = 1;
} finally {
  if (started) await run('docker', ['rm', '--force', name]).catch(() => {});
  if (tlsDirectory) await rm(tlsDirectory, { recursive: true, force: true }).catch(() => {});
}
