import type {
  DirectoryAdministrationEvidence, IndividualDirectoryAdministrationEvidence,
} from '../../src/types/index.js'
import { AsyncLocalStorage } from 'node:async_hooks'

const ROOT = 'https://graph.microsoft.com/v1.0'
const USER_SELECT = 'id,accountEnabled,userType,userPrincipalName,displayName,mail'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LIFETIME = 270_000 // Five-minute upper bound, with 30 seconds conservative skew.
type GraphObject = Record<string, any>
type GroupRequest = { tenantId: string; groupObjectId: string; actorObjectId: string; authorityVersion: number;
  authorizationVersion?: number; forceRefresh?: boolean }
type IndividualRequest = { tenantId: string; objectId: string; authorityVersion: number;
  authorizationVersion?: number; forceRefresh?: boolean }
type Options = {
  tenantId: string
  apiServicePrincipalObjectId?: string
  adminAppRoleId?: string
  credential: { getToken(scope: string, options?: { abortSignal?: AbortSignal }): Promise<{ token: string } | null> }
  fetch?: typeof fetch
  now?: () => Date
}

function fail(code = 'group_evidence_unavailable'): never {
  const messages: Record<string, string> = {
    admin_group_invalid: 'Administration group validation failed. Contact the deployment operator.',
    admin_configuration_invalid: 'Administration configuration is not ready. Contact the deployment operator.',
    identity_disabled: 'The user identity is disabled.',
    assignment_missing: 'No current direct Admin assignment was verified.',
  }
  throw Object.assign(new Error(messages[code] ?? 'Current directory access could not be verified. Retry or contact the deployment operator.'),
    { code, statusCode: 403 })
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !UUID.test(value)) fail()
  return value.toLowerCase()
}
function same(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index])
}

/** Product verification only: no browser/source token, write, beta, or claim URL path. */
export class DirectoryAdministrationProvider {
  private readonly now: () => Date
  private readonly http: typeof fetch
  private readonly cache = new Map<string, DirectoryAdministrationEvidence | IndividualDirectoryAdministrationEvidence>()
  private readonly deadline = new AsyncLocalStorage<number>()
  constructor(private readonly options: Options) {
    this.now = options.now ?? (() => new Date())
    this.http = options.fetch ?? fetch
    if (!UUID.test(options.tenantId)) fail('admin_configuration_invalid')
  }

  private validate(tenant: string, actor: string, version: number) {
    if (tenant.toLowerCase() !== this.options.tenantId.toLowerCase() || !UUID.test(actor)
      || !Number.isSafeInteger(version) || version < 0) fail('admin_configuration_invalid')
  }

  private async read(url: string, token: string): Promise<GraphObject> {
    try {
      if (this.now().getTime() >= (this.deadline.getStore() ?? Infinity)) fail()
      const response = await this.http(url, { headers: { Authorization: `Bearer ${token}` },
        redirect: 'error', signal: AbortSignal.timeout(15_000) })
      if (!response.ok) fail()
      const body = await response.json()
      if (this.now().getTime() >= (this.deadline.getStore() ?? Infinity)) fail()
      if (!body || typeof body !== 'object' || Array.isArray(body)) fail()
      return body
    } catch { fail() }
  }

  private async pages(path: string, token: string): Promise<GraphObject[]> {
    const expectedPath = new URL(`${ROOT}/${path}`).pathname
    let url: string | undefined = `${ROOT}/${path}`
    const visited = new Set<string>()
    const rows: GraphObject[] = []
    while (url) {
      const parsed = new URL(url)
      if (parsed.origin !== 'https://graph.microsoft.com' || parsed.pathname !== expectedPath
        || parsed.username || parsed.password || parsed.hash || visited.has(url) || visited.size >= 1000) fail()
      visited.add(url)
      const body = await this.read(url, token)
      if (!Array.isArray(body.value) || body.value.some((row: any) => !row || typeof row !== 'object')) fail()
      rows.push(...body.value)
      if (body['@odata.nextLink'] !== undefined && typeof body['@odata.nextLink'] !== 'string') fail()
      url = body['@odata.nextLink']
    }
    return rows
  }

  private async user(actor: string, token: string) {
    const data = await this.read(`${ROOT}/users/${id(actor)}?$select=${USER_SELECT}`, token)
    if (id(data.id) !== id(actor) || typeof data.accountEnabled !== 'boolean'
      || typeof data.userType !== 'string' || !['Member', 'Guest'].includes(data.userType)) fail()
    return data
  }

  private members(rows: GraphObject[]) {
    const ids = rows.map(row => {
      if (row['@odata.type'] !== '#microsoft.graph.user') fail('admin_group_invalid')
      return id(row.id)
    })
    if (new Set(ids).size !== ids.length) fail()
    return ids
  }

  private async collect<T extends DirectoryAdministrationEvidence | IndividualDirectoryAdministrationEvidence>(
    key: string, force: boolean | undefined, work: (token: string, start: Date) => Promise<T>,
  ): Promise<T> {
    const cached = this.cache.get(key)
    if (!force && cached && Date.parse(cached.expiresAt) > this.now().getTime()) return structuredClone(cached) as T
    this.cache.delete(key)
    const start = this.now()
    try {
      const token = await this.options.credential.getToken('https://graph.microsoft.com/.default',
        { abortSignal: AbortSignal.timeout(LIFETIME) })
      if (!token?.token) fail()
      const evidence = await this.deadline.run(start.getTime() + LIFETIME, () => work(token.token, start))
      if (this.now().getTime() >= start.getTime() + LIFETIME) fail()
      if (this.cache.size >= 256) this.cache.delete(this.cache.keys().next().value!)
      this.cache.set(key, structuredClone(evidence))
      return evidence
    } catch (error) {
      this.cache.delete(key)
      if (error && typeof error === 'object' && 'code' in error) throw error
      fail()
    }
  }

  async getGroupEvidence(request: GroupRequest): Promise<DirectoryAdministrationEvidence> {
    this.validate(request.tenantId, request.actorObjectId, request.authorityVersion)
    const group = id(request.groupObjectId)
    const actor = id(request.actorObjectId)
    const key = JSON.stringify(['group', request.tenantId.toLowerCase(), group, request.authorityVersion,
      actor, request.authorizationVersion ?? 0])
    return this.collect(key, request.forceRefresh, async (token, start) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const metadata = await this.read(`${ROOT}/groups/${group}?$select=id,securityEnabled,groupTypes,visibility`, token)
        if (id(metadata.id) !== group || metadata.securityEnabled !== true || !Array.isArray(metadata.groupTypes)
          || metadata.groupTypes.includes('Unified')) fail('admin_group_invalid')
        if (metadata.visibility === 'HiddenMembership') fail()
        const direct = this.members(await this.pages(`groups/${group}/members?$select=id`, token))
        const transitive = this.members(await this.pages(`groups/${group}/transitiveMembers?$select=id`, token))
        if (!same(direct, transitive)) continue // veto only; never grant from transitive results.
        const users = new Map<string, GraphObject>()
        for (const member of direct) {
          const user = await this.user(member, token)
          if (user.userType !== 'Member') fail('admin_group_invalid')
          users.set(member, user)
        }
        const eligible = direct.filter(member => users.get(member)!.accountEnabled === true)
        if (!eligible.length) fail('admin_group_invalid')
        const actorUser = users.get(actor) ?? await this.user(actor, token)
        const confirmed = this.members(await this.pages(`groups/${group}/members?$select=id`, token))
        if (!same(direct, confirmed)) continue
        let coherent = true
        for (const [member, prior] of users) {
          const current = await this.user(member, token)
          if (current.userType !== prior.userType || current.accountEnabled !== prior.accountEnabled) coherent = false
        }
        if (!coherent) continue
        return {
          tenantId: request.tenantId.toLowerCase(), groupObjectId: group, actorObjectId: actor,
          authorityVersion: request.authorityVersion, collectionStartedAt: start.toISOString(),
          collectedAt: this.now().toISOString(), expiresAt: new Date(start.getTime() + LIFETIME).toISOString(),
          complete: true, compositionValidated: true, directMemberObjectIds: direct,
          eligibleUserObjectIds: eligible, accountEnabled: actorUser.accountEnabled, userType: actorUser.userType,
        }
      }
      fail()
    })
  }

  async getIndividualEvidence(request: IndividualRequest): Promise<IndividualDirectoryAdministrationEvidence> {
    this.validate(request.tenantId, request.objectId, request.authorityVersion)
    const resource = this.options.apiServicePrincipalObjectId
    const roleId = this.options.adminAppRoleId
    if (!resource || !roleId || !UUID.test(resource) || !UUID.test(roleId)) fail('admin_configuration_invalid')
    const actor = id(request.objectId)
    // No individual positive cache: re-read assignments each time. Graph replication is not instantaneous.
    const key = JSON.stringify(['individual', request.tenantId, actor, request.authorityVersion,
      request.authorizationVersion ?? 0, resource, roleId])
    return this.collect(key, true, async (token, start) => {
      const user = await this.user(actor, token)
      if (user.accountEnabled !== true) fail('identity_disabled')
      if (user.userType !== 'Member') fail('assignment_missing')
      const validateResource = async () => {
        const sp = await this.read(`${ROOT}/servicePrincipals/${id(resource)}?$select=id,accountEnabled,appRoles`, token)
        if (id(sp.id) !== id(resource) || sp.accountEnabled !== true || !Array.isArray(sp.appRoles)
          || sp.appRoles.filter((role: GraphObject) => typeof role.id === 'string' && role.id.toLowerCase() === id(roleId)
            && role.value === 'admin' && role.isEnabled === true && Array.isArray(role.allowedMemberTypes)
            && role.allowedMemberTypes.includes('User')).length !== 1) fail('admin_configuration_invalid')
      }
      await validateResource()
      const assignments = await this.pages(`servicePrincipals/${id(resource)}/appRoleAssignedTo?$select=id,principalId,principalType,resourceId,appRoleId`, token)
      const direct = assignments.filter(row => row.principalType === 'User'
        && typeof row.principalId === 'string' && row.principalId.toLowerCase() === actor
        && typeof row.resourceId === 'string' && row.resourceId.toLowerCase() === id(resource)
        && typeof row.appRoleId === 'string' && row.appRoleId.toLowerCase() === id(roleId))
      if (direct.length !== 1) fail('assignment_missing')
      await validateResource()
      const confirmed = await this.user(actor, token)
      if (confirmed.accountEnabled !== true) fail('identity_disabled')
      if (confirmed.userType !== 'Member') fail('assignment_missing')
      return { tenantId: request.tenantId.toLowerCase(), objectId: actor, authorityVersion: request.authorityVersion,
        collectionStartedAt: start.toISOString(), collectedAt: this.now().toISOString(),
        expiresAt: new Date(start.getTime() + LIFETIME).toISOString(), accountEnabled: true, userType: 'Member',
        directAdminRoleBinding: true, resourceObjectId: id(resource), adminAppRoleId: id(roleId) }
    })
  }

  /** Ordinary actors also require current directory-enabled workforce status; no role is implied. */
  async getUserEvidence(request: IndividualRequest) {
    this.validate(request.tenantId, request.objectId, request.authorityVersion)
    const start = this.now()
    try {
      const token = await this.options.credential.getToken('https://graph.microsoft.com/.default',
        { abortSignal: AbortSignal.timeout(LIFETIME) })
      if (!token?.token) fail()
      const user = await this.user(request.objectId, token.token)
      if (this.now().getTime() >= start.getTime() + LIFETIME) fail()
      return { tenantId: request.tenantId.toLowerCase(), objectId: id(request.objectId),
        authorityVersion: request.authorityVersion, collectionStartedAt: start.toISOString(),
        collectedAt: this.now().toISOString(), expiresAt: new Date(start.getTime() + LIFETIME).toISOString(),
        accountEnabled: user.accountEnabled as boolean, userType: user.userType as string }
    } catch { fail() }
  }
}
