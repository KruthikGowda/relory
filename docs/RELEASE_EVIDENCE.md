# Release evidence linkage

The release evidence resolver provides a deterministic resolver for Jira issue and GitLab release evidence. It accepts a project-scoped request and a trusted `ReleaseEvidenceReader`. The reader is a server-side integration seam. The resolver makes no network requests. The optional operator reader described below supplies the provider integration.

A reader must authenticate its provider, enforce live source access for the Relory project on every read, and return null when evidence is unavailable. The project identifier supplied to the reader is not itself authorization. The caller must bind it to the authenticated project. Reader results are validated for exact scope and identity before use. A reader must derive the issue-to-commit link from provider development metadata and the release-to-commit link from the release target or verified Git ancestry. Text, branch names, and agent assertions cannot establish either link.

Jira identity consists of the site and issue ID. GitLab identity consists of the instance and project ID, with full commit hashes. Release tags can move, so the release reference also pins its target commit. Merge request evidence is reported only when the provider reports a merged request with the linked commit as its merge commit. Deployment evidence is reported only for a successful deployment of the exact release target in the identified environment. A successful historical deployment does not establish the currently running version. Missing or mismatched optional evidence remains unknown.

`issueMentionHints` produces bounded discovery hints from text. Its results are never accepted as verified links. The synthetic tests cover mismatched scopes, identities, ancestry, deployment status and provider errors. No source content is stored or published by this utility.

## Operator provider reader

The optional operator command uses `ScopedReleaseProviderReader` to verify a request against explicitly configured Jira and GitLab sources. Run it from a trusted operator environment. The request contains identifiers only and cannot select an API host, credential, repository binding, or publication audience.

Create an owner-only JSON configuration outside the repository, with permissions `0600`. The following values are synthetic.

```json
{
  "allowedOrigins": [
    "https://jira.example.test",
    "https://git.example.test",
    "https://relory.example.test"
  ],
  "projects": [
    {
      "project": "11111111-1111-4111-8111-111111111111",
      "jira": {
        "site": "jira",
        "origin": "https://jira.example.test",
        "credentialEnv": "JIRA_RELEASE_READ",
        "repositoryId": "repo-17"
      },
      "gitlab": {
        "instance": "lab",
        "origin": "https://git.example.test",
        "credentialEnv": "GITLAB_RELEASE_READ",
        "projectId": "17"
      },
      "publish": {
        "origin": "https://relory.example.test",
        "credentialEnv": "RELORY_RELEASE_PROPOSE",
        "audience": "project"
      }
    }
  ]
}
```

Bind the Jira development repository ID to the exact GitLab project ID after verifying the integration’s repository mapping. Origins must be exact HTTPS origins on the operator allowlist. Each project binding authorizes its named service principals to read those sources. Use a separately provisioned, least-privilege credential for each provider and project publication. Configure the optional publication binding only after confirming the Relory project audience is permitted to receive these identifiers and relationships. The Relory credential should have `context:publish` for that project and no review authority. Supply credentials through the named environment variables using an approved secret manager. Keep credentials out of the configuration, request, shell history, and repository.

```json
{
  "project": "11111111-1111-4111-8111-111111111111",
  "issue": { "site": "jira", "issueId": "23" },
  "commit": {
    "repository": { "instance": "lab", "projectId": "17" },
    "sha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  },
  "release": {
    "repository": { "instance": "lab", "projectId": "17" },
    "tag": "v1.0",
    "commitSha": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }
}
```

```sh
node --import tsx scripts/release-evidence.ts --config /secure/operator-config.json < request.json
node --import tsx scripts/release-evidence.ts --config /secure/operator-config.json --publish < request.json
```

The second command explicitly submits an ordinary project-only observation for review. It never accepts a record or requests reuse. The idempotency key is `release_evidence_` followed by the SHA-256 of the project ID, a NUL byte, and the deterministic JSON observation content. A change to verified evidence produces a different key. The command exits unsuccessfully when required evidence or the proposal receipt is unavailable. A failed receipt can follow a successful submission, so retry with the same verified evidence to reuse the key.

## Provider verification

- Jira authenticates the configured principal and reads the issue by immutable numeric ID. The [development information repository API](https://developer.atlassian.com/cloud/jira/software/rest/api-group-development-information/) must return the configured repository ID and a commit with the full SHA and an explicit issue ID or current issue key in its issue associations. The [issue API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/) checks issue visibility for the principal. Jira development information access requires an integration authorized for `read:dev-info:jira`. The API returns at most the most recent 400 entities, so missing older links remain unknown.
- GitLab authenticates the configured principal and checks the numeric project and commit IDs. The [release](https://docs.gitlab.com/api/releases/) and [tag](https://docs.gitlab.com/api/tags/) responses must both identify the pinned target commit. This implementation requires the issue-linked commit to be that exact target. It does not infer ancestry.
- Optional merge requests use the project-scoped merge request IID and must report a merged state and the exact merge commit. Optional [deployments](https://docs.gitlab.com/api/deployments/) use the deployment ID, successful status, exact target SHA, and provider environment ID. Historical success does not establish current deployment.
- Redirects are disabled, responses are bounded and validated, and provider errors are withheld. Missing or denied optional evidence remains unknown. The resulting proposal retains ordinary unverified proposal provenance in Relory pending independent review.

Live provider permissions, Jira development integration availability, repository mapping, and the Relory credential’s project scope require operator configuration. Synthetic tests exercise both providers and the MCP proposal transport without live credentials.
