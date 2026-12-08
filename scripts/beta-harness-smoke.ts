import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, realpath, writeFile } from 'node:fs/promises';
import { chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readPrivateFile } from '../packages/security/src/private-file.js';
import { runBetaSmoke } from './beta-smoke.js';

type Harness = 'codex' | 'claude' | 'pi';
type Credential = { token: string; mcp_url: string; project_id: string };

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  environment: Record<string, string>,
  token: string,
  includeToken = true,
): Promise<string> {
  const childEnvironment = { ...process.env, ...environment };
  if (includeToken) childEnvironment.CONTEXT_SESSION_TOKEN = token;
  else delete childEnvironment.CONTEXT_SESSION_TOKEN;
  const child = spawn(command, args, {
    cwd,
    env: childEnvironment,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let oversized = false;
  let spawnError = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill('SIGKILL');
  }, 30_000);
  const collect = (target: 'stdout' | 'stderr') => (chunk: Buffer) => {
    const current = target === 'stdout' ? stdout : stderr;
    if (Buffer.byteLength(current) + chunk.length > 1_048_576) {
      oversized = true;
      child.kill('SIGKILL');
      return;
    }
    if (target === 'stdout') stdout += chunk.toString('utf8');
    else stderr += chunk.toString('utf8');
  };
  child.stdout.on('data', collect('stdout'));
  child.stderr.on('data', collect('stderr'));
  const status = await new Promise<number | null>((resolveStatus) => {
    child.once('error', () => {
      spawnError = true;
      resolveStatus(null);
    });
    child.once('close', resolveStatus);
  }).finally(() => clearTimeout(timer));
  if (timedOut) throw new Error(`${command} timed out`);
  if (oversized) throw new Error(`${command} produced excessive output`);
  if (spawnError) throw new Error(`${command} is not installed or could not start`);
  if (status !== 0) throw new Error(`${command} exited unsuccessfully`);
  if (`${stdout}${stderr}`.includes(token)) throw new Error(`${command} echoed the bearer token`);
  return stdout;
}

async function assertTokenAbsent(directory: string, token: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await assertTokenAbsent(path, token);
    else if (entry.isSymbolicLink())
      throw new Error('Temporary harness configuration contains a symbolic link');
    else if (entry.isFile()) {
      if ((await stat(path)).size > 1_048_576)
        throw new Error('Temporary harness configuration exceeded the size limit');
      if ((await readFile(path)).includes(token))
        throw new Error('A temporary harness configuration contains the bearer token');
    }
  }
}

async function checkPi(directory: string, credential: Credential): Promise<void> {
  const environment = { PI_CODING_AGENT_DIR: directory, PI_TELEMETRY: '0' };
  await runCommand(
    'pi',
    [
      'mcp',
      'add',
      'relory-beta',
      '--url',
      credential.mcp_url,
      '--bearer-token-env-var',
      'CONTEXT_SESSION_TOKEN',
    ],
    directory,
    environment,
    credential.token,
  );
  const inventory = await runCommand(
    'pi',
    ['mcp', 'list', '--json'],
    directory,
    environment,
    credential.token,
  );
  if (!inventory.includes('get_context') || inventory.includes('review_context'))
    throw new Error('Pi did not discover the expected contributor tools');
  await assertTokenAbsent(directory, credential.token);
}

async function checkCodex(directory: string, credential: Credential): Promise<void> {
  const environment = { CODEX_HOME: directory };
  await runCommand(
    'codex',
    [
      'mcp',
      'add',
      'relory-beta',
      '--url',
      credential.mcp_url,
      '--bearer-token-env-var',
      'CONTEXT_SESSION_TOKEN',
    ],
    directory,
    environment,
    credential.token,
  );
  const inventory = await runCommand(
    'codex',
    ['mcp', 'list', '--json'],
    directory,
    environment,
    credential.token,
  );
  if (!inventory.includes('relory-beta'))
    throw new Error('Codex did not load the remote MCP configuration');
  const config = await readFile(join(directory, 'config.toml'), 'utf8');
  if (!config.includes('CONTEXT_SESSION_TOKEN') || !config.includes(credential.mcp_url))
    throw new Error('Codex configuration omitted the endpoint or environment reference');
  await assertTokenAbsent(directory, credential.token);
}

async function checkClaude(
  directory: string,
  credential: Credential,
  credentialPath: string,
): Promise<void> {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  await writeFile(
    join(directory, '.claude.json'),
    JSON.stringify({ projects: { [directory]: { hasTrustDialogAccepted: true } } }),
    { flag: 'wx', mode: 0o600 },
  );
  const headersHelper = [
    process.execPath,
    resolve('scripts/claude-auth-headers.mjs'),
    credentialPath,
  ]
    .map(quote)
    .join(' ');
  const server = JSON.stringify({
    type: 'http',
    url: credential.mcp_url,
    headersHelper,
  });
  await runCommand(
    'claude',
    ['mcp', 'add-json', '--scope', 'local', 'relory-beta', server],
    directory,
    { CLAUDE_CONFIG_DIR: directory },
    credential.token,
    false,
  );
  const inventory = await runCommand(
    'claude',
    ['mcp', 'list'],
    directory,
    { CLAUDE_CONFIG_DIR: directory },
    credential.token,
    false,
  );
  if (!inventory.includes('relory-beta') || !/connected/i.test(inventory))
    throw new Error('Claude Code did not connect to the authenticated MCP endpoint');
  await assertTokenAbsent(directory, credential.token);
}

function parseHarnesses(value: string | undefined): Harness[] {
  if (!value) return ['codex', 'claude', 'pi'];
  const names = value.split(',');
  if (
    names.length === 0 ||
    names.some((name) => !['codex', 'claude', 'pi'].includes(name)) ||
    new Set(names).size !== names.length
  )
    throw new Error('Choose a comma-separated subset of codex,claude,pi');
  return names as Harness[];
}

async function main(): Promise<void> {
  const credentialPath = process.argv[2];
  if (!credentialPath)
    throw new Error('Usage: beta:harness:smoke <private-credential-file> [codex,claude,pi]');
  const absolutePath = resolve(credentialPath);
  let credential: Partial<Credential>;
  try {
    credential = JSON.parse(
      (await readPrivateFile(absolutePath, 8192)).toString('utf8'),
    ) as Partial<Credential>;
  } catch {
    throw new Error('Could not read a valid private credential file');
  }
  if (
    typeof credential.token !== 'string' ||
    !/^ctx_[A-Za-z0-9_-]{43}$/.test(credential.token) ||
    typeof credential.project_id !== 'string' ||
    typeof credential.mcp_url !== 'string'
  )
    throw new Error('Private credential file has an invalid shape');
  const selected = parseHarnesses(process.argv[3]);
  const smoke = await runBetaSmoke(credential.mcp_url, credential.token, credential.project_id);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'context-beta-harness-')));
  await chmod(root, 0o700);
  try {
    for (const harness of selected) {
      const directory = join(root, harness);
      await mkdir(directory, { mode: 0o700 });
      if (harness === 'pi') await checkPi(directory, credential as Credential);
      else if (harness === 'codex') await checkCodex(directory, credential as Credential);
      else await checkClaude(directory, credential as Credential, absolutePath);
    }
    process.stdout.write(
      `Beta harness smoke passed: ${JSON.stringify({
        project_id: smoke.project_id,
        harnesses: selected,
        tool_count: smoke.tool_count,
        result_count: smoke.result_count,
        response_bytes: smoke.response_bytes,
        freshness: smoke.freshness,
        connect_ms: smoke.connect_ms,
        tool_discovery_ms: smoke.tool_discovery_ms,
        context_read_ms: smoke.context_read_ms,
        total_ms: smoke.total_ms,
      })}\n`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'unexpected failure';
  process.stderr.write(`Beta harness smoke failed (${message}); credentials were not printed.\n`);
  process.exitCode = 1;
});
