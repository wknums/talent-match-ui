import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'

const schema = readFileSync(resolve(process.cwd(), 'server/storage/schema-sqlite.sql'), 'utf8')
const migration = readFileSync(resolve(process.cwd(), 'server/storage/db.ts'), 'utf8')

describe('SQLite authorization aggregate schema', () => {
  it('adds supersession on a populated store without changing jobs, applications, disabled identities, scope/defaults, provenance or audit history', async () => {
    const legacy = schema.replace(/^ {4}SupersedesTransitionId TEXT NULL,\r?\n/m, '')
      .replace(/^ {4}SupersededByTransitionId TEXT NULL,\r?\n/m, '')
      .replace(/^ {4}SupersededAt TEXT NULL,\r?\n/m, '')
      .replace(' AND SupersededByTransitionId IS NULL', '')
    const db = new Database(':memory:')
    try {
      db.pragma('foreign_keys = ON'); db.exec(legacy)
      db.exec(`INSERT INTO Users(Id,Username,Role,AuthenticationProvider,EntraTenantId,EntraObjectId,IsActive,AuthorizationVersion)
        VALUES('disabled','disabled@example.test','recruiter','entra','tenant','disabled',0,6);
        INSERT INTO Organizations(Id,Name,UpdatedBy) VALUES('org','Preserved','fixture');
        INSERT INTO Departments(Id,OrganizationId,Name,UpdatedBy) VALUES('dept','org','Preserved','fixture');
        INSERT INTO DepartmentMemberships(Id,UserId,OrganizationId,DepartmentId,UpdatedBy) VALUES('dm','disabled','org','dept','fixture');
        INSERT INTO OrganizationMemberships(Id,UserId,OrganizationId,DefaultDepartmentMembershipId,UpdatedBy)
          VALUES('om','disabled','org','dm','fixture');
        INSERT INTO RoleAssignments(Id,UserId,TenantId,UserObjectId,Role,OrganizationId,Source,UpdatedBy)
          VALUES('scoped','disabled','tenant','disabled','business_panel','org','delegated','fixture');
        INSERT INTO Jobs(Id,Title,Department,Organisation,PostingDate,OrganizationId,DepartmentId)
          VALUES('job','Preserved','Preserved','Preserved','2026-01-01','org','dept');
        INSERT INTO Applications(Id,JobId,CandidateRef,FinalScore,Status) VALUES('application','job','synthetic',83,'Scored');
        INSERT INTO ProcessingEvents(Id,Actor,Action,EntityType,EntityId,DetailsJson,CorrelationId)
          VALUES('audit','fixture','preserved.history','Application','application','{"preserve":true}','original');
        INSERT INTO AdministrationTransitions(Id,TargetKey,DesiredFingerprint,CandidateConfiguration,Phase,
          CommittedVersion,CandidateVersion,LeaseOwner,LeaseExpiresAt,FencingToken,ExternalOperations,GrantInventory,
          StartedAt,UpdatedAt,ActorId,CorrelationId,FailureCode)
          VALUES('failed','environment/sql','original','{}','failed',0,1,'original','2026-01-01',7,
          '[{"id":"intent","result":"pending"}]','["original-before-image"]','2026-01-01','2026-01-01','original','original','original-failure');
        INSERT INTO ManagedGrantProvenance(Id,PrincipalObjectId,PrincipalSid,Resource,Permission,ManagementSource,
          OriginatingTransitionId,BeforeState,AfterState)
          VALUES('ownership','workload','0x0011','sql','db_datareader','independent','failed','{}','{}');`)
      const tables = ['Users', 'Organizations', 'Departments', 'OrganizationMemberships', 'DepartmentMemberships',
        'Jobs', 'Applications', 'RoleAssignments', 'ProcessingEvents', 'ManagedGrantProvenance', 'AdministrationTransitions']
      const columns = new Map(tables.map(table => [table,
        (db.prepare(`PRAGMA table_info(${table})`).all() as any[]).map(column => `"${column.name}"`).join(',')]))
      const read = () => tables.map(table => db.prepare(`SELECT ${columns.get(table)} FROM ${table} ORDER BY Id`).all())
      const before = read()
      const identities = db.prepare("SELECT name,rootpage FROM sqlite_master WHERE type='table' ORDER BY name").all()
      const { ensureSqliteAdministrationSchema } = await import('../../server/storage/db.js')
      ensureSqliteAdministrationSchema(db); ensureSqliteAdministrationSchema(db)
      expect(read()).toEqual(before)
      expect(db.prepare("SELECT name,rootpage FROM sqlite_master WHERE type='table' ORDER BY name").all()).toEqual(identities)
      expect(db.prepare('SELECT SupersedesTransitionId,SupersededByTransitionId,SupersededAt FROM AdministrationTransitions').get())
        .toEqual({ SupersedesTransitionId: null, SupersededByTransitionId: null, SupersededAt: null })
      expect(db.pragma('foreign_key_check')).toEqual([])
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
      expect(() => db.prepare(`INSERT INTO AdministrationTransitions SELECT 'duplicate',TargetKey,'other',PriorConfiguration,
        CandidateConfiguration,Phase,CommittedVersion,2,LeaseOwner,LeaseExpiresAt,8,ExternalOperations,PriorSqlAdministrator,
        GrantInventory,StartedAt,UpdatedAt,ActorId,CorrelationId,FailureCode,NULL,NULL,NULL FROM AdministrationTransitions`).run())
        .toThrow(/UNIQUE constraint failed: AdministrationTransitions.TargetKey/)
    } finally { db.close() }
  })

  it('guardedly upgrades legacy mixed receipt constraints without dropping history tables', async () => {
    const db = new Database(':memory:')
    try {
      db.pragma('foreign_keys = ON')
      db.exec(schema.replace("CapabilityInventoryPassed = 1 AND (Stack <> 'sql' OR SqlBootstrapPassed = 1)",
        'CapabilityInventoryPassed = 1 AND SqlBootstrapPassed = 1'))
      const { ensureSqliteAdministrationSchema } = await import('../../server/storage/db.js')
      const columns = db.prepare('PRAGMA table_info(VerificationReceipts)').all()
      ensureSqliteAdministrationSchema(db)
      ensureSqliteAdministrationSchema(db)
      expect(db.prepare('PRAGMA table_info(VerificationReceipts)').all()).toEqual(columns)
      expect((db.prepare("SELECT sql FROM sqlite_master WHERE name='VerificationReceipts'").get() as any).sql).toContain("Stack <> 'sql'")
      expect(db.pragma('foreign_key_check')).toEqual([])
    } finally { db.close() }
  })
  it('rejects an ambiguous legacy job/default backfill without guessing context or losing jobs', async () => {
    const db = new Database(':memory:')
    try {
      db.exec(schema)
      db.exec(`INSERT INTO Jobs (Id,Title,Department,Organisation,PostingDate)
        VALUES ('legacy','Synthetic','','','2026-01-01')`)
      const { ensureSqliteJobAuthorizationScopes } = await import('../../server/storage/db.js')
      expect(() => ensureSqliteJobAuthorizationScopes(db)).toThrow(/explicit.*scope/i)
      expect(db.prepare("SELECT OrganizationId,DepartmentId FROM Jobs WHERE Id='legacy'").get())
        .toEqual({ OrganizationId: null, DepartmentId: null })
      expect(db.inTransaction).toBe(false)
    } finally { db.close() }
  })

  it('normalizes unambiguous populated legacy job names once and preserves existing keys on rerun', async () => {
    const db = new Database(':memory:')
    try {
      db.exec(schema)
      db.exec(`INSERT INTO Jobs (Id,Title,Department,Organisation,PostingDate)
        VALUES ('legacy','Synthetic','Initial','Synthetic organization','2026-01-01')`)
      const { ensureSqliteJobAuthorizationScopes } = await import('../../server/storage/db.js')
      ensureSqliteJobAuthorizationScopes(db)
      const snapshot = db.prepare('SELECT * FROM Jobs').all()
      ensureSqliteJobAuthorizationScopes(db)
      expect(db.prepare('SELECT * FROM Jobs').all()).toEqual(snapshot)
      expect(db.prepare('SELECT COUNT(*) AS count FROM Organizations').get()).toEqual({ count: 1 })
      expect(db.prepare('SELECT COUNT(*) AS count FROM Departments').get()).toEqual({ count: 1 })
      expect(() => db.exec('DELETE FROM Departments')).toThrow()
      expect(db.pragma('foreign_key_check')).toEqual([])
      expect(() => db.exec(`INSERT INTO Jobs (Id,Title,Department,Organisation,PostingDate)
        VALUES ('invalid','Synthetic','','','2026-01-01')`)).toThrow(/scope/i)
    } finally { db.close() }
  })
  it('upgrades a populated pre-amendment store twice without changing provider, disablement, version or revoked history', async () => {
    const legacy = schema.replace(/\r\n/g, '\n')
      .replace(/-- 20\. SYSTEM ADMINISTRATION[\s\S]*?(?=-- 19\. OPTIONAL PARALLEL UPLOADS)/, '')
      .replace(/^.*Purpose TEXT NOT NULL DEFAULT 'scoped'.*\n/m, '')
      .replace(/^.*UNIQUE \(Id, TenantId, GroupObjectId\),\n/m, '')
      .replace(/^.*ManagementSource TEXT NOT NULL DEFAULT.*\n/m, '')
      .replace(/^.*ManagedTransitionId TEXT NULL REFERENCES.*\n/m, '')
      .replace(/,\n {4}CHECK \(Source IN[\s\S]*?(?=\n\);)/, '')
      .replace(/^CREATE UNIQUE INDEX IF NOT EXISTS UX_RoleAssignments_ActiveDelegatedOrganization.*\n/m, '')
    const db = new Database(':memory:')
    try {
      db.pragma('foreign_keys = ON')
      db.exec(legacy)
      db.exec(`INSERT INTO Users (Id,Username,Role,AuthenticationProvider,EntraTenantId,EntraObjectId,IsActive,AuthorizationVersion)
        VALUES ('member','synthetic-member','recruiter','entra','tenant','member',0,6);
        INSERT INTO RoleAssignments (Id,UserId,TenantId,UserObjectId,Role,Source,Status,RevokedAt,UpdatedBy)
        VALUES ('history','member','tenant','member','admin','bootstrap','revoked','2026-01-01','test');`)
      const { ensureSqliteAdministrationSchema } = await import('../../server/storage/db.js')
      ensureSqliteAdministrationSchema(db)
      const snapshot = db.prepare('SELECT * FROM Users').all()
      db.exec(schema)
      ensureSqliteAdministrationSchema(db)
      expect(db.prepare('SELECT * FROM Users').all()).toEqual(snapshot)
      expect(db.prepare('SELECT ManagementSource, Status FROM RoleAssignments').get())
        .toEqual({ ManagementSource: 'independent', Status: 'revoked' })
      expect(db.pragma('foreign_key_check')).toEqual([])
      expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
    } finally { db.close() }
  })

  it('rejects duplicate legacy null-department scopes atomically rather than deleting grants to make the index pass', async () => {
    const db = new Database(':memory:')
    try {
      db.exec(schema)
      db.exec(`DROP INDEX UX_RoleAssignments_ActiveDelegatedOrganization;
        INSERT INTO Users (Id,Username,Role,PasswordHash) VALUES ('user','synthetic','recruiter','synthetic');
        INSERT INTO Organizations (Id,Name,UpdatedBy) VALUES ('org','synthetic','test');
        INSERT INTO RoleAssignments (Id,UserId,TenantId,UserObjectId,Role,OrganizationId,Source,UpdatedBy)
        VALUES ('one','user','tenant','object','business_panel','org','delegated','test'),
               ('two','user','tenant','object','business_panel','org','delegated','test');`)
      const { ensureSqliteAdministrationSchema } = await import('../../server/storage/db.js')
      expect(() => ensureSqliteAdministrationSchema(db)).toThrow()
      expect(db.prepare('SELECT COUNT(*) AS count FROM RoleAssignments').get()).toEqual({ count: 2 })
      expect(db.inTransaction).toBe(false)
    } finally { db.close() }
  })

  it('creates committed authority, fenced transitions, receipts and immutable ownership attribution', () => {
    const db = new Database(':memory:')
    try {
      db.pragma('foreign_keys = ON')
      db.exec(schema)
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
      expect(tables.map(table => table.name)).toEqual(expect.arrayContaining([
        'SystemAdministrationConfigurations', 'AdministrationTransitions', 'VerificationReceipts', 'ManagedGrantProvenance',
      ]))
      const configurationKeys = db.prepare('PRAGMA foreign_key_list(SystemAdministrationConfigurations)').all() as Array<{ from: string; table: string }>
      expect(configurationKeys.filter(key => key.table === 'Departments').map(key => key.from))
        .toEqual(expect.arrayContaining(['InitialOrganizationId', 'InitialDepartmentId']))
      expect(db.prepare('PRAGMA table_info(RoleGroupMappings)').all()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'Purpose' })]))
      expect(db.prepare('PRAGMA table_info(RoleAssignments)').all()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'ManagementSource' })]))
    } finally { db.close() }
  })

  it('rejects duplicate active organization-wide delegated roles while retaining distinct scopes and revoked history', () => {
    const db = new Database(':memory:')
    try {
      db.pragma('foreign_keys = ON')
      db.exec(schema)
      db.exec(`INSERT INTO Users (Id, Username, Role, PasswordHash) VALUES ('user', 'synthetic', 'recruiter', 'not-a-live-hash');
        INSERT INTO Organizations (Id,Name,UpdatedBy) VALUES ('org-a','A','test'),('org-b','B','test');`)
      const insert = db.prepare(`INSERT INTO RoleAssignments
        (Id,UserId,TenantId,UserObjectId,Role,OrganizationId,DepartmentId,Source,Status,RevokedAt,UpdatedBy)
        VALUES (?, 'user', 'tenant', 'object', ?, ?, ?, 'delegated', ?, ?, 'test')`)
      insert.run('one', 'business_panel', 'org-a', null, 'active', null)
      insert.run('other-org', 'business_panel', 'org-b', null, 'active', null)
      insert.run('other-role', 'organization_admin', 'org-a', null, 'active', null)
      insert.run('history-a', 'business_panel', 'org-a', null, 'revoked', '2026-01-01')
      insert.run('history-b', 'business_panel', 'org-a', null, 'revoked', '2026-01-01')
      expect(() => insert.run('duplicate', 'business_panel', 'org-a', null, 'active', null)).toThrow()
      expect(db.prepare('SELECT COUNT(*) AS count FROM RoleAssignments').get()).toEqual({ count: 5 })
    } finally { db.close() }
  })

  it('does not persist computed authority as a personal role source', () => {
    const db = new Database(':memory:')
    try {
      db.exec(schema)
      db.exec("INSERT INTO Users (Id, Username, Role, PasswordHash) VALUES ('user', 'synthetic', 'recruiter', 'not-a-live-hash')")
      expect(() => db.exec(`INSERT INTO RoleAssignments
        (Id,UserId,TenantId,UserObjectId,Role,Source,UpdatedBy)
        VALUES ('computed','user','tenant','object','admin','system_group','test')`)).toThrow()
    } finally { db.close() }
  })

  it('provides a guarded populated upgrade rather than relying on create-only tables', () => {
    expect(migration).toContain('ensureSqliteAdministrationSchema')
    expect(migration).toContain('RoleAssignments_AdministrationUpgrade')
    expect(migration).toContain('UX_RoleAssignments_ActiveDelegatedOrganization')
    expect(migration).toContain('PRAGMA foreign_key_check')
  })

  it('rejects duplicate active group grants and exact department-scoped delegated grants, preserving revoked history', () => {
    const db = new Database(':memory:')
    try {
      db.pragma('foreign_keys = ON')
      db.exec(schema)
      db.exec(`INSERT INTO Users (Id,Username,Role,PasswordHash) VALUES ('user','synthetic','recruiter','synthetic');
        INSERT INTO Organizations (Id,Name,UpdatedBy) VALUES ('org','Synthetic','test');
        INSERT INTO Departments (Id,OrganizationId,Name,UpdatedBy) VALUES ('dept','org','Synthetic','test');
        INSERT INTO RoleGroupMappings (Id,TenantId,GroupObjectId,Role,OrganizationId,DepartmentId,UpdatedBy)
        VALUES ('mapping','tenant','group','recruiter','org','dept','test');`)
      const insert = db.prepare(`INSERT INTO RoleAssignments
        (Id,UserId,TenantId,UserObjectId,Role,OrganizationId,DepartmentId,RoleGroupMappingId,Source,Status,RevokedAt,UpdatedBy)
        VALUES (?,'user','tenant','object','recruiter','org','dept',?,?,?,?,'test')`)
      insert.run('group-one', 'mapping', 'group', 'active', null)
      expect(() => insert.run('group-two', 'mapping', 'group', 'active', null)).toThrow()
      insert.run('delegated-one', null, 'delegated', 'active', null)
      expect(() => insert.run('delegated-two', null, 'delegated', 'active', null)).toThrow()
      insert.run('group-history', 'mapping', 'group', 'revoked', '2026-01-01')
      insert.run('delegated-history', null, 'delegated', 'revoked', '2026-01-01')
      expect(db.prepare('SELECT COUNT(*) AS count FROM RoleAssignments').get()).toEqual({ count: 4 })
    } finally { db.close() }
  })

  it('creates the explicit-default composite relationship and authorization version', () => {
    const db = new Database(':memory:')
    db.pragma('foreign_keys = ON')
    db.exec(schema)

    const userColumns = db.prepare('PRAGMA table_info(Users)').all() as Array<{ name: string }>
    const membershipColumns = db.prepare('PRAGMA table_info(OrganizationMemberships)').all() as Array<{ name: string }>
    const departmentKeys = db.prepare('PRAGMA index_list(DepartmentMemberships)').all() as Array<{ unique: number }>
    const defaultForeignKeys = db.prepare('PRAGMA foreign_key_list(OrganizationMemberships)').all() as Array<{ table: string; from: string }>

    expect(userColumns.map(column => column.name)).toContain('AuthorizationVersion')
    expect(membershipColumns.map(column => column.name)).toContain('DefaultDepartmentMembershipId')
    expect(departmentKeys.some(index => index.unique === 1)).toBe(true)
    expect(defaultForeignKeys.filter(key => key.table === 'DepartmentMemberships').map(key => key.from)).toEqual(
      expect.arrayContaining(['DefaultDepartmentMembershipId', 'UserId', 'OrganizationId']),
    )

    db.close()
  })

  it('defines a guarded table rebuild and deterministic default backfill', () => {
    expect(migration).toContain('ensureSqliteAuthorizationAggregateSchema')
    expect(migration).toMatch(/DepartmentMemberships_ExplicitDefaultUpgrade/)
    expect(migration).toMatch(/COUNT\(\*\).*<>\s*1/is)
    expect(migration).toMatch(/explicit default department/i)
  })

  it('retains revoked delegated assignment history behind an active-only unique index', () => {
    expect(schema).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS UX_RoleAssignments_ActiveDelegated[\s\S]*WHERE Status = 'active' AND Source = 'delegated'/i,
    )
    expect(schema).not.toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS UX_RoleAssignments_Idempotency/)
  })
})