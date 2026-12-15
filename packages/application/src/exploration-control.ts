import { z } from 'zod';
import { AppError, uuid } from '../../domain/src/index.js';
import type { Database } from '../../storage/src/index.js';

const role = z.enum(['reader', 'contributor', 'maintainer']);
const hops = z.number().int().min(0).max(3);
const limits = z.strictObject({
  project_id: uuid,
  reader: hops,
  contributor: hops,
  maintainer: hops,
});
const exception = z
  .strictObject({
    project_id: uuid,
    target_id: uuid,
    subject_id: uuid,
    role,
    minutes: z.number().int().min(1).max(30),
  })
  .refine((v) => v.project_id !== v.target_id);
const revoke = z
  .strictObject({ project_id: uuid, target_id: uuid, subject_id: uuid })
  .refine((v) => v.project_id !== v.target_id);

export class ExplorationControl {
  constructor(private readonly db: Database) {}

  async list(project: unknown) {
    const id = uuid.parse(project);
    try {
      const row = (await this.db.query('SELECT app.control_exploration($1) AS result', [id]))
        .rows[0];
      return row?.result;
    } catch (error) {
      if ((error as { code?: string }).code === 'P0002') throw new AppError('NOT_FOUND', 404);
      throw error;
    }
  }

  async setLimits(raw: unknown) {
    const input = limits.parse(raw);
    const row = (
      await this.db.query('SELECT app.control_exploration_limits($1,$2,$3,$4) AS updated', [
        input.project_id,
        input.reader,
        input.contributor,
        input.maintainer,
      ])
    ).rows[0];
    if (!row?.updated) throw new AppError('NOT_FOUND', 404);
    return { updated: true };
  }

  async setException(raw: unknown) {
    const input = exception.parse(raw);
    const row = (
      await this.db.query('SELECT app.control_exploration_exception($1,$2,$3,$4,$5) AS updated', [
        input.project_id,
        input.target_id,
        input.subject_id,
        input.role,
        input.minutes,
      ])
    ).rows[0];
    if (!row?.updated) throw new AppError('EXCEPTION_NOT_ELIGIBLE', 409);
    return { updated: true };
  }

  async revokeException(raw: unknown) {
    const input = revoke.parse(raw);
    const row = (
      await this.db.query('SELECT app.control_revoke_exploration_exception($1,$2,$3) AS updated', [
        input.project_id,
        input.target_id,
        input.subject_id,
      ])
    ).rows[0];
    if (!row?.updated) throw new AppError('NOT_FOUND', 404);
    return { revoked: true };
  }
}
