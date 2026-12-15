import { describe, expect, it, vi } from 'vitest';
import {
  ScopedReleaseProviderReader,
  releaseProviderConfigSchema,
  resolveReleaseEvidence,
  releaseEvidenceProposal,
  publishReleaseEvidence,
} from '../packages/connectors/src/index.js';

const project = '11111111-1111-4111-8111-111111111111';
const repository = { instance: 'lab', projectId: '17' };
const commit = { repository, sha: 'a'.repeat(40) };
const issue = { site: 'jira', issueId: '23' };
const release = { repository, tag: 'v1.0', commitSha: commit.sha };
const request = {
  project,
  issue,
  commit,
  release,
  deployment: { repository, deploymentId: '41' },
  mergeRequest: { repository, mergeRequestId: '53' },
};
const config = {
  allowedOrigins: [
    'https://jira.example.test',
    'https://git.example.test',
    'https://relory.example.test',
  ],
  projects: [
    {
      project,
      jira: {
        site: 'jira',
        origin: 'https://jira.example.test',
        credentialEnv: 'JIRA_TOKEN',
        repositoryId: 'repo-17',
      },
      gitlab: {
        instance: 'lab',
        origin: 'https://git.example.test',
        credentialEnv: 'GIT_TOKEN',
        projectId: '17',
      },
      publish: {
        origin: 'https://relory.example.test',
        credentialEnv: 'RELORY_TOKEN',
        audience: 'project',
      },
    },
  ],
};
function fixture(overrides: Record<string, unknown> = {}) {
  const routes: Record<string, unknown> = {
    '/rest/api/3/myself': { accountId: 'account' },
    '/rest/api/3/issue/23': { id: '23', key: 'TEST-1' },
    '/rest/devinfo/0.10/repository/repo-17': {
      id: 'repo-17',
      commits: [{ id: commit.sha, issueKeys: ['TEST-1'] }],
    },
    '/api/v4/user': { id: 1 },
    '/api/v4/projects/17': { id: 17 },
    ['/api/v4/projects/17/repository/commits/' + commit.sha]: { id: commit.sha },
    '/api/v4/projects/17/releases/v1.0': { tag_name: 'v1.0', commit: { id: commit.sha } },
    '/api/v4/projects/17/repository/tags/v1.0': { name: 'v1.0', commit: { id: commit.sha } },
    '/api/v4/projects/17/deployments/41': {
      id: 41,
      sha: commit.sha,
      status: 'success',
      environment: { id: 7 },
    },
    '/api/v4/projects/17/merge_requests/53': {
      iid: 53,
      state: 'merged',
      merge_commit_sha: commit.sha,
    },
    ...overrides,
  };
  const fetcher = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    expect(init?.redirect).toBe('error');
    expect(init?.method).toBe('GET');
    expect(['https://jira.example.test', 'https://git.example.test']).toContain(url.origin);
    const headers = new Headers(init?.headers);
    expect(
      url.origin === 'https://jira.example.test'
        ? headers.get('authorization')
        : headers.get('private-token'),
    ).toBe(
      url.origin === 'https://jira.example.test' ? 'Bearer jira-test-token' : 'git-test-token',
    );
    const value = routes[url.pathname];
    if (value instanceof Response) return value;
    return value === undefined ? new Response(null, { status: 404 }) : Response.json(value);
  });
  const reader = new ScopedReleaseProviderReader(
    config,
    (key) => ({ JIRA_TOKEN: 'jira-test-token', GIT_TOKEN: 'git-test-token' })[key],
    fetcher as typeof fetch,
  );
  return { reader, fetcher };
}

describe('scoped provider evidence', () => {
  it('verifies exact provider identities, issue associations, target, merge and deployment', async () => {
    const { reader } = fixture();
    const result = await resolveReleaseEvidence(reader, request);
    expect(result).toMatchObject({
      relationship: 'verified',
      merge: { status: 'merged' },
      deployment: { status: 'success', environmentId: '7' },
    });
    const proposal = releaseEvidenceProposal(result!);
    expect(proposal).toMatchObject({ kind: 'observation', reusable: false });
    expect(releaseEvidenceProposal(result!).idempotency_key).toBe(proposal.idempotency_key);
  });
  it('rejects unknown bindings and malformed origins before any provider call', async () => {
    const { reader, fetcher } = fixture();
    expect(await resolveReleaseEvidence(reader, { ...request, project: 'other' })).toBeNull();
    expect(
      await resolveReleaseEvidence(reader, { ...request, issue: { ...issue, site: 'other' } }),
    ).toBeNull();
    expect(
      await resolveReleaseEvidence(reader, {
        ...request,
        commit: { ...commit, repository: { ...repository, projectId: '18' } },
      }),
    ).toBeNull();
    expect(fetcher).not.toHaveBeenCalled();
    for (const origin of [
      'http://jira.example.test',
      'https://jira.example.test.evil.test',
      'https://jira.example.test/path',
      'https://user@jira.example.test',
    ]) {
      const changed = structuredClone(config);
      changed.projects[0]!.jira.origin = origin;
      expect(releaseProviderConfigSchema.safeParse(changed).success).toBe(false);
    }
  });
  it('fails closed for denied access, redirects, malformed or oversized responses', async () => {
    for (const response of [
      new Response(null, { status: 403 }),
      new Response(null, { status: 302 }),
      new Response('{broken'),
      new Response('x'.repeat(1024 * 1024 + 1)),
    ]) {
      const { reader } = fixture({ '/rest/api/3/myself': response });
      expect(await resolveReleaseEvidence(reader, request)).toBeNull();
    }
  });
  it('rejects wrong issue, repo, commit, tag and textual hints', async () => {
    const path = '/rest/devinfo/0.10/repository/repo-17';
    for (const repo of [
      { id: 'different', commits: [{ id: commit.sha, issueKeys: ['TEST-1'] }] },
      { id: 'repo-17', commits: [{ id: 'b'.repeat(40), issueKeys: ['TEST-1'] }] },
      { id: 'repo-17', commits: [{ id: commit.sha, message: 'TEST-1' }] },
      { id: 'repo-17', commits: [{ id: commit.sha, issueKeys: ['TEST-2'] }] },
    ]) {
      expect(await resolveReleaseEvidence(fixture({ [path]: repo }).reader, request)).toBeNull();
    }
    expect(
      await resolveReleaseEvidence(
        fixture({
          '/api/v4/projects/17/repository/tags/v1.0': {
            name: 'v1.0',
            commit: { id: 'b'.repeat(40) },
          },
        }).reader,
        request,
      ),
    ).toBeNull();
    expect(
      await resolveReleaseEvidence(fixture().reader, {
        ...request,
        commit: { ...commit, sha: 'b'.repeat(40) },
      }),
    ).toBeNull();
  });
  it('keeps optional mismatches and partial provider failures unknown', async () => {
    const { reader } = fixture({
      '/api/v4/projects/17/deployments/41': {
        id: 41,
        sha: 'b'.repeat(40),
        status: 'success',
        environment: { id: 7 },
      },
      '/api/v4/projects/17/merge_requests/53': new Response(null, { status: 403 }),
    });
    expect(await resolveReleaseEvidence(reader, request)).toMatchObject({
      merge: null,
      deployment: null,
    });
  });
  it('cannot publish without a distinct scoped credential', async () => {
    const evidence = await resolveReleaseEvidence(fixture().reader, request);
    const changed = structuredClone(config);
    changed.projects[0]!.publish.credentialEnv = 'GIT_TOKEN';
    expect(releaseProviderConfigSchema.safeParse(changed).success).toBe(false);
    expect(await publishReleaseEvidence(config, () => undefined, evidence!)).toBe(false);
    expect(
      await publishReleaseEvidence(
        config,
        () => 'ctx_' + 'a'.repeat(43),
        structuredClone(evidence!),
      ),
    ).toBe(false);
    expect(Object.isFrozen(evidence!.release.repository)).toBe(true);
  });
});

describe('release proposal transport', () => {
  it('sends only a screened pending proposal to the pinned project endpoint', async () => {
    const evidence = await resolveReleaseEvidence(fixture().reader, request);
    const calls: Array<Record<string, unknown>> = [];
    const transport = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      expect(String(url)).toBe('https://relory.example.test/mcp/projects/' + project);
      expect(init?.redirect).toBe('error');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ctx_' + 'a'.repeat(43));
      if (init?.method !== 'POST') return new Response(null, { status: 405 });
      const message = JSON.parse(String(init.body)) as Record<string, unknown>;
      calls.push(message);
      if (message.method === 'notifications/initialized')
        return new Response(null, { status: 202 });
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'test', version: '1' },
            }
          : {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ status: 'ok', id: 'record', state: 'proposed' }),
                },
              ],
            };
      return Response.json({ jsonrpc: '2.0', id: message.id, result });
    });
    expect(
      await publishReleaseEvidence(
        config,
        () => 'ctx_' + 'a'.repeat(43),
        evidence!,
        transport as typeof fetch,
      ),
    ).toBe(true);
    const call = calls.find((message) => message.method === 'tools/call');
    expect(call?.params).toMatchObject({
      name: 'propose_context',
      arguments: { kind: 'observation', reusable: false },
    });
    expect(
      calls.every((message) =>
        ['initialize', 'notifications/initialized', 'tools/call'].includes(String(message.method)),
      ),
    ).toBe(true);
  });
});
