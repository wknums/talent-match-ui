#!/usr/bin/env node
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import { queryAdministrationSql } from './administration-async.mjs'
import { azureCliJson, validateAdministrationPrincipal, preflightSqlDirectoryResolution, sqlAdministratorPath, readWorkforceUser } from './reconcile-entra-administration.mjs'

/**
 * An obsolete external principal is dropped only after its complete current
 * permission/ownership set has been classified. Names are used solely as
 * SQL-quoted catalog identifiers after exact principal ID + binary SID checks.
 * The caller journals intent/readback under its durable fence.
 */
export async function retireAdministrationSqlPrincipal({ pool, journal, principalObjectId, principalSid, inventory, dispositions }) {
  await journal.assertLease()
  const transition = journal.snapshot().transition
  const candidate = typeof transition.candidateConfiguration === 'string'
    ? JSON.parse(transition.candidateConfiguration) : transition.candidateConfiguration
  const selected = candidate.mode === 'group' ? candidate.groupObjectId : candidate.legacyIndividualObjectId
  if (selected === principalObjectId || !/^0x[0-9a-f]{32}$/i.test(principalSid)
    || !inventory.length || inventory.some(grant => grant.plane !== 'sql'
      || grant.principalObjectId !== principalObjectId || grant.principalSid !== principalSid)
    || dispositions.some(disposition => disposition === 'blocked-ownership-review'))
    throw Object.assign(new Error('SQL retirement requires a reviewed exact obsolete principal inventory.'), { code: 'grant_classification_required' })
  // Independent rights require the principal to survive. Retire only explicit
  // deployment-owned role memberships/schema ownership in that case.
  const removable = inventory.filter((_, index) => dispositions[index] === 'eligible-for-reviewed-retirement')
  if (!removable.length) return
  const principalId = Number(inventory[0].id.split('/')[0])
  if (!Number.isSafeInteger(principalId) || inventory.some(grant => Number(grant.id.split('/')[0]) !== principalId))
    throw new Error('SQL catalog principal IDs are inconsistent.')
  const request = pool.request()
  for (const [key, value] of Object.entries({ principalId, sid: Buffer.from(principalSid.slice(2), 'hex'),
    transition: transition.id, fence: journal.fencingToken, owner: journal.snapshot().owner,
    version: candidate.authorityVersion, audit: randomUUID(), correlation: transition.correlationId ?? transition.id })) request.input(key, value)
  const commands = []
  for (const grant of removable) {
    if (/^schema_owner:\d+$/.test(grant.permission)) {
      const schemaId = Number(grant.permission.split(':')[1])
      commands.push(`SELECT @name=QUOTENAME(name) FROM sys.schemas WHERE schema_id=${schemaId} AND principal_id=@principalId;
IF @name IS NOT NULL EXEC(N'ALTER AUTHORIZATION ON SCHEMA::'+@name+N' TO dbo'); SET @name=NULL;`)
    } else if (['db_owner', 'db_ddladmin', 'db_datareader', 'db_datawriter'].includes(grant.permission)) {
      commands.push(`IF EXISTS(SELECT 1 FROM sys.database_role_members m JOIN sys.database_principals r ON r.principal_id=m.role_principal_id
 WHERE m.member_principal_id=@principalId AND r.name=N'${grant.permission}')
 EXEC(N'ALTER ROLE [${grant.permission}] DROP MEMBER '+@principal);`)
    } else if (grant.permission !== 'external_principal') {
      // Arbitrary object permissions require a separately reviewed targeted
      // operation; do not broaden cleanup to a blanket principal drop.
      throw Object.assign(new Error('Unsupported exact SQL permission requires reviewed tooling.'), { code: 'grant_classification_required' })
    }
  }
  const mayDrop = dispositions.every(disposition => disposition === 'eligible-for-reviewed-retirement')
  await request.query(`
SET XACT_ABORT ON;
BEGIN TRANSACTION;
BEGIN TRY
IF NOT EXISTS(SELECT 1 FROM talentmatch.AdministrationTransitions WITH(UPDLOCK,HOLDLOCK)
 WHERE Id=@transition AND FencingToken=@fence AND LeaseOwner=@owner AND LeaseExpiresAt>SYSUTCDATETIME()
 AND Phase IN ('authority_committed','retiring'))
 OR NOT EXISTS(SELECT 1 FROM talentmatch.SystemAdministrationConfigurations WITH(UPDLOCK,HOLDLOCK)
 WHERE CommittedTransitionId=@transition AND AuthorityVersion=@version)
 THROW 51010,'SQL retirement requires the committed current fence.',1;
DECLARE @principal nvarchar(258),@name nvarchar(258);
SELECT @principal=QUOTENAME(name) FROM sys.database_principals WHERE principal_id=@principalId AND sid=@sid AND type IN('E','X');
IF @principal IS NULL THROW 51010,'SQL principal ID/SID drift; no name-based adoption.',1;
${commands.join('\n')}
${mayDrop ? `IF EXISTS(SELECT 1 FROM sys.database_permissions WHERE grantee_principal_id=@principalId)
 OR EXISTS(SELECT 1 FROM sys.database_role_members WHERE member_principal_id=@principalId)
 OR EXISTS(SELECT 1 FROM sys.schemas WHERE principal_id=@principalId)
 OR EXISTS(SELECT 1 FROM sys.objects WHERE principal_id=@principalId)
 OR EXISTS(SELECT 1 FROM sys.database_permissions WHERE grantor_principal_id=@principalId)
 THROW 51010,'Residual independent permissions or ownership preserve this principal.',1;
EXEC(N'DROP USER '+@principal);` : ''}
INSERT INTO talentmatch.ProcessingEvents(Id,Actor,Action,EntityType,EntityId,DetailsJson,Timestamp,CorrelationId)
 VALUES(@audit,@owner,'auth.admin.sql-grant.retired','Administration',@transition,
 N'{"plane":"sql","result":"succeeded","independentRightsPreserved":true}',SYSUTCDATETIME(),@correlation);
COMMIT;
END TRY
BEGIN CATCH
 IF @@TRANCOUNT>0 ROLLBACK;
 THROW;
END CATCH;`)
}

export function workloadPrincipalSid(clientId) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(clientId ?? ''))
    throw new Error('An exact workload application/client ID is required for its SQL SID.')
  const hex = clientId.replaceAll('-', '')
  const sid = Buffer.from(hex, 'hex')
  sid.writeUInt32LE(parseInt(hex.slice(0, 8), 16), 0)
  sid.writeUInt16LE(parseInt(hex.slice(8, 12), 16), 4)
  sid.writeUInt16LE(parseInt(hex.slice(12, 16), 16), 6)
  return `0x${sid.toString('hex')}`
}

export async function readWorkloadSqlAccess(pool, identities) {
  return Promise.all(identities.map(async identity => {
    const sid = workloadPrincipalSid(identity.clientId)
    const rows = (await queryAdministrationSql(pool, `SELECT p.principal_id AS PrincipalId,p.sid AS PrincipalSid,p.type AS PrincipalType,
      r.name AS RoleName FROM sys.database_principals p
      LEFT JOIN sys.database_role_members m ON m.member_principal_id=p.principal_id
      LEFT JOIN sys.database_principals r ON r.principal_id=m.role_principal_id WHERE p.sid=@sid`,
    { sid: Buffer.from(sid.slice(2), 'hex') })).recordset
    if (new Set(rows.map(row => row.PrincipalId)).size > 1 || rows.some(row => row.PrincipalType !== 'E'))
      throw Object.assign(new Error('Workload SID is ambiguous or has an unexpected SQL principal type.'), { code: 'grant_inventory_incomplete' })
    return { stack: identity.stack, principalObjectId: identity.objectId, principalSid: sid,
      roles: rows.map(row => row.RoleName).filter(Boolean).sort(),
      missing: ['db_datareader', 'db_datawriter', 'db_ddladmin'].filter(role => !rows.some(row => row.RoleName === role)) }
  }))
}

export function buildWorkloadSql(identityName, clientId) {
  if (!identityName?.trim()) throw new Error('A workload identity name is required.')
  const identifier = identityName.replace(/]/g, ']]')
  const literal = identityName.replace(/'/g, "''")
  if (clientId) {
    const sid = workloadPrincipalSid(clientId)
    return `
SET XACT_ABORT ON;
BEGIN TRANSACTION;
BEGIN TRY
IF NOT EXISTS(SELECT 1 FROM sys.database_principals WHERE sid=${sid} AND type='E')
 AND EXISTS(SELECT 1 FROM sys.database_principals WHERE name=N'${literal}' AND sid<>${sid})
 THROW 51010,'Workload name collides with another immutable SID; no grants are changed.',1;
IF EXISTS(SELECT 1 FROM sys.database_principals WHERE sid=${sid} AND type<>'E')
 THROW 51010,'Workload SID has an unexpected principal type.',1;
IF NOT EXISTS(SELECT 1 FROM sys.database_principals WHERE sid=${sid} AND type='E')
 CREATE USER [${identifier}] WITH SID=${sid},TYPE=E;
DECLARE @principal nvarchar(258);
SELECT @principal=QUOTENAME(name) FROM sys.database_principals WHERE sid=${sid} AND type='E';
IF DATABASE_PRINCIPAL_ID(N'talentmatch_deployment_restricted') IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM sys.database_role_members m JOIN sys.database_principals r ON r.principal_id=m.role_principal_id
 JOIN sys.database_principals p ON p.principal_id=m.member_principal_id
 WHERE p.sid=${sid} AND r.name=N'talentmatch_deployment_restricted')
 EXEC(N'ALTER ROLE [talentmatch_deployment_restricted] ADD MEMBER '+@principal);
${['db_datareader', 'db_datawriter', 'db_ddladmin'].map(role => `
IF NOT EXISTS(SELECT 1 FROM sys.database_role_members m JOIN sys.database_principals r ON r.principal_id=m.role_principal_id
 JOIN sys.database_principals p ON p.principal_id=m.member_principal_id WHERE p.sid=${sid} AND r.name=N'${role}')
 EXEC(N'ALTER ROLE [${role}] ADD MEMBER '+@principal);`).join('\n')}
COMMIT;
END TRY
BEGIN CATCH
 IF @@TRANCOUNT>0 ROLLBACK;
 THROW;
END CATCH;`
  }
  return `
IF NOT EXISTS (SELECT 1 FROM sys.schemas WHERE name = N'talentmatch')
  EXEC(N'CREATE SCHEMA [talentmatch] AUTHORIZATION dbo');
IF NOT EXISTS (SELECT 1 FROM sys.database_principals WHERE name = N'${literal}')
  CREATE USER [${identifier}] FROM EXTERNAL PROVIDER;
IF DATABASE_PRINCIPAL_ID(N'talentmatch_deployment_restricted') IS NOT NULL
 AND NOT EXISTS(SELECT 1 FROM sys.database_role_members m JOIN sys.database_principals r ON r.principal_id=m.role_principal_id
 JOIN sys.database_principals p ON p.principal_id=m.member_principal_id
 WHERE p.name=N'${literal}' AND r.name=N'talentmatch_deployment_restricted')
 ALTER ROLE [talentmatch_deployment_restricted] ADD MEMBER [${identifier}];
${['db_datareader', 'db_datawriter', 'db_ddladmin'].map(role => `
IF NOT EXISTS (
  SELECT 1 FROM sys.database_role_members drm
  JOIN sys.database_principals r ON r.principal_id = drm.role_principal_id
  JOIN sys.database_principals m ON m.principal_id = drm.member_principal_id
  WHERE r.name = N'${role}' AND m.name = N'${literal}'
)
  ALTER ROLE [${role}] ADD MEMBER [${identifier}];`).join('\n')}
`
}

/**
 * Human verification uses only explicit interactive CLI credentials. The separate
 * workload-provisioning path retains its existing workload credential chain but
 * cannot produce a member-as-self receipt. Each call opens/closes a distinct pool.
 */
export async function runSqlBootstrap(options, { run = azureCliJson, connect, getWorkloadToken } = {}) {
  const { tenantId, subscriptionId, objectId, server, database, mode = 'check', purpose = 'human' } = options
  if (![tenantId, subscriptionId, server, database, ...(purpose === 'human' ? [objectId] : [])].every(v => typeof v === 'string' && v.trim())
    || !['check', 'apply'].includes(mode) || !['human', 'workload'].includes(purpose))
    throw new Error('Explicit CLI identity, tenant/subscription, SQL target, purpose and check/apply mode are required.')
  const expectedServer = options.sqlTarget?.serverName || server.replace(/\.database\.windows\.net$/i, '')
  if (server.toLowerCase() !== `${expectedServer}.database.windows.net`.toLowerCase())
    throw new Error('SQL endpoint does not match the explicitly selected logical server.')
  const account = await run(['account', 'show', '--output', 'json'])
  if (account.tenantId !== tenantId || account.id !== subscriptionId)
    throw new Error('Azure CLI context mismatch; no SQL or directory discovery performed.')
  let accessToken
  if (purpose === 'human') {
  if (account.user?.type?.toLowerCase() !== 'user')
    throw new Error('An interactive CLI user is required; workload credentials cannot substitute for member-as-self proof.')
  const me = await run(['rest', '--method', 'GET', '--url', 'https://graph.microsoft.com/v1.0/me?$select=id', '--output', 'json'])
  if (me?.id !== objectId) throw new Error('Interactive CLI identity does not match the explicitly selected verifier.')
  const administrator = await run(['rest', '--method', 'GET', '--url',
    sqlAdministratorPath(options.sqlTarget), '--output', 'json'])
  if (administrator?.properties?.sid !== (options.groupObjectId || objectId)
    || administrator.properties.tenantId !== tenantId || administrator.properties.administratorType !== 'ActiveDirectory')
    throw new Error('Selected SQL administrator does not match the human verification principal/tenant.')
  if (options.groupObjectId) {
    const principal = await validateAdministrationPrincipal({
      graph: (url, init) => run(['rest', '--method', init.method, '--url', url, '--output', 'json']),
      groupObjectId: options.groupObjectId,
    })
    if (!principal.users.some(user => user.id === objectId))
      throw new Error('Interactive verifier is not an enabled direct workforce member.')
  } else {
    const user = await readWorkforceUser(
      (url, init) => run(['rest','--method',init.method,'--url',url,'--output','json']), objectId)
    if (!user.accountEnabled) throw new Error('The explicitly selected SQL individual is disabled.')
  }
  const token = await run(['account', 'get-access-token', '--subscription', subscriptionId,
    '--resource', 'https://database.windows.net/', '--output', 'json'])
  let claims
  try { claims = JSON.parse(Buffer.from(token.accessToken.split('.')[1], 'base64url').toString('utf8')) }
  catch { throw new Error('SQL token identity is unreadable; no connection was opened.') }
  if (token.tenant !== tenantId || claims.tid !== tenantId || claims.oid !== objectId || !Number.isFinite(claims.exp)
    || claims.exp * 1000 <= Date.now() || claims.aud !== 'https://database.windows.net/')
    throw new Error('SQL token tenant/identity/audience/expiry mismatch; no connection was opened.')
  accessToken = token.accessToken
  } else {
    // This path is provisioning only. Never invoke it to satisfy human verification.
    if (mode === 'apply') {
    if (!options.identityNames?.length)
      throw new Error('Explicit workload identities are required.')
    if (options.identityObjectIds)
      throw new Error('Workload SQL SIDs require identityClientIds, not Entra identityObjectIds.')
    if (options.identityClientIds) {
      if (options.identityClientIds.length !== options.identityNames.length)
        throw new Error('Every included workload name must have its exact application/client ID.')
      for (const id of options.identityClientIds) workloadPrincipalSid(id)
    } else {
      if (!options.sqlServerPrincipalId)
        throw new Error('Name-based workload creation requires the selected SQL server directory-resolution identity.')
      await preflightSqlDirectoryResolution({
        graph: (url, init) => run(['rest', '--method', init.method, '--url', url, '--output', 'json']),
        sqlServerPrincipalId: options.sqlServerPrincipalId,
      })
    }
    }
    if (!getWorkloadToken) {
      const { DefaultAzureCredential } = await import('@azure/identity')
      const credential = new DefaultAzureCredential({ tenantId })
      getWorkloadToken = scope => credential.getToken(scope)
    }
    const token = await getWorkloadToken('https://database.windows.net/.default')
    if (!token?.token || !Number.isFinite(token.expiresOnTimestamp) || token.expiresOnTimestamp <= Date.now())
      throw new Error('Workload SQL token is unavailable or expired; no human verification is implied.')
    accessToken = token.token
  }
  if (!connect) {
    const { default: sql } = await import('mssql')
    connect = config => new sql.ConnectionPool(config).connect()
  }
  let pool
  try { pool = await connect({
    server, database, connectionTimeout: 90_000, requestTimeout: 180_000,
    options: { encrypt: true, trustServerCertificate: false },
    authentication: { type: 'azure-active-directory-access-token', options: { token: accessToken } },
  }) } catch (error) {
    if (['ETIMEOUT', 'ESOCKET'].includes(error.code))
      throw Object.assign(new Error('SQL network path is unavailable; use an authorized network-connected operator host.'), { code: 'sql_network_required' })
    if (error.code === 'ELOGIN')
      throw Object.assign(new Error('SQL access is unavailable; product Admin does not grant SQL ownership.'),
        { code: purpose === 'human' ? 'sql_human_access_required' : 'sql_workload_access_required' })
    throw error
  }
  try {
    const before = await pool.request().query(`
SELECT CAST(CASE WHEN SCHEMA_ID(N'talentmatch') IS NOT NULL THEN 1 ELSE 0 END AS bit) AS schemaReady,
  (SELECT USER_NAME(principal_id) FROM sys.schemas WHERE name=N'talentmatch') AS schemaOwner,
  ORIGINAL_LOGIN() AS connectedIdentity, DB_NAME() AS databaseName,
  CAST(SERVERPROPERTY(N'ServerName') AS nvarchar(256)) AS logicalServerName;
`)
    if (before.recordset[0]?.databaseName !== database)
      throw new Error('SQL connection database does not match the selected target.')
    if (typeof before.recordset[0]?.logicalServerName !== 'string'
      || before.recordset[0].logicalServerName.toLowerCase().replace(/\.database\.windows\.net$/, '') !== expectedServer.toLowerCase())
      throw new Error('Fresh SQL connection does not identify the selected logical server; no bootstrap receipt.')
    if (before.recordset[0]?.schemaReady && before.recordset[0].schemaOwner !== 'dbo')
      throw new Error('Existing application schema is not owned by dbo; resolve ownership through the reviewed transition, not an implicit takeover.')
    if (mode === 'apply') {
      await pool.request().query(`
IF NOT EXISTS (SELECT 1 FROM sys.schemas WHERE name = N'talentmatch')
  EXEC(N'CREATE SCHEMA [talentmatch] AUTHORIZATION dbo');
`)
      if (purpose === 'workload') {
        if (options.identityClientIds && options.identityClientIds.length !== options.identityNames.length)
          throw new Error('Every included workload name must have its exact application/client ID.')
        for (const [index, name] of options.identityNames.entries())
          await pool.request().query(buildWorkloadSql(name, options.identityClientIds?.[index]))
      }
    }
    let verificationResult
    if (options.verifyTransition) {
      if (purpose !== 'human' || mode !== 'check' || !before.recordset[0]?.schemaReady || before.recordset[0].schemaOwner !== 'dbo')
        throw new Error('Transition verification requires self-authenticated human check with an existing dbo-owned schema.')
      const permissions = await pool.request().query(`SELECT
        HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'CREATE TABLE') AS canCreateTable,
        HAS_PERMS_BY_NAME(N'talentmatch', 'SCHEMA', 'ALTER') AS canAlterSchema;`)
      if (Number(permissions.recordset[0]?.canCreateTable) !== 1 || Number(permissions.recordset[0]?.canAlterSchema) !== 1)
        throw new Error('The fresh human SQL session cannot perform required schema bootstrap operations.')
      // Exercise actual schema-qualified bootstrap DDL/DML as this human. Roll back
      // the isolated probe; never create a database, persistent principal or grant.
      const probe = `__AdministrationVerification_${randomUUID().replaceAll('-', '')}`
      if (typeof options.beforeBootstrapProbe !== 'function' || typeof options.afterBootstrapProbe !== 'function')
        throw new Error('Transition bootstrap proof requires durable intent/read-back hooks.')
      await options.beforeBootstrapProbe(pool, probe)
      const operation = await pool.request().query(`
SET XACT_ABORT ON;
BEGIN TRY
 BEGIN TRANSACTION;
 CREATE TABLE [talentmatch].[${probe}] ([Id] int NOT NULL PRIMARY KEY);
 INSERT INTO [talentmatch].[${probe}] ([Id]) VALUES (1);
 SELECT COUNT(*) AS bootstrapVerified FROM [talentmatch].[${probe}];
 ROLLBACK;
END TRY
BEGIN CATCH
 IF @@TRANCOUNT>0 ROLLBACK;
 THROW;
END CATCH;`)
      if (Number(operation.recordset[0]?.bootstrapVerified) !== 1)
        throw new Error('The fresh human SQL bootstrap operation was not verified.')
      const readBack = await pool.request().input('probe', `talentmatch.${probe}`)
        .query("SELECT CASE WHEN OBJECT_ID(@probe,'U') IS NULL THEN 0 ELSE 1 END AS ProbeExists")
      if (Number(readBack.recordset[0]?.ProbeExists) !== 0)
        throw new Error('The isolated bootstrap probe did not roll back; safely paused without cleanup guesses.')
      await options.afterBootstrapProbe(probe)
      verificationResult = await options.verifyTransition(pool)
      const actual = await run(['rest', '--method', 'GET', '--url', sqlAdministratorPath(options.sqlTarget), '--output', 'json'])
      if (actual?.properties?.sid !== (options.groupObjectId || objectId) || actual.properties.tenantId !== tenantId)
        throw new Error('SQL administrator changed while verifying; no complete readiness result.')
    }
    return { mode, purpose, connected: true, schemaReady: mode === 'apply' || (Boolean(before.recordset[0]?.schemaReady) && before.recordset[0].schemaOwner === 'dbo'),
      ...(verificationResult ? { verificationResult } : {}), productionReady: false }
  } finally { await pool.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env
  runSqlBootstrap({
    tenantId: env.AZURE_TENANT_ID, subscriptionId: env.AZURE_SUBSCRIPTION_ID,
    objectId: env.ENTRA_VERIFICATION_MEMBER_OBJECT_ID || env.ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID,
    groupObjectId: env.ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID,
    server: env.SQL_SERVER_FQDN, database: env.SQL_DATABASE_NAME,
    mode: process.argv[2] ?? 'apply', purpose: process.argv[3] ?? 'workload',
    identityNames: [env.STACK_A_IDENTITY_NAME, env.STACK_B_IDENTITY_NAME].filter(Boolean),
    sqlServerPrincipalId: env.SQL_SERVER_IDENTITY_PRINCIPAL_ID,
    sqlTarget: { subscriptionId: env.AZURE_SUBSCRIPTION_ID, resourceGroup: env.SQL_RG, serverName: env.SQL_SERVER_NAME },
  }).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(`[sql-bootstrap] ${error.code ?? 'sql_bootstrap_failed'}: ${error.message}`)
    process.exitCode = 6
  })
}
