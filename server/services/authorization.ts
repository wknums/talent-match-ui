import type {
  AdminEntitlement,
  AuthorizationSource,
  AuthErrorCode,
  DirectoryAdministrationEvidence,
  RoleAssignment,
  RoleGroupMapping,
  UserRole,
} from '../../src/types/index.js'
import { randomUUID } from 'node:crypto'
import type { AdministrationRepository, AdministrationTarget } from '../storage/types.js'
import type { EntraAccessManagementRepository } from '../storage/repos/access-management-repo.js'
import type { DirectoryAdministrationProvider } from './directory-administration.js'
import type { NormalizedEntraClaims } from './entra-token.js'
import type { StoredUser } from '../storage/repos/user-repo.js'
import { getAuthorizationErrorMessage } from './authorization-errors.js'

export { getAuthorizationErrorMessage } from './authorization-errors.js'

const roleLabels: Record<UserRole, string> = {
  admin: 'Admin',
  organization_admin: 'Organization Admin',
  recruiter: 'Recruiter',
  business_panel: 'Analytics Viewer',
}

const roleRank: Record<UserRole, number> = {
  admin: 4,
  organization_admin: 3,
  recruiter: 2,
  business_panel: 1,
}

export interface AuthorizationDepartmentMembership {
  departmentId: string
  departmentName: string
}

export interface AuthorizationMembership {
  organizationId: string
  organizationName: string
  defaultDepartmentId: string | null
  departments: AuthorizationDepartmentMembership[]
}

export interface ServerAuthorization {
  role: UserRole
  roleLabel: string
  organizationId: string | null
  departmentId: string | null
  assignmentSource: AuthorizationSource
}

export interface ServerAuthorizationContext {
  userId: string
  tenantId: string
  objectId: string
  username: string
  fullName: string
  email: string | null
  globalRole: 'admin' | null
  authorizationVersion: number
  memberships: AuthorizationMembership[]
  authorizations: ServerAuthorization[]
  tokenIssuedAt: string
  refreshRequiredAt: string
  administrationMode?: 'group' | 'individual'
  authorityVersion?: number
  adminEntitlement?: AdminEntitlement | null
}

type EntraProfile = Required<Pick<StoredUser, 'userId' | 'username' | 'fullName' | 'createdAt'>>
  & Pick<StoredUser, 'email' | 'role' | 'entraTenantId' | 'entraObjectId'>

export interface AuthorizationRepositories {
  administration?: AdministrationRepository
  accessManagement?: Pick<EntraAccessManagementRepository, 'convergeSystemAdministratorContext'>
  users: {
    getByEntraIdentity(tenantId: string, objectId: string): Promise<StoredUser | undefined>
    upsertEntraProfile(profile: EntraProfile): Promise<StoredUser>
    update(userId: string, fields: { lastLogin?: string }): Promise<void>
  }
  organizations: {
    getAuthorizationMemberships(userId: string): Promise<AuthorizationMembership[]>
  }
  roleAssignments: {
    getActiveForIdentity(tenantId: string, objectId: string): Promise<RoleAssignment[]>
    getGroupMappingsByIds(mappingIds: string[]): Promise<RoleGroupMapping[]>
  }
}

export interface AuthorizationResolverOptions {
  bootstrapObjectId?: string
  now?: () => Date
  administrationTarget?: AdministrationTarget
  requireCommittedConfiguration?: boolean
  directory?: Pick<DirectoryAdministrationProvider, 'getGroupEvidence' | 'getIndividualEvidence' | 'getUserEvidence'>
}

export class AuthorizationError extends Error {
  readonly code: AuthErrorCode
  readonly statusCode: 403
  readonly pendingProfileCreated: boolean
  administrationDetails?: { principalObjectId: string; targetKey: string; authorityVersion: number }

  constructor(code: AuthErrorCode, pendingProfileCreated = false) {
    super(getAuthorizationErrorMessage(code))
    this.name = 'AuthorizationError'
    this.code = code
    this.statusCode = 403
    this.pendingProfileCreated = pendingProfileCreated
  }
}

function requireMembership(
  memberships: AuthorizationMembership[],
  role: UserRole,
  organizationId: string | undefined,
  departmentId: string | undefined,
) {
  if (role === 'admin') {
    if (organizationId || departmentId) throw new AuthorizationError('scope_unmapped')
    return
  }
  if (!organizationId) throw new AuthorizationError('scope_unmapped')
  const organization = memberships.find(item => item.organizationId === organizationId)
  if (!organization) {
    throw new AuthorizationError('membership_missing')
  }
  if (role === 'organization_admin' && departmentId) throw new AuthorizationError('scope_unmapped')
  if (role === 'recruiter' && !departmentId) throw new AuthorizationError('scope_unmapped')
  if (departmentId && !organization.departments.some(item => item.departmentId === departmentId)) {
    throw new AuthorizationError('membership_missing')
  }
}

function validateMembershipDefaults(memberships: AuthorizationMembership[]) {
  if (memberships.some(membership =>
    !membership.defaultDepartmentId
    || !membership.departments.some(department => department.departmentId === membership.defaultDepartmentId))) {
    throw new AuthorizationError('membership_missing')
  }
}

function validateAssignmentIdentity(
  assignment: RoleAssignment,
  user: StoredUser,
  claims: NormalizedEntraClaims,
) {
  if (
    assignment.status !== 'active'
    || assignment.userId !== user.userId
    || assignment.tenantId !== claims.tenantId
    || assignment.userObjectId !== claims.objectId
  ) {
    throw new AuthorizationError('assignment_revoked')
  }
}

function validateGroupAssignment(
  assignment: RoleAssignment,
  mapping: RoleGroupMapping | undefined,
  claims: NormalizedEntraClaims,
) {
  if (!assignment.roleGroupMappingId || !mapping || !mapping.enabled) {
    throw new AuthorizationError('assignment_revoked')
  }
  if (
    mapping.tenantId !== claims.tenantId
    || mapping.role !== assignment.role
    || mapping.organizationId !== assignment.organizationId
    || mapping.departmentId !== assignment.departmentId
  ) {
    throw new AuthorizationError('scope_unmapped')
  }
  if (!claims.roles.includes(assignment.role)) throw new AuthorizationError('role_missing')
  if (!claims.groups.includes(mapping.groupObjectId)) throw new AuthorizationError('assignment_missing')
}

function validateDelegatedAssignment(assignment: RoleAssignment) {
  if (assignment.role === 'admin' || assignment.roleGroupMappingId) {
    throw new AuthorizationError('assignment_revoked')
  }
}

function validateBootstrapAssignment(
  assignment: RoleAssignment,
  claims: NormalizedEntraClaims,
  bootstrapObjectId: string | undefined,
) {
  if (
    assignment.role !== 'admin'
    || assignment.roleGroupMappingId
    || !bootstrapObjectId
    || claims.objectId !== bootstrapObjectId.toLowerCase()
  ) {
    throw new AuthorizationError('assignment_revoked')
  }
  if (!claims.roles.includes('admin')) throw new AuthorizationError('role_missing')
}

function effectiveAssignments(assignments: RoleAssignment[]): RoleAssignment[] {
  const byScope = new Map<string, RoleAssignment>()
  for (const assignment of assignments) {
    const scope = `${assignment.organizationId ?? 'global'}:${assignment.departmentId ?? 'global'}`
    const current = byScope.get(scope)
    if (!current || roleRank[assignment.role] > roleRank[current.role]) {
      byScope.set(scope, assignment)
    }
  }
  return [...byScope.values()]
}

export function createAuthorizationResolver(
  repositories: AuthorizationRepositories,
  options: AuthorizationResolverOptions = {},
) {
  const now = options.now ?? (() => new Date())

  return {
    async resolve(claims: NormalizedEntraClaims, correlationId: string = randomUUID()): Promise<ServerAuthorizationContext> {
      let existing = await repositories.users.getByEntraIdentity(claims.tenantId, claims.objectId)
      const configuration = options.administrationTarget
        ? await repositories.administration?.getCommitted(options.administrationTarget) : undefined
      try {
      if (existing?.isActive === false) throw new AuthorizationError('identity_disabled')
      if (options.requireCommittedConfiguration && !configuration) throw new AuthorizationError('admin_configuration_invalid')
      let evidence: DirectoryAdministrationEvidence | undefined
      let computedAdmin = false
      let individualExpiry: string | undefined
      if (configuration?.mode === 'group') {
        if (!options.directory || !repositories.accessManagement) throw new AuthorizationError('admin_configuration_invalid')
        try {
          evidence = await options.directory.getGroupEvidence({ tenantId: claims.tenantId,
            groupObjectId: configuration.groupObjectId!, actorObjectId: claims.objectId,
            authorityVersion: configuration.authorityVersion, authorizationVersion: existing?.authorizationVersion ?? 0 })
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
          throw new AuthorizationError(
            code === 'admin_group_invalid' || code === 'admin_configuration_invalid' || code === 'identity_disabled'
              ? code : 'group_evidence_unavailable')
        }
        if (evidence.accountEnabled === false) throw new AuthorizationError('identity_disabled')
        const start = Date.parse(evidence.collectionStartedAt)
        const collected = Date.parse(evidence.collectedAt)
        const expiry = Date.parse(evidence.expiresAt)
        if (!evidence.complete || !evidence.compositionValidated || evidence.accountEnabled !== true || evidence.userType !== 'Member'
          || evidence.tenantId !== claims.tenantId || evidence.groupObjectId !== configuration.groupObjectId
          || evidence.actorObjectId !== claims.objectId || evidence.authorityVersion !== configuration.authorityVersion
          || ![start, collected, expiry].every(Number.isFinite) || start > collected || collected > now().getTime()
          || expiry <= now().getTime() || expiry > start + 300_000) throw new AuthorizationError('group_evidence_unavailable')
        computedAdmin = evidence.directMemberObjectIds.includes(claims.objectId) && evidence.eligibleUserObjectIds.includes(claims.objectId)
        if (computedAdmin) {
          for (let attempt = 0; ; attempt++) {
            try {
              await repositories.accessManagement.convergeSystemAdministratorContext({
                configurationId: configuration.id, expectedAuthorityVersion: configuration.authorityVersion,
                expectedAuthorizationVersion: existing?.authorizationVersion ?? 0,
                tenantId: claims.tenantId, objectId: claims.objectId,
                profile: { username: claims.username, fullName: claims.fullName, email: claims.email ?? null },
                evidence, correlationId,
              }, now)
              break
            } catch (error) {
              const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
              if (code === 'version_conflict' && attempt < 2) {
                existing = await repositories.users.getByEntraIdentity(claims.tenantId, claims.objectId)
                if (existing?.isActive === false) throw new AuthorizationError('identity_disabled')
                continue
              }
              throw new AuthorizationError(code === 'identity_disabled' ? code
                : code === 'administration_transition_conflict' ? code : 'group_evidence_unavailable')
            }
          }
          existing = await repositories.users.getByEntraIdentity(claims.tenantId, claims.objectId)
        }
      }
      if (configuration?.mode === 'individual') {
        if (!options.directory) throw new AuthorizationError('admin_configuration_invalid')
        try {
          const selected = configuration.legacyIndividualObjectId === claims.objectId
          const proof = selected
            ? await options.directory.getIndividualEvidence({ tenantId: claims.tenantId,
              objectId: claims.objectId, authorityVersion: configuration.authorityVersion })
            : await options.directory.getUserEvidence({ tenantId: claims.tenantId,
              objectId: claims.objectId, authorityVersion: configuration.authorityVersion })
          if (!proof.accountEnabled) throw new AuthorizationError('identity_disabled')
          if (proof.userType !== 'Member') throw new AuthorizationError('assignment_missing')
          individualExpiry = proof.expiresAt
        } catch (error) {
          if (error instanceof AuthorizationError) throw error
          const code = error && typeof error === 'object' && 'code' in error ? error.code : ''
          throw new AuthorizationError(code === 'identity_disabled' || code === 'assignment_missing'
            || code === 'admin_configuration_invalid' ? code : 'group_evidence_unavailable')
        }
      }
      const user = await repositories.users.upsertEntraProfile({
        userId: existing?.userId ?? claims.objectId,
        username: claims.username,
        fullName: claims.fullName,
        email: claims.email,
        role: existing?.role ?? 'recruiter',
        entraTenantId: claims.tenantId,
        entraObjectId: claims.objectId,
        createdAt: existing?.createdAt ?? now().toISOString(),
      })

      if (user.isActive === false) throw new AuthorizationError('identity_disabled')

      const storedAssignments = await repositories.roleAssignments.getActiveForIdentity(
        claims.tenantId,
        claims.objectId,
      )
      // No historical personal/global source survives committed group mode.
      const assignments = configuration ? storedAssignments.filter(row => row.role !== 'admin'
        || (configuration.mode === 'individual' && configuration.legacyIndividualObjectId === claims.objectId
          && row.source === 'bootstrap')) : storedAssignments
      if (assignments.length === 0 && !computedAdmin) {
        throw new AuthorizationError('assignment_missing', existing === undefined)
      }

      const memberships = await repositories.organizations.getAuthorizationMemberships(user.userId)
      if (memberships.length === 0 || memberships.every(item => item.departments.length === 0)) {
        throw new AuthorizationError('membership_missing')
      }
      validateMembershipDefaults(memberships)
      const mappingIds = assignments
        .filter(item => item.source === 'group' && item.roleGroupMappingId)
        .map(item => item.roleGroupMappingId!)
      const mappings = await repositories.roleAssignments.getGroupMappingsByIds(mappingIds)
      const mappingsById = new Map(mappings.map(mapping => [mapping.mappingId, mapping]))

      const validAssignments: RoleAssignment[] = []
      for (const assignment of assignments) {
        try {
        validateAssignmentIdentity(assignment, user, claims)
        requireMembership(
          memberships,
          assignment.role,
          assignment.organizationId,
          assignment.departmentId,
        )
        switch (assignment.source) {
          case 'group':
            validateGroupAssignment(
              assignment,
              assignment.roleGroupMappingId
                ? mappingsById.get(assignment.roleGroupMappingId)
                : undefined,
              claims,
            )
            break
          case 'delegated':
            validateDelegatedAssignment(assignment)
            break
          case 'bootstrap':
            validateBootstrapAssignment(assignment, claims, configuration?.legacyIndividualObjectId ?? options.bootstrapObjectId)
            break
          default:
            throw new AuthorizationError('assignment_revoked')
        }
        validAssignments.push(assignment)
        } catch (error) {
          if (!(error instanceof AuthorizationError) || !computedAdmin) throw error
        }
      }

      const authorizations = effectiveAssignments(validAssignments).map<ServerAuthorization>(assignment => ({
        role: assignment.role,
        roleLabel: roleLabels[assignment.role],
        organizationId: assignment.organizationId ?? null,
        departmentId: assignment.departmentId ?? null,
        assignmentSource: assignment.source,
      }))
      if (computedAdmin) authorizations.push({ role: 'admin', roleLabel: 'Admin', organizationId: null,
        departmentId: null, assignmentSource: 'system_group' })
      if (configuration && options.administrationTarget) {
        const current = await repositories.administration?.getCommitted(options.administrationTarget)
        if (current?.id !== configuration.id || current.authorityVersion !== configuration.authorityVersion)
          throw new AuthorizationError('administration_transition_conflict')
      }
      if (evidence && Date.parse(evidence.expiresAt) <= now().getTime()) throw new AuthorizationError('group_evidence_unavailable')
      if (individualExpiry && Date.parse(individualExpiry) <= now().getTime()) throw new AuthorizationError('group_evidence_unavailable')
      const tokenIssuedAt = claims.issuedAt.toISOString()

      return {
        userId: user.userId,
        tenantId: claims.tenantId,
        objectId: claims.objectId,
        username: user.username,
        fullName: user.fullName,
        email: user.email ?? null,
        globalRole: authorizations.some(item => item.role === 'admin') ? 'admin' : null,
        administrationMode: configuration?.mode ?? 'individual',
        authorityVersion: configuration?.authorityVersion ?? 0,
        adminEntitlement: computedAdmin ? { source: 'system_group', evaluatedAt: evidence!.collectedAt, validUntil: evidence!.expiresAt }
          : authorizations.some(item => item.role === 'admin') && individualExpiry
            ? { source: 'legacy_individual', evaluatedAt: now().toISOString(), validUntil: individualExpiry } : null,
        authorizationVersion: user.authorizationVersion ?? 0,
        memberships,
        authorizations,
        tokenIssuedAt,
        refreshRequiredAt: new Date(Math.min(claims.issuedAt.getTime() + 15 * 60 * 1000,
          claims.expiresAt.getTime(), evidence ? Date.parse(evidence.expiresAt) : Number.POSITIVE_INFINITY,
          individualExpiry ? Date.parse(individualExpiry) : Number.POSITIVE_INFINITY)).toISOString(),
      }
      } catch (error) {
        if (error instanceof AuthorizationError && configuration) {
          error.administrationDetails = { principalObjectId: configuration.groupObjectId ?? configuration.legacyIndividualObjectId!,
            targetKey: configuration.sqlTargetKey, authorityVersion: configuration.authorityVersion }
        }
        throw error
      }
    },
  }
}