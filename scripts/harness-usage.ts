import { z } from 'zod';
import { uuid } from '../packages/domain/src/index.js';
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const harnessRunSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9_-]{1,80}$/),
  project_id: uuid,
  subject_id: uuid,
  credential_id: uuid,
  harness: z.enum(['claude_desktop_code', 'codex_cli']),
  label: z.string().trim().min(1).max(120),
  started_at: z.iso.datetime({ offset: true }),
  finished_at: z.iso.datetime({ offset: true }).nullable(),
  status: z.enum(['running', 'completed', 'failed', 'awaiting_review']),
  usage: z
    .strictObject({
      input_tokens: count,
      cache_read_tokens: count.nullable(),
      cache_write_tokens: count.nullable(),
      output_tokens: count,
      reasoning_tokens: count.nullable(),
      accounting_units: count,
    })
    .nullable(),
});
export const observationsSchema = z.strictObject({
  organization_id: uuid,
  generated_at: z.iso.datetime({ offset: true }),
  runs: z.array(harnessRunSchema).max(50),
});
export type HarnessRun = z.infer<typeof harnessRunSchema>;
type Usage = NonNullable<HarnessRun['usage']>;
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const numeric = (v: unknown) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null;
export function extractHarnessUsage(lines: string[], harness: HarnessRun['harness']): Usage | null {
  const requests = new Map<string, Usage>();
  let turn = 0,
    completed = false;
  for (const line of lines) {
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!object(e)) continue;
    if (harness === 'codex_cli') {
      if (e.type === 'turn.started') {
        turn++;
        completed = false;
      }
      if (e.type !== 'turn.completed' || !object(e.usage) || completed) continue;
      const u = e.usage,
        input = numeric(u.input_tokens),
        output = numeric(u.output_tokens);
      if (input === null || output === null) continue;
      requests.set(`turn_${turn}`, {
        input_tokens: input,
        output_tokens: output,
        cache_read_tokens: numeric(u.cached_input_tokens),
        cache_write_tokens: numeric(u.cache_write_input_tokens),
        reasoning_tokens: numeric(u.reasoning_output_tokens),
        accounting_units: 1,
      });
      completed = true;
    } else {
      if (
        e.type !== 'assistant' ||
        !object(e.message) ||
        !object(e.message.usage) ||
        typeof e.message.id !== 'string'
      )
        continue;
      const u = e.message.usage,
        plain = numeric(u.input_tokens),
        output = numeric(u.output_tokens),
        read = numeric(u.cache_read_input_tokens),
        write = numeric(u.cache_creation_input_tokens);
      if (plain === null || output === null) continue;
      const previous = requests.get(e.message.id);
      const usage = {
        input_tokens: plain + (read ?? 0) + (write ?? 0),
        output_tokens: output,
        cache_read_tokens: read,
        cache_write_tokens: write,
        reasoning_tokens: null,
        accounting_units: 1,
      };
      if (!Number.isSafeInteger(usage.input_tokens)) continue;
      if (!previous || output >= previous.output_tokens) requests.set(e.message.id, usage);
    }
  }
  if (!requests.size) return null;
  const result: Usage = {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
    accounting_units: requests.size,
  };
  for (const usage of requests.values()) {
    result.input_tokens += usage.input_tokens;
    result.output_tokens += usage.output_tokens;
    for (const key of ['cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens'] as const) {
      const value = usage[key];
      if (value === null) result[key] = null;
      else if (result[key] !== null) result[key] += value;
    }
  }
  return harnessRunSchema.shape.usage.parse(result);
}
