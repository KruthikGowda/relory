import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { readPrivateFile } from '../../packages/security/src/index.js';
import { createPiLifecycle } from '../../scripts/pi-native-lifecycle.js';
import { fileURLToPath } from 'node:url';

export async function installPiLifecycle(
  pi: ExtensionAPI,
  credentialPath: string,
  workspace: string,
) {
  const c = JSON.parse((await readPrivateFile(credentialPath, 8192)).toString('utf8'));
  if (
    c.credential_type !== 'organization' ||
    !Number.isFinite(Date.parse(c.expires_at)) ||
    Date.parse(c.expires_at) <= Date.now()
  )
    throw Error('Relory private credential unavailable');
  const runtime = createPiLifecycle({
    url: c.mcp_url,
    token: c.token,
    workspace,
    sourceProtectionPath: fileURLToPath(new URL('./source-protection.mjs', import.meta.url)),
    metric: (phase, ms, bytes) =>
      pi.appendEntry('relory_metric', {
        phase,
        ms: Math.round(ms * 100) / 100,
        injected_bytes: bytes,
      }),
    warn: (message) =>
      pi.sendMessage(
        { customType: 'relory_status', content: message, display: true },
        { triggerTurn: false, deliverAs: 'nextTurn' },
      ),
    advice: (message) =>
      pi.sendMessage(
        { customType: 'relory_advice', content: message, display: true },
        { triggerTurn: false, deliverAs: 'steer' },
      ),
  });
  pi.registerMcpServer('relory', {
    type: 'http',
    url: c.mcp_url,
    headers: {
      Authorization: `Bearer ${c.token}`,
      'X-Relory-Harness': 'pi',
      'X-Relory-Checkpoint': '4',
      'X-Relory-Capture': '1',
    },
    timeout: 2,
    exposure: 'hidden',
    toolExposure: { context_action: 'direct' },
    description:
      'Relory native hooks capture memory automatically. Use MCP for missing context or an explicit early peer need.',
  });
  const subscriptions = [
    pi.on('before_agent_start', runtime.beforeAgentStart),
    pi.on('tool_call', runtime.toolCall),
    pi.on('agent_before_settle', runtime.beforeSettle),
    pi.on('context', runtime.context),
  ];
  // Native teardown only, called between turns. Pending durable facts remain
  // owned by the outbox; disconnecting never deletes or acknowledges them.
  return {
    dispose() {
      for (const unsubscribe of subscriptions) unsubscribe();
      pi.unregisterMcpServer('relory');
    },
  };
}
