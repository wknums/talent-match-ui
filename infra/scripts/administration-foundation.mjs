import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

function failure(code, message) { throw Object.assign(new Error(message), { code, operatorMessage: message }) }
const outputKeys = {
  entra_api_app_client_id: 'ENTRA_API_APP_CLIENT_ID',
  entra_api_service_principal_object_id: 'ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID',
  entra_stack_a_client_id: 'ENTRA_STACK_A_CLIENT_ID',
  entra_stack_b_client_id: 'ENTRA_STACK_B_CLIENT_ID',
  identity_stack_a_client_id: 'ENTRA_RUNTIME_READER_STACK_A_CLIENT_ID',
  identity_stack_b_client_id: 'ENTRA_RUNTIME_READER_STACK_B_CLIENT_ID',
  identity_stack_a_principal_id: 'ENTRA_RUNTIME_READER_STACK_A_PRINCIPAL_ID',
  identity_stack_b_principal_id: 'ENTRA_RUNTIME_READER_STACK_B_PRINCIPAL_ID',
}

function selectedOutputs(env) {
  return Object.entries(outputKeys).filter(([key]) => !key.includes('stack_a') || env.STACK_TARGET !== 'stack-b')
    .filter(([key]) => !key.includes('stack_b') || env.STACK_TARGET !== 'stack-a')
}

function command(executable, args, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { env, cwd, stdio: ['ignore', 'pipe', 'inherit'] })
    let text = ''
    child.stdout.on('data', chunk => { text += chunk })
    child.once('error', reject)
    child.once('close', code => {
      if (code !== 0) { reject(Object.assign(new Error('Foundation provisioning or profile synchronization failed; review the reported operation.'), { code: 'foundation_preparation_failed' })); return }
      try { resolve(JSON.parse(text)) }
      catch { reject(Object.assign(new Error('Foundation output is not valid JSON.'), { code: 'deployment_state_unavailable' })) }
    })
  })
}

async function provision(phase, env, administrator) {
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash'
  return command(bash, [fileURLToPath(new URL('./bootstrap-administration-foundation.sh', import.meta.url)),
    env.ENTRA_DEPLOY_ENV_FILE, phase], { ...process.env, ...env,
    FOUNDATION_ADMIN_ID: administrator.properties.sid, FOUNDATION_ADMIN_LOGIN: administrator.properties.login })
}

async function outputs(env) {
  const result = await command('terraform', ['output', '-json'], { ...process.env, ...env,
    TF_WORKSPACE: `${env.AZURE_SUBSCRIPTION_ID}-${env.ENVIRONMENT}`.replace(/[^a-zA-Z0-9_-]/g, '-') },
  fileURLToPath(new URL('../terraform/live/shared', import.meta.url)))
  return Object.fromEntries(selectedOutputs(env).map(([key, target]) => {
    if (result[key]?.sensitive) failure('deployment_state_unavailable', 'Sensitive output cannot select a foundation identity.')
    return [target, result[key]?.value ?? null]
  }))
}

function sqlTarget(env) {
  const managed = env.AZ_SQL_REUSE !== 'TRUE'
  const project = env.PROJECT_NAME || 'talentmatch'
  return { subscription: env.AZURE_SUBSCRIPTION_ID, group: env.SQL_RG || (managed ? env.RESOURCE_GROUP : ''),
    server: env.SQL_SERVER_NAME || (managed ? `sql-${project}-${env.ENVIRONMENT}` : ''),
    database: env.SQL_DATABASE_NAME || (managed ? `sqldb-${project}-${env.ENVIRONMENT}` : '') }
}

function serverUrl(target) {
  if ([target.subscription, target.group, target.server].some(value => !value || /[/\\?#\r\n]/.test(value))
    || !target.database || /[\r\n]/.test(target.database))
    failure('configuration_invalid', 'Explicit SQL target coordinates or approved managed-SQL naming inputs are required.')
  return `https://management.azure.com/subscriptions/${encodeURIComponent(target.subscription)}/resourceGroups/${encodeURIComponent(target.group)}/providers/Microsoft.Sql/servers/${encodeURIComponent(target.server)}`
}

export async function prepareAdministrationFoundation(env, adapters) {
  const { run, operator } = adapters
  const target = sqlTarget(env), server = serverUrl(target)
  let database
  let missingDatabase = false
  try { database = await run(['rest', '--method', 'GET', '--url',
    `${server}/databases/${encodeURIComponent(target.database)}?api-version=2023-08-01`, '--output', 'json']) }
  catch (error) { if (error.status !== 404) throw error; missingDatabase = true }
  if (!missingDatabase && (typeof database?.id !== 'string' || !database.id))
    failure('deployment_state_unavailable', 'SQL discovery returned no authoritative database identity; no bootstrap is permitted.')
  if (database && database.id.toLowerCase() !== `${decodeURIComponent(new URL(server).pathname)}/databases/${target.database}`.toLowerCase())
    failure('configuration_invalid', 'The SQL foundation read-back identifies another target.')
  let updates = {}
  let administrator
  const pendingInitialFoundation = env.AZ_SQL_REUSE !== 'TRUE' && env.ALLOW_CREATE_AZURE_SQL === 'TRUE'
    && selectedOutputs(env).some(([, key]) => !env[key])
  if (!database || !env.SQL_SERVER_NAME || !env.SQL_DATABASE_NAME || !env.SQL_RG || pendingInitialFoundation) {
    if (env.AZ_SQL_REUSE === 'TRUE' || env.ALLOW_CREATE_AZURE_SQL !== 'TRUE')
      failure('sql_journal_database_required', 'SQL is absent or unconfigured; creation requires AZ_SQL_REUSE=FALSE and ALLOW_CREATE_AZURE_SQL=TRUE.')
    if (env.ENTRA_DEPLOY_TARGET === 'stack-b-only')
      failure('configuration_invalid', 'stack-b-only cannot bootstrap shared SQL; use stack-b for initial provisioning.')
    if (!database && (target.server !== `sql-${env.PROJECT_NAME || 'talentmatch'}-${env.ENVIRONMENT}`
      || target.database !== `sqldb-${env.PROJECT_NAME || 'talentmatch'}-${env.ENVIRONMENT}` || target.group !== env.RESOURCE_GROUP))
      failure('configuration_invalid', 'Missing managed SQL coordinates do not match the configured Terraform naming; restore the correct state/profile instead of provisioning another target.')
    try {
      administrator = await run(['rest', '--method', 'GET', '--url',
        `${server}/administrators/ActiveDirectory?api-version=2023-08-01`, '--output', 'json'])
      validateAdministrator(administrator, env)
    }
    catch (error) { if (error.status !== 404) throw error }
    if (!administrator) {
      const initial = env.ENTRA_PRIOR_SQL_ADMIN_OBJECT_ID || env.SQL_AAD_ADMIN_OBJECT_ID
      if (typeof initial !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(initial)
        || initial.toLowerCase() !== operator.id.toLowerCase())
        failure('configuration_invalid', 'The approved initial SQL administrator in the profile must be the current interactive operator.')
      const user = await run(['rest', '--method', 'GET', '--url',
        `https://graph.microsoft.com/v1.0/users/${operator.id}?$select=id,accountEnabled,userType,userPrincipalName`, '--output', 'json'])
      if (user.id !== operator.id || !user.accountEnabled || user.userType !== 'Member' || !user.userPrincipalName)
        failure('principal_ineligible', 'Initial SQL bootstrap requires the approved enabled workforce operator.')
      administrator = { properties: { sid: user.id, login: user.userPrincipalName,
        tenantId: env.AZURE_TENANT_ID, administratorType: 'ActiveDirectory' } }
    }
    if (adapters.readOnly) return { updates: {}, sqlBootstrapRequired: true, sharedBootstrapRequired: true,
      sqlAdministrator: administrator }
    updates = await (adapters.provision ?? provision)('sql', env, administrator)
  }
  const merged = { ...env, ...updates }
  return { updates, sqlAdministrator: administrator,
    sharedBootstrapRequired: selectedOutputs(merged).some(([, key]) => !merged[key]) }
}

export async function provisionAdministrationFoundation(env, adapters) {
  const { journal, run, effect } = adapters
  const target = sqlTarget(env), server = serverUrl(target)
  const readAdministrator = async () => {
    const administrator = await run(['rest', '--method', 'GET', '--url',
      `${server}/administrators/ActiveDirectory?api-version=2023-08-01`, '--output', 'json'])
    validateAdministrator(administrator, env)
    return administrator
  }
  const before = await readAdministrator()
  const read = async () => ({ administrator: await readAdministrator(), outputs: await (adapters.outputs ?? outputs)(env) })
  await effect(journal, 'foundation.prepare', read,
    actual => ['sid', 'tenantId', 'administratorType', 'login', 'azureADOnlyAuthentication']
      .every(key => actual.administrator?.properties?.[key] === before.properties[key])
      && Object.values(actual.outputs).length > 0 && Object.values(actual.outputs).every(value => typeof value === 'string' && value),
    () => (adapters.provision ?? provision)('shared', env, before))
  return (adapters.provision ?? provision)('sync-shared', env, before)
}

function validateAdministrator(administrator, env) {
  const properties = administrator?.properties
  if (typeof properties?.sid !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(properties.sid)
    || typeof properties.login !== 'string' || !properties.login
    || properties.tenantId !== env.AZURE_TENANT_ID || properties.administratorType !== 'ActiveDirectory')
    failure('sql_administrator_unavailable', 'The existing SQL administrator could not be authoritatively inventoried.')
}

export { outputs as readAdministrationFoundationOutputs }
