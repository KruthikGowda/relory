import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { homedir, userInfo } from 'node:os';
import { runNativeMemory } from './native-memory.js';
import { nativeCapsuleBootstrap } from './native-lifecycle-settings.js';
import { scanContextToolInput } from './context-tool-scan.js';
import { keychainCommand, validateNativeConnection } from './native-connection.js';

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
export async function readClaudePluginConnection(
  url: string,
  env: Record<string, string | undefined>,
  command = (args: string[], input?: string, maxOutput?: number) =>
    keychainCommand(args, input, maxOutput, 1500),
) {
  // The fixed macOS service belongs to Claude's default profile. A custom
  // profile must supply its own plugin options through the native hook.
  if (env.CLAUDE_CONFIG_DIR && resolve(env.CLAUDE_CONFIG_DIR) !== resolve(homedir(), '.claude'))
    throw Error('Claude plugin options unavailable for this profile');
  const credentials = JSON.parse(
    await command(
      ['find-generic-password', '-s', 'Claude Code-credentials', '-a', userInfo().username, '-w'],
      undefined,
      1024 * 1024,
    ),
  );
  // Do not use Claude's login or other plugins' credentials. Do not cache
  // a copy of this token, so rotation in Claude applies on the next hook.
  return validateNativeConnection(
    { url, token: credentials?.pluginSecrets?.['relory@relory-team']?.api_token },
    [url],
  );
}
export async function runPluginHook(
  action: string,
  raw: string,
  env: Record<string, string | undefined>,
  approved: readonly string[],
  loadHookConnection = (url: string) => readClaudePluginConnection(url, env),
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
    const url = pluginEndpoint(env, approved);
    if (action === 'claude-headers' && env.CLAUDE_CODE_MCP_SERVER_URL !== url)
      throw Error('MCP endpoint mismatch');
    const defaultProfile =
      !env.CLAUDE_CONFIG_DIR || resolve(env.CLAUDE_CONFIG_DIR) === resolve(homedir(), '.claude');
    const configured = env.CLAUDE_PLUGIN_OPTION_API_TOKEN;
    // An existing Claude session can keep its original plugin option after a rotation.
    const fresh =
      defaultProfile && (new URL(url).protocol === 'https:' || !configured)
        ? await loadHookConnection(url).catch(() => undefined)
        : undefined;
    if (fresh && (fresh.url !== url || !/^ctx_[A-Za-z0-9_-]{43}$/.test(fresh.token)))
      throw Error('Invalid fresh connection');
    // Claude still owns the configured MCP header for profiles without a readable Keychain item.
    if (action === 'claude-headers' && !fresh && !configured) return '{}';
    const connection = fresh ?? pluginConnection(env, approved);
    if (action === 'claude-headers') {
      return JSON.stringify({
        Authorization: `Bearer ${connection.token}`,
        'X-Relory-Harness': 'claude',
        'X-Relory-Checkpoint': '4',
        'X-Relory-Capture': '1',
      });
    }
    if (['guard', 'checkpoint', 'prompt'].includes(action))
      return JSON.stringify(await runNativeMemory(raw, 'claude', connection));
    if (action === 'session-start') {
      const input = JSON.parse(raw) as { hook_event_name?: unknown };
      if (input?.hook_event_name !== 'SessionStart') throw Error();
      return JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext:
            nativeCapsuleBootstrap +
            ' Use Read or bounded rg searches for project files. Unverified shell and external reads can put automatic memory on hold for this chat.',
        },
      });
    }
    throw Error();
  } catch {
    if (action === 'guard') return deny;
    if (action === 'claude-headers') throw Error('Relory MCP credentials unavailable');
    return action === 'session-start' ? JSON.stringify({ systemMessage: notReady }) : '{}';
  }
}
async function main() {
  const action = process.argv[2] ?? '';
  let size = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of action === 'claude-headers' ? [] : process.stdin) {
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
    if (action === 'claude-headers') {
      process.exitCode = 1;
      return;
    }
    const output =
      action === 'guard'
        ? deny
        : action === 'session-start'
          ? JSON.stringify({ systemMessage: notReady })
          : '{}';
    process.stdout.write(output + '\n');
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) void main();
