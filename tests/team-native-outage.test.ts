import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { expect, test } from 'vitest';
import { preparePackages } from '../scripts/team-installer.js';

const exec = promisify(execFile);
const prompt = 'Give me the fixture reply from this offline test.';
const answer = 'The offline fixture reply completed.';

test.skipIf(process.env.RELORY_NATIVE_OUTAGE_TEST !== '1')(
  'native clients accept a prompt and finish a model reply with Relory offline',
  async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'relory-native-outage-')));
    let inference = 0;
    const mock = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = Buffer.concat(chunks).toString();
      if (!input.includes(prompt)) return res.writeHead(404).end();
      if (req.url?.includes(':streamGenerateContent')) {
        inference++;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: { role: 'model', parts: [{ text: answer }] },
                finishReason: 'STOP',
                index: 0,
              },
            ],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 5, totalTokenCount: 8 },
          })}\n\n`,
        );
        return;
      }
      inference++;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const data = (type: string, body: object) =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
      if (req.url?.startsWith('/v1/messages')) {
        data('message_start', {
          message: {
            id: 'msg_fixture',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 3, output_tokens: 0 },
          },
        });
        data('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        data('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } });
        data('content_block_stop', { index: 0 });
        data('message_delta', {
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 5 },
        });
        data('message_stop', {});
      } else {
        const part = { type: 'output_text', text: answer, annotations: [] };
        const item = {
          type: 'message',
          id: 'msg_fixture',
          role: 'assistant',
          status: 'completed',
          content: [part],
        };
        data('response.created', {
          response: { id: 'resp_fixture', object: 'response', status: 'in_progress', output: [] },
        });
        data('response.output_item.added', {
          output_index: 0,
          item: { ...item, status: 'in_progress', content: [] },
        });
        data('response.output_text.delta', {
          item_id: item.id,
          output_index: 0,
          content_index: 0,
          delta: answer,
        });
        data('response.output_item.done', { output_index: 0, item });
        data('response.completed', {
          response: {
            id: 'resp_fixture',
            object: 'response',
            status: 'completed',
            output: [item],
            usage: {
              input_tokens: 3,
              output_tokens: 5,
              total_tokens: 8,
              input_tokens_details: { cached_tokens: 0 },
              output_tokens_details: { reasoning_tokens: 0 },
            },
          },
        });
      }
      res.end();
    });
    const unavailable = createServer();
    try {
      await new Promise<void>((done) => unavailable.listen(0, '127.0.0.1', done));
      const offline = unavailable.address();
      if (!offline || typeof offline === 'string') throw Error();
      await new Promise<void>((done) => unavailable.close(() => done()));
      await new Promise<void>((done) => mock.listen(0, '127.0.0.1', done));
      const model = mock.address();
      if (!model || typeof model === 'string') throw Error();
      const endpoint = `http://127.0.0.1:${model.port}`;
      const origin = `https://127.0.0.1:${offline.port}`;
      const preload = join(root, 'mock-keychain.mjs');
      const traces = join(root, 'hooks.log');
      await writeFile(
        preload,
        `import child from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const spawn = child.spawn;
child.spawn = (file, args, options) => file === '/usr/bin/security'
  ? spawn(process.execPath, ['-e', 'process.stdout.write("ctx_" + "a".repeat(43))'], options)
  : spawn(file, args, options);
syncBuiltinESMExports();
`,
      );
      const node = join(root, 'node-shim');
      await writeFile(
        node,
        `#!/bin/sh\nprintf '%s %s\\n' "$2" "$4" >> "${traces}"\nexec "${process.execPath}" --import "${preload}" "$@"\n`,
        { mode: 0o700 },
      );
      await build({
        entryPoints: [resolve('scripts/team-runtime.ts')],
        outfile: join(root, 'runtime.mjs'),
        bundle: true,
        format: 'esm',
        platform: 'node',
      });
      await preparePackages(root, origin, node);
      const isolate = { cwd: root, timeout: 30000, maxBuffer: 1024 * 1024 };
      const claude = exec(
        'claude',
        [
          '-p',
          prompt,
          '--output-format',
          'json',
          '--model',
          'claude-sonnet-4-6',
          '--no-session-persistence',
          '--strict-mcp-config',
          '--setting-sources',
          '',
          '--plugin-dir',
          join(root, 'claude/plugins/relory-inbox'),
        ],
        {
          ...isolate,
          env: {
            ...process.env,
            CLAUDE_CONFIG_DIR: root,
            ANTHROPIC_BASE_URL: endpoint,
            ANTHROPIC_API_KEY: 'synthetic-fixture-key',
            ANTHROPIC_AUTH_TOKEN: '',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          },
        },
      );
      claude.child.stdin?.end();
      const reply = JSON.parse((await claude).stdout);
      expect(reply.result).toBe(answer);
      const fullCodex = process.env.RELORY_CODEX_RELEASE_TEST_ROOT;
      const codexRoot = join(root, 'codex/plugins/relory-inbox');
      if (fullCodex) {
        await cp(fullCodex, codexRoot, { recursive: true });
        await writeFile(
          join(codexRoot, 'scripts/approved-endpoints.json'),
          JSON.stringify([origin + '/mcp']),
        );
      }
      const config = JSON.parse(await readFile(join(codexRoot, 'hooks/hooks.json'), 'utf8'));
      const hookConfig = (mode: string) => {
        const handler = config.hooks[mode][0].hooks[0];
        const command = fullCodex
          ? handler.command.replace(/^node /, `"${node}" `).replace('${PLUGIN_ROOT}', codexRoot) +
            ' unused codex'
          : handler.command;
        return `hooks.${mode}=[{hooks=[{type="command",command=${JSON.stringify(command)},timeout=${handler.timeout}}]}]`;
      };
      const codex = exec(
        'codex',
        [
          'exec',
          '--ignore-user-config',
          '--ephemeral',
          '--skip-git-repo-check',
          '--json',
          '--sandbox',
          'read-only',
          '--dangerously-bypass-hook-trust',
          '-c',
          'model_provider="fixture"',
          '-c',
          'model_providers.fixture.name="Synthetic model fixture"',
          '-c',
          'model_providers.fixture.base_url=' + JSON.stringify(endpoint),
          '-c',
          'model_providers.fixture.wire_api="responses"',
          '-c',
          'model_providers.fixture.requires_openai_auth=false',
          '-c',
          'mcp_servers.relory.command=' + JSON.stringify(node),
          '-c',
          'mcp_servers.relory.args=' +
            JSON.stringify([join(root, 'runtime.mjs'), 'mcp', origin, 'codex']),
          '-c',
          hookConfig('UserPromptSubmit'),
          '-c',
          hookConfig('Stop'),
          prompt,
        ],
        isolate,
      );
      codex.child.stdin?.end();
      const messages = (await codex).stdout
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(
        messages.some(
          (event) => event.item?.type === 'agent_message' && event.item.text === answer,
        ),
      ).toBe(true);
      expect(messages.filter((event) => event.type === 'turn.completed')).toHaveLength(1);
      const gemini = process.env.RELORY_GEMINI_TEST_BIN;
      if (gemini) {
        await mkdir(join(root, '.gemini'), { recursive: true });
        await writeFile(
          join(root, '.gemini', 'settings.json'),
          JSON.stringify({
            security: { auth: { selectedType: 'gemini-api-key' } },
            hooksConfig: { enabled: true },
            telemetry: { enabled: false },
          }),
        );
        const google = {
          ...isolate,
          env: {
            ...process.env,
            GEMINI_CLI_HOME: root,
            GEMINI_CLI_TRUST_WORKSPACE: 'true',
            GOOGLE_GEMINI_BASE_URL: endpoint,
            GEMINI_API_KEY: 'synthetic-fixture-key',
            GOOGLE_API_KEY: '',
            GOOGLE_GENAI_USE_VERTEXAI: '',
            GOOGLE_GENAI_USE_GCA: '',
          },
        };
        await exec(gemini, ['extensions', 'link', join(root, 'gemini'), '--consent'], google);
        const result = await exec(
          gemini,
          ['--prompt', prompt, '--output-format', 'json', '--model', 'gemini-2.5-flash'],
          google,
        );
        expect(JSON.parse(result.stdout).response).toBe(answer);
      }
      expect(inference).toBe(gemini ? 3 : 2);
      const hooks = await readFile(traces, 'utf8');
      for (const client of ['claude', 'codex', ...(gemini ? ['gemini'] : [])]) {
        expect(hooks).toContain(`prompt ${client}`);
        const event = fullCodex && client === 'codex' ? 'checkpoint' : 'stop';
        expect(hooks).toContain(`${event} ${client}`);
      }
    } finally {
      if (unavailable.listening) unavailable.close();
      mock.closeAllConnections();
      if (mock.listening) await new Promise<void>((done) => mock.close(() => done()));
      await rm(root, { recursive: true, force: true });
    }
  },
  70000,
);
