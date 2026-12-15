import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { AppError, uuid } from '../../domain/src/index.js';
import { assertSafe, newToken, tokenDigest } from '../../security/src/index.js';
import type { Database } from '../../storage/src/index.js';
export const displayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[\p{L}\p{M} .’'-]+$/u);
export const credentialIssueSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(80),
    subject_id: uuid.optional(),
    display_name: displayNameSchema.optional(),
    username: z
      .string()
      .regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/)
      .optional(),
    role: z.enum(['contributor', 'maintainer']).default('contributor'),
    project_ids: z.array(uuid).min(1).max(12).optional(),
    days: z.number().int().min(1).max(30).default(30),
  })
  .refine((v) =>
    v.subject_id
      ? !v.username && !v.project_ids && !v.display_name
      : Boolean(v.username) &&
        (!v.project_ids || new Set(v.project_ids).size === v.project_ids.length),
  );
export class CredentialControl {
  constructor(private readonly db: Database) {}
  async list() {
    return {
      credentials: (await this.db.query('SELECT * FROM app.control_credentials()')).rows.map(
        (r) => r.control_credentials,
      ),
    };
  }
  async issue(raw: unknown, publicMcpUrl: string) {
    await assertSafe(raw);
    const input = credentialIssueSchema.parse(raw);
    const endpoint = new URL(publicMcpUrl);
    if (
      endpoint.pathname !== '/mcp' ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.username ||
      endpoint.password ||
      !(
        endpoint.protocol === 'https:' ||
        (endpoint.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(endpoint.hostname))
      )
    )
      throw new AppError('INVALID_ENDPOINT', 400);
    const token = newToken(),
      id = randomUUID();
    let row;
    try {
      row = (
        await this.db.query(
          'SELECT * FROM app.control_issue_named_credential($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [
            id,
            input.subject_id ?? null,
            input.username ?? null,
            input.name,
            tokenDigest(token),
            input.role,
            input.days,
            input.project_ids ?? null,
            input.display_name ?? null,
          ],
        )
      ).rows[0];
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === '23505') throw new AppError('IDENTITY_ALREADY_EXISTS', 409);
      if (code === '42501') throw new AppError('FORBIDDEN', 403);
      throw error;
    }
    if (!row) throw new AppError('SERVICE_UNAVAILABLE', 503);
    return {
      credential_type: 'organization',
      credential_id: id,
      name: input.name,
      subject_id: row.subject_id,
      token,
      expires_at: new Date(String(row.expires_at)).toISOString(),
      mcp_url: endpoint.href,
    };
  }
  async revoke(id: unknown) {
    const parsed = uuid.parse(id);
    const row = (
      await this.db.query('SELECT app.control_revoke_credential($1) AS revoked', [parsed])
    ).rows[0];
    if (!row?.revoked) throw new AppError('NOT_FOUND', 404);
    return { revoked: true };
  }
}
