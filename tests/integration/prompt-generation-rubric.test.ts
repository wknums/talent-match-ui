import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import express from 'express'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { JobConfigVersion, RubricEnvelope } from '../../src/types/index.js'

const directory = mkdtempSync(join(tmpdir(), 'talentmatch-prompt-rubric-'))
const requestFetch = globalThis.fetch
let database: typeof import('../../server/storage/db')
let repos: typeof import('../../server/storage/repos')
let server: Server
let baseUrl: string

const editedRubric: RubricEnvelope = {
  schemaVersion: 'rubric-v2',
  categories: [
    { id: 'delivery', name: 'Delivery', weight: 0.4, description: 'Old responsibility', order: 1 },
    { id: 'technical', name: 'Technical', weight: 0.6, description: 'Old SQL requirement', order: 0 },
  ],
  items: [
    { id: 'responsibility', categoryId: 'technical', text: 'Lead incident response', requirementType: 'responsibility', order: 2, sourceText: 'Old responsibility', reviewStatus: 'confirmed', createdFrom: 'extracted' },
    { id: 'desired', categoryId: 'technical', text: 'Kubernetes certification', requirementType: 'desired', order: 1, sourceText: 'Old certification', reviewStatus: 'confirmed', createdFrom: 'extracted' },
    { id: 'must', categoryId: 'technical', text: 'Expert PostgreSQL', requirementType: 'must_have', order: 0, sourceText: 'Old SQL requirement', reviewStatus: 'confirmed', createdFrom: 'extracted' },
    { id: 'other', categoryId: 'technical', text: 'Support distributed teams', requirementType: 'other', order: 3, reviewStatus: 'confirmed', createdFrom: 'manual' },
    { id: 'experience', categoryId: 'delivery', text: 'Five years delivering services', requirementType: 'experience', order: 0, reviewStatus: 'confirmed', createdFrom: 'manual' },
  ],
}

function config(versionId: string, overrides: Partial<JobConfigVersion> = {}): JobConfigVersion {
  return {
    versionId,
    jobId: 'job-1',
    rubric: [{ id: versionId, name: versionId, weight: 1, description: `${versionId} requirement` }],
    mustHaves: [],
    desiredCriteria: [],
    runsPerApplication: 3,
    aggregationStrategy: 'median',
    longlistThreshold: 60,
    shortlistThreshold: 75,
    varianceThreshold: 15,
    rubricApprovalStatus: 'approved',
    rubricSource: 'manual',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

async function seedEditedHistory() {
  await repos.jobRepo.addConfigVersion(config('original', { createdAt: '2035-01-01T00:00:00.000Z' }))
  await repos.jobRepo.addConfigVersion(config('edited', {
    rubricEnvelope: editedRubric,
    mustHaves: [{ id: 'stored-must', criterion: 'Stored eligibility gate', description: 'Stored gate details' }],
    desiredCriteria: [{ id: 'stored-desired', qualification: 'Stored qualification', description: 'Stored qualification details' }],
    createdAt: '2001-01-01T00:00:00.000Z',
  }))
  await (await database.getPool()).request()
    .query("UPDATE JobConfigVersions SET RubricApprovalStatus = 'Approved' WHERE Id = 'edited'")
  await repos.jobRepo.addConfigVersion(config('draft', {
    rubricApprovalStatus: 'draft',
    createdAt: '2040-01-01T00:00:00.000Z',
  }))
  await (await database.getPool()).request()
    .query("UPDATE Jobs SET CurrentConfigVersionId = 'edited' WHERE Id = 'job-1'")
}

function generate() {
  return requestFetch(`${baseUrl}/api/jobs/job-1/prompts/generate`, { method: 'POST' })
}

beforeAll(async () => {
  vi.stubEnv('STORAGE_PROVIDER', 'local')
  vi.stubEnv('SQLITE_DB_PATH', join(directory, 'rubrics.db'))
  vi.stubEnv('AWR_SEQ_API_ENDPOINT', 'http://127.0.0.1:1')
  vi.stubEnv('AWR_AUTH_MODE', 'none')
  database = await import('../../server/storage/db')
  await database.initializeDatabase()
  repos = await import('../../server/storage/repos')
  const { createPromptsRouter } = await import('../../server/routes/prompts')
  const { createJobsRouter } = await import('../../server/routes/jobs')
  const { createAuthMiddleware } = await import('../../server/middleware/auth')
  const { errorHandler } = await import('../../server/middleware/error-handler')
  const { setCurrentUser } = await import('../../server/session')
  setCurrentUser({
    userId: 'admin', username: 'admin', role: 'admin',
    fullName: 'Administrator', createdAt: '2026-01-01T00:00:00.000Z',
  })

  const app = express()
  app.use(express.json())
  app.use(createAuthMiddleware({ mode: 'simple' }))
  app.use('/api/jobs', createJobsRouter())
  app.use('/api/jobs', createPromptsRouter())
  app.use(errorHandler)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

beforeEach(async () => {
  vi.restoreAllMocks()
  const pool = await database.getPool()
  for (const table of ['ProcessingEvents', 'JobConfigVersions', 'Jobs', 'PromptGenerationInstructions']) {
    await pool.request().query(`DELETE FROM ${table}`)
  }
  await pool.request().query("INSERT OR IGNORE INTO Organizations (Id, Name, UpdatedBy) VALUES ('org-1', 'Example', 'test')")
  await pool.request().query("INSERT OR IGNORE INTO Departments (Id, OrganizationId, Name, UpdatedBy) VALUES ('dept-1', 'org-1', 'Engineering', 'test')")
  await pool.request().query("INSERT INTO Jobs (Id, Title, Department, Organisation, PostingDate, OrganizationId, DepartmentId) VALUES ('job-1', 'Engineer', 'Engineering', 'Example', '2026-01-01', 'org-1', 'dept-1')")
  await repos.promptRepo.createInstruction({
    id: 'instruction-1',
    versionNumber: 1,
    instructionText: 'Generate a scoring prompt.',
    modelId: 'test-model',
    reasoningLevel: 'high',
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    createdBy: 'test',
  })
})

afterAll(async () => {
  if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  if (database) await (await database.getPool()).close()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(directory, { recursive: true, force: true })
})

describe('Stack A SharePoint branch prompt-generation parity', () => {
  it('sends the current itemized categories and stored criteria without appending an Entra-only rubric section', async () => {
    await seedEditedHistory()
    let capturedContext: unknown
    const llm = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (!(init?.body instanceof FormData)) throw new Error('Expected multipart rubric context')
      const file = init.body.get('specFile')
      if (!(file instanceof Blob)) throw new Error('Expected rubric context file')
      capturedContext = JSON.parse(await file.text())
      return new Response('Generated scoring prompt: use the customTotal output field.', { status: 200 })
    })

    const response = await generate()
    expect(response.status).toBe(200)
    const result = await response.json() as { promptText: string; generationMetadata: { source: string } }
    expect(result.generationMetadata.source).toBe('AWR_SEQ_API')
    expect(result.promptText).toContain('Generated scoring prompt: use the customTotal output field.')
    expect(result.promptText).not.toContain('## Approved Rubric (Mandatory)')
    expect(llm).toHaveBeenCalledOnce()
    const expectedRubric = {
      rubricCategories: [
        { name: 'Technical', weight: 0.6, description: 'Expert PostgreSQL; Kubernetes certification; Lead incident response; Support distributed teams' },
        { name: 'Delivery', weight: 0.4, description: 'Five years delivering services' },
      ],
      mustHaves: [
        { criterion: 'Stored eligibility gate', description: 'Stored gate details' },
      ],
      desiredCriteria: [{ qualification: 'Stored qualification', description: 'Stored qualification details' }],
    }
    expect(capturedContext).toMatchObject(expectedRubric)
    expect(JSON.stringify(capturedContext)).not.toMatch(/Old SQL requirement|Old responsibility|Old certification|Deleted|draft requirement/)
  })

  it('retains Entra legacy Blazor casing support while using stored criteria', async () => {
    await repos.jobRepo.addConfigVersion(config('original'))
    await repos.jobRepo.addConfigVersion(config('edited', {
      mustHaves: [{ id: 'stored', criterion: 'Stored gate', description: 'Stored details' }],
    }))
    const storedRubric = {
      SchemaVersion: 'rubric-v2',
      Categories: [{ Id: 'cat', Name: 'Platform', Weight: 1, Order: 0 }],
      Items: [{
        Id: 'item', CategoryId: 'cat', Text: 'Current Python experience', RequirementType: 'experience',
        Order: 0, SourceText: 'Old source', ReviewStatus: 'confirmed', CreatedFrom: 'extracted',
      }],
    }
    await (await database.getPool()).request()
      .input('rubric', database.sql.NVarChar, JSON.stringify(storedRubric))
      .query("UPDATE JobConfigVersions SET RubricJson = @rubric WHERE Id = 'edited'")
    const job = await repos.jobRepo.getById('job-1')
    expect(job?.currentVersion).toMatchObject({
      rubricEnvelope: {
        schemaVersion: 'rubric-v2',
        items: [{ id: 'item', text: 'Current Python experience', sourceText: 'Old source' }],
      },
      rubric: [{ name: 'Platform', description: 'Current Python experience', weight: 1 }],
      mustHaves: [{ criterion: 'Stored gate', description: 'Stored details' }],
      desiredCriteria: [],
    })
    let capturedContext: unknown
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const file = (init?.body as FormData).get('specFile') as Blob
      capturedContext = JSON.parse(await file.text())
      return new Response('Evaluate each category.', { status: 200 })
    })
    const response = await generate()
    expect(response.status).toBe(200)
    expect(capturedContext).toMatchObject({
      rubricCategories: [{ name: 'Platform', description: 'Current Python experience' }],
      mustHaves: [{ criterion: 'Stored gate', description: 'Stored details' }],
    })
    expect(JSON.stringify(capturedContext)).not.toContain('Old source')
  })

  it('does not mistake rubric text mentioning candidate_name for the candidate-name output contract', async () => {
    await repos.jobRepo.addConfigVersion(config('approved', {
      rubric: [{ id: 'cat', name: 'Technical', weight: 1, description: 'Knowledge of the candidate_name data field' }],
    }))
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('Evaluate each category.', { status: 200 }))

    const result = await (await generate()).json() as { promptText: string }
    expect(result.promptText).toContain('## Additional Required Output Contract')
    expect(result.promptText).toContain('Return valid JSON that contains a top-level candidate_name field.')
  })

  it('includes current edited categories and stored criteria in fallback output', async () => {
    await seedEditedHistory()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Synthetic LLM failure'))

    const response = await generate()
    expect(response.status).toBe(200)
    const result = await response.json() as { promptText: string; generationMetadata: { source: string } }
    expect(result.generationMetadata.source).toBe('fallback')
    expect(result.promptText).toContain('Expert PostgreSQL')
    expect(result.promptText).toContain('Lead incident response')
    expect(result.promptText).toContain('Kubernetes certification')
    expect(result.promptText).toContain('Support distributed teams')
    expect(result.promptText).toContain('Stored eligibility gate: Stored gate details')
    expect(result.promptText).toContain('Stored qualification: Stored qualification details')
    expect(result.promptText).not.toMatch(/Old SQL requirement|Old responsibility|Old certification|Deleted|draft requirement/)
  })

  it('uses a nonempty current draft even without an approved version, as SharePoint Stack A does', async () => {
    await repos.jobRepo.addConfigVersion(config('draft-only', { rubricApprovalStatus: 'draft' }))
    await (await database.getPool()).request().query("INSERT INTO Jobs (Id, Title, Department, Organisation, PostingDate, OrganizationId, DepartmentId) VALUES ('job-2', 'Other', 'Engineering', 'Example', '2026-01-01', 'org-1', 'dept-1')")
    await repos.jobRepo.addConfigVersion(config('other-approved', { jobId: 'job-2' }))
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Synthetic LLM failure'))

    const details = await requestFetch(`${baseUrl}/api/jobs/job-1`)
    expect(await details.json()).toMatchObject({ hasApprovedRubric: false })

    const response = await generate()
    expect(response.status).toBe(200)
    const generated = await response.json() as { promptText: string }
    expect(generated.promptText).toContain('draft-only requirement')
    expect(generated.promptText).not.toContain('other-approved requirement')

    const createResponse = await requestFetch(`${baseUrl}/api/jobs/job-1/prompts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptText: 'A draft prompt' }),
    })
    expect(createResponse.status).toBe(201)
  })

  it('does not fall back to a historical approved rubric when the current rubric is empty', async () => {
    await repos.jobRepo.addConfigVersion(config('older'))
    await repos.jobRepo.addConfigVersion(config('empty', { rubric: [] }))
    const llm = vi.spyOn(globalThis, 'fetch')

    const details = await requestFetch(`${baseUrl}/api/jobs/job-1`)
    expect(await details.json()).toMatchObject({ hasApprovedRubric: false })
    const response = await generate()
    expect(response.status).toBe(400)
    expect(llm).not.toHaveBeenCalled()
  })

  it('rejects creation and generation for an empty current draft despite an older approved rubric', async () => {
    await repos.jobRepo.addConfigVersion(config('approved'))
    await repos.jobRepo.addConfigVersion(config('empty-draft', { rubric: [], rubricApprovalStatus: 'draft' }))

    const details = await requestFetch(`${baseUrl}/api/jobs/job-1`)
    expect(await details.json()).toMatchObject({
      hasApprovedRubric: true,
      currentVersion: { rubricApprovalStatus: 'draft', rubric: [] },
    })

    const response = await requestFetch(`${baseUrl}/api/jobs/job-1/prompts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptText: 'A prompt using the approved rubric', source: 'generated' }),
    })
    expect(response.status).toBe(400)
    const llm = vi.spyOn(globalThis, 'fetch')
    expect((await generate()).status).toBe(400)
    expect(llm).not.toHaveBeenCalled()
  })

  it('uses the current draft rather than a historical approved version', async () => {
    await repos.jobRepo.addConfigVersion(config('old'))
    await repos.jobRepo.addConfigVersion(config('legacy', {
      rubric: [{ id: 'legacy', name: 'Legacy Skills', weight: 1, description: 'Current category description' }],
      mustHaves: [{ id: 'legacy-must', criterion: 'Current criterion', description: 'Current criterion details' }],
      desiredCriteria: [{ id: 'legacy-desired', qualification: 'Current qualification', description: 'Current qualification details' }],
    }))
    await repos.jobRepo.addConfigVersion(config('draft', { rubricApprovalStatus: 'draft' }))
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Synthetic LLM failure'))

    const response = await generate()
    expect(response.status).toBe(200)
    const result = await response.json() as { promptText: string }
    expect(result.promptText).toContain('draft requirement')
    expect(result.promptText).not.toMatch(/Legacy Skills|Current category description|Current criterion|Current qualification/)
  })

  it('uses current edited categories before and after approval without changing Entra save behavior', async () => {
    await repos.jobRepo.addConfigVersion(config('original'))
    const updateResponse = await requestFetch(`${baseUrl}/api/jobs/job-1/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rubric: editedRubric, rubricApprovalStatus: 'draft', expectedConfigVersionId: 'original' }),
    })
    expect(updateResponse.status).toBe(200)
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Synthetic LLM failure'))

    const beforeApproval = await (await generate()).json() as { promptText: string }
    expect(beforeApproval.promptText).not.toContain('original requirement')
    expect(beforeApproval.promptText).toContain('Expert PostgreSQL')
    expect(beforeApproval.promptText).toContain('Expert PostgreSQL: Old SQL requirement')

    const approvalResponse = await requestFetch(`${baseUrl}/api/jobs/job-1/rubric-approval`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved' }),
    })
    expect(approvalResponse.status).toBe(200)

    const afterApproval = await (await generate()).json() as { promptText: string }
    expect(afterApproval.promptText).toContain('Expert PostgreSQL')
    expect(afterApproval.promptText).toContain('Kubernetes certification')
    expect(afterApproval.promptText).not.toContain('original requirement')
    expect(afterApproval.promptText).toContain('Expert PostgreSQL: Old SQL requirement')
    expect(afterApproval.promptText).toContain('Kubernetes certification: Old certification')
  })

  it('persists cleared itemized criteria and does not regenerate deleted requirements', async () => {
    await repos.jobRepo.addConfigVersion(config('original', {
      mustHaves: [{ id: 'old', criterion: 'Deleted must-have', description: 'Old must-have' }],
      desiredCriteria: [{ id: 'old', qualification: 'Deleted desired', description: 'Old desired' }],
    }))
    const emptyRubric: RubricEnvelope = {
      schemaVersion: 'rubric-v2',
      categories: [{ id: 'cat', name: 'Technical', weight: 1, description: 'Deleted must-have', order: 0 }],
      items: [],
    }

    const updateResponse = await requestFetch(`${baseUrl}/api/jobs/job-1/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rubric: emptyRubric, rubricApprovalStatus: 'approved', expectedConfigVersionId: 'original' }),
    })
    expect(updateResponse.status).toBe(200)
    const saved = await repos.jobRepo.getById('job-1')
    expect(saved?.currentVersion).toMatchObject({ rubricEnvelope: emptyRubric, mustHaves: [], desiredCriteria: [] })
    let capturedContext: unknown
    const llm = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const file = (init?.body as FormData).get('specFile') as Blob
      capturedContext = JSON.parse(await file.text())
      return new Response('Score the candidate and include candidate_name.', { status: 200 })
    })

    const response = await generate()
    expect(response.status).toBe(200)
    const result = await response.json() as { promptText: string }
    expect(capturedContext).toMatchObject({ mustHaves: [], desiredCriteria: [] })
    expect(result.promptText).not.toContain('## Approved Rubric (Mandatory)')
    expect(result.promptText).not.toMatch(/Deleted must-have|Deleted desired|Old must-have|Old desired/)

    llm.mockRejectedValue(new Error('Synthetic LLM failure'))
    const fallback = await (await generate()).json() as { promptText: string }
    expect(fallback.promptText).toContain('None specified')
    expect(fallback.promptText).not.toMatch(/Deleted must-have|Deleted desired|Old must-have|Old desired/)
  })
})
