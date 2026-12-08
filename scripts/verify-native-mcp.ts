import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fixture } from '../tests/helpers.js';
import { buildApp } from '../apps/api/src/app.js';

async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not reserve a loopback port');
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return address.port;
}

async function runCommand(
  command: string,
  args: string[],
  cwd: string,
  environment: Record<string, string>,
  token: string,
): Promise<string> {
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...environment, CONTEXT_SESSION_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  let oversized = false;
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
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => resolve(code));
  }).finally(() => clearTimeout(timer));
  if (timedOut) throw new Error(`${command} ${args[0]} ${args[1]} timed out`);
  if (oversized) throw new Error(`${command} ${args[0]} ${args[1]} produced excessive output`);
  if (status !== 0)
    throw new Error(`${command} ${args[0]} ${args[1]} failed with status ${status}`);
  if (`${stdout}${stderr}`.includes(token))
    throw new Error(`${command} MCP smoke exposed its synthetic bearer token`);
  return stdout;
}

async function assertTokenAbsent(root: string, token: string): Promise<void> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) await assertTokenAbsent(path, token);
    else if (entry.isFile()) {
      if ((await stat(path)).size > 1_048_576)
        throw new Error('Native config output was unexpectedly large');
      if ((await readFile(path)).includes(token))
        throw new Error('A native harness config stored the synthetic bearer token');
    }
  }
}

async function main(): Promise<void> {
  const priorTestPostgresUrl = process.env.TEST_POSTGRES_URL;
  const priorTestAppPassword = process.env.TEST_APP_PASSWORD;
  let directory: string | undefined;
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let listening = false;
  try {
    delete process.env.TEST_POSTGRES_URL;
    delete process.env.TEST_APP_PASSWORD;
    directory = await mkdtemp(join(tmpdir(), 'context-pi-mcp-'));
    await chmod(directory, 0o700);
    f = await fixture();
    const reviewer = await f.session(f.project, ['context:read', 'context:review']);
    const contributor = await f.session(f.project);
    const port = await freeLoopbackPort();
    const endpoint = `http://127.0.0.1:${port}/mcp/projects/${f.project}`;
    app = await buildApp({ db: f.db, publicUrl: `http://127.0.0.1:${port}` });
    await app.listen({ host: '127.0.0.1', port });
    listening = true;
    const piEnvironment = { PI_CODING_AGENT_DIR: directory, PI_TELEMETRY: '0' };
    await runCommand(
      'pi',
      [
        'mcp',
        'add',
        'relory-review',
        '--url',
        endpoint,
        '--bearer-token-env-var',
        'CONTEXT_SESSION_TOKEN',
      ],
      directory,
      piEnvironment,
      reviewer.token,
    );
    const inventory = await runCommand(
      'pi',
      ['mcp', 'list', '--json'],
      directory,
      piEnvironment,
      reviewer.token,
    );
    if (!inventory.includes('review_context'))
      throw new Error('Pi did not discover the authorized review_context tool');
    if (
      inventory.includes('propose_context') ||
      inventory.includes('manage_work') ||
      inventory.includes('start_task')
    )
      throw new Error('Pi exposed tools outside the reviewer session scopes');

    const savedConfig = await readFile(join(directory, 'mcp.json'), 'utf8');
    if (savedConfig.includes(reviewer.token) || !savedConfig.includes('CONTEXT_SESSION_TOKEN'))
      throw new Error('Pi did not keep the synthetic bearer token outside its config file');

    const contributorDirectory = join(directory, 'contributor');
    await mkdir(contributorDirectory, { mode: 0o700 });
    const contributorEnvironment = {
      PI_CODING_AGENT_DIR: contributorDirectory,
      PI_TELEMETRY: '0',
    };
    await runCommand(
      'pi',
      [
        'mcp',
        'add',
        'relory-contributor',
        '--url',
        endpoint,
        '--bearer-token-env-var',
        'CONTEXT_SESSION_TOKEN',
      ],
      contributorDirectory,
      contributorEnvironment,
      contributor.token,
    );
    const contributorInventory = await runCommand(
      'pi',
      ['mcp', 'list', '--json'],
      contributorDirectory,
      contributorEnvironment,
      contributor.token,
    );
    if (
      !contributorInventory.includes('start_task') ||
      !contributorInventory.includes('manage_work')
    )
      throw new Error('Pi did not discover contributor task-start and work tools');
    if (contributorInventory.includes('review_context'))
      throw new Error('Pi exposed maintainer review tools to the contributor session');
    const contributorConfig = await readFile(join(contributorDirectory, 'mcp.json'), 'utf8');
    if (
      contributorConfig.includes(contributor.token) ||
      !contributorConfig.includes('CONTEXT_SESSION_TOKEN')
    )
      throw new Error('Pi did not keep the contributor bearer outside its config file');

    const codexDirectory = join(directory, 'codex');
    await mkdir(codexDirectory, { mode: 0o700 });
    const codexEnvironment = { CODEX_HOME: codexDirectory };
    await runCommand(
      'codex',
      [
        'mcp',
        'add',
        'relory',
        '--url',
        endpoint,
        '--bearer-token-env-var',
        'CONTEXT_SESSION_TOKEN',
      ],
      directory,
      codexEnvironment,
      contributor.token,
    );
    const codexInventory = await runCommand(
      'codex',
      ['mcp', 'list', '--json'],
      directory,
      codexEnvironment,
      contributor.token,
    );
    if (!codexInventory.includes('relory'))
      throw new Error('Codex did not load the project MCP configuration');
    const codexConfig = await readFile(join(codexDirectory, 'config.toml'), 'utf8');
    if (
      codexConfig.includes(contributor.token) ||
      !codexConfig.includes('CONTEXT_SESSION_TOKEN') ||
      !codexConfig.includes(endpoint)
    )
      throw new Error('Codex did not keep the synthetic bearer outside its config file');
    await assertTokenAbsent(codexDirectory, contributor.token);

    const claudeDirectory = join(directory, 'claude');
    await mkdir(claudeDirectory, { mode: 0o700 });
    const serverJson = JSON.stringify({
      type: 'http',
      url: endpoint,
      headers: { Authorization: 'Bearer ${CONTEXT_SESSION_TOKEN}' },
    });
    await runCommand(
      'claude',
      ['mcp', 'add-json', '--scope', 'local', 'relory-review', serverJson],
      directory,
      { CLAUDE_CONFIG_DIR: claudeDirectory },
      reviewer.token,
    );
    const claudeInventory = await runCommand(
      'claude',
      ['mcp', 'list'],
      directory,
      { CLAUDE_CONFIG_DIR: claudeDirectory },
      reviewer.token,
    );
    if (!claudeInventory.includes('relory-review') || !/connected/i.test(claudeInventory))
      throw new Error('Claude Code did not health-check the authenticated MCP server');
    await assertTokenAbsent(claudeDirectory, reviewer.token);
    process.stdout.write(
      'Native MCP smoke passed: Pi discovered scoped tools, Codex loaded the remote MCP config, Claude connected, and configs contain no bearer token.\n',
    );
  } finally {
    if (listening) await app?.close();
    await f?.db.close();
    if (directory) await rm(directory, { recursive: true, force: true });
    if (priorTestPostgresUrl !== undefined) process.env.TEST_POSTGRES_URL = priorTestPostgresUrl;
    if (priorTestAppPassword !== undefined) process.env.TEST_APP_PASSWORD = priorTestAppPassword;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'unexpected failure';
  process.stderr.write(
    `Native MCP smoke failed (${message}); no token or tool payload was printed.\n`,
  );
  process.exitCode = 1;
});
