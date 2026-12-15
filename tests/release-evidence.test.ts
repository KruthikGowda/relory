import { describe, expect, it, vi } from 'vitest';
import {
  issueMentionHints,
  resolveReleaseEvidence,
  type ReleaseEvidenceReader,
  type ReleaseEvidenceRequest,
} from '../packages/connectors/src/index.js';

const repository = { instance: 'gitlab-test', projectId: '17' };
const commit = { repository, sha: 'a'.repeat(40) };
const issue = { site: 'jira-test', issueId: '23' };
const release = { repository, tag: 'v1.2.3', commitSha: 'b'.repeat(40) };
const deployment = { repository, deploymentId: '41' };
const mergeRequest = { repository, mergeRequestId: '53' };
const project = 'relory-test';
const request: ReleaseEvidenceRequest = {
  project,
  issue,
  commit,
  release,
  deployment,
  mergeRequest,
};

function fixture(overrides: Partial<ReleaseEvidenceReader> = {}): ReleaseEvidenceReader {
  return {
    readIssue: vi.fn(async () => ({ project, issue })),
    readIssueCommit: vi.fn(async () => ({
      project,
      issue,
      commit,
      basis: 'jira_development_commit',
    })),
    readRelease: vi.fn(async () => ({ project, release })),
    readReleaseCommit: vi.fn(async () => ({
      project,
      release,
      commit,
      basis: 'verified_commit_ancestry',
    })),
    readDeployment: vi.fn(async () => ({
      project,
      deployment,
      commit: { repository, sha: release.commitSha },
      environmentId: '7',
      status: 'success',
    })),
    readMergeRequest: vi.fn(async () => ({
      project,
      mergeRequest,
      status: 'merged',
      mergeCommitSha: commit.sha,
    })),
    ...overrides,
  };
}

describe('release evidence resolution', () => {
  it('links verified issue and release ancestry without treating merged or deployed as equivalent', async () => {
    const reader = fixture();
    const evidence = await resolveReleaseEvidence(reader, request);
    expect(evidence).toMatchObject({
      issue,
      commit,
      release,
      relationship: 'verified',
      merge: { status: 'merged' },
      deployment: { ref: deployment, environmentId: '7', status: 'success' },
    });
    expect(reader.readIssueCommit).toHaveBeenCalledWith(project, issue, commit);
  });

  it('reports successful deployment only for the exact release target and environment', async () => {
    const reader = fixture({
      readDeployment: async () => ({
        project,
        deployment,
        commit: { repository, sha: release.commitSha },
        environmentId: '7',
        status: 'success',
      }),
    });
    expect(await resolveReleaseEvidence(reader, request)).toMatchObject({
      deployment: { ref: deployment, environmentId: '7', status: 'success' },
    });
    expect(
      (
        await resolveReleaseEvidence(
          fixture({
            readDeployment: async () => ({
              project,
              deployment,
              commit,
              environmentId: '7',
              status: 'success',
            }),
          }),
          request,
        )
      )?.deployment,
    ).toBeNull();
    for (const status of ['created', 'running', 'failed', 'canceled', 'blocked']) {
      const failed = fixture({
        readDeployment: async () => ({
          project,
          deployment,
          commit: { repository, sha: release.commitSha },
          environmentId: '7',
          status,
        }),
      });
      expect((await resolveReleaseEvidence(failed, request))?.deployment).toBeNull();
    }
  });

  it('never promotes text mentions or branch names into verified links', async () => {
    expect(issueMentionHints('Fix DEMO-42, DEMO-42 and OTHER-7')).toEqual(['DEMO-42', 'OTHER-7']);
    expect(issueMentionHints('x'.repeat(8193))).toEqual([]);
    const reader = fixture({
      readIssueCommit: async () => ({ project, issue, commit, basis: 'text_mention' }),
    });
    expect(await resolveReleaseEvidence(reader, request)).toBeNull();
  });

  it('rejects unverified, mismatched, cross-site and cross-project source evidence', async () => {
    const candidates: Partial<ReleaseEvidenceReader>[] = [
      { readIssue: async () => ({ project, issue: { ...issue, site: 'other-site' } }) },
      {
        readIssueCommit: async () => ({
          project: 'other-project',
          issue,
          commit,
          basis: 'jira_development_commit',
        }),
      },
      {
        readIssueCommit: async () => ({
          project,
          issue,
          commit: { ...commit, repository: { ...repository, projectId: '18' } },
          basis: 'jira_development_commit',
        }),
      },
      {
        readRelease: async () => ({ project, release: { ...release, commitSha: 'c'.repeat(40) } }),
      },
      { readReleaseCommit: async () => ({ project, release, commit, basis: 'release_target' }) },
      { readReleaseCommit: async () => ({ project, release, commit, basis: 'branch_name' }) },
      {
        readIssue: async () => {
          throw Error('private provider detail');
        },
      },
    ];
    for (const override of candidates)
      expect(await resolveReleaseEvidence(fixture(override), request)).toBeNull();
  });

  it('rejects invalid inputs before consulting providers', async () => {
    const reader = fixture();
    for (const invalid of [
      { ...request, issue: { ...issue, issueId: 'DEMO-42' } },
      { ...request, commit: { ...commit, sha: 'abc123' } },
      { ...request, release: { ...release, repository: { ...repository, instance: 'other' } } },
      { ...request, deployment: { ...deployment, repository: { ...repository, projectId: '18' } } },
      { ...request, trusted: true },
    ])
      expect(await resolveReleaseEvidence(reader, invalid)).toBeNull();
    expect(reader.readIssue).not.toHaveBeenCalled();
  });

  it('keeps missing optional evidence unknown and rejects mismatched optional evidence', async () => {
    const reader = fixture({
      readDeployment: async () => ({
        project: 'other-project',
        deployment,
        commit,
        environmentId: '7',
        status: 'success',
      }),
      readMergeRequest: async () => {
        throw Error('private provider detail');
      },
    });
    expect(await resolveReleaseEvidence(reader, request)).toMatchObject({
      relationship: 'verified',
      merge: null,
      deployment: null,
    });
    const wrongMerge = fixture({
      readMergeRequest: async () => ({
        project,
        mergeRequest,
        status: 'merged',
        mergeCommitSha: release.commitSha,
      }),
    });
    expect((await resolveReleaseEvidence(wrongMerge, request))?.merge).toBeNull();
  });
});
