import { randomUUID } from 'node:crypto'
import type { CandidateVerificationReceipt, DirectoryAdministrationEvidence, VerificationReceipt } from '../../src/types/index.js'
import type { AdministrationRepository, AdministrationTarget } from '../storage/types.js'
import { administrationFailure, requireCurrentGroupEvidence } from '../storage/repos/administration-repo.js'
import { createAuthorizationResolver, AuthorizationError, type AuthorizationRepositories, type AuthorizationResolverOptions } from './authorization.js'
import type { NormalizedEntraClaims } from './entra-token.js'

export const candidateRuntimeVersion = 'administration-candidate-v1'
export const capabilityInventoryVersion = 'admin-capabilities-v1'
export interface CandidateVerificationRequest { transitionId: string; candidateVersion: number }
type Repositories = AuthorizationRepositories & { administration: AdministrationRepository }
type Options = { target: AdministrationTarget; directory: NonNullable<AuthorizationResolverOptions['directory']>;
  runtimeVersion: string; capabilityInventoryVersion: string; now?: () => Date }

/** Candidate-only evaluation. No mutation of committed configuration or business authorization. */
export function createAdministrationTransitionVerifier(repositories: Repositories, options: Options) {
  const now = options.now ?? (() => new Date())
  return {
    async verify(request: CandidateVerificationRequest, claims: NormalizedEntraClaims, correlationId: string): Promise<CandidateVerificationReceipt> {
      const transition = await repositories.administration.getTransition(request.transitionId)
      const configuration = transition?.candidateConfiguration
      if (!transition || transition.supersededByTransitionId || !configuration || !['sql_switched', 'replacement_verified'].includes(transition.phase)
        || transition.candidateVersion !== request.candidateVersion || configuration.authorityVersion !== request.candidateVersion
        || Date.parse(transition.leaseExpiresAt) <= now().getTime()
        || configuration.environmentKey !== options.target.environmentKey || configuration.tenantId !== options.target.tenantId
        || configuration.sqlTargetKey !== options.target.sqlTargetKey || claims.tenantId !== configuration.tenantId
        || (configuration.mode === 'group' ? !configuration.groupObjectId || configuration.legacyIndividualObjectId !== null
            || !configuration.systemRoleGroupMappingId
          : configuration.mode !== 'individual' || configuration.groupObjectId !== null
            || configuration.systemRoleGroupMappingId !== null || !configuration.legacyIndividualObjectId)
        || configuration.verificationRuntimes?.['stack-a'] !== options.runtimeVersion
        || configuration.capabilityInventoryVersion !== options.capabilityInventoryVersion) administrationFailure()
      const committed = await repositories.administration.getCommitted(options.target)
      if ((committed?.authorityVersion ?? 0) !== transition.committedVersion) administrationFailure()
      const priorUser = await repositories.users.getByEntraIdentity(claims.tenantId, claims.objectId)
      if (priorUser?.isActive === false) throw new AuthorizationError('identity_disabled')
      let group: DirectoryAdministrationEvidence | undefined
      let individual: Awaited<ReturnType<Options['directory']['getIndividualEvidence']>> | undefined
      if (configuration.mode === 'group') {
        group = await options.directory.getGroupEvidence({ tenantId: claims.tenantId, groupObjectId: configuration.groupObjectId!,
          actorObjectId: claims.objectId, authorityVersion: transition.candidateVersion,
          authorizationVersion: priorUser?.authorizationVersion ?? 0, forceRefresh: true })
        requireCurrentGroupEvidence(group, configuration, claims.objectId, now())
      } else if (configuration.mode === 'individual') {
        if (configuration.groupObjectId || configuration.legacyIndividualObjectId !== claims.objectId)
          throw new AuthorizationError('assignment_missing')
        individual = await options.directory.getIndividualEvidence({ tenantId: claims.tenantId, objectId: claims.objectId,
          authorityVersion: transition.candidateVersion, forceRefresh: true })
        const [start, collected, expires] = [individual.collectionStartedAt, individual.collectedAt, individual.expiresAt].map(Date.parse)
        if (individual.accountEnabled !== true || individual.userType !== 'Member' || individual.directAdminRoleBinding !== true
          || individual.tenantId !== claims.tenantId || individual.objectId !== claims.objectId
          || individual.authorityVersion !== transition.candidateVersion || ![start, collected, expires].every(Number.isFinite)
          || start > collected || collected > now().getTime() || expires <= now().getTime() || expires > start + 300_000)
          throw new AuthorizationError('group_evidence_unavailable')
        if (!claims.roles.includes('admin')) throw new AuthorizationError('role_missing')
        const assignments = await repositories.roleAssignments.getActiveForIdentity(claims.tenantId, claims.objectId)
        if (!assignments.some(row => row.status === 'active' && row.source === 'bootstrap' && row.role === 'admin'
          && row.userId === priorUser?.userId && row.tenantId === claims.tenantId && row.userObjectId === claims.objectId
          && !row.organizationId && !row.departmentId && !row.roleGroupMappingId && row.managedTransitionId === transition.id))
          throw new AuthorizationError('assignment_missing')
      } else administrationFailure()
      // Reuse the production resolver/capability projection, replacing only its private configuration read.
      // Context convergence is explicitly bound to a live pending transition at the transaction boundary.
      const resolver = createAuthorizationResolver({ ...repositories,
        administration: { ...repositories.administration, getCommitted: async () => configuration },
        accessManagement: repositories.accessManagement ? {
          convergeSystemAdministratorContext: (context, clock) => repositories.accessManagement!
            .convergeSystemAdministratorContext({ ...context, candidateTransitionId: transition.id }, clock),
        } : undefined,
      }, { now, administrationTarget: options.target, requireCommittedConfiguration: true,
        bootstrapObjectId: configuration.legacyIndividualObjectId ?? undefined, directory: {
          getGroupEvidence: async () => group!,
          getIndividualEvidence: async () => individual!,
          getUserEvidence: request => options.directory.getUserEvidence(request),
        } })
      const context = await resolver.resolve(claims, correlationId)
      if (context.globalRole !== 'admin' || !context.memberships.some(membership =>
        membership.organizationId === configuration.initialOrganizationId
        && membership.departments.some(department => department.departmentId === configuration.initialDepartmentId)))
        throw new AuthorizationError('membership_missing')
      const evidence = group ?? individual!
      const receipt: VerificationReceipt = {
        receiptId: randomUUID(), transitionId: transition.id, candidateVersion: transition.candidateVersion,
        mode: configuration.mode, principalObjectId: (configuration.groupObjectId ?? configuration.legacyIndividualObjectId)!,
        tenantId: claims.tenantId, memberObjectId: claims.objectId, stack: 'stack-a',
        runtimeVersion: options.runtimeVersion, capabilityInventoryVersion: options.capabilityInventoryVersion,
        sqlTargetKey: configuration.sqlTargetKey, sqlAdministratorObjectId: (configuration.groupObjectId ?? configuration.legacyIndividualObjectId)!,
        collectionStartedAt: evidence.collectionStartedAt, collectedAt: evidence.collectedAt, evidenceExpiresAt: evidence.expiresAt,
        verifiedAt: now().toISOString(), expiresAt: evidence.expiresAt, auditEventId: randomUUID(), correlationId,
        verificationAuthorizationVersion: context.authorizationVersion,
      }
      await repositories.administration.recordReceipt({ transitionId: transition.id, owner: transition.leaseOwner,
        fencingToken: transition.fencingToken }, receipt, now)
      return { receiptId: receipt.receiptId, transitionId: receipt.transitionId, candidateVersion: receipt.candidateVersion,
        memberObjectId: receipt.memberObjectId, stack: 'stack-a', runtimeVersion: receipt.runtimeVersion,
        capabilityInventoryVersion: receipt.capabilityInventoryVersion, verifiedAt: receipt.verifiedAt,
        expiresAt: receipt.expiresAt, correlationId: receipt.correlationId, productionAuthorityGranted: false }
    },
  }
}
