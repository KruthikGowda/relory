import { test, expect } from 'vitest';
import { createNativeSetup, verifyNativeCredential } from '../scripts/native-setup.js';
import {
  validateNativeConnection,
  storeNativeConnection,
  loadNativeConnection,
} from '../scripts/native-connection.js';
import { nativePackageAsset } from '../apps/gateway/src/native-package-path.js';
import {
  buildNativePackageRelease,
  nativeReleaseFiles,
} from '../scripts/native-package-release.js';
import { mkdtemp, rm, readFile, readdir, cp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { validNativeCall } from '../apps/api/src/native-tools.js';
const exec = promisify(execFile);
const url = 'https://pilot.example.test/mcp',
  token = 'ctx_' + 'a'.repeat(43);
test('new unclassified operations cannot silently become read-only tools', () => {
  const operations = ['read_context', 'delete_context'];
  for (const name of ['context', 'context_action'] as const)
    expect(validNativeCall(name, { operation: 'delete_context', input: {} }, operations)).toBe(
      false,
    );
  expect(validNativeCall('context', { operation: 'read_context', input: {} }, operations)).toBe(
    true,
  );
});

test('native setup pins destination, rejects malformed credentials and has no plaintext fallback', async () => {
  for (const destination of [
    'http://pilot.example.test/mcp',
    url + '?q=1',
    url + '#x',
    'https://evil.test/mcp',
  ])
    expect(() => validateNativeConnection({ url: destination, token }, [url])).toThrow();
  for (const value of ['', token + '\n', token + ' extra'])
    expect(() => validateNativeConnection({ url, token: value }, [url])).toThrow();
  const calls: { args: string[]; input?: string }[] = [];
  let saved = '';
  const command = async (args: string[], input?: string) => {
    calls.push({ args, ...(input ? { input } : {}) });
    if (args[0] === '-i') {
      saved = token;
      return '';
    }
    return saved;
  };
  await storeNativeConnection({ url, token }, [url], command);
  expect((await loadNativeConnection([url], command)).token).toBe(token);
  expect(calls.every((c) => !c.args.join(' ').includes(token))).toBe(true);
  expect(calls[0]?.args).toEqual(['-i']);
  expect(calls[0]?.input).toContain(token);
  await expect(storeNativeConnection({ url, token }, [url], async () => '')).rejects.toThrow();
});

test('one-shot native setup rejects cross-site, wrong capability, unapproved endpoint and retries without storing', async () => {
  let stored = 0,
    verified = 0;
  const setup = await createNativeSetup([url], {
    verify: async () => {
      verified++;
    },
    store: async () => {
      stored++;
    },
  });
  const post = (headers: Record<string, string>, body: unknown = { url, token }) =>
    fetch(setup.origin + '/configure', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: setup.origin, ...headers },
      body: JSON.stringify(body),
    });
  try {
    const page = await fetch(setup.origin);
    const html = await page.text();
    expect(html).not.toContain(token);
    expect(html).not.toContain(setup.capability);
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(
      (await post({ 'X-Relory-Setup': setup.capability, Origin: 'https://evil.test' })).status,
    ).toBe(403);
    expect((await post({ 'X-Relory-Setup': 'é'.repeat(43) })).status).toBe(403);
    expect((await post({ 'X-Relory-Setup': 'b'.repeat(43) })).status).toBe(403);
    expect(
      (await post({ 'X-Relory-Setup': setup.capability }, { url: 'https://evil.test/mcp', token }))
        .status,
    ).toBe(400);
    expect(stored).toBe(0);
    expect(verified).toBe(0);
    expect((await post({ 'X-Relory-Setup': setup.capability })).status).toBe(200);
    expect(stored).toBe(1);
    expect(verified).toBe(1);
    await expect(fetch(setup.origin)).rejects.toThrow();
  } finally {
    setup.server.close();
    setup.server.closeAllConnections();
  }
});

test('credential verification rejects redirects and authentication failures without any context request', async () => {
  const { createServer } = await import('node:http');
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    res.writeHead(302, { Location: 'https://evil.test/mcp' });
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw Error();
  try {
    await expect(
      verifyNativeCredential({ url: `http://127.0.0.1:${address.port}/mcp`, token }),
    ).rejects.toThrow();
    expect(requests).toEqual(['/mcp']);
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

test('public Git route admits only immutable code objects, rejects secret metadata, traversal and mutations', () => {
  const base = '/plugins/relory-native-0.1.0.git/';
  for (const path of [
    'HEAD',
    'info/refs',
    'info/refs?service=git-upload-pack',
    'objects/info/packs',
    'objects/aa/' + 'b'.repeat(38),
    'objects/pack/pack-' + 'a'.repeat(40) + '.pack',
  ])
    expect(nativePackageAsset(base + path)).toBe(true);
  for (const path of [
    'config',
    'hooks/pre-upload',
    'objects/info/alternates',
    'objects/info/http-alternates',
    '../login-token',
    '%2e%2e/config',
    'HEAD?x=1',
    'info/refs?service=git-receive-pack',
    'info/refs?service=git-upload-pack&x=1',
    'HEAD/extra',
    'objects/aa/' + 'b'.repeat(38) + '?x=1',
  ])
    expect(nativePackageAsset(base + path)).toBe(false);
});

test('native Git release includes only reviewed files, preserves no host history and cannot replace an existing version', async () => {
  const root = await mkdtemp(join(tmpdir(), 'relory-native-test-'));
  try {
    const release = await buildNativePackageRelease('integrations/native', join(root, 'out'));
    expect(Object.keys(release.files)).toEqual([...nativeReleaseFiles]);
    const names = (
      await exec('git', ['--git-dir', release.path, 'ls-tree', '-r', '--name-only', 'HEAD'])
    ).stdout
      .trim()
      .split('\n');
    expect(names.sort()).toEqual([...nativeReleaseFiles].sort());
    expect(
      (await exec('git', ['--git-dir', release.path, 'rev-list', '--count', 'HEAD'])).stdout.trim(),
    ).toBe('1');
    expect(await readFile(join(release.path, 'config'), 'utf8')).not.toContain('/Users/');
    expect(await readdir(release.path)).not.toContain('.env');
    await expect(
      buildNativePackageRelease('integrations/native', join(root, 'out')),
    ).rejects.toThrow();
    const source = join(root, 'source');
    await cp('integrations/native', source, { recursive: true });
    const target = join(source, 'plugins/relory/scripts/connection.mjs');
    await rm(target);
    await symlink(
      join(process.cwd(), 'integrations/native/plugins/relory/scripts/connection.mjs'),
      target,
    );
    await expect(buildNativePackageRelease(source, join(root, 'other'))).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
