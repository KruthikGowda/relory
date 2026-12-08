import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chmod, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const run = promisify(execFile);
const postgresImage =
  'postgres:18.1-alpine@sha256:aa6eb304ddb6dd26df23d05db4e5cb05af8951cda3e0dc57731b771e0ef4ab29';
const caddyImage =
  'docker.io/library/caddy:2.11.9-alpine@sha256:0bbb055bda6793c999bde78b1b5ce3e89f829fb031af2cf50056ea1246559fee';
const image = process.env.CONTEXT_IMAGE ?? 'relory:verify-local';
const container = `ctx-migrator-${randomUUID().replaceAll('-', '')}`;
const apiContainer = `ctx-api-${randomUUID().replaceAll('-', '')}`;
const workerContainer = `ctx-worker-${randomUUID().replaceAll('-', '')}`;
const caddyContainer = `ctx-edge-${randomUUID().replaceAll('-', '')}`;
const network = `ctx-migrator-net-${randomUUID().replaceAll('-', '')}`;
const edgeNetwork = `ctx-edge-net-${randomUUID().replaceAll('-', '')}`;
const edgeSubnetPart = randomBytes(1)[0]!;
const edgeSubnet = `198.18.${edgeSubnetPart}.0/24`;
const edgeDynamicRange = `198.18.${edgeSubnetPart}.128/25`;
const caddyEdgeIp = `198.18.${edgeSubnetPart}.10`;
const apiEdgeIp = `198.18.${edgeSubnetPart}.11`;
const secretVolume = `ctx-migrator-secrets-${randomUUID().replaceAll('-', '')}`;
const apiSecretVolume = `ctx-api-secrets-${randomUUID().replaceAll('-', '')}`;
const workerSecretVolume = `ctx-worker-secrets-${randomUUID().replaceAll('-', '')}`;
const caddyDataVolume = `ctx-caddy-data-${randomUUID().replaceAll('-', '')}`;
const caddyConfigVolume = `ctx-caddy-config-${randomUUID().replaceAll('-', '')}`;
const ownerPassword = randomBytes(32).toString('hex');
const appPassword = randomBytes(32).toString('hex');
const workerPassword = randomBytes(32).toString('hex');
const workerLogin = `context_worker_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
const workerOrganizationId = randomUUID();
const workerProjectId = randomUUID();
const workerSubjectId = randomUUID();
const workerSessionId = randomUUID();
const workerToken = `ctx_${randomBytes(32).toString('base64url')}`;
let directory: string | undefined;
let started = false;
let apiStarted = false;
let workerStarted = false;
let caddyStarted = false;
let stage = 'image check';

async function main(): Promise<void> {
  const imageCheck = await run('docker', ['image', 'inspect', image]);
  if (!imageCheck.stdout) throw new Error('Migrator image is unavailable');
  directory = await mkdtemp(join(tmpdir(), 'context-migrator-smoke-'));
  await chmod(directory, 0o700);
  const secrets = join(directory, 'secrets');
  await mkdir(secrets, { mode: 0o700 });
  const caConfig = join(directory, 'ca.cnf');
  const serverExtensions = join(directory, 'server.ext');
  const caKey = join(directory, 'ca.key');
  const caCert = join(secrets, 'database-ca.pem');
  const serverKey = join(directory, 'server.key');
  const serverRequest = join(directory, 'server.csr');
  const serverCert = join(directory, 'server.pem');
  stage = 'test CA generation';
  await writeFile(
    caConfig,
    '[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = v3_ca\n[dn]\nCN = Context Migrator Test CA\n[v3_ca]\nbasicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n',
    { mode: 0o600 },
  );
  await writeFile(
    serverExtensions,
    'basicConstraints = critical,CA:FALSE\nkeyUsage = critical,digitalSignature,keyEncipherment\nextendedKeyUsage = serverAuth\nsubjectAltName = DNS:context-db\n',
    { mode: 0o600 },
  );
  await run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    caKey,
    '-out',
    caCert,
    '-days',
    '2',
    '-config',
    caConfig,
  ]);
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
    '/CN=context-db',
  ]);
  await run('openssl', [
    'x509',
    '-req',
    '-in',
    serverRequest,
    '-CA',
    caCert,
    '-CAkey',
    caKey,
    '-CAcreateserial',
    '-out',
    serverCert,
    '-days',
    '2',
    '-sha256',
    '-extfile',
    serverExtensions,
  ]);

  stage = 'isolated PostgreSQL startup';
  await run('docker', ['network', 'create', network]);
  stage = 'isolated edge network setup';
  await run('docker', [
    'network',
    'create',
    '--internal',
    '--subnet',
    edgeSubnet,
    '--ip-range',
    edgeDynamicRange,
    edgeNetwork,
  ]);
  await run(
    'docker',
    [
      'run',
      '--detach',
      '--rm',
      '--name',
      container,
      '--network',
      network,
      '--network-alias',
      'context-db',
      '-e',
      'POSTGRES_USER=context_owner',
      '-e',
      'POSTGRES_DB=context',
      '-e',
      'POSTGRES_PASSWORD',
      '-e',
      'APP_DB_PASSWORD',
      '-v',
      `${join(process.cwd(), 'deploy/postgres/init.sh')}:/docker-entrypoint-initdb.d/10-context.sh:ro`,
      postgresImage,
    ],
    { env: { ...process.env, POSTGRES_PASSWORD: ownerPassword, APP_DB_PASSWORD: appPassword } },
  );
  started = true;
  let ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await run('docker', [
        'exec',
        container,
        'pg_isready',
        '-U',
        'context_owner',
        '-d',
        'context',
      ]);
      ready = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  if (!ready) throw new Error('Isolated PostgreSQL did not become ready');
  await run('docker', ['cp', serverKey, `${container}:/tmp/context-server.key`]);
  await run('docker', ['cp', serverCert, `${container}:/tmp/context-server.pem`]);
  await run('docker', [
    'exec',
    '--user',
    'root',
    container,
    'chown',
    'postgres:postgres',
    '/tmp/context-server.key',
    '/tmp/context-server.pem',
  ]);
  await run('docker', [
    'exec',
    '--user',
    'root',
    container,
    'chmod',
    '600',
    '/tmp/context-server.key',
  ]);
  await run('docker', [
    'exec',
    '--user',
    'root',
    container,
    'chmod',
    '644',
    '/tmp/context-server.pem',
  ]);
  await run('docker', [
    'exec',
    container,
    'psql',
    '-U',
    'context_owner',
    '-d',
    'context',
    '-c',
    "ALTER SYSTEM SET ssl='on'",
  ]);
  await run('docker', [
    'exec',
    container,
    'psql',
    '-U',
    'context_owner',
    '-d',
    'context',
    '-c',
    "ALTER SYSTEM SET ssl_cert_file='/tmp/context-server.pem'",
  ]);
  await run('docker', [
    'exec',
    container,
    'psql',
    '-U',
    'context_owner',
    '-d',
    'context',
    '-c',
    "ALTER SYSTEM SET ssl_key_file='/tmp/context-server.key'",
  ]);
  await run('docker', ['restart', container]);
  ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await run('docker', [
        'exec',
        container,
        'pg_isready',
        '-U',
        'context_owner',
        '-d',
        'context',
      ]);
      ready = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  if (!ready) throw new Error('TLS PostgreSQL did not become ready');

  stage = 'private migration credential setup';
  const databaseUrl = `postgresql://context_owner:${ownerPassword}@context-db:5432/context`;
  await writeFile(join(secrets, 'database-url'), `${databaseUrl}\n`, { mode: 0o600 });
  await chmod(caCert, 0o600);
  await chmod(secrets, 0o700);
  stage = 'UID 1000 migration secret volume';
  await run('docker', ['volume', 'create', secretVolume]);
  await run('docker', [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--mount',
    `type=bind,source=${secrets},target=/input,readonly`,
    '--mount',
    `source=${secretVolume},target=/output`,
    '--entrypoint',
    'sh',
    postgresImage,
    '-ec',
    'mkdir -p /output && cp /input/database-url /input/database-ca.pem /output/ && chown 1000:1000 /output /output/* && chmod 700 /output && chmod 600 /output/*',
  ]);

  stage = 'production migrator execution';
  const runMigrator = () =>
    run('docker', [
      'run',
      '--rm',
      '--user',
      '1000:1000',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=16m',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--network',
      network,
      '--mount',
      `source=${secretVolume},target=/run/context-migration-secrets,readonly`,
      '-e',
      'NODE_ENV=production',
      '-e',
      'MIGRATION_DATABASE_URL_FILE=/run/context-migration-secrets/database-url',
      '-e',
      'DB_TLS=true',
      '-e',
      'DB_CA_FILE=/run/context-migration-secrets/database-ca.pem',
      image,
      'node',
      'dist-migrator/scripts/migrate.js',
    ]);
  stage = 'migrator TLS preflight';
  let tlsPreflight: Awaited<ReturnType<typeof run>>;
  try {
    tlsPreflight = await run('docker', [
      'run',
      '--rm',
      '--user',
      '1000:1000',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=16m',
      '--network',
      network,
      '--mount',
      `source=${secretVolume},target=/run/context-migration-secrets,readonly`,
      '-e',
      'MIGRATION_DATABASE_URL_FILE=/run/context-migration-secrets/database-url',
      '-e',
      'DB_CA_FILE=/run/context-migration-secrets/database-ca.pem',
      image,
      'node',
      '--input-type=module',
      '-e',
      "import pg from 'pg'; import {readPrivateFile} from './dist-migrator/packages/security/src/private-file.js'; try { const url = new TextDecoder().decode(await readPrivateFile(process.env.MIGRATION_DATABASE_URL_FILE, 16384)).trim(); const ca = new TextDecoder().decode(await readPrivateFile(process.env.DB_CA_FILE, 1048576)); const client = new pg.Client({connectionString:url, ssl:{rejectUnauthorized:true,ca}}); await client.connect(); await client.query('SELECT 1'); await client.end(); console.log('verified TLS connection'); } catch (error) { const message = String(error?.message ?? '').toLowerCase(); const code = error?.code && /^[A-Z0-9_]{2,48}$/.test(error.code) ? error.code : message.includes('private file') ? 'PRIVATE_FILE' : message.includes('certificate') || message.includes('tls') ? 'TLS_CERTIFICATE' : message.includes('password') ? 'AUTHENTICATION' : 'OTHER'; process.stderr.write(code); process.exit(1); }",
    ]);
  } catch (error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === 'string') {
      const code =
        /\b(ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EACCES|ENOENT|ECONNRESET|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|DEPTH_ZERO_SELF_SIGNED_CERT|ERR_TLS_CERT_ALTNAME_INVALID|28P01|28000|PRIVATE_FILE|TLS_CERTIFICATE|AUTHENTICATION|OTHER)\b/.exec(
          stderr,
        )?.[1];
      if (code) stage = `migrator TLS preflight (${code})`;
    }
    throw error;
  }
  if (!tlsPreflight.stdout.includes('verified TLS connection'))
    throw new Error('Migrator TLS preflight did not connect');
  stage = 'first production migration';
  const first = await runMigrator();
  if (!first.stdout.includes('Migrations applied.'))
    throw new Error('Production migrator did not report completion');
  stage = 'idempotent production migration rerun';
  const second = await runMigrator();
  if (!second.stdout.includes('Migrations applied.'))
    throw new Error('Production migrator rerun did not report completion');
  const count = await run('docker', [
    'exec',
    container,
    'psql',
    '-U',
    'context_owner',
    '-d',
    'context',
    '-Atc',
    'SELECT count(*) FROM public.schema_migrations',
  ]);
  if (Number(count.stdout.trim()) < 1) throw new Error('No migrations were recorded');

  stage = 'private API credential setup';
  const apiSecrets = join(directory, 'api-secrets');
  await mkdir(apiSecrets, { mode: 0o700 });
  await writeFile(
    join(apiSecrets, 'database-url'),
    `postgresql://context_app:${appPassword}@context-db:5432/context\n`,
    { mode: 0o600 },
  );
  await copyFile(caCert, join(apiSecrets, 'database-ca.pem'));
  await writeFile(
    join(apiSecrets, 'rate-limit-hmac-key'),
    `${randomBytes(32).toString('base64')}\n`,
    {
      mode: 0o600,
    },
  );
  await chmod(join(apiSecrets, 'database-ca.pem'), 0o600);
  await chmod(apiSecrets, 0o700);
  stage = 'UID 1000 API secret volume';
  await run('docker', ['volume', 'create', apiSecretVolume]);
  await run('docker', [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--mount',
    `type=bind,source=${apiSecrets},target=/input,readonly`,
    '--mount',
    `source=${apiSecretVolume},target=/output`,
    '--entrypoint',
    'sh',
    postgresImage,
    '-ec',
    'mkdir -p /output && cp /input/database-url /input/database-ca.pem /input/rate-limit-hmac-key /output/ && chown 1000:1000 /output /output/* && chmod 700 /output && chmod 600 /output/*',
  ]);

  stage = 'production API startup';
  await run('docker', [
    'run',
    '--detach',
    '--name',
    apiContainer,
    '--network',
    network,
    '--user',
    '1000:1000',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=16m',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--ulimit',
    'core=0:0',
    '--mount',
    `source=${apiSecretVolume},target=/run/context-secrets,readonly`,
    '-e',
    'NODE_ENV=production',
    '-e',
    'HOST=0.0.0.0',
    '-e',
    'PORT=3000',
    '-e',
    'PUBLIC_URL=https://context.internal.test',
    '-e',
    `TRUSTED_PROXY_ADDRESSES=${caddyEdgeIp}`,
    '-e',
    'DATABASE_URL_FILE=/run/context-secrets/database-url',
    '-e',
    'RATE_LIMIT_HMAC_KEY_FILE=/run/context-secrets/rate-limit-hmac-key',
    '-e',
    'DB_TLS=true',
    '-e',
    'DB_CA_FILE=/run/context-secrets/database-ca.pem',
    image,
    'node',
    'dist/apps/api/src/main.js',
  ]);
  apiStarted = true;
  stage = 'production API readiness and route authentication';
  let apiReady = false;
  let lastProbe = 'no response';
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const probe = await run('docker', [
        'exec',
        apiContainer,
        'node',
        '--input-type=module',
        '-e',
        "import http from 'node:http';const request=(path,method='GET')=>new Promise((resolve,reject)=>{const req=http.request({hostname:'127.0.0.1',port:3000,path,method,headers:{host:'context.internal.test','content-type':'application/json'}},res=>{res.resume();res.once('end',()=>resolve(res.statusCode))});req.once('error',reject);req.end(method==='POST'?'{}':undefined)});const ready=await request('/health/ready');const auth=await request('/v1/projects/00000000-0000-4000-8000-000000000001/search_context','POST');const badHost=await new Promise((resolve,reject)=>{const req=http.request({hostname:'127.0.0.1',port:3000,path:'/health/ready',headers:{host:'attacker.invalid'}},res=>{res.resume();res.once('end',()=>resolve(res.statusCode))});req.once('error',reject);req.end()});console.log('READY='+ready+' AUTH='+auth+' BAD_HOST='+badHost);",
      ]);
      const statuses = /READY=(\d{3}) AUTH=(\d{3}) BAD_HOST=(\d{3})/.exec(probe.stdout);
      lastProbe = statuses
        ? `ready=${statuses[1]} auth=${statuses[2]} bad_host=${statuses[3]}`
        : 'invalid probe response';
      apiReady = Boolean(
        statuses && statuses[1] === '200' && statuses[2] === '401' && statuses[3] === '403',
      );
      if (apiReady) break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!apiReady) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!apiReady) {
    stage = `production API readiness and route authentication (${lastProbe})`;
    throw new Error('Production API readiness or route authentication failed');
  }

  stage = 'private API edge attachment';
  await run('docker', [
    'network',
    'connect',
    '--ip',
    apiEdgeIp,
    '--alias',
    'api',
    edgeNetwork,
    apiContainer,
  ]);
  const caddyfile = join(directory, 'Caddyfile');
  await writeFile(
    caddyfile,
    'context.internal.test {\n  tls internal\n  reverse_proxy api:3000 {\n    header_up Host context.internal.test\n  }\n}\n',
    { mode: 0o644 },
  );
  await run('docker', ['volume', 'create', caddyDataVolume]);
  await run('docker', ['volume', 'create', caddyConfigVolume]);
  await run('docker', [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--mount',
    `source=${caddyDataVolume},target=/data`,
    '--mount',
    `source=${caddyConfigVolume},target=/config`,
    '--entrypoint',
    'sh',
    postgresImage,
    '-ec',
    'chown 1000:1000 /data /config && chmod 700 /data /config',
  ]);
  stage = 'production Caddy ingress startup';
  await run('docker', [
    'run',
    '--detach',
    '--name',
    caddyContainer,
    '--network',
    edgeNetwork,
    '--ip',
    caddyEdgeIp,
    '--network-alias',
    'context.internal.test',
    '--user',
    '1000:1000',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=16m',
    '--cap-drop',
    'ALL',
    '--cap-add',
    'NET_BIND_SERVICE',
    '--security-opt',
    'no-new-privileges:true',
    '--ulimit',
    'core=0:0',
    '--mount',
    `type=bind,source=${caddyfile},target=/etc/caddy/Caddyfile,readonly`,
    '--mount',
    `source=${caddyDataVolume},target=/data`,
    '--mount',
    `source=${caddyConfigVolume},target=/config`,
    caddyImage,
    'caddy',
    'run',
    '--config',
    '/etc/caddy/Caddyfile',
    '--adapter',
    'caddyfile',
  ]);
  caddyStarted = true;
  const edgeProbe = join(directory, 'edge-probe.mjs');
  await writeFile(
    edgeProbe,
    `import https from 'node:https';
import { readFile } from 'node:fs/promises';
async function request(path, method = 'GET', host = 'context.internal.test') {
  const ca = await readFile('/ca/caddy/pki/authorities/local/root.crt');
  return new Promise((resolve, reject) => {
    const req = https.request({hostname: 'context.internal.test', servername: 'context.internal.test', path, method, headers: {host}, ca}, (res) => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    req.once('error', reject);
    req.end();
  });
}
let last = 'no response';
for (let attempt = 0; attempt < 30; attempt++) {
  try {
    const ready = await request('/health/ready');
    const auth = await request('/v1/projects/00000000-0000-4000-8000-000000000001/search_context', 'POST');
    last = 'READY=' + ready + ' AUTH=' + auth;
    if (ready === 200 && auth === 401) {
      process.stdout.write('EDGE_READY=200 AUTH=401\\n');
      process.exit(0);
    }
  } catch (error) {
    last = 'ERROR=' + (error?.code ?? error?.name ?? 'unknown');
    // Retry while the proxy provisions its local test certificate and listener.
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}
process.stderr.write('EDGE_PROBE_FAILED ' + last + '\\n');
process.exit(1);
`,
    { mode: 0o600 },
  );
  stage = 'HTTPS edge proxy and authenticated routing';
  const edgeResult = await run('docker', [
    'run',
    '--rm',
    '--network',
    edgeNetwork,
    '--user',
    '1000:1000',
    '--mount',
    `type=bind,source=${edgeProbe},target=/tmp/edge-probe.mjs,readonly`,
    '--mount',
    `source=${caddyDataVolume},target=/ca,readonly`,
    image,
    'node',
    '/tmp/edge-probe.mjs',
  ]).catch(async (error: { stderr?: string }) => {
    const logs = await run('docker', ['logs', caddyContainer]).then(
      (value) => `${value.stdout}${value.stderr}`,
      () => 'CADDY_LOGS_UNAVAILABLE',
    );
    throw new Error(
      `HTTPS edge probe failed: ${(error.stderr ?? '').slice(-700)}; proxy=${logs.slice(-1600)}`,
    );
  });
  if (!/EDGE_READY=200 AUTH=401/.test(edgeResult.stdout))
    throw new Error('HTTPS edge path did not preserve readiness and authentication');

  stage = 'project-bound worker fixture setup';
  const workerTokenHash = createHash('sha256').update(workerToken).digest('hex');
  const workerCredential = {
    token: workerToken,
    session_id: workerSessionId,
    organization_id: workerOrganizationId,
    project_id: workerProjectId,
    subject_id: workerSubjectId,
    scopes: ['context:read', 'context:publish'],
    source_publisher: true,
    expires_at: new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString(),
  };
  const workerSecrets = join(directory, 'worker-secrets');
  await mkdir(workerSecrets, { mode: 0o700 });
  await writeFile(
    join(workerSecrets, 'worker-database-url'),
    `postgresql://${workerLogin}:${workerPassword}@context-db:5432/context\n`,
    { mode: 0o600 },
  );
  await writeFile(
    join(workerSecrets, 'context-worker.json'),
    `${JSON.stringify(workerCredential)}\n`,
    {
      mode: 0o600,
    },
  );
  await writeFile(
    join(workerSecrets, 'provider-encryption-key'),
    `${randomBytes(32).toString('base64')}\n`,
    { mode: 0o600 },
  );
  await copyFile(caCert, join(workerSecrets, 'database-ca.pem'));
  await chmod(join(workerSecrets, 'database-ca.pem'), 0o600);
  await chmod(workerSecrets, 0o700);
  const bootstrapSql = join(directory, 'worker-bootstrap.sql');
  await writeFile(
    bootstrapSql,
    `CREATE ROLE ${workerLogin} LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${workerPassword}';\nGRANT context_worker TO ${workerLogin};\nINSERT INTO app.organizations(id,name) VALUES('${workerOrganizationId}','synthetic worker smoke');\nINSERT INTO app.projects(id,organization_id,name) VALUES('${workerProjectId}','${workerOrganizationId}','worker smoke');\nINSERT INTO app.subjects(id,organization_id) VALUES('${workerSubjectId}','${workerOrganizationId}');\nINSERT INTO app.memberships(organization_id,project_id,subject_id,role) VALUES('${workerOrganizationId}','${workerProjectId}','${workerSubjectId}','contributor');\nINSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at,source_publisher) VALUES('${workerSessionId}','${workerOrganizationId}','${workerProjectId}','${workerSubjectId}','${workerTokenHash}',ARRAY['context:read','context:publish'],clock_timestamp()+interval '8 hours',true);\nINSERT INTO app.worker_project_bindings(login_role,organization_id,project_id) VALUES('${workerLogin}','${workerOrganizationId}','${workerProjectId}');\n`,
    { mode: 0o600 },
  );
  await run('docker', ['cp', bootstrapSql, `${container}:/tmp/worker-bootstrap.sql`]);
  await run('docker', [
    'exec',
    container,
    'psql',
    '-v',
    'ON_ERROR_STOP=1',
    '-U',
    'context_owner',
    '-d',
    'context',
    '-f',
    '/tmp/worker-bootstrap.sql',
  ]);
  await run('docker', ['exec', container, 'rm', '-f', '/tmp/worker-bootstrap.sql']);
  await run('docker', ['volume', 'create', workerSecretVolume]);
  await run('docker', [
    'run',
    '--rm',
    '--network',
    'none',
    '--user',
    '0:0',
    '--mount',
    `type=bind,source=${workerSecrets},target=/input,readonly`,
    '--mount',
    `source=${workerSecretVolume},target=/output`,
    '--entrypoint',
    'sh',
    postgresImage,
    '-ec',
    'mkdir -p /output && cp /input/worker-database-url /input/context-worker.json /input/provider-encryption-key /input/database-ca.pem /output/ && chown 1000:1000 /output /output/* && chmod 700 /output && chmod 600 /output/*',
  ]);

  stage = 'production worker startup';
  await run('docker', [
    'run',
    '--detach',
    '--name',
    workerContainer,
    '--network',
    network,
    '--user',
    '1000:1000',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=16m',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--ulimit',
    'core=0:0',
    '--mount',
    `source=${workerSecretVolume},target=/run/context-secrets,readonly`,
    '-e',
    'NODE_ENV=production',
    '-e',
    `WORKER_DATABASE_URL_FILE=/run/context-secrets/worker-database-url`,
    '-e',
    `WORKER_PROJECT_ID=${workerProjectId}`,
    '-e',
    'GITLAB_API_URL=https://gitlab.invalid/api/v4',
    '-e',
    'CONTEXT_API_URL=https://context.invalid',
    '-e',
    'WORKER_CONTEXT_CREDENTIAL_FILE=/run/context-secrets/context-worker.json',
    '-e',
    'PROVIDER_CREDENTIAL_KEY_FILE=/run/context-secrets/provider-encryption-key',
    '-e',
    'WORKER_CONCURRENCY=1',
    '-e',
    'DB_TLS=true',
    '-e',
    'DB_CA_FILE=/run/context-secrets/database-ca.pem',
    image,
    'node',
    'dist/apps/worker/src/main.js',
  ]);
  workerStarted = true;
  stage = 'production worker least-privilege polling';
  let workerReady = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    const logs = await run('docker', ['logs', workerContainer]).then(
      (value) => `${value.stdout}${value.stderr}`,
      () => '',
    );
    workerReady =
      logs.includes('"event":"worker_started"') &&
      logs.includes('"event":"deletion_replay_completed"') &&
      logs.includes('"event":"retention_sweep_completed"');
    if (workerReady) break;
    const state = await run('docker', [
      'inspect',
      '--format',
      '{{.State.Running}}',
      workerContainer,
    ]).then(
      (value) => value.stdout.trim(),
      () => 'missing',
    );
    if (state !== 'true') break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (!workerReady) throw new Error('Production worker did not bind and poll its project');
  await run('docker', [
    'exec',
    workerContainer,
    'node',
    '--input-type=module',
    '-e',
    "import {writeFile} from 'node:fs/promises';if(process.getuid()!==1000)process.exit(2);try{await writeFile('/app/.readonly-probe','x');process.exit(3)}catch(error){if(error.code!=='EROFS')process.exit(4)}",
  ]);

  stage = 'production API non-root read-only enforcement';
  await run('docker', [
    'exec',
    apiContainer,
    'node',
    '--input-type=module',
    '-e',
    "import {writeFile} from 'node:fs/promises';if(process.getuid()!==1000)process.exit(2);try{await writeFile('/app/.readonly-probe','x');process.exit(3)}catch(error){if(error.code!=='EROFS')process.exit(4)}",
  ]);
  process.stdout.write(
    `PASS: production migrator applied ${count.stdout.trim()} migrations twice over verified TLS; the non-root API and project-bound worker started with private secrets; an isolated non-root Caddy ingress served HTTPS, preserved API authentication, shared no database network; no host ports were published.\n`,
  );
}

main()
  .catch((error: unknown) => {
    const detail =
      error instanceof Error
        ? error.message.replaceAll(/[\r\n]+/g, ' ').slice(0, 1800)
        : 'unknown failure';
    process.stderr.write(`Container migrator smoke failed during ${stage}: ${detail}\n`);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (started) {
      try {
        await run('docker', ['rm', '-f', container]);
      } catch {
        // The container may already have been removed by --rm.
      }
    }
    if (apiStarted) {
      try {
        await run('docker', ['rm', '-f', apiContainer]);
      } catch {
        // The API container may already have exited.
      }
    }
    if (workerStarted) {
      try {
        await run('docker', ['rm', '-f', workerContainer]);
      } catch {
        // The worker may already have exited.
      }
    }
    if (caddyStarted) {
      try {
        await run('docker', ['rm', '-f', caddyContainer]);
      } catch {
        // The proxy may already have exited.
      }
    }
    try {
      await run('docker', ['network', 'rm', network]);
    } catch {
      // The network may already have been removed.
    }
    try {
      await run('docker', ['network', 'rm', edgeNetwork]);
    } catch {
      // The edge network may already have been removed.
    }
    try {
      await run('docker', ['volume', 'rm', secretVolume]);
    } catch {
      // The volume may already have been removed.
    }
    try {
      await run('docker', ['volume', 'rm', apiSecretVolume]);
    } catch {
      // The API secret volume may already have been removed.
    }
    try {
      await run('docker', ['volume', 'rm', workerSecretVolume]);
    } catch {
      // The worker secret volume may already have been removed.
    }
    try {
      await run('docker', ['volume', 'rm', caddyDataVolume]);
    } catch {
      // The Caddy certificate volume may already have been removed.
    }
    try {
      await run('docker', ['volume', 'rm', caddyConfigVolume]);
    } catch {
      // The Caddy configuration volume may already have been removed.
    }
    if (directory) await rm(directory, { recursive: true, force: true });
  });
