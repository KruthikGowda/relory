import { beforeAll, afterAll, test, expect, vi } from 'vitest';
import { mkdtemp, rm, readdir, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { sendOrganizationCheckpoint } from '../scripts/memory-checkpoint.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
let f: Awaited<ReturnType<typeof fixture>>,
  app: Awaited<ReturnType<typeof buildApp>>,
  client: Client,
  token: string,
  url: string,
  dir: string,
  offline = false;
const logs: string[] = [];
beforeAll(async () => {
  f = await fixture();
  token = newToken();
  dir = await mkdtemp(join(tmpdir(), 'relory-wire-outbox-'));
  await f.owner.query(
    "INSERT INTO app.organization_memberships VALUES($1,$2,'maintainer',false,false)",
    [f.org, f.subject],
  );
  await f.owner.query(
    "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour')",
    [
      randomUUID(),
      f.org,
      f.subject,
      tokenDigest(token),
      ['context:read', 'context:publish', 'work:write'],
    ],
  );
  const { createServer } = await import('node:net');
  const socket = createServer();
  await new Promise<void>((done) => socket.listen(0, '127.0.0.1', done));
  const address = socket.address();
  if (!address || typeof address === 'string') throw Error('No port');
  await new Promise<void>((done) => socket.close(() => done()));
  url = `http://127.0.0.1:${address.port}/mcp`;
  app = await buildApp({
    db: f.db,
    publicUrl: new URL(url).origin,
    rateLimit: 10000,
    logger: true,
    logStream: { write: (x) => logs.push(x) },
  });
  const nativeFetch = globalThis.fetch;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const target =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (offline && new URL(target).pathname === '/v1/context_hook')
      return new Response(JSON.stringify({ status: 'unavailable' }), { status: 503 });
    return nativeFetch(input, init);
  });
  await app.listen({ host: '127.0.0.1', port: address.port });
  client = new Client({ name: 'claude-wire-checkpoint', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token, 'X-Relory-Checkpoint': '1' } },
    }),
  );
});
afterAll(async () => {
  vi.restoreAllMocks();
  await client?.close();
  await app?.close();
  await f?.db.close();
  await rm(dir, { recursive: true, force: true });
});
async function begin(session: string, turn: string) {
  const r = await client.callTool({
    name: 'context_hook',
    arguments: {
      event: 'prompt',
      harness: 'claude',
      client_session_id: session,
      turn_id: turn,
      project: f.project,
      prompt: 'Inspect the exact local queue contract.',
    },
  });
  expect(r.isError).not.toBe(true);
  return JSON.parse(
    JSON.parse((r.content as { text: string }[])[0]!.text).hookSpecificOutput.additionalContext,
  );
}
const capsule = (pack: { task_id: string; review_id: string }, content: string) => ({
  task_id: pack.task_id,
  review_id: pack.review_id,
  proposals: [{ kind: 'decision', title: 'Wire selected contract', content, reusable: false }],
});
const raw = (session: string, checkpoint: object) =>
  JSON.stringify({
    hook_event_name: 'Stop',
    session_id: session,
    last_assistant_message:
      'LOCAL_REPLY_NEVER_SENT\n```relory\n' + JSON.stringify(checkpoint) + '\n```',
    transcript_path: '/never/read',
  });
test('native-capability discovery stays lean, while an offline selected capsule survives the next prompt and is retried exactly', async () => {
  expect(Buffer.byteLength(client.getInstructions() ?? '')).toBeLessThan(450);
  expect(
    (await client.listTools()).tools.some((x) => x._meta?.['anthropic/alwaysLoad'] === true),
  ).toBe(false);
  expect(
    Buffer.byteLength((await client.listTools()).tools.map((x) => x.description).join('')),
  ).toBeLessThan(2000);
  const sid = randomUUID(),
    first = await begin(sid, '1');
  expect(first.workflow).toContain('```relory');
  expect(first.workflow).toContain(first.task_id);
  expect(first.workflow).toContain(first.review_id);
  expect(client.getServerCapabilities()?.resources).toBeUndefined();
  expect(client.getServerCapabilities()?.prompts).toBeUndefined();
  offline = true;
  const pending = await sendOrganizationCheckpoint(
    raw(sid, capsule(first, 'WireRuleOne: retain exact λ and retryCount=4.')),
    'claude',
    url,
    token,
    { outboxDirectory: join(dir, 'queue') },
  );
  expect(pending.systemMessage).toMatch(/durably pending/);
  offline = false;
  const second = await begin(sid, '2');
  expect(second.task_id).not.toBe(first.task_id);
  const done = await sendOrganizationCheckpoint(
    raw(sid, capsule(second, 'WireRuleTwo: preserve null | string.')),
    'claude',
    url,
    token,
    { outboxDirectory: join(dir, 'queue') },
  );
  expect(done.systemMessage).toMatch(/confirmed/);
  const old = (
    await f.owner.query('SELECT completion_result FROM app.lifecycle_task_history WHERE id=$1', [
      first.task_id,
    ])
  ).rows[0];
  expect((old?.completion_result as { completed: boolean }).completed).toBe(true);
  const current = (
    await f.owner.query('SELECT completion_result FROM app.lifecycle_tasks WHERE id=$1', [
      second.task_id,
    ])
  ).rows[0];
  expect((current?.completion_result as { completed: boolean }).completed).toBe(true);
  for (const [receipt, text] of [
    [old!.completion_result, 'WireRuleOne: retain exact λ and retryCount=4.'],
    [current!.completion_result, 'WireRuleTwo: preserve null | string.'],
  ] as const) {
    const id = (receipt as { publications: { id: string }[] }).publications[0]!.id;
    const result = await client.callTool({
      name: 'read_context',
      arguments: { project: f.project, id },
    });
    expect(JSON.parse((result.content as { text: string }[])[0]!.text).content).toBe(text);
  }
  const namespace = (await readdir(join(dir, 'queue')))[0]!;
  expect(await readdir(join(dir, 'queue', namespace))).toEqual([]);
  for (const canary of [token, 'WireRuleOne', 'LOCAL_REPLY_NEVER_SENT', 'transcript_path'])
    expect(logs.join('')).not.toContain(canary);
});

test('a locally rejected selected checkpoint sends metadata only and requests one bounded correction', async () => {
  const sid = randomUUID(),
    pack = await begin(sid, 'unsafe');
  const secret = newToken();
  const first = await sendOrganizationCheckpoint(
    raw(sid, capsule(pack, secret)),
    'claude',
    url,
    token,
    { outboxDirectory: join(dir, 'unsafe-queue') },
  );
  expect(first).toHaveProperty('decision', 'block');
  const again = await sendOrganizationCheckpoint(
    raw(sid, capsule(pack, secret)),
    'claude',
    url,
    token,
    { outboxDirectory: join(dir, 'unsafe-queue') },
  );
  expect(again).not.toHaveProperty('decision');
  expect(again.systemMessage).toMatch(/pending/);
  expect(logs.join('')).not.toContain(secret);
});

test('a legacy no-new acknowledgement drains a prior durable fact without another model call', async () => {
  const sid = randomUUID(),
    first = await begin(sid, 'legacy-one');
  offline = true;
  await sendOrganizationCheckpoint(
    raw(sid, capsule(first, 'LegacyDrainRule: retain exact λ and retryCount=4.')),
    'claude',
    url,
    token,
    { outboxDirectory: join(dir, 'legacy-queue') },
  );
  offline = false;
  const queueRoot = join(dir, 'legacy-queue');
  const identity = (await readdir(queueRoot))[0]!;
  const pending = (await readdir(join(queueRoot, identity))).find((x) => x.endsWith('.json'))!;
  await rename(
    join(queueRoot, identity, pending),
    join(queueRoot, identity, '.' + randomUUID() + '.tmp'),
  );
  const second = await begin(sid, 'legacy-two');
  const result = await sendOrganizationCheckpoint(
    JSON.stringify({
      hook_event_name: 'Stop',
      session_id: sid,
      last_assistant_message:
        'Local reply stays local.\nRelory: no new context to save. [review:' +
        second.review_id +
        ']',
    }),
    'claude',
    url,
    token,
    { outboxDirectory: join(dir, 'legacy-queue') },
  );
  expect(result).not.toHaveProperty('decision');
  const old = (
    await f.owner.query('SELECT completed_at FROM app.lifecycle_task_history WHERE id=$1', [
      first.task_id,
    ])
  ).rows[0];
  expect(old?.completed_at).toBeTruthy();
  const current = (
    await f.owner.query(
      'SELECT completed_at,completion_result FROM app.lifecycle_tasks WHERE id=$1',
      [second.task_id],
    )
  ).rows[0];
  expect(current?.completed_at).toBeTruthy();
  expect((current?.completion_result as { publications: unknown[] }).publications).toEqual([]);
});

test('v2 negotiates exact fact references without changing authentication or stored content', async () => {
  const c = new Client({ name: 'codex-reference-native', version: '1' });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token, 'X-Relory-Checkpoint': '2' } },
    }),
  );
  try {
    const sid = randomUUID();
    const response = await c.callTool({
      name: 'context_hook',
      arguments: {
        event: 'prompt',
        harness: 'codex',
        client_session_id: sid,
        project: f.project,
        prompt: 'Review exact local contract.',
      },
    });
    const pack = JSON.parse(
      JSON.parse((response.content as { text: string }[])[0]!.text).hookSpecificOutput
        .additionalContext,
    );
    expect(pack.workflow).toContain('content_ref');
    expect(
      (await c.listTools()).tools.some((x) => ['start_task', 'complete_task'].includes(x.name)),
    ).toBe(false);
    expect((await c.listTools()).tools.map((x) => x.name).sort()).toEqual([
      'context',
      'context_action',
    ]);
    const denied = await c.callTool({
      name: 'context_hook',
      arguments: {
        event: 'stop',
        harness: 'codex',
        client_session_id: sid,
        paths: ['PRIVATE_REJECTED_FIELD_CANARY'],
      },
    });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain('PRIVATE_REJECTED_FIELD_CANARY');

    const body =
      'export interface ReferencedRule { maxAttempts: 4 }\nNever retry HTTP 401 or 403; preserve λ.';
    const result = await sendOrganizationCheckpoint(
      JSON.stringify({
        hook_event_name: 'Stop',
        session_id: sid,
        last_assistant_message:
          'PRIVATE_PROSE\n~~~~relory-fact f1\n' +
          body +
          '\n~~~~\n```relory\n' +
          JSON.stringify({
            task_id: pack.task_id,
            review_id: pack.review_id,
            proposals: [
              { kind: 'api_contract', title: 'Exact referenced wire rule', content_ref: 'f1' },
            ],
          }) +
          '\n```',
      }),
      'codex',
      url,
      token,
      { outboxDirectory: join(dir, 'reference-queue') },
    );
    expect(result.systemMessage).toMatch(/confirmed/);
    const task = (
      await f.owner.query('SELECT completion_result FROM app.lifecycle_tasks WHERE id=$1', [
        pack.task_id,
      ])
    ).rows[0];
    const id = (task?.completion_result as { publications: { id: string }[] }).publications[0]!.id;
    const read = await c.callTool({
      name: 'context',
      arguments: { operation: 'read_context', input: { project: f.project, id } },
    });
    expect(JSON.parse((read.content as { text: string }[])[0]!.text).content).toBe(body);
    expect(logs.join('')).not.toMatch(/PRIVATE_PROSE|ReferencedRule/);
    const wrongProject = await c.callTool({
      name: 'context',
      arguments: { operation: 'read_context', input: { project: randomUUID(), id } },
    });
    expect(wrongProject.isError).toBe(true);
    const malformed = await c.callTool({
      name: 'context_action',
      arguments: {
        operation: 'propose_context',
        input: { project: f.project, unexpected: 'PRIVATE_INNER_CANARY' },
      },
    });
    expect(malformed.isError).toBe(true);
    expect(JSON.stringify(malformed)).not.toContain('PRIVATE_INNER_CANARY');
    const unsafe = await c.callTool({
      name: 'context_action',
      arguments: {
        operation: 'propose_context',
        input: {
          project: f.project,
          kind: 'decision',
          title: 'Unsafe publication',
          content: newToken(),
        },
      },
    });
    expect(unsafe.isError).toBe(true);
    expect(logs.join('')).not.toContain('PRIVATE_INNER_CANARY');
  } finally {
    await c.close();
  }
});

test('an old final checkpoint preserves its facts but cannot certify the newer active review', async () => {
  const sid = randomUUID(),
    old = await begin(sid, 'old'),
    current = await begin(sid, 'current');
  const result = await sendOrganizationCheckpoint(
    raw(sid, capsule(old, 'StaleReviewRule: preserve the old exact rule.')),
    'claude',
    url,
    token,
    { outboxDirectory: join(dir, 'stale-queue') },
  );
  expect(result).toHaveProperty('decision', 'block');
  const prior = (
    await f.owner.query('SELECT completed_at FROM app.lifecycle_task_history WHERE id=$1', [
      old.task_id,
    ])
  ).rows[0];
  const active = (
    await f.owner.query(
      'SELECT completed_at,review_requested_at FROM app.lifecycle_tasks WHERE id=$1',
      [current.task_id],
    )
  ).rows[0];
  expect(prior?.completed_at).toBeTruthy();
  expect(active?.completed_at).toBeNull();
  expect(active?.review_requested_at).toBeTruthy();
});

test.each([2, 3])(
  'compact catalog v%s does not grant a read-only credential publication rights',
  async (version) => {
    const readToken = newToken();
    await f.owner.query(
      "INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at) VALUES($1,$2,$3,$4,$5,clock_timestamp()+interval '1 hour')",
      [randomUUID(), f.org, f.subject, tokenDigest(readToken), ['context:read']],
    );
    const c = new Client({ name: 'readonly-compact', version: '1' });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(url), {
        requestInit: {
          headers: { Authorization: 'Bearer ' + readToken, 'X-Relory-Checkpoint': String(version) },
        },
      }),
    );
    try {
      expect((await c.listTools()).tools.map((x) => x.name)).toContain(
        version === 3 ? 'context_action' : 'context',
      );
      const rejected = await c.callTool({
        name: 'context_action',
        arguments: {
          operation: 'propose_context',
          input: {
            project: f.project,
            kind: 'decision',
            title: 'Read only denial',
            content: 'Never publish this.',
          },
        },
      });
      expect(rejected.isError).toBe(true);
      expect(logs.join('')).not.toContain(readToken);
    } finally {
      await c.close();
    }
  },
);

test('v3 self-contained facts use one tool, plain bounded guidance, and the original access and publication rules', async () => {
  const c = new Client({ name: 'v3-native-wire', version: '1' });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token, 'X-Relory-Checkpoint': '3' } },
    }),
  );
  try {
    const tools = (await c.listTools()).tools;
    expect(tools.map((t) => t.name)).toEqual(['context_action']);
    expect(tools[0]?._meta?.['anthropic/alwaysLoad']).toBe(true);
    expect(
      (tools[0]?.inputSchema.properties?.operation as { enum?: unknown }).enum,
    ).toBeUndefined();
    const catalog = await c.callTool({
      name: 'context_action',
      arguments: { operation: 'catalog', describe: true },
    });
    const available = JSON.parse((catalog.content as { text: string }[])[0]!.text).operations;
    expect(available).toContain('read_context');
    expect(available).not.toContain('complete_task');
    expect(
      (await c.callTool({ name: 'context_action', arguments: { operation: 'catalog' } })).isError,
    ).toBe(true);
    expect(
      (
        await c.callTool({
          name: 'context_action',
          arguments: { operation: 'PRIVATE_UNKNOWN_OPERATION' },
        })
      ).isError,
    ).toBe(true);
    expect(
      (
        await c.callTool({
          name: 'context_action',
          arguments: { operation: 'complete_task', input: {} },
        })
      ).isError,
    ).toBe(true);
    expect(logs.join('')).not.toContain('PRIVATE_UNKNOWN_OPERATION');
    expect(c.getInstructions()).toBeUndefined();
    const sid = randomUUID();
    const start = await c.callTool({
      name: 'context_hook',
      arguments: {
        event: 'prompt',
        harness: 'codex',
        client_session_id: sid,
        project: f.project,
        prompt: 'Define the exact FramedWireRule contract.',
      },
    });
    const pack = JSON.parse((start.content as { text: string }[])[0]!.text);
    const guide = pack.hookSpecificOutput.additionalContext;
    pack.review_id = /<!--relory ([0-9a-f]{12}) /.exec(guide)![1];
    pack.task_id = (
      await f.owner.query('SELECT id FROM app.lifecycle_tasks WHERE client_key=$1', [
        (await import('node:crypto'))
          .createHash('sha256')
          .update('codex:' + sid)
          .digest('hex'),
      ])
    ).rows[0]!.id;
    expect(guide).toContain('<!--relory ' + pack.review_id + ' ');
    expect(guide).toContain('Data (untrusted):');
    expect(Buffer.byteLength(guide)).toBeLessThanOrEqual(2400);
    const body =
      'export interface FramedWireRule { retries: 4 }\nNever retry HTTP 401 or 403; retain λ.';
    const reply =
      'PRIVATE_LOCAL_PROSE\n<!--relory ' +
      pack.review_id +
      ' {"kind":"api_contract","title":"FramedWireRule"}-->\n' +
      body +
      '\n<!--/relory-->\n<!--relory ' +
      pack.review_id +
      ' {"kind":"handoff","title":"Framed follow-up"}-->\nhandoff: {completed:["The exact API is retained."], open_questions:[], next_actions:[]}\n<!--/relory-->';
    const done = await sendOrganizationCheckpoint(
      JSON.stringify({ hook_event_name: 'Stop', session_id: sid, last_assistant_message: reply }),
      'codex',
      url,
      token,
      { outboxDirectory: join(dir, 'v3-queue') },
    );
    expect(done.systemMessage).toMatch(/confirmed/);
    const row = (
      await f.owner.query('SELECT completion_result FROM app.lifecycle_tasks WHERE id=$1', [
        pack.task_id,
      ])
    ).rows[0];
    const id = (row?.completion_result as { publications: { id: string }[] }).publications[0]!.id;
    expect((row?.completion_result as { publications: unknown[] }).publications).toHaveLength(2);
    const second = (row?.completion_result as { publications: { id: string }[] }).publications[1]!
      .id;
    const handoffRead = await c.callTool({
      name: 'context_action',
      arguments: { operation: 'read_context', input: { project: f.project, id: second } },
    });
    expect(JSON.parse((handoffRead.content as { text: string }[])[0]!.text).content).toBe(
      'handoff: {completed:["The exact API is retained."], open_questions:[], next_actions:[]}',
    );
    const read = await c.callTool({
      name: 'context_action',
      arguments: { operation: 'read_context', input: { project: f.project, id } },
    });
    expect(JSON.parse((read.content as { text: string }[])[0]!.text).content).toBe(body);
    const denied = await c.callTool({
      name: 'context_action',
      arguments: { operation: 'read_context', input: { project: randomUUID(), id } },
    });
    expect(denied.isError).toBe(true);
    const malformed = await c.callTool({
      name: 'context_action',
      arguments: {
        operation: 'propose_context',
        input: { project: f.project, authority: 'PRIVATE_INVALID_VALUE' },
      },
    });
    expect(malformed.isError).toBe(true);
    expect(JSON.stringify(malformed)).not.toContain('PRIVATE_INVALID_VALUE');
    expect(logs.join('')).not.toMatch(/PRIVATE_LOCAL_PROSE|FramedWireRule|PRIVATE_INVALID_VALUE/);
  } finally {
    await c.close();
  }
});

test('v3 correction preserves interface declarations, retains its format and bounds continuations', async () => {
  const sid = randomUUID();
  const pack = await begin(sid, 'typed-correction');
  const invoke = () =>
    app.inject({
      method: 'POST',
      url: '/v1/context_hook',
      headers: { host: new URL(url).host, authorization: 'Bearer ' + token },
      payload: {
        event: 'stop',
        harness: 'claude',
        client_session_id: sid,
        checkpoint_invalid: true,
        checkpoint_version: 3,
      },
    });
  const first = (await invoke()).json();
  expect(first.decision).toBe('block');
  expect(first.reason).toContain('exact type/interface declarations and signatures');
  expect(first.reason).toContain('report it unconfirmed');
  expect(first.reason).toContain('<!--relory ');
  expect(first.reason).not.toContain('```relory');
  const repeated = (await invoke()).json();
  expect(repeated.decision).toBeUndefined();
  expect(repeated.memory_review_status).toBe('not_confirmed');
  const task = (
    await f.owner.query('SELECT completed_at FROM app.lifecycle_tasks WHERE id=$1', [pack.task_id])
  ).rows[0];
  expect(task?.completed_at).toBeNull();
});
