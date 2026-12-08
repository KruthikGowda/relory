import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, uuid } from '../../domain/src/index.js';
import { assertSafe } from '../../security/src/index.js';
import type { Database } from '../../storage/src/index.js';
import { credentialIssueSchema } from './credential-control.js';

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
});
const decision = z.strictObject({
  id: uuid,
  pairing_code: z.string().regex(/^[0-9A-F]{10}$/),
  credential: credentialIssueSchema.nullable(),
});
const requestReceipt = z.strictObject({
  id: uuid,
  username: request.shape.username,
  pairing_code: decision.shape.pairing_code,
  expires_at: z.iso.datetime({ offset: true }),
});

export class AccessRequests {
  constructor(private readonly db: Database) {}
  async request(raw: unknown) {
    const value = request.parse(raw);
    await assertSafe({ username: value.username });
    const result = await this.db
      .query('SELECT app.control_request_access($1,$2,$3) AS result', [
        randomUUID(),
        value.username,
        hash(value.proof),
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
  async decide(raw: unknown) {
    const value = decision.parse(raw);
    if (value.credential) await assertSafe(value.credential);
    const result = await this.db.query('SELECT app.control_decide_access($1,$2,$3) AS changed', [
      value.id,
      value.pairing_code,
      value.credential,
    ]);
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
