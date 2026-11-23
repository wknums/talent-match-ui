# Authorization Operator and Deployment Contract

**Updated**: 2026-10-30. This is the target contract for future implementation, not a claim that the current scripts support the amendment.

## Shared safety and selection

Every command loads the one active environment file through `infra/scripts/lib/common.sh`, validates both `AZURE_TENANT_ID` and `AZURE_SUBSCRIPTION_ID` against the active CLI context **before discovery or mutation**, disables tracing, and never silently switches context. Values, credentials and reusable tokens are not printed.

| Input | Meaning |
| --- | --- |
| `APP_AUTH_MODE` | `entra` for these flows; local simple mode is not recovery. |
| `ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID` | One selected group. Nonblank must be a valid normalized object ID and validated group; invalid populated input fails, never falls back. |
| `ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID` | Enabled individual only, selected only if the group input is blank. It must not be interpreted as a group. |
| `ENTRA_API_APP_CLIENT_ID`, `ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID`, `ENTRA_ADMIN_APP_ROLE_ID` | Existing protected API and enabled Admin app role. |
| `ENTRA_STACK_A_CLIENT_ID`, `ENTRA_STACK_B_CLIENT_ID` | Existing included public clients; retain redirects and scoped-role bindings. |
| `SQL_RG`, `SQL_SERVER_NAME`, `SQL_DATABASE_NAME` | Explicit selected SQL target; derive no unrelated server authority. |
| `SQL_AAD_ADMIN_OBJECT_ID`, `SQL_AAD_ADMIN_LOGIN` | Existing SQL inputs; group selection determines desired administrator ID and validated display label, never a conflicting old individual value. Compare authority by ID, not label. |
| `ENTRA_BOOTSTRAP_ORGANIZATION_NAME`, `ENTRA_BOOTSTRAP_DEPARTMENT_NAME` | Explicit initial context; resolve to stable persisted IDs, not a per-user scope ceiling. |
| `ENTRA_ADMIN_ENVIRONMENT_KEY`, `ENTRA_ADMIN_SQL_TARGET_KEY` | Stable target binding for the durable SQL deployment journal in the existing selected database. No Blob URL or disposable local file. |

Use the existing target/reuse controls. `AZ_SQL_REUSE=TRUE` and `ENTRA_REUSE=TRUE` do not mean “skip administration reconciliation.” No real profile or environment template is edited by this planning workflow.

### Permission preflight

| Actor/purpose | Required authority; not implied by product Admin |
| --- | --- |
| Deployment operator | Declared tenant/subscription; target server administrator child read/write, relevant deployment permissions, readable target resources, protected state/lock access. No subscription-wide role is required merely to be an application user. |
| Directory deployment/consent operator | User reads, plus group-membership reads when group mode is selected; API/client manifest and enterprise-app assignment management with approved ownership/Graph permissions; authority to grant runtime Graph application-read consent and approved group-assignment licensing. May be a different operator. |
| Product verification runtime(s) | Application `GroupMember.Read.All` + `User.Read.All` + `Application.Read.All`, selected runtime identities only, read only. The last permission proves direct individual Admin binding through complete resource `appRoleAssignedTo` pages and enabled role metadata. No directory write, ordinary-user/Organization Admin/source-identity grant or source-content authority. Design approval does not authorize live grants/consent. |
| SQL server directory-resolution identity | Only Graph reads needed to resolve supported external principal types; keep separate from runtime product verification. Do not blanket-assign Directory Readers. |
| Human bootstrap verifier | Enabled direct workforce member for group mode, or the exact selected enabled workforce individual for individual mode; interactive login as self, SQL network path and fresh token. Group mode requires no personal Admin/SQL role record. |
| Ordinary user/Organization Admin | Product sign-in and scoped roles only; no SQL ownership, Azure RBAC or directory-read grant. |

Read users with Graph `GET /users/{id}?$select=id,accountEnabled,userType,userPrincipalName,displayName,mail`. Fix `manage-entra-role.sh::validate_user`: `az ad user show --query accountEnabled` does not retrieve a nondefault property. Missing/null eligibility fields fail with a permission/projection diagnostic, not a guessed eligibility result.

## Normal deployment is the migration entry point

```text
./infra/scripts/deploy.sh <env-file> <tf-environment> plan|apply <target>
```

Keep the existing positional signature and target validation. `plan` is a read-only administration preflight/report; it does not switch SQL admin, grant roles, seed, retire authority or mark readiness. `apply` orchestrates the following phases in addition to the existing normal infrastructure/application packaging flow.

For initial managed SQL, authoritative absence and the explicit creation opt-in
permit a SQL/network-only creation/no-op plan in the existing shared Terraform
workspace. Persist SQL coordinates before connecting to the SQL journal. Shared
identity creation then runs under that journal, persists generated IDs and is
followed by full preflight. Authorization failures or ambiguous discovery are
not absence; no existing SQL administrator, deleted managed resource or prior
application authority may be silently replaced. Fresh `plan` reports required
bootstrap stages without Terraform initialization or writes.

For a partial target with unchanged committed and SQL administration, the
deployment-only path may update selected runtimes without probing or updating
unselected runtimes. It returns `scope: "selected-runtime-deployment"`, the exact
`deployedStacks`, deployment-scoped `ready: true` and
`administrationReady: false`. It does not change the committed authority version,
switch SQL administration, retire grants or certify a global migration.

With explicit `ENTRA_GRANT_RUNTIME_READER_CONSENT=TRUE`, preflight may report
missing selected runtime reads as incomplete rather than reject the inventory.
Only the fenced prepare stage may create the exact approved missing Graph
assignments. Before stack changes it must verify the live assignments, their
Terraform ownership and per-stack principal/client IDs; ambiguous partial
results stop for reconciliation. Existing independently managed assignments
must not be duplicated or deleted by changing the opt-in.

### Durable state/checkpoint contract

Journal fields: transition ID, environment/tenant/subscription/SQL target key, desired-configuration fingerprint, prior/candidate principal descriptors, prior administrator settings, committed/candidate authority versions, phase, lease owner/expiry/fencing token, started/updated timestamps, external operation IDs and before/after hashes, exact deployment-owned grant inventory, member receipt metadata, included-stack versions, incomplete actions and safe recovery code. **No tokens, passwords or full claims.**

Store the journal in `talentmatch_deployment.AdministrationDeploymentJournals` in the selected application SQL database; mirror/link it to the application SQL transition record. Use SQL-server-time leases and conditional versions to fence simultaneous operators across processes/hosts. The initial target requires database-owner setup; ordinary runtime identities must be denied access to the deployment schema. SQL transitions use uniqueness and compare-and-swap versions as well. A new database is created first through the narrowly scoped, explicitly approved SQL foundation phase; all subsequent administration effects require the journal. Terraform's separate root locks alone do not serialize the entire multi-plane transition. Existing Blob-backed history requires a reviewed migration without resetting fences; no automatic import or local fallback.

Before every external side effect, validate lease/fence and record intent; after it, read back and checkpoint actual state. A crash between operation and checkpoint is recovered by reading the actual Graph/ARM/SQL state, not repeating an assumed non-idempotent operation. Do not trust a stale checkpoint over current state.

The protected SQL deployment journal reserves an explicit failed-candidate handoff before
application-transition supersession and activates the replacement only after exact SQL acknowledgement.
SQL/SQLite/EF atomically link the exact failed row to its replacement, create the
new `rollback_pending` row and append audits under the current target lease/fence
and committed-version CAS. `supersedesTransitionId`, `supersededByTransitionId` and
`supersededAt` preserve the relationship. Failed rows remain active until this
handoff; superseded history remains **failed**, never falsely complete/rolled back.
No row is deleted or immutable candidate rewritten. Stale owners/candidates/receipts
cannot resume or promote. Replacement versions exceed both committed and abandoned
candidate versions; skipped version numbers are valid. Target fences never reset.

| Phase | Required outcome / interruption behavior |
| --- | --- |
| `preflight` | Verify context, target/reuse inventory, selected principal and mode-specific eligibility (group composition and ≥1 eligible member, or the exact enabled workforce individual), app bindings/licensing/consent, runtime readers, network and required operator permissions. Capture prior committed authority, SQL designation and grant provenance. Failure changes no authority. |
| `prepared` | Compatible additive schema and runtimes on every included stack; pending candidate configuration; reconcile group app-role/manifest evidence or restore only the selected individual's required direct Admin app-role/bootstrap prerequisites with provenance. Preserve last committed application authority until verified promotion; restored individual grants cannot authorize against a committed group configuration. No candidate business-API privilege. |
| `sql_switched` | Read/update/read the single server Entra-admin slot. Managed: Terraform owns administrator block. Reused: Bash owns only the administrator child using supported Azure CLI/REST; no parent import or resource recreation. Preserve auth-only settings and workloads. |
| `replacement_verified` | Eligible direct member(s), or the exact selected individual, authenticate as self. Fresh SQL connection proves matching selected SQL administrator and required bootstrap/schema/seed operation; mode-specific candidate-resolver receipt proves full Admin capability projection on each included stack. At least one selected actor's live SQL+all-stack proof gates promotion; receipts expire and are rebound to current candidate/evidence. |
| `authority_committed` | CAS shared configuration generation. Every protected request observes it; all replaced global Admin paths cease to authorize. Recheck the selected mode's eligibility, role prerequisites and local disablement before commit. |
| `retiring` | Revoke replaced global application assignments/mappings, remove obsolete direct Admin enterprise-app assignments and deployment-owned SQL-bootstrap grants, but preserve grants required by the newly committed principal/mode. Preserve unrelated scoped grants and independently managed DB permissions. Failed cleanup remains incomplete; rerun never restores replaced authority. |
| `complete` | Actual selected group or individual, SQL designation, both-stack runtime generation, retirement and bootstrap readiness all converge; audit and report success. |
| `failed` / `rollback_pending` / `rolled_back` | Record actual completed side effects, current working paths and remaining actions. Rerun same desired state or execute an explicit newly selected rollback transition. Never report success for partial state. |

A group rename updates display data only; a different ID requires a new transition. `stack-b-only`/`shared-only` cannot claim complete environment-wide migration if another included runtime is stale or no application verification exists. Orchestration must include all affected runtimes or fail with a normal full-target deployment action.

An unrecognized journal phase, or a claimed committed phase without the matching
committed candidate, stops before SQL switching. Resuming an uncommitted
`sql_switched` or `replacement_verified` phase requires verified checkpoints for
every included runtime, schema, candidate, bootstrap and SQL switch. The saved
candidate's runtime inventory must exactly match the configured included stacks,
including during rollback handoff and member verification. Before reserving or
resuming a rollback handoff, the coordinator reads committed authority under the
SQL journal lease and rejects a claimed committed candidate that differs in generation,
principal, target or initial context. Partial deployment is available only through
the unchanged-administration path described above; these guards are not bypassed
for an actual administration change.

SQL supports one Entra administrator slot, not two. Preflight replacement readiness before switching it; after switching, the old **application** authority remains committed until replacement verification. If SQL verification fails, report the changed SQL state and retain that application configuration. Restoration of SQL requires a separately authorized, explicit rollback; do not pretend two SQL administrator designations coexisted.

### Ownership-aware retirement

- Group mode denies every obsolete personal/global Admin even before physical cleanup completes.
- Record deployment-owned grants by immutable principal ID/SID, resource, role/permission, creation/management source and transition. For historical grants without provenance, the tool requires an explicit reviewed ownership classification before retiring that grant; never blanket-drop a user, revoke unrelated roles, or guess from a display name.
- Remove obsolete direct Admin app-role assignments for former human administrators and direct SQL application `RoleAssignment` Admin rows. Do not remove recruiter/Organization Admin/Analytics Viewer assignments or unrelated app roles.
- Before removing a deployment-owned DB principal with schema ownership, transfer only deployment-owned schema ownership to `dbo`; retain independent permissions/principals and stop on ambiguity.
- A former individual in the group retains Admin through membership only. There is no separate break-glass exemption.

## Seed and member verification

```text
./infra/scripts/seed-entra-admin.sh <env-file> check|apply
./infra/scripts/seed-entra-admin.sh <env-file> verify-member --transition-id <transition-id>
```

`check` reads context, committed/pending state, group composition or selected individual, SQL designation, app evidence configuration, schema/initial context, runtime wiring and retirement status. It never mutates.

`apply` converges bootstrap schema/context/configuration idempotently; it cannot bypass an incomplete transition or choose an unconfigured principal.

- **Group mode**: accept the configured group, not a synthetic interactive group user. Require current eligible direct member for human SQL operations; no direct user Admin app-role/SQL application-role grant is created. Automatic personal context also runs at first authorized sign-in.
- **Legacy mode**: keep enabled individual, matching SQL administrator, direct Admin app-role and at most one active bootstrap assignment semantics.
- Human DB bootstrap explicitly selects the interactive CLI credential and verifies configured tenant and member object ID. `DefaultAzureCredential` may select another credential and is not sufficient proof of acting as self.
- Use schema-qualified migrations/DDL and explicit schema `AUTHORIZATION dbo`; no per-member SQL-user pre-provisioning. Do not grant the runtime workload identities more privileges as a side effect of human onboarding.
- `verify-member` retains its command name for both modes: the verifier is an eligible direct member for a group candidate, or the exact selected individual for an individual candidate. In that member's own registered application session, call each included API's candidate-verification endpoint with only `transitionId` and `candidateVersion`. The endpoint persists application-only proof (`productionAuthorityGranted=false`); it does not prove SQL or authorize business routes. Then run `verify-member` as that same actor for a fresh self-authenticated SQL connection/designation/bootstrap proof. The default CLI consumes the persisted matching application receipts; it does not request an Azure-CLI API token or expand authorized-client allowlists. Store only correlated receipt metadata. An operator may consume another member's persisted proof bundle, never their token. The normal deployment resumes at the verification checkpoint as needed; this is a documented interactive handoff, not a separate manual grant or portal procedure.

After CAS, each included stack requires the selected actor's normal protected
`/api/auth/me` session readback. Its server audit binds the actual committed
generation/principal/target/runtime/inventory and evidence expiry. Refresh self-SQL
proof and normal-session readbacks after interruption/expiry. Post-CAS verification
cannot use the candidate endpoint or revive the old authority. This workflow adds
no ordinary-user directory/M365 permissions and does not change application client
allowlists or borrow another member's credentials.

### Mode-specific candidate verification

Direct individual binding proof reads the configured API service principal and its
complete `appRoleAssignedTo` collection with application `Application.Read.All`.
Require exact actor `principalId`, `principalType=User`, configured `resourceId`,
configured Admin `appRoleId`, and an enabled `admin` role allowing `User` assignments.
Do not use the user's appRoleAssignments collection or accept group-derived grants.
Microsoft documents assignment replication delays; use bounded evidence freshness,
conservative expiry and fail-closed checks, never an instantaneous propagation claim.

The pending transition determines the mode/principal; the request supplies only transition ID and candidate version. For a group candidate, require complete current direct-membership and enabled-user proof for that group. For an explicitly selected individual candidate, require the exact tenant/object ID, current enabled workforce-user proof, enabled direct Admin app-role assignment and `admin` claim, valid candidate-bound active bootstrap assignment, enabled application identity and required personal context. Membership in the current or previous group is irrelevant to individual verification. Missing or expired proof fails; it cannot switch the candidate mode or select the retained individual automatically.

Individual rollback preparation may restore only the required proven deployment-owned grants through audited tooling before verification. Those grants remain non-authoritative for production until the individual candidate is verified and promoted. SQL switching still precedes fresh SQL verification; the API records application proof only. Revalidate mode-specific proof and at least one selected actor's SQL plus every included stack's application receipt before fenced CAS. Keep the prior committed application authority until then; do not remove grants needed by the newly committed candidate during retirement.

### Replacement receipts

Per receipt: transition ID, candidate version bound to mode/principal, actor tenant/object ID, mode-specific directory evidence start/expiry, local enabled status, stack/runtime version, capability-inventory result, SQL target/admin ID and bootstrap result, verification timestamp/expiry, correlation ID and audit-event reference. The server/operator, never an untrusted request body, establishes results. Group and individual proofs cannot substitute for each other. Require fresh proof at promotion. For group mode, check every enumerated member's eligibility projection; acceptance runs live as two distinct members and newly added members require no deployment. Individual rollback uses the exact selected individual, including when outside the prior group.

## Scoped user role-management compatibility

Retain `manage-entra-role.sh <env-file> map-group|check|assign|revoke` and existing scoped flags. Ordinary scoped roles still require valid organization/department/defaults, transactionality and targeted revocation.

- In committed group mode, `map-group --role admin` and personal Admin `assign` cannot establish a second global source; use the environment-selected transition. A check may report the configured system group without creating per-user rows.
- `assign` may manage ordinary scoped role groups and SQL assignments; it must not be the onboarding requirement for a configured system-group member.
- `revoke --assignment-id` preserves unrelated scopes. Group-derived Admin is revoked through effective membership/application disablement, not deletion of a fabricated personal assignment.
- Organization Admin uses the organization-admin API, never this directory operator workflow.

## Recovery and explicit rollback

For interruption, rerun normal `apply` with the same environment selection. Revalidate context, acquire a new fence, reconcile journal and actual states, refresh expired receipts, then resume only incomplete phases. Ten repeated attempts and two concurrent attempts must converge without duplicates.

For rollback, an authorized operator explicitly restores the prior group selection, or clears the group and selects the validated prior individual in the active environment file, then runs the same normal `plan`/`apply`. Validate permissions, the selected mode's eligibility and SQL/application replacement access again. Individual rollback requires no membership in the prior group and uses the individual proof above on both stacks. Restore only previously deployment-owned grants required for that selected mode; record new provenance and audit. Interrupted rollback resumes under a new fence with fresh mode-specific proof and leaves prior committed application authority intact until verified CAS. Do not undo unrelated changes, drop additive schema/data, reuse expired proof, or silently re-enable a disabled application identity.

If the exact abandoned attempt is failed, explicit rollback uses the atomic
supersession above, not automatic fallback or a manual database edit. Recovery
reconciles external intents and application-transition/journal acknowledgement crash windows idempotently,
retaining full history and the actual still-committed selection. A replacement
starts without copied proof; all new actor/mode/SQL/all-stack receipts are required.
Post-CAS cleanup failure never restores replaced application authority.

Reviewed ownership classifications apply only to the latest exact observed grant
and scope. Preserve append-only drift/absence/reintroduction observations; do not
reuse old ownership proof for a recreated grant or infer ownership from a name.

SQL administrator replacement and new-login testing do **not** prove termination of existing SQL sessions or revocation of independently managed DB rights. Record residual independent rights/session limitations honestly. The application ≤15-minute rule remains independently enforced.

## Output and exit codes

Structured output: `transitionId`, `phase`, `changed`, `converged`, `ready`, per-plane status (`directory`, `sqlAdministrator`, `bootstrap`, `stackA`, `stackB`, `retirement`), incomplete steps, safe recovery command/code and correlation ID. Secret-free output and restricted audit details must not dump an environment file or full member roster. `ready=true` only at `complete` or a fully verified unchanged deployment.

| Code | Meaning |
| --- | --- |
| `0` | Requested state converged (a read-only check distinguishes its result from deployment readiness). |
| `2` | Invalid arguments/configuration, including invalid populated group input. |
| `3` | Tenant/subscription mismatch; no discovery/change proceeds. |
| `4` | Principal, membership, binding, permission or ownership validation failure. |
| `5` | Graph operation/evidence failure. |
| `6` | SQL/ARM administrator/bootstrap failure. |
| `7` | Partial transition; recovery required, not ready. |
| `8` | Lease/version conflict; another transition owns the target. |

Bootstrap, automatic provisioning, configuration transitions, failed/denied resolution, retirement and recovery append immutable correlated audit outcomes with actor, selected principal, target, phase and result; never credentials or reusable sign-in evidence.
