import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, statfs } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { assertPrivateDirectory } from '../packages/security/src/private-file.js';
import type { Sql } from '../packages/storage/src/index.js';
import { boundRevision } from './repository-markers.js';
import { normalizeManagedRepository } from './workspace-remote.js';

const execute = promisify(execFile);
const provider = z
  .strictObject({
    scope: z
      .string()
      .max(220)
      .regex(/^(?:github\.com|gitlab\.com)(?:\/[a-z0-9_-][a-z0-9_.-]*)*$/),
    access: z.enum(['public', 'osxkeychain']),
  })
  .refine(
    (p) =>
      !p.scope.includes('..') &&
      !p.scope.endsWith('.') &&
      (p.access === 'public' || p.scope.includes('/')) &&
      (!p.scope.startsWith('github.com/') || p.scope.split('/').length === 2),
  );
export const registry = z.strictObject({
  organization: z.uuid(),
  providers: z.array(provider).min(1).max(50),
});
type Registry = z.infer<typeof registry>;
type Access = z.infer<typeof provider>['access'];
export type Registration = { project: string; repository: string; since: string };
export function accessFor(repository: string, policy: Registry): Access | undefined {
  if (
    repository.includes('..') ||
    normalizeManagedRepository('https://' + repository) !== repository ||
    (repository.startsWith('github.com/') && repository.split('/').length !== 3)
  )
    return;
  const namespace = repository.slice(0, repository.lastIndexOf('/'));
  return policy.providers
    .filter((p) => namespace === p.scope || namespace.startsWith(p.scope + '/'))
    .sort((a, b) => b.scope.length - a.scope.length)[0]?.access;
}

export async function registrations(sql: Sql, policy: Registry, legacy: Registration[]) {
  // A confirmed remote is the only source for new bindings. Never infer it from a title.
  const rows = (
    await sql.query(
      `SELECT id AS project,workspace_repository AS repository,
     workspace_created_at AS created FROM app.projects
     WHERE organization_id=$1 AND workspace_decision IS DISTINCT FROM 'decline'
       AND app.project_recovery_ready(id)
       AND (workspace_repository IS NOT NULL OR id=ANY($2::uuid[]))
     ORDER BY id`,
      [policy.organization, legacy.map((t) => t.project)],
    )
  ).rows;
  const targets: Registration[] = [];
  for (const row of rows) {
    if (
      typeof row.project !== 'string' ||
      (row.repository !== null &&
        (typeof row.repository !== 'string' || !(row.created instanceof Date)))
    )
      continue;
    const item =
      row.repository === null
        ? legacy.find((t) => t.project === row.project)
        : {
            project: row.project,
            repository: row.repository,
            since: z.date().parse(row.created).toISOString(),
          };
    if (item && accessFor(item.repository, policy)) targets.push(item);
  }
  return targets;
}

const remoteRef = 'refs/remotes/origin/relory';
const maximum = 256 * 1024 * 1024;
async function size(path: string): Promise<number> {
  let bytes = 0;
  for (const item of await readdir(path, { withFileTypes: true })) {
    const file = join(path, item.name);
    if (item.isSymbolicLink()) throw Error('Invalid cache');
    bytes += item.isDirectory() ? await size(file) : (await lstat(file)).size;
    if (bytes > maximum) break;
  }
  return bytes;
}
export function gitOptions(access: Access) {
  return [
    '--no-optional-locks',
    '--no-replace-objects',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.fsmonitor=false',
    '-c',
    'submodule.recurse=false',
    '-c',
    'http.followRedirects=false',
    '-c',
    'credential.interactive=false',
    '-c',
    'credential.helper=',
    ...(access === 'osxkeychain'
      ? [
          '-c',
          'credential.helper=!relory_read() { if test "$1" = get; then git credential-osxkeychain get; fi; }; relory_read',
        ]
      : []),
    '-c',
    'fetch.fsckObjects=true',
    '-c',
    'maintenance.auto=false',
    '-c',
    'gc.auto=0',
    '-c',
    'fetch.unpackLimit=1',
    '-c',
    'index.threads=1',
    '-c',
    'pack.threads=1',
  ];
}
async function git(cwd: string, access: Access, args: string[]) {
  const job = execute('/usr/bin/git', [...gitOptions(access), ...args], {
    cwd,
    timeout: 90000,
    maxBuffer: 65536,
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TEMPLATE_DIR: '',
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: '/usr/bin/false',
      GIT_ALLOW_PROTOCOL: 'https',
      GIT_CEILING_DIRECTORIES: dirname(cwd),
      GIT_NO_LAZY_FETCH: '1',
    },
  });
  const timer =
    args[0] === 'fetch'
      ? setInterval(() => {
          void size(cwd)
            .then((n) => {
              if (n > maximum) job.child.kill();
            })
            .catch(() => {});
        }, 500)
      : undefined;
  try {
    return (await job).stdout.trim();
  } finally {
    clearInterval(timer);
  }
}

// Fetch only HEAD into an empty, private Git directory. No checkout, hooks,
// submodules, tags, arbitrary URLs, redirects or developer working-tree writes.
const transport = {
  async head(url: string, access: Access, folder: string) {
    return (await git(folder, access, ['ls-remote', '--exit-code', url, 'HEAD'])).split('\t')[0]!;
  },
  async fetch(url: string, access: Access, root: string) {
    await git(root, 'public', ['init', '--quiet', '--template=', '-b', 'relory-cache']);
    await git(root, 'public', ['remote', 'add', 'origin', url]);
    await git(root, access, [
      'fetch',
      '--quiet',
      '--no-tags',
      '--no-recurse-submodules',
      '--no-write-fetch-head',
      '--depth=1',
      'origin',
      '+HEAD:' + remoteRef,
    ]);
  },
};
export type Snapshot = { root: string; revision: string; ref: string };
export async function refreshRepository(
  folder: string,
  policy: Registry,
  item: Registration,
  previous?: Snapshot,
  source = transport,
): Promise<Snapshot> {
  const access = accessFor(item.repository, policy);
  if (!access) throw Error('Outside provider scope');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(folder);
  if ((await realpath(folder)) !== folder || (await lstat(folder)).uid !== process.getuid?.())
    throw Error('Invalid private directory');
  const url = 'https://' + item.repository + '.git';
  const revision = await source.head(url, access, folder);
  if (!/^[a-f0-9]{40}$/.test(revision)) throw Error('No default branch');
  const key = createHash('sha256')
    .update(JSON.stringify([policy.organization, item.project, item.repository]))
    .digest('hex');
  const prefix = join(folder, key + '-');
  const binding = { repository: item.repository, ref: remoteRef };
  if (
    previous?.revision === revision &&
    previous.root.startsWith(prefix) &&
    (await boundRevision({ ...binding, root: previous.root }).catch(() => undefined)) === revision
  )
    return previous;
  const disk = await statfs(folder);
  if (disk.bavail * disk.bsize < maximum * 4) throw Error('Cache space unavailable');
  const root = await mkdtemp(prefix);
  try {
    await source.fetch(url, access, root);
    if (
      (await size(root)) > maximum ||
      (await boundRevision({ ...binding, root }, 4000)) !== revision
    )
      throw Error('Unverified revision');
    return { root, ref: remoteRef, revision };
  } catch {
    await rm(root, { recursive: true, force: true });
    throw Error('Repository refresh deferred');
  }
}
