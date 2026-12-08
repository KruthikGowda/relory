# Contributing to Relory

Start from the default branch and keep a pull request focused on one change. An issue is useful for discussing API or authorization behavior before implementation.

1. Use Node.js 24+ and install the locked dependencies with `npm ci --ignore-scripts`.
2. Read [AGENTS.md](AGENTS.md) and [security boundaries](docs/ARCHITECTURE.md).
3. Run `npm run check`. It scans for secrets, verifies the generated hooks, runs formatting, lint and type checks, exercises database fixtures, and builds the applications.
4. Update the docs for user-visible changes. Run `npm run hook:build` when editing bundled hook source and include the generated files.
5. Describe what changed and how you verified it in the pull request. For access or storage changes, cover isolation, revocation, retries, and invalid input.

Use synthetic organizations, repos, and credentials in fixtures, issues, and review comments. Report suspected vulnerabilities privately through [the security policy](SECURITY.md).

Code and documentation contributions are accepted under the repository’s [MIT License](LICENSE).
