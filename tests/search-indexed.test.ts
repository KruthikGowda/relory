import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from './helpers.js';
let f: Awaited<ReturnType<typeof fixture>>,
  app: Awaited<ReturnType<typeof buildApp>>,
  s: Awaited<ReturnType<typeof f.session>>;
const host = '127.0.0.1:3099';
const call = (name: string, payload: object) =>
  app.inject({
    method: 'POST',
    url: `/v1/projects/${f.project}/${name}`,
    headers: { host, authorization: `Bearer ${s.token}` },
    payload,
  });
const seed = async (title: string, content: string, extra: object = {}) => {
  const r = await call('propose_context', {
    idempotency_key: randomUUID(),
    kind: 'decision',
    title,
    content,
    paths: ['src/queue'],
    ...extra,
  });
  expect(r.statusCode).toBe(200);
  return r.json();
};
beforeAll(async () => {
  f = await fixture();
  s = await f.session();
  app = await buildApp({ db: f.db, publicUrl: `http://${host}`, rateLimit: 10000 });
});
afterAll(async () => {
  await app?.close();
  await f?.db.close();
});
test('unreadable exact matches cannot suppress authorized concept fallback', async () => {
  const hidden = await seed('Hidden replay transport', 'The replay transport is private.');
  await f.owner.query('UPDATE app.records SET restricted=true WHERE id=$1', [hidden.id]);
  const visible = await seed('Queue retry boundary', 'The queue owns retry behavior.');
  const r = await call('search_context', { query: 'replay' });
  expect(r.statusCode).toBe(200);
  expect(r.json().results.map((x: { id: string }) => x.id)).toContain(visible.id);
  expect(r.body).not.toContain(hidden.id);
  expect(r.body).not.toContain('Hidden replay');
});
test('an indexed historical candidate cannot replace the latest eligible version', async () => {
  const old = await seed(
    'Obsolete quasar transport',
    'The obsolete quasar transport used a dedicated channel.',
    { valid_from: '2024-01-01T00:00:00Z' },
  );
  const current = await seed('Current transport', 'The current channel uses typed delivery.', {
    record_id: old.id,
    expected_version: 1,
  });
  expect(current.version).toBe(2);
  // Simulate overlapping legacy validity intervals. Latest eligible version must
  // still win, even when only the obsolete version matches the text index.
  await f.owner.query('UPDATE app.record_versions SET valid_until=NULL WHERE record_id=$1', [
    old.id,
  ]);
  const now = await call('search_context', { query: 'quasar' });
  expect(now.statusCode).toBe(200);
  expect(now.json().results.map((x: { id: string }) => x.id)).not.toContain(old.id);
  const historical = await call('search_context', {
    query: 'quasar',
    as_of: '2025-01-15T00:00:00Z',
  });
  expect(historical.statusCode).toBe(200);
  expect(historical.json().results).toContainEqual(
    expect.objectContaining({ id: old.id, version: 1 }),
  );
});
test('finds exact mixed-case identifiers next to project acronyms in both retrieval paths', async () => {
  const symbol = 'ReloryAutoRetailCodex20261113v2';
  const created = await seed(
    'Local label validation contract',
    `The ${symbol} interface trims labels.`,
  );
  for (const operation of ['get_context', 'search_context']) {
    const response = await call(operation, { query: symbol });
    expect(response.statusCode).toBe(200);
    const result = response.json();
    expect(result.context ?? result.results).toContainEqual(
      expect.objectContaining({ id: created.id }),
    );
  }
});
