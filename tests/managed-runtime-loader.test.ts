import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'esbuild';
import { afterEach, expect, test, vi } from 'vitest';
import { checkManagedUpdate, refreshRuntime } from '../scripts/managed-update.js';
import { loadManagedBundle, loadWorkspaceTools } from '../scripts/managed-runtime-loader.js';

const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const folders: string[] = [];
async function folder() {
  const path = await mkdtemp(join(tmpdir(), 'relory-loader-test-'));
  folders.push(path);
  return path;
}
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

test('fetches only the fixed origin artifact and verifies the private cache on every use', async () => {
  const directory = await folder();
  const bytes = Buffer.from('export const fixture = true;');
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFile = (async (url: URL | RequestInfo, init?: RequestInit) => {
    calls.push({ url: String(url), ...(init ? { init } : {}) });
    return new Response(bytes);
  }) as typeof fetch;
  const target = await loadManagedBundle(
    'https://example.invalid',
    directory,
    hash(bytes),
    fetchFile,
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]?.url).toBe('https://example.invalid/relory-runtime-bundle.mjs');
  expect(calls[0]?.init).toMatchObject({ redirect: 'error', credentials: 'omit' });
  expect(await readFile(target)).toEqual(bytes);
  await loadManagedBundle('https://example.invalid', directory, hash(bytes), fetchFile);
  expect(calls).toHaveLength(1);
  await writeFile(target, 'tampered');
  await expect(
    loadManagedBundle(
      'https://example.invalid',
      directory,
      hash(bytes),
      (async () => new Response('tampered download')) as typeof fetch,
    ),
  ).rejects.toThrow('digest');
  await loadManagedBundle('https://example.invalid', directory, hash(bytes), fetchFile);
  expect(await readFile(target)).toEqual(bytes);
});

test('rejects untrusted origins, oversized downloads and unsafe cache directories', async () => {
  const directory = await folder();
  const expected = hash('fixture');
  const fetchFile = (async () => new Response(new Uint8Array(8 * 1024 * 1024 + 1))) as typeof fetch;
  for (const origin of [
    'http://example.invalid',
    'https://example.invalid/path',
    'https://user@example.invalid',
  ])
    await expect(loadManagedBundle(origin, directory, expected, fetchFile)).rejects.toThrow(
      'source',
    );
  await expect(
    loadManagedBundle('https://example.invalid', directory, expected, fetchFile),
  ).rejects.toThrow('limit');
  await chmod(directory, 0o755);
  await expect(
    loadManagedBundle('https://example.invalid', directory, expected, fetchFile),
  ).rejects.toThrow('Unsafe');
});

test('the compiled client can discover and send without downloading the parser, and never uses an unverified scanner', async () => {
  const origin = 'https://example.invalid';
  const directory = join(await folder(), hash(origin).slice(0, 24));
  await mkdir(directory, { mode: 0o700 });
  const fixture = 'export const assertSafe = async () => {};';
  const expected = hash(fixture);
  const loader = join(directory, 'runtime.mjs');
  await build({
    entryPoints: [resolve('scripts/team-runtime.ts')],
    bundle: true,
    minify: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: loader,
    define: { __RELORY_RUNTIME_SHA256__: JSON.stringify(expected) },
  });
  expect((await readFile(loader)).length).toBeLessThan(1024 * 1024);
  const client = await import(pathToFileURL(loader).href);
  const requests: string[] = [];
  let artifact = 'throw Error("tampered");';
  vi.stubGlobal('fetch', async (url: URL | string) => {
    const path = new URL(url).pathname;
    requests.push(path);
    if (path !== '/mcp') return new Response(artifact);
    return Response.json({ result: { tools: [{ name: 'send_to_teammate' }] } });
  });
  try {
    const invoke = (method: string, params: object) =>
      client.teamMcp({ jsonrpc: '2.0', id: 2, method, params }, origin, 'codex', async () => ({
        url: origin + '/mcp',
        token: 'fixture',
      }));
    expect((await invoke('tools/list', {})).result.tools).toHaveLength(1);
    await invoke('tools/call', { name: 'send_to_teammate', arguments: {} });
    expect(requests).toEqual(['/mcp', '/mcp']);
    const proposal = {
      name: 'propose_context',
      arguments: { project: '00000000-0000-4000-8000-000000000001' },
    };
    expect((await invoke('tools/call', proposal)).error).toBeDefined();
    expect(requests.slice(2)).toEqual(['/relory-runtime-bundle.mjs']);
    artifact = fixture;
    expect((await invoke('tools/call', proposal)).result).toBeDefined();
    expect(requests.slice(3)).toEqual(['/relory-runtime-bundle.mjs', '/mcp']);
    let attempts = 0;
    vi.stubGlobal('fetch', async () => {
      if (++attempts === 1) return new Response(null, { status: 503 });
      return Response.json({ result: { tools: [{ name: 'send_to_teammate' }] } });
    });
    expect((await invoke('tools/list', {})).result.tools).toHaveLength(1);
    expect(attempts).toBe(2);
    attempts = 0;
    await invoke('tools/call', { name: 'send_to_teammate', arguments: {} });
    expect(attempts).toBe(1);
    attempts = 0;
    vi.stubGlobal('fetch', async () => {
      attempts++;
      return new Response(null, { status: 401 });
    });
    expect((await invoke('tools/list', {})).result.tools).toHaveLength(0);
    expect(attempts).toBe(1);
    await expect(loadWorkspaceTools('https://other.invalid', directory, expected)).rejects.toThrow(
      'origin',
    );
  } finally {
    vi.unstubAllGlobals();
  }
});

test('a missed daily update is recovered only inside the matching installation and successful checks are throttled', async () => {
  expect(homedir()).toBe(process.env.RELORY_TEST_PRIVATE_HOME);
  const origin = 'https://update-fixture.example.test';
  const root = join(homedir(), '.relory', 'managed', hash(origin).slice(0, 24));
  await mkdir(root, { recursive: true, mode: 0o700 });
  folders.push(root);
  const runtime = join(root, 'runtime.mjs');
  const entry = runtime;
  await writeFile(runtime, 'previous', { mode: 0o600 });
  const calls: string[] = [];
  const next = Buffer.from('next version');
  const refresh = async (dir: string, server: string) =>
    refreshRuntime(dir, server, async (url, path) => {
      expect(url).toBe(origin);
      calls.push(path);
      return path.endsWith('.json') ? Buffer.from(JSON.stringify({ sha256: hash(next) })) : next;
    });
  await checkManagedUpdate(entry, 'https://other.example.test', refresh);
  await checkManagedUpdate(join(root, 'other.mjs'), origin, refresh);
  expect(calls).toEqual([]);
  await expect(
    checkManagedUpdate(entry, origin, async () => {
      throw Error('offline');
    }),
  ).rejects.toThrow('offline');
  expect(await readFile(runtime, 'utf8')).toBe('previous');
  await checkManagedUpdate(entry, origin, refresh);
  const marker = join(root, '.last-update-check');
  const justAhead = new Date(Date.now() + 500);
  await utimes(marker, justAhead, justAhead);
  await checkManagedUpdate(entry, origin, refresh);
  expect(calls).toEqual(['/relory-runtime.json', '/relory-runtime.mjs']);
  expect(await readFile(runtime)).toEqual(next);
  const stale = new Date(Date.now() - 3_601_000);
  await utimes(marker, stale, stale);
  await checkManagedUpdate(entry, origin, refresh);
  expect(calls).toEqual(['/relory-runtime.json', '/relory-runtime.mjs', '/relory-runtime.json']);
});
