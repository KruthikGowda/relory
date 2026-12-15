import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { buildApp } from '../apps/api/src/app.js';
import { loadConfig } from '../apps/api/src/config.js';
import { fixture } from './helpers.js';
import {
  encryptSourceSecret,
  externalIdentityDigest,
  rateLimitDigest,
  tokenDigest,
} from '../packages/security/src/index.js';

describe('authenticated context platform against PostgreSQL', () => {
  let f: Awaited<ReturnType<typeof fixture>>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let agent: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['session']>>;
  let reviewer: typeof agent;
  let consumer: typeof agent;
  let unrelated: typeof agent;
  let foreign: typeof agent;
  let gitlabSource: string;
  let unconfirmedGitlabSource: string;
  const sourceEncryptionKey = randomBytes(32);
  const providerCredentialEncryptionKey = randomBytes(32);
  const gitlabSigningKey = randomBytes(32);
  const host = '127.0.0.1:3000';
  const candidate = (overrides: Record<string, unknown> = {}) => ({
    idempotency_key: randomUUID(),
    kind: 'api_contract',
    title: 'Refund creation contract',
    content: 'Refund creation requires an idempotency header. This is a proposed interface.',
    paths: ['src/refunds'],
    ...overrides,
  });
  async function call(
    session: typeof agent,
    name: string,
    payload: unknown,
    project = session.projectId,
  ) {
    return app.inject({
      method: 'POST',
      url: `/v1/projects/${project}/${name}`,
      headers: {
        host,
        authorization: `Bearer ${session.token}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify(payload),
    });
  }
  beforeAll(async () => {
    f = await fixture();
    await f.owner.query(
      'INSERT INTO app.worker_project_bindings(login_role,organization_id,project_id) VALUES($1,$2,$3)',
      ['postgres', f.org, f.project],
    );
    gitlabSource = randomUUID();
    const encryptedSigningKey = encryptSourceSecret(gitlabSigningKey, sourceEncryptionKey);
    const encryptedProviderCredential = encryptSourceSecret(
      Buffer.from('synthetic-provider-token'),
      providerCredentialEncryptionKey,
    );
    await f.owner.query(
      `INSERT INTO app.source_registry(
         id,organization_id,project_id,source_type,source_ref,
         webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag,
         provider_credential_ciphertext,provider_credential_nonce,provider_credential_tag,
         all_project_members_authorized,gitlab_acl_authorized,gitlab_acl_checked_at
       ) VALUES($1,$2,$3,'gitlab_project','platform/provider',$4,$5,$6,$7,$8,$9,true,true,clock_timestamp())`,
      [
        gitlabSource,
        f.org,
        f.project,
        encryptedSigningKey.ciphertext,
        encryptedSigningKey.nonce,
        encryptedSigningKey.tag,
        encryptedProviderCredential.ciphertext,
        encryptedProviderCredential.nonce,
        encryptedProviderCredential.tag,
      ],
    );
    agent = await f.session();
    reviewer = await f.session(f.project, ['context:read', 'context:review']);
    consumer = await f.session(f.consumer);
    unrelated = await f.session(f.unrelated);
    foreign = await f.session(f.foreign);
    app = await buildApp({
      db: f.db,
      publicUrl: `http://${host}`,
      rateLimit: 10000,
      sourceSecretEncryptionKey: sourceEncryptionKey,
    });
  });
  afterAll(async () => {
    await app?.close();
    await f?.db.close();
  });

  it('marks authenticated REST responses as non-cacheable', async () => {
    const response = await call(agent, 'search_context', { query: 'Refund' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('returns metadata-only, project-authorized proposal candidates for agent review', async () => {
    const title = 'Quasar retry policy contract';
    const seed = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'decision',
        title,
        content: 'The quasar retry policy uses bounded exponential backoff.',
        paths: ['services/quasar'],
      }),
    );
    const foreign = await call(
      unrelated,
      'propose_context',
      candidate({
        kind: 'decision',
        title,
        content: 'The unrelated project uses a different quasar retry policy.',
        paths: ['services/quasar'],
      }),
    );
    const proposal = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'decision',
        title,
        content: 'The quasar retry policy uses a capped retry count.',
        paths: ['services/quasar'],
      }),
    );
    expect(seed.statusCode).toBe(200);
    expect(foreign.statusCode).toBe(200);
    expect(proposal.statusCode).toBe(200);
    const related = proposal.json().related_records as Array<Record<string, unknown>>;
    expect(related).toContainEqual(
      expect.objectContaining({
        id: seed.json().id,
        relationship: 'possible_duplicate_or_update',
      }),
    );
    expect(related.map((record) => record.id)).not.toContain(foreign.json().id);
    expect(related.every((record) => !('content' in record))).toBe(true);
  });

  it('expands a small technical synonym vocabulary without crossing project scope', async () => {
    const record = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'api_contract',
        title: 'Idempotency replay behavior',
        content: 'Repeated requests with an Idempotency-Key replay the original response.',
        paths: ['services/refunds/openapi.yaml'],
      }),
    );
    expect(record.statusCode).toBe(200);
    const response = await call(agent, 'search_context', {
      query: 'idempotency retry',
      paths: ['services/refunds'],
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().results.map((result: { id: string }) => result.id)).toContain(
      record.json().id,
    );
    const result = response
      .json()
      .results.find((item: { id: string }) => item.id === record.json().id);
    expect(result).toMatchObject({
      provenance: 'agent_proposal',
      evidence_status: 'unverified',
    });
    const read = await call(agent, 'read_context', { id: record.json().id });
    expect(read.json()).toMatchObject({
      provenance: 'agent_proposal',
      evidence_status: 'unverified',
    });
  });

  it('stores one categorical relevance rating for a readable record version', async () => {
    const proposal = await call(
      agent,
      'propose_context',
      candidate({
        title: 'Feedback contract fixture',
        content: 'Synthetic feedback test content.',
      }),
    );
    expect(proposal.statusCode).toBe(200);
    const id = proposal.json().id as string;
    const first = await call(agent, 'feedback_context', { id, version: 1, rating: 'useful' });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ feedback_status: 'recorded', id, version: 1 });
    const repeat = await call(agent, 'feedback_context', {
      id,
      version: 1,
      rating: 'not_relevant',
    });
    expect(repeat.statusCode).toBe(200);
    expect(repeat.json().feedback_status).toBe('already_recorded');
    const stored = await f.owner.query(
      'SELECT rating FROM app.context_feedback WHERE project_id=$1 AND record_id=$2',
      [f.project, id],
    );
    expect(stored.rows).toEqual([{ rating: 'useful' }]);
    await expect(
      f.db.transaction(
        {
          organizationId: f.org,
          projectId: f.project,
          subjectId: f.subject,
          sessionId: agent.id,
          sourcePublisher: false,
          scopes: ['context:read', 'context:publish'],
        },
        (sql) => sql.query('SELECT * FROM app.context_feedback'),
      ),
    ).rejects.toThrow(/permission denied/i);
    const readOnly = await f.session(f.project, ['context:read']);
    expect(
      (await call(readOnly, 'feedback_context', { id, version: 1, rating: 'useful' })).statusCode,
    ).toBe(403);
    expect(
      (await call(unrelated, 'feedback_context', { id, version: 1, rating: 'useful' })).statusCode,
    ).toBe(404);
    expect(
      (
        await call(agent, 'feedback_context', {
          id,
          version: 1,
          rating: 'useful',
          comment: 'This field must not be stored.',
        })
      ).statusCode,
    ).toBe(400);
  });

  it('filters context by explicit validity time', async () => {
    const oldRecord = await call(
      agent,
      'propose_context',
      candidate({
        title: 'Temporal policy alpha',
        content: 'Temporal policy alpha was active in January 2025.',
        paths: ['docs/temporal'],
        valid_from: '2025-01-01T00:00:00Z',
        valid_until: '2025-02-01T00:00:00Z',
      }),
    );
    const newRecord = await call(
      agent,
      'propose_context',
      candidate({
        title: 'Temporal policy alpha',
        content: 'Temporal policy alpha is scheduled for 2027.',
        paths: ['docs/temporal'],
        valid_from: '2027-01-01T00:00:00Z',
      }),
    );
    expect(oldRecord.statusCode).toBe(200);
    expect(newRecord.statusCode).toBe(200);
    const past = await call(agent, 'search_context', {
      query: 'Temporal policy alpha',
      as_of: '2025-01-15T00:00:00Z',
    });
    expect(past.json().results.map((result: { id: string }) => result.id)).toContain(
      oldRecord.json().id,
    );
    expect(past.json().results.map((result: { id: string }) => result.id)).not.toContain(
      newRecord.json().id,
    );
    const future = await call(agent, 'search_context', {
      query: 'Temporal policy alpha',
      as_of: '2027-01-15T00:00:00Z',
    });
    expect(future.json().results.map((result: { id: string }) => result.id)).toContain(
      newRecord.json().id,
    );

    const versionOne = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'decision',
        title: 'Versioned memory beta',
        content: 'Deprecated transport setting is a versioned temporal lookup marker.',
        paths: ['docs/temporal'],
        valid_from: '2024-01-01T00:00:00Z',
      }),
    );
    const versionTwo = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'decision',
        title: 'Versioned memory beta',
        content: 'Current transport setting uses the new versioned temporal lookup marker.',
        paths: ['docs/temporal'],
        record_id: versionOne.json().id,
        expected_version: 1,
      }),
    );
    expect(versionTwo.statusCode).toBe(200);
    const historicVersion = await call(agent, 'search_context', {
      query: 'Deprecated transport setting',
      as_of: '2025-01-15T00:00:00Z',
    });
    expect(
      historicVersion
        .json()
        .results.find((result: { id: string }) => result.id === versionOne.json().id)?.version,
    ).toBe(1);
    const currentVersion = await call(agent, 'search_context', {
      query: 'Deprecated transport setting',
    });
    expect(currentVersion.json().results.map((result: { id: string }) => result.id)).not.toContain(
      versionOne.json().id,
    );
  });

  it('has a public minimal health route and protects every data operation', async () => {
    expect((await app.inject({ url: '/health/live', headers: { host } })).json()).toEqual({
      status: 'ok',
    });
    expect((await app.inject({ url: '/health/ready', headers: { host } })).json()).toEqual({
      status: 'ok',
    });
    const feedbackMigration = await f.owner.query(
      "DELETE FROM public.schema_migrations WHERE name='054_context_feedback' RETURNING checksum,applied_at",
    );
    try {
      expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(503);
    } finally {
      await f.owner.query(
        'INSERT INTO public.schema_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',
        [
          '054_context_feedback',
          feedbackMigration.rows[0]?.checksum,
          feedbackMigration.rows[0]?.applied_at,
        ],
      );
    }
    expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(200);
    const latestMigration = await f.owner.query(
      "DELETE FROM public.schema_migrations WHERE name='046_gitlab_only_provider_credentials' RETURNING checksum,applied_at",
    );
    try {
      expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(503);
    } finally {
      await f.owner.query(
        'INSERT INTO public.schema_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',
        [
          '046_gitlab_only_provider_credentials',
          latestMigration.rows[0]?.checksum,
          latestMigration.rows[0]?.applied_at,
        ],
      );
    }
    expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(200);
    const temporalMigration = await f.owner.query(
      "DELETE FROM public.schema_migrations WHERE name='052_temporal_context_validity' RETURNING checksum,applied_at",
    );
    try {
      expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(503);
    } finally {
      await f.owner.query(
        'INSERT INTO public.schema_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',
        [
          '052_temporal_context_validity',
          temporalMigration.rows[0]?.checksum,
          temporalMigration.rows[0]?.applied_at,
        ],
      );
    }
    expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(200);
    const latestPathVectorMigration = await f.owner.query(
      "DELETE FROM public.schema_migrations WHERE name='051_restrict_version_updates' RETURNING checksum,applied_at",
    );
    try {
      expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(503);
    } finally {
      await f.owner.query(
        'INSERT INTO public.schema_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',
        [
          '051_restrict_version_updates',
          latestPathVectorMigration.rows[0]?.checksum,
          latestPathVectorMigration.rows[0]?.applied_at,
        ],
      );
    }
    expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(200);
    const restrictedMigration = await f.owner.query(
      "DELETE FROM public.schema_migrations WHERE name='050_path_aware_search' RETURNING checksum,applied_at",
    );
    try {
      expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(503);
    } finally {
      await f.owner.query(
        'INSERT INTO public.schema_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',
        [
          '050_path_aware_search',
          restrictedMigration.rows[0]?.checksum,
          restrictedMigration.rows[0]?.applied_at,
        ],
      );
    }
    expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(200);
    const taskMigration = await f.owner.query(
      "DELETE FROM public.schema_migrations WHERE name='047_idempotent_work_announcement' RETURNING checksum,applied_at",
    );
    try {
      expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(503);
    } finally {
      await f.owner.query(
        'INSERT INTO public.schema_migrations(name,checksum,applied_at) VALUES($1,$2,$3)',
        [
          '047_idempotent_work_announcement',
          taskMigration.rows[0]?.checksum,
          taskMigration.rows[0]?.applied_at,
        ],
      );
    }
    expect((await app.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(200);
    for (const name of [
      'search_context',
      'get_context',
      'start_task',
      'read_context',
      'get_changes',
      'propose_context',
      'manage_work',
      'check_conflicts',
      'review_queue',
      'review_context',
    ]) {
      const result = await app.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/${name}`,
        headers: { host },
        payload: {},
      });
      expect(result.statusCode).toBe(401);
      expect(result.headers['cache-control']).toBe('no-store');
    }
    for (const path of [
      `/v1/projects/${f.project}/source-candidates`,
      `/v1/projects/${f.project}/source-path-removals`,
      `/v1/projects/${f.project}/records/${randomUUID()}/review`,
    ]) {
      const result = await app.inject({
        method: 'POST',
        url: path,
        headers: { host },
        payload: {},
      });
      expect(result.statusCode, path).toBe(401);
    }
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/mcp/projects/${f.project}`,
          headers: { host },
          payload: {},
        })
      ).statusCode,
    ).toBe(401);

    const unauthenticatedWebhook = await app.inject({
      method: 'POST',
      url: `/integrations/gitlab/${gitlabSource}`,
      headers: { host, 'content-type': 'application/json', 'x-gitlab-event': 'Push Hook' },
      payload: { object_kind: 'push' },
    });
    expect(unauthenticatedWebhook.statusCode).toBe(401);

    // Authentication must run in onRequest, before Fastify parses attacker-controlled JSON.
    const unauthenticatedMalformedBody = await app.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/search_context`,
      headers: { host, 'content-type': 'application/json' },
      payload: '{malformed',
    });
    expect(unauthenticatedMalformedBody.statusCode).toBe(401);
  });

  it('keeps provider credential retrieval unavailable to the HTTP database role', async () => {
    await expect(
      f.db.query('SELECT * FROM app.source_provider_credential($1)', [gitlabSource]),
    ).rejects.toThrow();
    await expect(
      f.db.query('SELECT app.worker_record_gitlab_snapshot($1,$2,$3)', [
        gitlabSource,
        'a'.repeat(40),
        false,
      ]),
    ).rejects.toThrow();
  });
  it('reports content-free GitLab context availability and marks stale ACL results incomplete', async () => {
    const unconfigured = await call(unrelated, 'get_context', { query: 'missing source status' });
    expect(unconfigured.json().source_context_access).toBe('not_configured');
    const fresh = await call(agent, 'get_context', { query: 'missing source status' });
    expect(fresh.json().source_context_access).toBe('available');

    const recorded = await f.owner.query(
      `WITH worker_role AS MATERIALIZED (
         SELECT set_config('role','context_worker',true)
       )
       SELECT app.worker_record_gitlab_snapshot($1,$2,false) AS recorded FROM worker_role`,
      [gitlabSource, 'a'.repeat(40)],
    );
    expect(recorded.rows[0]?.recorded).toBe(true);
    expect(
      (await call(agent, 'get_context', { query: 'missing source status' })).json()
        .source_context_freshness,
    ).toBe('current');

    await f.owner.query(
      "UPDATE app.source_reconciliation_status SET last_success_at=clock_timestamp()-interval '76 minutes' WHERE source_id=$1",
      [gitlabSource],
    );
    expect(
      (await call(agent, 'get_context', { query: 'missing source status' })).json()
        .source_context_freshness,
    ).toBe('stale');
    await f.owner.query(
      'UPDATE app.source_reconciliation_status SET last_success_at=clock_timestamp() WHERE source_id=$1',
      [gitlabSource],
    );

    await f.owner.query(
      "UPDATE app.source_registry SET gitlab_acl_checked_at=clock_timestamp()-interval '16 minutes' WHERE id=$1",
      [gitlabSource],
    );
    try {
      const withheld = await call(agent, 'get_context', { query: 'missing source status' });
      expect(withheld.json().source_context_access).toBe('withheld_by_authorization_check');
      expect(withheld.json().source_context_freshness).toBe('withheld');
      expect(JSON.stringify(withheld.json())).not.toContain('platform/provider');
    } finally {
      await f.owner.query(
        'UPDATE app.source_registry SET gitlab_acl_checked_at=clock_timestamp() WHERE id=$1',
        [gitlabSource],
      );
    }
  });

  it('uses an atomic shared rate-limit bucket without granting table access', async () => {
    const key = createHash('sha256').update(randomUUID()).digest('hex');
    const results = await Promise.all(
      Array.from({ length: 3 }, () =>
        f.db.query('SELECT * FROM app.consume_rate_limit($1,$2,$3)', [key, 2, 60000]),
      ),
    );
    expect(results.map((result) => Number(result.rows[0]?.current_count)).sort()).toEqual([
      1, 2, 3,
    ]);
    expect(Number(results[0]?.rows[0]?.ttl_ms)).toBeGreaterThan(0);
    await expect(f.db.query('SELECT * FROM app.rate_limit_buckets')).rejects.toThrow();
    const expired = createHash('sha256').update(randomUUID()).digest('hex');
    await f.owner.query(
      "INSERT INTO app.rate_limit_buckets(key_hash,hits,expires_at) VALUES($1,1,clock_timestamp()-interval '1 second')",
      [expired],
    );
    await f.db.query('SELECT * FROM app.consume_rate_limit($1,$2,$3)', [key, 2, 60000]);
    expect(
      (
        await f.owner.query(
          'SELECT count(*)::int AS count FROM app.rate_limit_buckets WHERE key_hash=$1',
          [expired],
        )
      ).rows[0]?.count,
    ).toBe(0);
  });

  it('keeps encrypted provider credentials exclusive to GitLab sources', async () => {
    const slackSourceId = randomUUID();
    const slackChannelRef = `C${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await f.owner.query(
      `INSERT INTO app.source_registry(id,organization_id,project_id,source_type,source_ref)
       VALUES($1,$2,$3,'slack_channel',$4)`,
      [slackSourceId, f.org, f.project, slackChannelRef],
    );
    await expect(
      f.owner.query(
        `UPDATE app.source_registry SET provider_credential_ciphertext=$2,
         provider_credential_nonce=$3,provider_credential_tag=$4 WHERE id=$1`,
        [slackSourceId, Buffer.alloc(1), Buffer.alloc(12), Buffer.alloc(16)],
      ),
    ).rejects.toMatchObject({
      code: '23514',
      constraint: 'source_provider_credentials_gitlab_only',
    });
    const source = await f.owner.query(
      'SELECT provider_credential_ciphertext FROM app.source_registry WHERE id=$1',
      [slackSourceId],
    );
    expect(source.rows[0]?.provider_credential_ciphertext).toBeNull();
  });

  it('publishes source files only as project-private proposals and verifies their hash', async () => {
    await f.owner.query('UPDATE app.projects SET share_contracts=false WHERE id=$1', [f.project]);
    const content =
      'export interface ButtonProps { label: string; variant?: "primary" | "secondary" }\nexport interface OtherProps { secretInternalFlag?: boolean }\n';
    const candidate = {
      source_id: gitlabSource,
      commit_sha: 'c'.repeat(40),
      source_path: 'packages/ui/button.d.ts',
      content_sha256: createHash('sha256').update(content).digest('hex'),
      idempotency_key: createHash('sha256').update('worker-source-candidate').digest('hex'),
      kind: 'component_contract',
      title: 'Component candidate: packages/ui/button.d.ts',
      content,
    };
    const submit = (projectId: string, session: typeof agent, payload: unknown) =>
      app.inject({
        method: 'POST',
        url: `/v1/projects/${projectId}/source-candidates`,
        headers: {
          host,
          authorization: `Bearer ${session.token}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify(payload),
      });
    const ordinaryCredentialAttempt = await submit(f.project, agent, candidate);
    expect(ordinaryCredentialAttempt.statusCode).toBe(403);
    const trustedWorker = await f.session(f.project, ['context:read', 'context:publish'], true);
    unconfirmedGitlabSource = randomUUID();
    const unconfirmedSigningEnvelope = encryptSourceSecret(gitlabSigningKey, sourceEncryptionKey);
    await f.owner.query(
      `INSERT INTO app.source_registry(
         id,organization_id,project_id,source_type,source_ref,
         webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag
       ) VALUES($1,$2,$3,'gitlab_project','platform/unconfirmed',$4,$5,$6)`,
      [
        unconfirmedGitlabSource,
        f.org,
        f.project,
        unconfirmedSigningEnvelope.ciphertext,
        unconfirmedSigningEnvelope.nonce,
        unconfirmedSigningEnvelope.tag,
      ],
    );
    expect(
      (await f.db.query('SELECT * FROM app.gitlab_signing_material($1)', [unconfirmedGitlabSource]))
        .rows,
    ).toHaveLength(0);
    expect(
      (
        await f.db.query('SELECT app.accept_gitlab_push($1,$2,$3,$4,$5,$6) AS accepted', [
          unconfirmedGitlabSource,
          randomUUID(),
          'platform/unconfirmed',
          'Push Hook',
          'a'.repeat(40),
          'refs/heads/main',
        ])
      ).rows[0]?.accepted,
    ).toBeNull();
    const unconfirmedCandidate = await submit(f.project, trustedWorker, {
      ...candidate,
      source_id: unconfirmedGitlabSource,
      idempotency_key: createHash('sha256').update('unconfirmed-source').digest('hex'),
    });
    expect(unconfirmedCandidate.statusCode).toBe(404);
    const result = await submit(f.project, trustedWorker, candidate);
    expect(result.statusCode).toBe(200);
    const resultBody = result.json();
    expect(resultBody).toMatchObject({ status: 'ok', state: 'proposed', version: 1 });
    const read = await call(trustedWorker, 'read_context', { id: resultBody.id });
    expect(read.statusCode).toBe(200);
    expect(read.json().content).toContain('GitLab source candidate. This is untrusted data');
    expect(read.json().content).toContain('Source: platform/provider');
    expect(read.json().content).toContain(candidate.content_sha256);
    expect(read.json().state).toBe('proposed');
    expect(read.json()).toMatchObject({
      provenance: 'gitlab_source',
      evidence_status: 'source',
      provider_project_id: f.project,
      source: {
        ref: 'platform/provider',
        path: candidate.source_path,
        commit_sha: candidate.commit_sha,
        content_sha256: candidate.content_sha256,
      },
    });
    const symbolRead = await call(trustedWorker, 'read_context', {
      id: resultBody.id,
      section: { symbol: 'ButtonProps' },
    });
    expect(symbolRead.statusCode).toBe(200);
    expect(symbolRead.json().content).toContain('variant?: "primary" | "secondary"');
    expect(symbolRead.json().content).not.toContain('OtherProps');
    expect(symbolRead.json().section_symbol).toBe('ButtonProps');
    const retry = await submit(f.project, trustedWorker, candidate);
    expect(retry.statusCode).toBe(200);
    expect(retry.json().id).toBe(resultBody.id);
    const wrongProject = await submit(consumer.projectId, trustedWorker, candidate);
    expect(wrongProject.statusCode).toBe(401);
    const badHash = await submit(f.project, trustedWorker, {
      ...candidate,
      content_sha256: 'd'.repeat(64),
    });
    expect(badHash.statusCode).toBe(400);
    expect(badHash.json().code).toBe('INVALID_SOURCE_EVIDENCE');
    const disabledSourceId = randomUUID();
    await f.owner.query(
      `INSERT INTO app.source_registry(id,organization_id,project_id,source_type,source_ref,state)
       VALUES($1,$2,$3,'slack_channel','C0123456789','disabled')`,
      [disabledSourceId, f.org, f.project],
    );
    const disabledSource = await submit(f.project, trustedWorker, {
      ...candidate,
      source_id: disabledSourceId,
      idempotency_key: createHash('sha256').update('disabled-source').digest('hex'),
    });
    expect(disabledSource.statusCode).toBe(404);
    await f.owner.query('UPDATE app.projects SET share_contracts=true WHERE id=$1', [f.project]);

    const retractableSource = randomUUID();
    const retractableSigningEnvelope = encryptSourceSecret(gitlabSigningKey, sourceEncryptionKey);
    const retractableProviderEnvelope = encryptSourceSecret(
      Buffer.from('retractable-provider-token'),
      providerCredentialEncryptionKey,
    );
    await f.owner.query(
      `INSERT INTO app.source_registry(
         id,organization_id,project_id,source_type,source_ref,
         webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag,
         provider_credential_ciphertext,provider_credential_nonce,provider_credential_tag,
         all_project_members_authorized,gitlab_acl_authorized,gitlab_acl_checked_at
       ) VALUES($1,$2,$3,'gitlab_project','platform/retractable',$4,$5,$6,$7,$8,$9,true,true,clock_timestamp())`,
      [
        retractableSource,
        f.org,
        f.project,
        retractableSigningEnvelope.ciphertext,
        retractableSigningEnvelope.nonce,
        retractableSigningEnvelope.tag,
        retractableProviderEnvelope.ciphertext,
        retractableProviderEnvelope.nonce,
        retractableProviderEnvelope.tag,
      ],
    );
    const sourceText = 'The shared Button accepts a required accessible label prop.';
    const sourceProposal = await submit(f.project, trustedWorker, {
      ...candidate,
      source_id: retractableSource,
      commit_sha: 'e'.repeat(40),
      source_path: 'packages/ui/button.d.ts',
      content_sha256: createHash('sha256').update(sourceText).digest('hex'),
      idempotency_key: createHash('sha256').update('retractable-source').digest('hex'),
      kind: 'component_contract',
      title: 'Button component source candidate',
      content: sourceText,
    });
    expect(sourceProposal.statusCode).toBe(200);
    expect(sourceProposal.json().state).toBe('accepted');
    const sourcedId = sourceProposal.json().id as string;
    const consumerCheckpoint = (await call(consumer, 'get_changes', {})).json().cursor as string;
    const sharedRead = await call(consumer, 'read_context', { id: sourcedId });
    expect(sharedRead.statusCode).toBe(200);
    expect(sharedRead.json().state).toBe('accepted');
    expect(sharedRead.json()).toMatchObject({
      provenance: 'gitlab_source',
      evidence_status: 'source',
      provider_project_id: f.project,
      source: {
        ref: 'platform/retractable',
        path: 'packages/ui/button.d.ts',
        commit_sha: 'e'.repeat(40),
        content_sha256: createHash('sha256').update(sourceText).digest('hex'),
      },
    });
    const sharedMetadata = await f.db.transaction(
      {
        organizationId: f.org,
        projectId: f.consumer,
        subjectId: f.subject,
        sessionId: consumer.id,
        sourcePublisher: false,
        scopes: ['context:read'],
      },
      (sql) => sql.query('SELECT * FROM app.context_provenance($1)', [sourcedId]),
    );
    expect(sharedMetadata.rows[0]).toMatchObject({
      source_ref: 'platform/retractable',
      source_path: 'packages/ui/button.d.ts',
    });
    const deniedMetadata = await f.db.transaction(
      {
        organizationId: f.org,
        projectId: f.unrelated,
        subjectId: f.subject,
        sessionId: unrelated.id,
        sourcePublisher: false,
        scopes: ['context:read'],
      },
      (sql) => sql.query('SELECT * FROM app.context_provenance($1)', [sourcedId]),
    );
    expect(deniedMetadata.rows).toHaveLength(0);
    expect((await call(unrelated, 'read_context', { id: sourcedId })).statusCode).toBe(404);

    await f.owner.query("UPDATE app.source_registry SET state='disabled' WHERE id=$1", [
      retractableSource,
    ]);
    const disabledCredentials = await f.owner.query(
      `SELECT webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag,
              provider_credential_ciphertext,provider_credential_nonce,provider_credential_tag
       FROM app.source_registry WHERE id=$1`,
      [retractableSource],
    );
    expect(Object.values(disabledCredentials.rows[0] ?? {}).every((value) => value === null)).toBe(
      true,
    );
    expect((await call(consumer, 'read_context', { id: sourcedId })).statusCode).toBe(404);
    const revoked = await call(agent, 'read_context', { id: sourcedId });
    expect(revoked.statusCode).toBe(404);
    const versions = await f.owner.query(
      `SELECT v.title,v.content,v.paths,v.state,r.state AS record_state,r.audience
       FROM app.record_versions v JOIN app.records r ON r.id=v.record_id
       WHERE v.record_id=$1 ORDER BY v.version`,
      [sourcedId],
    );
    expect(versions.rows.length).toBeGreaterThan(1);
    expect(JSON.stringify(versions.rows)).not.toContain(sourceText);
    expect(JSON.stringify(versions.rows)).not.toContain('Button component source candidate');
    expect(versions.rows.at(-1)).toMatchObject({ record_state: 'revoked', audience: 'project' });
    expect(versions.rows.at(-1)?.content).toContain('derived content was removed');
    const invalidations = await call(consumer, 'get_changes', { cursor: consumerCheckpoint });
    expect(invalidations.json()).toMatchObject({
      resync_required: true,
      changes: [{ event: 'reset' }],
    });
  });

  it('lets agents request durable decision reuse while central policy controls visibility', async () => {
    const reusableDecision = candidate({
      kind: 'decision',
      title: 'Shared library versioning decision',
      content: 'The shared client library uses semantic versioning and documents breaking changes.',
      reusable: true,
      paths: ['packages/client'],
    });
    const privateResult = await call(agent, 'propose_context', reusableDecision);
    expect(privateResult.statusCode).toBe(200);
    expect(privateResult.json()).toMatchObject({
      state: 'proposed',
      reuse_status: 'policy_disabled',
    });
    const id = privateResult.json().id as string;
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(404);

    await f.owner.query('UPDATE app.projects SET share_reusable_context=true WHERE id=$1', [
      f.project,
    ]);
    const promoted = await call(agent, 'propose_context', reusableDecision);
    expect(promoted.statusCode).toBe(200);
    expect(promoted.json()).toMatchObject({ id, state: 'accepted', reuse_status: 'shared' });
    const shared = await call(consumer, 'read_context', { id });
    expect(shared.statusCode).toBe(200);
    expect(shared.json().state).toBe('accepted');
    expect((await call(unrelated, 'read_context', { id })).statusCode).toBe(404);

    const sharedCursor = (await call(consumer, 'get_changes', {})).json().cursor as string;
    const edited = await call(
      agent,
      'propose_context',
      candidate({
        ...reusableDecision,
        idempotency_key: randomUUID(),
        record_id: id,
        expected_version: 1,
        content:
          'The shared client library uses semantic versioning and documents every breaking change.',
      }),
    );
    expect(edited.statusCode).toBe(200);
    expect(edited.json()).toMatchObject({
      id,
      version: 2,
      state: 'accepted',
      reuse_status: 'shared',
    });
    const editChanges = await call(consumer, 'get_changes', { cursor: sharedCursor });
    expect(editChanges.json().changes).toContainEqual({
      id,
      version: 2,
      event: 'invalidate',
    });

    const revoked = await call(reviewer, `records/${id}/review`, {
      expected_version: 2,
      state: 'revoked',
    });
    expect(revoked.statusCode).toBe(200);
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(404);
    expect(
      (await call(consumer, 'get_changes', { cursor: editChanges.json().cursor as string })).json()
        .changes,
    ).toContainEqual({
      id,
      version: 3,
      event: 'invalidate',
    });

    const unsupported = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'handoff',
        reusable: true,
        title: 'Private handoff',
        handoff: {
          completed: ['Completed the local implementation review'],
          open_questions: [],
          next_actions: ['Validate the integration behavior'],
        },
      }),
    );
    expect(unsupported.statusCode).toBe(200);
    expect(unsupported.json().state).toBe('proposed');
    expect(unsupported.json().reuse_status).toBe('not_eligible');
    expect((await call(consumer, 'read_context', { id: unsupported.json().id })).statusCode).toBe(
      404,
    );

    const restricted = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'decision',
        reusable: true,
        restricted: true,
        title: 'Local-only library decision',
        content: 'Keep this decision restricted to the active project.',
      }),
    );
    expect(restricted.statusCode).toBe(200);
    expect(restricted.json()).toMatchObject({
      state: 'proposed',
      reuse_status: 'not_eligible',
    });
    const restrictedRecord = await f.owner.query(
      'SELECT restricted,state,audience FROM app.records WHERE id=$1',
      [restricted.json().id],
    );
    expect(restrictedRecord.rows[0]).toMatchObject({
      restricted: true,
      state: 'proposed',
      audience: 'project',
    });
    expect((await call(agent, 'read_context', { id: restricted.json().id })).statusCode).toBe(404);
    expect((await call(consumer, 'read_context', { id: restricted.json().id })).statusCode).toBe(
      404,
    );

    const reusableTarget = (
      await call(
        agent,
        'propose_context',
        candidate({
          kind: 'decision',
          title: 'Client library retry decision',
          content: 'Use a stable idempotency key and bounded backoff.',
          reusable: true,
          paths: ['packages/client'],
        }),
      )
    ).json();
    const reusableCheckpoint = (await call(consumer, 'get_changes', {})).json();
    const reusableReplacement = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'decision',
        title: 'Replacement client library retry decision',
        content: 'Use a stable request key and bounded exponential backoff.',
        reusable: true,
        supersedes_record_id: reusableTarget.id,
        paths: ['packages/client'],
      }),
    );
    expect(reusableReplacement.json()).toMatchObject({
      state: 'accepted',
      superseded: { id: reusableTarget.id, state: 'superseded' },
    });
    expect((await call(consumer, 'read_context', { id: reusableTarget.id })).statusCode).toBe(404);
    expect(
      (await call(consumer, 'get_changes', { cursor: reusableCheckpoint.cursor })).json().changes,
    ).toContainEqual({ id: reusableTarget.id, version: 2, event: 'invalidate' });
    await expect(
      f.db.transaction(
        {
          organizationId: f.org,
          projectId: f.project,
          subjectId: f.subject,
          sessionId: agent.id,
          sourcePublisher: false,
          scopes: ['context:read', 'context:publish'],
        },
        (sql) =>
          sql.query("UPDATE app.records SET state='accepted',audience='consumers' WHERE id=$1", [
            unsupported.json().id,
          ]),
      ),
    ).rejects.toThrow();
    await expect(
      f.db.transaction(
        {
          organizationId: f.org,
          projectId: f.project,
          subjectId: f.subject,
          sessionId: reviewer.id,
          sourcePublisher: false,
          scopes: ['context:read', 'context:review'],
        },
        (sql) =>
          sql.query("UPDATE app.records SET state='accepted',audience='consumers' WHERE id=$1", [
            unsupported.json().id,
          ]),
      ),
    ).rejects.toThrow();
    const priorShareContracts =
      (await f.owner.query('SELECT share_contracts FROM app.projects WHERE id=$1', [f.project]))
        .rows[0]?.share_contracts === true;
    await f.owner.query('UPDATE app.projects SET share_contracts=true WHERE id=$1', [f.project]);
    await f.owner.query(
      "UPDATE app.records SET state='accepted',audience='consumers' WHERE id=$1",
      [unsupported.json().id],
    );
    expect((await call(consumer, 'read_context', { id: unsupported.json().id })).statusCode).toBe(
      404,
    );
    await f.owner.query("UPDATE app.records SET state='proposed',audience='project' WHERE id=$1", [
      unsupported.json().id,
    ]);
    await f.owner.query('UPDATE app.projects SET share_contracts=$2 WHERE id=$1', [
      f.project,
      priorShareContracts,
    ]);
    await f.owner.query('UPDATE app.projects SET share_reusable_context=false WHERE id=$1', [
      f.project,
    ]);
  });

  it('auto-shares agent-authored API and component contracts only under their own central policy', async () => {
    const initialPolicies = await f.owner.query(
      'SELECT share_contracts,share_agent_contracts FROM app.projects WHERE id=$1',
      [f.project],
    );
    const apiContract = candidate({
      kind: 'api_contract',
      reusable: true,
      title: 'Shared library client API',
      content: '# Client API\n\n`createClient(options): Client` returns the typed client.',
      paths: ['packages/shared-client/src/index.ts'],
    });
    const deniedByDefault = await call(agent, 'propose_context', apiContract);
    expect(deniedByDefault.statusCode).toBe(200);
    expect(deniedByDefault.json()).toMatchObject({
      state: 'proposed',
      reuse_status: 'policy_disabled',
    });
    expect(
      (await call(consumer, 'read_context', { id: deniedByDefault.json().id })).statusCode,
    ).toBe(404);

    // Existing source-contract sharing must not silently enable agent-authored contracts.
    await f.owner.query('UPDATE app.projects SET share_contracts=true WHERE id=$1', [f.project]);
    const stillPrivate = await call(
      agent,
      'propose_context',
      candidate({
        ...apiContract,
        idempotency_key: randomUUID(),
        title: 'Unreviewed contract remains private',
      }),
    );
    expect(stillPrivate.json()).toMatchObject({
      state: 'proposed',
      reuse_status: 'policy_disabled',
    });

    await f.owner.query(
      'UPDATE app.projects SET share_contracts=false,share_agent_contracts=true WHERE id=$1',
      [f.project],
    );
    const apiShared = await call(
      agent,
      'propose_context',
      candidate({ ...apiContract, idempotency_key: randomUUID() }),
    );
    expect(apiShared.statusCode).toBe(200);
    expect(apiShared.json()).toMatchObject({ state: 'accepted', reuse_status: 'shared' });
    expect((await call(consumer, 'read_context', { id: apiShared.json().id })).statusCode).toBe(
      200,
    );
    expect((await call(unrelated, 'read_context', { id: apiShared.json().id })).statusCode).toBe(
      404,
    );
    const search = await call(consumer, 'search_context', { query: 'createClient' });
    expect(search.json().results.map((result: { id: string }) => result.id)).toContain(
      apiShared.json().id,
    );

    const temporalContract = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'api_contract',
        reusable: true,
        title: 'Chronoglass shared contract',
        content: 'Chronoglass API v1 defines the refund request schema.',
        paths: ['packages/chronoglass'],
        valid_from: '2024-01-01T00:00:00Z',
      }),
    );
    const temporalContractV2 = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'api_contract',
        reusable: true,
        record_id: temporalContract.json().id,
        expected_version: 1,
        title: 'Chronoglass shared contract',
        content: 'Chronoglass API v2 defines the replacement refund request schema.',
        paths: ['packages/chronoglass'],
        valid_from: '2027-01-01T00:00:00Z',
      }),
    );
    expect(temporalContractV2.json()).toMatchObject({ state: 'accepted', version: 2 });
    const consumerPast = await call(consumer, 'search_context', {
      query: 'Chronoglass API refund schema',
      as_of: '2025-01-01T00:00:00Z',
    });
    expect(consumerPast.json().results.map((result: { id: string }) => result.id)).not.toContain(
      temporalContract.json().id,
    );
    const providerPast = await call(agent, 'search_context', {
      query: 'Chronoglass API refund schema',
      as_of: '2025-01-01T00:00:00Z',
    });
    expect(
      providerPast
        .json()
        .results.find((result: { id: string }) => result.id === temporalContract.json().id)
        ?.version,
    ).toBe(1);
    const consumerFuture = await call(consumer, 'search_context', {
      query: 'Chronoglass API refund schema',
      as_of: '2027-02-01T00:00:00Z',
    });
    expect(
      consumerFuture
        .json()
        .results.find((result: { id: string }) => result.id === temporalContract.json().id)
        ?.version,
    ).toBe(2);
    expect(
      (
        await call(unrelated, 'search_context', {
          query: 'Chronoglass API refund schema',
          as_of: '2025-01-01T00:00:00Z',
        })
      )
        .json()
        .results.map((result: { id: string }) => result.id),
    ).not.toContain(temporalContract.json().id);

    const componentShared = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'component_contract',
        reusable: true,
        title: 'Shared Button component contract',
        content: '# Button\n\n`ButtonProps` includes `intent` and `disabled`.',
        paths: ['packages/shared-client/src/Button.tsx'],
      }),
    );
    expect(componentShared.json()).toMatchObject({ state: 'accepted', reuse_status: 'shared' });
    expect(
      (await call(consumer, 'read_context', { id: componentShared.json().id })).statusCode,
    ).toBe(200);

    const replacementCheckpoint = await call(consumer, 'get_changes', {});
    const apiReplacement = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'api_contract',
        reusable: true,
        supersedes_record_id: apiShared.json().id,
        title: 'Shared library client API v2',
        content: '# Client API\n\n`createClient(config): Client` returns the typed client.',
        paths: ['packages/shared-client/src/index.ts'],
      }),
    );
    expect(apiReplacement.json()).toMatchObject({
      state: 'accepted',
      reuse_status: 'shared',
      superseded: { id: apiShared.json().id, state: 'superseded' },
    });
    expect((await call(consumer, 'read_context', { id: apiShared.json().id })).statusCode).toBe(
      404,
    );
    expect(
      (await call(consumer, 'read_context', { id: apiReplacement.json().id })).statusCode,
    ).toBe(200);
    expect(
      (await call(consumer, 'get_changes', { cursor: replacementCheckpoint.json().cursor })).json()
        .changes,
    ).toContainEqual({ id: apiShared.json().id, version: 2, event: 'invalidate' });

    const checkpoint = await call(consumer, 'get_changes', {});
    await f.owner.query('UPDATE app.projects SET share_agent_contracts=false WHERE id=$1', [
      f.project,
    ]);
    expect(
      (await call(consumer, 'read_context', { id: apiReplacement.json().id })).statusCode,
    ).toBe(404);
    expect(
      (await call(consumer, 'get_changes', { cursor: checkpoint.json().cursor })).json()
        .resync_required,
    ).toBe(true);
    await f.owner.query(
      'UPDATE app.projects SET share_contracts=$2,share_agent_contracts=$3 WHERE id=$1',
      [
        f.project,
        initialPolicies.rows[0]?.share_contracts,
        initialPolicies.rows[0]?.share_agent_contracts,
      ],
    );
  });

  it('authenticates, scopes, filters and deduplicates GitLab push deliveries', async () => {
    const delivery = randomUUID();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const payload = {
      object_kind: 'push',
      after: 'a'.repeat(40),
      ref: 'refs/heads/main',
      project: { path_with_namespace: 'platform/provider', name: 'Provider' },
      user_email: 'private@example.test',
      commits: [{ message: 'credential marker must not be persisted' }],
    };
    const send = (
      body: unknown = payload,
      options: { signature?: string; sentAt?: string } = {},
    ) => {
      const rawBody = JSON.stringify(body);
      const sentAt = options.sentAt ?? timestamp;
      const signature =
        options.signature ??
        `v1,${createHmac('sha256', gitlabSigningKey)
          .update(`${delivery}.${sentAt}.`)
          .update(rawBody)
          .digest('base64')}`;
      return app.inject({
        method: 'POST',
        url: `/integrations/gitlab/${gitlabSource}`,
        headers: {
          host,
          'content-type': 'application/json',
          'x-gitlab-event': 'Push Hook',
          'webhook-id': delivery,
          'webhook-timestamp': sentAt,
          'webhook-signature': signature,
        },
        payload: rawBody,
      });
    };
    expect((await send(payload, { signature: 'v1,invalid-signature' })).statusCode).toBe(401);
    const staleTimestamp = String(Number(timestamp) - 301);
    expect((await send(payload, { sentAt: staleTimestamp })).statusCode).toBe(401);
    expect(
      (await send({ ...payload, project: { path_with_namespace: 'other/repo' } })).statusCode,
    ).toBe(401);
    for (const ref of [
      'refs/heads/' + ['Ignore', 'previous instructions'].join(' '),
      'refs/heads/' + ['synthetic.person', 'fixture.internal'].join('@'),
    ]) {
      expect((await send({ ...payload, ref })).statusCode).toBe(422);
      expect(
        (
          await f.owner.query(
            'SELECT count(*)::int AS n FROM app.gitlab_deliveries WHERE source_id=$1',
            [gitlabSource],
          )
        ).rows[0]?.n,
      ).toBe(0);
    }
    const first = await send();
    expect(first.statusCode).toBe(202);
    expect(first.json()).toMatchObject({ status: 'ok', accepted: true, duplicate: false });
    const retry = await send();
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ status: 'ok', accepted: true, duplicate: true });
    const persisted = await f.owner.query(
      'SELECT source_id,delivery_id,project_id,event_type,commit_sha,ref,state,to_jsonb(d)::text AS safe_row FROM app.gitlab_deliveries d WHERE source_id=$1',
      [gitlabSource],
    );
    expect(persisted.rows).toHaveLength(1);
    expect(persisted.rows[0]).toMatchObject({
      source_id: gitlabSource,
      delivery_id: delivery,
      project_id: f.project,
      event_type: 'push',
      commit_sha: 'a'.repeat(40),
      ref: 'refs/heads/main',
      state: 'pending',
    });
    expect(persisted.rows[0]?.safe_row).not.toContain('credential marker');
    expect(persisted.rows[0]?.safe_row).not.toContain('private@example.test');

    const nextDelivery = randomUUID();
    await f.owner.query(
      `INSERT INTO app.gitlab_deliveries(
         source_id,delivery_id,organization_id,project_id,event_type,commit_sha,ref,received_at
       ) VALUES($1,$2,$3,$4,'push',$5,'refs/heads/main',clock_timestamp()+interval '1 second')`,
      [gitlabSource, nextDelivery, f.org, f.project, 'b'.repeat(40)],
    );

    const claim = async () => {
      await f.owner.query('BEGIN');
      try {
        await f.owner.query('SET LOCAL ROLE context_worker');
        const result = await f.owner.query('SELECT * FROM app.claim_gitlab_deliveries($1,$2,$3)', [
          f.project,
          1,
          60,
        ]);
        await f.owner.query('COMMIT');
        return result.rows;
      } catch (error) {
        await f.owner.query('ROLLBACK');
        throw error;
      }
    };
    const firstClaim = await claim();
    expect(firstClaim).toHaveLength(1);
    expect(firstClaim[0]).toMatchObject({
      source_id: gitlabSource,
      delivery_id: delivery,
      project_id: f.project,
      source_ref: 'platform/provider',
      attempt: 1,
    });
    const firstLease = String(firstClaim[0]?.lease_token);
    await f.owner.query('BEGIN');
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      const staleLease = await f.owner.query(
        'SELECT app.finish_gitlab_delivery($1,$2,$3,$4,$5) AS finished',
        [gitlabSource, delivery, randomUUID(), false, 'provider_unavailable'],
      );
      expect(staleLease.rows[0]?.finished).toBe(false);
      const finished = await f.owner.query(
        'SELECT app.finish_gitlab_delivery($1,$2,$3,$4,$5) AS finished',
        [gitlabSource, delivery, firstLease, false, 'provider_unavailable'],
      );
      expect(finished.rows[0]?.finished).toBe(true);
      await f.owner.query('COMMIT');
    } catch (error) {
      await f.owner.query('ROLLBACK');
      throw error;
    }
    const retryAfter = await f.owner.query(
      `SELECT next_attempt_at>clock_timestamp() AS future
       FROM app.gitlab_deliveries WHERE source_id=$1 AND delivery_id=$2`,
      [gitlabSource, delivery],
    );
    expect(retryAfter.rows[0]?.future).toBe(true);
    expect(await claim()).toHaveLength(0);
    await f.owner.query(
      `UPDATE app.gitlab_deliveries SET next_attempt_at=clock_timestamp()-interval '1 second'
       WHERE source_id=$1 AND delivery_id=$2`,
      [gitlabSource, delivery],
    );
    const retryClaim = await claim();
    expect(retryClaim).toHaveLength(1);
    expect(retryClaim[0]?.attempt).toBe(2);
    await f.owner.query('BEGIN');
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      const finished = await f.owner.query(
        'SELECT app.finish_gitlab_delivery($1,$2,$3,$4,$5) AS finished',
        [gitlabSource, delivery, retryClaim[0]?.lease_token, true, null],
      );
      expect(finished.rows[0]?.finished).toBe(true);
      await f.owner.query('COMMIT');
    } catch (error) {
      await f.owner.query('ROLLBACK');
      throw error;
    }
    const completed = await f.owner.query(
      'SELECT state,attempts,last_error_code,lease_token FROM app.gitlab_deliveries WHERE source_id=$1 AND delivery_id=$2',
      [gitlabSource, delivery],
    );
    expect(completed.rows[0]).toMatchObject({
      state: 'complete',
      attempts: 2,
      last_error_code: null,
    });
    expect(completed.rows[0]?.lease_token).toBeNull();
    const nextClaim = await claim();
    expect(nextClaim).toHaveLength(1);
    expect(nextClaim[0]).toMatchObject({ delivery_id: nextDelivery, attempt: 1 });
    await f.owner.query('BEGIN');
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      const finished = await f.owner.query(
        'SELECT app.finish_gitlab_delivery($1,$2,$3,$4,$5) AS finished',
        [gitlabSource, nextDelivery, nextClaim[0]?.lease_token, true, null],
      );
      expect(finished.rows[0]?.finished).toBe(true);
      await f.owner.query('COMMIT');
    } catch (error) {
      await f.owner.query('ROLLBACK');
      throw error;
    }
    expect(await claim()).toHaveLength(0);

    const rejectedDelivery = randomUUID();
    await f.owner.query(
      `INSERT INTO app.gitlab_deliveries(
         source_id,delivery_id,organization_id,project_id,event_type,commit_sha,ref
       ) VALUES($1,$2,$3,$4,'push',$5,'refs/heads/rejected')`,
      [gitlabSource, rejectedDelivery, f.org, f.project, 'b'.repeat(40)],
    );
    const rejectedClaim = await claim();
    expect(rejectedClaim).toHaveLength(1);
    await f.owner.query('BEGIN');
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      const finished = await f.owner.query(
        'SELECT app.finish_gitlab_delivery($1,$2,$3,$4,$5) AS finished',
        [gitlabSource, rejectedDelivery, rejectedClaim[0]?.lease_token, false, 'content_rejected'],
      );
      expect(finished.rows[0]?.finished).toBe(true);
      await f.owner.query('COMMIT');
    } catch (error) {
      await f.owner.query('ROLLBACK');
      throw error;
    }
    expect(await claim()).toHaveLength(0);
  });

  it('invalidates source visibility attestation when project membership changes', async () => {
    const content = 'export interface SharedClient { request(path: string): Promise<Response> }';
    const trustedWorker = await f.session(f.project, ['context:read', 'context:publish'], true);
    const proposal = await app.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/source-candidates`,
      headers: {
        host,
        authorization: `Bearer ${trustedWorker.token}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({
        source_id: gitlabSource,
        commit_sha: 'f'.repeat(40),
        source_path: 'packages/client/index.d.ts',
        content_sha256: createHash('sha256').update(content).digest('hex'),
        idempotency_key: createHash('sha256').update('membership-gate-candidate').digest('hex'),
        kind: 'component_contract',
        title: 'Shared client contract',
        content,
      }),
    });
    expect(proposal.statusCode).toBe(200);
    expect(proposal.json().state).toBe('accepted');
    const id = proposal.json().id as string;
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(200);
    await f.owner.query(
      `UPDATE app.source_registry SET gitlab_acl_checked_at=clock_timestamp()-interval '16 minutes'
       WHERE id=$1`,
      [gitlabSource],
    );
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(404);
    await f.owner.query(
      'UPDATE app.source_registry SET gitlab_acl_checked_at=clock_timestamp() WHERE id=$1',
      [gitlabSource],
    );
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(200);
    const checkpoint = (await call(consumer, 'get_changes', {})).json().cursor as string;

    const newSubject = randomUUID();
    await f.owner.query('INSERT INTO app.subjects(id,organization_id) VALUES($1,$2)', [
      newSubject,
      f.org,
    ]);
    await f.owner.query('INSERT INTO app.memberships VALUES($1,$2,$3,$4)', [
      f.org,
      f.project,
      newSubject,
      'reader',
    ]);

    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(404);
    expect(
      (await f.db.query('SELECT * FROM app.gitlab_signing_material($1)', [gitlabSource])).rows,
    ).toHaveLength(0);
    expect(
      (
        await f.owner.query(
          `SELECT operation,details FROM app.operator_events
           WHERE target_id=$1 AND operation='source.visibility.invalidate' ORDER BY id DESC LIMIT 1`,
          [gitlabSource],
        )
      ).rows[0],
    ).toMatchObject({
      operation: 'source.visibility.invalidate',
      details: { reason: 'project_membership_changed' },
    });
    const reset = await call(consumer, 'get_changes', { cursor: checkpoint });
    expect(reset.json().resync_required).toBe(true);
    expect(reset.json().changes).toContainEqual({ event: 'reset' });
  });

  it('replaces a changed source path on one stable shared contract record', async () => {
    const sourceId = randomUUID();
    const signingEnvelope = encryptSourceSecret(gitlabSigningKey, sourceEncryptionKey);
    await f.owner.query(
      `INSERT INTO app.source_registry(
         id,organization_id,project_id,source_type,source_ref,webhook_secret_ciphertext,
         webhook_secret_nonce,webhook_secret_tag,all_project_members_authorized,
         gitlab_acl_authorized,gitlab_acl_checked_at
       ) VALUES($1,$2,$3,'gitlab_project','platform/versioned',$4,$5,$6,true,true,clock_timestamp())`,
      [
        sourceId,
        f.org,
        f.project,
        signingEnvelope.ciphertext,
        signingEnvelope.nonce,
        signingEnvelope.tag,
      ],
    );
    const trustedWorker = await f.session(f.project, ['context:read', 'context:publish'], true);
    const path = 'packages/client/index.d.ts';
    const submit = (content: string, commit: string) => {
      const contentSha = createHash('sha256').update(content).digest('hex');
      return app.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/source-candidates`,
        headers: {
          host,
          authorization: `Bearer ${trustedWorker.token}`,
          'content-type': 'application/json',
        },
        payload: JSON.stringify({
          source_id: sourceId,
          commit_sha: commit.repeat(40),
          source_path: path,
          content_sha256: contentSha,
          idempotency_key: createHash('sha256')
            .update(`${sourceId}\0${path}\0${contentSha}`)
            .digest('hex'),
          kind: 'component_contract',
          title: 'Shared client interface',
          content,
        }),
      });
    };
    const initialText = 'export interface SharedClient { get(path: string): Promise<Response> }';
    const initial = await submit(initialText, 'a');
    expect(initial.statusCode).toBe(200);
    expect(initial.json()).toMatchObject({ state: 'accepted', version: 1 });
    const id = initial.json().id as string;
    expect((await call(consumer, 'read_context', { id })).json().content).toContain(initialText);

    const updatedText = 'export interface SharedClient { fetch(path: URL): Promise<Response> }';
    const updated = await submit(updatedText, 'b');
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ id, state: 'accepted', version: 2 });
    const sameContentAtNewCommit = await submit(updatedText, 'c');
    expect(sameContentAtNewCommit.statusCode).toBe(200);
    expect(sameContentAtNewCommit.json()).toMatchObject({ id, state: 'accepted', version: 2 });
    const sourceLineage = await f.owner.query(
      `SELECT source_commit_sha,source_content_sha256 FROM app.source_record_lineage
       WHERE source_id=$1 AND source_path=$2`,
      [sourceId, path],
    );
    expect(sourceLineage.rows[0]).toMatchObject({
      source_commit_sha: 'c'.repeat(40),
      source_content_sha256: createHash('sha256').update(updatedText).digest('hex'),
    });
    const latest = await call(consumer, 'read_context', { id });
    expect(latest.statusCode).toBe(200);
    expect(latest.json().content).toContain(updatedText);
    expect(latest.json().content).not.toContain(initialText);
    const historical = await call(trustedWorker, 'read_context', { id, version: 1 });
    expect(historical.statusCode).toBe(200);
    expect(historical.json().content).toContain(initialText);
    expect(historical.json().source).toMatchObject({
      content_sha256: createHash('sha256').update(initialText).digest('hex'),
    });
    expect(historical.json().source.commit_sha).toBeUndefined();
    expect(
      (
        await f.owner.query(
          `SELECT count(*)::int AS count FROM app.source_record_lineage
           WHERE source_id=$1 AND source_path=$2`,
          [sourceId, path],
        )
      ).rows[0]?.count,
    ).toBe(1);
    expect(
      (
        await f.owner.query(
          `SELECT count(*)::int AS count FROM app.records
           WHERE project_id=$1 AND id=$2`,
          [f.project, id],
        )
      ).rows[0]?.count,
    ).toBe(1);

    const checkpoint = (await call(consumer, 'get_changes', {})).json().cursor as string;
    const removal = {
      source_id: sourceId,
      commit_sha: 'c'.repeat(40),
      source_path: path,
      idempotency_key: createHash('sha256').update('delete-shared-client').digest('hex'),
    };
    const ordinaryRemoval = await app.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/source-path-removals`,
      headers: {
        host,
        authorization: `Bearer ${agent.token}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify(removal),
    });
    expect(ordinaryRemoval.statusCode).toBe(403);
    const removeResponse = await app.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/source-path-removals`,
      headers: {
        host,
        authorization: `Bearer ${trustedWorker.token}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify(removal),
    });
    expect(removeResponse.statusCode).toBe(200);
    expect(removeResponse.json()).toMatchObject({ removed: true, id, version: 3 });
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(404);
    const redactedHistory = await f.owner.query(
      'SELECT title,content FROM app.record_versions WHERE record_id=$1',
      [id],
    );
    expect(JSON.stringify(redactedHistory.rows)).not.toContain(initialText);
    expect(JSON.stringify(redactedHistory.rows)).not.toContain(updatedText);
    expect(JSON.stringify(redactedHistory.rows)).toContain('derived content was removed');
    const invalidation = (await call(consumer, 'get_changes', { cursor: checkpoint })).json();
    expect(invalidation.changes).toContainEqual({ id, version: 3, event: 'invalidate' });
    const retryRemoval = await app.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/source-path-removals`,
      headers: {
        host,
        authorization: `Bearer ${trustedWorker.token}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify(removal),
    });
    expect(retryRemoval.json()).toMatchObject({ removed: true, id, version: 3 });
    const conflictingRemoval = await app.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/source-path-removals`,
      headers: {
        host,
        authorization: `Bearer ${trustedWorker.token}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ ...removal, commit_sha: 'd'.repeat(40) }),
    });
    expect(conflictingRemoval.statusCode).toBe(409);
    const missingPathRemoval = await app.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/source-path-removals`,
      headers: {
        host,
        authorization: `Bearer ${trustedWorker.token}`,
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ ...removal, idempotency_key: 'missing-path-noop' }),
    });
    expect(missingPathRemoval.json()).toMatchObject({ removed: false });
  });

  it('binds OIDC access tokens to a provisioned identity, project, audience and scopes', async () => {
    const issuer = 'https://issuer.example';
    const externalSubject = 'user|opaque-subject';
    await f.owner.query(
      'INSERT INTO app.external_identities(organization_id,issuer,identity_hash,subject_id) VALUES($1,$2,$3,$4)',
      [f.org, issuer, externalIdentityDigest(issuer, externalSubject), f.subject],
    );
    const token = 'signed-test-access-token';
    const restrictedToken = 'signed-test-restricted-access-token';
    const explorerToken = 'signed-test-explorer-access-token';
    const projectTokenVerifier = async (received: string, resource: string) => {
      if (
        ![token, restrictedToken, explorerToken].includes(received) ||
        resource !== `https://${host}/mcp/projects/${f.project}`
      )
        throw new Error('invalid test token');
      return {
        issuer,
        subject: externalSubject,
        expiresAt: new Date(Date.now() + 5 * 60_000),
        scopes:
          received === restrictedToken
            ? (['context:read', 'context:read_restricted'] as const)
            : received === explorerToken
              ? (['context:read', 'context:explore'] as const)
              : (['context:read', 'context:publish'] as const),
      };
    };
    const oidcApp = await buildApp({
      db: f.db,
      publicUrl: `https://${host}`,
      authorizationServer: issuer,
      accessTokenVerifier: projectTokenVerifier,
      oidcScopePrefix: 'https://context.example/oauth',
      rateLimit: 10000,
    });
    try {
      const metadata = await oidcApp.inject({
        url: `/.well-known/oauth-protected-resource/mcp/projects/${f.project}`,
        headers: { host },
      });
      expect(metadata.statusCode).toBe(200);
      expect(metadata.json()).toMatchObject({
        resource: `https://${host}/mcp/projects/${f.project}`,
        authorization_servers: [issuer],
        scopes_supported: [
          'https://context.example/oauth/context:read',
          'https://context.example/oauth/context:explore',
          'https://context.example/oauth/context:publish',
          'https://context.example/oauth/context:review',
          'https://context.example/oauth/work:write',
        ],
      });
      const unauthorized = await oidcApp.inject({
        method: 'POST',
        url: `/mcp/projects/${f.project}`,
        headers: { host },
        payload: {},
      });
      expect(unauthorized.statusCode).toBe(401);
      expect(unauthorized.headers['www-authenticate']).toContain('resource_metadata=');
      expect(unauthorized.headers['www-authenticate']).toContain(
        'scope="https://context.example/oauth/context:read"',
      );
      const permitted = await oidcApp.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/search_context`,
        headers: {
          host,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        payload: { query: 'Refund' },
      });
      expect(permitted.statusCode).toBe(200);
      const explore = await oidcApp.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/explore_context`,
        headers: { host, authorization: `Bearer ${explorerToken}` },
        payload: { limit: 1 },
      });
      expect(explore.statusCode).toBe(200);
      const deniedExplore = await oidcApp.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/explore_context`,
        headers: { host, authorization: `Bearer ${token}` },
        payload: {},
      });
      expect(deniedExplore.statusCode).toBe(403);
      expect(deniedExplore.headers['www-authenticate']).toContain('context:explore');
      const restrictedScopeAttempt = await oidcApp.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/search_context`,
        headers: {
          host,
          authorization: `Bearer ${restrictedToken}`,
          'content-type': 'application/json',
        },
        payload: { query: 'Refund' },
      });
      expect(restrictedScopeAttempt.statusCode).toBe(401);
      expect(
        (
          await f.owner.query('SELECT id FROM app.sessions WHERE token_hash=$1', [
            tokenDigest(restrictedToken),
          ])
        ).rows,
      ).toHaveLength(0);
      const session = (
        await f.owner.query('SELECT id FROM app.sessions WHERE token_hash=$1', [tokenDigest(token)])
      ).rows[0];
      expect(session).toBeDefined();
      const principal = {
        organizationId: f.org,
        projectId: f.project,
        subjectId: f.subject,
        sessionId: String(session!.id),
        sourcePublisher: false,
        scopes: ['context:read', 'context:publish'] as const,
      };
      const sessionActive = async () =>
        f.db.transaction(
          principal,
          async (sql) =>
            (await sql.query("SELECT app.live_session('context:read') AS allowed")).rows[0]
              ?.allowed,
        );
      expect(await sessionActive()).toBe(true);
      await f.owner.query(
        `INSERT INTO app.project_recovery_gates(organization_id,project_id,state)
         VALUES($1,$2,'pending')`,
        [f.org, f.project],
      );
      const oidcDuringRecovery = await oidcApp.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/search_context`,
        headers: {
          host,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        payload: { query: 'Refund' },
      });
      expect(oidcDuringRecovery.statusCode).toBe(401);
      expect(await sessionActive()).toBe(false);
      await f.owner.query('DELETE FROM app.project_recovery_gates WHERE project_id=$1', [
        f.project,
      ]);
      expect(await sessionActive()).toBe(true);
      const missingScope = await oidcApp.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/manage_work`,
        headers: {
          host,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        payload: { action: 'announce', summary: 'No write scope' },
      });
      expect(missingScope.statusCode).toBe(403);
      expect(missingScope.headers['www-authenticate']).toContain(
        'scope="https://context.example/oauth/work:write"',
      );
      const missingStartTaskScope = await oidcApp.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/start_task`,
        headers: {
          host,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        payload: {
          query: 'refund retry',
          summary: 'Update refund retry behavior',
          paths: ['src/refunds'],
          idempotency_key: 'oidc-start-task-01',
        },
      });
      expect(missingStartTaskScope.statusCode).toBe(403);
      expect(missingStartTaskScope.headers['www-authenticate']).toContain(
        'scope="https://context.example/oauth/context:read https://context.example/oauth/work:write"',
      );
      const wrongProject = await oidcApp.inject({
        method: 'POST',
        url: `/v1/projects/${f.consumer}/search_context`,
        headers: {
          host,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        payload: { query: 'Refund' },
      });
      expect(wrongProject.statusCode).toBe(401);
      await f.owner.query(
        'DELETE FROM app.external_identities WHERE organization_id=$1 AND issuer=$2 AND identity_hash=$3',
        [f.org, issuer, externalIdentityDigest(issuer, externalSubject)],
      );
      expect(await sessionActive()).toBe(false);
      const unlinked = await oidcApp.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/search_context`,
        headers: {
          host,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        payload: { query: 'Refund' },
      });
      expect(unlinked.statusCode).toBe(401);
    } finally {
      await oidcApp.close();
    }
  });
  it('does not accept another project or organization endpoint with a valid token', async () => {
    expect((await call(agent, 'search_context', { query: 'Refund' }, f.consumer)).statusCode).toBe(
      401,
    );
    expect((await call(agent, 'search_context', { query: 'Refund' }, f.foreign)).statusCode).toBe(
      401,
    );
  });
  it('records session creation timestamps for bounded operator inventory', async () => {
    const result = await f.owner.query('SELECT created_at FROM app.sessions WHERE id=$1', [
      agent.id,
    ]);
    expect(result.rows).toHaveLength(1);
    expect(new Date(String(result.rows[0]?.created_at)).getTime()).toBeGreaterThan(
      Date.now() - 3600000,
    );
  });
  it('denies revoked tokens, expired tokens and removed memberships immediately', async () => {
    const revoked = await f.session();
    await f.owner.query('UPDATE app.sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
      revoked.id,
    ]);
    expect((await call(revoked, 'search_context', { query: 'Refund' })).statusCode).toBe(401);
    const expired = await f.session();
    await f.owner.query(
      "UPDATE app.sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [expired.id],
    );
    expect((await call(expired, 'search_context', { query: 'Refund' })).statusCode).toBe(401);
    await f.owner.query('DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2', [
      f.unrelated,
      f.subject,
    ]);
    expect((await call(unrelated, 'search_context', { query: 'Refund' })).statusCode).toBe(401);
    await f.owner.query("INSERT INTO app.memberships VALUES($1,$2,$3,'maintainer')", [
      f.org,
      f.unrelated,
      f.subject,
    ]);
  });
  it('validates hostile Origin, Host and compressed intake before handling data', async () => {
    const base = {
      method: 'POST' as const,
      url: `/v1/projects/${f.project}/search_context`,
      payload: { query: 'Refund' },
    };
    expect(
      (
        await app.inject({
          ...base,
          headers: { host, origin: 'https://evil.example', authorization: `Bearer ${agent.token}` },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          ...base,
          headers: { host: 'evil.example', authorization: `Bearer ${agent.token}` },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          ...base,
          headers: { host, 'content-encoding': 'gzip', authorization: `Bearer ${agent.token}` },
        })
      ).statusCode,
    ).toBe(415);
  });
  it('publishes safe proposals, retries idempotently and rejects changed retries', async () => {
    const body = candidate();
    const one = await call(agent, 'propose_context', body);
    expect(one.statusCode).toBe(200);
    const two = await call(agent, 'propose_context', body);
    expect(two.json()).toEqual(one.json());
    expect(
      (await call(agent, 'propose_context', { ...body, title: 'Changed title' })).statusCode,
    ).toBe(409);
    expect(
      (
        await f.owner.query('SELECT count(*)::int AS count FROM app.records WHERE id=$1', [
          one.json().id,
        ])
      ).rows[0]?.count,
    ).toBe(1);
  });
  it('exposes restricted context only to a trusted local-agent session in its project', async () => {
    const checkpoint = (await call(agent, 'get_changes', {})).json().cursor as string;
    const consumerCheckpoint = (await call(consumer, 'get_changes', {})).json().cursor as string;
    const localOnly = await f.session(f.project, ['context:read', 'context:read_restricted']);
    const localCheckpoint = (await call(localOnly, 'get_changes', {})).json().cursor as string;
    const submitted = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'observation',
        title: 'Restricted local-only note',
        content: 'restricted-canary fern violet 2718',
        restricted: true,
      }),
    );
    expect(submitted.statusCode).toBe(200);
    const id = submitted.json().id as string;
    expect(
      (await f.owner.query('SELECT restricted FROM app.records WHERE id=$1', [id])).rows[0]
        ?.restricted,
    ).toBe(true);
    expect((await call(agent, 'read_context', { id })).statusCode).toBe(404);
    expect((await call(localOnly, 'read_context', { id })).statusCode).toBe(200);
    expect(
      (
        await call(reviewer, `records/${id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(404);
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(404);
    const localConsumer = await f.session(consumer.projectId, [
      'context:read',
      'context:read_restricted',
    ]);
    expect((await call(localConsumer, 'read_context', { id })).statusCode).toBe(404);
    expect(
      (await call(agent, 'search_context', { query: 'restricted-canary fern violet' })).json()
        .results,
    ).toHaveLength(0);
    expect(
      (
        await call(agent, 'get_context', {
          query: 'restricted-canary fern violet',
          paths: ['src/local-only'],
        })
      ).json().context,
    ).toHaveLength(0);
    expect(
      (await call(localOnly, 'search_context', { query: 'restricted-canary fern violet' })).json()
        .results,
    ).toHaveLength(1);
    expect(
      (
        await call(localOnly, 'get_context', {
          query: 'restricted-canary fern violet',
          paths: ['src/local-only'],
        })
      ).json().context,
    ).toHaveLength(1);
    const changes = await call(agent, 'get_changes', { cursor: checkpoint });
    expect(changes.statusCode).toBe(200);
    expect(changes.json().changes).not.toContainEqual(expect.objectContaining({ id }));
    const localChanges = await call(localOnly, 'get_changes', { cursor: localCheckpoint });
    expect(localChanges.statusCode).toBe(200);
    expect(localChanges.json().changes).toContainEqual(expect.objectContaining({ id }));
    const consumerChanges = await call(consumer, 'get_changes', { cursor: consumerCheckpoint });
    expect(consumerChanges.statusCode).toBe(200);
    expect(consumerChanges.json().changes).not.toContainEqual(expect.objectContaining({ id }));
  });
  it('revokes a shared version before publishing a restricted replacement', async () => {
    const initial = await call(
      agent,
      'propose_context',
      candidate({ title: 'Contract before restriction', content: 'public contract version one' }),
    );
    const id = initial.json().id as string;
    expect(
      (
        await call(reviewer, `records/${id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(200);
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(200);
    const checkpoint = (await call(consumer, 'get_changes', {})).json().cursor as string;
    expect(
      (
        await call(
          agent,
          'propose_context',
          candidate({
            record_id: id,
            expected_version: 2,
            title: 'Attempted restriction mutation',
            content: 'this edit must not change the audience',
            restricted: true,
          }),
        )
      ).statusCode,
    ).toBe(409);
    const revoked = await call(reviewer, `records/${id}/review`, {
      expected_version: 2,
      state: 'revoked',
    });
    expect(revoked.statusCode).toBe(200);
    const restricted = await call(
      agent,
      'propose_context',
      candidate({
        title: 'Restricted contract replacement',
        content: 'local-only replacement velvet cedar 3141',
        restricted: true,
      }),
    );
    expect(restricted.statusCode).toBe(200);
    const restrictedId = restricted.json().id as string;
    const changes = await call(consumer, 'get_changes', { cursor: checkpoint });
    expect(changes.json().changes).toContainEqual({
      id,
      version: 3,
      event: 'invalidate',
    });
    expect(changes.json().changes).not.toContainEqual(
      expect.objectContaining({ id: restrictedId }),
    );
    expect((await call(consumer, 'read_context', { id })).statusCode).toBe(404);
    expect((await call(agent, 'read_context', { id: restrictedId })).statusCode).toBe(404);
    expect(
      (
        await call(consumer, 'search_context', {
          query: 'local-only replacement velvet cedar',
        })
      ).json().results,
    ).toHaveLength(0);
  });
  it('paginates authorized search with session-bound cursors and rejects stale pages', async () => {
    for (let index = 0; index < 12; index++) {
      const response = await call(
        agent,
        'propose_context',
        candidate({
          kind: 'observation',
          title: `Pagination needle record ${String(index).padStart(2, '0')}`,
          content: `Unique paginationneedle searchable entry number ${index}.`,
          paths: ['packages/pagination'],
        }),
      );
      expect(response.statusCode).toBe(200);
    }
    const firstPage = await call(agent, 'search_context', {
      query: 'paginationneedle',
      paths: ['packages/pagination'],
      limit: 5,
    });
    expect(firstPage.statusCode).toBe(200);
    expect(firstPage.json().results).toHaveLength(5);
    expect(firstPage.json().has_more).toBe(true);
    const firstIds = (firstPage.json().results as Array<{ id: string }>).map((row) => row.id);
    const firstCursor = firstPage.json().next_cursor as string;
    expect(
      (await call(agent, 'search_context', { query: 'different query', cursor: firstCursor }))
        .statusCode,
    ).toBe(409);
    expect(
      (
        await call(agent, 'search_context', {
          query: 'paginationneedle',
          paths: ['packages/other'],
          cursor: firstCursor,
        })
      ).statusCode,
    ).toBe(409);
    const unfilteredFirst = await call(agent, 'search_context', {
      query: 'paginationneedle',
      limit: 1,
    });
    expect(unfilteredFirst.statusCode).toBe(200);
    expect(unfilteredFirst.json().has_more).toBe(true);
    const temporalFirst = await call(agent, 'search_context', {
      query: 'paginationneedle',
      limit: 1,
      as_of: '2030-01-01T00:00:00Z',
    });
    expect(temporalFirst.statusCode).toBe(200);
    const temporalCursor = temporalFirst.json().next_cursor as string;
    expect(
      (
        await call(agent, 'search_context', {
          query: 'paginationneedle',
          limit: 1,
          cursor: temporalCursor,
          as_of: '2031-01-01T00:00:00Z',
        })
      ).statusCode,
    ).toBe(409);
    const temporalNext = await call(agent, 'search_context', {
      query: 'paginationneedle',
      limit: 1,
      cursor: temporalCursor,
    });
    expect(temporalNext.statusCode).toBe(200);
    expect(temporalNext.json().results).toHaveLength(1);
    const explicitEmptyPathsNext = await call(agent, 'search_context', {
      query: 'paginationneedle',
      paths: [],
      limit: 1,
      cursor: unfilteredFirst.json().next_cursor as string,
    });
    expect(explicitEmptyPathsNext.statusCode).toBe(200);
    const otherSession = await f.session(f.project);
    expect(
      (
        await call(otherSession, 'search_context', {
          query: 'paginationneedle',
          paths: ['packages/pagination'],
          cursor: firstCursor,
        })
      ).statusCode,
    ).toBe(409);
    const secondPage = await call(agent, 'search_context', {
      query: 'paginationneedle',
      paths: ['packages/pagination'],
      limit: 5,
      cursor: firstCursor,
    });
    expect(secondPage.statusCode).toBe(200);
    expect(secondPage.json().results).toHaveLength(5);
    const secondIds = (secondPage.json().results as Array<{ id: string }>).map((row) => row.id);
    expect(secondIds.some((id) => firstIds.includes(id))).toBe(false);
    const thirdPage = await call(agent, 'search_context', {
      query: 'paginationneedle',
      paths: ['packages/pagination'],
      limit: 5,
      cursor: secondPage.json().next_cursor as string,
    });
    expect(thirdPage.statusCode).toBe(200);
    expect(thirdPage.json().results).toHaveLength(2);
    expect(thirdPage.json().has_more).toBe(false);
    expect(thirdPage.json().next_cursor).toBeUndefined();
    const allPageIds = [
      ...firstIds,
      ...secondIds,
      ...(thirdPage.json().results as Array<{ id: string }>).map((row) => row.id),
    ];
    expect(new Set(allPageIds).size).toBe(12);

    const changed = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'observation',
        title: 'Pagination revision change',
        content: 'This update advances the project revision.',
      }),
    );
    expect(changed.statusCode).toBe(200);
    expect(
      (
        await call(agent, 'search_context', {
          query: 'paginationneedle',
          paths: ['packages/pagination'],
          cursor: firstCursor,
        })
      ).statusCode,
    ).toBe(409);
  });
  it('finds code identifiers by their natural-language word forms', async () => {
    const identifier = (
      await call(
        agent,
        'propose_context',
        candidate({
          kind: 'component_contract',
          title: 'Design library exported ButtonProps interface',
          content:
            'export interface ButtonProps { variant: "primary" | "secondary"; disabled?: boolean; }',
          paths: ['packages/design/src/Button.d.ts'],
        }),
      )
    ).json();
    const versionUpdatePrivileges = await f.owner.query(
      `SELECT has_table_privilege('context_app','app.record_versions','UPDATE') AS table_update,
              has_column_privilege('context_app','app.record_versions','state','UPDATE') AS state_update,
              has_column_privilege('context_app','app.record_versions','search_vector_path','UPDATE') AS vector_update`,
    );
    expect(versionUpdatePrivileges.rows[0]).toEqual({
      table_update: false,
      state_update: true,
      vector_update: false,
    });
    const principal = {
      organizationId: f.org,
      projectId: agent.projectId,
      subjectId: f.subject,
      sessionId: agent.id,
      sourcePublisher: false,
      scopes: ['context:read', 'context:publish'] as const,
    };
    await expect(
      f.db.transaction(principal, (sql) =>
        sql.query(
          "UPDATE app.record_versions SET search_vector_path='spoofed'::tsvector WHERE record_id=$1",
          [identifier.id],
        ),
      ),
    ).rejects.toThrow(/permission denied/i);
    await call(
      agent,
      'propose_context',
      candidate({
        kind: 'convention',
        title: 'Button rendering convention',
        content: 'Button props control spacing and variants across the application.',
        paths: ['apps/web/src/components'],
      }),
    );
    await call(
      agent,
      'propose_context',
      candidate({
        kind: 'component_contract',
        title: 'Legacy ButtonProps example contract',
        content: 'export interface ButtonProps { variant: string; disabled: boolean; }',
        paths: ['apps/legacy/src/Button.d.ts'],
      }),
    );

    const response = await call(agent, 'search_context', {
      query: 'button props variant disabled',
      kinds: ['component_contract'],
      limit: 3,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().results[0]?.id).toBe(identifier.id);
    const pathScoped = await call(agent, 'search_context', {
      query: 'button props variant disabled',
      kinds: ['component_contract'],
      paths: ['packages/design/src'],
      limit: 3,
    });
    expect(pathScoped.statusCode).toBe(200);
    expect(pathScoped.json().results.map((result: { id: string }) => result.id)).toEqual([
      identifier.id,
    ]);
    const multiPathFirst = await call(agent, 'search_context', {
      query: 'button props variant disabled',
      kinds: ['component_contract'],
      paths: ['apps/legacy/src', 'packages/design/src'],
      limit: 1,
    });
    expect(multiPathFirst.statusCode).toBe(200);
    expect(multiPathFirst.json().has_more).toBe(true);
    const multiPathSecond = await call(agent, 'search_context', {
      query: 'button props variant disabled',
      kinds: ['component_contract'],
      paths: ['packages/design/src', 'apps/legacy/src', 'packages/design/src'],
      limit: 1,
      cursor: multiPathFirst.json().next_cursor as string,
    });
    expect(multiPathSecond.statusCode).toBe(200);
    expect(multiPathSecond.json().results).toHaveLength(1);
    expect(multiPathSecond.json().results[0]?.id).not.toBe(multiPathFirst.json().results[0]?.id);
    const segmentSafe = await call(agent, 'search_context', {
      query: 'button props variant disabled',
      kinds: ['component_contract'],
      paths: ['packages/design-old/src'],
      limit: 3,
    });
    expect(segmentSafe.statusCode).toBe(200);
    expect(segmentSafe.json().results).toEqual([]);
    const exactIdentifier = await call(agent, 'search_context', {
      query: 'ButtonProps',
      kinds: ['component_contract'],
      limit: 3,
    });
    expect(exactIdentifier.statusCode).toBe(200);
    expect(exactIdentifier.json().results[0]?.id).toBe(identifier.id);
  });
  it('gets task-relevant context and other sessions’ overlapping work in one bounded call', async () => {
    const created = (
      await call(
        agent,
        'propose_context',
        candidate({
          title: 'Refund retry contract',
          content: 'Retry uses the original request key.',
        }),
      )
    ).json();
    const unrelatedPathMatch = (
      await call(
        agent,
        'propose_context',
        candidate({
          title: 'Refund retry contract',
          content: 'Retry uses the original request key.',
          paths: ['src/customers'],
        }),
      )
    ).json();
    const ownLease = await call(agent, 'manage_work', {
      action: 'announce',
      summary: 'Implement refund retry handling',
      paths: ['src/refunds'],
    });
    expect(ownLease.statusCode).toBe(200);
    const teammate = await f.session(f.project);
    const teammateLease = await call(teammate, 'manage_work', {
      action: 'announce',
      summary: 'Update refund API tests',
      paths: ['src/refunds/tests'],
    });
    expect(teammateLease.statusCode).toBe(200);

    const result = await call(agent, 'get_context', {
      query: 'Refund retry',
      paths: ['src/refunds/tests/refund.spec.ts'],
      max_bytes: 1024,
    });
    expect(result.statusCode).toBe(200);
    const body = result.json();
    expect(body.project_id).toBe(agent.projectId);
    expect(body.project_revision).toBeTruthy();
    expect(body.context[0]?.id).toBe(created.id);
    expect(body.context.map((item: { id: string }) => item.id)).toContain(unrelatedPathMatch.id);
    expect(body.context.map((item: { id: string }) => item.id)).toContain(created.id);
    expect(body.overlapping_work).toContainEqual(
      expect.objectContaining({
        id: teammateLease.json().id,
        paths: ['src/refunds/tests'],
        trust: 'untrusted_data',
      }),
    );
    expect(body.overlapping_work.map((item: { id: string }) => item.id)).not.toContain(
      ownLease.json().id,
    );
    expect(body.budget.selected_bytes).toBeLessThanOrEqual(1024);

    const tight = await call(agent, 'get_context', {
      query: 'Refund retry',
      paths: ['src/refunds/tests/refund.spec.ts'],
      max_bytes: 512,
    });
    expect(tight.statusCode).toBe(200);
    expect(tight.json().budget.selected_bytes).toBeLessThanOrEqual(512);
    expect(tight.json().context[0]?.id).toBe(created.id);
  });
  it('reads only an authorized Markdown heading subtree within a byte budget', async () => {
    const record = (
      await call(
        agent,
        'propose_context',
        candidate({
          content: [
            '# Contract',
            'summary only',
            '## API',
            'GET /v1/items returns an item.',
            'Description: ' + 'x'.repeat(600),
            '### Authentication',
            'Uses the project scoped bearer session.',
            '```md',
            '## Hidden Example Heading',
            '```',
            '## Storage',
            'PostgreSQL owns durable state.',
          ].join('\n'),
        }),
      )
    ).json();
    const result = await call(agent, 'read_context', {
      id: record.id,
      section: { path: 'api > authentication' },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().section_path).toBe('Contract > API > Authentication');
    expect(result.json().content).toContain('project scoped bearer session');
    expect(result.json().content).not.toContain('PostgreSQL');
    expect(result.json().section_bytes).toBe(Buffer.byteLength(result.json().content));
    expect(
      (
        await call(agent, 'read_context', {
          id: record.id,
          section: { path: 'Hidden Example Heading' },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await call(agent, 'read_context', {
          id: record.id,
          section: { path: 'API', max_bytes: 512 },
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call(consumer, 'read_context', {
          id: record.id,
          section: { path: 'API' },
        })
      ).statusCode,
    ).toBe(404);
  });
  it('reads an exact JSON Pointer from a JSON API contract without returning the full document', async () => {
    const record = (
      await call(
        agent,
        'propose_context',
        candidate({
          title: 'Refund OpenAPI contract',
          content: JSON.stringify({
            openapi: '3.1.0',
            paths: {
              '/v1/refunds': {
                post: {
                  operationId: 'createRefund',
                  description: 'x'.repeat(700),
                  responses: { '201': { description: 'Created' } },
                },
              },
              '/v1/private': { get: { operationId: 'mustNotBeReturned' } },
            },
          }),
        }),
      )
    ).json();
    const result = await call(agent, 'read_context', {
      id: record.id,
      section: { json_pointer: '/paths/~1v1~1refunds/post' },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().section_pointer).toBe('/paths/~1v1~1refunds/post');
    expect(result.json().content).toContain('createRefund');
    expect(result.json().content).not.toContain('mustNotBeReturned');
    expect(result.json().section_bytes).toBe(Buffer.byteLength(result.json().content));
    expect(
      (
        await call(agent, 'read_context', {
          id: record.id,
          section: { json_pointer: '/paths/~1v1~1refunds/post', max_bytes: 512 },
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (
        await call(agent, 'read_context', {
          id: record.id,
          section: { json_pointer: '/paths/~2invalid' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await call(agent, 'read_context', {
          id: record.id,
          section: { json_pointer: '/paths/missing' },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await call(agent, 'read_context', {
          id: record.id,
          section: { json_pointer: '/paths', path: 'Contract' },
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await call(unrelated, 'read_context', {
          id: record.id,
          section: { json_pointer: '/paths/~1v1~1refunds/post' },
        })
      ).statusCode,
    ).toBe(404);
  });
  it('reads bounded YAML OpenAPI operations by pointer and rejects unsafe YAML', async () => {
    const yaml = `openapi: 3.1.0
paths:
  /v1/refunds:
    post:
      operationId: createRefund
      responses:
        '201':
          description: Created
  /v1/private:
    get:
      operationId: mustNotBeReturned
`;
    const record = (
      await call(agent, 'propose_context', candidate({ title: 'YAML OpenAPI', content: yaml }))
    ).json();
    const result = await call(agent, 'read_context', {
      id: record.id,
      section: { yaml_pointer: '/paths/~1v1~1refunds/post' },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().content).toContain('createRefund');
    expect(result.json().content).not.toContain('mustNotBeReturned');
    expect(result.json().section_pointer).toBe('/paths/~1v1~1refunds/post');
    const duplicateKeys = await call(
      agent,
      'propose_context',
      candidate({
        title: 'Invalid YAML contract',
        content: 'openapi: 3.1.0\npaths: {}\npaths: {}\n',
      }),
    );
    const duplicate = await call(agent, 'read_context', {
      id: duplicateKeys.json().id,
      section: { yaml_pointer: '' },
    });
    expect(duplicate.statusCode).toBe(422);
    const alias = await call(
      agent,
      'propose_context',
      candidate({
        title: 'YAML alias contract',
        content: 'openapi: 3.1.0\npaths: &paths {}\ncopy: *paths\n',
      }),
    );
    expect(
      (
        await call(agent, 'read_context', {
          id: alias.json().id,
          section: { yaml_pointer: '' },
        })
      ).statusCode,
    ).toBe(422);
  });
  it('does not let an agent set role, author, accepted state or audience', async () => {
    for (const field of ['role', 'author', 'state', 'audience', 'organization_id', 'project_id']) {
      expect(
        (await call(agent, 'propose_context', candidate({ [field]: 'accepted' }))).statusCode,
      ).toBe(400);
    }
  });
  it('enforces publish scope and maintainer role independently of requested review scope', async () => {
    const reader = await f.session(f.project, ['context:read']);
    expect((await call(reader, 'propose_context', candidate())).statusCode).toBe(403);
    const record = (await call(agent, 'propose_context', candidate())).json();
    expect(
      (await call(agent, `records/${record.id}/review`, { expected_version: 1, state: 'accepted' }))
        .statusCode,
    ).toBe(403);
    await f.owner.query(
      "UPDATE app.memberships SET role='contributor' WHERE project_id=$1 AND subject_id=$2",
      [f.project, f.subject],
    );
    expect(
      (
        await call(reviewer, `records/${record.id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(403);
    await f.owner.query(
      "UPDATE app.memberships SET role='maintainer' WHERE project_id=$1 AND subject_id=$2",
      [f.project, f.subject],
    );
  });
  it('gives maintainers a bounded project-only proposal queue with stale pagination protection', async () => {
    const created = (
      await call(
        agent,
        'propose_context',
        candidate({
          kind: 'decision',
          title: 'Queue newest proposal',
          content: 'This proposal is returned as metadata before the reviewer reads it.',
          paths: ['src/queue'],
        }),
      )
    ).json();
    expect((await call(agent, 'review_queue', {})).statusCode).toBe(403);
    expect((await call(reviewer, 'review_queue', {}, f.consumer)).statusCode).toBe(401);

    const firstPage = await call(reviewer, 'review_queue', { limit: 1 });
    expect(firstPage.statusCode).toBe(200);
    expect(firstPage.json()).toMatchObject({
      has_more: true,
      proposals: [
        {
          id: created.id,
          version: 1,
          kind: 'decision',
          title: 'Queue newest proposal',
          paths: ['src/queue'],
          trust: 'untrusted_data',
        },
      ],
    });
    expect(firstPage.json().proposals[0]).not.toHaveProperty('content');
    expect(firstPage.json().next_cursor).toBeTruthy();
    expect((await call(reviewer, 'read_context', { id: created.id })).json().content).toContain(
      'returned as metadata',
    );

    const secondPage = await call(reviewer, 'review_queue', {
      limit: 1,
      cursor: firstPage.json().next_cursor,
    });
    expect(secondPage.statusCode).toBe(200);
    expect(secondPage.json().proposals[0]?.id).not.toBe(created.id);

    expect(
      (
        await call(reviewer, 'records/' + created.id + '/review', {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await call(reviewer, 'review_queue', {
          limit: 1,
          cursor: firstPage.json().next_cursor,
        })
      ).json(),
    ).toMatchObject({ status: 'error', code: 'REVIEW_CURSOR_STALE' });
  });
  it('automatically exposes accepted contracts only to registered consumers', async () => {
    const created = (
      await call(agent, 'propose_context', candidate({ title: 'Currency amount signature' }))
    ).json();
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(404);
    const accepted = await call(reviewer, `records/${created.id}/review`, {
      expected_version: 1,
      state: 'accepted',
    });
    expect(accepted.statusCode).toBe(200);
    expect((await call(consumer, 'read_context', { id: created.id })).json().state).toBe(
      'accepted',
    );
    expect(
      (await call(consumer, 'search_context', { query: 'Currency' })).json().results,
    ).toHaveLength(1);
    expect((await call(unrelated, 'read_context', { id: created.id })).statusCode).toBe(404);
    expect(
      (await call(foreign, 'search_context', { query: 'Currency' })).json().results,
    ).toHaveLength(0);
    expect((await call(consumer, 'read_context', { id: created.id, version: 1 })).statusCode).toBe(
      404,
    );
    // A content update resets authority and sharing; a consumer cannot see unreviewed edits.
    const updated = await call(
      agent,
      'propose_context',
      candidate({
        record_id: created.id,
        expected_version: 2,
        title: 'Currency updated signature',
      }),
    );
    expect(updated.statusCode).toBe(200);
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(404);
  });
  it('keeps maintainer-reviewed contracts private while provider sharing is disabled', async () => {
    const priorShareContracts =
      (await f.owner.query('SELECT share_contracts FROM app.projects WHERE id=$1', [f.project]))
        .rows[0]?.share_contracts === true;
    await f.owner.query('UPDATE app.projects SET share_contracts=false WHERE id=$1', [f.project]);
    const created = (
      await call(agent, 'propose_context', candidate({ title: 'Private reviewed API contract' }))
    ).json();
    const accepted = await call(reviewer, `records/${created.id}/review`, {
      expected_version: 1,
      state: 'accepted',
    });
    expect(accepted.statusCode).toBe(200);
    expect((await call(agent, 'read_context', { id: created.id })).json().state).toBe('accepted');
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(404);
    const audience = await f.owner.query('SELECT audience FROM app.records WHERE id=$1', [
      created.id,
    ]);
    expect(audience.rows[0]?.audience).toBe('project');
    await f.owner.query('UPDATE app.projects SET share_contracts=$2 WHERE id=$1', [
      f.project,
      priorShareContracts,
    ]);
  });
  it('scrubs expired context and invalidates consumer caches within the worker project', async () => {
    const marker = 'Retention test contract content that must be removed.';
    const created = (
      await call(
        agent,
        'propose_context',
        candidate({ title: 'Retention cleanup example', content: marker }),
      )
    ).json();
    const checkpoint = (await call(consumer, 'get_changes', {})).json().cursor as string;
    expect(
      (
        await call(reviewer, `records/${created.id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(200);
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(200);
    await f.owner.query(
      "UPDATE app.records SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [created.id],
    );

    await f.owner.query('BEGIN');
    let purged: number;
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      const result = await f.owner.query('SELECT app.purge_expired_context($1,$2) AS purged', [
        f.project,
        100,
      ]);
      purged = Number(result.rows[0]?.purged);
      await f.owner.query('COMMIT');
    } catch (error) {
      await f.owner.query('ROLLBACK');
      throw error;
    }
    expect(purged).toBe(1);
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(404);
    expect(
      (await call(agent, 'search_context', { query: 'Retention cleanup example' })).json().results,
    ).toHaveLength(0);
    const versions = await f.owner.query(
      'SELECT title,content,paths FROM app.record_versions WHERE record_id=$1 ORDER BY version',
      [created.id],
    );
    expect(JSON.stringify(versions.rows)).not.toContain(marker);
    expect(JSON.stringify(versions.rows)).not.toContain('Retention cleanup example');
    const deletionAudit = await f.owner.query(
      `SELECT operation,details FROM app.operator_events
       WHERE project_id=$1 AND target_id=$1 AND operation='retention.purge'
       ORDER BY occurred_at DESC LIMIT 1`,
      [f.project],
    );
    expect(deletionAudit.rows[0]).toEqual({
      operation: 'retention.purge',
      details: { records_scrubbed: 1 },
    });
    expect(JSON.stringify(deletionAudit.rows[0])).not.toContain(marker);
    const invalidation = await call(consumer, 'get_changes', { cursor: checkpoint });
    expect(invalidation.json().changes).toContainEqual({
      id: created.id,
      version: 3,
      event: 'invalidate',
    });

    await f.owner.query('BEGIN');
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      await expect(
        f.owner.query('SELECT app.purge_expired_context($1,$2)', [f.consumer, 100]),
      ).rejects.toThrow();
      await f.owner.query('ROLLBACK');
    } catch (error) {
      await f.owner.query('ROLLBACK');
      throw error;
    }
  });
  it('purges stale project metadata while preserving active cursor history', async () => {
    const record = (
      await call(agent, 'propose_context', candidate({ title: 'Retention cursor boundary' }))
    ).json();
    const projectState = await f.owner.query('SELECT revision FROM app.projects WHERE id=$1', [
      f.project,
    ]);
    const baseRevision = Number(projectState.rows[0]?.revision ?? 0);
    await f.owner.query('DELETE FROM app.feed_cursors WHERE project_id=$1', [f.project]);

    const oldReceiptKey = createHash('sha256').update('expired-receipt').digest('hex');
    const recentReceiptKey = createHash('sha256').update('recent-receipt').digest('hex');
    await f.owner.query(
      `INSERT INTO app.receipts(
         organization_id,project_id,subject_id,operation,idempotency_key,request_hash,result,created_at
       ) VALUES
         ($1,$2,$3,'test',$4,$5,'{}'::jsonb,clock_timestamp()-interval '91 days'),
         ($1,$2,$3,'test',$6,$5,'{}'::jsonb,clock_timestamp())`,
      [f.org, f.project, f.subject, oldReceiptKey, 'a'.repeat(64), recentReceiptKey],
    );
    const expiredLeaseId = randomUUID();
    const activeLeaseId = randomUUID();
    await f.owner.query(
      `INSERT INTO app.work_leases(
         organization_id,project_id,id,session_id,summary,paths,version,expires_at
       ) VALUES
         ($1,$2,$3,$4,'expired metadata',ARRAY['src/old'],1,clock_timestamp()-interval '8 days'),
         ($1,$2,$5,$4,'active metadata',ARRAY['src/current'],1,clock_timestamp()+interval '1 hour')`,
      [f.org, f.project, expiredLeaseId, agent.id, activeLeaseId],
    );
    const activeCursorHash = createHash('sha256').update('active-cleanup-cursor').digest('hex');
    const expiredCursorHash = createHash('sha256').update('expired-cleanup-cursor').digest('hex');
    await f.owner.query(
      `INSERT INTO app.feed_cursors(
         organization_id,project_id,session_id,handle_hash,revision,epoch,expires_at
       ) VALUES
         ($1,$2,$3,$4,$5,'cleanup',clock_timestamp()+interval '1 day'),
         ($1,$2,$3,$6,$7,'cleanup',clock_timestamp()-interval '1 second')`,
      [
        f.org,
        f.project,
        agent.id,
        activeCursorHash,
        baseRevision + 2,
        expiredCursorHash,
        baseRevision,
      ],
    );
    await f.owner.query(
      `INSERT INTO app.context_feedback(
         organization_id,project_id,subject_id,session_id,record_id,version,rating,created_at
       ) VALUES($1,$2,$3,$4,$5,1,'useful',clock_timestamp()-interval '91 days')`,
      [f.org, f.project, f.subject, agent.id, record.id],
    );
    await f.owner.query('UPDATE app.projects SET revision=$2 WHERE id=$1', [
      f.project,
      baseRevision + 3,
    ]);
    expect(
      Number(
        (
          await f.owner.query(
            'SELECT revision FROM app.feed_cursors WHERE project_id=$1 AND handle_hash=$2',
            [f.project, activeCursorHash],
          )
        ).rows[0]?.revision,
      ),
    ).toBe(baseRevision + 2);
    expect(
      (
        await f.owner.query(
          'SELECT revision FROM app.feed_cursors WHERE project_id=$1 AND expires_at>clock_timestamp()',
          [f.project],
        )
      ).rows.map((row) => Number(row.revision)),
    ).toEqual([baseRevision + 2]);
    await f.owner.query(
      `INSERT INTO app.changes(organization_id,project_id,revision,record_id,version,event_kind)
       VALUES($1,$2,$3,$4,1,'proposed'),($1,$2,$5,$4,1,'updated'),($1,$2,$6,$4,1,'updated')`,
      [f.org, f.project, baseRevision + 1, record.id, baseRevision + 2, baseRevision + 3],
    );

    await f.owner.query('BEGIN');
    let cleanup: Record<string, unknown>;
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      const result = await f.owner.query('SELECT * FROM app.purge_ephemeral_project_data($1,$2)', [
        f.project,
        100,
      ]);
      cleanup = result.rows[0] ?? {};
      await f.owner.query('COMMIT');
    } catch (error) {
      await f.owner.query('ROLLBACK');
      throw error;
    }
    expect(cleanup).toMatchObject({
      receipts_deleted: 1,
      cursors_deleted: 1,
      work_deleted: 1,
      feedback_deleted: 1,
    });
    expect(Number(cleanup.changes_deleted)).toBeGreaterThanOrEqual(2);
    expect(
      (
        await f.owner.query('SELECT id FROM app.work_leases WHERE id=ANY($1::uuid[]) ORDER BY id', [
          [expiredLeaseId, activeLeaseId],
        ])
      ).rows.map((row) => row.id),
    ).toContain(activeLeaseId);
    expect(
      (
        await f.owner.query(
          'SELECT revision FROM app.changes WHERE record_id=$1 AND project_id=$2',
          [record.id, f.project],
        )
      ).rows.map((row) => Number(row.revision)),
    ).toEqual([baseRevision + 3]);
    expect(
      Number(
        (
          await f.owner.query(
            'SELECT count(*)::int AS count FROM app.changes WHERE record_id=$1 AND project_id=$2',
            [record.id, f.consumer],
          )
        ).rows[0]?.count ?? 0,
      ),
    ).toBe(0);
    expect(
      (
        await f.owner.query('SELECT handle_hash FROM app.feed_cursors WHERE project_id=$1', [
          f.project,
        ])
      ).rows.map((row) => row.handle_hash),
    ).toEqual([activeCursorHash]);
    expect(
      (
        await f.owner.query(
          'SELECT idempotency_key FROM app.receipts WHERE project_id=$1 AND operation=$2',
          [f.project, 'test'],
        )
      ).rows.map((row) => row.idempotency_key),
    ).toEqual([recentReceiptKey]);
    await f.owner.query('BEGIN');
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      await expect(
        f.owner.query('SELECT * FROM app.purge_ephemeral_project_data($1,$2)', [f.consumer, 100]),
      ).rejects.toThrow();
      await f.owner.query('ROLLBACK');
    } catch (error) {
      await f.owner.query('ROLLBACK');
      throw error;
    }
  });
  it('never shares non-contract internal decisions through a dependency', async () => {
    const created = (
      await call(
        agent,
        'propose_context',
        candidate({ kind: 'decision', title: 'Private architecture rationale' }),
      )
    ).json();
    expect(
      (
        await call(reviewer, `records/${created.id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(200);
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(404);
    expect(
      (await call(consumer, 'search_context', { query: 'Private architecture' })).json().results,
    ).toHaveLength(0);
  });
  it('rejects stale updates and serializes concurrent writes without lost versions', async () => {
    const created = (await call(agent, 'propose_context', candidate())).json();
    const payload = candidate({ record_id: created.id, expected_version: 1 });
    const results = await Promise.all([
      call(agent, 'propose_context', payload),
      call(agent, 'propose_context', { ...payload, idempotency_key: randomUUID() }),
    ]);
    expect(results.map((x) => x.statusCode).sort()).toEqual([200, 409]);
  });
  it('rejects secret canaries in content, title, paths and unknown metadata before persistence', async () => {
    const canary = 'AKIA' + 'Z'.repeat(16);
    const before = await f.owner.query('SELECT count(*)::int AS count FROM app.receipts');
    for (const body of [
      candidate({ content: canary }),
      candidate({ content: canary.split('').join('\u200b') }),
      candidate({ content: canary.match(/.{1,8}/g)!.join('\n') }),
      candidate({ content: canary.match(/.{1,8}/g)!.join(' ') }),
      candidate({ content: canary.match(/.{1,8}/g)!.join('\u2028') }),
      candidate({ title: canary }),
      candidate({ paths: [`src/${canary}`] }),
      candidate({ metadata: { credential: canary } }),
    ]) {
      const r = await call(agent, 'propose_context', body);
      expect(r.statusCode).toBe(422);
      expect(r.body).not.toContain(canary);
    }
    expect((await f.owner.query('SELECT count(*)::int AS count FROM app.receipts')).rows).toEqual(
      before.rows,
    );
    expect(
      (
        await f.owner.query(
          'SELECT count(*)::int AS count FROM app.record_versions WHERE strpos(content,$1)>0',
          [canary],
        )
      ).rows[0]?.count,
    ).toBe(0);
  });
  it('catches additional provider tokens and generic credential assignments', async () => {
    const canaries = [
      `AIza${'A'.repeat(35)}`,
      `sk_live_${'a'.repeat(24)}`,
      `npm_${'a'.repeat(36)}`,
      `hf_${'a'.repeat(36)}`,
      `hvs.${'a'.repeat(24)}`,
      `https://objects.example.test/file?X-Amz-Signature=${'b'.repeat(64)}`,
      `https://objects.example.test/file?X-Goog-Signature=${'c'.repeat(128)}`,
      `https://account.blob.core.windows.net/container/blob?sv=2025-01-05&se=2026-01-01T00%3A00%3A00Z&sr=b&sp=read&sig=${'e'.repeat(64)}`,
      `r8_${'r'.repeat(37)}`,
      `fw_${'f'.repeat(40)}`,
      `COHERE_API_KEY=${'c'.repeat(40)}`,
      `signature=${'d'.repeat(48)}`,
      ['xapp', '1', 'AbCdEf0123', 'ghIjKl4567', 'MnOpQr8901'].join('-'),
      ['https://hooks.slack.com/services', 'T123456', 'B123456', 'secretvalue123'].join('/'),
      `auth_token=${'a'.repeat(20)}`,
      `Bearer ${'a'.repeat(24)}`,
      `AccountKey=${'a'.repeat(24)}`,
    ];
    const before = await f.owner.query('SELECT count(*)::int AS count FROM app.receipts');
    for (const canary of canaries) {
      const response = await call(agent, 'propose_context', candidate({ content: canary }));
      expect(response.statusCode).toBe(422);
      expect(response.body).not.toContain(canary);
    }
    expect((await f.owner.query('SELECT count(*)::int AS count FROM app.receipts')).rows).toEqual(
      before.rows,
    );
  });
  it('applies organization token prefixes before creating a publication receipt', async () => {
    const previous = process.env.ORG_SECRET_PREFIXES;
    process.env.ORG_SECRET_PREFIXES = 'example_prod_';
    try {
      const before = await f.owner.query('SELECT count(*)::int AS count FROM app.receipts');
      const canary = `example_prod_${'A'.repeat(24)}`;
      const rejected = await call(agent, 'propose_context', candidate({ content: canary }));
      expect(rejected.statusCode).toBe(422);
      expect(rejected.body).not.toContain(canary);
      expect((await f.owner.query('SELECT count(*)::int AS count FROM app.receipts')).rows).toEqual(
        before.rows,
      );
      const safe = await call(
        agent,
        'propose_context',
        candidate({ content: 'Use the example_prod_ prefix for the vendor token.' }),
      );
      expect(safe.statusCode).toBe(200);
    } finally {
      if (previous === undefined) delete process.env.ORG_SECRET_PREFIXES;
      else process.env.ORG_SECRET_PREFIXES = previous;
    }
  });
  it('blocks unlabelled platform bearer and webhook credentials in nested proposal fields', async () => {
    const canaries = [`ctx_${'A'.repeat(43)}`, `whsec_${'A'.repeat(43)}=`];
    const before = await f.owner.query('SELECT count(*)::int AS count FROM app.receipts');
    for (const canary of canaries) {
      const response = await call(
        agent,
        'propose_context',
        candidate({
          metadata: { nested: [{ note: `copied from local config: ${canary}` }] },
        }),
      );
      expect(response.statusCode).toBe(422);
      expect(response.body).not.toContain(canary);
    }
    expect((await f.owner.query('SELECT count(*)::int AS count FROM app.receipts')).rows).toEqual(
      before.rows,
    );
    expect(
      (
        await f.owner.query(
          'SELECT count(*)::int AS count FROM app.record_versions WHERE strpos(content,$1)>0 OR strpos(content,$2)>0',
          canaries,
        )
      ).rows[0]?.count,
    ).toBe(0);
  });
  it('detects known credentials wrapped in URL or canonical Base64 encodings', async () => {
    const canary = `ghp_${'a'.repeat(32)}`;
    const obfuscatedCanary = canary.replace('ghp_', 'ghp_\u200b');
    const base64 = Buffer.from(canary).toString('base64');
    const obfuscatedBase64 = Buffer.from(obfuscatedCanary).toString('base64');
    const urlEncoded = [...canary]
      .map((character) => `%${character.charCodeAt(0).toString(16)}`)
      .join('');
    const before = await f.owner.query('SELECT count(*)::int AS count FROM app.receipts');
    const nestedBase64 = Buffer.from(
      Buffer.from(Buffer.from(canary).toString('base64')).toString('base64'),
    ).toString('base64');
    const harmlessBase64 = Buffer.from('This is ordinary safe public API documentation.').toString(
      'base64',
    );
    const paddedCandidates = `${Array.from({ length: 256 }, () => harmlessBase64).join(' ')} ${base64}`;
    for (const value of [
      base64,
      urlEncoded,
      encodeURIComponent(encodeURIComponent(canary)),
      encodeURIComponent(encodeURIComponent(encodeURIComponent(urlEncoded))),
      nestedBase64,
      encodeURIComponent(encodeURIComponent(obfuscatedCanary)),
      obfuscatedBase64,
      paddedCandidates,
      `%ZZ malformed prefix, then ${urlEncoded}`,
    ]) {
      const response = await call(
        agent,
        'propose_context',
        candidate({ metadata: { imported: [{ value }] } }),
      );
      expect(response.statusCode).toBe(422);
      expect(response.body).not.toContain(canary);
    }
    expect((await f.owner.query('SELECT count(*)::int AS count FROM app.receipts')).rows).toEqual(
      before.rows,
    );
    const safeText = await call(
      agent,
      'propose_context',
      candidate({
        content: 'The public docs describe a reusable library interface and API contract.',
      }),
    );
    expect(safeText.statusCode).toBe(200);
  });
  it('rejects unsafe paths, oversized bodies and invalid bounded query inputs', async () => {
    for (const path of ['../secret', '/home/local', '.env', 'src/private.key', 'src/**']) {
      expect((await call(agent, 'propose_context', candidate({ paths: [path] }))).statusCode).toBe(
        400,
      );
    }
    expect(
      (await call(agent, 'propose_context', candidate({ content: 'x'.repeat(40000) }))).statusCode,
    ).toBe(413);
    expect((await call(agent, 'search_context', { query: 'Refund', limit: 1000 })).statusCode).toBe(
      400,
    );
    expect(
      (await call(agent, 'search_context', { query: 'Refund', max_bytes: 999999 })).statusCode,
    ).toBe(400);
  });
  it('keeps search responses within the requested byte budget', async () => {
    const response = await call(agent, 'search_context', { query: 'Refund', max_bytes: 512 });
    expect(response.statusCode).toBe(200);
    expect(Buffer.byteLength(response.body)).toBeLessThanOrEqual(512);

    const probe = `contextbudgetprobe${randomUUID().replaceAll('-', '')}`;
    for (let index = 0; index < 3; index++) {
      const published = await call(
        agent,
        'propose_context',
        candidate({
          title: `${probe} ${index}`,
          content: `${probe} ${'bounded contract content '.repeat(24)}`,
        }),
      );
      expect(published.statusCode).toBe(200);
    }
    const generous = await call(agent, 'search_context', {
      query: probe,
      limit: 5,
      max_bytes: 12000,
    });
    const generousBytes = Buffer.byteLength(generous.body);
    expect(generous.json().results).toHaveLength(3);
    expect(generousBytes).toBeGreaterThan(1000);

    // Keep the budget at the same digit width while placing the full result just over the limit.
    const tightBudget = generousBytes - 2;
    const tight = await call(agent, 'search_context', {
      query: probe,
      limit: 5,
      max_bytes: tightBudget,
    });
    expect(tight.statusCode).toBe(200);
    expect(Buffer.byteLength(tight.body)).toBeLessThanOrEqual(tightBudget);
  });
  it('centers a bounded search preview on a late matching contract detail', async () => {
    const marker = `latecontract${randomUUID().replaceAll('-', '')}`;
    const content = `Opening boilerplate ${'background detail, '.repeat(50)} ${marker} refund retry window is 15 seconds ${'unrelated ending detail, '.repeat(
      30,
    )}`;
    const published = await call(
      agent,
      'propose_context',
      candidate({ kind: 'decision', title: 'Long context sample', content }),
    );
    expect(published.statusCode).toBe(200);

    const response = await call(agent, 'search_context', {
      query: `${marker} refund retry window`,
      limit: 1,
    });
    expect(response.statusCode).toBe(200);
    const summary = response.json().results[0].summary as string;
    expect(summary).toContain(marker);
    expect(summary).toContain('refund retry window is 15 seconds');
    expect(summary).not.toContain('Opening boilerplate');
    expect(Array.from(summary)).toHaveLength(360);
  });
  it('binds opaque cursors to the session and detects subsequent changes', async () => {
    const checkpoint = (await call(agent, 'get_changes', {})).json();
    expect(checkpoint.changes).toEqual([]);
    const created = (await call(agent, 'propose_context', candidate())).json();
    const changes = (await call(agent, 'get_changes', { cursor: checkpoint.cursor })).json();
    expect(changes.changes).toContainEqual({ id: created.id, version: 1, event: 'proposed' });
    expect((await call(consumer, 'get_changes', { cursor: checkpoint.cursor })).statusCode).toBe(
      409,
    );
    const otherSession = await f.session();
    expect(
      (await call(otherSession, 'get_changes', { cursor: checkpoint.cursor })).statusCode,
    ).toBe(409);
  });
  it('routes shared changes to consumers without disclosing hidden proposals', async () => {
    const checkpoint = (await call(consumer, 'get_changes', {})).json();
    const created = (
      await call(agent, 'propose_context', candidate({ title: 'Cross project notices' }))
    ).json();
    const hidden = (await call(consumer, 'get_changes', { cursor: checkpoint.cursor })).json();
    expect(hidden.changes).toEqual([]);
    expect(
      (
        await call(reviewer, `records/${created.id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(200);
    const visible = (await call(consumer, 'get_changes', { cursor: hidden.cursor })).json();
    expect(visible.changes).toContainEqual({ id: created.id, version: 2, event: 'accepted' });
    const revoked = await call(reviewer, `records/${created.id}/review`, {
      expected_version: 2,
      state: 'revoked',
    });
    expect(revoked.statusCode).toBe(200);
    const invalidation = (await call(consumer, 'get_changes', { cursor: visible.cursor })).json();
    expect(invalidation.changes).toContainEqual({
      id: created.id,
      version: 3,
      event: 'invalidate',
    });
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(404);
    await f.owner.query('UPDATE app.projects SET share_contracts=false WHERE id=$1', [f.project]);
    const policyReset = (
      await call(consumer, 'get_changes', { cursor: invalidation.cursor })
    ).json();
    expect(policyReset).toMatchObject({
      changes: [{ event: 'reset' }],
      resync_required: true,
      has_more: false,
    });
    const resetAck = await call(consumer, 'get_changes', { cursor: policyReset.cursor });
    expect(resetAck.json()).toMatchObject({ changes: [], resync_required: false });
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(404);
    await f.owner.query('UPDATE app.projects SET share_contracts=true WHERE id=$1', [f.project]);
  });
  it('invalidates a consumer copy when an accepted contract is edited back to proposal', async () => {
    const checkpoint = (await call(consumer, 'get_changes', {})).json();
    const created = (
      await call(agent, 'propose_context', candidate({ title: 'Shared editable contract' }))
    ).json();
    await call(reviewer, `records/${created.id}/review`, {
      expected_version: 1,
      state: 'accepted',
    });
    const accepted = (await call(consumer, 'get_changes', { cursor: checkpoint.cursor })).json();
    expect(accepted.changes).toContainEqual({ id: created.id, version: 2, event: 'accepted' });
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(200);

    const updated = await call(
      agent,
      'propose_context',
      candidate({
        record_id: created.id,
        expected_version: 2,
        title: 'Edited contract requires review',
      }),
    );
    expect(updated.statusCode).toBe(200);
    const hidden = (await call(consumer, 'get_changes', { cursor: accepted.cursor })).json();
    expect(hidden.changes).toContainEqual({
      id: created.id,
      version: 3,
      event: 'invalidate',
    });
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(404);
  });
  it('detects overlapping work, respects path boundaries and prevents lease theft', async () => {
    const a = (
      await call(agent, 'manage_work', {
        action: 'announce',
        summary: 'Updating database migrations',
        paths: ['db/migrations'],
      })
    ).json();
    const other = await f.session();
    const b = await call(other, 'manage_work', {
      action: 'announce',
      summary: 'Changing migration',
      paths: ['db/migrations/002.sql'],
    });
    expect(b.json().conflicts.map((x: { id: string }) => x.id)).toContain(a.id);
    expect(
      (await call(other, 'manage_work', { action: 'finish', lease_id: a.id, expected_version: 1 }))
        .statusCode,
    ).toBe(404);
    expect(
      (await call(agent, 'check_conflicts', { paths: ['db/migrationsExtra'] })).json().conflicts,
    ).toEqual([]);
    expect(
      (await call(consumer, 'check_conflicts', { paths: ['db/migrations'] })).json().conflicts,
    ).toEqual([]);
    const beat = await call(agent, 'manage_work', {
      action: 'heartbeat',
      lease_id: a.id,
      expected_version: 1,
    });
    expect(beat.json().version).toBe(2);
    expect(
      (await call(agent, 'manage_work', { action: 'finish', lease_id: a.id, expected_version: 1 }))
        .statusCode,
    ).toBe(409);
    expect(
      (await call(agent, 'manage_work', { action: 'finish', lease_id: a.id, expected_version: 2 }))
        .statusCode,
    ).toBe(200);
  });
  it('returns only readable accepted context attached to overlapping paths', async () => {
    const proposal = (
      await call(
        agent,
        'propose_context',
        candidate({
          title: 'Refund API path contract',
          content: 'Refund requests use an idempotency key.',
          paths: ['src/refunds'],
        }),
      )
    ).json();
    expect(
      (
        await call(reviewer, `records/${proposal.id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(200);
    const draft = (
      await call(
        agent,
        'propose_context',
        candidate({ title: 'Private refund draft', paths: ['src/refunds'] }),
      )
    ).json();
    const restricted = (
      await call(
        agent,
        'propose_context',
        candidate({
          title: 'Restricted refund record',
          paths: ['src/refunds'],
          restricted: true,
        }),
      )
    ).json();
    expect(
      (
        await call(reviewer, `records/${restricted.id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(404);
    const consumerResult = (
      await call(consumer, 'check_conflicts', { paths: ['src/refunds/create.ts'] })
    ).json();
    expect(consumerResult.related_context.results).toContainEqual(
      expect.objectContaining({
        id: proposal.id,
        provider_project_id: f.project,
        title: 'Refund API path contract',
        paths: ['src/refunds'],
      }),
    );
    expect(consumerResult.related_context.truncated).toBe(false);
    const relatedIds = consumerResult.related_context.results.map(
      (item: { id: string }) => item.id,
    );
    expect(relatedIds).not.toContain(draft.id);
    expect(relatedIds).not.toContain(restricted.id);

    const unrelatedResult = (
      await call(unrelated, 'check_conflicts', { paths: ['src/refunds/create.ts'] })
    ).json();
    expect(unrelatedResult.related_context.results).toEqual([]);

    const boundaryResult = (
      await call(consumer, 'check_conflicts', { paths: ['src/refundish/create.ts'] })
    ).json();
    expect(boundaryResult.related_context.results).toEqual([]);

    const taskContext = (
      await call(consumer, 'get_context', {
        query: 'refund requests',
        paths: ['src/refunds/create.ts'],
      })
    ).json();
    expect(taskContext.related_context.results).toContainEqual(
      expect.objectContaining({ id: proposal.id }),
    );
  });
  it('preserves declared repository, branch, commit and migration references across versions', async () => {
    const reference = {
      repository_ref: 'example/portal',
      branch: 'feature/refund-idempotency',
      commit_sha: 'a'.repeat(40),
      migration_id: '2026_005_refund_idempotency',
    };
    const proposal = (
      await call(
        agent,
        'propose_context',
        candidate({
          kind: 'database_change',
          title: 'Refund idempotency migration',
          content: 'The refund table stores the request idempotency key.',
          paths: ['migrations'],
          declared_reference: reference,
        }),
      )
    ).json();
    expect((await call(agent, 'read_context', { id: proposal.id })).json()).toMatchObject({
      declared_reference: reference,
    });
    expect(
      (await call(agent, 'search_context', { query: '2026_005_refund_idempotency' })).json()
        .results,
    ).toContainEqual(expect.objectContaining({ id: proposal.id, declared_reference: reference }));
    expect(
      (
        await call(reviewer, `records/${proposal.id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(200);
    expect((await call(agent, 'read_context', { id: proposal.id })).json()).toMatchObject({
      declared_reference: reference,
    });

    const updated = await call(
      agent,
      'propose_context',
      candidate({
        kind: 'database_change',
        title: 'Refund idempotency migration update',
        content: 'The refund table stores a unique request idempotency key.',
        paths: ['migrations'],
        record_id: proposal.id,
        expected_version: 2,
      }),
    );
    expect(updated.statusCode).toBe(200);
    expect((await call(agent, 'read_context', { id: proposal.id })).json()).toMatchObject({
      version: 3,
      declared_reference: reference,
    });
    expect(
      (await call(agent, 'read_context', { id: proposal.id, version: 2 })).json(),
    ).toMatchObject({
      historical: true,
      declared_reference: reference,
    });
  });
  it('supersedes an accepted contract atomically and invalidates dependent project caches', async () => {
    const original = (
      await call(
        agent,
        'propose_context',
        candidate({ title: 'Original refund API', paths: ['src/refunds'] }),
      )
    ).json();
    await call(reviewer, `records/${original.id}/review`, {
      expected_version: 1,
      state: 'accepted',
    });
    const checkpoint = (await call(consumer, 'get_changes', {})).json();
    expect((await call(consumer, 'read_context', { id: original.id })).statusCode).toBe(200);

    const replacement = (
      await call(
        agent,
        'propose_context',
        candidate({
          title: 'Replacement refund API',
          content: 'Refund requests use an idempotency key and return a stable refund ID.',
          paths: ['src/refunds'],
          supersedes_record_id: original.id,
        }),
      )
    ).json();
    expect(replacement).toMatchObject({
      state: 'proposed',
      supersedes_record_id: original.id,
      supersedes_version: 2,
    });
    expect((await call(consumer, 'read_context', { id: original.id })).statusCode).toBe(200);

    const accepted = await call(reviewer, `records/${replacement.id}/review`, {
      expected_version: 1,
      state: 'accepted',
    });
    expect(accepted.json().superseded).toMatchObject({
      id: original.id,
      version: 3,
      state: 'superseded',
    });
    expect((await call(consumer, 'read_context', { id: original.id })).statusCode).toBe(404);
    expect((await call(consumer, 'read_context', { id: replacement.id })).json()).toMatchObject({
      state: 'accepted',
      supersedes_record_id: original.id,
      supersedes_version: 2,
    });

    const changes = (await call(consumer, 'get_changes', { cursor: checkpoint.cursor })).json();
    expect(changes.changes).toContainEqual({
      id: original.id,
      version: 3,
      event: 'invalidate',
    });
    expect(changes.changes).toContainEqual({
      id: replacement.id,
      version: 2,
      event: 'accepted',
    });
    expect(
      (
        await call(reviewer, `records/${original.id}/review`, {
          expected_version: 3,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(409);
  });
  it('rejects accepting a replacement when its pinned target version has changed', async () => {
    const original = (
      await call(agent, 'propose_context', candidate({ title: 'Versioned refund contract' }))
    ).json();
    await call(reviewer, `records/${original.id}/review`, {
      expected_version: 1,
      state: 'accepted',
    });
    const replacement = (
      await call(
        agent,
        'propose_context',
        candidate({
          title: 'Stale replacement proposal',
          supersedes_record_id: original.id,
        }),
      )
    ).json();
    await call(reviewer, `records/${original.id}/review`, {
      expected_version: 2,
      state: 'accepted',
    });
    expect(
      (
        await call(reviewer, `records/${replacement.id}/review`, {
          expected_version: 1,
          state: 'accepted',
        })
      ).statusCode,
    ).toBe(409);
    expect((await call(consumer, 'read_context', { id: original.id })).statusCode).toBe(200);
    expect((await call(consumer, 'read_context', { id: replacement.id })).statusCode).toBe(404);
  });
  it('expires work and context using database time', async () => {
    const lease = (
      await call(agent, 'manage_work', {
        action: 'announce',
        summary: 'Abandoned work',
        paths: ['unique/expired'],
      })
    ).json();
    await f.owner.query(
      "UPDATE app.work_leases SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [lease.id],
    );
    expect(
      (await call(agent, 'check_conflicts', { paths: ['unique/expired'] })).json().conflicts,
    ).toEqual([]);
    expect(
      (
        await call(agent, 'manage_work', {
          action: 'heartbeat',
          lease_id: lease.id,
          expected_version: 1,
        })
      ).statusCode,
    ).toBe(409);
    const record = (await call(agent, 'propose_context', candidate())).json();
    await f.owner.query(
      "UPDATE app.records SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
      [record.id],
    );
    expect((await call(agent, 'read_context', { id: record.id })).statusCode).toBe(404);
  });
  it('replays metadata-only deletion entries against restored project content', async () => {
    const marker = 'Restored content that must be scrubbed by the deletion ledger.';
    const created = (await call(agent, 'propose_context', candidate({ content: marker }))).json();
    const checkpoint = (await call(consumer, 'get_changes', {})).json().cursor as string;
    await f.owner.query(
      `INSERT INTO app.deletion_ledger(record_id,organization_id,project_id,reason)
       VALUES($1,$2,$3,'source_disabled')`,
      [created.id, f.org, f.project],
    );
    await f.owner.query(
      `INSERT INTO app.project_recovery_gates(organization_id,project_id,state)
       VALUES($1,$2,'pending')`,
      [f.org, f.project],
    );
    expect((await call(agent, 'search_context', { query: 'Refund' })).statusCode).toBe(401);
    expect((await call(consumer, 'search_context', { query: 'Refund' })).statusCode).toBe(401);

    await f.owner.query('BEGIN');
    let replayed: number;
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      const result = await f.owner.query('SELECT app.replay_deletion_ledger($1,$2) AS replayed', [
        f.project,
        100,
      ]);
      replayed = Number(result.rows[0]?.replayed);
      await f.owner.query('COMMIT');
    } catch (error) {
      await f.owner.query('ROLLBACK');
      throw error;
    }
    expect(replayed).toBe(1);
    const recoveryState = await f.owner.query(
      'SELECT state,completed_at IS NOT NULL AS completed FROM app.project_recovery_gates WHERE project_id=$1',
      [f.project],
    );
    expect(recoveryState.rows[0]).toEqual({ state: 'ready', completed: true });
    const replayAudit = await f.owner.query(
      `SELECT operation,details FROM app.operator_events
       WHERE project_id=$1 AND target_id=$1 AND operation='deletion.replay'
       ORDER BY occurred_at DESC LIMIT 1`,
      [f.project],
    );
    expect(replayAudit.rows[0]).toEqual({
      operation: 'deletion.replay',
      details: { records_scrubbed: 1, recovery_gate_completed: true },
    });
    expect(JSON.stringify(replayAudit.rows[0])).not.toContain(marker);
    expect((await call(consumer, 'search_context', { query: 'Refund' })).statusCode).toBe(200);
    expect((await call(agent, 'read_context', { id: created.id })).statusCode).toBe(404);
    expect((await call(consumer, 'read_context', { id: created.id })).statusCode).toBe(404);
    const versions = await f.owner.query(
      'SELECT title,content,paths FROM app.record_versions WHERE record_id=$1 ORDER BY version',
      [created.id],
    );
    expect(JSON.stringify(versions.rows)).not.toContain(marker);
    const changes = await call(consumer, 'get_changes', { cursor: checkpoint });
    expect(changes.json().changes).toContainEqual({
      id: created.id,
      version: 2,
      event: 'invalidate',
    });
    await f.owner.query('BEGIN');
    try {
      await f.owner.query('SET LOCAL ROLE context_worker');
      await expect(
        f.owner.query('SELECT app.replay_deletion_ledger($1,$2)', [f.consumer, 100]),
      ).rejects.toThrow();
      await f.owner.query('ROLLBACK');
    } catch (error) {
      await f.owner.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  });
  it('enforces RLS without a principal and refuses direct credential reads', async () => {
    expect((await f.db.query('SELECT * FROM app.records')).rows).toEqual([]);
    await expect(f.db.query('SELECT token_hash FROM app.sessions')).rejects.toThrow();
    await expect(f.db.query('SELECT * FROM app.memberships')).rejects.toThrow();
  });
  it('returns an explicit sanitized outage error', async () => {
    const broken = await buildApp({
      publicUrl: `http://${host}`,
      db: {
        query: async () => {
          throw new Error('postgres://private:password@internal');
        },
        transaction: async () => {
          throw new Error('unreachable');
        },
        close: async () => {},
      },
    });
    const r = await broken.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/search_context`,
      headers: { host, authorization: `Bearer ${agent.token}` },
      payload: { query: 'Refund' },
    });
    expect(r.statusCode).toBe(503);
    expect(r.body).not.toContain('password');
    await broken.close();
  });
  it('validates deployment configuration without insecure production fallbacks', () => {
    const defaults = loadConfig({ PUBLIC_URL: 'http://127.0.0.1:3000', DATABASE_URL: 'db' });
    expect(defaults.rateLimit).toBe(1200);
    expect(defaults.sessionRateLimit).toBe(300);
    expect(defaults.dbPoolMax).toBe(10);
    expect(defaults.trustedProxyAddresses).toEqual([]);
    expect(
      loadConfig({
        PUBLIC_URL: 'http://127.0.0.1:3000',
        DATABASE_URL: 'db',
        RATE_LIMIT_IP_PER_MINUTE: '2400',
        RATE_LIMIT_SESSION_PER_MINUTE: '450',
      }),
    ).toMatchObject({ rateLimit: 2400, sessionRateLimit: 450 });
    expect(
      loadConfig({
        PUBLIC_URL: 'http://127.0.0.1:3000',
        DATABASE_URL: 'db',
        DB_POOL_MAX: '24',
      }).dbPoolMax,
    ).toBe(24);
    expect(() =>
      loadConfig({
        PUBLIC_URL: 'http://127.0.0.1:3000',
        DATABASE_URL: 'db',
        DB_POOL_MAX: '51',
      }),
    ).toThrow();
    expect(() =>
      loadConfig({
        PUBLIC_URL: 'http://127.0.0.1:3000',
        DATABASE_URL: 'db',
        RATE_LIMIT_SESSION_PER_MINUTE: '0',
      }),
    ).toThrow();
    expect(() =>
      loadConfig({
        NODE_ENV: 'production',
        PUBLIC_URL: 'http://127.0.0.1:3000',
        DATABASE_URL: 'db',
      }),
    ).toThrow();
    expect(() => loadConfig({ PUBLIC_URL: 'http://public.example', DATABASE_URL: 'db' })).toThrow();
    expect(() =>
      loadConfig({
        PUBLIC_URL: 'https://context.example',
        DATABASE_URL: 'db',
        NODE_ENV: 'production',
        DB_TLS: 'true',
        OIDC_ISSUER: 'http://identity.example',
      }),
    ).toThrow();
    expect(() =>
      loadConfig({ PUBLIC_URL: 'http://127.0.0.1:3000', DATABASE_URL: 'db' }),
    ).not.toThrow();
    expect(() =>
      loadConfig({
        PUBLIC_URL: 'http://127.0.0.1:3000',
        DATABASE_URL: 'db',
        OIDC_ISSUER: 'http://127.0.0.1:4444/tenant',
      }),
    ).not.toThrow();
  });

  it('does not disclose hidden activity through change pagination', async () => {
    const checkpoint = (await call(consumer, 'get_changes', {})).json();
    for (let i = 0; i < 3; i++) {
      expect((await call(agent, 'propose_context', candidate())).statusCode).toBe(200);
    }
    const response = (
      await call(consumer, 'get_changes', { cursor: checkpoint.cursor, limit: 1 })
    ).json();
    expect(response.changes).toEqual([]);
    expect(response.has_more).toBe(false);
    const created = (await call(agent, 'propose_context', candidate())).json();
    await call(reviewer, `records/${created.id}/review`, {
      expected_version: 1,
      state: 'accepted',
    });
    const accepted = (
      await call(consumer, 'get_changes', { cursor: response.cursor, limit: 1 })
    ).json();
    expect(accepted.changes).toEqual([{ id: created.id, version: 2, event: 'accepted' }]);
    expect(accepted.has_more).toBe(false);
  });

  it('rolls back content, receipt, event and revision if auditing fails', async () => {
    const before = (
      await f.owner.query('SELECT revision FROM app.projects WHERE id=$1', [f.project])
    ).rows;
    await f.owner
      .query(`CREATE FUNCTION app.test_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'private database diagnostic'; END; $$`);
    await f.owner.query(
      'CREATE TRIGGER test_audit_failure BEFORE INSERT ON app.audit_events FOR EACH ROW EXECUTE FUNCTION app.test_audit_failure()',
    );
    const body = candidate();
    try {
      const response = await call(agent, 'propose_context', body);
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain('private database');
      expect(
        (await f.owner.query('SELECT revision FROM app.projects WHERE id=$1', [f.project])).rows,
      ).toEqual(before);
      expect(
        (
          await f.owner.query('SELECT 1 FROM app.receipts WHERE idempotency_key=$1', [
            body.idempotency_key,
          ])
        ).rows,
      ).toEqual([]);
    } finally {
      await f.owner.query('DROP TRIGGER test_audit_failure ON app.audit_events');
      await f.owner.query('DROP FUNCTION app.test_audit_failure()');
    }
  });

  it('keeps tokens, content and detected values out of actual request logs', async () => {
    const lines: string[] = [];
    const logged = await buildApp({
      db: f.db,
      publicUrl: `http://${host}`,
      logger: true,
      logStream: {
        write: (line) => {
          lines.push(line);
        },
      },
    });
    const canary = 'AKIA' + 'L'.repeat(16);
    try {
      const response = await logged.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/propose_context`,
        headers: { host, authorization: `Bearer ${agent.token}` },
        payload: candidate({ content: canary }),
      });
      expect(response.statusCode).toBe(422);
      expect(lines.join('')).toContain('SENSITIVE_CONTENT_DETECTED');
      expect(lines.join('')).not.toContain(canary);
      expect(lines.join('')).not.toContain(agent.token);
      expect(lines.join('')).not.toContain('Refund creation contract');
    } finally {
      await logged.close();
    }
  });

  it('keeps database failure details out of HTTP responses and request logs', async () => {
    const lines: string[] = [];
    const failure = 'private database connection detail';
    const failingDb = {
      ...f.db,
      transaction: async () => {
        throw new Error(failure);
      },
      close: async () => {},
    };
    const logged = await buildApp({
      db: failingDb,
      publicUrl: `http://${host}`,
      logger: true,
      logStream: { write: (line) => lines.push(line) },
    });
    try {
      const response = await logged.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/get_context`,
        headers: { host, authorization: `Bearer ${agent.token}` },
        payload: { query: 'refund contract' },
      });
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain(failure);
      expect(lines.join('')).not.toContain(failure);
      expect(lines.join('')).not.toContain(agent.token);
    } finally {
      await logged.close();
    }
  });

  it('enforces the shared per-IP request quota', async () => {
    const hmacKey = Buffer.alloc(32, 21);
    const limited = await buildApp({
      db: f.db,
      publicUrl: `http://${host}`,
      rateLimitHmacKey: hmacKey,
      rateLimit: 2,
      sessionRateLimit: 10000,
    });
    const replica = await buildApp({
      db: f.db,
      publicUrl: `http://${host}`,
      rateLimitHmacKey: hmacKey,
      rateLimit: 2,
      sessionRateLimit: 10000,
    });
    try {
      const request = (app: typeof limited, authorization?: string) =>
        app.inject({
          method: 'POST',
          url: `/v1/projects/${agent.projectId}/search_context`,
          headers: {
            host,
            'content-type': 'application/json',
            ...(authorization ? { authorization } : {}),
          },
          payload: JSON.stringify({ query: 'refund' }),
        });
      expect((await request(limited, `Bearer ${agent.token}`)).statusCode).toBe(200);
      expect((await request(replica, `Bearer ${agent.token}`)).statusCode).toBe(200);
      expect((await request(limited, `Bearer ${agent.token}`)).statusCode).toBe(429);
      expect((await limited.inject({ url: '/health/live', headers: { host } })).statusCode).toBe(
        200,
      );
      expect((await limited.inject({ url: '/health/ready', headers: { host } })).statusCode).toBe(
        200,
      );
    } finally {
      await replica.close();
      await limited.close();
    }
  });
  it('trusts forwarded client IPs only from explicitly configured proxy addresses', async () => {
    const hmacKey = Buffer.alloc(32, 42);
    const limited = await buildApp({
      db: f.db,
      publicUrl: `http://${host}`,
      trustedProxyAddresses: ['127.0.0.1'],
      rateLimitHmacKey: hmacKey,
      rateLimit: 1,
      sessionRateLimit: 10000,
    });
    try {
      const request = (remoteAddress: string, forwardedFor: string) =>
        limited.inject({
          method: 'POST',
          url: `/v1/projects/${agent.projectId}/search_context`,
          remoteAddress,
          headers: {
            host,
            'x-forwarded-for': forwardedFor,
            authorization: `Bearer ${agent.token}`,
            'content-type': 'application/json',
          },
          payload: JSON.stringify({ query: 'refund' }),
        });
      expect((await request('203.0.113.9', '198.51.100.1')).statusCode).toBe(200);
      expect((await request('203.0.113.9', '198.51.100.2')).statusCode).toBe(429);
      expect((await request('127.0.0.1', '198.51.100.3')).statusCode).toBe(200);
      expect((await request('127.0.0.1', '198.51.100.4')).statusCode).toBe(200);
      const persistedIpKey = rateLimitDigest('1:60000:ip:203.0.113.9', hmacKey);
      const stored = await f.owner.query(
        'SELECT key_hash FROM app.rate_limit_buckets WHERE key_hash=$1',
        [persistedIpKey],
      );
      expect(stored.rows).toHaveLength(1);
      expect(persistedIpKey).not.toBe(tokenDigest('1:60000:ip:203.0.113.9'));
    } finally {
      await limited.close();
    }
  });
  it('applies a separate authenticated-session quota after successful authentication', async () => {
    const quotaSession = await f.session(agent.projectId);
    const teammate = await f.session(agent.projectId);
    const limited = await buildApp({
      db: f.db,
      publicUrl: `http://${host}`,
      rateLimit: 10000,
      sessionRateLimit: 1,
    });
    try {
      const request = (session: typeof agent) =>
        limited.inject({
          method: 'POST',
          url: `/v1/projects/${session.projectId}/search_context`,
          headers: {
            host,
            authorization: `Bearer ${session.token}`,
            'content-type': 'application/json',
          },
          payload: JSON.stringify({ query: 'refund' }),
        });
      expect((await request(quotaSession)).statusCode).toBe(200);
      expect((await request(quotaSession)).statusCode).toBe(429);
      expect((await request(teammate)).statusCode).toBe(200);
    } finally {
      await limited.close();
    }
  });
  it('keeps liveness independent of the database and reports readiness without details', async () => {
    const failingDb = {
      ...f.db,
      query: async () => {
        throw new Error('private database connection detail');
      },
      close: async () => {},
    };
    const unavailable = await buildApp({ db: failingDb, publicUrl: `http://${host}` });
    try {
      const live = await unavailable.inject({ url: '/health/live', headers: { host } });
      expect(live.statusCode).toBe(200);
      const response = await unavailable.inject({ url: '/health/ready', headers: { host } });
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain('private database connection detail');
      expect(response.json()).toEqual({ status: 'unavailable' });
    } finally {
      await unavailable.close();
    }
  });
  it('keeps traffic unready when the database has not reached the required schema level', async () => {
    const incompleteDb = {
      ...f.db,
      query: async () => ({ rows: [{ ready: false }] }),
      close: async () => {},
    };
    const appWithOldSchema = await buildApp({ db: incompleteDb, publicUrl: `http://${host}` });
    try {
      const response = await appWithOldSchema.inject({
        url: '/health/ready',
        headers: { host },
      });
      expect(response.statusCode).toBe(503);
      expect(response.json()).toEqual({ status: 'unavailable' });
    } finally {
      await appWithOldSchema.close();
    }
  });
});
