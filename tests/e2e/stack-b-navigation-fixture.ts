// Test-only, network-sealed fixture. Runs the real compiled Blazor client, shell,
// JS bridge and scoped styles; it does not add a production authentication path.
import { readFileSync, existsSync } from 'node:fs'
import { resolve, extname } from 'node:path'
import { expect, type Page } from '@playwright/test'

export const fixtureOrigin = 'http://127.0.0.1:4891'
export const fixtureId = '00000000-0000-4000-8000-000000000001'
type AssetNode = { Asset?: { ContentRootIndex: number; SubPath: string }; Children?: Record<string, AssetNode> }
type Manifest = { ContentRoots: string[]; Root: AssetNode }

export async function installNavigationFixture(page: Page) {
  const manifestPath = resolve('dotnet/src/Web.Client/obj/Debug/net10.0/staticwebassets.development.json')
  expect(existsSync(manifestPath), 'Build Web.Client --no-restore before isolated browser tests').toBe(true)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Manifest
  const unexpected: string[] = []
  const audits: Array<{ action: string; correlationId: string; requestedAt: string }> = []
  const fixture = {
    role: 'admin',
    failAudit: false,
    holdAudit: false,
    pendingAudit: false,
    releaseAudit: () => {},
    audits,
    unexpected,
  }
  const job = { id: fixtureId, title: 'Synthetic workspace', department: 'Engineering', organisation: 'Synthetic',
    status: 'Active', createdAt: '2026-11-01T00:00:00Z' }
  const application = { id: fixtureId, jobId: fixtureId, candidateName: 'Synthetic Applicant',
    candidateEmail: '', status: 'Completed', finalDecision: null, createdAt: '2026-11-01T00:00:00Z' }
  // Every external origin is aborted, including identity, telemetry, source files and PDFs.
  await page.context().route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== fixtureOrigin) {
      unexpected.push(`external ${url.origin}`)
      await route.abort()
      return
    }
    const path = url.pathname
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body })
    if (path === '/api/navigation/audit' && request.method() === 'POST') {
      const body = request.postDataJSON()
      if (fixture.holdAudit) await new Promise<void>(done => {
        fixture.pendingAudit = true
        fixture.releaseAudit = () => { fixture.pendingAudit = false; done() }
      })
      if (fixture.failAudit) return json({ error: 'audit_unavailable', message: 'Try again', correlationId: body.correlationId }, 503)
      audits.push(body)
      return json({ ...body, actorObjectId: fixtureId, recordedAt: new Date().toISOString() })
    }
    if (request.method() !== 'GET') {
      unexpected.push(`${request.method()} ${path}`)
      return json({ message: 'Unexpected fixture mutation' }, 501)
    }
    if (path === '/api/auth/config') return json({ authMode: 'simple' })
    if (path === '/build-info.json') return json({ version: 'synthetic', createdAtUtc: '2026-11-01T00:00:00Z' })
    if (path === '/api/system-configuration/polling') return json({ throughputRefreshIntervalSeconds: 60, statusPollingIntervalSeconds: 60 })
    if (path === `/api/jobs/${fixtureId}/bulk-scoring-requests`) return json({ items: [], page: 1, pageSize: 100, total: 0 })
    if (path === '/api/stats') return json({ queued: 0, extracting: 0, scoring: 0, aggregating: 0,
      completed: 0, needsManualReview: 0, failed: 0, totalJobs: 0, totalApplications: 0 })
    if (path === '/api/stats/scoring-throughput') {
      const asOfUtc = '2026-11-01T00:00:00Z'
      return json({ asOfUtc, scoredLastHour: 0, scoredLast24Hours: 0,
        hours: Array.from({ length: 24 }, (_, i) => ({
          startUtc: new Date(Date.parse(asOfUtc) + (i - 24) * 3600000).toISOString(),
          endUtc: new Date(Date.parse(asOfUtc) + (i - 23) * 3600000).toISOString(), count: 0,
        })) })
    }
    if (path === `/api/jobs/${fixtureId}/applications/summary`) return json({
      total: 0, queued: 0, completed: 0, failed: 0,
    })
    if (path === '/api/bulk-scoring-requests/capabilities') return json({ enabled: false })
    if (path === '/api/admin/upload-settings') return json({
      fileConcurrency: 2, maxIndividualFileBytes: 1048576, maxInFlightBytes: 2097152,
      concurrencyVersion: 1, persisted: true, throughputRefreshIntervalSeconds: 60, statusPollingIntervalSeconds: 60,
    })
    if (path === '/api/bulk-scoring-settings') return json({ maxFilesPerRequest: 30000, concurrencyVersion: 1 })
    if (path === '/api/reasoning-models') return json({
      defaultModel: 'synthetic', defaultReasoningEffort: 'medium', supportedReasoningEfforts: ['medium'],
      models: [{ slot: 'synthetic', deployment: 'synthetic', isDefault: true }],
    })
    if (path === '/api/auth/me') return json({ id: fixtureId, username: 'synthetic', fullName: 'Synthetic Actor', role: fixture.role })
    if (path === '/api/jobs') return json([])
    if (path === `/api/jobs/${fixtureId}`) return json(job)
    if (path === `/api/applications/${fixtureId}`) return json(application)
    if (path === `/api/jobs/${fixtureId}/config`) return json({ rubricJson: '[]', mustHavesJson: '[]' })
    if (path === `/api/applications/${fixtureId}/manual-review`) return json({
      rubricScoresJson: '{}', overallComment: '', auditTrailJson: '[]', humanEdited: true,
    })
    if (path === `/api/applications/${fixtureId}/result`) return json(null)
    if ([
      `/api/applications/${fixtureId}/documents`, `/api/applications/${fixtureId}/runs`,
      `/api/jobs/${fixtureId}/applications`, '/api/users', '/api/dlq',
      '/api/stats/recruiters', '/api/stats/departments', '/api/organizations',
      '/api/upload-sessions', '/api/bulk-scoring-requests/notifications', `/api/jobs/${fixtureId}/prompts`,
      '/api/users/reset-requests', '/api/admin/extraction-instructions',
      '/api/admin/prompt-generation-instructions',
    ].includes(path)) return json([])
    if (path.startsWith('/api/')) {
      unexpected.push(`GET ${path}`)
      return json({ message: `Unspecified fixture endpoint ${path}` }, 501)
    }
    let node: AssetNode | undefined = manifest.Root
    for (const part of path.slice(1).split('/')) node = node?.Children?.[part]
    // The router owns extensionless deep links.
    if (!node?.Asset && !extname(path)) node = manifest.Root.Children?.['index.html']
    if (!node?.Asset) {
      unexpected.push(`asset ${path}`)
      return route.fulfill({ status: 404 })
    }
    const asset = node.Asset
    const file = resolve(manifest.ContentRoots[asset.ContentRootIndex], asset.SubPath)
    const mime: Record<string, string> = {
      '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
      '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png',
      '.svg': 'image/svg+xml', '.woff': 'font/woff', '.woff2': 'font/woff2',
    }
    return route.fulfill({ body: readFileSync(file), contentType: mime[extname(file)] ?? 'application/octet-stream' })
  })
  return fixture
}
