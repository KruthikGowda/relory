# Local field evidence

The opt-in producer analyzes a Git commit using the local TypeScript checker. It builds a screened, project-only observation with field and hook references, coverage gaps and the commit identifier. It excludes working-tree changes and source bodies. Analysis can take up to 90 seconds, so it runs independently of native prompt and Stop hooks.

## Preview

Create a JSON configuration in an owner-only directory with mode 0600. The root identifies the local repository and the selectors identify declarations in that commit.

```json
{
  "root": "/path/to/repository",
  "revision": "HEAD",
  "field": { "file": "src/model.ts", "owner": "Item", "name": "key" },
  "hook": { "file": "src/query.ts", "name": "useQuery" },
  "prefixes": ["src"]
}
```

Run the producer with the configuration file and target project UUID.

```sh
node --import tsx scripts/publish-field-evidence.ts /private/path/config.json PROJECT_UUID
```

The preview contains the proposed record and may include repository paths and symbol names. Review it locally. Prefixes are optional. Exact bare-module mappings can be provided through the optional `modulePaths` object. They must point to tracked TypeScript files inside the selected scope.

## Publish

After reviewing the preview, provide an existing private Relory credential file and the explicit publish flag.

```sh
node --import tsx scripts/publish-field-evidence.ts /private/path/config.json PROJECT_UUID /private/path/credential.json --publish
```

The command reanalyzes the selected revision and uses the credential's MCP endpoint with redirects disabled. Use a commit SHA instead of a moving branch or HEAD when the preview must match the published snapshot. The existing service checks project membership and publication scope. The proposal is an observation with reuse disabled. It remains proposed within the selected project and requires normal review for acceptance. Repeat publication of identical evidence in the same project uses the same idempotency key.

The local repository and project association are selected by the operator and are unverified. Checker-resolved references cover only tracked TypeScript at the selected commit. Dynamic access, aliases, generated code, external types and runtime behavior can escape analysis. The output caps witnesses and gaps and reports omitted counts. The producer does not establish source access for other projects or authorize wider sharing. A failed or unconfirmed publication returns a generic error; retrying the identical snapshot is safe.

## Automatic local analysis

Native Claude, Codex and Pi can schedule the same analysis after an ordinary task finishes. This is disabled until the operator creates `~/.relory/field-evidence.json` in an owner-only directory with mode 0600. The file must be outside the repository. Use the exact authenticated MCP URL and the project UUID associated with the native task.

```json
{
  "enabled": true,
  "root": "/absolute/path/to/repository",
  "project": "PROJECT_UUID",
  "endpoint": "https://relory.example.test/mcp",
  "field": { "file": "src/model.ts", "owner": "Item", "name": "key" },
  "hook": { "file": "src/query.ts", "name": "useQuery" },
  "prefixes": ["src"]
}
```

The native task must resolve to the configured project. The worker checks the workspace, destination, configuration, current commit and local provenance hold before publication. Analysis uses committed TypeScript and excludes working-tree changes. A confirmed receipt suppresses repeat analysis of the same commit and configuration. Failed work can be retried on a later Stop. A background supervisor limits the worker to 110 seconds. The native hook does not wait for the checker or request a model turn.

The observation remains proposed and project-only. The configured repository association is an operator assertion, and the server applies its normal project permissions and review. Remove the private configuration or set `enabled` to false to stop future scheduling. Local state in `~/.relory/field-evidence-state` contains receipt identifiers and digests. A failed worker leaves no successful receipt. A stale lock from a terminated worker can be reclaimed after two minutes when its owner process is gone.
