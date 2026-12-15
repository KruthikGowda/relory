import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, lstat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { canonicalHash, normalizePaths } from '../packages/security/src/index.js';
const run = promisify(execFile);
export type WorkspaceBaseline = {
  root_hash: string;
  revision: string;
  modified: Record<string, string>;
  failed?: boolean | undefined;
};
const sourcePath = (path: string) =>
  !path
    .split('/')
    .some((p) => p.startsWith('.') || ['node_modules', 'dist', 'build', 'coverage'].includes(p)) &&
  (/^[A-Za-z0-9_./@ -]+\.(?:ts|tsx)$/.test(path) || /^docs\/[A-Za-z0-9_./ -]+\.md$/.test(path));
async function git(cwd: string, args: string[]) {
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
export async function linkedWorktreeProjectRoot(cwd: string): Promise<string | undefined> {
  try {
    const [top, gitDir, commonDir] = (
      await git(cwd, [
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--git-dir',
        '--git-common-dir',
      ])
    )
      .trimEnd()
      .split('\n');
    if (!top || !gitDir || !commonDir || gitDir === commonDir || basename(commonDir) !== '.git')
      return;
    const main = await realpath(dirname(commonDir));
    const linked = await realpath(top);
    const entries = (await git(cwd, ['worktree', 'list', '--porcelain', '-z'])).split('\0');
    if (entries[0] === `worktree ${main}` && entries.includes(`worktree ${linked}`)) return main;
  } catch {
    // An unavailable Git command must not affect prompt handling.
  }
}
async function files(cwd: string, revision = '') {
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
async function source(cwd: string, path: string) {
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
export async function workspaceBaseline(cwd: string): Promise<WorkspaceBaseline | undefined> {
  try {
    const root = (await git(cwd, ['rev-parse', '--show-toplevel'])).trim();
    if ((await realpath(root)) !== (await realpath(cwd))) return undefined;
    const revision = (await git(cwd, ['rev-parse', '--verify', 'HEAD']).catch(() => '')).trim();
    if (revision && !/^[0-9a-f]{40,64}$/.test(revision)) throw Error('Invalid workspace revision');
    const modified: Record<string, string> = {};
    for (const path of await files(cwd)) {
      const text = await source(cwd, path);
      modified[canonicalHash({ path })] = canonicalHash({ text: text ?? null });
    }
    return { root_hash: canonicalHash({ root: await realpath(cwd) }), revision, modified };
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
/** Observe public declarations/ADR changes, never upload patches or whole source files. */
export async function workspaceExportEvidence(
  cwd: string,
  baseline: WorkspaceBaseline | undefined,
) {
  if (!baseline) return [];
  if (baseline.failed) throw Error('Initial workspace snapshot unavailable');
  if (canonicalHash({ root: await realpath(cwd) }) !== baseline.root_hash)
    throw Error('Workspace changed');
  const evidence: string[] = [];
  const paths = await files(cwd, baseline.revision);
  for (const path of paths) {
    const text = await source(cwd, path),
      before = baseline.modified[canonicalHash({ path })];
    if (before === canonicalHash({ text: text ?? null })) continue;
    if (text === undefined) {
      evidence.push(`Workspace source removed (unverified observation): ${path}`);
      continue;
    }
    if (path.endsWith('.md')) {
      evidence.push(`Workspace decision document (unverified observation): ${path}\n\n${text}`);
      continue;
    }
    const ts = await import('typescript'),
      file = ts.createSourceFile(
        path,
        text,
        ts.ScriptTarget.Latest,
        true,
        path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
      );
    if ((file as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length)
      throw Error('Source syntax is incomplete');
    const snippets: string[] = [];
    for (const statement of file.statements) {
      const exported =
        ts.canHaveModifiers(statement) &&
        ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement)
      )
        snippets.push(statement.getFullText(file));
      else if (exported && ts.isFunctionDeclaration(statement)) {
        const compact = Buffer.byteLength(statement.getFullText(file)) <= 5000;
        const end = compact ? statement.end : (statement.body?.getStart(file) ?? statement.end);
        const signature = text.slice(statement.getFullStart(), end).trimEnd();
        snippets.push(
          signature +
            (statement.body && !compact
              ? '\n// Implementation remains in the repository; inferred return types are not resolved here.'
              : ''),
        );
      } else if (exported && ts.isVariableStatement(statement)) {
        for (const d of statement.declarationList.declarations)
          if (
            d.initializer &&
            (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
          ) {
            if (Buffer.byteLength(d.getFullText(file)) <= 5000)
              snippets.push(`export const ${d.getFullText(file).trim()};`);
            else
              snippets.push(
                `export const ${text.slice(d.getStart(file), d.initializer.body.getStart(file)).trim()}\n// Implementation remains in the repository; inferred return types are not resolved here.`,
              );
          } else if (d.type)
            snippets.push(`export declare const ${d.name.getText(file)}: ${d.type.getText(file)};`);
      }
    }
    if (snippets.length)
      evidence.push(
        `Workspace public declaration observation (unverified): ${path}\n\n\`\`\`ts\n${Buffer.byteLength(snippets.join('')) <= 5000 ? snippets.join('').trim() : snippets.map((s) => s.trim()).join('\n```\n\n```ts\n')}\n\`\`\``,
      );
  }
  return evidence;
}
