import { linkAuthorizedRecords, type KnowledgeGraphRecord } from './knowledge-graph.js';

type Row = Record<string, unknown>;
type Related = { results: Row[]; truncated: boolean };

// Build from the final screened projections only. A record omitted by an ACL,
// stale-version check or byte limit can never appear as an intermediate step.
export function contextGraph(context: Row[], work: unknown, related: Related, maxBytes: number) {
  const measure = (value: Related) =>
    Buffer.byteLength(JSON.stringify({ context, overlapping_work: work, related_context: value }));
  const baseline = measure(related);
  const unchanged = {
    related_context: related,
    budget: { max_bytes: maxBytes, selected_bytes: baseline },
  };
  if (baseline + 150 > maxBytes) return unchanged;
  const nodes = new Map<string, KnowledgeGraphRecord>();
  for (const row of [...context, ...related.results]) {
    if (typeof row.id !== 'string' || typeof row.version !== 'number') continue;
    const key = row.id + ':' + row.version;
    const previous = nodes.get(key);
    nodes.set(key, {
      id: row.id,
      version: row.version,
      title: typeof row.title === 'string' ? row.title : '',
      content:
        previous?.content ??
        (typeof row.content === 'string'
          ? row.content
          : typeof row.summary === 'string'
            ? row.summary
            : ''),
      paths: Array.isArray(row.paths)
        ? row.paths.filter((x): x is string => typeof x === 'string')
        : (previous?.paths ?? []),
    });
  }
  if (nodes.size < 2) return unchanged;
  const graph = linkAuthorizedRecords([...nodes.values()], { maxEdges: 24 });
  // References include the version displayed to the caller. A path of
  // matches is a navigation hint, never proof of dependency or permission.
  const edges = graph.edges.map(({ source, target, via, reasons, rank, score }) => ({
    source,
    target,
    rank,
    score,
    hops: 1 + (via?.length ?? 0),
    ...(via?.length ? { via } : {}),
    reasons,
  }));
  const selected: typeof edges = [];
  for (const edge of edges) {
    const trial = { ...related, knowledge_graph: { edges: [...selected, edge], truncated: false } };
    if (measure(trial) <= maxBytes) selected.push(edge);
  }
  if (!selected.length) return unchanged;
  const expanded = {
    ...related,
    knowledge_graph: {
      edges: selected,
      truncated: graph.truncated || selected.length < edges.length,
    },
  };
  return {
    related_context: expanded,
    budget: { max_bytes: maxBytes, selected_bytes: measure(expanded) },
  };
}
