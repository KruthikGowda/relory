import { test, expect } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { buildPublicGateway } from '../apps/gateway/src/index.js';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';
import { adminPublicOrigin } from '../scripts/admin-dashboard-config.js';
import type { ContextService } from '../packages/application/src/index.js';

test('public dashboard is opt-in, origin-bound and independently authenticated through the real gateway', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'relory-public-console-'));
  await mkdir(join(dir, 'assets'));
  await mkdir(join(dir, 'plugins'));
  await writeFile(
    join(dir, 'plugins/marketplace.json'),
    JSON.stringify({ name: 'code-only-catalog' }),
  );
  await writeFile(join(dir, 'plugins/relory-0.1.0.zip'), 'code-only-archive');
  await mkdir(join(dir, 'plugins/relory-native-0.1.0.git/info'), { recursive: true });
  await writeFile(join(dir, 'plugins/relory-native-0.1.0.git/HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(dir, 'plugins/relory-native-0.1.0.git/info/refs'), 'code-only-refs');
  await writeFile(join(dir, 'plugins/relory-native-0.1.0.git/config'), 'never-public-config');
  await writeFile(join(dir, 'index.html'), '<title>Relory fixture</title>');
  await writeFile(join(dir, 'assets/app-test.js'), '/* public build */');
  const socket = createServer();
  await new Promise<void>((r) => socket.listen(0, '127.0.0.1', r));
  const addr = socket.address();
  if (!addr || typeof addr === 'string') throw Error();
  const port = addr.port;
  await new Promise<void>((r) => socket.close(() => r()));
  const local = `http://127.0.0.1:${port}`,
    publicOrigin = 'https://pilot.example.test',
    token = 'a'.repeat(43);
  let issued = 0;
  const service = {
    listCredentials: async () => ({ credentials: [] }),
    sendDirectCompose: async ({ note }: { note: string }) => ({ bytes: Buffer.byteLength(note) }),
    issueCredential: async () => {
      issued++;
      return { token: 'synthetic-issued-value' };
    },
  } as unknown as ContextService;
  const admin = await buildAdminDashboard({
    token,
    origin: local,
    publicOrigin,
    staticRoot: dir,
    snapshot: async () => ({ organization_id: 'fixture', private_metadata_canary: true }),
    control: { service, publicMcpUrl: publicOrigin + '/mcp' },
  });
  await admin.listen({ host: '127.0.0.1', port });
  const gateway = buildPublicGateway(publicOrigin + '/mcp', local, local);
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  const bound = gateway.address();
  if (!bound || typeof bound === 'string') throw Error();
  const call = (path: string, method = 'GET', headers: Record<string, string> = {}, body = '') =>
    new Promise<{ status: number; headers: Record<string, unknown>; body: string }>(
      (resolve, reject) => {
        const q = httpRequest(
          {
            hostname: '127.0.0.1',
            port: bound.port,
            path,
            method,
            headers: { host: 'pilot.example.test', ...headers },
          },
          (r) => {
            let data = '';
            r.on('data', (c) => (data += c));
            r.on('end', () =>
              resolve({ status: r.statusCode ?? 0, headers: r.headers, body: data }),
            );
          },
        );
        q.once('error', reject);
        q.end(body);
      },
    );
  try {
    expect((await call('/')).status).toBe(200);
    expect((await call('/admin/direct-compose')).body).toContain('Compose a handoff');
    expect((await call('/admin/direct-compose.js')).body).toContain('history.replaceState');
    expect((await call('/assets/app-test.js')).status).toBe(200);
    expect((await call('/plugins/marketplace.json')).status).toBe(200);
    expect((await call('/plugins/relory-0.1.0.zip')).status).toBe(200);
    expect((await call('/plugins/relory-native-0.1.0.git/HEAD')).body).toBe(
      'ref: refs/heads/main\n',
    );
    expect(
      (await call('/plugins/relory-native-0.1.0.git/info/refs?service=git-upload-pack')).status,
    ).toBe(200);
    expect((await call('/plugins/relory-native-0.1.0.git/config')).status).toBe(404);
    expect(
      (await call('/plugins/relory-native-0.1.0.git/HEAD', 'POST', { origin: publicOrigin }))
        .status,
    ).toBe(404);
    expect((await call('/plugins/secret.json')).status).toBe(404);
    expect((await call('/plugins/%2e%2e/.env')).status).toBe(404);
    for (const path of ['/admin/snapshot', '/admin/credentials']) {
      const r = await call(path);
      expect(r.status).toBe(401);
      expect(r.body).not.toContain('private_metadata_canary');
    }
    for (const path of [
      '/.env',
      '/assets/../.env',
      '/assets/%2e%2e/.env',
      '/admin/snapshot?token=anything',
      '/admin/unknown',
      '/v1/projects/anything',
      '/src/main.tsx',
    ])
      expect((await call(path)).status).toBe(404);
    const json = { 'content-type': 'application/json' };
    expect((await call('/admin/login', 'POST', json, JSON.stringify({ token }))).status).toBe(403);
    expect(
      (
        await call(
          '/admin/login',
          'POST',
          { ...json, origin: 'https://wrong.test' },
          JSON.stringify({ token }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await call(
          '/admin/login',
          'POST',
          { ...json, origin: publicOrigin },
          JSON.stringify({ token: 'ctx_' + 'b'.repeat(43) }),
        )
      ).status,
    ).toBe(401);
    const login = await call(
      '/admin/login',
      'POST',
      { ...json, origin: publicOrigin },
      JSON.stringify({ token: ` \n${token}\n ` }),
    );
    expect(login.status).toBe(200);
    const header = (login.headers['set-cookie'] as string[])[0]!;
    expect(header).toMatch(/^__Host-relory_admin=/);
    expect(header).toContain('Secure');
    expect(header).toContain('HttpOnly');
    expect(header).toContain('SameSite=Strict');
    expect(header).toContain('Path=/;');
    expect(header).not.toContain('Domain=');
    const cookie = header.split(';')[0]!;
    const composeBody = JSON.stringify({ link: 'x'.repeat(43), note: 'x'.repeat(8000) });
    const composeHeaders = { ...json, origin: publicOrigin };
    const composeSend = '/admin/direct-compose/send';
    expect((await call(composeSend, 'POST', composeHeaders, composeBody)).status).toBe(401);
    expect((await call(composeSend, 'POST', { ...composeHeaders, cookie }, composeBody)).body).toBe(
      '{"bytes":8000}',
    );
    expect(
      (
        await call(
          composeSend,
          'POST',
          { ...composeHeaders, cookie, origin: 'https://wrong.test' },
          composeBody,
        )
      ).status,
    ).toBe(403);
    const snapshot = await call('/admin/snapshot', 'GET', { cookie });
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers['cache-control']).toBe('no-store');
    expect(snapshot.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(snapshot.body).toContain('private_metadata_canary');
    expect(
      (
        await call(
          '/admin/credentials',
          'POST',
          { ...json, origin: 'https://wrong.test', cookie },
          '{}',
        )
      ).status,
    ).toBe(403);
    expect(issued).toBe(0);
    expect(
      (await call('/admin/credentials', 'GET', { authorization: 'Bearer ' + token })).status,
    ).toBe(401);
    // The public session cannot be replayed on the local Host or via forwarding headers.
    const replay = await admin.inject({
      method: 'GET',
      url: '/admin/snapshot',
      headers: { host: `127.0.0.1:${port}`, cookie },
    });
    expect(replay.statusCode).toBe(401);
    expect(
      (
        await call('/admin/snapshot', 'GET', {
          host: 'wrong.test',
          cookie,
          'x-forwarded-host': 'pilot.example.test',
        })
      ).status,
    ).toBe(403);
    expect(
      (await call('/admin/credentials', 'POST', { ...json, origin: publicOrigin, cookie }, '{}'))
        .status,
    ).toBe(200);
    expect(issued).toBe(1);
    expect(
      (await call('/admin/logout', 'POST', { ...json, origin: publicOrigin, cookie }, '{}')).status,
    ).toBe(200);
    expect((await call('/admin/snapshot', 'GET', { cookie })).status).toBe(401);
  } finally {
    await new Promise<void>((r) => gateway.close(() => r()));
    await admin.close();
    await rm(dir, { recursive: true, force: true });
  }
});
test('public admin configuration rejects non-HTTPS origins, credentials, paths and query tokens', () => {
  expect(adminPublicOrigin(undefined)).toBeUndefined();
  expect(adminPublicOrigin('https://pilot.example.test')).toBe('https://pilot.example.test');
  for (const origin of [
    'http://public.test',
    'https://user:password@public.test',
    'https://public.test/path',
    'https://public.test?token=x',
    'https://public.test/#x',
    'https://public.test/',
  ])
    expect(() => adminPublicOrigin(origin)).toThrow();
});
