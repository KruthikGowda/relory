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
