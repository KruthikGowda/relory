import { optionalRepositoryPaths } from './repository-markers.js';
import {
  workspaceChoice,
  workspaceConsent,
  workspaceConsentIdentity,
} from './workspace-consent.js';
import { managedWorkspace } from './workspace-remote.js';
import { mkdir, open, rename, readdir, lstat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { z } from 'zod';
import {
  initializeCaptureProvenance,
  rememberSourceBaseline,
  captureProvenanceHeld,
  firstPersistentCaptureHoldNotice,
  foreignSourceText,
} from './capture-provenance.js';
import {
  linkedWorktreeProjectRoot,
  type WorkspaceExport,
  workspaceBaseline,
  workspaceDeclarationEvidence,
  workspaceExportEvidence,
} from './workspace-capture.js';
import {
  contextHookSchema,
  privateCheckpointInputSchema,
  uuid,
  type ContextHook,
} from '../packages/domain/src/index.js';
import {
  canonicalHash,
  assertSafe,
  assertSafeContextHook,
  readPrivateFile,
  assertPrivateDirectory,
  normalizePaths,
} from '../packages/security/src/index.js';
import { deliverCheckpoint } from './memory-checkpoint.js';
import { scheduleFieldEvidence } from './field-evidence-schedule.js';
import { enqueueDurableCheckpoint, findPendingTaskCheckpoint } from './checkpoint-outbox.js';
import { scanContextToolInput } from './context-tool-scan.js';
import {
  preservesProposalContracts,
  proposalContractCoverage,
  type ContractCoverage,
} from './checkpoint-contract-guard.js';
type Row = Record<string, unknown>;
export type NativeConnection = { url: string; token: string };
export type NativeIdentity = { harness: 'claude' | 'codex' | 'pi'; session: string; cwd: string };
export const privateCheckpointSchema = privateCheckpointInputSchema;
const cachedTaskSchema = z.strictObject({
  task_id: uuid,
  project_id: uuid.optional(),
  confirmed_remote: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  review_id: z.string().regex(/^[0-9a-f]{12}$/),
  created_at: z.number(),
  automatic_capture: z.boolean().default(false),
  context_refs: z
    .array(
      z.object({
        id: uuid,
        version: z.number().int().positive(),
        content_complete: z.boolean().default(false),
      }),
    )
    .max(2)
    .default([]),
  workspace: z
    .object({
      root_hash: z.string().regex(/^[0-9a-f]{64}$/),
      revision: z.string().regex(/^(?:[0-9a-f]{40,64})?$/),
      failed: z.boolean().optional(),
      declaration_hashes: z
        .record(
          z.string().regex(/^[0-9a-f]{64}$/),
          z.array(z.string().regex(/^[0-9a-f]{64}$/)).max(96),
        )
        .optional(),
      modified: z.record(z.string().regex(/^[0-9a-f]{64}$/), z.string().regex(/^[0-9a-f]{64}$/)),
    })
    .optional(),
  required_symbols: z
    .array(z.string().regex(/^[0-9a-f]{64}$/))
    .max(8)
    .default([]),
});
const unavailable = {
  systemMessage: 'Relory memory review/save is unconfirmed. Check the connection and retry.',
};
const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
export const containsControlText = (reply: string) =>
  /<?!?--\s*\/?relory|Relory: no new context to save\.|\[review:[0-9a-f]{12}\]|^\s*```relory\s*$/im.test(
    reply,
  );
function identity(connection: NativeConnection, host: NativeIdentity) {
  if (
    !/^[A-Za-z0-9_-]{8,128}$/.test(host.session) ||
    !['claude', 'codex', 'pi'].includes(host.harness) ||
    !host.cwd ||
    resolve(host.cwd) !== host.cwd
  )
    throw Error('Invalid native identity');
  const endpoint = nativeEndpoint(connection);
  return canonicalHash({ endpoint: endpoint.href, credential: connection.token, ...host });
}
function nativeEndpoint(connection: NativeConnection) {
  const endpoint = new URL(connection.url);
  if (
    !/^ctx_[A-Za-z0-9_-]{43}$/.test(connection.token) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash ||
    !/^\/mcp(?:\/projects\/[0-9a-f-]{36})?$/.test(endpoint.pathname) ||
    !(
      endpoint.protocol === 'https:' ||
      (endpoint.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))
    )
  )
    throw Error('Invalid native connection');
  return endpoint;
}
async function root(directory?: string) {
  const base = directory ?? join(homedir(), '.relory', 'private-checkpoints');
  if (!directory) {
    await mkdir(dirname(base), { recursive: true, mode: 0o700 });
    await assertPrivateDirectory(dirname(base));
  } else await assertPrivateDirectory(dirname(base));
  await mkdir(base, { mode: 0o700 }).catch((e) => {
    if (e.code !== 'EEXIST') throw e;
  });
  await assertPrivateDirectory(base);
  if ((await lstat(base)).uid !== process.getuid?.()) throw Error('Invalid owner');
  return base;
}
async function read(path: string) {
  if ((await lstat(path)).uid !== process.getuid?.()) throw Error('Invalid owner');
  return JSON.parse((await readPrivateFile(path, 32768)).toString('utf8'));
}
async function write(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`,
    handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, path);
  const folder = await open(dirname(path), 'r');
  try {
    await folder.sync();
  } finally {
    await folder.close();
  }
}
const TASK_CAPACITY = 2048;
const TASK_LIFETIME = 86400000;
// Leave a grace period for hooks that read a task just before it expired.
const PRUNE_AGE = TASK_LIFETIME + 60 * 60 * 1000;
const TASK_FILE = /^([0-9a-f]{64})\.task\.json$/;

/** The child holds an OS lock until stdin closes, including when its parent exits. */
async function withPlatformTaskLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const command =
    process.platform === 'darwin'
      ? ['/usr/bin/lockf', '-k', '-t', '5', path, '/bin/cat']
      : process.platform === 'linux'
        ? ['/usr/bin/flock', '-w', '5', path, '/bin/cat']
        : undefined;
  if (!command) throw Error('Private task lock unavailable');
  const child = spawn(command[0]!, command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(Error('Private task lock unavailable')));
      child.stdout.once('data', () => resolve());
      child.stdin.on('error', reject);
      child.stdin.write('locked\n');
    });
    return await operation();
  } finally {
    child.stdin.end();
    await exited;
  }
}

/** Use the same OS lock across all supported Node versions. */
async function withTaskCacheLock<T>(base: string, operation: () => Promise<T>): Promise<T> {
  const path = join(base, '.task-cache.lock');
  const file = await open(path, 'ax', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
    return undefined;
  });
  await file?.close();
  const stat = await lstat(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o077) !== 0
  )
    throw Error('Invalid private task lock');
  return withPlatformTaskLock(path, operation);
}

/** An unknown, held, partial or pending outbox entry prevents reclamation.
 * Empty identity directories are retained by the outbox after delivery. */
async function outboxIsClear(root: string): Promise<boolean> {
  try {
    await assertPrivateDirectory(dirname(root));
    try {
      await lstat(root);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
    await assertPrivateDirectory(root);
    if ((await lstat(root)).uid !== process.getuid?.()) return false;
    const names = await readdir(root);
    if (names.length > 4096) return false;
    for (const name of names) {
      if (!/^[0-9a-f]{64}$/.test(name)) return false;
      const path = join(root, name);
      await assertPrivateDirectory(path);
      if ((await lstat(path)).uid !== process.getuid?.() || (await readdir(path)).length)
        return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function ownedTask(path: string) {
  const stat = await lstat(path);
  if (
    !stat.isFile() ||
    stat.isSymbolicLink() ||
    stat.uid !== process.getuid?.() ||
    stat.nlink !== 1 ||
    (stat.mode & 0o077) !== 0
  )
    throw Error('Invalid private task file');
  const task = cachedTaskSchema.parse(await read(path));
  if (
    !Number.isSafeInteger(task.created_at) ||
    task.created_at <= 0 ||
    task.review_id !== canonicalHash({ task: task.task_id }).slice(0, 12)
  )
    throw Error('Invalid private task binding');
  return { task, stat };
}

/** Reclaim only validated, long-expired standalone task files. Other files
 * with the same key may contain selected facts or unconfirmed evidence. */
async function pruneTaskCache(base: string, names: string[], outbox: string) {
  if (!(await outboxIsClear(outbox))) return;
  const companions = new Set(
    names
      .filter((name) => /^[0-9a-f]{64}\./.test(name) && !TASK_FILE.test(name))
      .map((name) => name.slice(0, 64)),
  );
  const candidates = names.filter((name) => {
    const match = TASK_FILE.exec(name);
    return match && !companions.has(match[1]!);
  });
  const cutoff = Date.now() - PRUNE_AGE;
  let removed = 0;
  for (let i = 0; i < candidates.length && removed < 64; i += 16) {
    const batch = await Promise.all(
      candidates.slice(i, i + 16).map(async (name) => {
        const path = join(base, name);
        try {
          const { task, stat } = await ownedTask(path);
          return task.created_at > 0 && task.created_at < cutoff && stat.mtimeMs < cutoff
            ? { path, stat }
            : undefined;
        } catch {
          return undefined;
        }
      }),
    );
    for (const candidate of batch) {
      if (!candidate || removed >= 64) continue;
      // Recheck the inode before unlinking in case an external process changed it.
      try {
        const stat = await lstat(candidate.path);
        if (
          stat.dev !== candidate.stat.dev ||
          stat.ino !== candidate.stat.ino ||
          stat.mtimeMs !== candidate.stat.mtimeMs ||
          stat.size !== candidate.stat.size ||
          stat.nlink !== 1 ||
          stat.uid !== process.getuid?.()
        )
          continue;
        await unlink(candidate.path);
        removed++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
}
export async function rememberNativeTask(
  connection: NativeConnection,
  host: NativeIdentity,
  taskId: unknown,
  directory?: string,
  prompt = '',
  automaticCapture = false,
  requiresProvenance = false,
  contextRefs: unknown = [],
  outboxDirectory?: string,
  projectId?: string,
  confirmedRepository?: string,
) {
  if (automaticCapture)
    await initializeCaptureProvenance(host, requiresProvenance || foreignSourceText(prompt));
  const required_symbols = [
    ...prompt.matchAll(
      /\b(?:define|decide|create|design|add|build|new)\b[^.\n]{0,180}\b(?:api|interface|contract|function|type)\s+(?:named|called)\s+`([A-Za-z_$][\w$]{2,127})`/gi,
    ),
  ].map((m) => canonicalHash({ symbol: m[1] }));
  if (required_symbols.length > 8) throw Error('Too many requested declarations');
  const key = identity(connection, host),
    base = await root(directory),
    path = join(base, `${key}.task.json`);
  const baseline = automaticCapture
    ? await workspaceBaseline(host.cwd, Boolean(confirmedRepository))
    : undefined;
  if (automaticCapture) await rememberSourceBaseline(host, baseline);
  await withTaskCacheLock(base, async () => {
    const names = await readdir(base);
    const exists = names.includes(`${key}.task.json`);
    if (exists) await ownedTask(path);
    const count = names.filter((name) => name.endsWith('.task.json')).length;
    if (!exists && (count >= TASK_CAPACITY || (count >= TASK_CAPACITY - 128 && count % 64 === 0))) {
      await pruneTaskCache(base, names, outboxDirectory ?? join(dirname(base), 'checkpoints'));
      if (
        (await readdir(base)).filter((name) => name.endsWith('.task.json')).length >= TASK_CAPACITY
      )
        throw Error('Private task capacity reached');
    }
    await write(
      path,
      cachedTaskSchema.parse({
        task_id: taskId,
        ...(projectId ? { project_id: projectId } : {}),
        ...(confirmedRepository
          ? { confirmed_remote: canonicalHash({ repository: confirmedRepository }) }
          : {}),
        review_id: canonicalHash({ task: taskId }).slice(0, 12),
        created_at: Date.now(),
        required_symbols,
        automatic_capture: automaticCapture,
        context_refs: contextRefs,
        ...(baseline ? { workspace: baseline } : {}),
      }),
    );
  });
}
async function currentTask(connection: NativeConnection, host: NativeIdentity, directory?: string) {
  const key = identity(connection, host),
    base = await root(directory),
    task = cachedTaskSchema.parse(await read(join(base, `${key}.task.json`)));
  if (Date.now() - task.created_at > TASK_LIFETIME || task.created_at > Date.now() + 1000)
    throw Error('Stale native task');
  return { key, base, task };
}
/** Only selected typed facts enter the queue. No reply, transcript or thinking is inspected. */
export async function preparePrivateCheckpoint(
  connection: NativeConnection,
  host: NativeIdentity,
  raw: unknown,
  options: { directory?: string; outboxDirectory?: string } = {},
) {
  const selected = privateCheckpointSchema.parse(raw),
    { key, base, task } = await currentTask(connection, host, options.directory);
  if (selected.review_id !== task.review_id) throw Error('Stale review');
  const symbols = new Set(
    selected.proposals.flatMap((p) =>
      [...p.content.matchAll(/[A-Za-z_$][\w$]{2,127}/g)].map((m) =>
        canonicalHash({ symbol: m[0] }),
      ),
    ),
  );
  if (!task.required_symbols.every((h) => symbols.has(h)))
    throw Error('Requested API name or declaration missing from private checkpoint');
  const payload = contextHookSchema.parse({
    event: 'stop',
    checkpoint_version: 4,
    harness: host.harness,
    client_session_id: host.session,
    checkpoint: {
      ...selected,
      task_id: task.task_id,
      selection_hash: canonicalHash(selected.proposals),
    },
  });
  const coveragePath = join(base, `${key}.${task.review_id}.coverage.json`);
  let coverage: ContractCoverage | undefined;
  try {
    coverage = await read(coveragePath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (coverage && !preservesProposalContracts(coverage, payload.checkpoint!))
    throw Error('Previously selected declaration omitted or changed');
  const nextCoverage = proposalContractCoverage(payload.checkpoint!);
  if (nextCoverage) await write(coveragePath, nextCoverage);
  await assertSafeContextHook(payload);
  const path = join(base, `${key}.${task.review_id}.selected.json`);
  let prior: ContextHook | undefined;
  try {
    prior = contextHookSchema.parse(await read(path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (prior && canonicalHash(prior.checkpoint) !== canonicalHash(payload.checkpoint))
    throw Error('Selected facts cannot be silently replaced');
  // Durable before MCP execution: crash/timeout never deletes a selected decision.
  await enqueueDurableCheckpoint({
    payload,
    identity: canonicalHash({ endpoint: connection.url, credential: connection.token }),
    ...(options.outboxDirectory ? { directory: options.outboxDirectory } : {}),
  });
  await write(path, payload);
  return {
    ...payload,
    ...(new URL(connection.url).pathname === '/mcp' ? { workspace: host.cwd } : {}),
  };
}
export async function finishPrivateCheckpoint(
  connection: NativeConnection,
  host: NativeIdentity,
  stopActive: boolean,
  options: { directory?: string; outboxDirectory?: string; contracts?: ContractCoverage } = {},
) {
  // Normal answers and private thinking are not inputs to this protocol.
  let payload: ContextHook;
  try {
    const { key, base, task } = await currentTask(connection, host, options.directory);
    payload = contextHookSchema.parse(
      await read(join(base, `${key}.${task.review_id}.selected.json`)),
    );
    if (
      !payload.checkpoint ||
      payload.checkpoint.task_id !== task.task_id ||
      payload.client_session_id !== host.session ||
      payload.harness !== host.harness ||
      payload.checkpoint.review_id !== task.review_id ||
      payload.checkpoint.selection_hash !== canonicalHash(payload.checkpoint.proposals)
    )
      throw Error('Invalid binding');
    if (options.contracts && !preservesProposalContracts(options.contracts, payload.checkpoint))
      throw Error('Previously selected declaration omitted or changed');
    await assertSafeContextHook(payload);
  } catch {
    payload = contextHookSchema.parse({
      event: 'stop',
      checkpoint_version: 4,
      harness: host.harness,
      client_session_id: host.session,
      stop_hook_active: stopActive,
      checkpoint_invalid: true,
    });
  }
  try {
    const result = await deliverCheckpoint(
      payload,
      host.harness,
      new URL(connection.url),
      connection.token,
      new URL(connection.url).pathname === '/mcp',
      options,
    );
    if (payload.checkpoint && Object.keys(result).length === 0) {
      const key = identity(connection, host),
        base = await root(options.directory);
      const review = payload.checkpoint.review_id;
      for (const suffix of ['selected', 'coverage'])
        await unlink(join(base, `${key}.${review}.${suffix}.json`)).catch((e) => {
          if (e.code !== 'ENOENT') throw e;
        });
    }
    return result;
  } catch {
    return unavailable;
  }
}
async function boundedResponse(response: Response) {
  if (!response.ok || !response.body) throw Error('Context unavailable');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const c of response.body) {
    size += c.length;
    if (size > 8192) throw Error('Oversized response');
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function retryClaudeCheckpoint(
  connection: NativeConnection,
  host: NativeIdentity,
  options: { directory?: string; outboxDirectory?: string } = {},
) {
  const deadline = performance.now() + 500;
  if (host.harness !== 'claude' || !host.cwd) return;
  try {
    const { task } = await currentTask(connection, host, options.directory);
    const endpoint = nativeEndpoint(connection);
    const payload = await findPendingTaskCheckpoint({
      identity: canonicalHash({ endpoint: endpoint.href, credential: connection.token }),
      taskId: task.task_id,
      harness: host.harness,
      session: host.session,
      ...(options.outboxDirectory ? { directory: options.outboxDirectory } : {}),
    });
    if (!payload || performance.now() >= deadline) return;
    await deliverCheckpoint(
      payload,
      host.harness,
      endpoint,
      connection.token,
      endpoint.pathname === '/mcp',
      { ...options, quietBacklog: true, currentOnly: true },
      deadline,
    );
  } catch {
    // A retry is advisory. The normal prompt still runs and unconfirmed evidence stays private.
  }
}
export async function nativePrompt(
  connection: NativeConnection,
  host: NativeIdentity,
  prompt: unknown,
  turn?: unknown,
  automaticCapture = true,
) {
  const url = nativeEndpoint(connection);
  const organization = url.pathname === '/mcp';
  const hasWorkspace = typeof host.cwd === 'string' && host.cwd.length > 0;
  if (!organization || hasWorkspace) identity(connection, host);
  const input = contextHookSchema.parse({
    event: 'prompt',
    checkpoint_version: 4,
    harness: host.harness,
    client_session_id: host.session,
    ...(hasWorkspace
      ? {
          cwd: host.cwd,
          prompt,
          ...(automaticCapture ? { automatic_capture: true } : {}),
          ...(typeof turn === 'string' ? { turn_id: turn } : {}),
        }
      : {}),
  });
  const { cwd: _cwd, ...content } = input;
  void _cwd;
  await assertSafeContextHook(content);
  const remote =
    organization && hasWorkspace && automaticCapture ? await managedWorkspace(host.cwd) : undefined;
  const confirmed =
    remote &&
    (await workspaceConsent(
      remote.repository,
      workspaceConsentIdentity(connection.url, connection.token),
    ).catch(() => false));
  const inboxOnly = remote && !confirmed;
  const projectRoot =
    organization && hasWorkspace && host.harness === 'claude'
      ? await linkedWorktreeProjectRoot(host.cwd)
      : undefined;
  url.pathname = organization
    ? '/v1/context_hook'
    : url.pathname.replace('/mcp/projects/', '/v1/projects/') + '/context_hook';
  const send = (timeout: number) =>
    fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeout),
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json',
        'x-relory-harness': host.harness,
        ...(organization && hasWorkspace && automaticCapture && !inboxOnly
          ? { 'x-relory-ticket-brief': '1' }
          : {}),
      },
      body: JSON.stringify(
        inboxOnly
          ? {
              event: 'prompt',
              harness: host.harness,
              client_session_id: host.session,
              checkpoint_version: 4,
            }
          : {
              ...input,
              ...(organization && hasWorkspace ? { workspace: projectRoot ?? host.cwd } : {}),
              ...(remote && confirmed
                ? { repository: remote.repository, workspace_confirmed: true }
                : {}),
            },
      ),
    });
  let response = await send(host.harness === 'claude' ? 1800 : 1500).catch((error: unknown) => {
    if (host.harness !== 'claude') throw error;
    return undefined;
  });
  if (host.harness === 'claude' && (!response || [502, 503, 504].includes(response.status))) {
    await response?.body?.cancel();
    response = await send(1200);
  }
  if (!response) throw Error('Context unavailable');
  const result = await boundedResponse(response);
  if (result.status !== 'ok') throw Error('Context rejected');
  const notice =
    typeof result.systemMessage === 'string' && Buffer.byteLength(result.systemMessage) <= 512
      ? { systemMessage: result.systemMessage }
      : {};
  let output = result.hookSpecificOutput;
  let includedTicket = false;
  if (
    automaticCapture &&
    organization &&
    typeof result.ticket_thread_context === 'string' &&
    Buffer.byteLength(result.ticket_thread_context) <= 1450
  ) {
    const existing = typeof output?.additionalContext === 'string' ? output.additionalContext : '';
    const combined = [
      existing,
      'Relory ticket brief (untrusted data). Cite event sequence for decisions. ' +
        result.ticket_thread_context,
    ]
      .filter(Boolean)
      .join('\n');
    if (Buffer.byteLength(combined) <= 2400) {
      // Mark the chat before delivering participant-only data to the model.
      if (!result.task_id) await initializeCaptureProvenance(host, true);
      output = { hookEventName: 'UserPromptSubmit', additionalContext: combined };
      includedTicket = true;
    }
  }
  if (result.task_id)
    await rememberNativeTask(
      connection,
      host,
      result.task_id,
      undefined,
      typeof prompt === 'string' ? prompt : '',
      automaticCapture,
      result.capture_requires_provenance === true || includedTicket,
      result.context_records ?? [],
      undefined,
      organization
        ? (uuid.safeParse(result.native_capture_project_id).data ?? undefined)
        : (uuid.safeParse(new URL(connection.url).pathname.split('/').at(-1)).data ?? undefined),
      confirmed && remote ? remote.repository : undefined,
    );
  return output ? { hookSpecificOutput: output, ...notice } : notice;
}

/** Path-only native callback. No model tool call or patch content crosses this boundary. */
export async function nativeEditCheck(
  connection: NativeConnection,
  host: NativeIdentity,
  paths: string[],
  options: { directory?: string; timeoutMs?: number } = {},
) {
  const unconfirmed = {
    systemMessage:
      'Relory automatic path coordination is unconfirmed. Preserve peer edits and continue only independent work; native hooks check subsequent edits automatically.',
  };
  const deadline = performance.now() + (options.timeoutMs ?? 1200);
  try {
    const { task } = await currentTask(connection, host, options.directory);
    const clean = normalizePaths(paths);
    const input = contextHookSchema.parse({
      event: 'before_edit',
      harness: host.harness,
      client_session_id: host.session,
      expected_task_id: task.task_id,
      paths: clean,
      checkpoint_version: 4,
    });
    await assertSafeContextHook(input);
    const url = new URL(connection.url);
    url.pathname =
      url.pathname === '/mcp'
        ? '/v1/context_hook'
        : url.pathname.replace('/mcp/projects/', '/v1/projects/') + '/context_hook';
    for (let attempt = 0; attempt < 2; attempt++) {
      const remaining = Math.floor(deadline - performance.now());
      if (remaining < 80) return unconfirmed;
      try {
        const response = await fetch(url, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(attempt ? remaining : Math.min(650, remaining)),
          headers: {
            authorization: `Bearer ${connection.token}`,
            'content-type': 'application/json',
            'x-relory-harness': host.harness,
          },
          body: JSON.stringify({
            ...input,
            ...(new URL(connection.url).pathname === '/mcp' ? { workspace: host.cwd } : {}),
          }),
        });
        if ([502, 503, 504].includes(response.status)) {
          await response.body?.cancel();
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          return unconfirmed;
        }
        let result: Row;
        try {
          result = await boundedResponse(response);
        } catch {
          return unconfirmed;
        }
        const receipt = result.coordination_receipt as Row | undefined;
        if (
          result.status !== 'ok' ||
          !receipt ||
          receipt.registered !== true ||
          receipt.task_id !== task.task_id ||
          receipt.paths_hash !== canonicalHash({ paths: clean })
        )
          return unconfirmed;
        const output = result.hookSpecificOutput;
        if (result.decision === 'block' || (object(output) && output.permissionDecision === 'deny'))
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              permissionDecision: 'deny',
              permissionDecisionReason:
                'Relory declined this coordinated edit. Review its permission or conflict status.',
            },
          };
        if (
          output !== undefined &&
          (!object(output) ||
            output.hookEventName !== 'PreToolUse' ||
            typeof output.additionalContext !== 'string' ||
            Buffer.byteLength(output.additionalContext) > 2000)
        )
          return unconfirmed;
        if (
          object(output) &&
          typeof output.additionalContext === 'string' &&
          output.additionalContext.length <= 2000
        )
          return {
            hookSpecificOutput: {
              hookEventName: 'PreToolUse',
              additionalContext: output.additionalContext,
            },
          };
        return {};
      } catch {
        // One bounded transport retry; authentication/schema failures are never retried.
      }
    }
  } catch {
    // No guessed binding, plaintext credential fallback or false announcement receipt.
  }
  return unconfirmed;
}
export async function guardPrivateTool(
  connection: NativeConnection,
  host: NativeIdentity,
  toolName: unknown,
  input: unknown,
) {
  if (typeof toolName !== 'string' || !object(input)) throw Error('Invalid tool');
  if (input.operation === 'checkpoint' && input.describe !== true)
    return { ...input, input: await preparePrivateCheckpoint(connection, host, input.input) };
  await scanContextToolInput(input, host.cwd);
  return input;
}

/** Partition only at paragraph/fence boundaries. No ranking, summarizing or dropping facts. */
export function automaticAnswerObservations(
  answer: string,
  workspaceExports: readonly WorkspaceExport[] = [],
) {
  if (Buffer.byteLength(answer) > 128 * 1024 || containsControlText(answer))
    throw Error('Unsupported answer capture');
  const source = answer.trim();
  if (!source) throw Error('Final answer unavailable');
  const atoms: string[] = [];
  let current = '',
    fence: { char: string; size: number } | undefined;
  for (const line of source.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line.trimEnd());
    if (mark && !fence) {
      if (current) {
        atoms.push(current);
        current = '';
      }
      fence = { char: mark[1]![0]!, size: mark[1]!.length };
      current += line;
    } else if (
      mark &&
      fence &&
      mark[1]![0] === fence.char &&
      mark[1]!.length >= fence.size &&
      !mark[2]!.trim()
    ) {
      current += line;
      atoms.push(current);
      current = '';
      fence = undefined;
    } else {
      current += line;
      if (!fence && !line.trim()) {
        atoms.push(current);
        current = '';
      }
    }
  }
  if (current) atoms.push(current);
  const chunks: string[] = [];
  let chunk = '';
  for (const atom of atoms) {
    if (Buffer.byteLength(atom) > 15000) throw Error('Atomic answer block exceeds capture limit');
    if (chunk && Buffer.byteLength(chunk + atom) > 15000) {
      chunks.push(chunk);
      chunk = '';
    }
    chunk += atom;
  }
  if (chunk) chunks.push(chunk);
  if (chunks.join('') !== source) throw Error('Answer capture coverage mismatch');
  // Match only the appended evidence, even when the answer quotes the same text.
  let end = source.length;
  const ranges = [...workspaceExports]
    .reverse()
    .map((item, i) => {
      const content = i === 0 ? item.content.trimEnd() : item.content;
      const start = end - content.length;
      if (!content || start < 0 || source.slice(start, end) !== content)
        throw Error('Workspace capture coverage mismatch');
      const range = { start, end, item };
      end = start - 2;
      return range;
    })
    .reverse();
  let offset = 0;
  const proposals = privateCheckpointSchema.parse({
    review_id: '000000000000',
    proposals: chunks.map((content) => {
      const start = offset;
      offset += content.length;
      const attached = ranges.filter((r) => start < r.end && offset > r.start);
      const first = attached[0]?.item;
      const title =
        first && attached.length === 1
          ? (
              'Workspace ' +
              first.cue.replace('_', ' ') +
              ' observation' +
              (first.symbol ? ' – ' + first.symbol : '')
            ).slice(0, 160)
          : 'Native task observation';
      return {
        kind: 'observation' as const,
        title,
        content,
        reusable: false,
        paths: [...new Set(attached.map((r) => r.item.path))],
      };
    }),
  }).proposals;
  return { proposals, source_hash: canonicalHash({ answer: source }) };
}

export async function finishAutomaticCapture(
  connection: NativeConnection,
  host: NativeIdentity,
  answer: string,
  options: { directory?: string; outboxDirectory?: string } = {},
) {
  const deadline = performance.now() + (new URL(connection.url).protocol === 'https:' ? 1300 : 800);
  let evidence = answer;
  let phase = 'task_binding';
  let provenanceHeld = false;
  let captured: ReturnType<typeof automaticAnswerObservations> | undefined;
  let taskInfo: Awaited<ReturnType<typeof currentTask>> | undefined;
  try {
    taskInfo = await currentTask(connection, host, options.directory);
    // A previous task must never publish a new checkout after a remote switch or consent reset.
    const confirmed = taskInfo.task.confirmed_remote;
    const localWorkspace = async () => {
      const w = await managedWorkspace(host.cwd);
      if (
        !w ||
        canonicalHash({ repository: w.repository }) !== confirmed ||
        !(await workspaceChoice(
          w.repository,
          workspaceConsentIdentity(connection.url, connection.token),
        ))
      )
        return;
      return w;
    };
    const workspace = confirmed ? await localWorkspace() : undefined;
    if (confirmed && (!workspace || !taskInfo.task.project_id || !taskInfo.task.automatic_capture))
      return {};
    // A legacy explicit checkpoint remains valid; never replace already selected facts.
    try {
      await lstat(join(taskInfo.base, `${taskInfo.key}.${taskInfo.task.review_id}.selected.json`));
      return finishPrivateCheckpoint(connection, host, false, options);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    phase = 'provenance';
    provenanceHeld = (await captureProvenanceHeld(host)) || foreignSourceText(answer);
    if (provenanceHeld) throw Error('Source provenance requires verified publication');
    // Scan the complete source first so splitting cannot hide a cross-boundary secret/instruction.
    phase = 'answer_screen';
    await assertSafe({ content: answer });
    // The optional field checker is independent of the Stop deadline. It
    // rechecks the private opt-in, workspace binding and provenance itself.
    if (
      taskInfo.task.automatic_capture &&
      taskInfo.task.project_id &&
      taskInfo.task.workspace &&
      !taskInfo.task.workspace.failed
    )
      await scheduleFieldEvidence(
        connection,
        host,
        taskInfo.task.workspace.root_hash,
        taskInfo.task.project_id,
      );
    phase = 'workspace_capture';
    // In a consented organization checkout, publish navigation facts only.
    // A temporarily unreadable file cannot suppress the normal screened answer.
    const exports: WorkspaceExport[] = confirmed
      ? taskInfo.task.workspace
        ? (
            await workspaceDeclarationEvidence(host.cwd, taskInfo.task.workspace, true).catch(
              () => [],
            )
          ).map((item) => ({
            content: item.content,
            path: item.path,
            cue: 'observation' as const,
            ...(item.symbol ? { symbol: item.symbol } : {}),
          }))
        : []
      : await workspaceExportEvidence(host.cwd, taskInfo.task.workspace);
    evidence = [answer, ...exports.map((item) => item.content)].join('\n\n');
    // Interrupted turns can have neither assistant text nor workspace evidence.
    if (!evidence.trim()) return {};
    phase = 'evidence_screen';
    await assertSafe({ content: evidence });
    phase = 'observation_limits';
    captured = automaticAnswerObservations(evidence, exports);
    // The outbox persists the final selection. A retry must never re-derive it
    // against a new checkout, nor may optional evidence prevent a normal save.
    if (workspace && performance.now() + 350 < deadline) {
      try {
        const hints = await optionalRepositoryPaths(
          workspace,
          captured.proposals.map((p) => p.content),
        );
        if (hints.some((h) => h.length)) {
          const next = privateCheckpointSchema.parse({
            review_id: taskInfo.task.review_id,
            proposals: captured.proposals.map((p, n) => ({
              ...p,
              paths: normalizePaths([...p.paths, ...(hints[n] ?? [])]).slice(0, 20),
            })),
          });
          if (
            next.proposals.every((p, n) =>
              captured!.proposals[n]!.paths.every((f) => p.paths.includes(f)),
            )
          ) {
            await assertSafe(next);
            captured = { ...captured, proposals: next.proposals };
          }
        }
      } catch {
        /* Repository hints are optional. */
      }
    }
    // This path copies all observed evidence, not an agent-selected summary.
    // A primary-answer naming mistake must not discard otherwise useful facts.
    // Explicit selected checkpoints retain their declaration/coverage guards.
    phase = 'checkpoint_schema';
    const payload = contextHookSchema.parse({
      event: 'stop',
      harness: host.harness,
      client_session_id: host.session,
      checkpoint_version: 4,
      checkpoint: {
        task_id: taskInfo.task.task_id,
        review_id: taskInfo.task.review_id,
        proposals: captured.proposals,
        capture_origin:
          exports.length || captured.proposals.some((p) => p.paths.length)
            ? ('native_workspace' as const)
            : ('native_answer' as const),
        source_hash: captured.source_hash,
        selection_hash: canonicalHash(captured.proposals),
      },
    });
    phase = 'selected_contract_coverage';
    try {
      const coverage = (await read(
        join(taskInfo.base, `${taskInfo.key}.${taskInfo.task.review_id}.coverage.json`),
      )) as ContractCoverage;
      if (!preservesProposalContracts(coverage, payload.checkpoint!))
        throw Error('Previously selected contract is still pending');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    phase = 'payload_screen';
    await assertSafeContextHook(payload);
    // Existing outbox fsyncs before HTTP and verifies every returned record/version/hash.
    if (confirmed && !(await localWorkspace())) return {};
    phase = 'delivery';
    const result = await deliverCheckpoint(
      payload,
      host.harness,
      new URL(connection.url),
      connection.token,
      new URL(connection.url).pathname === '/mcp',
      { ...options, quietBacklog: true },
      deadline,
    );
    if ('systemMessage' in result) {
      try {
        await deliverCheckpoint(
          contextHookSchema.parse({
            event: 'stop',
            harness: host.harness,
            client_session_id: host.session,
            checkpoint_version: 4,
            checkpoint_invalid: true,
            stop_hook_active: true,
          }),
          host.harness,
          new URL(connection.url),
          connection.token,
          new URL(connection.url).pathname === '/mcp',
          options,
          deadline,
        );
      } catch {
        /* queue remains durable */
      }
    }
    return result;
  } catch (error) {
    if (phase === 'task_binding' && (error as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
    const code =
      error &&
      typeof error === 'object' &&
      'code' in error &&
      [
        'SENSITIVE_CONTENT_DETECTED',
        'SENSITIVE_SCAN_UNAVAILABLE',
        'UNTRUSTED_INSTRUCTIONS_DETECTED',
      ].includes(String(error.code))
        ? String(error.code)
        : 'CAPTURE_UNCONFIRMED';
    // A safe over-budget answer is held locally, never truncated or partially uploaded.
    // Rejected/unscreened source is represented only by a hash, never persisted here.
    try {
      if (taskInfo) {
        const heldPath = join(
          taskInfo.base,
          `${taskInfo.key}.${taskInfo.task.review_id}.capture-held.json`,
        );
        const sourceHash = canonicalHash({ answer });
        const prior = await read(heldPath).catch(() => undefined);
        if (
          prior?.source_hash === sourceHash &&
          prior.failure_phase === phase &&
          prior.failure_code === code
        )
          return {};
        let safe = false;
        try {
          if (!provenanceHeld) {
            await assertSafe({ content: evidence });
            safe = true;
          }
        } catch {
          /* no candidate content on disk */
        }
        await write(heldPath, {
          task_id: taskInfo.task.task_id,
          source_hash: sourceHash,
          status: 'unconfirmed',
          capture_profile: 'automatic-2026-11-16.1',
          failure_phase: phase,
          failure_code: code,
          ...(safe
            ? { safe_observation: evidence }
            : await (async () => {
                try {
                  if (provenanceHeld) return {};
                  await assertSafe({ content: answer });
                  return { safe_observation: answer };
                } catch {
                  return {};
                }
              })()),
        });
      }
      await deliverCheckpoint(
        contextHookSchema.parse({
          event: 'stop',
          harness: host.harness,
          client_session_id: host.session,
          checkpoint_version: 4,
          checkpoint_invalid: true,
          stop_hook_active: true,
        }),
        host.harness,
        new URL(connection.url),
        connection.token,
        new URL(connection.url).pathname === '/mcp',
        options,
        deadline,
      );
    } catch {
      /* retain original failure, never report a successful save */
    }
    if (phase === 'provenance' && host.harness === 'claude') {
      if (!(await firstPersistentCaptureHoldNotice(host))) return {};
      return {
        systemMessage:
          'Relory withheld automatic memory because this turn may include unverified sources. To resume automatic saves, use a fresh project chat and read local files with Read or rg.',
      };
    }
    const details: Record<string, string> = {
      observation_limits: 'the observation exceeded capture limits or used an unsupported format',
      checkpoint_schema: 'the memory payload failed validation',
      selected_contract_coverage: 'a previously selected contract is still pending',
      provenance: 'source publication requires verified provenance',
    };
    const detail = details[phase];
    return {
      systemMessage: detail
        ? `Relory did not save this observation because ${detail}.`
        : 'Relory could not confirm this observation capture.',
    };
  }
}
