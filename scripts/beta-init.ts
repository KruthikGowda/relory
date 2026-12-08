import { validSessionLifetime, DEFAULT_USER_SESSION_TTL_SECONDS } from './session-lifetime.js';
import { randomUUID } from 'node:crypto';
import { open, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import {
  assertPrivateDirectory,
  assertSafe,
  newToken,
  tokenDigest,
} from '../packages/security/src/index.js';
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
    if (name in values) throw new Error('Duplicate argument');
    values[name] = value;
  }
  if (
    Object.keys(values).some(
      (key) =>
        ![
          'org-name',
          'organization-id',
          'subject-id',
          'project-name',
          'depends-on',
          'role',
          'work-write',
          'explore',
          'ttl',
          'output',
        ].includes(key),
    )
  )
    throw new Error('Unknown argument');
  return values;
}

async function run(): Promise<void> {
  const values = parseArgs(process.argv.slice(2));
  const organizationName = values['org-name']?.trim();
  const projectName = values['project-name']?.trim();
  const existingOrganizationId = values['organization-id'];
  const existingSubjectId = values['subject-id'];
  const addingProject = existingOrganizationId !== undefined || existingSubjectId !== undefined;
  const role = values.role ?? 'contributor';
  const workWrite = values['work-write'] ?? 'false';
  const explore = values.explore ?? 'false';
  if (!['true', 'false'].includes(explore)) throw new Error('--explore must be true or false');
  if (workWrite !== 'true' && workWrite !== 'false')
    throw new Error('--work-write must be true or false');
  if (workWrite === 'true' && role !== 'contributor')
    throw new Error('--work-write true requires --role contributor');
  const ttl = Number(values.ttl ?? DEFAULT_USER_SESSION_TTL_SECONDS);
  const tokenPath = resolve(values.output ?? '');
  if (addingProject && (!existingOrganizationId || !existingSubjectId || organizationName))
    throw new Error(
      'Adding a project requires --organization-id and --subject-id, without --org-name',
    );
  if (
    addingProject &&
    (!uuid.safeParse(existingOrganizationId).success || !uuid.safeParse(existingSubjectId).success)
  )
    throw new Error('Invalid organization or service subject ID');
  if (!addingProject && (!organizationName || organizationName.length > 120))
    throw new Error('Organization name must contain 1–120 characters');
  if (!projectName || projectName.length > 120)
    throw new Error('Project name must contain 1–120 characters');
  if (role !== 'reader' && role !== 'contributor')
    throw new Error('Beta role must be reader or contributor');
  if (!validSessionLifetime(ttl))
    throw new Error('User credential lifetime must be 60–2592000 seconds (30 days)');
  if (!values.output) throw new Error('Missing --output credential file path');
  const dependencies = values['depends-on'] ? values['depends-on'].split(',') : [];
  if (
    dependencies.some((id) => !uuid.safeParse(id).success) ||
    new Set(dependencies).size !== dependencies.length
  )
    throw new Error('--depends-on must contain unique project UUIDs separated by commas');
  if (dependencies.length > 20) throw new Error('At most 20 provider projects can be linked');
  if (dependencies.length > 0 && !addingProject)
    throw new Error(
      'Provider projects can only be linked while adding a project to an existing organization',
    );
  await assertSafe({ organizationName: organizationName ?? '', projectName });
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
  const endpoint = new URL('/mcp/projects/', publicUrl).href;
  const scopes = role === 'reader' ? ['context:read'] : ['context:read', 'context:publish'];
  if (workWrite === 'true') scopes.push('work:write');
  if (explore === 'true') scopes.push('context:explore');
  const organizationId = existingOrganizationId ?? randomUUID();
  const projectId = randomUUID();
  const subjectId = existingSubjectId ?? randomUUID();
  const sessionId = randomUUID();
  const token = newToken();
  const expiresAt = new Date(Date.now() + ttl * 1000);
  await assertPrivateDirectory(dirname(tokenPath));
  const pool = await operatorPool();
  let credential: Awaited<ReturnType<typeof open>> | undefined;
  let committed = false;
  try {
    credential = await open(tokenPath, 'wx', 0o600);
    const fileMode = (await credential.stat()).mode & 0o777;
    if (fileMode !== 0o600) throw new Error('Credential file permissions are not 0600');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (addingProject) {
        const subject = await client.query(
          'SELECT 1 FROM app.subjects WHERE id=$1 AND organization_id=$2 AND NOT disabled',
          [subjectId, organizationId],
        );
        if (!subject.rowCount) throw new Error('Active service subject not found in organization');
      } else {
        await client.query('INSERT INTO app.organizations(id,name) VALUES($1,$2)', [
          organizationId,
          organizationName,
        ]);
        await client.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
          subjectId,
          organizationId,
        ]);
      }
      await client.query('INSERT INTO app.projects(id,organization_id,name) VALUES($1,$2,$3)', [
        projectId,
        organizationId,
        projectName,
      ]);
      await client.query('INSERT INTO app.memberships VALUES($1,$2,$3,$4)', [
        organizationId,
        projectId,
        subjectId,
        role,
      ]);
      for (const providerProjectId of dependencies)
        await client.query(
          'INSERT INTO app.dependencies(organization_id,consumer_project_id,provider_project_id) VALUES($1,$2,$3)',
          [organizationId, projectId, providerProjectId],
        );
      await client.query(
        `INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [sessionId, organizationId, projectId, subjectId, tokenDigest(token), scopes, expiresAt],
      );
      const events: {
        operation: string;
        targetId: string;
        project: string | null;
        subject: string | null;
        details: Record<string, unknown>;
      }[] = [];
      if (!addingProject)
        events.push({
          operation: 'organization.create',
          targetId: organizationId,
          project: null,
          subject: null,
          details: {},
        });
      events.push({
        operation: 'project.create',
        targetId: projectId,
        project: projectId,
        subject: null,
        details: {},
      });
      if (!addingProject)
        events.push({
          operation: 'subject.create',
          targetId: subjectId,
          project: projectId,
          subject: subjectId,
          details: {},
        });
      events.push({
        operation: 'membership.set',
        targetId: subjectId,
        project: projectId,
        subject: subjectId,
        details: { role },
      });
      for (const providerProjectId of dependencies)
        events.push({
          operation: 'dependency.add',
          targetId: providerProjectId,
          project: projectId,
          subject: null,
          details: {},
        });
      events.push({
        operation: 'session.create',
        targetId: sessionId,
        project: projectId,
        subject: subjectId,
        details: { scopes, expires_at: expiresAt.toISOString() },
      });
      for (const event of events) {
        await client.query(
          `INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
           VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
          [
            organizationId,
            event.project,
            event.subject,
            event.targetId,
            event.operation,
            JSON.stringify(event.details),
          ],
        );
      }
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
            mcp_url: `${endpoint}${projectId}`,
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
    'Beta setup failed. Check names, output directory permissions, migrations, and operator database access.\n',
  );
  process.exitCode = 1;
});
