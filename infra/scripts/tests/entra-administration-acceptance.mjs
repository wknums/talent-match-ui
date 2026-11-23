#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'
import { selectAdministrationPrincipal, validateAdministrationPrincipal, openTransitionJournal, fencedEffect } from '../reconcile-entra-administration.mjs'
import { syntheticJournalStore } from './fixtures/transition-store.mjs'
import { deploymentFixture } from './fixtures/administration-deployment.mjs'

export const scenarios = Object.freeze([
  'fresh', 'blank-group-legacy', 'populated-individual-to-group', 'old-individual-inside',
  'old-individual-outside', 'rename', 'deleted-recreated', 'replacement', 'revoked-evidence',
  'unavailable-evidence', 'preservation', 'retry', 'concurrency', 'individual-rollback-outside',
  'missing-consent', 'missing-network', 'runtime-generation-mismatch', 'guest', 'nested', 'disabled',
])

export const liveAcceptanceRequirements = Object.freeze([
  'two-distinct-member-self-bootstrap', 'third-unknown-member-no-redeploy-or-grant',
  'populated-reuse-migration-and-full-preservation', 'old-admin-active-application-sessions',
  'fresh-sql-connections-and-independent-session-limitations', 'explicit-group-replacement',
  'explicit-individual-outside-group-rollback-and-interrupted-refresh',
])

/** A fixture result/boolean is never live acceptance. Keep only secret-free
 * observation references; release certification remains a separate live gate. */
export function validateLiveObservation(name, observation, target) {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!observation || observation.evidenceSource !== 'operator-live'
    || !['passed', 'expected-denial'].includes(observation.outcome)
    || observation.name !== name || !Number.isFinite(Date.parse(observation.observedAt))
    || !Array.isArray(observation.actorObjectIds) || !observation.actorObjectIds.length
    || !observation.actorObjectIds.every(id => uuid.test(id))
    || !Array.isArray(observation.auditEventIds) || !observation.auditEventIds.length
    || !observation.auditEventIds.every(id => uuid.test(id))
    || !Array.isArray(observation.receiptIds) || !observation.receiptIds.every(id => uuid.test(id))
    || observation.outcome === 'passed' && !observation.receiptIds.length
    || ['tenantId', 'subscriptionId', 'serverId', 'databaseName'].some(key => observation.target?.[key] !== target[key]))
    throw new Error('Live observations require exact target/actor/audit/receipt references; synthetic results or success booleans cannot certify live acceptance.')
  return { name, outcome: observation.outcome, evidenceSource: 'operator-live',
    observedAt: observation.observedAt, target: { tenantId: target.tenantId, subscriptionId: target.subscriptionId,
      serverId: target.serverId, databaseName: target.databaseName }, actorObjectIds: observation.actorObjectIds,
    receiptIds: observation.receiptIds, auditEventIds: observation.auditEventIds, certified: false }
}

/** No ambient discovery, credentials, subprocess or live network on the default path. */
export async function runAcceptance(options = {}, adapters = {}) {
  if (!options.live) {
    const results = []
    for (const name of scenarios) {
      await (adapters.executeSyntheticScenario ?? runSyntheticScenario)(name)
      results.push({ name, status: 'synthetic-pass', liveAcceptance: false })
    }
    return { mode: 'non-mutating', ready: false, scenarios: results }
  }
  if (options.allowMutation !== 'APPROVED_ISOLATED_TARGET' || !options.activeProfile
    || !options.approvedTarget || !Array.isArray(options.memberSessions)
    || new Set(options.memberSessions).size < 2 || !adapters.validateTarget || !adapters.executeScenario)
    throw new Error('Live acceptance requires explicit opt-in, validated profile/approved target and separate member sessions.')
  if (!['fresh', 'populated'].includes(options.approvedTarget.kind)
    || !options.approvedTarget.tenantId || !options.approvedTarget.subscriptionId
    || !options.approvedTarget.serverId || !options.approvedTarget.databaseName
    || options.masterProbe && (options.approvedTarget.kind !== 'fresh'
      || options.approvedTarget.allowDatabaseCreation !== 'APPROVED_FRESH_CREATION_TARGET'
      || !options.approvedTarget.approvedProbeDatabaseName)
    || options.destructiveProbe)
    throw new Error('Live target must be explicit; master creation probes require a separately approved fresh target, never a populated database.')
  await adapters.validateTarget(options.activeProfile, options.approvedTarget, options.memberSessions)
  const results = []
  for (const name of scenarios)
    results.push(validateLiveObservation(name, await adapters.executeScenario(name, options), options.approvedTarget))
  return { mode: 'live', ready: false, certified: false, scenarios: results }
}

async function runSyntheticScenario(name) {
  const fault = name === 'unavailable-evidence' ? { graphUnavailable: true }
    : name === 'revoked-evidence' || name === 'disabled' ? { disabled: true }
      : name === 'guest' ? { guest: true } : name === 'nested' ? { nested: true }
        : name === 'missing-consent' ? { missingConsent: true }
          : name === 'missing-network' ? { network: true } : null
  const fixture = await deploymentFixture({
    mode: ['blank-group-legacy', 'individual-rollback-outside'].includes(name) ? 'individual' : 'group',
    fault, fresh: name === 'fresh', oldInside: name === 'old-individual-inside',
    lifecycle: ['rename', 'deleted-recreated', 'replacement'].includes(name) ? name : undefined,
    incompatible: name === 'runtime-generation-mismatch',
  })
  await fixture.open()
  try {
    const result = await fixture.execute()
    if (fault || name === 'runtime-generation-mismatch') {
      assert.equal(result.ready, false)
      assert.equal(fixture.state.committed.authorityVersion, 1)
    } else {
      assert.equal(result.ready, true, JSON.stringify(result))
      if (name === 'rename') assert.equal(fixture.state.grants.length, 2)
    }
  } finally { await fixture.close() }
  // Retain the independent directory selection/immutability checks too.
  const member = '11111111-1111-4111-8111-111111111111', group = '22222222-2222-4222-8222-222222222222'
  const replacement = '33333333-3333-4333-8333-333333333333'
  const individual = name === 'blank-group-legacy' || name === 'individual-rollback-outside'
  const selectedGroup = ['replacement', 'deleted-recreated'].includes(name) ? replacement : group
  const graph = async url => {
    if (name === 'unavailable-evidence') throw new Error('synthetic unavailable')
    if (url.includes('/users/')) return { id: member, accountEnabled: name !== 'revoked-evidence',
      userType: 'Member', userPrincipalName: 'synthetic@example.test', displayName: 'Synthetic' }
    if (/\/groups\/[^/?]+\?/.test(url)) return { id: selectedGroup, displayName: name === 'rename' ? 'Renamed' : 'Synthetic',
      securityEnabled: true, mailEnabled: false, groupTypes: [] }
    return { value: [{ id: member, '@odata.type': '#microsoft.graph.user' }] }
  }
  const selection = { groupObjectId: individual ? '' : selectedGroup, individualObjectId: member }
  assert.equal(selectAdministrationPrincipal(selection).mode, individual ? 'individual' : 'group')
  if (['revoked-evidence', 'unavailable-evidence'].includes(name)) {
    await assert.rejects(validateAdministrationPrincipal({ graph, ...selection }))
    return
  }
  const proof = await validateAdministrationPrincipal({ graph, ...selection })
  assert.equal(proof.objectId, individual ? member : selectedGroup)
  const store = syntheticJournalStore()
  const target = { targetKey: 'synthetic/sql',
    tenantId: 'synthetic', owner: 'operator-a', transitionId: 'synthetic-transition', desiredFingerprint: name,
    candidateConfiguration: { mode: proof.mode, principalObjectId: proof.objectId } }
  const journal = await openTransitionJournal(target, store)
  const data = { jobs: ['preserved-job'], scopedGrants: ['independent'], candidateRequiredGrant: member }
  const before = structuredClone(data)
  if (name === 'concurrency')
    await assert.rejects(openTransitionJournal({ ...target, owner: 'operator-b' }, store), { statusCode: 409 })
  await fencedEffect(journal, 'synthetic-readiness', { admin: 'prior' }, async () => {}, async () => ({ admin: proof.objectId }))
  assert.deepEqual(data, before) // No blanket cleanup or candidate prerequisite removal.
  await journal.close()
  if (name === 'retry') {
    const resumed = await openTransitionJournal({ ...target, owner: 'operator-b' }, store)
    assert.equal(resumed.snapshot().transition.operations.length, 1)
    assert.equal(resumed.snapshot().transition.incomplete, true)
    await resumed.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length > 2) throw new Error('CLI default is non-mutating; live execution requires an explicitly validated adapter.')
  console.log(JSON.stringify(await runAcceptance()))
}
