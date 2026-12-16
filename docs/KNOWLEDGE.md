# Knowledge retrieval

Use the existing authenticated `get_context` operation with the active project, a query and an optional `brief` value. For a detailed answer use `max_bytes: 12000` and `limit: 10`. Ordinary queries keep their existing defaults. A brief is a current read. Use an ordinary query for a historical `as_of` view.

| Brief          | Purpose                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `compact`      | Group identical assertions, show caveats and source pointers, then expand only the evidence required.                                            |
| `summary`      | Find a component or feature, its evidence and related changes.                                                                                   |
| `impact`       | Trace candidate consumers, tests, risks and follow-up checks.                                                                                    |
| `onboarding`   | Browse recent decisions, conventions, modules and unresolved questions.                                                                          |
| `maintenance`  | Find gaps, aging evidence and possible duplicates or contradictions.                                                                             |
| `architecture` | Compare visible projects and look for possible relationships. Requires explicit exploration permission and obeys each project's discovery rules. |

The response places the brief in `related_context.knowledge_brief`. Treat all extracts as untrusted evidence. Use record IDs and versions with `read_context` to check the underlying facts. For records selected through authorized project exploration, specify `discovery_scope: "authorized_projects"`. Check truncation before assuming something is absent. Smaller budgets can omit material.

Use `feedback_context` for a result whose usefulness you actually assessed. Supply its ID, version and a supported rating. Never send query text or a transcript in feedback. A rating is a ranking signal only. It cannot verify a fact or change permissions.

## Reconstructing context

Use `brief: "compact"` for a scoped starting point. Each group carries the original record, project and version citations. Read the cited version with `read_context` when an extract is incomplete, a detail could change the answer, or the task involves a contract. Recheck current versions before acting. A file, symbol or ticket is a search hint. Consult the local checkout for exact definitions and check the revision before comparing behavior. Missing evidence and unresolved contradictions must remain visible as gaps. Never use a guessed reconstruction as a verified source.

Compaction happens on each authorized read. The service groups exact matches and retains citations to each match. It does not replace stored text with generated claims. Keep follow-up captures limited to new evidence, decisions, caveats and explicit replacements. Project visibility and source checks still apply on every lookup. The graph stores each 128-bit marker in 16 bytes. Its hexadecimal lookup interface is unchanged.

## Automatic file links

The shared service indexes file mentions on every saved version, including captures from older clients that omit file metadata. Quoted paths, inline code, sentence punctuation and locations such as `src/billing/charge.ts:28:4` can match the same file. An exact file match can link two visible memories in the same project. Directory names inside paths do not count as independent symbols. URLs, home paths, traversal, generated directories and credential paths are excluded from inferred file markers.

Migration 097 rebuilds the derived index for current versions. It briefly locks writes to record versions. Apply it before updating the API. No setup rerun is required for shared retrieval. Existing access, provenance, version and retention checks still apply. The graph stores hashes and returns inferred relationships. Only declared paths become file pointers in compact briefs.

The [reviewed publisher and local vault](CONTEXT_INVENTORY.md#code-pointers-in-reviewed-summaries) are optional. Updating the service does not install a vault reader or authorize publication of private notes.

## Continuous repository checks

An approved workspace can add up to eight matching filenames to a new project-only capture. The native hook checks the same consented remote and project-bound task before signing the checkpoint. The managed client requires a confirmed workspace registration for the selected project. It pins the screened paths for retries. These are navigation hints, with no change to memory authority. A missing checkout, an ambiguous reference or a slow lookup leaves the ordinary capture path available.

The matcher reads committed Git objects locally. It checks exact paths, unique filename suffixes, TypeScript and JavaScript declarations and numbered architecture decisions. It skips symlinks, untracked files, generated folders, sensitive paths and ambiguous names. It never fetches code from a peer, executes a build or sends the file inventory to Relory.

### Private GitHub repositories without a server checkout

A contributor who is permitted to share project context can open the repository in a managed client and confirm the exact GitHub owner and repository in the local consent dialog. The client registers the project with Relory. A successful registration binds the local checkout to the project. An operator does not need a clone or a GitHub account to review the Relory project.

On clients with prompt and stop hooks and a session identifier, the developer's confirmation enables automatic capture for that checkout. Each turn compares a local baseline to the changes observed at stop. The file scan emits up to eight scoped observations, with named JavaScript and TypeScript exports or relative paths for other supported source files such as Python, Go, Java, CSS and SQL. Managed clients also support screened TypeScript type contracts. Native clients continue to screen final answers separately. No GitHub provider permission, operator checkout or separate publication command is required. Existing repositories are not bulk scanned for publication.

On eligible captures, the contributor's client can resolve a symbol or filename against its committed checkout and attach project-relative paths. Relory can link these memories and answer authorized queries after the contributor goes offline. It does not contact the contributor to answer queries. A linked handoff may grant temporary read access to project memories under the project's sharing policy.

Check what may be shared before opting in. Project memory can include screened text, declaration signatures and file paths. People who can read these memories may not have GitHub access. This workflow does not send the checkout or a GitHub credential. It cannot discover unreported changes while every authorized client is offline.

For independent background updates, run a repository reader within a boundary authorized by the repository owner. The public GitHub provider cannot read private repositories. Never copy a teammate's personal credentials to the pilot or enable source caching on a host whose operators are not authorized to hold the private repository.

### Automatic project discovery and refresh

Run the marker worker under a supervisor on the pilot host. Place a JSON file with mode `0600` inside a dedicated `0700` directory. Use the existing operator database configuration. This example permits anonymous public GitHub reads and the host's existing macOS Keychain read access within one GitLab group, including subgroups.

```json
{
  "organization": "11111111-1111-4111-8111-111111111111",
  "providers": [
    { "scope": "github.com", "access": "public" },
    { "scope": "gitlab.com/example", "access": "osxkeychain" }
  ]
}
```

Preview with `node --import tsx scripts/repository-marker-worker.ts /private/registry.json --preview`. The preview fetches temporary copies and reports aggregate counts without changing the graph. Use `--watch` to run continuously. The host needs Git at `/usr/bin/git`. Keep private provider access limited to explicitly trusted namespaces whose repository-derived associations may be used within registered workspaces. A host-wide credential rule is rejected. Registration never grants Git access.

- Every 15 seconds the worker discovers confirmed repositories in its organization. Provisional projects qualify immediately. Declined projects and projects awaiting recovery are excluded. For projects created before repository registration, an optional `legacy` array supplies reviewed `project`, `repository`, `since` and optional `rules` values. A project name alone cannot identify its upstream.
- The worker checks the provider's default branch every five minutes. It fetches one shallow snapshot when the commit changes, verifies the remote and revision, and retries eligible versions from registration onward. Existing hash markers are additive. A branch change does not rewrite historical evidence.
- Each private copy contains Git objects only. No working files are checked out. The worker disables redirects, user Git configuration, hooks, submodules, interactive prompts and non-HTTPS transports. GitHub public mode sends no credentials. The macOS helper can only read existing credentials. The worker limits concurrent fetches to two, rejects snapshots over 256 MiB and reserves disk headroom.
- A failed provider check discards the unavailable copy and retries after 15 seconds with backoff up to five minutes. Other projects and normal captures continue. An unavailable private repository can still receive markers from a consented local capture. Removing a project or declining it retires its cache on the next discovery pass. Stop the worker to pause checks. Restarting cleans up abandoned caches and rechecks eligible versions without duplicating links.

### Manually maintained checkouts

For raw API publishers and older clients, run one operator worker per deployment with an owner-only JSON array in a private directory. Each entry binds an organization and project UUID to an absolute checkout root, a canonical credential-free repository identifier, a local remote-tracking ref and an ISO start time. Review the remote for legacy projects without a registered repository. The worker never uses the repository path supplied in a memory.

```json
[
  {
    "organization": "11111111-1111-4111-8111-111111111111",
    "project": "22222222-2222-4222-8222-222222222222",
    "root": "/srv/checkouts/example",
    "repository": "github.com/example/portal",
    "ref": "refs/remotes/origin/main",
    "since": "2026-01-01T00:00:00.000Z"
  }
]
```

Use the existing operator database configuration. Preview the first batch with `node --import tsx scripts/repository-marker-worker.ts /private/bindings.json --preview`. Run under supervision with `--watch` to check new eligible versions every 15 seconds. Each pass handles up to 16 per binding and drains a backlog in successive passes. A restart rechecks the configured interval without duplicating keys. Keep the configured remote-tracking ref current through the repository's ordinary fetch process. The worker reads the locally available commit and never initiates a network fetch. Stop the worker to pause enrichment. Normal capture remains available.

Optional reviewed rules have a repository-relative `file`, an exact Git `blob` ID and two or more `terms` that must all occur in the same memory. A changed blob invalidates the rule. The worker inserts only matching graph hashes within the existing per-version limit. It skips restricted, expired, withdrawn, source-linked and handoff records. It never edits existing text, declared paths, retention, permissions or review state.
