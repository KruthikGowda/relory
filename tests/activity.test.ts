import { expect, test } from 'vitest';
import { fixture } from './helpers.js';
import { ContextService } from '../packages/application/src/index.js';
import { execute } from '../apps/api/src/operations.js';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';
import { resolve } from 'node:path';

test('authenticated reads and denied reads leave metadata only; agents cannot read or spoof event identity', async () => {
  const f = await fixture();
  try {
    const session = await f.session(f.project, ['context:read']);
    const service = new ContextService(f.db);
    const p = await service.authenticate(`Bearer ${session.token}`, f.project);
    await execute(service, p, 'search_context', { query: 'private query canary', limit: 1 }, 'mcp');
    await expect(execute(service, p, 'read_context', { id: f.foreign }, 'mcp')).rejects.toThrow();
    const events = (await f.owner.query('SELECT * FROM app.activity_events ORDER BY created_at'))
      .rows;
    expect(events).toHaveLength(2);
    expect(events.map((e) => e.outcome)).toEqual(['ok', 'denied']);
    expect(events.every((e) => e.session_id === session.id && e.project_id === f.project)).toBe(
      true,
    );
    expect(JSON.stringify(events)).not.toContain('private query canary');
    expect(JSON.stringify(events)).not.toContain(session.token);
    await expect(
      f.db.transaction(p, (sql) => sql.query('SELECT * FROM app.activity_events')),
    ).rejects.toThrow();
    await expect(
      service.recordActivity(
        { ...p, projectId: f.consumer },
        {
          operation: 'read_context',
          transport: 'mcp',
          outcome: 'ok',
          inputBytes: 0,
          outputBytes: 0,
          durationMs: 0,
          records: [],
        },
      ),
    ).rejects.toThrow();
  } finally {
    await f.db.close();
  }
});

test('admin dashboard rejects agent tokens, hostile origins and missing cookies; logout revokes sessions', async () => {
  const token = 'operator-test-credential-which-is-synthetic-only';
  let reads = 0;
  const app = await buildAdminDashboard({
    token,
    origin: 'http://127.0.0.1:3001',
    staticRoot: resolve('apps/admin/dist'),
    snapshot: async () => {
      reads++;
      return { totals: { requests: 1 } };
    },
  });
  const headers = { host: '127.0.0.1:3001', origin: 'http://127.0.0.1:3001' };
  try {
    expect((await app.inject({ method: 'GET', url: '/admin/snapshot', headers })).statusCode).toBe(
      401,
    );
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/login',
          headers: { ...headers, origin: 'https://evil.invalid' },
          payload: { token },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/login',
          headers,
          payload: { token: 'agent-token-not-an-operator-credential' },
        })
      ).statusCode,
    ).toBe(401);
    const login = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers,
      payload: { token },
    });
    expect(login.statusCode).toBe(200);
    const setCookie = String(login.headers['set-cookie']);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Strict');
    const cookie = setCookie.split(';')[0]!;
    expect(
      (await app.inject({ method: 'GET', url: '/admin/snapshot', headers: { ...headers, cookie } }))
        .statusCode,
    ).toBe(200);
    expect(reads).toBe(1);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/admin/snapshot',
          headers: { ...headers, host: 'evil.invalid', cookie },
        })
      ).statusCode,
    ).toBe(403);
    await app.inject({ method: 'POST', url: '/admin/logout', headers: { ...headers, cookie } });
    expect(
      (await app.inject({ method: 'GET', url: '/admin/snapshot', headers: { ...headers, cookie } }))
        .statusCode,
    ).toBe(401);
  } finally {
    await app.close();
  }
});

test('usage records identify provider reads and proposal sizes without copying memory or query text', async () => {
  const f = await fixture();
  try {
    const service = new ContextService(f.db);
    const writer = await f.session();
    const reviewer = await f.session(f.project, ['context:read', 'context:review']);
    const consumer = await f.session(f.consumer, ['context:read']);
    const p = await service.authenticate(`Bearer ${writer.token}`, f.project);
    const proposal = {
      idempotency_key: 'audit-contract-001',
      kind: 'api_contract',
      title: 'Telemetry canary contract',
      content: 'A synthetic private body that must never enter activity rows.',
      paths: ['api/contract'],
    };
    const result = await execute(service, p, 'propose_context', proposal, 'mcp');
    await execute(
      service,
      await service.authenticate(`Bearer ${reviewer.token}`, f.project),
      'review_context',
      { id: result.id, expected_version: result.version, state: 'accepted' },
    );
    const read = await execute(
      service,
      await service.authenticate(`Bearer ${consumer.token}`, f.consumer),
      'read_context',
      { id: result.id },
      'mcp',
    );
    expect(read.id).toBe(result.id);
    const events = (await f.owner.query('SELECT * FROM app.activity_events ORDER BY created_at'))
      .rows;
    expect(events[0]?.input_bytes).toBe(Buffer.byteLength(JSON.stringify(proposal)));
    expect(events.at(-1)?.records).toEqual([
      { id: result.id, provider_project_id: f.project, version: read.version },
    ]);
    expect(Number(events.at(-1)?.output_bytes)).toBeGreaterThan(0);
    expect(events.at(-1)?.project_id).toBe(f.consumer);
    expect(JSON.stringify(events)).not.toContain(proposal.content);
    expect(JSON.stringify(events)).not.toContain(proposal.title);
    await expect(
      f.db.transaction(p, (sql) => sql.query('DELETE FROM app.activity_events')),
    ).rejects.toThrow();
  } finally {
    await f.db.close();
  }
});

test('MCP pre-dispatch rejections are generic, isolated and counted once', async () => {
  const { buildApp } = await import('../apps/api/src/app.js');
  const f = await fixture();
  const lines: string[] = [];
  const app = await buildApp({
    db: f.db,
    publicUrl: 'http://127.0.0.1:3000',
    rateLimit: 10000,
    logger: true,
    logStream: { write: (line) => lines.push(line) },
  });
  try {
    const session = await f.session(f.project, ['context:read']);
    const secret = `ctx_${'Z'.repeat(43)}`;
    const hostile = `unknown.${secret}\nprivate-name`;
    const events = async () => (await f.owner.query('SELECT * FROM app.activity_events')).rows;
    const cases = [
      { name: 'search_context', arguments: { query: { secret } } },
      { name: 'get_context', arguments: { [secret]: secret } },
      { name: 'get_context', arguments: secret },
      { name: hostile, arguments: { content: secret } },
      { name: '__proto__', arguments: {} },
      { name: 'constructor', arguments: {} },
      { name: 'review_context', arguments: { content: secret } },
      { name: 'propose_context', arguments: {} },
      { arguments: { query: secret } },
    ];
    for (const [index, params] of cases.entries()) {
      const response = await app.inject({
        method: 'POST',
        url: `/mcp/projects/${f.project}`,
        headers: { host: '127.0.0.1:3000', authorization: `Bearer ${session.token}` },
        payload: { jsonrpc: '2.0', id: index, method: 'tools/call', params },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({
        jsonrpc: '2.0',
        id: index,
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
      const rows = await events();
      expect(rows).toHaveLength(index + 1);
      expect(rows.at(-1)).toMatchObject({
        operation: 'mcp.tools.call',
        outcome: 'denied',
        transport: 'mcp',
        session_id: session.id,
        project_id: f.project,
        input_bytes: 0,
        output_bytes: 0,
        records: [],
      });
    }
    for (const headers of [
      { host: '127.0.0.1:3000' },
      { host: '127.0.0.1:3000', authorization: `Bearer ${session.token}` },
    ]) {
      const response = await app.inject({
        method: 'POST',
        url: `/mcp/projects/${f.foreign}`,
        headers,
        payload: { jsonrpc: '2.0', id: 100, method: 'tools/call', params: { name: hostile } },
      });
      expect(response.statusCode).toBe(401);
    }
    expect(await events()).toHaveLength(cases.length);
    const success = await app.inject({
      method: 'POST',
      url: `/mcp/projects/${f.project}`,
      headers: {
        host: '127.0.0.1:3000',
        authorization: `Bearer ${session.token}`,
        accept: 'application/json, text/event-stream',
      },
      payload: {
        jsonrpc: '2.0',
        id: 101,
        method: 'tools/call',
        params: { name: 'get_context', arguments: { query: 'private query canary' } },
      },
    });
    expect(success.statusCode).toBe(200);
    expect(success.json().result.isError).not.toBe(true);
    const afterSuccess = await events();
    expect(afterSuccess).toHaveLength(cases.length + 1);
    expect(afterSuccess.at(-1)).toMatchObject({ operation: 'get_context', outcome: 'ok' });
    const observed = JSON.stringify(afterSuccess) + lines.join('');
    expect(observed).not.toContain('private query canary');
    for (const value of [secret, hostile, session.token]) expect(observed).not.toContain(value);
  } finally {
    await app.close();
    await f.db.close();
  }
});
