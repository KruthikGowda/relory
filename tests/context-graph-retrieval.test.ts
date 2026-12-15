import { randomUUID } from 'node:crypto';
import { test, expect } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from './helpers.js';
import { contextGraph } from '../packages/application/src/context-graph.js';

test('retrieval links only visible records, respects byte limits and drops removed bridges', async () => {
  const f = await fixture();
  const app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3000' });
  const writer = await f.session(f.project, [
    'context:read',
    'context:read_restricted',
    'context:publish',
  ]);
  const reader = await f.session(f.project, ['context:read']);
  const other = await f.session(f.unrelated);
  const call = async (session: typeof writer, op: string, payload: object) => {
    const res = await app.inject({
      method: 'POST',
      url: `/v1/projects/${session.projectId}/${op}`,
      headers: { host: '127.0.0.1:3000', authorization: 'Bearer ' + session.token },
      payload,
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  };
  const propose = async (text: string, session = writer, restricted = false) => {
    const result = await call(session, 'propose_context', {
      idempotency_key: randomUUID(),
      kind: 'observation',
      title: 'Checkout journey',
      content: text,
      paths: [],
      restricted,
    });
    return result.id as string;
  };
  try {
    const first = await propose('Checkout journey starts at WIDGET-812.');
    const bridge = await propose('Checkout journey links WIDGET-812 to ROUTE-514.');
    const next = await propose('Checkout journey links ROUTE-514 to LEDGER-318.');
    const last = await propose('Checkout journey ends at LEDGER-318.');
    const hidden = await propose('Checkout journey WIDGET-812 and LEDGER-318.', writer, true);
    const unrelated = await propose('Checkout journey WIDGET-812 and LEDGER-318.', other);
    const get = (max_bytes: number) =>
      call(reader, 'get_context', { query: 'checkout journey', max_bytes, limit: 10 });
    const body = await get(12000);
    expect(body.context).toHaveLength(4);
    expect(JSON.stringify(body)).not.toContain(hidden);
    expect(JSON.stringify(body)).not.toContain(unrelated);
    const edges = body.related_context.knowledge_graph.edges;
    expect(
      edges.some(
        (edge: { source: { record_id: string }; target: { record_id: string }; hops: number }) =>
          edge.hops === 3 &&
          [first, last].includes(edge.source.record_id) &&
          [first, last].includes(edge.target.record_id),
      ),
    ).toBe(true);
    expect(edges.some((edge: { hops: number }) => edge.hops === 2)).toBe(true);
    for (const edge of edges) {
      expect(edge.source.version).toBe(1);
      expect(edge.target.version).toBe(1);
      expect(edge.via?.length ?? 0).toBe(edge.hops - 1);
    }
    for (const max of [512, 1200, 2400, 12000]) {
      const result = await get(max);
      const { context, overlapping_work, related_context } = result;
      const size = Buffer.byteLength(
        JSON.stringify({ context, overlapping_work, related_context }),
      );
      expect(size).toBeLessThanOrEqual(max);
      expect(result.budget.selected_bytes).toBe(size);
      const ids = new Set(context.map((row: { id: string }) => row.id));
      for (const edge of related_context.knowledge_graph?.edges ?? []) {
        for (const node of [edge.source, edge.target, ...(edge.via ?? [])])
          expect(ids.has(node.record_id)).toBe(true);
      }
    }
    await f.owner.query(
      "UPDATE app.records SET expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1",
      [bridge],
    );
    const fresh = await get(12000);
    expect(JSON.stringify(fresh)).not.toContain(bridge);
    expect(JSON.stringify(fresh)).toContain(next);
    expect(JSON.stringify(fresh.related_context.knowledge_graph ?? {})).not.toContain(first);
  } finally {
    await app.close();
    await f.db.close();
  }
});
test('a graph never displaces primary context or unlinked records', () => {
  const context = [
    { id: randomUUID(), version: 1, title: 'LaunchPanel' },
    { id: randomUUID(), version: 1, title: 'LaunchPanel' },
  ];
  const related = { results: [], truncated: false };
  const bytes = Buffer.byteLength(
    JSON.stringify({ context, overlapping_work: [], related_context: related }),
  );
  expect(contextGraph(context, [], related, bytes).related_context).toEqual(related);
  expect(contextGraph(context, [], related, 12000).related_context).toHaveProperty(
    'knowledge_graph',
  );
});
