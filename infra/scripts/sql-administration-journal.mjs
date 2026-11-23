import { createHash, randomUUID } from 'node:crypto'
import { queryAdministrationSql } from './administration-async.mjs'

function failure(code, message, statusCode) {
  throw Object.assign(new Error(message), { code, ...(statusCode ? { statusCode } : {}) })
}

async function query(pool, text, values) {
  return queryAdministrationSql(pool, text, values, 'SQL journal request', 20_000)
}

export function createSqlJournalStore({ pool, tenantId, targetKey, runtimeClientIds = [] }) {
  if (!Array.isArray(runtimeClientIds)
    || runtimeClientIds.some(id => !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)))
    failure('configuration_invalid', 'Runtime journal restrictions require exact workload application/client IDs.')
  const targetHash = createHash('sha256').update(JSON.stringify([tenantId, targetKey])).digest('hex')
  const leaseId = randomUUID()
  const values = { targetHash, tenantId, targetKey, leaseId }
  const execute = (text, extra = {}) => query(pool, text, { ...values, ...extra }).catch(error => {
    if ([229, 262, 2760, 15151, 15247].includes(error.number))
      failure('sql_journal_access_required', 'SQL journal access requires database-owner setup or the approved deployment-operator role.')
    if (['ETIMEOUT', 'ESOCKET'].includes(error.code))
      failure('sql_network_required', 'The SQL journal network connection is unavailable; stop and resume from an approved SQL network path.')
    throw error
  })
  const leasedTarget = `TargetHash=@targetHash AND TenantId=@tenantId AND TargetKey=@targetKey
    AND LeaseId=@leaseId AND LeaseExpiresAt>SYSUTCDATETIME()`
  const requireLease = result => {
    if (!result.recordset[0])
      failure('transition_fence_conflict', 'The SQL journal lease or version is no longer current.', 412)
    return result.recordset[0]
  }
  return {
    async initialize(text, resumeOnly) {
      const exists = await execute("SELECT OBJECT_ID(N'talentmatch_deployment.AdministrationDeploymentJournals',N'U') AS Id")
      if (!exists.recordset[0]?.Id) {
        if (resumeOnly) failure('durable_state_required', 'No SQL deployment journal exists for this transition.')
        // Only coordination schema is bootstrapped here; application migrations
        // and all administration effects still run under the target lease.
        await execute(`SET XACT_ABORT ON;
BEGIN TRANSACTION;
DECLARE @lockResult int;
EXEC @lockResult=sys.sp_getapplock @Resource=N'talentmatch:administration-journal-schema',
  @LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=10000;
IF @lockResult<0 THROW 51000,'Cannot initialize the SQL administration journal.',1;
IF SCHEMA_ID(N'talentmatch_deployment') IS NULL EXEC(N'CREATE SCHEMA talentmatch_deployment AUTHORIZATION dbo');
IF OBJECT_ID(N'talentmatch_deployment.AdministrationDeploymentJournals',N'U') IS NULL
  CREATE TABLE talentmatch_deployment.AdministrationDeploymentJournals (
    TargetHash char(64) NOT NULL PRIMARY KEY,
    TenantId nvarchar(36) NOT NULL,
    TargetKey nvarchar(2000) NOT NULL,
    State nvarchar(max) NOT NULL CHECK (ISJSON(State)=1),
    Version bigint NOT NULL DEFAULT 0,
    LeaseId uniqueidentifier NULL,
    LeaseExpiresAt datetime2 NULL
  );
IF DATABASE_PRINCIPAL_ID(N'talentmatch_deployment_operator') IS NULL
  EXEC(N'CREATE ROLE talentmatch_deployment_operator AUTHORIZATION dbo');
GRANT SELECT,INSERT,UPDATE ON SCHEMA::talentmatch_deployment TO talentmatch_deployment_operator;
IF DATABASE_PRINCIPAL_ID(N'talentmatch_deployment_restricted') IS NULL
  EXEC(N'CREATE ROLE talentmatch_deployment_restricted AUTHORIZATION dbo');
DENY SELECT,INSERT,UPDATE,DELETE,ALTER,CONTROL,TAKE OWNERSHIP ON SCHEMA::talentmatch_deployment
  TO talentmatch_deployment_restricted;
COMMIT;`)
      }
      if (resumeOnly) return
      if (runtimeClientIds.length) {
        await execute(`SET XACT_ABORT ON;
BEGIN TRANSACTION;
DECLARE @lockResult int,@members nvarchar(max);
EXEC @lockResult=sys.sp_getapplock @Resource=N'talentmatch:administration-journal-schema',
  @LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=10000;
IF @lockResult<0 THROW 51000,'Cannot protect the SQL administration journal.',1;
SELECT @members=STRING_AGG(CAST(N'ALTER ROLE [talentmatch_deployment_restricted] ADD MEMBER '
  +QUOTENAME(p.name)+N';' AS nvarchar(max)),N'')
FROM sys.database_principals p
WHERE p.type='E' AND DATALENGTH(p.sid)=16
  AND TRY_CONVERT(uniqueidentifier,p.sid) IN (SELECT CONVERT(uniqueidentifier,value) FROM OPENJSON(@readers))
  AND NOT EXISTS (SELECT 1 FROM sys.database_role_members m JOIN sys.database_principals r
    ON r.principal_id=m.role_principal_id WHERE m.member_principal_id=p.principal_id
    AND r.name=N'talentmatch_deployment_restricted');
IF @members IS NOT NULL EXEC sys.sp_executesql @members;
COMMIT;`, { readers: JSON.stringify(runtimeClientIds) })
      }
      await execute(`SET XACT_ABORT ON;
BEGIN TRANSACTION;
IF NOT EXISTS (SELECT 1 FROM talentmatch_deployment.AdministrationDeploymentJournals WITH (UPDLOCK,HOLDLOCK)
  WHERE TargetHash=@targetHash)
BEGIN
  IF IS_MEMBER(N'db_owner')<>1 AND USER_NAME()<>N'dbo'
    THROW 51002,'A database owner must initialize each administration journal target.',1;
  IF OBJECT_ID(N'talentmatch.AdministrationTransitions',N'U') IS NOT NULL
  BEGIN
    DECLARE @historyExists bit=0;
    EXEC sys.sp_executesql N'SELECT @found=CASE WHEN EXISTS
      (SELECT 1 FROM talentmatch.AdministrationTransitions WHERE TargetKey=@target) THEN 1 ELSE 0 END',
      N'@target nvarchar(2000),@found bit OUTPUT',@target=@targetKey,@found=@historyExists OUTPUT;
    IF @historyExists=1 THROW 51001,'Existing administration history requires a reviewed journal migration.',1;
  END;
  INSERT INTO talentmatch_deployment.AdministrationDeploymentJournals(TargetHash,TenantId,TargetKey,State)
    VALUES(@targetHash,@tenantId,@targetKey,@state);
END;
COMMIT;`, { state: text }).catch(error => {
        if (error.number === 51001)
          failure('journal_migration_required', 'Existing administration history requires a reviewed journal migration; fencing must not be reset.')
        if (error.number === 51002)
          failure('sql_journal_bootstrap_required', 'A database owner must initialize the journal target and review prior transition history before scoped operators can resume it.')
        throw error
      })
    },
    async acquire() {
      const result = await execute(`UPDATE talentmatch_deployment.AdministrationDeploymentJournals
SET LeaseId=@leaseId,LeaseExpiresAt=DATEADD(second,60,SYSUTCDATETIME())
OUTPUT inserted.TargetHash
WHERE TargetHash=@targetHash AND TenantId=@tenantId AND TargetKey=@targetKey
  AND (LeaseId IS NULL OR LeaseExpiresAt<=SYSUTCDATETIME())`)
      if (!result.recordset[0])
        failure('transition_fence_conflict', 'The SQL journal is missing or another operator holds its lease.', 409)
    },
    async read() {
      const row = requireLease(await execute(`SELECT State,CAST(Version AS varchar(20)) AS Version
FROM talentmatch_deployment.AdministrationDeploymentJournals WHERE ${leasedTarget}`))
      return { text: row.State, version: row.Version }
    },
    async write(text, version) {
      const row = requireLease(await execute(`UPDATE talentmatch_deployment.AdministrationDeploymentJournals
SET State=@state,Version=Version+1
OUTPUT CAST(inserted.Version AS varchar(20)) AS Version
WHERE ${leasedTarget} AND Version=@version`, { state: text, version }))
      return { version: row.Version }
    },
    async renew() {
      requireLease(await execute(`UPDATE talentmatch_deployment.AdministrationDeploymentJournals
SET LeaseExpiresAt=DATEADD(second,60,SYSUTCDATETIME())
OUTPUT inserted.TargetHash WHERE ${leasedTarget}`))
    },
    async release() {
      await execute(`UPDATE talentmatch_deployment.AdministrationDeploymentJournals
SET LeaseId=NULL,LeaseExpiresAt=NULL
WHERE TargetHash=@targetHash AND TenantId=@tenantId AND TargetKey=@targetKey AND LeaseId=@leaseId`)
    },
  }
}
