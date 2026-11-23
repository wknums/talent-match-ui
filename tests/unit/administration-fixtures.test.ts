import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const fixture = JSON.parse(readFileSync(resolve('tests/fixtures/authorization-parity-cases.json'), 'utf8'))
const amendment = fixture.administrationAmendment

describe('shared administration implementation inputs', () => {
  it('retains the baseline matrix separately from the expanded amendment matrix', () => {
    expect(fixture.schemaVersion).toBe(1)
    expect(fixture.cases.length).toBeGreaterThan(10)
    expect(amendment.cases.length).toBe(24)
    expect(new Set(amendment.cases.map((item: { id: string }) => item.id)).size).toBe(24)
    for (const item of amendment.cases) {
      expect(amendment.configurations).toHaveProperty(item.configuration)
    }
  })

  it('resolves every versioned capability trace to existing code in the appropriate stack', () => {
    expect(amendment.capabilityInventoryVersion).toBe('admin-capabilities-v1')
    expect(amendment.capabilities).toHaveLength(20)
    for (const capability of amendment.capabilities) {
      for (const key of ['stackA', 'stackB', 'uiA', 'uiB', 'handler']) {
        if (capability[key]) expect(existsSync(resolve(capability[key])), `${capability.id}:${key}`).toBe(true)
      }
    }
  })

  it('keeps rollback and pending candidates non-authoritative and preserves populated migration state', () => {
    expect(amendment.configurations.pendingGroup.productionAuthorityGranted).toBe(false)
    expect(amendment.configurations.pendingIndividualRollback.productionAuthorityGranted).toBe(false)
    expect(amendment.migrationStates.after).toMatchObject(amendment.migrationStates.before)
    expect(amendment.migrationStates.after.personalSystemGroupRows).toBe(0)
    expect(JSON.stringify(amendment)).not.toMatch(/Bearer |client_secret|access_token|https?:\/\//i)
  })
})
