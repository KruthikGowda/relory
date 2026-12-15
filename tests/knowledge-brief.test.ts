import { describe, expect, it } from 'vitest';
import {
  buildKnowledgeBrief,
  type KnowledgeBriefRecord,
} from '../packages/application/src/knowledge-brief.js';

const record = (
  id: string,
  title: string,
  content: string,
  overrides: Partial<KnowledgeBriefRecord> = {},
): KnowledgeBriefRecord => ({
  id,
  version: 1,
  project_id: 'portal',
  kind: 'note',
  title,
  content,
  state: 'recorded',
  paths: ['src/refunds/create.ts'],
  created_at: '2026-01-01T00:00:00.000Z',
  expires_at: '2027-01-01T00:00:00.000Z',
  ...overrides,
});

describe('deterministic knowledge briefs', () => {
  it('builds stable project, module and entity navigation with versioned citations', () => {
    const rows = [
      record(
        'setup-1',
        'Onboarding setup',
        'Install the local dependencies and configure the test credential.',
        {
          kind: 'onboarding',
          paths: ['src/auth/setup.ts'],
        },
      ),
      record('decision-1', 'RefundApi decision', 'The API contract is recorded for review.', {
        kind: 'decision',
        title: 'RefundApi decision',
      }),
    ];
    const first = buildKnowledgeBrief(rows, { now: '2026-02-01T00:00:00.000Z' });
    const second = buildKnowledgeBrief(rows, { now: '2026-02-01T00:00:00.000Z' });
    expect(first).toEqual(second);
    expect(first.hierarchy[0]).toMatchObject({ project_id: 'portal', records: 2 });
    expect(first.hierarchy[0]?.modules.map((item) => item.name)).toContain('src/auth');
    expect(first.overview[0]?.citations[0]).toMatchObject({
      record_id: 'setup-1',
      version: 1,
      project_id: 'portal',
    });
    expect(first.overview.every((item) => item.citations.length > 0)).toBe(true);
  });

  it('returns query-sensitive impact while preserving the input order for ties', () => {
    const rows = [
      record('first', 'RefundApi contract', 'The API is recorded.', {
        paths: ['src/refunds/create.ts'],
      }),
      record('second', 'RefundApi test', 'A test pointer for the API.', {
        paths: ['tests/refunds.test.ts'],
      }),
      record('other', 'Unrelated note', 'No matching identifier.', { paths: ['src/other.ts'] }),
    ];
    const brief = buildKnowledgeBrief(rows, { query: 'RefundApi', mode: 'impact' });
    expect(brief.mode).toBe('impact');
    expect(brief.overview[0]?.citations[0]?.record_id).toBe('first');
    expect(brief).not.toHaveProperty('query');
    expect(brief.impact.length).toBeGreaterThan(0);
  });

  it('reports duplicate, conflict, aging and authorized replacement signals', () => {
    const rows = [
      record('old', 'Release decision', 'Old state.', {
        state: 'draft',
        implementation_state: 'planned',
        created_at: '2025-01-01T00:00:00.000Z',
        expires_at: '2025-02-01T00:00:00.000Z',
      }),
      record('new', 'Release decision', 'New state.', {
        state: 'active',
        implementation_state: 'done',
        supersedes_record_id: 'old',
      }),
    ];
    const brief = buildKnowledgeBrief(rows, {
      mode: 'maintenance',
      now: '2026-02-01T00:00:00.000Z',
    });
    expect(brief.maintenance.duplicates.length).toBeGreaterThan(0);
    expect(brief.maintenance.conflicts.length).toBeGreaterThan(0);
    expect(brief.maintenance.aging.length).toBeGreaterThan(0);
    expect(brief.maintenance.replacements[0]?.citations[0]?.record_id).toBe('new');
    expect(brief.maintenance.replacements[0]?.text).toContain('old');
  });

  it('bounds output without dropping the hierarchy property and removes unsafe controls', () => {
    const rows = Array.from({ length: 18 }, (_, index) =>
      record(
        `r-${index}`,
        `Risk ${index}`,
        `A long recorded value ${'x'.repeat(900)}\u0000\u007f\u0085`,
        {
          kind: 'risk',
        },
      ),
    );
    const brief = buildKnowledgeBrief(rows, {
      mode: 'impact',
      maxBytes: 1_000,
      now: '2026-02-01T00:00:00.000Z',
    });
    const serialized = JSON.stringify(brief);
    expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThanOrEqual(1_000);
    expect(brief.hierarchy).toBeDefined();
    expect(brief.truncated).toBe(true);
    expect(
      [...serialized].some((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code < 0x20 || (code >= 0x7f && code <= 0x9f);
      }),
    ).toBe(false);
  });
});
