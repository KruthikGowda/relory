import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, test } from 'vitest';
import { fixture } from './helpers.js';
import { buildApp } from '../apps/api/src/app.js';
import { repositoryMarkers, optionalRepositoryPaths } from '../scripts/repository-markers.js';
import { enrichRepository } from '../scripts/repository-marker-worker.js';
import { workspaceConsent } from '../scripts/workspace-consent.js';
import { rememberProject, withRepositoryPaths } from '../scripts/managed-memory.js';
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const exec = promisify(execFile);
async function checkout(provider = 'github.com') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'relory-markers-')));
  dirs.push(root);
  const git = async (...args: string[]) =>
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
        { cwd: root },
      )
    ).stdout.trim();
  const repository = provider + '/example/portal';
  await git('init', '-q', '-b', 'main');
  await git('remote', 'add', 'origin', 'https://' + repository + '.git');
  const put = async (file: string, body: string) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), body);
  };
  await put(
    'src/charges/checkout.ts',
    'export function confirmChargeAmount(){}\nexport const duplicatedAction=1;',
  );
  await put('src/refunds/checkout.ts', 'export const duplicatedAction=2;');
  await put('src/ledger/reporting.ts', 'export interface MerchantLedger { total: number }');
  await put('src/ledger/secrets.ts', 'export const unsafeExampleMarker=3;');
  await put('src/ledger/index.ts', 'export const shouldRetry=true;');
  await put('docs/adr/0004-architecture.md', '# Architecture');
  await symlink('/tmp', join(root, 'escape.ts'));
  await git('add', '.');
  await git('commit', '-qm', 'initial');
  await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  await put('localOnly.ts', 'export const localOnlySymbol=true;');
  return { root, git, repository, ref: 'refs/remotes/origin/main', put };
}
test('committed paths, unambiguous declarations and ADRs stay local to each fact and revision', async () => {
  const f = await checkout();
  const texts = [
    'See confirmChargeAmount() in checkout.ts.',
    'Check reporting.ts:4 and ADR 4.',
    'index.ts shouldRetry duplicatedAction unsafeExampleMarker escape.ts localOnlySymbol ../reporting.ts https://example.invalid/reporting.ts src/ledger/secrets.ts',
    'Use [here](./src/charges/checkout.ts:5)',
  ];
  const hints = await repositoryMarkers(f, texts);
  expect(hints.map((h) => h.map((x) => x.file))).toEqual([
    ['src/charges/checkout.ts'],
    ['docs/adr/0004-architecture.md', 'src/ledger/reporting.ts'],
    [],
    ['src/charges/checkout.ts'],
  ]);
  const rule = {
    file: 'src/ledger/reporting.ts',
    terms: ['ledger', 'settlement'],
    blob: await f.git('rev-parse', 'HEAD:src/ledger/reporting.ts'),
  };
  expect((await repositoryMarkers(f, ['ledger settlement'], false, [rule]))[0]).toHaveLength(1);
  await f.put('src/ledger/reporting.ts', 'export const newLedgerRevision=true;');
  await f.git('commit', '-qam', 'replace');
  await f.git('update-ref', f.ref, 'HEAD');
  expect(await repositoryMarkers(f, ['ledger settlement MerchantLedger'], false, [rule])).toEqual([
    [],
  ]);
  await f.git('remote', 'set-url', 'origin', 'https://github.com/example/other.git');
  expect(await optionalRepositoryPaths(f, texts)).toEqual([]);
});
test('managed binding requires consent and registration, preserves paths and pins safe retries', async () => {
  const f = await checkout('gitlab.com'),
    identity = randomUUID(),
    project = randomUUID();
  const args = {
    project,
    kind: 'decision',
    content: 'Confirm with MerchantLedger.',
    title: 'Ledger rules',
    paths: ['docs/current.md'],
    idempotency_key: randomUUID(),
  };
  const reply = {
    result: {
      content: [{ type: 'text', text: JSON.stringify({ status: 'ok', project: { id: project } }) }],
    },
  };
  await rememberProject(f.repository, identity, reply);
  expect(await withRepositoryPaths(f.root, identity, args)).toEqual(args);
  await workspaceConsent(f.repository, identity, { prompt: async () => true });
  await rememberProject(f.repository, identity, reply);
  const expected = { ...args, paths: ['docs/current.md', 'src/ledger/reporting.ts'] };
  expect(await withRepositoryPaths(f.root, identity, args)).toEqual(expected);
  expect(
    (await withRepositoryPaths(f.root, identity, { ...args, project: randomUUID() })).paths,
  ).toEqual(args.paths);
  expect(
    (await withRepositoryPaths(f.root, identity, { ...args, restricted: true })).paths,
  ).toEqual(args.paths);
  await f.git('mv', 'src/ledger/reporting.ts', 'src/ledger/other.ts');
  await f.git('commit', '-qm', 'rename');
  expect(await withRepositoryPaths(f.root, identity, args)).toEqual(expected);
  expect(
    (await withRepositoryPaths(f.root, identity, { ...args, idempotency_key: randomUUID() })).paths,
  ).toContain('src/ledger/other.ts');
});
test('continuous matching links authorized versions and never rewrites captures or exposes other projects', async () => {
  const repo = await checkout(),
    f = await fixture(),
    app = await buildApp({ db: f.db, publicUrl: 'http://127.0.0.1:3000', rateLimit: 1000 });
  try {
    const writer = await f.session(f.project, [
        'context:read',
        'context:publish',
        'context:read_restricted',
      ]),
      reader = await f.session(f.project, ['context:read']),
      other = await f.session(f.unrelated, ['context:read', 'context:publish']);
    const target = {
      root: repo.root,
      ref: repo.ref,
      repository: repo.repository,
      project: f.project,
      organization: f.org,
      since: '2020-01-01T00:00:00.000Z',
    };
    const request = async (s: typeof writer, op: string, payload: object) => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/projects/' + s.projectId + '/' + op,
        headers: { host: '127.0.0.1:3000', authorization: 'Bearer ' + s.token },
        payload,
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const publish = async (title: string, content: string, extra: object = {}, s = writer) =>
      (
        await request(s, 'propose_context', {
          title,
          content,
          kind: 'observation',
          idempotency_key: randomUUID(),
          ...extra,
        })
      ).id;
    const a = await publish('Cobalt charge', 'Use confirmChargeAmount before settlement.');
    const b = await publish('Ledger support', 'See charges/checkout.ts before reconciliation.');
    const hidden = await publish('Private', 'See confirmChargeAmount here.', { restricted: true });
    const foreign = await publish('Outside', 'See confirmChargeAmount again.', {}, other);
    const seen = new Set<string>();
    expect((await enrichRepository(f.owner, target)).inserted).toBe(0);
    const result = await enrichRepository(f.owner, target, seen, true);
    expect(result.checked).toBe(2);
    expect(result.inserted).toBe(2);
    expect((await enrichRepository(f.owner, target, seen, true)).checked).toBe(0);
    expect((await enrichRepository(f.owner, target, new Set(), true)).inserted).toBe(0);
    const brief = () =>
      request(reader, 'get_context', {
        query: 'Cobalt',
        brief: 'impact',
        limit: 10,
        max_bytes: 12000,
      });
    const found = await brief();
    expect(found.related_context.knowledge_graph.edges).toContainEqual(
      expect.objectContaining({
        target: expect.objectContaining({ record_id: b }),
        relation: 'shared_file',
      }),
    );
    for (const id of [hidden, foreign]) expect(JSON.stringify(found)).not.toContain(id);
    expect((await request(reader, 'read_context', { id: a })).paths).toEqual([]);
    await publish('Different reference', 'MerchantLedger is unrelated.', {
      record_id: b,
      expected_version: 1,
    });
    expect((await enrichRepository(f.owner, target, seen, true)).checked).toBe(1);
    expect(JSON.stringify(await brief())).not.toContain(b);
    const stale = await publish('Withdrawn', 'Use reporting.ts.');
    const guarded = {
      query: async (text: string, params?: unknown[]) => {
        const result = await f.owner.query(text, params);
        if (text.includes('SELECT r.id,v.version,v.title'))
          await f.owner.query('UPDATE app.records SET restricted=true WHERE id=$1', [stale]);
        return result;
      },
    };
    expect((await enrichRepository(guarded, target, seen, true)).inserted).toBe(0);
  } finally {
    await app.close();
    await f.db.close();
  }
});
