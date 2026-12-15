import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { afterEach, expect, test } from 'vitest';
import { checkManagedUpdate, refreshRuntime } from '../scripts/managed-update.js';
import { loadManagedBundle } from '../scripts/managed-runtime-loader.js';

const exec = promisify(execFile);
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

test('compiled pinned loader executes the verified module as the entrypoint and rejects tampering', async () => {
  const base = await folder();
  const directory = join(base, hash('https://example.invalid').slice(0, 24));
  await mkdir(directory, { mode: 0o700 });
  const fixture = `import { pathToFileURL } from 'node:url';
if (pathToFileURL(process.argv[1]).href === import.meta.url) process.stdout.write('verified entrypoint\\n');`;
  const expected = hash(fixture);
  const loader = join(directory, 'runtime.mjs');
  const shim = join(directory, 'fetch.mjs');
  const artifact = join(directory, 'artifact.mjs');
  await writeFile(artifact, fixture, { mode: 0o600 });
  await writeFile(
    shim,
    `import {readFile} from 'node:fs/promises';
globalThis.fetch = async () => new Response(await readFile(${JSON.stringify(artifact)}));`,
  );
  await build({
    entryPoints: [resolve('scripts/managed-runtime-loader.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: loader,
    define: { __RELORY_RUNTIME_SHA256__: JSON.stringify(expected) },
  });
  const run = () =>
    exec(
      process.execPath,
      ['--import', shim, loader, 'prompt', 'https://example.invalid', 'codex'],
      { cwd: directory, timeout: 10000 },
    );
  expect((await run()).stdout).toBe('verified entrypoint\n');
  await rm(join(directory, 'runtime-' + expected + '.mjs'));
  await writeFile(artifact, "process.stdout.write('unverified')");
  expect((await run()).stdout).toBe('{}\n');
});

test('a missed daily update is recovered only inside the matching installation and successful checks are throttled', async () => {
  expect(homedir()).toBe(process.env.RELORY_TEST_PRIVATE_HOME);
  const origin = 'https://update-fixture.example.test';
  const root = join(homedir(), '.relory', 'managed', hash(origin).slice(0, 24));
  await mkdir(root, { recursive: true, mode: 0o700 });
  folders.push(root);
  const runtime = join(root, 'runtime.mjs');
  const entry = join(root, 'runtime-' + hash('fixture') + '.mjs');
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
  await checkManagedUpdate(runtime, origin, refresh);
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
