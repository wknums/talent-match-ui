# Entra Authorization Operations

This runbook describes the implemented two-stack workflow, locally verified with
isolated fixtures. It does **not** certify live consent, Azure deployment, SQL
Server-engine behavior, interactive member acceptance or whole-client compilation.
T128 full validation is next; T129 live execution requires separate explicit
approval. See the [evidence checkpoint](../specs/001-entra-login-authorization/checklists/implementation-validation.md).

## Safety and configuration selection

The active **untracked** environment file is authoritative for tenant,
subscription, included stacks and the exact existing SQL/application targets.
The four committed `.env*.example` files are blank inventories, not runnable
profiles. Populate only an untracked copy; never publish its contents.

Every operator workflow checks both CLI tenant and subscription before discovery
or mutation, disables tracing and never switches context silently:

```bash
source infra/scripts/lib/common.sh
load_env_file "$ACTIVE_ENV_FILE"
validate_azure_context
```

For a mismatch, stop and explicitly authenticate/select the declared target
through your approved operator process, then rerun the check. Do not edit the
profile to match an unintended current context. In Windows Git Bash use
`export MSYS_NO_PATHCONV=1` for ARM IDs. Do not print tokens or whole profiles.

### Group and legacy precedence

- Nonblank `ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID` selects one security group as
  the sole human global Admin source and desired SQL Entra administrator.
  Invalid populated input fails; it never chooses a retained individual.
- Only a blank group selects legacy `ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID`, an exact
  enabled workforce user, never a group. Runtime ordinary routes use the last
  **committed** configuration generation, not an unverified environment edit.
- Require security-enabled group metadata and complete uncast direct pages;
  reject nested groups, guests and non-users, including mixed membership.
  Explicitly read every user's `accountEnabled` and `userType`. Disabled users
  do not qualify; require at least one enabled `Member`. Complete uncast
  transitive enumeration is an omission/incoherence veto, never a grant.
  Hidden/limited/partial/unreadable evidence fails closed.
- A rename preserves the immutable group ID. Deletion/recreation with the same
  name does not transfer authority; a different ID requires explicit replacement.

Keep stable API/client/scope/role IDs, redirects, reuse settings and workload
identities. Supply `ENTRA_BOOTSTRAP_ORGANIZATION_NAME` and
`ENTRA_BOOTSTRAP_DEPARTMENT_NAME` for initial personal context. Stable
`ENTRA_ADMIN_ENVIRONMENT_KEY`/`ENTRA_ADMIN_SQL_TARGET_KEY` bind authority and
receipts to the target. The deployment journal lives in the same explicitly
selected SQL database; no Blob URL or storage-account access is required.
`ENTRA_ADMIN_TRANSITION_STAGE` is wrapper-controlled, not a bypass.
See [configuration purposes](../CONFIGURATION.md#microsoft-entra-product-authentication).

## SQL deployment journal

The coordinator stores its durable journal in
`talentmatch_deployment.AdministrationDeploymentJournals` in the **existing**
database selected by `SQL_SERVER_NAME` and `SQL_DATABASE_NAME`. It checks the
connected server/database before initializing coordination state. The separate
application transition, receipt and audit tables retain their existing purpose.
No separate journal database or Azure Storage account is needed.
`ENTRA_ADMIN_TRANSITION_STATE_PATH` is obsolete and ignored; remove it from active
profiles. Existing target keys must not be changed to get a new journal.

Grant inventory normalizes SQL catalog permission labels with
`COLLATE DATABASE_DEFAULT`; this does not change the database's collation or any
stored values. If an older script stops with SQL error 451 during inventory,
update the deployment scripts and resume the same profile/target. Do not alter
the database collation, delete the journal or change target keys to bypass it.

On a database already upgraded to delegated bulk v3, the base initializer must
not recreate the retired `OwningStack` index or its old expiry index. The base
schema now creates those indexes only for the legacy bulk model, without adding
back retired columns or rewriting bulk-request rows. SQL error 1911 during
`legacy.authority.import` can indicate an older initializer still referencing
`OwningStack`; update the scripts/schema files and resume the same journal.
SQL request failures now include numeric `sqlError` details and the pending
operation, without emitting SQL text, parameter values or raw error messages.
Child-command failures also include sanitized `commandFailure` step/exit/category
and `failure` summary/action fields. The CLI prints the correction in readable
form before the structured JSON. See [deployment output guidance](../infra/README.md#understanding-deployment-output).

The first approved apply requires a database owner to create the additive
deployment schema, roles, table and initial target record. No application data
is dropped. A DBA may then grant approved operators membership in
`talentmatch_deployment_operator` for journal reads/writes; this grants no Graph,
Azure RBAC, application Admin or SQL-bootstrap authority. Separate permissions
remain necessary for the rest of the deployment. Members must not also be
restricted workload identities.

The deployment schema denies access to the
`talentmatch_deployment_restricted` role. Included existing runtime identities
are enrolled by immutable SQL SID; workload bootstrap also enrolls newly created
runtime users before granting their normal database roles. This prevents
runtime `db_datareader`/`db_datawriter`/`db_ddladmin` membership from exposing or
modifying the coordinator journal. Database owners remain trusted administrators.
Do not grant runtime identities the deployment-operator role.

SQL server time governs lease acquisition, renewal and expiry. Every read/write
checks the current lease; writes also require the last observed version.
Persisted fences increase across retries, releases and crashes. There is no
local-file fallback. Normal apply and member/classification commands require an
approved SQL network path and operator SQL access that remains available during
administrator replacement, or recovery by an authorized replacement operator.
No reusable credentials are stored in the journal. `plan` remains read-only and
does not create this schema.

The application SQL pool is refreshed after infrastructure preparation; query
and pool-acquisition waits are bounded independently of the driver callbacks.
The journal heartbeat remains referenced for the duration of the attempt and
has a renewal deadline. `sql_operation_timeout`, `sql_cleanup_timeout` or
`deployment_command_timeout` identifies a bounded failure, not proof that an
external effect did not happen. Failed state read-back is reported explicitly.
See [operation limits and safe interruption recovery](../infra/README.md#stalled-operations-and-interrupted-execution).

For a brand-new managed environment, normal apply runs the SQL/network-only
creation phase first, using the existing shared Terraform workspace and an
explicit `AZ_SQL_REUSE=FALSE` / `ALLOW_CREATE_AZURE_SQL=TRUE` opt-in. The profile's
initial SQL operator (`ENTRA_PRIOR_SQL_ADMIN_OBJECT_ID` or
`SQL_AAD_ADMIN_OBJECT_ID`) must match the interactive CLI user when no SQL
administrator exists. Only authoritative ARM 404 responses establish absence;
ambiguous database/administrator responses or authorization failures stop before
provisioning. Existing SQL administrator identity, tenant, type, login and
authentication-only settings must remain unchanged.

The bootstrap permits only initial SQL/private-network creation and no-ops,
persists SQL outputs, and then acquires the SQL journal before shared identity
provisioning and full runtime preflight. It rejects resource updates/deletions,
lost-resource recreation and changes to the bound profile selection. Reused SQL
must already exist. See the [initial deployment sequence](../infra/README.md#new-environment-deployment-order).

Exact-SID workload creation uses `CREATE USER ... WITH SID ..., TYPE=E` and does
not require the SQL server identity to resolve a directory display name. Legacy
name-based `FROM EXTERNAL PROVIDER` creation retains its separate directory-read
preflight. Neither path substitutes a workload token for human verification.

For an environment that already used the Blob-backed coordinator, stop all old
deployment processes and preserve its complete journal, history and fencing
counter before a separately reviewed migration. There is no automatic Blob
import. Existing application transition history without a SQL journal stops
with `journal_migration_required`, rather than resetting its fence or guessing
that an earlier attempt completed.

Run isolated journal/recovery checks with
`bash infra/scripts/tests/entra-administration-transition.sh`. On Windows with
SQL Server LocalDB and `sqlcmd` installed, also select the SQL-engine cases:

```bash
ADMINISTRATION_JOURNAL_LOCALDB='(localdb)\MSSQLLocalDB' \
  node --test infra/scripts/tests/sql-administration-journal.test.mjs
```

The engine cases create and remove a uniquely named local test database and
reject non-LocalDB server names; they never connect to Azure or the active
profile. Without that opt-in, this file runs only the inert CLI-token and target
validation cases. LocalDB does not certify Azure Entra external-user creation.

## Selected-runtime updates

The shared Terraform export helper always sets `TF_VAR_subscription_id` from
the selected profile's `AZURE_SUBSCRIPTION_ID`, including coordinator and
foundation child processes. An older helper can stop infrastructure preparation
with Terraform's `No value for required variable: subscription_id` before any
runtime upload; update the scripts and resume the same journal/profile.

A partial runtime target may deploy under unchanged committed administration
without requiring a stopped or older unselected runtime to be upgraded.
The SQL administrator must still match the selected principal and tenant, and
there must be no pending SQL switch, authority CAS or grant retirement.
Selected uploads are fenced by the same journal; required settings, SQL target,
managed identity and uploaded build are read back. Existing network integration,
cross-client trust and enabled telemetry are propagated from shared outputs.

The result identifies `scope: "selected-runtime-deployment"` and the actual
`deployedStacks`. `ready: true` is limited to that deployment; the separate
`administrationReady: false` is not a migration or member-session certification.
The authority version is unchanged. Administrator replacements still use every
included runtime and the full SQL/application proof and retirement sequence.
Do not narrow an existing profile's `STACK_TARGET` merely to bypass those gates.

## Permissions and consent are separate

| Purpose | Required boundary |
| --- | --- |
| Deployment | Declared tenant/subscription, scoped resource deployment and selected SQL administrator-child read/write, protected SQL journal access; product Admin is not Azure RBAC. |
| Directory deployment/consent | Approved ownership/write authority for affected app/group bindings and manifest; separately authorized runtime application-read consent and applicable group-assignment licensing. Runtime reads do not confer operator writes. |
| Product runtime verification | Selected managed identities only: application `GroupMember.Read.All`, `User.Read.All`, `Application.Read.All`. No `Directory.Read.All`, directory writes, ordinary-user/Organization Admin/source-identity grant. |
| SQL directory resolution | Name-based external-principal resolution only; exact-SID workload creation uses the verified application/client ID (not the service-principal object ID) and needs no server-side name lookup. No blanket Directory Readers assignment. |
| Human verifier | Eligible direct member for group mode, exact enabled selected individual for legacy/individual rollback; interactive login **as self**, fresh SQL token/connection and network access to this SQL target. |
| Ordinary user / Organization Admin | Product sign-in and scoped application access; no Azure subscription role, SQL ownership or directory-wide permission. |
| Microsoft 365 source access | Existing independent per-user delegated connector consent/session. Product Admin and SQL bootstrap grant no SharePoint/OneDrive content access. |

The operator preflight requires delegated `User.Read.All`,
`Application.ReadWrite.All` and `AppRoleAssignment.ReadWrite.All` in either mode.
It additionally requires `GroupMember.Read.All` for group mode; individual mode
does not read group membership. The runtime application permissions above remain
required in both modes and must be approved separately.

These runtime grants belong in the **application/product tenant** identified by
`AZURE_TENANT_ID`, even when SharePoint or OneDrive is in another tenant. Keep
the deployment CLI in the application tenant. The Microsoft 365 source tenant
separately approves the connector's delegated content permissions; it does not
supply these runtime directory reads.

`ENTRA_RUNTIME_READER_STACK_A_PRINCIPAL_ID` and
`ENTRA_RUNTIME_READER_STACK_B_PRINCIPAL_ID` select included runtime grant targets;
their `_CLIENT_ID` counterparts wire managed-identity selection as
`ENTRA_RUNTIME_READER_CLIENT_ID` in each runtime. Do not confuse client/object
IDs or expose these server settings through `VITE_`.
`ENTRA_GRANT_RUNTIME_READER_CONSENT=TRUE` is an explicit live opt-in only after
approval. Set it in the selected untracked profile; the loader clears any
inherited value before reading the profile. With this opt-in, read-only preflight
reports missing reads as
`runtime_consent` incomplete; it never reports production readiness. The fenced
prepare step may create only the approved missing assignments for the selected
managed identities. It verifies all three reads, their exact Terraform-owned
assignment IDs, and each stack's principal/client identity before changing
stack infrastructure or deploying a runtime. Without the opt-in, existing
approved reads must already pass preflight.
An unset or blank flag behaves as `FALSE`; it does not authorize creation.
`STACK_TARGET` selects the checked runtime inventory independently of the final
deployment target argument. With `STACK_TARGET=both`, `apply stack-b` and
`apply stack-b-only` still check both runtime identities.
For the ownership decision and `runtime_consent_missing` recovery steps, see
the [deployment prerequisite](../infra/README.md#entra-runtime-consent-prerequisite)
and [troubleshooting example](../infra/README.md#troubleshooting-runtime_consent_missing).

`ENTRA_GROUP_ASSIGNMENT_LICENSED` records licensing confirmation, not a license grant.
Implementation/design approval is **not** permission to grant live consent.

### Runtime consent denied during shared apply

`ENTRA_GRANT_RUNTIME_READER_CONSENT=TRUE` authorizes the reviewed workflow to
attempt the exact grants; it does not give the signed-in operator permission to
grant them. For delegated interactive CLI access, granting Microsoft Graph
application roles requires an active **Privileged Role Administrator** role
(or a reviewed custom equivalent) in the **application tenant**, in addition to
the approved Graph scopes. Azure Owner/Contributor and Application/Cloud
Application Administrator are not sufficient for this Microsoft Graph grant.
An eligible PIM role must be activated through the organization's approval
process, and the CLI token must be refreshed before the retry.

If elevation is not approved, use the separately authorized manual-provisioning
workflow below and agree assignment ownership before changing the flag. Do not
manually create assignments while Terraform is expected to create or owns them.
Never turn the flag off to avoid a permission error when Terraform owns grants.

The deployment messages identify `runtime_graph_consent` when Terraform's
permission error explicitly names a runtime-reader assignment. A Key Vault
wrapping-key permission error is identified separately; key-management authority
and runtime wrap/unwrap permissions are not interchangeable. The wrapper does
not infer the failed resource merely from the list of planned changes.
See Microsoft's [app-role assignment permission requirements](https://learn.microsoft.com/graph/api/serviceprincipal-post-approleassignedto?view=graph-rest-1.0#permissions).

### Manual runtime managed-identity permissions

These are tenant-wide Microsoft Graph **application** permissions on each
selected runtime managed identity, not delegated SPA or Microsoft 365
SharePoint/OneDrive permissions. Use only the exact three reads listed above.
Do not grant extra directory or content permissions.

1. Confirm the tenant and the resource, client and principal object IDs of
   each selected identity against the App Service and the approved deployment
   inventory. A client ID is not a service-principal object ID.
2. Select one owner for each assignment. If it is manually managed outside
   Terraform, set `ENTRA_GRANT_RUNTIME_READER_CONSENT=FALSE` and provision it
   before the deployment preflight. Do not separately create assignments
   Terraform already owns or enable Terraform creation against unmanaged
   existing assignments. Do not turn the opt-in off while Terraform owns grants:
   that plans their removal, and the administration plan guard rejects it.
   Import or ownership changes need a separately reviewed procedure.
3. Use an approved Graph PowerShell client and a directory operator with the
   Privileged Role Administrator role for Microsoft Graph permissions.
   The client needs delegated `Application.Read.All` and
   `AppRoleAssignment.ReadWrite.All`; any new consent for that client is a
   separate privileged approval. Do not request extra Graph scopes with
   `az login`. The Entra admin center can display managed-identity permissions
   but does not provide their application-role assignment workflow; use Graph
   PowerShell or the Graph API. Do not perform manual changes while a
   transition is active.
4. After the appropriate approvals, a directory operator can run the following
   **manual alternative** for the selected identities. It creates missing
   assignments outside the repository deployment wrapper; it is not run by
   `plan`, and it is not a substitute for the reviewed deployment.

   ```powershell
   $ErrorActionPreference = 'Stop'
   $tenantId = '<tenant-id>'
   $readers = @(@{ PrincipalId = '<managed-identity-principal-object-id>'; ClientId = '<managed-identity-client-id>' })
   Connect-MgGraph -TenantId $tenantId -Scopes 'Application.Read.All','AppRoleAssignment.ReadWrite.All'
   if ((Get-MgContext).TenantId -ne $tenantId) { throw 'Wrong tenant.' }

   $graph = @(Get-MgServicePrincipal -Filter "appId eq '00000003-0000-0000-c000-000000000000'" -Property Id,AppRoles)
   if ($graph.Count -ne 1) { throw 'Microsoft Graph service principal is ambiguous.' }
   $permissions = @('GroupMember.Read.All', 'User.Read.All', 'Application.Read.All')
   foreach ($reader in $readers) {
     $principalId = $reader.PrincipalId
     $identity = Get-MgServicePrincipal -ServicePrincipalId $principalId -Property Id,AppId,ServicePrincipalType
     if ($identity.Id -ne $principalId -or $identity.AppId -ne $reader.ClientId -or
         $identity.ServicePrincipalType -ne 'ManagedIdentity') {
       throw 'The selected principal is not the expected managed identity.'
     }
     foreach ($permission in $permissions) {
       $role = @($graph[0].AppRoles | Where-Object {
         $_.Value -eq $permission -and $_.IsEnabled -and $_.AllowedMemberTypes -contains 'Application'
       })
       if ($role.Count -ne 1) { throw "Required Graph role is ambiguous: $permission" }
       $matches = @(Get-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $principalId -All |
         Where-Object { $_.ResourceId -eq $graph[0].Id -and $_.AppRoleId -eq $role[0].Id })
       if ($matches.Count -gt 1) { throw "Duplicate assignment requires review: $permission" }
       if ($matches.Count -eq 0) {
         $assignment = @{ principalId = $principalId; resourceId = $graph[0].Id; appRoleId = $role[0].Id }
         New-MgServicePrincipalAppRoleAssignedTo -ServicePrincipalId $graph[0].Id -BodyParameter $assignment | Out-Null
       }
     }
   }
   ```

5. Re-read all assignment pages for each principal and verify those exact three
   application roles against the Microsoft Graph service-principal object ID.
   They can also be inspected under **Entra ID > Enterprise applications >
   Managed identities > selected identity > Permissions**. If read-back is
   incomplete or an operation was interrupted, investigate replication and
   ownership before retrying; do not blindly recreate grants. Existing
   managed-identity access tokens can remain cached after assignment changes,
   so an assignment alone does not establish runtime readiness.

   ```powershell
   foreach ($reader in $readers) {
     $assignments = @(Get-MgServicePrincipalAppRoleAssignment -ServicePrincipalId $reader.PrincipalId -All)
     foreach ($permission in $permissions) {
       $role = @($graph[0].AppRoles | Where-Object {
         $_.Value -eq $permission -and $_.IsEnabled -and $_.AllowedMemberTypes -contains 'Application'
       })
       if ($role.Count -ne 1 -or @($assignments | Where-Object {
           $_.ResourceId -eq $graph[0].Id -and $_.AppRoleId -eq $role[0].Id
         }).Count -ne 1) { throw "Read-back incomplete: $permission" }
     }
     Write-Host "Verified runtime reads for principal $($reader.PrincipalId)"
   }
   ```

See Microsoft's [managed-identity Graph permissions guidance](https://learn.microsoft.com/en-us/entra/identity/managed-identities-azure-resources/assign-app-role-managed-identity-powershell)
and [app-role assignment API](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-post-approleassignedto?view=graph-rest-1.0).

Normal deployment verifies/reconciles API `ApplicationGroup` object-ID claims,
the selected group's Admin binding, and included client assignment-required
gates in both create/reuse paths. Keep scoped groups/roles and client allowlists;
do not disable assignment-required or create personal Admin grants as a workaround.

## Normal deployment: fresh, migration and group replacement

The supported entry point is unchanged:

```bash
./infra/scripts/deploy.sh "$ACTIVE_ENV_FILE" "$TF_ENVIRONMENT" plan "$DEPLOY_TARGET"
# Only after separate target/change approval:
./infra/scripts/deploy.sh "$ACTIVE_ENV_FILE" "$TF_ENVIRONMENT" apply "$DEPLOY_TARGET"
```

Use the existing profile's supported environment/target selection. `plan` is
read-only administration preflight, not an exact Terraform change plan, grant,
seed, SQL switch or readiness certificate. The apply path generates and applies
Terraform plans automatically after its guards; do not treat preflight as review
or approval of those changes. `AZ_SQL_REUSE=TRUE`/`ENTRA_REUSE=TRUE` do not skip reconciliation.
The normal wrapper coordinates **all included runtimes**; a partial target
cannot certify migration while another runtime is stale. Before uploading a
package, it verifies the selected app's live administration settings and attached
managed identity against the profile; an unverifiable mismatch blocks the upload.

| Phase | Actual boundary / action after interruption |
| --- | --- |
| `preflight` | Context, exact targets, eligibility, operator rights, runtime reads/consent, bindings/licensing, network and provenance inventory; no authority change on failure. |
| `prepared` | Compatible additive schema/code in included runtimes; pending candidate and group evidence, or minimum proven-owned individual prerequisites. Prior committed application authority remains; candidate grants cannot authorize business routes. |
| `sql_switched` | Read/change/read the **single** SQL Entra-admin slot. Managed server uses Terraform; reused server changes only its administrator child, not parent/database recreation. Prior application authority remains committed, but there are not two SQL slots. |
| `replacement_verified` | One selected actor's fresh self-SQL/bootstrap proof plus application receipts on every included runtime; refresh expired proof and revalidate mode/eligibility before promotion. Acceptance separately requires two group members. |
| `authority_committed` | Fenced compare-and-swap of shared generation; replaced global application authority stops authorizing. Normal protected session readbacks now prove the actual committed generation. |
| `retiring` | Provenance-aware retirement of obsolete global application/directory/owned SQL grants; preserve new principal prerequisites, independent/scoped rights, data/audit/workloads. Failed cleanup remains not ready and cannot restore old authority. |
| `complete` | Current directory, single SQL slot, schema/context, all included runtime readbacks and cleanup agree; only then report ready. |
| `failed` / `rollback_pending` / `rolled_back` | Report actual completed/incomplete effects. Rerun or explicitly select rollback; no silent fallback or success for partial state. |

For individual→group migration or group replacement, change the selected group
in the active untracked profile and run this same normal plan/approved apply.
Retained legacy settings cannot override it. No source edit, manual SQL
assignment, per-member grant or undocumented portal claim change is required.
Resource/identity/data recreation is not a migration strategy.

## Member-as-self bootstrap and verification

Application schema must initialize before authorization seeding. A successful
ZIP deployment or SQL health probe does not establish schema readiness; Stack B
must finish background database initialization. Use schema-qualified objects and
explicit schema `AUTHORIZATION dbo`; group login does not imply a personal SQL
user/default schema. No individually pre-provisioned Admin/SQL role is required.
Workload provisioning remains separate and does not gain permissions on onboarding.

```bash
./infra/scripts/seed-entra-admin.sh "$ACTIVE_ENV_FILE" check
./infra/scripts/seed-entra-admin.sh "$ACTIVE_ENV_FILE" verify-member --transition-id "$TRANSITION_ID"
```

`check` inspects components without mutation; it is not all-stack certification.
**Current standalone group `apply` deliberately exits partial-state code 7**:
use normal deployment for durable fencing, switching, receipts, CAS and cleanup.
Legacy blank-group `apply` retains individual seed convergence, but cannot bypass
a pending transition. Do not substitute seed success for wrapper completion.

During the wrapper's verification handoff:

1. In the selected actor's own registered application session, send
   `POST /api/auth/admin-transition/verify` on **each included API**, with only
   `transitionId` and `candidateVersion` from the handoff. Do not borrow tokens,
   request an Azure-CLI API token or expand authorized-client allowlists.
2. The endpoint persists an application-only receipt:
   `productionAuthorityGranted=false`, no SQL success booleans. The transition
   selects mode/principal. Group proof is current direct membership; individual
   proof requires the exact selected user, enabled direct Admin binding and
   `admin` claim, candidate-bound bootstrap, context and local enabled status.
3. Set `ENTRA_VERIFICATION_MEMBER_OBJECT_ID` to that same actor in the authorized
   untracked handoff. Run `verify-member` as self with the interactive CLI
   credential. It consumes matching persisted application receipts and opens
   fresh SQL connections for designation/schema/bootstrap proof; it does not
   silently select `DefaultAzureCredential` or another member's identity.
4. Resume the same normal apply. Reacquire fencing and refresh expired proof.
   After CAS, use that actor's normal protected `/api/auth/me` on every included
   stack; its audit binds actual committed generation/target/runtime/inventory.
   Refresh self-SQL and committed readbacks after expiry/interruption.

Group-member first authorized access transactionally converges profile and
personal initial context with **no personal Admin row**. Preserve local
disablement, existing valid defaults and independent scoped grants. The initial
workspace does not limit global capabilities. Legacy individual verification
reads complete configured resource `appRoleAssignedTo` pages with exact
principal ID/type (`User`), resource ID and enabled Admin role ID/definition;
user `appRoleAssignments` or group-derived assignments are not substitutes.

For missing `talentmatch` tables, check the selected profile/runtime target,
application version and initialization failure diagnostics, then rerun the
normal supported workflow. Do not create empty tables, manually insert Admin
rows or use portal edits to conceal readiness failures.

## Scoped assignments and application delegation

Ordinary users first sign in to establish a tenant-verified denied pending
profile. Admin-entered unknown IDs or email addresses cannot stage identities.
Admin/Organization Admin then use Entra Access Management with confirmation of
identity, named organization/departments, explicit default and scoped role.
Presentation, active state where permitted, memberships/default/role, version
and success audit commit atomically. Reload after `409 version_conflict`.

- `organization_admin`: own organization only; cannot grant global Admin,
  globally disable/reactivate identities or change another organization.
- `recruiter`: organization + department; `business_panel` (Analytics Viewer):
  read-only organization, optional department. Multiple scopes combine only
  within each applicable scope. Defaults choose initial context, not authority.
- Global Admin changes use the separate platform transition/direct-group
  membership procedure, not the scoped onboarding API.

Retained directory-operator commands (not required for ordinary in-app delegation):

```bash
./infra/scripts/manage-entra-role.sh "$ACTIVE_ENV_FILE" map-group \
  --group-object-id "$GROUP_OBJECT_ID" --role recruiter \
  --organization-id "$ORGANIZATION_ID" --department-id "$DEPARTMENT_ID"
./infra/scripts/manage-entra-role.sh "$ACTIVE_ENV_FILE" assign \
  --user-object-id "$USER_OBJECT_ID" --mapping-id "$ROLE_GROUP_MAPPING_ID" \
  --default-department-id "$DEFAULT_DEPARTMENT_ID"
./infra/scripts/manage-entra-role.sh "$ACTIVE_ENV_FILE" check --user-object-id "$USER_OBJECT_ID"
./infra/scripts/manage-entra-role.sh "$ACTIVE_ENV_FILE" revoke \
  --user-object-id "$USER_OBJECT_ID" --assignment-id "$ROLE_ASSIGNMENT_ID"
```

Group-mode personal Admin assignment/`map-group --role admin` cannot establish a
second authority. Targeted revocation preserves independent scopes; directory
cleanup removes a membership only when no remaining assignment needs it.
The helper explicitly selects
`id,accountEnabled,userType,userPrincipalName,displayName,mail` through Graph.
`az ad user show --query accountEnabled` alone does not request the nondefault
property. Missing/null fields mean projection/permission failure, not guessed
eligibility or a reason to grant Directory Readers.

## Revocation, recovery and explicit rollback

New privileged application operations are denied within 15 minutes after
effective authoritative removal/disablement. Evidence expires ≤5 minutes from
collection start (270 seconds conservatively), not on last-page completion/use.
No stale-on-error or token-role shortcut; overage can resolve through complete
fixed-endpoint Graph evidence, never claim-supplied URLs. Local disablement wins.
On group removal, independently valid scoped roles are evaluated normally.
This is **not** SQL session/token-cache termination or custom-API CAE; independently
managed SQL permissions may remain. Test fresh SQL logins, and record limits.

For interruption, rerun the same normal apply with the same desired selection.
The protected journal reconciles actual external effects; a new lease/fence and
fresh receipts are required. No manual DB/portal repair, broad grant deletion,
schema rollback or reactivation of disabled users is supported.

For explicit rollback, deliberately select the prior group, **or** clear the
group and select the validated prior individual in the active profile, then use
normal plan/approved apply. An individual outside the prior group is valid when
their own mode-specific proof passes. Restore only minimum proven deployment-owned
prerequisites, with provenance/audit, before verification; these remain
non-authoritative against committed group mode until verified CAS.

For an abandoned **failed** candidate, the SQL deployment journal reserves the
exact handoff before application-transition supersession; SQL/SQLite/EF atomically link old/new attempts, create
`rollback_pending` and append audits under current lease/fence and committed
version CAS. Old failed rows remain history, not rewritten/deleted or falsely
complete. Replacement versions exceed committed and abandoned versions; fences
never reset. Stale candidates/receipts cannot resume. Refresh all replacement
proof; do not copy it from the failed attempt. Cleanup failure after CAS cannot
resurrect the replaced authority.

### Reviewed grant ownership classification

Unknown historic ownership blocks retirement/readiness. Review the latest exact
grant, scope, immutable ID/SID and before-image hash in restricted operator state;
do not guess from a display name or old classification. After approved review:

```bash
source infra/scripts/lib/common.sh
load_env_file "$ACTIVE_ENV_FILE"
validate_azure_context
node infra/scripts/reconcile-entra-administration.mjs classify-grant \
  --transition-id "$TRANSITION_ID" --grant-id "$INVENTORY_ID" \
  --plane "$GRANT_PLANE" --source "$MANAGEMENT_SOURCE" \
  --before-hash "$REVIEWED_BEFORE_HASH" --review "$REVIEW_REFERENCE" \
  --approve REVIEWED_EXACT_GRANT
```

Planes are `sql`, `directory`, `application`; choose only the supported reviewed
management source (`deployment`, `application`, `independent`), never infer ownership.
Classification records review, not readiness or permission to delete independent
rights. Rerun normal deployment afterward. Append-only drift/absence/reintroduction
observations invalidate stale reviews. Transfer only deployment-owned schema
ownership to `dbo` before retiring an owned principal; preserve independent rights,
scoped assignments, disabled identities, data, audit and workloads.

## Output, diagnostics and remaining acceptance

Record only sanitized phase/result/incomplete-step/correlation metadata, not
tokens, raw claims, member rosters, credentials or profile values.
`ready=true` requires complete verification and cleanup, not just SQL designation.
Errors include `admin_configuration_invalid`, `admin_group_invalid`,
`group_evidence_unavailable`, `identity_disabled`,
`administration_transition_conflict`; retry/reconcile the named cause, never
disable validation. See [canonical API errors](../INTEGRATION.md#canonical-error-mapping).

Operator exit codes: **0** requested convergence (read-only checks remain component
checks), **2** arguments/configuration, **3** context mismatch, **4** eligibility/
binding/ownership validation, **5** Graph, **6** SQL/ARM/bootstrap, **7** partial
transition, **8** lease/version conflict. Helpers may wrap a failed member handoff
as code 7; inspect the safe structured cause rather than treating it as success.

Live acceptance still needs an approved target/profile and change window,
separate consent/deployment approvals, two interactive eligible members plus an
additional member, appropriate operators, SQL/journal/API network paths and
controlled populated/fresh fixtures. All live journeys, actual SQL Server
semantics, real session timing, assistive-technology/visual checks and 32
operator-fixture browser checks remain unexecuted. Local batch test counts
overlap; full T128 validation and T129–T131 release gates are not passed here.
