# Changelog

## Unreleased

- Added opt-in background field capture bound to the authenticated task project.
- Added Jira and GitLab release evidence readers with project-bound proposal publication.
- Added dashboard controls for exploration ceilings and temporary grants.
- Added an isolated rollout rehearsal covering onboarding, offline retrieval and Obsidian revocation.
- Preserved exact evidence validity timestamps when a review creates a new version.
- Kept inventory reads and continuations stable for valid snapshot fingerprints.
- Verified offline-contributor reads through the shared service and added exact identifier ranking.
- Added a project dependency preview, optional exploration ceilings and expiring operator exceptions.
- Added authenticated project-local memory inventory for Obsidian, with bounded revalidation of known notes.
- Added an opt-in TypeScript field evidence producer and an offline resolver for independently verified Jira, GitLab and deployment evidence.
- Made native task-cache reclamation preserve held and pending captures.

## 0.1.1

Public source and documentation release. Automated CI workflows are deferred while the project is being reviewed. Contributor checks remain available locally through `npm run check`.

## 0.1.0

First public source release.

- Authenticated MCP and REST access to project context.
- PostgreSQL access isolation, reviewed publication, and source provenance checks.
- Named teammate onboarding, handoff inboxes, reviewed text drafts, and linked replies.
- Native Claude Code and Codex packages and a managed macOS setup for supported clients.
- Local synthetic demo, contributor checks, and self-hosting documentation.
