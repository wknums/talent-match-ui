import { describe, expect, it } from 'vitest'
import { createAuthorizationResolver } from '../../server/services/authorization.js'

const tenant = '11111111-1111-4111-8111-111111111111'
const actor = '22222222-2222-4222-8222-222222222222'
const group = '33333333-3333-4333-8333-333333333333'
const now = () => new Date('2026-11-06T08:00:00Z')
const configuration = { id: 'config', environmentKey: 'test', tenantId: tenant, sqlTargetKey: 'sql',
  mode: 'group', groupObjectId: group, legacyIndividualObjectId: null, systemRoleGroupMappingId: 'mapping',
  initialOrganizationId: 'org', initialDepartmentId: 'dept', authorityVersion: 2 }
const claims = { tenantId: tenant, objectId: actor, username: 'synthetic', fullName: 'Synthetic',
  authorizedClientId: actor, roles: ['admin'], scopes: ['access_as_user'], groups: [], groupsOverage: true,
  issuedAt: new Date('2026-11-06T07:59:00Z'), expiresAt: new Date('2026-11-06T09:00:00Z') }

function fixture(state = 'unknown') {
  let user: any = state === 'unknown' ? undefined : { userId: actor, username: 'synthetic', fullName: 'Synthetic',
    createdAt: now().toISOString(), entraTenantId: tenant, entraObjectId: actor,
    isActive: state !== 'disabled', authorizationVersion: 0, role: 'admin' }
  let memberships: any[] = state === 'preexisting' ? [{
    organizationId: 'other-org', organizationName: 'Other', defaultDepartmentId: 'other-dept',
    departments: [{ departmentId: 'other-dept', departmentName: 'Other' }],
  }] : []
  let contextWrites = 0
  let committed: any = { ...configuration }
  const evidence: any = { tenantId: tenant, groupObjectId: group, authorityVersion: 2, actorObjectId: actor,
    collectionStartedAt: '2026-11-06T07:59:30Z', collectedAt: '2026-11-06T07:59:31Z', expiresAt: '2026-11-06T08:04:00Z',
    complete: true, compositionValidated: true, accountEnabled: true, userType: 'Member',
    directMemberObjectIds: [actor], eligibleUserObjectIds: [actor] }
  const assignments: any[] = [{ assignmentId: 'old', userId: actor, tenantId: tenant, userObjectId: actor,
    role: 'admin', source: 'bootstrap', status: 'active' }]
  if (state === 'preexisting') assignments.push({ assignmentId: 'scoped', userId: actor, tenantId: tenant, userObjectId: actor,
    role: 'recruiter', source: 'delegated', status: 'active', organizationId: 'other-org', departmentId: 'other-dept' })
  const repositories: any = {
    users: { getByEntraIdentity: async () => user,
      upsertEntraProfile: async (profile: any) => (user = { ...profile, ...user, isActive: user?.isActive ?? true }),
      update: async () => {} },
    organizations: { getAuthorizationMemberships: async () => memberships },
    roleAssignments: { getActiveForIdentity: async () => assignments, getGroupMappingsByIds: async () => [] },
    administration: { getCommitted: async () => committed },
    accessManagement: { convergeSystemAdministratorContext: async () => {
      contextWrites++
      user ??= { userId: actor, username: 'synthetic', fullName: 'Synthetic', createdAt: now().toISOString(), isActive: true }
      user.authorizationVersion = 1
      memberships = [...memberships, { organizationId: 'org', organizationName: 'Initial', defaultDepartmentId: 'dept',
        departments: [{ departmentId: 'dept', departmentName: 'Initial' }] }]
    } },
  }
  const resolver = createAuthorizationResolver(repositories, { now, bootstrapObjectId: actor,
    administrationTarget: configuration, requireCommittedConfiguration: true,
    directory: { getGroupEvidence: async () => evidence } } as any)
  return { resolver, evidence, assignments, writes: () => contextWrites,
    changeConfiguration: (value: any) => { committed = value } }
}

describe('sole committed group authority', () => {
  it.each(['bootstrap', 'group', 'delegated', 'system_group', 'legacy_individual'])(
    'historical %s Admin never survives committed group mode or candidate isolation', async source => {
      const f = fixture('preexisting')
      f.assignments[0].source = source
      f.evidence.directMemberObjectIds = []
      f.evidence.eligibleUserObjectIds = []
      const result = await f.resolver.resolve(claims as any)
      expect(result.globalRole).toBeNull()
      expect(result.authorizations).toEqual([expect.objectContaining({ role: 'recruiter', departmentId: 'other-dept' })])
      expect(result.authorityVersion).toBe(2)
    })
  it.each(['unknown', 'pending', 'preexisting'])('converges %s without a personal Admin prerequisite', async state => {
    const f = fixture(state)
    const result = await f.resolver.resolve(claims as any)
    expect(result).toMatchObject({ globalRole: 'admin', administrationMode: 'group', authorityVersion: 2,
      adminEntitlement: { source: 'system_group', validUntil: f.evidence.expiresAt } })
    expect(result.authorizations).toContainEqual(expect.objectContaining({ role: 'admin', assignmentSource: 'system_group',
      organizationId: null, departmentId: null }))
    expect(result.authorizations.some(row => row.assignmentSource === 'bootstrap')).toBe(false)
    expect(f.writes()).toBe(1)
  })

  it.each(['disabled', 'expired', 'incomplete', 'removed', 'directory-disabled', 'missing-config'])('fails closed for %s, ignoring old role/assignment/User.Role', async invalid => {
    const f = fixture(invalid === 'disabled' ? 'disabled' : 'pending')
    if (invalid === 'expired') f.evidence.expiresAt = '2026-11-06T07:59:00Z'
    if (invalid === 'incomplete') f.evidence.complete = false
    if (invalid === 'removed') { f.evidence.eligibleUserObjectIds = []; f.evidence.directMemberObjectIds = [] }
    if (invalid === 'directory-disabled') f.evidence.accountEnabled = false
    if (invalid === 'missing-config') f.changeConfiguration(undefined)
    await expect(f.resolver.resolve(claims as any)).rejects.toHaveProperty('code')
    expect(f.writes()).toBe(0)
  })

  it('preserves independently valid scoped authority after group removal without an Admin shortcut', async () => {
    const f = fixture('preexisting')
    f.evidence.eligibleUserObjectIds = []
    f.evidence.directMemberObjectIds = []
    const context = await f.resolver.resolve(claims as any)
    expect(context.globalRole).toBeNull()
    expect(context.authorizations).toEqual([expect.objectContaining({ role: 'recruiter', organizationId: 'other-org' })])
    expect(f.writes()).toBe(0)
  })
})
