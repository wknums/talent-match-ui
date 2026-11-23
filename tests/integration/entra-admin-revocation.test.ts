import { expect, it } from 'vitest'
import { administrationHost, department, organization } from './entra-administration-test-host.js'

it.each(['removal', 'directory-disabled', 'unavailable', 'throttled'] as const)(
  'active session %s denies within the fixed evidence deadline, including refreshed tokens', async change => {
    const host = await administrationHost()
    try {
      expect((await host.request()).status).toBe(200)
      const before = await (await host.request('/api/context')).json()
      const effectiveAt = host.now().getTime()
      if (change === 'removal') host.state.member = false
      if (change === 'directory-disabled') host.state.directoryEnabled = false
      if (change === 'unavailable') host.state.status = 503
      if (change === 'throttled') host.state.status = 429
      host.state.tokenRefresh = true
      host.advance(269_999)
      const cached = await (await host.request('/api/context')).json()
      expect(cached.refreshRequiredAt).toBe(before.refreshRequiredAt)
      host.advance(1)
      expect((await host.request()).status).toBe(403)
      expect(host.now().getTime() - effectiveAt).toBeLessThanOrEqual(300_000)
      expect(host.now().getTime() - effectiveAt).toBeLessThan(900_000)
      expect((await host.request()).status).toBe(403) // no stale-on-error or refresh fallback
    } finally { await host.close() }
  })

it.each(['local-disabled', 'generation', 'restart'] as const)('%s is observed on the next protected operation', async change => {
  const host = await administrationHost()
  try {
    expect((await host.request()).status).toBe(200)
    const reads = host.state.reads
    host.state.member = false
    if (change === 'local-disabled') host.state.localEnabled = false
    if (change === 'generation') host.state.version++
    if (change === 'restart') host.restart()
    expect((await host.request()).status).toBe(403)
    if (change !== 'local-disabled') expect(host.state.reads).toBeGreaterThan(reads)
  } finally { await host.close() }
})

it('first-page time bounds collection and removed Admin retains only its exact independent scope', async () => {
  const host = await administrationHost(true)
  try {
    host.state.delayPerPage = 10_000
    const collected = await (await host.request('/api/context')).json()
    expect(Date.parse(collected.refreshRequiredAt) - Date.parse(collected.adminEntitlement.evaluatedAt)).toBeLessThan(270_000)
    const start = host.now().getTime()
    host.state.member = false
    host.state.delayPerPage = 0
    host.advance(270_000)
    expect((await host.request()).status).toBe(403)
    const remaining = await (await host.request('/api/context')).json()
    expect(remaining.globalRole).toBeNull()
    expect(remaining.authorizations).toEqual([expect.objectContaining({ role: 'recruiter',
      organizationId: organization, departmentId: department, assignmentSource: 'delegated' })])
    expect(host.now().getTime() - start).toBeLessThan(900_000)
  } finally { await host.close() }
})
