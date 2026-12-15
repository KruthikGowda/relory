import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { handoffRoutingContext } from '../packages/domain/src/handoff-routing-context.js';
import { loadNativeConnection } from './native-connection.js';

type Message = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
};
const loadManaged = (endpoints: readonly string[]) =>
  loadNativeConnection(endpoints, undefined, 'com.relory.managed.v1');
const providers = ['claude', 'codex', 'gemini', 'pi', 'opencode'];
const managedTools = new Set([
  'list_projects',
  'handoff_inbox',
  'manage_handoff',
  'handoff_focus',
  'send_to_teammate',
  'handoff_progress',
  'ticket_threads',
  'get_context',
  'search_context',
]);

export async function teamMcp(
  input: Message,
  origin: string,
  client: string,
  connect = loadManaged,
) {
  if (input.jsonrpc !== '2.0' || input.id === undefined) return;
  const fail = (message: string) => ({
    jsonrpc: '2.0',
    id: input.id,
    error: { code: -32000, message },
  });
  if (!providers.includes(client)) return fail('Invalid Relory client.');
  if (input.method === 'tools/call' && !managedTools.has(String(input.params?.name)))
    return fail('This integration permits project reads and structured handoffs.');
  if (!['initialize', 'ping', 'tools/list', 'tools/call'].includes(input.method ?? ''))
    return fail('Unsupported Relory operation.');
  try {
    const endpoint = new URL('/mcp', origin).href;
    const connection = await connect([endpoint]);
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(1800),
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${connection.token}`,
        'X-Relory-Harness': client,
      },
      body: JSON.stringify(input),
    });
    if (!response.ok || !response.body) throw Error();
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 256_000) throw Error();
      chunks.push(chunk);
    }
    const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (input.method === 'tools/list' && Array.isArray(result.result?.tools))
      result.result.tools = result.result.tools.filter((tool: { name: string }) =>
        managedTools.has(tool.name),
      );
    return result;
  } catch {
    if (input.method === 'initialize')
      return {
        jsonrpc: '2.0',
        id: input.id,
        result: {
          protocolVersion: input.params?.protocolVersion ?? '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'relory', version: '1.0.0' },
        },
      };
    if (input.method === 'tools/list')
      return { jsonrpc: '2.0', id: input.id, result: { tools: [] } };
    return fail('Relory is unavailable. Continue without shared context.');
  }
}

export async function teamPrompt(endpoint: string, client: string, connect = loadManaged) {
  return (await teamPromptResult(endpoint, client, connect)).notice ?? '';
}

export async function teamPromptResult(
  endpoint: string,
  client: string,
  connect = loadManaged,
  session?: string,
) {
  const response = await teamMcp(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'handoff_inbox',
        arguments: {
          view: 'pending',
          ...(session ? { host_session: { harness: client, id: session } } : {}),
        },
      },
    },
    endpoint,
    client,
    connect,
  );
  const content = response?.result?.content?.[0]?.text;
  if (typeof content !== 'string') return {};
  try {
    const json = JSON.parse(content);
    const routing = handoffRoutingContext(json.session_ref, json.pending === true);
    if (json.pending !== true) return { routing };
    const notice: unknown = json.notice;
    return {
      routing,
      notice:
        typeof notice === 'string' &&
        notice.trim().length > 0 &&
        Buffer.byteLength(notice) <= 512 &&
        !/[\p{Cc}\p{Cf}]/u.test(notice)
          ? notice
          : 'You have a Relory handoff. Use the Relory inbox tool to read it.',
    };
  } catch {
    return {};
  }
}

async function main() {
  const [, , mode, origin, client] = process.argv;
  if (!origin || !client || !providers.includes(client)) return;
  if (mode === 'mcp') {
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of lines) {
      if (Buffer.byteLength(line) > 128_000) continue;
      try {
        const response = await teamMcp(JSON.parse(line), origin, client);
        if (response) process.stdout.write(JSON.stringify(response) + '\n');
      } catch {
        // Malformed transport messages are ignored without logging request data.
      }
    }
  } else {
    // Treat host input as transient. Forward only an opaque-format session ID.
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (mode === 'prompt' && bytes <= 128000) chunks.push(chunk);
    }
    let session: string | undefined;
    if (bytes <= 128000 && chunks.length) {
      try {
        const id: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))?.session_id;
        if (typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id)) session = id;
      } catch {
        // A host without session metadata still receives general notices.
      }
    }
    const { notice, routing } =
      mode === 'prompt' ? await teamPromptResult(origin, client, loadManaged, session) : {};
    const context = client === 'gemini' ? [notice, routing].filter(Boolean).join('\n') : routing;
    const result = {
      ...(context
        ? {
            hookSpecificOutput: {
              hookEventName: client === 'gemini' ? 'BeforeAgent' : 'UserPromptSubmit',
              additionalContext: context,
            },
          }
        : {}),
      ...(notice && client !== 'gemini' ? { systemMessage: notice } : {}),
    };
    process.stdout.write(JSON.stringify(result) + '\n');
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  void main().catch(() => process.stdout.write('{}\n'));
