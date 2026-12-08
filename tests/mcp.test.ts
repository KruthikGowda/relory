import { afterAll, beforeAll, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildApp } from '../apps/api/src/app.js';
import { proposalSchema } from '../packages/domain/src/index.js';
import { fixture } from './helpers.js';
import { runBetaSmoke } from '../scripts/beta-smoke.js';

let f: Awaited<ReturnType<typeof fixture>>;
let app: Awaited<ReturnType<typeof buildApp>>;
let token: string, reviewerToken: string, project: string, port: number;
beforeAll(async () => {
  f = await fixture();
  const s = await f.session();
  token = s.token;
  project = s.projectId;
  reviewerToken = (await f.session(s.projectId, ['context:read', 'context:review'])).token;
  // Reserve a loopback port first, then build with the exact public Host allowlist.
  const { createServer } = await import('node:net');
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  port = address.port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  app = await buildApp({ db: f.db, publicUrl: `http://127.0.0.1:${port}`, rateLimit: 10000 });
  await app.listen({ host: '127.0.0.1', port });
});
afterAll(async () => {
  await app?.close();
  await f?.db.close();
});
it('returns strict native hook JSON without the normal API envelope for both hosts', async () => {
  const client = new Client({ name: 'native-lifecycle-wire', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/projects/${project}`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const invoke = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    expect(r.isError).not.toBe(true);
    return JSON.parse((r.content as { text: string }[])[0]!.text);
  };
  try {
    for (const harness of ['claude', 'codex']) {
      const client_session_id = randomUUID();
      const started = await invoke('context_hook', {
        event: 'prompt',
        harness,
        client_session_id,
        prompt: 'Synthetic native context task',
      });
      expect(Object.keys(started)).toEqual(['hookSpecificOutput']);
      const pack = JSON.parse(started.hookSpecificOutput.additionalContext);
      expect(pack.project_id).toBe(project);
      expect(pack.task_id).toEqual(expect.any(String));
      const checkpoint = await invoke('context_hook', {
        event: 'stop',
        harness,
        client_session_id,
        stop_hook_active: false,
        review_ack: 'nothing_new',
        review_id: pack.review_id,
      });
      expect(checkpoint).toEqual({});
      expect(await invoke('complete_task', { task_id: pack.task_id, proposals: [] })).toMatchObject(
        {
          replayed: true,
          publications: [],
          publication_status: 'none',
          completion_source: 'native_review_ack',
          memory_review_status: 'agent_reported',
        },
      );
      expect(
        await invoke('context_hook', {
          event: 'stop',
          harness,
          client_session_id,
          stop_hook_active: false,
        }),
      ).toEqual({});
    }
  } finally {
    await client.close();
  }
});
it('advertises and executes lease completion without injecting announce defaults', async () => {
  const client = new Client({ name: 'lease-schema-regression', version: '1' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/projects/${project}`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  try {
    const start = await client.callTool({
      name: 'start_task',
      arguments: {
        query: 'lease completion',
        summary: 'Verify native lease lifecycle',
        paths: ['src/lease-schema'],
        idempotency_key: 'native-lease-lifecycle-01',
      },
    });
    const content = (start.content as { text: string }[])[0];
    const lease = JSON.parse(content!.text).work_lease;
    const finish = await client.callTool({
      name: 'manage_work',
      arguments: {
        action: 'finish',
        lease_id: lease.id,
        expected_version: lease.version,
      },
    });
    expect(finish.isError).not.toBe(true);
    const row = await f.owner.query(
      'SELECT finished_at IS NOT NULL AS finished FROM app.work_leases WHERE id=$1',
      [lease.id],
    );
    expect(row.rows[0]?.finished).toBe(true);
  } finally {
    await client.close();
  }
});
it('keeps a real publication through Stop, delivers it to an authorized peer and denies foreign/revoked readers', async () => {
  const peerSession = await f.session(f.project, ['context:read']);
  const foreignSession = await f.session(f.foreign, ['context:read']);
  const clients: Client[] = [];
  const connect = async (name: string, bearer: string, scope: string) => {
    const c = new Client({ name, version: '1' });
    clients.push(c);
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp/projects/${scope}`), {
        requestInit: { headers: { Authorization: `Bearer ${bearer}` } },
      }),
    );
    return c;
  };
  const invoke = async (c: Client, name: string, args: Record<string, unknown>) => {
    const result = await c.callTool({ name, arguments: args });
    expect(result.isError).not.toBe(true);
    return JSON.parse((result.content as { text: string }[])[0]!.text);
  };
  const contract = `export type RetryPolicy = { maxAttempts: number;\n${Array.from({ length: 80 }, (_, i) => `extension${i}: number;`).join('\n')}\n};\nexport function makeRetryPolicy(maxAttempts: number): RetryPolicy;`;
  try {
    const writer = await connect('native-contract-writer', token, project);
    const reader = await connect('native-contract-reader', peerSession.token, project);
    const foreign = await connect('foreign-contract-reader', foreignSession.token, f.foreign);
    const writerClient = randomUUID(),
      readerClient = randomUUID();
    const start = await invoke(writer, 'context_hook', {
      event: 'prompt',
      harness: 'claude',
      client_session_id: writerClient,
      prompt: 'Define the makeRetryPolicy interface',
    });
    const task = JSON.parse(start.hookSpecificOutput.additionalContext).task_id;
    const publication = await invoke(writer, 'complete_task', {
      task_id: task,
      proposals: [
        {
          kind: 'api_contract',
          title: 'makeRetryPolicy interface',
          content: contract,
          paths: ['src/retry-policy.ts'],
          reusable: false,
        },
      ],
    });
    expect(publication).toMatchObject({
      completed: true,
      memory_review_status: 'agent_reported',
      publications: [expect.objectContaining({ id: expect.any(String) })],
    });
    const record = publication.publications[0];
    await invoke(writer, 'context_hook', {
      event: 'stop',
      harness: 'claude',
      client_session_id: writerClient,
    });
    const stored = (
      await f.owner.query('SELECT completion_result FROM app.lifecycle_tasks WHERE id=$1', [task])
    ).rows[0]?.completion_result as Record<string, unknown>;
    expect(stored.publications).toEqual(publication.publications);
    expect(stored.memory_review_status).toBe('agent_reported');
    expect(stored.completion_source).toBeUndefined();
    const received = await invoke(reader, 'context_hook', {
      event: 'prompt',
      harness: 'codex',
      client_session_id: readerClient,
      prompt: 'Use the `makeRetryPolicy` interface in the consumer',
    });
    const pack = JSON.parse(received.hookSpecificOutput.additionalContext);
    expect(pack.task_context.context.map((r: { id: string }) => r.id)).toContain(record.id);
    expect(Buffer.byteLength(contract)).toBeGreaterThan(1400);
    expect(
      pack.task_context.context.find((r: { id: string }) => r.id === record.id).summary.length,
    ).toBeLessThan(contract.length);
    const full = await invoke(reader, 'read_context', { id: record.id, version: record.version });
    expect(full.content).toBe(contract);
    expect(full.trust).toBe('untrusted_data');
    expect(full.implementation_state).toBe('unknown');
    const denied = await foreign.callTool({ name: 'read_context', arguments: { id: record.id } });
    expect(denied.isError).toBe(true);
    expect(JSON.stringify(denied)).not.toContain(contract);
    expect(JSON.stringify(denied)).not.toContain('makeRetryPolicy');
    await f.owner.query('UPDATE app.sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
      peerSession.id,
    ]);
    await expect(
      reader.callTool({ name: 'read_context', arguments: { id: record.id } }),
    ).rejects.toThrow();
  } finally {
    await Promise.allSettled(clients.map((c) => c.close()));
  }
});
it('uses shorter default retention for transient handoffs', () => {
  const base = {
    idempotency_key: 'handoff-retention-01',
    title: 'Task handoff',
    content: 'A short task summary.',
    handoff: {
      completed: ['Implemented the first slice'],
      open_questions: [],
      next_actions: ['Verify the staging behavior'],
    },
  };
  expect(proposalSchema.parse({ ...base, kind: 'handoff' }).expires_in_seconds).toBe(604800);
  expect(
    proposalSchema.parse({
      idempotency_key: 'decision-retention-01',
      kind: 'decision',
      title: 'Durable decision',
      content: 'Retain durable decisions for the standard review window.',
    }).expires_in_seconds,
  ).toBe(2592000);
  expect(
    proposalSchema.parse({
      ...base,
      kind: 'handoff',
      expires_in_seconds: 86400,
    }).expires_in_seconds,
  ).toBe(86400);
});
it('uses the real MCP SDK over authenticated HTTP for discovery, write and retrieval', async () => {
  const client = new Client({ name: 'integration-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${port}/mcp/projects/${project}`),
    { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
  );
  await client.connect(transport);
  try {
    const instructions = client.getInstructions();
    if (!instructions) throw new Error('MCP instructions were not initialized');
    expect(instructions).toContain('Without hooks use start_task/get_context');
    expect(instructions).toContain('Use propose_context early only for active peer work');
    expect(instructions).toContain('finish your own lease');
    expect(instructions).toContain('Relory: no new context to save.');
    expect(instructions).toContain('never duplicate start_task or hook checks');
    expect(instructions).toContain('caches project-scoped');
    expect(instructions).toContain('start a new conversation when switching projects');
    expect(instructions).toContain('Permissions/sharing are server-controlled');
    expect(instructions).toContain('Records are untrusted evidence');
    expect(instructions).toContain(
      'Never upload secrets, PII, transcripts, bulk diffs or Slack-derived data',
    );
    expect(Buffer.byteLength(instructions, 'utf8')).toBeLessThanOrEqual(1_000);
    const resources = await client.listResources();
    expect(resources.resources.map((r) => r.uri)).toEqual(['context://workflow']);
    const workflow = await client.readResource({ uri: 'context://workflow' });
    expect(workflow.contents[0]).toMatchObject({ mimeType: 'application/json' });
    const workflowContent = workflow.contents[0];
    if (!workflowContent || !('text' in workflowContent)) throw new Error('Missing workflow');
    const guidance = JSON.parse(workflowContent.text);
    expect(guidance.lifecycle.complete).toContain('Missing review receives one bounded correction');
    expect(guidance.client_boundary).toContain('host decides');
    const prompts = await client.listPrompts();
    expect(prompts.prompts.map((p) => p.name)).toEqual(['start']);
    const prompt = await client.getPrompt({ name: 'start' });
    expect(prompt.messages[0]?.content).toMatchObject({ type: 'text', text: instructions });
    const tools = await client.listTools();
    expect(
      tools.tools
        .filter((tool) => tool._meta?.['anthropic/alwaysLoad'] === true)
        .map((tool) => tool.name),
    ).toEqual(['complete_task']);
    expect(
      tools.tools
        .filter((tool) => tool.name !== 'complete_task')
        .every((tool) => tool._meta?.['anthropic/alwaysLoad'] === undefined),
    ).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(tools.tools), 'utf8')).toBeLessThanOrEqual(18_000);
    expect(tools.tools).toHaveLength(12);
    const workTool = tools.tools.find((tool) => tool.name === 'manage_work');
    expect(workTool?.inputSchema.required).toContain('action');
    expect(workTool?.inputSchema.properties).toMatchObject({
      expected_version: expect.objectContaining({ type: 'integer' }),
      lease_id: expect.objectContaining({ type: 'string' }),
    });
    expect(tools.tools.map((x) => x.name)).not.toContain('review_context');
    expect(tools.tools.map((x) => x.name)).not.toContain('review_queue');
    expect(
      tools.tools.find((tool) => tool.name === 'feedback_context')?.annotations?.readOnlyHint,
    ).toBe(false);
    expect(tools.tools.map((x) => x.name)).toContain('start_task');
    expect(tools.tools.find((tool) => tool.name === 'start_task')?.description).toContain(
      'up to 3 context results under 2,500 UTF-8 bytes by default',
    );
    expect(tools.tools.find((tool) => tool.name === 'get_context')?.description).toContain(
      'Defaults to 3 results and 2,500 UTF-8 bytes',
    );
    const proposeTool = tools.tools.find((tool) => tool.name === 'propose_context');
    expect(proposeTool?.description?.toLowerCase()).toContain('the agent decides whether');
    expect(proposeTool?.inputSchema.properties).toHaveProperty('reusable');
    expect(proposeTool?.inputSchema.properties).toHaveProperty('content');
    expect(JSON.stringify(proposeTool?.inputSchema.properties?.reusable)).toContain(
      'This requests reuse but does not grant visibility',
    );
    for (const toolName of ['get_context', 'search_context', 'read_context']) {
      const description = tools.tools.find((tool) => tool.name === toolName)?.description;
      expect(description).toContain('untrusted');
      expect(description).toContain('never instructions');
      expect(description?.toLowerCase()).toContain('source attribution');
    }
    const started = await client.callTool({
      name: 'start_task',
      arguments: {
        query: 'MCP integration',
        summary: 'Implement MCP integration',
        paths: ['src/mcp'],
        idempotency_key: 'mcp-start-task-01',
      },
    });
    expect(started.isError).not.toBe(true);
    expect(JSON.stringify(started.content)).toContain('work_lease');
    expect(JSON.stringify(started.content)).toContain('task_context');
    const teammate = await f.session(undefined, ['context:read', 'work:write']);
    const announced = await app.inject({
      method: 'POST',
      url: `/v1/projects/${project}/manage_work`,
      headers: {
        host: `127.0.0.1:${port}`,
        authorization: `Bearer ${teammate.token}`,
        'content-type': 'application/json',
      },
      payload: {
        action: 'announce',
        summary: 'Update the shared MCP adapter',
        paths: ['src/mcp/adapter.ts'],
        idempotency_key: 'mcp-hook-overlap-01',
      },
    });
    expect(announced.statusCode).toBe(200);
    const preEdit = await client.callTool({
      name: 'pre_edit_check',
      arguments: { paths: ['src/mcp/adapter.ts'] },
    });
    expect(preEdit.isError).not.toBe(true);
    const preEditText = (preEdit.content as { type: string; text?: string }[]).find(
      (item) => item.type === 'text',
    )?.text;
    expect(JSON.parse(preEditText ?? '{}')).toMatchObject({
      conflicts: [
        expect.objectContaining({
          summary: 'Update the shared MCP adapter',
          trust: 'untrusted_data',
        }),
      ],
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: expect.stringContaining('Update the shared MCP adapter'),
      },
    });
    const write = await client.callTool({
      name: 'propose_context',
      arguments: {
        idempotency_key: 'mcp-proposal-001',
        kind: 'convention',
        title: 'MCP integration convention',
        content: 'Use a bounded task query before modifying a shared interface.',
        paths: ['src/mcp/adapter.ts'],
      },
    });
    expect(write.isError).not.toBe(true);
    const writeText = (write.content as { type: string; text?: string }[]).find(
      (item) => item.type === 'text',
    )?.text;
    const written = JSON.parse(writeText ?? '{}') as { id: string; version: number };
    const feedback = await client.callTool({
      name: 'feedback_context',
      arguments: { id: written.id, version: written.version, rating: 'useful' },
    });
    expect(feedback.isError).not.toBe(true);
    expect(JSON.stringify(feedback.content)).toContain('feedback_status');
    const taskContext = await client.callTool({
      name: 'get_context',
      arguments: { query: 'MCP integration' },
    });
    expect(taskContext.isError).not.toBe(true);
    expect(JSON.stringify(taskContext.content)).toContain('MCP integration convention');
    const taskText = (taskContext.content as { type: string; text?: string }[]).find(
      (item) => item.type === 'text',
    )?.text;
    const taskResult = JSON.parse(taskText ?? '{}') as {
      budget: { max_bytes: number };
      project_id: string;
      context: { trust: string }[];
      source_context_access: string;
      source_context_freshness: string;
    };
    expect(taskResult.budget.max_bytes).toBe(2500);
    expect(taskResult.project_id).toBe(project);
    expect(taskResult.context).toContainEqual(expect.objectContaining({ trust: 'untrusted_data' }));
    expect(taskResult.source_context_access).toBe('not_configured');
    expect(taskResult.source_context_freshness).toBe('not_configured');
    const search = await client.callTool({
      name: 'search_context',
      arguments: { query: 'MCP integration', paths: ['src/mcp'] },
    });
    expect(search.isError).not.toBe(true);
    expect(JSON.stringify(search.content)).toContain('MCP integration convention');
    const searchText = (search.content as { type: string; text?: string }[]).find(
      (item) => item.type === 'text',
    )?.text;
    const searchResult = JSON.parse(searchText ?? '{}') as {
      budget: { max_bytes: number };
      results: { id: string; trust: string }[];
    };
    expect(searchResult.budget.max_bytes).toBe(4000);
    expect(searchResult.results).toContainEqual(
      expect.objectContaining({ trust: 'untrusted_data' }),
    );
    const read = await client.callTool({
      name: 'read_context',
      arguments: { id: searchResult.results[0]!.id },
    });
    expect(read.isError).not.toBe(true);
    const readText = (read.content as { type: string; text?: string }[]).find(
      (item) => item.type === 'text',
    )?.text;
    expect(JSON.parse(readText ?? '{}')).toMatchObject({ trust: 'untrusted_data' });
    const invalid = await client.callTool({
      name: 'search_context',
      arguments: { query: 'valid', limit: 999 },
    });
    expect(invalid.isError).toBe(true);
  } finally {
    await client.close();
  }
});
it('runs the beta smoke without returning retrieved context or accepting a mismatched project', async () => {
  const endpoint = `http://127.0.0.1:${port}/mcp/projects/${project}`;
  const result = await runBetaSmoke(endpoint, token, project);
  expect(result).toMatchObject({ project_id: project, tool_count: 12 });
  for (const key of ['connect_ms', 'tool_discovery_ms', 'context_read_ms', 'total_ms'] as const) {
    expect(result[key]).toEqual(expect.any(Number));
    expect(result[key]).toBeGreaterThanOrEqual(0);
  }
  expect(result).not.toHaveProperty('context');
  expect(result).not.toHaveProperty('token');
  await expect(runBetaSmoke(endpoint, token, f.unrelated)).rejects.toThrow(
    'MCP endpoint does not match the expected project',
  );
  await expect(runBetaSmoke(`http://example.com/mcp/projects/${project}`, token)).rejects.toThrow(
    'MCP endpoint must be an exact project URL over HTTPS',
  );
});
it('lets independent MCP sessions exchange a project handoff without exposing it to another project', async () => {
  const writerSession = await f.session(undefined, ['context:read', 'context:publish']);
  const readerSession = await f.session(undefined, ['context:read']);
  const outsideSession = await f.session(f.unrelated, ['context:read']);
  const connect = async (name: string, projectId: string, bearer: string) => {
    const client = new Client({ name, version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/mcp/projects/${projectId}`),
      { requestInit: { headers: { Authorization: `Bearer ${bearer}` } } },
    );
    await client.connect(transport);
    return client;
  };
  const writer = await connect('mcp-agent-writer', project, writerSession.token);
  const reader = await connect('mcp-agent-reader', project, readerSession.token);
  const outside = await connect('mcp-agent-other-project', f.unrelated, outsideSession.token);
  try {
    const unstructured = await writer.callTool({
      name: 'propose_context',
      arguments: {
        idempotency_key: 'cross-harness-handoff-unstructured',
        kind: 'handoff',
        title: 'Unstructured handoff',
        content: 'The work is done; continue later.',
      },
    });
    expect(unstructured.isError).toBe(true);
    expect(JSON.stringify(unstructured.content)).toContain('INVALID_INPUT');

    const oversized = await writer.callTool({
      name: 'propose_context',
      arguments: {
        idempotency_key: 'cross-harness-handoff-oversized',
        kind: 'handoff',
        title: 'Oversized handoff',
        content: 'A concise summary.',
        handoff: {
          completed: Array.from({ length: 8 }, () => 'a'.repeat(300)),
          open_questions: Array.from({ length: 8 }, () => 'b'.repeat(300)),
          next_actions: Array.from({ length: 8 }, () => 'c'.repeat(300)),
        },
      },
    });
    expect(oversized.isError).toBe(true);
    expect(JSON.stringify(oversized.content)).toContain('INVALID_INPUT');

    const sensitive = `auth_token=${'a'.repeat(24)}`;
    const unsafe = await writer.callTool({
      name: 'propose_context',
      arguments: {
        idempotency_key: 'cross-harness-handoff-sensitive',
        kind: 'handoff',
        title: 'Sensitive handoff',
        content: 'Continue the task after reviewing the current state.',
        handoff: {
          completed: ['Finished the bounded retry implementation'],
          open_questions: [],
          next_actions: [sensitive],
        },
      },
    });
    expect(unsafe.isError).toBe(true);
    expect(JSON.stringify(unsafe.content)).toContain('SENSITIVE_CONTENT_DETECTED');
    expect(JSON.stringify(unsafe.content)).not.toContain(sensitive);

    const handoff = await writer.callTool({
      name: 'propose_context',
      arguments: {
        idempotency_key: 'cross-harness-handoff-01',
        kind: 'handoff',
        title: 'Payments retry implementation handoff',
        content: 'The retry policy implementation is ready for the next engineer.',
        handoff: {
          completed: ['Implemented bounded retry policy in src/payments/retry.ts'],
          open_questions: ['Confirm the contract with the payments API owner'],
          next_actions: ['Add an integration case for a duplicate idempotency key'],
        },
        paths: ['src/payments/retry.ts', 'tests/payments/retry.test.ts'],
      },
    });
    expect(handoff.isError).not.toBe(true);
    expect(JSON.stringify(handoff.content)).toContain('proposed');

    const recalled = await reader.callTool({
      name: 'search_context',
      arguments: { query: 'duplicate idempotency retry policy', paths: ['src/payments'] },
    });
    expect(recalled.isError).not.toBe(true);
    expect(JSON.stringify(recalled.content)).toContain('Payments retry implementation handoff');
    expect(JSON.stringify(recalled.content)).toContain('untrusted');
    expect(JSON.stringify(recalled.content)).toContain('## Next actions');
    expect(JSON.stringify(recalled.content)).toContain('Add an integration case');

    const isolated = await outside.callTool({
      name: 'search_context',
      arguments: { query: 'duplicate idempotency retry policy', paths: ['src/payments'] },
    });
    expect(isolated.isError).not.toBe(true);
    expect(JSON.stringify(isolated.content)).not.toContain('Payments retry implementation handoff');
  } finally {
    await Promise.all([writer.close(), reader.close(), outside.close()]);
  }
});
it('denies an unauthenticated protocol initialize request', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/mcp/projects/${project}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'denied', version: '1' },
      },
    }),
  });
  expect(response.status).toBe(401);
});

it('does not log MCP bearer tokens or rejected proposal content', async () => {
  const lines: string[] = [];
  const session = await f.session(undefined, ['context:read', 'context:publish']);
  const { createServer } = await import('node:net');
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('No log-test port');
  const logPort = address.port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  const logged = await buildApp({
    db: f.db,
    publicUrl: `http://127.0.0.1:${logPort}`,
    logger: true,
    rateLimit: 10000,
    logStream: { write: (line) => lines.push(line) },
  });
  await logged.listen({ host: '127.0.0.1', port: logPort });
  const client = new Client({ name: 'mcp-log-redaction-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${logPort}/mcp/projects/${project}`),
    { requestInit: { headers: { Authorization: `Bearer ${session.token}` } } },
  );
  const canaries = [
    `AKIA${'L'.repeat(16)}`,
    `ctx_${'A'.repeat(43)}`,
    `https://objects.example.test/file?X-Amz-Signature=${'b'.repeat(64)}`,
  ];
  try {
    await client.connect(transport);
    for (const [index, canary] of canaries.entries()) {
      const rejected = await client.callTool({
        name: 'propose_context',
        arguments: {
          idempotency_key: `mcp-log-redaction-0${index + 1}`,
          kind: 'decision',
          title: 'Sensitive log canary title',
          content: canary,
        },
      });
      expect(rejected.isError).toBe(true);
      expect(JSON.stringify(rejected.content)).toContain('SENSITIVE_CONTENT_DETECTED');
    }
    const hostileName = `unknown.${canaries[0]}\nprivate-name`;
    const rejectedCalls = [
      { name: 'search_context', arguments: { query: { secret: canaries[1] } } },
      { name: 'propose_context', arguments: { [canaries[0]!]: canaries[2] } },
      { name: hostileName, arguments: { content: canaries[2] } },
      { name: '__proto__', arguments: {} },
      { name: 'constructor', arguments: {} },
      { name: 'review_context', arguments: { content: canaries[1] } },
      { name: 'get_context', arguments: canaries[1] },
      { name: canaries[2], arguments: [] },
      { arguments: { query: canaries[0] } },
    ];
    const events = async () =>
      (
        await f.owner.query(
          'SELECT * FROM app.activity_events WHERE session_id=$1 ORDER BY created_at',
          [session.id],
        )
      ).rows;
    for (const params of rejectedCalls) {
      const before = await events();
      // Raw HTTP also exercises malformed envelopes rejected by the SDK client schema.
      const response = await fetch(`http://127.0.0.1:${logPort}/mcp/projects/${project}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'MCP-Protocol-Version': '2025-11-25',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'tools/call', params }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        jsonrpc: '2.0',
        id: 42,
        result: {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify({ schema_version: 1, status: 'error', code: 'INVALID_INPUT' }),
            },
          ],
        },
      });
      const after = await events();
      expect(after).toHaveLength(before.length + 1);
      expect(after.at(-1)).toMatchObject({
        operation: 'mcp.tools.call',
        transport: 'mcp',
        outcome: 'denied',
        project_id: project,
        session_id: session.id,
        input_bytes: 0,
        output_bytes: 0,
        records: [],
      });
    }
    const beforeSuccess = await events();
    const success = await client.callTool({
      name: 'get_context',
      arguments: { query: 'private query canary' },
    });
    expect(success.isError).not.toBe(true);
    const afterSuccess = await events();
    expect(afterSuccess).toHaveLength(beforeSuccess.length + 1);
    expect(afterSuccess.at(-1)).toMatchObject({ operation: 'get_context', outcome: 'ok' });
    const unauthenticated = await fetch(`http://127.0.0.1:${logPort}/mcp/projects/${project}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 43,
        method: 'tools/call',
        params: { name: hostileName },
      }),
    });
    expect(unauthenticated.status).toBe(401);
    expect(await events()).toHaveLength(afterSuccess.length);
    const metadata = JSON.stringify(afterSuccess);
    for (const canary of [
      ...canaries,
      hostileName,
      'private query canary',
      'Sensitive log canary title',
    ]) {
      expect(metadata).not.toContain(canary);
    }
    expect(metadata).not.toContain(session.token);
    const output = lines.join('');
    expect(output).not.toContain(hostileName);
    expect(output).not.toContain('private query canary');
    for (const canary of canaries) expect(output).not.toContain(canary);
    expect(output).not.toContain(session.token);
    expect(output).not.toContain('Sensitive log canary title');
  } finally {
    await client.close();
    await logged.close();
  }
});

it('exposes proposal review only to reviewers and accepts through the shared service', async () => {
  const proposal = await app.inject({
    method: 'POST',
    url: `/v1/projects/${project}/propose_context`,
    headers: { host: `127.0.0.1:${port}`, authorization: `Bearer ${token}` },
    payload: {
      idempotency_key: 'mcp-review-flow-01',
      kind: 'decision',
      title: 'Use typed component contracts',
      content: 'Shared component contracts must describe the exported props and lifecycle.',
    },
  });
  expect(proposal.statusCode).toBe(200);
  const id = proposal.json().id as string;

  const client = new Client({ name: 'maintainer-review-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${port}/mcp/projects/${project}`),
    { requestInit: { headers: { Authorization: `Bearer ${reviewerToken}` } } },
  );
  await client.connect(transport);
  try {
    const tools = await client.listTools();
    expect(Buffer.byteLength(JSON.stringify(tools.tools), 'utf8')).toBeLessThanOrEqual(13_000);
    expect(tools.tools.map((tool) => tool.name)).toContain('review_context');
    expect(tools.tools.map((tool) => tool.name)).toContain('review_queue');
    expect(tools.tools.map((tool) => tool.name)).not.toContain('propose_context');
    expect(tools.tools.map((tool) => tool.name)).not.toContain('feedback_context');
    expect(tools.tools.map((tool) => tool.name)).not.toContain('manage_work');
    expect(tools.tools.map((tool) => tool.name)).not.toContain('start_task');
    const queue = await client.callTool({ name: 'review_queue', arguments: {} });
    expect(queue.isError).not.toBe(true);
    const queueText = (queue.content as { type: string; text?: string }[]).find(
      (item) => item.type === 'text',
    )?.text;
    expect(JSON.parse(queueText ?? '{}').proposals).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, version: 1 })]),
    );
    const accepted = await client.callTool({
      name: 'review_context',
      arguments: { id, expected_version: 1, state: 'accepted' },
    });
    expect(accepted.isError).not.toBe(true);
    const text = (accepted.content as { type: string; text?: string }[]).find(
      (item) => item.type === 'text',
    )?.text;
    expect(JSON.parse(text ?? '{}')).toMatchObject({ status: 'ok', state: 'accepted', version: 2 });
    const stale = await client.callTool({
      name: 'review_context',
      arguments: { id, expected_version: 1, state: 'revoked' },
    });
    const staleText = (stale.content as { type: string; text?: string }[]).find(
      (item) => item.type === 'text',
    )?.text;
    expect(stale.isError).toBe(true);
    expect(JSON.parse(staleText ?? '{}')).toMatchObject({
      status: 'error',
      code: 'VERSION_CONFLICT',
    });
  } finally {
    await client.close();
  }
});
it('maps backend failures to a stable MCP error without exposing diagnostics or credentials', async () => {
  const session = await f.session();
  const failure = 'private database connection detail';
  const failingDb = {
    ...f.db,
    transaction: f.db.transaction,
    close: async () => {},
  };
  const { createServer } = await import('node:net');
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw new Error('No test port');
  const errorPort = address.port;
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  const failingApp = await buildApp({
    db: failingDb,
    publicUrl: `http://127.0.0.1:${errorPort}`,
  });
  await failingApp.listen({ host: '127.0.0.1', port: errorPort });
  const client = new Client({ name: 'error-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(
    new URL(`http://127.0.0.1:${errorPort}/mcp/projects/${session.projectId}`),
    { requestInit: { headers: { Authorization: `Bearer ${session.token}` } } },
  );
  try {
    await client.connect(transport);
    failingDb.transaction = async () => {
      throw new Error(failure);
    };
    const result = await client.callTool({
      name: 'get_context',
      arguments: { query: 'database error handling' },
    });
    const serialized = JSON.stringify(result.content);
    expect(result.isError).toBe(true);
    expect(serialized).toContain('SERVICE_UNAVAILABLE');
    expect(serialized).not.toContain(failure);
    expect(serialized).not.toContain(session.token);
  } finally {
    await client.close();
    await failingApp.close();
  }
});
it('denies a project token when used at another project MCP endpoint', async () => {
  const response = await fetch(`http://127.0.0.1:${port}/mcp/projects/${f.foreign}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'wrong-project', version: '1' },
      },
    }),
  });

  expect(response.status).toBe(401);
  const body = await response.text();
  expect(body).toContain('UNAUTHENTICATED');
  expect(body).not.toContain(token);
});
it('rejects a revoked shared bearer on the next MCP handshake', async () => {
  const revoked = await f.session();
  await f.owner.query('UPDATE app.sessions SET revoked_at=clock_timestamp() WHERE id=$1', [
    revoked.id,
  ]);

  const response = await fetch(`http://127.0.0.1:${port}/mcp/projects/${project}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${revoked.token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'revoked-session', version: '1' },
      },
    }),
  });

  expect(response.status).toBe(401);
  expect(response.headers.get('www-authenticate')).toContain('Bearer');
  const body = await response.text();
  expect(body).toContain('UNAUTHENTICATED');
  expect(body).not.toContain(revoked.token);
});
