import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError } from '../../domain/src/index.js';
import { assertSafe } from '../../security/src/index.js';

export type GitLabErrorCode =
  | 'provider_unavailable'
  | 'source_unavailable'
  | 'invalid_provider_response'
  | 'permission_denied'
  | 'content_rejected'
  | 'security_scan_unavailable';

export class GitLabProviderError extends Error {
  constructor(readonly code: GitLabErrorCode) {
    super(code);
  }
}

export type FetchedContractFile = Readonly<{
  path: string;
  commitSha: string;
  blobSha: string;
  contentSha256: string;
  content: string;
}>;

export type KnownSourcePath = Readonly<{
  path: string;
  contentSha256: string | null;
}>;

export type FetchedCommitContracts = Readonly<{
  projectId: number;
  sourceRef: string;
  commitSha: string;
  files: readonly FetchedContractFile[];
  removedPaths: readonly string[];
  truncated: boolean;
  skippedReason: 'no_default_branch' | 'non_default_branch' | 'stale_commit' | null;
}>;

const projectSchema = z.object({
  id: z.number().int().positive(),
  path_with_namespace: z.string().min(1).max(200),
  default_branch: z.string().min(1).max(255).nullable(),
});
const accessProjectSchema = projectSchema.extend({
  visibility: z.enum(['private', 'internal', 'public']),
});
const gitLabVersionSchema = z.object({ version: z.string().min(1).max(128) });
const projectMemberPageSchema = z.array(
  z.object({
    id: z.number().int().positive(),
    access_level: z.number().int().min(0).max(100),
    state: z.string().min(1).max(64),
    expires_at: z.iso.date().nullable().optional(),
  }),
);
const branchSchema = z.object({
  name: z.string().min(1).max(255),
  default: z.boolean(),
  commit: z.object({ id: z.string().regex(/^([a-f0-9]{40}|[a-f0-9]{64})$/) }),
});
const diffSchema = z.array(
  z.object({
    new_path: z.string().min(1).max(1024),
    old_path: z.string().min(1).max(1024).optional(),
    deleted_file: z.boolean().optional(),
    renamed_file: z.boolean().optional(),
  }),
);
const fileSchema = z.object({
  file_path: z.string().min(1).max(1024),
  size: z.number().int().nonnegative().max(65536),
  encoding: z.literal('base64'),
  content: z.string().max(90000),
  content_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  commit_id: z.string().regex(/^([a-f0-9]{40}|[a-f0-9]{64})$/),
  ref: z.string().min(1).max(256),
  blob_id: z.string().regex(/^[a-f0-9]{40,64}$/),
});
const treePageSchema = z.array(
  z.object({ path: z.string().min(1).max(1024), type: z.enum(['blob', 'tree']) }),
);

const MAX_DIFF_BYTES = 262144;
const MAX_FILE_BYTES = 65536;
const MAX_TOTAL_FILE_BYTES = 262144;
const MAX_FILES = 20;
const MAX_SNAPSHOT_FILES = 100;
const MAX_SNAPSHOT_BYTES = 1048576;
const MAX_TREE_PAGES = 25;
const MAX_MEMBER_PAGES = 25;
const MAX_TRACKED_PATHS = 200;
const FETCH_TIMEOUT_MS = 8000;
// GitLab roles are not fully hierarchical. Planner gained private repository
// access in GitLab 18.7; do not infer that permission on older instances.
// Unknown access levels fail closed instead of inheriting access numerically.
const PLANNER_PRIVATE_CODE_MIN_VERSION = [18, 7, 0] as const;
const CODE_READABLE_ACCESS_LEVELS = new Set([20, 25, 30, 40, 50]);

function versionAtLeast(version: string, minimum: readonly number[]): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-(?:ee|ce))?$/.exec(version);
  if (!match) throw new GitLabProviderError('invalid_provider_response');
  const actual = match.slice(1, 4).map(Number);
  if (actual.some((part) => !Number.isSafeInteger(part)))
    throw new GitLabProviderError('invalid_provider_response');
  for (let index = 0; index < minimum.length; index++) {
    if (actual[index]! > minimum[index]!) return true;
    if (actual[index]! < minimum[index]!) return false;
  }
  return true;
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

function candidatePath(path: string): boolean {
  if (
    path.length > 256 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    [...path].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || code === 127;
    }) ||
    path.split('/').some((part) => part === '.' || part === '..' || part.startsWith('.')) ||
    /(?:^|\/)(?:node_modules|vendor|dist|build|coverage|generated)(?:\/|$)/i.test(path)
  )
    return false;
  return (
    /(?:^|\/)(?:openapi|swagger)(?:\.[^/]+)?\.(?:json|ya?ml)$/i.test(path) || /\.d\.ts$/i.test(path)
  );
}

function validBranchRef(value: string): boolean {
  return (
    value.startsWith('refs/heads/') &&
    value.length > 'refs/heads/'.length &&
    value.length <= 256 &&
    [...value].every((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code > 32 && code !== 127;
    })
  );
}

async function boundedBody(response: Response, limit: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel();
    throw new GitLabProviderError('invalid_provider_response');
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      length += item.value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new GitLabProviderError('invalid_provider_response');
      }
      chunks.push(item.value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    length,
  );
}

export class GitLabConnector {
  private readonly baseUrl: URL;
  private readonly apiPrefix: string;
  private readonly fetcher: typeof fetch;

  constructor(baseUrl: string, fetcher: typeof fetch = fetch) {
    const parsed = new URL(baseUrl);
    const loopbackHttp = parsed.protocol === 'http:' && isLoopback(parsed.hostname);
    if (
      (parsed.protocol !== 'https:' && !loopbackHttp) ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    )
      throw new Error('GitLab API URL must use HTTPS without embedded credentials');
    this.baseUrl = parsed;
    this.apiPrefix = `${parsed.pathname.replace(/\/$/, '')}/api/v4`;
    this.fetcher = fetcher;
  }

  async listReadablePrivateProjectMemberIds(input: {
    sourceRef: string;
    token: string;
    now?: Date;
  }): Promise<ReadonlySet<number>> {
    if (
      !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(input.sourceRef) ||
      input.sourceRef.split('/').some((part) => part === '.' || part === '..') ||
      !/^[\x21-\x7e]{8,8192}$/.test(input.token)
    )
      throw new GitLabProviderError('invalid_provider_response');

    const projectResponse = await this.get(
      `projects/${encodeURIComponent(input.sourceRef)}`,
      input.token,
      32768,
    );
    const project = accessProjectSchema.safeParse(projectResponse.data);
    if (!project.success || project.data.path_with_namespace !== input.sourceRef)
      throw new GitLabProviderError('invalid_provider_response');
    // Internal/public projects can expose repository contents to principals
    // outside the enumerated membership set, so they are not auditable here.
    if (project.data.visibility !== 'private') throw new GitLabProviderError('permission_denied');

    const readable = new Set<number>();
    const planners = new Set<number>();
    const seen = new Set<number>();
    const todayUtc = (input.now ?? new Date()).toISOString().slice(0, 10);
    let complete = false;
    for (let page = 1; page <= MAX_MEMBER_PAGES; page++) {
      const url = new URL(
        `${this.apiPrefix}/projects/${project.data.id}/members/all`,
        this.baseUrl,
      );
      url.searchParams.set('per_page', '100');
      url.searchParams.set('page', String(page));
      const response = await this.getUrl(url, input.token, 512 * 1024);
      const members = projectMemberPageSchema.safeParse(response.data);
      if (!members.success || members.data.length > 100)
        throw new GitLabProviderError('invalid_provider_response');
      for (const member of members.data) {
        if (seen.has(member.id)) throw new GitLabProviderError('invalid_provider_response');
        seen.add(member.id);
        const unexpired = !member.expires_at || member.expires_at > todayUtc;
        if (member.state === 'active' && unexpired) {
          if (CODE_READABLE_ACCESS_LEVELS.has(member.access_level)) readable.add(member.id);
          else if (member.access_level === 15) planners.add(member.id);
        }
      }
      const hasNext =
        Boolean(response.headers.get('x-next-page')) ||
        /rel="next"/.test(response.headers.get('link') ?? '');
      if (!hasNext) {
        complete = true;
        break;
      }
      if (page === MAX_MEMBER_PAGES || members.data.length === 0)
        throw new GitLabProviderError('invalid_provider_response');
    }
    if (!complete) throw new GitLabProviderError('invalid_provider_response');
    if (planners.size > 0) {
      const versionResponse = await this.get(`version`, input.token, 32768);
      const version = gitLabVersionSchema.safeParse(versionResponse.data);
      if (!version.success) throw new GitLabProviderError('invalid_provider_response');
      if (versionAtLeast(version.data.version, PLANNER_PRIVATE_CODE_MIN_VERSION))
        for (const id of planners) readable.add(id);
    }
    return readable;
  }

  async fetchChangedContracts(input: {
    sourceRef: string;
    commitSha: string;
    branchRef: string;
    token: string;
  }): Promise<FetchedCommitContracts> {
    if (
      !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(input.sourceRef) ||
      input.sourceRef.split('/').some((part) => part === '.' || part === '..') ||
      !/^([a-f0-9]{40}|[a-f0-9]{64})$/.test(input.commitSha) ||
      !validBranchRef(input.branchRef) ||
      !/^[\x21-\x7e]{8,8192}$/.test(input.token)
    )
      throw new GitLabProviderError('invalid_provider_response');

    const projectResponse = await this.get(
      `projects/${encodeURIComponent(input.sourceRef)}`,
      input.token,
      32768,
    );
    const project = projectSchema.safeParse(projectResponse.data);
    if (!project.success || project.data.path_with_namespace !== input.sourceRef)
      throw new GitLabProviderError('invalid_provider_response');

    if (!project.data.default_branch)
      return {
        projectId: project.data.id,
        sourceRef: input.sourceRef,
        commitSha: input.commitSha,
        files: [],
        removedPaths: [],
        truncated: false,
        skippedReason: 'no_default_branch',
      };
    const defaultBranch = project.data.default_branch.replace(/^refs\/heads\//, '');
    const defaultRef = `refs/heads/${defaultBranch}`;
    if (input.branchRef !== defaultRef)
      return {
        projectId: project.data.id,
        sourceRef: input.sourceRef,
        commitSha: input.commitSha,
        files: [],
        removedPaths: [],
        truncated: false,
        skippedReason: 'non_default_branch',
      };
    const branchResponse = await this.get(
      `projects/${project.data.id}/repository/branches/${encodeURIComponent(defaultBranch)}`,
      input.token,
      32768,
    );
    const branch = branchSchema.safeParse(branchResponse.data);
    if (!branch.success || branch.data.name !== defaultBranch)
      throw new GitLabProviderError('invalid_provider_response');
    if (!branch.data.default)
      return {
        projectId: project.data.id,
        sourceRef: input.sourceRef,
        commitSha: input.commitSha,
        files: [],
        removedPaths: [],
        truncated: false,
        skippedReason: 'non_default_branch',
      };
    if (branch.data.commit.id !== input.commitSha)
      return {
        projectId: project.data.id,
        sourceRef: input.sourceRef,
        commitSha: input.commitSha,
        files: [],
        removedPaths: [],
        truncated: false,
        skippedReason: 'stale_commit',
      };

    const diffResponse = await this.get(
      `projects/${project.data.id}/repository/commits/${input.commitSha}/diff?per_page=100&page=1`,
      input.token,
      MAX_DIFF_BYTES,
    );
    const diffs = diffSchema.safeParse(diffResponse.data);
    if (!diffs.success) throw new GitLabProviderError('invalid_provider_response');
    const removedPaths = diffs.data.flatMap((diff) => {
      const path = diff.deleted_file
        ? diff.new_path
        : diff.renamed_file
          ? diff.old_path
          : undefined;
      if (diff.renamed_file && !diff.deleted_file && !diff.old_path)
        throw new GitLabProviderError('invalid_provider_response');
      return path && candidatePath(path) ? [path] : [];
    });
    const candidates = diffs.data
      .filter((diff) => !diff.deleted_file && candidatePath(diff.new_path))
      .map((diff) => diff.new_path);
    const uniquePaths = [...new Set(candidates)].sort();
    const uniqueRemovedPaths = [...new Set(removedPaths)].sort();
    const truncated =
      uniquePaths.length + uniqueRemovedPaths.length > MAX_FILES ||
      diffs.data.length >= 100 ||
      Boolean(diffResponse.headers.get('x-next-page')) ||
      /rel="next"/.test(diffResponse.headers.get('link') ?? '');
    const files: FetchedContractFile[] = [];
    let totalBytes = 0;
    for (const path of uniquePaths.slice(0, MAX_FILES)) {
      const encodedPath = encodeURIComponent(path);
      const url = new URL(
        `${this.apiPrefix}/projects/${project.data.id}/repository/files/${encodedPath}`,
        this.baseUrl,
      );
      url.searchParams.set('ref', input.commitSha);
      const response = await this.getUrl(url, input.token, MAX_FILE_BYTES * 2);
      const file = fileSchema.safeParse(response.data);
      if (
        !file.success ||
        file.data.file_path !== path ||
        file.data.commit_id !== input.commitSha ||
        file.data.ref !== input.commitSha
      )
        throw new GitLabProviderError('invalid_provider_response');
      const bytes = Buffer.from(file.data.content, 'base64');
      if (
        bytes.length > MAX_FILE_BYTES ||
        bytes.toString('base64') !== file.data.content ||
        createHash('sha256').update(bytes).digest('hex') !== file.data.content_sha256
      )
        throw new GitLabProviderError('invalid_provider_response');
      totalBytes += bytes.length;
      if (totalBytes > MAX_TOTAL_FILE_BYTES)
        throw new GitLabProviderError('invalid_provider_response');
      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        continue;
      }
      try {
        await assertSafe(content);
      } catch (error) {
        if (
          error instanceof AppError &&
          ['SENSITIVE_CONTENT_DETECTED', 'UNTRUSTED_INSTRUCTIONS_DETECTED'].includes(error.code)
        )
          throw new GitLabProviderError('content_rejected');
        throw new GitLabProviderError('security_scan_unavailable');
      }
      files.push({
        path,
        commitSha: input.commitSha,
        blobSha: file.data.blob_id,
        contentSha256: file.data.content_sha256,
        content,
      });
    }
    return {
      projectId: project.data.id,
      sourceRef: input.sourceRef,
      commitSha: input.commitSha,
      files,
      removedPaths: uniqueRemovedPaths,
      truncated,
      skippedReason: null,
    };
  }

  async fetchCurrentContracts(input: {
    sourceRef: string;
    token: string;
    knownPaths: readonly KnownSourcePath[];
  }): Promise<FetchedCommitContracts> {
    if (
      !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(input.sourceRef) ||
      input.sourceRef.split('/').some((part) => part === '.' || part === '..') ||
      !/^[\x21-\x7e]{8,8192}$/.test(input.token) ||
      input.knownPaths.length > MAX_TRACKED_PATHS ||
      input.knownPaths.some(
        (item) =>
          !candidatePath(item.path) ||
          (item.contentSha256 !== null && !/^[a-f0-9]{64}$/.test(item.contentSha256)),
      )
    )
      throw new GitLabProviderError('invalid_provider_response');

    const projectResponse = await this.get(
      `projects/${encodeURIComponent(input.sourceRef)}`,
      input.token,
      32768,
    );
    const project = projectSchema.safeParse(projectResponse.data);
    if (!project.success || project.data.path_with_namespace !== input.sourceRef)
      throw new GitLabProviderError('invalid_provider_response');
    if (!project.data.default_branch)
      return {
        projectId: project.data.id,
        sourceRef: input.sourceRef,
        commitSha: '0'.repeat(40),
        files: [],
        removedPaths: [],
        truncated: false,
        skippedReason: 'no_default_branch',
      };

    const branchName = project.data.default_branch.replace(/^refs\/heads\//, '');
    const branchResponse = await this.get(
      `projects/${project.data.id}/repository/branches/${encodeURIComponent(branchName)}`,
      input.token,
      32768,
    );
    const branch = branchSchema.safeParse(branchResponse.data);
    if (!branch.success || branch.data.name !== branchName)
      throw new GitLabProviderError('invalid_provider_response');
    if (!branch.data.default)
      return {
        projectId: project.data.id,
        sourceRef: input.sourceRef,
        commitSha: branch.data.commit.id,
        files: [],
        removedPaths: [],
        truncated: false,
        skippedReason: 'non_default_branch',
      };

    const treePaths = new Set<string>();
    let treeBytes = 0;
    let treeTruncated = false;
    for (let page = 1; page <= MAX_TREE_PAGES; page++) {
      const url = new URL(
        `${this.apiPrefix}/projects/${project.data.id}/repository/tree`,
        this.baseUrl,
      );
      url.searchParams.set('ref', branch.data.commit.id);
      url.searchParams.set('recursive', 'true');
      url.searchParams.set('per_page', '100');
      url.searchParams.set('page', String(page));
      const response = await this.getUrl(url, input.token, MAX_DIFF_BYTES);
      const entries = treePageSchema.safeParse(response.data);
      if (!entries.success) throw new GitLabProviderError('invalid_provider_response');
      treeBytes += Buffer.byteLength(JSON.stringify(entries.data), 'utf8');
      if (treeBytes > MAX_SNAPSHOT_BYTES) {
        treeTruncated = true;
        break;
      }
      for (const entry of entries.data) {
        if (entry.type === 'blob' && candidatePath(entry.path)) treePaths.add(entry.path);
      }
      if (treePaths.size > MAX_SNAPSHOT_FILES) {
        treeTruncated = true;
        break;
      }
      const hasNext =
        Boolean(response.headers.get('x-next-page')) ||
        /rel="next"/.test(response.headers.get('link') ?? '');
      if (!hasNext) break;
      if (page === MAX_TREE_PAGES) treeTruncated = true;
    }
    if (treeTruncated)
      return {
        projectId: project.data.id,
        sourceRef: input.sourceRef,
        commitSha: branch.data.commit.id,
        files: [],
        removedPaths: [],
        truncated: true,
        skippedReason: null,
      };

    const known = new Map(input.knownPaths.map((item) => [item.path, item.contentSha256]));
    const removedPaths = [...known.keys()].filter((path) => !treePaths.has(path)).sort();
    const files: FetchedContractFile[] = [];
    let totalFileBytes = treeBytes;
    for (const path of [...treePaths].sort()) {
      const url = new URL(
        `${this.apiPrefix}/projects/${project.data.id}/repository/files/${encodeURIComponent(path)}`,
        this.baseUrl,
      );
      url.searchParams.set('ref', branch.data.commit.id);
      const response = await this.getUrl(url, input.token, MAX_FILE_BYTES * 2);
      const file = fileSchema.safeParse(response.data);
      if (
        !file.success ||
        file.data.file_path !== path ||
        file.data.commit_id !== branch.data.commit.id ||
        file.data.ref !== branch.data.commit.id
      )
        throw new GitLabProviderError('invalid_provider_response');
      const bytes = Buffer.from(file.data.content, 'base64');
      if (
        bytes.length > MAX_FILE_BYTES ||
        bytes.toString('base64') !== file.data.content ||
        createHash('sha256').update(bytes).digest('hex') !== file.data.content_sha256
      )
        throw new GitLabProviderError('invalid_provider_response');
      totalFileBytes += bytes.length;
      if (totalFileBytes > MAX_SNAPSHOT_BYTES || bytes.length > 9000)
        throw new GitLabProviderError('invalid_provider_response');
      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        throw new GitLabProviderError('invalid_provider_response');
      }
      try {
        await assertSafe(content);
      } catch (error) {
        if (
          error instanceof AppError &&
          ['SENSITIVE_CONTENT_DETECTED', 'UNTRUSTED_INSTRUCTIONS_DETECTED'].includes(error.code)
        )
          throw new GitLabProviderError('content_rejected');
        throw new GitLabProviderError('security_scan_unavailable');
      }
      if (known.get(path) !== file.data.content_sha256) {
        files.push({
          path,
          commitSha: branch.data.commit.id,
          blobSha: file.data.blob_id,
          contentSha256: file.data.content_sha256,
          content,
        });
      }
    }
    return {
      projectId: project.data.id,
      sourceRef: input.sourceRef,
      commitSha: branch.data.commit.id,
      files,
      removedPaths,
      truncated: false,
      skippedReason: null,
    };
  }

  private async get(
    path: string,
    token: string,
    limit: number,
  ): Promise<{ data: unknown; headers: Headers }> {
    const url = new URL(`${this.apiPrefix}/${path}`, this.baseUrl);
    return this.getUrl(url, token, limit);
  }

  private async getUrl(
    url: URL,
    token: string,
    limit: number,
  ): Promise<{ data: unknown; headers: Headers }> {
    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: 'GET',
        headers: { accept: 'application/json', 'PRIVATE-TOKEN': token },
        redirect: 'error',
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch {
      throw new GitLabProviderError('provider_unavailable');
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403)
        throw new GitLabProviderError('permission_denied');
      if (response.status === 404) throw new GitLabProviderError('source_unavailable');
      if (response.status === 429 || response.status >= 500)
        throw new GitLabProviderError('provider_unavailable');
      throw new GitLabProviderError('invalid_provider_response');
    }
    const body = await boundedBody(response, limit);
    let data: unknown;
    try {
      data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    } catch {
      throw new GitLabProviderError('invalid_provider_response');
    }
    return { data, headers: response.headers };
  }
}
