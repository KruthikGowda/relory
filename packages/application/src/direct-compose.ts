import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AppError, uuid } from '../../domain/src/index.js';
import { assertSafe, tokenDigest } from '../../security/src/index.js';
import type { Database } from '../../storage/src/index.js';
import type { OrganizationPrincipal } from './organization-access.js';

export const openDirectComposeSchema = z.strictObject({
  template_id: uuid,
  reply_to: uuid.optional(),
  source: z.strictObject({ id: uuid, version: z.number().int().min(1).max(1000000) }).optional(),
});
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const composerInput = z.strictObject({
  link: token,
  note: z
    .string()
    .trim()
    .min(1)
    .max(8000)
    .refine((value) => Buffer.byteLength(value) <= 8000),
});

async function safe(text: string) {
  try {
    await assertSafe(text);
    return true;
  } catch (error) {
    if (
      error instanceof AppError &&
      ['SENSITIVE_CONTENT_DETECTED', 'UNTRUSTED_INSTRUCTIONS_DETECTED'].includes(error.code)
    )
      return false;
    throw error;
  }
}

export async function redactComposedNote(note: string) {
  const marker = '[redacted]';
  // Remove complete key blocks together. A line-by-line scan cannot safely retain
  // the unknown Base64 fragments of a multiline credential.
  const withoutKeys = note.replace(
    /-----BEGIN [^\r\n]*PRIVATE KEY-----[\s\S]*?-----END [^\r\n]*PRIVATE KEY-----/gi,
    marker,
  );
  if (/-----BEGIN [^\r\n]*PRIVATE KEY-----/i.test(withoutKeys))
    return { text: marker, redacted: true };
  if (await safe(withoutKeys)) return { text: withoutKeys, redacted: withoutKeys !== note };

  const lines = withoutKeys.split(/(\r?\n)/);
  if (lines.length > 127) return { text: marker, redacted: true };
  const cleaned: string[] = [];
  for (const [index, line] of lines.entries()) {
    cleaned.push(index % 2 || !line.trim() || (await safe(line)) ? line : marker);
  }
  const text = cleaned.join('');
  return { text: text !== withoutKeys && (await safe(text)) ? text : marker, redacted: true };
}

export class DirectCompose {
  constructor(private readonly db: Database) {}

  async available(p: OrganizationPrincipal) {
    const { rows } = await this.db.query('SELECT app.direct_compose_available($1) AS allowed', [
      p.credentialId,
    ]);
    return rows[0]?.allowed === true;
  }

  async open(p: OrganizationPrincipal, input: unknown, origin: string) {
    const { template_id, reply_to, source } = openDirectComposeSchema.parse(input);
    const link = randomBytes(32).toString('base64url');
    const result = await this.query(
      'SELECT app.open_direct_compose_thread($1,$2,$3,$4,$5,$6) AS result',
      [
        p.credentialId,
        template_id,
        tokenDigest(link),
        reply_to ?? null,
        source?.id ?? null,
        source?.version ?? null,
      ],
    );
    const url = new URL('/admin/direct-compose', origin);
    url.hash = link;
    return { ...result, compose_url: url.href };
  }

  async info(input: unknown) {
    const parsed = z.strictObject({ link: token }).safeParse(input);
    if (!parsed.success) throw new AppError('INVALID_INPUT', 400);
    const { link } = parsed.data;
    const result = await this.query('SELECT app.control_direct_compose($1,NULL,NULL) AS result', [
      tokenDigest(link),
    ]);
    await assertSafe(result);
    return result;
  }

  async send(input: unknown) {
    const parsed = composerInput.safeParse(input);
    if (!parsed.success) throw new AppError('INVALID_INPUT', 400);
    const { link, note } = parsed.data;
    const existing = await this.info({ link });
    if (existing.stage === 'sent') return existing;
    const { text, redacted } = await redactComposedNote(note);
    const result = await this.query('SELECT app.control_direct_compose($1,$2,$3) AS result', [
      tokenDigest(link),
      text,
      redacted,
    ]);
    return {
      ...result,
      ...(redacted && {
        redacted,
        sharing_guidance:
          'For omitted details, coordinate access in an approved Slack channel. Use your secret manager for credentials and the authorized source for restricted material.',
      }),
    };
  }

  private async query(sql: string, params: unknown[]) {
    const { rows } = await this.db.query(sql, params);
    const result = rows[0]?.result as Record<string, unknown> | null | undefined;
    if (!result) throw new AppError('NOT_FOUND', 404);
    if (result.invalid) throw new AppError('INVALID_INPUT', 400);
    if (result.capacity) throw new AppError('HANDOFF_LIMIT', 429);
    return result;
  }
}
