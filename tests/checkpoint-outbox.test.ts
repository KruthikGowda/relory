import { afterEach, test, expect } from 'vitest';
import { mkdtemp, readdir, readFile, rm, stat, mkdir, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { contextHookSchema, type ContextHook } from '../packages/domain/src/index.js';
import { canonicalHash, newToken } from '../packages/security/src/index.js';
import {
  commitDurableCheckpoint,
  CheckpointTransportError,
  checkpointReceiptMatches,
} from '../scripts/checkpoint-outbox.js';
const roots: string[] = [];
afterEach(async () => {
  for (const x of roots.splice(0)) await rm(x, { recursive: true, force: true });
});
const payload = () =>
  contextHookSchema.parse({
    event: 'stop',
    harness: 'claude',
    client_session_id: 'native-outbox-session',
    checkpoint: {
      task_id: randomUUID(),
      review_id: '012345abcdef',
      proposals: [
        {
          kind: 'decision',
          title: 'Exact pending fact',
          content: 'Preserve retryCount=4, λ, and null | string exactly.',
          reusable: false,
        },
      ],
    },
  });
const receipt = (p: ContextHook) => ({
  completed: true,
  checkpoint_hash: canonicalHash(p.checkpoint),
  publications: p.checkpoint!.proposals.map(() => ({
    id: randomUUID(),
    version: 1,
    state: 'proposed',
  })),
});
async function options() {
  const root = await mkdtemp(join(tmpdir(), 'relory-private-outbox-'));
  roots.push(root);
  return {
    directory: join(root, 'queue'),
    identity: canonicalHash({ credential: 'fixture-identity' }),
    timeoutMs: 500,
  };
}
test('short task codes require a committed receipt with the independently matching server task ID', () => {
  const task = randomUUID(),
    p = payload();
  delete p.checkpoint!.task_id;
  p.checkpoint!.review_id = canonicalHash({ task }).slice(0, 12);
  const r = { ...receipt(p), task_id: task };
  expect(checkpointReceiptMatches(p, r)).toBe(true);
  expect(checkpointReceiptMatches(p, { ...r, task_id: randomUUID() })).toBe(false);
  expect(checkpointReceiptMatches(p, receipt(p))).toBe(false);
  expect(checkpointReceiptMatches(p, { ...r, checkpoint_hash: 'wrong' })).toBe(false);
});
test('an unavailable save stays private and intact, then a later checkpoint replays it after recovery', async () => {
  const o = await options(),
    first = payload(),
    seen: ContextHook[] = [];
  const a = await commitDurableCheckpoint({
    ...o,
    payload: first,
    post: async () => {
      throw new CheckpointTransportError(503);
    },
  });
  expect(a.pending).toBe(true);
  expect(a.receipts).toHaveLength(0);
  const dir = join(o.directory, o.identity),
    names = await readdir(dir);
  expect(names).toHaveLength(1);
  const path = join(dir, names[0]!);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  const raw = await readFile(path, 'utf8');
  expect(JSON.parse(raw).payload).toEqual(first);
  expect(raw).not.toMatch(/Bearer|transcript|last_assistant|api_token/);
  const b = await commitDurableCheckpoint({
    ...o,
    payload: payload(),
    post: async (p) => {
      seen.push(p);
      return receipt(p);
    },
  });
  expect(b.pending).toBe(false);
  expect(b.receipts).toHaveLength(2);
  expect(seen[1]).toEqual(first);
  expect(await readdir(dir)).toEqual([]);
});
test('missing receipts retain data; permanent rejection holds it; another credential cannot drain it', async () => {
  const o = await options(),
    p = payload();
  const a = await commitDurableCheckpoint({
    ...o,
    payload: p,
    post: async () => ({ completed: true, publications: [] }),
  });
  expect(a.pending).toBe(true);
  const b = await commitDurableCheckpoint({
    ...o,
    payload: p,
    post: async () => {
      throw new CheckpointTransportError(403);
    },
  });
  expect(b.held).toBe(true);
  const dir = join(o.directory, o.identity);
  expect((await readdir(dir))[0]).toMatch(/\.held$/);
  const seen: ContextHook[] = [];
  await commitDurableCheckpoint({
    ...o,
    identity: canonicalHash({ credential: 'other' }),
    payload: payload(),
    post: async (x) => {
      seen.push(x);
      return receipt(x);
    },
  });
  expect(seen).toHaveLength(1);
  expect((await readdir(dir))[0]).toMatch(/\.held$/);
});
test('local secrets are rejected before any queue directory or network write', async () => {
  const o = await options(),
    p = payload();
  p.checkpoint!.proposals[0]!.content = newToken();
  let calls = 0;
  await expect(
    commitDurableCheckpoint({
      ...o,
      payload: p,
      post: async (x) => {
        calls++;
        return receipt(x);
      },
    }),
  ).rejects.toBeDefined();
  expect(calls).toBe(0);
  expect(await readdir(roots[0]!)).toEqual([]);
});

test('crash recovery keeps a complete temporary checkpoint, and symlinked roots cannot receive facts', async () => {
  const o = await options(),
    old = payload(),
    dir = join(o.directory, o.identity);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(
    join(dir, '.' + randomUUID() + '.tmp'),
    JSON.stringify({ version: 1, payload: old }),
    { mode: 0o600 },
  );
  const seen: ContextHook[] = [];
  const r = await commitDurableCheckpoint({
    ...o,
    payload: payload(),
    post: async (x) => {
      seen.push(x);
      return receipt(x);
    },
  });
  expect(r.pending).toBe(false);
  expect(seen).toHaveLength(2);
  expect(seen[1]).toEqual(old);
  const other = await options(),
    target = join(roots.at(-1)!, 'other');
  await mkdir(target, { mode: 0o700 });
  await symlink(target, other.directory);
  await expect(
    commitDurableCheckpoint({ ...other, payload: payload(), post: async (x) => receipt(x) }),
  ).rejects.toBeDefined();
  expect(await readdir(target)).toEqual([]);
});
