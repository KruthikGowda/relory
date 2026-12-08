# Operations

## Build and deploy

Run `npm ci --ignore-scripts` and `npm run check`. Build the API and migrator with `npm run build` and `npm run build:migrator`. Build the console with `npm run admin:build`.

Apply database migrations with a dedicated operator identity before updating the API and console. Keep the API runtime credential separate from both the migration role and the console control role. Require verified TLS for production database connections and use private secret files. The Compose setup in the [setup guide](SETUP.md) is a local development profile.

The optional gateway listens on loopback. Expose only the intended authenticated MCP and operator routes through HTTPS. Protect the operator console and use existing documented exact-origin controls. Check `/health/ready` and verify authenticated MCP discovery after rollout.

## Backups and recovery

Use `npm run backup:local` and `npm run backup:verify -- MANIFEST_PATH` for the local Compose pilot. The manifest binds a database dump, deletion-ledger snapshot, and verification material. Store backup and signing material separately with appropriate access controls. For a real deployment use your database backup tooling and a tested restore process that replays the latest deletion ledger.

## Release changes

Server-side tool actions and notification wording can change without modifying installed hooks. Clients may need to reconnect to refresh cached tool definitions. Rebuild and version native packages when their runtime or hook behavior changes. Keep published artifacts and approved HTTPS endpoints pinned.
