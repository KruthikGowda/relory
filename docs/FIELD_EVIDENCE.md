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
