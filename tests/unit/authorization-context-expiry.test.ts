import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals() })

it('expires visibility at the server deadline without sliding on use', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-06T08:00:00Z'))
  const auth = await import('../../src/lib/auth')
  expect(auth).toHaveProperty('watchAuthorizationDeadline')
  const expired = vi.fn()
  const cancel = (auth as any).watchAuthorizationDeadline('2026-11-06T08:01:00Z', expired)
  vi.advanceTimersByTime(59_999)
  expect(expired).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(expired).toHaveBeenCalledOnce()
  cancel()
})

it('invalid deadlines fail closed and cancelled watchers cannot clear a newer context', async () => {
  vi.useFakeTimers()
  const auth = await import('../../src/lib/auth')
  expect(auth).toHaveProperty('watchAuthorizationDeadline')
  const expired = vi.fn()
  const cancel = (auth as any).watchAuthorizationDeadline(new Date(Date.now() + 1000).toISOString(), expired)
  cancel()
  vi.advanceTimersByTime(1000)
  expect(expired).not.toHaveBeenCalled()
  ;(auth as any).watchAuthorizationDeadline('not-a-date', expired)
  vi.advanceTimersByTime(0)
  expect(expired).toHaveBeenCalledOnce()
})

it('invalidates context on product denial without replaying a mutation or reacting to foreign endpoints', async () => {
  const api = await import('../../src/lib/api-real')
  expect(api).toHaveProperty('subscribeAuthorizationInvalidation')
  const invalidate = vi.fn()
  const unsubscribe = (api as any).subscribeAuthorizationInvalidation(invalidate)
  api.configureAuthenticatedTransport({ authMode: 'entra', acquireAccessToken: async () => 'synthetic' })
  const http = vi.fn(async () => new Response('{}', { status: 403 }))
  vi.stubGlobal('fetch', http)
  await api.fetchWithAuthentication('/api/jobs', { method: 'POST' })
  expect(invalidate).toHaveBeenCalledOnce()
  expect(http).toHaveBeenCalledOnce()
  await api.fetchWithAuthentication('/api/auth/me')
  await api.fetchWithAuthentication('https://foreign.invalid/api/jobs')
  expect(invalidate).toHaveBeenCalledOnce()
  unsubscribe()
  api.resetAuthenticatedTransport()
})

it('never recovers global Admin from a historical authorization when globalRole is null', async () => {
  const { authorizationContextToUser } = await import('../../src/lib/auth')
  const user = authorizationContextToUser({ userId: 'synthetic', username: 'Synthetic', fullName: 'Synthetic',
    tenantId: 'tenant', objectId: 'object', globalRole: null, administrationMode: 'group', authorityVersion: 2,
    authorizationVersion: 0, adminEntitlement: null, memberships: [], authorizations: [{
      role: 'admin', roleLabel: 'Admin', assignmentSource: 'bootstrap', organizationId: null, departmentId: null,
    }], tokenIssuedAt: new Date().toISOString(), refreshRequiredAt: new Date(Date.now() + 1000).toISOString() })
  expect(user.role).not.toBe('admin')
})
