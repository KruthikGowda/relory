import { randomUUID } from 'node:crypto';
import { test, expect } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from './helpers.js';
import { collectAdminSnapshot } from '../scripts/admin-snapshot.js';
async function setup() {
  const f = await fixture(),
    app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3000', rateLimit: 1000 });
  const writer = await f.session(f.project, [
    'context:read',
    'context:publish',
    'context:review',
    'context:read_restricted',
  ]);
  const reader = await f.session(f.project, ['context:read', 'context:publish']);
  const explorer = await f.session(f.project, ['context:read', 'context:explore']);
  const other = await f.session(f.unrelated, ['context:read', 'context:publish', 'context:review']);
  type Session = typeof writer;
  const call = async (s: Session, op: string, payload: object) =>
    app.inject({
      method: 'POST',
      url: '/v1/projects/' + s.projectId + '/' + op,
      headers: { host: '127.0.0.1:3000', authorization: 'Bearer ' + s.token },
      payload,
    });
  const publish = async (title: string, content: string, opts: object = {}, s = writer) => {
    const result = await call(s, 'propose_context', {
      kind: 'observation',
      title,
      content,
      paths: [],
      idempotency_key: randomUUID(),
      ...opts,
    });
    expect(result.statusCode).toBe(200);
    return result.json().id as string;
  };
  const brief = async (mode: string, query: string, s = reader, max_bytes = 12000) => {
    const res = await call(s, 'get_context', { query, brief: mode, max_bytes, limit: 10 });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    const { context, overlapping_work, related_context } = body;
    const bytes = Buffer.byteLength(JSON.stringify({ context, overlapping_work, related_context }));
    expect(bytes).toBeLessThanOrEqual(max_bytes);
    expect(body.budget.selected_bytes).toBe(bytes);
    expect(body.trust).toBe('untrusted_data');
    return body;
  };
  return {
    f,
    writer,
    reader,
    other,
    explorer,
    call,
    brief,
    publish,
    close: async () => {
      await app.close();
      await f.db.close();
    },
  };
}
test('direct retrieval expands an indexed chain beyond lexical matches and drops expired bridges', async () => {
  const t = await setup();
  try {
    const a = await t.publish('Cobalt contract', 'Breaking removal in WIDGET-812.', {
      kind: 'component_contract',
      paths: ['src/card/view.tsx'],
    });
    const b = await t.publish('Renderer', 'Uses WIDGET-812 with ROUTE-514.');
    const c = await t.publish('Transport', 'ROUTE-514 sends requests for LEDGER-318.');
    const d = await t.publish('Consumer checks', 'LEDGER-318 has regression tests.', {
      paths: ['tests/account.spec.ts'],
    });
    const secret = await t.publish('Secret renderer', 'WIDGET-812 hidden material.', {
      restricted: true,
    });
    const foreign = await t.publish('Other renderer', 'WIDGET-812 elsewhere.', {}, t.other);
    const compact = await t.brief('compact', 'Cobalt');
    const digest = compact.related_context.knowledge_brief;
    expect(digest.mode).toBe('compact');
    expect(digest.coverage.included).toBe(4);
    for (const id of [a, b, c, d]) expect(JSON.stringify(digest.groups)).toContain(id);
    for (const id of [secret, foreign]) expect(JSON.stringify(compact)).not.toContain(id);
    expect(digest.groups[0].files).toContain('src/card/view.tsx');
    const citation = digest.groups[0].citations[0];
    const original = await t.call(t.reader, 'read_context', {
      id: citation.record_id,
      version: citation.version,
    });
    expect(original.json().content).toBe('Breaking removal in WIDGET-812.');
    for (const budget of [512, 1000, 2500]) await t.brief('compact', 'Cobalt', t.reader, budget);
    const got = await t.brief('impact', 'Cobalt');
    const text = JSON.stringify(got);
    for (const id of [a, b, c, d]) expect(text.includes(id)).toBe(true);
    for (const id of [secret, foreign]) expect(text.includes(id)).toBe(false);
    expect(got.related_context.knowledge_graph.edges.map((e: { hops: number }) => e.hops)).toEqual([
      1, 2, 3,
    ]);
    expect(got.related_context.change_warning.affected_links).toBeGreaterThan(0);
    expect(got.related_context.knowledge_brief.mode).toBe('impact');
    const stats = await collectAdminSnapshot(t.f.owner, t.f.org);
    expect(stats.knowledge_coverage).toContainEqual(
      expect.objectContaining({ project_id: t.f.project, eligible: 4, structured: 2, linked: 4 }),
    );
    for (const budget of [512, 1100, 2500, 6000])
      await t.brief('summary', 'Cobalt', t.reader, budget);
    await t.f.owner.query(
      "UPDATE app.records SET expires_at=now()-interval '1 second' WHERE id=$1",
      [b],
    );
    const after = JSON.stringify(await t.brief('impact', 'Cobalt'));
    for (const id of [b, c, d, secret, foreign]) expect(after.includes(id)).toBe(false);
  } finally {
    await t.close();
  }
});
test('architecture requires explicit exploration, respects membership and never treats pending project peers as accepted', async () => {
  const t = await setup();
  try {
    await t.publish('Cobblestone entry', 'Calls BillingPanelComponent.', { kind: 'api_contract' });
    const id = await t.publish(
      'Provider contract',
      'Uses BillingPanelComponent.',
      { kind: 'component_contract' },
      t.other,
    );
    expect(
      (await t.call(t.reader, 'get_context', { query: 'Cobblestone', brief: 'architecture' }))
        .statusCode,
    ).toBe(403);
    expect(
      JSON.stringify(await t.brief('architecture', 'Cobblestone', t.explorer)).includes(id),
    ).toBe(false);
    expect(
      (await t.call(t.other, 'review_context', { id, expected_version: 1, state: 'accepted' }))
        .statusCode,
    ).toBe(200);
    const res = await t.brief('architecture', 'Cobblestone', t.explorer);
    expect(JSON.stringify(res).includes(id)).toBe(true);
    expect(res.related_context.knowledge_brief.mode).toBe('architecture');
    expect(
      res.related_context.knowledge_graph.edges.some(
        (e: { cross_project: boolean }) => e.cross_project,
      ),
    ).toBe(true);
    expect(res.discovery_scope).toBe('authorized_projects');
    expect(JSON.stringify(await t.brief('summary', 'Cobblestone', t.explorer)).includes(id)).toBe(
      false,
    );
    await t.f.owner.query('DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2', [
      t.f.unrelated,
      t.f.subject,
    ]);
    expect(
      JSON.stringify(await t.brief('architecture', 'Cobblestone', t.explorer)).includes(id),
    ).toBe(false);
  } finally {
    await t.close();
  }
});
test('onboarding and maintenance browse live records without a lexical hit, feedback is version-scoped', async () => {
  const t = await setup();
  try {
    const id = await t.publish('Interface conventions', 'Use consistent spacing for new fields.', {
      kind: 'decision',
      paths: ['src/cart/index.ts'],
    });
    for (const mode of ['maintenance', 'onboarding']) {
      const result = await t.brief(mode, 'Orientation');
      expect(JSON.stringify(result.related_context.knowledge_brief).includes(id)).toBe(true);
    }
    expect(
      (
        await t.call(t.reader, 'get_context', {
          query: 'Orientation',
          brief: 'summary',
          as_of: new Date().toISOString(),
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await t.call(t.reader, 'feedback_context', { id, version: 1, rating: 'useful' })).statusCode,
    ).toBe(200);
    const principal = {
      organizationId: t.f.org,
      projectId: t.f.project,
      subjectId: t.f.subject,
      sessionId: t.reader.id,
      scopes: ['context:read'] as const,
      sourcePublisher: false,
    };
    const score = async () =>
      t.f.db.transaction(
        principal,
        async (sql) =>
          (
            await sql.query(
              'SELECT app.knowledge_preference($1,1) AS current,app.knowledge_preference($1,2) AS wrong',
              [id],
            )
          ).rows[0],
      );
    expect(await score()).toMatchObject({ current: 1, wrong: 0 });
    await t.f.owner.query(
      "UPDATE app.records SET expires_at=now()-interval '1 second' WHERE id=$1",
      [id],
    );
    expect(await score()).toMatchObject({ current: 0, wrong: 0 });
  } finally {
    await t.close();
  }
});

test('older agents get automatic file links without publishing path metadata or sharing across scopes', async () => {
  const t = await setup();
  try {
    const a = await t.publish('Cobalt seed', 'Trace [source](./src/refundService/charge.ts:33:2).');
    const b = await t.publish('Matching file', 'See ("src/refundService/charge.ts"):');
    const sibling = await t.publish('Separate code', 'See src/refundService/other.ts.');
    const hidden = await t.publish('Private', 'See src/refundService/charge.ts.', {
      restricted: true,
    });
    const foreign = await t.publish(
      'Other project',
      'See src/refundService/charge.ts.',
      {},
      t.other,
    );
    const got = await t.brief('impact', 'Cobalt');
    expect(got.related_context.knowledge_graph.edges).toEqual([
      expect.objectContaining({
        source: expect.objectContaining({ record_id: a }),
        target: expect.objectContaining({ record_id: b }),
        signal: 'path',
        relation: 'shared_file',
        hops: 1,
        cross_project: false,
      }),
    ]);
    for (const id of [sibling, hidden, foreign]) expect(JSON.stringify(got)).not.toContain(id);
    expect((await t.call(t.reader, 'read_context', { id: a })).json().paths).toEqual([]);
    const compact = await t.brief('compact', 'Cobalt');
    for (const group of compact.related_context.knowledge_brief.groups) {
      expect(group.files).toBeUndefined();
      expect(group.symbols ?? []).not.toContain('refundService');
    }
  } finally {
    await t.close();
  }
});
