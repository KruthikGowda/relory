import { z } from 'zod';

// This module consumes a trusted, project-scoped provider reader. It does not
// authenticate provider responses, fetch data, or accept agent claims as proof.
const instance = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const numericId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const tag = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/)
  .refine((value) => !value.includes('..') && !value.includes('//') && !value.endsWith('/'));
const issueRef = z.strictObject({ site: instance, issueId: numericId });
const repositoryRef = z.strictObject({ instance, projectId: numericId });
const commitRef = z.strictObject({ repository: repositoryRef, sha });
const releaseRef = z.strictObject({ repository: repositoryRef, tag, commitSha: sha });
const deploymentRef = z.strictObject({ repository: repositoryRef, deploymentId: numericId });
const mergeRef = z.strictObject({ repository: repositoryRef, mergeRequestId: numericId });
const requestSchema = z.strictObject({
  project: instance,
  issue: issueRef,
  commit: commitRef,
  release: releaseRef,
  deployment: deploymentRef.optional(),
  mergeRequest: mergeRef.optional(),
});

export type JiraIssueRef = z.infer<typeof issueRef>;
export type GitLabRepositoryRef = z.infer<typeof repositoryRef>;
export type GitLabCommitRef = z.infer<typeof commitRef>;
export type GitLabReleaseRef = z.infer<typeof releaseRef>;
export type GitLabDeploymentRef = z.infer<typeof deploymentRef>;
export type GitLabMergeRequestRef = z.infer<typeof mergeRef>;
export type ReleaseEvidenceRequest = z.infer<typeof requestSchema>;

const issueSnapshot = z.strictObject({ project: instance, issue: issueRef });
const issueCommitSnapshot = z.strictObject({
  project: instance,
  issue: issueRef,
  commit: commitRef,
  basis: z.literal('jira_development_commit'),
});
const releaseSnapshot = z.strictObject({ project: instance, release: releaseRef });
const releaseCommitSnapshot = z.strictObject({
  project: instance,
  release: releaseRef,
  commit: commitRef,
  basis: z.enum(['release_target', 'verified_commit_ancestry']),
});
const deploymentSnapshot = z.strictObject({
  project: instance,
  deployment: deploymentRef,
  commit: commitRef,
  environmentId: numericId,
  status: z.enum(['created', 'running', 'success', 'failed', 'canceled', 'blocked']),
});
const mergeSnapshot = z.strictObject({
  project: instance,
  mergeRequest: mergeRef,
  status: z.enum(['opened', 'closed', 'merged', 'locked']),
  mergeCommitSha: sha.nullable(),
});

// Implementations must authenticate the provider, enforce live source access
// for the given Relory project, and return null when evidence is unavailable.
// Relationships must come from provider metadata or verified Git ancestry,
// never from text, branch names, or an agent-supplied assertion.
export interface ReleaseEvidenceReader {
  allowsRequest?(request: ReleaseEvidenceRequest): boolean;
  readIssue(project: string, ref: JiraIssueRef): Promise<unknown>;
  readIssueCommit(project: string, issue: JiraIssueRef, commit: GitLabCommitRef): Promise<unknown>;
  readRelease(project: string, ref: GitLabReleaseRef): Promise<unknown>;
  readReleaseCommit(
    project: string,
    release: GitLabReleaseRef,
    commit: GitLabCommitRef,
  ): Promise<unknown>;
  readDeployment(project: string, ref: GitLabDeploymentRef): Promise<unknown>;
  readMergeRequest(project: string, ref: GitLabMergeRequestRef): Promise<unknown>;
}

function sameRepository(a: GitLabRepositoryRef, b: GitLabRepositoryRef): boolean {
  return a.instance === b.instance && a.projectId === b.projectId;
}
function sameIssue(a: JiraIssueRef, b: JiraIssueRef): boolean {
  return a.site === b.site && a.issueId === b.issueId;
}
function sameCommit(a: GitLabCommitRef, b: GitLabCommitRef): boolean {
  return sameRepository(a.repository, b.repository) && a.sha === b.sha;
}
function sameRelease(a: GitLabReleaseRef, b: GitLabReleaseRef): boolean {
  return (
    sameRepository(a.repository, b.repository) && a.tag === b.tag && a.commitSha === b.commitSha
  );
}

export type VerifiedReleaseEvidence = Readonly<{
  project: string;
  issue: JiraIssueRef;
  commit: GitLabCommitRef;
  release: GitLabReleaseRef;
  relationship: 'verified';
  merge: { ref: GitLabMergeRequestRef; status: 'merged'; mergeCommitSha: string } | null;
  deployment: { ref: GitLabDeploymentRef; environmentId: string; status: 'success' } | null;
}>;

// Publication accepts only an unchanged result from this process. Serialized
// evidence must be resolved again against the live providers.
const verifiedResults = new WeakSet<object>();
function freezeEvidence<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeEvidence(child);
    Object.freeze(value);
  }
  return value;
}
export function isVerifiedReleaseEvidence(value: unknown): value is VerifiedReleaseEvidence {
  return !!value && typeof value === 'object' && verifiedResults.has(value);
}

// No link is emitted unless every required provider record and relationship
// agrees. Optional merge/deployment evidence is independently verified.
export async function resolveReleaseEvidence(
  reader: ReleaseEvidenceReader,
  input: unknown,
): Promise<VerifiedReleaseEvidence | null> {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) return null;
  const r = parsed.data;
  if (!sameRepository(r.commit.repository, r.release.repository)) return null;
  if (r.deployment && !sameRepository(r.commit.repository, r.deployment.repository)) return null;
  if (r.mergeRequest && !sameRepository(r.commit.repository, r.mergeRequest.repository))
    return null;
  if (reader.allowsRequest && !reader.allowsRequest(r)) return null;
  try {
    const [issueRaw, issueCommitRaw, releaseRaw, releaseCommitRaw] = await Promise.all([
      reader.readIssue(r.project, r.issue),
      reader.readIssueCommit(r.project, r.issue, r.commit),
      reader.readRelease(r.project, r.release),
      reader.readReleaseCommit(r.project, r.release, r.commit),
    ]);
    const issue = issueSnapshot.safeParse(issueRaw);
    const issueCommit = issueCommitSnapshot.safeParse(issueCommitRaw);
    const release = releaseSnapshot.safeParse(releaseRaw);
    const releaseCommit = releaseCommitSnapshot.safeParse(releaseCommitRaw);
    if (
      !issue.success ||
      !issueCommit.success ||
      !release.success ||
      !releaseCommit.success ||
      issue.data.project !== r.project ||
      !sameIssue(issue.data.issue, r.issue) ||
      issueCommit.data.project !== r.project ||
      !sameIssue(issueCommit.data.issue, r.issue) ||
      !sameCommit(issueCommit.data.commit, r.commit) ||
      release.data.project !== r.project ||
      !sameRelease(release.data.release, r.release) ||
      releaseCommit.data.project !== r.project ||
      !sameRelease(releaseCommit.data.release, r.release) ||
      !sameCommit(releaseCommit.data.commit, r.commit) ||
      (releaseCommit.data.basis === 'release_target' && r.release.commitSha !== r.commit.sha)
    )
      return null;

    const [deploymentRaw, mergeRaw] = await Promise.all([
      r.deployment ? reader.readDeployment(r.project, r.deployment).catch(() => null) : null,
      r.mergeRequest ? reader.readMergeRequest(r.project, r.mergeRequest).catch(() => null) : null,
    ]);
    const deployment = deploymentSnapshot.safeParse(deploymentRaw);
    const merge = mergeSnapshot.safeParse(mergeRaw);
    const result: VerifiedReleaseEvidence = {
      project: r.project,
      issue: r.issue,
      commit: r.commit,
      release: r.release,
      relationship: 'verified',
      merge:
        r.mergeRequest &&
        merge.success &&
        merge.data.project === r.project &&
        sameRepository(merge.data.mergeRequest.repository, r.mergeRequest.repository) &&
        merge.data.mergeRequest.mergeRequestId === r.mergeRequest.mergeRequestId &&
        merge.data.status === 'merged' &&
        merge.data.mergeCommitSha === r.commit.sha
          ? { ref: r.mergeRequest, status: 'merged', mergeCommitSha: merge.data.mergeCommitSha }
          : null,
      deployment:
        r.deployment &&
        deployment.success &&
        deployment.data.project === r.project &&
        sameRepository(deployment.data.deployment.repository, r.deployment.repository) &&
        deployment.data.deployment.deploymentId === r.deployment.deploymentId &&
        sameRepository(deployment.data.commit.repository, r.release.repository) &&
        deployment.data.commit.sha === r.release.commitSha &&
        deployment.data.status === 'success'
          ? { ref: r.deployment, environmentId: deployment.data.environmentId, status: 'success' }
          : null,
    };
    freezeEvidence(result);
    verifiedResults.add(result);
    return result;
  } catch {
    // Provider exceptions can contain source details. Never expose them.
    return null;
  }
}

// Text mentions are discovery hints only. They cannot establish a relationship.
export function issueMentionHints(text: string): string[] {
  if (text.length > 8192) return [];
  return [...new Set(text.match(/\b[A-Z][A-Z0-9]{1,15}-[1-9][0-9]{0,9}\b/g) ?? [])].slice(0, 20);
}
