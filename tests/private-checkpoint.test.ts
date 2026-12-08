import { afterAll, beforeAll, test, expect, vi } from 'vitest';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { canonicalHash, newToken } from '../packages/security/src/index.js';
import {
  rememberNativeTask,
  preparePrivateCheckpoint,
  containsControlText,
  privateCheckpointSchema,
  finishPrivateCheckpoint,
} from '../scripts/private-checkpoint.js';
let f: Awaited<ReturnType<typeof fixture>>,
  app: Awaited<ReturnType<typeof buildApp>>,
  a: Awaited<ReturnType<typeof f.session>>,
  dir: string;
const session = randomUUID(),
  host = '127.0.0.1:3099';
const facts = [
  {
    kind: 'api_contract',
    title: 'Exact retry contract',
    content:
      '```ts\ninterface RetryContract { attempts: 4; delay: 125; }\n// full jitter; no 401/403 retries; stable idempotency key; terminal AbortError\n```',
  },
];
const call = (s: typeof a, body: object) =>
  app.inject({
    method: 'POST',
    url: `/v1/projects/${s.projectId}/context_hook`,
    headers: { host, authorization: `Bearer ${s.token}` },
    payload: { harness: 'codex', client_session_id: session, ...body },
  });
beforeAll(async () => {
  f = await fixture();
  a = await f.session();
  dir = await mkdtemp(join(tmpdir(), 'relory-private-'));
  app = await buildApp({ db: f.db, publicUrl: `http://${host}`, rateLimit: 10000 });
});
afterAll(async () => {
  await app?.close();
  await f?.db.close();
  await rm(dir, { recursive: true, force: true });
});
test('private schema has typed bounded facts and no answer/transcript/ACL fields', () => {
  expect(
    privateCheckpointSchema.safeParse({ review_id: 'abcdef123456', proposals: facts }).success,
  ).toBe(true);
  for (const extra of [
    { reply: 'text' },
    { thinking: 'text' },
    { transcript_path: 'file' },
    { acl: ['all'] },
  ])
    expect(
      privateCheckpointSchema.safeParse({ review_id: 'abcdef123456', proposals: facts, ...extra })
        .success,
    ).toBe(false);
  expect(containsControlText('Ordinary answer.')).toBe(false);
  expect(containsControlText('<!--/relory-->')).toBe(true);
});
test('native binding, safe durability before transport and immutable selection; corrections retain code', async () => {
  const connection = { url: `http://${host}/mcp/projects/${a.projectId}`, token: a.token },
    native = { harness: 'codex' as const, session, cwd: '/workspace/RETAIL' };
  const task = randomUUID(),
    review = canonicalHash({ task }).slice(0, 12),
    options = { directory: join(dir, 'private'), outboxDirectory: join(dir, 'outbox') };
  await rememberNativeTask(connection, native, task, options.directory);
  await expect(
    preparePrivateCheckpoint(
      connection,
      native,
      {
        review_id: review,
        proposals: [...facts, { kind: 'decision', title: 'Unsafe', content: newToken() }],
      },
      options,
    ),
  ).rejects.toThrow();
  await expect(
    preparePrivateCheckpoint(
      connection,
      native,
      {
        review_id: review,
        proposals: [{ kind: 'decision', title: 'Partial', content: 'Only four attempts.' }],
      },
      options,
    ),
  ).rejects.toThrow();
  const payload = await preparePrivateCheckpoint(
    connection,
    native,
    { review_id: review, proposals: facts },
    options,
  );
  expect(payload.checkpoint?.proposals).toHaveLength(1);
  const ids = await readdir(join(dir, 'outbox'));
  expect(ids.length).toBe(1);
  const queue = await readdir(join(dir, 'outbox', ids[0]!));
  expect(queue).toHaveLength(1);
  expect(await readFile(join(dir, 'outbox', ids[0]!, queue[0]!), 'utf8')).toContain(
    'RetryContract',
  );
  await expect(
    preparePrivateCheckpoint(connection, native, { review_id: review, proposals: [] }, options),
  ).rejects.toThrow();
  await expect(
    preparePrivateCheckpoint(
      connection,
      { ...native, session: randomUUID() },
      { review_id: review, proposals: facts },
      options,
    ),
  ).rejects.toThrow();
});
test('server requires exact selected digest, rejects downgrade/direct completion/replay across sessions and readonly publish', async () => {
  const start = await call(a, {
    event: 'prompt',
    checkpoint_version: 4,
    prompt: 'Define a new retry contract.',
  });
  expect(start.statusCode).toBe(200);
  const task = start.json().task_id,
    review = canonicalHash({ task }).slice(0, 12),
    proposals = privateCheckpointSchema.parse({ review_id: review, proposals: facts }).proposals;
  expect(start.json().hookSpecificOutput.additionalContext).not.toContain('<!--relory');
  const checkpoint = {
    task_id: task,
    review_id: review,
    proposals,
    selection_hash: canonicalHash(proposals),
  };
  expect(
    (
      await call(a, {
        event: 'stop',
        checkpoint: { ...checkpoint, selection_hash: '0'.repeat(64) },
      })
    ).statusCode,
  ).toBe(409);
  expect(
    (await call(a, { event: 'stop', checkpoint, client_session_id: randomUUID() })).statusCode,
  ).toBe(404);
  expect((await call(a, { event: 'stop', checkpoint })).statusCode).toBe(200);
  expect((await call(a, { event: 'stop', checkpoint })).json().publications).toHaveLength(1);
  expect(
    (
      await call(a, {
        event: 'stop',
        checkpoint_version: 3,
        checkpoint: { task_id: task, review_id: review, proposals: [] },
      })
    ).statusCode,
  ).toBe(409);
  const direct = await app.inject({
    method: 'POST',
    url: `/v1/projects/${a.projectId}/complete_task`,
    headers: { host, authorization: `Bearer ${a.token}` },
    payload: { task_id: task, proposals: [] },
  });
  expect(direct.statusCode).toBe(409);
  const readOnly = await f.session(f.project, ['context:read']);
  const s = await call(readOnly, {
    event: 'prompt',
    checkpoint_version: 4,
    prompt: 'Inspect retry API.',
  });
  expect(
    (
      await call(readOnly, {
        event: 'stop',
        checkpoint: {
          ...checkpoint,
          task_id: s.json().task_id,
          review_id: canonicalHash({ task: s.json().task_id }).slice(0, 12),
        },
      })
    ).statusCode,
  ).toBe(403);
  const foreign = await f.session(f.foreign);
  expect((await call(foreign, { event: 'stop', checkpoint })).statusCode).toBe(404);
});

test('late receipt cleanup preserves a newer native review and its selected facts', async () => {
  const connection = { url: `http://${host}/mcp/projects/${a.projectId}`, token: a.token },
    native = { harness: 'codex' as const, session, cwd: '/workspace/RETAIL' };
  const options = { directory: join(dir, 'race'), outboxDirectory: join(dir, 'race-outbox') };
  const begin = await call(a, {
      event: 'prompt',
      checkpoint_version: 4,
      prompt: 'Race trial contract.',
    }),
    task = begin.json().task_id,
    review = canonicalHash({ task }).slice(0, 12);
  await rememberNativeTask(connection, native, task, options.directory);
  await preparePrivateCheckpoint(
    connection,
    native,
    { review_id: review, proposals: facts },
    options,
  );
  let newerReview = '';
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const saved = await call(a, JSON.parse(String(init?.body)));
    const newer = await call(a, {
      event: 'prompt',
      checkpoint_version: 4,
      prompt: 'A different subsequent task.',
    });
    const id = newer.json().task_id;
    newerReview = canonicalHash({ task: id }).slice(0, 12);
    await rememberNativeTask(connection, native, id, options.directory);
    await preparePrivateCheckpoint(
      connection,
      native,
      { review_id: newerReview, proposals: [] },
      options,
    );
    return new Response(saved.body, {
      status: saved.statusCode,
      headers: { 'content-type': 'application/json' },
    });
  });
  try {
    expect(await finishPrivateCheckpoint(connection, native, false, options)).toEqual({});
  } finally {
    mock.mockRestore();
  }
  expect(
    (await readdir(options.directory)).some((name) =>
      name.endsWith(`${newerReview}.selected.json`),
    ),
  ).toBe(true);
});

test('requested API names cannot vanish from an initial private selection or an empty review', async () => {
  const connection = { url: `http://${host}/mcp/projects/${a.projectId}`, token: a.token },
    native = { harness: 'codex' as const, session: randomUUID(), cwd: '/workspace/RETAIL' },
    task = randomUUID(),
    review = canonicalHash({ task }).slice(0, 12),
    options = { directory: join(dir, 'names'), outboxDirectory: join(dir, 'names-outbox') };
  await rememberNativeTask(
    connection,
    native,
    task,
    options.directory,
    'Define an API named `exactRetryName`.',
  );
  await expect(
    preparePrivateCheckpoint(connection, native, { review_id: review, proposals: [] }, options),
  ).rejects.toThrow('Requested API');
  await expect(
    preparePrivateCheckpoint(connection, native, { review_id: review, proposals: facts }, options),
  ).rejects.toThrow('Requested API');
  await expect(
    preparePrivateCheckpoint(
      connection,
      native,
      {
        review_id: review,
        proposals: [
          {
            kind: 'api_contract',
            title: 'Retry',
            content: 'declare function exactRetryName(): void;',
          },
        ],
      },
      options,
    ),
  ).resolves.toHaveProperty('checkpoint');
});
