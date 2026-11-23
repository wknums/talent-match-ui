import { randomUUID } from 'node:crypto'
import type {
  EntraAccessUser,
  EntraAccessUserPage,
  EntraOrganizationAccess,
  PutOrganizationAccessRequest,
  UpdateEntraAccessUserRequest,
  AutomaticAdministrationContextRequest,
} from '../../../src/types/index.js'
import {
  AccessManagementActor,
  EntraAccessError,
  validateScopedRoleAssignments,
  type EntraAccessSearchOptions,
} from '../../services/entra-access-management.js'
import { getPool, isAzureSql, sql } from '../db.js'
import { lockedTable, T } from '../table-names.js'
import type { StorageExecutor } from '../types.js'
import { administrationFailure, administrationQuery, configurationFromRow, requireCurrentGroupEvidence } from './administration-repo.js'

export interface EntraAccessManagementRepository {
  convergeSystemAdministratorContext(request: AutomaticAdministrationContextRequest, now?: () => Date): Promise<EntraAccessUser>
  list(actor: AccessManagementActor, options: EntraAccessSearchOptions): Promise<EntraAccessUserPage>
  get(actor: AccessManagementActor, objectId: string): Promise<EntraAccessUser | undefined>
  updateUser(
    actor: AccessManagementActor,
    objectId: string,
    request: UpdateEntraAccessUserRequest,
  ): Promise<EntraAccessUser>
  putOrganizationAccess(
    actor: AccessManagementActor,
    objectId: string,
    organizationId: string,
    request: PutOrganizationAccessRequest,
  ): Promise<EntraAccessUser>
  revokeRole(
    actor: AccessManagementActor,
    objectId: string,
    organizationId: string,
    assignmentId: string,
    expectedVersion: number,
  ): Promise<EntraAccessUser>
}

async function convergeSystemAdministratorContext(
  request: AutomaticAdministrationContextRequest, now = () => new Date(),
): Promise<EntraAccessUser> {
  const pool = await getPool()
  const transaction = pool.transaction()
  await transaction.begin(isAzureSql ? sql.ISOLATION_LEVEL.SERIALIZABLE : undefined)
  try {
    let configuration
    if (request.candidateTransitionId) {
      const pending = await administrationQuery(transaction, `SELECT * FROM ${lockedTable('AdministrationTransitions')} WHERE Id=@id`,
        { id: request.candidateTransitionId })
      const row = pending.recordset[0]
      if (!row || !['sql_switched', 'replacement_verified'].includes(row.Phase)
        || Date.parse(row.LeaseExpiresAt) <= now().getTime()) administrationFailure()
      configuration = JSON.parse(row.CandidateConfiguration)
      const committed = await administrationQuery(transaction, `SELECT AuthorityVersion FROM ${lockedTable('SystemAdministrationConfigurations')}
        WHERE EnvironmentKey=@environment AND TenantId=@tenant AND SqlTargetKey=@target`,
        { environment: configuration.environmentKey, tenant: request.tenantId, target: configuration.sqlTargetKey })
      if ((Number(committed.recordset[0]?.AuthorityVersion) || 0) !== Number(row.CommittedVersion)
        || configuration.id !== request.configurationId || configuration.tenantId !== request.tenantId
        || configuration.authorityVersion !== Number(row.CandidateVersion)) administrationFailure()
    } else {
      const stored = await administrationQuery(transaction, `SELECT * FROM ${lockedTable('SystemAdministrationConfigurations')}
        WHERE Id=@id AND TenantId=@tenant`, { id: request.configurationId, tenant: request.tenantId })
      if (!stored.recordset[0]) administrationFailure('admin_configuration_invalid')
      configuration = configurationFromRow(stored.recordset[0])
    }
    if (configuration.authorityVersion !== request.expectedAuthorityVersion) administrationFailure()
    if (configuration.mode !== 'group') administrationFailure('admin_configuration_invalid')
    const mapping = await administrationQuery(transaction, `SELECT Id FROM ${lockedTable('RoleGroupMappings')}
      WHERE Id=@id AND TenantId=@tenant AND GroupObjectId=@groupId AND Role='admin'
      AND Purpose='system_admin' AND Enabled=1`, {
      id: configuration.systemRoleGroupMappingId, tenant: request.tenantId, groupId: configuration.groupObjectId,
    })
    if (!mapping.recordset[0]) administrationFailure('admin_configuration_invalid')
    let target = await readTarget(transaction, request.tenantId, request.objectId)
    if (target && !asBoolean(target.IsActive)) administrationFailure('identity_disabled')
    requireCurrentGroupEvidence(request.evidence, configuration, request.objectId, now())
    const context = await administrationQuery(transaction, `SELECT d.Id FROM ${lockedTable('Departments', 'd')}
      INNER JOIN ${lockedTable('Organizations', 'o')} ON o.Id=d.OrganizationId
      WHERE d.Id=@department AND d.OrganizationId=@organization AND d.Status='active' AND o.Status='active'`, {
      department: configuration.initialDepartmentId, organization: configuration.initialOrganizationId,
    })
    if (!context.recordset[0]) throw new EntraAccessError('invalid_scope', 'The initial context is not active.', 400)
    let changed = !target
    if (!target) {
      if (request.expectedAuthorizationVersion !== 0) throw new EntraAccessError('version_conflict', 'Authorization state changed.', 409)
      // Immutable ID is the object ID, not a group, username or administrator-entered profile.
      await administrationQuery(transaction, `INSERT INTO ${T('Users')}
        (Id,Username,Role,FullName,Email,AuthenticationProvider,EntraTenantId,EntraObjectId,PasswordHash,IsActive,AuthorizationVersion)
        VALUES (@id,@username,'recruiter',@fullName,@email,'entra',@tenant,@object,NULL,1,0)`, {
        id: request.objectId, username: request.profile.username, fullName: request.profile.fullName, email: request.profile.email ?? '',
        tenant: request.tenantId, object: request.objectId,
      })
      target = await readTarget(transaction, request.tenantId, request.objectId)
    }
    const organizations = await administrationQuery(transaction, `SELECT om.*,
      dm.UserId AS DefaultUserId,dm.OrganizationId AS DefaultOrganizationId,dm.Status AS DefaultStatus,
      d.Status AS DepartmentStatus,o.Status AS OrganizationStatus
      FROM ${lockedTable('OrganizationMemberships', 'om')}
      LEFT JOIN ${T('DepartmentMemberships')} dm ON dm.Id=om.DefaultDepartmentMembershipId
      LEFT JOIN ${T('Departments')} d ON d.Id=dm.DepartmentId AND d.OrganizationId=dm.OrganizationId
      INNER JOIN ${T('Organizations')} o ON o.Id=om.OrganizationId
      WHERE om.UserId=@user AND om.Status='active'`, { user: target.Id })
    for (const membership of organizations.recordset) {
      if (membership.DefaultUserId && (membership.DefaultUserId !== target.Id || membership.DefaultOrganizationId !== membership.OrganizationId)) {
        throw new EntraAccessError('invalid_scope', 'Existing scope context is inconsistent.', 400)
      }
      if (membership.OrganizationStatus !== 'active'
        || ((membership.DefaultStatus !== 'active' || membership.DepartmentStatus !== 'active')
          && membership.OrganizationId !== configuration.initialOrganizationId)) {
        throw new EntraAccessError('invalid_scope', 'Existing scope context requires explicit repair.', 400)
      }
    }
    const existingInitial = organizations.recordset.find(row => row.OrganizationId === configuration.initialOrganizationId)
    const departments = await administrationQuery(transaction, `SELECT dm.* FROM ${lockedTable('DepartmentMemberships', 'dm')}
      INNER JOIN ${T('Departments')} d ON d.Id=dm.DepartmentId AND d.OrganizationId=dm.OrganizationId AND d.Status='active'
      WHERE dm.UserId=@user AND dm.OrganizationId=@organization AND dm.Status='active'`, {
      user: target.Id, organization: configuration.initialOrganizationId,
    })
    const missingContext = !existingInitial || !departments.recordset.some(row => row.DepartmentId === configuration.initialDepartmentId)
      || existingInitial.DefaultStatus !== 'active' || existingInitial.DepartmentStatus !== 'active'
    const changedProfile = target.Username !== request.profile.username || target.FullName !== request.profile.fullName
      || (target.Email || '') !== (request.profile.email || '')
    changed ||= missingContext || changedProfile
    const currentVersion = Number(target.AuthorizationVersion)
    if (currentVersion !== request.expectedAuthorizationVersion
      && (changed || request.expectedAuthorizationVersion > currentVersion)) {
      throw new EntraAccessError('version_conflict', 'Authorization state changed. Refresh and retry.', 409)
    }
    if (missingContext) {
      const desired = [...new Set([...departments.recordset.map(row => String(row.DepartmentId)), configuration.initialDepartmentId])]
      let defaultDepartment = configuration.initialDepartmentId
      if (existingInitial?.DefaultStatus === 'active' && existingInitial?.DepartmentStatus === 'active') {
        defaultDepartment = departments.recordset.find(row => row.Id === existingInitial.DefaultDepartmentMembershipId)?.DepartmentId ?? defaultDepartment
      }
      await convergeMembership(transaction, {
        tenantId: request.tenantId, objectId: request.objectId, globalAdmin: true,
        organizationAdminIds: [], correlationId: request.correlationId,
      }, target, configuration.initialOrganizationId, {
        expectedVersion: currentVersion, profile: request.profile,
        membership: { status: 'active', departmentIds: desired, defaultDepartmentId: defaultDepartment }, roleAssignments: [],
      })
    }
    if (changed) {
      await updateProfile(transaction, target.Id, request.profile)
      await advanceVersion(transaction, target.Id, currentVersion)
      await administrationQuery(transaction, `INSERT INTO ${T('ProcessingEvents')}
        (Id,Actor,Action,EntityType,EntityId,DetailsJson,Timestamp,CorrelationId)
        VALUES (@id,@actor,'auth.admin.context.provisioned','Authorization',@actor,@details,SYSUTCDATETIME(),@correlation)`, {
        id: randomUUID(), actor: request.objectId, correlation: request.correlationId,
        details: JSON.stringify({ tenantId: request.tenantId, principalObjectId: configuration.groupObjectId,
          subjectObjectId: request.objectId, targetKey: configuration.sqlTargetKey, authorityVersion: configuration.authorityVersion,
          result: 'succeeded' }),
      })
    }
    // A long transaction cannot turn evidence that expired while writing into a successful context.
    requireCurrentGroupEvidence(request.evidence, configuration, request.objectId, now())
    const aggregate = await readAggregate(transaction, request.tenantId, request.objectId)
    if (!aggregate) administrationFailure()
    await transaction.commit()
    return aggregate
  } catch (error) {
    await transaction.rollback()
    // Failure outcome is outside the rolled-back context transaction; never log a roster.
    try {
      await administrationQuery(pool, `INSERT INTO ${T('ProcessingEvents')}
        (Id,Actor,Action,EntityType,EntityId,DetailsJson,Timestamp,CorrelationId)
        VALUES (@id,@actor,'auth.admin.group.denied','Authorization',@actor,@details,SYSUTCDATETIME(),@correlation)`, {
        id: randomUUID(), actor: request.objectId, correlation: request.correlationId,
        details: JSON.stringify({ tenantId: request.tenantId, subjectObjectId: request.objectId,
          authorityVersion: request.expectedAuthorityVersion, result: 'denied',
          reasonCode: error && typeof error === 'object' && 'code' in error ? error.code : 'internal_error' }),
      })
    } catch { /* A failed audit never converts a denial into an allow. */ }
    throw error
  }
}

interface StoredAuthority {
  globalAdmin: boolean
  organizationAdminIds: string[]
}

function asBoolean(value: unknown): boolean {
  return value === true || value === 1
}

function escapeLikePattern(value: string): string {
  return value
    .replace(/~/g, '~~')
    .replace(/%/g, '~%')
    .replace(/_/g, '~_')
}

async function appendAudit(
  executor: StorageExecutor,
  actor: AccessManagementActor,
  action: 'access_management_succeeded' | 'access_management_failed',
  objectId: string,
  operation: string,
  code: string,
  organizationId?: string,
): Promise<void> {
  await executor.request()
    .input('id', sql.NVarChar, randomUUID())
    .input('actor', sql.NVarChar, actor.objectId)
    .input('action', sql.NVarChar, action)
    .input('entityType', sql.NVarChar, 'entra_access_user')
    .input('entityId', sql.NVarChar, objectId)
    .input('details', sql.NVarChar, JSON.stringify({
      operation, code, tenantId: actor.tenantId, targetObjectId: objectId, organizationId,
    }))
    .input('correlationId', sql.NVarChar, actor.correlationId)
    .query(`INSERT INTO ${T('ProcessingEvents')} (Id, Actor, Action, EntityType, EntityId, DetailsJson, Timestamp, CorrelationId)
      VALUES (@id, @actor, @action, @entityType, @entityId, @details, SYSUTCDATETIME(), @correlationId)`)
}

export async function readAuthority(executor: StorageExecutor, actor: AccessManagementActor): Promise<StoredAuthority> {
  const user = await executor.request()
    .input('tenantId', sql.NVarChar, actor.tenantId)
    .input('objectId', sql.NVarChar, actor.objectId)
    .query(`SELECT Id, IsActive, AuthorizationVersion FROM ${lockedTable('Users')}
      WHERE AuthenticationProvider = 'entra' AND EntraTenantId = @tenantId AND EntraObjectId = @objectId`)
  if (!user.recordset[0] || !asBoolean(user.recordset[0].IsActive)) {
    throw new EntraAccessError('forbidden', 'The actor is not an active Entra identity.', 403)
  }

  const assignments = await executor.request()
    .input('tenantId', sql.NVarChar, actor.tenantId)
    .input('objectId', sql.NVarChar, actor.objectId)
    .input('userId', sql.NVarChar, user.recordset[0].Id)
    .query(`SELECT ra.Role, ra.OrganizationId, ra.Source
      FROM ${lockedTable('RoleAssignments', 'ra')}
      WHERE ra.TenantId = @tenantId AND ra.UserObjectId = @objectId AND ra.Status = 'active'
        AND (ra.Role = 'admin' OR (ra.Role = 'organization_admin' AND EXISTS (
          SELECT 1 FROM ${T('OrganizationMemberships')} om
          WHERE om.UserId = @userId AND om.OrganizationId = ra.OrganizationId AND om.Status = 'active'
        )))`)
  const configurations = await administrationQuery(executor, `SELECT * FROM ${lockedTable('SystemAdministrationConfigurations')}
    WHERE TenantId=@tenant`, { tenant: actor.tenantId })
  let globalAdmin = false
  if (configurations.recordset.length) {
    const proof = actor.administrationProof
    const configuration = proof ? configurations.recordset.find(row =>
      row.EnvironmentKey === proof.environmentKey && row.SqlTargetKey === proof.sqlTargetKey) : undefined
    if (configuration && proof && actor.globalAdmin && proof.authorityVersion === Number(configuration.AuthorityVersion)
      && proof.authorizationVersion === Number(user.recordset[0].AuthorizationVersion)
      && proof.mode === configuration.Mode && Number.isFinite(Date.parse(proof.validUntil))
      && Date.parse(proof.validUntil) > Date.now() && Date.parse(proof.validUntil) <= Date.now() + 300_000) {
      if (configuration.Mode === 'group' && proof.source === 'system_group') {
        const mapping = await administrationQuery(executor, `SELECT Id FROM ${lockedTable('RoleGroupMappings')}
          WHERE Id=@id AND TenantId=@tenant AND GroupObjectId=@groupId AND Role='admin'
          AND Purpose='system_admin' AND Enabled=1 AND OrganizationId IS NULL AND DepartmentId IS NULL`, {
          id: configuration.SystemRoleGroupMappingId, tenant: actor.tenantId, groupId: configuration.GroupObjectId,
        })
        globalAdmin = Boolean(mapping.recordset[0])
      } else if (configuration.Mode === 'individual' && proof.source === 'legacy_individual'
        && configuration.LegacyIndividualObjectId === actor.objectId) {
        globalAdmin = assignments.recordset.some(row => row.Role === 'admin' && row.Source === 'bootstrap')
      }
    }
  } else {
    // Retained pre-amendment fixture/bootstrap behavior; production resolution requires a committed target.
    globalAdmin = assignments.recordset.some(row => row.Role === 'admin')
  }
  return {
    globalAdmin,
    organizationAdminIds: [...new Set(assignments.recordset
      .filter(row => row.Role === 'organization_admin' && row.OrganizationId && actor.organizationAdminIds.includes(row.OrganizationId))
      .map(row => String(row.OrganizationId)))],
  }
}

function requireAuthority(authority: StoredAuthority, organizationId?: string): void {
  if (authority.globalAdmin) return
  if (organizationId && authority.organizationAdminIds.includes(organizationId)) return
  throw new EntraAccessError('forbidden', 'The actor does not have authority for this operation.', 403)
}

function filterAggregateScopes(
  aggregate: EntraAccessUser,
  authority: StoredAuthority,
): EntraAccessUser {
  if (authority.globalAdmin || aggregate.organizations.length === 0) return aggregate
  return {
    ...aggregate,
    organizations: aggregate.organizations.filter(item =>
      authority.organizationAdminIds.includes(item.organizationId)),
  }
}

async function readTarget(
  executor: StorageExecutor,
  tenantId: string,
  objectId: string,
): Promise<any | undefined> {
  const result = await executor.request()
    .input('tenantId', sql.NVarChar, tenantId)
    .input('objectId', sql.NVarChar, objectId)
    .query(`SELECT * FROM ${lockedTable('Users')}
      WHERE AuthenticationProvider = 'entra' AND EntraTenantId = @tenantId AND EntraObjectId = @objectId`)
  return result.recordset[0]
}

async function readAggregate(
  executor: StorageExecutor,
  tenantId: string,
  objectId: string,
): Promise<EntraAccessUser | undefined> {
  const user = await readTarget(executor, tenantId, objectId)
  if (!user) return undefined

  const memberships = await executor.request()
    .input('userId', sql.NVarChar, user.Id)
    .query(`SELECT om.OrganizationId, om.Status, defaultDm.DepartmentId AS DefaultDepartmentId,
        dm.DepartmentId
      FROM ${T('OrganizationMemberships')} om
      LEFT JOIN ${T('DepartmentMemberships')} defaultDm
        ON defaultDm.Id = om.DefaultDepartmentMembershipId
        AND defaultDm.UserId = om.UserId AND defaultDm.OrganizationId = om.OrganizationId
      LEFT JOIN ${T('DepartmentMemberships')} dm
        ON dm.UserId = om.UserId AND dm.OrganizationId = om.OrganizationId AND dm.Status = 'active'
      WHERE om.UserId = @userId AND om.Status = 'active'
      ORDER BY om.OrganizationId, dm.DepartmentId`)
  const assignments = await executor.request()
    .input('tenantId', sql.NVarChar, tenantId)
    .input('objectId', sql.NVarChar, objectId)
    .query(`SELECT Id, Role, OrganizationId, DepartmentId, Source, Status
      FROM ${T('RoleAssignments')}
      WHERE TenantId = @tenantId AND UserObjectId = @objectId AND Status = 'active'
        AND Source IN ('delegated', 'group') AND Role <> 'admin'
      ORDER BY OrganizationId, Role, DepartmentId`)

  const organizations = new Map<string, EntraOrganizationAccess>()
  for (const row of memberships.recordset) {
    let organization = organizations.get(row.OrganizationId)
    if (!organization) {
      organization = {
        organizationId: row.OrganizationId,
        status: row.Status,
        departmentIds: [],
        defaultDepartmentId: row.DefaultDepartmentId ?? null,
        roleAssignments: [],
      }
      organizations.set(row.OrganizationId, organization)
    }
    if (row.DepartmentId && !organization.departmentIds.includes(row.DepartmentId)) {
      organization.departmentIds.push(row.DepartmentId)
    }
  }
  for (const row of assignments.recordset) {
    const organization = organizations.get(row.OrganizationId)
    if (!organization) continue
    organization.roleAssignments.push({
      id: row.Id,
      role: row.Role,
      organizationId: row.OrganizationId,
      departmentId: row.DepartmentId ?? null,
      source: row.Source,
      status: row.Status,
    })
  }
  return {
    objectId: user.EntraObjectId,
    username: user.Username,
    fullName: user.FullName,
    email: user.Email || null,
    isActive: asBoolean(user.IsActive),
    authorizationVersion: Number(user.AuthorizationVersion ?? 0),
    organizations: [...organizations.values()],
  }
}

async function requireTarget(
  executor: StorageExecutor,
  actor: AccessManagementActor,
  objectId: string,
): Promise<any> {
  const target = await readTarget(executor, actor.tenantId, objectId)
  if (!target) throw new EntraAccessError('not_found', 'The tenant-verified Entra profile was not found.', 404)
  return target
}

function requireVersionOrEquivalent(target: any, expectedVersion: number, equivalent: boolean): void {
  if ((!Number.isInteger(expectedVersion) || expectedVersion < 0)
    || (Number(target.AuthorizationVersion) !== expectedVersion && !equivalent)) {
    throw new EntraAccessError('version_conflict', 'Authorization state changed. Refresh and retry.', 409)
  }
}

function profileMatches(target: any, profile: PutOrganizationAccessRequest['profile']): boolean {
  return target.Username === profile.username && target.FullName === profile.fullName
    && (target.Email || '').toLowerCase() === (profile.email || '').toLowerCase()
}

async function organizationAccessMatches(
  executor: StorageExecutor, actor: AccessManagementActor, target: any,
  organizationId: string, request: PutOrganizationAccessRequest,
): Promise<boolean> {
  const organization = await executor.request().input('organizationId', sql.NVarChar, organizationId)
    .query(`SELECT Id FROM ${lockedTable('Organizations')} WHERE Id=@organizationId AND Status='active'`)
  if (!organization.recordset[0]) throw new EntraAccessError('not_found', 'The organization was not found.', 404)
  if (request.membership.status === 'active') {
    const departments = await executor.request().input('organizationId', sql.NVarChar, organizationId)
      .query(`SELECT Id FROM ${lockedTable('Departments')} WHERE OrganizationId=@organizationId AND Status='active'`)
    if (!request.membership.departmentIds.every(id => departments.recordset.some(row => row.Id === id))) {
      throw new EntraAccessError('invalid_scope', 'Every department must be active in the selected organization.', 400)
    }
  }
  const aggregate = await readAggregate(executor, actor.tenantId, target.EntraObjectId)
  const scope = aggregate!.organizations.find(item => item.organizationId === organizationId)
  if (!profileMatches(target, request.profile)) return false
  if (request.membership.status === 'revoked') return !scope
  if (!scope || scope.defaultDepartmentId !== request.membership.defaultDepartmentId
    || scope.departmentIds.length !== request.membership.departmentIds.length
    || !scope.departmentIds.every(id => request.membership.departmentIds.includes(id))) return false
  const key = (role: { role: string; departmentId: string | null }) => `${role.role}:${role.departmentId ?? ''}`
  const currentRoles = scope.roleAssignments.filter(item => item.source === 'delegated').map(key)
  return currentRoles.length === request.roleAssignments.length
    && request.roleAssignments.every(item => currentRoles.includes(key(item)))
}

async function advanceVersion(executor: StorageExecutor, userId: string, expectedVersion: number): Promise<void> {
  const result = await executor.request()
    .input('userId', sql.NVarChar, userId)
    .input('expectedVersion', sql.Int, expectedVersion)
    .query(`UPDATE ${T('Users')} SET AuthorizationVersion = AuthorizationVersion + 1
      WHERE Id = @userId AND AuthorizationVersion = @expectedVersion`)
  if ((result.rowsAffected?.[0] ?? 0) !== 1) {
    throw new EntraAccessError('version_conflict', 'Authorization state changed. Refresh and retry.', 409)
  }
}

async function mutate<T>(
  actor: AccessManagementActor,
  objectId: string,
  operation: string,
  work: (transaction: StorageExecutor) => Promise<T>,
  organizationId?: string,
): Promise<T> {
  const pool = await getPool()
  const transaction = pool.transaction()
  await transaction.begin(isAzureSql ? sql.ISOLATION_LEVEL.SERIALIZABLE : undefined)
  try {
    const result = await work(transaction)
    if (actor.administrationProof && Date.parse(actor.administrationProof.validUntil) <= Date.now()) {
      throw new EntraAccessError('forbidden', 'Current administration proof expired. Refresh and retry.', 403)
    }
    await appendAudit(transaction, actor, 'access_management_succeeded', objectId, operation, 'success', organizationId)
    await transaction.commit()
    return result
  } catch (error) {
    await transaction.rollback()
    try {
      await appendAudit(
        pool,
        actor,
        'access_management_failed',
        objectId,
        operation,
        error instanceof EntraAccessError ? error.code : 'internal_error',
        organizationId,
      )
    } catch {
      // The original operation error remains authoritative if audit persistence is unavailable.
    }
    throw error
  }
}

async function updateProfile(
  executor: StorageExecutor,
  userId: string,
  profile: PutOrganizationAccessRequest['profile'],
): Promise<void> {
  await executor.request()
    .input('userId', sql.NVarChar, userId)
    .input('username', sql.NVarChar, profile.username)
    .input('fullName', sql.NVarChar, profile.fullName)
    .input('email', sql.NVarChar, profile.email ?? '')
    .query(`UPDATE ${T('Users')} SET Username = @username, FullName = @fullName, Email = @email WHERE Id = @userId`)
}

async function convergeMembership(
  executor: StorageExecutor,
  actor: AccessManagementActor,
  target: any,
  organizationId: string,
  request: PutOrganizationAccessRequest,
): Promise<void> {
  const organization = await executor.request()
    .input('organizationId', sql.NVarChar, organizationId)
    .query(`SELECT Id FROM ${lockedTable('Organizations')} WHERE Id = @organizationId AND Status = 'active'`)
  if (!organization.recordset[0]) throw new EntraAccessError('not_found', 'The organization was not found.', 404)

  const activeOrganization = await executor.request()
    .input('userId', sql.NVarChar, target.Id)
    .input('organizationId', sql.NVarChar, organizationId)
    .query(`SELECT Id FROM ${lockedTable('OrganizationMemberships')}
      WHERE UserId = @userId AND OrganizationId = @organizationId AND Status = 'active'`)
  const activeDepartments = await executor.request()
    .input('userId', sql.NVarChar, target.Id)
    .input('organizationId', sql.NVarChar, organizationId)
    .query(`SELECT Id, DepartmentId FROM ${lockedTable('DepartmentMemberships')}
      WHERE UserId = @userId AND OrganizationId = @organizationId AND Status = 'active'`)

  if (request.membership.status === 'revoked') {
    await executor.request().input('userId', sql.NVarChar, target.Id)
      .input('organizationId', sql.NVarChar, organizationId).input('updatedBy', sql.NVarChar, actor.objectId)
      .query(`UPDATE ${T('OrganizationMemberships')} SET Status = 'revoked', RevokedAt = SYSUTCDATETIME(), UpdatedBy = @updatedBy
        WHERE UserId = @userId AND OrganizationId = @organizationId AND Status = 'active'`)
    await executor.request().input('userId', sql.NVarChar, target.Id)
      .input('organizationId', sql.NVarChar, organizationId).input('updatedBy', sql.NVarChar, actor.objectId)
      .query(`UPDATE ${T('DepartmentMemberships')} SET Status = 'revoked', RevokedAt = SYSUTCDATETIME(), UpdatedBy = @updatedBy
        WHERE UserId = @userId AND OrganizationId = @organizationId AND Status = 'active'`)
    return
  }

  const departmentRequest = executor.request().input('organizationId', sql.NVarChar, organizationId)
  const placeholders = request.membership.departmentIds.map((departmentId, index) => {
    departmentRequest.input(`department${index}`, sql.NVarChar, departmentId)
    return `@department${index}`
  })
  const departments = await departmentRequest.query(`SELECT Id FROM ${lockedTable('Departments')}
    WHERE OrganizationId = @organizationId AND Status = 'active' AND Id IN (${placeholders.join(', ')})`)
  if (departments.recordset.length !== request.membership.departmentIds.length) {
    throw new EntraAccessError('invalid_scope', 'Every department must be active in the selected organization.', 400)
  }

  const desiredIds = new Set(request.membership.departmentIds)
  for (const membership of activeDepartments.recordset) {
    if (desiredIds.has(membership.DepartmentId)) continue
    await executor.request().input('id', sql.NVarChar, membership.Id).input('updatedBy', sql.NVarChar, actor.objectId)
      .query(`UPDATE ${T('DepartmentMemberships')} SET Status = 'revoked', RevokedAt = SYSUTCDATETIME(), UpdatedBy = @updatedBy WHERE Id = @id`)
  }
  const membershipIds = new Map(activeDepartments.recordset
    .filter(row => desiredIds.has(row.DepartmentId))
    .map(row => [String(row.DepartmentId), String(row.Id)]))
  for (const departmentId of request.membership.departmentIds) {
    if (membershipIds.has(departmentId)) continue
    const membershipId = randomUUID()
    await executor.request().input('id', sql.NVarChar, membershipId).input('userId', sql.NVarChar, target.Id)
      .input('organizationId', sql.NVarChar, organizationId).input('departmentId', sql.NVarChar, departmentId)
      .input('updatedBy', sql.NVarChar, actor.objectId)
      .query(`INSERT INTO ${T('DepartmentMemberships')} (Id, UserId, OrganizationId, DepartmentId, Status, EffectiveAt, UpdatedBy)
        VALUES (@id, @userId, @organizationId, @departmentId, 'active', SYSUTCDATETIME(), @updatedBy)`)
    membershipIds.set(departmentId, membershipId)
  }

  const defaultMembershipId = membershipIds.get(request.membership.defaultDepartmentId!)
  if (!defaultMembershipId) throw new EntraAccessError('invalid_scope', 'The explicit default is not active.', 400)
  if (activeOrganization.recordset[0]) {
    await executor.request().input('id', sql.NVarChar, activeOrganization.recordset[0].Id)
      .input('defaultId', sql.NVarChar, defaultMembershipId).input('updatedBy', sql.NVarChar, actor.objectId)
      .query(`UPDATE ${T('OrganizationMemberships')} SET DefaultDepartmentMembershipId = @defaultId, UpdatedBy = @updatedBy WHERE Id = @id`)
  } else {
    await executor.request().input('id', sql.NVarChar, randomUUID()).input('userId', sql.NVarChar, target.Id)
      .input('organizationId', sql.NVarChar, organizationId).input('defaultId', sql.NVarChar, defaultMembershipId)
      .input('updatedBy', sql.NVarChar, actor.objectId)
      .query(`INSERT INTO ${T('OrganizationMemberships')} (Id, UserId, OrganizationId, DefaultDepartmentMembershipId, Status, EffectiveAt, UpdatedBy)
        VALUES (@id, @userId, @organizationId, @defaultId, 'active', SYSUTCDATETIME(), @updatedBy)`)
  }
}

async function convergeDelegatedRoles(
  executor: StorageExecutor,
  actor: AccessManagementActor,
  target: any,
  organizationId: string,
  request: PutOrganizationAccessRequest,
): Promise<void> {
  const existing = await executor.request().input('tenantId', sql.NVarChar, actor.tenantId)
    .input('objectId', sql.NVarChar, target.EntraObjectId).input('organizationId', sql.NVarChar, organizationId)
    .query(`SELECT Id, Role, DepartmentId FROM ${lockedTable('RoleAssignments')}
      WHERE TenantId = @tenantId AND UserObjectId = @objectId AND OrganizationId = @organizationId
        AND Source = 'delegated' AND Status = 'active'`)
  const desired = request.membership.status === 'active' ? request.roleAssignments : []
  const desiredKeys = new Set(desired.map(item => `${item.role}:${item.departmentId ?? ''}`))
  for (const assignment of existing.recordset) {
    if (desiredKeys.has(`${assignment.Role}:${assignment.DepartmentId ?? ''}`)) continue
    await executor.request().input('id', sql.NVarChar, assignment.Id).input('updatedBy', sql.NVarChar, actor.objectId)
      .query(`UPDATE ${T('RoleAssignments')} SET Status = 'revoked', RevokedAt = SYSUTCDATETIME(), UpdatedAt = SYSUTCDATETIME(), UpdatedBy = @updatedBy WHERE Id = @id`)
  }
  const existingKeys = new Set(existing.recordset.map(row => `${row.Role}:${row.DepartmentId ?? ''}`))
  for (const assignment of desired) {
    const key = `${assignment.role}:${assignment.departmentId ?? ''}`
    if (existingKeys.has(key)) continue
    await executor.request().input('id', sql.NVarChar, randomUUID()).input('userId', sql.NVarChar, target.Id)
      .input('tenantId', sql.NVarChar, actor.tenantId).input('objectId', sql.NVarChar, target.EntraObjectId)
      .input('role', sql.NVarChar, assignment.role).input('organizationId', sql.NVarChar, organizationId)
      .input('departmentId', sql.NVarChar, assignment.departmentId).input('updatedBy', sql.NVarChar, actor.objectId)
      .query(`INSERT INTO ${T('RoleAssignments')} (Id, UserId, TenantId, UserObjectId, Role, OrganizationId, DepartmentId, Source, Status, EffectiveAt, CreatedAt, UpdatedAt, UpdatedBy)
        VALUES (@id, @userId, @tenantId, @objectId, @role, @organizationId, @departmentId, 'delegated', 'active', SYSUTCDATETIME(), SYSUTCDATETIME(), SYSUTCDATETIME(), @updatedBy)`)
  }
}

const repository: EntraAccessManagementRepository = {
  convergeSystemAdministratorContext,
  async list(actor, options) {
    const pool = await getPool()
    const authority = await readAuthority(pool, actor)
    if (options.organizationId) {
      requireAuthority(authority, options.organizationId)
    } else if (!authority.globalAdmin && authority.organizationAdminIds.length === 0) {
      requireAuthority(authority)
    }
    const request = pool.request().input('tenantId', sql.NVarChar, actor.tenantId)
      .input('take', sql.Int, options.limit + 1)
    const predicates = ["u.AuthenticationProvider = 'entra'", 'u.EntraTenantId = @tenantId']
    if (options.search) {
      request.input('search', sql.NVarChar, `%${escapeLikePattern(options.search)}%`)
      predicates.push(`(u.Username LIKE @search ESCAPE '~'
        OR u.FullName LIKE @search ESCAPE '~'
        OR u.Email LIKE @search ESCAPE '~')`)
    }
    if (options.cursor) { request.input('cursor', sql.NVarChar, options.cursor); predicates.push('u.Id > @cursor') }
    if (options.organizationId) {
      request.input('organizationId', sql.NVarChar, options.organizationId)
      predicates.push(`EXISTS (SELECT 1 FROM ${T('OrganizationMemberships')} om WHERE om.UserId = u.Id AND om.OrganizationId = @organizationId AND om.Status = 'active')`)
    }
    if (!authority.globalAdmin) {
      const scope = authority.organizationAdminIds.map((id, index) => {
        request.input(`scope${index}`, sql.NVarChar, id)
        return `@scope${index}`
      })
      predicates.push(`(NOT EXISTS (SELECT 1 FROM ${T('OrganizationMemberships')} pending WHERE pending.UserId = u.Id AND pending.Status = 'active')
        OR EXISTS (SELECT 1 FROM ${T('OrganizationMemberships')} scoped WHERE scoped.UserId = u.Id AND scoped.Status = 'active' AND scoped.OrganizationId IN (${scope.join(', ')})))`)
    }
    if (options.status === 'disabled') predicates.push('u.IsActive = 0')
    if (options.status === 'pending') predicates.push(`u.IsActive = 1 AND NOT EXISTS (SELECT 1 FROM ${T('OrganizationMemberships')} pending WHERE pending.UserId = u.Id AND pending.Status = 'active')`)
    if (options.status === 'active') predicates.push(`u.IsActive = 1 AND EXISTS (SELECT 1 FROM ${T('OrganizationMemberships')} activeMembership WHERE activeMembership.UserId = u.Id AND activeMembership.Status = 'active')`)
    const result = await request.query(`SELECT u.Id AS CursorId, u.EntraObjectId FROM ${T('Users')} u
      WHERE ${predicates.join(' AND ')} ORDER BY u.Id OFFSET 0 ROWS FETCH NEXT @take ROWS ONLY`)
    const pageRows = result.recordset.slice(0, options.limit)
    const items = await Promise.all(pageRows.map(async (row: { CursorId: string; EntraObjectId: string }) => {
      const aggregate = await readAggregate(pool, actor.tenantId, row.EntraObjectId)
      return aggregate ? filterAggregateScopes(aggregate, authority) : undefined
    }))
    return {
      items: items.filter((item): item is EntraAccessUser => item !== undefined),
      nextCursor: result.recordset.length > options.limit ? pageRows.at(-1)?.CursorId ?? null : null,
    }
  },

  async get(actor, objectId) {
    const pool = await getPool()
    const authority = await readAuthority(pool, actor)
    if (!authority.globalAdmin && authority.organizationAdminIds.length === 0) requireAuthority(authority)
    const aggregate = await readAggregate(pool, actor.tenantId, objectId)
    if (!aggregate) return undefined
    if (!authority.globalAdmin) {
      const visible = aggregate.organizations.length === 0
        || aggregate.organizations.some(item => authority.organizationAdminIds.includes(item.organizationId))
      if (!visible) throw new EntraAccessError('forbidden', 'The profile is outside the actor scope.', 403)
    }
    return filterAggregateScopes(aggregate, authority)
  },

  async updateUser(actor, objectId, request) {
    return await mutate(actor, objectId, 'update_user', async transaction => {
      const authority = await readAuthority(transaction, actor)
      requireAuthority(authority)
      const target = await requireTarget(transaction, actor, objectId)
      const equivalent = (!request.profile || profileMatches(target, request.profile))
        && (request.isActive === undefined || asBoolean(target.IsActive) === request.isActive)
      requireVersionOrEquivalent(target, request.expectedVersion, equivalent)
      const update = transaction.request().input('userId', sql.NVarChar, target.Id)
      const sets: string[] = []
      if (request.profile) {
        sets.push('Username = @username', 'FullName = @fullName', 'Email = @email')
        update.input('username', sql.NVarChar, request.profile.username)
          .input('fullName', sql.NVarChar, request.profile.fullName)
          .input('email', sql.NVarChar, request.profile.email ?? '')
      }
      if (request.isActive !== undefined) {
        sets.push('IsActive = @isActive')
        update.input('isActive', sql.Bit, request.isActive ? 1 : 0)
      }
      if (!equivalent) {
        if (sets.length > 0) await update.query(`UPDATE ${T('Users')} SET ${sets.join(', ')} WHERE Id = @userId`)
        await advanceVersion(transaction, target.Id, request.expectedVersion)
      }
      return filterAggregateScopes((await readAggregate(transaction, actor.tenantId, objectId))!, authority)
    })
  },

  async putOrganizationAccess(actor, objectId, organizationId, request) {
    return await mutate(actor, objectId, 'put_organization_access', async transaction => {
      const authority = await readAuthority(transaction, actor)
      requireAuthority(authority, organizationId)
      validateScopedRoleAssignments(authority, request)
      const target = await requireTarget(transaction, actor, objectId)
      const equivalent = await organizationAccessMatches(transaction, actor, target, organizationId, request)
      requireVersionOrEquivalent(target, request.expectedVersion, equivalent)
      if (!equivalent) {
        await updateProfile(transaction, target.Id, request.profile)
        await convergeMembership(transaction, actor, target, organizationId, request)
        await convergeDelegatedRoles(transaction, actor, target, organizationId, request)
        await advanceVersion(transaction, target.Id, request.expectedVersion)
      }
      return filterAggregateScopes((await readAggregate(transaction, actor.tenantId, objectId))!, authority)
    }, organizationId)
  },

  async revokeRole(actor, objectId, organizationId, assignmentId, expectedVersion) {
    return await mutate(actor, objectId, 'revoke_role', async transaction => {
      const authority = await readAuthority(transaction, actor)
      requireAuthority(authority, organizationId)
      const target = await requireTarget(transaction, actor, objectId)
      const assignment = await transaction.request().input('id', sql.NVarChar, assignmentId)
        .input('userId', sql.NVarChar, target.Id).input('organizationId', sql.NVarChar, organizationId)
        .query(`SELECT Status FROM ${lockedTable('RoleAssignments')} WHERE Id=@id AND UserId=@userId
          AND OrganizationId=@organizationId AND Source='delegated' AND Role<>'admin'`)
      if (!assignment.recordset[0]) throw new EntraAccessError('not_found', 'The delegated role assignment was not found.', 404)
      const equivalent = assignment.recordset[0].Status === 'revoked'
      requireVersionOrEquivalent(target, expectedVersion, equivalent)
      if (equivalent) return filterAggregateScopes((await readAggregate(transaction, actor.tenantId, objectId))!, authority)
      const result = await transaction.request().input('id', sql.NVarChar, assignmentId)
        .input('userId', sql.NVarChar, target.Id).input('organizationId', sql.NVarChar, organizationId)
        .input('updatedBy', sql.NVarChar, actor.objectId)
        .query(`UPDATE ${T('RoleAssignments')} SET Status = 'revoked', RevokedAt = SYSUTCDATETIME(), UpdatedAt = SYSUTCDATETIME(), UpdatedBy = @updatedBy
          WHERE Id = @id AND UserId = @userId AND OrganizationId = @organizationId AND Source = 'delegated' AND Status = 'active'`)
      if ((result.rowsAffected?.[0] ?? 0) !== 1) {
        throw new EntraAccessError('not_found', 'The delegated role assignment was not found.', 404)
      }
      await advanceVersion(transaction, target.Id, expectedVersion)
      return filterAggregateScopes((await readAggregate(transaction, actor.tenantId, objectId))!, authority)
    }, organizationId)
  },
}

export const accessManagementRepo = Object.freeze(repository)