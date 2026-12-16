import { createHash, randomUUID } from 'node:crypto';
import { expect, test } from 'vitest';
import {
  memoryApproval,
  prepareMemorySync,
  reviewedMemoryPaths,
  sameMemoryPayload,
  type MemorySyncEntry,
} from '../scripts/project-memory-sync.js';

test('only standalone, bounded relative code references can become path markers', () => {
  expect(
    reviewedMemoryPaths(
      'See packages/shared/src/httpClient.ts, docs/onboarding.md. `apps/web/view.test.tsx` docs/onboarding.md',
    ),
  ).toEqual(['apps/web/view.test.tsx', 'docs/onboarding.md', 'packages/shared/src/httpClient.ts']);
  expect(
    reviewedMemoryPaths(
      '/Users/owner/private.ts ../dir/file.ts ..\\private.ts docs/../../elsewhere.ts https://example.test/dir/app.ts //host/app.ts ~/foo/file.ts repo/.env.ts docs/secrets.md dist/app.ts src/test.ts?query a/.git/index.ts GET /api/foo.js',
    ),
  ).toEqual([]);
  expect(
    reviewedMemoryPaths(Array.from({ length: 20 }, (_, i) => 'src/file' + i + '.ts').join(' ')),
  ).toHaveLength(8);
});
test('approval binds promoted markers but raw source paths never enter the proposal', async () => {
  const entry: MemorySyncEntry = {
    id: 'test-client',
    project_id: randomUUID(),
    harness: 'Claude',
    title: 'Client selection',
    source: '/tmp/fixture.md',
    summary:
      'Trace the active client from the caller and check the shared client behavior before making changes.',
  };
  const source = 'A private path local/unreviewed.ts';
  const hash = (s: string) => createHash('sha256').update(s).digest('hex');
  const legacy = (value: MemorySyncEntry) => hash(JSON.stringify([value, hash(source)]));
  expect(memoryApproval(entry, source)).toBe(legacy(entry));
  entry.summary += ' See src/client.ts and src/client.test.ts.';
  expect(await prepareMemorySync({ ...entry, approval_sha256: legacy(entry) }, source)).toEqual({
    status: 'needs_review',
  });
  const approved = { ...entry, approval_sha256: memoryApproval(entry, source) };
  const result = await prepareMemorySync(approved, source);
  if (result.status !== 'ready') throw Error('Expected reviewed proposal');
  expect(result.proposal.paths).toEqual(['src/client.test.ts', 'src/client.ts']);
  expect(result.proposal.content).not.toContain('local/unreviewed.ts');
  expect(result.proposal.reusable).toBe(false);
  expect(sameMemoryPayload({ ...result.proposal, paths: [] }, result.proposal)).toBe(false);
  expect(
    sameMemoryPayload(
      { ...result.proposal, paths: [...result.proposal.paths].reverse() },
      result.proposal,
    ),
  ).toBe(true);
  expect(await prepareMemorySync(approved, source + ' edited')).toEqual({ status: 'needs_review' });
});
