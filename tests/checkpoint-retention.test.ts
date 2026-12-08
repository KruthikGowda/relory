import { afterAll, beforeAll, test, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, canonicalHash } from '../packages/security/src/index.js';
let f: Awaited<ReturnType<typeof fixture>>,
  app: Awaited<ReturnType<typeof buildApp>>,
  s: Awaited<ReturnType<typeof f.session>>,
  peer: typeof s,
  foreign: typeof s;
const host = '127.0.0.1:3281',
  logs: string[] = [];
const call = (who: typeof s, name: string, payload: object) =>
  app.inject({
    method: 'POST',
    url: `/v1/projects/${who.projectId}/${name}`,
    headers: { host, authorization: 'Bearer ' + who.token },
    payload,
  });
const hook = (who: typeof s, sid: string, event: string, extra: object = {}) =>
  call(who, 'context_hook', { harness: 'claude', client_session_id: sid, event, ...extra });
beforeAll(async () => {
  f = await fixture();
  s = await f.session();
  peer = await f.session();
  foreign = await f.session(f.foreign);
  app = await buildApp({
    db: f.db,
    publicUrl: 'http://' + host,
    rateLimit: 10000,
    logger: true,
    logStream: { write: (x) => logs.push(x) },
  });
});
afterAll(async () => {
  await app?.close();
  await f?.db.close();
});
async function start(sid: string) {
  const r = await hook(s, sid, 'prompt', {
    prompt: 'Review exact local contract.',
    checkpoint_version: 1,
  });
  expect(r.statusCode).toBe(200);
  return JSON.parse(r.json().hookSpecificOutput.additionalContext);
}
const facts = () =>
  Array.from({ length: 4 }, (_, i) => ({
    kind: 'decision',
    title: 'Atomic contract ' + i,
    content: 'ExactRule' + i + ': preserve λ, null | string, and failure semantics.',
    reusable: false,
  }));
test('four selected decisions survive a newer prompt, commit atomically, replay exactly and retain their bytes', async () => {
  const sid = randomUUID(),
    pack = await start(sid);
  await start(sid);
  const checkpoint = { task_id: pack.task_id, review_id: pack.review_id, proposals: facts() };
  const response = await hook(s, sid, 'stop', { checkpoint });
  expect(response.statusCode).toBe(200);
  const receipt = response.json();
  expect(receipt.completed).toBe(true);
  expect(receipt.publications).toHaveLength(4);
  const replay = await hook(s, sid, 'stop', { checkpoint });
  expect(replay.json().publications).toEqual(receipt.publications);
  for (const [i, row] of receipt.publications.entries()) {
    const read = await call(peer, 'read_context', { id: row.id });
    expect(read.statusCode).toBe(200);
    expect(read.json().content).toBe(checkpoint.proposals[i]!.content);
    expect((await call(foreign, 'read_context', { id: row.id })).statusCode).toBe(404);
  }
  expect(logs.join('')).not.toContain('ExactRule');
  expect(logs.join('')).not.toContain(s.token);
});
test('stale nonce, foreign session, read-only scope and malicious batch cannot partially publish', async () => {
  const sid = randomUUID(),
    pack = await start(sid),
    checkpoint = { task_id: pack.task_id, review_id: pack.review_id, proposals: facts() };
  expect((await hook(peer, sid, 'stop', { checkpoint })).statusCode).toBe(404);
  expect((await hook(s, randomUUID(), 'stop', { checkpoint })).statusCode).toBe(404);
  expect(
    (await hook(s, sid, 'stop', { checkpoint: { ...checkpoint, review_id: 'a04017d5f2d7' } }))
      .statusCode,
  ).toBe(409);
  const secret = newToken();
  const bad = {
    ...checkpoint,
    proposals: [
      ...facts(),
      { kind: 'decision', title: 'Forbidden', content: secret, reusable: false },
    ],
  };
  expect((await hook(s, sid, 'stop', { checkpoint: bad })).statusCode).toBe(422);
  expect(
    (
      await f.owner.query('SELECT completed_at FROM app.lifecycle_tasks WHERE id=$1', [
        pack.task_id,
      ])
    ).rows[0]?.completed_at,
  ).toBeNull();
  expect(logs.join('')).not.toContain(secret);
  const reader = await f.session(f.project, ['context:read']);
  const r = await hook(reader, 'reader-native-session', 'prompt', {
    prompt: 'Review contract',
    checkpoint_version: 1,
  });
  const p = JSON.parse(r.json().hookSpecificOutput.additionalContext);
  expect(
    (
      await hook(reader, 'reader-native-session', 'stop', {
        checkpoint: { ...checkpoint, task_id: p.task_id, review_id: p.review_id },
      })
    ).statusCode,
  ).toBe(403);
});

test('a late invalid proposal rolls the entire batch back instead of dropping or partially committing facts', async () => {
  const sid = randomUUID(),
    pack = await start(sid);
  const before = (await f.owner.query('SELECT count(*)::int AS n FROM app.records')).rows[0]!.n;
  const r = await hook(s, sid, 'stop', {
    checkpoint: {
      task_id: pack.task_id,
      review_id: pack.review_id,
      proposals: [
        facts()[0],
        {
          kind: 'decision',
          title: 'Invalid late path',
          content: 'Retain this only with a valid project-relative path.',
          paths: ['../outside-project'],
          reusable: false,
        },
      ],
    },
  });
  expect(r.statusCode).toBe(400);
  expect((await f.owner.query('SELECT count(*)::int AS n FROM app.records')).rows[0]!.n).toBe(
    before,
  );
});

test('completed hosts release active slots into scoped history without losing receipts or publications', async () => {
  const who = await f.session(),
    sid = randomUUID();
  const begin = await hook(who, sid, 'prompt', {
    prompt: 'Preserve the SlotArchiveRule.',
    checkpoint_version: 1,
  });
  const pack = JSON.parse(begin.json().hookSpecificOutput.additionalContext);
  const checkpoint = { task_id: pack.task_id, review_id: pack.review_id, proposals: [facts()[0]] };
  const done = await hook(who, sid, 'stop', { checkpoint });
  expect(done.statusCode).toBe(200);
  const publication = done.json().publications[0].id;
  await f.owner.query(
    "UPDATE app.lifecycle_tasks SET created_at=clock_timestamp()-interval '1 hour' WHERE id=$1",
    [pack.task_id],
  );
  for (let i = 0; i < 99; i++)
    await f.owner.query(
      `INSERT INTO app.lifecycle_tasks(organization_id,project_id,session_id,client_key,id,prompt_key,completed_at,completion_hash,completion_result)
    VALUES($1,$2,$3,$4,$5,$4,clock_timestamp(),$4,'{"completed":true,"publications":[]}'::jsonb)`,
      [f.org, who.projectId, who.id, canonicalHash({ seed: i }), randomUUID()],
    );
  const next = await hook(who, randomUUID(), 'prompt', {
    prompt: 'Begin a new independent task.',
    checkpoint_version: 1,
  });
  expect(next.statusCode).toBe(200);
  expect(
    (
      await f.owner.query('SELECT count(*)::int n FROM app.lifecycle_tasks WHERE session_id=$1', [
        who.id,
      ])
    ).rows[0]?.n,
  ).toBe(100);
  expect(
    (
      await f.owner.query('SELECT completed_at FROM app.lifecycle_task_history WHERE id=$1', [
        pack.task_id,
      ])
    ).rows[0]?.completed_at,
  ).toBeTruthy();
  const replay = await hook(who, sid, 'stop', { checkpoint });
  expect(replay.statusCode).toBe(200);
  expect(replay.json()).toMatchObject({ replayed: true, applies_to_current_task: true });
  expect(replay.json().publications[0].id).toBe(publication);
  const ack = await hook(who, sid, 'stop', {
    review_ack: 'nothing_new',
    review_id: pack.review_id,
  });
  expect(ack.json().memory_review_status).toBe('agent_reported');
  const read = await call(peer, 'read_context', { id: publication });
  expect(read.statusCode).toBe(200);
  expect(read.json().content).toBe(facts()[0]!.content);
  expect((await hook(foreign, sid, 'stop', { checkpoint })).statusCode).toBe(404);
});

test('capacity recovery never evicts unfinished tasks or borrows another session history', async () => {
  const who = await f.session();
  for (let i = 0; i < 100; i++)
    await f.owner.query(
      'INSERT INTO app.lifecycle_tasks(organization_id,project_id,session_id,client_key,id,prompt_key) VALUES($1,$2,$3,$4,$5,$4)',
      [f.org, who.projectId, who.id, canonicalHash({ pending: i }), randomUUID()],
    );
  const blocked = await hook(who, randomUUID(), 'prompt', {
    prompt: 'Never displace pending facts.',
    checkpoint_version: 1,
  });
  expect(blocked.statusCode).toBe(429);
  expect(
    (
      await f.owner.query('SELECT count(*)::int n FROM app.lifecycle_tasks WHERE session_id=$1', [
        who.id,
      ])
    ).rows[0]?.n,
  ).toBe(100);
  expect(
    (
      await f.owner.query(
        'SELECT count(*)::int n FROM app.lifecycle_task_history WHERE session_id=$1',
        [who.id],
      )
    ).rows[0]?.n,
  ).toBe(0);
});
test('short task codes bind only the authenticated host and remain retryable in history', async () => {
  const sid = randomUUID(),
    first = await start(sid);
  const newerReply = await hook(s, sid, 'prompt', {
    prompt: 'A different native task after the prior decision.',
    checkpoint_version: 1,
  });
  const newer = JSON.parse(newerReply.json().hookSpecificOutput.additionalContext);
  expect(newer.task_id).not.toBe(first.task_id);
  const short = { review_id: first.review_id, proposals: [facts()[0]] };
  const saved = await hook(s, sid, 'stop', { checkpoint: short });
  expect(saved.statusCode).toBe(200);
  expect(saved.json().task_id).toBe(first.task_id);
  expect(saved.json().applies_to_current_task).toBe(false);
  expect(
    (
      await f.owner.query('SELECT completed_at FROM app.lifecycle_tasks WHERE id=$1', [
        newer.task_id,
      ])
    ).rows[0]?.completed_at,
  ).toBeNull();
  expect((await hook(s, randomUUID(), 'stop', { checkpoint: short })).statusCode).toBe(404);
  expect((await hook(peer, sid, 'stop', { checkpoint: short })).statusCode).toBe(404);
  expect((await hook(foreign, sid, 'stop', { checkpoint: short })).statusCode).toBe(404);
  const reader = await f.session(f.project, ['context:read']);
  const r = await hook(reader, 'reader-short-session', 'prompt', {
    prompt: 'Read only review.',
    checkpoint_version: 1,
  });
  const p = JSON.parse(r.json().hookSpecificOutput.additionalContext);
  expect(
    (
      await hook(reader, 'reader-short-session', 'stop', {
        checkpoint: { review_id: p.review_id, proposals: [facts()[0]] },
      })
    ).statusCode,
  ).toBe(403);
});
