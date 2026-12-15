import { validSessionLifetime } from './session-lifetime.js';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { scopes as scopeValues } from '../packages/domain/src/index.js';
import {
  newToken,
  tokenDigest,
  assertSafe,
  encryptSourceSecret,
  newGitLabSigningToken,
  parseGitLabSigningToken,
  parseSourceEncryptionKey,
  assertPrivateDirectory,
} from '../packages/security/src/index.js';
import { operatorPool } from './operator-database.js';

const operations = [
  'organization.create',
  'project.create',
  'subject.create',
  'membership.set',
  'membership.remove',
  'dependency.add',
  'dependency.remove',
  'project.sharing.set',
  'project.reusable.set',
  'project.agent_contracts.set',
  'project.exploration.list',
  'project.exploration_hops.set',
  'project.exploration_exception.set',
  'project.exploration_exception.revoke',
  'session.create',
  'session.list',
  'session.revoke',
  'source.register',
  'source.visibility.confirm',
  'source.gitlab_user.link',
  'source.gitlab_user.unlink',
  'source.disable',
  'source.credential.set',
  'source.credential.clear',
  'worker.bind',
  'worker.unbind',
  'feedback.summary',
] as const;
type Operation = (typeof operations)[number];
type Values = Record<string, string>;

function parseArgs(argv: string[]): { operation: Operation; values: Values } {
  const operation = argv[0];
  if (!operations.includes(operation as Operation)) throw new Error('Unknown operation');
  const values: Values = {};
  for (let i = 1; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (!key?.startsWith('--') || !value || value.startsWith('--'))
      throw new Error('Arguments must be unique --name value pairs');
    const name = key.slice(2);
    if (name in values) throw new Error('Duplicate argument');
    values[name] = value;
  }
  return { operation: operation as Operation, values };
}
function required(values: Values, key: string): string {
  const value = values[key];
  if (!value) throw new Error('Missing required argument');
  return value;
}
function rejectUnknown(values: Values, allowed: string[]): void {
  if (Object.keys(values).some((key) => !allowed.includes(key)))
    throw new Error('Unknown argument');
}
async function audit(
  client: { query(sql: string, parameters?: unknown[]): Promise<{ rowCount: number | null }> },
  entry: {
    organizationId: string;
    projectId?: string;
    subjectId?: string;
    targetId: string;
    operation: Operation;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO app.operator_events(organization_id,project_id,subject_id,target_id,operation,details)
     VALUES($1,$2,$3,$4,$5,$6::jsonb)`,
    [
      entry.organizationId,
      entry.projectId ?? null,
      entry.subjectId ?? null,
      entry.targetId,
      entry.operation,
      JSON.stringify(entry.details ?? {}),
    ],
  );
}

async function runAdmin(): Promise<void> {
  const { operation, values } = parseArgs(process.argv.slice(2));
  const pool = await operatorPool();
  let tokenFile: Awaited<ReturnType<typeof open>> | undefined;
  let tokenPath: string | undefined;
  let removeTokenFile = false;
  let output: string;
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      switch (operation) {
        case 'feedback.summary': {
          rejectUnknown(values, ['project', 'days']);
          const projectId = required(values, 'project');
          const days = Number(values.days ?? '30');
          if (!Number.isInteger(days) || days < 1 || days > 90)
            throw new Error('--days must be an integer from 1 to 90');
          const summary = await client.query(
            `SELECT r.kind,f.rating,count(*)::int AS count
             FROM app.context_feedback f
             JOIN app.records r ON r.id=f.record_id
             WHERE f.project_id=$1 AND f.created_at>=clock_timestamp()-($2::int*interval '1 day')
             GROUP BY r.kind,f.rating ORDER BY r.kind,f.rating`,
            [projectId, days],
          );
          output = `days=${days}\nfeedback_summary=${JSON.stringify(summary.rows)}`;
          break;
        }
        case 'organization.create': {
          rejectUnknown(values, ['name']);
          const name = required(values, 'name').trim();
          if (name.length < 1 || name.length > 120) throw new Error('Invalid organization name');
          await assertSafe({ name });
          const id = randomUUID();
          await client.query('INSERT INTO app.organizations(id,name) VALUES($1,$2)', [id, name]);
          await audit(client, { organizationId: id, targetId: id, operation });
          output = `organization_id=${id}`;
          break;
        }
        case 'project.create': {
          rejectUnknown(values, ['organization', 'name']);
          const organizationId = required(values, 'organization');
          const name = required(values, 'name').trim();
          if (name.length < 1 || name.length > 120) throw new Error('Invalid project name');
          await assertSafe({ name });
          const id = randomUUID();
          await client.query('INSERT INTO app.projects(id,organization_id,name) VALUES($1,$2,$3)', [
            id,
            organizationId,
            name,
          ]);
          await audit(client, { organizationId, projectId: id, targetId: id, operation });
          output = `project_id=${id}`;
          break;
        }
        case 'subject.create': {
          rejectUnknown(values, ['organization']);
          const organizationId = required(values, 'organization');
          const id = randomUUID();
          await client.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
            id,
            organizationId,
          ]);
          await audit(client, { organizationId, subjectId: id, targetId: id, operation });
          output = `subject_id=${id}`;
          break;
        }
        case 'membership.set': {
          rejectUnknown(values, ['organization', 'project', 'subject', 'role']);
          const organizationId = required(values, 'organization');
          const projectId = required(values, 'project');
          const subjectId = required(values, 'subject');
          const role = required(values, 'role');
          if (!['reader', 'contributor', 'maintainer'].includes(role))
            throw new Error('Invalid role');
          await client.query(
            `INSERT INTO app.memberships(organization_id,project_id,subject_id,role)
             VALUES($1,$2,$3,$4) ON CONFLICT(project_id,subject_id)
             DO UPDATE SET role=EXCLUDED.role`,
            [organizationId, projectId, subjectId, role],
          );
          await audit(client, {
            organizationId,
            projectId,
            subjectId,
            targetId: subjectId,
            operation,
            details: { role },
          });
          output = 'membership=updated';
          break;
        }
        case 'membership.remove': {
          rejectUnknown(values, ['project', 'subject']);
          const projectId = required(values, 'project');
          const subjectId = required(values, 'subject');
          const removed = await client.query(
            `DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2
             RETURNING organization_id,role`,
            [projectId, subjectId],
          );
          const row = (removed as { rows?: Record<string, unknown>[] }).rows?.[0];
          if (!row) throw new Error('Membership not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId,
            subjectId,
            targetId: subjectId,
            operation,
            details: { previous_role: row.role },
          });
          output = 'membership=removed';
          break;
        }
        case 'dependency.add':
        case 'dependency.remove': {
          rejectUnknown(values, ['organization', 'consumer', 'provider']);
          const organizationId = required(values, 'organization');
          const consumer = required(values, 'consumer');
          const provider = required(values, 'provider');
          const query =
            operation === 'dependency.add'
              ? `INSERT INTO app.dependencies(organization_id,consumer_project_id,provider_project_id)
                 VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING provider_project_id`
              : `DELETE FROM app.dependencies WHERE organization_id=$1 AND consumer_project_id=$2
                 AND provider_project_id=$3 RETURNING provider_project_id`;
          const result = await client.query(query, [organizationId, consumer, provider]);
          if (operation === 'dependency.remove' && !result.rowCount)
            throw new Error('Dependency not found');
          if (result.rowCount) {
            await audit(client, {
              organizationId,
              projectId: consumer,
              targetId: provider,
              operation,
            });
          }
          output = result.rowCount
            ? `dependency=${operation.endsWith('add') ? 'added' : 'removed'}`
            : 'dependency=already_exists';
          break;
        }
        case 'project.sharing.set': {
          rejectUnknown(values, ['project', 'enabled']);
          const projectId = required(values, 'project');
          const enabled = required(values, 'enabled');
          if (enabled !== 'true' && enabled !== 'false')
            throw new Error('enabled must be true or false');
          const updated = await client.query(
            'UPDATE app.projects SET share_contracts=$2 WHERE id=$1 RETURNING organization_id',
            [projectId, enabled === 'true'],
          );
          const row = (updated as { rows?: Record<string, unknown>[] }).rows?.[0];
          if (!row) throw new Error('Project not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId,
            targetId: projectId,
            operation,
            details: { enabled: enabled === 'true' },
          });
          output = `sharing=${enabled}`;
          break;
        }
        case 'project.reusable.set': {
          rejectUnknown(values, ['project', 'enabled']);
          const projectId = required(values, 'project');
          const enabled = required(values, 'enabled');
          if (enabled !== 'true' && enabled !== 'false')
            throw new Error('enabled must be true or false');
          const updated = await client.query(
            'UPDATE app.projects SET share_reusable_context=$2 WHERE id=$1 RETURNING organization_id',
            [projectId, enabled === 'true'],
          );
          const row = (updated as { rows?: Record<string, unknown>[] }).rows?.[0];
          if (!row) throw new Error('Project not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId,
            targetId: projectId,
            operation,
            details: { enabled: enabled === 'true' },
          });
          output = `reusable_sharing=${enabled}`;
          break;
        }
        case 'project.exploration.list': {
          rejectUnknown(values, ['project', 'subject']);
          const projectId = required(values, 'project');
          const subject = values.subject ?? null;
          const project = await client.query('SELECT id FROM app.projects WHERE id=$1', [
            projectId,
          ]);
          if (!project.rows.length) throw Error('Project not found');
          const limits = await client.query(
            'SELECT reader_hops,contributor_hops,maintainer_hops FROM app.project_exploration_limits WHERE project_id=$1',
            [projectId],
          );
          const members = await client.query(
            `SELECT m.subject_id,m.role,t.project_id AS target_id FROM app.memberships m
             LEFT JOIN app.memberships t ON t.organization_id=m.organization_id AND t.subject_id=m.subject_id AND t.project_id<>m.project_id
             WHERE m.project_id=$1 AND ($2::uuid IS NULL OR m.subject_id=$2)
             ORDER BY m.subject_id,t.project_id LIMIT 5001`,
            [projectId, subject],
          );
          const exceptions = await client.query(
            `SELECT target_id,subject_id,role,max_hops,expires_at FROM app.project_exploration_exceptions
             WHERE project_id=$1 AND ($2::uuid IS NULL OR subject_id=$2)
             ORDER BY expires_at DESC,subject_id,target_id LIMIT 5001`,
            [projectId, subject],
          );
          output = JSON.stringify(
            {
              limits: limits.rows[0] ?? null,
              memberships: members.rows.slice(0, 5000),
              exceptions: exceptions.rows.slice(0, 5000),
              truncated: members.rows.length > 5000 || exceptions.rows.length > 5000,
            },
            null,
            2,
          );
          break;
        }
        case 'project.exploration_hops.set': {
          rejectUnknown(values, ['project', 'reader', 'contributor', 'maintainer']);
          const projectId = required(values, 'project');
          const ceilings = ['reader', 'contributor', 'maintainer'].map((role) => {
            const value = required(values, role);
            if (!/^[0-3]$/.test(value)) throw Error('Hop ceilings must be between zero and three');
            return Number(value);
          });
          const updated = await client.query(
            `INSERT INTO app.project_exploration_limits
               (organization_id,project_id,reader_hops,contributor_hops,maintainer_hops)
             SELECT organization_id,id,$2,$3,$4 FROM app.projects WHERE id=$1
             ON CONFLICT (project_id) DO UPDATE SET reader_hops=excluded.reader_hops,
               contributor_hops=excluded.contributor_hops,maintainer_hops=excluded.maintainer_hops
             RETURNING organization_id`,
            [projectId, ...ceilings],
          );
          const row = updated.rows[0];
          if (!row) throw Error('Project not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId,
            targetId: projectId,
            operation,
            details: { reader: ceilings[0], contributor: ceilings[1], maintainer: ceilings[2] },
          });
          output = 'exploration_hops=updated';
          break;
        }
        case 'project.exploration_exception.set':
        case 'project.exploration_exception.revoke': {
          const add = operation.endsWith('.set');
          rejectUnknown(values, [
            'project',
            'target-project',
            'subject',
            ...(add ? ['minutes'] : []),
          ]);
          const projectId = required(values, 'project');
          const target = required(values, 'target-project');
          const subject = required(values, 'subject');
          const minutes = add ? Number(required(values, 'minutes')) : 0;
          if (
            projectId === target ||
            (add && (!Number.isInteger(minutes) || minutes < 1 || minutes > 30))
          )
            throw Error('Exception requires a different project and at most 30 minutes');
          const changed = add
            ? await client.query(
                `INSERT INTO app.project_exploration_exceptions
                   (organization_id,project_id,target_id,subject_id,role,max_hops,expires_at)
                 SELECT m.organization_id,m.project_id,provider.project_id,m.subject_id,m.role,3,
                   clock_timestamp()+make_interval(mins=>$4::int)
                 FROM app.memberships m
                 JOIN app.project_exploration_limits l ON l.project_id=m.project_id AND l.organization_id=m.organization_id
                 JOIN app.memberships provider ON provider.organization_id=m.organization_id
                   AND provider.subject_id=m.subject_id AND provider.project_id=$2
                 WHERE m.project_id=$1 AND m.subject_id=$3
                 AND CASE m.role WHEN 'reader' THEN l.reader_hops WHEN 'contributor' THEN l.contributor_hops
                   WHEN 'maintainer' THEN l.maintainer_hops END IN (1,2)
                 ON CONFLICT (project_id,target_id,subject_id) DO UPDATE
                   SET role=excluded.role,expires_at=excluded.expires_at,max_hops=excluded.max_hops
                 RETURNING organization_id`,
                [projectId, target, subject, minutes],
              )
            : await client.query(
                `DELETE FROM app.project_exploration_exceptions
                 WHERE project_id=$1 AND target_id=$2 AND subject_id=$3 RETURNING organization_id`,
                [projectId, target, subject],
              );
          const row = changed.rows[0];
          if (!row) throw Error('Eligible exploration exception not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId,
            targetId: subject,
            operation,
            details: { target_project_id: target, ...(add ? { minutes } : {}) },
          });
          output = add ? 'exploration_exception=updated' : 'exploration_exception=revoked';
          break;
        }
        case 'project.agent_contracts.set': {
          rejectUnknown(values, ['project', 'enabled']);
          const projectId = required(values, 'project');
          const enabled = required(values, 'enabled');
          if (enabled !== 'true' && enabled !== 'false')
            throw new Error('enabled must be true or false');
          const updated = await client.query(
            'UPDATE app.projects SET share_agent_contracts=$2 WHERE id=$1 RETURNING organization_id',
            [projectId, enabled === 'true'],
          );
          const row = (updated as { rows?: Record<string, unknown>[] }).rows?.[0];
          if (!row) throw new Error('Project not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId,
            targetId: projectId,
            operation,
            details: { enabled: enabled === 'true' },
          });
          output = `agent_contract_sharing=${enabled}`;
          break;
        }
        case 'source.register': {
          rejectUnknown(values, ['organization', 'project', 'type', 'ref', 'secret-output']);
          const organizationId = required(values, 'organization');
          const projectId = required(values, 'project');
          const sourceType = required(values, 'type');
          const sourceRef = required(values, 'ref').trim();
          if (!['gitlab_project', 'slack_channel'].includes(sourceType))
            throw new Error('Invalid source type');
          if (
            sourceRef.length < 1 ||
            sourceRef.length > 200 ||
            [...sourceRef].some((character) => {
              const code = character.codePointAt(0) ?? 0;
              return code < 32 || code === 127;
            }) ||
            /https?:\/\//i.test(sourceRef)
          )
            throw new Error('Source reference must be a stable provider identifier, not a URL');
          if (sourceType === 'gitlab_project' && !values['secret-output'])
            throw new Error('GitLab source registration requires --secret-output');
          if (sourceType === 'slack_channel' && values['secret-output'])
            throw new Error('Slack source registration does not use a webhook secret');
          const id = randomUUID();
          const webhookSecret =
            sourceType === 'gitlab_project' ? newGitLabSigningToken() : undefined;
          let encryptedWebhookSecret: ReturnType<typeof encryptSourceSecret> | undefined;
          if (webhookSecret) {
            const encryptionKey = parseSourceEncryptionKey(
              process.env.SOURCE_SECRET_ENCRYPTION_KEY ?? '',
            );
            encryptedWebhookSecret = encryptSourceSecret(
              parseGitLabSigningToken(webhookSecret),
              encryptionKey,
            );
            tokenPath = resolve(required(values, 'secret-output'));
            await assertPrivateDirectory(dirname(tokenPath));
            tokenFile = await open(tokenPath, 'wx', 0o600);
            const secretFileMode = (await tokenFile.stat()).mode & 0o777;
            if (secretFileMode !== 0o600) throw new Error('Secret file permissions are not 0600');
            await tokenFile.writeFile(`${webhookSecret}\n`);
            await tokenFile.sync();
            removeTokenFile = true;
          }
          if (sourceType === 'gitlab_project') {
            const existing = await client.query(
              `SELECT id,organization_id,project_id,source_ref,state,all_project_members_authorized
               FROM app.source_registry
               WHERE project_id=$1 AND source_type=$2 AND source_ref=$3 FOR UPDATE`,
              [projectId, sourceType, sourceRef],
            );
            const previous = existing.rows[0];
            if (previous?.state === 'registered') {
              await client.query(
                `UPDATE app.source_registry SET state='disabled',updated_at=clock_timestamp()
                 WHERE id=$1`,
                [previous.id],
              );
              await audit(client, {
                organizationId: String(previous.organization_id),
                projectId: String(previous.project_id),
                targetId: String(previous.id),
                operation: 'source.disable',
                details: { source_ref: previous.source_ref, reason: 'source_reregistered' },
              });
            }
          }
          const registered = await client.query(
            `INSERT INTO app.source_registry(
               id,organization_id,project_id,source_type,source_ref,
               webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag
             ) VALUES($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT(project_id,source_type,source_ref) DO UPDATE SET
               state='registered',webhook_secret_ciphertext=EXCLUDED.webhook_secret_ciphertext,
               webhook_secret_nonce=EXCLUDED.webhook_secret_nonce,
               webhook_secret_tag=EXCLUDED.webhook_secret_tag,
               all_project_members_authorized=false,
               updated_at=clock_timestamp()
             RETURNING id`,
            [
              id,
              organizationId,
              projectId,
              sourceType,
              sourceRef,
              encryptedWebhookSecret?.ciphertext ?? null,
              encryptedWebhookSecret?.nonce ?? null,
              encryptedWebhookSecret?.tag ?? null,
            ],
          );
          await audit(client, {
            organizationId,
            projectId,
            targetId: String(registered.rows[0]?.id ?? id),
            operation,
            details: { source_type: sourceType, source_ref: sourceRef, state: 'registered' },
          });
          output = `source_id=${String(registered.rows[0]?.id ?? id)}\nsource_state=registered${tokenPath ? `\nwebhook_secret_file=${tokenPath}` : ''}`;
          break;
        }
        case 'source.visibility.confirm': {
          rejectUnknown(values, ['source', 'all-members-authorized']);
          const sourceId = required(values, 'source');
          if (required(values, 'all-members-authorized') !== 'true')
            throw new Error(
              'Source visibility confirmation requires --all-members-authorized true',
            );
          const updated = await client.query(
            `UPDATE app.source_registry SET all_project_members_authorized=true,updated_at=clock_timestamp()
             WHERE id=$1 AND source_type='gitlab_project' AND state='registered'
             RETURNING organization_id,project_id,source_ref`,
            [sourceId],
          );
          const row = updated.rows[0];
          if (!row) throw new Error('Active GitLab source not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId: String(row.project_id),
            targetId: sourceId,
            operation,
            details: { source_ref: row.source_ref, all_project_members_authorized: true },
          });
          output = 'source_visibility=confirmed';
          break;
        }
        case 'source.gitlab_user.link':
        case 'source.gitlab_user.unlink': {
          rejectUnknown(values, ['source', 'subject', 'gitlab-user-id']);
          const sourceId = required(values, 'source');
          const subjectId = required(values, 'subject');
          const gitLabUserId = required(values, 'gitlab-user-id');
          if (
            !/^[1-9][0-9]{0,18}$/.test(gitLabUserId) ||
            !Number.isSafeInteger(Number(gitLabUserId))
          )
            throw new Error('GitLab user ID must be a positive safe integer');
          const source = await client.query(
            `SELECT s.organization_id,s.project_id,s.source_ref FROM app.source_registry s
             JOIN app.memberships m ON m.organization_id=s.organization_id
               AND m.project_id=s.project_id AND m.subject_id=$2
             WHERE s.id=$1 AND s.source_type='gitlab_project' AND s.state='registered' FOR UPDATE OF s`,
            [sourceId, subjectId],
          );
          const row = source.rows[0];
          if (!row) throw new Error('Active source and project membership not found');
          if (operation === 'source.gitlab_user.link') {
            await client.query(
              `INSERT INTO app.source_gitlab_subjects(
                 organization_id,project_id,source_id,subject_id,gitlab_user_id
               ) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
              [row.organization_id, row.project_id, sourceId, subjectId, gitLabUserId],
            );
          } else {
            const removed = await client.query(
              `DELETE FROM app.source_gitlab_subjects
               WHERE source_id=$1 AND subject_id=$2 AND gitlab_user_id=$3`,
              [sourceId, subjectId, gitLabUserId],
            );
            if (!removed.rowCount) throw new Error('GitLab identity mapping not found');
          }
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId: String(row.project_id),
            subjectId,
            targetId: sourceId,
            operation,
            details: { source_ref: row.source_ref, gitlab_user_id: Number(gitLabUserId) },
          });
          output = 'gitlab_identity_mapping=updated';
          break;
        }
        case 'worker.bind': {
          rejectUnknown(values, ['login-role', 'project']);
          const loginRole = required(values, 'login-role');
          const projectId = required(values, 'project');
          if (!/^[a-z_][a-z0-9_]{0,62}$/.test(loginRole))
            throw new Error('Invalid worker login role');
          const role = (
            await client.query(
              `SELECT r.rolcanlogin,r.rolsuper,r.rolbypassrls,
                pg_has_role(r.oid,'context_worker','MEMBER') AS member
               FROM pg_roles r WHERE r.rolname=$1::name`,
              [loginRole],
            )
          ).rows[0];
          if (!role?.rolcanlogin || role.rolsuper || role.rolbypassrls || !role.member)
            throw new Error('Worker login must be a non-privileged member of context_worker');
          const project = (
            await client.query('SELECT organization_id FROM app.projects WHERE id=$1', [projectId])
          ).rows[0];
          if (!project) throw new Error('Project not found');
          const binding = await client.query(
            `INSERT INTO app.worker_project_bindings(login_role,organization_id,project_id)
             VALUES($1,$2,$3)
             ON CONFLICT(login_role) DO UPDATE SET organization_id=EXCLUDED.organization_id,
               project_id=EXCLUDED.project_id,bound_at=clock_timestamp(),bound_by=session_user
             WHERE app.worker_project_bindings.project_id=EXCLUDED.project_id
             RETURNING project_id`,
            [loginRole, project.organization_id, projectId],
          );
          if (!binding.rowCount)
            throw new Error('Worker login is already bound to another project');
          await audit(client, {
            organizationId: String(project.organization_id),
            projectId,
            targetId: projectId,
            operation,
            details: { login_role: loginRole },
          });
          output = `worker_project=${projectId}`;
          break;
        }
        case 'worker.unbind': {
          rejectUnknown(values, ['login-role']);
          const loginRole = required(values, 'login-role');
          if (!/^[a-z_][a-z0-9_]{0,62}$/.test(loginRole))
            throw new Error('Invalid worker login role');
          const removed = await client.query(
            `DELETE FROM app.worker_project_bindings WHERE login_role=$1
             RETURNING organization_id,project_id`,
            [loginRole],
          );
          const binding = removed.rows[0];
          if (!binding) throw new Error('Worker login binding not found');
          await audit(client, {
            organizationId: String(binding.organization_id),
            projectId: String(binding.project_id),
            targetId: String(binding.project_id),
            operation,
            details: { login_role: loginRole },
          });
          output = 'worker_project=unbound';
          break;
        }
        case 'source.disable': {
          rejectUnknown(values, ['source']);
          const sourceId = required(values, 'source');
          const changed = await client.query(
            `UPDATE app.source_registry SET state='disabled',
               webhook_secret_ciphertext=NULL,webhook_secret_nonce=NULL,webhook_secret_tag=NULL,
               provider_credential_ciphertext=NULL,provider_credential_nonce=NULL,provider_credential_tag=NULL,
               updated_at=clock_timestamp()
             WHERE id=$1 AND state<>'disabled' RETURNING organization_id,project_id,source_type,source_ref`,
            [sourceId],
          );
          const row = changed.rows[0];
          if (!row) throw new Error('Active source not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId: String(row.project_id),
            targetId: sourceId,
            operation,
            details: {
              source_type: row.source_type,
              source_ref: row.source_ref,
              state: 'disabled',
            },
          });
          output = 'source_state=disabled';
          break;
        }
        case 'source.credential.set': {
          rejectUnknown(values, ['source', 'input', 'key-file']);
          const sourceId = required(values, 'source');
          const source = await client.query(
            `SELECT source_type,state FROM app.source_registry WHERE id=$1`,
            [sourceId],
          );
          if (source.rows[0]?.state !== 'registered') throw new Error('Active source not found');
          if (source.rows[0]?.source_type !== 'gitlab_project')
            throw new Error('Provider credentials are supported only for GitLab project sources');
          const inputPath = resolve(required(values, 'input'));
          const encryptionKeyPath = resolve(required(values, 'key-file'));
          const inputDirectory = await lstat(dirname(inputPath));
          const inputFile = await lstat(inputPath);
          if (
            inputDirectory.isSymbolicLink() ||
            inputFile.isSymbolicLink() ||
            !inputDirectory.isDirectory() ||
            !inputFile.isFile() ||
            (inputDirectory.mode & 0o077) !== 0 ||
            (inputFile.mode & 0o077) !== 0
          )
            throw new Error('Credential directory and file must be private (0700/0600)');
          const credentialFile = await open(inputPath, constants.O_RDONLY | constants.O_NOFOLLOW);
          let raw: Buffer;
          try {
            const openedFile = await credentialFile.stat();
            if (!openedFile.isFile() || (openedFile.mode & 0o077) !== 0)
              throw new Error('Credential input must be a private regular file');
            if (openedFile.size < 1 || openedFile.size > 8193)
              throw new Error('Credential file size is invalid');
            const bounded = Buffer.alloc(8194);
            const { bytesRead } = await credentialFile.read(bounded, 0, bounded.length, 0);
            if (bytesRead > 8193 || (await credentialFile.stat()).size > 8193)
              throw new Error('Credential file size is invalid');
            raw = bounded.subarray(0, bytesRead);
          } finally {
            await credentialFile.close();
          }
          const credential = raw.toString('utf8').replace(/\n$/, '');
          if (
            !Buffer.from(credential, 'utf8').equals(
              raw.subarray(0, raw.at(-1) === 10 ? -1 : undefined),
            ) ||
            Buffer.byteLength(credential) < 1 ||
            Buffer.byteLength(credential) > 8192 ||
            /[^\x21-\x7e]/.test(credential)
          )
            throw new Error('Credential file must contain one non-empty line');
          const keyDirectory = await lstat(dirname(encryptionKeyPath));
          const keyInfo = await lstat(encryptionKeyPath);
          if (
            keyDirectory.isSymbolicLink() ||
            keyInfo.isSymbolicLink() ||
            !keyDirectory.isDirectory() ||
            !keyInfo.isFile() ||
            (keyDirectory.mode & 0o077) !== 0 ||
            (keyInfo.mode & 0o077) !== 0
          )
            throw new Error('Encryption key directory and file must be private (0700/0600)');
          const keyFile = await open(encryptionKeyPath, constants.O_RDONLY | constants.O_NOFOLLOW);
          let keyValue: Buffer;
          try {
            const keyStat = await keyFile.stat();
            if (!keyStat.isFile() || (keyStat.mode & 0o077) !== 0 || keyStat.size > 128)
              throw new Error('Encryption key file permissions or size are invalid');
            const bounded = Buffer.alloc(129);
            const { bytesRead } = await keyFile.read(bounded, 0, bounded.length, 0);
            if (bytesRead > 128 || (await keyFile.stat()).size > 128)
              throw new Error('Encryption key file size is invalid');
            keyValue = bounded.subarray(0, bytesRead);
          } finally {
            await keyFile.close();
          }
          const encryptionKey = parseSourceEncryptionKey(keyValue.toString('ascii').trimEnd());
          const encrypted = encryptSourceSecret(Buffer.from(credential, 'utf8'), encryptionKey);
          const updated = await client.query(
            `UPDATE app.source_registry SET provider_credential_ciphertext=$2,
              provider_credential_nonce=$3,provider_credential_tag=$4,updated_at=clock_timestamp()
             WHERE id=$1 AND state='registered' AND source_type='gitlab_project'
             RETURNING organization_id,project_id,source_type,source_ref`,
            [sourceId, encrypted.ciphertext, encrypted.nonce, encrypted.tag],
          );
          const row = updated.rows[0];
          if (!row) throw new Error('Active source not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId: String(row.project_id),
            targetId: sourceId,
            operation,
            details: { source_type: row.source_type, source_ref: row.source_ref },
          });
          output = 'source_credential=encrypted';
          break;
        }
        case 'source.credential.clear': {
          rejectUnknown(values, ['source']);
          const sourceId = required(values, 'source');
          const updated = await client.query(
            `UPDATE app.source_registry SET provider_credential_ciphertext=NULL,
              provider_credential_nonce=NULL,provider_credential_tag=NULL,updated_at=clock_timestamp()
             WHERE id=$1 AND provider_credential_ciphertext IS NOT NULL
             RETURNING organization_id,project_id,source_type,source_ref`,
            [sourceId],
          );
          const row = updated.rows[0];
          if (!row) throw new Error('Source credential not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId: String(row.project_id),
            targetId: sourceId,
            operation,
            details: { source_type: row.source_type, source_ref: row.source_ref },
          });
          output = 'source_credential=cleared';
          break;
        }
        case 'session.create': {
          rejectUnknown(values, [
            'organization',
            'project',
            'subject',
            'scopes',
            'ttl',
            'output',
            'source-publisher',
            'replace-session',
            'trusted-local-only',
          ]);
          const organizationId = required(values, 'organization');
          const projectId = required(values, 'project');
          const subjectId = required(values, 'subject');
          const requestedScopes = required(values, 'scopes').split(',').filter(Boolean);
          const ttl = Number(required(values, 'ttl'));
          const sourcePublisher = values['source-publisher'] === 'true';
          const trustedLocalOnly = values['trusted-local-only'] === 'true';
          if (
            values['source-publisher'] !== undefined &&
            !['true', 'false'].includes(values['source-publisher'])
          )
            throw new Error('source-publisher must be true or false');
          if (
            values['trusted-local-only'] !== undefined &&
            !['true', 'false'].includes(values['trusted-local-only'])
          )
            throw new Error('trusted-local-only must be true or false');
          tokenPath = resolve(required(values, 'output'));
          if (
            requestedScopes.length === 0 ||
            requestedScopes.some(
              (scope) => !scopeValues.includes(scope as (typeof scopeValues)[number]),
            ) ||
            new Set(requestedScopes).size !== requestedScopes.length ||
            !requestedScopes.includes('context:read') ||
            !validSessionLifetime(ttl, sourcePublisher)
          )
            throw new Error('Invalid session scopes or lifetime');
          if (sourcePublisher && !requestedScopes.includes('context:publish'))
            throw new Error('Source publisher sessions require context:publish');
          if (requestedScopes.includes('context:read_restricted') !== trustedLocalOnly)
            throw new Error(
              'context:read_restricted requires --trusted-local-only true, and that flag requires the scope',
            );
          if (sourcePublisher && requestedScopes.includes('context:explore'))
            throw new Error('Source publisher sessions cannot explore other projects');
          if (sourcePublisher && trustedLocalOnly)
            throw new Error('Source publisher sessions cannot read restricted context');
          const replacedSessionId = values['replace-session'];
          let oldSession:
            | { scopes: string[]; source_publisher: boolean; oidc_identity_hash: string | null }
            | undefined;
          if (replacedSessionId) {
            const existing = await client.query(
              `SELECT scopes,source_publisher,oidc_identity_hash FROM app.sessions
               WHERE id=$1 AND organization_id=$2 AND project_id=$3 AND subject_id=$4
                 AND revoked_at IS NULL AND expires_at>clock_timestamp()
               FOR UPDATE`,
              [replacedSessionId, organizationId, projectId, subjectId],
            );
            oldSession = existing.rows[0] as typeof oldSession;
            if (
              !oldSession ||
              oldSession.oidc_identity_hash !== null ||
              (sourcePublisher && !oldSession.source_publisher) ||
              requestedScopes.some((scope) => !oldSession!.scopes.includes(scope))
            )
              throw new Error(
                'Replacement must retain the same project and subject without broader access',
              );
          }
          const membership = await client.query(
            `SELECT m.role FROM app.memberships m JOIN app.subjects u
             ON u.id=m.subject_id AND u.organization_id=m.organization_id
             WHERE m.organization_id=$1 AND m.project_id=$2 AND m.subject_id=$3 AND NOT u.disabled`,
            [organizationId, projectId, subjectId],
          );
          const role = membership.rows[0]?.role;
          if (!role) throw new Error('Active project membership required');
          if (requestedScopes.includes('context:review') && role !== 'maintainer')
            throw new Error('Review scope requires a maintainer');
          if (
            (requestedScopes.includes('context:publish') ||
              requestedScopes.includes('work:write')) &&
            !['contributor', 'maintainer'].includes(String(role))
          )
            throw new Error('Write scopes require contributor or maintainer role');
          const token = newToken();
          const sessionId = randomUUID();
          const expiresAt = new Date(Date.now() + ttl * 1000);
          await client.query(
            `INSERT INTO app.sessions(id,organization_id,project_id,subject_id,token_hash,scopes,expires_at,source_publisher)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              sessionId,
              organizationId,
              projectId,
              subjectId,
              tokenDigest(token),
              requestedScopes,
              expiresAt,
              sourcePublisher,
            ],
          );
          await audit(client, {
            organizationId,
            projectId,
            subjectId,
            targetId: sessionId,
            operation,
            details: {
              scopes: requestedScopes,
              expires_at: expiresAt.toISOString(),
              source_publisher: sourcePublisher,
            },
          });
          if (replacedSessionId) {
            const replaced = await client.query(
              `UPDATE app.sessions SET revoked_at=clock_timestamp()
               WHERE id=$1 AND organization_id=$2 AND project_id=$3 AND subject_id=$4
                 AND revoked_at IS NULL AND expires_at>clock_timestamp()
               RETURNING id`,
              [replacedSessionId, organizationId, projectId, subjectId],
            );
            if (!replaced.rowCount) throw new Error('Replacement session is no longer active');
            await audit(client, {
              organizationId,
              projectId,
              subjectId,
              targetId: replacedSessionId,
              operation: 'session.revoke',
              details: { revoked: true, replaced_by: sessionId },
            });
          }
          await assertPrivateDirectory(dirname(tokenPath));
          tokenFile = await open(tokenPath, 'wx', 0o600);
          removeTokenFile = true;
          const mode = (await tokenFile.stat()).mode & 0o777;
          if (mode !== 0o600) throw new Error('Credential file permissions are not 0600');
          await tokenFile.writeFile(
            JSON.stringify(
              {
                token,
                session_id: sessionId,
                organization_id: organizationId,
                project_id: projectId,
                subject_id: subjectId,
                scopes: requestedScopes,
                source_publisher: sourcePublisher,
                expires_at: expiresAt.toISOString(),
                ...(replacedSessionId ? { replaced_session_id: replacedSessionId } : {}),
              },
              null,
              2,
            ) + '\n',
          );
          await tokenFile.sync();
          output = `session_id=${sessionId}${replacedSessionId ? `\nreplaced_session_id=${replacedSessionId}` : ''}\ncredential_file=${tokenPath}\nexpires_at=${expiresAt.toISOString()}`;
          break;
        }
        case 'session.list': {
          rejectUnknown(values, ['project', 'include-revoked']);
          const projectId = required(values, 'project');
          const includeRevoked = values['include-revoked'] ?? 'false';
          if (!['true', 'false'].includes(includeRevoked))
            throw new Error('include-revoked must be true or false');
          const sessions = await client.query(
            `SELECT s.id,s.subject_id,s.scopes,s.source_publisher,s.created_at,s.expires_at,s.revoked_at,
                    u.disabled AS subject_disabled,m.role AS membership_role
             FROM app.sessions s
             JOIN app.subjects u ON u.organization_id=s.organization_id AND u.id=s.subject_id
             LEFT JOIN app.memberships m ON m.organization_id=s.organization_id
               AND m.project_id=s.project_id AND m.subject_id=s.subject_id
             WHERE s.project_id=$1 AND ($2::boolean OR s.revoked_at IS NULL)
             ORDER BY s.created_at DESC,s.id DESC LIMIT 200`,
            [projectId, includeRevoked === 'true'],
          );
          output = JSON.stringify(
            sessions.rows.map((row) => ({
              session_id: row.id,
              subject_id: row.subject_id,
              scopes: row.scopes,
              source_publisher: row.source_publisher,
              created_at: row.created_at,
              expires_at: row.expires_at,
              revoked_at: row.revoked_at,
              membership_role: row.membership_role,
              status:
                row.revoked_at !== null
                  ? 'revoked'
                  : new Date(String(row.expires_at)).getTime() <= Date.now()
                    ? 'expired'
                    : row.subject_disabled === true || row.membership_role === null
                      ? 'inactive'
                      : 'active',
            })),
            null,
            2,
          );
          break;
        }
        case 'session.revoke': {
          rejectUnknown(values, ['session']);
          const sessionId = required(values, 'session');
          const revoked = await client.query(
            `UPDATE app.sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL
             RETURNING organization_id,project_id,subject_id`,
            [sessionId],
          );
          const row = revoked.rows[0];
          if (!row) throw new Error('Active session not found');
          await audit(client, {
            organizationId: String(row.organization_id),
            projectId: String(row.project_id),
            subjectId: String(row.subject_id),
            targetId: sessionId,
            operation,
            details: { revoked: true },
          });
          output = 'session=revoked';
          break;
        }
      }
      await client.query('COMMIT');
      if (operation === 'session.create' || operation === 'source.register')
        removeTokenFile = false;
      process.stdout.write(`${output!}\n`);
    } catch (error) {
      await client.query('ROLLBACK');
      if (removeTokenFile && tokenPath) await rm(tokenPath, { force: true });
      throw error;
    } finally {
      await tokenFile?.close();
      client.release();
    }
  } finally {
    await pool.end();
  }
}

runAdmin().catch(() => {
  process.stderr.write(
    'Operator action failed. Check arguments, permissions, and the operator database.\n',
  );
  process.exitCode = 1;
});
