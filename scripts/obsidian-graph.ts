import { extractKnowledgeGraphIdentifiers } from '../packages/application/src/knowledge-graph.js';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { assertPrivateDirectory, readPrivateFile } from '../packages/security/src/private-file.js';

type Entry = { id: string; project_id: string; version: number; title?: string | undefined };
const marker = '<!-- Relory suggested links -->\n';
const key = (item: Entry) => item.project_id + '/' + item.id;

// Only split after the real closing fence. A marker or a link inside the
// imported literal text is evidence, never executable Markdown.
function parts(text: string) {
  if (!text.startsWith('<!-- Relory Obsidian sync -->\n')) return;
  const opening = /^(`{3,})\n/m.exec(text);
  if (!opening) return;
  const start = opening.index + opening[0].length;
  const close = '\n' + opening[0];
  const end = text.indexOf(close, start);
  if (end < 0) return;
  const offset = end + close.length;
  if (text.length !== offset && !text.startsWith(marker, offset)) return;
  return { base: text.slice(0, offset), content: text.slice(start, end) };
}
export const withoutVaultLinks = (text: string) => parts(text)?.base ?? text;

// The shared matcher supplies the same signals as the agent retrieval path.
// Within a vault keep only distinctive, bounded identifiers, grouped by project.
function anchors(text: string) {
  const ids = extractKnowledgeGraphIdentifiers({ content: text });
  const out = new Map<string, string>();
  const add = (kind: string, candidates: readonly string[]) => {
    for (const value of candidates) {
      if (out.size >= 48) return;
      if (value.length > 120 || value.length < 3 || !/^[a-z0-9_./@#:$-]+$/i.test(value)) continue;
      if (
        kind === 'symbol' &&
        (value.length < 6 ||
          ids.tickets.includes(value) ||
          ids.api_identifiers.includes(value) ||
          ids.component_identifiers.includes(value) ||
          !/[a-z]/i.test(value) ||
          /^(?:https?|markdown|development|typescript|javascript|github|gitlab|unknown|readme|version|unverified|proposed|accepted|project|context|relory|obsidian)$/i.test(
            value,
          ))
      )
        continue;
      out.set(kind + ':' + value, kind);
    }
  };
  add('ticket', ids.tickets);
  add('path', ids.paths);
  add('API', ids.api_identifiers);
  add('component', ids.component_identifiers);
  add('symbol', ids.identifiers);
  return out;
}

export async function refreshVaultLinks(
  vault: string,
  entries: Entry[],
  write: (path: string, content: string) => Promise<void>,
) {
  const edits = new Set<string>();
  const counts = new Map<string, number>();
  let links = 0,
    linked = 0;
  const projects = new Map<string, Entry[]>();
  for (const entry of entries) {
    const group = projects.get(entry.project_id) ?? [];
    group.push(entry);
    projects.set(entry.project_id, group);
  }
  for (const [project, group] of projects) {
    const folder = join(vault, 'relory', project);
    await assertPrivateDirectory(folder);
    const personal = join(vault, 'relory-edits', project);
    const privateEdits = await assertPrivateDirectory(personal).then(
      () => true,
      () => false,
    );
    const index = new Map<string, Entry[]>();
    const nodes = new Map<Entry, Map<string, string>>();
    for (const entry of group) {
      const path = join(folder, entry.id + '.md');
      const note = parts((await readPrivateFile(path, 100_000)).toString());
      if (!note) continue;
      if (privateEdits) {
        const stat = await lstat(join(personal, entry.id + '.md')).catch(() => undefined);
        // Never read personal text or send it to Relory. Show only that the
        // person has annotated this currently visible record.
        if (stat?.isFile() && stat.size > 0 && stat.uid === process.getuid?.())
          edits.add(key(entry));
      }
      const terms = anchors((entry.title ?? '') + '\n' + note.content);
      nodes.set(entry, terms);
      for (const term of terms.keys()) {
        const list = index.get(term) ?? [];
        if (list.length <= 32) list.push(entry);
        index.set(term, list);
      }
    }
    for (const [entry, terms] of nodes) {
      const scores = new Map<Entry, { score: number; reasons: Set<string> }>();
      for (const [term, kind] of terms) {
        const refs = index.get(term)!;
        if (refs.length > 32 || refs.length < 2) continue;
        for (const other of refs) {
          if (entry === other) continue;
          const item = scores.get(other) ?? { score: 0, reasons: new Set<string>() };
          item.score += (kind === 'symbol' ? 1 : 3) / Math.log2(refs.length);
          // Display only matching markers from this record, never a peer's text.
          if (item.reasons.size < 2)
            item.reasons.add(kind + ' `' + term.slice(kind.length + 1) + '`');
          scores.set(other, item);
        }
      }
      const best = [...scores]
        .sort(([a, x], [b, y]) => y.score - x.score || a.id.localeCompare(b.id))
        .slice(0, 5);
      const path = join(folder, entry.id + '.md');
      const current = (await readPrivateFile(path, 100_000)).toString();
      const note = parts(current);
      if (!note) continue;
      const suffix = best.length
        ? marker +
          [
            '',
            '## Related memories',
            '',
            ...best.map(
              ([target, evidence]) =>
                `- [[relory/${key(target)}|${target.title}]] · v${target.version} · shared ${[...evidence.reasons].join(', ')}`,
            ),
            '',
          ].join('\n')
        : '';
      if (note.base + suffix !== current) await write(path, note.base + suffix);
      counts.set(key(entry), best.length);
      links += best.length;
      if (best.length) linked++;
    }
  }
  return { linked, links, edits, counts };
}
