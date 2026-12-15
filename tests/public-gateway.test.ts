import { test, expect } from 'vitest';
import { createServer, request as httpRequest } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { buildPublicGateway } from '../apps/gateway/src/index.js';
test('public ingress forwards only MCP/Stop and never admin, database, spoofed origins or forwarded identities', async () => {
  const seen: { url: string; headers: Record<string, unknown> }[] = [];
  const backend = createServer((req, res) => {
    seen.push({ url: req.url ?? '', headers: req.headers });
    res.writeHead(req.headers.authorization ? 200 : 401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const a = backend.address();
  if (!a || typeof a === 'string') throw Error();
  const gateway = buildPublicGateway(
    'https://pilot.example.test/mcp',
    `http://127.0.0.1:${a.port}`,
  );
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  const b = gateway.address();
  if (!b || typeof b === 'string') throw Error();
  const url = `http://127.0.0.1:${b.port}`;
  try {
    const call = (path: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number }>((resolve, reject) => {
        const req = httpRequest(
          url + path,
          {
            method: 'POST',
            headers: { host: 'pilot.example.test', 'content-type': 'application/json', ...headers },
          },
          (res) => {
            res.resume();
            res.once('end', () => resolve({ status: res.statusCode ?? 0 }));
          },
        );
        req.once('error', reject);
        req.end('{}');
      });
    for (const path of [
      '/admin',
      '/admin/credentials',
      '/v1/projects/anything',
      '/v1/ticket_threads?thread_id=unknown',
      '/v1/ticket_thread_update/extra',
      '/mcp?token=not-allowed',
      '/.env',
    ])
      expect((await call(path)).status).toBe(404);
    expect((await call('/mcp', { host: 'wrong.test' })).status).toBe(403);
    expect((await call('/mcp', { origin: 'https://wrong.test' })).status).toBe(403);
    expect((await call('/mcp')).status).toBe(401);
    for (const path of ['/v1/ticket_threads', '/v1/ticket_thread_update']) {
      expect((await call(path)).status).toBe(401);
      expect((await call(path, { authorization: 'Bearer fixture' })).status).toBe(200);
      expect(seen.at(-1)?.url).toBe(path);
    }
    expect(
      (
        await call('/mcp', {
          authorization: 'Bearer fixture',
          origin: 'https://pilot.example.test',
          'x-forwarded-for': '203.0.113.4',
          cookie: 'private-cookie',
        })
      ).status,
    ).toBe(200);
    expect(seen.at(-1)?.headers).not.toHaveProperty('x-forwarded-for');
    expect(seen.at(-1)?.headers).not.toHaveProperty('cookie');
    expect(seen.at(-1)?.headers).not.toHaveProperty('origin');
    expect(seen.at(-1)?.headers.host).toBe(`127.0.0.1:${a.port}`);
    await call('/mcp', { authorization: 'Bearer fixture', 'x-relory-checkpoint': '1' });
    expect(seen.at(-1)?.headers['x-relory-checkpoint']).toBe('1');
    await call('/mcp', { authorization: 'Bearer fixture', 'x-relory-checkpoint': '2' });
    expect(seen.at(-1)?.headers['x-relory-checkpoint']).toBe('2');
    await call('/mcp', { authorization: 'Bearer fixture', 'x-relory-checkpoint': '3' });
    expect(seen.at(-1)?.headers['x-relory-checkpoint']).toBe('3');
    await call('/mcp', { authorization: 'Bearer fixture', 'x-relory-checkpoint': 'unexpected' });
    expect(seen.at(-1)?.headers).not.toHaveProperty('x-relory-checkpoint');
    await call('/v1/context_hook', {
      authorization: 'Bearer fixture',
      'x-relory-ticket-brief': '1',
    });
    expect(seen.at(-1)?.headers['x-relory-ticket-brief']).toBe('1');
    await call('/v1/context_hook', {
      authorization: 'Bearer fixture',
      'x-relory-ticket-brief': '2',
    });
    expect(seen.at(-1)?.headers).not.toHaveProperty('x-relory-ticket-brief');
    await call('/v1/ticket_threads', {
      authorization: 'Bearer fixture',
      'x-relory-ticket-brief': '1',
    });
    expect(seen.at(-1)?.headers).not.toHaveProperty('x-relory-ticket-brief');
  } finally {
    await new Promise<void>((r) => gateway.close(() => r()));
    await new Promise<void>((r) => backend.close(() => r()));
  }
});

test('dashboard workspace reviews and record routes are method-scoped and runtime bundle is public', async () => {
  const seen: { path: string; method: string; headers: Record<string, unknown> }[] = [];
  const backend = createServer((req, res) => {
    const path = req.url ?? '';
    seen.push({ path, method: req.method ?? '', headers: req.headers });
    const publicAsset = path === '/relory-runtime-bundle.mjs';
    res.writeHead(publicAsset || req.headers.cookie ? 200 : 401, {
      'content-type': 'application/json',
    });
    res.end('{}');
  });
  await new Promise<void>((r) => backend.listen(0, '127.0.0.1', r));
  const a = backend.address();
  if (!a || typeof a === 'string') throw Error();
  const origin = `http://127.0.0.1:${a.port}`;
  const gateway = buildPublicGateway('https://pilot.example.test/mcp', origin, origin);
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  const b = gateway.address();
  if (!b || typeof b === 'string') throw Error();
  const call = (path: string, method: string, headers: Record<string, string> = {}) =>
    new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        `http://127.0.0.1:${b.port}${path}`,
        {
          method,
          headers: { host: 'pilot.example.test', ...headers },
        },
        (res) => {
          res.resume();
          res.once('end', () => resolve(res.statusCode ?? 0));
        },
      );
      req.once('error', reject);
      req.end(method === 'POST' ? '{}' : undefined);
    });
  const cookie = '__Host-relory_admin=' + 'a'.repeat(43);
  const browser = { origin: 'https://pilot.example.test', cookie };
  try {
    expect(await call('/relory-runtime-bundle.mjs', 'GET')).toBe(200);
    expect(seen.at(-1)?.path).toBe('/relory-runtime-bundle.mjs');
    expect(await call('/relory-runtime-bundle.mjs', 'HEAD')).toBe(200);
    const download = (path: string, encoding: string) =>
      new Promise<{ encoding?: string | undefined; body: Buffer }>((done, reject) => {
        httpRequest(
          originForGateway + path,
          { headers: { host: 'pilot.example.test', 'accept-encoding': encoding, cookie } },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () =>
              done({ encoding: res.headers['content-encoding'], body: Buffer.concat(chunks) }),
            );
            res.on('error', reject);
          },
        )
          .on('error', reject)
          .end();
      });
    const originForGateway = 'http://127.0.0.1:' + b.port;
    for (const path of ['/relory-runtime-bundle.mjs', '/relory-runtime.mjs']) {
      const compressed = await download(path, 'gzip, deflate');
      expect(compressed.encoding).toBe('gzip');
      expect(gunzipSync(compressed.body).toString()).toBe('{}');
      expect((await download(path, 'gzip;q=0')).encoding).toBeUndefined();
    }
    expect((await download('/admin/snapshot', 'gzip')).encoding).toBeUndefined();
    expect(await call('/relory-runtime-bundle.mjs', 'POST', browser)).toBe(404);
    expect(await call('/admin/workspace-reviews', 'GET')).toBe(401);
    expect(await call('/admin/workspace-reviews', 'GET', { cookie })).toBe(200);
    expect(await call('/admin/handoff-access', 'GET')).toBe(401);
    expect(await call('/admin/handoff-access', 'GET', { cookie })).toBe(200);
    expect(await call('/admin/handoff-access/extra', 'GET', browser)).toBe(404);
    for (const path of ['/admin/workspace-reviews', '/admin/record', '/admin/handoff-access']) {
      expect(await call(path, 'POST', { cookie })).toBe(403);
      expect(await call(path, 'POST', { ...browser, origin: 'https://wrong.test' })).toBe(403);
      expect(await call(path, 'POST', browser)).toBe(200);
      expect(seen.at(-1)).toMatchObject({
        path,
        method: 'POST',
        headers: { cookie, origin: browser.origin },
      });
    }
    expect(await call('/admin/record', 'GET', browser)).toBe(404);
    expect(await call('/admin/workspace-reviews/extra', 'GET', browser)).toBe(404);
    expect(await call('/relory-runtime-bundle.mjs/extra', 'GET')).toBe(404);
  } finally {
    await new Promise<void>((r) => gateway.close(() => r()));
    await new Promise<void>((r) => backend.close(() => r()));
  }
});
