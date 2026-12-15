import { afterAll, beforeAll, expect, test } from 'vitest';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Snapshot } from '../apps/admin/src/types.js';

type Props = { data: Snapshot; project: string };
let directory: string;
let Records: ComponentType<Props>;
let Sync: ComponentType<Props>;
let Events: ComponentType<Props & { events: Snapshot['events'] }>;

beforeAll(async () => {
  await mkdir(resolve('.local'), { recursive: true, mode: 0o700 });
  directory = await mkdtemp(resolve('.local/admin-journeys-'));
  const outfile = join(directory, 'components.mjs');
  await build({
    stdin: {
      contents: `export {default as Records} from './apps/admin/src/ContextRecords';
        export {default as Sync} from './apps/admin/src/MemorySync';
        export {ActivityTable as Events} from './apps/admin/src/ActivityTable';`,
      resolveDir: process.cwd(),
    },
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react-dom'],
    loader: { '.css': 'empty' },
  });
  ({ Records, Sync, Events } = await import(pathToFileURL(outfile).href));
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});

function fixture(): Snapshot {
  return {
    organization_id: 'org',
    generated_at: '2026-01-01T00:00:00Z',
    window_hours: 24,
    truncated: true,
    coverage: { records_truncated: true, events_truncated: true },
    projects: [
      { id: 'a', name: 'Project A' },
      { id: 'b', name: 'Project B' },
    ],
    records: [
      {
        id: 'ra',
        project_id: 'a',
        kind: 'decision',
        state: 'active',
        audience: 'project',
        current_version: 1,
        title: 'Alpha record',
      },
      {
        id: 'rb',
        project_id: 'b',
        kind: 'decision',
        state: 'active',
        audience: 'project',
        current_version: 1,
        title: 'Beta record',
      },
    ],
    events: ['a', 'b'].map((p) => ({
      id: p,
      project_id: p,
      subject_id: 'user',
      session_id: 'session',
      operation: 'get_context',
      transport: 'mcp',
      outcome: 'ok',
      client_family: 'codex',
      input_bytes: 0,
      output_bytes: 0,
      duration_ms: 1,
      created_at: '2026-01-01T00:00:00Z',
      records: [],
    })),
    memory_sync: {
      checked_at: '2026-01-01T00:00:00Z',
      discovery: [],
      entries: [
        {
          id: 'sa',
          project_id: 'a',
          harness: 'Codex',
          title: 'Alpha sync',
          status: 'needs_review',
        },
        { id: 'sb', project_id: 'b', harness: 'Claude', title: 'Beta sync', status: 'synced' },
      ],
    },
    dependencies: [],
    sessions: [],
    totals: { requests: 2, failures: 0, published_bytes: '0', retrieved_bytes: '0' },
  };
}

test('records and sync respect project scope and describe limited coverage', () => {
  const data = fixture();
  const records = renderToStaticMarkup(createElement(Records, { data, project: 'a' }));
  expect(records).toContain('Alpha record');
  expect(records).not.toContain('Beta record');
  expect(records).toContain('snapshot is limited');
  const sync = renderToStaticMarkup(createElement(Sync, { data, project: 'a' }));
  expect(sync).toContain('Alpha sync');
  expect(sync).toContain('Review needed');
  expect(sync).not.toContain('Beta sync');
});
test('activity explains sample coverage and filters to the selected project', () => {
  const data = fixture();
  const html = renderToStaticMarkup(
    createElement(Events, { data, events: data.events, project: 'a' }),
  );
  expect(html).toContain('Older events may be outside this sample');
  expect(html).toContain('1 event');
  expect(html).not.toContain('Project B');
});
