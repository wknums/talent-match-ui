# Security boundaries

## Scope and assurance

This documents the implemented Entra authorization amendment in both stacks.
Local mock, persisted SQLite, test-host and isolated browser evidence is recorded
in the [validation checkpoint](specs/001-entra-login-authorization/checklists/implementation-validation.md).
It is not a live penetration test, SQL Server certification, cloud consent/
deployment approval or release certificate. T128 full validation and separately
gated T129–T131 acceptance/release checks remain outstanding.

## Identity and sole authority

- Entra mode accepts tenant-bound signed delegated API tokens from the configured
  public-client allowlist: exact issuer/tenant/audience, scope, immutable object
  ID and bounded lifetime. Tokens/claims are not standalone product authority.
  No Entra local-password fallback or shared Entra administrator credential exists.
  Simple mode remains isolated development/testing behavior, not recovery.
- A nonblank selected system-group ID requires that group; invalid populated
  input cannot select the legacy individual. Ordinary APIs read the **committed**
  generation, never a pending candidate or cached personal Admin label.
- Complete uncast paged direct membership, group metadata, explicit enabled
  workforce-user projections and at least one eligible member are required.
  Nested groups, guests, non-users and mixed prohibited membership invalidate
  the group. Complete transitive pages veto omissions/incoherence, never grant.
- Server managed identities use application `GroupMember.Read.All`, `User.Read.All`
  and approved `Application.Read.All`. Legacy direct-user proof uses complete
  configured resource service-principal `appRoleAssignedTo` pages, exact principal
  ID/type/resource/role and enabled Admin role metadata. No `Directory.Read.All`,
  directory writes or ordinary-user/Organization Admin permission expansion.
- Fixed tenant-bound Graph endpoints and constrained continuation URLs are used,
  not token `_claim_sources` URLs or product-token forwarding. Missing/overage
  claims can resolve through complete Graph proof; partial/unavailable proof denies.

## Context, scopes and revocation

Automatic group-member onboarding is transactional and creates no personal Admin
grant. It preserves `IsActive=false`, valid defaults and independent scopes.
Personal context does not scope global capabilities. Former personal/bootstrap
Admin rows cannot retain global authority in group mode. Scoped role/default/
membership integrity and highest-role resolution stay resource-specific;
Organization Admin cannot create global authority or cross organizations.

Directory evidence expires ≤5 minutes from collection start (270 seconds
conservatively), without sliding expiry or stale-on-error. Each protected
operation rechecks current generation/local status; mutations revalidate authority
and optimistic versions in their transaction. New privileged **application**
operations must stop within 15 minutes after effective authoritative removal or
disablement. Graph replication is not instantaneous. No custom-API CAE or SQL
cached-token/existing-session termination guarantee is made. Independent SQL
rights and delegated M365 source consent have separate lifecycles.

## Transactions, audits and transition receipts

Success audit and authorization/context mutations commit atomically; failure
rolls back before a correlated failure outcome. Audits identify actors and
targets without credentials, reusable tokens or raw claims. Navigation audit
must succeed before changing/persisting shell state; failure leaves state intact.

The normal deployment wrapper journals external intents/readbacks under a
protected Blob lease/fence, stages compatible runtimes/schema, changes the single
SQL administrator slot, requires fresh self-SQL and all included stack proof,
then performs fenced CAS and provenance-aware retirement. There is no distributed
Graph/ARM/SQL transaction, dual-SQL-slot grace period or automatic individual
break-glass fallback. Incomplete verification/cleanup is not readiness.

Only `POST /api/auth/admin-transition/verify` has the narrow token-only candidate
boundary. Its strict request is `transitionId` + `candidateVersion`; pending state
chooses mode/principal. Current mode-specific evidence and local/context checks
produce an **application-only** receipt, `productionAuthorityGranted=false`.
The caller supplies neither SQL/capability success nor authority. Ordinary routes
remain committed-generation authorized. SQL proof is separate; promotion
revalidates proof/fencing, and post-CAS normal session readbacks prove commitment.

Explicit rollback selects and validates a prior group or individual, including
an individual outside the old group. Only minimum proven-owned prerequisites may
be restored, non-authoritatively before CAS. Failed-candidate supersession is
atomic/audited/fenced across journal, SQL, SQLite and EF, retains failed history,
unique active transition and monotonic versions/fences. Stale receipts/owners
cannot promote. Cleanup failure never restores replaced authority.

## Configuration and independent permissions

Concrete environment IDs, names, endpoints and secrets belong only in untracked
profiles; committed templates are blank. Server readers, transitions and SQL
credentials must not be exposed through `VITE_` or `/auth/config`. Protected
journals prohibit local/temp/SAS/credential URLs and public containers.

Product Admin is not subscription RBAC, directory operator write/consent
authority or authorization to unrelated SQL servers. Human SQL bootstrap uses
the verified interactive member **as self**, schema-qualified objects and
`AUTHORIZATION dbo`, not another person's token or silent workload-credential
selection. Workload identities retain their independent grants.

Microsoft 365 source connections remain per-user delegated authorization,
separate from product runtime Graph reads and SQL bootstrap. No application-only
source reader, fallback identity, source allow-list or expanded source permission
is introduced by this amendment.

Unknown historic grant ownership blocks cleanup until reviewed **tool**
classification of the exact latest observation. Preserve independent rights,
scoped assignments, data, audit, disabled identities and workloads; never blanket
drop principals or manually edit DB/portal state to bypass recovery.

## Reporting and safe recovery

Use your organization's private maintainer/security reporting channel. Include
affected version/path, sanitized behavior, correlation/transition handle and
reproduction using synthetic identities. Do not attach real profiles, cookies,
auth-state files, tokens, member rosters or source content to public issues.
Do not grant consent, deploy, sign in as others or probe a live target without
explicit approval. Follow the [operator runbook](docs/ENTRA_AUTHORIZATION.md) for
context failures, partial state, reviewed ownership and explicit rollback.
