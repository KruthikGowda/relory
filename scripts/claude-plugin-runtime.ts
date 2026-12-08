import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { runNativeMemory } from './native-memory.js';
import { nativeCapsuleBootstrap } from './native-lifecycle-settings.js';
import { scanContextToolInput } from './context-tool-scan.js';

const notReady =
  'Relory is not configured correctly. Open /plugin configure for Relory, select the approved MCP URL and enter your teammate token. Node 22+ must be available. Memory save is unconfirmed.';
const deny = JSON.stringify({
  hookSpecificOutput: {
    hookEventName: 'PreToolUse',
    permissionDecision: 'deny',
    permissionDecisionReason:
      'Relory local protection is unavailable. Check plugin configuration and runtime before retrying.',
  },
});
function pluginEndpoint(env: Record<string, string | undefined>, approved: readonly string[]) {
  // Native hosts can omit unchanged defaults from hook option environment variables.
  // A single release-pinned endpoint is safe to use as that default; never guess
  // between multiple destinations or accept a missing sensitive credential.
  const url = env.CLAUDE_PLUGIN_OPTION_MCP_URL ?? (approved.length === 1 ? approved[0] : undefined);
  if (!url || !approved.includes(url)) throw Error('Invalid plugin endpoint');
  const u = new URL(url);
  if (
    u.pathname !== '/mcp' ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !(
      u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname))
    )
  )
    throw Error('Invalid plugin endpoint');
  return url;
}
export function pluginConnection(
  env: Record<string, string | undefined>,
  approved: readonly string[],
) {
  const token = env.CLAUDE_PLUGIN_OPTION_API_TOKEN;
  if (!token || !/^ctx_[A-Za-z0-9_-]{43}$/.test(token)) throw Error('Invalid plugin options');
  return { url: pluginEndpoint(env, approved), token };
}
export async function runPluginHook(
  action: string,
  raw: string,
  env: Record<string, string | undefined>,
  approved: readonly string[],
): Promise<string | undefined> {
  try {
    if (Number(process.versions.node.split('.')[0]) < 22 || Buffer.byteLength(raw) > 1024 * 1024)
      throw Error();
    if (action === 'guard') {
      const event = JSON.parse(raw) as {
        hook_event_name?: unknown;
        tool_name?: unknown;
        tool_input?: unknown;
        cwd?: unknown;
      } | null;
      if (
        event?.hook_event_name === 'PreToolUse' &&
        typeof event.tool_name === 'string' &&
        /^mcp__plugin_relory_relory__(?:handoff_inbox|manage_handoff)$/.test(event.tool_name)
      ) {
        // Claude's MCP connection authenticates these tools. The outer hook
        // records provenance before this input check, with no second HTTP call.
        pluginEndpoint(env, approved);
        await scanContextToolInput(event.tool_input, event.cwd);
        return '{}';
      }
    }
    const connection = pluginConnection(env, approved);
    if (['guard', 'checkpoint', 'prompt'].includes(action))
      return JSON.stringify(await runNativeMemory(raw, 'claude', connection));
    if (action === 'session-start') {
      const input = JSON.parse(raw) as { hook_event_name?: unknown };
      if (input?.hook_event_name !== 'SessionStart') throw Error();
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: nativeCapsuleBootstrap,
        },
      });
    }
    throw Error();
  } catch {
    return action === 'guard' ? deny : JSON.stringify({ systemMessage: notReady });
  }
}
async function main() {
  const action = process.argv[2] ?? '';
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of process.stdin) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += b.length;
      if (size > 1024 * 1024) throw Error();
      chunks.push(b);
    }
    const approved = JSON.parse(
      await readFile(new URL('./approved-endpoints.json', import.meta.url), 'utf8'),
    ) as unknown;
    if (
      !Array.isArray(approved) ||
      approved.some((x) => typeof x !== 'string') ||
      approved.length > 16
    )
      throw Error();
    const result = await runPluginHook(
      action,
      Buffer.concat(chunks).toString('utf8'),
      process.env,
      approved,
    );
    if (result) process.stdout.write(result + '\n');
  } catch {
    process.stdout.write(
      (action === 'guard' ? deny : JSON.stringify({ systemMessage: notReady })) + '\n',
    );
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main();
