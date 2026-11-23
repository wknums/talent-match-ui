import { expect, it } from 'vitest'
import { administrationHost, actor, group } from './entra-administration-test-host.js'
import { auditService } from '../../server/services/audit.js'
import { DirectoryAdministrationProvider } from '../../server/services/directory-administration.js'

it('computed product Admin discloses neither directory roster nor external-plane credentials or grants', async () => {
  const host = await administrationHost()
  try {
    const response = await host.request('/api/context')
    const body = await response.json()
    expect(body.globalRole).toBe('admin')
    expect(body.authorizations.filter((row: any) => row.role === 'admin')).toEqual([
      { role: 'admin', roleLabel: 'Admin', assignmentSource: 'system_group', organizationId: null, departmentId: null },
    ])
    for (const forbidden of ['directMemberObjectIds', 'eligibleUserObjectIds', 'roster', 'secret',
      'accessToken', 'sqlOwner', 'azureRoles', 'Files.Read.All', 'Sites.Read.All']) {
      expect(JSON.stringify(body)).not.toContain(forbidden)
    }
    host.state.member = false
    host.advance(270_000)
    expect((await host.request()).status).toBe(403)
    const denial = host.events.at(-1)
    expect(denial[0]).toBe(actor)
    expect(denial[3]).toMatchObject({ principalObjectId: group, targetKey: 'synthetic-sql', authorityVersion: 2,
      subjectObjectId: actor, result: 'denied' })
    expect(denial[4]).toEqual(expect.any(String))
  } finally { await host.close() }
})

it('SQL ownership and stale Admin labels cannot replace product directory evidence or source/operator credentials', async () => {
  const requests: string[] = []
  const provider = new DirectoryAdministrationProvider({
    tenantId: '11111111-1111-4111-8111-111111111111',
    credential: { getToken: async scope => {
      expect(scope).toBe('https://graph.microsoft.com/.default')
      return { token: 'synthetic-not-reusable' }
    } },
    fetch: async (url, options) => {
      requests.push(String(url))
      expect(options?.method ?? 'GET').toBe('GET')
      return new Response('{}', { status: 403 })
    },
  })
  await expect(provider.getGroupEvidence({ tenantId: '11111111-1111-4111-8111-111111111111',
    groupObjectId: group, actorObjectId: actor, authorityVersion: 2 })).rejects.toHaveProperty('code', 'group_evidence_unavailable')
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatch(/^https:\/\/graph.microsoft.com\/v1.0\/groups\//)
  await expect(auditService.appendEvent(actor, 'synthetic', 'Authorization', actor, {
    nested: { directMemberObjectIds: [actor] },
  })).rejects.toThrow('directMemberObjectIds')
})
