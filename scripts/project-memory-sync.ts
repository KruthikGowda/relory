import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { proposalInputSchema, uuid } from '../packages/domain/src/index.js';
import { assertSafe } from '../packages/security/src/index.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const title = z.string().trim().min(1).max(120);
const harness = z.enum(['Claude', 'Codex', 'Sensei']);
export const memorySyncEntrySchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  project_id: uuid,
  harness,
  title,
  source: z.string().max(2048).refine(isAbsolute),
  heading: z
    .string()
    .regex(/^#{1,6} .+/)
    .max(240)
    .optional(),
  summary: z.string().trim().min(80).max(2400),
  approval_sha256: fingerprint.optional(),
});
export type MemorySyncEntry = z.infer<typeof memorySyncEntrySchema>;
export const memorySyncReceiptSchema = z.strictObject({
  project_id: uuid,
  record_id: uuid,
  version: z.number().int().positive(),
  approval_sha256: fingerprint,
  synced_at: z.iso.datetime(),
});
export type MemorySyncReceipt = z.infer<typeof memorySyncReceiptSchema>;
const syncRow = z.strictObject({
  id: memorySyncEntrySchema.shape.id,
  project_id: uuid,
  harness,
  title,
  status: z.enum(['synced', 'unchanged', 'needs_review', 'source_unavailable', 'held', 'failed']),
  record_id: uuid.optional(),
  version: z.number().int().positive().optional(),
  synced_at: z.iso.datetime().optional(),
});
export type MemorySyncRow = z.infer<typeof syncRow>;
export const memoryDiscoverySchema = z.strictObject({
  project_id: uuid,
  harness,
  source: memorySyncEntrySchema.shape.source,
  heading_prefix: z
    .string()
    .regex(/^#{1,6} .+/)
    .max(240)
    .optional(),
});
export const memoryReviewSchema = z.strictObject({
  project_id: uuid,
  harness,
  source: memorySyncEntrySchema.shape.source,
  heading: memorySyncEntrySchema.shape.heading,
  source_sha256: fingerprint,
  disposition: z.enum(['duplicate', 'personal', 'historical', 'restricted']),
});
export type MemoryReview = z.infer<typeof memoryReviewSchema>;
export const memorySyncReportSchema = z.strictObject({
  organization_id: uuid,
  checked_at: z.iso.datetime(),
  entries: z.array(syncRow).max(100),
  discovery: z
    .array(
      z.strictObject({
        project_id: uuid,
        harness,
        available: z.boolean(),
        unreviewed: z.number().int().min(0).max(300),
        reviewed: z.number().int().min(0).max(300).default(0),
      }),
    )
    .max(20),
});

export async function readMemorySource(entry: Pick<MemorySyncEntry, 'source' | 'heading'>) {
  const handle = await open(
    entry.source,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.size > 262144 || before.uid !== process.getuid?.())
      throw Error();
    const buffer = Buffer.alloc(262145);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const after = await handle.stat();
    if (bytesRead !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs)
      throw Error();
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead));
    if (!entry.heading) return text;
    const lines = text.split(/\r?\n/);
    const start = lines.indexOf(entry.heading);
    if (start === -1 || lines.lastIndexOf(entry.heading) !== start) throw Error();
    const level = entry.heading.indexOf(' ');
    const end = lines.findIndex(
      (line, index) => index > start && /^#{1,6} /.test(line) && line.indexOf(' ') <= level,
    );
    return lines
      .slice(start, end === -1 ? undefined : end)
      .join('\n')
      .trimEnd();
  } finally {
    await handle.close();
  }
}

export async function discoverMemorySources(
  group: z.infer<typeof memoryDiscoverySchema>,
  tracked: MemorySyncEntry[],
): Promise<Pick<MemorySyncEntry, 'source' | 'heading'>[]> {
  const existing = tracked.filter(
    (entry) => entry.project_id === group.project_id && entry.harness === group.harness,
  );
  const prefix = group.heading_prefix;
  if (prefix) {
    const source = await readMemorySource(group);
    return [...new Set(source.split(/\r?\n/))]
      .filter(
        (heading) =>
          heading.startsWith(prefix) &&
          !existing.some((entry) => entry.source === group.source && entry.heading === heading),
      )
      .slice(0, 300)
      .map((heading) => ({ source: group.source, heading }));
  }
  const files = await readdir(group.source, { withFileTypes: true });
  return files
    .filter(
      (file) =>
        file.isFile() &&
        /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.md$/.test(file.name) &&
        !/^(memory|readme|index)\.md$|\.backup[.-]/i.test(file.name) &&
        !existing.some((entry) => entry.source === join(group.source, file.name)),
    )
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 300)
    .map((file) => ({ source: join(group.source, file.name) }));
}

// A summary is the publication boundary. Never mine the private source for
// additional metadata. Only promote standalone, repository-relative filenames.
export function reviewedMemoryPaths(summary: string): string[] {
  const paths = new Set<string>();
  for (const token of summary.split(/\s+/)) {
    const path = token.replace(/[.,;]$/, '').replace(/^`([^`]+)`$/, '$1');
    if (
      path.length <= 256 &&
      /^(?:[\w-][\w.-]*\/){1,16}[\w-][\w.-]*\.(?:[jt]sx?|md|css|scss|py|go|java|vue|sql)$/.test(
        path,
      ) &&
      !/(?:^|\/)(?:secrets?|credentials?|node_modules|vendor|dist)(?:[./]|$)/i.test(path)
    )
      paths.add(path);
    if (paths.size === 8) break;
  }
  return [...paths].sort();
}

export function memoryApproval(entry: MemorySyncEntry, source: string) {
  const { approval_sha256: _approval, ...reviewed } = entry;
  const paths = reviewedMemoryPaths(reviewed.summary);
  // Older approvals for plain text stay valid. Newly promoted paths need review.
  return digest(JSON.stringify([reviewed, digest(source), ...(paths.length ? [paths] : [])]));
}

export async function checkMemoryReviews(
  group: z.infer<typeof memoryDiscoverySchema>,
  candidates: Awaited<ReturnType<typeof discoverMemorySources>>,
  reviews: MemoryReview[],
) {
  const pending: typeof candidates = [];
  for (const candidate of candidates) {
    const review = reviews.find(
      (entry) =>
        entry.project_id === group.project_id &&
        entry.harness === group.harness &&
        entry.source === candidate.source &&
        entry.heading === candidate.heading,
    );
    const current = review ? await readMemorySource(candidate).catch(() => undefined) : undefined;
    if (current === undefined || review?.source_sha256 !== digest(current)) pending.push(candidate);
  }
  return { pending, reviewed: candidates.length - pending.length };
}

export function sameMemoryPayload(
  current: { title: string; content: string; paths?: readonly string[] },
  proposal: { title: string; content: string; paths?: readonly string[] },
) {
  return (
    current.title === proposal.title &&
    current.content === proposal.content &&
    JSON.stringify([...(current.paths ?? [])].sort()) ===
      JSON.stringify([...(proposal.paths ?? [])].sort())
  );
}

// The 21-day refresh only exists to renew short-lived observations. A retained
// observation needs no refresh, even if a reviewed source changed around it.
export function matchesRetainedObservation(
  previous: MemorySyncReceipt,
  current: {
    id: string;
    provider_project_id: string;
    version: number;
    title: string;
    content: string;
    paths?: readonly string[];
    expires_at: string;
  },
  proposal: { title: string; content: string; paths?: readonly string[] },
) {
  return (
    current.id === previous.record_id &&
    current.provider_project_id === previous.project_id &&
    current.version === previous.version &&
    sameMemoryPayload(current, proposal) &&
    Date.parse(current.expires_at) === Date.parse('9999-12-31T00:00:00Z')
  );
}

export async function prepareMemorySync(
  entry: MemorySyncEntry,
  source: string,
  previous?: MemorySyncReceipt,
) {
  const approval = memoryApproval(entry, source);
  if (previous && previous.project_id !== entry.project_id) return { status: 'held' as const };
  if (approval !== entry.approval_sha256) return { status: 'needs_review' as const };
  const renewalWindow = 21 * 24 * 60 * 60 * 1000;
  if (
    previous?.approval_sha256 === approval &&
    Date.now() - Date.parse(previous.synced_at) < renewalWindow
  )
    return { status: 'unchanged' as const };
  const nonce = digest(
    JSON.stringify([entry.id, approval, previous?.record_id, previous?.version]),
  );
  try {
    const proposal = proposalInputSchema.parse({
      idempotency_key: 'memory_sync_' + nonce.match(/.{8}/g)!.join('_'),
      ...(previous ? { record_id: previous.record_id, expected_version: previous.version } : {}),
      kind: 'observation',
      title: entry.title,
      paths: reviewedMemoryPaths(entry.summary),
      content:
        'Reviewed project observation from ' +
        entry.harness +
        ' memory. Verify current behavior before acting.\n\n' +
        entry.summary,
      reusable: false,
      restricted: false,
      expires_in_seconds: 2592000,
    });
    await assertSafe(proposal);
    return { status: 'ready' as const, proposal, approval };
  } catch {
    return { status: 'held' as const };
  }
}
