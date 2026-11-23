import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { openTransitionJournal, validateAdministrationPrincipal, recoverableAdministrationEffect,
  executeAdministrationDeployment, reconcileEntraAdministration, readDirectAdminAssignmentCount } from '../../reconcile-entra-administration.mjs'
import { runSqlBootstrap } from '../../bootstrap-sql-entra-users.mjs'
import { syntheticJournalStore } from './transition-store.mjs'

// This module is test-only. It intercepts every external plane with isolated
// catalog/resource/receipt rows. Production selection has no mock/skip flags.
export async function deploymentFixture({ mode = 'group', fault, incompatible = false, lifecycle, fresh = false,
  oldInside = false, ids: fixedIds = {}, store: suppliedStore, transitionId } = {}) {
  const ids = { tenant: randomUUID(), subscription: randomUUID(), group: randomUUID(), actor: randomUUID(),
    old: randomUUID(), resource: randomUUID(), role: randomUUID(), graph: randomUUID(), reader: randomUUID(),
    readerClient: randomUUID(), ...fixedIds }
  if (oldInside) ids.actor = ids.old
  const now = Date.now()
  const prior = { mode: mode === 'group' && !lifecycle ? 'individual' : 'group',
    legacyIndividualObjectId: mode === 'group' && !lifecycle ? ids.old : null,
    groupObjectId: lifecycle === 'rename' ? ids.group : mode === 'individual' || lifecycle ? ids.old : null,
    authorityVersion: 1, committedTransitionId: randomUUID() }
  const candidate = { tenantId: ids.tenant, environmentKey: 'fixture', sqlTargetKey: 'fixture-sql', authorityVersion: fresh ? 1 : 2,
    mode, groupObjectId: mode === 'group' ? ids.group : null,
    legacyIndividualObjectId: mode === 'individual' ? ids.actor : null,
    verificationRuntimes: { 'stack-a': 'administration-candidate-v1', 'stack-b': 'administration-candidate-v1' },
    capabilityInventoryVersion: 'admin-capabilities-v1' }
  const selected = candidate.groupObjectId ?? candidate.legacyIndividualObjectId
  const replaced = prior.groupObjectId ?? prior.legacyIndividualObjectId
  const preserved = { jobs: [{ id: 'job', organizationId: 'org', departmentId: 'dept', version: 7 }],
    applications: [{ id: 'application', jobId: 'job' }], schemaIds: ['dbo', 'talentmatch'],
    identities: [{ id: 'disabled', isActive: false }, { id: 'workload', type: 'application' }],
    scopes: [{ id: 'scope', role: 'recruiter', default: 'dept' }], audit: ['existing-audit'],
    resourceIds: ['server', 'database', 'registration', 'workload'], independentSqlPermissions: ['external-reader'] }
  const state = {
    preserved: structuredClone(preserved), committed: structuredClone(prior), candidate: null,
    sqlAdministrator: { properties: { sid: replaced, tenantId: ids.tenant, administratorType: 'ActiveDirectory', login: 'Prior' } },
    schema: { administrationContract: null }, runtimes: { 'stack-a': null, 'stack-b': incompatible ? { version: 'old' } : null },
    bootstrap: null, receipts: [], assignments: [], effects: [], proofRequests: 0,
    identity: { objectId: ids.actor, isActive: true }, sessions: [], workloads: [],
    grants: [{ id: 'old-app', plane: 'application', principalObjectId: replaced, resource: 'fixture-sql',
      permission: 'admin', managementSource: 'deployment' },
    { id: 'old-sql', plane: 'sql', principalObjectId: replaced, principalSid: '0x00112233445566778899001122334455',
      resource: 'fixture-sql', permission: 'db_owner', managementSource: 'deployment' }],
  }
  if (fresh) { state.committed = null; state.grants = [] }
  const graphRoles = ['GroupMember.Read.All', 'User.Read.All', 'Application.Read.All'].map(value => ({
    id: randomUUID(), value, isEnabled: true, allowedMemberTypes: ['Application'] }))
  const graph = async (url, init) => {
    url = decodeURIComponent(url)
    if (fault?.graphUnavailable) throw Object.assign(new Error('synthetic unavailable'), { code: 'directory_evidence_unavailable' })
    if (url.includes('/users/')) return { id: ids.actor, accountEnabled: !fault?.disabled,
      userType: fault?.guest ? 'Guest' : 'Member', userPrincipalName: 'actor@example.test', displayName: 'Actor' }
    if (/\/groups\/[^/?]+\?/.test(url)) return { id: fault?.recreatedGroup ? ids.resource : ids.group, securityEnabled: true, mailEnabled: false,
      groupTypes: [], displayName: fault?.renamed ? 'Renamed' : 'Selected' }
    if (/\/(members|transitiveMembers)\?/.test(url)) return { value: [
      { id: ids.actor, '@odata.type': fault?.nested ? '#microsoft.graph.group' : '#microsoft.graph.user' }] }
    if (url.includes("servicePrincipals?$filter=appId eq '00000003"))
      return { value: [{ id: ids.graph, appRoles: graphRoles }] }
    if (url.includes(`/servicePrincipals/${ids.reader}/appRoleAssignments`))
      return { value: fault?.missingConsent ? [] : graphRoles.map(role => ({ principalId: ids.reader, resourceId: ids.graph, appRoleId: role.id })) }
    if (url.includes(`/servicePrincipals/${ids.reader}?`))
      return { id: ids.reader, appId: ids.readerClient, servicePrincipalType: 'ManagedIdentity' }
    if (url.includes(`/servicePrincipals/${ids.resource}?`)) return { id: ids.resource, appId: ids.resource,
      appRoles: [{ id: ids.role, value: 'admin', isEnabled: true, allowedMemberTypes: ['User'] }] }
    if (url.includes('/appRoleAssignedTo')) {
      if (init.method === 'POST') {
        const created = { id: randomUUID(), principalType: mode === 'group' ? 'Group' : 'User', ...init.body }
        state.assignments.push(created); return structuredClone(created)
      }
      return { value: structuredClone(state.assignments) }
    }
    if (url.includes('applications?')) return { value: [{ id: ids.resource, groupMembershipClaims: 'ApplicationGroup' }] }
    if (url.includes(`/applications/${ids.resource}?`)) return { id: ids.resource, groupMembershipClaims: 'ApplicationGroup' }
    throw new Error(`Unintercepted synthetic Graph path ${new URL(url).pathname}`)
  }
  const configuration = { ...candidate, groupObjectId: candidate.groupObjectId ?? '',
    individualObjectId: candidate.legacyIndividualObjectId ?? '', verificationActor: ids.actor,
    includedStacks: ['stack-a', 'stack-b'],
    deployStacks: incompatible ? ['stack-a'] : ['stack-a', 'stack-b'], reuse: true, reuseSql: true,
    apiServicePrincipalObjectId: ids.resource, apiAppClientId: ids.resource, adminAppRoleId: ids.role,
    runtimePrincipalIds: [ids.reader], runtimeClientIds: [ids.readerClient], groupAssignmentLicensed: true, clientIds: [],
    sqlTarget: { subscriptionId: ids.subscription, resourceGroup: 'synthetic', serverName: 'synthetic' } }
  const store = suppliedStore ?? syntheticJournalStore()
  const options = { targetKey: 'fixture/sql',
    tenantId: ids.tenant, owner: ids.actor, transitionId: transitionId ?? randomUUID(), desiredFingerprint: 'fixture-selected',
    candidateConfiguration: candidate }
  let journal
  const effect = async (name, action) => {
    if (fault?.operation === name && fault.boundary === 'before-effect')
      throw Object.assign(new Error('crash'), { code: 'injected', ...fault.error })
    await action()
    state.effects.push(name)
    if (fault?.operation === name && fault.boundary === 'after-effect') throw Object.assign(new Error('crash'), { code: 'injected' })
  }
  const bind = () => ({
    journal, graph,
    prepareLegacyAuthority: async () => { await journal.assertLease() },
    recordPreparedProvenance: async () => { await journal.assertLease() },
    prepareWorkloadAccess: async () => recoverableAdministrationEffect(journal, 'workload.bootstrap',
      async () => structuredClone(state.workloads), rows => rows.length === 2
        && rows.every(row => ['db_datareader', 'db_datawriter', 'db_ddladmin'].every(role => row.roles.includes(role))),
      () => effect('workload.bootstrap', async () => {
        state.workloads = ['stack-a', 'stack-b'].map(stack => ({ stack, principalObjectId: ids.reader,
          roles: ['db_datareader', 'db_datawriter', 'db_ddladmin'] }))
      })),
    prepareInfrastructure: async () => {
      await journal.assertLease()
      if (fault?.grantConsentOnInfrastructure) { fault.missingConsent = false; state.effects.push('runtime.consent.grant') }
    },
    validateIndividualPreparation: async () => {
      assert.equal(state.bootstrap?.principalObjectId ?? selected, ids.actor)
      assert.notEqual(ids.actor, ids.old) // deliberately outside the prior group
    },
    readInventory: async () => structuredClone(state.grants),
    readRuntime: async stack => {
      state.runtimeReads ??= []
      state.runtimeReads.push(stack)
      return structuredClone(state.runtimes[stack])
    },
    packageRuntime: async stack => {
      state.packageCount = (state.packageCount ?? 0) + 1
      return { version: `${stack}-${state.packageCount}`, sha256: String(state.packageCount).padStart(64, '0') }
    },
    deployRuntime: (stack, artifact) => effect(`runtime.prepare:${stack}`, async () => {
      if (fresh) assert.equal(state.workloads.length, 2, 'Fresh runtime startup requires its SQL workload users first.')
      state.runtimes[stack] = { administrationContract: 'shared-authority-v1', candidateRuntimeVersion: 'administration-candidate-v1',
        capabilityInventoryVersion: 'admin-capabilities-v1', ...(artifact ? { version: artifact.version } : {}) }
      if (fault?.administratorDrift) state.sqlAdministrator.properties.sid = ids.resource
    }),
    initializeSchema: () => effect('schema.prepare', async () => { state.schema = { administrationContract: 'shared-authority-v1' } }),
    readSchema: async () => structuredClone(state.schema),
    stageCandidate: descriptor => effect('candidate.stage', async () => {
      state.candidate = { id: options.transitionId, candidateConfiguration: structuredClone(descriptor) }
    }),
    readCandidate: async () => structuredClone(state.candidate),
    mirrorJournal: async () => { await journal.assertLease(); assert.equal(state.candidate?.id, options.transitionId) },
    readSeed: async () => structuredClone(state.bootstrap),
    seedCandidate: () => effect('candidate.bootstrap.prepare', async () => {
      state.bootstrap = { transitionId: options.transitionId, mode, principalObjectId: selected }
    }),
    setPhase: async phase => journal.update(transition => { transition.phase = phase }),
    arm: async (_url, init) => {
      if (init.method === 'PUT' && fault?.network)
        throw Object.assign(new Error('Synthetic SQL network unavailable'), { code: 'sql_network_required' })
      if (init.method === 'PUT') await effect('sql.administrator.switch', async () => {
        state.sqlAdministrator = structuredClone(init.body)
      })
      return structuredClone(state.sqlAdministrator)
    },
    readActual: async () => ({ committed: structuredClone(state.committed), sqlAdministrator: structuredClone(state.sqlAdministrator) }),
    verify: async () => effect('replacement.verify', async () => {
      if (!state.identity.isActive) throw Object.assign(new Error('Local identity disabled'), { code: 'identity_disabled' })
      state.proofRequests++
      const principal = await validateAdministrationPrincipal({ graph, ...configuration })
      assert.equal(state.sqlAdministrator.properties.sid, selected)
      assert.equal(state.bootstrap.principalObjectId, selected)
      assert.equal(state.workloads.length, 2)
      const version = journal.snapshot().transition.candidateConfiguration.authorityVersion
      // Separate fresh connection row and every included API receipt, no reused
      // SQL session and no caller-provided SQL proof boolean.
      state.receipts = ['sql', 'stack-a', 'stack-b'].map(stack => ({
        id: randomUUID(), transitionId: options.transitionId, candidateVersion: version,
        mode, principalObjectId: selected, tenantId: ids.tenant, actor: ids.actor, stack,
        runtime: stack === 'sql' ? 'human-cli-fresh-sql-v1' : state.runtimes[stack].candidateRuntimeVersion,
        inventory: 'admin-capabilities-v1', sqlTarget: 'fixture-sql', sqlAdministrator: selected,
        verifiedAt: now, expiresAt: Math.min(principal.expiresAt, Date.now() + 300_000),
      }))
    }),
    promotionProof: async () => {
      if (!state.identity.isActive) throw Object.assign(new Error('Local identity disabled'), { code: 'identity_disabled' })
      await validateAdministrationPrincipal({ graph, ...configuration })
      return { memberObjectId: ids.actor, proof: { mode } }
    },
    repository: {
      tryCommit: async request => effect('authority.cas', async () => {
        assert.equal(request.lease.fencingToken, journal.fencingToken)
        assert.equal(state.committed?.authorityVersion ?? 0, candidate.authorityVersion - 1)
        for (const stack of ['sql', ...Object.keys(candidate.verificationRuntimes)]) {
          const row = state.receipts.find(row => row.stack === stack)
          assert.ok(row && row.actor === ids.actor && row.expiresAt > Date.now()
            && row.mode === candidate.mode && row.candidateVersion === candidate.authorityVersion)
        }
        state.committed = { ...structuredClone(candidate), committedTransitionId: options.transitionId }
        return structuredClone(state.committed)
      }),
    },
    retireApplications: async () => {
      assert.equal(state.committed.committedTransitionId, options.transitionId)
      await recoverableAdministrationEffect(journal, 'retire.application', async () => state.grants.filter(row => row.plane === 'application' && row.principalObjectId !== selected),
        rows => rows.length === 0, () => effect('retire.application', async () => {
          state.grants = state.grants.filter(row => row.plane !== 'application' || row.principalObjectId === selected)
        }))
    },
    retireSql: async () => {
      assert.equal(state.committed.committedTransitionId, options.transitionId)
      await recoverableAdministrationEffect(journal, 'retire.sql', async () => state.grants.filter(row => row.plane === 'sql' && row.principalObjectId !== selected),
        rows => rows.length === 0, () => effect('retire.sql', async () => { state.grants = state.grants.filter(row => row.plane !== 'sql' || row.principalObjectId === selected) }))
    },
    finalReadback: async () => {
      await effect('final.readback', async () => {})
      assert.deepEqual(state.preserved, preserved)
      const current = await reconcileEntraAdministration({ graph, configuration })
      if (current.incomplete.length) throw Object.assign(new Error('Directory binding is incomplete'), { code: 'final_readback_incomplete' })
      if (!state.identity.isActive) throw Object.assign(new Error('Local identity disabled'), { code: 'identity_disabled' })
      if (state.committed?.mode !== candidate.mode)
        throw Object.assign(new Error('Runtime administration mode mismatch'), { code: 'final_readback_incomplete' })
      if (state.sqlAdministrator.properties.sid !== selected)
        throw Object.assign(new Error('Single SQL slot changed'), { code: 'sql_administrator_unavailable' })
      if (state.workloads.length !== 2 || state.workloads.some(row =>
        !['db_datareader', 'db_datawriter', 'db_ddladmin'].every(role => row.roles.includes(role))))
        throw Object.assign(new Error('Included workload SQL grants changed'), { code: 'final_readback_incomplete' })
      if (mode === 'individual' && await readDirectAdminAssignmentCount({ graph, resourceId: ids.resource,
        principalId: ids.actor, appRoleId: ids.role }) !== 1)
        throw Object.assign(new Error('Direct Admin binding revoked'), { code: 'principal_ineligible' })
      await runSqlBootstrap({ tenantId: ids.tenant, subscriptionId: ids.subscription, objectId: ids.actor,
        server: 'synthetic.database.windows.net', database: 'synthetic', sqlTarget: configuration.sqlTarget,
        groupObjectId: candidate.groupObjectId ?? '', purpose: 'human', mode: 'check' }, {
        run: async args => {
          if (args[0] === 'account' && args[1] === 'show')
            return { tenantId: ids.tenant, id: ids.subscription, user: { type: 'user' } }
          if (args[0] === 'account' && args[1] === 'get-access-token')
            return { tenant: ids.tenant, accessToken: `e30.${Buffer.from(JSON.stringify({
              tid: ids.tenant, oid: ids.actor, aud: 'https://database.windows.net/', exp: Date.now() / 1000 + 300,
            })).toString('base64url')}.synthetic` }
          const url = args[args.indexOf('--url') + 1]
          if (url.includes('/me?')) return { id: ids.actor }
          if (url.startsWith('https://graph.microsoft.com/')) return graph(url, { method: 'GET' })
          if (url.includes('/administrators/ActiveDirectory')) return structuredClone(state.sqlAdministrator)
          throw new Error('Unintercepted final SQL fixture operation')
        },
        connect: async config => {
          assert.equal(config.authentication.type, 'azure-active-directory-access-token')
          const session = { id: randomUUID(), actor: ids.actor, closed: false }
          state.sessions.push(session)
          return { request: () => ({ query: async text => {
            assert.match(text, /ORIGINAL_LOGIN\(\)/)
            return { recordset: [{ schemaReady: state.schema.administrationContract === 'shared-authority-v1',
              schemaOwner: 'dbo', connectedIdentity: ids.actor, databaseName: 'synthetic', logicalServerName: 'synthetic' }] }
          } }), close: async () => { session.closed = true } }
        },
      })
      return { committed: structuredClone(state.committed), sqlAdministrator: structuredClone(state.sqlAdministrator),
        runtimes: structuredClone(state.runtimes), directory: 'verified', bootstrap: 'verified',
        retirement: { remaining: state.grants.filter(row => row.principalObjectId !== selected).length } }
    },
  })
  return {
    state, store, candidate, configuration, options,
    async open(owner = ids.actor) { journal = await openTransitionJournal({ ...options, owner }, store); return journal },
    async execute(overrides = {}) { return executeAdministrationDeployment(configuration, { ...bind(), ...overrides }) },
    async close() { await journal.close() },
    clearFault() { for (const key of Object.keys(fault ?? {})) delete fault[key] },
  }
}
