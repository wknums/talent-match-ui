import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as transition from '../reconcile-entra-administration.mjs'
import { syntheticJournalStore } from './fixtures/transition-store.mjs'
import { runAcceptance, scenarios, validateLiveObservation } from './entra-administration-acceptance.mjs'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deploymentFixture } from './fixtures/administration-deployment.mjs'
import { readWorkloadSqlAccess, workloadPrincipalSid } from '../bootstrap-sql-entra-users.mjs'
import { startTransitionStore } from './fixtures/transition-http-store.mjs'

const candidate = { tenantId: 'tenant', authorityVersion: 3, mode: 'individual', legacyIndividualObjectId: 'individual' }
const options = { targetKey: 'environment/sql', tenantId: 'tenant', owner: 'operator-a', transitionId: 'transition',
  desiredFingerprint: 'same-desired', candidateConfiguration: candidate }

test('durable cross-host journal must exist before any effect', () => {
  assert.equal(typeof transition.openTransitionJournal, 'function',
    'Missing protected journal with service-enforced exclusive lease and atomic conditional replacement')
})

test('service-exclusive acquisition, durable atomic replacement and monotonically fenced resume', async () => {
  const store = syntheticJournalStore()
  const first = await transition.openTransitionJournal(options, store)
  await assert.rejects(transition.openTransitionJournal({ ...options, owner: 'other-host' }, store), { statusCode: 409 })
  await transition.fencedEffect(first, 'sql-switch', { id: 'old' }, async () => {}, async () => ({ id: 'new' }))
  const saved = store.contents()
  assert.equal(saved.transition.operations[0].result, 'verified')
  assert.equal(saved.transition.operations[0].before.id, 'old')
  store.advance(61_000) // crashed owner cannot renew or checkpoint
  const second = await transition.openTransitionJournal({ ...options, owner: 'other-host' }, store)
  assert.equal(second.fencingToken, first.fencingToken + 1)
  await assert.rejects(first.assertLease(), { code: 'transition_fence_expired' })
  await second.close()
})

for (const operation of ['directory-prepare', 'restore-individual-bootstrap', 'deploy-stack-a', 'deploy-stack-b',
  'sql-switch', 'verify-stack-a', 'verify-stack-b', 'authority-cas', 'retire-app-grant', 'retire-sql-grant', 'final-readback']) {
  for (const boundary of ['before-effect', 'after-effect', 'before-checkpoint', 'after-checkpoint']) {
    test(`interrupted ${operation} at ${boundary} retains truthful durable state and reconciles under a fresh fence`, async () => {
      const store = syntheticJournalStore()
      const journal = await transition.openTransitionJournal(options, store)
      let actual = 'old'
      const crash = () => { throw Object.assign(new Error('injected crash'), { code: 'injected' }) }
      const fence = { ...journal,
        assertLease: async () => { await journal.assertLease() },
        recordIntent: async intent => {
          const id = await journal.recordIntent(intent)
          if (boundary === 'before-effect') crash()
          return id
        },
        checkpoint: async checkpoint => {
          if (boundary === 'before-checkpoint') crash()
          await journal.checkpoint(checkpoint)
          if (boundary === 'after-checkpoint') crash()
        },
      }
      await assert.rejects(transition.fencedEffect(fence, operation, { id: 'old' }, async () => {
        actual = 'new'; if (boundary === 'after-effect') crash()
      }, async () => ({ id: actual })), { code: 'injected' })
      assert.equal(store.contents().transition.operations.length, 1)
      if (boundary !== 'after-checkpoint') assert.equal(store.contents().transition.operations[0].result, 'pending')
      await journal.close()
      const resumed = await transition.openTransitionJournal({ ...options, owner: 'other-host' }, store)
      const pending = resumed.snapshot().transition.operations.find(item => item.result === 'pending')
      if (pending) {
        await assert.rejects(resumed.recordIntent({ operation, before: {}, beforeHash: 'untrusted' }),
          { code: 'operation_reconciliation_required' })
        await resumed.reconcilePending(pending.id, async () => ({ id: actual }),
          async (_intent, current) => current.id === 'new' ? 'applied' : 'not-applied')
      }
      const saved = resumed.snapshot().transition.operations[0]
      assert.equal(saved.result, actual === 'new' ? 'verified' : 'not-applied')
      assert.equal(resumed.snapshot().transition.incomplete, true)
      await resumed.close()
    })
  }
}

test('missing SQL coordinates, changed candidates, credentials and ambiguous read-back stop before effects', async () => {
  await assert.rejects(transition.openTransitionJournal(options),
    { code: 'configuration_invalid' })
  const store = syntheticJournalStore(), journal = await transition.openTransitionJournal(options, store)
  await assert.rejects(journal.recordIntent({ operation: 'unsafe', before: { accessToken: 'synthetic' } }),
    { code: 'journal_unsafe_payload' })
  const intent = await journal.recordIntent({ operation: 'switch', before: { id: 'old' } })
  await assert.rejects(journal.reconcilePending(intent, async () => ({ id: 'unknown' }), async () => 'ambiguous'),
    { code: 'external_readback_pending' })
  await journal.close()
  await assert.rejects(transition.openTransitionJournal({ ...options, candidateConfiguration: { ...candidate, mode: 'group' } }, store),
    { code: 'journal_candidate_conflict' })
})

test('partial consent readback remains pending and is never blindly replayed', async () => {
  const store = syntheticJournalStore(), journal = await transition.openTransitionJournal(options, store)
  let actual = { grants: 0 }, writes = 0
  const read = async () => structuredClone(actual)
  const matches = value => value.grants === 3
  const change = async () => { writes++; actual = { grants: 1 } }
  try {
    await assert.rejects(transition.recoverableAdministrationEffect(journal, 'runtime.consent', read, matches, change),
      { code: 'external_readback_pending' })
    assert.equal(journal.snapshot().transition.operations[0].result, 'pending')
    await assert.rejects(transition.recoverableAdministrationEffect(journal, 'runtime.consent', read, matches, change),
      { code: 'external_readback_pending' })
    assert.equal(writes, 1)
    actual = { grants: 3 }
    await transition.recoverableAdministrationEffect(journal, 'runtime.consent', read, matches, change)
    assert.equal(journal.snapshot().transition.operations[0].result, 'verified')
    assert.equal(writes, 1)
  } finally { await journal.close() }
})

test('acceptance defaults never discover or mutate a real environment; explicit live prerequisites fail closed', async () => {
  const result = await runAcceptance()
  assert.equal(result.ready, false)
  assert.equal(result.scenarios.length, scenarios.length)
  await assert.rejects(runAcceptance({ live: true }), /explicit opt-in/)
  assert.throws(() => validateLiveObservation('fresh', { status: 'synthetic-pass', liveAcceptance: false }, {}), /synthetic results/)
  assert.throws(() => validateLiveObservation('fresh', true, {}), /success booleans/)
})

test('immutable before-images block unknown SQL ownership; reviewed classification never drops required/independent grants', async () => {
  const store = syntheticJournalStore(), journal = await transition.openTransitionJournal({
    ...options, candidateConfiguration: { ...candidate, legacyIndividualObjectId: 'new-id' } }, store)
  const rows = [
    { id: 'principal-id/role-id', plane: 'sql', principalObjectId: 'old-id', principalSid: '0x0011',
      resource: 'sql', permission: 'db_owner' },
    { id: 'current-role', plane: 'sql', principalObjectId: 'new-id', principalSid: '0x2233',
      resource: 'sql', permission: 'db_owner', managementSource: 'deployment' },
    { id: 'independent-role', plane: 'sql', principalObjectId: 'independent-id', principalSid: '0x4455',
      resource: 'sql', permission: 'db_datareader', managementSource: 'independent' },
  ]
  const inventory = await transition.inventoryAdministrationGrants({ journal, readInventory: async () => rows })
  assert.equal(transition.grantRetirementDisposition(journal.snapshot(), rows[0].id, 'sql'), 'blocked-ownership-review')
  await assert.rejects(transition.inventoryAdministrationGrants({ journal, readInventory: async () => rows.map(row => ({ ...row, permission: 'other' })) }),
    { code: 'grant_inventory_changed' })
  const review = { journal, inventoryId: rows[0].id, plane: 'sql', managementSource: 'deployment',
    reviewedBeforeHash: inventory[0].beforeHash, reviewReference: 'reviewed-synthetic-ticket',
    reviewerObjectId: '11111111-1111-4111-8111-111111111111', approval: 'REVIEWED_EXACT_GRANT' }
  await assert.rejects(transition.classifyAdministrationGrant({ ...review, reviewedBeforeHash: 'wrong' }), { code: 'grant_classification_conflict' })
  await transition.classifyAdministrationGrant(review)
  assert.equal(transition.grantRetirementDisposition(journal.snapshot(), rows[0].id, 'sql'), 'eligible-for-reviewed-retirement')
  assert.equal(transition.grantRetirementDisposition(journal.snapshot(), rows[1].id, 'sql', [rows[1]]), 'preserve-required')
  assert.equal(transition.grantRetirementDisposition(journal.snapshot(), rows[1].id, 'sql'), 'preserve-required')
  assert.equal(transition.grantRetirementDisposition(journal.snapshot(), rows[2].id, 'sql'), 'preserve-independent')
  await assert.rejects(transition.classifyAdministrationGrant(review), { code: 'grant_classification_conflict' })
  assert.equal(journal.snapshot().transition.beforeImages[0].managementSource, 'unknown')
  await journal.close()
})

test('new independent SQL grants append observations for reviewed classification, preserve principals, and invalidate retired-grant ownership epochs', async () => {
  const store = syntheticJournalStore(), journal = await transition.openTransitionJournal(options, store)
  let actual = [
    { id: '17/-1/external_principal', plane: 'sql', principalObjectId: 'old', principalSid: '0x0011',
      resource: 'sql', permission: 'external_principal', managementSource: 'deployment' },
    { id: '17/role/db_owner', plane: 'sql', principalObjectId: 'old', principalSid: '0x0011',
      resource: 'sql', permission: 'db_owner', managementSource: 'deployment' },
  ]
  try {
    await transition.inventoryAdministrationGrants({ journal, readInventory: async () => structuredClone(actual) })
    const before = journal.snapshot().transition.beforeImages
    actual.push({ id: '17/reader/db_datareader', plane: 'sql', principalObjectId: 'old', principalSid: '0x0011',
      resource: 'sql', permission: 'db_datareader' })
    await transition.observeAdministrationGrantDrift({ journal, readInventory: async () => structuredClone(actual) })
    assert.deepEqual(journal.snapshot().transition.beforeImages, before)
    const observation = journal.snapshot().transition.grantObservations.at(-1)
    assert.equal(transition.grantRetirementDisposition(journal.snapshot(), observation.id, 'sql'), 'blocked-ownership-review')
    const approve = item => transition.classifyAdministrationGrant({ journal, inventoryId: item.id, plane: 'sql',
      managementSource: 'independent', reviewedBeforeHash: item.beforeHash, reviewReference: 'reviewed-independent-right',
      reviewerObjectId: '11111111-1111-4111-8111-111111111111', approval: 'REVIEWED_EXACT_GRANT' })
    await approve(observation)
    assert.equal(transition.grantRetirementDisposition(journal.snapshot(), before[0].id, 'sql'), 'preserve-independent')
    assert.equal(transition.grantRetirementDisposition(journal.snapshot(), before[1].id, 'sql'), 'eligible-for-reviewed-retirement')
    const owned = actual[1]
    await transition.fencedEffect(journal, 'retire.sql:0x0011', [owned], async () => {
      actual = actual.filter(row => row.id !== owned.id)
    }, async () => [])
    await transition.observeAdministrationGrantDrift({ journal, readInventory: async () => structuredClone(actual) })
    assert.equal(transition.grantRetirementDisposition(journal.snapshot(), owned.id, 'sql'), 'already-absent')
    actual.push(owned)
    await transition.observeAdministrationGrantDrift({ journal, readInventory: async () => structuredClone(actual) })
    const reintroduced = journal.snapshot().transition.grantObservations.at(-1)
    assert.equal(reintroduced.id, owned.id)
    assert.equal(reintroduced.managementSource, 'unknown')
    assert.notEqual(reintroduced.beforeHash, before[1].beforeHash)
    assert.equal(transition.grantRetirementDisposition(journal.snapshot(), owned.id, 'sql'), 'blocked-ownership-review')
    await approve(reintroduced)
    assert.equal(transition.grantRetirementDisposition(journal.snapshot(), owned.id, 'sql'), 'preserve-independent')
    await assert.rejects(journal.update(row => { row.grantObservations.length = 0 }), { code: 'journal_immutable_state_conflict' })
  } finally { await journal.close() }
})

async function memberFixture(mode = 'group', fault) {
  const store = syntheticJournalStore()
  const actor = '11111111-1111-4111-8111-111111111111', group = '22222222-2222-4222-8222-222222222222'
  const tenant = '33333333-3333-4333-8333-333333333333', id = '44444444-4444-4444-8444-444444444444'
  const principal = mode === 'group' ? group : actor
  const candidateConfiguration = { tenantId: tenant, environmentKey: 'environment', sqlTargetKey: 'sql',
    mode, groupObjectId: mode === 'group' ? group : null, legacyIndividualObjectId: mode === 'individual' ? actor : null,
    authorityVersion: 3, verificationRuntimes: { 'stack-a': 'a-v1', 'stack-b': 'b-v1' }, capabilityInventoryVersion: 'admin-capabilities-v1' }
  const descriptor = { ...options, tenantId: tenant, transitionId: id, candidateConfiguration,
    physicalSqlTarget: { subscriptionId: 'subscription', resourceGroup: 'synthetic', serverName: 'synthetic',
      databaseName: 'synthetic-db', serverFqdn: 'synthetic.database.windows.net' } }
  let journal = await transition.openTransitionJournal(descriptor, store)
  const saved = new Map(), calls = [], closed = []
  const row = { Id: id, DesiredFingerprint: options.desiredFingerprint, CandidateConfiguration: JSON.stringify(candidateConfiguration),
    Phase: 'sql_switched', LeaseOwner: options.owner, FencingToken: 1 }
  const jwt = audience => `synthetic.${Buffer.from(JSON.stringify({ tid: tenant, oid: fault === 'other-token' ? group : actor,
    aud: audience, exp: Math.floor((store.now() + 3_600_000) / 1000) })).toString('base64url')}.synthetic`
  const run = async args => {
    calls.push(args.slice(0, 3).join(' '))
    if (args[0] === 'account' && args[1] === 'show') return { tenantId: tenant, id: 'subscription', user: { type: fault === 'workload' ? 'servicePrincipal' : 'user' } }
    if (args[1] === 'get-access-token') return { tenant, accessToken: jwt(args.includes('--scope') ? 'product-api' : 'https://database.windows.net/') }
    const url = args[args.indexOf('--url') + 1]
    if (url.includes('/me?')) return { id: actor }
    if (url.includes('/administrators/')) return { properties: { sid: principal, tenantId: tenant, administratorType: 'ActiveDirectory' } }
    if (url.includes('/users/')) return { id: actor, accountEnabled: true, userType: 'Member', userPrincipalName: 'synthetic@example.test', displayName: 'Synthetic' }
    if (/\/groups\/[^/?]+\?/.test(url)) return { id: group, securityEnabled: true, mailEnabled: false, groupTypes: [], displayName: 'Synthetic' }
    if (url.includes('/members?') || url.includes('/transitiveMembers?')) return { value: [{ id: actor, '@odata.type': '#microsoft.graph.user' }] }
    throw new Error('Unintercepted CLI call')
  }
  const pool = {
    request() {
      const inputs = {}
      return { input(key, value) { inputs[key] = value; return this },
        async query(text) {
          if (text.includes('schemaReady')) return { recordset: [{ schemaReady: 1, schemaOwner: 'dbo', databaseName: 'synthetic-db', logicalServerName: 'synthetic' }] }
          if (text.includes('HAS_PERMS_BY_NAME')) return { recordset: [{ canCreateTable: fault === 'sql-permission' ? 0 : 1, canAlterSchema: 1 }] }
          if (text.includes('OBJECT_ID(@probe')) return { recordset: [{ ProbeExists: 0 }] }
          if (text.includes('CREATE TABLE [talentmatch].[__AdministrationVerification_')) {
            assert.match(text, /INSERT INTO \[talentmatch\]\.\[__AdministrationVerification_/)
            assert.match(text, /ROLLBACK;/)
            return { recordset: [{ bootstrapVerified: fault === 'sql-probe' ? 0 : 1 }] }
          }
          if (text.startsWith('SELECT * FROM talentmatch.AdministrationTransitions')) return { recordset: [row] }
          if (text.startsWith('UPDATE talentmatch.AdministrationTransitions')) {
            row.FencingToken = inputs.fence; row.LeaseOwner = inputs.owner
            return { rowsAffected: [1] }
          }
          if (text.startsWith('SELECT * FROM talentmatch.VerificationReceipts')) return { recordset: saved.has(inputs.id) ? [saved.get(inputs.id)] : [] }
          if (text.startsWith('SELECT TOP (1) * FROM talentmatch.VerificationReceipts'))
            return { recordset: [...saved.entries()].filter(([, row]) => row.Stack === inputs.stack)
              .map(([id, row]) => ({ Id: id, ...row })).slice(-1) }
          if (text.includes('BEGIN TRANSACTION')) {
            if (fault === 'sql-fence') return { recordset: [] }
            saved.set(inputs.id, { Stack: 'sql', MemberObjectId: actor, ExpiresAt: inputs.expires })
            return { recordset: [{ ReceiptId: inputs.id }] }
          }
          throw new Error('Unintercepted SQL command')
        } }
    },
    async close() { closed.push(true) },
  }
  const http = async (url, init) => {
    assert.equal(new URL(url).pathname, '/api/auth/admin-transition/verify')
    assert.deepEqual(Object.keys(JSON.parse(init.body)).sort(), ['candidateVersion', 'transitionId'])
    const stack = url.hostname.startsWith('a.') ? 'stack-a' : 'stack-b'
    if (fault === stack) return new Response('{}', { status: 403 })
    const receiptId = crypto.randomUUID(), correlationId = crypto.randomUUID()
    const receipt = { receiptId, transitionId: id, candidateVersion: 3, memberObjectId: actor, stack,
      runtimeVersion: candidateConfiguration.verificationRuntimes[stack], capabilityInventoryVersion: 'admin-capabilities-v1',
      verifiedAt: new Date(store.now()).toISOString(), expiresAt: new Date(store.now() + (fault === 'expired' ? -1 : 240_000)).toISOString(),
      productionAuthorityGranted: false, correlationId }
    if (fault !== 'not-persisted') saved.set(receiptId, { TransitionId: id, CandidateVersion: 3, Mode: mode,
      PrincipalObjectId: principal, TenantId: tenant, MemberObjectId: actor, Stack: stack, RuntimeVersion: receipt.runtimeVersion,
      CapabilityInventoryVersion: receipt.capabilityInventoryVersion, CapabilityInventoryPassed: 1, SqlBootstrapPassed: 0,
      ExpiresAt: receipt.expiresAt, VerifiedAt: receipt.verifiedAt, CorrelationId: receipt.correlationId })
    return new Response(JSON.stringify(receipt), { status: 201 })
  }
  const coordinate = (memberSession = true) => transition.coordinateMemberVerification({ journal, tenantId: tenant, subscriptionId: 'subscription',
    objectId: actor, server: 'synthetic.database.windows.net', database: 'synthetic-db',
    sqlTarget: { subscriptionId: 'subscription', resourceGroup: 'synthetic', serverName: 'synthetic' },
    apiTargets: ['a', 'b'].map(s => ({ stack: `stack-${s}`, url: `https://${s}.example.test`, scope: 'api/scope', audience: 'product-api' })) },
    { run, connect: async () => pool, fetch: http, now: store.now,
      ...(memberSession ? { getApplicationToken: api => run(['account', 'get-access-token', '--scope', api.scope]) } : {}) })
  return { coordinate: () => coordinate(), coordinateFromStored: () => coordinate(false), saved, closed, calls,
    get journal() { return journal }, clearFault() { fault = undefined }, async resumeExpired() {
    await journal.close(); store.advance(300_000)
    journal = await transition.openTransitionJournal({ ...descriptor, owner: 'operator-b' }, store)
  } }
}

for (const mode of ['group', 'individual']) test(`${mode} verifier uses fresh self SQL plus every persisted API receipt, remains incomplete and refreshes on resume`, async () => {
  const fixture = await memberFixture(mode)
  const result = await fixture.coordinate()
  assert.equal(result.ready, false)
  assert.equal(result.productionAuthorityGranted, false)
  assert.equal(result.receiptIds.length, 3)
  assert.equal(fixture.closed.length, 1)
  assert.equal([...fixture.saved.values()].filter(row => row.Stack === 'sql').length, 1)
  await fixture.resumeExpired()
  const refreshed = await fixture.coordinate()
  assert.notDeepEqual(refreshed.receiptIds, result.receiptIds)
  assert.equal(fixture.closed.length, 2)
  await fixture.journal.close()
})

for (const fault of ['workload', 'other-token', 'sql-permission', 'sql-probe', 'sql-fence', 'stack-a', 'stack-b', 'expired', 'not-persisted'])
  test(`self-verification refuses ${fault}; never fabricates a SQL or all-stack receipt`, async () => {
    const fixture = await memberFixture('group', fault)
    await assert.rejects(fixture.coordinate())
    assert.equal([...fixture.saved.values()].filter(row => row.Stack === 'sql').length, 0)
    await fixture.journal.close()
  })

test('interrupted all-stack proof reconciles persisted intents and refreshes instead of trusting partial/expired receipts', async () => {
  const fixture = await memberFixture('individual', 'stack-b')
  await assert.rejects(fixture.coordinate())
  assert.equal(fixture.journal.snapshot().transition.operations.some(item => item.result === 'pending'), true)
  fixture.clearFault()
  const result = await fixture.coordinate()
  assert.equal(result.receiptIds.length, 3)
  assert.equal(fixture.journal.snapshot().transition.operations.some(item => item.result === 'pending'), false)
  assert.equal(result.ready, false)
  await fixture.journal.close()
})

test('default verifier consumes each own registered-session receipt without acquiring an Azure-CLI API bearer or borrowing another actor', async () => {
  const fixture = await memberFixture('group')
  try {
    await fixture.coordinate()
    const apiIds = [...fixture.saved].filter(([, row]) => row.Stack !== 'sql').map(([id]) => id)
    const tokenCalls = fixture.calls.filter(call => call === 'account get-access-token --scope').length
    const proof = await fixture.coordinateFromStored()
    assert.equal(proof.productionAuthorityGranted, false)
    assert.equal(proof.ready, false)
    assert.ok(apiIds.every(id => proof.receiptIds.includes(id)))
    assert.equal(fixture.calls.filter(call => call === 'account get-access-token --scope').length, tokenCalls)
    assert.equal([...fixture.saved.values()].filter(row => row.Stack === 'sql').length, 2)
    assert.equal(fixture.closed.length, 2)
  } finally { await fixture.journal.close() }
})

function runActualWrapper(action) {
  const directory = mkdtempSync(join(tmpdir(), 'transition-wrapper-'))
  const profile = join(directory, 'synthetic.env'), calls = join(directory, 'calls')
  writeFileSync(profile, [
    'APP_AUTH_MODE=entra', 'AZURE_TENANT_ID=synthetic-tenant', 'AZURE_SUBSCRIPTION_ID=synthetic-subscription',
    'STACK_TARGET=both', 'ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID=22222222-2222-4222-8222-222222222222',
    'ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID=11111111-1111-4111-8111-111111111111',
    'ENTRA_ADMIN_ENVIRONMENT_KEY=synthetic', 'ENTRA_ADMIN_SQL_TARGET_KEY=synthetic-sql',
    'ENTRA_API_APP_CLIENT_ID=33333333-3333-4333-8333-333333333333',
    'ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID=44444444-4444-4444-8444-444444444444',
    'ENTRA_ADMIN_APP_ROLE_ID=55555555-5555-4555-8555-555555555555',
  ].join('\n'))
  writeFileSync(calls, '')
  try {
    const result = spawnSync(process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash', ['-c', `
set -euo pipefail
az() {
  case "$*" in
    "account show --query tenantId --output tsv") printf 'synthetic-tenant\\n';;
    "account show --query id --output tsv") printf 'synthetic-subscription\\n';;
    *) printf 'UNEXPECTED Azure invocation\\n' >&2; return 90;;
  esac
}
terraform() { printf 'UNEXPECTED Terraform invocation\\n' >&2; return 90; }
npm() { printf 'UNEXPECTED npm deployment\\n' >&2; return 90; }
dotnet() { printf 'UNEXPECTED dotnet deployment\\n' >&2; return 90; }
node() {
  case "$*" in
    *reconcile-entra-administration.mjs*preflight*) printf 'preflight\\n' >> "$TEST_CALLS"; printf '{"productionReady":false}\\n';;
    *reconcile-entra-administration.mjs*) printf 'orchestration\\n' >> "$TEST_CALLS"; return 7;;
    *) printf 'UNEXPECTED Node invocation\\n' >&2; return 90;;
  esac
}
export -f az terraform npm dotnet node
bash "$TEST_DEPLOY" "$TEST_PROFILE" test "$TEST_ACTION" both
`], { encoding: 'utf8', env: { ...process.env, TEST_PROFILE: profile.replaceAll('\\', '/'),
      TEST_CALLS: calls.replaceAll('\\', '/'), TEST_ACTION: action,
      TEST_DEPLOY: fileURLToPath(new URL('../deploy.sh', import.meta.url)).replaceAll('\\', '/') } })
    if (result.error) throw result.error
    return { status: result.status, calls: readFileSync(calls, 'utf8'), output: result.stdout + result.stderr }
  } finally { rmSync(directory, { recursive: true, force: true }) }
}

test('actual positional wrapper plan is intercepted/read-only; apply hands off to the fenced orchestrator', () => {
  const plan = runActualWrapper('plan')
  assert.equal(plan.status, 0, plan.output)
  assert.equal(plan.calls, 'preflight\n')
  const apply = runActualWrapper('apply')
  assert.equal(apply.status, 7, apply.output)
  assert.equal(apply.calls, 'orchestration\n')
})

test('prepared deployment validates every included runtime before SQL or authority changes', async () => {
  const fixture = await deploymentFixture({ incompatible: true })
  await fixture.open()
  const result = await fixture.execute()
  assert.equal(result.ready, false)
  assert.equal(result.recoveryCode, 'runtime_incompatible')
  assert.equal(fixture.state.effects.length, 0)
  assert.equal(fixture.state.committed.authorityVersion, 1)
  assert.notEqual(fixture.state.sqlAdministrator.properties.sid, fixture.candidate.groupObjectId)
  await fixture.close()
})

test('fresh runtime deployment provisions SQL workload access before uploading either runtime', async () => {
  const fixture = await deploymentFixture({ fresh: true })
  await fixture.open()
  try {
    const result = await fixture.execute()
    assert.equal(result.ready, true)
    const bootstrap = fixture.state.effects.indexOf('workload.bootstrap')
    assert.ok(bootstrap >= 0)
    for (const stack of ['stack-a', 'stack-b'])
      assert.ok(bootstrap < fixture.state.effects.indexOf(`runtime.prepare:${stack}`))
  } finally { await fixture.close() }
})

test('correct client-ID SQL read-back reconciles an interrupted object-ID workload inventory without regranting', async () => {
  const fixture = await deploymentFixture()
  const journal = await fixture.open()
  const identities = ['stack-a', 'stack-b'].map(stack => ({ stack, objectId: randomUUID(), clientId: randomUUID() }))
  const before = identities.map(identity => ({ stack: identity.stack, principalObjectId: identity.objectId,
    principalSid: workloadPrincipalSid(identity.objectId), roles: [], missing: ['db_datareader', 'db_datawriter', 'db_ddladmin'] }))
  const preserved = structuredClone(fixture.state.preserved), authority = structuredClone(fixture.state.committed)
  try {
    const intent = await journal.recordIntent({ operation: 'workload.bootstrap', before, beforeHash: 'old-object-id-inventory' })
    const pool = { request: () => ({
      input() { return this },
      query: async () => ({ recordset: ['db_datareader', 'db_datawriter', 'db_ddladmin'].map(RoleName =>
        ({ PrincipalId: 17, PrincipalType: 'E', RoleName })) }),
    }) }
    const actual = await transition.recoverableAdministrationEffect(journal, 'workload.bootstrap',
      () => readWorkloadSqlAccess(pool, identities), rows => rows.every(row => !row.missing.length),
      async () => assert.fail('Existing correct SQL users/roles must not be recreated or regranted'))
    assert.deepEqual(actual.map(row => row.principalSid), identities.map(identity => workloadPrincipalSid(identity.clientId)))
    assert.equal(journal.snapshot().transition.operations.find(row => row.id === intent).reconciliation, 'applied')
    assert.deepEqual(fixture.state.preserved, preserved)
    assert.deepEqual(fixture.state.committed, authority)
  } finally { await fixture.close() }
})

test('missing SQL workload permissions retain per-identity recovery details in the result and journal', async () => {
  const workloadAccess = [
    { stack: 'stack-a', identityName: 'node-runtime', principalObjectId: 'node-principal', missing: ['db_datareader', 'db_datawriter', 'db_ddladmin'] },
    { stack: 'stack-b', identityName: 'blazor-runtime', principalObjectId: 'blazor-principal', missing: ['db_ddladmin'] },
  ]
  const fixture = await deploymentFixture({ fresh: true, fault: {
    operation: 'workload.bootstrap', boundary: 'before-effect',
    error: { code: 'sql_workload_access_required', workloadAccess,
      sqlTarget: { server: 'fixture.database.windows.net', database: 'fixture' } },
  } })
  await fixture.open()
  try {
    const result = await fixture.execute()
    assert.equal(result.ready, false)
    assert.equal(result.recoveryCode, 'sql_workload_access_required')
    assert.equal(result.failure.failedStep, 'workload.bootstrap')
    assert.deepEqual(result.failure.sqlTarget, { server: 'fixture.database.windows.net', database: 'fixture' })
    assert.deepEqual(result.failure.missingSqlAccess.map(row => row.missingRoles), workloadAccess.map(row => row.missing))
    assert.deepEqual(fixture.store.contents().transition.recoveryOutcomes.at(-1).failure, result.failure)
    assert.equal(fixture.state.effects.some(effect => effect.startsWith('runtime.prepare:')), false)
  } finally { await fixture.close() }
})

test('SQL request failures return and persist numeric diagnostics without raw SQL or parameter values', async () => {
  const fault = { operation: 'schema.prepare', boundary: 'before-effect',
    error: { code: 'EREQUEST', number: 1911, state: 1, lineNumber: 3,
      message: 'sensitive SQL error text must not be reported' } }
  const fixture = await deploymentFixture({ fault })
  await fixture.open()
  try {
    const result = await fixture.execute()
    assert.equal(result.exitCode, 6)
    assert.deepEqual(result.sqlError, { number: 1911, state: 1, lineNumber: 3, operation: 'schema.prepare' })
    assert.deepEqual(fixture.store.contents().transition.recoveryOutcomes.at(-1).sqlError, result.sqlError)
    assert.equal(JSON.stringify(result).includes(fault.error.message), false)
    assert.equal(JSON.stringify(fixture.store.contents()).includes(fault.error.message), false)
  } finally { await fixture.close() }
})

test('Stack B target cannot change Stack A or proceed when Stack A is incompatible', async () => {
  const fixture = await deploymentFixture()
  fixture.configuration.deployStacks = ['stack-b']
  fixture.state.runtimes['stack-a'] = { version: 'legacy' }
  const before = structuredClone(fixture.state.runtimes['stack-a'])
  await fixture.open()
  try {
    const result = await fixture.execute()
    assert.equal(result.ready, false)
    assert.equal(result.recoveryCode, 'runtime_incompatible')
    assert.deepEqual(fixture.state.runtimes['stack-a'], before)
    assert.equal(fixture.state.runtimeReads.includes('stack-a'), true)
    assert.deepEqual(fixture.state.effects, [])
  } finally { await fixture.close() }
})

test('an interrupted selected Stack B upload resumes its recorded artifact without touching authority or Stack A', async () => {
  const fault = { operation: 'runtime.prepare:stack-b', boundary: 'after-effect' }
  const fixture = await deploymentFixture({ mode: 'individual', fault })
  fixture.configuration.deployStacks = ['stack-b']
  fixture.state.committed = { ...fixture.candidate, authorityVersion: 1 }
  fixture.state.sqlAdministrator.properties.sid = fixture.candidate.legacyIndividualObjectId
  await fixture.open()
  try {
    const interrupted = await fixture.execute()
    assert.equal(interrupted.ready, false)
    assert.equal(interrupted.recoveryCode, 'injected')
    fixture.clearFault()
    const resumed = await fixture.execute()
    assert.equal(resumed.ready, true)
    assert.equal(fixture.state.packageCount, 1)
    assert.equal(fixture.state.effects.filter(effect => effect === 'runtime.prepare:stack-b').length, 1)
    assert.equal(fixture.state.committed.authorityVersion, 1)
    assert.equal(fixture.state.runtimeReads.includes('stack-a'), false)
  } finally { await fixture.close() }
})

test('a candidate omitting an included Stack A cannot deploy or promote Stack B', async () => {
  const fixture = await deploymentFixture()
  fixture.configuration.deployStacks = ['stack-b']
  delete fixture.candidate.verificationRuntimes['stack-a']
  await fixture.open()
  try {
    const result = await fixture.execute()
    assert.equal(result.ready, false)
    assert.equal(result.recoveryCode, 'runtime_incompatible')
    assert.equal(fixture.state.committed.authorityVersion, 1)
    assert.deepEqual(fixture.state.effects, [])
  } finally { await fixture.close() }
})

for (const phase of ['partial-stack-b', 'unexpected', 'sql_switched', 'replacement_verified',
  'authority_committed', 'retiring', 'complete', 'rolled_back']) {
  test(`uncommitted transition at ${phase} cannot skip preparation or switch SQL`, async () => {
    const fixture = await deploymentFixture()
    const journal = await fixture.open()
    try {
      await journal.update(item => { item.phase = phase })
      const before = structuredClone(fixture.state.sqlAdministrator)
      const result = await fixture.execute()
      assert.equal(result.ready, false)
      assert.equal(result.recoveryCode, 'journal_phase_invalid')
      assert.deepEqual(fixture.state.sqlAdministrator, before)
      assert.equal(fixture.state.committed.authorityVersion, 1)
      assert.deepEqual(fixture.state.effects, [])
    } finally { await fixture.close() }
  })
}

for (const phase of ['partial-stack-b', 'sql_switched', 'replacement_verified',
  'authority_committed', 'retiring', 'complete', 'rolled_back']) {
  test(`invalid ${phase} journal cannot be resumed or superseded before reconciliation`, async () => {
    const store = syntheticJournalStore()
    const groupCandidate = { ...candidate, environmentKey: 'environment', sqlTargetKey: 'sql',
      mode: 'group', groupObjectId: 'old-group', legacyIndividualObjectId: null }
    const initial = { ...options, candidateConfiguration: groupCandidate }
    const journal = await transition.openTransitionJournal(initial, store)
    await journal.update(item => { item.phase = phase })
    await journal.close()
    const before = store.contents()
    const replacement = { ...groupCandidate, mode: 'individual', groupObjectId: null, legacyIndividualObjectId: 'individual' }
    for (const request of [
      { ...initial, resumeDesired: true },
      { ...initial, resumeDesired: true, explicitRollback: true, transitionId: 'replacement',
        desiredFingerprint: 'replacement', candidateConfiguration: replacement },
    ]) {
      await assert.rejects(transition.openTransitionJournal(request, store), { code: 'journal_phase_invalid' })
      assert.deepEqual(store.contents(), before)
    }
  })
}

test('rollback handoff requires a committed-state reader before reserving the journal', async () => {
  const store = syntheticJournalStore()
  const previous = { ...candidate, environmentKey: 'environment', sqlTargetKey: 'sql',
    mode: 'group', groupObjectId: 'old-group', legacyIndividualObjectId: null }
  const journal = await transition.openTransitionJournal({ ...options, candidateConfiguration: previous }, store)
  await journal.close()
  const before = store.contents()
  await assert.rejects(transition.openTransitionJournal({ ...options, resumeDesired: true, explicitRollback: true,
    transitionId: 'replacement', desiredFingerprint: 'replacement',
    candidateConfiguration: { ...previous, mode: 'individual', groupObjectId: null, legacyIndividualObjectId: 'individual' },
  }, store), { code: 'journal_phase_invalid' })
  assert.deepEqual(store.contents(), before)
  const resumed = await transition.openTransitionJournal({ ...options, candidateConfiguration: previous, resumeDesired: true }, store)
  await resumed.close()
})

test('rollback handoff checks the actual committed candidate before preparing supersession', async () => {
  const tenant = randomUUID(), subscription = randomUUID(), actor = randomUUID(), group = randomUUID(), oldId = randomUUID()
  const candidateConfiguration = { id: randomUUID(), tenantId: tenant, environmentKey: 'environment', sqlTargetKey: 'sql',
    mode: 'group', groupObjectId: group, legacyIndividualObjectId: null, systemRoleGroupMappingId: randomUUID(),
    initialOrganizationId: 'org', initialDepartmentId: 'dept', authorityVersion: 2,
    verificationRuntimes: { 'stack-a': 'administration-candidate-v1', 'stack-b': 'administration-candidate-v1' },
    capabilityInventoryVersion: 'admin-capabilities-v1' }
  const physicalSqlTarget = { subscriptionId: subscription, resourceGroup: 'synthetic', serverName: 'synthetic',
    databaseName: 'synthetic-db', serverFqdn: 'synthetic.database.windows.net' }
  const env = { AZURE_TENANT_ID: tenant, AZURE_SUBSCRIPTION_ID: subscription, STACK_TARGET: 'both',
    ENTRA_DEPLOY_TARGET: 'stack-b', ENTRA_ADMIN_ENVIRONMENT_KEY: 'environment', ENTRA_ADMIN_SQL_TARGET_KEY: 'sql',
    ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID: actor,
    SQL_RG: physicalSqlTarget.resourceGroup, SQL_SERVER_NAME: physicalSqlTarget.serverName,
    SQL_DATABASE_NAME: physicalSqlTarget.databaseName }
  const matching = { ...candidateConfiguration, committedTransitionId: oldId }
  for (const scenario of [
    { name: 'missing committed authority', actual: null },
    { name: 'different transition', actual: { ...matching, committedTransitionId: randomUUID() } },
    { name: 'different version', actual: { ...matching, authorityVersion: 3 } },
    { name: 'different principal', actual: { ...matching, groupObjectId: randomUUID() } },
    { name: 'different context', actual: { ...matching, initialDepartmentId: 'other' } },
    { name: 'changed after preflight', prior: matching, actual: { ...matching, groupObjectId: randomUUID() } },
    { name: 'matching committed authority', actual: matching, matches: true },
  ]) {
    const store = syntheticJournalStore()
    const journal = await transition.openTransitionJournal({ ...options, tenantId: tenant, owner: actor,
      targetKey: 'environment/sql', transitionId: oldId, candidateConfiguration, physicalSqlTarget }, store)
    const before = { version: 1 }, after = { version: 2 }
    const intent = await journal.recordIntent({ operation: 'authority.cas', before, beforeHash: 'before' })
    await journal.checkpoint({ operation: 'authority.cas', intent, beforeHash: 'before', after, afterHash: 'after' })
    await journal.update(item => { item.phase = 'retiring' })
    await journal.close()
    const beforeHandoff = store.contents()
    let superseded = false
    let reads = 0
    const dependencies = {
      readCommitted: async () => ++reads === 1 ? scenario.prior ?? scenario.actual : scenario.actual,
      readInitialContext: async () => ({ organizationId: 'org', departmentId: 'dept' }),
      supersede: async () => { superseded = true; throw Object.assign(new Error('fixture stop'), { code: 'fixture_stop' }) },
      close: async () => {},
    }
    const run = async args => {
      if (args[0] === 'account') return { tenantId: tenant, id: subscription, user: { type: 'user' } }
      const url = args[args.indexOf('--url') + 1]
      if (url.includes('/me?')) return { id: actor }
      if (url.includes('/users/')) return { id: actor, accountEnabled: true, userType: 'Member',
        userPrincipalName: 'actor@example.test', displayName: 'Actor' }
      throw new Error('Unintercepted fixture operation')
    }
    await assert.rejects(transition.runNormalAdministrationApply(env, {
      foundation: async () => ({ updates: {}, sharedBootstrapRequired: false }),
      run, preflight: async () => {}, dependencies: async () => dependencies,
      openJournal: request => transition.openTransitionJournal(request, store),
    }), { code: scenario.matches ? 'fixture_stop' : 'journal_phase_invalid' }, scenario.name)
    assert.equal(superseded, Boolean(scenario.matches), scenario.name)
    assert.equal(reads, 2, scenario.name)
    if (!scenario.matches) assert.deepEqual(store.contents(), beforeHandoff, scenario.name)
  }
})

test('Stack B deploys under unchanged individual authority without deploying or reading a legacy Stack A runtime', async () => {
  const fixture = await deploymentFixture({ mode: 'individual' })
  fixture.configuration.deployStacks = ['stack-b']
  fixture.state.committed = { ...fixture.candidate, authorityVersion: 1 }
  fixture.state.sqlAdministrator.properties.sid = fixture.candidate.legacyIndividualObjectId
  fixture.state.runtimes['stack-a'] = { version: 'legacy-stopped' }
  const before = structuredClone(fixture.state.runtimes['stack-a'])
  const authority = structuredClone(fixture.state.committed)
  await fixture.open()
  try {
    const first = await fixture.execute()
    assert.equal(first.scope, 'selected-runtime-deployment')
    assert.equal(first.ready, true)
    assert.equal(first.administrationReady, false)
    assert.deepEqual(first.deployedStacks, ['stack-b'])
    assert.equal(fixture.state.runtimeReads.includes('stack-a'), false)
    assert.deepEqual(fixture.state.runtimes['stack-a'], before)
    assert.deepEqual(fixture.state.committed, authority)
    assert.equal(fixture.state.effects.includes('sql.administrator.switch'), false)
    assert.equal(fixture.state.effects.includes('authority.cas'), false)
    const version = fixture.state.runtimes['stack-b'].version
    const repeated = await fixture.execute()
    assert.equal(repeated.ready, true)
    assert.notEqual(fixture.state.runtimes['stack-b'].version, version)
    assert.deepEqual(fixture.state.committed, authority)
  } finally { await fixture.close() }
})

test('a committed transition with mismatched authority cannot resume cleanup', async () => {
  const fixture = await deploymentFixture()
  const journal = await fixture.open()
  try {
    const intent = await journal.recordIntent({ operation: 'authority.cas', before: {}, beforeHash: 'before' })
    await journal.checkpoint({ operation: 'authority.cas', intent, beforeHash: 'before', after: {}, afterHash: 'after' })
    await journal.update(item => { item.phase = 'retiring' })
    fixture.state.committed = { ...fixture.candidate, committedTransitionId: fixture.options.transitionId,
      groupObjectId: randomUUID() }
    const result = await fixture.execute()
    assert.equal(result.ready, false)
    assert.equal(result.recoveryCode, 'journal_phase_invalid')
    assert.deepEqual(fixture.state.effects, [])
  } finally { await fixture.close() }
})

test('SQL designation drift after inventory is reported without a PUT, CAS, retirement or fictional dual admin', async () => {
  const fixture = await deploymentFixture({ fault: { administratorDrift: true } })
  await fixture.open()
  try {
    const result = await fixture.execute()
    assert.equal(result.ready, false)
    assert.equal(result.exitCode, 8)
    assert.equal(result.recoveryCode, 'administrator_drift')
    assert.equal(result.observedSqlAdministrator.objectId, fixture.state.sqlAdministrator.properties.sid)
    assert.equal(fixture.state.effects.some(effect => ['sql.administrator.switch', 'authority.cas', 'retire.application', 'retire.sql'].includes(effect)), false)
    assert.equal(fixture.state.committed.authorityVersion, 1)
  } finally { await fixture.close() }
})

test('managed Terraform stage executes reviewed plans but refuses parent/settings changes and unrelated retirement before apply', () => {
  const before = { name: 'synthetic-server', minimum_tls_version: '1.2', identity: [{ principal_id: 'workload-preserved', type: 'SystemAssigned' }],
    azuread_administrator: [{ object_id: 'old', login_username: 'Old', azuread_authentication_only: true }] }
  const after = structuredClone(before)
  after.azuread_administrator[0].object_id = 'candidate'
  after.azuread_administrator[0].login_username = 'Candidate'
  const grant = { principalObjectId: 'old', resource: 'api', permission: 'admin-role' }
  const upgradeBefore = { ...before, id: '/subscriptions/synthetic/resourceGroups/synthetic/providers/Microsoft.Sql/servers/synthetic-server', identity: [] }
  const upgradeAfter = { ...upgradeBefore, identity: [{ type: 'SystemAssigned', principal_id: null, tenant_id: null }] }
  const identityChange = { mode: 'managed', address: 'module.sql.azurerm_mssql_server.main[0]', type: 'azurerm_mssql_server',
    change: { actions: ['update'], before: upgradeBefore, after: upgradeAfter,
      after_unknown: { identity: [{ principal_id: true, tenant_id: true }] } } }
  const unmarkedIdentityChange = { ...identityChange, change: { ...identityChange.change,
    after_unknown: { identity: [{ principal_id: false, tenant_id: false }] } } }
  const changes = [
    { type: 'azurerm_mssql_server', change: { actions: ['update'], before, after }, allowed: true, stage: 'sql_switched' },
    { type: 'azurerm_mssql_server', change: { actions: ['delete', 'create'], before, after }, allowed: false, stage: 'prepare' },
    { type: 'azurerm_mssql_server', change: { actions: ['update'], before, after: {
      ...after, azuread_administrator: [{ ...after.azuread_administrator[0], azuread_authentication_only: false }],
    } }, allowed: false, stage: 'sql_switched' },
    { type: 'azuread_app_role_assignment', change: { actions: ['delete'], before: {
      principal_object_id: 'old', resource_object_id: 'api', app_role_id: 'admin-role',
    } }, allowed: true, stage: 'retire' },
    { type: 'azuread_app_role_assignment', change: { actions: ['delete'], before: {
      principal_object_id: 'independent', resource_object_id: 'api', app_role_id: 'admin-role',
    } }, allowed: false, stage: 'retire' },
    ...['sql-bootstrap', 'shared-bootstrap', ''].flatMap(planMode => [
      { ...identityChange, allowed: false, stage: 'prepare', planMode },
      { ...identityChange, allowed: true, stage: 'prepare', planMode, approval: 'TRUE' },
      { ...unmarkedIdentityChange, allowed: false, stage: 'prepare', planMode },
      { ...unmarkedIdentityChange, allowed: true, stage: 'prepare', planMode, approval: 'TRUE' },
    ]),
  ]
  for (const { allowed, stage, planMode = '', approval = '', ...change } of changes) {
    const result = spawnSync(process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash', ['-c', `
set -euo pipefail
source "$TEST_COMMON"
az() { printf 'Unintercepted Azure command\\n' >&2; return 90; }
terraform() {
  case "$1" in
    show) printf '%s\\n' "$TEST_PLAN";;
    apply) printf 'FIXTURE_APPLY\\n';;
    init|workspace|plan) return 0;;
    *) return 90;;
  esac
}
run_terraform "$TEST_ROOT" apply "$TEST_PLAN_MODE"
`], { encoding: 'utf8', env: { ...process.env, APP_AUTH_MODE: 'entra', AZURE_SUBSCRIPTION_ID: 'synthetic',
      ENVIRONMENT: 'synthetic', TF_VAR_entra_administration_stage: stage,
      AZ_SQL_ALLOW_IDENTITY_UPGRADE: approval, TEST_PLAN_MODE: planMode,
      ADMIN_ALLOWED_RETIREMENTS: JSON.stringify([grant]), TEST_PLAN: JSON.stringify({ resource_changes: [change] }),
      TEST_COMMON: fileURLToPath(new URL('../lib/common.sh', import.meta.url)).replaceAll('\\', '/'),
      TEST_ROOT: fileURLToPath(new URL('../../terraform/live/shared', import.meta.url)).replaceAll('\\', '/') } })
    assert.equal(result.status, allowed ? 0 : 4, result.stdout + result.stderr)
    assert.equal(result.stdout.includes('FIXTURE_APPLY'), allowed)
  }
})

test('runtime consent plans permit only missing approved assignments and never replace or adopt existing grants', () => {
  const grant = { principalObjectId: 'approved-reader', resourceObjectId: 'graph',
    appRoleId: 'approved-role', present: false }
  const create = { type: 'azuread_app_role_assignment',
    address: 'module.entra.azuread_app_role_assignment.runtime_reader["stack-a:approved-role"]',
    change: { actions: ['create'], after: {
      principal_object_id: grant.principalObjectId, resource_object_id: grant.resourceObjectId, app_role_id: grant.appRoleId,
    } } }
  for (const [plan, allowedGrants, stage, permitted] of [
    [create, [grant], 'prepare', true],
    [create, [], 'prepare', false],
    [create, [{ ...grant, present: true }], 'prepare', false],
    [create, [{ ...grant, principalObjectId: 'other-reader' }], 'prepare', false],
    [create, [{ ...grant, appRoleId: 'unapproved-role' }], 'prepare', false],
    [create, [{ ...grant, resourceObjectId: 'other-resource' }], 'prepare', false],
    [create, [grant], 'retire', false],
    [{ ...create, change: { ...create.change, after_unknown: { principal_object_id: true } } }, [grant], 'prepare', false],
    [{ ...create, change: { ...create.change, actions: ['delete', 'create'] } }, [grant], 'prepare', false],
    [[create, { ...create, address: `${create.address}-duplicate` }], [grant], 'prepare', false],
    [{ ...create, change: { actions: ['delete'], before: {
      principal_object_id: grant.principalObjectId, resource_object_id: grant.resourceObjectId, app_role_id: grant.appRoleId,
    } } }, [grant], 'retire', false],
  ]) {
    const result = spawnSync(process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash', ['-c', `
set -euo pipefail
source "$TEST_COMMON"
terraform() {
  case "$1" in
    show) printf '%s\\n' "$TEST_PLAN";;
    apply) printf 'FIXTURE_APPLY\\n';;
    init|workspace|plan) return 0;;
    *) return 90;;
  esac
}
run_terraform "$TEST_ROOT" apply
`], { encoding: 'utf8', env: { ...process.env, APP_AUTH_MODE: 'entra', AZURE_SUBSCRIPTION_ID: 'synthetic',
      ENVIRONMENT: 'synthetic', TF_VAR_entra_administration_stage: stage, ADMIN_ALLOWED_RUNTIME_READER_GRANTS: JSON.stringify(allowedGrants),
      ADMIN_ALLOWED_RETIREMENTS: JSON.stringify([{ principalObjectId: grant.principalObjectId,
        resource: grant.resourceObjectId, permission: grant.appRoleId }]),
      TEST_PLAN: JSON.stringify({ resource_changes: Array.isArray(plan) ? plan : [plan] }),
      TEST_COMMON: fileURLToPath(new URL('../lib/common.sh', import.meta.url)).replaceAll('\\', '/'),
      TEST_ROOT: fileURLToPath(new URL('../../terraform/live/shared', import.meta.url)).replaceAll('\\', '/') } })
    assert.equal(result.status, permitted ? 0 : 4, result.stdout + result.stderr)
    assert.equal(result.stdout.includes('FIXTURE_APPLY'), permitted)
  }
})

test('approved pending consent must be present after infrastructure before any runtime or authority change', async () => {
  for (const [approved, grantsApplied] of [[false, false], [true, false], [true, true]]) {
    const fault = { missingConsent: true, grantConsentOnInfrastructure: grantsApplied }
    const fixture = await deploymentFixture({ fault })
    fixture.configuration.grantRuntimeReaderConsent = approved
    await fixture.open()
    try {
      const result = await fixture.execute()
      if (approved && grantsApplied) {
        assert.equal(result.ready, true, JSON.stringify(result))
        assert.ok(fixture.state.effects.indexOf('runtime.consent.grant') < fixture.state.effects.indexOf('runtime.prepare:stack-a'))
      } else {
        assert.equal(result.ready, false)
        assert.equal(result.recoveryCode, 'runtime_consent_missing')
        assert.equal(fixture.state.effects.some(effect =>
          ['runtime.prepare:stack-a', 'runtime.prepare:stack-b', 'schema.prepare', 'sql.administrator.switch', 'authority.cas'].includes(effect)), false)
        assert.equal(fixture.state.committed.authorityVersion, 1)
      }
    } finally { await fixture.close() }
  }
})

for (const mode of ['group', 'individual']) {
  test(`ten ${mode} transition retries and two concurrent hosts preserve data and converge without early retirement`, async () => {
    const fixture = await deploymentFixture({ mode })
    const journal = await fixture.open()
    await assert.rejects(transition.openTransitionJournal({ ...fixture.options, owner: 'other-host' }, fixture.store), { statusCode: 409 })
    const result = await fixture.execute()
    assert.equal(result.ready, true, JSON.stringify(result))
    const firstEffects = fixture.state.effects.slice()
    assert.ok(firstEffects.indexOf('authority.cas') > firstEffects.indexOf('replacement.verify'))
    assert.ok(firstEffects.indexOf('retire.application') > firstEffects.indexOf('authority.cas'))
    await fixture.close()
    for (let attempt = 1; attempt < 10; attempt++) {
      await fixture.open()
      assert.equal((await fixture.execute()).ready, true)
      await fixture.close()
    }
    assert.equal(fixture.state.effects.filter(effect => effect === 'authority.cas').length, 1)
    assert.equal(fixture.state.effects.filter(effect => effect === 'sql.administrator.switch').length, 1)
    assert.equal(fixture.state.effects.filter(effect => effect === 'retire.application').length, 1)
    assert.equal(fixture.state.effects.filter(effect => effect === 'retire.sql').length, 1)
    assert.equal(fixture.store.contents().fencingToken, journal.fencingToken + 9)
  })
}

test('same-ID rename rechecks fresh connections without redeploy, grants, CAS or generation replacement', async () => {
  const fault = {}, fixture = await deploymentFixture({ fault })
  await fixture.open()
  assert.equal((await fixture.execute()).ready, true)
  await fixture.close()
  const effects = fixture.state.effects.filter(effect => effect !== 'final.readback')
  const version = fixture.state.committed.authorityVersion, connections = fixture.state.sessions.length
  fault.renamed = true
  await fixture.open()
  try {
    assert.equal((await fixture.execute()).ready, true)
    assert.equal(fixture.state.committed.authorityVersion, version)
    assert.deepEqual(fixture.state.effects.filter(effect => effect !== 'final.readback'), effects)
    assert.ok(fixture.state.sessions.length > connections)
    assert.ok(fixture.state.sessions.every(session => session.closed))
  } finally { await fixture.close() }
})

for (const change of ['directory-disabled', 'local-disabled', 'recreated-same-name', 'consent-revoked',
  'included-runtime-mismatch', 'workload-grant-revoked', 'individual-binding-revoked']) {
  test(`completed-state read-back refuses ${change} without restoring old authority or trusting a cached SQL session`, async () => {
    const fault = {}, fixture = await deploymentFixture({ fault, mode: change === 'individual-binding-revoked' ? 'individual' : 'group' })
    await fixture.open()
    assert.equal((await fixture.execute()).ready, true)
    await fixture.close()
    const committed = structuredClone(fixture.state.committed)
    if (change === 'directory-disabled') fault.disabled = true
    if (change === 'local-disabled') fixture.state.identity.isActive = false
    if (change === 'recreated-same-name') fault.recreatedGroup = true
    if (change === 'consent-revoked') fault.missingConsent = true
    if (change === 'included-runtime-mismatch') fixture.state.runtimes['stack-b'].candidateRuntimeVersion = 'wrong-generation'
    if (change === 'workload-grant-revoked') fixture.state.workloads[1].roles = []
    if (change === 'individual-binding-revoked') fixture.state.assignments = []
    await fixture.open()
    try {
      const result = await fixture.execute()
      assert.equal(result.ready, false)
      assert.deepEqual(fixture.state.committed, committed)
      assert.equal(fixture.state.effects.filter(effect => effect === 'authority.cas').length, 1)
      assert.deepEqual(fixture.state.grants, [])
      assert.ok(fixture.state.sessions.every(session => session.closed))
    } finally { await fixture.close() }
  })
}

for (const operation of ['runtime.prepare:stack-a', 'runtime.prepare:stack-b', 'schema.prepare', 'candidate.stage', 'workload.bootstrap',
  'candidate.bootstrap.prepare', 'sql.administrator.switch', 'replacement.verify', 'authority.cas',
  'retire.application', 'retire.sql', 'final.readback']) {
  for (const boundary of ['before-effect', 'after-effect']) {
    test(`actual transition recovers ${operation}/${boundary} using actual plane state`, async () => {
      const fault = { operation, boundary }
      const fixture = await deploymentFixture({ fault })
      await fixture.open()
      const result = await fixture.execute()
      assert.equal(result.ready, false)
      if (!fixture.state.effects.includes('authority.cas'))
        assert.equal(fixture.state.committed.authorityVersion, 1)
      else assert.equal(fixture.state.committed.authorityVersion, 2)
      await fixture.close()
      fixture.clearFault()
      await fixture.open()
      const resumed = await fixture.execute()
      assert.equal(resumed.ready, true, JSON.stringify(resumed))
      assert.equal(fixture.state.effects.filter(effect => effect === 'authority.cas').length, 1)
      await fixture.close()
    })
  }
}

test('T086-T098 FUTURE: normal positional apply must reach fenced transition orchestration rather than the component-only stop', () => {
  const apply = runActualWrapper('apply')
  assert.equal(apply.calls, 'orchestration\n',
    'T086-T098 intentionally pending: the actual normal wrapper still stops before durable prepare/switch/CAS/retirement integration')
})

test('two actual positional deploy processes share one service fence; ten winner runs converge and the loser has zero effects', async () => {
  const service = await startTransitionStore()
  const directory = mkdtempSync(join(tmpdir(), 'transition-processes-'))
  const ids = Object.fromEntries(['tenant', 'subscription', 'group', 'actor', 'old', 'resource', 'role', 'graph', 'reader']
    .map(key => [key, randomUUID()]))
  const profile = join(directory, 'synthetic.env')
  writeFileSync(profile, [
    'APP_AUTH_MODE=entra', `AZURE_TENANT_ID=${ids.tenant}`, `AZURE_SUBSCRIPTION_ID=${ids.subscription}`,
    'STACK_TARGET=both', `ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID=${ids.group}`,
    `ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID=${ids.old}`,
  ].join('\n'))
  const launch = owner => new Promise((resolveWorker, reject) => {
    const child = spawn(process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash', ['-c', `
set -euo pipefail
az() {
  case "$*" in
    "account show --query tenantId --output tsv") printf '%s\\n' "$CASE_TENANT";;
    "account show --query id --output tsv") printf '%s\\n' "$CASE_SUBSCRIPTION";;
    *) printf 'Unintercepted Azure command\\n' >&2; return 90;;
  esac
}
terraform() { printf 'Unintercepted Terraform command\\n' >&2; return 90; }
npm() { printf 'Unintercepted npm command\\n' >&2; return 90; }
dotnet() { printf 'Unintercepted dotnet command\\n' >&2; return 90; }
node() {
  case "$*" in
    *reconcile-entra-administration.mjs*apply*) "$TEST_NODE_EXE" "$TEST_WORKER_SCRIPT";;
    *) printf 'Unintercepted Node command\\n' >&2; return 90;;
  esac
}
export -f az terraform npm dotnet node
bash "$TEST_DEPLOY" "$TEST_PROFILE" test apply both
`], { timeout: 60_000, env: { ...process.env, TEST_OWNER: owner, TEST_STORAGE_URL: service.url,
      TEST_CASE: JSON.stringify({ ids, transitionId: ids.resource }), CASE_TENANT: ids.tenant, CASE_SUBSCRIPTION: ids.subscription,
      TEST_NODE_EXE: process.execPath.replaceAll('\\', '/'), TEST_PROFILE: profile.replaceAll('\\', '/'),
      TEST_WORKER_SCRIPT: fileURLToPath(new URL('./fixtures/transition-worker.mjs', import.meta.url)).replaceAll('\\', '/'),
      TEST_DEPLOY: fileURLToPath(new URL('../deploy.sh', import.meta.url)).replaceAll('\\', '/') } })
    let output = '', errors = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { errors += chunk })
    child.once('error', reject)
    child.once('close', status => {
      try {
        const line = output.split(/\r?\n/).find(line => line.startsWith('{"fixtureWorker":'))
        assert.ok(line, errors || output)
        resolveWorker({ status, ...JSON.parse(line) })
      } catch (error) { reject(error) }
    })
  })
  try {
    const results = await Promise.all([launch('operator-a'), launch('operator-b')])
    assert.deepEqual(results.map(result => result.status).sort(), [0, 8])
    const winner = results.find(result => result.status === 0)
    const loser = results.find(result => result.status === 8)
    assert.equal(winner.results.length, 10)
    assert.ok(winner.results.every(result => result.ready))
    for (const effect of ['authority.cas', 'sql.administrator.switch', 'retire.application', 'retire.sql'])
      assert.equal(winner.effects.filter(value => value === effect).length, 1)
    assert.deepEqual(loser.effects, [])
    assert.equal(loser.ready, false)
    assert.equal(service.contents().fencingToken, 10)
    assert.equal(service.contents().transition.phase, 'complete')
    assert.equal(service.attempts(), 11)
  } finally { await service.close(); rmSync(directory, { recursive: true, force: true }) }
})
