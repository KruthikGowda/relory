import { randomBytes } from 'node:crypto';
import { deriveCredentialSuccessor } from '../packages/domain/src/credential-renewal.js';
import { loadNativeConnection, storeNativeConnection } from './native-connection.js';

const managedService = 'com.relory.managed.v1';
export const publisherService = 'com.relory.project-memory.v1';

async function rpc(endpoint: string, token: string, method: string, params: object) {
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(8000),
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (response.status === 401) return undefined;
  if (!response.ok) throw new Error('Relory renewal unavailable');
  const reply = await response.json();
  if (reply.error?.code === -32601) return undefined;
  if (reply.error || reply.id !== 1) throw new Error('Relory renewal unavailable');
  return reply.result;
}

export async function renewManagedConnection(origin: string) {
  return renewConnection(origin, managedService);
}

// The publisher must never inherit the interactive agents' wider permissions.
// The read-only vault consumer can use the same dedicated item without rotating it.
export async function publisherConnection(endpoint: URL, renew: boolean) {
  if (endpoint.protocol !== 'https:' || endpoint.href !== new URL('/mcp', endpoint.origin).href)
    throw Error('Invalid publisher endpoint');
  if (renew) await renewConnection(endpoint.origin, publisherService);
  return loadNativeConnection([endpoint.href], undefined, publisherService);
}

async function renewConnection(
  origin: string,
  service: typeof managedService | typeof publisherService,
) {
  const pendingService = service + '.renewal';
  const endpoint = new URL('/mcp', origin).href;
  const approved = [endpoint];
  const current = await loadNativeConnection(approved, undefined, service).catch(() => undefined);
  if (!current) return;
  let pending = await loadNativeConnection(approved, undefined, pendingService).catch(
    () => undefined,
  );
  const pendingIsLive = async () =>
    pending &&
    pending.token !== current.token &&
    Boolean(
      await rpc(endpoint, pending.token, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'relory-managed-renewal', version: '1.0.0' },
      }),
    );
  // The successor is in Keychain before the atomic rotation. Recover after a
  // dropped response or interrupted launchd run by testing that same successor.
  if (!(await pendingIsLive())) {
    const nonce = randomBytes(32).toString('hex');
    pending = { url: endpoint, token: deriveCredentialSuccessor(current.token, nonce) };
    await storeNativeConnection(pending, approved, undefined, pendingService);
    const result = await rpc(endpoint, current.token, 'relory/renew_connection', { nonce });
    if (result?.state !== 'renewed') return;
    if (!(await pendingIsLive())) throw new Error('Replacement did not authenticate');
  }
  if (!pending) throw new Error('Staged replacement missing');
  const latest = await loadNativeConnection(approved, undefined, service);
  if (latest.token !== current.token) throw new Error('Managed connection changed during renewal');
  await storeNativeConnection(pending, approved, undefined, service);
  return 'renewed';
}
