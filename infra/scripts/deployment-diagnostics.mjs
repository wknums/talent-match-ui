const guidance = {
  configuration_invalid: ['The deployment profile is incomplete or inconsistent.', 'Correct the named profile setting, then rerun plan with the same environment and target.'],
  azure_context_mismatch: ['The active Azure login does not match the deployment profile.', 'Explicitly select the profile’s application tenant and subscription; do not edit the profile to match an unintended login.'],
  runtime_consent_missing: ['An included runtime identity lacks required Microsoft Graph application-read permissions.', 'Choose approved Terraform-managed grants or have the directory administrator provision them. These grants belong in the application tenant, not the M365 source tenant.'],
  operator_directory_permission_missing: ['The deployment operator lacks required directory permissions.', 'Have the application-tenant administrator approve the operator’s required Graph permissions. Runtime consent and Azure Contributor do not grant operator directory rights.'],
  runtime_incompatible: ['An included runtime or its settings do not meet the deployment requirements.', 'Check the selected app’s build metadata, SQL settings and managed identity. Administrator changes require all included runtimes; unchanged-authority updates deploy only the selected runtime.'],
  runtime_reader_mismatch: ['A runtime managed identity does not match the selected profile or Terraform outputs.', 'Verify each included stack’s client ID and principal object ID against its actual managed identity. Do not replace identities to bypass the check.'],
  runtime_reader_missing: ['An included runtime’s managed-identity coordinates are missing.', 'Synchronize the selected profile from its correct Terraform workspace, then verify its client and principal IDs.'],
  runtime_consent_state_pending: ['Runtime permissions or their Terraform ownership are not yet verified.', 'Allow directory propagation, then check exact assignments and ownership before resuming. Do not recreate or adopt independently managed grants automatically.'],
  administration_plan_review_required: ['The Terraform safety check rejected the proposed changes.', 'Review the plan for replacements, deletions or unapproved grants. Restore the correct profile/state or obtain a separately reviewed change; do not bypass the guard.'],
  runtime_deployment_failed: ['A deployment child command failed.', 'Use the failed step and diagnostic below to correct the command, then resume the same profile and target. The failed command may have made partial changes; do not delete the journal.'],
  foundation_preparation_failed: ['Initial foundation provisioning or profile synchronization failed.', 'Review the reported foundation step and existing Terraform state. Resume the same profile; do not create a replacement environment.'],
  deployment_state_unavailable: ['Terraform state or an expected output could not be read.', 'Check the selected workspace, provider initialization and state access. Do not start with empty state against existing resources.'],
  sql_network_required: ['The deployment host cannot reach the selected SQL database.', 'Restore the approved VPN/private route, DNS and SQL network access. Retries cannot bypass network policy.'],
  sql_operation_timeout: ['A SQL connection, query or journal operation exceeded its deadline.', 'Check SQL availability, blocking and the approved network path. The outstanding query is cancelled where supported. Keep the journal and read back any pending effect before resuming; do not assume it failed without making changes.'],
  sql_cleanup_timeout: ['SQL connection or journal cleanup did not finish within its deadline.', 'Check the recorded operation and SQL lease expiry before resuming. Do not reset the journal or assume that cleanup released the lock.'],
  administration_operation_timeout: ['A deployment coordination operation did not finish within its deadline.', 'Review the named operation and preserved journal before resuming. The command has not certified readiness.'],
  deployment_command_timeout: ['A deployment subprocess exceeded its time limit and was stopped.', 'Check the reported command step and read back actual resource state before retrying. Preserve the journal; a timed-out apply or upload can have partial effects.'],
  deployment_command_stop_failed: ['A timed-out deployment subprocess could not be confirmed stopped.', 'Stop: inspect the specific spawned command and its resource operation before any retry. Do not run a competing apply or assume its lease/operation is safe to repeat.'],
  ESOCKET: ['The SQL connection was interrupted.', 'Check SQL availability and the approved network path. Transient connection attempts are retried; persistent socket failures require network or service investigation.'],
  ETIMEOUT: ['The SQL connection or request timed out.', 'Check serverless wake-up, SQL availability, DNS and network access before resuming.'],
  ELOGIN: ['SQL rejected the login or network access.', 'Check the SQL firewall/private network path and the operator’s database permissions. An Azure CLI login or subscription role alone does not grant SQL access.'],
  EREQUEST: ['SQL rejected an application migration or administration query.', 'Use the SQL error number and pending operation to identify the failing batch. Do not delete application data, change database collation or reset the journal.'],
  sql_target_mismatch: ['The SQL connection points to a different server or database.', 'Correct the profile’s SQL coordinates and verify the intended workspace. Do not continue against the other database.'],
  sql_journal_access_required: ['The operator cannot access the SQL deployment journal.', 'Arrange approved database-owner initialization or the scoped deployment-operator role; retain separate rights for the rest of deployment.'],
  sql_journal_bootstrap_required: ['The SQL journal target has not been initialized by a database owner.', 'Have an approved database owner initialize the target and review prior history, then resume with the scoped operator.'],
  sql_workload_access_required: ['An included application runtime lacks required SQL access.', 'Have the approved SQL operator provision the exact runtime users and roles, or enable the explicitly approved workload bootstrap. Do not grant runtime db_owner.'],
  sql_human_access_required: ['The selected human verifier lacks SQL access.', 'Use the approved verifier’s own login and arrange access to the selected SQL target. A runtime identity cannot substitute for human proof.'],
  journal_migration_required: ['Existing administration history requires a reviewed journal migration.', 'Preserve prior journal history and fencing counters; migrate through the approved procedure instead of creating an empty journal.'],
  transition_fence_conflict: ['Another operator owns the transition, or this attempt’s lock is stale.', 'Wait for the active attempt to finish, then resume the same journal with a fresh lease. Never run competing applies or reset the journal.'],
  transition_fence_expired: ['The deployment lease expired.', 'Restore connectivity and resume the same transition under a new lease; completed steps must be read back before retrying effects.'],
  verification_incomplete: ['Deployment is paused pending fresh administrator verification.', 'Run the documented verify-member command as the selected eligible person, complete the required SQL/application checks, then resume the same apply.'],
  identity_disabled: ['The selected administrator identity is disabled.', 'Stop and review the intended administrator selection. Deployment will not reactivate a disabled identity automatically.'],
  principal_ineligible: ['The selected administrator does not meet the identity requirements.', 'Verify an enabled workforce individual, or an eligible security group with enabled direct workforce members. Do not use a guest, nested group or fallback identity.'],
  group_assignment_license_required: ['Group-based application assignment licensing has not been confirmed.', 'Confirm the tenant’s applicable license and record the approved confirmation in the selected profile.'],
  grant_classification_required: ['An obsolete grant’s ownership is unknown or ambiguous.', 'Use the documented classify-grant procedure to review the exact inventoried grant. Do not blanket-remove users or permissions.'],
  administrator_drift: ['The SQL administrator or committed authority changed outside this attempt.', 'Review actual administration and the journal before an explicitly approved resume or rollback; do not restore authority automatically.'],
  profile_sync_incomplete: ['Resources progressed, but generated settings were not saved to the profile.', 'Check profile permissions and matching Terraform outputs, synchronize the same profile, then resume. Do not repeat completed resource changes blindly.'],
}

const commandGuidance = {
  missing_terraform_variable: ['Terraform is missing a required input.', 'Populate the named input through the selected profile and shared export helper; do not use another subscription or guessed value.'],
  provider_unavailable: ['Terraform could not start or load a provider.', 'Check installed providers, approved feed access and provider startup. Reinitialize the same root if needed; do not discard state.'],
  permission_denied: ['The command was denied permission.', 'Ask the responsible Azure or directory administrator for the specific approved access at the reported step. Do not broaden privileges or disable policy.'],
  network_denied: ['A network or firewall rule blocked the command.', 'Use the approved private network/VPN and correct DNS, or obtain an explicitly approved network rule. Do not enable unrestricted public access.'],
  policy_denied: ['Azure Policy rejected the operation.', 'Use policy-compliant configuration or an approved exception; do not disable or bypass policy.'],
  existing_resource: ['Terraform found an existing resource not reconciled with its state.', 'Verify the correct workspace and reuse settings. Any import requires a reviewed ownership procedure; do not recreate or delete the resource.'],
  dependency_validation_failed: ['Dependency restore or audit failed.', 'Resolve the advisory or approved package-feed connectivity. Do not disable audit to proceed.'],
  build_failed: ['The application build failed.', 'Run the selected stack’s packaging script locally and correct its compiler/build errors before retrying the upload.'],
  tool_missing: ['A required deployment tool could not be started.', 'Install or restore the required tool on the deployment host and verify its PATH before retrying.'],
  configuration_invalid: ['Terraform rejected configuration or an input value.', 'Correct the indicated configuration in the selected profile and rerun validation/plan.'],
  unknown: ['The child command failed without a recognized safe diagnostic.', 'Investigate the failed step using a protected local log or approved read-only diagnostic. Raw command output is withheld because it may contain secrets.'],
  timeout: ['The deployment command exceeded its time limit and was stopped.', 'Inspect actual Terraform/App Service state and the recorded journal intent before resuming the same profile. Do not blindly replay a partially completed apply or upload.'],
  termination_failed: ['The timed-out deployment command could not be confirmed stopped.', 'Inspect that spawned command and ensure it is no longer changing resources before resuming. Do not start a competing deployment or clear the journal.'],
}

const permissionTargetLabels = {
  runtime_graph_consent: 'Microsoft Graph application-read grants for runtime managed identities',
  key_vault_key: 'the configured Key Vault wrapping key',
}

function deniedPermissionTargets(text) {
  const targets = new Set()
  for (const block of text.split(/(?=Error:)/i)) {
    if (!/AuthorizationFailed|Authorization_RequestDenied|Insufficient privileges|ForbiddenByRbac|\b403\b/i.test(block))
      continue
    if (/module\.entra\.azuread_app_role_assignment\.runtime_reader\[/.test(block))
      targets.add('runtime_graph_consent')
    if (/module\.key_vault\.azapi_resource\.bulk_auth\[/.test(block))
      targets.add('key_vault_key')
  }
  return [...targets]
}

export function deploymentStepLabel(step) {
  const [root, operation] = step.split(':')
  const target = root === 'shared' ? 'shared infrastructure' : root === 'stack-a' ? 'Stack A' : root === 'stack-b' ? 'Stack B' : null
  const labels = {
    init: 'Initializing Terraform for',
    workspace: 'Selecting the Terraform workspace for',
    plan: 'Planning changes for',
    'plan-check': 'Checking the proposed changes for',
    apply: 'Applying reviewed changes for',
    package: 'Building and packaging',
    settings: 'Verifying settings and managed identity for',
    upload: 'Uploading the application package for',
    'profile-sync': 'Saving generated profile settings for',
  }
  return target && labels[operation] ? `${labels[operation]} ${target}` : 'Running a deployment command'
}

export function inspectDeploymentCommandOutput(text, step = 'deployment-command', exitCode = null) {
  const clean = text.replace(/\u001b\[[0-9;]*m/g, '')
  const markers = [...clean.matchAll(/\[deployment-step\] ((?:shared|stack-a|stack-b):(?:init|workspace|plan-check|plan|apply))(?![a-z-])/g)]
  const failedStep = markers.at(-1)?.[1] ?? step
  let category = 'unknown'
  let variable
  if (/Administration plan includes an unapproved runtime grant or deletes\/replaces a preserved resource/.test(clean))
    category = 'plan_rejected'
  else if (/No value for required variable/.test(clean)) {
    category = 'missing_terraform_variable'
    variable = /variable "([a-z][a-z0-9_]{0,100})"/i.exec(clean)?.[1]
  } else if (/ForbiddenByFirewall|PublicNetworkAccessDisabled|IP address.+not allowed|firewall/i.test(clean)) category = 'network_denied'
  else if (/RequestDisallowedByPolicy|ForbiddenByPolicy/i.test(clean)) category = 'policy_denied'
  else if (/AuthorizationFailed|Authorization_RequestDenied|Insufficient privileges|ForbiddenByRbac|\b403\b/i.test(clean)) category = 'permission_denied'
  else if (/Failed to load plugin schemas|failed to instantiate provider|timeout while waiting for plugin|unavailable provider/i.test(clean)) category = 'provider_unavailable'
  else if (/\bNU(?:190[0-5]|1301)\b|NuGet.*audit.*fail/i.test(clean)) category = 'dependency_validation_failed'
  else if (/\b(?:CS|TS|MSB)\d{4}\b/.test(clean)) category = 'build_failed'
  else if (/already exists.*import|import.*already exists/is.test(clean)) category = 'existing_resource'
  else if (/command not found|not recognized as|ENOENT/.test(clean)) category = 'tool_missing'
  else if (/Unsupported argument|Unsupported block type|Invalid value for (?:input )?variable|Invalid provider configuration/i.test(clean)) category = 'configuration_invalid'
  const permissionTargets = category === 'permission_denied' ? deniedPermissionTargets(clean) : []
  return { step: failedStep, exitCode, category, ...(variable ? { variable } : {}),
    ...(permissionTargets.length ? { permissionTargets } : {}) }
}

export function describeDeploymentFailure(code, details = {}) {
  let [summary, action] = guidance[code] ?? [
    'The deployment did not complete.',
    'Review the selected profile, last verified journal checkpoint and failed operation before resuming. Do not delete the journal or assume readiness.',
  ]
  const command = details.commandFailure
  if (command?.category === 'plan_rejected') [summary, action] = guidance.administration_plan_review_required
  else if (command) [summary, action] = commandGuidance[command.category] ?? commandGuidance.unknown
  if (command?.category === 'permission_denied' && command.permissionTargets?.length) {
    const graph = command.permissionTargets.includes('runtime_graph_consent')
    const key = command.permissionTargets.includes('key_vault_key')
    summary = graph && key ? 'Microsoft Graph runtime consent and Key Vault key management were denied.'
      : graph ? 'The operator cannot grant Microsoft Graph application permissions to the runtime identities.'
        : 'The operator cannot manage the configured Key Vault wrapping key.'
    action = [
      ...(graph ? ['Have an authorized consent administrator in the application tenant activate the approved Privileged Role Administrator role (or a reviewed custom equivalent) and use a refreshed CLI token. Azure Contributor/Owner, Application Administrator and Cloud Application Administrator are not sufficient for granting Microsoft Graph application permissions.'] : []),
      ...(key ? ['Have the Azure administrator verify the operator’s approved key-management authority at the configured Key Vault; runtime wrap/unwrap access is a separate permission.'] : []),
      'Preserve the journal and grant ownership, then resume the same profile/target. Do not create manual duplicate grants or grant extra roles automatically.',
    ].join(' ')
  }
  if (command?.category === 'missing_terraform_variable' && command.variable === 'subscription_id')
    action = 'Check AZURE_SUBSCRIPTION_ID in the selected profile and update the shared export helper so it passes TF_VAR_subscription_id to Terraform. Do not switch to another subscription.'
  if (code === 'ELOGIN' && /IP address.+not allowed/i.test(details.message ?? ''))
    [summary, action] = ['SQL rejected the deployment host’s network address.', commandGuidance.network_denied[1]]
  if (code === 'EREQUEST' && details.sqlError?.number === 1911)
    action = 'A referenced column is missing. Check the initializer’s compatibility with the deployed schema; retired v3 bulk columns must not be restored. Update the schema scripts and resume the same journal.'
  if (code === 'EREQUEST' && details.sqlError?.number === 451)
    action = 'Normalize the conflicting query expressions with the intended collation. Do not change the database collation or recreate tables.'
  return { summary, action, failedStep: command?.step ?? details.timedOutOperation ?? details.sqlError?.operation ?? details.pendingOperation ?? 'preflight',
    ...(details.operatorMessage ? { detail: details.operatorMessage } : {}),
    ...(details.workloadAccess ? {
      missingSqlAccess: details.workloadAccess.filter(row => row.missing.length).map(row => ({
        stack: row.stack, identityName: row.identityName, principalObjectId: row.principalObjectId, missingRoles: row.missing,
      })),
      ...(details.sqlTarget ? { sqlTarget: { server: details.sqlTarget.server, database: details.sqlTarget.database } } : {}),
    } : {}),
    ...(command?.permissionTargets?.length ? {
      affectedPermissions: command.permissionTargets.map(target => permissionTargetLabels[target]).filter(Boolean),
    } : {}),
    ...(command?.variable ? { requiredVariable: command.variable } : {}) }
}

export function printDeploymentOutcome(result, write = line => console.error(line)) {
  if (result.exitCode === 0) {
    if (result.scope === 'selected-runtime-deployment') {
      write(`[OK] Selected runtime deployment completed: ${result.deployedStacks.join(', ')}. Existing administration was preserved; global administration readiness was not certified.`)
    } else write('[OK] Deployment and administration verification completed.')
    return
  }
  const failure = result.failure ?? describeDeploymentFailure(result.recoveryCode, { sqlError: result.sqlError })
  const step = failure.failedStep.includes(':') && /^(shared|stack-a|stack-b):/.test(failure.failedStep)
    ? deploymentStepLabel(failure.failedStep) : failure.failedStep
  write(`[ERROR] Deployment stopped during ${step}: ${failure.summary}`)
  if (failure.detail) write(`[DETAIL] ${failure.detail}`)
  if (failure.sqlTarget) write(`[SQL TARGET] ${failure.sqlTarget.server} / ${failure.sqlTarget.database}`)
  for (const access of failure.missingSqlAccess ?? [])
    write(`[SQL ACCESS] ${access.stack}: ${access.identityName} (object ID ${access.principalObjectId}) needs ${access.missingRoles.join(', ')}`)
  if (failure.requiredVariable) write(`[INPUT] Missing Terraform variable: ${failure.requiredVariable}`)
  for (const target of failure.affectedPermissions ?? []) write(`[ACCESS] Denied target: ${target}`)
  if (result.sqlError?.number != null)
    write(`[SQL] Error ${result.sqlError.number}${result.sqlError.lineNumber != null ? ` at batch line ${result.sqlError.lineNumber}` : ''}.`)
  if (result.commandFailure?.exitCode != null) write(`[COMMAND] Exit code: ${result.commandFailure.exitCode}`)
  if (result.commandFailure?.timeoutSeconds != null) write(`[TIMEOUT] Command limit: ${result.commandFailure.timeoutSeconds} seconds.`)
  if (result.failureReadback) write('[READBACK] Current external state could not be rechecked. Readiness and rollback safety have not been established.')
  if (result.cancellationCode) write('[CANCELLATION] The driver did not confirm query cancellation. Inspect actual SQL state before retrying.')
  write(`[NEXT] ${failure.action}`)
  if (result.transitionId) write(`[RECOVERY] Keep transition ${result.transitionId} and resume the same profile/target after correction.`)
  write('[STATUS] Deployment is incomplete; prior steps may have made changes. The JSON result below retains detailed state.')
}
