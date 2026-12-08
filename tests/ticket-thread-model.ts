import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';

const exec = promisify(execFile);

export async function compareTicketModelPrompts(
  brief: unknown,
  events: unknown,
  expected: { owner: string; decision: string; blocker: string; decisionSeq: number },
  connection: { endpoint: string; token: string; threadId: string },
) {
  const directory = await mkdtemp(join(tmpdir(), 'relory-ticket-model-'));
  try {
    const path = join(directory, 'answer-schema.json');
    await writeFile(
      path,
      JSON.stringify({
        type: 'object',
        additionalProperties: false,
        properties: {
          owner: { type: 'string' },
          decision: { type: 'string' },
          blocker: { type: 'string' },
          decisionSeq: { type: 'integer' },
        },
        required: ['owner', 'decision', 'blocker', 'decisionSeq'],
      }),
    );
    const bearerEnv = 'RELORY_CODEX_TICKET_TOKEN';
    const hook = join(directory, 'prompt-hook.mjs');
    await writeFile(
      hook,
      `
        import os from 'node:os';
        import { syncBuiltinESMExports } from 'node:module';
        os.homedir = () => ${JSON.stringify(directory)};
        syncBuiltinESMExports();
        const { runNativeMemory } = await import(${JSON.stringify(new URL('../examples/hooks/native-memory.mjs', import.meta.url).href)});
        const chunks = [];
        for await (const chunk of process.stdin) chunks.push(chunk);
        const output = await runNativeMemory(Buffer.concat(chunks).toString(), 'codex', {
          url: ${JSON.stringify(connection.endpoint)}, token: process.env.${bearerEnv},
        });
        process.stdout.write(JSON.stringify(output));
      `,
      { mode: 0o600 },
    );
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    const command = quote(process.execPath) + ' ' + quote(hook);
    const question =
      'Give the exact current owner name, exact recorded decision, exact current blocker, and the decision event sequence. Use the requested JSON shape.';
    const runModel = async (prompt: string, mode: 'input' | 'mcp' | 'hook' = 'input') => {
      const call = exec(
        'codex',
        [
          'exec',
          '--ignore-user-config',
          '--ephemeral',
          '--skip-git-repo-check',
          '--sandbox',
          'read-only',
          '--json',
          '--output-schema',
          path,
          ...(mode === 'hook'
            ? [
                '--dangerously-bypass-hook-trust',
                '-c',
                'hooks.UserPromptSubmit=[{hooks=[{type="command",command=' +
                  JSON.stringify(command) +
                  ',timeout=4}]}]',
              ]
            : []),
          ...(mode === 'mcp'
            ? [
                '-c',
                'mcp_servers.relory.url=' + JSON.stringify(connection.endpoint),
                '-c',
                'mcp_servers.relory.bearer_token_env_var=' + JSON.stringify(bearerEnv),
              ]
            : []),
          '-',
        ],
        {
          cwd: directory,
          timeout: 65000,
          maxBuffer: 1024 * 1024,
          ...(mode !== 'input' ? { env: { ...process.env, [bearerEnv]: connection.token } } : {}),
        },
      );
      call.child.stdin?.end(prompt);
      const output = await call.catch(() => {
        throw Error('Fresh Codex model run did not complete');
      });
      const events = output.stdout
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line));
      const answer = events.filter((e) => e.item?.type === 'agent_message').at(-1)?.item.text;
      expect(JSON.parse(answer)).toEqual(expected);
      if (mode === 'hook') expect(events.some((e) => e.item?.type === 'mcp_tool_call')).toBe(false);
      if (mode === 'mcp')
        expect(
          events.some((e) => e.item?.tool === 'ticket_threads' && e.item.status === 'completed'),
        ).toBe(true);
      const usage = events.find((e) => e.type === 'turn.completed')?.usage;
      expect(usage?.input_tokens).toBeGreaterThan(0);
      return { input: usage.input_tokens, cached: usage.cached_input_tokens };
    };
    const fromInput = (data: unknown) =>
      runModel(
        question +
          ' Use only the supplied data. Assignment and status events supersede older values. Do not use tools.\n' +
          JSON.stringify(data),
      );
    const [full, compact] = await Promise.all([fromInput(events), fromInput(brief)]);
    const [fromMcp, fromHook] = await Promise.all([
      runModel(
        question +
          ' Use the Relory ticket_threads tool with ' +
          JSON.stringify({ view: 'brief', thread_id: connection.threadId }) +
          '. Read only.',
        'mcp',
      ),
      runModel(
        'Resume PILOT-301. ' +
          question +
          ' Use the brief included with this turn. Do not use tools.',
        'hook',
      ),
    ]);
    process.stdout.write(
      `Fresh Codex ticket comparison ${JSON.stringify({ full, compact, fromMcp, fromHook })}\n`,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Exercise the real Claude CLI MCP round trip with a deterministic local inference response. */
export async function rehearseClaudeTicketTool(
  endpoint: string,
  token: string,
  ticketId: string,
  exactDecision: string,
) {
  return rehearseClaudeMcpTool(endpoint, token, {
    tool: 'ticket_threads',
    input: { view: 'brief', thread_id: ticketId },
    expected: exactDecision,
  });
}

export async function rehearseClaudeMcpTool(
  endpoint: string,
  token: string,
  options: { tool: string; input: object; expected: string; handoffGuard?: boolean },
) {
  const { createServer } = await import('node:http');
  let offeredTool = false;
  let exactRead = false;
  const serverName = options.handoffGuard ? 'plugin_relory_relory' : 'relory';
  const name = 'mcp__' + serverName + '__' + options.tool;
  const mock = createServer(async (request, response) => {
    if (request.method !== 'POST' || !request.url?.startsWith('/v1/messages')) {
      response.writeHead(404).end();
      return;
    }
    let raw = '';
    for await (const chunk of request) {
      raw += String(chunk);
      if (Buffer.byteLength(raw) > 1024 * 1024) {
        response.writeHead(413).end();
        return;
      }
    }
    const input = JSON.parse(raw);
    const results = input.messages.flatMap((message: { content: unknown }) =>
      Array.isArray(message.content)
        ? message.content.filter((item) => item.type === 'tool_result')
        : [],
    );
    const previous = results.length > 0;
    offeredTool ||= input.tools.some((tool: { name: string }) => tool.name === name);
    exactRead ||= results.some(
      (item: { is_error?: boolean; content?: unknown }) =>
        !item.is_error && JSON.stringify(item.content)?.includes(options.expected),
    );
    const block = previous
      ? { type: 'text', text: 'Ticket brief received.' }
      : {
          type: 'tool_use',
          id: 'toolu_rehearsal',
          name,
          input: options.input,
        };
    const message = {
      id: 'msg_rehearsal',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [block],
      stop_reason: previous ? 'end_turn' : 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    if (!input.stream) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(message));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const stream = (type: string, data: object) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    stream('message_start', { message: { ...message, content: [], stop_reason: null } });
    stream('content_block_start', {
      index: 0,
      content_block: previous ? { ...block, text: '' } : { ...block, input: {} },
    });
    stream('content_block_delta', {
      index: 0,
      delta: previous
        ? { type: 'text_delta', text: block.text }
        : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
    });
    stream('content_block_stop', { index: 0 });
    stream('message_delta', {
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: 1 },
    });
    stream('message_stop', {});
    response.end();
  });
  const directory = await mkdtemp(join(tmpdir(), 'relory-claude-ticket-'));
  try {
    await new Promise<void>((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const address = mock.address();
    if (!address || typeof address === 'string')
      throw Error('Claude rehearsal endpoint unavailable');
    const config = join(directory, 'mcp.json');
    await writeFile(
      config,
      JSON.stringify({
        mcpServers: {
          [serverName]: {
            type: 'http',
            url: endpoint,
            headers: { Authorization: 'Bearer ${RELORY_CLAUDE_TICKET_TOKEN}' },
          },
        },
      }),
    );
    const settings = join(directory, 'probe-settings.json');
    if (options.handoffGuard)
      await writeFile(
        settings,
        JSON.stringify({
          hooks: {
            PreToolUse: [
              {
                matcher: '^mcp__plugin_relory_relory__',
                hooks: [
                  {
                    type: 'command',
                    command: process.execPath,
                    args: [
                      fileURLToPath(
                        new URL(
                          '../integrations/claude/relory/scripts/source-protection.mjs',
                          import.meta.url,
                        ),
                      ),
                      'plugin',
                    ],
                    onFailure: 'block',
                  },
                ],
              },
            ],
          },
        }),
        { mode: 0o600 },
      );
    const run = exec(
      'claude',
      [
        '-p',
        'Use the Relory tool for this synthetic check.',
        '--output-format',
        'json',
        '--strict-mcp-config',
        '--mcp-config',
        config,
        '--allowedTools',
        name,
        ...(options.handoffGuard ? ['--settings', settings] : []),
        '--tools',
        '',
        '--model',
        'claude-sonnet-4-6',
        '--no-session-persistence',
      ],
      {
        cwd: directory,
        timeout: 35000,
        maxBuffer: 1024 * 1024,
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: directory,
          ...(options.handoffGuard ? { HOME: directory, CLAUDE_PLUGIN_OPTION_API_TOKEN: '' } : {}),
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}`,
          ANTHROPIC_API_KEY: 'relory-synthetic-inference-fixture',
          ANTHROPIC_AUTH_TOKEN: '',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          RELORY_CLAUDE_TICKET_TOKEN: token,
        },
      },
    );
    run.child.stdin?.end();
    await run.catch(() => {
      throw Error('Claude CLI ticket-tool rehearsal did not complete');
    });
    expect(offeredTool).toBe(true);
    expect(exactRead).toBe(true);
    if (options.handoffGuard)
      expect(
        (await readdir(join(directory, '.relory/capture-provenance'))).some((file) =>
          file.endsWith('.held'),
        ),
      ).toBe(true);
  } finally {
    mock.closeAllConnections();
    await new Promise<void>((resolve) => mock.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
}
