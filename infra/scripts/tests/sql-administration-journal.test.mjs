import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { openTransitionJournal, readAdministrationGrantInventory } from '../reconcile-entra-administration.mjs'
import { createSqlJournalStore } from '../sql-administration-journal.mjs'

const physicalSqlTarget = { subscriptionId: 'subscription', resourceGroup: 'synthetic',
  serverName: 'synthetic', serverFqdn: 'synthetic.database.windows.net', databaseName: 'synthetic' }
const options = { tenantId: 'tenant', targetKey: 'environment/sql', owner: 'operator',
  transitionId: 'transition', desiredFingerprint: 'desired',
  candidateConfiguration: { mode: 'individual', authorityVersion: 1, legacyIndividualObjectId: 'operator' },
  physicalSqlTarget }
const token = claims => `synthetic.${Buffer.from(JSON.stringify({
  tid: 'tenant', oid: 'operator', aud: 'https://database.windows.net/',
  exp: Math.floor(Date.now() / 1000) + 3600, ...claims,
})).toString('base64url')}.synthetic`
const run = claims => async args => args[1] === 'show'
  ? { tenantId: 'tenant', id: 'subscription', user: { type: 'user' } }
  : { tenant: 'tenant', accessToken: token(claims) }

test('SQL journal rejects another CLI tenant, actor, audience or expired token before connecting', async () => {
  for (const claims of [{ tid: 'other' }, { oid: 'other' }, { aud: 'other' }, { exp: 1 }]) {
    let connected = false
    await assert.rejects(openTransitionJournal(options, {
      run: run(claims), connect: async () => { connected = true },
    }), { code: 'sql_journal_access_required' })
    assert.equal(connected, false)
  }
  await assert.rejects(openTransitionJournal(options, {
    run: async () => ({ tenantId: 'other', id: 'subscription', user: { type: 'user' } }),
    connect: async () => { throw new Error('Must not connect') },
  }), { code: 'azure_context_mismatch' })
})

test('SQL target mismatch closes an owned connection before initializing any journal', async () => {
  let closed = 0, queries = 0
  await assert.rejects(openTransitionJournal(options, {
    run: run({}), connect: async configuration => {
      assert.equal(configuration.options.encrypt, true)
      assert.equal(configuration.options.trustServerCertificate, false)
      assert.equal(configuration.authentication.type, 'azure-active-directory-access-token')
      return { close: async () => { closed++ }, request: () => ({
        async query(text) {
          queries++
          assert.ok(text.includes('DB_NAME()'))
          return { recordset: [{ DatabaseName: 'another-database', LogicalServerName: 'synthetic' }] }
        },
      }) }
    },
  }), { code: 'sql_target_mismatch' })
  assert.equal(closed, 1)
  assert.equal(queries, 1)
})

// Opt-in integration transport for an isolated local SQL Server database.
// The production adapter's actual T-SQL executes unchanged; no Azure is accessed.
const localDb = process.env.ADMINISTRATION_JOURNAL_LOCALDB
if (localDb) {
  if (!/^\(localdb\)\\[A-Za-z0-9_]+$/.test(localDb))
    throw new Error('Journal integration tests accept only a local SQL Server LocalDB instance.')

  test('SQL Server journal leases, conditional writes, persistence and migration safeguards', { timeout: 180_000 }, async t => {
    const database = `JournalTests_${randomUUID().replaceAll('-', '')}`
    const execute = (text, values = {}, catalog = database) => new Promise((resolve, reject) => {
      const declarations = Object.entries(values).map(([key, value]) => {
        assert.match(key, /^[A-Za-z][A-Za-z0-9_]*$/)
        const literal = value == null ? 'NULL' : `N'${String(value).replaceAll("'", "''")}'`
        return `DECLARE @${key} nvarchar(max)=${literal};`
      }).join('\n')
      const child = spawn('sqlcmd', ['-S', localDb, '-d', catalog, '-E', '-b', '-l', '60',
        '-s', '\x1f', '-y', '0', '-w', '65535'], { stdio: ['pipe', 'pipe', 'pipe'] })
      let output = '', errors = ''
      child.stdout.on('data', chunk => { output += chunk })
      child.stderr.on('data', chunk => { errors += chunk })
      child.once('error', reject)
      child.once('close', code => {
        if (code !== 0) {
          const message = (errors + output).trim()
          reject(Object.assign(new Error(message), { number: Number(/Msg (\d+)/.exec(message)?.[1]) }))
        } else resolve(output.split(/\r?\n/).map(line => line.trim()).filter(Boolean))
      })
      child.stdin.end(`SET NOCOUNT ON;\n${declarations}\n${text}\nGO\n`)
    })
    const makePool = user => ({
      request() {
        const values = {}
        return {
          input(key, value) { values[key] = value; return this },
          async query(text) {
            const lines = await execute(user ? `EXECUTE AS USER=N'${user}';\n${text}` : text, values)
            let recordset = []
            if (text.startsWith('SELECT OBJECT_ID')) recordset = [{ Id: lines[0] === 'NULL' ? null : Number(lines[0]) }]
            else if (text.startsWith('SELECT State,')) recordset = lines.map(line => {
              const [State, Version] = line.split('\x1f').map(value => value.trim())
              return { State, Version }
            })
            else if (text.includes('OUTPUT CAST(')) recordset = lines.map(Version => ({ Version }))
            else if (text.includes('OUTPUT inserted.TargetHash')) recordset = lines.map(TargetHash => ({ TargetHash }))
            return { recordset }
          },
        }
      },
    })
    const pool = makePool()
    const make = (targetKey, tenantId = 'tenant') => createSqlJournalStore({ pool, tenantId, targetKey })
    await execute(`CREATE DATABASE [${database}]`, {}, 'master')
    try {
      await t.test('resume-only never creates missing coordination schema', async () => {
        await assert.rejects(make('missing').initialize('{}', true), { code: 'durable_state_required' })
        assert.deepEqual(await execute("SELECT OBJECT_ID(N'talentmatch_deployment.AdministrationDeploymentJournals',N'U')"), ['NULL'])
      })
      await t.test('competing initializers and operators have exactly one lease winner', async () => {
        const stores = [make('race'), make('race')]
        await Promise.all(stores.map(store => store.initialize('{"saved":true}', false)))
        const results = await Promise.allSettled(stores.map(store => store.acquire()))
        assert.equal(results.filter(result => result.status === 'fulfilled').length, 1)
        assert.equal(results.find(result => result.status === 'rejected').reason.statusCode, 409)
        await stores[results.findIndex(result => result.status === 'fulfilled')].release()
      })
      await t.test('version checks reject lost updates and stale owners cannot release a replacement', async () => {
        const first = make('versions'), second = make('versions')
        await first.initialize('{"saved":true}', false)
        await first.acquire()
        const row = await first.read()
        await first.renew()
        assert.deepEqual(await first.read(), row)
        const updates = await Promise.allSettled([
          first.write('{"saved":1}', row.version), first.write('{"saved":2}', row.version),
        ])
        assert.equal(updates.filter(result => result.status === 'fulfilled').length, 1)
        assert.equal(updates.find(result => result.status === 'rejected').reason.statusCode, 412)
        await execute(`UPDATE talentmatch_deployment.AdministrationDeploymentJournals
          SET LeaseExpiresAt=DATEADD(second,-1,SYSUTCDATETIME()) WHERE TargetKey=N'versions'`)
        await second.acquire()
        await assert.rejects(first.renew(), { statusCode: 412 })
        await assert.rejects(first.write('{}', row.version), { statusCode: 412 })
        await first.release()
        assert.ok((await second.read()).text.includes('"saved":'))
        await second.release()
      })
      await t.test('durable checkpoints and increasing fences survive reopening without any Blob configuration', async () => {
        const descriptor = { ...options, targetKey: 'persistent', physicalSqlTarget: undefined }
        const first = await openTransitionJournal(descriptor, { store: make('persistent') })
        const before = { payload: "quoted ' payload " + 'x'.repeat(7000) }
        const intent = await first.recordIntent({ operation: 'effect', before, beforeHash: 'before' })
        await first.close()
        const resumed = await openTransitionJournal(descriptor, { store: make('persistent') })
        assert.equal(resumed.fencingToken, first.fencingToken + 1)
        assert.deepEqual(resumed.snapshot().transition.operations[0].before, before)
        await resumed.reconcilePending(intent, async () => ({ actual: 'applied' }), async () => 'applied')
        assert.equal(resumed.snapshot().transition.operations[0].result, 'verified')
        await resumed.close()
      })
      await t.test('tenant and target bindings isolate separate journals', async () => {
        const first = make('shared-target', 'first-tenant'), second = make('shared-target', 'second-tenant')
        await first.initialize('{"tenant":1}', false)
        await second.initialize('{"tenant":2}', false)
        await first.acquire(); await second.acquire()
        assert.equal((await first.read()).text, '{"tenant":1}')
        assert.equal((await second.read()).text, '{"tenant":2}')
        await first.release(); await second.release()
      })
      await t.test('existing transition history cannot silently reset the journal fence', async () => {
        await execute(`EXEC(N'CREATE SCHEMA talentmatch');`)
        await execute(`CREATE TABLE talentmatch.AdministrationTransitions(TargetKey nvarchar(2000));
          INSERT INTO talentmatch.AdministrationTransitions VALUES(N'legacy-history');`)
        await assert.rejects(make('legacy-history').initialize('{}', false), { code: 'journal_migration_required' })
        const existing = make('persistent')
        await existing.initialize('{}', false)
        await existing.acquire()
        assert.ok(JSON.parse((await existing.read()).text).fencingToken > 0)
        await existing.release()
      })
      await t.test('runtime database roles cannot read, change or drop the deployment journal', async () => {
        await execute(`CREATE USER JournalRuntime WITHOUT LOGIN;
          ALTER ROLE db_datareader ADD MEMBER JournalRuntime;
          ALTER ROLE db_datawriter ADD MEMBER JournalRuntime;
          ALTER ROLE db_ddladmin ADD MEMBER JournalRuntime;
          ALTER ROLE talentmatch_deployment_restricted ADD MEMBER JournalRuntime;
          CREATE USER JournalOperator WITHOUT LOGIN;
          ALTER ROLE talentmatch_deployment_operator ADD MEMBER JournalOperator;`)
        for (const statement of [
          'SELECT State FROM talentmatch_deployment.AdministrationDeploymentJournals',
          "UPDATE talentmatch_deployment.AdministrationDeploymentJournals SET State=N'{}'",
          'DROP TABLE talentmatch_deployment.AdministrationDeploymentJournals',
        ]) {
          await assert.rejects(execute(`EXECUTE AS USER=N'JournalRuntime'; ${statement}; REVERT;`))
        }
        assert.ok((await execute(`EXECUTE AS USER=N'JournalOperator';
          SELECT COUNT(*) FROM talentmatch_deployment.AdministrationDeploymentJournals; REVERT;`)).length)
      })
      await t.test('scoped operators resume existing journals but cannot initialize an unreviewed target', async () => {
        const operatorPool = makePool('JournalOperator')
        const existing = createSqlJournalStore({ pool: operatorPool, tenantId: 'tenant', targetKey: 'persistent' })
        await existing.initialize('{}', false)
        await existing.acquire()
        assert.ok(JSON.parse((await existing.read()).text).fencingToken > 0)
        await existing.release()
        const unreviewed = createSqlJournalStore({ pool: operatorPool, tenantId: 'tenant', targetKey: 'unreviewed' })
        await assert.rejects(unreviewed.initialize('{}', false), { code: 'sql_journal_bootstrap_required' })
      })
      await t.test('runtime SID protection does not create missing workload users', async () => {
        const before = await execute('SELECT COUNT(*) FROM sys.database_principals')
        await createSqlJournalStore({ pool, tenantId: 'tenant', targetKey: 'workload-inventory',
          runtimeClientIds: [randomUUID()] }).initialize('{}', false)
        assert.deepEqual(await execute('SELECT COUNT(*) FROM sys.database_principals'), before)
      })
      await t.test('client-ID SID protection restricts the existing runtime, not an object-ID decoy, and preserves its roles', async () => {
        const clientId = randomUUID(), objectId = randomUUID()
        await execute(`CREATE USER ClientIdRuntime WITHOUT LOGIN;
          CREATE USER ObjectIdDecoy WITHOUT LOGIN;
          ALTER ROLE db_datareader ADD MEMBER ClientIdRuntime;
          ALTER ROLE db_datawriter ADD MEMBER ClientIdRuntime;
          ALTER ROLE db_ddladmin ADD MEMBER ClientIdRuntime;`)
        const protectedPool = {
          request() {
            const request = pool.request()
            return {
              input(key, value) { request.input(key, value); return this },
              query(text) {
                if (text.includes('Cannot protect the SQL administration journal.')) {
                  // LocalDB has no Entra users; substitute only their catalog SID/type.
                  text = `SELECT principal_id,name,
                    CASE WHEN name=N'ClientIdRuntime' THEN CONVERT(binary(16),CONVERT(uniqueidentifier,N'${clientId}'))
                      WHEN name=N'ObjectIdDecoy' THEN CONVERT(binary(16),CONVERT(uniqueidentifier,N'${objectId}'))
                      ELSE sid END AS sid,
                    CASE WHEN name IN(N'ClientIdRuntime',N'ObjectIdDecoy') THEN 'E' ELSE type END AS type
                    INTO #workload_principals FROM sys.database_principals;
                    ${text.replaceAll('sys.database_principals', '#workload_principals')}`
                }
                return request.query(text)
              },
            }
          },
        }
        const store = createSqlJournalStore({ pool: protectedPool, tenantId: 'tenant',
          targetKey: 'client-id-restrictions', runtimeClientIds: [clientId] })
        await store.initialize('{}', false)
        await store.initialize('{}', false)
        assert.deepEqual(await execute(`SELECT CONCAT(
          IS_ROLEMEMBER(N'talentmatch_deployment_restricted',N'ClientIdRuntime'),'/',
          IS_ROLEMEMBER(N'talentmatch_deployment_restricted',N'ObjectIdDecoy'),'/',
          IS_ROLEMEMBER(N'db_datareader',N'ClientIdRuntime'),'/',
          IS_ROLEMEMBER(N'db_datawriter',N'ClientIdRuntime'),'/',
          IS_ROLEMEMBER(N'db_ddladmin',N'ClientIdRuntime'))`), ['1/0/1/1/1'])
      })
      await t.test('grant inventory preserves every permission across mixed SQL catalog collations', async () => {
        const fixture = `
CREATE TABLE #inventory_principals(principal_id int,sid varbinary(16),type char(1),
  name nvarchar(128) COLLATE Latin1_General_CI_AS_KS_WS);
CREATE TABLE #inventory_members(member_principal_id int,role_principal_id int);
CREATE TABLE #inventory_permissions(grantee_principal_id int,grantor_principal_id int,
  state_desc nvarchar(60) COLLATE SQL_Latin1_General_CP1_CI_AS,
  permission_name nvarchar(128) COLLATE SQL_Latin1_General_CP1_CI_AS,
  class int,major_id int,minor_id int);
CREATE TABLE #inventory_schemas(schema_id int,principal_id int);
CREATE TABLE #inventory_objects(object_id int,principal_id int);
INSERT INTO #inventory_principals VALUES
  (17,0x33221100554477668899aabbccddeeff,'E',N'Synthetic workload'),
  (42,0x00000000000000000000000000000000,'R',N'custom_role');
INSERT INTO #inventory_members VALUES(17,42);
INSERT INTO #inventory_permissions VALUES(17,17,N'GRANT',N'SELECT',1,81,0);
INSERT INTO #inventory_schemas VALUES(9,17);
INSERT INTO #inventory_objects VALUES(81,17);
`
        const catalogTables = {
          'sys.database_principals': '#inventory_principals',
          'sys.database_role_members': '#inventory_members',
          'sys.database_permissions': '#inventory_permissions',
          'sys.schemas': '#inventory_schemas',
          'sys.objects': '#inventory_objects',
        }
        const inventoryPool = { request: () => ({
          async query(text) {
            if (text.includes('AS ProvenanceTable')) return { recordset: [{}] }
            for (const [catalog, table] of Object.entries(catalogTables)) text = text.replaceAll(catalog, table)
            const lines = await execute(fixture + text)
            return { recordset: lines.map(line => {
              const [principal, sid, role, Permission] = line.split('\x1f').map(value => value.trim())
              return { PrincipalId: Number(principal), PrincipalSid: Buffer.from(sid.slice(2), 'hex'),
                RoleId: Number(role), Permission }
            }) }
          },
        }) }
        const rows = await readAdministrationGrantInventory({ pool: inventoryPool, sqlTargetKey: 'synthetic/sql',
          apiServicePrincipalObjectId: '11111111-1111-4111-8111-111111111111',
          adminAppRoleId: '22222222-2222-4222-8222-222222222222',
          graph: async (_url, init) => { assert.equal(init.method, 'GET'); return { value: [] } } })
        assert.deepEqual(rows.map(row => row.permission).sort(), [
          'custom_role', 'external_principal', 'GRANT:SELECT:1:81:0',
          'schema_owner:9', 'object_owner:81', 'grantor:GRANT:SELECT:1:81:0:17',
        ].sort())
        assert.ok(rows.every(row => row.plane === 'sql'
          && row.principalObjectId === '00112233-4455-6677-8899-aabbccddeeff'
          && row.principalSid === '0x33221100554477668899aabbccddeeff'
          && row.managementSource === undefined))
      })
      await t.test('base-schema initialization preserves delegated-v3 bulk rows without recreating retired indexes or columns', async () => {
        const batches = readFileSync(new URL('../../../server/storage/schema.sql', import.meta.url), 'utf8')
          .split(/\n(?=IF NOT EXISTS|CREATE (?:UNIQUE )?INDEX)/)
          .map(batch => batch.trim())
          .filter(batch => /^IF NOT EXISTS/.test(batch)
            && /name = 'IX_BulkScoringRequests_Status_(?:ExpiresAt|OwningStack)'/.test(batch))
        assert.equal(batches.length, 2)
        await execute(`IF SCHEMA_ID(N'talentmatch') IS NULL EXEC(N'CREATE SCHEMA talentmatch');
          CREATE TABLE talentmatch.BulkScoringRequests (
          Id nvarchar(36) NOT NULL PRIMARY KEY,Status nvarchar(20) NOT NULL,
          ExpiresAt datetime2 NULL,AccessModel nvarchar(20) NOT NULL,OwningStack nvarchar(1) NULL);
          INSERT INTO talentmatch.BulkScoringRequests VALUES(N'preserved-request',N'completed',NULL,N'same_tenant',N'B');`)
        for (const batch of batches) await execute(batch)
        assert.deepEqual(await execute(`SELECT COUNT(*) FROM sys.indexes
          WHERE object_id=OBJECT_ID(N'talentmatch.BulkScoringRequests')
          AND name IN ('IX_BulkScoringRequests_Status_ExpiresAt','IX_BulkScoringRequests_Status_OwningStack')`), ['2'])
        await execute(`DROP INDEX IX_BulkScoringRequests_Status_ExpiresAt ON talentmatch.BulkScoringRequests;
          DROP INDEX IX_BulkScoringRequests_Status_OwningStack ON talentmatch.BulkScoringRequests;
          ALTER TABLE talentmatch.BulkScoringRequests DROP COLUMN AccessModel,OwningStack;`)
        for (let attempt = 0; attempt < 2; attempt++) for (const batch of batches) await execute(batch)
        const saved = await execute(`SELECT Id,Status FROM talentmatch.BulkScoringRequests`)
        assert.deepEqual(saved.map(line => line.split('\u001f').map(value => value.trim())),
          [['preserved-request', 'completed']])
        assert.deepEqual(await execute(`SELECT COUNT(*) FROM sys.indexes
          WHERE object_id=OBJECT_ID(N'talentmatch.BulkScoringRequests')
          AND name IN ('IX_BulkScoringRequests_Status_ExpiresAt','IX_BulkScoringRequests_Status_OwningStack')`), ['0'])
        assert.deepEqual(await execute(`SELECT COUNT(*) FROM sys.columns
          WHERE object_id=OBJECT_ID(N'talentmatch.BulkScoringRequests') AND name IN ('AccessModel','OwningStack')`), ['0'])
      })
    } finally {
      await execute(`ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE;
        DROP DATABASE [${database}];`, {}, 'master')
    }
  })
}
