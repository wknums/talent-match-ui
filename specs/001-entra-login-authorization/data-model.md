# Data Model: Entra Login and Authorization

**Updated**: 2026-10-30. Additive target design, not an implemented migration.
Group-derived global Admin is computed from current directory evidence and the committed configuration; it is not a personal `RoleAssignment`.

## Enumerations

### AuthenticationProvider

| Value | Meaning |
| --- | --- |
| `simple` | Existing local-development username/password identity |
| `entra` | Microsoft Entra workforce identity |

### ApplicationRole

| Stored value | Operator label | Scope |
| --- | --- | --- |
| `admin` | Admin | Application-wide management |
| `organization_admin` | Organization Admin | Management within one organization |
| `recruiter` | Recruiter | One organization and department |
| `business_panel` | Analytics Viewer | Read-only analytics within one organization or one organization/department |

### RoleAssignmentSource

| Value | Meaning |
| --- | --- |
| `group` | Persisted ordinary scoped group assignment; not a prerequisite for configured system-group Admin |
| `delegated` | Application Admin or Organization Admin grants an application-managed scoped role |
| `bootstrap` | Legacy individual-only Admin seed; cannot authorize in committed group mode |

`system_group` is an **API/computed authorization source**, not a persisted personal assignment source. One configured group binding plus current proof derives authority for every eligible member.

### RoleAssignmentStatus

| Value | Meaning |
| --- | --- |
| `active` | Assignment may authorize when all token and mapping checks also pass |
| `revoked` | Assignment cannot authorize |

## Entity: User

The existing shared `Users` table remains the user profile surface for both stacks. It is extended additively so existing local identities continue to work.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `Id` | UUID/string | Yes | Existing primary key; for Entra users, use the immutable Entra object ID |
| `AuthenticationProvider` | enum | Yes | Defaults to `simple` for existing rows |
| `EntraTenantId` | UUID | Entra only | Must equal the configured tenant |
| `EntraObjectId` | UUID | Entra only | Must equal the validated token `oid` |
| `Username` | string(100) | Yes | Login key only for simple users; display data for Entra users |
| `Role` | ApplicationRole | Simple only | Existing simple-mode authority; never an Entra authorization source |
| `FullName` | string(200) | Yes | Display data, never an authorization key |
| `Email` | string(320) | No | Display/contact data, never an authorization key |
| `PasswordHash` | string(128) | Simple only | Null for Entra users |
| `PasswordResetRequired` | boolean | Simple only | Always false for Entra users |
| `IsActive` | boolean | Yes | Local application deny switch; defaults true |
| `AuthorizationVersion` | integer | Entra only | Optimistic concurrency token; increment on authorization-relevant manual or automatic context changes, not converged retries |
| `CreatedAt` | UTC timestamp | Yes | Immutable creation time |
| `LastLogin` | UTC timestamp | No | Updated after successful authorization resolution |

### User Indexes

- Primary key on `Id`.
- Unique filtered index on (`EntraTenantId`, `EntraObjectId`) when provider is `entra`.
- Unique filtered index on `Username` when provider is `simple`.

### User Validation

- `simple` requires `PasswordHash` and forbids Entra identifiers.
- `entra` requires both Entra identifiers, requires null `PasswordHash`, and sets `PasswordResetRequired=false`.
- Email, username, and full name changes never change identity or authorization.
- An Entra user has no authoritative tenant-wide role snapshot. Ordinary authority requires valid scoped assignments; global group authority requires current evidence and the selected configuration, not a personal role record.
- A tenant-validated ordinary first sign-in may create/refresh a pending-access profile, denied until scoped onboarding. An eligible system-group member instead receives automatic transactional profile/context provisioning and computed Admin on first authorized access.
- A disabled Entra profile remains discoverable to authorized administrators but always fails protected authorization with `identity_disabled`.
- Profile upsert/automatic reconciliation never changes an existing `IsActive=false` to true. Directory-enabled status is verified separately; group membership overrides neither disablement.

## Entity: Organization

Defines a top-level application authorization boundary.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `Id` | UUID | Yes | Primary key and authorization key |
| `Name` | string(200) | Yes | Unique active display name; never used as a foreign key |
| `Status` | enum | Yes | `active` or `retired` |
| `CreatedAt` | UTC timestamp | Yes | Immutable creation time |
| `UpdatedAt` | UTC timestamp | Yes | Last change |
| `UpdatedBy` | string | Yes | Actor immutable identity |

An organization is created transactionally with its first active department. An active organization must always contain at least one active department.

## Entity: Department

Defines an organization-specific unit. A department cannot be shared with or moved to another organization.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `Id` | UUID | Yes | Primary key |
| `OrganizationId` | UUID | Yes | Immutable foreign key to `Organizations.Id` |
| `Name` | string(100) | Yes | Unique among active departments in the same organization |
| `Status` | enum | Yes | `active` or `retired` |
| `CreatedAt` | UTC timestamp | Yes | Immutable creation time |
| `UpdatedAt` | UTC timestamp | Yes | Last change |
| `UpdatedBy` | string | Yes | Actor immutable identity |

## Entity: OrganizationMembership

Registers a user in an organization independently of role.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `Id` | UUID | Yes | Primary key |
| `UserId` | UUID/string | Yes | Foreign key to `Users.Id` |
| `OrganizationId` | UUID | Yes | Foreign key to active organization |
| `DefaultDepartmentMembershipId` | UUID | Active only | Composite reference to one `DepartmentMembership` for this user and organization |
| `Status` | enum | Yes | `active` or `revoked` |
| `EffectiveAt` | UTC timestamp | Yes | Activation time |
| `RevokedAt` | UTC timestamp | Revoked only | Required when revoked |
| `UpdatedBy` | string | Yes | Actor immutable identity |

At most one active membership exists per (`UserId`, `OrganizationId`). Every active organization membership must have at least one active `DepartmentMembership` for that user in the same organization and exactly one valid default pointer. The pointer is nullable in storage only for migration staging and revoked history. Activation, default replacement, and revocation enforce the active invariant transactionally.

## Entity: DepartmentMembership

Registers a user in a department under one of the user's organizations.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `Id` | UUID | Yes | Primary key |
| `UserId` | UUID/string | Yes | Foreign key to `Users.Id` |
| `OrganizationId` | UUID | Yes | Must match active organization membership and department parent |
| `DepartmentId` | UUID | Yes | Foreign key to active department |
| `Status` | enum | Yes | `active` or `revoked` |
| `EffectiveAt` | UTC timestamp | Yes | Activation time |
| `RevokedAt` | UTC timestamp | Revoked only | Required when revoked |
| `UpdatedBy` | string | Yes | Actor immutable identity |

At most one active membership exists per (`UserId`, `DepartmentId`). A composite (`DepartmentId`, `OrganizationId`) reference prevents cross-organization membership.

### Explicit Default Constraints

- Add a candidate key on `DepartmentMembership (Id, UserId, OrganizationId)`.
- Add a composite foreign key from `OrganizationMembership (DefaultDepartmentMembershipId, UserId, OrganizationId)` to that candidate key with restricted deletion.
- A service-level invariant requires the referenced department membership and its department to be active whenever the organization membership is active; ordinary Azure SQL and SQLite foreign keys cannot express current status across rows.
- Changing a default updates one organization-membership pointer and never creates a membership, assignment, or authorization.
- Revoking a non-default department membership does not change the default. Revoking the default requires a replacement in the same transaction unless the entire organization membership is revoked.

## Entity: RoleGroupMapping

Maps one tenant-local security group to an application role and business scope.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `Id` | UUID | Yes | Primary key |
| `TenantId` | UUID | Yes | Must equal configured tenant |
| `GroupObjectId` | UUID | Yes | Immutable Entra security-group object ID |
| `Role` | ApplicationRole | Yes | Must match the app role assigned to this group |
| `OrganizationId` | UUID | Conditional | Required for every role except application-wide `admin` |
| `DepartmentId` | UUID | Conditional | Required for recruiter; optional for Analytics Viewer |
| `Enabled` | boolean | Yes | Disabled mappings deny all dependent assignments |
| `Purpose` | enum | Yes | `scoped` or `system_admin`; only the committed selected system mapping can derive global Admin |
| `CreatedAt` | UTC timestamp | Yes | Immutable creation time |
| `UpdatedAt` | UTC timestamp | Yes | Last configuration change |
| `UpdatedBy` | string | Yes | Immutable Entra actor key or deployment identity |

### RoleGroupMapping Indexes and Validation

- Unique index on (`TenantId`, `GroupObjectId`).
- `admin` requires empty organization and department. In group mode, only the mapping referenced by the committed system configuration is usable; older global mappings are suppressed and retired.
- `organization_admin` requires an active organization and forbids department scope.
- `recruiter` requires an active organization and one active department owned by that organization.
- `business_panel` requires an active organization and permits optional department scope owned by that organization.
- Group IDs are compared as normalized UUIDs; group display names are never accepted for authorization.
- Disabling a mapping is fail-closed and does not delete assignment history.

## Entity: RoleAssignment

Represents persisted ordinary scoped authority or a legacy individual bootstrap. It is not required for system-group Admin and cannot preserve that authority after membership removal.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `Id` | UUID | Yes | Primary key |
| `UserId` | UUID/string | Yes | Foreign key to `Users.Id` |
| `TenantId` | UUID | Yes | Must match user and configured tenant |
| `UserObjectId` | UUID | Yes | Must match user and token `oid` |
| `Role` | ApplicationRole | Yes | Source-specific validation; ordinary mapped roles agree with mapping, delegated roles need no token role |
| `OrganizationId` | UUID | Conditional | Required for ordinary scoped roles; null for historical global/legacy bootstrap rows |
| `DepartmentId` | UUID | Conditional | Copied immutable scope from mapping when present |
| `RoleGroupMappingId` | UUID | Group only | Foreign key to enabled mapping; null for delegated/bootstrap |
| `Source` | RoleAssignmentSource | Yes | `group`, `delegated`, or `bootstrap` |
| `Status` | RoleAssignmentStatus | Yes | `active` or `revoked` |
| `EffectiveAt` | UTC timestamp | Yes | Activation time |
| `RevokedAt` | UTC timestamp | Revoked only | Required when status is revoked |
| `CreatedAt` | UTC timestamp | Yes | First creation time |
| `UpdatedAt` | UTC timestamp | Yes | Last transition time |
| `UpdatedBy` | string | Yes | Actor immutable identity or deployment identity |
| `ManagementSource` | enum/string | Yes after adoption | `deployment`, `application`, or `independent`; provenance, never an authority shortcut |
| `ManagedTransitionId` | UUID | No | Transition that created/adopted/retired this grant; preserve historical attribution |

### RoleAssignment Indexes and Validation

- For `group` assignments only, at most one active assignment per (`TenantId`, `UserObjectId`, `RoleGroupMappingId`), filtered to active rows with a non-null mapping. Delegated and bootstrap assignments with null mappings are excluded from this uniqueness rule.
- For `delegated` assignments only, at most one active assignment per (`TenantId`, `UserObjectId`, `Role`, `OrganizationId`, `DepartmentId`). Different organizations, departments, or roles remain independent valid grants for the same user. A null department denotes one organization-wide scope, not a distinct value on each insertion; Azure SQL, SQLite, and EF mappings MUST enforce equivalent duplicate-scope rejection.
- Repeated requests converge using the corresponding source-specific active key above rather than a universal mapping or scope key. Revoked assignment history is outside active uniqueness constraints and MUST remain preserved.
- `group` requires `RoleGroupMappingId`, and role/tenant must equal the referenced mapping.
- `delegated` requires null `RoleGroupMappingId`, a non-global organization scope, required memberships, and an actor authorized to grant that role in the organization.
- Scoped group assignments require active organization membership; department-scoped assignments also require active membership in the mapped department.
- `bootstrap` requires null mapping and scope IDs, role `admin`, and the configured individual object ID in committed individual mode only.
- A user cannot activate an assignment when `Users.IsActive=false`.
- Assignment rows are revoked, never deleted, so history remains auditable.
- In group mode, every old personal/global Admin row is ignored regardless of source/status/token claims; retirement revokes those rows without deleting scoped grants.
- Do not insert `system_group` personal rows. A historical projection or audit event cannot become a grant.

## Logical Model: EntraAccessAggregate

The aggregate is returned by access-management search/detail and mutation operations. It is assembled from persisted entities and is not a separate table.

| Field | Type | Rules |
| --- | --- | --- |
| `objectId` | UUID | Immutable target identity in the configured tenant |
| `username`, `fullName`, `email` | display fields | Presentation only; updates do not change identity |
| `isActive` | boolean | Application-wide activation state; only application Admin may change globally |
| `authorizationVersion` | integer | Required as `expectedVersion` for mutations |
| `organizations` | array | Only organization scopes visible to the actor |
| `organizations[].organizationId` | UUID | Immutable application scope |
| `organizations[].status` | enum | `active` or `revoked` |
| `organizations[].departmentIds` | UUID array | Complete active department-membership set in that organization |
| `organizations[].defaultDepartmentId` | UUID | Exactly one member of `departmentIds` while active |
| `organizations[].roleAssignments` | array | Complete delegated role set managed by the aggregate command; group/bootstrap rows are read-only |

### Logical Model: PutOrganizationAccessRequest

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `expectedVersion` | integer | Yes | `409` when stale unless the desired result already exists |
| `profile` | object | Yes | Presentation fields only; immutable tenant/object IDs come from the path/configuration |
| `membership.status` | enum | Yes | `active` or `revoked` |
| `membership.departmentIds` | UUID array | Active only | Non-empty, unique, and all owned by the path organization |
| `membership.defaultDepartmentId` | UUID | Active only | Must occur in `departmentIds` |
| `roleAssignments` | array | Yes | Complete desired delegated assignments for the path organization; excludes global Admin |

The configured tenant is never request data. One command changes one target organization only and preserves unrelated organizations, group assignments, and bootstrap assignments.

## Existing Entity: Job

Jobs are migrated from free-text scope to normalized authorization keys.

| Field | Type | Required | Rules |
| --- | --- | --- | --- |
| `OrganizationId` | UUID | Yes | Foreign key to active organization |
| `DepartmentId` | UUID | Yes | Composite foreign key with `OrganizationId`; department must belong to organization |

Existing `Organisation` and `Department` text values remain display/backfill inputs during migration only. New and updated jobs resolve and persist IDs, and invalid or ambiguous pairs are rejected.

## Computed Model: AuthorizationContext

Returned by `/api/auth/me` and attached to protected server requests after successful resolution. It is not persisted as a separate table.

| Field | Source |
| --- | --- |
| `userId` | `Users.Id` |
| `tenantId` | Validated access-token `tid` |
| `objectId` | Validated access-token `oid` |
| `username`, `fullName`, `email` | User display profile |
| `globalRole` | `admin` for current eligible selected-group proof, or valid legacy individual bootstrap in individual mode; otherwise null |
| `memberships` | Active organizations and their active departments |
| `memberships[].defaultDepartmentId` | Explicit active default selected for that organization |
| `authorizations` | Valid persisted scoped authorizations plus one synthetic global `system_group` authorization when eligible; it has null organization/department |
| `authorizationVersion` | Current optimistic version of the Entra access aggregate |
| `administrationMode` | Committed `group` or `individual` mode |
| `authorityVersion` | Current shared configuration generation; checked on every protected operation |
| `adminEntitlement` | Null, or safe source/evaluation/expiry metadata; never raw directory membership or bearer evidence |
| `tokenIssuedAt` | Access-token `iat` |
| `refreshRequiredAt` | Earliest token freshness boundary or directory evidence expiry; never sliding |

### Authorization Resolution Invariants

An Entra request is authorized only when all conditions hold:

1. Signature, issuer, audience, tenant, authorized client, delegated scope, lifetime, and maximum token age validate.
2. `oid` is present and identifies an active Entra `User` in the configured tenant.
3. Optional `roles` contain only supported values. In group mode, a direct/historical `admin` claim is not authority.
4. Either current selected-group global proof exists or at least one independent valid scoped/legacy assignment applies. There is no personal SQL-role prerequisite for a system-group member.
5. Group-global evidence is complete, direct-user-only, fresh and bound to the committed configuration. Ordinary scoped group assignments satisfy their own source checks.
6. For legacy `bootstrap`, committed mode is individual, object ID matches the selected enabled individual and required personal context exists.
7. Every scoped assignment has the required active organization and department memberships.
8. Every active organization membership has a valid explicit default pointing to one of its active department memberships; this validation never grants authority.
9. The requested job/action has a valid organization/department pair and is satisfied by global Admin or an applicable scoped assignment. Global Admin is not restricted to personal memberships.
10. If multiple assignments apply, the highest role in the hierarchy is used only inside that exact scope; assignments never broaden access into another organization.

Failure of required proof produces no partial privileged context. Loss of group Admin does not invalidate independently valid scoped authority. Local disablement denies every role. Expired/partial/unreadable directory evidence cannot renew an allow; safe denial includes a correlation ID and next action.

## Entity: SystemAdministrationConfiguration

Exactly one committed row per environment/tenant/SQL-target key. A desired environment setting and a pending candidate are not automatically committed authority.

| Field | Type | Rules |
| --- | --- | --- |
| `Id`, `EnvironmentKey` | UUID / opaque key | Unique environment target, never a client-selected tenant override |
| `TenantId`, `SqlTargetKey` | UUID / opaque key | Bound to declared environment and selected server/database |
| `Mode` | enum | `group` or `individual` |
| `GroupObjectId` | UUID/null | Required only in group mode |
| `LegacyIndividualObjectId` | UUID/null | Authoritative only in individual mode; retained history never enables fallback |
| `SystemRoleGroupMappingId` | UUID/null | Group mode references exact enabled global Admin mapping |
| `InitialOrganizationId`, `InitialDepartmentId` | UUID | Active same-organization pair for automatic initial context |
| `AuthorityVersion` | integer | Monotonic CAS generation; each request checks committed version |
| `CommittedTransitionId`, `CommittedAt`, `CommittedBy` | UUID/time/actor | Immutable audit linkage |

Uniqueness: one committed configuration per target; one selected global mapping; mode-dependent principal nullability and initial department composite FK. SQLite uses equivalent constraints/CAS transactions. No interactive group “User” row is created.

## Computed Model: DirectoryAdministrationEvidence

| Field | Type | Rules |
| --- | --- | --- |
| `TenantId`, `GroupObjectId`, `AuthorityVersion` | key | Configured target/generation only |
| `CollectionStartedAt`, `CollectedAt`, `ExpiresAt` | UTC | Expiry ≤ collection start + 5 minutes, including pagination time |
| `DirectMemberObjectIds`, `EligibleUserObjectIds` | transient sets | All pages; only enabled workforce direct users qualify |
| `CompositionValidated`, `Complete` | boolean | Every direct type checked; transitive set used only as prohibited-type/completeness veto |
| `ActorObjectId`, `AccountEnabled`, `UserType` | transient proof | Explicitly selected non-null properties; actor in eligible set |
| `FailureCode`, `CorrelationId` | safe metadata | Partial/null/permission/race/overage-resolution failure denies |

No reusable token/raw claim set is stored in this model or returned to clients. A cache entry is not authority after expiry/version change and cannot be extended by use, restart, failure or a new API token.

## Entity: AdministrationTransition

| Field | Type | Rules |
| --- | --- | --- |
| `Id`, `TargetKey`, `DesiredFingerprint` | UUID/key/hash | Idempotency key binds exact environment, SQL target and desired selection |
| `PriorConfiguration`, `CandidateConfiguration` | versioned descriptors | Before-image and validated intended principal/context; no credentials |
| `Phase` | enum | `preflight`, `prepared`, `sql_switched`, `replacement_verified`, `authority_committed`, `retiring`, `complete`, `failed`, `rollback_pending`, `rolled_back` |
| `CommittedVersion`, `CandidateVersion` | integer | Prevent stale candidate promotion |
| `LeaseOwner`, `LeaseExpiresAt`, `FencingToken` | key/time/integer | One live transition per target; stale owner cannot write/commit |
| `SupersedesTransitionId`, `SupersededByTransitionId`, `SupersededAt` | nullable UUID/UTC | Exact linked, audited explicit rollback handoff; old failed candidate/history are immutable and cannot resume |
| `ExternalOperations` | checkpoint records | Intent, operation ID, read-back state/hash, completed/incomplete result per plane |
| `PriorSqlAdministrator`, `GrantInventory` | provenance descriptors | Exact prior selection/settings and deployment-owned grant identities |
| `VerificationReceipts` | child references | Candidate-bound actor/stack/SQL proof with timestamps and expiry |
| `StartedAt`, `UpdatedAt`, `ActorId`, `CorrelationId`, `FailureCode` | metadata | Immutable event history with current checkpoint |

Before SQL is reachable, keep the same minimal journal durably in protected deployment state; link/mirror to SQL once available. Fenced durable locking must exist before side effects. One active transition per target; retry with same desired fingerprint resumes, while a changed selection requires an explicit new transition. Journal and live external state are reconciled on resume.

Failed transitions retain the active-target slot until an explicitly selected rollback
atomically supersedes the exact failed transition. Under the current valid target
lease/fence, the repository checks its immutable fingerprint, candidate version,
abandoned fence, target and committed-version CAS, marks only that row superseded,
inserts the new `rollback_pending` transition and appends audits in one serializable
transaction. The unique active-target index still includes ordinary failed rows;
only explicitly superseded history is excluded. Audit/insert failure releases
nothing. Superseded rows remain **failed**, not `complete` or `rolled_back`; their
receipts, operations, before-images and provenance remain intact. They cannot
acquire a lease, checkpoint, add proof or promote.

The protected journal reserves the exact pending handoff before repository
supersession and activates the replacement pointer only after reading SQL's
acknowledgement. Higher-fence recovery reconciles crashes on either side of that
acknowledgement without creating another replacement. Preserve both the requested
prior descriptor and the actual observed committed descriptor if promotion raced
with handoff. New candidate version is
`max(actual committed version + 1, abandoned candidate version + 1)`; version gaps
are intentional. Target fencing is monotonic across transitions, not reset to one.
The replacement has an empty receipt/operation set and requires fresh, matching
actor/mode/SQL/all-included-runtime proof. Superseding a failed cleanup does not
revoke still-committed application authority before the replacement CAS.

### VerificationReceipt and ManagedGrantProvenance

Individual directory proof additionally binds configured API service-principal resource
ID and enabled Admin app-role ID to the exact direct `User` principal in complete
`appRoleAssignedTo` results. The selected runtime reader uses the explicitly approved
application `Application.Read.All`, not Directory.Read.All or operator attestation.
Replication delays do not extend proof expiry or permit instantaneous guarantees.

Receipts bind transition/candidate version and its server-selected mode/principal, verifier tenant/object ID, mode-specific directory evidence interval, local enabled state, stack runtime/version and full capability-inventory result, SQL target/admin ID and bootstrap result, verified/expiry time and audit reference. Group candidates require complete current eligible direct-membership proof. Explicit individual candidates require the exact configured enabled workforce user, enabled direct Admin app-role assignment and `admin` claim, valid candidate-bound active bootstrap assignment and required personal context; prior-group membership is not required. Both modes deny an explicitly disabled application identity. Directory proof expires no later than five minutes after collection starts; receipts cannot outlive it or substitute across modes/candidates. Results are server/operator-established, not arbitrary client booleans. At least one selected actor's live SQL plus all-included-stack application verification gates promotion; group acceptance exercises two members. Do not retain tokens.

Grant provenance binds principal object ID/SID, resource, role/permission, management source, originating/adopting/retiring transition and before/after state. Unknown historic SQL ownership blocks that retirement item pending explicit classification; it never licenses deleting independent permissions. Preserve append-only history.

Grant drift observations are append-only and do not rewrite the original inventory.
Reviewed classifications bind the latest exact observed grant/scope hash; an absent,
changed or reintroduced grant requires current review. Observation after an ambiguous
crash is not evidence that the deployment created a grant. Acknowledged creation
and exact immutable-ID readback are required before recording deployment ownership.

Candidate APIs produce application-only receipts (`productionAuthorityGranted=false`).
Members use their own registered application sessions on every included runtime;
operator tooling consumes persisted receipt/audit references, never another
member's token or an Azure-CLI API bearer outside the existing client allowlist.
After CAS, ordinary protected `/api/auth/me` emits server-derived committed
generation/principal/target/runtime/inventory/expiry audit metadata. Final readback
uses these current normal-session events plus independently refreshed self-SQL
proof; it never reopens the candidate authorization exception after promotion.

### Transition and automatic-context invariants

- Candidate preparation grants no production business authority. Required individual-mode grants may be restored with provenance for candidate verification, but cannot authorize against committed group mode. Evaluate the candidate only in the narrow verification use case; ordinary routes use committed configuration. The old committed application path is not retired before replacement verification; promotion atomically changes the sole authority generation.
- SQL's single administrator slot can change before application promotion. A partial failure is recorded, never represented as two simultaneous SQL administrators or automatic rollback.
- External side effects are not inside an EF/SQL transaction. Obtain fresh directory evidence first; inside the serializable personal-context transaction recheck user disablement, evidence expiry, configuration version and optimistic versions. Retry on races, never reactivate a disabled user.
- Unique identity/membership/default constraints plus deterministic locking make concurrent first access converge. Preserve a valid existing default. Create missing required initial context from the committed configuration; corrupt/irreconcilable existing scope data fails validation, not arbitrary default inference.
- Promotion/retirement increments generation and invalidates caches; obsolete global grants cannot authorize even if external cleanup later fails. Preserve grants required by the newly committed mode/principal; legacy Admin rows remain non-authoritative in group mode.
- Rollback is a new explicitly selected, validated transition with fresh mode-specific proof, including an individual outside the prior group. Interrupted rollback reacquires fencing and refreshes receipts without early promotion or automatic fallback; it does not delete additive schema, data or history.

## Existing Entity: ProcessingEvent

Reuse the shared immutable audit stream. Required authorization actions are:

- `auth.login.succeeded`
- `auth.login.denied`
- `auth.logout`
- `auth.token.stale`
- `auth.role.missing`
- `auth.role.conflict`
- `auth.scope.unmapped`
- `auth.membership.activated`
- `auth.membership.revoked`
- `auth.assignment.activated`
- `auth.assignment.revoked`
- `auth.access.onboarded`
- `auth.access.updated`
- `auth.access.disabled`
- `auth.access.reactivated`
- `auth.access.failed`
- `auth.organization.changed`
- `auth.department.changed`
- `auth.seed.checked`
- `auth.seed.applied`
- `auth.seed.failed`
- `auth.admin.group.denied`
- `auth.admin.context.provisioned`
- `auth.admin.configuration.changed`
- `auth.admin.transition.checkpoint`
- `auth.admin.transition.failed`
- `auth.admin.authority.retired`
- `auth.admin.recovery`
- `navigation.sidebar.collapsed`
- `navigation.sidebar.expanded`

Access-management audit details contain actor and target tenant/object IDs, affected organization/department/default/role IDs, requested action, resulting authorization version when successful, result/reason code, and correlation ID. One success outcome is inserted in the aggregate transaction; one failure outcome is inserted after rollback. Navigation audit details contain the authenticated actor, requested collapsed/expanded state, correlation ID, timestamp, and success result; the client does not change or persist navigation state until that immutable outcome succeeds. Audit records never contain access tokens, refresh tokens, credentials, or complete raw claim sets.

## Relationships

```text
User 1 ─────── 0..* RoleAssignment
User 1 ─────── 1..* OrganizationMembership
User 1 ─────── 1..* DepartmentMembership
Organization 1 ─────── 1..* Department
Organization 1 ─────── 0..* OrganizationMembership
Department 1 ─────── 0..* DepartmentMembership
OrganizationMembership 1 ─────── 1 default DepartmentMembership (while active)
Organization/Department 1 ─────── 0..* Job
RoleGroupMapping 1 ─────── 0..* RoleAssignment (group source only)
User/Membership/RoleAssignment/RoleGroupMapping 1 ─────── 0..* ProcessingEvent (logical audit link)
```

## State Transitions

### Role Assignment

```text
absent ──activate after Entra success──> active
active ──documented revoke starts──────> revoked
revoked ──documented reassign succeeds─> active
```

- New ordinary scoped group-sourced assignment: ensure organization/department membership, Entra group membership, and app-role assignment first, then activate the SQL assignment. This is not the system-group Admin path.
- New delegated assignment: validate the tenant-verified profile, actor authority, and memberships, then activate the audited SQL assignment without Microsoft Graph mutation.
- Ordinary scoped group revocation: revoke the targeted SQL assignment first, then remove only the corresponding scoped Entra group membership; retain unrelated scopes/memberships. System-group Admin ends through current membership/configuration/disablement, not a personal assignment transition.
- Delegated revocation: revoke only the targeted SQL assignment and retain unrelated scopes and memberships.
- Role change: revoke the old assignment, complete source-specific group changes when applicable, then activate the replacement assignment.
- Partial failures remain denied. Rerunning the operation converges by idempotency key.

### Role Group Mapping

```text
enabled ──disable──> disabled
disabled ──enable──> enabled
```

Mapping disablement immediately denies all dependent assignments. Mapping scope IDs are immutable; changing scope creates a new mapping and revokes the old mapping's assignments.

### Organization and Department

- Create an organization and its first department in one transaction.
- Retire a department only when it is not the organization's last active department and no active job, membership, mapping, or assignment references it.
- Departments cannot be reparented. A replacement department is created in the target organization and references are explicitly migrated before retirement.
- Organization Admin operations require a matching active `organization_admin` assignment for the target organization and cannot create global Admin assignments.

### Entra Access Aggregate

```text
pending profile ──atomic onboarding──> active scoped access
active scoped access ──scope update──> active scoped access (version + 1)
active scoped access ──global disable──> disabled profile
disabled profile ──reactivate + valid scope──> active scoped access
active organization membership ──revoke scope──> revoked organization membership
```

- Onboard/reactivate: create or activate department memberships first, then publish the active organization membership with an explicit default and delegated assignments in the same transaction.
- Add department: leave the default unchanged unless the request explicitly selects the new department.
- Change default: validate the target membership and update one pointer.
- Remove default department: require a replacement in the same transaction unless revoking the organization membership.
- Retire department: require valid replacement defaults for every active organization membership that points to it before retirement.
- Revoke organization membership: revoke that organization's department memberships and delegated assignments together; preserve unrelated organizations and immutable history.
- Reactivate organization membership: require an explicit currently active default; never reuse a stale pointer silently.
- Repeated equivalent commands converge. A divergent stale command returns `409` and leaves the aggregate unchanged.

## Session Model: Stack B NavigationShellState

This state is browser-session presentation data and is not stored in the shared database or authorization context.

| Field | Lifetime | Rules |
| --- | --- | --- |
| `desktopCollapsed` | Current browser tab/session | Persist in `sessionStorage`; restore across routes and same-tab reloads |
| `compactOverlayOpen` | Current rendered shell | Never persist; close on route change, backdrop, Escape, or compact/desktop transition |
| `isCompact` | Current viewport | Derived from the shell breakpoint; does not change authorization or route |

The routed body remains mounted while these fields change so unsaved component input and route state are preserved.

### Navigation Audit Contract

| Field | Type | Rules |
| --- | --- | --- |
| `action` | enum | `collapse` or `expand` |
| `correlationId` | UUID | Generated once by the client and returned unchanged |
| `requestedAt` | timestamp | UTC request time |
| `actorObjectId` | UUID | Server-derived from the validated token; never accepted from request data |
| `recordedAt` | timestamp | Server timestamp for the immutable audit outcome |

The audit endpoint authenticates the actor, derives immutable actor identity from the token, and appends exactly one `navigation.sidebar.collapsed` or `navigation.sidebar.expanded` outcome. The client updates `desktopCollapsed` or `compactOverlayOpen` and writes `sessionStorage` only after a successful response with the matching correlation ID. Timeout or failure leaves state and preference unchanged and produces a visible retryable notification.

## Migration and Backfill

1. Add missing nullable Entra fields, provider, activation and version columns only through guarded additive migrations. Preserve existing provider, identifiers, explicit disablement and versions on populated installations.
2. Only previously local rows lacking provider metadata receive the initial `simple` backfill. Never reset existing `IsActive=false` or convert already Entra-linked rows to simple on rerun.
3. Make `PasswordHash` nullable only after the provider constraint exists.
4. Replace the global username unique index with a simple-provider filtered unique index.
5. Create `Organizations`, `Departments`, `OrganizationMemberships`, `DepartmentMemberships`, `RoleGroupMappings`, and `RoleAssignments` with equivalent Azure SQL and SQLite definitions.
6. Normalize distinct existing job organization/department text pairs. Stop migration for blank or ambiguous pairs; do not guess parentage.
7. Add `OrganizationId` and `DepartmentId` to `Jobs`, backfill only validated pairs, then enforce the composite foreign key and required fields.
8. Add nullable `DefaultDepartmentMembershipId` and the department-membership candidate key. Backfill active organization memberships only when exactly one valid active department membership exists; stop readiness for zero or multiple candidates and require explicit operator selection.
9. After backfill validation, add the composite default foreign key and enforce the active aggregate invariant in both persistence implementations. Existing SQLite databases use a guarded table rebuild where required.
10. Add matching EF Core entities/migration and Stack A repositories; retain guarded SQL schema updates for shared bootstrap.
11. Do not convert existing simple users into Entra identities. Ordinary validated Entra sign-in creates a pending profile; verified system-group first access automatically converges required personal context without a manual aggregate command or personal Admin assignment.
12. Add configuration, transition, receipt/provenance and mapping-purpose structures with equivalent SQL/SQLite uniqueness, lease/version and referential-integrity rules; include EF migration/readiness checks and Stack A `StorageProvider` wiring.
13. Inventory legacy global application/SQL grants before transition, stage a candidate, verify replacement access, commit generation, then revoke only replaced application authority and obsolete deployment-owned SQL grants. Preserve workloads/scoped roles/independent permissions.
14. Qualify bootstrap/migration schema explicitly and use `AUTHORIZATION dbo` for group-member DDL; do not require pre-created individual SQL users. Validate fresh SQL connections independently of application readiness.
