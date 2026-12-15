import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { handoffRoutingContext } from '../packages/domain/src/handoff-routing-context.js';
import { loadNativeConnection } from './native-connection.js';
import { managedMemoryHook } from './managed-memory.js';
import { normalizeManagedRepository, managedWorkspace } from './workspace-remote.js';
import {
  workspaceConsent,
  workspaceConsentIdentity,
  resetWorkspaceConsent,
} from './workspace-consent.js';
import { assertSafe } from '../packages/security/src/index.js';

type Message = {
  jsonrpc?: string;
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
};
const loadManaged = (endpoints: readonly string[]) =>
  loadNativeConnection(endpoints, undefined, 'com.relory.managed.v1');
const providers = ['claude', 'codex', 'gemini', 'pi', 'opencode'];
const managedGuidance =
  'Use propose_context for durable decisions, conventions and contracts in an explicitly selected authorized project. ' +
  'Submit only concise, screened facts you can share in that project. Keep reusable false, omit secrets, personal data, ' +
  'transcripts and unverified source material. Reuse the same idempotency_key on retry. ' +
  'Use ensure_workspace only with a credential-free canonical Git repository identifier. ' +
  'If no repository is available, continue handoffs without selecting another project.';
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
  'explore_context',
  'read_context',
  'get_changes',
  'propose_context',
  'ensure_workspace',
]);

export async function teamMcp(
  input: Message,
  origin: string,
  client: string,
  connect = loadManaged,
  workspaceCwd = process.cwd(),
) {
  if (input.jsonrpc !== '2.0' || input.id === undefined) return;
  const fail = (message: string) => ({
    jsonrpc: '2.0',
    id: input.id,
    error: { code: -32000, message },
  });
  if (!providers.includes(client)) return fail('Invalid Relory client.');
  if (input.method === 'tools/call' && !managedTools.has(String(input.params?.name)))
    return fail('This integration permits scoped context and structured handoffs.');
  if (!['initialize', 'ping', 'tools/list', 'tools/call'].includes(input.method ?? ''))
    return fail('Unsupported Relory operation.');
  try {
    if (input.method === 'tools/call' && input.params?.name === 'propose_context') {
      const args = input.params.arguments as Record<string, unknown> | undefined;
      if (
        !args ||
        typeof args.project !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          args.project,
        ) ||
        args.workspace !== undefined ||
        args.reusable === true
      )
        return fail('Select an authorized project and submit screened, project-only context.');
      await assertSafe(args);
    }
    if (input.method === 'tools/call' && input.params?.name === 'ensure_workspace') {
      const args = input.params.arguments as Record<string, unknown> | undefined;
      if (
        !args ||
        Object.keys(args).length !== 2 ||
        args.confirmed !== true ||
        typeof args.repository !== 'string' ||
        normalizeManagedRepository('https://' + args.repository) !== args.repository
      )
        return fail('Use a credential-free Git repository identifier.');
    }
    const endpoint = new URL('/mcp', origin).href;
    const connection = await connect([endpoint]);
    if (input.method === 'tools/call' && input.params?.name === 'ensure_workspace') {
      const args = input.params.arguments as { repository: string };
      const workspace = await managedWorkspace(workspaceCwd);
      const identity = workspaceConsentIdentity(endpoint, connection.token);
      if (
        !workspace ||
        workspace.repository !== args.repository ||
        !(await workspaceConsent(workspace.repository, identity))
      )
        return fail('Local workspace consent is required. Continue using the inbox.');
      input = {
        ...input,
        params: {
          ...input.params,
          arguments: { repository: workspace.repository, confirmed: true },
        },
      };
    }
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
      result.result.tools = result.result.tools
        .filter((tool: { name: string }) => managedTools.has(tool.name))
        .map((tool: { name: string; description?: string }) =>
          ['propose_context', 'ensure_workspace'].includes(tool.name)
            ? {
                ...tool,
                description: [tool.description, managedGuidance].filter(Boolean).join(' '),
              }
            : tool,
        );
    if (input.method === 'initialize' && result.result)
      result.result.instructions = [result.result.instructions, managedGuidance]
        .filter(Boolean)
        .join(' ');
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
          instructions: managedGuidance,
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

/** Capture and retry independently of the interactive inbox hook. Only bounded
 * session metadata is passed to the worker. No transcript or credential is sent.
 */
export function launchManagedMemory(
  mode: 'prompt' | 'stop',
  metadata: { cwd?: unknown; session_id?: unknown },
  origin: string,
  client: string,
  launch: typeof spawn = spawn,
) {
  if (
    typeof metadata.cwd !== 'string' ||
    metadata.cwd.length > 4096 ||
    typeof metadata.session_id !== 'string' ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(metadata.session_id) ||
    !process.argv[1]
  )
    return;
  try {
    const child = launch(
      process.execPath,
      [resolve(process.argv[1]), 'memory-worker', origin, client],
      {
        detached: true,
        stdio: ['pipe', 'ignore', 'ignore'],
      },
    );
    child.on('error', () => {});
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify({ mode, cwd: metadata.cwd, session_id: metadata.session_id }));
    child.unref();
  } catch {
    // Capture is advisory and must never delay or interrupt handoffs.
  }
}

async function main() {
  const [, , mode, origin, client] = process.argv;
  if (!origin || !client || !providers.includes(client)) return;
  if (mode === 'consent-reset') {
    const workspace = await managedWorkspace(process.cwd());
    if (!workspace) {
      process.stdout.write('No supported Git origin in this directory.\n');
      return;
    }
    const endpoint = new URL('/mcp', origin).href;
    const connection = await loadManaged([endpoint]);
    await resetWorkspaceConsent(
      workspace.repository,
      workspaceConsentIdentity(endpoint, connection.token),
    );
    process.stdout.write('Local workspace choice cleared. The next hook will ask again.\n');
    return;
  }
  if (mode === 'memory-worker') {
    // Bound the worker lifetime even if a local command or remote service stalls.
    const deadline = setTimeout(() => process.exit(0), 45000);
    deadline.unref();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if (bytes > 8192) return;
      chunks.push(chunk);
    }
    try {
      const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!['prompt', 'stop'].includes(input.mode)) return;
      const endpoint = new URL('/mcp', origin).href;
      const connection = await loadManaged([endpoint]);
      const identity = workspaceConsentIdentity(endpoint, connection.token);
      await managedMemoryHook(
        input.mode,
        { cwd: input.cwd, session_id: input.session_id },
        identity,
        async (name, args) =>
          teamMcp(
            { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
            origin,
            client,
            async () => connection,
            typeof input.cwd === 'string' ? input.cwd : '',
          ),
      );
    } catch {
      // Capture is advisory and will be retried on a later hook.
    } finally {
      clearTimeout(deadline);
    }
    return;
  }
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
    // Host input is transient. Only session metadata is used for local capture.
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      if ((mode === 'prompt' || mode === 'stop') && bytes <= 1024 * 1024) chunks.push(chunk);
    }
    let session: string | undefined;
    let metadata: { cwd?: unknown; session_id?: unknown } = {};
    if (bytes <= 1024 * 1024 && chunks.length) {
      try {
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        metadata = { cwd: input?.cwd, session_id: input?.session_id };
        const id: unknown = metadata.session_id;
        if (typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id)) session = id;
      } catch {
        // A host without session metadata still receives general notices.
      }
    }
    if (mode === 'prompt' || mode === 'stop') launchManagedMemory(mode, metadata, origin, client);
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
