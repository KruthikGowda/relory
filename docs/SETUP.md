# Setup

## Try the isolated demo

Use Node.js 24+ and npm. Clone this repository, then run:

```sh
npm ci --ignore-scripts
npm run demo
```

This exercises a synthetic service and database. You do not need an agent subscription, Docker, or credentials for the demo.

## Run a persistent local service

Install Docker with Compose. From a fresh checkout:

```sh
npm ci --ignore-scripts
npm run setup:local
docker compose up -d --wait postgres
npm run db:migrate
npm run dev:bootstrap
npm run dev
```

In another terminal, run `curl --fail http://127.0.0.1:3000/health/ready`. Local setup writes an ignored, owner-only `.env`. Bootstrap creates synthetic projects and one-hour scoped credentials in `.local/connections.json`. Keep both files private.

To test MCP, use the project ID from the connection file and the URL `http://127.0.0.1:3000/mcp/projects/PROJECT_UUID`. Configure the corresponding bearer in your client’s credential store. Use `npm run admin` for operator-only organization, project and session administration. The bootstrap credentials are development fixtures.

## Team setup over HTTPS

For teammate onboarding, use a host you control and terminate HTTPS at a reverse proxy. Read [Operations](OPERATIONS.md) before exposing the service. The app API and console can bind to loopback behind the gateway. The organization MCP URL uses `/mcp`.

1. Provision an organization and its members using the operator CLI, or use your existing migrated Relory database. Issue scoped credentials through the control workflow.
2. Run the metadata collector with `npm run admin:collect -- ORGANIZATION_UUID --watch`, using the private migration or operator database connection. Build the console with `npm run admin:build`.
3. Start the console with `npm run admin:dashboard`. To enable named credentials and requests, configure a separate PostgreSQL login with only `context_control`, bind that login to the organization in `app.control_login_bindings`, and put its connection URL in a mode-0600 private file. Set `RELORY_CONTROL_DATABASE_FILE` to that file’s path.
4. Set the console’s `RELORY_ADMIN_PUBLIC_ORIGIN` to your exact HTTPS origin and `RELORY_PUBLIC_MCP_URL` to the same origin plus `/mcp`. Start the gateway with the same MCP URL, the loopback API and dashboard upstreams, and `RELORY_EXPOSE_DASHBOARD=true` if the console should be reachable through that proxy. Route HTTPS to the gateway’s loopback listener on port 3720. With the local example ports, the gateway command is shown below.
5. Sign in with the locally generated operator token from `.local/admin/login-token`. Send teammates your host’s `/setup` URL. The browser page explains the pilot and enrollment process. Requests that prefer plain text receive the same one-line command, which requests access and uses macOS Keychain. Verify the requester’s identity and pairing code in **People & agents**, choose the projects, and approve. A teammate can rerun the command to resume an open request.

For example, after building and provisioning the console, point the proxy at this process. Replace the example URL with your actual host.

```sh
RELORY_PUBLIC_MCP_URL=https://relory.example.test/mcp \
RELORY_UPSTREAM_ORIGIN=http://127.0.0.1:3000 \
RELORY_DASHBOARD_UPSTREAM_ORIGIN=http://127.0.0.1:3001 \
RELORY_EXPOSE_DASHBOARD=true \
node --import tsx apps/gateway/src/main.ts
```

For the console’s database login, use your administrator tooling to create a dedicated login with a securely generated password. Grant only `context_control`, then insert its login name and the selected organization UUID into `app.control_login_bindings` from the migration or owner connection. The console refuses a binding that differs from its metadata snapshot.

The installer detects supported clients available on the teammate’s PATH. It requires macOS and Node.js 22+ and may ask for native hook approval. Standard MCP connections also work with supported clients on other platforms.

## Managed renewal and recovery

On a 30-day managed setup request, review **Allow automatic renewal** before approving. The console selects this option by default. Clear it for one-time access. The operator-only `POST /admin/access-requests` decision accepts an optional top-level `auto_renew: true` only on a 30-day approval. Omitting the field keeps the original expiry. Shorter grants, direct credential issuance and invitations do not opt in. The requester cannot set this option. Apply migration 090 before updating the console and collector.

The managed Mac checks daily and can rotate a live credential in its final seven days. Each replacement retains the same identity and scopes, lasts at most 30 days and ends by the original 90-day approval deadline. The old credential is revoked on rotation. The console shows the authorized deadline from `renew_until` in credential metadata. This records operator permission. It does not confirm a Mac has checked in. The Mac must be online and able to use Keychain before expiry.

For an existing eligible live connection an operator can run `node --env-file=.env --import tsx scripts/approve-native-credential-renewal.ts CREDENTIAL_UUID 90` from the operator host. Verify the person and device first. This enables renewal once and leaves current credentials and project memberships intact. Legacy clients without the managed updater need to connect through `/setup`.

If access already expired, open `/setup` on the teammate’s Mac, request access with the existing username and verify the pairing code with the operator. Select the existing profile under **Access → Credentials** and confirm its projects before approving. Never copy a teammate’s token or re-enable a revoked credential.

## Adding a repository to shared memory

An enrolled developer opens a Git checkout with a credential-free HTTPS or SSH origin. Supported macOS hooks ask whether to add that repository to Relory. Choose **Yes** to let the background worker create or join the shared project immediately. It rechecks the Git origin after the dialog closes. Choose **No** to keep using the inbox without automatic registration or capture for that checkout. The Mac remembers the choice per server, credential and normalized repository. Credential rotation can prompt again. Relory uses the lowercased host and complete namespace, so GitHub and GitLab projects with the same short name stay separate.

The pilot trusts the authenticated developer’s confirmation. It does not independently check GitHub or GitLab permissions. A custom MCP client must obtain consent before calling `ensure_workspace` with a canonical `repository` and `confirmed: true`. The server cannot verify that a custom client actually displayed the prompt. Enable this policy only for people trusted to join shared pilot workspaces. Existing manually named projects are not merged by folder name.

A developer can contribute immediately. The managed hooks capture bounded changes to TypeScript declarations after a baseline exists. They do not backfill earlier work or upload transcripts. The agent can also submit screened project facts explicitly. The private retry queue keeps eligible proposals until receipt and uses stable request keys. The inbox operates independently of retries.

In **Projects**, review new repositories on your own schedule. Day 30 marks a review overdue and keeps the project active. An explicit decline closes the workspace. In **Memory**, expand an eligible record to read its current contents. The operator needs a bound control connection and does not need a Git provider login.

### If a managed agent cannot find a project or send a handoff

A general teammate note can use the default route without a project. Use the exact directory username, a unique request UUID, the general workstream and a screened, user-authored coordination note of up to 32,000 UTF-8 bytes. Multiline text and Markdown are supported. Keep restricted source excerpts, credentials, logs and private data out of messages. The 8,000-byte web composer and 1,000-byte reviewed draft are separate workflows. Keep the same UUID when retrying that note. For a project-linked handoff, first use the UUID from `ensure_workspace` or `list_projects`. Never substitute a repository name or silently drop the project.

Managed clients check for updates daily. After this release reaches a Mac, prompt workers also check for newer versions in the background, with an hour between successful checks. On an older installation, the teammate can start the existing update job immediately in Terminal with `launchctl kickstart "gui/$(id -u)/com.relory.managed-update"`. Reconnect the agent to refresh its cached tools. Open the repository and approve the local dialog if prompted. A new setup request is unnecessary for a working managed connection. A declined workspace stays private.

Tool discovery, inbox reads and general handoffs run in the small managed client. A detached prompt worker downloads the larger, digest-verified workspace scanner from the same origin and caches it privately. Registration and memory proposals require the scanner. If its download fails, a later prompt retries without disabling general handoffs. The gateway can gzip both public runtime scripts. Size and digest checks apply to the decoded bytes.

Operators can distinguish rejected tool arguments (`mcp.invalid.send_to_teammate` or `mcp.invalid.ensure_workspace`) from delivery and registration outcomes. The event log never needs the message, repository path or submitted arguments.

## Sharing across teams

A project-linked delivery to another enrolled teammate can grant 30 days of read access immediately. Named routes use their source project. On a general teammate route, supply the actual sender project ID for a project-linked update, screened individual message or versioned memory reference. A general note, status or coordination request on a default route without a project still works and grants no project access. Use existing team routes for team delivery. An inbox notification never authorizes the recipient’s agent to act.

In **Projects → Handoff access**, an operator can block a temporary grant, change its role, or set a new duration of 1–30 days from the adjustment. Credential scopes still apply. A replay cannot extend the grant. A block survives later deliveries. Existing independent project memberships have their own controls.

For an upgrade, apply migrations through 091 and release the API, gateway, dashboard, collector and client artifacts together. Serve the matching loader and runtime bundle from the same HTTPS origin. Existing managed installations use the daily updater. Restart clients that cache tools. Native marketplace distributions require an updated release.

## Native plugin distribution

The included marketplace URLs are placeholders. For your own authenticated HTTPS host, run `npm run plugin:release -- https://relory.example.test/mcp apps/admin/public/plugins` with your actual endpoint to create the Claude catalog. For Codex or Pi, set the same endpoint in the native package’s `.mcp.json` and `scripts/approved-endpoints.json`, then run `npm run plugin:native:release -- integrations/native .local/native-release`. Publish the generated, allowlisted assets through your deployment. Teammates can also use the managed installer above.

Use a fresh client session after installing or updating a plugin. Preserve each client’s own hook trust and permission settings.
