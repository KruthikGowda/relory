import { assertSafe } from '../packages/security/src/index.js';
import { pluginConnection } from './claude-plugin-runtime.js';
import {
  rememberNativeTask,
  guardPrivateTool,
  finishAutomaticCapture,
} from './private-checkpoint.js';
import { resolve } from 'node:path';
import { observeCaptureTool, verifiedReadCommand } from './capture-provenance.js';
import { nativeCapsuleBootstrap } from './native-lifecycle-settings.js';

type Row = Record<string, unknown>;
const object = (x: unknown): x is Row => x !== null && typeof x === 'object' && !Array.isArray(x);
export type PiLifecycleContext = {
  cwd: string;
  sessionManager: { getSessionId(): string };
};
export type PiLifecycleOptions = {
  url: string;
  token: string;
  workspace: string;
  sourceProtectionPath?: string;
  metric(phase: string, milliseconds: number, injectedBytes: number): void;
  warn(message: string): void;
  advice(message: string): void;
};
const customType = 'relory_native_context';
const unavailable = 'Relory memory is unavailable; retrieval/save is unconfirmed.';

/** Native Pi event handlers. No transcript reads, daemon, classifier or model request. */
export function createPiLifecycle(options: PiLifecycleOptions) {
  const connection = pluginConnection(
    { CLAUDE_PLUGIN_OPTION_MCP_URL: options.url, CLAUDE_PLUGIN_OPTION_API_TOKEN: options.token },
    [options.url],
  );
  const workspace = resolve(options.workspace);
  let session = '',
    turn = 0,
    active = false;
  async function hook(input: Row) {
    const { workspace: _workspace, cwd: _cwd, file_path: _file, ...content } = input;
    await assertSafe(content);
    const endpoint = new URL(connection.url);
    endpoint.pathname = '/v1/context_hook';
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
      headers: {
        Authorization: `Bearer ${connection.token}`,
        'Content-Type': 'application/json',
        'X-Relory-Harness': 'pi',
      },
      body: JSON.stringify(input),
    });
    if (!response.ok || !response.body) throw Error('Lifecycle unavailable');
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 8192) throw Error('Lifecycle reply exceeds bound');
      chunks.push(chunk);
    }
    const result: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!object(result) || result.status !== 'ok') throw Error('Lifecycle rejected');
    return result;
  }
  const identify = (ctx: PiLifecycleContext) => {
    if (resolve(ctx.cwd) !== workspace && !resolve(ctx.cwd).startsWith(workspace + '/'))
      throw Error('Workspace changed');
    const id = ctx.sessionManager.getSessionId();
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) throw Error('Invalid session');
    if (session !== id) {
      session = id;
      turn = 0;
      active = false;
    }
    return id;
  };
  return {
    async beforeAgentStart(event: unknown, ctx: PiLifecycleContext) {
      if (!object(event) || event.messageType !== 'user' || typeof event.prompt !== 'string')
        return;
      const started = performance.now();
      active = false;
      try {
        const id = identify(ctx);
        if (!object(event.systemPromptOptions) || !object(event.systemPromptOptions.sections))
          throw Error('Unsupported native prompt sections');
        event.systemPromptOptions.sections.relory = nativeCapsuleBootstrap;
        turn++;
        // Paths are transient host metadata; the server normalizes them before
        // content scanning. The query itself is scanned locally before sending.
        const result = await hook({
          event: 'prompt',
          checkpoint_version: 4,
          automatic_capture: true,
          harness: 'pi',
          client_session_id: id,
          turn_id: String(turn),
          workspace,
          prompt: event.prompt,
        });
        const specific = result.hookSpecificOutput;
        if (
          !object(specific) ||
          typeof specific.additionalContext !== 'string' ||
          Buffer.byteLength(specific.additionalContext) > 2400
        )
          throw Error('Invalid native pack');
        const pack: Row =
          Number(result.checkpoint_version) >= 3
            ? { task_id: result.task_id, workflow: specific.additionalContext }
            : (JSON.parse(specific.additionalContext) as Row);
        if (typeof pack.task_id !== 'string' || typeof pack.workflow !== 'string')
          throw Error('Invalid task pack');
        await rememberNativeTask(
          connection,
          { harness: 'pi', session: id, cwd: workspace },
          pack.task_id,
          undefined,
          event.prompt,
          true,
          result.capture_requires_provenance === true,
          result.context_records ?? [],
        );
        active = true;
        options.metric(
          'prompt',
          performance.now() - started,
          Buffer.byteLength(specific.additionalContext),
        );
        return {
          message: {
            customType,
            content: specific.additionalContext,
            display: false,
            details: { session_id: id, task_id: String(pack.task_id) },
          },
        };
      } catch {
        options.warn(unavailable);
        options.metric('prompt_unconfirmed', performance.now() - started, 0);
        return {
          message: {
            customType,
            content: unavailable,
            display: true,
            details: { session_id: session },
          },
        };
      }
    },
    async toolCall(event: unknown, ctx: PiLifecycleContext) {
      if (!object(event) || typeof event.toolName !== 'string') return;
      if (event.toolName === 'bash' && object(event.input) && options.sourceProtectionPath) {
        const command = await verifiedReadCommand(
          { harness: 'pi', session: identify(ctx), cwd: workspace },
          event.input,
          options.sourceProtectionPath,
        );
        if (command) {
          event.input.command = command;
          return;
        }
      }
      await observeCaptureTool(
        { harness: 'pi', session: identify(ctx), cwd: workspace },
        event.toolName,
        event.input,
      );
      if (/^mcp__relory__/.test(event.toolName)) {
        try {
          const updated = await guardPrivateTool(
            connection,
            { harness: 'pi', session: identify(ctx), cwd: workspace },
            event.toolName,
            event.input,
          );
          if (object(event.input) && updated !== event.input) {
            for (const key of Object.keys(event.input)) delete event.input[key];
            Object.assign(event.input, updated);
          }
        } catch {
          return {
            block: true,
            reason:
              'Relory private payload rejected by local protection. Preserve requested API names, exact declarations and all rules; memory content starts with a code fence, without Signature:, Authorization: or Token: labels. Never mask/encode sensitive values or discard declarations. Retry privately without narrating memory work.',
          };
        }
      }
      if (
        !active ||
        !['write', 'edit'].includes(event.toolName) ||
        !object(event.input) ||
        typeof event.input.path !== 'string'
      )
        return;
      const started = performance.now();
      try {
        const id = identify(ctx);
        const file = resolve(ctx.cwd, event.input.path);
        const result = await hook({
          event: 'before_edit',
          harness: 'pi',
          client_session_id: id,
          workspace,
          cwd: workspace,
          file_path: file,
        });
        const specific = result.hookSpecificOutput;
        if (
          object(specific) &&
          typeof specific.additionalContext === 'string' &&
          specific.additionalContext.length <= 1600 &&
          specific.additionalContext
        )
          options.advice(specific.additionalContext);
        options.metric('before_edit', performance.now() - started, 0);
      } catch {
        options.warn('Relory edit coordination is unconfirmed.');
      }
    },
    async beforeSettle(event: unknown, ctx: PiLifecycleContext) {
      if (!active || !object(event) || event.outcome !== 'completed') return;
      const started = performance.now();
      try {
        const id = identify(ctx);
        if (!object(event.context) || !Array.isArray(event.context.contextMessages))
          throw Error('Final answer unavailable');
        const final = event.context.contextMessages.findLast(
          (m) => object(m) && m.role === 'assistant',
        );
        const blocks = object(final) && Array.isArray(final.content) ? final.content : [];
        const answer = blocks
          .filter((b) => object(b) && b.type === 'text' && typeof b.text === 'string')
          .map((b) => (b as Row).text)
          .join('\n');
        const result = await finishAutomaticCapture(
          connection,
          { harness: 'pi', session: id, cwd: workspace },
          answer,
        );
        options.metric('stop', performance.now() - started, 0);
        if ('systemMessage' in result && typeof result.systemMessage === 'string')
          return {
            entries: [
              {
                type: 'custom_message' as const,
                customType: 'relory_status',
                content: result.systemMessage,
                display: true,
              },
            ],
          };
      } catch {
        options.warn(unavailable);
        return {
          entries: [
            {
              type: 'custom_message' as const,
              customType: 'relory_status',
              content: unavailable,
              display: true,
            },
          ],
        };
      }
    },
    context<Message>(event: { messages: Message[] }) {
      const messages = event.messages;
      const latest = messages.findLastIndex(
        (m) =>
          object(m) &&
          m.role === 'custom' &&
          m.customType === customType &&
          object(m.details) &&
          m.details.session_id === session,
      );
      return {
        messages: messages.filter(
          (m, index) =>
            !object(m) || m.role !== 'custom' || m.customType !== customType || index === latest,
        ),
      };
    },
  };
}
