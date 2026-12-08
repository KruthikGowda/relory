import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { assertSafe } from '../../packages/security/src/index.js';

const blockedMessage =
  'Relory call blocked by the local safety scan. Remove credentials, personal data or untrusted instructions and try again.';
const unavailableMessage = 'Relory call blocked because the local safety scan could not complete.';

export default function (pi: ExtensionAPI): void {
  pi.on('tool_call', async (event) => {
    if (!/^mcp__(?:relory|organization[_-]context)(?:[_-][a-z0-9]+)*__/i.test(event.toolName))
      return;
    try {
      await assertSafe(event.input);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      return {
        block: true,
        reason:
          code === 'SENSITIVE_CONTENT_DETECTED' || code === 'UNTRUSTED_INSTRUCTIONS_DETECTED'
            ? blockedMessage
            : unavailableMessage,
      };
    }
  });
}
