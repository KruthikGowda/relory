import { expect, test } from 'vitest';
import { claudePilotConfig } from '../scripts/claude-pilot-config.js';
const endpoint = 'http://127.0.0.1:3000/mcp/projects/00000000-0000-4000-8000-000000000001';
test('portable Claude configuration preserves unrelated settings and uses native hooks with private file references', () => {
  const next = claudePilotConfig(
    { theme: 'dark', permissions: { allow: ['Read'] } },
    '/usr/bin/node',
    "/private/team's kit/headers.mjs",
    '/private/guard.mjs',
    '/private/credential.json',
    endpoint,
  );
  expect(next.server).toMatchObject({ type: 'http', url: endpoint });
  expect(next.server).not.toHaveProperty('headers');
  expect(next.server.headersHelper).toContain("'\\''");
  expect(next.settings.theme).toBe('dark');
  expect((next.settings.permissions as { allow: string[] }).allow).toContain('Read');
  const hooks = next.settings.hooks as Record<string, unknown[]>;
  expect(hooks.UserPromptSubmit).toHaveLength(1);
  expect(hooks.Stop).toHaveLength(1);
  expect(hooks.PreToolUse).toHaveLength(2);
  expect(JSON.stringify(next)).not.toContain('Bearer');
});
test('portable setup rejects external cleartext, credential URLs and conflicting native controls', () => {
  for (const url of [
    endpoint.replace('127.0.0.1', 'example.com'),
    endpoint + '?secret=x',
    endpoint.replace('http://', 'http://user:pass@'),
  ])
    expect(() => claudePilotConfig({}, 'node', 'headers', 'guard', 'credential', url)).toThrow();
  expect(() =>
    claudePilotConfig(
      { disableAllHooks: true },
      'node',
      'headers',
      'guard',
      'credential',
      endpoint,
    ),
  ).toThrow();
});
