import { afterAll, beforeAll, expect, test } from 'vitest';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'esbuild';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Snapshot } from '../apps/admin/src/types.js';
let directory: string;
let LiveRuns: ComponentType<{ data: Snapshot; project: string }>;
beforeAll(async () => {
  // Exercise the real UI through its JSX build without changing the API's
  // NodeNext compiler boundary or importing test-only code into the app.
  await mkdir(resolve('.local'), { recursive: true, mode: 0o700 });
  directory = await mkdtemp(resolve('.local/live-runs-render-'));
  const outfile = join(directory, 'component.mjs');
  await build({
    entryPoints: ['apps/admin/src/LiveRuns.tsx'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    jsx: 'automatic',
    external: ['react', 'react-dom'],
  });
  LiveRuns = (await import(pathToFileURL(outfile).href)).default;
});
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});
type Run = NonNullable<Snapshot['observations']>['runs'][number];
const snapshot = (usage: Run['usage'], registered = true): Snapshot => ({
  generated_at: new Date().toISOString(),
  organization_id: 'fixture',
  window_hours: 24,
  truncated: false,
  projects: [],
  records: [],
  dependencies: [],
  sessions: [],
  events: [],
  totals: { requests: 0, failures: 0, published_bytes: '0', retrieved_bytes: '0' },
  observations: {
    status: 'available',
    runs: registered
      ? [
          {
            id: 'run',
            project_id: 'project',
            credential_id: 'credential',
            subject_id: 'subject',
            harness: 'codex_cli',
            label: 'Fixture task',
            started_at: new Date().toISOString(),
            finished_at: null,
            status: 'running',
            usage,
          },
        ]
      : [],
  },
});
test('missing run counters are unavailable, while measured zero tokens remain zero', () => {
  for (const data of [snapshot(null, false), snapshot(null)]) {
    const html = renderToStaticMarkup(createElement(LiveRuns, { data, project: '' }));
    expect(html.match(/<strong>Unavailable<\/strong>/g)).toHaveLength(2);
    expect(html).toContain('<a href="#activity">View all project activity</a>');
  }
  const zero = renderToStaticMarkup(
    createElement(LiveRuns, {
      data: snapshot({
        input_tokens: 0,
        output_tokens: 0,
        cache_read_tokens: null,
        cache_write_tokens: null,
        reasoning_tokens: null,
        accounting_units: 1,
      }),
      project: '',
    }),
  );
  expect(zero).not.toContain('<strong>Unavailable</strong>');
  // A separate review metric may also be zero. Verify the labelled counters independently.
  const metrics = zero
    .split('<article class="metric">')
    .slice(1)
    .map((card) => card.split('</article>')[0]!);
  for (const label of [
    'Reported input tokens',
    'Reported output tokens',
    'Successful review events',
  ]) {
    expect(metrics.find((card) => card.includes(label))).toContain('<strong>0</strong>');
  }
});
