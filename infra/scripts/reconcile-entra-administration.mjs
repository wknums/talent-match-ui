/**
 * Administration reconciliation primitives. No ambient credentials or automatic
 * mutation on import. Live permission grants and transition effects remain separately gated.
 */
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { spawn } from 'node:child_process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFile } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createSqlJournalStore } from './sql-administration-journal.mjs'
import { withAdministrationDeadline, queryAdministrationSql, closeAdministrationPool, stopAdministrationCommand } from './administration-async.mjs'
import { describeDeploymentFailure, inspectDeploymentCommandOutput, printDeploymentOutcome, deploymentStepLabel } from './deployment-diagnostics.mjs'
import { prepareAdministrationFoundation, provisionAdministrationFoundation, readAdministrationFoundationOutputs } from './administration-foundation.mjs'

export const runtimeReadPermissions = Object.freeze(['GroupMember.Read.All', 'User.Read.All', 'Application.Read.All'])
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const userSelection = 'id,accountEnabled,userType,userPrincipalName,displayName,mail'

function failure(code, message) { throw Object.assign(new Error(message), { code, operatorMessage: message }) }

async function completePages(graph, path) {
  const root = 'https://graph.microsoft.com/v1.0/'
  const expected = new URL(path, root).pathname
  const seen = new Set()
  const rows = []
  let next = path
  while (next) {
    const uri = new URL(next, root)
    if (uri.origin !== 'https://graph.microsoft.com' || uri.pathname !== expected
      || uri.username || uri.password || uri.hash || seen.has(uri.href) || seen.size >= 1000)
      failure('directory_evidence_unavailable', 'Untrusted or incomplete directory pagination.')
    seen.add(uri.href)
    const body = await graph(uri.href, { method: 'GET' })
    if (!Array.isArray(body?.value)) failure('directory_evidence_unavailable', 'Directory collection is incomplete.')
    rows.push(...body.value)
    if (body['@odata.nextLink'] !== undefined && (typeof body['@odata.nextLink'] !== 'string' || !body['@odata.nextLink']))
      failure('directory_evidence_unavailable', 'Directory continuation is invalid.')
    next = body['@odata.nextLink']
  }
  return rows
}

export async function assertSqlTargetConnection(pool, { serverName, databaseName }) {
const row = (await sqlQuery(pool, `SELECT DB_NAME() AS DatabaseName,
  CAST(SERVERPROPERTY(N'ServerName') AS nvarchar(256)) AS LogicalServerName`)).recordset[0]
if (!row || typeof row.DatabaseName !== 'string' || typeof row.LogicalServerName !== 'string'
  || row.DatabaseName.toLowerCase() !== databaseName.toLowerCase()
  || row.LogicalServerName.toLowerCase().replace(/\.database\.windows\.net$/, '') !== serverName.toLowerCase())
  failure('sql_target_mismatch', 'The connected metadata database/server is not the selected ARM SQL target; no mutation is permitted.')
}

function receiptProjection(row) {
  return { receiptId: rowValue(row, 'Id'), transitionId: rowValue(row, 'TransitionId'),
    candidateVersion: Number(rowValue(row, 'CandidateVersion')), memberObjectId: rowValue(row, 'MemberObjectId'),
    stack: rowValue(row, 'Stack'), runtimeVersion: rowValue(row, 'RuntimeVersion'),
    capabilityInventoryVersion: rowValue(row, 'CapabilityInventoryVersion'),
    verifiedAt: new Date(rowValue(row, 'VerifiedAt')).toISOString(),
    expiresAt: new Date(rowValue(row, 'ExpiresAt')).toISOString(),
    correlationId: rowValue(row, 'CorrelationId'), productionAuthorityGranted: false }
}

export async function readVerificationBundle({ pool, journal, actor, includeSql = true, includeApplications = true, now = Date.now }) {
  await journal.assertLease()
  const transition = journal.snapshot().transition, candidate = parseCandidate(transition.candidateConfiguration)
  const principal = candidate.groupObjectId ?? candidate.legacyIndividualObjectId
  const stacks = [...(includeApplications ? Object.keys(candidate.verificationRuntimes) : []), ...(includeSql ? ['sql'] : [])]
  const rows = []
  for (const stack of stacks) {
    const row = (await sqlQuery(pool, `SELECT TOP (1) * FROM talentmatch.VerificationReceipts
      WHERE TransitionId=@transition AND CandidateVersion=@version AND MemberObjectId=@actor AND Stack=@stack
      ORDER BY VerifiedAt DESC`, { transition: transition.id, version: candidate.authorityVersion, actor, stack })).recordset[0]
    const times = ['CollectionStartedAt', 'CollectedAt', 'VerifiedAt', 'ExpiresAt', 'EvidenceExpiresAt']
      .map(key => new Date(rowValue(row, key)).getTime())
    if (!row || rowValue(row, 'Mode') !== candidate.mode || rowValue(row, 'PrincipalObjectId') !== principal
      || rowValue(row, 'TenantId') !== candidate.tenantId || rowValue(row, 'MemberObjectId') !== actor
      || Number(rowValue(row, 'CandidateVersion')) !== candidate.authorityVersion || rowValue(row, 'TransitionId') !== transition.id
      || rowValue(row, 'Stack') !== stack || rowValue(row, 'SqlTargetKey') !== candidate.sqlTargetKey
      || rowValue(row, 'SqlAdministratorObjectId') !== principal
      || stack !== 'sql' && rowValue(row, 'RuntimeVersion') !== candidate.verificationRuntimes[stack]
      || stack === 'sql' && rowValue(row, 'RuntimeVersion') !== 'human-cli-fresh-sql-v1'
      || rowValue(row, 'CapabilityInventoryVersion') !== candidate.capabilityInventoryVersion
      || !['Complete', 'CompositionValidated', 'AccountEnabled', 'IsActive', 'CapabilityInventoryPassed']
        .every(key => [true, 1].includes(rowValue(row, key)))
      || rowValue(row, 'UserType') !== 'Member'
      || !(stack === 'sql' ? [true, 1] : [false, 0]).includes(rowValue(row, 'SqlBootstrapPassed'))
      || !times.every(Number.isFinite) || times[0] > times[1] || times[1] > times[2] || times[2] > now()
      || times[3] <= now() || times[3] > times[4] || times[4] > times[0] + 300_000)
      failure('verification_incomplete', 'Fresh actor/mode/target/runtime-bound receipts from each own registered application session are required.')
    const audit = (await sqlQuery(pool, `SELECT Id FROM talentmatch.ProcessingEvents
      WHERE Id=@id AND EntityId=@transition AND CorrelationId=@correlation`, { id: rowValue(row, 'AuditEventId'),
      transition: transition.id, correlation: rowValue(row, 'CorrelationId') })).recordset[0]
    if (!audit) failure('verification_incomplete', 'A receipt has no matching server-produced correlated audit.')
    rows.push(row)
  }
  const identity = (await sqlQuery(pool, `SELECT IsActive FROM talentmatch.Users
    WHERE AuthenticationProvider='entra' AND EntraTenantId=@tenant AND EntraObjectId=@actor`,
  { tenant: candidate.tenantId, actor })).recordset[0]
  if (!identity || ![true, 1].includes(identity.IsActive))
    failure('identity_disabled', 'The selected proof actor is not a locally enabled identity.')
  return rows
}

export async function readCommittedApplicationReadbacks({ pool, journal, actor, now = Date.now }) {
  const transition = journal.snapshot().transition, candidate = parseCandidate(transition.candidateConfiguration)
  const committed = (await sqlQuery(pool, `SELECT * FROM talentmatch.SystemAdministrationConfigurations
    WHERE EnvironmentKey=@environment AND TenantId=@tenant AND SqlTargetKey=@target`,
  { environment: candidate.environmentKey, tenant: candidate.tenantId, target: candidate.sqlTargetKey })).recordset[0]
  if (rowValue(committed, 'CommittedTransitionId') !== transition.id
    || Number(rowValue(committed, 'AuthorityVersion')) !== candidate.authorityVersion
    || rowValue(committed, 'Mode') !== candidate.mode
    || (rowValue(committed, 'GroupObjectId') ?? rowValue(committed, 'LegacyIndividualObjectId'))
      !== (candidate.groupObjectId ?? candidate.legacyIndividualObjectId))
    failure('verification_incomplete', 'Only the actual committed generation may produce production read-back proof.')
  const events = (await sqlQuery(pool, `SELECT TOP (100) * FROM talentmatch.ProcessingEvents
    WHERE Actor=@actor AND Action='auth.login.succeeded' ORDER BY Timestamp DESC`, { actor })).recordset
  const verified = []
  for (const [stack, runtime] of Object.entries(candidate.verificationRuntimes)) {
    const event = events.find(row => {
      let details
      try { details = JSON.parse(rowValue(row, 'DetailsJson')) }
      catch (error) { if (error instanceof SyntaxError) return false; throw error }
      if (!details || typeof details !== 'object' || Array.isArray(details)) return false
      const observed = new Date(rowValue(row, 'Timestamp')).getTime(), expires = Date.parse(details.proofValidUntil)
      return rowValue(row, 'Actor') === actor && details.tenantId === candidate.tenantId
        && details.committedTransitionId === transition.id && details.authorityVersion === candidate.authorityVersion
        && details.administrationMode === candidate.mode && details.globalRole === 'admin'
        && details.principalObjectId === (candidate.groupObjectId ?? candidate.legacyIndividualObjectId)
        && details.environmentKey === candidate.environmentKey && details.sqlTargetKey === candidate.sqlTargetKey
        && details.stack === stack && details.runtimeVersion === runtime
        && details.capabilityInventoryVersion === candidate.capabilityInventoryVersion
        && Number.isFinite(observed) && observed <= now() + 30_000 && expires > now() && expires <= observed + 300_000
    })
    if (!event) failure('verification_incomplete', 'Each own registered member session must refresh protected /api/auth/me after CAS; its server-produced generation-bound audit is required.')
    const details = JSON.parse(rowValue(event, 'DetailsJson'))
    verified.push({ stack, auditEventId: rowValue(event, 'Id'), correlationId: rowValue(event, 'CorrelationId'),
      verifiedAt: new Date(rowValue(event, 'Timestamp')).toISOString(), expiresAt: details.proofValidUntil,
      runtimeVersion: runtime, capabilityInventoryVersion: candidate.capabilityInventoryVersion })
  }
  return verified
}

function objectId(id) {
  if (typeof id !== 'string' || !uuid.test(id.trim())) failure('configuration_invalid', 'An immutable object ID is required.')
  return id.trim().toLowerCase()
}

export function selectAdministrationPrincipal({ groupObjectId = '', individualObjectId = '' }) {
  if (groupObjectId.trim()) return { mode: 'group', objectId: objectId(groupObjectId) }
  return { mode: 'individual', objectId: objectId(individualObjectId) }
}

export async function readWorkforceUser(graph, id) {
  const expected = objectId(id)
  const user = await graph(`https://graph.microsoft.com/v1.0/users/${expected}?$select=${userSelection}`, { method: 'GET' })
  if (user?.id?.toLowerCase() !== expected || (user['@odata.type'] && user['@odata.type'] !== '#microsoft.graph.user')
    || typeof user.accountEnabled !== 'boolean' || user.userType !== 'Member'
    || !user.userPrincipalName || !user.displayName)
    failure('principal_ineligible', 'Expected a readable workforce user; verify explicit Graph property selection and operator read permissions.')
  return user
}

export async function readDirectAdminAssignmentCount({ graph, resourceId, principalId, appRoleId }) {
  const resource = objectId(resourceId), principal = objectId(principalId), roleId = objectId(appRoleId)
  const metadata = await graph(`https://graph.microsoft.com/v1.0/servicePrincipals/${resource}?$select=id,appRoles`, { method: 'GET' })
  if (metadata?.id !== resource || !metadata.appRoles?.some(r =>
    r.id === roleId && r.value === 'admin' && r.isEnabled === true && r.allowedMemberTypes?.includes('User')))
    failure('application_binding_invalid', 'The selected resource does not expose the configured enabled Admin role.')
  const assignments = await completePages(graph, `servicePrincipals/${resource}/appRoleAssignedTo`)
  return assignments.filter(a => a.principalId === principal && a.principalType === 'User'
    && a.resourceId === resource && a.appRoleId === roleId).length
}

/** Uncast, fully paged direct evidence plus transitive veto; no token/overage shortcuts. */
export async function validateAdministrationPrincipal({ graph, groupObjectId, individualObjectId, now = Date.now }) {
  const principal = selectAdministrationPrincipal({ groupObjectId, individualObjectId })
  const collectedAt = now()
  if (principal.mode === 'individual') {
    const user = await readWorkforceUser(graph, principal.objectId)
    if (!user.accountEnabled) failure('principal_ineligible', 'The selected workforce individual is disabled.')
    return { ...principal, displayName: user.displayName, users: [user], collectedAt, expiresAt: collectedAt + 300_000 }
  }
  const root = `https://graph.microsoft.com/v1.0/groups/${principal.objectId}`
  const group = await graph(`${root}?$select=id,displayName,securityEnabled,mailEnabled,groupTypes,visibility`, { method: 'GET' })
  if (group?.id?.toLowerCase() !== principal.objectId || group.securityEnabled !== true || group.mailEnabled !== false
    || !Array.isArray(group.groupTypes) || group.groupTypes.length || !group.displayName
    || group.visibility === 'HiddenMembership')
    failure('principal_ineligible', 'Select a readable assigned security group; hidden, dynamic and Microsoft 365 groups are unsupported.')
  const direct = await completePages(graph, `${root}/members?$select=id`)
  const transitive = await completePages(graph, `${root}/transitiveMembers?$select=id`)
  const members = new Set()
  for (const row of direct) {
    if (row['@odata.type'] !== '#microsoft.graph.user') failure('principal_ineligible', 'The administration group contains a prohibited or unreadable member type.')
    const id = objectId(row.id)
    if (members.has(id)) failure('directory_evidence_unavailable', 'Duplicate membership evidence.')
    members.add(id)
  }
  const veto = new Set()
  for (const row of transitive) {
    if (row['@odata.type'] !== '#microsoft.graph.user' || !members.has(objectId(row.id)) || veto.has(objectId(row.id)))
      failure('principal_ineligible', 'Transitive veto found a non-user, nested or inconsistent group relationship.')
    veto.add(objectId(row.id))
  }
  if (veto.size !== members.size) failure('directory_evidence_unavailable', 'Direct and transitive evidence is incomplete or racing; retry.')
  const users = []
  for (const id of members) {
    const user = await readWorkforceUser(graph, id)
    if (user.accountEnabled) users.push(user)
  }
  if (!users.length) failure('principal_ineligible', 'The selected group has no eligible enabled direct workforce member.')
  if (now() >= collectedAt + 300_000) failure('directory_evidence_expired', 'Group collection expired; collect fresh evidence.')
  return { ...principal, displayName: group.displayName, users, directMemberObjectIds: [...members],
    collectedAt, expiresAt: collectedAt + 300_000 }
}

const hash = state => createHash('sha256').update(JSON.stringify(state, (_key, value) =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value) ?? 'null').digest('hex')

/** Snapshot exact immutable bindings. Display names never establish ownership. */
function checkedGrantRows(rows) {
  if (!Array.isArray(rows) || rows.some(row => !row.id || !row.principalObjectId || !row.resource || !row.permission
    || !['sql', 'directory', 'application'].includes(row.plane)
    || row.plane === 'sql' && !row.principalSid
    || row.managementSource && !['deployment', 'application', 'independent'].includes(row.managementSource))
    || new Set(rows.map(row => `${row.plane}/${row.id}`)).size !== rows.length)
    failure('grant_inventory_incomplete', 'Inventory requires exact IDs/SIDs, resources, permissions and explicit ownership evidence.')
  return rows
}

export async function inventoryAdministrationGrants({ journal, readInventory }) {
  await journal.assertLease()
  const rows = checkedGrantRows(await readInventory())
  const immutable = rows.map(row => ({ ...row, managementSource: row.managementSource ?? 'unknown',
    beforeHash: hash(row), inventoriedTransitionId: journal.snapshot().transition.id }))
  await journal.update(transition => {
    if ((transition.inventoryCaptured || transition.beforeImages.length) && hash(transition.beforeImages) !== hash(immutable))
      failure('grant_inventory_changed', 'Before-images are immutable; reconcile drift instead of replacing history.')
    transition.beforeImages = immutable
    transition.inventoryCaptured = true
    // A prior explicit review survives handoff only for the identical immutable
    // observed grant. Changed IDs/SIDs/scopes/source hashes need a new review.
    for (const item of immutable.filter(row => row.managementSource === 'unknown')) {
      if (transition.provenance.some(row => row.inventoryId === item.id && row.plane === item.plane)) continue
      const history = journal.snapshot().history.find(old => old.provenance?.some(review =>
        review.inventoryId === item.id && review.plane === item.plane && review.reviewedBeforeHash === item.beforeHash))
      const reviewed = history?.provenance.find(review => review.inventoryId === item.id
        && review.plane === item.plane && review.reviewedBeforeHash === item.beforeHash)
      if (reviewed) transition.provenance.push({ ...reviewed, id: randomUUID(), adoptingTransitionId: transition.id,
        inheritedFromTransitionId: history.id, inheritedReviewId: reviewed.id })
    }
  })
  return immutable
}

/** New observations append to, never replace, the original before-image. This
 * lets the reviewed tool classify newly discovered independent dependencies
 * without manual DB edits or silently dropping a now-needed principal. */
export async function observeAdministrationGrantDrift({ journal, readInventory }) {
  await journal.assertLease()
  const rows = checkedGrantRows(await readInventory())
  await journal.update(transition => {
    transition.grantObservations ??= []
    for (const row of rows) {
      const actualHash = hash(row)
      const retired = [...journal.snapshot().history, transition].flatMap(old => old.operations ?? []).filter(operation =>
        operation.operation.startsWith('retire.') && operation.result === 'verified'
        && (Array.isArray(operation.before) ? operation.before : [operation.before]).some(before =>
          before?.id === row.id && before.plane === row.plane && (before.principalSid ?? null) === (row.principalSid ?? null))
        && !(Array.isArray(operation.after ?? operation.actual) ? operation.after ?? operation.actual : [operation.after ?? operation.actual])
          .some(after => after?.id === row.id && after.plane === row.plane)).at(-1)
      const boundary = retired?.id
      const beforeHash = boundary ? hash({ row, reintroducedAfterOperationId: boundary }) : actualHash
      const previous = [...transition.beforeImages, ...transition.grantObservations]
        .filter(item => item.id === row.id && item.plane === row.plane).at(-1)
      if (previous?.beforeHash === beforeHash && previous.present !== false) continue
      transition.grantObservations.push({ ...row, managementSource: boundary ? 'unknown' : row.managementSource ?? 'unknown', beforeHash,
        ...(boundary ? { reintroducedAfterOperationId: boundary } : {}),
        inventoriedTransitionId: transition.id, present: true, observationId: randomUUID(), observedAt: new Date().toISOString() })
    }
    const latest = [...new Map([...transition.beforeImages, ...transition.grantObservations]
      .map(row => [`${row.plane}/${row.id}`, row])).values()]
    for (const previous of latest.filter(row => row.present !== false
      && !rows.some(actual => actual.id === row.id && actual.plane === row.plane))) {
      transition.grantObservations.push({ ...previous, present: false,
        beforeHash: hash({ ...previous, present: false }), observationId: randomUUID(), observedAt: new Date().toISOString() })
    }
  })
  return rows
}

/** Explicit reviewed tool action; only protected journal provenance changes, never manual DB edits. */
export async function classifyAdministrationGrant({ journal, inventoryId, plane, managementSource, reviewedBeforeHash,
  reviewReference, reviewerObjectId, approval }) {
  if (!['deployment', 'application', 'independent'].includes(managementSource)
    || approval !== 'REVIEWED_EXACT_GRANT' || !reviewReference?.trim() || !uuid.test(reviewerObjectId ?? ''))
    failure('grant_classification_required', 'Review the exact immutable grant and provide an explicit classification/reference as self.')
  await journal.update(transition => {
    const item = [...transition.beforeImages, ...(transition.grantObservations ?? [])]
      .filter(row => row.id === inventoryId && row.plane === plane).at(-1)
    if (!item || item.present === false || item.beforeHash !== reviewedBeforeHash || item.managementSource !== 'unknown')
      failure('grant_classification_conflict', 'Grant ID, original before-image or ownership changed.')
    if (transition.provenance.some(row => row.inventoryId === inventoryId && row.plane === plane && row.reviewedBeforeHash === reviewedBeforeHash))
      failure('grant_classification_conflict', 'Classification is append-only; do not overwrite a prior review.')
    transition.provenance.push({ id: randomUUID(), inventoryId, plane, principalObjectId: item.principalObjectId,
      principalSid: item.principalSid ?? null, resource: item.resource, permission: item.permission,
      managementSource, adoptingTransitionId: transition.id, reviewedBeforeHash, reviewReference,
      reviewedBy: reviewerObjectId, reviewedAt: new Date().toISOString() })
  })
}

export function grantRetirementDisposition(snapshot, inventoryId, plane, requiredBindings = []) {
  const inventory = [...snapshot.transition.beforeImages, ...(snapshot.transition.grantObservations ?? [])]
  const item = inventory.filter(row => row.id === inventoryId && row.plane === plane).at(-1)
  if (!item) failure('grant_inventory_incomplete', 'No immutable before-image exists for this grant.')
  if (item.present === false) return 'already-absent'
  const candidate = parseCandidate(snapshot.transition.candidateConfiguration)
  const candidatePrincipal = candidate.mode === 'group' ? candidate.groupObjectId : candidate.legacyIndividualObjectId
  // Never let an omitted cleanup allowlist remove the selected candidate's prerequisites.
  if (candidatePrincipal && item.principalObjectId === candidatePrincipal) return 'preserve-required'
  if (requiredBindings.some(required => required.principalObjectId === item.principalObjectId
    && (required.principalSid ?? null) === (item.principalSid ?? null)
    && required.resource === item.resource && required.permission === item.permission)) return 'preserve-required'
  if (plane === 'directory' && item.principalType === 'ServicePrincipal') return 'preserve-independent'
  if (plane === 'sql' && item.permission.startsWith('DENY:')) return 'preserve-independent'
  const review = snapshot.transition.provenance.find(row => row.inventoryId === inventoryId && row.plane === plane
    && row.reviewedBeforeHash === item.beforeHash)
  const source = item.managementSource === 'unknown' ? review?.managementSource : item.managementSource
  if (!source) return 'blocked-ownership-review'
  if (plane === 'sql' && item.permission === 'external_principal'
    && [...new Map(inventory.map(row => [`${row.plane}/${row.id}`, row])).values()].some(sibling => {
      if (sibling.present === false) return false
      if (sibling.plane !== 'sql' || sibling.principalSid !== item.principalSid || sibling.id === item.id) return false
      const classification = snapshot.transition.provenance.find(row => row.inventoryId === sibling.id
        && row.plane === 'sql' && row.reviewedBeforeHash === sibling.beforeHash)
      const source = sibling.managementSource === 'unknown' ? classification?.managementSource : sibling.managementSource
      return source === 'independent' || source === 'application' || sibling.permission.startsWith('DENY:')
    })) return 'preserve-independent'
  const prior = snapshot.transition.priorConfiguration && parseCandidate(snapshot.transition.priorConfiguration)
  const replaced = prior?.groupObjectId ?? prior?.legacyIndividualObjectId
  return source === 'deployment' || plane === 'application' && ['application', 'independent'].includes(source)
    || plane === 'directory' && item.principalObjectId === replaced && source === 'independent'
    ? 'eligible-for-reviewed-retirement' : 'preserve-independent'
}

/** Read-only catalog/Graph inventory. SID decoding uses the binary immutable Entra GUID, not a login label. */
export async function readAdministrationGrantInventory({ pool, graph, sqlTargetKey, apiServicePrincipalObjectId, adminAppRoleId }) {
  const catalog = pool ? (await sqlQuery(pool, `SELECT
    OBJECT_ID(N'talentmatch.ManagedGrantProvenance','U') AS ProvenanceTable,
    OBJECT_ID(N'talentmatch.RoleAssignments','U') AS AssignmentsTable,
    COL_LENGTH(N'talentmatch.RoleAssignments',N'ManagementSource') AS ManagementSourceColumn,
    COL_LENGTH(N'talentmatch.RoleAssignments',N'ManagedTransitionId') AS ManagedTransitionColumn,
    COL_LENGTH(N'talentmatch.RoleGroupMappings',N'Purpose') AS MappingPurposeColumn;`)).recordset[0] : null
  if (pool && !catalog) failure('grant_inventory_incomplete', 'SQL catalog projection was unreadable; no empty-inventory assumption.')
  // Catalog strings and database literals can have different Azure SQL collations.
  const bindings = pool ? (await sqlQuery(pool, `SELECT p.principal_id AS PrincipalId,p.sid AS PrincipalSid,
    r.principal_id AS RoleId,r.name COLLATE DATABASE_DEFAULT AS Permission FROM sys.database_role_members m
    JOIN sys.database_principals p ON p.principal_id=m.member_principal_id
    JOIN sys.database_principals r ON r.principal_id=m.role_principal_id WHERE p.type IN ('E','X')
    UNION ALL SELECT p.principal_id,p.sid,-1,N'external_principal' COLLATE DATABASE_DEFAULT FROM sys.database_principals p WHERE p.type IN ('E','X')
    UNION ALL SELECT p.principal_id,p.sid,-2,CONCAT(d.state_desc,':',d.permission_name,':',d.class,':',d.major_id,':',d.minor_id) COLLATE DATABASE_DEFAULT
    FROM sys.database_permissions d JOIN sys.database_principals p ON p.principal_id=d.grantee_principal_id WHERE p.type IN ('E','X')
    UNION ALL SELECT p.principal_id,p.sid,-3,CONCAT(N'schema_owner:',s.schema_id) COLLATE DATABASE_DEFAULT
    FROM sys.schemas s JOIN sys.database_principals p ON p.principal_id=s.principal_id WHERE p.type IN ('E','X')
    UNION ALL SELECT p.principal_id,p.sid,-4,CONCAT(N'object_owner:',o.object_id) COLLATE DATABASE_DEFAULT
    FROM sys.objects o JOIN sys.database_principals p ON p.principal_id=o.principal_id WHERE p.type IN ('E','X')
    UNION ALL SELECT p.principal_id,p.sid,-5,CONCAT(N'grantor:',d.state_desc,':',d.permission_name,':',d.class,':',d.major_id,':',d.minor_id,':',d.grantee_principal_id) COLLATE DATABASE_DEFAULT
    FROM sys.database_permissions d JOIN sys.database_principals p ON p.principal_id=d.grantor_principal_id WHERE p.type IN ('E','X')`)).recordset : []
  const provenance = catalog?.ProvenanceTable ? (await sqlQuery(pool, 'SELECT * FROM talentmatch.ManagedGrantProvenance')).recordset : []
  const rows = []
  for (const binding of bindings) {
    const sid = Buffer.from(binding.PrincipalSid ?? [])
    if (sid.length !== 16) failure('grant_inventory_incomplete', 'An external SQL principal has an unreadable immutable SID; no name-based adoption.')
    const hex = sid.toString('hex')
    const principalObjectId = `${sid.readUInt32LE(0).toString(16).padStart(8, '0')}-${sid.readUInt16LE(4).toString(16).padStart(4, '0')}-${sid.readUInt16LE(6).toString(16).padStart(4, '0')}-${hex.slice(16, 20)}-${hex.slice(20)}`
    const principalSid = `0x${hex}`
    const known = provenance.filter(grant => rowValue(grant, 'PrincipalObjectId') === principalObjectId
      && rowValue(grant, 'PrincipalSid')?.toLowerCase() === principalSid
      && rowValue(grant, 'Resource') === sqlTargetKey && rowValue(grant, 'Permission') === binding.Permission)
    const id = `${binding.PrincipalId}/${binding.RoleId}/${binding.Permission}`
    const sources = new Set(known.map(grant => rowValue(grant, 'ManagementSource')))
    let managementSource = sources.size === 1 ? [...sources][0] : undefined
    if (managementSource === 'deployment' && !known.some(grant => {
      let actual
      try { actual = JSON.parse(rowValue(grant, 'AfterState')) }
      catch (error) { if (error instanceof SyntaxError) return false; throw error }
      return actual?.grantId === id && actual.principalObjectId === principalObjectId && actual.principalSid === principalSid
        && actual.resource === sqlTargetKey && actual.permission === binding.Permission && actual.managementSource === 'deployment'
    })) managementSource = undefined
    rows.push({ id, plane: 'sql', principalObjectId, principalSid,
      resource: sqlTargetKey, permission: binding.Permission,
      managementSource })
  }
  const assignments = await completePages(graph, `servicePrincipals/${objectId(apiServicePrincipalObjectId)}/appRoleAssignedTo`)
  for (const assignment of assignments.filter(row => row.resourceId === apiServicePrincipalObjectId && row.appRoleId === adminAppRoleId)) {
    if (!['User', 'Group', 'ServicePrincipal'].includes(assignment.principalType))
      failure('grant_inventory_incomplete', 'An Admin grant has unreadable principal type; do not infer human/workload provenance.')
    const known = provenance.filter(grant => rowValue(grant, 'PrincipalObjectId') === assignment.principalId
      && rowValue(grant, 'Resource') === apiServicePrincipalObjectId && rowValue(grant, 'Permission') === adminAppRoleId)
    const sources = new Set(known.map(grant => rowValue(grant, 'ManagementSource')))
    let managementSource = sources.size === 1 ? [...sources][0] : undefined
    if (managementSource === 'deployment' && !known.some(grant => {
      let after
      try { after = JSON.parse(rowValue(grant, 'AfterState')) }
      catch (error) { if (error instanceof SyntaxError) return false; throw error }
      return after?.grantId === assignment.id && after.principalObjectId === assignment.principalId
        && after.resource === assignment.resourceId && after.permission === assignment.appRoleId
        && after.managementSource === 'deployment'
    })) managementSource = undefined
    rows.push({ id: assignment.id, plane: 'directory', principalObjectId: objectId(assignment.principalId), principalSid: null,
      principalType: assignment.principalType,
      resource: apiServicePrincipalObjectId, permission: adminAppRoleId,
      managementSource })
  }
  const application = catalog?.AssignmentsTable ? (await sqlQuery(pool, `SELECT Id,UserObjectId,Source,
    ${catalog.ManagementSourceColumn ? 'ManagementSource' : 'NULL AS ManagementSource'},
    ${catalog.ManagedTransitionColumn ? 'ManagedTransitionId' : 'NULL AS ManagedTransitionId'} FROM talentmatch.RoleAssignments
    WHERE Role='admin' AND OrganizationId IS NULL AND DepartmentId IS NULL AND Status='active'`)).recordset : []
  for (const grant of application) rows.push({ id: grant.Id, plane: 'application', principalObjectId: grant.UserObjectId,
    principalSid: null, resource: sqlTargetKey, permission: 'admin',
    managementSource: grant.Source === 'bootstrap' && !grant.ManagedTransitionId && grant.ManagementSource === 'independent'
      ? undefined : grant.ManagementSource ?? undefined,
    source: grant.Source, originatingTransitionId: grant.ManagedTransitionId ?? null })
  const mappings = catalog?.MappingPurposeColumn ? (await sqlQuery(pool, `SELECT Id,GroupObjectId FROM talentmatch.RoleGroupMappings
    WHERE Role='admin' AND Purpose='system_admin' AND OrganizationId IS NULL AND DepartmentId IS NULL AND Enabled=1`)).recordset : []
  for (const mapping of mappings) rows.push({ id: mapping.Id, plane: 'application', principalObjectId: mapping.GroupObjectId,
    principalSid: null, resource: sqlTargetKey, permission: 'admin_mapping', managementSource: 'application' })
  return rows
}

/** Record only positively acknowledged creations. A crash-reconciled observation
 * is not ownership proof; ambiguous historic grants still require reviewed
 * classification. Stable operation IDs make the append idempotent. */
export async function persistPreparedGrantProvenance({ pool, repository, journal, now = () => new Date() }) {
  for (const operation of journal.snapshot().transition.operations.filter(row =>
    row.operation.startsWith('entra.assignment.prepare:') && row.result === 'verified'
    && !row.reconciliation && Array.isArray(row.before) && row.before.length === 0)) {
    const [, resource, principal, role] = operation.operation.split(':')
    const rows = operation.after
    if (!Array.isArray(rows) || rows.length !== 1 || !rows[0].id || rows[0].resourceId !== resource
      || rows[0].principalId !== principal || rows[0].appRoleId !== role)
      failure('grant_inventory_incomplete', 'Creation acknowledgement is not bound to the exact prepared grant.')
    const envelope = { principalObjectId: principal, principalSid: null, resource, permission: role,
      managementSource: 'deployment', transitionId: journal.snapshot().transition.id }
    const read = async () => (await sqlQuery(pool, 'SELECT * FROM talentmatch.ManagedGrantProvenance WHERE Id=@id',
      { id: operation.id })).recordset[0] ?? null
    await recoverableAdministrationEffect(journal, `provenance.prepare:${operation.id}`, read,
      row => rowValue(row, 'OriginatingTransitionId') === envelope.transitionId
        && rowValue(row, 'PrincipalObjectId') === principal && rowValue(row, 'Resource') === resource
        && rowValue(row, 'Permission') === role && parseCandidate(rowValue(row, 'AfterState')).grantId === rows[0].id,
      () => repository.recordProvenance({ transitionId: envelope.transitionId, owner: journal.snapshot().owner,
        fencingToken: journal.fencingToken }, { id: operation.id, principalObjectId: principal, principalSid: null,
        resource, permission: role, managementSource: 'deployment',
        originatingTransitionId: envelope.transitionId, adoptingTransitionId: null, retiringTransitionId: null,
        beforeState: JSON.stringify({ ...envelope, present: false }), afterState: JSON.stringify({ ...envelope, present: true, grantId: rows[0].id }),
        createdAt: now().toISOString(), updatedAt: now().toISOString() }, now))
  }
}

export async function runGrantClassification(args, env, adapters = {}) {
  const allowed = ['transition-id', 'grant-id', 'plane', 'source', 'before-hash', 'review', 'approve']
  const values = {}
  if (args.length !== allowed.length * 2) failure('configuration_invalid', 'Every explicit classification/review argument is required.')
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index].replace(/^--/, '')
    if (!args[index].startsWith('--') || !allowed.includes(key) || values[key]) failure('configuration_invalid', 'Invalid classification arguments.')
    values[key] = args[index + 1]
  }
  if (!uuid.test(values['transition-id']) || !['sql', 'directory', 'application'].includes(values.plane)
    || !/^[0-9a-f]{64}$/.test(values['before-hash']) || values.approve !== 'REVIEWED_EXACT_GRANT')
    failure('configuration_invalid', 'Classification requires the exact inventoried grant hash and explicit reviewed approval.')
  const run = adapters.run ?? azureCliJson
  const account = await run(['account', 'show', '--output', 'json'])
  if (account.tenantId !== env.AZURE_TENANT_ID || account.id !== env.AZURE_SUBSCRIPTION_ID || account.user?.type?.toLowerCase() !== 'user')
    failure('azure_context_mismatch', 'Validate the interactive context before any classification discovery.')
  const me = await run(['rest', '--method', 'GET', '--url', 'https://graph.microsoft.com/v1.0/me?$select=id', '--output', 'json'])
  if (!uuid.test(me?.id ?? '')) failure('configuration_invalid', 'Interactive reviewer identity is unavailable.')
  const journal = await (adapters.openJournal ?? openTransitionJournal)({
    physicalSqlTarget: administrationSqlTarget(env),
    targetKey: `${env.ENTRA_ADMIN_ENVIRONMENT_KEY}/${env.ENTRA_ADMIN_SQL_TARGET_KEY}`, tenantId: env.AZURE_TENANT_ID,
    owner: me.id, transitionId: values['transition-id'], resumeOnly: true }, { run })
  try {
    await classifyAdministrationGrant({ journal, inventoryId: values['grant-id'], plane: values.plane, managementSource: values.source,
      reviewedBeforeHash: values['before-hash'], reviewReference: values.review, reviewerObjectId: me.id, approval: values.approve })
    return { transitionId: values['transition-id'], classified: true, ready: false }
  } finally { await journal.close() }
}

export async function fencedEffect(fence, operation, before, change, readAfter, matches = () => true) {
  if (!fence || !['assertLease', 'recordIntent', 'checkpoint'].every(key => typeof fence[key] === 'function'))
    failure('transition_fence_required', 'A durable lease, intent and read-back checkpoint are required before mutation.')
  await fence.assertLease()
  const intent = await fence.recordIntent({ operation, before, beforeHash: hash(before) })
  await fence.assertLease()
  await change({ fencingToken: fence.fencingToken, signal: AbortSignal.timeout(30_000) })
  const after = await readAfter()
  if (!matches(after)) failure('external_readback_pending', `Read-back for ${operation} is incomplete.`)
  await fence.assertLease()
  await fence.checkpoint({ operation, intent, before, after, beforeHash: hash(before), afterHash: hash(after) })
  return after
}

/**
 * Retry an effect only after reconciling its durable intent with the external
 * plane. A successful callback is never evidence: the exact read-back must
 * satisfy the postcondition. Unknown intermediate state requires review.
 */
export async function recoverableAdministrationEffect(journal, operation, read, matches, change) {
  if (!journal || !['assertLease', 'recordIntent', 'checkpoint'].every(key => typeof journal[key] === 'function'))
    failure('transition_fence_required', 'A current lease, intent and read-back checkpoint are required.')
  // Preserve the existing component-fence API. It never certifies deployment
  // readiness; the normal wrapper requires a full journal before calling here.
  if (typeof journal.snapshot !== 'function') {
    await journal.assertLease()
    const before = await read()
    if (matches(before)) return before
    return fencedEffect(journal, operation, before, change, read, matches)
  }
  for (const pending of journal.snapshot().transition.operations.filter(item =>
    item.operation === operation && item.result === 'pending')) {
    await journal.reconcilePending(pending.id, read, async (intent, actual) =>
      matches(actual) ? 'applied' : hash(actual) === intent.beforeHash ? 'not-applied' : 'ambiguous')
  }
  await journal.assertLease()
  const before = await read()
  if (matches(before)) {
    if (journal.snapshot().transition.operations.some(item =>
      item.operation === operation && item.result === 'verified' && item.afterHash === hash(before))) return before
    // Record a verified no-op read under this fence too. Downstream SQL phase
    // constraints must not confuse "already selected" with "not checked".
    return fencedEffect(journal, operation, before, async () => {}, read, matches)
  }
  return fencedEffect(journal, operation, before, change, read, matches)
}

function candidateRuntimes(configuration, candidate) {
  const included = configuration.includedStacks
  const runtimes = Object.entries(candidate.verificationRuntimes ?? {})
  if (!Array.isArray(included) || !included.length || new Set(included).size !== included.length
    || included.some(stack => !['stack-a', 'stack-b'].includes(stack))
    || runtimes.length !== included.length || runtimes.some(([stack, version]) =>
      !included.includes(stack) || version !== 'administration-candidate-v1')
    || candidate.capabilityInventoryVersion !== 'admin-capabilities-v1')
    failure('runtime_incompatible', 'The candidate must include every configured runtime and capability inventory.')
  return runtimes
}

/**
 * The existing normal wrapper's prepared phase. All dependencies here perform
 * real reads/effects; fixtures supply isolated plane implementations, not proof
 * switches. In particular a partial target cannot silently omit another
 * included runtime, and no SQL designation or committed authority is changed.
 */
export async function prepareAdministrationDeployment(configuration, dependencies) {
  const { journal, graph, readRuntime, deployRuntime, initializeSchema, readSchema,
    stageCandidate, readCandidate, mirrorJournal, readInventory, seedCandidate, readSeed } = dependencies
  await journal.assertLease()
  const candidate = parseCandidate(journal.snapshot().transition.candidateConfiguration)
  const runtimes = candidateRuntimes(configuration, candidate)
  await reconcileEntraAdministration({ graph, configuration, mode: 'check',
    allowPendingRuntimeConsent: configuration.grantRuntimeReaderConsent === true })
  // Capture exact ownership before *any* preparatory external intent.
  if (!journal.snapshot().transition.inventoryCaptured && !journal.snapshot().transition.beforeImages.length)
    await inventoryAdministrationGrants({ journal, readInventory })
  if (candidate.mode === 'individual')
    if (candidate.mode === 'individual') await dependencies.validateIndividualPreparation()
  for (const [stack, runtimeVersion] of runtimes) {
    const compatible = actual => actual?.administrationContract === 'shared-authority-v1'
      && actual.candidateRuntimeVersion === runtimeVersion
      && actual.capabilityInventoryVersion === candidate.capabilityInventoryVersion
    const actual = await readRuntime(stack)
    if (!compatible(actual) && !configuration.deployStacks.includes(stack))
      failure('runtime_incompatible', `The included ${stack} runtime is incompatible with an administration change; deploy every affected runtime before changing authority.`)
  }
  await dependencies.prepareLegacyAuthority()
  await dependencies.prepareInfrastructure()
  await preflightRuntimeReaderPermissions({ graph, runtimePrincipalIds: configuration.runtimePrincipalIds })
  await dependencies.prepareWorkloadAccess()
  for (const [stack, runtimeVersion] of runtimes) {
    await recoverableAdministrationEffect(journal, `runtime.prepare:${stack}`, () => readRuntime(stack),
      actual => actual?.administrationContract === 'shared-authority-v1'
        && actual.candidateRuntimeVersion === runtimeVersion
        && actual.capabilityInventoryVersion === candidate.capabilityInventoryVersion,
      () => deployRuntime(stack))
  }
  await recoverableAdministrationEffect(journal, 'schema.prepare', readSchema,
    actual => actual?.administrationContract === 'shared-authority-v1', initializeSchema)
  await recoverableAdministrationEffect(journal, 'candidate.stage', readCandidate,
    actual => actual?.id === journal.snapshot().transition.id
      && hash(parseCandidate(actual.candidateConfiguration)) === hash(candidate),
    () => stageCandidate(candidate))
  await mirrorJournal()
  if (journal.snapshot().transition.rollbackOfTransitionId)
    await dependencies.setPhase('rollback_pending')
  // Reuse manifest/binding reconciliation, including exact resource role and
  // all-page direct-member reads. Keep prior committed bindings throughout.
  const bindings = await reconcileEntraAdministration({ graph, configuration,
    mode: configuration.reuse ? 'prepare' : 'check', fence: journal })
  if (bindings.incomplete.length)
    failure('external_readback_pending', 'Managed candidate bindings must be prepared by their Terraform owner.')
  await dependencies.recordPreparedProvenance()
  await dependencies.setPhase('prepared')
  await recoverableAdministrationEffect(journal, 'candidate.bootstrap.prepare', readSeed,
    actual => actual?.transitionId === journal.snapshot().transition.id
      && actual.mode === candidate.mode && actual.principalObjectId === (
        candidate.mode === 'group' ? candidate.groupObjectId : candidate.legacyIndividualObjectId),
    () => seedCandidate(candidate))
  return { phase: 'prepared', ready: false }
}

/** Ordered single-slot replacement. No compensation or implicit rollback. */
const designation = state => state ? {
  sid: state.properties?.sid?.toLowerCase(), tenantId: state.properties?.tenantId?.toLowerCase(),
  administratorType: state.properties?.administratorType,
  authenticationOnly: state.properties?.azureADOnlyAuthentication ?? null,
} : null

export async function switchAdministrationSql(configuration, { journal, arm, managedSwitch }) {
  const candidate = parseCandidate(journal.snapshot().transition.candidateConfiguration)
  const principal = await validateAdministrationPrincipal({
    graph: configuration.graph, groupObjectId: candidate.groupObjectId ?? '',
    individualObjectId: candidate.legacyIndividualObjectId ?? '',
  })
  const read = () => reconcileSqlAdministrator({ arm, target: configuration.sqlTarget, principal,
    tenantId: configuration.tenantId, reuse: configuration.reuseSql })
  const before = await read()
  const saved = journal.snapshot().transition
  const prepared = saved.operations.filter(item => item.operation === 'infrastructure.prepare' && item.result === 'verified')
    .map(item => (item.after ?? item.actual)?.administrator)
  const known = [saved.priorSqlAdministrator, ...prepared].filter(value => value !== undefined)
  const settings = [...known].reverse().find(state => typeof state?.properties?.azureADOnlyAuthentication === 'boolean')
  if (settings && before.after?.properties?.azureADOnlyAuthentication !== settings.properties.azureADOnlyAuthentication)
    failure('administrator_drift', 'The inventoried SQL authentication-only setting changed; no authority is automatically restored.')
  const ownSwitch = saved.operations.some(item => item.operation === 'sql.administrator.switch')
  if (known.length && !known.some(state => hash(designation(state)) === hash(designation(before.after)))
    && !(ownSwitch && before.matches))
    failure('administrator_drift', 'The inventoried single SQL slot changed outside this transition; no switch is issued.')
  await recoverableAdministrationEffect(journal, 'sql.administrator.switch',
    async () => (await read()).after,
    actual => actual?.properties?.sid === principal.objectId
      && actual.properties.tenantId === configuration.tenantId
      && actual.properties.administratorType === 'ActiveDirectory'
      && (typeof before.before?.properties?.azureADOnlyAuthentication !== 'boolean'
        || actual.properties.azureADOnlyAuthentication === before.before.properties.azureADOnlyAuthentication),
    async () => {
      if (configuration.reuseSql) {
        // The enclosing recoverable operation owns the one intent/checkpoint.
        // Do not create a nested intent with the same operation name.
        await journal.assertLease()
        await arm(sqlAdministratorPath(configuration.sqlTarget), { method: 'PUT', body: { properties: {
          administratorType: 'ActiveDirectory', login: principal.displayName,
          sid: principal.objectId, tenantId: configuration.tenantId,
          ...(typeof before.before?.properties?.azureADOnlyAuthentication === 'boolean'
            ? { azureADOnlyAuthentication: before.before.properties.azureADOnlyAuthentication } : {}),
        } } })
      } else {
        if (typeof managedSwitch !== 'function')
          failure('managed_administrator_owned_by_terraform', 'Managed SQL requires its Terraform switch stage.')
        await managedSwitch(before.before, principal)
      }
    })
  await journal.update(transition => { transition.phase = 'sql_switched' })
}

export function administrationDeploymentResult(journal, actual, code = null) {
  const transition = journal.snapshot().transition
  const candidate = parseCandidate(transition.candidateConfiguration)
  const selected = candidate.mode === 'group' ? candidate.groupObjectId : candidate.legacyIndividualObjectId
  const committed = actual?.committed
  const committedSelected = committed?.mode === 'group' ? committed.groupObjectId : committed?.legacyIndividualObjectId
  const ready = ['complete', 'rolled_back'].includes(transition.phase) && !code
    && committed?.authorityVersion === candidate.authorityVersion && committed.mode === candidate.mode && committedSelected === selected
    && actual.sqlAdministrator?.properties?.sid === selected
    && actual.retirement?.remaining === 0
    && actual.directory === 'verified' && actual.bootstrap === 'verified'
    && !transition.operations.some(operation => operation.result === 'pending')
    && Object.keys(candidate.verificationRuntimes ?? {}).every(stack =>
      actual.runtimes?.[stack]?.candidateRuntimeVersion === candidate.verificationRuntimes[stack])
  return {
    transitionId: transition.id, correlationId: transition.correlationId ?? transition.id,
    phase: transition.phase, changed: transition.operations.some(operation => operation.result === 'verified'),
    converged: ready, ready, exitCode: ready ? 0 : administrationExitCode(code),
    directory: actual?.directory ?? 'not-verified',
    sqlAdministrator: actual?.sqlAdministrator?.properties?.sid === selected ? 'candidate' : 'not-verified',
    observedSqlAdministrator: actual?.sqlAdministrator?.properties?.sid ? {
      objectId: actual.sqlAdministrator.properties.sid, tenantId: actual.sqlAdministrator.properties.tenantId,
      slot: 'single-current-administrator',
    } : null,
    bootstrap: actual?.bootstrap ?? 'not-verified',
    stackA: actual?.runtimes?.['stack-a']?.candidateRuntimeVersion ?? 'not-included-or-unverified',
    stackB: actual?.runtimes?.['stack-b']?.candidateRuntimeVersion ?? 'not-included-or-unverified',
    retirement: actual?.retirement?.remaining === 0 ? 'verified' : 'incomplete',
    workingApplicationAuthority: committedSelected ? {
      mode: committed.mode, authorityVersion: committed.authorityVersion, principalObjectId: committedSelected,
      verified: ready, status: ready ? 'fresh-selected-actor-readback' : 'committed-selection-not-session-proof',
    } : null,
    incomplete: ready ? [] : [code ?? 'final_readback_incomplete'],
    recoveryCode: ready ? null : code ?? 'final_readback_incomplete',
    ...(ready ? {} : { failure: describeDeploymentFailure(code ?? 'final_readback_incomplete', {
      pendingOperation: transition.operations.filter(operation => operation.result === 'pending').at(-1)?.operation,
    }) }),
    recoveryCommand: ready ? null : 'infra/scripts/deploy.sh <same-profile> <same-environment> apply <same-target>',
    sqlSessionLimitation: 'Fresh connections only; existing SQL sessions and independent DB permissions are not revoked by this proof.',
  }
}

export function administrationExitCode(code) {
  if (code === 'configuration_invalid') return 2
  if (code === 'azure_context_mismatch') return 3
  if (['grant_classification_required', 'grant_inventory_incomplete', 'principal_ineligible',
    'application_binding_invalid', 'runtime_incompatible', 'runtime_consent_missing',
    'runtime_reader_missing', 'runtime_reader_mismatch', 'administration_plan_review_required',
    'group_assignment_license_required', 'identity_disabled'].includes(code)) return 4
  if (['directory_evidence_unavailable', 'directory_evidence_expired'].includes(code)) return 5
  if (['sql_network_required', 'sql_human_access_required', 'sql_administrator_unavailable',
  'ELOGIN', 'ESOCKET', 'ETIMEOUT', 'EREQUEST', 'sql_target_mismatch', 'sql_operation_timeout', 'sql_cleanup_timeout'].includes(code)) return 6
  if (['transition_fence_expired', 'transition_fence_conflict', 'journal_candidate_conflict', 'journal_target_conflict',
    'journal_phase_invalid', 'administrator_drift', 'grant_inventory_changed'].includes(code)) return 8
  return 7
}

function unchangedAdministration(configuration, candidate, actual) {
  const prior = actual?.committed
  const principal = candidate.groupObjectId ?? candidate.legacyIndividualObjectId
  return prior && prior.mode === candidate.mode
    && (prior.groupObjectId ?? prior.legacyIndividualObjectId) === principal
    && ['tenantId', 'environmentKey', 'sqlTargetKey'].every(key => prior[key] === candidate[key]
      && configuration[key] === candidate[key])
    && actual.sqlAdministrator?.properties?.sid === principal
    && actual.sqlAdministrator.properties.tenantId === candidate.tenantId
    && actual.sqlAdministrator.properties.administratorType === 'ActiveDirectory'
}

export async function executeSelectedRuntimeDeployment(configuration, dependencies, candidate, actual) {
  const { journal, readActual } = dependencies
  if (!unchangedAdministration(configuration, candidate, actual))
    failure('administration_transition_conflict', 'A selected-runtime deployment cannot change the administrator selection or SQL administrator.')
  if (!journal.snapshot().transition.inventoryCaptured)
    await inventoryAdministrationGrants({ journal, readInventory: dependencies.readInventory })
  await dependencies.validateIndividualPreparation()
  await dependencies.prepareLegacyAuthority()
  await recoverableAdministrationEffect(journal, 'schema.prepare', dependencies.readSchema,
    schema => schema?.administrationContract === 'shared-authority-v1', dependencies.initializeSchema)
  await dependencies.prepareInfrastructure()
  await preflightRuntimeReaderPermissions({ graph: dependencies.graph, runtimePrincipalIds: configuration.runtimePrincipalIds })
  await dependencies.prepareWorkloadAccess()
  for (const stack of configuration.deployStacks) {
    if (!unchangedAdministration(configuration, candidate, await readActual()))
      failure('administrator_drift', 'Administration changed during the selected-runtime deployment.')
    const pending = journal.snapshot().transition.operations.some(operation =>
      operation.operation.startsWith(`runtime.selected.prepare:${stack}:`) && operation.result === 'pending')
    let artifact = journal.snapshot().transition.selectedArtifacts?.[stack]
    if (!pending) {
      artifact = await dependencies.packageRuntime(stack)
      await journal.update(transition => {
        transition.selectedArtifacts ??= {}
        transition.selectedArtifacts[stack] = artifact
      })
    }
    if (!artifact?.version || !/^[0-9a-f]{64}$/.test(artifact.sha256 ?? ''))
      failure('runtime_incompatible', 'The recorded selected-runtime artifact is missing or invalid.')
    await recoverableAdministrationEffect(journal, `runtime.selected.prepare:${stack}:${artifact.sha256}`,
      () => dependencies.readRuntime(stack),
      metadata => metadata?.version === artifact.version
        && metadata.administrationContract === 'shared-authority-v1'
        && metadata.candidateRuntimeVersion === candidate.verificationRuntimes[stack]
        && metadata.capabilityInventoryVersion === candidate.capabilityInventoryVersion,
      () => dependencies.deployRuntime(stack, artifact))
  }
  const final = await readActual()
  if (!unchangedAdministration(configuration, candidate, final))
    failure('administrator_drift', 'The existing administrator must remain unchanged after a selected-runtime deployment.')
  await journal.update(transition => {
    transition.applicationDeployment = { stacks: [...configuration.deployStacks],
      authorityVersion: final.committed.authorityVersion, completedAt: new Date().toISOString() }
    transition.incomplete = true
    transition.failureCode = null
  })
  return { transitionId: journal.snapshot().transition.id, phase: 'application_deployed',
    scope: 'selected-runtime-deployment', deployedStacks: [...configuration.deployStacks],
    changed: true, converged: true, ready: true, exitCode: 0,
    administrationChanged: false, administrationReady: false,
    authorityVersion: final.committed.authorityVersion,
    notice: 'Selected runtimes were deployed under unchanged authority; this does not certify an environment-wide administration transition.' }
}

function assertJournalPhase(transition) {
  const phase = transition?.phase
  if (!['preflight', 'prepared', 'failed', 'rollback_pending', 'sql_switched', 'replacement_verified',
    'authority_committed', 'retiring', 'complete', 'rolled_back'].includes(phase)
    || !Array.isArray(transition.operations))
    failure('journal_phase_invalid', 'Unrecognized transition phase or operation inventory; reconcile the journal before deployment.')
  const verified = name => transition.operations.some(operation => operation.operation === name && operation.result === 'verified')
  if (['sql_switched', 'replacement_verified'].includes(phase)) {
    const candidate = parseCandidate(transition.candidateConfiguration)
    const runtimes = Object.entries(candidate.verificationRuntimes ?? {})
    const required = ['schema.prepare', 'candidate.stage', 'candidate.bootstrap.prepare', 'sql.administrator.switch',
      ...runtimes.map(([stack]) => `runtime.prepare:${stack}`)]
    if (!runtimes.length || runtimes.some(([stack, version]) =>
      !['stack-a', 'stack-b'].includes(stack) || version !== 'administration-candidate-v1')
      || candidate.capabilityInventoryVersion !== 'admin-capabilities-v1' || required.some(name => !verified(name)))
      failure('journal_phase_invalid', 'The journal lacks verified preparation and SQL-switch checkpoints; no cutover can resume.')
  }
  if (['authority_committed', 'retiring', 'complete', 'rolled_back'].includes(phase) && !verified('authority.cas'))
    failure('journal_phase_invalid', 'The journal claims a committed phase without a verified authority checkpoint.')
}

function committedMatchesCandidate(committed, candidate, transitionId) {
  const fields = ['id', 'environmentKey', 'tenantId', 'sqlTargetKey', 'mode', 'groupObjectId',
    'legacyIndividualObjectId', 'systemRoleGroupMappingId', 'initialOrganizationId', 'initialDepartmentId', 'authorityVersion']
  return Boolean(committed && committed.committedTransitionId === transitionId
    && fields.every(field => committed[field] === candidate[field]))
}

/**
 * Whole transition under the shared SQL journal fence. Plane adapters are injected
 * only by callers/tests, never selected by a production "assume ready" flag.
 */
export async function executeAdministrationDeployment(configuration, dependencies) {
  const { journal, repository, readActual, setPhase, verify, promotionProof,
    retireApplications, retireSql, finalReadback } = dependencies
  const candidate = parseCandidate(journal.snapshot().transition.candidateConfiguration)
  let actual
  try {
    const saved = journal.snapshot().transition
    candidateRuntimes(configuration, candidate)
    assertJournalPhase(saved)
    const phase = saved.phase
    actual = await readActual()
    if (actual.transition?.supersededByTransitionId)
      failure('transition_fence_conflict', 'This candidate has been superseded; its owner and receipts cannot resume.')
    const alreadyCommitted = committedMatchesCandidate(actual.committed, candidate, saved.id)
    if (!alreadyCommitted && (actual.committed?.committedTransitionId === saved.id
      || ['authority_committed', 'retiring', 'complete', 'rolled_back'].includes(phase)))
      failure('journal_phase_invalid', 'The journal claims a committed phase but the candidate is not committed.')
    if (!Object.hasOwn(journal.snapshot().transition, 'priorSqlAdministrator'))
      await journal.update(transition => { transition.priorSqlAdministrator = actual.sqlAdministrator ?? null })
    if (phase === 'preflight' && configuration.deployStacks.length > 0
      && configuration.deployStacks.length < configuration.includedStacks.length
      && unchangedAdministration(configuration, candidate, actual)
      && !saved.operations.some(operation => /^(sql\.administrator\.switch|authority\.cas|retire\.)/.test(operation.operation))) {
      return await executeSelectedRuntimeDeployment(configuration, dependencies, candidate, actual)
    }
    if (alreadyCommitted && ['complete', 'rolled_back'].includes(journal.snapshot().transition.phase)) {
      const readback = await finalReadback()
      const result = administrationDeploymentResult(journal, readback)
      if (!result.ready) failure('final_readback_incomplete', 'Unchanged deployment no longer passes fresh final read-back.')
      await journal.update(transition => { transition.incomplete = false; transition.failureCode = null })
      return result
    }
    // A crash after CAS is cleanup-only, even if its journal checkpoint was
    // lost. Never restore the old production authority.
    if (alreadyCommitted) {
      await recoverableAdministrationEffect(journal, 'authority.cas',
        async () => (await readActual()).committed,
        committed => committedMatchesCandidate(committed, candidate, saved.id),
        async () => failure('administration_transition_conflict', 'A committed transition cannot restore prior authority.'))
      await journal.update(transition => { transition.phase = 'authority_committed' })
    } else {
      if (['preflight', 'prepared', 'failed', 'rollback_pending'].includes(journal.snapshot().transition.phase))
        await prepareAdministrationDeployment(configuration, dependencies)
      await switchAdministrationSql({ ...configuration, graph: dependencies.graph }, dependencies)
      await setPhase('sql_switched')
      // Reacquire mode-bound self proof on every interrupted run. An old API
      // response, old SQL session or another actor's receipt is never reused.
      if (!configuration.verificationActor)
        failure('verification_incomplete', 'Run verify-member as the explicitly selected actor, then resume the same normal apply.')
      await verify()
      await setPhase('replacement_verified')
      const proof = await promotionProof()
      if (proof.memberObjectId !== configuration.verificationActor)
        failure('verification_identity_mismatch', 'Promotion proof must belong to the same selected self verifier.')
      const readCommitted = async () => (await readActual()).committed
      await recoverableAdministrationEffect(journal, 'authority.cas', readCommitted,
        committed => committedMatchesCandidate(committed, candidate, saved.id),
        async () => {
          await journal.assertLease()
          await repository.tryCommit({ ...proof, lease: {
            transitionId: journal.snapshot().transition.id, owner: journal.snapshot().owner,
            fencingToken: journal.fencingToken,
          }, requiredRuntimes: candidate.verificationRuntimes,
          capabilityInventoryVersion: candidate.capabilityInventoryVersion })
        })
      await journal.update(transition => { transition.phase = 'authority_committed' })
    }
    await setPhase('retiring')
    await retireApplications()
    await retireSql()
    const selected = candidate.mode === 'group' ? candidate.groupObjectId : candidate.legacyIndividualObjectId
    const finalMatches = actual => committedMatchesCandidate(actual?.committed, candidate, saved.id)
      && actual.sqlAdministrator?.properties?.sid === selected && actual.retirement?.remaining === 0
      && actual.directory === 'verified' && actual.bootstrap === 'verified'
      && Object.entries(candidate.verificationRuntimes).every(([stack, version]) =>
        actual.runtimes?.[stack]?.candidateRuntimeVersion === version)
    actual = await recoverableAdministrationEffect(journal, 'final.readback', finalReadback, finalMatches, async () => {})
    if (!finalMatches(actual))
      failure('final_readback_incomplete', 'Final read-back is incomplete; the promoted authority is not reverted.')
    if (journal.snapshot().transition.operations.some(operation => operation.result === 'pending'))
      failure('operation_reconciliation_required', 'A pending external intent must be reconciled before completion.')
    await setPhase(journal.snapshot().transition.rollbackOfTransitionId ? 'rolled_back' : 'complete')
    await journal.update(transition => { transition.incomplete = false; transition.failureCode = null })
    return administrationDeploymentResult(journal, actual)
  } catch (error) {
    const sqlError = error.code === 'EREQUEST' ? {
      number: Number.isInteger(error.number) ? error.number : null,
      state: Number.isInteger(error.state) ? error.state : null,
      lineNumber: Number.isInteger(error.lineNumber) ? error.lineNumber : null,
      operation: journal.snapshot().transition.operations.filter(operation => operation.result === 'pending').at(-1)?.operation ?? null,
    } : null
    if (error.statusCode === 412) error.code = 'transition_fence_conflict'
    const diagnostic = describeDeploymentFailure(error.code, {
      sqlError, commandFailure: error.commandFailure, operatorMessage: error.operatorMessage,
      message: error.message, timedOutOperation: error.timedOutOperation,
      workloadAccess: error.workloadAccess, sqlTarget: error.sqlTarget,
      pendingOperation: journal.snapshot().transition.operations.filter(operation => operation.result === 'pending').at(-1)?.operation,
    })
    // If the fence was lost, even recording failure is forbidden. Preserve the
    // last durable checkpoint for the next legitimate owner.
    if (!['transition_fence_expired', 'transition_fence_conflict'].includes(error.code) && error.statusCode !== 412) {
      await journal.assertLease()
      try {
        actual = await withAdministrationDeadline('failure-state read-back', readActual,
          { timeoutMs: 30_000, code: 'sql_operation_timeout' })
      } catch (readbackError) {
        actual = undefined
        error.failureReadback = { code: readbackError.code ?? 'failure_readback_unavailable' }
      }
      await journal.update(transition => {
        transition.failureCode = error.code ?? 'administration_transition_incomplete'
        transition.failedPhase = transition.phase
        transition.incomplete = true
        transition.recoveryOutcomes ??= []
        transition.recoveryOutcomes.push({ fencingToken: journal.fencingToken,
          phase: transition.phase, code: transition.failureCode, at: new Date().toISOString(),
          failure: diagnostic,
          ...(error.cancellationCode ? { cancellationCode: error.cancellationCode } : {}),
          ...(error.failureReadback ? { failureReadback: error.failureReadback } : {}),
          ...(error.commandFailure ? { commandFailure: error.commandFailure } : {}),
          ...(sqlError ? { sqlError } : {}) })
      })
    }
    if (['transition_fence_expired', 'transition_fence_conflict'].includes(error.code)) actual = undefined
    if (!error.code) throw error
    return { ...administrationDeploymentResult(journal, actual, error.code),
      failure: diagnostic,
      ...(error.cancellationCode ? { cancellationCode: error.cancellationCode } : {}),
      ...(error.failureReadback ? { failureReadback: error.failureReadback } : {}),
      ...(error.commandFailure ? { commandFailure: error.commandFailure } : {}),
      ...(sqlError ? { sqlError } : {}),
      ...(error.operatorMessage ? { recoveryDetail: error.operatorMessage } : {}) }
  }
}

function assertNoCredentials(value) {
  if (value && typeof value === 'object')
    for (const [key, nested] of Object.entries(value)) {
      if (/^(accessToken|refreshToken|idToken|token|password|secret|clientSecret|authorization|claims|credential)$/i.test(key))
        failure('journal_unsafe_payload', 'Credentials and claims must never enter transition state.')
      assertNoCredentials(nested)
    }
}

/**
 * The deployment journal and application transition records share the selected
 * SQL database. Leases and conditional versions fence every host/process.
 */
  const rowValue = (row, key) => row?.[key] ?? row?.[key[0].toLowerCase() + key.slice(1)]
  function parseCandidate(text) {
    const parsed = typeof text === 'string' ? JSON.parse(text) : text
    return Object.fromEntries(Object.entries(parsed).map(([key, value]) => [key[0].toLowerCase() + key.slice(1), value]))
  }
  async function sqlQuery(pool, text, values = {}) {
    return queryAdministrationSql(pool, text, values)
  }

  /** Link an existing SQL transition under the journal fence; no grant/authority change. */
  export async function mirrorTransitionJournal(pool, journal) {
    for (const pending of journal.snapshot().transition.operations.filter(item =>
      item.operation === 'sql-transition-mirror' && item.result === 'pending')) {
      await journal.reconcilePending(pending.id, async () => {
        const row = (await sqlQuery(pool, 'SELECT * FROM talentmatch.AdministrationTransitions WHERE Id=@id',
          { id: journal.snapshot().transition.id })).recordset[0]
        return { transitionId: rowValue(row, 'Id'), fencingToken: Number(rowValue(row, 'FencingToken')) }
      }, async (intent, actual) => actual.transitionId !== journal.snapshot().transition.id ? 'ambiguous'
        : actual.fencingToken === intent.fence ? 'applied' : actual.fencingToken < intent.fence ? 'not-applied' : 'ambiguous')
    }
    await journal.mirror(async snapshot => {
      const transition = snapshot.transition
      const row = (await sqlQuery(pool, `SELECT * FROM talentmatch.AdministrationTransitions WHERE Id=@id`,
        { id: transition.id })).recordset[0]
      if (rowValue(row, 'SupersededByTransitionId'))
        failure('transition_fence_conflict', 'The SQL candidate is superseded; its fence cannot be mirrored again.')
      if (!row || rowValue(row, 'DesiredFingerprint') !== transition.desiredFingerprint
        || hash(parseCandidate(rowValue(row, 'CandidateConfiguration'))) !== hash(parseCandidate(transition.candidateConfiguration)))
        failure('journal_mirror_incomplete', 'SQL must first stage the same immutable candidate; no automatic replacement.')
      await journal.assertLease()
      const updated = await sqlQuery(pool, `UPDATE talentmatch.AdministrationTransitions SET
        LeaseOwner=@owner,LeaseExpiresAt=@expires,FencingToken=@fence,UpdatedAt=SYSUTCDATETIME()
        WHERE Id=@id AND (FencingToken<@fence OR (FencingToken=@fence AND LeaseOwner=@owner));`, {
        id: transition.id, owner: snapshot.owner, expires: new Date(snapshot.leaseExpiresAt),
        fence: snapshot.fencingToken,
      })
      if (updated.rowsAffected?.[0] !== 1) failure('journal_mirror_incomplete', 'SQL transition is owned by a different active fence.')
      const actual = (await sqlQuery(pool, 'SELECT * FROM talentmatch.AdministrationTransitions WHERE Id=@id',
        { id: transition.id })).recordset[0]
      if (rowValue(actual, 'LeaseOwner') !== snapshot.owner || Number(rowValue(actual, 'FencingToken')) !== snapshot.fencingToken)
        failure('journal_mirror_incomplete', 'SQL mirror read-back changed; safely paused.')
      return { transitionId: transition.id, fencingToken: snapshot.fencingToken, stateHash: hash(snapshot),
        phase: rowValue(actual, 'Phase') }
    })
  }

/** Atomic repository handoff, then durable pointer activation. Neither side
 * invents completion or copies receipts. Every crash window is read back. */
export async function coordinateRollbackSupersession({ pool, repository, journal, now = () => new Date(), reconcileAbandoned }) {
  const pending = journal.snapshot().pendingSupersession
  if (!pending) return
  await journal.assertLease()
  const state = journal.snapshot(), from = pending.from, to = pending.to
  const readLink = async () => ({ previous: await repository.getTransition(from.id),
    replacement: await repository.getTransition(to.id) })
  const linked = value => value.previous?.supersededByTransitionId === to.id
    && value.previous.phase === 'failed' && value.previous.desiredFingerprint === from.desiredFingerprint
    && value.previous.candidateVersion === from.candidateVersion
    && hash(value.previous.candidateConfiguration) === hash(state.transition.candidateConfiguration)
    && value.replacement?.supersedesTransitionId === from.id
    && value.replacement.id === to.id
    && hash(value.replacement.candidateConfiguration) === hash(to.candidateConfiguration)
  for (const intent of journal.snapshot().transition.operations.filter(item =>
    item.operation === 'transition.supersede' && item.result === 'pending')) {
    await journal.reconcilePending(intent.id, readLink, async (_intent, actual) => linked(actual) ? 'applied'
      : actual.previous && !actual.previous.supersededByTransitionId && !actual.replacement ? 'not-applied' : 'ambiguous')
  }
  let link = await readLink()
  if (!link.replacement) {
    // Failed before the first DB mirror: create only its historic descriptor,
    // then fail/fence it. No seed, grant, SQL designation or authority changes.
    if (!link.previous) {
      const old = state.transition, descriptor = parseCandidate(old.candidateConfiguration)
      const committed = await repository.getCommitted(descriptor)
      await repository.stage({ id: old.id, targetKey: state.targetKey, desiredFingerprint: old.desiredFingerprint,
        priorConfiguration: committed ?? null, candidateConfiguration: descriptor, phase: 'preflight',
        committedVersion: descriptor.authorityVersion - 1, candidateVersion: descriptor.authorityVersion,
        leaseOwner: state.owner, leaseExpiresAt: new Date(state.leaseExpiresAt).toISOString(),
        fencingToken: journal.fencingToken, externalOperations: [], priorSqlAdministrator: null,
        grantInventory: old.beforeImages, startedAt: new Date(old.startedAt).toISOString(), updatedAt: now().toISOString(),
        actorId: state.owner, correlationId: old.id, failureCode: old.failureCode ?? null }, now)
    }
    await mirrorTransitionJournal(pool, journal)
    let previous = await repository.getTransition(from.id)
    const lease = { transitionId: from.id, owner: state.owner, fencingToken: journal.fencingToken }
    if (previous.phase !== 'failed') {
      await repository.checkpoint(lease, 'failed', previous.externalOperations, now)
      previous = await repository.getTransition(from.id)
    }
    if (reconcileAbandoned) await reconcileAbandoned()
    if (journal.snapshot().transition.operations.some(item => item.result === 'pending'
      && !['transition.supersede', 'supersession.replacement-lease'].includes(item.operation)))
      failure('operation_reconciliation_required', 'Read back every abandoned external intent before handing off its target.')
    const committed = await repository.getCommitted(to.candidateConfiguration)
    const time = now().toISOString()
    const candidate = { id: to.id, targetKey: state.targetKey, desiredFingerprint: to.desiredFingerprint,
      priorConfiguration: committed ?? null, candidateConfiguration: to.candidateConfiguration, phase: 'preflight',
      committedVersion: committed?.authorityVersion ?? 0, candidateVersion: to.candidateConfiguration.authorityVersion,
      leaseOwner: state.owner, leaseExpiresAt: new Date(journal.snapshot().leaseExpiresAt).toISOString(),
      fencingToken: journal.fencingToken, externalOperations: [], priorSqlAdministrator: previous.priorSqlAdministrator,
      grantInventory: [], startedAt: time, updatedAt: time, actorId: state.owner, correlationId: to.id,
      failureCode: null, supersedesTransitionId: from.id }
    await recoverableAdministrationEffect(journal, 'transition.supersede', readLink, linked,
      () => repository.stage(candidate, now, { kind: 'explicit_rollback', lease,
        expectedFingerprint: from.desiredFingerprint, expectedCandidateVersion: from.candidateVersion,
        abandonedFencingToken: pending.abandonedFencingToken }))
    link = await readLink()
  }
  if (!linked(link)) failure('journal_candidate_conflict', 'A different SQL handoff exists; no candidate is overwritten.')
  // SQL committed before a crash/Blob replacement: acknowledge the higher
  // current target fence on the replacement only; the old owner stays terminal.
  for (const intent of journal.snapshot().transition.operations.filter(item =>
    item.operation === 'supersession.replacement-lease' && item.result === 'pending')) {
    await journal.reconcilePending(intent.id, async () => await repository.getTransition(to.id),
      async (item, row) => row?.supersedesTransitionId === from.id && row.fencingToken === item.fence ? 'applied'
        : hash(row) === item.beforeHash ? 'not-applied' : 'ambiguous')
  }
  await recoverableAdministrationEffect(journal, 'supersession.replacement-lease',
    async () => await repository.getTransition(to.id),
    row => row?.fencingToken === journal.fencingToken && row.leaseOwner === state.owner
      && Date.parse(row.leaseExpiresAt) > now().getTime(),
    async () => {
      await journal.assertLease()
      const result = await sqlQuery(pool, `UPDATE talentmatch.AdministrationTransitions SET
        FencingToken=@fence,LeaseOwner=@owner,LeaseExpiresAt=@expires,UpdatedAt=@now
        WHERE Id=@id AND SupersedesTransitionId=@old AND SupersededByTransitionId IS NULL
          AND Phase='rollback_pending' AND FencingToken<@fence`, { id: to.id, old: from.id,
        fence: journal.fencingToken, owner: state.owner, expires: new Date(journal.snapshot().leaseExpiresAt),
        now: now() })
      if (result.rowsAffected?.[0] !== 1) failure('transition_fence_conflict', 'Replacement lease changed during handoff reconciliation.')
    })
  await journal.activateSupersession(readLink)
}

  /**
   * Fresh human credential/connection + persisted receipts from every included API.
   * API bodies contain just the transition handle/version; no SQL result or actor fields.
   * No production promotion happens here; a missing/expired proof safely remains incomplete.
   */
  export async function coordinateMemberVerification(options, adapters = {}) {
    const { journal, tenantId, objectId: actor, apiTargets } = options
    const run = adapters.run ?? azureCliJson, http = adapters.fetch ?? fetch, now = adapters.now ?? Date.now
    const bootstrap = adapters.bootstrap ?? (await import('./bootstrap-sql-entra-users.mjs')).runSqlBootstrap
    await journal.assertLease()
    const snapshot = journal.snapshot(), transition = snapshot.transition
    const candidate = parseCandidate(transition.candidateConfiguration)
    const physical = transition.physicalSqlTarget
    const principal = candidate.mode === 'group' ? candidate.groupObjectId : candidate.legacyIndividualObjectId
    if (!physical || physical.subscriptionId !== options.subscriptionId || physical.resourceGroup !== options.sqlTarget?.resourceGroup
      || physical.serverName !== options.sqlTarget?.serverName || physical.databaseName !== options.database
      || physical.serverFqdn !== options.server
      || candidate.tenantId !== tenantId || !actor || candidate.mode === 'individual' && actor !== principal
      || !candidate.verificationRuntimes || !candidate.capabilityInventoryVersion
      || !Array.isArray(apiTargets) || !apiTargets.length
      || new Set(apiTargets.map(api => api.stack)).size !== apiTargets.length
      || Object.keys(candidate.verificationRuntimes).length !== apiTargets.length
      || apiTargets.some(api => !['stack-a', 'stack-b'].includes(api.stack)
        || !candidate.verificationRuntimes[api.stack] || !api.scope || !api.audience
        || new URL(api.url).protocol !== 'https:' || new URL(api.url).username || new URL(api.url).password))
      failure('verification_incomplete', 'Select the exact candidate actor and every included trusted API target.')
    const collectedAt = now()
    const principalProof = await validateAdministrationPrincipal({
      graph: (url, init) => run(['rest', '--method', init.method, '--url', url, '--output', 'json']),
      groupObjectId: candidate.mode === 'group' ? principal : '', individualObjectId: candidate.mode === 'individual' ? principal : '',
      now,
    })
    if (!principalProof.users.some(user => user.id === actor)) failure('principal_ineligible', 'Verifier does not match the candidate.')
    let probeIntent, probeBefore
    const result = await bootstrap({ ...options, purpose: 'human', mode: 'check',
      groupObjectId: candidate.mode === 'group' ? principal : '',
      beforeBootstrapProbe: async (pool, probe) => {
        for (const pending of journal.snapshot().transition.operations.filter(item =>
          item.operation === 'verify-sql-bootstrap-probe' && item.result === 'pending')) {
          await journal.reconcilePending(pending.id, async item => {
            if (!/^__AdministrationVerification_[0-9a-f]{32}$/.test(item.before.probe))
              failure('verification_incomplete', 'An interrupted bootstrap probe has an invalid immutable identifier.')
            const row = (await sqlQuery(pool, "SELECT CASE WHEN OBJECT_ID(@probe,'U') IS NULL THEN 0 ELSE 1 END AS ProbeExists",
              { probe: `talentmatch.${item.before.probe}` })).recordset[0]
            return Number(row?.ProbeExists)
          }, async (_item, exists) => exists === 0 ? 'not-applied' : 'ambiguous')
        }
        probeBefore = { probe, memberObjectId: actor, sqlTargetKey: candidate.sqlTargetKey }
        probeIntent = await journal.recordIntent({ operation: 'verify-sql-bootstrap-probe', before: probeBefore, beforeHash: hash(probeBefore) })
        await journal.assertLease()
      },
      afterBootstrapProbe: async probe => {
        const after = { probe, rollbackReadBack: 'absent', memberObjectId: actor }
        await journal.checkpoint({ operation: 'verify-sql-bootstrap-probe', intent: probeIntent,
          beforeHash: hash(probeBefore), after, afterHash: hash(after) })
      },
      verifyTransition: async pool => {
        await mirrorTransitionJournal(pool, journal)
        const current = (await sqlQuery(pool, 'SELECT * FROM talentmatch.AdministrationTransitions WHERE Id=@id',
          { id: transition.id })).recordset[0]
        const committedPhase = ['authority_committed', 'retiring', 'complete', 'rolled_back'].includes(rowValue(current, 'Phase'))
        const committed = committedPhase ? (await sqlQuery(pool, `SELECT * FROM talentmatch.SystemAdministrationConfigurations
          WHERE CommittedTransitionId=@transition AND AuthorityVersion=@version AND TenantId=@tenant AND SqlTargetKey=@target`,
        { transition: transition.id, version: candidate.authorityVersion, tenant: candidate.tenantId, target: candidate.sqlTargetKey })).recordset[0] : null
        if (!current || !['sql_switched', 'replacement_verified'].includes(rowValue(current, 'Phase')) && !committed
          || rowValue(current, 'LeaseOwner') !== snapshot.owner
          || Number(rowValue(current, 'FencingToken')) !== journal.fencingToken)
          failure('verification_incomplete', 'The current candidate is not ready for member verification.')
        for (const pending of journal.snapshot().transition.operations.filter(item =>
          /^(verify-application:|verify-self-sql-receipt)/.test(item.operation) && item.result === 'pending')) {
          const stack = pending.operation.startsWith('verify-application:') ? pending.operation.split(':')[1] : 'sql'
          await journal.reconcilePending(pending.id, async () => {
            const row = (await sqlQuery(pool, `SELECT TOP (1) * FROM talentmatch.VerificationReceipts
              WHERE TransitionId=@transition AND CandidateVersion=@version AND MemberObjectId=@actor AND Stack=@stack
              ORDER BY VerifiedAt DESC`, { transition: transition.id, version: candidate.authorityVersion, actor, stack })).recordset[0]
            return row ? { receiptId: rowValue(row, 'Id'), mode: rowValue(row, 'Mode'),
              principalObjectId: rowValue(row, 'PrincipalObjectId'), stack } : null
          }, async (_intent, actual) => !actual ? 'not-applied'
            : actual.mode === candidate.mode && actual.principalObjectId === principal ? 'applied' : 'ambiguous')
        }
        const receipts = []
        if (committedPhase) {
          for (const event of await readCommittedApplicationReadbacks({ pool, journal, actor, now })) {
            const receipt = { ...event, receiptId: event.auditEventId, transitionId: transition.id,
              candidateVersion: candidate.authorityVersion, memberObjectId: actor, productionAuthorityGranted: false,
              evidenceKind: 'committed-readback' }
            await fencedEffect(journal, `verify-application:${event.stack}`, { auditEventId: event.auditEventId },
              async () => {}, async () => receipt)
            receipts.push(receipt)
          }
        }
        for (const api of committedPhase ? [] : apiTargets) {
          await journal.assertLease()
          const before = { transitionId: transition.id, candidateVersion: candidate.authorityVersion, actor, stack: api.stack }
          const intent = await journal.recordIntent({ operation: `verify-application:${api.stack}`, before, beforeHash: hash(before) })
          let receipt
          if (adapters.getApplicationToken) {
            // A member's own registered application session, never Azure CLI's
            // unregistered OAuth client or another actor's cached bearer.
            const token = await adapters.getApplicationToken(api)
            let claims
            try { claims = JSON.parse(Buffer.from(token.accessToken.split('.')[1], 'base64url').toString('utf8')) }
            catch { failure('verification_identity_mismatch', 'The fresh application-session token identity is unreadable.') }
            if (claims.tid !== tenantId || claims.oid !== actor || claims.aud !== api.audience
              || !Number.isFinite(claims.exp) || claims.exp * 1000 <= now() || token.tenant !== tenantId)
              failure('verification_identity_mismatch', 'The application session does not belong to this self verifier/target.')
            await mirrorTransitionJournal(pool, journal)
            const response = await http(new URL('/api/auth/admin-transition/verify', api.url), {
              method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30_000),
              headers: { Authorization: `Bearer ${token.accessToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ transitionId: transition.id, candidateVersion: candidate.authorityVersion }) })
            if (response.status !== 201) failure('verification_incomplete', 'Candidate API denied; refresh the member-session proof before resume.')
            receipt = await response.json()
          } else {
            const row = (await sqlQuery(pool, `SELECT TOP (1) * FROM talentmatch.VerificationReceipts
              WHERE TransitionId=@transition AND CandidateVersion=@version AND MemberObjectId=@actor AND Stack=@stack
              ORDER BY VerifiedAt DESC`, { transition: transition.id, version: candidate.authorityVersion, actor, stack: api.stack })).recordset[0]
            if (!row) failure('verification_incomplete', 'Use each member-owned registered application session to POST the candidate ID/version, then resume verify-member; no API bearer is saved or borrowed.')
            receipt = receiptProjection(row)
          }
          if (receipt.productionAuthorityGranted !== false || receipt.transitionId !== transition.id
            || receipt.candidateVersion !== candidate.authorityVersion || receipt.memberObjectId !== actor
            || receipt.stack !== api.stack || receipt.runtimeVersion !== candidate.verificationRuntimes[api.stack]
            || receipt.capabilityInventoryVersion !== candidate.capabilityInventoryVersion
            || !uuid.test(receipt.receiptId) || !uuid.test(receipt.correlationId)
            || Date.parse(receipt.expiresAt) <= now())
            failure('verification_incomplete', 'API returned an incompatible candidate receipt.')
          // A response alone is insufficient: require its durable candidate-bound row.
          const saved = (await sqlQuery(pool, `SELECT * FROM talentmatch.VerificationReceipts WHERE Id=@id`,
            { id: receipt.receiptId })).recordset[0]
          if (!saved || rowValue(saved, 'TransitionId') !== transition.id
            || Number(rowValue(saved, 'CandidateVersion')) !== candidate.authorityVersion
            || rowValue(saved, 'Mode') !== candidate.mode || rowValue(saved, 'PrincipalObjectId') !== principal
            || rowValue(saved, 'TenantId') !== tenantId || rowValue(saved, 'MemberObjectId') !== actor
            || rowValue(saved, 'Stack') !== api.stack || rowValue(saved, 'RuntimeVersion') !== receipt.runtimeVersion
            || rowValue(saved, 'CapabilityInventoryVersion') !== candidate.capabilityInventoryVersion
            || !rowValue(saved, 'CapabilityInventoryPassed') || rowValue(saved, 'SqlBootstrapPassed')
            || new Date(rowValue(saved, 'ExpiresAt')).getTime() <= now())
            failure('verification_incomplete', 'Persisted API proof does not match; no SQL receipt or readiness.')
          await journal.checkpoint({ operation: `verify-application:${api.stack}`, intent, beforeHash: hash(before),
            after: receipt, afterHash: hash(receipt) })
          receipts.push(receipt)
        }
        const expiresAt = Math.min(principalProof.expiresAt, ...receipts.map(receipt => Date.parse(receipt.expiresAt)))
        if (expiresAt <= now()) failure('verification_incomplete', 'Proof expired during all-stack verification; resume with fresh self proof.')
        await journal.assertLease()
        const receiptId = randomUUID(), auditId = randomUUID(), correlationId = randomUUID()
        const before = { transitionId: transition.id, actor, stack: 'sql', receiptId }
        const intent = await journal.recordIntent({ operation: 'verify-self-sql-receipt', before, beforeHash: hash(before) })
        await journal.assertLease()
        // The INSERT is fenced and current-user checked in SQL; no caller SQL booleans.
        const persisted = await sqlQuery(pool, `
  SET XACT_ABORT ON;
  BEGIN TRANSACTION;
  IF EXISTS (SELECT 1 FROM talentmatch.AdministrationTransitions WITH (UPDLOCK,HOLDLOCK)
   WHERE Id=@transition AND FencingToken=@fence AND LeaseOwner=@owner AND LeaseExpiresAt>SYSUTCDATETIME()
   AND CandidateVersion=@version AND (Phase IN ('sql_switched','replacement_verified')
    OR (Phase IN ('authority_committed','retiring','complete','rolled_back') AND EXISTS
     (SELECT 1 FROM talentmatch.SystemAdministrationConfigurations WHERE CommittedTransitionId=@transition
      AND AuthorityVersion=@version AND TenantId=@tenant AND SqlTargetKey=@target))))
   AND EXISTS (SELECT 1 FROM talentmatch.Users WITH (UPDLOCK,HOLDLOCK)
   WHERE AuthenticationProvider='entra' AND EntraTenantId=@tenant AND EntraObjectId=@actor AND IsActive=1)
  BEGIN
   INSERT INTO talentmatch.ProcessingEvents(Id,Actor,Action,EntityType,EntityId,DetailsJson,Timestamp,CorrelationId)
   VALUES(@audit,@actor,'auth.admin.transition.checkpoint','Administration',@transition,@details,SYSUTCDATETIME(),@correlation);
   INSERT INTO talentmatch.VerificationReceipts(Id,TransitionId,CandidateVersion,Mode,PrincipalObjectId,TenantId,MemberObjectId,
   CollectionStartedAt,CollectedAt,EvidenceExpiresAt,Complete,CompositionValidated,AccountEnabled,UserType,IsActive,
   Stack,RuntimeVersion,CapabilityInventoryVersion,CapabilityInventoryPassed,SqlTargetKey,SqlAdministratorObjectId,SqlBootstrapPassed,
   VerifiedAt,ExpiresAt,AuditEventId,CorrelationId)
   VALUES(@id,@transition,@version,@mode,@principal,@tenant,@actor,@started,@collected,@expires,1,1,1,'Member',1,
   'sql','human-cli-fresh-sql-v1',@inventory,1,@target,@principal,1,@verified,@expires,@audit,@correlation);
   SELECT @id AS ReceiptId;
  END
  COMMIT;`, { id: receiptId, transition: transition.id, version: candidate.authorityVersion, fence: journal.fencingToken,
          owner: snapshot.owner, mode: candidate.mode, principal, tenant: tenantId, actor, target: candidate.sqlTargetKey,
          started: new Date(collectedAt), collected: new Date(principalProof.collectedAt), expires: new Date(expiresAt), verified: new Date(now()),
          inventory: candidate.capabilityInventoryVersion, audit: auditId, correlation: correlationId,
          details: JSON.stringify({ transitionId: transition.id, principalObjectId: principal, memberObjectId: actor,
            result: 'partial', sqlBootstrapPassed: true }) })
        if (persisted.recordset?.[0]?.ReceiptId !== receiptId) failure('verification_incomplete', 'SQL proof was not persisted under the current fence.')
        const actual = (await sqlQuery(pool, 'SELECT * FROM talentmatch.VerificationReceipts WHERE Id=@id', { id: receiptId })).recordset[0]
        if (rowValue(actual, 'Stack') !== 'sql' || rowValue(actual, 'MemberObjectId') !== actor)
          failure('verification_incomplete', 'SQL receipt read-back is incomplete; reconcile before retry.')
        const after = { receiptId, stack: 'sql', memberObjectId: actor, expiresAt: new Date(expiresAt).toISOString() }
        await journal.checkpoint({ operation: 'verify-self-sql-receipt', intent, beforeHash: hash(before), after, afterHash: hash(after) })
        await journal.update(transition => { transition.receipts = [...receipts, { receiptId, stack: 'sql',
          memberObjectId: actor, expiresAt: new Date(expiresAt).toISOString() }]; transition.incomplete = true })
        return { transitionId: transition.id, receiptIds: [...receipts.map(receipt => receipt.receiptId), receiptId],
          expiresAt: new Date(expiresAt).toISOString(), productionAuthorityGranted: false, ready: false }
      },
    }, { run, ...(adapters.connect ? { connect: adapters.connect } : {}) })
    if (!result.verificationResult) failure('verification_incomplete', 'Fresh human SQL and every API receipt remain required.')
    return result.verificationResult
  }
function administrationSqlTarget(env) {
  return { subscriptionId: env.AZURE_SUBSCRIPTION_ID, resourceGroup: env.SQL_RG,
    serverName: env.SQL_SERVER_NAME, databaseName: env.SQL_DATABASE_NAME,
    serverFqdn: env.SQL_SERVER_FQDN || `${env.SQL_SERVER_NAME}.database.windows.net` }
}

async function openJournalSqlPool({ physicalSqlTarget: target, tenantId, owner }, adapters) {
  const run = adapters.run ?? azureCliJsonAsync
  const account = await run(['account', 'show', '--output', 'json'])
  if (account.tenantId !== tenantId || account.id !== target.subscriptionId || account.user?.type?.toLowerCase() !== 'user')
    failure('azure_context_mismatch', 'The SQL journal requires the approved interactive CLI tenant and subscription.')
  const token = await run(['account', 'get-access-token', '--subscription', target.subscriptionId,
    '--resource', 'https://database.windows.net/', '--output', 'json'])
  let claims
  try { claims = JSON.parse(Buffer.from(token.accessToken.split('.')[1], 'base64url').toString('utf8')) }
  catch { failure('sql_journal_access_required', 'SQL journal token identity is unreadable; no connection was opened.') }
  if (token.tenant !== tenantId || claims.tid !== tenantId || claims.oid !== owner
    || claims.aud !== 'https://database.windows.net/' || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now())
    failure('sql_journal_access_required', 'SQL journal token tenant, operator, audience or expiry does not match.')
  let connect = adapters.connect
  if (!connect) {
    const { default: sql } = await import('mssql')
    connect = config => new sql.ConnectionPool(config).connect()
  }
  try {
    return await withAdministrationDeadline('SQL journal connection', () => connect({ server: target.serverFqdn, database: target.databaseName,
      connectionTimeout: 90_000, requestTimeout: 180_000,
      options: { encrypt: true, trustServerCertificate: false },
      authentication: { type: 'azure-active-directory-access-token', options: { token: token.accessToken } } }),
    { timeoutMs: 95_000, code: 'sql_operation_timeout' })
  } catch (error) {
    if (['ETIMEOUT', 'ESOCKET'].includes(error.code))
      failure('sql_network_required', 'The SQL journal requires an approved network path to the selected database.')
    if (error.code === 'ELOGIN')
      failure('sql_journal_access_required', 'The operator needs SQL journal access throughout the administration transition.')
    throw error
  }
}

export async function openTransitionJournal(options, adapters = {}) {
  const { targetKey, tenantId, owner, desiredFingerprint } = options
  let { transitionId, candidateConfiguration } = options
  if (!targetKey || targetKey.length > 2000 || !tenantId || !owner || !transitionId
    || (!options.resumeOnly && (!desiredFingerprint || !candidateConfiguration)))
    failure('durable_state_required', 'An immutable SQL journal target, operator and transition are required.')
  assertNoCredentials(candidateConfiguration)
  let ownedPool
  let store = adapters.store
  if (!store) {
    const physical = options.physicalSqlTarget
    if (!physical?.serverName || !physical.databaseName
      || physical.serverFqdn?.toLowerCase() !== `${physical.serverName}.database.windows.net`.toLowerCase())
      failure('configuration_invalid', 'The SQL journal requires the selected SQL server and database, not a Blob URL or local path.')
    const pool = options.pool ?? (ownedPool = await openJournalSqlPool(options, adapters))
    try {
      await assertSqlTargetConnection(pool, physical)
      store = createSqlJournalStore({ pool, targetKey, tenantId, runtimeClientIds: options.runtimeClientIds })
    }
    catch (error) { if (ownedPool) await closeAdministrationPool(ownedPool); throw error }
  }
  const now = adapters.now ?? Date.now
  const empty = { schemaVersion: 1, targetKey, tenantId, fencingToken: 0, owner: null, transition: null, history: [] }
  const initial = JSON.stringify(empty)
  let acquired = false
  let version, state, closed = false, leaseExpiresAt, heartbeat, heartbeatFailure
  const read = async () => {
    const response = await withAdministrationDeadline('SQL journal read', () => store.read(), { timeoutMs: 30_000, code: 'sql_operation_timeout' })
    version = response.version
    return JSON.parse(response.text)
  }
  const write = async next => {
    assertNoCredentials(next)
    const response = await withAdministrationDeadline('SQL journal checkpoint', () => store.write(JSON.stringify(next), version),
      { timeoutMs: 30_000, code: 'sql_operation_timeout' })
    version = response.version
    state = next
  }
  try {
    await withAdministrationDeadline('SQL journal initialization', () => store.initialize(initial, options.resumeOnly === true))
    await withAdministrationDeadline('SQL journal lease acquisition', () => store.acquire(), { timeoutMs: 30_000, code: 'sql_operation_timeout' })
    acquired = true
    state = await read()
    if (state.schemaVersion !== 1 || state.targetKey !== targetKey || state.tenantId !== tenantId
      || !Number.isSafeInteger(state.fencingToken) || !Array.isArray(state.history)) failure('journal_target_conflict', 'Durable state target/schema is incompatible.')
    if (state.transition) assertJournalPhase(state.transition)
    const physical = state.transition?.physicalSqlTarget ?? state.history.find(item => item.physicalSqlTarget)?.physicalSqlTarget
    if (physical && options.physicalSqlTarget && hash(physical) !== hash(options.physicalSqlTarget))
      failure('journal_target_conflict', 'A durable target cannot be reused for another physical SQL server/database.')
    if (options.startNewDeployment && state.transition && ['complete', 'rolled_back'].includes(state.transition.phase)) {
      state = { ...state, history: [...state.history, state.transition], transition: null }
    }
    if (options.resumeDesired && state.transition?.desiredFingerprint === desiredFingerprint) {
      if (state.pendingSupersession) failure('journal_candidate_conflict', 'An explicitly selected rollback is reserved; the abandoned candidate cannot resume.')
      transitionId = state.transition.id
      candidateConfiguration = state.transition.candidateConfiguration
    } else if (options.resumeDesired && state.pendingSupersession) {
      if (state.pendingSupersession.to.desiredFingerprint !== desiredFingerprint)
        failure('journal_candidate_conflict', 'Resume the exact explicitly selected rollback handoff.')
      transitionId = state.transition.id
      candidateConfiguration = state.transition.candidateConfiguration
    } else if (options.resumeDesired && state.transition && ['complete', 'rolled_back'].includes(state.transition.phase)) {
      // Completed history is retained, never overwritten by a new selected
      // transition (including explicit rollback to an older principal).
      state = { ...state, history: [...state.history, state.transition], transition: null }
    } else if (options.resumeDesired && options.explicitRollback && state.transition?.incomplete
      && !['complete', 'rolled_back'].includes(state.transition.phase)) {
      const old = state.transition, selected = parseCandidate(candidateConfiguration), previous = parseCandidate(old.candidateConfiguration)
      const selectedId = selected.groupObjectId ?? selected.legacyIndividualObjectId
      const knownGroups = [old.priorConfiguration, ...state.history.map(item => item.candidateConfiguration)]
        .filter(Boolean).map(parseCandidate).filter(item => item.mode === 'group').map(item => item.groupObjectId)
      if (!['group', 'individual'].includes(selected.mode) || !selectedId
        || selected.tenantId !== previous.tenantId || selected.sqlTargetKey !== previous.sqlTargetKey
        || selected.environmentKey !== previous.environmentKey
        || selected.mode === previous.mode && selectedId === (previous.groupObjectId ?? previous.legacyIndividualObjectId)
        || selected.mode === 'group' && !knownGroups.includes(selectedId)
        || options.physicalSqlTarget && hash(old.physicalSqlTarget) !== hash(options.physicalSqlTarget))
        failure('journal_candidate_conflict', 'Explicit rollback must select a previous group or exact individual on the same immutable target.')
      selected.authorityVersion = Math.max(selected.authorityVersion, previous.authorityVersion + 1)
      state.pendingSupersession = {
        kind: 'explicit_rollback', abandonedFencingToken: state.fencingToken,
        from: { id: old.id, desiredFingerprint: old.desiredFingerprint, candidateVersion: previous.authorityVersion },
        to: { id: transitionId, desiredFingerprint, candidateConfiguration: selected,
          priorConfiguration: options.priorConfiguration ?? null, physicalSqlTarget: old.physicalSqlTarget,
          requestedBy: owner, requestedAt: now() },
      }
      old.failedPhase ??= old.phase
      old.failureCode ??= 'explicit_rollback_selected'
      old.phase = 'failed'
      transitionId = old.id
      candidateConfiguration = old.candidateConfiguration
    }
    if (state.pendingSupersession && !options.resumeDesired)
      failure('journal_candidate_conflict', 'Only the explicitly selected rollback may own the reserved handoff.')
    if (options.resumeOnly && !state.transition) failure('journal_candidate_conflict', 'No pending transition exists.')
    if (options.resumeOnly && state.pendingSupersession)
      failure('journal_candidate_conflict', 'Complete the reserved rollback handoff before any member proof or classification.')
    if (state.transition && (state.transition.id !== transitionId
      || (!state.pendingSupersession && desiredFingerprint && state.transition.desiredFingerprint !== desiredFingerprint)
      || (candidateConfiguration && hash(state.transition.candidateConfiguration) !== hash(candidateConfiguration))))
      failure('journal_candidate_conflict', 'Resume the exact recorded transition; never overwrite a pending candidate.')
    if (state.pendingSupersession) {
      if (typeof options.readCommitted !== 'function')
        failure('journal_phase_invalid', 'Rollback handoff requires an authoritative committed-state read before reservation.')
      const old = state.transition, candidate = parseCandidate(old.candidateConfiguration)
      const actual = await options.readCommitted()
      const declaredCommitted = ['authority_committed', 'retiring', 'complete', 'rolled_back'].includes(old.failedPhase)
        || old.operations.some(operation => operation.operation === 'authority.cas' && operation.result === 'verified')
      if ((declaredCommitted || actual?.committedTransitionId === old.id)
        && !committedMatchesCandidate(actual, candidate, old.id))
        failure('journal_phase_invalid', 'The abandoned transition does not match the actual committed authority; no rollback handoff is reserved.')
    }
    const fence = state.fencingToken + 1
    if (!Number.isSafeInteger(fence)) failure('transition_fence_conflict', 'Target fencing counter is exhausted; no effect is permitted.')
    leaseExpiresAt = now() + 55_000
    await write({ ...state, fencingToken: fence, owner, leaseExpiresAt,
      transition: state.transition ?? { id: transitionId, desiredFingerprint, candidateConfiguration, phase: 'preflight',
        priorConfiguration: options.priorConfiguration ?? null,
        physicalSqlTarget: options.physicalSqlTarget ?? null,
        operations: [], beforeImages: [], provenance: [], receipts: [], incomplete: true, startedAt: now() } })
    const assertLease = async () => {
      if (heartbeatFailure) throw heartbeatFailure
      if (closed || now() >= leaseExpiresAt) failure('transition_fence_expired', 'Transition lease expired; stop and reconcile actual state under a new fence.')
      await withAdministrationDeadline('SQL journal lease renewal', () => store.renew(), { timeoutMs: 20_000, code: 'sql_operation_timeout' })
      const current = await read()
      if (current.owner !== owner || current.fencingToken !== fence || current.transition?.id !== transitionId)
        failure('transition_fence_conflict', 'A different operator owns this transition.')
      state = current
      leaseExpiresAt = now() + 55_000
    }
    const update = async mutate => {
      await assertLease()
      const next = structuredClone(state)
      mutate(next.transition)
      const old = state.transition, changed = next.transition
      if (old.id !== changed.id || old.desiredFingerprint !== changed.desiredFingerprint
        || hash(old.candidateConfiguration) !== hash(changed.candidateConfiguration)
        || hash(old.physicalSqlTarget) !== hash(changed.physicalSqlTarget)
        || Object.hasOwn(old, 'priorSqlAdministrator') && hash(old.priorSqlAdministrator) !== hash(changed.priorSqlAdministrator)
        || ((old.inventoryCaptured || old.beforeImages.length) && hash(old.beforeImages) !== hash(changed.beforeImages))
        || (changed.grantObservations ?? []).length < (old.grantObservations ?? []).length
        || (old.grantObservations ?? []).some((item, index) => hash(item) !== hash(changed.grantObservations[index]))
        || changed.provenance.length < old.provenance.length
        || old.provenance.some((item, index) => hash(item) !== hash(changed.provenance[index]))
        || changed.operations.length < old.operations.length
        || old.operations.some((item, index) => {
          const updated = changed.operations[index]
          return !updated || ['id', 'operation', 'intentAt', 'fence', 'beforeHash', 'before'].some(key => hash(item[key]) !== hash(updated[key]))
            || item.result !== 'pending' && hash(item) !== hash(updated)
        }))
        failure('journal_immutable_state_conflict', 'Candidate, before-image, provenance and completed operations are immutable.')
      next.leaseExpiresAt = leaseExpiresAt
      next.updatedAt = now()
      await write(next)
    }
    const journal = {
      fencingToken: fence, assertLease,
      startHeartbeat() {
        if (heartbeat) return
        let renewing = false
        heartbeat = setInterval(async () => {
          if (renewing || closed || heartbeatFailure) return
          renewing = true
          try {
            await withAdministrationDeadline('SQL journal heartbeat', () => store.renew(), { timeoutMs: 20_000, code: 'sql_operation_timeout' })
            leaseExpiresAt = now() + 55_000
          } catch (error) { heartbeatFailure = error }
          finally { renewing = false }
        }, 15_000)
      },
      snapshot: () => structuredClone(state),
      async recordIntent({ operation, before, beforeHash }) {
        const id = randomUUID()
        await update(transition => {
          if (transition.operations.some(item => item.operation === operation && item.result === 'pending'))
            failure('operation_reconciliation_required', 'Read back the interrupted intent before any retry.')
          transition.operations.push({ id, operation, before, beforeHash, fence, intentAt: now(), result: 'pending' })
        })
        return id
      },
      async checkpoint({ intent, operation, beforeHash, after, afterHash }) {
        await update(transition => {
          const item = transition.operations.find(item => item.id === intent && item.operation === operation)
          if (!item || item.result !== 'pending' || item.beforeHash !== beforeHash || item.fence !== fence)
            failure('transition_fence_conflict', 'Intent is missing, changed or belongs to a stale fence.')
          Object.assign(item, { after, afterHash, result: 'verified', completedAt: now() })
        })
      },
      async reconcilePending(id, readActual, classify) {
        await assertLease()
        const item = state.transition.operations.find(item => item.id === id && item.result === 'pending')
        if (!item) failure('operation_reconciliation_required', 'No pending operation exists.')
        const actual = await readActual(structuredClone(item))
        const result = await classify(structuredClone(item), actual)
        if (!['applied', 'not-applied'].includes(result)) failure('external_readback_pending', 'Actual external state is ambiguous; safely paused.')
        await update(transition => {
          const current = transition.operations.find(operation => operation.id === id)
          Object.assign(current, { actual, reconciliation: result, reconciledFence: fence,
            result: result === 'applied' ? 'verified' : 'not-applied', afterHash: hash(actual), completedAt: now() })
        })
      },
      async mirror(mirrorToSql) {
        await assertLease()
        const before = { transitionId, fencingToken: fence }
        const intent = await journal.recordIntent({ operation: 'sql-transition-mirror', before, beforeHash: hash(before) })
        const snapshot = journal.snapshot()
        const link = await mirrorToSql(snapshot, { fencingToken: fence, stateHash: hash(snapshot) })
        if (!link || link.transitionId !== transitionId || link.fencingToken !== fence)
          failure('journal_mirror_incomplete', 'SQL journal mirror has not acknowledged this fence.')
        await journal.checkpoint({ operation: 'sql-transition-mirror', intent, beforeHash: hash(before), after: link, afterHash: hash(link) })
        await update(transition => { transition.sqlMirror = link })
      },
      async activateSupersession(readBack) {
        await assertLease()
        const pending = state.pendingSupersession
        if (!pending) failure('journal_candidate_conflict', 'No rollback handoff is reserved.')
        const { previous, replacement } = await readBack()
        const descriptor = pending.to
        const observedPrior = replacement?.priorConfiguration ? parseCandidate(replacement.priorConfiguration) : null
        if (previous?.id !== pending.from.id || previous.phase !== 'failed'
          || previous.supersededByTransitionId !== descriptor.id
          || replacement?.id !== descriptor.id || replacement.supersedesTransitionId !== previous.id
          || replacement.phase !== 'rollback_pending' || replacement.fencingToken !== fence
          || replacement.candidateVersion !== descriptor.candidateConfiguration.authorityVersion
          || replacement.committedVersion !== (observedPrior?.authorityVersion ?? 0)
          || replacement.candidateVersion <= replacement.committedVersion
          || replacement.leaseOwner !== owner || Date.parse(replacement.leaseExpiresAt) <= now()
          || hash(parseCandidate(replacement.candidateConfiguration)) !== hash(descriptor.candidateConfiguration)
          || replacement.targetKey !== targetKey)
          failure('external_readback_pending', 'SQL has not atomically acknowledged this exact fenced rollback.')
        const archived = { ...state.transition, phase: 'failed',
          supersededByTransitionId: descriptor.id, supersededAt: now() }
        const next = { ...state, pendingSupersession: null, history: [...state.history, archived],
          transition: { ...descriptor, requestedPriorConfiguration: descriptor.priorConfiguration,
            priorConfiguration: observedPrior ?? null, phase: 'rollback_pending', rollbackOfTransitionId: archived.id,
            supersedesTransitionId: archived.id, operations: [], beforeImages: [], provenance: [], receipts: [],
            incomplete: true, startedAt: descriptor.requestedAt } }
        await write(next)
        transitionId = descriptor.id
        return journal.snapshot()
      },
      update,
      async close() {
        if (heartbeat) clearInterval(heartbeat)
        if (!closed) {
          closed = true
          try {
            await withAdministrationDeadline('SQL journal lease release', () => store.release(),
              { timeoutMs: 30_000, code: 'sql_cleanup_timeout' })
          }
          finally { if (ownedPool) await closeAdministrationPool(ownedPool) }
        }
      },
    }
    return journal
  } catch (error) {
    try {
      if (acquired) await withAdministrationDeadline('SQL journal lease release', () => store.release(),
        { timeoutMs: 30_000, code: 'sql_cleanup_timeout' })
    }
    finally { if (ownedPool) await closeAdministrationPool(ownedPool) }
    throw error
  }
}

/** In-place registration/assignment reconciliation for reused registrations only. */
export async function reconcileEntraAdministration({ graph, configuration, mode = 'check', fence,
  allowPendingRuntimeConsent = false }) {
  if (!['check', 'prepare'].includes(mode)) failure('configuration_invalid', 'Only check or fenced prepare is supported here.')
  if (mode === 'prepare' && configuration.reuse !== true)
    failure('managed_registration_owned_by_terraform', 'Only Terraform may mutate managed registrations/bindings.')
  if (allowPendingRuntimeConsent && (mode !== 'check' || configuration.grantRuntimeReaderConsent !== true))
    failure('configuration_invalid', 'Pending runtime consent requires explicit deployment opt-in and read-only checking.')
  if (allowPendingRuntimeConsent)
    await validateRuntimeReaderIdentities({ graph, principalIds: configuration.runtimePrincipalIds,
      clientIds: configuration.runtimeClientIds })
  const principal = await validateAdministrationPrincipal({ graph, ...configuration })
  const resourceId = objectId(configuration.apiServicePrincipalObjectId)
  const roleId = objectId(configuration.adminAppRoleId)
  const resource = await graph(`https://graph.microsoft.com/v1.0/servicePrincipals/${resourceId}?$select=id,appId,appRoles,appRoleAssignmentRequired`, { method: 'GET' })
  const role = resource?.appRoles?.find(r => r.id === roleId && r.value === 'admin'
    && r.isEnabled === true && r.allowedMemberTypes?.includes('User'))
  if (resource?.id !== resourceId || resource.appId !== configuration.apiAppClientId || !role)
    failure('application_binding_invalid', 'The configured resource/role is not the enabled Admin role.')
  if (principal.mode === 'group' && configuration.groupAssignmentLicensed !== true)
    failure('group_assignment_license_required', 'Verify the separate group-based application assignment license prerequisite.')
  const runtimeConsent = await preflightRuntimeReaderPermissions({ graph, runtimePrincipalIds: configuration.runtimePrincipalIds,
    allowPending: allowPendingRuntimeConsent })
  const incomplete = runtimeConsent.ready ? [] : ['runtime_consent']
  const ensureAssignment = async (target, appRoleId, required) => {
    const path = `https://graph.microsoft.com/v1.0/servicePrincipals/${target}/appRoleAssignedTo`
    const read = () => completePages(graph, path)
    const before = await read()
    const type = principal.mode === 'group' ? 'Group' : 'User'
    const matches = rows => rows.filter(a => a.principalId === principal.objectId
      && a.principalType === type && a.resourceId === target && a.appRoleId === appRoleId)
    if (matches(before).length > 1) failure('application_binding_invalid', 'Ambiguous duplicate administration binding.')
    if (!required) return
    if (mode === 'check') {
      if (matches(before).length !== 1) incomplete.push('application_assignment')
      return
    }
    let createdId
    const after = await recoverableAdministrationEffect(fence, `entra.assignment.prepare:${target}:${principal.objectId}:${appRoleId}`,
      async () => {
        const rows = matches(await read())
        if (createdId && rows[0]?.id !== createdId) failure('grant_inventory_changed', 'Created assignment ID changed before read-back.')
        return rows
      }, rows => rows.length === 1,
      async () => {
        const created = await graph(path, { method: 'POST', body: { principalId: principal.objectId, resourceId: target, appRoleId } })
        if (!created?.id || created.principalId !== principal.objectId || created.resourceId !== target || created.appRoleId !== appRoleId)
          failure('external_readback_pending', 'Assignment creation did not acknowledge the exact principal/resource/role.')
        createdId = created.id
      },
    )
    if (after.length !== 1) failure('external_readback_pending', 'Assignment read-back is pending; directory replication may be delayed. No readiness or promotion.')
  }
  if (principal.mode === 'group') {
    const apps = await completePages(graph, `applications?$filter=appId eq '${objectId(configuration.apiAppClientId)}'&$select=id,groupMembershipClaims,optionalClaims`)
    if (apps.length !== 1) failure('application_binding_invalid', 'Exactly one existing API registration is required.')
    const app = apps[0]
    // Default ApplicationGroup values are immutable IDs. Remove only group-name/role formatting.
    const optionalClaims = Object.fromEntries(Object.entries(app.optionalClaims ?? {}).map(([kind, claims]) =>
      [kind, Array.isArray(claims) ? claims.map(c => c.name === 'groups' ? { ...c, additionalProperties: [] } : c) : claims]))
    const requiresPatch = app.groupMembershipClaims !== 'ApplicationGroup' || hash(optionalClaims) !== hash(app.optionalClaims ?? {})
    if (requiresPatch && mode === 'check') incomplete.push('application_group_claims')
    if (mode === 'prepare') {
      const path = `https://graph.microsoft.com/v1.0/applications/${objectId(app.id)}`
      const after = await recoverableAdministrationEffect(fence, `entra.claims.prepare:${app.id}`,
        () => graph(`${path}?$select=id,groupMembershipClaims,optionalClaims`, { method: 'GET' }),
        actual => actual?.groupMembershipClaims === 'ApplicationGroup' && hash(actual.optionalClaims ?? {}) === hash(optionalClaims),
        () => graph(path, { method: 'PATCH', body: { groupMembershipClaims: 'ApplicationGroup', optionalClaims } }))
      if (after.groupMembershipClaims !== 'ApplicationGroup' || hash(after.optionalClaims ?? {}) !== hash(optionalClaims))
        failure('external_readback_pending', 'Group claim read-back is incomplete; no readiness.')
    }
  }
  await ensureAssignment(resourceId, roleId, true)
  for (const clientId of configuration.clientIds ?? []) {
    const clients = await completePages(graph, `servicePrincipals?$filter=appId eq '${objectId(clientId)}'&$select=id,appId,appRoleAssignmentRequired`)
    if (clients.length !== 1 || clients[0].appId !== objectId(clientId) || typeof clients[0].appRoleAssignmentRequired !== 'boolean')
      failure('application_binding_invalid', 'Included client enterprise-app gate is unreadable.')
    await ensureAssignment(objectId(clients[0].id), '00000000-0000-0000-0000-000000000000', clients[0].appRoleAssignmentRequired)
  }
  return { principal, incomplete, runtimeConsent, componentConverged: incomplete.length === 0, productionReady: false }
}

export function sqlAdministratorPath({ subscriptionId, resourceGroup, serverName }) {
  for (const value of [subscriptionId, resourceGroup, serverName]) {
    if (typeof value !== 'string' || !value || /[/\\?#\r\n]/.test(value)) failure('configuration_invalid', 'Explicit SQL server coordinates are required.')
  }
  return `https://management.azure.com/subscriptions/${encodeURIComponent(subscriptionId)}/resourceGroups/${encodeURIComponent(resourceGroup)}/providers/Microsoft.Sql/servers/${encodeURIComponent(serverName)}/administrators/ActiveDirectory?api-version=2023-08-01`
}

export function preflightOperatorPermissions({ graphClaims, armPermissions, principalMode }) {
  const required = preflightDirectoryPermissions(graphClaims, principalMode)
  const match = (pattern, action) => new RegExp(`^${pattern.split('*').map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(action)
  const actions = ['Microsoft.Sql/servers/read', 'Microsoft.Sql/servers/administrators/read', 'Microsoft.Sql/servers/administrators/write']
  if (!Array.isArray(armPermissions?.value) || actions.some(action => !armPermissions.value.some(p =>
    Array.isArray(p.actions) && p.actions.some(a => match(a, action))
    && Array.isArray(p.notActions) && !p.notActions.some(a => match(a, action)))))
    failure('operator_sql_control_plane_permission_missing', 'The operator lacks the selected server administrator-child rights; no subscription-wide role or product Admin grant substitutes.')
  return { requiredActions: actions, requiredOperatorScopes: required }
}

function preflightDirectoryPermissions(graphClaims, principalMode) {
  if (!['group', 'individual'].includes(principalMode))
    failure('configuration_invalid', 'A validated administration principal mode is required.')
  const permissions = new Set([...(graphClaims?.scp ?? '').split(' '),
    ...(Array.isArray(graphClaims?.roles) ? graphClaims.roles : [])])
  const required = [
    ...(principalMode === 'group' ? ['GroupMember.Read.All'] : []),
    'User.Read.All', 'Application.ReadWrite.All', 'AppRoleAssignment.ReadWrite.All',
  ]
  if (required.some(permission => !permissions.has(permission)))
    failure('operator_directory_permission_missing', 'Directory reconciliation requires separately approved operator scopes/ownership. Product Admin and runtime application-read consent are not operator write authority.')
  return required
}

export async function reconcileSqlAdministrator({ arm, target, principal, tenantId, reuse, mode = 'check', expectedBefore, fence }) {
  if (!['check', 'switch'].includes(mode)) failure('configuration_invalid', 'Invalid SQL reconciliation mode.')
  const path = sqlAdministratorPath(target)
  const read = async () => {
    try { return await arm(path, { method: 'GET' }) }
    catch (error) {
      if (error.status === 404) return null
      throw error
    }
  }
  const before = await read()
  if (expectedBefore !== undefined && hash(before) !== hash(expectedBefore)) failure('administrator_drift', 'The administrator child changed after inventory; re-preflight.')
  const matches = state => state?.properties?.sid?.toLowerCase() === objectId(principal.objectId)
    && state.properties.tenantId?.toLowerCase() === objectId(tenantId)
    && state.properties.administratorType === 'ActiveDirectory'
  if (mode === 'check' || matches(before)) return { before, after: before, matches: matches(before), owner: reuse ? 'operator-child' : 'terraform' }
  if (!reuse) failure('managed_administrator_owned_by_terraform', 'Only Terraform may update a managed administrator slot.')
  if (expectedBefore === undefined) failure('administrator_inventory_required', 'Adopt/read the existing administrator child before switching.')
  if (!principal.displayName) failure('configuration_invalid', 'A validated principal display label is required.')
  const after = await fencedEffect(fence, 'sql.administrator.switch', before,
    () => arm(path, { method: 'PUT', body: { properties: {
      administratorType: 'ActiveDirectory', login: principal.displayName,
      sid: objectId(principal.objectId), tenantId: objectId(tenantId),
      ...(typeof before?.properties?.azureADOnlyAuthentication === 'boolean'
        ? { azureADOnlyAuthentication: before.properties.azureADOnlyAuthentication } : {}),
    } } }), read)
  if (!matches(after) || typeof before?.properties?.azureADOnlyAuthentication === 'boolean'
    && after?.properties?.azureADOnlyAuthentication !== before.properties.azureADOnlyAuthentication)
    failure('external_readback_pending', 'SQL administrator/settings read-back did not converge; transition is incomplete.')
  return { before, after, matches: true, owner: 'operator-child' }
}

/** No ambient Graph client or network access on import. CLI adapter is read-only. */
function azureFailure(args, diagnostic = '') {
  const url = args[args.indexOf('--url') + 1]
  const code = args[0] === 'account' && args[1] === 'show' ? 'azure_context_mismatch'
    : typeof url === 'string' && url.startsWith('https://graph.microsoft.com/') ? 'directory_evidence_unavailable'
      : typeof url === 'string' && url.startsWith('https://management.azure.com/') ? 'sql_administrator_unavailable'
        : args.includes('https://database.windows.net/') ? 'sql_human_access_required' : 'operator_permission_or_network_required'
  return Object.assign(new Error('Azure operation failed; verify explicit context, permissions and network.'), { code,
    ...(/Request_ResourceNotFound|ResourceNotFound|ResourceGroupNotFound|\b404\b/.test(diagnostic) ? { status: 404 } : {}) })
}

export function azureCliJson(args) {
  try {
    const executable = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'az'
    const parameters = process.platform === 'win32' ? ['-c', 'exec az "$@"', 'az', ...args] : args
    return JSON.parse(execFileSync(executable, parameters, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }))
  }
  catch (error) { throw azureFailure(args, String(error.stderr ?? '')) }
}

/** Async variant for leased orchestration: a slow CLI must not block renewal. */
export function azureCliJsonAsync(args) {
  return new Promise((resolveCommand, reject) => {
    const executable = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'az'
    const parameters = process.platform === 'win32' ? ['-c', 'exec az "$@"', 'az', ...args] : args
    const child = spawn(executable, parameters, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 })
    let output = '', errorOutput = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { errorOutput += chunk })
    child.once('error', reject)
    child.once('exit', code => {
      if (code !== 0) {
        reject(azureFailure(args, errorOutput))
        return
      }
      try { resolveCommand(output.trim() ? JSON.parse(output) : null) }
      catch { reject(Object.assign(new Error('Azure operation returned unreadable JSON.'), { code: 'directory_evidence_unavailable' })) }
    })
  })
}

async function operatorGraphClaims(configuration, run) {
  const token = await run(['account', 'get-access-token', '--subscription', configuration.subscriptionId,
    '--resource-type', 'ms-graph', '--output', 'json'])
  let graphClaims
  try { graphClaims = JSON.parse(Buffer.from(token.accessToken.split('.')[1], 'base64url').toString('utf8')) }
  catch { failure('operator_directory_permission_missing', 'Operator Graph permission evidence is unreadable; no token is logged.') }
  if (graphClaims.tid !== configuration.tenantId || !Number.isFinite(graphClaims.exp) || graphClaims.exp * 1000 <= Date.now()
    || !['00000003-0000-0000-c000-000000000000','https://graph.microsoft.com','https://graph.microsoft.com/'].includes(graphClaims.aud))
    failure('operator_directory_permission_missing', 'Operator Graph tenant/expiry mismatch.')
  return graphClaims
}

export async function runAdministrationPreflight(configuration, run = azureCliJson) {
  const account = await run(['account', 'show', '--output', 'json'])
  if (account.tenantId !== configuration.tenantId || account.id !== configuration.subscriptionId)
    failure('azure_context_mismatch', 'Active tenant/subscription mismatch; no discovery was performed.')
  const graphClaims = await operatorGraphClaims(configuration, run)
  const principal = selectAdministrationPrincipal(configuration)
  const serverPath = sqlAdministratorPath(configuration.sqlTarget).split('/administrators/')[0]
  const armPermissions = await run(['rest', '--method', 'GET', '--url',
    `${serverPath}/providers/Microsoft.Authorization/permissions?api-version=2022-04-01`, '--output', 'json'])
  preflightOperatorPermissions({ graphClaims, armPermissions, principalMode: principal.mode })
  const graph = (url, options) => {
    if (options?.method !== 'GET') failure('read_only_preflight', 'Preflight cannot mutate Graph.')
    return run(['rest', '--method', 'GET', '--url', url, '--output', 'json'])
  }
  const result = await reconcileEntraAdministration({ graph, configuration,
    allowPendingRuntimeConsent: configuration.grantRuntimeReaderConsent === true })
  const sql = await reconcileSqlAdministrator({
    arm: (url, options) => run(['rest', '--method', options.method, '--url', url, '--output', 'json']),
    target: configuration.sqlTarget, principal: result.principal, tenantId: configuration.tenantId,
    reuse: configuration.reuseSql,
  })
  return { mode: result.principal.mode, eligibleMemberCount: result.principal.users.length,
    applicationIncomplete: result.incomplete, sqlAdministratorMatches: sql.matches,
    productionReady: false, recovery: 'administration_transition_incomplete' }
}

export async function runAdministrationPlan(env, adapters = {}) {
  const configuration = deploymentAdministrationConfiguration(env)
  const run = adapters.run ?? azureCliJsonAsync
  const account = await run(['account', 'show', '--output', 'json'])
  if (account.tenantId !== configuration.tenantId || account.id !== configuration.subscriptionId
    || account.user?.type?.toLowerCase() !== 'user')
    failure('azure_context_mismatch', 'Select the approved interactive CLI tenant and subscription before planning.')
  const operator = await run(['rest', '--method', 'GET', '--url',
    'https://graph.microsoft.com/v1.0/me?$select=id', '--output', 'json'])
  if (!uuid.test(operator?.id ?? '')) failure('verification_identity_mismatch', 'The interactive planning operator could not be verified.')
  await validateAdministrationPrincipal({
    graph: (url, init) => run(['rest', '--method', init.method, '--url', url, '--output', 'json']), ...configuration,
  })
  const foundation = await (adapters.foundation ?? prepareAdministrationFoundation)(env, { run, operator, readOnly: true })
  if (foundation.sqlBootstrapRequired || foundation.sharedBootstrapRequired)
    return { productionReady: false, bootstrapRequired: true, sqlBootstrapRequired: Boolean(foundation.sqlBootstrapRequired),
      plannedStages: ['sql-foundation', 'sql-journal', 'shared-foundation', 'full-preflight', 'runtime-deployment'],
      runtimeConsentApprovalRequired: !configuration.grantRuntimeReaderConsent,
      notice: 'Read-only foundation inventory; no Terraform initialization, state write, SQL schema creation or consent grant was performed.' }
  return runAdministrationPreflight(configuration, run)
}

export function deploymentAdministrationConfiguration(env) {
    const stacks = (env.STACK_TARGET ?? 'both') === 'both' ? ['stack-a', 'stack-b']
      : ['stack-a', 'stack-b'].filter(stack => stack === env.STACK_TARGET)
    const target = env.ENTRA_DEPLOY_TARGET
    const deployStacks = target === 'both' ? [...stacks]
      : stacks.filter(stack => target === stack || target === `${stack}-only`)
    return {
      tenantId: env.AZURE_TENANT_ID, subscriptionId: env.AZURE_SUBSCRIPTION_ID,
      environmentKey: env.ENTRA_ADMIN_ENVIRONMENT_KEY, sqlTargetKey: env.ENTRA_ADMIN_SQL_TARGET_KEY,
      groupObjectId: env.ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID ?? '', individualObjectId: env.ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID,
      apiAppClientId: env.ENTRA_API_APP_CLIENT_ID, apiServicePrincipalObjectId: env.ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID,
      adminAppRoleId: env.ENTRA_ADMIN_APP_ROLE_ID, groupAssignmentLicensed: env.ENTRA_GROUP_ASSIGNMENT_LICENSED === 'TRUE',
      grantRuntimeReaderConsent: (env.ENTRA_GRANT_RUNTIME_READER_CONSENT ?? '').toUpperCase() === 'TRUE',
      clientIds: stacks.map(stack => env[`ENTRA_STACK_${stack.at(-1).toUpperCase()}_CLIENT_ID`]),
      runtimePrincipalIds: stacks.map(stack => env[`ENTRA_RUNTIME_READER_STACK_${stack.at(-1).toUpperCase()}_PRINCIPAL_ID`]),
      runtimeClientIds: stacks.map(stack => env[`ENTRA_RUNTIME_READER_STACK_${stack.at(-1).toUpperCase()}_CLIENT_ID`]),
      sqlTarget: { subscriptionId: env.AZURE_SUBSCRIPTION_ID, resourceGroup: env.SQL_RG, serverName: env.SQL_SERVER_NAME },
      reuseSql: env.AZ_SQL_REUSE === 'TRUE', reuse: env.ENTRA_REUSE === 'TRUE',
      verificationActor: env.ENTRA_VERIFICATION_MEMBER_OBJECT_ID,
      includedStacks: stacks, deployStacks,
      deploymentTarget: target,
    }
}

export function runDeploymentCommand(executable, args, env = process.env, options = {}) {
    return new Promise((resolveCommand, reject) => {
      const child = spawn(executable, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
      const step = /^(?:deployment-command|(?:shared|stack-a|stack-b):(?:package|settings|upload|profile-sync|init|workspace|plan|plan-check|apply))$/
        .test(env.ADMIN_COMMAND_STEP ?? '') ? env.ADMIN_COMMAND_STEP : 'deployment-command'
      let output = '', commandFailure = inspectDeploymentCommandOutput('', step)
      const started = Date.now()
      let timedOut = false
      const timeoutMs = options.timeoutMs ?? (step.endsWith(':package') ? 1800_000
        : step.endsWith(':profile-sync') || step.endsWith(':settings') ? 120_000 : 1200_000)
      const timeout = setTimeout(async () => {
        timedOut = true
        try { await stopAdministrationCommand(child) }
        catch {
          clearInterval(progress)
          reject(Object.assign(new Error('The timed-out deployment subprocess could not be confirmed stopped.'), {
            code: 'deployment_command_stop_failed', commandFailure: {
              step: commandFailure.step, exitCode: null, category: 'termination_failed', timeoutSeconds: timeoutMs / 1000,
            },
          }))
        }
      }, timeoutMs)
      const progress = setInterval(() => {
        console.error(`[WAIT] ${deploymentStepLabel(commandFailure.step)} (${Math.floor((Date.now() - started) / 1000)}s elapsed)`)
      }, 30_000)
      console.error(`[STEP] ${deploymentStepLabel(step)}`)
      const observe = chunk => {
        output = (output + chunk.toString()).slice(-16384)
        const diagnostic = inspectDeploymentCommandOutput(output, commandFailure.step)
        if (diagnostic.step !== commandFailure.step)
          console.error(`[STEP] ${deploymentStepLabel(diagnostic.step)}`)
        commandFailure = diagnostic.category !== 'unknown' ? diagnostic
          : { ...commandFailure, step: diagnostic.step }
      }
      child.stdout.on('data', observe)
      child.stderr.on('data', observe)
      child.once('error', error => {
        clearTimeout(timeout)
        clearInterval(progress)
        reject(Object.assign(new Error('The deployment child process could not be started.'), {
          code: 'runtime_deployment_failed',
          commandFailure: { step, exitCode: null, category: error.code === 'ENOENT' ? 'tool_missing' : 'unknown' },
        }))
      })
      child.once('close', code => {
        clearTimeout(timeout)
        clearInterval(progress)
        if (timedOut) {
          reject(Object.assign(new Error('The deployment subprocess exceeded its deadline and was stopped.'), {
            code: 'deployment_command_timeout', commandFailure: {
              step: commandFailure.step, exitCode: code, category: 'timeout', timeoutSeconds: timeoutMs / 1000,
            },
          }))
          return
        }
        if (code === 0) { resolveCommand(); return }
        const planRejected = commandFailure.category === 'plan_rejected'
        reject(Object.assign(new Error(planRejected
          ? 'The administration plan requires review; no rejected Terraform plan was applied.'
          : 'Deployment command failed; read back the pending operation before retry.'),
        { code: planRejected ? 'administration_plan_review_required' : 'runtime_deployment_failed',
          commandFailure: { ...commandFailure, exitCode: code } }))
      })
    })
}

function readDeploymentJson(executable, args, env = process.env) {
  return new Promise((resolveCommand, reject) => {
    const child = spawn(executable, args, { env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.once('error', reject)
    child.once('exit', code => {
      if (code !== 0) { reject(Object.assign(new Error('Deployment state read failed.'), { code: 'deployment_state_unavailable' })); return }
      try { resolveCommand(JSON.parse(output)) }
      catch { reject(Object.assign(new Error('Deployment state returned unreadable JSON.'), { code: 'deployment_state_unavailable' })) }
    })
  })
}

export function runtimeAdministrationMatches(env, stack, settings, identity) {
  if (!Array.isArray(settings)) return false
  const values = Object.fromEntries(settings.map(setting => [setting.name, setting.value]))
  const suffix = stack.toUpperCase()
  const client = env[`ENTRA_RUNTIME_READER_STACK_${suffix}_CLIENT_ID`]
  const principal = env[`ENTRA_RUNTIME_READER_STACK_${suffix}_PRINCIPAL_ID`]
  const required = ['AZURE_TENANT_ID', 'ENTRA_API_APP_CLIENT_ID', 'ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID',
    'ENTRA_ADMIN_APP_ROLE_ID', 'ENTRA_ADMIN_ENVIRONMENT_KEY', 'ENTRA_ADMIN_SQL_TARGET_KEY']
  const server = env.SQL_SERVER_FQDN || (env.SQL_SERVER_NAME ? `${env.SQL_SERVER_NAME}.database.windows.net` : '')
  return required.every(key => env[key] && values[key] === env[key])
    && Boolean(server && env.SQL_DATABASE_NAME)
    && typeof values.AZURE_SQL_SERVER_FQDN === 'string'
    && values.AZURE_SQL_SERVER_FQDN.toLowerCase() === server.toLowerCase()
    && typeof values.AZURE_SQL_DATABASE_NAME === 'string'
    && values.AZURE_SQL_DATABASE_NAME.toLowerCase() === env.SQL_DATABASE_NAME.toLowerCase()
    && Boolean(client && principal) && values.ENTRA_RUNTIME_READER_CLIENT_ID === client && values.AZURE_CLIENT_ID === client
    && Object.values(identity?.userAssignedIdentities ?? {}).some(item => item.clientId === client && item.principalId === principal)
}

/**
 * Production entry for the positional wrapper. Context and read-only preflight
 * precede storage/SQL/runtime discovery. Existing scripts and repositories own
 * their planes; no second CAS or authorization implementation lives here.
 */
export async function runNormalAdministrationApply(env, adapters = {}) {
    const configuration = deploymentAdministrationConfiguration(env)
    const run = adapters.run ?? azureCliJsonAsync
    const account = await run(['account', 'show', '--output', 'json'])
    if (account.tenantId !== configuration.tenantId || account.id !== configuration.subscriptionId)
      failure('azure_context_mismatch', 'Context mismatch before discovery.')
    const me = await run(['rest', '--method', 'GET', '--url', 'https://graph.microsoft.com/v1.0/me?$select=id', '--output', 'json'])
    if (!uuid.test(me?.id ?? '') || account.user?.type?.toLowerCase() !== 'user')
      failure('verification_identity_mismatch', 'Normal administration apply requires the explicit operator context.')
    configuration.operatorObjectId = me.id
    const graph = (url, init) => run(['rest', '--method', init.method, '--url', url,
      ...(init.body ? ['--body', JSON.stringify(init.body)] : []), '--output', 'json'])
    const principal = await validateAdministrationPrincipal({ graph, ...configuration })
    const foundation = await (adapters.foundation ?? prepareAdministrationFoundation)(env, { run, operator: me })
    Object.assign(env, foundation.updates)
    Object.assign(configuration, deploymentAdministrationConfiguration(env))
    if (!foundation.sharedBootstrapRequired)
      await (adapters.preflight ?? runAdministrationPreflight)(configuration, run)
    const arm = (url, init) => run(['rest', '--method', init.method, '--url', url,
      ...(init.body ? ['--body', JSON.stringify(init.body)] : []), '--output', 'json'])
    const dependencies = await (adapters.dependencies ?? normalAdministrationDependencies)(configuration, env, { run, graph, arm })
    let journal
    try {
    const prior = await dependencies.readCommitted()
    if (foundation.sharedBootstrapRequired && prior)
      failure('configuration_invalid', 'An existing administration configuration requires its original application/identity coordinates; missing IDs are not permission to bootstrap replacements.')
    if (foundation.sharedBootstrapRequired && !await dependencies.canBootstrapFoundation())
      failure('configuration_invalid', 'Existing application bootstrap history requires the original identity coordinates; this database is not an empty foundation.')
    const context = await dependencies.readInitialContext(prior)
    const candidate = {
      id: prior?.id ?? randomUUID(), environmentKey: configuration.environmentKey,
      tenantId: configuration.tenantId, sqlTargetKey: configuration.sqlTargetKey,
      mode: principal.mode, groupObjectId: principal.mode === 'group' ? principal.objectId : null,
      legacyIndividualObjectId: principal.mode === 'individual' ? principal.objectId : null,
      systemRoleGroupMappingId: principal.mode === 'group' ? context.mappingId ?? randomUUID() : null,
      initialOrganizationId: context.organizationId, initialDepartmentId: context.departmentId,
      authorityVersion: (prior?.authorityVersion ?? 0) + 1,
      committedTransitionId: null, committedAt: new Date().toISOString(), committedBy: me.id,
      verificationRuntimes: Object.fromEntries(configuration.includedStacks.map(stack => [stack, 'administration-candidate-v1'])),
      capabilityInventoryVersion: 'admin-capabilities-v1',
    }
    const desiredFingerprint = hash({ environmentKey: configuration.environmentKey, tenantId: configuration.tenantId,
      sqlTargetKey: configuration.sqlTargetKey, physicalSqlTarget: { ...configuration.sqlTarget, database: env.SQL_DATABASE_NAME },
      mode: principal.mode, principal: principal.objectId, runtimes: candidate.verificationRuntimes,
      inventory: candidate.capabilityInventoryVersion })
    journal = await (adapters.openJournal ?? openTransitionJournal)({
      runtimeClientIds: foundation.sharedBootstrapRequired ? [] : configuration.runtimeClientIds,
      targetKey: `${configuration.environmentKey}/${configuration.sqlTargetKey}`,
      tenantId: configuration.tenantId, owner: me.id, transitionId: randomUUID(), desiredFingerprint,
      candidateConfiguration: candidate, priorConfiguration: prior ?? null, resumeDesired: true,
      explicitRollback: true,
      startNewDeployment: configuration.deployStacks.length > 0
        && configuration.deployStacks.length < configuration.includedStacks.length
        && prior?.mode === principal.mode
        && (prior.groupObjectId ?? prior.legacyIndividualObjectId) === principal.objectId,
      readCommitted: dependencies.readCommitted,
      physicalSqlTarget: administrationSqlTarget(env),
    })
    journal.startHeartbeat()
      if (foundation.sharedBootstrapRequired) {
        preflightDirectoryPermissions(await operatorGraphClaims(configuration, run), principal.mode)
        const updates = await (adapters.provisionFoundation ?? provisionAdministrationFoundation)(env,
          { journal, run, configuration, effect: recoverableAdministrationEffect })
        const currentSelection = selectAdministrationPrincipal(configuration)
        Object.assign(env, updates)
        Object.assign(configuration, deploymentAdministrationConfiguration(env))
        if (selectAdministrationPrincipal(configuration).objectId !== currentSelection.objectId)
          failure('configuration_invalid', 'Administration selection changed during foundation provisioning.')
        await (adapters.preflight ?? runAdministrationPreflight)(configuration, run)
      }
      candidateRuntimes(configuration, parseCandidate(journal.snapshot().transition.candidateConfiguration))
      if (journal.snapshot().pendingSupersession) await dependencies.supersede(journal)
      if (!configuration.verificationActor) {
        const proofs = journal.snapshot().transition.receipts ?? []
        const actors = [...new Set(proofs.map(receipt => receipt.memberObjectId))]
        if (actors.length === 1 && proofs.some(receipt => receipt.stack === 'sql'))
          configuration.verificationActor = actors[0]
      }
      const snapshot = journal.snapshot()
      const previousSelection = snapshot.history.find(transition => {
        const historical = parseCandidate(transition.candidateConfiguration)
        return historical.mode === principal.mode
          && (historical.groupObjectId ?? historical.legacyIndividualObjectId) === principal.objectId
      })
      if (previousSelection && !snapshot.transition.rollbackOfTransitionId)
        await journal.update(transition => { transition.rollbackOfTransitionId = prior?.committedTransitionId ?? previousSelection.id })
      const bound = await dependencies.bind(journal)
      const result = await executeAdministrationDeployment(configuration, bound)
      if (result.ready) {
        try {
          await dependencies.persistProfile()
          await journal.update(transition => { transition.incomplete = result.administrationReady === false; transition.failureCode = null })
        }
        catch (error) {
          if (error.code !== 'runtime_deployment_failed') throw error
          await journal.update(transition => { transition.incomplete = true; transition.failureCode = 'profile_sync_incomplete' })
          return { ...result, ready: false, converged: false, exitCode: 7,
            incomplete: ['profile_sync_incomplete'], recoveryCode: 'profile_sync_incomplete',
            failure: describeDeploymentFailure('profile_sync_incomplete', { commandFailure: error.commandFailure }),
            commandFailure: error.commandFailure,
            recoveryCommand: 'infra/scripts/deploy.sh <same-profile> <same-environment> apply <same-target>' }
        }
      }
      return result
    } finally {
      try { if (journal) await journal.close() }
      finally { await dependencies.close() }
    }
}

async function normalAdministrationDependencies(configuration, env, { run, graph, arm }) {
    // Use the existing storage/schema implementation. Explicit Azure SQL settings
    // prevent an operator typo silently creating a local SQLite database.
    if (!env.SQL_SERVER_NAME || !env.SQL_DATABASE_NAME || !configuration.environmentKey
      || !configuration.sqlTargetKey || !configuration.includedStacks.length)
      failure('configuration_invalid', 'Explicit environment, included runtimes and SQL coordinates are required.')
    const expectedFqdn = `${env.SQL_SERVER_NAME}.database.windows.net`
    if (env.SQL_SERVER_FQDN && env.SQL_SERVER_FQDN.toLowerCase() !== expectedFqdn.toLowerCase())
      failure('configuration_invalid', 'SQL endpoint must be the explicitly selected logical server, not another host/alias.')
    process.env.STORAGE_PROVIDER = 'azuresql'
    process.env.AZURE_SQL_AUTH_MODE = 'entra'
    process.env.AZURE_SQL_SERVER_FQDN = env.SQL_SERVER_FQDN || `${env.SQL_SERVER_NAME}.database.windows.net`
    process.env.AZURE_SQL_DATABASE_NAME = env.SQL_DATABASE_NAME
    const { tsImport } = await import('tsx/esm/api')
    const db = await tsImport('../../server/storage/db.ts', import.meta.url)
    const repository = (await db.getStorageProvider()).administration
    const serverResourcePath = sqlAdministratorPath(configuration.sqlTarget).split('/administrators/')[0]
    const databaseResourcePath = `${serverResourcePath}/databases/${encodeURIComponent(env.SQL_DATABASE_NAME)}?api-version=2023-08-01`
    let databaseResource
    try { databaseResource = await arm(databaseResourcePath, { method: 'GET' }) }
    catch (error) {
      if (error.status !== 404) throw error
      failure('sql_journal_database_required', 'Create the selected SQL database through the approved infrastructure bootstrap before administration apply; its SQL journal cannot live in a missing database.')
    }
    const expectedDatabaseId = decodeURIComponent(new URL(databaseResourcePath).pathname).toLowerCase()
    if (databaseResource?.id?.toLowerCase() !== expectedDatabaseId && databaseResource)
      failure('configuration_invalid', 'The selected ARM database read-back identifies another target.')
    let pool = databaseResource ? await withAdministrationDeadline('application SQL connection', () => db.getPool(),
      { timeoutMs: 900_000, code: 'sql_operation_timeout' }) : null
    if (pool) {
      try { await assertSqlTargetConnection(pool, { serverName: env.SQL_SERVER_NAME, databaseName: env.SQL_DATABASE_NAME }) }
      catch (error) {
        await withAdministrationDeadline('application SQL connection cleanup', () => db.closeAzureSqlPool(),
          { timeoutMs: 30_000, code: 'sql_cleanup_timeout' })
        throw error
      }
    }
    const target = { environmentKey: configuration.environmentKey, tenantId: configuration.tenantId, sqlTargetKey: configuration.sqlTargetKey }
    const hasTable = async name => pool && Boolean((await sqlQuery(pool, "SELECT OBJECT_ID(@name,'U') AS Id", { name })).recordset[0]?.Id)
    let legacyDescriptor
    const readPersistedCommitted = async () => await hasTable('talentmatch.SystemAdministrationConfigurations')
      ? withAdministrationDeadline('committed application authority read', () => repository.getCommitted(target),
        { code: 'sql_operation_timeout' }) : undefined
    const readCommitted = async () => {
      const committed = await readPersistedCommitted()
      if (committed) return committed
      if (!await hasTable('talentmatch.RoleAssignments') || !await hasTable('talentmatch.Organizations')
        || !await hasTable('talentmatch.Departments')) return undefined
      const rows = (await sqlQuery(pool, `SELECT a.Id AS GrantId,a.UserObjectId,o.Id AS OrganizationId,d.Id AS DepartmentId
        FROM talentmatch.RoleAssignments a JOIN talentmatch.Users u ON u.Id=a.UserId
        JOIN talentmatch.Organizations o ON o.Name=@organization AND o.Status='active'
        JOIN talentmatch.Departments d ON d.OrganizationId=o.Id AND d.Name=@department AND d.Status='active'
        WHERE a.TenantId=@tenant AND u.AuthenticationProvider='entra' AND u.EntraTenantId=@tenant
        AND u.EntraObjectId=a.UserObjectId AND a.Role='admin' AND a.Source='bootstrap' AND a.Status='active'
        AND a.OrganizationId IS NULL AND a.DepartmentId IS NULL AND a.RoleGroupMappingId IS NULL`, {
        tenant: target.tenantId, organization: env.ENTRA_BOOTSTRAP_ORGANIZATION_NAME,
        department: env.ENTRA_BOOTSTRAP_DEPARTMENT_NAME,
      })).recordset
      if (rows.length > 1) failure('configuration_invalid', 'Existing legacy authority or explicit initial context is ambiguous; no baseline is guessed.')
      if (!rows.length) return undefined
      const row = rows[0]
      legacyDescriptor ??= {
        id: randomUUID(), ...target, mode: 'individual', groupObjectId: null, legacyIndividualObjectId: objectId(row.UserObjectId),
        systemRoleGroupMappingId: null, initialOrganizationId: row.OrganizationId, initialDepartmentId: row.DepartmentId,
        authorityVersion: 1, committedTransitionId: null, committedAt: new Date().toISOString(), committedBy: row.UserObjectId,
        legacyUnversioned: true, legacyBootstrapGrantId: row.GrantId,
      }
      if (legacyDescriptor.legacyBootstrapGrantId !== row.GrantId || legacyDescriptor.legacyIndividualObjectId !== row.UserObjectId)
        failure('grant_inventory_changed', 'The observed legacy bootstrap authority changed during preflight.')
      return legacyDescriptor
    }
    const runtimeUrl = stack => env[stack === 'stack-a' ? 'STACK_A_URL' : 'STACK_B_URL']
      || env[`E2E_STACK_${stack.at(-1).toUpperCase()}_BASE_URL`]
    const readRuntime = async stack => {
      const value = runtimeUrl(stack)
      if (!value && configuration.deployStacks.includes(stack)) return null
      if (!value || new URL(value).protocol !== 'https:' || new URL(value).username || new URL(value).password)
        failure('runtime_incompatible', 'Every included runtime requires its explicit trusted HTTPS endpoint.')
      const response = await fetch(new URL('/build-info.json', value), { redirect: 'error', signal: AbortSignal.timeout(15_000),
        cache: 'no-store' })
      if ([404, 409, 502, 503].includes(response.status) && configuration.deployStacks.includes(stack)) return null
      if (!response.ok) failure('runtime_incompatible', 'Included runtime metadata is unreadable.')
      if (configuration.deployStacks.includes(stack) && response.headers.get('content-type')?.includes('text/html'))
        return { administrationContract: null, metadataStatus: 'legacy-html-response' }
      return response.json()
    }
    const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : 'bash'
    const command = (args, extra = {}) => runDeploymentCommand(bash, args, { ...process.env, ...extra })
    const terraformOutput = async (root, key) => {
      const outputs = await readDeploymentJson('terraform', [`-chdir=infra/terraform/live/${root}`, 'output', '-json'],
        { ...process.env, TF_WORKSPACE: `${env.AZURE_SUBSCRIPTION_ID}-${env.ENVIRONMENT}`.replace(/[^a-zA-Z0-9_-]/g, '-') })
      if (outputs[key]?.sensitive) failure('deployment_state_unavailable', 'Sensitive output cannot be used as transition metadata.')
      return outputs[key]?.value ?? null
    }
    const sharedTerraformState = () => readDeploymentJson('terraform', ['-chdir=infra/terraform/live/shared', 'show', '-json'],
      { ...process.env, TF_WORKSPACE: `${env.AZURE_SUBSCRIPTION_ID}-${env.ENVIRONMENT}`.replace(/[^a-zA-Z0-9_-]/g, '-') })
    const readRuntimeReaderCoordinates = () => Promise.all(configuration.includedStacks.map(async stack => {
      const suffix = stack.at(-1)
      const [principalId, clientId] = await Promise.all([
        terraformOutput('shared', `identity_stack_${suffix}_principal_id`),
        terraformOutput('shared', `identity_stack_${suffix}_client_id`),
      ])
      return { stack, principalId, clientId }
    }))
    const readRuntimeConfiguration = async stack => {
      const name = await terraformOutput(stack, 'app_name')
      if (!name) return false
      let settings, identity
      try {
        settings = await run(['webapp', 'config', 'appsettings', 'list', '--resource-group', env.RESOURCE_GROUP,
          '--name', name, '--output', 'json'])
        identity = await run(['webapp', 'identity', 'show', '--resource-group', env.RESOURCE_GROUP,
          '--name', name, '--output', 'json'])
      } catch (error) { if (error.status === 404) return false; throw error }
      return runtimeAdministrationMatches(env, stack.at(-1), settings, identity)
    }
    const artifactMetadata = async stack => {
      const metadata = JSON.parse(await readFile(resolve(`artifacts/${stack}/${stack === 'stack-a' ? 'dist' : 'wwwroot'}/build-info.json`), 'utf8'))
      const digest = createHash('sha256')
      for await (const chunk of createReadStream(resolve(`artifacts/${stack}.zip`))) digest.update(chunk)
      if (!metadata.version || metadata.administrationContract !== 'shared-authority-v1')
        failure('runtime_incompatible', 'The packaged runtime lacks valid deployment metadata.')
      return { version: metadata.version, sha256: digest.digest('hex') }
    }
    const packageRuntime = async stack => {
      await command([`infra/scripts/package-${stack}.sh`, env.ENTRA_DEPLOY_ENV_FILE],
        { ADMIN_COMMAND_STEP: `${stack}:package` })
      return artifactMetadata(stack)
    }
    const terraform = async (stage, before, retirements = []) => {
      const committed = await readCommitted()
      const principal = await validateAdministrationPrincipal({ graph, ...configuration })
      const runtimeConsent = stage === 'prepare'
        ? await preflightRuntimeReaderPermissions({ graph, runtimePrincipalIds: configuration.runtimePrincipalIds,
          allowPending: configuration.grantRuntimeReaderConsent === true })
        : null
      let legacyGroup = ''
      if (!configuration.reuse) {
        const state = await sharedTerraformState()
        const resources = module => [...(module?.resources ?? []), ...(module?.child_modules ?? []).flatMap(resources)]
        const legacy = resources(state.values?.root_module).filter(resource =>
          resource.address === 'module.entra.azuread_app_role_assignment.system_admin_group[0]')
        if (legacy.length > 1 || legacy[0] && (legacy[0].values.resource_object_id !== configuration.apiServicePrincipalObjectId
          || legacy[0].values.app_role_id !== configuration.adminAppRoleId))
          failure('grant_inventory_changed', 'Managed legacy assignment state does not match the configured resource and role.')
        if (legacy[0]) legacyGroup = objectId(legacy[0].values.principal_object_id)
      }
      const setup = `
set -euo pipefail
source infra/scripts/lib/common.sh
export_tf_vars
export TF_VAR_entra_administration_stage="$ADMIN_STAGE"
export TF_VAR_entra_prior_sql_admin_object_id="$ADMIN_PRIOR_ID"
export TF_VAR_entra_prior_sql_admin_login="$ADMIN_PRIOR_LOGIN"
export TF_VAR_entra_bootstrap_admin_object_id="$ADMIN_BOOTSTRAP_ID"
export TF_VAR_entra_prior_system_admin_group_object_id="$ADMIN_PRIOR_GROUP"
export TF_VAR_entra_legacy_system_admin_group_object_id="$ADMIN_LEGACY_GROUP"
export TF_VAR_sql_aad_admin_login="$ADMIN_SELECTED_LOGIN"
export TF_VAR_sql_aad_admin_object_id="$ADMIN_SELECTED_ID"
`
      const variables = { ADMIN_STAGE: stage, ADMIN_PRIOR_ID: before?.properties?.sid ?? '',
        ADMIN_PRIOR_LOGIN: before?.properties?.login ?? '',
        ADMIN_BOOTSTRAP_ID: configuration.groupObjectId ? committed?.mode === 'individual'
          ? committed.legacyIndividualObjectId : '' : configuration.individualObjectId,
        ADMIN_DEPLOY_STACKS: configuration.deployStacks.join(' '),
        ADMIN_ALLOWED_RETIREMENTS: JSON.stringify(retirements),
        ADMIN_ALLOWED_RUNTIME_READER_GRANTS: JSON.stringify(configuration.grantRuntimeReaderConsent
          ? runtimeConsent?.assignments ?? [] : []),
        ADMIN_SELECTED_LOGIN: principal.displayName,
        ADMIN_SELECTED_ID: principal.objectId,
        ADMIN_PRIOR_GROUP: committed?.mode === 'group' ? committed.groupObjectId : '',
        ADMIN_LEGACY_GROUP: legacyGroup }
      if (configuration.deploymentTarget !== 'stack-b-only' || stage !== 'prepare') {
        await command(['-c', `${setup}\nrun_terraform infra/terraform/live/shared apply`],
          { ...variables, ADMIN_COMMAND_STEP: 'shared:init' })
        await command(['-c', 'set -euo pipefail; source infra/scripts/lib/common.sh; persist_deployment_profile "$ENTRA_DEPLOY_ENV_FILE" shared'],
          { ...variables, ADMIN_COMMAND_STEP: 'shared:profile-sync' })
      }
      if (stage === 'prepare') {
        const verified = await preflightRuntimeReaderPermissions({ graph, runtimePrincipalIds: configuration.runtimePrincipalIds })
        if (configuration.grantRuntimeReaderConsent
          && !inspectRuntimeReaderTerraformState({ runtimeConsent: verified, state: await sharedTerraformState() }).ready)
          failure('runtime_consent_state_pending', 'Runtime consent and Terraform ownership must both be verified before stack changes.')
        if (!runtimeReaderCoordinatesMatch(configuration, await readRuntimeReaderCoordinates()))
          failure('runtime_reader_mismatch', 'Shared Terraform identities must match the selected runtime principal and client IDs before stack changes.')
        await command(['-c', `${setup}
export_shared_runtime_tf_vars infra/terraform/live/shared
for stack in a b; do
  case " $ADMIN_DEPLOY_STACKS " in *" stack-$stack "*) ;; *) continue;; esac
  export TF_VAR_identity_id="$(get_terraform_output infra/terraform/live/shared "identity_stack_\${stack}_id")"
  export TF_VAR_identity_client_id="$(get_terraform_output infra/terraform/live/shared "identity_stack_\${stack}_client_id")"
  export TF_VAR_entra_spa_client_id="$(get_terraform_output infra/terraform/live/shared "entra_stack_\${stack}_client_id")"
  export TF_VAR_entra_api_app_client_id="$(get_terraform_output infra/terraform/live/shared entra_api_app_client_id)"
  export TF_VAR_entra_api_service_principal_object_id="$(get_terraform_output infra/terraform/live/shared entra_api_service_principal_object_id)"
  export TF_VAR_entra_api_identifier_uri="$(get_terraform_output infra/terraform/live/shared entra_api_identifier_uri)"
  export TF_VAR_entra_api_scope="$(get_terraform_output infra/terraform/live/shared entra_api_scope)"
  run_terraform "infra/terraform/live/stack-$stack" apply
done
selected_a=false; selected_b=false
case " $ADMIN_DEPLOY_STACKS " in *" stack-a "*) selected_a=true;; esac
case " $ADMIN_DEPLOY_STACKS " in *" stack-b "*) selected_b=true;; esac
persist_deployment_profile "$ENTRA_DEPLOY_ENV_FILE" apps "$selected_a" "$selected_b"
`], { ...variables, ADMIN_COMMAND_STEP: 'deployment-command' })
      }
    }
    return {
      readCommitted,
      async canBootstrapFoundation() {
        return !await hasTable('talentmatch.RoleAssignments') || !(await sqlQuery(pool,
          "SELECT TOP (1) Id FROM talentmatch.RoleAssignments WHERE TenantId=@tenant AND Source='bootstrap'",
          { tenant: configuration.tenantId })).recordset.length
      },
      async readInitialContext(prior) {
        let mappingId = null
        if (configuration.groupObjectId && pool) {
          const columns = (await sqlQuery(pool, "SELECT COL_LENGTH(N'talentmatch.RoleGroupMappings',N'Purpose') AS Purpose")).recordset[0]
          if (columns?.Purpose) {
            const mappings = (await sqlQuery(pool, `SELECT Id FROM talentmatch.RoleGroupMappings WHERE TenantId=@tenant
              AND GroupObjectId=@group AND Role='admin' AND Purpose='system_admin'
              AND OrganizationId IS NULL AND DepartmentId IS NULL`, { tenant: target.tenantId, group: configuration.groupObjectId })).recordset
            if (mappings.length > 1) failure('configuration_invalid', 'The exact selected group mapping is ambiguous.')
            mappingId = mappings[0]?.Id ?? null
          }
        }
        if (prior) return { organizationId: prior.initialOrganizationId, departmentId: prior.initialDepartmentId, mappingId }
        if (!env.ENTRA_BOOTSTRAP_ORGANIZATION_NAME || !env.ENTRA_BOOTSTRAP_DEPARTMENT_NAME)
          failure('configuration_invalid', 'Explicit initial context is required.')
        const organizations = await hasTable('talentmatch.Organizations') ? (await sqlQuery(pool,
          "SELECT Id FROM talentmatch.Organizations WHERE Name=@name AND Status='active'",
          { name: env.ENTRA_BOOTSTRAP_ORGANIZATION_NAME })).recordset : []
        if (organizations.length > 1) failure('configuration_invalid', 'Initial organization is ambiguous.')
        const organizationId = organizations[0]?.Id ?? randomUUID()
        const departments = await hasTable('talentmatch.Departments') ? (await sqlQuery(pool,
          "SELECT Id FROM talentmatch.Departments WHERE OrganizationId=@org AND Name=@name AND Status='active'",
          { org: organizationId, name: env.ENTRA_BOOTSTRAP_DEPARTMENT_NAME })).recordset : []
        if (departments.length > 1) failure('configuration_invalid', 'Initial department is ambiguous.')
        return { organizationId, departmentId: departments[0]?.Id ?? randomUUID() }
      },
      close: async () => {
        if (pool) await withAdministrationDeadline('application SQL connection cleanup', () => db.closeAzureSqlPool(),
          { timeoutMs: 30_000, code: 'sql_cleanup_timeout' })
      },
      async supersede(journal) {
        if (!pool) failure('sql_network_required', 'Rollback handoff requires authoritative access to the selected SQL metadata; no state is guessed.')
        const bound = await this.bind(journal)
        await recoverableAdministrationEffect(journal, 'supersession.schema', bound.readSchema,
          actual => actual?.administrationContract === 'shared-authority-v1', bound.initializeSchema)
        await bound.prepareLegacyAuthority()
        await coordinateRollbackSupersession({ pool, repository, journal, reconcileAbandoned: bound.reconcileAbandonedIntents })
      },
      persistProfile: () => command(['-c', `
set -euo pipefail
source infra/scripts/lib/common.sh
persist_deployment_profile "$ENTRA_DEPLOY_ENV_FILE" shared
persist_deployment_profile "$ENTRA_DEPLOY_ENV_FILE" apps "$ADMIN_STACK_A" "$ADMIN_STACK_B"
`], { ADMIN_STACK_A: String(configuration.deployStacks.includes('stack-a')),
        ADMIN_STACK_B: String(configuration.deployStacks.includes('stack-b')), ADMIN_COMMAND_STEP: 'shared:profile-sync' }),
      async bind(journal) {
        const candidate = parseCandidate(journal.snapshot().transition.candidateConfiguration)
        const lease = () => ({ transitionId: journal.snapshot().transition.id, owner: journal.snapshot().owner,
          fencingToken: journal.fencingToken })
        const readInventory = () => readAdministrationGrantInventory({ pool, graph,
          sqlTargetKey: configuration.sqlTargetKey, apiServicePrincipalObjectId: configuration.apiServicePrincipalObjectId,
          adminAppRoleId: configuration.adminAppRoleId })
        const readSql = async () => (await reconcileSqlAdministrator({ arm, target: configuration.sqlTarget,
          principal: { objectId: candidate.groupObjectId ?? candidate.legacyIndividualObjectId },
          tenantId: configuration.tenantId, reuse: configuration.reuseSql })).after
        const readActual = async () => ({ committed: await readCommitted(), sqlAdministrator: await readSql(),
          transition: await hasTable('talentmatch.AdministrationTransitions')
            ? await withAdministrationDeadline('application transition read',
              () => repository.getTransition(journal.snapshot().transition.id), { code: 'sql_operation_timeout' }) : undefined })
        const mirrorJournal = () => mirrorTransitionJournal(pool, journal)
        const setPhase = async phase => {
          await mirrorJournal()
          let transition = await repository.getTransition(journal.snapshot().transition.id)
          const operations = journal.snapshot().transition.operations
            .filter(operation => operation.result === 'verified')
            .map(operation => ({
              id: operation.id,
              plane: operation.operation === 'sql.administrator.switch' ? 'sqlAdministrator'
                : operation.operation.startsWith('runtime.prepare:stack-a') ? 'stackA'
                  : operation.operation.startsWith('runtime.prepare:stack-b') ? 'stackB'
                    : operation.operation.startsWith('retire.') ? 'retirement' : 'bootstrap',
              intentAt: new Date(operation.intentAt).toISOString(),
              completedAt: new Date(operation.completedAt).toISOString(),
              beforeHash: operation.beforeHash, afterHash: operation.afterHash, result: 'verified',
            }))
          // The repository requires intent to precede a completed checkpoint.
          const pending = operations.filter(operation => !transition.externalOperations.some(prior => prior.id === operation.id))
            .map(operation => ({ ...operation, completedAt: null, afterHash: null, result: 'pending' }))
          if (pending.length) {
            await repository.checkpoint(lease(), transition.phase, [...transition.externalOperations, ...pending])
            transition = await repository.getTransition(journal.snapshot().transition.id)
          }
          const merged = transition.externalOperations.map(prior => operations.find(operation => operation.id === prior.id) ?? prior)
          const order = ['preflight', 'rollback_pending', 'prepared', 'sql_switched', 'replacement_verified', 'authority_committed', 'retiring', 'complete', 'rolled_back']
          const next = order.indexOf(phase) < order.indexOf(transition.phase) ? transition.phase : phase
          await repository.checkpoint(lease(), next, merged)
          await journal.update(transition => { transition.phase = next })
        }
        const selected = candidate.groupObjectId ?? candidate.legacyIndividualObjectId
        let restoredBootstrapGrantId
        let selectedBootstrapGrantId
        let workloadIdentities
        let workloadAccess
        const readWorkloadAccess = async () => {
          const { readWorkloadSqlAccess } = await import('./bootstrap-sql-entra-users.mjs')
          if (!workloadIdentities) {
            workloadIdentities = await Promise.all(configuration.includedStacks.map(async stack => {
              const suffix = stack.at(-1), resourceId = await terraformOutput('shared', `identity_stack_${suffix}_id`)
              if (typeof resourceId !== 'string'
                || !resourceId.toLowerCase().startsWith(`/subscriptions/${configuration.subscriptionId.toLowerCase()}/resourcegroups/`))
                failure('configuration_invalid', 'Included runtime workload identity is outside the declared subscription.')
              const identity = await run(['identity', 'show', '--ids', resourceId, '--output', 'json'])
              const principalId = await terraformOutput('shared', `identity_stack_${suffix}_principal_id`)
              const clientId = await terraformOutput('shared', `identity_stack_${suffix}_client_id`)
              if (identity?.id?.toLowerCase() !== resourceId.toLowerCase() || identity.tenantId !== candidate.tenantId
                || !uuid.test(identity.principalId ?? '') || !uuid.test(identity.clientId ?? '') || !identity.name
                || identity.principalId !== principalId || identity.clientId !== clientId)
                failure('configuration_invalid', 'Included workload identity read-back is incomplete or targets another tenant/resource.')
              return { stack, resourceId, name: identity.name, objectId: identity.principalId, clientId: identity.clientId }
            }))
          }
          return workloadAccess = await readWorkloadSqlAccess(pool, workloadIdentities)
        }
        const currentInventory = () => {
          const transition = journal.snapshot().transition
          return [...new Map([...transition.beforeImages, ...(transition.grantObservations ?? [])]
            .map(grant => [`${grant.plane}/${grant.id}`, grant])).values()]
        }
        const obsolete = () => currentInventory().filter(grant => grant.present !== false && grant.principalObjectId !== selected
          && (grant.plane !== 'sql' || currentInventory().some(prior =>
            prior.plane === 'application' && ['admin', 'admin_mapping'].includes(prior.permission) && prior.principalObjectId === grant.principalObjectId)
            || grant.principalObjectId === (journal.snapshot().transition.priorConfiguration?.groupObjectId
              ?? journal.snapshot().transition.priorConfiguration?.legacyIndividualObjectId)))
        const disposition = grant => grantRetirementDisposition(journal.snapshot(), grant.id, grant.plane)
        const readGrant = async grant => (await readInventory()).find(row => row.id === grant.id && row.plane === grant.plane) ?? null
        const retireApplications = async () => {
          for (const intent of journal.snapshot().transition.operations.filter(row => row.result === 'pending'
            && /^(retire\.application:|retire\.directory:)/.test(row.operation))) {
            await journal.reconcilePending(intent.id, async () => readGrant(intent.before),
              async (_item, actual) => !actual ? 'applied' : hash(actual) === intent.beforeHash ? 'not-applied' : 'ambiguous')
          }
          await observeAdministrationGrantDrift({ journal, readInventory })
          const { retireAdministrationApplicationGrant } = await import('./manage-entra-role-data.mjs')
          for (const grant of obsolete().filter(grant => grant.plane !== 'sql')) {
            const action = disposition(grant)
            if (action === 'blocked-ownership-review') failure('grant_classification_required', 'Review the exact obsolete grant through classify-grant.')
            if (action !== 'eligible-for-reviewed-retirement') continue
            await recoverableAdministrationEffect(journal, `retire.${grant.plane}:${grant.id}`, () => readGrant(grant),
              actual => actual === null,
              async () => {
                await mirrorJournal()
                if (grant.plane === 'application') await retireAdministrationApplicationGrant({ pool, journal, grant })
                else await graph(`https://graph.microsoft.com/v1.0/servicePrincipals/${objectId(grant.resource)}/appRoleAssignedTo/${encodeURIComponent(grant.id)}`,
                  { method: 'DELETE' })
              })
          }
          if (!configuration.reuse) {
            const grants = obsolete().filter(grant => grant.plane === 'directory'
              && disposition(grant) === 'eligible-for-reviewed-retirement')
            await recoverableAdministrationEffect(journal, 'retire.terraform',
              () => terraformOutput('shared', 'entra_administration_stage'), stage => stage === 'retire',
              async () => {
                await journal.assertLease()
                await terraform('retire', await readSql(), grants)
              })
          }
        }
        const retireSql = async () => {
          for (const intent of journal.snapshot().transition.operations.filter(row => row.result === 'pending'
            && row.operation.startsWith('retire.sql:'))) {
            const before = intent.before
            await journal.reconcilePending(intent.id, async () => (await readInventory()).filter(actual =>
              before.some(row => row.id === actual.id && row.principalSid === actual.principalSid)),
            async (_item, actual) => !actual.length ? 'applied' : actual.length === before.length
              && actual.every(row => before.some(old => old.id === row.id && old.principalSid === row.principalSid
                && old.resource === row.resource && old.permission === row.permission)) ? 'not-applied' : 'ambiguous')
          }
          await observeAdministrationGrantDrift({ journal, readInventory })
          const { retireAdministrationSqlPrincipal } = await import('./bootstrap-sql-entra-users.mjs')
          const groups = Map.groupBy(obsolete().filter(grant => grant.plane === 'sql'), grant => grant.principalSid)
          for (const [principalSid, inventory] of groups) {
            const dispositions = inventory.map(disposition)
            if (dispositions.includes('blocked-ownership-review'))
              failure('grant_classification_required', 'Review ambiguous obsolete SQL ownership through classify-grant.')
            if (!dispositions.includes('eligible-for-reviewed-retirement')) continue
            const removable = inventory.filter((_, index) => dispositions[index] === 'eligible-for-reviewed-retirement')
            const read = async () => (await readInventory()).filter(actual => removable.some(grant =>
              grant.id === actual.id && grant.principalSid === actual.principalSid))
            await recoverableAdministrationEffect(journal, `retire.sql:${principalSid}`, read,
              actual => actual.length === 0, async () => {
                await mirrorJournal()
                await retireAdministrationSqlPrincipal({ pool, journal, principalObjectId: inventory[0].principalObjectId,
                  principalSid, inventory, dispositions })
              })
          }
        }
        return {
          journal, repository, graph, arm, readInventory, readRuntime, readActual, setPhase, mirrorJournal,
          prepareWorkloadAccess: async () => {
            console.error('[STEP] Checking included runtime SQL users and roles')
            await recoverableAdministrationEffect(journal, 'workload.bootstrap', readWorkloadAccess,
              rows => rows.length === configuration.includedStacks.length && rows.every(row => !row.missing.length),
              async () => {
                const enabled = (env.AZ_SQL_BOOTSTRAP_ENABLED || 'TRUE').toUpperCase()
                if (!['TRUE', 'FALSE'].includes(enabled))
                  failure('configuration_invalid', 'AZ_SQL_BOOTSTRAP_ENABLED must be TRUE or FALSE.')
                if (enabled === 'FALSE') {
                  const message = 'Runtime SQL users or roles are missing while AZ_SQL_BOOTSTRAP_ENABLED=FALSE; enable TRUE only with approved SQL user/role provisioning, or have the SQL operator provision them first.'
                  throw Object.assign(new Error(message), { code: 'sql_workload_access_required', operatorMessage: message,
                    sqlTarget: { server: expectedFqdn, database: env.SQL_DATABASE_NAME },
                    workloadAccess: workloadAccess.map(row => ({ ...row,
                      identityName: workloadIdentities.find(identity => identity.stack === row.stack).name })) })
                }
                const { runSqlBootstrap } = await import('./bootstrap-sql-entra-users.mjs')
                const sqlPrincipal = await terraformOutput('shared', 'sql_directory_resolution_principal_id')
                await journal.assertLease()
                for (const row of workloadAccess.filter(row => row.missing.length))
                  console.error(`[STEP] Provisioning SQL access for ${row.stack} (${workloadIdentities.find(identity => identity.stack === row.stack).name}): ${row.missing.join(', ')}; no application table initialization`)
                await runSqlBootstrap({ tenantId: candidate.tenantId, subscriptionId: configuration.subscriptionId,
                  server: expectedFqdn, database: env.SQL_DATABASE_NAME, sqlTarget: configuration.sqlTarget,
                  purpose: 'workload', mode: 'apply', sqlServerPrincipalId: sqlPrincipal,
                  identityNames: workloadIdentities.map(identity => identity.name),
                  identityClientIds: workloadIdentities.map(identity => identity.clientId) }, { run })
              })
          },
          recordPreparedProvenance: async () => {
            await mirrorJournal()
            await persistPreparedGrantProvenance({ pool, repository, journal })
          },
          prepareLegacyAuthority: async () => {
            const baseline = journal.snapshot().transition.priorConfiguration
            if (!baseline?.legacyUnversioned) return
            // This is an exact metadata import of already-existing legacy
            // authority, not candidate promotion or a new grant. It happens
            // before deploying runtimes that require a committed generation.
            const read = async () => await readPersistedCommitted() ?? null
            await recoverableAdministrationEffect(journal, 'legacy.authority.import', read,
              actual => actual?.id === candidate.id && actual.mode === 'individual'
                && actual.legacyIndividualObjectId === baseline.legacyIndividualObjectId
                && actual.authorityVersion === baseline.authorityVersion,
              async () => {
                await db.initializeDatabase()
                await journal.assertLease()
                await sqlQuery(pool, `SET XACT_ABORT ON; BEGIN TRANSACTION;
 IF EXISTS(SELECT 1 FROM talentmatch.SystemAdministrationConfigurations WITH(UPDLOCK,HOLDLOCK)
   WHERE EnvironmentKey=@environment AND TenantId=@tenant AND SqlTargetKey=@target)
   THROW 51010,'Committed authority appeared during legacy import; no overwrite.',1;
 IF NOT EXISTS(SELECT 1 FROM talentmatch.RoleAssignments WITH(UPDLOCK,HOLDLOCK)
   WHERE Id=@grant AND TenantId=@tenant AND UserObjectId=@principal AND Source='bootstrap' AND Role='admin'
   AND Status='active' AND OrganizationId IS NULL AND DepartmentId IS NULL AND RoleGroupMappingId IS NULL)
   THROW 51010,'Legacy authority changed; no new authority is inferred.',1;
 IF (SELECT COUNT(*) FROM talentmatch.RoleAssignments WITH(UPDLOCK,HOLDLOCK) WHERE TenantId=@tenant
   AND Source='bootstrap' AND Role='admin' AND Status='active' AND OrganizationId IS NULL AND DepartmentId IS NULL)<>1
   THROW 51010,'Legacy authority is no longer unique; no selection is guessed.',1;
 INSERT INTO talentmatch.SystemAdministrationConfigurations(Id,EnvironmentKey,TenantId,SqlTargetKey,Mode,GroupObjectId,
 LegacyIndividualObjectId,SystemRoleGroupMappingId,InitialOrganizationId,InitialDepartmentId,AuthorityVersion,
 CommittedTransitionId,CommittedAt,CommittedBy)
 VALUES(@id,@environment,@tenant,@target,'individual',NULL,@principal,NULL,@organization,@department,@version,NULL,SYSUTCDATETIME(),@owner);
 INSERT INTO talentmatch.ProcessingEvents(Id,Actor,Action,EntityType,EntityId,DetailsJson,Timestamp,CorrelationId)
 VALUES(@audit,@owner,'auth.admin.legacy-authority.imported','Administration',@transition,
 N'{"authorityChanged":false,"result":"preserved"}',SYSUTCDATETIME(),@transition);
 COMMIT;`, { id: candidate.id, environment: target.environmentKey, tenant: target.tenantId,
                  target: target.sqlTargetKey, principal: baseline.legacyIndividualObjectId, grant: baseline.legacyBootstrapGrantId,
                  organization: baseline.initialOrganizationId, department: baseline.initialDepartmentId,
                  version: baseline.authorityVersion, owner: journal.snapshot().owner,
                  audit: randomUUID(), transition: journal.snapshot().transition.id })
              })
          },
          prepareInfrastructure: async () => {
            const before = await readSql()
            const priorAdministrator = before ?? { properties: {
              sid: env.ENTRA_PRIOR_SQL_ADMIN_OBJECT_ID, login: env.ENTRA_PRIOR_SQL_ADMIN_LOGIN,
            } }
            if (!priorAdministrator.properties.sid || !priorAdministrator.properties.login)
              failure('configuration_invalid', 'Fresh preparation requires an explicit inventoried initial SQL operator designation.')
            const databaseId = databaseResource?.id
            const read = async () => {
              let actualDatabase
              try { actualDatabase = await arm(databaseResourcePath, { method: 'GET' }) }
              catch (error) { if (error.status !== 404) throw error; actualDatabase = null }
              const binding = await reconcileEntraAdministration({ graph, configuration,
                allowPendingRuntimeConsent: configuration.grantRuntimeReaderConsent === true })
              const ownership = configuration.grantRuntimeReaderConsent
                ? inspectRuntimeReaderTerraformState({ runtimeConsent: binding.runtimeConsent, state: await sharedTerraformState() })
                : null
              return { administrator: await readSql(), databaseId: actualDatabase?.id ?? null,
                bindingIncomplete: [...binding.incomplete, ...(ownership && !ownership.ready ? ['runtime_consent_state'] : [])],
                runtimeReaderAssignments: binding.runtimeConsent.assignments, runtimeReaderTerraformState: ownership?.managed ?? null,
                runtimeReaderCoordinates: await readRuntimeReaderCoordinates(),
                runtimeConfiguration: await Promise.all(configuration.deployStacks.map(readRuntimeConfiguration)),
                deployedAppNames: await Promise.all(configuration.deployStacks.map(stack => terraformOutput(stack, 'app_name'))) }
            }
            const actual = await recoverableAdministrationEffect(journal, 'infrastructure.prepare', read,
              actual => Boolean(actual.databaseId) && (!databaseId || actual.databaseId === databaseId)
                && actual.administrator?.properties?.sid === priorAdministrator.properties.sid
                && actual.bindingIncomplete.length === 0 && runtimeReaderCoordinatesMatch(configuration, actual.runtimeReaderCoordinates)
                && actual.runtimeConfiguration.every(Boolean)
                && actual.deployedAppNames.every(Boolean),
              () => terraform('prepare', priorAdministrator))
            databaseResource = { id: actual.databaseId }
            console.error('[STEP] Reconnecting application SQL after infrastructure preparation')
            await withAdministrationDeadline('application SQL pool refresh', () => db.closeAzureSqlPool(),
              { timeoutMs: 30_000, code: 'sql_cleanup_timeout' })
            pool = await withAdministrationDeadline('fresh application SQL connection', () => db.getPool(),
              { timeoutMs: 900_000, code: 'sql_operation_timeout' })
            await assertSqlTargetConnection(pool, { serverName: env.SQL_SERVER_NAME, databaseName: env.SQL_DATABASE_NAME })
            for (const stack of configuration.includedStacks) {
              const key = stack === 'stack-a' ? 'STACK_A_URL' : 'STACK_B_URL'
              env[key] ||= await terraformOutput(stack, 'app_url')
            }
          },
          validateIndividualPreparation: async () => {
            if (pool && await hasTable('talentmatch.Users')) {
              const users = (await sqlQuery(pool, `SELECT IsActive FROM talentmatch.Users WHERE AuthenticationProvider='entra'
                AND EntraTenantId=@tenant AND EntraObjectId=@actor`, { tenant: candidate.tenantId, actor: selected })).recordset
              if (users.some(user => ![1, true].includes(user.IsActive)))
                failure('identity_disabled', 'The selected individual is locally disabled; preparation cannot restore grants or reactivate it.')
            }
            const current = await readCommitted()
            if (current?.mode !== 'group') return
            const snapshots = [journal.snapshot().transition, ...journal.snapshot().history]
            const proven = (plane, permission, resource) => snapshots.flatMap(transition =>
              (transition.beforeImages ?? []).filter(grant => grant.plane === plane && grant.principalObjectId === selected
                && grant.permission === permission && grant.resource === resource
                && (grant.managementSource === 'deployment' || grant.managementSource === 'unknown'
                  && transition.provenance?.some(review => review.inventoryId === grant.id
                    && review.plane === plane && review.reviewedBeforeHash === grant.beforeHash
                    && review.managementSource === 'deployment'))))
            const bootstrap = proven('application', 'admin', candidate.sqlTargetKey).filter(grant => grant.source === 'bootstrap')
            const active = (await sqlQuery(pool, `SELECT Id FROM talentmatch.RoleAssignments WHERE TenantId=@tenant
              AND UserObjectId=@actor AND Source='bootstrap' AND Role='admin' AND Status='active'
              AND OrganizationId IS NULL AND DepartmentId IS NULL AND RoleGroupMappingId IS NULL`,
            { tenant: candidate.tenantId, actor: selected })).recordset
            const direct = await readDirectAdminAssignmentCount({ graph, resourceId: configuration.apiServicePrincipalObjectId,
              principalId: selected, appRoleId: configuration.adminAppRoleId })
            if (active.length > 1 || direct > 1) failure('grant_classification_required', 'Candidate prerequisites are ambiguous.')
            if (active.length === 1) selectedBootstrapGrantId = active[0].Id
            else {
              if (new Set(bootstrap.map(grant => grant.id)).size !== 1)
                failure('grant_classification_required', 'Missing bootstrap prerequisite requires one exact proven deployment-owned grant.')
              restoredBootstrapGrantId = selectedBootstrapGrantId = bootstrap[0].id
            }
            if (!direct && !proven('directory', configuration.adminAppRoleId, configuration.apiServicePrincipalObjectId).length)
              failure('grant_classification_required', 'Missing direct Admin prerequisite requires exact reviewed deployment provenance.')
          },
          reconcileAbandonedIntents: async () => {
            const oldId = journal.snapshot().transition.id
            for (const item of journal.snapshot().transition.operations.filter(row => row.result === 'pending'
              && !['transition.supersede', 'supersession.replacement-lease'].includes(row.operation))) {
              const operation = item.operation
              let read, classify
              if (operation === 'sql.administrator.switch') {
                read = readSql
                classify = async (_intent, actual) => actual?.properties?.sid === selected ? 'applied'
                  : actual?.properties?.sid === item.before?.properties?.sid
                    && actual?.properties?.tenantId === item.before?.properties?.tenantId ? 'not-applied' : 'ambiguous'
              } else if (operation.startsWith('entra.assignment.prepare:')) {
                const [, resource, principal, role] = operation.split(':')
                read = async () => (await completePages(graph, `servicePrincipals/${objectId(resource)}/appRoleAssignedTo`))
                  .filter(row => row.principalId === principal && row.resourceId === resource && row.appRoleId === role)
                classify = async (_intent, rows) => rows.length === 1 ? 'applied' : rows.length === 0 ? 'not-applied' : 'ambiguous'
              } else if (operation.startsWith('entra.claims.prepare:')) {
                const id = objectId(operation.split(':')[1])
                read = () => graph(`https://graph.microsoft.com/v1.0/applications/${id}?$select=id,groupMembershipClaims,optionalClaims`, { method: 'GET' })
                classify = async (_intent, row) => row?.groupMembershipClaims === 'ApplicationGroup'
                  && Object.values(row.optionalClaims ?? {}).every(claims => Array.isArray(claims)
                    && claims.every(claim => claim.name !== 'groups' || !claim.additionalProperties?.length)) ? 'applied'
                  : hash(row) === item.beforeHash ? 'not-applied' : 'ambiguous'
              } else if (operation.startsWith('runtime.prepare:')) {
                const stack = operation.split(':')[1]
                if (!['stack-a', 'stack-b'].includes(stack)) failure('operation_reconciliation_required', 'Unrecognized abandoned runtime.')
                read = () => readRuntime(stack)
                classify = async (_intent, row) => row?.administrationContract === 'shared-authority-v1'
                  && row.candidateRuntimeVersion === candidate.verificationRuntimes[stack]
                  && row.capabilityInventoryVersion === candidate.capabilityInventoryVersion ? 'applied'
                  : hash(row) === item.beforeHash ? 'not-applied' : 'ambiguous'
              } else if (['schema.prepare', 'supersession.schema'].includes(operation)) {
                read = async () => ({ administrationContract: await hasTable('talentmatch.VerificationReceipts')
                  && await hasTable('talentmatch.ManagedGrantProvenance') ? 'shared-authority-v1' : null })
                classify = async (_intent, row) => row.administrationContract ? 'applied'
                  : hash(row) === item.beforeHash ? 'not-applied' : 'ambiguous'
              } else if (operation === 'foundation.prepare') {
                read = async () => ({ administrator: await readSql(), outputs: await readAdministrationFoundationOutputs(env) })
                classify = async (_intent, row) => row.administrator?.properties?.sid === item.before.administrator?.properties?.sid
                  && Object.values(row.outputs).every(value => typeof value === 'string' && value) ? 'applied'
                  : hash(row) === item.beforeHash ? 'not-applied' : 'ambiguous'
              } else if (operation.startsWith('runtime.selected.prepare:')) {
                const stack = operation.split(':')[1], artifact = journal.snapshot().transition.selectedArtifacts?.[stack]
                if (!['stack-a', 'stack-b'].includes(stack) || !artifact)
                  failure('operation_reconciliation_required', 'The interrupted selected deployment lacks its exact artifact descriptor.')
                read = () => readRuntime(stack)
                classify = async (_intent, row) => row?.version === artifact.version ? 'applied'
                  : hash(row) === item.beforeHash ? 'not-applied' : 'ambiguous'
              } else if (operation === 'workload.bootstrap') {
              read = readWorkloadAccess
              // Baseline grants are additive/idempotent and all identities are
              // re-resolved by immutable resource/SID. Never replay old authority.
              classify = async (_intent, rows) => rows.every(row => !row.missing.length) ? 'applied' : 'not-applied'
              } else if (operation === 'candidate.stage') {
                read = () => repository.getTransition(oldId)
                classify = async (_intent, row) => row?.id === oldId && hash(row.candidateConfiguration) === hash(candidate)
                  ? 'applied' : !row ? 'not-applied' : 'ambiguous'
            } else if (operation.startsWith('provenance.prepare:')) {
              const id = operation.slice('provenance.prepare:'.length)
              read = async () => (await sqlQuery(pool, 'SELECT * FROM talentmatch.ManagedGrantProvenance WHERE Id=@id', { id })).recordset[0] ?? null
              classify = async (_intent, row) => !row ? 'not-applied'
                  : rowValue(row, 'OriginatingTransitionId') === oldId ? 'applied' : 'ambiguous'
              } else if (operation === 'candidate.bootstrap.prepare') {
                read = async () => candidate.mode === 'group'
                  ? (await sqlQuery(pool, `SELECT Id FROM talentmatch.RoleGroupMappings WHERE Id=@id AND Enabled=1
                      AND TenantId=@tenant AND GroupObjectId=@principal AND Purpose='system_admin' AND Role='admin'
                      AND OrganizationId IS NULL AND DepartmentId IS NULL`,
                    { id: candidate.systemRoleGroupMappingId, tenant: candidate.tenantId, principal: selected })).recordset[0] ?? null
                  : (await sqlQuery(pool, `SELECT Id FROM talentmatch.RoleAssignments WHERE ManagedTransitionId=@transition
                      AND TenantId=@tenant AND UserObjectId=@principal AND Source='bootstrap' AND Role='admin'
                      AND Status='active' AND OrganizationId IS NULL AND DepartmentId IS NULL`,
                    { transition: oldId, tenant: candidate.tenantId, principal: selected })).recordset[0] ?? null
                classify = async (_intent, row) => row ? 'applied' : 'not-applied'
              } else if (operation === 'verify-sql-bootstrap-probe') {
                if (!/^__AdministrationVerification_[0-9a-f]{32}$/.test(item.before?.probe ?? ''))
                  failure('operation_reconciliation_required', 'Invalid abandoned SQL probe identity.')
                read = async () => (await sqlQuery(pool,
                  "SELECT CASE WHEN OBJECT_ID(@probe,'U') IS NULL THEN 0 ELSE 1 END AS ProbeExists",
                  { probe: `talentmatch.${item.before.probe}` })).recordset[0]?.ProbeExists
                classify = async (_intent, exists) => Number(exists) === 0 ? 'not-applied' : 'ambiguous'
              } else if (operation.startsWith('verify-application:') || operation === 'verify-self-sql-receipt') {
                const stack = operation.startsWith('verify-application:') ? operation.split(':')[1] : 'sql'
                read = async () => (await sqlQuery(pool, `SELECT TOP(1) * FROM talentmatch.VerificationReceipts
                  WHERE TransitionId=@transition AND Stack=@stack AND MemberObjectId=@actor ORDER BY VerifiedAt DESC`,
                  { transition: oldId, stack, actor: item.before.actor })).recordset[0] ?? null
                classify = async (_intent, row) => !row ? 'not-applied'
                  : rowValue(row, 'Mode') === candidate.mode && rowValue(row, 'PrincipalObjectId') === selected
                    && Number(rowValue(row, 'CandidateVersion')) === candidate.authorityVersion ? 'applied' : 'ambiguous'
              } else if (operation === 'authority.cas') {
                read = readCommitted
                classify = async (_intent, row) => row?.committedTransitionId === oldId
                  && row.authorityVersion === candidate.authorityVersion ? 'applied'
                  : (row?.authorityVersion ?? 0) < candidate.authorityVersion ? 'not-applied' : 'ambiguous'
              } else if (operation.startsWith('retire.application:') || operation.startsWith('retire.directory:') || operation.startsWith('retire.sql:')) {
                const before = Array.isArray(item.before) ? item.before : [item.before]
                const identity = row => [row.id, row.plane, row.principalObjectId, row.principalSid ?? null, row.resource, row.permission]
                read = async () => (await readInventory()).filter(row => before.some(grant => grant.id === row.id && grant.plane === row.plane))
                classify = async (_intent, rows) => !rows.length ? 'applied'
                  : rows.length === before.length && rows.every(row => before.some(grant => hash(identity(grant)) === hash(identity(row))))
                    ? 'not-applied' : 'ambiguous'
              } else if (operation === 'retire.terraform') {
                read = () => terraformOutput('shared', 'entra_administration_stage')
                classify = async (_intent, stage) => stage === 'retire' ? 'applied'
                  : stage === item.before ? 'not-applied' : 'ambiguous'
              } else if (operation === 'infrastructure.prepare') {
                read = async () => {
                  let database
                  try { database = await arm(databaseResourcePath, { method: 'GET' }) }
                  catch (error) { if (error.status !== 404) throw error; database = null }
                  return { administrator: await readSql(), databaseId: database?.id ?? null,
                    outcome: 'abandoned-preparation-not-replayed' }
                }
                classify = async (_intent, row) => {
                  const expected = item.before?.administrator?.properties?.sid ?? env.ENTRA_PRIOR_SQL_ADMIN_OBJECT_ID
                  return (item.before?.databaseId == null || item.before.databaseId === row.databaseId)
                    && (!row.administrator && !item.before?.administrator
                      || row.administrator?.properties?.sid === expected) ? 'not-applied' : 'ambiguous'
                }
              } else if (operation === 'final.readback') {
                read = async () => ({ observationalOnly: true, committed: await readCommitted(), sqlAdministrator: await readSql() })
                classify = async () => 'not-applied' // No stateful effect existed to replay.
              } else failure('operation_reconciliation_required', 'The abandoned intent needs an exact plane read-back; no blind replay or assumed success.')
              await journal.reconcilePending(item.id, read, classify)
            }
          },
          readSchema: async () => {
            const columns = (await sqlQuery(pool, `SELECT COL_LENGTH(N'talentmatch.AdministrationTransitions',N'SupersededByTransitionId') AS SupersessionColumn`)).recordset[0]
            return { administrationContract: await hasTable('talentmatch.VerificationReceipts')
              && await hasTable('talentmatch.ManagedGrantProvenance') && columns?.SupersessionColumn ? 'shared-authority-v1' : null }
          },
          initializeSchema: () => db.initializeDatabase(),
          packageRuntime,
          deployRuntime: async (stack, prepared) => {
            const artifact = prepared ?? await packageRuntime(stack)
            if (prepared && hash(await artifactMetadata(stack)) !== hash(prepared))
              failure('runtime_incompatible', 'Retrieve the exact recorded deployment artifact before resuming; it cannot be replaced by another build.')
            const name = await terraformOutput(stack, 'app_name')
            if (!name) failure('runtime_incompatible', 'The selected runtime infrastructure has not been provisioned.')
            const output = await run(['webapp', 'show', '--resource-group', env.RESOURCE_GROUP, '--name', name,
              '--output', 'json'])
            if (!output?.id || !output?.name || output.type?.toLowerCase() !== 'microsoft.web/sites')
              failure('runtime_incompatible', 'Explicit selected runtime resource coordinates are required.')
            try {
              await command(['-c', `
set -euo pipefail
source infra/scripts/lib/common.sh
validate_azure_context
validate_runtime_administration_settings "$ADMIN_STACK_LETTER" "$ADMIN_APP_NAME"
`], { ADMIN_STACK_LETTER: stack.at(-1), ADMIN_APP_NAME: output.name, ADMIN_COMMAND_STEP: `${stack}:settings` })
            } catch (error) {
              if (error.code !== 'runtime_deployment_failed') throw error
              failure('runtime_incompatible', 'The selected app settings or managed identity could not be verified; no package was uploaded.')
            }
            await command(['-c', 'exec az webapp deploy --ids "$ADMIN_APP_ID" --src-path "$ADMIN_ARTIFACT" --type zip --output none'],
              { ADMIN_APP_ID: output.id, ADMIN_ARTIFACT: resolve(`artifacts/${stack}.zip`), ADMIN_COMMAND_STEP: `${stack}:upload` })
            for (let attempt = 0; attempt < 60; attempt++) {
              const metadata = await readRuntime(stack)
              if (metadata?.version === artifact.version && metadata.administrationContract === 'shared-authority-v1') return
              await new Promise(resolve => setTimeout(resolve, 5000))
            }
            failure('runtime_incompatible', 'The uploaded build has not passed runtime read-back; resume the same deployment after checking startup.')
          },
          readCandidate: () => withAdministrationDeadline('candidate transition read',
            () => repository.getTransition(journal.snapshot().transition.id), { code: 'sql_operation_timeout' }),
          stageCandidate: async descriptor => {
            const time = new Date().toISOString()
            await repository.stage({ id: journal.snapshot().transition.id,
              targetKey: `${target.environmentKey}/${target.sqlTargetKey}`, desiredFingerprint: journal.snapshot().transition.desiredFingerprint,
              priorConfiguration: await readCommitted() ?? null, candidateConfiguration: descriptor, phase: 'preflight',
              committedVersion: descriptor.authorityVersion - 1, candidateVersion: descriptor.authorityVersion,
              leaseOwner: journal.snapshot().owner, leaseExpiresAt: new Date(Date.now() + 50_000).toISOString(),
              fencingToken: journal.fencingToken, externalOperations: [], priorSqlAdministrator: await readSql(),
              grantInventory: journal.snapshot().transition.beforeImages, startedAt: time, updatedAt: time,
              actorId: journal.snapshot().owner, correlationId: journal.snapshot().transition.id, failureCode: null })
          },
          readSeed: async () => {
            const mapping = candidate.mode === 'group' ? (await sqlQuery(pool,
              "SELECT Id FROM talentmatch.RoleGroupMappings WHERE Id=@id AND Enabled=1 AND Purpose='system_admin'",
              { id: candidate.systemRoleGroupMappingId })).recordset[0] : (await sqlQuery(pool,
              `SELECT Id FROM talentmatch.RoleAssignments WHERE ManagedTransitionId=@transition
                AND UserObjectId=@actor AND Role='admin' AND Source='bootstrap' AND Status='active'`,
              { transition: journal.snapshot().transition.id, actor: candidate.legacyIndividualObjectId })).recordset[0]
            return mapping ? { transitionId: journal.snapshot().transition.id, mode: candidate.mode,
              principalObjectId: candidate.groupObjectId ?? candidate.legacyIndividualObjectId } : null
          },
          seedCandidate: async () => {
            // Phase must be mirrored before the existing pending seed can run.
            await setPhase('prepared')
            const { runBootstrapSeed, prepareGroupCandidateContext } = await import('./seed-entra-admin-data.mjs')
            const principal = await validateAdministrationPrincipal({ graph, ...configuration })
            if (candidate.mode === 'group') {
              await prepareGroupCandidateContext({ pool, sql: db.sql, journal, principal,
                organizationName: env.ENTRA_BOOTSTRAP_ORGANIZATION_NAME,
                departmentName: env.ENTRA_BOOTSTRAP_DEPARTMENT_NAME })
              return
            }
            const actor = candidate.legacyIndividualObjectId
            const user = principal.users.find(user => user.id === actor)
            if (!user) failure('verification_incomplete', 'An explicit eligible verifier is required for candidate bootstrap.')
            await runBootstrapSeed({ pool, sql: db.sql, mode: 'apply', configuration: {
              tenantId: candidate.tenantId, objectId: actor, groupObjectId: candidate.groupObjectId,
              username: user.userPrincipalName, fullName: user.displayName, email: user.mail || user.userPrincipalName,
              organizationName: env.ENTRA_BOOTSTRAP_ORGANIZATION_NAME, departmentName: env.ENTRA_BOOTSTRAP_DEPARTMENT_NAME,
              transitionId: journal.snapshot().transition.id, fencingToken: journal.fencingToken,
              leaseOwner: journal.snapshot().owner, environmentKey: target.environmentKey, sqlTargetKey: target.sqlTargetKey,
              initialOrganizationId: candidate.initialOrganizationId, initialDepartmentId: candidate.initialDepartmentId,
              restoredBootstrapGrantId: restoredBootstrapGrantId ?? null,
              selectedBootstrapGrantId: selectedBootstrapGrantId ?? null,
            }, verifyMember: async () => principal })
          },
          managedSwitch: async before => terraform('sql_switched', before),
          verify: async () => {
            if (configuration.operatorObjectId !== configuration.verificationActor) {
              await readVerificationBundle({ pool, journal, actor: configuration.verificationActor })
              return // Consume only fresh persisted proof; never borrow this member's bearer.
            }
            return coordinateMemberVerification({ journal, tenantId: configuration.tenantId,
            subscriptionId: configuration.subscriptionId, objectId: configuration.verificationActor,
            server: env.SQL_SERVER_FQDN || `${env.SQL_SERVER_NAME}.database.windows.net`,
            database: env.SQL_DATABASE_NAME, sqlTarget: configuration.sqlTarget,
            apiTargets: configuration.includedStacks.map(stack => ({ stack, url: runtimeUrl(stack),
              scope: `${env.ENTRA_API_IDENTIFIER_URI?.replace(/\/+$/, '')}/${env.ENTRA_API_SCOPE ?? 'access_as_user'}`,
              audience: configuration.apiAppClientId })) }, { run })
          },
          promotionProof: async () => {
            const principal = await validateAdministrationPrincipal({ graph, ...configuration })
            if (!principal.users.some(user => user.id === configuration.verificationActor))
              failure('principal_ineligible', 'Fresh replacement actor evidence was revoked.')
            if (candidate.mode === 'individual') {
              const bindings = await readDirectAdminAssignmentCount({ graph, resourceId: configuration.apiServicePrincipalObjectId,
                principalId: selected, appRoleId: configuration.adminAppRoleId })
              // The registered-client API receipt proves the member's Admin
              // claim; the operator re-reads current direct binding/identity.
              await readVerificationBundle({ pool, journal, actor: selected })
              const assignment = (await sqlQuery(pool, `SELECT Id FROM talentmatch.RoleAssignments
                WHERE ManagedTransitionId=@transition AND UserObjectId=@actor AND TenantId=@tenant
                AND Source='bootstrap' AND Role='admin' AND Status='active'
                AND OrganizationId IS NULL AND DepartmentId IS NULL AND RoleGroupMappingId IS NULL`,
              { transition: journal.snapshot().transition.id, actor: selected, tenant: candidate.tenantId })).recordset
              if (bindings !== 1 || assignment.length !== 1)
                failure('principal_ineligible', 'Exact individual direct binding, claim and candidate bootstrap proof are required.')
              return { memberObjectId: selected, proof: { mode: 'individual', tenantId: candidate.tenantId,
                objectId: selected, accountEnabled: true, userType: 'Member', directAdminRoleBinding: true,
                adminClaim: true, bootstrapAssignmentId: assignment[0].Id,
                collectionStartedAt: new Date(principal.collectedAt).toISOString(),
                expiresAt: new Date(principal.expiresAt).toISOString() } }
            }
            return { memberObjectId: configuration.verificationActor, proof: { mode: 'group', evidence: {
              tenantId: candidate.tenantId, groupObjectId: candidate.groupObjectId, actorObjectId: configuration.verificationActor,
              authorityVersion: candidate.authorityVersion, collectionStartedAt: new Date(principal.collectedAt).toISOString(),
              collectedAt: new Date().toISOString(), expiresAt: new Date(principal.expiresAt).toISOString(),
              complete: true, compositionValidated: true, directMemberObjectIds: principal.directMemberObjectIds,
              eligibleUserObjectIds: principal.users.map(user => user.id), accountEnabled: true, userType: 'Member',
            } } }
          },
          retireApplications, retireSql,
          finalReadback: async () => {
            if (!configuration.verificationActor)
              failure('verification_incomplete', 'Final read-back requires a fresh selected-actor SQL connection and each committed API.')
            await readVerificationBundle({ pool, journal, actor: configuration.verificationActor, includeApplications: false })
            await readCommittedApplicationReadbacks({ pool, journal, actor: configuration.verificationActor })
            const binding = await reconcileEntraAdministration({ graph, configuration })
            if (!binding.principal.users.some(user => user.id === configuration.verificationActor))
              failure('principal_ineligible', 'The final proof actor is no longer an eligible selected principal.')
            const workloads = await readWorkloadAccess()
            if (workloads.some(row => row.missing.length))
              failure('final_readback_incomplete', 'An included runtime lost required SQL workload grants.')
            const inventory = await readInventory()
            const remaining = obsolete().filter(grant => disposition(grant) === 'blocked-ownership-review'
              || disposition(grant) === 'eligible-for-reviewed-retirement'
                && inventory.some(actual => actual.plane === grant.plane && actual.id === grant.id)).length
            return { ...await readActual(), directory: binding.incomplete.length ? 'incomplete' : 'verified',
              bootstrap: 'verified',
              retirement: { remaining }, runtimes: Object.fromEntries(await Promise.all(
                configuration.includedStacks.map(async stack => [stack, await readRuntime(stack)]))) }
          },
        }
      },
    }
}

async function runAdministrationCli() {
    if (process.argv.length === 3 && process.argv[2] === 'apply') {
      try {
        const result = await runNormalAdministrationApply(process.env)
        printDeploymentOutcome(result)
        console.log(JSON.stringify(result))
        process.exitCode = result.exitCode
      } catch (error) {
        const result = {
          ready: false, converged: false, phase: 'incomplete',
          exitCode: administrationExitCode(error.code), recoveryCode: error.code ?? 'administration_transition_incomplete',
          incomplete: [error.code ?? 'administration_transition_incomplete'],
          failure: describeDeploymentFailure(error.code, {
            commandFailure: error.commandFailure, operatorMessage: error.operatorMessage,
            message: error.message, timedOutOperation: error.timedOutOperation,
          }), commandFailure: error.commandFailure,
          ...(error.cancellationCode ? { cancellationCode: error.cancellationCode } : {}),
        }
        printDeploymentOutcome(result)
        console.log(JSON.stringify(result))
        process.exitCode = error.statusCode === 409 || error.statusCode === 412 ? 8 : administrationExitCode(error.code)
      }
    } else if (process.argv.length === 5 && process.argv[2] === 'verify-member' && process.argv[3] === '--transition-id'
    && uuid.test(process.argv[4])) {
    const env = process.env
    let journal
    try {
      const account = azureCliJson(['account', 'show', '--output', 'json'])
      if (account.tenantId !== env.AZURE_TENANT_ID || account.id !== env.AZURE_SUBSCRIPTION_ID || account.user?.type?.toLowerCase() !== 'user')
        failure('azure_context_mismatch', 'Select the approved interactive CLI context before any journal or directory discovery.')
      journal = await openTransitionJournal({ physicalSqlTarget: administrationSqlTarget(env),
        targetKey: `${env.ENTRA_ADMIN_ENVIRONMENT_KEY}/${env.ENTRA_ADMIN_SQL_TARGET_KEY}`, tenantId: env.AZURE_TENANT_ID,
        owner: env.ENTRA_VERIFICATION_MEMBER_OBJECT_ID, transitionId: process.argv[4], resumeOnly: true })
      const candidate = parseCandidate(journal.snapshot().transition.candidateConfiguration)
      candidateRuntimes(deploymentAdministrationConfiguration(env), candidate)
      const apiTargets = Object.keys(candidate.verificationRuntimes ?? {}).map(stack => ({
        stack, url: env[stack === 'stack-a' ? 'STACK_A_URL' : 'STACK_B_URL'],
        scope: `${env.ENTRA_API_IDENTIFIER_URI?.replace(/\/+$/, '')}/${env.ENTRA_API_SCOPE ?? 'access_as_user'}`,
        audience: env.ENTRA_API_APP_CLIENT_ID,
      }))
      const result = await coordinateMemberVerification({ journal, apiTargets, tenantId: env.AZURE_TENANT_ID,
        subscriptionId: env.AZURE_SUBSCRIPTION_ID, objectId: env.ENTRA_VERIFICATION_MEMBER_OBJECT_ID,
        server: env.SQL_SERVER_FQDN || `${env.SQL_SERVER_NAME}.database.windows.net`, database: env.SQL_DATABASE_NAME,
        sqlTarget: { subscriptionId: env.AZURE_SUBSCRIPTION_ID, resourceGroup: env.SQL_RG, serverName: env.SQL_SERVER_NAME } })
      console.log(JSON.stringify(result))
    } catch (error) {
      console.error(`[administration] ${error.code ?? 'verification_incomplete'}: verification incomplete; refresh proof and resume the same transition.`)
      process.exitCode = 7
    } finally { if (journal) await journal.close() }
  } else if (process.argv[2] === 'classify-grant') {
    try { console.log(JSON.stringify(await runGrantClassification(process.argv.slice(3), process.env))) }
    catch (error) {
      console.error(`[administration] ${error.code ?? 'grant_classification_required'}: classification incomplete; no grants were changed.`)
      process.exitCode = 4
    }
  } else if (process.argv.length !== 3 || process.argv[2] !== 'preflight') {
    console.error('Usage: reconcile-entra-administration.mjs preflight (read-only; effects require injected durable fencing).')
    process.exitCode = 2
  } else {
  const env = process.env
  runAdministrationPlan(env).then(result => console.log(JSON.stringify(result))).catch(error => {
    console.error(`[administration] ${error.code ?? 'preflight_failed'}: ${error.message}`)
    process.exitCode = ({ configuration_invalid: 2, azure_context_mismatch: 3,
      directory_evidence_unavailable: 5, directory_evidence_expired: 5,
      external_readback_pending: 7, transition_fence_required: 8, administrator_drift: 8 })[error.code] ?? 4
  })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Finish module evaluation before helpers that import this module are loaded.
  runAdministrationCli().catch(error => {
    console.error(`[administration] ${error.code ?? 'administration_transition_incomplete'}: command cleanup failed; preserve the journal and inspect current state before retrying.`)
    process.exitCode = error.statusCode === 409 || error.statusCode === 412 ? 8 : administrationExitCode(error.code)
  })
}

/** Read-only create/reuse inventory of the selected runtime readers, not user assignment proof. */
export async function preflightRuntimeReaderPermissions({ graph, runtimePrincipalIds, allowPending = false }) {
  return preflightApplicationReads({ graph, principalIds: runtimePrincipalIds, permissions: runtimeReadPermissions,
    missingCode: 'runtime_consent_missing', allowPending })
}

export async function validateRuntimeReaderIdentities({ graph, principalIds, clientIds }) {
  if (!Array.isArray(principalIds) || !principalIds.length || !Array.isArray(clientIds)
    || principalIds.length !== clientIds.length || clientIds.some(id => typeof id !== 'string' || !id))
    failure('runtime_reader_missing', 'Each selected runtime reader requires its managed identity principal and client IDs.')
  for (const [index, principalId] of principalIds.entries()) {
    const principal = objectId(principalId), client = objectId(clientIds[index])
    const actual = await graph(`https://graph.microsoft.com/v1.0/servicePrincipals/${principal}?$select=id,appId,servicePrincipalType`,
      { method: 'GET' })
    if (typeof actual?.id !== 'string' || typeof actual.appId !== 'string'
      || actual.id.toLowerCase() !== principal || actual.appId.toLowerCase() !== client
      || actual.servicePrincipalType !== 'ManagedIdentity')
      failure('runtime_reader_mismatch', 'A selected runtime reader does not match the specified managed identity client and principal IDs.')
  }
}

export function runtimeReaderCoordinatesMatch(configuration, actual) {
  if (!Array.isArray(configuration.includedStacks) || !configuration.includedStacks.length
    || !Array.isArray(configuration.runtimePrincipalIds) || !Array.isArray(configuration.runtimeClientIds)
    || configuration.runtimePrincipalIds.length !== configuration.includedStacks.length
    || configuration.runtimeClientIds.length !== configuration.includedStacks.length
    || configuration.runtimePrincipalIds.some(id => typeof id !== 'string' || !id)
    || configuration.runtimeClientIds.some(id => typeof id !== 'string' || !id))
    failure('runtime_reader_missing', 'Each included stack requires its managed identity principal and client IDs.')
  if (!Array.isArray(actual) || actual.length !== configuration.includedStacks.length) return false
  const equalId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
  return actual.every((reader, index) => reader?.stack === configuration.includedStacks[index]
    && equalId(reader?.principalId, configuration.runtimePrincipalIds[index])
    && equalId(reader?.clientId, configuration.runtimeClientIds[index]))
}

export function inspectRuntimeReaderTerraformState({ runtimeConsent, state }) {
  if (!state?.values?.root_module || !Array.isArray(runtimeConsent?.assignments))
    failure('deployment_state_unavailable', 'Runtime consent Terraform state is unavailable.')
  const resources = module => {
    if (!module || (module.resources !== undefined && !Array.isArray(module.resources))
      || (module.child_modules !== undefined && !Array.isArray(module.child_modules)))
      failure('deployment_state_unavailable', 'Runtime consent Terraform state is incomplete.')
    return [...(module.resources ?? []), ...(module.child_modules ?? []).flatMap(resources)]
  }
  const managed = resources(state.values.root_module)
    .filter(resource => resource.type === 'azuread_app_role_assignment'
      && resource.address?.startsWith('module.entra.azuread_app_role_assignment.runtime_reader['))
    .map(resource => ({ address: resource.address, principalObjectId: resource.values?.principal_object_id,
      resourceObjectId: resource.values?.resource_object_id, appRoleId: resource.values?.app_role_id, id: resource.values?.id }))
    .sort((a, b) => a.address.localeCompare(b.address))
  const equalId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
  const ready = runtimeConsent.assignments.length > 0 && managed.length === runtimeConsent.assignments.length
    && runtimeConsent.assignments.every(assignment => assignment.present && typeof assignment.assignmentId === 'string'
      && managed.filter(resource => {
        const path = typeof resource.id === 'string'
          ? /^\/servicePrincipals\/([^/]+)\/appRoleAssignedTo\/([^/]+)$/i.exec(resource.id) : null
        return equalId(resource.principalObjectId, assignment.principalObjectId)
          && equalId(resource.resourceObjectId, assignment.resourceObjectId) && equalId(resource.appRoleId, assignment.appRoleId)
          && path && equalId(path[1], assignment.resourceObjectId) && path[2] === assignment.assignmentId
      }).length === 1)
  return { ready, managed }
}

export async function preflightSqlDirectoryResolution({ graph, sqlServerPrincipalId }) {
  if (!sqlServerPrincipalId) failure('sql_directory_resolution_identity_missing', 'The selected SQL server identity is required for external workload-principal resolution.')
  return preflightApplicationReads({ graph, principalIds: [sqlServerPrincipalId], permissions: ['Application.Read.All'],
    missingCode: 'sql_directory_resolution_consent_missing' })
}

async function preflightApplicationReads({ graph, principalIds: runtimePrincipalIds, permissions, missingCode, allowPending = false }) {
  if (!Array.isArray(runtimePrincipalIds) || !runtimePrincipalIds.length
    || runtimePrincipalIds.some(id => typeof id !== 'string' || !id))
    failure('runtime_reader_missing', 'Select product verification runtime identities.')
  const resources = await completePages(graph,
    "servicePrincipals?$filter=appId eq '00000003-0000-0000-c000-000000000000'&$select=id,appRoles")
  if (resources.length !== 1 || typeof resources[0].id !== 'string' || !resources[0].id || !Array.isArray(resources[0].appRoles))
    failure('directory_evidence_unavailable', 'Microsoft Graph permission metadata is unavailable.')
  const resource = resources[0]
  const roles = permissions.map(permission => {
    const matches = resource.appRoles.filter(role => role.value === permission && role.isEnabled === true
      && role.allowedMemberTypes?.includes('Application'))
    if (matches.length !== 1 || typeof matches[0].id !== 'string' || !matches[0].id)
      failure('directory_evidence_unavailable', 'Required application permission is unavailable.')
    return matches[0].id
  })
  const evidence = []
  const equalId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
  for (const principal of new Set(runtimePrincipalIds)) {
    const assignments = await completePages(graph, `servicePrincipals/${encodeURIComponent(principal)}/appRoleAssignments`)
    for (const [index, role] of roles.entries()) {
      const matches = assignments.filter(a => equalId(a.principalId, principal)
        && equalId(a.resourceId, resource.id) && equalId(a.appRoleId, role))
      if (matches.length > 1) failure('directory_evidence_unavailable', 'Duplicate application-read assignments require review.')
      evidence.push({ principalObjectId: principal, resourceObjectId: resource.id, appRoleId: role,
        permission: permissions[index], present: matches.length === 1, assignmentId: matches[0]?.id ?? null })
    }
  }
  const ready = evidence.every(assignment => assignment.present)
  if (!ready && !allowPending)
    failure(missingCode, 'Selected identity lacks separately approved application-read consent for this purpose.')
  return { ready, permissions: [...permissions], readerCount: new Set(runtimePrincipalIds).size, assignments: evidence }
}
