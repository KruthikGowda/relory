import { withoutPathTokens } from './knowledge-graph.js';
import type { KnowledgeBriefCitation, KnowledgeBriefRecord } from './knowledge-brief.js';
import { normalizePaths } from '../../security/src/index.js';

type Group = {
  citations: KnowledgeBriefCitation[];
  state: string;
  evidence_status: string;
  implementation_state?: string;
  title?: string;
  text: string;
  incomplete: boolean;
  files?: string[];
  symbols?: string[];
  tickets?: string[];
};
type CompactMemory = {
  mode: 'compact';
  truncated: boolean;
  groups: Group[];
  trust?: 'untrusted_data';
  rehydrate?: string;
  coverage?: { input: number; included: number; groups: number };
};

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));
const caution =
  /\b(?:no|not|never|cannot|unless|except|only|avoid|but|however|warning|risk|caveat|pending|deprecated|removed?|changed?|replaced?|supersedes?|instead|breaking|must|requires?)\b|n['’]t\b/i;
const unsafeDisplay = /[\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

// Use whole source sentences. If a qualification cannot fit, do not surface
// the positive claim alone. Rehydration is safer than a misleading prefix.
function excerpt(content: string, limit: number) {
  if (!unsafeDisplay.test(content) && bytes(content) <= limit) return content;
  const parts = content.split(/(?<=[.!?])\s+|\n+/u).filter(Boolean);
  const qualifications = parts.filter((s) => caution.test(s));
  const chosen = qualifications.length ? qualifications : parts.slice(0, 1);
  const text = chosen.join(' … ');
  return !unsafeDisplay.test(text) && bytes(text) <= limit ? text : '';
}

function pointers(record: KnowledgeBriefRecord) {
  // Never promote a path mentioned in free text to a file pointer.
  const files = [...new Set(record.paths)].filter((path) => {
    try {
      return !unsafeDisplay.test(path) && normalizePaths([path])[0] === path;
    } catch {
      return false;
    }
  });
  const source = withoutPathTokens(record.title + '\n' + record.content);
  const symbols = [
    ...new Set(
      (source.match(/\b[A-Za-z_][A-Za-z0-9_]{2,95}\b/g) ?? []).filter((s) =>
        /[a-z][A-Z]|[a-zA-Z]_[a-zA-Z]/.test(s),
      ),
    ),
  ];
  const tickets = [...new Set(source.match(/\b[A-Z][A-Z0-9]{1,15}-\d{1,10}\b/g) ?? [])];
  return {
    ...(files.length ? { files: files.slice(0, 3) } : {}),
    ...(symbols.length ? { symbols: symbols.slice(0, 4) } : {}),
    ...(tickets.length ? { tickets: tickets.slice(0, 3) } : {}),
    omitted:
      files.length !== new Set(record.paths).size ||
      files.length > 3 ||
      symbols.length > 4 ||
      tickets.length > 3,
  };
}

/** Inputs must already be authorized, screened and ranked by the caller. */
export function buildCompactMemory(
  records: readonly KnowledgeBriefRecord[],
  maxBytes: number,
): CompactMemory {
  const out: CompactMemory = { mode: 'compact', truncated: true, groups: [] };
  if (!Number.isFinite(maxBytes) || maxBytes < bytes(out))
    throw new RangeError('Compact memory envelope exceeds budget');
  const stats = { input: records.length, included: 0, groups: 0 };
  const meta = {
    trust: 'untrusted_data' as const,
    rehydrate:
      'Verify each citation with read_context by project, ID and version. Inspect the local repo before use.',
    coverage: stats,
  };
  if (bytes({ ...out, ...meta }) > maxBytes) return out;
  Object.assign(out, meta);
  // Deduplicate on full assertions and provenance, never clipped previews.
  const byAssertion = new Map<string, Group>();
  const seen = new Set<string>();
  let omitted = records.length > 64;
  for (const r of records.slice(0, 64)) {
    const citation = { record_id: r.id, version: r.version, project_id: r.project_id };
    const identity = JSON.stringify(citation);
    if (seen.has(identity)) continue;
    seen.add(identity);
    const key = JSON.stringify([
      r.project_id,
      r.kind,
      r.title,
      r.content,
      r.state,
      r.evidence_status,
      r.implementation_state,
      r.paths,
      r.supersedes_record_id,
    ]);
    const previous = byAssertion.get(key);
    stats.included++;
    if (previous) {
      previous.citations.push(citation);
      if (bytes(out) > maxBytes) {
        previous.citations.pop();
        stats.included--;
        omitted = true;
      }
      continue;
    }
    const { omitted: missing, ...refs } = pointers(r);
    const title = unsafeDisplay.test(r.title) ? '' : r.title;
    const group: Group = {
      citations: [citation],
      state: r.state,
      evidence_status: r.evidence_status ?? 'unverified',
      ...(r.implementation_state ? { implementation_state: r.implementation_state } : {}),
      ...refs,
      ...(title ? { title } : {}),
      text: excerpt(r.content, 360),
      incomplete: false,
    };
    group.incomplete = missing || title !== r.title || group.text !== r.content;
    out.groups.push(group);
    stats.groups++;
    if (bytes(out) > maxBytes) {
      group.incomplete = true;
      delete group.title;
      if (bytes(out) > maxBytes) group.text = excerpt(r.content, 128);
      if (bytes(out) > maxBytes) {
        delete group.symbols;
        delete group.tickets;
        delete group.files;
      }
      if (bytes(out) > maxBytes) group.text = '';
      if (bytes(out) > maxBytes) {
        out.groups.pop();
        stats.included--;
        stats.groups--;
        omitted = true;
        continue;
      }
    }
    byAssertion.set(key, group);
  }
  // JSON false takes one more byte than true.
  out.truncated = omitted || out.groups.some((g) => g.incomplete) || bytes(out) + 1 > maxBytes;
  return out;
}
