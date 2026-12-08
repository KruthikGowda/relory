import { resolve, relative, sep } from 'node:path';

export type ReadPlan = {
  directory: string;
  operations: {
    kind: 'cat' | 'sed' | 'pwd' | 'search' | 'list' | 'git' | 'sort';
    paths: string[];
    start?: number;
    end?: number;
    pattern?: string;
    flags?: string[];
    globs?: string[];
    limit?: number;
    filters?: { pattern: string; flags: string[]; kind?: 'sort' }[];
  }[];
  limit?: number;
  filters?: { pattern: string; flags: string[]; kind?: 'sort' }[];
};

// This is a small literal read grammar, not a shell evaluator. Unknown commands
// retain the ordinary provenance hold and still run through the native harness.
export function sourceReadPlan(
  cwd: string,
  input: Record<string, unknown>,
  depth = 0,
  onReject?: (code: string) => void,
): ReadPlan | undefined {
  const reject = (code: string): undefined => {
    onReject?.(code);
    return undefined;
  };
  if (depth > 3) return reject('read_syntax_01');
  const command = input.command ?? input.cmd;
  if (typeof command !== 'string' || command.length > 8192) return reject('read_syntax_02');
  if (
    input.shell !== undefined &&
    !['/bin/sh', '/bin/bash', '/bin/zsh'].includes(String(input.shell))
  )
    return reject('read_syntax_03');
  if (input.env !== undefined) return reject('read_syntax_04');
  const directory = typeof input.workdir === 'string' ? resolve(cwd, input.workdir) : cwd;
  if (directory !== cwd && !directory.startsWith(cwd + sep)) return reject('read_syntax_05');
  // Split only unquoted command groups. Each group's pipeline is parsed by the
  // same closed grammar; no shell or grouping/substitution syntax is evaluated.
  const parts: string[] = [];
  let partStart = 0,
    partQuote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (partQuote) {
      if (partQuote === '"' && c === '\\' && /[$`"\\]/.test(command[i + 1] ?? '')) {
        i++;
        continue;
      }
      if (c === partQuote) partQuote = '';
      continue;
    }
    if (c === '\\' && command[i + 1] === "'") {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      partQuote = c;
      continue;
    }
    if (c === ';' || c === '\n' || (c === '&' && command[i + 1] === '&')) {
      const part = command.slice(partStart, i).trim();
      if (!part) return reject('read_syntax_06');
      parts.push(part);
      if (c === '&') i++;
      partStart = i + 1;
    }
  }
  if (partQuote) return reject('read_syntax_07');
  if (parts.length) {
    const last = command.slice(partStart).trim();
    if (last) parts.push(last);
    if (parts.length > 8) return reject('read_syntax_08');
    const operations: ReadPlan['operations'] = [];
    for (const part of parts) {
      const parsed = sourceReadPlan(
        cwd,
        { ...input, command: part, cmd: undefined },
        depth,
        onReject,
      );
      if (!parsed) return reject('read_syntax_09');
      const ops = parsed.operations.map((op) => ({ ...op }));
      const lastOp = ops.at(-1)!;
      if (parsed.filters) lastOp.filters = parsed.filters;
      if (parsed.limit !== undefined) lastOp.limit = parsed.limit;
      operations.push(...ops);
    }
    if (operations.length > 8 || operations.reduce((n, op) => n + op.paths.length, 0) > 64)
      return reject('read_syntax_10');
    return { directory, operations };
  }
  const groups: string[][] = [[]];
  let word = '',
    quote = '',
    active = false,
    limit: number | undefined,
    filters: ReadPlan['filters'];
  const flush = () => {
    if (active) groups.at(-1)!.push(word);
    word = '';
    active = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (quote) {
      if (c === quote) {
        quote = '';
        continue;
      }
      if (quote === '"') {
        if (
          c === '`' ||
          (c === '$' &&
            (/[A-Za-z0-9_({#?*!@$-]/.test(command[i + 1] ?? '') || command[i + 1] === '['))
        )
          return reject('read_syntax_11');
        if (c === '\\' && /[$`"\\]/.test(command[i + 1] ?? '')) {
          word += command[++i]!;
          continue;
        }
      }
      if (c === '\n' || c === '\r' || c === '\0') return reject('read_syntax_12');
      word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      active = true;
      continue;
    }
    if (c === '\\' && command[i + 1] === "'") {
      word += "'";
      active = true;
      i++;
      continue;
    }
    if (!active && c === '2') {
      const discard = /^2>\s*\/dev\/null(?=\s|$|\||&|;)/.exec(command.slice(i));
      if (discard) {
        i += discard[0].length - 1;
        continue;
      }
    }
    if (c === ';' || c === '\n' || (c === '&' && command[i + 1] === '&')) {
      flush();
      if (!groups.at(-1)!.length) return reject('read_syntax_13');
      groups.push([]);
      if (c === '&') i++;
      continue;
    }
    if (/\s/.test(c)) {
      flush();
      continue;
    }
    if (c === '|') {
      if (/^\|\|\s*true\s*$/.test(command.slice(i))) break;
      const head = /^\|\s*head\s+(?:-n\s*|-)?(\d+)\s*$/.exec(command.slice(i));
      const sed = /^\|\s*sed\s+-n\s+(['"]?)1,(\d+)p\1\s*$/.exec(command.slice(i));
      if (head || sed) {
        limit = Number(head?.[1] ?? sed?.[2]);
        if (limit < 1 || limit > 10000) return reject('read_syntax_14');
      } else {
        const following = sourceReadPlan(
          cwd,
          { command: command.slice(i + 1).trim() },
          depth + 1,
          onReject,
        );
        const op = following?.operations[0];
        if (
          !following ||
          !op ||
          following.operations.length !== 1 ||
          !['search', 'sort'].includes(op?.kind ?? '') ||
          op.paths.length ||
          op.globs?.length
        )
          return reject('read_syntax_15');
        filters = [
          {
            pattern: op.pattern ?? '',
            flags: op.flags ?? [],
            ...(op.kind === 'sort' ? { kind: 'sort' as const } : {}),
          },
          ...(following.filters ?? []),
        ];
        limit = following.limit;
      }
      break;
    }
    if (c.charCodeAt(0) < 32 || /[&<>$`\\(){}*?[\]~]/.test(c)) return reject('read_syntax_16');
    active = true;
    word += c;
  }
  if (quote) return reject('read_syntax_17');
  flush();
  if (!groups.at(-1)!.length) groups.pop();
  if (!groups.length || groups.length > 8) return reject('read_syntax_18');
  const operations: ReadPlan['operations'] = [];
  for (const words of groups) {
    const [executable, ...args] = words;
    if (executable === 'sort') {
      if (!depth || args.length > 1 || (args.length && args[0] !== '-u'))
        return reject('read_syntax_19');
      operations.push({ kind: 'sort', paths: [], flags: args });
      continue;
    }
    if (executable === 'git') {
      if (!(
        (args[0] === 'status' &&
          args.length <= 3 &&
          args
            .slice(1)
            .every((a) => ['--short', '--porcelain', '-sb', '-s', '-b', '--branch'].includes(a))) ||
        args.join(' ') === 'rev-parse --show-toplevel' ||
        args.join(' ') === 'diff --stat'
      ))
        return reject('read_syntax_20');
      operations.push({ kind: 'git', paths: [], flags: args });
      continue;
    }
    if (['pwd', '/bin/pwd'].includes(executable!) && !args.length) {
      operations.push({ kind: 'pwd', paths: [] });
      continue;
    }
    if (executable === 'rg') {
      const flags: string[] = [],
        globs: string[] = [],
        paths: string[] = [];
      let pattern: string | undefined,
        files = false;
      for (let a = 0; a < args.length; a++) {
        const value = args[a]!;
        if (value === '--files' && executable === 'rg') files = true;
        else if (value.startsWith('--glob=')) {
          if (value.length > 135) return reject('read_syntax_21');
          globs.push(value.slice(7));
        } else if (['-g', '--glob'].includes(value) && executable === 'rg') {
          if (!args[a + 1] || args[a + 1]!.length > 128) return reject('read_syntax_22');
          globs.push(args[++a]!);
        } else if (
          [
            '-n',
            '-i',
            '-F',
            '-l',
            '-H',
            '--no-heading',
            '--line-number',
            '--with-filename',
            '-S',
            '--smart-case',
          ].includes(value)
        )
          flags.push(value);
        else if (
          [
            '-A',
            '-B',
            '-C',
            '-m',
            '--context',
            '--after-context',
            '--before-context',
            '--max-count',
          ].includes(value)
        ) {
          const count = args[++a];
          if (
            !count ||
            !/^\d{1,5}$/.test(count) ||
            Number(count) > (['-m', '--max-count'].includes(value) ? 10000 : 1000)
          )
            return reject('read_numeric_flag');
          flags.push(value, count);
        } else if (/^-[niFlHS]*[ABCm]\d{1,5}$/.test(value)) {
          const match = /^-([niFlHS]*)([ABCm])(\d{1,5})$/.exec(value)!;
          if (Number(match[3]) > (match[2] === 'm' ? 10000 : 1000))
            return reject('read_numeric_flag');
          flags.push(...match[1]!.split('').map((c) => '-' + c), '-' + match[2], match[3]!);
        } else if (/^--(?:context|after-context|before-context|max-count)=\d{1,5}$/.test(value)) {
          const [flag, count] = value.split('=');
          if (Number(count) > (flag === '--max-count' ? 10000 : 1000))
            return reject('read_numeric_flag');
          flags.push(flag!, count!);
        } else if (/^-[niFlHS]{2,6}$/.test(value))
          flags.push(
            ...value
              .slice(1)
              .split('')
              .map((c) => '-' + c),
          );
        else if (value === '-e') {
          if (pattern || !args[a + 1]) return reject('read_syntax_23');
          pattern = args[++a];
        } else if (value === '--') continue;
        else if (value.startsWith('-')) return reject('read_syntax_24');
        else if (!files && pattern === undefined) pattern = value;
        else paths.push(value);
      }
      if (!files && (!pattern || pattern.length > 512)) return reject('read_syntax_25');
      if (paths.length > 32 || globs.length > 8) return reject('read_path_budget');
      for (const path of paths) {
        const full = resolve(directory, path),
          local = relative(cwd, full);
        if (full !== cwd && !full.startsWith(cwd + sep)) return reject('read_outside_workspace');
        if (
          local.split(/[\\/]/).some((segment) => segment.startsWith('.') && segment !== '.') &&
          !['.agent', '.agent/coding-principles.md'].includes(local)
        )
          return reject('read_hidden_path');
      }
      operations.push({
        kind: files ? 'list' : 'search',
        paths,
        ...(pattern !== undefined ? { pattern } : {}),
        flags,
        globs,
      });
      continue;
    }
    let kind: 'cat' | 'sed', paths: string[], start: number | undefined, end: number | undefined;
    if (['cat', '/bin/cat'].includes(executable!)) {
      kind = 'cat';
      paths = args[0] === '--' ? args.slice(1) : args;
    } else if (['sed', '/usr/bin/sed'].includes(executable!)) {
      const range = /^(\d+)(?:,(\d+))?p$/.exec(args[1] ?? '');
      if (args[0] !== '-n' || !range) return reject('read_syntax_27');
      start = Number(range[1]);
      end = Number(range[2] ?? range[1]);
      if (!start || end < start || end > 100000) return reject('read_syntax_28');
      kind = 'sed';
      paths = args[2] === '--' ? args.slice(3) : args.slice(2);
    } else return reject('read_syntax_29');
    if (!paths.length || paths.length > 32 || paths.some((p) => p.startsWith('-')))
      return reject('read_syntax_30');
    if (
      paths.some((p) => {
        const full = resolve(directory, p),
          local = relative(cwd, full);
        return (
          !full.startsWith(cwd + sep) ||
          (local.split(sep).some((s) => s.startsWith('.')) &&
            local !== '.agent/coding-principles.md') ||
          !/\.(?:tsx?|jsx?|mjs|cjs|json|md|ya?ml|css|scss|graphql|gql)$/.test(local)
        );
      })
    )
      return reject('read_syntax_31');
    operations.push({
      kind,
      paths,
      ...(start !== undefined && end !== undefined ? { start, end } : {}),
    });
  }
  if (operations.reduce((n, op) => n + op.paths.length, 0) > 64) return reject('read_syntax_32');
  return {
    directory,
    operations,
    ...(limit !== undefined ? { limit } : {}),
    ...(filters ? { filters } : {}),
  };
}

/** Fixed diagnostic labels only; never return command text, patterns or paths. */
export function sourceReadFeatures(input: Record<string, unknown>): string[] {
  const text =
    typeof (input.command ?? input.cmd) === 'string' ? String(input.command ?? input.cmd) : '';
  return Object.entries({
    double_quote_anchor: /"[^"\n]*\$"/.test(text),
    double_quote_escape: /"[^"\n]*\\/.test(text),
    ls: /(?:^|[;&|\s])ls(?:\s|$)/.test(text),
    find: /\bfind\b/.test(text),
    grep: /\bgrep\b/.test(text),
    awk: /\bawk\b/.test(text),
    newline: /\n/.test(text),
    sort: /\bsort\b/.test(text),
    uniq: /\buniq\b/.test(text),
    tail: /\btail\b/.test(text),
    cut: /\bcut\b/.test(text),
    xargs: /\bxargs\b/.test(text),
    rg_context: /(?:--context|--after-context|--before-context|\s-[ABC])/.test(text),
    rg_options:
      /(?:--type|--max-count|--hidden|--count|--follow|--stats|--color|\s-(?:a|v|m|t|c|o|P)\b)/.test(
        text,
      ),
    redirection: /(?:2>|2&|>\s*\/dev\/null)/.test(text),
    or_true: /\|\|\s*true/.test(text),
    pipe_sed: /\|\s*sed\b/.test(text),
    pipe_head: /\|\s*head\b/.test(text),
    glob_equals: /--glob=/.test(text),
    combined_flags: /\s-[niFlHS]{2,}\b/.test(text),
    smart_case: /\s-S\b|--smart-case/.test(text),
    cd: /\bcd\s/.test(text),
    printf: /\bprintf\s/.test(text),
    git: /\bgit\s/.test(text),
    line_numbers: /\bnl\s/.test(text),
    type_flag: /\s-t\w|--type/.test(text),
    hidden: /--hidden/.test(text),
    max_count: /--max-count|\s-m\s/.test(text),
    pipe_other: /\|/.test(text),
    env_override: input.env !== undefined,
    custom_shell: input.shell !== undefined,
  })
    .filter(([, active]) => active)
    .map(([label]) => label);
}
