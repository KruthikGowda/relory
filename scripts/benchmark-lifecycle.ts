/** Synthetic isolated service benchmark. Never uses the operator's pilot database. */
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixture } from '../tests/helpers.js';
import { buildApp } from '../apps/api/src/app.js';
const f = await fixture();
const socket = createServer();
await new Promise<void>((r) => socket.listen(0, '127.0.0.1', r));
const address = socket.address();
if (!address || typeof address === 'string') throw Error('No benchmark port');
const port = address.port;
await new Promise<void>((r) => socket.close(() => r()));
const app = await buildApp({
  db: f.db,
  publicUrl: `http://127.0.0.1:${port}`,
  rateLimit: 12000,
  sessionRateLimit: 600,
});
const clients: Client[] = [];
const burst = process.env.LIFECYCLE_BURST === '1';
const reviewAck = process.env.LIFECYCLE_REVIEW_ACK === '1';
const count = burst ? 20 : 100,
  rate = burst ? 0 : 25,
  concurrency = 20;
const phases: Record<string, number[]> = { prompt: [], before_edit: [], complete: [], stop: [] };
let maxBytes = 0,
  nonempty = 0,
  errors = 0,
  active = 0,
  peak = 0;
try {
  await app.listen({ host: '127.0.0.1', port });
  const seed = await f.session();
  for (let i = 0; i < 30; i++) {
    const r = await app.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/propose_context`,
      headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${seed.token}` },
      payload: {
        idempotency_key: randomUUID(),
        kind: 'api_contract',
        title: `Retry budget contract ${i}`,
        content: 'RetryBudget bounds the number of attempts and total retry delay.',
        paths: ['src/retry'],
      },
    });
    if (r.statusCode !== 200) throw Error('Benchmark seed failed');
  }
  for (let i = 0; i < concurrency; i++) {
    const credential = await f.session();
    const c = new Client({ name: 'lifecycle-benchmark', version: '1' });
    await c.connect(
      new StreamableHTTPClientTransport(
        new URL(`http://127.0.0.1:${port}/mcp/projects/${f.project}`),
        { requestInit: { headers: { Authorization: `Bearer ${credential.token}` } } },
      ),
    );
    clients.push(c);
  }
  const measured = async (
    c: Client,
    phase: string,
    name: string,
    args: Record<string, unknown>,
  ) => {
    const start = performance.now();
    const r = await c.callTool({ name, arguments: args });
    phases[phase]!.push(performance.now() - start);
    maxBytes = Math.max(maxBytes, Buffer.byteLength(JSON.stringify(r)));
    if (r.isError) throw Error('Lifecycle call rejected');
    const text = (r.content as { text: string }[])[0]?.text;
    if (!text) throw Error('Missing hook result');
    return JSON.parse(text) as Record<string, unknown>;
  };
  const started = performance.now();
  const jobs = [];
  for (let i = 0; i < count; i++) {
    const delay = rate ? Math.max(0, started + (i * 1000) / rate - performance.now()) : 0;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const c = clients[i % concurrency]!;
    const session = randomUUID();
    jobs.push(
      (async () => {
        active++;
        peak = Math.max(peak, active);
        try {
          const start = await measured(c, 'prompt', 'context_hook', {
            event: 'prompt',
            harness: 'claude',
            client_session_id: session,
            prompt: 'Retry budget contract',
          });
          const pack = JSON.parse(
            (start.hookSpecificOutput as { additionalContext: string }).additionalContext,
          );
          if (Array.isArray(pack.task_context.context) && pack.task_context.context.length)
            nonempty++;
          await measured(c, 'before_edit', 'context_hook', {
            event: 'before_edit',
            harness: 'claude',
            client_session_id: session,
            cwd: '/workspace/repository',
            file_path: `/workspace/repository/src/client-${i}/index.ts`,
          });
          if (!reviewAck)
            await measured(c, 'complete', 'complete_task', {
              task_id: pack.task_id,
              proposals: [],
            });
          const stop = await measured(c, 'stop', 'context_hook', {
            event: 'stop',
            harness: 'claude',
            client_session_id: session,
            stop_hook_active: false,
            ...(reviewAck ? { review_ack: 'nothing_new', review_id: pack.review_id } : {}),
          });
          if (stop.decision) throw Error('Completed task did not stop');
        } catch {
          errors++;
        } finally {
          active--;
        }
      })(),
    );
  }
  await Promise.all(jobs);
  const summary = (values: number[]) => {
    values.sort((a, b) => a - b);
    const pct = (p: number) =>
      Number(
        (values[Math.min(values.length - 1, Math.ceil(values.length * p) - 1)] ?? 0).toFixed(2),
      );
    return {
      samples: values.length,
      p50_ms: pct(0.5),
      p95_ms: pct(0.95),
      p99_ms: pct(0.99),
      max_ms: Number(Math.max(...values).toFixed(2)),
    };
  };
  console.log(
    JSON.stringify({
      backend: process.env.TEST_POSTGRES_URL ? 'PostgreSQL18' : 'PGlite',
      tasks: count,
      scenario: burst ? 'simultaneous_burst' : 'paced',
      completion_mode: reviewAck ? 'native_review_ack' : 'explicit_empty_compatibility',
      offered_tasks_per_second: rate || null,
      connections: concurrency,
      peak_active_tasks: peak,
      errors,
      nonempty_task_packs: nonempty,
      max_response_bytes: maxBytes,
      elapsed_ms: Math.round(performance.now() - started),
      phase_latency: Object.fromEntries(
        Object.entries(phases)
          .filter(([, v]) => v.length)
          .map(([k, v]) => [k, summary(v)]),
      ),
      scope:
        'Loopback HTTP MCP including auth, RLS, scans and activity writes; excludes model and client command hooks.',
    }),
  );
  if (errors || nonempty !== count) process.exitCode = 1;
} finally {
  await Promise.allSettled(clients.map((c) => c.close()));
  await app.close();
  await f.db.close();
}
