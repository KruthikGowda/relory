import { createHash } from 'node:crypto';
import { assertSafe } from '../packages/security/src/index.js';
import { proposalInputSchema } from '../packages/domain/src/index.js';

export type LocalHarness = 'claude' | 'codex' | 'pi' | 'repository';
type ObjectValue = Record<string, unknown>;
const object = (x: unknown): x is ObjectValue =>
  x !== null && typeof x === 'object' && !Array.isArray(x);

/** Explicit historical import only. Never select reasoning, tools, user input or attachments. */
export function finalAssistantText(event: unknown, harness: LocalHarness): string | undefined {
  if (!object(event) || event.isSidechain === true) return;
  if (harness === 'codex') {
    const p = event.payload;
    return event.type === 'event_msg' &&
      object(p) &&
      p.type === 'task_complete' &&
      typeof p.last_agent_message === 'string'
      ? p.last_agent_message
      : undefined;
  }
  if (
    !(
      (harness === 'claude' && event.type === 'assistant') ||
      (harness === 'pi' && event.type === 'message')
    ) ||
    !object(event.message) ||
    event.message.role !== 'assistant'
  )
    return;
  const m = event.message;
  if (
    !Array.isArray(m.content) ||
    m.content.some(
      (x) => object(x) && ['tool_use', 'toolCall', 'tool_call'].includes(String(x.type)),
    ) ||
    ['tool_use', 'toolUse', 'error', 'aborted'].includes(String(m.stop_reason ?? m.stopReason))
  )
    return;
  const text = m.content
    .filter((x) => object(x) && x.type === 'text' && typeof x.text === 'string')
    .map((x) => (x as ObjectValue).text as string)
    .join('\n');
  return text || undefined;
}

const sourcePolicy =
  /slack\.com|\bslack\b|\bthread\b|\bchannel\b|confluence|atlassian\.net\/wiki|docs\.google\.com|<oai-mem-citation>|<send_user_message|<INSTRUCTIONS>|<system-reminder>/i;
const technical =
  /\b(?:api|contract|interface|component|schema|cache|query|mutation|kyc|auth|authentication|authorization|build|deploy|dependency|migration|onboarding|payment|biller|reconciliation|idempotency|reset|form|security|architecture|convention|decision|typescript|react|next\.js|tanstack|axios|routing|route|endpoint|ledger|tenant|module|test|validation|frontend|backend|service|library|package|webhook|error|retry|version|ci|eslint|yarn|npm|turbo|CSP|SSO|OIDC)\b/gi;

export type FactOrigin = {
  project: string;
  harness: LocalHarness;
  label: string;
  source_digest: string;
  captured_date: string;
  paths?: string[];
  commit_sha?: string;
};
export type FactPreparation = {
  proposals: ReturnType<typeof proposalInputSchema.parse>[];
  skipped: { source_policy: number; unsafe: number; oversized: number; low_signal: number };
};

/** Whole paragraphs only; rejected candidates are never redacted or partially published. */
export async function prepareLocalFacts(
  text: string,
  origin: FactOrigin,
): Promise<FactPreparation> {
  if (
    Buffer.byteLength(text) > 2 * 1024 * 1024 ||
    !/^[a-f0-9]{64}$/.test(origin.source_digest) ||
    !/^\d{4}-\d{2}-\d{2}$/.test(origin.captured_date)
  )
    throw Error('Invalid local context source');
  const result: FactPreparation = {
    proposals: [],
    skipped: { source_policy: 0, unsafe: 0, oversized: 0, low_signal: 0 },
  };
  // A final answer citing externally retrieved material cannot be laundered into
  // an agent-authored shared record by stripping its citation paragraphs.
  if (origin.harness !== 'repository' && sourcePolicy.test(text)) {
    result.skipped.source_policy++;
    return result;
  }
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
  const paragraphs = body.split(/\r?\n\s*\r?\n/);
  const seen = new Set<string>();
  for (const paragraph of paragraphs) {
    const fact = paragraph.trim();
    if (/^#{1,6}\s+[^\n]+$/.test(fact)) continue;
    if (sourcePolicy.test(fact)) {
      result.skipped.source_policy++;
      continue;
    }
    if (Buffer.byteLength(fact) > 6000) {
      result.skipped.oversized++;
      continue;
    }
    if (
      fact.length < 100 ||
      (fact.match(technical)?.length ?? 0) < 2 ||
      /^\s*(?:<|\{|\[\{|::)/.test(fact) ||
      /^\s*```(?:sh|bash|shell|zsh|powershell)/i.test(fact)
    ) {
      result.skipped.low_signal++;
      continue;
    }
    const fingerprint = createHash('sha256')
      .update(origin.project + '\0' + fact.replace(/\s+/g, ' '))
      .digest('hex');
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    const proposal = {
      idempotency_key: 'local_seed_v1_' + fingerprint,
      kind: 'observation' as const,
      title: `${origin.project} / ${origin.harness} / ${origin.label}`.slice(0, 160),
      content: [
        `Historical engineering observation; current behavior and release status are unverified.`,
        `Origin: ${origin.harness}; note: ${origin.label}; captured: ${origin.captured_date}.`,
        `Local source digest: ${origin.source_digest}.`,
        '',
        fact,
      ].join('\n'),
      reusable: false,
      restricted: false,
      paths: origin.paths ?? [],
      expires_in_seconds: 2592000,
      ...(origin.commit_sha
        ? { declared_reference: { repository_ref: origin.project, commit_sha: origin.commit_sha } }
        : {}),
    };
    try {
      await assertSafe(proposal);
      result.proposals.push(proposalInputSchema.parse(proposal));
    } catch {
      result.skipped.unsafe++;
    }
  }
  return result;
}
