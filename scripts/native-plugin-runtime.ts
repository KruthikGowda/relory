import { runNativeMemory } from './native-memory.js';
import { approvedNativeEndpoints, loadNativeConnection } from './native-connection.js';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export async function runNativePlugin(raw: string) {
  return runNativeMemory(raw, 'codex', await loadNativeConnection(await approvedNativeEndpoints()));
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void (async () => {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 1048576) throw Error();
      chunks.push(Buffer.from(chunk));
    }
    process.stdout.write(
      JSON.stringify(await runNativePlugin(Buffer.concat(chunks).toString('utf8'))) + '\n',
    );
  })().catch(() => {
    const guard = process.argv[2] === 'guard';
    process.stdout.write(
      JSON.stringify(
        guard
          ? {
              hookSpecificOutput: {
                hookEventName: 'PreToolUse',
                permissionDecision: 'deny',
                permissionDecisionReason:
                  'Relory secure configuration is unavailable; publication is blocked.',
              },
            }
          : {
              systemMessage:
                'Relory memory is unavailable; retrieval/save is unconfirmed. Run plugin setup.',
            },
      ) + '\n',
    );
  });
}
