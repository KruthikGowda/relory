import { expect, test } from 'vitest';
import {
  nativeBenchmarkEnvironment,
  nativeTraceMetadata,
  nativeResponseUsage,
  qualifyNativeSave,
} from '../scripts/native-benchmark.js';

test('standalone benchmark children do not borrow the parent desktop identity or IPC', () => {
  const parent = {
    CODEX_APP_TOOLS_PIPE_PATH: '/private/fixture.sock',
    CODEX_APP_RUNTIME_CLI_PATH: '/private/fixture-cli',
    CODEX_INTERNAL_ORIGINATOR_OVERRIDE: 'Codex_Desktop',
    CODEX_SESSION_ID: 'parent-session',
    CODEX_THREAD_ID: 'parent-thread',
    CODEX_TOOL_CALL_ID: 'parent-call',
    CODEX_PERMISSION_PROFILE: 'read-only-policy',
    CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY: 'workspace-policy',
    CODEX_HOME: '/private/configuration',
    PATH: '/usr/bin',
    OPENAI_API_KEY: 'fixture-provider-value',
  };
  const child = nativeBenchmarkEnvironment(parent);
  for (const key of [
    'CODEX_APP_TOOLS_PIPE_PATH',
    'CODEX_APP_RUNTIME_CLI_PATH',
    'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
    'CODEX_SESSION_ID',
    'CODEX_THREAD_ID',
    'CODEX_TOOL_CALL_ID',
  ])
    expect(child).not.toHaveProperty(key);
  for (const key of [
    'CODEX_PERMISSION_PROFILE',
    'CODEX_TASK_WORKSPACE_VERIFYING_IDENTITY',
    'CODEX_HOME',
    'PATH',
    'OPENAI_API_KEY',
  ])
    expect(child[key]).toBe(parent[key as keyof typeof parent]);
  expect(parent.CODEX_THREAD_ID).toBe('parent-thread');
});

const packet = (attributes: unknown[], extra: Record<string, unknown> = {}) => ({
  resourceLogs: [{ scopeLogs: [{ logRecords: [{ attributes, ...extra }] }] }],
});
const attr = (key: string, value: unknown) => ({ key, value: { stringValue: value } });

test('trace filtering retains only counts and fixed events, never sensitive telemetry fields', () => {
  const hidden = 'private fixture content';
  const result = nativeTraceMetadata(
    packet(
      [
        attr('event.name', 'codex.sse_event'),
        attr('event.kind', 'response.completed'),
        attr('input_token_count', '123'),
        attr('output_token_count', '8'),
        attr('cached_token_count', '64'),
        ...['prompt', 'answer', 'tool_output', 'authorization', 'user.email', 'model'].map((k) =>
          attr(k, hidden),
        ),
      ],
      { body: { stringValue: hidden } },
    ),
  );
  expect(result).toEqual([
    {
      event: 'codex.sse_event',
      responseCompleted: true,
      inputTokens: 123,
      outputTokens: 8,
      cachedInputTokens: 64,
    },
  ]);
  expect(JSON.stringify(result)).not.toContain(hidden);
});

test('unknown events, stages, duplicate keys and nonnumeric counts cannot smuggle content', () => {
  expect(nativeTraceMetadata(packet([attr('event.name', 'private fixture event')]))).toEqual([]);
  const result = nativeTraceMetadata(
    packet([
      attr('event.name', 'codex.sse_event'),
      attr('event.kind', 'response.completed'),
      attr('startup.phase', 'private fixture stage'),
      attr('input_token_count', '100'),
      attr('input_token_count', '200'),
      attr('output_token_count', 'private fixture text'),
      attr('cached_token_count', '-4'),
    ]),
  );
  expect(result).toEqual([{ event: 'codex.sse_event', responseCompleted: true }]);
  expect(nativeResponseUsage(result).unknownUsageCount).toBe(1);
});

test('startup prewarming is separated from task requests and cached input is not added twice', () => {
  expect(
    nativeResponseUsage([
      { event: 'codex.startup_phase', stage: 'startup_prewarm_websocket_warmup' },
      { event: 'codex.sse_event', responseCompleted: true, inputTokens: 2, outputTokens: 0 },
      {
        event: 'codex.sse_event',
        responseCompleted: true,
        inputTokens: 100,
        outputTokens: 5,
        cachedInputTokens: 80,
      },
    ]),
  ).toEqual({
    responseCount: 2,
    startupPrewarmCount: 1,
    taskResponseCount: 1,
    unknownUsageCount: 0,
    taskInputTokens: 100,
    taskOutputTokens: 5,
  });
});

test('a tiny response is not labelled prewarming without a startup prewarm event', () => {
  expect(
    nativeResponseUsage([
      { event: 'codex.sse_event', responseCompleted: true, inputTokens: 2, outputTokens: 0 },
    ]).taskResponseCount,
  ).toBe(1);
});

const saved = {
  enabled: true,
  taskCount: 1,
  completed: true,
  publicationCount: 1,
  savedAnswerMatches: true,
};

test('fresh native qualification requires a completed capture and matching saved answer', () => {
  expect(qualifyNativeSave(saved)).toEqual({ qualified: true, reason: 'verified_capture' });
});

test('a skipped enabled hook cannot masquerade as low overhead', () => {
  expect(qualifyNativeSave({ ...saved, taskCount: 0, publicationCount: 0 })).toEqual({
    qualified: false,
    reason: 'missing_or_ambiguous_task',
  });
  expect(qualifyNativeSave({ ...saved, taskCount: 2 }).qualified).toBe(false);
});

test('unfinished tasks and absent receipts remain unqualified', () => {
  expect(qualifyNativeSave({ ...saved, completed: false }).reason).toBe('incomplete_task');
  expect(qualifyNativeSave({ ...saved, publicationCount: 0 }).reason).toBe('missing_publication');
});

test('a receipt without exact answer retention cannot qualify capture', () => {
  expect(qualifyNativeSave({ ...saved, savedAnswerMatches: false })).toEqual({
    qualified: false,
    reason: 'answer_mismatch',
  });
});

test('disabled controls must have no lifecycle or publication participation', () => {
  expect(
    qualifyNativeSave({ ...saved, enabled: false, taskCount: 0, publicationCount: 0 }),
  ).toEqual({ qualified: true, reason: 'disabled_control' });
  expect(qualifyNativeSave({ ...saved, enabled: false }).qualified).toBe(false);
});

test('invalid evidence cannot produce a passing qualification', () => {
  for (const n of [-1, NaN, Infinity, 0.5]) {
    expect(qualifyNativeSave({ ...saved, taskCount: n }).reason).toBe('invalid_evidence');
    expect(qualifyNativeSave({ ...saved, publicationCount: n }).qualified).toBe(false);
  }
});
