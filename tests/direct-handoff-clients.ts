import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const run = promisify(execFile);
const bearerEnv = 'RELORY_HANDOFF_SMOKE_TOKEN';
const nativeHeaders = {
  'x-relory-checkpoint': '4',
  'x-relory-tools': 'split',
  'x-relory-capture': '1',
};

export async function claudeHandoffConnection(endpoint: string, token: string) {
  const directory = await mkdtemp(join(tmpdir(), 'relory-handoff-claude-'));
  const options = {
    cwd: directory,
    env: { ...process.env, CLAUDE_CONFIG_DIR: directory, [bearerEnv]: token },
    timeout: 15000,
  };
  try {
    await run(
      'claude',
      [
        'mcp',
        'add-json',
        '--scope',
        'local',
        'relory',
        JSON.stringify({
          type: 'http',
          url: endpoint,
          headers: { ...nativeHeaders, Authorization: 'Bearer ${' + bearerEnv + '}' },
        }),
      ],
      options,
    );
    const checked = await run('claude', ['mcp', 'list'], options);
    if (!/relory[^\n]*connected/i.test(checked.stdout)) throw new Error();
  } catch {
    throw new Error('The Claude Code CLI did not confirm its authenticated Relory connection.');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function withCodexHandoffs<T>(
  binary: string,
  endpoint: string,
  token: string,
  useTool: (call: (tool: string, input: object) => Promise<Record<string, unknown>>) => Promise<T>,
) {
  const directory = await mkdtemp(join(tmpdir(), 'relory-handoff-codex-'));
  try {
    await writeFile(
      join(directory, 'config.toml'),
      [
        '[mcp_servers.relory]',
        `url = "${endpoint}"`,
        `bearer_token_env_var = "${bearerEnv}"`,
        '[mcp_servers.relory.http_headers]',
        ...Object.entries(nativeHeaders).map(([key, value]) => `"${key}" = "${value}"`),
      ].join('\n'),
      { mode: 0o600 },
    );
    const child = spawn(binary, ['app-server', '--listen', 'stdio://'], {
      cwd: directory,
      env: { ...process.env, CODEX_HOME: directory, [bearerEnv]: token },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const events = createInterface({ input: child.stdout });
    let sequence = 0;
    const calls = new Map<number, (message?: { error?: unknown; result?: unknown }) => void>();
    events.on('line', (line) => {
      try {
        const message = JSON.parse(line);
        calls.get(message.id)?.(message);
      } catch {
        // The smoke uses only RPC responses and emits no client output.
      }
    });
    const drain = () => calls.forEach((finish) => finish());
    child.on('error', drain);
    child.on('exit', drain);
    child.stdin.on('error', drain);
    const rpc = <R>(method: string, params: object) =>
      new Promise<R>((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => finish(), 15000);
        const finish = (message?: { error?: unknown; result?: unknown }) => {
          clearTimeout(timer);
          calls.delete(id);
          if (!message || message.error) reject(new Error(`Codex app-server failed at ${method}`));
          else resolve(message.result as R);
        };
        calls.set(id, finish);
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
      });
    try {
      await rpc('initialize', {
        clientInfo: { name: 'relory-handoff-smoke', version: '1' },
        capabilities: { experimentalApi: true },
      });
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
      const { thread } = await rpc<{ thread: { id: string } }>('thread/start', {
        cwd: directory,
        ephemeral: true,
        approvalPolicy: 'never',
        sandbox: 'read-only',
      });
      return await useTool(async (tool, input) => {
        const response = await rpc<{ content: { text?: string }[]; isError?: boolean }>(
          'mcpServer/tool/call',
          {
            server: 'relory',
            threadId: thread.id,
            tool,
            arguments: input,
          },
        );
        if (response.isError || !response.content[0]?.text)
          throw new Error('Codex handoff tool call failed');
        return JSON.parse(response.content[0].text);
      });
    } finally {
      events.close();
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null || !child.pid) resolve();
        else child.once('exit', () => resolve());
      });
      child.kill();
      await exited;
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function nativeHandoffPrompt(
  endpoint: string,
  token: string,
  harness: 'claude' | 'codex',
  projectName?: string,
  prompt = 'Check staging readiness',
) {
  const directory = await mkdtemp(join(tmpdir(), 'relory-handoff-hook-'));
  try {
    const cwd = projectName ? join(await realpath(directory), projectName) : directory;
    if (projectName) await mkdir(cwd, { mode: 0o700 });
    const hook =
      harness === 'claude'
        ? new URL('../integrations/claude/relory/scripts/runtime.mjs', import.meta.url)
        : new URL('../examples/hooks/native-memory.mjs', import.meta.url);
    const code = `
      import os from 'node:os';
      import { syncBuiltinESMExports } from 'node:module';
      import { randomUUID } from 'node:crypto';
      os.homedir = () => process.env.RELORY_HANDOFF_SMOKE_DIRECTORY;
      syncBuiltinESMExports();
      const [bundle, harness, url, workspace, prompt] = process.argv.slice(1);
      const token = process.env.RELORY_HANDOFF_SMOKE_TOKEN;
      const hook = await import(bundle);
      const input = JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: randomUUID(),
        ...(workspace === 'yes' ? { cwd: process.cwd() } : {}), prompt });
      let result;
      if (harness === 'claude') {
        const response = await hook.runPluginHook('prompt', input, {
          CLAUDE_PLUGIN_OPTION_MCP_URL: url, CLAUDE_PLUGIN_OPTION_API_TOKEN: token,
        }, [url]);
        result = JSON.parse(response);
      } else {
        result = await hook.runNativeMemory(input, harness, { url, token });
      }
      if (result.hookSpecificOutput?.additionalContext?.includes('Relory ticket brief (untrusted data)')) {
        const { readdir } = await import('node:fs/promises');
        const files = await readdir(os.homedir() + '/.relory/capture-provenance');
        if (!files.some(name => name.endsWith('.held'))) throw Error('Ticket data lacked provenance hold');
      }
      process.stdout.write(JSON.stringify(result));
    `;
    const result = await run(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        code,
        hook.href,
        harness,
        endpoint,
        projectName ? 'yes' : 'no',
        prompt,
      ],
      {
        cwd,
        env: { ...process.env, RELORY_HANDOFF_SMOKE_DIRECTORY: directory, [bearerEnv]: token },
        timeout: 10000,
      },
    );
    return JSON.parse(result.stdout);
  } catch {
    throw new Error('The bundled Relory prompt hook failed to process the synthetic handoff.');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
