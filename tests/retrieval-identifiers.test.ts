import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { canonicalHash, tokenDigest } from '../packages/security/src/index.js';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from './helpers.js';
import { lexicalBaseline } from './identifier-ranking-fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let baseline: Awaited<ReturnType<typeof buildApp>>;
let session: Awaited<ReturnType<Awaited<ReturnType<typeof fixture>>['session']>>;
let target: string;
const host = '127.0.0.1:3098';
const call = (server: typeof app, operation: string, payload: object) =>
  server.inject({
    method: 'POST',
    url: `/v1/projects/${f.project}/${operation}`,
    headers: { host, authorization: `Bearer ${session.token}` },
    payload,
  });
async function seed(title: string, content: string, token = session.token) {
  const response = await app.inject({
    method: 'POST',
    url: `/v1/projects/${token === session.token ? f.project : f.unrelated}/propose_context`,
    headers: { host, authorization: `Bearer ${token}` },
    payload: { idempotency_key: randomUUID(), kind: 'decision', title, content, paths: [] },
  });
  expect(response.statusCode).toBe(200);
  return response.json().id as string;
}
beforeAll(async () => {
  f = await fixture();
  session = await f.session();
  app = await buildApp({ db: f.db, publicUrl: `http://${host}`, rateLimit: 10000 });
  baseline = await buildApp({
    db: lexicalBaseline(f.db),
    publicUrl: `http://${host}`,
    rateLimit: 10000,
  });
  target = await seed(
    'Session loader contract',
    'The loadUserToken function validates the session.',
  );
  await seed(
    'Load user token usage examples',
    'Load user token examples explain the load user token flow.',
  );
  await seed(
    'Session loader alternatives',
    'The loadUserTokenExtra function is a separate helper.',
  );
  const other = await f.session(f.unrelated);
  await seed(
    'Session loader contract',
    'The loadUserToken function validates the session.',
    other.token,
  );
}, 120000);
afterAll(async () => {
  await app?.close();
  await baseline?.close();
  await f?.db.close();
});

test('ranks exact symbols ahead of split-word matches in both retrieval routes', async () => {
  for (const operation of ['get_context', 'search_context']) {
    const payload = { query: 'loadUserToken', limit: 5 };
    const old = await call(baseline, operation, payload);
    const current = await call(app, operation, payload);
    expect(old.statusCode).toBe(200);
    expect(current.statusCode).toBe(200);
    const ids = (response: typeof current) =>
      (response.json().context ?? response.json().results).map((row: { id: string }) => row.id);
    expect(ids(current)[0]).toBe(target);
    expect(ids(old)).toContain(target);
    expect(ids(current).filter((id: string) => id === target)).toHaveLength(1);
    expect(ids(current)).toHaveLength(ids(old).length);
  }
});

test('identifier ranking preserves cursor order and result budgets', async () => {
  const first = await call(app, 'search_context', { query: 'loadUserToken', limit: 1 });
  expect(first.statusCode).toBe(200);
  expect(first.json().results[0].id).toBe(target);
  const cursor = first.json().next_cursor as string;
  expect(cursor).toBeTruthy();
  const second = await call(app, 'search_context', {
    query: 'loadUserToken',
    limit: 1,
    cursor,
  });
  expect(second.statusCode).toBe(200);
  expect(second.json().results[0].id).not.toBe(target);
  expect(Buffer.byteLength(second.body)).toBeLessThanOrEqual(second.json().budget.max_bytes);
});

test('requests a new first page when an identifier cursor predates the ranking change', async () => {
  const query = 'loadUserToken';
  const first = await call(app, 'search_context', { query, limit: 1 });
  expect(first.statusCode).toBe(200);
  const cursor = first.json().next_cursor as string;
  expect(cursor).toBeTruthy();
  await f.owner.query('UPDATE app.feed_cursors SET query_hash=$1 WHERE handle_hash=$2', [
    canonicalHash({ query, kinds: null }),
    tokenDigest(cursor),
  ]);
  const page = await call(app, 'search_context', { query, limit: 1, cursor });
  expect(page.statusCode).toBe(409);
  expect(page.json().code).toBe('SEARCH_CURSOR_STALE');
});
