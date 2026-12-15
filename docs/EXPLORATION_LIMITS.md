# Project exploration limits

An operator can set a dependency depth from zero to three for each project membership role. Relory applies these ceilings to explicit authorized-project exploration and reads. The active project's membership role determines the ceiling. Each project on a traversed consumer-to-provider path must have live membership for the same person. Record visibility, source authorization and the existing exploration scope still apply. Directly shared contracts and decisions continue to follow the provider's existing policies.

A project without configured ceilings uses the existing membership-based exploration behavior. Set a role's ceiling to zero to keep explicit exploration in the active project.

## Set the ceilings

Open Projects → Manage exploration limits in the authenticated operator dashboard. Select the starting project and save the three role ceilings. The dashboard requires its separately bound operator control connection.

The operator CLI is also available through the existing operator database connection.

```sh
npm run admin -- project.exploration_hops.set --project PROJECT_UUID --reader 1 --contributor 2 --maintainer 3
```

## Temporarily extend one path

An operator can add one hop for one member, starting project and destination for up to 30 minutes. Before issuing the exception, confirm both project memberships and the reason for the access. The exception uses the member's current starting-project role at read time. It leaves all existing record and source permissions in effect. A ceiling of zero cannot be extended.

```sh
npm run admin -- project.exploration_exception.set --project PROJECT_UUID --target-project TARGET_UUID --subject SUBJECT_UUID --minutes 30
npm run admin -- project.exploration_exception.revoke --project PROJECT_UUID --target-project TARGET_UUID --subject SUBJECT_UUID
```

In the dashboard, select a current member and destination, confirm the access need, and choose a duration of up to 30 minutes. The exception is bound to the member’s current starting-project role. A changed role, removed membership, expiry or revocation prevents the exception from applying. The live read policy remains the source of truth for effective access.

The dependency preview shows the topology and provider sharing flags. Dashboard writes and revocations are audited with the bound operator database role. Migration 084 adds the operator control functions and readiness check.

The dashboard shows up to 100 members, 100 destinations per member and 200 exceptions. Inspect the operator list for additional entries. Use `--subject SUBJECT_UUID` to narrow the list.

```sh
npm run admin -- project.exploration.list --project PROJECT_UUID
```
