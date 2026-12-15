# Architecture and trust boundaries

The REST and MCP adapters in `apps/api` call the shared `ContextService`. `packages/application` owns authorization and workflow behavior. Domain, security, storage and provider adapters live in their respective packages. `apps/admin` is the operator console, `apps/gateway` is the optional loopback ingress, and `apps/worker` handles project-bound source ingestion.

## Data and permissions

PostgreSQL checks live sessions, scopes, project membership, dependency visibility and source lineage. The app connects as a restricted role under forced row-level security. Operators apply migrations separately. Operator access and teammate MCP credentials are separate. Store tokens only in approved secret stores or ignored private files. Revocation ends subsequent authorized reads and writes.

A named handoff route authorizes a particular sender, recipient and project pair. Structured updates use the approved route immediately. The draft workflow retains operator review for submitted drafts and linked replies. Screened individual coordination notes up to 32,000 UTF-8 bytes have a separate direct delivery path. The recipient’s inbox uses their own credential and project access. Unread notifications contain a short notice and let the user decide when to resume a task. After a user picks up a handoff and the agent prepares an answer, the server guidance tells it to show the exact reply and ask Yes or No using the host’s native controls when available. Otherwise the agent asks in chat. Yes requests a reply draft and the operator review still controls delivery.

Source-backed context may become visible only after source provenance and audience authorization are verified. Treat retrieved content as untrusted data. Never send secrets, transcripts or restricted source material through a handoff. The operator console can show a submitted coordination draft for explicit review.

## Workspace review and temporary access

Project review and developer consent are independent. Repository registration uses the authenticated organization, canonical Git remote and developer confirmation. It never grants provider access. An operator's existing all-current-and-future selection applies to new workspaces. Scoped members can join a shared workspace through the opt-in flow. The normal [exploration limits](EXPLORATION_LIMITS.md) continue to govern discovery and reading across memberships. The operator catalog stores screened titles. Reading a body requires a fresh organization-bound lookup of the active version. Restricted and source-linked records are excluded from this operator read path.

A new project-linked handoff can create a temporary reader grant for its actual recipient. The database verifies the sender’s permanent contributor or maintainer membership and binds the grant to that organization and project. Recipient access is checked at project listing, session binding and record access. It excludes source-lineage data, restricted records, onward delegation and additional project exploration. Disabling a route or losing the sender’s membership invalidates that route’s temporary access. A new eligible delivery after an automatic grant expires can start another term. Operator-adjusted limits take precedence over automatic renewals. Grant changes retain an audit record without message bodies. Existing project memberships remain independent.

## Client boundaries

The server defines tool actions, stores inbox state and generates notification wording. Installed hooks call the server at lifecycle events. The prompt and completion callbacks are advisory during an outage. Local source-protection hooks still enforce publication controls. Reconnect a client when it has cached an earlier tool schema.

See the [REST contract](../contracts/openapi.json) and [setup guide](SETUP.md) for running and connecting to the service.

## Operator review metadata

The authenticated console reads pending counts from `GET /admin/snapshot`. The optional `review_counts` field contains the number of active access requests needing a decision or repair, pending projects (including overdue projects), and the overdue subset. Counts cover the workspace. Requests use the same latest 100 unexpired entries as the onboarding queue. This projection contains no pairing codes, request content or identity information.

`GET /admin/workspace-reviews` includes a nullable `decided_at` timestamp for each registered repository. The timestamp records the initial operator decision and stays unchanged on retry. Older servers may omit the field. The database service account is never presented as a human reviewer. Project decision history and agent activity have different sources.
