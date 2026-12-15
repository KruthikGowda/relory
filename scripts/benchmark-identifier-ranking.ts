import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from '../tests/helpers.js';
import { lexicalBaseline } from '../tests/identifier-ranking-fixture.js';

async function main() {
  const f = await fixture();
  const apps: Awaited<ReturnType<typeof buildApp>>[] = [];
  try {
    const session = await f.session();
    const unrelated = await f.session(f.unrelated);
    const host = '127.0.0.1:3097';
    for (const db of [lexicalBaseline(f.db), f.db])
      apps.push(await buildApp({ db, publicUrl: `http://${host}`, rateLimit: 10000 }));
    const call = (app: (typeof apps)[number], operation: string, payload: object, other = false) =>
      app.inject({
        method: 'POST',
        url: `/v1/projects/${other ? f.unrelated : f.project}/${operation}`,
        headers: { host, authorization: `Bearer ${other ? unrelated.token : session.token}` },
        payload,
      });
    const cases = [
      ['loadUserToken', 'load user token'],
      ['resolveProjectScope', 'resolve project scope'],
      ['validateRequestHeader', 'validate request header'],
      ['buildContextPacket', 'build context packet'],
    ];
    const labels: { query: string; id: string }[] = [];
    const seed = async (title: string, content: string, other = false) => {
      const response = await call(
        apps[1]!,
        'propose_context',
        {
          idempotency_key: randomUUID(),
          kind: 'decision',
          title,
          content,
          paths: [],
        },
        other,
      );
      if (response.statusCode !== 200) throw new Error('Synthetic seed failed');
      return response.json().id as string;
    };
    for (const [symbol, words] of cases) {
      const id = await seed(
        `Implementation boundary ${labels.length}`,
        `The ${symbol} function enforces the boundary.`,
      );
      await seed(`${words} examples`, `${words} examples describe ${words} usage.`);
      await seed('Alternative helper', `The ${symbol}Extra function is a separate helper.`);
      await seed('Unrelated implementation', `The ${symbol} function enforces the boundary.`, true);
      labels.push({ query: symbol!, id });
    }
    const results = [];
    for (const [mode, app] of [
      ['baseline', apps[0]!],
      ['identifier', apps[1]!],
    ] as const) {
      let hits = 0,
        first = 0,
        reciprocal = 0,
        leaks = 0,
        bytes = 0;
      const times: number[] = [];
      for (const label of labels) {
        for (const operation of ['search_context', 'get_context']) {
          const request = () =>
            call(app, operation, { query: label.query, limit: 5, max_bytes: 6000 });
          const warmup = await request();
          if (warmup.statusCode !== 200) throw new Error('Synthetic warmup failed');
          let response = warmup;
          for (let i = 0; i < 5; i++) {
            const start = performance.now();
            response = await request();
            times.push(performance.now() - start);
            if (response.statusCode !== 200) throw new Error('Synthetic retrieval failed');
          }
          const body = response.json() as {
            results?: { id: string; provider_project_id: string }[];
            context?: { id: string; provider_project_id: string }[];
          };
          const rows = body.results ?? body.context ?? [];
          const rank = rows.findIndex((row) => row.id === label.id);
          if (rank >= 0) {
            hits++;
            reciprocal += 1 / (rank + 1);
          }
          if (rank === 0) first++;
          leaks += rows.filter((row) => row.provider_project_id !== f.project).length;
          bytes += Buffer.byteLength(response.body);
        }
      }
      times.sort((a, b) => a - b);
      const percentile = (p: number) => Number(times[Math.ceil(times.length * p) - 1]!.toFixed(2));
      results.push({
        mode,
        cases: labels.length * 2,
        recall_at_5: hits / (labels.length * 2),
        top_1: first / (labels.length * 2),
        mrr: Number((reciprocal / (labels.length * 2)).toFixed(3)),
        scope_violations: leaks,
        mean_response_bytes: Math.round(bytes / (labels.length * 2)),
        latency_ms_p50: percentile(0.5),
        latency_ms_p95: percentile(0.95),
      });
    }
    process.stdout.write(
      `${JSON.stringify({ synthetic: true, backend: process.env.TEST_POSTGRES_URL ? 'PostgreSQL' : 'PGlite', results }, null, 2)}\n`,
    );
    if (
      results.some((result) => result.scope_violations || result.recall_at_5 < 1) ||
      results[1]!.mrr < results[0]!.mrr
    )
      throw new Error('Synthetic ranking gate failed');
  } finally {
    for (const app of apps) await app.close();
    await f.db.close();
  }
}

main().catch(() => {
  process.stderr.write('Synthetic identifier benchmark failed.\n');
  process.exitCode = 1;
});
