import { z } from 'zod';
import type {
  GitLabCommitRef,
  GitLabDeploymentRef,
  GitLabMergeRequestRef,
  GitLabReleaseRef,
  JiraIssueRef,
  ReleaseEvidenceReader,
  ReleaseEvidenceRequest,
} from './release-evidence.js';

const name = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const id = z.string().regex(/^[1-9][0-9]{0,19}$/);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const tag = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/)
  .refine((s) => !s.includes('..') && !s.includes('//') && !s.endsWith('/'));
const credentialName = z.string().regex(/^[A-Z][A-Z0-9_]{2,127}$/);

// Origins come exclusively from an operator-owned configuration, never a request.
function httpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      !url.username &&
      !url.password &&
      value === url.origin &&
      !!url.hostname
    );
  } catch {
    return false;
  }
}
const origin = z.string().max(256).refine(httpsOrigin);
const binding = z.strictObject({
  project: name,
  jira: z.strictObject({ site: name, origin, credentialEnv: credentialName, repositoryId: name }),
  gitlab: z.strictObject({ instance: name, origin, credentialEnv: credentialName, projectId: id }),
  publish: z
    .strictObject({ origin, credentialEnv: credentialName, audience: z.literal('project') })
    .optional(),
});
export const releaseProviderConfigSchema = z
  .strictObject({
    allowedOrigins: z.array(origin).min(1).max(100),
    projects: z.array(binding).min(1).max(100),
  })
  .superRefine((config, ctx) => {
    const seen = new Set<string>();
    const credentialOrigins = new Map<string, string>();
    const publishCredentials = new Set<string>();
    for (const project of config.projects) {
      if (
        seen.has(project.project) ||
        !config.allowedOrigins.includes(project.jira.origin) ||
        !config.allowedOrigins.includes(project.gitlab.origin) ||
        (project.publish &&
          (!config.allowedOrigins.includes(project.publish.origin) ||
            !z.uuid().safeParse(project.project).success ||
            [project.jira.credentialEnv, project.gitlab.credentialEnv].includes(
              project.publish.credentialEnv,
            )))
      )
        ctx.addIssue({ code: 'custom', message: 'Invalid or duplicate project binding' });
      seen.add(project.project);
      for (const provider of [
        project.jira,
        project.gitlab,
        ...(project.publish ? [project.publish] : []),
      ]) {
        const previous = credentialOrigins.get(provider.credentialEnv);
        if (previous && previous !== provider.origin)
          ctx.addIssue({
            code: 'custom',
            message: 'Credential cannot be sent to multiple origins',
          });
        credentialOrigins.set(provider.credentialEnv, provider.origin);
      }
      if (
        project.jira.credentialEnv === project.gitlab.credentialEnv ||
        (project.publish && publishCredentials.has(project.publish.credentialEnv))
      )
        ctx.addIssue({ code: 'custom', message: 'Credentials must be separately scoped' });
      if (project.publish) publishCredentials.add(project.publish.credentialEnv);
    }
  });
type Config = z.infer<typeof releaseProviderConfigSchema>;
type Binding = Config['projects'][number];
type Fetch = typeof fetch;
type Secrets = (name: string) => string | undefined;

const issueResponse = z.object({
  id,
  key: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}-[1-9][0-9]{0,19}$/),
});
const devCommit = z.object({
  id: sha,
  hash: sha.optional(),
  issueKeys: z.array(z.string().max(100)).max(100).optional(),
  associations: z
    .array(
      z.object({
        associationType: z.string().max(100),
        values: z.array(z.string().max(100)).max(100),
      }),
    )
    .max(100)
    .optional(),
});
const devRepository = z.object({ id: name, commits: z.array(devCommit).max(400) });
const gitProject = z.object({ id: z.number().int().positive().safe() });
const gitUser = z.object({ id: z.number().int().positive().safe() });
const gitRelease = z.object({ tag_name: tag, commit: z.object({ id: sha }) });
const gitTag = z.object({ name: tag, commit: z.object({ id: sha }) });
const gitCommit = z.object({ id: sha });
const gitDeployment = z.object({
  id: z.number().int().positive().safe(),
  sha,
  status: z.enum(['created', 'running', 'success', 'failed', 'canceled', 'blocked']),
  environment: z.object({ id: z.number().int().positive().safe() }),
});
const gitMerge = z.object({
  iid: z.number().int().positive().safe(),
  state: z.enum(['opened', 'closed', 'merged', 'locked']),
  merge_commit_sha: sha.nullable(),
});

async function jsonGet(
  fetcher: Fetch,
  url: URL,
  token: string,
  kind: 'jira' | 'gitlab',
): Promise<unknown> {
  // Never follow a redirect carrying a provider credential. The caller constructs
  // every path from validated IDs and the configured origin.
  if (!/^[\x21-\x7e]{8,8192}$/.test(token)) return null;
  try {
    const response = await fetcher(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers:
        kind === 'jira'
          ? { accept: 'application/json', authorization: `Bearer ${token}` }
          : { accept: 'application/json', 'PRIVATE-TOKEN': token },
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const limit = 1024 * 1024;
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      return null;
    }
    if (!response.body) return null;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.byteLength;
        if (size > limit) {
          await reader.cancel();
          return null;
        }
        chunks.push(part.value);
      }
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return null;
  }
}

export class ScopedReleaseProviderReader implements ReleaseEvidenceReader {
  private readonly config: Config;
  constructor(
    config: unknown,
    private readonly secrets: Secrets,
    private readonly fetcher: Fetch = fetch,
  ) {
    this.config = releaseProviderConfigSchema.parse(config);
  }
  allowsRequest(request: ReleaseEvidenceRequest): boolean {
    const binding = this.binding(request.project);
    return (
      !!binding &&
      request.issue.site === binding.jira.site &&
      request.commit.repository.instance === binding.gitlab.instance &&
      request.commit.repository.projectId === binding.gitlab.projectId
    );
  }
  private binding(project: string): Binding | undefined {
    return this.config.projects.find((item) => item.project === project);
  }
  private async get(b: Binding, provider: 'jira' | 'gitlab', path: string): Promise<unknown> {
    const config = b[provider];
    const token = this.secrets(config.credentialEnv);
    if (!token) return null;
    return jsonGet(this.fetcher, new URL(path, config.origin), token, provider);
  }
  private async issue(project: string, ref: JiraIssueRef) {
    const b = this.binding(project);
    if (!b || b.jira.site !== ref.site || !id.safeParse(ref.issueId).success) return null;
    const me = z
      .object({ accountId: z.string().min(1).max(256) })
      .safeParse(await this.get(b, 'jira', '/rest/api/3/myself'));
    if (!me.success) return null;
    const issue = issueResponse.safeParse(
      await this.get(b, 'jira', `/rest/api/3/issue/${ref.issueId}?fields=id`),
    );
    return issue.success && issue.data.id === ref.issueId ? issue.data : null;
  }
  private async repository(project: string, ref: { instance: string; projectId: string }) {
    const b = this.binding(project);
    if (
      !b ||
      b.gitlab.instance !== ref.instance ||
      b.gitlab.projectId !== ref.projectId ||
      !id.safeParse(ref.projectId).success
    )
      return null;
    const user = gitUser.safeParse(await this.get(b, 'gitlab', '/api/v4/user'));
    if (!user.success) return null;
    const repo = gitProject.safeParse(
      await this.get(b, 'gitlab', `/api/v4/projects/${ref.projectId}`),
    );
    return repo.success && String(repo.data.id) === ref.projectId ? b : null;
  }
  private async target(project: string, release: GitLabReleaseRef) {
    if (!tag.safeParse(release.tag).success || !sha.safeParse(release.commitSha).success)
      return null;
    const b = await this.repository(project, release.repository);
    if (!b) return null;
    const path = `/api/v4/projects/${release.repository.projectId}`;
    const encoded = encodeURIComponent(release.tag);
    const [r, t] = await Promise.all([
      this.get(b, 'gitlab', `${path}/releases/${encoded}`),
      this.get(b, 'gitlab', `${path}/repository/tags/${encoded}`),
    ]);
    const rel = gitRelease.safeParse(r);
    const ref = gitTag.safeParse(t);
    return rel.success &&
      ref.success &&
      rel.data.tag_name === release.tag &&
      ref.data.name === release.tag &&
      rel.data.commit.id === release.commitSha &&
      ref.data.commit.id === release.commitSha
      ? b
      : null;
  }
  async readIssue(project: string, issue: JiraIssueRef) {
    return (await this.issue(project, issue)) ? { project, issue } : null;
  }
  async readIssueCommit(project: string, issue: JiraIssueRef, commit: GitLabCommitRef) {
    if (!sha.safeParse(commit.sha).success) return null;
    const b = await this.repository(project, commit.repository);
    if (!b) return null;
    const issueData = await this.issue(project, issue);
    if (!issueData) return null;
    const [raw, rawCommit] = await Promise.all([
      this.get(
        b,
        'jira',
        `/rest/devinfo/0.10/repository/${encodeURIComponent(b.jira.repositoryId)}`,
      ),
      this.get(
        b,
        'gitlab',
        `/api/v4/projects/${commit.repository.projectId}/repository/commits/${commit.sha}`,
      ),
    ]);
    const repo = devRepository.safeParse(raw);
    const git = gitCommit.safeParse(rawCommit);
    if (
      !repo.success ||
      !git.success ||
      repo.data.id !== b.jira.repositoryId ||
      git.data.id !== commit.sha
    )
      return null;
    const linked = repo.data.commits.some((entry) => {
      if (entry.id !== commit.sha || (entry.hash !== undefined && entry.hash !== commit.sha))
        return false;
      const matches = (v: string) => v === issueData.id || v === issueData.key;
      return (
        entry.issueKeys?.some(matches) ||
        entry.associations?.some(
          (a) => a.associationType === 'issueIdOrKeys' && a.values.some(matches),
        )
      );
    });
    return linked ? { project, issue, commit, basis: 'jira_development_commit' } : null;
  }
  async readRelease(project: string, release: GitLabReleaseRef) {
    return (await this.target(project, release)) ? { project, release } : null;
  }
  async readReleaseCommit(project: string, release: GitLabReleaseRef, commit: GitLabCommitRef) {
    if (
      release.repository.instance !== commit.repository.instance ||
      release.repository.projectId !== commit.repository.projectId ||
      release.commitSha !== commit.sha
    )
      return null;
    return (await this.target(project, release))
      ? { project, release, commit, basis: 'release_target' }
      : null;
  }
  async readDeployment(project: string, deployment: GitLabDeploymentRef) {
    if (!id.safeParse(deployment.deploymentId).success) return null;
    const b = await this.repository(project, deployment.repository);
    if (!b) return null;
    const raw = await this.get(
      b,
      'gitlab',
      `/api/v4/projects/${deployment.repository.projectId}/deployments/${deployment.deploymentId}`,
    );
    const parsed = gitDeployment.safeParse(raw);
    if (!parsed.success || String(parsed.data.id) !== deployment.deploymentId) return null;
    return {
      project,
      deployment,
      commit: { repository: deployment.repository, sha: parsed.data.sha },
      environmentId: String(parsed.data.environment.id),
      status: parsed.data.status,
    };
  }
  async readMergeRequest(project: string, mergeRequest: GitLabMergeRequestRef) {
    if (!id.safeParse(mergeRequest.mergeRequestId).success) return null;
    const b = await this.repository(project, mergeRequest.repository);
    if (!b) return null;
    const raw = await this.get(
      b,
      'gitlab',
      `/api/v4/projects/${mergeRequest.repository.projectId}/merge_requests/${mergeRequest.mergeRequestId}`,
    );
    const parsed = gitMerge.safeParse(raw);
    if (!parsed.success || String(parsed.data.iid) !== mergeRequest.mergeRequestId) return null;
    return {
      project,
      mergeRequest,
      status: parsed.data.state,
      mergeCommitSha: parsed.data.merge_commit_sha,
    };
  }
}
