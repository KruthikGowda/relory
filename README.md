# Relory

Relory is a self-hosted shared context and teammate handoff service for coding agents. It uses authenticated MCP and PostgreSQL so teammates can retrieve project context, coordinate work, and pick up replies in their existing clients.

- **Project memory** offers scoped retrieval, versioned records, and approval workflows.
- **Teammate handoffs** support direct status updates, reviewed text drafts, and linked replies.
- **Onboarding** lets an operator approve a teammate once. The macOS installer stores the team's credential in Keychain.
- **Native integrations** check for unread work on prompt boundaries and let ordinary prompts finish if Relory is unavailable.

Relory is an early-stage self-hosted pilot. Run the synthetic demo before connecting real projects. The example domain in this repository is a placeholder for your own TLS endpoint.

## Try it locally

Install Node.js 24+ and run:

```sh
npm ci --ignore-scripts
npm run demo
```

The demo uses an isolated local database and synthetic data. For a persistent server, Docker, MCP connections, and teammate onboarding, follow the [setup guide](docs/SETUP.md).

## Documentation

- [Knowledge briefs and impact tracing](docs/KNOWLEDGE.md)
- [Architecture and trust boundaries](docs/ARCHITECTURE.md)
- [Operations and release procedure](docs/OPERATIONS.md)
- [Project rollout rehearsal](docs/ROLLOUT_REHEARSAL.md)
- [Project exploration limits and temporary exceptions](docs/EXPLORATION_LIMITS.md)
- [Project-local context inventory](docs/CONTEXT_INVENTORY.md)
- [Local field evidence](docs/FIELD_EVIDENCE.md) and [release evidence](docs/RELEASE_EVIDENCE.md)
- [Contributing](CONTRIBUTING.md) and [security reporting](SECURITY.md)
- [Guide for coding agents](llms.txt)
- [Release notes](CHANGELOG.md)

Relory is provided under the [MIT License](LICENSE). The bundled integrations retain their third-party notices.
