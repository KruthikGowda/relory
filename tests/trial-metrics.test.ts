import { expect, test } from 'vitest';
import { summarizeHarness } from '../scripts/trial-metrics.js';
test('uses final provider counters and completed tools without copying payloads or counting streaming starts twice', () => {
  const codex = [
    { type: 'item.started', item: { type: 'mcp_tool_call', tool: 'start_task' } },
    {
      type: 'item.completed',
      item: { type: 'mcp_tool_call', tool: 'start_task', arguments: { query: 'PRIVATE CANARY' } },
    },
    {
      type: 'turn.completed',
      usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 },
    },
  ]
    .map((value) => JSON.stringify(value))
    .join('\n');
  expect(summarizeHarness('codex', codex)).toMatchObject({
    tools: ['start_task'],
    tool_count: 1,
    usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 },
  });
  expect(JSON.stringify(summarizeHarness('codex', codex))).not.toContain('PRIVATE CANARY');
  const claude = [
    {
      type: 'assistant',
      message: {
        content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'PRIVATE CANARY' } }],
      },
    },
    {
      type: 'result',
      is_error: false,
      usage: {
        input_tokens: 20,
        cache_read_input_tokens: 80,
        cache_creation_input_tokens: 30,
        output_tokens: 10,
        private_field: 'PRIVATE CANARY',
      },
    },
  ]
    .map((value) => JSON.stringify(value))
    .join('\n');
  expect(summarizeHarness('claude', claude)).toMatchObject({
    tools: ['Read'],
    usage: {
      input_tokens: 20,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 30,
      output_tokens: 10,
    },
  });
  expect(JSON.stringify(summarizeHarness('claude', claude))).not.toContain('PRIVATE CANARY');
});
test('marks native model failures and tolerates non-JSON diagnostic lines', () => {
  expect(summarizeHarness('codex', 'diagnostic\n{"type":"turn.failed"}')).toMatchObject({
    events: 1,
    reported_error: true,
  });
  expect(summarizeHarness('claude', '{"type":"result","is_error":true}')).toMatchObject({
    reported_error: true,
  });
});
