import type { Snapshot } from './types.js';
import { projectName, userName, clientName } from './labels.js';

export type GraphMode = 'atlas' | 'mindmap' | 'spaces' | 'dependencies' | 'access' | 'matrix';
export type GraphItem = {
  id: string;
  kind: 'project' | 'memory' | 'session';
  project: string;
  title: string;
  subtitle: string;
  details: Record<string, unknown>;
};
export type GraphLink = {
  id: string;
  source: string;
  target: string;
  kind: 'dependency' | 'reference' | 'binding';
  count: number;
};
export const projectKey = (id: string) => `project:${id}`;
export const memoryKey = (id: string) => `memory:${id}`;
export const sessionKey = (id: string) => `session:${id}`;
export const shortId = (id: string) => id.slice(0, 8);

// This projection never fetches content or widens the collector's organization scope.
// All links require both endpoints in the selected project set. Namespaced IDs
// keep different entity types distinct even if their UUID values happen to match.
export function graphModel(data: Snapshot, project = '') {
  const projects = data.projects.filter((p) => !project || p.id === project);
  const projectIds = new Set(projects.map((p) => p.id));
  const records = data.records.filter((r) => projectIds.has(r.project_id));
  const sessions = data.sessions.filter((s) => projectIds.has(s.project_id));
  const items: GraphItem[] = [
    ...projects.map((p): GraphItem => ({
      id: projectKey(p.id),
      kind: 'project',
      project: p.id,
      title: projectName(data, p.id),
      subtitle: `${records.filter((r) => r.project_id === p.id).length} memories · ${sessions.filter((s) => s.project_id === p.id).length} sessions`,
      details: { ...p, entity: 'project' },
    })),
    ...records.map((r): GraphItem => ({
      id: memoryKey(r.id),
      kind: 'memory',
      project: r.project_id,
      title: r.title || r.kind.replaceAll('_', ' '),
      subtitle: `${r.kind.replaceAll('_', ' ')} · v${r.current_version}`,
      details: { ...r, entity: 'memory' },
    })),
    ...sessions.map((s): GraphItem => ({
      id: sessionKey(s.id),
      kind: 'session',
      project: s.project_id,
      title: clientName(s.client_family),
      subtitle: userName(data, s.subject_id),
      details: { ...s, entity: 'session' },
    })),
  ];
  const ids = new Set(items.map((n) => n.id));
  const links = new Map<string, GraphLink>();
  function add(source: string, target: string, kind: GraphLink['kind']) {
    if (!ids.has(source) || !ids.has(target)) return;
    const id = JSON.stringify([kind, source, target]);
    const existing = links.get(id);
    if (existing) {
      if (kind === 'reference') existing.count++;
    } else links.set(id, { id, source, target, kind, count: 1 });
  }
  data.dependencies.forEach((d) =>
    add(projectKey(d.consumer_project_id), projectKey(d.provider_project_id), 'dependency'),
  );
  records.forEach((r) => add(projectKey(r.project_id), memoryKey(r.id), 'binding'));
  sessions.forEach((s) => add(sessionKey(s.id), projectKey(s.project_id), 'binding'));
  const byId = new Map(records.map((r) => [r.id, r]));
  // References include publications as well as retrievals; do not label them reads.
  data.events
    .filter((e) => e.outcome === 'ok' && projectIds.has(e.project_id))
    .forEach((e) => {
      const session = sessions.find((s) => s.id === e.session_id && s.project_id === e.project_id);
      if (!session) return;
      const seen = new Set<string>();
      e.records.forEach((r) => {
        const record = byId.get(r.id);
        if (record?.project_id === r.provider_project_id && !seen.has(r.id)) {
          seen.add(r.id);
          add(sessionKey(session.id), memoryKey(r.id), 'reference');
        }
      });
    });
  return { items, links: [...links.values()] };
}

export const MAX_REFERENCE_LINKS = 600;

export function graphForMode(
  model: ReturnType<typeof graphModel>,
  mode: GraphMode,
  expanded: boolean,
) {
  let items = model.items;
  let links = model.links;
  let omittedLinks = 0;
  if (mode === 'dependencies' || mode === 'matrix') {
    items = items.filter((n) => n.kind === 'project');
    links = links.filter((e) => e.kind === 'dependency');
  } else if (mode === 'access') {
    links = links.filter((e) => e.kind === 'reference');
    omittedLinks = Math.max(0, links.length - MAX_REFERENCE_LINKS);
    links = links.slice(0, MAX_REFERENCE_LINKS);
    const referenced = new Set(links.flatMap((e) => [e.source, e.target]));
    items = items.filter((n) => referenced.has(n.id));
  } else if (!expanded) {
    const counts = new Map<string, number>();
    items = items.filter((n) => {
      if (n.kind === 'project') return true;
      const key = `${n.project}:${n.kind}`;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      return count <= (n.kind === 'memory' ? 6 : 3);
    });
  }
  if (mode === 'atlas') {
    const references = links.filter((e) => e.kind === 'reference');
    omittedLinks = Math.max(0, references.length - MAX_REFERENCE_LINKS);
    const retained = new Set(references.slice(0, MAX_REFERENCE_LINKS).map((e) => e.id));
    links = links.filter((e) => e.kind !== 'reference' || retained.has(e.id));
  }
  const ids = new Set(items.map((n) => n.id));
  return {
    items,
    links: links.filter((e) => ids.has(e.source) && ids.has(e.target)),
    omitted: model.items.length - items.length,
    omittedLinks,
  };
}

export function eventSummary(events: Snapshot['events']) {
  const durations = events
    .map((e) => e.duration_ms)
    .filter((n) => Number.isFinite(n) && n >= 0)
    .sort((a, b) => a - b);
  const percentile = (p: number) =>
    durations.length ? durations[Math.ceil(durations.length * p) - 1] : null;
  const crossProject = events.filter(
    (e) => e.outcome === 'ok' && e.records.some((r) => r.provider_project_id !== e.project_id),
  ).length;
  return { p50: percentile(0.5), p95: percentile(0.95), crossProject };
}
