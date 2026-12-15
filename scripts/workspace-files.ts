import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, lstat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, sep } from 'node:path';
import ts from 'typescript';
import { canonicalHash, normalizePaths } from '../packages/security/src/index.js';
const run = promisify(execFile);
export type WorkspaceBaseline = {
  root_hash: string;
  revision: string;
  modified: Record<string, string>;
  declaration_hashes?: Record<string, string[]>;
  failed?: boolean | undefined;
};
const sourcePath = (path: string) =>
  !path
    .split('/')
    .some((p) => p.startsWith('.') || ['node_modules', 'dist', 'build', 'coverage'].includes(p)) &&
  (/^[A-Za-z0-9_./@ -]+\.(?:ts|tsx)$/.test(path) || /^docs\/[A-Za-z0-9_./ -]+\.md$/.test(path));
export async function git(cwd: string, args: string[]) {
  return (
    await run(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd, timeout: 700, maxBuffer: 512 * 1024, encoding: 'utf8' },
    )
  ).stdout;
}
export async function files(cwd: string, revision = '') {
  const [dirty, untracked, committed] = await Promise.all([
    git(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', 'HEAD', '--']).catch(
      () => git(cwd, ['diff', '--no-ext-diff', '--name-only', '-z', '--']),
    ),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']),
    revision
      ? git(cwd, [
          'diff',
          '--no-ext-diff',
          '--no-textconv',
          '--name-only',
          '-z',
          revision,
          'HEAD',
          '--',
        ])
      : Promise.resolve(''),
  ]);
  const paths = [
    ...new Set([dirty, untracked, committed].join('\0').split('\0').filter(sourcePath)),
  ].sort();
  if (paths.length > 128) throw Error('Workspace capture capacity exceeded');
  return paths;
}
export async function source(cwd: string, path: string) {
  normalizePaths([path]);
  const target = resolve(cwd, path);
  if (!target.startsWith(resolve(cwd) + sep)) throw Error('Source outside workspace');
  let info;
  try {
    info = await lstat(target);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  if (info.isSymbolicLink() || !info.isFile() || info.size > 512 * 1024)
    throw Error('Unsafe workspace source');
  const canonical = await realpath(target),
    root = await realpath(cwd);
  if (!canonical.startsWith(root + sep)) throw Error('Source outside workspace');
  const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size > 512 * 1024) throw Error('Unsafe source size');
    const buffer = Buffer.alloc(before.size + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const r = await file.read(buffer, bytes, buffer.length - bytes, bytes);
      if (!r.bytesRead) break;
      bytes += r.bytesRead;
    }
    const after = await file.stat(),
      pathInfo = await lstat(target);
    if (
      bytes !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      pathInfo.isSymbolicLink() ||
      pathInfo.ino !== after.ino ||
      pathInfo.dev !== after.dev ||
      (await realpath(target)) !== canonical
    )
      throw Error('Source changed during capture');
    return buffer.subarray(0, bytes).toString('utf8');
  } finally {
    await file.close();
  }
}
/** Read-only baseline. Private hashes only; no source, transcript or reasoning is cached. */
function exportedDeclarations(text: string): string[] {
  const file = ts.createSourceFile(
    'workspace.ts',
    text,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  if ((file as ts.SourceFile & { parseDiagnostics: unknown[] }).parseDiagnostics.length) return [];
  return file.statements.flatMap((statement) => {
    if (
      !(ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) ||
      !ts.canHaveModifiers(statement) ||
      !ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    )
      return [];
    const content = statement.getText(file);
    return Buffer.byteLength(content) <= 4000 && !/\/\*|\/\//.test(content) ? [content] : [];
  });
}

export async function workspaceBaseline(
  cwd: string,
  declarationsOnly = false,
): Promise<WorkspaceBaseline | undefined> {
  try {
    const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
    if ((await realpath(root)) !== (await realpath(cwd))) return undefined;
    const revision = (await git(cwd, ['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim();
    if (revision && !/^[0-9a-f]{40,64}$/.test(revision)) throw Error('Invalid workspace revision');
    const modified: Record<string, string> = {};
    const declaration_hashes: Record<string, string[]> = {};
    for (const path of await files(cwd)) {
      if (declarationsOnly && !/\.tsx?$/.test(path)) continue;
      const text = await source(cwd, path);
      const key = canonicalHash({ path });
      modified[key] = canonicalHash({ text: text ?? null });
      if (declarationsOnly)
        declaration_hashes[key] = exportedDeclarations(text ?? '').map((d) => canonicalHash({ d }));
    }
    return {
      root_hash: canonicalHash({ root: await realpath(cwd) }),
      revision,
      modified,
      ...(declarationsOnly ? { declaration_hashes } : {}),
    };
  } catch {
    try {
      await lstat(resolve(cwd, '.git'));
      return {
        root_hash: canonicalHash({ root: await realpath(cwd) }),
        revision: '',
        modified: {},
        failed: true,
      };
    } catch {
      return undefined;
    }
  }
}
/** Bounded declaration observations for managed clients. No documents or bodies. */
export async function workspaceDeclarationEvidence(cwd: string, baseline: WorkspaceBaseline) {
  if (baseline.failed || canonicalHash({ root: await realpath(cwd) }) !== baseline.root_hash)
    throw Error('Workspace changed');
  const declarations: { content: string; path: string }[] = [];
  for (const path of await files(cwd, baseline.revision)) {
    if (!/\.tsx?$/.test(path)) continue;
    const text = await source(cwd, path);
    if (!text || baseline.modified[canonicalHash({ path })] === canonicalHash({ text })) continue;
    const key = canonicalHash({ path });
    let previous: string[];
    if (Object.hasOwn(baseline.modified, key)) {
      // A dirty file needs the exact prompt-time declaration fingerprints.
      if (!baseline.declaration_hashes?.[key]) continue;
      previous = baseline.declaration_hashes[key]!;
    } else if (baseline.revision) {
      const original = await git(cwd, [
        'show',
        '--no-ext-diff',
        '--no-textconv',
        baseline.revision + ':' + path,
      ]).catch(() => '');
      previous = exportedDeclarations(original).map((d) => canonicalHash({ d }));
    } else previous = [];
    const known = new Set(previous);
    for (const content of exportedDeclarations(text)) {
      if (known.has(canonicalHash({ d: content }))) continue;
      declarations.push({ content, path });
      if (declarations.length >= 8) return declarations;
    }
  }
  return declarations;
}
