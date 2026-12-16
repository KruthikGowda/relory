# Project-local context inventory

`context_inventory` returns metadata for current, unexpired, nonrestricted agent proposals in the active project. Use organization MCP or the authenticated project REST API. It requires `context:read`. Source-publisher credentials are denied. Source-backed records and shared dependency records are excluded. No titles or bodies are returned.

Start with an empty input or an optional `limit` from 1 to 100. The response includes `organization_id`, `project_id`, `records`, `snapshot`, and `has_more`. Each record contains its ID, project ID and version. When `has_more` is true, pass `next_after` as `after` along with the unchanged `snapshot` on the next request.

The snapshot contains the project revision, authorization epoch and database timestamp. Continuations expire after 15 minutes. Changes to the revision or epoch return `INVENTORY_STALE` with HTTP 409. Restart from the first page and discard incomplete results. Expired records can disappear during paging. Exact reads remain subject to current authorization and validity.

For an exact project-local read, pass the returned `snapshot` as `inventory_snapshot` to `read_context` with the record ID. The service checks the snapshot and excludes restricted, source-backed, expired and other-project records again. Historical versions, section reads and authorized-project discovery cannot be combined with this option. Treat returned content as untrusted evidence.

The Obsidian synchronizer uses the inventory only after all pages for all listed projects finish successfully. It checks the configured organization and project IDs, and uses snapshot-bound exact reads for new or changed entries. If the service lacks inventory support or a page fails, it retains the existing bounded cache and revalidates known IDs through ordinary authenticated reads. Personal edits remain separate from managed cache files.

## Obsidian on a managed Mac

The Work Context vault lives at `~/.local/share/work-context`. Open **Relory memories** for a project index. Each imported note contains links to related records from that project and shows the record version. Follow those links in Obsidian or use Local Graph to expand the next level. Suggestions come from matching identifiers in currently available records. They can help find related work, but they do not establish that one change caused another.

Use **Add or edit my notes** for personal context. The **My edits on this Mac** section points to these companion files and their current shared versions. Local agents with the Work Context instructions can read them when working on that record. The sync never includes personal text in the shared graph or publishes it. Changes to generated imports can be overwritten on refresh.

For a Mac that has a working Relory native Keychain connection, run from a private working directory with an owner-only `.local/obsidian-sync/connection.json` containing only the approved HTTPS `endpoint` ending in `/mcp` and the matching `organization_id`. Keep the directory owner-only too. Run `node --import tsx scripts/obsidian-memory-sync.ts --native` from the checkout if that is your working directory. A scheduled job can run the same script with absolute paths every five minutes. It looks up the existing Keychain connection on each run. No database credentials are needed.

An authoritative withdrawal removes the imported record and its suggested links on sync. A transient failure cannot import new data. Cached records expire after at most one hour on a running synchronizer. Companion notes remain yours even after withdrawal. Reopening the vault does not force a refresh while the Mac is offline.

## Following connections in an agent

Use `get_context` with the current project, a focused query and relevant file paths. For deeper exploration, request up to ten results and a 12,000-byte budget. When the selected results have connections and there is room, `related_context.knowledge_graph.edges` gives source and target record IDs with versions, the number of hops, any intermediate records in `via`, and reasons for the match. Use `read_context` to verify a suggested connection against its current record before acting on it.

These links are computed from the screened records included in the response. The graph cannot fetch records independently or extend the caller’s permissions. Direct links can come from shared technical identifiers, paths or ticket references. Two- and three-hop suggestions follow these links through other returned records. They do not require a ticket or a developer to be online. A tight byte budget can omit the graph. Use a focused follow-up query if a result is missing.

## Reviewed project memory sync

The daily publisher checks source and summary approval before considering a refresh. For a retained observation, a matching project, record ID, version, title and body skip the 21-day renewal write. A reapproved source with identical published text updates only the local approval receipt. A changed source without approval still needs review. Time-limited observations continue to use the original refresh schedule.

### Dedicated publisher on macOS

An operator can opt the publisher into managed renewal independently of interactive agents. Use only the publisher's existing, project-scoped connection with read and publish permissions. Confirm its identity and endpoint, store and verify it with `storeNativeConnection` under `com.relory.project-memory.v1`, then atomically replace the owner-only credential file with a reference containing only `{"storage":"publisher-keychain","mcp_url":"https://pilot.example.test/mcp"}` using the approved origin. The administrator must authorize renewal separately as described in [Setup](SETUP.md#managed-renewal-and-recovery).

Every scheduled publish checks for rotation during the final seven days of validity. A staged Keychain item lets the next run recover after an interrupted rotation. The vault reader never initiates rotation. An unavailable publisher item stops the sync. Interactive agent credentials stay separate. The 90-day authorization deadline still applies.

### Code pointers in reviewed summaries

The local publisher extracts up to eight distinct repository-relative filenames from the approved summary. Include standalone paths and exact code symbols after checking their definitions at a known revision. The approval fingerprint covers the paths. Private source text cannot add path metadata, and readback checks the title, text and path set. Summaries with newly extracted paths require fresh approval.

Obsidian compares full filenames across sentence punctuation. A shared directory alone cannot link unrelated notes. Existing project boundaries and visibility rules still apply.
