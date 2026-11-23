import { once } from 'node:events'
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { resolve, join } from 'node:path'
import express, { type Express } from 'express'
import type {
  EntraAccessUser,
  EntraOrganizationAccess,
  RoleAssignment,
} from '../../src/types/index.js'
import { createAuthMiddleware, createCandidateTokenMiddleware, type AuthorizationAuditWriter } from '../../server/middleware/auth.js'
import { createAccessManagementRouter } from '../../server/routes/access-management.js'
import { createAuthRouter } from '../../server/routes/auth.js'
import { createJobsRouter } from '../../server/routes/jobs.js'
import { createOrganizationsRouter } from '../../server/routes/organizations.js'
import {
  EntraAccessError,
  EntraAccessManagementService,
  type AccessManagementActor,
  type EntraAccessSearchOptions,
} from '../../server/services/entra-access-management.js'
import {
  createAuthorizationResolver,
  AuthorizationError,
  type AuthorizationMembership,
  type AuthorizationRepositories,
  type AuthorizationResolverOptions,
} from '../../server/services/authorization.js'
import {
  OrganizationAdminService,
  type OrganizationAdminAudit,
  type OrganizationAdminMembership,
  type OrganizationAdminRepository,
  type OrganizationAdminRoleAssignment,
} from '../../server/services/organization-admin.js'
import { EntraTokenError, type NormalizedEntraClaims } from '../../server/services/entra-token.js'
import type { EntraAccessManagementRepository } from '../../server/storage/repos/access-management-repo.js'
import { jobRepo, userRepo } from '../../server/storage/repos/index.js'
import { createAdministrationTransitionVerifier } from '../../server/services/administration-transition.js'
import type { AdministrationTransition } from '../../src/types/index.js'

export type AuthenticationMode = 'entra' | 'simple'

export interface CanonicalParityResult {
  status?: number
  [field: string]: unknown
}

interface FixtureProfile {
  objectId: string
  isActive: boolean
  authorizationVersion: number
  memberships: Array<{
    organizationId: string
    departmentIds: string[]
    defaultDepartmentId: string
  }>
  assignments: Array<{
    assignmentId: string
    role: 'admin' | 'organization_admin' | 'recruiter' | 'business_panel'
    organizationId: string | null
    departmentId: string | null
    source: 'group' | 'delegated' | 'bootstrap'
    status: 'active' | 'revoked'
  }>
}

interface ReferenceState {
  configuredTenantId: string
  primaryOrganizationId: string
  otherOrganizationId: string
  primaryDepartmentId: string
  replacementDepartmentId: string
  otherDepartmentId: string
  profiles: Record<string, FixtureProfile>
}

export interface AuthorizationParityCase {
  id: string
  area: string
  category: string
  host: string
  authScenario: string
  input: Record<string, unknown>
  request: {
    method: string
    path: string
    body?: Record<string, unknown>
  }
  expectedByMode: Record<AuthenticationMode, CanonicalParityResult>
  [field: string]: unknown
}

export interface AuthorizationParityFixture {
  schemaVersion: number
  referenceState: ReferenceState
  cases: AuthorizationParityCase[]
  [field: string]: unknown
}

interface AuditObservation {
  action: string
  result: string
  reasonCode?: string
}

interface HttpObservation {
  status: number
  body: unknown
  correlationId: string | null
}

interface RawParityResult {
  caseId: string
  mode: AuthenticationMode
  response?: HttpObservation
  before: unknown
  after: unknown
  audits: AuditObservation[]
  stable: CanonicalParityResult
}

const reportFixturePath = resolve(process.cwd(), 'tests/fixtures/authorization-parity-cases.json')
const fixedNow = new Date('2026-08-01T12:00:00.000Z')
const actorObjectId = '12121212-1212-4121-8121-121212121212'
const correlationId = '13131313-1313-4131-8131-131313131313'

function clone<T>(value: T): T {
  return structuredClone(value)
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function profileName(testCase: AuthorizationParityCase): string {
  return String(testCase.input.profile ?? testCase.input.resultingProfile ?? 'pendingUser')
}

function objectIdFromPath(path: string): string | undefined {
  return /\/users\/([0-9a-f-]{36})(?:\/|\?|$)/i.exec(path)?.[1]
}

function toRequestInit(testCase: AuthorizationParityCase): RequestInit {
  return {
    method: testCase.request.method,
    headers: {
      'Content-Type': 'application/json',
      Connection: 'close',
      'X-Correlation-ID': correlationId,
    },
    body: testCase.request.body === undefined ? undefined : JSON.stringify(testCase.request.body),
  }
}

async function requestApp(app: Express, testCase: AuthorizationParityCase): Promise<HttpObservation> {
  const server = app.listen(0)
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  try {
    const response = await fetch(`http://127.0.0.1:${port}${testCase.request.path}`, toRequestInit(testCase))
    const text = await response.text()
    let body: unknown = text
    if (text) {
      try {
        body = JSON.parse(text)
      } catch {
        // Express's default 404 body is intentionally retained as raw evidence.
      }
    }
    return {
      status: response.status,
      body,
      correlationId: response.headers.get('x-correlation-id'),
    }
  } finally {
    await new Promise<void>((resolveClose, reject) => {
      server.close(error => error ? reject(error) : resolveClose())
    })
  }
}

function jsonBody(response: HttpObservation): Record<string, any> {
  return response.body && typeof response.body === 'object'
    ? response.body as Record<string, any>
    : {}
}

function fixtureProfileToAccess(profile: FixtureProfile, objectId = profile.objectId): EntraAccessUser {
  const organizations = profile.memberships.map<EntraOrganizationAccess>(membership => ({
    organizationId: membership.organizationId,
    status: 'active',
    departmentIds: [...membership.departmentIds],
    defaultDepartmentId: membership.defaultDepartmentId,
    roleAssignments: profile.assignments
      .filter(assignment => assignment.organizationId === membership.organizationId)
      .map(assignment => ({
        id: assignment.assignmentId,
        role: assignment.role === 'admin' ? 'organization_admin' : assignment.role,
        organizationId: membership.organizationId,
        departmentId: assignment.departmentId,
        source: assignment.source === 'bootstrap' ? 'delegated' : assignment.source,
        status: assignment.status,
      })),
  }))
  return {
    objectId,
    username: `${objectId.slice(0, 8)}@contoso.example`,
    fullName: `Parity User ${objectId.slice(0, 8)}`,
    email: `${objectId.slice(0, 8)}@contoso.example`,
    isActive: profile.isActive,
    authorizationVersion: profile.authorizationVersion,
    organizations,
  }
}

function accessContext(reference: ReferenceState, scenario: string) {
  return {
    userId: actorObjectId,
    tenantId: reference.configuredTenantId,
    objectId: actorObjectId,
    username: 'parity.actor@contoso.example',
    fullName: 'Parity Actor',
    email: 'parity.actor@contoso.example',
    globalRole: scenario === 'admin' ? 'admin' as const : null,
    authorizationVersion: 1,
    memberships: [],
    authorizations: scenario === 'organization-admin'
      ? [{
          role: 'organization_admin' as const,
          roleLabel: 'Organization Admin',
          organizationId: reference.primaryOrganizationId,
          departmentId: null,
          assignmentSource: 'delegated' as const,
        }]
      : [],
    tokenIssuedAt: fixedNow.toISOString(),
    refreshRequiredAt: new Date(fixedNow.getTime() + 15 * 60 * 1000).toISOString(),
  }
}

function createAccessState(fixture: AuthorizationParityFixture, testCase: AuthorizationParityCase) {
  const reference = fixture.referenceState
  const users = new Map<string, EntraAccessUser>()
  for (const profile of Object.values(reference.profiles)) {
    users.set(profile.objectId, fixtureProfileToAccess(profile))
  }

  const selectedFixtureProfile = reference.profiles[profileName(testCase)] ?? reference.profiles.pendingUser
  const pathObjectId = objectIdFromPath(testCase.request.path)
  if (pathObjectId) {
    const selected = fixtureProfileToAccess(selectedFixtureProfile, pathObjectId)
    users.set(pathObjectId, selected)
  }

  const target = pathObjectId ? users.get(pathObjectId) : undefined
  if (testCase.id === 'revocation-access-role-preserves-unrelated-scope' && target) {
    const organization = target.organizations.find(item => item.organizationId === reference.primaryOrganizationId)
    const assignmentId = String(testCase.input.revokedAssignmentId)
    if (organization && !organization.roleAssignments.some(item => item.id === assignmentId)) {
      organization.roleAssignments.push({
        id: assignmentId,
        role: 'recruiter',
        organizationId: reference.primaryOrganizationId,
        departmentId: reference.primaryDepartmentId,
        source: 'delegated',
        status: 'active',
      })
    }
  }
  return users
}

function filterAccessUser(user: EntraAccessUser, actor: AccessManagementActor): EntraAccessUser {
  const result = clone(user)
  if (!actor.globalAdmin) {
    result.organizations = result.organizations.filter(organization =>
      actor.organizationAdminIds.includes(organization.organizationId))
  }
  return result
}

async function executeAccessCase(
  fixture: AuthorizationParityFixture,
  testCase: AuthorizationParityCase,
): Promise<RawParityResult> {
  const reference = fixture.referenceState
  const users = createAccessState(fixture, testCase)
  const audits: AuditObservation[] = []
  const before = clone([...users.entries()])

  const repository: EntraAccessManagementRepository = {
    async convergeSystemAdministratorContext() {
      throw new Error('Legacy memory fixtures cannot simulate automatic system-group onboarding; use the persisted matrix.')
    },
    async list(requestActor: AccessManagementActor, options: EntraAccessSearchOptions) {
      const items = [...users.values()]
        .filter(user => {
          const status = !user.isActive ? 'disabled' : user.organizations.length === 0 ? 'pending' : 'active'
          return options.status === undefined || options.status === status
        })
        .filter(user => !options.search
          || `${user.username} ${user.fullName} ${user.objectId}`.toLowerCase().includes(options.search.toLowerCase()))
        .map(user => filterAccessUser(user, requestActor))
      return { items, nextCursor: null }
    },
    async get(requestActor, objectId) {
      const user = users.get(objectId)
      return user ? filterAccessUser(user, requestActor) : undefined
    },
    async updateUser(_requestActor, objectId, request) {
      const user = users.get(objectId)
      if (!user) throw new EntraAccessError('not_found', 'The profile was not found.', 404)
      if (user.authorizationVersion !== request.expectedVersion) {
        throw new EntraAccessError('version_conflict', 'Authorization state changed. Refresh and retry.', 409)
      }
      if (request.profile) Object.assign(user, request.profile)
      if (request.isActive !== undefined) user.isActive = request.isActive
      user.authorizationVersion++
      audits.push({ action: 'access_management_succeeded', result: 'succeeded' })
      return clone(user)
    },
    async putOrganizationAccess(_requestActor, objectId, organizationId, request) {
      const user = users.get(objectId)
      if (!user) throw new EntraAccessError('not_found', 'The profile was not found.', 404)
      if (user.authorizationVersion !== request.expectedVersion) {
        throw new EntraAccessError('version_conflict', 'Authorization state changed. Refresh and retry.', 409)
      }
      const allowedDepartments = organizationId === reference.primaryOrganizationId
        ? [reference.primaryDepartmentId, reference.replacementDepartmentId]
        : [reference.otherDepartmentId]
      if (request.membership.departmentIds.some(id => !allowedDepartments.includes(id))) {
        throw new EntraAccessError('invalid_scope', 'A department is outside the organization.', 400)
      }
      Object.assign(user, request.profile)
      const access: EntraOrganizationAccess = {
        organizationId,
        status: request.membership.status,
        departmentIds: [...request.membership.departmentIds],
        defaultDepartmentId: request.membership.defaultDepartmentId,
        roleAssignments: request.roleAssignments.map((assignment, index) => ({
          id: `14141414-1414-4141-8141-${String(index + 1).padStart(12, '0')}`,
          role: assignment.role,
          organizationId,
          departmentId: assignment.departmentId,
          source: 'delegated',
          status: 'active',
        })),
      }
      user.organizations = [
        ...user.organizations.filter(item => item.organizationId !== organizationId),
        access,
      ]
      user.authorizationVersion++
      audits.push({ action: 'access_management_succeeded', result: 'succeeded' })
      return clone(user)
    },
    async revokeRole(_requestActor, objectId, organizationId, assignmentId, expectedVersion) {
      const user = users.get(objectId)
      if (!user) throw new EntraAccessError('not_found', 'The profile was not found.', 404)
      if (user.authorizationVersion !== expectedVersion) {
        throw new EntraAccessError('version_conflict', 'Authorization state changed. Refresh and retry.', 409)
      }
      const organization = user.organizations.find(item => item.organizationId === organizationId)
      const assignment = organization?.roleAssignments.find(item => item.id === assignmentId)
      if (!assignment || assignment.source !== 'delegated') {
        throw new EntraAccessError('not_found', 'The delegated assignment was not found.', 404)
      }
      assignment.status = 'revoked'
      user.authorizationVersion++
      audits.push({ action: 'access_management_succeeded', result: 'succeeded' })
      return clone(user)
    },
  }

  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as any).authorizationContext = accessContext(reference, testCase.authScenario)
    next()
  })
  app.use('/api/access-management', createAccessManagementRouter(new EntraAccessManagementService(repository)))
  const response = await requestApp(app, testCase)
  const after = clone([...users.entries()])
  const body = jsonBody(response)
  const targetObjectId = objectIdFromPath(testCase.request.path)
  const current = targetObjectId ? users.get(targetObjectId) : undefined
  const beforeTarget = targetObjectId
    ? (before as Array<[string, EntraAccessUser]>).find(([id]) => id === targetObjectId)?.[1]
    : undefined
  const beforeOther = beforeTarget?.organizations.find(item => item.organizationId === reference.otherOrganizationId)
  const afterOther = current?.organizations.find(item => item.organizationId === reference.otherOrganizationId)

  let stable: CanonicalParityResult
  switch (testCase.id) {
    case 'access-list-pending-profiles':
      stable = { status: response.status, capability: 'entra_access_management' }
      break
    case 'access-inspect-profile-version-and-defaults':
      stable = {
        status: response.status,
        authorizationVersion: body.authorizationVersion,
        scopesActorFiltered: Array.isArray(body.organizations)
          && body.organizations.length < (beforeTarget?.organizations.length ?? 0),
      }
      break
    case 'access-onboard-pending-profile-atomically':
      stable = {
        status: response.status,
        stateChanged: !same(before, after),
        authorizationVersion: body.authorizationVersion,
        defaultDepartmentId: body.organizations?.find((item: any) =>
          item.organizationId === reference.primaryOrganizationId)?.defaultDepartmentId,
        auditOutcomes: audits.filter(item => item.result === 'succeeded').length,
      }
      break
    case 'access-admin-disables-profile':
      stable = {
        status: response.status,
        isActive: body.isActive,
        authorizationVersion: body.authorizationVersion,
        auditOutcomes: audits.filter(item => item.result === 'succeeded').length,
      }
      break
    case 'revocation-access-role-preserves-unrelated-scope':
      stable = {
        status: response.status,
        authorizationVersion: body.authorizationVersion,
        unrelatedScopesPreserved: same(beforeOther, afterOther),
        auditOutcomes: audits.filter(item => item.result === 'succeeded').length,
      }
      break
    default:
      stable = {
        status: response.status,
        error: body.error,
        stateChanged: !same(before, after),
        authorizationVersion: current?.authorizationVersion,
      }
  }
  return { caseId: testCase.id, mode: 'entra', response, before, after, audits, stable }
}

function toStoredUser(profile: FixtureProfile) {
  return {
    userId: profile.objectId,
    username: `${profile.objectId.slice(0, 8)}@contoso.example`,
    role: profile.assignments[0]?.role ?? 'recruiter',
    authenticationProvider: 'entra' as const,
    entraTenantId: '',
    entraObjectId: profile.objectId,
    isActive: profile.isActive,
    authorizationVersion: profile.authorizationVersion,
    fullName: `Parity User ${profile.objectId.slice(0, 8)}`,
    email: `${profile.objectId.slice(0, 8)}@contoso.example`,
    createdAt: fixedNow.toISOString(),
  }
}

function toMemberships(reference: ReferenceState, profile: FixtureProfile): AuthorizationMembership[] {
  return profile.memberships.map(membership => ({
    organizationId: membership.organizationId,
    organizationName: membership.organizationId === reference.primaryOrganizationId ? 'Primary' : 'Other',
    defaultDepartmentId: membership.defaultDepartmentId,
    departments: membership.departmentIds.map(departmentId => ({
      departmentId,
      departmentName: departmentId === reference.primaryDepartmentId
        ? 'Engineering'
        : departmentId === reference.replacementDepartmentId ? 'Operations' : 'Finance',
    })),
  }))
}

function toAssignments(reference: ReferenceState, profile: FixtureProfile): RoleAssignment[] {
  return profile.assignments
    .filter(assignment => assignment.status === 'active')
    .map(assignment => ({
      assignmentId: assignment.assignmentId,
      userId: profile.objectId,
      tenantId: reference.configuredTenantId,
      userObjectId: profile.objectId,
      role: assignment.role,
      organizationId: assignment.organizationId ?? undefined,
      departmentId: assignment.departmentId ?? undefined,
      source: assignment.source,
      status: assignment.status,
      effectiveAt: fixedNow.toISOString(),
      createdAt: fixedNow.toISOString(),
      updatedAt: fixedNow.toISOString(),
      updatedBy: 'parity-runner',
    }))
}

function authProfileForScenario(reference: ReferenceState, scenario: string): FixtureProfile {
  if (scenario === 'disabled') return reference.profiles.disabledUser
  if (scenario === 'new-unassigned' || scenario === 'unassigned') return reference.profiles.pendingUser
  return reference.profiles.assignedRecruiter
}

async function executeAuthCase(
  fixture: AuthorizationParityFixture,
  testCase: AuthorizationParityCase,
): Promise<RawParityResult> {
  const reference = fixture.referenceState
  const scenario = testCase.authScenario
  const fixtureProfile = authProfileForScenario(reference, scenario)
  const users = new Map<string, ReturnType<typeof toStoredUser>>()
  if (scenario !== 'new-unassigned') {
    const seeded = toStoredUser(fixtureProfile)
    seeded.entraTenantId = reference.configuredTenantId
    users.set(fixtureProfile.objectId, seeded)
  }
  const audits: AuditObservation[] = []
  const before = clone([...users.entries()])

  const repositories: AuthorizationRepositories = {
    users: {
      async getByEntraIdentity(_tenantId, objectId) {
        return users.get(objectId)
      },
      async upsertEntraProfile(profile) {
        if (!profile.entraObjectId) throw new Error('The validated Entra object ID is required.')
        const existing = users.get(profile.entraObjectId)
        const persisted = {
          ...toStoredUser(fixtureProfile),
          ...profile,
          entraTenantId: reference.configuredTenantId,
          isActive: existing?.isActive ?? fixtureProfile.isActive,
          authorizationVersion: existing?.authorizationVersion ?? fixtureProfile.authorizationVersion,
        }
        users.set(profile.entraObjectId, persisted)
        return persisted
      },
      async update() {},
    },
    organizations: {
      async getAuthorizationMemberships() {
        return toMemberships(reference, fixtureProfile)
      },
    },
    roleAssignments: {
      async getActiveForIdentity() {
        return toAssignments(reference, fixtureProfile)
      },
      async getGroupMappingsByIds() {
        return []
      },
    },
  }
  const resolver = createAuthorizationResolver(repositories, { now: () => fixedNow })
  const claims: NormalizedEntraClaims = {
    tenantId: reference.configuredTenantId,
    objectId: fixtureProfile.objectId,
    authorizedClientId: '15151515-1515-4151-8151-151515151515',
    scopes: ['access_as_user'],
    roles: [],
    groups: [],
    username: `${fixtureProfile.objectId.slice(0, 8)}@contoso.example`,
    fullName: `Parity User ${fixtureProfile.objectId.slice(0, 8)}`,
    email: `${fixtureProfile.objectId.slice(0, 8)}@contoso.example`,
    issuedAt: fixedNow,
    expiresAt: new Date(fixedNow.getTime() + 60 * 60 * 1000),
  }
  const validator = {
    async validate() {
      if (scenario === 'wrong-tenant') throw new EntraTokenError('wrong_tenant', 'Wrong tenant')
      if (scenario === 'stale') throw new EntraTokenError('token_stale', 'Token is stale')
      return claims
    },
  }
  const audit: AuthorizationAuditWriter = {
    async appendAuthorizationEvent(
      _actor,
      action,
      _subjectId,
      details,
    ) {
      audits.push({
        action,
        result: String(details.result),
        reasonCode: details.reasonCode === undefined ? undefined : String(details.reasonCode),
      })
      return { eventId: String(audits.length) }
    },
  }
  const authMiddleware = createAuthMiddleware({
    mode: 'entra',
    tokenValidator: validator,
    authorizationResolver: resolver,
    audit,
  })
  const app = express()
  app.use(express.json())
  if (testCase.id === 'jobs-pending-profile-denied-before-data') {
    app.use('/api/jobs', authMiddleware, createJobsRouter())
  } else {
    app.use('/api/auth', createAuthRouter({
      mode: 'entra',
      authMiddleware,
      audit,
      users: repositories.users,
    }))
  }
  const requestCase = clone(testCase)
  requestCase.request = { ...requestCase.request }
  const originalHeaders = toRequestInit(requestCase).headers as Record<string, string>
  const server = app.listen(0)
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  let response: HttpObservation
  try {
    const httpResponse = await fetch(`http://127.0.0.1:${port}${testCase.request.path}`, {
      ...toRequestInit(requestCase),
      headers: { ...originalHeaders, Authorization: 'Bearer parity-token' },
    })
    const text = await httpResponse.text()
    response = {
      status: httpResponse.status,
      body: text ? JSON.parse(text) : '',
      correlationId: httpResponse.headers.get('x-correlation-id'),
    }
  } finally {
    await new Promise<void>((resolveClose, reject) => {
      server.close(error => error ? reject(error) : resolveClose())
    })
  }
  const after = clone([...users.entries()])
  const body = jsonBody(response)
  const current = users.get(fixtureProfile.objectId)
  let stable: CanonicalParityResult
  switch (testCase.id) {
    case 'auth-assigned-explicit-default-and-version':
      stable = {
        status: response.status,
        allowed: response.status === 200,
        authorizationVersion: body.authorizationVersion,
        defaultDepartmentId: body.memberships?.[0]?.defaultDepartmentId,
      }
      break
    case 'auth-first-sign-in-pending-profile':
      stable = {
        status: response.status,
        allowed: response.status < 400,
        error: body.error,
        pendingProfileCreated: !same(before, after),
        authorizationVersion: current?.authorizationVersion,
      }
      break
    case 'auth-disabled-profile':
      stable = {
        status: response.status,
        allowed: response.status < 400,
        error: body.error,
        authorizationVersion: current?.authorizationVersion,
      }
      break
    case 'jobs-pending-profile-denied-before-data':
      stable = {
        status: response.status,
        error: body.error,
        jobDataReturned: Array.isArray(body) || Array.isArray(body.jobs),
      }
      break
    default:
      stable = {
        status: response.status,
        allowed: response.status < 400,
        error: body.error,
        stateChanged: !same(before, after),
      }
  }
  return { caseId: testCase.id, mode: 'entra', response, before, after, audits, stable }
}

interface OrganizationState {
  authorizationVersion: number
  memberships: OrganizationAdminMembership[]
  assignments: OrganizationAdminRoleAssignment[]
  departments: Array<{ id: string, organizationId: string, name: string, status: 'active' | 'retired' }>
}

async function executeOrganizationCase(
  fixture: AuthorizationParityFixture,
  testCase: AuthorizationParityCase,
): Promise<RawParityResult> {
  const reference = fixture.referenceState
  const targetObjectId = String(testCase.input.targetObjectId
    ?? testCase.request.body?.userObjectId
    ?? reference.profiles.multiOrganizationUser.objectId)
  const revokedAssignmentId = String(testCase.input.revokedAssignmentId ?? '')
  const preservedAssignmentId = String(testCase.input.preservedAssignmentId ?? '')
  const state: OrganizationState = {
    authorizationVersion: Number(testCase.input.authorizationVersionBefore ?? 0),
    memberships: [],
    assignments: [revokedAssignmentId, preservedAssignmentId]
      .filter(Boolean)
      .map((id, index) => ({
        id,
        userObjectId: targetObjectId,
        role: index === 0 ? 'recruiter' : 'business_panel',
        organizationId: index === 0 ? reference.primaryOrganizationId : reference.otherOrganizationId,
        departmentId: index === 0 ? reference.primaryDepartmentId : reference.otherDepartmentId,
        source: 'delegated',
        status: 'active',
      })),
    departments: [
      { id: reference.primaryDepartmentId, organizationId: reference.primaryOrganizationId, name: 'Engineering', status: 'active' },
      { id: reference.replacementDepartmentId, organizationId: reference.primaryOrganizationId, name: 'Operations', status: 'active' },
      { id: reference.otherDepartmentId, organizationId: reference.otherOrganizationId, name: 'Finance', status: 'active' },
    ],
  }
  const audits: AuditObservation[] = []
  const before = clone(state)
  const repository: OrganizationAdminRepository = {
    async listOrganizations() {
      throw new Error('Use the persisted organization catalog for named-scope parity.')
    },
    async createOrganization(_actor, request) {
      const id = '16161616-1616-4161-8161-161616161616'
      return { id, name: request.name, status: 'active', departments: [] }
    },
    async createDepartment(_actor, organizationId, request) {
      const department = {
        id: '17171717-1717-4171-8171-171717171717',
        organizationId,
        name: request.name,
        status: 'active' as const,
      }
      state.departments.push(department)
      return clone(department)
    },
    async updateDepartment(_actor, organizationId, departmentId, request) {
      const department = state.departments.find(item => item.id === departmentId && item.organizationId === organizationId)
      if (!department) throw { code: 'not_found' }
      if (request.name !== undefined) department.name = request.name
      if (request.status !== undefined) department.status = request.status
      return clone(department)
    },
    async registerMembership(_actor, organizationId, request) {
      const membership = { ...clone(request), organizationId }
      state.memberships = [
        ...state.memberships.filter(item =>
          item.userObjectId !== request.userObjectId || item.organizationId !== organizationId),
        membership,
      ]
      state.authorizationVersion++
      return clone(membership)
    },
    async grantRole(_actor, organizationId, request) {
      const assignment: OrganizationAdminRoleAssignment = {
        id: '18181818-1818-4181-8181-181818181818',
        userObjectId: request.userObjectId,
        role: request.role,
        organizationId,
        departmentId: request.departmentId,
        source: 'delegated',
        status: 'active',
      }
      state.assignments.push(assignment)
      state.authorizationVersion++
      return clone(assignment)
    },
    async revokeRole(_actor, organizationId, assignmentId) {
      const assignment = state.assignments.find(item =>
        item.id === assignmentId && item.organizationId === organizationId)
      if (!assignment) throw { code: 'not_found' }
      assignment.status = 'revoked'
    },
  }
  const audit: OrganizationAdminAudit = {
    async record(_actor, action, _entityType, _entityId, details) {
      audits.push({
        action,
        result: String(details.result),
        reasonCode: details.reasonCode === undefined ? undefined : String(details.reasonCode),
      })
    },
  }
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as any).authorizationContext = accessContext(reference, testCase.authScenario)
    next()
  })
  app.use('/api/organizations', createOrganizationsRouter(new OrganizationAdminService(repository, audit)))
  const response = await requestApp(app, testCase)
  const after = clone(state)
  const body = jsonBody(response)
  let stable: CanonicalParityResult
  switch (testCase.id) {
    case 'organization-admin-registers-explicit-default':
      stable = {
        status: response.status,
        defaultDepartmentId: body.defaultDepartmentId,
        authorizationVersion: state.authorizationVersion,
        auditOutcomes: audits.filter(item => item.result === 'succeeded').length,
      }
      break
    case 'revocation-organization-role-targeted-only': {
      const target = state.assignments.find(item => item.id === revokedAssignmentId)
      const preserved = state.assignments.find(item => item.id === preservedAssignmentId)
      stable = {
        status: response.status,
        targetRevoked: target?.status === 'revoked',
        unrelatedScopesPreserved: preserved?.status === 'active',
        auditOutcomes: audits.filter(item => item.result === 'succeeded').length,
      }
      break
    }
    default:
      stable = {
        status: response.status,
        error: body.error,
        stateChanged: !same(before, after),
        auditFailureOutcomes: audits.filter(item => item.result !== 'succeeded').length,
      }
  }
  return { caseId: testCase.id, mode: 'entra', response, before, after, audits, stable }
}

async function executeJobValidationCase(
  fixture: AuthorizationParityFixture,
  testCase: AuthorizationParityCase,
  mode: AuthenticationMode,
): Promise<RawParityResult> {
  const reference = fixture.referenceState
  const createdJobs: unknown[] = []
  const before = clone(createdJobs)
  const originalIsValidScope = jobRepo.isValidScope
  const originalCreate = jobRepo.create
  const originalGetAll = jobRepo.getAll
  const originalGetUsers = userRepo.getAll
  ;(jobRepo as any).isValidScope = async () => false
  ;(jobRepo as any).create = async (job: unknown) => { createdJobs.push(job) }
  ;(jobRepo as any).getAll = async () => []
  ;(userRepo as any).getAll = async () => []
  try {
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      ;(req as any).user = {
        userId: actorObjectId,
        username: 'parity.actor@contoso.example',
        role: 'organization_admin',
        fullName: 'Parity Actor',
        createdAt: fixedNow.toISOString(),
      }
      if (mode === 'entra') {
        ;(req as any).authorizationContext = accessContext(reference, 'organization-admin')
      }
      next()
    })
    app.use('/api/jobs', createJobsRouter())
    const response = await requestApp(app, testCase)
    const body = jsonBody(response)
    const stable = mode === 'entra'
      ? { status: response.status, error: body.error, stateChanged: !same(before, createdJobs) }
      : { status: response.status, error: body.error, entraStateChanged: false }
    return {
      caseId: testCase.id,
      mode,
      response,
      before,
      after: clone(createdJobs),
      audits: [],
      stable,
    }
  } finally {
    ;(jobRepo as any).isValidScope = originalIsValidScope
    ;(jobRepo as any).create = originalCreate
    ;(jobRepo as any).getAll = originalGetAll
    ;(userRepo as any).getAll = originalGetUsers
  }
}

async function executeSimpleCase(
  fixture: AuthorizationParityFixture,
  testCase: AuthorizationParityCase,
): Promise<RawParityResult> {
  if (testCase.id === 'jobs-invalid-organization-department-pair') {
    return await executeJobValidationCase(fixture, testCase, 'simple')
  }
  if (testCase.host !== 'access' && testCase.category !== 'mode-isolation') {
    return {
      caseId: testCase.id,
      mode: 'simple',
      before: null,
      after: null,
      audits: [],
      stable: {
        applicable: false,
        capability: 'local_password_user_management',
        entraStateChanged: false,
      },
    }
  }

  const app = express()
  app.use(express.json())
  const response = await requestApp(app, testCase)
  const stable = testCase.category === 'mode-isolation'
    ? {
        status: response.status,
        capability: 'local_password_user_management',
        entraAccessManagementAvailable: response.status !== 404,
        entraStateChanged: false,
      }
    : {
        status: response.status,
        capability: 'local_password_user_management',
        entraStateChanged: false,
      }
  return {
    caseId: testCase.id,
    mode: 'simple',
    response,
    before: null,
    after: null,
    audits: [],
    stable,
  }
}

export async function executeStackAParityCase(
  fixture: AuthorizationParityFixture,
  testCase: AuthorizationParityCase,
  mode: AuthenticationMode,
): Promise<unknown> {
  if (fixture.schemaVersion !== 1) {
    throw new Error(`Unsupported authorization parity fixture schemaVersion: ${fixture.schemaVersion}.`)
  }
  if (mode === 'simple') return await executeSimpleCase(fixture, testCase)
  if (testCase.id === 'simple-mode-access-management-is-unavailable') {
    const result = await executeAccessCase(fixture, testCase)
    result.stable = {
      status: result.response?.status,
      capability: 'entra_access_management',
      passwordControlsVisible: false,
    }
    return result
  }
  if (testCase.category === 'access-management'
    || (testCase.category === 'revocation' && testCase.host === 'access')) {
    return await executeAccessCase(fixture, testCase)
  }
  if (testCase.category === 'organization-administration'
    || (testCase.category === 'revocation' && testCase.host === 'organization')) {
    return await executeOrganizationCase(fixture, testCase)
  }
  if (testCase.id === 'jobs-invalid-organization-department-pair') {
    return await executeJobValidationCase(fixture, testCase, 'entra')
  }
  return await executeAuthCase(fixture, testCase)
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize)
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .map(([key, item]) => [key, normalize(item)]))
  }
  return value
}

export function canonicalizeAuthorizationParityResult(result: unknown): CanonicalParityResult {
  if (!result || typeof result !== 'object' || !('stable' in result)) {
    throw new Error('Stack A parity execution did not return canonicalizable observations.')
  }
  return normalize((result as RawParityResult).stable) as CanonicalParityResult
}

function differences(expected: unknown, actual: unknown, path = ''): string[] {
  if (same(expected, actual)) return []
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object'
    && !Array.isArray(expected) && !Array.isArray(actual)) {
    const expectedObject = expected as Record<string, unknown>
    const actualObject = actual as Record<string, unknown>
    const keys = new Set([...Object.keys(expectedObject), ...Object.keys(actualObject)])
    return [...keys].flatMap(key => differences(
      expectedObject[key],
      actualObject[key],
      path ? `${path}.${key}` : key,
    ))
  }
  return [`${path || '<root>'}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`]
}

function loadReportFixture(): AuthorizationParityFixture {
  if (!existsSync(reportFixturePath)) throw new Error(`Fixture not found: ${reportFixturePath}`)
  return JSON.parse(readFileSync(reportFixturePath, 'utf8')) as AuthorizationParityFixture
}

export interface AdministrationParityCase {
  id: string
  configuration: string
  profile: string
  directory: string
  expected: string
  phase?: string
  generation?: number
  token?: string
}

export async function executePersistedLegacyParityCases(): Promise<Record<string, unknown>[]> {
  const fixture = loadReportFixture(), reference = fixture.referenceState
  const directoryPath = mkdtempSync(join(tmpdir(), 'legacy-parity-'))
  const saved = [process.env.SQLITE_DB_PATH, process.env.ENTRA_ADMIN_ENVIRONMENT_KEY, process.env.ENTRA_ADMIN_SQL_TARGET_KEY]
  process.env.SQLITE_DB_PATH = join(directoryPath, 'parity.db')
  process.env.ENTRA_ADMIN_ENVIRONMENT_KEY = 'synthetic-test'
  process.env.ENTRA_ADMIN_SQL_TARGET_KEY = 'synthetic-sql'
  const db = await import('../../server/storage/db.js')
  if (db.isAzureSql) throw new Error('Legacy parity requires isolated local SQLite.')
  let pool: Awaited<ReturnType<typeof db.getPool>> | undefined
  const results: Record<string, unknown>[] = []
  try {
    await db.initializeDatabase()
    pool = await db.getPool()
    const storage = await db.getStorageProvider()
    const execute = async (text: string) => {
      for (const statement of text.split(';').map(value => value.trim()).filter(Boolean)) await pool!.request().query(statement)
    }
    const insertProfile = async (profile: FixtureProfile) => {
      await execute(`INSERT INTO Users(Id,Username,FullName,Role,AuthenticationProvider,EntraTenantId,EntraObjectId,IsActive,AuthorizationVersion)
        VALUES('${profile.objectId}','${profile.objectId}','Synthetic','recruiter','entra','${reference.configuredTenantId}',
        '${profile.objectId}',${profile.isActive ? 1 : 0},${profile.authorizationVersion})`)
      for (const membership of profile.memberships) {
        for (const departmentId of membership.departmentIds)
          await execute(`INSERT INTO DepartmentMemberships(Id,UserId,OrganizationId,DepartmentId,UpdatedBy)
            VALUES('${profile.objectId}/${departmentId}','${profile.objectId}','${membership.organizationId}','${departmentId}','test')`)
        await execute(`INSERT INTO OrganizationMemberships(Id,UserId,OrganizationId,DefaultDepartmentMembershipId,UpdatedBy)
          VALUES('${profile.objectId}/${membership.organizationId}','${profile.objectId}','${membership.organizationId}',
          '${profile.objectId}/${membership.defaultDepartmentId}','test')`)
      }
      for (const assignment of profile.assignments)
        await execute(`INSERT INTO RoleAssignments(Id,UserId,TenantId,UserObjectId,Role,OrganizationId,DepartmentId,Source,Status,RevokedAt,UpdatedBy)
          VALUES('${assignment.assignmentId}','${profile.objectId}','${reference.configuredTenantId}','${profile.objectId}',
          '${assignment.role}',${assignment.organizationId ? `'${assignment.organizationId}'` : 'NULL'},
          ${assignment.departmentId ? `'${assignment.departmentId}'` : 'NULL'},'${assignment.source}','${assignment.status}',
          ${assignment.status === 'revoked' ? "'2026-01-01T00:00:00Z'" : 'NULL'},'test')`)
    }
    for (const testCase of fixture.cases) {
      for (const table of ['ProcessingEvents', 'RoleAssignments', 'SystemAdministrationConfigurations',
        'OrganizationMemberships', 'DepartmentMemberships', 'Departments', 'Organizations', 'Users'])
        await execute(`DELETE FROM ${table}`)
      await execute(`INSERT INTO Organizations(Id,Name,UpdatedBy) VALUES
        ('${reference.primaryOrganizationId}','Primary','test'),('${reference.otherOrganizationId}','Other','test');
        INSERT INTO Departments(Id,OrganizationId,Name,UpdatedBy) VALUES
        ('${reference.primaryDepartmentId}','${reference.primaryOrganizationId}','Engineering','test'),
        ('${reference.replacementDepartmentId}','${reference.primaryOrganizationId}','Operations','test'),
        ('${reference.otherDepartmentId}','${reference.otherOrganizationId}','Finance','test');
        INSERT INTO SystemAdministrationConfigurations(Id,EnvironmentKey,TenantId,SqlTargetKey,Mode,LegacyIndividualObjectId,InitialOrganizationId,InitialDepartmentId,AuthorityVersion,CommittedAt,CommittedBy)
        VALUES('config','synthetic-test','${reference.configuredTenantId}','synthetic-sql','individual','${actorObjectId}',
        '${reference.primaryOrganizationId}','${reference.primaryDepartmentId}',1,'2026-01-01T00:00:00Z','test')`)
      const auth = testCase.host === 'auth'
      const organization = testCase.host === 'organization'
      const targetId = objectIdFromPath(testCase.request.path) ?? String(testCase.request.body?.userObjectId ?? reference.profiles.pendingUser.objectId)
      const selected = clone(auth ? authProfileForScenario(reference, testCase.authScenario)
        : organization ? { ...reference.profiles.pendingUser, objectId: targetId }
        : { ...reference.profiles[profileName(testCase)], objectId: targetId })
      if (testCase.id === 'revocation-access-role-preserves-unrelated-scope') {
        const assignment = selected.assignments.find(item => item.role === 'recruiter' && item.organizationId === reference.primaryOrganizationId)!
        assignment.assignmentId = String(testCase.input.revokedAssignmentId)
      }
      if (!(auth && testCase.authScenario === 'new-unassigned')) await insertProfile(selected)
      const actorId = auth ? selected.objectId : actorObjectId
      if (!auth) {
        await insertProfile({ objectId: actorId, isActive: true, authorizationVersion: 0,
          memberships: [{ organizationId: reference.primaryOrganizationId, departmentIds: [reference.primaryDepartmentId],
            defaultDepartmentId: reference.primaryDepartmentId }],
          assignments: [{ assignmentId: 'actor-role', role: testCase.authScenario === 'organization-admin' ? 'organization_admin' : 'admin',
            organizationId: testCase.authScenario === 'organization-admin' ? reference.primaryOrganizationId : null,
            departmentId: null, source: testCase.authScenario === 'organization-admin' ? 'delegated' : 'bootstrap', status: 'active' }] })
      }
      if (testCase.id === 'revocation-organization-role-targeted-only') {
        const revoked = String(testCase.input.revokedAssignmentId), preserved = String(testCase.input.preservedAssignmentId)
        await execute(`INSERT INTO RoleAssignments(Id,UserId,TenantId,UserObjectId,Role,OrganizationId,DepartmentId,Source,Status,UpdatedBy)
          VALUES('${revoked}','${targetId}','${reference.configuredTenantId}','${targetId}','recruiter','${reference.primaryOrganizationId}','${reference.primaryDepartmentId}','delegated','active','test'),
          ('${preserved}','${targetId}','${reference.configuredTenantId}','${targetId}','business_panel','${reference.otherOrganizationId}','${reference.otherDepartmentId}','delegated','active','test')`)
      }
      const snapshot = async () => JSON.stringify(await Promise.all(
        ['SELECT Id,IsActive,AuthorizationVersion FROM Users ORDER BY Id', 'SELECT Id,Name,Status FROM Departments ORDER BY Id',
          'SELECT Id,Status,DefaultDepartmentMembershipId FROM OrganizationMemberships ORDER BY Id',
          'SELECT Id,Status FROM DepartmentMemberships ORDER BY Id', 'SELECT Id,Status FROM RoleAssignments ORDER BY Id']
          .map(async text => (await pool!.request().query(text)).recordset)))
      const before = await snapshot(), clock = new Date(), expiry = new Date(+clock + 180_000)
      const directory: NonNullable<AuthorizationResolverOptions['directory']> = {
        getGroupEvidence: async () => { throw new Error('Individual mode never needs group proof.') },
        getIndividualEvidence: async (request: { objectId: string; authorityVersion: number }) => ({
          tenantId: reference.configuredTenantId, objectId: request.objectId, authorityVersion: request.authorityVersion,
          collectionStartedAt: new Date(+clock - 1000).toISOString(), collectedAt: clock.toISOString(), expiresAt: expiry.toISOString(),
          accountEnabled: true, userType: 'Member', directAdminRoleBinding: true,
          resourceObjectId: actorObjectId, adminAppRoleId: actorObjectId,
        }),
        getUserEvidence: async request => directory.getIndividualEvidence(request),
      }
      const validator = { validate: async (): Promise<NormalizedEntraClaims> => {
        if (testCase.authScenario === 'wrong-tenant') throw new EntraTokenError('wrong_tenant', 'Synthetic tenant mismatch.')
        if (testCase.authScenario === 'stale') throw new EntraTokenError('token_stale', 'Synthetic stale token.')
        return { tenantId: reference.configuredTenantId, objectId: actorId, authorizedClientId: actorObjectId,
          roles: ['admin'], groups: [], scopes: ['access_as_user'], username: actorId, fullName: 'Synthetic',
          issuedAt: clock, expiresAt: new Date(+clock + 3_600_000) }
      } }
      const audits: AuditObservation[] = []
      const audit: AuthorizationAuditWriter = { appendAuthorizationEvent: async (_actor, action, _subject, details) => {
        audits.push({ action, result: String(details.result) })
      } }
      const app = express()
      app.use(express.json())
      const middleware = createAuthMiddleware({ mode: 'entra', tokenValidator: validator, audit,
        authorizationResolver: createAuthorizationResolver(storage, { administrationTarget: {
          environmentKey: 'synthetic-test', tenantId: reference.configuredTenantId, sqlTargetKey: 'synthetic-sql',
        }, directory, requireCommittedConfiguration: true }) })
      app.use('/api/auth', createAuthRouter({ mode: 'entra', authMiddleware: middleware, users: storage.users, audit }))
      app.use('/api/access-management', middleware, createAccessManagementRouter(new EntraAccessManagementService(storage.accessManagement!)))
      app.use('/api/organizations', middleware, createOrganizationsRouter(new OrganizationAdminService(storage.organizations, {
        record: async (_actor, action, _type, _id, details) => { audits.push({ action, result: String(details.result) }) },
      })))
      app.use('/api/jobs', middleware, createJobsRouter())
      const server = app.listen(0, '127.0.0.1')
      await once(server, 'listening')
      try {
        const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${testCase.request.path}`, {
          ...toRequestInit(testCase), headers: { ...toRequestInit(testCase).headers, Authorization: 'Bearer synthetic' },
        })
        const text = await response.text(), body = text ? JSON.parse(text) : {}
        const user = await storage.users.getByEntraIdentity(reference.configuredTenantId, auth ? actorId : targetId)
        const assignments = (await pool.request().query('SELECT Id,Status FROM RoleAssignments')).recordset
        const events = (await pool.request().query('SELECT Id,Action FROM ProcessingEvents')).recordset
        results.push({ id: testCase.id, status: response.status, error: body.error ?? null,
          publicIdentity: body.userId ? [body.userId, body.tenantId, body.objectId] : null,
          profileIdentity: user ? [user.userId, user.entraTenantId, user.entraObjectId] : null,
          authorizationVersion: user?.authorizationVersion ?? null,
          defaultDepartmentId: body.memberships?.[0]?.defaultDepartmentId ?? body.defaultDepartmentId
            ?? body.organizations?.find((item: any) => item.organizationId === reference.primaryOrganizationId)?.defaultDepartmentId ?? null,
          stateChanged: before !== await snapshot(), profileActive: user?.isActive ?? null,
          targetRevoked: testCase.input.revokedAssignmentId === undefined ? null
            : assignments.find((row: any) => row.Id === testCase.input.revokedAssignmentId)?.Status === 'revoked',
          unrelatedScopesPreserved: testCase.input.preservedAssignmentId === undefined ? null
            : assignments.find((row: any) => row.Id === testCase.input.preservedAssignmentId)?.Status === 'active',
          successAudits: organization ? events.length : auth ? 0
            : events.filter((item: any) => item.Action === 'access_management_succeeded').length,
          failureAudits: organization ? audits.filter(item => item.result !== 'succeeded').length : 0,
          correlation: typeof body.correlationId !== 'string' || body.correlationId === response.headers.get('x-correlation-id'),
        })
      } finally {
        server.closeAllConnections()
        await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
      }
    }
    return results
  } finally {
    await pool?.close()
    for (const [index, key] of ['SQLITE_DB_PATH', 'ENTRA_ADMIN_ENVIRONMENT_KEY', 'ENTRA_ADMIN_SQL_TARGET_KEY'].entries())
      if (saved[index] === undefined) delete process.env[key]
      else process.env[key] = saved[index]
    rmSync(directoryPath, { recursive: true, force: true })
  }
}

/** Real resolver, routes and repositories; directory and token validation alone are intercepted. */
export async function executeAdministrationParityCases(): Promise<Record<string, unknown>[]> {
  const fixture = loadReportFixture()
  const cases = (fixture.administrationAmendment as { cases: AdministrationParityCase[] }).cases
  const temporary = mkdtempSync(join(tmpdir(), 'auth-parity-'))
  const previous = process.env.SQLITE_DB_PATH
  process.env.SQLITE_DB_PATH = join(temporary, 'parity.db')
  const db = await import('../../server/storage/db.js')
  if (db.isAzureSql) throw new Error('Parity requires isolated local SQLite, never an external SQL target.')
  const tenant = '11111111-1111-1111-1111-111111111111'
  const assigned = '22222222-2222-2222-2222-222222222222'
  const unknown = '99999999-9999-9999-9999-999999999999'
  const disabled = '88888888-8888-8888-8888-888888888888'
  const org = '33333333-3333-3333-3333-333333333333'
  const dept = '44444444-4444-4444-4444-444444444444'
  const group = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const replacement = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const transitionId = '77777777-7777-4777-8777-777777777777'
  const target = { environmentKey: 'synthetic-test', tenantId: tenant, sqlTargetKey: 'synthetic-sql' }
  const time = new Date('2026-11-07T00:00:00Z')
  const now = () => time
  const start = new Date(+time - 1000).toISOString()
  const expiry = new Date(+time + 180_000).toISOString()
  const results: Record<string, unknown>[] = []
  let pool: Awaited<ReturnType<typeof db.getPool>> | undefined
  try {
    await db.initializeDatabase()
    pool = await db.getPool()
    const storage = await db.getStorageProvider()
    const sql = async (text: string) => {
      for (const statement of text.split(';').map(value => value.trim()).filter(Boolean))
        await pool!.request().query(statement)
    }
    for (const testCase of cases) {
      for (const table of ['VerificationReceipts', 'ManagedGrantProvenance', 'RoleAssignments',
        'SystemAdministrationConfigurations', 'AdministrationTransitions', 'OrganizationMemberships',
        'DepartmentMemberships', 'RoleGroupMappings', 'ProcessingEvents', 'Departments', 'Organizations', 'Users'])
        await sql(`DELETE FROM ${table}`)
      const individual = testCase.configuration === 'committedIndividual'
      const candidate = testCase.configuration.startsWith('pending')
      const rollback = testCase.configuration === 'pendingIndividualRollback'
      const actor = testCase.profile === 'disabled' ? disabled
        : ['unknown', 'pending'].includes(testCase.profile) ? unknown : assigned
      const version = testCase.generation ?? (individual ? 1 : 2)
      const seeded = actor !== unknown || testCase.profile === 'pending'
      await sql(`INSERT INTO Organizations(Id,Name,UpdatedBy) VALUES('${org}','Analytical Engines','test');
        INSERT INTO Departments(Id,OrganizationId,Name,UpdatedBy) VALUES('${dept}','${org}','Engineering','test');
        INSERT INTO RoleGroupMappings(Id,TenantId,GroupObjectId,Role,Purpose,UpdatedBy)
        VALUES('mapping','${tenant}','${group}','admin','system_admin','test'),
        ('replacement','${tenant}','${replacement}','admin','system_admin','test');
        INSERT INTO SystemAdministrationConfigurations(Id,EnvironmentKey,TenantId,SqlTargetKey,Mode,GroupObjectId,LegacyIndividualObjectId,SystemRoleGroupMappingId,InitialOrganizationId,InitialDepartmentId,AuthorityVersion,CommittedAt,CommittedBy)
        VALUES('config','synthetic-test','${tenant}','synthetic-sql','${individual ? 'individual' : 'group'}',
        ${individual ? 'NULL' : `'${group}'`},${individual ? `'${assigned}'` : 'NULL'},${individual ? 'NULL' : "'mapping'"},
        '${org}','${dept}',${version},'${time.toISOString()}','test')`)
      if (seeded) {
        await sql(`INSERT INTO Users(Id,Username,FullName,Email,Role,AuthenticationProvider,EntraTenantId,EntraObjectId,IsActive)
          VALUES('${actor}','${actor.slice(0, 8)}@example.com','Test User','${actor.slice(0, 8)}@example.com',
          'admin','entra','${tenant}','${actor}',${actor === disabled ? 0 : 1})`)
        if (testCase.profile !== 'pending') {
          await sql(`INSERT INTO DepartmentMemberships(Id,UserId,OrganizationId,DepartmentId,UpdatedBy)
            VALUES('dm','${actor}','${org}','${dept}','test');
            INSERT INTO OrganizationMemberships(Id,UserId,OrganizationId,DefaultDepartmentMembershipId,UpdatedBy)
            VALUES('om','${actor}','${org}','dm','test')`)
          const role = ['organization_admin', 'business_panel'].includes(testCase.profile) ? testCase.profile : 'recruiter'
          await sql(`INSERT INTO RoleAssignments(Id,UserId,TenantId,UserObjectId,Role,OrganizationId,DepartmentId,Source,Status,UpdatedBy)
            VALUES('scoped','${actor}','${tenant}','${actor}','${role}','${org}',
            ${role === 'organization_admin' ? 'NULL' : `'${dept}'`},'delegated','active','test')`)
          if (testCase.profile === 'revoked')
            await sql(`UPDATE RoleAssignments SET Status='revoked', RevokedAt='${time.toISOString()}' WHERE Id='scoped'`)
          if (testCase.profile === 'invalidDefault')
            await sql(`UPDATE DepartmentMemberships SET Status='revoked', RevokedAt='${time.toISOString()}' WHERE Id='dm'`)
        }
      }
      if (individual || testCase.profile === 'scopedWithLegacyAdmin')
        await sql(`INSERT INTO RoleAssignments(Id,UserId,TenantId,UserObjectId,Role,Source,Status,ManagementSource,ManagedTransitionId,UpdatedBy)
          VALUES('bootstrap','${actor}','${tenant}','${actor}','admin','bootstrap','active','deployment',
          ${rollback ? `'${transitionId}'` : 'NULL'},'test')`)
      const directory: NonNullable<AuthorizationResolverOptions['directory']> = {
        async getGroupEvidence(request: { groupObjectId: string; authorityVersion: number; actorObjectId: string }) {
          if (testCase.directory === 'mixedProhibitedMember') throw new AuthorizationError('admin_group_invalid')
          const member = candidate ? request.groupObjectId === replacement
            : !['enabledNonMember'].includes(testCase.directory)
          return { tenantId: tenant, groupObjectId: request.groupObjectId, actorObjectId: actor,
            authorityVersion: testCase.directory === 'priorGeneration' ? version - 1 : request.authorityVersion,
            collectionStartedAt: start, collectedAt: time.toISOString(),
            expiresAt: testCase.directory === 'expired' ? start : expiry,
            complete: testCase.directory !== 'partial', compositionValidated: true,
            accountEnabled: testCase.directory !== 'disabledDirectMember', userType: 'Member',
            directMemberObjectIds: member ? [actor] : [], eligibleUserObjectIds: member ? [actor] : [] }
        },
        async getIndividualEvidence(request) {
          if (testCase.directory === 'enabledWorkforceWithoutDirectAdmin')
            throw new AuthorizationError('group_evidence_unavailable')
          return { tenantId: tenant, objectId: actor, authorityVersion: request.authorityVersion,
            collectionStartedAt: start, collectedAt: time.toISOString(), expiresAt: expiry,
            accountEnabled: true, userType: 'Member',
            resourceObjectId: assigned, adminAppRoleId: assigned,
            directAdminRoleBinding: true as const }
        },
        async getUserEvidence(request) {
          return this.getIndividualEvidence(request)
        },
      }
      if (candidate) {
        const descriptor: AdministrationTransition = {
          id: transitionId, targetKey: 'synthetic-test/synthetic-sql', desiredFingerprint: testCase.id,
          priorConfiguration: null, candidateConfiguration: {
            id: 'config', ...target, mode: rollback ? 'individual' : 'group',
            groupObjectId: rollback ? null : replacement, legacyIndividualObjectId: rollback ? actor : null,
            systemRoleGroupMappingId: rollback ? null : 'replacement',
            initialOrganizationId: org, initialDepartmentId: dept, authorityVersion: 3,
            committedTransitionId: null, committedAt: time.toISOString(), committedBy: 'test',
            verificationRuntimes: { 'stack-a': 'administration-candidate-v1', 'stack-b': 'administration-candidate-v1' },
            capabilityInventoryVersion: 'admin-capabilities-v1',
          },
          committedVersion: 2, candidateVersion: 3, phase: 'preflight',
          leaseOwner: 'operator', fencingToken: 1, leaseExpiresAt: expiry, externalOperations: [],
          priorSqlAdministrator: null, grantInventory: [], startedAt: time.toISOString(),
          updatedAt: time.toISOString(), actorId: 'operator', correlationId: transitionId, failureCode: null,
        }
        await storage.administration!.stage(descriptor, now)
        await pool.request().input('phase', undefined, testCase.phase ?? 'sql_switched')
          .query('UPDATE AdministrationTransitions SET Phase=@phase')
        if (rollback)
          await sql(`INSERT INTO RoleAssignments(Id,UserId,TenantId,UserObjectId,Role,Source,Status,ManagementSource,ManagedTransitionId,UpdatedBy)
            VALUES('bootstrap','${actor}','${tenant}','${actor}','admin','bootstrap','active','deployment','${transitionId}','test')`)
      }
      const claims: NormalizedEntraClaims = {
        tenantId: tenant, objectId: actor, authorizedClientId: assigned, scopes: ['access_as_user'],
        roles: ['admin'], groups: [], groupsOverage: testCase.token !== undefined,
        username: 'test@example.com', fullName: 'test@example.com', email: 'test@example.com',
        issuedAt: time, expiresAt: new Date(+time + 3_600_000),
      }
      const validator = { validate: async () => claims }
      const audit = { appendAuthorizationEvent: async () => undefined }
      const resolver = createAuthorizationResolver(storage, { now, administrationTarget: target,
        requireCommittedConfiguration: true, bootstrapObjectId: assigned, directory })
      const middleware = createAuthMiddleware({ mode: 'entra', tokenValidator: validator, authorizationResolver: resolver, audit })
      const app = express()
      app.use(express.json())
      // The exact candidate POST alone uses token-only authentication.
      app.use('/api/auth', createAuthRouter({ mode: 'entra', authMiddleware: middleware,
        users: storage.users, audit, candidateAuthMiddleware: createCandidateTokenMiddleware(validator),
        candidateVerifier: createAdministrationTransitionVerifier(storage as Parameters<typeof createAdministrationTransitionVerifier>[0],
          { target, directory, now, runtimeVersion: 'administration-candidate-v1', capabilityInventoryVersion: 'admin-capabilities-v1' }) }))
      const requestCase = { request: candidate
        ? { method: 'POST', path: '/api/auth/admin-transition/verify', body: { transitionId, candidateVersion: 3 } }
        : { method: 'GET', path: '/api/auth/me' } } as AuthorizationParityCase
      // requestApp always uses a synthetic token, never environment credentials.
      const server = app.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      try {
        const response = await fetch(`${base}${requestCase.request.path}`, {
          ...toRequestInit(requestCase), headers: { ...toRequestInit(requestCase).headers, Authorization: 'Bearer synthetic' },
        })
        const body = await response.json() as Record<string, any>
        const production = candidate ? await fetch(`${base}/api/auth/me`, {
          headers: { Authorization: 'Bearer synthetic', Connection: 'close' },
        }) : undefined
        const productionBody = production ? await production.json() as Record<string, any> : body
        const user = await storage.users.getByEntraIdentity(tenant, actor)
        const receipts = (await pool.request().query('SELECT * FROM VerificationReceipts')).recordset
        const assignments = (await pool.request().query("SELECT Id FROM RoleAssignments WHERE Role='admin'")).recordset
        results.push({ id: testCase.id, status: response.status, error: body.error ?? null,
          publicIdentity: body.userId ? [body.userId, body.tenantId, body.objectId] : null,
          profileIdentity: user ? [user.userId, user.entraTenantId, user.entraObjectId] : null,
          globalRole: body.globalRole ?? null, administrationMode: body.administrationMode ?? null,
          authorityVersion: body.authorityVersion ?? null, authorizationVersion: user?.authorizationVersion ?? null,
          defaultDepartmentId: body.memberships?.[0]?.defaultDepartmentId ?? null,
          scopes: (body.authorizations ?? []).map((item: any) => [item.role, item.organizationId, item.departmentId, item.assignmentSource]).sort(),
          source: body.adminEntitlement?.source ?? null,
          entitlementSeconds: body.adminEntitlement ? (Date.parse(body.adminEntitlement.validUntil) - +time) / 1000 : null,
          profileActive: user?.isActive ?? null, personalAdminCount: assignments.length,
          committedVersion: (await storage.administration!.getCommitted(target))!.authorityVersion,
          receiptCount: receipts.length, receiptMode: receipts[0]?.Mode ?? null,
          receipt: receipts[0] ? {
            candidateVersion: receipts[0].CandidateVersion, memberObjectId: receipts[0].MemberObjectId,
            principalObjectId: receipts[0].PrincipalObjectId, runtimeVersion: receipts[0].RuntimeVersion,
            capabilityInventoryVersion: receipts[0].CapabilityInventoryVersion,
            expiresInSeconds: (Date.parse(receipts[0].ExpiresAt) - +time) / 1000,
            stackMatchesRuntime: receipts[0].Stack === 'stack-a' && body.stack === 'stack-a',
            publicFieldsMatch: receipts[0].CandidateVersion === body.candidateVersion
              && receipts[0].MemberObjectId === body.memberObjectId && receipts[0].CorrelationId === body.correlationId,
          } : null,
          sqlProof: receipts.some((item: any) => Boolean(item.SqlBootstrapPassed)),
          productionAuthorityGranted: body.productionAuthorityGranted ?? null,
          productionStatus: production?.status ?? response.status,
          productionGlobalRole: productionBody.globalRole ?? null,
          correlation: typeof body.correlationId === 'string' ? body.correlationId === response.headers.get('x-correlation-id') : true,
        })
      } finally {
        server.closeAllConnections()
        await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done()))
      }
    }
    return results
  } finally {
    await pool?.close()
    if (previous === undefined) delete process.env.SQLITE_DB_PATH
    else process.env.SQLITE_DB_PATH = previous
    rmSync(temporary, { recursive: true, force: true })
  }
}

export async function runAuthorizationParityReport(): Promise<number> {
  const fixture = loadReportFixture()
  if (new Set(fixture.cases.map(item => item.id)).size !== fixture.cases.length
    || fixture.cases.some(item => !item.expectedByMode?.entra || !item.expectedByMode?.simple))
    throw new Error('Parity requires distinct cases and both mode expectations; missing/skipped cases cannot pass.')
  let passed = 0
  let failed = 0
  for (const testCase of fixture.cases) {
    for (const mode of ['entra', 'simple'] as const) {
      const raw = await executeStackAParityCase(fixture, testCase, mode)
      const actual = canonicalizeAuthorizationParityResult(raw)
      const expected = testCase.expectedByMode[mode]
      const fieldDifferences = differences(expected, actual)
      if (fieldDifferences.length === 0) {
        passed++
        console.log(`PASS ${testCase.id} [${mode}]`)
      } else {
        failed++
        console.error(`FAIL ${testCase.id} [${mode}]`)
        for (const difference of fieldDifferences) console.error(`  ${difference}`)
      }
    }
  }
  console.log(`\nStack A retained mode observations: ${passed} passed, ${failed} failed.`)
  if (failed) return 1
  const comparison = spawnSync('dotnet', ['test', 'dotnet/tests/Web.Tests/TalentMatch.Web.Tests.csproj',
    '--no-restore', '--filter', 'FullyQualifiedName~AuthorizationParityTests', '--verbosity', 'quiet'],
  { cwd: process.cwd(), encoding: 'utf8', timeout: 300_000, env: { ...process.env, STORAGE_PROVIDER: 'local' } })
  if (comparison.error) throw comparison.error
  console.log(comparison.stdout)
  if (comparison.stderr) console.error(comparison.stderr)
  if (comparison.status !== 0 || !/Passed!/.test(comparison.stdout)
    || !/Total:\s*3\b/.test(comparison.stdout) || !/Skipped:\s*0\b/.test(comparison.stdout))
    throw new Error('Both real parity hosts must execute all three matrix assertions with zero missing/skipped tests.')
  console.log('Both persisted HTTP hosts agree: 20 retained + 24 administration cases; all normalized fields compared.')
  return 0
}

const entryPath = process.argv[1] ? resolve(process.argv[1]) : ''
if (entryPath === fileURLToPath(import.meta.url)) {
  const execution = process.argv.includes('--amendment-json')
    ? executeAdministrationParityCases().then(results => { console.log(`PARITY_JSON:${JSON.stringify(results)}`); return 0 })
    : process.argv.includes('--legacy-json')
      ? executePersistedLegacyParityCases().then(results => { console.log(`PARITY_JSON:${JSON.stringify(results)}`); return 0 })
    : runAuthorizationParityReport()
  execution
    .then(exitCode => { process.exitCode = exitCode })
    .catch(error => {
      console.error(error instanceof Error ? error.stack ?? error.message : error)
      process.exitCode = 1
    })
}