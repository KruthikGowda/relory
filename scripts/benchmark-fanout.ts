import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import pg from 'pg';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from '../tests/helpers.js';

const sampleCount = Number(process.env.FANOUT_BENCH_SAMPLES ?? 20);
const concurrency = Number(process.env.FANOUT_BENCH_CONCURRENCY ?? 8);
const requestedCounts = (process.env.FANOUT_BENCH_COUNTS ?? '0,1,10,99,100,500')
  .split(',')
  .map(Number);
let stage = 'configuration';

function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0;
}

async function main(): Promise<void> {
  if (
    !Number.isInteger(sampleCount) ||
    sampleCount < 5 ||
    sampleCount > 200 ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > 32 ||
    requestedCounts.length === 0 ||
    requestedCounts.some((count) => !Number.isInteger(count) || count < 0 || count > 2000)
  )
    throw new Error('Invalid synthetic fanout benchmark configuration');

  const fanoutCounts = [...new Set(requestedCounts)].sort((a, b) => a - b);
  stage = 'fixture setup';
  const f = await fixture();
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let workerPool: pg.Pool | undefined;
  let workerRole: string | undefined;
  let workerRoleCreated = false;
  try {
    const session = await f.session();
    const sourceSession = await f.session(f.project, ['context:read', 'context:publish'], true);
    const sourceId = randomUUID();
    const sourceContent = 'export interface BenchmarkProps { value: string; }';
    const sourceContentHash = createHash('sha256').update(sourceContent).digest('hex');
    await f.owner.query(
      `INSERT INTO app.source_registry(
        id,organization_id,project_id,source_type,source_ref,
        webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag,
        all_project_members_authorized,gitlab_acl_authorized,gitlab_acl_checked_at
      ) VALUES($1,$2,$3,'gitlab_project','synthetic/fanout-benchmark',
        decode(repeat('00',32),'hex'),decode(repeat('00',12),'hex'),decode(repeat('00',16),'hex'),
        true,true,clock_timestamp())`,
      [sourceId, f.org, f.project],
    );
    const consumers = Array.from({ length: Math.max(...fanoutCounts) }, () => randomUUID());
    if (consumers.length) {
      await f.owner.query(
        `INSERT INTO app.projects(id,organization_id,name)
         SELECT id,$1,'Synthetic fanout consumer'
         FROM unnest($2::uuid[]) AS input(id)`,
        [f.org, consumers],
      );
    }
    await f.owner.query(
      'UPDATE app.projects SET share_reusable_context=true,share_contracts=true,share_agent_contracts=true WHERE id=$1',
      [f.project],
    );
    if (process.env.TEST_POSTGRES_URL) {
      stage = 'worker-role setup';
      workerRole = `ctx_bench_${randomUUID().replaceAll('-', '')}`;
      const workerPassword = randomUUID() + randomUUID();
      stage = 'worker-role creation';
      await f.owner.query(
        `CREATE ROLE ${workerRole} LOGIN PASSWORD '${workerPassword}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`,
      );
      workerRoleCreated = true;
      stage = 'worker-role grant';
      await f.owner.query(`GRANT context_worker TO ${workerRole}`);
      stage = 'worker-project binding';
      await f.owner.query(
        'INSERT INTO app.worker_project_bindings(login_role,organization_id,project_id) VALUES($1,$2,$3)',
        [workerRole, f.org, f.project],
      );
      stage = 'worker connection setup';
      const workerUrl = new URL(process.env.TEST_POSTGRES_URL);
      const currentDatabase = await f.owner.query('SELECT current_database() AS name');
      workerUrl.pathname = `/${currentDatabase.rows[0]!.name as string}`;
      workerUrl.username = workerRole;
      workerUrl.password = workerPassword;
      workerPool = new pg.Pool({
        connectionString: workerUrl.toString(),
        max: 1,
        connectionTimeoutMillis: 5000,
        statement_timeout: 10000,
      });
      workerPool.on('error', () => undefined);
    }
    stage = 'API setup';
    app = await buildApp({
      db: f.db,
      publicUrl: 'http://127.0.0.1:3022',
      rateLimit: 100000,
      sessionRateLimit: 100000,
    });
    const requestReusable = (key: string) =>
      app!.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/propose_context`,
        headers: {
          host: '127.0.0.1:3022',
          authorization: `Bearer ${session.token}`,
          'content-type': 'application/json',
        },
        payload: {
          idempotency_key: key,
          kind: 'convention',
          title: `Synthetic fanout benchmark ${key}`,
          content: 'Use a stable project contract and validate compatibility before sharing.',
          reusable: true,
        },
      });
    const requestSourceContract = (key: string) =>
      app!.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/source-candidates`,
        headers: {
          host: '127.0.0.1:3022',
          authorization: `Bearer ${sourceSession.token}`,
          'content-type': 'application/json',
        },
        payload: {
          source_id: sourceId,
          commit_sha: 'a'.repeat(40),
          source_path: `packages/Bench${key.replaceAll('-', '')}.d.ts`,
          content_sha256: sourceContentHash,
          idempotency_key: key,
          kind: 'component_contract',
          title: `Synthetic source contract ${key}`,
          content: sourceContent,
        },
      });
    const requestAgentContract = (key: string) =>
      app!.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/propose_context`,
        headers: {
          host: '127.0.0.1:3022',
          authorization: `Bearer ${session.token}`,
          'content-type': 'application/json',
        },
        payload: {
          idempotency_key: key,
          kind: 'component_contract',
          title: `Synthetic agent contract ${key}`,
          content: sourceContent,
          paths: ['packages/benchmark/BenchmarkProps.d.ts'],
          reusable: true,
        },
      });

    const results: Array<Record<string, number | string>> = [];
    for (const count of fanoutCounts) {
      stage = `dependency setup at ${count}`;
      await f.owner.query('DELETE FROM app.dependencies WHERE provider_project_id=$1', [f.project]);
      if (count) {
        await f.owner.query(
          `INSERT INTO app.dependencies(organization_id,consumer_project_id,provider_project_id)
           SELECT $1,consumer_id,$2 FROM unnest($3::uuid[]) AS input(consumer_id)`,
          [f.org, f.project, consumers.slice(0, count)],
        );
      }
      for (let index = 0; index < 3; index++) {
        const response = await requestReusable(randomUUID());
        if (response.statusCode < 200 || response.statusCode >= 300)
          throw new Error(`Synthetic warmup rejected at fanout ${count}`);
        const sourceResponse = await requestSourceContract(randomUUID());
        if (sourceResponse.statusCode < 200 || sourceResponse.statusCode >= 300)
          throw new Error(`Synthetic source warmup rejected at fanout ${count}`);
        const agentResponse = await requestAgentContract(randomUUID());
        if (agentResponse.statusCode < 200 || agentResponse.statusCode >= 300)
          throw new Error(`Synthetic agent-contract warmup rejected at fanout ${count}`);
      }
      await f.owner.query('DELETE FROM app.context_change_fanout_outbox WHERE project_id=$1', [
        f.project,
      ]);

      for (const [mode, makeRequest] of [
        ['reusable_decision_sync', requestReusable],
        ['source_contract_policy', requestSourceContract],
        ['agent_contract_policy', requestAgentContract],
      ] as const) {
        stage = `${mode} measurement at ${count}`;
        const latencies: number[] = [];
        let nextIndex = 0;
        const publishSamples = async () => {
          while (nextIndex < sampleCount) {
            nextIndex++;
            const key = randomUUID();
            const start = performance.now();
            const response = await makeRequest(key);
            latencies.push(performance.now() - start);
            if (response.statusCode < 200 || response.statusCode >= 300)
              throw new Error(`Synthetic ${mode} publish rejected at fanout ${count}`);
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(concurrency, sampleCount) }, () => publishSamples()),
        );
        latencies.sort((a, b) => a - b);
        const summary: Record<string, number | string> = {
          mode,
          dependent_projects: count,
          measured_publishes: sampleCount,
          concurrent_publishes: concurrency,
          p50_ms: Number(percentile(latencies, 0.5).toFixed(2)),
          p95_ms: Number(percentile(latencies, 0.95).toFixed(2)),
          p99_ms: Number(percentile(latencies, 0.99).toFixed(2)),
        };
        if (mode === 'source_contract_policy' || mode === 'agent_contract_policy') {
          const queued = await f.owner.query(
            'SELECT count(*)::integer AS count FROM app.context_change_fanout_outbox WHERE project_id=$1',
            [f.project],
          );
          const queuedEvents = Number(
            (queued.rows[0] as { count?: number } | undefined)?.count ?? 0,
          );
          summary.queued_events = queuedEvents;
          const expectedQueued = count >= 100 ? sampleCount : 0;
          if (queuedEvents !== expectedQueued)
            throw new Error(
              `${mode} outbox benchmark queued ${queuedEvents} events; expected ${expectedQueued} at fanout ${count}`,
            );
          if (queuedEvents && workerPool) {
            const worker = await workerPool.connect();
            const drainStart = performance.now();
            let dispatchCalls = 0;
            let dispatchedConsumers = 0;
            try {
              await worker.query('SET ROLE context_worker');
              while (true) {
                dispatchCalls++;
                const result = await worker.query<{ dispatched: number }>(
                  'SELECT app.worker_dispatch_context_fanout($1,5,50) AS dispatched',
                  [f.project],
                );
                dispatchedConsumers += Number(result.rows[0]?.dispatched ?? 0);
                const remaining = await f.owner.query(
                  'SELECT count(*)::integer AS count FROM app.context_change_fanout_outbox WHERE project_id=$1',
                  [f.project],
                );
                if (Number(remaining.rows[0]?.count ?? 0) === 0) break;
                if (dispatchCalls > queuedEvents * Math.ceil(count / 50) + 1)
                  throw new Error('Fanout outbox did not drain within the benchmark bound');
              }
            } finally {
              try {
                await worker.query('RESET ROLE');
                worker.release();
              } catch {
                worker.release(true);
              }
            }
            summary.outbox_drain_ms = Number((performance.now() - drainStart).toFixed(2));
            summary.outbox_dispatch_calls = dispatchCalls;
            summary.outbox_consumer_events = dispatchedConsumers;
            if (dispatchedConsumers !== queuedEvents * count)
              throw new Error(
                `Fanout delivered ${dispatchedConsumers} consumer events; expected ${queuedEvents * count}`,
              );
          }
          await f.owner.query('DELETE FROM app.context_change_fanout_outbox WHERE project_id=$1', [
            f.project,
          ]);
        }
        results.push(summary);
      }
    }
    process.stdout.write(
      `${JSON.stringify({
        backend: process.env.TEST_POSTGRES_URL ? 'PostgreSQL service' : 'PGlite',
        synthetic: true,
        concurrent_publishes: concurrency,
        results,
        limitation:
          'Synthetic API requests from one process; PostgreSQL exercises concurrent database requests while PGlite serializes them. Neither models external network latency or organization workload.',
      })}\n`,
    );
  } finally {
    try {
      await workerPool?.end();
      if (workerRoleCreated && workerRole) {
        await f.owner.query('DELETE FROM app.worker_project_bindings WHERE login_role=$1', [
          workerRole,
        ]);
        await f.owner.query(`REVOKE context_worker FROM ${workerRole}`);
        await f.owner.query(`DROP ROLE ${workerRole}`);
      }
    } finally {
      await app?.close();
      await f.db.close();
    }
  }
}

main().catch(() => {
  process.stderr.write(
    `Synthetic fanout benchmark failed during ${stage}; no database diagnostics were printed.\n`,
  );
  process.exitCode = 1;
});
