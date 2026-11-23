import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../', import.meta.url))
const feature = 'specs/001-entra-login-authorization'
const templates = ['.env.example', '.env_local.example', '.env_qa.example', '.env_prod.example']
const guides = ['AUTHENTICATION.md', 'CONFIGURATION.md', 'INTEGRATION.md',
  'PARITY.md', 'README.md', 'docs/ENTRA_AUTHORIZATION.md', 'SECURITY.md']
const read = file => readFileSync(path.join(root, file), 'utf8')
const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
const required = [
  'APP_AUTH_MODE', 'AZURE_TENANT_ID', 'AZURE_SUBSCRIPTION_ID',
  'ENTRA_SYSTEM_ADMIN_GROUP_OBJECT_ID', 'ENTRA_BOOTSTRAP_ADMIN_OBJECT_ID',
  'ENTRA_API_APP_CLIENT_ID', 'ENTRA_API_SERVICE_PRINCIPAL_OBJECT_ID',
  'ENTRA_ADMIN_APP_ROLE_ID', 'ENTRA_STACK_A_CLIENT_ID', 'ENTRA_STACK_B_CLIENT_ID',
  'ENTRA_BOOTSTRAP_ORGANIZATION_NAME', 'ENTRA_BOOTSTRAP_DEPARTMENT_NAME',
  'ENTRA_RUNTIME_READER_CLIENT_ID', 'ENTRA_RUNTIME_READER_STACK_A_PRINCIPAL_ID',
  'ENTRA_RUNTIME_READER_STACK_B_PRINCIPAL_ID', 'ENTRA_RUNTIME_READER_STACK_A_CLIENT_ID',
  'ENTRA_RUNTIME_READER_STACK_B_CLIENT_ID', 'ENTRA_GRANT_RUNTIME_READER_CONSENT',
  'ENTRA_GROUP_ASSIGNMENT_LICENSED', 'ENTRA_ADMIN_ENVIRONMENT_KEY',
  'ENTRA_ADMIN_SQL_TARGET_KEY',
  'ENTRA_ADMIN_TRANSITION_STAGE', 'ENTRA_VERIFICATION_MEMBER_OBJECT_ID',
  'SQL_RG', 'SQL_SERVER_NAME', 'SQL_DATABASE_NAME', 'SQL_AAD_ADMIN_OBJECT_ID', 'SQL_AAD_ADMIN_LOGIN',
]

for (const file of templates) {
  test(`${file}: blank unique inventory, retained keys, no server VITE exposure`, () => {
    const text = read(file)
    const entries = [...text.matchAll(/^([A-Z][A-Z0-9_]*)=(.*)$/gm)]
    assert.ok(entries.length > 0, `${file}: no assignments`)
    assert.ok(entries.every(entry => entry[2].trim() === ''), `${file}: nonblank assignment(s); values withheld`)
    assert.ok(text.split(/\r?\n/).every(line => /^(?:\s*|#.*|[A-Z][A-Z0-9_]*=\s*)$/.test(line)),
      `${file}: unexpected nonblank template content; values withheld`)
    assert.ok(!/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|https?:\/\//i.test(text),
      `${file}: concrete identifier/endpoint pattern; values withheld`)
    const keys = entries.map(entry => entry[1])
    assert.equal(new Set(keys).size, keys.length, `${file}: duplicate keys`)
    for (const key of required) assert.ok(keys.includes(key), `${file}: missing ${key}`)
    // Compare keys only from the tracked template; never read actual environment files.
    const oldKeys = git(['show', `HEAD:${file}`]).split(/\r?\n/)
      .filter(line => /^[A-Z][A-Z0-9_]*=/.test(line)).map(line => line.split('=', 1)[0])
    assert.ok(oldKeys.every(key => keys.includes(key)), `${file}: removed prior variable`)
    assert.ok(!keys.some(key => /^VITE_.*(?:SECRET|SQL|ADMIN|READER|TRANSITION)/.test(key)),
      `${file}: server setting exposed to browser`)
    assert.match(text, /untracked/i)
    assert.match(text, /Application\.Read\.All/)
    assert.match(text, /non-authoritative|committed/i)
  })
}

test('real profiles stay ignored and task-required security guide is includable', () => {
  // git check-ignore checks path rules only: no profile contents are read.
  for (const file of ['.env', '.env_local', '.env_qa', '.env_prod', '.env_qa_mcaps', '.env.secret-probe']) {
    assert.ok(git(['check-ignore', '--no-index', file]), `${file}: not ignored`)
  }
  const ignored = spawnSync('git', ['check-ignore', '--no-index', '--stdin'], {
    cwd: root, encoding: 'utf8', input: '.env.example\n.env_local.example\n.env_qa.example\n.env_prod.example\n',
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  assert.equal(ignored.status, 1, 'template ignore rules must allow examples')
  assert.equal(ignored.stdout.trim(), '')
  const security = spawnSync('git', ['check-ignore', '--no-index', 'SECURITY.md'], { cwd: root, encoding: 'utf8' })
  assert.equal(security.status, 1, 'task-required SECURITY.md must not remain ignored')
})

test('amendment matrix covers each approved requirement exactly once with evidence and live outcomes', () => {
  const spec = read(`${feature}/spec.md`)
  const approved = [...spec.matchAll(/\*\*((?:FR|SCF|SC)-\d{3})\*\*:/g)].map(match => match[1])
  assert.equal(approved.length, 103)
  const checkpoint = read(`${feature}/checklists/implementation-validation.md`)
  const matrix = checkpoint.split('#### T126 amendment requirement result matrix')[1]?.split('#### T127')[0] ?? ''
  const rows = [...matrix.matchAll(/^\| ((?:FR|SCF|SC)-\d{3}) \| (.+) \| (.+) \| (.+) \|$/gm)]
  assert.equal(rows.length, 103, 'matrix requires 66 FR + 4 SCF + 33 SC')
  assert.deepEqual(rows.map(row => row[1]).sort(), [...approved].sort())
  for (const row of rows) {
    assert.match(row[2], /\b(?:A|B|C|D|E|F|G|H|J)\d?\b/, `${row[1]}: missing defined evidence key`)
    assert.match(row[3], /local|static|mock|historical|isolated/i, `${row[1]}: missing evidence class`)
    assert.match(row[4], /NOT RUN|not applicable/i, `${row[1]}: missing honest live outcome`)
  }
})

test('guide references and newly documented contract vocabulary resolve locally', () => {
  for (const file of guides) {
    assert.ok(existsSync(path.join(root, file)), `${file}: missing`)
    const text = read(file)
    for (const match of text.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = match[1].split('#', 1)[0]
      if (!target || /^(?:https?:|mailto:)/.test(target)) continue
      const resolved = path.resolve(root, path.dirname(file), target)
      assert.ok(existsSync(resolved), `${file}: broken local reference ${target}`)
      const anchor = match[1].split('#')[1]
      if (anchor && resolved.endsWith('.md')) {
        const headings = [...readFileSync(resolved, 'utf8').matchAll(/^#{1,6}\s+(.+)$/gm)]
          .map(heading => heading[1].trim().toLowerCase().replace(/<[^>]*>/g, '')
            .replace(/[^\p{L}\p{N}_\s-]/gu, '').replace(/\s/g, '-'))
        assert.ok(headings.includes(decodeURIComponent(anchor)), `${file}: broken heading reference ${match[1]}`)
      }
    }
  }
  const contract = read(`${feature}/contracts/auth-api.openapi.yaml`)
  const integration = read('INTEGRATION.md')
  for (const term of ['globalRole', 'administrationMode', 'authorityVersion', 'adminEntitlement',
    'legacy_individual', 'system_group', 'candidateVersion', 'productionAuthorityGranted',
    'group_evidence_unavailable', 'admin_group_invalid', 'administration_transition_conflict']) {
    assert.ok(contract.includes(term) && integration.includes(term), `contract vocabulary: ${term}`)
  }
  const obsolete = [
    'Microsoft Graph is never used for product authorization',
    'Persisted assignments only, never Graph',
    'These operations require no runtime Microsoft Graph permission',
  ]
  for (const file of guides) {
    for (const phrase of obsolete) assert.ok(!read(file).includes(phrase), `${file}: obsolete authority claim`)
  }
})

test('sanitized static scan reads tracked changes and only inventoried new task sources', () => {
  // Explicit inventory reviewed for this batch. Never glob/read real env, JSON auth state,
  // build artifacts, operator journals or arbitrary untracked files.
  const knownNew = `
dotnet/src/Application/Authorization/SystemAdministrationAuthority.cs
dotnet/src/Application/Authorization/VerifyAdministrationCandidateCommand.cs
dotnet/src/Application/Common/Interfaces/IDirectoryAdministrationEvidenceProvider.cs
dotnet/src/Domain/Entities/AdministrationTransition.cs
dotnet/src/Domain/Entities/ManagedGrantProvenance.cs
dotnet/src/Domain/Entities/SystemAdministrationConfiguration.cs
dotnet/src/Domain/Entities/VerificationReceipt.cs
dotnet/src/Domain/Interfaces/IAdministrationRepository.cs
dotnet/src/Infrastructure/Persistence/AppDbContext.Administration.cs
dotnet/src/Infrastructure/Persistence/AppDbContextDesignFactory.cs
dotnet/src/Infrastructure/Persistence/Migrations/20261030180000_AddSystemAdministration.Designer.cs
dotnet/src/Infrastructure/Persistence/Migrations/20261030180000_AddSystemAdministration.cs
dotnet/src/Infrastructure/Persistence/Migrations/20261106220000_AddAdministrationSupersession.cs
dotnet/src/Infrastructure/Persistence/Repositories/AdministrationRepository.cs
dotnet/src/Infrastructure/Services/GraphAdministrationEvidenceProvider.cs
dotnet/src/Web.Server/Endpoints/AdministrationAuditDetails.cs
dotnet/src/Web.Server/Endpoints/JobResourceAuthorizationFilter.cs
dotnet/tests/Application.Tests/AuthorizationAmendmentFixtureTests.cs
dotnet/tests/Application.Tests/GroupAdministrationTests.cs
dotnet/tests/Infrastructure.Tests/AdministrationRepositoryTests.cs
dotnet/tests/Infrastructure.Tests/GraphAdministrationEvidenceTests.cs
dotnet/tests/Web.Tests/AdminTransitionEndpointsTests.cs
dotnet/tests/Web.Tests/AdministrationBoundaryTests.cs
dotnet/tests/Web.Tests/GroupAdminCapabilityTests.cs
dotnet/tests/Web.Tests/GroupAdminRevocationTests.cs
infra/scripts/reconcile-entra-administration.mjs
infra/scripts/sql-administration-journal.mjs
infra/scripts/tests/sql-administration-journal.test.mjs
infra/scripts/administration-foundation.mjs
infra/scripts/deployment-diagnostics.mjs
infra/scripts/tests/deployment-diagnostics.test.mjs
infra/scripts/administration-async.mjs
infra/scripts/tests/administration-async.test.mjs
tests/unit/administration-heartbeat.test.ts
tests/unit/azure-sql-connection-retry.test.ts
infra/scripts/bootstrap-administration-foundation.sh
infra/scripts/tests/administration-foundation.test.mjs
infra/scripts/tests/entra-administration-acceptance.mjs
infra/scripts/tests/entra-administration-transition.sh
infra/scripts/tests/entra-administration-transition.test.mjs
infra/scripts/tests/fixtures/administration-deployment.mjs
infra/scripts/tests/fixtures/transition-http-store.mjs
infra/scripts/tests/fixtures/transition-store.mjs
infra/scripts/tests/fixtures/transition-worker.mjs
server/middleware/job-resource-authorization.ts
server/services/administration-transition.ts
server/services/directory-administration.ts
server/storage/repos/administration-repo.ts
tests/e2e/stack-b-navigation-fixture.ts
tests/integration/administration-repository.test.ts
tests/integration/administration-sqlserver-repository.test.ts
tests/integration/converge-group-context.mjs
tests/integration/entra-admin-boundaries.test.ts
tests/integration/entra-admin-capabilities.test.ts
tests/integration/entra-admin-revocation.test.ts
tests/integration/entra-admin-transition.test.ts
tests/integration/entra-administration-test-host.ts
tests/integration/entra-group-administration.test.ts
tests/unit/administration-fixtures.test.ts
tests/unit/administration-runtime-permissions.test.mjs
tests/unit/authorization-context-expiry.test.ts
tests/unit/directory-administration.test.ts
tests/unit/entra-documentation.test.mjs
tests/unit/entra-sql-bootstrap.test.mjs
`.trim().split('\n')
  const roots = ['server', 'src', 'dotnet', 'infra', 'tests']
  const suffix = /\.(?:ts|tsx|js|mjs|cs|razor|css|sh|sql|tf|ya?ml|md|csproj|json)$/
  const tracked = git(['diff', '--name-only', 'HEAD', '--', ...roots]).split(/\r?\n/)
    .filter(file => suffix.test(file) && existsSync(path.join(root, file)))
  const files = [...new Set([...tracked, ...knownNew, ...guides, ...templates,
    '.gitignore', `${feature}/spec.md`, `${feature}/tasks.md`, `${feature}/checklists/implementation-validation.md`,
    `${feature}/contracts/auth-api.openapi.yaml`, `${feature}/contracts/organization-admin.openapi.yaml`,
    `${feature}/contracts/entra-token-claims.md`, `${feature}/contracts/operator-cli.md`,
    'tests/fixtures/authorization-parity-cases.json'])]
  assert.ok(files.every(file => !path.isAbsolute(file) && !file.split('/').includes('..')))
  assert.ok(files.every(file => !path.basename(file).startsWith('.env') || templates.includes(file)))
  const rules = [
    ['private-key-material', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g],
    ['literal-reusable-jwt', /['"`]eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}['"`]/g],
    ['literal-client-or-storage-credential', /(?:AccountKey|SharedAccessSignature|client_secret|clientSecret)\s*[:=]\s*(['"])[A-Za-z0-9+/_~.-]{24,}\1/g],
    ['literal-provider-access-token', /gh[pousr]_[A-Za-z0-9]{36,}/g],
  ]
  const findings = []
  for (const file of files) {
    const text = read(file)
    for (const [type, pattern] of rules) {
      const count = [...text.matchAll(pattern)].length
      if (count) findings.push({ type, path: file, count }) // Never return matching values/lines.
    }
  }
  console.log(JSON.stringify({ review: 'tracked-and-explicit-new-sources-only', files: files.length,
    trackedChangedSources: tracked.length, inventoriedNewSources: knownNew.length, findings }))
  assert.equal(findings.length, 0, 'credential-pattern findings; see sanitized types/paths/counts only')
  const trackedProfiles = git(['ls-files', '--', '.env*']).split(/\r?\n/).filter(Boolean)
  assert.ok(trackedProfiles.every(file => templates.includes(file)), 'unexpected tracked environment file; values withheld')
})
