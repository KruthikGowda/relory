/**
 * Bounded, authorization-free knowledge graph matching.
 * Callers must authorize and project-filter records before invoking this module.
 */

export type KnowledgeGraphRecord = Readonly<{
  id: string;
  version: number;
  provider_project_id?: string;
  kind?: string;
  title?: string;
  content?: string;
  paths?: readonly string[];
  declared_reference?: Readonly<Record<string, string>>;
}>;
export type KnowledgeGraphIdentifiers = Readonly<{
  paths: readonly string[];
  tickets: readonly string[];
  identifiers: readonly string[];
  component_identifiers: readonly string[];
  api_identifiers: readonly string[];
  repositories: readonly string[];
}>;
export type KnowledgeGraphRecordRef = Readonly<{ record_id: string; version: number }>;
export type KnowledgeGraphEvidence = Readonly<{
  record_id: string;
  version: number;
  reason: string;
}>;
export type KnowledgeGraphEdge = Readonly<{
  source: KnowledgeGraphRecordRef;
  target: KnowledgeGraphRecordRef;
  rank: 'primary' | 'secondary' | 'tertiary';
  score: number;
  reasons: readonly string[];
  evidence: readonly KnowledgeGraphEvidence[];
  via?: readonly KnowledgeGraphRecordRef[];
}>;
export type KnowledgeGraph = Readonly<{
  nodes: readonly KnowledgeGraphRecordRef[];
  edges: readonly KnowledgeGraphEdge[];
  truncated: boolean;
}>;
export type KnowledgeGraphConnection = Readonly<{
  record: KnowledgeGraphRecordRef;
  rank: 'primary' | 'secondary' | 'tertiary';
  score: number;
  reasons: readonly string[];
  evidence: readonly KnowledgeGraphEvidence[];
}>;

const MAX_SOURCE_CHARS = 32_000;
const MAX_IDENTIFIERS = 64;
const MAX_PATHS = 32;
const MAX_CANDIDATES_PER_BUCKET = 128;
const MAX_CANDIDATE_PAIRS = 50_000;
const MAX_TRANSITIVE_EDGES = 50_000;

function normalized(value: string): string {
  return value.normalize('NFKC').trim().toLocaleLowerCase('en');
}
function unique(values: Iterable<string>, limit = MAX_IDENTIFIERS): string[] {
  return [...new Set([...values].map(normalized).filter((value) => value.length > 0))].slice(
    0,
    limit,
  );
}
function pathValue(value: string): string {
  return normalized(value).replace(/^\.\//, '').replace(/\\/g, '/').replace(/\/+/g, '/');
}
// Keep inferred paths separate from declared file pointers. A directory name
// inside a filename must never become an independent ticket or symbol.
function pathCandidates(text: string): string[] {
  const paths: string[] = [];
  for (const token of text.split(/\s+/)) {
    if (!token.includes('/') || token.length > 300) continue;
    const path = token
      .replace(/^[`"'([<]+|[`"')\]>,;.:]+$/g, '')
      .replace(/:\d{1,8}(?::\d{1,8})?$/, '')
      .replace(/^\.\//, '');
    if (
      path.length <= 256 &&
      /^(?:[\w-][\w.-]*\/){1,16}[\w-][\w.-]*\.(?:[jt]sx?|md|json|css|scss|py|go|java|vue|sql)$/i.test(
        path,
      ) &&
      !/(?:^|\/)(?:secrets?|credentials?|node_modules|vendor|dist)(?:[./]|$)/i.test(path)
    )
      paths.push(pathValue(path));
  }
  return paths;
}
function splitLinkLabels(text: string): string {
  return text.replace(/\[([^\][\s]{1,180})\]\(([^()\s]{1,256})\)/g, '$1 $2');
}
export function withoutPathTokens(text: string): string {
  return splitLinkLabels(text)
    .split(/\s+/)
    .filter((token) => !token.includes('/'))
    .join(' ');
}
function technicalTokens(text: string): string[] {
  const ignored = new Set([
    'this',
    'that',
    'with',
    'from',
    'when',
    'then',
    'have',
    'will',
    'into',
    'using',
    'context',
    'record',
    'project',
    'contract',
  ]);
  return (text.match(/[A-Za-z_$][A-Za-z0-9_$-]{2,127}/g) ?? []).filter((token) => {
    const lower = token.toLocaleLowerCase('en');
    return (
      token.length >= 4 &&
      !ignored.has(lower) &&
      (/[A-Z_$]/.test(token.slice(1)) || /[_$-]/.test(token) || /\d/.test(token))
    );
  });
}
function identifierGroups(text: string): {
  identifiers: string[];
  componentIdentifiers: string[];
  apiIdentifiers: string[];
} {
  const tokens = technicalTokens(text);
  return {
    identifiers: unique(tokens),
    componentIdentifiers: unique(
      tokens.filter((token) =>
        /(?:component|widget|view|props|controller|provider|hook)$/iu.test(token),
      ),
    ),
    apiIdentifiers: unique(
      tokens.filter((token) =>
        /(?:api|client|endpoint|route|schema|contract|handler)$/iu.test(token),
      ),
    ),
  };
}

/** Extract stable matching signals; no source text is returned. */
export function extractKnowledgeGraphIdentifiers(input: {
  query?: string;
  title?: string;
  content?: string;
  paths?: readonly string[];
  declared_reference?: Readonly<Record<string, string>>;
}): KnowledgeGraphIdentifiers {
  const text =
    (input.query ?? '') +
    '\n' +
    (input.title ?? '') +
    '\n' +
    (input.content ?? '').slice(0, MAX_SOURCE_CHARS);
  const explicitPaths = (input.paths ?? []).map(pathValue).filter(Boolean);
  const routes: string[] = [];
  // Keep HTTP methods distinct and exclude URL parameters from all anchors.
  const words = text.replace(
    /\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)[ \t]+(\/[a-zA-Z0-9_.:-]+(?:\/[a-zA-Z0-9_.:-]+)*)(?:[?#][^\s]*)?/gi,
    (_, method: string, path: string) => {
      routes.push(method + ':' + path);
      return ' ';
    },
  );
  const extractedPaths = pathCandidates(splitLinkLabels(words));
  const prose = withoutPathTokens(words);
  const tickets = prose.match(/\b[A-Za-z][A-Za-z0-9]{1,15}-\d+\b|(?:^|\s)#\d+\b/g) ?? [];
  const groups = identifierGroups(prose);
  const references = input.declared_reference ?? {};
  const repositories = [references.repository_ref, references.branch].filter(
    (value): value is string => Boolean(value),
  );
  return {
    paths: unique([...explicitPaths, ...extractedPaths], MAX_PATHS),
    tickets: unique(tickets.map((value) => value.replace(/^\s*#/, '#'))),
    identifiers: unique(groups.identifiers),
    component_identifiers: unique(groups.componentIdentifiers),
    api_identifiers: unique([...routes, ...groups.apiIdentifiers]),
    repositories: unique(repositories),
  };
}
function overlap(left: string, right: string): boolean {
  return left === right || left.startsWith(right + '/') || right.startsWith(left + '/');
}
function common(left: readonly string[], right: readonly string[]): string[] {
  const values = new Set(right);
  return left.filter((value) => values.has(value));
}
function pairSignals(
  left: KnowledgeGraphIdentifiers,
  right: KnowledgeGraphIdentifiers,
): {
  score: number;
  reasons: string[];
} {
  let score = 0;
  const reasons: string[] = [];
  if (left.paths.some((leftPath) => right.paths.some((rightPath) => leftPath === rightPath))) {
    score += 100;
    reasons.push('exact_path');
  } else if (
    left.paths.some((leftPath) => right.paths.some((rightPath) => overlap(leftPath, rightPath)))
  ) {
    score += 58;
    reasons.push('path_overlap');
  }
  if (common(left.tickets, right.tickets).length) {
    score += 92;
    reasons.push('ticket_match');
  }
  if (common(left.api_identifiers, right.api_identifiers).length) {
    score += 84;
    reasons.push('api_identifier');
  }
  if (common(left.component_identifiers, right.component_identifiers).length) {
    score += 80;
    reasons.push('component_identifier');
  }
  if (common(left.repositories, right.repositories).length) {
    score += 24;
    reasons.push('repository_reference');
  }
  const technical = common(left.identifiers, right.identifiers).filter(
    (value) =>
      !left.api_identifiers.includes(value) &&
      !left.component_identifiers.includes(value) &&
      !left.tickets.includes(value),
  );
  if (technical.length) {
    score += Math.min(42, technical.length * 21);
    reasons.push('identifier_match');
  }
  return { score, reasons };
}
function rank(score: number): 'primary' | 'secondary' | 'tertiary' {
  if (score >= 80) return 'primary';
  if (score >= 45) return 'secondary';
  return 'tertiary';
}
function ref(record: KnowledgeGraphRecord): KnowledgeGraphRecordRef {
  return { record_id: record.id, version: record.version };
}
function recordKey(record: KnowledgeGraphRecordRef): string {
  return record.record_id + ':' + record.version;
}
function edge(
  source: KnowledgeGraphRecord,
  target: KnowledgeGraphRecord,
  score: number,
  reasons: readonly string[],
): KnowledgeGraphEdge {
  return {
    source: ref(source),
    target: ref(target),
    rank: rank(score),
    score,
    reasons: [...reasons],
    evidence: [
      ...reasons.map((reason) => ({ record_id: source.id, version: source.version, reason })),
      ...reasons.map((reason) => ({ record_id: target.id, version: target.version, reason })),
    ],
  };
}

/** Score one direct edge for consumers maintaining their own inverted index. */
export function scoreKnowledgeGraphEdge(
  source: KnowledgeGraphRecord,
  target: KnowledgeGraphRecord,
): KnowledgeGraphEdge | undefined {
  const signals = pairSignals(
    extractKnowledgeGraphIdentifiers(source),
    extractKnowledgeGraphIdentifiers(target),
  );
  return signals.score > 0 ? edge(source, target, signals.score, signals.reasons) : undefined;
}

/** Link already-authorized records using inverted buckets (bounded for 20k-record inventories). */
export function linkAuthorizedRecords(
  records: readonly KnowledgeGraphRecord[],
  options: { maxEdges?: number } = {},
): KnowledgeGraph {
  const maxEdges = Math.max(1, Math.min(options.maxEdges ?? 200, 2000));
  const uniqueRecords = [
    ...new Map(records.map((record) => [record.id + ':' + record.version, record])).values(),
  ];
  const extracted = uniqueRecords.map((record) => extractKnowledgeGraphIdentifiers(record));
  const buckets = new Map<string, number[]>();
  extracted.forEach((signals, index) => {
    const keys = [
      ...signals.paths.map((value) => 'path:' + value),
      ...signals.tickets.map((value) => 'ticket:' + value),
      ...signals.api_identifiers.map((value) => 'api:' + value),
      ...signals.component_identifiers.map((value) => 'component:' + value),
      ...signals.repositories.map((value) => 'repo:' + value),
      ...signals.identifiers.map((value) => 'identifier:' + value),
    ];
    for (const key of keys) {
      const bucket = buckets.get(key) ?? [];
      if (bucket.length < MAX_CANDIDATES_PER_BUCKET) {
        bucket.push(index);
        buckets.set(key, bucket);
      }
    }
  });
  const candidates = new Set<string>();
  for (const bucket of buckets.values()) {
    for (let first = 0; first < bucket.length; first++)
      for (
        let second = first + 1;
        second < bucket.length && candidates.size < MAX_CANDIDATE_PAIRS;
        second++
      )
        candidates.add(String(bucket[first]) + ':' + String(bucket[second]));
    if (candidates.size >= MAX_CANDIDATE_PAIRS) break;
  }
  const edges: KnowledgeGraphEdge[] = [];
  for (const pair of candidates) {
    const [first, second] = pair.split(':').map(Number);
    const source = uniqueRecords[first!];
    const target = uniqueRecords[second!];
    if (!source || !target) continue;
    const signals = pairSignals(extracted[first!]!, extracted[second!]!);
    if (signals.score > 0) edges.push(edge(source, target, signals.score, signals.reasons));
  }
  // Only traverse edges that were established by an exact/identifier signal.
  // This keeps tertiary links explainable and prevents weak lexical guesses
  // from becoming graph reachability.
  const direct = new Map<string, KnowledgeGraphEdge>();
  const traversableReasons = new Set([
    'exact_path',
    'path_overlap',
    'ticket_match',
    'api_identifier',
    'component_identifier',
  ]);
  for (const item of edges) {
    if (!item.reasons.some((reason) => traversableReasons.has(reason))) continue;
    direct.set(recordKey(item.source) + ':' + recordKey(item.target), item);
    direct.set(recordKey(item.target) + ':' + recordKey(item.source), {
      ...item,
      source: item.target,
      target: item.source,
    });
  }
  const neighbors = new Map<string, KnowledgeGraphRecordRef[]>();
  for (const item of direct.values()) {
    const list = neighbors.get(recordKey(item.source)) ?? [];
    if (list.length < 16) list.push(item.target);
    neighbors.set(recordKey(item.source), list);
  }
  const transitive: KnowledgeGraphEdge[] = [];
  const pairKey = (a: KnowledgeGraphRecordRef, b: KnowledgeGraphRecordRef) =>
    JSON.stringify([recordKey(a), recordKey(b)].sort());
  const emitted = new Set(edges.map((item) => pairKey(item.source, item.target)));
  for (const start of uniqueRecords) {
    const queue: { current: KnowledgeGraphRecordRef; via: KnowledgeGraphRecordRef[] }[] = [
      { current: ref(start), via: [] },
    ];
    const seen = new Set([recordKey(ref(start))]);
    while (queue.length && transitive.length < MAX_TRANSITIVE_EDGES) {
      const item = queue.shift()!;
      if (item.via.length >= 2 || seen.size >= 64) continue;
      for (const next of neighbors.get(recordKey(item.current)) ?? []) {
        if (seen.has(recordKey(next))) continue;
        seen.add(recordKey(next));
        const atOrigin =
          item.current.record_id === start.id && item.current.version === start.version;
        const via = atOrigin ? [] : [...item.via, item.current];
        const pair = pairKey(ref(start), next);
        if (emitted.has(pair)) {
          queue.push({ current: next, via });
          continue;
        }
        emitted.add(pair);
        const hops = via.length + 1;
        transitive.push({
          source: ref(start),
          target: next,
          rank: hops === 2 ? 'secondary' : 'tertiary',
          score: hops === 2 ? 56 : 36,
          reasons: ['authorized_path'],
          via,
          evidence: [
            { record_id: start.id, version: start.version, reason: 'authorized_path' },
            ...via.map((record) => ({
              record_id: record.record_id,
              version: record.version,
              reason: 'via_authorized_edge',
            })),
            { record_id: next.record_id, version: next.version, reason: 'authorized_path' },
          ],
        });
        queue.push({ current: next, via });
      }
    }
  }
  edges.push(...transitive);
  edges.sort(
    (a, b) =>
      b.score - a.score ||
      a.source.record_id.localeCompare(b.source.record_id) ||
      a.target.record_id.localeCompare(b.target.record_id),
  );
  return {
    nodes: uniqueRecords.map(ref),
    edges: edges.slice(0, maxEdges),
    truncated: edges.length > maxEdges,
  };
}

/** Rank authorized records against a query; this does not add records to scope. */
export function rankKnowledgeGraphConnections(
  query: string,
  records: readonly KnowledgeGraphRecord[],
  paths: readonly string[] = [],
  options: { maxConnections?: number } = {},
): {
  connections: readonly KnowledgeGraphConnection[];
  truncated: boolean;
} {
  const maxConnections = Math.max(1, Math.min(options.maxConnections ?? 12, 100));
  const querySignals = extractKnowledgeGraphIdentifiers({ query, paths });
  const connections: KnowledgeGraphConnection[] = [];
  for (const record of records) {
    const signals = pairSignals(querySignals, extractKnowledgeGraphIdentifiers(record));
    if (signals.score <= 0) continue;
    connections.push({
      record: ref(record),
      rank: rank(signals.score),
      score: signals.score,
      reasons: signals.reasons,
      evidence: signals.reasons.map((reason) => ({
        record_id: record.id,
        version: record.version,
        reason,
      })),
    });
  }
  connections.sort(
    (a, b) =>
      b.score - a.score ||
      a.record.record_id.localeCompare(b.record.record_id) ||
      a.record.version - b.record.version,
  );
  return {
    connections: connections.slice(0, maxConnections),
    truncated: connections.length > maxConnections,
  };
}
