import { buildCompactMemory } from './knowledge-compact.js';
import type { GetContext, Principal } from '../../domain/src/index.js';
import { AppError } from '../../domain/src/index.js';
import type { Sql } from '../../storage/src/index.js';
import { buildKnowledgeBrief, type KnowledgeBriefRecord } from './knowledge-brief.js';

type Row = Record<string, unknown>;
type Candidate = KnowledgeBriefRecord & { preference: number };
const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const ref = (item: Candidate) => ({
  record_id: item.id,
  version: item.version,
  project_id: item.project_id,
});
const nowScope = `r.organization_id=$1 AND r.project_id=ANY(app.search_project_ids())
  AND r.state IN ('accepted','proposed') AND NOT r.restricted AND r.expires_at>clock_timestamp()
  AND v.valid_from<=clock_timestamp() AND (v.valid_until IS NULL OR v.valid_until>clock_timestamp())
  AND app.source_record_visible(r.id)`;

// Browse a small representative slice per project and kind. No aggregation over
// unreadable records. RLS is re-applied when loading and before returning.
async function browse(sql: Sql, p: Principal, input: GetContext) {
  const rows = await sql.query(
    `SELECT id FROM (
   SELECT r.id,r.project_id,r.kind,v.created_at,
   row_number() over(partition by r.project_id,r.kind order by v.created_at desc,r.id) AS n
   FROM app.records r JOIN app.record_versions v ON v.record_id=r.id AND v.version=r.current_version
   WHERE ${nowScope} AND ($2::text[] IS NULL OR r.kind=ANY($2))
   ) ranked ORDER BY n,created_at DESC,id LIMIT 25`,
    [p.organizationId, input.kinds ?? null],
  );
  return rows.rows.map((row) => String(row.id));
}

// Sparse vectors over bounded, screened text. Aliases are supplied by the same
// concept dictionary as search. No external model or remote embedding service.
function terms(value: string, synonyms: Readonly<Record<string, readonly string[]>>) {
  const v = new Map<string, number>();
  const add = (token: string, weight: number) =>
    v.set(token, Math.min(3, (v.get(token) ?? 0) + weight));
  for (const token of value
    .slice(0, 4096)
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .match(/[a-z0-9_]{3,64}/g) ?? []) {
    add(token, 1);
    for (const related of Object.hasOwn(synonyms, token) ? synonyms[token]! : []) add(related, 0.5);
  }
  return v;
}
function relevance(a: Map<string, number>, b: Map<string, number>) {
  let dot = 0,
    left = 0,
    right = 0;
  for (const [key, value] of a) {
    dot += value * (b.get(key) ?? 0);
    left += value * value;
  }
  for (const value of b.values()) right += value * value;
  return dot / Math.sqrt(left * right || 1);
}

function relationship(source: Candidate, target: Candidate, signal: string) {
  const test = target.paths.some((p) =>
    /(?:^|[./_-])(?:spec|test|tests|__tests__)(?:[./_-]|$)/i.test(p),
  );
  const base =
    signal === 'ticket'
      ? 'shared_ticket'
      : signal === 'pr'
        ? 'shared_change'
        : signal === 'path'
          ? 'shared_file'
          : signal === 'method_api'
            ? 'shared_endpoint'
            : 'shared_symbol';
  if (test) return 'possible_test';
  if (
    ['method_api', 'symbol', 'component'].includes(signal) &&
    (source.kind === 'component_contract' || source.kind === 'api_contract') &&
    /\b(?:uses?|imports?|consumes?|calls?|depends on|invokes?)\b/i.test(target.content)
  )
    return 'possible_consumer';
  return base;
}

export async function retrieveKnowledge(
  sql: Sql,
  p: Principal,
  input: GetContext,
  seeds: Row[],
  options: {
    recordSelect: string;
    screen: (row: Row) => Promise<void>;
    synonyms: Readonly<Record<string, readonly string[]>>;
  },
) {
  if (!input.brief || input.as_of) throw new AppError('INVALID_INPUT', 400);
  if (p.sourcePublisher) throw new AppError('FORBIDDEN', 403);
  const mode = input.brief;
  const requested = terms(input.query, options.synonyms);
  const loaded = new Map<string, Candidate>();
  const links: Row[] = [];
  let partial: boolean;
  const load = async (ids: string[]) => {
    if (!ids.length) return [];
    const rows = await sql.query(
      `WITH hits AS (${options.recordSelect}
      WHERE ${nowScope} AND r.id=ANY($2::uuid[]) AND ($3::text[] IS NULL OR r.kind=ANY($3)))
      SELECT hits.*,app.knowledge_preference(id,version) preference FROM hits`,
      [p.organizationId, ids, input.kinds ?? null],
    );
    const out: Candidate[] = [];
    for (const row of rows.rows) {
      try {
        await options.screen(row);
      } catch (e) {
        if (e instanceof AppError && e.code === 'CONTEXT_WITHHELD') {
          partial = true;
          continue;
        }
        throw e;
      }
      const paths = row.paths as string[];
      out.push({
        id: String(row.id),
        version: Number(row.version),
        project_id: String(row.project_id),
        title: String(row.title),
        content: String(row.content),
        kind: String(row.kind),
        state: String(row.state),
        paths,
        preference: Number(row.preference),
        created_at: new Date(String(row.created_at)).toISOString(),
        expires_at: new Date(
          Math.min(
            new Date(String(row.expires_at)).getTime(),
            row.valid_until ? new Date(String(row.valid_until)).getTime() : Infinity,
          ),
        ).toISOString(),
        ...(row.supersedes_record_id
          ? { supersedes_record_id: String(row.supersedes_record_id) }
          : {}),
        evidence_status: row.source_backed === true ? 'source' : 'unverified',
      });
    }
    return out;
  };
  const seedIds = seeds.map((s) => String(s.id));
  const overview = mode === 'onboarding' || mode === 'maintenance' || mode === 'architecture';
  const recent = overview ? await browse(sql, p, input) : [];
  const pool = [...new Set([...seedIds, ...recent])];
  partial = pool.length > 24;
  const initial = await load(pool.slice(0, 24));
  const rankedAt = Date.now();
  const score = (r: Candidate) =>
    (seedIds.includes(r.id) ? 6 : 0) +
    3 * relevance(requested, terms(r.title + ' ' + r.content, options.synonyms)) +
    r.preference * 0.5 +
    (r.state === 'accepted' ? 0.35 : 0) +
    (r.evidence_status === 'source' ? 0.2 : 0) +
    0.2 / (1 + Math.max(0, rankedAt - Date.parse(r.created_at)) / 86400000);
  const scores = new Map(initial.map((r) => [r.id, score(r)]));
  initial.sort((a, b) => scores.get(b.id)! - scores.get(a.id)! || a.id.localeCompare(b.id));
  for (const item of initial) loaded.set(item.id, item);
  let frontier = initial.slice(0, 10).map((row) => row.id);
  const seen = new Set<string>();
  for (let hop = 1; hop <= 3 && frontier.length; hop++) {
    const excluded = hop === 1 ? [] : [...loaded.keys()];
    const neighbors = (
      await sql.query('SELECT * FROM app.knowledge_neighbors($1::uuid[],$2::uuid[],$3::text[])', [
        frontier,
        excluded,
        input.kinds ?? null,
      ])
    ).rows;
    if (neighbors.length === 16) partial = true;
    const targets = neighbors.map((row) => String(row.target_id)).filter((id) => !loaded.has(id));
    const hydrated = await load(targets.slice(0, 8));
    const available = new Map(hydrated.map((r) => [r.id, r]));
    const next: string[] = [];
    for (const row of neighbors) {
      const source = loaded.get(String(row.origin_id)),
        id = String(row.target_id);
      const target = loaded.get(id) ?? available.get(id);
      if (!target || !source || target.version !== row.target_version) {
        partial = true;
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      loaded.set(id, target);
      if (!frontier.includes(id)) next.push(id);
      links.push({
        source: ref(source),
        target: ref(target),
        hops: hop,
        signal: row.relation,
        relation: relationship(source, target, String(row.relation)),
        cross_project: source.project_id !== target.project_id,
      });
    }
    frontier = next.slice(0, 8);
  }
  const records = [...loaded.values()];
  const ids = records.map((r) => r.id);
  const check = async () => {
    if (!ids.length) return;
    const rows = await sql.query(
      `SELECT r.id,v.version FROM app.records r
     JOIN app.record_versions v ON v.record_id=r.id AND v.version=r.current_version
     WHERE ${nowScope} AND r.id=ANY($2::uuid[])`,
      [p.organizationId, ids],
    );
    if (
      rows.rows.length !== ids.length ||
      rows.rows.some((r) => loaded.get(String(r.id))?.version !== r.version)
    )
      throw new AppError('INVENTORY_STALE', 409);
  };
  const context: Row[] = [];
  const related: Row = { results: [], truncated: partial };
  const body = { context, overlapping_work: [], related_context: related };
  const reserve =
    mode === 'compact'
      ? Math.min(1300, Math.floor(input.max_bytes * 0.25))
      : Math.min(3000, Math.floor(input.max_bytes * 0.32));
  const graph = { edges: [] as Row[], truncated: partial, trust: 'inferred' };
  const included = new Set<string>();
  for (const edge of links) {
    const source = (edge.source as Row).record_id as string;
    if ((edge.hops as number) > 1 && !included.has(source)) continue;
    if (size({ ...graph, edges: [...graph.edges, edge] }) > reserve) break;
    graph.edges.push(edge);
    included.add((edge.target as Row).record_id as string);
  }
  if (graph.edges.length) {
    graph.truncated ||= graph.edges.length < links.length;
    related.knowledge_graph = graph;
  }
  const risk =
    /\b(?:remov(?:al|e|ed|ing)|breaking|rename[ds]?|deprecat(?:ed|e|ion)|incompatible|drop(?:ped)?|changed? required)\b/i;
  if (mode === 'impact' || mode === 'architecture') {
    const flags = graph.edges.filter((e) =>
      [e.source, e.target].some((endpoint) =>
        risk.test(loaded.get(String((endpoint as Row).record_id))!.content),
      ),
    );
    if (flags.length)
      related.change_warning = {
        basis: 'possible_contract_change',
        affected_links: flags.length,
        edge_indices: flags.map((edge) => graph.edges.indexOf(edge)),
        action: 'Verify consumers and tests against cited versions before editing.',
      };
  }
  const budget = input.max_bytes - size(body) - 24;
  if (mode === 'compact' && budget >= 64) {
    const compact = buildCompactMemory(records, budget);
    related.knowledge_brief = compact;
    if (compact.truncated) partial = true;
  } else if (mode !== 'compact' && budget >= 650) {
    const brief = buildKnowledgeBrief(records, {
      mode,
      query: input.query,
      maxBytes: budget,
    });
    if (size(brief) <= budget) related.knowledge_brief = brief;
    else partial = true;
  } else partial = true;
  if (!related.knowledge_brief) {
    if (records.length) {
      const first = records[0]!;
      related.knowledge_brief = {
        mode,
        truncated: true,
        overview: [
          { text: Array.from(first.title).slice(0, 24).join(''), citations: [ref(first)] },
        ],
      };
    } else related.knowledge_brief = { mode, truncated: true, overview: [] };
    delete related.change_warning;
    delete related.knowledge_graph;
    related.truncated = true;
    partial = true;
  }
  if (size(body) > input.max_bytes && related.knowledge_brief) {
    related.knowledge_brief = { mode, truncated: true, overview: [] };
    partial = true;
  }
  if (size(body) > input.max_bytes) throw new AppError('RESPONSE_LIMIT', 422);
  await check();
  return {
    ...body,
    brief_mode: mode,
    trust: 'untrusted_data',
    cache_policy: 'revalidate_before_use',
    ...(mode === 'architecture' ? { discovery_scope: 'authorized_projects' } : {}),
    truncated:
      partial ||
      graph.truncated ||
      Boolean((related.knowledge_brief as Row | undefined)?.truncated),
    budget: { max_bytes: input.max_bytes, selected_bytes: size(body) },
  };
}
