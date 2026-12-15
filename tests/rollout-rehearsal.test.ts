import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { ContextService } from '../packages/application/src/index.js';
import {
  releaseEvidenceProposal,
  resolveReleaseEvidence,
} from '../packages/connectors/src/index.js';
import { newToken, tokenDigest } from '../packages/security/src/index.js';
import type { Database } from '../packages/storage/src/index.js';
import { buildAdminDashboard } from '../scripts/admin-dashboard-app.js';
import { extractFieldEvidence } from '../scripts/local-field-evidence.js';
import { discoverInventory, projectCache } from '../scripts/obsidian-memory-sync.js';
import { fieldEvidenceProposal } from '../scripts/publish-field-evidence.js';
import { fixture } from './helpers.js';

const exec = promisify(execFile);
const titleQuery = { query: 'FixtureDelivery.callbackName' };

test('a managed teammate retrieves reviewed evidence centrally after the contributor leaves', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'relory-rollout-')));
  const f = await fixture();
  const origin = 'http://127.0.0.1:3901';
  const operatorOrigin = 'https://admin.example.test';
  const host = '127.0.0.1:3901';
  const api = await buildApp({ db: f.db, publicUrl: origin, rateLimit: 10000 });
  const ownerLogin = (await f.owner.query('SELECT session_user AS name')).rows[0]?.name;
  await f.owner.query('INSERT INTO app.control_login_bindings VALUES($1,$2)', [ownerLogin, f.org]);
  const controlDb: Database = {
    query: async (sql, parameters) => {
      await f.owner.query('BEGIN');
      try {
        await f.owner.query('SET LOCAL ROLE context_control');
        const result = await f.owner.query(sql, parameters);
        await f.owner.query('COMMIT');
        return result;
      } catch (error) {
        await f.owner.query('ROLLBACK');
        throw error;
      }
    },
    transaction: async () => {
      throw Error('Unexpected control transaction');
    },
    close: async () => {},
  };
  const operator = new ContextService(controlDb);
  const dashboardToken = randomBytes(32).toString('base64url');
  await writeFile(join(root, 'relory-setup.mjs'), 'export {};');
  const dashboard = await buildAdminDashboard({
    token: dashboardToken,
    origin: 'http://127.0.0.1:3902',
    publicOrigin: operatorOrigin,
    staticRoot: root,
    snapshot: async () => ({}),
    control: { service: operator, publicMcpUrl: operatorOrigin + '/mcp' },
  });
  const operatorHeaders = { host: 'admin.example.test', origin: operatorOrigin };
  const mcp = async (token: string, name: string, args: object) => {
    const response = await api.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        host,
        authorization: 'Bearer ' + token,
        accept: 'application/json, text/event-stream',
      },
      payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
    });
    expect(response.statusCode).toBe(200);
    const reply = response.json().result;
    return { error: reply.isError === true, body: JSON.parse(reply.content[0].text) };
  };

  try {
    const login = await dashboard.inject({
      method: 'POST',
      url: '/admin/login',
      headers: operatorHeaders,
      payload: { token: dashboardToken },
    });
    expect(login.statusCode).toBe(200);
    const cookie = String(login.headers['set-cookie']).split(';')[0]!;
    const enroll = async (username: string, project: string) => {
      const proof = randomBytes(32).toString('base64url');
      const token = newToken();
      const request = await dashboard.inject({
        method: 'POST',
        url: '/enrollment/request',
        headers: operatorHeaders,
        payload: { username, proof },
      });
      expect(request.statusCode).toBe(200);
      const { id, pairing_code } = request.json();
      const claim = () =>
        dashboard.inject({
          method: 'POST',
          url: '/enrollment/claim',
          headers: operatorHeaders,
          payload: { id, proof, credential_hash: tokenDigest(token) },
        });
      expect((await claim()).json()).toMatchObject({ state: 'pending' });
      const approve = await dashboard.inject({
        method: 'POST',
        url: '/admin/access-requests',
        headers: { ...operatorHeaders, cookie },
        payload: {
          id,
          pairing_code,
          credential: { username, name: 'Rehearsal device', project_ids: [project] },
        },
      });
      expect(approve.statusCode).toBe(200);
      expect((await claim()).json()).toMatchObject({ state: 'claimed' });
      const listing = await mcp(token, 'list_projects', {});
      expect(listing.error).toBe(false);
      expect(listing.body.projects.map(({ id }: { id: string }) => id)).toEqual([project]);
      return { token, id };
    };

    const author = await enroll('evidence-author', f.project);
    const reader = await enroll('new-project-teammate', f.project);
    const sourceAuthor = await enroll('release-evidence-writer', f.project);
    const unrelated = await enroll('other-project-teammate', f.unrelated);
    const handoffCount = async () =>
      (await f.owner.query('SELECT count(*)::int AS n FROM app.direct_handoffs')).rows[0]?.n;
    const baselineHandoffs = await handoffCount();
    expect(
      (await mcp(reader.token, 'search_context', { project: f.project, ...titleQuery })).body
        .results,
    ).toEqual([]);

    const workspace = join(root, 'worktree');
    await mkdir(workspace, { mode: 0o700 });
    const git = (...args: string[]) =>
      exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], { cwd: workspace });
    await git('init', '--quiet');
    await writeFile(
      join(workspace, 'delivery.ts'),
      'export interface FixtureDelivery { callbackName: string }\n',
    );
    await writeFile(join(workspace, 'query.ts'), 'export function loadFixtureDelivery() {}\n');
    await writeFile(
      join(workspace, 'view.ts'),
      [
        "import type { FixtureDelivery } from './delivery.js';",
        "import { loadFixtureDelivery } from './query.js';",
        'export function render(value: FixtureDelivery) { loadFixtureDelivery(); return value.callbackName }',
      ].join('\n'),
    );
    await git('add', 'delivery.ts', 'query.ts', 'view.ts');
    await git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      'Rehearsal fixture',
    );
    const field = {
      root: workspace,
      revision: 'HEAD',
      field: { file: 'delivery.ts', owner: 'FixtureDelivery', name: 'callbackName' },
      hook: { file: 'query.ts', name: 'loadFixtureDelivery' },
    };
    const evidence = await extractFieldEvidence(field);
    expect(evidence.witnesses).toHaveLength(2);
    const proposal = await fieldEvidenceProposal(field, evidence, f.project);
    const publish = () => mcp(author.token, 'propose_context', { ...proposal, project: f.project });
    const first = await publish();
    expect(first).toMatchObject({ error: false, body: { state: 'proposed' } });
    const { id, version } = first.body;
    expect((await publish()).body).toMatchObject({ id, version });
    await f.owner.query(
      `UPDATE app.record_versions
       SET valid_from='2025-01-01T00:00:00.123456Z',valid_until='2099-01-01T00:00:00.654321Z'
       WHERE record_id=$1 AND version=$2`,
      [id, version],
    );
    expect((await mcp(unrelated.token, 'read_context', { project: f.project, id })).error).toBe(
      true,
    );

    const project = f.project;
    const repository = { instance: 'source-fixture', projectId: '31' };
    const commit = { repository, sha: evidence.commit };
    const issue = { site: 'issue-fixture', issueId: '41' };
    const release = { repository, tag: 'v1.0.0', commitSha: commit.sha };
    const deployment = { repository, deploymentId: '51' };
    const resolvedRelease = await resolveReleaseEvidence(
      {
        readIssue: async () => ({ project, issue }),
        readIssueCommit: async () => ({ project, issue, commit, basis: 'jira_development_commit' }),
        readRelease: async () => ({ project, release }),
        readReleaseCommit: async () => ({ project, release, commit, basis: 'release_target' }),
        readDeployment: async () => ({
          project,
          deployment,
          commit,
          environmentId: '61',
          status: 'success',
        }),
        readMergeRequest: async () => null,
      },
      { project, issue, commit, release, deployment },
    );
    expect(resolvedRelease?.deployment?.status).toBe('success');
    if (!resolvedRelease) throw Error('Fixture release evidence unavailable');
    const sourceReceipt = await mcp(sourceAuthor.token, 'propose_context', {
      project,
      ...releaseEvidenceProposal(resolvedRelease),
    });
    expect(sourceReceipt).toMatchObject({ error: false, body: { state: 'proposed' } });
    const sourceRecord = sourceReceipt.body.id as string;

    const reviewer = await f.session(f.project, ['context:read', 'context:review']);
    const review = (recordId: string, state: 'accepted' | 'revoked', expectedVersion: number) =>
      api.inject({
        method: 'POST',
        url: '/v1/projects/' + f.project + '/review_context',
        headers: { host, authorization: 'Bearer ' + reviewer.token },
        payload: { id: recordId, expected_version: expectedVersion, state },
      });
    const reviewed = await review(id, 'accepted', version);
    expect(reviewed.statusCode).toBe(200);
    const validity = await f.owner.query(
      `SELECT count(DISTINCT valid_from)::int AS starts,count(DISTINCT valid_until)::int AS ends
       FROM app.record_versions WHERE record_id=$1`,
      [id],
    );
    expect(validity.rows).toEqual([{ starts: 1, ends: 1 }]);
    expect((await review(sourceRecord, 'accepted', sourceReceipt.body.version)).statusCode).toBe(
      200,
    );
    await operator.revokeCredential(author.id);
    await operator.revokeCredential(sourceAuthor.id);
    await rm(workspace, { recursive: true });
    expect(
      (await mcp(reader.token, 'search_context', { project: f.project, ...titleQuery })).body
        .results,
    ).toContainEqual(expect.objectContaining({ id, state: 'accepted' }));

    const linked = await mcp(reader.token, 'search_context', { project, query: evidence.commit });
    expect(linked.body.results).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id }),
        expect.objectContaining({ id: sourceRecord }),
      ]),
    );
    const releaseRecord = await mcp(reader.token, 'read_context', { project, id: sourceRecord });
    expect(releaseRecord.error).toBe(false);
    expect(JSON.parse(releaseRecord.body.content)).toMatchObject({
      issue,
      commit,
      release,
      merge: null,
      deployment: { ref: deployment, environmentId: '61', status: 'success' },
    });

    const projects = (await mcp(reader.token, 'list_projects', {})).body.projects;
    const inventory = () =>
      discoverInventory(
        projects,
        async (args) => {
          const result = await mcp(reader.token, 'context_inventory', args);
          expect(result.error).toBe(false);
          return result.body;
        },
        f.org,
      );
    const vault = join(root, 'vault');
    await mkdir(vault, { mode: 0o700 });
    const statePath = join(root, 'cache.json');
    const refresh = async () => {
      const { records, snapshots } = await inventory();
      return projectCache(vault, statePath, projects, records, async (candidate) => {
        const result = await mcp(reader.token, 'read_context', {
          id: candidate.id,
          project: candidate.project_id,
          inventory_snapshot: snapshots.get(candidate.project_id),
        });
        return result.error ? undefined : result.body;
      });
    };
    expect(await refresh()).toMatchObject({ imported: 2 });
    const saved = join(vault, 'relory', f.project, id + '.md');
    const note = await readFile(saved, 'utf8');
    expect(note).toContain('FixtureDelivery.callbackName');
    expect(note).toContain(evidence.commit);
    expect(note).not.toContain('return value.callbackName');
    const personal = join(vault, 'relory-edits', f.project, id + '.md');
    await writeFile(personal, 'A personal note stays local.\n', { mode: 0o600 });

    expect((await review(id, 'revoked', reviewed.json().version)).statusCode).toBe(200);
    expect(await refresh()).toMatchObject({ imported: 1 });
    await expect(readFile(saved, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(personal, 'utf8')).toBe('A personal note stays local.\n');
    expect(await handoffCount()).toBe(baselineHandoffs);
  } finally {
    await dashboard.close();
    await api.close();
    await f.db.close();
    await rm(root, { recursive: true });
  }
}, 60000);
