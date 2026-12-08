import { createHash } from 'node:crypto';
import pg from 'pg';
import { GitLabConnector, GitLabProviderError } from '../../../packages/connectors/src/index.js';
import {
  decryptSourceSecret,
  parseSensitiveTokenPrefixes,
  parseSourceEncryptionKey,
  type EncryptedSecret,
} from '../../../packages/security/src/index.js';
import { readContextCredential, readPrivateFile } from './credential.js';
import { loadWorkerSettings, type WorkerSettings } from './config.js';

type WorkerCode =
  | 'provider_unavailable'
  | 'source_unavailable'
  | 'invalid_provider_response'
  | 'permission_denied'
  | 'content_rejected'
  | 'security_scan_unavailable'
  | 'candidate_too_large'
  | 'fetch_incomplete';

class WorkerFailure extends Error {
  constructor(readonly code: WorkerCode) {
    super(code);
  }
}

type Delivery = Readonly<{
  source_id: string;
  delivery_id: string;
  project_id: string;
  source_ref: string;
  commit_sha: string;
  branch_ref: string;
  lease_token: string;
}>;

function log(event: string, fields: Record<string, string | number> = {}): void {
  process.stdout.write(`${JSON.stringify({ event, ...fields })}\n`);
}

function requireHttpsOrLoopback(value: string, label: string): URL {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error(`${label} must use HTTPS without embedded credentials`);
  return url;
}

async function buildPool(settings: WorkerSettings): Promise<pg.Pool> {
  const databaseUrl = new URL(settings.WORKER_DATABASE_URL);
  if (databaseUrl.search) throw new Error('Worker database URL query options are unsupported');
  const tls = settings.DB_TLS === 'true';
  if (settings.NODE_ENV === 'production' && !tls)
    throw new Error('Verified database TLS is required for the worker');
  const ca = settings.DB_CA_FILE
    ? new TextDecoder('utf-8', { fatal: true }).decode(
        await readPrivateFile(settings.DB_CA_FILE, 1_048_576),
      )
    : undefined;
  const pool = new pg.Pool({
    connectionString: settings.WORKER_DATABASE_URL,
    max: settings.WORKER_CONCURRENCY,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 10000,
    ssl: tls
      ? {
          rejectUnauthorized: true,
          ...(ca ? { ca } : {}),
        }
      : false,
  });
  // A dead idle connection can arrive during database failover or shutdown.
  // Active queries still reject and enter the worker retry path; never log driver errors.
  pool.on('error', () => undefined);
  return pool;
}

async function withWorkerRole<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let roleSet = false;
  try {
    await client.query('SET ROLE context_worker');
    roleSet = true;
    const role = await client.query<{
      current_user: string;
      session_user: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      member: boolean;
    }>(
      `SELECT current_user,session_user,r.rolsuper,r.rolbypassrls,
        pg_has_role(session_user,'context_worker','MEMBER') AS member
       FROM pg_roles r WHERE r.rolname=session_user`,
    );
    const identity = role.rows[0];
    if (
      identity?.current_user !== 'context_worker' ||
      identity.rolsuper ||
      identity.rolbypassrls ||
      !identity.member
    )
      throw new Error('Worker database identity is not least-privileged');
    return await fn(client);
  } finally {
    if (roleSet) {
      try {
        await client.query('RESET ROLE');
        client.release();
      } catch {
        client.release(true);
      }
    } else client.release(true);
  }
}

function mapHttpFailure(status: number): WorkerCode {
  if (status === 401 || status === 403) return 'permission_denied';
  if (status === 404) return 'source_unavailable';
  if (status === 422) return 'content_rejected';
  if (status === 429 || status >= 500) return 'provider_unavailable';
  return 'invalid_provider_response';
}

async function publishCandidate(
  apiUrl: URL,
  projectId: string,
  token: string,
  delivery: Pick<Delivery, 'source_id' | 'commit_sha'>,
  file: {
    path: string;
    content: string;
    contentSha256: string;
  },
): Promise<void> {
  const kind = /(?:openapi|swagger)(?:\.[^/]+)?\.(?:json|ya?ml)$/i.test(file.path)
    ? 'api_contract'
    : 'component_contract';
  const idempotencyKey = createHash('sha256')
    .update(`${delivery.source_id}\0${file.path}\0${file.contentSha256}`)
    .digest('hex');
  const body = {
    source_id: delivery.source_id,
    commit_sha: delivery.commit_sha,
    source_path: file.path,
    content_sha256: file.contentSha256,
    idempotency_key: idempotencyKey,
    kind,
    title: `${kind === 'api_contract' ? 'API' : 'Component'} candidate: ${file.path}`.slice(0, 160),
    content: file.content,
  };
  let response: Response;
  try {
    response = await fetch(new URL(`/v1/projects/${projectId}/source-candidates`, apiUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new WorkerFailure('provider_unavailable');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new WorkerFailure(mapHttpFailure(response.status));
  }
  await response.body?.cancel();
}

async function removeSourcePath(
  apiUrl: URL,
  projectId: string,
  token: string,
  delivery: Pick<Delivery, 'source_id' | 'commit_sha'>,
  sourcePath: string,
): Promise<void> {
  const idempotencyKey = createHash('sha256')
    .update(`${delivery.source_id}\0${delivery.commit_sha}\0${sourcePath}\0removed`)
    .digest('hex');
  let response: Response;
  try {
    response = await fetch(new URL(`/v1/projects/${projectId}/source-path-removals`, apiUrl), {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        source_id: delivery.source_id,
        commit_sha: delivery.commit_sha,
        source_path: sourcePath,
        idempotency_key: idempotencyKey,
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
  } catch {
    throw new WorkerFailure('provider_unavailable');
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new WorkerFailure(mapHttpFailure(response.status));
  }
  await response.body?.cancel();
}

async function claim(pool: pg.Pool, projectId: string): Promise<Delivery | undefined> {
  return withWorkerRole(pool, async (client) => {
    const result = await client.query<Delivery>(
      'SELECT * FROM app.claim_gitlab_deliveries($1,$2,$3)',
      [projectId, 1, 600],
    );
    return result.rows[0];
  });
}

async function dispatchContextFanout(pool: pg.Pool, projectId: string): Promise<number> {
  return withWorkerRole(pool, async (client) => {
    const result = await client.query<{ dispatched: number }>(
      'SELECT app.worker_dispatch_context_fanout($1,$2,$3) AS dispatched',
      [projectId, 5, 50],
    );
    return Number(result.rows[0]?.dispatched ?? 0);
  });
}

async function purgeExpired(pool: pg.Pool, projectId: string): Promise<number> {
  return withWorkerRole(pool, async (client) => {
    const result = await client.query<{ purged: number }>(
      'SELECT app.purge_expired_context($1,$2) AS purged',
      [projectId, 100],
    );
    return Number(result.rows[0]?.purged ?? 0);
  });
}

async function purgeEphemeralProjectData(
  pool: pg.Pool,
  projectId: string,
): Promise<{
  receipts: number;
  cursors: number;
  workLeases: number;
  changes: number;
  feedback: number;
  lifecycleTasks: number;
}> {
  return withWorkerRole(pool, async (client) => {
    const result = await client.query<{
      receipts_deleted: number;
      cursors_deleted: number;
      work_deleted: number;
      changes_deleted: number;
      feedback_deleted: number;
    }>('SELECT * FROM app.purge_ephemeral_project_data($1,$2)', [projectId, 100]);
    const counts = result.rows[0];
    const lifecycle = await client.query<{ removed: number }>(
      'SELECT app.purge_lifecycle_tasks($1,$2) AS removed',
      [projectId, 100],
    );
    return {
      receipts: Number(counts?.receipts_deleted ?? 0),
      cursors: Number(counts?.cursors_deleted ?? 0),
      workLeases: Number(counts?.work_deleted ?? 0),
      changes: Number(counts?.changes_deleted ?? 0),
      feedback: Number(counts?.feedback_deleted ?? 0),
      lifecycleTasks: Number(lifecycle.rows[0]?.removed ?? 0),
    };
  });
}

async function replayDeletionLedger(pool: pg.Pool, projectId: string): Promise<number> {
  return withWorkerRole(pool, async (client) => {
    const result = await client.query<{ replayed: number }>(
      'SELECT app.replay_deletion_ledger($1,$2) AS replayed',
      [projectId, 100],
    );
    return Number(result.rows[0]?.replayed ?? 0);
  });
}

async function listGitLabSources(
  pool: pg.Pool,
): Promise<Array<{ source_id: string; source_ref: string }>> {
  return withWorkerRole(pool, async (client) => {
    const result = await client.query<{ source_id: string; source_ref: string }>(
      'SELECT * FROM app.worker_gitlab_sources()',
    );
    if (result.rows.length > 100) throw new WorkerFailure('fetch_incomplete');
    return result.rows;
  });
}

type GitLabAclInput = {
  source_id: string;
  source_ref: string;
  subject_id: string;
  gitlab_user_id: string | null;
  acl_generation: string;
};

async function reconcileGitLabAcl(input: {
  pool: pg.Pool;
  providerEncryptionKey: Buffer;
  connector: GitLabConnector;
}): Promise<void> {
  const rows = await withWorkerRole(input.pool, async (client) => {
    const result = await client.query<GitLabAclInput>(
      'SELECT * FROM app.worker_gitlab_acl_inputs()',
    );
    if (result.rows.length > 1000) throw new WorkerFailure('fetch_incomplete');
    return result.rows;
  });
  const groups = new Map<
    string,
    { sourceRef: string; ids: Set<number>; invalid: boolean; generation: string }
  >();
  for (const row of rows) {
    const group = groups.get(row.source_id) ?? {
      sourceRef: row.source_ref,
      ids: new Set<number>(),
      invalid: false,
      generation: row.acl_generation,
    };
    if (group.generation !== row.acl_generation) group.invalid = true;
    if (!row.gitlab_user_id || !/^[1-9][0-9]{0,18}$/.test(row.gitlab_user_id)) {
      group.invalid = true;
    } else {
      const userId = Number(row.gitlab_user_id);
      if (!Number.isSafeInteger(userId)) group.invalid = true;
      else group.ids.add(userId);
    }
    groups.set(row.source_id, group);
  }
  for (const [sourceId, group] of groups) {
    let authorized = false;
    try {
      if (!group.invalid && group.ids.size > 0) {
        const token = await getProviderToken(input.pool, sourceId, input.providerEncryptionKey);
        const readable = await input.connector.listReadablePrivateProjectMemberIds({
          sourceRef: group.sourceRef,
          token,
        });
        authorized = [...group.ids].every((userId) => readable.has(userId));
      }
    } catch {
      // Provider outages and malformed ACL responses revoke freshness, fail closed.
    }
    const applied = await withWorkerRole(input.pool, async (client) => {
      const result = await client.query<{ worker_set_gitlab_acl: boolean }>(
        'SELECT app.worker_set_gitlab_acl($1,$2,$3) AS worker_set_gitlab_acl',
        [sourceId, group.generation, authorized],
      );
      return result.rows[0]?.worker_set_gitlab_acl === true;
    });
    log('gitlab_acl_reconciliation_completed', {
      source_id: sourceId,
      applied: applied ? 'true' : 'false',
      authorized: authorized && applied ? 'true' : 'false',
    });
  }
}

async function listSourcePaths(
  pool: pg.Pool,
  sourceId: string,
): Promise<Array<{ path: string; contentSha256: string | null; commitSha: string | null }>> {
  return withWorkerRole(pool, async (client) => {
    const result = await client.query<{
      source_path: string;
      content_sha256: string | null;
      commit_sha: string | null;
    }>('SELECT * FROM app.worker_gitlab_source_paths($1)', [sourceId]);
    if (result.rows.length > 200) throw new WorkerFailure('fetch_incomplete');
    return result.rows.map((row) => ({
      path: row.source_path,
      contentSha256: row.content_sha256,
      commitSha: row.commit_sha,
    }));
  });
}

async function recordGitLabSnapshot(
  pool: pg.Pool,
  sourceId: string,
  headSha: string | null,
): Promise<void> {
  const noDefaultBranch = headSha === null;
  const recorded = await withWorkerRole(pool, async (client) => {
    const result = await client.query<{ worker_record_gitlab_snapshot: boolean }>(
      'SELECT app.worker_record_gitlab_snapshot($1,$2,$3) AS worker_record_gitlab_snapshot',
      [sourceId, headSha, noDefaultBranch],
    );
    return result.rows[0]?.worker_record_gitlab_snapshot === true;
  });
  if (!recorded) throw new WorkerFailure('source_unavailable');
}

async function reconcileGitLabSource(input: {
  pool: pg.Pool;
  projectId: string;
  publisherToken: string;
  providerEncryptionKey: Buffer;
  apiUrl: URL;
  connector: GitLabConnector;
  source: { source_id: string; source_ref: string };
}): Promise<void> {
  const knownPaths = await listSourcePaths(input.pool, input.source.source_id);
  const providerToken = await getProviderToken(
    input.pool,
    input.source.source_id,
    input.providerEncryptionKey,
  );
  const snapshot = await input.connector.fetchCurrentContracts({
    sourceRef: input.source.source_ref,
    token: providerToken,
    knownPaths,
  });
  if (snapshot.skippedReason === 'no_default_branch') {
    if (knownPaths.some((item) => !item.commitSha || !/^[a-f0-9]{40,64}$/.test(item.commitSha)))
      throw new WorkerFailure('fetch_incomplete');
    let removed = 0;
    for (const item of knownPaths) {
      await removeSourcePath(
        input.apiUrl,
        input.projectId,
        input.publisherToken,
        { source_id: input.source.source_id, commit_sha: item.commitSha! },
        item.path,
      );
      removed++;
    }
    await recordGitLabSnapshot(input.pool, input.source.source_id, null);
    log('source_reconciliation_completed', {
      source_id: input.source.source_id,
      proposals: 0,
      path_removal_requests: removed,
      reason: 'no_default_branch',
    });
    return;
  }
  if (snapshot.skippedReason || snapshot.truncated) {
    log('source_reconciliation_skipped', {
      source_id: input.source.source_id,
      reason: snapshot.skippedReason ?? 'snapshot_truncated',
    });
    return;
  }
  if (snapshot.projectId <= 0 || snapshot.commitSha === '0'.repeat(40))
    throw new WorkerFailure('invalid_provider_response');
  const source = { source_id: input.source.source_id, commit_sha: snapshot.commitSha };
  let published = 0;
  let removed = 0;
  for (const file of snapshot.files) {
    if (Buffer.byteLength(file.content, 'utf8') > 9000)
      throw new WorkerFailure('candidate_too_large');
    await publishCandidate(input.apiUrl, input.projectId, input.publisherToken, source, file);
    published++;
  }
  for (const path of snapshot.removedPaths) {
    await removeSourcePath(input.apiUrl, input.projectId, input.publisherToken, source, path);
    removed++;
  }
  await recordGitLabSnapshot(input.pool, input.source.source_id, snapshot.commitSha);
  log('source_reconciliation_completed', {
    source_id: input.source.source_id,
    proposals: published,
    path_removal_requests: removed,
  });
}

async function reconcileGitLabSources(input: {
  pool: pg.Pool;
  projectId: string;
  publisherToken: string;
  providerEncryptionKey: Buffer;
  apiUrl: URL;
  connector: GitLabConnector;
}): Promise<void> {
  const sources = await listGitLabSources(input.pool);
  if (sources.length > 100) throw new WorkerFailure('fetch_incomplete');
  for (const source of sources) {
    await reconcileGitLabSource({ ...input, source });
  }
}

async function projectRecoveryReady(pool: pg.Pool, projectId: string): Promise<boolean> {
  return withWorkerRole(pool, async (client) => {
    const result = await client.query<{ ready: boolean }>(
      'SELECT app.project_recovery_ready($1) AS ready',
      [projectId],
    );
    return result.rows[0]?.ready === true;
  });
}

async function getProviderToken(
  pool: pg.Pool,
  sourceId: string,
  encryptionKey: Uint8Array,
): Promise<string> {
  const envelope = await withWorkerRole(pool, async (client) => {
    const result = await client.query<{
      nonce: Buffer;
      ciphertext: Buffer;
      auth_tag: Buffer;
    }>('SELECT * FROM app.source_provider_credential($1)', [sourceId]);
    return result.rows[0];
  });
  if (!envelope) throw new WorkerFailure('source_unavailable');
  const token = decryptSourceSecret(
    {
      nonce: envelope.nonce,
      ciphertext: envelope.ciphertext,
      tag: envelope.auth_tag,
    } satisfies EncryptedSecret,
    encryptionKey,
  ).toString('utf8');
  if (!/^[\x21-\x7e]{8,8192}$/.test(token)) throw new WorkerFailure('source_unavailable');
  return token;
}

async function finish(
  pool: pg.Pool,
  delivery: Delivery,
  succeeded: boolean,
  code?: WorkerCode,
): Promise<boolean> {
  return withWorkerRole(pool, async (client) => {
    const result = await client.query<{ finished: boolean }>(
      'SELECT app.finish_gitlab_delivery($1,$2,$3,$4,$5) AS finished',
      [delivery.source_id, delivery.delivery_id, delivery.lease_token, succeeded, code ?? null],
    );
    return result.rows[0]?.finished === true;
  });
}

async function processDelivery(input: {
  pool: pg.Pool;
  projectId: string;
  publisherToken: string;
  providerEncryptionKey: Buffer;
  apiUrl: URL;
  connector: GitLabConnector;
  delivery: Delivery;
}): Promise<void> {
  const { delivery } = input;
  let published = 0;
  let removed = 0;
  try {
    if (delivery.project_id !== input.projectId)
      throw new WorkerFailure('invalid_provider_response');
    const providerToken = await getProviderToken(
      input.pool,
      delivery.source_id,
      input.providerEncryptionKey,
    );
    const candidates = await input.connector.fetchChangedContracts({
      sourceRef: delivery.source_ref,
      commitSha: delivery.commit_sha,
      branchRef: delivery.branch_ref,
      token: providerToken,
    });
    if (candidates.skippedReason) {
      const finished = await finish(input.pool, delivery, true);
      log(finished ? 'delivery_skipped' : 'delivery_lease_lost', {
        source_id: delivery.source_id,
        delivery_id: delivery.delivery_id,
        ...(finished ? { reason: candidates.skippedReason } : {}),
      });
      return;
    }
    if (candidates.truncated) throw new WorkerFailure('fetch_incomplete');
    if (candidates.files.some((file) => Buffer.byteLength(file.content, 'utf8') > 9000))
      throw new WorkerFailure('candidate_too_large');
    for (const file of candidates.files) {
      await publishCandidate(input.apiUrl, input.projectId, input.publisherToken, delivery, file);
      published++;
    }
    for (const path of candidates.removedPaths) {
      await removeSourcePath(input.apiUrl, input.projectId, input.publisherToken, delivery, path);
      removed++;
    }
    if (!(await finish(input.pool, delivery, true))) {
      log('delivery_lease_lost', {
        source_id: delivery.source_id,
        delivery_id: delivery.delivery_id,
      });
      return;
    }
    log('delivery_processed', {
      source_id: delivery.source_id,
      delivery_id: delivery.delivery_id,
      proposals: published,
      path_removal_requests: removed,
    });
  } catch (error) {
    const code =
      error instanceof WorkerFailure
        ? error.code
        : error instanceof GitLabProviderError
          ? error.code
          : 'provider_unavailable';
    try {
      const recorded = await finish(input.pool, delivery, false, code);
      log(recorded ? 'delivery_failed' : 'delivery_lease_lost', {
        source_id: delivery.source_id,
        delivery_id: delivery.delivery_id,
        code,
        proposals: published,
        path_removal_requests: removed,
      });
    } catch {
      log('delivery_state_unavailable', {
        source_id: delivery.source_id,
        delivery_id: delivery.delivery_id,
      });
    }
  }
}

async function run(): Promise<void> {
  const settings = await loadWorkerSettings();
  parseSensitiveTokenPrefixes(settings.ORG_SECRET_PREFIXES);
  const gitlabUrl = requireHttpsOrLoopback(settings.GITLAB_API_URL, 'GitLab API URL');
  const apiUrl = requireHttpsOrLoopback(settings.CONTEXT_API_URL, 'Context API URL');
  const credentialPath = settings.WORKER_CONTEXT_CREDENTIAL_FILE;
  await readContextCredential(credentialPath, settings.WORKER_PROJECT_ID);
  const providerEncryptionKey = parseSourceEncryptionKey(
    (await readPrivateFile(settings.PROVIDER_CREDENTIAL_KEY_FILE, 128)).toString('ascii').trimEnd(),
  );
  const pool = await buildPool(settings);
  try {
    const connector = new GitLabConnector(gitlabUrl.href);
    let stopping = false;
    process.once('SIGINT', () => {
      stopping = true;
    });
    process.once('SIGTERM', () => {
      stopping = true;
    });
    await withWorkerRole(pool, async () => undefined);
    const binding = await withWorkerRole(pool, async (client) => {
      const result = await client.query<{ project_id: string | null }>(
        'SELECT app.worker_active_project() AS project_id',
      );
      return result.rows[0]?.project_id;
    });
    if (binding !== settings.WORKER_PROJECT_ID)
      throw new Error('Worker database login is not bound to the configured project');
    log('worker_started', {
      project_id: settings.WORKER_PROJECT_ID,
      concurrency: settings.WORKER_CONCURRENCY,
    });
    let nextRetentionSweep = 0;
    let nextSourceReconciliation = Date.now() + 30000;
    let nextGitLabAclReconciliation = 0;
    let fanoutBacklogObserved = false;
    let lastFanoutBacklogLog = 0;
    const loops = Array.from({ length: settings.WORKER_CONCURRENCY }, async () => {
      while (!stopping) {
        try {
          if (Date.now() >= nextRetentionSweep) {
            nextRetentionSweep = Date.now() + 60000;
            try {
              const replayed = await replayDeletionLedger(pool, settings.WORKER_PROJECT_ID);
              log('deletion_replay_completed', {
                project_id: settings.WORKER_PROJECT_ID,
                records: replayed,
              });
              if (replayed === 100) nextRetentionSweep = Date.now();
              const purged = await purgeExpired(pool, settings.WORKER_PROJECT_ID);
              log('retention_sweep_completed', {
                project_id: settings.WORKER_PROJECT_ID,
                records: purged,
              });
              const ephemeral = await purgeEphemeralProjectData(pool, settings.WORKER_PROJECT_ID);
              const ephemeralTotal =
                ephemeral.receipts +
                ephemeral.cursors +
                ephemeral.workLeases +
                ephemeral.changes +
                ephemeral.feedback +
                ephemeral.lifecycleTasks;
              log('ephemeral_retention_sweep_completed', {
                project_id: settings.WORKER_PROJECT_ID,
                ...ephemeral,
              });
              if (purged === 100 || ephemeralTotal >= 100) nextRetentionSweep = Date.now();
            } catch (error) {
              nextRetentionSweep = Date.now() + 5000;
              throw error;
            }
          }
          if (!(await projectRecoveryReady(pool, settings.WORKER_PROJECT_ID))) {
            await new Promise((resolveDelay) => setTimeout(resolveDelay, 1000));
            continue;
          }
          const fanoutDispatched = await dispatchContextFanout(pool, settings.WORKER_PROJECT_ID);
          if (fanoutDispatched > 0 || fanoutBacklogObserved) {
            const backlog = await pool.query<{
              pending_events: number;
              backlog_capped: boolean;
              oldest_pending_seconds: number;
            }>('SELECT * FROM app.worker_context_fanout_backlog($1)', [settings.WORKER_PROJECT_ID]);
            const state = backlog.rows[0];
            if (state && (state.pending_events > 0 || fanoutBacklogObserved)) {
              fanoutBacklogObserved = state.pending_events > 0;
              if (Date.now() - lastFanoutBacklogLog >= 30000 || !fanoutBacklogObserved) {
                lastFanoutBacklogLog = Date.now();
                log(fanoutBacklogObserved ? 'context_fanout_backlog' : 'context_fanout_drained', {
                  project_id: settings.WORKER_PROJECT_ID,
                  pending_events: state.pending_events,
                  backlog_capped: state.backlog_capped ? 1 : 0,
                  oldest_pending_seconds: state.oldest_pending_seconds,
                });
              }
            }
          }
          if (settings.WORKER_CONCURRENCY === 1 && Date.now() >= nextGitLabAclReconciliation) {
            nextGitLabAclReconciliation = Date.now() + 5 * 60 * 1000;
            try {
              await reconcileGitLabAcl({ pool, providerEncryptionKey, connector });
            } catch {
              nextGitLabAclReconciliation = Date.now() + 30 * 1000;
              log('gitlab_acl_reconciliation_failed', { project_id: settings.WORKER_PROJECT_ID });
            }
          }
          const credential = await readContextCredential(
            credentialPath,
            settings.WORKER_PROJECT_ID,
          );
          if (credential.expiresAt - Date.now() < 60000) {
            log('worker_context_credential_expiring', { project_id: settings.WORKER_PROJECT_ID });
            stopping = true;
            break;
          }
          const delivery = await claim(pool, settings.WORKER_PROJECT_ID);
          if (delivery) {
            await processDelivery({
              pool,
              projectId: settings.WORKER_PROJECT_ID,
              publisherToken: credential.token,
              providerEncryptionKey,
              apiUrl,
              connector,
              delivery,
            });
            continue;
          }
          if (settings.WORKER_CONCURRENCY === 1 && Date.now() >= nextSourceReconciliation) {
            nextSourceReconciliation = Date.now() + 30 * 60 * 1000;
            try {
              await reconcileGitLabSources({
                pool,
                projectId: settings.WORKER_PROJECT_ID,
                publisherToken: credential.token,
                providerEncryptionKey,
                apiUrl,
                connector,
              });
            } catch (error) {
              nextSourceReconciliation = Date.now() + 5 * 60 * 1000;
              log('source_reconciliation_failed', {
                project_id: settings.WORKER_PROJECT_ID,
                code:
                  error instanceof WorkerFailure
                    ? error.code
                    : error instanceof GitLabProviderError
                      ? error.code
                      : 'provider_unavailable',
              });
            }
          }
          if (!delivery) {
            if (fanoutDispatched === 0)
              await new Promise((resolveDelay) => setTimeout(resolveDelay, 1000));
            continue;
          }
        } catch {
          log('worker_poll_failed');
          await new Promise((resolveDelay) => setTimeout(resolveDelay, 2000));
        }
      }
    });
    await Promise.all(loops);
    log('worker_stopped', { project_id: settings.WORKER_PROJECT_ID });
  } finally {
    await pool.end();
  }
}

run().catch(() => {
  process.stderr.write(
    'Worker startup failed; verify project, database role, endpoint, and secret files.\n',
  );
  process.exitCode = 1;
});
