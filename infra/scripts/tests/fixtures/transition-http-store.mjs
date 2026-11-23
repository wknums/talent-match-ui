import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'

/** Test-only, loopback storage service. Atomic lease/version decisions live in one
 * service process, not in either competing deploy process. No Azure credentials. */
export async function startTransitionStore() {
  let text, version = 0, active, expires = 0, attempts = 0
  const waiters = []
  const server = createServer(async (request, response) => {
    let input = ''
    for await (const chunk of request) input += chunk
    const body = input ? JSON.parse(input) : {}
    const send = (status, data = {}) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(data)) }
    const valid = id => active === id && expires > Date.now()
    if (request.url === '/barrier') {
      if (attempts >= 2) send(200)
      else waiters.push(() => send(200))
      return
    }
    if (request.url === '/acquire') {
      attempts++
      const conflict = active && expires > Date.now()
      if (text === undefined) { send(404); return }
      if (!conflict) { active = body.leaseId; expires = Date.now() + 60_000 }
      send(conflict ? 409 : 200)
      if (attempts >= 2) waiters.splice(0).forEach(wake => wake())
      return
    }
    if (request.url === '/renew' || request.url === '/release') {
      if (!valid(body.leaseId)) { send(412); return }
      if (request.url === '/release') active = undefined
      else expires = Date.now() + 60_000
      send(200); return
    }
    if (request.url === '/read') {
      if (!valid(body.leaseId)) { send(412); return }
      send(200, { text, version: String(version) }); return
    }
    if (request.url === '/initialize') {
      if (text === undefined && !body.resumeOnly) { text = body.text; version++ }
      send(200); return
    }
    if (request.url === '/write') {
      if (!valid(body.leaseId) || body.version !== String(version)) { send(412); return }
      text = body.text; version++; send(200, { version: String(version) }); return
    }
    send(404)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, contents: () => JSON.parse(text), attempts: () => attempts,
    async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } }
}

export function remoteTransitionStore(url) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw new Error('Only the isolated loopback fixture is allowed.')
  const call = async (path, body = {}) => {
    const response = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(20_000) })
    if (!response.ok) throw Object.assign(new Error('Synthetic service rejection'), { statusCode: response.status })
    return response.json()
  }
  return { now: Date.now, barrier: () => call('/barrier'),
    get store() {
      const leaseId = randomUUID()
      return {
        initialize: (text, resumeOnly) => call('/initialize', { text, resumeOnly }),
        acquire: () => call('/acquire', { leaseId }),
        read: () => call('/read', { leaseId }),
        write: (text, version) => call('/write', { leaseId, text, version }),
        renew: () => call('/renew', { leaseId }),
        release: () => call('/release', { leaseId }),
      }
    } }
}
