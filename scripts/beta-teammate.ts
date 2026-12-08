import { validSessionLifetime, DEFAULT_USER_SESSION_TTL_SECONDS } from './session-lifetime.js';
import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { assertPrivateDirectory, newToken, tokenDigest } from '../packages/security/src/index.js';
import { uuid } from '../packages/domain/src/index.js';
import { operatorPool } from './operator-database.js';

type Values = Record<string, string>;

function parseArgs(argv: string[]): Values {
  if (argv.length % 2 !== 0) throw new Error('Arguments must be --name value pairs');
  const values: Values = {};
  const accepted = new Set([
    'organization-id',
    'project-id',
    'role',
    'work-write',
    'explore',
    'ttl',
    'output',
  ]);
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!key?.startsWith('--') || !value || value.startsWith('--'))
      throw new Error('Arguments must be --name value pairs');
    const name = key.slice(2);
    if (!accepted.has(name) || name in values) throw new Error('Unknown or duplicate argument');
    values[name] = value;
  }
  return values;
}

async function run(): Promise<void> {
  const values = parseArgs(process.argv.slice(2));
  const organizationId = values['organization-id'];
  const projectId = values['project-id'];
  const role = values.role ?? 'contributor';
  const workWrite = values['work-write'] ?? 'false';
  const explore = values.explore ?? 'false';
  if (!['true', 'false'].includes(explore)) throw new Error('--explore must be true or false');
  const ttl = Number(values.ttl ?? DEFAULT_USER_SESSION_TTL_SECONDS);
  const output = values.output;
  if (!uuid.safeParse(organizationId).success || !uuid.safeParse(projectId).success)
    throw new Error('Organization and project UUIDs are required');
  if (role !== 'reader' && role !== 'contributor')
    throw new Error('Beta teammate role must be reader or contributor');
  if (workWrite !== 'true' && workWrite !== 'false')
    throw new Error('--work-write must be true or false');
  if (workWrite === 'true' && role !== 'contributor')
    throw new Error('--work-write true requires --role contributor');
  if (!validSessionLifetime(ttl))
    throw new Error('User credential lifetime must be 60–2592000 seconds (30 days)');
  if (!output) throw new Error('Missing --output credential file path');
  const tokenPath = resolve(output);
  const publicUrl = new URL(process.env.PUBLIC_URL ?? '');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname);
  if (
    publicUrl.username ||
    publicUrl.password ||
    publicUrl.search ||
    publicUrl.hash ||
    publicUrl.pathname !== '/' ||
    (publicUrl.protocol !== 'https:' && !(loopback && publicUrl.protocol === 'http:'))
  )
    throw new Error('PUBLIC_URL must use HTTPS; HTTP is allowed only for loopback development');

  const subjectId = randomUUID();
  const sessionId = randomUUID();
  const token = newToken();
  const expiresAt = new Date(Date.now() + ttl * 1000);
  const scopes = role === 'reader' ? ['context:read'] : ['context:read', 'context:publish'];
  if (workWrite === 'true') scopes.push('work:write');
  if (explore === 'true') scopes.push('context:explore');
  await assertPrivateDirectory(dirname(tokenPath));

  const pool = await operatorPool();
  let credential: Awaited<ReturnType<typeof open>> | undefined;
  let committed = false;
  try {
    credential = await open(tokenPath, 'wx', 0o600);
    if (((await credential.stat()).mode & 0o777) !== 0o600)
      throw new Error('Credential file permissions are not 0600');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const project = await client.query(
        'SELECT 1 FROM app.projects WHERE id=$1 AND organization_id=$2',
        [projectId, organizationId],
      );
      if (!project.rowCount) throw new Error('Project not found in organization');
      await client.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
        subjectId,
        organizationId,
      ]);
      await client.query('INSERT INTO app.memberships VALUES($1,$2,$3,$4)', [
        organizationId,
        projectId,
        subjectId,
        role,
      ]);
      await client.query(
        `INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [sessionId, organizationId, projectId, subjectId, tokenDigest(token), scopes, expiresAt],
      );
      for (const event of [
        { operation: 'subject.create', target: subjectId, details: {} },
        { operation: 'membership.set', target: subjectId, details: { role } },
        {
          operation: 'session.create',
          target: sessionId,
          details: { scopes, expires_at: expiresAt.toISOString() },
        },
      ])
        await client.query(
          `INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
           VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
          [
            organizationId,
            projectId,
            subjectId,
            event.target,
            event.operation,
            JSON.stringify(event.details),
          ],
        );

      await credential.writeFile(
        JSON.stringify(
          {
            token,
            organization_id: organizationId,
            project_id: projectId,
            subject_id: subjectId,
            session_id: sessionId,
            scopes,
            expires_at: expiresAt.toISOString(),
            mcp_url: `${new URL('/mcp/projects/', publicUrl).href}${projectId}`,
          },
          null,
          2,
        ) + '\n',
      );
      await credential.sync();
      await client.query('COMMIT');
      committed = true;
      process.stdout.write(
        `organization_id=${organizationId}\nproject_id=${projectId}\nsubject_id=${subjectId}\nsession_id=${sessionId}\ncredential_file=${tokenPath}\nexpires_at=${expiresAt.toISOString()}\n`,
      );
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  } finally {
    try {
      await pool.end();
    } finally {
      try {
        await credential?.close();
      } finally {
        if (credential && !committed) await rm(tokenPath, { force: true });
      }
    }
  }
}

run().catch(() => {
  process.stderr.write(
    'Beta teammate provisioning failed. Check project IDs, private output directory, migrations, and operator database access.\n',
  );
  process.exitCode = 1;
});
