import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { promisify } from 'node:util';
import ts from 'typescript';
import { normalizeManagedRepository } from './workspace-remote.js';

const execute = promisify(execFile);
const code = /\.[jt]sx?$/;
const candidate =
  /^(?:[\w-][\w.-]*\/){0,16}[\w-][\w.-]*\.(?:[jt]sx?|[mc]js|md|json|css|scss|py|go|java|vue|sql|tf|ya?ml|rs|rb|kt|swift|sh)$/;
const excluded =
  /(?:^|[/._-])(?:dist|build|out|target|vendor|coverage|generated|node_modules|__generated__|secrets?|credentials?|private|tokens?|passwords?|package-lock)(?:[./_-]|$)/i;
const broad =
  /^(?:index|readme|agents|claude|license|changelog|package|config|main|app|page|types|utils|constants|layout|module|style|styles|test|settings|plan)\./i;
const technical = /\b[A-Za-z_][A-Za-z0-9_]{6,95}\b/g;
const qualified = (s: string) =>
  (/[a-z][A-Z]/.test(s) || /^[A-Z][A-Z0-9]+_[A-Z_0-9]+$/.test(s)) &&
  !/^(?:shouldRetry|maxAttempts|AbortError|TypeError|ReferenceError|SyntaxError|ErrorBoundary|QueryClient|NextResponse|localStorage|sessionStorage|setTimeout|clearTimeout|useCallback|useEffect|useState|useMemo|useRef|useContext|useRouter|useQuery|useMutation|useSelector|useDispatch|createContext|createElement|getByRole|fireEvent|addEventListener|removeEventListener|preventDefault|stopPropagation|JSONSchema|on[A-Z]\w*|handle[A-Z]\w*)$/.test(
    s,
  );

export type RepositoryBinding = { root: string; repository: string; ref: string };
type Hint = { file: string; via: 'path' | 'filename' | 'symbol' | 'decision' | 'reviewed' };
type ReviewedRule = { file: string; blob: string; terms: string[] };
type Evidence = { names: Set<string>; symbols: Set<string>; decisions: Set<number> };
function signals(text: string): Evidence {
  const names = new Set<string>(),
    symbols = new Set<string>(),
    decisions = new Set<number>();
  const plain = text.slice(0, 32000).replace(/\[[^\][\s]{1,180}\]\(([^()\s]{1,256})\)/g, ' $1 ');
  for (const raw of plain.split(/\s+/)) {
    if (raw.length > 300) continue;
    const word = raw
      .replace(/^[`"'([<]+|[`"')\]>,;.:]+$/g, '')
      .replace(/:\d{1,8}(?::\d{1,8})?$/, '')
      .replace(/^\.\//, '');
    if (candidate.test(word) && !excluded.test(word)) {
      names.add(word);
      continue;
    }
    if (/[\\/@?#]/.test(word) || word.includes('..')) continue;
    for (const term of word.match(technical) ?? [])
      if (qualified(term) && symbols.size < 32) symbols.add(term);
  }
  for (const m of plain.matchAll(/\bADR[ #:-]{1,3}(\d{1,6})\b/gi)) decisions.add(Number(m[1]));
  return { names, symbols, decisions };
}

function remember(map: Map<string, string | null>, key: string, file: string) {
  if (!map.has(key)) map.set(key, file);
  else if (map.get(key) !== file) map.set(key, null);
}

async function git(
  binding: RepositoryBinding,
  args: string[],
  budget: number,
  timeout: number,
  pattern?: string,
) {
  // Never pass service credentials, caller-supplied Git configuration or a shell to the checkout.
  const job = execute(
    'git',
    [
      '--no-optional-locks',
      '--no-replace-objects',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'submodule.recurse=false',
      ...args,
    ],
    {
      cwd: binding.root,
      encoding: 'utf8',
      timeout,
      maxBuffer: budget,
      env: {
        PATH: process.env.PATH,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '',
      },
    },
  );
  // Do not include memory-derived terms in process listings.
  if (pattern !== undefined) {
    job.child.stdin?.on('error', () => {});
    job.child.stdin?.end(pattern + '\n');
  }
  return (await job).stdout;
}
export async function boundRevision(binding: RepositoryBinding, timeout = 1000) {
  if (!/^(?:HEAD|refs\/remotes\/origin\/[a-zA-Z0-9_-]+)$/.test(binding.ref))
    throw Error('Unexpected Git reference');
  const [root, remote, rev] = await Promise.all([
    git(binding, ['rev-parse', '--show-toplevel'], 8192, timeout),
    git(
      binding,
      ['config', '--local', '--no-includes', '--get-all', 'remote.origin.url'],
      8192,
      timeout,
    ),
    git(binding, ['rev-parse', '--verify', binding.ref + '^{commit}'], 128, timeout),
  ]);
  if (
    (await realpath(root.trim())) !== binding.root ||
    !binding.repository ||
    normalizeManagedRepository(remote.trim()) !== binding.repository ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(rev.trim())
  )
    throw Error('Unbound repository');
  return rev.trim();
}

export async function repositoryMarkers(
  binding: RepositoryBinding,
  texts: readonly string[],
  interactive = false,
  rules: readonly ReviewedRule[] = [],
) {
  const timeout = interactive ? 180 : 4000;
  const revision = await boundRevision(binding, timeout);
  const inputs = texts.map(signals);
  const requested = new Set(
    inputs
      .flatMap((x) => [...x.symbols].slice(0, interactive ? 10 : 16))
      .slice(0, interactive ? 10 : 256),
  );
  const listing = await git(binding, ['ls-tree', '-r', '-z', revision], 4 * 1024 * 1024, timeout);
  const byName = new Map<string, string | null>(),
    decisions = new Map<string, string | null>(),
    symbols = new Map<string, string | null>();
  const files = new Map<string, string>();
  for (const entry of listing.split('\0')) {
    const parts = /^100(?:644|755) blob ([0-9a-f]{40,64})\t(.+)$/.exec(entry);
    if (!parts) continue;
    const file = parts[2]!;
    if (file.length > 256 || !candidate.test(file) || excluded.test(file) || file.includes('..'))
      continue;
    files.set(file, parts[1]!);
    const segments = file.split('/');
    for (let i = 0; i < segments.length; i++) remember(byName, segments.slice(i).join('/'), file);
    const adr = /(?:^|\/)(?:adr|decisions)\/(?:adr-)?(\d{1,6})(?:[-_][\w.-]+)?\.md$/i.exec(file);
    if (adr) remember(decisions, String(Number(adr[1])), file);
  }
  // Inspect declarations only in matching committed blobs. Ambiguity, partial reads
  // and exceeded limits discard symbol hints. Never take the first match.
  if (requested.size) {
    const declarations = new Map<string, string | null>();
    try {
      const found = await git(
        binding,
        [
          'grep',
          '--no-textconv',
          '-I',
          '-E',
          '-l',
          '-z',
          '-f',
          '-',
          revision,
          '--',
          '*.ts',
          '*.tsx',
          '*.js',
          '*.jsx',
        ],
        512 * 1024,
        timeout,
        '(^|[[:space:]])(function|class|interface|type|enum|const|let|var)[[:space:]]+(' +
          [...requested].join('|') +
          ')([^a-zA-Z0-9_$]|$)',
      );
      const paths = found
        .split('\0')
        .filter(Boolean)
        .map((x) => x.slice(revision.length + 1))
        .filter(
          (file) =>
            files.has(file) &&
            code.test(file) &&
            !/(?:\.d\.ts$|\.(?:test|spec|stories)\.|(?:^|\/)(?:tests?|fixtures|mocks|__tests__|__mocks__|e2e)\/)/i.test(
              file,
            ),
        );
      if (paths.length > (interactive ? 12 : 128)) throw Error('Large symbol inventory');
      const end = performance.now() + (interactive ? 100 : 4000);
      for (let at = 0; at < paths.length; at += 4) {
        if (performance.now() > end) throw Error('Symbol budget exhausted');
        await Promise.all(
          paths.slice(at, at + 4).map(async (file) => {
            const source = await git(
              binding,
              ['cat-file', 'blob', files.get(file)!],
              256 * 1024,
              timeout,
            );
            const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, false);
            if ((tree as ts.SourceFile & { parseDiagnostics?: unknown[] }).parseDiagnostics?.length)
              throw Error('Incomplete syntax');
            const add = (name: ts.Node | undefined) => {
              if (name && ts.isIdentifier(name) && requested.has(name.text))
                remember(declarations, name.text, file);
            };
            for (const node of tree.statements) {
              if (
                ts.isFunctionDeclaration(node) ||
                ts.isClassDeclaration(node) ||
                ts.isInterfaceDeclaration(node) ||
                ts.isTypeAliasDeclaration(node) ||
                ts.isEnumDeclaration(node)
              )
                add(node.name);
              if (ts.isVariableStatement(node))
                for (const decl of node.declarationList.declarations) add(decl.name);
            }
          }),
        );
      }
      for (const [key, value] of declarations) symbols.set(key, value);
    } catch {
      symbols.clear();
    }
  }
  if ((await boundRevision(binding, timeout)) !== revision) throw Error('Revision changed');
  return inputs.map((input, index) => {
    const hints = new Map<string, Hint>();
    const add = (file: string | undefined | null, via: Hint['via']) => {
      if (file && !hints.has(file) && hints.size < 8) hints.set(file, { file, via });
    };
    for (const name of input.names) if (name.includes('/') && files.has(name)) add(name, 'path');
    for (const n of input.decisions) add(decisions.get(String(n)), 'decision');
    for (const name of input.names)
      if (name.includes('/') || !broad.test(name)) add(byName.get(name), 'filename');
    for (const symbol of input.symbols) add(symbols.get(symbol), 'symbol');
    // Optional operator-reviewed associations are invalidated by a blob change.
    if (rules.length) {
      const words = ' ' + texts[index]!.toLowerCase().replace(/[^a-z0-9]+/g, ' ') + ' ';
      for (const rule of rules) {
        if (
          files.get(rule.file) === rule.blob &&
          rule.terms.every((term) =>
            words.includes(
              ' ' +
                term
                  .toLowerCase()
                  .replace(/[^a-z0-9]+/g, ' ')
                  .trim() +
                ' ',
            ),
          )
        )
          add(rule.file, 'reviewed');
      }
    }
    return [...hints.values()];
  });
}

export async function optionalRepositoryPaths(
  workspace: { root: string; repository: string },
  texts: string[],
) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const hints = await Promise.race([
      repositoryMarkers({ ...workspace, ref: 'HEAD' }, texts, true),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 300);
      }),
    ]);
    return hints?.map((group) => group.map((x) => x.file)) ?? [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
