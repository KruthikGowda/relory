import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { getContextSchema, startTaskSchema } from '../packages/domain/src/index.js';
import { tokenDigest } from '../packages/security/src/index.js';
import { fixture } from './helpers.js';

let f: Awaited<ReturnType<typeof fixture>>;
let app: Awaited<ReturnType<typeof buildApp>>;
const host = '127.0.0.1:3077';

it('defaults task context to a smaller retrieval envelope while allowing explicit expansion', () => {
  const getContext = getContextSchema.parse({ query: 'shared component API' });
  expect(getContext).toMatchObject({ limit: 3, max_bytes: 2500 });
  const startTask = startTaskSchema.parse({
    query: 'shared component API',
    summary: 'Implement shared component',
    paths: ['packages/design'],
    idempotency_key: 'shared-component-task-01',
  });
  expect(startTask).toMatchObject({ limit: 3, max_bytes: 2500 });
  expect(startTaskSchema.parse({ ...startTask, limit: 7, max_bytes: 8000 })).toMatchObject({
    limit: 7,
    max_bytes: 8000,
  });
});

beforeAll(async () => {
  f = await fixture();
  app = await buildApp({ db: f.db, publicUrl: `http://${host}`, rateLimit: 10000 });
});

afterAll(async () => {
  await app?.close();
  await f?.db.close();
});

it('retrieves project-scoped task context and announces work in one operation', async () => {
  const session = await f.session(f.project);
  const payload = {
    query: 'refund retry contract',
    summary: 'Implement refund retries',
    paths: ['src/refunds'],
    idempotency_key: 'refund-retries-task-01',
  };
  const request = () =>
    app.inject({
      method: 'POST',
      url: `/v1/projects/${f.project}/start_task`,
      headers: {
        host,
        authorization: `Bearer ${session.token}`,
        'content-type': 'application/json',
      },
      payload,
    });
  const [response, duplicate] = await Promise.all([request(), request()]);

  expect(response.statusCode).toBe(200);
  expect(duplicate.statusCode).toBe(200);
  const body = response.json();
  const duplicateBody = duplicate.json();
  expect(body.project_id).toBe(f.project);
  expect(body.task_context.project_revision).toBeTruthy();
  expect(body.task_context.budget.max_bytes).toBe(2500);
  expect(body.work_lease).toMatchObject({
    version: 1,
    conflicts: [],
  });
  expect(body.work_lease.id).toBeTruthy();
  expect(body.changes_checkpoint.cursor).toBeTruthy();
  expect(body.changes_checkpoint.changes).toEqual([]);
  expect(duplicateBody.work_lease.id).toBe(body.work_lease.id);
  expect([body.work_lease.replayed, duplicateBody.work_lease.replayed].sort()).toEqual([
    false,
    true,
  ]);
  expect(JSON.stringify(duplicateBody)).not.toContain('announce_request_hash');

  const conflict = await app.inject({
    method: 'POST',
    url: `/v1/projects/${f.project}/start_task`,
    headers: {
      host,
      authorization: `Bearer ${session.token}`,
      'content-type': 'application/json',
    },
    payload: { ...payload, summary: 'Different task summary' },
  });
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().code).toBe('IDEMPOTENCY_CONFLICT');

  const leases = await f.owner.query(
    'SELECT project_id,session_id,summary,paths,announce_idempotency_hash FROM app.work_leases WHERE id=$1',
    [body.work_lease.id],
  );
  expect(leases.rows[0]).toMatchObject({
    project_id: f.project,
    session_id: session.id,
    summary: 'Implement refund retries',
    paths: ['src/refunds'],
    announce_idempotency_hash: tokenDigest('refund-retries-task-01'),
  });
});

it('requires work:write before retrieving context or creating a lease', async () => {
  const session = await f.session(f.project, ['context:read']);
  const before = await f.owner.query('SELECT count(*)::int AS count FROM app.work_leases');
  const response = await app.inject({
    method: 'POST',
    url: `/v1/projects/${f.project}/start_task`,
    headers: {
      host,
      authorization: `Bearer ${session.token}`,
      'content-type': 'application/json',
    },
    payload: {
      query: 'private implementation detail',
      summary: 'Unauthorized task',
      paths: ['src/private'],
      idempotency_key: 'unauthorized-task-01',
    },
  });

  expect(response.statusCode).toBe(403);
  expect(response.json().code).toBe('FORBIDDEN');
  const leases = await f.owner.query('SELECT count(*)::int AS count FROM app.work_leases');
  expect(leases.rows[0]?.count).toBe(before.rows[0]?.count);
});

it('rejects partially populated work announcement idempotency metadata', async () => {
  const session = await f.session(f.project);
  const insert = (idempotencyHash: string | null, requestHash: string | null) =>
    f.owner.query(
      `INSERT INTO app.work_leases(
         organization_id,project_id,id,session_id,summary,paths,expires_at,
         announce_idempotency_hash,announce_request_hash
       ) VALUES($1,$2,$3,$4,'Invalid fixture',ARRAY['src/invalid'],clock_timestamp()+interval '1 hour',$5,$6)`,
      [f.org, f.project, randomUUID(), session.id, idempotencyHash, requestHash],
    );

  await expect(insert(tokenDigest('partial-key'), null)).rejects.toMatchObject({ code: '23514' });
  await expect(insert(null, tokenDigest('partial-request'))).rejects.toMatchObject({
    code: '23514',
  });
});
