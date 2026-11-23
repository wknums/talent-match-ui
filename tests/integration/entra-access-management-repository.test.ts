import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { AccessManagementActor } from '../../server/services/entra-access-management.js'

const tenantId = '10000000-0000-4000-8000-000000000001'
const actorObjectId = '10000000-0000-4000-8000-000000000002'
const actorUserId = '10000000-0000-4000-8000-000000000003'
const targetObjectId = '20000000-0000-4000-8000-000000000001'
const targetUserId = '20000000-0000-4000-8000-000000000002'
const organizationId = '30000000-0000-4000-8000-000000000001'
const otherOrganizationId = '30000000-0000-4000-8000-000000000002'
const departmentAId = '40000000-0000-4000-8000-000000000001'
const departmentBId = '40000000-0000-4000-8000-000000000002'
const otherDepartmentId = '40000000-0000-4000-8000-000000000003'
const temporaryDirectory = mkdtempSync(join(tmpdir(), 'talentmatch-access-repo-'))
let systemConfigurationSeeded = false

let pool: any
let closePool: () => Promise<void>
let repository: typeof import('../../server/storage/repos/access-management-repo.js').accessManagementRepo

const actor = (overrides: Partial<AccessManagementActor> = {}): AccessManagementActor => ({
  tenantId,
  objectId: actorObjectId,
  globalAdmin: true,
  organizationAdminIds: [],
  correlationId: '50000000-0000-4000-8000-000000000001',
  administrationProof: systemConfigurationSeeded ? {
    environmentKey: 'synthetic-environment', sqlTargetKey: 'synthetic-sql', authorityVersion: 1,
    authorizationVersion: 0, mode: 'group' as const, source: 'system_group' as const,
    validUntil: new Date(Date.now() + 180_000).toISOString(),
  } : undefined,
  ...overrides,
})

async function query(sqlText: string) {
  const statements = sqlText.split(';').map(statement => statement.trim()).filter(Boolean)
  let result: any
  for (const statement of statements) result = await pool.request().query(statement)
  return result
}

async function seed() {
  await query(`
    INSERT INTO Users (Id, Username, Role, FullName, Email, CreatedAt, AuthenticationProvider, EntraTenantId, EntraObjectId, IsActive, AuthorizationVersion)
    VALUES ('${actorUserId}', 'admin@example.com', 'admin', 'Admin', 'admin@example.com', datetime('now'), 'entra', '${tenantId}', '${actorObjectId}', 1, 0),
           ('${targetUserId}', 'target@example.com', 'recruiter', 'Target', 'target@example.com', datetime('now'), 'entra', '${tenantId}', '${targetObjectId}', 1, 0);
    INSERT INTO Organizations (Id, Name, Status, UpdatedBy)
    VALUES ('${organizationId}', 'Primary', 'active', 'seed'),
           ('${otherOrganizationId}', 'Other', 'active', 'seed');
    INSERT INTO Departments (Id, OrganizationId, Name, Status, UpdatedBy)
    VALUES ('${departmentAId}', '${organizationId}', 'A', 'active', 'seed'),
           ('${departmentBId}', '${organizationId}', 'B', 'active', 'seed'),
           ('${otherDepartmentId}', '${otherOrganizationId}', 'Other', 'active', 'seed');
    INSERT INTO RoleAssignments (Id, UserId, TenantId, UserObjectId, Role, Source, Status, UpdatedBy)
    VALUES ('60000000-0000-4000-8000-000000000001', '${actorUserId}', '${tenantId}', '${actorObjectId}', 'admin', 'bootstrap', 'active', 'seed');
  `)
}

function request(expectedVersion = 0) {
  return {
    expectedVersion,
    profile: { username: 'target@example.com', fullName: 'Target User', email: 'target@example.com' },
    membership: {
      status: 'active' as const,
      departmentIds: [departmentAId, departmentBId],
      defaultDepartmentId: departmentAId,
    },
    roleAssignments: [{ role: 'recruiter' as const, departmentId: departmentAId }],
  }
}

beforeAll(async () => {
  process.env.STORAGE_PROVIDER = 'local'
  process.env.SQLITE_DB_PATH = join(temporaryDirectory, 'access.db')
  const database = await import('../../server/storage/db.js')
  await database.initializeDatabase()
  pool = await database.getPool()
  closePool = () => pool.close()
  repository = (await import('../../server/storage/repos/access-management-repo.js')).accessManagementRepo
})

beforeEach(async () => {
  systemConfigurationSeeded = false
  await query(`
    DELETE FROM ProcessingEvents;
    DELETE FROM RoleAssignments;
    DELETE FROM SystemAdministrationConfigurations;
    DELETE FROM RoleGroupMappings;
    DELETE FROM OrganizationMemberships;
    DELETE FROM DepartmentMemberships;
    DELETE FROM Departments;
    DELETE FROM Organizations;
    DELETE FROM Users;
  `)
  await seed()
})

afterAll(async () => {
  await closePool()
  rmSync(temporaryDirectory, { recursive: true, force: true })
})

describe('Stack A Entra access-management repository', () => {
  const groupObjectId = '70000000-0000-4000-8000-000000000010'
  const configurationId = '70000000-0000-4000-8000-000000000011'
  const clock = () => new Date('2026-11-06T08:00:00.000Z')
  const automaticRequest = () => ({
    configurationId, expectedAuthorityVersion: 1, expectedAuthorizationVersion: 0,
    tenantId, objectId: targetObjectId,
    profile: { username: 'synthetic-member', fullName: 'Synthetic member', email: null },
    correlationId: '50000000-0000-4000-8000-000000000010',
    evidence: {
      tenantId, groupObjectId, authorityVersion: 1, actorObjectId: targetObjectId,
      collectionStartedAt: '2026-11-06T07:59:00.000Z', collectedAt: '2026-11-06T07:59:01.000Z',
      expiresAt: '2026-11-06T08:04:00.000Z', complete: true, compositionValidated: true,
      directMemberObjectIds: [targetObjectId], eligibleUserObjectIds: [targetObjectId],
      accountEnabled: true, userType: 'Member',
    },
  })

  async function automaticSetup() {
    expect(repository).toHaveProperty('convergeSystemAdministratorContext')
    await query(`INSERT INTO RoleGroupMappings
      (Id,TenantId,GroupObjectId,Role,Purpose,UpdatedBy)
      VALUES ('${groupObjectId}','${tenantId}','${groupObjectId}','admin','system_admin','test');
      INSERT INTO SystemAdministrationConfigurations
      (Id,EnvironmentKey,TenantId,SqlTargetKey,Mode,GroupObjectId,SystemRoleGroupMappingId,InitialOrganizationId,InitialDepartmentId,AuthorityVersion,CommittedAt,CommittedBy)
      VALUES ('${configurationId}','synthetic-environment','${tenantId}','synthetic-sql','group','${groupObjectId}','${groupObjectId}',
      '${organizationId}','${departmentAId}',1,'2026-11-06T07:00:00.000Z','test')`)
    systemConfigurationSeeded = true
    return (repository as unknown as {
      convergeSystemAdministratorContext(request: ReturnType<typeof automaticRequest>, now: () => Date): Promise<unknown>
    }).convergeSystemAdministratorContext
  }

  it('computed Admin manages the complete manual lifecycle without a personal Admin grant', async () => {
    await automaticSetup()
    await query(`DELETE FROM RoleAssignments WHERE UserId='${actorUserId}'`)
    const admin = actor()
    expect((await repository.list(admin, { status: 'pending', limit: 1 })).items).toHaveLength(1)
    expect((await repository.get(admin, targetObjectId))?.organizations).toEqual([])
    // Six ordinary scoped attempts: initial, two repeats, two concurrent, then explicit replacement.
    await repository.putOrganizationAccess(admin, targetObjectId, organizationId, request())
    for (let repeat = 0; repeat < 2; repeat++) {
      expect((await repository.putOrganizationAccess(admin, targetObjectId, organizationId, request())).authorizationVersion).toBe(1)
    }
    const concurrent = await Promise.all([0, 1].map(() =>
      repository.putOrganizationAccess(admin, targetObjectId, organizationId, request())))
    expect(concurrent.map(item => item.authorizationVersion)).toEqual([1, 1])
    const replacement = await repository.putOrganizationAccess(admin, targetObjectId, organizationId, {
      ...request(1), membership: { status: 'active', departmentIds: [departmentBId], defaultDepartmentId: departmentBId },
      roleAssignments: [{ role: 'recruiter', departmentId: departmentBId }],
    })
    expect(replacement.authorizationVersion).toBe(2)
    expect(replacement.organizations[0].defaultDepartmentId).toBe(departmentBId)
    const assignment = replacement.organizations[0].roleAssignments[0]
    await repository.revokeRole(admin, targetObjectId, organizationId, assignment.id, 2)
    expect((await repository.revokeRole(admin, targetObjectId, organizationId, assignment.id, 2)).authorizationVersion).toBe(3)
    await repository.updateUser(admin, targetObjectId, { expectedVersion: 3, isActive: false })
    const disabled = await repository.putOrganizationAccess(admin, targetObjectId, organizationId, {
      ...request(4), membership: { status: 'active', departmentIds: [departmentBId], defaultDepartmentId: departmentBId },
      roleAssignments: [],
    })
    expect(disabled.isActive).toBe(false)
    expect((await repository.updateUser(admin, targetObjectId, { expectedVersion: 4, isActive: true })).isActive).toBe(true)
    await expect(repository.putOrganizationAccess(admin, otherDepartmentId, organizationId, request()))
      .rejects.toMatchObject({ code: 'not_found' })
    expect((await query("SELECT COUNT(*) AS Count FROM RoleAssignments WHERE Role='admin'")).recordset[0].Count).toBe(0)
    expect((await query(`SELECT COUNT(*) AS Count FROM ProcessingEvents WHERE Action='access_management_succeeded' AND CorrelationId='${admin.correlationId}'`)).recordset[0].Count).toBe(11)
    expect((await query("SELECT COUNT(*) AS Count FROM ProcessingEvents WHERE Action='access_management_failed'")).recordset[0].Count).toBe(1)
  })

  it.each(['disabled', 'version', 'generation', 'mapping', 'expired', 'missing'] as const)(
    'revalidates computed actor %s for every mutation and read', async invalid => {
      await automaticSetup()
      const admin = actor()
      if (invalid === 'disabled') await query(`UPDATE Users SET IsActive=0 WHERE Id='${actorUserId}'`)
      if (invalid === 'version') await query(`UPDATE Users SET AuthorizationVersion=1 WHERE Id='${actorUserId}'`)
      if (invalid === 'generation') await query('UPDATE SystemAdministrationConfigurations SET AuthorityVersion=2')
      if (invalid === 'mapping') await query('UPDATE RoleGroupMappings SET Enabled=0')
      if (invalid === 'expired') admin.administrationProof!.validUntil = new Date(Date.now() - 1).toISOString()
      if (invalid === 'missing') admin.administrationProof = undefined
      for (const operation of [
        () => repository.list(admin, { limit: 25 }),
        () => repository.get(admin, targetObjectId),
        () => repository.updateUser(admin, targetObjectId, { expectedVersion: 0, isActive: true }),
        () => repository.putOrganizationAccess(admin, targetObjectId, organizationId, request()),
        () => repository.revokeRole(admin, targetObjectId, organizationId, 'absent', 0),
      ]) await expect(operation()).rejects.toMatchObject({ code: 'forbidden' })
      expect((await query(`SELECT AuthorizationVersion FROM Users WHERE Id='${targetUserId}'`)).recordset[0].AuthorizationVersion).toBe(0)
      expect((await query("SELECT COUNT(*) AS Count FROM ProcessingEvents WHERE Action='access_management_succeeded'")).recordset[0].Count).toBe(0)
    })

  it('manual success audit failure rolls back the entire aggregate', async () => {
    await automaticSetup()
    await pool.request().query(`CREATE TRIGGER fail_manual_audit BEFORE INSERT ON ProcessingEvents
      WHEN NEW.Action='access_management_succeeded' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END`)
    try {
      await expect(repository.putOrganizationAccess(actor(), targetObjectId, organizationId, request())).rejects.toBeDefined()
      expect((await query(`SELECT AuthorizationVersion FROM Users WHERE Id='${targetUserId}'`)).recordset[0].AuthorizationVersion).toBe(0)
      expect((await query(`SELECT COUNT(*) AS Count FROM OrganizationMemberships WHERE UserId='${targetUserId}'`)).recordset[0].Count).toBe(0)
      expect((await query(`SELECT COUNT(*) AS Count FROM RoleAssignments WHERE UserId='${targetUserId}'`)).recordset[0].Count).toBe(0)
      expect((await query("SELECT COUNT(*) AS Count FROM ProcessingEvents WHERE Action='access_management_failed'")).recordset[0].Count).toBe(1)
    } finally { await query('DROP TRIGGER fail_manual_audit') }
  })

  it('audits both successful and conflicting scoped mutations with immutable actor, target and scope', async () => {
    await automaticSetup()
    await repository.putOrganizationAccess(actor(), targetObjectId, organizationId, request())
    await expect(repository.putOrganizationAccess(actor(), targetObjectId, organizationId, {
      ...request(), membership: { status: 'active', departmentIds: [departmentBId], defaultDepartmentId: departmentBId },
      roleAssignments: [],
    })).rejects.toMatchObject({ code: 'version_conflict' })
    const audits = (await query(`SELECT Actor,EntityId,CorrelationId,DetailsJson FROM ProcessingEvents`)).recordset
    expect(audits).toHaveLength(2)
    for (const audit of audits) {
      expect(audit).toMatchObject({ Actor: actorObjectId, EntityId: targetObjectId, CorrelationId: actor().correlationId })
      expect(JSON.parse(audit.DetailsJson)).toMatchObject({ operation: 'put_organization_access', tenantId, targetObjectId, organizationId })
    }
  })

  it('self-disable returns the committed result but subsequent access is denied', async () => {
    await automaticSetup()
    const result = await repository.updateUser(actor(), actorObjectId, { expectedVersion: 0, isActive: false })
    expect(result).toMatchObject({ isActive: false, authorizationVersion: 1 })
    await expect(repository.list(actor(), { limit: 25 })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it('clears optional presentation email idempotently without reactivating a disabled identity', async () => {
    await automaticSetup()
    await repository.updateUser(actor(), targetObjectId, { expectedVersion: 0, isActive: false })
    const change = { expectedVersion: 1, profile: { username: 'target@example.com', fullName: 'Target User', email: null } }
    const updated = await repository.updateUser(actor(), targetObjectId, change)
    expect(updated).toMatchObject({ email: null, isActive: false, authorizationVersion: 2 })
    expect((await repository.updateUser(actor(), targetObjectId, change)).authorizationVersion).toBe(2)
  })

  it('repository independently rejects global grants and Organization Admin global reactivation', async () => {
    await automaticSetup()
    await expect(repository.putOrganizationAccess(actor(), targetObjectId, organizationId, {
      ...request(), roleAssignments: [{ role: 'admin' as any, departmentId: null }],
    })).rejects.toMatchObject({ code: 'invalid_scope' })
    await expect(repository.updateUser(actor({ globalAdmin: false, organizationAdminIds: [organizationId], administrationProof: undefined }),
      targetObjectId, { expectedVersion: 0, isActive: true })).rejects.toMatchObject({ code: 'forbidden' })
  })

  it.each(['unknown', 'pending', 'preexisting'] as const)('automatically converges %s member context with no personal global grant', async state => {
    const converge = await automaticSetup()
    if (state === 'unknown') await query(`DELETE FROM Users WHERE Id = '${targetUserId}'`)
    if (state === 'preexisting') {
      await repository.putOrganizationAccess(actor(), targetObjectId, otherOrganizationId, {
        ...request(),
        membership: { status: 'active', departmentIds: [otherDepartmentId], defaultDepartmentId: otherDepartmentId },
        roleAssignments: [{ role: 'business_panel', departmentId: otherDepartmentId }],
      })
    }
    const input = automaticRequest()
    if (state === 'preexisting') input.expectedAuthorizationVersion = 1
    await converge(input, clock)
    const user = await query(`SELECT Id, AuthorizationVersion FROM Users WHERE EntraObjectId = '${targetObjectId}'`)
    const userId = user.recordset[0].Id
    const snapshot = await query(`SELECT
      (SELECT COUNT(*) FROM OrganizationMemberships WHERE UserId = '${userId}' AND Status = 'active') AS Organizations,
      (SELECT COUNT(*) FROM RoleAssignments WHERE UserId = '${userId}' AND Role = 'admin') AS AdminRows,
      (SELECT COUNT(*) FROM ProcessingEvents WHERE Action = 'auth.admin.context.provisioned') AS Audits`)
    expect(snapshot.recordset[0]).toMatchObject({ Organizations: state === 'preexisting' ? 2 : 1, AdminRows: 0, Audits: 1 })
    const version = user.recordset[0].AuthorizationVersion
    await converge({ ...input, expectedAuthorizationVersion: version }, clock)
    expect((await query(`SELECT AuthorizationVersion FROM Users WHERE Id = '${userId}'`)).recordset[0].AuthorizationVersion).toBe(version)
  })

  it.each(['disabled', 'expired', 'generation', 'user-version', 'actor', 'incomplete', 'wrong-group'] as const)(
    'rejects automatic context with %s and leaves no partial membership or success audit', async invalid => {
      const converge = await automaticSetup()
      const input = automaticRequest()
      if (invalid === 'disabled') await query(`UPDATE Users SET IsActive = 0 WHERE Id = '${targetUserId}'`)
      if (invalid === 'expired') input.evidence.expiresAt = '2026-11-06T07:59:59.000Z'
      if (invalid === 'generation') input.expectedAuthorityVersion = 2
      if (invalid === 'user-version') input.expectedAuthorizationVersion = 2
      if (invalid === 'actor') input.evidence.actorObjectId = actorObjectId
      if (invalid === 'incomplete') input.evidence.complete = false
      if (invalid === 'wrong-group') input.evidence.groupObjectId = actorObjectId
      await expect(converge(input, clock)).rejects.toBeDefined()
      expect((await query(`SELECT COUNT(*) AS Count FROM OrganizationMemberships WHERE UserId = '${targetUserId}'`)).recordset[0].Count).toBe(0)
      expect((await query("SELECT COUNT(*) AS Count FROM ProcessingEvents WHERE Action = 'auth.admin.context.provisioned'")).recordset[0].Count).toBe(0)
    })

  it('preserves active delegated grants for distinct organizations, departments and roles, including organization-wide scopes', async () => {
    await repository.putOrganizationAccess(actor(), targetObjectId, organizationId, {
      ...request(),
      roleAssignments: [
        { role: 'recruiter', departmentId: departmentAId },
        { role: 'recruiter', departmentId: departmentBId },
        { role: 'business_panel', departmentId: null },
        { role: 'organization_admin', departmentId: null },
      ],
    })

    const aggregate = await repository.putOrganizationAccess(actor(), targetObjectId, otherOrganizationId, {
      ...request(1),
      membership: { status: 'active', departmentIds: [otherDepartmentId], defaultDepartmentId: otherDepartmentId },
      roleAssignments: [{ role: 'business_panel', departmentId: null }],
    })
    expect(aggregate.organizations).toHaveLength(2)
    const rows = await query(`SELECT Role, OrganizationId, DepartmentId FROM RoleAssignments WHERE UserId = '${targetUserId}' AND Status = 'active'`)
    expect(rows.recordset).toHaveLength(5)
  })

  it('concurrent automatic first access converges once and retains a valid existing default', async () => {
    const converge = await automaticSetup()
    await repository.putOrganizationAccess(actor(), targetObjectId, organizationId, {
      ...request(), membership: { status: 'active', departmentIds: [departmentAId, departmentBId], defaultDepartmentId: departmentBId },
    })

    const input = { ...automaticRequest(), expectedAuthorizationVersion: 1 }
    await Promise.all(Array.from({ length: 6 }, () => converge(input, clock)))
    const aggregate = await repository.get(actor(), targetObjectId)
    expect(aggregate?.organizations[0].defaultDepartmentId).toBe(departmentBId)
    expect(aggregate?.authorizationVersion).toBe(2)
    expect((await query("SELECT COUNT(*) AS Count FROM ProcessingEvents WHERE Action='auth.admin.context.provisioned'")).recordset[0].Count).toBe(1)
  })

  it('never re-establishes replaced Admin from an old SQL row at the access-management boundary', async () => {
    await automaticSetup()
    await expect(repository.list(actor({ globalAdmin: false, administrationProof: undefined }), { limit: 25 }))
      .rejects.toMatchObject({ code: 'forbidden' })
    await query(`UPDATE RoleAssignments SET Status='revoked',RevokedAt='2026-11-06T08:00:00Z' WHERE UserId='${actorUserId}'`)
    expect((await repository.list(actor(), { limit: 25 })).items.length).toBeGreaterThan(0)
    await expect(repository.list(actor({ administrationProof: { ...actor().administrationProof!, authorityVersion: 2 } }), { limit: 25 }))
      .rejects.toMatchObject({ code: 'forbidden' })
  })

  it('automatic context and version roll back when its atomic audit cannot persist', async () => {
    const converge = await automaticSetup()
    // SQLite trigger DDL contains semicolons, so execute it as one statement.
    await pool.request().query(`CREATE TRIGGER fail_automatic_audit BEFORE INSERT ON ProcessingEvents
      WHEN NEW.Action='auth.admin.context.provisioned' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END`)
    try {
      await expect(converge(automaticRequest(), clock)).rejects.toBeDefined()
      expect((await query(`SELECT AuthorizationVersion FROM Users WHERE Id='${targetUserId}'`)).recordset[0].AuthorizationVersion).toBe(0)
      expect((await query(`SELECT COUNT(*) AS Count FROM OrganizationMemberships WHERE UserId='${targetUserId}'`)).recordset[0].Count).toBe(0)
    } finally { await query('DROP TRIGGER fail_automatic_audit') }
  })

  it('atomically onboards an existing pending profile with an explicit default and success audit', async () => {
    const aggregate = await repository.putOrganizationAccess(actor(), targetObjectId, organizationId, request())

    expect(aggregate.authorizationVersion).toBe(1)
    expect(aggregate.organizations).toContainEqual(expect.objectContaining({
      organizationId,
      departmentIds: [departmentAId, departmentBId],
      defaultDepartmentId: departmentAId,
    }))
    const result = await query(`
      SELECT
        (SELECT COUNT(*) FROM OrganizationMemberships WHERE UserId = '${targetUserId}' AND Status = 'active') AS Organizations,
        (SELECT COUNT(*) FROM DepartmentMemberships WHERE UserId = '${targetUserId}' AND Status = 'active') AS Departments,
        (SELECT COUNT(*) FROM RoleAssignments WHERE UserId = '${targetUserId}' AND Source = 'delegated' AND Status = 'active') AS Roles,
        (SELECT COUNT(*) FROM ProcessingEvents WHERE Action = 'access_management_succeeded') AS Audits
    `)
    expect(result.recordset[0]).toMatchObject({ Organizations: 1, Departments: 2, Roles: 1, Audits: 1 })
  })

  it('rolls back stale mutations and records one failure outcome after rollback', async () => {
    await repository.putOrganizationAccess(actor(), targetObjectId, organizationId, request())

    await expect(repository.putOrganizationAccess(actor(), targetObjectId, organizationId, {
      ...request(0),
      profile: { username: 'changed@example.com', fullName: 'Changed', email: null },
    })).rejects.toMatchObject({ code: 'version_conflict', statusCode: 409 })

    const result = await query(`SELECT Username, AuthorizationVersion FROM Users WHERE Id = '${targetUserId}'`)
    expect(result.recordset[0]).toMatchObject({ Username: 'target@example.com', AuthorizationVersion: 1 })
    const audits = await query(`SELECT Action FROM ProcessingEvents ORDER BY Timestamp`)
    expect(audits.recordset.map((row: any) => row.Action)).toEqual([
      'access_management_succeeded',
      'access_management_failed',
    ])
  })

  it('revalidates actor authority inside the transaction', async () => {
    await query(`UPDATE RoleAssignments SET Status = 'revoked', RevokedAt = datetime('now') WHERE UserObjectId = '${actorObjectId}'`)

    await expect(repository.putOrganizationAccess(actor(), targetObjectId, organizationId, request()))
      .rejects.toMatchObject({ code: 'forbidden', statusCode: 403 })

    const result = await query(`SELECT AuthorizationVersion FROM Users WHERE Id = '${targetUserId}'`)
    expect(result.recordset[0].AuthorizationVersion).toBe(0)
  })

  it('replaces only the requested scope while preserving unrelated and group assignments', async () => {
    await repository.putOrganizationAccess(actor(), targetObjectId, otherOrganizationId, {
      ...request(),
      membership: { status: 'active', departmentIds: [otherDepartmentId], defaultDepartmentId: otherDepartmentId },
      roleAssignments: [{ role: 'business_panel', departmentId: otherDepartmentId }],
    })
    await query(`
      INSERT INTO RoleGroupMappings (Id, TenantId, GroupObjectId, Role, OrganizationId, DepartmentId, Enabled, UpdatedBy)
      VALUES ('70000000-0000-4000-8000-000000000001', '${tenantId}', '70000000-0000-4000-8000-000000000002', 'business_panel', '${organizationId}', '${departmentBId}', 1, 'seed');
      INSERT INTO RoleAssignments (Id, UserId, TenantId, UserObjectId, Role, OrganizationId, DepartmentId, RoleGroupMappingId, Source, Status, UpdatedBy)
      VALUES ('70000000-0000-4000-8000-000000000003', '${targetUserId}', '${tenantId}', '${targetObjectId}', 'business_panel', '${organizationId}', '${departmentBId}', '70000000-0000-4000-8000-000000000001', 'group', 'active', 'seed');
    `)

    const aggregate = await repository.putOrganizationAccess(actor(), targetObjectId, organizationId, request(1))

    expect(aggregate.authorizationVersion).toBe(2)
    expect(aggregate.organizations.map(item => item.organizationId)).toEqual([organizationId, otherOrganizationId])
    const preserved = await query(`SELECT COUNT(*) AS Count FROM RoleAssignments WHERE UserId = '${targetUserId}' AND Source = 'group' AND Status = 'active'`)
    expect(preserved.recordset[0].Count).toBe(1)
  })

  it('revokes only the requested delegated assignment', async () => {
    const aggregate = await repository.putOrganizationAccess(actor(), targetObjectId, organizationId, request())
    const assignmentId = aggregate.organizations[0].roleAssignments.find(item => item.source === 'delegated')!.id

    const updated = await repository.revokeRole(actor(), targetObjectId, organizationId, assignmentId, 1)

    expect(updated.authorizationVersion).toBe(2)
    expect(updated.organizations[0].roleAssignments).toEqual([])
  })

  it('converges six equivalent concurrent onboarding requests at one version', async () => {
    const results = await Promise.allSettled(Array.from({ length: 6 }, () =>
      repository.putOrganizationAccess(actor(), targetObjectId, organizationId, request())))

    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(6)
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(0)
    const state = await query(`
      SELECT
        (SELECT AuthorizationVersion FROM Users WHERE Id = '${targetUserId}') AS Version,
        (SELECT COUNT(*) FROM OrganizationMemberships WHERE UserId = '${targetUserId}' AND Status = 'active') AS Organizations,
        (SELECT COUNT(*) FROM DepartmentMemberships WHERE UserId = '${targetUserId}' AND Status = 'active') AS Departments,
        (SELECT COUNT(*) FROM RoleAssignments WHERE UserId = '${targetUserId}' AND Source = 'delegated' AND Status = 'active') AS Roles
    `)
    expect(state.recordset[0]).toMatchObject({ Version: 1, Organizations: 1, Departments: 2, Roles: 1 })
  })

  it('uses the ordered user ID as the cursor without repeating a profile', async () => {
    const firstPage = await repository.list(actor(), { limit: 1 })
    const secondPage = await repository.list(actor(), { limit: 1, cursor: firstPage.nextCursor! })

    expect(firstPage.nextCursor).not.toBeNull()
    expect(secondPage.items[0].objectId).not.toBe(firstPage.items[0].objectId)
  })

  it('treats SQL LIKE wildcard characters in search text as literals', async () => {
    const decoyObjectId = '20000000-0000-4000-8000-000000000020'
    const decoyUserId = '20000000-0000-4000-8000-000000000021'
    await query(`
      UPDATE Users
      SET Username = 'literal_user@example.com', Email = 'literal_user@example.com'
      WHERE Id = '${targetUserId}';
      INSERT INTO Users (Id, Username, Role, FullName, Email, CreatedAt, AuthenticationProvider, EntraTenantId, EntraObjectId, IsActive, AuthorizationVersion)
      VALUES ('${decoyUserId}', 'literalXuser@example.com', 'recruiter', 'Decoy User', 'literalXuser@example.com', datetime('now'), 'entra', '${tenantId}', '${decoyObjectId}', 1, 0);
    `)

    const page = await repository.list(actor(), { search: 'literal_user@example.com', limit: 50 })

    expect(page.items.map(item => item.objectId)).toEqual([targetObjectId])
  })

  it('scopes an unfiltered Organization Admin list to assigned organizations and pending profiles', async () => {
    const outsideObjectId = '20000000-0000-4000-8000-000000000010'
    const outsideUserId = '20000000-0000-4000-8000-000000000011'
    await repository.putOrganizationAccess(actor(), targetObjectId, organizationId, request())
    await repository.putOrganizationAccess(actor(), targetObjectId, otherOrganizationId, {
      ...request(1),
      membership: { status: 'active', departmentIds: [otherDepartmentId], defaultDepartmentId: otherDepartmentId },
      roleAssignments: [{ role: 'business_panel', departmentId: otherDepartmentId }],
    })
    await query(`
      INSERT INTO Users (Id, Username, Role, FullName, Email, CreatedAt, AuthenticationProvider, EntraTenantId, EntraObjectId, IsActive, AuthorizationVersion)
      VALUES ('${outsideUserId}', 'outside@example.com', 'recruiter', 'Outside User', 'outside@example.com', datetime('now'), 'entra', '${tenantId}', '${outsideObjectId}', 1, 0);
      INSERT INTO DepartmentMemberships (Id, UserId, OrganizationId, DepartmentId, Status, EffectiveAt, UpdatedBy)
      VALUES ('80000000-0000-4000-8000-000000000001', '${actorUserId}', '${organizationId}', '${departmentAId}', 'active', datetime('now'), 'seed'),
             ('80000000-0000-4000-8000-000000000002', '${outsideUserId}', '${otherOrganizationId}', '${otherDepartmentId}', 'active', datetime('now'), 'seed');
      INSERT INTO OrganizationMemberships (Id, UserId, OrganizationId, DefaultDepartmentMembershipId, Status, EffectiveAt, UpdatedBy)
      VALUES ('80000000-0000-4000-8000-000000000003', '${actorUserId}', '${organizationId}', '80000000-0000-4000-8000-000000000001', 'active', datetime('now'), 'seed'),
             ('80000000-0000-4000-8000-000000000004', '${outsideUserId}', '${otherOrganizationId}', '80000000-0000-4000-8000-000000000002', 'active', datetime('now'), 'seed');
      UPDATE RoleAssignments SET Status = 'revoked', RevokedAt = datetime('now') WHERE UserObjectId = '${actorObjectId}';
      INSERT INTO RoleAssignments (Id, UserId, TenantId, UserObjectId, Role, OrganizationId, Source, Status, UpdatedBy)
      VALUES ('80000000-0000-4000-8000-000000000005', '${actorUserId}', '${tenantId}', '${actorObjectId}', 'organization_admin', '${organizationId}', 'delegated', 'active', 'seed');
    `)

    const page = await repository.list(actor({ globalAdmin: false, organizationAdminIds: [organizationId] }), { limit: 50 })
    const detail = await repository.get(
      actor({ globalAdmin: false, organizationAdminIds: [organizationId] }),
      targetObjectId,
    )

    expect(page.items.map(item => item.objectId)).toContain(targetObjectId)
    expect(page.items.map(item => item.objectId)).not.toContain(outsideObjectId)
    expect(page.items.find(item => item.objectId === targetObjectId)?.organizations.map(item => item.organizationId))
      .toEqual([organizationId])
    expect(detail?.organizations.map(item => item.organizationId)).toEqual([organizationId])
  })
})