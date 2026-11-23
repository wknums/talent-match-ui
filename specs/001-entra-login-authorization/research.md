# Research: Entra Login and Group Administration

**Updated**: 2026-10-30. Controlling policy: [spec.md](spec.md), especially FR-052–FR-066.
**Status**: Decisions resolved; design, not implemented behavior. Sources are current official documentation consulted for this refresh; no tenant/resource values were queried.

## 1. Current-code baseline

| Evidence | Finding and required change |
| --- | --- |
| `server/services/entra-token.ts`, `authorization.ts` | Token roles/groups and per-user SQL assignments currently drive authority; overage is denied and token age is limited. Add current directory proof and a separate group-global path without requiring a personal assignment. |
| `server/storage/repos/role-assignment-repo.ts`, shared schemas | User assignment queries and group mappings are separate. Add one shared authority configuration and transition/provenance model; do not materialize group Admin as independent per-user grants. |
| `src/App.tsx`, `src/lib/auth.ts`, `server/middleware/rbac.ts`, route role checks | Literal role and compatibility paths need a complete capability inventory so derived Admin is not restricted to seeded organizations. |
| `dotnet/src/Application/Authorization/ResolveUserAuthorizationQuery.cs` | Group mappings require role/group token claims; bootstrap requires Admin role. Add equivalent Graph proof, automatic context and group-only precedence. |
| `dotnet/src/Web.Server/Program.cs`, `Middleware/EntraApplicationAuthorizationMiddleware.cs` | Register options, evidence adapter and use cases through existing DI/middleware, not only new uncalled helpers. |
| `infra/scripts/lib/common.sh` | Exports individual bootstrap input and currently requires it for Entra. Introduce exclusive group/individual validation and propagate the group throughout all roots/runtimes. |
| `infra/terraform/modules/foundation/entra/main.tf` | Manages direct individual bootstrap app-role assignment; reused resources are read rather than automatically reconciled. Stage/adopt group binding and manifest settings; suppress individual assignment in group mode. |
| `infra/terraform/modules/foundation/sql/main.tf` | `reuse=true` selects server/database data sources and creates no managed server. Updating the managed server's administrator block alone cannot migrate reuse. |
| `infra/scripts/deploy.sh`, `sync-deployment-profile.mjs` | Shared outputs/profile persistence and workload SQL bootstrap exist, but no complete administration transition protocol. Integrate all phases into normal deployment and protect selected group input from stale output overwrite. |
| `infra/scripts/seed-entra-admin.sh`, `seed-entra-admin-data.mjs` | Individual-only checks/seed and direct Admin assignment must gain a distinct group path. The seed already explicitly selects nondefault user properties. |
| `infra/scripts/manage-entra-role.sh::validate_user` | **Known bug**: `az ad user show --id` then reads `accountEnabled`/`userType` absent from the default projection. Use Graph `GET /users/{id}?$select=id,accountEnabled,userType,userPrincipalName,displayName,mail` (as seed does); `--query` alone is not server-side selection. |
| `infra/scripts/bootstrap-sql-entra-users.mjs` | Uses `DefaultAzureCredential`, implicit schema ownership and workload grants. Human bootstrap must select/check the interactive identity explicitly and qualify schema ownership; preserve workload provisioning as a separate path. |

These are implementation gaps, not completed amendment tasks. Current tests provide Vitest authorization/parity fixtures, .NET authorization tests and Bash reuse/deployment-profile fixtures to extend.

## 2. Token emission is useful, but not proof

**Decision**: Normal deployment reconciles the shared API registration's `groupMembershipClaims=ApplicationGroup`, immutable group object-ID format, and configured group's enterprise-app Admin binding. Preserve existing non-admin role groups and app roles. Reused registrations receive the same verified reconciliation rather than an undocumented portal instruction. Validate group-assignment licensing/tenant policy and any assignment-required sign-in gate on each included client/resource. If an included SPA service principal requires assignment, reconcile the same group's application-access binding there as well, without disabling assignment-required or creating per-member grants.

**Rationale**: `SecurityGroup`/`All` claims can contain nested groups; app-assigned group emission narrows claims but does not prove current eligibility, account status or the absence of prohibited co-members. JWT group emission has a 200-group limit. Group claims and role claims remain stale until tokens change. [S1, S2]

**Alternatives considered**: Trust `groups` as direct proof; grant each user Admin; disable assignment-required blindly; rely on manual portal settings. All fail policy, lifecycle or deployment-repeatability requirements. `SecurityGroup` is a supported legacy format but cannot be the authoritative proof.

## 3. Complete direct-user proof, including mixed prohibited members

**Decision**: Use a server-side Graph REST v1.0 adapter:

1. Read the selected group's immutable ID and security/group-type metadata in the configured tenant.
2. Enumerate **uncast** `/groups/{id}/members`, following every trusted Graph `@odata.nextLink`. Do not filter away groups/devices/service principals before validating their types.
3. Reject nested groups, guests and every non-user member, even if other members qualify. Resolve each user's `id,accountEnabled,userType` explicitly; require `accountEnabled=true` and `userType=Member` for entitlement. Disabled direct users do not qualify; require at least one eligible member. Use ordinary uncast paged reads, not advanced indexed search/filter/count queries with `ConsistencyLevel: eventual` as current positive proof.
4. Graph documents a v1.0 direct-members **service-principal omission**. Cross-check a complete uncast `/groups/{id}/transitiveMembers` result as a veto: reject every non-user and any unexplained difference from the direct user set. Never grant from transitive results. Direct nested-group detection already rejects nesting. This avoids beta dependence and the bounded `$expand` workaround. Prove service-principal-only and mixed cases against the platform before release.
5. Reject partial/limited-information results when required type or eligibility cannot be established. Follow all pages, reject foreign-host continuation URLs, and retry a racing/inconsistent snapshot within a bounded time; if no coherent complete result is obtained, deny.

**Rationale**: Direct versus transitive is a relationship property, not a token role. A user-only cast or first page silently accepts prohibited mixed groups. The documented direct-list bug makes a naive “all returned objects were users” proof unsafe. [S3, S4, S5]

**Alternatives considered**: `checkMemberGroups`/`getMemberGroups` or token claims (transitive); beta direct listing (production support risk); `$expand=members` alone (collection completeness/pagination limits); a filtered user count (hides non-users). None is the sole proof.

**Acceptance risk, not a policy question**: Directory APIs are not one atomic snapshot. Completeness, cross-check behavior and convergence must be demonstrated; an unavailable/ambiguous API must deny rather than weaken policy.

## 4. Least-privilege permission boundaries

**Decision (explicitly amended 2026-11-06)**: Runtime verification uses application
`GroupMember.Read.All`, `User.Read.All` and `Application.Read.All` for the selected
API verification runtime principal(s), accessed with their managed identities.
`Application.Read.All` is the documented least-privileged application permission for
resource service-principal `appRoleAssignedTo` reads. Complete paging and exact
principal ID/type, resource ID and enabled Admin role definition are required.
Assignment replication delays prevent instantaneous removal guarantees; evidence
expires from collection start and errors/partial reads fail closed. The user route
requiring `Directory.Read.All` and returning group-derived grants is not used.
This approval covers design/code/configuration only, not live consent or grants.
User basic-read alone is insufficient for `accountEnabled`. Do not grant directory
write permissions to runtime or reads to ordinary users, Organization Admins or
M365 source identities. Hidden/restricted membership fails with an operator action;
never silently add `Member.Read.Hidden` or `Directory.Read.All`.

**Rationale**: Graph can return `200` with only object ID/type and null properties for objects the caller cannot fully read. Explicit `$select` and non-null validation are necessary in both runtime and operator tools. [S3, S5, S6]

**Alternatives considered**: Browser Graph calls, delegated admin credentials in the server, or broad `Directory.Read.All` by default. These broaden privilege and mix operator/user responsibilities.

Deployment permissions are separate: group/user read, application manifest/service-principal assignment management, consent authority for Graph application roles, and Azure SQL administrator child read/write at the selected server scope. `AppRoleAssignment.ReadWrite.All` and appropriate application read/write permissions require separately approved operator consent/ownership. Azure Contributor is not Graph consent or SQL data-plane authority. Exact active operator privileges must be preflighted; an app Admin does not acquire them.

## 5. Strict group-only global authority

**Decision**: A populated desired group selects a validated group transition, never fallback. Once committed, only fresh eligible membership in that exact group can derive global Admin. Ignore historical global bootstrap/group/user rows, cached `Users.Role`, direct Admin app-role claims and old individual configuration. Retire obsolete global bindings after verified promotion. Preserve independently valid scoped grants.

**Rationale**: Removing a group member does not remove a separate direct app-role assignment. Runtime precedence must already be strict even if external cleanup is interrupted. [S1, S7]

**Alternatives considered**: Keep the old individual as break glass; authorize on role claim OR group; copy derived Admin into a personal active assignment. All violate the confirmed sole-authority policy.

The pending transition is distinct from committed production configuration. Candidate readiness evaluation cannot grant business API access. Previous committed application authority remains only until verified promotion, not as a grace period after group activation.

## 6. Automatic personal context and global capability parity

**Decision**: After verified group proof, transactionally upsert the profile and minimum required initial organization/department/default context without a personal Admin row. Do not reactivate an explicitly disabled application identity. Preserve valid existing defaults and unrelated memberships; explicitly converge missing/invalid context to the configured bootstrap context, never an arbitrary first department. Recheck user/configuration version before commit.

**Rationale**: Existing resolvers validate memberships/defaults before authorization. Adding a group claim without this use case leaves new members denied. Personal context selects an initial workspace, not the boundary of global Admin.

**Alternatives considered**: Require a prior denied profile and manual onboarding for members; require a SQL role per member; bypass all referential-integrity checks. None satisfies automatic onboarding or data integrity.

Inventory API, middleware, compatibility role projection and React/Blazor visibility together. `globalRole=admin` must cover every existing individual-admin capability, including operational/system settings, not merely jobs. A removed member may retain a recruiter/Organization Admin role only in its independent valid scope.

## 7. Revocation is server authorization, not token-age magic

**Decision**: Directory evidence TTL is at most 5 minutes from collection start, keyed by tenant/group/configuration generation/user and never sliding. Re-read local disablement, scoped assignments and committed configuration on protected operations. Graph failure/partial data cannot renew evidence; no expired allow or stale-on-error. Token freshness remains a defense, not membership proof. UI refreshes its context and handles denied actions consistently.

**Rationale**: Default access-token lifetime and token refresh do not provide a direct-membership or enabled-status guarantee. Custom APIs cannot simply claim Entra CAE semantics. Effective authoritative removal/disablement must block new application operations within 15 minutes across both stacks. [S2, S8]

**Alternatives considered**: Token-only 15-minute age check, sliding cache, persisted Admin label, or mandatory tenant-wide token-lifetime policy. None independently meets this application requirement. No token-lifetime-policy change is needed for the selected design.

Directory propagation and throttling remain operational dependencies: acceptance measures from effective authoritative change; on unreadable/expired evidence deny rather than promise availability. Application identity disablement takes effect on the next protected evaluation.

## 8. SQL group administrator and schema ownership

**Decision**: Select the same group in the SQL logical server's single Entra administrator slot. Each eligible member connects as self using an explicitly selected interactive credential and fresh SQL token/connection. Validate tenant, object and selected server before bootstrap. No per-member SQL user or application-role pre-provisioning is required. Qualify objects in the application schema and create it with explicit `AUTHORIZATION dbo`; EF migrations/bootstrap must not rely on an implicit user's default schema.

**Rationale**: Entra group administration enables members to administer SQL. Azure SQL does not create implicit per-user principals for group logins; implicit object/schema ownership can fail. The server Entra admin can create a database through T-SQL in `master`, whereas ARM database creation requires separate Azure RBAC. [S9, S10, S11]

**Alternatives considered**: Individual users/`db_owner` records per member, shared SQL password, original-admin impersonation, or treating SQL ownership as application Admin. Rejected.

Verify database creation only on the approved acceptance target; in populated environments initialize/migrate the existing DB without destructive probes. Verify actual schema/seed convergence and runtime workload identity access.

## 9. SQL reader permissions and revocation limits

**Decision**: Keep runtime app identities, SQL server directory-resolution identity and human administrator paths distinct. For service-principal-driven `CREATE USER ... FROM EXTERNAL PROVIDER`, grant the SQL server identity only the required Graph read permissions for principal types resolved (e.g. `Application.Read.All` for workload applications, `User.Read.All`/`GroupMember.Read.All` when those are required), rather than blanket Directory Readers. Granting these permissions needs separate directory consent authority. [S10]

**Rationale**: Directory permissions used by Azure SQL to resolve external principals do not become app roles or Azure RBAC. Human interactive bootstrap must not silently use `DefaultAzureCredential`'s workload/environment credential.

**Alternatives considered**: Reuse the M365 connector's delegated access; make all members directory readers; infer SQL grants from subscription ownership. Rejected.

**Limit**: The ≤15-minute application deadline is not a guarantee of SQL token-cache or existing-session revocation. Administrator replacement removes the old designation, not independently managed database grants. Verify fresh-login behavior and record any independently retained SQL permissions/session caveats. Never report that all old SQL sessions were killed merely because the administrator changed. [S9, S12]

## 10. Adopt reused administration without resource replacement

**Decision**: Preserve managed/reused resource ownership. Managed server administrator remains Terraform-owned; reused server stays a data source while Bash explicitly reads, journals and updates only its `administrators/ActiveDirectory` child via the supported Azure API/CLI. Do not import the parent server or database, change authentication mode, or recreate registrations. Detect competing drift; resume from actual read-back state.

**Rationale**: Current reuse data sources cannot enforce the changed administrator. Azure's administrator create/update operation is the scoped control-plane interface. [S11, S13]

**Alternatives considered**: Change only `SQL_AAD_ADMIN_OBJECT_ID`; assume data-source read changes Azure; import the entire populated server; mix unmanaged writes with Terraform ownership of the same administrator. All are incomplete or unsafe.

The normal deploy wrapper owns reconciliation, not a separate undocumented portal command. Group input propagates through `common.sh`, shared variables/module, both stack root/module app settings, Node/.NET options, and profile synchronization. Preserve the authoritative selection through output write-back; do not persist a stale individual over it.

## 11. Recoverable cutover, grant provenance and concurrency

**Decision**: Use a durable transition journal, before-image, lease/fencing token, authority generation and per-plane receipts. Before the application DB is available, retain the minimal journal in the deployment's protected durable state location with exclusive locking; mirror/reconcile it into SQL once reachable. Stop if that durable location is unavailable. No token/credential is journaled.

Order: preflight → prepare compatible runtimes/schema/candidate → SQL administrator switch → member self-verification of SQL and candidate resolver on all stacks → committed authority CAS → retirement → final read-back. The single SQL administrator slot cannot provide simultaneous old/new designation; SQL switch failures require honest partial-state reporting and an authorized control-plane recovery path.

**Rationale**: Graph, ARM, SQL and application deployment do not share an atomic transaction. A journal distinguishes desired intent from actual completed changes and prevents false success or accidental restoration on rerun.

**Alternatives considered**: Retire first; auto-rollback on any error; blanket delete grants by user name; hold a SQL transaction across interactive login/Graph calls. Rejected.

Inventory/provenance identifies which global application assignments are replaced and which SQL grants deployment owns. Treat ambiguous SQL ownership as a blocking retirement item requiring explicit operator classification through the documented tool; never guess or delete independently managed permission. A rollback is a new, explicit environment selection and validated transition, not automatic fallback. Additive schemas/history remain intact.

Per-member verification includes full eligibility projection for every enumerated member and self-authenticated receipts, never impersonation. At least one live SQL/application receipt gates cutover; acceptance requires two members and a newly added third member without redeployment.

## 12. Retained baseline design

**Decision**: Keep single-tenant SPA authorization code + PKCE, one protected API and existing public clients; reject ID/Graph tokens at the product API. Keep application-managed scoped delegation, one serializable organization-access aggregate, optimistic `AuthorizationVersion`, membership-default pointer/composite FK, immutable audits, simple-mode isolation and shell-owned Stack B navigation.

**Rationale**: FR-001–FR-051 remain applicable. Ordinary users enter as validated denied pending profiles; admin-entered IDs do not stage identities. Scoped UI onboarding needs no user directory privilege. Navigation changes only after audit persistence, retains browser-session desktop preference, and uses a transient compact overlay without remounting routed content.

**Alternatives considered**: Replace the authorization model, redesign navigation, or reuse source-connector credentials. No amendment requirement justifies these changes.

## Official sources

| ID | Source and controlling fact |
| --- | --- |
| S1 | [Entra group claims](https://learn.microsoft.com/en-us/entra/identity/hybrid/connect/how-to-connect-fed-group-claims): nested semantics, app-assigned groups and emission limits. |
| S2 | [Access-token claims](https://learn.microsoft.com/en-us/entra/identity-platform/access-token-claims-reference): API token evidence, groups/overage and lifetime claims. |
| S3 | [List direct group members](https://learn.microsoft.com/en-us/graph/api/group-list-members?view=graph-rest-1.0): nontransitive listing, limited information, hidden membership and service-principal omission. |
| S4 | [List transitive members](https://learn.microsoft.com/en-us/graph/api/group-list-transitivemembers?view=graph-rest-1.0): paged, uncast object enumeration; used only as a prohibited-member veto. |
| S5 | [Graph permissions overview](https://learn.microsoft.com/en-us/graph/permissions-overview): limited-information results and permission separation. |
| S6 | [Get user](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0) and [user properties](https://learn.microsoft.com/en-us/graph/api/resources/user?view=graph-rest-1.0): explicit selection and application read permissions. |
| S7 | [Assign app roles](https://learn.microsoft.com/en-us/entra/identity-platform/howto-add-app-roles-in-apps): role assignments are separate from membership; claims do not replace application policy. |
| S8 | [Continuous access evaluation](https://learn.microsoft.com/en-us/entra/identity/conditional-access/concept-continuous-access-evaluation): do not infer custom-API/session guarantees. |
| S9 | [Azure SQL Entra overview](https://learn.microsoft.com/en-us/azure/azure-sql/database/authentication-aad-overview?view=azuresql): group authentication, implicit-user/schema and group-count limitations. |
| S10 | [Service principals with Azure SQL](https://learn.microsoft.com/en-us/azure/azure-sql/database/authentication-aad-service-principal?view=azuresql): server identity directory permissions and principal creation. |
| S11 | [Configure SQL Entra authentication](https://learn.microsoft.com/en-us/azure/azure-sql/database/authentication-aad-configure?view=azuresql): selected administrator, permissions and administrator-name collisions. |
| S12 | [Azure SQL authorization](https://learn.microsoft.com/en-us/azure/azure-sql/database/logins-create-manage?view=azuresql): SQL principals, roles and independent permissions. |
| S13 | [Server Entra administrator create/update](https://learn.microsoft.com/en-us/rest/api/sql/server-azure-ad-administrators/create-or-update?view=rest-sql-2023-08-01): narrowly scoped administrator adoption/update. |
| S14 | [List resource app-role assignments](https://learn.microsoft.com/en-us/graph/api/serviceprincipal-list-approleassignedto?view=graph-rest-1.0): application `Application.Read.All`, direct principal/resource/role fields and documented replication delays. |

## Resolved questions and residual gates

All policy choices are specified; no user clarification is required. Implementation gates: consent/licensing and complete mixed-member reads; effective-change timing under throttling; explicit human SQL credential and schema ownership; durable checkpoint/lease support; actual per-stack deployment/version convergence; provenance classification and SQL fresh-session verification. Failure blocks readiness rather than weakening membership rules or restoring an individual.
