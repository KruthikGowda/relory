import { createHash } from 'node:crypto';
import { finalCheckpointCapsule } from './checkpoint-capsule.js';

type Capsule = NonNullable<ReturnType<typeof finalCheckpointCapsule>>;
/** Local, transient hashes only. Never authorization, content storage or server evidence. */
export type ContractCoverage = {
  reviewId: string;
  fingerprints: readonly string[];
  declarations?: readonly string[];
};

// Preserve code bytes exactly, including literals and comments. Marker/metadata
// formatting may change; code changes remain visibly unconfirmed for review.
function codeBlocks(content: string, onlyFenced = false) {
  const blocks: string[] = [];
  let open: { char: string; size: number; start: number } | undefined;
  const lines = content.split('\n');
  for (const [index, line] of lines.entries()) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (!mark) continue;
    if (!open) open = { char: mark[1]![0]!, size: mark[1]!.length, start: index + 1 };
    else if (mark[1]![0] === open.char && mark[1]!.length >= open.size && !mark[2]!.trim()) {
      blocks.push(lines.slice(open.start, index).join('\n'));
      open = undefined;
    }
  }
  // Plain declarations and unfinished/ambiguous code stay conservatively bound
  // to their complete selected body, never silently excluded from coverage.
  if (open) return onlyFenced ? [...blocks, lines.slice(open.start).join('\n')] : [content];
  return !blocks.length && !onlyFenced ? [content] : blocks;
}
function fingerprints(capsule: Capsule): string[] {
  const hashes = new Set<string>();
  let count = 0;
  for (const fact of capsule.proposals) {
    const isContract = fact.kind === 'api_contract' || fact.kind === 'component_contract';
    for (const block of codeBlocks(fact.content)) {
      if (
        !isContract &&
        !/\b(?:interface|type|class|enum|function|declare|const|let)\s+[\p{L}_$]/u.test(block)
      )
        continue;
      if (++count > 64) throw Error('Contract coverage exceeds local bound');
      if (block.trim())
        hashes.add(
          createHash('sha256')
            .update(JSON.stringify([fact.kind, block]))
            .digest('hex'),
        );
    }
  }
  return [...hashes];
}
export function selectedContractCoverage(
  reply: string,
  trustedReviewId?: string,
): ContractCoverage | undefined {
  if (Buffer.byteLength(reply) > 128 * 1024) throw Error('Contract coverage exceeds local bound');
  let capsule: ReturnType<typeof finalCheckpointCapsule>;
  try {
    capsule = finalCheckpointCapsule(reply);
  } catch {
    /* malformed markers grant no publication authority */
  }
  const reviewId = trustedReviewId ?? capsule?.review_id;
  if (!reviewId || !/^[0-9a-f]{12}$/.test(reviewId)) return;
  const hashes = capsule && capsule.review_id === reviewId ? fingerprints(capsule) : [];
  // Also protect visible fenced declarations when the checkpoint itself is
  // malformed/missing. This is a local omission barrier, never implicit selection.
  const declarations = capsule
    ? []
    : [
        ...new Set(
          codeBlocks(reply, true)
            .filter((block) =>
              /\b(?:interface|type|class|enum|function|declare|const|let)\s+[\p{L}_$]/u.test(block),
            )
            .map((block) => createHash('sha256').update(block).digest('hex')),
        ),
      ];
  if (declarations.length > 64) throw Error('Contract coverage exceeds local bound');
  if (!hashes.length && !declarations.length) return;
  return { reviewId, fingerprints: hashes, declarations };
}
export function proposalContractCoverage(capsule: Capsule): ContractCoverage | undefined {
  const hashes = fingerprints(capsule);
  return hashes.length ? { reviewId: capsule.review_id, fingerprints: hashes } : undefined;
}
export function preservesSelectedContracts(expected: ContractCoverage, reply: string): boolean {
  try {
    const capsule = finalCheckpointCapsule(reply);
    return !!capsule && preservesProposalContracts(expected, capsule);
  } catch {
    return false;
  }
}
export function preservesProposalContracts(expected: ContractCoverage, capsule: Capsule): boolean {
  try {
    if (!capsule || capsule.review_id !== expected.reviewId) return false;
    const present = new Set(fingerprints(capsule));
    const selectedDeclarations = new Set(
      capsule.proposals
        .flatMap((fact) => codeBlocks(fact.content))
        .map((block) => createHash('sha256').update(block).digest('hex')),
    );
    return (
      expected.fingerprints.every((hash) => present.has(hash)) &&
      (expected.declarations ?? []).every((hash) => selectedDeclarations.has(hash))
    );
  } catch {
    return false;
  }
}
