import { test, expect } from 'vitest';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';
import type { ContextService } from '../packages/application/src/index.js';
test('credential UI routes require the operator cookie and exact Origin, and never expose secrets through listing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relory-control-ui-'));
  await mkdir(join(dir, 'assets'));
  let issued = 0,
    revoked = 0;
  const service = {
    listCredentials: async () => ({ credentials: [{ id: 'fixture', name: 'Named token' }] }),
    issueCredential: async () => {
      issued++;
      return { token: 'one-time-synthetic-secret' };
    },
    revokeCredential: async () => {
      revoked++;
      return { revoked: true };
    },
  } as unknown as ContextService;
  const app = await buildAdminDashboard({
    token: 'a'.repeat(43),
    origin: 'http://127.0.0.1:3728',
    staticRoot: dir,
    snapshot: async () => ({}),
    control: { service, publicMcpUrl: 'https://pilot.example.test/mcp' },
  });
  const headers = { host: '127.0.0.1:3728', origin: 'http://127.0.0.1:3728' };
  try {
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/credentials',
          headers,
          payload: { name: 'No auth' },
        })
      ).statusCode,
    ).toBe(401);
    const login = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers,
      payload: { token: 'a'.repeat(43) },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/credentials',
          headers: { ...headers, origin: 'https://wrong.example', cookie },
          payload: { name: 'Wrong origin' },
        })
      ).statusCode,
    ).toBe(403);
    expect(issued).toBe(0);
    const made = await app.inject({
      method: 'POST',
      url: '/admin/credentials',
      headers: { ...headers, cookie },
      payload: { name: 'Right origin' },
    });
    expect(made.statusCode).toBe(200);
    expect(issued).toBe(1);
    const listed = await app.inject({
      method: 'GET',
      url: '/admin/credentials',
      headers: { ...headers, cookie },
    });
    expect(listed.body).not.toContain('one-time-synthetic-secret');
    expect(listed.headers['cache-control']).toBe('no-store');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/admin/credentials/fixture/revoke',
          headers: { ...headers, cookie },
          payload: {},
        })
      ).statusCode,
    ).toBe(200);
    expect(revoked).toBe(1);
    await app.inject({
      method: 'POST',
      url: '/admin/logout',
      headers: { ...headers, cookie },
      payload: {},
    });
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/admin/credentials',
          headers: { ...headers, cookie },
        })
      ).statusCode,
    ).toBe(401);
  } finally {
    await app.close();
    await rm(dir, { recursive: true, force: true });
  }
});
