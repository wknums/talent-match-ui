import express from 'express'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AdministrationTransition } from '../../src/types/index.js'
import type { AdministrationRepository } from '../../server/storage/types.js'
import { createAuthRouter } from '../../server/routes/auth.js'
import { createCandidateTokenMiddleware } from '../../server/middleware/auth.js'
import { EntraTokenError } from '../../server/services/entra-token.js'

const transitionId = '77777777-7777-4777-8777-777777777777'
const receipt = { receiptId: transitionId, transitionId, candidateVersion: 3,
  memberObjectId: '22222222-2222-4222-8222-222222222222', stack: 'stack-a',
  runtimeVersion: 'synthetic-a', capabilityInventoryVersion: 'admin-capabilities-v1',
  verifiedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  productionAuthorityGranted: false, correlationId: transitionId }

describe('candidate verification HTTP boundary', () => {
  async function host(run: (base: string, verify: ReturnType<typeof vi.fn>) => Promise<void>) {
    const verify = vi.fn(async () => receipt)
    const app = express()
    app.use(express.json())
    app.use('/api/auth', createAuthRouter({
      mode: 'entra', authMiddleware: (_req, res) => { res.sendStatus(403) },
      candidateAuthMiddleware: createCandidateTokenMiddleware({ validate: async token => {
        if (token !== 'synthetic') throw new EntraTokenError('invalid_token', '')
        return { objectId: receipt.memberObjectId } as any
      } }),
      candidateVerifier: { verify },
    } as any))
    const server = app.listen(0, '127.0.0.1')
    await new Promise<void>(resolve => server.once('listening', resolve))
    try { await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, verify) }
    finally { await new Promise<void>(resolve => server.close(() => resolve())) }
  }
  it('allows only narrow token-only entry and returns the persisted application receipt, never production authority', async () => {
    await host(async (base, verify) => {
      const response = await fetch(`${base}/api/auth/admin-transition/verify`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer synthetic' }, body: JSON.stringify({ transitionId, candidateVersion: 3 }) })
      expect(response.status).toBe(201)
      expect(await response.json()).toEqual(receipt)
      expect(verify).toHaveBeenCalledOnce()
      expect((await fetch(`${base}/api/auth/me`)).status).toBe(403)
      expect((await fetch(`${base}/api/auth/admin-transition/verify/other`)).status).toBe(404)
    })
  })

    describe('persisted candidate use case against isolated SQLite', () => {
      const temporary = mkdtempSync(join(tmpdir(), 'candidate-'))
      const tenant = '11111111-1111-4111-8111-111111111111', actor = receipt.memberObjectId
      const group = '33333333-3333-4333-8333-333333333333'
      const time = new Date('2026-11-06T08:00:00Z'), now = () => time
      let pool: any, repository: AdministrationRepository, storage: any
      let createVerifier: typeof import('../../server/services/administration-transition.js').createAdministrationTransitionVerifier
      const target = { environmentKey: 'synthetic', tenantId: tenant, sqlTargetKey: 'sql' }
      async function seed(text: string) {
        for (const statement of text.split(';').map(value => value.trim()).filter(Boolean))
          await pool.request().query(statement)
      }
      const candidate = (mode = 'group'): AdministrationTransition => ({
        id: transitionId, targetKey: 'synthetic/sql', desiredFingerprint: mode, priorConfiguration: null,
        candidateConfiguration: { id: 'config', ...target, mode: mode as any, authorityVersion: 3,
          groupObjectId: mode === 'group' ? group : null, legacyIndividualObjectId: mode === 'individual' ? actor : null,
          systemRoleGroupMappingId: mode === 'group' ? 'mapping' : null,
          initialOrganizationId: 'org', initialDepartmentId: 'dept', committedTransitionId: null,
          committedAt: time.toISOString(), committedBy: 'operator',
          verificationRuntimes: { 'stack-a': 'synthetic-a' }, capabilityInventoryVersion: 'admin-capabilities-v1' },
        committedVersion: 2, candidateVersion: 3, phase: 'preflight', leaseOwner: 'operator', fencingToken: 1,
        leaseExpiresAt: new Date(+time + 120_000).toISOString(), externalOperations: [], priorSqlAdministrator: null,
        grantInventory: [], startedAt: time.toISOString(), updatedAt: time.toISOString(), actorId: 'operator',
        correlationId: transitionId, failureCode: null,
      })
      const groupProof = () => ({ tenantId: tenant, groupObjectId: group, actorObjectId: actor, authorityVersion: 3,
        collectionStartedAt: new Date(+time - 1000).toISOString(), collectedAt: time.toISOString(),
        expiresAt: new Date(+time + 240_000).toISOString(), complete: true, compositionValidated: true,
        accountEnabled: true, userType: 'Member', directMemberObjectIds: [actor], eligibleUserObjectIds: [actor] })
      const individualProof = () => ({ tenantId: tenant, objectId: actor, authorityVersion: 3,
        collectionStartedAt: new Date(+time - 1000).toISOString(), collectedAt: time.toISOString(),
        expiresAt: new Date(+time + 240_000).toISOString(), accountEnabled: true, userType: 'Member' as const,
        directAdminRoleBinding: true as const, resourceObjectId: 'resource', adminAppRoleId: 'role' })
      const claims = () => ({ tenantId: tenant, objectId: actor, username: 'synthetic', fullName: 'Synthetic',
        email: 'synthetic@example.test', roles: ['admin'], groups: [], groupsOverage: false,
        scopes: ['access_as_user'], authorizedClientId: 'synthetic', issuedAt: time, expiresAt: new Date(+time + 3_600_000) })
      const directory = () => ({ getGroupEvidence: vi.fn(async () => groupProof()),
        getIndividualEvidence: vi.fn(async () => individualProof()), getUserEvidence: vi.fn(async () => individualProof()) })
      const verify = (provider = directory()) => createVerifier(storage, { target, directory: provider,
        now, runtimeVersion: 'synthetic-a', capabilityInventoryVersion: 'admin-capabilities-v1' })
      beforeAll(async () => {
        process.env.STORAGE_PROVIDER = 'local'; process.env.SQLITE_DB_PATH = join(temporary, 'candidate.db')
        const db = await import('../../server/storage/db.js')
        await db.initializeDatabase(); pool = await db.getPool(); storage = await db.getStorageProvider()
        repository = storage.administration
        createVerifier = (await import('../../server/services/administration-transition.js')).createAdministrationTransitionVerifier
      })
      beforeEach(async () => {
        for (const table of ['VerificationReceipts', 'ManagedGrantProvenance', 'RoleAssignments', 'SystemAdministrationConfigurations', 'AdministrationTransitions',
          'OrganizationMemberships', 'DepartmentMemberships', 'RoleGroupMappings', 'ProcessingEvents', 'Departments', 'Organizations', 'Users'])
          await pool.request().query(`DELETE FROM ${table}`)
        await seed(`INSERT INTO Organizations(Id,Name,UpdatedBy) VALUES('org','Synthetic','test');
          INSERT INTO Departments(Id,OrganizationId,Name,UpdatedBy) VALUES('dept','org','Synthetic','test');
          INSERT INTO RoleGroupMappings(Id,TenantId,GroupObjectId,Role,Purpose,UpdatedBy)
          VALUES('mapping','${tenant}','${group}','admin','system_admin','test');
          INSERT INTO RoleGroupMappings(Id,TenantId,GroupObjectId,Role,Purpose,UpdatedBy)
          VALUES('previous-mapping','${tenant}','previous-group','admin','system_admin','test');
          INSERT INTO SystemAdministrationConfigurations(Id,EnvironmentKey,TenantId,SqlTargetKey,Mode,GroupObjectId,SystemRoleGroupMappingId,
            InitialOrganizationId,InitialDepartmentId,AuthorityVersion,CommittedAt,CommittedBy)
          VALUES('config','synthetic','${tenant}','sql','group','previous-group','previous-mapping','org','dept',2,'${time.toISOString()}','operator')`)
      })
      afterAll(async () => { await pool?.close(); rmSync(temporary, { recursive: true, force: true }) })
      async function stage(mode = 'group') {
        await repository.stage(candidate(mode), now)
        const lease = { transitionId, owner: 'operator', fencingToken: 1 }
        const intent = { id: 'switch', plane: 'sqlAdministrator' as const, intentAt: time.toISOString(),
          completedAt: null, beforeHash: 'old', afterHash: null, result: 'pending' as const }
        await repository.checkpoint(lease, 'prepared', [intent], now)
        await repository.checkpoint(lease, 'sql_switched', [{ ...intent, result: 'verified', afterHash: 'actual', completedAt: time.toISOString() }], now)
        if (mode === 'individual') {
          await seed(`INSERT INTO Users(Id,Username,FullName,Email,Role,AuthenticationProvider,EntraTenantId,EntraObjectId)
            VALUES('${actor}','synthetic','Synthetic','synthetic@example.test','recruiter','entra','${tenant}','${actor}');
            INSERT INTO DepartmentMemberships(Id,UserId,OrganizationId,DepartmentId,UpdatedBy) VALUES('dm','${actor}','org','dept','test');
            INSERT INTO OrganizationMemberships(Id,UserId,OrganizationId,DefaultDepartmentMembershipId,UpdatedBy) VALUES('om','${actor}','org','dm','test');
            INSERT INTO RoleAssignments(Id,UserId,TenantId,UserObjectId,Role,Source,Status,ManagementSource,ManagedTransitionId,UpdatedBy)
            VALUES('bootstrap','${actor}','${tenant}','${actor}','admin','bootstrap','active','deployment','${transitionId}','test')`)
        }
      }
      it.each(['group', 'individual'])('persists %s proof only; rollback outside prior group never promotes or creates SQL proof', async mode => {
        await stage(mode)
        const provider = directory(), result = await verify(provider).verify({ transitionId, candidateVersion: 3 }, claims(), transitionId)
        expect(result.productionAuthorityGranted).toBe(false)
        expect(Object.keys(result).sort()).toEqual(Object.keys(receipt).sort())
        const rows = (await pool.request().query('SELECT * FROM VerificationReceipts')).recordset
        expect(rows).toHaveLength(1); expect(rows[0].SqlBootstrapPassed).toBe(0)
        expect(rows[0].Mode).toBe(mode)
        expect(rows[0].MemberObjectId).toBe(actor)
        expect((await repository.getCommitted(target))?.authorityVersion).toBe(2)
        expect((await repository.getTransition(transitionId))?.phase).toBe('sql_switched')
        if (mode === 'individual') expect(provider.getGroupEvidence).not.toHaveBeenCalled()
        else expect((await pool.request().query("SELECT * FROM RoleAssignments WHERE Role='admin'")).recordset).toHaveLength(0)
      })
      it('new outside-group rollback after failed candidate requires refreshed mode-bound API and self-SQL proof before CAS', async () => {
        const originalTime = +time
        try {
          await stage('group')
          await verify().verify({ transitionId, candidateVersion: 3 }, claims(), transitionId)
          const previousRows = (await pool.request().query('SELECT * FROM VerificationReceipts')).recordset
          const failed = await repository.getTransition(transitionId)
          await repository.checkpoint({ transitionId, owner: 'operator', fencingToken: 1 }, 'failed', failed!.externalOperations, now)
          const previous = await repository.stage(candidate('group'), now)
          const rollbackId = '88888888-8888-4888-8888-888888888888'
          const rollback = candidate('individual')
          Object.assign(rollback, { id: rollbackId, desiredFingerprint: 'explicit-rollback', candidateVersion: 4,
            fencingToken: previous.fencingToken, supersedesTransitionId: transitionId })
          rollback.candidateConfiguration.authorityVersion = 4
          await repository.stage(rollback, now, { kind: 'explicit_rollback',
            lease: { transitionId, owner: 'operator', fencingToken: previous.fencingToken },
            expectedFingerprint: 'group', expectedCandidateVersion: 3, abandonedFencingToken: 1 })
          await seed(`INSERT INTO RoleAssignments(Id,UserId,TenantId,UserObjectId,Role,Source,Status,ManagementSource,ManagedTransitionId,UpdatedBy)
            VALUES('rollback-bootstrap','${actor}','${tenant}','${actor}','admin','bootstrap','active','deployment','${rollbackId}','operator')`)
          await expect(verify().verify({ transitionId, candidateVersion: 3 }, claims(), transitionId))
            .rejects.toMatchObject({ code: 'administration_transition_conflict' })
          let lease = { transitionId: rollbackId, owner: 'operator', fencingToken: previous.fencingToken }
          const intent = { id: 'rollback-sql', plane: 'sqlAdministrator' as const, intentAt: time.toISOString(),
            beforeHash: 'group-designation', afterHash: null, completedAt: null, result: 'pending' as const }
          await repository.checkpoint(lease, 'prepared', [intent], now)
          const operations = [{ ...intent, result: 'verified' as const, completedAt: time.toISOString(), afterHash: 'individual-designation' }]
          await repository.checkpoint(lease, 'sql_switched', operations, now)
          const provider = directory()
          provider.getIndividualEvidence.mockImplementation(async () => ({ ...individualProof(), authorityVersion: 4 }))
          provider.getGroupEvidence.mockImplementation(async () => { throw new Error('Individual proof must not use prior-group membership.') })
          const { createAuthorizationResolver } = await import('../../server/services/authorization.js')
          const ordinary = createAuthorizationResolver(storage, { administrationTarget: target,
            requireCommittedConfiguration: true, now, directory: {
              getGroupEvidence: async () => ({ ...groupProof(), groupObjectId: 'previous-group', authorityVersion: 2,
                directMemberObjectIds: ['other-member'], eligibleUserObjectIds: ['other-member'] }),
              getIndividualEvidence: async () => ({ ...individualProof(), authorityVersion: 4 }),
              getUserEvidence: async request => ({ ...individualProof(), authorityVersion: request.authorityVersion }),
            } })
          await expect(ordinary.resolve(claims(), rollbackId)).rejects.toMatchObject({ code: 'assignment_missing' })
          const app = await verify(provider).verify({ transitionId: rollbackId, candidateVersion: 4 }, claims(), rollbackId)
          expect(app.productionAuthorityGranted).toBe(false)
          time.setTime(+time + 241_000) // The first rollback receipt and lease expire during interruption.
          const resumed = await repository.stage({ ...rollback, leaseExpiresAt: new Date(+time + 120_000).toISOString() }, now)
          lease = { ...lease, fencingToken: resumed.fencingToken }
          await repository.checkpoint(lease, 'replacement_verified', operations, now)
          const commit = { lease, memberObjectId: actor, requiredRuntimes: { 'stack-a': 'synthetic-a' },
            capabilityInventoryVersion: 'admin-capabilities-v1', proof: { mode: 'individual' as const, tenantId: tenant,
              objectId: actor, accountEnabled: true, userType: 'Member', directAdminRoleBinding: true, adminClaim: true,
              bootstrapAssignmentId: 'rollback-bootstrap', collectionStartedAt: new Date(+time - 1000).toISOString(),
              expiresAt: new Date(+time + 180_000).toISOString() } }
          await expect(repository.tryCommit(commit, now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
          const fresh = await verify(provider).verify({ transitionId: rollbackId, candidateVersion: 4 }, claims(), rollbackId)
          expect(fresh.receiptId).not.toBe(app.receiptId)
          await expect(repository.tryCommit(commit, now)).rejects.toMatchObject({ code: 'administration_transition_conflict' })
          await repository.recordReceipt(lease, {
            receiptId: 'self-sql-rollback', transitionId: rollbackId, candidateVersion: 4, mode: 'individual',
            principalObjectId: actor, tenantId: tenant, memberObjectId: actor, sqlTargetKey: 'sql', sqlAdministratorObjectId: actor,
            stack: 'sql', runtimeVersion: 'human-cli-fresh-sql-v1', capabilityInventoryVersion: 'admin-capabilities-v1',
            collectionStartedAt: new Date(+time - 1000).toISOString(), collectedAt: time.toISOString(), verifiedAt: time.toISOString(),
            expiresAt: new Date(+time + 180_000).toISOString(), evidenceExpiresAt: new Date(+time + 240_000).toISOString(),
            auditEventId: 'self-sql-audit', correlationId: rollbackId,
          }, now)
          expect((await repository.tryCommit(commit, now)).authorityVersion).toBe(4)
          expect((await repository.getCommitted(target))?.mode).toBe('individual')
          expect((await ordinary.resolve(claims(), rollbackId)).globalRole).toBe('admin')
          const audits: any[][] = [], appHost = express()
          appHost.use('/api/auth', createAuthRouter({ mode: 'entra',
            authMiddleware: async (req: any, _res, next) => {
              try { req.authorizationContext = await ordinary.resolve(claims(), rollbackId); next() }
              catch (error) { next(error) }
            },
            users: storage.users, audit: { appendAuthorizationEvent: async (...args: any[]) => { audits.push(args) } },
            administrationReadback: { repository, target, stack: 'stack-a',
              runtimeVersion: 'synthetic-a', capabilityInventoryVersion: 'admin-capabilities-v1' },
          }))
          const server = appHost.listen(0, '127.0.0.1')
          await new Promise<void>(resolve => server.once('listening', resolve))
          try {
            const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/auth/me?authorityVersion=999`)
            expect(response.status).toBe(200)
            expect((await response.json()).authorityVersion).toBe(4)
            expect(audits.at(-1)?.[3]).toMatchObject({ committedTransitionId: rollbackId, authorityVersion: 4,
              administrationMode: 'individual', globalRole: 'admin', stack: 'stack-a',
              runtimeVersion: 'synthetic-a', principalObjectId: actor, sqlTargetKey: 'sql' })
          } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
          expect(provider.getGroupEvidence).not.toHaveBeenCalled()
          for (const old of previousRows)
            expect((await pool.request().input('id', undefined, old.Id).query('SELECT * FROM VerificationReceipts WHERE Id=@id')).recordset[0]).toEqual(old)
        } finally { time.setTime(originalTime) }
      })
      it.each(['incomplete', 'not-direct', 'disabled', 'expired', 'wrong-version', 'wrong-principal', 'future', 'long-expiry'])(
        'rejects group evidence %s without receipt or production change', async invalid => {
          await stage()
          const proof = groupProof()
          if (invalid === 'incomplete') proof.complete = false
          if (invalid === 'not-direct') proof.directMemberObjectIds = []
          if (invalid === 'disabled') proof.accountEnabled = false
          if (invalid === 'expired') proof.expiresAt = time.toISOString()
          if (invalid === 'wrong-version') proof.authorityVersion = 2
          if (invalid === 'wrong-principal') proof.groupObjectId = 'previous-group'
          if (invalid === 'future') proof.collectedAt = new Date(+time + 1).toISOString()
          if (invalid === 'long-expiry') proof.expiresAt = new Date(+time + 500_000).toISOString()
          await expect(verify({ ...directory(), getGroupEvidence: vi.fn(async () => proof) })
            .verify({ transitionId, candidateVersion: 3 }, claims(), transitionId)).rejects.toBeDefined()
          expect((await pool.request().query('SELECT * FROM VerificationReceipts')).recordset).toHaveLength(0)
        })
      it.each(['wrong-actor', 'missing-binding', 'missing-claim', 'wrong-bootstrap', 'revoked-bootstrap', 'disabled-local', 'expired-proof'])(
        'rejects individual prerequisite %s', async invalid => {
          await stage('individual')
          const c = claims(), provider = directory()
          if (invalid === 'wrong-actor') c.objectId = group
          if (invalid === 'missing-binding') provider.getIndividualEvidence.mockResolvedValue({ ...individualProof(), directAdminRoleBinding: false } as any)
          if (invalid === 'missing-claim') c.roles = []
          if (invalid === 'wrong-bootstrap') await pool.request().query("UPDATE RoleAssignments SET ManagedTransitionId=NULL")
          if (invalid === 'revoked-bootstrap') await pool.request().query(`UPDATE RoleAssignments SET Status='revoked',RevokedAt='${time.toISOString()}'`)
          if (invalid === 'disabled-local') await pool.request().query('UPDATE Users SET IsActive=0')
          if (invalid === 'expired-proof') provider.getIndividualEvidence.mockResolvedValue({ ...individualProof(), expiresAt: time.toISOString() })
          await expect(verify(provider).verify({ transitionId, candidateVersion: 3 }, c, transitionId)).rejects.toBeDefined()
          expect((await pool.request().query('SELECT * FROM VerificationReceipts')).recordset).toHaveLength(0)
        })
      it.each(['preflight', 'prepared', 'failed', 'rollback_pending', 'rolled_back', 'authority_committed', 'retiring', 'complete'])(
        'does not verify in %s phase', async phase => {
          await stage()
          await pool.request().input('phase', null, phase).query('UPDATE AdministrationTransitions SET Phase=@phase')
          await expect(verify().verify({ transitionId, candidateVersion: 3 }, claims(), transitionId))
            .rejects.toMatchObject({ code: 'administration_transition_conflict' })
        })
      it.each(['candidate', 'runtime', 'inventory', 'lease', 'generation', 'local-race'])('fences %s changes', async invalid => {
        await stage()
        const provider = directory()
        if (invalid === 'local-race') provider.getGroupEvidence.mockImplementation(async () => {
          await pool.request().query(`INSERT INTO Users(Id,Username,Role,AuthenticationProvider,EntraTenantId,EntraObjectId,IsActive)
            VALUES('${actor}','synthetic','recruiter','entra','${tenant}','${actor}',0)`)
          return groupProof()
        })
        if (invalid === 'lease') await pool.request().query(`UPDATE AdministrationTransitions SET LeaseExpiresAt='${time.toISOString()}'`)
        if (invalid === 'generation') await pool.request().query('UPDATE SystemAdministrationConfigurations SET AuthorityVersion=4')
        if (['runtime', 'inventory'].includes(invalid)) {
          const config = candidate().candidateConfiguration
          if (invalid === 'runtime') config.verificationRuntimes = { 'stack-a': 'other' }
          else config.capabilityInventoryVersion = 'other'
          await pool.request().input('json', null, JSON.stringify(config)).query('UPDATE AdministrationTransitions SET CandidateConfiguration=@json')
        }
        await expect(verify(provider).verify({ transitionId, candidateVersion: invalid === 'candidate' ? 2 : 3 }, claims(), transitionId)).rejects.toBeDefined()
      })
      it('persists immutable provenance only with exact principal/SID/resource/permission/source/transition and reviewed adoption', async () => {
        await stage()
        const lease = { transitionId, owner: 'operator', fencingToken: 1 }
        const before = { principalObjectId: actor, principalSid: '0x0011', resource: 'sql', permission: 'db_owner',
          managementSource: 'deployment', transitionId, reviewReference: 'review', reviewedBy: actor, reviewedBeforeHash: 'hash' }
        const grant = { id: 'grant', principalObjectId: actor, principalSid: '0x0011', resource: 'sql', permission: 'db_owner',
          managementSource: 'deployment' as const, originatingTransitionId: null, adoptingTransitionId: transitionId,
          retiringTransitionId: null, beforeState: JSON.stringify(before), afterState: JSON.stringify(before),
          createdAt: time.toISOString(), updatedAt: time.toISOString() }
        for (const field of ['principalObjectId', 'principalSid', 'resource', 'permission', 'managementSource', 'transitionId', 'reviewReference'])
          await expect(repository.recordProvenance(lease, { ...grant, beforeState: JSON.stringify({ ...before, [field]: null }) }, now)).rejects.toBeDefined()
        await repository.recordProvenance(lease, grant, now)
        await expect(repository.recordProvenance(lease, { ...grant, principalSid: '0xchanged' }, now)).rejects.toBeDefined()
        expect((await pool.request().query("SELECT PrincipalSid FROM ManagedGrantProvenance WHERE Id='grant'")).recordset[0].PrincipalSid).toBe('0x0011')
      })
      it.each(['failed', 'rollback_pending'])('supports explicit safe %s resume without changing candidate mode or production generation', async phase => {
        await stage('individual')
        const lease = { transitionId, owner: 'operator', fencingToken: 1 }
        const operations = (await repository.getTransition(transitionId))!.externalOperations
        await repository.checkpoint(lease, phase as any, operations, now)
        const resume = phase === 'failed' ? 'preflight' : 'prepared'
        await repository.checkpoint(lease, resume, operations, now)
        expect((await repository.getTransition(transitionId))?.candidateConfiguration.mode).toBe('individual')
        expect((await repository.getCommitted(target))?.authorityVersion).toBe(2)
        await expect(verify().verify({ transitionId, candidateVersion: 3 }, claims(), transitionId)).rejects.toBeDefined()
      })
    })
  it.each(['sqlBootstrapPassed', 'actorObjectId', 'mode', 'principalObjectId', 'evidence', 'productionAuthorityGranted'])(
    'rejects untrusted %s without evaluating a candidate', async field => {
      await host(async (base, verify) => {
        const response = await fetch(`${base}/api/auth/admin-transition/verify`, { method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer synthetic' },
          body: JSON.stringify({ transitionId, candidateVersion: 3, [field]: true }) })
        expect(response.status).toBe(400)
        expect(verify).not.toHaveBeenCalled()
      })
    })
  it.each(['', 'Bearer invalid'])('requires a valid delegated product token before candidate evaluation (%s)', async authorization => {
    await host(async (base, verify) => {
      const response = await fetch(`${base}/api/auth/admin-transition/verify`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: authorization },
        body: JSON.stringify({ transitionId, candidateVersion: 3 }) })
      expect(response.status).toBe(401)
      expect(verify).not.toHaveBeenCalled()
    })
  })
  it.each([403, 409])('returns correlated %s without a receipt when server proof/persistence denies', async statusCode => {
    await host(async (base, verify) => {
      verify.mockRejectedValueOnce(Object.assign(new Error('Denied'), { code: statusCode === 409
        ? 'administration_transition_conflict' : 'identity_disabled', statusCode }))
      const response = await fetch(`${base}/api/auth/admin-transition/verify`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer synthetic' },
        body: JSON.stringify({ transitionId, candidateVersion: 3 }) })
      expect(response.status).toBe(statusCode)
      expect(response.headers.get('X-Correlation-ID')).toBeTruthy()
      expect(await response.text()).not.toContain('receiptId')
    })
  })
})
