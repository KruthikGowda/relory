import { expect, test } from 'vitest';
import { runWindowModel } from '../apps/admin/src/run-model.js';
import type { Snapshot } from '../apps/admin/src/types.js';
test('run view excludes earlier credential activity and correlates only later cross-agent deliveries', () => {
  const run = (id: string) => ({
    credential_id: id,
    project_id: 'p',
    started_at: '2026-11-12T10:00:00Z',
    finished_at: '2026-11-12T11:00:00Z',
  });
  const event = (
    id: string,
    session_id: string,
    operation: string,
    created_at: string,
    version = 1,
    provider_project_id = 'p',
  ) => ({
    id,
    session_id,
    operation,
    created_at,
    project_id: 'p',
    outcome: 'ok',
    records: [{ id: 'record', version, provider_project_id }],
  });
  const data = {
    observations: { runs: [run('claude'), run('codex')] },
    events: [
      event('old', 'claude', 'complete_task', '2026-11-12T09:59:00Z'),
      event('publish', 'claude', 'complete_task', '2026-11-12T10:01:00Z'),
      event('own', 'claude', 'read_context', '2026-11-12T10:02:00Z'),
      event('read', 'codex', 'read_context', '2026-11-12T10:03:00Z'),
      event('unobserved-version', 'codex', 'read_context', '2026-11-12T10:04:00Z', 2),
      event('different-provider', 'codex', 'read_context', '2026-11-12T10:05:00Z', 1, 'other'),
      event('publish-v2', 'claude', 'propose_context', '2026-11-12T10:07:00+00:00', 2),
      event('read-v2', 'codex', 'read_context', '2026-11-12T15:38:00+05:30', 2),
    ],
    work_leases: [
      { id: 'old', session_id: 'claude', project_id: 'p', created_at: '2026-11-12T09:59:00Z' },
      { id: 'new', session_id: 'claude', project_id: 'p', created_at: '2026-11-12T10:01:00Z' },
    ],
  } as unknown as Snapshot;
  const model = runWindowModel(data, 'p');
  expect(model.events).toHaveLength(7);
  expect(model.leases.map((l) => l.id)).toEqual(['new']);
  expect(model.transfers).toMatchObject([
    { record_id: 'record', version: 1, from: 'claude', to: 'codex', deliveries: 1 },
    { record_id: 'record', version: 2, from: 'claude', to: 'codex', deliveries: 1 },
  ]);
  expect(runWindowModel(data, 'other').events).toEqual([]);
});

test('run boundaries compare instants rather than timestamp strings', () => {
  const data = {
    observations: {
      runs: [
        {
          credential_id: 'actor',
          project_id: 'project',
          started_at: '2026-11-12T15:30:00+05:30',
          finished_at: '2026-11-12T16:30:00+05:30',
        },
      ],
    },
    events: [
      {
        id: 'inside',
        session_id: 'actor',
        project_id: 'project',
        created_at: '2026-11-12T10:30:00Z',
        operation: 'get_context',
        outcome: 'ok',
        records: [],
      },
      {
        id: 'outside',
        session_id: 'actor',
        project_id: 'project',
        created_at: '2026-11-12T11:00:01Z',
        operation: 'get_context',
        outcome: 'ok',
        records: [],
      },
    ],
  } as unknown as Snapshot;
  expect(runWindowModel(data, 'project').events.map((e) => e.id)).toEqual(['inside']);
});
