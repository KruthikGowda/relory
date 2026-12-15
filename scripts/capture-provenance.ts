import { createHash, randomUUID } from 'node:crypto';
import { mkdir, lstat, open, readFile, readdir, rename, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep, dirname, basename } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  sourceReadPlan,
  executeSourceRead,
  sourceReadFeatures,
  type ReadPlan,
} from './verified-source-read.js';
import type { WorkspaceBaseline } from './workspace-capture.js';
export type CaptureHost = { harness: 'claude' | 'codex' | 'pi'; session: string; cwd: string };
const run = promisify(execFile);
async function syncParent(path: string) {
  const directory = await open(dirname(path), 'r');
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
async function localPath(cwd: string, path: string, allowMissing = false, policyRead = false) {
  const full = resolve(cwd, path);
  if (
    !full.startsWith(cwd + sep) ||
    (await realpath(cwd)) !== cwd ||
    (!(policyRead && full.slice(cwd.length + 1) === '.agent/coding-principles.md') &&
      full
        .slice(cwd.length + 1)
        .split(sep)
        .some((p) => p.startsWith('.')))
  )
    return false;
  let current = cwd;
  for (const part of full.slice(cwd.length + 1).split(sep)) {
    current = resolve(current, part);
    try {
      const s = await lstat(current);
      if (s.isSymbolicLink() || s.uid !== process.getuid?.() || (s.isFile() && s.nlink !== 1))
        return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT' && allowMissing) return true;
      return false;
    }
  }
  return true;
}
async function location(
  host: CaptureHost,
  create = true,
  privateBase = join(homedir(), '.relory'),
) {
  if (
    !/^[A-Za-z0-9_-]{8,128}$/.test(host.session) ||
    !['claude', 'codex', 'pi'].includes(host.harness) ||
    resolve(host.cwd) !== host.cwd
  )
    throw Error('Invalid capture identity');
  const base = privateBase;
  if (create) await mkdir(base, { recursive: true, mode: 0o700 });
  const folder = join(base, 'capture-provenance');
  if (create) await mkdir(folder, { recursive: true, mode: 0o700 });
  for (const path of [base, folder]) {
    const s = await lstat(path);
    if (s.isSymbolicLink() || !s.isDirectory() || s.uid !== process.getuid?.() || s.mode & 0o077)
      throw Error('Unsafe provenance store');
  }
  return join(
    folder,
    createHash('sha256')
      .update(JSON.stringify([host.harness, host.session, host.cwd]))
      .digest('hex') + '.json',
  );
}
async function state(path: string) {
  const s = await lstat(path);
  if (
    s.isSymbolicLink() ||
    !s.isFile() ||
    s.uid !== process.getuid?.() ||
    s.mode & 0o077 ||
    s.size > 1024
  )
    throw Error('Unsafe provenance marker');
  const v = JSON.parse(await readFile(path, 'utf8'));
  if (v.version !== 1 || typeof v.held !== 'boolean') throw Error('Invalid provenance marker');
  return v as { version: 1; held: boolean };
}
export async function initializeCaptureProvenance(host: CaptureHost, held = false) {
  const path = await location(host);
  let prior;
  try {
    prior = await state(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (!prior) {
    try {
      const h = await open(path, 'wx', 0o600);
      try {
        await h.writeFile(JSON.stringify({ version: 1, held: false }));
        await h.sync();
      } finally {
        await h.close();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  if (held) {
    // Separate create-only marker: concurrent reads can never clear a hold.
    try {
      const h = await open(path + '.held', 'wx', 0o600);
      try {
        await h.sync();
      } finally {
        await h.close();
      }
      await syncParent(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}
export async function captureProvenanceHeld(host: CaptureHost, privateBase?: string) {
  try {
    const path = await location(host, true, privateBase);
    if ((await state(path)).held) return true;
    const files = await readdir(dirname(path));
    return files.some(
      (n) => n === basename(path) + '.held' || n.startsWith(basename(path) + '.read.'),
    );
  } catch {
    return true;
  }
}

export async function firstPersistentCaptureHoldNotice(host: CaptureHost) {
  try {
    const path = await location(host, false);
    const marker = await lstat(path + '.held');
    if (!marker.isFile() || marker.isSymbolicLink() || marker.uid !== process.getuid?.())
      return true;
    const file = await open(path + '.stop-notice', 'wx', 0o600);
    await file.close();
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'EEXIST';
  }
}

export async function prepareSourceRead(host: CaptureHost, input: Record<string, unknown>) {
  let syntax: string | undefined;
  const plan = sourceReadPlan(host.cwd, input, 0, (code) => {
    syntax ??= code;
  });
  if (!plan) {
    try {
      const file = await open((await location(host)) + '.diagnostic', 'wx', 0o600);
      try {
        await file.writeFile(
          JSON.stringify({
            reason: 'unverified_local_read',
            features: sourceReadFeatures(input),
            check: syntax ?? 'unsupported_grammar',
          }),
        );
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    return;
  }
  try {
    // Do not replace an ordinary native read that is outside this narrow proof.
    // The worker repeats the checks at execution to close the preflight race.
    await executeSourceRead(host.cwd, plan, await sourceBaseline(host), true);
  } catch (error) {
    // A missing eligible path produces no native source bytes. Keep the closed
    // executor so it can only return verified data or a fixed failure, including
    // if a file appears after this preflight. Other boundaries retain fallback.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      await initializeCaptureProvenance(host, true);
      const known = new Map([
        ['Read budget exceeded', 'read_budget'],
        ['Invalid read plan', 'invalid_plan'],
        ['Unverified source', 'source_boundary'],
        ['Untracked source', 'untracked_source'],
        ['Unverified repository', 'repository_boundary'],
        ['Source outside task baseline', 'baseline_changed'],
        ['Source changed', 'source_changed'],
      ]);
      try {
        const file = await open((await location(host)) + '.diagnostic', 'wx', 0o600);
        try {
          await file.writeFile(
            JSON.stringify({
              reason: 'unverified_local_read',
              features: sourceReadFeatures(input),
              check:
                known.get((error as Error).message) ??
                (
                  {
                    ETIMEDOUT: 'read_timeout',
                    ENOBUFS: 'read_buffer',
                    EACCES: 'read_permission',
                  } as Record<string, string>
                )[String((error as NodeJS.ErrnoException).code)] ??
                ([1, 2, 128].includes(Number((error as NodeJS.ErrnoException).code))
                  ? 'read_exit_' + Number((error as NodeJS.ErrnoException).code)
                  : 'read_unavailable'),
            }),
          );
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      return;
    }
  }
  const path = await location(host),
    nonce = randomUUID(),
    digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  // A permit attests a constrained executor, not arbitrary shell output. The
  // executor returns only verified workspace bytes or a fixed failure message.
  // It must not mutate the private cache from inside a read-only host sandbox.
  const pending = path + '.permit.' + nonce;
  const h = await open(pending, 'wx', 0o600);
  try {
    await h.writeFile(digest);
    await h.sync();
  } finally {
    await h.close();
  }
  return { host, plan, nonce };
}

export async function completeSourceRead(request: {
  host: CaptureHost;
  plan: ReadPlan;
  nonce: string;
}) {
  if (!/^[a-f0-9-]{36}$/.test(request.nonce)) throw Error('Invalid read identity');
  const path = (await location(request.host, false)) + '.permit.' + request.nonce;
  const s = await lstat(path);
  if (
    !s.isFile() ||
    s.isSymbolicLink() ||
    s.uid !== process.getuid?.() ||
    s.mode & 0o077 ||
    s.size !== 64 ||
    Date.now() - s.mtimeMs > 300000 ||
    s.mtimeMs > Date.now() + 1000
  )
    throw Error('Invalid read binding');
  if (
    (await readFile(path, 'utf8')) !==
    createHash('sha256').update(JSON.stringify(request.plan)).digest('hex')
  )
    throw Error('Invalid read binding');
  // No hold is cleared here. Unknown-source holds are independent and monotonic.
  const text = await executeSourceRead(
    request.host.cwd,
    request.plan,
    await sourceBaseline(request.host, false),
  );
  return text;
}

async function sourceBaseline(
  host: CaptureHost,
  create = true,
): Promise<WorkspaceBaseline | undefined> {
  try {
    const file = (await location(host, create)) + '.baseline';
    const info = await lstat(file);
    if (
      !info.isFile() ||
      info.isSymbolicLink() ||
      info.uid !== process.getuid?.() ||
      info.mode & 0o077 ||
      info.size > 32768
    )
      throw Error('Invalid source baseline');
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

/** Issued only after authenticated native task binding; contains no source bodies. */
export async function rememberSourceBaseline(
  host: CaptureHost,
  baseline: WorkspaceBaseline | undefined,
) {
  if (!baseline || baseline.failed) return;
  if (
    baseline.root_hash !==
    createHash('sha256')
      .update(JSON.stringify({ root: await realpath(host.cwd) }))
      .digest('hex')
  )
    throw Error('Invalid source root');
  const path = (await location(host)) + '.baseline',
    temporary = path + '.' + randomUUID();
  const h = await open(temporary, 'wx', 0o600);
  try {
    await h.writeFile(JSON.stringify(baseline));
    await h.sync();
  } finally {
    await h.close();
  }
  await rename(temporary, path);
}

export async function verifiedReadCommand(
  host: CaptureHost,
  input: Record<string, unknown>,
  helper: string,
) {
  const request = await prepareSourceRead(host, input);
  if (!request) return;
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  return [
    process.execPath,
    helper,
    '--verified-read',
    Buffer.from(JSON.stringify(request)).toString('base64url'),
  ]
    .map(quote)
    .join(' ');
}
export const foreignSourceText = (text: string) =>
  /slack(?:\.com|\b)|confluence|docs\.google\.com|atlassian\.net\/wiki|<oai-mem-citation>|cite|https?:\/\//i.test(
    text,
  );
/** Only tool type and project-relative routing are inspected; no bodies or paths are stored. */
export async function observeCaptureTool(host: CaptureHost, name: unknown, input: unknown) {
  if (typeof name !== 'string') {
    await initializeCaptureProvenance(host, true);
    return;
  }
  const obj = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const relory =
    /^(?:mcp__relory__|mcp__organization_context_pilot__|mcp__plugin_relory_relory__)/.test(name);
  if (relory) {
    if (
      obj.describe === true ||
      ['propose_context', 'manage_work', 'pre_edit_check', 'checkpoint'].includes(
        String(obj.operation),
      ) ||
      /__(?:propose_context|pre_edit_check|manage_work)$/.test(name)
    )
      return;
    await initializeCaptureProvenance(host, true);
    return;
  }
  if (['Edit', 'Write', 'edit', 'write', 'apply_patch'].includes(name)) {
    const path = obj.file_path ?? obj.path;
    if (typeof path === 'string') {
      const full = resolve(host.cwd, path);
      if (await localPath(host.cwd, full, true)) return;
    }
    if (name === 'apply_patch') {
      const patch =
        typeof input === 'string' ? input : String(obj.command ?? obj.input ?? obj.patch ?? '');
      const paths = [
        ...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm),
      ].map((m) => m[1]!);
      if (
        paths.length &&
        (await Promise.all(paths.map((p) => localPath(host.cwd, p, true)))).every(Boolean)
      )
        return;
    }
  }
  if (['Read', 'read', 'read_file'].includes(name)) {
    const path = obj.file_path ?? obj.path;
    if (typeof path === 'string') {
      const full = resolve(host.cwd, path),
        relative = full.slice(host.cwd.length + 1);
      if (
        (await localPath(host.cwd, full, false, true)) &&
        (!relative.split(/[\\/]/).some((p) => p.startsWith('.')) ||
          relative === '.agent/coding-principles.md') &&
        !/\.(?:key|pem|env)$/i.test(relative)
      ) {
        if (['AGENTS.md', 'CLAUDE.md', 'README.md'].includes(relative)) return;
        try {
          await run(
            'git',
            [
              '--no-optional-locks',
              '-c',
              'core.fsmonitor=false',
              'ls-files',
              '--error-unmatch',
              '--',
              relative,
            ],
            { cwd: host.cwd, timeout: 500, maxBuffer: 4096 },
          );
          return;
        } catch {
          /* not a verified project file */
        }
      }
    }
  }
  // External MCP, network/browser, delegation and unknown shell sources stay private.
  await initializeCaptureProvenance(host, true);
  if (['Bash', 'bash', 'exec_command'].includes(name)) {
    try {
      const file = await open((await location(host)) + '.diagnostic', 'wx', 0o600);
      try {
        await file.writeFile(
          JSON.stringify({
            reason: 'unverified_local_read',
            features: sourceReadFeatures(obj),
            check: 'unsupported_grammar',
          }),
        );
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
}
