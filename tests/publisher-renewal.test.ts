import { afterEach, expect, test, vi } from 'vitest';
import { newToken } from '../packages/security/src/index.js';
import { deriveCredentialSuccessor } from '../packages/domain/src/credential-renewal.js';
import { publisherConnection, publisherService } from '../scripts/renew-managed-connection.js';

const items = vi.hoisted(() => new Map<string, string>());
vi.mock('../scripts/native-connection.js', () => ({
  loadNativeConnection: async ([url]: string[], _: unknown, service: string) => {
    const token = items.get(service);
    if (!token) throw Error('Locked');
    return { url, token };
  },
  storeNativeConnection: async (
    item: { token: string },
    _: unknown,
    _command: unknown,
    service: string,
  ) => {
    items.set(service, item.token);
  },
}));
const endpoint = new URL('https://pilot.example.test/mcp');
afterEach(() => {
  items.clear();
  vi.unstubAllGlobals();
});

test('publisher and vault never take an agent credential, change the destination or renew on read', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  items.set('com.relory.managed.v1', newToken());
  await expect(publisherConnection(endpoint, true)).rejects.toThrow();
  const original = newToken();
  items.set(publisherService, original);
  for (const invalid of [
    'http://pilot.example.test/mcp',
    endpoint.href + '?q=1',
    endpoint.href + '/other',
  ]) {
    await expect(publisherConnection(new URL(invalid), true)).rejects.toThrow();
  }
  expect((await publisherConnection(endpoint, false)).token === original).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

test('publisher recovers a lost rotation reply from its own staged item without a second rotation', async () => {
  const original = newToken();
  const managed = newToken();
  items.set(publisherService, original);
  items.set('com.relory.managed.v1', managed);
  let rotations = 0;
  let active = original;
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    if (url !== endpoint.href || options.redirect !== 'error')
      throw Error('Unexpected destination');
    const { method, params } = JSON.parse(String(options.body));
    if (new Headers(options.headers).get('Authorization') !== 'Bearer ' + active)
      return new Response(null, { status: 401 });
    if (method === 'relory/renew_connection') {
      rotations++;
      active = deriveCredentialSuccessor(original, params.nonce);
      if (items.get(publisherService + '.renewal') !== active) throw Error('Missing stage');
      throw Error('Response lost');
    }
    if (method !== 'initialize') throw Error();
    return Response.json({ id: 1, result: { capabilities: {} } });
  });
  await expect(publisherConnection(endpoint, true)).rejects.toThrow('Response lost');
  expect(items.get(publisherService) === original).toBe(true);
  expect((await publisherConnection(endpoint, true)).token === active).toBe(true);
  expect(items.get('com.relory.managed.v1') === managed).toBe(true);
  expect(rotations).toBe(1);
});
