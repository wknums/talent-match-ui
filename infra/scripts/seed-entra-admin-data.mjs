#!/usr/bin/env node

import { randomUUID } from 'node:crypto'
import { readFileSync, unlinkSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { azureCliJson, validateAdministrationPrincipal } from './reconcile-entra-administration.mjs'

const requiredConfigurationFields = [
  'tenantId',
  'objectId',
  'username',
  'fullName',
  'email',
  'organizationName',
  'departmentName',
]

export function validateBootstrapConfiguration(configuration, mode = 'apply') {
  const missingFields = requiredConfigurationFields.filter(
    field => !(configuration.groupObjectId?.trim() && ['username','fullName','email'].includes(field)) && !configuration[field]?.trim(),
  )

  if (missingFields.length > 0) {
    throw new Error(`Missing bootstrap configuration: ${missingFields.join(', ')}`)
  }
  if (configuration.groupObjectId?.trim()) {
    const required = mode === 'check' ? ['environmentKey','sqlTargetKey']
      : ['transitionId', 'fencingToken', 'leaseOwner', 'environmentKey', 'sqlTargetKey']
    if (required.some(key => !String(configuration[key] ?? '').trim()))
      throw new Error('Group bootstrap requires a pending transition, lease owner/fencing token and exact environment/SQL target.')
    if (configuration.objectId === configuration.groupObjectId)
      throw new Error('The group cannot be seeded as a user.')
  }

  return configuration
}

export function buildBootstrapSql(mode) {
  if (mode === 'check') return checkSql
  if (mode === 'apply') return applySql
  throw new Error(`Unsupported bootstrap mode: ${mode}`)
}

export function buildIndividualCandidateBootstrapSql() {
  // Reuse the delivered transactional personal-context seed, replacing only
  // its legacy direct-authority guard for a fenced, exact pending individual.
  return applySql.replace(
    `IF EXISTS (SELECT 1 FROM [talentmatch].[SystemAdministrationConfigurations] WHERE TenantId=@tenantId AND Mode='group')
    THROW 51010, 'Committed group mode forbids a personal/global bootstrap source.', 1;`,
    `DECLARE @candidate nvarchar(max),@candidateVersion int;
  SELECT @candidate=CandidateConfiguration,@candidateVersion=CandidateVersion FROM talentmatch.AdministrationTransitions WITH(UPDLOCK,HOLDLOCK)
   WHERE Id=@transitionId AND LeaseOwner=@leaseOwner AND FencingToken=@fencingToken
   AND LeaseExpiresAt>SYSUTCDATETIME() AND Phase IN('prepared','sql_switched');
  IF @candidate IS NULL OR JSON_VALUE(@candidate,'$.mode')<>'individual'
   OR ISNULL(JSON_VALUE(@candidate,'$.legacyIndividualObjectId'),'')<>@objectId
   OR ISNULL(JSON_VALUE(@candidate,'$.tenantId'),'')<>@tenantId
   OR ISNULL(JSON_VALUE(@candidate,'$.environmentKey'),'')<>@environmentKey
   OR ISNULL(JSON_VALUE(@candidate,'$.sqlTargetKey'),'')<>@sqlTargetKey
   OR ISNULL(TRY_CONVERT(int,JSON_VALUE(@candidate,'$.authorityVersion')),-1)<>@candidateVersion
   OR ISNULL(TRY_CONVERT(datetime2,@evidenceExpiresAt),'19000101')<=SYSUTCDATETIME()
   THROW 51010,'Exact fenced individual candidate required; no production promotion.',1;
  IF EXISTS(SELECT 1 FROM talentmatch.SystemAdministrationConfigurations WHERE TenantId=@tenantId AND Mode='group')
   AND @selectedBootstrapGrantId IS NULL
   THROW 51010,'An individual prerequisite needs an exact selected existing or reviewed deployment grant.',1;
  DECLARE @existingBootstrapId nvarchar(36);
  SELECT TOP(1) @existingBootstrapId=Id FROM talentmatch.RoleAssignments
   WHERE TenantId=@tenantId AND UserObjectId=@objectId AND Role='admin' AND Source='bootstrap'
   AND OrganizationId IS NULL AND DepartmentId IS NULL;`,
  ).replace(`  IF EXISTS (
    SELECT 1 FROM [talentmatch].[RoleAssignments] WITH (UPDLOCK, HOLDLOCK)
    WHERE TenantId = @tenantId AND Source = 'bootstrap' AND Status = 'active'
      AND UserObjectId <> @objectId
  )
    THROW 51003, 'Another active bootstrap administrator already exists for this tenant.', 1;`,
  `  -- Other selected production authority is retained until this candidate's CAS.`)
    .replace(`  ORDER BY CASE WHEN Status = 'active' THEN 0 ELSE 1 END, EffectiveAt DESC;`,
      `    AND (@selectedBootstrapGrantId IS NULL OR Id=@selectedBootstrapGrantId)
  ORDER BY CASE WHEN Status = 'active' THEN 0 ELSE 1 END, EffectiveAt DESC;`)
    .replace(`  IF @changed = 1\n  BEGIN\n    UPDATE [talentmatch].[Users]`,
    `  IF @organizationId<>JSON_VALUE(@candidate,'$.initialOrganizationId')
    OR @departmentId<>JSON_VALUE(@candidate,'$.initialDepartmentId')
    THROW 51010,'Candidate context drift; no bootstrap assignment change.',1;
  IF @selectedBootstrapGrantId IS NOT NULL AND @roleAssignmentId<>@selectedBootstrapGrantId
    THROW 51010,'Restored bootstrap grant ID drift; no implicit grant replacement.',1;
  UPDATE talentmatch.RoleAssignments SET ManagedTransitionId=@transitionId,
    ManagementSource=CASE WHEN @existingBootstrapId IS NULL OR @roleAssignmentId=@restoredBootstrapGrantId
      THEN 'deployment' ELSE ManagementSource END,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@leaseOwner
   WHERE Id=@roleAssignmentId AND UserObjectId=@objectId AND Role='admin' AND Source='bootstrap'
   AND OrganizationId IS NULL AND DepartmentId IS NULL AND Status='active'
   AND (ManagedTransitionId IS NULL OR ManagedTransitionId<>@transitionId
     OR (Id=@restoredBootstrapGrantId AND ManagementSource<>'deployment'));
  IF @@ROWCOUNT>0 SET @changed=1;
  IF @changed = 1
  BEGIN
    UPDATE [talentmatch].[Users]`)
    .replace(`@newAuditEventId, @objectId,
    CASE WHEN @changed = 1 THEN 'auth.seed.applied' ELSE 'auth.seed.checked' END,
    'AuthorizationSeed', @userId, @detailsJson`, `@newAuditEventId, @leaseOwner,
    'auth.admin.candidate.prepared',
    'AdministrationTransition', @transitionId, @detailsJson`)
}

/** Shared pending scope only: no user/profile/personal Admin grant and no
 * requirement that the control-plane operator impersonate a selected member. */
export async function prepareGroupCandidateContext({ pool, sql, journal, principal, organizationName, departmentName }) {
  await journal.assertLease()
  const transition = journal.snapshot().transition
  const candidate = typeof transition.candidateConfiguration === 'string'
    ? JSON.parse(transition.candidateConfiguration) : transition.candidateConfiguration
  if (candidate.mode !== 'group' || principal.mode !== 'group' || principal.objectId !== candidate.groupObjectId
    || !principal.users?.length || !Number.isFinite(principal.collectedAt) || !Number.isFinite(principal.expiresAt)
    || principal.collectedAt > Date.now() || principal.expiresAt <= Date.now()
    || principal.expiresAt > principal.collectedAt + 300_000
    || principal.users.some(user => user.accountEnabled !== true || user.userType !== 'Member')
    || !organizationName || !departmentName)
    throw new Error('Pending context preparation requires current complete selected-group evidence and explicit scope.')
  const prefix = buildGroupBootstrapSql('apply').split('  -- The schema is owned by dbo, never by an individual group member.')[0]
    .replace(`  IF EXISTS (SELECT 1 FROM [talentmatch].[Users] WHERE AuthenticationProvider='entra'
    AND EntraTenantId=@tenantId AND EntraObjectId=@objectId AND IsActive = 0)
    THROW 51011, 'Application identity is disabled; bootstrap cannot reactivate it.', 1;`, '')
  const statement = `${prefix}
  INSERT INTO talentmatch.ProcessingEvents(Id,Actor,Action,EntityType,EntityId,DetailsJson,Timestamp,CorrelationId)
   VALUES(@audit,@objectId,'auth.admin.context.prepared','AdministrationTransition',@transitionId,
     N'{"result":"partial","productionAuthorityGranted":false}',SYSUTCDATETIME(),@correlation);
  COMMIT TRANSACTION;
  SELECT @organizationId AS organizationId,@departmentId AS departmentId,@mappingId AS mappingId;
END TRY
BEGIN CATCH
 IF @@TRANCOUNT>0 ROLLBACK TRANSACTION;
 THROW;
END CATCH;`
  const values = { transitionId: transition.id, fencingToken: journal.fencingToken, leaseOwner: journal.snapshot().owner,
    tenantId: candidate.tenantId, groupObjectId: candidate.groupObjectId, environmentKey: candidate.environmentKey,
    sqlTargetKey: candidate.sqlTargetKey, evidenceExpiresAt: new Date(principal.expiresAt).toISOString(),
    organizationName, departmentName, objectId: journal.snapshot().owner, audit: randomUUID(), correlation: transition.id }
  const request = pool.request()
  for (const [name, value] of Object.entries(values)) request.input(name, sql.NVarChar, typeof value === 'number' ? String(value) : value)
  const result = await request.query(statement)
  if (result.recordset?.[0]?.mappingId !== candidate.systemRoleGroupMappingId)
    throw new Error('Pending shared scope did not converge; no member or production authority was seeded.')
  return result.recordset[0]
}

export async function validateBootstrapSchema(pool, groupMode = false) {
  const result = await pool.request().query(`
SELECT required.tableName
FROM (VALUES
  ('talentmatch.Users'),
  ('talentmatch.Organizations'),
  ('talentmatch.Departments'),
  ('talentmatch.OrganizationMemberships'),
  ('talentmatch.DepartmentMemberships'),
  ('talentmatch.RoleAssignments'),
  ('talentmatch.ProcessingEvents'),
  ('talentmatch.SystemAdministrationConfigurations')
  ${groupMode ? ", ('talentmatch.AdministrationTransitions'), ('talentmatch.RoleGroupMappings'), ('talentmatch.Jobs')" : ''}
) AS required(tableName)
WHERE OBJECT_ID(required.tableName, 'U') IS NULL;
`)
  if (result.recordset.length > 0) {
    throw new Error(
      `Application database schema is not ready. Missing tables: ${result.recordset.map(row => row.tableName).join(', ')}. `
      + 'Verify SQL_SERVER_FQDN and SQL_DATABASE_NAME match the deployed application, deploy the application ZIP, '
      + 'and wait for database initialization to complete before retrying. '
      + 'bootstrap-sql-entra-users.mjs creates the schema and identity permissions; it does not create application tables.',
    )
  }
}

export function buildGroupBootstrapSql(mode) {
  if (mode === 'check') return `
SELECT t.Phase AS transitionPhase, t.CandidateVersion AS candidateVersion,
  c.AuthorityVersion AS committedVersion,
  c.Mode AS committedMode,
  CAST(CASE WHEN c.Mode='group' AND c.GroupObjectId=@groupObjectId AND c.AuthorityVersion>0
    AND o.Status='active' AND d.Status='active' AND d.OrganizationId=c.InitialOrganizationId
    AND m.Purpose='system_admin' AND m.Enabled=1 AND m.GroupObjectId=@groupObjectId AND m.TenantId=@tenantId
    THEN 1 ELSE 0 END AS bit) AS authorityContextReady,
  CAST(CASE WHEN committedTransition.Phase='complete' AND NOT EXISTS (
    SELECT 1 FROM [talentmatch].[AdministrationTransitions] pending
    WHERE JSON_VALUE(pending.CandidateConfiguration,'$.environmentKey')=@environmentKey
      AND JSON_VALUE(pending.CandidateConfiguration,'$.tenantId')=@tenantId
      AND JSON_VALUE(pending.CandidateConfiguration,'$.sqlTargetKey')=@sqlTargetKey
      AND pending.Phase NOT IN ('complete','rolled_back')
    ) THEN 1 ELSE 0 END AS bit) AS cleanupComplete,
  CAST(CASE WHEN t.Id IS NOT NULL AND t.LeaseExpiresAt > SYSUTCDATETIME()
    AND t.FencingToken = @fencingToken AND t.LeaseOwner = @leaseOwner
    AND JSON_VALUE(t.CandidateConfiguration, '$.mode') = 'group'
    AND JSON_VALUE(t.CandidateConfiguration, '$.groupObjectId') = @groupObjectId
    AND JSON_VALUE(t.CandidateConfiguration, '$.tenantId') = @tenantId
    AND JSON_VALUE(t.CandidateConfiguration, '$.environmentKey') = @environmentKey
    AND JSON_VALUE(t.CandidateConfiguration, '$.sqlTargetKey') = @sqlTargetKey
    THEN 1 ELSE 0 END AS bit) AS pendingCandidateMatches,
  CAST(CASE WHEN u.IsActive = 0 THEN 1 ELSE 0 END AS bit) AS identityDisabled
FROM (VALUES (1)) seed(value)
LEFT JOIN [talentmatch].[AdministrationTransitions] t ON t.Id = @transitionId
LEFT JOIN [talentmatch].[SystemAdministrationConfigurations] c ON c.EnvironmentKey = @environmentKey
  AND c.TenantId = @tenantId AND c.SqlTargetKey = @sqlTargetKey
LEFT JOIN [talentmatch].[Organizations] o ON o.Id=c.InitialOrganizationId
LEFT JOIN [talentmatch].[Departments] d ON d.Id=c.InitialDepartmentId
LEFT JOIN [talentmatch].[RoleGroupMappings] m ON m.Id=c.SystemRoleGroupMappingId
LEFT JOIN [talentmatch].[AdministrationTransitions] committedTransition ON committedTransition.Id=c.CommittedTransitionId
LEFT JOIN [talentmatch].[Users] u ON u.AuthenticationProvider = 'entra'
  AND u.EntraTenantId = @tenantId AND u.EntraObjectId = @objectId;
`
  if (mode !== 'apply') throw new Error(`Unsupported bootstrap mode: ${mode}`)
  return `
SET XACT_ABORT ON;
BEGIN TRANSACTION;
BEGIN TRY
  DECLARE @lockResult int, @candidate nvarchar(max), @candidateVersion int;
  DECLARE @organizationId nvarchar(36), @departmentId nvarchar(36), @userId nvarchar(36);
  DECLARE @organizationMembershipId nvarchar(36), @departmentMembershipId nvarchar(36), @changed bit = 0;
  DECLARE @lockResource nvarchar(255) = CONCAT('talentmatch:entra-bootstrap:', @tenantId);
  EXEC @lockResult = sys.sp_getapplock @Resource=@lockResource, @LockMode='Exclusive',
    @LockOwner='Transaction', @LockTimeout=60000;
  IF @lockResult < 0 THROW 51002, 'Could not acquire the bootstrap authorization lock.', 1;
  SELECT @candidate = CandidateConfiguration, @candidateVersion = CandidateVersion
  FROM [talentmatch].[AdministrationTransitions] WITH (UPDLOCK, HOLDLOCK)
  WHERE Id = @transitionId AND FencingToken = @fencingToken AND LeaseOwner = @leaseOwner
    AND LeaseExpiresAt > SYSUTCDATETIME() AND Phase IN ('prepared','sql_switched');
  IF @candidate IS NULL OR ISNULL(JSON_VALUE(@candidate, '$.mode'), '') <> 'group'
    OR ISNULL(JSON_VALUE(@candidate, '$.tenantId'), '') <> @tenantId
    OR ISNULL(JSON_VALUE(@candidate, '$.groupObjectId'), '') <> @groupObjectId
    OR ISNULL(JSON_VALUE(@candidate, '$.environmentKey'), '') <> @environmentKey
    OR ISNULL(JSON_VALUE(@candidate, '$.sqlTargetKey'), '') <> @sqlTargetKey
    OR ISNULL(TRY_CONVERT(int,JSON_VALUE(@candidate, '$.authorityVersion')),-1) <> @candidateVersion
    OR ISNULL(TRY_CONVERT(datetime2,@evidenceExpiresAt),'19000101') <= SYSUTCDATETIME()
    THROW 51010, 'Pending transition/lease/candidate mismatch; no authority was promoted.', 1;
  SET @organizationId = JSON_VALUE(@candidate, '$.initialOrganizationId');
  SET @departmentId = JSON_VALUE(@candidate, '$.initialDepartmentId');
  IF @organizationId IS NULL OR @departmentId IS NULL
    THROW 51010, 'Pending candidate initial context is incomplete.', 1;
  IF EXISTS (SELECT 1 FROM [talentmatch].[Jobs] WHERE OrganizationId IS NULL OR DepartmentId IS NULL)
    THROW 51012, 'Existing job scope is ambiguous; no bootstrap reassignment.', 1;
  IF EXISTS (SELECT 1 FROM [talentmatch].[Users] WHERE AuthenticationProvider='entra'
    AND EntraTenantId=@tenantId AND EntraObjectId=@objectId AND IsActive = 0)
    THROW 51011, 'Application identity is disabled; bootstrap cannot reactivate it.', 1;
  IF EXISTS (SELECT 1 FROM [talentmatch].[Organizations] WHERE Name=@organizationName
    AND Status='active' AND Id<>@organizationId)
    OR EXISTS (SELECT 1 FROM [talentmatch].[Organizations] WHERE Id=@organizationId
      AND (Name<>@organizationName OR Status<>'active'))
    OR EXISTS (SELECT 1 FROM [talentmatch].[Departments] WHERE OrganizationId=@organizationId
      AND Name=@departmentName AND Status='active' AND Id<>@departmentId)
    OR EXISTS (SELECT 1 FROM [talentmatch].[Departments] WHERE Id=@departmentId
      AND (OrganizationId<>@organizationId OR Name<>@departmentName OR Status<>'active'))
    THROW 51012, 'Existing initial job/default scope is ambiguous; resolve through the transition.', 1;
  IF NOT EXISTS (SELECT 1 FROM [talentmatch].[Organizations] WHERE Id=@organizationId)
    INSERT INTO [talentmatch].[Organizations](Id,Name,Status,CreatedAt,UpdatedAt,UpdatedBy)
      VALUES(@organizationId,@organizationName,'active',SYSUTCDATETIME(),SYSUTCDATETIME(),@objectId);
  IF NOT EXISTS (SELECT 1 FROM [talentmatch].[Departments] WHERE Id=@departmentId)
    INSERT INTO [talentmatch].[Departments](Id,OrganizationId,Name,Status,CreatedAt,UpdatedAt,UpdatedBy)
      VALUES(@departmentId,@organizationId,@departmentName,'active',SYSUTCDATETIME(),SYSUTCDATETIME(),@objectId);
  DECLARE @mappingId nvarchar(36) = JSON_VALUE(@candidate, '$.systemRoleGroupMappingId');
  IF @mappingId IS NULL OR EXISTS (SELECT 1 FROM [talentmatch].[RoleGroupMappings]
    WHERE (TenantId=@tenantId AND GroupObjectId=@groupObjectId AND Id<>@mappingId)
      OR (Id=@mappingId AND (TenantId<>@tenantId OR GroupObjectId<>@groupObjectId OR Role<>'admin'
        OR Purpose<>'system_admin' OR OrganizationId IS NOT NULL OR DepartmentId IS NOT NULL)))
    THROW 51012, 'Candidate system mapping is ambiguous; scoped bindings are preserved.', 1;
  IF NOT EXISTS (SELECT 1 FROM [talentmatch].[RoleGroupMappings] WHERE Id=@mappingId)
  BEGIN
    INSERT INTO [talentmatch].[RoleGroupMappings](Id,TenantId,GroupObjectId,Role,Enabled,Purpose,CreatedAt,UpdatedAt,UpdatedBy)
      VALUES(@mappingId,@tenantId,@groupObjectId,'admin',1,'system_admin',SYSUTCDATETIME(),SYSUTCDATETIME(),@objectId);
    SET @changed=1;
  END;
  IF EXISTS(SELECT 1 FROM [talentmatch].[RoleGroupMappings] WHERE Id=@mappingId AND Enabled=0)
  BEGIN
    UPDATE [talentmatch].[RoleGroupMappings] SET Enabled=1,UpdatedAt=SYSUTCDATETIME(),UpdatedBy=@objectId
      WHERE Id=@mappingId AND TenantId=@tenantId AND GroupObjectId=@groupObjectId AND Purpose='system_admin';
    SET @changed=1;
  END;
  -- The schema is owned by dbo, never by an individual group member.
  IF SCHEMA_ID(N'talentmatch') IS NULL EXEC(N'CREATE SCHEMA [talentmatch] AUTHORIZATION dbo');
  SELECT @userId=Id FROM [talentmatch].[Users] WITH (UPDLOCK,HOLDLOCK)
    WHERE AuthenticationProvider='entra' AND EntraTenantId=@tenantId AND EntraObjectId=@objectId;
  IF @userId IS NULL
  BEGIN
    SET @userId=@newUserId;
    INSERT INTO [talentmatch].[Users](Id,Username,Role,FullName,Email,Department,PasswordHash,CreatedAt,
      PasswordResetRequired,AuthenticationProvider,EntraTenantId,EntraObjectId,IsActive)
    VALUES(@userId,@username,'business_panel',@fullName,@email,@departmentName,NULL,SYSUTCDATETIME(),
      0,'entra',@tenantId,@objectId,1);
    SET @changed=1;
  END;
  SELECT @organizationMembershipId=Id FROM [talentmatch].[OrganizationMemberships] WITH (UPDLOCK,HOLDLOCK)
    WHERE UserId=@userId AND OrganizationId=@organizationId AND Status='active';
  -- Reject corrupt existing defaults instead of selecting an arbitrary department.
  IF @organizationMembershipId IS NOT NULL
    AND EXISTS (SELECT 1 FROM [talentmatch].[OrganizationMemberships] WHERE Id=@organizationMembershipId AND DefaultDepartmentMembershipId IS NOT NULL)
    AND NOT EXISTS (
    SELECT 1 FROM [talentmatch].[OrganizationMemberships] om
    JOIN [talentmatch].[DepartmentMemberships] dm ON dm.Id=om.DefaultDepartmentMembershipId
      AND dm.UserId=om.UserId AND dm.OrganizationId=om.OrganizationId AND dm.Status='active'
    JOIN [talentmatch].[Departments] d ON d.Id=dm.DepartmentId AND d.OrganizationId=dm.OrganizationId AND d.Status='active'
    WHERE om.Id=@organizationMembershipId)
    THROW 51012, 'Existing default scope is ambiguous; no bootstrap overwrite.', 1;
  IF @organizationMembershipId IS NULL OR EXISTS (
    SELECT 1 FROM [talentmatch].[OrganizationMemberships] WHERE Id=@organizationMembershipId AND DefaultDepartmentMembershipId IS NULL)
  BEGIN
    SELECT @departmentMembershipId=Id FROM [talentmatch].[DepartmentMemberships] WITH (UPDLOCK,HOLDLOCK)
      WHERE UserId=@userId AND DepartmentId=@departmentId AND OrganizationId=@organizationId AND Status='active';
    IF @departmentMembershipId IS NULL
    BEGIN
      SET @departmentMembershipId=@newDepartmentMembershipId;
      INSERT INTO [talentmatch].[DepartmentMemberships](Id,UserId,OrganizationId,DepartmentId,Status,EffectiveAt,UpdatedBy)
        VALUES(@departmentMembershipId,@userId,@organizationId,@departmentId,'active',SYSUTCDATETIME(),@objectId);
    END;
    IF @organizationMembershipId IS NULL
    BEGIN
      SET @organizationMembershipId=@newOrganizationMembershipId;
      INSERT INTO [talentmatch].[OrganizationMemberships](Id,UserId,OrganizationId,DefaultDepartmentMembershipId,Status,EffectiveAt,UpdatedBy)
        VALUES(@organizationMembershipId,@userId,@organizationId,@departmentMembershipId,'active',SYSUTCDATETIME(),@objectId);
    END
    ELSE
      UPDATE [talentmatch].[OrganizationMemberships] SET DefaultDepartmentMembershipId=@departmentMembershipId,
        UpdatedBy=@objectId WHERE Id=@organizationMembershipId AND DefaultDepartmentMembershipId IS NULL;
    SET @changed=1;
  END;
  IF @changed=1
  BEGIN
    UPDATE [talentmatch].[Users] SET AuthorizationVersion=AuthorizationVersion+1 WHERE Id=@userId;
    DECLARE @details nvarchar(max) = (SELECT @transitionId AS transitionId,@groupObjectId AS selectedPrincipalId,
      @candidateVersion AS candidateVersion,@sqlTargetKey AS targetKey FOR JSON PATH,WITHOUT_ARRAY_WRAPPER);
    INSERT INTO [talentmatch].[ProcessingEvents](Id,Actor,Action,EntityType,EntityId,DetailsJson,Timestamp,CorrelationId)
      VALUES(@newAuditEventId,@objectId,'auth.group_context.prepared','AdministrationTransition',@transitionId,
        @details,SYSUTCDATETIME(),@correlationId);
  END;
  IF NOT EXISTS (SELECT 1 FROM [talentmatch].[AdministrationTransitions]
    WHERE Id=@transitionId AND FencingToken=@fencingToken AND LeaseOwner=@leaseOwner AND LeaseExpiresAt>SYSUTCDATETIME()
      AND TRY_CONVERT(datetime2,@evidenceExpiresAt)>SYSUTCDATETIME())
    THROW 51010, 'Lease expired before bootstrap commit.', 1;
  COMMIT TRANSACTION;
  SELECT @changed AS changed,@userId AS userId,@organizationId AS organizationId,@departmentId AS departmentId,
    @candidateVersion AS candidateVersion,CAST(0 AS bit) AS productionReady;
END TRY
BEGIN CATCH
  IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
  THROW;
END CATCH;
`
}

export async function runBootstrapSeed({ pool, sql, mode, configuration, verifyMember }) {
  validateBootstrapConfiguration(configuration, mode)
  const groupMode = Boolean(configuration.groupObjectId?.trim())
  await validateBootstrapSchema(pool, groupMode)
  let proof
  if (groupMode) {
    if (typeof verifyMember !== 'function') throw new Error('Fresh direct member-as-self verification is required.')
    proof = await verifyMember(configuration.objectId)
    const now = Date.now()
    if (proof?.mode !== 'group' || proof.objectId !== configuration.groupObjectId
      || !Number.isFinite(proof.collectedAt) || !Number.isFinite(proof.expiresAt)
      || proof.collectedAt > now || proof.expiresAt <= now || proof.expiresAt > proof.collectedAt + 300_000
      || !proof.users?.some(u => u.id === configuration.objectId && u.accountEnabled === true && u.userType === 'Member'))
      throw new Error('Fresh complete direct workforce evidence does not match the candidate verifier.')
  }
  const individualCandidate = !groupMode && mode === 'apply' && Boolean(configuration.transitionId)
  if (individualCandidate && ['fencingToken', 'leaseOwner', 'environmentKey', 'sqlTargetKey'].some(key => !configuration[key]))
    throw new Error('Individual candidate preparation requires its exact pending fence and target.')
  if (individualCandidate) {
    if (typeof verifyMember !== 'function') throw new Error('Current selected individual evidence is required.')
    proof = await verifyMember(configuration.objectId)
    if (proof.mode !== 'individual' || proof.objectId !== configuration.objectId
      || !Number.isFinite(proof.collectedAt) || !Number.isFinite(proof.expiresAt)
      || proof.collectedAt > Date.now() || proof.expiresAt <= Date.now()
      || proof.expiresAt > proof.collectedAt + 300_000
      || !proof.users?.some(user => user.id === configuration.objectId
        && user.accountEnabled === true && user.userType === 'Member'))
      throw new Error('Exact current enabled individual evidence is required; group proof cannot substitute.')
  }
  const statement = groupMode ? buildGroupBootstrapSql(mode)
    : individualCandidate ? buildIndividualCandidateBootstrapSql() : buildBootstrapSql(mode)
  const request = pool.request()
  const values = { transitionId: null, fencingToken: null, leaseOwner: null,
    restoredBootstrapGrantId: null, selectedBootstrapGrantId: null, ...configuration }
  if (proof) {
    const user = proof.users.find(u => u.id === configuration.objectId)
    if (!user.userPrincipalName || !user.displayName) throw new Error('Verified member presentation properties are incomplete.')
    Object.assign(values, { username: user.userPrincipalName, fullName: user.displayName,
      email: user.mail || user.userPrincipalName, evidenceExpiresAt: new Date(proof.expiresAt).toISOString() })
  }
  if (mode === 'apply') {
    for (const name of ['newUserId', 'newOrganizationId', 'newDepartmentId', 'newOrganizationMembershipId',
      'newDepartmentMembershipId', 'newRoleAssignmentId', 'newAuditEventId', 'correlationId']) values[name] = randomUUID()
    if (groupMode) values.newUserId = configuration.objectId
    if (individualCandidate) {
      values.newOrganizationId = configuration.initialOrganizationId
      values.newDepartmentId = configuration.initialDepartmentId
    }
  }
  for (const [name, value] of Object.entries(values)) {
    if (statement.includes(`@${name}`)) request.input(name, sql.NVarChar, typeof value === 'number' ? String(value) : value)
  }
  const result = await request.query(statement)
  if (!result.recordset?.[0]) throw new Error('Bootstrap returned no verified state.')
  return { mode, ...result.recordset[0] }
}

const checkSql = `
SELECT
  (SELECT TOP (1) Mode FROM [talentmatch].[SystemAdministrationConfigurations] WHERE TenantId=@tenantId) AS committedMode,
  CAST(CASE WHEN bootstrapUser.Id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS userReady,
  CAST(CASE WHEN organization.Id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS organizationReady,
  CAST(CASE WHEN department.Id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS departmentReady,
  CAST(CASE WHEN organizationMembership.Id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS organizationMembershipReady,
  CAST(CASE WHEN departmentMembership.Id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS departmentMembershipReady,
  CAST(CASE WHEN roleAssignment.Id IS NOT NULL THEN 1 ELSE 0 END AS bit) AS roleAssignmentReady,
  bootstrapUser.Id AS userId,
  bootstrapUser.AuthorizationVersion AS authorizationVersion,
  organization.Id AS organizationId,
  department.Id AS departmentId,
  roleAssignment.Id AS roleAssignmentId
FROM (VALUES (1)) AS seed(value)
OUTER APPLY (
  SELECT TOP (1) Id, AuthorizationVersion
  FROM [talentmatch].[Users]
  WHERE AuthenticationProvider = 'entra'
    AND EntraTenantId = @tenantId
    AND EntraObjectId = @objectId
    AND IsActive = 1
) AS bootstrapUser
OUTER APPLY (
  SELECT TOP (1) Id
  FROM [talentmatch].[Organizations]
  WHERE Name = @organizationName AND Status = 'active'
) AS organization
OUTER APPLY (
  SELECT TOP (1) Id
  FROM [talentmatch].[Departments]
  WHERE OrganizationId = organization.Id
    AND Name = @departmentName
    AND Status = 'active'
) AS department
OUTER APPLY (
  SELECT TOP (1) Id
  FROM [talentmatch].[DepartmentMemberships]
  WHERE UserId = bootstrapUser.Id
    AND OrganizationId = organization.Id
    AND DepartmentId = department.Id
    AND Status = 'active'
) AS departmentMembership
OUTER APPLY (
  SELECT TOP (1) Id
  FROM [talentmatch].[OrganizationMemberships]
  WHERE UserId = bootstrapUser.Id
    AND OrganizationId = organization.Id
    AND DefaultDepartmentMembershipId = departmentMembership.Id
    AND Status = 'active'
) AS organizationMembership
OUTER APPLY (
  SELECT TOP (1) Id
  FROM [talentmatch].[RoleAssignments]
  WHERE TenantId = @tenantId
    AND UserObjectId = @objectId
    AND Source = 'bootstrap'
    AND Role = 'admin'
    AND OrganizationId IS NULL
    AND DepartmentId IS NULL
    AND Status = 'active'
    AND UserId = bootstrapUser.Id
) AS roleAssignment;
`

const applySql = `
SET XACT_ABORT ON;
BEGIN TRANSACTION;

BEGIN TRY
  DECLARE @changed bit = 0;
  DECLARE @userId nvarchar(36);
  DECLARE @organizationId nvarchar(36);
  DECLARE @departmentId nvarchar(36);
  DECLARE @organizationMembershipId nvarchar(36);
  DECLARE @departmentMembershipId nvarchar(36);
  DECLARE @roleAssignmentId nvarchar(36);
  DECLARE @lockResult int;
  DECLARE @lockResource nvarchar(255) = CONCAT('talentmatch:entra-bootstrap:', @tenantId);

  EXEC @lockResult = sys.sp_getapplock
    @Resource = @lockResource,
    @LockMode = 'Exclusive',
    @LockOwner = 'Transaction',
    @LockTimeout = 60000;
  IF @lockResult < 0
    THROW 51002, 'Could not acquire the bootstrap authorization lock.', 1;
  IF EXISTS (SELECT 1 FROM [talentmatch].[SystemAdministrationConfigurations] WHERE TenantId=@tenantId AND Mode='group')
    THROW 51010, 'Committed group mode forbids a personal/global bootstrap source.', 1;

  SELECT @userId = Id
  FROM [talentmatch].[Users] WITH (UPDLOCK, HOLDLOCK)
  WHERE AuthenticationProvider = 'entra'
    AND EntraTenantId = @tenantId
    AND EntraObjectId = @objectId;
  IF EXISTS (SELECT 1 FROM [talentmatch].[Users] WHERE Id=@userId AND IsActive=0)
    THROW 51011, 'Application identity is disabled; bootstrap cannot reactivate it.', 1;

  IF @userId IS NULL
  BEGIN
    IF EXISTS (SELECT 1 FROM [talentmatch].[Users] WHERE Username = @username)
      THROW 51001, 'The bootstrap username belongs to another application identity.', 1;

    SET @userId = @newUserId;
    INSERT INTO [talentmatch].[Users] (
      Id, Username, Role, FullName, Email, Department, PasswordHash, CreatedAt,
      PasswordResetRequired, AuthenticationProvider, EntraTenantId, EntraObjectId, IsActive
    ) VALUES (
      @userId, @username, 'admin', @fullName, @email, @departmentName, NULL, SYSUTCDATETIME(),
      0, 'entra', @tenantId, @objectId, 1
    );
    SET @changed = 1;
  END
  ELSE IF EXISTS (
    SELECT 1 FROM [talentmatch].[Users]
    WHERE Id = @userId
      AND (Username <> @username OR Role <> 'admin' OR FullName <> @fullName
        OR Email <> @email OR Department <> @departmentName OR IsActive <> 1)
  )
  BEGIN
    UPDATE [talentmatch].[Users]
    SET Username = @username, Role = 'admin', FullName = @fullName, Email = @email,
      Department = @departmentName, PasswordHash = NULL, PasswordResetRequired = 0,
      IsActive = 1
    WHERE Id = @userId;
    SET @changed = 1;
  END;

  SELECT @organizationId = Id
  FROM [talentmatch].[Organizations] WITH (UPDLOCK, HOLDLOCK)
  WHERE Name = @organizationName AND Status = 'active';

  IF @organizationId IS NULL
  BEGIN
    SET @organizationId = @newOrganizationId;
    INSERT INTO [talentmatch].[Organizations] (Id, Name, Status, CreatedAt, UpdatedAt, UpdatedBy)
    VALUES (@organizationId, @organizationName, 'active', SYSUTCDATETIME(), SYSUTCDATETIME(), @objectId);
    SET @changed = 1;
  END;

  SELECT @departmentId = Id
  FROM [talentmatch].[Departments] WITH (UPDLOCK, HOLDLOCK)
  WHERE OrganizationId = @organizationId AND Name = @departmentName AND Status = 'active';

  IF @departmentId IS NULL
  BEGIN
    SET @departmentId = @newDepartmentId;
    INSERT INTO [talentmatch].[Departments] (Id, OrganizationId, Name, Status, CreatedAt, UpdatedAt, UpdatedBy)
    VALUES (@departmentId, @organizationId, @departmentName, 'active', SYSUTCDATETIME(), SYSUTCDATETIME(), @objectId);
    SET @changed = 1;
  END;

  SELECT TOP (1) @departmentMembershipId = Id
  FROM [talentmatch].[DepartmentMemberships] WITH (UPDLOCK, HOLDLOCK)
  WHERE UserId = @userId AND OrganizationId = @organizationId AND DepartmentId = @departmentId
  ORDER BY CASE WHEN Status = 'active' THEN 0 ELSE 1 END, EffectiveAt DESC;

  IF @departmentMembershipId IS NULL
  BEGIN
    SET @departmentMembershipId = @newDepartmentMembershipId;
    INSERT INTO [talentmatch].[DepartmentMemberships] (Id, UserId, OrganizationId, DepartmentId, Status, EffectiveAt, RevokedAt, UpdatedBy)
    VALUES (@departmentMembershipId, @userId, @organizationId, @departmentId, 'active', SYSUTCDATETIME(), NULL, @objectId);
    SET @changed = 1;
  END
  ELSE IF EXISTS (
    SELECT 1 FROM [talentmatch].[DepartmentMemberships]
    WHERE Id = @departmentMembershipId AND (Status <> 'active' OR OrganizationId <> @organizationId)
  )
  BEGIN
    UPDATE [talentmatch].[DepartmentMemberships]
    SET Status = 'active', EffectiveAt = SYSUTCDATETIME(),
      RevokedAt = NULL, UpdatedBy = @objectId
    WHERE Id = @departmentMembershipId;
    SET @changed = 1;
  END;

  SELECT TOP (1) @organizationMembershipId = Id
  FROM [talentmatch].[OrganizationMemberships] WITH (UPDLOCK, HOLDLOCK)
  WHERE UserId = @userId AND OrganizationId = @organizationId
  ORDER BY CASE WHEN Status = 'active' THEN 0 ELSE 1 END, EffectiveAt DESC;

  IF @organizationMembershipId IS NULL
  BEGIN
    SET @organizationMembershipId = @newOrganizationMembershipId;
    INSERT INTO [talentmatch].[OrganizationMemberships] (
      Id, UserId, OrganizationId, DefaultDepartmentMembershipId, Status, EffectiveAt, RevokedAt, UpdatedBy
    ) VALUES (
      @organizationMembershipId, @userId, @organizationId, @departmentMembershipId,
      'active', SYSUTCDATETIME(), NULL, @objectId
    );
    SET @changed = 1;
  END
  ELSE IF EXISTS (
    SELECT 1 FROM [talentmatch].[OrganizationMemberships]
    WHERE Id = @organizationMembershipId
      AND (Status <> 'active'
        -- A membership predating the default column holds NULL, which "<>" alone cannot detect.
        OR DefaultDepartmentMembershipId IS NULL
        OR DefaultDepartmentMembershipId <> @departmentMembershipId)
  )
  BEGIN
    UPDATE [talentmatch].[OrganizationMemberships]
    SET DefaultDepartmentMembershipId = @departmentMembershipId,
      Status = 'active', EffectiveAt = SYSUTCDATETIME(), RevokedAt = NULL, UpdatedBy = @objectId
    WHERE Id = @organizationMembershipId;
    SET @changed = 1;
  END;

  IF EXISTS (
    SELECT 1 FROM [talentmatch].[RoleAssignments] WITH (UPDLOCK, HOLDLOCK)
    WHERE TenantId = @tenantId AND Source = 'bootstrap' AND Status = 'active'
      AND UserObjectId <> @objectId
  )
    THROW 51003, 'Another active bootstrap administrator already exists for this tenant.', 1;

  SELECT TOP (1) @roleAssignmentId = Id
  FROM [talentmatch].[RoleAssignments] WITH (UPDLOCK, HOLDLOCK)
  WHERE TenantId = @tenantId
    AND UserObjectId = @objectId
    AND Source = 'bootstrap'
    AND Role = 'admin'
    AND OrganizationId IS NULL
    AND DepartmentId IS NULL
  ORDER BY CASE WHEN Status = 'active' THEN 0 ELSE 1 END, EffectiveAt DESC;

  IF @roleAssignmentId IS NULL
  BEGIN
    SET @roleAssignmentId = @newRoleAssignmentId;
    INSERT INTO [talentmatch].[RoleAssignments] (
      Id, UserId, TenantId, UserObjectId, Role, OrganizationId, DepartmentId,
      RoleGroupMappingId, Source, Status, EffectiveAt, RevokedAt, CreatedAt, UpdatedAt, UpdatedBy
    ) VALUES (
      @roleAssignmentId, @userId, @tenantId, @objectId, 'admin', NULL, NULL,
      NULL, 'bootstrap', 'active', SYSUTCDATETIME(), NULL, SYSUTCDATETIME(), SYSUTCDATETIME(), @objectId
    );
    SET @changed = 1;
  END
  ELSE IF EXISTS (
    SELECT 1 FROM [talentmatch].[RoleAssignments]
    WHERE Id = @roleAssignmentId AND (UserId <> @userId OR Status <> 'active')
  )
  BEGIN
    UPDATE [talentmatch].[RoleAssignments]
    SET UserId = @userId, Status = 'active', EffectiveAt = SYSUTCDATETIME(), RevokedAt = NULL,
      UpdatedAt = SYSUTCDATETIME(), UpdatedBy = @objectId
    WHERE Id = @roleAssignmentId;
    SET @changed = 1;
  END;

  UPDATE [talentmatch].[RoleAssignments]
  SET Status = 'revoked', RevokedAt = SYSUTCDATETIME(), UpdatedAt = SYSUTCDATETIME(), UpdatedBy = @objectId
  WHERE TenantId = @tenantId AND UserObjectId = @objectId
    AND Source = 'bootstrap' AND Status = 'active' AND Id <> @roleAssignmentId
    AND Role='admin' AND OrganizationId IS NULL AND DepartmentId IS NULL;
  IF @@ROWCOUNT > 0 SET @changed = 1;

  IF NOT EXISTS (
    SELECT 1
    FROM [talentmatch].[OrganizationMemberships] organizationMembership
    INNER JOIN [talentmatch].[DepartmentMemberships] departmentMembership
      ON departmentMembership.Id = organizationMembership.DefaultDepartmentMembershipId
      AND departmentMembership.UserId = organizationMembership.UserId
      AND departmentMembership.OrganizationId = organizationMembership.OrganizationId
    WHERE organizationMembership.Id = @organizationMembershipId
      AND organizationMembership.Status = 'active'
      AND departmentMembership.Id = @departmentMembershipId
      AND departmentMembership.Status = 'active'
  )
    THROW 51004, 'The bootstrap organization default is invalid.', 1;

  IF (SELECT COUNT(*) FROM [talentmatch].[RoleAssignments]
      WHERE TenantId = @tenantId AND UserObjectId = @objectId
        AND Source = 'bootstrap' AND Role = 'admin' AND Status = 'active'
        AND OrganizationId IS NULL AND DepartmentId IS NULL AND UserId = @userId) <> 1
    THROW 51005, 'The bootstrap administrator assignment did not converge.', 1;

  IF @changed = 1
  BEGIN
    UPDATE [talentmatch].[Users]
    SET AuthorizationVersion = AuthorizationVersion + 1
    WHERE Id = @userId;
  END;

  DECLARE @detailsJson nvarchar(max) = (
    SELECT @tenantId AS tenantId, @objectId AS objectId, @organizationId AS organizationId,
      @departmentId AS departmentId, @departmentMembershipId AS defaultDepartmentMembershipId,
      @roleAssignmentId AS roleAssignmentId
    FOR JSON PATH, WITHOUT_ARRAY_WRAPPER
  );

  INSERT INTO [talentmatch].[ProcessingEvents] (
    Id, Actor, Action, EntityType, EntityId, DetailsJson, Timestamp, CorrelationId
  ) VALUES (
    @newAuditEventId, @objectId,
    CASE WHEN @changed = 1 THEN 'auth.seed.applied' ELSE 'auth.seed.checked' END,
    'AuthorizationSeed', @userId, @detailsJson, SYSUTCDATETIME(), @correlationId
  );

  COMMIT TRANSACTION;

  SELECT @changed AS changed, @userId AS userId, @organizationId AS organizationId,
    @departmentId AS departmentId, @departmentMembershipId AS defaultDepartmentMembershipId,
    @roleAssignmentId AS roleAssignmentId,
    (SELECT AuthorizationVersion FROM [talentmatch].[Users] WHERE Id = @userId) AS authorizationVersion;
END TRY
BEGIN CATCH
  IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION;
  THROW;
END CATCH;
`

async function execute() {
  const mode = process.argv[2]
  const groupObjectId = process.env.ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID?.trim()
  const configuration = validateBootstrapConfiguration({
    tenantId: process.env.AZURE_TENANT_ID,
    objectId: groupObjectId ? process.env.ENTRA_VERIFICATION_MEMBER_OBJECT_ID : process.env.ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID,
    username: process.env.ENTRA_BOOTSTRAP_ADMIN_USERNAME,
    fullName: process.env.ENTRA_BOOTSTRAP_ADMIN_FULL_NAME,
    email: process.env.ENTRA_BOOTSTRAP_ADMIN_EMAIL,
    organizationName: process.env.ENTRA_BOOTSTRAP_ORGANIZATION_NAME,
    departmentName: process.env.ENTRA_BOOTSTRAP_DEPARTMENT_NAME,
    groupObjectId,
    transitionId: process.env.ENTRA_ADMIN_TRANSITION_ID,
    fencingToken: process.env.ENTRA_ADMIN_FENCING_TOKEN,
    leaseOwner: process.env.ENTRA_ADMIN_LEASE_OWNER,
    environmentKey: process.env.ENTRA_ADMIN_ENVIRONMENT_KEY,
    sqlTargetKey: process.env.ENTRA_ADMIN_SQL_TARGET_KEY,
  }, mode)
  const server = process.env.SQL_SERVER_FQDN?.trim()
  const database = process.env.SQL_DATABASE_NAME?.trim()
  const tokenFile = process.env.SQL_TOKEN_FILE?.trim()

  if (!server || !database || (!tokenFile && !(groupObjectId && mode === 'check'))) {
    throw new Error('SQL_SERVER_FQDN, SQL_DATABASE_NAME, and SQL_TOKEN_FILE are required (group check may obtain its explicit interactive CLI token).')
  }

  let accessToken
  if (tokenFile) {
    try { accessToken = readFileSync(tokenFile, 'utf8').trim() }
    finally { unlinkSync(tokenFile) }
  }
  const account = azureCliJson(['account','show','--output','json'])
  if (account.tenantId !== configuration.tenantId || account.id !== process.env.AZURE_SUBSCRIPTION_ID
    || account.user?.type?.toLowerCase() !== 'user')
    throw new Error('SQL seed requires the explicit matching interactive CLI tenant/subscription identity.')
  if (!tokenFile) accessToken = azureCliJson(['account','get-access-token','--subscription',
      process.env.AZURE_SUBSCRIPTION_ID,'--resource','https://database.windows.net/','--output','json']).accessToken
  if (!accessToken) throw new Error('The explicit Azure SQL access token was empty.')
  let tokenClaims
  try { tokenClaims = JSON.parse(Buffer.from(accessToken.split('.')[1], 'base64url').toString('utf8')) }
  catch { throw new Error('SQL seed token identity is unreadable.') }
  if (tokenClaims.tid !== configuration.tenantId || tokenClaims.oid !== configuration.objectId
    || tokenClaims.aud !== 'https://database.windows.net/' || !Number.isFinite(tokenClaims.exp)
    || tokenClaims.exp * 1000 <= Date.now())
    throw new Error('SQL seed token tenant/identity/audience/expiry does not match the selected human.')
  const verifyMember = async id => {
    const principal = await validateAdministrationPrincipal({
      graph: (url, init) => azureCliJson(['rest','--method',init.method,'--url',url,'--output','json']),
      groupObjectId: configuration.groupObjectId,
    })
    if (!principal.users.some(user => user.id === id)) throw new Error('Selected verifier is not an eligible direct member.')
    const me = azureCliJson(['rest','--method','GET','--url','https://graph.microsoft.com/v1.0/me?$select=id','--output','json'])
    if (me.id !== id) throw new Error('CLI verifier identity mismatch.')
    return principal
  }
  if (groupObjectId) await verifyMember(configuration.objectId)

  const mssqlModule = await import('mssql')
  const sql = mssqlModule.default ?? mssqlModule
  const pool = await new sql.ConnectionPool({
    server,
    database,
    connectionTimeout: 90_000,
    requestTimeout: 180_000,
    options: { encrypt: true, trustServerCertificate: false },
    authentication: {
      type: 'azure-active-directory-access-token',
      options: { token: accessToken },
    },
  }).connect()

  try {
    const result = await runBootstrapSeed({ pool, sql, mode, configuration, verifyMember })
    console.log(JSON.stringify(result))
  } finally {
    await pool.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  execute().catch(error => {
    console.error(`[entra-admin-seed] ${error.message}`)
    process.exitCode = 1
  })
}