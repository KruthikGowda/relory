import { readFile } from 'node:fs/promises';
import { observeCaptureTool, prepareSourceRead, completeSourceRead } from './capture-provenance.js';
import { fileURLToPath } from 'node:url';
import { nativeEditTool } from './native-edit-tools.js';
if (process.argv[2] === '--verified-read') {
  try {
    const raw = process.argv[3] ?? '';
    if (raw.length > 32768) throw Error('Oversized read');
    process.stdout.write(
      await completeSourceRead(JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))),
    );
  } catch {
    process.stderr.write('Verified local source read unavailable.\n');
    process.exitCode = 1;
  }
} else {
  const plugin = process.argv[2] === 'plugin',
    codexPlugin = process.argv[2] === 'codex-plugin',
    harness = plugin ? 'claude' : codexPlugin ? 'codex' : process.argv[2];
  try {
    let bytes = 0;
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) {
      const b = Buffer.from(c);
      bytes += b.length;
      if (bytes > 1024 * 1024) throw Error('Oversized hook');
      chunks.push(b);
    }
    const raw = Buffer.concat(chunks).toString('utf8'),
      event = JSON.parse(raw);
    if (
      !['claude', 'codex', 'pi'].includes(harness ?? '') ||
      event.hook_event_name !== 'PreToolUse'
    )
      throw Error('Invalid source event');
    const relory =
      /^(?:mcp__relory__|mcp__organization_context_pilot__|mcp__plugin_relory_relory__)/.test(
        event.tool_name ?? '',
      );
    const identity = {
      harness: harness as 'claude' | 'codex' | 'pi',
      session: event.session_id,
      cwd: event.cwd,
    };
    const verified = ['Bash', 'bash', 'exec_command'].includes(event.tool_name)
      ? await prepareSourceRead(identity, event.tool_input ?? {})
      : undefined;
    if (verified) {
      const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
      const command = [
        process.execPath,
        fileURLToPath(import.meta.url),
        '--verified-read',
        Buffer.from(JSON.stringify(verified)).toString('base64url'),
      ]
        .map(quote)
        .join(' ');
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'allow',
            updatedInput: {
              ...event.tool_input,
              ...(event.tool_name === 'exec_command'
                ? { cmd: command, login: false }
                : { command }),
            },
          },
        }),
      );
    } else {
      await observeCaptureTool(
        {
          harness: harness as 'claude' | 'codex' | 'pi',
          session: event.session_id,
          cwd: event.cwd,
        },
        event.tool_name,
        event.tool_input,
      );
      if (relory || (harness === 'codex' && nativeEditTool(event.tool_name))) {
        if (plugin) {
          const backend = await import(new URL('./runtime.mjs', import.meta.url).href);
          const approved = JSON.parse(
            await readFile(new URL('./approved-endpoints.json', import.meta.url), 'utf8'),
          );
          const output = await backend.runPluginHook('guard', raw, process.env, approved);
          process.stdout.write(output ?? '{}');
        } else {
          try {
            const result = codexPlugin
              ? await (
                  await import(new URL('./runtime.mjs', import.meta.url).href)
                ).runNativePlugin(raw)
              : await (
                  await import(new URL('./native-memory.mjs', import.meta.url).href)
                ).runConfiguredNativeMemory(raw, harness, process.argv[3]);
            process.stdout.write(JSON.stringify(result));
          } catch (error) {
            if (relory) throw error;
            process.stdout.write(
              JSON.stringify({
                systemMessage:
                  'Relory automatic path coordination is unconfirmed. Preserve peer edits and continue only independent work; native hooks check subsequent edits automatically.',
              }),
            );
          }
        }
      } else process.stdout.write('{}');
    }
  } catch {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            'Relory source provenance protection is unavailable; repair the hook configuration before retrying.',
        },
      }),
    );
  }
}
