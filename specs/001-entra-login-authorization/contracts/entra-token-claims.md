# Entra Token and Directory-Evidence Contract

**Updated**: 2026-10-30. Applies identically to both APIs. Browser clients treat tokens as opaque.
This replaces token-only group proof and the requirement for personal group-Admin assignments.

## Required API-token validation

| Evidence | Rule |
| --- | --- |
| Signature/JWKS | Tenant-specific metadata, supported signed algorithm and key; never accept unsigned/ID/Graph tokens. |
| `ver`, `iss`, `tid` | v2 token, exact configured tenant issuer and tenant. |
| `aud` | Shared protected API application/client ID. |
| `azp` | Included Stack A/Stack B public client allowlist. |
| `oid` | Immutable configured-tenant user object ID; directory verification must establish user type. |
| `scp` | Contains delegated `access_as_user`; app-only tokens do not become interactive users. |
| `iat`, `nbf`, `exp` | Standard lifetime/clock validation; retained maximum API-token age of 15 minutes is not directory proof. |
| `roles` | Optional supported role values. An `admin` claim alone is never sufficient and is ignored as authority in group mode. Unsupported/conflicting values fail closed. |
| `groups` | Optional immutable group-ID hints; no requirement that all needed groups fit in this claim when complete Graph evidence succeeds. |

## Deployment-established evidence configuration

- Configure the API resource registration for `ApplicationGroup` object-ID group claims and the configured group's Admin enterprise-app assignment; verify actual manifest/bindings in create and reuse paths.
- Preserve scoped-role groups, role IDs and existing clients. Validate licensing, consent and assignment-required gates so new direct members can sign in without personal grants.
- A group app-role assignment may emit `roles=admin`; it is not the application's direct-membership or enabled-user test.
- `SecurityGroup`/`All` can emit nested memberships. No token group mode proves current group composition or local application state.

## Overage and missing claims

JWT group overage can replace `groups` with `_claim_names`/`_claim_sources` or a `hasgroups` marker. Never dereference a claim-supplied URL or forward the product token to it. Use the fixed tenant-bound server Graph adapter and the configured group ID.

Missing/truncated/overage token claims are **not** affirmative membership evidence. Complete valid Graph evidence can resolve them; if it is unavailable, expired, partial or lacks required fields, return a safe denial (`group_evidence_unavailable`), not individual fallback. Ordinary SQL-delegated scoped assignments do not require token groups.

## Authoritative group proof

1. Bind evidence to `(tenantId, configuredGroupId, authorityVersion)` and a verified interactive user.
2. Read security/group metadata, enumerate all uncast direct members and all pages, and explicitly read each user's `accountEnabled`/`userType`.
3. Reject any nested group, guest or non-user, including mixed prohibited membership. Disabled users cannot qualify; require at least one eligible enabled `Member`.
4. Account for Graph v1.0 direct-list service-principal omission using a complete uncast transitive enumeration as a **veto** for prohibited types/differences, never as a grant. Partial or incoherent sets deny.
5. Read the current actor's directory eligibility and local `Users.IsActive`; never automatically reactivate a disabled application identity.
6. Expire evidence no later than 5 minutes after collection starts. No sliding expiry, stale-on-error, persisted personal Admin shortcut, or token-refresh extension. Recheck configuration generation and local disablement on every protected operation.

See [research.md](../research.md) for Graph permissions, completeness limits and official sources.

## Authority sources

### Group-mode global Admin

Fresh proof of enabled direct membership in the committed selected group derives one global authorization (`role=admin`, null organization/department, `assignmentSource=system_group`). No personal `RoleAssignment`, direct app-role assignment, prior pending profile, manual onboarding or per-member deployment is required.

Automatically converge profile, initial organization/department membership and explicit default transactionally before returning a successful context. Preserve existing valid defaults, unrelated scopes and explicit application disablement. Personal context does not scope global capabilities.

Every old personal/global Admin row, token claim, prior group mapping and legacy bootstrap object ID is non-authoritative in committed group mode. A former Admin inside the group retains authority only through current membership.

### Ordinary scoped group/delegated authority

Retain existing valid scoped mapping/assignment and membership/default rules. SQL-delegated roles need no token role or group claim. Scoped group assignments still require their source-specific verification; system-group proof cannot manufacture a scoped assignment. Evaluate independently after loss of global membership; do not transfer a higher scoped role between organizations.

### Legacy individual mode

Runtime application permissions are `GroupMember.Read.All`, `User.Read.All` and
the explicitly approved `Application.Read.All` on selected verification identities.
Direct individual binding uses complete configured resource-service-principal
`appRoleAssignedTo` paging, exact principal ID/type (`User`), resource ID and enabled
`admin` app-role definition/ID. A group-derived grant is not direct-user proof.
Do not use user appRoleAssignments or Directory.Read.All. Assignment replication
delays require conservative bounded proof, not instantaneous directory guarantees.

Only a blank `ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID` selects this mode. Require the configured enabled workforce individual, matching SQL administrator, valid bootstrap assignment/Admin app role and required personal context. Invalid populated group input can never select this path.

## Refresh, denials and clients

- Current authority generation, SQL assignments and local identity status are evaluated on each protected operation. Directory removal/disablement must block new application privileged operations within 15 minutes after effective authoritative change.
- Expired token: `401`; one silent forced refresh and safe retry. Do not automatically replay unsafe mutations without the existing idempotency/version contract.
- Disabled identity: `403 identity_disabled`. Missing entitlement: `403 assignment_missing`. Invalid group composition/configuration: `403 admin_group_invalid` / `admin_configuration_invalid`; unavailable complete evidence: `403 group_evidence_unavailable`. Safe next action and correlation ID only, no member roster or raw claims.
- Clients consume `globalRole`/derived context for visibility but cannot authorize server operations or derive Admin from cached token roles. Refresh context at its expiry and on denial.
- Pending candidate readiness returns a receipt only; it is not a production authority context or a second administrator path. Resolve mode/principal from the pending transition, not the request. Group candidates require current eligible direct-member proof; explicitly selected individual candidates require the exact enabled workforce user, current directory eligibility, enabled direct Admin app-role assignment and `admin` claim, valid candidate-bound active bootstrap assignment and required personal context. An individual outside the prior group can verify explicit rollback; restored grants cannot authorize ordinary routes until verified promotion. Both modes deny application-disabled identities and require fresh proof again at promotion; failed group proof never selects individual mode.
- Local-password fallback is prohibited in Entra mode.

The 15-minute rule applies to application authorization. It is not a claim about Azure SQL cached access tokens, existing SQL sessions, M365 source consent or Azure/directory RBAC.
