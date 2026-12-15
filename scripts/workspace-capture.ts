import { realpath } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import { canonicalHash } from '../packages/security/src/index.js';
import { git, files, source, type WorkspaceBaseline } from './workspace-files.js';
export {
  workspaceBaseline,
  workspaceDeclarationEvidence,
  type WorkspaceBaseline,
} from './workspace-files.js';
export type WorkspaceExport = {
  content: string;
  path: string;
  cue: 'api_contract' | 'component_contract' | 'decision' | 'observation';
  symbol?: string;
};
function cueFor(path: string, content: string): WorkspaceExport['cue'] {
  if (path.endsWith('.md')) return 'decision';
  if (path.endsWith('.tsx')) return 'component_contract';
  return /\b(?:interface|type|enum|function|class)\s+[A-Za-z_$][\w$]*/.test(content)
    ? 'api_contract'
    : 'observation';
}
function symbolFor(content: string) {
  return /\b(?:interface|type|enum|function|class)\s+([A-Za-z_$][\w$]*)/.exec(content)?.[1];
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
/** Observe public declarations/ADR changes, never upload patches or whole source files. */
export async function workspaceExportEvidence(
  cwd: string,
  baseline: WorkspaceBaseline | undefined,
) {
  if (!baseline) return [];
  if (baseline.failed) throw Error('Initial workspace snapshot unavailable');
  if (canonicalHash({ root: await realpath(cwd) }) !== baseline.root_hash)
    throw Error('Workspace changed');
  const evidence: WorkspaceExport[] = [];
  const paths = await files(cwd, baseline.revision);
  for (const path of paths) {
    const text = await source(cwd, path),
      before = baseline.modified[canonicalHash({ path })];
    if (before === canonicalHash({ text: text ?? null })) continue;
    if (text === undefined) {
      evidence.push({
        content: `Workspace source removed (unverified observation): ${path}`,
        path,
        cue: 'observation',
      });
      continue;
    }
    if (path.endsWith('.md')) {
      evidence.push({
        content: `Workspace decision document (unverified observation): ${path}\n\n${text}`,
        path,
        cue: 'decision',
      });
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
    if (snippets.length) {
      const content = `Workspace public declaration observation (unverified): ${path}\n\n\`\`\`ts\n${Buffer.byteLength(snippets.join('')) <= 5000 ? snippets.join('').trim() : snippets.map((s) => s.trim()).join('\n```\n\n```ts\n')}\n\`\`\``;
      const symbol = symbolFor(snippets.join('\n'));
      evidence.push(
        symbol
          ? { content, path, cue: cueFor(path, snippets.join('\n')), symbol }
          : { content, path, cue: cueFor(path, snippets.join('\n')) },
      );
    }
  }
  return evidence;
}
