import { z } from 'zod';

export const uuid = z.uuid();
export const kinds = z.enum([
  'decision',
  'convention',
  'api_contract',
  'component_contract',
  'database_change',
  'observation',
  'handoff',
]);
export const scopes = [
  'context:read',
  'context:read_restricted',
  'context:explore',
  'context:publish',
  'context:review',
  'work:write',
] as const;
export type Scope = (typeof scopes)[number];
export type Principal = Readonly<{
  organizationId: string;
  projectId: string;
  subjectId: string;
  sessionId: string;
  sourcePublisher: boolean;
  scopes: readonly Scope[];
}>;
export class AppError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message = code,
  ) {
    super(message);
  }
}
export const proposalInputSchema = z
  .strictObject({
    idempotency_key: z
      .string()
      .min(8)
      .max(128)
      .regex(/^[a-zA-Z0-9_-]+$/),
    record_id: uuid.optional(),
    supersedes_record_id: uuid.optional(),
    expected_version: z.number().int().positive().optional(),
    kind: kinds,
    title: z.string().trim().min(1).max(160),
    content: z
      .string()
      .trim()
      .min(1)
      .max(16000)
      .refine((value) => Buffer.byteLength(value, 'utf8') <= 16000),
    handoff: z
      .strictObject({
        completed: z.array(z.string().trim().min(1).max(300)).max(8),
        open_questions: z.array(z.string().trim().min(1).max(300)).max(8),
        next_actions: z.array(z.string().trim().min(1).max(300)).max(8),
      })
      .describe(
        'Required when kind is handoff; concise progress, open questions, and next actions.',
      )
      .optional(),
    declared_reference: z
      .strictObject({
        repository_ref: z.string().trim().min(1).max(256).optional(),
        branch: z.string().trim().min(1).max(256).optional(),
        commit_sha: z
          .string()
          .regex(/^([a-f0-9]{40}|[a-f0-9]{64})$/)
          .optional(),
        migration_id: z.string().trim().min(1).max(128).optional(),
      })
      .refine((reference) => Object.values(reference).some((value) => value !== undefined))
      .optional(),
    reusable: z
      .boolean()
      .default(false)
      .describe(
        'Agent decision: set true for a durable decision, convention, API contract, or component contract likely to help another dependent project. This requests reuse but does not grant visibility; provider policy and an explicit project dependency still gate sharing.',
      ),
    // Restricted records require the separately issued local-agent read scope.
    restricted: z.boolean().default(false),
    paths: z.array(z.string().max(256)).max(20).default([]),
    expires_in_seconds: z.number().int().min(60).max(2592000).optional(),
    valid_from: z.iso.datetime({ offset: true }).optional(),
    valid_until: z.iso.datetime({ offset: true }).optional(),
  })
  .refine(
    (x) =>
      (x.kind === 'observation' || Buffer.byteLength(x.content, 'utf8') <= 10000) &&
      Boolean(x.record_id) === Boolean(x.expected_version) &&
      !(x.record_id && x.supersedes_record_id) &&
      !(x.restricted && x.supersedes_record_id) &&
      (x.kind === 'handoff'
        ? x.handoff !== undefined && Buffer.byteLength(x.content, 'utf8') <= 1000
        : x.handoff === undefined) &&
      (!x.handoff ||
        Buffer.byteLength(
          [
            x.content,
            ...x.handoff.completed,
            ...x.handoff.open_questions,
            ...x.handoff.next_actions,
          ].join('\n'),
          'utf8',
        ) <= 6000) &&
      (!x.valid_until ||
        Date.parse(x.valid_until) > Date.parse(x.valid_from ?? new Date().toISOString())),
  );
export const proposalSchema = proposalInputSchema.transform((proposal) => ({
  ...proposal,
  expires_in_seconds:
    proposal.expires_in_seconds ?? (proposal.kind === 'handoff' ? 604800 : 2592000),
}));
export const taskProposalSchema = z
  .strictObject({
    kind: kinds,
    title: z.string().trim().min(1).max(160),
    content: z.string().trim().min(1).max(16000),
    paths: z.array(z.string().min(1).max(256)).max(20).default([]),
    reusable: z
      .boolean()
      .default(false)
      .describe(
        'Private by default; true explicitly requests reuse under server policy and authorization.',
      ),
    handoff: proposalInputSchema.shape.handoff,
  })
  .refine(
    (proposal) => proposal.kind === 'observation' || proposal.content.length <= 6000,
    'Selected contracts retain their existing size limit.',
  )
  .refine(
    (proposal) =>
      proposalInputSchema.safeParse({ ...proposal, idempotency_key: 'checkpoint_validation' })
        .success,
    'Checkpoint facts must satisfy the ordinary publication contract.',
  );
export const taskProposalsSchema = z
  .array(taskProposalSchema)
  .max(16)
  .default([])
  .refine(
    (value) => Buffer.byteLength(JSON.stringify(value)) <= 24000,
    'Checkpoint exceeds byte budget; publish overflow explicitly, never truncate.',
  );
export const privateCheckpointInputSchema = z.strictObject({
  review_id: z.string().regex(/^[0-9a-f]{12}$/),
  proposals: taskProposalsSchema,
});
export const completeTaskSchema = z.strictObject({ task_id: uuid, proposals: taskProposalsSchema });
export const checkpointCapsuleSchema = z.strictObject({
  task_id: uuid.optional(),
  review_id: z.string().regex(/^[0-9a-f]{12}$/),
  proposals: taskProposalsSchema,
  capture_origin: z.enum(['native_answer', 'native_workspace']).optional(),
  source_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  selection_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});
export const contextHookSchema = z
  .strictObject({
    event: z.enum(['prompt', 'before_edit', 'stop']),
    harness: z.enum(['claude', 'codex', 'pi']),
    client_session_id: z
      .string()
      .min(8)
      .max(128)
      .regex(/^[a-zA-Z0-9_-]+$/),
    turn_id: z
      .string()
      .max(128)
      .regex(/^[a-zA-Z0-9_-]*$/)
      .optional(),
    prompt: z.string().max(16000).optional(),
    stop_hook_active: z.union([z.boolean(), z.enum(['true', 'false'])]).optional(),
    review_ack: z.literal('nothing_new').optional(),
    review_id: z
      .string()
      .regex(/^[0-9a-f]{12}$/)
      .optional(),
    checkpoint_version: z
      .union([z.literal(1), z.literal(2), z.literal(3), z.literal(4)])
      .optional(),
    automatic_capture: z.literal(true).optional(),
    checkpoint_invalid: z.literal(true).optional(),
    checkpoint: checkpointCapsuleSchema.optional(),
    file_path: z.string().max(2048).optional(),
    expected_task_id: uuid.optional(),
    cwd: z.string().max(2048).optional(),
    paths: z.array(z.string().min(1).max(256)).max(20).default([]),
  })
  .refine(
    (x) =>
      (!x.checkpoint ||
        (x.event === 'stop' && !x.review_ack && !x.review_id && !x.checkpoint_invalid)) &&
      (!x.checkpoint_invalid || x.event === 'stop') &&
      (!x.expected_task_id || (x.event === 'before_edit' && x.paths.length > 0)) &&
      (!x.automatic_capture || (x.event === 'prompt' && x.checkpoint_version === 4)) &&
      (!x.checkpoint?.capture_origin ||
        (!!x.checkpoint.source_hash &&
          x.checkpoint.proposals.every(
            (p) =>
              p.kind === 'observation' &&
              !p.reusable &&
              (!p.paths.length ||
                (x.checkpoint?.capture_origin === 'native_workspace' &&
                  x.checkpoint_version === 4 &&
                  p.paths.every(
                    (path) =>
                      !path.startsWith('/') &&
                      !path.includes('\\') &&
                      !path.includes(':') &&
                      !path
                        .split('/')
                        .some((segment) => !segment || segment === '.' || segment === '..'),
                  ))),
          ))) &&
      (!x.checkpoint?.source_hash || !!x.checkpoint.capture_origin),
  );
export type ContextHook = z.infer<typeof contextHookSchema>;
export type CompleteTask = z.infer<typeof completeTaskSchema>;
export type CheckpointCapsule = z.infer<typeof checkpointCapsuleSchema>;
export const exploreSchema = z.strictObject({
  query: z.string().trim().min(1).max(512).optional(),
  project_id: uuid.optional(),
  after: uuid.optional(),
  limit: z.number().int().min(1).max(10).default(5),
  max_bytes: z.number().int().min(512).max(12000).default(2500),
});
// A project-local metadata page. Continuations must carry the original snapshot.
export const inventorySnapshotSchema = z.strictObject({
  revision: z.string().regex(/^\d{1,20}$/),
  epoch: z.string().regex(/^[a-f0-9]{32}$/),
  at: z.iso.datetime({ offset: true }),
});
export const inventorySchema = z
  .strictObject({
    after: uuid.optional(),
    snapshot: inventorySnapshotSchema.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  })
  .refine((value) => Boolean(value.after) === Boolean(value.snapshot), {
    message: 'Continuation requires its snapshot',
  });
export type Inventory = z.infer<typeof inventorySchema>;
export type InventorySnapshot = z.infer<typeof inventorySnapshotSchema>;
export const searchSchema = z.strictObject({
  query: z.string().trim().min(1).max(512),
  cursor: z.string().max(128).optional(),
  kinds: z.array(kinds).max(7).optional(),
  paths: z.array(z.string().min(1).max(256)).max(20).optional(),
  limit: z.number().int().min(1).max(10).default(5),
  max_bytes: z.number().int().min(512).max(12000).default(4000),
  as_of: z.iso.datetime({ offset: true }).optional(),
});
export const getContextSchema = z.strictObject({
  brief: z
    .enum(['compact', 'summary', 'impact', 'onboarding', 'maintenance', 'architecture'])
    .optional(),
  query: z.string().trim().min(1).max(512),
  paths: z.array(z.string().min(1).max(256)).max(20).default([]),
  kinds: z.array(kinds).max(7).optional(),
  limit: z.number().int().min(1).max(10).default(3),
  max_bytes: z.number().int().min(512).max(12000).default(2500),
  as_of: z.iso.datetime({ offset: true }).optional(),
});
export const startTaskSchema = z.strictObject({
  query: z.string().trim().min(1).max(512),
  summary: z.string().trim().min(1).max(512),
  paths: z.array(z.string().min(1).max(256)).min(1).max(20),
  idempotency_key: z
    .string()
    .min(8)
    .max(128)
    .regex(/^[a-zA-Z0-9_-]+$/),
  kinds: z.array(kinds).max(7).optional(),
  limit: z.number().int().min(1).max(10).default(3),
  max_bytes: z.number().int().min(512).max(12000).default(2500),
  as_of: z.iso.datetime({ offset: true }).optional(),
  ttl_seconds: z.number().int().min(60).max(7200).default(1800),
});
export const readSchema = z.strictObject({
  id: uuid,
  discovery_scope: z.enum(['project', 'authorized_projects']).optional(),
  inventory_snapshot: inventorySnapshotSchema.optional(),
  version: z.number().int().positive().optional(),
  section: z
    .strictObject({
      path: z.string().trim().min(1).max(240).optional(),
      json_pointer: z
        .string()
        .max(1024)
        .refine((value) => value === '' || value.startsWith('/'))
        .optional(),
      yaml_pointer: z
        .string()
        .max(1024)
        .refine((value) => value === '' || value.startsWith('/'))
        .optional(),
      symbol: z
        .string()
        .regex(/^[A-Za-z_$][A-Za-z0-9_$]*$/)
        .max(128)
        .optional(),
      max_bytes: z.number().int().min(512).max(8000).default(4000),
    })
    .refine(
      (value) =>
        [value.path, value.json_pointer, value.yaml_pointer, value.symbol].filter(
          (selector) => selector !== undefined,
        ).length === 1,
    )
    .optional(),
});
export const changesSchema = z.strictObject({
  cursor: z.string().max(128).optional(),
  limit: z.number().int().min(1).max(50).default(20),
});
const paths = z.array(z.string().min(1).max(256)).max(20).default([]);
export const workSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('announce'),
    summary: z.string().min(1).max(512),
    paths,
    ttl_seconds: z.number().int().min(60).max(7200).default(1800),
    idempotency_key: z
      .string()
      .min(8)
      .max(128)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
  }),
  z.strictObject({
    action: z.literal('heartbeat'),
    lease_id: uuid,
    expected_version: z.number().int().positive(),
    ttl_seconds: z.number().int().min(60).max(7200).default(1800),
  }),
  z.strictObject({
    action: z.literal('finish'),
    lease_id: uuid,
    expected_version: z.number().int().positive(),
  }),
]);
// MCP SDK v1 only advertises object-shaped tool inputs. Advertising the union directly
// produces an empty schema; the strict union above remains authoritative at execution.
export const workToolSchema = z.strictObject({
  action: z.enum(['announce', 'heartbeat', 'finish']),
  summary: workSchema.options[0].shape.summary.optional().describe('Required for announce.'),
  paths: workSchema.options[0].shape.paths
    .removeDefault()
    .optional()
    .describe('Project-relative paths for announce.'),
  ttl_seconds: z.number().int().min(60).max(7200).optional(),
  idempotency_key: workSchema.options[0].shape.idempotency_key,
  lease_id: uuid.optional().describe('Required for heartbeat/finish. Use the returned lease id.'),
  expected_version: z
    .number()
    .int()
    .positive()
    .optional()
    .describe('Required for heartbeat/finish. JSON number from the current lease, not a string.'),
});
export const conflictSchema = z.strictObject({ paths });
export const preEditCheckSchema = z.strictObject({
  task_id: uuid.optional(),
  paths: z.array(z.string().min(1).max(256)).min(1).max(20),
});
export const reviewSchema = z.strictObject({
  expected_version: z.number().int().positive(),
  state: z.enum(['accepted', 'revoked']),
});
export const reviewContextSchema = reviewSchema.extend({ id: uuid });
export const reviewQueueSchema = z.strictObject({
  cursor: z.string().max(128).optional(),
  limit: z.number().int().min(1).max(10).default(5),
});
export const contextFeedbackSchema = z.strictObject({
  id: uuid,
  version: z.number().int().positive(),
  rating: z.enum(['useful', 'not_relevant', 'stale', 'duplicate', 'conflicting', 'incomplete']),
});
export const sourceCandidateSchema = z.strictObject({
  source_id: uuid,
  commit_sha: z.string().regex(/^([a-f0-9]{40}|[a-f0-9]{64})$/),
  source_path: z.string().min(1).max(256),
  content_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  idempotency_key: z
    .string()
    .min(8)
    .max(128)
    .regex(/^[a-zA-Z0-9_-]+$/),
  kind: z.enum(['api_contract', 'component_contract']),
  title: z.string().trim().min(1).max(160),
  content: z
    .string()
    .min(1)
    .max(9000)
    .refine((value) => Buffer.byteLength(value, 'utf8') <= 9000),
});
export type Proposal = z.infer<typeof proposalSchema>;
export type SourceCandidate = z.infer<typeof sourceCandidateSchema>;
export const sourcePathRemovalSchema = z.strictObject({
  source_id: uuid,
  commit_sha: z.string().regex(/^([a-f0-9]{40}|[a-f0-9]{64})$/),
  source_path: z.string().min(1).max(256),
  idempotency_key: z
    .string()
    .min(8)
    .max(128)
    .regex(/^[a-zA-Z0-9_-]+$/),
});
export type SourcePathRemoval = z.infer<typeof sourcePathRemovalSchema>;
export type Explore = z.infer<typeof exploreSchema>;
export type Search = z.infer<typeof searchSchema>;
export type GetContext = z.infer<typeof getContextSchema>;
export type StartTask = z.infer<typeof startTaskSchema>;
export type Work = z.infer<typeof workSchema>;
export type ReviewQueue = z.infer<typeof reviewQueueSchema>;
export type ContextFeedback = z.infer<typeof contextFeedbackSchema>;
