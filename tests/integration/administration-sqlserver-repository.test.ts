import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AdministrationTransition } from '../../src/types/index.js'
import type { AdministrationRepository } from '../../server/storage/types.js'

// Execute the actual Azure-SQL repository branch with the external T-SQL
// transport intercepted. Data/transactions live in an isolated real SQLite
// engine; this is not SQL Server engine/live acceptance.
let database: Database.Database, repository: AdministrationRepository
let statements: string[], isolation: unknown[]
const now = () => new Date('2026-11-06T08:00:00Z')
const serializable = Symbol('SERIALIZABLE')
beforeEach(async () => {
  vi.resetModules()
  database = new Database(':memory:')
  database.pragma('foreign_keys=ON')
  database.exec(readFileSync(resolve('server/storage/schema-sqlite.sql'), 'utf8'))
  database.exec(`INSERT INTO Organizations(Id,Name,UpdatedBy) VALUES('org','Synthetic','fixture');
    INSERT INTO Departments(Id,OrganizationId,Name,UpdatedBy) VALUES('dept','org','Synthetic','fixture');
    INSERT INTO RoleGroupMappings(Id,TenantId,GroupObjectId,Role,Purpose,UpdatedBy)
      VALUES('current-mapping','tenant','current-group','admin','system_admin','fixture'),
      ('proposed-mapping','tenant','proposed-group','admin','system_admin','fixture');
    INSERT INTO SystemAdministrationConfigurations(Id,EnvironmentKey,TenantId,SqlTargetKey,Mode,GroupObjectId,SystemRoleGroupMappingId,
      InitialOrganizationId,InitialDepartmentId,AuthorityVersion,CommittedAt,CommittedBy)
      VALUES('configuration','environment','tenant','sql','group','current-group','current-mapping','org','dept',1,'2026-01-01','fixture');`)
  statements = []; isolation = []
  const request = () => {
    const values: Record<string, unknown> = {}
    return {
      input(name: string, _type: unknown, value: unknown) { values[name] = value instanceof Date ? value.toISOString() : value; return this },
      async query(text: string) {
        statements.push(text)
        const sql = text.replace(/\[talentmatch\]\./g, '').replace(/WITH\s*\(UPDLOCK,\s*HOLDLOCK\)/gi, '')
          .replace(/SYSUTCDATETIME\(\)/gi, "datetime('now')")
        const prepared = database.prepare(sql)
        if (prepared.reader) { const rows = prepared.all(values); return { recordset: rows, rowsAffected: [rows.length] } }
        return { recordset: [], rowsAffected: [prepared.run(values).changes] }
      },
    }
  }
  const pool = {
    request, transaction: () => ({
      request, async begin(level: unknown) { isolation.push(level); database.exec('BEGIN IMMEDIATE') },
      async commit() { database.exec('COMMIT') }, async rollback() { database.exec('ROLLBACK') },
    }),
  }
  vi.doMock('../../server/storage/db.js', () => ({ getPool: async () => pool, isAzureSql: true,
    sql: { NVarChar: 'nvarchar', BigInt: 'bigint', Bit: 'bit', ISOLATION_LEVEL: { SERIALIZABLE: serializable } } }))
  repository = (await import('../../server/storage/repos/administration-repo.js')).administrationRepo
})
afterEach(() => { database?.close(); vi.doUnmock('../../server/storage/db.js') })

async function setup(mode: 'group' | 'individual') {
  const old: AdministrationTransition = {
    id: 'failed-candidate', targetKey: 'environment/sql', desiredFingerprint: 'failed-selection', priorConfiguration: null,
    candidateConfiguration: { id: 'configuration', environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql',
      mode: 'group', groupObjectId: 'proposed-group', legacyIndividualObjectId: null, systemRoleGroupMappingId: 'proposed-mapping',
      initialOrganizationId: 'org', initialDepartmentId: 'dept', authorityVersion: 2,
      verificationRuntimes: { 'stack-a': 'a', 'stack-b': 'b' }, capabilityInventoryVersion: 'inventory',
      committedAt: now().toISOString(), committedBy: 'operator', committedTransitionId: null },
    phase: 'preflight', committedVersion: 1, candidateVersion: 2, fencingToken: 1, leaseOwner: 'operator',
    leaseExpiresAt: '2026-11-06T08:02:00Z', externalOperations: [], priorSqlAdministrator: null,
    grantInventory: ['immutable-original'], startedAt: now().toISOString(), updatedAt: now().toISOString(),
    actorId: 'operator', correlationId: 'original', failureCode: null,
  }
  await repository.stage(old, now)
  await repository.checkpoint({ transitionId: old.id, owner: 'operator', fencingToken: 1 }, 'failed', [], now)
  const reacquired = await repository.stage(old, now)
  const candidate: AdministrationTransition = { ...old, id: 'explicit-rollback', desiredFingerprint: `rollback-${mode}`,
    candidateVersion: 3, fencingToken: reacquired.fencingToken, supersedesTransitionId: old.id, correlationId: 'rollback',
    candidateConfiguration: { ...old.candidateConfiguration, authorityVersion: 3, mode,
      groupObjectId: mode === 'group' ? 'current-group' : null,
      systemRoleGroupMappingId: mode === 'group' ? 'current-mapping' : null,
      legacyIndividualObjectId: mode === 'individual' ? 'outside-member' : null } }
  const request = { kind: 'explicit_rollback' as const,
    lease: { transitionId: old.id, owner: 'operator', fencingToken: reacquired.fencingToken },
    expectedFingerprint: old.desiredFingerprint, expectedCandidateVersion: 2, abandonedFencingToken: 1 }
  return { old, candidate, request }
}

describe('Azure SQL repository transport parity', () => {
  it.each(['group', 'individual'] as const)('atomically supersedes a failed candidate for an explicit %s selection, not authority', async mode => {
    const { old, candidate, request } = await setup(mode)
    const history = (await repository.getTransition(old.id))!
    const replacement = await repository.stage(candidate, now, request)
    expect(replacement.phase).toBe('rollback_pending')
    expect((await repository.getTransition(old.id))?.candidateConfiguration).toEqual(history.candidateConfiguration)
    expect((await repository.getTransition(old.id))?.grantInventory).toEqual(history.grantInventory)
    expect((await repository.getCommitted(candidate.candidateConfiguration))?.authorityVersion).toBe(1)
    expect(database.prepare("SELECT COUNT(*) AS Count FROM AdministrationTransitions WHERE SupersededByTransitionId IS NULL AND Phase NOT IN ('complete','rolled_back')").get())
      .toEqual({ Count: 1 })
    expect(database.prepare('SELECT COUNT(*) AS Count FROM VerificationReceipts').get()).toEqual({ Count: 0 })
    await expect(repository.checkpoint(request.lease, 'preflight', [], now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
    expect(isolation.every(value => value === serializable)).toBe(true)
    expect(statements.some(text => text.includes('[talentmatch].[AdministrationTransitions] WITH (UPDLOCK, HOLDLOCK)'))).toBe(true)
  })

  it('rolls back the released slot and replacement if its audit INSERT fails', async () => {
    const { old, candidate, request } = await setup('individual')
    const before = database.prepare('SELECT * FROM AdministrationTransitions').all()
    database.exec(`CREATE TRIGGER RejectSupersessionAudit BEFORE INSERT ON ProcessingEvents
      WHEN NEW.Action='auth.admin.transition.superseded' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END`)
    await expect(repository.stage(candidate, now, request)).rejects.toThrow('synthetic audit failure')
    expect(database.prepare('SELECT * FROM AdministrationTransitions').all()).toEqual(before)
    expect((await repository.getTransition(old.id))?.supersededByTransitionId).toBeNull()
    expect(await repository.getTransition(candidate.id)).toBeUndefined()
  })
})
