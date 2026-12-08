import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const projectPath =
  /^\/mcp\/projects\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;

export type BetaSmokeResult = {
  project_id: string;
  tool_count: number;
  result_count: number;
  response_bytes: number;
  freshness: string;
  connect_ms: number;
  tool_discovery_ms: number;
  context_read_ms: number;
  total_ms: number;
};

function elapsedMilliseconds(start: number, end: number): number {
  return Math.round((end - start) * 100) / 100;
}

export async function runBetaSmoke(
  endpoint: string,
  token: string,
  expectedProjectId?: string,
): Promise<BetaSmokeResult> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error('Invalid MCP endpoint');
  }
  const match = projectPath.exec(url.pathname);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    !match ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:'))
  )
    throw new Error('MCP endpoint must be an exact project URL over HTTPS (HTTP only on loopback)');
  const projectId = match[1]!.toLowerCase();
  if (expectedProjectId && expectedProjectId.toLowerCase() !== projectId)
    throw new Error('MCP endpoint does not match the expected project');
  if (!token || token.length > 8192 || /\s/u.test(token))
    throw new Error('A bounded bearer token is required');

  const client = new Client({ name: 'relory-beta-smoke', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
    },
    redirectPolicy: 'same-origin',
  });
  try {
    const started = performance.now();
    await client.connect(transport);
    const connected = performance.now();
    const tools = await client.listTools();
    const discovered = performance.now();
    if (!tools.tools.some((tool) => tool.name === 'get_context'))
      throw new Error('Read-scoped get_context tool is unavailable');
    const response = await client.callTool({
      name: 'get_context',
      arguments: { query: 'beta MCP connectivity check', max_bytes: 512 },
    });
    const read = performance.now();
    if (response.isError) throw new Error('Authenticated context read failed');
    const content = Array.isArray(response.content) ? response.content : [];
    const textBlock = content.find(
      (item: unknown): item is { type: 'text'; text: string } =>
        typeof item === 'object' &&
        item !== null &&
        'type' in item &&
        item.type === 'text' &&
        'text' in item &&
        typeof item.text === 'string',
    );
    if (!textBlock) throw new Error('MCP response was not readable');
    let result: Record<string, unknown>;
    try {
      result = JSON.parse(textBlock.text) as Record<string, unknown>;
    } catch {
      throw new Error('MCP response was not valid JSON');
    }
    if (
      result.status !== 'ok' ||
      result.project_id !== projectId ||
      result.resync_required === true ||
      !Array.isArray(result.context) ||
      typeof result.freshness !== 'string'
    )
      throw new Error('MCP returned an incomplete project-scoped context result');
    return {
      project_id: projectId,
      tool_count: tools.tools.length,
      result_count: result.context.length,
      response_bytes: Buffer.byteLength(textBlock.text, 'utf8'),
      freshness: result.freshness,
      connect_ms: elapsedMilliseconds(started, connected),
      tool_discovery_ms: elapsedMilliseconds(connected, discovered),
      context_read_ms: elapsedMilliseconds(discovered, read),
      total_ms: elapsedMilliseconds(started, read),
    };
  } finally {
    await client.close();
  }
}

async function main(): Promise<void> {
  const endpoint = process.env.CONTEXT_MCP_URL;
  const token = process.env.CONTEXT_SESSION_TOKEN;
  const expectedProjectId = process.env.CONTEXT_EXPECTED_PROJECT_ID;
  if (!endpoint || !token)
    throw new Error('Set CONTEXT_MCP_URL and CONTEXT_SESSION_TOKEN in the environment');
  const result = await runBetaSmoke(endpoint, token, expectedProjectId);
  process.stdout.write(`Beta MCP smoke passed: ${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(() => {
    process.stderr.write(
      'Beta MCP smoke failed. Verify the HTTPS endpoint, token scope, project ID, and service readiness; no token or retrieved context was printed.\n',
    );
    process.exitCode = 1;
  });
}
