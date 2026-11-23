# Entra Administration Planning and Acceptance Handoff

**Updated**: 2026-10-30 | **Feature**: [spec.md](../spec.md)
**Status**: Planning decisions and task generation complete. Amendment implementation has not started. Unchecked items are future implementation acceptance, not unresolved policy. The approved requirements checklist and specification are preserved.

## Planning outputs

- [x] Explicit Entra feature override used; working branch `001-sharepoint-bulk-scoring` unchanged.
- [x] Current code, constitution v3.0.0, template and official platform facts considered.
- [x] Plan, research, model, authentication/claims/operator/organization contracts and quickstart refreshed.
- [x] No individual-only SQL scope exclusion or personal Admin-row prerequisite remains for group mode.
- [x] Agent-context step assessed; no new technology requires shared instruction changes.
- [x] Superseded task list regenerated in [tasks.md](../tasks.md) on 2026-10-30: 131 unchecked, dependency-ordered tasks distinguish delivered baseline regressions from new amendment work.

## Requirement-to-design traceability

| Requirement | Design anchor | Future acceptance gate |
| --- | --- | --- |
| FR-001–FR-018, FR-022, FR-025–FR-030 | Plan authority/evidence, token contract, existing scoped model | Tenant/client/audience/scope/token negative tests; local-password isolation; all-stack parity. |
| FR-019–FR-021, FR-052–FR-054 | Config/evidence entities; operator seed; automatic-context transaction | Group precedence; blank-group individual compatibility; two members with no personal grants; ten repeats/two concurrent. |
| FR-031–FR-042 | Organization-admin contract and aggregate/default/version model | Ordinary pending-profile onboarding, all-or-nothing failures, actor/scope checks, conflict and notifications; disabled identity preserved. |
| FR-043–FR-051 | Plan retained Stack B navigation; auth API audit contract | Every shell route, keyboard/assistive control, 1-second width release, three-panel reflow, stable form/route and audit-failure no-change. |
| FR-055–FR-056, SC-024–SC-025, SC-028, SC-032 | Global capability inventory, computed `system_group`, evidence expiry | Every existing Admin UI/API capability across all organizations; newly added third member without deploy; revoked global privilege with scoped grants preserved. |
| FR-057–FR-058, SC-024 | SQL group/schema/credential decisions; operator phases | Same SQL group ID, member self-bootstrap, explicit schema ownership, no per-member SQL-role prerequisite. |
| FR-059–FR-063, SC-026–SC-031, SC-033 | Transition/provenance model and deployment contract | Populated reuse migration without recreation/data loss; replacement/rollback; old individual inside/outside group; concurrency/failure injection. |
| FR-064–FR-066, SCF-001–SCF-004 | Audit, evidence, environment inputs and source separation | Correlated secret-free audit; runtime Graph/wiring; no fallback, source consent or RBAC escalation. |

## Required negative and lifecycle matrix (both stacks)

- [ ] Wrong tenant, issuer, audience/client/scope; non-user/app-only identity; expired/invalid token.
- [ ] Populated malformed/wrong-tenant/deleted/non-security group, even with valid legacy settings: deny/no fallback/no successful readiness.
- [ ] Empty group or disabled-only users; guests; nested groups; service principals/devices; each mixed with otherwise eligible users.
- [ ] Multi-page group with prohibited member only on a later page; user-only cast/first-page shortcut cannot pass.
- [ ] v1.0 service-principal omission, transitive-veto mismatch, restricted/hidden-member results and null eligibility properties.
- [ ] Absent `groups`, overage markers and stale/transitive group claims: only complete current server proof can authorize; no claim-supplied URL fetch.
- [ ] Old direct `admin` claim/app-role/SQL assignment/seed row/configuration and `Users.Role` cannot grant group-mode Admin.
- [ ] Previously unknown eligible direct member gets profile/context/default automatically; no manual pending-profile or personal role grant.
- [ ] Existing valid defaults/scoped roles remain; explicit disabled application identities never reactivate; corrupt context is diagnosed without arbitrary default inference.
- [ ] Directory removal/disablement and application disablement using active sessions: application deadline ≤15 minutes; no sliding or stale-on-error evidence.
- [ ] Full Admin inventory includes system settings, prompts/extraction, users, organizations, jobs, uploads, analytics and operational APIs/UI; no extra scoped grant.
- [ ] Organization Admin cannot grant global Admin, change the system group, globally enable identities or mutate another organization's scope.
- [ ] Product Admin/SQL access supplies no M365 consent/content access, Azure RBAC or directory management permission.
- [ ] Role-management helper explicitly retrieves nondefault `accountEnabled`/`userType`; missing projection produces actionable failure.

## Migration and recovery acceptance

- [ ] Fresh group deployment and unchanged blank-group legacy deployment both converge; two eligible members independently bootstrap/login as self.
- [ ] Reused SQL server and Entra registrations receive in-place administrator/binding/claim reconciliation; no parent import/recreation.
- [ ] Group input travels through environment validation/export, shared root/module, both stack roots/modules, Node/.NET runtime options/DI and profile synchronization.
- [ ] No credential-chain substitution during human SQL verification; schema/DDL uses explicit ownership and qualified objects.
- [ ] Durable journal and lease/fence work across competing operators; crash between external success and checkpoint is reconciled from actual state.
- [ ] Inject failure after each phase: preflight, prepare, SQL switch, each member/stack verification, authority CAS, each retirement operation and final read-back.
- [ ] No old application authority is retired before verified replacement; no simultaneous-SQL-admin fiction; partial states identify actual working paths.
- [ ] After CAS, interrupted cleanup cannot restore old global authority. Rerun is idempotent and refreshes expired receipts.
- [ ] Former individual outside group loses global access; inside group retains it only through current membership. Remove obsolete deployment-owned grants, preserve unrelated scoped/independent SQL permissions/workloads/data/audit.
- [ ] Ambiguous historic grant ownership blocks unsafe retirement and is classified through reviewed tooling, not manual DB edits.
- [ ] Ten attempts including two concurrent runs converge; group rename/replacement and explicit individual/group rollback are audited and non-destructive.
- [ ] New SQL connection behavior is verified separately; no ≤15-minute claim about cached SQL tokens or existing SQL session termination.
- [ ] `ready=true` only after all included runtime generations, SQL/app/member verification and retirement converge.

## Workflow boundary

Documentation checks are required before handoff: valid OpenAPI/YAML and internal references, required plan/model/decision sections, consistent sources/error/source enums, no unresolved clarification placeholders, `git diff --check`, and preservation of approved/dirty files. No build/live test is claimed. Task generation now targets this explicit feature, not the current branch's SharePoint feature. Next: `/speckit.analyze`, then `/speckit.implement` with explicit feature selection; live acceptance remains separately operator-gated.

## Planning-phase documentation validation results (historical)

- Both OpenAPI 3.1 contracts and all 28 component JSON schemas validated with existing local tooling; no dependency installation.
- Contract fixtures cover computed group Admin, required authority generation, candidate receipt isolation, rejection of client-supplied SQL proof and group-resolution error codes.
- Internal links, source identifiers, required sections and absence of unresolved planning placeholders checked.
- Approved spec/requirements checklist and all seven unrelated dirty/untracked files remain byte-identical; branch unchanged. Historical task body is unchanged after removing the notice.
- `git diff --check` passes. These are documentation/schema checks, not application builds or live Entra/SQL acceptance.

## Task-generation handoff (2026-10-30)

- [x] All eight stories, revised FR-052–FR-066, SCF-001–SCF-004 and SC-024–SC-033 mapped to executable tasks, model/contract coverage and independent checkpoints.
- [x] Retained sign-in, scoped onboarding, named selectors/analytics and Stack B navigation treated as delivered baseline plus regression gates, not new implementation.
- [x] Every new task remains unchecked; deployment-sensitive acceptance is non-mutating by default and requires explicit operator approval.
- [x] Documentation validation passed: 131 sequential unchecked tasks, 314 resolved DAG edges, existing/explicitly new targets, 11 disjoint-file parallel batches, 17 relative links, revised requirement/model coverage and `git diff --check`. Other dirty/approved files and historical validation results are preserved; branch unchanged. No application execution or live platform validation claimed.
