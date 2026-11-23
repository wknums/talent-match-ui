import express from 'express'
import type { AddressInfo } from 'node:net'
import { createAuthMiddleware } from '../../server/middleware/auth.js'
import { createAuthorizationResolver } from '../../server/services/authorization.js'
import { DirectoryAdministrationProvider } from '../../server/services/directory-administration.js'
import type { AuthorizationRepositories } from '../../server/services/authorization.js'
import type { NormalizedEntraClaims } from '../../server/services/entra-token.js'

export const tenant = '11111111-1111-4111-8111-111111111111'
export const actor = '22222222-2222-4222-8222-222222222222'
export const group = '33333333-3333-4333-8333-333333333333'
const peer = '44444444-4444-4444-8444-444444444444'
export const organization = '55555555-5555-4555-8555-555555555555'
export const department = '66666666-6666-4666-8666-666666666666'

/** Synthetic external planes; real provider, resolver and protected-request pipeline. */
export async function administrationHost(scoped = false) {
  let time = Date.parse('2026-11-06T08:00:00Z')
  const state = { member: true, directoryEnabled: true, localEnabled: true, status: 200, version: 2,
    delayPerPage: 0, reads: 0, tokenRefresh: false }
  const now = () => new Date(time)
  const events: any[] = []
  const configuration: any = { id: 'configuration', environmentKey: 'synthetic', tenantId: tenant,
    sqlTargetKey: 'synthetic-sql', mode: 'group', groupObjectId: group, systemRoleGroupMappingId: 'mapping',
    initialOrganizationId: organization, initialDepartmentId: department, authorityVersion: 2 }
  const user: any = { userId: actor, username: 'Synthetic', fullName: 'Synthetic', role: 'admin',
    entraTenantId: tenant, entraObjectId: actor, authorizationVersion: 0, createdAt: now().toISOString() }
  const http: typeof fetch = async input => {
    state.reads++
    const url = new URL(String(input))
    const roster = [peer, ...(state.member ? [actor] : [])].map(id => ({ id, '@odata.type': '#microsoft.graph.user' }))
    let body: any
    if (url.pathname.endsWith(`/groups/${group}`)) body = { id: group, securityEnabled: true, groupTypes: [] }
    else if (url.pathname.endsWith('/members') || url.pathname.endsWith('/transitiveMembers')) {
      time += state.delayPerPage
      body = url.searchParams.has('page')
        ? { value: roster.slice(1) }
        : { value: roster.slice(0, 1), '@odata.nextLink': `${url.origin}${url.pathname}?page=2` }
    } else if (url.pathname.includes('/users/')) {
      const id = url.pathname.split('/').at(-1)
      body = { id, accountEnabled: id === actor ? state.directoryEnabled : true, userType: 'Member' }
    } else throw new Error('Unexpected product directory endpoint')
    return new Response(JSON.stringify(body), { status: state.status })
  }
  const provider = () => new DirectoryAdministrationProvider({ tenantId: tenant,
    credential: { getToken: async () => ({ token: 'synthetic-not-reusable' }) }, fetch: http, now })
  let directory = provider()
  const repositories: AuthorizationRepositories = {
    users: { getByEntraIdentity: async () => ({ ...user, isActive: state.localEnabled }),
      upsertEntraProfile: async () => ({ ...user, isActive: state.localEnabled }), update: async () => {} },
    organizations: { getAuthorizationMemberships: async () => [{
      organizationId: organization, organizationName: 'Synthetic', defaultDepartmentId: department,
      departments: [{ departmentId: department, departmentName: 'Synthetic' }],
    }] },
    roleAssignments: { getActiveForIdentity: async () => [
      { assignmentId: 'historical', userId: actor, tenantId: tenant, userObjectId: actor, role: 'admin',
        source: 'bootstrap', status: 'active' } as any,
      ...(scoped ? [{ assignmentId: 'scoped', userId: actor, tenantId: tenant, userObjectId: actor,
        role: 'recruiter', source: 'delegated', status: 'active', organizationId: organization, departmentId: department } as any] : []),
    ], getGroupMappingsByIds: async () => [] },
    administration: { getCommitted: async () => ({ ...configuration, authorityVersion: state.version }) } as any,
    accessManagement: { convergeSystemAdministratorContext: async () => ({} as any) },
  }
  const resolver = createAuthorizationResolver(repositories, { now, administrationTarget: configuration,
    requireCommittedConfiguration: true, directory: {
      getGroupEvidence: request => directory.getGroupEvidence(request),
      getIndividualEvidence: request => directory.getIndividualEvidence(request),
      getUserEvidence: request => directory.getUserEvidence(request),
    } })
  const start = time
  const claims = (): NormalizedEntraClaims => ({ tenantId: tenant, objectId: actor, username: 'Synthetic',
    fullName: 'Synthetic', authorizedClientId: peer, scopes: ['access_as_user'], roles: ['admin'],
    groups: [], groupsOverage: true, issuedAt: new Date(state.tokenRefresh ? time : start),
    expiresAt: new Date(start + 3_600_000) })
  const app = express()
  app.use(createAuthMiddleware({ mode: 'entra', tokenValidator: { validate: async () => claims() },
    authorizationResolver: resolver, audit: { appendAuthorizationEvent: async (...event) => { events.push(event) } } }))
  app.get('/api/context', (req: any, res) => res.json(req.authorizationContext))
  app.get('/api/admin', (req: any, res) => res.status(req.authorizationContext.globalRole === 'admin' ? 200 : 403).json({}))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  const request = (path = '/api/admin') => fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,
    { headers: { Authorization: 'Bearer synthetic-not-reusable' } })
  return { state, request, now, events, advance: (ms: number) => { time += ms },
    restart: () => { directory = provider() },
    close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}
