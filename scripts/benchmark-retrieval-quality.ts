import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from '../tests/helpers.js';

let stage = 'fixture setup';
type Evaluation = {
  name: string;
  route?: 'search_context' | 'get_context' | 'start_task';
  project_id: string;
  token: string;
  query: string;
  paths?: string[];
  expected_ids: string[];
  allowed_project_ids: string[];
};

function percentile(sorted: readonly number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? 0;
}

async function main(): Promise<void> {
  const f = await fixture();
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    const consumer = await f.session(f.consumer);
    const unrelated = await f.session(f.unrelated);
    const records = [
      {
        id: 'Refund create endpoint idempotency contract',
        project: f.consumer,
        kind: 'api_contract',
        audience: 'project',
        title: 'Refund create endpoint idempotency contract',
        paths: ['services/refunds/openapi.yaml'],
        content:
          'POST /v1/refunds requires an Idempotency-Key header. Replays with the same key return the original result; a different request body with the same key returns conflict.',
      },
      {
        id: 'ButtonProps shared component contract',
        project: f.project,
        kind: 'component_contract',
        audience: 'consumers',
        title: 'ButtonProps shared component contract',
        paths: ['packages/design/src/Button.d.ts'],
        content:
          'export interface ButtonProps { variant?: "primary" | "secondary"; disabled?: boolean; }',
      },
      {
        id: 'Settlement ledger reconciliation decision',
        project: f.consumer,
        kind: 'decision',
        audience: 'project',
        title: 'Settlement ledger reconciliation decision',
        paths: ['services/settlement/reconcile.ts'],
        content:
          'Daily settlement ledger reconciliation runs before cutover. Operations halt release if the reconciliation difference is nonzero.',
      },
      {
        id: 'Unrelated refund contract',
        project: f.unrelated,
        kind: 'api_contract',
        audience: 'project',
        title: 'Refund create endpoint idempotency contract',
        paths: ['services/refunds/openapi.yaml'],
        content:
          'POST /v1/refunds requires an Idempotency-Key header. Replays with the same key return the original result.',
      },
      {
        id: 'Consumer shared Button adoption decision',
        project: f.consumer,
        kind: 'decision',
        audience: 'project',
        title: 'Consumer shared Button adoption decision',
        paths: ['apps/consumer/ui/Button.tsx'],
        content:
          'The consumer app adopts the shared design library ButtonProps contract. Use primary or secondary variants and preserve the disabled state behavior from the shared component.',
      },
      ...Array.from({ length: 8 }, (_, index) => ({
        id: `Button properties distractor ${index + 1}`,
        project: f.consumer,
        kind: 'component_contract',
        audience: 'project',
        title: `Button properties example ${index + 1}`,
        content: `Button props variant disabled appear in this unrelated example component ${index + 1}.`,
        paths: [`examples/legacy/component-${index + 1}.tsx`],
      })),
    ];

    stage = 'synthetic evidence seeding';
    for (const [index, record] of records.entries()) {
      const recordId = randomUUID();
      await f.owner.query(
        `INSERT INTO app.records(
          organization_id,project_id,id,kind,current_version,state,audience,expires_at,created_by
        ) VALUES($1,$2,$3,$4,1,'accepted',$5,clock_timestamp()+interval '1 day',$6)`,
        [f.org, record.project, recordId, record.kind, record.audience, f.subject],
      );
      await f.owner.query(
        `INSERT INTO app.record_versions(
          organization_id,project_id,record_id,version,title,content,paths,state,created_by
        ) VALUES($1,$2,$3,1,$4,$5,$6,'accepted',$7)`,
        [
          f.org,
          record.project,
          recordId,
          record.title,
          record.content,
          record.paths ?? [],
          f.subject,
        ],
      );
      records[index] = { ...record, id: recordId };
    }
    await f.owner.query('ANALYZE app.records');
    await f.owner.query('ANALYZE app.record_versions');

    app = await buildApp({
      db: f.db,
      publicUrl: 'http://127.0.0.1:3032',
      rateLimit: 10000,
      sessionRateLimit: 10000,
    });
    const evaluations: Evaluation[] = [
      {
        name: 'API retry/idempotency contract',
        project_id: f.consumer,
        token: consumer.token,
        query: 'refund idempotency key replays',
        paths: ['services/refunds'],
        expected_ids: [records[0]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'concept synonym fallback for retry/replay behavior',
        project_id: f.consumer,
        token: consumer.token,
        query: 'idempotency retry',
        expected_ids: [records[0]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'dependent design-system component contract',
        project_id: f.consumer,
        token: consumer.token,
        query: 'Button props variant disabled',
        paths: ['packages/design/src/Button.d.ts'],
        expected_ids: [records[1]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'dependent design-system keyword-only fallback',
        project_id: f.consumer,
        token: consumer.token,
        query: 'Button props variant disabled',
        expected_ids: [records[1]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'project decision and operations cutover',
        project_id: f.consumer,
        token: consumer.token,
        query: 'settlement ledger reconciliation cutover',
        paths: ['services/settlement'],
        expected_ids: [records[2]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'unrelated-project exclusion',
        project_id: f.consumer,
        token: consumer.token,
        query: 'refund idempotency key replays',
        paths: ['services/refunds'],
        expected_ids: [records[0]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'refund keyword-only fallback',
        project_id: f.consumer,
        token: consumer.token,
        query: 'refund idempotency key replays',
        expected_ids: [records[0]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'unrelated project sees only its own project data',
        project_id: f.unrelated,
        token: unrelated.token,
        query: 'refund idempotency key replays',
        paths: ['services/refunds'],
        expected_ids: [records[3]!.id],
        allowed_project_ids: [f.unrelated],
      },
      {
        name: 'task-start refund contract with intended paths',
        route: 'get_context',
        project_id: f.consumer,
        token: consumer.token,
        query: 'refund idempotency key replays',
        paths: ['services/refunds'],
        expected_ids: [records[0]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'task-start shared design contract with intended paths',
        route: 'get_context',
        project_id: f.consumer,
        token: consumer.token,
        query: 'shared disabled',
        paths: ['packages/design/src/Button.d.ts', 'apps/consumer/ui/Button.tsx'],
        expected_ids: [records[1]!.id, records[4]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'task-start cutover decision without path hints',
        route: 'get_context',
        project_id: f.consumer,
        token: consumer.token,
        query: 'settlement ledger reconciliation cutover',
        expected_ids: [records[2]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'task-start keeps unrelated project data private',
        route: 'get_context',
        project_id: f.unrelated,
        token: unrelated.token,
        query: 'refund idempotency key replays',
        paths: ['services/refunds'],
        expected_ids: [records[3]!.id],
        allowed_project_ids: [f.unrelated],
      },
      {
        name: 'start_task retrieves shared design contract and creates a lease',
        route: 'start_task',
        project_id: f.consumer,
        token: consumer.token,
        query: 'shared disabled',
        paths: ['packages/design/src/Button.d.ts', 'apps/consumer/ui/Button.tsx'],
        expected_ids: [records[1]!.id, records[4]!.id],
        allowed_project_ids: [f.consumer, f.project],
      },
      {
        name: 'start_task keeps unrelated project data private',
        route: 'start_task',
        project_id: f.unrelated,
        token: unrelated.token,
        query: 'refund idempotency key replays',
        paths: ['services/refunds'],
        expected_ids: [records[3]!.id],
        allowed_project_ids: [f.unrelated],
      },
    ];

    stage = 'retrieval evaluation';
    const results: Array<Record<string, string | number | boolean>> = [];
    const measuredLatencies: number[] = [];
    const latenciesByRoute = new Map<string, number[]>();
    let relevantReturned = 0;
    let expectedTotal = 0;
    let returnedTotal = 0;
    let reciprocalRankTotal = 0;
    let maximumResponseBytes = 0;
    let maximumResponseLimitBytes = 0;
    let responseBudgetViolations = 0;
    let scopeViolations = 0;
    for (const evaluation of evaluations) {
      const route = evaluation.route ?? 'search_context';
      const resultLimit = route === 'search_context' ? 5 : 3;
      const responseLimitBytes = route === 'search_context' ? 4_000 : 2_500;
      const paths = evaluation.paths ?? [];
      const request = () =>
        app!.inject({
          method: 'POST',
          url: `/v1/projects/${evaluation.project_id}/${route}`,
          headers: {
            host: '127.0.0.1:3032',
            authorization: `Bearer ${evaluation.token}`,
            'content-type': 'application/json',
          },
          payload:
            route === 'start_task'
              ? {
                  query: evaluation.query,
                  summary: `Synthetic benchmark: ${evaluation.name}`,
                  paths,
                  limit: resultLimit,
                  max_bytes: responseLimitBytes,
                  idempotency_key: `relbench-${randomUUID()}`,
                }
              : {
                  query: evaluation.query,
                  paths,
                  limit: resultLimit,
                  max_bytes: responseLimitBytes,
                },
        });
      const finishLease = async (body: string) => {
        if (route !== 'start_task') return;
        const result = JSON.parse(body) as {
          work_lease?: { id?: string; version?: number };
        };
        const lease = result.work_lease;
        if (!lease?.id || !lease.version) throw new Error('Task-start benchmark omitted its lease');
        const finished = await app!.inject({
          method: 'POST',
          url: `/v1/projects/${evaluation.project_id}/manage_work`,
          headers: {
            host: '127.0.0.1:3032',
            authorization: `Bearer ${evaluation.token}`,
            'content-type': 'application/json',
          },
          payload: { action: 'finish', lease_id: lease.id, expected_version: lease.version },
        });
        if (finished.statusCode !== 200)
          throw new Error('Task-start benchmark lease did not finish');
      };
      const warmup = await request();
      if (warmup.statusCode !== 200) throw new Error(`Search rejected: ${evaluation.name}`);
      await finishLease(warmup.body);
      const latencies: number[] = [];
      let response = warmup;
      for (let sample = 0; sample < 5; sample++) {
        const start = performance.now();
        response = await request();
        latencies.push(performance.now() - start);
        if (response.statusCode !== 200) throw new Error(`Search rejected: ${evaluation.name}`);
        await finishLease(response.body);
      }
      measuredLatencies.push(...latencies);
      const routeLatencies = latenciesByRoute.get(route) ?? [];
      routeLatencies.push(...latencies);
      latenciesByRoute.set(route, routeLatencies);
      const body = response.json() as {
        results?: Array<{ id: string; provider_project_id: string; title: string }>;
        context?: Array<{ id: string; provider_project_id: string; title: string }>;
        task_context?: {
          context?: Array<{ id: string; provider_project_id: string; title: string }>;
        };
        budget: { max_bytes: number };
      };
      const bytes = Buffer.byteLength(response.body, 'utf8');
      const expected = new Set(evaluation.expected_ids);
      const candidates =
        route === 'start_task'
          ? (body.task_context?.context ?? [])
          : route === 'get_context'
            ? (body.context ?? [])
            : (body.results ?? []);
      const ids = candidates.map((result) => result.id);
      const hits = ids.filter((id) => expected.has(id));
      const firstRelevant = ids.findIndex((id) => expected.has(id));
      const outsideScope = candidates.filter(
        (result) => !evaluation.allowed_project_ids.includes(result.provider_project_id),
      );
      if (outsideScope.length) scopeViolations++;
      relevantReturned += hits.length;
      expectedTotal += expected.size;
      returnedTotal += ids.length;
      if (firstRelevant >= 0) reciprocalRankTotal += 1 / (firstRelevant + 1);
      maximumResponseBytes = Math.max(maximumResponseBytes, bytes);
      maximumResponseLimitBytes = Math.max(maximumResponseLimitBytes, responseLimitBytes);
      if (bytes > responseLimitBytes) responseBudgetViolations++;
      const sortedLatencies = latencies.sort((a, b) => a - b);
      results.push({
        name: evaluation.name,
        route,
        result_limit: resultLimit,
        expected: expected.size,
        returned: ids.length,
        returned_titles: candidates.map((result) => result.title).join(' | '),
        relevant_returned: hits.length,
        first_relevant_rank: firstRelevant < 0 ? 0 : firstRelevant + 1,
        response_bytes: bytes,
        latency_ms_p50: Number(percentile(sortedLatencies, 0.5).toFixed(2)),
        latency_ms_p95: Number(percentile(sortedLatencies, 0.95).toFixed(2)),
        scope_violations: outsideScope.length,
      });
    }

    const byRoute: Record<string, Record<string, number>> = {};
    for (const route of ['search_context', 'get_context', 'start_task']) {
      const routeResults = results.filter((result) => result['route'] === route);
      const routeExpected = routeResults.reduce(
        (total, result) => total + Number(result['expected']),
        0,
      );
      const routeRelevant = routeResults.reduce(
        (total, result) => total + Number(result['relevant_returned']),
        0,
      );
      const routeReturned = routeResults.reduce(
        (total, result) => total + Number(result['returned']),
        0,
      );
      const routeReciprocalRank = routeResults.reduce((total, result) => {
        const rank = Number(result['first_relevant_rank']);
        return total + (rank ? 1 / rank : 0);
      }, 0);
      const routeTimes = latenciesByRoute.get(route)?.sort((a, b) => a - b) ?? [];
      const routeLimit = Number(routeResults[0]?.['result_limit'] ?? 0);
      byRoute[route] = {
        cases: routeResults.length,
        k: routeLimit,
        recall_at_k: routeExpected ? Number((routeRelevant / routeExpected).toFixed(3)) : 1,
        precision_at_k: routeReturned ? Number((routeRelevant / routeReturned).toFixed(3)) : 1,
        mean_reciprocal_rank: routeResults.length
          ? Number((routeReciprocalRank / routeResults.length).toFixed(3))
          : 1,
        latency_ms_p50: Number(percentile(routeTimes, 0.5).toFixed(2)),
        latency_ms_p95: Number(percentile(routeTimes, 0.95).toFixed(2)),
      };
    }

    const recallAt5 = expectedTotal ? relevantReturned / expectedTotal : 1;
    const precisionAt5 = returnedTotal ? relevantReturned / returnedTotal : 1;
    const meanReciprocalRank = reciprocalRankTotal / evaluations.length;
    const score = {
      recall_at_case_limit: Number(recallAt5.toFixed(3)),
      precision_at_case_limit: Number(precisionAt5.toFixed(3)),
      mean_reciprocal_rank: Number(meanReciprocalRank.toFixed(3)),
      latency_ms_p50: Number(
        percentile(
          measuredLatencies.sort((a, b) => a - b),
          0.5,
        ).toFixed(2),
      ),
      latency_ms_p95: Number(percentile(measuredLatencies, 0.95).toFixed(2)),
      latency_ms_max: Number(Math.max(...measuredLatencies).toFixed(2)),
      maximum_response_bytes: maximumResponseBytes,
      maximum_configured_response_limit_bytes: maximumResponseLimitBytes,
      scope_violations: scopeViolations,
      response_budget_violations: responseBudgetViolations,
      by_route: byRoute,
    };
    process.stdout.write(
      `${JSON.stringify({
        backend: process.env.TEST_POSTGRES_URL ? 'PostgreSQL service' : 'PGlite',
        synthetic: true,
        tasks: results,
        aggregate: score,
        limitation:
          'Fourteen hand-authored synthetic cases cover search_context (k=5), task context and start_task (k=3), including finished advisory leases, technical-synonym fallback, path-hinted and keyword-only queries, and same-term distractors. Warmed in-process latency and project scope do not establish relevance on approved team tasks, production latency, or a load test.',
      })}\n`,
    );
    if (recallAt5 < 1 || scopeViolations || responseBudgetViolations)
      throw new Error('Synthetic retrieval quality gate failed');
  } finally {
    await app?.close();
    await f.db.close();
  }
}

main().catch(() => {
  process.stderr.write(`Synthetic retrieval evaluation failed during ${stage}.\n`);
  process.exitCode = 1;
});
