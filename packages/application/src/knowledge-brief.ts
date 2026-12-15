import {
  extractKnowledgeGraphIdentifiers,
  linkAuthorizedRecords,
  rankKnowledgeGraphConnections,
  type KnowledgeGraphRecord,
} from './knowledge-graph.js';

export type KnowledgeBriefRecord = Readonly<{
  id: string;
  version: number;
  project_id: string;
  kind: string;
  title: string;
  content: string;
  state: string;
  paths: readonly string[];
  created_at: string;
  expires_at: string;
  supersedes_record_id?: string;
  evidence_status?: string;
  implementation_state?: string;
}>;

export type KnowledgeBriefMode =
  'architecture' | 'onboarding' | 'impact' | 'summary' | 'maintenance';

export type KnowledgeBriefOptions = Readonly<{
  query?: string;
  maxBytes?: number;
  mode?: KnowledgeBriefMode;
  /** Optional fixed clock for maintenance/aging callers and deterministic tests. */
  now?: string;
}>;

export type KnowledgeBriefCitation = Readonly<{
  record_id: string;
  version: number;
  project_id: string;
}>;

export type KnowledgeBriefExtract = Readonly<{
  text: string;
  citations: readonly KnowledgeBriefCitation[];
  category?: string;
}>;

type MutableExtract = {
  text: string;
  citations: KnowledgeBriefCitation[];
  category?: string;
};

type RecordGroup = {
  project_id: string;
  records: number;
  summary: MutableExtract;
  modules: Array<{
    name: string;
    records: number;
    summary: MutableExtract;
  }>;
  entities: Array<{ name: string; record_refs: KnowledgeBriefCitation[] }>;
};

export type KnowledgeBrief = Readonly<{
  schema_version: 1;
  mode: KnowledgeBriefMode;
  overview: readonly KnowledgeBriefExtract[];
  hierarchy: readonly RecordGroup[];
  onboarding: readonly KnowledgeBriefExtract[];
  decisions: readonly KnowledgeBriefExtract[];
  caveats: readonly KnowledgeBriefExtract[];
  gaps: readonly KnowledgeBriefExtract[];
  risks: readonly KnowledgeBriefExtract[];
  impact: readonly KnowledgeBriefExtract[];
  tests: readonly KnowledgeBriefExtract[];
  maintenance: Readonly<{
    duplicates: readonly KnowledgeBriefExtract[];
    conflicts: readonly KnowledgeBriefExtract[];
    aging: readonly KnowledgeBriefExtract[];
    replacements: readonly KnowledgeBriefExtract[];
  }>;
  truncated: boolean;
  budget: Readonly<{ max_bytes: number; selected_bytes: number }>;
}>;

const DEFAULT_MAX_BYTES = 16_000;
const MAX_RECORDS = 64;
const MAX_EXTRACTS = 64;
const MAX_PAIRS = 24;
const MAX_TEXT_BYTES = 320;

function bytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function clean(value: string, limit = MAX_TEXT_BYTES): string {
  const safe = [...value]
    .map((character) => character.codePointAt(0) ?? 0)
    .filter(
      (code) =>
        !(
          (code <= 0x1f && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
          code === 0x7f ||
          (code >= 0x80 && code <= 0x9f) ||
          (code >= 0x202a && code <= 0x202e) ||
          (code >= 0x2066 && code <= 0x2069)
        ),
    )
    .map((code) => String.fromCodePoint(code))
    .join('');
  const oneLine = safe.replace(/\s+/g, ' ').trim();
  if (Buffer.byteLength(oneLine, 'utf8') <= limit) return oneLine;
  let output = '';
  for (const character of oneLine) {
    if (Buffer.byteLength(output + character, 'utf8') > limit - 3) break;
    output += character;
  }
  return output.trimEnd() + '…';
}

function citation(record: KnowledgeBriefRecord): KnowledgeBriefCitation {
  return { record_id: record.id, version: record.version, project_id: record.project_id };
}

function extract(
  records: readonly KnowledgeBriefRecord[],
  text: string,
  category: string,
): MutableExtract {
  const citations = records.map(citation);
  return {
    text: clean(text),
    citations,
    category,
  };
}

function key(record: KnowledgeBriefRecord | KnowledgeBriefCitation): string {
  const id = 'id' in record ? record.id : record.record_id;
  return `${id}:${record.version}`;
}

function normalized(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('en')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function contentPreview(record: KnowledgeBriefRecord): string {
  const title = clean(record.title, 160);
  const sentences = record.content
    .split(/(?<=[.!?])\s|\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 3 &&
        !line.startsWith('```') &&
        !/^Workspace (?:public declaration observation|decision document) /.test(line),
    );
  const content = clean(sentences[0] ?? record.content, 220);
  if (title && content && normalized(title) !== normalized(content)) return `${title} — ${content}`;
  return title || content || `${record.kind} record`;
}

function recordText(record: KnowledgeBriefRecord): string {
  const status = [record.state, record.evidence_status, record.implementation_state]
    .filter(Boolean)
    .join(', ');
  return `[${status || 'unverified'}] ${contentPreview(record)}`;
}

function isOneOf(record: KnowledgeBriefRecord, words: readonly string[]): boolean {
  const haystack = `${record.kind} ${record.title} ${record.content}`.toLocaleLowerCase('en');
  return words.some((word) => haystack.includes(word));
}

function moduleName(path: string): string {
  const normalizedPath = path.replace(/\\/g, '/').replace(/^\.\//, '');
  const parts = normalizedPath.split('/').filter(Boolean);
  return parts.length > 1
    ? parts.slice(0, Math.min(2, parts.length)).join('/')
    : parts[0] || 'unscoped';
}

function asGraphRecord(record: KnowledgeBriefRecord): KnowledgeGraphRecord {
  return {
    id: record.id,
    version: record.version,
    provider_project_id: record.project_id,
    kind: record.kind,
    title: record.title,
    content: record.content,
    paths: record.paths,
  };
}

function pairKey(left: KnowledgeBriefRecord, right: KnowledgeBriefRecord): string {
  return [key(left), key(right)].sort().join('|');
}

function recordMap(records: readonly KnowledgeBriefRecord[]): Map<string, KnowledgeBriefRecord> {
  return new Map(records.map((record) => [key(record), record]));
}

function chooseRecords(
  records: readonly KnowledgeBriefRecord[],
  query: string | undefined,
  mode: KnowledgeBriefMode,
): KnowledgeBriefRecord[] {
  const unique = [...new Map(records.map((record) => [key(record), record])).values()];
  const ranked = query
    ? rankKnowledgeGraphConnections(query, unique.map(asGraphRecord), [], { maxConnections: 100 })
    : undefined;
  const scores = new Map(
    ranked?.connections.map((item) => [
      `${item.record.record_id}:${item.record.version}`,
      item.score,
    ]),
  );
  const modeWords: Record<KnowledgeBriefMode, readonly string[]> = {
    onboarding: ['onboard', 'setup', 'install', 'credential', 'access', 'configuration'],
    impact: ['impact', 'risk', 'depend', 'break', 'migration', 'api', 'contract', 'deploy'],
    architecture: ['service', 'component', 'contract', 'application', 'dependency', 'endpoint'],
    summary: [],
    maintenance: [
      'todo',
      'tbd',
      'unknown',
      'question',
      'stale',
      'replace',
      'conflict',
      'duplicate',
    ],
  };
  return unique
    .sort((left, right) => {
      const queryScore = (scores.get(key(right)) ?? 0) - (scores.get(key(left)) ?? 0);
      if (queryScore) return queryScore;
      const modeScore =
        Number(isOneOf(right, modeWords[mode])) - Number(isOneOf(left, modeWords[mode]));
      if (modeScore) return modeScore;
      return 0;
    })
    .slice(0, MAX_RECORDS);
}

function addUnique(target: MutableExtract[], item: MutableExtract): void {
  const signature = `${item.category}:${item.citations.map(key).join(',')}:${item.text}`;
  if (
    target.length < MAX_EXTRACTS &&
    !target.some(
      (existing) =>
        `${existing.category}:${existing.citations.map(key).join(',')}:${existing.text}` ===
        signature,
    )
  )
    target.push(item);
}

function buildHierarchy(records: readonly KnowledgeBriefRecord[]): RecordGroup[] {
  const projects = new Map<string, KnowledgeBriefRecord[]>();
  for (const record of records)
    projects.set(record.project_id, [...(projects.get(record.project_id) ?? []), record]);
  return [...projects.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([project_id, projectRecords]) => {
      const modules = new Map<string, KnowledgeBriefRecord[]>();
      for (const record of projectRecords) {
        const inferred = extractKnowledgeGraphIdentifiers(record)
          .paths.filter(
            (path) =>
              /^[a-z0-9_.-]+\/(?:[a-z0-9_.-]+\/)*[a-z0-9_.-]+\.(?:tsx?|jsx?|md|sql|py|go|java|vue|json|scss|css)$/i.test(
                path,
              ) && !path.includes('..'),
          )
          .slice(0, 4);
        const names = record.paths.length
          ? [...new Set(record.paths.map(moduleName))]
          : inferred.length
            ? [...new Set(inferred.map((path) => 'inferred · ' + moduleName(path)))]
            : ['unscoped'];
        for (const name of names) modules.set(name, [...(modules.get(name) ?? []), record]);
      }
      const identifiers = new Map<string, KnowledgeBriefCitation[]>();
      for (const record of projectRecords) {
        const signals = extractKnowledgeGraphIdentifiers(record);
        for (const entity of [
          ...signals.component_identifiers,
          ...signals.api_identifiers,
          ...signals.identifiers,
        ].slice(0, 12)) {
          const refs = identifiers.get(entity) ?? [];
          if (
            refs.length < 8 &&
            !refs.some((ref) => ref.record_id === record.id && ref.version === record.version)
          )
            refs.push(citation(record));
          identifiers.set(entity, refs);
        }
      }
      const summary = extract(
        projectRecords.slice(0, 4),
        projectRecords
          .slice(0, 4)
          .map((r) => clean(contentPreview(r), 95))
          .join(' · '),
        'project',
      );
      return {
        project_id,
        records: projectRecords.length,
        summary,
        modules: [...modules.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .slice(0, 32)
          .map(([name, moduleRecords]) => ({
            name,
            records: moduleRecords.length,
            summary: extract(
              moduleRecords.slice(0, 3),
              moduleRecords
                .slice(0, 3)
                .map((r) => clean(contentPreview(r), 105))
                .join(' · '),
              'module',
            ),
          })),
        entities: [...identifiers.entries()]
          .sort(([left], [right]) => left.localeCompare(right))
          .slice(0, 48)
          .map(([name, record_refs]) => ({ name, record_refs })),
      };
    });
}

function maintenanceItems(records: readonly KnowledgeBriefRecord[], asOf: Date) {
  const byId = new Map<string, KnowledgeBriefRecord[]>();
  for (const record of records) byId.set(record.id, [...(byId.get(record.id) ?? []), record]);
  const duplicates: MutableExtract[] = [];
  const conflicts: MutableExtract[] = [];
  const seenPairs = new Set<string>();
  for (let index = 0; index < records.length && duplicates.length < MAX_PAIRS; index++) {
    for (let next = index + 1; next < records.length && duplicates.length < MAX_PAIRS; next++) {
      const left = records[index]!;
      const right = records[next]!;
      if (left.project_id !== right.project_id) continue;
      const sameTitle =
        normalized(left.title) && normalized(left.title) === normalized(right.title);
      const samePath = left.paths.some((path) => right.paths.includes(path));
      if (!sameTitle && !samePath) continue;
      const pair = pairKey(left, right);
      if (seenPairs.has(pair)) continue;
      seenPairs.add(pair);
      const reason = sameTitle ? 'same normalized title' : 'shared path';
      addUnique(
        duplicates,
        extract(
          [left, right],
          `Possible overlap between ${left.title} and ${right.title} (${reason}).`,
          'duplicate',
        ),
      );
      const polarity = (row: KnowledgeBriefRecord) => {
        if (/\b(?:disabled|forbidden|removed|deprecated|must not|unsupported)\b/i.test(row.content))
          return -1;
        if (/\b(?:enabled|required|allowed|supported|mandatory)\b/i.test(row.content)) return 1;
        return 0;
      };
      if (
        polarity(left) * polarity(right) < 0 ||
        left.state !== right.state ||
        left.implementation_state !== right.implementation_state
      )
        addUnique(
          conflicts,
          extract(
            [left, right],
            `Compare ${left.title} with ${right.title}. Their status or requirements may differ (${reason}).`,
            'conflict',
          ),
        );
    }
  }
  const aging: MutableExtract[] = [];
  const replacements: MutableExtract[] = [];
  for (const record of records) {
    const created = Date.parse(record.created_at);
    const expires = Date.parse(record.expires_at);
    const ageDays = Number.isFinite(created)
      ? Math.max(0, Math.floor((asOf.getTime() - created) / 86_400_000))
      : undefined;
    if (
      (ageDays !== undefined && ageDays >= 90) ||
      (Number.isFinite(expires) && expires <= asOf.getTime() + 7 * 86400000)
    ) {
      const age =
        Number.isFinite(expires) && expires <= asOf.getTime()
          ? 'expiry timestamp has passed'
          : expires <= asOf.getTime() + 7 * 86400000
            ? 'expires within seven days'
            : `${ageDays} days old`;
      addUnique(
        aging,
        extract([record], `${record.title} · ${age}. Check for a newer version.`, 'aging'),
      );
    }
    if (record.supersedes_record_id) {
      const prior = byId.get(record.supersedes_record_id) ?? [];
      addUnique(
        replacements,
        extract(
          [record, ...prior.slice(0, 1)],
          prior.length
            ? `${record.title} replaces ${prior[0]!.title} (${prior[0]!.id}).`
            : `${record.title} includes a replacement reference. The earlier version is outside this result.`,
          'replacement',
        ),
      );
    }
  }
  return { duplicates, conflicts, aging, replacements };
}

/** Build a bounded, deterministic brief from rows the caller has already authorized. */
export function buildKnowledgeBrief(
  input: readonly KnowledgeBriefRecord[],
  options: KnowledgeBriefOptions = {},
): KnowledgeBrief {
  const mode = options.mode ?? 'summary';
  const maxBytes = Math.max(512, Math.min(options.maxBytes ?? DEFAULT_MAX_BYTES, 100_000));
  const query = options.query?.trim() || undefined;
  const asOf = new Date(options.now ?? new Date().toISOString());
  const records = chooseRecords(input, query, mode);
  const sections: Record<
    'overview' | 'onboarding' | 'decisions' | 'caveats' | 'gaps' | 'risks' | 'impact' | 'tests',
    MutableExtract[]
  > = {
    overview: [],
    onboarding: [],
    decisions: [],
    caveats: [],
    gaps: [],
    risks: [],
    impact: [],
    tests: [],
  };
  for (const record of records) {
    const item = extract([record], recordText(record), 'record');
    addUnique(sections.overview, item);
    if (isOneOf(record, ['onboard', 'setup', 'install', 'credential', 'access', 'configuration']))
      addUnique(sections.onboarding, extract([record], recordText(record), 'onboarding'));
    if (isOneOf(record, ['decision', 'decided', 'convention', 'policy', 'architecture']))
      addUnique(sections.decisions, extract([record], recordText(record), 'decision'));
    if (isOneOf(record, ['caveat', 'limitation', 'unverified', 'unknown', 'blocked', 'stale']))
      addUnique(sections.caveats, extract([record], recordText(record), 'caveat'));
    if (isOneOf(record, ['question', 'open', 'todo', 'tbd', 'missing', 'gap']))
      addUnique(sections.gaps, extract([record], recordText(record), 'gap'));
    if (
      isOneOf(record, [
        'risk',
        'security',
        'auth',
        'secret',
        'deploy',
        'destructive',
        'failure',
        'break',
      ])
    )
      addUnique(sections.risks, extract([record], recordText(record), 'risk'));
    if (
      record.paths.some((path) => /(?:test|spec|fixture|check)/iu.test(path)) ||
      isOneOf(record, ['test', 'verification', 'validated', 'coverage'])
    )
      addUnique(
        sections.tests,
        extract([record], `Test or verification pointer: ${recordText(record)}`, 'test'),
      );
  }
  const graphRecords = records.map(asGraphRecord);
  const graph = linkAuthorizedRecords(graphRecords, { maxEdges: 96 });
  const byKey = recordMap(records);
  for (const edge of graph.edges.slice(0, MAX_PAIRS)) {
    const left = byKey.get(`${edge.source.record_id}:${edge.source.version}`);
    const right = byKey.get(`${edge.target.record_id}:${edge.target.version}`);
    if (!left || !right || left.project_id !== right.project_id || edge.via?.length) continue;
    addUnique(
      sections.impact,
      extract(
        [left, right],
        `Check ${right.title} when changing ${left.title}. Shared evidence includes ${edge.reasons.map((reason) => reason.replaceAll('_', ' ')).join(', ')}.`,
        'impact',
      ),
    );
  }
  const maintenance = maintenanceItems(records, Number.isNaN(asOf.getTime()) ? new Date(0) : asOf);
  // Fill by priority without repeatedly serializing or mutating a large graph.
  // A single item, including its evidence, is the smallest unit that can be dropped.
  const candidate = { ...sections, ...maintenance };
  type Section = keyof typeof candidate;
  const priorities: Record<KnowledgeBriefMode, Section[]> = {
    onboarding: ['onboarding', 'overview', 'decisions', 'caveats', 'gaps', 'tests'],
    architecture: ['overview', 'decisions', 'impact', 'risks', 'gaps'],
    summary: ['overview', 'decisions', 'caveats', 'gaps', 'tests'],
    impact: ['overview', 'impact', 'risks', 'tests', 'gaps'],
    maintenance: ['conflicts', 'duplicates', 'aging', 'replacements', 'gaps', 'overview'],
  };
  const order = [...new Set([...priorities[mode], ...(Object.keys(candidate) as Section[])])];
  const selected = Object.fromEntries(order.map((k) => [k, []])) as unknown as Record<
    Section,
    MutableExtract[]
  >;
  const { duplicates, conflicts, aging, replacements, ...categories } = selected;
  const result = {
    schema_version: 1 as const,
    mode,
    ...categories,
    hierarchy: [] as RecordGroup[],
    maintenance: { duplicates, conflicts, aging, replacements },
    truncated: input.length > records.length,
    budget: { max_bytes: maxBytes, selected_bytes: 0 },
  };
  let remaining = maxBytes - bytes(result) - 8;
  function admit<T>(target: T[], item: T) {
    const cost = bytes(item) + (target.length ? 1 : 0);
    if (cost > remaining) return false;
    remaining -= cost;
    target.push(item);
    return true;
  }
  const groups = buildHierarchy(records);
  const take = (name: Section, n: number) => {
    const item = candidate[name][n];
    if (!item) return;
    if (!admit(selected[name], item)) result.truncated = true;
  };
  for (const name of priorities[mode].slice(0, 2)) take(name, 0);
  const allocations: Array<[RecordGroup, RecordGroup]> = [];
  for (const group of groups) {
    const compact: RecordGroup = { ...group, modules: [], entities: [] };
    if (admit(result.hierarchy, compact)) allocations.push([group, compact]);
    else result.truncated = true;
  }
  for (const name of order.slice(2)) take(name, 0);
  const extend = (i: number) => {
    for (const [group, compact] of allocations) {
      const module = group.modules[i],
        entity = group.entities[i];
      if (module && !admit(compact.modules, module)) result.truncated = true;
      if (entity && !admit(compact.entities, entity)) result.truncated = true;
    }
  };
  extend(0);
  for (let i = 1; i < MAX_EXTRACTS; i++) {
    for (const name of order) take(name, i);
    extend(i);
  }
  for (let i = 0; i < 5; i++) {
    const actual = bytes(result);
    if (result.budget.selected_bytes === actual) break;
    result.budget.selected_bytes = actual;
  }
  return result;
}
