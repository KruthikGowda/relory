import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { buildApp } from '../apps/api/src/app.js';
import type { Principal } from '../packages/domain/src/index.js';
import type { Sql } from '../packages/storage/src/index.js';
import { fixture } from '../tests/helpers.js';

const count = Number(process.env.SEARCH_BENCH_RECORDS ?? 5000);
const samples = Number(process.env.SEARCH_BENCH_SAMPLES ?? 100);
const concurrency = Number(process.env.SEARCH_BENCH_CONCURRENCY ?? 1);
let stage = 'configuration';
let safeFailureCode = 'UNCLASSIFIED';
let safePlanSummary = 'UNAVAILABLE';

function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0;
}

function planSummary(value: unknown, nodes = new Set<string>()): string[] {
  if (Array.isArray(value)) {
    for (const child of value) planSummary(child, nodes);
  } else if (value !== null && typeof value === 'object') {
    const node = value as Record<string, unknown>;
    if (typeof node['Node Type'] === 'string')
      nodes.add(
        `${node['Node Type']}${typeof node['Index Name'] === 'string' ? `:${node['Index Name']}` : ''}`,
      );
    for (const child of Object.values(node)) planSummary(child, nodes);
  }
  return [...nodes].sort();
}

async function main(): Promise<void> {
  if (!Number.isInteger(count) || count < 100 || count > 100000)
    throw new Error('SEARCH_BENCH_RECORDS must be between 100 and 100000');
  if (!Number.isInteger(samples) || samples < 10 || samples > 1000)
    throw new Error('SEARCH_BENCH_SAMPLES must be between 10 and 1000');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 50)
    throw new Error('SEARCH_BENCH_CONCURRENCY must be between 1 and 50');

  stage = 'project setup';
  const f = await fixture();
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const session = await f.session();
    const ids = Array.from({ length: count }, () => randomUUID());
    const marker = `benchmarker${randomUUID().replaceAll('-', '')}`;
    stage = 'synthetic record seed';
    await f.owner.query(
      `INSERT INTO app.records(
         organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by
       ) SELECT $1,$2,id,'component_contract',1,'proposed','project',
           clock_timestamp()+interval '1 day',$3
         FROM unnest($4::uuid[]) AS input(id)`,
      [f.org, f.project, f.subject, ids],
    );
    await f.owner.query(
      `INSERT INTO app.record_versions(
         organization_id,project_id,record_id,version,title,content,paths,state,created_by
       ) SELECT $1,$2,id,1,
           CASE WHEN ordinal % 500=0 THEN 'Design system ButtonProps contract ' || ordinal
                ELSE 'Synthetic component contract ' || ordinal END,
           CASE WHEN ordinal % 500=0 THEN
             'export interface ButtonProps { variant: "primary" | "secondary"; disabled?: boolean; } ' || $5
                ELSE 'Synthetic component contract with exported props and variants. Fixture ' || ordinal END,
           ARRAY['packages/design/src/Button.d.ts'],'proposed',$3
         FROM unnest($4::uuid[]) WITH ORDINALITY AS input(id,ordinal)`,
      [f.org, f.project, f.subject, ids, marker],
    );
    await f.owner.query('ANALYZE app.records');
    await f.owner.query('ANALYZE app.record_versions');

    const query = `button props ${marker}`;
    const observedDatabaseCodes: string[] = [];
    const observeQuery = async (sql: string, values?: unknown[]) => {
      try {
        return await f.db.query(sql, values);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code))
          observedDatabaseCodes.push(code);
        throw error;
      }
    };
    const observedDb = {
      query: observeQuery,
      transaction: <T>(principal: Principal, fn: (sql: Sql) => Promise<T>) =>
        f.db.transaction(principal, (sql) =>
          fn({
            query: async (statement, values) => {
              try {
                return await sql.query(statement, values);
              } catch (error) {
                const code = (error as { code?: unknown }).code;
                if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code))
                  observedDatabaseCodes.push(code);
                throw error;
              }
            },
          }),
        ),
      close: () => f.db.close(),
    };
    stage = 'query plan inspection';
    const explain = await f.owner.query(
      `EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON)
       SELECT record_id FROM app.record_versions
       WHERE project_id=$1
         AND search_vector_code @@ plainto_tsquery('simple',lower($2))`,
      [f.project, query],
    );
    const plan = explain.rows[0]?.['QUERY PLAN'];
    const planNodes = planSummary(plan);
    safePlanSummary = planNodes.join(',') || 'EMPTY';
    let authorizedPlanNodes: string[] = [];
    let authorizedPlanErrorCode = 'NONE';
    if (process.env.TEST_POSTGRES_URL) {
      stage = 'authorized query plan inspection';
      const principal = {
        organizationId: f.org,
        projectId: f.project,
        subjectId: f.subject,
        sessionId: session.id,
        sourcePublisher: false,
        scopes: ['context:read', 'context:publish', 'work:write'] as const,
      };
      try {
        const authorizedPlanResult = await f.db.transaction(principal, async (sql) => {
          const projectIds = await sql.query('SELECT app.search_project_ids() AS project_ids');
          return sql.query(
            `EXPLAIN (FORMAT JSON)
         WITH matched_versions AS MATERIALIZED (
           SELECT * FROM app.search_record_ids($1,clock_timestamp(),'',NULL::text[],NULL::text[])
         )
         SELECT r.id,v.project_id,v.version,r.kind,v.title,v.content,v.paths,
           (strpos(lower(v.title),lower($1))>0) AS title_match,
           (ts_rank(v.search_vector,plainto_tsquery('english',$1)) +
            ts_rank(v.search_vector_code,plainto_tsquery('simple',lower($1))) +
            35 * ts_rank(v.search_vector_path,$6::tsquery)) AS result_rank,
           cp.provider_project_id,cp.source_backed,cp.source_ref,cp.source_path,
           cp.source_commit_sha,cp.source_content_sha256
         FROM matched_versions m
         JOIN app.records r ON r.id=m.record_id AND r.current_version=m.version
         JOIN app.record_versions v ON v.record_id=r.id AND v.version=r.current_version
         LEFT JOIN LATERAL app.context_provenance(r.id) cp ON true
         WHERE r.state NOT IN ('revoked','superseded')
           AND r.organization_id=$4
           AND r.project_id=ANY($5::uuid[])
           AND v.organization_id=$4
           AND ($2::text[] IS NULL OR r.kind=ANY($2))
           ORDER BY title_match DESC,result_rank DESC,r.id LIMIT $3`,
            [
              query,
              ['component_contract'],
              6,
              f.org,
              projectIds.rows[0]?.['project_ids'],
              'button:* | props:*',
            ],
          );
        });
        const authorizedPlan = authorizedPlanResult.rows[0]?.['QUERY PLAN'];
        authorizedPlanNodes = planSummary(authorizedPlan);
      } catch (error) {
        const value = error as { code?: unknown; column?: unknown };
        const code = typeof value.code === 'string' ? value.code : 'UNKNOWN';
        const column = typeof value.column === 'string' ? value.column : undefined;
        authorizedPlanErrorCode = column ? `${code}_${column}` : code;
      }
    }
    safePlanSummary += `;authorized:${authorizedPlanNodes.join(',') || `UNAVAILABLE_${authorizedPlanErrorCode}`}`;
    app = await buildApp({
      db: observedDb,
      publicUrl: 'http://127.0.0.1:3021',
      rateLimit: 100000,
      sessionRateLimit: 100000,
    });
    stage = 'search warmup';
    const request = () =>
      app!.inject({
        method: 'POST',
        url: `/v1/projects/${f.project}/search_context`,
        headers: {
          host: '127.0.0.1:3021',
          authorization: `Bearer ${session.token}`,
          'content-type': 'application/json',
        },
        payload: { query, kinds: ['component_contract'], limit: 5 },
      });
    for (let i = 0; i < 10; i++) {
      const response = await request();
      if (response.statusCode !== 200) {
        const body = response.json() as { code?: unknown };
        safeFailureCode = `HTTP_${response.statusCode}_${typeof body.code === 'string' ? body.code : 'UNKNOWN'}`;
        if (observedDatabaseCodes.length)
          safeFailureCode += `_SQLSTATE_${observedDatabaseCodes.at(-1)}`;
        throw new Error('Search benchmark request rejected');
      }
    }
    stage = 'search measurement';
    const latencies: number[] = [];
    let resultCount = 0;
    let responseBytes = 0;
    const measurementStart = performance.now();
    for (let offset = 0; offset < samples; offset += concurrency) {
      const batchSize = Math.min(concurrency, samples - offset);
      await Promise.all(
        Array.from({ length: batchSize }, async () => {
          const start = performance.now();
          const response = await request();
          latencies.push(performance.now() - start);
          if (response.statusCode !== 200) {
            const errorBody = response.json() as { code?: unknown };
            safeFailureCode = `HTTP_${response.statusCode}_${typeof errorBody.code === 'string' ? errorBody.code : 'UNKNOWN'}`;
            if (observedDatabaseCodes.length)
              safeFailureCode += `_SQLSTATE_${observedDatabaseCodes.at(-1)}`;
            throw new Error('Search benchmark request rejected');
          }
          const body = response.json() as {
            results: unknown[];
            budget: { max_bytes: number };
          };
          resultCount = body.results.length;
          responseBytes = Buffer.byteLength(response.body, 'utf8');
        }),
      );
    }
    const measurementDurationMs = performance.now() - measurementStart;
    latencies.sort((a, b) => a - b);
    process.stdout.write(
      `${JSON.stringify({
        backend: process.env.TEST_POSTGRES_URL ? 'PostgreSQL service' : 'PGlite',
        synthetic_records: count,
        measured_requests: samples,
        concurrency,
        throughput_requests_per_second: Number(
          (samples / (measurementDurationMs / 1000)).toFixed(2),
        ),
        p50_ms: Number(percentile(latencies, 0.5).toFixed(2)),
        p95_ms: Number(percentile(latencies, 0.95).toFixed(2)),
        p99_ms: Number(percentile(latencies, 0.99).toFixed(2)),
        results_returned: resultCount,
        response_bytes: responseBytes,
        code_search_plan_nodes: planNodes,
        authorized_search_plan_nodes: authorizedPlanNodes,
        authorized_search_plan_error_code: authorizedPlanErrorCode,
        code_search_gin_index_used: planNodes.some((node) => node.includes('record_search_code')),
      })}\n`,
    );
  } finally {
    await app?.close();
    await f.db.close();
  }
}

main().catch(() => {
  process.stderr.write(
    `Synthetic search benchmark failed during ${stage} (${safeFailureCode}; plan=${safePlanSummary}); no database diagnostics were printed.\n`,
  );
  process.exitCode = 1;
});
