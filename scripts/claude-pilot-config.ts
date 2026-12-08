import { withNativeLifecycle } from './native-lifecycle-settings.js';
import { dirname, join } from 'node:path';
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
/** Configuration contains private file references, never bearer values. */
export function claudePilotConfig(
  settings: unknown,
  nodePath: string,
  headerHelper: string,
  guardPath: string,
  credentialPath: string,
  url: string,
) {
  const endpoint = new URL(url);
  if (
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    (endpoint.pathname !== '/mcp' &&
      !/^\/mcp\/projects\/[0-9a-f-]{36}$/i.test(endpoint.pathname)) ||
    (endpoint.protocol !== 'https:' &&
      !(
        endpoint.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
      ))
  )
    throw new Error('Invalid MCP endpoint');
  return {
    server: {
      type: 'http',
      url,
      headersHelper:
        'env RELORY_NATIVE_CHECKPOINT=4 ' +
        [nodePath, headerHelper, credentialPath].map(quote).join(' '),
    },
    settings: withNativeLifecycle(
      settings,
      'claude',
      'relory',
      {
        nodePath,
        scriptPath: join(dirname(guardPath), 'native-memory.mjs'),
        credentialPath,
      },
      endpoint.pathname === '/mcp',
    ),
  };
}
