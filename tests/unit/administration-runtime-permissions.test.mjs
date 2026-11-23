import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import {
  validateAdministrationPrincipal, reconcileEntraAdministration, reconcileSqlAdministrator,
  runAdministrationPreflight, preflightOperatorPermissions, readDirectAdminAssignmentCount,
  preflightRuntimeReaderPermissions, inspectRuntimeReaderTerraformState, runtimeReaderCoordinatesMatch,
  deploymentAdministrationConfiguration,
} from '../../infra/scripts/reconcile-entra-administration.mjs'

const id = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const groupId = id(1), userA = id(2), userB = id(3), resourceId = id(4), apiId = id(5), roleId = id(6)
const readerId = id(7), clientId = id(8), clientSpId = id(9), tenantId = id(10), readerClientId = id(13)

function directoryFixture(options = {}) {
  const calls = [], writes = [], assignments = []
  const user = userId => ({ id: userId, accountEnabled: true, userType: 'Member',
    userPrincipalName: `${userId}@example.test`, displayName: 'Synthetic User', mail: null, ...options.user })
  const app = { id: id(11), groupMembershipClaims: 'SecurityGroup', optionalClaims: {},
    appRoles: ['preserved-role'], spa: { redirectUris: ['https://fixture.test/'] } }
  const member = memberId => ({ id: memberId, '@odata.type': '#microsoft.graph.user' })
  const graph = async (url, init = { method: 'GET' }) => {
    calls.push({ url, method: init.method })
    if (options.operatorDenied) throw Object.assign(new Error('Operator directory rights required'), { code: 'operator_directory_permission_missing' })
    const u = new URL(url), path = u.pathname
    if (init.method !== 'GET') {
      writes.push({ path, ...init })
      if (init.method === 'PATCH' && path.includes('/applications/')) Object.assign(app, init.body)
      else if (init.method === 'POST' && path.endsWith('/appRoleAssignedTo')) {
        const created = { ...init.body, principalType: 'Group', id: id(100 + assignments.length) }
        assignments.push(created)
        return structuredClone(created)
      }
      else assert.fail(`Unexpected mutation: ${init.method} ${path}`)
      return {}
    }
    if (path === `/v1.0/groups/${groupId}`) return { id: groupId, displayName: 'Synthetic Administrators',
      securityEnabled: true, mailEnabled: false, groupTypes: [], ...options.group }
    if (path.endsWith('/members')) {
      if (options.empty) return { value: [] }
      if (u.searchParams.has('$skiptoken')) return { value: [member(userB)] }
      return { value: [options.member ?? member(userA)],
        '@odata.nextLink': options.nextLink ?? `${u.origin}${path}?$skiptoken=second` }
    }
    if (path.endsWith('/transitiveMembers')) return { value: options.empty ? [] : [member(userA), options.veto ?? member(userB)] }
    if (path.includes('/users/')) {
      assert.equal(u.searchParams.get('$select'), 'id,accountEnabled,userType,userPrincipalName,displayName,mail')
      return user(path.split('/').at(-1))
    }
    if (path === `/v1.0/servicePrincipals/${resourceId}`) return { id: resourceId, appId: apiId,
      appRoles: [{ id: roleId, value: 'admin', isEnabled: true, allowedMemberTypes: ['User'] }] }
    if (path === `/v1.0/servicePrincipals/${readerId}`) return { id: readerId, appId: readerClientId,
      servicePrincipalType: 'ManagedIdentity', ...options.reader }
    if (path === '/v1.0/applications') return { value: [structuredClone(app)] }
    if (path.includes('/applications/')) return structuredClone(app)
    if (path === '/v1.0/servicePrincipals') {
      if (u.search.includes('00000003-0000-0000-c000-000000000000'))
        return { value: [{ id: id(12), appRoles: ['GroupMember.Read.All', 'User.Read.All', 'Application.Read.All']
          .map((value, i) => ({ id: id(20 + i), value, isEnabled: true, allowedMemberTypes: ['Application'] })) }] }
      return { value: [{ id: clientSpId, appId: clientId, appRoleAssignmentRequired: true }] }
    }
    if (path === `/v1.0/servicePrincipals/${readerId}/appRoleAssignments`)
      return { value: (options.noConsent ? [] : options.consentIndices ?? [0, 1, 2]).map(i =>
        ({ id: `grant-${i}`, principalId: readerId, resourceId: id(12), appRoleId: id(20 + i) })) }
    if (path.endsWith('/appRoleAssignedTo')) return { value: assignments.filter(a => a.resourceId === path.split('/')[3]) }
    assert.fail(`Unexpected read: ${url}`)
  }
  return { graph, calls, writes, app, assignments }
}

const configuration = {
  reuse: true,
  groupObjectId: groupId, individualObjectId: id(99), apiAppClientId: apiId,
  apiServicePrincipalObjectId: resourceId, adminAppRoleId: roleId, groupAssignmentLicensed: true,
  runtimePrincipalIds: [readerId], clientIds: [clientId], tenantId, subscriptionId: 'fixture-subscription',
  sqlTarget: { subscriptionId: 'fixture-subscription', resourceGroup: 'fixture-rg', serverName: 'fixture-server' },
}

function leaseFixture() {
  const events = []
  return { events, assertLease: async () => events.push('lease'),
    recordIntent: async intent => { events.push(['intent', intent]); return 'intent-id' },
    checkpoint: async state => events.push(['checkpoint', state]) }
}

test('runtime reader grant declarations are explicit, read-only and separate from source consent', async () => {
  const main = await readFile(new URL('../../infra/terraform/modules/foundation/entra/main.tf', import.meta.url), 'utf8')
  for (const permission of ['GroupMember.Read.All', 'User.Read.All', 'Application.Read.All']) assert.ok(main.includes(permission))
  assert.match(main, /grant_runtime_reader_consent/)
  assert.match(main, /runtime_verification_principal_ids/)
  assert.doesNotMatch(main, /Directory\.Read\.All|Member\.Read\.Hidden/)
})

test('reuse preflight reads every runtime permission assignment page and never grants', async () => {
  const calls = []
  const graph = async path => {
    calls.push(path)
    if (path.includes('servicePrincipals?$filter=')) return { value: [{ id: 'graph', appRoles: [
      ...['GroupMember.Read.All', 'User.Read.All', 'Application.Read.All'].map((value, i) =>
        ({ id: `role-${i}`, value, isEnabled: true, allowedMemberTypes: ['Application'] })),
    ] }] }
    return path.includes('$skiptoken=next') ? { value: [{ principalId: 'reader', resourceId: 'graph', appRoleId: 'role-2' }] }
      : { value: ['role-0', 'role-1'].map(appRoleId => ({ principalId: 'reader', resourceId: 'graph', appRoleId })),
        '@odata.nextLink': 'https://graph.microsoft.com/v1.0/servicePrincipals/reader/appRoleAssignments?$skiptoken=next' }
  }
  assert.equal((await preflightRuntimeReaderPermissions({ graph, runtimePrincipalIds: ['reader'] })).ready, true)
  assert.ok(calls.some(path => path.includes('$skiptoken=next')))
  await assert.rejects(preflightRuntimeReaderPermissions({ graph: async path => path.includes('$filter=') ? graph(path) : { value: [] },
    runtimePrincipalIds: ['reader'] }), { code: 'runtime_consent_missing' })
})

test('only explicit deployment opt-in inventories missing runtime consent as incomplete', async () => {
  const fixture = directoryFixture({ consentIndices: [0, 2] })
  await assert.rejects(() => reconcileEntraAdministration({ graph: fixture.graph, configuration,
    allowPendingRuntimeConsent: true }), { code: 'configuration_invalid' })
  await assert.rejects(() => reconcileEntraAdministration({ graph: fixture.graph, configuration }),
    { code: 'runtime_consent_missing' })
  const approved = { ...configuration, grantRuntimeReaderConsent: true, runtimeClientIds: [readerClientId] }
  const result = await reconcileEntraAdministration({ graph: fixture.graph, configuration: approved,
    allowPendingRuntimeConsent: true })
  assert.equal(result.productionReady, false)
  assert.equal(result.componentConverged, false)
  assert.ok(result.incomplete.includes('runtime_consent'))
  assert.deepEqual(result.runtimeConsent.assignments.map(assignment => assignment.present), [true, false, true])
  assert.deepEqual(result.runtimeConsent.assignments.map(assignment => assignment.assignmentId), ['grant-0', null, 'grant-2'])
  assert.equal(fixture.writes.length, 0)
  await assert.rejects(() => reconcileEntraAdministration({ graph: fixture.graph,
    configuration: { ...approved, runtimeClientIds: [id(99)] }, allowPendingRuntimeConsent: true }),
  { code: 'runtime_reader_mismatch' })
  await assert.rejects(() => reconcileEntraAdministration({ graph: fixture.graph, configuration: approved,
    mode: 'prepare', allowPendingRuntimeConsent: true }), { code: 'configuration_invalid' })
  await assert.rejects(() => reconcileEntraAdministration({ graph: directoryFixture({ operatorDenied: true }).graph,
    configuration: approved, allowPendingRuntimeConsent: true }), { code: 'operator_directory_permission_missing' })
})

test('runtime client and principal IDs must match their exact per-stack Terraform outputs', () => {
  const config = { includedStacks: ['stack-a', 'stack-b'], runtimePrincipalIds: [id(1), id(2)],
    runtimeClientIds: [id(3), id(4)] }
  const actual = [{ stack: 'stack-a', principalId: id(1), clientId: id(3) },
    { stack: 'stack-b', principalId: id(2), clientId: id(4) }]
  assert.equal(runtimeReaderCoordinatesMatch(config, actual), true)
  assert.equal(runtimeReaderCoordinatesMatch(config, [actual[1], actual[0]]), false)
  assert.equal(runtimeReaderCoordinatesMatch(config, [{ ...actual[0], clientId: id(4) }, actual[1]]), false)
  assert.throws(() => runtimeReaderCoordinatesMatch({ ...config, runtimeClientIds: [] }, actual), { code: 'runtime_reader_missing' })
})

test('Terraform consent readback requires each exact Graph assignment and no extra managed grants', async () => {
  const complete = await preflightRuntimeReaderPermissions({ graph: directoryFixture().graph, runtimePrincipalIds: [readerId] })
  const resources = complete.assignments.map((assignment, i) => ({
    address: `module.entra.azuread_app_role_assignment.runtime_reader["stack-a:${i}"]`,
    type: 'azuread_app_role_assignment',
    values: { principal_object_id: assignment.principalObjectId, resource_object_id: assignment.resourceObjectId,
      app_role_id: assignment.appRoleId,
      id: `/servicePrincipals/${assignment.resourceObjectId}/appRoleAssignedTo/${assignment.assignmentId}` },
  }))
  const state = { values: { root_module: { child_modules: [{ resources }] } } }
  assert.equal(inspectRuntimeReaderTerraformState({ runtimeConsent: complete, state }).ready, true)
  const missingState = structuredClone(state)
  missingState.values.root_module.child_modules[0].resources.pop()
  assert.equal(inspectRuntimeReaderTerraformState({ runtimeConsent: complete, state: missingState }).ready, false)
  const foreignState = structuredClone(state)
  foreignState.values.root_module.child_modules[0].resources[0].values.id += '-different'
  assert.equal(inspectRuntimeReaderTerraformState({ runtimeConsent: complete, state: foreignState }).ready, false)
  const extraState = structuredClone(state)
  extraState.values.root_module.child_modules[0].resources.push({ ...resources[0], address: 'module.entra.azuread_app_role_assignment.runtime_reader["extra"]' })
  assert.equal(inspectRuntimeReaderTerraformState({ runtimeConsent: complete, state: extraState }).ready, false)
  const partial = await preflightRuntimeReaderPermissions({
    graph: directoryFixture({ consentIndices: [0, 2] }).graph, runtimePrincipalIds: [readerId], allowPending: true })
  assert.equal(inspectRuntimeReaderTerraformState({ runtimeConsent: partial, state }).ready, false)
  assert.throws(() => inspectRuntimeReaderTerraformState({ runtimeConsent: complete, state: {} }),
    { code: 'deployment_state_unavailable' })
})

test('complete two-member direct/user/transitive evidence, blank compatibility and fail-closed invalid populated input', async () => {
  const fixture = directoryFixture()
  const evidence = await validateAdministrationPrincipal({ graph: fixture.graph, ...configuration })
  assert.deepEqual(evidence.users.map(u => u.id), [userA, userB])
  assert.equal(evidence.expiresAt - evidence.collectedAt, 300_000)
  assert.equal(fixture.writes.length, 0)
  assert.equal((await validateAdministrationPrincipal({ graph: fixture.graph, groupObjectId: '  ', individualObjectId: userA })).mode, 'individual')
  let called = false
  await assert.rejects(() => validateAdministrationPrincipal({ graph: async () => { called = true },
    groupObjectId: 'malformed', individualObjectId: userA }), { code: 'configuration_invalid' })
  assert.equal(called, false)
})

test('prohibited, partial, missing eligibility, no eligible and foreign continuation all deny without writes', async () => {
  for (const options of [
    { group: { securityEnabled: false } }, { group: { groupTypes: ['Unified'] } },
    { group: { visibility: 'HiddenMembership' } }, { empty: true },
    { user: { accountEnabled: false } }, { user: { accountEnabled: null } }, { user: { userType: null } },
    { user: { userType: 'Guest' } }, { member: { id: userA, '@odata.type': '#microsoft.graph.group' } },
    { veto: { id: id(95), '@odata.type': '#microsoft.graph.servicePrincipal' } },
    { member: { id: userA } }, { nextLink: 'https://foreign.invalid/v1.0/members' },
  ]) {
    const fixture = directoryFixture(options)
    await assert.rejects(() => validateAdministrationPrincipal({ graph: fixture.graph, ...configuration }))
    assert.equal(fixture.writes.length, 0)
  }
})

test('read-only create/reuse component inventory distinguishes operator rights from runtime consent', async () => {
  for (const reuse of [false, true]) {
    const fixture = directoryFixture()
    const result = await reconcileEntraAdministration({ graph: fixture.graph, configuration: { ...configuration, reuse } })
    assert.ok(result.incomplete.includes('application_assignment'))
    assert.equal(result.productionReady, false)
    assert.equal(fixture.writes.length, 0)
  }
  await assert.rejects(() => reconcileEntraAdministration({ graph: directoryFixture({ noConsent: true }).graph, configuration }),
    { code: 'runtime_consent_missing' })
  await assert.rejects(() => reconcileEntraAdministration({ graph: directoryFixture({ operatorDenied: true }).graph, configuration }),
    { code: 'operator_directory_permission_missing' })
  await assert.rejects(() => reconcileEntraAdministration({ graph: directoryFixture().graph,
    configuration: { ...configuration, groupAssignmentLicensed: false } }), { code: 'group_assignment_license_required' })
})

test('fenced reuse prepare preserves manifest/redirects and creates group-only bindings; ten repeats converge', async () => {
  const fixture = directoryFixture(), fence = leaseFixture()
  await assert.rejects(() => reconcileEntraAdministration({ graph: fixture.graph, configuration, mode: 'prepare' }),
    { code: 'transition_fence_required' })
  assert.equal(fixture.writes.length, 0)
  for (let i = 0; i < 10; i++) {
    const result = await reconcileEntraAdministration({ graph: fixture.graph, configuration, mode: 'prepare', fence })
    assert.equal(result.componentConverged, true)
    assert.equal(result.productionReady, false)
  }
  assert.equal(fixture.writes.length, 3) // claims, API group Admin, assignment-required client default binding
  assert.equal(fixture.assignments.length, 2)
  assert.ok(fixture.assignments.every(a => a.principalId === groupId && a.principalType === 'Group'))
  assert.deepEqual(fixture.app.appRoles, ['preserved-role'])
  assert.deepEqual(fixture.app.spa.redirectUris, ['https://fixture.test/'])
  assert.equal(fence.events.filter(e => Array.isArray(e) && e[0] === 'intent').length, 3)
})

test('SQL child-only adoption read/update/read is fenced, drift-safe and never competes with managed ownership', async () => {
  let current = { properties: { sid: id(99), tenantId, administratorType: 'ActiveDirectory', login: 'Prior', azureADOnlyAuthentication: true } }
  const before = structuredClone(current), calls = [], fence = leaseFixture()
  const arm = async (url, init) => {
    assert.match(url, /\/administrators\/ActiveDirectory\?api-version=2023-08-01$/)
    calls.push(init.method)
    if (init.method === 'PUT') current = structuredClone(init.body)
    return structuredClone(current)
  }
  const options = { arm, target: configuration.sqlTarget, tenantId, reuse: true,
    principal: { objectId: groupId, displayName: 'Group' }, mode: 'switch', expectedBefore: before }
  await assert.rejects(() => reconcileSqlAdministrator(options), { code: 'transition_fence_required' })
  await assert.rejects(() => reconcileSqlAdministrator({ ...options, reuse: false, fence }),
    { code: 'managed_administrator_owned_by_terraform' })
  assert.equal(calls.includes('PUT'), false)
  await assert.rejects(() => reconcileSqlAdministrator({ ...options, expectedBefore: { properties: {} }, fence }), { code: 'administrator_drift' })
  const result = await reconcileSqlAdministrator({ ...options, fence })
  assert.equal(result.after.properties.azureADOnlyAuthentication, true)
  assert.equal(result.matches, true)
  assert.deepEqual(result.before, before)
  for (let i = 0; i < 10; i++) await reconcileSqlAdministrator({ ...options, expectedBefore: current, fence })
  assert.equal(calls.filter(m => m === 'PUT').length, 1)
  assert.equal(fence.events.filter(e => Array.isArray(e) && e[0] === 'checkpoint').length, 1)
})

test('wrong tenant/subscription is rejected before Graph, ARM or SQL discovery', async () => {
  for (const account of [{ tenantId: 'other', id: configuration.subscriptionId }, { tenantId, id: 'other' }]) {
    let calls = 0
    await assert.rejects(() => runAdministrationPreflight(configuration, async args => {
      calls++
      assert.deepEqual(args.slice(0, 2), ['account', 'show'])
      return account
    }), { code: 'azure_context_mismatch' })
    assert.equal(calls, 1)
  }
})

test('foreign-tenant Graph token is rejected before resource discovery despite a matching CLI account', async () => {
  const calls = []
  await assert.rejects(() => runAdministrationPreflight(configuration, async args => {
    calls.push(args)
    if (args[1] === 'show') return { tenantId, id: configuration.subscriptionId }
    assert.equal(args[1], 'get-access-token')
    assert.equal(args.includes('--tenant'), false)
    assert.equal(args[args.indexOf('--subscription') + 1], configuration.subscriptionId)
    return { accessToken: `fixture.${Buffer.from(JSON.stringify({
      tid: id(99), aud: '00000003-0000-0000-c000-000000000000', exp: Math.floor(Date.now() / 1000) + 600,
    })).toString('base64url')}.fixture` }
  }), { code: 'operator_directory_permission_missing' })
  assert.equal(calls.length, 2)
})

test('complete CLI preflight executes only injected reads for managed/reused targets and never reports production readiness', async () => {
  for (const reuse of [false,true]) {
    const fixture=directoryFixture(), calls=[]
    const result=await runAdministrationPreflight({...configuration,reuse,reuseSql:reuse},async args=>{
      calls.push(args)
      if(args[0]==='account' && args[1]==='show') return {tenantId,id:configuration.subscriptionId}
      if(args[0]==='account' && args[1]==='get-access-token') {
        assert.equal(args.includes('--tenant'),false)
        assert.equal(args[args.indexOf('--subscription')+1],configuration.subscriptionId)
        return {accessToken:`fixture.${Buffer.from(JSON.stringify({
          tid:tenantId,aud:'00000003-0000-0000-c000-000000000000',exp:Math.floor(Date.now()/1000)+600,
          scp:'GroupMember.Read.All User.Read.All Application.ReadWrite.All AppRoleAssignment.ReadWrite.All',
        })).toString('base64url')}.fixture`}
      }
      assert.equal(args[args.indexOf('--method')+1],'GET')
      const url=args[args.indexOf('--url')+1]
      if(url.includes('/Microsoft.Authorization/permissions?'))
        return {value:[{actions:['Microsoft.Sql/servers/*'],notActions:[]}]}
      if(url.includes('/administrators/ActiveDirectory?')) return {properties:{sid:groupId,tenantId,administratorType:'ActiveDirectory'}}
      assert.ok(url.startsWith('https://graph.microsoft.com/v1.0/'))
      return fixture.graph(url,{method:'GET'})
    })
    assert.equal(result.eligibleMemberCount,2)
    assert.equal(result.sqlAdministratorMatches,true)
    assert.equal(result.productionReady,false)
    assert.ok(result.applicationIncomplete.length>0)
    assert.equal(fixture.writes.length,0)
    assert.ok(calls.some(args=>args.some(arg=>arg.includes('/Microsoft.Authorization/permissions?'))))
  }
})

test('individual CLI preflight needs no group-member scope or group reads', async () => {
  const fixture = directoryFixture()
  const individual = { ...configuration, groupObjectId: '', individualObjectId: userA, groupAssignmentLicensed: false }
  const run = async args => {
    if (args[0] === 'account' && args[1] === 'show') return { tenantId, id: configuration.subscriptionId }
    if (args[0] === 'account' && args[1] === 'get-access-token') return {
      accessToken: `fixture.${Buffer.from(JSON.stringify({
        tid: tenantId, aud: '00000003-0000-0000-c000-000000000000', exp: Math.floor(Date.now() / 1000) + 600,
        scp: 'User.Read.All Application.ReadWrite.All AppRoleAssignment.ReadWrite.All',
      })).toString('base64url')}.fixture`,
    }
    assert.equal(args[args.indexOf('--method') + 1], 'GET')
    const url = args[args.indexOf('--url') + 1]
    if (url.includes('/Microsoft.Authorization/permissions?'))
      return { value: [{ actions: ['Microsoft.Sql/servers/*'], notActions: [] }] }
    if (url.includes('/administrators/ActiveDirectory?'))
      return { properties: { sid: userA, tenantId, administratorType: 'ActiveDirectory' } }
    return fixture.graph(url, { method: 'GET' })
  }
  const result = await runAdministrationPreflight(individual, run)
  assert.equal(result.mode, 'individual')
  assert.equal(result.eligibleMemberCount, 1)
  assert.equal(result.sqlAdministratorMatches, true)
  assert.equal(result.productionReady, false)
  assert.equal(fixture.calls.some(call => call.url.includes('/groups/')), false)
  assert.equal(fixture.writes.length, 0)
  await assert.rejects(() => runAdministrationPreflight({ ...individual, groupObjectId: groupId }, run),
    { code: 'operator_directory_permission_missing' })
})

test('CLI preflight reports approved missing runtime consent as incomplete without making grants', async () => {
  const fixture = directoryFixture({ noConsent: true })
  const environment = { STACK_TARGET: 'stack-a', ENTRA_DEPLOY_TARGET: 'stack-a',
    AZURE_TENANT_ID: tenantId, AZURE_SUBSCRIPTION_ID: configuration.subscriptionId,
    ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID: userA, ENTRA_API_APP_CLIENT_ID: apiId,
    ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID: resourceId, ENTRA_ADMIN_APP_ROLE_ID: roleId,
    ENTRA_STACK_A_CLIENT_ID: clientId, ENTRA_RUNTIME_READER_STACK_A_PRINCIPAL_ID: readerId,
    ENTRA_RUNTIME_READER_STACK_A_CLIENT_ID: readerClientId, ENTRA_GRANT_RUNTIME_READER_CONSENT: 'TRUE',
    ENTRA_REUSE: 'TRUE', AZ_SQL_REUSE: 'TRUE', SQL_RG: 'fixture-rg', SQL_SERVER_NAME: 'fixture-server' }
  const run = async args => {
    if (args[0] === 'account' && args[1] === 'show') return { tenantId, id: configuration.subscriptionId }
    if (args[0] === 'account' && args[1] === 'get-access-token') return {
      accessToken: `fixture.${Buffer.from(JSON.stringify({
        tid: tenantId, aud: '00000003-0000-0000-c000-000000000000', exp: Math.floor(Date.now() / 1000) + 600,
        scp: 'User.Read.All Application.ReadWrite.All AppRoleAssignment.ReadWrite.All',
      })).toString('base64url')}.fixture`,
    }
    assert.equal(args[args.indexOf('--method') + 1], 'GET')
    const url = args[args.indexOf('--url') + 1]
    if (url.includes('/Microsoft.Authorization/permissions?'))
      return { value: [{ actions: ['Microsoft.Sql/servers/*'], notActions: [] }] }
    if (url.includes('/administrators/ActiveDirectory?'))
      return { properties: { sid: userA, tenantId, administratorType: 'ActiveDirectory' } }
    return fixture.graph(url, { method: 'GET' })
  }
  const result = await runAdministrationPreflight(deploymentAdministrationConfiguration(environment), run)
  assert.ok(result.applicationIncomplete.includes('runtime_consent'))
  assert.equal(result.productionReady, false)
  await assert.rejects(() => runAdministrationPreflight(
    deploymentAdministrationConfiguration({ ...environment, ENTRA_GRANT_RUNTIME_READER_CONSENT: 'FALSE' }), run),
  { code: 'runtime_consent_missing' })
  assert.equal(fixture.writes.length, 0)
})

test('operator permission preflight uses server-scoped rights, never product Admin or runtime/source consent', () => {
  const graphClaims = { scp: 'GroupMember.Read.All User.Read.All Application.ReadWrite.All AppRoleAssignment.ReadWrite.All' }
  const armPermissions = { value: [{ actions: ['Microsoft.Sql/servers/*'], notActions: [] }] }
  assert.equal(preflightOperatorPermissions({ graphClaims, armPermissions, principalMode: 'group' }).requiredActions.length, 3)
  assert.throws(() => preflightOperatorPermissions({ graphClaims: { roles: ['admin', 'Application.Read.All'] }, armPermissions, principalMode: 'individual' }),
    { code: 'operator_directory_permission_missing' })
  assert.throws(() => preflightOperatorPermissions({ graphClaims, armPermissions: { value: [{
    actions: ['Microsoft.Sql/servers/*'], notActions: ['*/administrators/write'],
  }] }, principalMode: 'individual' }), { code: 'operator_sql_control_plane_permission_missing' })
  assert.throws(() => preflightOperatorPermissions({ graphClaims, armPermissions, principalMode: 'invalid' }),
    { code: 'configuration_invalid' })
})

test('individual seed checks complete exact User/resource/role assignment pages, not group-derived lookalikes', async () => {
  const paths=[]
  const graph=async path=>{
    paths.push(path)
    if(path.includes('?$select=id,appRoles')) return {id:resourceId,appRoles:[{
      id:roleId,value:'admin',isEnabled:true,allowedMemberTypes:['User'],
    }]}
    if(path.includes('$skiptoken=')) return {value:[{principalId:userA,principalType:'User',resourceId,appRoleId:roleId}]}
    return {value:[{principalId:userA,principalType:'Group',resourceId,appRoleId:roleId},
      {principalId:userA,principalType:'User',resourceId:id(98),appRoleId:roleId}],
    '@odata.nextLink':`https://graph.microsoft.com/v1.0/servicePrincipals/${resourceId}/appRoleAssignedTo?$skiptoken=last`}
  }
  assert.equal(await readDirectAdminAssignmentCount({graph,resourceId,principalId:userA,appRoleId:roleId}),1)
  assert.ok(paths.some(p=>p.includes('$skiptoken=')))
})

test('two competing component writers are fenced; winner converges and retry does not duplicate grants', async () => {
  const fixture = directoryFixture(), winner = leaseFixture()
  const loser = { ...leaseFixture(), assertLease: async () => { throw Object.assign(new Error('Lost lease'), { code: 'lease_lost' }) } }
  const results = await Promise.allSettled([
    reconcileEntraAdministration({ graph: fixture.graph, configuration, mode: 'prepare', fence: winner }),
    reconcileEntraAdministration({ graph: fixture.graph, configuration, mode: 'prepare', fence: loser }),
  ])
  assert.deepEqual(results.map(r => r.status), ['fulfilled','rejected'])
  assert.equal(results[1].reason.code, 'lease_lost')
  assert.equal(fixture.assignments.length, 2)
  assert.equal((await reconcileEntraAdministration({ graph: fixture.graph, configuration })).componentConverged, true)
  assert.equal(fixture.assignments.length, 2)
})
