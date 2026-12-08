import { mkdir, open, rename, readdir, lstat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  initializeCaptureProvenance,
  rememberSourceBaseline,
  captureProvenanceHeld,
  foreignSourceText,
} from './capture-provenance.js';
import { workspaceBaseline, workspaceExportEvidence } from './workspace-capture.js';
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
import { enqueueDurableCheckpoint } from './checkpoint-outbox.js';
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
export async function rememberNativeTask(
  connection: NativeConnection,
  host: NativeIdentity,
  taskId: unknown,
  directory?: string,
  prompt = '',
  automaticCapture = false,
  requiresProvenance = false,
  contextRefs: unknown = [],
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
  let exists = false;
  try {
    await lstat(path);
    exists = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (!exists && (await readdir(base)).filter((n) => n.endsWith('.task.json')).length >= 2048)
    throw Error('Private task capacity reached');
  await write(
    path,
    cachedTaskSchema.parse({
      task_id: taskId,
      review_id: canonicalHash({ task: taskId }).slice(0, 12),
      created_at: Date.now(),
      required_symbols,
      automatic_capture: automaticCapture,
      context_refs: contextRefs,
      ...(await (async () => {
        const baseline = automaticCapture ? await workspaceBaseline(host.cwd) : undefined;
        if (automaticCapture) await rememberSourceBaseline(host, baseline);
        return baseline ? { workspace: baseline } : {};
      })()),
    }),
  );
}
async function currentTask(connection: NativeConnection, host: NativeIdentity, directory?: string) {
  const key = identity(connection, host),
    base = await root(directory),
    task = cachedTaskSchema.parse(await read(join(base, `${key}.task.json`)));
  if (Date.now() - task.created_at > 86400000 || task.created_at > Date.now() + 1000)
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
  url.pathname = organization
    ? '/v1/context_hook'
    : url.pathname.replace('/mcp/projects/', '/v1/projects/') + '/context_hook';
  const result = await boundedResponse(
    await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
      headers: {
        authorization: `Bearer ${connection.token}`,
        'content-type': 'application/json',
        'x-relory-harness': host.harness,
        ...(organization && hasWorkspace && automaticCapture
          ? { 'x-relory-ticket-brief': '1' }
          : {}),
      },
      body: JSON.stringify({
        ...input,
        ...(organization && hasWorkspace ? { workspace: host.cwd } : {}),
      }),
    }),
  );
  if (result.status !== 'ok') throw Error('Context rejected');
  const notice =
    typeof result.systemMessage === 'string' && Buffer.byteLength(result.systemMessage) <= 512
      ? { systemMessage: result.systemMessage }
      : {};
  if (!hasWorkspace) return notice;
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
export function automaticAnswerObservations(answer: string) {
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
  const proposals = privateCheckpointSchema.parse({
    review_id: '000000000000',
    proposals: chunks.map((content) => ({
      kind: 'observation',
      title: 'Native task observation',
      content,
      reusable: false,
      paths: [],
    })),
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
    phase = 'workspace_capture';
    const exports = await workspaceExportEvidence(host.cwd, taskInfo.task.workspace);
    evidence = [answer, ...exports].join('\n\n');
    phase = 'evidence_screen';
    await assertSafe({ content: evidence });
    phase = 'capsule';
    captured = automaticAnswerObservations(evidence);
    // This path copies all observed evidence, not an agent-selected summary.
    // A primary-answer naming mistake must not discard otherwise useful facts.
    // Explicit selected checkpoints retain their declaration/coverage guards.
    const payload = contextHookSchema.parse({
      event: 'stop',
      harness: host.harness,
      client_session_id: host.session,
      checkpoint_version: 4,
      checkpoint: {
        task_id: taskInfo.task.task_id,
        review_id: taskInfo.task.review_id,
        proposals: captured.proposals,
        capture_origin: exports.length ? 'native_workspace' : 'native_answer',
        source_hash: captured.source_hash,
        selection_hash: canonicalHash(captured.proposals),
      },
    });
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
        let safe = false;
        try {
          if (!provenanceHeld) {
            await assertSafe({ content: evidence });
            safe = true;
          }
        } catch {
          /* no candidate content on disk */
        }
        await write(
          join(taskInfo.base, `${taskInfo.key}.${taskInfo.task.review_id}.capture-held.json`),
          {
            task_id: taskInfo.task.task_id,
            source_hash: canonicalHash({ answer }),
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
          },
        );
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
    return {
      systemMessage:
        'Relory could not confirm this observation capture. Safe oversized evidence is held locally; rejected content was not uploaded. The answer was left unchanged.',
    };
  }
}
