import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { open, lstat, realpath } from 'node:fs/promises';
import { constants } from 'node:fs';
import { resolve, relative, sep } from 'node:path';
import { createHash } from 'node:crypto';
import type { WorkspaceBaseline } from './workspace-capture.js';

const run = promisify(execFile);
import { sourceReadPlan, type ReadPlan } from './source-read-plan.js';
export { sourceReadPlan, sourceReadFeatures, type ReadPlan } from './source-read-plan.js';

async function safePath(root: string, target: string) {
  if ((await realpath(root)) !== root || (target !== root && !target.startsWith(root + sep)))
    throw Error('Unverified source');
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.uid !== process.getuid?.() || rootInfo.mode & 0o022)
    throw Error('Unverified source');
  let part = root;
  for (const segment of relative(root, target).split(sep)) {
    part = resolve(part, segment);
    const s = await lstat(part);
    if (s.isSymbolicLink() || s.uid !== process.getuid?.() || s.mode & 0o022)
      throw Error('Unverified source');
  }
  if ((await realpath(target)) !== target) throw Error('Unverified source');
}

/** File descriptors, not shell output, establish this source boundary. */
export async function executeSourceRead(
  root: string,
  plan: ReadPlan,
  baseline?: WorkspaceBaseline,
  validateOnly = false,
): Promise<string> {
  // Reparse the serialized plan through the same bounded grammar before any IO.
  if (!plan || !Array.isArray(plan.operations) || plan.operations.length > 8)
    throw Error('Invalid read plan');
  const literal = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  // Paths with quote metacharacters are deliberately unsupported.
  const command =
    plan.operations
      .map((op) => {
        if (
          !Array.isArray(op.paths) ||
          op.paths.some((p) => typeof p !== 'string' || /['\n\r]/.test(p))
        )
          throw Error('Invalid read plan');
        const command =
          op.kind === 'git'
            ? 'git ' + op.flags!.join(' ')
            : op.kind === 'search' || op.kind === 'list'
              ? [
                  'rg',
                  ...(op.kind === 'list' ? ['--files'] : (op.flags ?? [])),
                  ...(op.globs ?? []).flatMap((g) => ['-g', literal(g)]),
                  ...(op.kind === 'search' ? ['-e', literal(op.pattern!)] : []),
                  ...op.paths.map(literal),
                ].join(' ')
              : op.kind === 'pwd'
                ? 'pwd'
                : op.kind === 'cat'
                  ? 'cat -- ' + op.paths.map(literal).join(' ')
                  : op.kind === 'sed'
                    ? `sed -n '${op.start},${op.end}p' -- ` + op.paths.map(literal).join(' ')
                    : '';
        return (
          command +
          (op.filters ?? [])
            .map((filter) =>
              filter.kind === 'sort'
                ? ' | sort ' + filter.flags.join(' ')
                : ' | rg ' + filter.flags.join(' ') + ' -e ' + literal(filter.pattern),
            )
            .join('') +
          (op.limit !== undefined ? ` | head -n ${op.limit}` : '')
        );
      })
      .join(' && ') +
    (plan.filters ?? [])
      .map((filter) =>
        filter.kind === 'sort'
          ? ' | sort ' + filter.flags.join(' ')
          : ' | rg ' + filter.flags.join(' ') + ' -e ' + literal(filter.pattern),
      )
      .join('') +
    (plan.limit !== undefined ? ` | head -n ${plan.limit}` : '');
  const checked = sourceReadPlan(root, { command, workdir: plan.directory });
  if (!checked || JSON.stringify(checked) !== JSON.stringify(plan))
    throw Error('Invalid read plan');
  await safePath(root, plan.directory);
  const operationPaths: string[][] = [];
  const eligible = (p: string) =>
    (!p.split('/').some((s) => s.startsWith('.')) || p === '.agent/coding-principles.md') &&
    /\.(?:tsx?|jsx?|mjs|cjs|json|md|ya?ml|css|scss|graphql|gql)$/.test(p);
  for (const op of plan.operations) {
    if (op.kind !== 'search' && op.kind !== 'list') {
      operationPaths.push(op.paths.map((p) => relative(root, resolve(plan.directory, p))));
      continue;
    }
    const roots = op.paths.length
      ? op.paths.map((p) => relative(root, resolve(plan.directory, p)))
      : [relative(root, plan.directory) || '.'];
    const listed = await run(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
        '--',
        ...roots,
      ],
      { cwd: root, timeout: 700, maxBuffer: 1024 * 1024 },
    );
    let selected = [...new Set(listed.stdout.split('\0').filter(Boolean))].filter(eligible);
    const matches = (path: string, raw: string) => {
      const escaped = raw
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
      return new RegExp('^' + (raw.includes('/') ? '' : '(?:.*/)?') + escaped + '$').test(path);
    };
    const positives = (op.globs ?? []).filter((g) => !g.startsWith('!'));
    const negatives = (op.globs ?? []).filter((g) => g.startsWith('!')).map((g) => g.slice(1));
    selected = selected.filter(
      (path) =>
        (!positives.length || positives.some((g) => matches(path, g))) &&
        !negatives.some((g) => matches(path, g)),
    );
    if (selected.length > (op.kind === 'list' ? 20000 : 256)) throw Error('Read budget exceeded');
    operationPaths.push(selected.sort());
  }
  const paths = [
    ...new Set(
      operationPaths.flatMap((paths, i) => (plan.operations[i]!.kind === 'list' ? [] : paths)),
    ),
  ];
  const gitRoot = await run(
    'git',
    ['--no-optional-locks', '-c', 'core.fsmonitor=false', 'rev-parse', '--show-toplevel'],
    { cwd: root, timeout: 700, maxBuffer: 4096 },
  );
  if ((await realpath(gitRoot.stdout.trim())) !== root) throw Error('Unverified repository');
  const untracked = new Set<string>();
  if (paths.length) {
    const tracked = await run(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'core.hooksPath=/dev/null',
        'ls-files',
        '--stage',
        '-z',
        '--',
        ...paths,
      ],
      { cwd: root, timeout: 700, maxBuffer: 65536 },
    );
    const verified = new Set(
      tracked.stdout
        .split('\0')
        .filter(Boolean)
        .flatMap((line) => /^100(?:644|755) [a-f0-9]{40,64} 0\t(.+)$/.exec(line)?.slice(1) ?? []),
    );
    for (const path of paths) if (!verified.has(path)) untracked.add(path);
    if (
      untracked.size &&
      (!baseline ||
        baseline.failed ||
        baseline.root_hash !== createHash('sha256').update(JSON.stringify({ root })).digest('hex'))
    )
      throw Error('Untracked source');
  }
  const text = new Map<string, string>();
  let total = 0;
  for (const path of paths) {
    const target = resolve(root, path);
    await safePath(root, target);
    const h = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await h.stat();
      if (
        !before.isFile() ||
        before.nlink !== 1 ||
        before.size > 512 * 1024 ||
        before.uid !== process.getuid?.()
      )
        throw Error('Unverified source');
      total += before.size;
      if (total > 2 * 1024 * 1024) throw Error('Read budget exceeded');
      const bytes = Buffer.alloc(before.size + 1);
      let count = 0;
      while (count < bytes.length) {
        const r = await h.read(bytes, count, bytes.length - count, count);
        if (!r.bytesRead) break;
        count += r.bytesRead;
      }
      const after = await h.stat(),
        current = await lstat(target);
      await safePath(root, target);
      if (
        count !== before.size ||
        after.size !== before.size ||
        after.mtimeMs !== before.mtimeMs ||
        current.dev !== after.dev ||
        current.ino !== after.ino
      )
        throw Error('Source changed');
      const body = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
      if (untracked.has(path)) {
        const pathHash = createHash('sha256').update(JSON.stringify({ path })).digest('hex');
        const bodyHash = createHash('sha256')
          .update(JSON.stringify({ text: body }))
          .digest('hex');
        if (baseline?.modified?.[pathHash] !== bodyHash)
          throw Error('Source outside task baseline');
      }
      text.set(path, body);
    } finally {
      await h.close();
    }
  }
  if (validateOnly) return '';
  const output: string[] = [];
  const operationStarts: number[] = [];
  for (let i = 0; i < plan.operations.length; i++) {
    operationStarts.push(output.length);
    const op = plan.operations[i]!;
    if (op.kind === 'list') {
      output.push(operationPaths[i]!.join('\n') + (operationPaths[i]!.length ? '\n' : ''));
      continue;
    }
    if (op.kind === 'pwd') {
      output.push(plan.directory + '\n');
      continue;
    }
    if (op.kind === 'git') {
      const flags =
        op.flags![0] === 'diff' ? ['diff', '--no-ext-diff', '--no-textconv', '--stat'] : op.flags!;
      const r = await run(
        'git',
        [
          '--no-optional-locks',
          '--no-pager',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...flags,
        ],
        { cwd: root, timeout: 700, maxBuffer: 512 * 1024 },
      );
      output.push(r.stdout);
      continue;
    }
    if (op.kind === 'search') {
      for (const path of operationPaths[i]!) {
        const args = [
          '--no-config',
          ...(op.flags ?? []).filter((f) => !['-H', '--with-filename', '-l'].includes(f)),
          '-e',
          op.pattern!,
          '--',
        ];
        // Patterns are data for ripgrep's bounded Rust regex engine. Source
        // reaches it through stdin, never a pathname reopened after validation.
        const pending = run('rg', args, { cwd: root, timeout: 700, maxBuffer: 512 * 1024 });
        pending.child.stdin?.on('error', () => undefined);
        pending.child.stdin?.end(text.get(path)!);
        try {
          const r = await pending;
          output.push(
            op.flags?.includes('-l')
              ? path + '\n'
              : operationPaths[i]!.length > 1 ||
                  op.flags?.some((f) => ['-H', '--with-filename'].includes(f))
                ? r.stdout
                    .split('\n')
                    .filter(Boolean)
                    .map((line) => path + ':' + line)
                    .join('\n') + (r.stdout ? '\n' : '')
                : r.stdout,
          );
        } catch (e) {
          if ((e as { code?: unknown }).code !== 1) throw e;
        }
      }
      continue;
    }
    const body = operationPaths[i]!.map((p) => text.get(p)!).join('');
    if (op.kind === 'cat') {
      output.push(body);
      continue;
    }
    const lines = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    output.push(lines.slice(op.start! - 1, op.end).join(''));
  }
  const results: string[] = [];
  for (let i = 0; i < plan.operations.length; i++) {
    const op = plan.operations[i]!,
      last = i === plan.operations.length - 1;
    let result = output.slice(operationStarts[i], operationStarts[i + 1]).join('');
    for (const filter of [...(op.filters ?? []), ...(last ? (plan.filters ?? []) : [])]) {
      if (filter.kind === 'sort') {
        const lines = result.split('\n');
        if (lines.at(-1) === '') lines.pop();
        lines.sort();
        result =
          (filter.flags.includes('-u') ? [...new Set(lines)] : lines).join('\n') +
          (lines.length ? '\n' : '');
        continue;
      }
      const pending = run('rg', ['--no-config', ...filter.flags, '-e', filter.pattern, '--'], {
        cwd: root,
        timeout: 700,
        maxBuffer: 2 * 1024 * 1024,
      });
      pending.child.stdin?.on('error', () => undefined);
      pending.child.stdin?.end(result);
      try {
        result = (await pending).stdout;
      } catch (e) {
        if ((e as { code?: unknown }).code !== 1) throw e;
        result = '';
      }
    }
    const limit = op.limit ?? (last ? plan.limit : undefined);
    results.push(
      limit === undefined
        ? result
        : (result.match(/[^\n]*\n|[^\n]+$/g) ?? []).slice(0, limit).join(''),
    );
  }
  return results.join('');
}
