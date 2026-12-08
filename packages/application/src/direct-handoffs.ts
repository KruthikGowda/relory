import { z } from 'zod';
import { AppError, uuid } from '../../domain/src/index.js';
import { assertSafe } from '../../security/src/index.js';
import type { Database } from '../../storage/src/index.js';
import type { OrganizationPrincipal } from './organization-access.js';

export const directHandoffReadSchema = z.strictObject({
  view: z
    .enum(['templates', 'inbox', 'pending'])
    .default('inbox')
    .describe(
      'Personal inbox by default. Use pending for an unread indicator or templates to find approved requests.',
    ),
  before: uuid.optional().describe('Use next_cursor from the previous page.'),
});

export const coordinationEnvironment = z.enum(['pilot', 'development', 'staging', 'production']);
const coordinationUpdate = z.strictObject({
  environment: coordinationEnvironment,
  topic: z.enum([
    'connectivity',
    'gateway',
    'configuration',
    'deployment',
    'health_check',
    'smoke_test',
  ]),
  state: z.enum(['checking', 'ready', 'blocked', 'completed', 'needs_input']),
  checks: z
    .strictObject({
      passed: z.number().int().min(0).max(1000),
      failed: z.number().int().min(0).max(1000),
    })
    .optional(),
});

export const directHandoffActionSchema = z.strictObject({
  action: z.enum([
    'send',
    'send_update',
    'draft_note',
    'seen',
    'mark_seen',
    'acknowledge',
    'acknowledged',
    'block',
    'blocked',
    'mark_ready',
    'ready',
    'resolve',
    'resolved',
  ]),
  template_id: uuid
    .optional()
    .describe('Select the exact recipient and authorized route from the template list.'),
  request_id: uuid
    .optional()
    .describe('Required when sending. Generate once and reuse for retries.'),
  coordination_update: coordinationUpdate
    .optional()
    .describe(
      'Required for send_update. Use known values from the user, and omit check counts when unknown.',
    ),
  note: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .refine((value) => Buffer.byteLength(value) <= 1000)
    .optional()
    .describe(
      'Free-text coordination draft. Visible to the sender’s Relory operator for review before delivery.',
    ),
  handoff_id: uuid.optional().describe('Required for inbox actions.'),
  reply_to: uuid
    .optional()
    .describe('For draft_note replies, the received handoff ID you are replying to.'),
  expected_version: z
    .number()
    .int()
    .min(1)
    .max(1000000)
    .optional()
    .describe('Required for inbox actions. Use the version returned by the inbox.'),
});

type Row = Record<string, unknown>;
const handoffActions = {
  mark_seen: 'seen',
  acknowledge: 'acknowledged',
  block: 'blocked',
  mark_ready: 'ready',
  resolve: 'resolved',
} as const;

export class DirectHandoffs {
  constructor(private readonly db: Database) {}

  async read(
    p: OrganizationPrincipal,
    mode: 'inbox' | 'templates' | 'available' | 'pending',
    before?: string,
  ) {
    const row = await this.query('SELECT app.direct_handoff_read($1,$2,$3) AS result', [
      p.credentialId,
      mode,
      before ?? null,
    ]);
    if (!row) throw new AppError('SERVICE_UNAVAILABLE', 503);
    if (mode === 'available') return row;
    if (mode === 'pending') {
      if (typeof row.teammate !== 'string' || !/^[\p{L}][\p{L} .'’_-]{0,79}$/u.test(row.teammate))
        delete row.teammate;
      else
        await assertSafe(row.teammate).catch(() => {
          delete row.teammate;
        });
      if (row.pending === true) {
        const generic = 'Relory has unread teammate handoffs.';
        const teammate = row.teammate;
        row.notice = !teammate
          ? generic
          : row.reply === true
            ? `Relory: ${teammate} replied to a handoff. Ask whether to pick it up.`
            : row.outgoing === true
              ? `${generic} ${teammate} updated a handoff.`
              : `${generic} ${teammate} sent you a handoff update.`;
      }
      return row;
    }
    const rows = (mode === 'inbox' ? row.handoffs : row.templates) as Row[];
    await assertSafe(
      rows.map((entry) => ({
        template: entry.template ?? entry.template_name,
        request: entry.request ?? entry.approved_request,
        teammate: entry.teammate ?? entry.recipient,
        handle: entry.teammate_handle ?? entry.recipient_handle,
        destination: entry.destination_project,
      })),
    );
    // Keep the full MCP result below the ordinary ContextService output budget.
    while (rows.length > 1 && Buffer.byteLength(JSON.stringify(row)) > 16000) {
      rows.pop();
      row.has_more = true;
    }
    if (row.has_more) row.next_cursor = rows.at(-1)?.[mode === 'inbox' ? 'id' : 'template_id'];
    return row;
  }

  async notice(p: OrganizationPrincipal) {
    const result = await this.read(p, 'pending');
    return typeof result.notice === 'string' ? result.notice : undefined;
  }

  async act(p: OrganizationPrincipal, input: z.infer<typeof directHandoffActionSchema>) {
    const {
      action,
      template_id,
      request_id,
      handoff_id,
      expected_version,
      coordination_update,
      note,
      reply_to,
    } = input;
    let result;
    if (action === 'draft_note' || action === 'send' || action === 'send_update') {
      if (
        !template_id ||
        !request_id ||
        handoff_id ||
        expected_version !== undefined ||
        Boolean(coordination_update) !== (action === 'send_update') ||
        Boolean(note) !== (action === 'draft_note') ||
        (reply_to && action !== 'draft_note')
      )
        throw new AppError('INVALID_INPUT', 400);
      if (note) await assertSafe(note);
      result = note
        ? await this.query('SELECT app.draft_direct_handoff($1,$2,$3,$4,$5) AS result', [
            p.credentialId,
            template_id,
            request_id,
            note,
            reply_to ?? null,
          ])
        : coordination_update
          ? await this.query('SELECT app.direct_handoff_send_update($1,$2,$3,$4) AS result', [
              p.credentialId,
              template_id,
              request_id,
              coordination_update,
            ])
          : await this.query('SELECT app.direct_handoff_send($1,$2,$3) AS result', [
              p.credentialId,
              template_id,
              request_id,
            ]);
    } else {
      if (
        !handoff_id ||
        expected_version === undefined ||
        template_id ||
        request_id ||
        coordination_update ||
        note ||
        reply_to
      )
        throw new AppError('INVALID_INPUT', 400);
      result = await this.query('SELECT app.direct_handoff_update($1,$2,$3,$4) AS result', [
        p.credentialId,
        handoff_id,
        expected_version,
        handoffActions[action as keyof typeof handoffActions] ?? action,
      ]);
    }
    if (!result) throw new AppError('NOT_FOUND', 404);
    if (result.invalid) throw new AppError('INVALID_INPUT', 400);
    if (result.conflict || result.expired) throw new AppError('HANDOFF_CONFLICT', 409);
    if (result.capacity) throw new AppError('HANDOFF_LIMIT', 429);
    return result;
  }

  async listDrafts() {
    const result = await this.db.query('SELECT app.control_handoff_drafts() AS draft');
    const drafts = result.rows.map((row) => row.draft);
    await assertSafe(drafts);
    return drafts;
  }

  async approveDraft(raw: unknown) {
    const { id, digest } = z
      .strictObject({
        id: uuid,
        digest: z.string().regex(/^[a-f0-9]{64}$/),
        verified_coordination_only: z.literal(true),
      })
      .parse(raw);
    const result = await this.query('SELECT app.control_approve_handoff_draft($1,$2) AS result', [
      id,
      digest,
    ]);
    if (!result) throw new AppError('NOT_FOUND', 404);
    if (result.conflict) throw new AppError('HANDOFF_CONFLICT', 409);
    if (result.capacity) throw new AppError('HANDOFF_LIMIT', 429);
    return result;
  }

  private async query(sql: string, params: unknown[]) {
    const row = (await this.db.query(sql, params)).rows[0];
    return row?.result as Row | null;
  }
}
