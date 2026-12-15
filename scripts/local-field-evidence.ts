import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { posix } from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const run = promisify(execFile);

export interface FieldEvidenceRequest {
  root: string;
  revision: string;
  /** Repository-relative files or directory prefixes. Omit to include all tracked TypeScript. */
  prefixes?: string[];
  /** Exact bare module names mapped to tracked, in-scope TypeScript files. */
  modulePaths?: Record<string, string>;
  field: { file: string; owner: string; name: string };
  hook: { file: string; name: string };
}

export interface EvidenceWitness {
  file: string;
  symbol: string;
  line: number;
  kind: 'field-reference' | 'hook-call';
}

export interface CoverageGap {
  file: string;
  line: number;
  reason:
    | 'parse-error'
    | 'dynamic-access'
    | 'indirect-reference'
    | 'outside-root'
    | 'unavailable-source'
    | 'unresolved-import';
}

export interface FieldEvidence {
  commit: string;
  witnesses: EvidenceWitness[];
  coverage: {
    complete: false;
    filesExamined: number;
    prefixes: string[] | null;
    filesOutsideScope: number;
    unavailableFiles: number;
    omittedWitnesses: number;
    omittedGaps: number;
    gaps: CoverageGap[];
    limitations: string[];
  };
}

const validPath = (p: string) =>
  typeof p === 'string' &&
  /^[A-Za-z0-9_./@+()\x5b\x5d-]+$/.test(p) &&
  !p.startsWith('/') &&
  p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
const validModule = (s: string) =>
  typeof s === 'string' && /^(?:@[A-Za-z0-9_-]+\/)?[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/.test(s);
const validName = (s: string) => typeof s === 'string' && /^[A-Za-z_$][\w$]*$/.test(s);
const sourceFile = (p: string) =>
  !p.split('/').includes('node_modules') &&
  /\.(?:ts|tsx|mts|cts)$/.test(p) &&
  !/\.d\.(?:ts|mts|cts)$/.test(p);

/** Analyze tracked TypeScript blobs at one immutable Git commit. No project code is loaded or run. */
export async function extractFieldEvidence(request: FieldEvidenceRequest): Promise<FieldEvidence> {
  if (
    !request ||
    !validPath(request.field?.file) ||
    !validPath(request.hook?.file) ||
    !validName(request.field?.owner) ||
    !validName(request.field?.name) ||
    !validName(request.hook?.name) ||
    (request.prefixes !== undefined &&
      (!Array.isArray(request.prefixes) ||
        request.prefixes.length === 0 ||
        request.prefixes.length > 32 ||
        !request.prefixes.every(validPath))) ||
    (request.modulePaths !== undefined &&
      (!request.modulePaths ||
        typeof request.modulePaths !== 'object' ||
        Array.isArray(request.modulePaths) ||
        Object.keys(request.modulePaths).length > 64 ||
        !Object.entries(request.modulePaths).every(
          ([name, file]) => validModule(name) && validPath(file) && sourceFile(file),
        ))) ||
    typeof request.root !== 'string' ||
    typeof request.revision !== 'string' ||
    !/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}$/.test(request.revision) ||
    request.revision.includes('..')
  )
    throw Error('Invalid evidence request');

  const prefixes = request.prefixes ? [...new Set(request.prefixes)].sort() : null;
  const inScope = (file: string) =>
    !prefixes || prefixes.some((p) => file === p || file.startsWith(p + '/'));
  const modulePaths = Object.entries(request.modulePaths ?? {});
  if (modulePaths.some(([, file]) => !inScope(file))) throw Error('Module mapping outside scope');
  if (!inScope(request.field.file) || !inScope(request.hook.file))
    throw Error('Evidence declarations outside scope');
  const deadline = Date.now() + 90_000;
  const checkTime = () => {
    if (Date.now() >= deadline) throw Error('Evidence time budget exceeded');
  };
  const root = await realpath(request.root).catch(() => {
    throw Error('Invalid repository');
  });
  const rootInfo = await stat(root).catch(() => {
    throw Error('Invalid repository');
  });
  if (!rootInfo.isDirectory() || (process.getuid && rootInfo.uid !== process.getuid()))
    throw Error('Invalid repository');
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  const git = async (args: string[], maxBuffer = 8 * 1024 * 1024) => {
    checkTime();
    try {
      const result = await run(
        'git',
        [
          '--no-optional-locks',
          '--no-replace-objects',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        {
          cwd: root,
          env,
          timeout: Math.min(15000, Math.max(1, deadline - Date.now())),
          maxBuffer,
          encoding: 'utf8',
        },
      );
      return result.stdout;
    } catch {
      throw Error('Git evidence unavailable');
    }
  };
  const top = (await git(['rev-parse', '--show-toplevel'])).trim();
  if ((await realpath(top).catch(() => '')) !== root) throw Error('Invalid repository');
  const commit = (
    await git(['rev-parse', '--verify', '--end-of-options', request.revision + '^{commit}'])
  ).trim();
  if (!/^[a-f0-9]{40,64}$/.test(commit)) throw Error('Invalid revision');
  const tree = await git(['ls-tree', '-r', '-l', '-z', commit]);
  const entries: { file: string; oid: string }[] = [];
  const gaps: CoverageGap[] = [];
  let filesOutsideScope = 0;
  let unavailableFiles = 0;
  let omittedGaps = 0;
  let omittedWitnesses = 0;
  const addGap = (gap: CoverageGap) => {
    if (gaps.length < 1000) gaps.push(gap);
    else omittedGaps++;
  };
  for (const entry of tree.split('\0').filter(Boolean)) {
    const match = /^(\d+) (\w+) ([a-f0-9]+)\s+(-|\d+)\t([\s\S]+)$/.exec(entry);
    if (!match) throw Error('Invalid repository tree');
    const [, mode, type, oid, size, file] = match as unknown as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    if (!sourceFile(file)) continue;
    if (!inScope(file)) {
      filesOutsideScope++;
      continue;
    }
    if (!validPath(file)) {
      unavailableFiles++;
      continue;
    }
    if ((mode !== '100644' && mode !== '100755') || type !== 'blob' || Number(size) > 512 * 1024) {
      unavailableFiles++;
      addGap({ file, line: 1, reason: 'unavailable-source' });
      continue;
    }
    entries.push({ file, oid });
  }
  if (entries.length > 6000) throw Error('Source budget exceeded');
  const sizes = new Map<string, string>();
  let bytes = 0;
  for (let i = 0; i < entries.length; i += 12) {
    await Promise.all(
      entries.slice(i, i + 12).map(async ({ file, oid }) => {
        const content = await git(['cat-file', 'blob', oid], 1024 * 1024);
        bytes += Buffer.byteLength(content);
        if (bytes > 64 * 1024 * 1024) throw Error('Source budget exceeded');
        sizes.set('/repo/' + file, content);
      }),
    );
  }
  if (modulePaths.some(([, file]) => !sizes.has('/repo/' + file)))
    throw Error('Module mapping unavailable');
  const directories = new Set<string>();
  for (const file of sizes.keys()) {
    for (let dir = posix.dirname(file); dir !== '/'; dir = posix.dirname(dir)) directories.add(dir);
  }
  const host: ts.CompilerHost = {
    getSourceFile: (file, languageVersion) => {
      const content = sizes.get(file);
      return content === undefined
        ? undefined
        : ts.createSourceFile(file, content, languageVersion, true);
    },
    getDefaultLibFileName: () => '/no-lib.d.ts',
    writeFile: () => {},
    getCurrentDirectory: () => '/repo',
    getDirectories: () => [],
    fileExists: (file) => sizes.has(file),
    readFile: (file) => sizes.get(file),
    directoryExists: (dir) => directories.has(dir.replace(/\/$/, '')),
    realpath: (p) => p,
    getCanonicalFileName: (p) => p,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  };
  const program = ts.createProgram(
    [...sizes.keys()].sort(),
    {
      noLib: true,
      noEmit: true,
      module: ts.ModuleKind.NodeNext,
      moduleResolution: ts.ModuleResolutionKind.NodeNext,
      jsx: ts.JsxEmit.Preserve,
      allowImportingTsExtensions: true,
      paths: Object.fromEntries(modulePaths.map(([name, file]) => [name, ['/repo/' + file]])),
    },
    host,
  );
  checkTime();
  const checker = program.getTypeChecker();
  checkTime();
  const fieldSource = program.getSourceFile('/repo/' + request.field.file);
  const hookSource = program.getSourceFile('/repo/' + request.hook.file);
  if (!fieldSource || !hookSource) throw Error('Evidence declaration unavailable');
  if (
    program.getSyntacticDiagnostics(fieldSource).length ||
    program.getSyntacticDiagnostics(hookSource).length
  )
    throw Error('Evidence declaration cannot be parsed');

  const fields: ts.Declaration[] = [];
  for (const node of fieldSource.statements) {
    if (
      !(
        ts.isInterfaceDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isTypeAliasDeclaration(node)
      ) ||
      node.name?.text !== request.field.owner
    )
      continue;
    const members = ts.isTypeAliasDeclaration(node)
      ? ts.isTypeLiteralNode(node.type)
        ? node.type.members
        : []
      : node.members;
    for (const member of members) {
      if (
        (ts.isPropertySignature(member) || ts.isPropertyDeclaration(member)) &&
        member.name &&
        ts.isIdentifier(member.name) &&
        member.name.text === request.field.name
      )
        fields.push(member);
    }
  }
  const hooks: ts.Symbol[] = [];
  for (const node of hookSource.statements) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === request.hook.name) {
      const symbol = checker.getSymbolAtLocation(node.name);
      if (symbol) hooks.push(symbol);
    }
    if (ts.isVariableStatement(node))
      for (const declaration of node.declarationList.declarations) {
        if (
          ts.isIdentifier(declaration.name) &&
          declaration.name.text === request.hook.name &&
          declaration.initializer &&
          (ts.isArrowFunction(declaration.initializer) ||
            ts.isFunctionExpression(declaration.initializer))
        ) {
          const symbol = checker.getSymbolAtLocation(declaration.name);
          if (symbol) hooks.push(symbol);
        }
      }
  }
  if (fields.length !== 1 || hooks.length !== 1)
    throw Error('Evidence declaration ambiguous or unavailable');
  const field = fields[0]!;
  const hook = hooks[0]!;
  const unalias = (symbol: ts.Symbol | undefined) =>
    symbol && symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  const isField = (symbol: ts.Symbol | undefined) => !!symbol?.declarations?.includes(field);
  const witnesses: EvidenceWitness[] = [];
  const witnessKeys = new Set<string>();
  const addWitness = (witness: EvidenceWitness) => {
    const key = JSON.stringify([witness.file, witness.line, witness.symbol, witness.kind]);
    if (witnessKeys.has(key)) return;
    if (witnesses.length >= 1000) {
      omittedWitnesses++;
      return;
    }
    witnessKeys.add(key);
    witnesses.push(witness);
  };
  for (const source of program.getSourceFiles()) {
    checkTime();
    const file = source.fileName.slice('/repo/'.length);
    const line = (node: ts.Node) =>
      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    const gap = (node: ts.Node, reason: CoverageGap['reason']) =>
      addGap({ file, line: line(node), reason });
    if (program.getSyntacticDiagnostics(source).length) {
      addGap({ file, line: 1, reason: 'parse-error' });
      continue;
    }
    const visit = (node: ts.Node) => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
        const spec = node.moduleSpecifier;
        if (
          spec &&
          ts.isStringLiteral(spec) &&
          !spec.text.startsWith('.') &&
          !spec.text.startsWith('/') &&
          !ts.resolveModuleName(spec.text, source.fileName, program.getCompilerOptions(), host)
            .resolvedModule
        )
          gap(node, 'unresolved-import');
        if (spec && ts.isStringLiteral(spec) && spec.text.startsWith('/'))
          gap(node, 'outside-root');
        if (spec && ts.isStringLiteral(spec) && spec.text.startsWith('.')) {
          const resolved = posix.normalize(posix.join(posix.dirname(file), spec.text));
          if (resolved === '..' || resolved.startsWith('../')) gap(node, 'outside-root');
          else if (
            !ts.resolveModuleName(spec.text, source.fileName, program.getCompilerOptions(), host)
              .resolvedModule
          )
            gap(node, 'unresolved-import');
        }
        return;
      }
      if (ts.isPropertyAccessExpression(node)) {
        if (isField(checker.getSymbolAtLocation(node.name)))
          addWitness({
            file,
            line: line(node.name),
            symbol: request.field.owner + '.' + request.field.name,
            kind: 'field-reference',
          });
      } else if (ts.isElementAccessExpression(node)) {
        const type = checker.getTypeAtLocation(node.expression);
        const arg = node.argumentExpression;
        if (arg && ts.isStringLiteralLike(arg)) {
          if (isField(checker.getPropertyOfType(type, arg.text)))
            addWitness({
              file,
              line: line(arg),
              symbol: request.field.owner + '.' + request.field.name,
              kind: 'field-reference',
            });
        } else if (isField(checker.getPropertyOfType(type, request.field.name)))
          gap(node, 'dynamic-access');
      }
      if (ts.isIdentifier(node) && unalias(checker.getSymbolAtLocation(node)) === hook) {
        const parent = node.parent;
        const callee =
          ts.isPropertyAccessExpression(parent) && parent.name === node ? parent : node;
        const grand = callee.parent;
        if (ts.isCallExpression(grand) && grand.expression === callee)
          addWitness({ file, line: line(node), symbol: request.hook.name, kind: 'hook-call' });
        else if (
          !(ts.isFunctionDeclaration(parent) && parent.name === node) &&
          !(ts.isVariableDeclaration(parent) && parent.name === node)
        )
          gap(node, 'indirect-reference');
      }
      if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer
      ) {
        const type = checker.getTypeAtLocation(node.initializer);
        for (const element of node.name.elements) {
          const key = element.propertyName ?? element.name;
          if (
            (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) &&
            isField(checker.getPropertyOfType(type, key.text))
          )
            gap(element, 'indirect-reference');
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const order = (a: { file: string; line: number }, b: { file: string; line: number }) =>
    a.file.localeCompare(b.file) || a.line - b.line;
  witnesses.sort(order);
  gaps.sort(order);
  return {
    commit,
    witnesses,
    coverage: {
      complete: false,
      filesExamined: program.getSourceFiles().length,
      prefixes,
      filesOutsideScope,
      unavailableFiles,
      omittedWitnesses,
      omittedGaps,
      gaps,
      limitations: [
        'Tracked TypeScript syntax at the selected commit only; working-tree changes are excluded.',
        'Only checker-resolved direct property access and hook calls are verified. Aliases, reflection, generated code, external types and runtime behavior may escape analysis.',
        'Imports outside the selected prefixes or tracked TypeScript snapshot and unresolved types can hide references.',
        'Witnesses on the same line are combined. Output is capped at 1,000 witnesses and 1,000 gaps; omitted counts are reported.',
      ],
    },
  };
}

if (
  process.argv[1] &&
  /local-field-evidence\.(?:ts|mjs)$/.test(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [root, revision, fieldFile, owner, fieldName, hookFile, hookName, ...args] =
    process.argv.slice(2);
  const prefixes: string[] = [];
  const mappings: [string, string][] = [];
  let validArgs = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--map') {
      const pair = args[++i]?.split('=');
      if (
        !pair ||
        pair.length !== 2 ||
        !pair[0] ||
        !pair[1] ||
        mappings.some(([name]) => name === pair[0])
      )
        validArgs = false;
      else mappings.push([pair[0], pair[1]]);
    } else if (args[i]?.startsWith('--')) validArgs = false;
    else prefixes.push(args[i]!);
  }
  if (
    !root ||
    !revision ||
    !fieldFile ||
    !owner ||
    !fieldName ||
    !hookFile ||
    !hookName ||
    !validArgs
  ) {
    process.stderr.write(
      'Usage: local-field-evidence <root> <revision> <field-file> <owner> <field> <hook-file> <hook> [prefix ...] [--map module=file ...]\n',
    );
    process.exitCode = 1;
  } else {
    extractFieldEvidence({
      root,
      revision,
      field: { file: fieldFile, owner, name: fieldName },
      hook: { file: hookFile, name: hookName },
      ...(prefixes.length ? { prefixes } : {}),
      ...(mappings.length ? { modulePaths: Object.fromEntries(mappings) } : {}),
    })
      .then((result) => process.stdout.write(JSON.stringify(result, null, 2) + '\n'))
      .catch(() => {
        process.stderr.write('Local evidence unavailable\n');
        process.exitCode = 1;
      });
  }
}
