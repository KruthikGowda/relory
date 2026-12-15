import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { ContextService } from '../packages/application/src/index.js';
import type { Database } from '../packages/storage/src/index.js';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';

test('operator handoff access requires authentication, same-origin writes and bounded input', async () => {
  const id = randomUUID();
  let updated = true;
  const query = vi.fn(async (sql: string) => {
    if (sql.includes('control_set_handoff_access')) return { rows: [{ updated }] };
    if (sql.includes('control_handoff_access'))
      return { rows: [{ grant_entry: { id, access: 'reader' } }] };
    throw Error('Unexpected query');
  });
  const app = await buildAdminDashboard({
    token: 'a'.repeat(43),
    origin: 'http://127.0.0.1:3741',
    staticRoot: '/unused',
    snapshot: async () => ({}),
    control: {
      service: new ContextService({ query } as unknown as Database),
      publicMcpUrl: 'https://example.invalid/mcp',
    },
  });
  const host = '127.0.0.1:3741';
  const origin = 'http://' + host;
  const url = '/admin/handoff-access';
  try {
    expect((await app.inject({ method: 'GET', url, headers: { host } })).statusCode).toBe(401);
    const login = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers: { host, origin },
      payload: { token: 'a'.repeat(43) },
    });
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const headers = { host, origin, cookie };
    expect((await app.inject({ method: 'GET', url, headers })).json()).toEqual({
      grants: [{ id, access: 'reader' }],
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          headers: { host, cookie },
          payload: { id, access: 'reader', days: 1 },
        })
      ).statusCode,
    ).toBe(403);
    for (const payload of [
      { id, access: 'reader', days: 0 },
      { id, access: 'reader', days: 31 },
      { id, access: 'reader' },
      { id, access: 'blocked', days: 1 },
      { id, access: 'admin', days: 1 },
      { id: 'not-a-uuid', access: 'reader', days: 1 },
      { id, access: 'reader', days: 1, extra: true },
    ]) {
      expect((await app.inject({ method: 'POST', url, headers, payload })).statusCode).toBe(400);
    }
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          headers,
          payload: { id, access: 'maintainer', days: 30 },
        })
      ).json(),
    ).toEqual({ updated: true });
    expect(query).toHaveBeenLastCalledWith(
      'SELECT app.control_set_handoff_access($1,$2,$3) AS updated',
      [id, 'maintainer', 30],
    );
    expect(
      (await app.inject({ method: 'POST', url, headers, payload: { id, access: 'blocked' } }))
        .statusCode,
    ).toBe(200);
    expect(query).toHaveBeenLastCalledWith(
      'SELECT app.control_set_handoff_access($1,$2,$3) AS updated',
      [id, 'blocked', null],
    );
    updated = false;
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          headers,
          payload: { id, access: 'reader', days: 1 },
        })
      ).statusCode,
    ).toBe(409);
  } finally {
    await app.close();
  }
});
