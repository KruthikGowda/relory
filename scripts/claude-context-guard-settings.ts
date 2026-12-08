import { mkdir, readFile, rename, writeFile, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { assertPrivateDirectory, readPrivateFile } from '../packages/security/src/index.js';

const matcher = 'mcp__(?:relory|organization[_-]context)(?:[_-][a-z0-9]+)*__.*';
const legacyMatcher = 'mcp__organization[_-]context(?:[_-][a-z0-9]+)*__.*';
type Settings = Record<string, unknown>;
const object = (value: unknown): value is Settings =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export function withClaudeContextGuard(
  value: unknown,
  nodePath: string,
  guardPath: string,
): Settings {
  if (!object(value) || value.disableAllHooks === true)
    throw new Error('Claude settings cannot enforce the context guard');
  if (value.hooks !== undefined && !object(value.hooks))
    throw new Error('Invalid existing Claude hooks');
  const hooks = (value.hooks ?? {}) as Settings;
  if (hooks.PreToolUse !== undefined && !Array.isArray(hooks.PreToolUse))
    throw new Error('Invalid existing Claude PreToolUse hooks');
  const entries = (hooks.PreToolUse ?? []) as unknown[];
  const desired = {
    matcher,
    hooks: [
      {
        type: 'command',
        command: nodePath,
        args: [guardPath, 'claude'],
        timeout: 15,
        onFailure: 'block',
      },
    ],
  };
  const existing = entries.filter(
    (entry) => object(entry) && [matcher, legacyMatcher].includes(String(entry.matcher)),
  );
  if (
    existing.length > 1 ||
    (existing.length === 1 &&
      JSON.stringify(existing[0]) !==
        JSON.stringify({ ...desired, matcher: (existing[0] as Settings).matcher }))
  )
    throw new Error('Existing context guard differs; review before replacing');
  return {
    ...value,
    hooks: {
      ...hooks,
      PreToolUse: existing.length
        ? entries.map((entry) => (entry === existing[0] ? desired : entry))
        : [...entries, desired],
    },
  };
}

/** Project-local native hook: no daemon, package install, or global settings change. */
export async function installClaudeContextGuard(workspace: string): Promise<void> {
  const directory = join(workspace, '.claude');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(directory);
  const file = join(directory, 'settings.local.json');
  let before: string | undefined;
  try {
    before = (await readPrivateFile(file, 128 * 1024)).toString('utf8');
  } catch (error) {
    // Only a missing file is eligible for creation. Permission and symlink errors fail closed.
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
  const next =
    JSON.stringify(
      withClaudeContextGuard(
        before === undefined ? {} : JSON.parse(before),
        process.execPath,
        resolve('examples/hooks/context-guard.mjs'),
      ),
      null,
      2,
    ) + '\n';
  if (next === before) return;
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, next, { flag: 'wx', mode: 0o600 });
  try {
    const current = await readFile(file, 'utf8').catch((error: unknown) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')
        return undefined;
      throw error;
    });
    if (current !== before)
      throw new Error('Claude settings changed concurrently; retry guard setup');
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}
