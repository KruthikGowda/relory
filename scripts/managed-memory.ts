import { managedSessionId } from './managed-session.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, rename, readdir, unlink, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertPrivateDirectory, readPrivateFile } from '../packages/security/src/private-file.js';
import { assertSafe, normalizePaths } from '../packages/security/src/index.js';
import { managedWorkspace } from './workspace-remote.js';
import { optionalRepositoryPaths } from './repository-markers.js';
import { workspaceChoice, workspaceConsent } from './workspace-consent.js';
import {
  workspaceBaseline,
  workspaceDeclarationEvidence,
  type WorkspaceBaseline,
} from './workspace-files.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Call = (name: string, args: Record<string, unknown>) => Promise<unknown>;
type Hook = { cwd?: unknown; session_id?: unknown };
type Proposal = {
  idempotency_key: string;
  kind: 'api_contract' | 'component_contract' | 'decision' | 'observation';
  title: string;
  content: string;
  reusable: false;
  paths: string[];
};

const object = (x: unknown): x is Record<string, unknown> =>
  !!x && typeof x === 'object' && !Array.isArray(x);
function resultBody(value: unknown): Record<string, unknown> | undefined {
  if (
    !object(value) ||
    !object(value.result) ||
    value.result.isError ||
    !Array.isArray(value.result.content)
  )
    return;
  const first = value.result.content[0];
  if (!object(first) || typeof first.text !== 'string' || first.text.length > 32000) return;
  try {
    const body: unknown = JSON.parse(first.text);
    return object(body) ? body : undefined;
  } catch {
    return;
  }
}

const retryableRegistrationCodes = new Set([
  'SERVICE_UNAVAILABLE',
  'NETWORK_ERROR',
  'TIMEOUT',
  'RATE_LIMITED',
  'PENDING',
]);
const wait = (milliseconds: number) =>
  new Promise<void>((resolve) => {
    // Keep this timer referenced: a detached worker must remain alive long
    // enough to complete its bounded registration retry window.
    setTimeout(resolve, milliseconds);
  });

/** Registration is idempotent, so a detached worker can absorb a brief
 * gateway/database restart without waiting for a later host prompt. Explicit
 * authorization failures still fail closed and are never replayed. */
async function registerWorkspace(call: Call, repository: string) {
  for (const delay of [0, 75, 250]) {
    if (delay) await wait(delay);
    let response: unknown;
    try {
      response = await call('ensure_workspace', { repository, confirmed: true });
    } catch {
      // A transport exception is the only unstructured transient response.
      continue;
    }
    // Do not turn an application denial or generic JSON-RPC error into a
    // retry loop. In particular, MCP `isError` results may still contain a
    // SERVICE_UNAVAILABLE-looking body supplied by the application.
    if (
      object(response) &&
      (object(response.error) || (object(response.result) && response.result.isError))
    )
      return undefined;
    const body = resultBody(response);
    if (body?.status === 'ok') return body;
    if (body?.status === 'pending') continue;
    if (body?.status !== 'error' || typeof body.code !== 'string') return undefined;
    if (!retryableRegistrationCodes.has(body.code)) return body;
  }
  return undefined;
}

async function directory(base: string) {
  await mkdir(base, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(base);
  if ((await lstat(base)).uid !== process.getuid?.()) throw Error('Invalid private directory');
}
async function save(path: string, value: unknown) {
  const temp = path + '.' + randomUUID() + '.tmp';
  const f = await open(temp, 'wx', 0o600);
  try {
    await f.writeFile(JSON.stringify(value));
    await f.sync();
  } finally {
    await f.close();
  }
  await rename(temp, path);
  const dir = await open(resolve(path, '..'), 'r');
  try {
    await dir.sync();
  } finally {
    await dir.close();
  }
}
async function read(path: string, max: number): Promise<unknown> {
  if ((await lstat(path)).uid !== process.getuid?.()) throw Error('Invalid private file');
  return JSON.parse((await readPrivateFile(path, max)).toString('utf8'));
}

/** Hook input is transient. Only a verified repository identifier and screened
 * declarations leave the host. No prompt, reply, transcript or local path is sent.
 */
export async function managedMemoryHook(
  mode: 'prompt' | 'stop',
  input: Hook,
  identity: string,
  call: Call,
  options: { directory?: string; consent?: typeof workspaceConsent } = {},
) {
  if (
    input.session_id !== undefined &&
    (typeof input.session_id !== 'string' || !managedSessionId.test(input.session_id))
  )
    return;
  const workspace = await managedWorkspace(input.cwd);
  if (
    !workspace ||
    !(await (options.consent ?? workspaceConsent)(workspace.repository, identity, {
      waitForDecision: true,
    }))
  )
    return;
  // The checkout may have changed while the developer considered the dialog.
  const current = await managedWorkspace(input.cwd);
  if (current?.repository !== workspace.repository || current.root !== workspace.root) return;
  const stillBound = async () => {
    const current = await managedWorkspace(input.cwd);
    return (
      current?.root === workspace.root &&
      current.repository === workspace.repository &&
      (options.consent
        ? await options.consent(workspace.repository, identity)
        : (await workspaceChoice(workspace.repository, identity)) === true)
    );
  };
  const register = () => registerWorkspace(call, workspace.repository);
  if (input.session_id === undefined) {
    // Some hosts supply the checkout but no session ID. Never share baselines
    // between sessions. Registration alone does not need a capture session.
    await register();
    return;
  }

  const base = options.directory ?? join(homedir(), '.relory', 'managed-memory');
  await directory(base);
  const scope = hash({ identity, repository: workspace.repository });
  const folder = join(base, scope);
  await directory(folder);
  const statePath = join(
    folder,
    hash({ session: input.session_id, root: workspace.root }) + '.baseline',
  );
  if (mode === 'prompt') {
    // A failed new baseline must not revive a previous turn's file changes.
    await unlink(statePath).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
    const baseline = await workspaceBaseline(workspace.root, true);
    if (baseline && !baseline.failed) await save(statePath, baseline);
  } else {
    const raw = await read(statePath, 256000).catch(() => undefined);
    if (
      object(raw) &&
      typeof raw.root_hash === 'string' &&
      typeof raw.revision === 'string' &&
      object(raw.modified)
    ) {
      const declarations = await workspaceDeclarationEvidence(
        workspace.root,
        raw as WorkspaceBaseline,
      );
      if (!(await stillBound())) return;
      const queued = (await readdir(folder)).filter((name) => name.endsWith('.proposal')).length;
      for (const evidence of declarations.slice(0, Math.max(0, 64 - queued))) {
        try {
          const path = evidence.path;
          const cue = evidence.marker
            ? { kind: 'observation' as const, title: 'Workspace change' }
            : path.endsWith('.tsx')
              ? { kind: 'component_contract' as const, title: 'Workspace component contract' }
              : { kind: 'api_contract' as const, title: 'Workspace API contract' };
          const title = evidence.symbol ? cue.title + ': ' + evidence.symbol : cue.title;
          const proposal: Proposal = {
            idempotency_key:
              'managed_' +
              hash({ repository: workspace.repository, path, content: evidence.content }),
            kind: cue.kind,
            title: title.slice(0, 160),
            content: evidence.content,
            reusable: false,
            paths: [path],
          };
          await assertSafe(proposal);
          const queuePath = join(folder, hash(proposal) + '.proposal');
          // A stable filename and request key make repeated capture safe.
          await save(queuePath, proposal);
        } catch {
          /* Unsafe observations are never queued. */
        }
      }
      await unlink(statePath).catch(() => undefined);
    }
  }
  // Retain queued facts until the server confirms the consented project.
  const registration = await register();
  if (
    registration?.status !== 'ok' ||
    !object(registration.project) ||
    typeof registration.project.id !== 'string' ||
    !uuid.test(registration.project.id)
  )
    return;
  const project = registration.project.id;
  const names = (await readdir(folder))
    .filter((name) => /^[0-9a-f]{64}\.proposal$/.test(name))
    .sort()
    .slice(0, 8);
  for (const name of names) {
    const value = await read(join(folder, name), 18000).catch(() => undefined);
    if (
      !object(value) ||
      hash(value) + '.proposal' !== name ||
      !['api_contract', 'component_contract', 'decision', 'observation'].includes(
        String(value.kind),
      ) ||
      value.reusable !== false ||
      typeof value.content !== 'string' ||
      Buffer.byteLength(value.content) > 4000 ||
      (value.paths !== undefined && !Array.isArray(value.paths))
    )
      continue;
    let queuedPaths: string[];
    try {
      queuedPaths = value.paths === undefined ? [] : normalizePaths(value.paths as string[]);
    } catch {
      continue;
    }
    if (
      queuedPaths.length > 1 ||
      (value.paths !== undefined && JSON.stringify(queuedPaths) !== JSON.stringify(value.paths))
    )
      continue;
    const path = queuedPaths[0];
    const legacy = path === undefined;
    if (
      !legacy &&
      value.idempotency_key !==
        'managed_' + hash({ repository: workspace.repository, path, content: value.content })
    )
      continue;
    if (
      legacy &&
      value.idempotency_key !==
        'managed_' + hash({ repository: workspace.repository, content: value.content })
    )
      continue;
    try {
      await assertSafe(value);
      if (!(await stillBound())) return;
      const receipt = resultBody(await call('propose_context', { ...value, project }));
      if (
        receipt?.status === 'ok' &&
        typeof receipt.id === 'string' &&
        uuid.test(receipt.id) &&
        typeof receipt.version === 'number' &&
        receipt.version > 0
      )
        await unlink(join(folder, name)).catch(() => undefined);
      else break;
    } catch {
      break;
    }
  }
}

// Bind only a successful server registration to the locally consented origin.
// Never use a project selected by the agent as proof of a checkout binding.
async function markerFolder(repository: string, identity: string) {
  const base = join(homedir(), '.relory', 'managed-memory');
  await directory(base);
  const folder = join(base, hash({ identity, repository }));
  await directory(folder);
  return folder;
}
export async function rememberProject(repository: string, identity: string, response: unknown) {
  const result = resultBody(response);
  if (
    result?.status !== 'ok' ||
    !object(result.project) ||
    typeof result.project.id !== 'string' ||
    !uuid.test(result.project.id)
  )
    return;
  if (!(await workspaceChoice(repository, identity))) return;
  const folder = await markerFolder(repository, identity);
  await save(join(folder, 'project.json'), { project: result.project.id });
}

export async function withRepositoryPaths(
  cwd: string,
  identity: string,
  args: Record<string, unknown>,
) {
  if (
    args.kind === 'handoff' ||
    args.restricted ||
    args.reusable ||
    args.record_id ||
    args.declared_reference ||
    typeof args.content !== 'string' ||
    typeof args.idempotency_key !== 'string' ||
    typeof args.project !== 'string' ||
    (args.paths !== undefined &&
      (!Array.isArray(args.paths) || !args.paths.every((p) => typeof p === 'string')))
  )
    return args;
  const workspace = await managedWorkspace(cwd);
  if (!workspace || !(await workspaceChoice(workspace.repository, identity))) return args;
  const folder = await markerFolder(workspace.repository, identity);
  const project = await read(join(folder, 'project.json'), 1024);
  if (!object(project) || project.project !== args.project) return args;
  // Bind replay evidence to the original request, without storing any memory text.
  const key = hash([args.project, args.idempotency_key, args.title, args.content, args.paths]);
  const pinned = join(folder, key + '.markers');
  const cached = await read(pinned, 8192).catch(() => undefined);
  let paths: string[];
  if (
    object(cached) &&
    cached.key === key &&
    Array.isArray(cached.paths) &&
    cached.paths.every((p) => typeof p === 'string')
  )
    paths = normalizePaths(cached.paths);
  else {
    const original = (args.paths ?? []) as string[];
    const [hints] = await optionalRepositoryPaths(workspace, [
      String(args.title ?? '') + '\n' + args.content,
    ]);
    paths = normalizePaths([
      ...original,
      ...(hints ?? [])
        .filter((p) => !original.includes(p))
        .slice(0, Math.max(0, 20 - original.length)),
    ]);
    if (paths.length > 20) return args;
    await assertSafe({ paths });
    await save(pinned, { key, paths });
  }
  if (!paths.length) return args;
  const result = { ...args, paths };
  await assertSafe(result);
  return result;
}
