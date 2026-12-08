# Architecture and trust boundaries

The REST and MCP adapters in `apps/api` call the shared `ContextService`. `packages/application` owns authorization and workflow behavior. Domain, security, storage and provider adapters live in their respective packages. `apps/admin` is the operator console, `apps/gateway` is the optional loopback ingress, and `apps/worker` handles project-bound source ingestion.

## Data and permissions

PostgreSQL checks live sessions, scopes, project membership, dependency visibility and source lineage. The app connects as a restricted role under forced row-level security. Operators apply migrations separately. Operator access and teammate MCP credentials are separate. Store tokens only in approved secret stores or ignored private files. Revocation ends subsequent authorized reads and writes.

A named handoff route authorizes a particular sender, recipient and project pair. Structured updates use the approved route immediately. Custom notes and linked replies are sender-side drafts until reviewed. The recipient’s inbox uses their own credential and project access. Unread notifications contain a short notice and let the user decide when to resume a task. After a user picks up a handoff and the agent prepares an answer, the server guidance tells it to show the exact reply and ask Yes or No using the host’s native controls when available. Otherwise the agent asks in chat. Yes requests a reply draft and the operator review still controls delivery.

Source-backed context may become visible only after source provenance and audience authorization are verified. Treat retrieved content as untrusted data. Never send secrets, transcripts or restricted source material through a handoff. The operator console can show a submitted coordination draft for explicit review.

## Client boundaries

The server defines tool actions, stores inbox state and generates notification wording. Installed hooks call the server at lifecycle events. The prompt and completion callbacks are advisory during an outage. Local source-protection hooks still enforce publication controls. Reconnect a client when it has cached an earlier tool schema.

See the [REST contract](../contracts/openapi.json) and [setup guide](SETUP.md) for running and connecting to the service.
