import { canonicalHash } from '../packages/security/src/index.js';
import {
  checkpointCapsuleSchema,
  uuid,
  proposalInputSchema,
  type CheckpointCapsule,
} from '../packages/domain/src/index.js';

/** JSON.parse permits duplicate keys; rejecting them prevents silent fact replacement. */
function uniqueJson(raw: string): unknown {
  const value: unknown = JSON.parse(raw);
  const frames: { object: boolean; keys: Set<string> }[] = [];
  const tokens =
    raw.match(/"(?:\\.|[^"\\])*"|[{}[\]:,]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g) ??
    [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t === '{' || t === '[') frames.push({ object: t === '{', keys: new Set() });
    else if (t === '}' || t === ']') frames.pop();
    else if (t.startsWith('"') && tokens[i + 1] === ':' && frames.at(-1)?.object) {
      const key = JSON.parse(t) as string,
        keys = frames.at(-1)!.keys;
      if (keys.has(key)) throw Error('Duplicate checkpoint key');
      keys.add(key);
    }
  }
  return value;
}

const reviewCode = (handle: string) =>
  /^[0-9a-f]{12}$/.test(handle) ? handle : canonicalHash({ task: handle }).slice(0, 12);

/** Self-contained selected facts: no second manifest or model-generated references.
 * Only explicit top-level frames are selected; quoted examples stay local. */
function framedCheckpoint(message: string): CheckpointCapsule | undefined {
  const lines = message.trimEnd().split('\n');
  let fence: { char: string; length: number } | undefined;
  let open: { task: string; metadata: Record<string, unknown>; start: number } | undefined;
  let task: string | undefined,
    end = -1,
    legacy = false;
  const proposals: Record<string, unknown>[] = [];
  for (const [index, line] of lines.entries()) {
    if (!fence) {
      if (/^ {0,3}<!--\s*relory\s/i.test(line)) {
        const header = /^ {0,3}<!--\s*relory\s+([\w-]+)\s+(\{.*\})\s*-->[ \t]*$/i.exec(line);
        if (
          open ||
          !header ||
          (!uuid.safeParse(header[1]).success && !/^[0-9a-f]{12}$/.test(header[1]!))
        )
          throw Error('Invalid selected frame');
        const value = uniqueJson(header[2]!);
        if (
          !value ||
          typeof value !== 'object' ||
          Array.isArray(value) ||
          Object.hasOwn(value, 'content')
        )
          throw Error('Invalid selected frame');
        if (task && task !== header[1]) throw Error('Mixed checkpoint tasks');
        task = header[1]!;
        open = { task, metadata: value as Record<string, unknown>, start: index };
        continue;
      }
      const closing = /^ {0,3}<!--\s*\/relory\s*-->[ \t]*(.*)$/i.exec(line);
      if (closing) {
        if (!open) throw Error('Invalid selected frame');
        // Some hosts append a redundant no-new acknowledgement after emitting
        // selected facts. Facts take precedence. Only the exact matching task
        // control is accepted; arbitrary trailing text/another task still fails.
        const acknowledgement = `Relory: no new context to save. [review:${reviewCode(open.task)}]`;
        if (closing[1] && closing[1] !== acknowledgement) throw Error('Invalid selected frame');
        const content = lines.slice(open.start + 1, index).join('\n');
        let metadata = open.metadata;
        // A model may put the explicit structured handoff in the selected body.
        // Relocate those exact fields, never infer status or invent defaults;
        // retain the entire original body and reject ambiguous/duplicate JSON.
        if (metadata.kind === 'handoff' && !Object.hasOwn(metadata, 'handoff')) {
          const jsonFence = /^```(?:json)?\n([\s\S]*)\n```$/.exec(content.trim());
          const source = jsonFence?.[1] ?? content.trim();
          if (jsonFence || source.startsWith('{')) {
            const structured = uniqueJson(source);
            if (!proposalInputSchema.shape.handoff.safeParse(structured).success)
              throw Error('Invalid structured handoff');
            metadata = { ...metadata, handoff: structured };
          } else {
            // No inferred status: the exact body is the only handoff evidence.
            metadata = {
              ...metadata,
              handoff: { completed: [], open_questions: [], next_actions: [] },
            };
          }
        }
        proposals.push({ ...metadata, content });
        if (proposals.length > 16) throw Error('Too many selected facts');
        open = undefined;
        end = index;
        continue;
      }
      if (/^ {0,3}<!--\s*\/?relory-fact\b/i.test(line)) legacy = true;
    }
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!mark) continue;
    if (!fence) {
      if (/^relory(?:\s|$)/i.test(mark[2]!.trim()) || /^relory-fact\s/i.test(mark[2]!.trim()))
        legacy = true;
      fence = { char: mark[1]![0]!, length: mark[1]!.length };
    } else if (mark[1]![0] === fence.char && mark[1]!.length >= fence.length && !mark[2]!.trim())
      fence = undefined;
  }
  if (open) throw Error('Invalid selected frame');
  if (!task) return;
  if (legacy) throw Error('Mixed checkpoint formats');
  if (end !== lines.length - 1) {
    const trailing = lines.slice(end + 1).filter((line) => line.trim().length);
    const acknowledgement = `Relory: no new context to save. [review:${reviewCode(task)}]`;
    if (trailing.length !== 1 || trailing[0] !== acknowledgement)
      throw Error('Checkpoint must be final');
  }
  return checkpointCapsuleSchema.parse({
    ...(uuid.safeParse(task).success ? { task_id: task } : {}),
    review_id: reviewCode(task),
    proposals,
  });
}

/** Extract exactly one final top-level fenced capsule; never a transcript or prose. */
export function finalCheckpointCapsule(message: string): CheckpointCapsule | undefined {
  const framed = framedCheckpoint(message);
  if (framed) return framed;
  const lines = message.trimEnd().split('\n');
  let fence: { char: string; length: number; language: string; start: number } | undefined;
  const facts = new Map<string, string>();
  const references = new Set<string>();
  let selected: { id: string; start: number } | undefined;
  let capsules = 0,
    raw: string | undefined;
  for (const [index, line] of lines.entries()) {
    if (!fence) {
      const open = /^ {0,3}<!--\s*relory-fact\s+([a-z][a-z0-9_-]{0,31})\s*-->[ \t]*$/i.exec(line);
      const close = /^ {0,3}<!--\s*\/relory-fact\s+([a-z][a-z0-9_-]{0,31})\s*-->[ \t]*$/i.exec(
        line,
      );
      if (open) {
        if (selected || facts.has(open[1]!)) throw Error('Invalid fact reference');
        selected = { id: open[1]!, start: index };
        continue;
      }
      if (close) {
        if (!selected || selected.id !== close[1]) throw Error('Invalid fact reference');
        facts.set(selected.id, lines.slice(selected.start + 1, index).join('\n'));
        selected = undefined;
        continue;
      }
    }
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m?.[1]) continue;
    const mark = m[1];
    if (!fence) {
      fence = {
        char: mark[0]!,
        length: mark.length,
        language: /^relory(?:\s+json)?$/i.test(m[2]!.trim()) ? 'relory' : m[2]!.trim(),
        start: index,
      };
      if (fence.language === 'relory') {
        if (selected) throw Error('Invalid fact reference');
        capsules++;
      }
    } else if (mark[0] === fence.char && mark.length >= fence.length && !m[2]!.trim()) {
      if (fence.language === 'relory') {
        if (index !== lines.length - 1) throw Error('Checkpoint must be final');
        raw = lines.slice(fence.start + 1, index).join('\n');
      }
      if (fence.language.startsWith('relory-fact ')) {
        const id = fence.language.slice(12);
        if (!/^[a-z][a-z0-9_-]{0,31}$/.test(id) || facts.has(id))
          throw Error('Invalid fact reference');
        facts.set(id, lines.slice(fence.start + 1, index).join('\n'));
      }
      fence = undefined;
    }
  }
  if (capsules && (fence || capsules !== 1 || raw === undefined))
    throw Error('Invalid checkpoint fence');
  if (selected) throw Error('Invalid fact reference');
  if (fence?.language.startsWith('relory-fact ')) throw Error('Invalid fact reference');
  if (facts.size > 16) throw Error('Too many selected facts');
  if (raw === undefined) {
    if (facts.size) throw Error('Unreferenced selected facts');
    return;
  }
  if (Buffer.byteLength(raw) > 27000) throw Error('Checkpoint exceeds local bound');
  const value = uniqueJson(raw);
  // Some native models add a descriptive summary. Preserve it as data rather
  // than discarding it or spending another model turn. No authority/ACL field
  // is normalized; strict domain validation and screening still follow.
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const root = value as Record<string, unknown>;
    if (!Object.hasOwn(root, 'review_id') && uuid.safeParse(root.task_id).success)
      root.review_id = canonicalHash({ task: root.task_id }).slice(0, 12);
    if (Array.isArray(root.proposals))
      root.proposals = root.proposals.map((original: unknown) => {
        let proposal = original;
        if (
          proposal &&
          typeof proposal === 'object' &&
          !Array.isArray(proposal) &&
          Object.hasOwn(proposal, 'content_ref')
        ) {
          const { content_ref, ...fact } = proposal as Record<string, unknown>;
          if (
            typeof content_ref !== 'string' ||
            !facts.has(content_ref) ||
            references.has(content_ref) ||
            Object.hasOwn(fact, 'content')
          )
            throw Error('Invalid fact reference');
          references.add(content_ref);
          proposal = { ...fact, content: facts.get(content_ref) };
        }
        if (
          !proposal ||
          typeof proposal !== 'object' ||
          Array.isArray(proposal) ||
          !Object.hasOwn(proposal, 'summary')
        )
          return proposal;
        const { summary, ...fact } = proposal as Record<string, unknown>;
        if (typeof summary !== 'string' || !summary.trim() || summary.length > 6000)
          throw Error('Invalid checkpoint summary');
        if (fact.content !== undefined && typeof fact.content !== 'string')
          throw Error('Invalid checkpoint content');
        return {
          ...fact,
          content: typeof fact.content === 'string' ? fact.content + '\n\n' + summary : summary,
        };
      });
  }
  if (facts.size !== references.size) throw Error('Unreferenced selected facts');
  return checkpointCapsuleSchema.parse(value);
}
