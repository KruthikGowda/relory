import { z } from 'zod';
import { AppError, uuid } from '../../domain/src/index.js';
import { assertSafe } from '../../security/src/index.js';
import type { Database } from '../../storage/src/index.js';
import type { OrganizationPrincipal } from './organization-access.js';

export const handoffActionReadSchema = z.strictObject({
  handoff_id: uuid,
  resource_id: uuid,
});
export const handoffActionProposalSchema = handoffActionReadSchema.extend({
  request_id: uuid,
  value: z
    .string()
    .max(4096)
    .refine((value) => Buffer.byteLength(value) <= 4096),
});
export const handoffActionReviewSchema = z.strictObject({
  id: uuid,
  digest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export class HandoffActionGate {
  constructor(private readonly db: Pick<Database, 'query'>) {}

  async available(p: OrganizationPrincipal) {
    const { rows } = await this.db.query(
      'SELECT app.handoff_action_gate_available($1) AS available',
      [p.credentialId],
    );
    return rows[0]?.available === true;
  }

  async propose(p: OrganizationPrincipal, input: unknown) {
    const request = handoffActionProposalSchema.parse(input);
    await assertSafe({ content: request.value });
    return this.result('SELECT app.propose_handoff_action($1,$2,$3,$4,$5) AS result', [
      p.credentialId,
      request.handoff_id,
      request.resource_id,
      request.request_id,
      request.value,
    ]);
  }

  async read(p: OrganizationPrincipal, input: unknown) {
    const request = handoffActionReadSchema.parse(input);
    const result = await this.result(
      'SELECT app.read_handoff_action_resource($1,$2,$3) AS result',
      [p.credentialId, request.handoff_id, request.resource_id],
    );
    await assertSafe({ content: result.value });
    return result;
  }

  async review(input: unknown) {
    const request = handoffActionReviewSchema.parse(input);
    return this.result('SELECT app.review_handoff_action($1,$2) AS result', [
      request.id,
      request.digest ?? null,
    ]);
  }

  private async result(sql: string, params: unknown[]) {
    const { rows } = await this.db.query(sql, params);
    const result = rows[0]?.result as Record<string, unknown> | null | undefined;
    if (!result) throw new AppError('NOT_FOUND', 404);
    if (result.conflict) throw new AppError('ACTION_CONFLICT', 409);
    if (result.invalid) throw new AppError('INVALID_INPUT', 400);
    return result;
  }
}
