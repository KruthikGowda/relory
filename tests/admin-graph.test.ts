import { describe, expect, it } from 'vitest';
import {
  eventSummary,
  graphForMode,
  graphModel,
  memoryKey,
  projectKey,
  sessionKey,
} from '../apps/admin/src/graph-model.js';
import type { Snapshot } from '../apps/admin/src/types.js';

function snapshot(): Snapshot {
  return {
    generated_at: '2026-11-12T10:00:00Z',
    organization_id: 'org',
    window_hours: 24,
    truncated: false,
    totals: { requests: 2, failures: 0, published_bytes: '0', retrieved_bytes: '12' },
    projects: [{ id: 'a' }, { id: 'b' }],
    dependencies: [
      { consumer_project_id: 'a', provider_project_id: 'b' },
      { consumer_project_id: 'b', provider_project_id: 'a' },
    ],
    records: [
      {
        id: 'a',
        project_id: 'b',
        kind: 'api_contract',
        state: 'active',
        audience: 'organization',
        current_version: 2,
      },
    ],
    sessions: [
      {
        id: 'a',
        project_id: 'a',
        subject_id: 'u',
        expires_at: '2026-11-12T20:00:00Z',
        revoked_at: null,
        last_seen: null,
        client_family: 'codex',
      },
    ],
    events: [
      {
        id: 'e',
        project_id: 'a',
        subject_id: 'u',
        session_id: 'a',
        operation: 'read_context',
        transport: 'mcp',
        outcome: 'ok',
        client_family: 'codex',
        input_bytes: 0,
        output_bytes: 12,
        duration_ms: 12,
        created_at: '2026-11-12T10:00:00Z',
        records: [{ id: 'a', provider_project_id: 'b', version: 1 }],
      },
    ],
  };
}

describe('metadata graph projection', () => {
  it('keeps entity types distinct and preserves cyclic dependency direction', () => {
    const model = graphModel(snapshot());
    expect(new Set(model.items.map((n) => n.id)).size).toBe(4);
    expect(
      model.links.filter((e) => e.kind === 'dependency').map((e) => [e.source, e.target]),
    ).toEqual([
      [projectKey('a'), projectKey('b')],
      [projectKey('b'), projectKey('a')],
    ]);
    expect(model.links.find((e) => e.kind === 'reference')).toMatchObject({
      source: sessionKey('a'),
      target: memoryKey('a'),
      count: 1,
    });
  });
  it('excludes off-project nodes, edges and events from a selected space', () => {
    const data = snapshot();
    const a = graphModel(data, 'a');
    expect(a.items.every((n) => n.project === 'a')).toBe(true);
    expect(a.links.some((e) => e.kind === 'dependency' || e.kind === 'reference')).toBe(false);
    const b = graphModel(data, 'b');
    expect(b.links.some((e) => e.kind === 'reference')).toBe(false);
    expect(graphModel(data, 'missing')).toEqual({ items: [], links: [] });
  });
  it('counts references per successful event and rejects dangling or inconsistent attribution', () => {
    const data = snapshot();
    data.events[0]!.records.push(...data.events[0]!.records);
    data.events.push({ ...data.events[0]!, id: 'e2' });
    data.events.push({ ...data.events[0]!, id: 'denied', outcome: 'denied' });
    data.events.push({
      ...data.events[0]!,
      id: 'bad',
      records: [{ id: 'a', provider_project_id: 'a', version: 2 }],
    });
    data.events.push({ ...data.events[0]!, id: 'missing', session_id: 'missing' });
    expect(graphModel(data).links.filter((e) => e.kind === 'reference')).toHaveLength(1);
    expect(graphModel(data).links.find((e) => e.kind === 'reference')?.count).toBe(2);
    data.records = [];
    expect(graphModel(data).links.some((e) => e.kind === 'reference')).toBe(false);
  });
  it('limits compact members explicitly and keeps every rendered edge connected', () => {
    const data = snapshot();
    data.records = Array.from({ length: 20 }, (_, i) => ({ ...data.records[0]!, id: `r${i}` }));
    const model = graphModel(data);
    const compact = graphForMode(model, 'spaces', false);
    expect(compact.omitted).toBe(14);
    const ids = new Set(compact.items.map((n) => n.id));
    expect(compact.links.every((e) => ids.has(e.source) && ids.has(e.target))).toBe(true);
    expect(graphForMode(model, 'spaces', true).omitted).toBe(0);
    expect(
      graphForMode(model, 'dependencies', false).items.every((n) => n.kind === 'project'),
    ).toBe(true);
    expect(graphForMode(model, 'access', false).items).toEqual([]);
  });
  it('caps dense observed graphs with an explicit omission count', () => {
    const data = snapshot();
    data.records = Array.from({ length: 40 }, (_, i) => ({ ...data.records[0]!, id: `r${i}` }));
    data.sessions = Array.from({ length: 20 }, (_, i) => ({ ...data.sessions[0]!, id: `s${i}` }));
    data.events = data.sessions.map((s, i) => ({
      ...data.events[0]!,
      id: `e${i}`,
      session_id: s.id,
      records: data.records.map((r) => ({
        id: r.id,
        provider_project_id: r.project_id,
        version: 1,
      })),
    }));
    const view = graphForMode(graphModel(data), 'access', true);
    expect(view.links).toHaveLength(600);
    expect(view.omittedLinks).toBe(200);
    const ids = new Set(view.items.map((n) => n.id));
    expect(view.links.every((e) => ids.has(e.source) && ids.has(e.target))).toBe(true);
  });

  it('does not invent references for failed calls or empty snapshots', () => {
    const data = snapshot();
    data.events[0]!.outcome = 'error';
    expect(graphForMode(graphModel(data), 'access', true).links).toEqual([]);
    data.projects = [];
    expect(graphModel(data)).toEqual({ items: [], links: [] });
  });
  it('reports bounded-sample percentiles and has an honest empty state', () => {
    expect(eventSummary([])).toEqual({ p50: null, p95: null, crossProject: 0 });
    const events = Array.from({ length: 20 }, (_, i) => ({
      ...snapshot().events[0]!,
      duration_ms: i + 1,
    }));
    expect(eventSummary(events)).toEqual({ p50: 10, p95: 19, crossProject: 20 });
  });
});
