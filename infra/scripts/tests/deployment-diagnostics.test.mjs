import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspectDeploymentCommandOutput, describeDeploymentFailure, printDeploymentOutcome } from '../deployment-diagnostics.mjs'
import { runDeploymentCommand } from '../reconcile-entra-administration.mjs'

test('SQL workload failures identify only affected identities and their exact missing roles', () => {
  const failure = describeDeploymentFailure('sql_workload_access_required', {
    pendingOperation: 'workload.bootstrap', sqlTarget: { server: 'fixture.database.windows.net', database: 'fixture' },
    workloadAccess: [
      { stack: 'stack-a', identityName: 'node-runtime', principalObjectId: 'node-principal',
        missing: ['db_datareader', 'db_datawriter', 'db_ddladmin'], privateToken: 'private-marker' },
      { stack: 'stack-b', identityName: 'blazor-runtime', principalObjectId: 'blazor-principal',
        missing: ['db_ddladmin'] },
      { stack: 'stack-b', identityName: 'already-ready', principalObjectId: 'ready-principal', missing: [] },
    ],
  })
  assert.deepEqual(failure.missingSqlAccess, [
    { stack: 'stack-a', identityName: 'node-runtime', principalObjectId: 'node-principal',
      missingRoles: ['db_datareader', 'db_datawriter', 'db_ddladmin'] },
    { stack: 'stack-b', identityName: 'blazor-runtime', principalObjectId: 'blazor-principal', missingRoles: ['db_ddladmin'] },
  ])
  assert.equal(JSON.stringify(failure).includes('private-marker'), false)
  const lines = []
  printDeploymentOutcome({ exitCode: 7, failure }, line => lines.push(line))
  assert.ok(lines.some(line => line === '[SQL TARGET] fixture.database.windows.net / fixture'))
  assert.ok(lines.some(line => line.includes('stack-a: node-runtime') && line.includes('db_datareader, db_datawriter, db_ddladmin')))
  assert.ok(lines.some(line => line.includes('stack-b: blazor-runtime') && line.endsWith('needs db_ddladmin')))
  assert.equal(lines.some(line => line.includes('already-ready')), false)
})

test('missing Terraform input identifies its step and variable without returning private command output', () => {
  const privateValue = 'private-settings-marker'
  const failure = inspectDeploymentCommandOutput(`
${privateValue}
[deployment-step] shared:init
[deployment-step] shared:plan
\u001b[31mError: No value for required variable\u001b[0m
  2: variable "subscription_id" {
`, 'deployment-command', 1)
  assert.deepEqual(failure, { step: 'shared:plan', exitCode: 1,
    category: 'missing_terraform_variable', variable: 'subscription_id' })
  const description = describeDeploymentFailure('runtime_deployment_failed', { commandFailure: failure })
  assert.equal(description.failedStep, 'shared:plan')
  assert.ok(description.action.includes('selected profile'))
  assert.equal(JSON.stringify(description).includes(privateValue), false)
})

test('common child errors have specific corrective guidance, while unknown output stays private', () => {
  for (const [text, category] of [
    ['Authorization_RequestDenied: private directory details', 'permission_denied'],
    ['ForbiddenByFirewall: private network details', 'network_denied'],
    ['RequestDisallowedByPolicy: private policy details', 'policy_denied'],
    ['Failed to load plugin schemas: private provider details', 'provider_unavailable'],
    ['NU1903: private package details', 'dependency_validation_failed'],
    ['CS0246: private compiler details', 'build_failed'],
    ['A resource already exists and must be imported', 'existing_resource'],
    ['dotnet: command not found', 'tool_missing'],
    ['Unsupported argument: private argument value', 'configuration_invalid'],
    ['unrecognized private error details', 'unknown'],
  ]) {
    const failure = inspectDeploymentCommandOutput(text, 'stack-b:package', 1)
    assert.equal(failure.category, category)
    const description = describeDeploymentFailure('runtime_deployment_failed', { commandFailure: failure })
    assert.ok(description.summary && description.action)
    assert.equal(JSON.stringify(description).includes(text), false)
  }
})

test('Graph runtime-consent denial identifies the exact permission boundary without leaking identity or provider payloads', () => {
  const text = `[deployment-step] shared:apply
Error: Could not create app role assignment
with module.entra.azuread_app_role_assignment.runtime_reader["stack_b:User.Read.All"],
403 Forbidden: Authorization_RequestDenied: Insufficient privileges to complete the operation.
principalId=private-principal-marker token=private-token-marker`
  const failure = inspectDeploymentCommandOutput(text, 'shared:apply', 1)
  assert.deepEqual(failure.permissionTargets, ['runtime_graph_consent'])
  const detail = describeDeploymentFailure('runtime_deployment_failed', { commandFailure: failure })
  assert.ok(detail.summary.includes('Microsoft Graph'))
  assert.ok(detail.action.includes('Privileged Role Administrator'))
  assert.ok(detail.action.includes('application tenant'))
  assert.ok(detail.action.includes('refreshed CLI token'))
  assert.ok(detail.action.includes('not sufficient'))
  assert.equal(JSON.stringify(detail).includes('private-'), false)
  const lines = []
  printDeploymentOutcome({ exitCode: 7, commandFailure: failure, failure: detail }, line => lines.push(line))
  assert.ok(lines.some(line => line.startsWith('[ACCESS]') && line.includes('Microsoft Graph')))
})

test('multiple permission-denied resources retain their independent corrective actions', () => {
  const text = `Error: app role assignment failed
  with module.entra.azuread_app_role_assignment.runtime_reader["stack_a:Application.Read.All"],
  403 Authorization_RequestDenied
Error: key update failed
  with module.key_vault.azapi_resource.bulk_auth[0],
  403 ForbiddenByRbac`
  const failure = inspectDeploymentCommandOutput(text, 'shared:apply', 1)
  assert.deepEqual(failure.permissionTargets, ['runtime_graph_consent', 'key_vault_key'])
  const detail = describeDeploymentFailure('runtime_deployment_failed', { commandFailure: failure })
  assert.equal(detail.affectedPermissions.length, 2)
  assert.ok(detail.action.includes('key-management authority'))
})

test('planned resources alone do not attribute an unrelated permission error to runtime consent', () => {
  const text = `module.entra.azuread_app_role_assignment.runtime_reader["stack_a:User.Read.All"]: Creating...
Error: Unrelated permission error
  with private_resource.unknown,
  403 AuthorizationFailed`
  assert.equal(inspectDeploymentCommandOutput(text, 'shared:apply', 1).permissionTargets, undefined)
})

test('SQL firewall and migration errors explain the required correction without exposing raw messages', () => {
  const firewall = describeDeploymentFailure('ELOGIN', {
    message: "Client with IP address 'private-address-marker' is not allowed to access the server.",
  })

  assert.ok(firewall.summary.includes('network address'))
  assert.ok(firewall.action.includes('private network'))
  assert.equal(JSON.stringify(firewall).includes('private-address-marker'), false)
  const sql = describeDeploymentFailure('EREQUEST', { sqlError: { number: 1911, operation: 'legacy.authority.import' } })
  assert.equal(sql.failedStep, 'legacy.authority.import')
  assert.ok(sql.action.includes('retired v3 bulk columns must not be restored'))
})

test('timeouts identify the stalled operation and warn when current external state could not be rechecked', () => {
  const failure = describeDeploymentFailure('sql_operation_timeout', { timedOutOperation: 'runtime SQL role inventory' })
  assert.equal(failure.failedStep, 'runtime SQL role inventory')
  assert.ok(failure.action.includes('read back'))
  const lines = []
  printDeploymentOutcome({ exitCode: 6, failure, failureReadback: { code: 'sql_operation_timeout' } },
    line => lines.push(line))
  assert.ok(lines.some(line => line.includes('Current external state could not be rechecked')))
  assert.ok(lines.some(line => line.includes('runtime SQL role inventory')))
  assert.equal(lines.some(line => line.startsWith('[OK]')), false)
})

test('human-readable failure and selected-runtime success are scoped without changing the JSON contract', () => {
  const lines = []
  const commandFailure = { step: 'shared:plan', exitCode: 1, category: 'missing_terraform_variable', variable: 'subscription_id' }
  const result = { exitCode: 7, recoveryCode: 'runtime_deployment_failed', transitionId: 'transition',
    commandFailure, failure: describeDeploymentFailure('runtime_deployment_failed', { commandFailure }) }
  const before = structuredClone(result)
  printDeploymentOutcome(result, line => lines.push(line))
  assert.ok(lines.some(line => line.includes('Planning changes for shared infrastructure')))
  assert.ok(lines.some(line => line.includes('Missing Terraform variable: subscription_id')))
  assert.ok(lines.some(line => line.startsWith('[NEXT]')))
  assert.deepEqual(result, before)
  lines.length = 0
  printDeploymentOutcome({ exitCode: 0, scope: 'selected-runtime-deployment', deployedStacks: ['stack-b'] },
    line => lines.push(line))
  assert.ok(lines[0].includes('stack-b'))
  assert.ok(lines[0].includes('global administration readiness was not certified'))
})

test('the real child runner captures stdout and stderr failure metadata but never emits their contents', async () => {
  await assert.rejects(runDeploymentCommand(process.execPath, ['-e', `
    console.log("private-output-marker");
    console.error("[deployment-step] shared:plan");
    console.error('Error: No value for required variable\\nvariable "subscription_id" {');
    process.exit(2);
  `]), error => {
    assert.equal(error.code, 'runtime_deployment_failed')
    assert.deepEqual(error.commandFailure, { step: 'shared:plan', exitCode: 2,
      category: 'missing_terraform_variable', variable: 'subscription_id' })
    assert.equal(error.message.includes('private-output-marker'), false)
    return true
  })
})

test('the existing Terraform plan-rejection classification is preserved', async () => {
  await assert.rejects(runDeploymentCommand(process.execPath, ['-e', `
    console.error("[deployment-step] shared:plan-check");
    console.error("Administration plan includes an unapproved runtime grant or deletes/replaces a preserved resource");
    process.exit(4);
  `]), error => {
    assert.equal(error.code, 'administration_plan_review_required')
    assert.equal(error.commandFailure.step, 'shared:plan-check')
    assert.equal(error.commandFailure.category, 'plan_rejected')
    return true
  })

})

test('missing child executables return actionable metadata instead of a raw process error', async () => {
  await assert.rejects(runDeploymentCommand('synthetic-deployment-executable-does-not-exist', [],
    { ...process.env, ADMIN_COMMAND_STEP: 'stack-b:package' }), error => {
    assert.equal(error.code, 'runtime_deployment_failed')
    assert.deepEqual(error.commandFailure, { step: 'stack-b:package', exitCode: null, category: 'tool_missing' })
    const guidance = describeDeploymentFailure(error.code, { commandFailure: error.commandFailure })
    assert.ok(guidance.action.includes('PATH'))
    return true
  })
})
