import { afterAll, beforeAll, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { newToken, tokenDigest, canonicalHash } from '../packages/security/src/index.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createPiLifecycle } from '../scripts/pi-native-lifecycle.js';
let f: Awaited<ReturnType<typeof fixture>>,
  app: Awaited<ReturnType<typeof buildApp>>,
  token: string,
  client: Client,
  reader: Client;
const url = 'http://127.0.0.1:3197/mcp',
  logs: string[] = [];
beforeAll(async () => {
  f = await fixture();
  token = newToken();
  await f.owner.query("UPDATE app.projects SET name='PORTAL' WHERE id=$1", [f.project]);
  await f.owner.query("UPDATE app.projects SET name='ExamplePartner' WHERE id=$1", [f.consumer]);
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
  app = await buildApp({
    db: f.db,
    publicUrl: 'http://127.0.0.1:3197',
    rateLimit: 10000,
    logger: true,
    logStream: { write: (x) => logs.push(x) },
  });
  await app.listen({ host: '127.0.0.1', port: 3197 });
  client = new Client({ name: 'pi-private-native-test', version: '1' });
  reader = new Client({ name: 'pi-reader-test', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token, 'X-Relory-Checkpoint': '4' } },
    }),
  );
  await reader.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer ' + token } },
    }),
  );
});
afterAll(async () => {
  await client?.close();
  await reader?.close();
  await app?.close();
  await f?.db.close();
});
async function runtime(project: string) {
  const warnings: string[] = [],
    advice: string[] = [],
    metrics: { phase: string; bytes: number }[] = [],
    session = randomUUID(),
    workspace = '/workspace/' + project,
    ctx = { cwd: workspace, sessionManager: { getSessionId: () => session } };
  const hooks = createPiLifecycle({
    url,
    token,
    workspace,
    warn: (x) => warnings.push(x),
    advice: (x) => advice.push(x),
    metric: (phase, _ms, bytes) => metrics.push({ phase, bytes }),
  });
  const started = await hooks.beforeAgentStart(
    {
      systemPromptOptions: { sections: {} },
      messageType: 'user',
      prompt: 'Define the RetryCapture interface.',
    },
    ctx,
  );
  expect(started?.message.display).toBe(false);
  const task = started!.message.details.task_id,
    review = canonicalHash({ task }).slice(0, 12);
  async function checkpoint(proposals: unknown[]) {
    const event = {
      toolName: 'mcp__relory__context_action',
      input: { operation: 'checkpoint', input: { review_id: review, proposals } },
    };
    const guard = await hooks.toolCall(event, ctx);
    if (guard?.block) return guard;
    return client.callTool({ name: 'context_action', arguments: event.input });
  }
  return { hooks, ctx, warnings, advice, metrics, session, task, review, checkpoint };
}
const settle = {
  outcome: 'completed',
  context: {
    contextMessages: [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Task finished normally.' },
          {
            type: 'thinking',
            get thinking() {
              throw Error('Never read private thinking');
            },
          },
        ],
      },
    ],
  },
};
const code =
  '```ts\nexport interface RetryCapture { attempts: 4; delayMs: 125 }\nexport declare function retryCapture(input: RetryCapture): Promise<string>;\n```';
const fact = { kind: 'api_contract', title: 'RetryCapture', content: code };
test.each(['PORTAL', 'ExamplePartner'])(
  'Pi saves privately in %s, with no final-answer dependency or success acknowledgement',
  async (project) => {
    const r = await runtime(project);
    const saved = await r.checkpoint([fact]);
    expect(saved).not.toHaveProperty('block', true);
    expect(saved).not.toHaveProperty('isError', true);
    expect(await r.hooks.beforeSettle(settle, r.ctx)).toBeUndefined();
    expect(r.warnings).toEqual([]);
    const row = (
      await f.owner.query('SELECT completion_result FROM app.lifecycle_tasks WHERE id=$1', [r.task])
    ).rows[0]!.completion_result as { publications: { id: string }[] };
    expect(row.publications).toHaveLength(1);
    const read = await reader.callTool({
      name: 'read_context',
      arguments: { project, id: row.publications[0]!.id },
    });
    expect(JSON.parse((read.content as { text: string }[])[0]!.text).content).toBe(code);
    expect(r.metrics[0]!.bytes).toBeLessThanOrEqual(2400);
    expect(logs.join('')).not.toContain('RetryCapture');
  },
);
test.each(['PORTAL', 'ExamplePartner'])(
  'Pi empty review is private and quiet in %s',
  async (project) => {
    const r = await runtime(project);
    expect(await r.checkpoint([])).not.toHaveProperty('isError', true);
    expect(await r.hooks.beforeSettle(settle, r.ctx)).toBeUndefined();
  },
);
test('normal completion is captured automatically without a model checkpoint or continuation', async () => {
  const r = await runtime('PORTAL');
  expect(await r.hooks.beforeSettle(settle, r.ctx)).toBeUndefined();
  const row = (
    await f.owner.query(
      'SELECT completed_at,completion_result FROM app.lifecycle_tasks WHERE id=$1',
      [r.task],
    )
  ).rows[0]!;
  expect(row.completed_at).toBeTruthy();
  expect(row.completion_result).toMatchObject({ memory_review_status: 'captured_evidence' });
});
test.each(['PORTAL', 'ExamplePartner'])(
  'Pi rejects secret and declaration-dropping correction in %s, then preserves exact safe code',
  async (project) => {
    const r = await runtime(project),
      secret = newToken();
    expect(
      await r.checkpoint([fact, { kind: 'decision', title: 'Unsafe value', content: secret }]),
    ).toHaveProperty('block', true);
    expect((await r.hooks.beforeSettle(settle, r.ctx))?.entries?.[0]?.display).toBe(true);
    expect(
      await r.checkpoint([
        { kind: 'decision', title: 'Partial', content: 'Only four attempts with 125 ms delay.' },
      ]),
    ).toHaveProperty('block', true);
    expect(await r.checkpoint([])).toHaveProperty('block', true);
    expect(await r.checkpoint([fact])).not.toHaveProperty('isError', true);
    expect(await r.hooks.beforeSettle(settle, r.ctx)).toBeUndefined();
    expect(logs.join('')).not.toContain(secret);
  },
);
test('Pi scans non-checkpoint tools without changing their arguments and trims only its own stale context', async () => {
  const r = await runtime('PORTAL'),
    input = { operation: 'get_context', input: { project: 'PORTAL', query: 'interface' } };
  expect(
    await r.hooks.toolCall({ toolName: 'mcp__relory__context_action', input }, r.ctx),
  ).toBeUndefined();
  expect(input.input.query).toBe('interface');
  expect(
    await r.hooks.toolCall(
      { toolName: 'mcp__relory__propose_context', input: { content: newToken() } },
      r.ctx,
    ),
  ).toHaveProperty('block', true);
  const messages = [
    { role: 'custom', customType: 'relory_native_context', content: 'old' },
    { role: 'user', content: 'keep' },
    { role: 'custom', customType: 'relory_native_context', content: 'new' },
  ];
  expect(r.hooks.context({ messages })).toHaveProperty('messages');
});
