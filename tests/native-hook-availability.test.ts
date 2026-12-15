import { createServer } from 'node:net';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, vi } from 'vitest';
import { nativeLifecycleHooks, withNativeLifecycle } from '../scripts/native-lifecycle-settings.js';
import { runNativeMemory } from '../scripts/native-memory.js';
import * as checkpoint from '../scripts/private-checkpoint.js';
import { nativeHandoffPrompt } from './direct-handoff-clients.js';

const connection = { url: 'http://127.0.0.1:1/mcp', token: 'ctx_' + 'a'.repeat(43) };
const event = (name: string, data = {}) =>
  JSON.stringify({ hook_event_name: name, session_id: randomUUID(), cwd: process.cwd(), ...data });

test('bundled and project-local hook definitions treat prompt and stop failures as advisory', async () => {
  for (const harness of ['claude', 'codex'] as const) {
    const root =
      harness === 'claude' ? 'integrations/claude/relory' : 'integrations/native/plugins/relory';
    const { hooks } = JSON.parse(await readFile(root + '/hooks/hooks.json', 'utf8'));
    const configured = nativeLifecycleHooks(harness, 'relory', {
      nodePath: '/node',
      scriptPath: '/native-memory.mjs',
      credentialPath: '/private/credential.json',
    });
    for (const group of [hooks, configured]) {
      expect(group.UserPromptSubmit[0].hooks[0]).toMatchObject({ timeout: 8 });
      expect(group.UserPromptSubmit[0].hooks[0].onFailure).toBeUndefined();
      expect(group.Stop[0].hooks[0]).toMatchObject({ timeout: 10 });
      expect(group.Stop[0].hooks[0].onFailure).toBeUndefined();
      expect(group.PreToolUse[0].hooks[0]).toMatchObject({ timeout: 8, onFailure: 'block' });
    }
  }
});

test.each([
  ['UserPromptSubmit', 'prompt'],
  ['Stop', 'checkpoint'],
] as const)(
  'the bundled Codex %s hook can report slow Keychain failure before Codex kills it',
  async (name, action) => {
    const directory = await realpath(await mkdtemp(join(tmpdir(), 'relory-stop-timeout-')));
    try {
      const plugin = resolve('integrations/native/plugins/relory');
      const { hooks } = JSON.parse(await readFile(join(plugin, 'hooks/hooks.json'), 'utf8'));
      const handler = hooks[name][0].hooks[0];
      const runtime = join(directory, 'runtime.mjs');
      const preload = join(directory, 'keychain-fixture.mjs');
      await copyFile(join(plugin, 'scripts/runtime.mjs'), runtime);
      await writeFile(
        join(directory, 'approved-endpoints.json'),
        JSON.stringify(['https://127.0.0.1:1/mcp']),
      );
      await writeFile(
        preload,
        `import childProcess from 'node:child_process';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
Object.defineProperty(process, 'platform', { value: 'darwin' });
os.homedir = () => process.cwd();
childProcess.spawn = (file, args, options) =>
  file === '/usr/bin/security'
    ? spawn(process.execPath, ['-e', 'setTimeout(() => { process.exitCode = 44; }, 2400)'], options)
    : spawn(file, args, options);
syncBuiltinESMExports();`,
      );
      const execute = promisify(execFile);
      const result = execute(process.execPath, ['--import', preload, runtime, action], {
        cwd: directory,
        timeout: handler.timeout * 1000,
      });
      result.child.stdin!.end(event(name, { cwd: directory }));
      const { stdout, stderr } = await result;
      expect(stderr).toBe('');
      expect(JSON.parse(stdout)).toEqual({
        systemMessage:
          'Relory memory is unavailable; retrieval/save is unconfirmed. Run plugin setup.',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test('reconfiguration upgrades only the original two-second hooks and preserves other hooks', () => {
  const checkpoint = {
    nodePath: '/node',
    scriptPath: '/native-memory.mjs',
    credentialPath: '/private/credential.json',
  };
  for (const harness of ['claude', 'codex'] as const) {
    for (const setup of [checkpoint, undefined]) {
      const desired = nativeLifecycleHooks(harness, 'relory', setup);
      const old = structuredClone(desired);
      for (const groups of Object.values(old))
        for (const group of groups) for (const handler of group.hooks) handler.timeout = 2;
      const other = { hooks: [{ type: 'command', command: '/unrelated', timeout: 2 }] };
      const current = { ...old, Stop: [other, ...old.Stop] };
      const updated = withNativeLifecycle({ hooks: current }, harness, 'relory', setup);
      expect(updated.hooks).toEqual({ ...desired, Stop: [other, ...desired.Stop] });
      expect(withNativeLifecycle(updated, harness, 'relory', setup)).toEqual(updated);
      old.UserPromptSubmit[0]!.hooks[0]!.timeout = 97;
      expect(() => withNativeLifecycle({ hooks: current }, harness, 'relory', setup)).toThrow(
        /review/,
      );
    }
  }
});

test('a disconnected Relory server returns a prompt notice without a blocking decision', async () => {
  const socket = createServer();
  await new Promise<void>((resolve) => socket.listen(0, '127.0.0.1', resolve));
  const address = socket.address();
  if (!address || typeof address === 'string') throw Error('Expected loopback port');
  await new Promise<void>((resolve) => socket.close(() => resolve()));
  for (const harness of ['claude', 'codex'] as const) {
    expect(
      await runNativeMemory(
        event('UserPromptSubmit', { prompt: 'Summarize the test results.' }),
        harness,
        {
          ...connection,
          url: `http://127.0.0.1:${address.port}/mcp`,
        },
      ),
    ).toEqual({ systemMessage: 'Relory context is unavailable for this turn.' });
    expect(
      await nativeHandoffPrompt(`http://127.0.0.1:${address.port}/mcp`, connection.token, harness),
    ).toEqual({ systemMessage: 'Relory context is unavailable for this turn.' });
  }
});

test('the packaged Codex guard permits ordinary tools and valid inbox calls and rejects sensitive input after a slow Keychain lookup', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'relory-packaged-guard-')));
  try {
    const plugin = resolve('integrations/native/plugins/relory');
    const preload = join(directory, 'keychain-fixture.mjs');
    for (const file of ['source-protection.mjs', 'runtime.mjs'])
      await copyFile(join(plugin, 'scripts', file), join(directory, file));
    await writeFile(
      join(directory, 'approved-endpoints.json'),
      JSON.stringify(['https://127.0.0.1:1/mcp']),
    );
    await writeFile(
      preload,
      `import childProcess from 'node:child_process';
import os from 'node:os';
import { syncBuiltinESMExports } from 'node:module';
const spawn = childProcess.spawn;
Object.defineProperty(process, 'platform', { value: 'darwin' });
os.homedir = () => process.cwd();
childProcess.spawn = (file, args, options) =>
  file === '/usr/bin/security'
    ? spawn(process.execPath, ['-e', 'setTimeout(() => process.stdout.write("ctx_" + "a".repeat(43)), 2400)'], options)
    : spawn(file, args, options);
syncBuiltinESMExports();`,
    );
    const handler = JSON.parse(await readFile(join(plugin, 'hooks/hooks.json'), 'utf8')).hooks
      .PreToolUse[0].hooks[0];
    const run = async (tool_name: string, tool_input: object) => {
      const result = promisify(execFile)(
        process.execPath,
        [
          '--import',
          preload,
          join(directory, 'source-protection.mjs'),
          handler.command.split(' ').at(-1),
        ],
        { cwd: directory, timeout: handler.timeout * 1000 },
      );
      result.child.stdin!.end(event('PreToolUse', { cwd: directory, tool_name, tool_input }));
      return JSON.parse((await result).stdout);
    };
    expect(await run('exec_command', { cmd: 'pwd' })).toEqual({});
    expect(await run('mcp__relory__handoff_inbox', {})).toEqual({});
    expect(
      await run('mcp__relory__handoff_inbox', { authorization: 'ctx_' + 'a'.repeat(43) }),
    ).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a legacy capture correction cannot reopen a completed turn', async () => {
  const capture = vi.spyOn(checkpoint, 'finishAutomaticCapture').mockResolvedValue({
    decision: 'block',
    reason: 'Store the previous message before finishing.',
  });
  try {
    for (const harness of ['claude', 'codex'] as const) {
      expect(await runNativeMemory(event('Stop'), harness, connection)).toEqual({
        systemMessage: 'Relory could not confirm this memory save.',
      });
    }
    capture.mockResolvedValue({});
    expect(await runNativeMemory(event('Stop'), 'codex', connection)).toEqual({});
  } finally {
    capture.mockRestore();
  }
});
