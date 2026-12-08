/** Operator-only local evaluation. Runs existing harnesses with their inspected native configs. */
import { spawn } from 'node:child_process';
import { realpath, mkdir, writeFile, lstat } from 'node:fs/promises';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { readPrivateFile, assertPrivateDirectory } from '../packages/security/src/index.js';
import { summarizeHarness } from './trial-metrics.js';
import { nativeLifecycleBootstrap, nativePilotServerName } from './native-lifecycle-settings.js';
const jobSchema = z
  .object({
    name: z.string().regex(/^[a-z0-9-]{1,60}$/),
    harness: z.enum(['codex', 'claude']),
    cwd: z.string(),
    prompt: z.string().min(1).max(8000),
    credential: z.string().optional(),
    workflow_start: z.boolean().default(false),
    native_lifecycle: z.boolean().default(false),
    reference_directories: z.array(z.string()).max(2).default([]),
    timeout_seconds: z.number().int().min(30).max(900).default(600),
  })
  .strict();
const configSchema = z
  .object({
    workspace_root: z.string(),
    output_directory: z.string(),
    jobs: z.array(jobSchema).min(1).max(3),
  })
  .strict();
let config: z.infer<typeof configSchema>;
try {
  config = configSchema.parse(
    JSON.parse((await readPrivateFile(resolve(process.argv[2] ?? ''), 32768)).toString('utf8')),
  );
} catch {
  throw new Error('Invalid or non-private trial manifest; contents withheld');
}
const root = await realpath(config.workspace_root);
const output = resolve(config.output_directory);
await mkdir(output, { mode: 0o700, recursive: true });
await assertPrivateDirectory(output);
const outputPath = await realpath(output);
const outputRelative = relative(root, outputPath);
if (!outputRelative || (!outputRelative.startsWith('..') && !isAbsolute(outputRelative)))
  throw new Error('Private trial output must be outside coding workspaces');
const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
const environment = Object.fromEntries(
  ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'USER', 'LOGNAME', 'SHELL'].flatMap((k) =>
    process.env[k] ? [[k, process.env[k]!]] : [],
  ),
);
// In particular, do not pass operator database credentials or application .env variables to models.
const helper = resolve('scripts/claude-auth-headers.mjs');
const run = async (job: z.infer<typeof jobSchema>) => {
  const cwd = await realpath(job.cwd);
  const rel = relative(root, cwd);
  if (!rel || rel.startsWith('..') || isAbsolute(rel))
    throw new Error('Trial workspace must be a child of the explicit trial root');
  if ((await lstat(join(cwd, '.git'))).isSymbolicLink())
    throw new Error('Use isolated trial repositories');
  const args: string[] = [];
  let token = '';
  let url = '';
  let command = '';
  let prompt = job.prompt;
  let activationMs = 0;
  const serverName = job.native_lifecycle
    ? nativePilotServerName(
        (await readPrivateFile(join(cwd, '.codex/config.toml'), 8192)).toString('utf8'),
      )
    : 'context';
  if (job.credential) {
    const file = await realpath(job.credential);
    const credentialRelative = relative(root, file);
    if (
      !credentialRelative ||
      (!credentialRelative.startsWith('..') && !isAbsolute(credentialRelative))
    )
      throw new Error('Keep trial credentials outside coding workspaces');
    const credential = JSON.parse((await readPrivateFile(file, 8192)).toString());
    token = z
      .string()
      .regex(/^ctx_[A-Za-z0-9_-]{43}$/)
      .parse(credential.token);
    const endpoint = new URL(z.string().parse(credential.mcp_url));
    if (
      endpoint.protocol !== 'http:' ||
      endpoint.hostname !== '127.0.0.1' ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      !/^\/mcp\/projects\/[a-f0-9-]{36}$/.test(endpoint.pathname)
    )
      throw new Error('Trial requires a pinned loopback MCP endpoint');
    if (Date.parse(credential.expires_at) <= Date.now() + job.timeout_seconds * 1000)
      throw new Error('Trial credential expires too soon');
    url = endpoint.href;
    command = [process.execPath, helper, file].map(quote).join(' ');
  }
  if (job.workflow_start) {
    if (!token) throw new Error('The optional MCP start prompt requires a connection');
    const began = performance.now();
    const client = new Client({ name: 'local-trial-prompt-selection', version: '1' });
    try {
      await client.connect(
        new StreamableHTTPClientTransport(new URL(url), {
          requestInit: { headers: { Authorization: `Bearer ${token}` } },
        }),
      );
      const selected = await client.getPrompt({ name: 'start' });
      const content = selected.messages.map((m) => m.content);
      if (content.length !== 1 || content[0]?.type !== 'text' || content[0].text.length > 2000)
        throw new Error('Unexpected server prompt');
      prompt = `Selected MCP start prompt from the connected server:\n${content[0].text}\n\nCoding task:\n${job.prompt}`;
    } finally {
      await client.close();
    }
    activationMs = Math.round(performance.now() - began);
  }
  if (job.harness === 'codex') {
    args.push(
      'exec',
      ...(job.native_lifecycle ? [] : ['--ignore-user-config']),
      '--ephemeral',
      '--strict-config',
      '--skip-git-repo-check',
      '--sandbox',
      'workspace-write',
      '-C',
      cwd,
      '-c',
      `projects.${JSON.stringify(cwd)}.trust_level="trusted"`,
    );
    if (token)
      args.push(
        '-c',
        `mcp_servers.${serverName}.url=${JSON.stringify(url)}`,
        '-c',
        `mcp_servers.${serverName}.http_headers_helper=${JSON.stringify(`env CLAUDE_CODE_MCP_SERVER_URL=${quote(url)} ${command}`)}`,
        ...(!job.native_lifecycle
          ? ['-c', `mcp_servers.${serverName}.default_tools_approval_mode="auto"`]
          : []),
      );
    if (job.native_lifecycle)
      args.push(
        '-c',
        'mcp_optional_startup_grace_ms=0',
        '-c',
        `developer_instructions=${JSON.stringify(nativeLifecycleBootstrap)}`,
      );
    args.push('--json', '-');
  } else {
    const file = join(output, `${job.name}.mcp.json`);
    await writeFile(
      file,
      JSON.stringify({
        mcpServers: token ? { [serverName]: { type: 'http', url, headersHelper: command } } : {},
      }),
      { flag: 'wx', mode: 0o600 },
    );
    for (const directory of job.reference_directories) {
      const reference = await realpath(directory);
      const subpath = relative(root, reference);
      if (!subpath || subpath.startsWith('..') || isAbsolute(subpath))
        throw new Error('Reference must be inside the trial root');
      args.push('--add-dir', reference);
    }
    if (job.native_lifecycle) args.push('--settings', join(cwd, '.claude/settings.local.json'));
    args.push(
      '-p',
      '--no-session-persistence',
      '--output-format',
      'stream-json',
      '--verbose',
      '--restricted',
      '--tools',
      'Read,Edit,Write,Glob,Grep,Bash',
      '--strict-mcp-config',
      '--mcp-config',
      file,
      '--permission-mode',
      'acceptEdits',
      '--permission-prompts',
      'none',
      '--allowedTools',
      `mcp__${serverName}__*`,
      'Bash(npm *)',
      'Bash(npx *)',
      'Bash(node *)',
      'Bash(swift *)',
      'Bash(git status*)',
      'Bash(git diff*)',
      'Bash(rg *)',
      'Bash(ls*)',
      'Bash(cat *)',
      'Bash(sed *)',
      '--',
      prompt,
    );
  }
  const start = new Date();
  const child = spawn(job.harness, args, {
    cwd,
    env: environment,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  if (job.harness === 'codex') child.stdin.end(prompt);
  else child.stdin.end();
  let stdout = '',
    stderr = '',
    timedOut = false,
    oversized = false;
  const stop = () => {
    if (child.pid)
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        /* already stopped */
      }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, job.timeout_seconds * 1000);
  const collect = (channel: 'stdout' | 'stderr') => (chunk: Buffer) => {
    if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) + chunk.length > 16 * 1024 * 1024) {
      oversized = true;
      stop();
      return;
    }
    if (channel === 'stdout') stdout += chunk.toString();
    else stderr += chunk.toString();
  };
  child.stdout.on('data', collect('stdout'));
  child.stderr.on('data', collect('stderr'));
  const code = await new Promise<number | null>((done, reject) => {
    child.once('error', () => reject(new Error('Native harness could not start')));
    child.once('close', done);
  }).finally(() => clearTimeout(timer));
  const elapsed = Date.now() - start.valueOf();
  if ((token && (stdout + stderr).includes(token)) || /ctx_[A-Za-z0-9_-]{43}/.test(stdout + stderr))
    throw new Error('Harness output contained a context credential; raw output withheld');
  await writeFile(join(output, `${job.name}.jsonl`), stdout, { flag: 'wx', mode: 0o600 });
  await writeFile(join(output, `${job.name}.stderr`), stderr, { flag: 'wx', mode: 0o600 });
  const summary = {
    name: job.name,
    harness: job.harness,
    condition: token ? 'connected' : 'baseline',
    workflow_start: job.workflow_start,
    native_lifecycle: job.native_lifecycle,
    activation_ms: activationMs,
    started_at: start.toISOString(),
    elapsed_ms: elapsed,
    exit_code: code,
    timed_out: timedOut,
    oversized,
    ...summarizeHarness(job.harness, stdout),
  };
  await writeFile(
    join(output, `${job.name}.summary.json`),
    JSON.stringify(summary, null, 2) + '\n',
    { flag: 'wx', mode: 0o600 },
  );
  process.stdout.write(JSON.stringify(summary) + '\n');
  if (code !== 0 || timedOut || oversized || summary.reported_error) process.exitCode = 1;
};
// Independent jobs are concurrent; dependent waves use separate invocations and fresh output directories.
const results = await Promise.allSettled(config.jobs.map(run));
if (results.some((r) => r.status === 'rejected')) {
  process.stderr.write(
    'Trial failed; inspect private metadata and configuration. No raw error was printed.\n',
  );
  process.exitCode = 1;
}
