import { approvedNativeEndpoints, loadNativeConnection } from './native-connection.js';
import { createPiLifecycle, type PiLifecycleContext } from './pi-native-lifecycle.js';
import { openNativeSetup } from './native-setup.js';
import { fileURLToPath } from 'node:url';

// Structural host API: the installed Pi supplies its own SDK. No host package or provider credentials are bundled.
type PiHost = {
  registerCommand(name: string, options: { description: string; handler(): Promise<void> }): void;
  registerMcpServer(name: string, config: unknown): void;
  appendEntry(type: string, data: unknown): void;
  on(
    event: string,
    handler: (
      event: unknown,
      ctx: PiLifecycleContext & { ui?: { setStatus(key: string, value: string): void } },
    ) => unknown,
  ): unknown;
};
export default async function relory(pi: PiHost) {
  pi.registerCommand('relory-setup', {
    description: 'Connect Relory securely using its URL and token',
    handler: async () => {
      await openNativeSetup();
    },
  });
  let runtime: ReturnType<typeof createPiLifecycle> | undefined;
  let failure = '';
  try {
    const c = await loadNativeConnection(await approvedNativeEndpoints());
    runtime = createPiLifecycle({
      ...c,
      workspace: process.cwd(),
      sourceProtectionPath: fileURLToPath(new URL('./source-protection.mjs', import.meta.url)),
      metric: (phase, ms, bytes) =>
        pi.appendEntry('relory_metric', {
          phase,
          ms: Math.round(ms * 100) / 100,
          injected_bytes: bytes,
        }),
      // Native status only; never queue an extra assistant response or model-visible save acknowledgement.
      warn: () => {
        failure = 'Relory save unconfirmed; check connection.';
      },
      advice: () => {
        failure = 'Relory coordination needs attention.';
      },
    });
    pi.registerMcpServer('relory', {
      type: 'http',
      url: c.url,
      headers: {
        Authorization: `Bearer ${c.token}`,
        'X-Relory-Harness': 'pi',
        'X-Relory-Checkpoint': '4',
        'X-Relory-Capture': '1',
        'X-Relory-Tools': 'split',
      },
      timeout: 2,
      exposure: 'hidden',
      toolExposure: { context: 'direct', context_action: 'direct' },
      description:
        'Relory native hooks capture memory automatically. Use MCP for missing context or an explicit early peer need.',
    });
  } catch {
    runtime = undefined;
    failure =
      'Relory unavailable. Run /relory-setup, then restart Pi. Remove duplicate legacy Relory integrations.';
  }
  pi.on('before_agent_start', async (event, ctx) => {
    ctx.ui?.setStatus('relory', failure);
    return runtime?.beforeAgentStart(event, ctx);
  });
  pi.on('tool_call', async (event, ctx) => {
    if (!runtime) {
      const name = (event as { toolName?: string })?.toolName ?? '';
      if (/relory/i.test(name)) return { block: true, reason: 'Relory protection is unavailable.' };
      return;
    }
    return runtime.toolCall(event, ctx);
  });
  pi.on('agent_before_settle', async (event, ctx) => {
    const result = await runtime?.beforeSettle(event, ctx);
    ctx.ui?.setStatus('relory', failure);
    return result;
  });
  pi.on('context', (event) => runtime?.context(event as { messages: unknown[] }));
}
