import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';
import { lstat } from 'node:fs/promises';
import { readPrivateFile } from '../packages/security/src/index.js';
import {
  nativePrompt,
  guardPrivateTool,
  finishAutomaticCapture,
  nativeEditCheck,
  retryClaudeCheckpoint,
  type NativeConnection,
  type NativeIdentity,
} from './private-checkpoint.js';
import { checkedNativeEditPaths, NativeEditMappingLimit } from './native-edit-paths.js';
import { nativeEditTool } from './native-edit-tools.js';
export async function runNativeMemory(
  raw: string,
  harness: NativeIdentity['harness'],
  connection: NativeConnection,
) {
  if (Buffer.byteLength(raw) > 1024 * 1024) throw Error('Oversized hook');
  const input = JSON.parse(raw);
  const host = { harness, session: input.session_id, cwd: input.cwd };
  if (input.hook_event_name === 'UserPromptSubmit') {
    try {
      if (host.harness === 'claude') await retryClaudeCheckpoint(connection, host);
      return await nativePrompt(connection, host, input.prompt, input.turn_id);
    } catch {
      return { systemMessage: 'Relory context is unavailable for this turn.' };
    }
  }
  if (input.hook_event_name === 'Stop') {
    const result = await finishAutomaticCapture(
      connection,
      host,
      typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '',
    );
    // Saving is advisory. Legacy checkpoint corrections may ask for model
    // continuation, but the answer must finish and the outbox can retry later.
    if (Object.keys(result).length === 0) return {};
    return {
      systemMessage:
        'systemMessage' in result && typeof result.systemMessage === 'string'
          ? result.systemMessage
          : 'Relory could not confirm this memory save.',
    };
  }
  if (input.hook_event_name === 'PreToolUse') {
    if (harness === 'codex' && nativeEditTool(input.tool_name)) {
      let paths: string[];
      try {
        paths = await checkedNativeEditPaths(host.cwd, input.tool_name, input.tool_input);
      } catch (error) {
        if (error instanceof NativeEditMappingLimit)
          return {
            systemMessage:
              'Relory automatic path coordination exceeded its bounded mapping coverage. Treat overlap as unknown and preserve peer edits; no patch content was uploaded.',
          };
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason:
              'Relory could not safely map this edit to project paths. No patch content was uploaded.',
          },
        };
      }
      return nativeEditCheck(connection, host, paths);
    }
    try {
      const updatedInput = await guardPrivateTool(
        connection,
        host,
        input.tool_name,
        input.tool_input,
      );
      return updatedInput === input.tool_input
        ? {}
        : {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'allow',
              updatedInput,
            },
          };
    } catch {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            'Relory blocked an unbound or unsafe checkpoint. Use the current private task workflow; no tags belong in the answer.',
        },
      };
    }
  }
  throw Error('Unsupported event');
}
export async function runConfiguredNativeMemory(
  raw: string,
  harness: NativeIdentity['harness'],
  credentialPath: string,
) {
  const [file, folder] = await Promise.all([
    lstat(credentialPath),
    lstat(dirname(resolve(credentialPath))),
  ]);
  if (file.uid !== process.getuid?.() || folder.uid !== process.getuid?.())
    throw Error('Invalid credential owner');
  const credential = JSON.parse((await readPrivateFile(credentialPath, 8192)).toString('utf8'));
  if (
    !Number.isFinite(Date.parse(credential.expires_at)) ||
    Date.parse(credential.expires_at) <= Date.now()
  )
    throw Error();
  return runNativeMemory(raw, harness, { url: credential.mcp_url, token: credential.token });
}
if (
  process.argv[1] &&
  /native-memory\.(?:mjs|ts)$/.test(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  let event = '';
  try {
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const c of process.stdin) {
      const b = Buffer.from(c);
      bytes += b.length;
      if (bytes > 1024 * 1024) throw Error();
      chunks.push(b);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    event = JSON.parse(raw).hook_event_name;
    const harness = process.argv[2];
    if (!['claude', 'codex', 'pi'].includes(harness ?? '')) throw Error();
    process.stdout.write(
      JSON.stringify(
        await runConfiguredNativeMemory(
          raw,
          harness as NativeIdentity['harness'],
          process.argv[3]!,
        ),
      ),
    );
  } catch {
    process.stdout.write(
      JSON.stringify(
        event === 'PreToolUse'
          ? {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason: 'Relory local protection unavailable.',
              },
            }
          : {
              systemMessage:
                'Relory memory review/save is unconfirmed. Check native configuration.',
            },
      ),
    );
  }
}
