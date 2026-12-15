# Project rollout rehearsal

Use isolated test data to qualify a release before granting new production project access. The rehearsal exercises the same service and persistence boundaries that clients use.

## Run the rehearsal

```sh
npm ci --ignore-scripts
npm run test:rollout
npm run check
npm run test:postgres
docker build -t relory:rollout-check .
CONTEXT_IMAGE=relory:rollout-check npm run test:production-containers
RELORY_NATIVE_OUTAGE_TEST=1 npm test -- tests/team-native-outage.test.ts
```

The last command requires installed Claude Code and Codex. It uses a local model fixture and an unreachable Relory endpoint.

The integration rehearsal starts with a missing record. Separate named identities request access through managed setup. An operator explicitly approves the allowed projects, and the clients claim their own credentials. The service accepts compiled field evidence from a synthetic repository once. A separate publisher attaches verified issue and deployment evidence from simulated providers to the same commit. After both records are reviewed and the contributors are disconnected, a teammate retrieves both from Relory. An unrelated project cannot access them. An authenticated inventory and exact read populate a temporary vault. Revocation removes the managed copy and leaves the personal note. Queries create no handoffs.

## Qualify a production rollout

1. Record the candidate commit, build, applied migrations, client versions, tested source bindings and responsible operator. Restore an isolated backup with the deletion ledger and verify authorization after restore.
2. Rehearse with existing participants using their own credentials. Verify each starting project, role ceiling, provider authorization and temporary grant. Check that a role change, expiry and revocation close subsequent access. Keep records of outcomes and receipt identifiers in the authorized operator system.
3. Confirm one real routine publication, one peer retrieval while the contributor is offline, and one authorized issue-to-release lookup. Check unknown or partial source evidence stays labeled. Confirm an unavailable contributor never blocks a query and a denied reply leaves the inbox independent.
4. Observe the candidate with existing participants over the planned pilot window. Compare latency, save receipts, outbox age, source freshness, current client versions and retrieval task outcomes. Escalate unauthorized results, duplicate receipts, missing evidence and stale permission checks. Use counts and operational reason codes in diagnostics.
5. Preview the exact access for the intended roster. Grant access only after the project owner approves the verified report. Start with a small group and confirm publication and peer retrieval on each supported client.

If a release fails, pause enrollment and the affected capture path, restore the last known-good client or service configuration, and preserve pending receipts and active revocations.
