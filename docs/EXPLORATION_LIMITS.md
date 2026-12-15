# Project exploration limits

An operator can set a dependency depth from zero to three for each project membership role. Relory applies these ceilings to explicit authorized-project exploration and reads. The active project's membership role determines the ceiling. Each project on a traversed consumer-to-provider path must have live membership for the same person. Record visibility, source authorization and the existing exploration scope still apply. Directly shared contracts and decisions continue to follow the provider's existing policies.

A project without configured ceilings uses the existing membership-based exploration behavior. Set a role's ceiling to zero to keep explicit exploration in the active project.

## Set the ceilings

Use the existing operator database connection and CLI.

```sh
npm run admin -- project.exploration_hops.set --project PROJECT_UUID --reader 1 --contributor 2 --maintainer 3
```

## Temporarily extend one path

An operator can add one hop for one member, starting project and destination for up to 30 minutes. Before issuing the exception, confirm both project memberships and the reason for the access. The exception uses the member's current starting-project role at read time. It leaves all existing record and source permissions in effect. A ceiling of zero cannot be extended.

```sh
npm run admin -- project.exploration_exception.set --project PROJECT_UUID --target-project TARGET_UUID --subject SUBJECT_UUID --minutes 30
npm run admin -- project.exploration_exception.revoke --project PROJECT_UUID --target-project TARGET_UUID --subject SUBJECT_UUID
```

The dashboard dependency preview shows the topology and provider sharing flags. Manage exploration ceilings and exceptions with the operator CLI. The live read policy remains the source of truth for a member's effective access.
