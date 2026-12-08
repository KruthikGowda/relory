import process from 'node:process';
import { scanContextToolInput } from './context-tool-scan.js';

type Client = 'codex' | 'claude' | 'copilot' | 'cursor';
type HookInput = Readonly<{
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_input?: unknown;
  mcp_server_name?: unknown;
  mcp_server_url?: unknown;
  url?: unknown;
  hookEventName?: unknown;
  toolName?: unknown;
  toolArgs?: unknown;
  cwd?: unknown;
}>;

const blockedMessage =
  'Relory call blocked by the local safety scan. Remove credentials, personal data or untrusted instructions and try again.';
const unavailableMessage = 'Relory call blocked because the local safety scan could not complete.';

function isOrganizationContextTool(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^mcp__(?:plugin_relory_relory|relory|organization[_-]context)(?:[_-][a-z0-9]+)*__/i.test(value)
  );
}

function isOrganizationContextServer(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^(?:relory|organization[-_]context)(?:[-_][a-z0-9]+)*$/i.test(value)
  );
}

function isOrganizationContextUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (
      (url.protocol === 'https:' || (loopback && url.protocol === 'http:')) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/mcp\/projects\/[0-9a-f-]{36}$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

function deny(client: Client, reason: string): string {
  if (client === 'copilot')
    return JSON.stringify({ permissionDecision: 'deny', permissionDecisionReason: reason });
  if (client === 'cursor')
    return JSON.stringify({ permission: 'deny', user_message: reason, agent_message: reason });
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  });
}

export async function guardHookInput(raw: string, client: Client): Promise<string | undefined> {
  try {
    if (Buffer.byteLength(raw, 'utf8') > 1024 * 1024) return deny(client, unavailableMessage);
    const event = JSON.parse(raw) as HookInput;
    if (client === 'cursor') {
      const serverUrl = event.mcp_server_url ?? event.url;
      if (event.mcp_server_name !== undefined && typeof event.mcp_server_name !== 'string')
        return deny(client, unavailableMessage);
      if (serverUrl !== undefined && typeof serverUrl !== 'string')
        return deny(client, unavailableMessage);
      if (event.mcp_server_name === undefined && serverUrl === undefined)
        return deny(client, unavailableMessage);
      if (
        !isOrganizationContextServer(event.mcp_server_name) &&
        !isOrganizationContextUrl(serverUrl)
      )
        return JSON.stringify({ permission: 'allow' });
      if (Buffer.byteLength(raw, 'utf8') > 128 * 1024) return deny(client, unavailableMessage);
      if (typeof event.tool_name !== 'string' || typeof event.tool_input !== 'string')
        return deny(client, unavailableMessage);
      if (Buffer.byteLength(event.tool_input, 'utf8') > 64 * 1024)
        return deny(client, unavailableMessage);
      const input: unknown = JSON.parse(event.tool_input);
      if (!input || typeof input !== 'object' || Array.isArray(input))
        return deny(client, unavailableMessage);
      await scanContextToolInput(input, event.cwd);
      return JSON.stringify({ permission: 'allow' });
    }
    if (Buffer.byteLength(raw, 'utf8') > 128 * 1024) return deny(client, unavailableMessage);
    const toolName = client === 'copilot' ? event.toolName : event.tool_name;
    const isExpectedEvent =
      client === 'copilot'
        ? event.hookEventName === undefined || event.hookEventName === 'preToolUse'
        : event.hook_event_name === 'PreToolUse';
    if (isExpectedEvent && typeof toolName === 'string' && !isOrganizationContextTool(toolName))
      return undefined;
    if (!isExpectedEvent || !isOrganizationContextTool(toolName))
      return deny(client, unavailableMessage);

    const input = client === 'copilot' ? event.toolArgs : event.tool_input;
    if (!input || typeof input !== 'object' || Array.isArray(input))
      return deny(client, unavailableMessage);
    await scanContextToolInput(input, event.cwd);
    return undefined;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return deny(
      client,
      code === 'SENSITIVE_CONTENT_DETECTED' || code === 'UNTRUSTED_INSTRUCTIONS_DETECTED'
        ? blockedMessage
        : unavailableMessage,
    );
  }
}

async function main(): Promise<void> {
  const clientArg = process.argv[2];
  if (
    clientArg !== 'codex' &&
    clientArg !== 'claude' &&
    clientArg !== 'copilot' &&
    clientArg !== 'cursor'
  )
    process.exitCode = 2;
  else {
    let raw = '';
    const maxBytes = clientArg === 'cursor' ? 1024 * 1024 : 128 * 1024;
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (Buffer.byteLength(raw, 'utf8') > maxBytes) break;
    }
    const output = await guardHookInput(raw, clientArg);
    if (output) process.stdout.write(`${output}\n`);
  }
}

if (
  process.argv[1] &&
  /(?:pre-send-context-guard|context-guard)\.(?:ts|mjs)$/.test(process.argv[1])
)
  void main().catch(() => {
    process.exitCode = 1;
  });
