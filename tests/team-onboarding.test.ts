import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';
import { preparePackages, refreshRuntime } from '../scripts/team-installer.js';
import { teamMcp, teamPrompt } from '../scripts/team-runtime.js';
import { ContextService } from '../packages/application/src/index.js';
import type { Database } from '../packages/storage/src/index.js';

test('invite creation requires the operator, redemption rejects cross-origin requests and replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-onboarding-'));
  await writeFile(join(root, 'relory-setup.mjs'), 'export {};');
  const origin = 'https://team.example.test';
  const service = new ContextService({} as Database);
  let issued = 0;
  service.issueCredential = async (input) => {
    expect(input).toMatchObject({ name: 'Fixture device', username: 'fixture' });
    issued += 1;
    return {
      credential_type: 'organization',
      credential_id: randomUUID(),
      name: 'Fixture device',
      subject_id: 'fixture-subject',
      token: 'synthetic-fixture-credential',
      expires_at: '2027-01-01T00:00:00.000Z',
      mcp_url: origin + '/mcp',
    };
  };
  const app = await buildAdminDashboard({
    token: 'a'.repeat(43),
    origin: 'http://127.0.0.1:3728',
    publicOrigin: origin,
    staticRoot: root,
    snapshot: async () => ({}),
    control: { service, publicMcpUrl: origin + '/mcp' },
  });
  const headers = { host: 'team.example.test', origin };
  const payload = { name: 'Fixture device', username: 'fixture' };
  try {
    expect(
      (await app.inject({ method: 'POST', url: '/admin/enrollment', headers, payload })).statusCode,
    ).toBe(401);
    const login = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers,
      payload: { token: 'a'.repeat(43) },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const command = await app.inject({
      method: 'POST',
      url: '/admin/enrollment',
      headers: { ...headers, cookie },
      payload,
    });
    expect(command.statusCode).toBe(200);
    expect(command.body).not.toContain('synthetic-fixture-credential');
    expect(issued).toBe(0);
    const invite = JSON.parse(command.body).setup_command.match(/'([A-Za-z0-9_-]{43})'/)[1];
    const redeem = (o: string, code: string) =>
      app.inject({
        method: 'POST',
        url: '/enrollment/redeem',
        headers: { ...headers, origin: o },
        payload: { invite: code },
      });
    expect((await redeem('https://foreign.example', invite)).statusCode).toBe(403);
    expect((await redeem(origin, 'z'.repeat(43))).statusCode).toBe(401);
    const result = await redeem(origin, invite);
    expect(result.statusCode).toBe(200);
    expect(result.headers['cache-control']).toBe('no-store');
    expect((await redeem(origin, invite)).statusCode).toBe(401);
    expect(issued).toBe(1);
    const expiring = await service.createEnrollment(payload);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiring.expires_at) + 1);
    try {
      await expect(
        service.redeemEnrollment({ invite: expiring.invite }, origin + '/mcp'),
      ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
    } finally {
      clock.mockRestore();
    }
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an incomplete or modified update leaves the last working hooks installed', async () => {
  const runtime = Buffer.from('working modules');
  const root = await mkdtemp(join(tmpdir(), 'relory-update-'));
  const digest = createHash('sha256').update(runtime).digest('hex');
  const origin = 'https://team.example.test';
  try {
    await refreshRuntime(root, origin, async (_, path) =>
      path.endsWith('.json') ? Buffer.from(JSON.stringify({ sha256: digest })) : runtime,
    );
    await expect(
      refreshRuntime(root, origin, async (_, path) =>
        path.endsWith('.json')
          ? Buffer.from(JSON.stringify({ sha256: 'a'.repeat(64) }))
          : Buffer.from('incomplete modules'),
      ),
    ).rejects.toThrow('digest');
    expect(await readFile(join(root, 'runtime.mjs'))).toEqual(runtime);
    const next = Buffer.from('new working modules');
    await refreshRuntime(root, origin, async (_, path) =>
      path.endsWith('.json')
        ? Buffer.from(JSON.stringify({ sha256: createHash('sha256').update(next).digest('hex') }))
        : next,
    );
    await expect(
      refreshRuntime(root, origin, async () => {
        throw Error('Offline');
      }),
    ).rejects.toThrow('Offline');
    expect(await readFile(join(root, 'runtime.mjs'))).toEqual(next);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the reusable setup command carries no credential and only the operator sees or decides requests', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-access-http-'));
  await writeFile(join(root, 'relory-setup.mjs'), 'export {};');
  const origin = 'https://team.example.test';
  const service = new ContextService({} as Database);
  let decisions = 0;
  service.listAccessRequests = async () => [{ username: 'fixture', state: 'pending' }];
  const request = {
    id: randomUUID(),
    username: 'fixture',
    pairing_code: 'ABCDEF0123',
    expires_at: '2027-01-01T00:00:00Z',
  };
  service.requestAccess = async () => request;
  service.claimAccess = async () => ({ state: 'pending' });
  service.decideAccess = async () => {
    decisions++;
    return { decided: true };
  };
  const app = await buildAdminDashboard({
    token: 'a'.repeat(43),
    origin: 'http://127.0.0.1:3728',
    publicOrigin: origin,
    staticRoot: root,
    snapshot: async () => ({}),
    control: { service, publicMcpUrl: origin + '/mcp' },
  });
  const headers = { host: 'team.example.test', origin };
  try {
    expect(
      (await app.inject({ method: 'GET', url: '/admin/access-requests', headers })).statusCode,
    ).toBe(401);
    expect(
      (await app.inject({ method: 'POST', url: '/admin/access-requests', headers, payload: {} }))
        .statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/enrollment/request',
          headers: { ...headers, origin: 'https://attacker.example' },
          payload: {},
        })
      ).statusCode,
    ).toBe(403);
    const login = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers,
      payload: { token: 'a'.repeat(43) },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const listed = await app.inject({
      method: 'GET',
      url: '/admin/access-requests',
      headers: { ...headers, cookie },
    });
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(listed.json()).toMatchObject({ requests: [{ username: 'fixture', state: 'pending' }] });
    expect(listed.json().setup_command).toContain("'request' 'https://team.example.test'");
    expect(listed.json().setup_command).not.toMatch(/'([A-Za-z0-9_-]{43})'/);
    const publicSetup = await app.inject({ method: 'GET', url: '/setup', headers });
    expect(publicSetup.statusCode).toBe(200);
    expect(publicSetup.headers['content-type']).toContain('text/plain');
    expect(publicSetup.headers['cache-control']).toBe('no-store');
    expect(publicSetup.body).toBe(listed.json().setup_command + '\n');
    expect(
      (
        await app.inject({ method: 'POST', url: '/enrollment/request', headers, payload: {} })
      ).json(),
    ).toEqual(request);
    expect(
      (await app.inject({ method: 'POST', url: '/enrollment/claim', headers, payload: {} })).json(),
    ).toEqual({ state: 'pending' });
    expect(decisions).toBe(0);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/access-requests',
          headers: { ...headers, cookie },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
    expect(decisions).toBe(1);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('managed prompts and tool discovery stay advisory when the real Relory socket goes down', async () => {
  let calls = 0;
  let pending: { pending: boolean; notice?: string } = { pending: true };
  const backend = createServer((_req, res) => {
    calls++;
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { content: [{ type: 'text', text: JSON.stringify(pending) }] },
      }),
    );
  });
  await new Promise<void>((done) => backend.listen(0, '127.0.0.1', done));
  const address = backend.address();
  if (!address || typeof address === 'string') throw Error();
  const origin = `http://127.0.0.1:${address.port}`;
  const connect = async () => ({ url: origin + '/mcp', token: 'fixture' });
  const clients = ['claude', 'codex', 'gemini', 'pi', 'opencode'];
  for (const client of clients)
    expect(await teamPrompt(origin, client, connect)).toMatch(/handoff/);
  expect(calls).toBe(clients.length);
  const unapproved = await teamMcp(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'publish_context',
      },
    },
    origin,
    'claude',
    connect,
  );
  expect(unapproved.error.message).toContain('structured handoffs');
  expect(calls).toBe(clients.length);
  pending = { pending: true, notice: 'A teammate replied. Ready to review?' };
  for (const client of clients)
    expect(await teamPrompt(origin, client, connect)).toBe(pending.notice);
  pending = { pending: true, notice: '\u0000should not display' };
  expect(await teamPrompt(origin, 'claude', connect)).toMatch(/unread|handoff/);
  expect(await teamPrompt(origin, 'claude', connect)).not.toContain('should not display');
  pending = { pending: false, notice: 'No unread items.' };
  expect(await teamPrompt(origin, 'codex', connect)).toBe('');
  backend.closeAllConnections();
  await new Promise<void>((done) => backend.close(() => done()));
  for (const client of clients) {
    expect(await teamPrompt(origin, client, connect)).toBe('');
    const init = await teamMcp(
      { jsonrpc: '2.0', id: 2, method: 'initialize' },
      origin,
      client,
      connect,
    );
    expect(init.result.serverInfo.name).toBe('relory');
    const listing = await teamMcp(
      { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      origin,
      client,
      connect,
    );
    expect(listing.result.tools).toEqual([]);
  }
});

test('native bundles wire only advisory hooks and use a shared credential-free MCP command', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-hosts-'));
  try {
    await preparePackages(root, 'https://team.example.test', process.execPath);
    for (const [client, path, prompt, stop] of [
      ['claude', 'claude/plugins/relory-inbox', 'UserPromptSubmit', 'Stop'],
      ['codex', 'codex/plugins/relory-inbox', 'UserPromptSubmit', 'Stop'],
      ['gemini', 'gemini', 'BeforeAgent', 'AfterAgent'],
    ] as const) {
      const { hooks } = JSON.parse(await readFile(join(root, path, 'hooks/hooks.json'), 'utf8'));
      expect(Object.keys(hooks)).toEqual([prompt, stop]);
      expect(hooks[prompt][0].hooks[0]).not.toHaveProperty('onFailure');
      expect(hooks[stop][0].hooks[0].command).toContain(
        `'stop' 'https://team.example.test' '${client}'`,
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
