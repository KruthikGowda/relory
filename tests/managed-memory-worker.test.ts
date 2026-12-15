import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, vi } from 'vitest';
import { launchManagedMemory } from '../scripts/team-runtime.js';

test('capture launches detached without waiting for remote retries or sending transcript data', () => {
  const child = new EventEmitter();
  const stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  const unref = vi.fn();
  const launch = vi.fn(() => Object.assign(child, { stdin, unref }));
  const metadata = { cwd: '/synthetic/repo', session_id: 'session_123', transcript: 'never sent' };
  expect(
    launchManagedMemory(
      'prompt',
      metadata,
      'https://example.invalid',
      'codex',
      launch as unknown as typeof spawn,
    ),
  ).toBeUndefined();
  expect(launch).toHaveBeenCalledWith(
    process.execPath,
    [resolve(process.argv[1]!), 'memory-worker', 'https://example.invalid', 'codex'],
    { detached: true, stdio: ['pipe', 'ignore', 'ignore'] },
  );
  expect(stdin.end).toHaveBeenCalledWith(
    JSON.stringify({
      mode: 'prompt',
      cwd: '/synthetic/repo',
      session_id: 'session_123',
    }),
  );
  expect(unref).toHaveBeenCalledOnce();
});

test('invalid metadata does not launch and launch failure does not interrupt the hook', () => {
  const launch = vi.fn(() => {
    throw Error('unavailable');
  });
  launchManagedMemory(
    'stop',
    { cwd: '/synthetic/repo', session_id: 'bad' },
    'https://example.invalid',
    'codex',
    launch as unknown as typeof spawn,
  );
  expect(launch).not.toHaveBeenCalled();
  expect(() =>
    launchManagedMemory(
      'stop',
      { cwd: '/synthetic/repo', session_id: 'session_123' },
      'https://example.invalid',
      'codex',
      launch as unknown as typeof spawn,
    ),
  ).not.toThrow();
});
