import { redactComposedNote } from './direct-compose.js';
import { z } from 'zod';
import { AppError, uuid } from '../../domain/src/index.js';
import { assertSafe } from '../../security/src/index.js';

const redactionReason = z.enum(['private_artifact', 'sensitive_content', 'unverified_access']);
export const sharedSourceSchema = z.strictObject({
  id: uuid,
  version: z.number().int().min(1).max(999999),
});

export const handoffSectionsSchema = z
  .array(
    z.union([
      z.strictObject({ fact_id: uuid }),
      z.strictObject({ record_id: uuid, version: sharedSourceSchema.shape.version }),
      z.strictObject({ redacted: redactionReason }),
    ]),
  )
  .min(1)
  .max(11);

const authorizedPart = z.union([
  z.strictObject({
    source_body: z.string().max(8000),
    record_id: uuid,
    version: sharedSourceSchema.shape.version,
  }),
  z.strictObject({ body: z.string().min(1).max(700) }),
  z.strictObject({ redacted: redactionReason }),
]);

export const handoffDocumentSchema = z.strictObject({
  template_id: uuid,
  request_id: uuid,
  sections: handoffSectionsSchema.describe(
    'Ordered references or explicit redactions. Use fact_id for an existing shared fact, or record_id and version for an accepted GitLab-backed record accessible to both people.',
  ),
  reply_to: uuid.optional(),
  reply_decision: z.enum(['yes', 'no']).optional(),
});

const slackGuidance =
  'If the other person is authorized, coordinate access in an approved Slack channel. Use your approved artifact store for private files and your secret manager for credentials.';

const marker = '[redacted]';

async function screened(text: string) {
  try {
    await assertSafe(text);
    return true;
  } catch (error) {
    if (
      error instanceof AppError &&
      ['SENSITIVE_CONTENT_DETECTED', 'UNTRUSTED_INSTRUCTIONS_DETECTED'].includes(error.code)
    ) {
      return false;
    }
    throw error;
  }
}

export async function renderHandoffDocument(input: unknown) {
  const parts = z.array(authorizedPart).min(1).max(11).parse(input);
  const reasons = new Set<z.infer<typeof redactionReason>>();
  const sections: string[] = [];
  const sources: { id: string; version: number }[] = [];
  for (const part of parts) {
    if ('redacted' in part) {
      reasons.add(part.redacted);
      sections.push(marker);
      continue;
    }
    if ('source_body' in part) {
      const source = await redactComposedNote(part.source_body);
      if (source.redacted) reasons.add('sensitive_content');
      if (source.text !== marker) sources.push({ id: part.record_id, version: part.version });
      sections.push(source.text);
      continue;
    }
    if (!(await screened(part.body))) {
      reasons.add('sensitive_content');
      sections.push(marker);
    } else {
      sections.push(part.body);
    }
  }
  let body = sections.join('\n\n');
  if (Buffer.byteLength(body) > 8000 || !(await screened(body))) {
    reasons.add('sensitive_content');
    body = marker;
    sources.length = 0;
  }
  return {
    body,
    ...(sources.length && { verified_sources: sources }),
    ...(reasons.size && { redactions: [...reasons], sharing_guidance: slackGuidance }),
  };
}
