# Feature Specification: Entra Login and Authorization

**Feature Branch**: `001-entra-login-authorization`  
**Created**: 2026-07-24  
**Updated**: 2026-10-30
**Status**: Draft  
**Input**: User description: "Plan and implement Entra user login, seed the Azure SQL database owner as an application admin, provide Entra-aware in-application user access management, direct all Azure work to the tenant and subscription specified in the active environment definition file, and enforce an authorization hierarchy in which users belong to one or more organizations and organization-specific departments with an explicit default department."

**Amendment**: Allow an application-specific Entra security group to provide full system administration and database bootstrap authority to its direct user members. An existing individually administered environment must be migratable by updating its environment definition file and running the normal deployment workflow. Confirmed policy: nested-group membership does not grant authority, and migration replaces the former individual's legacy administrator grants rather than retaining a separate break-glass administrator.

**Planning status**: This amendment updates requirements, not implemented behavior. The implementation plan, research, data model, contracts, and quickstart were refreshed on 2026-10-30 for group administration, automatic member onboarding, database-administrator replacement, and migration. The task list was regenerated on the same date with 131 unchecked tasks. This specification remains authoritative; implementation has not started. Run `/speckit.analyze` against this feature before `/speckit.implement`.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Sign In with Entra (Priority: P1)

As a user in the configured Microsoft Entra tenant, I can sign in with my organizational identity and receive only the application access assigned to that identity.

**Why this priority**: Production users need secure, tenant-bound authentication before any application feature can be exposed.

**Independent Test**: Configure Entra mode, sign in as one assigned user and one unassigned user from the configured tenant, and verify that only the assigned user reaches the role-appropriate application experience.

**Acceptance Scenarios**:

1. **Given** Entra mode is enabled and a user from the configured tenant has one valid application-role assignment, **When** the user completes sign-in, **Then** the application identifies the user, applies the assigned role, and opens the authorized experience.
2. **Given** a successfully authenticated user has neither a valid application-role assignment nor configured administration-group entitlement, **When** the user returns to the application, **Then** access is denied with guidance to contact an administrator and no protected data is shown.
3. **Given** a user authenticates through a tenant other than the tenant declared by the active environment definition file, **When** the sign-in response reaches the application, **Then** access is denied before any application role or protected data is resolved.
4. **Given** Entra mode is enabled, **When** a user visits a protected route without a valid sign-in session, **Then** the user is required to sign in and the protected operation does not run.
5. **Given** a signed-in user's last effective role entitlement is removed or the identity is disabled, **When** authorization is next evaluated, **Then** access is revoked without creating a local password fallback.

---

### User Story 2 - Bootstrap with the Configured Administration Principal (Priority: P1)

As a deployment operator, I can configure an application-specific Entra security group as the application's system-administration principal and the selected Azure SQL server's Entra administrator, so its direct user members can initialize the application database and administer the application without a user-specific bootstrap grant. Existing individual-based bootstrap remains supported when no administration group is configured.

**Why this priority**: Initial deployment and database recovery must not depend on one named person, while existing individually configured environments must remain deployable until deliberately migrated.

**Independent Test**: Deploy a fresh environment with an administration group containing two eligible direct user members. Verify the group is the SQL Entra administrator, either member can perform the documented database bootstrap, and both receive full application Admin access without individual role assignment. Repeat bootstrap, including concurrent attempts, and verify convergence. Repeat an unchanged individual-mode deployment to prove compatibility.

**Acceptance Scenarios**:

1. **Given** the environment file identifies a valid application-specific security group with at least one eligible direct user member, **When** normal deployment completes, **Then** that group is the selected SQL server's Entra administrator and supplies the application's global `admin` entitlement without direct user-to-Admin assignments.
2. **Given** a fresh application database has no application authorization records, **When** an authorized group member performs bootstrap, **Then** the required application schema, initial organization, department, explicit default context, and group-admin configuration become ready without impersonating or first seeding an individual owner.
3. **Given** another eligible direct member has no application profile, memberships, or role records, **When** that member first signs in after bootstrap, **Then** the application establishes the required personal context automatically and grants full Admin access without manual onboarding.
4. **Given** bootstrap has already succeeded, **When** it is repeated or run concurrently, **Then** it converges without duplicate configuration, identities, memberships, defaults, or equivalent grants and without losing existing application data.
5. **Given** the group is invalid, belongs to another tenant, has no eligible direct user members, or required deployment permissions are missing, **When** deployment or bootstrap is checked, **Then** it fails with an actionable diagnostic before retiring working administrator access and never falls back to an individual identity.
6. **Given** the active Azure context does not match both the tenant and subscription declared by the active environment definition file, **When** an operator starts bootstrap or another Azure-changing action, **Then** the action stops before changing cloud or application data.
7. **Given** no administration group is configured and the existing designated owner is an enabled interactive member user matching the SQL Entra administrator, **When** the legacy bootstrap procedure runs, **Then** the existing individual-admin behavior remains available and idempotent.
8. **Given** the principal is a service principal, managed identity, SQL-only identity, guest user, or an unconfigured group, **When** it is presented as an interactive application administrator, **Then** it receives no user-login authority merely because it owns a database or has Azure RBAC.

---

### User Story 3 - Onboard and Manage Entra User Access (Priority: P1)

As an application administrator, I can use an Entra-aware access-management experience to onboard a configured-tenant user whose pending profile was established by a prior validated sign-in, assign the user's organization, departments, default department, and scoped role, and later change or revoke that access without managing passwords or editing application data manually.

**Why this priority**: Entra authentication is not operationally complete when administrators must combine portal changes with direct database edits or use password-oriented user management that cannot represent organization scope.

**Independent Test**: Enable Entra mode, complete one configured-tenant sign-in that creates a denied pending profile, onboard that profile from the application UI with one organization, two departments, one default department, and a scoped role, verify the complete access state is committed together and is identical in both stacks, then change and revoke the assignment. Repeat in simple mode and verify that only the existing password-user management experience is shown.

**Acceptance Scenarios**:

1. **Given** Entra mode is active and an application Admin opens user administration, **When** the management experience loads, **Then** the application shows Entra Access Management instead of password-user creation, password reset, or other local-credential controls.
2. **Given** a configured-tenant user's prior validated sign-in established a pending profile, **When** an Admin submits that profile's immutable object identifier, presentation details, organization, one or more departments, one default department, and a supported scoped role, **Then** the memberships, default, and role assignment are created or reactivated as one auditable operation.
3. **Given** any identity, organization, department, default, or role value is invalid or outside the acting Admin's authority, **When** onboarding is submitted, **Then** the entire operation is rejected and no partial user, membership, preference, or assignment state remains.
4. **Given** a recruiter is onboarded, **When** the assignment is completed, **Then** its organization and department scope agree with active memberships and the selected default department belongs to that organization.
5. **Given** an Analytics Viewer is onboarded, **When** the user signs in, **Then** the user starts in the selected default organization and department, can view authorized analytics, and cannot perform mutating Admin or Recruiter actions.
6. **Given** an Admin changes memberships, default department, or scoped roles for an existing Entra identity, **When** the change is saved, **Then** the resulting state remains internally consistent and unrelated organization scopes are unchanged.
7. **Given** an Admin revokes a user's final active role assignment or disables the application identity, **When** the user next attempts a protected action, **Then** access is denied and the change is auditable.
8. **Given** the same Entra identity is submitted again, **When** the onboarding operation is repeated, **Then** it converges on one application identity and the requested active access state without duplicate memberships or assignments.
9. **Given** simple authentication mode is active, **When** an Admin opens user administration, **Then** the existing local user-management experience remains available and Entra Access Management is not shown.

---

### User Story 4 - Administer an Organization (Priority: P2)

As an Organization Admin, I can maintain departments and user role assignments within my organization without gaining authority over another organization or the whole application.

**Why this priority**: Organization-scoped administration allows each business unit to manage its own access and structure while preserving tenant-wide least privilege.

**Independent Test**: Assign a user as Organization Admin for one of two organizations, then verify that the user can create a department and manage organization-scoped roles only in the assigned organization.

**Acceptance Scenarios**:

1. **Given** a user is an Organization Admin for one organization, **When** the user creates, renames, or retires a department in that organization, **Then** the change succeeds and is audited.
2. **Given** an Organization Admin manages users, **When** the admin grants, changes, or revokes an organization-scoped role, **Then** only assignments within that organization can be changed.
3. **Given** an Organization Admin attempts to administer another organization or grant application-wide Admin authority, **When** the operation is evaluated, **Then** it is denied and audited.
4. **Given** a user belongs to multiple organizations or departments, **When** the user accesses a job or operation, **Then** authorization is evaluated against the role and memberships applicable to that job's organization and department.
5. **Given** a job is created or changed, **When** its organization and department are selected, **Then** the department must belong to that organization.

---

### User Story 5 - Consistent Authorization Across Both Stacks (Priority: P2)

As a product owner, I receive the same authentication and authorization result whether the user opens Stack A or Stack B in the same environment.

**Why this priority**: Different security outcomes between the two supported application stacks would create privilege gaps and unreliable operations.

**Independent Test**: Use the same set of assigned, unassigned, wrong-tenant, and revoked identities against both stacks and compare every allow or deny result.

**Acceptance Scenarios**:

1. **Given** the same tenant user and role assignment, **When** the user accesses each stack, **Then** both stacks resolve the same identity, role, scope, and permissions.
2. **Given** Entra mode is enabled, **When** a user visits either stack, **Then** local password login, password reset, and default-password administration are unavailable.
3. **Given** simple authentication mode is used for an explicitly local development environment, **When** a developer signs in, **Then** existing simple-mode behavior remains available without affecting Entra-mode authorization data.
4. **Given** the same authentication mode is active in both stacks, **When** an Admin opens user administration, **Then** both stacks expose the same mode-appropriate management capability and enforce the same onboarding constraints.

---

### User Story 6 - Expand the Stack B Workspace (Priority: P2)

As a Stack B user, I can collapse and expand the left navigation menu from every application screen so I can devote more horizontal space to my current work, especially on dense three-panel screens.

**Why this priority**: Persistent navigation consumes valuable workspace width on information-dense screens, while a screen-specific control would create inconsistent navigation behavior and make the menu harder to recover.

**Independent Test**: Visit every Stack B application screen at supported desktop and compact viewport sizes, collapse the left navigation, navigate among screens including a three-panel view, verify that content uses the released width and the state remains consistent, then restore the navigation using pointer and keyboard input.

**Acceptance Scenarios**:

1. **Given** a user is on any Stack B screen that uses the application shell, **When** the screen loads, **Then** a consistently positioned control is available to collapse or expand the left navigation.
2. **Given** the left navigation is expanded, **When** the user collapses it, **Then** the navigation no longer consumes its expanded layout width, the current screen reflows into the available space, and a visible control remains available to restore it.
3. **Given** the left navigation is collapsed, **When** the user navigates to another Stack B screen, **Then** the navigation remains collapsed and the expand control remains in the same predictable location.
4. **Given** the user expands the navigation, **When** the transition completes, **Then** all role-authorized navigation destinations and labels are available without changing the current screen or losing unsaved work.
5. **Given** a user is working in a three-panel view, **When** the navigation is collapsed, **Then** the released width is available to the three work panels without panel overlap, hidden controls, or unreadable content.
6. **Given** a user operates with a keyboard or assistive technology, **When** focus reaches the navigation control, **Then** its current state and action are announced and it can be activated without a pointer.
7. **Given** a compact viewport uses an overlay navigation pattern, **When** the user opens or closes the navigation, **Then** it does not permanently reserve content width, obscure the restore control, or conflict with the global collapse/expand state.
8. **Given** an authenticated user requests a navigation collapse or expansion, **When** the audit outcome is recorded successfully, **Then** the requested state is applied with the same correlation identifier; if the audit outcome cannot be recorded, the prior state remains active and a visible error notification is shown.

---

### User Story 7 - Administer through Security-Group Membership (Priority: P1)

As an enabled direct user member of the configured application administration group, I receive the same complete system-administration capabilities as an individually assigned Admin, and my access follows my current group membership rather than a manually maintained application grant.

**Why this priority**: Membership must be the operational source of authority; otherwise group administration still depends on per-person provisioning and can leave stale privileged access behind.

**Independent Test**: Add a previously unknown user to the configured group, sign in to each stack without onboarding or redeployment, exercise the complete system-admin permission inventory, then remove the user. Verify that application Admin authority expires within the specified revocation window and that a fresh bootstrap authorization no longer accepts that person as an eligible group member.

**Acceptance Scenarios**:

1. **Given** an enabled configured-tenant member user is a direct member of the administration group, **When** the user signs in to either stack, **Then** the user receives global Admin navigation and server permissions across all organizations and departments, including system configuration, access management, and operational administration.
2. **Given** a new eligible member has never signed in, has a pending profile, or already holds a scoped role, **When** the user first accesses the application with valid group-membership evidence, **Then** required profile, initial memberships, and explicit default context are established or reconciled automatically without an operator assigning an individual Admin role.
3. **Given** a user's only group relationship is through a nested group, the user belongs to another application's administration group, or the user only has a direct Admin role claim without membership in the configured group, **When** authorization is evaluated in group mode, **Then** no system-administrator authority is granted.
4. **Given** an existing member is removed from the group, **When** authorization is refreshed and no later than 15 minutes after the directory change becomes effective, **Then** group-derived Admin authority is denied in both stacks and persisted profile or bootstrap records cannot retain it; independently valid scoped access remains unchanged.
5. **Given** the directory user or application identity is disabled, **When** access is evaluated under the existing identity-disablement rules, **Then** group membership cannot reactivate the identity or bypass the deny state.
6. **Given** group membership cannot be verified, including missing or truncated membership evidence, **When** a protected operation is requested, **Then** it fails closed with a clear recovery action rather than trusting stale persisted authority or falling back to an individual administrator.
7. **Given** a group member has full product Admin permissions, **When** the member accesses Microsoft 365 source content or attempts Azure or directory management, **Then** the existing separate source-consent, Azure RBAC, and directory-permission requirements still apply.

---

### User Story 8 - Migrate an Individually Administered Environment (Priority: P1)

As a deployment operator, I can change the active environment definition file to select the administration security group and run the normal deployment workflow, so an existing environment moves from individual administration to group administration without data loss, manual database edits, or per-member grants.

**Why this priority**: Existing installations need a supported, repeatable transition that removes dependence on the original person without locking out replacement administrators.

**Independent Test**: Start with a populated environment bootstrapped by an individual outside the replacement group. Update only the documented environment-file configuration and redeploy. Verify group-based SQL administration, bootstrap readiness, full access for two group members, removal of the former individual's legacy Admin authority, and preservation of application data and unrelated scoped grants. Rerun deployment and exercise a failed-transition recovery.

**Acceptance Scenarios**:

1. **Given** an environment uses an individual administrator, **When** the operator sets the administration-group identifier in the active environment file and runs normal deployment, **Then** the deployed application and database administration use that group without source edits, manual data edits, or separate per-user grants.
2. **Given** legacy user configuration remains populated alongside the group setting, **When** the group setting is valid, **Then** group administration takes precedence; when it is invalid, deployment reports an error instead of silently retaining or selecting the individual setting.
3. **Given** the original individual is not a direct member of the replacement group, **When** migration completes, **Then** replaced individual bootstrap and direct application Admin grants no longer confer system-administration authority, and the selected SQL Entra administrator is the group.
4. **Given** the original individual is a direct member of the replacement group, **When** migration completes, **Then** that person retains full Admin access through group membership only and loses that authority upon later removal from the group.
5. **Given** existing jobs, application records, audit history, scoped user roles, and application service identities, **When** migration completes, **Then** those records, identities, and unrelated permissions are preserved and the database and application registrations are not recreated.
6. **Given** validation cannot establish a usable replacement administration path, **When** migration is attempted, **Then** the working administrator path is not retired; if a later deployment stage fails after changes begin, the workflow reports the actual partial state, does not report success, and provides a recoverable rerun or explicit rollback procedure.
7. **Given** a migration was interrupted or has already completed, **When** the same environment configuration is deployed again, **Then** the workflow converges on one active administration configuration without duplicate grants or re-enabling obsolete individual authority.
8. **Given** the configured administration group is deliberately replaced by another group, **When** the environment file is updated and redeployed, **Then** the same validation, safe transition, legacy-grant retirement, and verification rules apply to the former and replacement groups.

### Edge Cases

- The user completes authentication but omits required identity, tenant, or audience evidence; access is denied.
- A user's email or display name changes; the same immutable tenant identity retains the intended assignment.
- An Admin enters a valid-looking object identifier for an identity that has not completed a configured-tenant sign-in; onboarding is rejected because administrator-supplied identifiers alone do not prove tenant ownership and cannot stage a profile.
- An Admin attempts to onboard an identity from another tenant or uses an email address in place of the immutable object identifier; the operation is rejected.
- The same Entra identity is onboarded under a changed email address or display name; presentation data is updated without creating another application identity.
- Two tenants contain users with the same email address; only the identity from the configured tenant can be authorized.
- In legacy individual mode, the database administrator is not an enabled interactive tenant member user; individual bootstrap is rejected. In group mode, the configured security group is a valid administration principal, but the group itself never signs in as a person.
- A recruiter assignment omits organization or department scope; the assignment is rejected rather than granting broad access.
- A selected default department is not among the user's active department memberships in the selected organization; the operation is rejected.
- A user's default department is retired or its membership is revoked; a valid replacement must be selected before the change can complete unless the entire organization membership is being revoked.
- Concurrent onboarding requests target the same tenant and object identifiers; they converge without duplicate identities, memberships, preferences, or assignments.
- A user is assigned to a department without membership in its parent organization; the assignment is rejected.
- A user has valid memberships in multiple organizations or departments; permissions are combined only for the applicable scopes and never broadened across organizations.
- A department is moved to another organization; the operation is rejected because departments are organization-specific and cannot be reparented.
- An operator attempts to retire an organization's only active department or a department referenced by active jobs or memberships; the operation is rejected until valid replacements are assigned.
- A job references a department from a different organization; creation or update is rejected.
- An Organization Admin attempts to grant application-wide Admin or modify another organization's departments or assignments; the operation is denied and audited.
- A configured role group is renamed without changing its object identifier; authorization remains unchanged. A group is deleted and recreated with the same name but a new identifier, duplicated, or assigned conflicting scopes; affected access fails closed until explicitly reconciled.
- An active session outlives a role change; the next authorization refresh or protected request enforces the current assignment.
- The identity provider is unavailable; protected operations remain denied and the user receives a retryable sign-in error without application data leakage.
- Repeated or concurrent bootstrap runs target the same configured principal; the result remains one effective administration configuration and no duplicate personal grants.
- A valid administration-group identifier and an old individual bootstrap identifier are both populated; the group is authoritative and invalid group configuration never triggers individual fallback.
- The administration group contains a nested group, guest, or non-user principal, even alongside eligible direct members; group validation rejects this unsupported membership model. A group containing only disabled users is rejected because it has no eligible administrator.
- A direct group member has no prior profile or has an ordinary pending profile; verified membership enables automatic admin onboarding. A disabled application profile remains disabled.
- A group member has many other directory memberships and sign-in evidence is incomplete; the application must obtain sufficient valid evidence through the supported authorization path or deny with an actionable recovery message, never infer authority from a stored Admin label.
- A member removed from the group retains old individual assignments, an existing session, or seeded memberships; none can preserve group-derived Admin authority after the revocation deadline.
- The original individual administrator is outside the replacement group; migration must retire that individual's legacy application and bootstrap authority, not retain an undocumented break-glass path.
- Deployment changes only one stack or only one administration surface before failing; readiness must report the mismatch and partial state, retain a recoverable administration path, and converge on rerun.
- A group migration targets a reused SQL server with an existing user administrator; the administrator designation may change explicitly without recreating the server, database, schema, or stored application data.
- The group loses its last eligible direct member after deployment; group-mode authorization remains fail closed and recovery requires an authorized operator to restore membership or explicitly deploy a validated replacement, never automatic reactivation of the old individual.
- The Stack B navigation is collapsed and the user follows a deep link, refreshes the current screen, encounters an error screen, or navigates with browser history; the expand control remains available and the screen remains usable.
- The navigation-audit operation fails or times out; the current navigation state remains unchanged, no browser-session preference is overwritten, and the user receives a visible retryable error notification.
- The user's role changes while the Stack B navigation is collapsed; expanding it shows only currently authorized destinations and does not restore stale links.
- A long navigation label, browser zoom, translated text, or narrow viewport cannot fit in the expanded menu; the menu remains operable without overlapping page content or losing the collapse control.
- Motion reduction is requested; collapsing and expanding the Stack B navigation does not depend on animation to communicate state or delay interaction.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The system MUST support a configured Entra authentication mode for organizational user sign-in.
- **FR-002**: Entra mode MUST accept identities only from the tenant declared by the active environment definition file and MUST validate that each sign-in is intended for this application.
- **FR-003**: The system MUST identify a user by immutable tenant and object identifiers; email, username, and display name MUST NOT be authorization keys.
- **FR-004**: Authentication and authorization MUST be enforced for both user-interface navigation and every protected server operation.
- **FR-005**: An authenticated identity with neither a valid application-role assignment nor verified entitlement through the configured system-administration group MUST be denied access by default. A pre-existing individual assignment MUST NOT be a prerequisite for group-derived Admin authority.
- **FR-006**: The supported application roles MUST be `admin`, `organization_admin`, `recruiter`, and `business_panel`, presented to operators as Admin, Organization Admin, Recruiter, and Analytics Viewer respectively.
- **FR-007**: The authorization hierarchy MUST place application-wide Admin above Organization Admin, and Organization Admin above organization-scoped Recruiter and Analytics Viewer permissions. A verified global Admin MUST have complete application permissions across every organization and department; lower roles MUST remain limited to their assigned scopes.
- **FR-008**: Every application user, including application-wide Admin, MUST be registered in one or more organizations and in at least one department within each registered organization; every department membership MUST reference a department in that same organization. For verified administration-group members, the system MUST establish the required initial memberships and explicit default context automatically; those context memberships MUST NOT limit global Admin permissions.
- **FR-009**: A user MAY have memberships and role assignments in multiple organizations and multiple departments. Except for explicitly global Admin authority, authorization MUST evaluate active assignments applicable to the requested resource, use the highest permitted role within that exact scope, and MUST NOT transfer authority between organizations.
- **FR-010**: Missing, malformed, expired, disabled, out-of-scope, or irreconcilably conflicting assignments MUST fail closed.
- **FR-011**: Each organization MUST contain one or more active departments, and each department MUST belong to exactly one organization and MUST NOT be shared or moved between organizations.
- **FR-012**: Every job MUST be advertised in exactly one organization and for exactly one active department belonging to that organization; mismatched organization/department pairs MUST be rejected.
- **FR-013**: An Organization Admin MUST be authorized to administer departments and organization-scoped user roles only within each organization for which that user has an active Organization Admin assignment.
- **FR-014**: An Organization Admin MUST NOT create, grant, change, or revoke application-wide Admin access, administer another organization, or broaden an assignment beyond the admin's own organization scope.
- **FR-015**: Organization, department, membership, job-scope, and role-assignment changes MUST preserve referential integrity and MUST be denied when they would leave an organization without an active department or leave an active job or membership with an invalid scope.
- **FR-016**: Entra mode MUST disable local password login, default shared credentials, password changes, and password-reset workflows.
- **FR-017**: An explicitly configured local-development simple mode MAY retain the existing username/password workflow, but it MUST remain isolated from Entra-mode role assignments and MUST NOT be an Entra-mode fallback.
- **FR-018**: Both application stacks MUST produce equivalent authentication, role, scope, allow, deny, sign-out, and session-expiration outcomes in the same environment.
- **FR-019**: The system MUST support initial database bootstrap and application-admin readiness using either the configured administration security group or, only when no group is configured, the legacy designated individual administrator. Group-mode bootstrap MUST prepare the application schema, initial organization and department, default context, and group-admin authority without requiring a named user-specific Admin grant.
- **FR-020**: Bootstrap MUST validate the configured principal's tenant, principal type, and selected SQL Entra administrator designation. Group mode MUST accept the configured security group and eligible direct user members; legacy mode MUST validate the designated enabled interactive member user. Non-user principals MUST NOT become interactive application identities.
- **FR-021**: Bootstrap MUST be safe under repeated or concurrent execution and converge on one active administration configuration, no duplicate equivalent personal grants, and one consistent initial organization, department, and default context. Legacy mode MUST retain at most one active seeded Admin assignment for the designated individual.
- **FR-022**: Database ownership, Azure subscription RBAC, and Entra authentication MUST NOT independently grant an application role; access MUST require an explicit valid application-role assignment or verified membership in the configured group explicitly bound to application-wide Admin authority.
- **FR-023**: Before any feature-related Azure discovery or change, operator workflows MUST verify that both the active tenant and subscription match the values declared by the active environment definition file; a mismatch MUST stop the operation before any change.
- **FR-024**: Configuration examples and documentation MUST use the tenant and subscription from the active environment definition file as the authoritative target and MUST not silently fall back to another Azure context.
- **FR-025**: The system MUST record auditable events for successful sign-in, denied sign-in, sign-out, role resolution failure, organization or department changes, membership changes, role assignment or revocation, and each seed attempt without recording credentials or reusable sign-in artifacts.
- **FR-026**: Role and membership changes, including administration-group membership changes, and identity disablement MUST take effect no later than the next authorization refresh and within 15 minutes for an otherwise active session after the authoritative change becomes effective.
- **FR-027**: Operator documentation MUST explain prerequisites, role hierarchy and scopes, organization and department membership, individual and group bootstrap, automatic group-admin access, environment-file migration and replacement, assignment to other users, Organization Admin delegation, verification, role changes, revocation, wrong-tenant recovery, partial-state recovery, and explicit rollback.
- **FR-028**: The role-assignment guide MUST document both operator-managed Entra group assignment and application-managed organization-scoped delegation, and MUST distinguish Entra group membership, application roles, application organization/department membership, Azure RBAC, and Azure SQL database permissions.
- **FR-029**: The documented least-privilege path MUST not require an ordinary application user or Organization Admin to receive subscription-level privileges, database-owner rights, or directory-wide read permissions.
- **FR-030**: Sign-in and access-denied experiences MUST provide a clear next action without exposing internal authorization details or information about other users.
- **FR-031**: When Entra mode is active, both stacks MUST replace the local password-oriented User Management entry point with an Entra Access Management experience; local password creation, password reset, and password status controls MUST NOT be displayed or callable from that experience.
- **FR-032**: When simple mode is active, both stacks MUST retain the existing local User Management experience and MUST NOT expose Entra Access Management operations.
- **FR-033**: Entra Access Management MUST allow an application Admin to identify a tenant-verified profile established by a prior configured-tenant sign-in using its immutable object identifier and manage the profile's presentation details, active state, organization memberships, department memberships, explicit default department per organization, and scoped role assignments. An administrator-supplied object identifier alone MUST NOT create or stage a profile. This manual-onboarding restriction MUST NOT require a verified administration-group member to complete a separate pending-profile or scoped-grant procedure before receiving Admin access.
- **FR-034**: The initial onboarding action MUST create or reactivate the Entra-linked application identity, one organization membership, one or more department memberships, one default-department selection, and one valid scoped role assignment as a single all-or-nothing application operation.
- **FR-035**: Each active organization membership MUST have exactly one explicit default department selected from that user's active department memberships in the same organization; list order, creation order, names, and client-side sorting MUST NOT determine the default.
- **FR-036**: A default-department selection MUST affect only the user's initial organization/department context and MUST NOT grant access beyond active memberships and role assignments.
- **FR-037**: Entra onboarding and update operations MUST be idempotent by tenant and object identifiers, MUST preserve unrelated scopes, and MUST prevent duplicate active identities, memberships, defaults, or equivalent role assignments under repeated or concurrent requests.
- **FR-038**: Application Admins MAY manage all organization-scoped roles and memberships. Organization Admins MAY use the same Entra Access Management experience only for users, departments, defaults, and delegated roles inside their authorized organizations and MUST remain subject to FR-014.
- **FR-039**: Granting or revoking application-wide Admin authority MUST require the separately controlled platform-administration procedure. In group mode, that procedure MUST use the configured security group and direct membership; organization-scoped onboarding MUST NOT grant global Admin or modify the configured administration group.
- **FR-040**: Entra Access Management MUST provide list, search, inspect, onboard, edit, disable, reactivate, and targeted role-revocation workflows with explicit loading, empty, validation, conflict, success, and failure states; asynchronous failures MUST produce visible error notifications in both stacks.
- **FR-041**: The system MUST show a confirmation summarizing the target identity and resulting organization, department, default, and role scope before an access grant, scope reduction, disablement, or final-role revocation is committed.
- **FR-042**: Every Entra Access Management mutation MUST be authorized on the server, preserve referential integrity, and append one correlated audit outcome that identifies the actor, target immutable identity, affected scopes, requested action, and success or failure without recording credentials or reusable tokens.
- **FR-043**: Stack B MUST provide one consistent collapse/expand control for the left navigation on every screen that uses the authenticated application shell; the capability MUST NOT be limited to three-panel or other selected screens.
- **FR-044**: Collapsing the Stack B navigation MUST release its expanded layout width to the current screen rather than only hiding labels or making the navigation visually transparent.
- **FR-045**: A visible expand control MUST remain available whenever the Stack B navigation is collapsed, and the user MUST be able to collapse or expand it without changing screens, losing entered data, or restarting the current task.
- **FR-046**: The Stack B navigation state MUST remain consistent while the user navigates among application screens in the same browser session, including deep-linked, loading, empty, error, and access-denied screens that use the application shell.
- **FR-047**: The Stack B collapse/expand control MUST expose its current state and action to assistive technology, support keyboard operation and visible focus, and remain usable at supported zoom and viewport sizes.
- **FR-048**: Stack B screens MUST reflow after a navigation-state change without incoherent overlap, clipped primary controls, unreadable panels, or avoidable horizontal page scrolling; dense three-panel screens MUST allocate the released width across their work area.
- **FR-049**: Compact-screen overlay navigation and desktop width-releasing navigation MUST present the same recognizable control and state meaning without allowing one behavior to leave the other inaccessible or contradictory after a viewport change.
- **FR-050**: Navigation collapse or expansion MUST NOT change authorization, expose unauthorized destinations, alter the active route, or discard unsaved user input.
- **FR-051**: Each authenticated user-triggered Stack B navigation collapse or expansion MUST append one immutable audit outcome containing the actor, action, correlation identifier, and timestamp before changing or persisting navigation state. If audit persistence fails, the navigation state and stored preference MUST remain unchanged and the UI MUST show a visible error notification.

- **FR-052**: The active environment definition file MUST support one application-specific system-administration security-group object identifier. When populated, that group MUST be the sole source of human application-wide Admin authority for the environment and MUST take precedence over legacy individual-bootstrap settings. When absent, existing individual-mode behavior MUST remain unchanged; an invalid populated value MUST fail validation, not trigger fallback.
- **FR-053**: The selected group MUST be a security-enabled group in the configured tenant, identified by immutable object identifier rather than name and dedicated to direct tenant-member user membership. Group validation MUST reject nested-group, guest, and non-user members, including mixed membership, so neither application nor database bootstrap depends on nested inheritance. Only enabled direct users MUST qualify for authority; disabled users and unrelated group memberships MUST NOT grant it.
- **FR-054**: Every eligible direct member MUST receive global Admin authority on the first authorized application access after effective membership, without per-user app-role assignment, manual application onboarding, direct database edits, or redeployment. Required personal profiles, initial organization and department memberships, and explicit defaults MUST be established or reconciled automatically and idempotently without reactivating a disabled application identity or replacing an existing valid default.
- **FR-055**: Group-derived Admin MUST match the complete application permission inventory of individually bootstrapped Admin, including all system configuration, user and organization access management, job administration, and operational-administration capabilities in both UI and protected server operations. No extra organization-scoped grant MUST be required for global operations.
- **FR-056**: Current verified group entitlement, not a persisted personal Admin label or historical bootstrap record, MUST determine group-derived authority. Removal, directory disablement, or application disablement MUST terminate that authority within FR-026's deadline; independent valid scoped roles MUST be preserved and evaluated normally.
- **FR-057**: Normal deployment MUST reconcile the configured group's application Admin binding, the sign-in evidence required to verify its members, and its designation as the selected Azure SQL server's Entra administrator. Eligible direct members MUST be able to perform the documented application-database initialization, authorization seeding, and bootstrap maintenance with their own identities, without an individual bootstrap grant, shared credential, or impersonation of the original administrator.
- **FR-058**: Bootstrap and migration MUST preserve existing schema objects and application data and MUST operate on reused SQL resources as well as fresh resources. This feature MAY change the explicitly selected SQL Entra administrator and deployment-managed bootstrap permissions, but MUST NOT recreate the SQL server, database, application registrations, or workload identities as a means of changing administration.
- **FR-059**: An operator MUST be able to migrate an existing individual-admin environment, or replace its administration group, by changing the documented active environment-file settings and running the normal deployment workflow. All included stacks, application authorization, SQL administration, and bootstrap readiness MUST converge without source changes, manual portal reconciliation, manual data edits, or per-member grants.
- **FR-060**: Successful migration MUST retire replaced individual bootstrap and direct application Admin authority and obsolete deployment-managed database-bootstrap grants. A former administrator outside the configured group MUST NOT retain global Admin through old configuration, role claims, assignments, sessions, or seed records; a former administrator inside it MUST retain authority only through current group membership. Unrelated scoped grants, independently managed database permissions, identities, and audit history MUST remain intact.
- **FR-061**: Deployment preflight MUST verify the declared Azure context, group identity and type, at least one eligible direct user member, required operator permissions, selected SQL target, and required application binding prerequisites before changing administration. The prior application-admin path MUST NOT be retired until at least one eligible replacement member's application and database-bootstrap authorization have been verified.
- **FR-062**: Deployment, bootstrap, migration, and recovery MUST be idempotent and safe under concurrent or repeated execution. Failure after any changes begin MUST report the actual completed and incomplete administration state, never report successful readiness, and provide a documented recoverable rerun or explicit rollback without silently restoring legacy individual authority.
- **FR-063**: Renaming the configured group MUST NOT change authority. Deletion or recreation under a different object identifier MUST NOT transfer authority implicitly; replacement and rollback MUST require an explicit environment-file selection and the same validated deployment procedure.
- **FR-064**: Configuration transitions, bootstrap, automatic group-admin onboarding, denied group-admin resolution, legacy-grant retirement, and recovery MUST produce correlated auditable outcomes identifying the actor, configured principal, affected user where applicable, target environment, and result without recording credentials or reusable sign-in evidence.
- **FR-065**: Operator documentation and blank environment templates MUST cover group selection, direct-membership eligibility, least-privilege deployment prerequisites, database bootstrap, automatic onboarding, individual-to-group migration, group replacement, revocation, invalid configuration, interrupted deployment, and explicit rollback. Verification MUST distinguish application Admin access, SQL bootstrap access, current membership, and obsolete individual grants.
- **FR-066**: Group-mode authorization MUST require sufficient valid evidence of membership in the specifically configured group. Missing, truncated, expired, or otherwise unverifiable evidence MUST produce a safe denial and actionable recovery guidance; unrelated direct Admin claims, Azure RBAC, SQL ownership, and cached personal assignments MUST NOT substitute for membership proof. Standard deployment MUST establish the required evidence configuration without undocumented manual claim-setting changes.

### Security and Configuration Constraints *(mandatory)*

- **SCF-001**: `ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID` MUST identify the sole administration group when group mode is selected. `ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID` MUST remain the legacy individual setting and MUST NOT accept a group identifier. `APP_AUTH_MODE`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, existing application identifiers, `ENTRA_ADMIN_APP_ROLE_ID`, SQL target coordinates, `ENTRA_BOOTSTRAP_ORGANIZATION_NAME`, and `ENTRA_BOOTSTRAP_DEPARTMENT_NAME` MUST retain their documented purposes and be resolved from the same active environment definition.
- **SCF-002**: Concrete group, user, tenant, subscription, application, and resource identifiers and all environment-specific or secret values MUST exist only in untracked environment files. Committed environment templates MUST leave those values blank; examples and diagnostics MUST NOT expose secrets or copy concrete environment settings.
- **SCF-003**: Group membership MUST grant only the application's global Admin authority and the explicitly configured SQL administration/bootstrap access. It MUST NOT grant Azure subscription RBAC, directory-administrator roles, authority over other applications or SQL servers, or a local-password fallback. Deployment operators still require separately authorized permissions for infrastructure and directory changes.
- **SCF-004**: Product Admin and database-bootstrap authority MUST remain separate from Microsoft 365 source authorization. Group members MUST still use the existing per-user delegated source-connection and consent requirements; this amendment MUST NOT introduce application-only source access, fallback readers, or deployment-time source allow-lists.

### Scope Boundaries

**In scope**:

- Tenant-bound Entra sign-in and sign-out for Stack A and Stack B.
- Application-role resolution and enforcement for application-wide Admin, Organization Admin, Recruiter, and Analytics Viewer behavior.
- Organization-scoped departments, user memberships, role assignments, and job authorization boundaries.
- Mode-specific user administration that replaces local password management with Entra Access Management in Entra mode.
- Transactional onboarding and lifecycle management for Entra-linked application identities, memberships, explicit default departments, and scoped assignments.
- A consistent Stack B left-navigation collapse/expand capability across all application-shell screens, with additional workspace benefit for dense multi-panel views.
- Application-specific security-group administration with automatic, direct-member global Admin access and an idempotent group-based database bootstrap.
- Environment-file-driven migration from an individual administrator to the configured group, including explicit replacement of the selected SQL Entra administrator, retirement of legacy grants, verification, recovery, and group replacement.
- Backward-compatible individual bootstrap only when no administration group is selected.
- Operator documentation for assigning, validating, changing, and revoking other users' roles.
- Preservation of simple authentication only for explicitly configured local-development use.

**Out of scope**:

- Changing Azure subscription RBAC, directory-administrator roles, unrelated database permissions, or SQL administration outside the explicitly configured server and bootstrap scope.
- Nested-group inheritance, a second parallel human global-admin authority, or automatic retention of the former individual as a break-glass administrator in group mode.
- Provisioning users, guest invitations, licenses, conditional-access policy, or multi-factor authentication policy.
- Treating the in-application access-management experience as an Entra directory editor; target identities must already exist in the configured tenant.
- Supporting consumer identities, personal Microsoft accounts, or users from arbitrary tenants.
- Building a general-purpose identity governance or access-review product.
- Changing job content or workflows beyond requiring a valid organization and department scope.
- Redesigning Stack A navigation or changing the information architecture of either stack.

### Key Entities

- **Application Identity**: A tenant-bound user represented by immutable tenant and object identifiers, with display attributes used only for presentation and audit context.
- **Organization**: A top-level application authorization boundary that owns one or more departments, jobs, user memberships, and organization-scoped role assignments.
- **Department**: A unit belonging to exactly one organization; department identity is meaningful only with its parent organization.
- **Organization Membership**: The association registering a user with an organization.
- **Department Membership**: The association registering a user with a department in one of the user's organizations.
- **Default Department Selection**: The single active department membership chosen as the user's initial context within one organization; it is a navigation preference and never an independent authorization grant.
- **Application Role**: One of admin, organization_admin, recruiter, or business_panel (Analytics Viewer), defining capabilities at the application, organization, or department level.
- **Role Assignment**: The association between an application identity or explicitly configured access group and a role at a specific application, organization, or organization/department scope, including status, source, and audit context. Personal records of group-derived Admin authority cannot authorize independently of current eligible membership.
- **Role Group Mapping**: The association between a tenant-local access group and one application role and scope, including the configured global administration group used for normal administration and bootstrap.
- **System Administration Configuration**: The environment's selected administration principal, either the configured security group or the legacy individual when no group is selected, bound to application Admin and the selected SQL Entra administrator designation.
- **Job Scope**: The required pairing of one organization and one department owned by that organization for an advertised job.
- **Admin Seed Definition**: The configured administration principal, selected database-administration designation, and initial organization/department context used to establish bootstrap readiness without requiring a user-specific grant in group mode.
- **Administration Transition**: An auditable change from the prior individual or group to the configured group, with validation, replacement-access verification, legacy-authority retirement, and recoverable completion status.
- **Authorization Audit Event**: A record of authentication, denial, assignment, revocation, conflict, or seed outcomes with actor, subject, time, result, and correlation context.

### Dependencies

- A tenant-local application registration and corresponding enterprise application exist or can be created in the tenant declared by the active environment definition file.
- The Azure database defined in the active environment definition file is reachable through the supported operator or group-member administration path, and the selected SQL server's Entra administrator designation can be validated or deliberately changed by an authorized deployment operator.
- The application-specific security group already exists in the configured tenant, has at least one eligible direct user member before migration, and can be bound to the application using the tenant's available group-assignment capabilities and licensing.
- Operators can validate group identity, direct membership, user eligibility, application bindings, and SQL administrator state using permissions scoped to the required deployment and verification activities.
- Both application stacks can receive the same environment-specific identity and role-mapping configuration.
- Ordinary scoped-role users can complete one configured-tenant sign-in to establish a denied pending profile before an administrator grants access. Eligible administration-group members instead receive automatic verified onboarding; ordinary users do not need broad directory-read privileges.

### Assumptions

- The active environment definition file is the authoritative source for the tenant and subscription; values in older files or active command-line contexts are not trusted implicitly.
- Group mode is selected by a populated `ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID`; existing individually administered environments remain unchanged until that setting is deliberately populated and deployed.
- Supported administration-group membership means direct workforce member users in the configured tenant, with authority limited to enabled users. The group's owners maintain a direct-user-only membership policy; nested-group, guest, and non-user membership is unsupported and fails validation. The group is an authorization principal, not an interactive user identity.
- Migration replaces the previous individual's legacy global-admin and deployment-managed bootstrap authority; that individual keeps global authority only while an eligible direct member of the configured group. Independently managed permissions are not silently removed.
- Group membership is managed through authorized Entra administration outside the application. Organization Admins continue to use application-managed, audited scoped assignments without Azure, SQL, directory-administrator, or Microsoft Graph privileges.
- In-application onboarding manages TalentMatch authorization state only. It does not create, invite, enable, disable, or delete the underlying Entra directory identity.
- An administrator selects or supplies the immutable object identifier of an existing tenant-verified pending profile during ordinary scoped onboarding. Verified administration-group membership is a separate authorized onboarding and entitlement path, not an administrator-supplied identity assertion.
- Application-wide Admin is reserved for the configured administration principal and its verified eligible users. Organization Admin is the standard delegated administrative role and remains organization-scoped.
- A user may hold different roles in different organizations or departments; permissions are resolved independently for the requested scope rather than collapsed into one tenant-wide role.
- The current `business_panel` runtime role corresponds to the PRD's Analytics Viewer persona and will be shown by that friendly label while retaining the existing role value.
- Existing local users and password records are not automatically converted into Entra identities.
- Access-denial and authorization audit records follow the application's existing security audit retention policy.
- Stack B sign-in screens that do not render the authenticated application shell do not need to display a left-navigation control; every screen within that shell does.
- The user's collapse/expand choice is retained for the current browser session; long-term cross-device preference synchronization is not required.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: In acceptance testing, 100% of valid assigned users from the configured tenant can sign in to both stacks and reach the same role-appropriate experience.
- **SC-002**: In negative testing, 100% of wrong-tenant, unassigned, disabled, malformed, and conflicting identities are denied before protected data or actions are exposed.
- **SC-003**: Running bootstrap 10 times in each supported administration mode, including at least two concurrent attempts, results in one effective administration configuration, zero duplicate identities or equivalent grants, and no loss of existing application records; legacy mode retains exactly one active seeded Admin assignment for its designated user.
- **SC-004**: An operator following only the role-assignment guide can assign, verify, change, and revoke each organization-scoped role for a test user without granting Azure subscription privileges, database-owner rights, or undocumented access; global Admin and its explicit database-bootstrap authority use the separately controlled administration procedure.
- **SC-005**: Recruiter authorization tests show zero access to jobs outside an assigned organization/department membership, Organization Admin tests show zero successful changes outside assigned organizations, and Analytics Viewer tests show zero successful mutating actions.
- **SC-006**: Role revocation or identity disablement blocks new protected actions within 15 minutes for 100% of tested active sessions.
- **SC-007**: Cross-stack parity tests produce identical allow or deny results for every supported role and every documented negative case.
- **SC-008**: Security review finds no default shared Entra-mode credentials, no local-password fallback in Entra mode, and no path where Azure RBAC or database ownership alone grants application access.
- **SC-009**: Operator acceptance testing completes first-admin seeding and one additional-user role assignment using only the documented procedures, with no undocumented intervention.
- **SC-010**: In acceptance testing, 100% of users with multiple organization or department memberships receive the expected permissions for each tested scope and zero permissions transferred between organizations.
- **SC-011**: In data validation testing, 100% of attempts to create a job with a mismatched organization/department pair, orphan a membership, move a department between organizations, or leave an organization without an active department are rejected.
- **SC-012**: Organization Admin acceptance testing creates a department and assigns an organization-scoped user role without platform-operator assistance or access outside the assigned organization.
- **SC-013**: In Entra-mode acceptance testing, 100% of user-administration entry points in both stacks open Entra Access Management and expose zero password creation, password reset, or local-credential controls; in simple mode, 100% open the existing local User Management experience instead.
- **SC-014**: For 6 onboarding attempts covering each organization-scoped role, including 2 repeated and 2 concurrent submissions, each successful target has exactly one Entra-linked application identity, one requested organization membership, the requested department memberships, exactly one default department for that organization, and no duplicate equivalent active assignment.
- **SC-015**: In failure testing for invalid tenant identity, organization, department, default department, role scope, and actor authority, 100% of rejected onboarding requests leave the target's pre-request authorization state unchanged.
- **SC-016**: After the target user's configured-tenant sign-in has established a pending profile, Application Admins can complete standard Entra user onboarding in under 3 minutes using only the application UI, and Organization Admins can complete the same task for their own organization without platform-operator assistance.
- **SC-017**: In default-context testing, 100% of users with memberships in multiple departments enter each organization through its explicitly selected default department, while authorization tests show zero additional permissions caused by that default selection.
- **SC-018**: In an inventory-based acceptance test, 100% of Stack B screens using the application shell expose the same collapse/expand capability and retain the selected navigation state while moving between every tested route.
- **SC-019**: On each supported desktop viewport, collapsing the Stack B navigation makes its previously occupied width available to page content within 1 second, with zero overlapping controls, clipped primary actions, or new page-level horizontal scrolling across the tested screen inventory.
- **SC-020**: On the primary three-panel Stack B views, all three panels remain visible and usable after collapsing or expanding navigation at supported viewport sizes, and the collapsed state provides measurably more horizontal work area than the expanded state.
- **SC-021**: Keyboard and assistive-technology acceptance tests complete collapse, cross-screen navigation, and expansion with 100% successful operation, visible focus, and correctly announced expanded or collapsed state.
- **SC-022**: Across supported compact and desktop viewport transitions, the navigation and its restore control remain reachable in 100% of tested cases without route changes, lost form input, or exposure of unauthorized destinations.
- **SC-023**: In navigation-audit acceptance testing, 100% of successful authenticated collapse and expansion requests produce exactly one immutable correlated audit outcome, while 100% of simulated audit failures preserve the prior navigation state and stored preference and display a visible error notification.
- **SC-024**: In a fresh group-mode deployment with two eligible direct members, both members can bootstrap the application database and obtain the complete system-admin capability set in both stacks, with zero direct user-specific Admin grants or manual member-onboarding steps.
- **SC-025**: Adding a third previously unknown eligible user to the configured group requires zero application configuration changes, deployments, or individual grants before that user receives global Admin on the first sign-in with effective membership; existing valid defaults and unrelated scoped access remain unchanged.
- **SC-026**: A populated individually administered test environment migrates through the documented environment-file edit and normal deployment alone, preserving 100% of existing application records, audit history, unrelated scoped grants, and workload identities without resource recreation.
- **SC-027**: After migration, 100% of tested former-admin sessions outside the replacement group lose legacy global-admin authority within the 15-minute window, and the former user cannot bootstrap through the replaced individual administrator designation. A former admin inside the group retains authority only while eligible membership remains effective.
- **SC-028**: Membership-removal and identity-disablement tests across both stacks leave zero effective group-derived Admin grants after the 15-minute deadline, while 100% of independently valid scoped-role outcomes remain unchanged.
- **SC-029**: Negative tests for wrong-tenant groups, non-security groups, no eligible direct members, nested or mixed prohibited membership, guests, disabled identities, missing membership evidence, and invalid populated group configuration even when legacy settings exist produce zero unauthorized grants, zero silent individual fallbacks, and zero successful-readiness reports for incomplete transitions.
- **SC-030**: Ten repeated deployment/bootstrap attempts, including two concurrent attempts and interrupted-transition reruns, converge on one administration configuration with zero duplicate grants, zero reactivated legacy Admin paths, and no data loss.
- **SC-031**: Failure tests before legacy-authority retirement leave at least one verified administrator path available; every injected later-stage failure reports the actual partial state and can be resolved through the documented rerun or explicit rollback without manual data edits.
- **SC-032**: Cross-stack acceptance tests produce identical outcomes for every group-admin lifecycle and migration scenario, and group members pass 100% of the existing global-admin capability inventory without extra organization-specific grants.
- **SC-033**: Acceptance tests show that group renaming preserves authority, explicit group replacement retires the previous group's authority, unconfigured replacement identities receive none, and 100% of bootstrap, automatic-onboarding, transition, retirement, and recovery operations have correlated audit outcomes without reusable credentials.
