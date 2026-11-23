import { randomUUID } from 'node:crypto'
import type {
  AdministrationTransition, AdministrationPhase, SystemAdministrationConfiguration,
  DirectoryAdministrationEvidence, VerificationReceipt,
} from '../../../src/types/index.js'
import type { AdministrationLease, AdministrationRepository, AdministrationTarget, StorageExecutor } from '../types.js'
import { getPool, isAzureSql, sql } from '../db.js'
import { lockedTable, T } from '../table-names.js'

export function administrationFailure(code = 'administration_transition_conflict'): never {
  throw Object.assign(new Error(code === 'identity_disabled' ? 'The user identity is disabled.' : 'Administration state or proof is no longer valid.'),
    { code, statusCode: code === 'administration_transition_conflict' ? 409 : 403 })
}

export async function administrationQuery(executor: StorageExecutor, text: string, values: Record<string, unknown> = {}) {
  const request = executor.request()
  for (const [key, value] of Object.entries(values)) {
    const type = typeof value === 'number' ? sql.BigInt : typeof value === 'boolean' ? sql.Bit : sql.NVarChar
    request.input(key, type, typeof value === 'boolean' ? Number(value) : value)
  }
  return request.query(text)
}

export function requireCurrentGroupEvidence(
  evidence: DirectoryAdministrationEvidence, configuration: SystemAdministrationConfiguration,
  objectId: string, now: Date,
): void {
  const start = Date.parse(evidence.collectionStartedAt)
  const collected = Date.parse(evidence.collectedAt)
  const expiry = Date.parse(evidence.expiresAt)
  if (evidence.accountEnabled === false) administrationFailure('identity_disabled')
  if (!evidence.complete || !evidence.compositionValidated || evidence.accountEnabled !== true || evidence.userType !== 'Member'
    || evidence.tenantId !== configuration.tenantId || evidence.groupObjectId !== configuration.groupObjectId
    || evidence.actorObjectId !== objectId || evidence.authorityVersion !== configuration.authorityVersion
    || !evidence.directMemberObjectIds.includes(objectId) || !evidence.eligibleUserObjectIds.includes(objectId)
    || ![start, collected, expiry].every(Number.isFinite) || start > collected || collected > now.getTime()
    || expiry <= now.getTime() || expiry > start + 5 * 60_000) {
    administrationFailure('group_evidence_unavailable')
  }
}

export async function appendAdministrationAudit(
  executor: StorageExecutor, transition: Pick<AdministrationTransition, 'id' | 'actorId' | 'correlationId' | 'targetKey' | 'phase' | 'candidateVersion'>,
  action: string, result: 'succeeded' | 'denied' | 'partial', principalObjectId?: string, subjectObjectId?: string, id: string = randomUUID(),
  extra: Record<string, unknown> = {},
) {
  await administrationQuery(executor, `INSERT INTO ${T('ProcessingEvents')}
    (Id,Actor,Action,EntityType,EntityId,DetailsJson,Timestamp,CorrelationId)
    VALUES (@id,@actor,@action,'Administration',@entity,@details,SYSUTCDATETIME(),@correlation)`, {
    id, actor: transition.actorId, action, entity: transition.id, correlation: transition.correlationId,
    details: JSON.stringify({ targetKey: transition.targetKey, phase: transition.phase, authorityVersion: transition.candidateVersion,
      principalObjectId, subjectObjectId, result, ...extra }),
  })
  return id
}

function iso(value: any): string { return value instanceof Date ? value.toISOString() : value }
function descriptorJson(text: string): SystemAdministrationConfiguration {
  const parsed = JSON.parse(text)
  return Object.fromEntries(Object.entries(parsed).map(([key, value]) =>
    [key[0].toLowerCase() + key.slice(1), value])) as unknown as SystemAdministrationConfiguration
}
export function configurationFromRow(row: any): SystemAdministrationConfiguration {
  return {
    id: row.Id, environmentKey: row.EnvironmentKey, tenantId: row.TenantId, sqlTargetKey: row.SqlTargetKey,
    mode: row.Mode, groupObjectId: row.GroupObjectId, legacyIndividualObjectId: row.LegacyIndividualObjectId,
    systemRoleGroupMappingId: row.SystemRoleGroupMappingId, initialOrganizationId: row.InitialOrganizationId,
    initialDepartmentId: row.InitialDepartmentId, authorityVersion: Number(row.AuthorityVersion),
    committedTransitionId: row.CommittedTransitionId, committedAt: iso(row.CommittedAt), committedBy: row.CommittedBy,
  }
}
function transitionFromRow(row: any): AdministrationTransition {
  return {
    id: row.Id, targetKey: row.TargetKey, desiredFingerprint: row.DesiredFingerprint,
    priorConfiguration: row.PriorConfiguration ? descriptorJson(row.PriorConfiguration) : null,
    candidateConfiguration: descriptorJson(row.CandidateConfiguration), phase: row.Phase,
    committedVersion: Number(row.CommittedVersion), candidateVersion: Number(row.CandidateVersion),
    leaseOwner: row.LeaseOwner, leaseExpiresAt: iso(row.LeaseExpiresAt), fencingToken: Number(row.FencingToken),
    externalOperations: JSON.parse(row.ExternalOperations), priorSqlAdministrator: row.PriorSqlAdministrator ? JSON.parse(row.PriorSqlAdministrator) : null,
    grantInventory: JSON.parse(row.GrantInventory), startedAt: iso(row.StartedAt), updatedAt: iso(row.UpdatedAt),
    actorId: row.ActorId, correlationId: row.CorrelationId, failureCode: row.FailureCode,
    supersedesTransitionId: row.SupersedesTransitionId ?? null,
    supersededByTransitionId: row.SupersededByTransitionId ?? null, supersededAt: iso(row.SupersededAt) ?? null,
  }
}

async function transaction<R>(work: (executor: StorageExecutor) => Promise<R>): Promise<R> {
  const pool = await getPool()
  const tx = pool.transaction()
  await tx.begin(isAzureSql ? sql.ISOLATION_LEVEL.SERIALIZABLE : undefined)
  try { const result = await work(tx); await tx.commit(); return result }
  catch (error) { await tx.rollback(); throw error }
}
async function readTransition(executor: StorageExecutor, id: string) {
  const result = await administrationQuery(executor, `SELECT * FROM ${lockedTable('AdministrationTransitions')} WHERE Id = @id`, { id })
  return result.recordset[0] ? transitionFromRow(result.recordset[0]) : undefined
}
async function requireLease(executor: StorageExecutor, lease: AdministrationLease, now: Date) {
  const current = await readTransition(executor, lease.transitionId)
  if (!current || current.leaseOwner !== lease.owner || current.fencingToken !== lease.fencingToken
    || current.supersededByTransitionId || Date.parse(current.leaseExpiresAt) <= now.getTime()
    || ['complete', 'rolled_back'].includes(current.phase)) administrationFailure()
  return current
}
async function insert(executor: StorageExecutor, table: string, fields: Record<string, unknown>) {
  const keys = Object.keys(fields)
  return administrationQuery(executor, `INSERT INTO ${T(table)} (${keys.join(',')}) VALUES (${keys.map(key => `@${key}`).join(',')})`, fields)
}
async function readCommitted(executor: StorageExecutor, target: AdministrationTarget) {
  const result = await administrationQuery(executor, `SELECT * FROM ${lockedTable('SystemAdministrationConfigurations')}
    WHERE EnvironmentKey=@environment AND TenantId=@tenant AND SqlTargetKey=@sqlTarget`, {
    environment: target.environmentKey, tenant: target.tenantId, sqlTarget: target.sqlTargetKey,
  })
  return result.recordset[0] ? configurationFromRow(result.recordset[0]) : undefined
}
function principal(configuration: SystemAdministrationConfiguration) {
  return configuration.mode === 'group' ? configuration.groupObjectId : configuration.legacyIndividualObjectId
}
function validReceiptInterval(receipt: VerificationReceipt, time: Date): boolean {
  const [start, collected, verified, expires, evidenceExpiry] = [
    receipt.collectionStartedAt, receipt.collectedAt, receipt.verifiedAt, receipt.expiresAt, receipt.evidenceExpiresAt,
  ].map(Date.parse)
  return [start, collected, verified, expires, evidenceExpiry].every(Number.isFinite)
    && start <= collected && collected <= verified && verified <= time.getTime()
    && expires > time.getTime() && expires <= evidenceExpiry && evidenceExpiry <= start + 300_000
    && ['sql', 'stack-a', 'stack-b'].includes(receipt.stack)
    && Boolean(receipt.runtimeVersion && receipt.capabilityInventoryVersion && receipt.auditEventId)
}
const nextPhase: Partial<Record<AdministrationPhase, AdministrationPhase>> = {
  preflight: 'prepared', prepared: 'sql_switched', sql_switched: 'replacement_verified',
  authority_committed: 'retiring', retiring: 'complete', rollback_pending: 'prepared',
}

export const administrationRepo: AdministrationRepository = {
  async getCommitted(target) { return readCommitted(await getPool(), target) },
  async getTransition(id) { return readTransition(await getPool(), id) },

  async stage(candidate, now = () => new Date(), supersession) {
    return transaction(async executor => {
      const time = now()
      if (!Number.isFinite(Date.parse(candidate.leaseExpiresAt)) || Date.parse(candidate.leaseExpiresAt) <= time.getTime()
        || !Number.isSafeInteger(candidate.fencingToken) || candidate.fencingToken < 1
        || candidate.supersededByTransitionId || candidate.supersededAt
        || candidate.phase !== 'preflight'
        || (!supersession && !candidate.supersedesTransitionId && candidate.candidateVersion !== candidate.committedVersion + 1)
        || candidate.candidateConfiguration.authorityVersion !== candidate.candidateVersion) administrationFailure()
      const configuration = candidate.candidateConfiguration
      if (configuration.mode === 'group'
        ? !configuration.groupObjectId || configuration.legacyIndividualObjectId !== null || !configuration.systemRoleGroupMappingId
        : configuration.mode !== 'individual' || !configuration.legacyIndividualObjectId || configuration.groupObjectId !== null || configuration.systemRoleGroupMappingId !== null) {
        administrationFailure('admin_configuration_invalid')
      }
      const byId = await readTransition(executor, candidate.id)
      if (byId?.supersededByTransitionId) administrationFailure()
      if (byId && candidate.supersedesTransitionId && byId.supersedesTransitionId === candidate.supersedesTransitionId
        && byId.desiredFingerprint === candidate.desiredFingerprint
        && JSON.stringify(byId.candidateConfiguration) === JSON.stringify(configuration)
        && byId.fencingToken === candidate.fencingToken && byId.leaseOwner === candidate.leaseOwner
        && Date.parse(byId.leaseExpiresAt) > time.getTime() && !['complete', 'rolled_back'].includes(byId.phase)) return byId
      let superseded: AdministrationTransition | undefined
      if (supersession) {
        superseded = await requireLease(executor, supersession.lease, time)
        const oldConfig = superseded.candidateConfiguration
        if (supersession.kind !== 'explicit_rollback' || superseded.phase !== 'failed'
          || superseded.targetKey !== candidate.targetKey || superseded.id === candidate.id
          || candidate.supersedesTransitionId !== superseded.id || candidate.leaseOwner !== supersession.lease.owner
          || candidate.fencingToken !== supersession.lease.fencingToken
          || !Number.isSafeInteger(supersession.abandonedFencingToken)
          || supersession.abandonedFencingToken >= candidate.fencingToken || supersession.abandonedFencingToken < 1
          || superseded.desiredFingerprint !== supersession.expectedFingerprint
          || superseded.candidateVersion !== supersession.expectedCandidateVersion
          || candidate.candidateVersion !== Math.max(candidate.committedVersion + 1, superseded.candidateVersion + 1)
          || oldConfig.tenantId !== configuration.tenantId || oldConfig.environmentKey !== configuration.environmentKey
          || oldConfig.sqlTargetKey !== configuration.sqlTargetKey
          || principal(oldConfig) === principal(configuration) && oldConfig.mode === configuration.mode) administrationFailure()
      } else if (candidate.supersedesTransitionId && (!byId || byId.supersedesTransitionId !== candidate.supersedesTransitionId
        || byId.desiredFingerprint !== candidate.desiredFingerprint
        || JSON.stringify(byId.candidateConfiguration) !== JSON.stringify(configuration))) administrationFailure()
      const existing = await administrationQuery(executor, `SELECT * FROM ${lockedTable('AdministrationTransitions')}
        WHERE TargetKey=@target AND Phase NOT IN ('complete','rolled_back') AND SupersededByTransitionId IS NULL`, { target: candidate.targetKey })
      if (existing.recordset[0]) {
        const current = transitionFromRow(existing.recordset[0])
        if (superseded?.id === current.id) {
          // Leave its immutable outcome/evidence intact; release only this exact
          // active slot inside the same serializable transaction as the INSERT.
          const result = await administrationQuery(executor, `UPDATE ${T('AdministrationTransitions')}
            SET SupersededByTransitionId=@newId,SupersededAt=@now,LeaseExpiresAt=@now,UpdatedAt=@now
            WHERE Id=@id AND Phase='failed' AND FencingToken=@fence AND LeaseOwner=@owner
              AND LeaseExpiresAt>@now AND SupersededByTransitionId IS NULL`, {
            newId: candidate.id, now: time.toISOString(), id: current.id,
            fence: supersession!.lease.fencingToken, owner: supersession!.lease.owner,
          })
          if (result.rowsAffected?.[0] !== 1) administrationFailure()
        } else {
        if (supersession || current.desiredFingerprint !== candidate.desiredFingerprint
          || JSON.stringify(current.candidateConfiguration) !== JSON.stringify(configuration)
          || current.supersedesTransitionId !== (candidate.supersedesTransitionId ?? null)
          || candidate.fencingToken < current.fencingToken
          || (current.leaseOwner !== candidate.leaseOwner && Date.parse(current.leaseExpiresAt) > time.getTime())) administrationFailure()
        const resumed = { ...current, leaseOwner: candidate.leaseOwner, leaseExpiresAt: candidate.leaseExpiresAt,
          fencingToken: Math.max(current.fencingToken + 1, candidate.fencingToken), updatedAt: time.toISOString() }
        await administrationQuery(executor, `UPDATE ${T('AdministrationTransitions')} SET LeaseOwner=@owner,
          LeaseExpiresAt=@expires,FencingToken=@fence,UpdatedAt=@now WHERE Id=@id AND FencingToken=@priorFence`, {
          owner: resumed.leaseOwner, expires: resumed.leaseExpiresAt, fence: resumed.fencingToken,
          now: resumed.updatedAt, id: current.id, priorFence: current.fencingToken,
        })
        await appendAdministrationAudit(executor, resumed, 'auth.admin.recovery', 'partial', principal(configuration) ?? undefined)
        return resumed
        }
      }
      const committed = await readCommitted(executor, configuration)
      if ((committed?.authorityVersion ?? 0) !== candidate.committedVersion) administrationFailure()
      await insert(executor, 'AdministrationTransitions', {
        Id: candidate.id, TargetKey: candidate.targetKey, DesiredFingerprint: candidate.desiredFingerprint,
        PriorConfiguration: committed ? JSON.stringify(committed) : null, CandidateConfiguration: JSON.stringify(configuration),
        Phase: superseded ? 'rollback_pending' : candidate.phase, CommittedVersion: candidate.committedVersion, CandidateVersion: candidate.candidateVersion,
        LeaseOwner: candidate.leaseOwner, LeaseExpiresAt: candidate.leaseExpiresAt, FencingToken: candidate.fencingToken,
        SupersedesTransitionId: superseded?.id ?? null,
        ExternalOperations: '[]', PriorSqlAdministrator: candidate.priorSqlAdministrator ? JSON.stringify(candidate.priorSqlAdministrator) : null,
        GrantInventory: JSON.stringify(candidate.grantInventory), StartedAt: time.toISOString(), UpdatedAt: time.toISOString(),
        ActorId: candidate.actorId, CorrelationId: candidate.correlationId, FailureCode: null,
      })
      const staged = { ...candidate, priorConfiguration: committed ?? null,
        phase: superseded ? 'rollback_pending' as const : candidate.phase,
        fencingToken: candidate.fencingToken, externalOperations: [] }
      if (superseded) await appendAdministrationAudit(executor, { ...superseded, actorId: candidate.actorId,
        correlationId: candidate.correlationId }, 'auth.admin.transition.superseded', 'partial',
        principal(superseded.candidateConfiguration) ?? undefined, undefined, randomUUID(), {
          supersededByTransitionId: staged.id, supersedesTransitionId: superseded.id,
          fencingToken: staged.fencingToken, abandonedFencingToken: supersession!.abandonedFencingToken,
          committedVersion: staged.committedVersion, candidateVersion: staged.candidateVersion,
        })
      await appendAdministrationAudit(executor, staged, 'auth.admin.transition.checkpoint', 'partial', principal(configuration) ?? undefined)
      return staged
    })
  },

  async checkpoint(lease, phase, operations, now = () => new Date()) {
    await transaction(async executor => {
      const current = await requireLease(executor, lease, now())
      const committed = await readCommitted(executor, current.candidateConfiguration)
      const failedResume = current.phase === 'failed' && (phase === 'preflight'
        ? (committed?.authorityVersion ?? 0) === current.committedVersion
        : phase === 'retiring' && committed?.authorityVersion === current.candidateVersion
          && committed.committedTransitionId === current.id)
      // Only CAS can enter authority_committed; recovery cannot skip replacement verification.
      if (phase === 'authority_committed' || (phase !== current.phase && nextPhase[current.phase] !== phase
        && !(current.phase === 'retiring' && phase === 'rolled_back')
        && !failedResume && !['failed', 'rollback_pending'].includes(phase))) administrationFailure()
      for (const old of current.externalOperations) {
        const updated = operations.find(operation => operation.id === old.id)
        if (!updated || old.intentAt !== updated.intentAt || old.plane !== updated.plane
          || (old.result === 'verified' && JSON.stringify(old) !== JSON.stringify(updated))) administrationFailure()
      }
      for (const operation of operations) {
        if (operation.result !== 'pending' && !current.externalOperations.some(previous => previous.id === operation.id)) administrationFailure()
        if (operation.result === 'verified' && (!operation.completedAt || !operation.afterHash)) administrationFailure()
      }
      if (new Set(operations.map(operation => operation.id)).size !== operations.length
        || (['sql_switched', 'replacement_verified'].includes(phase)
          && !operations.some(operation => operation.plane === 'sqlAdministrator' && operation.result === 'verified'))
        || (phase === 'complete' && operations.some(operation => operation.result !== 'verified'))) administrationFailure()
      await administrationQuery(executor, `UPDATE ${T('AdministrationTransitions')}
        SET Phase=@phase,ExternalOperations=@operations,UpdatedAt=@now WHERE Id=@id AND FencingToken=@fence`, {
        phase, operations: JSON.stringify(operations), now: now().toISOString(), id: current.id, fence: lease.fencingToken,
      })
      await appendAdministrationAudit(executor, { ...current, phase }, 'auth.admin.transition.checkpoint', phase === 'complete' ? 'succeeded' : 'partial')
    })
  },

  async recordReceipt(lease, receipt, now = () => new Date()) {
    await transaction(async executor => {
      const current = await requireLease(executor, lease, now())
      const configuration = current.candidateConfiguration
      if (!['sql_switched', 'replacement_verified'].includes(current.phase) || receipt.transitionId !== current.id
        || !receipt.correlationId
        || receipt.candidateVersion !== current.candidateVersion || receipt.mode !== configuration.mode
        || receipt.principalObjectId !== principal(configuration) || receipt.tenantId !== configuration.tenantId
        || receipt.sqlTargetKey !== configuration.sqlTargetKey || receipt.sqlAdministratorObjectId !== principal(configuration)
        || !validReceiptInterval(receipt, now())) administrationFailure()
      const user = await administrationQuery(executor, `SELECT IsActive,AuthorizationVersion FROM ${lockedTable('Users')}
        WHERE AuthenticationProvider='entra' AND EntraTenantId=@tenant AND EntraObjectId=@actor`, {
        tenant: receipt.tenantId, actor: receipt.memberObjectId,
      })
      if (!user.recordset[0] || ![1, true].includes(user.recordset[0].IsActive)) administrationFailure('identity_disabled')
      if (receipt.verificationAuthorizationVersion !== undefined
        && Number(user.recordset[0].AuthorizationVersion) !== receipt.verificationAuthorizationVersion) administrationFailure()
      const committed = await readCommitted(executor, configuration)
      if ((committed?.authorityVersion ?? 0) !== current.committedVersion) administrationFailure()
      if (receipt.stack !== 'sql' && configuration.verificationRuntimes
        && (configuration.verificationRuntimes[receipt.stack] !== receipt.runtimeVersion
          || configuration.capabilityInventoryVersion !== receipt.capabilityInventoryVersion)) administrationFailure()
      if (receipt.verificationAuthorizationVersion !== undefined && configuration.mode === 'individual') {
        const bootstrap = await administrationQuery(executor, `SELECT Id FROM ${lockedTable('RoleAssignments')}
          WHERE TenantId=@tenant AND UserObjectId=@actor AND Source='bootstrap' AND Role='admin' AND Status='active'
          AND OrganizationId IS NULL AND DepartmentId IS NULL AND RoleGroupMappingId IS NULL AND ManagedTransitionId=@transition`,
          { tenant: receipt.tenantId, actor: receipt.memberObjectId, transition: current.id })
        if (!bootstrap.recordset[0]) administrationFailure('assignment_missing')
      }
      await appendAdministrationAudit(executor, { ...current, actorId: receipt.memberObjectId, correlationId: receipt.correlationId },
        'auth.admin.transition.checkpoint', 'partial',
        receipt.principalObjectId, receipt.memberObjectId, receipt.auditEventId)
      await insert(executor, 'VerificationReceipts', {
        Id: receipt.receiptId, TransitionId: receipt.transitionId, CandidateVersion: receipt.candidateVersion,
        Mode: receipt.mode, PrincipalObjectId: receipt.principalObjectId, TenantId: receipt.tenantId, MemberObjectId: receipt.memberObjectId,
        CollectionStartedAt: receipt.collectionStartedAt, CollectedAt: receipt.collectedAt, EvidenceExpiresAt: receipt.evidenceExpiresAt,
        Complete: true, CompositionValidated: true, AccountEnabled: true, UserType: 'Member', IsActive: true,
        Stack: receipt.stack, RuntimeVersion: receipt.runtimeVersion, CapabilityInventoryVersion: receipt.capabilityInventoryVersion,
        CapabilityInventoryPassed: true, SqlTargetKey: receipt.sqlTargetKey, SqlAdministratorObjectId: receipt.sqlAdministratorObjectId,
        SqlBootstrapPassed: receipt.stack === 'sql', VerifiedAt: receipt.verifiedAt, ExpiresAt: receipt.expiresAt,
        AuditEventId: receipt.auditEventId, CorrelationId: receipt.correlationId,
      })
    })
  },

  async recordProvenance(lease, grant, now = () => new Date()) {
    await transaction(async executor => {
      const current = await requireLease(executor, lease, now())
      if (![grant.originatingTransitionId, grant.adoptingTransitionId, grant.retiringTransitionId].includes(current.id)) administrationFailure()
      if (!['deployment', 'application', 'independent'].includes(grant.managementSource)
        || (grant.managementSource === 'independent' && grant.retiringTransitionId)) administrationFailure()
      if (![grant.id, grant.principalObjectId, grant.resource, grant.permission].every(value => typeof value === 'string' && value.trim()))
        administrationFailure()
      let before: Record<string, unknown>, after: Record<string, unknown>
      try { before = JSON.parse(grant.beforeState); after = JSON.parse(grant.afterState) }
      catch { administrationFailure() }
      if (!before || !after || Array.isArray(before) || Array.isArray(after)
        || typeof before !== 'object' || typeof after !== 'object') administrationFailure()
      // Independent observations may be retained without claiming tool ownership.
      // Taking ownership or retiring a SQL grant needs the exact immutable envelope.
      if (grant.managementSource !== 'independent' || grant.retiringTransitionId) {
        if (before.principalObjectId !== grant.principalObjectId || (before.principalSid ?? null) !== grant.principalSid
          || before.resource !== grant.resource || before.permission !== grant.permission
          || before.managementSource !== grant.managementSource || before.transitionId !== current.id
          || after.principalObjectId !== grant.principalObjectId || (after.principalSid ?? null) !== grant.principalSid
          || after.resource !== grant.resource || after.permission !== grant.permission
          || after.managementSource !== grant.managementSource || after.transitionId !== current.id
          || (grant.adoptingTransitionId && (!before.reviewReference || !before.reviewedBy || !before.reviewedBeforeHash)))
          administrationFailure()
      }
      const existing = await administrationQuery(executor, `SELECT Id FROM ${lockedTable('ManagedGrantProvenance')} WHERE Id=@id`, { id: grant.id })
      if (existing.recordset[0]) administrationFailure()
      const values: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(grant)) values[key[0].toUpperCase() + key.slice(1)] = value
      await insert(executor, 'ManagedGrantProvenance', values)
      await appendAdministrationAudit(executor, current, 'auth.admin.transition.checkpoint', 'partial', grant.principalObjectId)
    })
  },

  async tryCommit(request, now = () => new Date()) {
    return transaction(async executor => {
      const current = await requireLease(executor, request.lease, now())
      if (current.phase !== 'replacement_verified') administrationFailure()
      const configuration = current.candidateConfiguration
      if (request.proof.mode !== configuration.mode) administrationFailure()
      if (request.proof.mode === 'group') {
        requireCurrentGroupEvidence(request.proof.evidence, configuration, request.memberObjectId, now())
      } else {
        const proof = request.proof
        const start = Date.parse(proof.collectionStartedAt)
        const expiry = Date.parse(proof.expiresAt)
        if (proof.tenantId !== configuration.tenantId || proof.objectId !== configuration.legacyIndividualObjectId
          || proof.objectId !== request.memberObjectId || proof.accountEnabled !== true || proof.userType !== 'Member'
          || !proof.directAdminRoleBinding || !proof.adminClaim || !Number.isFinite(start) || !Number.isFinite(expiry)
          || start > now().getTime() || expiry <= now().getTime() || expiry > start + 300_000) administrationFailure()
        const bootstrap = await administrationQuery(executor, `SELECT Id FROM ${lockedTable('RoleAssignments')}
          WHERE Id=@id AND TenantId=@tenant AND UserObjectId=@actor AND Role='admin'
          AND Source='bootstrap' AND Status='active' AND ManagedTransitionId=@transition
          AND RoleGroupMappingId IS NULL AND OrganizationId IS NULL AND DepartmentId IS NULL`, {
          id: proof.bootstrapAssignmentId, tenant: configuration.tenantId, actor: request.memberObjectId, transition: current.id,
        })
        if (!bootstrap.recordset[0]) administrationFailure()
      }
      const actor = await administrationQuery(executor, `SELECT Id,IsActive FROM ${lockedTable('Users')}
        WHERE AuthenticationProvider='entra' AND EntraTenantId=@tenant AND EntraObjectId=@actor`, {
        tenant: configuration.tenantId, actor: request.memberObjectId,
      })
      if (!actor.recordset[0] || ![true, 1].includes(actor.recordset[0].IsActive)) administrationFailure('identity_disabled')
      const context = await administrationQuery(executor, `SELECT d.Id FROM ${lockedTable('Departments', 'd')}
        JOIN ${lockedTable('Organizations', 'o')} ON o.Id=d.OrganizationId
        WHERE d.Id=@department AND d.OrganizationId=@organization AND d.Status='active' AND o.Status='active'`, {
        department: configuration.initialDepartmentId, organization: configuration.initialOrganizationId,
      })
      if (!context.recordset[0]) administrationFailure()
      if (configuration.mode === 'group') {
        const mapping = await administrationQuery(executor, `SELECT Id FROM ${lockedTable('RoleGroupMappings')}
          WHERE Id=@id AND TenantId=@tenant AND GroupObjectId=@group AND Role='admin'
          AND Purpose='system_admin' AND Enabled=1 AND OrganizationId IS NULL AND DepartmentId IS NULL`, {
          id: configuration.systemRoleGroupMappingId, tenant: configuration.tenantId, group: configuration.groupObjectId,
        })
        if (!mapping.recordset[0]) administrationFailure()
      }
      const required = Object.entries(request.requiredRuntimes)
      if (!required.length || required.some(([stack, version]) => !['stack-a', 'stack-b'].includes(stack) || !version)
        || !request.capabilityInventoryVersion) administrationFailure()
      if (!configuration.verificationRuntimes
        || (Object.keys(configuration.verificationRuntimes).length !== required.length
          || required.some(([stack, version]) =>
            configuration.verificationRuntimes?.[stack as 'stack-a' | 'stack-b'] !== version)
          || configuration.capabilityInventoryVersion !== request.capabilityInventoryVersion)) administrationFailure()
      const receipts = await administrationQuery(executor, `SELECT * FROM ${lockedTable('VerificationReceipts')}
        WHERE TransitionId=@transition AND CandidateVersion=@version AND MemberObjectId=@actor`, {
        transition: current.id, version: current.candidateVersion, actor: request.memberObjectId,
      })
      const matching = receipts.recordset.filter(row => row.Mode === configuration.mode && row.PrincipalObjectId === principal(configuration)
        && row.TenantId === configuration.tenantId && row.SqlTargetKey === configuration.sqlTargetKey
        && row.SqlAdministratorObjectId === principal(configuration) && Date.parse(iso(row.ExpiresAt)) > now().getTime()
        && row.CapabilityInventoryVersion === request.capabilityInventoryVersion
        && [row.Complete, row.CompositionValidated, row.AccountEnabled, row.IsActive,
          row.CapabilityInventoryPassed].every(value => value === true || value === 1)
        && (row.Stack === 'sql' ? [true, 1].includes(row.SqlBootstrapPassed) : [false, 0].includes(row.SqlBootstrapPassed))
        && row.UserType === 'Member'
        && validReceiptInterval({
          collectionStartedAt: iso(row.CollectionStartedAt), collectedAt: iso(row.CollectedAt),
          verifiedAt: iso(row.VerifiedAt), expiresAt: iso(row.ExpiresAt), evidenceExpiresAt: iso(row.EvidenceExpiresAt),
          stack: row.Stack, runtimeVersion: row.RuntimeVersion, capabilityInventoryVersion: row.CapabilityInventoryVersion,
          auditEventId: row.AuditEventId,
        } as VerificationReceipt, now()))
      if (!matching.some(row => row.Stack === 'sql') || required.some(([stack, version]) =>
        !matching.some(row => row.Stack === stack && row.RuntimeVersion === version))) administrationFailure()
      for (const receipt of matching) {
        const audit = await administrationQuery(executor, `SELECT Id FROM ${T('ProcessingEvents')}
          WHERE Id=@id AND EntityId=@transition AND CorrelationId=@correlation`, {
          id: receipt.AuditEventId, transition: current.id, correlation: receipt.CorrelationId,
        })
        if (!audit.recordset[0]) administrationFailure()
      }
      const committed = await readCommitted(executor, configuration)
      if ((committed?.authorityVersion ?? 0) !== current.committedVersion) administrationFailure()
      if (configuration.authorityVersion !== current.candidateVersion) administrationFailure()
      const values = {
        EnvironmentKey: configuration.environmentKey, TenantId: configuration.tenantId, SqlTargetKey: configuration.sqlTargetKey,
        Mode: configuration.mode, GroupObjectId: configuration.groupObjectId, LegacyIndividualObjectId: configuration.legacyIndividualObjectId,
        SystemRoleGroupMappingId: configuration.systemRoleGroupMappingId, InitialOrganizationId: configuration.initialOrganizationId,
        InitialDepartmentId: configuration.initialDepartmentId, AuthorityVersion: current.candidateVersion,
        CommittedTransitionId: current.id, CommittedAt: now().toISOString(), CommittedBy: request.memberObjectId,
      }
      if (committed) {
        const result = await administrationQuery(executor, `UPDATE ${T('SystemAdministrationConfigurations')}
          SET ${Object.keys(values).map(key => `${key}=@${key}`).join(',')}
          WHERE Id=@id AND AuthorityVersion=@expected`, { ...values, id: committed.id, expected: current.committedVersion })
        if (result.rowsAffected?.[0] !== 1) administrationFailure()
      } else {
        await insert(executor, 'SystemAdministrationConfigurations', { Id: configuration.id, ...values })
      }
      const phase = 'authority_committed' as const
      await administrationQuery(executor, `UPDATE ${T('AdministrationTransitions')} SET Phase=@phase,UpdatedAt=@now
        WHERE Id=@id AND FencingToken=@fence`, {
        phase, now: now().toISOString(), id: current.id, fence: request.lease.fencingToken,
      })
      await appendAdministrationAudit(executor, { ...current, phase }, 'auth.admin.configuration.changed',
        'succeeded', principal(configuration) ?? undefined, request.memberObjectId)
      return { ...configuration, id: committed?.id ?? configuration.id, committedTransitionId: current.id,
        committedAt: values.CommittedAt, committedBy: values.CommittedBy }
    })
  },
}
