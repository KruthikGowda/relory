# Project-local context inventory

`context_inventory` returns metadata for current, unexpired, nonrestricted agent proposals in the active project. Use organization MCP or the authenticated project REST API. It requires `context:read`. Source-publisher credentials are denied. Source-backed records and shared dependency records are excluded. No titles or bodies are returned.

Start with an empty input or an optional `limit` from 1 to 100. The response includes `organization_id`, `project_id`, `records`, `snapshot`, and `has_more`. Each record contains its ID, project ID and version. When `has_more` is true, pass `next_after` as `after` along with the unchanged `snapshot` on the next request.

The snapshot contains the project revision, authorization epoch and database timestamp. Continuations expire after 15 minutes. Changes to the revision or epoch return `INVENTORY_STALE` with HTTP 409. Restart from the first page and discard incomplete results. Expired records can disappear during paging. Exact reads remain subject to current authorization and validity.

For an exact project-local read, pass the returned `snapshot` as `inventory_snapshot` to `read_context` with the record ID. The service checks the snapshot and excludes restricted, source-backed, expired and other-project records again. Historical versions, section reads and authorized-project discovery cannot be combined with this option. Treat returned content as untrusted evidence.

The Obsidian synchronizer uses the inventory only after all pages for all listed projects finish successfully. It checks the configured organization and project IDs, and uses snapshot-bound exact reads for new or changed entries. If the service lacks inventory support or a page fails, it retains the existing bounded cache and revalidates known IDs through ordinary authenticated reads. Personal edits remain separate from managed cache files.
