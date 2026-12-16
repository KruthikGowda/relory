import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import { buildApp } from '../apps/api/src/app.js';
import { fixture } from './helpers.js';
import { automaticConfig, RepositoryMonitor } from '../scripts/repository-marker-worker.js';
import {
  accessFor,
  gitOptions,
  refreshRepository,
  registrations,
} from '../scripts/repository-sync.js';

const providers = [
  { scope: 'gitlab.com/example', access: 'osxkeychain' },
  { scope: 'github.com', access: 'public' },
];
test('provider access is anonymous by default on public GitHub and restricted by namespace on GitLab', () => {
  const config = automaticConfig.parse({ organization: randomUUID(), providers });
  expect(accessFor('gitlab.com/example/group/project', config)).toBe('osxkeychain');
  expect(accessFor('github.com/example/project', config)).toBe('public');
  expect(gitOptions('public').join(' ')).not.toContain('osxkeychain');
  expect(gitOptions('public')).toContain('http.followRedirects=false');
  expect(gitOptions('public')).toContain('credential.helper=');
  for (const path of [
    'gitlab.com/example-else/team',
    'gitlab.com/example',
    'gitlab.com/other/project',
    'github.com.evil.invalid/example/team',
    'github.com/example/nested/repo',
    'github.com/example/../bad',
    'github.com/example/name?x',
    'gitlab.com/example/%2e%2e/other',
    'github.com/user@host/repo',
    'localhost/foo/bar',
    'github.com:443/org/repo',
    'github.com/org/repo.git',
  ])
    expect(accessFor(path, config)).toBeUndefined();
  expect(() =>
    automaticConfig.parse({
      organization: randomUUID(),
      providers: [{ scope: 'github.com', access: 'osxkeychain' }],
    }),
  ).toThrow();
});
const exec = promisify(execFile);
const git = async (dir: string, ...args: string[]) =>
  (
    await exec(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      { cwd: dir },
    )
  ).stdout.trim();
test('discover provisional workspace, link captures, retry on upstream change, drop revoked and declined caches', async () => {
  const f = await fixture(),
    dir = await realpath(await mkdtemp(join(tmpdir(), 'relory-sync-')));
  const app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3000' });
  try {
    const config = automaticConfig.parse({ organization: f.org, providers });
    const id = randomUUID();
    await f.owner.query('INSERT INTO app.organization_memberships VALUES($1,$2,$3,false,false)', [
      f.org,
      f.subject,
      'contributor',
    ]);
    await f.owner.query(
      `INSERT INTO app.organization_credentials(id,organization_id,subject_id,token_hash,scopes,expires_at)
    VALUES($1,$2,$3,$4,ARRAY['context:read','context:publish','work:write'],clock_timestamp()+interval '1 hour')`,
      [id, f.org, f.subject, tokenDigest(newToken())],
    );
    const register = async (repo: string) =>
      (
        await f.owner.query("SELECT app.request_workspace($1,$2)->'project'->>'id' AS id", [
          id,
          repo,
        ])
      ).rows[0]!.id as typeof f.project;
    const origin = await mkdtemp(join(dir, 'upstream-')),
      cache = join(dir, 'cache');
    await git(origin, 'init', '-q', '-b', 'trunk');
    await writeFile(join(origin, 'ledger.ts'), 'export class MerchantSettlement {}');
    await git(origin, 'add', '.');
    await git(origin, 'commit', '-qm', 'initial');
    let reads = 0,
      downloads = 0,
      offline = false,
      moved = false,
      now = 1000;
    const fake = {
      async head(url: string) {
        reads++;
        if (offline || url.includes('unavailable')) throw Error('no read grant');
        return moved ? 'a'.repeat(40) : git(origin, 'rev-parse', 'HEAD');
      },
      async fetch(url: string, _access: string, root: string) {
        downloads++;
        await git(root, 'init', '-q', '-b', 'cache');
        await git(root, 'remote', 'add', 'origin', url);
        await git(root, 'fetch', '-q', '--no-tags', origin, '+HEAD:refs/remotes/origin/relory');
      },
    };
    const monitor = new RepositoryMonitor(
      f.owner,
      config,
      cache,
      (folder, policy, item, previous) => refreshRepository(folder, policy, item, previous, fake),
      () => now,
    );
    expect((await monitor.pass('--watch')).discovered).toBe(0);
    const project = await register('gitlab.com/example/sub/ledger');
    await register('github.com/example/unavailable');
    await register('gitlab.com/scoped-elsewhere/ledger');
    await f.owner.query(
      "UPDATE app.projects SET workspace_repository='github.com/example/foreign',workspace_created_at=now() WHERE id=$1",
      [f.foreign],
    );
    expect((await registrations(f.owner, config, [])).map((r) => r.repository).sort()).toEqual([
      'github.com/example/unavailable',
      'gitlab.com/example/sub/ledger',
    ]);
    const writer = await f.session(project);
    const save = async (content: string) => {
      const r = await app.inject({
        method: 'POST',
        url: '/v1/projects/' + project + '/propose_context',
        headers: { host: '127.0.0.1:3000', authorization: 'Bearer ' + writer.token },
        payload: {
          kind: 'observation',
          content,
          title: 'Settlement support',
          idempotency_key: randomUUID(),
        },
      });
      expect(r.statusCode).toBe(200);
    };
    await save('Call MerchantSettlement before posting to the ledger.');
    await save('Later call releasePendingCharge after verification.');
    await monitor.pass('--watch');
    await monitor.settle();
    expect(await monitor.pass('--watch')).toMatchObject({
      ready: 1,
      deferred: 1,
      checked: 2,
      inserted: 1,
    });
    expect((await monitor.pass('--watch')).checked).toBe(0);
    expect(reads).toBe(2);
    now += 301000;
    expect((await monitor.pass('--once')).inserted).toBe(0);
    expect(downloads).toBe(1);
    await git(origin, 'checkout', '-qb', 'new-default');
    await writeFile(join(origin, 'billing.ts'), 'export function releasePendingCharge(){}');
    await git(origin, 'add', '.');
    await git(origin, 'commit', '-qm', 'add declaration');
    now += 301000;
    expect(await monitor.pass('--once')).toMatchObject({ ready: 1, inserted: 1 });
    expect(downloads).toBe(2);
    expect(await readdir(cache)).toHaveLength(1);
    moved = true;
    now += 301000;
    expect((await monitor.pass('--once')).ready).toBe(0);
    expect(await readdir(cache)).toHaveLength(0);
    moved = false;
    now += 301000;
    expect((await monitor.pass('--once')).ready).toBe(1);
    offline = true;
    now += 301000;
    expect((await monitor.pass('--once')).ready).toBe(0);
    expect(await readdir(cache)).toHaveLength(0);
    offline = false;
    now += 301000;
    expect((await monitor.pass('--once')).ready).toBe(1);
    await f.owner.query(
      "UPDATE app.projects SET workspace_decision='decline',workspace_decided_at=now(),workspace_reviewer='operator' WHERE id=$1",
      [project],
    );
    expect((await monitor.pass('--watch')).discovered).toBe(1);
    expect(await readdir(cache)).toHaveLength(0);
  } finally {
    await app.close();
    await f.db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
