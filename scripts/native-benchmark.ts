/** Test child isolation only. Never change the environment of a user's live harness. */
export function nativeBenchmarkEnvironment(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const child = { ...parent };
  for (const key of [
    'CODEX_APP_TOOLS_PIPE_PATH',
    'CODEX_APP_RUNTIME_CLI_PATH',
    'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
    'CODEX_SESSION_ID',
    'CODEX_THREAD_ID',
    'CODEX_TOOL_CALL_ID',
  ])
    delete child[key];
  return child;
}

type Row = Record<string, unknown>;
const object = (value: unknown): value is Row =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const stages = new Set([
  'thread_start_create_thread',
  'thread_start_total',
  'startup_prewarm_create_turn_context',
  'startup_prewarm_build_tools',
  'startup_prewarm_build_prompt',
  'startup_prewarm_websocket_warmup',
  'startup_prewarm_total',
  'startup_prewarm_resolve',
]);
const events = new Set([
  'codex.api_request',
  'codex.conversation_starts',
  'codex.startup_phase',
  'codex.websocket_connect',
  'codex.websocket_request',
  'codex.user_prompt',
  'codex.turn_ttft',
  'codex.sse_event',
]);
export type NativeTraceEvent = {
  event: string;
  stage?: string;
  responseCompleted?: boolean;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
};

/** Closed numeric/event allowlist. No body, prompt, answer, tool output or identity survives. */
export function nativeTraceMetadata(packet: unknown): NativeTraceEvent[] {
  if (!object(packet) || !Array.isArray(packet.resourceLogs)) return [];
  const output: NativeTraceEvent[] = [];
  for (const resource of packet.resourceLogs) {
    if (!object(resource) || !Array.isArray(resource.scopeLogs)) continue;
    for (const scope of resource.scopeLogs) {
      if (!object(scope) || !Array.isArray(scope.logRecords)) continue;
      for (const record of scope.logRecords) {
        if (!object(record) || !Array.isArray(record.attributes)) continue;
        const attributes = record.attributes;
        const value = (key: string): unknown => {
          const matches = attributes.filter((a) => object(a) && a.key === key);
          if (matches.length !== 1 || !object(matches[0]) || !object(matches[0].value))
            return undefined;
          const v = matches[0].value;
          return v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue;
        };
        const event = value('event.name');
        if (typeof event !== 'string' || !events.has(event)) continue;
        const row: NativeTraceEvent = { event };
        const stage = value('startup.phase');
        if (typeof stage === 'string' && stages.has(stage)) row.stage = stage;
        if (event === 'codex.sse_event' && value('event.kind') === 'response.completed')
          row.responseCompleted = true;
        for (const [attribute, field] of [
          ['duration_ms', 'durationMs'],
          ['input_token_count', 'inputTokens'],
          ['output_token_count', 'outputTokens'],
          ['cached_token_count', 'cachedInputTokens'],
        ] as const) {
          const v = value(attribute);
          if (typeof v !== 'number' && !(typeof v === 'string' && /^\d{1,15}$/.test(v))) continue;
          const number = Number(v);
          if (Number.isSafeInteger(number) && number >= 0) row[field] = number;
        }
        output.push(row);
      }
    }
  }
  return output;
}

export function nativeResponseUsage(events: readonly NativeTraceEvent[]) {
  const prewarmObserved = events.some((e) => e.stage === 'startup_prewarm_websocket_warmup');
  const responses = events.filter((e) => e.responseCompleted);
  const prewarms = prewarmObserved
    ? responses.filter((e) => e.inputTokens === 2 && e.outputTokens === 0)
    : [];
  const taskResponses = responses.filter((e) => !prewarms.includes(e));
  return {
    responseCount: responses.length,
    startupPrewarmCount: prewarms.length,
    taskResponseCount: taskResponses.length,
    unknownUsageCount: responses.filter(
      (e) => e.inputTokens === undefined || e.outputTokens === undefined,
    ).length,
    taskInputTokens: taskResponses.reduce((n, e) => n + (e.inputTokens ?? 0), 0),
    taskOutputTokens: taskResponses.reduce((n, e) => n + (e.outputTokens ?? 0), 0),
  };
}

/** A fresh one-task trial cannot claim low overhead if its enabled capture never ran. */
export function qualifyNativeSave(evidence: {
  enabled: boolean;
  taskCount: number;
  completed: boolean;
  publicationCount: number;
  savedAnswerMatches: boolean;
}) {
  const result = (qualified: boolean, reason: string) => ({ qualified, reason });
  if (
    ![evidence.taskCount, evidence.publicationCount].every((n) => Number.isSafeInteger(n) && n >= 0)
  )
    return result(false, 'invalid_evidence');
  if (!evidence.enabled)
    return evidence.taskCount === 0 && evidence.publicationCount === 0
      ? result(true, 'disabled_control')
      : result(false, 'unexpected_participation');
  if (evidence.taskCount !== 1) return result(false, 'missing_or_ambiguous_task');
  if (!evidence.completed) return result(false, 'incomplete_task');
  if (evidence.publicationCount === 0) return result(false, 'missing_publication');
  if (!evidence.savedAnswerMatches) return result(false, 'answer_mismatch');
  return result(true, 'verified_capture');
}
