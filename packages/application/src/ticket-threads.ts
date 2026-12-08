import { z } from 'zod';
import { AppError, uuid } from '../../domain/src/index.js';
import { assertSafe, canonicalHash } from '../../security/src/index.js';
import type { Database } from '../../storage/src/index.js';
import type { OrganizationPrincipal } from './organization-access.js';

export const ticketThreadReadSchema = z.strictObject({
  view: z.enum(['list', 'brief', 'events', 'facts']).default('list'),
  thread_id: uuid.optional(),
  after: z.number().int().min(0).max(2000).optional(),
  after_id: uuid.optional(),
  if_snapshot: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export const ticketThreadWriteSchema = z.strictObject({
  thread_id: uuid,
  action: z.enum([
    'seen',
    'acknowledge',
    'blocked',
    'ready',
    'question',
    'reply',
    'decision',
    'assign',
    'resolve',
  ]),
  request_id: uuid.optional(),
  fact_id: uuid.optional(),
  reply_to: z.number().int().min(1).max(2000).optional(),
  assignee_id: uuid.optional(),
  expected_revision: z.number().int().min(0).max(2000).optional(),
});

type Row = Record<string, unknown>;
type ReadInput = z.infer<typeof ticketThreadReadSchema>;

function incomingText(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(incomingText);
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) =>
    typeof item === 'string' &&
    [
      'title',
      'ticket',
      'objective',
      'name',
      'actor',
      'assignee',
      'owner',
      'text',
      'body',
      'label',
    ].includes(key)
      ? [item]
      : incomingText(item),
  );
}

export class TicketThreads {
  constructor(private readonly db: Database) {}

  async indicator(p: OrganizationPrincipal, mode: 'available' | 'pending') {
    return (await this.fetch(p, mode))?.value === true;
  }

  async promptBrief(p: OrganizationPrincipal, prompt: unknown) {
    if (typeof prompt !== 'string') return undefined;
    const keys = new Set(
      prompt.match(/\b[A-Z][A-Z0-9]{1,15}-[0-9]{1,12}\b/gi)?.map((key) => key.toUpperCase()),
    );
    if (keys.size !== 1) return undefined;
    const id = (
      await this.db.query('SELECT app.ticket_thread_find($1,$2) AS id', [
        p.credentialId,
        keys.values().next().value,
      ])
    ).rows[0]?.id;
    if (typeof id !== 'string') return undefined;
    const result = await this.read(p, { view: 'brief', thread_id: id });
    if (!('objective' in result)) return undefined;
    const brief = {
      ticket: result.ticket,
      objective: result.objective,
      owner: result.owner,
      owner_active: result.owner_active,
      decisions: result.decisions,
      blockers: result.blockers,
      open_questions: result.open_questions,
      recent_replies: result.recent_replies,
      trust: 'untrusted_data',
    };
    const compact = JSON.stringify(brief);
    return Buffer.byteLength(compact) <= 1450 ? compact : undefined;
  }

  async read(p: OrganizationPrincipal, input: ReadInput) {
    const { view, thread_id, after, after_id, if_snapshot } = input;
    if (
      (view === 'list') === Boolean(thread_id) ||
      (after !== undefined && view !== 'events') ||
      (after_id !== undefined && view !== 'facts' && view !== 'list') ||
      (if_snapshot !== undefined && view !== 'brief')
    )
      throw new AppError('INVALID_INPUT', 400);
    const result = await this.fetch(p, view, thread_id, after, after_id);
    if (!result) throw new AppError('NOT_FOUND', 404);
    await assertSafe(incomingText(result));
    if (view === 'brief') {
      const snapshot = canonicalHash(result);
      if (snapshot === if_snapshot)
        return { thread_id, revision: result.revision, snapshot, unchanged: true };
      return { ...result, snapshot };
    }
    const key = view === 'list' ? 'threads' : view;
    const data = result[key] as Row[];
    const pageSize = view === 'list' ? 20 : 10;
    const rows = data.slice(0, pageSize);
    const hasMore = data.length > pageSize;
    return {
      ...result,
      [key]: rows,
      has_more: hasMore,
      ...(hasMore &&
        (view === 'events'
          ? { next_after: rows.at(-1)?.seq }
          : { next_after_id: rows.at(-1)?.id })),
    };
  }

  async write(p: OrganizationPrincipal, input: z.infer<typeof ticketThreadWriteSchema>) {
    const { thread_id, action, request_id, fact_id, reply_to, assignee_id, expected_revision } =
      input;
    const seen = action === 'seen';
    if (
      seen
        ? expected_revision === undefined || request_id || fact_id || reply_to || assignee_id
        : !request_id
    )
      throw new AppError('INVALID_INPUT', 400);
    const row = (
      await this.db.query('SELECT app.ticket_thread_write($1,$2,$3,$4,$5,$6,$7,$8) AS result', [
        p.credentialId,
        thread_id,
        action,
        request_id ?? null,
        fact_id ?? null,
        reply_to ?? null,
        assignee_id ?? null,
        expected_revision ?? null,
      ])
    ).rows[0]?.result as Row | null;
    if (!row) throw new AppError('NOT_FOUND', 404);
    if (row.invalid) throw new AppError('INVALID_INPUT', 400);
    if (row.conflict) throw new AppError('TICKET_THREAD_CONFLICT', 409);
    if (row.capacity) throw new AppError('TICKET_THREAD_LIMIT', 429);
    return { thread_id, ...row };
  }

  private async fetch(
    p: OrganizationPrincipal,
    mode: string,
    thread?: string,
    after = 0,
    afterId?: string,
  ) {
    const row = (
      await this.db.query('SELECT app.ticket_thread_read($1,$2,$3,$4,$5) AS result', [
        p.credentialId,
        mode,
        thread ?? null,
        after,
        afterId ?? null,
      ])
    ).rows[0]?.result;
    return row as Row | null;
  }
}
