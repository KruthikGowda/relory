import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GitLabConnector, GitLabProviderError } from '../packages/connectors/src/index.js';

const commitSha = 'a'.repeat(40);
const token = 'synthetic-provider-access-token';

function encodedFile(path: string, content: string) {
  const bytes = Buffer.from(content, 'utf8');
  return {
    file_path: path,
    size: bytes.byteLength,
    encoding: 'base64',
    content: bytes.toString('base64'),
    content_sha256: createHash('sha256').update(bytes).digest('hex'),
    commit_id: commitSha,
    ref: commitSha,
    blob_id: 'b'.repeat(40),
  };
}

function mockFetch(
  responseFor: (url: URL, init: RequestInit | undefined) => Response | Promise<Response>,
) {
  const calls: URL[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    calls.push(url);
    expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('PRIVATE-TOKEN')).toBe(token);
    expect(url.searchParams.has('PRIVATE-TOKEN')).toBe(false);
    return responseFor(url, init);
  }) as typeof fetch;
  return { fetcher, calls };
}

describe('GitLab connector', () => {
  it('enumerates active readable members of a private project across bounded pages', async () => {
    const { fetcher, calls } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fapi'))
        return Response.json({
          id: 8,
          path_with_namespace: 'group/api',
          default_branch: 'main',
          visibility: 'private',
        });
      if (url.pathname === '/api/v4/version') return Response.json({ version: '18.7.0-ee' });
      expect(url.pathname).toBe('/api/v4/projects/8/members/all');
      if (url.searchParams.get('page') === '1')
        return Response.json(
          [
            { id: 1, access_level: 20, state: 'active', expires_at: null },
            { id: 2, access_level: 10, state: 'active', expires_at: null },
            { id: 3, access_level: 30, state: 'blocked', expires_at: null },
            { id: 4, access_level: 15, state: 'active', expires_at: '2026-11-11' },
            { id: 5, access_level: 15, state: 'active', expires_at: '2026-11-12' },
            { id: 7, access_level: 15, state: 'active', expires_at: null },
          ],
          { headers: { 'x-next-page': '2' } },
        );
      return Response.json([{ id: 6, access_level: 40, state: 'active', expires_at: null }]);
    });
    const ids = await new GitLabConnector(
      'https://gitlab.example.test',
      fetcher,
    ).listReadablePrivateProjectMemberIds({
      sourceRef: 'group/api',
      token,
      now: new Date('2026-11-11T12:00:00.000Z'),
    });
    expect([...ids].sort((a, b) => a - b)).toEqual([1, 5, 6, 7]);
    expect(calls).toHaveLength(4);
    expect(calls[1]?.searchParams.get('per_page')).toBe('100');
    expect(calls[2]?.searchParams.get('page')).toBe('2');
  });

  it('does not treat Planner as private repository access on older GitLab versions', async () => {
    const { fetcher } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fapi'))
        return Response.json({
          id: 8,
          path_with_namespace: 'group/api',
          default_branch: 'main',
          visibility: 'private',
        });
      if (url.pathname === '/api/v4/version') return Response.json({ version: '18.6.9' });
      return Response.json([{ id: 7, access_level: 15, state: 'active', expires_at: null }]);
    });
    const ids = await new GitLabConnector(
      'https://gitlab.example.test',
      fetcher,
    ).listReadablePrivateProjectMemberIds({ sourceRef: 'group/api', token });
    expect([...ids]).toEqual([]);
  });

  it('does not treat a GitLab prerelease as proof of Planner repository access', async () => {
    const { fetcher } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fapi'))
        return Response.json({
          id: 8,
          path_with_namespace: 'group/api',
          default_branch: 'main',
          visibility: 'private',
        });
      if (url.pathname === '/api/v4/version') return Response.json({ version: '18.7.0-pre' });
      return Response.json([{ id: 7, access_level: 15, state: 'active', expires_at: null }]);
    });
    await expect(
      new GitLabConnector(
        'https://gitlab.example.test',
        fetcher,
      ).listReadablePrivateProjectMemberIds({ sourceRef: 'group/api', token }),
    ).rejects.toMatchObject({ code: 'invalid_provider_response' });
  });

  it.each(['future-release', '999999999999999999999.0.0'])(
    'fails closed when GitLab version metadata is malformed (%s)',
    async (version) => {
      const { fetcher } = mockFetch((url) => {
        if (url.pathname.endsWith('/projects/group%2Fapi'))
          return Response.json({
            id: 8,
            path_with_namespace: 'group/api',
            default_branch: 'main',
            visibility: 'private',
          });
        if (url.pathname === '/api/v4/version') return Response.json({ version });
        return Response.json([{ id: 7, access_level: 15, state: 'active', expires_at: null }]);
      });
      await expect(
        new GitLabConnector(
          'https://gitlab.example.test',
          fetcher,
        ).listReadablePrivateProjectMemberIds({ sourceRef: 'group/api', token }),
      ).rejects.toMatchObject({ code: 'invalid_provider_response' });
    },
  );

  it('refuses visibility that cannot be proven from a private project member list', async () => {
    const { fetcher, calls } = mockFetch((url) =>
      url.pathname.endsWith('/projects/group%2Fapi')
        ? Response.json({
            id: 8,
            path_with_namespace: 'group/api',
            default_branch: 'main',
            visibility: 'internal',
          })
        : Response.json([]),
    );
    await expect(
      new GitLabConnector(
        'https://gitlab.example.test',
        fetcher,
      ).listReadablePrivateProjectMemberIds({
        sourceRef: 'group/api',
        token,
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(calls).toHaveLength(1);
  });

  it('fails closed instead of returning a partial project roster at the page cap', async () => {
    const { fetcher, calls } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fapi'))
        return Response.json({
          id: 8,
          path_with_namespace: 'group/api',
          default_branch: 'main',
          visibility: 'private',
        });
      const page = Number(url.searchParams.get('page'));
      return Response.json([{ id: page, access_level: 20, state: 'active', expires_at: null }], {
        headers: { 'x-next-page': String(page + 1) },
      });
    });
    await expect(
      new GitLabConnector(
        'https://gitlab.example.test',
        fetcher,
      ).listReadablePrivateProjectMemberIds({
        sourceRef: 'group/api',
        token,
      }),
    ).rejects.toMatchObject({ code: 'invalid_provider_response' });
    expect(calls).toHaveLength(1 + 25);
  });

  it('verifies project identity, fetches bounded contract files at the pushed commit, and scans before returning', async () => {
    const declaration = `export interface ButtonProps {\n  label: string;\n  variant?: 'primary' | 'secondary';\n}\n`;
    const files: Record<string, unknown> = {
      'packages/ui/src/button.d.ts': encodedFile('packages/ui/src/button.d.ts', declaration),
      'specs/openapi.yaml': encodedFile('specs/openapi.yaml', 'openapi: 3.1.0\npaths: {}\n'),
    };
    const { fetcher, calls } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fui-library'))
        return Response.json({
          id: 42,
          path_with_namespace: 'group/ui-library',
          default_branch: 'main',
        });
      if (url.pathname.endsWith('/projects/42/repository/branches/main'))
        return Response.json({ name: 'main', default: true, commit: { id: commitSha } });
      if (url.pathname.endsWith(`/projects/42/repository/commits/${commitSha}/diff`))
        return Response.json([
          { new_path: 'packages/ui/src/button.d.ts' },
          { new_path: 'specs/openapi.yaml' },
          { new_path: 'src/server.ts' },
          { new_path: 'node_modules/package.d.ts' },
        ]);
      const match = /\/repository\/files\/([^/]+)$/.exec(url.pathname);
      const path = match ? decodeURIComponent(match[1]!) : '';
      return Response.json(files[path]);
    });
    const connector = new GitLabConnector('https://gitlab.example.test', fetcher);
    const result = await connector.fetchChangedContracts({
      sourceRef: 'group/ui-library',
      commitSha,
      branchRef: 'refs/heads/main',
      token,
    });
    expect(result).toMatchObject({
      projectId: 42,
      sourceRef: 'group/ui-library',
      commitSha,
      truncated: false,
    });
    expect(result.files.map((file) => file.path)).toEqual([
      'packages/ui/src/button.d.ts',
      'specs/openapi.yaml',
    ]);
    expect(result.files[0]?.content).toBe(declaration);
    expect(calls).toHaveLength(5);
    expect(calls.some((url) => url.pathname.includes('PRIVATE-TOKEN'))).toBe(false);
    expect(calls[3]?.searchParams.get('ref')).toBe(commitSha);
  });

  it('rejects a project path mismatch before fetching repository files', async () => {
    const { fetcher, calls } = mockFetch((url) =>
      url.pathname.endsWith('/projects/group%2Fui-library')
        ? Response.json({
            id: 42,
            path_with_namespace: 'group/other-project',
            default_branch: 'main',
          })
        : Response.json([]),
    );
    const connector = new GitLabConnector('https://gitlab.example.test', fetcher);
    await expect(
      connector.fetchChangedContracts({
        sourceRef: 'group/ui-library',
        commitSha,
        branchRef: 'refs/heads/main',
        token,
      }),
    ).rejects.toMatchObject({ code: 'invalid_provider_response' });
    expect(calls).toHaveLength(1);
  });

  it('skips a delayed commit when the default branch has advanced', async () => {
    const currentHead = 'b'.repeat(40);
    const { fetcher, calls } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fapi'))
        return Response.json({ id: 7, path_with_namespace: 'group/api', default_branch: 'main' });
      if (url.pathname.endsWith('/projects/7/repository/branches/main'))
        return Response.json({ name: 'main', default: true, commit: { id: currentHead } });
      throw new Error('A stale push must not fetch its commit diff or files');
    });
    const connector = new GitLabConnector('https://gitlab.example.test', fetcher);
    const result = await connector.fetchChangedContracts({
      sourceRef: 'group/api',
      commitSha,
      branchRef: 'refs/heads/main',
      token,
    });
    expect(result.skippedReason).toBe('stale_commit');
    expect(result.files).toEqual([]);
    expect(result.removedPaths).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it('ignores non-default branches before reading repository content', async () => {
    const { fetcher, calls } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fapi'))
        return Response.json({ id: 7, path_with_namespace: 'group/api', default_branch: 'main' });
      throw new Error('A non-default branch must not be queried');
    });
    const connector = new GitLabConnector('https://gitlab.example.test', fetcher);
    const result = await connector.fetchChangedContracts({
      sourceRef: 'group/api',
      commitSha,
      branchRef: 'refs/heads/feature/change',
      token,
    });
    expect(result.skippedReason).toBe('non_default_branch');
    expect(result.files).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it('reports deleted and renamed contract paths while fetching the renamed destination', async () => {
    const renamedFile = encodedFile(
      'packages/client/v2.d.ts',
      'export interface Client { fetch(path: URL): Promise<Response> }',
    );
    const { fetcher } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fapi'))
        return Response.json({ id: 7, path_with_namespace: 'group/api', default_branch: 'main' });
      if (url.pathname.endsWith('/projects/7/repository/branches/main'))
        return Response.json({ name: 'main', default: true, commit: { id: commitSha } });
      if (url.pathname.endsWith(`/projects/7/repository/commits/${commitSha}/diff`))
        return Response.json([
          { new_path: 'packages/client/v1.d.ts', deleted_file: true },
          {
            old_path: 'packages/client/legacy.d.ts',
            new_path: 'packages/client/v2.d.ts',
            renamed_file: true,
          },
        ]);
      return Response.json(renamedFile);
    });
    const connector = new GitLabConnector('https://gitlab.example.test', fetcher);
    const result = await connector.fetchChangedContracts({
      sourceRef: 'group/api',
      commitSha,
      branchRef: 'refs/heads/main',
      token,
    });
    expect(result.files.map((file) => file.path)).toEqual(['packages/client/v2.d.ts']);
    expect(result.removedPaths).toEqual(['packages/client/legacy.d.ts', 'packages/client/v1.d.ts']);
    expect(result.truncated).toBe(false);
  });

  it('reconciles the current default branch and returns only changed files and removed paths', async () => {
    const currentHead = 'c'.repeat(40);
    const unchanged = 'export interface ButtonProps { label: string }';
    const changed = 'export interface ButtonProps { label: string; disabled?: boolean }';
    const unchangedHash = createHash('sha256').update(unchanged).digest('hex');
    const { fetcher, calls } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fui-library'))
        return Response.json({
          id: 42,
          path_with_namespace: 'group/ui-library',
          default_branch: 'main',
        });
      if (url.pathname.endsWith('/projects/42/repository/branches/main'))
        return Response.json({ name: 'main', default: true, commit: { id: currentHead } });
      if (url.pathname.endsWith('/projects/42/repository/tree'))
        return Response.json([
          { path: 'packages/ui/button.d.ts', type: 'blob' },
          { path: 'specs/openapi.yaml', type: 'blob' },
          { path: 'README.md', type: 'blob' },
        ]);
      const match = /\/repository\/files\/([^/]+)$/.exec(url.pathname);
      const path = match ? decodeURIComponent(match[1]!) : '';
      const content = path.endsWith('.d.ts') ? unchanged : changed;
      const file = encodedFile(path, content);
      file.commit_id = currentHead;
      file.ref = currentHead;
      return Response.json(file);
    });
    const result = await new GitLabConnector(
      'https://gitlab.example.test',
      fetcher,
    ).fetchCurrentContracts({
      sourceRef: 'group/ui-library',
      token,
      knownPaths: [
        { path: 'packages/ui/button.d.ts', contentSha256: unchangedHash },
        { path: 'specs/openapi.yaml', contentSha256: 'd'.repeat(64) },
        { path: 'specs/openapi.removed.yaml', contentSha256: 'e'.repeat(64) },
      ],
    });
    expect(result.commitSha).toBe(currentHead);
    expect(result.files.map((file) => file.path)).toEqual(['specs/openapi.yaml']);
    expect(result.removedPaths).toEqual(['specs/openapi.removed.yaml']);
    expect(calls.every((url) => url.searchParams.get('ref') !== 'main')).toBe(true);
  });

  it('fails closed when a current-branch tree exceeds the snapshot cap', async () => {
    const { fetcher } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fui-library'))
        return Response.json({
          id: 42,
          path_with_namespace: 'group/ui-library',
          default_branch: 'main',
        });
      if (url.pathname.endsWith('/projects/42/repository/branches/main'))
        return Response.json({ name: 'main', default: true, commit: { id: commitSha } });
      if (url.pathname.endsWith('/projects/42/repository/tree'))
        return Response.json(
          Array.from({ length: 101 }, (_, index) => ({
            path: `types/${index}.d.ts`,
            type: 'blob',
          })),
        );
      throw new Error('A truncated snapshot must not fetch contract contents');
    });
    const result = await new GitLabConnector(
      'https://gitlab.example.test',
      fetcher,
    ).fetchCurrentContracts({
      sourceRef: 'group/ui-library',
      token,
      knownPaths: [],
    });
    expect(result.truncated).toBe(true);
    expect(result.files).toEqual([]);
    expect(result.removedPaths).toEqual([]);
  });

  it('rejects file content returned for a different ref than the pushed commit', async () => {
    const file = encodedFile('specs/openapi.json', '{"openapi":"3.1.0"}');
    file.ref = 'main';
    const { fetcher } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fapi'))
        return Response.json({ id: 7, path_with_namespace: 'group/api', default_branch: 'main' });
      if (url.pathname.endsWith('/projects/7/repository/branches/main'))
        return Response.json({ name: 'main', default: true, commit: { id: commitSha } });
      if (url.pathname.endsWith(`/projects/7/repository/commits/${commitSha}/diff`))
        return Response.json([{ new_path: 'specs/openapi.json' }]);
      return Response.json(file);
    });
    const connector = new GitLabConnector('https://gitlab.example.test', fetcher);
    await expect(
      connector.fetchChangedContracts({
        sourceRef: 'group/api',
        commitSha,
        branchRef: 'refs/heads/main',
        token,
      }),
    ).rejects.toMatchObject({ code: 'invalid_provider_response' });
  });

  it('rejects secret-bearing source files without returning their contents', async () => {
    const secretContent = `openapi: 3.1.0\n# api_key: ghp_${'A'.repeat(32)}\n`;
    const { fetcher } = mockFetch((url) => {
      if (url.pathname.endsWith('/projects/group%2Fapi'))
        return Response.json({ id: 7, path_with_namespace: 'group/api', default_branch: 'main' });
      if (url.pathname.endsWith('/projects/7/repository/branches/main'))
        return Response.json({ name: 'main', default: true, commit: { id: commitSha } });
      if (url.pathname.endsWith(`/projects/7/repository/commits/${commitSha}/diff`))
        return Response.json([{ new_path: 'specs/openapi.yaml' }]);
      return Response.json(encodedFile('specs/openapi.yaml', secretContent));
    });
    const connector = new GitLabConnector('https://gitlab.example.test', fetcher);
    let caught: unknown;
    try {
      await connector.fetchChangedContracts({
        sourceRef: 'group/api',
        commitSha,
        branchRef: 'refs/heads/main',
        token,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(GitLabProviderError);
    expect(caught).toMatchObject({ code: 'content_rejected' });
    expect((caught as Error).message).not.toContain('ghp_');
  });

  it('maps access denial to a stable non-sensitive error and rejects insecure remote URLs', async () => {
    const { fetcher } = mockFetch(() => new Response(null, { status: 403 }));
    const connector = new GitLabConnector('https://gitlab.example.test', fetcher);
    await expect(
      connector.fetchChangedContracts({
        sourceRef: 'group/api',
        commitSha,
        branchRef: 'refs/heads/main',
        token,
      }),
    ).rejects.toMatchObject({ code: 'permission_denied' });
    expect(() => new GitLabConnector('http://gitlab.example.test')).toThrow();
  });
});
