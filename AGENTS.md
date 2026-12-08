# Engineering rules

Read README.md and docs/ARCHITECTURE.md before changing authentication, routes, policy, or storage.
All transport handlers call the shared ContextService; they must not implement independent access rules.
Never log request bodies, authorization headers, query text, candidate content, or database errors.
No unauthenticated data routes, development auth bypass, plaintext stored tokens, or agent-controlled ACLs.
Source-derived publication needs verified provenance before its audience or authority can expand.
Run npm run check for behavior changes. Security changes require isolation and adversarial integration tests.
No deployment, remote publishing, or credential changes unless requested. Keep secrets in ignored local files.
