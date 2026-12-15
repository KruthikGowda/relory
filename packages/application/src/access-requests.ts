import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, uuid } from '../../domain/src/index.js';
import { assertSafe } from '../../security/src/index.js';
import type { Database } from '../../storage/src/index.js';
import { credentialIssueSchema, displayNameSchema } from './credential-control.js';

const proof = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const claim = z.strictObject({
  id: uuid,
  proof,
  credential_hash: z.string().regex(/^[a-f0-9]{64}$/),
});
const request = z.strictObject({
  username: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,119}$/),
  proof,
  display_name: displayNameSchema.optional(),
});
const pairingCode = z.string().regex(/^[0-9A-F]{10}$/);
const decision = z
  .strictObject({
    id: uuid,
    pairing_code: pairingCode,
    credential: credentialIssueSchema.nullable(),
    team_id: uuid.nullable().optional(),
    auto_renew: z.literal(true).optional(),
    organization_scope_confirmed: z.literal(true).optional(),
  })
  .refine(
    (value) => {
      const credential = value.credential;
      if (value.auto_renew && credential?.days !== 30) return false;
      if (!credential || credential.subject_id) return !value.organization_scope_confirmed;
      return credential.project_ids
        ? !value.organization_scope_confirmed
        : value.organization_scope_confirmed === true;
    },
    { message: 'Explicit project access selection is required.' },
  );
const requestReceipt = z.strictObject({
  id: uuid,
  username: request.shape.username,
  pairing_code: pairingCode,
  expires_at: z.iso.datetime({ offset: true }),
});

export class AccessRequests {
  constructor(private readonly db: Database) {}
  async request(raw: unknown) {
    const value = request.parse(raw);
    await assertSafe({ username: value.username, display_name: value.display_name });
    const result = await this.db
      .query('SELECT app.control_request_access_named($1,$2,$3,$4) AS result', [
        randomUUID(),
        value.username,
        hash(value.proof),
        value.display_name ?? null,
      ])
      .catch((error: { code?: string }) => {
        if (error.code === '54000') throw new AppError('SERVICE_UNAVAILABLE', 503);
        if (error.code === '42501') throw new AppError('FORBIDDEN', 403);
        throw error;
      });
    return requestReceipt.parse(result.rows[0]?.result);
  }
  async list() {
    return (await this.db.query('SELECT app.control_access_requests() AS request')).rows.map(
      (row) => row.request,
    );
  }
  async listTeams() {
    return z
      .array(z.strictObject({ id: uuid, label: z.string().min(1).max(80) }))
      .parse((await this.db.query('SELECT * FROM app.control_onboarding_teams()')).rows);
  }
  async decide(raw: unknown) {
    const parsed = decision.safeParse(raw);
    if (!parsed.success) throw new AppError('INVALID_INPUT', 400);
    const value = parsed.data;
    if (value.credential) await assertSafe(value.credential);
    const result = await this.db
      .query('SELECT app.control_decide_access($1,$2,$3,$4) AS changed', [
        value.id,
        value.pairing_code,
        value.auto_renew ? { ...value.credential, auto_renew: true } : value.credential,
        value.team_id ?? null,
      ])
      .catch((error: { code?: string }) => {
        if (error.code === 'PT081') throw new AppError('TEAM_UNAVAILABLE', 409);
        if (error.code === '23505') throw new AppError('IDENTITY_ALREADY_EXISTS', 409);
        if (error.code === '42501') throw new AppError('FORBIDDEN', 403);
        throw error;
      });
    if (!result.rows[0]?.changed) throw new AppError('NOT_FOUND', 404);
    return { decided: true };
  }
  async claim(raw: unknown) {
    const value = claim.parse(raw);
    const result = await this.db
      .query('SELECT app.control_claim_access($1,$2,$3) AS result', [
        value.id,
        hash(value.proof),
        value.credential_hash,
      ])
      .catch((error: { code?: string }) => {
        if (error.code === '23505') throw new AppError('IDENTITY_ALREADY_EXISTS', 409);
        if (error.code === '42501') throw new AppError('FORBIDDEN', 403);
        throw error;
      });
    if (!result.rows[0]?.result) throw new AppError('UNAUTHENTICATED', 401);
    return result.rows[0].result;
  }
}
