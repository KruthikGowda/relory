import assert from 'node:assert/strict';
import { fixture } from '../tests/helpers.js';
import { buildApp } from '../apps/api/src/app.js';

// Synthetic sessions and source content only; this does not claim live harness automation.
const f = await fixture();
const app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3000' });
try {
  const a = await f.session();
  const b = await f.session();
  const reviewer = await f.session(f.project, ['context:read', 'context:review']);
  const consumer = await f.session(f.consumer);
  const unrelated = await f.session(f.unrelated);
  const call = async (s: typeof a, name: string, payload: Record<string, unknown>) => {
    const response = await app.inject({
      method: 'POST',
      url: `/v1/projects/${s.projectId}/${name}`,
      headers: { host: '127.0.0.1:3000', authorization: `Bearer ${s.token}` },
      payload,
    });
    return { status: response.statusCode, data: response.json() };
  };
  assert.equal(
    (
      await call(a, 'manage_work', {
        action: 'announce',
        summary: 'Schema migration',
        paths: ['db/migrations'],
      })
    ).status,
    200,
  );
  const created = await call(a, 'propose_context', {
    idempotency_key: 'schema-demo-001',
    kind: 'database_change',
    title: 'Refund idempotency migration',
    content: 'Migration 002 adds a unique idempotency index.',
    paths: ['db/migrations/002.sql'],
  });
  assert.equal(created.status, 200);
  assert.equal(
    (
      await call(reviewer, `records/${created.data.id}/review`, {
        expected_version: 1,
        state: 'accepted',
      })
    ).status,
    200,
  );
  assert.equal((await call(b, 'read_context', { id: created.data.id })).data.state, 'accepted');
  const overlap = await call(b, 'manage_work', {
    action: 'announce',
    summary: 'Related schema change',
    paths: ['db/migrations/003.sql'],
  });
  assert.equal(overlap.data.conflicts.length, 1);
  const checkpoint = await call(b, 'get_changes', {});
  assert.equal(
    (
      await call(a, 'propose_context', {
        idempotency_key: 'schema-demo-update-001',
        record_id: created.data.id,
        expected_version: 2,
        kind: 'database_change',
        title: 'Refund migration update',
        content: 'Migration 002 uses a concurrent index creation strategy.',
        paths: ['db/migrations/002.sql'],
      })
    ).status,
    200,
  );
  const changes = await call(b, 'get_changes', { cursor: checkpoint.data.cursor });
  assert.equal(changes.data.changes.length, 1);
  assert.equal((await call(unrelated, 'read_context', { id: created.data.id })).status, 404);
  await f.owner.query('UPDATE app.projects SET share_agent_contracts=true WHERE id=$1', [
    f.project,
  ]);
  const contract = await call(a, 'propose_context', {
    idempotency_key: 'contract-demo-001',
    kind: 'component_contract',
    title: 'Shared Button component contract',
    content:
      'export interface ButtonProps { label: string; variant?: "primary" | "secondary"; disabled?: boolean }',
    paths: ['packages/design-system/src/Button.d.ts'],
    reusable: true,
  });
  assert.equal(contract.status, 200);
  assert.equal(contract.data.state, 'accepted');
  assert.equal(contract.data.reuse_status, 'shared');
  const contractSearch = await call(consumer, 'search_context', {
    query: 'ButtonProps variant disabled',
    kinds: ['component_contract'],
  });
  assert.equal(contractSearch.status, 200);
  assert.ok(
    contractSearch.data.results.some((result: { id: string }) => result.id === contract.data.id),
  );
  const buttonInterface = await call(consumer, 'read_context', {
    id: contract.data.id,
    section: { symbol: 'ButtonProps' },
  });
  assert.equal(buttonInterface.status, 200);
  assert.match(buttonInterface.data.content, /variant\?: "primary" \| "secondary"/);
  assert.equal((await call(unrelated, 'read_context', { id: contract.data.id })).status, 404);
  assert.equal((await call(consumer, 'read_context', { id: created.data.id })).status, 404);
  process.stdout.write(
    'PASS: synthetic approval workflow, overlap, revisions, reusable ButtonProps contract search/read, explicit consumer dependency, and unrelated-project isolation.\n',
  );
} finally {
  await app.close();
  await f.db.close();
}
