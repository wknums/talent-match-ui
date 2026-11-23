import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { extname } from 'node:path'
import { beforeAll, describe, expect, it } from 'vitest'

let findViolations: (plan: any) => string[]
let preflightRuntimeReaderPermissions: (options: {
  graph: any; runtimePrincipalIds: string[]
}) => Promise<{ ready: boolean }>

beforeAll(async () => {
  // Load the actual native Node plan guard rather than a Vite rewrite of its CLI.
  const guard = createRequire(import.meta.url)('../../infra/terraform/tests/assert-no-graph-app-roles.mjs')
  const coordinatorUrl = new URL('../../infra/scripts/reconcile-entra-administration.mjs', import.meta.url).href
  const coordinator = await import(/* @vite-ignore */ coordinatorUrl)
  findViolations = guard.findViolations
  preflightRuntimeReaderPermissions = coordinator.preflightRuntimeReaderPermissions
})

const read = (path: string) => readFileSync(path, 'utf8')
const directoryReads = ['GroupMember.Read.All', 'User.Read.All', 'Application.Read.All']
const contentReads = ['Sites.Selected', 'Files.Read.All', 'Files.ReadWrite.All', 'Sites.Read.All', 'Sites.ReadWrite.All']
// Intrinsic Graph permission IDs from the existing guard, never tenant/profile IDs.
const contentRoles = new Map([...read('infra/terraform/tests/assert-no-graph-app-roles.mjs')
  .matchAll(/\["([^"]+)", "((?:Files|Sites)\.[^"]+)"\]/g)].map(match => [match[2], match[1]]))

function repositoryFiles(): string[] {
  return [...new Set(execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], {
    encoding: 'utf8',
  }).split(/\r?\n/).filter(Boolean).map(path => path.replaceAll('\\', '/')))].sort()
}

// Read deployment declarations, not comments or historical/schema/DTO words.
// This scanner is intentionally small; incomplete blocks fail instead of disappearing.
function blocks(text: string, header: RegExp): Array<{ match: RegExpExecArray; body: string }> {
  const result: Array<{ match: RegExpExecArray; body: string }> = []
  for (let match; (match = header.exec(text));) {
    let depth = 1, quoted = false, end = match.index + match[0].length
    const start = end
    for (; end < text.length && depth; end++) {
      const char = text[end]
      if (quoted) {
        if (char === '\\') end++
        else if (char === '"') quoted = false
      } else if (char === '"') quoted = true
      else if (char === '#' || text.slice(end, end + 2) === '//') {
        const newline = text.indexOf('\n', end)
        end = newline < 0 ? text.length : newline
      } else if (text.slice(end, end + 2) === '/*') {
        const close = text.indexOf('*/', end + 2)
        if (close < 0) throw new Error('Unterminated Terraform comment')
        end = close + 1
      } else if (char === '{') depth++
      else if (char === '}') depth--
    }
    if (depth || quoted) throw new Error('Incomplete Terraform policy declaration')
    result.push({ match, body: text.slice(start, end - 1) })
    header.lastIndex = end
  }
  return result
}

const resources = (text: string) => blocks(text, /^[ \t]*resource[ \t]+"([^"]+)"[ \t]+"([^"]+)"[ \t]*\{/gm)
const stringAttribute = (body: string, name: string) =>
  new RegExp(`\\b${name}[ \\t]*=[ \\t]*"([^"]+)"`).exec(body)?.[1]
const graphId = stringAttribute(read('infra/terraform/modules/foundation/entra/main.tf'), 'client_id')!

function deploymentViolations(text: string): string[] {
  const changes: any[] = []
  const violations: string[] = []
  for (const { match, body } of resources(text)) {
    const [, type, name] = match
    if (/sharepoint_reader/i.test(name))
      violations.push(`${type}.${name}: separate legacy reader registration`)
    if (/_(?:password|certificate)$/.test(type)
      && /source_connector|sharepoint_reader/.test(body + name))
      violations.push(`${type}.${name}: reusable source password/certificate`)
    const after: any = {}
    if (type === 'azuread_application') {
      after.required_resource_access = blocks(body, /\brequired_resource_access[ \t]*\{/g).map(({ body: access }) => ({
        resource_app_id: stringAttribute(access, 'resource_app_id'),
        resource_access: blocks(access, /\bresource_access[ \t]*\{/g).map(({ body: permission }) => ({
          id: stringAttribute(permission, 'id'),
          type: stringAttribute(permission, 'type'),
        })),
      }))
    }
    if (type === 'azuread_app_role_assignment') {
      const lookup = /\bapp_role_ids\["([^"]+)"\]/.exec(body)?.[1]
      after.app_role_id = (lookup && contentRoles.get(lookup)) ?? stringAttribute(body, 'app_role_id')
    }
    changes.push({ type, address: `${type}.${name}`, change: { actions: ['create'], after } })
  }
  return [...violations, ...findViolations({ resource_changes: changes })]
}

function mutableConfiguration(path: string) {
  if (/(^|\/)tests\/|\.test\./.test(path)) return false
  return path.startsWith('infra/') || path.startsWith('docs/') || path.startsWith('.env')
    || ['AUTHENTICATION.md', 'INTEGRATION.md', 'PARITY.md', 'README.md'].includes(path)
}

function configurationViolations(text: string, blankTemplate = false): string[] {
  const findings: string[] = [], keys = new Set<string>()
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const assignment = /^[ \t]*([A-Z][A-Z0-9_]*)[ \t]*=[ \t]*([^\r\n]*)$/.exec(line)
    if (blankTemplate) {
      if (!assignment) { findings.push(`${index + 1}: invalid template syntax`); continue }
      const [, key, raw] = assignment
      const value = raw.trim().replace(/^(["'])(.*)\1$/, '$2')
      if (keys.has(key)) findings.push(`${index + 1}: duplicate template key`)
      keys.add(key)
      if (value) findings.push(`${index + 1}: nonblank committed template value`)
      continue
    }
    if (!/MICROSOFT365_SOURCE|SHAREPOINT|BULK_AUTH|BULK_ADMISSION|source connector/i.test(line)) continue
    if (/\/subscriptions\/[0-9a-f-]+\/resourceGroups\/[^/\s"']+|\b[a-z0-9-]+\.(?:vault\.azure\.net|blob\.core\.windows\.net|database\.windows\.net|azurewebsites\.net)\b/i.test(line))
      findings.push(`${index + 1}: concrete source Azure target`)
    if (!assignment || !/^(?:MICROSOFT365_SOURCE|SHAREPOINT|BULK_AUTH|BULK_ADMISSION)_/.test(assignment[1])) continue
    const [, key, raw] = assignment
    const value = raw.trim().replace(/^(["'])(.*)\1$/, '$2')
    if (!value || !/_(?:CLIENT_ID|OBJECT_ID|PRINCIPAL_ID|TENANT_ID|SUBSCRIPTION_ID|REDIRECT_URIS|KEY_URI|KEY_NAME|CLIENT_SECRET|CERTIFICATE_PATH)$/.test(key)) continue
    const reference = /^(?:var|local|module|data|azuread_[a-z_]+)\.[\w.[\]"'-]+$|^\$\{[A-Z][A-Z0-9_]*\}$|^\$[A-Z][A-Z0-9_]*$|^<[^>]+>$/.test(value)
    const placeholderCallbacks = /^(?:https:\/\/<[^>]+>\/[^,\s]*)(?:,https:\/\/<[^>]+>\/[^,\s]*)*$/.test(value)
    if (!reference && !placeholderCallbacks) findings.push(`${index + 1}: concrete source identifier/credential assignment`)
  }
  return findings
}

describe('delegated Microsoft 365 source repository policy', () => {
  it('keeps content application roles and reusable source credentials out of actual Terraform declarations', () => {
    expect([...contentRoles.keys()]).toEqual(contentReads)
    const paths = repositoryFiles().filter(path =>
      path.startsWith('infra/terraform/') && !/(^|\/)tests\//.test(path) && extname(path) === '.tf')
    expect(paths.length).toBeGreaterThan(0)
    expect(paths.flatMap(path => deploymentViolations(read(path)).map(reason => `${path}: ${reason}`))).toEqual([])
    const source = resources(read('infra/terraform/modules/foundation/entra/main.tf'))
      .find(({ match }) => match[1] === 'azuread_application' && match[2] === 'source_connector')!
    expect(source).toBeDefined()
    expect(stringAttribute(source.body, 'sign_in_audience')).toBe('AzureADMultipleOrgs')
    expect(blocks(source.body, /\bresource_access[ \t]*\{/g).map(({ body }) => stringAttribute(body, 'type')))
      .toEqual(['Scope', 'Scope'])
    expect(source.body).toContain('var.source_connector_redirect_uris')
  })

  it('permits only the approved purpose-bound directory reads, not source content or incomplete consent', async () => {
    const module = read('infra/terraform/modules/foundation/entra/main.tf')
    const declared = /runtime_read_permissions[ \t]*=[ \t]*toset\(\[([^\]]+)\]\)/.exec(module)![1]
    expect([...declared.matchAll(/"([^"]+)"/g)].map(match => match[1])).toEqual(directoryReads)
    const reader = resources(module).find(({ match }) => match[2] === 'runtime_reader')!.body
    expect(reader).toContain('var.runtime_verification_principal_ids[each.value.reader]')
    expect(reader).toContain('data.azuread_service_principal.runtime_graph[0].object_id')
    const calls: string[] = []
    const graph = (grants: string[]) => async (url: string, init?: { method?: string }) => {
      expect(init?.method ?? 'GET').toBe('GET')
      calls.push(url)
      if (url.includes('servicePrincipals?$filter=')) return { value: [{ id: 'graph', appRoles:
        [...directoryReads, ...contentReads].map(value => ({
          id: `role-${value}`, value, isEnabled: true, allowedMemberTypes: ['Application'],
        })) }] }
      if (new URL(url).pathname === '/v1.0/servicePrincipals/product-reader/appRoleAssignments')
        return { value: grants.map(value => ({
          principalId: 'product-reader', resourceId: 'graph', appRoleId: `role-${value}`,
        })) }
      throw new Error('Unexpected source/foreign principal request in directory preflight')
    }
    const check = (grants: string[]) => preflightRuntimeReaderPermissions({
      graph: graph(grants), runtimePrincipalIds: ['product-reader'],
    })
    expect((await check(directoryReads)).ready).toBe(true)
    await expect(check(directoryReads.slice(0, 2))).rejects.toMatchObject({ code: 'runtime_consent_missing' })
    await expect(check(contentReads)).rejects.toMatchObject({ code: 'runtime_consent_missing' })
    expect(calls.every(url => !/\/drives\/|\/sites\/|source-connector/.test(url))).toBe(true)
  })

  it.each(contentReads)('rejects an injected application content grant for %s', permission => {
    const id = contentRoles.get(permission)!
    expect(deploymentViolations(`resource "azuread_app_role_assignment" "injected" {
      app_role_id = "${id}"
    }`)).toHaveLength(1)
    expect(deploymentViolations(`resource "azuread_app_role_assignment" "injected" {
      app_role_id = data.azuread_service_principal.graph.app_role_ids["${permission}"]
    }`)).toHaveLength(1)
    expect(findViolations({ resource_changes: [{ type: 'azuread_application', address: 'injected',
      change: { actions: ['create'], after: { required_resource_access: [{ resource_app_id: graphId,
        resource_access: [{ id, type: 'Role' }] }] } } }] })).toHaveLength(1)
  })

  it('rejects injected legacy readers and reusable source credentials without matching negative documentation', () => {
    expect(deploymentViolations(`resource "azuread_application" "sharepoint_reader" {}`)).toHaveLength(1)
    expect(deploymentViolations(`resource "azuread_application_password" "injected" {
      application_id = azuread_application.source_connector[0].id
    }`)).toHaveLength(1)
    expect(deploymentViolations(`# Do not grant app-only content or Sites.Selected.
resource "terraform_data" "note" { input = "app-only receipt, not source authority" }`)).toEqual([])
    expect(() => deploymentViolations('resource "azuread_application" "incomplete" {')).toThrow('Incomplete')
  })

  it('keeps concrete environment identifiers out of mutable configuration and operational docs', () => {
    const violations: string[] = []
    for (const path of repositoryFiles().filter(mutableConfiguration)) {
      if (path.startsWith('.env') && !path.endsWith('.example')) {
        violations.push(`${path}: non-template environment file in the source inventory`)
        continue // Never open a real profile, even if accidentally tracked.
      }
      if (!path.startsWith('.env') && !['.md', '.sh', '.ps1', '.mjs', '.tf', '.json'].includes(extname(path))) continue
      violations.push(...configurationViolations(read(path), path.startsWith('.env'))
        .map(reason => `${path}: ${reason}`))
    }
    expect(violations).toEqual([])
  })

  it('parses blank templates by physical line, never consuming the next assignment', () => {
    expect(configurationViolations('MICROSOFT365_SOURCE_CLIENT_ID=\r\nNEXT_KEY=\r\n', true)).toEqual([])
    expect(configurationViolations('MICROSOFT365_SOURCE_CLIENT_ID=\nNEXT_KEY=synthetic-secret\n', true))
      .toEqual(['2: nonblank committed template value'])
    expect(configurationViolations('MICROSOFT365_SOURCE_CLIENT_ID=synthetic-client\n', true))
      .toEqual(['1: nonblank committed template value'])
  })

  it.each([
    'MICROSOFT365_SOURCE_MODE=graph',
    'MICROSOFT365_SOURCE_CLIENT_ID=var.source_connector_client_id',
    'BULK_AUTH_KEY_URI=var.bulk_auth_key_uri',
    'MICROSOFT365_SOURCE_CLIENT_ID=<precreated-connector-client-id>',
    'MICROSOFT365_SOURCE_REDIRECT_URIS=https://<talentmatch-host>/api/source-connections/callback',
    'MICROSOFT365_SOURCE_AUTHORITY=https://login.microsoftonline.com/organizations',
  ])('recognizes public policy/reference syntax rather than calling it a concrete environment: %s', text => {
    expect(configurationViolations(text)).toEqual([])
  })

  it.each([
    'MICROSOFT365_SOURCE_CLIENT_ID=11111111-1111-4111-8111-111111111111',
    'MICROSOFT365_SOURCE_CLIENT_SECRET=synthetic-not-a-real-secret',
    'BULK_AUTH_KEY_URI=https://synthetic-only.vault.azure.net/keys/bulk-auth',
    'MICROSOFT365_SOURCE_REDIRECT_URIS=https://synthetic.example/callback',
  ])('still detects injected concrete identifiers/credential values (case %#)', text => {
    expect(configurationViolations(text).length).toBeGreaterThan(0)
  })
})
