import express from 'express'
import { afterEach, expect, it, vi } from 'vitest'
import { createDLQRouter } from '../../server/routes/dlq.js'
import { createExtractionInstructionsRouter } from '../../server/routes/extraction-instructions.js'
import { dlqRepo, extractionInstructionRepo } from '../../server/storage/repos/index.js'
import { requireRole } from '../../server/middleware/rbac.js'
import { createPromptGenerationInstructionsRouter } from '../../server/routes/prompt-generation-instructions.js'
import { promptRepo } from '../../server/storage/repos/index.js'
import { jobRepo, applicationRepo, userRepo, auditRepo, statsRepo } from '../../server/storage/repos/index.js'
import { createJobsRouter } from '../../server/routes/jobs.js'
import { createApplicationsRouter } from '../../server/routes/applications.js'
import { createPromptsRouter } from '../../server/routes/prompts.js'
import { createStatsRouter } from '../../server/routes/stats.js'
import { createAuditRouter } from '../../server/routes/audit.js'
import { createReasoningModelsRouter } from '../../server/routes/reasoning-models.js'
import { createUploadSettingsRouter } from '../../server/routes/upload-settings.js'
import { createUploadsRouter } from '../../server/routes/uploads.js'
import { createUsersRouter } from '../../server/routes/users.js'
import { createAccessManagementRouter } from '../../server/routes/access-management.js'
import { createOrganizationsRouter } from '../../server/routes/organizations.js'
import { optionalUploadService } from '../../server/services/optional-upload.js'
import fixture from '../fixtures/authorization-parity-cases.json'
import { createLLMRouter } from '../../server/routes/llm.js'
import { DefaultAzureCredential } from '@azure/identity'

vi.mock('../../server/services/reasoning-models.js', () => ({ getReasoningModels: async () => [] }))
vi.mock('../../server/services/analytics.js', () => ({
  computeRecruiterAnalytics: async () => [], computeDepartmentAnalytics: () => [],
}))

const foreignJob: any = { jobId: 'job', organizationId: 'other-org', departmentId: 'other-dept',
  title: 'Foreign', createdAt: '2026-11-06T08:00:00Z', currentVersion: { versionId: 'version' } }
const paths: Record<string, string> = {
  settings: '/api/settings', extraction: '/api/extraction', 'prompt-generation': '/api/generation',
  'job-prompts': '/api/jobs/job/prompts', 'reasoning-models': '/api/models',
  'access-management': '/api/access/users', 'simple-users': '/api/users',
  organizations: '/api/organizations', jobs: '/api/jobs/job', applications: '/api/jobs/job/applications',
  uploads: '/api/upload-sessions', analytics: '/api/stats/recruiters', stats: '/api/stats',
  audit: '/api/audit', 'dlq-operations': '/api/dlq',
}
it('accounts for every versioned capability, including UI-only and Stack-B-only surfaces', () => {
  expect(fixture.administrationAmendment.capabilities.map(entry => entry.id).sort()).toEqual([
    ...Object.keys(paths), 'llm-proxy', 'shell-destinations', 'navigation-audit',
    'bulk-scoring-operations', 'source-connections',
  ].sort())
})

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.unstubAllGlobals() })

async function call(globalRole: 'admin' | null, legacyRole: string, path: string, method = 'GET') {
  const app = express()
  app.use(express.json())
  app.use((req: any, _res, next) => {
    req.user = { userId: 'synthetic', username: 'Synthetic', role: legacyRole }
    req.authorizationContext = { globalRole, administrationMode: 'group', authorityVersion: 2,
      authorizations: globalRole ? [{ role: 'admin', assignmentSource: 'system_group' }] : [{ role: 'recruiter', assignmentSource: 'delegated' }] }
    next()
  })
  app.use('/api/dlq', createDLQRouter())
  app.use('/api/extraction', createExtractionInstructionsRouter())
  app.use('/api/generation', createPromptGenerationInstructionsRouter())
  app.use('/api/jobs', createJobsRouter())
  app.use('/api/jobs', createPromptsRouter())
  app.use('/api', createApplicationsRouter())
  app.use('/api', createUploadsRouter())
  app.use('/api/settings', createUploadSettingsRouter())
  app.use('/api/stats', createStatsRouter())
  app.use('/api/audit', createAuditRouter())
  app.use('/api/models', createReasoningModelsRouter())
  app.use('/api/llm', createLLMRouter())
  app.use('/api/users', createUsersRouter({ mode: 'entra' }))
  app.use('/api/access', createAccessManagementRouter({ list: async (actor: any) => {
    expect(actor.globalAdmin).toBe(globalRole === 'admin'); return { items: [], nextCursor: null }
  } } as any))
  app.use('/api/organizations', createOrganizationsRouter({ listOrganizations: async (actor: any) => {
    expect(actor.globalAdmin).toBe(globalRole === 'admin'); return []
  } } as any))
  app.get('/api/literal-admin', requireRole('admin'), (_req, res) => res.json({ ok: true }))
  const server = app.listen(0, '127.0.0.1')
  await new Promise<void>(resolve => server.once('listening', resolve))
  try {
    const port = (server.address() as any).port
    const response = await fetch(`http://127.0.0.1:${port}${path}`, method === 'POST'
      ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: 'synthetic' }) } : undefined)
    return response.status
  } finally { await new Promise<void>(resolve => server.close(() => resolve())) }
}

it('LLM proxy accepts current product authority, never source credentials, without live model execution', async () => {
  vi.stubEnv('AZURE_OPENAI_ENDPOINT', 'https://synthetic.invalid')
  const token = vi.spyOn(DefaultAzureCredential.prototype, 'getToken').mockResolvedValue({
    token: 'synthetic-not-reusable', expiresOnTimestamp: Date.now() + 60_000,
  })
  const localFetch = globalThis.fetch
  vi.stubGlobal('fetch', async (input: any, options: any) => String(input).startsWith('https://synthetic.invalid')
    ? new Response(JSON.stringify({ choices: [{ message: { content: 'synthetic result' } }] }))
    : localFetch(input, options))
  expect(await call('admin', 'recruiter', '/api/llm', 'POST')).toBe(200)
  expect(token).toHaveBeenCalledWith('https://cognitiveservices.azure.com/.default')
})

it.each(['/api/dlq', '/api/extraction', '/api/literal-admin', '/api/generation'])('never authorizes %s from a stale compatibility Admin', async path => {
  vi.spyOn(dlqRepo, 'getAll').mockResolvedValue([])
  vi.spyOn(extractionInstructionRepo, 'list').mockResolvedValue([])
  vi.spyOn(promptRepo, 'listInstructions').mockResolvedValue([])
  expect(await call(null, 'admin', path)).toBe(403)
})

it.each(fixture.administrationAmendment.capabilities.filter(entry => paths[entry.id]))(
  'inventory $id is reachable by derived Admin without scoped grants', async entry => {
    vi.spyOn(dlqRepo, 'getAll').mockResolvedValue([])
    vi.spyOn(extractionInstructionRepo, 'list').mockResolvedValue([])
    vi.spyOn(promptRepo, 'listInstructions').mockResolvedValue([])
    vi.spyOn(promptRepo, 'getByJobId').mockResolvedValue([])
    vi.spyOn(jobRepo, 'getById').mockResolvedValue(foreignJob)
    vi.spyOn(jobRepo, 'getLatestApprovedConfig').mockResolvedValue(undefined)
    vi.spyOn(jobRepo, 'isValidScope').mockResolvedValue(true)
    vi.spyOn(jobRepo, 'getJobStats').mockResolvedValue({} as any)
    vi.spyOn(userRepo, 'getAll').mockResolvedValue([])
    vi.spyOn(applicationRepo, 'getByJobId').mockResolvedValue([])
    vi.spyOn(optionalUploadService, 'getSettings').mockResolvedValue({} as any)
    vi.spyOn(optionalUploadService, 'listOwnedSessions').mockResolvedValue([])
    vi.spyOn(statsRepo, 'getSystemStats').mockResolvedValue({} as any)
    vi.spyOn(auditRepo, 'query').mockResolvedValue({ events: [], total: 0 })
    expect(await call('admin', 'recruiter', paths[entry.id])).toBe(entry.id === 'simple-users' ? 404 : 200)
  })

it.each(['/api/jobs/job', '/api/jobs/job/applications', '/api/jobs/job/prompts'])(
  '%s rejects foreign scoped access even with a stale compatibility Admin', async path => {
    vi.spyOn(jobRepo, 'getById').mockResolvedValue(foreignJob)
    vi.spyOn(jobRepo, 'isValidScope').mockResolvedValue(true)
    vi.spyOn(applicationRepo, 'getByJobId').mockResolvedValue([])
    vi.spyOn(promptRepo, 'getByJobId').mockResolvedValue([])
    expect(await call(null, 'admin', path)).toBe(403)
  })

it.each(['/api/jobs/job', '/api/jobs/job/applications', '/api/jobs/job/prompts'])(
  '%s rejects malformed resource pairs before global privilege', async path => {
    vi.spyOn(jobRepo, 'getById').mockResolvedValue(foreignJob)
    vi.spyOn(jobRepo, 'isValidScope').mockResolvedValue(false)
    vi.spyOn(applicationRepo, 'getByJobId').mockResolvedValue([])
    vi.spyOn(promptRepo, 'getByJobId').mockResolvedValue([])
    expect(await call('admin', 'recruiter', path)).toBe(403)
  })
it.each(['/api/dlq', '/api/extraction', '/api/literal-admin', '/api/generation'])('computed group Admin controls %s without a personal role', async path => {
  vi.spyOn(dlqRepo, 'getAll').mockResolvedValue([])
  vi.spyOn(extractionInstructionRepo, 'list').mockResolvedValue([])
  vi.spyOn(promptRepo, 'listInstructions').mockResolvedValue([])
  expect(await call('admin', 'recruiter', path)).toBe(200)
})
