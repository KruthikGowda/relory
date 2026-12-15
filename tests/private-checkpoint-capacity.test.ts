import { afterEach, expect, test } from 'vitest';
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  readdir,
  rm,
  utimes,
  symlink,
  link,
  lstat,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { canonicalHash } from '../packages/security/src/index.js';
import { rememberNativeTask } from '../scripts/private-checkpoint.js';

const roots: string[] = [];
const connection = { url: 'http://127.0.0.1:3000/mcp', token: 'ctx_' + 'a'.repeat(43) };
const host = (i: number) => ({
  harness: 'codex' as const,
  session: 'session_' + i,
  cwd: '/workspace/test',
});
const key = (i: number) =>
  canonicalHash({ endpoint: connection.url, credential: connection.token, ...host(i) });
const name = (i: number) => key(i) + '.task.json';
const task = (created_at: number) => {
  const task_id = randomUUID();
  return { task_id, review_id: canonicalHash({ task: task_id }).slice(0, 12), created_at };
};
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'relory-cache-capacity-'));
  roots.push(root);
  const directory = join(root, 'private'),
    outbox = join(root, 'outbox');
  await mkdir(directory, { mode: 0o700 });
  await mkdir(outbox, { mode: 0o700 });
  const remember = (i: number) =>
    rememberNativeTask(connection, host(i), randomUUID(), directory, '', false, false, [], outbox);
  return { directory, outbox, remember };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});
async function seed(directory: string) {
  const old = Date.now() - 48 * 3600 * 1000;
  const date = new Date(old);
  for (let i = 0; i < 2048; i += 64) {
    await Promise.all(
      Array.from({ length: Math.min(64, 2048 - i) }, async (_, n) => {
        const path = join(directory, name(i + n));
        await writeFile(path, JSON.stringify(task(old)), { mode: 0o600 });
        await utimes(path, date, date);
      }),
    );
  }
}
test('at capacity, preserve unresolved outbox and reclaim only owned expired standalone tasks', async () => {
  const { directory, outbox, remember } = await setup();
  await seed(directory);
  const protectedNames = [name(0), name(1), name(2), name(3), name(4), name(5), name(7), name(8)];
  await writeFile(join(directory, key(0) + '.abcdef123456.selected.json'), '{}', { mode: 0o600 });
  await writeFile(join(directory, key(1) + '.abcdef123456.capture-held.json'), '{}', {
    mode: 0o600,
  });
  await writeFile(join(directory, name(2)), JSON.stringify(task(Date.now())), { mode: 0o600 });
  await writeFile(join(directory, name(3)), 'malformed', { mode: 0o600 });
  await rm(join(directory, name(4)));
  await symlink(join(directory, name(3)), join(directory, name(4)));
  await link(join(directory, name(5)), join(directory, 'hardlink'));
  const old = new Date(Date.now() - 48 * 3600 * 1000);
  await writeFile(
    join(directory, name(7)),
    JSON.stringify({ ...task(old.getTime()), review_id: '000000000000' }),
  );
  await utimes(join(directory, name(7)), old, old);
  // A recent file timestamp also protects an old embedded timestamp.
  await writeFile(join(directory, name(8)), JSON.stringify(task(old.getTime())));
  const queue = join(outbox, 'a'.repeat(64));
  await mkdir(queue, { mode: 0o700 });
  const held = join(queue, 'b'.repeat(64) + '.held');
  await writeFile(held, '{}', { mode: 0o600 });
  await expect(remember(3000)).rejects.toThrow('capacity');
  expect((await readdir(directory)).filter((n) => n.endsWith('.task.json'))).toHaveLength(2048);
  await rm(held);
  await Promise.all([remember(6), ...Array.from({ length: 16 }, (_, i) => remember(3000 + i))]);
  const names = await readdir(directory);
  expect(names.filter((n) => n.endsWith('.task.json')).length).toBeLessThanOrEqual(2048);
  for (const n of protectedNames) expect(names).toContain(n);
  expect((await lstat(join(directory, name(4)))).isSymbolicLink()).toBe(true);
  expect(JSON.parse(await readFile(join(directory, name(6)), 'utf8')).created_at).toBeGreaterThan(
    Date.now() - 60000,
  );
  for (let i = 3000; i < 3016; i++) expect(names).toContain(name(i));
  await expect(remember(4)).rejects.toThrow();
  await expect(remember(5)).rejects.toThrow();
}, 60000);

test('a crashed process releases the cache lock and concurrent refreshes remain valid', async () => {
  const { directory, remember } = await setup();
  await remember(0);
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `
    import { spawn } from 'node:child_process';
    const command = process.platform === 'darwin'
      ? ['/usr/bin/lockf', '-k', '-t', '5', process.argv[1], '/bin/cat']
      : ['/usr/bin/flock', '-w', '5', process.argv[1], '/bin/cat'];
    const lock = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'ignore'] });
    lock.stdout.once('data', () => process.stdout.write('locked'));
    lock.stdin.write('ready');
    setInterval(() => {}, 1000);
  `,
      join(directory, '.task-cache.lock'),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  );
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.once('data', () => resolve());
      child.once('error', reject);
      child.once('exit', (code) => reject(Error('Lock holder exited: ' + code)));
    });
    const pending = Promise.all(Array.from({ length: 8 }, () => remember(0)));
    await new Promise((resolve) => setTimeout(resolve, 100));
    child.kill('SIGKILL');
    await pending;
    expect(JSON.parse(await readFile(join(directory, name(0)), 'utf8')).created_at).toBeGreaterThan(
      Date.now() - 60000,
    );
  } finally {
    child.kill('SIGKILL');
  }
}, 15000);
