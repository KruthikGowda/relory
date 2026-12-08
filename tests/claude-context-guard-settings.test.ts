import { expect, test } from 'vitest';
import { mkdtemp, mkdir, readFile, writeFile, chmod, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  installClaudeContextGuard,
  withClaudeContextGuard,
} from '../scripts/claude-context-guard-settings.js';

test('upgrades the exact legacy matcher without duplicate scanning or replacing unrelated hooks', () => {
  const installed = withClaudeContextGuard({}, '/runtime/node', '/trusted/guard.mjs');
  const hooks = installed.hooks as { PreToolUse: { matcher: string; hooks: unknown[] }[] };
  const legacy = structuredClone(hooks.PreToolUse[0]!);
  legacy.matcher = 'mcp__organization[_-]context(?:[_-][a-z0-9]+)*__.*';
  const unrelated = { matcher: 'Read', hooks: [] };
  const next = withClaudeContextGuard(
    { hooks: { PreToolUse: [unrelated, legacy] } },
    '/runtime/node',
    '/trusted/guard.mjs',
  );
  expect(next.hooks).toEqual({ PreToolUse: [unrelated, hooks.PreToolUse[0]] });
  const matcher = new RegExp(hooks.PreToolUse[0]!.matcher);
  expect(matcher.test('mcp__relory__complete_task')).toBe(true);
  expect(matcher.test('mcp__organization-context-pilot__propose_context')).toBe(true);
  expect(matcher.test('mcp__slack__search')).toBe(false);
});

test('preserves existing settings, installs the fail-closed exec-form guard and is idempotent', () => {
  const before = {
    model: 'unchanged',
    hooks: { Stop: [{ matcher: '', hooks: [] }], PreToolUse: [{ matcher: 'Read', hooks: [] }] },
  };
  const next = withClaudeContextGuard(before, '/runtime/node', '/trusted/guard.mjs');
  expect(next.model).toBe('unchanged');
  expect(next.hooks).toMatchObject({
    Stop: before.hooks.Stop,
    PreToolUse: [
      before.hooks.PreToolUse[0],
      {
        hooks: [
          {
            command: '/runtime/node',
            args: ['/trusted/guard.mjs', 'claude'],
            onFailure: 'block',
            timeout: 15,
          },
        ],
      },
    ],
  });
  expect(withClaudeContextGuard(next, '/runtime/node', '/trusted/guard.mjs')).toEqual(next);
  expect(before.hooks.PreToolUse).toHaveLength(1);
  expect(() => withClaudeContextGuard(next, '/other/node', '/trusted/guard.mjs')).toThrow();
  for (const value of [
    null,
    [],
    { disableAllHooks: true },
    { hooks: [] },
    { hooks: { PreToolUse: {} } },
  ])
    expect(() => withClaudeContextGuard(value, '/runtime/node', '/trusted/guard.mjs')).toThrow();
});

test('writes only private project settings and refuses unsafe or linked settings', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'context-guard-settings-'));
  try {
    await installClaudeContextGuard(workspace);
    const file = join(workspace, '.claude/settings.local.json');
    const first = await readFile(file, 'utf8');
    await installClaudeContextGuard(workspace);
    expect(await readFile(file, 'utf8')).toBe(first);
    await chmod(file, 0o644);
    await expect(installClaudeContextGuard(workspace)).rejects.toThrow();
    expect(await readFile(file, 'utf8')).toBe(first);
    await rm(file);
    const target = join(workspace, 'outside.json');
    await writeFile(target, '{}', { mode: 0o600 });
    await symlink(target, file);
    await expect(installClaudeContextGuard(workspace)).rejects.toThrow();
    expect(await readFile(target, 'utf8')).toBe('{}');
    await rm(join(workspace, '.claude'), { recursive: true });
    const other = join(workspace, 'other');
    await mkdir(other, { mode: 0o700 });
    await symlink(other, join(workspace, '.claude'));
    await expect(installClaudeContextGuard(workspace)).rejects.toThrow();
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
