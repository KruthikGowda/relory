import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { realpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import { assertSafe } from '../packages/security/src/index.js';
const execute = promisify(execFile);
/** Accept only a credential-free Git host and repository path. */
export function normalizeManagedRepository(raw: string): string | undefined {
  const input = raw.trim();
  if (/[\\%?#\p{Cc}]/u.test(input) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(input)) return;
  let host: string, path: string;
  try {
    // HTTPS is the normal provider URL. SSH is also common for GitHub/GitLab;
    // only its standard port is accepted so an arbitrary endpoint cannot be
    // smuggled into the scope.
    const scheme = input.slice(0, input.indexOf('://')).toLowerCase();
    if (scheme === 'https' || scheme === 'ssh') {
      const url = new URL(input);
      const standardPort = scheme === 'ssh' ? '22' : '';
      if (
        url.search ||
        url.hash ||
        (url.port && url.port !== standardPort) ||
        url.password ||
        (scheme === 'https' ? Boolean(url.username) : url.username !== 'git')
      )
        return;
      host = url.hostname;
      path = url.pathname.replace(/^\//, '');
    } else {
      const match = /^git@([A-Za-z0-9.-]+):([A-Za-z0-9_./-]+)$/.exec(input);
      if (!match) return;
      host = match[1]!;
      path = match[2]!;
    }
  } catch {
    return;
  }
  host = host.toLowerCase();
  path = path.replace(/\.git\/+$/i, '').replace(/\.git$/i, '');
  if (
    host.length > 253 ||
    !/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*$/.test(host) ||
    path.length > 200 ||
    !/^[A-Za-z0-9_-][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_-][A-Za-z0-9_.-]*)+$/.test(path) ||
    path.split('/').some((p) => p === '.' || p === '..' || p.endsWith('.'))
  )
    return;
  return host + '/' + path.toLowerCase();
}

export async function managedWorkspace(
  cwd: unknown,
): Promise<{ root: string; repository: string } | undefined> {
  if (typeof cwd !== 'string' || !cwd.startsWith(sep) || cwd.length > 2048) return;
  const git = async (dir: string, args: string[]) =>
    (
      await execute(
        'git',
        [
          '--no-optional-locks',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...args,
        ],
        { cwd: dir, timeout: 700, maxBuffer: 8192, encoding: 'utf8' },
      )
    ).stdout.trim();
  try {
    const actual = await realpath(cwd);
    const root = await realpath(await git(actual, ['rev-parse', '--show-toplevel']));
    const rel = relative(root, actual);
    if (rel === '..' || rel.startsWith('..' + sep) || resolve(root, rel) !== actual) return;
    const raw = await git(root, [
      'config',
      '--local',
      '--no-includes',
      '--get-all',
      'remote.origin.url',
    ]);
    if (raw.includes('\n')) return;
    const repository = normalizeManagedRepository(raw);
    if (!repository) return;
    await assertSafe({ repository });
    return { root, repository };
  } catch {
    return;
  }
}
