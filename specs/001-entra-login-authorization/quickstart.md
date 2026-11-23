# Quickstart: Entra Login and Group Administration

**Updated**: 2026-10-30. Future implementation/acceptance guide for [plan.md](plan.md).
The amendment is **not implemented yet**. Commands below describe the target operator contract; this planning run performs no deployment, login, package installation or environment mutation.

## 1. Prerequisites and authority boundaries

- Use the existing protected API, included SPA clients and SQL target defined by the active untracked environment file. Do not create a replacement environment/database/registration to avoid migration.
- Use an application-specific security group in the configured tenant. All direct members must be workforce users; reject nested groups, guests, service principals/devices and mixed prohibited membership. Disabled direct users receive no authority; at least one enabled direct member is required.
- Have two eligible members available for acceptance. Each signs in and connects to SQL **as self**, not using another member's token or a shared credential.
- A deployment operator needs scoped Azure control-plane rights; a directory operator needs approved app/group/consent rights; bootstrap needs the SQL data-plane and network path. Product Admin alone supplies none of those operator permissions.
- Selected product verification runtime(s) need separately admin-consented Graph application `GroupMember.Read.All`, `User.Read.All` and `Application.Read.All`. The last proves exact direct individual Admin binding through the resource service principal; replication delays are not instantaneous removal guarantees. Do not grant reads to ordinary users/Organization Admins/source identities or reuse M365 source tokens. No live consent is authorized by implementation approval.
- Ensure a durable protected transition-state location and exclusive fencing across operators. Stop before changing administration if it cannot be locked/journaled.

## 2. Select the desired mode in the active environment

Use the existing environment-file selection mechanism. The following is a **blank variable inventory**, not an executable replacement profile:

```dotenv
APP_AUTH_MODE=
AZURE_TENANT_ID=
AZURE_SUBSCRIPTION_ID=
ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID=
ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID=
ENTRA_API_APP_CLIENT_ID=
ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID=
ENTRA_STACK_A_CLIENT_ID=
ENTRA_STACK_B_CLIENT_ID=
ENTRA_ADMIN_APP_ROLE_ID=
SQL_RG=
SQL_SERVER_NAME=
SQL_DATABASE_NAME=
SQL_AAD_ADMIN_OBJECT_ID=
SQL_AAD_ADMIN_LOGIN=
ENTRA_BOOTSTRAP_ORGANIZATION_NAME=
ENTRA_BOOTSTRAP_DEPARTMENT_NAME=
ENTRA_ADMIN_ENVIRONMENT_KEY=
ENTRA_ADMIN_SQL_TARGET_KEY=
```

Keep existing scoped app-role, redirect, reuse, stack-target and workload settings. The future implementation must document these inputs in blank environment templates; this plan does not edit any environment file.

- Nonblank `ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID`: select that group; it takes precedence over any retained legacy individual setting. Invalid populated input fails closed.
- Blank group: retain legacy individual mode using `ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID` (an enabled individual, never a group).
- SQL administrator inputs must converge to the selected group; do not allow an old individual SQL input to override it.
- Concrete IDs, names, targets, endpoints and secrets remain only in the active untracked environment definition. Do not paste them into tracked guides/logs.

## 3. Preflight without mutation

After selecting the correct CLI tenant and subscription explicitly, use the normal deployment plan:

```bash
./infra/scripts/deploy.sh "$ACTIVE_ENV_FILE" "$TF_ENVIRONMENT" plan "$DEPLOY_TARGET"
```

`ACTIVE_ENV_FILE`, `TF_ENVIRONMENT` and `DEPLOY_TARGET` denote the existing operator-selected inputs. No command silently switches context. Both tenant and subscription must match before Azure discovery.

The report must show:

1. Selected group/individual mode and explicit existing SQL/application targets.
2. Security group validity, complete direct-member/type/user-eligibility evidence and at least one eligible member. Include the Graph v1.0 service-principal-omission veto, all pages and null-property handling.
3. Group app-role binding, API object-ID group emission (`ApplicationGroup`), assignment-required sign-in gates, licensing and runtime read consent. Create and reuse paths are both checked.
4. Operator control-plane/directory rights, human SQL network/credential path, and included runtime coverage.
5. Prior committed authority/SQL administrator and deployment-owned grant inventory; independently managed permissions are preserved. Ambiguous historic SQL grants require explicit reviewed classification in the tool, never manual data edits.
6. Expected non-destructive in-place transition, durable journal/lock and all required verification stages.

`manage-entra-role.sh` must explicitly select `accountEnabled`/`userType`. A default `az ad user show` response is insufficient and must not become an unexplained “disabled user” result.

## 4. Fresh deployment and database bootstrap

Run the same normal apply entry point:

```bash
./infra/scripts/deploy.sh "$ACTIVE_ENV_FILE" "$TF_ENVIRONMENT" apply "$DEPLOY_TARGET"
```

The wrapper prepares compatible schema/runtimes and group evidence, selects the group as SQL Entra administrator, and pauses/resumes for member proof when interactive verification is required. A pause is incomplete, not successful readiness.

Each verification member signs in with their own organizational account on the authorized operator host. The bootstrap path explicitly selects the CLI interactive credential and validates tenant/member identity; it must not silently pick a workload credential from `DefaultAzureCredential`.

```bash
./infra/scripts/seed-entra-admin.sh "$ACTIVE_ENV_FILE" check
./infra/scripts/seed-entra-admin.sh "$ACTIVE_ENV_FILE" verify-member --transition-id "$TRANSITION_ID"
```

`TRANSITION_ID` is the non-secret handle returned by normal deployment. Verify fresh SQL connections, selected administrator, required existing-DB schema/seed convergence and candidate application evaluation on each included stack. On an approved fresh test target, verify any documented database-creation step through `master`; do not create/drop a database merely to probe a populated installation.

Use schema-qualified objects and explicit `AUTHORIZATION dbo`. Azure SQL group login does not imply an individual SQL user/default-schema principal. No member needs an individually pre-provisioned SQL role or personal application Admin grant.

Normal deployment promotes the shared authority generation only after current replacement proof, then retires obsolete grants and verifies final state. In legacy blank-group mode, retain the existing enabled-individual SQL designation/direct Admin seed procedure.

## 5. Automatic member application access

1. Sign in as eligible member A to each stack. Verify profile, initial organization/department membership and explicit default appear automatically and all Admin capabilities work globally.
2. Repeat as member B with no prior application identity/membership/role records. No denied pending-profile/manual onboarding, personal app-role grant or deployment is required.
3. Add a third previously unknown eligible direct user through authorized directory administration. On their first effective sign-in, verify the same automatic access with **no deployment**.
4. Repeat access concurrently in both stacks; verify one identity, no duplicate memberships/defaults and no personal authoritative global-role record. Preserve existing valid defaults.
5. Explicitly disable an application identity; membership must not reactivate it. Directory disablement also denies. Record safe denied outcomes.

Admin's personal context is a starting workspace, not a scope restriction. Check system/configuration, extraction/prompt settings, user/access management, organizations/departments, jobs, uploads, analytics and operational APIs/UI across organizations.

## 6. Migrate a populated individually administered installation

Change the selected group input in the active environment file and run the same normal `plan` and `apply`. Retain existing targets, resource identities, reuse controls, workload identities and data.

Expected order:

1. Preflight group/permissions, inventory prior authority/grants, acquire durable transition lease and capture before-image.
2. Prepare additive schema, compatible runtimes and pending candidate evidence while preserving last committed application authority.
3. Switch SQL's single Entra administrator slot in place. Reused SQL requires explicit child-administrator reconciliation; reading a Terraform data source does not change it.
4. Verify at least one eligible replacement member's fresh SQL bootstrap and candidate-resolver receipts on all included stacks. Acceptance uses two distinct members.
5. Commit group-only application authority, then remove former personal/global Admin assignments, obsolete group mappings and deployment-owned DB-bootstrap grants.
6. Verify all planes and report complete only after cleanup. Preserve independently managed DB permissions, unrelated scoped grants, data and audit history.

The original individual outside the group loses global application authority, including with old tokens/direct Admin claims/seed rows. Inside the group, that person retains it **only** by current eligible membership. There is no parallel break-glass exception.

SQL has one administrator slot, so a failed post-switch verification can leave the new SQL designation with the previous committed application authority. The deployment must report that actual partial state and recovery action; it must not retire the old application path before replacement proof or invent simultaneous SQL administrators.

## 7. Interruptions, rerun, group replacement and rollback

- **Rerun**: same environment selection, normal `apply`. Reacquire/fence the lease, reconcile actual external state, refresh expired member receipts and resume incomplete stages. Never restore retired individual authority just because cleanup was interrupted.
- **Concurrent run**: one transition owns the target; the other gets a safe lease/version conflict or observes the converged result. Repetition must not duplicate grants/context.
- **Replace group**: explicitly change the group ID and use the same validated transition. Rename alone changes no authority. A deleted/recreated same-name group has no implicit access.
- **Explicit rollback**: deliberately restore the prior group selection, or clear the group and select the validated legacy individual, then normal `plan`/`apply`. Group candidates require fresh eligible direct-member proof. Individual candidates require the exact enabled workforce individual, current directory eligibility, direct Admin app-role binding/claim, candidate-bound active bootstrap assignment and enabled application identity; membership in the prior group is not required. Restore only required deployment-owned prerequisites through audited tooling, then verify fresh SQL and candidate application access on every included stack as that actor before CAS. Restored grants cannot authorize production while group mode remains committed. On interruption, resume under a new fence with refreshed mode-specific proof; retain the prior committed application authority until verified promotion and preserve the promoted candidate's required grants during cleanup. Preserve additive schemas/data and unrelated rights. No error triggers automatic rollback/fallback.
- **Invalid group or unavailable Graph**: stop/deny with a safe action; do not switch to the retained individual setting or accept stale personal grants.
- **Wrong context**: explicitly select the intended tenant/subscription outside the workflow, then rerun; never discover/mutate another environment to recover.

## 8. Revocation and SQL limitations

Remove a member or disable the directory/application identity. Exercise both stacks with an already active session and stale `admin` token claim. Within 15 minutes after the authoritative change is effective, new privileged application operations must deny; directory proof is ≤5 minutes old and never slides. Independent valid scoped roles continue only in their original scopes.

Verify the replaced SQL administrator designation with fresh SQL tokens/connections. **Do not claim** the change kills existing SQL sessions or bounds cached SQL tokens to 15 minutes. Independently managed DB permissions can remain by policy and must be distinguished from obsolete deployment-owned bootstrap grants.

Group-derived product/SQL authority grants no Azure subscription role, directory management role or M365 source access. Every SharePoint/OneDrive journey retains its own delegated user connection/consent and existing source-lapse behavior.

## 9. Retained scoped onboarding and Stack B navigation

- Ordinary users without group entitlement first complete validated tenant sign-in and receive a denied pending profile. Admin/Organization Admin selects a known profile, confirms scoped organization/departments/default/role, then commits the aggregate atomically.
- Organization Admin cannot grant global Admin, change the selected group, globally reactivate identities or administer another organization. Default selection grants no new permission.
- Verify loading/empty/conflict/success/failure notifications and no password controls in Entra mode; simple local mode retains only its existing user-management workflow.
- On every Stack B shell route, verify keyboard/assistive collapse/expand, ≤1-second width release and three-panel reflow, stable route/form state, desktop browser-session preference and transient compact overlay. Failed audit persistence must leave state/preference unchanged with a visible error.

## 10. Acceptance and next step

Use [checklists/planning.md](checklists/planning.md) for requirement mapping, negative cases and failure-injection gates. Required: ten convergent attempts with two concurrent, populated reuse migration, two-member self-bootstrap, third-member no-redeploy access, old-admin inside/outside-group tests, group replacement, rollback, scoped-permission/data preservation, complete Admin inventory and both-stack parity.

Documentation validation is not a live platform acceptance result. The amendment's 131 tasks have been generated. Run `/speckit.analyze` next, then `/speckit.implement`, explicitly selecting `001-entra-login-authorization` (`SPECIFY_FEATURE=001-entra-login-authorization`) rather than inferring the feature from the current branch. Do not infer completion from historical checked tasks; live acceptance remains separately operator-gated.
