import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import express from 'express'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Job, RubricEnvelope } from '../../src/types/index.js'
import type { AuthenticatedRequest } from '../../server/middleware/auth.js'
import { createJobsRouter } from '../../server/routes/jobs.js'
import { auditService } from '../../server/services/audit.js'
import { jobRepo } from '../../server/storage/repos/index.js'

const emptyCriteriaRubric: RubricEnvelope = {
  schemaVersion: 'rubric-v2',
  categories: [{ id: 'cat', name: 'Delivery', weight: 1, order: 0 }],
  items: [{
    id: 'item', categoryId: 'cat', text: 'Deliver reliable services', requirementType: 'other',
    order: 0, reviewStatus: 'confirmed', createdFrom: 'manual',
  }],
}

function job(): Job {
  return {
    jobId: 'job-1', jobCode: 'JOB-1', title: 'Engineer', department: 'Engineering',
    organization: 'Example', organizationId: 'org-1', departmentId: 'dept-1',
    postingDate: '2026-01-01T00:00:00.000Z', createdBy: 'admin',
    createdAt: '2026-01-01T00:00:00.000Z', status: 'Active',
    currentVersion: {
      versionId: 'original', jobId: 'job-1',
      rubric: [{ id: 'old', name: 'Old', weight: 1, description: 'Old category' }],
      mustHaves: [{ id: 'must', criterion: 'Deleted must-have', description: 'Old text' }],
      desiredCriteria: [{ id: 'desired', qualification: 'Deleted desired', description: 'Old text' }],
      runsPerApplication: 3, aggregationStrategy: 'median', longlistThreshold: 60,
      shortlistThreshold: 75, varianceThreshold: 15, rubricApprovalStatus: 'approved',
      rubricSource: 'manual', createdAt: '2026-01-01T00:00:00.000Z',
    },
  }
}

const closeCallbacks: Array<() => Promise<void>> = []

beforeEach(() => {
  vi.spyOn(jobRepo, 'isValidScope').mockResolvedValue(true)
  vi.spyOn(jobRepo, 'addConfigVersion').mockResolvedValue()
  vi.spyOn(auditService, 'appendEvent').mockImplementation(async (actor, action, entityType, entityId, details) => ({
    eventId: 'event-1', timestamp: '2026-01-01T00:00:00.000Z', correlationId: 'correlation-1',
    actor, action, entityType, entityId, details,
  }))
})

afterEach(async () => {
  await Promise.all(closeCallbacks.splice(0).map(close => close()))
  vi.restoreAllMocks()
})

async function update(currentJob: Job, body: unknown) {
  vi.spyOn(jobRepo, 'getById').mockResolvedValue(currentJob)
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as AuthenticatedRequest).user = {
      userId: 'admin', username: 'admin', role: 'admin',
      fullName: 'Administrator', createdAt: '2026-01-01T00:00:00.000Z',
    }
    next()
  })
  app.use('/api/jobs', createJobsRouter())
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  closeCallbacks.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))
  return fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/jobs/job-1/config`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('Stack A edited job rubric persistence', () => {
  it('does not restore old must-have or desired criteria when an itemized edit removes them all', async () => {
    const response = await update(job(), {
      rubric: emptyCriteriaRubric,
      mustHaves: [{ criterion: 'Old submitted criterion' }],
      desiredCriteria: [{ qualification: 'Old submitted qualification' }],
      rubricApprovalStatus: 'approved',
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      rubricEnvelope: emptyCriteriaRubric,
      mustHaves: [],
      desiredCriteria: [],
    })
    expect(jobRepo.addConfigVersion).toHaveBeenCalledWith(expect.objectContaining({
      rubricEnvelope: emptyCriteriaRubric,
      mustHaves: [],
      desiredCriteria: [],
    }))
  })

  it('preserves an existing itemized rubric on a partial scoring-config update', async () => {
    const currentJob = job()
    currentJob.currentVersion.rubricEnvelope = emptyCriteriaRubric

    const response = await update(currentJob, { longlistThreshold: 65 })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      rubricEnvelope: emptyCriteriaRubric,
      rubric: [{ name: 'Delivery', description: 'Deliver reliable services' }],
      longlistThreshold: 65,
    })
  })

  it('rejects criteria-only updates to an itemized rubric without its envelope', async () => {
    const currentJob = job()
    currentJob.currentVersion.rubricEnvelope = emptyCriteriaRubric

    const response = await update(currentJob, { mustHaves: [] })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ message: expect.stringMatching(/itemized rubric/i) })
    expect(jobRepo.addConfigVersion).not.toHaveBeenCalled()
  })

  it('allows legacy criteria to be cleared explicitly while preserving omitted fields', async () => {
    const response = await update(job(), { mustHaves: [], desiredCriteria: [] })

    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      rubric: [{ name: 'Old', description: 'Old category' }],
      mustHaves: [],
      desiredCriteria: [],
    })
  })
})
