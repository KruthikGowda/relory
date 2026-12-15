# Project memory retention

An organization can keep decisions, conventions, API and component contracts, database changes and observations until replacement or removal. This policy applies to proposed and accepted memories, including future projects. It is off by default. Applying migration 095 alone leaves every organization's settings unchanged.

## What changes

Enabling retention extends the storage lifetime of eligible current records. Future writes and edits use the same rule, even when a client sets a short `expires_in_seconds`. The original deadline follows the latest edit for rollback. Approving the same content preserves that deadline. The timestamp `9999-12-31T00:00:00.000Z` represents retained project memory in existing ISO date fields.

The backfill skips expired records, records with an elapsed validity window, entries in the deletion ledger, revoked or superseded records, and handoffs. Replacement or revocation returns the prior record to its ordinary purge schedule. Direct messages, project handoffs, temporary permissions, credentials, cursors and work leases keep their own deadlines.

Retention does not grant access, approve a proposal or establish that a claim is still correct. Project membership, source visibility and restricted-record checks continue to apply. The evidence dates `valid_from` and `valid_until` remain intact. Current search, knowledge briefs and the Obsidian inventory continue to honor them. The Obsidian sync rechecks existing versions in batches. Personal vault edits remain independent.

## Enable and verify

Use an authorized database owner connection and take a verified backup first. Bind the intended organization UUID to `$1` in the parameterized statements below. The switch temporarily serializes record writes while it updates eligibility. Schedule large changes for a quiet period and avoid holding a transaction open after the switch.

```sql
SELECT app.set_project_memory_retention($1::uuid, true) AS changed_records;

SELECT EXISTS (
  SELECT 1 FROM app.project_memory_retention WHERE organization_id=$1::uuid
) AS enabled;

SELECT kind, count(*) AS retained
FROM app.records
WHERE organization_id=$1::uuid AND ordinary_expires_at IS NOT NULL
GROUP BY kind ORDER BY kind;
```

The operation is transactional and repeated calls with the same setting return zero. A newly enabled organization with no eligible records also returns zero. Check the enabled flag separately. The switch resets feed cursors for affected projects and their consumers so clients revalidate results. It does not create new content versions.

## Roll back

Check how many records would immediately reach their previous expiry before disabling retention. Expired records will disappear from current reads and may be scrubbed by the ordinary retention worker. Re-enabling the policy cannot recover removed or already expired records.

```sql
SELECT count(*) AS already_due
FROM app.records
WHERE organization_id=$1::uuid AND ordinary_expires_at<=clock_timestamp();

SELECT app.set_project_memory_retention($1::uuid, false) AS changed_records;
```

Verify the flag is off and the retained count is zero. Disabling restores the actual saved deadlines without granting a new lifetime. The policy remains in the database across application releases. Rolling back the application alone leaves retention enabled.
