type Event = {
  type?: string;
  item?: { type?: string; tool?: string };
  usage?: unknown;
  is_error?: boolean;
  message?: { content?: { type?: string; name?: string }[] };
};
/** Harness counters are provider-specific; never compare their token totals as identical units. */
export function summarizeHarness(harness: 'claude' | 'codex', output: string) {
  const events: Event[] = output.split('\n').flatMap((line) => {
    try {
      const value: unknown = JSON.parse(line);
      return value && typeof value === 'object' ? [value as Event] : [];
    } catch {
      return [];
    }
  });
  const tools: string[] = [];
  let usage: Record<string, number> = {};
  let reportedError = false;
  for (const event of events) {
    if (harness === 'codex') {
      if (event.type === 'item.completed') {
        if (event.item?.type === 'mcp_tool_call') tools.push(String(event.item.tool));
        if (event.item?.type === 'command_execution') tools.push('shell');
      }
      if (event.type === 'turn.completed') usage = numericFields(event.usage);
      if (event.type === 'turn.failed' || event.type === 'error') reportedError = true;
    } else {
      if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        for (const part of event.message.content)
          if (part.type === 'tool_use' && typeof part.name === 'string') tools.push(part.name);
      }
      if (event.type === 'result') {
        usage = numericFields(event.usage);
        reportedError = event.is_error === true;
      }
    }
  }
  return {
    events: events.length,
    tools,
    tool_count: tools.length,
    usage,
    reported_error: reportedError,
  };
}
function numericFields(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object') return {};
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, n]) => /^[a-z_]+$/.test(key) && typeof n === 'number' && Number.isFinite(n) && n >= 0,
    ),
  );
}
