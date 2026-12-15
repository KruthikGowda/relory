import { randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';

test('project inventory excludes restricted, source and other projects and guards exact reads', async () => {
  const f = await fixture();
  const app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3000', rateLimit: 10000 });
  const writer = await f.session(f.project, [
    'context:read',
    'context:read_restricted',
    'context:publish',
  ]);
  const other = await f.session(f.unrelated);
  const worker = await f.session(f.project, ['context:read'], true);
  const call = (session: typeof writer, name: string, payload: object) =>
    app.inject({
      method: 'POST',
      url: `/v1/projects/${session.projectId}/${name}`,
      headers: { host: '127.0.0.1:3000', authorization: `Bearer ${session.token}` },
      payload,
    });
  const publish = async (session: typeof writer, restricted = false) => {
    const response = await call(session, 'propose_context', {
      idempotency_key: randomUUID(),
      kind: 'observation',
      title: 'Inventory example',
      content: 'An ordinary project observation.',
      paths: [],
      restricted,
    });
    expect(response.statusCode).toBe(200);
    return response.json().id as string;
  };
  try {
    const one = await publish(writer);
    const two = await publish(writer);
    const restricted = await publish(writer, true);
    const foreign = await publish(other);
    const source = await publish(writer);
    const sourceId = randomUUID();
    await f.owner.query(
      `INSERT INTO app.source_registry(id,organization_id,project_id,source_type,source_ref,state,webhook_secret_ciphertext,webhook_secret_nonce,webhook_secret_tag)
       VALUES($1,$2,$3,'gitlab_project','example/project','registered',$4,$5,$6)`,
      [sourceId, f.org, f.project, Buffer.alloc(32), Buffer.alloc(12), Buffer.alloc(16)],
    );
    await f.owner.query(
      'INSERT INTO app.source_record_lineage(organization_id,project_id,source_id,record_id) VALUES($1,$2,$3,$4)',
      [f.org, f.project, sourceId, source],
    );
    const first = await call(writer, 'context_inventory', { limit: 1 });
    expect(first.statusCode).toBe(200);
    const page = first.json();
    expect(page.has_more).toBe(true);
    const second = await call(writer, 'context_inventory', {
      limit: 1,
      after: page.next_after,
      snapshot: page.snapshot,
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().has_more).toBe(false);
    const ids = [...page.records, ...second.json().records].map((r) => r.id);
    expect(ids.sort()).toEqual([one, two].sort());
    for (const id of [restricted, foreign, source])
      expect(
        (await call(writer, 'read_context', { id, inventory_snapshot: page.snapshot })).statusCode,
      ).toBe(404);
    expect(
      (await call(writer, 'read_context', { id: one, inventory_snapshot: page.snapshot }))
        .statusCode,
    ).toBe(200);
    expect((await call(worker, 'context_inventory', {})).statusCode).toBe(403);
    expect((await call(writer, 'context_inventory', { after: page.next_after })).statusCode).toBe(
      400,
    );
    await publish(writer);
    expect(
      (
        await call(writer, 'context_inventory', {
          after: page.next_after,
          snapshot: page.snapshot,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (await call(writer, 'read_context', { id: one, inventory_snapshot: page.snapshot }))
        .statusCode,
    ).toBe(409);
  } finally {
    await app.close();
    await f.db.close();
  }
});
