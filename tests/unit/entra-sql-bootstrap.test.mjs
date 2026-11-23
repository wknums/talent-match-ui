import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as bootstrap from '../../infra/scripts/bootstrap-sql-entra-users.mjs'

const tenantId = '11111111-1111-1111-1111-111111111111'
const objectId = '22222222-2222-2222-2222-222222222222'
const clientId = '00112233-4455-6677-8899-aabbccddeeff'
const options = { tenantId, objectId, subscriptionId: 'subscription', server: 'fixture.database.windows.net',
  database: 'fixture', mode: 'check', purpose: 'human', identityNames: [],
  sqlTarget: { subscriptionId: 'subscription', resourceGroup: 'fixture-rg', serverName: 'fixture' } }

describe('explicit member-as-self SQL bootstrap', () => {
  it('provisions both exact-SID workload users and roles without initializing tables or modifying application data', async () => {
    const statements = []
    let closed = false
    await bootstrap.runSqlBootstrap({ ...options, purpose: 'workload', mode: 'apply',
      identityNames: ['node-runtime', 'blazor-runtime'], identityClientIds: [clientId, '33333333-3333-3333-3333-333333333333'] }, {
      run: async args => {
        assert.deepEqual(args.slice(0, 2), ['account', 'show'])
        return { tenantId, id: 'subscription' }
      },
      getWorkloadToken: async () => ({ token: 'synthetic-workload', expiresOnTimestamp: Date.now() + 300000 }),
      connect: async () => ({
        request: () => ({ query: async text => {
          statements.push(text)
          return { recordset: [{ schemaReady: true, schemaOwner: 'dbo', databaseName: 'fixture', logicalServerName: 'fixture' }] }
        } }),
        close: async () => { closed = true },
      }),
    })
    assert.ok(statements.some(text => text.includes('WITH SID=0x33221100554477668899aabbccddeeff,TYPE=E')))
    assert.equal(statements.some(text => text.includes('sid=0x22222222222222222222222222222222')), false)
    assert.ok(statements.some(text => text.includes('WITH SID=0x33333333333333333333333333333333,TYPE=E')))
    const grants = statements.filter(text => text.includes('CREATE USER'))
    assert.equal(grants.length, 2)
    for (const text of grants)
      for (const role of ['db_datareader', 'db_datawriter', 'db_ddladmin', 'talentmatch_deployment_restricted'])
        assert.ok(text.includes(`ALTER ROLE [${role}] ADD MEMBER`))
    for (const text of statements) {
      assert.doesNotMatch(text, /\b(?:CREATE|ALTER|DROP)\s+(?:TABLE|DATABASE)\b|\b(?:DELETE|TRUNCATE|INSERT|UPDATE|MERGE)\b/i)
      assert.doesNotMatch(text, /\[db_owner\]/)
    }
    assert.equal(statements.some(text => text.includes('FROM EXTERNAL PROVIDER')), false)
    assert.equal(closed, true)
  })

  it('recognizes an existing SQL user by client-ID SID while retaining its Graph object ID', async () => {
    const roles = ['db_ddladmin', 'db_datareader', 'db_datawriter']
    const [access] = await bootstrap.readWorkloadSqlAccess({ request: () => ({
      input(key, value) {
        assert.equal(key, 'sid')
        assert.equal(value.toString('hex'), '33221100554477668899aabbccddeeff')
        return this
      },
      query: async () => ({ recordset: roles.map(RoleName => ({ PrincipalId: 17, PrincipalType: 'E', RoleName })) }),
    }) }, [{ stack: 'stack-b', objectId, clientId }])
    assert.equal(access.principalObjectId, objectId)
    assert.equal(access.principalSid, '0x33221100554477668899aabbccddeeff')
    assert.deepEqual(access.missing, [])
    assert.deepEqual(access.roles, [...roles].sort())
  })

  it('rejects malformed, incomplete or object-ID workload SID inventories before token acquisition or SQL connection', async () => {
    for (const invalid of [{ identityClientIds: [] }, { identityClientIds: ['not-a-guid'] }, { identityObjectIds: [objectId] }]) {
      await assert.rejects(bootstrap.runSqlBootstrap({ ...options, purpose: 'workload', mode: 'apply',
        identityNames: ['runtime'], ...invalid }, {
        run: async () => ({ tenantId, id: 'subscription' }),
        getWorkloadToken: async () => assert.fail('Must validate SIDs before obtaining a credential'),
        connect: async () => assert.fail('Must not connect'),
      }), /client ID|identityClientIds/)
    }
  })

  it('restricts workload access to the deployment journal before granting broad application database roles', () => {
    for (const id of [objectId, undefined]) {
      const text = bootstrap.buildWorkloadSql("work]load's", id)
      const restriction = text.indexOf('ALTER ROLE [talentmatch_deployment_restricted] ADD MEMBER')
      assert.ok(restriction > 0)
      assert.match(text.slice(0, restriction), /DATABASE_PRINCIPAL_ID\(N'talentmatch_deployment_restricted'\)/)
      if (id) assert.match(text.slice(0, restriction), /WHERE p.sid=0x22222222222222222222222222222222/)
      else assert.match(text.slice(0, restriction), /WHERE p.name=N'work\]load''s'/)
      for (const role of ['db_datareader', 'db_datawriter', 'db_ddladmin'])
        assert.ok(text.indexOf(`ALTER ROLE [${role}] ADD MEMBER`) > restriction)
      assert.doesNotMatch(text, /ALTER ROLE \[talentmatch_deployment_operator\]/)
    }
  })

  it('uses exact workload GUID/SID and live quoted principal, not a same-name identity, in the integrated path', () => {
    assert.equal(bootstrap.workloadPrincipalSid('00112233-4455-6677-8899-aabbccddeeff'),
      '0x33221100554477668899aabbccddeeff')
    const text = bootstrap.buildWorkloadSql("work]load's", objectId)
    assert.match(text, /sid=0x22222222222222222222222222222222/)
    assert.match(text, /WHERE sid=.*AND type='E'/)
    assert.match(text, /QUOTENAME\(name\)/)
    assert.match(text, /Workload name collides/)
    assert.match(text, /\[work\]\]load's\]/)
    assert.match(text, /work\]load''s/)
    assert.doesNotMatch(text, /FROM EXTERNAL PROVIDER/)
    assert.match(text, /BEGIN CATCH/)
  })

  it('rejects a foreign logical SQL server even when database name and bootstrap permissions look valid', async () => {
    let closed = false
    const run = async args => {
      if (args[1] === 'show') return { tenantId, id: 'subscription', user: { type: 'user' } }
      if (args[1] === 'get-access-token') return { tenant: tenantId, accessToken: `x.${Buffer.from(JSON.stringify({
        tid: tenantId, oid: objectId, aud: 'https://database.windows.net/', exp: Date.now() / 1000 + 300,
      })).toString('base64url')}.x` }
      const url = args[args.indexOf('--url') + 1]
      if (url.includes('/me?')) return { id: objectId }
      if (url.includes('/administrators/')) return { properties: { sid: objectId, tenantId, administratorType: 'ActiveDirectory' } }
      if (url.includes('/users/')) return { id: objectId, accountEnabled: true, userType: 'Member',
        userPrincipalName: 'self@example.test', displayName: 'Self' }
      throw new Error('Unintercepted SQL fixture command')
    }
    await assert.rejects(bootstrap.runSqlBootstrap(options, { run, connect: async () => ({
      request: () => ({ query: async text => {
        assert.doesNotMatch(text, /\b(CREATE|ALTER|DROP|UPDATE|INSERT|DELETE)\b/i)
        return { recordset: [{ schemaReady: true, schemaOwner: 'dbo', databaseName: 'fixture', logicalServerName: 'another-server' }] }
      } }), close: async () => { closed = true },
    }) }), /selected logical server/)
    assert.equal(closed, true)
  })

  it('executes exact obsolete-SID retirement while preserving independent rights, principal, workload and data', async () => {
    const sid = `0x${'22'.repeat(16)}`, user = objectId
    const inventory = [
      { id: '17/-1/external_principal', plane: 'sql', principalObjectId: user, principalSid: sid, resource: 'sql', permission: 'external_principal' },
      { id: '17/owner/db_owner', plane: 'sql', principalObjectId: user, principalSid: sid, resource: 'sql', permission: 'db_owner' },
      { id: '17/schema/schema_owner:9', plane: 'sql', principalObjectId: user, principalSid: sid, resource: 'sql', permission: 'schema_owner:9' },
      { id: '17/reader/db_datareader', plane: 'sql', principalObjectId: user, principalSid: sid, resource: 'sql', permission: 'db_datareader' },
    ]
    const catalog = { principals: [17, 18], roles: ['17/db_owner', '17/db_datareader', '18/db_datawriter'],
      schemas: { 9: 17, 12: 18 }, jobs: ['preserved-job'], audit: ['original-audit'] }
    const journal = { fencingToken: 7, assertLease: async () => {},
      snapshot: () => ({ owner: 'operator', transition: { id: 'committed', phase: 'retiring',
        candidateConfiguration: { mode: 'group', groupObjectId: 'new-group', authorityVersion: 2 } } }) }
    const inputs = {}, pool = { request: () => ({
      input(key, value) { inputs[key] = value; return this },
      async query(text) {
        assert.equal(inputs.principalId, 17)
        assert.equal(inputs.sid.toString('hex'), '22'.repeat(16))
        assert.match(text, /FencingToken=@fence/)
        assert.match(text, /CommittedTransitionId=@transition/)
        assert.match(text, /principal_id=@principalId AND sid=@sid/)
        assert.match(text, /schema_id=9 AND principal_id=@principalId/)
        assert.doesNotMatch(text, /DROP USER|DROP TABLE|DROP DATABASE|db_datareader\] DROP MEMBER/)
        assert.match(text, /ROLLBACK/)
        catalog.roles = catalog.roles.filter(role => role !== '17/db_owner')
        catalog.schemas[9] = 'dbo'
        catalog.audit.push('retirement-audit')
        return { rowsAffected: [1] }
      },
    }) }
    await bootstrap.retireAdministrationSqlPrincipal({ pool, journal, principalObjectId: user, principalSid: sid, inventory,
      dispositions: ['preserve-independent', 'eligible-for-reviewed-retirement', 'eligible-for-reviewed-retirement', 'preserve-independent'] })
    assert.deepEqual(catalog.principals, [17, 18])
    assert.deepEqual(catalog.roles, ['17/db_datareader', '18/db_datawriter'])
    assert.deepEqual(catalog.schemas, { 9: 'dbo', 12: 18 })
    assert.deepEqual(catalog.jobs, ['preserved-job'])
    assert.deepEqual(catalog.audit, ['original-audit', 'retirement-audit'])
  })

  it('refuses ambiguous or candidate-required SQL retirement before any catalog effect', async () => {
    let effects = 0
    const journal = { assertLease: async () => {}, snapshot: () => ({ transition: {
      candidateConfiguration: { mode: 'individual', legacyIndividualObjectId: objectId },
    } }) }
    await assert.rejects(bootstrap.retireAdministrationSqlPrincipal({ journal, pool: {
      request: () => { effects++; throw new Error('must not dispatch') },
    }, principalObjectId: objectId, principalSid: `0x${'22'.repeat(16)}`, inventory: [],
    dispositions: ['blocked-ownership-review'] }), { code: 'grant_classification_required' })
    assert.equal(effects, 0)
  })

  it('validates interactive CLI identity before fresh token/connection; check never mutates', async () => {
    assert.equal(typeof bootstrap.runSqlBootstrap, 'function')
    const calls = []
    let connections = 0
    const run = async args => {
      calls.push(args.join(' '))
      if (args[0] === 'account' && args[1] === 'show')
        return { tenantId, id: 'subscription', user: { type: 'user' } }
      if (args.includes('get-access-token'))
        return { tenant: tenantId, accessToken: `fixture.${Buffer.from(JSON.stringify({
          tid: tenantId, oid: objectId, aud: 'https://database.windows.net/', exp: Math.floor(Date.now() / 1000) + 600,
        })).toString('base64url')}.fixture` }
      if (args.some(arg => arg.includes('/administrators/ActiveDirectory')))
        return { properties: { sid: objectId, tenantId, administratorType: 'ActiveDirectory' } }
      if (args.some(arg => arg.includes('/users/')))
        return { id: objectId, accountEnabled: true, userType: 'Member', userPrincipalName: 'fixture@example.test', displayName: 'Fixture' }
      return { id: objectId }
    }
    const connect = async () => {
      connections++
      return { request: () => ({ query: async text => {
        assert.doesNotMatch(text, /\b(CREATE|ALTER|INSERT|UPDATE|DROP)\b/i)
        return { recordset: [{ schemaReady: true, schemaOwner: 'dbo', databaseName: 'fixture', logicalServerName: 'fixture' }] }
      } }), close: async () => calls.push('close') }
    }
    for (let i = 0; i < 2; i++) await bootstrap.runSqlBootstrap(options, { run, connect })
    assert.equal(connections, 2)
    assert.equal(calls.filter(s => s.includes('get-access-token')).length, 2)
    assert.ok(calls.find(s => s.includes('/me?$select=id')))
    for (const call of calls.filter(s => s.includes('get-access-token'))) {
      assert.ok(call.includes('--subscription subscription'))
      assert.equal(call.includes('--tenant'), false)
    }
  })

  it('rejects workload substitution, wrong identity/tenant and network failures without grants', async () => {
    assert.equal(typeof bootstrap.runSqlBootstrap, 'function')
    for (const account of [
      { tenantId, id: 'subscription', user: { type: 'servicePrincipal' } },
      { tenantId: 'other', id: 'subscription', user: { type: 'user' } },
    ]) {
      let connected = false
      await assert.rejects(() => bootstrap.runSqlBootstrap(options, {
        run: async () => account, connect: async () => { connected = true },
      }), /interactive|context/i)
      assert.equal(connected, false)
    }
    await assert.rejects(() => bootstrap.runSqlBootstrap(options, {
      run: async args => args.includes('show')
        ? { tenantId, id: 'subscription', user: { type: 'user' } } : { id: 'other' },
      connect: async () => assert.fail('must not connect'),
    }), /identity/i)
  })

  it('retains workload roles and schema owner without creating any human user', () => {
    assert.equal(typeof bootstrap.buildWorkloadSql, 'function')
    const query = bootstrap.buildWorkloadSql('runtime]fixture')
    assert.match(query, /AUTHORIZATION dbo/)
    for (const role of ['db_datareader', 'db_datawriter', 'db_ddladmin']) assert.ok(query.includes(role))
    assert.match(query, /runtime\]\]fixture/)
    assert.doesNotMatch(query, /Directory Readers/)
  })

  it('two direct members operate as self with fresh connections and no individual SQL user; ten repeats/two concurrent', async () => {
    const groupId = '33333333-3333-3333-3333-333333333333'
    const second = '44444444-4444-4444-4444-444444444444'
    const members = [objectId, second]
    const connections = [], queries = []
    const invoke = async memberId => bootstrap.runSqlBootstrap({ ...options, groupObjectId: groupId,
      objectId: memberId, mode: 'apply' }, {
      run: async args => {
        const url = args[args.indexOf('--url') + 1]
        if (args[1] === 'show') return { tenantId, id: 'subscription', user: { type: 'user' } }
        if (args[1] === 'get-access-token') return { tenant: tenantId, accessToken: `fixture.${Buffer.from(JSON.stringify({
          tid: tenantId, oid: memberId, aud: 'https://database.windows.net/', exp: Math.floor(Date.now()/1000)+600,
        })).toString('base64url')}.fixture` }
        if (url.includes('/me?')) return { id: memberId }
        if (url.includes('/administrators/')) return { properties: { sid: groupId, tenantId, administratorType: 'ActiveDirectory' } }
        if (url.includes('/members?') || url.includes('/transitiveMembers?'))
          return { value: members.map(id => ({ id, '@odata.type': '#microsoft.graph.user' })) }
        if (url.includes('/users/')) return { id: url.split('/users/')[1].split('?')[0], accountEnabled: true,
          userType: 'Member', userPrincipalName: `${memberId}@example.test`, displayName: 'Fixture Member' }
        if (url.includes(`/groups/${groupId}?`)) return { id: groupId, securityEnabled: true, mailEnabled: false,
          groupTypes: [], displayName: 'Fixture Group' }
        assert.fail(`Unexpected CLI request ${args.join(' ')}`)
      },
      connect: async config => {
        connections.push(config)
        return { request: () => ({ query: async text => {
          queries.push(text)
          assert.doesNotMatch(text, /CREATE USER|ALTER ROLE|DROP|RoleAssignments/i)
          return { recordset: [{ schemaReady: true, schemaOwner: 'dbo', databaseName: 'fixture', logicalServerName: 'fixture' }] }
        } }), close: async () => connections.push('closed') }
      },
    })
    for (let i=0;i<10;i++) for (const member of members) assert.equal((await invoke(member)).productionReady,false)
    await Promise.all(members.map(invoke))
    assert.equal(connections.filter(c => c==='closed').length,22)
    assert.equal(new Set(connections.filter(c => c!=='closed')).size,22)
    assert.equal(queries.filter(q=>q.includes('AUTHORIZATION dbo')).length,22)
  })

  it('reports network vs human SQL access failures distinctly and propagates unknown failures', async () => {
    const run = async args => {
      if (args[1]==='show') return { tenantId,id:'subscription',user:{type:'user'} }
      if (args[1]==='get-access-token') return { tenant: tenantId,accessToken:`fixture.${Buffer.from(JSON.stringify({
        tid:tenantId,oid:objectId,aud:'https://database.windows.net/',exp:Math.floor(Date.now()/1000)+600,
      })).toString('base64url')}.fixture` }
      const url=args[args.indexOf('--url')+1]
      if(url.includes('/administrators/')) return {properties:{sid:objectId,tenantId,administratorType:'ActiveDirectory'}}
      if(url.includes('/users/')) return {id:objectId,accountEnabled:true,userType:'Member',displayName:'Fixture',userPrincipalName:'fixture@example.test'}
      return {id:objectId}
    }
    for(const [code,expected] of [['ETIMEOUT','sql_network_required'],['ELOGIN','sql_human_access_required'],['OTHER','OTHER']]) {
      await assert.rejects(()=>bootstrap.runSqlBootstrap(options,{run,connect:async()=>{throw Object.assign(new Error('fixture'),{code})}}),
        {code:expected})
    }
  })

  it('keeps workload provisioning separate and never substitutes its credential for human verification', async () => {
    let tokens=0
    const queries=[]
    const run=async args=>{
      if(args[1]==='show') return {tenantId,id:'subscription',user:{type:'servicePrincipal'}}
      const url=args[args.indexOf('--url')+1]
      if(url.includes('?$filter=')) return {value:[{id:'graph',appRoles:[{
        id:'application-read',value:'Application.Read.All',isEnabled:true,allowedMemberTypes:['Application'],
      }]}]}
      if(url.includes('/appRoleAssignments')) return {value:[{
        principalId:'server-identity',resourceId:'graph',appRoleId:'application-read',
      }]}
      assert.fail('Workload provisioning must not call /me, human user endpoints or consent writers')
    }
    const getWorkloadToken=async scope=>{
      tokens++
      assert.equal(scope,'https://database.windows.net/.default')
      return {token:'mock-workload-token',expiresOnTimestamp:Date.now()+60_000}
    }
    const connect=async()=>({request:()=>({query:async text=>{
      queries.push(text)
      return {recordset:[{schemaReady:true,schemaOwner:'dbo',databaseName:'fixture',logicalServerName:'fixture'}]}
    }}),close:async()=>{}})
    const result=await bootstrap.runSqlBootstrap({...options,objectId:undefined,purpose:'workload',mode:'apply',
      identityNames:['runtime-a','runtime-b'],sqlServerPrincipalId:'server-identity'},{run,getWorkloadToken,connect})
    assert.equal(result.productionReady,false)
    assert.equal(result.purpose,'workload')
    assert.ok(queries.some(q=>q.includes('CREATE USER [runtime-a]')))
    assert.ok(queries.some(q=>q.includes('CREATE USER [runtime-b]')))
    assert.equal(tokens,1)
    await assert.rejects(()=>bootstrap.runSqlBootstrap(options,{run,getWorkloadToken,connect}),/interactive CLI/)
    assert.equal(tokens,1)
  })
})
