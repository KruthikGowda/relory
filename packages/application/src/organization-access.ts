import { z } from 'zod';
import { AppError, scopes, uuid, type Principal, type Scope } from '../../domain/src/index.js';
import { assertSafe, tokenDigest } from '../../security/src/index.js';
import type { Database } from '../../storage/src/index.js';
export const workspaceRequestSchema = z.strictObject({
  confirmed: z.literal(true),
  repository: z
    .string()
    .max(240)
    .regex(/^(?:[a-z0-9][a-z0-9-]*\.)+[a-z][a-z0-9-]*(?:\/[a-z0-9_-][a-z0-9_.-]*){2,}$/i)
    .refine(
      (value) =>
        !value.toLowerCase().endsWith('.git') && !value.includes('..') && !value.endsWith('.'),
    ),
});

export type OrganizationPrincipal = Readonly<{
  organizationId: string;
  subjectId: string;
  credentialId: string;
  scopes: readonly Scope[];
}>;
export class OrganizationAccess {
  constructor(private readonly db: Database) {}
  async authenticate(header: string | undefined): Promise<OrganizationPrincipal> {
    if (!header || !/^Bearer ctx_[A-Za-z0-9_-]{43}$/.test(header))
      throw new AppError('UNAUTHENTICATED', 401);
    const row = (
      await this.db.query('SELECT * FROM app.authenticate_organization_token($1)', [
        tokenDigest(header.slice(7)),
      ])
    ).rows[0];
    if (!row) throw new AppError('UNAUTHENTICATED', 401);
    return {
      organizationId: String(row.organization_id),
      subjectId: String(row.subject_id),
      credentialId: String(row.credential_id),
      scopes: (row.scopes as string[]).filter((s): s is Scope => scopes.includes(s as Scope)),
    };
  }
  async ensureWorkspace(p: OrganizationPrincipal, input: unknown) {
    const parsed = workspaceRequestSchema.safeParse(input);
    if (!parsed.success) throw new AppError('INVALID_INPUT', 400);
    await assertSafe(parsed.data);
    const result = await this.db.query('SELECT app.request_workspace($1,$2) AS workspace', [
      p.credentialId,
      parsed.data.repository.toLowerCase(),
    ]);
    const workspace = result.rows[0]?.workspace;
    if (!workspace) throw new AppError('FORBIDDEN', 403);
    return workspace as Record<string, unknown>;
  }
  async list(p: OrganizationPrincipal, after?: string) {
    const rows = (
      await this.db.query('SELECT * FROM app.organization_projects($1,$2,21,NULL)', [
        p.credentialId,
        after ?? null,
      ])
    ).rows;
    const result: Record<string, unknown>[] = [];
    for (const row of rows.slice(0, 20)) {
      if (Buffer.byteLength(JSON.stringify([...result, row])) > 6000) break;
      result.push(row);
    }
    const truncated = result.length < rows.length;
    return {
      projects: result,
      truncated,
      ...(truncated && result.length ? { next_after: result.at(-1)!.id } : {}),
    };
  }
  async resolve(p: OrganizationPrincipal, input: Record<string, unknown>): Promise<Principal> {
    const host =
      typeof input.client_session_id === 'string' && typeof input.harness === 'string'
        ? tokenDigest(`${input.harness}:${input.client_session_id}`)
        : undefined;
    const capsule =
      input.checkpoint && typeof input.checkpoint === 'object'
        ? (input.checkpoint as Record<string, unknown>)
        : undefined;
    const task = uuid.safeParse(input.task_id ?? capsule?.task_id);
    const explicit = typeof input.project === 'string' ? input.project : undefined;
    let project: string | undefined;
    // Non-prompt events must stay with their original task even in a nested
    // checkout or when a different repository has the same directory name.
    if (!explicit && input.event && input.event !== 'prompt' && (host || task.success)) {
      const binding = await this.db.query('SELECT app.organization_bound_project($1,$2,$3) AS id', [
        p.credentialId,
        host ?? null,
        task.success ? task.data : null,
      ]);
      if (binding.rows[0]?.id) project = String(binding.rows[0].id);
    }
    if (
      !project &&
      !explicit &&
      input.event === 'prompt' &&
      input.repository &&
      input.workspace_confirmed === true &&
      p.scopes.includes('context:publish') &&
      p.scopes.includes('work:write')
    ) {
      const registration = await this.ensureWorkspace(p, {
        repository: input.repository,
        confirmed: true,
      });
      project = uuid.parse((registration.project as { id: string }).id);
    }
    if (explicit && uuid.safeParse(explicit).success) project = explicit;
    else if (!project) {
      // Absolute host paths are transient hints, never scanned/persisted as content.
      // Matching a folder name chooses a project; it grants no permission.
      const workspace = typeof input.workspace === 'string' ? input.workspace : undefined;
      const hint =
        explicit ??
        workspace
          ?.replace(/[\\/]+$/, '')
          .split(/[\\/]/)
          .at(-1);
      if (hint) {
        const matched = (
          await this.db.query('SELECT * FROM app.organization_projects($1,NULL,2,$2)', [
            p.credentialId,
            hint,
          ])
        ).rows;
        if (matched.length === 1) project = String(matched[0]!.id);
        else throw new AppError('PROJECT_SELECTION_REQUIRED', 409);
      }
    }
    if (!project && (host || task.success)) {
      const row = (
        await this.db.query('SELECT app.organization_bound_project($1,$2,$3) AS id', [
          p.credentialId,
          host ?? null,
          task.success ? task.data : null,
        ])
      ).rows[0];
      if (row?.id) project = String(row.id);
    }
    if (!project) throw new AppError('PROJECT_SELECTION_REQUIRED', 409);
    let row;
    try {
      row = (
        await this.db.query('SELECT * FROM app.bind_organization_project($1,$2,$3)', [
          p.credentialId,
          project,
          host ?? null,
        ])
      ).rows[0];
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (code === '22023') throw new AppError('PROJECT_SWITCH_REQUIRES_FRESH_SESSION', 409);
      if (code === '54000') throw new AppError('LIFECYCLE_LIMIT', 429);
      throw error;
    }
    if (!row) throw new AppError('FORBIDDEN', 403);
    return {
      organizationId: String(row.organization_id),
      projectId: String(row.project_id),
      subjectId: String(row.subject_id),
      sessionId: String(row.session_id),
      scopes: (row.scopes as string[]).filter((s): s is Scope => scopes.includes(s as Scope)),
      sourcePublisher: false,
    };
  }
}
