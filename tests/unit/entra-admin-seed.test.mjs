import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as seed from '../../infra/scripts/seed-entra-admin-data.mjs'

import {
  buildBootstrapSql,
  validateBootstrapConfiguration,
  validateBootstrapSchema,
} from '../../infra/scripts/seed-entra-admin-data.mjs'

const configuration = {
  tenantId: '11111111-1111-1111-1111-111111111111',
  objectId: '22222222-2222-2222-2222-222222222222',
  username: 'admin@example.test',
  fullName: 'Synthetic Admin',
  email: 'admin@example.test',
  organizationName: 'Initial Organization',
  departmentName: 'Initial Department',
}

function assertConfigurationIsParameterized(sql) {
  // Interpolated configuration would surface as a quoted SQL literal. Matching on the bare value
  // instead would flag any short name that happens to be a substring of the surrounding T-SQL.
  const literals = [...sql.matchAll(/'((?:[^']|'')*)'/g)].map(([, literal]) =>
    literal.toLowerCase(),
  )
  for (const value of Object.values(configuration).filter(Boolean)) {
    assert.equal(literals.includes(value.toLowerCase()), false)
  }
}

describe('Entra bootstrap admin data seed', () => {
  it('prepares only pending group scope as the actual operator, without inventing a member or personal Admin', async () => {
    const now = Date.now(), queries = [], values = {}
    const candidate = { mode: 'group', tenantId: configuration.tenantId, groupObjectId: 'group',
      environmentKey: 'fixture', sqlTargetKey: 'sql', systemRoleGroupMappingId: 'mapping',
      initialOrganizationId: 'org', initialDepartmentId: 'dept' }
    const journal = { fencingToken: 2, assertLease: async () => {},
      snapshot: () => ({ owner: 'operator-not-a-member', transition: { id: 'pending', candidateConfiguration: candidate } }) }
    const pool = { request: () => ({ input(name, _type, value) { values[name] = value; return this },
      async query(text) { queries.push(text); return { recordset: [{ mappingId: 'mapping', organizationId: 'org', departmentId: 'dept' }] } } }) }
    await seed.prepareGroupCandidateContext({ pool, sql: { NVarChar: 'string' }, journal,
      principal: { mode: 'group', objectId: 'group', collectedAt: now, expiresAt: now + 120_000,
        users: [{ id: configuration.objectId, accountEnabled: true, userType: 'Member' }] },
      organizationName: configuration.organizationName, departmentName: configuration.departmentName })
    assert.equal(values.objectId, 'operator-not-a-member')
    assert.equal(values.fencingToken, '2')
    assert.doesNotMatch(queries[0], /INSERT INTO (?:\[talentmatch\]\.)?\[?(Users|RoleAssignments)\]?/i)
    assert.doesNotMatch(queries[0], /IsActive\s*=\s*1/i)
    assert.match(queries[0], /Phase IN \('prepared','sql_switched'\)/)
    assert.match(queries[0], /auth\.admin\.context\.prepared/)
  })

  it('dispatches the exact individual candidate without group proof and never relabels an independent existing grant as owned', async () => {
    const queries = [], parameters = {}, now = Date.now()
    const pool = { request: () => ({ input(name, _type, value) { parameters[name] = value; return this },
      async query(text) {
        queries.push(text)
        return { recordset: text.includes('SELECT required.tableName') ? [] : [{ userId: configuration.objectId, roleAssignmentId: 'existing', changed: 1 }] }
      } }) }
    await seed.runBootstrapSeed({ pool, sql: { NVarChar: 'string' }, mode: 'apply',
      configuration: { ...configuration, transitionId: 'pending', fencingToken: 2, leaseOwner: 'operator',
        environmentKey: 'fixture', sqlTargetKey: 'sql', selectedBootstrapGrantId: 'existing',
        initialOrganizationId: 'org', initialDepartmentId: 'dept' },
      verifyMember: async actor => ({ mode: 'individual', objectId: actor, collectedAt: now, expiresAt: now + 120_000,
        users: [{ id: actor, accountEnabled: true, userType: 'Member', userPrincipalName: configuration.username, displayName: configuration.fullName }] }) })
    const text = queries.at(-1)
    assert.match(text, /legacyIndividualObjectId/)
    assert.match(text, /authorityVersion/)
    assert.match(text, /Id=@selectedBootstrapGrantId/)
    assert.match(text, /THEN 'deployment' ELSE ManagementSource END/)
    assert.match(text, /ManagedTransitionId<>@transitionId/)
    assert.doesNotMatch(text, /Another active bootstrap administrator already exists/)
    assert.match(text, /Id <> @roleAssignmentId\s+AND Role='admin' AND OrganizationId IS NULL AND DepartmentId IS NULL/)
    assert.equal(parameters.restoredBootstrapGrantId, null)
    assert.equal(parameters.selectedBootstrapGrantId, 'existing')
    assert.equal(parameters.newOrganizationId, 'org')
    assert.equal(parameters.fencingToken, '2')
    assertConfigurationIsParameterized(text)
  })

  it('rejects incomplete identity and scope configuration', () => {
    assert.throws(
      () => validateBootstrapConfiguration({ ...configuration, departmentName: '' }),
      /departmentName/,
    )
  })

  describe('pending group bootstrap component', () => {
    it('requires a pending transition and never selects a personal Admin statement', () => {
      assert.equal(typeof seed.buildGroupBootstrapSql, 'function')
      assert.throws(() => seed.validateBootstrapConfiguration({
        ...configuration, groupObjectId: configuration.objectId,
      }), /transition/i)
      const text = seed.buildGroupBootstrapSql('apply')
      assert.match(text, /AdministrationTransitions/)
      assert.match(text, /FencingToken/)
      assert.match(text, /AUTHORIZATION dbo/)
      assert.match(text, /IsActive = 0/)
      assert.match(text, /ambiguous/i)
      assert.doesNotMatch(text, /INSERT INTO \[talentmatch\]\.\[RoleAssignments\]/)
      assert.doesNotMatch(text, /SET[^;]*CommittedGeneration/i)
      assert.doesNotMatch(seed.buildGroupBootstrapSql('check'), /\b(INSERT|UPDATE|DELETE|CREATE|ALTER)\b/i)
    })

    it('checks schema before executing a group seed and propagates failures', async () => {
      assert.equal(typeof seed.runBootstrapSeed, 'function')
      const calls = []
      const pool = { request: () => ({
        input() { return this },
        async query(text) { calls.push(text); return { recordset: [{ tableName: 'talentmatch.Users' }] } },
      }) }
      await assert.rejects(() => seed.runBootstrapSeed({
        pool, sql: { NVarChar: 'string' }, mode: 'apply',
        configuration: { ...configuration, groupObjectId: '33333333-3333-3333-3333-333333333333',
          transitionId: 'pending', fencingToken: '1', leaseOwner: 'fixture',
          environmentKey: 'fixture', sqlTargetKey: 'fixture-db' },
      }), /schema/i)
      assert.equal(calls.length, 1)
    })

    it('dispatches pending group context only with fresh complete proof, never a personal Admin parameter', async () => {
      const groupObjectId = '33333333-3333-3333-3333-333333333333'
      const second = '44444444-4444-4444-4444-444444444444'
      const cfg = { ...configuration, groupObjectId, transitionId:'pending',fencingToken:'2',leaseOwner:'fixture',
        environmentKey:'fixture',sqlTargetKey:'fixture-db' }
      const users = [cfg.objectId,second].map(id=>({id,accountEnabled:true,userType:'Member',
        userPrincipalName:`${id}@example.test`,displayName:'Fixture Member'}))
      const queries = []
      const pool = { request: () => {
        const parameters = {}
        return { input(name,_type,value) { parameters[name]=value;return this },
          async query(statement) {
            if(statement.includes('SELECT required.tableName')) return {recordset:[]}
            queries.push({statement,parameters})
            assert.equal(parameters.groupObjectId,groupObjectId)
            assert.equal(parameters.newUserId,parameters.objectId)
            assert.equal(parameters.newRoleAssignmentId,undefined)
            assert.equal(parameters.username,`${parameters.objectId}@example.test`)
            return {recordset:[{candidateVersion:2,productionReady:false}]}
          } }
      } }
      const proof = () => ({mode:'group',objectId:groupObjectId,users,collectedAt:Date.now(),expiresAt:Date.now()+299_000})
      const invoke = objectId => seed.runBootstrapSeed({pool,sql:{NVarChar:'string'},mode:'apply',
        configuration:{...cfg,objectId},verifyMember:async()=>proof()})
      for(let i=0;i<10;i++) for(const user of users) assert.equal((await invoke(user.id)).productionReady,false)
      await Promise.all(users.map(user=>invoke(user.id)))
      assert.equal(queries.length,22)
      assert.ok(queries.every(q=>q.statement.includes("@LockOwner='Transaction'")))
      assert.ok(queries.every(q=>!q.statement.includes('INSERT INTO [talentmatch].[RoleAssignments]')))
      assert.ok(queries.every(q=>q.parameters.transitionId==='pending' && q.parameters.fencingToken==='2'))
      const count=queries.length
      await assert.rejects(()=>seed.runBootstrapSeed({pool,sql:{NVarChar:'string'},mode:'apply',configuration:cfg,
        verifyMember:async()=>({...proof(),expiresAt:Date.now()-1})}),/Fresh complete/)
      assert.equal(queries.length,count)
    })

    it('keeps disabled/profile/default and audit rollback guards in the actual group statement', () => {
      const sql = seed.buildGroupBootstrapSql('apply')
      assert.match(sql,/IsActive = 0[\s\S]*THROW 51011/)
      assert.doesNotMatch(sql,/UPDATE \[talentmatch\]\.\[Users\] SET (?:Username|Role|IsActive)/)
      assert.match(sql,/@organizationMembershipId IS NOT NULL[\s\S]*DefaultDepartmentMembershipId IS NOT NULL[\s\S]*AND NOT EXISTS/)
      assert.match(sql,/WHERE Id=@organizationMembershipId AND DefaultDepartmentMembershipId IS NULL/)
      assert.match(sql,/Existing default scope is ambiguous/)
      assert.match(sql,/Existing job scope is ambiguous/)
      assert.match(sql,/INSERT INTO \[talentmatch\]\.\[ProcessingEvents\]/)
      assert.match(sql,/IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION/)
      assert.doesNotMatch(sql,/UPDATE \[talentmatch\]\.\[SystemAdministrationConfigurations\]/)
    })
  })

  it('keeps check mode read-only and parameterized', () => {
    const sql = buildBootstrapSql('check')

    assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i)
    assert.match(sql, /@tenantId/)
    assert.match(sql, /@objectId/)
    assert.match(sql, /@organizationName/)
    assert.match(sql, /@departmentName/)
    assertConfigurationIsParameterized(sql)
  })

  it('applies every authorization record in one idempotent transaction', () => {
    const sql = buildBootstrapSql('apply')

    assert.match(sql, /SET XACT_ABORT ON/)
    assert.match(sql, /BEGIN TRANSACTION/)
    assert.match(sql, /COMMIT TRANSACTION/)
    assert.match(sql, /\[talentmatch\]\.\[Users\]/)
    assert.match(sql, /\[talentmatch\]\.\[Organizations\]/)
    assert.match(sql, /\[talentmatch\]\.\[Departments\]/)
    assert.match(sql, /\[talentmatch\]\.\[OrganizationMemberships\]/)
    assert.match(sql, /\[talentmatch\]\.\[DepartmentMemberships\]/)
    assert.match(sql, /\[talentmatch\]\.\[RoleAssignments\]/)
    assert.match(sql, /\[talentmatch\]\.\[ProcessingEvents\]/)
    assert.match(sql, /Source = 'bootstrap'/)
    assert.match(sql, /Role = 'admin'/)
    assert.match(sql, /IF @userId IS NULL/i)
    assert.match(sql, /IF @organizationId IS NULL/i)
    assert.match(sql, /IF @departmentId IS NULL/i)
    assertConfigurationIsParameterized(sql)
  })

  it('creates the department membership before assigning the explicit organization default', () => {
    const sql = buildBootstrapSql('apply')
    const departmentInsert = sql.indexOf('INSERT INTO [talentmatch].[DepartmentMemberships]')
    const organizationInsert = sql.indexOf('INSERT INTO [talentmatch].[OrganizationMemberships]')

    assert.notEqual(departmentInsert, -1)
    assert.notEqual(organizationInsert, -1)
    assert.ok(departmentInsert < organizationInsert)
    assert.match(sql, /OrganizationMemberships[\s\S]*DefaultDepartmentMembershipId/i)
    assert.match(sql, /SET[\s\S]*DefaultDepartmentMembershipId\s*=\s*@departmentMembershipId/i)
  })

  it('converges an existing membership whose default predates the column', () => {
    const sql = buildBootstrapSql('apply')
    const guard = sql.slice(
      sql.indexOf('ELSE IF EXISTS', sql.indexOf('INSERT INTO [talentmatch].[OrganizationMemberships]')),
    )

    // "DefaultDepartmentMembershipId <> @departmentMembershipId" evaluates to UNKNOWN against NULL,
    // so a NULL default would slip past the drift guard and fail the 51004 postcondition instead.
    assert.match(guard.slice(0, guard.indexOf('BEGIN')), /DefaultDepartmentMembershipId IS NULL/i)
  })

  it('serializes concurrent applies and advances authorization version once per change', () => {
    const sql = buildBootstrapSql('apply')

    assert.match(sql, /sp_getapplock/i)
    assert.match(sql, /@LockOwner\s*=\s*'Transaction'/i)
    assert.match(sql, /AuthorizationVersion\s*=\s*AuthorizationVersion\s*\+\s*1/i)
    assert.match(sql, /IF @changed = 1/i)
  })

  it('rolls back every bootstrap mutation when any postcondition fails', () => {
    const sql = buildBootstrapSql('apply')

    assert.match(sql, /THROW 510\d{2}/i)
    assert.match(sql, /IF @@TRANCOUNT > 0 ROLLBACK TRANSACTION/i)
    assert.ok(sql.indexOf('COMMIT TRANSACTION') > sql.lastIndexOf('THROW 510'))
  })

  it('rejects unsupported execution modes', () => {
    assert.throws(() => buildBootstrapSql('delete'), /Unsupported bootstrap mode/)
  })

  it('checks required tables with read-only metadata before seeding', async () => {
    let query
    const pool = {
      request: () => ({
        query: async text => {
          query = text
          return { recordset: [] }
        },
      }),
    }
    await validateBootstrapSchema(pool)
    assert.doesNotMatch(query, /\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP)\b/i)
    assert.match(query, /OBJECT_ID/)
    for (const table of ['Users', 'Organizations', 'Departments', 'OrganizationMemberships',
      'DepartmentMemberships', 'RoleAssignments', 'ProcessingEvents']) {
      assert.ok(query.includes(`'talentmatch.${table}'`))
    }
  })

  it('reports missing tables with deployment and database-target recovery guidance', async () => {
    const pool = {
      request: () => ({
        query: async () => ({
          recordset: [{ tableName: 'talentmatch.Users' }, { tableName: 'talentmatch.RoleAssignments' }],
        }),
      }),
    }
    await assert.rejects(() => validateBootstrapSchema(pool), error => {
      assert.match(error.message, /talentmatch\.Users/)
      assert.match(error.message, /talentmatch\.RoleAssignments/)
      assert.match(error.message, /deploy.*application ZIP/i)
      assert.match(error.message, /initialization/i)
      assert.match(error.message, /SQL_SERVER_FQDN.*SQL_DATABASE_NAME/)
      assert.match(error.message, /does not create application tables/)
      return true
    })
  })

  it('propagates metadata-query failures instead of treating the schema as ready', async () => {
    const failure = new Error('SQL metadata access failed')
    const pool = {
      request: () => ({ query: async () => { throw failure } }),
    }
    await assert.rejects(() => validateBootstrapSchema(pool), failure)
  })
})