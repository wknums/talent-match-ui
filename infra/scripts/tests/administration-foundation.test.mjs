import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { prepareAdministrationFoundation, provisionAdministrationFoundation } from '../administration-foundation.mjs'
import { openTransitionJournal, recoverableAdministrationEffect, runtimeAdministrationMatches, runNormalAdministrationApply } from '../reconcile-entra-administration.mjs'
import { syntheticJournalStore } from './fixtures/transition-store.mjs'

const actor = '11111111-1111-4111-8111-111111111111'
const env = { AZURE_SUBSCRIPTION_ID: 'subscription', AZURE_TENANT_ID: 'tenant', APP_AUTH_MODE: 'entra', PROJECT_NAME: 'fixture',
  RESOURCE_GROUP: 'fixture-rg', ENVIRONMENT: 'test', STACK_TARGET: 'stack-b', ENTRA_DEPLOY_TARGET: 'stack-b',
  AZ_SQL_REUSE: 'FALSE', ALLOW_CREATE_AZURE_SQL: 'TRUE', SQL_AAD_ADMIN_OBJECT_ID: actor }
const server = '/subscriptions/subscription/resourceGroups/fixture-rg/providers/Microsoft.Sql/servers/sql-fixture-test'
const database = { id: `${server}/databases/sqldb-fixture-test` }
const generated = {
  SQL_RG: 'fixture-rg', SQL_SERVER_NAME: 'sql-fixture-test', SQL_DATABASE_NAME: 'sqldb-fixture-test',
  SQL_SERVER_FQDN: 'sql-fixture-test.database.windows.net', ENTRA_ADMIN_ENVIRONMENT_KEY: 'test',
  ENTRA_ADMIN_SQL_TARGET_KEY: database.id,
}
const ids = { ENTRA_API_APP_CLIENT_ID: 'api', ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID: 'resource',
  ENTRA_STACK_B_CLIENT_ID: 'client', ENTRA_RUNTIME_READER_STACK_B_CLIENT_ID: 'runtime-client',
  ENTRA_RUNTIME_READER_STACK_B_PRINCIPAL_ID: 'runtime-principal' }
const administrator = { properties: { sid: actor, login: 'operator@example.test',
  tenantId: 'tenant', administratorType: 'ActiveDirectory' } }
const absent = () => Object.assign(new Error('Synthetic ARM absence'), { status: 404 })

test('existing configured SQL and generated identities do not enter foundation apply', async () => {
  const result = await prepareAdministrationFoundation({ ...env, ...generated, ...ids }, {
    operator: { id: actor }, run: async args => { assert.equal(args[2], 'GET'); return database },
    provision: async () => assert.fail('Must not provision an existing environment'),
  })
  assert.deepEqual(result.updates, {})
  assert.equal(result.sharedBootstrapRequired, false)
})

test('new SQL is provisioned before returning generated coordinates for journal initialization', async () => {
  const events = []
  const result = await prepareAdministrationFoundation(env, {
    operator: { id: actor },
    run: async args => {
      const url = args[args.indexOf('--url') + 1]
      assert.equal(args[args.indexOf('--method') + 1], 'GET')
      if (url.includes('/users/')) return { id: actor, accountEnabled: true, userType: 'Member', userPrincipalName: 'operator@example.test' }
      events.push('inspect-absence')
      throw absent()
    },
    provision: async (phase, profile, initial) => {
      assert.equal(phase, 'sql')
      assert.equal(profile.APP_AUTH_MODE, 'entra')
      assert.equal(initial.properties.sid, actor)
      events.push('sql-create-and-profile-sync')
      return generated
    },
  })
  assert.equal(events.at(-1), 'sql-create-and-profile-sync')
  assert.deepEqual(result.updates, generated)
  assert.equal(result.sharedBootstrapRequired, true)
})

test('permission and network errors are never interpreted as permission to create SQL', async () => {
  for (const status of [401, 403, 429, 500]) {
    await assert.rejects(prepareAdministrationFoundation(env, { operator: { id: actor },
      run: async () => { throw Object.assign(new Error('Synthetic read failure'), { status }) },
      provision: async () => assert.fail('Must not provision after failed discovery'),
    }), { status })
  }
  for (const response of [null, {}, undefined, { id: 7 }, { id: '' }]) {
    await assert.rejects(prepareAdministrationFoundation(env, { operator: { id: actor },
      run: async () => response, provision: async () => assert.fail('An unreadable response is not authoritative absence'),
    }), { code: 'deployment_state_unavailable' })
  }
})

test('ambiguous administrator metadata cannot be substituted with the current operator', async () => {
  for (const response of [null, {}, { properties: {} },
    { properties: { ...administrator.properties, tenantId: 'other-tenant' } },
    { properties: { ...administrator.properties, administratorType: 'Sql' } },
    { properties: { ...administrator.properties, sid: 'invalid' } }]) {
    await assert.rejects(prepareAdministrationFoundation(env, {
      operator: { id: actor }, run: async args => {
        const url = args[args.indexOf('--url') + 1]
        if (url.includes('/databases/')) throw absent()
        return response
      },
      provision: async () => assert.fail('Unreadable administrator evidence must stop bootstrap'),
    }), { code: 'sql_administrator_unavailable' })
  }
})

test('a fresh-environment plan reports SQL bootstrap without provisioning or synchronizing state', async () => {
  const result = await prepareAdministrationFoundation(env, { operator: { id: actor }, readOnly: true,
    run: async args => {
      if (args.some(arg => arg.includes('/users/')))
        return { id: actor, accountEnabled: true, userType: 'Member', userPrincipalName: 'operator@example.test' }
      throw absent()
    },
    provision: async () => assert.fail('Read-only planning must not provision SQL or write the profile'),
  })
  assert.equal(result.sqlBootstrapRequired, true)
  assert.deepEqual(result.updates, {})
})

test('missing SQL refuses reuse mode, unapproved creation, stack-b-only and mismatched initial operator', async () => {
  for (const change of [{ AZ_SQL_REUSE: 'TRUE', ...generated }, { ALLOW_CREATE_AZURE_SQL: 'FALSE' },
    { ENTRA_DEPLOY_TARGET: 'stack-b-only' }, { SQL_AAD_ADMIN_OBJECT_ID: 'another-operator' }]) {
    await assert.rejects(prepareAdministrationFoundation({ ...env, ...change }, {
      operator: { id: actor }, run: async () => { throw absent() },
      provision: async () => assert.fail('Must not provision an unapproved target'),
    }))
  }
})

test('initial SQL operator matching accepts the same immutable GUID in uppercase', async () => {
  const id = 'abcdefab-1111-4111-8111-111111111111'
  const result = await prepareAdministrationFoundation({ ...env, SQL_AAD_ADMIN_OBJECT_ID: id.toUpperCase() }, {
    operator: { id }, readOnly: true,
    run: async args => {
      if (args.some(value => value.includes('/users/')))
        return { id, accountEnabled: true, userType: 'Member', userPrincipalName: 'operator@example.test' }
      throw absent()
    },
    provision: async () => assert.fail('Planning must remain read-only'),
  })
  assert.equal(result.sqlBootstrapRequired, true)
})

test('shared foundation runs under a real journal intent and resumes from actual output read-back', async () => {
  const storage = syntheticJournalStore()
  const journal = await openTransitionJournal({ tenantId: 'tenant', targetKey: 'fixture/sql',
    owner: actor, transitionId: 'foundation', desiredFingerprint: 'desired',
    candidateConfiguration: { mode: 'individual', authorityVersion: 1, legacyIndividualObjectId: actor } }, storage)
  let actual = { api: null }, mutations = 0, syncs = 0
  const adapters = { journal, run: async () => administrator, effect: recoverableAdministrationEffect,
    outputs: async () => structuredClone(actual),
    provision: async phase => {
      await journal.assertLease()
      if (phase === 'shared') {
        assert.ok(journal.snapshot().transition.operations.some(operation => operation.operation === 'foundation.prepare'
          && operation.result === 'pending'))
        mutations++; actual = { api: 'generated-api' }
      } else { assert.equal(phase, 'sync-shared'); syncs++ }
      return ids
    } }
  try {
    assert.deepEqual(await provisionAdministrationFoundation({ ...env, ...generated }, adapters), ids)
    assert.deepEqual(await provisionAdministrationFoundation({ ...env, ...generated }, adapters), ids)
    assert.equal(mutations, 1)
    assert.equal(syncs, 2)
    assert.equal(journal.snapshot().transition.operations[0].result, 'verified')
  } finally { await journal.close() }
})

function planStatus(mode, change, drift = [], approval = {}) {
  const source = readFileSync(new URL('../lib/common.sh', import.meta.url), 'utf8')
  const start = source.indexOf('let text="";')
  const end = source.indexOf("\n});'", start)
  assert.ok(start >= 0 && end > start)
  const stdin = new EventEmitter()
  const process = { stdin, env: { ADMIN_PLAN_MODE: mode, ...approval } }
  runInNewContext(source.slice(start, end + '\n});'.length), {
    process, structuredClone, console: { error() {} },
  })
  stdin.emit('data', JSON.stringify({ resource_changes: [change], resource_drift: drift }))
  stdin.emit('end')
  return process.exitCode ?? 0
}

test('pre-journal SQL plan permits only initial SQL creation and rejects modifications, Graph and deleted-state recreation', () => {
  const sql = { mode: 'managed', address: 'module.sql.azurerm_mssql_database.main[0]',
    type: 'azurerm_mssql_database', change: { actions: ['create'] } }
  assert.equal(planStatus('sql-bootstrap', sql), 0)
  for (const actions of [['update'], ['delete'], ['delete', 'create']])
    assert.equal(planStatus('sql-bootstrap', { ...sql, change: { actions } }), 4)
  assert.equal(planStatus('sql-bootstrap', { ...sql, address: 'module.entra.azuread_application.api[0]',
    type: 'azuread_application' }), 4)
  assert.equal(planStatus('sql-bootstrap', sql, [{ change: { actions: ['delete'] } }]), 4)
  assert.equal(planStatus('shared-bootstrap', { ...sql, change: { actions: ['update'] } }), 4)
  assert.equal(planStatus('shared-bootstrap', sql), 4)
  assert.equal(planStatus('', sql), 4)
  assert.equal(planStatus('shared-bootstrap', { mode: 'managed', type: 'azurerm_user_assigned_identity',
    address: 'module.identities.azurerm_user_assigned_identity.stack_b[0]', change: { actions: ['create'] } }), 0)
  assert.equal(planStatus('shared-bootstrap', { mode: 'managed', type: 'azuread_app_role_assignment',
    address: 'module.entra.azuread_app_role_assignment.runtime_reader["stack_b:User.Read.All"]',
    change: { actions: ['create'] } }), 4)
})

const identityUpgradeApproval = { AZ_SQL_ALLOW_IDENTITY_UPGRADE: 'TRUE', TF_VAR_entra_administration_stage: 'prepare' }
const identityUpgrade = {
  mode: 'managed', type: 'azurerm_mssql_server', address: 'module.sql.azurerm_mssql_server.main[0]',
  change: {
    actions: ['update'],
    before: { id: server, name: 'sql-fixture-test', identity: [], minimum_tls_version: '1.2',
      azuread_administrator: [{ object_id: actor, login_username: 'Operator', azuread_authentication_only: true }] },
    after: { id: server, name: 'sql-fixture-test', identity: [{ type: 'SystemAssigned', principal_id: null, tenant_id: null }],
      minimum_tls_version: '1.2',
      azuread_administrator: [{ object_id: actor, login_username: 'Operator', azuread_authentication_only: true }] },
    after_unknown: { identity: [{ principal_id: true, tenant_id: true }] },
  },
}

test('identity-only SQL upgrades require explicit preparation approval in every plan mode', () => {
  for (const mode of ['sql-bootstrap', 'shared-bootstrap', '']) {
    assert.equal(planStatus(mode, identityUpgrade), 4)
    assert.equal(planStatus(mode, identityUpgrade, [], { ...identityUpgradeApproval, AZ_SQL_ALLOW_IDENTITY_UPGRADE: 'FALSE' }), 4)
    assert.equal(planStatus(mode, identityUpgrade, [], { ...identityUpgradeApproval, TF_VAR_entra_administration_stage: 'sql_switched' }), 4)
    assert.equal(planStatus(mode, identityUpgrade, [], identityUpgradeApproval), 0)
    const known = structuredClone(identityUpgrade)
    known.change.after.identity[0] = { type: 'SystemAssigned', principal_id: actor, tenant_id: actor }
    known.change.after_unknown = {}
    assert.equal(planStatus(mode, known, [], identityUpgradeApproval), 0)
  }
})

test('identity upgrade plans accept unset computed IDs without Terraform unknown markers', () => {
  for (const mode of ['sql-bootstrap', 'shared-bootstrap', '']) {
    for (const unknown of [{}, { identity: [{ principal_id: false, tenant_id: false }] }]) {
      const change = structuredClone(identityUpgrade)
      change.change.after_unknown = unknown
      assert.equal(planStatus(mode, change), 4)
      assert.equal(planStatus(mode, change, [], identityUpgradeApproval), 0)
      delete change.change.after.identity[0].principal_id
      delete change.change.after.identity[0].tenant_id
      assert.equal(planStatus(mode, change, [], identityUpgradeApproval), 0)
    }
  }
})

test('identity upgrade approval never permits replacement, authority drift, other identity changes or unknown settings', () => {
  const mutations = [
    item => { item.change.actions = ['delete', 'create'] },
    item => { item.address = 'module.other.azurerm_mssql_server.main[0]' },
    item => { item.mode = 'data' },
    item => { item.change.after.id = `${server}-other` },
    item => { item.change.before.identity = [{ type: 'SystemAssigned', principal_id: actor, tenant_id: actor }] },
    item => { item.change.after.identity[0].type = 'SystemAssigned, UserAssigned' },
    item => { item.change.after.identity[0].identity_ids = ['another-identity'] },
    item => { item.change.after.identity = [] },
    item => { item.change.before.identity = [{ type: 'SystemAssigned', principal_id: actor, tenant_id: actor }];
      item.change.after.identity = []; item.change.after_unknown = {} },
    item => { item.change.after.minimum_tls_version = '1.0' },
    item => { item.change.after.azuread_administrator[0].object_id = 'another-administrator' },
    item => { item.change.after.azuread_administrator[0].azuread_authentication_only = false },
    item => { item.change.after_unknown.azuread_administrator = [{ object_id: true }] },
    item => { item.change.after_unknown.tags = true },
    item => { item.change.after_unknown.identity[0].type = true },
    item => { item.change.after_unknown.identity = true },
    item => { item.change.after_unknown.identity[0].identity_ids = true },
    item => { item.change.after_unknown.identity[0].unrecognized = true },
    item => { item.change.after.identity[0].principal_id = 'invalid-principal' },
  ]
  for (const mode of ['sql-bootstrap', 'shared-bootstrap', '']) {
    for (const mutate of mutations) {
      const change = structuredClone(identityUpgrade)
      mutate(change)
      assert.equal(planStatus(mode, change, [], identityUpgradeApproval), 4, `${mode || 'normal'}: ${mutate}`)
    }
  }
  for (const mode of ['sql-bootstrap', 'shared-bootstrap'])
    assert.equal(planStatus(mode, identityUpgrade, [{ change: { actions: ['delete'] } }], identityUpgradeApproval), 4)
})

test('runtime settings matching rejects stale authority inputs and the wrong managed identity', () => {
  const profile = { ...ids, ...generated, AZURE_TENANT_ID: 'tenant', ENTRA_ADMIN_APP_ROLE_ID: 'role',
    ENTRA_ADMIN_ENVIRONMENT_KEY: 'test', ENTRA_ADMIN_SQL_TARGET_KEY: 'sql' }
  const settings = Object.entries(profile).map(([name, value]) => ({ name, value }))
  settings.push({ name: 'AZURE_CLIENT_ID', value: ids.ENTRA_RUNTIME_READER_STACK_B_CLIENT_ID },
    { name: 'ENTRA_RUNTIME_READER_CLIENT_ID', value: ids.ENTRA_RUNTIME_READER_STACK_B_CLIENT_ID },
    { name: 'AZURE_SQL_SERVER_FQDN', value: generated.SQL_SERVER_FQDN },
    { name: 'AZURE_SQL_DATABASE_NAME', value: generated.SQL_DATABASE_NAME })
  const identity = { userAssignedIdentities: { synthetic: {
    clientId: ids.ENTRA_RUNTIME_READER_STACK_B_CLIENT_ID, principalId: ids.ENTRA_RUNTIME_READER_STACK_B_PRINCIPAL_ID } } }
  assert.equal(runtimeAdministrationMatches(profile, 'b', settings, identity), true)
  assert.equal(runtimeAdministrationMatches(profile, 'b', settings.filter(item => item.name !== 'ENTRA_ADMIN_ENVIRONMENT_KEY'), identity), false)
  assert.equal(runtimeAdministrationMatches(profile, 'b', settings, { userAssignedIdentities: {} }), false)
  assert.equal(runtimeAdministrationMatches({ ...profile, SQL_DATABASE_NAME: 'another-database' }, 'b', settings, identity), false)
})

test('fresh deployment creates SQL, opens its journal, provisions shared identities, then runs full preflight', async () => {
  const events = [], storage = syntheticJournalStore()
  const profile = { ...env, ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID: actor, ENTRA_BOOTSTRAP_ORGANIZATION_NAME: 'Initial',
    ENTRA_BOOTSTRAP_DEPARTMENT_NAME: 'Initial' }
  const run = async args => {
    if (args[1] === 'show') return { tenantId: 'tenant', id: 'subscription', user: { type: 'user' } }
    if (args[1] === 'get-access-token') return { accessToken: `x.${Buffer.from(JSON.stringify({
      tid: 'tenant', aud: '00000003-0000-0000-c000-000000000000', exp: Date.now() / 1000 + 300,
      scp: 'User.Read.All Application.ReadWrite.All AppRoleAssignment.ReadWrite.All',
    })).toString('base64url')}.x` }
    const url = args[args.indexOf('--url') + 1]
    if (url.includes('/me?')) return { id: actor }
    if (url.includes('/users/')) return { id: actor, accountEnabled: true, userType: 'Member',
      userPrincipalName: 'operator@example.test', displayName: 'Operator' }
    throw new Error('Unsealed fresh-deployment call')
  }
  await assert.rejects(runNormalAdministrationApply(profile, {
    run,
    foundation: async () => { events.push('sql-create'); return { updates: generated, sharedBootstrapRequired: true } },
    dependencies: async (configuration, selected) => {
      events.push('sql-connect')
      assert.equal(selected.SQL_DATABASE_NAME, generated.SQL_DATABASE_NAME)
      assert.equal(configuration.environmentKey, 'test')
      return { readCommitted: async () => null, canBootstrapFoundation: async () => true,
        readInitialContext: async () => ({ organizationId: 'org', departmentId: 'dept' }),
        close: async () => { events.push('close') } }
    },
    openJournal: async request => { events.push('sql-journal'); return openTransitionJournal(request, storage) },
    provisionFoundation: async (_selected, { journal }) => {
      await journal.assertLease()
      events.push('shared-create-and-sync')
      return ids
    },
    preflight: async configuration => {
      events.push('full-preflight')
      assert.equal(configuration.apiAppClientId, ids.ENTRA_API_APP_CLIENT_ID)
      throw Object.assign(new Error('Fixture stop before deployment effects'), { code: 'fixture_stop' })
    },
  }), { code: 'fixture_stop' })
  assert.deepEqual(events, ['sql-create', 'sql-connect', 'sql-journal', 'shared-create-and-sync', 'full-preflight', 'close'])
})

test('actual SQL bootstrap shell targets only SQL and persists coordinates without generated application IDs', { timeout: 120_000 }, () => {
  const directory = mkdtempSync(join(tmpdir(), 'foundation-shell-'))
  const profile = join(directory, 'profile.env')
  const capture = join(directory, 'plan-arguments')
  const output = value => ({ value, sensitive: false })
  const snapshot = {
    sql_server_id: output(server), sql_server_name: output(generated.SQL_SERVER_NAME),
    sql_database_name: output(generated.SQL_DATABASE_NAME), sql_server_fqdn: output(generated.SQL_SERVER_FQDN),
    app_insights_connection_string: { sensitive: true, value: 'must-not-be-persisted' },
  }
  const inputs = {
    ...env, ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID: actor, SQL_AAD_ADMIN_LOGIN: 'operator@example.test',
    ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID: '', ENTRA_ADMIN_ENVIRONMENT_KEY: '', ENTRA_ADMIN_SQL_TARGET_KEY: '',
    SQL_RG: '', SQL_SERVER_NAME: '', SQL_DATABASE_NAME: '',
    ENTRA_API_APP_CLIENT_ID: '', ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID: '', ENTRA_STACK_B_CLIENT_ID: '',
    AZURE_LOCATION: 'swedencentral', AZ_SQL_BOOTSTRAP_ENABLED: 'FALSE',
    ENTRA_GRANT_RUNTIME_READER_CONSENT: 'FALSE',
    AZ_KEY_VAULT_ENABLED: 'FALSE', AZ_APIM_ENABLED: 'FALSE', AZ_APP_INSIGHTS_ENABLED: 'FALSE',
    AZ_IDENTITIES_REUSE: 'FALSE', AZ_VNET_REUSE: 'FALSE', ENTRA_REUSE: 'FALSE',
    ENTRA_API_IDENTIFIER_URI: 'api://fixture', ENTRA_API_SCOPE_ID: '00000000-0000-0000-0000-000000000010',
    ENTRA_ADMIN_APP_ROLE_ID: '00000000-0000-0000-0000-000000000011',
    ENTRA_ORGANIZATION_ADMIN_APP_ROLE_ID: '00000000-0000-0000-0000-000000000012',
    ENTRA_RECRUITER_APP_ROLE_ID: '00000000-0000-0000-0000-000000000013',
    ENTRA_BUSINESS_PANEL_APP_ROLE_ID: '00000000-0000-0000-0000-000000000014', ENTRA_STACK_B_REDIRECT_URIS: 'https://fixture.test/',
  }
  const original = Object.entries(inputs).map(([key, value]) => `${key}=${value}`).join('\n')
  writeFileSync(profile, original)
  try {
    const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash'
    const invoke = () => spawnSync(bash, ['-c', `
set -euo pipefail
az() {
 case "$*" in
  "account show --query tenantId --output tsv") printf 'tenant\\n';;
  "account show --query id --output tsv") printf 'subscription\\n';;
  "group exists"*) printf 'false\\n';;
  *) echo "Unexpected Azure command" >&2; return 90;;
 esac
}
terraform() {
 case "$1" in
  plan)
    printf '%s\\n' "$*" > "$TEST_CAPTURE"
    [[ "$TF_VAR_subscription_id" == "$AZURE_SUBSCRIPTION_ID" ]]
    [[ "$TF_VAR_entra_grant_runtime_reader_consent" == false ]];;
  show) printf '%s\\n' "$TEST_PLAN";;
  output) printf '%s\\n' "$TEST_OUTPUTS";;
 esac
}
export -f az terraform
bash "$TEST_SCRIPT" "$TEST_PROFILE" sql
`], { encoding: 'utf8', env: { ...process.env, ...inputs, TF_VAR_subscription_id: 'stale-ambient-subscription',
      FOUNDATION_ADMIN_ID: actor, FOUNDATION_ADMIN_LOGIN: 'operator@example.test',
      TEST_PROFILE: profile, TEST_CAPTURE: capture, TEST_OUTPUTS: JSON.stringify(snapshot),
      TEST_PLAN: JSON.stringify({ resource_changes: [{ mode: 'managed', type: 'azurerm_mssql_database',
        address: 'module.sql.azurerm_mssql_database.main[0]', change: { actions: ['create'] } }] }),
      TEST_SCRIPT: fileURLToPath(new URL('../bootstrap-administration-foundation.sh', import.meta.url)) } })
    const result = invoke()
    if (result.error) throw result.error
    assert.equal(result.status, 0, result.stderr)
    assert.equal(JSON.parse(result.stdout).SQL_SERVER_NAME, generated.SQL_SERVER_NAME)
    assert.ok(readFileSync(capture, 'utf8').includes('-target=module.sql'))
    const saved = readFileSync(profile, 'utf8')
    assert.ok(saved.includes('ENTRA_ADMIN_ENVIRONMENT_KEY="test"'))
    assert.ok(saved.includes('ENTRA_API_APP_CLIENT_ID=\n'))
    assert.equal((saved + result.stdout + result.stderr).includes('must-not-be-persisted'), false)
    rmSync(capture)
    writeFileSync(profile, original.replace(`ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID=${actor}`,
      'ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID=22222222-2222-4222-8222-222222222222'))
    const changed = invoke()
    assert.notEqual(changed.status, 0)
    assert.ok(changed.stderr.includes('profile changed'))
    assert.throws(() => readFileSync(capture), { code: 'ENOENT' })
  } finally { rmSync(directory, { recursive: true, force: true }) }
})

test('shared runtime exports preserve integration, cross-client trust and telemetry without logging sensitive output', () => {
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash'
  const invoke = missing => spawnSync(bash, ['-c', `
set -euo pipefail
source "$TEST_COMMON"
get_terraform_output() {
 case "$2" in
  integration_subnet_id) [[ "$TEST_MISSING_SUBNET" == true ]] || printf '/subscriptions/synthetic/subnets/integration';;
  entra_stack_a_client_id) printf 'client-a';;
  entra_stack_b_client_id) printf 'client-b';;
  app_insights_connection_string) printf 'private-insights-marker';;
  *) printf 'public-value';;
 esac
}
export AZ_VNET_REUSE=TRUE TF_VAR_enable_app_insights=true
export_shared_runtime_tf_vars synthetic-root
[[ "$TF_VAR_app_insights_connection_string" == private-insights-marker ]]
printf '%s|%s|%s\\n' "$TF_VAR_integration_subnet_id" "$TF_VAR_entra_stack_a_client_id" "$TF_VAR_entra_stack_b_client_id"
`], { encoding: 'utf8', env: { ...process.env, TEST_MISSING_SUBNET: String(missing),
    TEST_COMMON: fileURLToPath(new URL('../lib/common.sh', import.meta.url)) } })
  const valid = invoke(false)
  assert.equal(valid.status, 0, valid.stderr)
  assert.equal(valid.stdout.trim(), '/subscriptions/synthetic/subnets/integration|client-a|client-b')
  assert.equal((valid.stdout + valid.stderr).includes('private-insights-marker'), false)
  const missing = invoke(true)
  assert.notEqual(missing.status, 0)
  assert.ok(missing.stderr.includes('refusing to remove runtime network integration'))
})
