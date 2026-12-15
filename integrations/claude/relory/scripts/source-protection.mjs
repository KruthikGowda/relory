import { createRequire as makeHookRequire } from 'node:module';
import { fileURLToPath as hookFileURLToPath } from 'node:url';
import { dirname as hookDirname } from 'node:path';
const require = makeHookRequire(import.meta.url);
const __filename = hookFileURLToPath(import.meta.url);
const __dirname = hookDirname(__filename);

// scripts/source-protection.ts
import { readFile as readFile2 } from "node:fs/promises";

// scripts/capture-provenance.ts
import { createHash as createHash2, randomUUID } from "node:crypto";
import { mkdir, lstat as lstat2, open as open2, readFile, readdir, rename, realpath as realpath2 } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve as resolve3, sep as sep3, dirname, basename } from "node:path";
import { execFile as execFile2 } from "node:child_process";
import { promisify as promisify2 } from "node:util";

// scripts/verified-source-read.ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { open, lstat, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import { resolve as resolve2, relative as relative2, sep as sep2 } from "node:path";
import { createHash } from "node:crypto";

// scripts/source-read-plan.ts
import { resolve, relative, sep } from "node:path";
function sourceReadPlan(cwd, input, depth = 0, onReject) {
  const reject = (code) => {
    onReject?.(code);
    return void 0;
  };
  if (depth > 3) return reject("read_syntax_01");
  const command = input.command ?? input.cmd;
  if (typeof command !== "string" || command.length > 8192) return reject("read_syntax_02");
  if (input.shell !== void 0 && !["/bin/sh", "/bin/bash", "/bin/zsh"].includes(String(input.shell)))
    return reject("read_syntax_03");
  if (input.env !== void 0) return reject("read_syntax_04");
  const directory = typeof input.workdir === "string" ? resolve(cwd, input.workdir) : cwd;
  if (directory !== cwd && !directory.startsWith(cwd + sep)) return reject("read_syntax_05");
  const parts = [];
  let partStart = 0, partQuote = "";
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (partQuote) {
      if (partQuote === '"' && c === "\\" && /[$`"\\]/.test(command[i + 1] ?? "")) {
        i++;
        continue;
      }
      if (c === partQuote) partQuote = "";
      continue;
    }
    if (c === "\\" && command[i + 1] === "'") {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      partQuote = c;
      continue;
    }
    if (c === ";" || c === "\n" || c === "&" && command[i + 1] === "&") {
      const part = command.slice(partStart, i).trim();
      if (!part) return reject("read_syntax_06");
      parts.push(part);
      if (c === "&") i++;
      partStart = i + 1;
    }
  }
  if (partQuote) return reject("read_syntax_07");
  if (parts.length) {
    const last = command.slice(partStart).trim();
    if (last) parts.push(last);
    if (parts.length > 8) return reject("read_syntax_08");
    const operations2 = [];
    for (const part of parts) {
      const parsed = sourceReadPlan(
        cwd,
        { ...input, command: part, cmd: void 0 },
        depth,
        onReject
      );
      if (!parsed) return reject("read_syntax_09");
      const ops = parsed.operations.map((op) => ({ ...op }));
      const lastOp = ops.at(-1);
      if (parsed.filters) lastOp.filters = parsed.filters;
      if (parsed.limit !== void 0) lastOp.limit = parsed.limit;
      operations2.push(...ops);
    }
    if (operations2.length > 8 || operations2.reduce((n, op) => n + op.paths.length, 0) > 64)
      return reject("read_syntax_10");
    return { directory, operations: operations2 };
  }
  const groups = [[]];
  let word = "", quote = "", active = false, limit, filters;
  const flush = () => {
    if (active) groups.at(-1).push(word);
    word = "";
    active = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) {
        quote = "";
        continue;
      }
      if (quote === '"') {
        if (c === "`" || c === "$" && (/[A-Za-z0-9_({#?*!@$-]/.test(command[i + 1] ?? "") || command[i + 1] === "["))
          return reject("read_syntax_11");
        if (c === "\\" && /[$`"\\]/.test(command[i + 1] ?? "")) {
          word += command[++i];
          continue;
        }
      }
      if (c === "\n" || c === "\r" || c === "\0") return reject("read_syntax_12");
      word += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      active = true;
      continue;
    }
    if (c === "\\" && command[i + 1] === "'") {
      word += "'";
      active = true;
      i++;
      continue;
    }
    if (!active && c === "2") {
      const discard = /^2>\s*\/dev\/null(?=\s|$|\||&|;)/.exec(command.slice(i));
      if (discard) {
        i += discard[0].length - 1;
        continue;
      }
    }
    if (c === ";" || c === "\n" || c === "&" && command[i + 1] === "&") {
      flush();
      if (!groups.at(-1).length) return reject("read_syntax_13");
      groups.push([]);
      if (c === "&") i++;
      continue;
    }
    if (/\s/.test(c)) {
      flush();
      continue;
    }
    if (c === "|") {
      if (/^\|\|\s*true\s*$/.test(command.slice(i))) break;
      const head = /^\|\s*head\s+(?:-n\s*|-)?(\d+)\s*$/.exec(command.slice(i));
      const sed = /^\|\s*sed\s+-n\s+(['"]?)1,(\d+)p\1\s*$/.exec(command.slice(i));
      if (head || sed) {
        limit = Number(head?.[1] ?? sed?.[2]);
        if (limit < 1 || limit > 1e4) return reject("read_syntax_14");
      } else {
        const following = sourceReadPlan(
          cwd,
          { command: command.slice(i + 1).trim() },
          depth + 1,
          onReject
        );
        const op = following?.operations[0];
        if (!following || !op || following.operations.length !== 1 || !["search", "sort"].includes(op?.kind ?? "") || op.paths.length || op.globs?.length)
          return reject("read_syntax_15");
        filters = [
          {
            pattern: op.pattern ?? "",
            flags: op.flags ?? [],
            ...op.kind === "sort" ? { kind: "sort" } : {}
          },
          ...following.filters ?? []
        ];
        limit = following.limit;
      }
      break;
    }
    if (c.charCodeAt(0) < 32 || /[&<>$`\\(){}*?[\]~]/.test(c)) return reject("read_syntax_16");
    active = true;
    word += c;
  }
  if (quote) return reject("read_syntax_17");
  flush();
  if (!groups.at(-1).length) groups.pop();
  if (!groups.length || groups.length > 8) return reject("read_syntax_18");
  const operations = [];
  for (const words of groups) {
    const [executable, ...args] = words;
    if (executable === "sort") {
      if (!depth || args.length > 1 || args.length && args[0] !== "-u")
        return reject("read_syntax_19");
      operations.push({ kind: "sort", paths: [], flags: args });
      continue;
    }
    if (executable === "git") {
      if (!(args[0] === "status" && args.length <= 3 && args.slice(1).every((a) => ["--short", "--porcelain", "-sb", "-s", "-b", "--branch"].includes(a)) || args.join(" ") === "rev-parse --show-toplevel" || args.join(" ") === "diff --stat"))
        return reject("read_syntax_20");
      operations.push({ kind: "git", paths: [], flags: args });
      continue;
    }
    if (["pwd", "/bin/pwd"].includes(executable) && !args.length) {
      operations.push({ kind: "pwd", paths: [] });
      continue;
    }
    if (executable === "rg") {
      const flags = [], globs = [], paths2 = [];
      let pattern, files = false;
      for (let a = 0; a < args.length; a++) {
        const value = args[a];
        if (value === "--files" && executable === "rg") files = true;
        else if (value.startsWith("--glob=")) {
          if (value.length > 135) return reject("read_syntax_21");
          globs.push(value.slice(7));
        } else if (["-g", "--glob"].includes(value) && executable === "rg") {
          if (!args[a + 1] || args[a + 1].length > 128) return reject("read_syntax_22");
          globs.push(args[++a]);
        } else if ([
          "-n",
          "-i",
          "-F",
          "-l",
          "-H",
          "--no-heading",
          "--line-number",
          "--with-filename",
          "-S",
          "--smart-case"
        ].includes(value))
          flags.push(value);
        else if ([
          "-A",
          "-B",
          "-C",
          "-m",
          "--context",
          "--after-context",
          "--before-context",
          "--max-count"
        ].includes(value)) {
          const count = args[++a];
          if (!count || !/^\d{1,5}$/.test(count) || Number(count) > (["-m", "--max-count"].includes(value) ? 1e4 : 1e3))
            return reject("read_numeric_flag");
          flags.push(value, count);
        } else if (/^-[niFlHS]*[ABCm]\d{1,5}$/.test(value)) {
          const match = /^-([niFlHS]*)([ABCm])(\d{1,5})$/.exec(value);
          if (Number(match[3]) > (match[2] === "m" ? 1e4 : 1e3))
            return reject("read_numeric_flag");
          flags.push(...match[1].split("").map((c) => "-" + c), "-" + match[2], match[3]);
        } else if (/^--(?:context|after-context|before-context|max-count)=\d{1,5}$/.test(value)) {
          const [flag, count] = value.split("=");
          if (Number(count) > (flag === "--max-count" ? 1e4 : 1e3))
            return reject("read_numeric_flag");
          flags.push(flag, count);
        } else if (/^-[niFlHS]{2,6}$/.test(value))
          flags.push(
            ...value.slice(1).split("").map((c) => "-" + c)
          );
        else if (value === "-e") {
          if (pattern || !args[a + 1]) return reject("read_syntax_23");
          pattern = args[++a];
        } else if (value === "--") continue;
        else if (value.startsWith("-")) return reject("read_syntax_24");
        else if (!files && pattern === void 0) pattern = value;
        else paths2.push(value);
      }
      if (!files && (!pattern || pattern.length > 512)) return reject("read_syntax_25");
      if (paths2.length > 32 || globs.length > 8) return reject("read_path_budget");
      for (const path of paths2) {
        const full = resolve(directory, path), local = relative(cwd, full);
        if (full !== cwd && !full.startsWith(cwd + sep)) return reject("read_outside_workspace");
        if (local.split(/[\\/]/).some((segment) => segment.startsWith(".") && segment !== ".") && ![".agent", ".agent/coding-principles.md"].includes(local))
          return reject("read_hidden_path");
      }
      operations.push({
        kind: files ? "list" : "search",
        paths: paths2,
        ...pattern !== void 0 ? { pattern } : {},
        flags,
        globs
      });
      continue;
    }
    let kind, paths, start, end;
    if (["cat", "/bin/cat"].includes(executable)) {
      kind = "cat";
      paths = args[0] === "--" ? args.slice(1) : args;
    } else if (["sed", "/usr/bin/sed"].includes(executable)) {
      const range = /^(\d+)(?:,(\d+))?p$/.exec(args[1] ?? "");
      if (args[0] !== "-n" || !range) return reject("read_syntax_27");
      start = Number(range[1]);
      end = Number(range[2] ?? range[1]);
      if (!start || end < start || end > 1e5) return reject("read_syntax_28");
      kind = "sed";
      paths = args[2] === "--" ? args.slice(3) : args.slice(2);
    } else return reject("read_syntax_29");
    if (!paths.length || paths.length > 32 || paths.some((p) => p.startsWith("-")))
      return reject("read_syntax_30");
    if (paths.some((p) => {
      const full = resolve(directory, p), local = relative(cwd, full);
      return !full.startsWith(cwd + sep) || local.split(sep).some((s) => s.startsWith(".")) && local !== ".agent/coding-principles.md" || !/\.(?:tsx?|jsx?|mjs|cjs|json|md|ya?ml|css|scss|graphql|gql)$/.test(local);
    }))
      return reject("read_syntax_31");
    operations.push({
      kind,
      paths,
      ...start !== void 0 && end !== void 0 ? { start, end } : {}
    });
  }
  if (operations.reduce((n, op) => n + op.paths.length, 0) > 64) return reject("read_syntax_32");
  return {
    directory,
    operations,
    ...limit !== void 0 ? { limit } : {},
    ...filters ? { filters } : {}
  };
}
function sourceReadFeatures(input) {
  const text = typeof (input.command ?? input.cmd) === "string" ? String(input.command ?? input.cmd) : "";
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
    rg_options: /(?:--type|--max-count|--hidden|--count|--follow|--stats|--color|\s-(?:a|v|m|t|c|o|P)\b)/.test(
      text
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
    env_override: input.env !== void 0,
    custom_shell: input.shell !== void 0
  }).filter(([, active]) => active).map(([label]) => label);
}

// scripts/verified-source-read.ts
var run = promisify(execFile);
async function safePath(root, target) {
  if (await realpath(root) !== root || target !== root && !target.startsWith(root + sep2))
    throw Error("Unverified source");
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory() || rootInfo.uid !== process.getuid?.() || rootInfo.mode & 18)
    throw Error("Unverified source");
  let part = root;
  for (const segment of relative2(root, target).split(sep2)) {
    part = resolve2(part, segment);
    const s = await lstat(part);
    if (s.isSymbolicLink() || s.uid !== process.getuid?.() || s.mode & 18)
      throw Error("Unverified source");
  }
  if (await realpath(target) !== target) throw Error("Unverified source");
}
async function executeSourceRead(root, plan, baseline, validateOnly = false) {
  if (!plan || !Array.isArray(plan.operations) || plan.operations.length > 8)
    throw Error("Invalid read plan");
  const literal = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
  const command = plan.operations.map((op) => {
    if (!Array.isArray(op.paths) || op.paths.some((p) => typeof p !== "string" || /['\n\r]/.test(p)))
      throw Error("Invalid read plan");
    const command2 = op.kind === "git" ? "git " + op.flags.join(" ") : op.kind === "search" || op.kind === "list" ? [
      "rg",
      ...op.kind === "list" ? ["--files"] : op.flags ?? [],
      ...(op.globs ?? []).flatMap((g) => ["-g", literal(g)]),
      ...op.kind === "search" ? ["-e", literal(op.pattern)] : [],
      ...op.paths.map(literal)
    ].join(" ") : op.kind === "pwd" ? "pwd" : op.kind === "cat" ? "cat -- " + op.paths.map(literal).join(" ") : op.kind === "sed" ? `sed -n '${op.start},${op.end}p' -- ` + op.paths.map(literal).join(" ") : "";
    return command2 + (op.filters ?? []).map(
      (filter) => filter.kind === "sort" ? " | sort " + filter.flags.join(" ") : " | rg " + filter.flags.join(" ") + " -e " + literal(filter.pattern)
    ).join("") + (op.limit !== void 0 ? ` | head -n ${op.limit}` : "");
  }).join(" && ") + (plan.filters ?? []).map(
    (filter) => filter.kind === "sort" ? " | sort " + filter.flags.join(" ") : " | rg " + filter.flags.join(" ") + " -e " + literal(filter.pattern)
  ).join("") + (plan.limit !== void 0 ? ` | head -n ${plan.limit}` : "");
  const checked = sourceReadPlan(root, { command, workdir: plan.directory });
  if (!checked || JSON.stringify(checked) !== JSON.stringify(plan))
    throw Error("Invalid read plan");
  await safePath(root, plan.directory);
  const operationPaths = [];
  const eligible = (p) => (!p.split("/").some((s) => s.startsWith(".")) || p === ".agent/coding-principles.md") && /\.(?:tsx?|jsx?|mjs|cjs|json|md|ya?ml|css|scss|graphql|gql)$/.test(p);
  for (const op of plan.operations) {
    if (op.kind !== "search" && op.kind !== "list") {
      operationPaths.push(op.paths.map((p) => relative2(root, resolve2(plan.directory, p))));
      continue;
    }
    const roots = op.paths.length ? op.paths.map((p) => relative2(root, resolve2(plan.directory, p))) : [relative2(root, plan.directory) || "."];
    const listed = await run(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        ...roots
      ],
      { cwd: root, timeout: 700, maxBuffer: 1024 * 1024 }
    );
    let selected = [...new Set(listed.stdout.split("\0").filter(Boolean))].filter(eligible);
    const matches = (path, raw) => {
      const escaped = raw.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
      return new RegExp("^" + (raw.includes("/") ? "" : "(?:.*/)?") + escaped + "$").test(path);
    };
    const positives = (op.globs ?? []).filter((g) => !g.startsWith("!"));
    const negatives = (op.globs ?? []).filter((g) => g.startsWith("!")).map((g) => g.slice(1));
    selected = selected.filter(
      (path) => (!positives.length || positives.some((g) => matches(path, g))) && !negatives.some((g) => matches(path, g))
    );
    if (selected.length > (op.kind === "list" ? 2e4 : 256)) throw Error("Read budget exceeded");
    operationPaths.push(selected.sort());
  }
  const paths = [
    ...new Set(
      operationPaths.flatMap((paths2, i) => plan.operations[i].kind === "list" ? [] : paths2)
    )
  ];
  const gitRoot = await run(
    "git",
    ["--no-optional-locks", "-c", "core.fsmonitor=false", "rev-parse", "--show-toplevel"],
    { cwd: root, timeout: 700, maxBuffer: 4096 }
  );
  if (await realpath(gitRoot.stdout.trim()) !== root) throw Error("Unverified repository");
  const untracked = /* @__PURE__ */ new Set();
  if (paths.length) {
    const tracked = await run(
      "git",
      [
        "--no-optional-locks",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.hooksPath=/dev/null",
        "ls-files",
        "--stage",
        "-z",
        "--",
        ...paths
      ],
      { cwd: root, timeout: 700, maxBuffer: 65536 }
    );
    const verified = new Set(
      tracked.stdout.split("\0").filter(Boolean).flatMap((line) => /^100(?:644|755) [a-f0-9]{40,64} 0\t(.+)$/.exec(line)?.slice(1) ?? [])
    );
    for (const path of paths) if (!verified.has(path)) untracked.add(path);
    if (untracked.size && (!baseline || baseline.failed || baseline.root_hash !== createHash("sha256").update(JSON.stringify({ root })).digest("hex")))
      throw Error("Untracked source");
  }
  const text = /* @__PURE__ */ new Map();
  let total = 0;
  for (const path of paths) {
    const target = resolve2(root, path);
    await safePath(root, target);
    const h = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await h.stat();
      if (!before.isFile() || before.nlink !== 1 || before.size > 512 * 1024 || before.uid !== process.getuid?.())
        throw Error("Unverified source");
      total += before.size;
      if (total > 2 * 1024 * 1024) throw Error("Read budget exceeded");
      const bytes = Buffer.alloc(before.size + 1);
      let count = 0;
      while (count < bytes.length) {
        const r = await h.read(bytes, count, bytes.length - count, count);
        if (!r.bytesRead) break;
        count += r.bytesRead;
      }
      const after = await h.stat(), current = await lstat(target);
      await safePath(root, target);
      if (count !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || current.dev !== after.dev || current.ino !== after.ino)
        throw Error("Source changed");
      const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, count));
      if (untracked.has(path)) {
        const pathHash = createHash("sha256").update(JSON.stringify({ path })).digest("hex");
        const bodyHash = createHash("sha256").update(JSON.stringify({ text: body })).digest("hex");
        if (baseline?.modified?.[pathHash] !== bodyHash)
          throw Error("Source outside task baseline");
      }
      text.set(path, body);
    } finally {
      await h.close();
    }
  }
  if (validateOnly) return "";
  const output = [];
  const operationStarts = [];
  for (let i = 0; i < plan.operations.length; i++) {
    operationStarts.push(output.length);
    const op = plan.operations[i];
    if (op.kind === "list") {
      output.push(operationPaths[i].join("\n") + (operationPaths[i].length ? "\n" : ""));
      continue;
    }
    if (op.kind === "pwd") {
      output.push(plan.directory + "\n");
      continue;
    }
    if (op.kind === "git") {
      const flags = op.flags[0] === "diff" ? ["diff", "--no-ext-diff", "--no-textconv", "--stat"] : op.flags;
      const r = await run(
        "git",
        [
          "--no-optional-locks",
          "--no-pager",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...flags
        ],
        { cwd: root, timeout: 700, maxBuffer: 512 * 1024 }
      );
      output.push(r.stdout);
      continue;
    }
    if (op.kind === "search") {
      for (const path of operationPaths[i]) {
        const args = [
          "--no-config",
          ...(op.flags ?? []).filter((f) => !["-H", "--with-filename", "-l"].includes(f)),
          "-e",
          op.pattern,
          "--"
        ];
        const pending = run("rg", args, { cwd: root, timeout: 700, maxBuffer: 512 * 1024 });
        pending.child.stdin?.on("error", () => void 0);
        pending.child.stdin?.end(text.get(path));
        try {
          const r = await pending;
          output.push(
            op.flags?.includes("-l") ? path + "\n" : operationPaths[i].length > 1 || op.flags?.some((f) => ["-H", "--with-filename"].includes(f)) ? r.stdout.split("\n").filter(Boolean).map((line) => path + ":" + line).join("\n") + (r.stdout ? "\n" : "") : r.stdout
          );
        } catch (e) {
          if (e.code !== 1) throw e;
        }
      }
      continue;
    }
    const body = operationPaths[i].map((p) => text.get(p)).join("");
    if (op.kind === "cat") {
      output.push(body);
      continue;
    }
    const lines = body.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    output.push(lines.slice(op.start - 1, op.end).join(""));
  }
  const results = [];
  for (let i = 0; i < plan.operations.length; i++) {
    const op = plan.operations[i], last = i === plan.operations.length - 1;
    let result = output.slice(operationStarts[i], operationStarts[i + 1]).join("");
    for (const filter of [...op.filters ?? [], ...last ? plan.filters ?? [] : []]) {
      if (filter.kind === "sort") {
        const lines = result.split("\n");
        if (lines.at(-1) === "") lines.pop();
        lines.sort();
        result = (filter.flags.includes("-u") ? [...new Set(lines)] : lines).join("\n") + (lines.length ? "\n" : "");
        continue;
      }
      const pending = run("rg", ["--no-config", ...filter.flags, "-e", filter.pattern, "--"], {
        cwd: root,
        timeout: 700,
        maxBuffer: 2 * 1024 * 1024
      });
      pending.child.stdin?.on("error", () => void 0);
      pending.child.stdin?.end(result);
      try {
        result = (await pending).stdout;
      } catch (e) {
        if (e.code !== 1) throw e;
        result = "";
      }
    }
    const limit = op.limit ?? (last ? plan.limit : void 0);
    results.push(
      limit === void 0 ? result : (result.match(/[^\n]*\n|[^\n]+$/g) ?? []).slice(0, limit).join("")
    );
  }
  return results.join("");
}

// scripts/capture-provenance.ts
var run2 = promisify2(execFile2);
async function syncParent(path) {
  const directory = await open2(dirname(path), "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}
async function localPath(cwd, path, allowMissing = false, policyRead = false) {
  const full = resolve3(cwd, path);
  if (!full.startsWith(cwd + sep3) || await realpath2(cwd) !== cwd || !(policyRead && full.slice(cwd.length + 1) === ".agent/coding-principles.md") && full.slice(cwd.length + 1).split(sep3).some((p) => p.startsWith(".")))
    return false;
  let current = cwd;
  for (const part of full.slice(cwd.length + 1).split(sep3)) {
    current = resolve3(current, part);
    try {
      const s = await lstat2(current);
      if (s.isSymbolicLink() || s.uid !== process.getuid?.() || s.isFile() && s.nlink !== 1)
        return false;
    } catch (e) {
      if (e.code === "ENOENT" && allowMissing) return true;
      return false;
    }
  }
  return true;
}
async function location(host, create = true, privateBase = join(homedir(), ".relory")) {
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(host.session) || !["claude", "codex", "pi"].includes(host.harness) || resolve3(host.cwd) !== host.cwd)
    throw Error("Invalid capture identity");
  const base = privateBase;
  if (create) await mkdir(base, { recursive: true, mode: 448 });
  const folder = join(base, "capture-provenance");
  if (create) await mkdir(folder, { recursive: true, mode: 448 });
  for (const path of [base, folder]) {
    const s = await lstat2(path);
    if (s.isSymbolicLink() || !s.isDirectory() || s.uid !== process.getuid?.() || s.mode & 63)
      throw Error("Unsafe provenance store");
  }
  return join(
    folder,
    createHash2("sha256").update(JSON.stringify([host.harness, host.session, host.cwd])).digest("hex") + ".json"
  );
}
async function state(path) {
  const s = await lstat2(path);
  if (s.isSymbolicLink() || !s.isFile() || s.uid !== process.getuid?.() || s.mode & 63 || s.size > 1024)
    throw Error("Unsafe provenance marker");
  const v = JSON.parse(await readFile(path, "utf8"));
  if (v.version !== 1 || typeof v.held !== "boolean") throw Error("Invalid provenance marker");
  return v;
}
async function initializeCaptureProvenance(host, held = false) {
  const path = await location(host);
  let prior;
  try {
    prior = await state(path);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (!prior) {
    try {
      const h = await open2(path, "wx", 384);
      try {
        await h.writeFile(JSON.stringify({ version: 1, held: false }));
        await h.sync();
      } finally {
        await h.close();
      }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
  if (held) {
    try {
      const h = await open2(path + ".held", "wx", 384);
      try {
        await h.sync();
      } finally {
        await h.close();
      }
      await syncParent(path);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}
async function prepareSourceRead(host, input) {
  let syntax;
  const plan = sourceReadPlan(host.cwd, input, 0, (code) => {
    syntax ??= code;
  });
  if (!plan) {
    try {
      const file = await open2(await location(host) + ".diagnostic", "wx", 384);
      try {
        await file.writeFile(
          JSON.stringify({
            reason: "unverified_local_read",
            features: sourceReadFeatures(input),
            check: syntax ?? "unsupported_grammar"
          })
        );
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    return;
  }
  try {
    await executeSourceRead(host.cwd, plan, await sourceBaseline(host), true);
  } catch (error) {
    if (error.code !== "ENOENT") {
      await initializeCaptureProvenance(host, true);
      const known = /* @__PURE__ */ new Map([
        ["Read budget exceeded", "read_budget"],
        ["Invalid read plan", "invalid_plan"],
        ["Unverified source", "source_boundary"],
        ["Untracked source", "untracked_source"],
        ["Unverified repository", "repository_boundary"],
        ["Source outside task baseline", "baseline_changed"],
        ["Source changed", "source_changed"]
      ]);
      try {
        const file = await open2(await location(host) + ".diagnostic", "wx", 384);
        try {
          await file.writeFile(
            JSON.stringify({
              reason: "unverified_local_read",
              features: sourceReadFeatures(input),
              check: known.get(error.message) ?? {
                ETIMEDOUT: "read_timeout",
                ENOBUFS: "read_buffer",
                EACCES: "read_permission"
              }[String(error.code)] ?? ([1, 2, 128].includes(Number(error.code)) ? "read_exit_" + Number(error.code) : "read_unavailable")
            })
          );
          await file.sync();
        } finally {
          await file.close();
        }
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      return;
    }
  }
  const path = await location(host), nonce = randomUUID(), digest = createHash2("sha256").update(JSON.stringify(plan)).digest("hex");
  const pending = path + ".permit." + nonce;
  const h = await open2(pending, "wx", 384);
  try {
    await h.writeFile(digest);
    await h.sync();
  } finally {
    await h.close();
  }
  return { host, plan, nonce };
}
async function completeSourceRead(request) {
  if (!/^[a-f0-9-]{36}$/.test(request.nonce)) throw Error("Invalid read identity");
  const path = await location(request.host, false) + ".permit." + request.nonce;
  const s = await lstat2(path);
  if (!s.isFile() || s.isSymbolicLink() || s.uid !== process.getuid?.() || s.mode & 63 || s.size !== 64 || Date.now() - s.mtimeMs > 3e5 || s.mtimeMs > Date.now() + 1e3)
    throw Error("Invalid read binding");
  if (await readFile(path, "utf8") !== createHash2("sha256").update(JSON.stringify(request.plan)).digest("hex"))
    throw Error("Invalid read binding");
  const text = await executeSourceRead(
    request.host.cwd,
    request.plan,
    await sourceBaseline(request.host, false)
  );
  return text;
}
async function sourceBaseline(host, create = true) {
  try {
    const file = await location(host, create) + ".baseline";
    const info = await lstat2(file);
    if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 63 || info.size > 32768)
      throw Error("Invalid source baseline");
    return JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
}
async function observeCaptureTool(host, name, input) {
  if (typeof name !== "string") {
    await initializeCaptureProvenance(host, true);
    return;
  }
  const obj = input && typeof input === "object" ? input : {};
  const relory = /^(?:mcp__relory__|mcp__organization_context_pilot__|mcp__plugin_relory_relory__)/.test(name);
  if (relory) {
    if (obj.describe === true || ["propose_context", "manage_work", "pre_edit_check", "checkpoint"].includes(
      String(obj.operation)
    ) || /__(?:propose_context|pre_edit_check|manage_work)$/.test(name))
      return;
    await initializeCaptureProvenance(host, true);
    return;
  }
  if (["Edit", "Write", "edit", "write", "apply_patch"].includes(name)) {
    const path = obj.file_path ?? obj.path;
    if (typeof path === "string") {
      const full = resolve3(host.cwd, path);
      if (await localPath(host.cwd, full, true)) return;
    }
    if (name === "apply_patch") {
      const patch = typeof input === "string" ? input : String(obj.command ?? obj.input ?? obj.patch ?? "");
      const paths = [
        ...patch.matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)
      ].map((m) => m[1]);
      if (paths.length && (await Promise.all(paths.map((p) => localPath(host.cwd, p, true)))).every(Boolean))
        return;
    }
  }
  if (["Read", "read", "read_file"].includes(name)) {
    const path = obj.file_path ?? obj.path;
    if (typeof path === "string") {
      const full = resolve3(host.cwd, path), relative3 = full.slice(host.cwd.length + 1);
      if (await localPath(host.cwd, full, false, true) && (!relative3.split(/[\\/]/).some((p) => p.startsWith(".")) || relative3 === ".agent/coding-principles.md") && !/\.(?:key|pem|env)$/i.test(relative3)) {
        if (["AGENTS.md", "CLAUDE.md", "README.md"].includes(relative3)) return;
        try {
          await run2(
            "git",
            [
              "--no-optional-locks",
              "-c",
              "core.fsmonitor=false",
              "ls-files",
              "--error-unmatch",
              "--",
              relative3
            ],
            { cwd: host.cwd, timeout: 500, maxBuffer: 4096 }
          );
          return;
        } catch {
        }
      }
    }
  }
  await initializeCaptureProvenance(host, true);
  if (["Bash", "bash", "exec_command"].includes(name)) {
    try {
      const file = await open2(await location(host) + ".diagnostic", "wx", 384);
      try {
        await file.writeFile(
          JSON.stringify({
            reason: "unverified_local_read",
            features: sourceReadFeatures(obj),
            check: "unsupported_grammar"
          })
        );
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

// scripts/source-protection.ts
import { fileURLToPath } from "node:url";

// scripts/native-edit-tools.ts
var nativeEditTool = (name) => typeof name === "string" && ["apply_patch", "Edit", "Write"].includes(name);

// scripts/source-protection.ts
if (process.argv[2] === "--verified-read") {
  try {
    const raw = process.argv[3] ?? "";
    if (raw.length > 32768) throw Error("Oversized read");
    process.stdout.write(
      await completeSourceRead(JSON.parse(Buffer.from(raw, "base64url").toString("utf8")))
    );
  } catch {
    process.stderr.write("Verified local source read unavailable.\n");
    process.exitCode = 1;
  }
} else {
  const plugin = process.argv[2] === "plugin", codexPlugin = process.argv[2] === "codex-plugin", harness = plugin ? "claude" : codexPlugin ? "codex" : process.argv[2];
  try {
    let bytes = 0;
    const chunks = [];
    for await (const c of process.stdin) {
      const b = Buffer.from(c);
      bytes += b.length;
      if (bytes > 1024 * 1024) throw Error("Oversized hook");
      chunks.push(b);
    }
    const raw = Buffer.concat(chunks).toString("utf8"), event = JSON.parse(raw);
    if (!["claude", "codex", "pi"].includes(harness ?? "") || event.hook_event_name !== "PreToolUse")
      throw Error("Invalid source event");
    const relory = /^(?:mcp__relory__|mcp__organization_context_pilot__|mcp__plugin_relory_relory__)/.test(
      event.tool_name ?? ""
    );
    const identity = {
      harness,
      session: event.session_id,
      cwd: event.cwd
    };
    const verified = ["Bash", "bash", "exec_command"].includes(event.tool_name) ? await prepareSourceRead(identity, event.tool_input ?? {}) : void 0;
    if (verified) {
      const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
      const command = [
        process.execPath,
        fileURLToPath(import.meta.url),
        "--verified-read",
        Buffer.from(JSON.stringify(verified)).toString("base64url")
      ].map(quote).join(" ");
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "allow",
            updatedInput: {
              ...event.tool_input,
              ...event.tool_name === "exec_command" ? { cmd: command, login: false } : { command }
            }
          }
        })
      );
    } else {
      await observeCaptureTool(
        {
          harness,
          session: event.session_id,
          cwd: event.cwd
        },
        event.tool_name,
        event.tool_input
      );
      if (relory || harness === "codex" && nativeEditTool(event.tool_name)) {
        if (plugin) {
          const backend = await import(new URL("./runtime.mjs", import.meta.url).href);
          const approved = JSON.parse(
            await readFile2(new URL("./approved-endpoints.json", import.meta.url), "utf8")
          );
          const output = await backend.runPluginHook("guard", raw, process.env, approved);
          process.stdout.write(output ?? "{}");
        } else {
          try {
            const result = codexPlugin ? await (await import(new URL("./runtime.mjs", import.meta.url).href)).runNativePlugin(raw) : await (await import(new URL("./native-memory.mjs", import.meta.url).href)).runConfiguredNativeMemory(raw, harness, process.argv[3]);
            process.stdout.write(JSON.stringify(result));
          } catch (error) {
            if (relory) throw error;
            process.stdout.write(
              JSON.stringify({
                systemMessage: "Relory automatic path coordination is unconfirmed. Preserve peer edits and continue only independent work; native hooks check subsequent edits automatically."
              })
            );
          }
        }
      } else process.stdout.write("{}");
    }
  } catch {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Relory source provenance protection is unavailable; repair the hook configuration before retrying."
        }
      })
    );
  }
}
