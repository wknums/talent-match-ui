import { afterEach, expect, it, vi } from 'vitest'
import { openTransitionJournal } from '../../infra/scripts/reconcile-entra-administration.mjs'
import { syntheticJournalStore } from '../../infra/scripts/tests/fixtures/transition-store.mjs'

afterEach(() => { vi.useRealTimers() })

it('a nonresponsive SQL heartbeat has a deadline and prevents later effects under an unverifiable lease', async () => {
  vi.useFakeTimers()
  const storage = syntheticJournalStore()
  const adapter = storage.store
  const renew = vi.fn(() => new Promise(() => {}))
  const journal = await openTransitionJournal({
    tenantId: 'tenant', targetKey: 'environment/sql', owner: 'operator', transitionId: 'transition',
    desiredFingerprint: 'desired', candidateConfiguration: { mode: 'individual', authorityVersion: 1 },
  }, { now: storage.now, store: { ...adapter, renew } })
  try {
    journal.startHeartbeat()
    await vi.advanceTimersByTimeAsync(35_000)
    expect(renew).toHaveBeenCalledTimes(1)
    await expect(journal.assertLease()).rejects.toMatchObject({
      code: 'sql_operation_timeout', timedOutOperation: 'SQL journal heartbeat',
    })
    await expect(journal.recordIntent({ operation: 'must-not-run', before: {}, beforeHash: 'before' }))
      .rejects.toMatchObject({ code: 'sql_operation_timeout' })
    expect(journal.snapshot().transition.operations).toEqual([])
  } finally { await journal.close() }
  expect(vi.getTimerCount()).toBe(0)
})
