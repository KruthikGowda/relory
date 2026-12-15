import { mkdir, open, rename, readdir, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { contextHookSchema, uuid, type ContextHook } from '../packages/domain/src/index.js';
import {
  canonicalHash,
  assertSafeContextHook,
  readPrivateFile,
  assertPrivateDirectory,
} from '../packages/security/src/index.js';

type Row = Record<string, unknown>;

async function readQueuedCheckpoint(path: string, name: string) {
  const value = JSON.parse((await readPrivateFile(path, 32768)).toString('utf8')) as Row;
  if (value.version !== 1 || Object.keys(value).some((k) => !['version', 'payload'].includes(k)))
    throw Error('Invalid private queue entry');
  const payload = contextHookSchema.parse(value.payload);
  if (!payload.checkpoint || canonicalHash(payload) + '.json' !== name)
    throw Error('Private queue integrity mismatch');
  return payload;
}

/** Only a screened pending entry for this exact old task can be recovered at prompt time. */
export async function findPendingTaskCheckpoint(options: {
  identity: string;
  taskId: string;
  harness: ContextHook['harness'];
  session: string;
  directory?: string;
}) {
  if (!/^[0-9a-f]{64}$/.test(options.identity)) throw Error('Invalid queue identity');
  const root = options.directory ?? join(homedir(), '.relory', 'checkpoints');
  const folder = join(root, options.identity);
  try {
    await assertPrivateDirectory(dirname(root));
    await assertPrivateDirectory(root);
    await assertPrivateDirectory(folder);
    for (const name of (await readdir(folder))
      .filter((name) => /^[0-9a-f]{64}\.json$/.test(name))
      .slice(0, 8)) {
      const payload = await readQueuedCheckpoint(join(folder, name), name).catch(() => undefined);
      if (
        payload?.checkpoint?.task_id === options.taskId &&
        payload.harness === options.harness &&
        payload.client_session_id === options.session
      ) {
        await assertSafeContextHook(payload);
        return payload;
      }
    }
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
}
export class CheckpointTransportError extends Error {
  constructor(public status?: number) {
    super('Checkpoint transport unavailable');
  }
}
export const checkpointReceiptMatches = (payload: ContextHook, result: Row) => {
  if (
    !payload.checkpoint ||
    result.completed !== true ||
    result.checkpoint_hash !== canonicalHash(payload.checkpoint) ||
    !Array.isArray(result.publications)
  )
    return false;
  if (
    !payload.checkpoint.task_id &&
    (!uuid.safeParse(result.task_id).success ||
      canonicalHash({ task: result.task_id }).slice(0, 12) !== payload.checkpoint.review_id)
  )
    return false;
  if (
    payload.checkpoint.proposals.length &&
    result.publications.length !== payload.checkpoint.proposals.length
  )
    return false;
  return result.publications.every(
    (x: unknown) =>
      x &&
      typeof x === 'object' &&
      uuid.safeParse((x as Row).id).success &&
      Number.isInteger((x as Row).version) &&
      Number((x as Row).version) > 0,
  );
};

export async function enqueueDurableCheckpoint(options: {
  payload: ContextHook;
  identity: string;
  directory?: string;
}) {
  if (!options.payload.checkpoint) throw Error('Typed checkpoint required');
  await assertSafeContextHook(options.payload);
  let root = options.directory;
  if (!root) {
    const base = join(homedir(), '.relory');
    await mkdir(base, { recursive: true, mode: 0o700 });
    await assertPrivateDirectory(base);
    root = join(base, 'checkpoints');
  } else await assertPrivateDirectory(dirname(root));
  await mkdir(root, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(root);
  const directory = join(root, options.identity);
  if (!/^[0-9a-f]{64}$/.test(options.identity)) throw Error('Invalid private queue identity');
  await mkdir(directory, { mode: 0o700, recursive: true });
  await assertPrivateDirectory(directory);
  // Recover a fully written private temporary file after a host crash. An
  // incomplete file is retained as held evidence, never parsed as a partial save.
  for (const name of (await readdir(directory))
    .filter((n) => /^\.[0-9a-f-]{36}\.tmp$/.test(n))
    .slice(0, 2)) {
    const path = join(directory, name);
    try {
      const entry = JSON.parse((await readPrivateFile(path, 32768)).toString('utf8')) as Row;
      if (
        entry.version !== 1 ||
        Object.keys(entry).some((k) => !['version', 'payload'].includes(k))
      )
        throw Error();
      const payload = contextHookSchema.parse(entry.payload);
      if (!payload.checkpoint) throw Error();
      await assertSafeContextHook(payload);
      await rename(path, join(directory, canonicalHash(payload) + '.json'));
    } catch {
      await rename(path, path.replace(/\.tmp$/, '.partial')).catch((error) => {
        if ((error as { code?: string }).code !== 'ENOENT') throw error;
      });
    }
  }
  const entries = (await readdir(directory)).filter(
    (x) => /^[0-9a-f]{64}\.(json|held)$/.test(x) || /^\.[0-9a-f-]{36}\.partial$/.test(x),
  );
  const name = canonicalHash(options.payload) + '.json';
  const inline = options.payload.checkpoint.proposals.length === 0;
  if (!inline) {
    if (entries.length >= 256 && !entries.includes(name))
      throw Error('Private checkpoint queue full');
    const temporary = join(directory, '.' + randomUUID() + '.tmp');
    const file = await open(temporary, 'wx', 0o600);
    try {
      await file.writeFile(JSON.stringify({ version: 1, payload: options.payload }));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(directory, name));
    const folder = await open(directory, 'r');
    try {
      await folder.sync();
    } finally {
      await folder.close();
    }
  }
  return { directory, name, inline, entries };
}

/** Selected, locally screened facts only. No bearer, transcript, prompt or reply. */
export async function commitDurableCheckpoint(options: {
  payload: ContextHook;
  identity: string;
  directory?: string;
  timeoutMs: number;
  currentOnly?: boolean;
  post(payload: ContextHook, signal: AbortSignal): Promise<Row>;
}) {
  const deadline = performance.now() + options.timeoutMs;
  const { directory, name, inline, entries } = await enqueueDurableCheckpoint(options);
  const receipts: Row[] = [];
  let pending = false,
    held = false;
  // Current publication first; at most one old entry in the same total deadline.
  const work: (string | null)[] = [
    inline ? null : name,
    ...(options.currentOnly
      ? []
      : entries.filter((x) => x !== name && x.endsWith('.json')).slice(0, 1)),
  ];
  for (const item of work) {
    if (performance.now() >= deadline) {
      pending = true;
      break;
    }
    const path = item === null ? undefined : join(directory, item);
    try {
      let payload = options.payload;
      if (path) {
        payload = await readQueuedCheckpoint(path, item!);
        await assertSafeContextHook(payload);
      }
      const result = await options.post(
        payload,
        AbortSignal.timeout(Math.max(1, Math.floor(deadline - performance.now()))),
      );
      if (!checkpointReceiptMatches(payload, result))
        throw Error('Missing confirmed checkpoint receipt');
      receipts.push(result);
      if (path)
        await unlink(path).catch((error) => {
          if ((error as { code?: string }).code !== 'ENOENT') throw error;
        });
    } catch (error) {
      if (
        error instanceof CheckpointTransportError &&
        error.status &&
        error.status >= 400 &&
        error.status < 500 &&
        ![408, 429].includes(error.status)
      ) {
        if (path) await rename(path, path.replace(/\.json$/, '.held'));
        held = true;
      } else pending = true;
      // Never discard an unconfirmed entry or start another slow request on failure.
      break;
    }
  }
  const remaining = (await readdir(directory)).filter(
    (x) => /^[0-9a-f]{64}\.(json|held)$/.test(x) || /^\.[0-9a-f-]{36}\.partial$/.test(x),
  );
  const pendingCount = remaining.filter((x) => x.endsWith('.json')).length;
  const heldCount = remaining.filter((x) => x.endsWith('.held') || x.endsWith('.partial')).length;
  return {
    receipts,
    pending: pending || pendingCount > 0,
    held: held || heldCount > 0,
    pendingCount,
    heldCount,
  };
}

/** Read only: a legacy acknowledgement must not starve already selected facts. */
export async function hasPendingCheckpoint(identity: string, directory?: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(identity)) throw Error('Invalid queue identity');
  const root = directory ?? join(homedir(), '.relory', 'checkpoints');
  try {
    await assertPrivateDirectory(dirname(root));
    await assertPrivateDirectory(root);
    await assertPrivateDirectory(join(root, identity));
    return (await readdir(join(root, identity))).some(
      (x) => /^[0-9a-f]{64}\.(json|held)$/.test(x) || /^\.[0-9a-f-]{36}\.(tmp|partial)$/.test(x),
    );
  } catch (error) {
    if ((error as { code?: string }).code === 'ENOENT') return false;
    throw error;
  }
}
