import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest';
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  realpath,
  symlink,
  link,
  readFile,
  unlink,
} from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { extractNativeEditPaths, checkedNativeEditPaths } from '../scripts/native-edit-paths.js';
import { nativeEditCheck, rememberNativeTask } from '../scripts/private-checkpoint.js';
import { canonicalHash } from '../packages/security/src/index.js';
import { ContextService } from '../packages/application/src/index.js';
import { contextHookSchema } from '../packages/domain/src/index.js';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';

let root: string, cache: string, f: Awaited<ReturnType<typeof fixture>>;
let app: Awaited<ReturnType<typeof buildApp>>, service: ContextService;
const logs: string[] = [],
  publicUrl = 'http://127.0.0.1:3195';
const patch = (path = 'src/a.ts', body = 'export const fixture = 1;') =>
  `*** Begin Patch\n*** Add File: ${path}\n+${body}\n*** End Patch\n`;
beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'relory-native-edits-')));
  cache = join(root, 'cache');
  await mkdir(cache, { mode: 0o700 });
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src/a.ts'), 'export const value = 1;\n');
  f = await fixture();
  service = new ContextService(f.db);
  app = await buildApp({
    db: f.db,
    publicUrl,
    rateLimit: 10000,
    logger: true,
    logStream: { write: (line) => logs.push(line) },
  });
  await app.listen({ host: '127.0.0.1', port: 3195 });
});
afterAll(async () => {
  await app?.close();
  await f?.db.close();
  await rm(root, { recursive: true, force: true });
});
afterEach(async () => {
  await f.owner.query('UPDATE app.work_leases SET finished_at=clock_timestamp()');
});
async function binding(
  project = f.project,
  scopes = ['context:read', 'context:publish', 'work:write'],
  directory: string | null | undefined = cache,
) {
  const session = await f.session(project, scopes);
  const principal = await service.authenticate('Bearer ' + session.token, project);
  const host = { harness: 'codex' as const, session: randomUUID(), cwd: root };
  const task = await service.contextHook(
    principal,
    contextHookSchema.parse({
      event: 'prompt',
      harness: 'codex',
      client_session_id: host.session,
      prompt: 'Check native path fixture',
      checkpoint_version: 4,
      automatic_capture: true,
    }),
  );
  const connection = { url: publicUrl + '/mcp/projects/' + project, token: session.token };
  await rememberNativeTask(connection, host, task.task_id, directory ?? undefined);
  return { session, principal, host, task, connection };
}

test('selects add/update/delete and both rename paths without treating patch body as headers', () => {
  const raw =
    '*** Begin Patch\n*** Add File: src/new.ts\n+*** Delete File: private.key\n*** Update File: src/a.ts\n*** Move to: src/moved.ts\n@@\n-before\n+after\n*** Delete File: src/old.ts\n*** End Patch\n';
  expect(extractNativeEditPaths('apply_patch', { command: raw })).toEqual([
    'src/new.ts',
    'src/a.ts',
    'src/moved.ts',
    'src/old.ts',
  ]);
  expect(extractNativeEditPaths('Edit', { file_path: '/workspace/src/a.ts' })).toEqual([
    '/workspace/src/a.ts',
  ]);
  for (const command of [
    '',
    '*** Add File: src/a.ts',
    patch() + 'trailing',
    '*** Begin Patch\n*** Move to: a.ts\n*** End Patch',
  ])
    expect(() => extractNativeEditPaths('apply_patch', { command })).toThrow();
  expect(() =>
    extractNativeEditPaths('apply_patch', {
      command:
        '*** Begin Patch\n' +
        Array.from({ length: 21 }, (_, i) => `*** Add File: f${i}.ts\n+x`).join('\n') +
        '\n*** End Patch',
    }),
  ).toThrow();
});

test('rejects traversal, linked paths, private key paths and secret-bearing path names locally', async () => {
  await symlink(tmpdir(), join(root, 'linked'));
  await link(join(root, 'src/a.ts'), join(root, 'hard.ts'));
  for (const path of [
    '../outside.ts',
    root + '/../outside.ts',
    'src/../a.ts',
    'src\\a.ts',
    '.env',
    'private.pem',
    'linked/outside.ts',
    'hard.ts',
    'src/ghp_' + 'x'.repeat(36) + '.ts',
  ])
    await expect(
      checkedNativeEditPaths(root, 'apply_patch', { command: patch(path) }),
    ).rejects.toThrow();
  await unlink(join(root, 'hard.ts'));
  expect(
    await checkedNativeEditPaths(root, 'apply_patch', { command: patch(join(root, 'src/a.ts')) }),
  ).toEqual(['src/a.ts']);
  expect(
    await checkedNativeEditPaths(root, 'apply_patch', { command: patch('src/[id]/page.tsx') }),
  ).toEqual(['src']);
  await expect(
    checkedNativeEditPaths(root, 'apply_patch', { command: patch('src/[id]/.env') }),
  ).rejects.toThrow();
});

test('native callback registers exact paths and verifies the task-bound receipt with no model operation', async () => {
  const b = await binding();
  const result = await nativeEditCheck(b.connection, b.host, ['src/a.ts'], { directory: cache });
  expect(result).toEqual({});
  const lease = (
    await f.owner.query(
      'SELECT l.paths FROM app.work_leases l JOIN app.lifecycle_tasks t ON t.lease_id=l.id WHERE t.id=$1',
      [b.task.task_id],
    )
  ).rows[0];
  expect(lease?.paths).toEqual(['src/a.ts']);
  expect(JSON.stringify(result)).not.toContain('permissionDecision');
  expect(logs.join('')).not.toContain(b.connection.token);
  expect(logs.join('')).not.toContain('src/a.ts');
});

test('a stale local task cannot register paths against the replacement task', async () => {
  const b = await binding();
  const replacement = await service.contextHook(
    b.principal,
    contextHookSchema.parse({
      event: 'prompt',
      harness: 'codex',
      client_session_id: b.host.session,
      prompt: 'A different native task',
      checkpoint_version: 4,
      automatic_capture: true,
    }),
  );
  expect(
    await nativeEditCheck(b.connection, b.host, ['src/stale.ts'], { directory: cache }),
  ).toHaveProperty('systemMessage');
  const lease = (
    await f.owner.query(
      'SELECT l.paths FROM app.work_leases l JOIN app.lifecycle_tasks t ON t.lease_id=l.id WHERE t.id=$1',
      [replacement.task_id],
    )
  ).rows[0];
  expect(lease?.paths).toEqual([]);
});

test('read-only credentials get no false registered receipt or write privilege', async () => {
  const b = await binding(f.consumer, ['context:read']);
  expect(
    await nativeEditCheck(b.connection, b.host, ['src/a.ts'], { directory: cache }),
  ).toHaveProperty('systemMessage');
  expect(
    (
      await f.owner.query('SELECT count(*)::int AS n FROM app.work_leases WHERE session_id=$1', [
        b.session.id,
      ])
    ).rows[0]?.n,
  ).toBe(0);
});
test('a finished lease never produces a successful announcement receipt', async () => {
  const b = await binding();
  await f.owner.query(
    'UPDATE app.work_leases SET finished_at=clock_timestamp() WHERE session_id=$1',
    [b.session.id],
  );
  expect(
    await nativeEditCheck(b.connection, b.host, ['src/closed.ts'], { directory: cache }),
  ).toHaveProperty('systemMessage');
});

test('retries a transient failure once but never retries denied authentication or forged receipts', async () => {
  const b = await binding();
  const fetch = globalThis.fetch;
  let requests = 0;
  const spy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (...args) =>
      ++requests === 1 ? new Response('', { status: 503 }) : fetch(...args),
    );
  try {
    expect(
      await nativeEditCheck(b.connection, b.host, ['src/retry.ts'], { directory: cache }),
    ).toEqual({});
    expect(requests).toBe(2);
  } finally {
    spy.mockRestore();
  }
  for (const response of [
    new Response('', { status: 401 }),
    new Response(
      JSON.stringify({
        status: 'ok',
        coordination_receipt: {
          task_id: b.task.task_id,
          registered: true,
          paths_hash: '0'.repeat(64),
        },
      }),
    ),
  ]) {
    const mock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
    try {
      expect(
        await nativeEditCheck(b.connection, b.host, ['src/retry.ts'], { directory: cache }),
      ).toHaveProperty('systemMessage');
      expect(mock).toHaveBeenCalledTimes(1);
    } finally {
      mock.mockRestore();
    }
  }
});

test('the shipped command guard uploads paths only, even when the local patch contains a credential canary', async () => {
  const b = await binding(f.unrelated, undefined, null);
  const secret = 'ghp_' + 'z'.repeat(36);
  const event = {
    hook_event_name: 'PreToolUse',
    session_id: b.host.session,
    cwd: root,
    tool_name: 'apply_patch',
    tool_input: { command: patch('src/new.ts', `const localOnly = "${secret}";`) },
  };
  const creds = join(root, 'credential.json');
  await writeFile(
    creds,
    JSON.stringify({
      mcp_url: b.connection.url,
      token: b.connection.token,
      expires_at: new Date(Date.now() + 60000).toISOString(),
    }),
    { mode: 0o600 },
  );
  const child = spawn(
    process.execPath,
    [resolve('examples/hooks/source-protection.mjs'), 'codex', creds],
    { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  let out = '';
  child.stdout.on('data', (b) => {
    out += b;
  });
  child.stderr.resume();
  child.stdin.end(JSON.stringify(event));
  const timer = setTimeout(() => child.kill(), 3000);
  const code = await new Promise((r) => child.once('close', r));
  clearTimeout(timer);
  expect(code).toBe(0);
  expect(JSON.parse(out)).toEqual({});
  const lease = (
    await f.owner.query(
      'SELECT l.paths FROM app.work_leases l JOIN app.lifecycle_tasks t ON t.lease_id=l.id WHERE t.id=$1',
      [b.task.task_id],
    )
  ).rows[0];
  expect(lease?.paths).toEqual(['src/new.ts']);
  expect(logs.join('')).not.toContain(secret);
  expect(out).not.toContain(secret);
  const key = canonicalHash({
    endpoint: b.connection.url,
    credential: b.connection.token,
    ...b.host,
  });
  await unlink(join(homedir(), '.relory/private-checkpoints', key + '.task.json'));
  expect(await readFile(join(root, 'src/a.ts'), 'utf8')).toBe('export const value = 1;\n');
});
