import { lstat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contextHookSchema } from '../packages/domain/src/index.js';
import { readPrivateFile } from '../packages/security/src/private-file.js';
import { finalCheckpointCapsule } from './checkpoint-capsule.js';
import {
  commitDurableCheckpoint,
  checkpointReceiptMatches,
  CheckpointTransportError,
  hasPendingCheckpoint,
} from './checkpoint-outbox.js';
import { canonicalHash, assertSafeContextHook } from '../packages/security/src/index.js';

export const noNewMemoryMarker = 'Relory: no new context to save.';
const unavailable = {
  systemMessage:
    'Relory checkpoint unavailable; memory review/save is unconfirmed. Retry when the service is available.',
};

/** Inspect the final reply locally. Only this constant acknowledgement can leave the host. */
export function checkpointPayload(raw: string, harness: 'claude' | 'codex' | 'pi') {
  if (Buffer.byteLength(raw) > 1024 * 1024) throw Error('Invalid hook input');
  const input = JSON.parse(raw) as Record<string, unknown>;
  if (!input || typeof input !== 'object' || input.hook_event_name !== 'Stop')
    throw Error('Invalid hook event');
  const message =
    typeof input.last_assistant_message === 'string' ? input.last_assistant_message : '';
  if (Buffer.byteLength(message) > 128 * 1024) throw Error('Reply exceeds local bound');
  const checkpoint = finalCheckpointCapsule(message);
  if (checkpoint)
    return contextHookSchema.parse({
      event: 'stop',
      harness,
      client_session_id: input.session_id,
      stop_hook_active: input.stop_hook_active ?? false,
      checkpoint,
    });
  let fence: { char: string; length: number } | undefined;
  for (const line of message.split('\n')) {
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    const mark = match?.[1];
    if (mark) {
      if (!fence) fence = { char: mark[0]!, length: mark.length };
      else if (fence.char === mark[0] && mark.length >= fence.length && !match?.[2]?.trim())
        fence = undefined;
    }
  }
  const finalLine = message.trimEnd().split('\n').at(-1) ?? '';
  // A plain suffix on the answer's final line has the same task-bound meaning
  // as a standalone line. Quoted/code examples and trailing work still fail.
  const suffix = /(?:^|[ \t])Relory: no new context to save\. \[review:([0-9a-f]{12})\]$/.exec(
    finalLine,
  );
  const prefix = suffix ? finalLine.slice(0, suffix.index) : '';
  let inline = 0;
  for (const mark of prefix.matchAll(/`+/g)) {
    if (!inline) inline = mark[0].length;
    else if (inline === mark[0].length) inline = 0;
  }
  const quotedLine =
    /^(?: {4}|\t)/.test(finalLine) || /^\s*(?:(?:[-+*]|\d+[.)])\s+)*>/.test(finalLine);
  const acknowledged = !fence && !quotedLine && !inline && suffix;
  return contextHookSchema.parse({
    event: 'stop',
    harness,
    client_session_id: input.session_id,
    stop_hook_active: input.stop_hook_active ?? false,
    ...(acknowledged ? { review_ack: 'nothing_new', review_id: acknowledged[1] } : {}),
  });
}

function guardedCheckpointPayload(raw: string, harness: 'claude' | 'codex' | 'pi') {
  try {
    return contextHookSchema.parse({ ...checkpointPayload(raw, harness), checkpoint_version: 3 });
  } catch {
    if (Buffer.byteLength(raw) > 1024 * 1024) throw Error('Invalid hook input');
    const input = JSON.parse(raw) as Record<string, unknown>;
    if (input.hook_event_name !== 'Stop') throw Error('Invalid event');
    // Let the existing server's persisted one-correction rule handle malformed
    // capsules. Never send their raw text or silently treat them as reviewed.
    return contextHookSchema.parse({
      event: 'stop',
      harness,
      client_session_id: input.session_id,
      stop_hook_active: input.stop_hook_active ?? false,
      checkpoint_invalid: true,
      checkpoint_version: 3,
    });
  }
}

export async function sendCheckpoint(
  raw: string,
  harness: 'claude' | 'codex' | 'pi',
  credentialPath: string,
  options: { outboxDirectory?: string } = {},
) {
  try {
    const payload = guardedCheckpointPayload(raw, harness);
    if (!payload.checkpoint) await assertSafeContextHook(payload);
    const owner = process.getuid?.();
    const [file, folder] = await Promise.all([
      lstat(credentialPath),
      lstat(dirname(resolve(credentialPath))),
    ]);
    if (owner !== undefined && (file.uid !== owner || folder.uid !== owner))
      throw Error('Invalid owner');
    const credential = JSON.parse((await readPrivateFile(credentialPath, 8192)).toString('utf8'));
    const endpoint = new URL(credential.mcp_url);
    const organization =
      credential.credential_type === 'organization' && endpoint.pathname === '/mcp';
    if (
      !/^ctx_[A-Za-z0-9_-]{43}$/.test(credential.token) ||
      !Number.isFinite(Date.parse(credential.expires_at)) ||
      (!payload.checkpoint && Date.parse(credential.expires_at) <= Date.now()) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      (!organization &&
        (endpoint.pathname !== `/mcp/projects/${credential.project_id}` ||
          !/^\/mcp\/projects\/[0-9a-f-]{36}$/i.test(endpoint.pathname))) ||
      (endpoint.protocol !== 'https:' &&
        !(
          endpoint.protocol === 'http:' &&
          ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname)
        ))
    )
      throw Error('Invalid credential');
    return await deliverCheckpoint(
      payload,
      harness,
      endpoint,
      credential.token,
      organization,
      options,
    );
  } catch {
    return unavailable;
  }
}

/** Native plugin options stay in host secure storage; server auth enforces expiry. */
export async function sendOrganizationCheckpoint(
  raw: string,
  harness: 'claude' | 'codex' | 'pi',
  mcpUrl: string,
  token: string,
  options: { outboxDirectory?: string } = {},
) {
  try {
    const payload = guardedCheckpointPayload(raw, harness);
    if (!payload.checkpoint) await assertSafeContextHook(payload);
    const endpoint = new URL(mcpUrl);
    if (
      !/^ctx_[A-Za-z0-9_-]{43}$/.test(token) ||
      endpoint.pathname !== '/mcp' ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      !(
        endpoint.protocol === 'https:' ||
        (endpoint.protocol === 'http:' &&
          ['127.0.0.1', 'localhost', '[::1]'].includes(endpoint.hostname))
      )
    )
      throw Error('Invalid connection');
    return await deliverCheckpoint(payload, harness, endpoint, token, true, options);
  } catch {
    return unavailable;
  }
}
export async function deliverCheckpoint(
  payload: ReturnType<typeof checkpointPayload>,
  harness: 'claude' | 'codex' | 'pi',
  endpoint: URL,
  token: string,
  organization: boolean,
  options: { outboxDirectory?: string; quietBacklog?: boolean; currentOnly?: boolean },
  deadline = performance.now() + (organization && endpoint.protocol === 'https:' ? 1300 : 800),
) {
  const signal = () => AbortSignal.timeout(Math.max(1, Math.ceil(deadline - performance.now())));
  if (!payload.checkpoint) {
    const confirmed = await postCheckpoint(
      payload,
      harness,
      new URL(endpoint),
      token,
      organization,
      signal(),
    );
    if (
      payload.review_ack === 'nothing_new' &&
      confirmed.completed === true &&
      typeof confirmed.task_id === 'string'
    ) {
      try {
        if (
          await hasPendingCheckpoint(
            canonicalHash({ endpoint: endpoint.href, credential: token }),
            options.outboxDirectory,
          )
        ) {
          return await deliverCheckpoint(
            contextHookSchema.parse({
              event: 'stop',
              harness,
              client_session_id: payload.client_session_id,
              checkpoint: {
                task_id: confirmed.task_id,
                review_id: payload.review_id,
                proposals: [],
              },
            }),
            harness,
            endpoint,
            token,
            organization,
            options,
            deadline,
          );
        }
      } catch {
        return {
          systemMessage:
            payload.checkpoint_version === 4
              ? 'Earlier local memory saves could not be checked; check Relory activity.'
              : 'Relory confirmed this review; local pending queue could not be checked.',
        };
      }
    }
    return hookOutput(confirmed);
  }
  let result;
  try {
    result = await commitDurableCheckpoint({
      payload,
      identity: canonicalHash({ endpoint: endpoint.href, credential: token }),
      ...(options.outboxDirectory ? { directory: options.outboxDirectory } : {}),
      timeoutMs: Math.max(1, deadline - performance.now()),
      ...(options.currentOnly ? { currentOnly: true } : {}),
      post: (item, signal) =>
        postCheckpoint(item, item.harness, new URL(endpoint), token, organization, signal),
    });
  } catch {
    if (payload.checkpoint.proposals.length === 0) {
      const confirmed = await postCheckpoint(
        payload,
        harness,
        new URL(endpoint),
        token,
        organization,
        signal(),
      );
      if (!checkpointReceiptMatches(payload, confirmed)) throw Error('Unconfirmed review');
      return {
        systemMessage:
          payload.checkpoint_version === 4
            ? 'Earlier local memory saves could not be checked; check Relory activity.'
            : 'Relory confirmed this review; local pending queue could not be checked.',
      };
    }
    const { checkpoint: _checkpoint, ...metadata } = payload;
    void _checkpoint;
    return hookOutput(
      await postCheckpoint(
        contextHookSchema.parse({
          ...metadata,
          checkpoint_invalid: true,
          checkpoint_version: payload.checkpoint_version ?? 3,
        }),
        harness,
        new URL(endpoint),
        token,
        organization,
        signal(),
      ),
    );
  }
  const currentReceipt = result.receipts.find(
    (x) => x.checkpoint_hash === canonicalHash(payload.checkpoint),
  );
  if (currentReceipt?.applies_to_current_task === false)
    return hookOutput(
      await postCheckpoint(
        contextHookSchema.parse({
          event: 'stop',
          harness,
          client_session_id: payload.client_session_id,
          checkpoint_invalid: true,
          checkpoint_version: payload.checkpoint_version ?? 3,
        }),
        harness,
        new URL(endpoint),
        token,
        organization,
        signal(),
      ),
    );
  const currentConfirmed = result.receipts.some(
    (x) => x.checkpoint_hash === canonicalHash(payload.checkpoint),
  );
  if (currentConfirmed && (result.pending || result.held))
    return options.quietBacklog
      ? {}
      : {
          systemMessage:
            payload.checkpoint_version === 4
              ? 'Some earlier memory saves remain pending or held locally; check Relory activity.'
              : `Relory confirmed this checkpoint; ${result.pendingCount} older checkpoints remain pending and ${result.heldCount} held locally.`,
        };
  if (result.held)
    return {
      systemMessage:
        'Relory selected checkpoint is held locally after server rejection; no successful save is implied. Review and retry explicitly.',
    };
  if (result.pending || !result.receipts.length)
    return {
      systemMessage:
        'Relory selected checkpoint is durably pending on this device; server save is unconfirmed. A later checkpoint retries it.',
    };
  return payload.checkpoint_version === 4
    ? {}
    : payload.checkpoint.proposals.length
      ? {
          systemMessage: `Relory confirmed ${payload.checkpoint.proposals.length} selected context records.`,
        }
      : {};
}
async function postCheckpoint(
  payload: ReturnType<typeof checkpointPayload>,
  harness: 'claude' | 'codex' | 'pi',
  endpoint: URL,
  token: string,
  organization: boolean,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  endpoint.pathname = organization
    ? '/v1/context_hook'
    : `${endpoint.pathname.replace('/mcp/projects/', '/v1/projects/')}/context_hook`;
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal:
      signal ?? AbortSignal.timeout(organization && endpoint.protocol === 'https:' ? 1500 : 800),
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      ...(organization ? { 'x-relory-harness': harness } : {}),
    },
    body: JSON.stringify(payload),
  });
  if (!response.ok || !response.body) throw new CheckpointTransportError(response.status);
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 8192) {
      await response.body.cancel().catch(() => {});
      throw Error('Oversized checkpoint reply');
    }
    chunks.push(chunk);
  }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
  if (result.status !== 'ok') throw Error('Checkpoint rejected');
  return result;
}
function hookOutput(result: Record<string, unknown>) {
  const output: Record<string, unknown> = {};
  if (result.decision !== undefined) {
    if (
      result.decision !== 'block' ||
      typeof result.reason !== 'string' ||
      result.reason.length > 1600
    )
      throw Error('Invalid checkpoint reply');
    output.decision = 'block';
    output.reason = result.reason;
  }
  if (result.systemMessage !== undefined) {
    if (typeof result.systemMessage !== 'string' || result.systemMessage.length > 1600)
      throw Error('Invalid checkpoint reply');
    output.systemMessage = result.systemMessage;
  }
  return output;
}

if (
  process.argv[1] &&
  /memory-checkpoint\.(?:ts|mjs)$/.test(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  let bytes = 0;
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of process.stdin) {
      const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += value.length;
      if (bytes > 1024 * 1024) throw Error('Oversized input');
      chunks.push(value);
    }
    const harness = process.argv[2];
    if ((harness !== 'claude' && harness !== 'codex' && harness !== 'pi') || !process.argv[3])
      throw Error('Invalid config');
    process.stdout.write(
      JSON.stringify(
        await sendCheckpoint(Buffer.concat(chunks).toString('utf8'), harness, process.argv[3]),
      ),
    );
  } catch {
    process.stdout.write(JSON.stringify(unavailable));
  }
}
