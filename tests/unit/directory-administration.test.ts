import { describe, expect, it, vi } from 'vitest'
import type { DirectoryAdministrationEvidence } from '../../src/types/index.js'

const tenantId = '11111111-1111-4111-8111-111111111111'
const groupObjectId = '22222222-2222-4222-8222-222222222222'
const actorObjectId = '33333333-3333-4333-8333-333333333333'
const secondObjectId = '44444444-4444-4444-8444-444444444444'
const resourceId = '55555555-5555-4555-8555-555555555555'
const adminRoleId = '66666666-6666-4666-8666-666666666666'
const request = { tenantId, groupObjectId, actorObjectId, authorityVersion: 1 }
const user = (id = actorObjectId) => ({ id, '@odata.type': '#microsoft.graph.user' })

async function provider(overrides: Record<string, unknown> = {}) {
  const module = await import('../../server/services/directory-administration.js').catch(() => ({}))
  expect(module).toHaveProperty('DirectoryAdministrationProvider')
  let time = new Date('2026-11-06T08:00:00Z')
  const calls: string[] = []
  const fetchMock = vi.fn(async (url: string) => {
    calls.push(url)
    const path = new URL(url).pathname
    let data: unknown
    if (path.endsWith(`/groups/${groupObjectId}`)) data = { id: groupObjectId, securityEnabled: true, groupTypes: [] }
    else if (path.endsWith('/members')) data = { value: [user()] }
    else if (path.endsWith('/transitiveMembers')) data = { value: [user()] }
    else if (path.includes('/users/')) data = { id: path.split('/').at(-1), accountEnabled: true, userType: 'Member', displayName: 'Synthetic' }
    else if (path.endsWith('/appRoleAssignedTo')) data = { value: [{
      id: 'assignment', principalId: actorObjectId, principalType: 'User', resourceId, appRoleId: adminRoleId,
    }] }
    else if (path.includes('/servicePrincipals/')) data = { id: resourceId, accountEnabled: true,
      appRoles: [{ id: adminRoleId, value: 'admin', isEnabled: true, allowedMemberTypes: ['User'] }] }
    else throw new Error('unexpected fixed endpoint')
    if (typeof overrides.response === 'function') data = overrides.response(url, data)
    if (typeof overrides.advance === 'number') time = new Date(time.getTime() + overrides.advance)
    return new Response(JSON.stringify(data), { status: typeof overrides.status === 'number' ? overrides.status : 200 })
  })
  const instance = new (module as any).DirectoryAdministrationProvider({
    tenantId, apiServicePrincipalObjectId: resourceId, adminAppRoleId: adminRoleId,
    credential: { getToken: async () => ({ token: 'synthetic-not-reusable' }) },
    fetch: fetchMock, now: () => time,
  })
  return { instance, calls, advance: (ms: number) => { time = new Date(time.getTime() + ms) } }
}

describe('current directory administration evidence', () => {
  it('reads fixed metadata, uncast membership, transitive veto and explicit user properties, never token URLs', async () => {
    const { instance, calls } = await provider()
    const evidence: DirectoryAdministrationEvidence = await instance.getGroupEvidence(request)
    expect(evidence).toMatchObject({ complete: true, compositionValidated: true, accountEnabled: true, userType: 'Member' })
    expect(evidence.eligibleUserObjectIds).toEqual([actorObjectId])
    expect(calls.every(url => url.startsWith('https://graph.microsoft.com/v1.0/'))).toBe(true)
    expect(calls.some(url => url.includes('/transitiveMembers'))).toBe(true)
    expect(calls.filter(url => url.includes('/users/')).every(url => decodeURIComponent(url).includes('$select=id,accountEnabled,userType,userPrincipalName,displayName,mail'))).toBe(true)
    expect(Date.parse(evidence.expiresAt) - Date.parse(evidence.collectionStartedAt)).toBeLessThanOrEqual(300_000)
  })

  it.each(['#microsoft.graph.group', '#microsoft.graph.device', '#microsoft.graph.servicePrincipal', null])(
    'rejects mixed prohibited direct member type %s, even when an eligible user is present', async type => {
      const { instance } = await provider({ response: (url: string, data: any) => url.includes('/members?')
        ? { value: [user(), { id: secondObjectId, '@odata.type': type }] } : data })
      await expect(instance.getGroupEvidence(request)).rejects.toMatchObject({ code: 'admin_group_invalid' })
    })

  it('uses transitive enumeration only to veto the v1.0 service-principal omission', async () => {
    const { instance } = await provider({ response: (url: string, data: any) => url.includes('/transitiveMembers?')
      ? { value: [user(), { id: secondObjectId, '@odata.type': '#microsoft.graph.servicePrincipal' }] } : data })
    await expect(instance.getGroupEvidence(request)).rejects.toMatchObject({ code: 'admin_group_invalid' })
  })

  it.each([
    { accountEnabled: null, userType: 'Member', code: 'group_evidence_unavailable' },
    { accountEnabled: true, userType: null, code: 'group_evidence_unavailable' },
    { accountEnabled: true, userType: 'Guest', code: 'admin_group_invalid' },
    { accountEnabled: false, userType: 'Member', code: 'admin_group_invalid' },
  ])('rejects null/guest/disabled-only eligibility $code', async fields => {
    const { instance } = await provider({ response: (url: string, data: any) => url.includes('/users/') ? { ...data, ...fields } : data })
    await expect(instance.getGroupEvidence(request)).rejects.toMatchObject({ code: fields.code })
  })

  it('rejects foreign continuation hosts rather than forwarding runtime credentials', async () => {
    const { instance, calls } = await provider({ response: (url: string, data: any) => url.includes('/members?')
      ? { ...data, '@odata.nextLink': 'https://untrusted.invalid/collect' } : data })
    await expect(instance.getGroupEvidence(request)).rejects.toMatchObject({ code: 'group_evidence_unavailable' })
    expect(calls.some(url => url.includes('untrusted'))).toBe(false)
  })

  it.each([403, 429, 503])('fails closed on HTTP %s without cached stale-on-error', async status => {
    const { instance } = await provider({ status })
    await expect(instance.getGroupEvidence(request)).rejects.toMatchObject({ code: 'group_evidence_unavailable' })
  })

  it('expires from first collection, not last page or a subsequent use/token refresh', async () => {
    const { instance, advance, calls } = await provider({ advance: 10_000 })
    const first = await instance.getGroupEvidence(request)
    const count = calls.length
    advance(30_000)
    const reused = await instance.getGroupEvidence(request)
    expect(reused.expiresAt).toBe(first.expiresAt)
    expect(calls.length).toBe(count)
    advance(300_000)
    await instance.getGroupEvidence(request)
    expect(calls.length).toBeGreaterThan(count)
  })

  it('rejects a collection already expired during paging', async () => {
    const { instance } = await provider({ advance: 100_000 })
    await expect(instance.getGroupEvidence(request)).rejects.toMatchObject({ code: 'group_evidence_unavailable' })
  })

  it('keys cached evidence by generation and actor, never by token alone', async () => {
    const { instance, calls } = await provider()
    await instance.getGroupEvidence(request)
    const count = calls.length
    await instance.getGroupEvidence({ ...request, authorityVersion: 2 })
    expect(calls.length).toBeGreaterThan(count)
    const ordinary = await instance.getGroupEvidence({ ...request, actorObjectId: secondObjectId })
    expect(ordinary.accountEnabled).toBe(true)
    expect(ordinary.eligibleUserObjectIds).not.toContain(secondObjectId)
  })

  it('reads every membership page, including a late prohibited member', async () => {
    const { instance, calls } = await provider({ response: (url: string, data: any) =>
      url.includes('/members?') ? url.includes('$skiptoken=late')
        ? { value: [{ id: secondObjectId, '@odata.type': '#microsoft.graph.device' }] }
        : { ...data, '@odata.nextLink': `https://graph.microsoft.com/v1.0/groups/${groupObjectId}/members?$skiptoken=late` }
        : data })
    await expect(instance.getGroupEvidence(request)).rejects.toMatchObject({ code: 'admin_group_invalid' })
    expect(calls.some(url => url.includes('$skiptoken=late'))).toBe(true)
  })

  it('does not grant from a racing transitive superset or hidden membership', async () => {
    const racing = await provider({ response: (url: string, data: any) =>
      url.includes('/transitiveMembers?') ? { value: [user(), user(secondObjectId)] } : data })
    await expect(racing.instance.getGroupEvidence(request)).rejects.toMatchObject({ code: 'group_evidence_unavailable' })
    const hidden = await provider({ response: (url: string, data: any) =>
      new URL(url).pathname.endsWith(groupObjectId) ? { ...data, visibility: 'HiddenMembership' } : data })
    await expect(hidden.instance.getGroupEvidence(request)).rejects.toMatchObject({ code: 'group_evidence_unavailable' })
  })

  it('establishes exact enabled direct individual Admin binding from resource assignments', async () => {
    const { instance, calls } = await provider()
    const proof = await instance.getIndividualEvidence({ tenantId, objectId: actorObjectId, authorityVersion: 2 })
    expect(proof).toMatchObject({ directAdminRoleBinding: true, accountEnabled: true, userType: 'Member',
      resourceObjectId: resourceId, adminAppRoleId: adminRoleId })
    expect(calls.some(url => url.includes(`/servicePrincipals/${resourceId}/appRoleAssignedTo?`))).toBe(true)
    expect(calls.every(url => !url.includes('/appRoleAssignments'))).toBe(true)
  })

  it.each([
    { principalType: 'Group' }, { principalId: secondObjectId },
    { resourceId: secondObjectId }, { appRoleId: secondObjectId },
  ])('rejects mismatched or group-derived assignment %j', async fields => {
    const { instance } = await provider({ response: (url: string, data: any) =>
      url.includes('/appRoleAssignedTo?') ? { value: data.value.map((row: any) => ({ ...row, ...fields })) } : data })
    await expect(instance.getIndividualEvidence({ tenantId, objectId: actorObjectId, authorityVersion: 1 }))
      .rejects.toMatchObject({ code: 'assignment_missing' })
  })

  it('reads the entire assignment collection even after a positive first-page match', async () => {
    const { instance, calls } = await provider({ response: (url: string, data: any) =>
      url.includes('/appRoleAssignedTo?') ? url.includes('$skiptoken=late')
        ? { value: [] }
        : { ...data, '@odata.nextLink': `https://graph.microsoft.com/v1.0/servicePrincipals/${resourceId}/appRoleAssignedTo?$skiptoken=late` }
        : data })
    await instance.getIndividualEvidence({ tenantId, objectId: actorObjectId, authorityVersion: 1 })
    expect(calls.some(url => url.includes('$skiptoken=late'))).toBe(true)
  })

  it('rejects disabled Admin role and missing resource metadata', async () => {
    const { instance } = await provider({ response: (url: string, data: any) =>
      new URL(url).pathname.endsWith(resourceId) ? { ...data, appRoles: [{ ...data.appRoles[0], isEnabled: false }] } : data })
    await expect(instance.getIndividualEvidence({ tenantId, objectId: actorObjectId, authorityVersion: 1 }))
      .rejects.toMatchObject({ code: 'admin_configuration_invalid' })
  })

  it('rejects wrong-tenant requests before credential or HTTP use', async () => {
    const { instance, calls } = await provider()
    await expect(instance.getGroupEvidence({ ...request, tenantId: secondObjectId }))
      .rejects.toMatchObject({ code: 'admin_configuration_invalid' })
    expect(calls).toEqual([])
  })
})
