import { expect, test } from 'vitest';
import { extractHarnessUsage, observationsSchema } from '../scripts/harness-usage.js';
test('Claude counters deduplicate streamed messages and include cache exactly once without retaining content', () => {
  const event = (id: string, output: number) =>
    JSON.stringify({
      type: 'assistant',
      message: {
        id,
        content: 'PRIVATE_SOURCE_CANARY',
        usage: {
          input_tokens: 3,
          cache_read_input_tokens: 40,
          cache_creation_input_tokens: 7,
          output_tokens: output,
        },
      },
    });
  const usage = extractHarnessUsage(
    [event('a', 2), event('a', 5), event('b', 4)],
    'claude_desktop_code',
  );
  expect(usage).toEqual({
    input_tokens: 100,
    cache_read_tokens: 80,
    cache_write_tokens: 14,
    output_tokens: 9,
    reasoning_tokens: null,
    accounting_units: 2,
  });
  expect(JSON.stringify(usage)).not.toContain('PRIVATE_SOURCE_CANARY');
});
test('Codex input already includes cache and duplicate completion is ignored', () => {
  const lines = [
    JSON.stringify({ type: 'turn.started' }),
    ...Array(2).fill(
      JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 100,
          cached_input_tokens: 80,
          output_tokens: 10,
          reasoning_output_tokens: 4,
        },
      }),
    ),
  ];
  expect(extractHarnessUsage(lines, 'codex_cli')).toEqual({
    input_tokens: 100,
    cache_read_tokens: 80,
    cache_write_tokens: null,
    output_tokens: 10,
    reasoning_tokens: 4,
    accounting_units: 1,
  });
  expect(
    extractHarnessUsage(
      [
        'not json',
        JSON.stringify({ type: 'turn.completed', usage: { input_tokens: -3, output_tokens: 1 } }),
      ],
      'codex_cli',
    ),
  ).toBeNull();
  expect(
    observationsSchema.safeParse({
      organization_id: '00000000-0000-4000-8000-000000000001',
      generated_at: new Date().toISOString(),
      runs: [],
      transcript: 'PRIVATE_SOURCE_CANARY',
    }).success,
  ).toBe(false);
});
