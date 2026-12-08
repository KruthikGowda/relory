import { assertSafe } from '../../packages/security/src/index.js';

const blockedMessage =
  'Relory call blocked by the local safety scan. Remove credentials, personal data or untrusted instructions and try again.';
const unavailableMessage = 'Relory call blocked because the local safety scan could not complete.';

const organizationContextToolNames = new Set([
  'context_hook',
  'complete_task',
  'start_task',
  'get_context',
  'search_context',
  'explore_context',
  'feedback_context',
  'read_context',
  'propose_context',
  'get_changes',
  'manage_work',
  'check_conflicts',
  'pre_edit_check',
  'review_context',
  'review_queue',
]);

function isOrganizationContextTool(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const normalized = value.toLowerCase().replaceAll('-', '_');
  if (/^mcp__(?:relory|organization_context)(?:_[a-z0-9]+)*__/.test(normalized)) return true;
  for (const tool of organizationContextToolNames) {
    const suffix = `_${tool}`;
    if (
      normalized.endsWith(suffix) &&
      /^(?:relory|organization_context)(?:_[a-z0-9]+)*$/.test(normalized.slice(0, -suffix.length))
    )
      return true;
  }
  return false;
}

const OpenCodeContextGuard = async () => ({
  'tool.execute.before': async (
    input: { tool?: unknown },
    output: { args?: unknown },
  ): Promise<void> => {
    if (!isOrganizationContextTool(input.tool)) return;
    try {
      await assertSafe(output.args);
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      // Scanner exceptions may carry untrusted content, so preserve only the safe category.
      // eslint-disable-next-line preserve-caught-error
      throw new Error(
        code === 'SENSITIVE_CONTENT_DETECTED' || code === 'UNTRUSTED_INSTRUCTIONS_DETECTED'
          ? blockedMessage
          : unavailableMessage,
      );
    }
  },
});

export default OpenCodeContextGuard;
