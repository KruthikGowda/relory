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
5. Sign in with the locally generated operator token from `.local/admin/login-token`. Send teammates your host’s `/setup` URL. The one-line command requests access and uses macOS Keychain. Verify the requester’s identity and pairing code in **People & agents**, choose the projects, and approve. A teammate can rerun the command to resume an open request.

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

## Native plugin distribution

The included marketplace URLs are placeholders. For your own authenticated HTTPS host, run `npm run plugin:release -- https://relory.example.test/mcp apps/admin/public/plugins` with your actual endpoint to create the Claude catalog. For Codex or Pi, set the same endpoint in the native package’s `.mcp.json` and `scripts/approved-endpoints.json`, then run `npm run plugin:native:release -- integrations/native .local/native-release`. Publish the generated, allowlisted assets through your deployment. Teammates can also use the managed installer above.

Use a fresh client session after installing or updating a plugin. Preserve each client’s own hook trust and permission settings.
