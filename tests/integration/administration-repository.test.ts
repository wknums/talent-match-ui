import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { AdministrationTransition, VerificationReceipt } from '../../src/types/index.js'
import type { AdministrationRepository } from '../../server/storage/types.js'
import { openTransitionJournal, coordinateRollbackSupersession, persistPreparedGrantProvenance, fencedEffect,
  readVerificationBundle, readCommittedApplicationReadbacks, assertSqlTargetConnection } from '../../infra/scripts/reconcile-entra-administration.mjs'
import { syntheticJournalStore } from '../../infra/scripts/tests/fixtures/transition-store.mjs'

const temporaryDirectory = mkdtempSync(join(tmpdir(), 'talentmatch-administration-repo-'))
let db: typeof import('../../server/storage/db.js')
let pool: any
let repository: AdministrationRepository
const now = () => new Date('2026-11-06T08:00:00.000Z')
const candidate = (): AdministrationTransition => ({
  id: 'transition', targetKey: 'environment/sql', desiredFingerprint: 'synthetic-fingerprint',
  priorConfiguration: null, candidateConfiguration: {
    id: 'configuration', environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql',
    mode: 'group', groupObjectId: 'group', legacyIndividualObjectId: null, systemRoleGroupMappingId: 'mapping',
    initialOrganizationId: 'org', initialDepartmentId: 'department', authorityVersion: 1,
    committedTransitionId: null, committedAt: now().toISOString(), committedBy: 'operator',
  },
  phase: 'preflight', committedVersion: 0, candidateVersion: 1, leaseOwner: 'operator-a',
  leaseExpiresAt: '2026-11-06T08:02:00.000Z', fencingToken: 1, externalOperations: [],
  priorSqlAdministrator: null, grantInventory: [], startedAt: now().toISOString(),
  updatedAt: now().toISOString(), actorId: 'operator', correlationId: 'correlation', failureCode: null,
})

beforeAll(async () => {
  process.env.STORAGE_PROVIDER = 'local'
  process.env.SQLITE_DB_PATH = join(temporaryDirectory, 'administration.db')
  db = await import('../../server/storage/db.js')
  await db.initializeDatabase()
  pool = await db.getPool()
  repository = (await db.getStorageProvider() as unknown as { administration: AdministrationRepository }).administration
})
beforeEach(async () => {
  for (const table of ['VerificationReceipts', 'ManagedGrantProvenance', 'SystemAdministrationConfigurations', 'AdministrationTransitions', 'ProcessingEvents']) {
    await pool.request().query(`DELETE FROM ${table}`)
  }
})
afterAll(async () => {
  await pool?.close()
  rmSync(temporaryDirectory, { recursive: true, force: true })
})

describe('shared fenced administration repository', () => {
  async function rollbackReady() {
    await ready()
    // Isolated fixture starts with an existing committed individual and a
    // failed proposed group. No external command or real database is involved.
    await pool.request().query("DELETE FROM AdministrationTransitions WHERE Id='transition'")
    await pool.request().query(`INSERT INTO SystemAdministrationConfigurations
      (Id,EnvironmentKey,TenantId,SqlTargetKey,Mode,LegacyIndividualObjectId,InitialOrganizationId,InitialDepartmentId,
       AuthorityVersion,CommittedAt,CommittedBy)
      VALUES ('legacy','environment','tenant','sql','individual','member','org','department',1,'2026-11-06T07:00:00Z','operator')`)
    const pending = candidate()
    Object.assign(pending, { id: 'failed-group', desiredFingerprint: 'failed-group',
      committedVersion: 1, candidateVersion: 2 })
    pending.candidateConfiguration.authorityVersion = 2
    await repository.stage(pending, now)
    await repository.checkpoint({ transitionId: pending.id, owner: 'operator-a', fencingToken: 1 }, 'failed', [], now)
    const reacquired = await repository.stage(pending, now)
    const rollback = candidate()
    Object.assign(rollback, { id: 'explicit-individual-rollback', desiredFingerprint: 'explicit-individual-rollback',
      committedVersion: 1, candidateVersion: 3, fencingToken: reacquired.fencingToken,
      supersedesTransitionId: pending.id })
    Object.assign(rollback.candidateConfiguration, { mode: 'individual', groupObjectId: null,
      legacyIndividualObjectId: 'member', systemRoleGroupMappingId: null, authorityVersion: 3 })
    const request = {
      kind: 'explicit_rollback', lease: { transitionId: pending.id, owner: 'operator-a', fencingToken: reacquired.fencingToken },
      expectedFingerprint: pending.desiredFingerprint, expectedCandidateVersion: 2, abandonedFencingToken: 1,
    } as const
    return { pending, rollback, request }
  }

  it('explicit rollback atomically stages a NEW fenced selection and preserves the failed candidate and committed authority', async () => {
    const { pending, rollback, request } = await rollbackReady()
    await expect(repository.stage(rollback, now, request))
      .resolves.toMatchObject({ id: rollback.id, supersedesTransitionId: pending.id, phase: 'rollback_pending' })
    expect(await repository.getTransition(pending.id)).toMatchObject({
      phase: 'failed', supersededByTransitionId: rollback.id, candidateVersion: 2, candidateConfiguration: pending.candidateConfiguration,
    })
    expect((await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' }))?.mode).toBe('individual')
    await expect(repository.stage(rollback, now, request)).resolves.toMatchObject({ id: rollback.id })
    await expect(repository.stage(pending, now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
    await expect(repository.checkpoint(request.lease, 'preflight', [], now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
    const old = await repository.getTransition(pending.id)
    expect(Date.parse(old!.leaseExpiresAt)).toBeLessThanOrEqual(now().getTime())
    expect((await pool.request().query(`SELECT Id FROM AdministrationTransitions
      WHERE TargetKey='environment/sql' AND Phase NOT IN ('complete','rolled_back') AND SupersededByTransitionId IS NULL`)).recordset)
      .toEqual([{ Id: rollback.id }])
  })

  it.each(['implicit', 'stale-fence', 'wrong-owner', 'wrong-fingerprint', 'wrong-version', 'wrong-target',
    'same-selection', 'expired', 'non-monotonic-fence', 'non-monotonic-version', 'missing-link'] as const)(
    'rejects unsafe supersession %s without changing either candidate or committed authority', async invalid => {
      const { rollback, request } = await rollbackReady()
      const supplied: any = structuredClone(request)
      let clock = now
      if (invalid === 'implicit') supplied.kind = 'automatic_fallback'
      if (invalid === 'stale-fence') supplied.lease.fencingToken = 1
      if (invalid === 'wrong-owner') supplied.lease.owner = 'other-owner'
      if (invalid === 'wrong-fingerprint') supplied.expectedFingerprint = 'other'
      if (invalid === 'wrong-version') supplied.expectedCandidateVersion = 99
      if (invalid === 'wrong-target') rollback.targetKey = 'other/target'
      if (invalid === 'same-selection') Object.assign(rollback.candidateConfiguration, {
        mode: 'group', groupObjectId: 'group', legacyIndividualObjectId: null, systemRoleGroupMappingId: 'mapping',
      })
      if (invalid === 'expired') {
        clock = () => new Date('2026-11-06T08:03:00Z')
        rollback.leaseExpiresAt = '2026-11-06T08:05:00Z'
      }
      if (invalid === 'non-monotonic-fence') supplied.abandonedFencingToken = supplied.lease.fencingToken
      if (invalid === 'non-monotonic-version') rollback.candidateConfiguration.authorityVersion = rollback.candidateVersion = 2
      if (invalid === 'missing-link') rollback.supersedesTransitionId = null
      const snapshot = (await pool.request().query('SELECT * FROM AdministrationTransitions')).recordset
      await expect(repository.stage(rollback, clock, supplied)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
      expect((await pool.request().query('SELECT * FROM AdministrationTransitions')).recordset).toEqual(snapshot)
      expect((await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' }))?.authorityVersion).toBe(1)
    })

  it('rolls back both sides if the atomic supersession audit fails, without erasing unrelated history', async () => {
    const { rollback, request } = await rollbackReady()
    const snapshot = (await pool.request().query('SELECT * FROM AdministrationTransitions')).recordset
    await pool.request().query(`CREATE TRIGGER RejectSupersessionAudit BEFORE INSERT ON ProcessingEvents
      WHEN NEW.Action='auth.admin.transition.superseded' BEGIN SELECT RAISE(ABORT,'synthetic audit failure'); END`)
    try {
      await expect(repository.stage(rollback, now, request)).rejects.toThrow('synthetic audit failure')
      expect((await pool.request().query('SELECT * FROM AdministrationTransitions')).recordset).toEqual(snapshot)
      expect(await repository.getTransition(rollback.id)).toBeUndefined()
    } finally { await pool.request().query('DROP TRIGGER RejectSupersessionAudit') }
  })

  it('superseding one target leaves another target and its independent provenance/audits untouched', async () => {
    const { rollback, request } = await rollbackReady()
    const other = candidate()
    other.id = 'other-transition'; other.targetKey = 'environment/other'; other.desiredFingerprint = 'other'
    other.candidateConfiguration.sqlTargetKey = 'other'
    await repository.stage(other, now)
    await repository.recordProvenance({ transitionId: other.id, owner: 'operator-a', fencingToken: 1 }, {
      id: 'independent-provenance', principalObjectId: 'workload', principalSid: '0x0011',
      resource: 'other', permission: 'db_datareader', managementSource: 'independent',
      originatingTransitionId: other.id, adoptingTransitionId: null, retiringTransitionId: null,
      beforeState: '{}', afterState: '{}', createdAt: now().toISOString(), updatedAt: now().toISOString(),
    }, now)
    const state = await repository.getTransition(other.id)
    const provenance = (await pool.request().query('SELECT * FROM ManagedGrantProvenance')).recordset
    const audits = (await pool.request().query("SELECT * FROM ProcessingEvents WHERE EntityId='other-transition'")).recordset
    await repository.stage(rollback, now, request)
    expect(await repository.getTransition(other.id)).toEqual(state)
    expect((await pool.request().query('SELECT * FROM ManagedGrantProvenance')).recordset).toEqual(provenance)
    expect((await pool.request().query("SELECT * FROM ProcessingEvents WHERE EntityId='other-transition'")).recordset).toEqual(audits)
  })

  it('persists exact acknowledged grant ownership once; lost-ack observations never silently adopt ownership', async () => {
    await ready()
    const transition = (await repository.getTransition('transition'))!
    const store = syntheticJournalStore()
    store.advance(now().getTime() - store.now())
    const journal = await openTransitionJournal({ targetKey: transition.targetKey, tenantId: 'tenant', owner: 'operator-a', transitionId: transition.id,
      desiredFingerprint: transition.desiredFingerprint, candidateConfiguration: transition.candidateConfiguration }, store)
    const sqlPlane = { request() {
      const request = pool.request()
      return { input(key: string, value: unknown) { request.input(key, undefined, value); return this },
        query(text: string) { return request.query(text.replaceAll('talentmatch.', '')) } }
    } }
    try {
      const row = { id: 'created-assignment', principalId: 'principal', resourceId: 'resource', appRoleId: 'role', principalType: 'User' }
      await fencedEffect(journal, 'entra.assignment.prepare:resource:principal:role', [], async () => {}, async () => [row])
      await persistPreparedGrantProvenance({ pool: sqlPlane, repository, journal, now })
      await persistPreparedGrantProvenance({ pool: sqlPlane, repository, journal, now })
      const recorded = (await pool.request().query('SELECT * FROM ManagedGrantProvenance')).recordset
      expect(recorded).toHaveLength(1)
      expect(JSON.parse(recorded[0].AfterState)).toMatchObject({ grantId: row.id, managementSource: 'deployment',
        principalObjectId: 'principal', resource: 'resource', permission: 'role' })
      await expect(fencedEffect({ ...journal, checkpoint: async () => { throw new Error('lost acknowledgement') } },
        'entra.assignment.prepare:resource:other:role', [], async () => {}, async () => [{ ...row, id: 'lost-ack', principalId: 'other' }]))
        .rejects.toThrow('lost acknowledgement')
      const pending = journal.snapshot().transition.operations.find(operation => operation.result === 'pending')!
      await journal.reconcilePending(pending.id, async () => [{ ...row, id: 'lost-ack', principalId: 'other' }], async () => 'applied')
      await persistPreparedGrantProvenance({ pool: sqlPlane, repository, journal, now })
      expect((await pool.request().query('SELECT * FROM ManagedGrantProvenance')).recordset).toEqual(recorded)
    } finally { await journal.close() }
  })

  it('consumes only correlated server receipts and post-CAS registered-session readbacks, never client success flags or old generations', async () => {
    const { lease, receipt } = await ready()
    for (const stack of ['sql', 'stack-a', 'stack-b'] as const) {
      const proof = receipt(stack)
      if (stack === 'sql') proof.runtimeVersion = 'human-cli-fresh-sql-v1'
      await repository.recordReceipt(lease, proof, now)
    }
    const current = (await repository.getTransition(lease.transitionId))!
    const store = syntheticJournalStore()
    store.advance(now().getTime() - store.now())
    const journal = await openTransitionJournal({ targetKey: current.targetKey, tenantId: 'tenant', owner: 'operator-a', transitionId: current.id,
      desiredFingerprint: current.desiredFingerprint, candidateConfiguration: current.candidateConfiguration }, store)
    const sqlPlane = { request() {
      const request = pool.request()
      return { input(key: string, value: unknown) { request.input(key, undefined, value); return this },
        query(text: string) {
          const top = text.match(/SELECT TOP \((\d+)\)/)
          const query = text.replaceAll('talentmatch.', '').replace(/SELECT TOP \(\d+\)/, 'SELECT').trim().replace(/;$/, '')
          return request.query(top ? `${query} LIMIT ${top[1]}` : query)
        } }
    } }
    try {
      expect(await readVerificationBundle({ pool: sqlPlane, journal, actor: 'member', now: () => +now() })).toHaveLength(3)
      await expect(readCommittedApplicationReadbacks({ pool: sqlPlane, journal, actor: 'member', now: () => +now() }))
        .rejects.toMatchObject({ code: 'verification_incomplete' })
      await repository.tryCommit({ lease, memberObjectId: 'member',
        requiredRuntimes: { 'stack-a': 'runtime-stack-a', 'stack-b': 'runtime-stack-b' },
        capabilityInventoryVersion: 'admin-capabilities-v1', proof: { mode: 'group', evidence: {
          tenantId: 'tenant', groupObjectId: 'group', actorObjectId: 'member', authorityVersion: 1,
          collectionStartedAt: '2026-11-06T07:59:00Z', collectedAt: '2026-11-06T07:59:01Z', expiresAt: '2026-11-06T08:04:00Z',
          complete: true, compositionValidated: true, accountEnabled: true, userType: 'Member',
          directMemberObjectIds: ['member'], eligibleUserObjectIds: ['member'],
        } } }, now)
      const { randomUUID } = await import('node:crypto')
      for (const stack of ['stack-a', 'stack-b']) {
        const details = { tenantId: 'tenant', committedTransitionId: current.id, authorityVersion: 1,
          administrationMode: 'group', globalRole: 'admin', principalObjectId: 'group', environmentKey: 'environment',
          sqlTargetKey: 'sql', stack, runtimeVersion: `runtime-${stack}`, capabilityInventoryVersion: 'admin-capabilities-v1',
          proofValidUntil: '2026-11-06T08:03:00Z' }
        await pool.request().input('id', undefined, randomUUID())
          .input('details', undefined, JSON.stringify(details)).query(`INSERT INTO ProcessingEvents
            (Id,Actor,Action,EntityType,EntityId,DetailsJson,Timestamp,CorrelationId)
            VALUES(@id,'member','auth.login.succeeded','User','member',@details,'2026-11-06T08:00:00Z','member-session')`)
      }
      expect(await readCommittedApplicationReadbacks({ pool: sqlPlane, journal, actor: 'member', now: () => +now() })).toHaveLength(2)
      await expect(readCommittedApplicationReadbacks({ pool: sqlPlane, journal, actor: 'other', now: () => +now() }))
        .rejects.toMatchObject({ code: 'verification_incomplete' })
      await expect(readCommittedApplicationReadbacks({ pool: sqlPlane, journal, actor: 'member',
        now: () => +new Date('2026-11-06T08:05:00Z') })).rejects.toMatchObject({ code: 'verification_incomplete' })
      expect((await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' }))?.authorityVersion).toBe(1)
    } finally { await journal.close() }
  })

  it('binds metadata SQL to observed logical server and database before allowing any mutation', async () => {
    const commands: string[] = []
    const actual = { DatabaseName: 'selected-db', LogicalServerName: 'selected-server' }
    const connection = { request: () => ({ query: async (text: string) => {
      commands.push(text); return { recordset: [actual] }
    } }) }
    await assertSqlTargetConnection(connection, { serverName: 'selected-server', databaseName: 'selected-db' })
    actual.LogicalServerName = 'other-server'
    await expect(assertSqlTargetConnection(connection, { serverName: 'selected-server', databaseName: 'selected-db' }))
      .rejects.toMatchObject({ code: 'sql_target_mismatch' })
    expect(commands.every(command => !/\b(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)\b/i.test(command))).toBe(true)
  })

  it.each(['before-sql', 'after-sql-before-journal', 'after-replacement-lease', 'after-journal'] as const)(
    'durable rollback handoff reconciles %s under higher fences with actual SQLite and no proof reuse', async crash => {
      const { pending, rollback } = await rollbackReady()
      const store = syntheticJournalStore()
      store.advance(now().getTime() - store.now())
      const options = { targetKey: pending.targetKey, tenantId: 'tenant', owner: 'operator-a', transitionId: pending.id,
        desiredFingerprint: pending.desiredFingerprint, candidateConfiguration: pending.candidateConfiguration,
        priorConfiguration: await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' }) }
      const old = await openTransitionJournal(options, store)
      await old.update(transition => { transition.phase = 'failed'; transition.failureCode = 'injected' })
      await old.close()
      const selection = { ...options, transitionId: rollback.id, desiredFingerprint: rollback.desiredFingerprint,
        candidateConfiguration: rollback.candidateConfiguration, resumeDesired: true, explicitRollback: true,
        readCommitted: () => repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' }) }
      let journal = await openTransitionJournal(selection, store)
      // Intercept only the external T-SQL driver's qualification/overload. Its
      // parameterized reads/updates execute in the real isolated SQLite engine.
      const sqlPlane = { request() {
        const request = pool.request()
        return { input(key: string, value: unknown) { request.input(key, undefined, value); return this },
          query(text: string) { return request.query(text.replaceAll('talentmatch.', '')) } }
      } }
      const run = () => coordinateRollbackSupersession({ pool: sqlPlane, repository, journal, now })
      if (crash === 'before-sql') {
        await journal.close()
        journal = await openTransitionJournal(selection, store)
      } else {
        const activate = journal.activateSupersession.bind(journal)
        journal.activateSupersession = async readBack => {
          if (crash === 'after-journal') await activate(readBack)
          throw Object.assign(new Error('synthetic interruption'), { code: 'injected' })
        }
        await expect(run()).rejects.toMatchObject({ code: 'injected' })
        await journal.close()
        journal = await openTransitionJournal(selection, store)
        if (crash === 'after-replacement-lease') {
          const checkpoint = journal.checkpoint.bind(journal)
          journal.checkpoint = async operation => {
            if (operation.operation === 'supersession.replacement-lease')
              throw Object.assign(new Error('synthetic lease checkpoint interruption'), { code: 'injected' })
            return checkpoint(operation)
          }
          await expect(run()).rejects.toMatchObject({ code: 'injected' })
          await journal.close()
          journal = await openTransitionJournal(selection, store)
        }
      }
      if (journal.snapshot().pendingSupersession) await run()
      expect(journal.snapshot().transition.id).toBe(rollback.id)
      expect(journal.snapshot().transition.phase).toBe('rollback_pending')
      expect(journal.snapshot().history).toHaveLength(1)
      expect(journal.snapshot().history[0]).toMatchObject({ id: pending.id, phase: 'failed',
        supersededByTransitionId: rollback.id })
      expect((await repository.getTransition(pending.id))?.candidateConfiguration).toEqual(pending.candidateConfiguration)
      expect((await pool.request().query("SELECT COUNT(*) AS Count FROM VerificationReceipts WHERE TransitionId='explicit-individual-rollback'")).recordset[0].Count).toBe(0)
      expect((await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' }))?.authorityVersion).toBe(1)
      await expect(openTransitionJournal({ ...options, resumeOnly: true }, store)).rejects.toBeDefined()
      await journal.close()
    })

  it('resumes a postcommit failure only into cleanup, never back to preflight or old authority', async () => {
    const { lease, receipt } = await ready()
    for (const stack of ['sql', 'stack-a', 'stack-b'] as const) await repository.recordReceipt(lease, receipt(stack), now)
    await repository.tryCommit({ lease, memberObjectId: 'member',
      requiredRuntimes: { 'stack-a': 'runtime-stack-a', 'stack-b': 'runtime-stack-b' },
      capabilityInventoryVersion: 'admin-capabilities-v1', proof: { mode: 'group', evidence: {
        tenantId: 'tenant', groupObjectId: 'group', actorObjectId: 'member', authorityVersion: 1,
        collectionStartedAt: '2026-11-06T07:59:00Z', collectedAt: '2026-11-06T07:59:01Z', expiresAt: '2026-11-06T08:04:00Z',
        complete: true, compositionValidated: true, accountEnabled: true, userType: 'Member',
        directMemberObjectIds: ['member'], eligibleUserObjectIds: ['member'],
      } } }, now)
    const operations = (await repository.getTransition('transition'))!.externalOperations
    await repository.checkpoint(lease, 'failed', operations, now)
    await expect(repository.checkpoint(lease, 'preflight', operations, now)).rejects.toBeDefined()
    await repository.checkpoint(lease, 'retiring', operations, now)
    expect((await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' }))?.authorityVersion).toBe(1)
  })

  it('superseding post-CAS failed cleanup cannot restore old authority or disable the still-committed group path', async () => {
    const { lease, receipt } = await ready()
    for (const stack of ['sql', 'stack-a', 'stack-b'] as const) await repository.recordReceipt(lease, receipt(stack), now)
    const evidence = { tenantId: 'tenant', groupObjectId: 'group', actorObjectId: 'member', authorityVersion: 1,
      collectionStartedAt: '2026-11-06T07:59:00Z', collectedAt: '2026-11-06T07:59:01Z', expiresAt: '2026-11-06T08:04:00Z',
      complete: true, compositionValidated: true, accountEnabled: true, userType: 'Member',
      directMemberObjectIds: ['member'], eligibleUserObjectIds: ['member'] }
    await repository.tryCommit({ lease, memberObjectId: 'member',
      requiredRuntimes: { 'stack-a': 'runtime-stack-a', 'stack-b': 'runtime-stack-b' },
      capabilityInventoryVersion: 'admin-capabilities-v1', proof: { mode: 'group', evidence } }, now)
    const committed = await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' })
    const current = (await repository.getTransition(lease.transitionId))!
    await repository.checkpoint(lease, 'failed', current.externalOperations, now)
    const renewed = await repository.stage({ ...current, phase: 'preflight' }, now)
    const rollback = candidate()
    Object.assign(rollback, { id: 'postcommit-rollback', desiredFingerprint: 'postcommit-rollback',
      committedVersion: 1, candidateVersion: 2, fencingToken: renewed.fencingToken, supersedesTransitionId: current.id })
    Object.assign(rollback.candidateConfiguration, { mode: 'individual', groupObjectId: null, legacyIndividualObjectId: 'outside-member',
      systemRoleGroupMappingId: null, authorityVersion: 2 })
    await repository.stage(rollback, now, { kind: 'explicit_rollback',
      lease: { transitionId: current.id, owner: 'operator-a', fencingToken: renewed.fencingToken },
      expectedFingerprint: current.desiredFingerprint, expectedCandidateVersion: 1, abandonedFencingToken: 1 })
    expect(await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' })).toEqual(committed)
    const { createAuthorizationResolver } = await import('../../server/services/authorization.js')
    const resolver = createAuthorizationResolver(await db.getStorageProvider(), {
      administrationTarget: { environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' },
      requireCommittedConfiguration: true, now, directory: {
        getGroupEvidence: async () => evidence,
        getIndividualEvidence: async () => { throw new Error('No individual fallback while group remains committed.') },
        getUserEvidence: async () => ({ tenantId: 'tenant', objectId: 'member', authorityVersion: 1,
          collectionStartedAt: evidence.collectionStartedAt, collectedAt: evidence.collectedAt, expiresAt: evidence.expiresAt,
          accountEnabled: true, userType: 'Member' }),
      },
    })
    const result = await resolver.resolve({ tenantId: 'tenant', objectId: 'member', username: 'synthetic-verifier',
      fullName: 'Synthetic', roles: [], groups: [], groupsOverage: false, scopes: ['access_as_user'], authorizedClientId: 'client',
      issuedAt: now(), expiresAt: new Date('2026-11-06T09:00:00Z') })
    expect(result.globalRole).toBe('admin')
    expect(result.administrationMode).toBe('group')
    expect(result.authorityVersion).toBe(1)
  })

  async function ready() {
    await pool.request().query(`INSERT OR IGNORE INTO Users (Id,Username,Role,AuthenticationProvider,EntraTenantId,EntraObjectId)
      VALUES ('member','synthetic-verifier','recruiter','entra','tenant','member')`)
    await pool.request().query(`INSERT OR IGNORE INTO Organizations (Id,Name,UpdatedBy) VALUES ('org','Synthetic','test')`)
    await pool.request().query(`INSERT OR IGNORE INTO Departments (Id,OrganizationId,Name,UpdatedBy) VALUES ('department','org','Synthetic','test')`)
    await pool.request().query(`INSERT OR IGNORE INTO RoleGroupMappings (Id,TenantId,GroupObjectId,Role,Purpose,UpdatedBy)
      VALUES ('mapping','tenant','group','admin','system_admin','test')`)
    const pending = candidate()
    pending.candidateConfiguration.verificationRuntimes = {
      'stack-a': 'runtime-stack-a', 'stack-b': 'runtime-stack-b',
    }
    pending.candidateConfiguration.capabilityInventoryVersion = 'admin-capabilities-v1'
    await repository.stage(pending, now)
    const lease = { transitionId: 'transition', owner: 'operator-a', fencingToken: 1 }
    const intent = { id: 'sql-switch', plane: 'sqlAdministrator' as const, intentAt: now().toISOString(),
      completedAt: null, beforeHash: null, afterHash: null, result: 'pending' as const }
    await repository.checkpoint(lease, 'prepared', [intent], now)
    const operations = [{ ...intent, result: 'verified' as const, completedAt: now().toISOString(), afterHash: 'readback' }]
    await repository.checkpoint(lease, 'sql_switched', operations, now)
    await repository.checkpoint(lease, 'replacement_verified', operations, now)
    const receipt = (stack: VerificationReceipt['stack']): VerificationReceipt => ({
      receiptId: `receipt-${stack}`, transitionId: 'transition', candidateVersion: 1, mode: 'group',
      principalObjectId: 'group', tenantId: 'tenant', memberObjectId: 'member',
      collectionStartedAt: '2026-11-06T07:59:00Z', collectedAt: '2026-11-06T07:59:01Z',
      evidenceExpiresAt: '2026-11-06T08:04:00Z', stack, runtimeVersion: `runtime-${stack}`,
      capabilityInventoryVersion: 'admin-capabilities-v1', sqlTargetKey: 'sql', sqlAdministratorObjectId: 'group',
      verifiedAt: now().toISOString(), expiresAt: '2026-11-06T08:03:00Z', auditEventId: `audit-${stack}`, correlationId: 'correlation',
    })
    return { lease, receipt }
  }

  it('cannot promote only one runtime when the immutable candidate includes both', async () => {
    const { lease, receipt } = await ready()
    for (const stack of ['sql', 'stack-a'] as const) await repository.recordReceipt(lease, receipt(stack), now)
    await expect(repository.tryCommit({ lease, memberObjectId: 'member',
      requiredRuntimes: { 'stack-a': 'runtime-stack-a' },
      capabilityInventoryVersion: 'admin-capabilities-v1', proof: { mode: 'group', evidence: {
        tenantId: 'tenant', groupObjectId: 'group', actorObjectId: 'member', authorityVersion: 1,
        collectionStartedAt: '2026-11-06T07:59:00Z', collectedAt: '2026-11-06T07:59:01Z', expiresAt: '2026-11-06T08:04:00Z',
        complete: true, compositionValidated: true, accountEnabled: true, userType: 'Member',
        directMemberObjectIds: ['member'], eligibleUserObjectIds: ['member'],
      } } }, now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
    expect(await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' })).toBeUndefined()
  })

  it.each(['expired-evidence', 'late-expiry', 'future-verification', 'wrong-stack'])('rejects invalid receipt interval/binding %s', async invalid => {
    const { lease, receipt } = await ready()
    const proof = receipt('stack-a')
    if (invalid === 'expired-evidence') proof.evidenceExpiresAt = '2026-11-06T07:59:59Z'
    if (invalid === 'late-expiry') proof.expiresAt = '2026-11-06T08:04:30Z'
    if (invalid === 'future-verification') proof.verifiedAt = '2026-11-06T08:01:00Z'
    if (invalid === 'wrong-stack') (proof as any).stack = 'browser'
    await expect(repository.recordReceipt(lease, proof, now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
    expect((await pool.request().query('SELECT COUNT(*) AS Count FROM VerificationReceipts')).recordset[0].Count).toBe(0)
  })

  it('commits once only with same-actor SQL and every included runtime receipt', async () => {
    const { lease, receipt } = await ready()
    for (const stack of ['sql', 'stack-a', 'stack-b'] as const) await repository.recordReceipt(lease, receipt(stack), now)
    expect((await pool.request().query("SELECT Stack,SqlBootstrapPassed FROM VerificationReceipts ORDER BY Stack")).recordset)
      .toEqual([{ Stack: 'sql', SqlBootstrapPassed: 1 }, { Stack: 'stack-a', SqlBootstrapPassed: 0 },
        { Stack: 'stack-b', SqlBootstrapPassed: 0 }])
    const request = { lease, memberObjectId: 'member', requiredRuntimes: {
      'stack-a': 'runtime-stack-a', 'stack-b': 'runtime-stack-b',
    }, capabilityInventoryVersion: 'admin-capabilities-v1', proof: { mode: 'group' as const, evidence: {
      tenantId: 'tenant', groupObjectId: 'group', actorObjectId: 'member', authorityVersion: 1,
      collectionStartedAt: '2026-11-06T07:59:00Z', collectedAt: '2026-11-06T07:59:01Z',
      expiresAt: '2026-11-06T08:04:00Z', complete: true, compositionValidated: true,
      accountEnabled: true, userType: 'Member', directMemberObjectIds: ['member'], eligibleUserObjectIds: ['member'],
    } } }
    expect((await repository.tryCommit(request, now)).authorityVersion).toBe(1)
    await expect(repository.tryCommit(request, now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
    expect((await pool.request().query('SELECT COUNT(*) AS Count FROM SystemAdministrationConfigurations')).recordset[0].Count).toBe(1)
  })
  it('refuses promotion before fresh same-actor SQL and all-runtime receipts without changing production authority', async () => {
    expect(repository).toBeDefined()
    expect(repository).toHaveProperty('tryCommit')
    await repository.stage(candidate(), now)
    await expect(repository.tryCommit({
      lease: { transitionId: 'transition', owner: 'operator-a', fencingToken: 1 },
      memberObjectId: 'member', requiredRuntimes: { 'stack-a': 'runtime-a', 'stack-b': 'runtime-b' },
      capabilityInventoryVersion: 'admin-capabilities-v1',
      proof: { mode: 'group', evidence: {
        tenantId: 'tenant', groupObjectId: 'group', authorityVersion: 1, actorObjectId: 'member',
        collectionStartedAt: '2026-11-06T07:59:00Z', collectedAt: '2026-11-06T07:59:01Z', expiresAt: '2026-11-06T08:04:00Z',
        complete: true, compositionValidated: true, accountEnabled: true, userType: 'Member',
        directMemberObjectIds: ['member'], eligibleUserObjectIds: ['member'],
      } },
    }, now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
    expect(await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' })).toBeUndefined()
  })

  it('stages a pending candidate without manufacturing committed authority', async () => {
    expect(repository).toBeDefined()
    const staged = await repository.stage(candidate(), now)
    expect(staged.candidateVersion).toBe(1)
    expect(await repository.getCommitted({ environmentKey: 'environment', tenantId: 'tenant', sqlTargetKey: 'sql' })).toBeUndefined()
    expect((await repository.getTransition('transition'))?.phase).toBe('preflight')
  })

  it('rejects concurrent live owners and changed desired input; expiry resumes under a higher fence', async () => {
    expect(repository).toBeDefined()
    await repository.stage(candidate(), now)
    await expect(repository.stage({ ...candidate(), leaseOwner: 'operator-b' }, now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
    const later = () => new Date('2026-11-06T08:03:00.000Z')
    await expect(repository.stage({ ...candidate(), desiredFingerprint: 'different' }, later)).rejects.toBeDefined()
    const resumed = await repository.stage({ ...candidate(), leaseOwner: 'operator-b', leaseExpiresAt: '2026-11-06T08:05:00.000Z' }, later)
    expect(resumed.fencingToken).toBe(2)
    await expect(repository.checkpoint({ transitionId: 'transition', owner: 'operator-a', fencingToken: 1 }, 'prepared', [], later))
      .rejects.toMatchObject({ code: 'administration_transition_conflict' })
  })

  it('requires an operation intent before recording its read-back checkpoint and refuses phase skipping', async () => {
    expect(repository).toBeDefined()
    await repository.stage(candidate(), now)
    const lease = { transitionId: 'transition', owner: 'operator-a', fencingToken: 1 }
    await expect(repository.checkpoint(lease, 'authority_committed', [], now)).rejects.toBeDefined()
    const intent = { id: 'operation', plane: 'directory' as const, intentAt: now().toISOString(),
      completedAt: null, beforeHash: 'before', afterHash: null, result: 'pending' as const }
    await repository.checkpoint(lease, 'preflight', [intent], now)
    await repository.checkpoint(lease, 'prepared', [{ ...intent, completedAt: now().toISOString(), afterHash: 'after', result: 'verified' }], now)
    expect((await repository.getTransition('transition'))?.phase).toBe('prepared')
    expect((await pool.request().query("SELECT COUNT(*) AS Count FROM ProcessingEvents WHERE Action = 'auth.admin.transition.checkpoint'")).recordset[0].Count).toBe(3)
  })
})
