import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { managedMemoryHook } from '../scripts/managed-memory.js';
import { managedWorkspace, normalizeManagedRepository } from '../scripts/workspace-remote.js';
import { teamMcp } from '../scripts/team-runtime.js';
import {
  workspaceConsent,
  workspaceConsentIdentity,
  resetWorkspaceConsent,
} from '../scripts/workspace-consent.js';

const exec = promisify(execFile);
const project = '11111111-1111-4111-8111-111111111111';
const record = '22222222-2222-4222-8222-222222222222';
const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
const reply = (value: unknown) => ({
  result: { content: [{ type: 'text', text: JSON.stringify(value) }] },
});
async function fixture(origin = 'https://github.com/Example/Widget.git') {
  const base = await mkdtemp(join(tmpdir(), 'relory-managed-test-'));
  temporary.push(base);
  const cwd = join(base, 'workspace');
  await mkdir(cwd);
  const git = async (...args: string[]) =>
    exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd });
  await git('init', '-q');
  await git('config', 'user.name', 'Fixture');
  await git('config', 'user.email', 'fixture@example.invalid');
  await git('remote', 'add', 'origin', origin);
  await writeFile(join(cwd, 'src.ts'), 'export interface Item {\n  name: string;\n}\n');
  await git('add', 'src.ts');
  await git('commit', '-qm', 'fixture');
  return { cwd, base, directory: join(base, 'private'), git };
}

test('normalizes credential-free GitHub and GitLab HTTPS and SSH remotes', () => {
  expect(normalizeManagedRepository('https://GitHub.com/Example/Widget.git')).toBe(
    'github.com/example/widget',
  );
  expect(normalizeManagedRepository('git@GitLab.example.com:Group/Sub/Widget.git')).toBe(
    'gitlab.example.com/group/sub/widget',
  );
  expect(normalizeManagedRepository('ssh://git@github.com/Example/Widget.git')).toBe(
    'github.com/example/widget',
  );
  for (const remote of [
    'https://user:password@github.com/example/widget.git',
    'https://token@github.com/example/widget',
    'https://github.com/example/widget?token=hidden',
    'https://github.com/example/../other/widget',
    'file:///workspace/example/widget',
    '/workspace/example/widget',
    'git@github.com:example/%2e%2e/widget',
  ])
    expect(normalizeManagedRepository(remote)).toBeUndefined();
});

test('captures screened declarations, retries only after verification and deduplicates receipts', async () => {
  const f = await fixture();
  const input = { cwd: f.cwd, session_id: 'session_fixture' };
  const calls: { name: string; args: Record<string, unknown> }[] = [];
  let ready = false,
    available = false;
  const call = async (name: string, args: Record<string, unknown>) => {
    calls.push({ name, args });
    if (name === 'ensure_workspace')
      return reply(ready ? { status: 'ok', project: { id: project } } : { status: 'pending' });
    return available ? reply({ status: 'ok', id: record, version: 1 }) : reply({ status: 'error' });
  };
  await managedMemoryHook('prompt', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  await writeFile(
    join(f.cwd, 'src.ts'),
    'export interface Item {\n  name: string;\n  count: number;\n}\n',
  );
  await writeFile(join(f.cwd, 'notes.md'), 'Private document that must never be captured.');
  await managedMemoryHook('stop', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  expect(calls.filter((c) => c.name === 'propose_context')).toHaveLength(0);
  ready = true;
  await managedMemoryHook('prompt', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  const failed = calls.find((c) => c.name === 'propose_context')!;
  expect(failed.args).toMatchObject({ project, reusable: false, kind: 'observation' });
  expect(String(failed.args.content)).toContain('count: number');
  expect(JSON.stringify(calls)).not.toContain(f.cwd);
  expect(JSON.stringify(calls)).not.toContain('Private document');
  expect(calls[0]?.args).toEqual({ repository: 'github.com/example/widget', confirmed: true });
  available = true;
  await managedMemoryHook('prompt', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  const attempts = calls.filter((c) => c.name === 'propose_context');
  expect(attempts).toHaveLength(2);
  expect(attempts[1]?.args.idempotency_key).toBe(attempts[0]?.args.idempotency_key);
  await managedMemoryHook('prompt', input, 'identity-fixture', call, {
    directory: f.directory,
    consent: async () => true,
  });
  expect(calls.filter((c) => c.name === 'propose_context')).toHaveLength(2);
});

test('does not select another project without a valid origin or reuse a different identity queue', async () => {
  const f = await fixture('https://gitlab.example.com/group/widget.git');
  expect(await managedWorkspace(f.cwd)).toMatchObject({
    repository: 'gitlab.example.com/group/widget',
  });
  const calls: string[] = [];
  const call = async (name: string) => {
    calls.push(name);
    return reply({ status: 'pending' });
  };
  const input = { cwd: f.cwd, session_id: 'session_fixture' };
  await managedMemoryHook('prompt', input, 'identity-one', call, {
    directory: f.directory,
    consent: async () => true,
  });
  await writeFile(join(f.cwd, 'src.ts'), 'export type Item = { count: number };\n');
  await managedMemoryHook('stop', input, 'identity-one', call, {
    directory: f.directory,
    consent: async () => true,
  });
  calls.length = 0;
  await managedMemoryHook('prompt', input, 'identity-two', call, {
    directory: f.directory,
    consent: async () => true,
  });
  expect(calls).toEqual(['ensure_workspace']);
  await f.git('remote', 'remove', 'origin');
  calls.length = 0;
  await managedMemoryHook('prompt', input, 'identity-one', call, {
    directory: f.directory,
    consent: async () => true,
  });
  await managedMemoryHook('stop', input, 'identity-one', call, {
    directory: f.directory,
    consent: async () => true,
  });
  expect(calls).toEqual([]);
});

test('managed tool rejects unscoped or reusable proposals before transport', async () => {
  const connect = async () => {
    throw Error('Transport should not run');
  };
  for (const args of [
    { content: 'A fact' },
    { project, reusable: true, content: 'A fact' },
    { project, workspace: '/private/workspace', content: 'A fact' },
  ]) {
    const result = await teamMcp(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'propose_context', arguments: args },
      },
      'https://example.invalid',
      'codex',
      connect,
    );
    expect(result?.error?.message).toContain('Select an authorized project');
  }
});

test('consent is explicit, scoped, remembered, and reset locally', async () => {
  const base = await mkdtemp(join(tmpdir(), 'relory-consent-test-'));
  temporary.push(base);
  const directory = join(base, 'choices');
  const repo = 'github.com/example/widget';
  const other = 'gitlab.example.com/group/widget';
  const identity = workspaceConsentIdentity('https://example.invalid/mcp', 'synthetic-credential');
  let asked = 0;
  const yes = {
    directory,
    prompt: async () => {
      asked++;
      return true;
    },
  };
  expect(await workspaceConsent(repo, identity, { directory, prompt: async () => undefined })).toBe(
    false,
  );
  expect(await workspaceConsent(repo, identity, yes)).toBe(true);
  expect(await workspaceConsent(repo, identity, yes)).toBe(true);
  expect(asked).toBe(1);
  expect(await workspaceConsent(other, identity, { directory, prompt: async () => false })).toBe(
    false,
  );
  expect(await workspaceConsent(other, identity, yes)).toBe(false);
  expect(asked).toBe(1);
  expect(
    await workspaceConsent(repo, 'different identity', { directory, prompt: async () => false }),
  ).toBe(false);
  await resetWorkspaceConsent(repo, identity, { directory });
  expect(await workspaceConsent(repo, identity, { directory, prompt: async () => false })).toBe(
    false,
  );
});

test('declining consent prevents baseline capture and all repository requests', async () => {
  const f = await fixture();
  const calls: string[] = [];
  const options = { directory: f.directory, consent: async () => false };
  const input = { cwd: f.cwd, session_id: 'session_fixture' };
  const call = async (name: string) => {
    calls.push(name);
    return {};
  };
  await managedMemoryHook('prompt', input, 'identity-fixture', call, options);
  await writeFile(join(f.cwd, 'src.ts'), 'export type Item = { count: number };\n');
  await managedMemoryHook('stop', input, 'identity-fixture', call, options);
  expect(calls).toEqual([]);
  await expect(readdir(f.directory)).rejects.toMatchObject({ code: 'ENOENT' });
});
