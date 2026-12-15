import { test, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture } from './helpers.js';
import { ContextService } from '../packages/application/src/index.js';
import type { Database } from '../packages/storage/src/index.js';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';

test('bound operator configures only eligible exploration with current role and bounded expiry', async () => {
  const f = await fixture();
  const dir = await mkdtemp(join(tmpdir(), 'relory-exploration-'));
  const login = (await f.owner.query('SELECT session_user AS name')).rows[0]?.name;
  await f.owner.query('INSERT INTO app.control_login_bindings VALUES($1,$2)', [login, f.org]);
  const db: Database = {
    query: async (sql, params) => {
      await f.owner.query('BEGIN');
      try {
        await f.owner.query('SET LOCAL ROLE context_control');
        const result = await f.owner.query(sql, params);
        await f.owner.query('COMMIT');
        return result;
      } catch (e) {
        await f.owner.query('ROLLBACK');
        throw e;
      }
    },
    transaction: async () => {
      throw Error('Not used');
    },
    close: async () => {},
  };
  const service = new ContextService(db);
  const app = await buildAdminDashboard({
    token: 'a'.repeat(43),
    origin: 'http://127.0.0.1:3728',
    staticRoot: dir,
    snapshot: async () => ({}),
    control: { service, publicMcpUrl: 'https://pilot.example.test/mcp' },
  });
  const base = { host: '127.0.0.1:3728', origin: 'http://127.0.0.1:3728' };
  try {
    const path = '/admin/exploration/';
    const post = (route: string, payload: object, headers = base) =>
      app.inject({ method: 'POST', url: path + route, headers, payload });
    const limits = { project_id: f.project, reader: 0, contributor: 1, maintainer: 2 };
    expect((await post('limits', limits)).statusCode).toBe(401);
    const loginResponse = await app.inject({
      method: 'POST',
      url: '/admin/login',
      headers: base,
      payload: { token: 'a'.repeat(43) },
    });
    const cookie = String(loginResponse.headers['set-cookie']).split(';')[0]!;
    const headers = { ...base, cookie };
    expect(
      (await post('limits', limits, { ...headers, origin: 'https://evil.example' })).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: path + 'limits',
          headers: { host: base.host, cookie },
          payload: limits,
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (await post('limits', { ...limits, organization_id: f.otherOrg }, headers)).statusCode,
    ).toBe(400);
    expect((await post('limits', { ...limits, project_id: f.foreign }, headers)).statusCode).toBe(
      404,
    );
    expect((await post('limits', { ...limits, reader: 4 }, headers)).statusCode).toBe(400);
    expect((await post('limits', limits, headers)).statusCode).toBe(200);
    const get = (project: string) => app.inject({ method: 'GET', url: path + project, headers });
    const state = (await get(f.project)).json();
    expect(state.limits).toEqual({ reader: 0, contributor: 1, maintainer: 2 });
    expect(state.members).toContainEqual({
      subject_id: f.subject,
      role: 'maintainer',
      targets: expect.arrayContaining([f.consumer, f.unrelated]),
    });
    expect((await get(f.foreign)).statusCode).toBe(404);
    await expect(f.db.query('SELECT app.control_exploration($1)', [f.project])).rejects.toThrow();

    const exception = {
      project_id: f.project,
      target_id: f.consumer,
      subject_id: f.subject,
      role: 'maintainer',
      minutes: 30,
    };
    for (const invalid of [
      { ...exception, minutes: 31 },
      { ...exception, minutes: 0 },
      { ...exception, target_id: f.project },
      { ...exception, organization_id: f.otherOrg },
    ])
      expect((await post('exception', invalid, headers)).statusCode).toBe(400);
    for (const invalid of [
      { ...exception, role: 'contributor' },
      { ...exception, target_id: f.foreign },
      { ...exception, subject_id: randomUUID() },
    ])
      expect((await post('exception', invalid, headers)).statusCode).toBe(409);
    expect((await post('exception', exception, headers)).statusCode).toBe(200);
    const active = (await get(f.project)).json().exceptions[0];
    expect(active).toMatchObject({ role: 'maintainer', max_hops: 3, target_id: f.consumer });
    expect(new Date(active.expires_at).getTime() - Date.now()).toBeLessThanOrEqual(30 * 60 * 1000);
    await f.owner.query(
      "UPDATE app.project_exploration_exceptions SET expires_at=clock_timestamp()-interval '1 second' WHERE project_id=$1",
      [f.project],
    );
    expect((await get(f.project)).json().exceptions[0].expires_at).toBeTruthy();
    await f.owner.query(
      "UPDATE app.memberships SET role='reader' WHERE project_id=$1 AND subject_id=$2",
      [f.project, f.subject],
    );
    expect((await post('exception', { ...exception, role: 'reader' }, headers)).statusCode).toBe(
      409,
    );
    expect((await post('exception', exception, headers)).statusCode).toBe(409);
    const revoke = { project_id: f.project, target_id: f.consumer, subject_id: f.subject };
    expect((await post('revoke', { ...revoke, target_id: f.foreign }, headers)).statusCode).toBe(
      404,
    );
    expect((await post('revoke', revoke, headers)).statusCode).toBe(200);
    expect((await get(f.project)).json().exceptions).toEqual([]);
    expect((await post('revoke', revoke, headers)).statusCode).toBe(404);
    const audit = await f.owner.query(
      "SELECT operation,actor_db_role FROM app.operator_events WHERE project_id=$1 AND operation LIKE 'project.exploration%' ORDER BY id",
      [f.project],
    );
    expect(audit.rows.map((r) => r.operation)).toEqual([
      'project.exploration_hops.set',
      'project.exploration_exception.set',
      'project.exploration_exception.revoke',
    ]);
    expect(audit.rows.every((r) => r.actor_db_role === login)).toBe(true);

    // The same dashboard controls affect the live read policy without granting membership.
    await f.owner.query(
      "UPDATE app.memberships SET role='maintainer' WHERE project_id=$1 AND subject_id=$2",
      [f.project, f.subject],
    );
    await f.owner.query('INSERT INTO app.dependencies VALUES($1,$2,$3),($1,$3,$4)', [
      f.org,
      f.project,
      f.consumer,
      f.unrelated,
    ]);
    const session = await f.session(f.project, ['context:read', 'context:explore']);
    const principal = await new ContextService(f.db).authenticate(
      'Bearer ' + session.token,
      f.project,
    );
    const allowed = () =>
      f.db.transaction(principal, async (sql) => {
        await sql.query("SELECT set_config('app.discovery_mode','authorized_projects',true)");
        return (
          await sql.query('SELECT app.authorized_exploration_project($1) AS allowed', [f.unrelated])
        ).rows[0]?.allowed;
      });
    expect((await post('limits', { ...limits, maintainer: 1 }, headers)).statusCode).toBe(200);
    expect(await allowed()).toBe(false);
    const extended = { ...exception, target_id: f.unrelated };
    expect((await post('exception', extended, headers)).statusCode).toBe(200);
    expect(await allowed()).toBe(true);
    await f.owner.query(
      "UPDATE app.project_exploration_exceptions SET expires_at=clock_timestamp()-interval '1 second' WHERE project_id=$1",
      [f.project],
    );
    expect(await allowed()).toBe(false);
    expect((await post('exception', extended, headers)).statusCode).toBe(200);
    expect(await allowed()).toBe(true);
    expect((await post('revoke', { ...revoke, target_id: f.unrelated }, headers)).statusCode).toBe(
      200,
    );
    expect(await allowed()).toBe(false);
    expect((await post('exception', extended, headers)).statusCode).toBe(200);
    await f.owner.query('DELETE FROM app.memberships WHERE project_id=$1 AND subject_id=$2', [
      f.consumer,
      f.subject,
    ]);
    expect(await allowed()).toBe(false);
  } finally {
    await app.close();
    await f.db.close();
    await rm(dir, { recursive: true, force: true });
  }
}, 120000);

test('public gateway forwards only exact exploration routes with same-origin mutation and operator cookie', async () => {
  const { createServer, request } = await import('node:http');
  const { buildPublicGateway } = await import('../apps/gateway/src/index.js');
  const seen: { url: string; cookie: string | undefined }[] = [];
  const backend = createServer((request, response) => {
    seen.push({ url: request.url ?? '', cookie: request.headers.cookie });
    response.end('{}');
  });
  await new Promise<void>((resolve) => backend.listen(0, '127.0.0.1', resolve));
  const backendAddress = backend.address();
  if (!backendAddress || typeof backendAddress === 'string') throw Error('Missing address');
  const gateway = buildPublicGateway(
    'https://pilot.example.test/mcp',
    'http://127.0.0.1:1',
    'http://127.0.0.1:' + backendAddress.port,
  );
  await new Promise<void>((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  const address = gateway.address();
  if (!address || typeof address === 'string') throw Error('Missing address');
  const base = 'http://127.0.0.1:' + address.port;
  const headers = {
    host: 'pilot.example.test',
    origin: 'https://pilot.example.test',
    cookie: '__Host-relory_admin=' + 'a'.repeat(43),
  };
  try {
    const call = (path: string, method: string, custom: Record<string, string> = headers) =>
      new Promise<{ status: number }>((resolve, reject) => {
        const req = request(base + path, { method, headers: custom }, (res) => {
          res.resume();
          res.once('end', () => resolve({ status: res.statusCode ?? 0 }));
        });
        req.once('error', reject);
        req.end();
      });
    for (const route of ['limits', 'exception', 'revoke']) {
      const path = '/admin/exploration/' + route;
      expect((await call(path, 'POST')).status).toBe(200);
      expect(seen.at(-1)).toEqual({ url: path, cookie: headers.cookie });
      expect(
        (await call(path, 'POST', { ...headers, origin: 'https://evil.example' })).status,
      ).toBe(403);
      expect((await call(path, 'POST', { host: headers.host })).status).toBe(403);
    }
    const id = randomUUID();
    expect((await call('/admin/exploration/' + id, 'GET')).status).toBe(200);
    expect((await call('/admin/exploration/' + id + '?organization_id=spoof', 'GET')).status).toBe(
      404,
    );
    expect((await call('/admin/exploration/limits/extra', 'POST')).status).toBe(404);
    expect(seen).toHaveLength(4);
  } finally {
    await new Promise<void>((resolve) => gateway.close(() => resolve()));
    await new Promise<void>((resolve) => backend.close(() => resolve()));
  }
});
